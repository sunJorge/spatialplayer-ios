/**
 * Spatial v2 HEVC Main10 Rendition Auto-Selector & Diagnostic AVC Gate (`WO-09C`).
 *
 * Selects between the 4K master atlas (`spatial.mp4` + `spatial_meta.json`) and
 * the 2K rendition (`spatial_2k.mp4` + `spatial_meta_2k.json`) based on physical
 * display resolution and `MediaCapabilities.decodingInfo()`, while keeping H.264
 * (`?compat=avc` / `?compat=avc2k`) strictly disabled by default unless explicitly
 * opted in via `?diagAvcFallback=1`.
 */

const MOBILE_UA_REGEX = /Android|iPhone|iPad|iPod|Mobile/i;

export function resolveSiblingAssetUrl(baseUrl, siblingFileName) {
  const sibling = String(siblingFileName || '').trim();
  if (!sibling) return String(baseUrl || '');
  const rawBase = String(baseUrl || '').trim();
  const qIdx = rawBase.indexOf('?');
  const hIdx = rawBase.indexOf('#');
  const cutIdx =
    qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx >= 0 ? hIdx : -1;
  const basePath = cutIdx >= 0 ? rawBase.slice(0, cutIdx) : rawBase;
  const baseQuery =
    qIdx >= 0 ? rawBase.slice(qIdx, hIdx > qIdx ? hIdx : rawBase.length) : '';

  if (/^(https?:|blob:|data:)/i.test(sibling) || sibling.startsWith('/')) {
    return sibling.includes('?') || !baseQuery ? sibling : `${sibling}${baseQuery}`;
  }

  const slashIdx = basePath.lastIndexOf('/');
  const prefix = slashIdx >= 0 ? basePath.slice(0, slashIdx + 1) : '';
  const combined = `${prefix}${sibling}`;
  return combined.includes('?') || !baseQuery ? combined : `${combined}${baseQuery}`;
}

export function computePhysicalScreenDimensions({ screenWidth = 0, screenHeight = 0, dpr = 1 } = {}) {
  const w = Math.max(0, Number(screenWidth) || 0);
  const h = Math.max(0, Number(screenHeight) || 0);
  const scale = Math.max(1, Number(dpr) || 1);
  let physLong = Math.round(Math.max(w, h) * scale);
  let physShort = Math.round(Math.min(w, h) * scale);

  // Android fractional DPR (e.g. 420dpi -> dpr=2.625, CSS screen=732x412) rounds CSS viewport
  // up to integers, yielding 732*2.625=1921.5 (1922) and 412*2.625=1081.5 (1082) on physical 1920x1080.
  if (Math.abs(scale - Math.round(scale)) > 1e-3) {
    const roundingSlack = Math.ceil(scale);
    if (Math.abs(physLong - 1920) <= roundingSlack) physLong = 1920;
    if (Math.abs(physShort - 1080) <= roundingSlack) physShort = 1080;
  }

  const is1080pOrLowerScreen = physLong > 0 && physLong <= 1920 && physShort <= 1080;
  const isMobile2kScreen = physLong > 0 && physLong <= 2600 && physShort <= 1220;
  return {
    physLong,
    physShort,
    screenPhysicalPx: `${physLong}x${physShort}`,
    is1080pOrLowerScreen,
    isMobile2kScreen
  };
}

export function resolveHevcTierDimensions(meta, masterMeta = null) {
  const refHeroW = Number(masterMeta?.media?.heroWidth || meta?.rendition?.masterHeroWidth || meta?.media?.heroWidth || 1920);
  const refHeroH = Number(masterMeta?.media?.heroHeight || meta?.rendition?.masterHeroHeight || meta?.media?.heroHeight || 1080);
  const isPortrait = refHeroH > refHeroW;
  const fps = Number(masterMeta?.fps || meta?.fps || 30);

  const w4k = Number(
    masterMeta?.media?.atlasWidth ||
      meta?.rendition?.masterAtlasWidth ||
      (meta?.rendition?.tier ? 0 : meta?.media?.atlasWidth) ||
      (isPortrait ? 3808 : 3552)
  );
  const h4k = Number(
    masterMeta?.media?.atlasHeight ||
      meta?.rendition?.masterAtlasHeight ||
      (meta?.rendition?.tier ? 0 : meta?.media?.atlasHeight) ||
      (isPortrait ? 1920 : 2016)
  );

  const rend2k = masterMeta?.media?.renditions?.['2k'] || null;
  const activeIs2k = meta?.rendition?.tier === '2k';
  const w2k = Number(
    rend2k?.atlasWidth ||
      (activeIs2k ? meta?.media?.atlasWidth : 0) ||
      (isPortrait ? 2512 : 2480)
  );
  const h2k = Number(
    rend2k?.atlasHeight ||
      (activeIs2k ? meta?.media?.atlasHeight : 0) ||
      (isPortrait ? 1280 : 1424)
  );

  return { isPortrait, fps, w4k, h4k, w2k, h2k };
}

export async function querySingleDecodingConfig(
  contentType,
  width,
  height,
  bitrate,
  framerate,
  mediaCapabilities = globalThis?.navigator?.mediaCapabilities
) {
  const cfg = { type: 'file', video: { contentType, width, height, bitrate, framerate } };
  if (!mediaCapabilities || typeof mediaCapabilities.decodingInfo !== 'function') {
    return {
      available: false,
      supported: false,
      smooth: false,
      powerEfficient: false,
      queriedConfiguration: cfg
    };
  }
  try {
    const info = await mediaCapabilities.decodingInfo(cfg);
    return {
      available: true,
      supported: Boolean(info.supported),
      smooth: Boolean(info.smooth),
      powerEfficient: Boolean(info.powerEfficient),
      queriedConfiguration: cfg
    };
  } catch (err) {
    return {
      available: true,
      supported: false,
      smooth: false,
      powerEfficient: false,
      error: String(err?.message || err),
      queriedConfiguration: cfg
    };
  }
}

async function queryHevcProfileWithFallback(hvc1Codec, hev1Codec, width, height, bitrate, fps, mc) {
  const hvc1Res = await querySingleDecodingConfig(hvc1Codec, width, height, bitrate, fps, mc);
  if (hvc1Res.supported) {
    return hvc1Res;
  }
  const hev1Res = await querySingleDecodingConfig(hev1Codec, width, height, bitrate, fps, mc);
  if (hev1Res.supported) {
    return { ...hev1Res, hvc1Result: hvc1Res, hev1Result: hev1Res };
  }
  return { ...hvc1Res, hev1Result: hev1Res };
}

export async function queryHevcMain10Tiers(
  meta,
  masterMeta = null,
  { includeAvc4k = true, mediaCapabilities = globalThis?.navigator?.mediaCapabilities } = {}
) {
  const { fps, w4k, h4k, w2k, h2k } = resolveHevcTierDimensions(meta, masterMeta);

  const [hevcMain10_4k, hevcMain10_2k, avcHigh_4k] = await Promise.all([
    queryHevcProfileWithFallback(
      'video/mp4; codecs="hvc1.2.4.L153.B0"',
      'video/mp4; codecs="hev1.2.4.L153.B0"',
      w4k,
      h4k,
      12000000,
      fps,
      mediaCapabilities
    ),
    queryHevcProfileWithFallback(
      'video/mp4; codecs="hvc1.2.4.L150.B0"',
      'video/mp4; codecs="hev1.2.4.L150.B0"',
      w2k,
      h2k,
      8000000,
      fps,
      mediaCapabilities
    ),
    includeAvc4k
      ? querySingleDecodingConfig(
          'video/mp4; codecs="avc1.640033"',
          w4k,
          h4k,
          12000000,
          fps,
          mediaCapabilities
        )
      : Promise.resolve(null)
  ]);

  const out = { hevcMain10_4k, hevcMain10_2k };
  if (includeAvc4k) {
    out.avcHigh_4k = avcHigh_4k;
  }
  return out;
}

export function selectAtlasRendition({
  masterMeta,
  masterMetaUrl = '',
  masterVideoUrl = '',
  tierOverride = null,
  userAgent = '',
  isMobileUa,
  maxTouchPoints = Number(globalThis?.navigator?.maxTouchPoints || 0),
  screenWidth = 0,
  screenHeight = 0,
  dpr = 1,
  hevc4k = { supported: false, smooth: false },
  hevc2k = { supported: false, smooth: false }
} = {}) {
  const rend2k = masterMeta?.media?.renditions?.['2k'] || null;
  const uaStr = String(userAgent || '');
  const mobile =
    typeof isMobileUa === 'boolean'
      ? isMobileUa
      : MOBILE_UA_REGEX.test(uaStr) || (Number(maxTouchPoints) > 1 && /Macintosh/i.test(uaStr));
  const { physLong, physShort, screenPhysicalPx, is1080pOrLowerScreen, isMobile2kScreen } =
    computePhysicalScreenDimensions({ screenWidth, screenHeight, dpr });

  const normalizedOverride = String(tierOverride || '').trim().toLowerCase();
  const resolvedMeta2kUrl = rend2k?.metaFile
    ? resolveSiblingAssetUrl(masterMetaUrl, rend2k.metaFile)
    : '';
  const resolvedVideo2kUrl = rend2k?.file
    ? resolveSiblingAssetUrl(masterVideoUrl, rend2k.file)
    : '';

  let selectedTier = '4k';
  let reason = 'no_2k_rendition_available';

  if (normalizedOverride === '4k') {
    selectedTier = '4k';
    reason = 'explicit_tier_override_4k';
  } else if (normalizedOverride === '2k' && rend2k) {
    selectedTier = '2k';
    reason = 'explicit_tier_override_2k';
  } else if (rend2k) {
    if (mobile && is1080pOrLowerScreen && Boolean(hevc2k?.supported)) {
      selectedTier = '2k';
      reason = '1080p_screen_auto_2k';
    } else if (mobile && isMobile2kScreen && Boolean(hevc2k?.supported)) {
      selectedTier = '2k';
      reason = !hevc4k?.supported
        ? '4k_unsupported_auto_2k'
        : !hevc4k?.smooth
          ? '4k_not_smooth_auto_2k'
          : 'mobile_2k_screen_auto_2k';
    } else if (Boolean(hevc4k?.supported) && Boolean(hevc4k?.smooth)) {
      selectedTier = '4k';
      reason = mobile ? 'mobile_4k_smooth' : 'desktop_4k_smooth';
    } else if (Boolean(hevc2k?.supported)) {
      selectedTier = '2k';
      reason = !hevc4k?.supported ? '4k_unsupported_auto_2k' : '4k_not_smooth_auto_2k';
    } else {
      selectedTier = '4k';
      reason = 'hevc_capabilities_reported_unsupported';
    }
  }

  const use2k = selectedTier === '2k' && Boolean(rend2k);
  const activeMetaUrl = use2k ? resolvedMeta2kUrl : masterMetaUrl;
  const activeVideoUrl = use2k ? resolvedVideo2kUrl : masterVideoUrl;

  return {
    selectedTier: use2k ? '2k' : '4k',
    selectedCodec: 'hevc_main10',
    reason,
    masterUrl: masterVideoUrl,
    masterMetaUrl,
    activeVideoUrl,
    activeMetaUrl,
    resolvedMeta2kUrl: resolvedMeta2kUrl || null,
    resolvedVideo2kUrl: resolvedVideo2kUrl || null,
    isMobileUa: mobile,
    is1080pOrLowerScreen,
    isMobile2kScreen,
    physLong,
    physShort,
    screenPhysicalPx,
    hevcMain10_4k: hevc4k,
    hevcMain10_2k: hevc2k
  };
}

export function isDiagnosticAvcFallbackEnabled({ options = {}, params = null } = {}) {
  if (options?.allowCodecFallback === true) return true;
  if (params && typeof params.get === 'function') {
    if (params.get('diagAvcFallback') === '1') return true;
    if (params.get('compat') === 'avc') return true;
  }
  return false;
}

export function loadVideoElementSrc(video, srcUrl, setSuppressToast = () => {}) {
  video.pause();
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  setSuppressToast(true);
  video.src = srcUrl;
  return new Promise((resolve, reject) => {
    if (video.readyState >= 2) {
      setSuppressToast(false);
      resolve();
      return;
    }
    const cleanup = () => {
      setSuppressToast(false);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('error', onErr);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      const code = video.error?.code || 0;
      const message = video.error?.message || '';
      cleanup();
      const err = new Error(`Failed to load video (${code}): ${message || srcUrl}`);
      err.mediaErrorCode = code;
      err.mediaErrorMessage = message;
      reject(err);
    };
    video.addEventListener('loadeddata', onReady, { once: true });
    video.addEventListener('error', onErr, { once: true });
    video.load();
  });
}

async function defaultFetchJson(url) {
  const trimmed = String(url || '').trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed);
  }
  const res = await fetch(trimmed);
  if (!res.ok) {
    throw new Error(`Failed to fetch spatial metadata (${res.status}): ${trimmed}`);
  }
  return res.json();
}

export async function loadSpatialVideoWithPolicy({
  resolvedMetaUrl,
  resolvedVideoUrl,
  options = {},
  params = null,
  tryLoadVideoSrc,
  fetchJson = defaultFetchJson,
  userAgent = globalThis?.navigator?.userAgent || '',
  maxTouchPoints = Number(globalThis?.navigator?.maxTouchPoints || 0),
  screenWidth = globalThis?.window?.screen?.width || 0,
  screenHeight = globalThis?.window?.screen?.height || 0,
  dpr = globalThis?.window?.devicePixelRatio || 1,
  mediaCapabilities = globalThis?.navigator?.mediaCapabilities
}) {
  const masterMeta = await fetchJson(resolvedMetaUrl);
  const tiers = await queryHevcMain10Tiers(masterMeta, masterMeta, {
    includeAvc4k: false,
    mediaCapabilities
  });

  const tierOverride = options.tier || (params && typeof params.get === 'function' ? params.get('tier') : null);
  const selection = selectAtlasRendition({
    masterMeta,
    masterMetaUrl: resolvedMetaUrl,
    masterVideoUrl: resolvedVideoUrl,
    tierOverride,
    userAgent,
    maxTouchPoints,
    screenWidth,
    screenHeight,
    dpr,
    hevc4k: tiers.hevcMain10_4k,
    hevc2k: tiers.hevcMain10_2k
  });

  let effectiveMeta = masterMeta;
  let effectiveMetaUrl = selection.activeMetaUrl;
  if (selection.selectedTier === '2k' && selection.activeMetaUrl !== resolvedMetaUrl) {
    effectiveMeta = await fetchJson(selection.activeMetaUrl);
  }

  const diagAvcEnabled = isDiagnosticAvcFallbackEnabled({ options, params });
  const renditionSelection = {
    selectedTier: selection.selectedTier,
    selectedCodec: 'hevc_main10',
    reason: selection.reason,
    masterUrl: resolvedVideoUrl,
    activeVideoUrl: selection.activeVideoUrl,
    activeMetaUrl: selection.activeMetaUrl,
    screenPhysicalPx: selection.screenPhysicalPx,
    hevcMain10_4k: tiers.hevcMain10_4k,
    hevcMain10_2k: tiers.hevcMain10_2k
  };

  const videoDecodeFallback = {
    diagnosticSwitchEnabled: diagAvcEnabled,
    diagnosticParam: '?diagAvcFallback=1',
    triggered: false,
    selectedTier: selection.selectedTier,
    selectedCodec: 'hevc_main10',
    selectionReason: selection.reason,
    primaryUrl: selection.activeVideoUrl
  };

  const canAttemptAvc = diagAvcEnabled && !/compat=avc/i.test(selection.activeVideoUrl);
  try {
    await tryLoadVideoSrc(selection.activeVideoUrl, canAttemptAvc);
  } catch (primaryErr) {
    videoDecodeFallback.primaryErrorCode = primaryErr.mediaErrorCode || 0;
    videoDecodeFallback.primaryErrorMessage = primaryErr.mediaErrorMessage || String(primaryErr.message);

    if (!canAttemptAvc || primaryErr.mediaErrorCode !== 4) {
      throw Object.assign(primaryErr, { videoDecodeFallback, renditionSelection });
    }

    const sepV = resolvedVideoUrl.includes('?') ? '&' : '?';
    const compat4kUrl = `${resolvedVideoUrl}${sepV}compat=avc`;
    try {
      await tryLoadVideoSrc(compat4kUrl, true);
      effectiveMeta = masterMeta;
      effectiveMetaUrl = resolvedMetaUrl;
      renditionSelection.selectedTier = '4k';
      renditionSelection.selectedCodec = 'avc_diagnostic_fallback';
      renditionSelection.activeVideoUrl = compat4kUrl;
      renditionSelection.activeMetaUrl = resolvedMetaUrl;
      Object.assign(videoDecodeFallback, {
        triggered: true,
        tier: 'avc_4k',
        selectedTier: '4k',
        selectedCodec: 'avc_diagnostic_fallback',
        fallbackUrl: compat4kUrl,
        reason:
          'Diagnostic ?diagAvcFallback=1 switch active: WebView rejected HEVC stream; loaded BT.709 tv H.264 4K diagnostic rendition'
      });
    } catch (avc4kErr) {
      if (avc4kErr.mediaErrorCode !== 4) {
        throw Object.assign(avc4kErr, { videoDecodeFallback, renditionSelection });
      }
      const compat2kVideoUrl = `${resolvedVideoUrl}${sepV}compat=avc2k`;
      const sepM = resolvedMetaUrl.includes('?') ? '&' : '?';
      effectiveMetaUrl = `${resolvedMetaUrl}${sepM}compat=avc2k`;
      await tryLoadVideoSrc(compat2kVideoUrl, false);
      effectiveMeta = await fetchJson(effectiveMetaUrl);
      renditionSelection.selectedTier = '2k';
      renditionSelection.selectedCodec = 'avc_diagnostic_fallback';
      renditionSelection.activeVideoUrl = compat2kVideoUrl;
      renditionSelection.activeMetaUrl = effectiveMetaUrl;
      Object.assign(videoDecodeFallback, {
        triggered: true,
        tier: 'avc_2k',
        selectedTier: '2k',
        selectedCodec: 'avc_diagnostic_fallback',
        avc4kErrorMessage: avc4kErr.mediaErrorMessage || String(avc4kErr.message),
        fallbackUrl: compat2kVideoUrl,
        fallbackMetaUrl: effectiveMetaUrl,
        reason:
          'Diagnostic ?diagAvcFallback=1 switch active: WebView rejected HEVC and >3840 AVC; loaded 2K BT.709 tv H.264 diagnostic rendition'
      });
    }
  }

  return {
    masterMeta,
    effectiveMeta,
    effectiveMetaUrl,
    activeVideoUrl: renditionSelection.activeVideoUrl,
    renditionSelection,
    videoDecodeFallback
  };
}
