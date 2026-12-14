/**
 * Device GPU Tier & Quality Profile Classifier (`public/spatial/micro6dof/deviceTier.js`).
 *
 * Automatically balances maximum close-up sharpness against locked realtime frame rates:
 *   - `mobile_perf`: Legacy/midrange mobile GPUs (e.g. OnePlus 5 Snapdragon 835 / Adreno 540,
 *                    Adreno 3xx/4xx/5xx, Mali-T/G5x/G71/G72) -> prefers mobile video & mobile 3DGS
 *                    tiers (~85k-100k face-prioritized splats) for locked 55-60fps video & >=30fps 3DGS.
 *   - `mobile_hd`  : High-performance mobile GPUs (e.g. iPhone 12 Apple A14+, iPad, Snapdragon 865+ /
 *                    Adreno 650+/7xx, Mali-G78+) -> loads full HD video & full HD 3DGS tiers.
 *   - `desktop_hd` : Desktop WebGL2 GPUs & headless capture -> uncapped HD quality.
 */

export const SOFTWARE_RESOURCE_BUDGETS = Object.freeze({
  flagship: Object.freeze({
    maxSplatPoints: 1200000,
    maxCachedRoomPanos: 1,
    maxCachedMeshRooms: 1,
    maxRoomPanoLongSide: 4096,
    maxMeshAlbedoSide: 1024,
    maxMeshNormalSide: 1024,
    maxMeshOrmSide: 512,
    maxDecodeLongSide: 3840,
    forwardBufferSec: 0.18,
    softMemoryCeilingMb: 512,
  }),
  standard: Object.freeze({
    maxSplatPoints: 650000,
    maxCachedRoomPanos: 1,
    maxCachedMeshRooms: 1,
    maxRoomPanoLongSide: 4096,
    maxMeshAlbedoSide: 1024,
    maxMeshNormalSide: 1024,
    maxMeshOrmSide: 512,
    maxDecodeLongSide: 3840,
    forwardBufferSec: 0.15,
    softMemoryCeilingMb: 420,
  }),
  perf: Object.freeze({
    maxSplatPoints: 260000,
    maxCachedRoomPanos: 1,
    maxCachedMeshRooms: 1,
    maxRoomPanoLongSide: 2048,
    maxMeshAlbedoSide: 1024,
    maxMeshNormalSide: 512,
    maxMeshOrmSide: 512,
    maxDecodeLongSide: 2304,
    forwardBufferSec: 0.15,
    softMemoryCeilingMb: 320,
  }),
});

export function getResourceBudgetForTier(tierId) {
  const id = String(tierId || '').trim().toLowerCase();
  if (id === 'desktop_hd' || id === 'ios_flagship' || id === 'mobile_hd' || id === 'android_flagship') {
    return SOFTWARE_RESOURCE_BUDGETS.flagship;
  }
  if (id === 'ios_standard') {
    return SOFTWARE_RESOURCE_BUDGETS.standard;
  }
  return SOFTWARE_RESOURCE_BUDGETS.perf;
}

export const TIER_PROFILES = Object.freeze({
  qiyu_perf: Object.freeze({
    id: 'qiyu_perf',
    isMobilePerf: true,
    isVrHeadset: true,
    preferMobileVideo: true,
    preferMobile3dgs: true,
    bgGridMaxLong: 108,
    fgGridMaxLong: 160,
    l0FastDepthTap: 1,
    l1FastDepthTap: 2,
    mobileFastAA: 1,
    monoMaxDpr: 2.00,
    // On Qiyu Gen 1 (3840x2160 physical, innerWidth 960x540, dpr=4), sbsMaxDpr=2.25 reaches crisp 2048x1152
    // (1024x1152/eye = 2.02x more pixels than legacy 1440x810) while staying within Adreno 530 thermal budget.
    sbsMaxDpr: 2.25,
    monoMaxBufW: 1920,
    monoMaxBufH: 1080,
    sbsMaxBufW: 2048,
    sbsMaxBufH: 1152,
    // WebGL2 on-chip GMEM 4x MSAA eliminates stair-stepped 3D scene aliasing through 110-deg VR lenses
    sbsMsaaSamples: 4,
    // Verified from real iQIYI-A1 MediaCodec probe: OMX.qcom.video.decoder.{avc,hevc} maxHeight = 2160
    maxVideoDecodeHeight: 2160,
    bulletMaxBufW: 1600,
    bulletMaxBufH: 900,
    bulletRtScale: 0.78,
    bulletCloseupRtScale: 0.74,
    bulletSbsRtScale: 0.68,
    bulletHalfFloatRt: false,
    bulletUseExtSplats: false,
    bulletMaxStdDev: Math.sqrt(3.8),
    bulletMinPixelRadius: 0.50,
    bulletSbsMinPixelRadius: 0.68,
    bulletMaxPixelRadius: 104,
    bulletMinAlpha: 16.0 / 255.0,
    bulletMinSortMs: 80,
    bulletMaxCacheEntries: 1,
    macroMaxZoomMono: 1.0,
    macroMaxZoomSbs: 1.0,
  }),
  mobile_perf: Object.freeze({
    id: 'mobile_perf',
    isMobilePerf: true,
    isVrHeadset: false,
    preferMobileVideo: true,
    preferMobile3dgs: true,
    bgGridMaxLong: 96,
    fgGridMaxLong: 136,
    l0FastDepthTap: 1,
    l1FastDepthTap: 2, // 4-tap bilinear + spike clamp (no heavy 5-tap median unless large jump)
    mobileFastAA: 1,
    monoMaxDpr: 1.20, // Crisp ~877x493 on OP5 Adreno 540 (verified >=55-60fps sustained across all photoreal rooms with HUD visible!)
    sbsMaxDpr: 1.72,  // Crisp ~628x707 per eye in SBS VR for smooth dual-eye stereo
    monoMaxBufW: 1920,
    monoMaxBufH: 1080,
    sbsMaxBufW: 2048,
    sbsMaxBufH: 1152,
    sbsMsaaSamples: 4,
    maxVideoDecodeHeight: 0,
    bulletMaxBufW: 1600,
    bulletMaxBufH: 900,
    bulletRtScale: 0.85, // Sharper ~1242x698 RT while maintaining >=38fps mono on Adreno 540
    bulletCloseupRtScale: 0.82, // Crisp close-up fill-rate scale when 3DGS fills 100% of screen
    bulletSbsRtScale: 0.58, // Thermal-safe dual-eye batched SBS VR stereo 3DGS locked >=32fps sustained on Adreno 540
    bulletHalfFloatRt: false,
    bulletUseExtSplats: false, // Packed 128-bit RGBA32UI splats halve Adreno 540 vertex bandwidth (zero visual loss for SH0 SPZ)
    bulletMaxStdDev: Math.sqrt(4.0),
    bulletMinPixelRadius: 0.42, // Early-cull invisible sub-half-pixel splats in VS on Adreno 540
    bulletSbsMinPixelRadius: 0.82,
    bulletMaxPixelRadius: 112, // Caps giant close-up overdraw splats on Adreno 540
    bulletMinAlpha: 14.0 / 255.0,
    bulletMinSortMs: 72,
    bulletMaxCacheEntries: 1,
    macroMaxZoomMono: 1.0,
    macroMaxZoomSbs: 1.0,
  }),
  mobile_hd: Object.freeze({
    id: 'mobile_hd',
    isMobilePerf: false,
    isVrHeadset: false,
    preferMobileVideo: false,
    preferMobile3dgs: false,
    bgGridMaxLong: 220,
    fgGridMaxLong: 340,
    l0FastDepthTap: 0,
    l1FastDepthTap: 0,
    mobileFastAA: 0,
    monoMaxDpr: 3.0,
    sbsMaxDpr: 3.0,
    monoMaxBufW: 0,
    monoMaxBufH: 0,
    sbsMaxBufW: 0,
    sbsMaxBufH: 0,
    sbsMsaaSamples: 4,
    maxVideoDecodeHeight: 0,
    bulletMaxBufW: 0,
    bulletMaxBufH: 0,
    bulletRtScale: 1.0,
    bulletCloseupRtScale: 1.0,
    bulletSbsRtScale: 1.0,
    bulletHalfFloatRt: true,
    bulletUseExtSplats: false,
    bulletMaxStdDev: Math.sqrt(5.6),
    bulletMinPixelRadius: 0.0,
    bulletSbsMinPixelRadius: 0.0,
    bulletMaxPixelRadius: 512,
    bulletMinAlpha: 8.0 / 255.0,
    bulletMinSortMs: 42,
    bulletMaxCacheEntries: 1,
    macroMaxZoomMono: 1.0,
    macroMaxZoomSbs: 1.0,
  }),
  desktop_hd: Object.freeze({
    id: 'desktop_hd',
    isMobilePerf: false,
    isVrHeadset: false,
    preferMobileVideo: false,
    preferMobile3dgs: false,
    bgGridMaxLong: 240,
    fgGridMaxLong: 360,
    l0FastDepthTap: 0,
    l1FastDepthTap: 0,
    mobileFastAA: 0,
    monoMaxDpr: 3.0,
    sbsMaxDpr: 3.0,
    monoMaxBufW: 0,
    monoMaxBufH: 0,
    sbsMaxBufW: 0,
    sbsMaxBufH: 0,
    sbsMsaaSamples: 4,
    maxVideoDecodeHeight: 0,
    bulletMaxBufW: 0,
    bulletMaxBufH: 0,
    bulletRtScale: 1.0,
    bulletCloseupRtScale: 1.0,
    bulletSbsRtScale: 1.0,
    bulletHalfFloatRt: true,
    bulletUseExtSplats: true,
    bulletMaxStdDev: Math.sqrt(6.0),
    bulletMinPixelRadius: 0.0,
    bulletSbsMinPixelRadius: 0.0,
    bulletMaxPixelRadius: 512,
    bulletMinAlpha: 8.0 / 255.0,
    bulletMinSortMs: 24,
    bulletMaxCacheEntries: 3,
    macroMaxZoomMono: 1.0,
    macroMaxZoomSbs: 1.0,
  }),
  ios_flagship: Object.freeze({
    id: 'ios_flagship',
    isMobilePerf: false,
    isVrHeadset: false,
    preferMobileVideo: false,
    preferMobile3dgs: false,
    bgGridMaxLong: 220,
    fgGridMaxLong: 340,
    l0FastDepthTap: 0,
    l1FastDepthTap: 0,
    mobileFastAA: 0,
    monoMaxDpr: 3.0,
    sbsMaxDpr: 3.0,
    monoMaxBufW: 0,
    monoMaxBufH: 0,
    sbsMaxBufW: 0,
    sbsMaxBufH: 0,
    sbsMsaaSamples: 4,
    maxVideoDecodeHeight: 0,
    bulletMaxBufW: 0,
    bulletMaxBufH: 0,
    bulletRtScale: 0.92,
    bulletCloseupRtScale: 0.90,
    bulletSbsRtScale: 0.85,
    bulletHalfFloatRt: true,
    bulletUseExtSplats: false,
    bulletMaxStdDev: Math.sqrt(5.6),
    bulletMinPixelRadius: 0.25,
    bulletSbsMinPixelRadius: 0.35,
    bulletMaxPixelRadius: 512,
    bulletMinAlpha: 8.0 / 255.0,
    bulletMinSortMs: 36,
    bulletMaxCacheEntries: 1,
    macroMaxZoomMono: 1.0,
    macroMaxZoomSbs: 1.0,
  }),
  ios_standard: Object.freeze({
    id: 'ios_standard',
    isMobilePerf: false,
    isVrHeadset: false,
    preferMobileVideo: false,
    preferMobile3dgs: false,
    bgGridMaxLong: 180,
    fgGridMaxLong: 260,
    l0FastDepthTap: 0,
    l1FastDepthTap: 1,
    mobileFastAA: 0,
    monoMaxDpr: 3.0,
    sbsMaxDpr: 2.5,
    monoMaxBufW: 1920,
    monoMaxBufH: 1080,
    sbsMaxBufW: 2048,
    sbsMaxBufH: 1152,
    sbsMsaaSamples: 4,
    maxVideoDecodeHeight: 0,
    bulletMaxBufW: 1600,
    bulletMaxBufH: 900,
    bulletRtScale: 0.72,
    bulletCloseupRtScale: 0.70,
    bulletSbsRtScale: 0.65,
    bulletHalfFloatRt: true,
    bulletUseExtSplats: false,
    bulletMaxStdDev: Math.sqrt(4.8),
    bulletMinPixelRadius: 1.0,
    bulletSbsMinPixelRadius: 1.0,
    bulletMaxPixelRadius: 192,
    bulletMinAlpha: 10.0 / 255.0,
    bulletMinSortMs: 48,
    bulletMaxCacheEntries: 1,
    macroMaxZoomMono: 1.0,
    macroMaxZoomSbs: 1.0,
  }),
  android_flagship: Object.freeze({
    id: 'android_flagship',
    isMobilePerf: false,
    isAndroidFlagship: true,
    isVrHeadset: false,
    preferMobileVideo: false,
    preferMobile3dgs: false,
    bgGridMaxLong: 180,
    fgGridMaxLong: 280,
    l0FastDepthTap: 0,
    l1FastDepthTap: 1,
    mobileFastAA: 1,
    monoMaxDpr: 2.5,
    sbsMaxDpr: 2.5,
    monoMaxBufW: 2160,
    monoMaxBufH: 1080,
    sbsMaxBufW: 2160,
    sbsMaxBufH: 1080,
    sbsMsaaSamples: 4,
    maxVideoDecodeHeight: 0,
    bulletMaxBufW: 1600,
    bulletMaxBufH: 720,
    bulletRtScale: 0.65,
    bulletCloseupRtScale: 0.65,
    bulletSbsRtScale: 0.58,
    bulletHalfFloatRt: false,
    bulletUseExtSplats: false,
    bulletMaxStdDev: Math.sqrt(4.4),
    bulletMinPixelRadius: 1.0,
    bulletSbsMinPixelRadius: 1.0,
    bulletMaxPixelRadius: 192,
    bulletMinAlpha: 12.0 / 255.0,
    bulletMinSortMs: 48,
    bulletMaxCacheEntries: 1,
    macroMaxZoomMono: 1.0,
    macroMaxZoomSbs: 1.0,
  }),
  android_legacy: Object.freeze({
    id: 'android_legacy',
    isMobilePerf: true,
    isVrHeadset: false,
    preferMobileVideo: true,
    preferMobile3dgs: true,
    bgGridMaxLong: 120,
    fgGridMaxLong: 184,
    l0FastDepthTap: 1,
    l1FastDepthTap: 2,
    mobileFastAA: 1,
    monoMaxDpr: 2.00,
    sbsMaxDpr: 1.72,
    monoMaxBufW: 1920,
    monoMaxBufH: 1080,
    sbsMaxBufW: 2048,
    sbsMaxBufH: 1152,
    sbsMsaaSamples: 4,
    maxVideoDecodeHeight: 0,
    bulletMaxBufW: 1600,
    bulletMaxBufH: 900,
    bulletRtScale: 0.85,
    bulletCloseupRtScale: 0.82,
    bulletSbsRtScale: 0.58,
    bulletHalfFloatRt: false,
    bulletUseExtSplats: false,
    bulletMaxStdDev: Math.sqrt(4.0),
    bulletMinPixelRadius: 0.42,
    bulletSbsMinPixelRadius: 0.82,
    bulletMaxPixelRadius: 112,
    bulletMinAlpha: 14.0 / 255.0,
    bulletMinSortMs: 72,
    bulletMaxCacheEntries: 1,
    macroMaxZoomMono: 1.0,
    macroMaxZoomSbs: 1.0,
  }),
});

export function isMobilePerfTier(tier) {
  if (!tier || typeof tier !== 'object') return false;
  if (typeof tier.isMobilePerf === 'boolean') return tier.isMobilePerf;
  return tier.id === 'mobile_perf' || tier.id === 'android_legacy' || tier.id === 'qiyu_perf';
}

export function clampBufferDimensions(rawW, rawH, maxW = 0, maxH = 0, { forceEvenW = true, minDim = 64 } = {}) {
  let w = Math.max(minDim, Math.round(Number(rawW) || minDim));
  let h = Math.max(minDim, Math.round(Number(rawH) || minDim));
  const capW = Number(maxW) || 0;
  const capH = Number(maxH) || 0;
  if ((capW > 0 && w > capW) || (capH > 0 && h > capH)) {
    const scaleW = capW > 0 ? capW / w : 1.0;
    const scaleH = capH > 0 ? capH / h : 1.0;
    const scale = Math.min(1.0, scaleW, scaleH);
    w = Math.max(minDim, Math.round(w * scale));
    h = Math.max(minDim, Math.round(h * scale));
  }
  if (forceEvenW) {
    w = Math.max(minDim, w & ~1);
  }
  return { width: w, height: h };
}

export function readGlRendererString(gl) {
  if (!gl) return '';
  try {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) {
      const unmasked = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
      if (unmasked) return String(unmasked);
    }
    return String(gl.getParameter(gl.RENDERER) || '');
  } catch (_) {
    return '';
  }
}

export function detectDeviceTier({
  gl = null,
  userAgent = null,
  overrideTier = null,
  captureMode = false,
  isQiyu = null,
  deviceModel = null,
  potentialEdrHeadroom = null,
} = {}) {
  const override = String(overrideTier || '').trim().toLowerCase();
  if (override && TIER_PROFILES[override]) {
    return {
      ...TIER_PROFILES[override],
      resourceBudget: getResourceBudgetForTier(override),
      gpuRenderer: readGlRendererString(gl),
      forced: true,
    };
  }
  if (captureMode) {
    return {
      ...TIER_PROFILES.desktop_hd,
      resourceBudget: getResourceBudgetForTier('desktop_hd'),
      gpuRenderer: readGlRendererString(gl),
      forced: false,
    };
  }

  const ua = userAgent != null
    ? String(userAgent)
    : (typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '');
  const gpu = readGlRendererString(gl);

  const qiyuDetected = isQiyu !== null
    ? Boolean(isQiyu)
    : Boolean(
      (typeof globalThis !== 'undefined' && globalThis.__QIYU_NATIVE__)
      || /Qiyu|iQiyiVR|AiqiyiVR/i.test(ua)
    );
  if (qiyuDetected) {
    return {
      ...TIER_PROFILES.qiyu_perf,
      resourceBudget: getResourceBudgetForTier('qiyu_perf'),
      gpuRenderer: gpu,
      forced: false,
    };
  }

  const isIos = /iPhone|iPad|iPod/i.test(ua)
    || (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);

  if (isIos) {
    const model = String(deviceModel || '').trim();
    if (model) {
      const mIphone = /^iPhone(\d+),/i.exec(model);
      const mIpad = /^iPad(\d+),/i.exec(model);
      const gen = mIphone ? Number(mIphone[1]) : (mIpad ? Number(mIpad[1]) : 0);
      const isFlagshipIos = (mIphone && gen >= 15) || (mIpad && gen >= 14);
      const profile = isFlagshipIos ? TIER_PROFILES.ios_flagship : TIER_PROFILES.ios_standard;
      return {
        ...profile,
        resourceBudget: getResourceBudgetForTier(profile.id),
        deviceModel: model,
        potentialEdrHeadroom: Number.isFinite(Number(potentialEdrHeadroom)) ? Number(potentialEdrHeadroom) : null,
        gpuRenderer: gpu,
        forced: false,
      };
    }
    return {
      ...TIER_PROFILES.mobile_hd,
      resourceBudget: getResourceBudgetForTier('mobile_hd'),
      gpuRenderer: gpu,
      forced: false,
    };
  }

  if (isAndroid) {
    // Classify legacy / midrange mobile GPUs (OnePlus 5 Adreno 540, Qiyu Adreno 530, Adreno 3xx/4xx/5xx, Mali-T/G5x/G71/G72/G76)
    const isLegacyGpu = /Adreno.*(?:3\d\d|4\d\d|5\d\d|6[0-3]\d)|Mali-(?:T[678]\d\d|G5\d|G71(?!\d)|G72|G76)|PowerVR/i.test(gpu);
    const isHighEndAndroidGpu = /Adreno.*(?:6[5-9]\d|7\d\d|8\d\d)|Mali-G7[89]|Mali-G71\d|Immortalis|Xclipse/i.test(gpu);
    if (isLegacyGpu || (!isHighEndAndroidGpu && /Android\s+(?:[5-9]|10)\b/i.test(ua))) {
      return {
        ...TIER_PROFILES.mobile_perf,
        resourceBudget: getResourceBudgetForTier('mobile_perf'),
        gpuRenderer: gpu,
        forced: false,
      };
    }
    return {
      ...TIER_PROFILES.android_flagship,
      id: 'mobile_hd',
      resourceBudget: getResourceBudgetForTier('android_flagship'),
      gpuRenderer: gpu,
      forced: false,
    };
  }

  return {
    ...TIER_PROFILES.desktop_hd,
    resourceBudget: getResourceBudgetForTier('desktop_hd'),
    gpuRenderer: gpu,
    forced: false,
  };
}
