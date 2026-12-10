import { LayerMeshRenderer } from './layerMeshRenderer.js';
import { HeadPoseController } from './headpose.js';
import { EYE_LIMIT_M, bindPlayerInputs } from './playerInputs.js';
import { loadVideoElementSrc, loadSpatialVideoWithPolicy } from './renditionSelector.js';
import {
  createSettingsSheet, getConfiguredServerUrl, setConfiguredServerUrl,
  resolveSpatialServerUrl, resolveActiveApiBaseUrl
} from './settingsSheet.js';
import { resolveEffectiveSearchString, initUpdaterAtBoot } from './appUpdater.js';

const FRAME_RING_SIZE = 256;
const LIVE_EYE_SYNC_EPS_M = 5e-5;

function clamp(v, minV, maxV) { return v < minV ? minV : v > maxV ? maxV : v; }

function parseEyeParam(raw) {
  if (!raw) return null;
  const parts = String(raw).split(',').map((s) => Number(s.trim()));
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return null;
  return { x: parts[0] || 0, y: parts[1] || 0, z: parts[2] || 0 };
}

function summarizeFrameRing(ring, count) {
  const n = Math.min(ring.length, count);
  if (n <= 0) return { sampleCount: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, minMs: 0, maxMs: 0, effectiveFps: 0 };
  const arr = Array.from(ring.subarray(0, n)).sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += arr[i];
  const mean = sum / n;
  return {
    sampleCount: n,
    meanMs: Number(mean.toFixed(3)),
    p50Ms: Number(arr[Math.min(n - 1, Math.max(0, Math.ceil(0.5 * n) - 1))].toFixed(3)),
    p95Ms: Number(arr[Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1))].toFixed(3)),
    minMs: Number(arr[0].toFixed(3)),
    maxMs: Number(arr[n - 1].toFixed(3)),
    effectiveFps: Number((1000 / Math.max(0.001, mean)).toFixed(2))
  };
}

export class SpatialV2PlayerApp {
  constructor({ canvas, video, statusEl, btnMono, btnStereo, btnSettings, params, updater, renderer, headPoseOptions }) {
    this.canvas = canvas; this.video = video; this.statusEl = statusEl;
    this.btnMono = btnMono; this.btnStereo = btnStereo; this.btnSettings = btnSettings;
    this.params = params; this.updater = updater || null;

    const ua = globalThis?.navigator?.userAgent || '';
    const isMobileUa = /Android|iPhone|iPad|iPod/i.test(ua);
    this._isAndroidUa = /Android/i.test(ua);
    if (this._isAndroidUa && video?.style) video.style.display = 'none';

    const initialStep = Number(params.get('meshStep')) || (isMobileUa ? 4 : 2);
    this.renderer = renderer || new LayerMeshRenderer({ canvas, meshStep: initialStep, cliffThreshold: 0.05, autoResizeCanvas: true });
    this._activeRenderer = this.renderer;
    this._photoAdapter = null; this._mediaKind = 'video';

    this._displayMode = params.get('mode') === 'stereo' ? 'stereo' : 'mono';
    this._poseModeOverride = params.get('poseMode') || 'auto';
    this._modeSwitchPromise = null;
    this._eyePose = { x: 0, y: 0, z: 0 };
    this._lastSyncedEye = { x: 0, y: 0, z: 0 };
    this._eyeArr = [0, 0, 0];
    this._errors = [];
    this._suppressVideoErrorToast = false;
    this._masterMeta = null; this._renditionSelection = null; this._videoDecodeFallback = null;
    this._onFrameDtSample = null; this._debugPanel = null; this._telemetry = null;
    this._settingsSheet = null; this._probePromise = null;

    const serverOverride = params.get('server');
    this._serverUrl = serverOverride ? setConfiguredServerUrl(serverOverride) : getConfiguredServerUrl();
    this.headPose = new HeadPoseController({ serverUrlResolver: () => this._serverUrl, ...(headPoseOptions || {}) });
    this._manualEyeLocked = false;

    this._fps = 0; this._fpsFrames = 0;
    this._fpsLastTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._prevTickTs = -1;
    this._frameDtRing = new Float32Array(FRAME_RING_SIZE);
    this._frameDtWriteIdx = 0; this._frameDtCount = 0;
    this._lastGuiSyncTs = 0; this._rafId = 0; this._loaded = false;

    const initialEye = parseEyeParam(params.get('eye'));
    if (initialEye) {
      this._manualEyeLocked = true;
      this._eyePose.x = initialEye.x; this._eyePose.y = initialEye.y; this._eyePose.z = initialEye.z;
      this._syncEyeToRenderer();
    }

    this._bindGlobalErrors();
    this._bindInputs();
    this._syncModeButtons();
  }

  resolveServerUrl(pathOrUrl) { return resolveSpatialServerUrl(pathOrUrl, { serverUrl: this._serverUrl }); }
  async resolveActiveApiBaseUrl(probePath) {
    const active = await resolveActiveApiBaseUrl(this._serverUrl, probePath ? { probePath } : {});
    if (active && active !== this._serverUrl) this._serverUrl = active;
    return active;
  }
  onServerUrlUpdated(newServerUrl) {
    this._serverUrl = newServerUrl;
    if (this.updater?.hasNativePlugin) this.updater.startBackgroundCheck({ serverUrl: newServerUrl });
  }
  getVideoDecodeFallback() { return this._videoDecodeFallback; }
  getRenditionSelection() { return this._renditionSelection; }
  getMasterMeta() { return this._masterMeta; }
  getAppUpdateSummary() { return this.updater ? this.updater.getSummary() : null; }
  getAppUpdateSummaryAsync() { return this.updater ? this.updater.getSummaryAsync() : Promise.resolve(null); }
  waitForAppUpdateCheck() { return this.updater ? this.updater.waitForCheck() : Promise.resolve(null); }
  onRenderFrameDt(callback) { this._onFrameDtSample = typeof callback === 'function' ? callback : null; }

  getPoseModeOverride() { return this._poseModeOverride; }
  getEffectivePoseMode() {
    return this._poseModeOverride === 'auto' ? (this._displayMode === 'stereo' ? 'world' : 'face') : this._poseModeOverride;
  }

  async _applyActivePoseMode() {
    if (this._manualEyeLocked) return this.getHeadPoseSummary();
    const eff = this.getEffectivePoseMode();
    const recordFlag = this.params.get('record') === '1';
    if (eff === 'off') { await this.headPose.stop(); return this.getHeadPoseSummary(); }
    if (eff === 'replay') {
      const replayUrl = this.params.get('replayUrl');
      return replayUrl ? this.startPoseReplay({ url: replayUrl, record: recordFlag }) : this.getHeadPoseSummary();
    }
    const opts = { mode: eff };
    if (recordFlag) opts.record = true;
    if (this._poseModeOverride === 'face') opts.allowDesktopWebcam = true;
    return this.headPose.start(opts);
  }

  async setPoseModeOverride(mode) {
    const valid = ['auto', 'face', 'world', 'off', 'replay'];
    this._poseModeOverride = valid.includes(mode) ? mode : 'auto';
    if (this._poseModeOverride !== 'off') this._manualEyeLocked = false;
    return this._applyActivePoseMode();
  }

  getHeadPoseSummary() {
    const s = this.headPose.getStatusSummary();
    if (s.source === 'mouse') s.eyePose = this.getEyePose();
    s.manualEyeLocked = Boolean(this._manualEyeLocked);
    s.poseModeOverride = this._poseModeOverride;
    return s;
  }

  syncHeadPoseNow() {
    if (this._manualEyeLocked) return this.getEyePose();
    const poseOut = this.headPose.update();
    if (poseOut) {
      this._eyePose.x = poseOut.x; this._eyePose.y = poseOut.y; this._eyePose.z = poseOut.z;
      this._syncEyeToRenderer();
    }
    return this.getEyePose();
  }

  recenterHeadPose() {
    this._manualEyeLocked = false;
    this.headPose.recenter();
    this.setEyePose({ x: 0, y: 0, z: 0 }, false, false, true);
  }

  async startPoseReplay(opts = {}) {
    this._manualEyeLocked = false;
    const url = opts.url ? this.resolveServerUrl(opts.url) : undefined;
    let poses = opts.poses;
    if (!poses && url && globalThis?.Capacitor?.getPlatform?.() === 'ios' && typeof fetch === 'function') {
      const data = await (await fetch(url)).json();
      poses = Array.isArray(data) ? data : data?.poses;
    }
    return this.headPose.start({ mode: 'replay', poses, url, holdFinal: opts.holdFinal, loop: opts.loop, record: opts.record });
  }

  async stopPoseReplay() { await this.headPose.stop(); return this.getHeadPoseSummary(); }
  async exportPoseRecording(opts = {}) { return this.headPose.exportRecording(opts); }

  _bindGlobalErrors() {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('error', (ev) => this.recordError(ev.message || 'window_error'));
      window.addEventListener('unhandledrejection', (ev) => {
        this.recordError(ev.reason?.message || String(ev.reason || 'unhandled_rejection'));
      });
    }
    if (typeof this.video?.addEventListener === 'function') {
      this.video.addEventListener('error', () => {
        if (this._suppressVideoErrorToast) return;
        this.recordError(`video_error(${this.video.error?.code || 'unknown'}): ${this.video.error?.message || ''}`);
      });
    }
  }

  recordError(msg) {
    const text = String(msg || '').slice(0, 300);
    this._errors.push(text);
    if (this._errors.length > 30) this._errors.shift();
    if (this.statusEl) {
      this.statusEl.textContent = `错误: ${text}`;
      this.statusEl.classList.add('error');
    }
  }

  setStatus(text, isError = false) {
    if (!this.statusEl) return;
    this.statusEl.textContent = text;
    this.statusEl.classList.toggle('error', Boolean(isError));
  }

  getCapturedErrors() { return [...this._errors]; }

  getDeviceInfo() {
    if (!this._glStrings) {
      const gl = this.renderer.renderer.getContext();
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      this._glStrings = {
        vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
        renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
      };
    }
    return {
      userAgent: navigator.userAgent,
      platform: navigator.platform || '',
      screen: `${window.screen?.width || 0}x${window.screen?.height || 0}`,
      dpr: window.devicePixelRatio || 1,
      poseSource: this.headPose.getActiveSource(),
      webglVendor: this._glStrings.vendor,
      webglRenderer: this._glStrings.renderer,
      appUpdate: this.getAppUpdateSummary()
    };
  }

  getEyePose() { return { x: this._eyePose.x, y: this._eyePose.y, z: this._eyePose.z }; }
  getMediaKind() { return this._mediaKind; }

  _syncEyeToRenderer() {
    this._eyeArr[0] = this._eyePose.x; this._eyeArr[1] = this._eyePose.y; this._eyeArr[2] = this._eyePose.z;
    this._lastSyncedEye.x = this._eyePose.x; this._lastSyncedEye.y = this._eyePose.y; this._lastSyncedEye.z = this._eyePose.z;
    this._activeRenderer.setEyePose(this._eyeArr, 'mono');
  }

  setEyePose(pose, fromGui = false, clampInteractive = false, fromHeadPose = false) {
    if (!fromHeadPose) this._manualEyeLocked = true;
    let nx = Number(pose?.x ?? this._eyePose.x) || 0;
    let ny = Number(pose?.y ?? this._eyePose.y) || 0;
    let nz = Number(pose?.z ?? this._eyePose.z) || 0;
    if (clampInteractive) {
      nx = clamp(nx, -EYE_LIMIT_M, EYE_LIMIT_M);
      ny = clamp(ny, -EYE_LIMIT_M, EYE_LIMIT_M);
      nz = clamp(nz, -EYE_LIMIT_M, EYE_LIMIT_M);
    }
    this._eyePose.x = nx; this._eyePose.y = ny; this._eyePose.z = nz;
    this._syncEyeToRenderer();
    if (!fromGui && !fromHeadPose && this._debugPanel) this._debugPanel.syncFromApp();
  }

  getDisplayMode() { return this._displayMode; }

  setDisplayMode(mode, fromGui = false) {
    const next = mode === 'stereo' ? 'stereo' : 'mono';
    const changed = next !== this._displayMode;
    this._displayMode = next;
    this._syncModeButtons();
    if (!fromGui && this._debugPanel) this._debugPanel.syncFromApp();
    if (changed && this._poseModeOverride === 'auto' && !this._manualEyeLocked && this.headPose._started) {
      this._modeSwitchPromise = this._applyActivePoseMode().catch((err) => this.recordError(err?.message || err));
    }
  }

  _syncModeButtons() {
    if (this.btnMono) this.btnMono.classList.toggle('active', this._displayMode === 'mono');
    if (this.btnStereo) this.btnStereo.classList.toggle('active', this._displayMode === 'stereo');
  }

  getDebugView() { return this._activeRenderer._debugView; }
  setDebugView(viewMode) { this._activeRenderer.setDebugView(viewMode); }
  getMeshStep() { return this._activeRenderer._meshStep; }
  setMeshStep(step) { this._activeRenderer.setMeshStep(step); }
  getCliffThreshold() { return this._activeRenderer._cliffThreshold; }
  setCliffThreshold(threshold) { this._activeRenderer.setCliffThreshold(threshold); }
  getUploadCount() { return this._activeRenderer.getUploadCount(); }

  getDroppedFrames() {
    if (this._mediaKind === 'photo' || typeof this.video?.getVideoPlaybackQuality !== 'function') return 0;
    return Number(this.video.getVideoPlaybackQuality().droppedVideoFrames || 0);
  }

  getPerfSnapshot() {
    const q = this._mediaKind !== 'photo' && typeof this.video?.getVideoPlaybackQuality === 'function'
      ? this.video.getVideoPlaybackQuality() : null;
    return {
      fps: this._fps,
      frameTimeMs: summarizeFrameRing(this._frameDtRing, this._frameDtCount),
      lastUploadMs: this._activeRenderer.getLastUploadMs(),
      droppedFrames: q ? Number(q.droppedVideoFrames || 0) : 0,
      totalFrames: q ? Number(q.totalVideoFrames || 0) : 0,
      videoTime: this._mediaKind === 'photo' ? 0 : Number(this.video?.currentTime || 0),
      uploadCount: this._activeRenderer.getUploadCount()
    };
  }

  _bindInputs() { bindPlayerInputs(this); }
  _tryLoadVideoSrc(srcUrl, suppressToast) {
    return loadVideoElementSrc(this.video, srcUrl, (active) => {
      this._suppressVideoErrorToast = active ? Boolean(suppressToast) : false;
    });
  }
  async loadPhoto(photoUrl, options = {}) {
    const { mountPhotoOnApp } = await import('./photoPlayerAdapter.js');
    return mountPhotoOnApp(this, photoUrl, options);
  }
  async _ensureBulletTime() {
    if (!this._bulletTime) {
      const { BulletTimeTransitionController } = await import('./bulletTimeTransition.js');
      this._bulletTime = new BulletTimeTransitionController(this);
    }
    return this._bulletTime;
  }
  async preloadBulletTimePhoto(photoUrl, opts = {}) { return (await this._ensureBulletTime()).preloadPhoto(photoUrl, opts); }
  async switchToBulletTimePhoto(photoUrl, opts = {}) { return (await this._ensureBulletTime()).switchVideoToPhoto(photoUrl, opts); }
  getPhotoLoadDiagnostics() { return this._photoAdapter ? this._photoAdapter.getLoadDiagnostics() : null; }

  async loadAsset(metaUrl, videoUrl, options = {}) {
    if (metaUrl && !videoUrl) return this.loadPhoto(null, { metaUrl, plyUrl: options.plyUrl });
    if (!metaUrl || !videoUrl) throw new Error('Missing ?meta=<url>&video=<url> parameters');
    if (this.video?.style) this.video.style.display = this._isAndroidUa ? 'none' : '';
    this._mediaKind = 'video';
    this._activeRenderer = this.renderer;
    const resolvedMetaUrl = this.resolveServerUrl(metaUrl);
    const resolvedVideoUrl = this.resolveServerUrl(videoUrl);
    this.setStatus('正在加载空间元数据与图集视频…');

    let loaded;
    try {
      loaded = await loadSpatialVideoWithPolicy({
        resolvedMetaUrl, resolvedVideoUrl, options, params: this.params,
        tryLoadVideoSrc: (url, suppressToast) => this._tryLoadVideoSrc(url, suppressToast)
      });
    } catch (err) {
      if (err.renditionSelection) this._renditionSelection = err.renditionSelection;
      if (err.videoDecodeFallback) this._videoDecodeFallback = err.videoDecodeFallback;
      this.recordError(err.message);
      throw err;
    }

    this._masterMeta = loaded.masterMeta;
    this._renditionSelection = loaded.renditionSelection;
    this._videoDecodeFallback = loaded.videoDecodeFallback;

    await this.renderer.load(loaded.effectiveMeta, this.video);
    this._syncEyeToRenderer();
    this._loaded = true;
    if (this._debugPanel) this._debugPanel.syncFromApp();

    if (Number.isFinite(options.frame)) await this.seekToFrame(Number(options.frame));
    else if (!options.paused) { try { await this.video.play(); } catch (_) {} }

    this.renderNow();
    const srcLabel = this.headPose.getActiveSource();
    const tierTag = (this._renditionSelection?.selectedTier || '4k').toUpperCase();
    this.setStatus(`已就绪 ${this.renderer._heroWidth}×${this.renderer._heroHeight} (${tierTag}) | 位姿:${srcLabel}`);
    return this;
  }

  async seekToFrame(frameIdx) {
    if (this._mediaKind === 'photo') { this.renderNow(); return; }
    this.video.pause();
    await this.renderer.setFrame(frameIdx);
    this.renderNow();
  }

  renderNow() {
    if (!this._loaded || this._bulletTime?.renderCrossfadeFrame()) return;
    if (this._displayMode === 'stereo') {
      this._eyeArr[0] = this._eyePose.x; this._eyeArr[1] = this._eyePose.y; this._eyeArr[2] = this._eyePose.z;
      this._activeRenderer.renderStereo(this._eyeArr);
    } else this._activeRenderer.render();
  }

  capturePngBlob() {
    this.renderNow();
    return new Promise((resolve, reject) => {
      this.canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('canvas.toBlob returned null'))), 'image/png');
    });
  }

  startRenderLoop() {
    const tick = (now) => {
      this._rafId = requestAnimationFrame(tick);
      if (this._prevTickTs >= 0) {
        const dt = now - this._prevTickTs;
        if (dt > 0 && dt < 2000) {
          this._frameDtRing[this._frameDtWriteIdx] = dt;
          this._frameDtWriteIdx = (this._frameDtWriteIdx + 1) & (FRAME_RING_SIZE - 1);
          if (this._frameDtCount < FRAME_RING_SIZE) this._frameDtCount += 1;
          if (this._onFrameDtSample) this._onFrameDtSample(dt);
        }
      }
      this._prevTickTs = now;
      this._fpsFrames += 1;
      const elapsed = now - this._fpsLastTs;
      if (elapsed >= 500) { this._fps = (this._fpsFrames * 1000) / elapsed; this._fpsFrames = 0; this._fpsLastTs = now; }

      if (!this._manualEyeLocked) {
        const poseOut = this.headPose.update(now);
        if (poseOut) {
          this._eyePose.x = poseOut.x; this._eyePose.y = poseOut.y; this._eyePose.z = poseOut.z;
          const forceSync = this.headPose._mode === 'replay' ||
            (this._mediaKind === 'video' && Boolean(this.renderer._sourceCtrl?._videoPendingUpload));
          const moved =
            Math.abs(poseOut.x - this._lastSyncedEye.x) >= LIVE_EYE_SYNC_EPS_M ||
            Math.abs(poseOut.y - this._lastSyncedEye.y) >= LIVE_EYE_SYNC_EPS_M ||
            Math.abs(poseOut.z - this._lastSyncedEye.z) >= LIVE_EYE_SYNC_EPS_M;
          if (forceSync || moved) this._syncEyeToRenderer();
        }
      }

      if (this._loaded && !this._bulletTime?.renderCrossfadeFrame(now)) {
        if (this._displayMode === 'stereo') {
          this._eyeArr[0] = this._eyePose.x; this._eyeArr[1] = this._eyePose.y; this._eyeArr[2] = this._eyePose.z;
          this._activeRenderer.renderStereo(this._eyeArr);
        } else this._activeRenderer.render();
      }
      if (!this._manualEyeLocked) {
        this.headPose.markPoseRendered(typeof performance !== 'undefined' ? performance.now() : now);
      }

      if (this._debugPanel && now - this._lastGuiSyncTs >= 250) {
        this._lastGuiSyncTs = now;
        this._debugPanel.updateMetrics(this._fps, this._activeRenderer.getLastUploadMs(), this.getDroppedFrames());
      }
    };
    this._rafId = requestAnimationFrame(tick);
  }

  async startTrackingAndUi() {
    if (!this._settingsSheet) this._settingsSheet = createSettingsSheet(this);
    await this._applyActivePoseMode();
    if (this.params.get('debug') === '1' && !this._debugPanel) {
      const { createDebugPanel } = await import('./debugPanel.js');
      this._debugPanel = createDebugPanel(this);
    }
    if (this.params.get('telemetry') === '1' && !this._telemetry) {
      const { startTelemetryClient } = await import('./telemetryClient.js');
      const intervalMs = Number(this.params.get('telemetryMs')) || 2000;
      this._telemetry = startTelemetryClient(this, { clientId: this.params.get('clientId') || undefined, intervalMs });
    }
  }

  async startPostLoadFeatures() {
    if (this.params.get('probe') === '1' && this._loaded && this._mediaKind === 'video' && !this._probePromise) {
      const { runWebKernelProbe } = await import('./perfProbe.js');
      const probeMs = Number(this.params.get('probeMs')) || 10000;
      this.setStatus(`正在执行 S0-6 Web 内核性能探针 (${Math.round(probeMs / 1000)}s)…`);
      this._probePromise = runWebKernelProbe(this, {
        clientId: this.params.get('clientId') || 'probe_client',
        durationMs: probeMs
      }).then((rep) => {
        this.setStatus(`探针完成: upload mean=${rep.webglVideoUploadMs.meanMs}ms p95=${rep.webglVideoUploadMs.p95Ms}ms | drop=${rep.rvfcAndPlayback10s.droppedFrameRatio}`);
        return rep;
      });
    }
    const sc = this.params.get('selfcheck');
    if (sc === '1' || sc === 'real' || sc === 'synth') {
      try {
        const mod = await import('./live6DofSelfCheck.js');
        const fn = mod.openLive6DofSelfCheck || mod.default;
        const autoStart = this.params.has('autostart') ? this.params.get('autostart') !== '0' : true;
        if (typeof fn === 'function') await fn(this, { scene: sc === 'synth' ? 'synth' : 'real', autoStart });
      } catch (err) {
        this.recordError(err?.message || String(err));
      }
    }
  }

  async startOptionalFeatures() { await this.startTrackingAndUi(); await this.startPostLoadFeatures(); }

  dispose() {
    if (this._rafId) { cancelAnimationFrame(this._rafId); this._rafId = 0; }
    if (this._telemetry?.stop) this._telemetry.stop();
    if (this.headPose) this.headPose.stop().catch(() => {});
    if (this.video) { try { this.video.pause(); this.video.removeAttribute('src'); this.video.load(); } catch (_) {} }
    if (this._bulletTime?.dispose) this._bulletTime.dispose();
    if (this._photoAdapter?.dispose) this._photoAdapter.dispose();
    if (this.renderer?.dispose) this.renderer.dispose();
  }
}

export async function boot() {
  const params = new URLSearchParams(resolveEffectiveSearchString(window));
  const canvas = document.getElementById('spatial-v2-canvas');
  const video = document.getElementById('spatial-v2-video');
  const statusEl = document.getElementById('spatial-v2-status');
  const badgeEl = document.getElementById('spatial-v2-version-badge');
  const btnMono = document.getElementById('btn-mode-mono');
  const btnStereo = document.getElementById('btn-mode-stereo');
  const btnSettings = document.getElementById('btn-open-settings');

  if (params.get('hud') === '0') {
    if (statusEl) statusEl.style.display = 'none';
    if (badgeEl) badgeEl.style.display = 'none';
    const bar = document.getElementById('spatial-v2-mode-bar');
    if (bar) bar.style.display = 'none';
  }

  const updater = await initUpdaterAtBoot({ params });
  if (updater.reloadingToPendingNext) return null;

  const app = new SpatialV2PlayerApp({
    canvas, video, statusEl, btnMono, btnStereo, btnSettings, params, updater,
    renderer: globalThis.__SPATIAL_V2_TEST_RENDERER,
    headPoseOptions: globalThis.__SPATIAL_V2_TEST_HEADPOSE_OPTIONS
  });
  window.__spatialV2App = app;
  window.addEventListener('pagehide', () => app.dispose(), { once: true });
  app.startRenderLoop();
  await updater.notifyReady();
  updater.startBackgroundCheck({ serverUrl: app._serverUrl });
  await app.startTrackingAndUi();

  const photoUrl = params.get('photo'), plyUrl = params.get('ply');
  const metaUrl = params.get('meta'), videoUrl = params.get('video');
  const frameParam = params.has('frame') ? Number(params.get('frame')) : NaN;
  const pausedParam = params.get('paused') === '1';

  try {
    if (photoUrl) await app.loadPhoto(photoUrl, { plyUrl });
    else if (metaUrl && videoUrl) await app.loadAsset(metaUrl, videoUrl, { paused: pausedParam, frame: Number.isFinite(frameParam) ? frameParam : undefined });
    else if (metaUrl && !videoUrl) await app.loadPhoto(null, { metaUrl, plyUrl });
    else app.setStatus(`请通过“设置”配置服务器地址并加载素材，或传入 ?photo= 或 ?meta=&video= | 位姿:${app.headPose.getActiveSource()}`);
  } catch (err) {
    app.recordError(err?.message || String(err));
  }

  await app.startPostLoadFeatures();
  return app;
}

if (!globalThis.__SPATIAL_V2_SKIP_AUTO_BOOT && typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.__spatialV2Ready = boot().catch((err) => {
    if (window.__spatialV2App) window.__spatialV2App.recordError(err.message || String(err));
    throw err;
  });
}
