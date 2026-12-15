/**
 * Unified 6DoF Head-Pose & Native Display Controller (`public/spatial/micro6dof/sixDofPoseController.js`).
 *
 * Reuses `poseMath.js` and keeps 100% contract parity with the existing iOS (`SpatialPosePlugin.swift` /
 * `SpatialDisplayPlugin.swift`) and Android (`SpatialPosePlugin.kt` / `SpatialDisplayPlugin.kt`) Capacitor plugins:
 *   - `native`   : Capacitor `SpatialPose` ARCore (Android) / ARKit (iOS) 6DoF world tracking + 200Hz IMU prediction
 *   - `replay`   : Deterministic 6DoF trace replay (same schema as `standing_semicircle_30s.json` & native recordings)
 *   - `web_gyro` : Browser `DeviceOrientationEvent` 3DoF + neck-pivot micro-6DoF translation
 *   - `manual`   : Desktop/touch 6DoF translation (X/Y/Z) + look rotation (yaw/pitch/roll)
 */
import {
  clamp,
  smoothstep01,
  quatIdentity,
  quatCopy,
  quatNormalize,
  quatConjugate,
  quatMultiply,
  quatSlerp,
  quatRotateVec3,
  quatIntegrateOmega,
  remapDeviceVectorToLandscape,
  convertOpenCvPoseToRhYup,
  deviceOrientationToQuaternion,
  extractHorizontalYawRad,
  computeRecenterQuat,
  POSTURE_MODES,
  normalizePostureMode,
} from '../v2/poseMath.js';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const DEFAULT_NECK_VEC = [0.0, 0.075, -0.08];
const NIGHT_NECK_VEC = [0.0, 0.085, -0.090];
const GRAVITY_MPS2 = 9.80665;

/**
 * Night-Mode Inertial 6DoF Estimator (Item 6):
 * Combines 3 synergistic physical cues to emulate ARCore/ARKit partial 6DoF in complete darkness
 * without any camera optical tracking:
 *   1. Two-joint biomechanical Head-Neck-Torso kinematic model (cervical pivot + lateral roll-spine lean + pitch flexion)
 *   2. High-pass / ZUPT-gated linear accelerometer double-integration (captures physical leans/sways/peeks)
 *   3. Rotational centripetal rejection + elastic equilibrium drift-return (guarantees zero long-term runaway drift)
 */
export class InertialNight6DofEstimator {
  constructor(options = {}) {
    this._neckVec = [
      Number(options.neckVectorMeters?.[0] ?? NIGHT_NECK_VEC[0]),
      Number(options.neckVectorMeters?.[1] ?? NIGHT_NECK_VEC[1]),
      Number(options.neckVectorMeters?.[2] ?? NIGHT_NECK_VEC[2]),
    ];
    this._spineLeanMeters = clamp(Number(options.spineLeanMeters ?? 0.22), 0.0, 0.45);
    this._accelGainXY = clamp(Number(options.accelGainXY ?? 1.15), 0.2, 3.0);
    this._accelGainZ = clamp(Number(options.accelGainZ ?? 1.25), 0.2, 3.0);
    this._maxLinPosX = clamp(Number(options.maxLinPosX ?? 0.28), 0.05, 0.60);
    this._maxLinPosY = clamp(Number(options.maxLinPosY ?? 0.20), 0.05, 0.45);
    this._maxLinPosZ = clamp(Number(options.maxLinPosZ ?? 0.32), 0.05, 0.65);

    this._vel = new Float32Array(3);
    this._linPos = new Float32Array(3);
    this._neckPos = new Float32Array(3);
    this._outPos = new Float32Array(3);
    this._accelBias = new Float32Array(3);
    this._lastWorldAcc = new Float32Array(3);
    this._accVarEma = 0;
    this._stationaryMs = 0;
    this._lastMotionMs = -1;
    this._hasMotion = false;
    this._accelSign = 1; // auto-calibrated against gravity when accelerationIncludingGravity is present
    this._signVotes = 0;
    this._signScore = 0;
    this._recentPeakWorldAccZ = 0;
    this._recentPeakWorldAccZMs = -1;

    // Pre-allocated scratch buffers (zero GC)
    this._sVecA = new Float32Array(3);
    this._sVecB = new Float32Array(3);
    this._sVecC = new Float32Array(3);
    this._sFallbackPosA = new Float32Array(3);
    this._sFallbackPosB = new Float32Array(3);
    this._sQuatInv = new Float32Array([0, 0, 0, 1]);
  }

  /**
   * Clears transient velocity & integrated linear offset without discarding calibrated MEMS bias
   * or platform gravity sign (used on bright-room -> dark-room fallback handoff to prevent jumps).
   */
  resetLinearState() {
    this._vel.fill(0);
    this._linPos.fill(0);
    this._lastWorldAcc.fill(0);
    this._accVarEma = 0;
    this._stationaryMs = 0;
    this._lastMotionMs = -1;
    this._recentPeakWorldAccZ = 0;
    this._recentPeakWorldAccZMs = -1;
  }

  reset() {
    this.resetLinearState();
    this._neckPos.fill(0);
    this._outPos.fill(0);
    this._accelBias.fill(0);
    this._hasMotion = false;
    this._accelSign = 1;
    this._signVotes = 0;
    this._signScore = 0;
  }

  hasLinearMotionSamples() {
    return this._hasMotion;
  }

  getLastWorldLinearAccel(out) {
    if (out && out.length >= 3) {
      out[0] = this._lastWorldAcc[0];
      out[1] = this._lastWorldAcc[1];
      out[2] = this._lastWorldAcc[2];
      return out;
    }
    return [this._lastWorldAcc[0], this._lastWorldAcc[1], this._lastWorldAcc[2]];
  }

  getRecentPeakWorldAccZ(nowMs = -1) {
    if (!this._hasMotion || this._recentPeakWorldAccZMs < 0) return 0;
    if (nowMs >= 0) {
      const ageMs = nowMs - this._recentPeakWorldAccZMs;
      if (ageMs > 320) return 0;
      if (ageMs > 0) {
        return this._recentPeakWorldAccZ * Math.exp(-ageMs / 180);
      }
    }
    return this._recentPeakWorldAccZ;
  }

  /**
   * Computes biomechanical 2-joint neck + upper-thoracic spine translation from current recentered head orientation.
   */
  computeBiomechanicalPos(out, headQuat) {
    // 1. Cervical pivot arc: eyes sit above and forward of the C1-C7 neck joint
    quatRotateVec3(this._sVecA, headQuat, this._neckVec);
    let nx = this._sVecA[0] - this._neckVec[0];
    let ny = this._sVecA[1] - this._neckVec[1];
    let nz = this._sVecA[2] - this._neckVec[2];

    // 2. Upper-thoracic lateral roll coupling: tilting ear toward shoulder shifts head laterally along spine arc
    //    Local head up vector in world = headQuat * [0, 1, 0]; its horizontal X component captures lateral tilt
    this._sVecB[0] = 0;
    this._sVecB[1] = 1;
    this._sVecB[2] = 0;
    quatRotateVec3(this._sVecC, headQuat, this._sVecB);
    // Project head-up onto head-right-horizontal plane (robust at any yaw!)
    const yawRad = extractHorizontalYawRad(headQuat);
    const rightX = Math.cos(yawRad);
    const rightZ = -Math.sin(yawRad);
    const latTiltSin = clamp(this._sVecC[0] * rightX + this._sVecC[2] * rightZ, -0.75, 0.75);
    const spineDx = latTiltSin * this._spineLeanMeters;
    const spineDy = -(1.0 - Math.sqrt(Math.max(0.1, 1.0 - latTiltSin * latTiltSin))) * this._spineLeanMeters * 0.55;

    nx += rightX * spineDx;
    nz += rightZ * spineDx;
    ny += spineDy;

    // 3. Gentle cervical forward flexion coupling when leaning head forward/down slightly
    const fwdX = -Math.sin(yawRad);
    const fwdZ = -Math.cos(yawRad);
    const fwdPitchSin = clamp(-(this._sVecC[0] * fwdX + this._sVecC[2] * fwdZ), -0.65, 0.65);
    if (fwdPitchSin < 0) {
      // Leaning chin forward slightly moves eyes gently closer along gaze horizon
      const flexAmt = Math.min(0.065, -fwdPitchSin * 0.085);
      nx += fwdX * flexAmt;
      nz += fwdZ * flexAmt;
    }

    this._neckPos[0] = nx;
    this._neckPos[1] = ny;
    this._neckPos[2] = nz;
    if (out) {
      out[0] = nx;
      out[1] = ny;
      out[2] = nz;
    }
    return this._neckPos;
  }

  /**
   * Ingests a linear accelerometer sample (from `DeviceMotionEvent` or synthetic test).
   * Accepts `{ tMs, linAcc, accWithGravity, screenRotDeg, headQuat, rawWorldQuat, omega }`.
   */
  ingestAcceleration({
    tMs,
    linAcc = null,
    accWithGravity = null,
    screenRotDeg = 90,
    headQuat = null,
    rawWorldQuat = null,
    omega = null,
    isIosHint = false,
    hasOrientation = true,
  } = {}) {
    if (!Number.isFinite(tMs)) return;
    const qHead = isVecLike(headQuat, 4) ? headQuat : [0, 0, 0, 1];
    const qGrav = isVecLike(rawWorldQuat, 4) ? rawWorldQuat : qHead;

    // Self-calibrate accelerometer sign convention (iOS WebKit emits negated acceleration vs W3C/Android).
    // Only vote once valid orientation is available so pre-orientation tilted frames cannot corrupt sign!
    if (hasOrientation && isVecLike(accWithGravity, 3) && this._signVotes < 20) {
      const gx = Number(accWithGravity[0]) || 0;
      const gy = Number(accWithGravity[1]) || 0;
      const gz = Number(accWithGravity[2]) || 0;
      const gMag = Math.hypot(gx, gy, gz);
      if (gMag > 6.5 && gMag < 13.5) {
        remapDeviceVectorToLandscape(this._sVecA, gx, gy, gz, screenRotDeg);
        // In RH Y-up world, upward reaction force to gravity is +Y = [0, +9.81, 0].
        // Rotate measured device gravity vector into world frame: Android/W3C gives +Y, iOS WebKit gives -Y!
        quatRotateVec3(this._sVecB, qGrav, this._sVecA);
        if (Math.abs(this._sVecB[1]) > 3.5) {
          const observedSign = this._sVecB[1] >= 0 ? 1 : -1;
          this._signScore += observedSign;
          this._accelSign = this._signScore >= 0 ? 1 : -1;
          this._signVotes += 1;
        }
      }
    } else if (this._signVotes === 0 && isIosHint) {
      this._accelSign = -1;
    }

    let axDev = NaN;
    let ayDev = NaN;
    let azDev = NaN;
    if (isVecLike(linAcc, 3) && Number.isFinite(linAcc[0]) && Number.isFinite(linAcc[1]) && Number.isFinite(linAcc[2])) {
      axDev = Number(linAcc[0]) * this._accelSign;
      ayDev = Number(linAcc[1]) * this._accelSign;
      azDev = Number(linAcc[2]) * this._accelSign;
    } else if (hasOrientation && isVecLike(accWithGravity, 3) && Number.isFinite(accWithGravity[0])) {
      // Fallback: strip gravity vector [0, +g, 0] rotated into device landscape frame using gravity-fused quat
      remapDeviceVectorToLandscape(
        this._sVecA,
        Number(accWithGravity[0]) * this._accelSign,
        Number(accWithGravity[1]) * this._accelSign,
        Number(accWithGravity[2]) * this._accelSign,
        screenRotDeg
      );
      quatConjugate(this._sQuatInv, qGrav);
      this._sVecB[0] = 0;
      this._sVecB[1] = GRAVITY_MPS2;
      this._sVecB[2] = 0;
      quatRotateVec3(this._sVecC, this._sQuatInv, this._sVecB);
      this._sVecA[0] -= this._sVecC[0];
      this._sVecA[1] -= this._sVecC[1];
      this._sVecA[2] -= this._sVecC[2];
      // Already remapped into landscape coordinates; skip second remap below
      this._integrateLandscapeLinearAcc(tMs, this._sVecA[0], this._sVecA[1], this._sVecA[2], qHead, omega);
      return;
    } else {
      return;
    }

    remapDeviceVectorToLandscape(this._sVecA, axDev, ayDev, azDev, screenRotDeg);
    this._integrateLandscapeLinearAcc(tMs, this._sVecA[0], this._sVecA[1], this._sVecA[2], qHead, omega);
  }

  _integrateLandscapeLinearAcc(tMs, lx, ly, lz, qHead, omega) {
    // Rotate device-landscape linear acceleration into recentered world RH Y-up frame
    this._sVecB[0] = lx;
    this._sVecB[1] = ly;
    this._sVecB[2] = lz;
    quatRotateVec3(this._sVecC, qHead, this._sVecB);
    let wx = clamp(this._sVecC[0], -7.5, 7.5);
    let wy = clamp(this._sVecC[1], -7.5, 7.5);
    let wz = clamp(this._sVecC[2], -7.5, 7.5);

    const prevMs = this._lastMotionMs;
    this._lastMotionMs = tMs;
    this._hasMotion = true;
    if (prevMs < 0) {
      this._lastWorldAcc[0] = wx;
      this._lastWorldAcc[1] = wy;
      this._lastWorldAcc[2] = wz;
      this._recentPeakWorldAccZ = Math.abs(wz);
      this._recentPeakWorldAccZMs = tMs;
      return;
    }

    const dtSec = clamp((tMs - prevMs) / 1000, 0.002, 0.08);
    const omegaMag = isVecLike(omega, 3) ? Math.hypot(omega[0], omega[1], omega[2]) : 0;

    // Stationary bias tracking & ZUPT variance check
    const rawMag = Math.hypot(wx, wy, wz);
    if (rawMag < 0.22 && omegaMag < 0.15) {
      this._accelBias[0] += 0.04 * (wx - this._accelBias[0]);
      this._accelBias[1] += 0.04 * (wy - this._accelBias[1]);
      this._accelBias[2] += 0.04 * (wz - this._accelBias[2]);
    }
    wx -= this._accelBias[0];
    wy -= this._accelBias[1];
    wz -= this._accelBias[2];

    // Subtract centripetal/lever-arm artifact gating when spinning head rapidly:
    // pure head turns around the neck produce centrifugal acceleration on the phone IMU
    const rotSuppression = omegaMag > 0.35
      ? (1.0 / (1.0 + Math.pow((omegaMag - 0.35) * 1.8, 2.0)))
      : 1.0;
    wx *= rotSuppression;
    wy *= rotSuppression;
    wz *= rotSuppression;

    this._lastWorldAcc[0] = wx;
    this._lastWorldAcc[1] = wy;
    this._lastWorldAcc[2] = wz;
    this._recentPeakWorldAccZ = Math.max(
      this._recentPeakWorldAccZ * Math.exp(-dtSec / 0.16),
      Math.abs(wz)
    );
    this._recentPeakWorldAccZMs = tMs;

    const cleanMag = Math.hypot(wx, wy, wz);
    this._accVarEma += 0.18 * (cleanMag - this._accVarEma);

    // Noise deadband per axis (eliminates MEMS random walk)
    const deadband = 0.14;
    const ax = Math.abs(wx) <= deadband ? 0 : (wx - Math.sign(wx) * deadband);
    const ay = Math.abs(wy) <= deadband ? 0 : (wy - Math.sign(wy) * deadband);
    const az = Math.abs(wz) <= deadband ? 0 : (wz - Math.sign(wz) * deadband);

    const isStill = cleanMag < 0.19 && this._accVarEma < 0.22 && omegaMag < 0.18;
    if (isStill) {
      this._stationaryMs = Math.min(5000, this._stationaryMs + dtSec * 1000);
    } else {
      this._stationaryMs = 0;
    }

    // ZUPT (Zero-Velocity Update) when stationary; leaky velocity integration when moving
    const velTau = isStill ? 0.055 : 0.36;
    const velDecay = Math.exp(-dtSec / velTau);
    this._vel[0] = clamp((this._vel[0] + ax * dtSec * this._accelGainXY) * velDecay, -1.2, 1.2);
    this._vel[1] = clamp((this._vel[1] + ay * dtSec * this._accelGainXY * 0.85) * velDecay, -0.9, 0.9);
    this._vel[2] = clamp((this._vel[2] + az * dtSec * this._accelGainZ) * velDecay, -1.3, 1.3);

    // Elastic drift-return keeps user grounded near origin over long dark-room sessions while
    // holding active leans smoothly for several seconds!
    const posTau = this._stationaryMs > 650 ? 2.6 : 6.8;
    const posDecay = Math.exp(-dtSec / posTau);
    const softCap = (v, lim) => {
      const knee = lim * 0.72;
      const a = Math.abs(v);
      if (a <= knee) return v;
      const span = Math.max(0.02, lim - knee);
      return Math.sign(v) * (knee + span * Math.tanh((a - knee) / span));
    };

    this._linPos[0] = softCap(this._linPos[0] * posDecay + this._vel[0] * dtSec, this._maxLinPosX);
    this._linPos[1] = softCap(this._linPos[1] * posDecay + this._vel[1] * dtSec, this._maxLinPosY);
    this._linPos[2] = softCap(this._linPos[2] * posDecay + this._vel[2] * dtSec, this._maxLinPosZ);
  }

  samplePosition(out, headQuat, nowMs = -1) {
    // Gently decay stale inertial offset if DeviceMotion stops delivering events
    if (this._hasMotion && nowMs >= 0 && this._lastMotionMs >= 0 && nowMs - this._lastMotionMs > 180) {
      this._vel[0] *= 0.85;
      this._vel[1] *= 0.85;
      this._vel[2] *= 0.85;
      this._linPos[0] *= 0.992;
      this._linPos[1] *= 0.992;
      this._linPos[2] *= 0.992;
    }
    this.computeBiomechanicalPos(this._neckPos, headQuat);
    const px = this._neckPos[0] + this._linPos[0];
    const py = this._neckPos[1] + this._linPos[1];
    const pz = this._neckPos[2] + this._linPos[2];
    this._outPos[0] = px;
    this._outPos[1] = py;
    this._outPos[2] = pz;
    if (out) {
      out[0] = px;
      out[1] = py;
      out[2] = pz;
    }
    return this._outPos;
  }

  /**
   * Computes world-frame incremental delta `(bio(headQuatNow) - bio(anchorQuatAtLoss)) + _linPos`
   * during dark-room tracking-loss fallback so lateral roll/flexion stays strictly aligned to world
   * axes regardless of the heading yaw when tracking was lost.
   */
  sampleFallbackDelta(out, headQuatNow, anchorQuatAtLoss, nowMs = -1) {
    if (this._hasMotion && nowMs >= 0 && this._lastMotionMs >= 0 && nowMs - this._lastMotionMs > 180) {
      this._vel[0] *= 0.85;
      this._vel[1] *= 0.85;
      this._vel[2] *= 0.85;
      this._linPos[0] *= 0.992;
      this._linPos[1] *= 0.992;
      this._linPos[2] *= 0.992;
    }
    this.computeBiomechanicalPos(this._sFallbackPosA, headQuatNow);
    this.computeBiomechanicalPos(this._sFallbackPosB, anchorQuatAtLoss);
    const px = (this._sFallbackPosA[0] - this._sFallbackPosB[0]) + this._linPos[0];
    const py = (this._sFallbackPosA[1] - this._sFallbackPosB[1]) + this._linPos[1];
    const pz = (this._sFallbackPosA[2] - this._sFallbackPosB[2]) + this._linPos[2];
    this._outPos[0] = px;
    this._outPos[1] = py;
    this._outPos[2] = pz;
    if (out) {
      out[0] = px;
      out[1] = py;
      out[2] = pz;
    }
    return this._outPos;
  }
}

function isVecLike(v, minLen) {
  return Boolean(v && typeof v.length === 'number' && v.length >= minLen);
}

function isHealthyTrackingState(rawState) {
  const s = String(rawState || '').trim().toLowerCase();
  return s === 'tracking' || s === 'normal';
}

function hasBlockingFailureReason(rawReason) {
  const s = String(rawReason || '').trim().toLowerCase();
  return Boolean(s && s !== 'none' && s !== 'ok');
}

function isNativeWorldAvailable(statusObj, requestedMode = 'world') {
  if (!statusObj || typeof statusObj !== 'object') return true;
  const st = String(statusObj.trackingState || '').trim().toLowerCase();
  if (st === 'unavailable' || st === 'not_installed' || st === 'permission_denied') {
    return false;
  }
  if (statusObj.headsetPoseSupported === true) {
    return true;
  }
  if (requestedMode === 'imu_3dof') {
    if (statusObj.imu3dofSupported === false) return false;
    return true;
  }
  if (statusObj.arcoreSupported === false || statusObj.arcoreInstalled === false) {
    return false;
  }
  if (statusObj.arkitSupported === false || statusObj.arSupported === false) {
    return false;
  }
  return true;
}

function readScreenOrientationDeg(win) {
  if (!win) return 90;
  if (win.screen && win.screen.orientation && typeof win.screen.orientation.angle === 'number') {
    return win.screen.orientation.angle;
  }
  return typeof win.orientation === 'number' ? win.orientation : 0;
}

export function eulerDegToQuat(out, yawDeg, pitchDeg, rollDeg) {
  // YXZ intrinsic (yaw around Y, pitch around X, roll around Z) matching OpenGL RH head look
  const hy = 0.5 * (Number(yawDeg) || 0) * DEG2RAD;
  const hp = 0.5 * (Number(pitchDeg) || 0) * DEG2RAD;
  const hr = 0.5 * (Number(rollDeg) || 0) * DEG2RAD;
  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  const cp = Math.cos(hp);
  const sp = Math.sin(hp);
  const cr = Math.cos(hr);
  const sr = Math.sin(hr);

  out[0] = cy * sp * cr + sy * cp * sr;
  out[1] = sy * cp * cr - cy * sp * sr;
  out[2] = cy * cp * sr - sy * sp * cr;
  out[3] = cy * cp * cr + sy * sp * sr;
  return quatNormalize(out, out);
}

export function quatToEulerDeg(q) {
  const x = q[0];
  const y = q[1];
  const z = q[2];
  const w = q[3];
  const sinp = clamp(2 * (w * x - y * z), -1, 1);
  const pitch = Math.asin(sinp);
  const yaw = Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y));
  const roll = Math.atan2(2 * (w * z + x * y), 1 - 2 * (x * x + z * z));
  return {
    yawDeg: +(yaw * RAD2DEG).toFixed(3),
    pitchDeg: +(pitch * RAD2DEG).toFixed(3),
    rollDeg: +(roll * RAD2DEG).toFixed(3),
  };
}

const _glQIn = new Float32Array([0, 0, 0, 1]);
const _glFwd = new Float32Array(3);
const _glQNegYaw = new Float32Array([0, 0, 0, 1]);
const _glQPR = new Float32Array([0, 0, 0, 1]);
const _glQBase = new Float32Array([0, 0, 0, 1]);
const _glQGrav = new Float32Array([0, 0, 0, 1]);
const _glQManual = new Float32Array([0, 0, 0, 1]);
const _glQDirect = new Float32Array([0, 0, 0, 1]);

/**
 * Gravity-locked composition of custom Mono manual viewpoint (yaw/pitch/roll) with live VR sensor orientation.
 * Naive left-multiplication `Ry(mYaw)*Rx(mPitch)*qSensor` tilts the yaw axis whenever `mPitch != 0`, causing
 * severe horizon Dutch-roll & binocular stereo discomfort as soon as the user turns their head left/right in VR.
 * Keeping horizontal world-Y yaw outermost (`Ry(mYaw + sYaw) * Rx(mPitch) * Rz(mRoll) * Ry(-sYaw) * qSensor`)
 * guarantees 0.000 deg horizon roll for arbitrary manual pitch + 360 deg head yaw, while smoothly falling back
 * near zenith/nadir poles. Alias-safe when `out === sensorQuat`.
 */
export function composeGravityLockedManualOrientation(out, sensorQuat, manualYawDeg, manualPitchDeg, manualRollDeg) {
  _glQIn[0] = sensorQuat[0];
  _glQIn[1] = sensorQuat[1];
  _glQIn[2] = sensorQuat[2];
  _glQIn[3] = sensorQuat[3];
  quatNormalize(_glQIn, _glQIn);

  const myDeg = Number(manualYawDeg) || 0;
  const mpDeg = Number(manualPitchDeg) || 0;
  const mrDeg = Number(manualRollDeg) || 0;
  if (Math.abs(myDeg) < 1e-6 && Math.abs(mpDeg) < 1e-6 && Math.abs(mrDeg) < 1e-6) {
    quatCopy(out, _glQIn);
    return out;
  }
  if (Math.abs(mpDeg) < 1e-6 && Math.abs(mrDeg) < 1e-6) {
    const hy = 0.5 * myDeg * DEG2RAD;
    _glQBase[0] = 0;
    _glQBase[1] = Math.sin(hy);
    _glQBase[2] = 0;
    _glQBase[3] = Math.cos(hy);
    quatMultiply(out, _glQBase, _glQIn);
    return quatNormalize(out, out);
  }

  _glFwd[0] = 0;
  _glFwd[1] = 0;
  _glFwd[2] = -1;
  quatRotateVec3(_glFwd, _glQIn, _glFwd);
  const horizLen = Math.hypot(_glFwd[0], _glFwd[2]);
  const sYaw = extractHorizontalYawRad(_glQIn);

  const hNeg = -0.5 * sYaw;
  _glQNegYaw[0] = 0;
  _glQNegYaw[1] = Math.sin(hNeg);
  _glQNegYaw[2] = 0;
  _glQNegYaw[3] = Math.cos(hNeg);
  quatMultiply(_glQPR, _glQNegYaw, _glQIn);
  quatNormalize(_glQPR, _glQPR);

  eulerDegToQuat(_glQBase, myDeg + sYaw * RAD2DEG, mpDeg, mrDeg);
  quatMultiply(_glQGrav, _glQBase, _glQPR);
  quatNormalize(_glQGrav, _glQGrav);

  const poleW = smoothstep01((horizLen - 0.08) / 0.18);
  if (poleW >= 0.999) {
    quatCopy(out, _glQGrav);
    return out;
  }
  eulerDegToQuat(_glQManual, myDeg, mpDeg, mrDeg);
  quatMultiply(_glQDirect, _glQManual, _glQIn);
  quatNormalize(_glQDirect, _glQDirect);
  quatSlerp(out, _glQDirect, _glQGrav, poleW);
  return quatNormalize(out, out);
}

/**
 * Generates deterministic 6DoF test/demo replay traces compatible with `SpatialPose` replay schema.
 */
export function buildBuiltInReplayTrace(presetName = 'semicircle_6dof') {
  const samples = [];
  const q = [0, 0, 0, 1];
  if (presetName === 'six_axis_30cm') {
    const waypoints = [
      [0, 0, -0.45, 0, 0],
      [0.30, 0, -0.55, 14, 0],
      [-0.30, 0, -0.55, -14, 0],
      [0, 0.24, -0.55, 0, -10],
      [0, -0.24, -0.55, 0, 10],
      [0, 0, -0.74, 0, 0],
      [0, 0, -0.20, 0, 0],
      [0, 0, -0.45, 0, 0],
    ];
    const stepMs = 900;
    const sub = 18;
    let t = 0;
    for (let i = 0; i < waypoints.length - 1; i++) {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      for (let s = 0; s < sub; s++) {
        const u = s / sub;
        const ease = u * u * (3 - 2 * u);
        const px = a[0] + (b[0] - a[0]) * ease;
        const py = a[1] + (b[1] - a[1]) * ease;
        const pz = a[2] + (b[2] - a[2]) * ease;
        const yaw = a[3] + (b[3] - a[3]) * ease;
        const pitch = a[4] + (b[4] - a[4]) * ease;
        eulerDegToQuat(q, yaw, pitch, 0);
        samples.push({
          t,
          position: [px, py, pz],
          orientation: [q[0], q[1], q[2], q[3]],
          trackingState: 'tracking',
        });
        t += stepMs / sub;
      }
    }
    return samples;
  }

  if (presetName === 'look_around') {
    const total = 180;
    for (let i = 0; i < total; i++) {
      const u = i / total;
      const ang = u * Math.PI * 2;
      const yaw = 42 * Math.sin(ang);
      const pitch = 14 * Math.sin(ang * 2);
      const px = 0.22 * Math.sin(ang);
      const py = 0.08 * Math.cos(ang * 2);
      const pz = -0.14 * Math.sin(ang);
      eulerDegToQuat(q, yaw, pitch, 0);
      samples.push({
        t: i * 33.333,
        position: [px, py, pz],
        orientation: [q[0], q[1], q[2], q[3]],
        trackingState: 'tracking',
      });
    }
    return samples;
  }

  // Default: `semicircle_6dof` — slow, intimate 28s ultra-close-up sculptural 3D inspection loop:
  // Leans right up to the window glass (0.44–0.50m — face-to-face & body close-up!), slowly orbiting
  // ±16.5 cm (±15–17° pure rigid 1:1 3D!) around her sculpted nose, eyes, lips & cheeks, nodding up/down
  // to reveal nose bridge & chin relief, panning down across collarbone/necklace/raised hand/body,
  // orbiting ±16.5 cm across her body & raised hand, and briefly stepping back to 0.90m.
  // Waypoints: [px, py, pz, lookOffsetY, durationMs]
  const targetDepthM = 1.34;
  const keyframes = [
    [ 0.000,  0.160, -0.66,  0.18,  600], // Close-up opening right in front of face/upper chest (0.54m)
    [ 0.000,  0.205, -0.74,  0.21, 1700], // Slowly lean right in face-to-face (0.46m from glass!)
    [ 0.165,  0.205, -0.70,  0.21, 2500], // Slow close-up right orbit (~+15deg) around her 3D nose & cheek
    [ 0.165,  0.205, -0.70,  0.21,  550], // Natural linger at face-right
    [-0.165,  0.205, -0.70,  0.21, 3500], // Slow close-up full 3D sweep across her face to left (~-15deg)
    [-0.165,  0.205, -0.70,  0.21,  550], // Natural linger at face-left
    [ 0.000,  0.265, -0.72,  0.20, 1500], // Gently peek slightly from above across her forehead & nose bridge
    [ 0.000,  0.135, -0.73,  0.20, 1500], // Gently peek slightly from below across her nose tip, lips & chin
    [ 0.000, -0.145, -0.72, -0.13, 2400], // Slow close-up vertical pan DOWN across neck, pendant, raised hand & chest
    [ 0.165, -0.145, -0.68, -0.13, 2400], // Slow close-up right orbit across raised hand, shoulders & chest
    [ 0.165, -0.145, -0.68, -0.13,  500], // Linger at body-right
    [-0.165, -0.145, -0.68, -0.13, 3300], // Slow close-up sweep left across raised hand, chest & 3D bottom sill
    [-0.165, -0.145, -0.68, -0.13,  500], // Linger at body-left
    [ 0.000,  0.060, -0.76,  0.08, 2100], // Slowly rise & lean in ultra-close (0.44m from glass!)
    [ 0.000,  0.060, -0.76,  0.08,  550], // Linger ultra-close
    [ 0.150,  0.030, -0.30,  0.03, 2300], // Smoothly step back (0.90m) right-side to feel whole 3D portal window
    [-0.110,  0.080, -0.38,  0.08, 1900], // Gentle left-side close-in approach
    [ 0.000,  0.160, -0.66,  0.18, 1600], // Glide right back up close for seamless loop
  ];
  const sampleStepMs = 33.333;
  let tMs = 0;
  for (let k = 0; k < keyframes.length - 1; k++) {
    const a = keyframes[k];
    const b = keyframes[k + 1];
    const segMs = b[4];
    const steps = Math.max(1, Math.round(segMs / sampleStepMs));
    for (let s = 0; s < steps; s++) {
      const u = s / steps;
      // Quintic C2 smootherstep for silky, natural human head motion
      const ease = u * u * u * (u * (u * 6 - 15) + 10);
      const px = a[0] + (b[0] - a[0]) * ease;
      const py = a[1] + (b[1] - a[1]) * ease;
      const pz = a[2] + (b[2] - a[2]) * ease;
      const lookY = a[3] + (b[3] - a[3]) * ease;
      const lookDist = Math.max(0.45, targetDepthM + pz);
      // Natural human head gaze focused right onto the face/body target height inside the window
      const yaw = Math.atan2(px, lookDist) * RAD2DEG * 0.72;
      const pitch = Math.atan2(lookY - py, lookDist) * RAD2DEG * 0.75;
      eulerDegToQuat(q, yaw, pitch, 0);
      samples.push({
        t: tMs,
        position: [px, py, pz],
        orientation: [q[0], q[1], q[2], q[3]],
        trackingState: 'tracking',
      });
      tMs += segMs / steps;
    }
  }
  return samples;
}

/**
 * Computes normalized left-eye horizontal lens shift in NDC [-0.45, +0.45] for VR SBS optical centering.
 * Prefers exact physical screen width (`landscapeWidthMm` from Android/iOS `SpatialDisplay.getDisplayMetrics()`)
 * so left/right stereo image centers sit at exact `ipdMm` (default 63 mm) physical distance on the phone screen.
 */
export function computeOpticalLensShiftLeft(ipdMm, bufW, dpr, manualLensDistancePx, displayMetrics, lockHalfScreen = false) {
  if (lockHalfScreen) return 0.0;
  const halfW = Math.max(1, bufW * 0.5);
  if (Number.isFinite(manualLensDistancePx) && manualLensDistancePx > 0) {
    const lensPx = manualLensDistancePx * Math.max(1, dpr || 1);
    return clamp(1.0 - lensPx / halfW, -0.45, 0.45);
  }
  const widthMm = Number(displayMetrics?.landscapeWidthMm ?? displayMetrics?.screenWidthMm ?? 0);
  if (Number.isFinite(widthMm) && widthMm >= 80 && widthMm <= 360) {
    const targetIpdMm = clamp(Number(ipdMm) || 63, 55, 72);
    // Ideal physical distance between L and R optical centers is targetIpdMm; half screen is widthMm/2.
    return clamp(1.0 - targetIpdMm / (widthMm * 0.5), -0.45, 0.45);
  }
  return 0.0;
}

function oneEuroAlpha(dtSec, cutoffHz) {
  const tau = 1.0 / (2.0 * Math.PI * Math.max(0.05, cutoffHz));
  return 1.0 / (1.0 + tau / Math.max(1e-4, dtSec));
}

export class SixDofPoseController {
  constructor(options = {}) {
    this._nowFn =
      typeof options.now === 'function'
        ? options.now
        : () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    this._window = options.window !== undefined ? options.window : (typeof window !== 'undefined' ? window : null);
    this._posePlugin =
      options.posePlugin !== undefined
        ? options.posePlugin
        : (globalThis?.Capacitor?.Plugins?.SpatialPose || null);
    this._displayPlugin =
      options.displayPlugin !== undefined
        ? options.displayPlugin
        : (globalThis?.Capacitor?.Plugins?.SpatialDisplay || null);

    this._predictionSec = clamp(Number(options.predictionMs ?? 18) / 1000, 0, 0.05);
    // Translation latency compensation (2026-12-09): predict the head position to photon time from the native
    // camera/pose timestamp, so translation stays in step with the gyro-predicted rotation.
    this._translationPrediction = Boolean(options.translationPrediction);
    // With accelerometer telemetry, keep only the IMU-verified stationary absorption (Stage 1); the heuristic
    // oscillation damping and Z confirmation stages otherwise swallow real head sways and delay lean-ins.
    this._guardImuOnly = Boolean(options.guardImuOnly);
    // Absorb VIO motion only when it contradicts the IMU (VIO acceleration the accelerometer did not feel), so slow
    // steady head motion (near-zero acceleration, indistinguishable from rest for an accelerometer) is never eaten.
    this._guardConsistency = Boolean(options.guardConsistency);
    this._vioRing = [];
    this._consWinSec = clamp(Number(options.consistencyWindowMs ?? 250) / 1000, 0.10, 0.40);
    this._consThresh = clamp(Number(options.consistencyThresh ?? 0.15), 0.0, 1.0);
    this._consSpan = clamp(Number(options.consistencySpan ?? 0.30), 0.05, 1.0);
    this.lastVioAccel = 0;
    this._displayLatencyMs = clamp(Number(options.displayLatencyMs ?? 16), 0, 60);
    // Capacitor native->WebView bridge minimum transit floor (baked into hostMs - ev.t); Qiyu local WS is ~2ms.
    this._bridgeLatencyMs = clamp(Number(options.bridgeLatencyMs ?? 0), 0, 30);
    this._qvrBridgeLatencyMs = clamp(Number(options.qvrBridgeLatencyMs ?? 2), 0, 15);
    this._maxPredictionMs = clamp(Number(options.maxPredictionMs ?? 90), 0, 150);
    this._predVelWindowMs = clamp(Number(options.predictVelWindowMs ?? 80), 30, 200);
    // Filter-before-predict pipeline (2026-12-10): smooth raw capture-time poses first, then predict
    // forward to photon time (+ compensated One-Euro group delay) so translation & gyro rotation arrive
    // in exact phase lock without post-prediction low-pass lag.
    this._filterBeforePredict = Boolean(options.filterBeforePredict);
    this._timeAlignOrientFusion = Boolean(options.timeAlignOrientFusion);
    this._lpfLagComp = clamp(Number(options.lpfLagComp ?? 0.65), 0.0, 1.0);
    this._lpfLagCapMs = clamp(Number(options.lpfLagCapMs ?? 24), 0, 45);
    this._predVelDecayMs = clamp(Number(options.predictVelDecayMs ?? 0), 0, 200);
    this._predVelAlpha = clamp(Number(options.predictVelAlpha ?? 0.6), 0.15, 1.0);
    this._predNoiseFloorMps = clamp(Number(options.predNoiseFloorMps ?? 0.012), 0.0, 0.08);
    this._liveLeverArmSync = Boolean(options.liveLeverArmSync);
    this._filtCapPos = new Float32Array([0, 0, 0]);
    this._filtCapDeriv = new Float32Array([0, 0, 0]);
    this._filtCapCutoff = new Float32Array([3.5, 3.5, 3.5]);
    this._filtCapLastMs = -1;
    this._hasFiltCapPos = false;
    this._lastCamRelQuat = new Float32Array([0, 0, 0, 1]);
    this._hasLastCamRelQuat = false;
    // 24-entry gyro orientation history ring buffer for zero-lag time-aligned camera-gyro fusion
    this._orientHist = [];
    this._sQuatE = new Float32Array([0, 0, 0, 1]);
    // Shells without a separate camera exposure timestamp (Android ARCore) stamp processing time in ev.t.
    this._nominalCaptureLagMs = clamp(Number(options.nominalCaptureLagMs ?? 30), 0, 80);
    // Standalone ADSP 6DoF headsets (Qiyu QVR @ 75Hz) already fuse IMU+cameras with minimal transport lag.
    this._qvrCaptureLagMs = clamp(Number(options.qvrCaptureLagMs ?? 4), 0, 30);
    this._predHist = [];           // [{c: captureHostMs, x, y, z}]
    this._predVel = [0, 0, 0];
    this._nativeClockOffsetMs = NaN;
    this._nativeClockOffsetT = -1;
    this._lastCaptureHostMs = -1;
    this._lossGraceMs = Number.isFinite(options.lossGraceMs) ? Number(options.lossGraceMs) : 180;
    this._fallbackTransitionMs = Number.isFinite(options.fallbackTransitionMs)
      ? Math.max(1, Number(options.fallbackTransitionMs))
      : 300;
    this._stalePoseTimeoutMs = Number.isFinite(options.stalePoseTimeoutMs)
      ? Math.max(50, Number(options.stalePoseTimeoutMs))
      : 300;
    this._directNativeConsumerActive = false;
    this._slerpAlpha = clamp(Number(options.slerpAlpha ?? 0.14), 0.02, 1.0);
    this._positionSmoothing = Boolean(options.positionSmoothing);
    this._oneEuroMinCutoff = clamp(Number(options.oneEuroMinCutoff ?? 1.6), 0.3, 25.0);
    this._oneEuroZMinCutoff = clamp(Number(options.oneEuroZMinCutoff ?? 1.3), 0.3, 25.0);
    this._oneEuroBeta = clamp(Number(options.oneEuroBeta ?? 10.0), 0.0, 80.0);
    this._oneEuroDCutoff = clamp(Number(options.oneEuroDCutoff ?? 1.0), 0.2, 10.0);
    this._posDeadbandM = clamp(Number(options.posDeadbandM ?? 0.0015), 0.0, 0.01);
    this._relocJumpGuard = Boolean(options.relocJumpGuard);
    this._occluderAccumGuard = options.occluderAccumGuard !== undefined
      ? Boolean(options.occluderAccumGuard)
      : this._relocJumpGuard;
    this._relocBlendThresholdM = clamp(Number(options.relocBlendThresholdM ?? 0.032), 0.015, 0.30);
    this._relocAbsorbThresholdM = clamp(Number(options.relocAbsorbThresholdM ?? 0.056), 0.035, 2.0);
    this._relocZAbsorbThresholdM = clamp(Number(options.relocZAbsorbThresholdM ?? 0.046), 0.030, 1.5);
    this._workspaceTether = Boolean(options.workspaceTether);
    this._tetherMaxX = clamp(Number(options.tetherMaxX ?? 1.25), 0.40, 8.0);
    this._tetherMaxY = clamp(Number(options.tetherMaxY ?? 0.72), 0.30, 4.0);
    this._tetherMaxZNear = clamp(Number(options.tetherMaxZNear ?? 2.25), 0.22, 8.0);
    this._tetherMaxZFar = clamp(Number(options.tetherMaxZFar ?? 1.25), 0.40, 8.0);
    this._roomWalkableBounds = null;
    this._xyGain = clamp(Number(options.xyGain ?? 1.0), 0.4, 3.0);
    this._zGain = clamp(Number(options.zGain ?? 1.0), 0.4, 3.0);
    this._leverArm = [
      Number(options.leverArmMeters?.[0] || 0),
      Number(options.leverArmMeters?.[1] || 0),
      Number(options.leverArmMeters?.[2] || 0),
    ];
    this._neckVec = [
      Number(options.neckVectorMeters?.[0] ?? DEFAULT_NECK_VEC[0]),
      Number(options.neckVectorMeters?.[1] ?? DEFAULT_NECK_VEC[1]),
      Number(options.neckVectorMeters?.[2] ?? DEFAULT_NECK_VEC[2]),
    ];

    this.source = 'manual'; // 'manual' | 'web_gyro' | 'native' | 'replay'
    this.nativeMode = 'world'; // 'world' | 'imu_3dof' | 'night_6dof' | 'replay'
    this.nativeDof = 6; // 6 for ARCore/ARKit/6DoF headset, 3 for gravity-fused IMU 3DoF
    this.nightModeActive = false;
    this.nightFallbackActive = false;
    this._nightAutoFallback = options.nightAutoFallback !== undefined ? Boolean(options.nightAutoFallback) : true;
    this.onNightFallbackChange = typeof options.onNightFallbackChange === 'function' ? options.onNightFallbackChange : null;
    this._lieDownRecenter = false;
    this.postureMode = normalizePostureMode(options.postureMode, 'upright');
    if (this.postureMode !== 'upright') this._lieDownRecenter = true;
    this.trackingState = 'manual';
    this.trackingFailureReason = 'none';
    this.nativeStatus = null;
    this.displayMetrics = null;
    this.poseHz = 0;
    this.imuHz = 0;
    this.relocAbsorbedCount = 0;
    this.relocBlendedCount = 0;
    this.occluderDampedCount = 0;
    this.stationaryOccluderAbsorbedCount = 0;
    this.lastStationaryConf = 0;
    this.lastLinAccMag = 0;

    // 32-slot sliding IMU linear-acceleration & angular-velocity ring buffer (320ms window)
    // for 3-axis IMU-gated stationary occluder filtering (rejects near/mid/far passing occluders on X/Y/Z!)
    this._imuMotionCap = 32;
    this._imuLinAccTimes = new Float64Array(32);
    this._imuLinAccMags = new Float32Array(32);
    this._imuOmegaMags = new Float32Array(32);
    this._imuMotionHead = 0;
    this._imuMotionLen = 0;
    this._lastLinAccHostMs = -1;
    this._realMotionLatchUntilMs = -1;
    this._realMotionHardCapMs = -1;

    // Non-IMU X/Y multi-depth occluder oscillation state (parity with Z guard)
    this._xyOscEnergy = 0;
    this._xLastDir = 0;
    this._yLastDir = 0;
    this._xySameDirSec = 0;
    this._xySinceLastBurstSec = 999;

    // Night-mode biomechanical + accelerometer inertial 6DoF estimator
    this._nightEstimator = new InertialNight6DofEstimator({
      neckVectorMeters: options.nightNeckVectorMeters || NIGHT_NECK_VEC,
    });
    this._devMotionActive = false;
    this._motionPermGranted = false;
    this._orientPermGranted = false;
    this._boundOnDeviceMotion = (ev) => this._onDeviceMotion(ev);
    this._nightPosScratch = new Float32Array(3);
    this._nightAccScratch = new Float32Array(3);
    this._nightRawQuatScratch = new Float32Array([0, 0, 0, 1]);
    this._nightRawInvScratch = new Float32Array([0, 0, 0, 1]);
    this._isIosUa = typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent || '');

    // Multi-depth occluder incremental Z-accumulation state (Item 2)
    this._prevRawWorldQuat = new Float32Array([0, 0, 0, 1]);
    this._hasPrevRawWorldQuat = false;
    this._zVelEma = 0;
    this._zOscEnergy = 0;
    this._zLastDir = 0;
    this._zSameDirSec = 0;
    this._zSameDirFrames = 0;
    this._zSinceLastBurstSec = 999;
    this._zPendingCredit = 0;
    this._zUnconfirmedAdmitted = 0;
    this._zPendingAgeSec = 0;
    this._zTravelVelEma = 0;
    this._zReversalGuardUntilMs = -1;
    this._zReversalGuardHardCapMs = -1;
    this._zReversalBlockedDir = 0;
    this._zReversalHoldZ = 0;

    // Manual 6DoF state (world RH Y-up: +X right, +Y up, -Z forward toward window)
    this._manualPos = new Float32Array([0, 0, 0]);
    this._manualYawDeg = 0;
    this._manualPitchDeg = 0;
    this._manualRollDeg = 0;
    this._manualQuat = new Float32Array([0, 0, 0, 1]);
    this._manualQuatOverride = false;

    // Native / Replay 6DoF state
    this._nativeStarted = false;
    this._nativeListeners = [];
    this._hasOrigin = false;
    this._originPos = new Float32Array([0, 0, 0]);
    this._qOriginYawInv = new Float32Array([0, 0, 0, 1]);
    this._nativeRelPos = new Float32Array([0, 0, 0]);
    this._prevRawWorldPos = new Float32Array([0, 0, 0]);
    this._lastRawWorldQuat = new Float32Array([0, 0, 0, 1]);
    this._hasPrevRawWorldPos = false;
    this._lastTrustedPos = new Float32Array([0, 0, 0]);
    this._nativeTrackingHealthy = false;
    this._qNativeFused = new Float32Array([0, 0, 0, 1]);
    this._qNativePredicted = new Float32Array([0, 0, 0, 1]);
    this._qAnchorAtLoss = new Float32Array([0, 0, 0, 1]);
    this._omega = new Float32Array([0, 0, 0]);
    this._omegaFiltered = new Float32Array([0, 0, 0]);
    this._gyroBias = new Float32Array([0, 0, 0]);
    this._hasClockOffset = false;
    this._clockOffsetMs = 0;
    this._lastNativePoseHostMs = -1;
    this._lastNativePoseSensorMs = NaN;
    this._lastImuHostMs = -1;
    this._lastImuNativeMs = NaN;
    this._lossStartMs = -1;
    this._wasDegraded = false;
    this._recoveryStartMs = -1;
    this._recoveryDelta = new Float32Array([0, 0, 0]);
    this._lastSampledPos = new Float32Array([0, 0, 0]);
    this._smoothPos = new Float32Array([0, 0, 0]);
    this._smoothDeriv = new Float32Array([0, 0, 0]);
    this._smoothLastMs = -1;
    this._hasSmoothPos = false;
    this._hasNativeOrient = false;
    this._poseRateWinStartMs = -1;
    this._poseRateWinCount = 0;
    this._imuRateWinStartMs = -1;
    this._imuRateWinCount = 0;
    this._nativeStartMs = -1;
    this._postRecoveryUntilMs = -1;
    this._consecutiveBlendSteps = 0;
    this._prevStepVel = new Float32Array([0, 0, 0]);
    this._hasPrevStepVel = false;
    // 16-frame trusted pose history ring buffer for pre-loss VIO divergence rollback (Feedback #5)
    this._histCap = 16;
    this._histTimes = new Float64Array(16);
    this._histPos = new Float32Array(16 * 3);
    this._histHead = 0;
    this._histLen = 0;
    this._preLossRollbackApplied = false;

    // Web DeviceOrientation (3DoF + neck-pivot) state
    this._webGyroActive = false;
    this._hasWebOrigin = false;
    this._qWebSensor = new Float32Array([0, 0, 0, 1]);
    this._qWebOriginYawInv = new Float32Array([0, 0, 0, 1]);
    this._qWebHead = new Float32Array([0, 0, 0, 1]);
    this._webNeckPos = new Float32Array([0, 0, 0]);
    this._boundOnDeviceOrientation = (ev) => this._onDeviceOrientation(ev);

    // JS Replay state
    this._replayActive = false;
    this._replaySamples = [];
    this._replayDurationMs = 0;
    this._replayStartMs = 0;
    this._replayLoop = true;

    // Pre-allocated scratch buffers & output object (zero per-frame allocations)
    this._sVecA = new Float32Array(3);
    this._sVecB = new Float32Array(3);
    this._sQuatA = new Float32Array([0, 0, 0, 1]);
    this._sQuatB = new Float32Array([0, 0, 0, 1]);
    this._sQuatC = new Float32Array([0, 0, 0, 1]);
    this._sQuatD = new Float32Array([0, 0, 0, 1]);
    this._out = {
      pos: new Float32Array([0, 0, 0]),
      quat: new Float32Array([0, 0, 0, 1]),
      source: 'manual',
      trackingState: 'manual',
      poseHz: 0,
      imuHz: 0,
    };
  }

  hasNativePosePlugin() {
    return Boolean(this._posePlugin && typeof this._posePlugin.start === 'function');
  }

  hasNativeDisplayPlugin() {
    return Boolean(this._displayPlugin && typeof this._displayPlugin.setImmersiveMode === 'function');
  }

  async refreshNativeStatus() {
    if (this._posePlugin && typeof this._posePlugin.getStatus === 'function') {
      try {
        const st = await this._posePlugin.getStatus();
        if (st && typeof st === 'object') this.nativeStatus = st;
      } catch (_) {}
    }
    return this.nativeStatus;
  }

  async fetchNativeDisplayMetrics() {
    if (this._displayPlugin && typeof this._displayPlugin.getDisplayMetrics === 'function') {
      try {
        const m = await this._displayPlugin.getDisplayMetrics();
        if (m && typeof m === 'object') {
          this.displayMetrics = m;
          return m;
        }
      } catch (_) {}
    }
    return this.displayMetrics;
  }

  async setNativeImmersiveMode({ enabled = true, lockLandscape = false, keepScreenOn = true } = {}) {
    if (!this.hasNativeDisplayPlugin()) return null;
    try {
      const m = await this._displayPlugin.setImmersiveMode({ enabled, lockLandscape, keepScreenOn });
      if (m && typeof m === 'object') {
        this.displayMetrics = this.displayMetrics ? { ...this.displayMetrics, ...m } : m;
      }
      return m;
    } catch (_) {
      return null;
    }
  }

  _resetPredictionState(resetClockOffset = false) {
    this._predHist.length = 0;
    this._predVel[0] = 0;
    this._predVel[1] = 0;
    this._predVel[2] = 0;
    this._lastCaptureHostMs = -1;
    this._vioRing.length = 0;
    this.lastVioAccel = 0;
    this._filtCapPos.fill(0);
    this._filtCapDeriv.fill(0);
    this._filtCapCutoff[0] = this._oneEuroMinCutoff;
    this._filtCapCutoff[1] = this._oneEuroMinCutoff;
    this._filtCapCutoff[2] = this._oneEuroZMinCutoff;
    this._filtCapLastMs = -1;
    this._hasFiltCapPos = false;
    this._hasLastCamRelQuat = false;
    this._orientHist.length = 0;
    if (resetClockOffset) {
      this._nativeClockOffsetMs = NaN;
      this._nativeClockOffsetT = -1;
    }
  }

  _resolveCaptureHostMs(ev, hostMs) {
    let captureMs = hostMs - 25;
    const tNative = Number(ev.t);
    const camMs = Number(ev.cameraTimestampMs);
    const isQvr = ev.source === 'qvr' || this.nativeStatus?.deviceClass === 'qiyu_headset';
    if (Number.isFinite(tNative)) {
      const cand = hostMs - tNative;
      if (!Number.isFinite(this._nativeClockOffsetMs) || cand < this._nativeClockOffsetMs || hostMs - this._nativeClockOffsetT > 2000) {
        this._nativeClockOffsetMs = cand;
        this._nativeClockOffsetT = hostMs;
      } else {
        this._nativeClockOffsetMs += 0.002 * (cand - this._nativeClockOffsetMs); // slow upward drift tracking
      }
      const bridgeLag = isQvr ? (this._bridgeLatencyMs > 0 ? this._qvrBridgeLatencyMs : 0) : this._bridgeLatencyMs;
      if (Number.isFinite(camMs) && camMs <= tNative + 1 && tNative - camMs < 250) {
        captureMs = camMs + this._nativeClockOffsetMs - bridgeLag - (tNative - camMs < 1 ? this._nominalCaptureLagMs : 0);
      } else {
        const lagMs = isQvr ? this._qvrCaptureLagMs : this._nominalCaptureLagMs;
        captureMs = tNative + this._nativeClockOffsetMs - bridgeLag - lagMs;
      }
    }
    return captureMs;
  }

  _recordOrientHistory(hostMs, q) {
    if (!this._timeAlignOrientFusion) return;
    const n = this._orientHist.length;
    if (n > 0 && hostMs <= this._orientHist[n - 1].t) {
      const last = this._orientHist[n - 1];
      last.x = q[0]; last.y = q[1]; last.z = q[2]; last.w = q[3];
      return;
    }
    this._orientHist.push({ t: hostMs, x: q[0], y: q[1], z: q[2], w: q[3] });
    while (this._orientHist.length > 64) this._orientHist.shift();
  }

  _lookupOrientHistory(out, targetMs) {
    const hist = this._orientHist;
    const n = hist.length;
    if (n < 2 || targetMs < hist[0].t - 20 || targetMs > hist[n - 1].t + 10) return false;
    if (targetMs <= hist[0].t) {
      out[0] = hist[0].x; out[1] = hist[0].y; out[2] = hist[0].z; out[3] = hist[0].w;
      return true;
    }
    if (targetMs >= hist[n - 1].t) {
      const last = hist[n - 1];
      out[0] = last.x; out[1] = last.y; out[2] = last.z; out[3] = last.w;
      return true;
    }
    for (let i = n - 2; i >= 0; i--) {
      const a = hist[i];
      const b = hist[i + 1];
      if (targetMs >= a.t && targetMs <= b.t) {
        const u = (b.t - a.t) > 1e-3 ? clamp((targetMs - a.t) / (b.t - a.t), 0, 1) : 0;
        this._sQuatD[0] = a.x; this._sQuatD[1] = a.y; this._sQuatD[2] = a.z; this._sQuatD[3] = a.w;
        this._sQuatE[0] = b.x; this._sQuatE[1] = b.y; this._sQuatE[2] = b.z; this._sQuatE[3] = b.w;
        quatSlerp(out, this._sQuatD, this._sQuatE, u);
        return true;
      }
    }
    return false;
  }

  _recordPredictionSample(ev, hostMs, resetHistory, resolvedCaptureMs = NaN) {
    const captureMs = Number.isFinite(resolvedCaptureMs) ? resolvedCaptureMs : this._resolveCaptureHostMs(ev, hostMs);
    if (resetHistory || (this._predHist.length && captureMs <= this._predHist[this._predHist.length - 1].c)) {
      if (resetHistory) {
        this._predHist.length = 0;
        this._predVel[0] = 0;
        this._predVel[1] = 0;
        this._predVel[2] = 0;
        this._hasFiltCapPos = false;
        this._filtCapLastMs = -1;
        this._filtCapDeriv.fill(0);
      }
      if (this._predHist.length && captureMs <= this._predHist[this._predHist.length - 1].c) return;
    }

    // Filter-before-predict: smooth capture-time position once per native pose (no post-prediction LPF lag!)
    if (this._filterBeforePredict && this._positionSmoothing) {
      if (!this._hasFiltCapPos || this._filtCapLastMs < 0) {
        this._filtCapPos[0] = this._nativeRelPos[0];
        this._filtCapPos[1] = this._nativeRelPos[1];
        this._filtCapPos[2] = this._nativeRelPos[2];
        this._filtCapDeriv.fill(0);
        this._filtCapCutoff[0] = this._oneEuroMinCutoff;
        this._filtCapCutoff[1] = this._oneEuroMinCutoff;
        this._filtCapCutoff[2] = this._oneEuroZMinCutoff;
        this._filtCapLastMs = captureMs;
        this._hasFiltCapPos = true;
      } else {
        const dtCapSec = clamp((captureMs - this._filtCapLastMs) / 1000, 1 / 240, 0.12);
        this._filtCapLastMs = captureMs;
        const dAlpha = oneEuroAlpha(dtCapSec, this._oneEuroDCutoff);
        for (let i = 0; i < 3; i++) {
          const diff = this._nativeRelPos[i] - this._filtCapPos[i];
          const effDiff = Math.abs(diff) <= this._posDeadbandM
            ? 0
            : diff - Math.sign(diff) * this._posDeadbandM;
          const dv = effDiff / dtCapSec;
          this._filtCapDeriv[i] += dAlpha * (dv - this._filtCapDeriv[i]);
          const baseCutoff = i === 2 ? this._oneEuroZMinCutoff : this._oneEuroMinCutoff;
          const cutoff = baseCutoff + this._oneEuroBeta * Math.abs(this._filtCapDeriv[i]);
          this._filtCapCutoff[i] = cutoff;
          const alpha = oneEuroAlpha(dtCapSec, cutoff);
          this._filtCapPos[i] += alpha * effDiff;
        }
      }
    }

    this._predHist.push({ c: captureMs, x: this._nativeRelPos[0], y: this._nativeRelPos[1], z: this._nativeRelPos[2] });
    while (this._predHist.length > 10) this._predHist.shift();
    this._lastCaptureHostMs = captureMs;
    // Causal (optionally recency-weighted) least-squares velocity over the recent window.
    const win = this._predHist.filter((h) => captureMs - h.c <= this._predVelWindowMs);
    if (win.length >= 3) {
      const decayMs = this._predVelDecayMs;
      let sw = 0;
      let mt = 0;
      const mp = [0, 0, 0];
      for (const h of win) {
        const w = decayMs > 1 ? Math.exp(-(captureMs - h.c) / decayMs) : 1;
        sw += w;
        mt += w * h.c;
        mp[0] += w * h.x;
        mp[1] += w * h.y;
        mp[2] += w * h.z;
      }
      mt /= sw; mp[0] /= sw; mp[1] /= sw; mp[2] /= sw;
      let stt = 0;
      const stp = [0, 0, 0];
      for (const h of win) {
        const w = decayMs > 1 ? Math.exp(-(captureMs - h.c) / decayMs) : 1;
        const dt = (h.c - mt) / 1000;
        stt += w * dt * dt;
        stp[0] += w * dt * (h.x - mp[0]);
        stp[1] += w * dt * (h.y - mp[1]);
        stp[2] += w * dt * (h.z - mp[2]);
      }
      const vAlpha = this._predVelAlpha;
      for (let i = 0; i < 3; i++) {
        const v = stt > 1e-9 ? clamp(stp[i] / stt, -1.5, 1.5) : 0;
        this._predVel[i] += vAlpha * (v - this._predVel[i]);
      }
    }
  }

  getPostureMode() {
    return this.postureMode;
  }

  setPostureMode(mode, { recenterNow = true, preserveManualOffset = false } = {}) {
    const next = normalizePostureMode(mode, 'upright');
    this.postureMode = next;
    this._lieDownRecenter = next !== 'upright';
    if (recenterNow) {
      this.recenter({ postureMode: next, lieDown: this._lieDownRecenter, preserveManualOffset });
    }
    return this.postureMode;
  }

  setDirectNativeConsumerActive(active) {
    this._directNativeConsumerActive = Boolean(active);
    return this._directNativeConsumerActive;
  }

  setTranslationGain({ xyGain, zGain } = {}) {
    if (Number.isFinite(xyGain)) this._xyGain = clamp(Number(xyGain), 0.4, 3.0);
    if (Number.isFinite(zGain)) this._zGain = clamp(Number(zGain), 0.4, 3.0);
    return { xyGain: this._xyGain, zGain: this._zGain };
  }

  /**
   * Sets camera-to-eye lever arm in local phone coordinates (meters, RH Y-up: +Z is back toward eyes).
   * In VR Box mode (~0.095 m behind back camera), removes spurious arc translation & Z-zoom during head turns.
   */
  setLeverArm(vec3Meters) {
    const nx = Number(vec3Meters?.[0] || 0);
    const ny = Number(vec3Meters?.[1] || 0);
    const nz = Number(vec3Meters?.[2] || 0);
    const dx = nx - this._leverArm[0];
    const dy = ny - this._leverArm[1];
    const dz = nz - this._leverArm[2];
    this._leverArm[0] = Number.isFinite(nx) ? nx : 0;
    this._leverArm[1] = Number.isFinite(ny) ? ny : 0;
    this._leverArm[2] = Number.isFinite(nz) ? nz : 0;
    if (this._hasOrigin && (dx !== 0 || dy !== 0 || dz !== 0)) {
      this._sVecA[0] = dx;
      this._sVecA[1] = dy;
      this._sVecA[2] = dz;
      quatRotateVec3(this._sVecB, this._lastRawWorldQuat, this._sVecA);
      this._originPos[0] += this._sVecB[0];
      this._originPos[1] += this._sVecB[1];
      this._originPos[2] += this._sVecB[2];
      if (this._hasPrevRawWorldPos) {
        this._prevRawWorldPos[0] += this._sVecB[0];
        this._prevRawWorldPos[1] += this._sVecB[1];
        this._prevRawWorldPos[2] += this._sVecB[2];
      }
    }
    return [...this._leverArm];
  }

  setPositionSmoothing({ enabled, minCutoff, beta, relocJumpGuard, workspaceTether } = {}) {
    if (enabled !== undefined) this._positionSmoothing = Boolean(enabled);
    if (Number.isFinite(minCutoff)) this._oneEuroMinCutoff = clamp(Number(minCutoff), 0.3, 25.0);
    if (Number.isFinite(beta)) this._oneEuroBeta = clamp(Number(beta), 0.0, 80.0);
    if (relocJumpGuard !== undefined) this._relocJumpGuard = Boolean(relocJumpGuard);
    if (workspaceTether !== undefined) this._workspaceTether = Boolean(workspaceTether);
    this._hasSmoothPos = false;
    this._smoothLastMs = -1;
    this._smoothDeriv.fill(0);
  }

  setWorkspaceTether(enabled) {
    this._workspaceTether = Boolean(enabled);
    return this._workspaceTether;
  }

  setOccluderAccumGuard(enabled) {
    this._occluderAccumGuard = Boolean(enabled);
    return this._occluderAccumGuard;
  }

  _resetOccluderAccumState() {
    quatIdentity(this._prevRawWorldQuat);
    this._hasPrevRawWorldQuat = false;
    this._zVelEma = 0;
    this._zOscEnergy = 0;
    this._zLastDir = 0;
    this._zSameDirSec = 0;
    this._zSameDirFrames = 0;
    this._zSinceLastBurstSec = 999;
    this._zPendingCredit = 0;
    this._zUnconfirmedAdmitted = 0;
    this._zPendingAgeSec = 0;
    this._zTravelVelEma = 0;
    this._zReversalGuardUntilMs = -1;
    this._zReversalGuardHardCapMs = -1;
    this._zReversalBlockedDir = 0;
    this._zReversalHoldZ = 0;
    this._xyOscEnergy = 0;
    this._xLastDir = 0;
    this._yLastDir = 0;
    this._xySameDirSec = 0;
    this._xySinceLastBurstSec = 999;
    this._imuMotionHead = 0;
    this._imuMotionLen = 0;
    this._lastLinAccHostMs = -1;
    this._realMotionLatchUntilMs = -1;
    this._realMotionHardCapMs = -1;
    this.lastStationaryConf = 0;
    this.lastLinAccMag = 0;
  }

  _recordImuMotionSample(hostMs, linAccMag, omegaMag = null) {
    if (!Number.isFinite(hostMs) || !Number.isFinite(linAccMag)) return;
    const accM = Math.max(0, Number(linAccMag));
    const omgM = Number.isFinite(omegaMag)
      ? Math.max(0, Number(omegaMag))
      : Math.hypot(this._omegaFiltered[0], this._omegaFiltered[1], this._omegaFiltered[2]);
    const idx = this._imuMotionHead;
    this._imuLinAccTimes[idx] = hostMs;
    this._imuLinAccMags[idx] = accM;
    this._imuOmegaMags[idx] = omgM;
    this._imuMotionHead = (idx + 1) % this._imuMotionCap;
    if (this._imuMotionLen < this._imuMotionCap) this._imuMotionLen += 1;
    this._lastLinAccHostMs = hostMs;
    this.lastLinAccMag = +accM.toFixed(4);
  }

  _getImuStationaryEnvelope(hostMs, extraOmega = 0, vioSpeed = 0) {
    const hasFreshLinAcc = this._imuMotionLen > 0 && this._lastLinAccHostMs >= 0 && Math.abs(hostMs - this._lastLinAccHostMs) <= 360;
    if (!hasFreshLinAcc) {
      return { hasFreshLinAcc: false, peakLinAcc: 0, robustLinAcc: 0, peakOmega: extraOmega, statConf: 0 };
    }
    let peakAcc = 0;
    let sumSq = 0;
    let maxAdjBurst = 0;
    let curBurst = 0;
    let nWin = 0;
    let peakOmg = Math.max(0, Number(extraOmega) || 0);
    for (let step = 1; step <= this._imuMotionLen; step++) {
      const idx = (this._imuMotionHead - step + this._imuMotionCap) % this._imuMotionCap;
      const age = hostMs - this._imuLinAccTimes[idx];
      if (age < -50) continue;
      if (age > 320) break;
      const aRaw = this._imuLinAccMags[idx];
      const oRaw = Math.max(this._imuOmegaMags[idx], peakOmg * 0.5);
      if (aRaw > peakAcc) peakAcc = aRaw;
      if (this._imuOmegaMags[idx] > peakOmg) peakOmg = this._imuOmegaMags[idx];
      // Subtract centripetal/tangential lever-arm accel margin from pure head rotation (r ~ 7.5cm VR Box pivot)
      // so rotating head in place WITHOUT translating stays cleanly stationary (rejects sweeping occluders!)
      const rotMargin = Math.min(0.42, 0.075 * oRaw * oRaw + 0.055 * oRaw);
      const aExcess = Math.max(0, aRaw - rotMargin);
      sumSq += aExcess * aExcess;
      if (aExcess >= 0.26) {
        curBurst += 1;
        if (curBurst > maxAdjBurst) maxAdjBurst = curBurst;
      } else {
        curBurst = 0;
      }
      nWin += 1;
    }
    // Energy-based RMS + contiguous-burst discriminator:
    // Isolated single-frame tremor/sensor glitches (even 0.38 m/s^2 every 250ms) keep low RMS (<0.16)
    // and maxAdjBurst=1, whereas genuine human acceleration produces contiguous >=2-sample bursts & high RMS!
    const rmsAcc = nWin > 0 ? Math.sqrt(sumSq / nWin) : 0;
    const robustAcc = (maxAdjBurst >= 2 || nWin < 3) ? Math.max(rmsAcc, Math.min(peakAcc, rmsAcc * 1.45)) : rmsAcc;

    // Newton's First Law momentum latch:
    // Sustained genuine translational acceleration (>=2 contiguous samples >=0.26 m/s^2 or RMS >=0.17 m/s^2)
    // arms a smooth glide latch so constant-velocity human walk-in & gentle deceleration near fixed occluders
    // are NEVER absorbed into `_originPos`!
    if ((maxAdjBurst >= 2 && rmsAcc >= 0.17) || rmsAcc >= 0.24) {
      this._realMotionLatchUntilMs = Math.max(this._realMotionLatchUntilMs, hostMs + 1650);
      this._realMotionHardCapMs = hostMs + 2600;
    } else if (this._realMotionLatchUntilMs > 0) {
      if (hostMs > this._realMotionLatchUntilMs || hostMs > this._realMotionHardCapMs || vioSpeed < 0.015) {
        this._realMotionLatchUntilMs = -1;
        this._realMotionHardCapMs = -1;
      } else if (vioSpeed >= 0.03 && vioSpeed <= 1.35) {
        this._realMotionLatchUntilMs = Math.min(this._realMotionHardCapMs, Math.max(this._realMotionLatchUntilMs, hostMs + 500));
      }
    }
    const motionLatched = this._realMotionLatchUntilMs > 0 && hostMs <= this._realMotionLatchUntilMs;
    if (motionLatched) {
      return {
        hasFreshLinAcc: true,
        peakLinAcc: peakAcc,
        robustLinAcc: robustAcc,
        peakOmega: peakOmg,
        statConf: 0,
      };
    }

    // Pure translational stationary confidence (intentionally rotation-decoupled so turning head in place
    // past multi-distance occluders STILL absorbs fake X/Y/Z SLAM drift!):
    //   robustAcc <= 0.16 m/s^2 -> statConf = 1.0 (translationally stationary!)
    //   robustAcc >= 0.32 m/s^2 -> statConf = 0.0 (real human translation!)
    const tAcc = clamp((0.32 - robustAcc) / (0.32 - 0.16), 0, 1);
    const sAcc = tAcc * tAcc * (3 - 2 * tAcc);
    return {
      hasFreshLinAcc: true,
      peakLinAcc: peakAcc,
      robustLinAcc: robustAcc,
      peakOmega: peakOmg,
      statConf: sAcc,
    };
  }

  _setNightFallbackActive(next) {
    const val = Boolean(next);
    if (this.nightFallbackActive !== val) {
      this.nightFallbackActive = val;
      if (this.onNightFallbackChange) {
        try { this.onNightFallbackChange(val, this.trackingFailureReason); } catch (_) {}
      }
    }
  }

  setZNearLimit(maxNearM) {
    if (Number.isFinite(maxNearM)) {
      const wb = this._roomWalkableBounds;
      const roomZSpan = wb ? Math.max(Math.abs(wb.minZ || 0), (wb.maxZ - wb.minZ) + 0.5) : 0;
      this._tetherMaxZNear = clamp(Math.max(Number(maxNearM), roomZSpan), 0.22, 12.0);
    }
    return this._tetherMaxZNear;
  }

  /**
   * Adapts 6DoF workspace tether limits dynamically to the active spatial room's full architectural span
   * so starting from a custom Mono coordinate near one wall and walking all the way to the opposite wall
   * stays strictly 1:1 linear (knee = 0.80 * tetherMax > full room span) with zero premature rubber-banding.
   */
  setRoomWalkableBounds(bounds = null) {
    if (!bounds || typeof bounds !== 'object') {
      this._roomWalkableBounds = null;
      return null;
    }
    const minX = Number.isFinite(bounds.minX) ? bounds.minX : -1.8;
    const maxX = Number.isFinite(bounds.maxX) ? bounds.maxX : 1.8;
    const minY = Number.isFinite(bounds.minY) ? bounds.minY : -1.0;
    const maxY = Number.isFinite(bounds.maxY) ? bounds.maxY : 1.0;
    const minZ = Number.isFinite(bounds.minZ) ? bounds.minZ : -2.2;
    const maxZ = Number.isFinite(bounds.maxZ) ? bounds.maxZ : 1.8;
    this._roomWalkableBounds = { minX, maxX, minY, maxY, minZ, maxZ, finite: Boolean(bounds.finite) };
    const spanX = Math.max(0.5, maxX - minX);
    const spanY = Math.max(0.5, maxY - minY);
    const spanZ = Math.max(0.5, maxZ - minZ);
    // Guarantee the 80% linear knee exceeds full wall-to-wall room traversal from ANY custom starting coordinate!
    this._tetherMaxX = clamp(Math.max(1.25, (spanX + 0.5) / 0.80), 0.40, 12.0);
    this._tetherMaxY = clamp(Math.max(0.72, (spanY + 0.3) / 0.80), 0.30, 6.0);
    this._tetherMaxZNear = clamp(Math.max(this._tetherMaxZNear, (spanZ + 0.5) / 0.94), 0.22, 12.0);
    this._tetherMaxZFar = clamp(Math.max(1.25, (spanZ + 0.5) / 0.80), 0.40, 12.0);
    return { ...this._roomWalkableBounds };
  }

  _pushTrustedHistory(hostMs, rx, ry, rz) {
    const idx = this._histHead;
    this._histTimes[idx] = hostMs;
    const base = idx * 3;
    this._histPos[base] = rx;
    this._histPos[base + 1] = ry;
    this._histPos[base + 2] = rz;
    this._histHead = (idx + 1) % this._histCap;
    if (this._histLen < this._histCap) this._histLen += 1;
  }

  /**
   * When ARKit/ARCore flips from `tracking` -> `limited`/`paused`, inspect the trailing 200ms
   * of trusted poses: if VIO was already diverging rapidly (>= 0.85 m/s) right before failure,
   * roll `_lastTrustedPos` & `_lastSampledPos` back to the last calm pre-blowup pose so recovery
   * never permanently bakes a 0.5-2.0m VIO drift blowup into `_originPos`!
   */
  _rollbackPreLossDivergence(hostMs) {
    if (!this._relocJumpGuard || this._replayActive || this._preLossRollbackApplied || this._histLen < 3) {
      return;
    }
    const latestIdx = (this._histHead - 1 + this._histCap) % this._histCap;
    const latestBase = latestIdx * 3;
    const lx = this._histPos[latestBase];
    const ly = this._histPos[latestBase + 1];
    const lz = this._histPos[latestBase + 2];

    // Walk backward up to ~260ms to check whether trailing motion showed anomalous pre-failure blowup
    let anchorX = lx;
    let anchorY = ly;
    let anchorZ = lz;
    let maxDriftSpeed = 0;
    let foundAnchor = false;
    for (let step = 2; step <= this._histLen; step++) {
      const idx = (this._histHead - step + this._histCap) % this._histCap;
      const dtMs = hostMs - this._histTimes[idx];
      if (dtMs > 300) break;
      const b = idx * 3;
      const d = Math.hypot(lx - this._histPos[b], ly - this._histPos[b + 1], lz - this._histPos[b + 2]);
      const spd = dtMs > 15 ? d / (dtMs / 1000) : 0;
      if (spd > maxDriftSpeed) maxDriftSpeed = spd;
      if (dtMs >= 90) {
        anchorX = this._histPos[b];
        anchorY = this._histPos[b + 1];
        anchorZ = this._histPos[b + 2];
        foundAnchor = true;
      }
    }
    // Distinguish genuine human walking/leaning (backed by active IMU linear accel or motion latch)
    // from true pre-loss VIO runaway divergence (>= 0.95 m/s unbacked, or >= 2.20 m/s with active IMU).
    const imuFresh = this._lastLinAccHostMs >= 0 && Math.abs(hostMs - this._lastLinAccHostMs) <= 260;
    const motionLatched = this._realMotionLatchUntilMs > 0 && hostMs <= this._realMotionLatchUntilMs;
    const imuActiveWalk = imuFresh && (
      motionLatched ||
      (Number.isFinite(this.lastLinAccMag) && this.lastLinAccMag >= 0.45)
    );
    const rollbackSpeedThresh = imuActiveWalk ? 2.20 : 0.95;
    if (foundAnchor && maxDriftSpeed > rollbackSpeedThresh) {
      this._lastTrustedPos[0] = anchorX;
      this._lastTrustedPos[1] = anchorY;
      this._lastTrustedPos[2] = anchorZ;
      this._lastSampledPos[0] = anchorX;
      this._lastSampledPos[1] = anchorY;
      this._lastSampledPos[2] = anchorZ;
      this._smoothPos[0] = anchorX;
      this._smoothPos[1] = anchorY;
      this._smoothPos[2] = anchorZ;
      this._smoothDeriv.fill(0);
      this.relocAbsorbedCount += 1;
      this._preLossRollbackApplied = true;
    }
  }

  _resetNativeTrackingState({ clearCounters = true } = {}) {
    this._hasOrigin = false;
    this._originPos.fill(0);
    quatIdentity(this._qOriginYawInv);
    quatIdentity(this._lastRawWorldQuat);
    this._hasNativeOrient = false;
    this._nativeTrackingHealthy = false;
    this._hasClockOffset = false;
    this._clockOffsetMs = 0;
    this._lastNativePoseHostMs = -1;
    this._lastNativePoseSensorMs = NaN;
    this._lastImuHostMs = -1;
    this._lastImuNativeMs = NaN;
    this._lossStartMs = -1;
    this._wasDegraded = false;
    this._recoveryStartMs = -1;
    this._recoveryDelta.fill(0);
    this._nativeRelPos.fill(0);
    this._prevRawWorldPos.fill(0);
    this._hasPrevRawWorldPos = false;
    this._lastTrustedPos.fill(0);
    this._lastSampledPos.fill(0);
    this._smoothPos.fill(0);
    this._smoothDeriv.fill(0);
    this._smoothLastMs = -1;
    this._hasSmoothPos = false;
    this._omega.fill(0);
    this._omegaFiltered.fill(0);
    quatIdentity(this._qNativeFused);
    quatIdentity(this._qNativePredicted);
    quatIdentity(this._qAnchorAtLoss);
    this._poseRateWinStartMs = -1;
    this._poseRateWinCount = 0;
    this._imuRateWinStartMs = -1;
    this._imuRateWinCount = 0;
    this.poseHz = 0;
    this.imuHz = 0;
    this._nativeStartMs = -1;
    this._postRecoveryUntilMs = -1;
    this._consecutiveBlendSteps = 0;
    this._prevStepVel = new Float32Array([0, 0, 0]);
    this._hasPrevStepVel = false;
    // 16-frame trusted pose history ring buffer for pre-loss VIO divergence rollback (Feedback #5)
    this._histCap = 16;
    this._histTimes = new Float64Array(16);
    this._histPos = new Float32Array(16 * 3);
    this._histHead = 0;
    this._histLen = 0;
    this._preLossRollbackApplied = false;
    this.trackingFailureReason = 'none';
    if (clearCounters) {
      this.relocAbsorbedCount = 0;
      this.relocBlendedCount = 0;
      this.occluderDampedCount = 0;
      this.stationaryOccluderAbsorbedCount = 0;
    }
    this.nativeMode = 'world';
    this.nativeDof = 6;
    this._resetOccluderAccumState();
    this._resetPredictionState(true);
    this._nightEstimator.reset();
    this._setNightFallbackActive(false);
  }

  _resolveHostTimeMs(nativeTMs) {
    const now = this._nowFn();
    if (!Number.isFinite(nativeTMs)) return now;
    const candidateOffset = now - nativeTMs;
    if (!this._hasClockOffset) {
      this._clockOffsetMs = candidateOffset;
      this._hasClockOffset = true;
    } else {
      this._clockOffsetMs += 0.05 * (candidateOffset - this._clockOffsetMs);
    }
    return nativeTMs + this._clockOffsetMs;
  }

  getRecommendedLeverArm(viewMode = 'mono') {
    const reported = this.nativeStatus?.leverArmMeters;
    if (isVecLike(reported, 3)) {
      return [
        Number(reported[0]) || 0,
        Number(reported[1]) || 0,
        Number(reported[2]) || 0,
      ];
    }
    if (
      this.nativeStatus?.headsetPoseSupported === true ||
      this.nativeMode === 'imu_3dof' ||
      this.nativeMode === 'night_6dof' ||
      this.nightModeActive ||
      this.nativeDof === 3
    ) {
      return [0, 0, 0];
    }
    return viewMode === 'sbs' ? [0, 0, 0.072] : [0, 0, 0];
  }

  async _startDeviceMotionListener({ requestPermission = false } = {}) {
    const win = this._window;
    if (!win || typeof win.addEventListener !== 'function') {
      return { ok: false, reason: 'NO_WINDOW' };
    }
    if (this._devMotionActive) return { ok: true };
    if (
      requestPermission &&
      !this._motionPermGranted &&
      typeof win.DeviceMotionEvent !== 'undefined' &&
      typeof win.DeviceMotionEvent.requestPermission === 'function'
    ) {
      try {
        const perm = await win.DeviceMotionEvent.requestPermission();
        if (perm !== 'granted') return { ok: false, reason: 'PERMISSION_DENIED' };
        this._motionPermGranted = true;
      } catch (_) {
        return { ok: false, reason: 'PERMISSION_ERROR' };
      }
    }
    this._devMotionActive = true;
    win.addEventListener('devicemotion', this._boundOnDeviceMotion, true);
    return { ok: true };
  }

  _stopDeviceMotionListener() {
    if (this._devMotionActive && this._window && typeof this._window.removeEventListener === 'function') {
      this._window.removeEventListener('devicemotion', this._boundOnDeviceMotion, true);
    }
    this._devMotionActive = false;
  }

  _onDeviceMotion(ev) {
    if (!this._devMotionActive || !ev) return;
    this.ingestDeviceMotionSample(ev);
  }

  /**
   * Ingests a W3C `DeviceMotionEvent` (or synthetic equivalent) for Night Mode inertial 6DoF
   * AND for accelerometer cross-validation of ARCore/ARKit multi-depth occluder Z jumps.
   */
  ingestDeviceMotionSample(ev) {
    if (!ev || typeof ev !== 'object') return;
    const tMs = Number.isFinite(Number(ev.t)) ? Number(ev.t) : this._nowFn();
    const acc = ev.acceleration || null;
    const accG = ev.accelerationIncludingGravity || null;
    const linAcc = (acc && Number.isFinite(acc.x) && Number.isFinite(acc.y) && Number.isFinite(acc.z))
      ? [Number(acc.x), Number(acc.y), Number(acc.z)]
      : (isVecLike(ev.linAcc, 3) ? ev.linAcc : null);
    const accWithGravity = (accG && Number.isFinite(accG.x) && Number.isFinite(accG.y) && Number.isFinite(accG.z))
      ? [Number(accG.x), Number(accG.y), Number(accG.z)]
      : (isVecLike(ev.accWithGravity, 3) ? ev.accWithGravity : null);
    const screenRotDeg = Number.isFinite(Number(ev.screenRotDeg))
      ? Number(ev.screenRotDeg)
      : readScreenOrientationDeg(this._window);
    let headQuat = this._manualQuat;
    let rawWorldQuat = this._manualQuat;
    let hasOrientation = false;
    if (this.source === 'native' && this._hasNativeOrient) {
      headQuat = this._qNativeFused;
      if (this._hasOrigin) {
        // Reconstruct live gravity-aligned raw orientation tracked continuously by 200Hz IMU even during tracking loss
        quatConjugate(this._nightRawInvScratch, this._qOriginYawInv);
        quatMultiply(this._nightRawQuatScratch, this._nightRawInvScratch, this._qNativeFused);
        quatNormalize(this._nightRawQuatScratch, this._nightRawQuatScratch);
        rawWorldQuat = this._nightRawQuatScratch;
      } else {
        rawWorldQuat = this._lastRawWorldQuat;
      }
      hasOrientation = true;
    } else if (this.source === 'web_gyro' && this._hasWebOrigin) {
      headQuat = this._qWebHead;
      rawWorldQuat = this._qWebSensor;
      hasOrientation = true;
    } else if (this.source === 'manual') {
      hasOrientation = true;
    }
    let omega = this._omegaFiltered;
    const rr = ev.rotationRate;
    if (rr && Number.isFinite(rr.alpha) && Number.isFinite(rr.beta) && Number.isFinite(rr.gamma)) {
      this._nightAccScratch[0] = Number(rr.beta) * DEG2RAD;
      this._nightAccScratch[1] = Number(rr.alpha) * DEG2RAD;
      this._nightAccScratch[2] = Number(rr.gamma) * DEG2RAD;
      if (Math.hypot(this._omegaFiltered[0], this._omegaFiltered[1], this._omegaFiltered[2]) < 1e-4) {
        omega = this._nightAccScratch;
      }
    }
    if (linAcc) {
      this._recordImuMotionSample(
        tMs,
        Math.hypot(linAcc[0], linAcc[1], linAcc[2]),
        Math.hypot(omega[0], omega[1], omega[2])
      );
    } else if (accWithGravity) {
      const gDev = Math.abs(Math.hypot(accWithGravity[0], accWithGravity[1], accWithGravity[2]) - 9.80665);
      this._recordImuMotionSample(tMs, gDev, Math.hypot(omega[0], omega[1], omega[2]));
    }
    this._nightEstimator.ingestAcceleration({
      tMs,
      linAcc,
      accWithGravity,
      screenRotDeg,
      headQuat,
      rawWorldQuat,
      omega,
      isIosHint: this._isIosUa,
      hasOrientation,
    });
  }

  /**
   * Starts VR Box Night Mode (黑夜模式): camera-free inertial 6DoF using gyroscope + accelerometer
   * + biomechanical 2-joint neck/torso model + ZUPT leaky velocity/position integration.
   * Works in complete darkness on iOS & Android phones (both native Capacitor and mobile Safari/Chrome).
   */
  async startNightMode({ record = false } = {}) {
    // Request BOTH iOS Safari/WKWebView motion + orientation permissions simultaneously in the
    // synchronous user-gesture turn BEFORE the first await (teardown / native start) so WebKit's
    // transient user-gesture activation token never expires before fallback to startWebGyro()!
    const win = this._window;
    let motionPermOk = true;
    let orientPermState = this._orientPermGranted ? 'granted' : 'not_required';
    const needsMotionPerm = Boolean(
      win &&
      !this._motionPermGranted &&
      typeof win.DeviceMotionEvent !== 'undefined' &&
      typeof win.DeviceMotionEvent.requestPermission === 'function'
    );
    const needsOrientPerm = Boolean(
      win &&
      !this._orientPermGranted &&
      typeof win.DeviceOrientationEvent !== 'undefined' &&
      typeof win.DeviceOrientationEvent.requestPermission === 'function'
    );
    if (needsMotionPerm || needsOrientPerm) {
      const invokePermSync = (fn) => {
        try {
          return Promise.resolve(fn()).then(
            (perm) => (perm === 'granted' ? 'granted' : 'denied'),
            () => 'error'
          );
        } catch (_) {
          return Promise.resolve('error');
        }
      };
      const motionPermP = needsMotionPerm
        ? invokePermSync(() => win.DeviceMotionEvent.requestPermission())
        : Promise.resolve('not_required');
      const orientPermP = needsOrientPerm
        ? invokePermSync(() => win.DeviceOrientationEvent.requestPermission())
        : Promise.resolve(orientPermState);
      const [mState, oState] = await Promise.all([motionPermP, orientPermP]);
      if (needsMotionPerm) {
        motionPermOk = mState === 'granted';
        if (motionPermOk) this._motionPermGranted = true;
      }
      if (needsOrientPerm) {
        orientPermState = oState;
        if (oState === 'granted') this._orientPermGranted = true;
      }
    }

    if (this._nativeStarted || this._nativeListeners.length > 0) {
      await this.stopNative();
    }
    this.stopWebGyro();
    this.stopReplayTrace();
    this._resetNativeTrackingState();
    this._nightEstimator.reset();
    this.nightModeActive = true;
    this._setNightFallbackActive(false);

    if (motionPermOk) {
      await this._startDeviceMotionListener({ requestPermission: false });
    }

    // Prefer native 200Hz gravity-fused IMU (`imu_3dof`) when running inside Capacitor app
    if (this.hasNativePosePlugin()) {
      const nativeRes = await this.startNativeWorld({ mode: 'imu_3dof', record, _keepNightMode: true });
      if (nativeRes.ok) {
        this.nightModeActive = true;
        this.nativeMode = 'night_6dof';
        this.nativeDof = 6;
        this.trackingState = 'night_6dof';
        if (motionPermOk) {
          await this._startDeviceMotionListener({ requestPermission: false });
        }
        return { ok: true, backend: 'native_imu_night', res: nativeRes.res };
      }
    }

    // Restore nightModeActive + DeviceMotion after failed native stopNative() teardown
    this.nightModeActive = true;
    if (motionPermOk) {
      await this._startDeviceMotionListener({ requestPermission: false });
    }

    // Fallback to Web DeviceOrientation + DeviceMotion (mobile browsers / headless tests).
    // Never re-request iOS DeviceOrientationEvent permission after the user gesture has expired.
    let gyroRes;
    if (orientPermState === 'denied') {
      gyroRes = { ok: false, reason: 'PERMISSION_DENIED' };
    } else if (orientPermState === 'error') {
      gyroRes = { ok: false, reason: 'PERMISSION_ERROR' };
    } else {
      gyroRes = await this.startWebGyro({
        _keepNightMode: true,
        _skipPermissionRequest: orientPermState === 'granted',
      });
    }
    if (gyroRes.ok) {
      this.nightModeActive = true;
      this.nativeMode = 'night_6dof';
      this.trackingState = 'night_6dof';
      if (motionPermOk) {
        await this._startDeviceMotionListener({ requestPermission: false });
      }
      return { ok: true, backend: 'web_imu_night' };
    }

    // Even without Web DeviceOrientation (e.g., desktop test harness), keep nightModeActive usable via synthetic samples
    this.nativeMode = 'night_6dof';
    this.trackingState = 'night_6dof';
    return { ok: false, reason: gyroRes.reason || 'NO_IMU_SENSORS', nightFallbackReady: true };
  }

  async startNativeImu3Dof({ record = false } = {}) {
    return this.startNativeWorld({ mode: 'imu_3dof', record });
  }

  async startNativeWorld({ mode = 'world', record = false, _keepNightMode = false } = {}) {
    if (mode === 'night_6dof' && !_keepNightMode) {
      return this.startNightMode({ record });
    }
    if (!this.hasNativePosePlugin()) {
      return { ok: false, reason: 'NO_NATIVE_PLUGIN' };
    }
    const reqMode = mode === 'imu_3dof' ? 'imu_3dof' : 'world';
    await this.stopNative();
    this.stopWebGyro();
    this.stopReplayTrace();
    this._resetNativeTrackingState();
    this.nightModeActive = Boolean(_keepNightMode);

    try {
      if (typeof this._posePlugin.addListener === 'function') {
        const poseHandle = await this._posePlugin.addListener('pose', (ev) => this.ingestNativePoseSample(ev));
        const imuHandle = await this._posePlugin.addListener('imu', (ev) => this.ingestNativeImuSample(ev));
        this._nativeListeners.push(poseHandle, imuHandle);
      }
      const res = await this._posePlugin.start({ mode: reqMode, record: Boolean(record) });
      this._nativeStarted = true;
      const st = await this.refreshNativeStatus();
      const merged = { ...(st || {}), ...(res && typeof res === 'object' ? res : {}) };
      this.nativeStatus = merged;

      if (!isNativeWorldAvailable(merged, reqMode)) {
        const reason = String(merged.trackingState || 'ARCORE_UNAVAILABLE').toUpperCase();
        await this.stopNative();
        return { ok: false, reason, res: merged };
      }

      this.source = 'native';
      const effectiveMode = (merged.mode === 'imu_3dof' || merged.mode === 'world') ? merged.mode : reqMode;
      this.nativeMode = this.nightModeActive ? 'night_6dof' : effectiveMode;
      this.nativeDof = this.nightModeActive
        ? 6
        : (Number.isFinite(Number(merged.dof))
          ? Number(merged.dof)
          : ((effectiveMode === 'imu_3dof' || (merged.headsetPoseSupported && !merged.pose6dofSupported)) ? 3 : 6));
      this.trackingState = this.nightModeActive ? 'night_6dof' : (merged.trackingState || 'initializing');
      // Opportunistically attach non-blocking DeviceMotion listener for occluder accel cross-check & dark fallback
      if (reqMode === 'world' || this.nightModeActive) {
        this._startDeviceMotionListener({ requestPermission: false }).catch(() => {});
      }
      return { ok: true, res: merged };
    } catch (err) {
      await this.stopNative();
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async startNativeReplay({ poses = null, url = null, loop = true, holdFinal = false, useHardwareImu = false } = {}) {
    if (!this.hasNativePosePlugin()) {
      return { ok: false, reason: 'NO_NATIVE_PLUGIN' };
    }
    await this.stopNative();
    this.stopWebGyro();
    this.stopReplayTrace();
    this._resetNativeTrackingState();

    try {
      if (typeof this._posePlugin.addListener === 'function') {
        const poseHandle = await this._posePlugin.addListener('pose', (ev) => this.ingestNativePoseSample(ev));
        const imuHandle = await this._posePlugin.addListener('imu', (ev) => this.ingestNativeImuSample(ev));
        this._nativeListeners.push(poseHandle, imuHandle);
      }
      const args = { mode: 'replay', loop: Boolean(loop), holdFinal: Boolean(holdFinal), useHardwareImu: Boolean(useHardwareImu) };
      if (Array.isArray(poses) && poses.length > 0) args.poses = poses;
      if (url) args.url = url;
      const res = await this._posePlugin.start(args);
      this._nativeStarted = true;
      this.source = 'native';
      this.trackingState = res?.trackingState || 'replaying';
      return { ok: true, res };
    } catch (err) {
      await this.stopNative();
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async stopNative() {
    const handles = this._nativeListeners.splice(0, this._nativeListeners.length);
    for (const h of handles) {
      try {
        if (h && typeof h.remove === 'function') await h.remove();
      } catch (_) {}
    }
    if (this._nativeStarted && this._posePlugin && typeof this._posePlugin.stop === 'function') {
      try {
        await this._posePlugin.stop();
      } catch (_) {}
    }
    this._nativeStarted = false;
    this._resetNativeTrackingState({ clearCounters: true });
    if (!this._webGyroActive) {
      this._stopDeviceMotionListener();
      this.nightModeActive = false;
      this._setNightFallbackActive(false);
    }
    if (this.source === 'native' || this.source === 'manual') {
      this.source = 'manual';
      this.trackingState = 'manual';
    }
  }

  async exportNativeRecording({ clear = false } = {}) {
    if (!this._posePlugin || typeof this._posePlugin.exportRecording !== 'function') {
      return null;
    }
    return this._posePlugin.exportRecording({ clear: Boolean(clear) });
  }

  async startWebGyro({ _keepNightMode = false, _skipPermissionRequest = false } = {}) {
    const win = this._window;
    if (!win || typeof win.DeviceOrientationEvent === 'undefined') {
      return { ok: false, reason: 'NO_DEVICE_ORIENTATION' };
    }
    if (!win.isSecureContext && typeof navigator !== 'undefined' && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) {
      return { ok: false, reason: 'NEEDS_HTTPS' };
    }
    if (!_skipPermissionRequest && !this._orientPermGranted && typeof win.DeviceOrientationEvent.requestPermission === 'function') {
      try {
        const perm = await win.DeviceOrientationEvent.requestPermission();
        if (perm !== 'granted') return { ok: false, reason: 'PERMISSION_DENIED' };
        this._orientPermGranted = true;
      } catch (_) {
        return { ok: false, reason: 'PERMISSION_ERROR' };
      }
    }
    if (!_keepNightMode) {
      this.nightModeActive = false;
      this._setNightFallbackActive(false);
    }
    if (!this._webGyroActive) {
      this._hasWebOrigin = false;
      this._webGyroActive = true;
      win.addEventListener('deviceorientation', this._boundOnDeviceOrientation, true);
    }
    if (!this._nativeStarted && !this._replayActive) {
      this.source = 'web_gyro';
      this.trackingState = this.nightModeActive ? 'night_6dof' : 'tracking_3dof';
    }
    return { ok: true };
  }

  stopWebGyro() {
    if (this._webGyroActive && this._window) {
      this._window.removeEventListener('deviceorientation', this._boundOnDeviceOrientation, true);
    }
    this._webGyroActive = false;
    this._hasWebOrigin = false;
    if (!this._nativeStarted) {
      this._stopDeviceMotionListener();
      this.nightModeActive = false;
      this._setNightFallbackActive(false);
    }
    if (this.source === 'web_gyro') {
      this.source = 'manual';
      this.trackingState = 'manual';
    }
  }

  _onDeviceOrientation(ev) {
    if (!this._webGyroActive) return;
    if (typeof ev.alpha !== 'number' || typeof ev.beta !== 'number' || typeof ev.gamma !== 'number') return;
    const screenDeg = readScreenOrientationDeg(this._window);
    deviceOrientationToQuaternion(this._qWebSensor, ev.alpha, ev.beta, ev.gamma, screenDeg);
    if (!this._hasWebOrigin) {
      computeRecenterQuat(this._qWebOriginYawInv, this._qWebSensor, {
        lieDown: this._lieDownRecenter,
        postureMode: this.postureMode,
      });
      this._hasWebOrigin = true;
    }
    quatMultiply(this._qWebHead, this._qWebOriginYawInv, this._qWebSensor);
    quatNormalize(this._qWebHead, this._qWebHead);

    // Neck-pivot model: rotating head around neck pivot induces realistic subtle 6DoF translation
    quatRotateVec3(this._sVecA, this._qWebHead, this._neckVec);
    this._webNeckPos[0] = this._sVecA[0] - this._neckVec[0];
    this._webNeckPos[1] = this._sVecA[1] - this._neckVec[1];
    this._webNeckPos[2] = this._sVecA[2] - this._neckVec[2];

    if (this.source !== 'native' && this.source !== 'replay') {
      this.source = 'web_gyro';
      this.trackingState = this.nightModeActive ? 'night_6dof' : 'tracking_3dof';
    }
  }

  /**
   * Ingests a native ARCore/ARKit or replay 6DoF pose event `{ t, position, orientation, trackingState, poseHz }`.
   */
  ingestNativePoseSample(ev) {
    if (!ev || typeof ev !== 'object') return;
    const hostMs = this._nowFn();
    if (!this._replayActive && this.source === 'manual') {
      this._resetNativeTrackingState({ clearCounters: true });
      this.source = 'native';
    } else if (!this._replayActive) {
      this.source = 'native';
    }
    const rawState = String(ev.trackingState ?? 'tracking');
    const rawFailure = ev.trackingFailureReason ?? ev.failureReason ?? 'none';
    this.trackingFailureReason = String(rawFailure || 'none').trim().toLowerCase();
    const healthy = isHealthyTrackingState(rawState) && !hasBlockingFailureReason(rawFailure);
    this.trackingState = this.nightModeActive
      ? 'night_6dof'
      : (rawState || (healthy ? 'tracking' : 'limited'));

    if (Number.isFinite(ev.poseHz) && ev.poseHz > 0) {
      this.poseHz = +Number(ev.poseHz).toFixed(1);
    } else if (this._poseRateWinStartMs < 0) {
      this._poseRateWinStartMs = hostMs;
      this._poseRateWinCount = 0;
    } else {
      this._poseRateWinCount += 1;
      const winDt = hostMs - this._poseRateWinStartMs;
      if (winDt >= 500) {
        this.poseHz = +((this._poseRateWinCount * 1000) / winDt).toFixed(1);
        this._poseRateWinStartMs = hostMs;
        this._poseRateWinCount = 0;
      }
    }

    // Never poison fused orientation or position with paused/limited/invalid ARCore/ARKit frames.
    if (!healthy) {
      if (this._nativeTrackingHealthy || this._lossStartMs < 0) {
        this._rollbackPreLossDivergence(hostMs);
        this._nativeTrackingHealthy = false;
        if (this._lossStartMs < 0) {
          this._lossStartMs = hostMs;
          quatCopy(this._qAnchorAtLoss, this._qNativeFused);
          // Discard bright-room integrated linear velocity/offset so dark-room fallback starts with zero jump!
          this._nightEstimator.resetLinearState();
          this._zPendingCredit = 0;
          this._zUnconfirmedAdmitted = 0;
          this._zPendingAgeSec = 0;
        }
      }
      if (this._nightAutoFallback && !this._replayActive && !this.nightModeActive && (
        this.trackingFailureReason === 'insufficient_light' ||
        this.trackingFailureReason === 'insufficient_features'
      )) {
        this._setNightFallbackActive(true);
        this._startDeviceMotionListener({ requestPermission: false }).catch(() => {});
      }
      return;
    }
    if (!this.nightModeActive && this.nightFallbackActive) {
      this._setNightFallbackActive(false);
    }

    const pos = isVecLike(ev.position, 3) ? ev.position : null;
    const ori = isVecLike(ev.orientation, 4) ? ev.orientation : null;
    if (!pos || !ori) return;

    this._sVecA[0] = Number(pos[0]) || 0;
    this._sVecA[1] = Number(pos[1]) || 0;
    this._sVecA[2] = Number(pos[2]) || 0;

    const rawQ = this._sQuatA;
    rawQ[0] = Number(ori[0]) || 0;
    rawQ[1] = Number(ori[1]) || 0;
    rawQ[2] = Number(ori[2]) || 0;
    rawQ[3] = Number.isFinite(Number(ori[3])) ? Number(ori[3]) : 1;
    quatNormalize(rawQ, rawQ);

    if (ev.coordinateSystem === 'opencv') {
      convertOpenCvPoseToRhYup(this._sVecA, rawQ, this._sVecA, rawQ);
    } else if (ev.coordinateSystem === 'portrait_rh_yup') {
      const rotDeg = Number.isFinite(Number(ev.rawScreenRotationDeg)) ? Number(ev.rawScreenRotationDeg) : 90;
      remapDeviceVectorToLandscape(this._sVecA, this._sVecA[0], this._sVecA[1], this._sVecA[2], rotDeg);
      const hs = -0.5 * rotDeg * DEG2RAD;
      this._sQuatB[0] = 0;
      this._sQuatB[1] = 0;
      this._sQuatB[2] = Math.sin(hs);
      this._sQuatB[3] = Math.cos(hs);
      quatMultiply(this._sQuatC, rawQ, this._sQuatB);
      quatNormalize(rawQ, this._sQuatC);
    }

    quatCopy(this._lastRawWorldQuat, rawQ);

    // Apply camera-to-eye lever arm offset (only for live native camera pose, not replay traces)
    let rawWx = this._sVecA[0];
    let rawWy = this._sVecA[1];
    let rawWz = this._sVecA[2];
    if (!this._replayActive && (this._leverArm[0] !== 0 || this._leverArm[1] !== 0 || this._leverArm[2] !== 0)) {
      quatRotateVec3(this._sVecB, rawQ, this._leverArm);
      rawWx += this._sVecB[0];
      rawWy += this._sVecB[1];
      rawWz += this._sVecB[2];
    }

    if (Number.isFinite(Number(ev.dof))) {
      this.nativeDof = Number(ev.dof);
    }

    if (!this._hasOrigin) {
      this._originPos[0] = rawWx;
      this._originPos[1] = rawWy;
      this._originPos[2] = rawWz;
      computeRecenterQuat(this._qOriginYawInv, rawQ, {
        lieDown: this._lieDownRecenter,
        postureMode: this.postureMode,
      });
      this._hasOrigin = true;
      this._nativeStartMs = hostMs;
      this._prevRawWorldPos[0] = rawWx;
      this._prevRawWorldPos[1] = rawWy;
      this._prevRawWorldPos[2] = rawWz;
      this._hasPrevRawWorldPos = true;
      quatCopy(this._prevRawWorldQuat, rawQ);
      this._hasPrevRawWorldQuat = true;
    }

    // Rotate raw quaternion into recentered posture-aligned virtual world frame
    const relQ = this._sQuatB;
    quatMultiply(relQ, this._qOriginYawInv, rawQ);
    quatNormalize(relQ, relQ);
    quatCopy(this._lastCamRelQuat, relQ);
    this._hasLastCamRelQuat = true;

    // ARKit/ARCore SLAM relocalization, Z-scale pop, multi-frame VIO acceleration spike & tracking-recovery guard.
    let triggerRelocBlend = false;
    const isRecoveringFromLoss = !this._nativeTrackingHealthy && this._hasPrevRawWorldPos && this._lastNativePoseHostMs >= 0;
    const explicitReloc = Boolean(ev.relocalized);
    if (this._relocJumpGuard && !this._replayActive && (isRecoveringFromLoss || explicitReloc)) {
      // Seamless world-origin re-anchor on recovery from PAUSED/LIMITED or native ARKit relocalization
      quatConjugate(this._sQuatC, this._qOriginYawInv);
      quatRotateVec3(this._sVecB, this._sQuatC, this._lastSampledPos);
      const expWx = this._originPos[0] + this._sVecB[0];
      const expWy = this._originPos[1] + this._sVecB[1];
      const expWz = this._originPos[2] + this._sVecB[2];
      const recovJump = Math.hypot(rawWx - expWx, rawWy - expWy, rawWz - expWz);
      if (recovJump > 0.045) {
        this._originPos[0] = rawWx - this._sVecB[0];
        this._originPos[1] = rawWy - this._sVecB[1];
        this._originPos[2] = rawWz - this._sVecB[2];
        this.relocAbsorbedCount += 1;
      }
      // Keep a brief 120ms post-recovery settle window (down from 280ms) so legitimate motion resumes immediately
      this._postRecoveryUntilMs = Math.max(this._postRecoveryUntilMs, hostMs + 120);
      this._consecutiveBlendSteps = 0;
      this._prevStepVel.fill(0);
      this._hasPrevStepVel = false;
      this._preLossRollbackApplied = false;
      // Absorb world-gravity yaw reset (> 4 deg) on tracking recovery using 200Hz gyro-tracked fused orientation.
      // Right-multiply Ry_world(dYawWorld) onto _qOriginYawInv so non-upright postures (supine/side_left/side_right/match)
      // never tilt their virtual horizon relative to gravity!
      if (this._hasNativeOrient) {
        quatConjugate(this._sQuatC, this._qOriginYawInv);
        quatMultiply(this._sQuatD, this._sQuatC, this._qNativeFused);
        quatNormalize(this._sQuatD, this._sQuatD);
        const yawWorldFused = extractHorizontalYawRad(this._sQuatD);
        const yawWorldRaw = extractHorizontalYawRad(rawQ);
        let dYawWorld = yawWorldFused - yawWorldRaw;
        while (dYawWorld > Math.PI) dYawWorld -= Math.PI * 2;
        while (dYawWorld < -Math.PI) dYawWorld += Math.PI * 2;
        if (Math.abs(dYawWorld) > 0.07) {
          const hAdj = 0.5 * dYawWorld;
          this._sQuatC[0] = 0;
          this._sQuatC[1] = Math.sin(hAdj);
          this._sQuatC[2] = 0;
          this._sQuatC[3] = Math.cos(hAdj);
          quatMultiply(this._sQuatD, this._qOriginYawInv, this._sQuatC);
          quatNormalize(this._qOriginYawInv, this._sQuatD);
          quatMultiply(relQ, this._qOriginYawInv, rawQ);
          quatNormalize(relQ, relQ);
          quatCopy(this._lastCamRelQuat, relQ);
          quatConjugate(this._sQuatC, this._qOriginYawInv);
          quatRotateVec3(this._sVecB, this._sQuatC, this._lastSampledPos);
          this._originPos[0] = rawWx - this._sVecB[0];
          this._originPos[1] = rawWy - this._sVecB[1];
          this._originPos[2] = rawWz - this._sVecB[2];
        }
      }
    } else if (
      this._relocJumpGuard &&
      !this._replayActive &&
      this._hasPrevRawWorldPos &&
      this._lastNativePoseHostMs >= 0
    ) {
      const rawSensorT = Number(ev.t);
      const sensorDtMs = (Number.isFinite(rawSensorT) && Number.isFinite(this._lastNativePoseSensorMs))
        ? (rawSensorT - this._lastNativePoseSensorMs)
        : NaN;
      const dtPoseMs = (Number.isFinite(sensorDtMs) && sensorDtMs >= 5 && sensorDtMs <= 250)
        ? sensorDtMs
        : (hostMs - this._lastNativePoseHostMs);
      const worldStepDx = rawWx - this._prevRawWorldPos[0];
      const worldStepDy = rawWy - this._prevRawWorldPos[1];
      const worldStepDz = rawWz - this._prevRawWorldPos[2];
      const worldStepDist = Math.hypot(worldStepDx, worldStepDy, worldStepDz);
      this._sVecB[0] = worldStepDx;
      this._sVecB[1] = worldStepDy;
      this._sVecB[2] = worldStepDz;
      quatRotateVec3(this._sVecB, this._qOriginYawInv, this._sVecB);
      const relStepX = this._sVecB[0];
      const relStepY = this._sVecB[1];
      const relStepZ = Math.abs(this._sVecB[2]);

      const dtSec = clamp(dtPoseMs / 1000, 0.014, 0.10);
      // Frame-rate-invariant limits (equally protective at 60Hz iPhone ARKit AND 30Hz Android ARCore!):
      // Preserves brisk human forward walk-in / arm lean-in toward a single eye (up to 2.10 m/s post-warmup,
      // 1.65 m/s during warmup) while strictly absorbing >=1.35 m/s startup +Z scale-pops & >=2.15 m/s VIO runaways.
      const inStartupWarmup = this._nativeStartMs >= 0 && (hostMs - this._nativeStartMs) < 900;
      const inPostRecovery = this._postRecoveryUntilMs > 0 && hostMs <= this._postRecoveryUntilMs;
      const isForwardApproach = this._sVecB[2] < 0;
      const xySpeedCap = inPostRecovery ? 1.25 : 2.10;
      const zSpeedCap = inPostRecovery
        ? 1.00
        : (inStartupWarmup ? (isForwardApproach ? 1.65 : 1.35) : (isForwardApproach ? 2.10 : 1.75));
      const xyMinFloor = inPostRecovery ? 0.020 : Math.min(0.042, this._relocAbsorbThresholdM);
      const zMinFloor = inPostRecovery
        ? 0.018
        : (inStartupWarmup
          ? (isForwardApproach ? 0.030 : 0.024)
          : (isForwardApproach ? Math.min(0.040, this._relocAbsorbThresholdM) : Math.min(0.034, this._relocZAbsorbThresholdM)));
      const xyAbsorbLim = clamp(xySpeedCap * dtSec, xyMinFloor, 0.095);
      const zAbsorbLim = clamp(zSpeedCap * dtSec, zMinFloor, 0.080);
      const blendLim = clamp((isForwardApproach ? 1.65 : 1.35) * dtSec, this._relocBlendThresholdM, 0.056);

      // Multi-frame VIO acceleration/jerk spike detector: a human head cannot instantaneously jump > 2.35 m/s
      const curVx = relStepX / dtSec;
      const curVy = relStepY / dtSec;
      const curVz = this._sVecB[2] / dtSec;
      const stepSpeed = worldStepDist / dtSec;
      let isAccelSpike = false;
      if (this._hasPrevStepVel && dtSec <= 0.08 && worldStepDist > 0.028) {
        const dvMag = Math.hypot(curVx - this._prevStepVel[0], curVy - this._prevStepVel[1], curVz - this._prevStepVel[2]);
        if (dvMag > 2.35) {
          isAccelSpike = true;
        }
      }
      // Sustained runaway VIO velocity guard (catches ramped 60Hz VIO blowups that sneak under per-frame jerk!)
      const isSustainedRunaway =
        (worldStepDist > 0.026 && stepSpeed > xySpeedCap) ||
        (relStepZ > 0.022 && (relStepZ / dtSec) > zSpeedCap);
      const hitsBlend = this._nativeTrackingHealthy && worldStepDist > blendLim;
      const isRepeatedGlide = hitsBlend && this._consecutiveBlendSteps >= 1 && stepSpeed > (isForwardApproach ? 2.05 : 1.75);

      if (worldStepDist > xyAbsorbLim || relStepZ > zAbsorbLim || isAccelSpike || isSustainedRunaway || isRepeatedGlide) {
        this._originPos[0] += worldStepDx;
        this._originPos[1] += worldStepDy;
        this._originPos[2] += worldStepDz;
        this.relocAbsorbedCount += 1;
        this._prevStepVel.fill(0);
        this._hasPrevStepVel = false;
        this._consecutiveBlendSteps = 0;
      } else {
        const hadPrevVelBefore = this._hasPrevStepVel;
        const prevVzBefore = this._prevStepVel[2];
        this._prevStepVel[0] = curVx;
        this._prevStepVel[1] = curVy;
        this._prevStepVel[2] = curVz;
        this._hasPrevStepVel = true;
        if (hitsBlend) {
          triggerRelocBlend = true;
          this.relocBlendedCount += 1;
          this._consecutiveBlendSteps += 1;
        } else {
          this._consecutiveBlendSteps = 0;
        }

        // Verified Incremental Multi-Depth Occluder 3-Axis Filter (Item 2 + Boost Item 6b):
        // 1) 3-Axis IMU-Gated Stationary Occluder Filter: when hardware linear acceleration + gyro prove
        //    the phone is physically stationary (peakLinAcc < 0.16..0.34 m/s^2, peakOmega < 0.10..0.24 rad/s),
        //    absorb spurious ARCore/ARKit X/Y/Z VIO drift caused by passing near/mid/far occluders directly
        //    into `_originPos` so a stationary phone experiences ~0mm 6DoF corruption!
        // 2) Non-IMU X/Y oscillation damping + frame-rate-invariant pending-credit Z accumulator so even
        //    without accelerometer telemetry, passing multi-depth occluders cancel cleanly while real walk-in
        //    stays >92% responsive with zero air wall.
        if (this._occluderAccumGuard) {
          let headRotSpeed = Math.hypot(this._omegaFiltered[0], this._omegaFiltered[1], this._omegaFiltered[2]);
          if (this._hasPrevRawWorldQuat) {
            const qDot = clamp(
              Math.abs(
                rawQ[0] * this._prevRawWorldQuat[0] +
                rawQ[1] * this._prevRawWorldQuat[1] +
                rawQ[2] * this._prevRawWorldQuat[2] +
                rawQ[3] * this._prevRawWorldQuat[3]
              ),
              0,
              1
            );
            const qRotSpeed = (2.0 * Math.acos(qDot)) / dtSec;
            if (qRotSpeed > headRotSpeed) headRotSpeed = qRotSpeed;
          }

          // Stage 1: 3-Axis Rotation-Decoupled IMU-Gated Stationary Occluder Rejection (X, Y, and Z)
          const rawVioSpeed = worldStepDist / Math.max(dtSec, 0.01);
          const statEnv = this._getImuStationaryEnvelope(hostMs, headRotSpeed, rawVioSpeed);
          if (this._guardConsistency) {
            this._vioRing.push([hostMs / 1000, rawWx, rawWy, rawWz]);
            while (this._vioRing.length > 30 || (this._vioRing.length && hostMs / 1000 - this._vioRing[0][0] > this._consWinSec + 0.01)) this._vioRing.shift();
            let aVio = 0;
            if (this._vioRing.length >= 6) {
              // Quadratic least-squares fit per axis over the last ~250 ms -> VIO-implied acceleration.
              const n = this._vioRing.length;
              let mt = 0;
              for (const r of this._vioRing) mt += r[0];
              mt /= n;
              const T = this._vioRing.map((r) => r[0] - mt);
              const T2 = T.map((t) => t * t);
              const m2 = T2.reduce((a, b) => a + b, 0) / n;
              let s11 = 0, s12 = 0, s22 = 0;
              for (let i = 0; i < n; i++) { const u = T2[i] - m2; s11 += T[i] * T[i]; s12 += T[i] * u; s22 += u * u; }
              const det = s11 * s22 - s12 * s12;
              if (det > 1e-18) {
                let a2 = 0;
                for (let ax = 1; ax <= 3; ax++) {
                  let my = 0;
                  for (const r of this._vioRing) my += r[ax];
                  my /= n;
                  let sy1 = 0, sy2 = 0;
                  for (let i = 0; i < n; i++) { const y = this._vioRing[i][ax] - my; sy1 += T[i] * y; sy2 += (T2[i] - m2) * y; }
                  const c2 = (s11 * sy2 - s12 * sy1) / det;
                  a2 += (2 * c2) * (2 * c2);
                }
                aVio = Math.sqrt(a2);
              }
            }
            this.lastVioAccel = +aVio.toFixed(3);
            const excess = aVio - (statEnv.robustLinAcc || 0) - this._consThresh;
            const u = clamp(excess / this._consSpan, 0, 1);
            statEnv.statConf *= u * u * (3 - 2 * u);
          }
          this.lastStationaryConf = +statEnv.statConf.toFixed(3);
          let effStepX = relStepX;
          let effStepY = relStepY;
          let signedStepZ = this._sVecB[2];
          let remWorldDx = worldStepDx;
          let remWorldDy = worldStepDy;
          let remWorldDz = worldStepDz;
          // Fixed-occluder false-reversal guard (frame-rate-invariant 60Hz/30Hz Newtonian F = ma cross-check
          // + multi-frame drift suppression latch):
          // When walking forward/backward past a fixed desk/chair/hand occluder, ARKit/ARCore VIO can emit
          // either a sharp single-frame opposite-sign Z kick OR a 2-10 frame backward drift (~3-7mm/frame at 60Hz)
          // while hardware IMU linear acceleration shows no matching physical braking/reversal impulse.
          // Absorb ONLY the unbacked opposite-sign Z glitch into `_originPos` and release immediately when real
          // physical braking/reversal occurs or forward travel resumes!
          let zReversalAbsorbed = false;
          const prevRefVz = (hadPrevVelBefore && Math.abs(prevVzBefore) >= Math.abs(this._zTravelVelEma))
            ? prevVzBefore
            : this._zTravelVelEma;
          const obsLinAcc = Math.max(statEnv.robustLinAcc || 0, Number.isFinite(this.lastLinAccMag) ? this.lastLinAccMag : 0);
          const curZDir = Math.abs(signedStepZ) > 0.0012 ? Math.sign(curVz) : 0;
          const latchActive = this._zReversalBlockedDir !== 0
            && this._zReversalGuardUntilMs > 0
            && hostMs <= this._zReversalGuardUntilMs
            && hostMs <= this._zReversalGuardHardCapMs;
          if (latchActive) {
            if (!statEnv.hasFreshLinAcc || obsLinAcc >= 1.35 || (curZDir !== 0 && curZDir !== this._zReversalBlockedDir && Math.abs(curVz) > 0.05)) {
              this._zReversalBlockedDir = 0;
              this._zReversalGuardUntilMs = -1;
              this._zReversalGuardHardCapMs = -1;
              triggerRelocBlend = true;
            } else if (curZDir === this._zReversalBlockedDir) {
              zReversalAbsorbed = true;
              this._zReversalGuardUntilMs = Math.min(this._zReversalGuardHardCapMs, Math.max(this._zReversalGuardUntilMs, hostMs + 140));
            }
          }
          if (!zReversalAbsorbed && statEnv.hasFreshLinAcc && curZDir !== 0 && Math.abs(prevRefVz) > 0.11 && (curVz * prevRefVz < 0) && Math.abs(curVz) > 0.08) {
            const dvZAbs = Math.abs(curVz - prevRefVz);
            const reqAccelZ = dvZAbs / Math.max(0.016, dtSec);
            if (dvZAbs > 0.24 && obsLinAcc < Math.min(2.0, reqAccelZ * 0.25)) {
              zReversalAbsorbed = true;
              this._zReversalBlockedDir = curZDir;
              this._zReversalGuardUntilMs = hostMs + 420;
              this._zReversalGuardHardCapMs = hostMs + 950;
              this._zReversalHoldZ = this._lastSampledPos[2];
            }
          }
          if (zReversalAbsorbed) {
            this._sVecB[0] = 0;
            this._sVecB[1] = 0;
            this._sVecB[2] = signedStepZ;
            quatConjugate(this._sQuatC, this._qOriginYawInv);
            quatRotateVec3(this._sVecB, this._sQuatC, this._sVecB);
            this._originPos[0] += this._sVecB[0];
            this._originPos[1] += this._sVecB[1];
            this._originPos[2] += this._sVecB[2];
            remWorldDx -= this._sVecB[0];
            remWorldDy -= this._sVecB[1];
            remWorldDz -= this._sVecB[2];
            signedStepZ = 0;
            this._prevStepVel[2] = prevRefVz * 0.85;
            this.occluderDampedCount += 1;
          } else {
            const alphaTravel = 1.0 - Math.exp(-dtSec / 0.11);
            this._zTravelVelEma += (curVz - this._zTravelVelEma) * alphaTravel;
          }
          if (statEnv.hasFreshLinAcc && statEnv.statConf > 0.05) {
            const absorbFrac = statEnv.statConf;
            this._originPos[0] += remWorldDx * absorbFrac;
            this._originPos[1] += remWorldDy * absorbFrac;
            this._originPos[2] += remWorldDz * absorbFrac;
            const passFrac = 1.0 - absorbFrac;
            effStepX *= passFrac;
            effStepY *= passFrac;
            signedStepZ *= passFrac;
            if (absorbFrac > 0.75) {
              this._zPendingCredit *= 0.5;
              this._zUnconfirmedAdmitted *= 0.5;
              if (Math.abs(this._zPendingCredit) < 1e-4) this._zPendingCredit = 0;
              if (Math.abs(this._zUnconfirmedAdmitted) < 1e-4) this._zUnconfirmedAdmitted = 0;
            }
            if (worldStepDist * absorbFrac > 0.0012) {
              this.stationaryOccluderAbsorbedCount += 1;
              this.occluderDampedCount += 1;
            }
          }

          // Stage 2: Non-IMU X/Y oscillation occluder damping (rejects reversing X/Y occluder sweeps cleanly)
          const effVx = effStepX / dtSec;
          const effVy = effStepY / dtSec;
          const effVzIn = signedStepZ / dtSec;
          const absStepZ = Math.abs(signedStepZ);
          const absVz = Math.abs(effVzIn);
          const latSpeed = Math.hypot(effVx, effVy);
          this._xySinceLastBurstSec = Math.min(10, this._xySinceLastBurstSec + dtSec);
          this._xyOscEnergy *= Math.exp(-dtSec / 0.80);
          const dirX = Math.abs(effStepX) > 0.0018 ? Math.sign(effStepX) : 0;
          const dirY = Math.abs(effStepY) > 0.0018 ? Math.sign(effStepY) : 0;
          if (dirX !== 0 || dirY !== 0) {
            const xRev = dirX !== 0 && this._xLastDir !== 0 && dirX !== this._xLastDir;
            const yRev = dirY !== 0 && this._yLastDir !== 0 && dirY !== this._yLastDir;
            if ((xRev || yRev) && this._xySinceLastBurstSec < 0.60 && latSpeed > 0.16) {
              const isShort = this._xySameDirSec < 0.28;
              this._xyOscEnergy = clamp(this._xyOscEnergy + (isShort ? 0.52 : 0.12), 0, 1.0);
              this._xySameDirSec = dtSec;
            } else {
              this._xySameDirSec = Math.min(4.0, this._xySameDirSec + dtSec);
              if (this._xySameDirSec >= 0.22 && latSpeed > 0.12) {
                this._xyOscEnergy *= Math.exp(-dtSec / 0.26);
              }
            }
            if (dirX !== 0) this._xLastDir = dirX;
            if (dirY !== 0) this._yLastDir = dirY;
            if (latSpeed > 0.16) this._xySinceLastBurstSec = 0;
          } else {
            this._xySameDirSec = 0;
          }

          let deltaOriginX = 0;
          let deltaOriginY = 0;
          if (this._xyOscEnergy > 0.20) {
            const xyGain = clamp(1.0 / (1.0 + 6.5 * this._xyOscEnergy * this._xyOscEnergy), 0.08, 1.0);
            deltaOriginX = effStepX * (1.0 - xyGain);
            deltaOriginY = effStepY * (1.0 - xyGain);
          }

          this._zSinceLastBurstSec = Math.min(10, this._zSinceLastBurstSec + dtSec);
          this._zOscEnergy *= Math.exp(-dtSec / 0.85);

          let deltaOriginZ = 0;
          let remainingStepZ = signedStepZ;
          let cancelledCredit = false;
          let unwindAdmittedZ = 0;
          if (this._zPendingCredit !== 0 && signedStepZ * this._zPendingCredit < 0 && absStepZ > 0.0005) {
            // Reversal cancels unconfirmed pending Z credit first -> symmetric zero-drift cancellation!
            const cancelZ = Math.abs(signedStepZ) <= Math.abs(this._zPendingCredit)
              ? signedStepZ
              : -this._zPendingCredit;
            this._zPendingCredit += cancelZ;
            deltaOriginZ += cancelZ;
            remainingStepZ = signedStepZ - cancelZ;
            cancelledCredit = true;
            if (Math.abs(this._zPendingCredit) < 1e-4) {
              this._zPendingCredit = 0;
            }
          }
          if (
            this._zPendingCredit === 0 &&
            this._zUnconfirmedAdmitted !== 0 &&
            remainingStepZ * this._zUnconfirmedAdmitted < 0 &&
            Math.abs(remainingStepZ) > 1e-5
          ) {
            // After pending credit cancels, cleanly unwind the tiny unconfirmed camera excursion back to pre-burst origin
            unwindAdmittedZ = Math.abs(remainingStepZ) <= Math.abs(this._zUnconfirmedAdmitted)
              ? remainingStepZ
              : -this._zUnconfirmedAdmitted;
            this._zUnconfirmedAdmitted += unwindAdmittedZ;
            remainingStepZ -= unwindAdmittedZ;
            if (Math.abs(this._zUnconfirmedAdmitted) < 1e-4) {
              this._zUnconfirmedAdmitted = 0;
            }
          }

          const remAbsZ = Math.abs(remainingStepZ);
          const remVz = remainingStepZ / dtSec;
          const absRemVz = Math.abs(remVz);
          const dirZ = absStepZ > 0.0018 ? Math.sign(signedStepZ) : 0;

          if (dirZ !== 0) {
            if (this._zLastDir !== 0 && dirZ !== this._zLastDir) {
              if (this._zSinceLastBurstSec < 0.60 && absVz > 0.16) {
                const isShortBounce = this._zSameDirSec < 0.28;
                const burstBoost = (cancelledCredit || Math.abs(unwindAdmittedZ) > 1e-4)
                  ? (isShortBounce ? 0.30 : 0.08)
                  : (isShortBounce ? 0.56 : 0.10);
                this._zOscEnergy = clamp(this._zOscEnergy + burstBoost, 0, 1.0);
              }
              this._zSameDirSec = dtSec;
              this._zSameDirFrames = 1;
            } else {
              this._zSameDirSec = Math.min(4.0, this._zSameDirSec + dtSec);
              this._zSameDirFrames = Math.min(120, this._zSameDirFrames + 1);
              if (this._zSameDirSec >= 0.22 && absVz > 0.12) {
                this._zOscEnergy *= Math.exp(-dtSec / 0.26);
              }
            }
            this._zLastDir = dirZ;
            if (absVz > 0.16) {
              this._zSinceLastBurstSec = 0;
            }
          } else {
            this._zSameDirSec = 0;
            this._zSameDirFrames = 0;
            this._zVelEma *= Math.exp(-dtSec / 0.12);
            // Expire unconfirmed pending credit silently if user stops moving
            if (this._zPendingCredit !== 0 || this._zUnconfirmedAdmitted !== 0) {
              this._zPendingAgeSec += dtSec;
              if (this._zPendingAgeSec > 0.30) {
                const expDecay = Math.exp(-dtSec / 0.14);
                this._zPendingCredit *= expDecay;
                this._zUnconfirmedAdmitted *= expDecay;
                if (Math.abs(this._zPendingCredit) < 1e-4) this._zPendingCredit = 0;
                if (Math.abs(this._zUnconfirmedAdmitted) < 1e-4) this._zUnconfirmedAdmitted = 0;
              }
            }
          }

          // Multi-cue anomaly rejection (permanently absorbed when triggered; never enters pending credit)
          const oscGain = 1.0 / (1.0 + 7.5 * this._zOscEnergy * this._zOscEnergy);
          let rotGain = 1.0;
          if (headRotSpeed > 0.28 && (absVz > 0.14 || latSpeed > 0.14)) {
            const rotEx = headRotSpeed - 0.28;
            rotGain = 1.0 / (1.0 + 3.2 * rotEx * rotEx);
            if (headRotSpeed > 0.35 && Math.max(absVz, latSpeed) > 0.30 * headRotSpeed) {
              rotGain *= 0.32;
            }
            // Also damp rotation-coupled lateral X/Y occluder shifts when IMU linAcc is absent
            if (!statEnv.hasFreshLinAcc && latSpeed > 0.14) {
              const xyRotGain = clamp(rotGain, 0.08, 1.0);
              const rotDx = effStepX * (1.0 - xyRotGain);
              const rotDy = effStepY * (1.0 - xyRotGain);
              if (Math.abs(rotDx) > Math.abs(deltaOriginX)) deltaOriginX = rotDx;
              if (Math.abs(rotDy) > Math.abs(deltaOriginY)) deltaOriginY = rotDy;
            }
          }
          let latGain = 1.0;
          if (latSpeed > 0.28 && absVz > 0.20 && latSpeed > absVz * 0.85 && this._zSameDirSec < 0.22) {
            latGain = 0.38;
          }
          let accGain = 1.0;
          if (
            this._nightEstimator._hasMotion &&
            this._nightEstimator._lastMotionMs >= 0 &&
            Math.abs(hostMs - this._nightEstimator._lastMotionMs) < 260
          ) {
            const zJerk = Math.abs(curVz - this._zVelEma) / Math.max(dtSec, 0.016);
            const peakAccZ = this._nightEstimator.getRecentPeakWorldAccZ(hostMs);
            if (zJerk > 4.0 && absVz > 0.35 && peakAccZ < 0.45) {
              accGain = 0.22;
            }
          }

          const verifiedGain = clamp(oscGain * rotGain * latGain * accGain, 0.04, 1.0);

          // Time-based confirmation accumulation ramp (identical behavior at 30Hz Android & 60Hz iPhone!):
          // Fast sudden Z bursts (>0.34 m/s) stay buffered in `_zPendingCredit` during the first ~180ms;
          // once sustained in one direction past 180ms, full gain opens AND buffered credit drains smoothly!
          const confirmSec = 0.18;
          let dirGain = 1.0;
          if (!cancelledCredit && remAbsZ > 0.0005) {
            if (absRemVz > 0.34) {
              if (this._zSameDirSec < confirmSec) {
                const u = clamp(this._zSameDirSec / confirmSec, 0, 1);
                dirGain = 0.16 + 0.14 * u;
              } else {
                dirGain = 1.0;
              }
            } else if (absRemVz > 0.18 && this._zSameDirSec < 0.15) {
              const u = clamp(this._zSameDirSec / 0.15, 0, 1);
              dirGain = 0.52 + 0.26 * u;
            }
          }

          // Split remaining step into: permanently rejected (bad cues), deferred pending credit (unconfirmed burst),
          // and immediately admitted camera Z
          const verifiedStepZ = remainingStepZ * verifiedGain;
          const permRejectZ = remainingStepZ - verifiedStepZ;
          const admittedStepZ = verifiedStepZ * dirGain;
          const deferredStepZ = verifiedStepZ - admittedStepZ;

          deltaOriginZ += permRejectZ + deferredStepZ;
          if (Math.abs(deferredStepZ) > 1e-5) {
            this._zPendingCredit = clamp(this._zPendingCredit + deferredStepZ, -0.45, 0.45);
            this._zUnconfirmedAdmitted = clamp(this._zUnconfirmedAdmitted + admittedStepZ, -0.12, 0.12);
            this._zPendingAgeSec = 0;
          }

          // Confirmed unidirectional sustained travel: smoothly drain buffered pending credit back into camera!
          let drainedZ = 0;
          if (
            this._zSameDirSec >= confirmSec &&
            dirZ !== 0 &&
            verifiedGain >= 0.78
          ) {
            this._zUnconfirmedAdmitted = 0;
            if (this._zPendingCredit !== 0 && Math.sign(this._zPendingCredit) === dirZ) {
              const drainFrac = 1.0 - Math.exp(-dtSec / 0.095);
              drainedZ = this._zPendingCredit * drainFrac;
              this._zPendingCredit -= drainedZ;
              if (Math.abs(this._zPendingCredit) < 1e-4) {
                drainedZ += this._zPendingCredit;
                this._zPendingCredit = 0;
              }
              deltaOriginZ -= drainedZ;
            }
          }

          const netAdmittedZ = unwindAdmittedZ + admittedStepZ + drainedZ;
          const effVz = netAdmittedZ / dtSec;
          this._zVelEma += 0.28 * (effVz - this._zVelEma);

          if (this._guardImuOnly && statEnv.hasFreshLinAcc) {
            deltaOriginX = 0;
            deltaOriginY = 0;
            deltaOriginZ = 0;
            this._zPendingCredit = 0;
            this._zUnconfirmedAdmitted = 0;
            this._zPendingAgeSec = 0;
          }
          if (Math.abs(deltaOriginX) > 1e-5 || Math.abs(deltaOriginY) > 1e-5 || Math.abs(deltaOriginZ) > 1e-5) {
            this._sVecB[0] = deltaOriginX;
            this._sVecB[1] = deltaOriginY;
            this._sVecB[2] = deltaOriginZ;
            quatConjugate(this._sQuatC, this._qOriginYawInv);
            quatRotateVec3(this._sVecB, this._sQuatC, this._sVecB);
            this._originPos[0] += this._sVecB[0];
            this._originPos[1] += this._sVecB[1];
            this._originPos[2] += this._sVecB[2];
            this._prevStepVel[2] = effVz;
            if (
              (verifiedGain * dirGain < 0.85 || cancelledCredit || Math.abs(deltaOriginX) > 0.0018 || Math.abs(deltaOriginY) > 0.0018)
              && Math.hypot(deltaOriginX, deltaOriginY, deltaOriginZ) > 0.0018
            ) {
              this.occluderDampedCount += 1;
            }
          }
        }
      }
    }

    const resolvedCapMs = (this._translationPrediction || this._timeAlignOrientFusion)
      ? this._resolveCaptureHostMs(ev, hostMs)
      : NaN;
    if (!this._hasNativeOrient) {
      quatCopy(this._qNativeFused, relQ);
      this._hasNativeOrient = true;
      this._recordOrientHistory(Number.isFinite(resolvedCapMs) ? resolvedCapMs : hostMs, this._qNativeFused);
    } else if (
      this._timeAlignOrientFusion &&
      Number.isFinite(resolvedCapMs) &&
      this._lastImuHostMs > 0 &&
      hostMs - this._lastImuHostMs < 100 &&
      this._lookupOrientHistory(this._sQuatC, resolvedCapMs)
    ) {
      // Delay-compensated gyro-camera fusion: compare delayed camera `relQ` against the historical gyro pose
      // at the EXACT same exposure timestamp `resolvedCapMs`, then apply only the true drift correction to live
      // `_qNativeFused` AND shift `_orientHist` by the same delta so the same drift is never over-corrected!
      quatConjugate(this._sQuatD, this._sQuatC);
      quatMultiply(this._sQuatE, relQ, this._sQuatD); // drift delta in world frame
      quatNormalize(this._sQuatE, this._sQuatE);
      this._sQuatC[0] = 0; this._sQuatC[1] = 0; this._sQuatC[2] = 0; this._sQuatC[3] = 1;
      quatSlerp(this._sQuatD, this._sQuatC, this._sQuatE, this._slerpAlpha);
      quatMultiply(this._sQuatC, this._sQuatD, this._qNativeFused);
      quatNormalize(this._qNativeFused, this._sQuatC);
      for (let hi = 0; hi < this._orientHist.length; hi++) {
        const he = this._orientHist[hi];
        this._sQuatC[0] = he.x; this._sQuatC[1] = he.y; this._sQuatC[2] = he.z; this._sQuatC[3] = he.w;
        quatMultiply(this._sQuatE, this._sQuatD, this._sQuatC);
        quatNormalize(this._sQuatE, this._sQuatE);
        he.x = this._sQuatE[0]; he.y = this._sQuatE[1]; he.z = this._sQuatE[2]; he.w = this._sQuatE[3];
      }
    } else {
      quatSlerp(this._qNativeFused, this._qNativeFused, relQ, this._slerpAlpha);
    }

    this._prevRawWorldPos[0] = rawWx;
    this._prevRawWorldPos[1] = rawWy;
    this._prevRawWorldPos[2] = rawWz;
    this._hasPrevRawWorldPos = true;
    quatCopy(this._prevRawWorldQuat, rawQ);
    this._hasPrevRawWorldQuat = true;

    this._sVecA[0] = rawWx - this._originPos[0];
    this._sVecA[1] = rawWy - this._originPos[1];
    this._sVecA[2] = rawWz - this._originPos[2];
    quatRotateVec3(this._nativeRelPos, this._qOriginYawInv, this._sVecA);

    // Runaway VIO drift anchor clamp (when workspaceTether is enabled in viewing rooms, NOT in 1:1 calib_room):
    // Prevents multi-second silent VIO drift from marooning the user 3-5m away from the spatial video window!
    if (this._workspaceTether && !this._replayActive) {
      const maxRunawayX = this._tetherMaxX * 1.25;
      const maxRunawayY = this._tetherMaxY * 1.25;
      const maxRunawayZNeg = this._tetherMaxZNear * 1.20;
      const maxRunawayZPos = this._tetherMaxZFar * 1.25;
      const cx = clamp(this._nativeRelPos[0], -maxRunawayX, maxRunawayX);
      const cy = clamp(this._nativeRelPos[1], -maxRunawayY, maxRunawayY);
      const cz = clamp(this._nativeRelPos[2], -maxRunawayZNeg, maxRunawayZPos);
      const exX = this._nativeRelPos[0] - cx;
      const exY = this._nativeRelPos[1] - cy;
      const exZ = this._nativeRelPos[2] - cz;
      if (Math.abs(exX) > 1e-4 || Math.abs(exY) > 1e-4 || Math.abs(exZ) > 1e-4) {
        this._sVecB[0] = exX;
        this._sVecB[1] = exY;
        this._sVecB[2] = exZ;
        quatConjugate(this._sQuatC, this._qOriginYawInv);
        quatRotateVec3(this._sVecB, this._sQuatC, this._sVecB);
        this._originPos[0] += this._sVecB[0];
        this._originPos[1] += this._sVecB[1];
        this._originPos[2] += this._sVecB[2];
        this._nativeRelPos[0] = cx;
        this._nativeRelPos[1] = cy;
        this._nativeRelPos[2] = cz;
        this.relocAbsorbedCount += 1;
      }
    }

    if ((!this._nativeTrackingHealthy && this._wasDegraded) || triggerRelocBlend) {
      this._recoveryStartMs = hostMs;
      this._recoveryDelta[0] = this._lastSampledPos[0] - this._nativeRelPos[0];
      this._recoveryDelta[1] = this._lastSampledPos[1] - this._nativeRelPos[1];
      this._recoveryDelta[2] = this._lastSampledPos[2] - this._nativeRelPos[2];
      this._wasDegraded = false;
    }

    this._nativeTrackingHealthy = true;
    this._lossStartMs = -1;
    this._preLossRollbackApplied = false;
    this._lastTrustedPos[0] = this._nativeRelPos[0];
    this._lastTrustedPos[1] = this._nativeRelPos[1];
    this._lastTrustedPos[2] = this._nativeRelPos[2];
    this._pushTrustedHistory(hostMs, this._nativeRelPos[0], this._nativeRelPos[1], this._nativeRelPos[2]);
    this._lastNativePoseHostMs = hostMs;
    if (this._translationPrediction) this._recordPredictionSample(ev, hostMs, triggerRelocBlend, resolvedCapMs);
    const endSensorT = Number(ev.t);
    if (Number.isFinite(endSensorT)) {
      this._lastNativePoseSensorMs = endSensorT;
    }
  }

  _ingestSingleImuSample(rawNativeTMs, wx, wy, wz, coordinateSystem, rawRotDeg, fallbackDtSec = 0) {
    if (coordinateSystem === 'portrait_rh_yup' || Number.isFinite(rawRotDeg)) {
      remapDeviceVectorToLandscape(this._sVecA, wx, wy, wz, Number.isFinite(rawRotDeg) ? rawRotDeg : 90);
      wx = this._sVecA[0];
      wy = this._sVecA[1];
      wz = this._sVecA[2];
    }

    const hostMs = Number.isFinite(rawNativeTMs) ? this._resolveHostTimeMs(rawNativeTMs) : this._nowFn();
    if (this._imuRateWinStartMs < 0) {
      this._imuRateWinStartMs = hostMs;
      this._imuRateWinCount = 0;
    } else {
      this._imuRateWinCount += 1;
      const winDt = hostMs - this._imuRateWinStartMs;
      if (winDt >= 500) {
        if (this.imuHz <= 0) {
          this.imuHz = +((this._imuRateWinCount * 1000) / winDt).toFixed(1);
        }
        this._imuRateWinStartMs = hostMs;
        this._imuRateWinCount = 0;
      }
    }

    // Stationary MEMS gyroscope bias tracking & noise deadband (parity with headpose.js / iOS poseController.js)
    const rawMag = Math.hypot(wx, wy, wz);
    if (rawMag <= 0.012) {
      this._gyroBias[0] += 0.02 * (wx - this._gyroBias[0]);
      this._gyroBias[1] += 0.02 * (wy - this._gyroBias[1]);
      this._gyroBias[2] += 0.02 * (wz - this._gyroBias[2]);
    }
    let cx = wx - this._gyroBias[0];
    let cy = wy - this._gyroBias[1];
    let cz = wz - this._gyroBias[2];
    if (rawMag <= 0.012 && Math.hypot(cx, cy, cz) <= 0.005) {
      cx = 0;
      cy = 0;
      cz = 0;
    }

    let dtSec = -1;
    if (Number.isFinite(rawNativeTMs) && Number.isFinite(this._lastImuNativeMs)) {
      dtSec = (rawNativeTMs - this._lastImuNativeMs) / 1000;
    } else if (this._lastImuHostMs >= 0) {
      dtSec = (hostMs - this._lastImuHostMs) / 1000;
    } else if (fallbackDtSec > 0) {
      dtSec = fallbackDtSec;
    }

    this._omega[0] = cx;
    this._omega[1] = cy;
    this._omega[2] = cz;
    if (Math.hypot(cx, cy, cz) < 0.025) {
      this._omegaFiltered[0] = 0;
      this._omegaFiltered[1] = 0;
      this._omegaFiltered[2] = 0;
    } else {
      const fAlpha = 0.55;
      this._omegaFiltered[0] += fAlpha * (cx - this._omegaFiltered[0]);
      this._omegaFiltered[1] += fAlpha * (cy - this._omegaFiltered[1]);
      this._omegaFiltered[2] += fAlpha * (cz - this._omegaFiltered[2]);
    }

    if (dtSec > 0 && dtSec <= 0.05) {
      if (!this._hasNativeOrient) {
        quatIdentity(this._qNativeFused);
        this._hasNativeOrient = true;
      }
      quatIntegrateOmega(this._qNativeFused, this._qNativeFused, this._omega, dtSec, this._sQuatC);
      if (this._timeAlignOrientFusion) {
        const isQvrImu = this.nativeStatus?.deviceClass === 'qiyu_headset';
        const bridgeLagImu = isQvrImu ? (this._bridgeLatencyMs > 0 ? this._qvrBridgeLatencyMs : 0) : this._bridgeLatencyMs;
        const histT = (Number.isFinite(rawNativeTMs) && Number.isFinite(this._nativeClockOffsetMs))
          ? (rawNativeTMs + this._nativeClockOffsetMs - bridgeLagImu)
          : hostMs;
        this._recordOrientHistory(histT, this._qNativeFused);
      }
    }

    if (Number.isFinite(rawNativeTMs)) {
      this._lastImuNativeMs = rawNativeTMs;
    }
    this._lastImuHostMs = this._nowFn();
  }

  ingestNativeImuSample(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (Number.isFinite(ev.imuHz) && ev.imuHz > 0) {
      this.imuHz = +Number(ev.imuHz).toFixed(1);
    }

    const hostMsImu = this._nowFn();
    const recordLinAccIfPresent = () => {
      if (isVecLike(ev.linAcc, 3)) {
        const ax = Number(ev.linAcc[0]) || 0;
        const ay = Number(ev.linAcc[1]) || 0;
        const az = Number(ev.linAcc[2]) || 0;
        const mag = Number.isFinite(Number(ev.linAccMag)) ? Number(ev.linAccMag) : Math.hypot(ax, ay, az);
        this._recordImuMotionSample(hostMsImu, mag);
      } else if (Number.isFinite(Number(ev.linAccMag))) {
        this._recordImuMotionSample(hostMsImu, Number(ev.linAccMag));
      }
    };

    // Consume full 200Hz micro-batched IMU samples FIRST so `_omegaFiltered` is fresh when recording `linAcc`!
    if (Array.isArray(ev.samples) && ev.samples.length > 0) {
      let inferredFirstDt = 0;
      if (
        !Number.isFinite(this._lastImuNativeMs) &&
        ev.samples.length >= 2 &&
        isVecLike(ev.samples[0], 4) &&
        isVecLike(ev.samples[1], 4)
      ) {
        const stepMs = Number(ev.samples[1][0]) - Number(ev.samples[0][0]);
        if (Number.isFinite(stepMs) && stepMs > 0 && stepMs <= 25) {
          inferredFirstDt = stepMs / 1000;
        }
      }
      for (let i = 0; i < ev.samples.length; i++) {
        const s = ev.samples[i];
        if (isVecLike(s, 4)) {
          this._ingestSingleImuSample(
            Number(s[0]),
            Number(s[1]) || 0,
            Number(s[2]) || 0,
            Number(s[3]) || 0,
            ev.coordinateSystem,
            Number(ev.rawScreenRotationDeg),
            i === 0 ? inferredFirstDt : 0
          );
        }
      }
      recordLinAccIfPresent();
      return;
    }

    const w = isVecLike(ev.omega, 3) ? ev.omega : (isVecLike(ev.rotationRate, 3) ? ev.rotationRate : null);
    if (w) {
      const rawT = Number(ev.t);
      this._ingestSingleImuSample(
        Number.isFinite(rawT) ? rawT : NaN,
        Number(w[0]) || 0,
        Number(w[1]) || 0,
        Number(w[2]) || 0,
        ev.coordinateSystem,
        Number(ev.rawScreenRotationDeg),
        0
      );
    }
    recordLinAccIfPresent();
  }

  startReplayTrace(traceOrPreset, { loop = true } = {}) {
    const isBuiltInPreset = !Array.isArray(traceOrPreset);
    const samples = Array.isArray(traceOrPreset)
      ? traceOrPreset
      : buildBuiltInReplayTrace(typeof traceOrPreset === 'string' ? traceOrPreset : 'semicircle_6dof');
    if (!samples.length) return { ok: false, count: 0 };

    const t0 = Number(samples[0].t ?? samples[0].tMs ?? 0) || 0;
    this._replaySamples = samples.map((s, i) => ({
      t: Math.max(0, (Number(s.t ?? s.tMs ?? i * 33.333) || 0) - t0),
      position: Array.isArray(s.position) && s.position.length >= 3
        ? [Number(s.position[0]) || 0, Number(s.position[1]) || 0, Number(s.position[2]) || 0]
        : [0, 0, 0],
      orientation: Array.isArray(s.orientation) && s.orientation.length >= 4
        ? [Number(s.orientation[0]) || 0, Number(s.orientation[1]) || 0, Number(s.orientation[2]) || 0, Number(s.orientation[3] ?? 1)]
        : [0, 0, 0, 1],
      trackingState: s.trackingState || 'tracking',
    }));
    this._replayDurationMs = Math.max(1, this._replaySamples[this._replaySamples.length - 1].t);
    this._replayStartMs = this._nowFn();
    this._replayLoop = Boolean(loop);
    this._replayActive = true;
    if (isBuiltInPreset) {
      // Built-in showcase traces are authored directly in world-relative meters around origin [0,0,0]
      // so close-up trajectories (e.g. pz = -0.38..-0.74m) preserve exact distance to the floating window!
      this._originPos.fill(0);
      quatIdentity(this._qOriginYawInv);
      this._hasOrigin = true;
    } else {
      this._hasOrigin = false;
    }
    this._hasNativeOrient = false;
    this.source = 'replay';
    this.trackingState = 'replay';
    this.ingestNativePoseSample(this._replaySamples[0]);
    return { ok: true, count: this._replaySamples.length, durationMs: this._replayDurationMs };
  }

  stopReplayTrace() {
    this._replayActive = false;
    this._replaySamples = [];
    if (this.source === 'replay') {
      this.source = this._nativeStarted ? 'native' : (this._webGyroActive ? 'web_gyro' : 'manual');
      this.trackingState = this.source === 'manual' ? 'manual' : 'tracking';
    }
  }

  _tickReplay(nowMs) {
    if (!this._replayActive || !this._replaySamples.length) return;
    let elapsed = Math.max(0, nowMs - this._replayStartMs);
    if (this._replayLoop) {
      elapsed = elapsed % this._replayDurationMs;
    } else if (elapsed > this._replayDurationMs) {
      elapsed = this._replayDurationMs;
    }
    const list = this._replaySamples;
    let idx = 0;
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].t <= elapsed) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const a = list[idx];
    const b = list[Math.min(list.length - 1, idx + 1)];
    const span = Math.max(1e-3, b.t - a.t);
    const alpha = idx < list.length - 1 ? clamp((elapsed - a.t) / span, 0, 1) : 0;

    this._sVecB[0] = a.position[0] + (b.position[0] - a.position[0]) * alpha;
    this._sVecB[1] = a.position[1] + (b.position[1] - a.position[1]) * alpha;
    this._sVecB[2] = a.position[2] + (b.position[2] - a.position[2]) * alpha;
    quatSlerp(this._sQuatC, a.orientation, b.orientation, alpha);

    // Directly inject interpolated replay sample (exact pose, no extra slerp lag)
    const prevAlpha = this._slerpAlpha;
    this._slerpAlpha = 1.0;
    this.ingestNativePoseSample({
      t: elapsed,
      position: this._sVecB,
      orientation: this._sQuatC,
      trackingState: a.trackingState,
      poseHz: 60,
    });
    this._slerpAlpha = prevAlpha;
  }

  setManualPose({ x, y, z, yawDeg, pitchDeg, rollDeg, quat } = {}) {
    if (Number.isFinite(x)) this._manualPos[0] = clamp(x, -6.0, 6.0);
    if (Number.isFinite(y)) this._manualPos[1] = clamp(y, -2.5, 3.0);
    if (Number.isFinite(z)) this._manualPos[2] = clamp(z, -6.0, 6.0);
    if (isVecLike(quat, 4) && Number.isFinite(quat[0]) && Number.isFinite(quat[1]) && Number.isFinite(quat[2]) && Number.isFinite(quat[3])) {
      this._manualQuat[0] = quat[0];
      this._manualQuat[1] = quat[1];
      this._manualQuat[2] = quat[2];
      this._manualQuat[3] = quat[3];
      quatNormalize(this._manualQuat, this._manualQuat);
      const e = quatToEulerDeg(this._manualQuat);
      this._manualYawDeg = e.yawDeg;
      this._manualPitchDeg = e.pitchDeg;
      this._manualRollDeg = e.rollDeg;
      this._manualQuatOverride = true;
    } else {
      if (Number.isFinite(yawDeg)) this._manualYawDeg = clamp(yawDeg, -180, 180);
      if (Number.isFinite(pitchDeg)) this._manualPitchDeg = clamp(pitchDeg, -85, 85);
      if (Number.isFinite(rollDeg)) this._manualRollDeg = clamp(rollDeg, -60, 60);
      eulerDegToQuat(this._manualQuat, this._manualYawDeg, this._manualPitchDeg, this._manualRollDeg);
      this._manualQuatOverride = false;
    }
    return this.getManualPoseSnapshot();
  }

  addManualLookDelta(dYawDeg, dPitchDeg) {
    this._manualYawDeg = ((this._manualYawDeg + (Number(dYawDeg) || 0) + 540) % 360) - 180;
    this._manualPitchDeg = clamp(this._manualPitchDeg + (Number(dPitchDeg) || 0), -80, 80);
    eulerDegToQuat(this._manualQuat, this._manualYawDeg, this._manualPitchDeg, this._manualRollDeg);
    this._manualQuatOverride = false;
  }

  getManualPoseSnapshot() {
    return {
      x: this._manualPos[0],
      y: this._manualPos[1],
      z: this._manualPos[2],
      yawDeg: this._manualYawDeg,
      pitchDeg: this._manualPitchDeg,
      rollDeg: this._manualRollDeg,
      quat: [this._manualQuat[0], this._manualQuat[1], this._manualQuat[2], this._manualQuat[3]],
    };
  }

  recenter({
    lieDown = null,
    postureMode = null,
    anchorYawRad = null,
    anchorPitchRad = null,
    preserveManualOffset = false,
  } = {}) {
    if (postureMode !== null && postureMode !== undefined) {
      this.postureMode = normalizePostureMode(postureMode, 'upright');
      this._lieDownRecenter = this.postureMode !== 'upright';
    } else if (lieDown !== null && lieDown !== undefined) {
      this._lieDownRecenter = Boolean(lieDown);
      this.postureMode = this._lieDownRecenter ? 'supine' : 'upright';
    } else {
      // Preserve active posture mode (side_left / side_right / supine / match / upright) on plain recenter()!
      this._lieDownRecenter = this.postureMode !== 'upright';
    }
    const explicitPosture = (postureMode !== null && postureMode !== undefined) || this.postureMode !== 'upright';
    const recenterOpts = explicitPosture
      ? { lieDown: this._lieDownRecenter, postureMode: this.postureMode }
      : { lieDown: this._lieDownRecenter };
    const hasAnchor = Number.isFinite(anchorYawRad);
    const buildDisplayAnchorQuat = (out, curHeadQ) => {
      let pitchRad = Number.isFinite(anchorPitchRad) ? anchorPitchRad : 0;
      if (!Number.isFinite(anchorPitchRad) && curHeadQ) {
        this._sVecA[0] = 0;
        this._sVecA[1] = 0;
        this._sVecA[2] = -1;
        quatRotateVec3(this._sVecB, curHeadQ, this._sVecA);
        pitchRad = Math.asin(clamp(this._sVecB[1], -0.995, 0.995));
      }
      const cy = Math.cos(0.5 * anchorYawRad);
      const sy = Math.sin(0.5 * anchorYawRad);
      const cp = Math.cos(0.5 * pitchRad);
      const sp = Math.sin(0.5 * pitchRad);
      // Ry(anchorYawRad) * Rx(pitchRad)
      out[0] = cy * sp;
      out[1] = sy * cp;
      out[2] = -sy * sp;
      out[3] = cy * cp;
      return quatNormalize(out, out);
    };

    if (!preserveManualOffset) {
      this._manualPos[0] = 0;
      this._manualPos[1] = 0;
      this._manualPos[2] = 0;
      this._manualYawDeg = 0;
      this._manualPitchDeg = 0;
      this._manualRollDeg = 0;
      quatIdentity(this._manualQuat);
      this._manualQuatOverride = false;
    }

    const isExplicitPostureChange = postureMode !== null && postureMode !== undefined;
    const isFullPostureSwitch = isExplicitPostureChange && this.postureMode !== 'upright';
    const allowKeepNative = this.source === 'native' || this._replayActive;
    const keepNativeAnchor = Boolean(allowKeepNative && (hasAnchor || isExplicitPostureChange) && this._hasOrigin && this._hasPrevRawWorldPos);
    if (keepNativeAnchor) {
      // Re-anchor world origin position to current head position & recompute origin orientation directly
      // in raw gravity-aligned space so switching between upright / supine / side_left / side_right / match
      // OR recentering in any posture preserves live tracking with zero frame blink!
      this._originPos[0] = this._prevRawWorldPos[0];
      this._originPos[1] = this._prevRawWorldPos[1];
      this._originPos[2] = this._prevRawWorldPos[2];
      quatConjugate(this._sQuatB, this._qOriginYawInv);
      if (hasAnchor && !isFullPostureSwitch) {
        buildDisplayAnchorQuat(this._sQuatA, this._hasNativeOrient ? this._qNativeFused : null);
        quatMultiply(this._sQuatC, this._sQuatB, this._sQuatA);
        quatNormalize(this._sQuatC, this._sQuatC);
      } else {
        quatCopy(this._sQuatC, this._lastRawWorldQuat);
      }
      computeRecenterQuat(this._sQuatD, this._sQuatC, recenterOpts);
      quatMultiply(this._sQuatA, this._sQuatD, this._sQuatB);
      quatNormalize(this._sQuatA, this._sQuatA);
      quatCopy(this._qOriginYawInv, this._sQuatD);
      if (this._hasNativeOrient) {
        quatMultiply(this._sQuatC, this._sQuatA, this._qNativeFused);
        quatNormalize(this._qNativeFused, this._sQuatC);
        quatCopy(this._qNativePredicted, this._qNativeFused);
        quatCopy(this._qAnchorAtLoss, this._qNativeFused);
        quatCopy(this._lastCamRelQuat, this._qNativeFused);
      }
    } else {
      this._hasOrigin = false;
      this._originPos.fill(0);
      quatIdentity(this._qOriginYawInv);
      this._hasNativeOrient = false;
      this._nativeTrackingHealthy = false;
      this._prevRawWorldPos.fill(0);
      this._hasPrevRawWorldPos = false;
      this._nativeStartMs = -1;
      this._lastNativePoseHostMs = -1;
      this._lastImuHostMs = -1;
      this._lastImuNativeMs = NaN;
      this._hasClockOffset = false;
      this._clockOffsetMs = 0;
      quatIdentity(this._qNativeFused);
      quatIdentity(this._qNativePredicted);
      quatIdentity(this._qAnchorAtLoss);
      if (this.source === 'manual') {
        this.nativeMode = 'world';
        this.nativeDof = 6;
        this.relocAbsorbedCount = 0;
        this.relocBlendedCount = 0;
        this.occluderDampedCount = 0;
        this.stationaryOccluderAbsorbedCount = 0;
      }
    }

    this._lossStartMs = -1;
    this._wasDegraded = false;
    this._recoveryStartMs = -1;
    this._recoveryDelta.fill(0);
    this._nativeRelPos.fill(0);
    this._lastTrustedPos.fill(0);
    this._lastSampledPos.fill(0);
    this._smoothPos.fill(0);
    this._smoothDeriv.fill(0);
    this._smoothLastMs = -1;
    this._hasSmoothPos = false;
    this._omegaFiltered.fill(0);
    this._prevStepVel.fill(0);
    this._hasPrevStepVel = false;
    this._histHead = 0;
    this._histLen = 0;
    this._preLossRollbackApplied = false;
    this._postRecoveryUntilMs = -1;
    this._consecutiveBlendSteps = 0;
    this._lastNativePoseSensorMs = NaN;

    if ((hasAnchor || isExplicitPostureChange) && this._hasWebOrigin) {
      quatConjugate(this._sQuatB, this._qWebOriginYawInv);
      if (hasAnchor && !isFullPostureSwitch) {
        buildDisplayAnchorQuat(this._sQuatA, this._qWebHead);
        quatMultiply(this._sQuatC, this._sQuatB, this._sQuatA);
        quatNormalize(this._sQuatC, this._sQuatC);
      } else {
        quatCopy(this._sQuatC, this._qWebSensor);
      }
      computeRecenterQuat(this._sQuatD, this._sQuatC, recenterOpts);
      quatMultiply(this._sQuatA, this._sQuatD, this._sQuatB);
      quatNormalize(this._sQuatA, this._sQuatA);
      quatCopy(this._qWebOriginYawInv, this._sQuatD);
      quatMultiply(this._sQuatC, this._sQuatA, this._qWebHead);
      quatNormalize(this._qWebHead, this._sQuatC);
    } else {
      this._hasWebOrigin = false;
      quatIdentity(this._qWebHead);
    }
    this._webNeckPos.fill(0);
    this._resetOccluderAccumState();
    this._resetPredictionState(!keepNativeAnchor);
    this._nightEstimator.reset();
  }

  /**
   * Full tracking reset across manual, WebGyro, and Native 6DoF/3DoF state.
   * Called on clip switches, mode switches, or explicit recenter/re-anchor actions.
   */
  resetTracking({ reason = 'recenter', mode = null, preserveManualOffset = false } = {}) {
    const isClipOrModeReset = reason === 'loadClip' || reason === 'modeSwitch' || reason === 'stopNative';
    if (!preserveManualOffset) {
      this._manualPos[0] = 0;
      this._manualPos[1] = 0;
      this._manualPos[2] = 0;
      this._manualYawDeg = 0;
      this._manualPitchDeg = 0;
      this._manualRollDeg = 0;
      quatIdentity(this._manualQuat);
      this._manualQuatOverride = false;
    }
    this._hasWebOrigin = false;
    quatIdentity(this._qWebHead);
    this._webNeckPos.fill(0);
    this._resetNativeTrackingState({ clearCounters: true });
    if (mode === 'imu_3dof' || mode === 'night_6dof' || mode === 'world' || mode === 'replay') {
      this.nativeMode = mode;
      this.nativeDof = mode === 'imu_3dof' ? 3 : 6;
    }
    if (this.source === 'manual' || isClipOrModeReset) {
      if (this.source === 'manual') {
        this.trackingState = 'manual';
      } else if (this.source === 'native' && this._nativeStarted) {
        this.trackingState = 'initializing';
      }
    }
    return {
      ok: true,
      reason,
      source: this.source,
      nativeMode: this.nativeMode,
      nativeDof: this.nativeDof,
    };
  }

  /**
   * Samples the unified 6DoF head pose (`pos: [x,y,z]`, `quat: [qx,qy,qz,qw]`) with zero allocations.
   */
  sample(nowMs = this._nowFn()) {
    if (this._replayActive) {
      this._tickReplay(nowMs);
    }

    const out = this._out;
    out.source = this.source;
    out.trackingState = this.trackingState;
    out.poseHz = this.poseHz;
    out.imuHz = this.imuHz;

    if ((this.source === 'native' || this.source === 'replay') && this._hasNativeOrient) {
      // Predict forward slightly with filtered 200Hz IMU omega to minimize motion-to-photon latency without jitter
      if (this.source === 'native' && this._lastImuHostMs > 0 && nowMs - this._lastImuHostMs < 80 && this._predictionSec > 0) {
        const wMag = Math.hypot(this._omegaFiltered[0], this._omegaFiltered[1], this._omegaFiltered[2]);
        if (wMag > 0.015) {
          quatIntegrateOmega(this._qNativePredicted, this._qNativeFused, this._omegaFiltered, this._predictionSec, this._sQuatC);
          quatCopy(out.quat, this._qNativePredicted);
        } else {
          quatCopy(this._qNativePredicted, this._qNativeFused);
          quatCopy(out.quat, this._qNativeFused);
        }
      } else {
        quatCopy(this._qNativePredicted, this._qNativeFused);
        quatCopy(out.quat, this._qNativeFused);
      }

      // Stale native pose detection (live native ARCore/ARKit only, not JS replay or camera-free night_6dof).
      // When Native Metal V2 consumes 60Hz pose directly in Swift, WebView "pose" bridge IPC is throttled to
      // a 1Hz heartbeat — widen stale timeout to 2600ms so healthy 60Hz native tracking never false-strobes 'paused'!
      const effStaleTimeoutMs = this._directNativeConsumerActive
        ? Math.max(this._stalePoseTimeoutMs, 2600)
        : this._stalePoseTimeoutMs;
      if (
        this.source === 'native' &&
        !this.nightModeActive &&
        this._nativeTrackingHealthy &&
        this._lastNativePoseHostMs >= 0 &&
        nowMs - this._lastNativePoseHostMs > effStaleTimeoutMs
      ) {
        this._nativeTrackingHealthy = false;
        this.trackingState = 'paused';
        out.trackingState = 'paused';
        this._lossStartMs = this._lastNativePoseHostMs + effStaleTimeoutMs;
        quatCopy(this._qAnchorAtLoss, this._qNativePredicted);
        this._nightEstimator.resetLinearState();
        this._zPendingCredit = 0;
        this._zUnconfirmedAdmitted = 0;
        this._zPendingAgeSec = 0;
        this._resetPredictionState(false);
      }

      let rx = this._nativeRelPos[0];
      let ry = this._nativeRelPos[1];
      let rz = this._nativeRelPos[2];

      if (this.source === 'native' && (this.nightModeActive || this.nativeMode === 'night_6dof')) {
        // Explicit VR Box Night Mode (黑夜模式): camera-free biomechanical + accelerometer inertial 6DoF
        this._nightEstimator.samplePosition(this._nightPosScratch, out.quat, nowMs);
        rx = this._nightPosScratch[0];
        ry = this._nightPosScratch[1];
        rz = this._nightPosScratch[2];
        out.trackingState = 'night_6dof';
      } else if (
        this.source === 'native' &&
        (this.nativeMode === 'imu_3dof' || this.nativeDof === 3) &&
        Math.abs(rx) < 1e-5 && Math.abs(ry) < 1e-5 && Math.abs(rz) < 1e-5
      ) {
        // In gravity-fused 3DoF mode (Qiyu headset / VR Box IMU 3DoF), synthesize subtle natural neck-pivot
        // micro-6DoF parallax around the viewer's cervical spine when no 6DoF translation is reported.
        quatRotateVec3(this._sVecA, out.quat, this._neckVec);
        rx = this._sVecA[0] - this._neckVec[0];
        ry = this._sVecA[1] - this._neckVec[1];
        rz = this._sVecA[2] - this._neckVec[2];
      }

      if (this.nightModeActive || this._nativeTrackingHealthy || this.source === 'replay') {
        if (!this.nightModeActive && this._recoveryStartMs >= 0) {
          const recElapsed = Math.max(0, nowMs - this._recoveryStartMs);
          if (recElapsed < this._fallbackTransitionMs) {
            const keepW = 1 - smoothstep01(recElapsed / this._fallbackTransitionMs);
            rx += keepW * this._recoveryDelta[0];
            ry += keepW * this._recoveryDelta[1];
            rz += keepW * this._recoveryDelta[2];
          } else {
            this._recoveryStartMs = -1;
          }
        }
      } else {
        // Tracking lost: hold last trusted pos for grace window, then smoothly blend neck-pivot
        // (or full Night Mode inertial 6DoF on insufficient_light / prolonged dark-room loss!)
        if (this._lossStartMs < 0) {
          this._lossStartMs = nowMs;
          quatCopy(this._qAnchorAtLoss, this._qNativePredicted);
          this._nightEstimator.resetLinearState();
        }
        const lossElapsed = Math.max(0, nowMs - this._lossStartMs);
        if (this._nightAutoFallback && (this.trackingFailureReason === 'insufficient_light' || lossElapsed > 1600)) {
          this._setNightFallbackActive(true);
        }

        let fallbackDx = 0;
        let fallbackDy = 0;
        let fallbackDz = 0;
        if (this.nightFallbackActive) {
          // World-frame biomechanical delta + post-loss inertial delta (consistent at ANY heading yaw!)
          this._nightEstimator.sampleFallbackDelta(
            this._nightPosScratch,
            this._qNativePredicted,
            this._qAnchorAtLoss,
            nowMs
          );
          fallbackDx = this._nightPosScratch[0];
          fallbackDy = this._nightPosScratch[1];
          fallbackDz = this._nightPosScratch[2];
          out.trackingState = 'night_fallback';
        } else {
          quatRotateVec3(this._sVecA, this._qNativePredicted, this._neckVec);
          quatRotateVec3(this._sVecB, this._qAnchorAtLoss, this._neckVec);
          fallbackDx = this._sVecA[0] - this._sVecB[0];
          fallbackDy = this._sVecA[1] - this._sVecB[1];
          fallbackDz = this._sVecA[2] - this._sVecB[2];
        }

        let blend = 0;
        if (lossElapsed > this._lossGraceMs) {
          blend = smoothstep01((lossElapsed - this._lossGraceMs) / this._fallbackTransitionMs);
          this._wasDegraded = true;
        } else if (Math.hypot(fallbackDx, fallbackDy, fallbackDz) > 1e-5) {
          this._wasDegraded = true;
        }
        rx = this._lastTrustedPos[0] + blend * fallbackDx;
        ry = this._lastTrustedPos[1] + blend * fallbackDy;
        rz = this._lastTrustedPos[2] + blend * fallbackDz;
      }

      const useFilterBeforePredict = (
        this._filterBeforePredict &&
        this._translationPrediction &&
        this.source === 'native' &&
        this._nativeTrackingHealthy &&
        !this.nightModeActive &&
        this.nativeMode !== 'imu_3dof' &&
        this.nativeDof !== 3 &&
        this._lastCaptureHostMs > 0
      );

      if (useFilterBeforePredict) {
        if (this._positionSmoothing && this._hasFiltCapPos) {
          rx = this._filtCapPos[0];
          ry = this._filtCapPos[1];
          rz = this._filtCapPos[2];
          if (this._recoveryStartMs >= 0) {
            const recElapsed = Math.max(0, nowMs - this._recoveryStartMs);
            if (recElapsed < this._fallbackTransitionMs) {
              const keepW = 1 - smoothstep01(recElapsed / this._fallbackTransitionMs);
              rx += keepW * this._recoveryDelta[0];
              ry += keepW * this._recoveryDelta[1];
              rz += keepW * this._recoveryDelta[2];
            }
          }
        }
        // Note: camera-to-eye leverArm is already applied at capture time in ingestNativePoseSample
        // (`p_eye = p_cam + R(q_cam) * leverArm`). Never add `+(R(q_now) - R(q_cam)) * leverArm` here,
        // because head turns pivot around the eyes/neck rather than the phone camera and doing so would
        // inject opposite-direction lateral swimming!
        const ageMs = nowMs + this._displayLatencyMs - this._lastCaptureHostMs;
        if (ageMs > 0 && ageMs < 220) {
          const staleScale = ageMs > 150 ? Math.max(0, (220 - ageMs) / 70) : 1;
          const vSpeed = Math.hypot(this._predVel[0], this._predVel[1], this._predVel[2]);
          const nf = this._predNoiseFloorMps;
          const vGate = nf > 1e-5 ? smoothstep01((vSpeed - nf) / (nf * 2.2)) : 1.0;
          const lpfCompScale = this._positionSmoothing ? this._lpfLagComp * vGate : 0;
          const lag0 = lpfCompScale * clamp(1000 / (2 * Math.PI * Math.max(0.5, this._filtCapCutoff[0])), 0, this._lpfLagCapMs);
          const lag1 = lpfCompScale * clamp(1000 / (2 * Math.PI * Math.max(0.5, this._filtCapCutoff[1])), 0, this._lpfLagCapMs);
          const lag2 = lpfCompScale * clamp(1000 / (2 * Math.PI * Math.max(0.5, this._filtCapCutoff[2])), 0, this._lpfLagCapMs);
          const h0 = Math.min(this._maxPredictionMs, ageMs + lag0) * staleScale;
          const h1 = Math.min(this._maxPredictionMs, ageMs + lag1) * staleScale;
          const h2 = Math.min(this._maxPredictionMs, ageMs + lag2) * staleScale;
          rx += this._predVel[0] * vGate * h0 / 1000;
          ry += this._predVel[1] * vGate * h1 / 1000;
          rz += this._predVel[2] * vGate * h2 / 1000;
        }
      } else if (
        this._translationPrediction &&
        this.source === 'native' &&
        this._nativeTrackingHealthy &&
        !this.nightModeActive &&
        this.nativeMode !== 'imu_3dof' &&
        this.nativeDof !== 3 &&
        this._lastCaptureHostMs > 0
      ) {
        const ageMs = nowMs + this._displayLatencyMs - this._lastCaptureHostMs;
        if (ageMs > 0 && ageMs < 220) {
          const hMs = Math.min(this._maxPredictionMs, ageMs) * (ageMs > 150 ? Math.max(0, (220 - ageMs) / 70) : 1);
          rx += this._predVel[0] * hMs / 1000;
          ry += this._predVel[1] * hMs / 1000;
          rz += this._predVel[2] * hMs / 1000;
        }
      }

      // Prevent prediction-decay backward snap while actively suppressing an unbacked fixed-occluder Z reversal
      if (
        this.source === 'native' &&
        !this.nightModeActive &&
        this._zReversalBlockedDir !== 0 &&
        this._zReversalGuardUntilMs > 0 &&
        nowMs <= this._zReversalGuardUntilMs
      ) {
        if (this._zReversalBlockedDir > 0 && rz > this._zReversalHoldZ) {
          rz = this._zReversalHoldZ;
        } else if (this._zReversalBlockedDir < 0 && rz < this._zReversalHoldZ) {
          rz = this._zReversalHoldZ;
        }
      }

      // Adaptive One-Euro position smoothing (skipped when filterBeforePredict already smoothed capture-time poses!)
      if (this._positionSmoothing && this.source === 'native' && !useFilterBeforePredict) {
        if (!this._hasSmoothPos || this._smoothLastMs < 0) {
          this._smoothPos[0] = rx;
          this._smoothPos[1] = ry;
          this._smoothPos[2] = rz;
          this._smoothDeriv.fill(0);
          this._smoothLastMs = nowMs;
          this._hasSmoothPos = true;
        } else {
          const dtSec = clamp((nowMs - this._smoothLastMs) / 1000, 1 / 240, 0.10);
          if (nowMs > this._smoothLastMs) {
            this._smoothLastMs = nowMs;
            const dAlpha = oneEuroAlpha(dtSec, this._oneEuroDCutoff);
            this._sVecB[0] = rx;
            this._sVecB[1] = ry;
            this._sVecB[2] = rz;
            for (let i = 0; i < 3; i++) {
              const rawVal = this._sVecB[i];
              const diff = rawVal - this._smoothPos[i];
              // Tiny stationary micro-tremor deadband eliminates sub-2mm ARCore Z breathing while still
              const effDiff = Math.abs(diff) <= this._posDeadbandM
                ? 0
                : diff - Math.sign(diff) * this._posDeadbandM;
              const dv = effDiff / dtSec;
              this._smoothDeriv[i] += dAlpha * (dv - this._smoothDeriv[i]);
              const baseCutoff = i === 2 ? this._oneEuroZMinCutoff : this._oneEuroMinCutoff;
              const cutoff = baseCutoff + this._oneEuroBeta * Math.abs(this._smoothDeriv[i]);
              const alpha = oneEuroAlpha(dtSec, cutoff);
              this._smoothPos[i] += alpha * effDiff;
            }
          }
          rx = this._smoothPos[0];
          ry = this._smoothPos[1];
          rz = this._smoothPos[2];
        }
      }

      this._lastSampledPos[0] = rx;
      this._lastSampledPos[1] = ry;
      this._lastSampledPos[2] = rz;

      const gx = this.source === 'native' ? this._xyGain : 1.0;
      const gz = this.source === 'native' ? this._zGain : 1.0;

      let outX = rx * gx;
      let outY = ry * gx;
      let outZ = rz * gz;
      if (this._workspaceTether && this.source === 'native') {
        // Elastic Apple Vision comfort room tether: linear 1:1 across 80% XY/far and 94% Z-near
        // (zero premature air wall when walking all the way up to inspect a single eye!)
        const softCap = (v, cap, kneeFrac = 0.80) => {
          const knee = cap * kneeFrac;
          const a = Math.abs(v);
          if (a <= knee) return v;
          const sp = Math.max(0.02, cap - knee);
          return Math.sign(v) * (knee + sp * Math.tanh((a - knee) / sp));
        };
        outX = softCap(outX, this._tetherMaxX, 0.80);
        outY = softCap(outY, this._tetherMaxY, 0.80);
        outZ = outZ < 0 ? -softCap(-outZ, this._tetherMaxZNear, 0.94) : softCap(outZ, this._tetherMaxZFar, 0.80);
      }

      // Rotate live sensor displacement by tuned horizontal yaw so walking aligns with user's facing angle!
      let rotX = outX;
      let rotZ = outZ;
      if (!this._manualQuatOverride && Math.abs(this._manualYawDeg) > 1e-4) {
        const yr = this._manualYawDeg * DEG2RAD;
        const cy = Math.cos(yr);
        const sy = Math.sin(yr);
        rotX = cy * outX + sy * outZ;
        rotZ = -sy * outX + cy * outZ;
      }

      out.pos[0] = rotX + this._manualPos[0];
      out.pos[1] = outY + this._manualPos[1];
      let combZ = rotZ + this._manualPos[2];
      if (this._workspaceTether && this.source === 'native' && combZ < -this._tetherMaxZNear) {
        combZ = -this._tetherMaxZNear;
      }
      out.pos[2] = combZ;

      if (!this._manualQuatOverride && (this._manualYawDeg !== 0 || this._manualPitchDeg !== 0 || this._manualRollDeg !== 0)) {
        composeGravityLockedManualOrientation(
          out.quat,
          out.quat,
          this._manualYawDeg,
          this._manualPitchDeg,
          this._manualRollDeg
        );
      }
      return out;
    }

    if (this.source === 'web_gyro' && this._hasWebOrigin) {
      if (this.nightModeActive) {
        this._nightEstimator.samplePosition(this._nightPosScratch, this._qWebHead, nowMs);
        out.pos[0] = this._manualPos[0] + this._nightPosScratch[0];
        out.pos[1] = this._manualPos[1] + this._nightPosScratch[1];
        out.pos[2] = this._manualPos[2] + this._nightPosScratch[2];
        out.trackingState = 'night_6dof';
      } else {
        out.pos[0] = this._manualPos[0] + this._webNeckPos[0];
        out.pos[1] = this._manualPos[1] + this._webNeckPos[1];
        out.pos[2] = this._manualPos[2] + this._webNeckPos[2];
      }
      quatCopy(out.quat, this._qWebHead);
      if (this._manualYawDeg !== 0 || this._manualPitchDeg !== 0 || this._manualRollDeg !== 0) {
        composeGravityLockedManualOrientation(
          out.quat,
          out.quat,
          this._manualYawDeg,
          this._manualPitchDeg,
          this._manualRollDeg
        );
      }
      return out;
    }

    // Pure manual 6DoF (world RH Y-up)
    out.pos[0] = this._manualPos[0];
    out.pos[1] = this._manualPos[1];
    out.pos[2] = this._manualPos[2];
    quatCopy(out.quat, this._manualQuat);
    return out;
  }

  dispose() {
    this._stopDeviceMotionListener();
    this.stopWebGyro();
    this.stopReplayTrace();
    this.stopNative().catch(() => {});
  }
}
