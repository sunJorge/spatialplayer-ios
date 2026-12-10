import * as THREE from 'three';
import { PHOTO_QUAD_VERT } from './photoCompositeShader.js';

const CROSSFADE_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D uFrozenVideoTex;
uniform sampler2D uLivePhotoTex;
uniform vec2 uOutputSize;
uniform float uMixAlpha;
out vec4 fragColor;
void main() {
  vec2 uv = clamp(gl_FragCoord.xy / max(uOutputSize, vec2(1.0)), 0.0, 1.0);
  vec4 vCol = texture(uFrozenVideoTex, uv);
  vec4 pCol = texture(uLivePhotoTex, uv);
  float t = smoothstep(0.0, 1.0, clamp(uMixAlpha, 0.0, 1.0));
  fragColor = vec4(mix(vCol.rgb, pCol.rgb, t), 1.0);
}
`;

function estimateVideoMedianDepthM(masterMeta) {
  const perShot = masterMeta?.geometry?.depthEncoding?.perShot;
  if (Array.isArray(perShot) && perShot.length > 0) {
    const zNear = Number(perShot[0].zNear);
    const zFar = Number(perShot[0].zFar);
    if (Number.isFinite(zNear) && Number.isFinite(zFar) && zNear > 0 && zFar > zNear) {
      return Math.sqrt(zNear * zFar);
    }
  }
  return 8.0;
}

function estimatePhotoMedianDepthM(photoMeta) {
  const med = Number(photoMeta?.geometry?.scale?.depthPercentilesM?.median);
  return Number.isFinite(med) && med > 0.05 ? med : 2.0;
}

/**
 * WO-15 Bullet-Time Transition Helper (`public/spatial/v2/bulletTimeTransition.js`):
 *
 * Preloads a 3DGS spatial photo while spatial video plays, freezes the paused video frame
 * into an offscreen GPU texture, matches initial head-pose parallax at `t_pause` so there is
 * zero discontinuity, and executes a smooth WebGL crossfade (`default 220ms <= 300ms`).
 */
export class BulletTimeTransitionController {
  constructor(app) {
    this.app = app;
    this._preloadedSpecKey = '';
    this._preloadPromise = null;
    this._rtFrozen = null;
    this._rtLivePhoto = null;
    this._quadGeo = null;
    this._orthoCam = null;
    this._fadeMat = null;
    this._fadeScene = null;
    this._uOutSize = new THREE.Vector2(1, 1);
    this._drawVec = new THREE.Vector2();
    this._activeFade = null;
    this._lastTransitionReport = null;
  }

  _ensureFadePipeline() {
    if (this._fadeScene) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]), 3)
    );
    geo.setIndex([0, 1, 2, 2, 1, 3]);
    this._quadGeo = geo;
    this._orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._fadeMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PHOTO_QUAD_VERT,
      fragmentShader: CROSSFADE_FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      uniforms: {
        uFrozenVideoTex: { value: null },
        uLivePhotoTex: { value: null },
        uOutputSize: { value: this._uOutSize },
        uMixAlpha: { value: 0.0 }
      }
    });
    this._fadeScene = new THREE.Scene();
    const mesh = new THREE.Mesh(geo, this._fadeMat);
    mesh.frustumCulled = false;
    this._fadeScene.add(mesh);
  }

  _ensureTargets(w, h) {
    const mk = () =>
      new THREE.WebGLRenderTarget(w, h, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        depthBuffer: false,
        stencilBuffer: false,
        generateMipmaps: false
      });
    if (!this._rtFrozen || this._rtFrozen.width !== w || this._rtFrozen.height !== h) {
      if (this._rtFrozen) this._rtFrozen.dispose();
      this._rtFrozen = mk();
    }
    if (!this._rtLivePhoto || this._rtLivePhoto.width !== w || this._rtLivePhoto.height !== h) {
      if (this._rtLivePhoto) this._rtLivePhoto.dispose();
      this._rtLivePhoto = mk();
    }
  }

  async preloadPhoto(photoUrl, options = {}) {
    const app = this.app;
    const { PhotoPlayerAdapter, resolvePhotoAssetSpec } = await import('./photoPlayerAdapter.js');
    const key = `${photoUrl || ''}|${options.metaUrl || ''}|${options.plyUrl || ''}|${options.photoTier || ''}`;
    if (this._preloadedSpecKey === key && this._preloadPromise) {
      return this._preloadPromise;
    }
    const t0 = performance.now();
    this._preloadedSpecKey = key;
    this._preloadPromise = (async () => {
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
      await app._photoAdapter.loadSpec(spec, { preserveCanvasSize: true });
      const preloadMs = Number((performance.now() - t0).toFixed(2));
      return { key, preloadMs, spec, loadDiagnostics: app._photoAdapter.getLoadDiagnostics() };
    })();
    return this._preloadPromise;
  }

  async switchVideoToPhoto(photoUrl, options = {}) {
    const app = this.app;
    const crossfadeMs = Number.isFinite(options.crossfadeMs)
      ? Math.max(0, Number(options.crossfadeMs))
      : 220;
    const targetFrame = Number.isFinite(options.frame) ? Number(options.frame) : null;

    if (targetFrame !== null && app._mediaKind === 'video') {
      await app.seekToFrame(targetFrame);
    } else if (app.video) {
      app.video.pause();
    }

    const r = app.renderer.renderer;
    const heroW = app.renderer._heroWidth || app.canvas.width || 1024;
    const heroH = app.renderer._heroHeight || app.canvas.height || 576;
    this._ensureFadePipeline();
    this._ensureTargets(heroW, heroH);

    // Capture the exact paused video composite frame into `_rtFrozen` before switching
    const prevTarget = r.getRenderTarget();
    r.setRenderTarget(this._rtFrozen);
    if (app._displayMode === 'stereo') {
      app.renderer.renderStereo([app._eyePose.x, app._eyePose.y, app._eyePose.z]);
    } else {
      app.renderer.render();
    }
    r.setRenderTarget(prevTarget);

    const videoMeta = app._masterMeta;
    const pauseEye = { x: app._eyePose.x, y: app._eyePose.y, z: app._eyePose.z };

    const tSwitchStart = performance.now();
    const preloaded = await this.preloadPhoto(photoUrl, options);
    const switchReadyMs = Number((performance.now() - tSwitchStart).toFixed(2));

    // Match initial parallax at `t_pause` so off-center head positions do not jump on switch
    const photoMeta = app._photoAdapter.meta;
    const fxVideo = Number(videoMeta?.geometry?.intrinsics?.fx) || 731.2;
    const fxPhoto = Number(photoMeta?.geometry?.intrinsics?.fx) || 814.6;
    const zVideo = estimateVideoMedianDepthM(videoMeta);
    const zPhoto = estimatePhotoMedianDepthM(photoMeta);
    const parallaxMatchRatio = Math.min(1.0, Math.max(0.05, (fxVideo / zVideo) / (fxPhoto / zPhoto)));

    if (options.alignPauseParallax !== false) {
      app._photoAdapter.setPauseAnchor(pauseEye, parallaxMatchRatio);
    } else {
      app._photoAdapter.setPauseAnchor(null, 1.0);
    }

    app._suppressVideoErrorToast = true;
    if (app.video) app.video.style.display = 'none';
    const outW = app._photoAdapter._heroWidth || heroW;
    const outH = app._photoAdapter._heroHeight || heroH;
    r.setSize(outW, outH, false);
    this._ensureTargets(outW, outH);

    app._mediaKind = 'photo';
    app._activeRenderer = app._photoAdapter;
    app._syncEyeToRenderer();
    app._loaded = true;

    const fadeStartTs = performance.now();
    let fadeFrames = 0;
    let resolveFade;
    const fadeDonePromise = new Promise((res) => { resolveFade = res; });

    if (crossfadeMs <= 0) {
      app.renderNow();
      resolveFade({ crossfadeElapsedMs: 0, fadeFrames: 1 });
    } else {
      this._activeFade = {
        startTs: fadeStartTs,
        durationMs: crossfadeMs,
        onFrame: () => { fadeFrames += 1; },
        onDone: (elapsedMs) => resolveFade({ crossfadeElapsedMs: Number(elapsedMs.toFixed(2)), fadeFrames })
      };
      app.renderNow();
    }

    const fadeStats = await fadeDonePromise;
    const totalTransitionMs = Number((performance.now() - tSwitchStart).toFixed(2));
    const report = {
      targetFrame,
      heroWidth: outW,
      heroHeight: outH,
      preloadMs: preloaded.preloadMs,
      switchReadyMs,
      crossfadeRequestedMs: crossfadeMs,
      crossfadeElapsedMs: fadeStats.crossfadeElapsedMs,
      totalTransitionMs,
      fadeFrames: fadeStats.fadeFrames,
      pauseEye,
      parallaxMatchRatio: Number(parallaxMatchRatio.toFixed(4)),
      loadDiagnostics: app._photoAdapter.getLoadDiagnostics()
    };
    this._lastTransitionReport = report;
    app.setStatus(
      `子弹时间已切入空间照片 ${outW}×${outH} (切换准备 ${switchReadyMs}ms, 交叉淡入 ${fadeStats.crossfadeElapsedMs}ms)`
    );
    return report;
  }

  hasActiveFade() {
    return Boolean(this._activeFade);
  }

  renderCrossfadeFrame(nowTs = performance.now()) {
    const fade = this._activeFade;
    if (!fade) return false;
    const app = this.app;
    const r = app.renderer.renderer;
    const elapsed = Math.max(0, nowTs - fade.startTs);
    const alpha = Math.min(1.0, elapsed / Math.max(1.0, fade.durationMs));

    const prevTarget = r.getRenderTarget();
    r.setRenderTarget(this._rtLivePhoto);
    if (app._displayMode === 'stereo') {
      app._photoAdapter.renderStereo([app._eyePose.x, app._eyePose.y, app._eyePose.z]);
    } else {
      app._photoAdapter.render();
    }
    r.setRenderTarget(prevTarget);

    if (prevTarget) {
      this._uOutSize.set(prevTarget.width, prevTarget.height);
    } else {
      r.getDrawingBufferSize(this._drawVec);
      this._uOutSize.copy(this._drawVec);
    }
    this._fadeMat.uniforms.uFrozenVideoTex.value = this._rtFrozen.texture;
    this._fadeMat.uniforms.uLivePhotoTex.value = this._rtLivePhoto.texture;
    this._fadeMat.uniforms.uMixAlpha.value = alpha;
    r.render(this._fadeScene, this._orthoCam);
    fade.onFrame();

    if (alpha >= 1.0) {
      this._activeFade = null;
      fade.onDone(elapsed);
    }
    return true;
  }

  getLastTransitionReport() {
    return this._lastTransitionReport;
  }

  dispose() {
    this._activeFade = null;
    if (this._rtFrozen) { this._rtFrozen.dispose(); this._rtFrozen = null; }
    if (this._rtLivePhoto) { this._rtLivePhoto.dispose(); this._rtLivePhoto = null; }
    if (this._quadGeo) { this._quadGeo.dispose(); this._quadGeo = null; }
    if (this._fadeMat) { this._fadeMat.dispose(); this._fadeMat = null; }
  }
}
