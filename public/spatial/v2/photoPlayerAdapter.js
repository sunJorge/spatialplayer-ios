import * as THREE from 'three';
import { PhotoRenderer } from './photoRenderer.js';

/**
 * Spatial v2 Photo Player Adapter (`public/spatial/v2/photoPlayerAdapter.js`, WO-10 / WO-15).
 *
 * Dynamically imported by `SpatialV2PlayerApp` when `?photo=` (or photo `?meta=`) is requested.
 * Supports `.ply` and `.spz` 3DGS assets, per-device optimization tiers (`auto`, `ios`, `android`,
 * `spz_full`, `raw`), URL query ablation overrides, and bullet-time pause parallax anchoring.
 */

function toAbsoluteUrl(app, rawPathOrUrl, baseHref) {
  const resolved =
    app && typeof app.resolveServerUrl === 'function'
      ? app.resolveServerUrl(rawPathOrUrl)
      : String(rawPathOrUrl || '').trim();
  return new URL(resolved, baseHref).href;
}

function detectMobilePlatform() {
  const ua = globalThis?.navigator?.userAgent || '';
  if (/Android/i.test(ua)) return 'android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (globalThis?.Capacitor?.getPlatform) {
    const p = globalThis.Capacitor.getPlatform();
    if (p === 'android' || p === 'ios') return p;
  }
  return 'desktop';
}

export function buildDefaultPhotoMeta(plyHref, width = 1920, height = 1080, hFovDeg = 65.0) {
  const fPx = width / (2.0 * Math.tan((hFovDeg * Math.PI) / 360.0));
  return {
    schema: 'spatial_scene/2',
    kind: 'photo',
    source: 'photo',
    orientation: width >= height ? 'landscape' : 'portrait',
    media: {
      file: plyHref,
      format: plyHref.toLowerCase().endsWith('.spz') ? 'spz_3dgs' : 'ply_3dgs',
      heroWidth: width,
      heroHeight: height,
      width,
      height,
      coordinateSystem: 'opencv_x_right_y_down_z_forward',
      threeJsQuaternionXYZW: [1.0, 0.0, 0.0, 0.0]
    },
    geometry: {
      baselineM: 0.063,
      intrinsics: {
        fx: fPx,
        fy: fPx,
        fPx,
        cx: (width - 1) * 0.5,
        cy: (height - 1) * 0.5,
        hFovDeg
      }
    }
  };
}

async function maybeSelectMobileVariantMeta(baseMeta, metaHref, explicitPlyHref, requestedTier) {
  if (explicitPlyHref) return { meta: baseMeta, metaUrl: metaHref, selectedTier: 'explicit_ply' };
  const platform = detectMobilePlatform();
  const tier = String(requestedTier || (platform === 'desktop' ? 'raw' : 'auto')).toLowerCase();
  if (tier === 'raw' || tier === 'ply') {
    return { meta: baseMeta, metaUrl: metaHref, selectedTier: 'raw_ply' };
  }

  const candidateKey =
    tier === 'auto'
      ? platform === 'android'
        ? 'android'
        : platform === 'ios'
          ? 'ios'
          : ''
      : tier;
  if (!candidateKey) {
    return { meta: baseMeta, metaUrl: metaHref, selectedTier: 'raw_ply' };
  }

  // 1) Embedded `mobileVariants` map inside `photo_meta_auto.json` / `photo_meta.json`
  const embedded = baseMeta?.mobileVariants?.[candidateKey];
  if (embedded && embedded.file) {
    const mergedMeta = {
      ...baseMeta,
      media: {
        ...baseMeta.media,
        ...embedded
      }
    };
    return { meta: mergedMeta, metaUrl: metaHref, selectedTier: candidateKey };
  }

  // 2) Single importance-sorted PLY (`sorted/<photoId>/photo_meta.json` or sibling `photo_meta_sorted.json`)
  const inferSortedPhotoId = (href, rawFile) => {
    const f = String(rawFile || '').toLowerCase();
    if (f === 'real_sweep.ply' || href.includes('sweep_real_photo')) return 'demo-photo';
    for (const id of ['landscape', 'portrait', 'fern', 'room']) {
      if (f.startsWith(id) || href.includes(`/${id}/`)) return id;
    }
    return '';
  };
  if (tier === 'auto' || tier === 'sorted') {
    const inferredId = inferSortedPhotoId(metaHref, baseMeta?.media?.file);
    const sortedCandidates = [new URL('photo_meta_sorted.json', metaHref).href];
    if (inferredId) {
      sortedCandidates.push(new URL(`/ext-temp/photo-device/sorted/${inferredId}/photo_meta.json`, metaHref).href);
    }
    for (const candHref of sortedCandidates) {
      if (candHref === metaHref) continue;
      try {
        const res = await fetch(candHref);
        if (res.ok) {
          const sm = await res.json();
          if (sm && sm.schema === 'spatial_scene/2') {
            return { meta: sm, metaUrl: candHref, selectedTier: 'sorted_range' };
          }
        }
      } catch (_) {}
    }
  }

  // 3) Sibling `photo_meta_<tier>.json` next to `photo_meta.json`
  try {
    const siblingHref = new URL(`photo_meta_${candidateKey}.json`, metaHref).href;
    if (siblingHref !== metaHref) {
      const res = await fetch(siblingHref);
      if (res.ok) {
        const varMeta = await res.json();
        if (varMeta && varMeta.schema === 'spatial_scene/2') {
          return { meta: varMeta, metaUrl: siblingHref, selectedTier: candidateKey };
        }
      }
    }
  } catch (_) {}

  return { meta: baseMeta, metaUrl: metaHref, selectedTier: baseMeta?.media?.format || 'default' };
}

export async function resolvePhotoAssetSpec(
  app,
  { photoParam = '', metaParam = '', plyParam = '', photoTier = '' } = {}
) {
  const baseHref =
    typeof window !== 'undefined' && window.location ? window.location.href : 'http://127.0.0.1/';
  const explicitPlyHref = plyParam ? toAbsoluteUrl(app, plyParam, baseHref) : '';
  const tierReq = photoTier || app?.params?.get?.('photoTier') || '';

  if (photoParam) {
    const trimmed = String(photoParam).trim();
    const normalizedPhotoParam =
      /^[A-Za-z0-9_-]+$/.test(trimmed) && !/\.(json|ply|spz)$/i.test(trimmed)
        ? `/temp/bet1/photo/${trimmed}/photo_meta.json`
        : trimmed;
    const targetUrl = new URL(toAbsoluteUrl(app, normalizedPhotoParam, baseHref));
    const lowerPath = targetUrl.pathname.toLowerCase();

    if (lowerPath.endsWith('.json')) {
      const res = await fetch(targetUrl.href);
      if (!res.ok) throw new Error(`Failed to fetch photo metadata (${res.status}): ${targetUrl.href}`);
      const rawMeta = await res.json();
      const picked = await maybeSelectMobileVariantMeta(rawMeta, targetUrl.href, explicitPlyHref, tierReq);
      const plyUrl = explicitPlyHref || new URL(picked.meta?.media?.file || '', picked.metaUrl).href;
      return { meta: picked.meta, plyUrl, metaUrl: picked.metaUrl, selectedTier: picked.selectedTier };
    }

    if (lowerPath.endsWith('.ply') || lowerPath.endsWith('.spz')) {
      const plyUrl = explicitPlyHref || targetUrl.href;
      const siblingMetaHref = new URL('photo_meta.json', targetUrl.href).href;
      let meta = null;
      try {
        const res = await fetch(siblingMetaHref);
        if (res.ok) {
          const parsed = await res.json();
          if (parsed && parsed.schema === 'spatial_scene/2') meta = parsed;
        }
      } catch (_) {}
      if (!meta) meta = buildDefaultPhotoMeta(plyUrl);
      return { meta, plyUrl, metaUrl: siblingMetaHref, selectedTier: 'direct_splat' };
    }

    if (!targetUrl.pathname.endsWith('/')) targetUrl.pathname = `${targetUrl.pathname}/`;
    const dirMetaHref = new URL('photo_meta.json', targetUrl.href).href;
    const res = await fetch(dirMetaHref);
    if (!res.ok) throw new Error(`Failed to fetch directory photo_meta.json (${res.status}): ${dirMetaHref}`);
    const rawMeta = await res.json();
    const picked = await maybeSelectMobileVariantMeta(rawMeta, dirMetaHref, explicitPlyHref, tierReq);
    const plyUrl = explicitPlyHref || new URL(picked.meta?.media?.file || '', picked.metaUrl).href;
    return { meta: picked.meta, plyUrl, metaUrl: picked.metaUrl, selectedTier: picked.selectedTier };
  }

  if (metaParam) {
    const metaHref = toAbsoluteUrl(app, metaParam, baseHref);
    const res = await fetch(metaHref);
    if (!res.ok) throw new Error(`Failed to fetch spatial metadata (${res.status}): ${metaHref}`);
    const rawMeta = await res.json();
    if (!rawMeta || rawMeta.kind !== 'photo') {
      throw new Error('Missing ?video=<url> parameter for spatial video metadata');
    }
    const picked = await maybeSelectMobileVariantMeta(rawMeta, metaHref, explicitPlyHref, tierReq);
    const plyUrl = explicitPlyHref || new URL(picked.meta?.media?.file || '', picked.metaUrl).href;
    return { meta: picked.meta, plyUrl, metaUrl: picked.metaUrl, selectedTier: picked.selectedTier };
  }

  throw new Error('Missing ?photo=<url> parameter');
}

function buildMobileRendererProfile(meta, params) {
  const platform = detectMobilePlatform();
  const w = Number(meta?.media?.heroWidth || meta?.media?.width) || 1024;
  const h = Number(meta?.media?.heroHeight || meta?.media?.height) || 576;
  const pixels = w * h;

  const scaleOverride = params?.has?.('photoScale') ? Number(params.get('photoScale')) : NaN;
  const packedOverride = params?.has?.('packedSplats') ? params.get('packedSplats') === '1' : null;
  const cacheOverride = params?.has?.('frameCache') ? params.get('frameCache') !== '0' : null;
  const sortMsOverride = params?.has?.('sortMs') ? Number(params.get('sortMs')) : NaN;
  const maxSplatsOverride = params?.has?.('maxSplats') ? Number(params.get('maxSplats')) : NaN;
  const fpAlphaOverride = params?.has?.('footprintAlpha') ? Number(params.get('footprintAlpha')) : NaN;
  const maxCanvasHOverride = params?.has?.('maxCanvasH') ? Number(params.get('maxCanvasH')) : NaN;

  if (
    platform === 'desktop' &&
    !Number.isFinite(scaleOverride) &&
    !Number.isFinite(maxSplatsOverride) &&
    packedOverride === null &&
    cacheOverride === null
  ) {
    return {
      platform,
      preferHalfFloat: false,
      renderScale: 1.0,
      usePackedSplats: false,
      fastBorder: false,
      solidAlphaGate: 0.999,
      maxStdDev: Math.sqrt(8),
      minAlpha: 0.5 / 255.0,
      minSortIntervalMs: Number.isFinite(sortMsOverride) ? sortMsOverride : 0,
      enableFrameCache: false,
      warmupOnLoad: false,
      maxSplats: 0,
      footprintAlpha: 0.85,
      maxCanvasHeight: 0
    };
  }

  const isAndroid = platform === 'android';
  const defaultScale = isAndroid
    ? Number(Math.min(0.75, Math.max(0.48, Math.sqrt(305000 / Math.max(1, pixels)))).toFixed(4))
    : platform === 'ios'
      ? pixels > 1_200_000 ? 0.75 : 1.0
      : 1.0;
  const defaultMaxSplats = isAndroid ? 116000 : platform === 'ios' ? 300000 : 0;
  const defaultMaxCanvasH = isAndroid ? 900 : 0;
  const defaultFootprintAlpha = isAndroid ? (pixels > 1_200_000 ? 0.92 : 0.88) : 0.86;

  return {
    platform,
    preferHalfFloat: true,
    renderScale: Number.isFinite(scaleOverride) ? scaleOverride : defaultScale,
    usePackedSplats: packedOverride !== null ? packedOverride : isAndroid,
    fastBorder: platform !== 'desktop',
    solidAlphaGate: platform !== 'desktop' ? 0.72 : 0.999,
    maxStdDev: isAndroid ? 1.95 : platform === 'ios' ? Math.sqrt(5) : Math.sqrt(8),
    minAlpha: isAndroid ? 3.0 / 255.0 : platform === 'ios' ? 1.5 / 255.0 : 0.5 / 255.0,
    minSortIntervalMs: Number.isFinite(sortMsOverride) ? sortMsOverride : isAndroid ? 120 : 50,
    enableFrameCache: cacheOverride !== null ? cacheOverride : platform !== 'desktop',
    warmupOnLoad: platform !== 'desktop',
    maxSplats: Number.isFinite(maxSplatsOverride) ? Math.max(0, Math.floor(maxSplatsOverride)) : defaultMaxSplats,
    footprintAlpha: Number.isFinite(fpAlphaOverride) ? fpAlphaOverride : defaultFootprintAlpha,
    maxCanvasHeight: Number.isFinite(maxCanvasHOverride) ? Math.max(0, Math.floor(maxCanvasHOverride)) : defaultMaxCanvasH
  };
}

export class PhotoPlayerAdapter {
  constructor({ renderer, canvas, params = null }) {
    this.renderer = renderer;
    this.canvas = canvas || renderer.domElement;
    this.params = params;
    this.photoRenderer = new PhotoRenderer({
      renderer,
      canvas: this.canvas,
      autoResizeCanvas: false
    });

    this.meta = null;
    this._heroWidth = 0;
    this._heroHeight = 0;
    this._debugView = 'composite';
    this._meshStep = 2;
    this._cliffThreshold = 0.05;
    this._uploadCount = 0;
    this._lastUploadMs = 0;
    this._selectedTier = 'default';
    this._activeProfile = null;
    this._loadDiagnostics = null;

    this._eyeOffset = { x: 0.0, y: 0.0, z: 0.0 };
    this._mappedEye = { x: 0.0, y: 0.0, z: 0.0 };
    this._pauseAnchorEye = null;
    this._pauseParallaxRatio = 1.0;
    this._drawBufVec = new THREE.Vector2();
    this._prevClearColor = new THREE.Color();
    this._prevViewport = new THREE.Vector4();
    this._prevScissor = new THREE.Vector4();
  }

  setPauseAnchor(pauseEye, parallaxRatio = 1.0) {
    this._pauseAnchorEye = pauseEye
      ? { x: Number(pauseEye.x) || 0, y: Number(pauseEye.y) || 0, z: Number(pauseEye.z) || 0 }
      : null;
    this._pauseParallaxRatio = Number.isFinite(parallaxRatio) ? Number(parallaxRatio) : 1.0;
  }

  async loadSpec({ meta, plyUrl, selectedTier = 'default' }, { preserveCanvasSize = false } = {}) {
    const profile = buildMobileRendererProfile(meta, this.params);
    this._activeProfile = profile;
    this._selectedTier = selectedTier;
    this.photoRenderer.configurePerformanceProfile(profile);

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    await this.photoRenderer.load(meta, plyUrl);
    const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._lastUploadMs = Number((t1 - t0).toFixed(3));
    this._uploadCount += 1;

    this.meta = this.photoRenderer.meta;
    this._heroWidth = this.photoRenderer._heroWidth;
    this._heroHeight = this.photoRenderer._heroHeight;
    if (!preserveCanvasSize) {
      let outW = this._heroWidth;
      let outH = this._heroHeight;
      if (profile.maxCanvasHeight > 0 && outH > profile.maxCanvasHeight) {
        const s = profile.maxCanvasHeight / outH;
        outW = Math.max(16, Math.round((outW * s) / 2) * 2);
        outH = Math.max(16, Math.round((outH * s) / 2) * 2);
      }
      this.renderer.setSize(outW, outH, false);
    }
    this._pauseAnchorEye = null;
    this._pauseParallaxRatio = 1.0;
    this.setEyePose(this._eyeOffset, 'mono');

    this._loadDiagnostics = {
      selectedTier,
      fileUrl: plyUrl,
      fileSizeBytes: Number(this.meta?.media?.fileSizeBytes) || null,
      format: this.meta?.media?.format || 'ply_3dgs',
      profile,
      ...(this.photoRenderer._lastLoadTimings || {}),
      adapterLoadMs: this._lastUploadMs
    };
    return this;
  }

  getLoadDiagnostics() {
    return this._loadDiagnostics;
  }

  _assignEyeOffset(eyeOffsetMeters) {
    if (Array.isArray(eyeOffsetMeters)) {
      this._eyeOffset.x = Number(eyeOffsetMeters[0]) || 0.0;
      this._eyeOffset.y = Number(eyeOffsetMeters[1]) || 0.0;
      this._eyeOffset.z = Number(eyeOffsetMeters[2]) || 0.0;
    } else if (eyeOffsetMeters && typeof eyeOffsetMeters === 'object') {
      this._eyeOffset.x = Number(eyeOffsetMeters.x) || 0.0;
      this._eyeOffset.y = Number(eyeOffsetMeters.y) || 0.0;
      this._eyeOffset.z = Number(eyeOffsetMeters.z) || 0.0;
    } else {
      this._eyeOffset.x = 0.0;
      this._eyeOffset.y = 0.0;
      this._eyeOffset.z = 0.0;
    }

    if (this._pauseAnchorEye) {
      const a = this._pauseAnchorEye;
      const k = this._pauseParallaxRatio;
      this._mappedEye.x = a.x * k + (this._eyeOffset.x - a.x);
      this._mappedEye.y = a.y * k + (this._eyeOffset.y - a.y);
      this._mappedEye.z = a.z * k + (this._eyeOffset.z - a.z);
    } else {
      this._mappedEye.x = this._eyeOffset.x;
      this._mappedEye.y = this._eyeOffset.y;
      this._mappedEye.z = this._eyeOffset.z;
    }
  }

  setEyePose(eyeOffsetMeters, eye = 'mono', orientationQuat = null) {
    this._assignEyeOffset(eyeOffsetMeters);
    this.photoRenderer.setEyePose(this._mappedEye, eye, orientationQuat);
  }

  setDebugView(mode) {
    const m = String(mode || 'composite');
    this._debugView = m;
    this.photoRenderer.setFillMode(m === 'composite' ? 'extend' : 'dark');
  }

  setMeshStep(step) { this._meshStep = Math.max(1, Math.round(Number(step) || 2)); }
  setCliffThreshold(threshold) { this._cliffThreshold = Math.max(0.002, Number(threshold) || 0.05); }
  getLastUploadMs() { return this._lastUploadMs; }
  getUploadCount() { return this._uploadCount; }
  render() { this.photoRenderer.render(); }

  renderStereo(eyeOffsetMeters) {
    const prRenderer = this.photoRenderer;
    if (!prRenderer.meta || !prRenderer._spark || !prRenderer._splatMesh || !prRenderer._rtScene) return;
    if (eyeOffsetMeters !== undefined) this._assignEyeOffset(eyeOffsetMeters);

    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    const prevClearAlpha = r.getClearAlpha();
    const prevScissorTest = r.getScissorTest();
    const prevEyeMode = prRenderer._eyeMode;
    r.getClearColor(this._prevClearColor);
    r.getViewport(this._prevViewport);
    r.getScissor(this._prevScissor);
    r.autoClear = false;

    let outW = 1;
    let outH = 1;
    if (prevTarget) {
      outW = prevTarget.width;
      outH = prevTarget.height;
    } else {
      r.getDrawingBufferSize(this._drawBufVec);
      outW = this._drawBufVec.x;
      outH = this._drawBufVec.y;
    }

    const pr = r.getPixelRatio() || 1;
    r.setRenderTarget(prevTarget);
    r.setScissorTest(false);
    r.setViewport(0, 0, outW / pr, outH / pr);
    r.setClearColor(0x000000, 1.0);
    r.clear(true, true, false);

    const halfW = Math.max(1, Math.floor(outW * 0.5));
    const heroAspect = this._heroWidth / Math.max(1, this._heroHeight);

    for (let eyeIdx = 0; eyeIdx < 2; eyeIdx++) {
      const boxX = eyeIdx === 0 ? 0 : halfW;
      const boxW = eyeIdx === 0 ? halfW : Math.max(1, outW - halfW);
      let vpW = boxW;
      let vpH = Math.round(boxW / heroAspect);
      if (vpH > outH) {
        vpH = outH;
        vpW = Math.round(outH * heroAspect);
      }
      const vpX = boxX + Math.floor((boxW - vpW) * 0.5);
      const vpY = Math.floor((outH - vpH) * 0.5);

      prRenderer._eyeMode = eyeIdx === 0 ? 'left' : 'right';
      prRenderer._eyeOffset.x = this._mappedEye.x;
      prRenderer._eyeOffset.y = this._mappedEye.y;
      prRenderer._eyeOffset.z = this._mappedEye.z;
      prRenderer._updateCameraPoseMatrix();

      r.setScissorTest(false);
      r.setRenderTarget(prRenderer._rtScene);
      r.setClearColor(0x000000, 0.0);
      r.clear(true, false, false);
      r.render(prRenderer.scene, prRenderer.camera);

      r.setRenderTarget(prevTarget);
      r.setViewport(vpX / pr, vpY / pr, vpW / pr, vpH / pr);
      r.setScissor(vpX / pr, vpY / pr, vpW / pr, vpH / pr);
      r.setScissorTest(true);
      prRenderer._uOutputOffset.set(vpX, vpY);
      prRenderer._uOutputSize.set(vpW, vpH);
      r.render(prRenderer._compositeScene, prRenderer._orthoCam);
    }

    prRenderer._uOutputOffset.set(0, 0);
    r.setViewport(this._prevViewport);
    r.setScissor(this._prevScissor);
    r.setScissorTest(prevScissorTest);
    r.setClearColor(this._prevClearColor, prevClearAlpha);
    r.autoClear = prevAutoClear;

    prRenderer._eyeMode = prevEyeMode;
    prRenderer._updateCameraPoseMatrix();

    const qDot = Math.abs(prRenderer.camera.quaternion.dot(prRenderer._lastSortedQuat));
    if (1.0 - qDot > 1e-5 && !prRenderer._spark.sorting) {
      prRenderer._lastSortedQuat.copy(prRenderer.camera.quaternion);
      prRenderer._spark.update({ scene: prRenderer.scene, camera: prRenderer.camera }).catch(() => {});
    }
  }

  dispose() { this.photoRenderer.dispose(); }
}

export async function mountPhotoOnApp(app, photoUrl, options = {}) {
  const tMountStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
  app.setStatus('正在加载空间照片与 3DGS 点云…');
  app._suppressVideoErrorToast = true;
  app.video.pause();
  if (app.video.getAttribute('src')) {
    app.video.removeAttribute('src');
    app.video.load();
  }
  app.video.style.display = 'none';
  app._masterMeta = null;
  app._renditionSelection = null;
  app._videoDecodeFallback = null;

  const spec = await resolvePhotoAssetSpec(app, {
    photoParam: photoUrl || '',
    metaParam: options.metaUrl || '',
    plyParam: options.plyUrl || '',
    photoTier: options.photoTier || ''
  });
  if (!app._photoAdapter) {
    app._photoAdapter = new PhotoPlayerAdapter({
      renderer: app.renderer.renderer,
      canvas: app.canvas,
      params: app.params
    });
  }
  await app._photoAdapter.loadSpec(spec);
  app._mediaKind = 'photo';
  app._activeRenderer = app._photoAdapter;
  app._syncEyeToRenderer();
  app._loaded = true;
  if (app._debugPanel) app._debugPanel.syncFromApp();
  app.renderNow();
  const firstFrameMs = Number(
    ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - tMountStart).toFixed(2)
  );
  if (app._photoAdapter._loadDiagnostics) {
    app._photoAdapter._loadDiagnostics.firstFrameMs = firstFrameMs;
  }

  const srcLabel = app.headPose.getActiveSource();
  const splats =
    app._photoAdapter._loadDiagnostics?.numGaussians ?? app._photoAdapter.meta?.media?.numGaussians;
  const splatTag = Number.isFinite(splats) ? ` (${splats.toLocaleString()} splats)` : '';
  app.setStatus(
    `空间照片已就绪 ${app._photoAdapter._heroWidth}×${app._photoAdapter._heroHeight}${splatTag} | 位姿:${srcLabel}`
  );
  return app;
}
