/**
 * 4DGS Client Self-Check Math Evaluators & Guided Overlay (`client/src/bench/selfCheck.js`).
 * Chrome 80+ / Android WebView / iOS WKWebView / Node ESM compatible.
 *
 * Pure evaluators (unit-testable in Node):
 *  - isHealthyArcoreTrackingState(rawState) : ARCore valid tracking state predicate
 *  - evaluateRuler20cm(samples)             : VR 6DoF 20cm ruler calibration (|errorPct| <= 10%)
 *  - evaluateStaticDrift60s(samples)        : VR 6DoF 60s static drift (maxDriftCm <= 1.0cm + valid tracking gate)
 *  - evaluateArcoreMotion6Dof(samples)      : ARCore slow pan & head-turn continuity + high-freq jitter gate
 *  - evaluateMonoFaceDirection(segs)        : Handheld L/R/U/D/Near/Far signed direction + cross-axis <= 0.35
 *
 * Interactive / Automated Overlay:
 *  - openClientSelfCheck(app, options)
 */

import { blobToBase64Chunked } from './recorder.js';

export const MONO_FACE_DIRECTIONS = Object.freeze([
  Object.freeze({ id: 'left', aliases: ['left', 'head_left', 'l'], titleZh: '向左移 (L)', instructionZh: '手机拿稳，头向左平移 ≥ 4cm 并保持', axis: 'x', sign: -1, minAmpM: 0.015 }),
  Object.freeze({ id: 'right', aliases: ['right', 'head_right', 'r'], titleZh: '向右移 (R)', instructionZh: '手机拿稳，头向右平移 ≥ 4cm 并保持', axis: 'x', sign: 1, minAmpM: 0.015 }),
  Object.freeze({ id: 'up', aliases: ['up', 'head_up', 'u'], titleZh: '向上移 (U)', instructionZh: '手机拿稳，头向上抬升 ≥ 4cm 并保持', axis: 'y', sign: 1, minAmpM: 0.015 }),
  Object.freeze({ id: 'down', aliases: ['down', 'head_down', 'd'], titleZh: '向下移 (D)', instructionZh: '手机拿稳，头向下降低 ≥ 4cm 并保持', axis: 'y', sign: -1, minAmpM: 0.015 }),
  Object.freeze({ id: 'near', aliases: ['near', 'closer', 'in'], titleZh: '靠近屏幕 (Near)', instructionZh: '手机拿稳，头靠近屏幕 ≥ 5cm 并保持', axis: 'z', sign: -1, minAmpM: 0.015 }),
  Object.freeze({ id: 'far', aliases: ['far', 'farther', 'out'], titleZh: '远离屏幕 (Far)', instructionZh: '手机拿稳，头远离屏幕后仰 ≥ 5cm 并保持', axis: 'z', sign: 1, minAmpM: 0.015 })
]);

function roundNum(val, digits) {
  if (!Number.isFinite(val)) return null;
  const p = Math.pow(10, digits === undefined ? 3 : digits);
  return Math.round(val * p) / p;
}

function extractVec3(sample) {
  if (!sample) return null;
  const src = sample.posePosition || sample.position || sample.eyePose || sample.unclampedEyePose || sample;
  if (Array.isArray(src) && src.length >= 3) {
    const x = Number(src[0]);
    const y = Number(src[1]);
    const z = Number(src[2]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return { x, y, z };
    }
    return null;
  }
  if (src && typeof src === 'object') {
    const x = Number(src.x);
    const y = Number(src.y);
    const z = Number(src.z);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return { x, y, z };
    }
  }
  return null;
}

/**
 * Returns true iff rawState represents an active, healthy ARCore/6DoF tracking state.
 * Rejects `paused`, `insufficient_features`, `stopped`, `initializing`, `lost`,
 * `limited`, `unknown`, `idle`, `face_lost`, etc.
 */
export function isHealthyArcoreTrackingState(rawState) {
  if (rawState === undefined || rawState === null) return false;
  const state = String(rawState).trim();
  if (!state) return false;
  return /^(tracking|normal|replaying)$/i.test(state);
}

function normalizeTrackingFailureReason(rawReason) {
  if (rawReason === undefined || rawReason === null) return '';
  const reason = String(rawReason).trim();
  if (!reason || /^(none|ok|null|undefined)$/i.test(reason)) return '';
  return reason.toLowerCase();
}

function extractQuat(sample) {
  if (!sample || typeof sample !== 'object') return null;
  const src = sample.poseOrientation || sample.orientation || sample.headQuat || sample.quat;
  if (Array.isArray(src) && src.length >= 4) {
    const x = Number(src[0]);
    const y = Number(src[1]);
    const z = Number(src[2]);
    const w = Number(src[3]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && Number.isFinite(w)) {
      const n = Math.hypot(x, y, z, w);
      if (n > 1e-8) return { x: x / n, y: y / n, z: z / n, w: w / n };
    }
    return null;
  }
  if (src && typeof src === 'object') {
    const x = Number(src.x);
    const y = Number(src.y);
    const z = Number(src.z);
    const w = Number(src.w);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && Number.isFinite(w)) {
      const n = Math.hypot(x, y, z, w);
      if (n > 1e-8) return { x: x / n, y: y / n, z: z / n, w: w / n };
    }
  }
  return null;
}

function quatAngleDeg(a, b) {
  const dot = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w);
  return 2 * Math.acos(Math.min(1, Math.max(0, dot))) * (180 / Math.PI);
}

function quatMulConjLeft(a, b) {
  let bx = b.x;
  let by = b.y;
  let bz = b.z;
  let bw = b.w;
  const dot = a.x * bx + a.y * by + a.z * bz + a.w * bw;
  if (dot < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  return {
    x: a.w * bx - a.x * bw - a.y * bz + a.z * by,
    y: a.w * by + a.x * bz - a.y * bw - a.z * bx,
    z: a.w * bz - a.x * by + a.y * bx - a.z * bw,
    w: a.w * bw + a.x * bx + a.y * by + a.z * bz
  };
}

function quatToRotVecDeg(dq) {
  const sinHalf = Math.hypot(dq.x, dq.y, dq.z);
  const cosHalf = Math.min(1, Math.max(-1, dq.w));
  if (sinHalf < 1e-9) {
    const k = 2 * (180 / Math.PI);
    return { x: dq.x * k, y: dq.y * k, z: dq.z * k };
  }
  const angleDeg = 2 * Math.atan2(sinHalf, cosHalf) * (180 / Math.PI);
  const scale = angleDeg / sinHalf;
  return { x: dq.x * scale, y: dq.y * scale, z: dq.z * scale };
}

function normalizeSamples(rawSamples) {
  if (!Array.isArray(rawSamples)) return [];
  const out = [];
  let firstT = null;
  for (let i = 0; i < rawSamples.length; i++) {
    const s = rawSamples[i];
    const vec = extractVec3(s);
    if (!vec) continue;
    const rawRel = s && s.relMs !== undefined ? Number(s.relMs) : NaN;
    const rawT = s && s.tMs !== undefined
      ? Number(s.tMs)
      : (s && s.t !== undefined ? Number(s.t) : NaN);
    let relMs;
    if (Number.isFinite(rawRel)) {
      relMs = rawRel;
    } else if (Number.isFinite(rawT)) {
      if (firstT === null) firstT = rawT;
      relMs = rawT - firstT;
    } else {
      relMs = i * (1000 / 30);
    }
    const rawState = s && s.trackingState !== undefined && s.trackingState !== null
      ? String(s.trackingState).trim()
      : '';
    const failureReason = normalizeTrackingFailureReason(
      s && (s.trackingFailureReason !== undefined ? s.trackingFailureReason : s.failureReason)
    );
    const hasTrackingMeta = Boolean(rawState || failureReason);
    let healthy = true;
    if (hasTrackingMeta) {
      if (failureReason) {
        healthy = false;
      } else {
        healthy = isHealthyArcoreTrackingState(rawState);
      }
    }
    out.push({
      index: out.length,
      relMs,
      x: vec.x,
      y: vec.y,
      z: vec.z,
      quat: extractQuat(s),
      trackingState: rawState,
      trackingFailureReason: failureReason,
      hasTrackingMeta,
      healthy
    });
  }
  return out;
}

function analyzeTrackingMetadata(pts, opts) {
  const minValidTrackingRatio = Number.isFinite(Number(opts && opts.minValidTrackingRatio))
    ? Number(opts.minValidTrackingRatio)
    : 0.90;
  const requireTrackingState = Boolean(opts && opts.requireTrackingState === true);

  const trackingStateBreakdown = {};
  const failureReasonBreakdown = {};
  let trackingStateObservedCount = 0;

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.hasTrackingMeta) {
      trackingStateObservedCount += 1;
      const stateKey = p.trackingState
        ? p.trackingState.toLowerCase()
        : p.trackingFailureReason;
      trackingStateBreakdown[stateKey] = (trackingStateBreakdown[stateKey] || 0) + 1;
      if (p.trackingFailureReason) {
        failureReasonBreakdown[p.trackingFailureReason] =
          (failureReasonBreakdown[p.trackingFailureReason] || 0) + 1;
      }
    }
  }

  const trackingStateObserved = trackingStateObservedCount > 0;
  let healthyPts;
  if (trackingStateObserved) {
    healthyPts = pts.filter(function (p) { return p.hasTrackingMeta && p.healthy; });
  } else if (requireTrackingState) {
    healthyPts = [];
  } else {
    healthyPts = pts.slice();
  }

  const healthySampleCount = healthyPts.length;
  const validTrackingRatio = pts.length > 0 ? (healthySampleCount / pts.length) : 0;

  return {
    minValidTrackingRatio,
    requireTrackingState,
    trackingStateObserved,
    trackingStateObservedCount,
    trackingStateBreakdown,
    failureReasonBreakdown,
    healthyPts,
    healthySampleCount,
    validTrackingRatio
  };
}

function averageVec3(points) {
  if (!points || points.length === 0) return { x: 0, y: 0, z: 0 };
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 0; i < points.length; i++) {
    sx += points[i].x;
    sy += points[i].y;
    sz += points[i].z;
  }
  const n = points.length;
  return { x: sx / n, y: sy / n, z: sz / n };
}

function dist3M(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Pure math evaluator for VR 6DoF 20cm ruler calibration.
 * Measures net 3D Euclidean translation from initial baseline to peak hold window.
 * Pass criterion: |errorPct| <= 10.0%.
 */
export function evaluateRuler20cm(samples, options) {
  const opts = options || {};
  const targetCm = Number.isFinite(Number(opts.targetCm)) ? Number(opts.targetCm) : 20.0;
  const maxAllowedErrorPct = Number.isFinite(Number(opts.maxErrorPct)) ? Number(opts.maxErrorPct) : 10.0;
  const baselineMs = Number.isFinite(Number(opts.baselineMs)) ? Number(opts.baselineMs) : 1000;
  const holdWindowHalfMs = Number.isFinite(Number(opts.holdWindowHalfMs)) ? Number(opts.holdWindowHalfMs) : 250;
  const minSamples = Number.isFinite(Number(opts.minSamples)) ? Number(opts.minSamples) : 3;

  const pts = normalizeSamples(samples);
  if (pts.length < minSamples) {
    return {
      testId: 'ruler20cm',
      sampleCount: pts.length,
      targetCm,
      baselineM: null,
      peakM: null,
      netVecCm: null,
      measuredCm: 0,
      errorCm: roundNum(-targetCm, 3),
      errorPct: -100,
      absErrorPct: 100,
      maxAllowedErrorPct,
      pass: false
    };
  }

  // Start baseline window: initial baselineMs (or first ~15% capped to [1..15])
  const startRel = pts[0].relMs;
  const totalSpanMs = pts[pts.length - 1].relMs - startRel;
  let basePts = [];
  if (totalSpanMs > baselineMs * 1.5) {
    basePts = pts.filter(function (p) { return (p.relMs - startRel) <= baselineMs; });
  }
  if (basePts.length < 2) {
    const take = Math.max(1, Math.min(10, Math.floor(pts.length * 0.15) || 1));
    basePts = pts.slice(0, take);
  }
  const baseline = averageVec3(basePts);

  // Use sliding hold-window average around each sample so a single-frame outlier spike cannot game peak
  let bestHoldVec = null;
  let bestHoldDistM = -1;
  let bestPeakRelMs = 0;

  for (let i = 0; i < pts.length; i++) {
    const centerT = pts[i].relMs;
    const win = [];
    for (let j = 0; j < pts.length; j++) {
      if (Math.abs(pts[j].relMs - centerT) <= holdWindowHalfMs) {
        win.push(pts[j]);
      }
    }
    // If timestamps are sparse and window only captured 1 point while we have >= 5 points, include immediate neighbors
    const effectiveWin = win.length >= 2 || pts.length < 5
      ? win
      : pts.slice(Math.max(0, i - 1), Math.min(pts.length, i + 2));
    const avg = averageVec3(effectiveWin);
    const dM = dist3M(avg, baseline);
    if (dM > bestHoldDistM) {
      bestHoldDistM = dM;
      bestHoldVec = avg;
      bestPeakRelMs = centerT;
    }
  }

  const peak = bestHoldVec || baseline;
  const dx = peak.x - baseline.x;
  const dy = peak.y - baseline.y;
  const dz = peak.z - baseline.z;
  const measuredCm = Math.sqrt(dx * dx + dy * dy + dz * dz) * 100;
  const errorCm = measuredCm - targetCm;
  const errorPct = ((measuredCm - targetCm) / targetCm) * 100;
  const absErrorPct = Math.abs(errorPct);
  const pass = absErrorPct <= maxAllowedErrorPct;

  return {
    testId: 'ruler20cm',
    sampleCount: pts.length,
    targetCm,
    peakRelMs: roundNum(bestPeakRelMs, 1),
    baselineM: { x: roundNum(baseline.x, 5), y: roundNum(baseline.y, 5), z: roundNum(baseline.z, 5) },
    peakM: { x: roundNum(peak.x, 5), y: roundNum(peak.y, 5), z: roundNum(peak.z, 5) },
    netVecCm: { x: roundNum(dx * 100, 3), y: roundNum(dy * 100, 3), z: roundNum(dz * 100, 3) },
    measuredCm: roundNum(measuredCm, 3),
    errorCm: roundNum(errorCm, 3),
    errorPct: roundNum(errorPct, 3),
    absErrorPct: roundNum(absErrorPct, 3),
    maxAllowedErrorPct,
    pass
  };
}

/**
 * Finds the end index of the first continuous uninterrupted healthy tracking streak
 * lasting at least `minStableTrackingMs`. Returns `{ completed, endIndex, waitSec, stableSec, maxDriftCm, sampleCount }`.
 */
function findConvergenceSegment(pts, minStableTrackingMs) {
  if (!pts.length || !(minStableTrackingMs > 0)) {
    return {
      completed: true,
      endIndex: -1,
      waitSec: 0,
      stableSec: 0,
      maxDriftCm: 0,
      sampleCount: 0
    };
  }
  const t0 = pts[0].relMs;
  let streakStartMs = -1;
  let streakOrigin = null;
  let streakMaxDriftCm = 0;
  let overallOrigin = null;
  let overallMaxDriftCm = 0;
  let longestStreakMs = 0;

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const isHealthy = p.hasTrackingMeta ? p.healthy : true;
    if (!isHealthy) {
      streakStartMs = -1;
      streakOrigin = null;
      streakMaxDriftCm = 0;
      continue;
    }
    if (!overallOrigin) overallOrigin = p;
    const dAll = dist3M(p, overallOrigin) * 100;
    if (dAll > overallMaxDriftCm) overallMaxDriftCm = dAll;

    if (streakStartMs < 0) {
      streakStartMs = p.relMs;
      streakOrigin = p;
      streakMaxDriftCm = 0;
    } else {
      const dStreak = dist3M(p, streakOrigin) * 100;
      if (dStreak > streakMaxDriftCm) streakMaxDriftCm = dStreak;
    }
    const streakMs = Math.max(0, p.relMs - streakStartMs);
    if (streakMs > longestStreakMs) longestStreakMs = streakMs;

    if (streakMs >= minStableTrackingMs) {
      return {
        completed: true,
        endIndex: i,
        waitSec: Math.max(0, (p.relMs - t0) / 1000),
        stableSec: streakMs / 1000,
        maxDriftCm: Math.max(overallMaxDriftCm, streakMaxDriftCm),
        sampleCount: i + 1
      };
    }
  }

  return {
    completed: false,
    endIndex: pts.length - 1,
    waitSec: Math.max(0, (pts[pts.length - 1].relMs - t0) / 1000),
    stableSec: longestStreakMs / 1000,
    maxDriftCm: overallOrigin ? overallMaxDriftCm : null,
    sampleCount: pts.length
  };
}

function summarizeConvergenceSamples(rawConvSamples, opts) {
  const convPts = normalizeSamples(rawConvSamples || []);
  const explicitWaitSec = Number.isFinite(Number(opts && opts.convergenceWaitSec))
    ? Number(opts.convergenceWaitSec)
    : null;
  const explicitStableSec = Number.isFinite(Number(opts && opts.convergenceStableSec))
    ? Number(opts.convergenceStableSec)
    : null;
  const explicitCompleted = opts && opts.convergenceCompleted !== undefined
    ? Boolean(opts.convergenceCompleted)
    : null;
  const autoRecentered = Boolean(opts && opts.autoRecentered);

  let waitSec = explicitWaitSec;
  let stableSec = explicitStableSec;
  let maxDriftCm = null;
  if (convPts.length > 0) {
    if (waitSec === null) {
      waitSec = Math.max(0, (convPts[convPts.length - 1].relMs - convPts[0].relMs) / 1000);
    }
    const healthyConv = convPts.filter(function (p) { return !p.hasTrackingMeta || p.healthy; });
    if (healthyConv.length >= 1) {
      const origin = healthyConv[0];
      let mx = 0;
      for (let i = 0; i < healthyConv.length; i++) {
        const d = dist3M(healthyConv[i], origin) * 100;
        if (d > mx) mx = d;
      }
      maxDriftCm = mx;
      if (stableSec === null) {
        let curStart = -1;
        let best = 0;
        for (let i = 0; i < convPts.length; i++) {
          const ok = !convPts[i].hasTrackingMeta || convPts[i].healthy;
          if (!ok) {
            curStart = -1;
          } else {
            if (curStart < 0) curStart = convPts[i].relMs;
            const span = (convPts[i].relMs - curStart) / 1000;
            if (span > best) best = span;
          }
        }
        stableSec = best;
      }
    }
  }
  return {
    provided: convPts.length > 0 || explicitWaitSec !== null || explicitCompleted !== null,
    completed: explicitCompleted !== null ? explicitCompleted : true,
    sampleCount: convPts.length,
    waitSec: waitSec !== null ? waitSec : 0,
    stableSec: stableSec !== null ? stableSec : 0,
    maxDriftCm,
    autoRecentered
  };
}

/**
 * Pure math evaluator for VR 6DoF 60s static drift test (G4D-C06 / G4D-C07).
 * Supports two-phase convergence exclusion:
 *  - Either pass `options.convergenceSamples` + `options.convergenceWaitSec` (from live 2-phase test), OR
 *  - Pass `options.minStableTrackingMs` (e.g. 5000) to exclude the initial convergence streak in a single trace.
 * Reports convergence period stats separately (`convergenceWaitSec`, `convergenceStableSec`, `convergenceMaxDriftCm`,
 * `autoRecentered`) and evaluates post-convergence `maxDriftCm`, `rmsDriftCm`, `finalDriftCm`.
 * Pass criterion: valid && convergenceCompleted && maxDriftCm <= 1.0cm.
 */
export function evaluateStaticDrift60s(samples, options) {
  const opts = options || {};
  const baselineMs = Number.isFinite(Number(opts.baselineMs)) ? Number(opts.baselineMs) : 2000;
  const maxAllowedDriftCm = Number.isFinite(Number(opts.maxDriftCm)) ? Number(opts.maxDriftCm) : 1.0;
  const minSamples = Number.isFinite(Number(opts.minSamples)) ? Number(opts.minSamples) : 3;
  const minStableTrackingMs = Number.isFinite(Number(opts.minStableTrackingMs))
    ? Math.max(0, Number(opts.minStableTrackingMs))
    : 0;

  const rawPts = normalizeSamples(samples);
  const extConv = summarizeConvergenceSamples(opts.convergenceSamples, opts);

  let pts = rawPts;
  let convergenceCompleted = extConv.completed;
  let convergenceWaitSec = extConv.provided ? extConv.waitSec : 0;
  let convergenceStableSec = extConv.provided ? extConv.stableSec : 0;
  let convergenceMaxDriftCm = extConv.provided ? extConv.maxDriftCm : null;
  let convergenceSampleCount = extConv.provided ? extConv.sampleCount : 0;
  const autoRecentered = extConv.autoRecentered;

  // Single-trace convergence exclusion when minStableTrackingMs > 0 and no separate convergenceSamples given
  if (!extConv.provided && minStableTrackingMs > 0 && rawPts.length > 0) {
    const conv = findConvergenceSegment(rawPts, minStableTrackingMs);
    convergenceCompleted = conv.completed;
    convergenceWaitSec = conv.waitSec;
    convergenceStableSec = conv.stableSec;
    convergenceMaxDriftCm = conv.maxDriftCm;
    convergenceSampleCount = conv.sampleCount;
    pts = conv.completed ? rawPts.slice(conv.endIndex + 1) : [];
  }

  const track = analyzeTrackingMetadata(pts.length > 0 ? pts : rawPts, opts);

  if (!convergenceCompleted) {
    const trackingInvalid = (track.trackingStateObserved || track.requireTrackingState) &&
      track.validTrackingRatio < track.minValidTrackingRatio;
    return {
      testId: 'drift60s',
      valid: false,
      pass: false,
      invalidReason: trackingInvalid
        ? 'arcore_tracking_paused_or_insufficient_features'
        : 'arcore_convergence_not_reached',
      sampleCount: rawPts.length,
      healthySampleCount: track.healthySampleCount,
      validTrackingRatio: roundNum(track.validTrackingRatio, 4),
      trackingValid: false,
      trackingStateObserved: track.trackingStateObserved,
      trackingStateBreakdown: track.trackingStateBreakdown,
      failureReasonBreakdown: track.failureReasonBreakdown,
      evalSampleCount: 0,
      durationSec: 0,
      measurementDurationSec: 0,
      convergenceRequiredSec: roundNum(minStableTrackingMs / 1000, 2),
      convergenceCompleted: false,
      convergenceWaitSec: roundNum(convergenceWaitSec, 2),
      convergenceStableSec: roundNum(convergenceStableSec, 2),
      convergenceMaxDriftCm: roundNum(convergenceMaxDriftCm, 4),
      convergenceSampleCount,
      autoRecentered,
      baselineM: null,
      maxDriftCm: null,
      rmsDriftCm: null,
      finalDriftCm: null,
      maxAllowedDriftCm
    };
  }

  if (pts.length < minSamples) {
    const trackingInvalid = (track.trackingStateObserved || track.requireTrackingState) &&
      track.validTrackingRatio < track.minValidTrackingRatio;
    return {
      testId: 'drift60s',
      valid: false,
      pass: false,
      invalidReason: trackingInvalid ? 'arcore_tracking_paused_or_insufficient_features' : 'insufficient_samples',
      sampleCount: pts.length,
      healthySampleCount: track.healthySampleCount,
      validTrackingRatio: roundNum(track.validTrackingRatio, 4),
      trackingValid: false,
      trackingStateObserved: track.trackingStateObserved,
      trackingStateBreakdown: track.trackingStateBreakdown,
      failureReasonBreakdown: track.failureReasonBreakdown,
      evalSampleCount: 0,
      durationSec: 0,
      measurementDurationSec: 0,
      convergenceRequiredSec: roundNum(minStableTrackingMs / 1000, 2),
      convergenceCompleted,
      convergenceWaitSec: roundNum(convergenceWaitSec, 2),
      convergenceStableSec: roundNum(convergenceStableSec, 2),
      convergenceMaxDriftCm: roundNum(convergenceMaxDriftCm, 4),
      convergenceSampleCount,
      autoRecentered,
      baselineM: null,
      maxDriftCm: null,
      rmsDriftCm: null,
      finalDriftCm: null,
      maxAllowedDriftCm
    };
  }

  const allStartRel = pts[0].relMs;
  const allEndRel = pts[pts.length - 1].relMs;
  const durationSec = Math.max(0, (allEndRel - allStartRel) / 1000);

  const activePts = track.healthyPts;
  let baseline = null;
  let maxDriftCm = null;
  let rmsDriftCm = null;
  let finalDriftCm = null;
  let healthyEvalCount = 0;

  if (activePts.length >= 1) {
    const startRel = activePts[0].relMs;
    let basePts = activePts.filter(function (p) { return (p.relMs - startRel) <= baselineMs; });
    let evalPts = activePts.filter(function (p) { return (p.relMs - startRel) > baselineMs; });

    if (basePts.length === 0 || evalPts.length === 0) {
      const split = Math.max(1, Math.min(10, Math.floor(activePts.length * 0.1) || 1));
      basePts = activePts.slice(0, split);
      evalPts = activePts.slice(split);
      if (evalPts.length === 0) evalPts = activePts;
    }

    baseline = averageVec3(basePts);
    healthyEvalCount = evalPts.length;
    let maxD = 0;
    let sqSumCm2 = 0;
    let finalD = 0;

    for (let i = 0; i < evalPts.length; i++) {
      const dCm = dist3M(evalPts[i], baseline) * 100;
      if (dCm > maxD) maxD = dCm;
      sqSumCm2 += dCm * dCm;
      finalD = dCm;
    }

    maxDriftCm = maxD;
    rmsDriftCm = Math.sqrt(sqSumCm2 / evalPts.length);
    finalDriftCm = finalD;
  }

  let trackingValid;
  if (track.trackingStateObserved) {
    trackingValid = track.validTrackingRatio >= track.minValidTrackingRatio && healthyEvalCount >= minSamples;
  } else if (track.requireTrackingState) {
    trackingValid = false;
  } else {
    trackingValid = true;
  }

  const valid = Boolean(trackingValid && activePts.length >= minSamples && maxDriftCm !== null);
  let invalidReason = null;
  if (!trackingValid) {
    invalidReason = 'arcore_tracking_paused_or_insufficient_features';
  } else if (!valid) {
    invalidReason = 'insufficient_samples';
  }

  const pass = Boolean(valid && maxDriftCm <= maxAllowedDriftCm);

  return {
    testId: 'drift60s',
    valid,
    pass,
    invalidReason,
    sampleCount: pts.length,
    healthySampleCount: track.healthySampleCount,
    validTrackingRatio: roundNum(track.validTrackingRatio, 4),
    trackingValid,
    trackingStateObserved: track.trackingStateObserved,
    trackingStateBreakdown: track.trackingStateBreakdown,
    failureReasonBreakdown: track.failureReasonBreakdown,
    evalSampleCount: healthyEvalCount,
    durationSec: roundNum(durationSec, 2),
    measurementDurationSec: roundNum(durationSec, 2),
    convergenceRequiredSec: roundNum(minStableTrackingMs / 1000, 2),
    convergenceCompleted,
    convergenceWaitSec: roundNum(convergenceWaitSec, 2),
    convergenceStableSec: roundNum(convergenceStableSec, 2),
    convergenceMaxDriftCm: roundNum(convergenceMaxDriftCm, 4),
    convergenceSampleCount,
    autoRecentered,
    baselineM: baseline
      ? { x: roundNum(baseline.x, 5), y: roundNum(baseline.y, 5), z: roundNum(baseline.z, 5) }
      : null,
    maxDriftCm: roundNum(maxDriftCm, 4),
    rmsDriftCm: roundNum(rmsDriftCm, 4),
    finalDriftCm: roundNum(finalDriftCm, 4),
    maxAllowedDriftCm
  };
}

/**
 * Pure math evaluator for ARCore slow pan + head turn continuity & jitter (G4D-C06 §1.5).
 * Enforces valid-tracking gate (rejects `paused` / `insufficient_features` with `valid: false, pass: false`).
 * Computes second-difference positional jitter RMS (divided by sqrt(6) so constant-velocity
 * motion yields ~0 jitter), quaternion angular acceleration jitter RMS, and max single-frame step jump.
 */
export function evaluateArcoreMotion6Dof(samples, options) {
  const opts = options || {};
  const minSamples = Number.isFinite(Number(opts.minSamples)) ? Number(opts.minSamples) : 5;
  const maxPosJitterRmsCm = Number.isFinite(Number(opts.maxPosJitterRmsCm)) ? Number(opts.maxPosJitterRmsCm) : 0.35;
  const maxRotJitterRmsDeg = Number.isFinite(Number(opts.maxRotJitterRmsDeg)) ? Number(opts.maxRotJitterRmsDeg) : 1.5;
  const maxStepJumpCmGate = Number.isFinite(Number(opts.maxStepJumpCmGate))
    ? Number(opts.maxStepJumpCmGate)
    : (Number.isFinite(Number(opts.maxStepJumpCm)) ? Number(opts.maxStepJumpCm) : 2.5);
  const maxReturnErrorCm = Number.isFinite(Number(opts.maxReturnErrorCm))
    ? Number(opts.maxReturnErrorCm)
    : 2.0;
  const enforceReturnError = Boolean(opts.enforceReturnError === true);
  const returnHoldWindowMs = Number.isFinite(Number(opts.returnHoldWindowMs))
    ? Math.max(50, Number(opts.returnHoldWindowMs))
    : 500;

  const pts = normalizeSamples(samples);
  const track = analyzeTrackingMetadata(pts, opts);
  const durationSec = pts.length >= 2
    ? Math.max(0, (pts[pts.length - 1].relMs - pts[0].relMs) / 1000)
    : 0;

  let trackingValid;
  if (track.trackingStateObserved) {
    trackingValid = track.validTrackingRatio >= track.minValidTrackingRatio && track.healthySampleCount >= minSamples;
  } else if (track.requireTrackingState) {
    trackingValid = false;
  } else {
    trackingValid = true;
  }

  const activePts = track.healthyPts;
  if (pts.length < minSamples || activePts.length < minSamples || !trackingValid) {
    const invalidReason = !trackingValid
      ? 'arcore_tracking_paused_or_insufficient_features'
      : 'insufficient_samples';
    return {
      testId: 'arcoreMotion',
      valid: false,
      pass: false,
      invalidReason,
      sampleCount: pts.length,
      healthySampleCount: track.healthySampleCount,
      validTrackingRatio: roundNum(track.validTrackingRatio, 4),
      trackingStateObserved: track.trackingStateObserved,
      trackingStateBreakdown: track.trackingStateBreakdown,
      failureReasonBreakdown: track.failureReasonBreakdown,
      durationSec: roundNum(durationSec, 2),
      rangeCm: null,
      rotRangeDeg: null,
      posJitterRmsCm: null,
      rotJitterRmsDeg: null,
      maxStepJumpCm: null,
      returnToOriginErrorCm: null,
      returnToOriginPass: null,
      maxReturnErrorCm,
      maxPosJitterRmsCm,
      maxRotJitterRmsDeg,
      maxStepJumpCmGate
    };
  }

  // Translation span, single-frame jump & return-to-origin loop-closure error (G4D-C07 Task 5)
  const origin = activePts[0];
  const firstRelMs = activePts[0].relMs;
  const lastRelMs = activePts[activePts.length - 1].relMs;
  const startHoldPts = activePts.filter(function (p) { return (p.relMs - firstRelMs) <= returnHoldWindowMs; });
  const endHoldPts = activePts.filter(function (p) { return (lastRelMs - p.relMs) <= returnHoldWindowMs; });
  const startAnchor = averageVec3(startHoldPts.length > 0 ? startHoldPts : [activePts[0]]);
  const endAnchor = averageVec3(endHoldPts.length > 0 ? endHoldPts : [activePts[activePts.length - 1]]);
  const returnToOriginErrorCm = dist3M(endAnchor, startAnchor) * 100;
  const returnToOriginPass = returnToOriginErrorCm <= maxReturnErrorCm;

  let rangeCm = 0;
  let maxStepJumpCm = 0;
  for (let i = 0; i < activePts.length; i++) {
    const d0Cm = dist3M(activePts[i], origin) * 100;
    if (d0Cm > rangeCm) rangeCm = d0Cm;
    if (i > 0) {
      const stepCm = dist3M(activePts[i], activePts[i - 1]) * 100;
      if (stepCm > maxStepJumpCm) maxStepJumpCm = stepCm;
    }
  }

  // Positional high-frequency jitter RMS via 2nd finite difference / sqrt(6)
  const INV_SQRT6 = 1 / Math.sqrt(6);
  let posD2SqSumCm2 = 0;
  let posD2Count = 0;
  for (let i = 2; i < activePts.length; i++) {
    const p0 = activePts[i - 2];
    const p1 = activePts[i - 1];
    const p2 = activePts[i];
    const ddxCm = (p2.x - 2 * p1.x + p0.x) * 100 * INV_SQRT6;
    const ddyCm = (p2.y - 2 * p1.y + p0.y) * 100 * INV_SQRT6;
    const ddzCm = (p2.z - 2 * p1.z + p0.z) * 100 * INV_SQRT6;
    posD2SqSumCm2 += ddxCm * ddxCm + ddyCm * ddyCm + ddzCm * ddzCm;
    posD2Count += 1;
  }
  const posJitterRmsCm = posD2Count > 0 ? Math.sqrt(posD2SqSumCm2 / posD2Count) : 0;

  // Rotational span & angular velocity-change jitter RMS (if orientations present)
  const quatPts = activePts.filter(function (p) { return p.quat !== null; });
  let rotRangeDeg = null;
  let rotJitterRmsDeg = null;
  if (quatPts.length >= 2) {
    const q0 = quatPts[0].quat;
    let maxRot = 0;
    const angSteps = [];
    for (let i = 0; i < quatPts.length; i++) {
      const ang = quatAngleDeg(q0, quatPts[i].quat);
      if (ang > maxRot) maxRot = ang;
      if (i > 0) {
        const dq = quatMulConjLeft(quatPts[i - 1].quat, quatPts[i].quat);
        angSteps.push(quatToRotVecDeg(dq));
      }
    }
    rotRangeDeg = maxRot;
    if (angSteps.length >= 2) {
      let rotD2SqSum = 0;
      let rotD2Count = 0;
      for (let i = 1; i < angSteps.length; i++) {
        const dwx = (angSteps[i].x - angSteps[i - 1].x) * INV_SQRT6;
        const dwy = (angSteps[i].y - angSteps[i - 1].y) * INV_SQRT6;
        const dwz = (angSteps[i].z - angSteps[i - 1].z) * INV_SQRT6;
        rotD2SqSum += dwx * dwx + dwy * dwy + dwz * dwz;
        rotD2Count += 1;
      }
      rotJitterRmsDeg = rotD2Count > 0 ? Math.sqrt(rotD2SqSum / rotD2Count) : 0;
    }
  }

  const valid = true;
  const posJitterOk = posJitterRmsCm <= maxPosJitterRmsCm;
  const rotJitterOk = rotJitterRmsDeg === null ? true : (rotJitterRmsDeg <= maxRotJitterRmsDeg);
  const stepJumpOk = maxStepJumpCm <= maxStepJumpCmGate;
  const returnOk = enforceReturnError ? returnToOriginPass : true;
  const pass = Boolean(valid && posJitterOk && rotJitterOk && stepJumpOk && returnOk);

  return {
    testId: 'arcoreMotion',
    valid,
    pass,
    invalidReason: null,
    sampleCount: pts.length,
    healthySampleCount: track.healthySampleCount,
    validTrackingRatio: roundNum(track.validTrackingRatio, 4),
    trackingStateObserved: track.trackingStateObserved,
    trackingStateBreakdown: track.trackingStateBreakdown,
    failureReasonBreakdown: track.failureReasonBreakdown,
    durationSec: roundNum(durationSec, 2),
    rangeCm: roundNum(rangeCm, 3),
    rotRangeDeg: roundNum(rotRangeDeg, 3),
    posJitterRmsCm: roundNum(posJitterRmsCm, 4),
    rotJitterRmsDeg: roundNum(rotJitterRmsDeg, 4),
    maxStepJumpCm: roundNum(maxStepJumpCm, 4),
    returnToOriginErrorCm: roundNum(returnToOriginErrorCm, 4),
    returnToOriginPass,
    maxReturnErrorCm,
    maxPosJitterRmsCm,
    maxRotJitterRmsDeg,
    maxStepJumpCmGate
  };
}

function findDirectionDef(rawId) {
  const key = String(rawId || '').trim().toLowerCase();
  for (let i = 0; i < MONO_FACE_DIRECTIONS.length; i++) {
    const def = MONO_FACE_DIRECTIONS[i];
    if (def.id === key || def.aliases.indexOf(key) >= 0) {
      return def;
    }
  }
  return null;
}

/**
 * Pure math evaluator for mono handheld face tracking direction parity.
 * Verifies L/R/U/D/Near/Far signed primary displacement direction (`directionOk`)
 * and cross-axis leakage (`crossAxisRatio <= 0.35`).
 */
export function evaluateMonoFaceDirection(segments, options) {
  const opts = options || {};
  const maxCrossAxisRatio = Number.isFinite(Number(opts.maxCrossAxisRatio)) ? Number(opts.maxCrossAxisRatio) : 0.35;
  const defaultMinAmpM = Number.isFinite(Number(opts.minAmpM)) ? Number(opts.minAmpM) : 0.015;
  const peakWindowHalfMs = Number.isFinite(Number(opts.peakWindowHalfMs)) ? Number(opts.peakWindowHalfMs) : 150;

  // Normalize segments input (supports Array of segment objects OR keyed map { left: [...], ... })
  const segById = {};
  let sharedBaseline = null;

  if (Array.isArray(segments)) {
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      if (!s || typeof s !== 'object') continue;
      const rawId = String(s.id || s.direction || '').trim().toLowerCase();
      if (rawId === 'stationary' || rawId === 'baseline' || rawId === 'center') {
        const bPts = normalizeSamples(s.samples || s);
        if (bPts.length > 0) sharedBaseline = averageVec3(bPts);
        continue;
      }
      const def = findDirectionDef(rawId);
      if (def) {
        segById[def.id] = s;
      }
    }
  } else if (segments && typeof segments === 'object') {
    const keys = Object.keys(segments);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const low = k.toLowerCase();
      const val = segments[k];
      if (low === 'stationary' || low === 'baseline' || low === 'center') {
        const bPts = normalizeSamples(Array.isArray(val) ? val : (val && val.samples));
        if (bPts.length > 0) sharedBaseline = averageVec3(bPts);
        continue;
      }
      const def = findDirectionDef(low);
      if (def) {
        segById[def.id] = Array.isArray(val) ? { id: def.id, samples: val } : val;
      }
    }
  }

  const results = [];
  const byId = {};
  let passedCount = 0;
  let allDirectionsOk = true;
  let allCrossAxisOk = true;

  for (let i = 0; i < MONO_FACE_DIRECTIONS.length; i++) {
    const def = MONO_FACE_DIRECTIONS[i];
    const segObj = segById[def.id] || null;
    const axis = (segObj && segObj.axis) || def.axis;
    const sign = (segObj && Number.isFinite(Number(segObj.sign))) ? Math.sign(Number(segObj.sign)) : def.sign;
    const minAmpM = (segObj && Number.isFinite(Number(segObj.minAmpM))) ? Number(segObj.minAmpM) : defaultMinAmpM;

    const pts = normalizeSamples(segObj ? (Array.isArray(segObj) ? segObj : segObj.samples) : []);
    if (pts.length === 0) {
      allDirectionsOk = false;
      allCrossAxisOk = false;
      const missingRes = {
        id: def.id,
        titleZh: def.titleZh,
        axis,
        sign,
        sampleCount: 0,
        signedPrimaryM: 0,
        signedPrimaryCm: 0,
        maxOtherAbsCm: 0,
        crossAxisRatio: null,
        crossAxisPct: null,
        directionOk: false,
        crossAxisOk: false,
        pass: false
      };
      results.push(missingRes);
      byId[def.id] = missingRes;
      continue;
    }

    let baseline = { x: 0, y: 0, z: 0 };
    if (segObj && segObj.baseline) {
      const b = extractVec3(segObj.baseline);
      if (b) baseline = b;
    } else if (sharedBaseline) {
      baseline = sharedBaseline;
    }

    const deltas = [];
    let bestIdx = 0;
    let bestProj = -Infinity;
    for (let j = 0; j < pts.length; j++) {
      const d = {
        relMs: pts[j].relMs,
        x: pts[j].x - baseline.x,
        y: pts[j].y - baseline.y,
        z: pts[j].z - baseline.z
      };
      deltas.push(d);
      const proj = sign * d[axis];
      if (proj > bestProj) {
        bestProj = proj;
        bestIdx = j;
      }
    }

    const peakT = deltas[bestIdx].relMs;
    const win = [];
    for (let j = 0; j < deltas.length; j++) {
      if (Math.abs(deltas[j].relMs - peakT) <= peakWindowHalfMs) {
        win.push(deltas[j]);
      }
    }
    const peakVec = averageVec3(win.length > 0 ? win : [deltas[bestIdx]]);
    const signedPrimaryM = sign * peakVec[axis];
    const otherAxes = ['x', 'y', 'z'].filter(function (a) { return a !== axis; });
    const maxOtherAbsM = Math.max(Math.abs(peakVec[otherAxes[0]]), Math.abs(peakVec[otherAxes[1]]));

    const directionOk = signedPrimaryM >= minAmpM;
    const crossAxisRatio = signedPrimaryM > 1e-6 ? (maxOtherAbsM / signedPrimaryM) : Infinity;
    const crossAxisOk = Number.isFinite(crossAxisRatio) && crossAxisRatio <= maxCrossAxisRatio;
    const pass = Boolean(directionOk && crossAxisOk);

    if (!directionOk) allDirectionsOk = false;
    if (!crossAxisOk) allCrossAxisOk = false;
    if (pass) passedCount += 1;

    const segResult = {
      id: def.id,
      titleZh: def.titleZh,
      axis,
      sign,
      sampleCount: pts.length,
      peakVecCm: {
        x: roundNum(peakVec.x * 100, 2),
        y: roundNum(peakVec.y * 100, 2),
        z: roundNum(peakVec.z * 100, 2)
      },
      signedPrimaryM: roundNum(signedPrimaryM, 5),
      signedPrimaryCm: roundNum(signedPrimaryM * 100, 2),
      maxOtherAbsCm: roundNum(maxOtherAbsM * 100, 2),
      crossAxisRatio: Number.isFinite(crossAxisRatio) ? roundNum(crossAxisRatio, 4) : null,
      crossAxisPct: Number.isFinite(crossAxisRatio) ? roundNum(crossAxisRatio * 100, 1) : null,
      directionOk,
      crossAxisOk,
      pass
    };
    results.push(segResult);
    byId[def.id] = segResult;
  }

  return {
    testId: 'monoFace',
    maxCrossAxisRatio,
    passedCount,
    totalCount: MONO_FACE_DIRECTIONS.length,
    allDirectionsOk,
    allCrossAxisOk,
    segments: results,
    byId,
    pass: passedCount === MONO_FACE_DIRECTIONS.length
  };
}

function escapeHtml(raw) {
  return String(raw === null || raw === undefined ? '' : raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function badge(pass, okText, failText) {
  const bg = pass ? 'rgba(22,163,74,0.24)' : 'rgba(220,38,38,0.28)';
  const bd = pass ? 'rgba(74,222,128,0.65)' : 'rgba(248,113,113,0.7)';
  const fg = pass ? '#86efac' : '#fca5a5';
  return '<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:' + bg +
    ';border:1px solid ' + bd + ';color:' + fg + ';font-weight:600;font-size:11px;">' +
    escapeHtml(pass ? (okText || 'PASS') : (failText || 'FAIL')) + '</span>';
}

function readPoseFromApp(app) {
  if (!app) {
    return {
      position: { x: 0, y: 0, z: 0 },
      posePosition: [0, 0, 0],
      poseOrientation: null,
      poseSource: 'unknown',
      trackingState: 'unknown',
      trackingFailureReason: null,
      poseLatencyMs: null
    };
  }
  let raw = null;
  if (typeof app.getPoseSample === 'function') {
    raw = app.getPoseSample();
  } else if (typeof app.getState === 'function') {
    const st = app.getState();
    raw = st && (st.pose || st.poseSample || st);
  } else if (app.pose) {
    raw = app.pose;
  }
  const vec = extractVec3(raw) || { x: 0, y: 0, z: 0 };
  const quat = extractQuat(raw);
  const rawFailure = raw && (raw.trackingFailureReason !== undefined ? raw.trackingFailureReason : raw.failureReason);
  const trackingFailureReason = rawFailure !== undefined && rawFailure !== null && String(rawFailure).trim() !== ''
    ? String(rawFailure).trim()
    : null;
  return {
    position: vec,
    posePosition: [vec.x, vec.y, vec.z],
    poseOrientation: quat ? [quat.x, quat.y, quat.z, quat.w] : null,
    poseSource: (raw && (raw.poseSource || raw.source)) || 'unknown',
    trackingState: (raw && raw.trackingState) || 'unknown',
    trackingFailureReason,
    poseLatencyMs: raw && Number.isFinite(Number(raw.poseLatencyMs)) ? Number(raw.poseLatencyMs) : null
  };
}

async function captureAppPngBase64(app) {
  try {
    if (app && typeof app.capturePngBlob === 'function') {
      const blob = await app.capturePngBlob();
      if (blob && blob.size > 0) {
        return await blobToBase64Chunked(blob);
      }
    }
    const canvas = (app && app.canvas) || (typeof document !== 'undefined' && document.querySelector('canvas'));
    if (canvas && typeof canvas.toBlob === 'function') {
      const blob = await new Promise(function (resolve) {
        canvas.toBlob(function (b) { resolve(b); }, 'image/png');
      });
      if (blob && blob.size > 0) {
        return await blobToBase64Chunked(blob);
      }
    }
  } catch (_) {}
  return '';
}

function resolveServerBase(app, options) {
  const fromOpt = options && options.serverUrl ? String(options.serverUrl) : '';
  const fromApp = app && typeof app.getServerUrl === 'function'
    ? String(app.getServerUrl() || '')
    : (app && app._serverUrl ? String(app._serverUrl) : '');
  const fromLoc = typeof location !== 'undefined' && location.origin && location.origin !== 'null'
    ? String(location.origin)
    : '';
  return (fromOpt || fromApp || fromLoc).trim().replace(/\/+$/, '');
}

/**
 * Opens clean self-check overlay UI allowing user or automation to run:
 *  1. VR 6DoF 20cm ruler calibration (`ruler20cm`, 8s guided)
 *  2. VR 6DoF 60s static drift (`drift60s`, 60s guided, configurable durationSec)
 *  3. Mono face tracking direction parity (`monoFace`, L/R/U/D/Near/Far)
 *  4. ARCore slow motion pan & head-turn jitter (`arcoreMotion`, 15s guided)
 */
export function openClientSelfCheck(app, options) {
  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc || !app) {
    throw new Error('openClientSelfCheck requires browser document and app instance');
  }
  const opts = options || {};

  if (typeof window !== 'undefined' && window.__fourDgsSelfCheck && typeof window.__fourDgsSelfCheck.close === 'function') {
    window.__fourDgsSelfCheck.close();
  }

  let disposed = false;
  let running = false;
  let cancelToken = 0;
  let liveRafId = 0;
  let lastReport = null;
  let lastScreenshots = [];
  let lastUploadResp = null;

  const overlay = doc.createElement('div');
  overlay.id = 'fourdgs-selfcheck-overlay';
  overlay.style.cssText = [
    'position:fixed', 'top:12px', 'left:50%', 'transform:translateX(-50%)',
    'width:min(640px,95vw)', 'max-height:88vh', 'overflow-y:auto', 'z-index:9999',
    'background:rgba(10,15,28,0.92)', 'backdrop-filter:blur(10px)',
    'border:1px solid rgba(56,189,248,0.35)', 'border-radius:14px',
    'padding:14px 16px', 'color:#e2e8f0', 'font-family:system-ui,-apple-system,sans-serif',
    'font-size:12px', 'line-height:1.5', 'box-shadow:0 16px 40px rgba(0,0,0,0.6)'
  ].join(';');

  overlay.innerHTML =
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">' +
      '<strong style="font-size:14px;color:#f8fafc;">4DGS 客户端自检套件 (Self-Check)</strong>' +
      '<div style="display:flex;gap:6px;align-items:center;">' +
        '<span id="sc4d-status" style="font-size:11px;color:#93c5fd;">就绪</span>' +
        '<button id="sc4d-close" type="button" style="background:#1e293b;color:#e2e8f0;border:1px solid #475569;border-radius:8px;padding:4px 10px;cursor:pointer;">关闭</button>' +
      '</div>' +
    '</div>' +
    '<div id="sc4d-pose-live" style="margin-top:6px;font-family:ui-monospace,Menlo,monospace;font-size:11px;color:#7dd3fc;">' +
      'Pose: X +0.0cm | Y +0.0cm | Z +0.0cm' +
    '</div>' +
    '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;">' +
      '<button id="sc4d-btn-ruler" type="button" style="flex:1;min-width:160px;background:#0369a1;color:#fff;border:none;border-radius:8px;padding:8px 10px;font-weight:600;cursor:pointer;">1. VR 6DoF 20cm 尺子标定</button>' +
      '<button id="sc4d-btn-drift" type="button" style="flex:1;min-width:160px;background:#0f766e;color:#fff;border:none;border-radius:8px;padding:8px 10px;font-weight:600;cursor:pointer;">2. VR 6DoF 60秒静止漂移</button>' +
      '<button id="sc4d-btn-face" type="button" style="flex:1;min-width:160px;background:#4338ca;color:#fff;border:none;border-radius:8px;padding:8px 10px;font-weight:600;cursor:pointer;">3. 单眼人脸跟踪方向校验</button>' +
      '<button id="sc4d-btn-motion" type="button" style="flex:1;min-width:160px;background:#b45309;color:#fff;border:none;border-radius:8px;padding:8px 10px;font-weight:600;cursor:pointer;">4. ARCore 慢速移动/转头抖动</button>' +
    '</div>' +
    '<div id="sc4d-guide" style="margin-top:10px;padding:10px;border-radius:10px;background:rgba(30,41,59,0.75);border:1px solid rgba(148,163,184,0.2);display:none;"></div>' +
    '<div id="sc4d-result" style="margin-top:10px;"></div>';

  doc.body.appendChild(overlay);

  const elStatus = overlay.querySelector('#sc4d-status');
  const elPoseLive = overlay.querySelector('#sc4d-pose-live');
  const elGuide = overlay.querySelector('#sc4d-guide');
  const elResult = overlay.querySelector('#sc4d-result');

  function updateLivePose() {
    if (disposed) return;
    const p = readPoseFromApp(app);
    const fmt = function (m) {
      const cm = m * 100;
      return (cm >= 0 ? '+' : '') + cm.toFixed(2) + 'cm';
    };
    const failSuffix = p.trackingFailureReason ? (' · ' + p.trackingFailureReason) : '';
    elPoseLive.textContent = 'Pose: X ' + fmt(p.position.x) + ' | Y ' + fmt(p.position.y) +
      ' | Z ' + fmt(p.position.z) + '  [' + p.poseSource + ' / ' + p.trackingState + failSuffix + ']';
    if (typeof requestAnimationFrame === 'function') {
      liveRafId = requestAnimationFrame(updateLivePose);
    }
  }
  updateLivePose();

  function sampleForDuration(durationMs, myToken, onProgress) {
    return new Promise(function (resolve) {
      const samples = [];
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      function step() {
        if (disposed || myToken !== cancelToken) {
          resolve(samples);
          return;
        }
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const relMs = now - t0;
        const p = readPoseFromApp(app);
        samples.push({
          tMs: now,
          relMs,
          posePosition: [p.position.x, p.position.y, p.position.z],
          poseOrientation: p.poseOrientation,
          poseSource: p.poseSource,
          trackingState: p.trackingState,
          trackingFailureReason: p.trackingFailureReason,
          poseLatencyMs: p.poseLatencyMs
        });
        if (onProgress) {
          onProgress(Math.min(1, durationMs > 0 ? relMs / durationMs : 1), relMs, p);
        }
        if (relMs >= durationMs) {
          resolve(samples);
          return;
        }
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(step);
        } else {
          setTimeout(step, 16);
        }
      }
      step();
    });
  }

  function renderResultTable(report, uploadResp) {
    const ev = report.evaluation || {};
    const isInvalid = ev.valid === false;
    const statusBadge = isInvalid
      ? badge(false, 'PASS', '无效 (ARCore 未跟踪 / insufficient_features)')
      : badge(ev.pass);

    let html = '<div style="padding:10px;border-radius:10px;background:rgba(15,23,42,0.85);border:1px solid rgba(148,163,184,0.25);">';
    html += '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">' +
      '<strong>测试结果：' + escapeHtml(report.titleZh) + '</strong>' +
      statusBadge +
      '</div>';

    if (isInvalid) {
      const ratioStr = ev.validTrackingRatio !== null && ev.validTrackingRatio !== undefined
        ? (ev.validTrackingRatio * 100).toFixed(1) + '%'
        : '0.0%';
      html += '<div style="margin-bottom:8px;padding:8px 10px;border-radius:8px;background:rgba(220,38,38,0.22);border:1px solid rgba(248,113,113,0.65);color:#fecaca;font-size:11px;">' +
        '<strong>结果无效：</strong>ARCore 跟踪处于 paused / insufficient_features（有效帧占比 ' +
        escapeHtml(ratioStr) + '，原因：' + escapeHtml(ev.invalidReason || 'arcore_tracking_paused_or_insufficient_features') +
        '），请确保纹理充足与光线良好后重新测试。' +
        '</div>';
    }

    if (report.testId === 'ruler20cm') {
      html += '<table style="width:100%;border-collapse:collapse;font-size:12px;">' +
        '<tr><td style="padding:4px;color:#94a3b8;">目标位移</td><td style="padding:4px;">' + ev.targetCm + ' cm</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">实测净位移</td><td style="padding:4px;">' + ev.measuredCm + ' cm</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">相对误差 (≤±10%)</td><td style="padding:4px;">' + ev.errorPct + '%</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">采样数</td><td style="padding:4px;">' + ev.sampleCount + '</td></tr>' +
        '</table>';
    } else if (report.testId === 'drift60s') {
      const ratioStr = ev.validTrackingRatio !== null && ev.validTrackingRatio !== undefined
        ? (ev.validTrackingRatio * 100).toFixed(1) + '% (' + ev.healthySampleCount + '/' + ev.sampleCount + ')'
        : '-';
      const convStr = (ev.convergenceWaitSec !== null && ev.convergenceWaitSec !== undefined)
        ? ev.convergenceWaitSec + ' s（收敛期最大偏差 ' + (ev.convergenceMaxDriftCm !== null ? ev.convergenceMaxDriftCm + ' cm' : '-') + (ev.autoRecentered ? ' · 已自动居中' : '') + '）'
        : '-';
      html += '<table style="width:100%;border-collapse:collapse;font-size:12px;">' +
        '<tr><td style="padding:4px;color:#94a3b8;">有效跟踪占比 (≥90%)</td><td style="padding:4px;">' + escapeHtml(ratioStr) + '</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">开机稳定收敛期 (排除)</td><td style="padding:4px;">' + escapeHtml(convStr) + '</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">测量时长</td><td style="padding:4px;">' + (ev.measurementDurationSec !== undefined ? ev.measurementDurationSec : ev.durationSec) + ' s</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">最大漂移 (≤1.0cm)</td><td style="padding:4px;">' + (ev.maxDriftCm !== null ? (ev.maxDriftCm + ' cm') : '-') + '</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">RMS / 最终漂移</td><td style="padding:4px;">' + (ev.rmsDriftCm !== null ? (ev.rmsDriftCm + ' cm') : '-') + ' / ' + (ev.finalDriftCm !== null ? (ev.finalDriftCm + ' cm') : '-') + '</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">有效采样数</td><td style="padding:4px;">' + ev.evalSampleCount + '</td></tr>' +
        '</table>';
    } else if (report.testId === 'arcoreMotion') {
      const ratioStr = ev.validTrackingRatio !== null && ev.validTrackingRatio !== undefined
        ? (ev.validTrackingRatio * 100).toFixed(1) + '% (' + ev.healthySampleCount + '/' + ev.sampleCount + ')'
        : '-';
      html += '<table style="width:100%;border-collapse:collapse;font-size:12px;">' +
        '<tr><td style="padding:4px;color:#94a3b8;">有效跟踪占比 (≥90%)</td><td style="padding:4px;">' + escapeHtml(ratioStr) + '</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">时长 / 平移幅度 / 转头幅度</td><td style="padding:4px;">' +
          ev.durationSec + ' s / ' + (ev.rangeCm !== null ? (ev.rangeCm + ' cm') : '-') + ' / ' +
          (ev.rotRangeDeg !== null ? (ev.rotRangeDeg + '°') : '-') + '</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">回原点误差 (≤' + (ev.maxReturnErrorCm || 2.0) + 'cm)</td><td style="padding:4px;">' +
          (ev.returnToOriginErrorCm !== null && ev.returnToOriginErrorCm !== undefined ? (ev.returnToOriginErrorCm + ' cm') : '-') + '</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">位置抖动 RMS (≤' + ev.maxPosJitterRmsCm + 'cm)</td><td style="padding:4px;">' +
          (ev.posJitterRmsCm !== null ? (ev.posJitterRmsCm + ' cm') : '-') + '</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">旋转抖动 RMS (≤' + ev.maxRotJitterRmsDeg + '°)</td><td style="padding:4px;">' +
          (ev.rotJitterRmsDeg !== null ? (ev.rotJitterRmsDeg + '°') : '无姿态四元数') + '</td></tr>' +
        '<tr><td style="padding:4px;color:#94a3b8;">最大单帧跳变 (≤' + ev.maxStepJumpCmGate + 'cm)</td><td style="padding:4px;">' +
          (ev.maxStepJumpCm !== null ? (ev.maxStepJumpCm + ' cm') : '-') + '</td></tr>' +
        '</table>';
    } else if (report.testId === 'monoFace') {
      html += '<table style="width:100%;border-collapse:collapse;font-size:11px;">' +
        '<thead><tr style="border-bottom:1px solid #334155;color:#94a3b8;">' +
        '<th style="text-align:left;padding:4px;">方向</th>' +
        '<th style="text-align:right;padding:4px;">主轴位移</th>' +
        '<th style="text-align:right;padding:4px;">串扰比 (≤35%)</th>' +
        '<th style="text-align:center;padding:4px;">结论</th>' +
        '</tr></thead><tbody>';
      for (let i = 0; i < ev.segments.length; i++) {
        const s = ev.segments[i];
        html += '<tr style="border-bottom:1px solid rgba(51,65,85,0.45);">' +
          '<td style="padding:4px;">' + escapeHtml(s.titleZh) + '</td>' +
          '<td style="padding:4px;text-align:right;">' + (s.signedPrimaryCm !== null ? s.signedPrimaryCm + ' cm' : '-') + '</td>' +
          '<td style="padding:4px;text-align:right;">' + (s.crossAxisPct !== null ? s.crossAxisPct + '%' : '-') + '</td>' +
          '<td style="padding:4px;text-align:center;">' + badge(s.pass) + '</td>' +
          '</tr>';
      }
      html += '</tbody></table>';
    }

    if (uploadResp) {
      if (uploadResp.ok) {
        html += '<div style="margin-top:8px;color:#86efac;">已上传证据包：' +
          (uploadResp.reportUrl
            ? '<a href="' + escapeHtml(uploadResp.reportUrl) + '" target="_blank" style="color:#38bdf8;text-decoration:underline;">' + escapeHtml(uploadResp.reportUrl) + '</a>'
            : escapeHtml(uploadResp.dirPath || 'OK')) +
          '</div>';
      } else {
        html += '<div style="margin-top:8px;color:#fca5a5;">上传失败：' + escapeHtml(uploadResp.error || 'unknown') + '</div>';
      }
    }
    html += '</div>';
    elResult.innerHTML = html;
  }

  async function uploadResult(report, screenshots, uploadOpts) {
    const uo = uploadOpts || {};
    const baseUrl = resolveServerBase(app, { serverUrl: uo.serverUrl || opts.serverUrl });
    const endpoint = baseUrl ? (baseUrl + '/api/client/evidence') : '/api/client/evidence';
    const deviceInfo = (typeof app.getDeviceInfo === 'function' ? app.getDeviceInfo() : {}) || {};
    const sceneInfo = (typeof app.getSceneInfo === 'function' ? app.getSceneInfo() : {}) || {};

    const payload = {
      kind: 'selfcheck',
      deviceName: String(uo.deviceName || opts.deviceName || deviceInfo.deviceName || 'client_device'),
      label: String(uo.label || ('selfcheck_' + report.testId)),
      selfcheck: report,
      summary: {
        kind: 'selfcheck',
        label: 'selfcheck_' + report.testId,
        mode: report.testId === 'monoFace' ? 'mono' : 'sbs',
        selfcheckTestId: report.testId,
        selfcheckValid: report.evaluation && report.evaluation.valid !== undefined
          ? Boolean(report.evaluation.valid)
          : true,
        selfcheckPass: Boolean(report.evaluation && report.evaluation.pass),
        deviceInfo,
        sceneInfo
      },
      deviceInfo,
      sceneInfo,
      screenshots: screenshots || []
    };

    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await resp.json();
      lastUploadResp = data;
      return data;
    } catch (err) {
      lastUploadResp = { ok: false, error: err && err.message ? err.message : String(err) };
      return lastUploadResp;
    }
  }

  async function runTest(testId, runOpts) {
    if (running) return null;
    running = true;
    const ro = runOpts || {};
    const myToken = ++cancelToken;
    const screenshots = [];
    elGuide.style.display = 'block';
    elStatus.textContent = '运行中…';

    try {
      let report = null;
      if (testId === 'ruler20cm') {
        const durSec = Number.isFinite(Number(ro.durationSec)) ? Number(ro.durationSec) : (Number(opts.rulerDurationSec) || 8);
        const samples = await sampleForDuration(durSec * 1000, myToken, function (ratio, relMs) {
          const sec = (relMs / 1000).toFixed(1);
          const stageMsg = relMs < 1500
            ? '第 1 步：请将设备稳放在尺子 0cm 起点保持静止'
            : '第 2 步：请沿尺子平移精确 20cm 并保持稳定';
          elGuide.innerHTML = '<strong>VR 6DoF 20cm 尺子标定 (' + sec + 's / ' + durSec + 's)</strong><div>' + stageMsg + '</div>' +
            '<div style="height:6px;background:#1e293b;border-radius:99px;margin-top:6px;overflow:hidden;">' +
            '<div style="height:100%;width:' + Math.round(ratio * 100) + '%;background:#38bdf8;"></div></div>';
        });
        const pngB64 = await captureAppPngBase64(app);
        if (pngB64) screenshots.push({ name: 'ruler20cm_peak', label: 'VR 20cm Ruler Peak', pngBase64: pngB64 });
        const evaluation = evaluateRuler20cm(samples, ro);
        report = {
          testId: 'ruler20cm',
          titleZh: 'VR 6DoF 20cm 尺子标定',
          createdAt: new Date().toISOString(),
          durationSec: durSec,
          evaluation,
          samples
        };
      } else if (testId === 'drift60s') {
        const durSec = Number.isFinite(Number(ro.durationSec))
          ? Number(ro.durationSec)
          : (Number(opts.driftDurationSec) || Number(opts.durationSec) || 60);
        const minStableSec = Number.isFinite(Number(ro.minStableSec))
          ? Math.max(0, Number(ro.minStableSec))
          : (Number.isFinite(Number(opts.minStableSec)) ? Math.max(0, Number(opts.minStableSec)) : 5);
        const convergenceTimeoutSec = Number.isFinite(Number(ro.convergenceTimeoutSec))
          ? Math.max(minStableSec + 5, Number(ro.convergenceTimeoutSec))
          : Math.max(minStableSec + 25, 30);

        // Phase 1 (G4D-C07): Wait until ARCore tracking is continuously healthy >= minStableSec (default 5s)
        const waitForStableTracking = function () {
          return new Promise(function (resolve) {
            if (minStableSec <= 0) {
              resolve({ completed: true, waitSec: 0, stableSec: 0, samples: [] });
              return;
            }
            const convSamples = [];
            const tStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
            const reqMs = minStableSec * 1000;
            const timeoutMs = convergenceTimeoutSec * 1000;
            let streakStartMs = -1;
            let bestStreakMs = 0;

            function stepConv() {
              if (disposed || myToken !== cancelToken) {
                resolve({
                  completed: false,
                  waitSec: ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - tStart) / 1000,
                  stableSec: bestStreakMs / 1000,
                  samples: convSamples
                });
                return;
              }
              const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
              const relMs = now - tStart;
              const p = readPoseFromApp(app);
              const failReason = normalizeTrackingFailureReason(p.trackingFailureReason);
              const noTrackingHardware = (p.trackingState === 'unknown' || p.trackingState === 'idle') &&
                p.poseSource !== 'native' && p.poseSource !== 'webxr';
              const healthy = noTrackingHardware || (isHealthyArcoreTrackingState(p.trackingState) && !failReason);

              convSamples.push({
                tMs: now,
                relMs,
                posePosition: [p.position.x, p.position.y, p.position.z],
                poseOrientation: p.poseOrientation,
                poseSource: p.poseSource,
                trackingState: p.trackingState,
                trackingFailureReason: p.trackingFailureReason,
                poseLatencyMs: p.poseLatencyMs
              });

              if (healthy) {
                if (streakStartMs < 0) streakStartMs = now;
                const streakMs = now - streakStartMs;
                if (streakMs > bestStreakMs) bestStreakMs = streakMs;
                elGuide.innerHTML = '<strong>第 1 阶段：等待 ARCore 连续稳定跟踪 (' +
                  (streakMs / 1000).toFixed(1) + 's / ' + minStableSec.toFixed(1) + 's)</strong>' +
                  '<div>排除开机初始化收敛期，连续稳定 ≥ ' + minStableSec + ' 秒后自动平滑居中并开始 60 秒正式计时</div>' +
                  '<div style="height:6px;background:#1e293b;border-radius:99px;margin-top:6px;overflow:hidden;">' +
                  '<div style="height:100%;width:' + Math.min(100, Math.round((streakMs / reqMs) * 100)) + '%;background:#f59e0b;"></div></div>';
                if (streakMs >= reqMs) {
                  resolve({
                    completed: true,
                    waitSec: relMs / 1000,
                    stableSec: streakMs / 1000,
                    samples: convSamples
                  });
                  return;
                }
              } else {
                streakStartMs = -1;
                elGuide.innerHTML = '<strong>第 1 阶段：等待 ARCore 恢复稳定跟踪 (' +
                  (relMs / 1000).toFixed(1) + 's / 超时 ' + convergenceTimeoutSec + 's)</strong> ' +
                  '<span style="color:#fca5a5;">[当前: ' + escapeHtml(p.trackingState) + (failReason ? ' / ' + escapeHtml(failReason) : '') + ']</span>' +
                  '<div>请确保后摄对准室内纹理丰富区域且光线充足</div>';
              }

              if (relMs >= timeoutMs) {
                resolve({
                  completed: false,
                  waitSec: relMs / 1000,
                  stableSec: bestStreakMs / 1000,
                  samples: convSamples
                });
                return;
              }
              if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(stepConv);
              } else {
                setTimeout(stepConv, 16);
              }
            }
            stepConv();
          });
        };

        const convRes = await waitForStableTracking();
        let autoRecentered = false;
        let poseControllerConvergence = null;
        if (convRes.completed) {
          // Ensure smooth post-convergence recenter completes before starting 60s measurement clock
          const poseStBefore = typeof app.getPoseSample === 'function' ? app.getPoseSample() : null;
          poseControllerConvergence = poseStBefore && poseStBefore.convergence ? poseStBefore.convergence : null;
          if (poseControllerConvergence && poseControllerConvergence.autoRecentered) {
            autoRecentered = true;
          } else if (typeof app.recenter === 'function') {
            try {
              app.recenter({ instant: false });
              autoRecentered = true;
            } catch (_) {}
          }
          // Wait 350ms for the 250ms smooth recenter transition to finish cleanly
          await new Promise(function (r) { setTimeout(r, 350); });
        }

        const samples = convRes.completed
          ? await sampleForDuration(durSec * 1000, myToken, function (ratio, relMs, pose) {
              const sec = (relMs / 1000).toFixed(1);
              const trackHint = pose && !isHealthyArcoreTrackingState(pose.trackingState) && pose.trackingState !== 'unknown'
                ? ' <span style="color:#fca5a5;">[警告: ARCore ' + escapeHtml(pose.trackingState) + ']</span>'
                : '';
              elGuide.innerHTML = '<strong>第 2 阶段：收敛后 60 秒静止漂移测试 (' + sec + 's / ' + durSec + 's)</strong>' + trackHint +
                '<div>收敛期 ' + convRes.waitSec.toFixed(1) + 's 已排除' + (autoRecentered ? '并自动居中' : '') + '；请保持设备静止切勿触碰</div>' +
                '<div style="height:6px;background:#1e293b;border-radius:99px;margin-top:6px;overflow:hidden;">' +
                '<div style="height:100%;width:' + Math.round(ratio * 100) + '%;background:#14b8a6;"></div></div>';
            })
          : convRes.samples;

        const pngB64 = await captureAppPngBase64(app);
        if (pngB64) screenshots.push({ name: 'drift60s_end', label: 'VR Static Drift End', pngBase64: pngB64 });
        const evaluation = evaluateStaticDrift60s(samples, {
          ...ro,
          minStableTrackingMs: minStableSec * 1000,
          convergenceSamples: convRes.samples,
          convergenceWaitSec: convRes.waitSec,
          convergenceStableSec: convRes.stableSec,
          convergenceCompleted: convRes.completed,
          autoRecentered
        });
        report = {
          testId: 'drift60s',
          titleZh: 'VR 6DoF 60秒静止漂移（收敛后）',
          createdAt: new Date().toISOString(),
          durationSec: durSec,
          minStableSec,
          convergence: {
            completed: convRes.completed,
            waitSec: roundNum(convRes.waitSec, 2),
            stableSec: roundNum(convRes.stableSec, 2),
            maxDriftCm: evaluation.convergenceMaxDriftCm,
            autoRecentered,
            sampleCount: convRes.samples.length,
            poseController: poseControllerConvergence
          },
          evaluation,
          convergenceSamples: convRes.samples,
          samples
        };
      } else if (testId === 'arcoreMotion') {
        const durSec = Number.isFinite(Number(ro.durationSec))
          ? Number(ro.durationSec)
          : (Number(opts.motionDurationSec) || 10);
        const halfMs = durSec * 500;
        const samples = await sampleForDuration(durSec * 1000, myToken, function (ratio, relMs, pose) {
          const sec = (relMs / 1000).toFixed(1);
          const stageMsg = relMs < 800
            ? '起点停稳（0~0.8秒）：请手持手机在起点保持静止建立回原点基线'
            : (relMs < halfMs
              ? '第 1 步（去程）：请手持手机保持朝向，缓慢水平平移约 30 cm'
              : (relMs < durSec * 1000 - 800
                ? '第 2 步（回程）：请缓慢平稳移回起点原位'
                : '终点停稳：请在起点原位保持静止完成回原点误差采样'));
          const trackHint = pose && !isHealthyArcoreTrackingState(pose.trackingState) && pose.trackingState !== 'unknown'
            ? ' <span style="color:#fca5a5;">[警告: ARCore ' + escapeHtml(pose.trackingState) + ']</span>'
            : '';
          elGuide.innerHTML = '<strong>ARCore 慢速移动 30cm 往返测试 (' + sec + 's / ' + durSec + 's)</strong>' + trackHint +
            '<div>' + stageMsg + '</div>' +
            '<div style="height:6px;background:#1e293b;border-radius:99px;margin-top:6px;overflow:hidden;">' +
            '<div style="height:100%;width:' + Math.round(ratio * 100) + '%;background:#f59e0b;"></div></div>';
        });
        const pngB64 = await captureAppPngBase64(app);
        if (pngB64) screenshots.push({ name: 'arcore_motion_end', label: 'ARCore Motion Return End', pngBase64: pngB64 });
        const evaluation = evaluateArcoreMotion6Dof(samples, { enforceReturnError: true, ...ro });
        report = {
          testId: 'arcoreMotion',
          titleZh: 'ARCore 10秒 30cm 往返移动与回原点误差测试',
          createdAt: new Date().toISOString(),
          durationSec: durSec,
          evaluation,
          samples
        };
      } else if (testId === 'monoFace') {
        const segDurSec = Number.isFinite(Number(ro.segmentDurationSec))
          ? Number(ro.segmentDurationSec)
          : (Number(opts.segmentDurationSec) || 3);
        const collectedSegments = [];
        const baseSamples = await sampleForDuration(Math.min(1000, segDurSec * 500), myToken, function (ratio) {
          elGuide.innerHTML = '<strong>单眼人脸跟踪：采集居中基线</strong><div>请正对屏幕保持居中静止</div>' +
            '<div style="height:6px;background:#1e293b;border-radius:99px;margin-top:6px;overflow:hidden;">' +
            '<div style="height:100%;width:' + Math.round(ratio * 100) + '%;background:#818cf8;"></div></div>';
        });
        collectedSegments.push({ id: 'stationary', samples: baseSamples });

        for (let i = 0; i < MONO_FACE_DIRECTIONS.length; i++) {
          if (disposed || myToken !== cancelToken) break;
          const def = MONO_FACE_DIRECTIONS[i];
          const segSamples = await sampleForDuration(segDurSec * 1000, myToken, function (ratio, relMs) {
            const sec = (relMs / 1000).toFixed(1);
            elGuide.innerHTML = '<strong>单眼人脸跟踪 (' + (i + 1) + '/' + MONO_FACE_DIRECTIONS.length + ') · ' +
              escapeHtml(def.titleZh) + ' (' + sec + 's / ' + segDurSec + 's)</strong>' +
              '<div>' + escapeHtml(def.instructionZh) + '</div>' +
              '<div style="height:6px;background:#1e293b;border-radius:99px;margin-top:6px;overflow:hidden;">' +
              '<div style="height:100%;width:' + Math.round(ratio * 100) + '%;background:#6366f1;"></div></div>';
          });
          const pngB64 = await captureAppPngBase64(app);
          if (pngB64) {
            screenshots.push({ name: 'mono_face_' + def.id, label: def.titleZh, pngBase64: pngB64 });
          }
          collectedSegments.push({ id: def.id, samples: segSamples });
        }

        const evaluation = evaluateMonoFaceDirection(collectedSegments, ro);
        report = {
          testId: 'monoFace',
          titleZh: '单眼人脸跟踪方向校验',
          createdAt: new Date().toISOString(),
          segmentDurationSec: segDurSec,
          evaluation,
          segments: collectedSegments
        };
      } else {
        throw new Error('Unknown self-check testId: ' + testId);
      }

      lastReport = report;
      lastScreenshots = screenshots;
      elGuide.style.display = 'none';
      const isInvalid = report.evaluation && report.evaluation.valid === false;
      elStatus.textContent = isInvalid
        ? '无效 (ARCore 未跟踪 / insufficient_features)'
        : (report.evaluation.pass ? '通过 (PASS)' : '未通过 (FAIL)');

      let uploadResp = null;
      const shouldUpload = ro.autoUpload !== undefined ? Boolean(ro.autoUpload) : (opts.autoUpload !== false);
      if (shouldUpload) {
        elStatus.textContent = '上传证据包中…';
        uploadResp = await uploadResult(report, screenshots, ro);
        elStatus.textContent = isInvalid
          ? '无效 · 已上传'
          : (report.evaluation.pass ? '通过 · 已上传' : '未通过 · 已上传');
      }
      renderResultTable(report, uploadResp);
      return { report, screenshotsCount: screenshots.length, upload: uploadResp };
    } finally {
      running = false;
    }
  }

  overlay.querySelector('#sc4d-btn-ruler').addEventListener('click', function () { runTest('ruler20cm'); });
  overlay.querySelector('#sc4d-btn-drift').addEventListener('click', function () { runTest('drift60s'); });
  overlay.querySelector('#sc4d-btn-face').addEventListener('click', function () { runTest('monoFace'); });
  overlay.querySelector('#sc4d-btn-motion').addEventListener('click', function () { runTest('arcoreMotion'); });

  function close() {
    if (disposed) return;
    disposed = true;
    cancelToken += 1;
    if (liveRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(liveRafId);
    }
    if (overlay.parentNode) {
      overlay.parentNode.removeChild(overlay);
    }
    if (typeof window !== 'undefined' && window.__fourDgsSelfCheck === handle) {
      delete window.__fourDgsSelfCheck;
    }
  }

  overlay.querySelector('#sc4d-close').addEventListener('click', close);

  const handle = {
    close,
    runTest,
    uploadLastResult: function (uploadOpts) {
      if (!lastReport) return Promise.resolve({ ok: false, error: 'No self-check result yet' });
      return uploadResult(lastReport, lastScreenshots, uploadOpts);
    },
    getState: function () {
      return {
        disposed,
        running,
        lastReport,
        lastUploadResp
      };
    }
  };

  if (typeof window !== 'undefined') {
    window.__fourDgsSelfCheck = handle;
  }
  return handle;
}

export default {
  MONO_FACE_DIRECTIONS,
  isHealthyArcoreTrackingState,
  evaluateRuler20cm,
  evaluateStaticDrift60s,
  evaluateArcoreMotion6Dof,
  evaluateMonoFaceDirection,
  openClientSelfCheck
};
