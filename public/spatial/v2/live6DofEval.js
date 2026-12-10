/**
 * Spatial v2 Guided Micro-6DoF Self-Check Segments & Auto-Pass Judge (`live6DofEval.js`).
 * Pure zero-DOM module shared by in-app UI, telemetry server, and AI-Node CLI judge.
 */

export const SELF_CHECK_SEGMENTS = Object.freeze([
  Object.freeze({ id: 'stationary', index: 0, titleZh: '1/9 保持静止', instructionZh: '请自然端稳手机，头部与手机均保持静止 3 秒', durationMs: 3000, kind: 'stationary' }),
  Object.freeze({ id: 'head_left', index: 1, titleZh: '2/9 头向左移', instructionZh: '手机拿稳不动，头向左平移 ≥ 4cm 并保持', durationMs: 3000, kind: 'motion', axis: 'x', sign: -1, minAmpM: 0.030 }),
  Object.freeze({ id: 'head_right', index: 2, titleZh: '3/9 头向右移', instructionZh: '手机拿稳不动，头向右平移 ≥ 4cm 并保持', durationMs: 3000, kind: 'motion', axis: 'x', sign: +1, minAmpM: 0.030 }),
  Object.freeze({ id: 'head_up', index: 3, titleZh: '4/9 头向上移', instructionZh: '手机拿稳不动，头向上移动 ≥ 4cm 并保持', durationMs: 3000, kind: 'motion', axis: 'y', sign: +1, minAmpM: 0.030 }),
  Object.freeze({ id: 'head_down', index: 4, titleZh: '5/9 头向下移', instructionZh: '手机拿稳不动，头向下移动 ≥ 4cm 并保持', durationMs: 3000, kind: 'motion', axis: 'y', sign: -1, minAmpM: 0.030 }),
  Object.freeze({ id: 'closer', index: 5, titleZh: '6/9 靠近屏幕', instructionZh: '手机拿稳不动，头向屏幕靠近 ≥ 6cm 并保持', durationMs: 3000, kind: 'motion', axis: 'z', sign: -1, minAmpM: 0.050 }),
  Object.freeze({ id: 'farther', index: 6, titleZh: '7/9 远离屏幕', instructionZh: '手机拿稳不动，头远离屏幕后仰 ≥ 6cm 并保持', durationMs: 3000, kind: 'motion', axis: 'z', sign: +1, minAmpM: 0.050 }),
  Object.freeze({ id: 'phone_left', index: 7, titleZh: '8/9 头不动·手机向左', instructionZh: '头保持不动，将手机水平向左平移 ≥ 4cm 并保持', durationMs: 3000, kind: 'motion', axis: 'x', sign: +1, minAmpM: 0.030 }),
  Object.freeze({ id: 'phone_right', index: 8, titleZh: '9/9 头不动·手机向右', instructionZh: '头保持不动，将手机水平向右平移 ≥ 4cm 并保持', durationMs: 3000, kind: 'motion', axis: 'x', sign: -1, minAmpM: 0.030 })
]);

export const SELF_CHECK_THRESHOLDS = Object.freeze({
  stationarySettleMs: 300, stationaryMaxRmsMm: 1.5, stationaryMinHealthyRatio: 0.8,
  motionSettleMs: 600, motionPeakWindowHalfMs: 125, maxCrossAxisRatio: 0.30,
  minLatencySamples: 20, maxPoseLatencyP95Ms: 60.0, minPsnrDb: 30.0
});

const ALLOWED_LIVE_SOURCES = new Set(['native', 'mediapipe']);
const HEALTHY_TRACKING_STATES = new Set(['tracking', 'normal', 'face', 'face_tracking', 'mediapipe_face', 'active', 'ok']);
const roundNum = (val, digits = 4) => (Number.isFinite(val) ? Number(val.toFixed(digits)) : null);

export function isLiveTrackingSampleHealthy(sample, fallbackSource = '') {
  const src = String(sample?.source || fallbackSource || '').trim().toLowerCase();
  if (!ALLOWED_LIVE_SOURCES.has(src)) return false;
  if (String(sample?.mode || '').trim().toLowerCase() === 'replay') return false;
  return HEALTHY_TRACKING_STATES.has(String(sample?.trackingState ?? 'tracking').trim().toLowerCase());
}

export function computeLiveDisplacementProgress(segDef, eyePose, baseline = { x: 0, y: 0, z: 0 }) {
  if (!segDef || segDef.kind !== 'motion') return { signedM: 0, signedCm: 0, targetCm: 0, ratio: 1, met: true };
  const vec = {
    x: (Number(eyePose?.x) || 0) - (Number(baseline?.x) || 0),
    y: (Number(eyePose?.y) || 0) - (Number(baseline?.y) || 0),
    z: (Number(eyePose?.z) || 0) - (Number(baseline?.z) || 0)
  };
  const signedM = segDef.sign * vec[segDef.axis];
  const ratio = segDef.minAmpM > 0 ? Math.max(0, Math.min(1.5, signedM / segDef.minAmpM)) : 0;
  return {
    signedM, signedCm: roundNum(signedM * 100, 2), targetCm: roundNum(segDef.minAmpM * 100, 1),
    ratio: roundNum(ratio, 3), met: signedM >= segDef.minAmpM
  };
}

function summarizeLatency(samplesMs, fallbackStats = null) {
  const valid = samplesMs.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (valid.length === 0 && fallbackStats && Number(fallbackStats.sampleCount) > 0) {
    const sc = Number(fallbackStats.sampleCount) || 0, p95 = Number(fallbackStats.p95Ms);
    return {
      sampleCount: sc, meanMs: roundNum(Number(fallbackStats.meanMs), 2),
      p50Ms: roundNum(Number(fallbackStats.p50Ms), 2), p95Ms: roundNum(p95, 2),
      maxMs: roundNum(Number(fallbackStats.maxMs), 2),
      pass: sc >= SELF_CHECK_THRESHOLDS.minLatencySamples && p95 <= SELF_CHECK_THRESHOLDS.maxPoseLatencyP95Ms
    };
  }
  const n = valid.length;
  if (n === 0) return { sampleCount: 0, meanMs: null, p50Ms: null, p95Ms: null, maxMs: null, pass: false };
  const sum = valid.reduce((acc, v) => acc + v, 0);
  const p50 = valid[Math.min(n - 1, Math.max(0, Math.ceil(0.5 * n) - 1))];
  const p95 = valid[Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1))];
  return {
    sampleCount: n, meanMs: roundNum(sum / n, 2), p50Ms: roundNum(p50, 2),
    p95Ms: roundNum(p95, 2), maxMs: roundNum(valid[n - 1], 2),
    pass: n >= SELF_CHECK_THRESHOLDS.minLatencySamples && p95 <= SELF_CHECK_THRESHOLDS.maxPoseLatencyP95Ms
  };
}

export function evaluateSelfCheckRun(runData = {}) {
  const rawMode = String(runData.mode || runData.poseMode || runData.headPoseSummary?.mode || 'face').trim().toLowerCase();
  const topSource = String(runData.source || runData.headPoseSummary?.source || '').trim().toLowerCase();
  const segInputList = Array.isArray(runData.segments) ? runData.segments : [];
  const segById = new Map(segInputList.filter((s) => s && s.id).map((s) => [s.id, s]));

  let anyReplaySample = rawMode === 'replay' || topSource === 'replay';
  const allLatencyMs = Array.isArray(runData.latencySamplesMs) ? [...runData.latencySamplesMs] : [];
  for (const seg of segInputList) {
    for (const smp of seg?.samples || []) {
      if (String(smp?.mode || '').toLowerCase() === 'replay' || String(smp?.source || '').toLowerCase() === 'replay') anyReplaySample = true;
      const lat = Number(smp?.poseLatencyMs);
      if (Number.isFinite(lat) && lat > 0) allLatencyMs.push(lat);
    }
  }
  const antiReplayOk = !anyReplaySample;

  const statSamples = Array.isArray(segById.get('stationary')?.samples) ? segById.get('stationary').samples : [];
  const postSettle = statSamples.filter((s) => Number(s?.relMs) >= SELF_CHECK_THRESHOLDS.stationarySettleMs);
  const statEvalSamples = postSettle.length >= 5 ? postSettle : statSamples;

  let baseline = { x: 0, y: 0, z: 0 }, unclampedBaseline = { x: 0, y: 0, z: 0 }, stationaryResult;
  if (statEvalSamples.length === 0) {
    stationaryResult = { id: 'stationary', sampleCount: 0, source: topSource || 'unknown', healthySampleRatio: 0, rmsMm: null, maxMm: null, pass: false };
  } else {
    let sx = 0, sy = 0, sz = 0, ux = 0, uy = 0, uz = 0, healthyCount = 0;
    const srcCounts = new Map();
    for (const s of statEvalSamples) {
      const ep = s?.eyePose || {}, up = s?.unclampedEyePose || ep;
      sx += Number(ep.x) || 0; sy += Number(ep.y) || 0; sz += Number(ep.z) || 0;
      ux += Number(up.x) || 0; uy += Number(up.y) || 0; uz += Number(up.z) || 0;
      const src = String(s?.source || topSource || 'unknown').trim().toLowerCase();
      srcCounts.set(src, (srcCounts.get(src) || 0) + 1);
      if (isLiveTrackingSampleHealthy(s, topSource)) healthyCount += 1;
    }
    const n = statEvalSamples.length;
    baseline = { x: sx / n, y: sy / n, z: sz / n };
    unclampedBaseline = { x: ux / n, y: uy / n, z: uz / n };
    let sqSum = 0, maxDistM = 0;
    for (const s of statEvalSamples) {
      const ep = s?.eyePose || {};
      const dx = (Number(ep.x) || 0) - baseline.x, dy = (Number(ep.y) || 0) - baseline.y, dz = (Number(ep.z) || 0) - baseline.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      sqSum += d2;
      if (Math.sqrt(d2) > maxDistM) maxDistM = Math.sqrt(d2);
    }
    const rmsMm = 1000 * Math.sqrt(sqSum / n), healthyRatio = healthyCount / n;
    let dominantSource = topSource || 'unknown', bestCnt = 0;
    for (const [k, cnt] of srcCounts.entries()) { if (cnt > bestCnt) { dominantSource = k; bestCnt = cnt; } }
    const pass =
      n >= 5 && antiReplayOk && ALLOWED_LIVE_SOURCES.has(dominantSource) &&
      healthyRatio >= SELF_CHECK_THRESHOLDS.stationaryMinHealthyRatio && rmsMm <= SELF_CHECK_THRESHOLDS.stationaryMaxRmsMm;
    stationaryResult = {
      id: 'stationary', sampleCount: n, source: dominantSource,
      healthySampleRatio: roundNum(healthyRatio, 4), rmsMm: roundNum(rmsMm, 3), maxMm: roundNum(maxDistM * 1000, 3), pass
    };
  }

  const segmentResults = [{ ...SELF_CHECK_SEGMENTS[0], ...stationaryResult }];
  let motionPassCount = 0;
  for (let i = 1; i < SELF_CHECK_SEGMENTS.length; i++) {
    const def = SELF_CHECK_SEGMENTS[i];
    const samples = Array.isArray(segById.get(def.id)?.samples) ? segById.get(def.id).samples : [];
    const post600 = samples.filter((s) => Number(s?.relMs) >= SELF_CHECK_THRESHOLDS.motionSettleMs);
    const pool = post600.length > 0 ? post600 : samples;
    if (pool.length === 0) {
      segmentResults.push({
        ...def, sampleCount: 0, healthySampleRatio: 0, peakVecM: { x: 0, y: 0, z: 0 },
        signedPrimaryM: 0, signedPrimaryCm: 0, crossAxisRatio: null, crossAxisPct: null,
        directionOk: false, amplitudeOk: false, crossAxisOk: false, pass: false
      });
      continue;
    }
    const deltas = pool.map((s) => {
      const p = s?.unclampedEyePose || s?.eyePose || {}, b = s?.unclampedEyePose ? unclampedBaseline : baseline;
      return {
        relMs: Number(s?.relMs) || 0, healthy: isLiveTrackingSampleHealthy(s, topSource),
        x: (Number(p.x) || 0) - b.x, y: (Number(p.y) || 0) - b.y, z: (Number(p.z) || 0) - b.z
      };
    });
    let bestIdx = 0, bestProj = -Infinity, healthyCnt = 0;
    for (let j = 0; j < deltas.length; j++) {
      if (deltas[j].healthy) healthyCnt += 1;
      const proj = def.sign * deltas[j][def.axis];
      if (proj > bestProj) { bestProj = proj; bestIdx = j; }
    }
    const peakT = deltas[bestIdx].relMs;
    const win = deltas.filter((d) => Math.abs(d.relMs - peakT) <= SELF_CHECK_THRESHOLDS.motionPeakWindowHalfMs);
    const wArr = win.length > 0 ? win : [deltas[bestIdx]];
    let wx = 0, wy = 0, wz = 0;
    for (const w of wArr) { wx += w.x; wy += w.y; wz += w.z; }
    const peakVec = { x: wx / wArr.length, y: wy / wArr.length, z: wz / wArr.length };
    const signedPrimaryM = def.sign * peakVec[def.axis];
    const directionOk = signedPrimaryM > 0, amplitudeOk = signedPrimaryM >= def.minAmpM;
    const otherAxes = ['x', 'y', 'z'].filter((a) => a !== def.axis);
    const maxOtherAbsM = Math.max(Math.abs(peakVec[otherAxes[0]]), Math.abs(peakVec[otherAxes[1]]));
    const crossAxisRatio = signedPrimaryM > 1e-6 ? maxOtherAbsM / signedPrimaryM : Infinity;
    const crossAxisOk = crossAxisRatio <= SELF_CHECK_THRESHOLDS.maxCrossAxisRatio;
    const healthyRatio = healthyCnt / deltas.length;
    const pass = Boolean(antiReplayOk && pool.length >= 3 && healthyRatio >= 0.5 && directionOk && amplitudeOk && crossAxisOk);
    if (pass) motionPassCount += 1;
    segmentResults.push({
      ...def, sampleCount: samples.length, healthySampleRatio: roundNum(healthyRatio, 4), peakRelMs: roundNum(peakT, 1),
      peakVecM: { x: roundNum(peakVec.x, 5), y: roundNum(peakVec.y, 5), z: roundNum(peakVec.z, 5) },
      signedPrimaryM: roundNum(signedPrimaryM, 5), signedPrimaryCm: roundNum(signedPrimaryM * 100, 2),
      maxOtherAbsCm: roundNum(maxOtherAbsM * 100, 2),
      crossAxisRatio: Number.isFinite(crossAxisRatio) ? roundNum(crossAxisRatio, 4) : null,
      crossAxisPct: Number.isFinite(crossAxisRatio) ? roundNum(crossAxisRatio * 100, 1) : null,
      directionOk, amplitudeOk, crossAxisOk, pass
    });
  }

  const motionAllPass = motionPassCount === 8;
  const latency = summarizeLatency(allLatencyMs, runData.latencyStats);
  latency.pass = Boolean(antiReplayOk && latency.pass);

  const rawPsnrMap = runData.psnrBySegment && typeof runData.psnrBySegment === 'object' ? runData.psnrBySegment : null;
  let psnr;
  if (!rawPsnrMap || Object.keys(rawPsnrMap).length === 0) {
    psnr = {
      evaluated: false, status: 'pending_ai_node', labelZh: '已上传服务器，待 AI 节点参考渲染比对 (≥30dB)',
      thresholdDb: SELF_CHECK_THRESHOLDS.minPsnrDb, minPsnrDb: null, meanPsnrDb: null, pass: null, bySegment: null
    };
  } else {
    const bySeg = {}, vals = [];
    let allSegPass = true;
    for (const def of SELF_CHECK_SEGMENTS) {
      const entry = rawPsnrMap[def.id];
      const db = typeof entry === 'number' ? entry : Number(entry?.psnrSamePoseDb ?? entry?.psnrDb);
      const vsCenterDb = typeof entry === 'object' && entry !== null ? Number(entry.psnrVsCenterDb) : NaN;
      const segPass = Number.isFinite(db) && db >= SELF_CHECK_THRESHOLDS.minPsnrDb;
      if (!segPass) allSegPass = false;
      if (Number.isFinite(db)) vals.push(db);
      bySeg[def.id] = { psnrSamePoseDb: roundNum(db, 2), psnrVsCenterDb: Number.isFinite(vsCenterDb) ? roundNum(vsCenterDb, 2) : null, pass: segPass };
    }
    const minDb = vals.length === SELF_CHECK_SEGMENTS.length ? Math.min(...vals) : null;
    const meanDb = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    psnr = {
      evaluated: true, status: allSegPass ? 'pass' : 'fail',
      labelZh: allSegPass ? 'AI 节点参考渲染比对通过' : 'AI 节点参考渲染比对未达标 (<30dB)',
      thresholdDb: SELF_CHECK_THRESHOLDS.minPsnrDb, minPsnrDb: roundNum(minDb, 2), meanPsnrDb: roundNum(meanDb, 2),
      pass: allSegPass, bySegment: bySeg
    };
  }

  const devicePass = Boolean(antiReplayOk && stationaryResult.pass && motionAllPass && latency.pass);
  const overallPass = psnr.evaluated ? Boolean(devicePass && psnr.pass) : devicePass;
  return {
    mode: rawMode, source: stationaryResult.source || topSource || 'unknown', antiReplayOk,
    baseline: { x: roundNum(baseline.x, 5), y: roundNum(baseline.y, 5), z: roundNum(baseline.z, 5) },
    stationary: stationaryResult, segments: segmentResults, motionPassCount, motionTotalCount: 8, motionAllPass,
    latency, psnr, devicePass, overallPass, fullGatePass: Boolean(devicePass && psnr.evaluated && psnr.pass)
  };
}
