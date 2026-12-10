/**
 * Unified 4DGS 6DoF & Face Pose Controller (`client/src/pose/poseController.js`).
 *
 * Key architecture guarantees:
 * - VR SBS (`world` mode): full unrestricted metric 6DoF (NO 0.25m auto-recenter, NO 10cm clamp)
 *   + 200Hz native IMU gyro prediction (~18ms) + short loss hold / neck fallback,
 *   plus Android Chrome WebXR `immersive-ar` and Web `DeviceOrientationEvent` fallback.
 * - Single-Eye (`face` mode): Native ARKit TrueDepth / MediaPipe front-camera face tracking
 *   with One Euro filtering + active native IMU / DeviceOrientation gyroscope stabilization.
 * - Deterministic Pose Replay (`replay` mode): BOTH native `SpatialPose.start({ mode: 'replay' })`
 *   AND JS trace replay (`startTraceReplay`) feed through the EXACT SAME `ingestPoseEvent(ev)` handler.
 */

import {
  FaceLossTransitionController,
  PoseLatencyTracker,
} from "/spatial/v2/oneEuroFilter.js";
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
} from "/spatial/v2/poseMath.js";
import {
  computeScreenCenterEyeFromArKit,
  isHealthyTrackingState,
  resolveNativeArCapability,
  isNativeFaceSupported,
} from "/spatial/v2/facePoseMath.js";
import { MediaPipeFacePoseTracker } from "/spatial/v2/mediaPipeFacePose.js";
import { RecenterSmoother } from "../camera/cameraModel.js";

const DEG2RAD = Math.PI / 180;
const DEFAULT_NECK_VEC = [0.0, 0.075, -0.08];

function normalizeTraceInput(raw) {
  let samples = [];
  let meta = {};
  if (Array.isArray(raw)) {
    samples = raw;
  } else if (raw && typeof raw === "object") {
    meta = raw;
    if (Array.isArray(raw.samples)) samples = raw.samples;
    else if (Array.isArray(raw.poses)) samples = raw.poses;
    else if (Array.isArray(raw.frames)) samples = raw.frames;
  }
  const normalized = [];
  let tBase = null;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (!s || typeof s !== "object") continue;
    const rawT = Number(s.t ?? s.tMs ?? s.timestampMs ?? s.relMs ?? i * 33.333);
    if (tBase === null) tBase = Number.isFinite(rawT) ? rawT : 0;
    const relT = Number.isFinite(rawT) ? Math.max(0, rawT - tBase) : i * 33.333;
    normalized.push({
      t: relT,
      position: Array.isArray(s.position) && s.position.length >= 3
        ? [Number(s.position[0]) || 0, Number(s.position[1]) || 0, Number(s.position[2]) || 0]
        : [0, 0, 0],
      orientation: Array.isArray(s.orientation) && s.orientation.length >= 4
        ? [Number(s.orientation[0]) || 0, Number(s.orientation[1]) || 0, Number(s.orientation[2]) || 0, Number(s.orientation[3] ?? 1)]
        : [0, 0, 0, 1],
      deviceQuat: Array.isArray(s.deviceQuat) && s.deviceQuat.length >= 4
        ? [Number(s.deviceQuat[0]) || 0, Number(s.deviceQuat[1]) || 0, Number(s.deviceQuat[2]) || 0, Number(s.deviceQuat[3] ?? 1)]
        : null,
      coordinateSystem: s.coordinateSystem || meta.coordinateSystem || meta.coordinateFrame || (s.mode === "face" || meta.mode === "face" ? "screen_center" : "landscape_rh_yup"),
      mode: s.mode || meta.mode || null,
      trackingState: s.trackingState || "tracking",
    });
  }
  return { samples: normalized, meta };
}

export class PoseController {
  constructor(options = {}) {
    this._nowFn =
      typeof options.now === "function"
        ? options.now
        : () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    this._plugin =
      options.plugin !== undefined
        ? options.plugin
        : globalThis?.Capacitor?.Plugins?.SpatialPose || null;
    this._window =
      options.eventTarget !== undefined ? options.eventTarget : globalThis?.window || null;
    this._serverUrlResolver =
      typeof options.serverUrlResolver === "function" ? options.serverUrlResolver : null;

    this._predictionSec = clamp(Number(options.predictionMs ?? 18) / 1000, 0, 0.05);
    this._lossGraceMs = Number.isFinite(options.lossGraceMs) ? Number(options.lossGraceMs) : 180;
    this._fallbackTransitionMs = Number.isFinite(options.fallbackTransitionMs)
      ? Math.max(1, Number(options.fallbackTransitionMs))
      : 280;
    this._stalePoseTimeoutMs = Number.isFinite(options.stalePoseTimeoutMs)
      ? Number(options.stalePoseTimeoutMs)
      : 300;
    this._leverArm = [
      Number(options.leverArmMeters?.[0] || 0),
      Number(options.leverArmMeters?.[1] || 0),
      Number(options.leverArmMeters?.[2] || 0),
    ];
    this._neckVec = [0, 1, 2].map((i) => Number(options.neckVectorMeters?.[i] ?? DEFAULT_NECK_VEC[i]));

    this._faceCtrl = new FaceLossTransitionController({
      minCutoff: options.oneEuroMinCutoff ?? 1.0,
      beta: options.oneEuroBeta ?? 95.0,
      dCutoff: options.oneEuroDCutoff ?? 2.4,
      minCutoffZ: options.oneEuroMinCutoffZ ?? 0.65,
      betaZ: options.oneEuroBetaZ ?? 35.0,
      dCutoffZ: options.oneEuroDCutoffZ ?? 2.0,
      oneEuro: options.oneEuro !== false,
      holdBeforeDecayMs: Number.isFinite(options.faceHoldBeforeDecayMs) ? Number(options.faceHoldBeforeDecayMs) : 400,
      decayDurationMs: Number.isFinite(options.faceDecayDurationMs) ? Number(options.faceDecayDurationMs) : 500,
      recoveryDurationMs: Number.isFinite(options.faceRecoveryDurationMs) ? Number(options.faceRecoveryDurationMs) : 220,
      staleTimeoutMs: Number.isFinite(options.faceStaleTimeoutMs) ? Number(options.faceStaleTimeoutMs) : 300,
    });
    this._recenterSmoother = new RecenterSmoother({ durationMs: 250 });
    this._latency = new PoseLatencyTracker(512);
    this._pendingPoseCameraHostMs = -1;
    this._pendingPoseUnrendered = false;

    this._mode = "face";
    this._source = "mouse";
    this._trackingState = "idle";
    this._trackingFailureReason = "none";
    this._coordinateSystem = "screen_center";
    this._nativeStatus = null;
    this._started = false;

    // G4D-C07: ARCore startup convergence tracking & one-shot smooth auto-recenter
    this._autoRecenterOnConvergence = options.autoRecenterOnConvergence !== false;
    this._convergenceRequiredMs = Number.isFinite(Number(options.convergenceStableMs))
      ? Math.max(0, Number(options.convergenceStableMs))
      : 5000;
    this._convergenceStartHostMs = -1;
    this._convergenceStreakStartHostMs = -1;
    this._convergenceStreakMs = 0;
    this._hasConvergenceOrigin = false;
    this._convergenceOriginPos = [0, 0, 0];
    this._convergenceOriginQuat = [0, 0, 0, 1];
    this._convergenceMaxDriftCm = 0;
    this._convergenceMaxRotDeg = 0;
    this._convergenceCompleted = false;
    this._convergenceDurationMs = null;
    this._autoRecenteredAfterConvergence = false;

    this._poseSub = null;
    this._posePending = null;
    this._imuSub = null;
    this._imuPending = null;
    this._imuWanted = false;
    this._mpTracker = null;
    this._onDomDeviceOrientation = null;

    // WebXR immersive-ar state
    this._xrSession = null;
    this._xrLayer = null;
    this._xrSpace = null;
    this._xrRaf = 0;

    // Clocks & rates
    this._hasClockOffset = false;
    this._clockOffsetMs = 0;
    this._poseRateWinStartMs = -1;
    this._poseRateWinCount = 0;
    this._poseHz = 0;
    this._imuRateWinStartMs = -1;
    this._imuRateWinCount = 0;
    this._imuHz = 0;

    // Unrestricted metric world 6DoF state
    this._hasWorldOrigin = false;
    this._originWorldPos = [0, 0, 0];
    this._qOriginYawInv = [0, 0, 0, 1];
    this._worldPosRel = [0, 0, 0];
    this._lastTrustedWorldPos = [0, 0, 0];
    this._worldTrackingHealthy = false;
    this._lastWorldPoseHostMs = -1;
    this._lossStartMs = -1;
    this._wasDegraded = false;
    this._recoveryStartMs = -1;
    this._recoveryDelta = [0, 0, 0];
    this._qAnchorAtLoss = [0, 0, 0, 1];
    this._worldJumpPendingStartMs = -1;
    this._worldJumpPendingPos = [0, 0, 0];
    this._worldJumpRejectCount = 0;

    // Orientation & 200Hz IMU prediction (timestamp-aligned complementary drift correction)
    this._hasOrientation = false;
    this._qGyro = [0, 0, 0, 1];
    this._qArDrift = [0, 0, 0, 1];
    this._qFused = [0, 0, 0, 1];
    this._qPredicted = [0, 0, 0, 1];
    this._omega = [0, 0, 0];
    this._gyroBias = [0, 0, 0];
    this._lastImuHostMs = -1;
    this._gyroHistSize = 64;
    this._gyroHistT = new Float64Array(64);
    this._gyroHistQ = new Float32Array(64 * 4);
    this._gyroHistHead = 0;
    this._gyroHistCount = 0;

    // Handheld gyro stabilization orientation (kept identity in pure face mode to prevent drift)
    this._hasDeviceOrigin = false;
    this._qDeviceOriginInv = [0, 0, 0, 1];
    this._qDeviceRel = [0, 0, 0, 1];
    this._hasWebOrigin = false;
    this._qWebOriginInv = [0, 0, 0, 1];

    // Face origin & live noise/outlier telemetry state
    this._faceCenterXY = [0, 0];
    this._originFaceZ = 0.45;
    this._hasFaceOrigin = false;
    this._hasFaceZOrigin = false;
    this._lastRawFace = [0, 0, 0.45];
    this._lastRawFaceHostMs = -1;
    this._hasLastRawFace = false;
    this._faceOutlierPendingCount = 0;
    this._faceOutlierRejectCount = 0;
    this._faceRingCap = 120;
    this._faceRawRing = new Float32Array(120 * 3);
    this._faceFiltRing = new Float32Array(120 * 3);
    this._faceRingIdx = 0;
    this._faceRingCount = 0;

    // JS Replay state (feeds directly into ingestPoseEvent!)
    this._replayActive = false;
    this._replayNative = false;
    this._replaySamples = [];
    this._replayStartHostMs = 0;
    this._replayDurationMs = 0;
    this._replayLoop = true;
    this._replayHoldFinal = false;
    this._replayCursor = 0;

    // In-memory pose trace recording
    this._recordingTrace = false;
    this._traceStartMs = 0;
    this._traceSamples = [];

    // Latest output state (returned by update)
    this._trackedEyeHalfVec = null; // Optional tracked [hx, hy, hz] (half right-minus-left eye vector in meters)
    this._outState = {
      mode: "face",
      source: "mouse",
      trackingState: "idle",
      trackingFailureReason: "none",
      coordinateSystem: "screen_center",
      headPosM: [0, 0, 0],
      headQuat: [0, 0, 0, 1],
      eyeScreenM: [0, 0, 0],
      eyeDistanceM: null,
      originFaceDistM: 0.45,
      leftEyeOffsetM: null,
      rightEyeOffsetM: null,
      deviceQuat: [0, 0, 0, 1],
      recentering: false,
      poseHz: 0,
      imuHz: 0,
    };

    // Pre-allocated scratch buffers
    this._sPosA = [0, 0, 0];
    this._sPosB = [0, 0, 0];
    this._sPosC = [0, 0, 0];
    this._sQuatA = [0, 0, 0, 1];
    this._sQuatB = [0, 0, 0, 1];
    this._sQuatC = [0, 0, 0, 1];
    this._sQuatD = [0, 0, 0, 1];
    this._sQuatE = [0, 0, 0, 1];
  }

  setAutoRecenterOnConvergence(enabled) {
    this._autoRecenterOnConvergence = Boolean(enabled);
  }

  setOneEuroParams(opts = {}) {
    this._faceCtrl.setFilterParams(opts);
  }

  getFaceMetrics() {
    const n = this._faceRingCount;
    if (n < 2) {
      return {
        sampleCount: n,
        rawRmsMm: 0,
        filteredRmsMm: 0,
        rawRmsAxesMm: [0, 0, 0],
        filteredRmsAxesMm: [0, 0, 0],
        outlierRejectCount: this._faceOutlierRejectCount,
      };
    }
    const calcRms = (ring) => {
      let mx = 0, my = 0, mz = 0;
      for (let i = 0; i < n; i++) {
        const o = i * 3;
        mx += ring[o];
        my += ring[o + 1];
        mz += ring[o + 2];
      }
      mx /= n; my /= n; mz /= n;
      let sx = 0, sy = 0, sz = 0;
      for (let i = 0; i < n; i++) {
        const o = i * 3;
        const dx = ring[o] - mx;
        const dy = ring[o + 1] - my;
        const dz = ring[o + 2] - mz;
        sx += dx * dx;
        sy += dy * dy;
        sz += dz * dz;
      }
      const rx = Math.sqrt(sx / n) * 1000;
      const ry = Math.sqrt(sy / n) * 1000;
      const rz = Math.sqrt(sz / n) * 1000;
      return {
        total: Math.sqrt((sx + sy + sz) / n) * 1000,
        axes: [Number(rx.toFixed(3)), Number(ry.toFixed(3)), Number(rz.toFixed(3))],
      };
    };
    const raw = calcRms(this._faceRawRing);
    const filt = calcRms(this._faceFiltRing);
    return {
      sampleCount: n,
      rawRmsMm: Number(raw.total.toFixed(3)),
      filteredRmsMm: Number(filt.total.toFixed(3)),
      rawRmsAxesMm: raw.axes,
      filteredRmsAxesMm: filt.axes,
      outlierRejectCount: this._faceOutlierRejectCount,
    };
  }

  _pushGyroHistory(tMs, q) {
    const idx = this._gyroHistHead;
    this._gyroHistT[idx] = tMs;
    const o = idx * 4;
    this._gyroHistQ[o] = q[0];
    this._gyroHistQ[o + 1] = q[1];
    this._gyroHistQ[o + 2] = q[2];
    this._gyroHistQ[o + 3] = q[3];
    this._gyroHistHead = (idx + 1) % this._gyroHistSize;
    if (this._gyroHistCount < this._gyroHistSize) this._gyroHistCount++;
  }

  _sampleGyroHistory(targetMs, outQ) {
    const count = this._gyroHistCount;
    if (count <= 0) return false;
    const size = this._gyroHistSize;
    const oldest = (this._gyroHistHead - count + size) % size;
    const newest = (this._gyroHistHead - 1 + size) % size;

    const readSlot = (slot, dst) => {
      const o = slot * 4;
      dst[0] = this._gyroHistQ[o];
      dst[1] = this._gyroHistQ[o + 1];
      dst[2] = this._gyroHistQ[o + 2];
      dst[3] = this._gyroHistQ[o + 3];
    };

    if (count === 1 || targetMs <= this._gyroHistT[oldest]) {
      readSlot(oldest, outQ);
      return true;
    }
    if (targetMs >= this._gyroHistT[newest]) {
      readSlot(newest, outQ);
      return true;
    }
    // Walk backwards from newest (typically only 6-12 slots for ~45ms camera latency)
    for (let k = count - 1; k >= 1; k--) {
      const slotB = (oldest + k) % size;
      const slotA = (oldest + k - 1) % size;
      const tB = this._gyroHistT[slotB];
      const tA = this._gyroHistT[slotA];
      if (targetMs >= tA && targetMs <= tB) {
        const span = tB - tA;
        const alpha = span > 1e-4 ? clamp((targetMs - tA) / span, 0, 1) : 0;
        readSlot(slotA, this._sQuatC);
        readSlot(slotB, this._sQuatE);
        quatSlerp(outQ, this._sQuatC, this._sQuatE, alpha);
        return true;
      }
    }
    readSlot(newest, outQ);
    return true;
  }

  static async isWebXRARSupported() {
    if (!globalThis.isSecureContext || !globalThis.navigator?.xr) return false;
    try {
      return await globalThis.navigator.xr.isSessionSupported("immersive-ar");
    } catch (_) {
      return false;
    }
  }

  async requestMotionPermission() {
    const DOE = globalThis?.DeviceOrientationEvent;
    if (DOE && typeof DOE.requestPermission === "function") {
      try {
        const res = await DOE.requestPermission();
        return res === "granted";
      } catch (_) {
        return false;
      }
    }
    return true;
  }

  markRendered(nowMs = this._nowFn()) {
    if (!this._pendingPoseUnrendered) return null;
    this._pendingPoseUnrendered = false;
    const lat = Math.max(0, Number(nowMs) - this._pendingPoseCameraHostMs);
    this._latency.record(lat);
    return lat;
  }

  getLatencyStats() {
    return this._latency.getStats();
  }

  startTraceRecord() {
    this._recordingTrace = true;
    this._traceStartMs = this._nowFn();
    this._traceSamples = [];
  }

  stopTraceRecord() {
    this._recordingTrace = false;
    return this.exportTrace();
  }

  exportTrace() {
    return {
      schema: "4dgs_pose_trace/1",
      mode: this._mode,
      coordinateSystem: this._coordinateSystem,
      createdAt: new Date().toISOString(),
      samples: this._traceSamples.slice(),
    };
  }

  /**
   * Manual recenter with smooth 350ms smoothstep transition.
   */
  recenter(nowMs = this._nowFn()) {
    if (this._mode === "face") {
      const prevPos = [...this._outState.eyeScreenM];
      if (this._hasLastRawFace) {
        this._faceCenterXY[0] = this._lastRawFace[0];
        this._faceCenterXY[1] = this._lastRawFace[1];
        this._originFaceZ = this._lastRawFace[2];
        this._hasFaceOrigin = true;
        this._hasFaceZOrigin = true;
      } else {
        this._faceCenterXY[0] = 0;
        this._faceCenterXY[1] = 0;
        this._hasFaceOrigin = false;
        this._hasFaceZOrigin = false;
      }
      this._faceCtrl.reset();
      this._hasDeviceOrigin = false;
      quatIdentity(this._qDeviceRel);
      this._recenterSmoother.trigger(prevPos, [0, 0, 0, 1], nowMs);
    } else {
      const prevPos = [...this._outState.headPosM];
      const prevQuat = [...this._outState.headQuat];
      this._hasWorldOrigin = false;
      this._hasWebOrigin = false;
      this._worldPosRel.fill(0);
      this._lastTrustedWorldPos.fill(0);
      this._lossStartMs = -1;
      this._wasDegraded = false;
      this._recoveryStartMs = -1;
      this._recoveryDelta.fill(0);
      this._worldJumpPendingStartMs = -1;
      quatIdentity(this._qGyro);
      quatIdentity(this._qArDrift);
      quatIdentity(this._qFused);
      quatIdentity(this._qPredicted);
      this._gyroHistCount = 0;
      this._gyroHistHead = 0;
      this._recenterSmoother.trigger(prevPos, prevQuat, nowMs);
    }
  }

  _resetOriginsImmediate() {
    this._hasWorldOrigin = false;
    this._hasWebOrigin = false;
    this._hasDeviceOrigin = false;
    this._hasFaceOrigin = false;
    this._hasFaceZOrigin = false;
    this._hasLastRawFace = false;
    this._lastRawFaceHostMs = -1;
    this._faceOutlierPendingCount = 0;
    this._faceOutlierRejectCount = 0;
    this._faceRingIdx = 0;
    this._faceRingCount = 0;
    this._faceCenterXY = [0, 0];
    this._trackedEyeHalfVec = null;
    this._faceCtrl.reset();
    this._worldPosRel.fill(0);
    this._lastTrustedWorldPos.fill(0);
    this._worldTrackingHealthy = false;
    this._lossStartMs = -1;
    this._wasDegraded = false;
    this._recoveryStartMs = -1;
    this._recoveryDelta.fill(0);
    this._worldJumpPendingStartMs = -1;
    this._worldJumpRejectCount = 0;
    quatIdentity(this._qGyro);
    quatIdentity(this._qArDrift);
    quatIdentity(this._qFused);
    quatIdentity(this._qPredicted);
    quatIdentity(this._qDeviceRel);
    this._gyroHistCount = 0;
    this._gyroHistHead = 0;
    this._recenterSmoother.snapZero();
    this._trackingFailureReason = "none";
    this._convergenceStartHostMs = -1;
    this._convergenceStreakStartHostMs = -1;
    this._convergenceStreakMs = 0;
    this._hasConvergenceOrigin = false;
    this._convergenceOriginPos.fill(0);
    quatIdentity(this._convergenceOriginQuat);
    this._convergenceMaxDriftCm = 0;
    this._convergenceMaxRotDeg = 0;
    this._convergenceCompleted = false;
    this._convergenceDurationMs = null;
    this._autoRecenteredAfterConvergence = false;
  }

  _bindPluginSub(subKey, pendKey, evName, fn, keepFn) {
    if (!this._started || typeof this._plugin?.addListener !== "function") return null;
    if (this[subKey] || this[pendKey]) return this[pendKey];
    const p = Promise.resolve(this._plugin.addListener(evName, fn))
      .then(async (sub) => {
        this[pendKey] = null;
        if (!sub) return;
        if (!keepFn()) {
          try { await sub.remove?.(); } catch (_) {}
          return;
        }
        this[subKey] = sub;
      })
      .catch(() => {
        this[pendKey] = null;
      });
    this[pendKey] = p;
    return p;
  }

  _ensurePoseListener() {
    return this._bindPluginSub(
      "_poseSub",
      "_posePending",
      "pose",
      (ev) => this.ingestPoseEvent(ev),
      () => this._started,
    );
  }

  _ensureImuListener() {
    this._imuWanted = true;
    return this._bindPluginSub(
      "_imuSub",
      "_imuPending",
      "imu",
      (ev) => this.ingestImuEvent(ev),
      () => this._started && this._imuWanted,
    );
  }

  _releaseImuListener() {
    this._imuWanted = false;
    this._omega.fill(0);
    this._lastImuHostMs = -1;
    const sub = this._imuSub;
    this._imuSub = null;
    if (sub?.remove) {
      try {
        const r = sub.remove();
        if (r?.catch) r.catch(() => {});
      } catch (_) {}
    }
  }

  _attachWebOrientationListeners() {
    if (!this._window || typeof this._window.addEventListener !== "function" || this._onDomDeviceOrientation) {
      return;
    }
    this._onDomDeviceOrientation = (ev) => this.ingestDeviceOrientation(ev);
    this._window.addEventListener("deviceorientation", this._onDomDeviceOrientation);
  }

  _detachWebOrientationListeners() {
    if (!this._window || !this._onDomDeviceOrientation) return;
    this._window.removeEventListener("deviceorientation", this._onDomDeviceOrientation);
    this._onDomDeviceOrientation = null;
  }

  async _stopMediaPipeTracker() {
    const t = this._mpTracker;
    this._mpTracker = null;
    if (t?.stop) {
      try { await t.stop(); } catch (_) {}
    }
  }

  async _startMediaPipeFallback(options = {}) {
    await this._stopMediaPipeTracker();
    try {
      const tracker = new MediaPipeFacePoseTracker({
        now: this._nowFn,
        serverUrl: options.serverUrl || (this._serverUrlResolver ? this._serverUrlResolver() : ""),
        onPose: (ev) => this.ingestPoseEvent(ev),
      });
      if (!this._started || this._mode !== "face") {
        await tracker.stop?.();
        return false;
      }
      await tracker.start();
      if (!this._started || this._mode !== "face") {
        await tracker.stop?.();
        return false;
      }
      this._mpTracker = tracker;
      this._source = "mediapipe";
      this._trackingState = "initializing";
      this._coordinateSystem = "screen_center";
      // Pure front-camera eye-relative-to-screen mode: NO gyro-to-translation injection or drift
      this._releaseImuListener();
      this._detachWebOrientationListeners();
      quatIdentity(this._qDeviceRel);
      return true;
    } catch (_) {
      this._mpTracker = null;
      this._source = "mouse";
      this._trackingState = "face_unavailable";
      this._releaseImuListener();
      this._detachWebOrientationListeners();
      quatIdentity(this._qDeviceRel);
      return false;
    }
  }

  async start(options = {}) {
    const mode = options.mode || "face";
    await this.stopWebXR();
    await this._stopMediaPipeTracker();
    this._replayActive = false;
    this._replayNative = false;

    if (this._started && typeof this._plugin?.stop === "function") {
      try { await this._plugin.stop(); } catch (_) {}
    }

    this._started = true;
    this._mode = mode;
    this._hasClockOffset = false;
    this._latency.reset();
    this._pendingPoseUnrendered = false;
    this._coordinateSystem = mode === "face" ? "screen_center" : "landscape_rh_yup";
    this._resetOriginsImmediate();
    this._detachWebOrientationListeners();

    if (mode === "replay") {
      return this.startTraceReplay(options.trace || options.poses || options.url, options);
    }

    if (typeof this._plugin?.getStatus === "function") {
      try {
        const status = await this._plugin.getStatus();
        this._nativeStatus = status || null;
        await this._ensurePoseListener();
        // Keep 200Hz native IMU active in world (VR SBS) mode only; face mode uses pure screen_center eye coordinates
        if (mode === "face") {
          this._releaseImuListener();
        } else {
          await this._ensureImuListener();
        }

        if (typeof this._plugin.start === "function") {
          const startArgs = { mode };
          if (options.record !== undefined) startArgs.record = Boolean(options.record);
          const startRes = await this._plugin.start(startArgs);
          if (startRes && typeof startRes === "object") {
            this._nativeStatus = { ...this._nativeStatus, ...startRes };
          }
        }

        if (mode === "face") {
          if (isNativeFaceSupported(this._nativeStatus)) {
            this._source = "native";
            this._trackingState = String(this._nativeStatus?.trackingState || "initializing");
            return this.getStatusSummary();
          }
          if (typeof this._plugin.stop === "function") {
            try { await this._plugin.stop(); } catch (_) {}
          }
          await this._startMediaPipeFallback(options);
          return this.getStatusSummary();
        }

        // World mode
        const cap = resolveNativeArCapability(this._nativeStatus || status);
        if (cap.supported && cap.installed) {
          this._source = "native";
          this._trackingState = String(this._nativeStatus?.trackingState || "initializing");
          return this.getStatusSummary();
        }
        // Clean fallback on devices without ARCore (e.g. MuMu emulator)
        this._source = "web";
        this._trackingState =
          this._nativeStatus?.platform === "ios"
            ? "arkit_unavailable_gyro_fallback"
            : "arcore_unavailable_gyro_fallback";
        this._attachWebOrientationListeners();
        return this.getStatusSummary();
      } catch (err) {
        if (mode === "face") {
          this._nativeStatus = { faceSupported: false, error: String(err?.message || err) };
          await this._startMediaPipeFallback(options);
          return this.getStatusSummary();
        }
        this._nativeStatus = {
          arSupported: false,
          arcoreSupported: false,
          arkitSupported: false,
          error: String(err?.message || err),
        };
        this._source = this._window ? "web" : "mouse";
        this._trackingState = "plugin_error_gyro_fallback";
        this._attachWebOrientationListeners();
        return this.getStatusSummary();
      }
    }

    // Browser / Web path
    if (mode === "face") {
      const isMobile = /Android|iPhone|iPad|iPod/i.test(globalThis?.navigator?.userAgent || "");
      if (isMobile || options.allowDesktopWebcam) {
        await this._startMediaPipeFallback(options);
      } else {
        this._source = "mouse";
        this._trackingState = "idle";
        quatIdentity(this._qDeviceRel);
      }
      return this.getStatusSummary();
    }

    // World mode on browser: attach DeviceOrientation gyro + neck fallback (WebXR started on user gesture)
    this._source = this._window ? "web" : "mouse";
    this._trackingState = "web_gyro_fallback";
    this._attachWebOrientationListeners();
    return this.getStatusSummary();
  }

  /**
   * Deterministic pose trace replay through the EXACT SAME `ingestPoseEvent` pipeline as live tracking.
   * Supports BOTH native `SpatialPose.start({ mode: 'replay', url | poses })` and JS trace replay.
   */
  async startTraceReplay(traceOrUrl, options = {}) {
    const loop = options.loop !== undefined ? Boolean(options.loop) : true;
    const holdFinal = Boolean(options.holdFinal);
    const preferNative = Boolean(options.preferNative);

    await this._stopMediaPipeTracker();
    this._detachWebOrientationListeners();
    this._started = true;
    this._replayActive = false;
    this._replayNative = false;
    this._resetOriginsImmediate();

    let raw = traceOrUrl;
    if (typeof traceOrUrl === "string") {
      const resp = await fetch(traceOrUrl, { cache: "no-store" });
      if (!resp.ok) throw new Error(`Pose trace fetch failed: HTTP ${resp.status}`);
      raw = await resp.json();
    }

    const { samples, meta } = normalizeTraceInput(raw);
    if (!samples.length) throw new Error("Pose trace contains no valid samples.");

    const firstCoord = samples[0].coordinateSystem;
    const targetMode =
      options.mode ||
      (meta.mode === "face" || firstCoord === "screen_center" ? "face" : "world");

    // Optional native SpatialPose replay path (always passes normalized `poses` array so native schema matches!)
    if (preferNative && typeof this._plugin?.start === "function") {
      try {
        await this._ensurePoseListener();
        const nativeArgs = { mode: "replay", loop, holdFinal, poses: samples };
        this._mode = targetMode;
        this._coordinateSystem = targetMode === "face" ? "screen_center" : "landscape_rh_yup";
        const res = await this._plugin.start(nativeArgs);
        this._nativeStatus = { ...(this._nativeStatus || {}), ...(res || {}) };
        this._source = "replay_native";
        this._trackingState = "replaying";
        this._replayActive = true;
        this._replayNative = true;
        return this.getStatusSummary();
      } catch (_) {
        // Fall back cleanly to JS replay feeding the identical ingestPoseEvent handler.
      }
    }

    this._mode = targetMode;
    this._coordinateSystem = targetMode === "face" ? "screen_center" : "landscape_rh_yup";
    this._source = "replay";
    this._trackingState = "replaying";
    this._replaySamples = samples;
    this._replayLoop = loop;
    this._replayHoldFinal = holdFinal;
    this._replayStartHostMs = this._nowFn();
    this._replayDurationMs = Math.max(1, samples[samples.length - 1].t);
    this._replayCursor = 0;
    this._replayActive = true;
    this._replayNative = false;

    // Immediately ingest sample 0 through the exact live ingest handler
    this._injectInterpolatedReplaySample(this._replayStartHostMs);
    return this.getStatusSummary();
  }

  restartReplay() {
    if (!this._replayActive || this._replayNative || !this._replaySamples.length) return false;
    this._replayStartHostMs = this._nowFn();
    this._replayCursor = 0;
    this._resetOriginsImmediate();
    this._injectInterpolatedReplaySample(this._replayStartHostMs);
    return true;
  }

  stopTraceReplay() {
    this._replayActive = false;
    this._replaySamples = [];
    if (this._replayNative && typeof this._plugin?.stop === "function") {
      this._replayNative = false;
      try { Promise.resolve(this._plugin.stop()).catch(() => {}); } catch (_) {}
    }
    this._source = "mouse";
    this._trackingState = "idle";
  }

  /**
   * Direct single-sample injection through the exact live pipeline (for Playwright / tests).
   */
  injectPoseSample(sample) {
    if (!sample || typeof sample !== "object") return;
    const now = this._nowFn();
    const coord =
      sample.coordinateSystem ||
      (sample.mode === "face" || this._mode === "face" ? "screen_center" : "landscape_rh_yup");
    if (sample.mode === "face" || coord === "screen_center") {
      this._mode = "face";
    } else if (sample.mode === "world") {
      this._mode = "world";
    }
    if (this._source === "mouse" || this._source === "web") {
      this._source = sample.source || "replay";
    }
    this.ingestPoseEvent({
      t: Number.isFinite(sample.t) ? sample.t : now,
      cameraTimestampMs: Number.isFinite(sample.cameraTimestampMs) ? sample.cameraTimestampMs : now,
      coordinateSystem: coord,
      position: sample.position || [0, 0, coord === "screen_center" ? 0.45 : 0],
      leftEyePosition: Array.isArray(sample.leftEyePosition) ? sample.leftEyePosition : null,
      rightEyePosition: Array.isArray(sample.rightEyePosition) ? sample.rightEyePosition : null,
      orientation: sample.orientation || [0, 0, 0, 1],
      deviceQuat: sample.deviceQuat || null,
      trackingState: sample.trackingState || "tracking",
    });
  }

  /**
   * Android Chrome WebXR `immersive-ar` session providing real ARCore rear-camera 6DoF poses
   * while rendering our custom SBS stereo + distortion onto the XRWebGLLayer.
   */
  async startWebXR(renderer, { onFrame, overlayRoot = null, onEnd = null, onError = null } = {}) {
    if (!globalThis.isSecureContext || !globalThis.navigator?.xr) {
      throw new Error("WebXR immersive-ar requires HTTPS and a WebXR-capable browser.");
    }
    const init = { requiredFeatures: ["local"], optionalFeatures: [] };
    if (overlayRoot) {
      init.optionalFeatures.push("dom-overlay");
      init.domOverlay = { root: overlayRoot };
    }
    const session = await globalThis.navigator.xr.requestSession("immersive-ar", init);
    this._xrSession = session;
    this._mode = "world";
    this._source = "webxr";
    this._coordinateSystem = "landscape_rh_yup";
    this._trackingState = "initializing";
    this._resetOriginsImmediate();

    session.addEventListener("end", () => {
      this._xrSession = null;
      this._xrLayer = null;
      this._xrSpace = null;
      this._xrRaf = 0;
      if (this._source === "webxr") {
        this._source = "web";
        this._trackingState = "webxr_ended";
      }
      if (onEnd) onEnd();
    });

    try {
      const gl = renderer.gl;
      await gl.makeXRCompatible();
      const layer = new globalThis.XRWebGLLayer(session, gl, {
        alpha: false,
        depth: false,
        stencil: false,
        antialias: false,
      });
      this._xrLayer = layer;
      session.updateRenderState({ baseLayer: layer, depthNear: 0.01, depthFar: 2000 });
      this._xrSpace = await session.requestReferenceSpace("local");

      const tick = (now, frame) => {
        if (!this._xrSession) return;
        this._xrRaf = session.requestAnimationFrame(tick);
        try {
          const viewerPose = frame.getViewerPose(this._xrSpace);
          if (viewerPose) {
            const p = viewerPose.transform.position;
            const o = viewerPose.transform.orientation;
            this.ingestPoseEvent({
              t: now,
              cameraTimestampMs: now,
              coordinateSystem: "landscape_rh_yup",
              position: [p.x, p.y, p.z],
              orientation: [o.x, o.y, o.z, o.w],
              trackingState: "tracking",
            });
          } else {
            this.ingestPoseEvent({
              t: now,
              coordinateSystem: "landscape_rh_yup",
              trackingState: "paused",
            });
          }
          const poseState = this.update(now);
          if (onFrame) onFrame(now, frame, layer, poseState);
        } catch (err) {
          if (onError) onError(err);
        }
      };
      this._xrRaf = session.requestAnimationFrame(tick);
      return true;
    } catch (err) {
      await this.stopWebXR();
      throw err;
    }
  }

  async stopWebXR() {
    const sess = this._xrSession;
    this._xrSession = null;
    if (sess) {
      try { if (this._xrRaf) sess.cancelAnimationFrame(this._xrRaf); } catch (_) {}
      try { await sess.end(); } catch (_) {}
    }
    this._xrLayer = null;
    this._xrSpace = null;
    this._xrRaf = 0;
  }

  async stop() {
    this._started = false;
    this._replayActive = false;
    this._replayNative = false;
    await this.stopWebXR();
    await this._stopMediaPipeTracker();
    if (this._posePending) { try { await this._posePending; } catch (_) {} }
    if (this._imuPending) { try { await this._imuPending; } catch (_) {} }
    const subs = [this._poseSub, this._imuSub];
    this._poseSub = null;
    this._imuSub = null;
    for (const sub of subs) {
      try { await sub?.remove?.(); } catch (_) {}
    }
    this._detachWebOrientationListeners();
    if (typeof this._plugin?.stop === "function") {
      try { await this._plugin.stop(); } catch (_) {}
    }
    this._source = "mouse";
    this._trackingState = "stopped";
  }

  _resolveHostTimeMs(nativeTMs) {
    const now = this._nowFn();
    if (!Number.isFinite(nativeTMs)) return now;
    const off = now - nativeTMs;
    if (!this._hasClockOffset) {
      this._clockOffsetMs = off;
      this._hasClockOffset = true;
    } else {
      this._clockOffsetMs += 0.05 * (off - this._clockOffsetMs);
    }
    return nativeTMs + this._clockOffsetMs;
  }

  ingestImuEvent(ev) {
    if (!ev) return;
    if (Array.isArray(ev.samples) && ev.samples.length > 0) {
      for (let i = 0; i < ev.samples.length; i++) {
        const s = ev.samples[i];
        if (Array.isArray(s) && s.length >= 4) {
          this._ingestSingleImu(s[0], s[1], s[2], s[3], null, NaN);
        }
      }
      return;
    }
    const arr = ev.omega || ev.rotationRate;
    if (!Array.isArray(arr) || arr.length < 3) return;
    this._ingestSingleImu(
      Number(ev.t),
      Number(arr[0]) || 0,
      Number(arr[1]) || 0,
      Number(arr[2]) || 0,
      ev.coordinateSystem,
      Number(ev.rawScreenRotationDeg),
    );
  }

  _ingestSingleImu(rawT, wx, wy, wz, coordinateSystem, rawRotDeg) {
    if (coordinateSystem === "portrait_rh_yup" || Number.isFinite(rawRotDeg)) {
      remapDeviceVectorToLandscape(this._sPosA, wx, wy, wz, Number.isFinite(rawRotDeg) ? rawRotDeg : 90);
      wx = this._sPosA[0];
      wy = this._sPosA[1];
      wz = this._sPosA[2];
    }
    const hostMs = this._resolveHostTimeMs(rawT);
    if (this._imuRateWinStartMs < 0) {
      this._imuRateWinStartMs = hostMs;
      this._imuRateWinCount = 0;
    } else if (hostMs - this._imuRateWinStartMs >= 500) {
      this._imuHz = ((this._imuRateWinCount + 1) * 1000) / (hostMs - this._imuRateWinStartMs);
      this._imuRateWinStartMs = hostMs;
      this._imuRateWinCount = 0;
    } else {
      this._imuRateWinCount++;
    }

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
      cx = 0; cy = 0; cz = 0;
    }
    const dtSec = this._lastImuHostMs >= 0 ? (hostMs - this._lastImuHostMs) / 1000 : -1;
    this._omega[0] = cx;
    this._omega[1] = cy;
    this._omega[2] = cz;

    if (dtSec > 0 && dtSec <= 0.05 && this._mode !== "face") {
      if (this._hasOrientation) {
        quatIntegrateOmega(this._qGyro, this._qGyro, this._omega, dtSec, this._sQuatA);
      } else {
        quatIdentity(this._qGyro);
        quatIdentity(this._qArDrift);
        this._hasOrientation = true;
      }
      this._pushGyroHistory(hostMs, this._qGyro);
      quatMultiply(this._qFused, this._qArDrift, this._qGyro);
      quatNormalize(this._qFused, this._qFused);
    }
    this._lastImuHostMs = hostMs;
  }

  ingestDeviceOrientation(ev) {
    if (this._mode === "face") return;
    if (!ev || ev.alpha === null || ev.beta === null || ev.gamma === null) return;
    if (!Number.isFinite(Number(ev.alpha)) && !Number.isFinite(Number(ev.beta)) && !Number.isFinite(Number(ev.gamma))) {
      return;
    }
    const screenAngle = Number.isFinite(ev.screenRotationDeg)
      ? Number(ev.screenRotationDeg)
      : Number(this._window?.screen?.orientation?.angle ?? this._window?.orientation ?? 90);
    deviceOrientationToQuaternion(this._sQuatA, ev.alpha, ev.beta, ev.gamma, screenAngle);

    // Update relative device orientation for handheld gyro stabilization
    if (!this._hasDeviceOrigin) {
      quatConjugate(this._qDeviceOriginInv, this._sQuatA);
      this._hasDeviceOrigin = true;
    }
    quatMultiply(this._sQuatB, this._qDeviceOriginInv, this._sQuatA);
    quatNormalize(this._qDeviceRel, this._sQuatB);

    // Only drive main VR orientation from DeviceOrientation when no AR/WebXR/Replay world pose is active
    if (this._mode === "world" && (this._source === "web" || this._source === "mouse")) {
      if (!this._hasWebOrigin) {
        const yaw0 = extractHorizontalYawRad(this._sQuatA);
        this._qWebOriginInv[0] = 0;
        this._qWebOriginInv[1] = Math.sin(-0.5 * yaw0);
        this._qWebOriginInv[2] = 0;
        this._qWebOriginInv[3] = Math.cos(-0.5 * yaw0);
        this._hasWebOrigin = true;
      }
      quatMultiply(this._sQuatB, this._qWebOriginInv, this._sQuatA);
      quatNormalize(this._sQuatB, this._sQuatB);
      if (!this._hasOrientation) {
        quatCopy(this._qFused, this._sQuatB);
        this._hasOrientation = true;
      } else {
        quatSlerp(this._qFused, this._qFused, this._sQuatB, 0.2);
      }
      if (this._source === "mouse") {
        this._source = "web";
        this._trackingState = "deviceorientation";
      }
    }
  }

  /**
   * SINGLE UNIFIED POSE INGESTION HANDLER for live Native ARKit/ARCore, Native Replay,
   * WebXR immersive-ar, MediaPipe Face, and JS Trace Replay!
   */
  ingestPoseEvent(ev) {
    if (!ev) return;
    const jsReceiveMs = this._nowFn();
    const rawNativeMs = Number(ev.t);
    const hostMs = this._resolveHostTimeMs(rawNativeMs);
    const rawCamMs = Number(ev.cameraTimestampMs);
    const nativeDelayMs =
      Number.isFinite(rawNativeMs) && Number.isFinite(rawCamMs)
        ? Math.max(0, rawNativeMs - rawCamMs)
        : 0;
    this._pendingPoseCameraHostMs =
      this._source === "mediapipe" || this._source === "webxr" || this._source === "replay"
        ? (Number.isFinite(rawCamMs) ? rawCamMs : jsReceiveMs)
        : jsReceiveMs - nativeDelayMs;
    this._pendingPoseUnrendered = true;

    if (this._poseRateWinStartMs < 0) {
      this._poseRateWinStartMs = hostMs;
      this._poseRateWinCount = 0;
    } else if (hostMs - this._poseRateWinStartMs >= 500) {
      this._poseHz = ((this._poseRateWinCount + 1) * 1000) / (hostMs - this._poseRateWinStartMs);
      this._poseRateWinStartMs = hostMs;
      this._poseRateWinCount = 0;
    } else {
      this._poseRateWinCount++;
    }

    const rawState = String(ev.trackingState || "tracking");
    const rawFailure =
      ev.trackingFailureReason !== undefined && ev.trackingFailureReason !== null
        ? String(ev.trackingFailureReason).trim()
        : (ev.failureReason !== undefined && ev.failureReason !== null ? String(ev.failureReason).trim() : "none");
    this._trackingState = rawState;
    this._trackingFailureReason = rawFailure || "none";
    if (this._source === "mouse") this._source = "native";
    if (ev.coordinateSystem) this._coordinateSystem = String(ev.coordinateSystem);

    if (this._mode === "face" || ev.coordinateSystem === "screen_center") {
      this._coordinateSystem = ev.coordinateSystem || "screen_center";
      if (rawState === "face_unsupported" && this._source === "native") {
        this._startMediaPipeFallback().catch(() => {});
        return;
      }
      if (!isHealthyTrackingState(rawState)) {
        this._faceCtrl.ingestLoss(hostMs);
        return;
      }
      let pos = ev.position;
      if (
        (!Array.isArray(pos) || pos.length < 3) &&
        Array.isArray(ev.cameraTransform) &&
        Array.isArray(ev.faceTransform)
      ) {
        pos = computeScreenCenterEyeFromArKit(ev);
      }
      if (!Array.isArray(pos) || pos.length < 3) return;
      const px = Number(pos[0]) || 0;
      const py = Number(pos[1]) || 0;
      const pz = Number(pos[2]) || 0;

      // Single-frame landmark glitch guard: reject impossible >15cm teleport in <150ms (accept if sustained 2 frames)
      if (this._hasLastRawFace && this._lastRawFaceHostMs >= 0) {
        const dtFaceMs = hostMs - this._lastRawFaceHostMs;
        const jumpM = Math.hypot(
          px - this._lastRawFace[0],
          py - this._lastRawFace[1],
          pz - this._lastRawFace[2],
        );
        if (dtFaceMs >= 0 && dtFaceMs < 150 && jumpM > 0.15) {
          this._faceOutlierPendingCount += 1;
          if (this._faceOutlierPendingCount < 2) {
            this._faceOutlierRejectCount += 1;
            return;
          }
        }
      }
      this._faceOutlierPendingCount = 0;

      this._lastRawFace[0] = px;
      this._lastRawFace[1] = py;
      this._lastRawFace[2] = pz;
      this._lastRawFaceHostMs = hostMs;
      this._hasLastRawFace = true;
      if (!this._hasFaceOrigin) {
        // Anchor user's initial natural viewing position to neutral (0, 0, 0) so there is zero startup offset jump
        this._faceCenterXY[0] = px;
        this._faceCenterXY[1] = py;
        this._originFaceZ = pz;
        this._hasFaceOrigin = true;
        this._hasFaceZOrigin = true;
      } else if (!this._hasFaceZOrigin) {
        this._originFaceZ = pz;
        this._hasFaceZOrigin = true;
      }
      const rx = px - this._faceCenterXY[0];
      const ry = py - this._faceCenterXY[1];
      const rz = pz - this._originFaceZ;
      this._sPosA[0] = rx;
      this._sPosA[1] = ry;
      this._sPosA[2] = rz;
      this._faceCtrl.ingestTrackingSample(this._sPosA, hostMs);

      // Record raw vs filtered samples in ring buffer for real-time RMS jitter measurement (mm)
      const fCur = this._faceCtrl._lastFiltered;
      const rOff = this._faceRingIdx * 3;
      this._faceRawRing[rOff] = rx;
      this._faceRawRing[rOff + 1] = ry;
      this._faceRawRing[rOff + 2] = rz;
      this._faceFiltRing[rOff] = fCur[0];
      this._faceFiltRing[rOff + 1] = fCur[1];
      this._faceFiltRing[rOff + 2] = fCur[2];
      this._faceRingIdx = (this._faceRingIdx + 1) % this._faceRingCap;
      if (this._faceRingCount < this._faceRingCap) this._faceRingCount++;

      // Optional tracked left/right eye pair (screen_center meters); smoothed gently for stereo-ready Kooima
      if (
        Array.isArray(ev.leftEyePosition) &&
        ev.leftEyePosition.length >= 3 &&
        Array.isArray(ev.rightEyePosition) &&
        ev.rightEyePosition.length >= 3
      ) {
        const hx = 0.5 * ((Number(ev.rightEyePosition[0]) || 0) - (Number(ev.leftEyePosition[0]) || 0));
        const hy = 0.5 * ((Number(ev.rightEyePosition[1]) || 0) - (Number(ev.leftEyePosition[1]) || 0));
        const hz = 0.5 * ((Number(ev.rightEyePosition[2]) || 0) - (Number(ev.leftEyePosition[2]) || 0));
        const sep = 2 * Math.hypot(hx, hy, hz);
        if (Number.isFinite(sep) && sep >= 0.045 && sep <= 0.085 && hx > 0) {
          if (!this._trackedEyeHalfVec) {
            this._trackedEyeHalfVec = [hx, hy, hz];
          } else {
            this._trackedEyeHalfVec[0] += 0.25 * (hx - this._trackedEyeHalfVec[0]);
            this._trackedEyeHalfVec[1] += 0.25 * (hy - this._trackedEyeHalfVec[1]);
            this._trackedEyeHalfVec[2] += 0.25 * (hz - this._trackedEyeHalfVec[2]);
          }
        }
      }

      // Single-eye face mode uses PURE eye-relative-to-screen position ONLY;
      // phone rotation / deviceQuat MUST NOT participate in camera view or eye offset.
      quatIdentity(this._qDeviceRel);
      return;
    }

    // World 6DoF (unrestricted metric translation + orientation)
    const failureClean = this._trackingFailureReason.toLowerCase();
    const hasFailureReason = Boolean(failureClean && failureClean !== "none" && failureClean !== "ok");
    if (!isHealthyTrackingState(rawState) || hasFailureReason) {
      if (!this._convergenceCompleted) {
        if (this._convergenceStartHostMs < 0) this._convergenceStartHostMs = hostMs;
        this._convergenceStreakStartHostMs = -1;
        this._convergenceStreakMs = 0;
      }
      if (this._worldTrackingHealthy || this._lossStartMs < 0) {
        this._worldTrackingHealthy = false;
        if (this._lossStartMs < 0) {
          this._lossStartMs = hostMs;
          quatCopy(this._qAnchorAtLoss, this._qFused);
        }
      }
      return;
    }

    const pos = ev.position;
    const ori = ev.orientation;
    if (!Array.isArray(pos) || pos.length < 3 || !Array.isArray(ori) || ori.length < 4) return;
    this._sPosA[0] = Number(pos[0]) || 0;
    this._sPosA[1] = Number(pos[1]) || 0;
    this._sPosA[2] = Number(pos[2]) || 0;
    this._sQuatA[0] = Number(ori[0]) || 0;
    this._sQuatA[1] = Number(ori[1]) || 0;
    this._sQuatA[2] = Number(ori[2]) || 0;
    this._sQuatA[3] = Number(ori[3] ?? 1);
    quatNormalize(this._sQuatA, this._sQuatA);

    if (ev.coordinateSystem === "opencv") {
      convertOpenCvPoseToRhYup(this._sPosA, this._sQuatA, this._sPosA, this._sQuatA);
    } else if (ev.coordinateSystem === "portrait_rh_yup") {
      const rotDeg = Number.isFinite(ev.rawScreenRotationDeg) ? ev.rawScreenRotationDeg : 90;
      remapDeviceVectorToLandscape(this._sPosA, this._sPosA[0], this._sPosA[1], this._sPosA[2], rotDeg);
      const hs = -0.5 * rotDeg * DEG2RAD;
      this._sQuatB[0] = 0;
      this._sQuatB[1] = 0;
      this._sQuatB[2] = Math.sin(hs);
      this._sQuatB[3] = Math.cos(hs);
      quatMultiply(this._sQuatC, this._sQuatA, this._sQuatB);
      quatNormalize(this._sQuatA, this._sQuatC);
    }

    quatRotateVec3(this._sPosB, this._sQuatA, this._leverArm);
    const eyeWorldX = this._sPosA[0] + this._sPosB[0];
    const eyeWorldY = this._sPosA[1] + this._sPosB[1];
    const eyeWorldZ = this._sPosA[2] + this._sPosB[2];

    const isFirstWorldOrigin = !this._hasWorldOrigin;
    if (isFirstWorldOrigin) {
      // Immediate auto-recenter on first healthy world pose
      this._originWorldPos[0] = eyeWorldX;
      this._originWorldPos[1] = eyeWorldY;
      this._originWorldPos[2] = eyeWorldZ;
      const yaw0 = extractHorizontalYawRad(this._sQuatA);
      this._qOriginYawInv[0] = 0;
      this._qOriginYawInv[1] = Math.sin(-0.5 * yaw0);
      this._qOriginYawInv[2] = 0;
      this._qOriginYawInv[3] = Math.cos(-0.5 * yaw0);
      this._hasWorldOrigin = true;
    }

    this._sPosC[0] = eyeWorldX - this._originWorldPos[0];
    this._sPosC[1] = eyeWorldY - this._originWorldPos[1];
    this._sPosC[2] = eyeWorldZ - this._originWorldPos[2];
    // Full unrestricted metric 6DoF translation (NO 0.25m auto-recenter, NO 10cm clamp!)
    // Guard against transient ARCore SLAM map-node relocalization teleports (>12cm jump in <120ms or >2.2 m/s):
    // hold last trusted pose up to 550ms; if ARCore reverts (e.g. MAP SOLVE settling), zero glitch;
    // if sustained >= 550ms, smoothly blend over 250ms so there is never an abrupt pop.
    quatRotateVec3(this._sPosB, this._qOriginYawInv, this._sPosC);
    const isLiveWorldPose = this._source !== "replay" && this._source !== "replay_native";
    let absorbedWorldJump = false;
    if (isLiveWorldPose && !isFirstWorldOrigin && this._worldTrackingHealthy && this._lastWorldPoseHostMs >= 0) {
      const dtWorldMs = Math.max(1, hostMs - this._lastWorldPoseHostMs);
      const jumpM = Math.hypot(
        this._sPosB[0] - this._lastTrustedWorldPos[0],
        this._sPosB[1] - this._lastTrustedWorldPos[1],
        this._sPosB[2] - this._lastTrustedWorldPos[2],
      );
      if (this._worldJumpPendingStartMs >= 0) {
        if (jumpM <= 0.015) {
          // ARCore settled back to trusted map frame — transient map-node glitch completely absorbed!
          this._worldJumpPendingStartMs = -1;
        } else {
          const pendingElapsed = hostMs - this._worldJumpPendingStartMs;
          const jumpRateMps = jumpM / (dtWorldMs / 1000);
          if (pendingElapsed < 550 && (jumpM > 0.015 || jumpRateMps > 2.2)) {
            this._worldJumpRejectCount += 1;
            absorbedWorldJump = true;
          } else {
            // Sustained genuine relocalization after >= 550ms -> accept with smooth 250ms blend
            this._worldJumpPendingStartMs = -1;
            this._recoveryStartMs = hostMs;
            this._recoveryDelta[0] = this._lastTrustedWorldPos[0] - this._sPosB[0];
            this._recoveryDelta[1] = this._lastTrustedWorldPos[1] - this._sPosB[1];
            this._recoveryDelta[2] = this._lastTrustedWorldPos[2] - this._sPosB[2];
          }
        }
      } else {
        const speedMps = jumpM / (dtWorldMs / 1000);
        if ((dtWorldMs <= 120 && jumpM > 0.12) || (jumpM > 0.08 && speedMps > 2.2)) {
          this._worldJumpPendingStartMs = hostMs;
          this._worldJumpPendingPos[0] = this._sPosB[0];
          this._worldJumpPendingPos[1] = this._sPosB[1];
          this._worldJumpPendingPos[2] = this._sPosB[2];
          this._worldJumpRejectCount += 1;
          absorbedWorldJump = true;
        }
      }
    } else {
      this._worldJumpPendingStartMs = -1;
    }

    if (!absorbedWorldJump) {
      this._worldPosRel[0] = this._sPosB[0];
      this._worldPosRel[1] = this._sPosB[1];
      this._worldPosRel[2] = this._sPosB[2];
    }

    quatMultiply(this._sQuatB, this._qOriginYawInv, this._sQuatA);
    quatNormalize(this._sQuatB, this._sQuatB);

    const hasFreshImu = this._lastImuHostMs >= 0 && hostMs - this._lastImuHostMs <= 100;
    if (
      isFirstWorldOrigin ||
      !this._hasOrientation ||
      !hasFreshImu ||
      this._source === "replay" ||
      this._source === "replay_native"
    ) {
      // Snap directly to ARCore world orientation on origin / replay / IMU-less path
      quatCopy(this._qGyro, this._sQuatB);
      quatIdentity(this._qArDrift);
      quatCopy(this._qFused, this._sQuatB);
      this._gyroHistCount = 0;
      this._gyroHistHead = 0;
      this._pushGyroHistory(hostMs, this._qGyro);
      this._hasOrientation = true;
    } else {
      // Timestamp-aligned complementary drift correction:
      // Compare delayed ARCore orientation qAr(t_cam) against gyro orientation qGyro(t_cam) at the EXACT
      // same camera timestamp t_cam so fast head turns NEVER experience backward slerp lag or double-fusion!
      const camHostMs = Math.min(hostMs, Math.max(hostMs - 220, this._pendingPoseCameraHostMs));
      const gotHist = this._sampleGyroHistory(camHostMs, this._sQuatD);
      if (!gotHist) quatCopy(this._sQuatD, this._qGyro);
      // qDriftMeas = qAr(t_cam) * conj(qGyro(t_cam))
      quatConjugate(this._sQuatC, this._sQuatD);
      quatMultiply(this._sQuatE, this._sQuatB, this._sQuatC);
      quatNormalize(this._sQuatE, this._sQuatE);

      const dotDrift = Math.abs(
        this._qArDrift[0] * this._sQuatE[0] +
        this._qArDrift[1] * this._sQuatE[1] +
        this._qArDrift[2] * this._sQuatE[2] +
        this._qArDrift[3] * this._sQuatE[3],
      );
      const errDeg = 2 * Math.acos(clamp(dotDrift, 0, 1)) * (180 / Math.PI);
      const driftAlpha = errDeg > 5.0 ? 0.22 : 0.08;
      quatSlerp(this._qArDrift, this._qArDrift, this._sQuatE, driftAlpha);
      quatMultiply(this._qFused, this._qArDrift, this._qGyro);
      quatNormalize(this._qFused, this._qFused);
    }

    if (!this._worldTrackingHealthy && this._wasDegraded) {
      this._recoveryStartMs = hostMs;
      this._recoveryDelta[0] = this._outState.headPosM[0] - this._worldPosRel[0];
      this._recoveryDelta[1] = this._outState.headPosM[1] - this._worldPosRel[1];
      this._recoveryDelta[2] = this._outState.headPosM[2] - this._worldPosRel[2];
      this._wasDegraded = false;
    }
    this._worldTrackingHealthy = true;
    this._lossStartMs = -1;
    this._lastWorldPoseHostMs = hostMs;
    this._lastTrustedWorldPos[0] = this._worldPosRel[0];
    this._lastTrustedWorldPos[1] = this._worldPosRel[1];
    this._lastTrustedWorldPos[2] = this._worldPosRel[2];

    // G4D-C07: Track continuous healthy startup convergence and auto-recenter smoothly once settled (>= 5s)
    const isLiveWorld = this._source !== "replay" && this._source !== "replay_native";
    if (isLiveWorld && !this._convergenceCompleted) {
      if (this._convergenceStartHostMs < 0) this._convergenceStartHostMs = hostMs;
      if (this._convergenceStreakStartHostMs < 0) this._convergenceStreakStartHostMs = hostMs;
      if (!this._hasConvergenceOrigin) {
        this._convergenceOriginPos[0] = this._worldPosRel[0];
        this._convergenceOriginPos[1] = this._worldPosRel[1];
        this._convergenceOriginPos[2] = this._worldPosRel[2];
        quatCopy(this._convergenceOriginQuat, this._sQuatB);
        this._hasConvergenceOrigin = true;
      } else {
        const dCm =
          Math.hypot(
            this._worldPosRel[0] - this._convergenceOriginPos[0],
            this._worldPosRel[1] - this._convergenceOriginPos[1],
            this._worldPosRel[2] - this._convergenceOriginPos[2],
          ) * 100;
        if (dCm > this._convergenceMaxDriftCm) this._convergenceMaxDriftCm = dCm;
        const dotQ = Math.abs(
          this._sQuatB[0] * this._convergenceOriginQuat[0] +
          this._sQuatB[1] * this._convergenceOriginQuat[1] +
          this._sQuatB[2] * this._convergenceOriginQuat[2] +
          this._sQuatB[3] * this._convergenceOriginQuat[3],
        );
        const rotDeg = 2 * Math.acos(clamp(dotQ, 0, 1)) * (180 / Math.PI);
        if (rotDeg > this._convergenceMaxRotDeg) this._convergenceMaxRotDeg = rotDeg;
      }
      this._convergenceStreakMs = Math.max(0, hostMs - this._convergenceStreakStartHostMs);
      if (this._convergenceStreakMs >= this._convergenceRequiredMs) {
        this._convergenceCompleted = true;
        this._convergenceDurationMs = Math.max(
          this._convergenceStreakMs,
          hostMs - this._convergenceStartHostMs,
        );
        // Only auto-recenter after startup convergence if the device actually remained stationary;
        // NEVER steal the user's origin mid-walk!
        const stayedStationary =
          this._convergenceMaxDriftCm < 3.0 && this._convergenceMaxRotDeg < 8.0;
        if (
          this._autoRecenterOnConvergence &&
          !this._autoRecenteredAfterConvergence &&
          stayedStationary
        ) {
          this._autoRecenteredAfterConvergence = true;
          this._outState.headPosM[0] = this._worldPosRel[0];
          this._outState.headPosM[1] = this._worldPosRel[1];
          this._outState.headPosM[2] = this._worldPosRel[2];
          quatIdentity(this._outState.headQuat);
          this.recenter(hostMs);
        }
      }
    }
  }

  _injectInterpolatedReplaySample(nowMs) {
    const samples = this._replaySamples;
    if (!samples.length) return;
    let elapsed = Math.max(0, nowMs - this._replayStartHostMs);
    if (this._replayDurationMs > 0) {
      if (this._replayLoop) {
        elapsed = elapsed % this._replayDurationMs;
      } else if (elapsed >= this._replayDurationMs) {
        elapsed = this._replayDurationMs;
      }
    }

    let i = this._replayCursor;
    if (i >= samples.length || samples[i].t > elapsed) i = 0;
    while (i + 1 < samples.length && samples[i + 1].t <= elapsed) i++;
    this._replayCursor = i;

    const a = samples[i];
    const b = i + 1 < samples.length ? samples[i + 1] : a;
    const span = b.t - a.t;
    const alpha = span > 1e-4 ? clamp((elapsed - a.t) / span, 0, 1) : 0;

    const pos = [
      a.position[0] + (b.position[0] - a.position[0]) * alpha,
      a.position[1] + (b.position[1] - a.position[1]) * alpha,
      a.position[2] + (b.position[2] - a.position[2]) * alpha,
    ];
    quatSlerp(this._sQuatC, a.orientation, b.orientation, alpha);
    const ori = [this._sQuatC[0], this._sQuatC[1], this._sQuatC[2], this._sQuatC[3]];

    let devQ = null;
    if (a.deviceQuat && b.deviceQuat) {
      const qd = [0, 0, 0, 1];
      quatSlerp(qd, a.deviceQuat, b.deviceQuat, alpha);
      devQ = qd;
    } else if (a.deviceQuat) {
      devQ = a.deviceQuat;
    }

    this.ingestPoseEvent({
      t: nowMs,
      cameraTimestampMs: nowMs,
      coordinateSystem: a.coordinateSystem,
      position: pos,
      orientation: ori,
      deviceQuat: devQ,
      trackingState: a.trackingState || "tracking",
    });
  }

  update(nowMs = this._nowFn()) {
    if (this._replayActive && !this._replayNative && this._replaySamples.length > 0) {
      this._injectInterpolatedReplaySample(nowMs);
    }

    const rec = this._recenterSmoother.sample(nowMs);

    if (this._mode === "face") {
      const fp =
        this._source === "native" ||
        this._source === "mediapipe" ||
        this._source === "replay" ||
        this._source === "replay_native"
          ? this._faceCtrl.update(nowMs)
          : [0, 0, 0];

      this._outState.mode = "face";
      this._outState.source = this._source;
      this._outState.trackingState = this._faceCtrl.isLost() ? "face_lost" : this._trackingState;
      this._outState.coordinateSystem = this._coordinateSystem;
      this._outState.eyeScreenM[0] = fp[0] + rec.posOffset[0];
      this._outState.eyeScreenM[1] = fp[1] + rec.posOffset[1];
      this._outState.eyeScreenM[2] = fp[2] + rec.posOffset[2];
      const hasLiveFaceDist =
        this._hasFaceZOrigin &&
        (this._source === "native" ||
          this._source === "mediapipe" ||
          this._source === "replay" ||
          this._source === "replay_native");
      this._outState.originFaceDistM = clamp(Number(this._originFaceZ) || 0.45, 0.15, 2.0);
      this._outState.eyeDistanceM = hasLiveFaceDist
        ? clamp(this._outState.originFaceDistM + this._outState.eyeScreenM[2], 0.12, 2.5)
        : null;
      if (this._trackedEyeHalfVec) {
        const hv = this._trackedEyeHalfVec;
        this._outState.leftEyeOffsetM = [-hv[0], -hv[1], -hv[2]];
        this._outState.rightEyeOffsetM = [hv[0], hv[1], hv[2]];
      } else {
        this._outState.leftEyeOffsetM = null;
        this._outState.rightEyeOffsetM = null;
      }
      quatIdentity(this._outState.deviceQuat);
      this._outState.headPosM[0] = this._outState.eyeScreenM[0];
      this._outState.headPosM[1] = this._outState.eyeScreenM[1];
      this._outState.headPosM[2] = this._outState.eyeScreenM[2];
      quatIdentity(this._outState.headQuat);
      this._outState.recentering = rec.active;
      this._outState.poseHz = Number(this._poseHz.toFixed(1));
      this._outState.imuHz = Number(this._imuHz.toFixed(1));
      this._maybeRecordTraceSample(nowMs);
      return this._outState;
    }

    // World 6DoF update + 200Hz IMU prediction (~18ms)
    const imuAgeSec = this._lastImuHostMs >= 0 ? (nowMs - this._lastImuHostMs) / 1000 : 999;
    const predSec =
      this._source === "replay" || this._source === "replay_native"
        ? 0
        : imuAgeSec <= 0.1
          ? this._predictionSec
          : 0;
    quatIntegrateOmega(this._qPredicted, this._qFused, this._omega, predSec, this._sQuatA);

    let px = 0;
    let py = 0;
    let pz = 0;
    if (
      this._source === "native" ||
      this._source === "webxr" ||
      this._source === "replay" ||
      this._source === "replay_native"
    ) {
      if (
        this._source !== "replay" &&
        this._source !== "replay_native" &&
        this._worldTrackingHealthy &&
        this._lastWorldPoseHostMs >= 0 &&
        nowMs - this._lastWorldPoseHostMs > this._stalePoseTimeoutMs
      ) {
        this._worldTrackingHealthy = false;
        this._trackingState = "paused";
        this._lossStartMs = this._lastWorldPoseHostMs + this._stalePoseTimeoutMs;
        quatCopy(this._qAnchorAtLoss, this._qPredicted);
      }

      if (this._worldTrackingHealthy) {
        px = this._worldPosRel[0];
        py = this._worldPosRel[1];
        pz = this._worldPosRel[2];
        if (this._recoveryStartMs >= 0) {
          const recElapsed = nowMs - this._recoveryStartMs;
          if (recElapsed < this._fallbackTransitionMs) {
            const keepW = 1 - smoothstep01(recElapsed / this._fallbackTransitionMs);
            px += keepW * this._recoveryDelta[0];
            py += keepW * this._recoveryDelta[1];
            pz += keepW * this._recoveryDelta[2];
          } else {
            this._recoveryStartMs = -1;
          }
        }
      } else {
        // Short tracking loss hold + smooth 3DoF+ neck model fallback
        if (this._lossStartMs < 0) {
          this._lossStartMs = nowMs;
          quatCopy(this._qAnchorAtLoss, this._qPredicted);
        }
        const lossElapsed = Math.max(0, nowMs - this._lossStartMs);
        quatConjugate(this._sQuatB, this._qAnchorAtLoss);
        quatMultiply(this._sQuatC, this._sQuatB, this._qPredicted);
        quatNormalize(this._sQuatC, this._sQuatC);
        quatRotateVec3(this._sPosA, this._sQuatC, this._neckVec);
        const neckDx = this._sPosA[0] - this._neckVec[0];
        const neckDy = this._sPosA[1] - this._neckVec[1];
        const neckDz = this._sPosA[2] - this._neckVec[2];
        const blend =
          lossElapsed > this._lossGraceMs
            ? smoothstep01((lossElapsed - this._lossGraceMs) / this._fallbackTransitionMs)
            : 0;
        if (blend > 0) this._wasDegraded = true;
        px = this._lastTrustedWorldPos[0] + blend * neckDx;
        py = this._lastTrustedWorldPos[1] + blend * neckDy;
        pz = this._lastTrustedWorldPos[2] + blend * neckDz;
      }
    } else if (this._source === "web") {
      // Pure gyro + 3DoF+ neck model
      quatRotateVec3(this._sPosA, this._qPredicted, this._neckVec);
      px = this._sPosA[0] - this._neckVec[0];
      py = this._sPosA[1] - this._neckVec[1];
      pz = this._sPosA[2] - this._neckVec[2];
    }

    // Apply smooth manual recenter offset if active
    this._outState.mode = "world";
    this._outState.source = this._source;
    this._outState.trackingState = this._trackingState;
    this._outState.trackingFailureReason = this._trackingFailureReason;
    this._outState.coordinateSystem = this._coordinateSystem;
    this._outState.headPosM[0] = px + rec.posOffset[0];
    this._outState.headPosM[1] = py + rec.posOffset[1];
    this._outState.headPosM[2] = pz + rec.posOffset[2];
    if (rec.active) {
      quatMultiply(this._sQuatB, rec.quatOffset, this._qPredicted);
      quatNormalize(this._outState.headQuat, this._sQuatB);
    } else {
      quatCopy(this._outState.headQuat, this._qPredicted);
    }
    this._outState.eyeScreenM[0] = 0;
    this._outState.eyeScreenM[1] = 0;
    this._outState.eyeScreenM[2] = 0;
    this._outState.recentering = rec.active;
    this._outState.poseHz = Number(this._poseHz.toFixed(1));
    this._outState.imuHz = Number(this._imuHz.toFixed(1));
    this._maybeRecordTraceSample(nowMs);
    return this._outState;
  }

  _maybeRecordTraceSample(nowMs) {
    if (!this._recordingTrace) return;
    const relT = Math.max(0, nowMs - this._traceStartMs);
    if (this._mode === "face") {
      this._traceSamples.push({
        t: Number(relT.toFixed(2)),
        mode: "face",
        coordinateSystem: "screen_center",
        position: [
          Number(this._lastRawFace[0].toFixed(5)),
          Number(this._lastRawFace[1].toFixed(5)),
          Number(this._lastRawFace[2].toFixed(5)),
        ],
        orientation: [0, 0, 0, 1],
        deviceQuat: this._qDeviceRel.map((v) => Number(v.toFixed(5))),
        trackingState: this._outState.trackingState,
      });
    } else {
      this._traceSamples.push({
        t: Number(relT.toFixed(2)),
        mode: "world",
        coordinateSystem: "landscape_rh_yup",
        position: this._outState.headPosM.map((v) => Number(v.toFixed(5))),
        orientation: this._outState.headQuat.map((v) => Number(v.toFixed(5))),
        trackingState: this._outState.trackingState,
      });
    }
  }

  getStatusSummary() {
    return {
      mode: this._mode,
      source: this._source,
      coordinateSystem: this._coordinateSystem,
      trackingState: this._trackingState,
      trackingFailureReason: this._trackingFailureReason,
      poseHz: Number(this._poseHz.toFixed(2)),
      imuHz: Number(this._imuHz.toFixed(2)),
      poseLatencyMs: this._latency.getStats(),
      replayActive: this._replayActive,
      replayNative: this._replayNative,
      webXrActive: Boolean(this._xrSession),
      nativeStatus: this._nativeStatus,
      headPosM: [...this._outState.headPosM],
      headQuat: [...this._outState.headQuat],
      eyeScreenM: [...this._outState.eyeScreenM],
      eyeDistanceM: this._outState.eyeDistanceM,
      originFaceDistM: this._outState.originFaceDistM,
      deviceQuat: [...this._outState.deviceQuat],
      recentering: this._outState.recentering,
      worldJumpRejectCount: this._worldJumpRejectCount,
      faceMetrics: this._mode === "face" ? this.getFaceMetrics() : null,
      convergence: {
        requiredMs: this._convergenceRequiredMs,
        completed: this._convergenceCompleted,
        streakMs: Number(this._convergenceStreakMs.toFixed(1)),
        durationMs: this._convergenceDurationMs !== null ? Number(this._convergenceDurationMs.toFixed(1)) : null,
        maxDriftCm: Number(this._convergenceMaxDriftCm.toFixed(4)),
        maxRotDeg: Number(this._convergenceMaxRotDeg.toFixed(2)),
        autoRecentered: this._autoRecenteredAfterConvergence,
      },
    };
  }
}
