/**
 * MediaPipe Tasks Vision Front-Camera Face 6DoF Tracker (`public/spatial/v2/mediaPipeFacePose.js`).
 *
 * Provides WebView / browser front-camera 6DoF fallback (`source: 'mediapipe'`) for devices
 * without native TrueDepth / ARCore Augmented Faces (e.g. Android OnePlus 5).
 */

import {
  estimateStereoEyesFromLandmarks2D,
  DEFAULT_ANDROID_PORTRAIT_OFFSET_M,
  DEFAULT_IPHONE_PORTRAIT_OFFSET_M
} from './facePoseMath.js';
import { getConfiguredServerUrl, isNativeCapacitorShell, normalizeServerUrl } from './settingsSheet.js';

export async function probeMediaPipeServerBase(preferredServerUrl, fetchFn = globalThis?.fetch) {
  const nativeShell = isNativeCapacitorShell();
  const locOrigin = globalThis?.location?.origin || '';
  let base1 = '';
  if (!nativeShell && /^https?:\/\//i.test(locOrigin) && !preferredServerUrl) {
    base1 = locOrigin.replace(/\/+$/, '');
  } else {
    base1 = normalizeServerUrl(preferredServerUrl || getConfiguredServerUrl());
  }
  if (typeof fetchFn !== 'function' || !base1.includes(':8443')) return base1;

  const modelPath = '/api/spatial/v2/mediapipe/face_landmarker.task';
  try {
    const r1 = await fetchFn(`${base1}${modelPath}`, { method: 'HEAD' });
    if (r1 && r1.status !== 404 && r1.status < 500) return base1;
  } catch (_) {}

  const base2 = base1.replace(':8443', ':9443');
  try {
    const r2 = await fetchFn(`${base2}${modelPath}`, { method: 'HEAD' });
    if (r2 && r2.status !== 404 && r2.status < 500) return base2;
  } catch (_) {}
  return base1;
}

export class MediaPipeFacePoseTracker {
  constructor(options = {}) {
    this._nowFn = typeof options.now === 'function'
      ? options.now
      : () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    this._onPose = typeof options.onPose === 'function' ? options.onPose : null;
    this._serverUrl = options.serverUrl || '';
    this._visionModule = options.visionModule || null;
    this._mediaDevices = options.mediaDevices !== undefined
      ? options.mediaDevices
      : globalThis?.navigator?.mediaDevices || null;
    this._doc = options.document !== undefined ? options.document : globalThis?.document || null;
    this._fetchFn = options.fetch || globalThis?.fetch;
    this._hFovDeg = Number(options.hFovDeg) || 62;
    this._ipdMeters = Number(options.ipdMeters) || 0.063;
    const ua = String(options.userAgent ?? globalThis?.navigator?.userAgent ?? '');
    this._portraitOffset = options.portraitOffset || (
      /iPhone|iPad|iPod/i.test(ua) ? DEFAULT_IPHONE_PORTRAIT_OFFSET_M : DEFAULT_ANDROID_PORTRAIT_OFFSET_M
    );

    this._stopped = false;
    this._stream = null;
    this._videoEl = null;
    this._landmarker = null;
    this._rafId = 0;
    this._rvfcId = 0;
    this._lastVideoTime = -1;
    this._lastDetectTsMs = -1;
    this._rateWinStartMs = -1;
    this._rateWinCount = 0;
    this._poseHz = 0;
  }

  async start() {
    this._stopped = false;
    if (!this._mediaDevices || typeof this._mediaDevices.getUserMedia !== 'function') {
      throw new Error('MediaPipe getUserMedia is unavailable');
    }

    const stream = await this._mediaDevices.getUserMedia({
      video: {
        facingMode: 'user',
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: 30 }
      },
      audio: false
    });
    if (this._stopped) {
      stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
      return;
    }
    this._stream = stream;

    const videoEl = this._doc ? this._doc.createElement('video') : null;
    if (!videoEl) {
      await this.stop();
      throw new Error('Document unavailable for MediaPipe video element');
    }
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.setAttribute?.('playsinline', '');
    videoEl.setAttribute?.('webkit-playsinline', '');
    videoEl.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.001;pointer-events:none;z-index:-1;';
    videoEl.srcObject = stream;
    this._doc.body?.appendChild?.(videoEl);
    this._videoEl = videoEl;

    try { await videoEl.play(); } catch (_) {}
    if (this._stopped) { await this.stop(); return; }

    const rawActiveBase = await probeMediaPipeServerBase(this._serverUrl, this._fetchFn);
    let cleanOrigin = rawActiveBase;
    let tok = '';
    try {
      const parsed = new URL(rawActiveBase);
      cleanOrigin = parsed.origin.replace(/\/+$/, '');
      tok = String(parsed.searchParams.get('k') || '').trim();
    } catch (_) {
      cleanOrigin = String(rawActiveBase || '').split(/[?#]/)[0].replace(/\/+$/, '');
    }
    const wasmUrl = `${cleanOrigin}/api/spatial/v2/mediapipe/wasm`;
    const modelAssetPath = tok
      ? `${cleanOrigin}/api/spatial/v2/mediapipe/face_landmarker.task?k=${encodeURIComponent(tok)}`
      : `${cleanOrigin}/api/spatial/v2/mediapipe/face_landmarker.task`;

    const visionPkg = this._visionModule || (await import('@mediapipe/tasks-vision'));
    const { FilesetResolver, FaceLandmarker } = visionPkg;
    const vision = await FilesetResolver.forVisionTasks(wasmUrl);
    if (this._stopped) { await this.stop(); return; }

    let landmarker;
    try {
      landmarker = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: { modelAssetPath, delegate: 'GPU' },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: false,
        outputFacialTransformationMatrixes: false
      });
    } catch (_) {
      landmarker = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: { modelAssetPath, delegate: 'CPU' },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: false,
        outputFacialTransformationMatrixes: false
      });
    }

    if (this._stopped) {
      try { landmarker.close?.(); } catch (_) {}
      await this.stop();
      return;
    }
    this._landmarker = landmarker;
    this._scheduleNextFrame();
  }

  _scheduleNextFrame() {
    if (this._stopped || !this._videoEl) return;
    if (typeof this._videoEl.requestVideoFrameCallback === 'function') {
      this._rvfcId = this._videoEl.requestVideoFrameCallback(() => this._onFrame());
    } else if (typeof requestAnimationFrame === 'function') {
      this._rafId = requestAnimationFrame(() => this._onFrame());
    }
  }

  _onFrame() {
    if (this._stopped || !this._videoEl || !this._landmarker) return;
    const curVideoTime = Number(this._videoEl.currentTime);
    const ready = (this._videoEl.readyState ?? 4) >= 2;
    if (ready && curVideoTime !== this._lastVideoTime) {
      this._lastVideoTime = curVideoTime;
      const cameraTimestampMs = this._nowFn();
      const detectTsMs = cameraTimestampMs > this._lastDetectTsMs
        ? cameraTimestampMs
        : this._lastDetectTsMs + 1;
      this._lastDetectTsMs = detectTsMs;

      if (this._rateWinStartMs < 0) {
        this._rateWinStartMs = cameraTimestampMs;
        this._rateWinCount = 0;
      } else {
        this._rateWinCount += 1;
        const winDt = cameraTimestampMs - this._rateWinStartMs;
        if (winDt >= 500) {
          this._poseHz = (this._rateWinCount * 1000) / winDt;
          this._rateWinStartMs = cameraTimestampMs;
          this._rateWinCount = 0;
        }
      }

      let landmarks = null;
      try {
        const res = this._landmarker.detectForVideo(this._videoEl, detectTsMs);
        landmarks = res?.faceLandmarks?.[0] || null;
      } catch (_) {}

      const rotDeg = Number(
        globalThis?.window?.screen?.orientation?.angle ?? globalThis?.window?.orientation ?? 90
      );
      const stereoEyes = landmarks
        ? estimateStereoEyesFromLandmarks2D({
            landmarks,
            videoWidth: this._videoEl.videoWidth || 640,
            videoHeight: this._videoEl.videoHeight || 480,
            hFovDeg: this._hFovDeg,
            ipdMeters: this._ipdMeters,
            screenRotationDeg: Number.isFinite(rotDeg) ? rotDeg : 90,
            portraitOffset: this._portraitOffset
          })
        : null;
      const pos = stereoEyes ? stereoEyes.mid : null;

      if (this._onPose) {
        const hasFace = Boolean(pos);
        this._onPose({
          t: this._nowFn(),
          cameraTimestampMs,
          coordinateSystem: 'screen_center',
          position: pos || [0, 0, 0.4],
          leftEyePosition: stereoEyes ? stereoEyes.leftEye : null,
          rightEyePosition: stereoEyes ? stereoEyes.rightEye : null,
          orientation: [0, 0, 0, 1],
          trackingState: hasFace ? 'tracking' : 'face_lost',
          trackingFailureReason: hasFace ? 'none' : 'no_face',
          poseHz: Number(this._poseHz.toFixed(2))
        });
      }
    }
    this._scheduleNextFrame();
  }

  async stop() {
    this._stopped = true;
    if (this._rvfcId && this._videoEl && typeof this._videoEl.cancelVideoFrameCallback === 'function') {
      try { this._videoEl.cancelVideoFrameCallback(this._rvfcId); } catch (_) {}
      this._rvfcId = 0;
    }
    if (this._rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._rafId);
      this._rafId = 0;
    }
    if (this._stream) {
      try { this._stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      this._stream = null;
    }
    if (this._videoEl) {
      try {
        this._videoEl.pause?.();
        this._videoEl.srcObject = null;
        this._videoEl.remove?.();
      } catch (_) {}
      this._videoEl = null;
    }
    if (this._landmarker) {
      try { this._landmarker.close?.(); } catch (_) {}
      this._landmarker = null;
    }
  }
}
