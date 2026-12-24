/**
 * VR Box & Standalone Headset (Qiyu Gen 1) Calibration + 100% Pure Head-Controlled
 * Vision-Style 3D Spatial Interaction System (`public/spatial/micro6dof/vrBoxUi.js`).
 *
 * Uses strictly 2 on-demand CanvasTextures (VRAM < 4 MB):
 *   1. Main Control Dock (`1024 x 256`, head-anchored ergonomic chin-glance dock)
 *   2. Floating Spatial Drawer (`1024 x 640`, 6 complete 3D gaze panels A–F)
 *
 * Features:
 *   - Head-anchored positioning (follows head translation cleanly, latches horizontal yaw so
 *     panels never fall behind the head on close-up walk-in and never vanish on macro zoom)
 *   - Zero occlusion when idle (auto-hides to 0% alpha; look down > 28° for 0.4s from any
 *     yaw direction to summon immediately in foreground)
 *   - Button hysteresis anti-jitter, single-fire toggle lock, smooth stepper hold-repeat,
 *     long-dwell secondary confirmation on destructive/exit buttons, soft WebAudio chimes
 *   - Qiyu standalone headset guard: hides & disables "Exit VR" to prevent remote-less 2D deadlock
 *   - Full 3D gaze keyboard supporting custom Cloudflare Tunnel domains & `?k=` tokens
 */

import { extractHorizontalYawRad, quatConjugate, quatMultiply, quatNormalize, quatRotateVec3 } from '../v2/poseMath.js';
import { SPATIAL_ENV_CATALOG, getSpatialEnvCatalog } from './visionSpatialEnv.js';

const CALIB_STORAGE_KEY = 'micro6dof_vrbox_calib_v10';
export const PLACEMENT_STORAGE_KEY = 'micro6dof_spatial_placement_v1';
const DOCK_W = 1024;
const DOCK_H = 256;
const DRAWER_W = 1024;
const DRAWER_H = 640;
const RECENTER_W = 256;
const RECENTER_H = 256;
// 1.25x supersampled backing canvases (1280x320 dock / 1280x800 drawer — 61% less memory & instant zero-stutter redraw!)
// Logical 1024x256 & 1024x640 hit coordinates remain identical.
export const UI_CANVAS_SCALE = 1.25;

// Spatial video playback speed presets (Point 7)
export const PLAYBACK_SPEED_PRESETS = Object.freeze([0.5, 0.75, 1.0, 1.25, 1.5, 2.0]);

export function formatPlaybackRateLabel(rate) {
  const r = Number.isFinite(Number(rate)) ? Number(rate) : 1.0;
  const matched = PLAYBACK_SPEED_PRESETS.find((p) => Math.abs(p - r) < 0.015);
  const val = matched ?? r;
  return `${Number.isInteger(val * 10) ? val.toFixed(1) : val.toFixed(2)}×`;
}

export function nextPlaybackRate(curRate) {
  const r = Number.isFinite(Number(curRate)) ? Number(curRate) : 1.0;
  let idx = PLAYBACK_SPEED_PRESETS.findIndex((p) => Math.abs(p - r) < 0.015);
  if (idx < 0) idx = PLAYBACK_SPEED_PRESETS.indexOf(1.0);
  return PLAYBACK_SPEED_PRESETS[(idx + 1) % PLAYBACK_SPEED_PRESETS.length];
}

// Optimal closer VR viewing distance (0.56-0.58m): strictly IN FRONT of the 0.90m default
// spatial window (zero stereo occlusion-vs-vergence eye strain!) while expanding legible angular
// scale (~63 deg Dock / ~75 deg Drawer) for razor-sharp Chinese glyphs on wide 110-deg Qiyu & 90-deg VR Box lenses.
export const DOCK_DIST_M = 0.56;
export const DRAWER_DIST_M = 0.58;
export const RECENTER_DIST_M = 0.72;
export const DOCK_HALF_W = 0.348;
export const DOCK_HALF_H = 0.098;
export const DRAWER_HALF_W = 0.445;
export const DRAWER_HALF_H = 0.278;
export const RECENTER_HALF_W = 0.085;
export const RECENTER_HALF_H = 0.085;
export const RECENTER_DWELL_SEC = 1.3;
export const ANCHOR_POS_DEADBAND_M = 0.22;
export const ANCHOR_POS_EMA_TAU_SEC = 0.28;
export const DOCK_FORWARD_OFFSET_Y = -0.024; // Opened in place (e.g. direct summon or expanded from foot-dot)
// Summoned at current gaze (triple nod, screen tap): dock top edge sits ~5 deg below gaze (centre ~15 deg down),
// so a gaze that just summoned it and rests there does not accidentally land on seek / previous / next clip.
export const DOCK_BELOW_GAZE_OFFSET_Y = -(0.098 + 0.050);
const FRESH_SUMMON_EXTRA_IDLE_MS = 2000;
export const DOCK_WITH_DRAWER_OFFSET_Y = -0.328; // Slides cleanly beneath open drawer with zero overlap
export const DRAWER_OFFSET_Y = 0.068;

export const IDLE_HIDE_MS = 3000;
export const FOLDED_BADGE_PITCH_DEG = -70;
export const FOLDED_BADGE_SUPINE_OFFSET_DEG = 46;
export const FOLDED_BADGE_DIST_M = 0.66;
export const FOLDED_BADGE_SCALE = 0.44;
export const FOLDED_BADGE_DWELL_SEC = 0.65;
export const FOLDED_BADGE_REST_ALPHA = 0.0;
export const FOLDED_BADGE_REVEAL_ALPHA = 0.52;
export const FOLDED_BADGE_HOVER_ALPHA = 0.96;
export const FOLDED_DOT_REVEAL_START_DEG = -54;
export const FOLDED_DOT_REVEAL_FULL_DEG = -64;
// Folded-dock non-interactive toast strip just below gaze so loading / auto-align / error notices are always visible.
export const NOTICE_SCALE = 0.42;
export const NOTICE_PITCH_BELOW_DEG = 13;
export const NOTICE_ALPHA = 0.94;
const HYSTERESIS_PX = 10;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function wrapAngleRad(rad) {
  let r = rad;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

export const DEFAULT_PLACEMENT_POSE = Object.freeze({
  preset: 'upright',
  pitchDeg: 0,
  yawDeg: 0,
  rollDeg: 0,
  offsetX: 0,
  offsetY: 0,
  offsetZ: 0,
});

export const PLACEMENT_PRESETS = Object.freeze([
  Object.freeze({
    id: 'upright',
    label: '默认竖立',
    shortLabel: '竖立 0°',
    pose: Object.freeze({ preset: 'upright', pitchDeg: 0, yawDeg: 0, rollDeg: 0, offsetX: 0, offsetY: 0, offsetZ: 0 }),
  }),
  Object.freeze({
    id: 'tilted',
    label: '桌面斜放 (-35°)',
    shortLabel: '斜放 -35°',
    pose: Object.freeze({ preset: 'tilted', pitchDeg: -35, yawDeg: 0, rollDeg: 0, offsetX: 0, offsetY: -0.24, offsetZ: 0.10 }),
  }),
  Object.freeze({
    id: 'floor',
    label: '贴地横放 (-90°)',
    shortLabel: '贴地横放',
    pose: Object.freeze({ preset: 'floor', pitchDeg: -90, yawDeg: 0, rollDeg: 0, offsetX: 0, offsetY: -0.92, offsetZ: 0.36 }),
  }),
  Object.freeze({
    id: 'ceiling',
    label: '仰卧顶置 (+88°)',
    shortLabel: '仰卧顶置',
    pose: Object.freeze({ preset: 'ceiling', pitchDeg: 88, yawDeg: 0, rollDeg: 0, offsetX: 0, offsetY: 0.78, offsetZ: 0.36 }),
  }),
]);

export const PLACEMENT_OFFSET_LIMITS = Object.freeze({
  minX: -12.0,
  maxX: 12.0,
  minY: -4.0,
  maxY: 4.0,
  minZ: -12.0,
  maxZ: 12.0,
});

export function sanitizePlacementPose(raw, base = DEFAULT_PLACEMENT_POSE, bounds = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const b = base || DEFAULT_PLACEMENT_POSE;
  const lim = bounds && typeof bounds === 'object' ? bounds : PLACEMENT_OFFSET_LIMITS;
  const minX = Number.isFinite(Number(lim.minX)) ? Number(lim.minX) : PLACEMENT_OFFSET_LIMITS.minX;
  const maxX = Number.isFinite(Number(lim.maxX)) ? Number(lim.maxX) : PLACEMENT_OFFSET_LIMITS.maxX;
  const minY = Number.isFinite(Number(lim.minY)) ? Number(lim.minY) : PLACEMENT_OFFSET_LIMITS.minY;
  const maxY = Number.isFinite(Number(lim.maxY)) ? Number(lim.maxY) : PLACEMENT_OFFSET_LIMITS.maxY;
  const minZ = Number.isFinite(Number(lim.minZ)) ? Number(lim.minZ) : PLACEMENT_OFFSET_LIMITS.minZ;
  const maxZ = Number.isFinite(Number(lim.maxZ)) ? Number(lim.maxZ) : PLACEMENT_OFFSET_LIMITS.maxZ;
  const preset = typeof src.preset === 'string' && src.preset.trim() ? src.preset.trim() : (b.preset || 'upright');
  return {
    preset,
    pitchDeg: Math.round(clampNum(src.pitchDeg, -95, 95, b.pitchDeg ?? 0)),
    yawDeg: Math.round(clampNum(src.yawDeg, -180, 180, b.yawDeg ?? 0)),
    rollDeg: Math.round(clampNum(src.rollDeg, -180, 180, b.rollDeg ?? 0)),
    offsetX: +clampNum(src.offsetX, minX, maxX, b.offsetX ?? 0).toFixed(2),
    offsetY: +clampNum(src.offsetY, minY, maxY, b.offsetY ?? 0).toFixed(2),
    offsetZ: +clampNum(src.offsetZ, minZ, maxZ, b.offsetZ ?? 0).toFixed(2),
  };
}

function wrapDeg180(deg) {
  let d = deg;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

function eulerYawPitchToQuat(out, yawRad, pitchRad) {
  const hy = 0.5 * yawRad;
  const hp = 0.5 * pitchRad;
  const sy = Math.sin(hy);
  const cy = Math.cos(hy);
  const sp = Math.sin(hp);
  const cp = Math.cos(hp);
  // q = qY(yaw) * qX(pitch) -> horizon-level panel facing perpendicularly toward viewer gaze
  out[0] = cy * sp;
  out[1] = sy * cp;
  out[2] = -sy * sp;
  out[3] = cy * cp;
  return out;
}

/**
 * Deliberate 3-Rapid-Nod Head Gesture Detector with Multi-Axis False-Trigger Rejection.
 *
 * Detects 3 consecutive deliberate head nods (down-then-up pitch cycles) within a sliding window,
 * rejecting slow gaze shifts, small walking/breathing jitter, horizontal yaw head-shakes ("no"),
 * lateral head roll tilts, and post-trigger follow-through bounces. On trigger, captures the
 * neutral forward gaze yaw + pitch from the nod peaks so the 3D panel spawns directly in front
 * of the viewer's current viewing direction.
 */
export class NodSummonDetector {
  constructor(options = {}) {
    this.requiredNods = Math.max(2, Math.round(Number(options.requiredNods ?? 3)));
    this.minAmpDeg = Number.isFinite(options.minAmpDeg) ? Number(options.minAmpDeg) : 7.0;
    this.maxAmpDeg = Number.isFinite(options.maxAmpDeg) ? Number(options.maxAmpDeg) : 58.0;
    this.minStrokeMs = Number.isFinite(options.minStrokeMs) ? Number(options.minStrokeMs) : 35;
    this.maxStrokeMs = Number.isFinite(options.maxStrokeMs) ? Number(options.maxStrokeMs) : 620;
    this.maxInterNodMs = Number.isFinite(options.maxInterNodMs) ? Number(options.maxInterNodMs) : 850;
    this.maxTotalWindowMs = Number.isFinite(options.maxTotalWindowMs) ? Number(options.maxTotalWindowMs) : 2400;
    this.cooldownMs = Number.isFinite(options.cooldownMs) ? Number(options.cooldownMs) : 1300;

    this._sFwd = new Float32Array(3);
    this._vFwd = new Float32Array([0, 0, -1]);
    this._prevQuat = new Float32Array([0, 0, 0, 1]);
    this._qPrevConj = new Float32Array([0, 0, 0, 1]);
    this._qRel = new Float32Array([0, 0, 0, 1]);
    this._qCurr = new Float32Array([0, 0, 0, 1]);
    this.reset();
  }

  reset() {
    this._phase = 'idle'; // 'idle' | 'going_down' | 'going_up'
    this._hasInit = false;
    this._relPitch = 0;
    this._relYaw = 0;
    this._relRoll = 0;
    this._smoothPitch = 0;
    this._lastMs = -1;
    this._peakPitch = 0;
    this._peakWorldPitchDeg = 0;
    this._peakYawRad = 0;
    this._startPeakPitch = 0;
    this._startPeakWorldPitchDeg = 0;
    this._startPeakYawRad = 0;
    this._startYaw = 0;
    this._startRoll = 0;
    this._strokeStartMs = -1;
    this._valleyPitch = 0;
    this._valleyMs = -1;
    this._downAmp = 0;
    this._upStartMs = -1;
    this._recPeakPitch = 0;
    this._recPeakWorldPitchDeg = 0;
    this._recPeakYawRad = 0;
    this._recPeakMs = -1;
    this._maxYawDev = 0;
    this._maxRollDev = 0;
    this._nods = []; // [{ tMs, peakPitchDeg, yawRad }]
    this._cooldownUntilMs = -1;
    this.lastNodCount = 0;
  }

  /**
   * Feeds a head orientation sample `(nowMs, headQuat)` (or optional precomputed `headForward`).
   * Uses gimbal-lock-free SO(3) head-local quaternion increments so 5-nod summon works identically
   * whether upright (0°), looking down at a flat-on-floor window (-85°), or lying flat (+85°).
   * Returns `{ triggered, nodCount, anchorYawRad, anchorPitchRad, rejectedReason }`.
   */
  update(nowMs, headQuat, headForward = null) {
    if (!Number.isFinite(nowMs) || !headQuat || headQuat.length < 4) {
      return { triggered: false, nodCount: this._nods.length, anchorYawRad: 0, anchorPitchRad: 0, rejectedReason: null };
    }

    this._qCurr[0] = Number(headQuat[0]) || 0;
    this._qCurr[1] = Number(headQuat[1]) || 0;
    this._qCurr[2] = Number(headQuat[2]) || 0;
    this._qCurr[3] = Number.isFinite(Number(headQuat[3])) ? Number(headQuat[3]) : 1;
    quatNormalize(this._qCurr, this._qCurr);

    const fwd = headForward && headForward.length >= 3
      ? headForward
      : quatRotateVec3(this._sFwd, this._qCurr, this._vFwd);

    const rawWorldPitchDeg = Math.asin(Math.max(-1, Math.min(1, fwd[1]))) * RAD2DEG;
    const yawRad = extractHorizontalYawRad(this._qCurr);

    if (!this._hasInit) {
      this._hasInit = true;
      this._prevQuat[0] = this._qCurr[0];
      this._prevQuat[1] = this._qCurr[1];
      this._prevQuat[2] = this._qCurr[2];
      this._prevQuat[3] = this._qCurr[3];
      this._relPitch = 0;
      this._relYaw = 0;
      this._relRoll = 0;
      this._smoothPitch = 0;
      this._peakPitch = 0;
      this._peakWorldPitchDeg = rawWorldPitchDeg;
      this._peakYawRad = yawRad;
      this._lastMs = nowMs;
      return { triggered: false, nodCount: 0, anchorYawRad: yawRad, anchorPitchRad: rawWorldPitchDeg * DEG2RAD, rejectedReason: null };
    }

    const dtMs = Math.max(0, nowMs - this._lastMs);
    this._lastMs = nowMs;
    if (dtMs > 500) {
      // Large gap / tab pause -> reset cleanly
      this._phase = 'idle';
      this._prevQuat[0] = this._qCurr[0];
      this._prevQuat[1] = this._qCurr[1];
      this._prevQuat[2] = this._qCurr[2];
      this._prevQuat[3] = this._qCurr[3];
      this._relPitch = 0;
      this._relYaw = 0;
      this._relRoll = 0;
      this._smoothPitch = 0;
      this._peakPitch = 0;
      this._peakWorldPitchDeg = rawWorldPitchDeg;
      this._peakYawRad = yawRad;
      this._nods.length = 0;
      this.lastNodCount = 0;
      return { triggered: false, nodCount: 0, anchorYawRad: yawRad, anchorPitchRad: rawWorldPitchDeg * DEG2RAD, rejectedReason: null };
    }

    // Gimbal-lock-free head-local rotation increment qRel = conj(qPrev) * qCurr
    quatConjugate(this._qPrevConj, this._prevQuat);
    quatMultiply(this._qRel, this._qPrevConj, this._qCurr);
    if (this._qRel[3] < 0) {
      this._qRel[0] = -this._qRel[0];
      this._qRel[1] = -this._qRel[1];
      this._qRel[2] = -this._qRel[2];
      this._qRel[3] = -this._qRel[3];
    }
    const sinHalf = Math.hypot(this._qRel[0], this._qRel[1], this._qRel[2]);
    const halfAng = Math.atan2(sinHalf, this._qRel[3]);
    const angScale = sinHalf > 1e-6 ? ((2.0 * halfAng * RAD2DEG) / sinHalf) : (2.0 * RAD2DEG);
    const dPitchDeg = this._qRel[0] * angScale;
    const dYawDeg = this._qRel[1] * angScale;
    const dRollDeg = this._qRel[2] * angScale;

    this._prevQuat[0] = this._qCurr[0];
    this._prevQuat[1] = this._qCurr[1];
    this._prevQuat[2] = this._qCurr[2];
    this._prevQuat[3] = this._qCurr[3];

    this._relPitch += dPitchDeg;
    this._relYaw += dYawDeg;
    this._relRoll += dRollDeg;

    // Light 14ms EMA kills single-frame MEMS noise while preserving brisk 5-6 Hz nods without amplitude attenuation
    const alpha = dtMs > 0 ? (1.0 - Math.exp(-dtMs / 14.0)) : 1.0;
    this._smoothPitch += alpha * (this._relPitch - this._smoothPitch);
    const pitch = this._smoothPitch;

    // Expire stale nod history
    if (this._nods.length > 0) {
      const lastT = this._nods[this._nods.length - 1].tMs;
      if (nowMs - lastT > this.maxInterNodMs) {
        this._nods.length = 0;
      } else {
        while (this._nods.length > 0 && nowMs - this._nods[0].tMs > this.maxTotalWindowMs) {
          this._nods.shift();
        }
      }
    }

    // Cooldown lock after successful summon
    if (this._cooldownUntilMs > 0 && nowMs < this._cooldownUntilMs) {
      this._phase = 'idle';
      this._peakPitch = pitch;
      this._peakWorldPitchDeg = rawWorldPitchDeg;
      this._peakYawRad = yawRad;
      this.lastNodCount = 0;
      return { triggered: false, nodCount: 0, anchorYawRad: yawRad, anchorPitchRad: rawWorldPitchDeg * DEG2RAD, rejectedReason: 'cooldown' };
    }

    let rejectedReason = null;
    const startDropThresh = 3.0;
    const turnThresh = 2.4;

    if (this._phase === 'idle') {
      if (pitch > this._peakPitch) {
        this._peakPitch = pitch;
        this._peakWorldPitchDeg = rawWorldPitchDeg;
        this._peakYawRad = yawRad;
      } else {
        // Gently track resting posture when idle so slow drift doesn't accumulate fake drop
        const idleDecay = 1.0 - Math.exp(-dtMs / 520.0);
        this._peakPitch += idleDecay * (pitch - this._peakPitch);
        this._peakWorldPitchDeg += idleDecay * (rawWorldPitchDeg - this._peakWorldPitchDeg);
      }
      if (this._peakPitch - pitch >= startDropThresh) {
        this._phase = 'going_down';
        this._strokeStartMs = nowMs;
        this._startPeakPitch = this._peakPitch;
        this._startPeakWorldPitchDeg = this._peakWorldPitchDeg;
        this._startPeakYawRad = this._peakYawRad;
        this._startYaw = this._relYaw;
        this._startRoll = this._relRoll;
        this._valleyPitch = pitch;
        this._valleyMs = nowMs;
        this._maxYawDev = 0;
        this._maxRollDev = 0;
      }
    } else if (this._phase === 'going_down') {
      this._maxYawDev = Math.max(this._maxYawDev, Math.abs(this._relYaw - this._startYaw));
      this._maxRollDev = Math.max(this._maxRollDev, Math.abs(this._relRoll - this._startRoll));
      if (pitch < this._valleyPitch) {
        this._valleyPitch = pitch;
        this._valleyMs = nowMs;
      }
      const elapsed = nowMs - this._strokeStartMs;
      if (elapsed > this.maxStrokeMs + 80) {
        rejectedReason = 'too_slow';
        this._phase = 'idle';
        this._peakPitch = pitch;
        this._peakWorldPitchDeg = rawWorldPitchDeg;
        this._peakYawRad = yawRad;
      } else if (pitch - this._valleyPitch >= turnThresh) {
        const downAmp = this._startPeakPitch - this._valleyPitch;
        const downDur = this._valleyMs - this._strokeStartMs;
        if (downAmp >= this.minAmpDeg && downAmp <= this.maxAmpDeg && downDur >= this.minStrokeMs && downDur <= this.maxStrokeMs) {
          this._phase = 'going_up';
          this._downAmp = downAmp;
          this._upStartMs = this._valleyMs;
          this._recPeakPitch = pitch;
          this._recPeakWorldPitchDeg = rawWorldPitchDeg;
          this._recPeakYawRad = yawRad;
          this._recPeakMs = nowMs;
        } else {
          rejectedReason = downAmp < this.minAmpDeg ? 'too_small' : 'stroke_out_of_range';
          this._phase = 'idle';
          this._peakPitch = pitch;
          this._peakWorldPitchDeg = rawWorldPitchDeg;
          this._peakYawRad = yawRad;
        }
      }
    } else if (this._phase === 'going_up') {
      this._maxYawDev = Math.max(this._maxYawDev, Math.abs(this._relYaw - this._startYaw));
      this._maxRollDev = Math.max(this._maxRollDev, Math.abs(this._relRoll - this._startRoll));
      if (pitch > this._recPeakPitch) {
        this._recPeakPitch = pitch;
        this._recPeakWorldPitchDeg = rawWorldPitchDeg;
        this._recPeakYawRad = yawRad;
        this._recPeakMs = nowMs;
      }
      const upAmp = this._recPeakPitch - this._valleyPitch;
      const upDur = nowMs - this._upStartMs;
      const turnedDownAgain = (this._recPeakPitch - pitch) >= 2.0;
      const reachedNeutral = upAmp >= Math.max(5.5, this._downAmp * 0.78) && upDur >= this.minStrokeMs;
      const heldAtPeak = upAmp >= Math.max(5.5, this._downAmp * 0.58) && (nowMs - this._recPeakMs) >= 48 && upDur >= this.minStrokeMs;

      if (upDur > this.maxStrokeMs + 80) {
        rejectedReason = 'up_too_slow';
        this._phase = 'idle';
        this._peakPitch = pitch;
        this._peakWorldPitchDeg = rawWorldPitchDeg;
        this._peakYawRad = yawRad;
      } else if (reachedNeutral || (turnedDownAgain && upAmp >= Math.max(5.5, this._downAmp * 0.55) && upDur >= this.minStrokeMs) || heldAtPeak) {
        // Multi-axis false-trigger gate: reject yaw head-shakes ("no") & roll tilts
        const yawLimit = Math.max(14.0, this._downAmp * 0.85);
        const rollLimit = Math.max(16.0, this._downAmp * 0.90);
        if (this._maxYawDev > yawLimit) {
          rejectedReason = 'yaw_shake';
          this._nods.length = 0;
        } else if (this._maxRollDev > rollLimit) {
          rejectedReason = 'roll_tilt';
          this._nods.length = 0;
        } else {
          // Valid deliberate nod registered! Use neutral peak orientation (wrap-safe yaw & true world pitch)
          const peakEstimateDeg = 0.5 * (this._startPeakWorldPitchDeg + this._recPeakWorldPitchDeg);
          const avgSinY = Math.sin(this._startPeakYawRad) + Math.sin(this._recPeakYawRad);
          const avgCosY = Math.cos(this._startPeakYawRad) + Math.cos(this._recPeakYawRad);
          const peakYawRad = (avgSinY * avgSinY + avgCosY * avgCosY) > 1e-6 ? Math.atan2(avgSinY, avgCosY) : yawRad;
          this._nods.push({
            tMs: nowMs,
            peakPitchDeg: peakEstimateDeg,
            yawRad: peakYawRad,
          });
          while (this._nods.length > 0 && nowMs - this._nods[0].tMs > this.maxTotalWindowMs) {
            this._nods.shift();
          }
          if (this._nods.length >= this.requiredNods) {
            // Compute circular-mean yaw & average forward neutral pitch from the nod peaks
            let sumSin = 0;
            let sumCos = 0;
            let sumPitch = 0;
            for (let i = 0; i < this._nods.length; i++) {
              sumSin += Math.sin(this._nods[i].yawRad);
              sumCos += Math.cos(this._nods[i].yawRad);
              sumPitch += this._nods[i].peakPitchDeg;
            }
            const anchorYawRad = Math.atan2(sumSin, sumCos);
            const avgPeakPitchDeg = clampNum(sumPitch / this._nods.length, -82, 82, 0);
            this._nods.length = 0;
            this._phase = 'idle';
            this._peakPitch = pitch;
            this._peakWorldPitchDeg = rawWorldPitchDeg;
            this._peakYawRad = yawRad;
            this._cooldownUntilMs = nowMs + this.cooldownMs;
            this.lastNodCount = this.requiredNods;
            return {
              triggered: true,
              nodCount: this.requiredNods,
              anchorYawRad,
              anchorPitchRad: avgPeakPitchDeg * DEG2RAD,
              rejectedReason: null,
            };
          }
        }
        this._phase = 'idle';
        this._peakPitch = Math.max(pitch, this._recPeakPitch);
        this._peakWorldPitchDeg = rawWorldPitchDeg;
        this._peakYawRad = yawRad;
      }
    }

    this.lastNodCount = this._nods.length;
    return {
      triggered: false,
      nodCount: this._nods.length,
      anchorYawRad: yawRad,
      anchorPitchRad: rawWorldPitchDeg * DEG2RAD,
      rejectedReason,
    };
  }
}

export const VR_OPTICAL_PRESETS = Object.freeze([
  Object.freeze({
    id: 'qiyu_4k_110',
    label: '奇遇一代 4K 110°',
    shortLabel: '奇遇4K 110°',
    calib: Object.freeze({
      ipdMm: 63,
      lensDistancePx: 0,
      lockHalfScreen: true,
      fovDeg: 110,
      k1: 0.14,
      k2: 0.04,
      chroma: 1.0,
      windowDistM: 1.40,
      windowScale: 1.00,
    }),
  }),
  Object.freeze({
    id: 'vrbox_92',
    label: 'VR盒子近距最佳 92°',
    shortLabel: 'VR近距最佳',
    calib: Object.freeze({
      ipdMm: 63,
      lensDistancePx: 0,
      lockHalfScreen: false,
      fovDeg: 92,
      k1: 0.0,
      k2: 0.0,
      chroma: 1.0,
      windowDistM: 1.40,
      windowScale: 1.00,
    }),
  }),
  Object.freeze({
    id: 'large_phone_box',
    label: '大屏手机盒子 94°',
    shortLabel: '大屏手机盒',
    calib: Object.freeze({
      ipdMm: 64,
      lensDistancePx: 0,
      lockHalfScreen: false,
      fovDeg: 94,
      k1: 0.06,
      k2: 0.02,
      chroma: 1.0,
      windowDistM: 1.40,
      windowScale: 1.00,
    }),
  }),
  Object.freeze({
    id: 'pancake_clear',
    label: '超薄 Pancake 眼镜 88°',
    shortLabel: 'Pancake 88°',
    calib: Object.freeze({
      ipdMm: 63,
      lensDistancePx: 0,
      lockHalfScreen: false,
      fovDeg: 88,
      k1: 0.0,
      k2: 0.0,
      chroma: 0.0, // folded (mirror) optics have almost no lateral colour
      windowDistM: 1.45,
      windowScale: 1.00,
    }),
  }),
]);

export const DEFAULT_VR_CALIB = Object.freeze({
  ipdMm: 63,
  lensDistancePx: 0,
  lockHalfScreen: false,
  fovDeg: 92,
  k1: 0,
  k2: 0,
  chroma: 1.0, // lens colour-fringe correction, 1 = single plastic lens
  windowDistM: 1.40,
  windowScale: 1.00,
  stereoScale: 1.0,
  depthRelief: 1.00,
  parallaxGain: 1.00,
  depthGain: 1.00,
  gazeDwellSec: 1.2,
  boxFrame: false,
});

const ENV_SWATCHES = Object.freeze({
  cozy_pink_bedroom: ['#f9a8d4', '#fce7f3', '#9d6b7c'],
  seaside_villa_suite: ['#38bdf8', '#fef3c7', '#0284c7'],
  alpine_terrace: ['#38bdf8', '#e0f2fe', '#334155'],
  sky_lounge: ['#0ea5e9', '#93c5fd', '#475569'],
  vision_cinema: ['#4f46e5', '#1e1b4b', '#0f172a'],
  vision_mountain: ['#7c3aed', '#f97316', '#1e1b4b'],
  calib_room: ['#14b8a6', '#334155', '#0f172a'],
  vision_void: ['#1e293b', '#09090b', '#020617'],
});

const DYNAMIC_ENV_SWATCH_PALETTES = Object.freeze([
  ['#f59e0b', '#fef3c7', '#78350f'],
  ['#10b981', '#d1fae5', '#065f46'],
  ['#ec4899', '#fce7f3', '#831843'],
  ['#6366f1', '#e0e7ff', '#312e81'],
  ['#06b6d4', '#cffafe', '#164e63'],
  ['#f97316', '#ffedd5', '#7c2d12'],
]);

function getEnvSwatchColors(env) {
  if (Array.isArray(env?.swatches) && env.swatches.length >= 3) {
    return env.swatches;
  }
  const id = String(env?.id || '');
  if (ENV_SWATCHES[id]) return ENV_SWATCHES[id];
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = ((hash * 31) + id.charCodeAt(i)) >>> 0;
  }
  return DYNAMIC_ENV_SWATCH_PALETTES[hash % DYNAMIC_ENV_SWATCH_PALETTES.length];
}

function clampNum(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

function formatClock(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function truncText(str, maxChars) {
  const s = String(str || '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}

function tailTruncText(str, maxChars) {
  const s = String(str || '');
  if (s.length <= maxChars) return s;
  return `…${s.slice(-(Math.max(1, maxChars - 1)))}`;
}

export function sanitizeVrCalib(raw, base = DEFAULT_VR_CALIB) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const b = base || DEFAULT_VR_CALIB;
  return {
    ipdMm: Math.round(clampNum(src.ipdMm, 55, 72, b.ipdMm)),
    lensDistancePx: Math.round(clampNum(src.lensDistancePx, 0, 700, b.lensDistancePx)),
    lockHalfScreen: src.lockHalfScreen !== undefined ? Boolean(src.lockHalfScreen) : Boolean(b.lockHalfScreen),
    fovDeg: Math.round(clampNum(src.fovDeg, 74, 110, b.fovDeg)),
    k1: +clampNum(src.k1, -0.15, 0.45, b.k1).toFixed(2),
    k2: +clampNum(src.k2, -0.15, 0.25, b.k2).toFixed(2),
    chroma: +clampNum(src.chroma, 0, 2, b.chroma ?? DEFAULT_VR_CALIB.chroma).toFixed(2),
    windowDistM: +clampNum(src.windowDistM, 0.65, 2.50, b.windowDistM).toFixed(2),
    windowScale: +clampNum(src.windowScale, 0.60, 2.00, b.windowScale).toFixed(2),
    stereoScale: +clampNum(src.stereoScale, 0.50, 2.00, b.stereoScale).toFixed(2),
    depthRelief: +clampNum(src.depthRelief, 1.00, 2.60, b.depthRelief ?? DEFAULT_VR_CALIB.depthRelief).toFixed(2),
    parallaxGain: +clampNum(src.parallaxGain, 0.60, 2.50, b.parallaxGain ?? DEFAULT_VR_CALIB.parallaxGain).toFixed(2),
    depthGain: +clampNum(src.depthGain, 0.60, 2.50, b.depthGain ?? DEFAULT_VR_CALIB.depthGain).toFixed(2),
    gazeDwellSec: +clampNum(src.gazeDwellSec, 0.7, 2.0, b.gazeDwellSec ?? DEFAULT_VR_CALIB.gazeDwellSec).toFixed(1),
    boxFrame: src.boxFrame !== undefined ? Boolean(src.boxFrame) : Boolean(b.boxFrame),
  };
}

function roundRectPath(ctx, x, y, w, h, r) {
  const cr = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + cr, y);
  ctx.arcTo(x + w, y, x + w, y + h, cr);
  ctx.arcTo(x + w, y + h, x, y + h, cr);
  ctx.arcTo(x, y + h, x, y, cr);
  ctx.arcTo(x, y, x + w, y, cr);
  ctx.closePath();
}

export class Micro6dofVrBoxUi {
  constructor(options = {}) {
    this.poseController = options.poseController || null;
    this.onAction = options.onAction || null;
    this.onCalibChange = options.onCalibChange || null;
    this.onResetCalib = typeof options.onResetCalib === 'function' ? options.onResetCalib : null;
    this.onServerSave = options.onServerSave || null;
    this.onServerPing = options.onServerPing || null;
    this.onOtaCheck = options.onOtaCheck || null;
    this.isQiyu = Boolean(
      options.isQiyu !== undefined
        ? options.isQiyu
        : (typeof globalThis !== 'undefined' && globalThis.__QIYU_NATIVE__)
    );
    this.hasCapUpdater = Boolean(
      options.hasCapUpdater !== undefined
        ? options.hasCapUpdater
        : (typeof globalThis !== 'undefined' && globalThis.Capacitor?.Plugins?.CapacitorUpdater)
    );

    this.vrHudEl = options.vrHudEl || null;
    this.vrDividerEl = options.vrDividerEl || null;
    this.vrRotateHintEl = options.vrRotateHintEl || null;
    this.calibModalEl = options.calibModalEl || null;
    this.serverModalEl = options.serverModalEl || null;
    this.touchSheetEl = options.touchSheetEl || null;
    this.onTouchPanelChange = typeof options.onTouchPanelChange === 'function' ? options.onTouchPanelChange : null;
    this.onSubModalOpen = typeof options.onSubModalOpen === 'function' ? options.onSubModalOpen : null;
    this.isAnySubModalOpen = typeof options.isAnySubModalOpen === 'function' ? options.isAnySubModalOpen : null;

    this.active = false;
    this.calibOpen = false;
    this.serverOpen = false;
    this.touchPanelOpen = false;
    this.calib = this._loadCalib();

    // Spatial 3D Drawer & Dock interaction state
    this.activePanel = null; // null | 'clips' | 'playback' | 'bullet' | 'envs' | 'calib' | 'server'
    this.serverSubTab = 'presets'; // 'presets' | 'keyboard' | 'diag'
    this.calibSubTab = 'optics'; // 'optics' | 'placement'
    this.clipsPage = 0;
    this.bulletPage = 0;
    this.envsPage = 0;
    this.keyboardText = '';
    this.keyboardUpper = false;
    this._toastText = '';
    this._toastUntilMs = 0;

    // Head-anchored forward-view spatial UI frame (3-nod summon; collapses to leg-view folded badge when unfocused)
    this._dockVisible = false;
    this._dockFolded = false;
    this._foldedAnchorInit = false;
    this._foldedYawRad = 0;
    this._foldedPitchRad = FOLDED_BADGE_PITCH_DEG * DEG2RAD;
    this._anchorInitialized = false;
    this._anchorPos = [0, 0, 0];
    this._anchorYawRad = 0;
    this._anchorPitchRad = 0;
    this._nodDetector = new NodSummonDetector(options.nodDetectorOptions || {});
    this._panelQuatScratch = [0, 0, 0, 1];
    this._panelRightScratch = [1, 0, 0];
    this._panelUpScratch = [0, 1, 0];
    this._panelFwdScratch = [0, 0, -1];
    this._recQuatScratch = [0, 0, 0, 1];
    this._recRightScratch = [1, 0, 0];
    this._recUpScratch = [0, 1, 0];
    this._recFwdScratch = [0, 0, -1];
    this._anchorPosCapturePending = false;

    // Button hit-test, hysteresis, single-fire lock & smooth repeater state
    this._dockHitRects = [];
    this._dockHitMode = null; // null | 'full' | 'folded'
    this._drawerHitRects = [];
    this._recenterHitRects = [{
      key: 'recenter:icon',
      x: 16,
      y: 16,
      w: 224,
      h: 224,
      isCircle: true,
      cx: RECENTER_W * 0.5,
      cy: RECENTER_H * 0.5,
      hitR: 112,
      label: '居中',
      action: 'recenter',
      confirmLong: true,
      dwellSec: RECENTER_DWELL_SEC,
    }];
    this._hoveredTarget = null; // { surface: 'dock'|'drawer'|'recenter', key: string, rect: object, u: number }
    this._dwellSec = 0;
    this._repeatTimerSec = 0;
    this._firedLockedKey = null; // single-fire toggle lock until gaze leaves button
    this._lastSeekFireU = -1;
    this._lastWakeMs = 0;
    this._unfocusedMs = 0;
    this._lastDrawDockSig = '';
    this._lastDrawDrawerSig = '';
    this._lastDrawRecenterSig = '';
    this._hudHideTimer = null;

    // Lazy thumbnail cache for Panel A (选片库)
    this._thumbCache = new Map(); // url -> { img, loaded, failed }
    this._thumbRevision = 0;

    // Optional soft synthesized audio feedback
    this._audioCtx = null;

    // Pre-allocated gaze overlay state mutated in-place (zero per-frame GC)
    this.gazeState = {
      visible: false,
      dockVisible: false,
      dockFolded: false,
      dockForcedVisible: false,
      dockScale: 1.0,
      capsuleAlpha: 0.0,
      dockPos: [0, DOCK_FORWARD_OFFSET_Y, -DOCK_DIST_M],
      dockYawRad: 0,
      dockPitchRad: 0,
      dockQuat: [0, 0, 0, 1],
      dockHalfW: DOCK_HALF_W,
      dockHalfH: DOCK_HALF_H,

      drawerVisible: false,
      drawerAlpha: 0.0,
      drawerPos: [0, DRAWER_OFFSET_Y, -DRAWER_DIST_M],
      drawerYawRad: 0,
      drawerPitchRad: 0,
      drawerQuat: [0, 0, 0, 1],
      drawerHalfW: DRAWER_HALF_W,
      drawerHalfH: DRAWER_HALF_H,
      drawerTextureDirty: false,

      recenterVisible: false,
      recenterAlpha: 0.0,
      recenterPos: [0, 0.20, -RECENTER_DIST_M],
      recenterYawRad: 0,
      recenterPitchRad: 15 * DEG2RAD,
      recenterQuat: [0, 0, 0, 1],
      recenterHalfW: RECENTER_HALF_W,
      recenterHalfH: RECENTER_HALF_H,
      recenterTextureDirty: false,

      reticleVisible: false,
      reticleX: 0.0,
      reticleY: 0.0,
      reticleZ: -DOCK_DIST_M + 0.012,
      reticleYawRad: 0,
      reticleQuat: [0, 0, 0, 1],
      reticleAlpha: 0.0,
      reticleWarn: false,
      dwellProgress: 0.0,
      nodCount: 0,
      textureDirty: false,
    };

    // 3 lightweight Canvas2D surfaces (1280x320 dock, 1280x800 drawer, 256x256 floating recenter icon)
    this.capsuleCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
    if (this.capsuleCanvas) {
      this.capsuleCanvas.width = Math.round(DOCK_W * UI_CANVAS_SCALE);
      this.capsuleCanvas.height = Math.round(DOCK_H * UI_CANVAS_SCALE);
      this.capsuleCtx = this.capsuleCanvas.getContext('2d');
    } else {
      this.capsuleCtx = null;
    }

    this.drawerCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
    if (this.drawerCanvas) {
      this.drawerCanvas.width = Math.round(DRAWER_W * UI_CANVAS_SCALE);
      this.drawerCanvas.height = Math.round(DRAWER_H * UI_CANVAS_SCALE);
      this.drawerCtx = this.drawerCanvas.getContext('2d');
    } else {
      this.drawerCtx = null;
    }

    this.recenterCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
    if (this.recenterCanvas) {
      this.recenterCanvas.width = RECENTER_W;
      this.recenterCanvas.height = RECENTER_H;
      this.recenterCtx = this.recenterCanvas.getContext('2d');
    } else {
      this.recenterCtx = null;
    }

    if (typeof document !== 'undefined') {
      this._bindDom();
    }
  }

  _playFeedbackSound(kind = 'hover') {
    if (typeof window === 'undefined') return;
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return;
      if (!this._audioCtx) {
        this._audioCtx = new AudioCtor();
      }
      const ctx = this._audioCtx;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      if (kind === 'hover') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(520, now);
        gain.gain.setValueAtTime(0.025, now);
        gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.032);
        osc.start(now);
        osc.stop(now + 0.035);
      } else if (kind === 'confirm') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(680, now);
        osc.frequency.exponentialRampToValueAtTime(1020, now + 0.07);
        gain.gain.setValueAtTime(0.055, now);
        gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.085);
        osc.start(now);
        osc.stop(now + 0.09);
      } else if (kind === 'step') {
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(740, now);
        gain.gain.setValueAtTime(0.035, now);
        gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.036);
        osc.start(now);
        osc.stop(now + 0.04);
      } else {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(340, now);
        gain.gain.setValueAtTime(0.045, now);
        gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.09);
        osc.start(now);
        osc.stop(now + 0.095);
      }
    } catch (_) {}
  }

  _loadCalib() {
    const defaultBase = this.isQiyu
      ? { ...DEFAULT_VR_CALIB, ...VR_OPTICAL_PRESETS[0].calib }
      : { ...DEFAULT_VR_CALIB };
    try {
      if (typeof localStorage === 'undefined') return defaultBase;
      const raw = JSON.parse(localStorage.getItem(CALIB_STORAGE_KEY) || 'null');
      return sanitizeVrCalib(raw, defaultBase);
    } catch (_) {
      return defaultBase;
    }
  }

  _saveCalib(meta = null) {
    const serialized = JSON.stringify(this.calib);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(CALIB_STORAGE_KEY, serialized);
      }
    } catch (_) {}
    try {
      globalThis.__QIYU_NATIVE__?.savePref?.(CALIB_STORAGE_KEY, serialized);
    } catch (_) {}
    if (this.onCalibChange) this.onCalibChange(this.calib, meta);
  }

  updateCalib(partial, persist = true, meta = null) {
    this.calib = sanitizeVrCalib({ ...this.calib, ...(partial || {}) }, this.calib);
    if (this._syncInputs) this._syncInputs();
    this._lastDrawDrawerSig = '';
    const nextMeta = {
      ...(meta && typeof meta === 'object' ? meta : {}),
      keys: partial && typeof partial === 'object' ? Object.keys(partial) : [],
      persist: Boolean(persist),
    };
    if (persist) {
      this._saveCalib(nextMeta);
    } else if (this.onCalibChange) {
      this.onCalibChange(this.calib, nextMeta);
    }
    return { ...this.calib };
  }

  applyOpticalPreset(presetId, persist = true) {
    const found = VR_OPTICAL_PRESETS.find((p) => p.id === presetId);
    if (!found) return null;
    this.showToast(`已应用预设: ${found.label}`);
    return this.updateCalib(found.calib, persist);
  }

  getCalib() {
    return { ...this.calib };
  }

  showToast(text, durationMs = 2400) {
    // Outside VR the scene draws no toast: let host render a non-blocking bottom pill in the window view.
    if (!this.active && typeof this.onToast === 'function') {
      try { this.onToast(String(text || ''), durationMs); } catch (_) {}
    }
    this._toastText = String(text || '');
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._toastUntilMs = now + durationMs;
    this._lastDrawDockSig = '';
    this._lastDrawDrawerSig = '';
  }

  openPanel(panelId, { subTab = null } = {}) {
    const valid = ['clips', 'playback', 'bullet', 'envs', 'calib', 'server'];
    if (!panelId || !valid.includes(panelId)) {
      this.activePanel = null;
    } else {
      this.activePanel = panelId;
      if (panelId === 'server' && subTab) {
        this.serverSubTab = subTab;
      }
      if (panelId === 'calib' && subTab) {
        this.calibSubTab = subTab;
      }
      this._dockVisible = true;
      this._dockFolded = false;
      this._dockHitMode = null;
      this._lastWakeMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      this._unfocusedMs = 0;
    }
    // Clear drawer hover state on panel switch, but preserve dock single-fire lock so lingering
    // gaze on a Dock toggle button never oscillates open -> close -> open!
    if (this._hoveredTarget?.surface === 'drawer') {
      this._hoveredTarget = null;
    }
    this._dwellSec = 0;
    this._repeatTimerSec = 0;
    this._drawerHitRects = [];
    this._lastDrawDockSig = '';
    this._lastDrawDrawerSig = '';
    return this.activePanel;
  }

  closePanel() {
    if (this.activePanel !== null) {
      this.activePanel = null;
      if (this._hoveredTarget?.surface === 'drawer') {
        this._hoveredTarget = null;
      }
      this._dwellSec = 0;
      this._repeatTimerSec = 0;
      this._drawerHitRects = [];
      this._lastDrawDockSig = '';
      this._lastDrawDrawerSig = '';
      return true;
    }
    return false;
  }

  hideDock() {
    this.activePanel = null;
    this._dockVisible = false;
    this._dockFolded = Boolean(this.active);
    this._foldedAnchorInit = false;
    this._unfocusedMs = 0;
    this._hoveredTarget = null;
    this._dwellSec = 0;
    this._repeatTimerSec = 0;
    this._dockHitRects = [];
    this._dockHitMode = null;
    this._lastDrawDockSig = '';
    this._lastDrawDrawerSig = '';
    this._lastDrawRecenterSig = '';
  }

  summonDock(headPos = null, headQuat = null, anchorPitchRad = null) {
    this._dockVisible = true;
    this._dockFolded = false;
    this._dockBelowGaze = false;
    this._dockHitMode = null;
    this._lastWakeMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._unfocusedMs = 0;
    if (headPos && headPos.length >= 3) {
      this._anchorPos[0] = headPos[0];
      this._anchorPos[1] = headPos[1];
      this._anchorPos[2] = headPos[2];
      this._anchorPosCapturePending = false;
    } else {
      this._anchorPosCapturePending = true;
    }
    if (headQuat && headQuat.length >= 4) {
      this._anchorYawRad = extractHorizontalYawRad(headQuat);
      if (anchorPitchRad === null) {
        const fwd = quatRotateVec3([0, 0, 0], headQuat, [0, 0, -1]);
        this._anchorPitchRad = Math.max(-82 * DEG2RAD, Math.min(82 * DEG2RAD, Math.asin(Math.max(-1, Math.min(1, fwd[1])))));
      }
    }
    if (Number.isFinite(anchorPitchRad)) {
      this._anchorPitchRad = Math.max(-82 * DEG2RAD, Math.min(82 * DEG2RAD, anchorPitchRad));
    }
    this._anchorInitialized = true;
    this._lastDrawDockSig = '';
    this._lastDrawRecenterSig = '';
  }

  onRecenter() {
    this._anchorPos[0] = 0;
    this._anchorPos[1] = 0;
    this._anchorPos[2] = 0;
    this._anchorYawRad = 0;
    this._anchorPitchRad = 0;
    this._anchorInitialized = true;
    this._dockVisible = false;
    this._dockFolded = Boolean(this.active);
    this._foldedYawRad = 0;
    this._foldedPitchRad = FOLDED_BADGE_PITCH_DEG * DEG2RAD;
    this._foldedAnchorInit = true;
    this.activePanel = null;
    this._lastWakeMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._unfocusedMs = 0;
    this._nodDetector.reset();
    this._dwellSec = 0;
    this._repeatTimerSec = 0;
    this._dockHitRects = [];
    this._dockHitMode = null;
    // Preserve _firedLockedKey so staring at Recenter / Lie-Down Recenter never re-fires in a loop!
    this._lastDrawDockSig = '';
    this._lastDrawDrawerSig = '';
  }

  setKeyboardDraft(url) {
    this.keyboardText = String(url || '');
    this._lastDrawDrawerSig = '';
  }

  /**
   * Opens or closes the Phone VR-Box hand-control touch panel (`#vr-touch-sheet`, Item 3)
   * so users can exit back to APP mode or tune settings comfortably by touch without head-dwell.
   */
  toggleTouchPanel(open) {
    if (this.isQiyu) return false;
    const next = Boolean(open) && this.active;
    this.touchPanelOpen = next;
    if (typeof document !== 'undefined') {
      document.body.classList.toggle('is-vr-touch-panel', next);
    }
    if (this.touchSheetEl) {
      this.touchSheetEl.hidden = !next;
    }
    if (!next) {
      // Closing touch panel also closes any DOM sub-modals opened from it so SBS returns 100% pure
      if (this.calibOpen) this.toggleCalibModal(false);
      if (this.serverOpen) this.toggleServerModal(false);
    } else {
      this._dwellSec = 0;
      this._repeatTimerSec = 0;
      this._hoveredTarget = null;
    }
    if (this.onTouchPanelChange) {
      try { this.onTouchPanelChange(next); } catch (_) {}
    }
    return next;
  }

  /**
   * Phone VR-Box touch fallback: tapping screen wakes 3D dock (or immediately triggers hovered 3D button).
   */
  handlePhoneSbsTap() {
    if (this.isQiyu || !this.active) return;
    if (this.touchPanelOpen) {
      const subOpen = this.calibOpen || this.serverOpen || (this.isAnySubModalOpen ? this.isAnySubModalOpen() : false);
      if (!subOpen) {
        this.toggleTouchPanel(false);
      }
      return;
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!this._dockVisible) {
      this._dockVisible = true;
      this._dockFolded = false;
      this._dockBelowGaze = true;
      this._spawnLockPending = true;
      this._anchorInitialized = false;
      this._dockHitRects = [];
      this._dockHitMode = null;
      this._hoveredTarget = null;
      this._dwellSec = 0;
      this._lastDrawDockSig = '';
      this._lastWakeMs = now;
      this._unfocusedMs = -FRESH_SUMMON_EXTRA_IDLE_MS;
      this._playFeedbackSound('hover');
      return;
    }
    if (this._hoveredTarget && this._hoveredTarget.rect) {
      this._triggerHitRect(this._hoveredTarget.rect, this._hoveredTarget.localU ?? 0.5);
      this._lastWakeMs = now;
      this._unfocusedMs = 0;
      return;
    }
    this._lastWakeMs = now;
    this._unfocusedMs = 0;
  }

  /**
   * Phone VR-Box long-press touch (~650ms, Item 3): summons interactive hand-control touch panel
   * (`#vr-touch-sheet`) so the user can return to APP mode or adjust settings cleanly by hand.
   */
  handlePhoneSbsLongPress() {
    if (this.isQiyu || !this.active) return;
    this._playFeedbackSound('confirm');
    this.toggleTouchPanel(!this.touchPanelOpen);
  }

  _bindDom() {
    const byId = (id) => document.getElementById(id);
    this._els = {
      ipd: byId('calib-ipd'), ipdVal: byId('calib-ipd-val'),
      lens: byId('calib-lens'), lensVal: byId('calib-lens-val'),
      fov: byId('calib-fov'), fovVal: byId('calib-fov-val'),
      k1: byId('calib-k1'), k1Val: byId('calib-k1-val'),
      k2: byId('calib-k2'), k2Val: byId('calib-k2-val'),
      chroma: byId('calib-chroma'), chromaVal: byId('calib-chroma-val'),
      winDist: byId('calib-win-dist'), winDistVal: byId('calib-win-dist-val'),
      winScale: byId('calib-win-scale'), winScaleVal: byId('calib-win-scale-val'),
      stereoScale: byId('calib-stereo'), stereoScaleVal: byId('calib-stereo-val'),
      depthRelief: byId('calib-depth-relief'), depthReliefVal: byId('calib-depth-relief-val'),
      parallaxGain: byId('calib-parallax-gain'), parallaxGainVal: byId('calib-parallax-gain-val'),
      depthGain: byId('calib-depth-gain'), depthGainVal: byId('calib-depth-gain-val'),
      serverInput: byId('server-url-input'),
      serverStatus: byId('server-url-status'),
      otaStatus: byId('ota-bundle-status'),
      btnOtaCheck: byId('btn-ota-check'),
    };

    const syncInputs = () => {
      const e = this._els;
      const c = this.calib;
      if (e.ipd) { e.ipd.value = String(c.ipdMm); e.ipdVal.textContent = `${c.ipdMm} mm`; }
      if (e.lens) {
        e.lens.value = String(c.lensDistancePx);
        const autoLabel = c.lockHalfScreen
          ? '锁定半屏'
          : (this.poseController?.displayMetrics?.landscapeWidthMm
            ? `自动 (${Math.round(this.poseController.displayMetrics.landscapeWidthMm)}mm屏)`
            : '自动半屏');
        e.lensVal.textContent = c.lensDistancePx > 0 ? `${Math.round(c.lensDistancePx)} px` : autoLabel;
      }
      if (e.fov) { e.fov.value = String(c.fovDeg); e.fovVal.textContent = `${c.fovDeg}°`; }
      if (e.k1) { e.k1.value = String(c.k1); e.k1Val.textContent = c.k1.toFixed(2); }
      if (e.k2) { e.k2.value = String(c.k2); e.k2Val.textContent = c.k2.toFixed(2); }
      if (e.chroma && Number.isFinite(c.chroma)) { e.chroma.value = String(c.chroma); e.chromaVal.textContent = `${c.chroma.toFixed(2)}×`; }
      if (e.winDist) { e.winDist.value = String(c.windowDistM); e.winDistVal.textContent = `${c.windowDistM.toFixed(2)} m`; }
      if (e.winScale) { e.winScale.value = String(c.windowScale); e.winScaleVal.textContent = `${c.windowScale.toFixed(2)}×`; }
      if (e.stereoScale) { e.stereoScale.value = String(c.stereoScale); e.stereoScaleVal.textContent = `${c.stereoScale.toFixed(2)}×`; }
      if (e.depthRelief) { e.depthRelief.value = String(c.depthRelief); e.depthReliefVal.textContent = `${c.depthRelief.toFixed(2)}×`; }
      if (e.parallaxGain) { e.parallaxGain.value = String(c.parallaxGain); e.parallaxGainVal.textContent = `${c.parallaxGain.toFixed(2)}×`; }
      if (e.depthGain) { e.depthGain.value = String(c.depthGain); e.depthGainVal.textContent = `${c.depthGain.toFixed(2)}×`; }
      const ipdQuickVal = byId('calib-ipd-quick-val');
      if (ipdQuickVal) ipdQuickVal.textContent = `${c.ipdMm} mm`;
      for (const ipdBtn of Array.from(document.querySelectorAll('.ipd-quick-btn'))) {
        const targetIpd = Number(ipdBtn.dataset.ipdQuick);
        const active = Number.isFinite(targetIpd) && Math.abs(c.ipdMm - targetIpd) <= 1;
        ipdBtn.classList.toggle('is-active', active);
        ipdBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      let matchedPresetId = '';
      for (const pr of VR_OPTICAL_PRESETS) {
        const pc = pr.calib;
        if (
          Math.abs(c.fovDeg - pc.fovDeg) <= 1 &&
          Math.abs(c.k1 - pc.k1) <= 0.015 &&
          Math.abs(c.k2 - pc.k2) <= 0.015 &&
          Boolean(c.lockHalfScreen) === Boolean(pc.lockHalfScreen)
        ) {
          matchedPresetId = pr.id;
          break;
        }
      }
      for (const prBtn of Array.from(document.querySelectorAll('.vr-preset-btn'))) {
        const active = prBtn.dataset.vrPreset === matchedPresetId;
        prBtn.classList.toggle('is-active', active);
        prBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      const vrPresetVal = byId('calib-vr-preset-val');
      if (vrPresetVal) {
        const matched = VR_OPTICAL_PRESETS.find((p) => p.id === matchedPresetId);
        vrPresetVal.textContent = matched ? matched.shortLabel : '自定义微调';
      }
    };
    this._syncInputs = syncInputs;

    const bindSlider = (el, key) => {
      if (!el) return;
      el.addEventListener('input', () => {
        this.updateCalib({ [key]: Number(el.value) }, true);
      });
    };
    bindSlider(this._els.ipd, 'ipdMm');
    bindSlider(this._els.lens, 'lensDistancePx');
    bindSlider(this._els.fov, 'fovDeg');
    bindSlider(this._els.k1, 'k1');
    bindSlider(this._els.k2, 'k2');
    bindSlider(this._els.chroma, 'chroma');
    bindSlider(this._els.winDist, 'windowDistM');
    bindSlider(this._els.winScale, 'windowScale');
    bindSlider(this._els.stereoScale, 'stereoScale');
    bindSlider(this._els.depthRelief, 'depthRelief');
    bindSlider(this._els.parallaxGain, 'parallaxGain');
    bindSlider(this._els.depthGain, 'depthGain');

    const bindClick = (id, fn) => {
      const el = byId(id);
      if (el) el.addEventListener('click', fn);
    };
    bindClick('btn-vr-calib', () => this.toggleCalibModal(!this.calibOpen));
    bindClick('btn-vr-calib-top', () => this.toggleCalibModal(!this.calibOpen));
    bindClick('btn-calib-close', () => this.toggleCalibModal(false));
    bindClick('btn-calib-reset', () => {
      this.calib = { ...DEFAULT_VR_CALIB };
      syncInputs();
      if (this.onResetCalib) this.onResetCalib();
      this._saveCalib({ reset: true });
    });
    bindClick('btn-vr-exit', () => this.onAction && this.onAction('exitVr'));
    bindClick('btn-vr-immersive', () => this.onAction && this.onAction('immersive'));
    bindClick('btn-vr-bullet', () => this.onAction && this.onAction('bulletTime'));
    bindClick('btn-vr-env', () => this.onAction && this.onAction('nextEnv'));
    bindClick('btn-vr-recenter', () => this.onAction && this.onAction('recenter'));

    bindClick('btn-server-cfg', () => this.toggleServerModal(!this.serverOpen));
    bindClick('btn-server-close', () => this.toggleServerModal(false));
    bindClick('btn-ota-check', () => {
      if (this.onOtaCheck) this.onOtaCheck({ manual: true, applyNow: true });
    });
    bindClick('btn-server-ping', () => {
      if (!this._els.serverInput) return;
      const val = this._els.serverInput.value.trim();
      if (this.onServerPing) this.onServerPing(val);
    });
    bindClick('btn-server-save', () => {
      if (!this._els.serverInput) return;
      const val = this._els.serverInput.value.trim();
      if (this.onServerSave) this.onServerSave(val);
    });
    bindClick('btn-server-clear', () => {
      if (!this._els.serverInput) return;
      this._els.serverInput.value = '';
      if (this._els.serverStatus) {
        this._els.serverStatus.textContent = '已清空输入框，请输入新地址后点击「保存并重连」';
      }
      this._els.serverInput.focus();
    });
    for (const presetBtn of Array.from(document.querySelectorAll('.server-preset-btn'))) {
      presetBtn.addEventListener('click', () => {
        if (!this._els.serverInput) return;
        const val = presetBtn.dataset.serverPreset || '';
        this._els.serverInput.value = val;
        if (this._els.serverStatus) {
          this._els.serverStatus.textContent = `已填入 ${val}，点击「测试连接」或「保存并重连」生效`;
        }
      });
    }
    for (const vrPresetBtn of Array.from(document.querySelectorAll('.vr-preset-btn'))) {
      vrPresetBtn.addEventListener('click', () => {
        const presetId = vrPresetBtn.dataset.vrPreset || '';
        if (presetId) this.applyOpticalPreset(presetId, true);
      });
    }
    for (const ipdBtn of Array.from(document.querySelectorAll('.ipd-quick-btn'))) {
      ipdBtn.addEventListener('click', () => {
        const ipdMm = Number(ipdBtn.dataset.ipdQuick);
        if (Number.isFinite(ipdMm)) this.updateCalib({ ipdMm }, true);
      });
    }

    syncInputs();
    window.addEventListener('resize', () => this._checkLandscapeHint());
    window.addEventListener('keydown', (ev) => {
      if (ev.code === 'Escape') {
        if (this.calibOpen) this.toggleCalibModal(false);
        if (this.serverOpen) this.toggleServerModal(false);
      }
    });
  }

  setServerModalState(url, statusText = '') {
    if (this._els?.serverInput) this._els.serverInput.value = url || '';
    if (this._els?.serverStatus) this._els.serverStatus.textContent = statusText;
    if (!this.keyboardText && url) {
      this.keyboardText = url;
    }
    this._lastDrawDrawerSig = '';
  }

  setOtaStatus(statusText = '', btnLabel = null) {
    if (this._els?.otaStatus) this._els.otaStatus.textContent = statusText;
    if (btnLabel && this._els?.btnOtaCheck) this._els.btnOtaCheck.textContent = btnLabel;
    this._lastDrawDrawerSig = '';
  }

  toggleCalibModal(open) {
    if (this.active && open && !this.touchPanelOpen) {
      // Never show flat monocular DOM modals in pure SBS head-control; open 3D Spatial Panel E instead!
      this.openPanel('calib');
      return;
    }
    this.calibOpen = Boolean(open);
    if (this.calibModalEl) this.calibModalEl.hidden = !this.calibOpen;
    if (this.calibOpen && this.serverOpen) this.toggleServerModal(false);
    if (this.calibOpen && this.onSubModalOpen) this.onSubModalOpen('calib');
    if (this._syncInputs) this._syncInputs();
    if (!this.touchPanelOpen) this.wakeHud();
  }

  toggleServerModal(open) {
    if (this.active && open && !this.touchPanelOpen) {
      // Never show flat monocular DOM modals in pure SBS head-control; open 3D Spatial Panel F instead!
      this.openPanel('server');
      return;
    }
    this.serverOpen = Boolean(open);
    if (this.serverModalEl) this.serverModalEl.hidden = !this.serverOpen;
    if (this.serverOpen && this.calibOpen) this.toggleCalibModal(false);
    if (this.serverOpen && this.onSubModalOpen) this.onSubModalOpen('server');
  }

  wakeHud() {
    if (!this.active) return;
    this._dockVisible = true;
    this._dockFolded = false;
    this._dockHitMode = null;
    this._lastDrawDockSig = '';
    this._lastWakeMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._unfocusedMs = 0;
    // Keep legacy DOM #vr-hud hidden in SBS mode so zero single-eye DOM crosses the stereo split!
    if (this.vrHudEl) this.vrHudEl.hidden = true;
    if (this.vrDividerEl) this.vrDividerEl.hidden = true;
  }

  _checkLandscapeHint() {
    if (!this.vrRotateHintEl) return;
    this.vrRotateHintEl.hidden = true;
  }

  async enterVr({ captureMode = false } = {}) {
    this.active = true;
    this.calibOpen = false;
    this.serverOpen = false;
    this.touchPanelOpen = false;
    if (this.calibModalEl) this.calibModalEl.hidden = true;
    if (this.serverModalEl) this.serverModalEl.hidden = true;
    if (this.touchSheetEl) this.touchSheetEl.hidden = true;
    this._lastWakeMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._unfocusedMs = 0;
    // Start unobtrusive in VR: folded mini-badge rests in leg-view (-46°); rapid 3 nods or leg glance opens full Dock
    this._dockVisible = false;
    this._dockFolded = true;
    this._foldedAnchorInit = false;
    this._anchorInitialized = false;
    this._anchorPitchRad = 0;
    this._nodDetector.reset();
    this._hoveredTarget = null;
    this._dwellSec = 0;
    this._firedLockedKey = null;
    this._dockHitRects = [];
    this._dockHitMode = null;
    this._lastDrawDockSig = '';
    this._lastDrawDrawerSig = '';

    if (typeof document !== 'undefined') {
      document.body.classList.add('is-sbs-vr');
      document.body.classList.remove('is-vr-touch-panel');
    }
    // Strictly hide ALL monocular / cross-seam DOM overlays in SBS mode
    if (this.vrHudEl) this.vrHudEl.hidden = true;
    if (this.vrDividerEl) this.vrDividerEl.hidden = true;
    if (this.vrRotateHintEl) this.vrRotateHintEl.hidden = true;

    if (this.poseController?.hasNativeDisplayPlugin()) {
      await this.poseController.setNativeImmersiveMode({
        enabled: true,
        lockLandscape: true,
        keepScreenOn: true,
      });
      await this.poseController.fetchNativeDisplayMetrics();
      if (this._syncInputs) this._syncInputs();
    } else if (!captureMode && typeof document !== 'undefined') {
      const docEl = document.documentElement;
      try {
        if (!document.fullscreenElement && docEl.requestFullscreen) await docEl.requestFullscreen();
        else if (!document.webkitFullscreenElement && docEl.webkitRequestFullscreen) docEl.webkitRequestFullscreen();
      } catch (_) {}
      try {
        if (screen.orientation && screen.orientation.lock) await screen.orientation.lock('landscape');
      } catch (_) {}
    }
    this._checkLandscapeHint();
  }

  async exitVr() {
    if (this.isQiyu) {
      // Qiyu standalone VR headset has no 2D touchscreen or remote; block exiting SBS to prevent deadlock!
      this.showToast('奇遇一体机已锁定 VR 模式');
      return;
    }
    this.active = false;
    this.activePanel = null;
    this._dockVisible = false;
    this._dockFolded = false;
    this._foldedAnchorInit = false;
    this._dockHitRects = [];
    this._dockHitMode = null;
    this.touchPanelOpen = false;
    this._nodDetector.reset();
    if (this.touchSheetEl) this.touchSheetEl.hidden = true;
    this.toggleCalibModal(false);
    this.toggleServerModal(false);
    if (typeof document !== 'undefined') {
      document.body.classList.remove('is-sbs-vr');
      document.body.classList.remove('is-vr-touch-panel');
    }
    if (this.vrHudEl) this.vrHudEl.hidden = true;
    if (this.vrDividerEl) this.vrDividerEl.hidden = true;
    if (this.vrRotateHintEl) this.vrRotateHintEl.hidden = true;

    if (this.poseController?.hasNativeDisplayPlugin()) {
      await this.poseController.setNativeImmersiveMode({
        enabled: true,
        lockLandscape: false,
        keepScreenOn: true,
      });
    } else if (typeof document !== 'undefined') {
      try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (_) {}
      try {
        if (document.fullscreenElement && document.exitFullscreen) await document.exitFullscreen();
        else if (document.webkitFullscreenElement && document.webkitExitFullscreen) document.webkitExitFullscreen();
      } catch (_) {}
    }
  }

  // ---------------- Lazy Thumbnail Cache (Panel A) ----------------

  _getThumbImage(url) {
    if (!url || typeof Image === 'undefined') return null;
    let rec = this._thumbCache.get(url);
    if (!rec) {
      rec = { img: new Image(), loaded: false, failed: false };
      rec.img.crossOrigin = 'anonymous';
      rec.img.onload = () => {
        rec.loaded = true;
        this._thumbRevision += 1;
        this._lastDrawDrawerSig = '';
      };
      rec.img.onerror = () => {
        rec.failed = true;
      };
      rec.img.src = url;
      this._thumbCache.set(url, rec);
      // Bound cache size
      if (this._thumbCache.size > 36) {
        const firstKey = this._thumbCache.keys().next().value;
        if (firstKey) this._thumbCache.delete(firstKey);
      }
    }
    return rec.loaded && !rec.failed ? rec.img : null;
  }

  // ---------------- Button Rect Builders & Canvas Drawing ----------------

  _drawPillButton(ctx, r, hovered, dwellFrac) {
    const radius = r.radius ?? Math.min(20, r.h * 0.42);
    roundRectPath(ctx, r.x, r.y, r.w, r.h, radius);
    if (hovered) {
      ctx.fillStyle = r.confirmLong
        ? 'rgba(245, 158, 11, 0.42)'
        : 'rgba(90, 200, 250, 0.42)';
    } else if (r.active) {
      ctx.fillStyle = r.accentColor || 'rgba(56, 189, 248, 0.30)';
    } else if (r.disabled) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
    } else {
      ctx.fillStyle = r.bgColor || 'rgba(255, 255, 255, 0.11)';
    }
    ctx.fill();

    // Dwell fill progress sweep inside hovered button for unmistakable gaze feedback
    if (hovered && dwellFrac > 0.01) {
      ctx.save();
      roundRectPath(ctx, r.x, r.y, r.w, r.h, radius);
      ctx.clip();
      ctx.fillStyle = r.confirmLong ? 'rgba(251, 191, 36, 0.34)' : 'rgba(56, 189, 248, 0.34)';
      ctx.fillRect(r.x, r.y, r.w * Math.min(1, dwellFrac), r.h);
      ctx.restore();
    }

    ctx.lineWidth = hovered ? 2.5 : (r.active ? 2.0 : 1.2);
    ctx.strokeStyle = hovered
      ? (r.confirmLong ? 'rgba(253, 224, 71, 0.95)' : 'rgba(165, 232, 255, 0.96)')
      : r.active
        ? 'rgba(90, 200, 250, 0.85)'
        : 'rgba(255, 255, 255, 0.18)';
    roundRectPath(ctx, r.x, r.y, r.w, r.h, radius);
    ctx.stroke();

    ctx.save();
    // Zero shadowBlur: fuzzy drop-shadow halos blur fine CJK strokes on 110-deg VR lenses
    ctx.shadowColor = 'rgba(0, 0, 0, 0.78)';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 1;
    ctx.fillStyle = r.disabled ? 'rgba(255, 255, 255, 0.48)' : '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // Automatically lift legacy 18-20px pill fonts by +3px for crisp legibility on 110-deg VR lenses
    const rawFont = r.font || '700 26px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.font = rawFont.replace(/\b(1[89]|20)px\b/, (_, n) => `${Number(n) + 3}px`);
    const maxTextW = Math.max(24, r.w - 14);
    if (r.subLabel) {
      ctx.fillText(r.label, r.x + r.w * 0.5, r.y + r.h * 0.35, maxTextW);
      ctx.fillStyle = 'rgba(224, 245, 255, 0.98)';
      ctx.font = '700 19px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(r.subLabel, r.x + r.w * 0.5, r.y + r.h * 0.73, maxTextW);
    } else {
      ctx.fillText(r.label, r.x + r.w * 0.5, r.y + r.h * 0.51, maxTextW);
    }
    ctx.restore();
  }

  _buildDockLayout(metaState, nowMs) {
    const rects = [];
    const playing = Boolean(metaState.playing);
    const muted = Boolean(metaState.muted);
    const hasAudio = Boolean(metaState.hasAudio);
    const bulletActive = Boolean(metaState.bulletActive);
    const duration = Number.isFinite(metaState.durationSec) && metaState.durationSec > 0 ? metaState.durationSec : 0;
    const curTime = Number.isFinite(metaState.currentTimeSec) && metaState.currentTimeSec >= 0 ? metaState.currentTimeSec : 0;

    // Row 1 (y=44..92): Seek bar, audio & spatial environment library
    const r1Y = 44;
    const r1H = 46;
    rects.push({ key: 'dock:seek-10', x: 22, y: r1Y, w: 76, h: r1H, label: '-10s', action: 'seekDelta', payload: -10, repeat: true, font: '700 22px sans-serif' });
    rects.push({ key: 'dock:seekBar', x: 104, y: r1Y, w: 424, h: r1H, label: '', action: 'seekFraction', isSeekBar: true, progress: duration > 0 ? Math.min(1, curTime / duration) : 0, timeLabel: `${formatClock(curTime)} / ${formatClock(duration)}` });
    rects.push({ key: 'dock:seek+10', x: 534, y: r1Y, w: 76, h: r1H, label: '+10s', action: 'seekDelta', payload: 10, repeat: true, font: '700 22px sans-serif' });
    rects.push({ key: 'dock:vol-', x: 618, y: r1Y, w: 68, h: r1H, label: '音-', action: 'volumeDelta', payload: -0.15, repeat: true, disabled: !hasAudio, font: '700 22px sans-serif' });
    rects.push({ key: 'dock:mute', x: 692, y: r1Y, w: 88, h: r1H, label: !hasAudio ? '无声' : (muted ? '静音' : '原声'), action: 'toggleAudio', active: hasAudio && !muted, disabled: !hasAudio, font: '700 22px sans-serif' });
    rects.push({ key: 'dock:vol+', x: 786, y: r1Y, w: 68, h: r1H, label: '音+', action: 'volumeDelta', payload: 0.15, repeat: true, disabled: !hasAudio, font: '700 22px sans-serif' });
    rects.push({ key: 'dock:panelEnvs', x: 862, y: r1Y, w: 140, h: r1H, label: '空间场景', action: 'togglePanel', payload: 'envs', active: this.activePanel === 'envs', font: '700 22px sans-serif' });

    // Row 2 (y=102..172): Primary 1st-level ergonomic gaze row (direct 1-step video switch, 3DGS & playback speed!)
    // Note: Recenter moved to dedicated 3rd floating 3D icon centered directly above the spatial video (Point 8).
    const hasMultiClips = Array.isArray(metaState.clips) ? metaState.clips.length > 1 : true;
    const hasBulletMoments = Array.isArray(metaState.bulletMoments) ? metaState.bulletMoments.length > 0 : Boolean(metaState.hasBulletTime ?? true);
    const curSpeedRate = Number.isFinite(Number(metaState.playbackRate)) ? Number(metaState.playbackRate) : 1.0;
    const speedLabel = formatPlaybackRateLabel(curSpeedRate);
    const r2Defs = [
      { key: 'dock:play', label: bulletActive ? '返视频' : (playing ? '暂停' : '播放'), action: 'play', active: playing && !bulletActive },
      { key: 'dock:nextEnv', label: '切场景', action: 'nextEnv' },
      { key: 'dock:prevClip', label: '上一部', action: 'prevClip', disabled: !hasMultiClips },
      { key: 'dock:nextClip', label: '下一部', action: 'nextClip', disabled: !hasMultiClips },
      {
        key: 'dock:bulletToggle',
        label: bulletActive ? '返视频' : '3DGS',
        action: 'bulletTime',
        active: bulletActive,
        disabled: !bulletActive && !hasBulletMoments,
        accentColor: 'rgba(168, 85, 247, 0.44)',
        bgColor: 'rgba(139, 92, 246, 0.22)',
      },
      {
        key: 'dock:speedCycle',
        label: `倍速 ${speedLabel}`,
        action: 'cyclePlaybackRate',
        active: Math.abs(curSpeedRate - 1.0) > 0.015,
        font: '700 24px sans-serif',
      },
    ];
    const r2Pad = 22;
    const r2Gap = 12;
    const r2W = (DOCK_W - r2Pad * 2 - r2Gap * (r2Defs.length - 1)) / r2Defs.length;
    for (let i = 0; i < r2Defs.length; i++) {
      rects.push({ ...r2Defs[i], x: r2Pad + i * (r2W + r2Gap), y: 102, w: r2W, h: 70, radius: 22, font: '700 28px sans-serif' });
    }

    // Row 3 (y=182..242): Secondary drawer panels (unified Viewing Experience: HDR+Posture+Placement) + Hide + Exit
    const r3Defs = [
      { key: 'dock:panelClips', label: '选片库', action: 'togglePanel', payload: 'clips', active: this.activePanel === 'clips' },
      { key: 'dock:panelBullet', label: '3D瞬间', action: 'togglePanel', payload: 'bullet', active: this.activePanel === 'bullet' },
      { key: 'dock:panelPlayback', label: '观影体验', action: 'togglePanel', payload: 'playback', active: this.activePanel === 'playback' },
      { key: 'dock:panelCalib', label: '校准/摆角', action: 'togglePanel', payload: 'calib', active: this.activePanel === 'calib' },
      { key: 'dock:panelServer', label: '服务器', action: 'togglePanel', payload: 'server', active: this.activePanel === 'server' },
      { key: 'dock:hideDock', label: '收起面板', action: 'hideDock' },
    ];
    if (this.isQiyu) {
      r3Defs.push({ key: 'dock:exitApp', label: '长盯退APP', action: 'exitApp', confirmLong: true, bgColor: 'rgba(239, 68, 68, 0.34)' });
    } else {
      r3Defs.push({ key: 'dock:exitVr', label: '长盯退VR', action: 'exitVr', confirmLong: true, bgColor: 'rgba(239, 68, 68, 0.24)' });
    }
    const r3Gap = 8;
    const r3W = (DOCK_W - r2Pad * 2 - r3Gap * (r3Defs.length - 1)) / r3Defs.length;
    for (let i = 0; i < r3Defs.length; i++) {
      rects.push({ ...r3Defs[i], x: r2Pad + i * (r3W + r3Gap), y: 182, w: r3W, h: 58, radius: 18, font: '700 22px sans-serif' });
    }

    this._dockHitRects = rects;
    this._dockHitMode = 'full';
    return rects;
  }

  _buildFoldedBadgeLayout() {
    // Centered true circular hit zone around the minimal circular foot-dot icon (zero text, zero corner false-hits!)
    const rects = [{
      key: 'dock:expandFolded',
      x: 400,
      y: 16,
      w: 224,
      h: 224,
      radius: 112,
      isCircle: true,
      cx: DOCK_W * 0.5,
      cy: DOCK_H * 0.5,
      hitR: 112,
      label: '',
      action: 'expandFoldedDock',
      dwellSec: FOLDED_BADGE_DWELL_SEC,
    }];
    this._dockHitRects = rects;
    this._dockHitMode = 'folded';
    return rects;
  }

  _redrawFoldedBadge(metaState, nowMs) {
    const ctx = this.capsuleCtx;
    if (!ctx) return;
    const rects = this._buildFoldedBadgeLayout();
    const r = rects[0];
    ctx.setTransform(UI_CANVAS_SCALE, 0, 0, UI_CANVAS_SCALE, 0, 0);
    ctx.clearRect(0, 0, DOCK_W, DOCK_H);

    const hovered = this._hoveredTarget?.surface === 'dock' && this._hoveredTarget?.key === r.key;
    const dwellFrac = hovered ? Math.max(0, Math.min(1, this.gazeState.dwellProgress)) : 0;
    const cx = DOCK_W * 0.5;
    const cy = DOCK_H * 0.5;
    const outerR = hovered ? 80 : 72;

    // Pure minimal circular foot-dot icon with ZERO text (unobtrusive at -70° foot angle)
    ctx.beginPath();
    ctx.arc(cx, cy, outerR, 0, Math.PI * 2);
    ctx.fillStyle = hovered ? 'rgba(18, 42, 68, 0.88)' : 'rgba(14, 22, 36, 0.58)';
    ctx.fill();

    ctx.lineWidth = hovered ? 6.0 : 4.2;
    ctx.strokeStyle = hovered ? 'rgba(147, 224, 255, 0.96)' : 'rgba(203, 232, 255, 0.56)';
    ctx.stroke();

    // Subtle concentric inner pip
    ctx.beginPath();
    ctx.arc(cx, cy, hovered ? 26 : 20, 0, Math.PI * 2);
    ctx.fillStyle = hovered ? '#ffffff' : 'rgba(235, 246, 255, 0.86)';
    ctx.fill();

    // Circular gaze-dwell progress ring around the dot when focused
    if (hovered && dwellFrac > 0.01) {
      ctx.beginPath();
      ctx.arc(cx, cy, outerR + 16, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * dwellFrac);
      ctx.lineWidth = 10.0;
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.98)';
      ctx.stroke();
    }
  }

  _redrawDock(metaState, nowMs) {
    const ctx = this.capsuleCtx;
    if (!ctx) return;
    const rects = this._buildDockLayout(metaState, nowMs);
    ctx.setTransform(UI_CANVAS_SCALE, 0, 0, UI_CANVAS_SCALE, 0, 0);
    ctx.clearRect(0, 0, DOCK_W, DOCK_H);

    roundRectPath(ctx, 4, 4, DOCK_W - 8, DOCK_H - 8, 34);
    ctx.fillStyle = 'rgba(10, 14, 24, 0.95)';
    ctx.fill();
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = 'rgba(165, 224, 255, 0.38)';
    ctx.stroke();

    // Header status line
    const showToast = this._toastText && nowMs < this._toastUntilMs;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = '700 23px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    if (showToast) {
      ctx.fillStyle = '#fde047';
      ctx.fillText(`✦ ${truncText(this._toastText, 44)}`, 26, 23, 620);
    } else {
      ctx.fillStyle = '#ffffff';
      const title = truncText(metaState.clipTitle || metaState.clipId || '等待连接/选片', 22);
      const qTag = metaState.usingMobileStream ? 'Mobile' : 'HD';
      const modeTag = metaState.bulletActive ? '3DGS' : (metaState.immersiveTheater ? '无框' : '浮窗');
      ctx.fillText(`${title} · ${qTag} · ${modeTag} · ${metaState.envLabel || ''}`, 26, 23, 620);
    }

    ctx.textAlign = 'right';
    ctx.fillStyle = '#bae6fd';
    ctx.font = '700 21px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const spdStr = formatPlaybackRateLabel(metaState.playbackRate);
    const trackTag = String(metaState.poseLabel || metaState.poseSource || '3DoF').toUpperCase();
    ctx.fillText(`${trackTag} · ${spdStr} · 凝视${this.calib.gazeDwellSec.toFixed(1)}s`, DOCK_W - 26, 23, 340);

    const hovKey = this._hoveredTarget?.surface === 'dock' ? this._hoveredTarget.key : null;
    const dwellFrac = hovKey ? this.gazeState.dwellProgress : 0;

    for (const r of rects) {
      const hovered = r.key === hovKey;
      if (r.isSeekBar) {
        roundRectPath(ctx, r.x, r.y, r.w, r.h, 16);
        ctx.fillStyle = hovered ? 'rgba(90, 200, 250, 0.25)' : 'rgba(255, 255, 255, 0.08)';
        ctx.fill();
        ctx.lineWidth = hovered ? 2.2 : 1.2;
        ctx.strokeStyle = hovered ? 'rgba(165, 232, 255, 0.95)' : 'rgba(255, 255, 255, 0.16)';
        ctx.stroke();

        // Progress track
        const trackX = r.x + 18;
        const trackW = r.w - 36;
        const trackY = r.y + 28;
        roundRectPath(ctx, trackX, trackY, trackW, 8, 4);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
        ctx.fill();
        const fillW = Math.max(8, trackW * (r.progress || 0));
        roundRectPath(ctx, trackX, trackY, fillW, 8, 4);
        ctx.fillStyle = '#38bdf8';
        ctx.fill();

        if (hovered && Number.isFinite(this._hoveredTarget?.localU)) {
          const previewX = trackX + Math.max(0, Math.min(1, this._hoveredTarget.localU)) * trackW;
          ctx.beginPath();
          ctx.arc(previewX, trackY + 4, 8, 0, Math.PI * 2);
          ctx.fillStyle = '#fef08a';
          ctx.fill();
        }

        ctx.fillStyle = '#ffffff';
        ctx.font = '700 19px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(hovered ? `凝视跳转进度 · ${r.timeLabel}` : r.timeLabel, r.x + r.w * 0.5, r.y + 14, r.w - 20);
      } else {
        this._drawPillButton(ctx, r, hovered, hovered ? dwellFrac : 0);
      }
    }
  }

  _buildDrawerLayout(metaState) {
    const rects = [];
    const panel = this.activePanel;
    if (!panel) {
      this._drawerHitRects = rects;
      return rects;
    }

    // Universal panel close button (top-right)
    rects.push({ key: 'drw:close', x: DRAWER_W - 134, y: 18, w: 112, h: 48, label: '✕ 关闭', action: 'closePanel', bgColor: 'rgba(239, 68, 68, 0.25)', font: '700 19px sans-serif' });

    if (panel === 'clips') {
      const clips = Array.isArray(metaState.clips) ? metaState.clips : [];
      const perPage = 6;
      const totalPages = Math.max(1, Math.ceil(clips.length / perPage));
      this.clipsPage = Math.max(0, Math.min(totalPages - 1, this.clipsPage));
      rects.push({ key: 'drw:clipsRefresh', x: DRAWER_W - 270, y: 18, w: 126, h: 48, label: '↻ 刷新', action: 'refreshLibrary', font: '700 19px sans-serif' });

      const start = this.clipsPage * perPage;
      const pageItems = clips.slice(start, start + perPage);
      const cols = 3;
      const cardW = 308;
      const cardH = 224;
      const gapX = 22;
      const gapY = 20;
      const startX = 28;
      const startY = 86;
      for (let i = 0; i < pageItems.length; i++) {
        const c = pageItems[i];
        const col = i % cols;
        const row = Math.floor(i / cols);
        const cid = c.clip_id || c.id;
        rects.push({
          key: `drw:clip:${cid}`,
          x: startX + col * (cardW + gapX),
          y: startY + row * (cardH + gapY),
          w: cardW,
          h: cardH,
          isClipCard: true,
          clip: c,
          active: cid === metaState.clipId,
          action: 'selectClip',
          payload: cid,
        });
      }

      rects.push({ key: 'drw:clipsPrev', x: 28, y: 566, w: 180, h: 54, label: '◀ 上一页', action: 'clipsPage', payload: -1, disabled: this.clipsPage <= 0 });
      rects.push({ key: 'drw:clipsNext', x: DRAWER_W - 208, y: 566, w: 180, h: 54, label: '下一页 ▶', action: 'clipsPage', payload: 1, disabled: this.clipsPage >= totalPages - 1 });
    } else if (panel === 'playback') {
      // Unified Viewing Experience Drawer: HDR + Speed Presets + Posture + Placement + Background Removal (Video + 3DGS)
      const hdrCapable = Boolean(metaState.hdrCapable);
      const hdrEnabled = Boolean(metaState.hdrEnabled) && hdrCapable;
      const hdrPreset = metaState.hdrPreset || 'balanced';
      const curPosture = metaState.postureMode || 'upright';
      const pl = sanitizePlacementPose(metaState.placementPose || DEFAULT_PLACEMENT_POSE);
      const qPref = metaState.qualityPreference || 'auto';
      const qLabel = qPref === 'hd' ? 'HD 高清' : (qPref === 'mobile' ? 'Mobile 流畅' : '自动匹配');
      const curRate = Number.isFinite(Number(metaState.playbackRate)) ? Number(metaState.playbackRate) : 1.0;
      const bgRemoved = Boolean(metaState.videoBgRemoved);

      // Row 1: HDR Mode (simplified 3 choices) + Quality cycle
      const y1 = 104;
      rects.push({
        key: 'drw:hdrOff',
        x: 28, y: y1, w: 226, h: 64,
        label: '标准 SDR',
        subLabel: !hdrCapable ? '设备标准色域' : '关闭 HDR 增强',
        action: 'setHdrSimpleMode',
        payload: 'off',
        active: !hdrEnabled,
        font: '700 19px sans-serif',
      });
      rects.push({
        key: 'drw:hdrToggle',
        x: 270, y: y1, w: 226, h: 64,
        label: '✨ 自然 HDR',
        subLabel: hdrCapable ? '推荐 · 自然通透' : '设备不支持 HDR',
        action: 'setHdrSimpleMode',
        payload: 'balanced',
        disabled: !hdrCapable,
        active: hdrEnabled && hdrPreset !== 'bright',
        accentColor: 'rgba(245, 158, 11, 0.42)',
        font: '700 19px sans-serif',
      });
      rects.push({
        key: 'drw:hdrBright',
        x: 512, y: y1, w: 226, h: 64,
        label: '☀ 明亮 HDR',
        subLabel: hdrCapable ? '高亮度盒内观影' : '设备不支持 HDR',
        action: 'setHdrSimpleMode',
        payload: 'bright',
        disabled: !hdrCapable,
        active: hdrEnabled && hdrPreset === 'bright',
        accentColor: 'rgba(245, 158, 11, 0.42)',
        font: '700 19px sans-serif',
      });
      const nextQ = qPref === 'auto' ? 'hd' : (qPref === 'hd' ? 'mobile' : 'auto');
      rects.push({
        key: 'drw:qCycle',
        x: 754, y: y1, w: 242, h: 64,
        label: `画质: ${qLabel}`,
        subLabel: `生效: ${metaState.usingMobileStream ? 'Mobile' : 'HD'}（点切换）`,
        action: 'setQuality',
        payload: nextQ,
        font: '700 18px sans-serif',
      });

      // Row 2: Direct Playback Speed Preset Pills (0.5× / 0.75× / 1.0× / 1.25× / 1.5× / 2.0×)
      const ySpeed = 192;
      const spW = 150;
      const spGap = 13;
      for (let i = 0; i < PLAYBACK_SPEED_PRESETS.length; i++) {
        const rate = PLAYBACK_SPEED_PRESETS[i];
        rects.push({
          key: `drw:speed:${rate}`,
          x: 28 + i * (spW + spGap),
          y: ySpeed,
          w: spW,
          h: 54,
          label: formatPlaybackRateLabel(rate),
          action: 'setPlaybackRate',
          payload: rate,
          active: Math.abs(curRate - rate) < 0.015,
          accentColor: 'rgba(56, 189, 248, 0.46)',
          font: '700 22px sans-serif',
        });
      }

      // Row 3: Placement Presets (synced Video + 3DGS, remembered per posture!)
      const pW = 182;
      const pGap = 14;
      const y3 = 278;
      for (let i = 0; i < PLACEMENT_PRESETS.length; i++) {
        const pr = PLACEMENT_PRESETS[i];
        rects.push({
          key: `drw:pbPl:${pr.id}`,
          x: 28 + i * (pW + pGap),
          y: y3,
          w: pW,
          h: 56,
          label: pr.shortLabel,
          action: 'applyPlacementPreset',
          payload: pr.id,
          active: pl.preset === pr.id,
          font: '700 18px sans-serif',
        });
      }
      rects.push({
        key: 'drw:pbPlFine',
        x: 28 + 4 * (pW + pGap),
        y: y3,
        w: pW,
        h: 56,
        label: '📐 精细摆角',
        action: 'openPlacementPanel',
        font: '700 18px sans-serif',
      });

      // Row 4: Posture Mode (resets to upright on restart; each posture remembers its own placement!)
      const y2 = 374;
      const pDefs = [
        { key: 'drw:pbPostureUp', label: '🧍 正坐', mode: 'upright' },
        { key: 'drw:pbPostureSup', label: '☁ 躺平', mode: 'supine' },
        { key: 'drw:pbPostureL', label: '↙ 左侧卧', mode: 'side_left' },
        { key: 'drw:pbPostureR', label: '↘ 右侧卧', mode: 'side_right' },
        { key: 'drw:pbPostureM', label: '✦ 贴合当前', mode: 'match' },
      ];
      for (let i = 0; i < pDefs.length; i++) {
        const pd = pDefs[i];
        rects.push({
          key: pd.key,
          x: 28 + i * (pW + pGap),
          y: y2,
          w: pW,
          h: 58,
          label: pd.label,
          action: 'setPostureMode',
          payload: pd.mode,
          active: curPosture === pd.mode,
          font: '700 19px sans-serif',
        });
      }

      // Row 5: Presentation mode + One-Click Background Removal + Tracking toggle
      const y4 = 472;
      const tMode = metaState.trackingMode || 'auto';
      const is3Dof = !metaState.replayActive && tMode === 'imu_3dof';
      rects.push({ key: 'drw:modeImm', x: 28, y: y4, w: 182, h: 68, label: '无框空间', action: 'setPresentMode', payload: 'immersive', active: Boolean(metaState.immersiveTheater), font: '700 19px sans-serif' });
      rects.push({ key: 'drw:modeFloat', x: 224, y: y4, w: 182, h: 68, label: '悬浮视窗', action: 'setPresentMode', payload: 'floating', active: !metaState.immersiveTheater && !this.calib.boxFrame, font: '700 19px sans-serif' });
      rects.push({ key: 'drw:modeGlass', x: 420, y: y4, w: 182, h: 68, label: '玻璃边框', action: 'setPresentMode', payload: 'glass', active: !metaState.immersiveTheater && Boolean(this.calib.boxFrame), font: '700 19px sans-serif' });
      rects.push({
        key: 'drw:pbBgRemove',
        x: 616, y: y4, w: 182, h: 68,
        label: bgRemoved ? '去背景 ✓' : '移除背景',
        subLabel: bgRemoved ? '主体现身房间中' : '主体直入6DoF房',
        action: 'toggleVideoBgRemoved',
        active: bgRemoved,
        accentColor: 'rgba(16, 185, 129, 0.44)',
        font: '700 18px sans-serif',
      });
      rects.push({
        key: 'drw:trkCycle',
        x: 812, y: y4, w: 184, h: 68,
        label: is3Dof ? '稳定 3DoF' : 'AR 6DoF',
        subLabel: '点切 6DoF/3DoF',
        action: 'setTrackingMode',
        payload: is3Dof ? 'world' : 'imu_3dof',
        active: !metaState.replayActive,
        font: '700 18px sans-serif',
      });
      // Row 6 (Claude branch): presence layer — scene ambience (spatial audio) + theater dim while playing.
      const y5 = 556;
      const ambOn = metaState.ambienceOn !== false;
      const dimLv = metaState.theaterDimLevel || 'light';
      const dimLabel = { off: '调暗: 关', light: '调暗: 轻', standard: '调暗: 标准' }[dimLv] || '调暗';
      rects.push({ key: 'drw:pbAmbience', x: 28, y: y5, w: 280, h: 58, label: ambOn ? '环境声: 开' : '环境声: 关', subLabel: '空间音频 · 随转头定位', action: 'toggleAmbience', active: ambOn, font: '700 18px sans-serif' });
      rects.push({ key: 'drw:pbTheaterDim', x: 322, y: y5, w: 280, h: 58, label: dimLabel, subLabel: '播放时环境变暗', action: 'cycleTheaterDim', active: dimLv !== 'off', font: '700 18px sans-serif' });
    } else if (panel === 'bullet') {
      const moments = Array.isArray(metaState.bulletMoments) ? metaState.bulletMoments : [];
      const bActive = Boolean(metaState.bulletActive);
      const bMode = metaState.bulletPlacementMode || 'full';
      const bOrbit = Boolean(metaState.bulletOrbitActive);

      const y1 = 96;
      rects.push({ key: 'drw:btToggle', x: 28, y: y1, w: 230, h: 68, label: bActive ? '✕ 返回视频' : '✦ 进入3DGS', action: 'bulletTime', active: bActive, disabled: moments.length === 0 });
      rects.push({ key: 'drw:btFull', x: 274, y: y1, w: 234, h: 68, label: '背景融入 (full)', subLabel: '自然柔化融入3D空间', action: 'setBulletMode', payload: 'full', active: bActive && bMode === 'full', disabled: moments.length === 0 });
      rects.push({ key: 'drw:btScene', x: 524, y: y1, w: 234, h: 68, label: '主体置入 (scene)', subLabel: '立体主体独立站立', action: 'setBulletMode', payload: 'scene', active: bActive && bMode === 'scene', disabled: moments.length === 0 });
      rects.push({ key: 'drw:btOrbit', x: 774, y: y1, w: 222, h: 68, label: '↻ 自动环绕', subLabel: bOrbit ? '环绕中' : '已暂停', action: 'bulletOrbit', active: bOrbit, disabled: !bActive });

      // Moment cards (4 per page)
      const perPage = 4;
      const totalPages = Math.max(1, Math.ceil(moments.length / perPage));
      this.bulletPage = Math.max(0, Math.min(totalPages - 1, this.bulletPage));
      const slice = moments.slice(this.bulletPage * perPage, this.bulletPage * perPage + perPage);
      const mW = 228;
      const mGap = 18;
      for (let i = 0; i < slice.length; i++) {
        const m = slice[i];
        rects.push({
          key: `drw:btMom:${m.id}`,
          x: 28 + i * (mW + mGap),
          y: 218,
          w: mW,
          h: 120,
          label: truncText(m.label || m.id, 12),
          subLabel: `${formatClock(Number(m.time_sec) || 0)} · 直选瞬间`,
          action: 'selectBulletMoment',
          payload: m.id,
          active: bActive && metaState.bulletMomentId === m.id,
        });
      }
      if (totalPages > 1) {
        rects.push({ key: 'drw:btPrev', x: 28, y: 356, w: 160, h: 52, label: '◀ 上一组', action: 'bulletPage', payload: -1, disabled: this.bulletPage <= 0 });
        rects.push({ key: 'drw:btNext', x: DRAWER_W - 188, y: 356, w: 160, h: 52, label: '下一组 ▶', action: 'bulletPage', payload: 1, disabled: this.bulletPage >= totalPages - 1 });
      }
      if (moments.length === 0) {
        rects.push({ key: 'drw:btGoClips', x: 352, y: 270, w: 320, h: 72, label: '去选片库选择含 3DGS 作品', action: 'openPanel', payload: 'clips' });
      }

      // Subject yaw / scale / reset controls (stays parked inside solid anti-hole cone!)
      const y3 = 446;
      rects.push({ key: 'drw:btYawL', x: 28, y: y3, w: 180, h: 72, label: '◀ 主体左转', action: 'bulletYawDelta', payload: -3.5, repeat: true, disabled: !bActive });
      rects.push({ key: 'drw:btYawR', x: 224, y: y3, w: 180, h: 72, label: '主体右转 ▶', action: 'bulletYawDelta', payload: 3.5, repeat: true, disabled: !bActive });
      rects.push({ key: 'drw:btScaleDown', x: 420, y: y3, w: 170, h: 72, label: '缩小 (-)', action: 'bulletScaleDelta', payload: -0.10, repeat: true, disabled: !bActive });
      rects.push({ key: 'drw:btScaleUp', x: 606, y: y3, w: 170, h: 72, label: '放大 (+)', action: 'bulletScaleDelta', payload: 0.10, repeat: true, disabled: !bActive });
      rects.push({ key: 'drw:btReset', x: 792, y: y3, w: 204, h: 72, label: '重置3DGS视角', action: 'bulletReset', disabled: !bActive });
    } else if (panel === 'envs') {
      const envCatalog = this._getEnvCatalog(metaState);
      const perPage = 8;
      const totalPages = Math.max(1, Math.ceil(envCatalog.length / perPage));
      this.envsPage = Math.max(0, Math.min(totalPages - 1, this.envsPage));
      rects.push({ key: 'drw:envsRefresh', x: DRAWER_W - 270, y: 18, w: 126, h: 48, label: '↻ 刷新', action: 'refreshRooms', font: '700 19px sans-serif' });

      const start = this.envsPage * perPage;
      const pageItems = envCatalog.slice(start, start + perPage);
      const cols = 4;
      const cardW = 228;
      const cardH = 194;
      const gapX = 18;
      const gapY = 18;
      for (let i = 0; i < pageItems.length; i++) {
        const env = pageItems[i];
        const col = i % cols;
        const row = Math.floor(i / cols);
        rects.push({
          key: `drw:env:${env.id}`,
          x: 28 + col * (cardW + gapX),
          y: 94 + row * (cardH + gapY),
          w: cardW,
          h: cardH,
          isEnvCard: true,
          env,
          active: env.id === metaState.envId,
          action: 'selectEnv',
          payload: env.id,
        });
      }
      const bgRemoved = Boolean(metaState.videoBgRemoved);
      rects.push({
        key: 'drw:envBgRemove',
        x: 28,
        y: 526,
        w: 472,
        h: 74,
        label: bgRemoved ? '✓ 已移除视频背景（主体现身）' : '✦ 移除视频背景（主体置入当前房间）',
        subLabel: bgRemoved ? '再次凝视恢复完整视窗背景' : '仅保留 L1 立体主体 + 地面柔和接触阴影',
        action: 'toggleVideoBgRemoved',
        active: bgRemoved,
        accentColor: 'rgba(16, 185, 129, 0.44)',
        font: '700 20px sans-serif',
      });
      if (totalPages > 1) {
        rects.push({
          key: 'drw:envsPrev',
          x: 524,
          y: 526,
          w: 164,
          h: 74,
          label: '◀ 上一页',
          action: 'envsPage',
          payload: -1,
          disabled: this.envsPage <= 0,
          font: '700 20px sans-serif',
        });
        rects.push({
          key: 'drw:envsNext',
          x: 832,
          y: 526,
          w: 164,
          h: 74,
          label: '下一页 ▶',
          action: 'envsPage',
          payload: 1,
          disabled: this.envsPage >= totalPages - 1,
          font: '700 20px sans-serif',
        });
      }
    } else if (panel === 'calib') {
      // Sub-tab selector: Optics vs Spatial Placement Angle + Landscape Orientation submenu button
      rects.push({ key: 'drw:calTabOpt', x: 28, y: 18, w: 230, h: 48, label: '光学与视窗', action: 'calibSubTab', payload: 'optics', active: this.calibSubTab !== 'placement', font: '700 19px sans-serif' });
      rects.push({ key: 'drw:calTabPlace', x: 272, y: 18, w: 260, h: 48, label: '摆放角度 (视频+3DGS)', action: 'calibSubTab', payload: 'placement', active: this.calibSubTab === 'placement', font: '700 19px sans-serif' });
      const oriMode = String(metaState.orientationMode || 'landscape_right');
      const oriLbl = oriMode === 'landscape_left' ? '横屏: 顶右(反转)' : (oriMode === 'auto' ? '横屏: 自动旋转' : '横屏: 顶左(锁定)');
      rects.push({ key: 'drw:calOri', x: 548, y: 18, w: 268, h: 48, label: oriLbl, action: 'cycleDisplayOrientation', active: oriMode !== 'landscape_right', font: '700 18px sans-serif' });
      rects.push({
        key: 'drw:calPullSync',
        x: 826,
        y: 18,
        w: 170,
        h: 48,
        label: '☁ 同步手机摆位',
        action: 'pullRemoteTokenSync',
        bgColor: 'rgba(14, 165, 233, 0.28)',
        accentColor: 'rgba(14, 165, 233, 0.42)',
        font: '700 18px sans-serif',
      });

      if (this.calibSubTab === 'placement') {
        const pl = sanitizePlacementPose(metaState.placementPose || DEFAULT_PLACEMENT_POSE);
        // Preset strip (4 ergonomic placements)
        const pY = 86;
        const pW = 228;
        const pGap = 18;
        for (let i = 0; i < PLACEMENT_PRESETS.length; i++) {
          const pr = PLACEMENT_PRESETS[i];
          rects.push({
            key: `drw:plPre:${pr.id}`,
            x: 28 + i * (pW + pGap),
            y: pY,
            w: pW,
            h: 64,
            label: pr.shortLabel,
            subLabel: pr.id === 'floor' ? '贴地俯看' : (pr.id === 'ceiling' ? '仰卧抬头' : (pr.id === 'tilted' ? '桌面斜视' : '正前直立')),
            action: 'applyPlacementPreset',
            payload: pr.id,
            active: pl.preset === pr.id,
            font: '700 18px sans-serif',
          });
        }

        // 2-column × 3-row continuous angle & offset steppers (with explicit 推远 / 拉近 Z controls + dwell-repeat!)
        const plItems = [
          { key: 'pitchDeg', label: '俯仰角 Pitch', val: `${pl.pitchDeg}°`, step: 5 },
          { key: 'yawDeg', label: '水平偏转 Yaw', val: `${pl.yawDeg}°`, step: 10 },
          { key: 'rollDeg', label: '横滚角 Roll', val: `${pl.rollDeg}°`, step: 5 },
          { key: 'offsetY', label: '上下高度 Y', val: `${pl.offsetY.toFixed(2)} m`, step: 0.10 },
          { key: 'offsetX', label: '左右位置 X', val: `${pl.offsetX.toFixed(2)} m`, step: 0.10 },
          { key: 'offsetZ', label: '前后远近 Z', val: `${pl.offsetZ.toFixed(2)} m`, step: 0.10, decLabel: '推远', incLabel: '拉近' },
        ];
        for (let i = 0; i < plItems.length; i++) {
          const it = plItems[i];
          const col = i < 3 ? 0 : 1;
          const row = i % 3;
          const baseX = col === 0 ? 28 : 526;
          const baseY = 184 + row * 102;
          rects.push({
            key: `drw:pl:${it.key}:-`,
            x: baseX + 168,
            y: baseY,
            w: 86,
            h: 72,
            label: it.decLabel || '－',
            action: 'placementDelta',
            payload: { key: it.key, delta: -it.step },
            repeat: true,
            font: it.decLabel ? '700 22px sans-serif' : '700 26px sans-serif',
            calibRowLabel: it.label,
            calibRowVal: it.val,
            calibRowX: baseX,
            calibRowY: baseY,
          });
          rects.push({
            key: `drw:pl:${it.key}:+`,
            x: baseX + 384,
            y: baseY,
            w: 86,
            h: 72,
            label: it.incLabel || '＋',
            action: 'placementDelta',
            payload: { key: it.key, delta: it.step },
            repeat: true,
            font: it.incLabel ? '700 22px sans-serif' : '700 26px sans-serif',
          });
        }

        rects.push({
          key: 'drw:plReset',
          x: 28,
          y: 522,
          w: 196,
          h: 72,
          label: '↺ 默认竖立',
          action: 'resetPlacement',
          bgColor: 'rgba(239, 68, 68, 0.22)',
          font: '700 18px sans-serif',
        });
        rects.push({
          key: 'drw:plAlign',
          x: 234,
          y: 522,
          w: 196,
          h: 72,
          label: '◎ 正坐居中',
          action: 'setPostureMode',
          payload: 'upright',
          active: (metaState.postureMode || 'upright') === 'upright',
          font: '700 18px sans-serif',
        });
        const curPosture = metaState.postureMode || 'upright';
        rects.push({
          key: 'drw:postureSupine',
          x: 440,
          y: 522,
          w: 132,
          h: 72,
          label: '☁ 躺平',
          action: 'setPostureMode',
          payload: 'supine',
          active: curPosture === 'supine',
          font: '700 18px sans-serif',
        });
        rects.push({
          key: 'drw:postureSideLeft',
          x: 582,
          y: 522,
          w: 132,
          h: 72,
          label: '↙ 左侧卧',
          action: 'setPostureMode',
          payload: 'side_left',
          active: curPosture === 'side_left',
          font: '700 18px sans-serif',
        });
        rects.push({
          key: 'drw:postureSideRight',
          x: 724,
          y: 522,
          w: 132,
          h: 72,
          label: '↘ 右侧卧',
          action: 'setPostureMode',
          payload: 'side_right',
          active: curPosture === 'side_right',
          font: '700 18px sans-serif',
        });
        rects.push({
          key: 'drw:postureMatch',
          x: 866,
          y: 522,
          w: 130,
          h: 72,
          label: '✦ 贴合',
          action: 'setPostureMode',
          payload: 'match',
          active: curPosture === 'match',
          font: '700 18px sans-serif',
        });
      } else {
        // Top preset strip
        const pY = 86;
        rects.push({ key: 'drw:preQiyu', x: 28, y: pY, w: 248, h: 58, label: '奇遇一代 4K 110°', action: 'applyOpticalPreset', payload: 'qiyu_4k_110', active: this.calib.lockHalfScreen && this.calib.fovDeg === 110, font: '700 18px sans-serif' });
        rects.push({ key: 'drw:preBox92', x: 290, y: pY, w: 236, h: 58, label: 'VR盒子近距最佳 92°', action: 'applyOpticalPreset', payload: 'vrbox_92', active: !this.calib.lockHalfScreen && this.calib.fovDeg === 92 && this.calib.k1 === 0, font: '700 18px sans-serif' });
        rects.push({ key: 'drw:preLarge', x: 540, y: pY, w: 224, h: 58, label: '大屏手机盒子 94°', action: 'applyOpticalPreset', payload: 'large_phone_box', active: !this.calib.lockHalfScreen && this.calib.fovDeg === 94, font: '700 18px sans-serif' });
        rects.push({ key: 'drw:preReset', x: 778, y: pY, w: 218, h: 58, label: '长盯恢复默认', action: 'resetCalib', confirmLong: true, bgColor: 'rgba(239, 68, 68, 0.22)', font: '700 18px sans-serif' });

        // 2-column × 5-row optical & window steppers
        const c = this.calib;
        const lensModeStr = c.lockHalfScreen ? '锁半屏' : (c.lensDistancePx > 0 ? `${c.lensDistancePx}px` : '自动屏宽');
        const items = [
          { key: 'ipdMm', label: '瞳距 IPD', val: `${c.ipdMm} mm`, step: 1 },
          { key: 'lensMode', label: '光心模式', val: lensModeStr, isCycle: true },
          { key: 'fovDeg', label: '每眼 FOV', val: `${c.fovDeg}°`, step: 2 },
          { key: 'k1', label: '畸变 k1', val: c.k1.toFixed(2), step: 0.02 },
          { key: 'k2', label: '畸变 k2', val: c.k2.toFixed(2), step: 0.02 },
          { key: 'windowDistM', label: '浮窗距离', val: `${c.windowDistM.toFixed(2)} m`, step: 0.05 },
          { key: 'windowScale', label: '浮窗尺寸', val: `${c.windowScale.toFixed(2)}×`, step: 0.05 },
          { key: 'depthRelief', label: '立体纵深', val: `${c.depthRelief.toFixed(2)}×`, step: 0.10 },
          { key: 'parallaxGain', label: '微6DoF视差', val: `${c.parallaxGain.toFixed(2)}×`, step: 0.10 },
          { key: 'gazeDwellSec', label: '凝视时长', val: `${c.gazeDwellSec.toFixed(1)} s`, step: 0.1 },
        ];
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          const col = i < 5 ? 0 : 1;
          const row = i % 5;
          const baseX = col === 0 ? 28 : 526;
          const baseY = 166 + row * 88;
          if (it.isCycle) {
            rects.push({ key: 'drw:cal:lensToggle', x: baseX + 168, y: baseY, w: 302, h: 66, label: `切换: ${it.val}`, action: 'cycleLensMode', font: '700 18px sans-serif', calibRowLabel: it.label, calibRowX: baseX, calibRowY: baseY });
          } else {
            rects.push({ key: `drw:cal:${it.key}:-`, x: baseX + 168, y: baseY, w: 86, h: 66, label: '－', action: 'calibDelta', payload: { key: it.key, delta: -it.step }, repeat: true, font: '700 26px sans-serif', calibRowLabel: it.label, calibRowVal: it.val, calibRowX: baseX, calibRowY: baseY });
            rects.push({ key: `drw:cal:${it.key}:+`, x: baseX + 384, y: baseY, w: 86, h: 66, label: '＋', action: 'calibDelta', payload: { key: it.key, delta: it.step }, repeat: true, font: '700 26px sans-serif' });
          }
        }
      }
    } else if (panel === 'server') {
      // Sub-tab selector bar
      rects.push({ key: 'drw:srvTabPre', x: 28, y: 18, w: 220, h: 48, label: '连接与预设', action: 'serverSubTab', payload: 'presets', active: this.serverSubTab === 'presets', font: '700 19px sans-serif' });
      rects.push({ key: 'drw:srvTabKbd', x: 262, y: 18, w: 240, h: 48, label: '3D 凝视键盘', action: 'serverSubTab', payload: 'keyboard', active: this.serverSubTab === 'keyboard', font: '700 19px sans-serif' });
      rects.push({ key: 'drw:srvTabDiag', x: 516, y: 18, w: 220, h: 48, label: '实机自检', action: 'serverSubTab', payload: 'diag', active: this.serverSubTab === 'diag', font: '700 19px sans-serif' });

      if (this.serverSubTab === 'presets') {
        const yAct = 148;
        rects.push({ key: 'drw:srvScan', x: 28, y: yAct, w: 228, h: 60, label: '↻ 扫描局域网', action: 'scanLanServers', font: '700 18px sans-serif' });
        rects.push({ key: 'drw:srvSyncCf', x: 270, y: yAct, w: 232, h: 60, label: '☁ 同步CF隧道', action: 'syncCloudflarePreset', font: '700 18px sans-serif' });
        rects.push({ key: 'drw:srvReconnect', x: 516, y: yAct, w: 228, h: 60, label: '测试并重连', action: 'reconnectServer', font: '700 18px sans-serif' });
        rects.push({ key: 'drw:srvGoKbd', x: 758, y: yAct, w: 238, h: 60, label: '✎ 键盘输域名', action: 'serverSubTab', payload: 'keyboard', font: '700 18px sans-serif' });

        const presets = Array.isArray(metaState.serverPresets) ? metaState.serverPresets.slice(0, 6) : [];
        const cols = 2;
        const cardW = 474;
        const cardH = 112;
        for (let i = 0; i < presets.length; i++) {
          const pr = presets[i];
          const col = i % cols;
          const row = Math.floor(i / cols);
          rects.push({
            key: `drw:srvPreset:${i}`,
            x: 28 + col * (cardW + 20),
            y: 230 + row * (cardH + 18),
            w: cardW,
            h: cardH,
            label: truncText(pr.label || pr.url, 26),
            subLabel: truncText(pr.url, 42),
            action: 'connectServerUrl',
            payload: pr.url,
            active: Boolean(metaState.serverDisplayUrl && pr.url === metaState.serverDisplayUrl) || Boolean(metaState.serverBaseUrl && pr.url === metaState.serverBaseUrl),
            font: '700 19px sans-serif',
          });
        }
      } else if (this.serverSubTab === 'keyboard') {
        // Quick URL token chips — exact width budget (sum=920 + 7*8=56 => x=24..1000, all 8 chips fit!)
        const chips = [
          { lbl: 'https://', v: 'https://', w: 112 },
          { lbl: 'http://', v: 'http://', w: 98 },
          { lbl: '.com', v: '.com', w: 80 },
          { lbl: '.com.cn', v: '.com.cn', w: 108 },
          { lbl: '.trycloudflare.com', v: '.trycloudflare.com', w: 212 },
          { lbl: '/?k=', v: '/?k=', w: 82 },
          { lbl: '192.168.1.', v: '192.168.1.', w: 136 },
          { lbl: ':8888', v: ':8888', w: 92 },
        ];
        let cx = 24;
        for (let i = 0; i < chips.length; i++) {
          const ch = chips[i];
          const w = ch.w;
          if (cx + w > DRAWER_W - 16) break;
          rects.push({ key: `drw:kChip:${i}`, x: cx, y: 152, w, h: 48, label: ch.lbl, action: 'kbdInsert', payload: ch.v, font: '700 15px monospace' });
          cx += w + 8;
        }

        const up = this.keyboardUpper;
        const rows = [
          ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '_'],
          ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', '/', ':'],
          ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', '.', '?', '='],
        ];
        const keyW = 74;
        const keyH = 72;
        const keyGap = 8;
        for (let rIdx = 0; rIdx < rows.length; rIdx++) {
          const rowChars = rows[rIdx];
          for (let cIdx = 0; cIdx < rowChars.length; cIdx++) {
            const ch = up && /[a-z]/.test(rowChars[cIdx]) ? rowChars[cIdx].toUpperCase() : rowChars[cIdx];
            rects.push({
              key: `drw:k:${rIdx}:${cIdx}`,
              x: 24 + cIdx * (keyW + keyGap),
              y: 214 + rIdx * (keyH + 10),
              w: keyW,
              h: keyH,
              label: ch,
              action: 'kbdInsert',
              payload: ch,
              font: '700 24px monospace',
            });
          }
        }
        // Bottom row: Shift + z..m + & + Backspace + Clear + Connect
        const r4Y = 214 + 3 * (keyH + 10);
        rects.push({ key: 'drw:kShift', x: 24, y: r4Y, w: 94, h: 72, label: up ? 'ABC' : 'abc', action: 'kbdToggleCase', active: up, font: '700 20px sans-serif' });
        const bChars = ['z', 'x', 'c', 'v', 'b', 'n', 'm', '&'];
        for (let i = 0; i < bChars.length; i++) {
          const ch = up && /[a-z]/.test(bChars[i]) ? bChars[i].toUpperCase() : bChars[i];
          rects.push({ key: `drw:kb:${i}`, x: 126 + i * 74, y: r4Y, w: 66, h: 72, label: ch, action: 'kbdInsert', payload: ch, font: '700 23px monospace' });
        }
        rects.push({ key: 'drw:kBksp', x: 722, y: r4Y, w: 120, h: 72, label: '⌫ 退格', action: 'kbdBackspace', repeat: true, font: '700 19px sans-serif' });
        rects.push({ key: 'drw:kClear', x: 850, y: r4Y, w: 150, h: 72, label: '清空', action: 'kbdClear', confirmLong: true, bgColor: 'rgba(239, 68, 68, 0.24)', font: '700 19px sans-serif' });

        // Action submit row
        rects.push({ key: 'drw:kSave', x: 24, y: 548, w: 976, h: 70, label: '✓ 保存并连接上方服务器地址', action: 'kbdConnect', active: true, accentColor: 'rgba(14, 165, 233, 0.45)', font: '700 23px sans-serif' });
      } else {
        // Sub-tab 3: Device diagnostics, Qiyu probe & Exit App
        const yBtn = 492;
        const otaDisabled = !(this.isQiyu || this.hasCapUpdater);
        if (this.isQiyu) {
          rects.push({ key: 'drw:diagProbe', x: 28, y: yBtn, w: 230, h: 80, label: '重跑实机自检', subLabel: '采集探针+上报', action: 'runDeviceProbe', font: '700 19px sans-serif' });
          rects.push({ key: 'drw:diagSurf', x: 274, y: yBtn, w: 230, h: 80, label: '切换视图模式', subLabel: `当前: ${metaState.diagInfo?.surfaceMode || 'SurfaceView'}`, action: 'toggleSurfaceMode', font: '700 19px sans-serif' });
          rects.push({
            key: 'drw:diagOta',
            x: 520,
            y: yBtn,
            w: 230,
            h: 80,
            label: '检查热更新',
            subLabel: metaState.diagInfo?.otaActionHint || '同步最新渲染',
            action: 'checkBundleUpdate',
            disabled: !(this.isQiyu || this.hasCapUpdater),
            font: '700 19px sans-serif',
          });
          rects.push({
            key: 'drw:diagExitApp',
            x: 766,
            y: yBtn,
            w: 230,
            h: 80,
            label: '长盯退出APP',
            subLabel: '返回奇遇主界面',
            action: 'exitApp',
            confirmLong: true,
            bgColor: 'rgba(239, 68, 68, 0.36)',
            font: '700 19px sans-serif',
          });
        } else {
          rects.push({ key: 'drw:diagProbe', x: 28, y: yBtn, w: 306, h: 80, label: '重跑10秒实机自检', subLabel: '采集并回传探针+截图', action: 'runDeviceProbe' });
          rects.push({ key: 'drw:diagSurf', x: 358, y: yBtn, w: 306, h: 80, label: '切换 Surface/Texture', subLabel: `当前: ${metaState.diagInfo?.surfaceMode || 'SurfaceView'}`, action: 'toggleSurfaceMode', disabled: true });
          rects.push({
            key: 'drw:diagOta',
            x: 688,
            y: yBtn,
            w: 308,
            h: 80,
            label: '检查前端热更新',
            subLabel: metaState.diagInfo?.otaActionHint || '免重装同步最新渲染',
            action: 'checkBundleUpdate',
            disabled: otaDisabled,
          });
        }
      }
    }

    this._drawerHitRects = rects;
    return rects;
  }

  _redrawDrawer(metaState) {
    const ctx = this.drawerCtx;
    if (!ctx) return;
    const rects = this._buildDrawerLayout(metaState);
    ctx.setTransform(UI_CANVAS_SCALE, 0, 0, UI_CANVAS_SCALE, 0, 0);
    ctx.clearRect(0, 0, DRAWER_W, DRAWER_H);
    if (!this.activePanel) return;

    roundRectPath(ctx, 4, 4, DRAWER_W - 8, DRAWER_H - 8, 32);
    ctx.fillStyle = 'rgba(9, 13, 22, 0.95)';
    ctx.fill();
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = 'rgba(148, 210, 255, 0.38)';
    ctx.stroke();

    const hovKey = this._hoveredTarget?.surface === 'drawer' ? this._hoveredTarget.key : null;
    const dwellFrac = hovKey ? this.gazeState.dwellProgress : 0;

    // Panel titles & section headers
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 31px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    if (this.activePanel === 'clips') {
      const clips = Array.isArray(metaState.clips) ? metaState.clips : [];
      const totalPages = Math.max(1, Math.ceil(clips.length / 6));
      ctx.fillText(`选片库 · 共 ${clips.length} 部作品`, 30, 42);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#bae6fd';
      ctx.font = '700 25px sans-serif';
      ctx.fillText(`第 ${this.clipsPage + 1} / ${totalPages} 页`, DRAWER_W * 0.5, 593);
      if (clips.length === 0) {
        ctx.fillStyle = 'rgba(226, 232, 240, 0.94)';
        ctx.font = '700 27px sans-serif';
        ctx.fillText('暂无可用空间视频，请点击「服务器/自检」连接电脑或 Cloudflare 隧道', DRAWER_W * 0.5, 310, DRAWER_W - 80);
      }
    } else if (this.activePanel === 'playback') {
      ctx.fillText('观影体验（HDR · 倍速 · 摆放 · 体位）', 30, 40);
      ctx.font = '700 20px sans-serif';
      ctx.fillStyle = '#bae6fd';
      ctx.fillText('1. HDR 画质模式与播放版本', 30, 84, DRAWER_W - 60);
      ctx.fillText('2. 播放倍速（直选 0.5× ~ 2.0×）', 30, 176, DRAWER_W - 60);
      ctx.fillText('3. 摆放视角（视频 + 3DGS 同步）', 30, 260, DRAWER_W - 60);
      ctx.fillText('4. 体位模式（每种体位独立记忆摆角）', 30, 354, DRAWER_W - 60);
      ctx.fillText('5. 空间形态 · 移除背景 · 追踪模式', 30, 452, DRAWER_W - 60);
    } else if (this.activePanel === 'bullet') {
      const moments = Array.isArray(metaState.bulletMoments) ? metaState.bulletMoments : [];
      ctx.fillText(`3DGS 子弹时间 · ${moments.length} 个高画质瞬间`, 30, 42);
      ctx.font = '700 23px sans-serif';
      ctx.fillStyle = '#bae6fd';
      ctx.fillText('选择瞬间（直选即刻冻结立体定格）', 30, 196);
      ctx.fillText(`主体立体交互（实心锥角内停驻不回弹 · 偏转: ${metaState.bulletYawDeg ?? 0}° · 比例: ${metaState.bulletScale ?? 1.0}×）`, 30, 424, DRAWER_W - 60);
    } else if (this.activePanel === 'envs') {
      const envCatalog = this._getEnvCatalog(metaState);
      const totalPages = Math.max(1, Math.ceil(envCatalog.length / 8));
      const pageTag = totalPages > 1 ? ` · 第 ${this.envsPage + 1}/${totalPages} 页` : '';
      ctx.fillText(`${envCatalog.length} 大 3D 6DoF 空间场景（凝视直选${pageTag}）`, 30, 46, DRAWER_W - 310);
      if (totalPages > 1) {
        ctx.textAlign = 'center';
        ctx.font = '700 22px sans-serif';
        ctx.fillStyle = '#bae6fd';
        ctx.fillText(`${this.envsPage + 1} / ${totalPages}`, 760, 563);
        ctx.textAlign = 'left';
      }
    } else if (this.activePanel === 'calib') {
      if (this.calibSubTab === 'placement') {
        ctx.font = '700 21px sans-serif';
        ctx.fillStyle = '#bae6fd';
        ctx.fillText('视频窗口 + 3DGS(背景融入/主体置入)同步生效', 606, 544, 390);
        ctx.fillStyle = 'rgba(210, 228, 248, 0.96)';
        ctx.fillText('手动/头控摆放后自动记忆 · 任意角度无拉伸', 606, 574, 390);
      }
    } else if (this.activePanel === 'server') {
      if (this.serverSubTab === 'presets') {
        ctx.font = '700 22px sans-serif';
        ctx.fillStyle = '#bae6fd';
        const curUrl = metaState.serverDisplayUrl || metaState.serverBaseUrl || '同源服务器';
        const proxyStr = metaState.usingNativeProxy ? '原生流式代理' : '直连';
        ctx.fillText(`当前服务器: ${truncText(curUrl, 46)}  (${proxyStr})`, 30, 94, DRAWER_W - 60);
        ctx.fillStyle = metaState.serverOnline ? '#86efac' : '#fca5a5';
        const connLine = `连接状态: ${metaState.serverStatusText || (metaState.serverOnline ? '已连接' : '未连接')}`;
        if (metaState.tokenSyncSummary) {
          ctx.fillText(connLine, 30, 124, 480);
          ctx.textAlign = 'right';
          ctx.fillStyle = metaState.tokenSyncStatus?.state === 'synced' ? '#7dd3fc' : 'rgba(203, 213, 225, 0.9)';
          ctx.font = '700 20px sans-serif';
          ctx.fillText(truncText(metaState.tokenSyncSummary, 34), DRAWER_W - 30, 124, 460);
          ctx.textAlign = 'left';
        } else {
          ctx.fillText(connLine, 30, 124, DRAWER_W - 60);
        }
      } else if (this.serverSubTab === 'keyboard') {
        roundRectPath(ctx, 24, 82, DRAWER_W - 48, 56, 14);
        ctx.fillStyle = 'rgba(8, 12, 22, 0.94)';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
        ctx.stroke();
        ctx.font = '700 25px monospace';
        if (this.keyboardText) {
          ctx.fillStyle = '#ffffff';
          // Show trailing end of long Cloudflare /?k= URLs so the actively typed characters & cursor stay visible
          ctx.fillText(`${tailTruncText(this.keyboardText, 54)}|`, 40, 111, DRAWER_W - 92);
        } else {
          ctx.fillStyle = 'rgba(186, 200, 220, 0.85)';
          ctx.fillText('输入服务器地址（如 https://domain/?k=token）|', 40, 111, DRAWER_W - 92);
        }
      } else {
        const d = metaState.diagInfo || {};
        const lines = [
          `平台 / 档位 : ${d.platform || (this.isQiyu ? 'qiyu' : 'mobile')} · ${metaState.deviceTier || 'unknown'} · GPU: ${truncText(d.gpuRenderer || '-', 34)}`,
          `系统 / ABI  : Android ${d.sdkInt ?? '-'} · ${Array.isArray(d.abis) ? d.abis.join(', ') : (d.abi || '-')}`,
          `屏幕 / 渲染 : 物理 ${d.displayPx || '-'} · WebGL 缓冲 ${metaState.canvasW || 0}×${metaState.canvasH || 0}`,
          `内存 / 状态 : ${d.memoryText || '-'} · 视图模式: ${d.surfaceMode || 'WebGL2'}`,
          `传感器 / 6DoF: ${d.sensorSummary || metaState.poseLabel || '-'}`,
          `探针上报状态: ${d.probeStatus || '就绪（点击下方按钮可重新上报至电脑）'}`,
          `前端热更新  : ${d.bundleStatus || '内置包'}`,
        ];
        roundRectPath(ctx, 28, 92, DRAWER_W - 56, 376, 20);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
        ctx.fill();
        ctx.font = '700 22px -apple-system, BlinkMacSystemFont, "Segoe UI", monospace';
        ctx.fillStyle = '#ffffff';
        for (let i = 0; i < lines.length; i++) {
          ctx.fillText(truncText(lines[i], 60), 46, 134 + i * 48, DRAWER_W - 96);
        }
      }
    }

    // Draw interactive items
    for (const r of rects) {
      const hovered = r.key === hovKey;
      if (r.isClipCard) {
        this._drawClipCard(ctx, r, hovered, hovered ? dwellFrac : 0, metaState.apiUrlResolver);
      } else if (r.isEnvCard) {
        this._drawEnvCard(ctx, r, hovered, hovered ? dwellFrac : 0);
      } else {
        if (r.calibRowLabel) {
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = '#ffffff';
          ctx.font = '700 22px sans-serif';
          ctx.fillText(r.calibRowLabel, r.calibRowX, r.calibRowY + 33);
          if (r.calibRowVal !== undefined) {
            ctx.textAlign = 'center';
            ctx.fillStyle = '#7dd3fc';
            ctx.font = '700 23px monospace';
            ctx.fillText(r.calibRowVal, r.calibRowX + 319, r.calibRowY + 33);
          }
        }
        this._drawPillButton(ctx, r, hovered, hovered ? dwellFrac : 0);
      }
    }
  }

  _drawClipCard(ctx, r, hovered, dwellFrac, apiUrlResolver) {
    const c = r.clip || {};
    roundRectPath(ctx, r.x, r.y, r.w, r.h, 20);
    ctx.fillStyle = hovered ? 'rgba(56, 189, 248, 0.28)' : (r.active ? 'rgba(56, 189, 248, 0.18)' : 'rgba(255, 255, 255, 0.08)');
    ctx.fill();

    // Thumbnail area
    const tX = r.x + 10;
    const tY = r.y + 10;
    const tW = r.w - 20;
    const tH = 126;
    ctx.save();
    roundRectPath(ctx, tX, tY, tW, tH, 14);
    ctx.clip();
    const grad = ctx.createLinearGradient(tX, tY, tX + tW, tY + tH);
    grad.addColorStop(0, '#1e293b');
    grad.addColorStop(1, '#0f172a');
    ctx.fillStyle = grad;
    ctx.fillRect(tX, tY, tW, tH);

    const thumbUrl = c.thumb_url
      ? (typeof apiUrlResolver === 'function' ? apiUrlResolver(c.thumb_url) : c.thumb_url)
      : '';
    const img = thumbUrl ? this._getThumbImage(thumbUrl) : null;
    if (img && img.naturalWidth > 0) {
      const s = Math.max(tW / img.naturalWidth, tH / img.naturalHeight);
      const dw = img.naturalWidth * s;
      const dh = img.naturalHeight * s;
      ctx.drawImage(img, tX + (tW - dw) * 0.5, tY + (tH - dh) * 0.5, dw, dh);
    }
    ctx.restore();

    // Badges on thumbnail
    const sw = Number(c.src_width || c.source?.width || 0);
    const sh = Number(c.src_height || c.source?.height || 0);
    const orient = (sw > 0 && sh > 0) ? (sw > sh * 1.1 ? '横版' : '竖版') : '';
    const has3dgs = Boolean(c.bullet_time?.moments?.length);
    const hasAudio = Boolean(c.has_audio);
    const badges = [orient, has3dgs ? '3DGS' : '', hasAudio ? '原声' : ''].filter(Boolean);
    let bx = tX + 8;
    ctx.font = '700 16px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (const b of badges) {
      const bw = b.length * 16 + 18;
      roundRectPath(ctx, bx, tY + 8, bw, 28, 14);
      ctx.fillStyle = b === '3DGS' ? 'rgba(168, 85, 247, 0.90)' : 'rgba(15, 23, 42, 0.86)';
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.fillText(b, bx + 9, tY + 22);
      bx += bw + 6;
    }

    // Title & meta line
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 24px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(truncText(c.title || c.clip_id || c.id || '', 14), r.x + 14, r.y + 160, r.w - 28);

    const fps = Math.round(Number(c.fps) || 0);
    const durSec = Number(c.duration_sec) || (fps > 0 && c.num_frames ? c.num_frames / fps : 0);
    ctx.fillStyle = '#bae6fd';
    ctx.font = '700 19px sans-serif';
    ctx.fillText(`${durSec > 0 ? formatClock(durSec) : '--:--'} · ${fps > 0 ? `${fps}fps` : ''}${c.mobile_video_url ? ' · HD/Mob' : ' · HD'}`, r.x + 14, r.y + 195, r.w - 28);

    if (hovered && dwellFrac > 0.01) {
      ctx.fillStyle = 'rgba(56, 189, 248, 0.72)';
      ctx.fillRect(r.x + 10, r.y + r.h - 8, (r.w - 20) * Math.min(1, dwellFrac), 5);
    }

    roundRectPath(ctx, r.x, r.y, r.w, r.h, 20);
    ctx.lineWidth = hovered ? 3 : (r.active ? 2.5 : 1.2);
    ctx.strokeStyle = hovered ? '#7dd3fc' : (r.active ? '#38bdf8' : 'rgba(255, 255, 255, 0.18)');
    ctx.stroke();
  }

  _getEnvCatalog(metaState) {
    if (Array.isArray(metaState?.envCatalog) && metaState.envCatalog.length > 0) {
      return metaState.envCatalog;
    }
    const dynamic = typeof getSpatialEnvCatalog === 'function' ? getSpatialEnvCatalog() : SPATIAL_ENV_CATALOG;
    return Array.isArray(dynamic) && dynamic.length > 0 ? dynamic : SPATIAL_ENV_CATALOG;
  }

  _drawEnvCard(ctx, r, hovered, dwellFrac) {
    const env = r.env;
    const colors = getEnvSwatchColors(env);
    ctx.save();
    roundRectPath(ctx, r.x, r.y, r.w, r.h, 22);
    ctx.clip();
    const g = ctx.createLinearGradient(r.x, r.y, r.x, r.y + r.h);
    g.addColorStop(0, colors[0]);
    g.addColorStop(0.55, colors[1]);
    g.addColorStop(1, colors[2]);
    ctx.fillStyle = g;
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.fillStyle = 'rgba(9, 13, 24, 0.45)';
    ctx.fillRect(r.x, r.y + r.h - 74, r.w, 74);
    if (hovered && dwellFrac > 0.01) {
      ctx.fillStyle = 'rgba(56, 189, 248, 0.85)';
      ctx.fillRect(r.x, r.y + r.h - 8, r.w * Math.min(1, dwellFrac), 8);
    }
    ctx.restore();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 25px sans-serif';
    ctx.fillText(truncText(env.shortLabel || env.label || env.id, 10), r.x + r.w * 0.5, r.y + r.h - 40, r.w - 20);
    if (env.isDynamic) {
      roundRectPath(ctx, r.x + 12, r.y + 12, 66, 28, 14);
      ctx.fillStyle = 'rgba(16, 185, 129, 0.90)';
      ctx.fill();
      ctx.font = '700 15px sans-serif';
      ctx.fillStyle = '#ffffff';
      ctx.fillText('在线', r.x + 45, r.y + 26);
    }
    if (r.active) {
      roundRectPath(ctx, r.x + r.w - 92, r.y + 12, 80, 32, 16);
      ctx.fillStyle = 'rgba(14, 165, 233, 0.95)';
      ctx.fill();
      ctx.font = '700 17px sans-serif';
      ctx.fillStyle = '#ffffff';
      ctx.fillText('当前', r.x + r.w - 52, r.y + 28);
    }

    roundRectPath(ctx, r.x, r.y, r.w, r.h, 22);
    ctx.lineWidth = hovered ? 3.5 : (r.active ? 2.8 : 1.4);
    ctx.strokeStyle = hovered ? '#bae6fd' : (r.active ? '#38bdf8' : 'rgba(255, 255, 255, 0.24)');
    ctx.stroke();
  }

  // ---------------- 3D Plane Raycast & Action Dispatch ----------------

  _computePanelBasis(yawRad, pitchRad) {
    const cy = Math.cos(yawRad);
    const sy = Math.sin(yawRad);
    const cp = Math.cos(pitchRad);
    const sp = Math.sin(pitchRad);
    const right = this._panelRightScratch;
    const up = this._panelUpScratch;
    const fwd = this._panelFwdScratch;
    right[0] = cy;
    right[1] = 0;
    right[2] = -sy;
    up[0] = sy * sp;
    up[1] = cp;
    up[2] = cy * sp;
    fwd[0] = -sy * cp;
    fwd[1] = sp;
    fwd[2] = -cy * cp;
    eulerYawPitchToQuat(this._panelQuatScratch, yawRad, pitchRad);
    return { right, up, fwd, quat: this._panelQuatScratch };
  }

  _raycastAnchoredPlane(headPos, headForward, planePos, right, up, fwd, halfW, halfH, canvasW, canvasH, hitRects, prevHoveredKey, requireHitRect = false) {
    const denom = headForward[0] * fwd[0] + headForward[1] * fwd[1] + headForward[2] * fwd[2];
    if (denom <= 0.15) return null;

    const dx = planePos[0] - headPos[0];
    const dy = planePos[1] - headPos[1];
    const dz = planePos[2] - headPos[2];
    const t = (dx * fwd[0] + dy * fwd[1] + dz * fwd[2]) / denom;
    if (t <= 0.05 || t >= 6.0) return null;

    const hitX = headPos[0] + headForward[0] * t;
    const hitY = headPos[1] + headForward[1] * t;
    const hitZ = headPos[2] + headForward[2] * t;

    const relX = hitX - planePos[0];
    const relY = hitY - planePos[1];
    const relZ = hitZ - planePos[2];
    const localX = relX * right[0] + relY * right[1] + relZ * right[2];
    const localY = relX * up[0] + relY * up[1] + relZ * up[2];

    // Strict visible-panel bounds (+3% edge tolerance) so looking outside the panel immediately
    // drops focus and triggers the 3.0s auto-hide countdown (no oversized invisible keep-alive halo!).
    if (Math.abs(localX) > halfW * 1.03 || Math.abs(localY) > halfH * 1.04) {
      return null;
    }

    const u = localX / (halfW * 2.0) + 0.5;
    const v = localY / (halfH * 2.0) + 0.5;
    const px = u * canvasW;
    const py = (1.0 - v) * canvasH;

    let hitRect = null;
    let localU = 0.5;
    if (u >= -0.02 && u <= 1.02 && v >= -0.02 && v <= 1.02) {
      // Hysteresis check on previously hovered rect first to eliminate edge jitter
      const rectContains = (r, padPx) => {
        if (r.isCircle) {
          const rad = (r.hitR || (r.w * 0.5)) + padPx;
          const ddx = px - r.cx;
          const ddy = py - r.cy;
          return (ddx * ddx + ddy * ddy) <= (rad * rad);
        }
        return px >= r.x - padPx && px <= r.x + r.w + padPx && py >= r.y - padPx && py <= r.y + r.h + padPx;
      };
      if (prevHoveredKey) {
        const prev = hitRects.find((r) => r.key === prevHoveredKey && !r.disabled);
        if (prev && rectContains(prev, HYSTERESIS_PX)) {
          hitRect = prev;
        }
      }
      if (!hitRect) {
        for (let i = 0; i < hitRects.length; i++) {
          const r = hitRects[i];
          if (r.disabled) continue;
          if (rectContains(r, 0)) {
            hitRect = r;
            break;
          }
        }
      }
      if (hitRect) {
        localU = Math.max(0, Math.min(1, (px - hitRect.x) / Math.max(1, hitRect.w)));
      }
    }

    if (requireHitRect && !hitRect) {
      return null;
    }

    return {
      t,
      reticleX: hitX - fwd[0] * 0.012,
      reticleY: hitY - fwd[1] * 0.012,
      reticleZ: hitZ - fwd[2] * 0.012,
      hitRect,
      localU,
    };
  }

  _triggerHitRect(rect, localU = 0.5) {
    if (!rect || rect.disabled) return;
    this._unfocusedMs = 0;
    this._playFeedbackSound(rect.repeat ? 'step' : 'confirm');

    switch (rect.action) {
      case 'togglePanel':
        if (this.activePanel === rect.payload) this.closePanel();
        else this.openPanel(rect.payload);
        return;
      case 'openPanel':
        this.openPanel(rect.payload);
        return;
      case 'openPlacementPanel':
        this.openPanel('calib', { subTab: 'placement' });
        return;
      case 'closePanel':
        this.closePanel();
        return;
      case 'hideDock':
        this.hideDock();
        return;
      case 'expandFoldedDock':
        this._dockVisible = true;
        this._dockFolded = false;
        this._dockBelowGaze = false;
        this._spawnLockPending = true;
        this._anchorPosCapturePending = true;
        this._anchorYawRad = this._foldedYawRad;
        this._anchorPitchRad = Math.max(-82 * DEG2RAD, Math.min(82 * DEG2RAD, this._foldedPitchRad));
        this._anchorInitialized = true;
        this._unfocusedMs = 0;
        this._hoveredTarget = null;
        this._dwellSec = 0;
        this._repeatTimerSec = 0;
        this._firedLockedKey = null;
        this._dockHitRects = [];
        this._dockHitMode = null;
        this._lastDrawDockSig = '';
        this._lastDrawRecenterSig = '';
        return;
      case 'clipsPage':
        this.clipsPage = Math.max(0, this.clipsPage + (Number(rect.payload) || 0));
        this._lastDrawDrawerSig = '';
        return;
      case 'bulletPage':
        this.bulletPage = Math.max(0, this.bulletPage + (Number(rect.payload) || 0));
        this._lastDrawDrawerSig = '';
        return;
      case 'envsPage':
        this.envsPage = Math.max(0, this.envsPage + (Number(rect.payload) || 0));
        this._lastDrawDrawerSig = '';
        return;
      case 'serverSubTab':
        this.serverSubTab = rect.payload || 'presets';
        this._drawerHitRects = [];
        this._lastDrawDrawerSig = '';
        return;
      case 'calibSubTab':
        this.calibSubTab = rect.payload === 'placement' ? 'placement' : 'optics';
        this._drawerHitRects = [];
        this._lastDrawDrawerSig = '';
        return;
      case 'applyOpticalPreset':
        this.applyOpticalPreset(rect.payload, true);
        return;
      case 'resetCalib':
        if (this.onResetCalib) this.onResetCalib();
        this.updateCalib(
          this.isQiyu ? { ...DEFAULT_VR_CALIB, ...VR_OPTICAL_PRESETS[0].calib } : { ...DEFAULT_VR_CALIB },
          true,
          { reset: true }
        );
        this.showToast('已恢复默认光学参数');
        return;
      case 'cycleLensMode': {
        const c = this.calib;
        if (!c.lockHalfScreen && c.lensDistancePx === 0) {
          this.updateCalib({ lockHalfScreen: true, lensDistancePx: 0 }, true);
        } else if (c.lockHalfScreen) {
          this.updateCalib({ lockHalfScreen: false, lensDistancePx: 320 }, true);
        } else {
          this.updateCalib({ lockHalfScreen: false, lensDistancePx: 0 }, true);
        }
        return;
      }
      case 'calibDelta': {
        const { key, delta } = rect.payload || {};
        if (key && Number.isFinite(delta)) {
          this.updateCalib({ [key]: (Number(this.calib[key]) || 0) + delta }, true);
        }
        return;
      }
      case 'kbdInsert':
        this.keyboardText = (this.keyboardText || '') + String(rect.payload || '');
        this._lastDrawDrawerSig = '';
        return;
      case 'kbdToggleCase':
        this.keyboardUpper = !this.keyboardUpper;
        this._lastDrawDrawerSig = '';
        return;
      case 'kbdBackspace':
        this.keyboardText = (this.keyboardText || '').slice(0, -1);
        this._lastDrawDrawerSig = '';
        return;
      case 'kbdClear':
        this.keyboardText = '';
        this._lastDrawDrawerSig = '';
        return;
      case 'kbdConnect':
        if (this.onAction) this.onAction('connectServerUrl', this.keyboardText.trim());
        this.serverSubTab = 'presets';
        this._lastDrawDrawerSig = '';
        return;
      case 'seekFraction':
        if (this.onAction) this.onAction('seekFraction', localU);
        return;
      case 'recenter':
      case 'recenterUpright':
      case 'recenterLieDown': {
        const anchorPayload = this._anchorInitialized
          ? { anchorYawRad: this._anchorYawRad, anchorPitchRad: this._anchorPitchRad }
          : rect.payload;
        if (this.onAction) this.onAction(rect.action, anchorPayload);
        this.hideDock();
        return;
      }
      case 'setPostureMode':
        if (this.onAction) this.onAction('setPostureMode', rect.payload);
        this.hideDock();
        return;
      default:
        if (this.onAction) this.onAction(rect.action, rect.payload);
        return;
    }
  }

  _isDirectionOccludingClip(headPos, targetPos, metaState = {}) {
    const wc = metaState?.winCenterW;
    if (!wc || wc.length < 3 || !Number.isFinite(wc[0]) || !Number.isFinite(wc[1]) || !Number.isFinite(wc[2])) {
      return false;
    }
    const rx = (targetPos[0] - headPos[0]);
    const ry = (targetPos[1] - headPos[1]);
    const rz = (targetPos[2] - headPos[2]);
    const rLen = Math.hypot(rx, ry, rz);
    if (rLen < 1e-4) return false;
    const dx = rx / rLen;
    const dy = ry / rLen;
    const dz = rz / rLen;

    const halfW = Number.isFinite(Number(metaState.winHalfW)) && Number(metaState.winHalfW) > 0.05
      ? Number(metaState.winHalfW) : 0.45;
    const halfH = Number.isFinite(Number(metaState.winHalfH)) && Number(metaState.winHalfH) > 0.05
      ? Number(metaState.winHalfH) : 0.55;

    const wr = metaState.winRightW;
    const wu = metaState.winUpW;
    // Account for the folded dot's own angular visual radius (~0.055m at 0.66m -> ~4.8°) so even its
    // outer soft halo NEVER touches the clip window border!
    const dotRadiusM = 0.055;
    if (wr && wr.length >= 3 && wu && wu.length >= 3) {
      // Exact 3D ray-vs-oriented-window-rectangle test with dot angular radius + safety border
      const nx = wr[1] * wu[2] - wr[2] * wu[1];
      const ny = wr[2] * wu[0] - wr[0] * wu[2];
      const nz = wr[0] * wu[1] - wr[1] * wu[0];
      const denom = dx * nx + dy * ny + dz * nz;
      if (Math.abs(denom) > 1e-4) {
        const ox = wc[0] - headPos[0];
        const oy = wc[1] - headPos[1];
        const oz = wc[2] - headPos[2];
        const t = (ox * nx + oy * ny + oz * nz) / denom;
        if (t > 0.05) {
          const px = headPos[0] + dx * t - wc[0];
          const py = headPos[1] + dy * t - wc[1];
          const pz = headPos[2] + dz * t - wc[2];
          const lx = px * wr[0] + py * wr[1] + pz * wr[2];
          const ly = px * wu[0] + py * wu[1] + pz * wu[2];
          const dotPadM = (dotRadiusM / Math.max(0.25, rLen)) * t;
          if (Math.abs(lx) <= halfW * 1.14 + dotPadM && Math.abs(ly) <= halfH * 1.14 + dotPadM) {
            return true;
          }
        }
      }
      return false;
    }

    // Fallback when winRightW/winUpW aren't supplied: conservative cone around clip center + dot angular radius
    const cx = wc[0] - headPos[0];
    const cy = wc[1] - headPos[1];
    const cz = wc[2] - headPos[2];
    const cLen = Math.hypot(cx, cy, cz);
    if (cLen < 0.08) return false;
    const cosAng = (dx * cx + dy * cy + dz * cz) / cLen;
    const clipAng = Math.atan2(Math.hypot(halfW, halfH) * 1.10, cLen) + Math.atan2(dotRadiusM, Math.max(0.25, rLen));
    return cosAng > Math.cos(Math.min(Math.PI * 0.49, clipAng));
  }

  _computeFoldedDotReveal(headPos, headPitchDeg, st, metaState = {}) {
    if (!this._dockFolded || this._noticeMode) return 0.0;
    // Hard non-occlusion guard: NEVER show folded dot if its ray intersects the clip window!
    if (this._isDirectionOccludingClip(headPos, st.dockPos, metaState)) {
      return 0.0;
    }
    const foldedPitchDeg = this._foldedPitchRad * RAD2DEG;
    let rawT;
    if (foldedPitchDeg > -45) {
      // Supine / lying down mode: dot rests toward feet; reveal only when looking steeply down toward it
      const startDeg = foldedPitchDeg + 20;
      const fullDeg = foldedPitchDeg + 8;
      rawT = (startDeg - headPitchDeg) / Math.max(1e-3, startDeg - fullDeg);
    } else {
      // Upright / seated mode: hidden until user tilts head strongly downward (<= -48°, full at <= -60°)
      rawT = (FOLDED_DOT_REVEAL_START_DEG - headPitchDeg) / Math.max(1e-3, FOLDED_DOT_REVEAL_START_DEG - FOLDED_DOT_REVEAL_FULL_DEG);
    }
    const t = Math.max(0.0, Math.min(1.0, rawT));
    return t * t * (3.0 - 2.0 * t);
  }

  _computeFoldedTargetPitchRad(headPitchDeg) {
    // Upright / seated viewing (<= 45°): anchor minimal zero-text circular dot at foot/floor angle (-70°).
    // Supine / lying down (> 45°): anchor toward foot-of-bed (headPitch - 46°, capped at +38°).
    if (headPitchDeg > 45) {
      return Math.min(38, Math.max(FOLDED_BADGE_PITCH_DEG, headPitchDeg - FOLDED_BADGE_SUPINE_OFFSET_DEG)) * DEG2RAD;
    }
    return FOLDED_BADGE_PITCH_DEG * DEG2RAD;
  }

  _syncFoldedPose(headYawRad, headPitchDeg, dt, isHoveringFolded) {
    if (!this._foldedAnchorInit) {
      this._foldedYawRad = headYawRad;
      this._foldedPitchRad = this._computeFoldedTargetPitchRad(headPitchDeg);
      this._foldedAnchorInit = true;
      return;
    }
    const curFoldPitchDeg = this._foldedPitchRad * RAD2DEG;
    // When returning upright from supine posture (dot parked high > -55° while head is level -20°..+22°),
    // glide smoothly back down to -70° foot angle without getting snagged at eye level by hover!
    const returningUprightFromSupine = curFoldPitchDeg > (FOLDED_BADGE_PITCH_DEG + 15) && headPitchDeg <= 22 && headPitchDeg >= -20;
    if (!returningUprightFromSupine && (isHoveringFolded || headPitchDeg <= curFoldPitchDeg + 28)) {
      return;
    }
    // Gently keep folded foot-dot below viewer's current facing yaw when turning body/chair > 18°
    const yawDiff = wrapAngleRad(headYawRad - this._foldedYawRad);
    if (Math.abs(yawDiff) > 18 * DEG2RAD) {
      this._foldedYawRad = wrapAngleRad(this._foldedYawRad + yawDiff * Math.min(1, dt * 3.5));
    }
    // Adapt pitch smoothly between upright foot-view (-70°) and supine foot-of-bed view (~+34°)
    if (headPitchDeg >= 45) {
      const desired = this._computeFoldedTargetPitchRad(headPitchDeg);
      if (desired > this._foldedPitchRad || headPitchDeg >= curFoldPitchDeg + 42) {
        this._foldedPitchRad += (desired - this._foldedPitchRad) * Math.min(1, dt * 3.0);
      }
    } else if (headPitchDeg <= 22 && headPitchDeg >= -20) {
      const target = FOLDED_BADGE_PITCH_DEG * DEG2RAD;
      const speed = returningUprightFromSupine ? 5.5 : 3.0;
      this._foldedPitchRad += (target - this._foldedPitchRad) * Math.min(1, dt * speed);
    }
  }

  _syncNoticePose(headYawRad, headPitchDeg, dt) {
    const targetPitch = Math.max(-60, Math.min(55, headPitchDeg - NOTICE_PITCH_BELOW_DEG)) * DEG2RAD;
    if (!this._noticeInit) {
      this._noticeYawRad = headYawRad;
      this._noticePitchRad = targetPitch;
      this._noticeInit = true;
      return;
    }
    const k = Math.min(1, dt * 4.0);
    const yawDiff = wrapAngleRad(headYawRad - this._noticeYawRad);
    if (Math.abs(yawDiff) > 6 * DEG2RAD) this._noticeYawRad = wrapAngleRad(this._noticeYawRad + yawDiff * k);
    const pitchDiff = targetPitch - this._noticePitchRad;
    if (Math.abs(pitchDiff) > 5 * DEG2RAD) this._noticePitchRad += pitchDiff * k;
  }

  _redrawNotice() {
    const ctx = this.capsuleCtx;
    if (!ctx) return;
    ctx.setTransform(UI_CANVAS_SCALE, 0, 0, UI_CANVAS_SCALE, 0, 0);
    ctx.clearRect(0, 0, DOCK_W, DOCK_H);
    const text = truncText(this._toastText, 30);
    let font = 64;
    ctx.font = `700 ${font}px sans-serif`;
    let tw = ctx.measureText(text).width;
    while (tw > DOCK_W - 120 && font > 34) {
      font -= 4;
      ctx.font = `700 ${font}px sans-serif`;
      tw = ctx.measureText(text).width;
    }
    const w = Math.min(DOCK_W - 24, tw + 96);
    const h = Math.min(DOCK_H - 24, font + 64);
    const x = (DOCK_W - w) / 2;
    const y = (DOCK_H - h) / 2;
    roundRectPath(ctx, x, y, w, h, h / 2);
    ctx.fillStyle = 'rgba(10, 18, 32, 0.84)';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(147, 224, 255, 0.55)';
    ctx.stroke();
    ctx.fillStyle = '#f1f8ff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, DOCK_W / 2, DOCK_H / 2 + 2, DOCK_W - 100);
  }

  _computeRecenterBasis(yawRad, pitchRad) {
    const cy = Math.cos(yawRad);
    const sy = Math.sin(yawRad);
    const cp = Math.cos(pitchRad);
    const sp = Math.sin(pitchRad);
    const right = this._recRightScratch;
    const up = this._recUpScratch;
    const fwd = this._recFwdScratch;
    right[0] = cy;
    right[1] = 0;
    right[2] = -sy;
    up[0] = sy * sp;
    up[1] = cp;
    up[2] = cy * sp;
    fwd[0] = -sy * cp;
    fwd[1] = sp;
    fwd[2] = -cy * cp;
    eulerYawPitchToQuat(this._recQuatScratch, yawRad, pitchRad);
    return { right, up, fwd, quat: this._recQuatScratch };
  }

  _computeRecenterPitchRad(metaState = {}) {
    const minPitch = this._anchorPitchRad + 11 * DEG2RAD;
    const maxPitch = this._anchorPitchRad + 22 * DEG2RAD;
    let targetPitch = this._anchorPitchRad + 17 * DEG2RAD;
    const wc = metaState.winCenterW;
    const halfH = Number(metaState.winHalfH);
    if (wc && wc.length >= 3 && Number.isFinite(wc[0]) && Number.isFinite(wc[1]) && Number.isFinite(wc[2]) && Number.isFinite(halfH) && halfH > 0.05) {
      const dx = wc[0] - this._anchorPos[0];
      const dz = wc[2] - this._anchorPos[2];
      const horizDist = Math.hypot(dx, dz);
      if (horizDist > 0.25) {
        const videoYawRad = Math.atan2(-dx, -dz);
        const yawDiff = Math.abs(wrapAngleRad(this._anchorYawRad - videoYawRad));
        if (yawDiff < 38 * DEG2RAD) {
          const topY = wc[1] + halfH;
          const topEdgePitch = Math.atan2(topY - this._anchorPos[1], horizDist);
          targetPitch = topEdgePitch + 6.5 * DEG2RAD;
        }
      }
    }
    const clamped = Math.max(minPitch, Math.min(maxPitch, targetPitch));
    return Math.max(-70 * DEG2RAD, Math.min(82 * DEG2RAD, clamped));
  }

  _redrawRecenterIcon(hovered) {
    const ctx = this.recenterCtx;
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, RECENTER_W, RECENTER_H);

    const cx = RECENTER_W * 0.5;
    const cy = RECENTER_H * 0.5;
    const outerR = hovered ? 112 : 104;

    // Minimal frosted glass circle
    ctx.beginPath();
    ctx.arc(cx, cy, outerR, 0, Math.PI * 2);
    ctx.fillStyle = hovered ? 'rgba(14, 52, 84, 0.90)' : 'rgba(10, 18, 32, 0.80)';
    ctx.fill();
    ctx.lineWidth = hovered ? 6.0 : 4.0;
    ctx.strokeStyle = hovered ? 'rgba(125, 211, 252, 0.98)' : 'rgba(186, 230, 253, 0.62)';
    ctx.stroke();

    // Crisp concentric `◎` target glyph
    const glyphY = cy - 18;
    ctx.beginPath();
    ctx.arc(cx, glyphY, 34, 0, Math.PI * 2);
    ctx.lineWidth = 6.5;
    ctx.strokeStyle = hovered ? '#7dd3fc' : '#ffffff';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, glyphY, 11, 0, Math.PI * 2);
    ctx.fillStyle = hovered ? '#bae6fd' : '#ffffff';
    ctx.fill();

    // Tiny crisp `居中` caption
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = hovered ? '#e0f2fe' : 'rgba(241, 245, 249, 0.95)';
    ctx.font = '700 34px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText('居中', cx, cy + 54);
  }

  _applyDockSurfacePose(st, isExpanded, metaState = {}) {
    if (!isExpanded && this._noticeMode && this._noticeInit) {
      const nb = this._computePanelBasis(this._noticeYawRad, this._noticePitchRad);
      st.dockPos[0] = this._anchorPos[0] + nb.fwd[0] * DOCK_DIST_M;
      st.dockPos[1] = this._anchorPos[1] + nb.fwd[1] * DOCK_DIST_M;
      st.dockPos[2] = this._anchorPos[2] + nb.fwd[2] * DOCK_DIST_M;
      st.dockYawRad = this._noticeYawRad;
      st.dockPitchRad = this._noticePitchRad;
      st.dockQuat[0] = nb.quat[0];
      st.dockQuat[1] = nb.quat[1];
      st.dockQuat[2] = nb.quat[2];
      st.dockQuat[3] = nb.quat[3];
      st.dockScale = NOTICE_SCALE;
      st.dockHalfW = DOCK_HALF_W * NOTICE_SCALE;
      st.dockHalfH = DOCK_HALF_H * NOTICE_SCALE;
      return { right: nb.right, up: nb.up, fwd: nb.fwd, quat: nb.quat, yawRad: this._noticeYawRad, recBasis: null };
    }
    if (isExpanded) {
      const { right, up, fwd, quat } = this._computePanelBasis(this._anchorYawRad, this._anchorPitchRad);
      const dockUpOff = this.activePanel
        ? DOCK_WITH_DRAWER_OFFSET_Y
        : (this._dockBelowGaze ? DOCK_BELOW_GAZE_OFFSET_Y : DOCK_FORWARD_OFFSET_Y);
      st.dockPos[0] = this._anchorPos[0] + fwd[0] * DOCK_DIST_M + up[0] * dockUpOff;
      st.dockPos[1] = this._anchorPos[1] + fwd[1] * DOCK_DIST_M + up[1] * dockUpOff;
      st.dockPos[2] = this._anchorPos[2] + fwd[2] * DOCK_DIST_M + up[2] * dockUpOff;
      st.dockYawRad = this._anchorYawRad;
      st.dockPitchRad = this._anchorPitchRad;
      st.dockQuat[0] = quat[0];
      st.dockQuat[1] = quat[1];
      st.dockQuat[2] = quat[2];
      st.dockQuat[3] = quat[3];
      st.dockScale = 1.0;
      st.dockHalfW = DOCK_HALF_W;
      st.dockHalfH = DOCK_HALF_H;

      st.drawerPos[0] = this._anchorPos[0] + fwd[0] * DRAWER_DIST_M + up[0] * DRAWER_OFFSET_Y;
      st.drawerPos[1] = this._anchorPos[1] + fwd[1] * DRAWER_DIST_M + up[1] * DRAWER_OFFSET_Y;
      st.drawerPos[2] = this._anchorPos[2] + fwd[2] * DRAWER_DIST_M + up[2] * DRAWER_OFFSET_Y;
      st.drawerYawRad = this._anchorYawRad;
      st.drawerPitchRad = this._anchorPitchRad;
      st.drawerQuat[0] = quat[0];
      st.drawerQuat[1] = quat[1];
      st.drawerQuat[2] = quat[2];
      st.drawerQuat[3] = quat[3];

      // 3rd floating VR surface: strictly horizontal-centered at `_anchorYawRad` (0° left/right deviation!)
      // positioned comfortably just above top-center of the spatial video (clamped to [_anchorPitchRad+11°, +22°]).
      const recPitchRad = this._computeRecenterPitchRad(metaState);
      const recBasis = this._computeRecenterBasis(this._anchorYawRad, recPitchRad);
      st.recenterPos[0] = this._anchorPos[0] + recBasis.fwd[0] * RECENTER_DIST_M;
      st.recenterPos[1] = this._anchorPos[1] + recBasis.fwd[1] * RECENTER_DIST_M;
      st.recenterPos[2] = this._anchorPos[2] + recBasis.fwd[2] * RECENTER_DIST_M;
      st.recenterYawRad = this._anchorYawRad;
      st.recenterPitchRad = recPitchRad;
      st.recenterQuat[0] = recBasis.quat[0];
      st.recenterQuat[1] = recBasis.quat[1];
      st.recenterQuat[2] = recBasis.quat[2];
      st.recenterQuat[3] = recBasis.quat[3];
      st.recenterHalfW = RECENTER_HALF_W;
      st.recenterHalfH = RECENTER_HALF_H;

      return { right, up, fwd, quat, yawRad: this._anchorYawRad, recBasis };
    }

    const { right, up, fwd, quat } = this._computePanelBasis(this._foldedYawRad, this._foldedPitchRad);
    st.dockPos[0] = this._anchorPos[0] + fwd[0] * FOLDED_BADGE_DIST_M;
    st.dockPos[1] = this._anchorPos[1] + fwd[1] * FOLDED_BADGE_DIST_M;
    st.dockPos[2] = this._anchorPos[2] + fwd[2] * FOLDED_BADGE_DIST_M;
    st.dockYawRad = this._foldedYawRad;
    st.dockPitchRad = this._foldedPitchRad;
    st.dockQuat[0] = quat[0];
    st.dockQuat[1] = quat[1];
    st.dockQuat[2] = quat[2];
    st.dockQuat[3] = quat[3];
    st.dockScale = FOLDED_BADGE_SCALE;
    // Match canvas 4:1 aspect ratio exactly (dockHalfW / dockHalfH === DOCK_W / DOCK_H) so circular foot-dot is 1:1 round!
    st.dockHalfH = DOCK_HALF_H * FOLDED_BADGE_SCALE;
    st.dockHalfW = st.dockHalfH * (DOCK_W / DOCK_H);
    return { right, up, fwd, quat, yawRad: this._foldedYawRad, recBasis: null };
  }

  /**
   * Updates the world-stabilized 3D Dock + 6-Panel Spatial Drawer + Floating Recenter Icon & Gaze Reticle.
   * Summoned at the current viewing angle by 3 rapid consecutive nods; collapses to a compact
   * folded mini-badge in the leg-view area (-70° / supine foot-of-bed) after 3.0s without focus.
   */
  updateGaze(nowMs, dtSec, headPos, headForward, _legacyCapPos, _legacyCapHalfW, _legacyCapHalfH, metaState = {}) {
    const st = this.gazeState;
    st.textureDirty = false;
    st.drawerTextureDirty = false;
    st.recenterTextureDirty = false;

    if (!this.active || metaState.captureMode || this.touchPanelOpen) {
      st.visible = false;
      st.dockVisible = false;
      st.dockFolded = false;
      st.dockForcedVisible = false;
      st.dockScale = 1.0;
      st.drawerVisible = false;
      st.recenterVisible = false;
      st.capsuleAlpha = 0;
      st.drawerAlpha = 0;
      st.recenterAlpha = 0;
      st.reticleVisible = false;
      st.nodCount = 0;
      return st;
    }

    // Dwell, fades and idle timers run on wall time between calls so extra renders within one frame never speed them up.
    const prevGazeMs = this._lastGazeCallMs;
    this._lastGazeCallMs = nowMs;
    const dtClock = Number.isFinite(prevGazeMs) && prevGazeMs > 0 && nowMs >= prevGazeMs ? (nowMs - prevGazeMs) / 1000 : null;
    const dt = Math.min(0.1, Math.max(0, dtClock ?? (Number.isFinite(dtSec) ? dtSec : 1 / 60)));
    const headQuat = metaState.headQuat || [0, 0, 0, 1];
    const hx = headPos?.[0] || 0;
    const hy = headPos?.[1] || 0;
    const hz = headPos?.[2] || 0;
    const headYawRad = extractHorizontalYawRad(headQuat);
    const headPitchDeg = Math.asin(Math.max(-1, Math.min(1, Number(headForward?.[1]) || 0))) * RAD2DEG;

    const wasExpandedBeforeNod = Boolean(this._dockVisible || this.activePanel);
    if (!this._anchorInitialized || this._anchorPosCapturePending) {
      this._anchorPos[0] = hx;
      this._anchorPos[1] = hy;
      this._anchorPos[2] = hz;
      if (!this._anchorInitialized) {
        this._anchorYawRad = headYawRad;
        this._anchorPitchRad = Math.max(-82 * DEG2RAD, Math.min(82 * DEG2RAD, headPitchDeg * DEG2RAD));
        this._anchorInitialized = true;
      }
      this._anchorPosCapturePending = false;
    } else if (wasExpandedBeforeNod) {
      // Point 8 Zero-Jitter World-Lock: while expanded, apply 0.22m deadband + gentle EMA (tau=0.28s)
      // so normal head micro-jitter & looking around causes ZERO panel translation shaking!
      const dxA = hx - this._anchorPos[0];
      const dyA = hy - this._anchorPos[1];
      const dzA = hz - this._anchorPos[2];
      const distA = Math.hypot(dxA, dyA, dzA);
      if (distA > ANCHOR_POS_DEADBAND_M && dt > 0) {
        const excess = distA - ANCHOR_POS_DEADBAND_M;
        const alpha = 1.0 - Math.exp(-dt / ANCHOR_POS_EMA_TAU_SEC);
        const move = (excess * alpha) / distA;
        this._anchorPos[0] += dxA * move;
        this._anchorPos[1] += dyA * move;
        this._anchorPos[2] += dzA * move;
      }
    } else {
      // Folded state: keep foot-dot gently tracking viewer position
      this._anchorPos[0] = hx;
      this._anchorPos[1] = hy;
      this._anchorPos[2] = hz;
    }

    // Deliberate 3-rapid-nod current-view summon gesture with yaw/roll/slow/jitter rejection
    const nodRes = this._nodDetector.update(nowMs, headQuat, headForward);
    st.nodCount = nodRes.nodCount;
    if (nodRes.triggered) {
      this._dockVisible = true;
      this._dockFolded = false;
      this._dockBelowGaze = true;
      this._spawnLockPending = true;
      this._anchorPos[0] = hx;
      this._anchorPos[1] = hy;
      this._anchorPos[2] = hz;
      this._anchorYawRad = nodRes.anchorYawRad;
      this._anchorPitchRad = nodRes.anchorPitchRad;
      this._anchorInitialized = true;
      this._anchorPosCapturePending = false;
      this._lastWakeMs = nowMs;
      this._unfocusedMs = -FRESH_SUMMON_EXTRA_IDLE_MS;
      this._dwellSec = 0;
      this._repeatTimerSec = 0;
      this._hoveredTarget = null;
      this._firedLockedKey = null;
      this._dockHitRects = [];
      this._dockHitMode = null;
      this._lastDrawDockSig = '';
      this._lastDrawRecenterSig = '';
      this._playFeedbackSound('confirm');
      this.showToast('已在当前视角呼出面板 · 上方「◎ 居中」长盯对齐', 2600);
    }

    const isExpanded = Boolean(this._dockVisible || this.activePanel);
    this._dockFolded = !isExpanded;
    const toastActiveNow = Boolean(this._toastText) && nowMs < this._toastUntilMs;
    const hoveringFoldedPrev = this._hoveredTarget?.surface === 'dock' && this._hoveredTarget?.key === 'dock:expandFolded';
    const noticeMode = !isExpanded && toastActiveNow && !hoveringFoldedPrev;
    if (noticeMode !== Boolean(this._noticeMode)) {
      this._noticeMode = noticeMode;
      this._noticeInit = false;
      this._lastDrawDockSig = '';
      this._dockHitRects = [];
      this._dockHitMode = null;
    }

    if (this._dockFolded) {
      const hoveringFolded = this._hoveredTarget?.surface === 'dock' && this._hoveredTarget?.key === 'dock:expandFolded';
      this._syncFoldedPose(headYawRad, headPitchDeg, dt, hoveringFolded);
      if (noticeMode) this._syncNoticePose(headYawRad, headPitchDeg, dt);
    }

    const activeBasis = this._applyDockSurfacePose(st, isExpanded, metaState);
    const { right, up, fwd, quat, recBasis } = activeBasis;

    // Ensure hit rects match active surface mode (full dock vs folded leg-view badge) before raycasting
    if (isExpanded) {
      if (this._dockHitMode !== 'full' || this._dockHitRects.length === 0) {
        this._buildDockLayout(metaState, nowMs);
      }
      if (this.activePanel && this._drawerHitRects.length === 0) {
        this._buildDrawerLayout(metaState);
      }
    } else if (noticeMode) {
      this._dockHitRects = [];
      this._dockHitMode = 'notice';
    } else if (this._dockHitMode !== 'folded' || this._dockHitRects.length === 0) {
      this._buildFoldedBadgeLayout();
    }

    let hitInfo = null;
    let hitSurface = null;
    let hitQuat = quat;
    let hitYawRad = activeBasis.yawRad;
    const prevKey = this._hoveredTarget?.key || null;

    if (isExpanded && this.activePanel) {
      const drwHit = this._raycastAnchoredPlane(
        headPos,
        headForward,
        st.drawerPos,
        right,
        up,
        fwd,
        DRAWER_HALF_W,
        DRAWER_HALF_H,
        DRAWER_W,
        DRAWER_H,
        this._drawerHitRects,
        this._hoveredTarget?.surface === 'drawer' ? prevKey : null,
        false
      );
      if (drwHit) {
        hitInfo = drwHit;
        hitSurface = 'drawer';
      }
    }

    // Raycast 3rd surface: floating centered-above-video Recenter icon (`recenter:icon`)
    if (!hitInfo && isExpanded && recBasis) {
      const recHit = this._raycastAnchoredPlane(
        headPos,
        headForward,
        st.recenterPos,
        recBasis.right,
        recBasis.up,
        recBasis.fwd,
        RECENTER_HALF_W,
        RECENTER_HALF_H,
        RECENTER_W,
        RECENTER_H,
        this._recenterHitRects,
        this._hoveredTarget?.surface === 'recenter' ? prevKey : null,
        true
      );
      if (recHit) {
        hitInfo = recHit;
        hitSurface = 'recenter';
        hitQuat = recBasis.quat;
        hitYawRad = this._anchorYawRad;
      }
    }

    const foldedReveal = this._computeFoldedDotReveal(headPos, headPitchDeg, st, metaState);

    if (!hitInfo && (isExpanded || (this._dockFolded && !noticeMode && foldedReveal > 0.02))) {
      const dockHit = this._raycastAnchoredPlane(
        headPos,
        headForward,
        st.dockPos,
        right,
        up,
        fwd,
        st.dockHalfW,
        st.dockHalfH,
        DOCK_W,
        DOCK_H,
        this._dockHitRects,
        this._hoveredTarget?.surface === 'dock' ? prevKey : null,
        this._dockFolded
      );
      if (dockHit) {
        hitInfo = dockHit;
        hitSurface = 'dock';
      }
    }

    if (hitInfo) {
      this._lastWakeMs = nowMs;
      this._unfocusedMs = 0;
      st.reticleVisible = true;
      st.reticleX = hitInfo.reticleX;
      st.reticleY = hitInfo.reticleY;
      st.reticleZ = hitInfo.reticleZ;
      st.reticleYawRad = hitYawRad;
      st.reticleQuat[0] = hitQuat[0];
      st.reticleQuat[1] = hitQuat[1];
      st.reticleQuat[2] = hitQuat[2];
      st.reticleQuat[3] = hitQuat[3];
      st.reticleAlpha = 0.96;
    } else {
      if (this._dockVisible || this.activePanel) {
        this._unfocusedMs += dt * 1000;
      } else {
        this._unfocusedMs = 0;
      }
      st.reticleVisible = false;
      st.reticleAlpha = 0.0;
    }

    if (this._spawnLockPending) {
      this._spawnLockPending = false;
      if (isExpanded && hitInfo?.hitRect) {
        this._firedLockedKey = hitInfo.hitRect.key;
        if (hitInfo.hitRect.isSeekBar) this._lastSeekFireU = hitInfo.localU;
      }
    }

    const newRect = hitInfo?.hitRect || null;
    const newKey = newRect ? newRect.key : null;
    const baseDwellSec = this.calib.gazeDwellSec || 1.2;

    if (newKey !== prevKey) {
      this._hoveredTarget = newRect
        ? { surface: hitSurface, key: newKey, rect: newRect, localU: hitInfo.localU }
        : null;
      this._dwellSec = 0;
      this._repeatTimerSec = 0;
      if (this._firedLockedKey && newKey !== this._firedLockedKey) {
        this._firedLockedKey = null;
      }
      if (newRect) {
        this._playFeedbackSound('hover');
      }
    } else if (newRect) {
      this._hoveredTarget.localU = hitInfo.localU;
      this._hoveredTarget.rect = newRect;
      const isTransportStepper = newRect.action === 'seekDelta' || newRect.action === 'volumeDelta';
      const requiredDwell = Number.isFinite(newRect.dwellSec)
        ? (newRect.confirmLong ? newRect.dwellSec : Math.min(newRect.dwellSec, baseDwellSec))
        : (newRect.confirmLong
          ? baseDwellSec * 1.75
          : (newRect.repeat && !isTransportStepper ? Math.max(0.55, baseDwellSec * 0.72) : baseDwellSec));

      if (this._firedLockedKey === newKey) {
        if (newRect.isSeekBar && Math.abs(hitInfo.localU - this._lastSeekFireU) > 0.06) {
          // Allow scrubbing along the seek bar when gaze moves cleanly to a new timestamp
          this._firedLockedKey = null;
          this._dwellSec = 0;
        } else {
          // Single-fire toggle lock: wait until gaze leaves button before allowing re-trigger
          this._dwellSec = 0;
        }
      } else if (newRect.repeat && this._repeatTimerSec > 0) {
        this._repeatTimerSec -= dt;
        if (this._repeatTimerSec <= 0) {
          this._repeatTimerSec = 0.28;
          this._triggerHitRect(newRect, hitInfo.localU);
        }
      } else {
        this._dwellSec += dt;
        if (this._dwellSec >= requiredDwell) {
          this._dwellSec = 0;
          if (newRect.repeat) {
            this._repeatTimerSec = 0.30;
          } else {
            this._firedLockedKey = newKey;
            if (newRect.isSeekBar) this._lastSeekFireU = hitInfo.localU;
          }
          this._triggerHitRect(newRect, hitInfo.localU);
        }
      }
    } else {
      this._dwellSec = 0;
      this._repeatTimerSec = 0;
      this._firedLockedKey = null;
    }

    // Idle auto-fold: move BOTH Dock & any open Drawer down to leg-view folded mini-badge after 3.0s without gaze focus!
    if ((this._dockVisible || this.activePanel) && !hitInfo && this._unfocusedMs >= IDLE_HIDE_MS) {
      this.hideDock();
    }

    // If state transitioned between expanded <-> folded during this frame, immediately update world pose & hit rects
    const nowExpanded = Boolean(this._dockVisible || this.activePanel);
    this._dockFolded = !nowExpanded;
    if (nowExpanded !== isExpanded) {
      if (this._dockFolded) {
        this._syncFoldedPose(headYawRad, headPitchDeg, dt, false);
        this._buildFoldedBadgeLayout();
        st.reticleVisible = false;
        st.reticleAlpha = 0.0;
        st.recenterAlpha = 0.0;
      } else {
        this._buildDockLayout(metaState, nowMs);
      }
      this._applyDockSurfacePose(st, nowExpanded, metaState);
    }

    const foldedRevealNow = this._computeFoldedDotReveal(headPos, headPitchDeg, st, metaState);
    const hoveringFoldedNow = this._dockFolded
      && foldedRevealNow > 0.02
      && this._hoveredTarget?.surface === 'dock'
      && this._hoveredTarget?.key === 'dock:expandFolded';
    const foldedAlpha = foldedRevealNow <= 0.005
      ? FOLDED_BADGE_REST_ALPHA
      : (hoveringFoldedNow
          ? FOLDED_BADGE_HOVER_ALPHA * foldedRevealNow
          : FOLDED_BADGE_REVEAL_ALPHA * foldedRevealNow);
    const targetDockAlpha = nowExpanded
      ? 1.0
      : (this._noticeMode ? NOTICE_ALPHA : foldedAlpha);
    const fadeSpeed = targetDockAlpha > st.capsuleAlpha ? 6.5 : 5.8;
    if (foldedRevealNow <= 0.005 && !nowExpanded && !this._noticeMode && st.capsuleAlpha <= 0.08) {
      // Immediate clean hide when looking up or toward clip so zero residual ghost dot overlaps video!
      st.capsuleAlpha = 0.0;
    } else if (st.capsuleAlpha < targetDockAlpha) {
      st.capsuleAlpha = Math.min(targetDockAlpha, st.capsuleAlpha + dt * fadeSpeed);
    } else if (st.capsuleAlpha > targetDockAlpha) {
      st.capsuleAlpha = Math.max(targetDockAlpha, st.capsuleAlpha - dt * fadeSpeed);
    }

    const targetDrawerAlpha = this.activePanel ? 1.0 : 0.0;
    if (st.drawerAlpha < targetDrawerAlpha) {
      st.drawerAlpha = Math.min(targetDrawerAlpha, st.drawerAlpha + dt * 7.0);
    } else if (st.drawerAlpha > targetDrawerAlpha) {
      st.drawerAlpha = Math.max(targetDrawerAlpha, st.drawerAlpha - dt * 7.0);
    }

    // 3rd floating Recenter surface: visible whenever expanded, hidden immediately when folded or after firing
    const targetRecenterAlpha = nowExpanded ? 0.96 : 0.0;
    if (!nowExpanded) {
      st.recenterAlpha = 0.0;
    } else if (st.recenterAlpha < targetRecenterAlpha) {
      const minStep = st.recenterAlpha <= 0.005 ? 0.24 : 0.0;
      st.recenterAlpha = Math.min(targetRecenterAlpha, Math.max(minStep, st.recenterAlpha + dt * 8.0));
    } else if (st.recenterAlpha > targetRecenterAlpha) {
      st.recenterAlpha = Math.max(targetRecenterAlpha, st.recenterAlpha - dt * 8.0);
    }

    st.dockVisible = st.capsuleAlpha > 0.005;
    st.dockFolded = this._dockFolded;
    st.drawerVisible = st.drawerAlpha > 0.005;
    st.recenterVisible = nowExpanded && st.recenterAlpha > 0.005;
    st.visible = st.dockVisible || st.drawerVisible || st.recenterVisible;
    st.dockForcedVisible = nowExpanded;

    const activeRect = this._hoveredTarget?.rect || null;
    const effReq = activeRect
      ? (Number.isFinite(activeRect.dwellSec)
        ? (activeRect.confirmLong ? activeRect.dwellSec : Math.min(activeRect.dwellSec, baseDwellSec))
        : (activeRect.confirmLong
          ? baseDwellSec * 1.75
          : (activeRect.repeat ? Math.max(0.55, baseDwellSec * 0.72) : baseDwellSec)))
      : baseDwellSec;
    st.reticleWarn = Boolean(activeRect?.confirmLong);
    if (activeRect && activeRect.repeat && this._repeatTimerSec > 0) {
      st.dwellProgress = Math.max(0.15, Math.min(1.0, 1.0 - this._repeatTimerSec / 0.30));
    } else {
      st.dwellProgress = activeRect && this._firedLockedKey !== activeRect.key
        ? Math.min(1.0, this._dwellSec / Math.max(0.1, effReq))
        : 0.0;
    }

    // On-demand redraw of Dock / Folded Badge Canvas2D (ZERO FPS & ZERO dwellBucket churn — GPU reticle animates dwell at 60fps!)
    if (st.dockVisible) {
      const timeSecInt = Math.floor(Number(metaState.currentTimeSec) || 0);
      const toastActive = this._toastText && nowMs < this._toastUntilMs ? this._toastText : '';
      const seekU = this._hoveredTarget?.key === 'dock:seekBar' ? Math.round((this._hoveredTarget.localU || 0) * 40) : -1;
      const dockSig = [
        this._noticeMode && this._dockFolded ? 'notice' : (this._dockFolded ? 'folded' : 'full'),
        this._hoveredTarget?.surface === 'dock' ? this._hoveredTarget.key : '',
        seekU,
        this.activePanel || '',
        Boolean(metaState.playing),
        Boolean(metaState.muted),
        Boolean(metaState.hasAudio),
        timeSecInt,
        Math.floor(Number(metaState.durationSec) || 0),
        metaState.clipId || '',
        Array.isArray(metaState.clips) ? metaState.clips.length : 0,
        Array.isArray(metaState.bulletMoments) ? metaState.bulletMoments.length : 0,
        Boolean(metaState.usingMobileStream),
        Boolean(metaState.bulletActive),
        Boolean(metaState.immersiveTheater),
        Boolean(metaState.videoBgRemoved),
        Number(metaState.playbackRate ?? 1.0).toFixed(2),
        metaState.envLabel || '',
        metaState.poseLabel || metaState.poseSource || '',
        this.calib.gazeDwellSec,
        toastActive,
      ].join('|');
      if (dockSig !== this._lastDrawDockSig) {
        this._lastDrawDockSig = dockSig;
        if (this._dockFolded && this._noticeMode) {
          this._redrawNotice();
        } else if (this._dockFolded) {
          this._redrawFoldedBadge(metaState, nowMs);
        } else {
          this._redrawDock(metaState, nowMs);
        }
        st.textureDirty = true;
      }
    }

    // On-demand redraw of Floating Drawer Canvas2D (ZERO dwellBucket churn — GPU reticle animates dwell at 60fps!)
    if (st.drawerVisible && this.activePanel) {
      const drwSig = [
        this.activePanel,
        this.serverSubTab,
        this.calibSubTab,
        this.clipsPage,
        this.bulletPage,
        this.envsPage,
        this._thumbRevision,
        this._hoveredTarget?.surface === 'drawer' ? this._hoveredTarget.key : '',
        metaState.clipId || '',
        (metaState.clips || []).length,
        metaState.envId || '',
        this.activePanel === 'envs' ? this._getEnvCatalog(metaState).map((e) => `${e.id}:${e.label}`).join(',') : '',
        metaState.qualityPreference || 'auto',
        Boolean(metaState.usingMobileStream),
        Boolean(metaState.immersiveTheater),
        Boolean(metaState.videoBgRemoved),
        Number(metaState.playbackRate ?? 1.0).toFixed(2),
        Boolean(metaState.replayActive),
        metaState.trackingMode || '',
        Boolean(metaState.hdrCapable),
        Boolean(metaState.hdrEnabled),
        Boolean(metaState.hasHdrStream),
        Boolean(metaState.bulletActive),
        metaState.bulletPlacementMode || '',
        metaState.bulletMomentId || '',
        Boolean(metaState.bulletOrbitActive),
        metaState.bulletYawDeg ?? 0,
        metaState.bulletScale ?? 1,
        JSON.stringify(this.calib),
        JSON.stringify(metaState.placementPose || null),
        metaState.orientationMode || '',
        this.keyboardText,
        this.keyboardUpper,
        metaState.serverBaseUrl || '',
        metaState.serverStatusText || '',
        (metaState.serverPresets || []).length,
        metaState.diagInfo?.probeStatus || '',
        metaState.diagInfo?.surfaceMode || '',
        metaState.diagInfo?.bundleStatus || '',
        metaState.diagInfo?.otaActionHint || '',
        metaState.tokenSyncSummary || '',
        metaState.tokenSyncStatus?.state || '',
      ].join('|');
      if (drwSig !== this._lastDrawDrawerSig) {
        this._lastDrawDrawerSig = drwSig;
        this._redrawDrawer(metaState);
        st.drawerTextureDirty = true;
      }
    }

    // On-demand redraw of 3rd surface (Floating Recenter Icon, 256x256, zero dwellBucket churn!)
    if (st.recenterVisible) {
      const recHovered = this._hoveredTarget?.surface === 'recenter' && this._hoveredTarget?.key === 'recenter:icon';
      const recSig = recHovered ? 'hov' : 'idle';
      if (recSig !== this._lastDrawRecenterSig) {
        this._lastDrawRecenterSig = recSig;
        this._redrawRecenterIcon(recHovered);
        st.recenterTextureDirty = true;
      }
    }

    return st;
  }
}
