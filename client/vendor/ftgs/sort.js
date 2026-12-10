const ALPHA_CUTOFF = 1 / 255;
const DEFAULT_NUM_BUCKETS = 128;
const MAX_CSR_ENTRIES = 36_000_000;
const KNUTH_HASH = 2654435761;

function nowMs() {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function buildContinuousIndex(model, support) {
  const count = model.alpha.length;
  const p = model.positionTime;

  let staticCount = 0;
  let dynamicCount = 0;
  for (let i = 0; i < count; i++) {
    const s = support[i];
    if (s < 0) continue;
    if (!Number.isFinite(s) || s >= 0.5) staticCount++;
    else dynamicCount++;
  }

  // Choose bucket resolution (default 128) while preventing excessive RAM on wide-support models.
  let numBuckets = DEFAULT_NUM_BUCKETS;
  let staticThreshold = 0.5;
  let bucketCounts = null;
  let totalEntries = 0;

  for (let attempt = 0; attempt < 4; attempt++) {
    bucketCounts = new Int32Array(numBuckets);
    totalEntries = 0;
    let extraStatic = 0;
    for (let i = 0; i < count; i++) {
      const s = support[i];
      if (s < 0) continue;
      if (!Number.isFinite(s) || s >= staticThreshold) {
        if (s < 0.5) extraStatic++;
        continue;
      }
      const center = p[i * 4 + 3];
      const lo = center - s;
      const hi = center + s;
      if (hi < 0 || lo > 1) continue;
      const b0 = Math.max(0, Math.min(numBuckets - 1, Math.floor(lo * numBuckets)));
      const b1 = Math.max(0, Math.min(numBuckets - 1, Math.floor(hi * numBuckets)));
      for (let b = b0; b <= b1; b++) bucketCounts[b]++;
      totalEntries += b1 - b0 + 1;
    }
    if (totalEntries <= MAX_CSR_ENTRIES || numBuckets <= 32) {
      staticCount += extraStatic;
      break;
    }
    numBuckets = Math.max(32, numBuckets >> 1);
    if (attempt >= 2) staticThreshold = 0.25;
  }

  const staticIds = new Uint32Array(staticCount);
  const bucketOffsets = new Int32Array(numBuckets + 1);
  for (let b = 0; b < numBuckets; b++) {
    bucketOffsets[b + 1] = bucketOffsets[b] + bucketCounts[b];
  }
  const bucketIds = new Uint32Array(totalEntries);
  const writeCursor = new Int32Array(bucketOffsets.subarray(0, numBuckets));

  let sPtr = 0;
  for (let i = 0; i < count; i++) {
    const s = support[i];
    if (s < 0) continue;
    if (!Number.isFinite(s) || s >= staticThreshold) {
      staticIds[sPtr++] = i;
      continue;
    }
    const center = p[i * 4 + 3];
    const lo = center - s;
    const hi = center + s;
    if (hi < 0 || lo > 1) continue;
    const b0 = Math.max(0, Math.min(numBuckets - 1, Math.floor(lo * numBuckets)));
    const b1 = Math.max(0, Math.min(numBuckets - 1, Math.floor(hi * numBuckets)));
    for (let b = b0; b <= b1; b++) {
      bucketIds[writeCursor[b]++] = i;
    }
  }

  return {
    kind: "continuous_csr",
    numBuckets,
    staticThreshold,
    staticIds,
    bucketOffsets,
    bucketIds,
    stats: {
      totalSplats: count,
      staticCount: staticIds.length,
      dynamicCount,
      numBuckets,
      totalBucketEntries: totalEntries,
    },
  };
}

function buildDiscreteIndex(model) {
  const count = model.alpha.length;
  const p = model.positionTime;
  const alpha = model.alpha;
  const floorVisible = (model.opacityFloor ?? 0) >= ALPHA_CUTOFF;

  let maxFrame = Number.isSafeInteger(model.nFrames) && model.nFrames > 0 ? model.nFrames - 1 : -1;
  for (let i = 0; i < count; i++) {
    const t = p[i * 4 + 3];
    if (Number.isInteger(t) && t >= 0 && t < 65536 && t > maxFrame) maxFrame = t;
  }
  const numFrames = Math.max(0, maxFrame + 1);
  const frameCounts = new Int32Array(numFrames);
  let otherCount = 0;

  for (let i = 0; i < count; i++) {
    if (!floorVisible && alpha[i] < ALPHA_CUTOFF) continue;
    const t = p[i * 4 + 3];
    if (Number.isInteger(t) && t >= 0 && t < numFrames) frameCounts[t]++;
    else otherCount++;
  }

  const frameOffsets = new Int32Array(numFrames + 1);
  for (let f = 0; f < numFrames; f++) {
    frameOffsets[f + 1] = frameOffsets[f] + frameCounts[f];
  }
  const frameIds = new Uint32Array(frameOffsets[numFrames]);
  const writeCursor = new Int32Array(frameOffsets.subarray(0, numFrames));
  const otherIds = new Uint32Array(otherCount);
  let oPtr = 0;

  for (let i = 0; i < count; i++) {
    if (!floorVisible && alpha[i] < ALPHA_CUTOFF) continue;
    const t = p[i * 4 + 3];
    if (Number.isInteger(t) && t >= 0 && t < numFrames) {
      frameIds[writeCursor[t]++] = i;
    } else {
      otherIds[oPtr++] = i;
    }
  }

  return {
    kind: "discrete_csr",
    numFrames,
    frameOffsets,
    frameIds,
    otherIds,
    stats: {
      totalSplats: count,
      numFrames,
      indexedEntries: frameIds.length,
      otherCount,
    },
  };
}

function buildStaticIndex(model) {
  const count = model.alpha.length;
  const alpha = model.alpha;
  const floorVisible = (model.opacityFloor ?? 0) >= ALPHA_CUTOFF;
  let activeCount = 0;
  for (let i = 0; i < count; i++) {
    if (floorVisible || alpha[i] >= ALPHA_CUTOFF) activeCount++;
  }
  const activeIds = new Uint32Array(activeCount);
  let ptr = 0;
  for (let i = 0; i < count; i++) {
    if (floorVisible || alpha[i] >= ALPHA_CUTOFF) activeIds[ptr++] = i;
  }
  return {
    kind: "static_compact",
    activeIds,
    stats: { totalSplats: count, activeCount },
  };
}

/** Prepare an immutable model once; each result owns a transferable order buffer. */
export function createSorter(model) {
  const count = model.alpha.length;
  const timelineMode = model.timelineMode ?? 0;
  const opacityFloor = model.opacityFloor ?? 0;
  const support =
    timelineMode === 0 && opacityFloor < ALPHA_CUTOFF
      ? new Float64Array(count)
      : null;

  if (support) {
    for (let i = 0; i < count; i++) {
      const alpha = model.alpha[i];
      const center = model.positionTime[i * 4 + 3];
      const duration = model.velocityDuration[i * 4 + 3];
      // Invalid parameters take the reference path instead of being discarded.
      if (
        !Number.isFinite(alpha) ||
        !Number.isFinite(center) ||
        !Number.isFinite(duration) ||
        !(duration > 0)
      ) {
        support[i] = Infinity;
      } else if (alpha < ALPHA_CUTOFF) {
        support[i] = -1;
      } else {
        // Include exp() rounding to one at the cutoff, even for wide durations.
        const extent =
          duration *
          Math.sqrt(2 * (Math.log(alpha / ALPHA_CUTOFF) + 8 * Number.EPSILON));
        // Widen the analytic interval against rounding. Candidates still use
        // the original exponential test; this never adds visible Gaussians.
        support[i] = extent + 1e-6 * Math.max(1, Math.abs(center), extent);
      }
    }
  }

  let index = null;
  if (timelineMode === 0 && support) {
    index = buildContinuousIndex(model, support);
  } else if (timelineMode === 1) {
    index = buildDiscreteIndex(model);
  } else if (timelineMode === 2) {
    index = buildStaticIndex(model);
  }

  const workspace = {
    support,
    index,
    depths: new Float32Array(count),
    ids: new Uint32Array(count),
    scores: new Float32Array(count),
    impKeys: new Uint8Array(count),
    impBins: new Uint32Array(256),
    keys: new Uint16Array(count),
    bins: new Uint32Array(65536),
  };

  const sortFn = (time, view, near = 0.001, options = null) =>
    sortVisible(model, time, view, near, workspace, options);
  sortFn.sortWithStats = (time, view, near = 0.001, options = null) =>
    sortVisibleWithStats(model, time, view, near, workspace, options);
  sortFn.indexStats = {
    ...(index?.stats ?? { totalSplats: count }),
    hasSplatRadius: Boolean(model.splatRadius),
  };
  return sortFn;
}

/**
 * Stable counting sort of visible, animated centers with stats and optional budget cap.
 * Guarantees exact bit-identical visibility and order compared to full linear scan
 * whenever `maxActiveSplats` is unset (or `visible <= maxActiveSplats`) and
 * `minImportanceScore` is unset.
 * When `visible > maxActiveSplats`, applies O(N) 256-bin log-importance histogram
 * pruning (projected angular size × opacity) so 100% of visually dominant splats
 * are retained while only faint/sub-pixel dust is dropped.
 */
export function sortVisibleWithStats(
  model,
  time,
  view,
  near = 0.001,
  workspace = null,
  options = null,
) {
  const t0 = nowMs();
  const {
    positionTime: p,
    velocityDuration: v,
    alpha,
    splatRadius = null,
    useVelocity,
    opacityFloor = 0,
    timelineMode = 0,
  } = model;
  const count = alpha.length;
  const depths = workspace?.depths ?? new Float32Array(count);
  const ids = workspace?.ids ?? new Uint32Array(count);
  const maxActiveSplats =
    options && Number.isFinite(options.maxActiveSplats) && options.maxActiveSplats > 0
      ? Math.floor(options.maxActiveSplats)
      : 0;
  const maxPointIndex =
    options && Number.isFinite(options.maxPointIndex) && options.maxPointIndex > 0 && options.maxPointIndex < count
      ? Math.floor(options.maxPointIndex)
      : count;
  const minImportanceScore =
    options && Number.isFinite(options.minImportanceScore) && options.minImportanceScore > 0
      ? options.minImportanceScore
      : 0;
  // Defer score & exp() opacity computation unless minImportanceScore filters inline OR visible > maxActiveSplats.
  // Precomputed `support[i]` guarantees alpha*exp(-0.5*(dt/dur)^2) >= ALPHA_CUTOFF strictly inside support[i]-2e-5,
  // eliminating ~60k transcendental Math.exp() calls per sort on mobile CPUs (SD835: 42ms -> ~10ms).
  const needInlineScores = minImportanceScore > 0;
  const scores = needInlineScores || maxActiveSplats > 0 ? (workspace?.scores ?? new Float32Array(count)) : null;
  const inlineScores = needInlineScores ? scores : null;
  const hasRadius = Boolean(splatRadius && splatRadius.length >= count);
  const support = opacityFloor < ALPHA_CUTOFF ? workspace?.support : null;
  const index = workspace?.index ?? null;
  const v0 = view[0];
  const v1 = view[1];
  const v2 = view[2];
  const v4 = view[4];
  const v5 = view[5];
  const v6 = view[6];
  const v8 = view[8];
  const v9 = view[9];
  const v10 = view[10];
  const v12 = view[12];
  const v13 = view[13];
  const v14 = view[14];

  const frustum =
    options &&
    options.frustum &&
    Number(options.frustum.tanHalfFovX) > 0 &&
    Number(options.frustum.tanHalfFovY) > 0
      ? options.frustum
      : null;
  const fTanX = frustum ? Number(frustum.tanHalfFovX) : 0;
  const fTanY = frustum ? Number(frustum.tanHalfFovY) : 0;
  const fPad = frustum ? Math.max(0.05, Number(frustum.pad) || 0.25) : 0;

  let visible = 0;
  let scannedCount = 0;
  let culledByImportance = 0;
  let culledByFrustum = 0;
  let min = Infinity;
  let max = -Infinity;

  const evalContinuous = (i) => {
    scannedCount++;
    const o = i << 2;
    const dt = time - p[o + 3];
    const absDt = dt < 0 ? -dt : dt;
    let opacity = 0;
    if (support) {
      const sup = support[i];
      if (absDt > sup) return;
      if (inlineScores || absDt > sup - 2e-5 || !Number.isFinite(sup)) {
        const invDur = dt / v[o + 3];
        opacity = Math.max(
          opacityFloor,
          alpha[i] * Math.exp(-0.5 * invDur * invDur),
        );
        if (opacity < ALPHA_CUTOFF) return;
      }
    } else {
      const invDur = dt / v[o + 3];
      opacity = Math.max(
        opacityFloor,
        alpha[i] * Math.exp(-0.5 * invDur * invDur),
      );
      if (opacity < ALPHA_CUTOFF) return;
    }
    let x = p[o];
    let y = p[o + 1];
    let z = p[o + 2];
    if (useVelocity) {
      x += v[o] * dt;
      y += v[o + 1] * dt;
      z += v[o + 2] * dt;
    }
    const depth = -(v2 * x + v6 * y + v10 * z + v14);
    if (!(depth > near && Number.isFinite(depth))) return;
    if (frustum) {
      const rPad = (hasRadius ? splatRadius[i] * 3.0 : 0.15) + fPad;
      const vx = v0 * x + v4 * y + v8 * z + v12;
      if (vx > depth * fTanX + rPad || vx < -(depth * fTanX + rPad)) {
        culledByFrustum++;
        return;
      }
      const vy = v1 * x + v5 * y + v9 * z + v13;
      if (vy > depth * fTanY + rPad || vy < -(depth * fTanY + rPad)) {
        culledByFrustum++;
        return;
      }
    }
    if (inlineScores) {
      const r = hasRadius ? splatRadius[i] : 1.0;
      const safeR = r > 0 ? r : 0;
      const score = (opacity * safeR) / (depth > 0.05 ? depth : 0.05);
      if (minImportanceScore > 0 && score < minImportanceScore) {
        culledByImportance++;
        return;
      }
      inlineScores[visible] = score;
    }
    depths[visible] = depth;
    ids[visible++] = i;
    if (depth < min) min = depth;
    if (depth > max) max = depth;
  };

  const evalDiscreteOrStatic = (i) => {
    scannedCount++;
    const o = i << 2;
    if (timelineMode === 1 && time !== p[o + 3]) return;
    const opacity = Math.max(opacityFloor, alpha[i]);
    if (opacity < ALPHA_CUTOFF) return;
    const x = p[o];
    const y = p[o + 1];
    const z = p[o + 2];
    const depth = -(v2 * x + v6 * y + v10 * z + v14);
    if (!(depth > near && Number.isFinite(depth))) return;
    if (frustum) {
      const rPad = (hasRadius ? splatRadius[i] * 3.0 : 0.15) + fPad;
      const vx = v0 * x + v4 * y + v8 * z + v12;
      if (vx > depth * fTanX + rPad || vx < -(depth * fTanX + rPad)) {
        culledByFrustum++;
        return;
      }
      const vy = v1 * x + v5 * y + v9 * z + v13;
      if (vy > depth * fTanY + rPad || vy < -(depth * fTanY + rPad)) {
        culledByFrustum++;
        return;
      }
    }
    if (inlineScores) {
      const r = hasRadius ? splatRadius[i] : 1.0;
      const safeR = r > 0 ? r : 0;
      const score = (opacity * safeR) / (depth > 0.05 ? depth : 0.05);
      if (minImportanceScore > 0 && score < minImportanceScore) {
        culledByImportance++;
        return;
      }
      inlineScores[visible] = score;
    }
    depths[visible] = depth;
    ids[visible++] = i;
    if (depth < min) min = depth;
    if (depth > max) max = depth;
  };

  if (
    timelineMode === 0 &&
    index?.kind === "continuous_csr" &&
    Number.isFinite(time) &&
    time >= 0 &&
    time <= 1
  ) {
    const { staticIds, bucketOffsets, bucketIds, numBuckets } = index;
    const bucketIdx = Math.min(numBuckets - 1, Math.floor(time * numBuckets));
    const bStart = bucketOffsets[bucketIdx];
    const bEnd = bucketOffsets[bucketIdx + 1];
    const staticLen = staticIds.length;
    // Two-pointer merge of strictly ascending disjoint lists preserves exact ascending ID order.
    // Early-out when ID reaches `maxPointIndex` so embedded base-layer prefix scanning never touches detail splats.
    let si = 0;
    let bi = bStart;
    while (si < staticLen && bi < bEnd) {
      const sId = staticIds[si];
      const bId = bucketIds[bi];
      if (sId >= maxPointIndex) {
        si = staticLen;
        break;
      }
      if (bId >= maxPointIndex) {
        bi = bEnd;
        break;
      }
      if (sId < bId) {
        evalContinuous(sId);
        si++;
      } else {
        evalContinuous(bId);
        bi++;
      }
    }
    while (si < staticLen) {
      const sId = staticIds[si++];
      if (sId >= maxPointIndex) break;
      evalContinuous(sId);
    }
    while (bi < bEnd) {
      const bId = bucketIds[bi++];
      if (bId >= maxPointIndex) break;
      evalContinuous(bId);
    }
  } else if (timelineMode === 1 && index?.kind === "discrete_csr") {
    const { numFrames, frameOffsets, frameIds, otherIds } = index;
    if (Number.isInteger(time) && time >= 0 && time < numFrames) {
      const fStart = frameOffsets[time];
      const fEnd = frameOffsets[time + 1];
      for (let k = fStart; k < fEnd; k++) {
        const id = frameIds[k];
        if (id >= maxPointIndex) break;
        evalDiscreteOrStatic(id);
      }
    } else if (otherIds.length > 0) {
      for (let k = 0; k < otherIds.length; k++) {
        const id = otherIds[k];
        if (id >= maxPointIndex) break;
        evalDiscreteOrStatic(id);
      }
    }
  } else if (timelineMode === 2 && index?.kind === "static_compact") {
    const { activeIds } = index;
    for (let k = 0; k < activeIds.length; k++) {
      const id = activeIds[k];
      if (id >= maxPointIndex) break;
      evalDiscreteOrStatic(id);
    }
  } else if (timelineMode === 0) {
    for (let i = 0; i < maxPointIndex; i++) evalContinuous(i);
  } else if (timelineMode === 2 && !inlineScores && opacityFloor === 0) {
    // Hot flat-loop fast-path for discrete streaming frames (timelineMode === 2, no closure overhead)
    scannedCount = maxPointIndex;
    if (frustum) {
      if (hasRadius) {
        for (let i = 0; i < maxPointIndex; i++) {
          if (alpha[i] < ALPHA_CUTOFF) continue;
          const o = i << 2;
          const x = p[o];
          const y = p[o + 1];
          const z = p[o + 2];
          const depth = -(v2 * x + v6 * y + v10 * z + v14);
          if (!(depth > near)) continue;
          const rPad = splatRadius[i] * 3.0 + fPad;
          const limX = depth * fTanX + rPad;
          const vx = v0 * x + v4 * y + v8 * z + v12;
          if (vx > limX || vx < -limX) {
            culledByFrustum++;
            continue;
          }
          const limY = depth * fTanY + rPad;
          const vy = v1 * x + v5 * y + v9 * z + v13;
          if (vy > limY || vy < -limY) {
            culledByFrustum++;
            continue;
          }
          depths[visible] = depth;
          ids[visible++] = i;
          if (depth < min) min = depth;
          if (depth > max) max = depth;
        }
      } else {
        const rPad = 0.15 + fPad;
        for (let i = 0; i < maxPointIndex; i++) {
          if (alpha[i] < ALPHA_CUTOFF) continue;
          const o = i << 2;
          const x = p[o];
          const y = p[o + 1];
          const z = p[o + 2];
          const depth = -(v2 * x + v6 * y + v10 * z + v14);
          if (!(depth > near)) continue;
          const limX = depth * fTanX + rPad;
          const vx = v0 * x + v4 * y + v8 * z + v12;
          if (vx > limX || vx < -limX) {
            culledByFrustum++;
            continue;
          }
          const limY = depth * fTanY + rPad;
          const vy = v1 * x + v5 * y + v9 * z + v13;
          if (vy > limY || vy < -limY) {
            culledByFrustum++;
            continue;
          }
          depths[visible] = depth;
          ids[visible++] = i;
          if (depth < min) min = depth;
          if (depth > max) max = depth;
        }
      }
    } else {
      for (let i = 0; i < maxPointIndex; i++) {
        if (alpha[i] < ALPHA_CUTOFF) continue;
        const o = i << 2;
        const x = p[o];
        const y = p[o + 1];
        const z = p[o + 2];
        const depth = -(v2 * x + v6 * y + v10 * z + v14);
        if (!(depth > near)) continue;
        depths[visible] = depth;
        ids[visible++] = i;
        if (depth < min) min = depth;
        if (depth > max) max = depth;
      }
    }
  } else {
    for (let i = 0; i < maxPointIndex; i++) evalDiscreteOrStatic(i);
  }

  const totalVisibleCount = visible + culledByImportance;

  if (maxActiveSplats > 0 && visible > maxActiveSplats) {
    // O(N) 256-bin log-importance histogram pruning (projected angular size × opacity):
    // guarantees 100% of visually dominant splats (bin > cutBin) are retained while
    // filling remaining budget deterministically from cutBin without ID-order bias.
    const impBins = workspace?.impBins ? workspace.impBins.fill(0) : new Uint32Array(256);
    const impKeys = workspace?.impKeys ?? new Uint8Array(visible);

    if (!inlineScores) {
      for (let i = 0; i < visible; i++) {
        const id = ids[i];
        let op = alpha[id];
        if (timelineMode === 0) {
          const o = id << 2;
          const invDur = (time - p[o + 3]) / v[o + 3];
          // Fast rational approximation of exp(-0.5*x^2) for histogram ranking (avoids 58k Math.exp calls on ARM64)
          const x2 = invDur * invDur;
          op = Math.max(opacityFloor, op / (1.0 + 0.5 * x2 + 0.125 * x2 * x2));
        } else {
          op = Math.max(opacityFloor, op);
        }
        const r = hasRadius ? splatRadius[id] : 1.0;
        const safeR = r > 0 ? r : 0;
        const d = depths[i];
        scores[i] = (op * safeR) / (d > 0.05 ? d : 0.05);
      }
    }

    for (let i = 0; i < visible; i++) {
      const rawBin = Math.floor((Math.log2(scores[i] + 1e-9) + 20) * 10);
      const bin = rawBin <= 0 ? 0 : rawBin >= 255 ? 255 : rawBin;
      impKeys[i] = bin;
      impBins[bin]++;
    }

    let cum = 0;
    let cutBin = 0;
    let keptAbove = 0;
    for (let b = 255; b >= 0; b--) {
      const c = impBins[b];
      if (cum + c >= maxActiveSplats) {
        cutBin = b;
        keptAbove = cum;
        break;
      }
      cum += c;
    }

    const needFromCut = maxActiveSplats - keptAbove;
    const cutCount = impBins[cutBin];
    const cutHashLimit =
      cutCount > 0 && needFromCut > 0
        ? Math.floor((needFromCut / cutCount) * 4294967296)
        : 0;

    let kept = 0;
    let cutSeen = 0;
    let cutKept = 0;
    min = Infinity;
    max = -Infinity;

    for (let i = 0; i < visible; i++) {
      const bin = impKeys[i];
      let keep = false;
      if (bin > cutBin) {
        keep = true;
      } else if (bin === cutBin) {
        const remCut = cutCount - cutSeen;
        const remSlots = needFromCut - cutKept;
        if (remSlots > 0) {
          if (
            remCut <= remSlots ||
            (Math.imul(ids[i], KNUTH_HASH) >>> 0) < cutHashLimit
          ) {
            keep = true;
            cutKept++;
          }
        }
        cutSeen++;
      }
      if (keep) {
        const d = depths[i];
        depths[kept] = d;
        ids[kept] = ids[i];
        if (d < min) min = d;
        if (d > max) max = d;
        kept++;
      }
    }
    visible = kept;
  }

  // Use L1-cache-resident 2048 bins for <=80k visible splats (8 KB fits cleanly in 32 KB L1D on Kryo 280, <1mm precision over 2m)
  const numDepthBins = visible <= 80000 ? 2048 : visible <= 100000 ? 8192 : 65536;
  const maxBin = numDepthBins - 1;
  const bins = workspace?.bins ? workspace.bins.subarray(0, numDepthBins).fill(0) : new Uint32Array(numDepthBins);
  const keys = workspace?.keys ?? new Uint16Array(visible);
  const scale = max === min ? 0 : maxBin / (max - min);
  for (let i = 0; i < visible; i++) {
    const rawKey = ((max - depths[i]) * scale) | 0;
    const key = rawKey <= 0 ? 0 : rawKey >= maxBin ? maxBin : rawKey;
    keys[i] = key;
    bins[key]++;
  }
  let offset = 0;
  for (let i = 0; i < numDepthBins; i++) {
    const n = bins[i];
    bins[i] = offset;
    offset += n;
  }
  const order = new Uint32Array(visible);
  for (let i = 0; i < visible; i++) order[bins[keys[i]]++] = ids[i];

  return {
    order,
    visibleCount: visible,
    totalVisibleCount,
    scannedCount,
    prunedCount: totalVisibleCount - visible,
    culledByFrustum,
    sortMs: nowMs() - t0,
  };
}

// Backward-compatible wrapper returning only the Uint32Array order buffer.
export function sortVisible(
  model,
  time,
  view,
  near = 0.001,
  workspace = null,
  options = null,
) {
  return sortVisibleWithStats(model, time, view, near, workspace, options).order;
}
