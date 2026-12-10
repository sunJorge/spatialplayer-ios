/**
 * GPU Device Tier Detection, Embedded Layered Prefix LOD Parser & ATW-Aware Adaptive Tier Ladder
 * (`client/src/perf/tierManager.js`).
 *
 * Design rules (G4D-C02 / G4D-C06):
 *  - GPU renderer string ONLY selects `initialTierId`.
 *  - Embedded layered prefix person 4DGS (single file: base prefix [0..baseCount), detail [baseCount..total)):
 *    * Low-end tier (`android_low_adreno540`, `loadDetailLayer: false`) loads & renders ONLY base prefix.
 *    * Higher tiers load base + detail and switch between `full` (base+detail) and `base` prefix strictly
 *      by measured frame time (NO importance-pruning down-tiering on layered content!).
 *  - Legacy non-layered content keeps existing importance-pruning (`maxActiveSplats`) fallback intact.
 *  - ATW-aware governor tracks BOTH display frame time (60 Hz target) AND content frame time (30/60 Hz):
 *    * Never auto-promotes out of a tier while content frame time > `contentLowWatermarkMs`.
 *    * Steps down if EITHER display frame time > `highWatermarkMs` OR content frame time > `contentHighWatermarkMs`.
 */

export const TIER_LADDER = Object.freeze([
  "android_low_adreno540",
  "android_mid",
  "android_high",
  "full",
]);

export const IOS_TIER_LADDER = Object.freeze([
  "android_low_adreno540",
  "android_mid",
  "ios_high",
  "full",
]);

export const FALLBACK_TIERS = Object.freeze({
  pc_desktop: {
    id: "pc_desktop",
    label: "PC Desktop (Full Quality)",
    atwEnabled: false,
    atwOverscan: 1.0,
    contentTargetFps: 60,
    contentSlicesSbs: 1,
    contentSlicesMono: 1,
    maxBgTextureSize: 4096,
    lodLayerMode: "full",
    loadDetailLayer: true,
    maxPoints: 3000000,
    maxActiveSplats: 1500000,
    resolutionScale: 1.0,
    sbsResolutionScale: 1.0,
    maxShDegree: 3,
    maxSplatRadiusPx: 1024,
    minSplatRadiusPx: 0.25,
    sortMinIntervalMs: 0,
    sortViewDiffThreshold: 0.0015,
    minImportanceScore: 0,
    halfFloatVelocity: false,
    halfFloatHarmonics: false,
    streamWindowBack: 4,
    streamWindowAhead: 16,
    streamMaxCachedFrames: 26,
    streamPrefetchConcurrency: 4,
    adaptiveGovernor: {
      enabled: false,
      targetFrameMs: 16.7,
      highWatermarkMs: 22.0,
      lowWatermarkMs: 12.0,
      contentTargetMs: 16.7,
      contentHighWatermarkMs: 24.0,
      contentLowWatermarkMs: 12.0,
      minResolutionScale: 0.85,
      minActiveSplats: 450000,
      maxSortMinIntervalMs: 33,
      maxMinSplatRadiusPx: 0.55,
    },
  },
  full: {
    id: "full",
    label: "Unthrottled Full (PSNR/LPIPS Reference Baseline)",
    atwEnabled: false,
    atwOverscan: 1.0,
    contentTargetFps: 60,
    contentSlicesSbs: 1,
    contentSlicesMono: 1,
    maxBgTextureSize: 4096,
    lodLayerMode: "full",
    loadDetailLayer: true,
    maxPoints: 3000000,
    maxActiveSplats: 1500000,
    resolutionScale: 1.0,
    sbsResolutionScale: 1.0,
    maxShDegree: 3,
    maxSplatRadiusPx: 1024,
    minSplatRadiusPx: 0.25,
    sortMinIntervalMs: 0,
    sortViewDiffThreshold: 0.0001,
    minImportanceScore: 0,
    halfFloatVelocity: true,
    halfFloatHarmonics: true,
    streamWindowBack: 4,
    streamWindowAhead: 16,
    streamMaxCachedFrames: 26,
    streamPrefetchConcurrency: 4,
    adaptiveGovernor: {
      enabled: false,
      targetFrameMs: 16.7,
      highWatermarkMs: 19.5,
      lowWatermarkMs: 13.5,
      contentTargetMs: 16.7,
      contentHighWatermarkMs: 24.0,
      contentLowWatermarkMs: 13.5,
      minResolutionScale: 1.0,
      minActiveSplats: 1500000,
      maxSortMinIntervalMs: 20,
      maxMinSplatRadiusPx: 0.35,
    },
  },
  ios_high: {
    id: "ios_high",
    label: "iOS High (iPhone 12+ / Apple GPU)",
    atwEnabled: true,
    atwOverscan: 1.06,
    contentTargetFps: 60,
    contentSlicesSbs: 1,
    contentSlicesMono: 1,
    maxBgTextureSize: 4096,
    lodLayerMode: "full",
    loadDetailLayer: true,
    maxPoints: 2600000,
    maxActiveSplats: 350000,
    resolutionScale: 1.0,
    sbsResolutionScale: 0.98,
    maxShDegree: 2,
    maxSplatRadiusPx: 512,
    minSplatRadiusPx: 0.35,
    sortMinIntervalMs: 20,
    sortViewDiffThreshold: 0.0015,
    minImportanceScore: 0,
    halfFloatVelocity: true,
    halfFloatHarmonics: true,
    streamWindowBack: 3,
    streamWindowAhead: 12,
    streamMaxCachedFrames: 18,
    streamPrefetchConcurrency: 3,
    adaptiveGovernor: {
      enabled: true,
      targetFrameMs: 16.7,
      highWatermarkMs: 19.5,
      lowWatermarkMs: 13.5,
      contentTargetMs: 16.7,
      contentHighWatermarkMs: 24.0,
      contentLowWatermarkMs: 14.0,
      minResolutionScale: 0.75,
      minActiveSplats: 220000,
      maxSortMinIntervalMs: 45,
      maxMinSplatRadiusPx: 0.6,
    },
  },
  android_high: {
    id: "android_high",
    label: "Android High (Snapdragon 865+ / Adreno 650+)",
    atwEnabled: true,
    atwOverscan: 1.06,
    contentTargetFps: 60,
    contentSlicesSbs: 1,
    contentSlicesMono: 1,
    maxBgTextureSize: 4096,
    lodLayerMode: "full",
    loadDetailLayer: true,
    maxPoints: 2600000,
    maxActiveSplats: 350000,
    resolutionScale: 1.0,
    sbsResolutionScale: 0.98,
    maxShDegree: 2,
    maxSplatRadiusPx: 512,
    minSplatRadiusPx: 0.35,
    sortMinIntervalMs: 20,
    sortViewDiffThreshold: 0.0015,
    minImportanceScore: 0,
    halfFloatVelocity: true,
    halfFloatHarmonics: true,
    streamWindowBack: 3,
    streamWindowAhead: 12,
    streamMaxCachedFrames: 18,
    streamPrefetchConcurrency: 3,
    adaptiveGovernor: {
      enabled: true,
      targetFrameMs: 16.7,
      highWatermarkMs: 19.5,
      lowWatermarkMs: 13.5,
      contentTargetMs: 16.7,
      contentHighWatermarkMs: 24.0,
      contentLowWatermarkMs: 14.0,
      minResolutionScale: 0.75,
      minActiveSplats: 220000,
      maxSortMinIntervalMs: 45,
      maxMinSplatRadiusPx: 0.6,
    },
  },
  android_mid: {
    id: "android_mid",
    label: "Android Mid (Adreno 61x-64x / Mali-G76/G77)",
    atwEnabled: true,
    atwOverscan: 1.06,
    contentTargetFps: 30,
    contentSlicesSbs: 2,
    contentSlicesMono: 1,
    maxBgTextureSize: 4096,
    lodLayerMode: "full",
    loadDetailLayer: true,
    maxPoints: 2600000,
    maxActiveSplats: 220000,
    resolutionScale: 1.0,
    sbsResolutionScale: 0.95,
    maxShDegree: 2,
    maxSplatRadiusPx: 384,
    minSplatRadiusPx: 0.4,
    sortMinIntervalMs: 33,
    sortViewDiffThreshold: 0.0035,
    minImportanceScore: 0,
    halfFloatVelocity: true,
    halfFloatHarmonics: true,
    streamWindowBack: 3,
    streamWindowAhead: 10,
    streamMaxCachedFrames: 16,
    streamPrefetchConcurrency: 3,
    adaptiveGovernor: {
      enabled: true,
      targetFrameMs: 16.7,
      highWatermarkMs: 19.5,
      lowWatermarkMs: 13.5,
      contentTargetMs: 33.3,
      contentHighWatermarkMs: 42.0,
      contentLowWatermarkMs: 24.0,
      minResolutionScale: 0.72,
      minActiveSplats: 120000,
      maxSortMinIntervalMs: 55,
      maxMinSplatRadiusPx: 0.7,
    },
  },
  android_low_adreno540: {
    id: "android_low_adreno540",
    label: "Android Low (OnePlus 5 / Adreno 540 / SD835)",
    atwEnabled: true,
    atwOverscan: 1.06,
    contentTargetFps: 30,
    sbsContentTargetFps: 29,
    contentSlicesSbs: 2,
    contentSlicesMono: 1,
    maxBgTextureSize: 2048,
    maxDpr: 1.35,
    sbsMaxDpr: 1.0,
    lodLayerMode: "base",
    loadDetailLayer: false,
    maxPoints: 2600000,
    maxActiveSplats: 120000,
    sbsMaxActiveSplats: 44000,
    resolutionScale: 0.8,
    sbsResolutionScale: 0.65,
    maxShDegree: 0,
    maxSplatRadiusPx: 80,
    minSplatRadiusPx: 0.95,
    sbsMinSplatRadiusPx: 1.25,
    sortMinIntervalMs: 36,
    sortViewDiffThreshold: 0.005,
    minImportanceScore: 0,
    halfFloatVelocity: true,
    halfFloatCovariance: true,
    halfFloatHarmonics: false,
    streamWindowBack: 2,
    streamWindowAhead: 20,
    streamMaxCachedFrames: 24,
    streamPrefetchConcurrency: 5,
    adaptiveGovernor: {
      enabled: true,
      targetFrameMs: 16.7,
      highWatermarkMs: 18.8,
      lowWatermarkMs: 13.5,
      contentTargetMs: 33.3,
      contentHighWatermarkMs: 42.0,
      contentLowWatermarkMs: 24.0,
      minResolutionScale: 0.6,
      minActiveSplats: 42000,
      maxSortMinIntervalMs: 42,
      maxMinSplatRadiusPx: 1.15,
    },
  },
});

const MANUAL_OVERRIDE_KEYS = Object.freeze([
  "atwEnabled",
  "atwOverscan",
  "contentTargetFps",
  "contentSlicesSbs",
  "contentSlicesMono",
  "maxBgTextureSize",
  "lodLayerMode",
  "loadDetailLayer",
  "resolutionScale",
  "sbsResolutionScale",
  "maxActiveSplats",
  "maxShDegree",
  "maxSplatRadiusPx",
  "minSplatRadiusPx",
  "sortMinIntervalMs",
  "sortViewDiffThreshold",
  "minImportanceScore",
  "maxPoints",
  "halfFloatVelocity",
  "halfFloatCovariance",
  "halfFloatHarmonics",
  "streamWindowBack",
  "streamWindowAhead",
  "streamMaxCachedFrames",
  "streamPrefetchConcurrency",
]);

function cloneTier(t) {
  return {
    ...t,
    atwEnabled: Boolean(t.atwEnabled),
    atwOverscan: Number.isFinite(Number(t.atwOverscan)) ? Number(t.atwOverscan) : 1.0,
    contentTargetFps: Number.isFinite(Number(t.contentTargetFps)) ? Number(t.contentTargetFps) : 60,
    sbsContentTargetFps: Number.isFinite(Number(t.sbsContentTargetFps)) ? Number(t.sbsContentTargetFps) : null,
    contentSlicesSbs: Number.isFinite(Number(t.contentSlicesSbs)) ? Number(t.contentSlicesSbs) : 1,
    contentSlicesMono: Number.isFinite(Number(t.contentSlicesMono)) ? Number(t.contentSlicesMono) : 1,
    maxBgTextureSize: Number.isFinite(Number(t.maxBgTextureSize)) ? Number(t.maxBgTextureSize) : 4096,
    maxDpr: Number.isFinite(Number(t.maxDpr)) ? Number(t.maxDpr) : 2.0,
    sbsMaxDpr: Number.isFinite(Number(t.sbsMaxDpr)) ? Number(t.sbsMaxDpr) : (Number.isFinite(Number(t.maxDpr)) ? Number(t.maxDpr) : 2.0),
    lodLayerMode: t.lodLayerMode === "base" ? "base" : "full",
    loadDetailLayer: t.loadDetailLayer !== undefined ? Boolean(t.loadDetailLayer) : true,
    minSplatRadiusPx: Number.isFinite(t.minSplatRadiusPx) ? t.minSplatRadiusPx : 0.25,
    sbsMinSplatRadiusPx: Number.isFinite(t.sbsMinSplatRadiusPx) ? t.sbsMinSplatRadiusPx : null,
    sbsMaxActiveSplats: Number.isFinite(t.sbsMaxActiveSplats) ? t.sbsMaxActiveSplats : null,
    sortMinIntervalMs: Number.isFinite(t.sortMinIntervalMs) ? t.sortMinIntervalMs : 0,
    sortViewDiffThreshold: Number.isFinite(t.sortViewDiffThreshold) ? t.sortViewDiffThreshold : 0.0001,
    minImportanceScore: Number.isFinite(t.minImportanceScore) ? t.minImportanceScore : 0,
    streamWindowBack: Number.isFinite(Number(t.streamWindowBack)) ? Math.max(0, Math.floor(Number(t.streamWindowBack))) : 2,
    streamWindowAhead: Number.isFinite(Number(t.streamWindowAhead)) ? Math.max(1, Math.floor(Number(t.streamWindowAhead))) : 8,
    streamMaxCachedFrames: Number.isFinite(Number(t.streamMaxCachedFrames)) ? Math.max(2, Math.floor(Number(t.streamMaxCachedFrames))) : 12,
    streamPrefetchConcurrency: Number.isFinite(Number(t.streamPrefetchConcurrency)) ? Math.max(1, Math.floor(Number(t.streamPrefetchConcurrency))) : 2,
    adaptiveGovernor: { ...(t.adaptiveGovernor || {}) },
  };
}

function posIntOrZero(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function extractLayerBoundaryFromSpec(spec, requireBaseMarker = false) {
  if (!spec) return null;

  if (Array.isArray(spec) && spec.length > 0) {
    const normalized = [];
    let cursor = 0;
    let explicitBaseEnd = 0;
    let hasBaseMarker = false;

    for (let i = 0; i < spec.length; i++) {
      const item = spec[i];
      if (!item || typeof item !== "object") continue;
      const name = String(item.name || item.id || item.role || `layer_${i}`);
      const isBaseName = /^(base|lod0|coarse|core)/i.test(name) || item.role === "base";
      const rangeArr =
        Array.isArray(item.index_range) && item.index_range.length >= 2
          ? item.index_range
          : Array.isArray(item.indexRange) && item.indexRange.length >= 2
            ? item.indexRange
            : null;
      const explicitPrefix = posIntOrZero(
        item.prefix_count ?? item.prefixCount ?? item.cumulative_count ?? item.cumulativeCount,
      );
      const explicitEnd = posIntOrZero(
        item.end ?? item.end_index ?? item.endIndex ?? (rangeArr ? rangeArr[1] : undefined),
      );
      const rawStart = item.start ?? item.start_index ?? item.startIndex ?? (rangeArr ? rangeArr[0] : undefined);
      const explicitStart =
        rawStart !== undefined && rawStart !== null && Number.isFinite(Number(rawStart)) && Number(rawStart) >= 0
          ? Math.floor(Number(rawStart))
          : cursor;
      const explicitCount = posIntOrZero(item.count ?? item.splat_count ?? item.splatCount);

      let start = explicitStart;
      let end = explicitEnd || explicitPrefix || (explicitCount > 0 ? start + explicitCount : start);
      let count = explicitCount || Math.max(0, end - start);
      if (end <= start && count > 0) end = start + count;
      cursor = Math.max(cursor, end);

      if (isBaseName || explicitPrefix > 0) {
        if (isBaseName) hasBaseMarker = true;
        if (isBaseName && explicitBaseEnd === 0 && end > 0) {
          explicitBaseEnd = end;
        }
      }
      normalized.push({ name, start, end, count });
    }

    if (requireBaseMarker && !hasBaseMarker) return null;
    if (explicitBaseEnd === 0 && normalized.length >= 2 && normalized[0].end > 0) {
      explicitBaseEnd = normalized[0].end;
    }
    if (explicitBaseEnd > 0) {
      return {
        baseCount: explicitBaseEnd,
        derivedTotal: cursor,
        layers: normalized,
      };
    }
    return null;
  }

  if (typeof spec === "object" && !Array.isArray(spec)) {
    const baseEntry = spec.base ?? spec.lod0 ?? spec.base_layer ?? spec.baseLayer;
    const detailEntry = spec.detail ?? spec.lod1 ?? spec.detail_layer ?? spec.detailLayer;
    if (baseEntry !== undefined) {
      let baseCount = 0;
      if (typeof baseEntry === "number") {
        baseCount = posIntOrZero(baseEntry);
      } else if (baseEntry && typeof baseEntry === "object") {
        const bRange =
          Array.isArray(baseEntry.index_range) && baseEntry.index_range.length >= 2
            ? baseEntry.index_range
            : Array.isArray(baseEntry.indexRange) && baseEntry.indexRange.length >= 2
              ? baseEntry.indexRange
              : null;
        baseCount = posIntOrZero(
          baseEntry.end ??
            (bRange ? bRange[1] : undefined) ??
            baseEntry.prefix_count ??
            baseEntry.prefixCount ??
            baseEntry.cumulative_count ??
            baseEntry.cumulativeCount ??
            baseEntry.count,
        );
      }
      let detailCount = 0;
      if (typeof detailEntry === "number") {
        detailCount = posIntOrZero(detailEntry);
      } else if (detailEntry && typeof detailEntry === "object") {
        const dRange =
          Array.isArray(detailEntry.index_range) && detailEntry.index_range.length >= 2
            ? detailEntry.index_range
            : Array.isArray(detailEntry.indexRange) && detailEntry.indexRange.length >= 2
              ? detailEntry.indexRange
              : null;
        const dEnd = posIntOrZero(
          detailEntry.end ??
            (dRange ? dRange[1] : undefined) ??
            detailEntry.prefix_count ??
            detailEntry.cumulative_count,
        );
        const dCnt = posIntOrZero(detailEntry.count);
        detailCount = dCnt > 0 ? dCnt : dEnd > baseCount ? dEnd - baseCount : 0;
      }
      if (baseCount > 0) {
        const derivedTotal = posIntOrZero(spec.total_count ?? spec.totalCount) || baseCount + detailCount;
        const layers = [
          { name: "base", start: 0, end: baseCount, count: baseCount },
        ];
        if (derivedTotal > baseCount) {
          layers.push({
            name: "detail",
            start: baseCount,
            end: derivedTotal,
            count: derivedTotal - baseCount,
          });
        }
        return { baseCount, derivedTotal, layers };
      }
    }
  }

  return null;
}

/**
 * Pure Node-testable parser for single-file embedded layered prefix layout metadata.
 * Recognizes base+detail boundaries in TSOG `meta.json` and/or optional sidecar JSON.
 */
export function parseEmbeddedLayers(meta = null, sidecarMeta = null, totalCount = 0) {
  const candidates = [];
  if (sidecarMeta && typeof sidecarMeta === "object") {
    candidates.push({ prefix: "sidecar", obj: sidecarMeta });
  }
  if (meta && typeof meta === "object") {
    candidates.push({ prefix: "meta", obj: meta });
  }

  let resolvedTotal = posIntOrZero(totalCount);
  if (resolvedTotal === 0) {
    for (const { obj } of candidates) {
      resolvedTotal =
        posIntOrZero(obj.total_count ?? obj.totalCount ?? obj.count) ||
        posIntOrZero(obj.layered_prefix?.total_count ?? obj.layered_prefix?.totalCount) ||
        posIntOrZero(obj.layeredPrefix?.totalCount ?? obj.layeredPrefix?.total_count);
      if (resolvedTotal > 0) break;
    }
  }

  let baseCount = 0;
  let derivedTotal = 0;
  let layers = [];
  let source = "none";

  for (const { prefix, obj } of candidates) {
    // 1. Explicit scalar boundary keys
    const scalarBase = posIntOrZero(
      obj.base_layer_count ??
        obj.baseLayerCount ??
        obj.base_count ??
        obj.baseCount ??
        obj.layered_prefix?.base_count ??
        obj.layered_prefix?.baseCount ??
        obj.layered_prefix?.base_layer_count ??
        obj.layeredPrefix?.baseCount ??
        obj.layeredPrefix?.base_count,
    );
    if (scalarBase > 0) {
      baseCount = scalarBase;
      const lp = obj.layered_prefix || obj.layeredPrefix || null;
      derivedTotal = posIntOrZero(
        lp?.total_count ?? lp?.totalCount ?? obj.total_count ?? obj.totalCount ?? obj.count,
      );
      if (Array.isArray(lp?.layers)) {
        const parsedArr = extractLayerBoundaryFromSpec(lp.layers, false);
        if (parsedArr?.layers?.length) layers = parsedArr.layers;
      }
      source = lp ? `${prefix}.layered_prefix` : `${prefix}.base_layer_count`;
      break;
    }

    // 2. Explicit layered-prefix array/object keys
    const explicitKeys = [
      "lod_layers",
      "lodLayers",
      "person_layers",
      "personLayers",
      "prefix_layers",
      "prefixLayers",
    ];
    for (const key of explicitKeys) {
      if (obj[key] !== undefined && obj[key] !== null) {
        const parsed = extractLayerBoundaryFromSpec(obj[key], false);
        if (parsed && parsed.baseCount > 0) {
          baseCount = parsed.baseCount;
          derivedTotal = parsed.derivedTotal;
          layers = parsed.layers;
          source = `${prefix}.${key}`;
          break;
        }
      }
    }
    if (baseCount > 0) break;

    // 3. Generic `layers` key ONLY if explicitly tagged with a `base` LOD layer (ignores legacy fg/bg split!)
    if (obj.layers !== undefined && obj.layers !== null) {
      const parsed = extractLayerBoundaryFromSpec(obj.layers, true);
      if (parsed && parsed.baseCount > 0) {
        baseCount = parsed.baseCount;
        derivedTotal = parsed.derivedTotal;
        layers = parsed.layers;
        source = `${prefix}.layers`;
        break;
      }
    }
  }

  const finalTotal = resolvedTotal > 0 ? resolvedTotal : derivedTotal;
  const hasEmbeddedLayers = baseCount > 0 && (finalTotal <= 0 || baseCount < finalTotal);

  if (!hasEmbeddedLayers) {
    return {
      hasEmbeddedLayers: false,
      baseCount: finalTotal,
      detailCount: 0,
      totalCount: finalTotal,
      layers: finalTotal > 0 ? [{ name: "full", start: 0, end: finalTotal, count: finalTotal }] : [],
      source: "none",
    };
  }

  if (layers.length === 0) {
    layers = [{ name: "base", start: 0, end: baseCount, count: baseCount }];
    if (finalTotal > baseCount) {
      layers.push({
        name: "detail",
        start: baseCount,
        end: finalTotal,
        count: finalTotal - baseCount,
      });
    }
  }

  return {
    hasEmbeddedLayers: true,
    baseCount,
    detailCount: finalTotal > baseCount ? finalTotal - baseCount : 0,
    totalCount: finalTotal,
    layers,
    source,
  };
}

export function probeGpuInfo(gl) {
  let renderer = "";
  let vendor = "";
  let maxTextureSize = 0;
  if (gl) {
    try {
      maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0;
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      if (ext) {
        renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "");
        vendor = String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || "");
      } else {
        renderer = String(gl.getParameter(gl.RENDERER) || "");
        vendor = String(gl.getParameter(gl.VENDOR) || "");
      }
    } catch (_) {}
  }
  return { renderer, vendor, maxTextureSize };
}

/**
 * Selects the `initialTierId` from GPU renderer string & UA hints.
 * In `auto` mode, `TierManager.recordFrame` subsequently promotes/demotes along
 * `TIER_LADDER` strictly based on measured frame time.
 */
export function detectTierId({
  gpuRenderer = "",
  renderer = "",
  userAgent = "",
  platform = "",
  deviceMemory = null,
  overrideTier = "auto",
  tiers = null,
  tiersMap = null,
} = {}) {
  const tierTable = tiers || tiersMap || FALLBACK_TIERS;
  const ov = String(overrideTier || "auto").trim();
  if (ov && ov !== "auto" && ov !== "tiered" && tierTable[ov]) {
    return ov;
  }

  const ua = String(userAgent || "");
  const gpu = String(gpuRenderer || renderer || "");
  const isAndroid = /Android/i.test(ua);
  const resolvedPlatform =
    typeof platform === "string" && platform.trim()
      ? platform.trim().toLowerCase()
      : typeof globalThis?.Capacitor?.getPlatform === "function"
        ? String(globalThis.Capacitor.getPlatform() || "").toLowerCase()
        : String(globalThis?.Capacitor?.platform || "").toLowerCase();
  const isDesktopNonIosUa = /Windows|Linux|CrOS/i.test(ua) && !isAndroid;
  const isAppleGpuIos = /\bApple\s+GPU\b/i.test(gpu) && !isAndroid && !isDesktopNonIosUa;
  const isIos =
    resolvedPlatform === "ios" ||
    /iPhone|iPad|iPod/i.test(ua) ||
    isAppleGpuIos;

  if (isIos) return "ios_high";

  if (isAndroid) {
    // Explicit low-tier GPUs & OnePlus 5 / Adreno 5xx / 4xx / Mali-G71/G72/T8xx
    if (
      /Adreno\s*\(TM\)\s*[345]\d\d/i.test(gpu) ||
      /Adreno\s*[345]\d\d/i.test(gpu) ||
      /ONEPLUS\s*A5000|SD835|MSM8998/i.test(ua) ||
      /Mali-(T\d+|G51|G52|G71|G72)/i.test(gpu) ||
      /PowerVR/i.test(gpu)
    ) {
      return "android_low_adreno540";
    }
    // High-tier Android GPUs (Adreno 650+, 7xx, 8xx, Mali-G78/G710+, Immortalis, desktop-hosted emulators)
    if (
      /Adreno\s*\(TM\)\s*(6[5-9]\d|[789]\d\d)/i.test(gpu) ||
      /Adreno\s*(6[5-9]\d|[789]\d\d)/i.test(gpu) ||
      /Immortalis|Mali-G(78|710|715|720|925)|NVIDIA|GeForce|Radeon|Apple|ANGLE/i.test(gpu)
    ) {
      return "android_high";
    }
    // Mid-tier Android GPUs (Adreno 600-649, Mali-G76/G77)
    if (
      /Adreno\s*\(TM\)\s*6[0-4]\d/i.test(gpu) ||
      /Adreno\s*6[0-4]\d/i.test(gpu) ||
      /Mali-G7[67]/i.test(gpu)
    ) {
      return "android_mid";
    }
    if (Number.isFinite(deviceMemory) && deviceMemory <= 4) {
      return "android_low_adreno540";
    }
    return "android_mid";
  }

  return "pc_desktop";
}

export async function loadTiersConfig(url = "/client/device-tiers.json", fetchFn = globalThis?.fetch) {
  if (typeof fetchFn === "function") {
    try {
      const resp = await fetchFn(url, { cache: "no-store" });
      if (resp && resp.ok) {
        const json = await resp.json();
        if (json && json.tiers && typeof json.tiers === "object") {
          return { ...FALLBACK_TIERS, ...json.tiers };
        }
      }
    } catch (_) {}
  }
  return { ...FALLBACK_TIERS };
}

export class TierManager {
  constructor({
    gl = null,
    tiers = null,
    tiersMap = null,
    overrideTier = "auto",
    now = null,
    userAgent = null,
    gpuRenderer = null,
    renderer = null,
    platform = null,
    deviceMemory = undefined,
  } = {}) {
    this._now =
      typeof now === "function"
        ? now
        : () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    this._tiers = { ...FALLBACK_TIERS, ...(tiersMap || tiers || {}) };
    const probed = probeGpuInfo(gl);
    this._gpu = {
      renderer: String(gpuRenderer || renderer || probed.renderer || ""),
      vendor: probed.vendor,
      maxTextureSize: probed.maxTextureSize,
    };
    const nav = globalThis?.navigator || {};
    this._ua = String(userAgent !== null && userAgent !== undefined ? userAgent : nav.userAgent || "");
    this._platform = platform !== null && platform !== undefined ? String(platform) : "";
    this._deviceMemory =
      deviceMemory !== undefined
        ? Number.isFinite(Number(deviceMemory))
          ? Number(deviceMemory)
          : null
        : Number.isFinite(Number(nav.deviceMemory))
          ? Number(nav.deviceMemory)
          : null;
    this._hardwareConcurrency = Number.isFinite(Number(nav.hardwareConcurrency))
      ? Number(nav.hardwareConcurrency)
      : null;
    this._dpr = typeof window !== "undefined" ? Number(window.devicePixelRatio || 1) : 1;

    this._detectedTierId = detectTierId({
      gpuRenderer: this._gpu.renderer,
      userAgent: this._ua,
      platform: this._platform,
      deviceMemory: this._deviceMemory,
      overrideTier: "auto",
      tiers: this._tiers,
    });
    this._initialTierId = this._detectedTierId;
    this._overrideTier = String(overrideTier || "auto").trim() || "auto";
    this._activeTierId = detectTierId({
      gpuRenderer: this._gpu.renderer,
      userAgent: this._ua,
      platform: this._platform,
      deviceMemory: this._deviceMemory,
      overrideTier: this._overrideTier,
      tiers: this._tiers,
    });

    this._baseConfig = cloneTier(this._tiers[this._activeTierId] || this._tiers.pc_desktop);
    this._activeConfig = cloneTier(this._baseConfig);
    this._manualOverrides = {};
    this._tierEvents = [];

    // Adaptive ladder stays active across promotions (even after climbing into `full`) when in `auto` mode.
    this._onAdaptiveLadder = this._isAutoMode() && this.getTierLadder().includes(this._activeTierId);

    // Embedded layered prefix LOD state
    this._sceneLayerInfo = {
      hasEmbeddedLayers: false,
      baseCount: 0,
      detailCount: 0,
      totalCount: 0,
      loadedDetailLayer: false,
      layers: [],
      source: "none",
    };
    this._activeLodLayer = this._activeConfig.lodLayerMode || "full";

    // Rolling 45-frame display + 20-frame content adaptive governor state
    this._windowSize = 45;
    this._frameWindow = new Float32Array(this._windowSize);
    this._winCount = 0;
    this._winIdx = 0;
    this._contentWindowSize = 20;
    this._contentWindow = new Float32Array(this._contentWindowSize);
    this._contentWinCount = 0;
    this._contentWinIdx = 0;
    this._framesSinceAction = 0;
    this._lowStreak = 0;
  }

  _isAutoMode() {
    return this._overrideTier === "auto" || this._overrideTier === "tiered";
  }

  getTierLadder() {
    const resolvedPlatform = this._platform
      ? this._platform.trim().toLowerCase()
      : typeof globalThis?.Capacitor?.getPlatform === "function"
        ? String(globalThis.Capacitor.getPlatform() || "").toLowerCase()
        : String(globalThis?.Capacitor?.platform || "").toLowerCase();
    const isAndroid = /Android/i.test(this._ua);
    const isDesktopNonIosUa = /Windows|Linux|CrOS/i.test(this._ua) && !isAndroid;
    const isIos =
      resolvedPlatform === "ios" ||
      /iPhone|iPad|iPod/i.test(this._ua) ||
      (/\bApple\s+GPU\b/i.test(this._gpu.renderer) && !isAndroid && !isDesktopNonIosUa) ||
      this._detectedTierId === "ios_high" ||
      this._activeTierId === "ios_high";
    const baseLadder = isIos ? IOS_TIER_LADDER : TIER_LADDER;
    return baseLadder.filter((id) => Boolean(this._tiers[id]));
  }

  setTiersMap(tiers) {
    if (!tiers || typeof tiers !== "object") return;
    this._tiers = { ...FALLBACK_TIERS, ...tiers };
    this.setTierOverride(this._overrideTier);
  }

  setTierOverride(overrideTier = "auto") {
    this._overrideTier = String(overrideTier || "auto").trim() || "auto";
    this._activeTierId = detectTierId({
      gpuRenderer: this._gpu.renderer,
      userAgent: this._ua,
      platform: this._platform,
      deviceMemory: this._deviceMemory,
      overrideTier: this._overrideTier,
      tiers: this._tiers,
    });
    this._baseConfig = cloneTier(this._tiers[this._activeTierId] || this._tiers.pc_desktop);
    this._activeConfig = cloneTier(this._baseConfig);
    this._onAdaptiveLadder = this._isAutoMode() && this.getTierLadder().includes(this._activeTierId);
    this._applyManualOverrides();
    this._syncLodLayerFromConfig();
    this._resetGovernorWindow();
    return this.getActiveConfig();
  }

  setSceneLayeredMode(layerInfo = null, opts = {}) {
    const hasEmbedded = Boolean(layerInfo && layerInfo.hasEmbeddedLayers && layerInfo.baseCount > 0);
    const totalCount = posIntOrZero(layerInfo?.totalCount);
    const baseCount = hasEmbedded ? posIntOrZero(layerInfo.baseCount) : totalCount;
    const detailCount = hasEmbedded && totalCount > baseCount ? totalCount - baseCount : 0;
    const loadedDetailLayer = hasEmbedded
      ? opts.loadedDetailLayer !== undefined && opts.loadedDetailLayer !== null
        ? Boolean(opts.loadedDetailLayer)
        : Boolean(this._activeConfig.loadDetailLayer !== false)
      : false;

    this._sceneLayerInfo = {
      hasEmbeddedLayers: hasEmbedded,
      baseCount,
      detailCount,
      totalCount,
      loadedDetailLayer,
      layers: Array.isArray(layerInfo?.layers) ? layerInfo.layers.map((l) => ({ ...l })) : [],
      source: String(layerInfo?.source || "none"),
    };
    this._syncLodLayerFromConfig();
    this._resetGovernorWindow();
    return this.getEmbeddedLayerState();
  }

  _syncLodLayerFromConfig() {
    if (!this._sceneLayerInfo.hasEmbeddedLayers) {
      this._activeLodLayer = "full";
      return;
    }
    if (!this._sceneLayerInfo.loadedDetailLayer || this._activeConfig.lodLayerMode === "base") {
      this._activeLodLayer = "base";
    } else {
      this._activeLodLayer = "full";
    }
  }

  getActiveMaxPointIndex() {
    if (!this._sceneLayerInfo.hasEmbeddedLayers) return 0;
    if (this._activeLodLayer === "base") return this._sceneLayerInfo.baseCount;
    return this._sceneLayerInfo.totalCount;
  }

  getEmbeddedLayerState() {
    return {
      ...this._sceneLayerInfo,
      layers: this._sceneLayerInfo.layers.map((l) => ({ ...l })),
      activeLodLayer: this._activeLodLayer,
      maxPointIndex: this.getActiveMaxPointIndex(),
    };
  }

  setManualOverrides(patch = {}) {
    if (!patch || typeof patch !== "object") return this.getActiveConfig();
    for (const key of MANUAL_OVERRIDE_KEYS) {
      if (patch[key] !== undefined && patch[key] !== null) {
        this._manualOverrides[key] = patch[key];
      }
    }
    this._applyManualOverrides();
    if (patch.lodLayerMode !== undefined) {
      this._syncLodLayerFromConfig();
    }
    return this.getActiveConfig();
  }

  clearManualOverrides() {
    this._manualOverrides = {};
    this._activeConfig = cloneTier(this._baseConfig);
    this._syncLodLayerFromConfig();
    return this.getActiveConfig();
  }

  _applyManualOverrides() {
    for (const [k, v] of Object.entries(this._manualOverrides)) {
      this._activeConfig[k] = v;
    }
  }

  _resetGovernorWindow() {
    this._winCount = 0;
    this._winIdx = 0;
    this._contentWinCount = 0;
    this._contentWinIdx = 0;
    this._framesSinceAction = 0;
    this._lowStreak = 0;
  }

  _snapshotKnobs(resKey) {
    return {
      tierId: this._activeTierId,
      activeLodLayer: this._activeLodLayer,
      [resKey]: this._activeConfig[resKey],
      maxActiveSplats: this._activeConfig.maxActiveSplats,
      maxShDegree: this._activeConfig.maxShDegree,
      sortMinIntervalMs: this._activeConfig.sortMinIntervalMs,
      sortViewDiffThreshold: this._activeConfig.sortViewDiffThreshold,
      minSplatRadiusPx: this._activeConfig.minSplatRadiusPx,
    };
  }

  _switchTierOnLadder(nextTierId, action, reason, displayMode, meanMs, resKey, contentMeanMs = null) {
    const fromTier = this._activeTierId;
    const before = this._snapshotKnobs(resKey);
    this._activeTierId = nextTierId;
    this._baseConfig = cloneTier(this._tiers[nextTierId] || this._tiers.pc_desktop);
    this._activeConfig = cloneTier(this._baseConfig);
    this._applyManualOverrides();
    this._syncLodLayerFromConfig();
    this._framesSinceAction = 0;
    this._lowStreak = 0;
    const after = this._snapshotKnobs(resKey);
    const ev = {
      t: Number(this._now().toFixed(2)),
      action,
      fromTier,
      toTier: nextTierId,
      displayMode,
      meanFrameMs: Number(meanMs.toFixed(2)),
      ...(contentMeanMs !== null ? { contentMeanMs: Number(contentMeanMs.toFixed(2)) } : {}),
      reason,
      before,
      after,
    };
    this._tierEvents.push(ev);
    return ev;
  }

  recordFrame(frameDtMs, displayMode = "mono", extra = null) {
    const dt = Number(frameDtMs);
    if (!Number.isFinite(dt) || dt <= 0 || dt > 500) return null;
    this._frameWindow[this._winIdx] = dt;
    this._winIdx = (this._winIdx + 1) % this._windowSize;
    if (this._winCount < this._windowSize) this._winCount++;
    this._framesSinceAction++;

    const atwActive = Boolean(extra && typeof extra === "object" && extra.atwActive);
    const rawContentDt = extra && typeof extra === "object" ? Number(extra.contentDtMs) : NaN;
    if (Number.isFinite(rawContentDt) && rawContentDt > 0 && rawContentDt <= 1000) {
      this._contentWindow[this._contentWinIdx] = rawContentDt;
      this._contentWinIdx = (this._contentWinIdx + 1) % this._contentWindowSize;
      if (this._contentWinCount < this._contentWindowSize) this._contentWinCount++;
    }

    const gov = this._activeConfig.adaptiveGovernor || {};
    const autoLadder = this._isAutoMode() && this._onAdaptiveLadder;
    if (!autoLadder && !gov.enabled) return null;
    if (this._winCount < this._windowSize || this._framesSinceAction < this._windowSize) return null;

    let sum = 0;
    for (let i = 0; i < this._windowSize; i++) sum += this._frameWindow[i];
    const meanMs = sum / this._windowSize;

    const hasContentStats = atwActive && this._contentWinCount >= 5;
    let contentMeanMs = null;
    if (hasContentStats) {
      let cSum = 0;
      for (let i = 0; i < this._contentWinCount; i++) cSum += this._contentWindow[i];
      contentMeanMs = cSum / this._contentWinCount;
    }

    const highWatermarkMs = Number.isFinite(gov.highWatermarkMs) ? gov.highWatermarkMs : 19.5;
    const lowWatermarkMs = Number.isFinite(gov.lowWatermarkMs) ? gov.lowWatermarkMs : 13.5;
    const contentHighWatermarkMs = Number.isFinite(gov.contentHighWatermarkMs)
      ? gov.contentHighWatermarkMs
      : 42.0;
    const contentLowWatermarkMs = Number.isFinite(gov.contentLowWatermarkMs)
      ? gov.contentLowWatermarkMs
      : 24.0;

    const resKey = displayMode === "stereo" ? "sbsResolutionScale" : "resolutionScale";
    const baseRes = this._baseConfig[resKey];
    const minRes = Math.max(0.45, Number(gov.minResolutionScale) || 0.6);
    const minSplats = Math.max(20000, Number(gov.minActiveSplats) || 120000);
    const maxSortInterval = Number.isFinite(gov.maxSortMinIntervalMs)
      ? gov.maxSortMinIntervalMs
      : Math.max(this._baseConfig.sortMinIntervalMs + 20, 45);
    const maxSortDiff = Number.isFinite(gov.maxSortViewDiffThreshold)
      ? gov.maxSortViewDiffThreshold
      : Number(Math.min(0.008, this._baseConfig.sortViewDiffThreshold + 0.002).toFixed(4));
    const maxMinRadius = Number.isFinite(gov.maxMinSplatRadiusPx)
      ? gov.maxMinSplatRadiusPx
      : Math.max(this._baseConfig.minSplatRadiusPx + 0.2, 0.65);

    const ladder = this.getTierLadder();
    const ladderIdx = ladder.indexOf(this._activeTierId);

    const displayHigh = meanMs > highWatermarkMs;
    const contentHigh = hasContentStats && contentMeanMs > contentHighWatermarkMs;
    const displayLow = meanMs < lowWatermarkMs;
    const contentAllowsPromote = !atwActive || (hasContentStats && contentMeanMs <= contentLowWatermarkMs);
    const hasEmbeddedLayers = this._sceneLayerInfo.hasEmbeddedLayers;

    if (displayHigh || contentHigh) {
      this._lowStreak = 0;
      const before = this._snapshotKnobs(resKey);
      const reason =
        contentHigh && !displayHigh ? "measured_content_frame_time_high" : "measured_frame_time_high";

      // Step 1: Apply non-destructive accelerations FIRST (sort throttling + sub-pixel dust skip).
      let nonDestructiveChanged = false;
      if (
        this._manualOverrides.sortMinIntervalMs === undefined &&
        this._activeConfig.sortMinIntervalMs < maxSortInterval - 0.5
      ) {
        this._activeConfig.sortMinIntervalMs = maxSortInterval;
        nonDestructiveChanged = true;
      }
      if (
        this._manualOverrides.sortViewDiffThreshold === undefined &&
        this._activeConfig.sortViewDiffThreshold < maxSortDiff - 1e-5
      ) {
        this._activeConfig.sortViewDiffThreshold = maxSortDiff;
        nonDestructiveChanged = true;
      }
      if (
        this._manualOverrides.minSplatRadiusPx === undefined &&
        this._activeConfig.minSplatRadiusPx < maxMinRadius - 0.01
      ) {
        this._activeConfig.minSplatRadiusPx = Number(maxMinRadius.toFixed(2));
        nonDestructiveChanged = true;
      }

      if (nonDestructiveChanged) {
        this._framesSinceAction = 0;
        const ev = {
          t: Number(this._now().toFixed(2)),
          action: "step_down",
          stage: "non_destructive",
          displayMode,
          meanFrameMs: Number(meanMs.toFixed(2)),
          ...(contentMeanMs !== null ? { contentMeanMs: Number(contentMeanMs.toFixed(2)) } : {}),
          reason,
          before,
          after: this._snapshotKnobs(resKey),
        };
        this._tierEvents.push(ev);
        return ev;
      }

      // Step 2 (Embedded Layered Prefix Content): switch base+detail -> base prefix (ZERO importance pruning!)
      if (
        hasEmbeddedLayers &&
        this._manualOverrides.lodLayerMode === undefined &&
        this._activeLodLayer === "full"
      ) {
        this._activeLodLayer = "base";
        this._framesSinceAction = 0;
        const ev = {
          t: Number(this._now().toFixed(2)),
          action: "lod_step_down",
          stage: "embedded_layer_prefix",
          fromLayer: "full",
          toLayer: "base",
          displayMode,
          meanFrameMs: Number(meanMs.toFixed(2)),
          ...(contentMeanMs !== null ? { contentMeanMs: Number(contentMeanMs.toFixed(2)) } : {}),
          reason,
          before,
          after: this._snapshotKnobs(resKey),
        };
        this._tierEvents.push(ev);
        return ev;
      }

      // Step 2b: In `auto` mode, demote one tier down in TIER_LADDER when non-destructive knobs are exhausted.
      if (autoLadder && ladderIdx > 0) {
        return this._switchTierOnLadder(
          ladder[ladderIdx - 1],
          "tier_demote",
          reason,
          displayMode,
          meanMs,
          resKey,
          contentMeanMs,
        );
      }

      // Step 3: At bottom tier (or fixed override tier):
      // - Layered content NEVER applies importance pruning; steps down resolution then SH degree.
      // - Legacy non-layered content keeps importance-pruned `maxActiveSplats`, then resolution/SH.
      let changed = false;
      const effectiveSplatsCap =
        displayMode === "stereo" && Number(this._activeConfig.sbsMaxActiveSplats) > 0
          ? Math.min(this._activeConfig.maxActiveSplats, Number(this._activeConfig.sbsMaxActiveSplats))
          : this._activeConfig.maxActiveSplats;
      if (
        !hasEmbeddedLayers &&
        this._manualOverrides.maxActiveSplats === undefined &&
        effectiveSplatsCap > minSplats
      ) {
        const nextSplats = Math.max(minSplats, Math.round(effectiveSplatsCap * 0.82));
        this._activeConfig.maxActiveSplats = nextSplats;
        if (displayMode === "stereo" && Number(this._activeConfig.sbsMaxActiveSplats) > 0) {
          this._activeConfig.sbsMaxActiveSplats = nextSplats;
        }
        // In stereo ATW mode on constrained GPUs, co-drop SH degree with splat step-down to cut
        // vertex harmonics texelFetch bandwidth immediately without sacrificing resolution.
        if (
          displayMode === "stereo" &&
          this._activeTierId === "android_low_adreno540" &&
          this._manualOverrides.maxShDegree === undefined &&
          this._activeConfig.maxShDegree > 0
        ) {
          this._activeConfig.maxShDegree = 0;
        }
        changed = true;
      } else if (
        this._manualOverrides[resKey] === undefined &&
        this._activeConfig[resKey] > minRes + 0.01
      ) {
        this._activeConfig[resKey] = Number(Math.max(minRes, this._activeConfig[resKey] - 0.06).toFixed(3));
        if (
          displayMode === "stereo" &&
          this._activeTierId === "android_low_adreno540" &&
          this._manualOverrides.maxShDegree === undefined &&
          this._activeConfig.maxShDegree > 0
        ) {
          this._activeConfig.maxShDegree = 0;
        }
        changed = true;
      } else if (this._manualOverrides.maxShDegree === undefined && this._activeConfig.maxShDegree > 0) {
        this._activeConfig.maxShDegree = Math.max(0, this._activeConfig.maxShDegree - 1);
        changed = true;
      }

      if (changed) {
        this._framesSinceAction = 0;
        const ev = {
          t: Number(this._now().toFixed(2)),
          action: "step_down",
          stage: "quality_budget",
          displayMode,
          meanFrameMs: Number(meanMs.toFixed(2)),
          ...(contentMeanMs !== null ? { contentMeanMs: Number(contentMeanMs.toFixed(2)) } : {}),
          reason,
          before,
          after: this._snapshotKnobs(resKey),
        };
        this._tierEvents.push(ev);
        return ev;
      }
    } else if (displayLow && contentAllowsPromote) {
      this._lowStreak++;
      if (this._lowStreak < 2) {
        // Require 2 consecutive distinct 45-frame low-latency windows before stepping up or promoting.
        this._framesSinceAction = 0;
        return null;
      }

      const before = this._snapshotKnobs(resKey);
      let changed = false;

      // Step 1: Restore any within-tier stepped-down quality or non-destructive knobs back toward base config.
      if (
        this._manualOverrides[resKey] === undefined &&
        this._activeConfig[resKey] < baseRes - 0.01
      ) {
        this._activeConfig[resKey] = Number(Math.min(baseRes, this._activeConfig[resKey] + 0.06).toFixed(3));
        changed = true;
      } else if (
        !hasEmbeddedLayers &&
        this._manualOverrides.maxActiveSplats === undefined &&
        this._activeConfig.maxActiveSplats < this._baseConfig.maxActiveSplats
      ) {
        this._activeConfig.maxActiveSplats = Math.min(
          this._baseConfig.maxActiveSplats,
          Math.round(this._activeConfig.maxActiveSplats * 1.22),
        );
        changed = true;
      } else if (
        this._manualOverrides.maxShDegree === undefined &&
        this._activeConfig.maxShDegree < this._baseConfig.maxShDegree
      ) {
        this._activeConfig.maxShDegree = Math.min(
          this._baseConfig.maxShDegree,
          this._activeConfig.maxShDegree + 1,
        );
        changed = true;
      } else if (
        (this._manualOverrides.sortMinIntervalMs === undefined &&
          this._activeConfig.sortMinIntervalMs > this._baseConfig.sortMinIntervalMs + 0.5) ||
        (this._manualOverrides.minSplatRadiusPx === undefined &&
          this._activeConfig.minSplatRadiusPx > this._baseConfig.minSplatRadiusPx + 0.01)
      ) {
        if (this._manualOverrides.sortMinIntervalMs === undefined) {
          this._activeConfig.sortMinIntervalMs = this._baseConfig.sortMinIntervalMs;
        }
        if (this._manualOverrides.sortViewDiffThreshold === undefined) {
          this._activeConfig.sortViewDiffThreshold = this._baseConfig.sortViewDiffThreshold;
        }
        if (this._manualOverrides.minSplatRadiusPx === undefined) {
          this._activeConfig.minSplatRadiusPx = this._baseConfig.minSplatRadiusPx;
        }
        changed = true;
      }

      if (changed) {
        this._framesSinceAction = 0;
        this._lowStreak = 0;
        const ev = {
          t: Number(this._now().toFixed(2)),
          action: "step_up",
          displayMode,
          meanFrameMs: Number(meanMs.toFixed(2)),
          ...(contentMeanMs !== null ? { contentMeanMs: Number(contentMeanMs.toFixed(2)) } : {}),
          reason: "measured_frame_time_low",
          before,
          after: this._snapshotKnobs(resKey),
        };
        this._tierEvents.push(ev);
        return ev;
      }

      // Step 1b (Embedded Layered Content): restore detail layer if loaded
      if (
        hasEmbeddedLayers &&
        this._sceneLayerInfo.loadedDetailLayer &&
        this._manualOverrides.lodLayerMode === undefined &&
        this._activeLodLayer === "base" &&
        this._activeConfig.lodLayerMode !== "base"
      ) {
        this._activeLodLayer = "full";
        this._framesSinceAction = 0;
        this._lowStreak = 0;
        const ev = {
          t: Number(this._now().toFixed(2)),
          action: "lod_step_up",
          stage: "embedded_layer_prefix",
          fromLayer: "base",
          toLayer: "full",
          displayMode,
          meanFrameMs: Number(meanMs.toFixed(2)),
          ...(contentMeanMs !== null ? { contentMeanMs: Number(contentMeanMs.toFixed(2)) } : {}),
          reason: "measured_frame_time_low",
          before,
          after: this._snapshotKnobs(resKey),
        };
        this._tierEvents.push(ev);
        return ev;
      }

      // Step 2: In `auto` mode, promote one tier up along TIER_LADDER based on real measured FPS.
      if (autoLadder && ladderIdx >= 0 && ladderIdx < ladder.length - 1) {
        return this._switchTierOnLadder(
          ladder[ladderIdx + 1],
          "tier_promote",
          "measured_frame_time_low",
          displayMode,
          meanMs,
          resKey,
          contentMeanMs,
        );
      }

      this._framesSinceAction = 0;
    } else {
      this._lowStreak = 0;
    }
    return null;
  }

  getActiveConfig() {
    return cloneTier(this._activeConfig);
  }

  getAvailableTiers() {
    return Object.values(this._tiers).map((t) => ({ id: t.id, label: t.label }));
  }

  getTierEvents() {
    return this._tierEvents.slice();
  }

  getDeviceInfo() {
    return {
      userAgent: this._ua,
      gpuRenderer: this._gpu.renderer,
      gpuVendor: this._gpu.vendor,
      maxTextureSize: this._gpu.maxTextureSize,
      deviceMemory: this._deviceMemory,
      hardwareConcurrency: this._hardwareConcurrency,
      devicePixelRatio: this._dpr,
      initialTierId: this._initialTierId,
      detectedTierId: this._detectedTierId,
      activeTierId: this._activeTierId,
      overrideTier: this._overrideTier,
      activeLodLayer: this._activeLodLayer,
      embeddedLayers: this.getEmbeddedLayerState(),
      tierLadder: this.getTierLadder(),
      activeConfig: this.getActiveConfig(),
      tierEvents: this.getTierEvents(),
    };
  }
}
