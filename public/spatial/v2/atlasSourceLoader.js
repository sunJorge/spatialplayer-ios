import * as THREE from 'three';
import { packPixelsToRgba16F, decodePngBytes } from './png16.js';
import { inspectVideoUrlColorTags } from './mp4ColorTags.js';

function noop() {}

function isVideoElement(src) {
  if (!src) return false;
  if (typeof HTMLVideoElement !== 'undefined' && src instanceof HTMLVideoElement) {
    return true;
  }
  return typeof src.tagName === 'string' && src.tagName.toUpperCase() === 'VIDEO';
}

function isDomImageLike(src) {
  if (!src || typeof src !== 'object') return false;
  if (typeof HTMLImageElement !== 'undefined' && src instanceof HTMLImageElement) return true;
  if (typeof HTMLCanvasElement !== 'undefined' && src instanceof HTMLCanvasElement) return true;
  if (typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap) return true;
  if (typeof OffscreenCanvas !== 'undefined' && src instanceof OffscreenCanvas) return true;
  return false;
}

function configureAtlasTextureParams(tex) {
  tex.flipY = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

/**
 * Manages atlas frame/video sources (`HTMLVideoElement`, PNG URL arrays, `ArrayBuffer`/
 * `Uint8Array`, pre-decoded `{ data, width, height }` or `{ rgbaF16 }`, DOM images,
 * `THREE.Texture`, or `{ getFrame(index) }` providers) with single-upload-per-frame
 * `requestVideoFrameCallback` tracking and zero steady-state allocations during `render()`.
 */
export class AtlasSourceController {
  constructor(onAtlasTextureUpdated) {
    this._onTextureUpdated = onAtlasTextureUpdated;
    this.meta = null;
    this.source = null;
    this.sourceKind = 'none';
    this.atlasWidth = 0;
    this.atlasHeight = 0;
    this.activeTex = null;

    this.rvfcSupported = false;
    this.isVideoStudioDecode = false;
    this.hasStandardColorTags = false;
    this.colorTagInfo = null;
    this.lastUploadMs = 0;
    this.uploadCount = 0;
    this.presentedFrames = 0;
    this.onUploadSample = null;

    this._studioDetected = false;
    this._colorTagPromise = null;
    this._loggedCompensation = false;
    this._videoPendingUpload = false;
    this._videoMediaTime = 0;
    this._pendingPresentedFrame = -1;
    this._lastUploadedPresentedFrame = -2;
    this._lastUploadedTime = -1;
    this._rvfcHandle = 0;
    this._boundVideo = null;
    this._onVideoFrameEvent = null;

    this._atlasDataF16 = null;
    this._atlasDataTex = null;
    this._atlasDomTex = null;
    this._atlasVideoTex = null;
  }

  configureMeta(meta, atlasWidth, atlasHeight) {
    this.meta = meta;
    this.atlasWidth = atlasWidth;
    this.atlasHeight = atlasHeight;
  }

  _detachVideoListeners() {
    const video = this._boundVideo;
    if (!video) return;
    if (this._rvfcHandle && typeof video.cancelVideoFrameCallback === 'function') {
      try {
        video.cancelVideoFrameCallback(this._rvfcHandle);
      } catch (_) {}
    }
    if (this._onVideoFrameEvent) {
      video.removeEventListener('loadeddata', this._onVideoFrameEvent);
      video.removeEventListener('seeked', this._onVideoFrameEvent);
    }
    this._rvfcHandle = 0;
    this._boundVideo = null;
    this._onVideoFrameEvent = null;
  }

  _readBrowserStudioRangeFlag(video) {
    if (!video || video.readyState < 2 || !video.videoWidth || typeof VideoFrame !== 'function') {
      return false;
    }
    let vf = null;
    try {
      vf = new VideoFrame(video);
      const cs = vf.colorSpace;
      return Boolean(cs && cs.fullRange === false);
    } catch (_) {
      return false;
    } finally {
      if (vf) vf.close();
    }
  }

  _recomputeLegacyCompensation(video) {
    const prev = this.isVideoStudioDecode;
    // WO-06 rule: files carrying standard color tags (e.g. BT.709 tv) MUST NOT trigger
    // legacy compensation; preserve compensation ONLY when an untagged legacy file is detected.
    if (this.hasStandardColorTags) {
      this.isVideoStudioDecode = false;
    } else if (this.colorTagInfo && this.colorTagInfo.isUntagged) {
      const browserStudio = this._readBrowserStudioRangeFlag(video);
      this.isVideoStudioDecode = Boolean(browserStudio && this.colorTagInfo.fullRange !== false);
    } else {
      this.isVideoStudioDecode = false;
    }

    if (!this._loggedCompensation && this.colorTagInfo) {
      this._loggedCompensation = true;
      const ti = this.colorTagInfo;
      console.info(
        `[SpatialV2] Video color tags: standardColorTags=${this.hasStandardColorTags} ` +
          `(primaries=${ti.colorPrimaries}, transfer=${ti.colorTransfer}, space=${ti.colorSpace}, range=${ti.colorRange}) | ` +
          `legacyFullRangeCompensation=${this.isVideoStudioDecode}`
      );
    }
    if (prev !== this.isVideoStudioDecode && this.activeTex) {
      this._onTextureUpdated(this.activeTex);
    }
  }

  _detectVideoStudioDecode(video) {
    if (this._studioDetected || !video || video.readyState < 2 || !video.videoWidth) {
      return;
    }
    if (!this.colorTagInfo) return;
    this._studioDetected = true;
    this._recomputeLegacyCompensation(video);
  }

  async inspectVideoColorFormat() {
    if (this.sourceKind !== 'video' || !this._boundVideo) return this.colorTagInfo;
    if (this._colorTagPromise) return this._colorTagPromise;
    const video = this._boundVideo;
    const srcUrl = video.currentSrc || video.src || '';

    this._colorTagPromise = (async () => {
      const parsed = await inspectVideoUrlColorTags(srcUrl);
      if (this.source !== video) return null;

      if (parsed && parsed.foundMoov) {
        this.colorTagInfo = parsed;
        this.hasStandardColorTags = Boolean(parsed.hasStandardColorTags);
      } else {
        const de = this.meta?.geometry?.depthEncoding || {};
        const metaTagged = Boolean(de.colorSpace === 'bt709' && (de.colorRange === 'tv' || de.range === 'tv') && Number(de.codeMin) >= 80);
        this.hasStandardColorTags = metaTagged;
        this.colorTagInfo = {
          foundMoov: false,
          hasStandardColorTags: metaTagged,
          isUntagged: !metaTagged,
          colorPrimaries: metaTagged ? 'bt709' : 'unspecified',
          colorTransfer: metaTagged ? 'bt709' : 'unspecified',
          colorSpace: metaTagged ? 'bt709' : 'unspecified',
          colorRange: metaTagged ? 'tv' : 'unspecified',
          fullRange: metaTagged ? false : null
        };
      }

      if (video.readyState >= 2 && video.videoWidth) {
        this._studioDetected = true;
      }
      this._recomputeLegacyCompensation(video);
      return this.colorTagInfo;
    })();

    return this._colorTagPromise;
  }

  bindSource(source) {
    this._detachVideoListeners();
    this.source = source;
    this.isVideoStudioDecode = false;
    this.hasStandardColorTags = false;
    this.colorTagInfo = null;
    this._studioDetected = false;
    this._colorTagPromise = null;
    this._loggedCompensation = false;
    this._videoPendingUpload = false;
    this._pendingPresentedFrame = -1;
    this._lastUploadedPresentedFrame = -2;
    this._lastUploadedTime = -1;
    this.lastUploadMs = 0;
    this.uploadCount = 0;
    this.presentedFrames = 0;

    if (isVideoElement(source)) {
      this.sourceKind = 'video';
      this.rvfcSupported = typeof source.requestVideoFrameCallback === 'function';
      if (this._atlasVideoTex) this._atlasVideoTex.dispose();

      const vTex = configureAtlasTextureParams(new THREE.Texture(source));
      vTex.isVideoTexture = true;
      vTex.update = noop;
      this._atlasVideoTex = vTex;
      this._boundVideo = source;

      this.inspectVideoColorFormat().catch(noop);

      if (source.readyState >= 2) {
        this._videoPendingUpload = true;
        this._videoMediaTime = source.currentTime || 0;
      }

      this._onVideoFrameEvent = () => {
        if (this.source !== source) return;
        // During live playback with rVFC active, `onRvfc` already schedules exact per-frame
        // uploads (including `<video loop>` wraparounds); ignore `seeked` to avoid duplicate uploads.
        if (this.rvfcSupported && !source.paused && this.uploadCount > 0) return;
        if (Math.abs(source.currentTime - this._lastUploadedTime) > 1e-4 || this.uploadCount === 0) {
          this._videoMediaTime = source.currentTime || 0;
          this._videoPendingUpload = true;
        }
      };
      source.addEventListener('loadeddata', this._onVideoFrameEvent);
      source.addEventListener('seeked', this._onVideoFrameEvent);

      if (this.rvfcSupported) {
        const onRvfc = (_now, metadata) => {
          if (this.source !== source) return;
          const pf = Number(metadata?.presentedFrames ?? -1);
          this.presentedFrames = pf >= 0 ? pf : this.presentedFrames + 1;
          if (pf !== this._lastUploadedPresentedFrame) {
            this._pendingPresentedFrame = pf;
            this._videoMediaTime = Number.isFinite(metadata?.mediaTime)
              ? metadata.mediaTime
              : source.currentTime;
            this._videoPendingUpload = true;
          }
          this._rvfcHandle = source.requestVideoFrameCallback(onRvfc);
        };
        this._rvfcHandle = source.requestVideoFrameCallback(onRvfc);
      }

      this._notifyActive(vTex);
    } else if (source && source.isTexture) {
      this.sourceKind = 'texture';
      source.flipY = false;
      source.colorSpace = THREE.NoColorSpace;
      this._notifyActive(source);
    } else if (Array.isArray(source)) {
      this.sourceKind = 'frames';
    } else if (source && Array.isArray(source.frames)) {
      this.source = source.frames;
      this.sourceKind = 'frames';
    } else if (source && typeof source.getFrame === 'function') {
      this.sourceKind = 'provider';
    } else {
      throw new Error('Unsupported source passed to LayerMeshRenderer.load(meta, source)');
    }
  }

  getFrameCount() {
    if (this.sourceKind === 'frames') return this.source.length;
    if (this.sourceKind === 'provider') {
      return Number(this.source.frameCount ?? this.source.length ?? this.meta?.numFrames ?? 0);
    }
    return Number(this.meta?.numFrames ?? 0);
  }

  _notifyActive(tex) {
    this.activeTex = tex;
    this._onTextureUpdated(tex);
  }

  _ensureDataTexture16F() {
    const neededLen = this.atlasWidth * this.atlasHeight * 4;
    if (!this._atlasDataF16 || this._atlasDataF16.length !== neededLen) {
      if (this._atlasDataTex) this._atlasDataTex.dispose();
      this._atlasDataF16 = new Uint16Array(neededLen);
      this._atlasDataTex = configureAtlasTextureParams(
        new THREE.DataTexture(
          this._atlasDataF16,
          this.atlasWidth,
          this.atlasHeight,
          THREE.RGBAFormat,
          THREE.HalfFloatType
        )
      );
    }
    return this._atlasDataTex;
  }

  uploadDecodedFrameSync(frameObj) {
    if (frameObj && frameObj.isTexture) {
      frameObj.flipY = false;
      this._notifyActive(frameObj);
      return;
    }
    if (isDomImageLike(frameObj)) {
      if (!this._atlasDomTex) {
        this._atlasDomTex = configureAtlasTextureParams(new THREE.Texture(frameObj));
      } else {
        this._atlasDomTex.image = frameObj;
      }
      this._atlasDomTex.needsUpdate = true;
      this._notifyActive(this._atlasDomTex);
      return;
    }
    if (frameObj && frameObj.rgbaF16 instanceof Uint16Array) {
      const tex = this._ensureDataTexture16F();
      this._atlasDataF16.set(frameObj.rgbaF16);
      tex.needsUpdate = true;
      this._notifyActive(tex);
      return;
    }
    if (frameObj && frameObj.data && frameObj.width && frameObj.height) {
      const tex = this._ensureDataTexture16F();
      packPixelsToRgba16F(
        frameObj.data,
        frameObj.width,
        frameObj.height,
        frameObj.channels || 3,
        frameObj.bitDepth || (frameObj.data instanceof Uint16Array ? 16 : 8),
        this._atlasDataF16
      );
      tex.needsUpdate = true;
      this._notifyActive(tex);
      return;
    }
    throw new Error('Unsupported atlas frame representation');
  }

  async _loadAsyncItem(item) {
    const resolved = item && typeof item.then === 'function' ? await item : item;
    if (typeof resolved === 'string' || resolved instanceof URL) {
      const resp = await fetch(String(resolved));
      if (!resp.ok) {
        throw new Error(`Failed to fetch atlas PNG ${resolved}: ${resp.status}`);
      }
      const buf = await resp.arrayBuffer();
      const decoded = await decodePngBytes(buf);
      this.uploadDecodedFrameSync(decoded);
      return;
    }
    if (resolved instanceof ArrayBuffer || resolved instanceof Uint8Array) {
      const decoded = await decodePngBytes(resolved);
      this.uploadDecodedFrameSync(decoded);
      return;
    }
    this.uploadDecodedFrameSync(resolved);
  }

  setFrame(idx) {
    if (this.sourceKind === 'frames') {
      const item = this.source[idx];
      if (item === undefined) {
        throw new RangeError(`Frame index ${idx} out of range (0..${this.source.length - 1})`);
      }
      if (
        typeof item !== 'string' &&
        !(item instanceof URL) &&
        !(item instanceof ArrayBuffer) &&
        !(item instanceof Uint8Array) &&
        typeof item.then !== 'function'
      ) {
        this.uploadDecodedFrameSync(item);
        return Promise.resolve();
      }
      return this._loadAsyncItem(item);
    }

    if (this.sourceKind === 'provider') {
      const res = this.source.getFrame(idx);
      if (res && typeof res.then === 'function') {
        return res.then((val) => this._loadAsyncItem(val));
      }
      return this._loadAsyncItem(res);
    }

    if (this.sourceKind === 'video') {
      const video = this.source;
      const fps = Number(this.meta?.fps) || 30;
      const targetTime = (idx + 0.15) / fps;
      if (Math.abs(video.currentTime - targetTime) < 0.002 && video.readyState >= 2) {
        this._videoMediaTime = video.currentTime;
        this._videoPendingUpload = true;
        this._lastUploadedTime = -1;
        this._detectVideoStudioDecode(video);
        this._notifyActive(this._atlasVideoTex);
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        let seekDone = false;
        let rvfcDone = !this.rvfcSupported;
        let timerId = 0;
        let seekRvfcId = 0;

        const finish = () => {
          cleanup();
          this._videoMediaTime = video.currentTime;
          this._videoPendingUpload = true;
          this._lastUploadedTime = -1;
          this._detectVideoStudioDecode(video);
          this._notifyActive(this._atlasVideoTex);
          resolve();
        };

        const maybeFinish = () => {
          if (seekDone && rvfcDone) finish();
        };

        const onSeeked = () => {
          seekDone = true;
          if (!rvfcDone) {
            timerId = setTimeout(() => {
              rvfcDone = true;
              maybeFinish();
            }, 120);
          } else {
            maybeFinish();
          }
        };

        const onError = (err) => {
          cleanup();
          reject(err instanceof Error ? err : new Error('Video seek failed'));
        };

        const cleanup = () => {
          if (timerId) clearTimeout(timerId);
          if (seekRvfcId && typeof video.cancelVideoFrameCallback === 'function') {
            try {
              video.cancelVideoFrameCallback(seekRvfcId);
            } catch (_) {}
          }
          video.removeEventListener('seeked', onSeeked);
          video.removeEventListener('error', onError);
        };

        if (this.rvfcSupported) {
          seekRvfcId = video.requestVideoFrameCallback((_now, md) => {
            seekRvfcId = 0;
            this._pendingPresentedFrame = Number(md?.presentedFrames ?? -1);
            rvfcDone = true;
            maybeFinish();
          });
        }
        video.addEventListener('seeked', onSeeked, { once: true });
        video.addEventListener('error', onError, { once: true });
        video.currentTime = targetTime;
      });
    }

    if (this.activeTex) {
      this._notifyActive(this.activeTex);
    }
    return Promise.resolve();
  }

  /**
   * Zero-allocation check called inside `render()` for `<video>`.
   * Uploads each new decoded video frame to WebGL at most once and measures upload duration (ms).
   * Returns the updated frame index if a new video frame was uploaded, or -1 otherwise.
   */
  syncVideoForRender(webglRenderer) {
    if (this.sourceKind !== 'video') return -1;
    const video = this.source;
    if (video.readyState < 2 || !video.videoWidth) return -1;

    let shouldUpload = this._videoPendingUpload;
    if (!this.rvfcSupported && video.currentTime !== this._lastUploadedTime) {
      this._videoMediaTime = video.currentTime;
      shouldUpload = true;
    }
    if (!shouldUpload) return -1;

    this._detectVideoStudioDecode(video);
    this._videoPendingUpload = false;
    this._lastUploadedTime = video.currentTime;
    this._lastUploadedPresentedFrame = this._pendingPresentedFrame;

    const vTex = this._atlasVideoTex;
    vTex.needsUpdate = true;
    if (webglRenderer && typeof webglRenderer.initTexture === 'function') {
      const t0 = performance.now();
      webglRenderer.initTexture(vTex);
      const dt = performance.now() - t0;
      this.lastUploadMs = dt;
      this.uploadCount += 1;
      if (typeof this.onUploadSample === 'function') {
        this.onUploadSample(dt);
      }
    } else {
      this.uploadCount += 1;
    }

    const fps = Number(this.meta?.fps) || 30;
    const t = Number.isFinite(this._videoMediaTime) ? this._videoMediaTime : video.currentTime;
    return Math.max(0, Math.floor(t * fps + 1e-3));
  }

  dispose() {
    this._detachVideoListeners();
    if (this._atlasDataTex) this._atlasDataTex.dispose();
    if (this._atlasDomTex) this._atlasDomTex.dispose();
    if (this._atlasVideoTex) this._atlasVideoTex.dispose();
  }
}
