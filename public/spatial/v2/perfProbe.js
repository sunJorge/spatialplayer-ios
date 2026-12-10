/**
 * Spatial v2 Web Kernel Performance Probe (`?probe=1`, Plan §S0-6 & WO-09 §3).
 * Automatically measures and reports JSON with:
 *  1) Per-new-video-frame WebGL texture upload time (mean, p50 & p95, ms)
 *  2) Shader readback depth precision bit-depth: distinct code counts in WO-01
 *     atlas depth region under 8-bit (`RGBA8`) vs half-float (`RGBA16F`) textures
 *  3) `requestVideoFrameCallback` availability, render frame-time p50/p95, & 10s dropped-frame count/ratio
 *  4) `MediaCapabilities.decodingInfo()` results for active video + explicit 4K & 2K HEVC Main10 tiers
 *  5) Live `SpatialPose` ARCore status and `pose` / `imu` event frequencies
 */

import { querySingleDecodingConfig, queryHevcMain10Tiers } from './renditionSelector.js';

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(
    sortedArr.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1)
  );
  return sortedArr[idx];
}

export function summarizeMs(samples) {
  if (!samples.length) {
    return { sampleCount: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, minMs: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) sum += sorted[i];
  return {
    sampleCount: sorted.length,
    meanMs: Number((sum / sorted.length).toFixed(4)),
    p50Ms: Number(percentile(sorted, 50).toFixed(4)),
    p95Ms: Number(percentile(sorted, 95).toFixed(4)),
    minMs: Number(sorted[0].toFixed(4)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(4))
  };
}

function computeCombinedDepthRect(meta) {
  const media = meta?.media || {};
  const rects = [];
  for (const v of media.views || []) {
    if (Array.isArray(v.depth) && v.depth.length === 4) rects.push(v.depth);
  }
  if (Array.isArray(media.occlusion?.depth) && media.occlusion.depth.length === 4) {
    rects.push(media.occlusion.depth);
  }
  if (!rects.length) {
    return { v1Rect: [0, 0, 256, 256], fullRect: [0, 0, 256, 256] };
  }
  let minX = rects[0][0];
  let minY = rects[0][1];
  let maxX = rects[0][0] + rects[0][2];
  let maxY = rects[0][1] + rects[0][3];
  for (let i = 1; i < rects.length; i++) {
    minX = Math.min(minX, rects[i][0]);
    minY = Math.min(minY, rects[i][1]);
    maxX = Math.max(maxX, rects[i][0] + rects[i][2]);
    maxY = Math.max(maxY, rects[i][1] + rects[i][3]);
  }
  return {
    v1Rect: rects[0],
    fullRect: [minX, minY, maxX - minX, maxY - maxY + (maxY - minY)]
  };
}

function measureShaderDepthBitDepth(video, meta) {
  const { v1Rect, fullRect } = computeCombinedDepthRect(meta);
  const [rx, ry, rw, rh] = fullRect;

  const offCanvas = document.createElement('canvas');
  offCanvas.width = rw;
  offCanvas.height = rh;
  const gl = offCanvas.getContext('webgl2', { antialias: false, depth: false, stencil: false });
  if (!gl) {
    throw new Error('WebGL2 unavailable for depth precision probe');
  }
  const hasColorBufferFloat = Boolean(gl.getExtension('EXT_color_buffer_float'));

  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(sh) || 'Probe shader compile error');
    }
    return sh;
  };

  const vs = compile(
    gl.VERTEX_SHADER,
    `#version 300 es
    const vec2 POS[4] = vec2[4](vec2(-1.0,-1.0), vec2(1.0,-1.0), vec2(-1.0,1.0), vec2(1.0,1.0));
    void main() { gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0); }`
  );
  const fs = compile(
    gl.FRAGMENT_SHADER,
    `#version 300 es
    precision highp float;
    precision highp int;
    uniform sampler2D uTex;
    uniform ivec2 uOffset;
    out vec4 outColor;
    void main() {
      ivec2 coord = uOffset + ivec2(gl_FragCoord.xy);
      float codeVal = texelFetch(uTex, coord, 0).g;
      outColor = vec4(codeVal, 0.0, 0.0, 1.0);
    }`
  );
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.useProgram(prog);

  const uTexLoc = gl.getUniformLocation(prog, 'uTex');
  const uOffLoc = gl.getUniformLocation(prog, 'uOffset');
  gl.uniform1i(uTexLoc, 0);
  gl.uniform2i(uOffLoc, rx, ry);

  const fbo = gl.createFramebuffer();
  const outTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, outTex);
  if (hasColorBufferFloat) {
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, rw, rh);
  } else {
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, rw, rh);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, outTex, 0);
  gl.viewport(0, 0, rw, rh);

  const v1RelX = v1Rect[0] - rx;
  const v1RelY = v1Rect[1] - ry;
  const v1W = v1Rect[2];
  const v1H = v1Rect[3];

  const evalFormat = (internalFormat, type) => {
    const srcTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, gl.RGBA, type, video);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    let fullDistinct = 0;
    let v1Distinct = 0;
    if (hasColorBufferFloat) {
      const seenFull = new Uint8Array(65537);
      const seenV1 = new Uint8Array(65537);
      const buf = new Float32Array(rw * rh);
      gl.readPixels(0, 0, rw, rh, gl.RED, gl.FLOAT, buf);
      for (let y = 0; y < rh; y++) {
        const rowOff = y * rw;
        const inV1Y = y >= v1RelY && y < v1RelY + v1H;
        for (let x = 0; x < rw; x++) {
          let q = Math.round(buf[rowOff + x] * 65536);
          if (q < 0) q = 0;
          else if (q > 65536) q = 65536;
          if (!seenFull[q]) { seenFull[q] = 1; fullDistinct += 1; }
          if (inV1Y && x >= v1RelX && x < v1RelX + v1W && !seenV1[q]) {
            seenV1[q] = 1;
            v1Distinct += 1;
          }
        }
      }
    } else {
      const seenFull = new Uint8Array(256);
      const seenV1 = new Uint8Array(256);
      const buf = new Uint8Array(rw * rh * 4);
      gl.readPixels(0, 0, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      for (let y = 0; y < rh; y++) {
        const inV1Y = y >= v1RelY && y < v1RelY + v1H;
        for (let x = 0; x < rw; x++) {
          const val = buf[(y * rw + x) * 4];
          if (!seenFull[val]) { seenFull[val] = 1; fullDistinct += 1; }
          if (inV1Y && x >= v1RelX && x < v1RelX + v1W && !seenV1[val]) {
            seenV1[val] = 1;
            v1Distinct += 1;
          }
        }
      }
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.deleteTexture(srcTex);
    gl.finish();
    return { fullDistinct, v1Distinct };
  };

  const res8 = evalFormat(gl.RGBA8, gl.UNSIGNED_BYTE);
  const res16f = evalFormat(gl.RGBA16F, gl.HALF_FLOAT);

  gl.deleteTexture(outTex);
  gl.deleteFramebuffer(fbo);
  gl.deleteProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  const loseExt = gl.getExtension('WEBGL_lose_context');
  if (loseExt) loseExt.loseContext();

  return {
    depthRectTested: fullRect,
    v1DepthRectTested: v1Rect,
    distinctValues8Bit: res8.fullDistinct,
    distinctValuesHalfFloat: res16f.fullDistinct,
    v1DepthDistinct8Bit: res8.v1Distinct,
    v1DepthDistinctHalfFloat: res16f.v1Distinct,
    ratioHalfTo8Bit: Number((res16f.fullDistinct / Math.max(1, res8.fullDistinct)).toFixed(4)),
    effectiveBitDepth: res16f.fullDistinct >= Math.ceil(res8.fullDistinct * 1.15) ? 10 : 8
  };
}

async function queryMediaCapabilities(video, meta) {
  if (!navigator.mediaCapabilities || typeof navigator.mediaCapabilities.decodingInfo !== 'function') {
    return {
      available: false,
      supported: false,
      smooth: false,
      powerEfficient: false,
      queriedConfiguration: null
    };
  }

  const width = Number(video.videoWidth || meta?.media?.atlasWidth || 3552);
  const height = Number(video.videoHeight || meta?.media?.atlasHeight || 2016);
  const framerate = Number(meta?.fps || 30);
  const bitrate = width <= 2600 ? 8000000 : 12000000;
  const codecHint = String(meta?.encoding?.codec || 'hevc').toLowerCase();

  const candidates = codecHint.includes('264') || codecHint.includes('avc')
    ? ['video/mp4; codecs="avc1.640033"', 'video/mp4; codecs="avc1.640028"', 'video/mp4; codecs="avc1.42E01E"']
    : [
        'video/mp4; codecs="hvc1.2.4.L153.B0"',
        'video/mp4; codecs="hev1.2.4.L153.B0"',
        'video/mp4; codecs="hvc1.2.4.L150.B0"',
        'video/mp4; codecs="hev1.2.4.L150.B0"',
        'video/mp4; codecs="hvc1.1.6.L150.90"',
        'video/mp4; codecs="avc1.640033"',
        'video/mp4; codecs="avc1.640028"'
      ];

  let fallbackResult = null;
  for (const contentType of candidates) {
    const entry = await querySingleDecodingConfig(contentType, width, height, bitrate, framerate);
    if (entry.supported) return entry;
    if (!fallbackResult) fallbackResult = entry;
  }

  return (
    fallbackResult || {
      available: true,
      supported: false,
      smooth: false,
      powerEfficient: false,
      queriedConfiguration: { type: 'file', video: { contentType: candidates[0], width, height, bitrate, framerate } }
    }
  );
}

async function probeDeviceMotionPermissionState() {
  const dm = globalThis?.DeviceMotionEvent;
  const dor = globalThis?.DeviceOrientationEvent;
  const reqFn =
    typeof dm?.requestPermission === 'function'
      ? () => dm.requestPermission()
      : typeof dor?.requestPermission === 'function'
        ? () => dor.requestPermission()
        : null;
  if (!reqFn) {
    return {
      requiresUserGestureApi: false,
      state: dm || dor ? 'not_required' : 'unsupported',
      note: 'Standard Web environment without iOS requestPermission gate'
    };
  }
  try {
    const res = await reqFn();
    return {
      requiresUserGestureApi: true,
      state: String(res || 'unknown'),
      note: res === 'granted' ? 'DeviceMotion permission granted' : `requestPermission returned ${res}`
    };
  } catch (err) {
    const name = String(err?.name || 'Error');
    const msg = String(err?.message || err || '');
    const needsGesture =
      name === 'NotAllowedError' || /gesture|notallowed|permission/i.test(msg);
    return {
      requiresUserGestureApi: true,
      state: needsGesture ? 'requires_user_gesture' : 'error',
      errorName: name,
      message: msg,
      note: needsGesture
        ? 'iOS WebKit requires an explicit user tap gesture before DeviceMotionEvent.requestPermission() can prompt'
        : msg
    };
  }
}
export async function runWebKernelProbe(app, options = {}) {
  const durationMs = Math.max(1000, Number(options.durationMs) || 10000);
  const defaultEndpoint =
    typeof app.resolveServerUrl === 'function'
      ? app.resolveServerUrl('/api/spatial/v2/telemetry/probe')
      : '/api/spatial/v2/telemetry/probe';
  const endpoint = options.endpoint || defaultEndpoint;
  const clientId = options.clientId || 'probe_client';
  const video = app.video;
  const meta = app.renderer.meta;
  const masterMeta = typeof app.getMasterMeta === 'function' ? app.getMasterMeta() : null;

  if (video.readyState < 2) {
    await new Promise((resolve, reject) => {
      video.addEventListener('loadeddata', resolve, { once: true });
      video.addEventListener('error', () => reject(new Error('Video failed to load in probe')), {
        once: true
      });
    });
  }

  video.pause();
  await app.renderer._sourceCtrl.inspectVideoColorFormat();
  const depthPrecisionBitDepth = measureShaderDepthBitDepth(video, meta);
  const mediaCapabilitiesDecodingInfo = await queryMediaCapabilities(video, meta);
  const mediaCapabilitiesTiers = await queryHevcMain10Tiers(meta, masterMeta);

  const uploadSamples = [];
  const prevHook = app.renderer._sourceCtrl.onUploadSample;
  app.renderer.onVideoUpload((ms) => {
    uploadSamples.push(ms);
    if (typeof prevHook === 'function') prevHook(ms);
  });

  const frameTimeSamples = [];
  let frameRafId = 0;
  let lastFrameTs = -1;
  let measuring = true;
  const useAppFrameHook = typeof app.onRenderFrameDt === 'function' && Boolean(app._rafId);
  if (useAppFrameHook) {
    app.onRenderFrameDt((dt) => {
      if (measuring) frameTimeSamples.push(dt);
    });
  } else {
    const sampleRaf = (ts) => {
      if (!measuring) return;
      if (lastFrameTs >= 0) {
        const dt = ts - lastFrameTs;
        if (dt > 0 && dt < 2000) frameTimeSamples.push(dt);
      }
      lastFrameTs = ts;
      frameRafId = requestAnimationFrame(sampleRaf);
    };
    frameRafId = requestAnimationFrame(sampleRaf);
  }

  const rvfcAvailable = typeof video.requestVideoFrameCallback === 'function';
  let rvfcCount = 0;
  let rvfcHandle = 0;

  if (rvfcAvailable) {
    const onFrame = () => {
      if (!measuring) return;
      rvfcCount += 1;
      rvfcHandle = video.requestVideoFrameCallback(onFrame);
    };
    rvfcHandle = video.requestVideoFrameCallback(onFrame);
  }

  video.loop = true;
  video.muted = true;
  if (video.paused) {
    await video.play();
  }
  // Allow MediaCodec hardware pipeline 2 frames (~70ms) to settle after probe pause/readback
  if (rvfcAvailable) {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const tId = setTimeout(done, 220);
      video.requestVideoFrameCallback(() => {
        video.requestVideoFrameCallback(() => { clearTimeout(tId); done(); });
      });
    });
  }
  if (!app._manualEyeLocked && typeof app.recenterHeadPose === 'function' && app.headPose?._mode !== 'replay') {
    app.recenterHeadPose();
  }
  uploadSamples.length = 0;
  frameTimeSamples.length = 0;
  rvfcCount = 0;
  lastFrameTs = -1;

  const qStart =
    typeof video.getVideoPlaybackQuality === 'function'
      ? video.getVideoPlaybackQuality()
      : { totalVideoFrames: 0, droppedVideoFrames: 0 };
  const tStart = performance.now();

  await new Promise((resolve) => setTimeout(resolve, durationMs));

  const windowDurationMs = Number((performance.now() - tStart).toFixed(2));
  measuring = false;
  if (useAppFrameHook) {
    app.onRenderFrameDt(null);
  } else if (frameRafId) {
    cancelAnimationFrame(frameRafId);
  }
  if (rvfcHandle && typeof video.cancelVideoFrameCallback === 'function') {
    try {
      video.cancelVideoFrameCallback(rvfcHandle);
    } catch (_) {}
  }
  app.renderer.onVideoUpload(prevHook || null);

  if (app.headPose && typeof app.headPose.refreshNativeStatus === 'function') {
    await app.headPose.refreshNativeStatus();
  }
  const headPoseSummary =
    typeof app.getHeadPoseSummary === 'function' ? app.getHeadPoseSummary() : null;
  const deviceMotionPermission = await probeDeviceMotionPermissionState();

  const qEnd =
    typeof video.getVideoPlaybackQuality === 'function'
      ? video.getVideoPlaybackQuality()
      : { totalVideoFrames: rvfcCount, droppedVideoFrames: 0 };

  const totalFrames =
    Math.max(0, Number(qEnd.totalVideoFrames || 0) - Number(qStart.totalVideoFrames || 0)) ||
    rvfcCount ||
    uploadSamples.length;
  const droppedFrames = Math.max(
    0,
    Number(qEnd.droppedVideoFrames || 0) - Number(qStart.droppedVideoFrames || 0)
  );
  const droppedFrameRatio = Number((droppedFrames / Math.max(1, totalFrames)).toFixed(6));
  const presentedVideoFrames = Math.max(0, totalFrames - droppedFrames);
  const videoPresentedFps = Number(
    ((presentedVideoFrames * 1000) / Math.max(1, windowDurationMs)).toFixed(2)
  );
  const rawFrameTimeMs = summarizeMs(frameTimeSamples);
  const frameTimeMs = {
    ...rawFrameTimeMs,
    effectiveFps:
      rawFrameTimeMs.sampleCount > 0
        ? Number((1000 / Math.max(0.001, rawFrameTimeMs.meanMs)).toFixed(2))
        : 0
  };

  const appUpdate =
    typeof app.getAppUpdateSummaryAsync === 'function' ? await app.getAppUpdateSummaryAsync() : null;
  const report = {
    schema: 'spatial_v2_web_kernel_probe/1',
    timestamp: new Date().toISOString(),
    environment: {
      ...app.getDeviceInfo(),
      appUpdate,
      heroResolution: `${app.renderer._heroWidth}x${app.renderer._heroHeight}`,
      videoResolution: `${video.videoWidth}x${video.videoHeight}`,
      activeVideoSrc: video.currentSrc || video.src || '',
      renditionSelection:
        typeof app.getRenditionSelection === 'function' ? app.getRenditionSelection() : null,
      videoDecodeFallback:
        typeof app.getVideoDecodeFallback === 'function' ? app.getVideoDecodeFallback() : null,
      videoHasStandardColorTags: Boolean(app.renderer._sourceCtrl.hasStandardColorTags),
      videoColorTags: app.renderer._sourceCtrl.colorTagInfo || null,
      videoStudioRangeCompensation: Boolean(app.renderer._sourceCtrl.isVideoStudioDecode)
    },
    frameTimeMs,
    webglVideoUploadMs: summarizeMs(uploadSamples),
    depthPrecisionBitDepth,
    rvfcAndPlayback10s: {
      requestVideoFrameCallbackAvailable: rvfcAvailable,
      windowDurationMs,
      rvfcCallbackCount: rvfcCount,
      uploadedVideoFrames: uploadSamples.length,
      presentedVideoFrames,
      videoPresentedFps,
      totalVideoFrames: totalFrames,
      droppedVideoFrames: droppedFrames,
      droppedFrameRatio
    },
    mediaCapabilitiesDecodingInfo,
    mediaCapabilitiesTiers,
    deviceMotionPermission,
    poseAndImu: headPoseSummary
      ? { ...headPoseSummary, deviceMotionPermission }
      : { deviceMotionPermission }
  };

  window.__spatialV2ProbeResult = report;
  window.dispatchEvent(new CustomEvent('spatialv2:probe', { detail: report }));

  try {
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, probe: report })
    });
  } catch (_) {}

  return report;
}
