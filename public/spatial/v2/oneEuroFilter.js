/**
 * One Euro Filter, Face-Loss Smooth Transition, World Recenter Stepper & Latency Ring
 * (`public/spatial/v2/oneEuroFilter.js`).
 */

import { clamp, smoothstep01 } from './poseMath.js';

function computeAlpha(dtSec, cutoffHz) {
  const tau = 1 / (2 * Math.PI * Math.max(1e-3, cutoffHz));
  return 1 / (1 + tau / Math.max(1e-4, dtSec));
}

export class OneEuroFilter1D {
  constructor({ minCutoff = 1.4, beta = 28.0, dCutoff = 1.0 } = {}) {
    this.minCutoff = Number(minCutoff) || 1.4;
    this.beta = Number(beta) || 28.0;
    this.dCutoff = Number(dCutoff) || 1.0;
    this.reset();
  }
  reset(initialValue = NaN, tMs = -1) {
    this._initialized = Number.isFinite(initialValue);
    this._x = this._initialized ? Number(initialValue) : 0;
    this._dx = 0;
    this._lastTimeMs = this._initialized && Number.isFinite(tMs) ? Number(tMs) : -1;
  }
  filter(value, tMs) {
    const v = Number(value) || 0;
    if (!this._initialized) { this.reset(v, tMs); return v; }
    const hasDt = Number.isFinite(tMs) && this._lastTimeMs >= 0 && tMs > this._lastTimeMs;
    const dtSec = hasDt ? clamp((tMs - this._lastTimeMs) / 1000, 1e-4, 0.5) : 1 / 60;
    if (Number.isFinite(tMs)) this._lastTimeMs = Number(tMs);
    const rawDx = (v - this._x) / dtSec;
    const aD = computeAlpha(dtSec, this.dCutoff);
    this._dx = aD * rawDx + (1 - aD) * this._dx;
    const aX = computeAlpha(dtSec, this.minCutoff + this.beta * Math.abs(this._dx));
    this._x = aX * v + (1 - aX) * this._x;
    return this._x;
  }
}

export class OneEuroFilter3D {
  constructor(opts = {}) {
    this._fx = new OneEuroFilter1D(opts);
    this._fy = new OneEuroFilter1D(opts);
    this._fz = new OneEuroFilter1D({
      minCutoff: opts.minCutoffZ ?? opts.minCutoff,
      beta: opts.betaZ ?? opts.beta,
      dCutoff: opts.dCutoffZ ?? opts.dCutoff,
    });
    this._out = [0, 0, 0];
  }
  reset(vec3 = null, tMs = -1) {
    if (Array.isArray(vec3) && vec3.length >= 3) {
      this._fx.reset(vec3[0], tMs); this._fy.reset(vec3[1], tMs); this._fz.reset(vec3[2], tMs);
    } else {
      this._fx.reset(); this._fy.reset(); this._fz.reset();
    }
  }
  filter(vec3, tMs, out = this._out) {
    out[0] = this._fx.filter(vec3[0], tMs);
    out[1] = this._fy.filter(vec3[1], tMs);
    out[2] = this._fz.filter(vec3[2], tMs);
    return out;
  }
}

export class FaceLossTransitionController {
  constructor({
    minCutoff = 1.4, beta = 28.0, dCutoff = 1.0,
    minCutoffZ = undefined, betaZ = undefined, dCutoffZ = undefined,
    oneEuro = true,
    holdBeforeDecayMs = 0, decayDurationMs = 300, recoveryDurationMs = 200, staleTimeoutMs = 200
  } = {}) {
    this._filter = new OneEuroFilter3D({ minCutoff, beta, dCutoff, minCutoffZ, betaZ, dCutoffZ });
    this._useFilter = oneEuro !== false;
    this._holdMs = Math.max(0, Number(holdBeforeDecayMs) || 0);
    this._decayMs = Math.max(1, Number(decayDurationMs) || 300);
    this._recoveryMs = Math.max(1, Number(recoveryDurationMs) || 200);
    this._staleMs = Math.max(10, Number(staleTimeoutMs) || 200);
    this._lastFiltered = [0, 0, 0];
    this._displayed = [0, 0, 0];
    this._lossAnchor = [0, 0, 0];
    this._recoveryDelta = [0, 0, 0];
    this.reset();
  }
  setFilterEnabled(enabled) { this._useFilter = Boolean(enabled); }
  setFilterParams({ minCutoff, beta, dCutoff, minCutoffZ, betaZ, dCutoffZ } = {}) {
    if (Number.isFinite(Number(minCutoff)) && Number(minCutoff) > 0) {
      this._filter._fx.minCutoff = Number(minCutoff);
      this._filter._fy.minCutoff = Number(minCutoff);
      if (minCutoffZ === undefined) this._filter._fz.minCutoff = Number(minCutoff);
    }
    if (Number.isFinite(Number(minCutoffZ)) && Number(minCutoffZ) > 0) {
      this._filter._fz.minCutoff = Number(minCutoffZ);
    }
    if (Number.isFinite(Number(beta)) && Number(beta) >= 0) {
      this._filter._fx.beta = Number(beta);
      this._filter._fy.beta = Number(beta);
      if (betaZ === undefined) this._filter._fz.beta = Number(beta);
    }
    if (Number.isFinite(Number(betaZ)) && Number(betaZ) >= 0) {
      this._filter._fz.beta = Number(betaZ);
    }
    if (Number.isFinite(Number(dCutoff)) && Number(dCutoff) > 0) {
      this._filter._fx.dCutoff = Number(dCutoff);
      this._filter._fy.dCutoff = Number(dCutoff);
      if (dCutoffZ === undefined) this._filter._fz.dCutoff = Number(dCutoff);
    }
    if (Number.isFinite(Number(dCutoffZ)) && Number(dCutoffZ) > 0) {
      this._filter._fz.dCutoff = Number(dCutoffZ);
    }
  }
  isLost() { return !this._isTracking && this._wasLost; }
  reset() {
    this._filter.reset();
    this._isTracking = false; this._wasLost = false;
    this._lastSampleMs = -1; this._lossStartMs = -1; this._recoveryStartMs = -1;
    this._lastFiltered.fill(0); this._displayed.fill(0);
    this._lossAnchor.fill(0); this._recoveryDelta.fill(0);
  }
  ingestTrackingSample(rawVec3, tMs) {
    const rx = Number(rawVec3[0]) || 0, ry = Number(rawVec3[1]) || 0, rz = Number(rawVec3[2]) || 0;
    if (!this._isTracking) {
      this._filter.reset([rx, ry, rz], tMs);
      this._lastFiltered[0] = rx; this._lastFiltered[1] = ry; this._lastFiltered[2] = rz;
      if (this._wasLost) {
        this._recoveryDelta[0] = this._displayed[0] - rx;
        this._recoveryDelta[1] = this._displayed[1] - ry;
        this._recoveryDelta[2] = this._displayed[2] - rz;
        this._recoveryStartMs = tMs;
        this._wasLost = false;
      }
      this._isTracking = true;
      this._lossStartMs = -1;
    } else if (this._useFilter) {
      this._filter.filter([rx, ry, rz], tMs, this._lastFiltered);
    } else {
      this._lastFiltered[0] = rx; this._lastFiltered[1] = ry; this._lastFiltered[2] = rz;
    }
    this._lastSampleMs = tMs;
  }
  ingestLoss(tMs) {
    if (this._isTracking || (!this._wasLost && this._lossStartMs < 0)) {
      this._isTracking = false; this._wasLost = true; this._lossStartMs = tMs;
      this._lossAnchor[0] = this._displayed[0];
      this._lossAnchor[1] = this._displayed[1];
      this._lossAnchor[2] = this._displayed[2];
      this._recoveryStartMs = -1;
    }
  }
  update(nowMs) {
    if (this._isTracking && this._lastSampleMs >= 0 && nowMs - this._lastSampleMs > this._staleMs) {
      this.ingestLoss(this._lastSampleMs + this._staleMs);
    }
    if (this._isTracking) {
      let x = this._lastFiltered[0], y = this._lastFiltered[1], z = this._lastFiltered[2];
      if (this._recoveryStartMs >= 0) {
        const dt = Math.max(0, nowMs - this._recoveryStartMs);
        if (dt < this._recoveryMs) {
          const w = 1 - smoothstep01(dt / this._recoveryMs);
          x += w * this._recoveryDelta[0]; y += w * this._recoveryDelta[1]; z += w * this._recoveryDelta[2];
        } else {
          this._recoveryStartMs = -1;
        }
      }
      this._displayed[0] = x; this._displayed[1] = y; this._displayed[2] = z;
    } else if (this._lossStartMs >= 0) {
      const lostElapsed = Math.max(0, nowMs - this._lossStartMs);
      if (lostElapsed <= this._holdMs) {
        this._displayed[0] = this._lossAnchor[0];
        this._displayed[1] = this._lossAnchor[1];
        this._displayed[2] = this._lossAnchor[2];
      } else {
        const w = 1 - smoothstep01(clamp((lostElapsed - this._holdMs) / this._decayMs, 0, 1));
        this._displayed[0] = this._lossAnchor[0] * w;
        this._displayed[1] = this._lossAnchor[1] * w;
        this._displayed[2] = this._lossAnchor[2] * w;
      }
    }
    return this._displayed;
  }
}

export function stepWorldRecenterCarry(currentVec3, targetX, targetY, targetZ, maxStepM = 0.0045) {
  const dx = targetX - currentVec3[0], dy = targetY - currentVec3[1], dz = targetZ - currentVec3[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist <= maxStepM) {
    currentVec3[0] = targetX; currentVec3[1] = targetY; currentVec3[2] = targetZ;
    return false;
  }
  const s = maxStepM / dist;
  currentVec3[0] += dx * s; currentVec3[1] += dy * s; currentVec3[2] += dz * s;
  return true;
}

export class PoseLatencyTracker {
  constructor(capacity = 512) { this._ring = new Float32Array(capacity); this.reset(); }
  reset() { this._idx = 0; this._count = 0; this._lastMs = 0; }
  record(latencyMs) {
    const v = Math.max(0, Number(latencyMs) || 0);
    this._lastMs = v;
    this._ring[this._idx] = v;
    this._idx = (this._idx + 1) % this._ring.length;
    if (this._count < this._ring.length) this._count += 1;
  }
  getStats() {
    const n = this._count;
    if (n <= 0) return { sampleCount: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, lastMs: 0 };
    const sorted = Array.from(this._ring.subarray(0, n)).sort((a, b) => a - b);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += sorted[i];
    return {
      sampleCount: n,
      meanMs: Number((sum / n).toFixed(2)),
      p50Ms: Number(sorted[Math.min(n - 1, Math.max(0, Math.ceil(0.5 * n) - 1))].toFixed(2)),
      p95Ms: Number(sorted[Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1))].toFixed(2)),
      maxMs: Number(sorted[n - 1].toFixed(2)),
      lastMs: Number(this._lastMs.toFixed(2))
    };
  }
}
