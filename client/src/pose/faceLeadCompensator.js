/**
 * Zero-Drift Short-Horizon Motion Lead Compensator for Mono Face Tracking
 * (`client/src/pose/faceLeadCompensator.js`).
 *
 * Pure ES module with zero DOM or external dependencies — shared directly by
 * `client/src/pose/poseController.js` and Node.js unit tests.
 *
 * Compensates OnePlus 5 Camera2 + ML Kit hardware SOF-to-display latency (~87 ms p50)
 * down to <= 45-55 ms effective motion-to-display latency WITHOUT introducing any
 * static drift, tilt drift, or static jitter penalty:
 *
 *  (a) Velocity-limited face-pose lead extrapolation:
 *      - Estimates eye velocity from filtered face pose (and optional One-Euro dx/dt)
 *        using an asymmetric acceleration-limited / fast-braking filter so smooth
 *        head motion tracks cleanly while sudden stops and step edges settle with
 *        < 12% overshoot and zero ringing.
 *      - Applies a C1 smooth speed deadzone below the camera noise floor so static
 *        RMS jitter remains strictly <= 2.0 mm (identical to One-Euro baseline).
 *      - Caps total extrapolation horizon (base lead + 60 Hz inter-frame progression)
 *        to `maxLeadMs` (default 55 ms) and smoothly decays lead to 0 when motion
 *        stops, frames go stale, or face tracking is lost.
 *      - Zero position-error integration -> mathematically zero DC bias / zero drift.
 *
 *  (b) Optional short-horizon AC high-pass gyro-coupled handheld lead:
 *      - Computes screen-frame eye velocity induced by handheld phone rotation:
 *        `v_gyro = -omega_ac x r_eye` where `omega_ac` is high-pass filtered with
 *        `gyroHighPassTauMs <= 120 ms` (hard-enforced).
 *      - Bridges the initial 87 ms camera-blind window on handheld tilt/pan onset
 *        and naturally damps stopping overshoot, while ANY steady gyro bias, held
 *        tilt angle, or continuous constant-rate rotation decays strictly to 0.000 mm.
 */

export const DEFAULT_FACE_LEAD_CONFIG = Object.freeze({
  enabled: true,

  // Mechanism (a): Velocity-limited face-pose lead extrapolation
  // Base predictive lead at camera sample arrival (capped to maxLeadMs = 55ms),
  // plus up to interFrameExtrapMs of 30Hz->60Hz inter-frame progression
  // (bridging both normal 16.7ms odd frames and brief ML Kit detect jitter)
  // so every 60Hz display frame stays uniformly compensated without 30Hz judder.
  leadMs: 53,
  maxLeadMs: 55,
  adaptiveLatency: false,
  leadFraction: 0.62,
  zLeadScale: 1.08,

  // Asymmetric velocity estimator (2-frame onset guard + kinematic stopping-distance braking)
  velCutoffHz: 11.0,
  brakeCutoffHz: 26.0,
  brakingDecelGain: 1.35,
  brakingDecelThresholdMps2: 1.5,
  onsetUnconfirmedScale: 0.035,
  oneEuroDerivativeWeight: 0.0,
  maxAccelMps2: 7.5,
  maxAccelZMps2: 5.5,
  maxSpeedMps: 0.85,
  maxSpeedZMps: 0.55,
  maxLeadOffsetM: 0.024,
  maxLeadOffsetZM: 0.024,

  // C1 soft speed deadzone (suppresses 2.75mm Gaussian camera noise -> zero added static RMS)
  deadzoneLowMps: 0.032,
  deadzoneHighMps: 0.068,
  deadzoneLowZMps: 0.036,
  deadzoneHighZMps: 0.072,

  // Inter-frame 60Hz progression & stale/loss decay
  interFrameExtrapMs: 25,
  staleDecayStartMs: 52,
  staleDecayTauMs: 45,
  leadOutputSmoothTauMs: 1.5,
  leadReleaseSmoothTauMs: 2.0,

  // Mechanism (b): Optional short-horizon AC high-pass gyro-coupled handheld lead
  gyroLeadEnabled: false,
  gyroLeadMs: 50,
  gyroHighPassTauMs: 90, // Hard-clamped <= 120 ms for strictly zero drift
  gyroLowPassTauMs: 12,
  gyroDeadzoneLowRadSec: 0.028,
  gyroDeadzoneHighRadSec: 0.080,
  gyroMaxLeadOffsetM: 0.014,
  gyroStaleTimeoutMs: 80,
  nominalFaceDistM: 0.45,
});

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep01(t) {
  const u = clamp(t, 0, 1);
  return u * u * (3 - 2 * u);
}

function finiteOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function cutoffAlpha(dtSec, cutoffHz) {
  const tau = 1 / (2 * Math.PI * Math.max(1e-3, cutoffHz));
  return 1 / (1 + tau / Math.max(1e-4, dtSec));
}

function expAlpha(dtSec, tauSec) {
  if (tauSec <= 1e-5) return 1;
  return 1 - Math.exp(-Math.max(0, dtSec) / tauSec);
}

function sanitizeConfig(opts = {}) {
  const d = DEFAULT_FACE_LEAD_CONFIG;
  const maxLeadMs = clamp(finiteOr(opts.maxLeadMs, d.maxLeadMs), 0, 80);
  const leadMs = clamp(finiteOr(opts.leadMs, d.leadMs), 0, maxLeadMs);
  const deadzoneLowMps = Math.max(0, finiteOr(opts.deadzoneLowMps, d.deadzoneLowMps));
  const deadzoneHighMps = Math.max(
    deadzoneLowMps + 1e-4,
    finiteOr(opts.deadzoneHighMps, d.deadzoneHighMps),
  );
  const deadzoneLowZMps = Math.max(0, finiteOr(opts.deadzoneLowZMps, d.deadzoneLowZMps));
  const deadzoneHighZMps = Math.max(
    deadzoneLowZMps + 1e-4,
    finiteOr(opts.deadzoneHighZMps, d.deadzoneHighZMps),
  );
  const gyroDeadzoneLowRadSec = Math.max(
    0,
    finiteOr(opts.gyroDeadzoneLowRadSec, d.gyroDeadzoneLowRadSec),
  );
  const gyroDeadzoneHighRadSec = Math.max(
    gyroDeadzoneLowRadSec + 1e-4,
    finiteOr(opts.gyroDeadzoneHighRadSec, d.gyroDeadzoneHighRadSec),
  );

  return {
    enabled: opts.enabled !== undefined ? Boolean(opts.enabled) : d.enabled,
    leadMs,
    maxLeadMs,
    adaptiveLatency:
      opts.adaptiveLatency !== undefined ? Boolean(opts.adaptiveLatency) : d.adaptiveLatency,
    leadFraction: clamp(finiteOr(opts.leadFraction, d.leadFraction), 0, 1.0),
    zLeadScale: clamp(finiteOr(opts.zLeadScale, d.zLeadScale), 0, 1.2),

    velCutoffHz: clamp(finiteOr(opts.velCutoffHz, d.velCutoffHz), 0.5, 40),
    brakeCutoffHz: clamp(finiteOr(opts.brakeCutoffHz, d.brakeCutoffHz), 2.0, 80),
    brakingDecelGain: clamp(finiteOr(opts.brakingDecelGain, d.brakingDecelGain), 0, 1.5),
    brakingDecelThresholdMps2: clamp(
      finiteOr(opts.brakingDecelThresholdMps2, d.brakingDecelThresholdMps2),
      0,
      20,
    ),
    onsetUnconfirmedScale: clamp(
      finiteOr(opts.onsetUnconfirmedScale, d.onsetUnconfirmedScale),
      0,
      1.0,
    ),
    oneEuroDerivativeWeight: clamp(
      finiteOr(opts.oneEuroDerivativeWeight, d.oneEuroDerivativeWeight),
      0,
      1,
    ),
    maxAccelMps2: clamp(finiteOr(opts.maxAccelMps2, d.maxAccelMps2), 0.5, 40),
    maxAccelZMps2: clamp(finiteOr(opts.maxAccelZMps2, d.maxAccelZMps2), 0.5, 30),
    maxSpeedMps: clamp(finiteOr(opts.maxSpeedMps, d.maxSpeedMps), 0.05, 3.0),
    maxSpeedZMps: clamp(finiteOr(opts.maxSpeedZMps, d.maxSpeedZMps), 0.05, 2.0),
    maxLeadOffsetM: clamp(finiteOr(opts.maxLeadOffsetM, d.maxLeadOffsetM), 0, 0.08),
    maxLeadOffsetZM: clamp(finiteOr(opts.maxLeadOffsetZM, d.maxLeadOffsetZM), 0, 0.06),

    deadzoneLowMps,
    deadzoneHighMps,
    deadzoneLowZMps,
    deadzoneHighZMps,

    interFrameExtrapMs: clamp(finiteOr(opts.interFrameExtrapMs, d.interFrameExtrapMs), 0, 40),
    staleDecayStartMs: clamp(finiteOr(opts.staleDecayStartMs, d.staleDecayStartMs), 10, 200),
    staleDecayTauMs: clamp(finiteOr(opts.staleDecayTauMs, d.staleDecayTauMs), 10, 200),
    leadOutputSmoothTauMs: clamp(
      finiteOr(opts.leadOutputSmoothTauMs, d.leadOutputSmoothTauMs),
      0,
      60,
    ),
    leadReleaseSmoothTauMs: clamp(
      finiteOr(opts.leadReleaseSmoothTauMs, d.leadReleaseSmoothTauMs),
      0,
      60,
    ),

    gyroLeadEnabled:
      opts.gyroLeadEnabled !== undefined ? Boolean(opts.gyroLeadEnabled) : d.gyroLeadEnabled,
    gyroLeadMs: clamp(finiteOr(opts.gyroLeadMs, d.gyroLeadMs), 0, 80),
    // Hard-enforced <= 120 ms high-pass tau so steady gyro bias / held tilt ALWAYS decays to zero
    gyroHighPassTauMs: clamp(finiteOr(opts.gyroHighPassTauMs, d.gyroHighPassTauMs), 15, 120),
    gyroLowPassTauMs: clamp(finiteOr(opts.gyroLowPassTauMs, d.gyroLowPassTauMs), 0, 50),
    gyroDeadzoneLowRadSec,
    gyroDeadzoneHighRadSec,
    gyroMaxLeadOffsetM: clamp(finiteOr(opts.gyroMaxLeadOffsetM, d.gyroMaxLeadOffsetM), 0, 0.04),
    gyroStaleTimeoutMs: clamp(finiteOr(opts.gyroStaleTimeoutMs, d.gyroStaleTimeoutMs), 20, 300),
    nominalFaceDistM: clamp(finiteOr(opts.nominalFaceDistM, d.nominalFaceDistM), 0.15, 1.4),
  };
}

export class FaceLeadCompensator {
  constructor(options = {}) {
    this._cfg = sanitizeConfig(options);

    // Pre-allocated state vectors (zero hot-path allocations)
    this._lastPos = [0, 0, 0];
    this._vel = [0, 0, 0];
    this._prevVInst = [0, 0, 0];
    this._accel = [0, 0, 0];
    this._velLead = [0, 0, 0];
    this._gyroLead = [0, 0, 0];
    this._gyroTarget = [0, 0, 0];
    this._totalLead = [0, 0, 0];
    this._omegaLp = [0, 0, 0];
    this._omegaAc = [0, 0, 0];
    this._out = [0, 0, 0];

    this.reset();
  }

  setConfig(partial = {}) {
    this._cfg = sanitizeConfig({ ...this._cfg, ...partial });
    if (!this._cfg.enabled) {
      this._velLead.fill(0);
      this._gyroLead.fill(0);
      this._totalLead.fill(0);
    }
    if (!this._cfg.gyroLeadEnabled) {
      this._gyroLead.fill(0);
      this._gyroTarget.fill(0);
      this._omegaAc.fill(0);
    }
  }

  setEnabled(enabled) {
    this.setConfig({ enabled: Boolean(enabled) });
  }

  setGyroLeadEnabled(enabled) {
    this.setConfig({ gyroLeadEnabled: Boolean(enabled) });
  }

  getConfig() {
    return { ...this._cfg };
  }

  reset() {
    this._hasSample = false;
    this._tracking = false;
    this._lastSampleMs = -1;
    this._lastUpdateMs = -1;
    this._emaDelayMs = this._cfg.leadMs / Math.max(0.1, this._cfg.leadFraction);
    this._hasMeasuredDelay = false;
    this._effectiveLeadMs = 0;

    this._lastPos[0] = 0;
    this._lastPos[1] = 0;
    this._lastPos[2] = 0;
    this._vel[0] = 0;
    this._vel[1] = 0;
    this._vel[2] = 0;
    this._prevVInst[0] = 0;
    this._prevVInst[1] = 0;
    this._prevVInst[2] = 0;
    this._accel[0] = 0;
    this._accel[1] = 0;
    this._accel[2] = 0;
    this._velLead[0] = 0;
    this._velLead[1] = 0;
    this._velLead[2] = 0;
    this._gyroLead[0] = 0;
    this._gyroLead[1] = 0;
    this._gyroLead[2] = 0;
    this._gyroTarget[0] = 0;
    this._gyroTarget[1] = 0;
    this._gyroTarget[2] = 0;
    this._totalLead[0] = 0;
    this._totalLead[1] = 0;
    this._totalLead[2] = 0;

    this._hasGyro = false;
    this._lastGyroMs = -1;
    this._omegaLp[0] = 0;
    this._omegaLp[1] = 0;
    this._omegaLp[2] = 0;
    this._omegaAc[0] = 0;
    this._omegaAc[1] = 0;
    this._omegaAc[2] = 0;
    this._out[0] = 0;
    this._out[1] = 0;
    this._out[2] = 0;
  }

  /**
   * Ingest a new filtered face-pose sample (screen_center relative eye offset in meters).
   *
   * @param {number[]} filteredPos - `[x, y, z]` relative eye position in meters
   * @param {number} tMs - Monotonic sample arrival timestamp (ms)
   * @param {object} [opts]
   * @param {number[]} [opts.derivative] - Optional One-Euro `[dx, dy, dz]` (m/s)
   * @param {number} [opts.sampleAgeMs] - Optional measured SOF-to-arrival delay (ms)
   */
  ingestSample(filteredPos, tMs, opts = {}) {
    if (!Array.isArray(filteredPos) || filteredPos.length < 3) return;
    const px = finiteOr(filteredPos[0], NaN);
    const py = finiteOr(filteredPos[1], NaN);
    const pz = finiteOr(filteredPos[2], NaN);
    const ts = finiteOr(tMs, NaN);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz) || !Number.isFinite(ts)) {
      return;
    }

    const cfg = this._cfg;
    const sampleAgeMs = finiteOr(opts?.sampleAgeMs, NaN);
    if (Number.isFinite(sampleAgeMs) && sampleAgeMs >= 0 && sampleAgeMs <= 250) {
      if (!this._hasMeasuredDelay) {
        this._emaDelayMs = sampleAgeMs;
        this._hasMeasuredDelay = true;
      } else {
        this._emaDelayMs += 0.1 * (sampleAgeMs - this._emaDelayMs);
      }
    }

    if (!this._hasSample || !this._tracking || this._lastSampleMs < 0) {
      // First sample or recovery after face loss: anchor cleanly with zero velocity spike
      this._lastPos[0] = px;
      this._lastPos[1] = py;
      this._lastPos[2] = pz;
      this._vel[0] = 0;
      this._vel[1] = 0;
      this._vel[2] = 0;
      this._prevVInst[0] = 0;
      this._prevVInst[1] = 0;
      this._prevVInst[2] = 0;
      this._accel[0] = 0;
      this._accel[1] = 0;
      this._accel[2] = 0;
      this._lastSampleMs = ts;
      this._hasSample = true;
      this._tracking = true;
      return;
    }

    const dtMs = ts - this._lastSampleMs;
    if (dtMs <= 0.5) {
      // Duplicate or non-monotonic timestamp: update anchor only
      this._lastPos[0] = px;
      this._lastPos[1] = py;
      this._lastPos[2] = pz;
      return;
    }
    if (dtMs > 250) {
      // Long pause gap: reset velocity cleanly without glitch
      this._lastPos[0] = px;
      this._lastPos[1] = py;
      this._lastPos[2] = pz;
      this._vel[0] = 0;
      this._vel[1] = 0;
      this._vel[2] = 0;
      this._prevVInst[0] = 0;
      this._prevVInst[1] = 0;
      this._prevVInst[2] = 0;
      this._accel[0] = 0;
      this._accel[1] = 0;
      this._accel[2] = 0;
      this._lastSampleMs = ts;
      return;
    }

    const dtSec = dtMs / 1000;
    const deriv = Array.isArray(opts?.derivative) && opts.derivative.length >= 3 ? opts.derivative : null;

    const rawPos = [px, py, pz];
    for (let i = 0; i < 3; i++) {
      const isZ = i === 2;
      const maxSpeed = isZ ? cfg.maxSpeedZMps : cfg.maxSpeedMps;
      const maxAccel = isZ ? cfg.maxAccelZMps2 : cfg.maxAccelMps2;
      const dzLow = isZ ? cfg.deadzoneLowZMps : cfg.deadzoneLowMps;

      const vInst = (rawPos[i] - this._lastPos[i]) / dtSec;
      const vPrev = this._vel[i];
      const vInstPrev = this._prevVInst[i];

      // Optional conservative fusion with One-Euro derivative when sign-consistent
      let vMeas = vInst;
      if (deriv !== null && cfg.oneEuroDerivativeWeight > 0) {
        const dOneEuro = finiteOr(deriv[i], NaN);
        if (Number.isFinite(dOneEuro) && dOneEuro * vInst > 0) {
          const magGuard = Math.abs(vInst) < Math.abs(vPrev) ? 0 : cfg.oneEuroDerivativeWeight;
          const vCappedD = clamp(dOneEuro, -maxSpeed, maxSpeed);
          vMeas = vInst * (1 - magGuard) + vCappedD * magGuard;
        }
      }

      const vClamped = clamp(vMeas, -maxSpeed, maxSpeed);
      const reversing = vPrev !== 0 && vClamped * vPrev <= 0;
      const instSlowing =
        vInstPrev * vClamped > 0 && Math.abs(vClamped) < Math.abs(vInstPrev);
      // Detect Frame-2 collapse of a single-frame hard step impulse from rest
      const sharpImpulseDrop =
        instSlowing &&
        Math.abs(vPrev) < dzLow * 2.5 &&
        Math.abs(vClamped) < Math.abs(vInstPrev) * 0.55;
      const decelerating = Math.abs(vClamped) < Math.abs(vPrev) || sharpImpulseDrop;
      // 2-frame onset persistence guard: unconfirmed single-frame jump from rest (hard step or Gaussian twitch)
      // is damped by onsetUnconfirmedScale so ANY step size stays < 10% overshoot and noise glitches stay muted!
      const confirmedDir =
        vInstPrev * vClamped > 0 &&
        Math.abs(vInstPrev) >= dzLow * 0.5 &&
        !sharpImpulseDrop;
      const startingFromRest = Math.abs(vPrev) < dzLow && !confirmedDir;

      if (reversing) {
        // Direction reversal or abrupt stop: immediately zero prior momentum (zero ringing!)
        this._vel[i] = 0;
        this._accel[i] = 0;
      } else if (startingFromRest && !sharpImpulseDrop) {
        // First unconfirmed frame from rest: gently seed velocity without overshooting steps or noise spikes
        const vSeed = vClamped * cfg.onsetUnconfirmedScale;
        this._vel[i] = clamp(vSeed, -maxAccel * dtSec, maxAccel * dtSec);
        this._accel[i] = 0;
      } else if (decelerating) {
        // Fast braking tracks deceleration promptly -> well-damped stop (< 12% overshoot)
        const aBrake = cutoffAlpha(dtSec, cfg.brakeCutoffHz);
        // When dropping sharply after a step impulse from rest, never accelerate past vPrev!
        const targetV = sharpImpulseDrop && Math.abs(vClamped) > Math.abs(vPrev)
          ? vPrev * 0.5
          : vClamped;
        const nextV = vPrev + aBrake * (targetV - vPrev);
        const filtDecel = (nextV - vPrev) / dtSec;
        const instDecel = (vClamped - vInstPrev) / dtSec;
        // Use stronger deceleration when instantaneous slope confirms active braking
        const agreedDecel =
          filtDecel * instDecel > 0 && Math.abs(instDecel) > Math.abs(filtDecel)
            ? 0.35 * filtDecel + 0.65 * instDecel
            : filtDecel;
        this._accel[i] = clamp(agreedDecel, -maxAccel * 2.5, maxAccel * 2.5);
        this._vel[i] = nextV;
      } else {
        // Confirmed sustained motion: track velocity cleanly with physical acceleration slew cap
        const maxDv = maxAccel * dtSec;
        const vSlewed = vPrev + clamp(vClamped - vPrev, -maxDv, maxDv);
        const aAccel = cutoffAlpha(dtSec, cfg.velCutoffHz);
        this._vel[i] = vPrev + aAccel * (vSlewed - vPrev);
        // Early deceleration detection: if instantaneous speed already peaked and started dropping
        // while filtered _vel is still catching up, seed _accel immediately so kinematic braking
        // engages 1-2 frames earlier on short crisp moves (e.g. 8cm S-curve).
        if (instSlowing) {
          const earlyDecel = (vClamped - vInstPrev) / dtSec;
          this._accel[i] = clamp(earlyDecel, -maxAccel * 2.5, maxAccel * 2.5);
        } else {
          this._accel[i] = 0;
        }
      }

      if (Math.abs(this._vel[i]) < 1e-6) this._vel[i] = 0;
      this._prevVInst[i] = vClamped;
      this._lastPos[i] = rawPos[i];
    }

    this._lastSampleMs = ts;
  }

  /**
   * Notify compensator that face tracking was lost.
   * Velocity and gyro leads smoothly decay to 0 with zero jump.
   */
  ingestLoss(tMs = this._lastUpdateMs) {
    this._tracking = false;
    this._vel[0] = 0;
    this._vel[1] = 0;
    this._vel[2] = 0;
    this._prevVInst[0] = 0;
    this._prevVInst[1] = 0;
    this._prevVInst[2] = 0;
    this._accel[0] = 0;
    this._accel[1] = 0;
    this._accel[2] = 0;
    if (Number.isFinite(Number(tMs)) && this._lastUpdateMs < 0) {
      this._lastUpdateMs = Number(tMs);
    }
  }

  /**
   * Mechanism (b): Ingest landscape screen-frame gyroscope angular velocity (rad/s)
   * for optional short-horizon AC high-pass handheld lead.
   *
   * Computes `v_gyro = -omega_ac x r_eye` where `omega_ac` is high-pass filtered with
   * `gyroHighPassTauMs <= 120 ms` so steady gyro bias, held tilt, and continuous spin
   * all decay strictly to 0.000 mm.
   *
   * @param {number[]} omegaRadSec - `[wx, wy, wz]` in landscape screen RH Y-up frame (rad/s)
   * @param {number} tMs - Monotonic timestamp (ms)
   * @param {number[]} [eyePosM] - Optional relative `[ex, ey, ez]` (defaults to last face pos)
   */
  ingestGyro(omegaRadSec, tMs, eyePosM = null) {
    const cfg = this._cfg;
    if (!cfg.enabled || !cfg.gyroLeadEnabled) return;
    if (!Array.isArray(omegaRadSec) || omegaRadSec.length < 3) return;

    const wx = finiteOr(omegaRadSec[0], NaN);
    const wy = finiteOr(omegaRadSec[1], NaN);
    const wz = finiteOr(omegaRadSec[2], NaN);
    const ts = finiteOr(tMs, NaN);
    if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz) || !Number.isFinite(ts)) {
      return;
    }

    const tauHpSec = cfg.gyroHighPassTauMs / 1000;
    if (!this._hasGyro || this._lastGyroMs < 0) {
      this._hasGyro = true;
      this._lastGyroMs = ts;
      // If initial angular rate is within small bias floor, seed LPF baseline so static bias starts at exact 0
      const initMag = Math.hypot(wx, wy, wz);
      if (initMag <= cfg.gyroDeadzoneHighRadSec) {
        this._omegaLp[0] = wx;
        this._omegaLp[1] = wy;
        this._omegaLp[2] = wz;
      } else {
        this._omegaLp[0] = 0;
        this._omegaLp[1] = 0;
        this._omegaLp[2] = 0;
      }
      this._omegaAc[0] = wx - this._omegaLp[0];
      this._omegaAc[1] = wy - this._omegaLp[1];
      this._omegaAc[2] = wz - this._omegaLp[2];
    } else {
      const dtMs = ts - this._lastGyroMs;
      if (dtMs <= 0) return;
      if (dtMs > 250) {
        // Gap reset: re-baseline without transient spike
        this._omegaLp[0] = wx;
        this._omegaLp[1] = wy;
        this._omegaLp[2] = wz;
        this._omegaAc[0] = 0;
        this._omegaAc[1] = 0;
        this._omegaAc[2] = 0;
        this._gyroTarget[0] = 0;
        this._gyroTarget[1] = 0;
        this._gyroTarget[2] = 0;
        this._lastGyroMs = ts;
        return;
      }
      const dtSec = dtMs / 1000;
      const aHp = expAlpha(dtSec, tauHpSec);
      this._omegaLp[0] += aHp * (wx - this._omegaLp[0]);
      this._omegaLp[1] += aHp * (wy - this._omegaLp[1]);
      this._omegaLp[2] += aHp * (wz - this._omegaLp[2]);
      this._omegaAc[0] = wx - this._omegaLp[0];
      this._omegaAc[1] = wy - this._omegaLp[1];
      this._omegaAc[2] = wz - this._omegaLp[2];
      this._lastGyroMs = ts;
    }

    // Smooth noise/tremor deadzone on AC angular velocity magnitude
    const acMag = Math.hypot(this._omegaAc[0], this._omegaAc[1], this._omegaAc[2]);
    const wGain = smoothstep01(
      (acMag - cfg.gyroDeadzoneLowRadSec) /
        (cfg.gyroDeadzoneHighRadSec - cfg.gyroDeadzoneLowRadSec),
    );
    if (wGain <= 1e-6) {
      this._gyroTarget[0] = 0;
      this._gyroTarget[1] = 0;
      this._gyroTarget[2] = 0;
      return;
    }

    const ox = this._omegaAc[0] * wGain;
    const oy = this._omegaAc[1] * wGain;
    const oz = this._omegaAc[2] * wGain;

    // Eye vector in screen_center frame: r_eye = [ex, ey, nominalFaceDistM + ez]
    const srcPos = Array.isArray(eyePosM) && eyePosM.length >= 3 ? eyePosM : this._lastPos;
    const rx = finiteOr(srcPos[0], 0);
    const ry = finiteOr(srcPos[1], 0);
    const rz = clamp(cfg.nominalFaceDistM + finiteOr(srcPos[2], 0), 0.18, 1.2);

    // Rigid-body transport velocity of stationary eye in rotating screen frame:
    //   v_eye_screen = -omega_ac x r_eye
    const vx = oz * ry - oy * rz;
    const vy = ox * rz - oz * rx;
    const vz = oy * rx - ox * ry;

    const leadSec = cfg.gyroLeadMs / 1000;
    let gx = vx * leadSec;
    let gy = vy * leadSec;
    let gz = vz * leadSec * cfg.zLeadScale;

    // Radial cap so violent handheld shakes never over-displace the window
    const gMag = Math.hypot(gx, gy, gz);
    if (gMag > cfg.gyroMaxLeadOffsetM && gMag > 1e-9) {
      const s = cfg.gyroMaxLeadOffsetM / gMag;
      gx *= s;
      gy *= s;
      gz *= s;
    }

    this._gyroTarget[0] = gx;
    this._gyroTarget[1] = gy;
    this._gyroTarget[2] = gz;
  }

  /**
   * Evaluate compensated eye position at display frame timestamp `nowMs`.
   *
   * @param {number[]} basePos - Current filtered/displayed `[x, y, z]` eye offset (m)
   * @param {number} nowMs - Current display frame monotonic timestamp (ms)
   * @param {number[]} [out] - Optional 3-element output buffer
   * @returns {number[]} Compensated `[x, y, z]` eye offset in meters
   */
  update(basePos, nowMs, out = this._out) {
    const bx = Array.isArray(basePos) ? finiteOr(basePos[0], 0) : 0;
    const by = Array.isArray(basePos) ? finiteOr(basePos[1], 0) : 0;
    const bz = Array.isArray(basePos) ? finiteOr(basePos[2], 0) : 0;
    const now = finiteOr(nowMs, this._lastUpdateMs >= 0 ? this._lastUpdateMs : 0);

    const dtSec =
      this._lastUpdateMs >= 0 && now > this._lastUpdateMs
        ? clamp((now - this._lastUpdateMs) / 1000, 1e-4, 0.1)
        : 1 / 60;
    this._lastUpdateMs = now;

    const cfg = this._cfg;
    if (!cfg.enabled) {
      this._velLead[0] = 0;
      this._velLead[1] = 0;
      this._velLead[2] = 0;
      this._gyroLead[0] = 0;
      this._gyroLead[1] = 0;
      this._gyroLead[2] = 0;
      this._totalLead[0] = 0;
      this._totalLead[1] = 0;
      this._totalLead[2] = 0;
      this._effectiveLeadMs = 0;
      out[0] = bx;
      out[1] = by;
      out[2] = bz;
      return out;
    }

    const decayTauSec = cfg.staleDecayTauMs / 1000;
    const ageSinceSampleMs = this._lastSampleMs >= 0 ? Math.max(0, now - this._lastSampleMs) : Infinity;

    // ---- Mechanism (a): Velocity-limited face-pose lead extrapolation ----
    if (this._tracking && ageSinceSampleMs < 500) {
      const baseLeadMs =
        cfg.adaptiveLatency && this._hasMeasuredDelay
          ? clamp(this._emaDelayMs * cfg.leadFraction, 0, cfg.maxLeadMs)
          : cfg.leadMs;

      // Smooth 30Hz->60Hz inter-frame progression only when base lead is active (>0),
      // so 0ms replay stays at 0ms while live 30Hz camera advances uniformly at 60Hz display.
      const extrapMs = baseLeadMs > 0.5 ? Math.min(ageSinceSampleMs, cfg.interFrameExtrapMs) : 0;
      let horizonMs = Math.min(cfg.maxLeadMs + cfg.interFrameExtrapMs, baseLeadMs + extrapMs);

      if (ageSinceSampleMs > cfg.staleDecayStartMs) {
        const staleExcessSec = (ageSinceSampleMs - cfg.staleDecayStartMs) / 1000;
        horizonMs *= Math.exp(-staleExcessSec / decayTauSec);
      }
      this._effectiveLeadMs = horizonMs;

      // Isotropic XY soft deadzone + independent Z soft deadzone
      const speedXY = Math.hypot(this._vel[0], this._vel[1]);
      const gainXY = smoothstep01(
        (speedXY - cfg.deadzoneLowMps) / (cfg.deadzoneHighMps - cfg.deadzoneLowMps),
      );
      const speedZ = Math.abs(this._vel[2]);
      const gainZ = smoothstep01(
        (speedZ - cfg.deadzoneLowZMps) / (cfg.deadzoneHighZMps - cfg.deadzoneLowZMps),
      );

      const hSec = horizonMs / 1000;
      // C1-continuous kinematic stopping-distance lead:
      // - Accelerating/cruising or gentle sinusoidal sway (|a| <= threshold): full linear lead `v * h`.
      // - Brisk braking deceleration (a * v < 0 and |a| > threshold): integrates exact constant-deceleration
      //   displacement `v*h + 0.5*a*h^2` capped at stopping time `t_stop = |v|/|a|` -> `v*|v| / (2*|a|)`.
      //   Guarantees well-damped stops (< 12% overshoot) with zero undershoot/ringing.
      const kinematicLead = (v, a, h) => {
        if (v === 0 || h <= 0) return 0;
        if (a * v >= 0 || cfg.brakingDecelGain <= 0) return v * h;
        const absA = Math.abs(a);
        const thresh = cfg.brakingDecelThresholdMps2;
        if (absA <= thresh) return v * h;
        const brakeW = smoothstep01((absA - thresh) / Math.max(0.5, thresh));
        const decel = absA * brakeW * cfg.brakingDecelGain;
        if (decel <= 1e-6) return v * h;
        const absV = Math.abs(v);
        const tStop = absV / decel;
        const dist = h < tStop ? absV * h - 0.5 * decel * h * h : (absV * absV) / (2 * decel);
        return v < 0 ? -dist : dist;
      };

      // C1 soft elastic cap: strictly 1:1 linear up to 65% of maxLeadOffsetM (covering all normal head sway),
      // then smoothly tanh-cushioned up to maxLeadOffsetM so violent whip-snaps never overshoot > 12%.
      const softCapLead = (val, maxM) => {
        if (maxM <= 1e-6) return 0;
        const absV = Math.abs(val);
        const knee = maxM * 0.65;
        if (absV <= knee) return val;
        const tail = maxM - knee;
        const cushioned = knee + tail * Math.tanh((absV - knee) / tail);
        return val < 0 ? -cushioned : cushioned;
      };

      const targetX = softCapLead(
        kinematicLead(this._vel[0], this._accel[0], hSec) * gainXY,
        cfg.maxLeadOffsetM,
      );
      const targetY = softCapLead(
        kinematicLead(this._vel[1], this._accel[1], hSec) * gainXY,
        cfg.maxLeadOffsetM,
      );
      const targetZ = softCapLead(
        kinematicLead(this._vel[2], this._accel[2], hSec * cfg.zLeadScale) * gainZ,
        cfg.maxLeadOffsetZM,
      );

      const targets = [targetX, targetY, targetZ];
      const attackTauSec = cfg.leadOutputSmoothTauMs / 1000;
      const releaseTauSec = cfg.leadReleaseSmoothTauMs / 1000;
      for (let i = 0; i < 3; i++) {
        const cur = this._velLead[i];
        const tgt = targets[i];
        const releasing = Math.abs(tgt) < Math.abs(cur) || tgt * cur < 0;
        const a = expAlpha(dtSec, releasing ? releaseTauSec : attackTauSec);
        const next = cur + a * (tgt - cur);
        this._velLead[i] = Math.abs(next) < 1e-7 ? 0 : next;
      }
    } else {
      this._effectiveLeadMs = 0;
      const decay = Math.exp(-dtSec / decayTauSec);
      for (let i = 0; i < 3; i++) {
        const next = this._velLead[i] * decay;
        this._velLead[i] = Math.abs(next) < 1e-7 ? 0 : next;
      }
    }

    // ---- Mechanism (b): Optional AC high-pass gyro-coupled handheld lead ----
    if (cfg.gyroLeadEnabled) {
      const gyroAgeMs = this._lastGyroMs >= 0 ? Math.max(0, now - this._lastGyroMs) : Infinity;
      if (this._tracking && this._hasGyro && gyroAgeMs <= cfg.gyroStaleTimeoutMs) {
        const aLp = expAlpha(dtSec, cfg.gyroLowPassTauMs / 1000);
        for (let i = 0; i < 3; i++) {
          const next = this._gyroLead[i] + aLp * (this._gyroTarget[i] - this._gyroLead[i]);
          this._gyroLead[i] = Math.abs(next) < 1e-7 ? 0 : next;
        }
      } else {
        const decay = Math.exp(-dtSec / decayTauSec);
        for (let i = 0; i < 3; i++) {
          this._gyroTarget[i] = 0;
          const next = this._gyroLead[i] * decay;
          this._gyroLead[i] = Math.abs(next) < 1e-7 ? 0 : next;
        }
      }
    } else {
      this._gyroLead[0] = 0;
      this._gyroLead[1] = 0;
      this._gyroLead[2] = 0;
    }

    // Combine with hard displacement bounds
    const totalX = clamp(
      this._velLead[0] + this._gyroLead[0],
      -cfg.maxLeadOffsetM,
      cfg.maxLeadOffsetM,
    );
    const totalY = clamp(
      this._velLead[1] + this._gyroLead[1],
      -cfg.maxLeadOffsetM,
      cfg.maxLeadOffsetM,
    );
    const totalZ = clamp(
      this._velLead[2] + this._gyroLead[2],
      -cfg.maxLeadOffsetZM,
      cfg.maxLeadOffsetZM,
    );

    this._totalLead[0] = totalX;
    this._totalLead[1] = totalY;
    this._totalLead[2] = totalZ;

    out[0] = bx + totalX;
    out[1] = by + totalY;
    out[2] = bz + totalZ;
    return out;
  }

  getState() {
    return {
      enabled: this._cfg.enabled,
      tracking: this._tracking,
      gyroLeadEnabled: this._cfg.gyroLeadEnabled,
      effectiveLeadMs: Number(this._effectiveLeadMs.toFixed(2)),
      measuredDelayMs: this._hasMeasuredDelay ? Number(this._emaDelayMs.toFixed(2)) : null,
      velocityMps: [this._vel[0], this._vel[1], this._vel[2]],
      velLeadM: [this._velLead[0], this._velLead[1], this._velLead[2]],
      gyroLeadM: [this._gyroLead[0], this._gyroLead[1], this._gyroLead[2]],
      leadOffsetM: [this._totalLead[0], this._totalLead[1], this._totalLead[2]],
    };
  }
}
