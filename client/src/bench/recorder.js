/**
 * 4DGS In-App Evidence Recorder & Frame Profiler (`client/src/bench/recorder.js`).
 * Chrome 80+ / Android WebView / iOS WKWebView / Node ESM compatible.
 *
 * Captures:
 *  - Canvas video stream via MediaRecorder (graceful metrics-only fallback if unsupported)
 *  - Per-frame render & sort/upload/draw/distort timing breakdown
 *  - 6DoF / Face pose trace & latency metrics
 *  - G4D-C01 / G4D-C01r §4.2 gate verdict & bottleneck classification
 *  - Chunked base64 upload to `POST <serverUrl>/api/client/evidence`
 */

export const SUPPORTED_MIME_CANDIDATES = Object.freeze([
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4;codecs=h264',
  'video/mp4',
  ''
]);

export const GATE_THRESHOLDS = Object.freeze({
  sbsP50MaxMs: 16.7,
  sbsP95MaxMs: 22.0,
  dropFrameThresholdMs: 22.0,
  dropRateMaxPct: 5.0,
  monoFpsMin: 58.0,
  monoFpsTarget: 60.0,
  poseLatencyP95MaxMs: 25.0,
  atwDisplayP95MaxMs: 17.0,
  atwContentFpsMin: 25.0,
  avSyncP95MaxMs: 40.0
});

function nowPerfMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function toFiniteNumber(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function roundNum(val, digits) {
  if (!Number.isFinite(val)) return null;
  const p = Math.pow(10, digits === undefined ? 3 : digits);
  return Math.round(val * p) / p;
}

function percentileSorted(sorted, p) {
  const n = sorted.length;
  if (n === 0) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1));
  return sorted[idx];
}

function meanOf(arr) {
  if (!arr || arr.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    sum += arr[i];
  }
  return sum / arr.length;
}

function cloneVecOrNull(v) {
  if (!v) return null;
  if (Array.isArray(v)) {
    const out = [];
    for (let i = 0; i < v.length; i++) {
      const n = Number(v[i]);
      out.push(Number.isFinite(n) ? roundNum(n, 5) : 0);
    }
    return out;
  }
  if (typeof v === 'object') {
    const out = {};
    const keys = ['x', 'y', 'z', 'w'];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (v[k] !== undefined) {
        const n = Number(v[k]);
        out[k] = Number.isFinite(n) ? roundNum(n, 5) : 0;
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  }
  return null;
}

/**
 * Safely encodes a Blob / Uint8Array / ArrayBuffer to base64 in small chunks
 * so large video recordings never exceed JS argument stack limits.
 */
export async function blobToBase64Chunked(blobOrBytes) {
  if (!blobOrBytes) return '';
  let bytes;
  if (blobOrBytes instanceof Uint8Array) {
    bytes = blobOrBytes;
  } else if (blobOrBytes instanceof ArrayBuffer) {
    bytes = new Uint8Array(blobOrBytes);
  } else if (typeof blobOrBytes.arrayBuffer === 'function') {
    const ab = await blobOrBytes.arrayBuffer();
    bytes = new Uint8Array(ab);
  } else if (typeof FileReader !== 'undefined' && typeof Blob !== 'undefined' && blobOrBytes instanceof Blob) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () {
        const res = String(reader.result || '');
        const commaIdx = res.indexOf(',');
        resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
      };
      reader.onerror = function () {
        reject(reader.error || new Error('FileReader failed'));
      };
      reader.readAsDataURL(blobOrBytes);
    });
  } else {
    return '';
  }

  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }

  const chunkSize = 0x4000; // 16 KiB per apply call, safe on Chrome 80 / iOS WKWebView
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    const sub = bytes.subarray(offset, end);
    parts.push(String.fromCharCode.apply(null, sub));
  }
  return btoa(parts.join(''));
}

export function classifyPrimaryBottleneck(stageMeans) {
  const sort = Math.max(0, Number(stageMeans.meanSortMs) || 0);
  const upload = Math.max(0, Number(stageMeans.meanUploadOrderMs) || 0);
  const draw = Math.max(0, Number(stageMeans.meanDrawMs) || 0);
  const distort = Math.max(0, Number(stageMeans.meanDistortMs) || 0);

  const entries = [
    { key: 'sort', val: sort },
    { key: 'upload', val: upload },
    { key: 'fillrate_draw', val: draw },
    { key: 'distort', val: distort }
  ];
  const total = sort + upload + draw + distort;
  if (total <= 0.001) return 'balanced';

  entries.sort(function (a, b) {
    return b.val - a.val;
  });

  const top = entries[0];
  const second = entries[1];
  const topShare = top.val / total;
  if (topShare >= 0.40 || (topShare >= 0.35 && top.val >= second.val * 1.35)) {
    return top.key;
  }
  return 'balanced';
}

export function computeRecordingStats(frames, options) {
  const opts = options || {};
  const list = Array.isArray(frames) ? frames : [];
  const frameCount = list.length;
  const mode = String(opts.mode || (frameCount > 0 && list[frameCount - 1].mode) || 'sbs').toLowerCase();

  const dtList = [];
  const contentDtList = [];
  const atwAngleList = [];
  const avSyncList = [];
  const sortList = [];
  const uploadList = [];
  const drawList = [];
  const distortList = [];
  const splatsList = [];
  const scannedList = [];
  const visibleList = [];
  const resScaleList = [];
  const poseLatList = [];

  let droppedFrames = 0;
  let dtSumMs = 0;
  let atwEnabled = opts.atwEnabled === true;
  let contentFrameCount = 0;

  for (let i = 0; i < frameCount; i++) {
    const f = list[i] || {};
    let dt = toFiniteNumber(f.dtMs, NaN);
    if (!Number.isFinite(dt) || dt <= 0) {
      if (i > 0) {
        const prevT = toFiniteNumber(list[i - 1].tMs, NaN);
        const curT = toFiniteNumber(f.tMs, NaN);
        if (Number.isFinite(prevT) && Number.isFinite(curT) && curT > prevT) {
          dt = curT - prevT;
        }
      }
    }
    if (Number.isFinite(dt) && dt > 0) {
      dtList.push(dt);
      dtSumMs += dt;
      if (dt > GATE_THRESHOLDS.dropFrameThresholdMs) {
        droppedFrames += 1;
      }
    } else if (f.dropped === true) {
      droppedFrames += 1;
    }

    if (f.atwEnabled === true) {
      atwEnabled = true;
    }
    if (f.isContentFrame !== false) {
      contentFrameCount += 1;
    }

    const cDt = toFiniteNumber(f.contentDtMs, NaN);
    if (Number.isFinite(cDt) && cDt > 0) {
      contentDtList.push(cDt);
    }

    const atwAngle = toFiniteNumber(f.atwAngleDeg, NaN);
    if (Number.isFinite(atwAngle)) {
      atwAngleList.push(Math.abs(atwAngle));
    }

    const avDelta = toFiniteNumber(f.avSyncDeltaMs, NaN);
    if (Number.isFinite(avDelta) && avDelta >= 0) {
      avSyncList.push(avDelta);
    }

    const sMs = toFiniteNumber(f.sortMs, NaN);
    if (Number.isFinite(sMs) && sMs >= 0) sortList.push(sMs);

    const uMs = toFiniteNumber(f.uploadOrderMs, NaN);
    if (Number.isFinite(uMs) && uMs >= 0) uploadList.push(uMs);

    const dMs = toFiniteNumber(f.drawMs, NaN);
    if (Number.isFinite(dMs) && dMs >= 0) drawList.push(dMs);

    const distMs = toFiniteNumber(f.distortMs, NaN);
    if (Number.isFinite(distMs) && distMs >= 0) distortList.push(distMs);

    const splats = toFiniteNumber(f.splatsDrawn, NaN);
    if (Number.isFinite(splats) && splats >= 0) splatsList.push(splats);

    const scanned = toFiniteNumber(f.scannedCount, NaN);
    if (Number.isFinite(scanned) && scanned >= 0) scannedList.push(scanned);

    const visible = toFiniteNumber(f.visibleCount, NaN);
    if (Number.isFinite(visible) && visible >= 0) visibleList.push(visible);

    const scale = toFiniteNumber(f.resolutionScale, NaN);
    if (Number.isFinite(scale) && scale > 0) resScaleList.push(scale);

    const pLat = toFiniteNumber(f.poseLatencyMs, NaN);
    if (Number.isFinite(pLat) && pLat > 0) poseLatList.push(pLat);
  }

  const dtSorted = dtList.slice().sort(function (a, b) { return a - b; });
  const contentDtSorted = contentDtList.slice().sort(function (a, b) { return a - b; });
  const atwAngleSorted = atwAngleList.slice().sort(function (a, b) { return a - b; });
  const avSyncSorted = avSyncList.slice().sort(function (a, b) { return a - b; });
  const sortSorted = sortList.slice().sort(function (a, b) { return a - b; });
  const uploadSorted = uploadList.slice().sort(function (a, b) { return a - b; });
  const drawSorted = drawList.slice().sort(function (a, b) { return a - b; });
  const distortSorted = distortList.slice().sort(function (a, b) { return a - b; });
  const poseSorted = poseLatList.slice().sort(function (a, b) { return a - b; });

  const wallDurationMs = Math.max(0, toFiniteNumber(opts.wallDurationMs, 0));
  let durationMs = wallDurationMs;
  if (dtSumMs > 0) {
    durationMs = Math.max(wallDurationMs, dtSumMs);
  }
  const durationSec = durationMs / 1000;

  const meanFrameMs = dtList.length > 0 ? dtSumMs / dtList.length : null;
  let meanFps = 0;
  if (meanFrameMs !== null && meanFrameMs > 0) {
    meanFps = 1000 / meanFrameMs;
  } else if (frameCount > 0 && durationSec > 0) {
    meanFps = frameCount / durationSec;
  }

  const p50FrameMs = percentileSorted(dtSorted, 0.50);
  const p95FrameMs = percentileSorted(dtSorted, 0.95);
  const p99FrameMs = percentileSorted(dtSorted, 0.99);
  const maxFrameMs = dtSorted.length > 0 ? dtSorted[dtSorted.length - 1] : null;
  const droppedFramePct = frameCount > 0 ? (droppedFrames / frameCount) * 100 : 0;

  // ATW Display vs Content split metrics
  const displayFrameCount = frameCount;
  const displayFps = meanFps;
  const displayP50Ms = p50FrameMs;
  const displayP95Ms = p95FrameMs;
  const atwWarpedDegP95 = percentileSorted(atwAngleSorted, 0.95);
  const atwWarpedDegMax = atwAngleSorted.length > 0 ? atwAngleSorted[atwAngleSorted.length - 1] : null;

  let contentFps = 0;
  let contentMeanMs = null;
  let contentP50Ms = null;
  let contentP95Ms = null;
  if (contentDtSorted.length > 0) {
    contentMeanMs = meanOf(contentDtSorted);
    contentP50Ms = percentileSorted(contentDtSorted, 0.50);
    contentP95Ms = percentileSorted(contentDtSorted, 0.95);
    contentFps = contentMeanMs > 0 ? (1000 / contentMeanMs) : 0;
  } else {
    contentFps = durationSec > 0 ? (contentFrameCount / durationSec) : 0;
    if (!atwEnabled) {
      contentMeanMs = meanFrameMs;
      contentP50Ms = p50FrameMs;
      contentP95Ms = p95FrameMs;
    } else if (contentFps > 0) {
      contentMeanMs = 1000 / contentFps;
    }
  }

  // A/V Sync metrics (|audio.currentTime - renderTimeSec| * 1000)
  const avSyncSampleCount = avSyncSorted.length;
  const avSyncMeanMs = avSyncSampleCount > 0 ? meanOf(avSyncSorted) : null;
  const avSyncP50Ms = percentileSorted(avSyncSorted, 0.50);
  const avSyncP95Ms = percentileSorted(avSyncSorted, 0.95);
  const avSyncMaxMs = avSyncSampleCount > 0 ? avSyncSorted[avSyncSampleCount - 1] : null;
  const avSyncEvaluated = avSyncSampleCount > 0;
  const avSyncPass = avSyncEvaluated
    ? avSyncP95Ms <= GATE_THRESHOLDS.avSyncP95MaxMs
    : null;

  const poseLatencySampleCount = poseSorted.length;
  const poseLatencyMeanMs = poseLatencySampleCount > 0 ? meanOf(poseSorted) : null;
  const poseLatencyP50Ms = percentileSorted(poseSorted, 0.50);
  const poseLatencyP95Ms = percentileSorted(poseSorted, 0.95);
  const poseLatencyMaxMs = poseLatencySampleCount > 0 ? poseSorted[poseLatencySampleCount - 1] : null;

  const meanSortMs = sortList.length > 0 ? meanOf(sortList) : 0;
  const p95SortMs = sortSorted.length > 0 ? percentileSorted(sortSorted, 0.95) : 0;
  const meanUploadOrderMs = uploadList.length > 0 ? meanOf(uploadList) : 0;
  const p95UploadOrderMs = uploadSorted.length > 0 ? percentileSorted(uploadSorted, 0.95) : 0;
  const meanDrawMs = drawList.length > 0 ? meanOf(drawList) : 0;
  const p95DrawMs = drawSorted.length > 0 ? percentileSorted(drawSorted, 0.95) : 0;
  const meanDistortMs = distortList.length > 0 ? meanOf(distortList) : 0;
  const p95DistortMs = distortSorted.length > 0 ? percentileSorted(distortSorted, 0.95) : 0;
  const meanSplatsDrawn = splatsList.length > 0 ? meanOf(splatsList) : 0;
  const meanScannedCount = scannedList.length > 0 ? meanOf(scannedList) : 0;
  const meanVisibleCount = visibleList.length > 0 ? meanOf(visibleList) : 0;
  const meanResolutionScale = resScaleList.length > 0 ? meanOf(resScaleList) : 1;

  const bottleneck = {
    meanSortMs: roundNum(meanSortMs, 3),
    p95SortMs: roundNum(p95SortMs, 3),
    meanUploadOrderMs: roundNum(meanUploadOrderMs, 3),
    p95UploadOrderMs: roundNum(p95UploadOrderMs, 3),
    meanDrawMs: roundNum(meanDrawMs, 3),
    p95DrawMs: roundNum(p95DrawMs, 3),
    meanDistortMs: roundNum(meanDistortMs, 3),
    p95DistortMs: roundNum(p95DistortMs, 3),
    meanSplatsDrawn: Math.round(meanSplatsDrawn),
    meanScannedCount: Math.round(meanScannedCount),
    meanVisibleCount: Math.round(meanVisibleCount),
    meanResolutionScale: roundNum(meanResolutionScale, 3),
    primaryBottleneck: classifyPrimaryBottleneck({
      meanSortMs,
      meanUploadOrderMs,
      meanDrawMs,
      meanDistortMs
    })
  };

  const sbsP50Pass = p50FrameMs !== null && p50FrameMs <= GATE_THRESHOLDS.sbsP50MaxMs;
  const sbsP95Pass = p95FrameMs !== null && p95FrameMs <= GATE_THRESHOLDS.sbsP95MaxMs;
  const dropRatePass = frameCount > 0 && droppedFramePct < GATE_THRESHOLDS.dropRateMaxPct;
  const monoFpsPass = frameCount > 0 && meanFps >= GATE_THRESHOLDS.monoFpsMin;
  const monoFps60Pass = frameCount > 0 && meanFps >= GATE_THRESHOLDS.monoFpsTarget;
  const poseLatencyEvaluated = poseLatencySampleCount > 0;
  const poseLatencyPass = poseLatencyEvaluated
    ? poseLatencyP95Ms <= GATE_THRESHOLDS.poseLatencyP95MaxMs
    : null;
  const atwDisplayP95Pass = p95FrameMs !== null && p95FrameMs <= GATE_THRESHOLDS.atwDisplayP95MaxMs;
  const atwContentFpsPass = frameCount > 0 && contentFps >= GATE_THRESHOLDS.atwContentFpsMin;

  let overallPass;
  if (atwEnabled) {
    overallPass = Boolean(
      atwDisplayP95Pass &&
      atwContentFpsPass &&
      dropRatePass &&
      poseLatencyPass !== false &&
      avSyncPass !== false
    );
  } else {
    overallPass = mode === 'mono'
      ? Boolean(monoFpsPass && dropRatePass && poseLatencyPass !== false && avSyncPass !== false)
      : Boolean(sbsP50Pass && sbsP95Pass && dropRatePass && poseLatencyPass !== false && avSyncPass !== false);
  }

  const gates = {
    sbsP50Pass,
    sbsP95Pass,
    dropRatePass,
    monoFpsPass,
    monoFps60Pass,
    poseLatencyEvaluated,
    poseLatencyPass,
    atwDisplayP95Pass,
    atwContentFpsPass,
    avSyncEvaluated,
    avSyncPass,
    overallPass
  };

  return {
    frameCount,
    durationMs: roundNum(durationMs, 2),
    durationSec: roundNum(durationSec, 3),
    meanFps: roundNum(meanFps, 2),
    meanFrameMs: roundNum(meanFrameMs, 3),
    p50FrameMs: roundNum(p50FrameMs, 3),
    p95FrameMs: roundNum(p95FrameMs, 3),
    p99FrameMs: roundNum(p99FrameMs, 3),
    maxFrameMs: roundNum(maxFrameMs, 3),
    droppedFrames,
    droppedFramePct: roundNum(droppedFramePct, 3),
    atwEnabled,
    displayFrameCount,
    displayFps: roundNum(displayFps, 2),
    displayP50Ms: roundNum(displayP50Ms, 3),
    displayP95Ms: roundNum(displayP95Ms, 3),
    atwWarpedDegP95: roundNum(atwWarpedDegP95, 3),
    atwWarpedDegMax: roundNum(atwWarpedDegMax, 3),
    contentFrameCount,
    contentFps: roundNum(contentFps, 2),
    contentMeanMs: roundNum(contentMeanMs, 3),
    contentP50Ms: roundNum(contentP50Ms, 3),
    contentP95Ms: roundNum(contentP95Ms, 3),
    avSyncSampleCount,
    avSyncMeanMs: roundNum(avSyncMeanMs, 3),
    avSyncP50Ms: roundNum(avSyncP50Ms, 3),
    avSyncP95Ms: roundNum(avSyncP95Ms, 3),
    avSyncMaxMs: roundNum(avSyncMaxMs, 3),
    avSyncEvaluated,
    avSyncPass,
    poseLatencySampleCount,
    poseLatencyMeanMs: roundNum(poseLatencyMeanMs, 3),
    poseLatencyP50Ms: roundNum(poseLatencyP50Ms, 3),
    poseLatencyP95Ms: roundNum(poseLatencyP95Ms, 3),
    poseLatencyMaxMs: roundNum(poseLatencyMaxMs, 3),
    bottleneck,
    gates
  };
}

export class EvidenceRecorder {
  static pickSupportedMimeType() {
    if (typeof MediaRecorder === 'undefined') {
      return '';
    }
    const hasCheck = typeof MediaRecorder.isTypeSupported === 'function';
    if (!hasCheck) {
      return '';
    }
    for (let i = 0; i < SUPPORTED_MIME_CANDIDATES.length; i++) {
      const candidate = SUPPORTED_MIME_CANDIDATES[i];
      if (candidate === '') {
        return '';
      }
      try {
        if (MediaRecorder.isTypeSupported(candidate)) {
          return candidate;
        }
      } catch (_) {
        // Ignore unsupported / invalid MIME exceptions on older WebViews
      }
    }
    return '';
  }

  constructor(options) {
    const opts = options || {};
    this._canvas = opts.canvas || null;
    this._getFrameStats = typeof opts.getFrameStats === 'function' ? opts.getFrameStats : null;
    this._getPoseSample = typeof opts.getPoseSample === 'function' ? opts.getPoseSample : null;
    this._getDeviceInfo = typeof opts.getDeviceInfo === 'function' ? opts.getDeviceInfo : null;
    this._getSceneInfo = typeof opts.getSceneInfo === 'function' ? opts.getSceneInfo : null;
    this._getServerUrl = typeof opts.getServerUrl === 'function' ? opts.getServerUrl : null;

    this._recording = false;
    this._frames = [];
    this._poseTrace = [];
    this._tierEvents = [];
    this._chunks = [];
    this._mediaRecorder = null;
    this._stream = null;
    this._autoStopTimer = null;
    this._stopPromise = null;
    this._startedAt = 0;
    this._startedPerfMs = 0;
    this._startedIso = null;
    this._firstFrameTMs = null;
    this._lastTierId = null;
    this._mimeType = '';
    this._videoSupported = false;
    this._videoError = null;
    this._options = {};
    this._lastResult = null;
    this._lastStreamingStats = null;
    this._streamUploadSamples = [];
  }

  isRecording() {
    return Boolean(this._recording);
  }

  start(options) {
    const opts = options || {};
    if (this._recording) {
      return {
        ok: false,
        error: 'Recording already in progress',
        mimeType: this._mimeType,
        startedAt: this._startedAt,
        videoSupported: this._videoSupported
      };
    }

    const durationSec = Math.max(0, toFiniteNumber(opts.durationSec, 0));
    const label = String(opts.label || 'session');
    const mode = String(opts.mode || 'sbs');
    const fps = Math.max(1, Math.min(120, toFiniteNumber(opts.fps, 30)));
    const videoBitsPerSecond = Math.max(250000, toFiniteNumber(opts.videoBitsPerSecond, 4000000));
    const onAutoStop = typeof opts.onAutoStop === 'function' ? opts.onAutoStop : null;

    this._frames = [];
    this._poseTrace = [];
    this._tierEvents = [];
    this._chunks = [];
    this._mediaRecorder = null;
    this._stream = null;
    this._stopPromise = null;
    this._firstFrameTMs = null;
    this._lastTierId = null;
    this._mimeType = '';
    this._videoSupported = false;
    this._videoError = null;
    this._lastResult = null;
    this._lastStreamingStats = null;
    this._streamUploadSamples = [];

    this._startedAt = Date.now();
    this._startedPerfMs = nowPerfMs();
    this._startedIso = new Date(this._startedAt).toISOString();
    this._options = { durationSec, label, mode, fps, videoBitsPerSecond, onAutoStop };
    this._recording = true;

    const canvas = opts.canvas || this._canvas;
    const captureVideo = opts.recordVideo !== false;
    if (captureVideo && canvas && typeof canvas.captureStream === 'function' && typeof MediaRecorder !== 'undefined') {
      try {
        const pickedMime = EvidenceRecorder.pickSupportedMimeType();
        const stream = canvas.captureStream(fps);
        this._stream = stream;

        let mr = null;
        if (pickedMime) {
          try {
            mr = new MediaRecorder(stream, {
              mimeType: pickedMime,
              videoBitsPerSecond
            });
          } catch (_) {
            mr = null;
          }
        }
        if (!mr) {
          try {
            mr = new MediaRecorder(stream, { videoBitsPerSecond });
          } catch (_) {
            mr = new MediaRecorder(stream);
          }
        }

        const self = this;
        mr.ondataavailable = function (ev) {
          if (ev && ev.data && ev.data.size > 0) {
            self._chunks.push(ev.data);
          }
        };
        mr.onerror = function (ev) {
          const msg = ev && ev.error && ev.error.message ? ev.error.message : 'MediaRecorder error';
          self._videoError = msg;
        };

        try {
          mr.start(250);
        } catch (_) {
          mr.start();
        }

        this._mediaRecorder = mr;
        this._mimeType = String(mr.mimeType || pickedMime || '');
        this._videoSupported = true;
      } catch (err) {
        this._videoSupported = false;
        this._mimeType = '';
        this._videoError = err && err.message ? err.message : String(err);
        this._stopStreamTracks();
        this._mediaRecorder = null;
      }
    } else {
      this._videoSupported = false;
      this._mimeType = '';
    }

    if (durationSec > 0) {
      const self = this;
      this._autoStopTimer = setTimeout(function () {
        if (!self._recording) return;
        self.stop().then(function (result) {
          if (onAutoStop) {
            try { onAutoStop(result); } catch (_) {}
          }
        }).catch(function () {});
      }, Math.round(durationSec * 1000));
      if (this._autoStopTimer && typeof this._autoStopTimer.unref === 'function') {
        this._autoStopTimer.unref();
      }
    }

    return {
      ok: true,
      mimeType: this._mimeType,
      startedAt: this._startedAt,
      videoSupported: this._videoSupported
    };
  }

  _stopStreamTracks() {
    if (this._stream && typeof this._stream.getTracks === 'function') {
      try {
        const tracks = this._stream.getTracks();
        for (let i = 0; i < tracks.length; i++) {
          if (tracks[i] && typeof tracks[i].stop === 'function') {
            tracks[i].stop();
          }
        }
      } catch (_) {}
    }
    this._stream = null;
  }

  onFrame(frameSample) {
    if (!this._recording) return;
    const raw = frameSample && typeof frameSample === 'object' ? frameSample : {};
    const extraStats = this._getFrameStats ? (this._getFrameStats() || {}) : {};
    const extraPose = this._getPoseSample ? (this._getPoseSample() || {}) : {};

    const tMs = toFiniteNumber(raw.tMs, toFiniteNumber(extraStats.tMs, nowPerfMs()));
    if (this._firstFrameTMs === null) {
      this._firstFrameTMs = tMs;
    }
    const relMs = roundNum(tMs - this._firstFrameTMs, 3);
    const dtMs = toFiniteNumber(raw.dtMs, toFiniteNumber(extraStats.dtMs, null));
    const fps = toFiniteNumber(
      raw.fps,
      toFiniteNumber(extraStats.fps, dtMs && dtMs > 0 ? 1000 / dtMs : null)
    );

    const sortMs = toFiniteNumber(raw.sortMs, toFiniteNumber(extraStats.sortMs, 0));
    const scannedCount = toFiniteNumber(raw.scannedCount, toFiniteNumber(extraStats.scannedCount, 0));
    const visibleCount = toFiniteNumber(raw.visibleCount, toFiniteNumber(extraStats.visibleCount, 0));
    const uploadOrderMs = toFiniteNumber(raw.uploadOrderMs, toFiniteNumber(extraStats.uploadOrderMs, 0));
    const drawMs = toFiniteNumber(raw.drawMs, toFiniteNumber(extraStats.drawMs, 0));
    const distortMs = toFiniteNumber(raw.distortMs, toFiniteNumber(extraStats.distortMs, 0));
    const splatsDrawn = toFiniteNumber(raw.splatsDrawn, toFiniteNumber(extraStats.splatsDrawn, 0));
    const poseLatencyMs = toFiniteNumber(
      raw.poseLatencyMs,
      toFiniteNumber(extraPose.poseLatencyMs, toFiniteNumber(extraStats.poseLatencyMs, null))
    );
    const resolutionScale = toFiniteNumber(raw.resolutionScale, toFiniteNumber(extraStats.resolutionScale, 1));
    const tierId = raw.tierId !== undefined ? raw.tierId : (extraStats.tierId !== undefined ? extraStats.tierId : null);
    const dropped = raw.dropped !== undefined
      ? Boolean(raw.dropped)
      : (dtMs !== null && dtMs > GATE_THRESHOLDS.dropFrameThresholdMs);
    const mode = String(raw.mode || extraStats.mode || this._options.mode || 'sbs');
    const playing = raw.playing !== undefined ? Boolean(raw.playing) : Boolean(extraStats.playing);
    const timelineTime = toFiniteNumber(raw.timelineTime, toFiniteNumber(extraStats.timelineTime, null));
    const cameraYawDeg = toFiniteNumber(raw.cameraYawDeg, toFiniteNumber(extraStats.cameraYawDeg, null));
    const cameraPitchDeg = toFiniteNumber(raw.cameraPitchDeg, toFiniteNumber(extraStats.cameraPitchDeg, null));
    const cameraDist = toFiniteNumber(raw.cameraDist, toFiniteNumber(extraStats.cameraDist, null));
    const boundaryStress = toFiniteNumber(raw.boundaryStress, toFiniteNumber(extraStats.boundaryStress, 0));

    // ATW Display/Content split & A/V Sync telemetry
    const isContentFrame = raw.isContentFrame !== undefined
      ? Boolean(raw.isContentFrame)
      : (extraStats.isContentFrame !== undefined ? Boolean(extraStats.isContentFrame) : true);
    const contentDtMs = toFiniteNumber(raw.contentDtMs, toFiniteNumber(extraStats.contentDtMs, null));
    const atwEnabled = raw.atwEnabled !== undefined
      ? Boolean(raw.atwEnabled)
      : Boolean(extraStats.atwEnabled);
    const atwAngleDeg = toFiniteNumber(raw.atwAngleDeg, toFiniteNumber(extraStats.atwAngleDeg, null));
    const audioStatus = raw.audioStatus !== undefined && raw.audioStatus !== null
      ? String(raw.audioStatus)
      : (extraStats.audioStatus !== undefined && extraStats.audioStatus !== null ? String(extraStats.audioStatus) : null);
    const audioTimeSec = toFiniteNumber(raw.audioTimeSec, toFiniteNumber(extraStats.audioTimeSec, null));
    const renderTimeSec = toFiniteNumber(raw.renderTimeSec, toFiniteNumber(extraStats.renderTimeSec, null));
    let avSyncDeltaMs = toFiniteNumber(raw.avSyncDeltaMs, toFiniteNumber(extraStats.avSyncDeltaMs, null));
    if (avSyncDeltaMs === null && audioStatus === 'playing' && audioTimeSec !== null && renderTimeSec !== null) {
      avSyncDeltaMs = Math.abs(audioTimeSec - renderTimeSec) * 1000;
    }

    const poseSource = raw.poseSource || extraPose.poseSource || extraPose.source || null;
    const trackingState = raw.trackingState || extraPose.trackingState || null;
    const posePosition = cloneVecOrNull(raw.posePosition || extraPose.posePosition || extraPose.position || extraPose.eyePose);
    const poseOrientation = cloneVecOrNull(raw.poseOrientation || extraPose.poseOrientation || extraPose.orientation);

    const streamUploadMs = toFiniteNumber(raw.streamUploadMs, toFiniteNumber(extraStats.streamUploadMs, null));
    const gpuFrameIndex = toFiniteNumber(raw.gpuFrameIndex, toFiniteNumber(extraStats.gpuFrameIndex, null));
    const streamObj = raw.streaming && typeof raw.streaming === 'object'
      ? raw.streaming
      : (extraStats.streaming && typeof extraStats.streaming === 'object' ? extraStats.streaming : null);
    if (streamObj) {
      this._lastStreamingStats = streamObj;
    }
    if (streamUploadMs !== null && streamUploadMs >= 0) {
      this._streamUploadSamples.push(streamUploadMs);
    }

    const frameEntry = {
      tMs: roundNum(tMs, 3),
      relMs,
      dtMs: dtMs !== null ? roundNum(dtMs, 3) : null,
      fps: fps !== null ? roundNum(fps, 2) : null,
      isContentFrame,
      contentDtMs: contentDtMs !== null ? roundNum(contentDtMs, 3) : null,
      atwEnabled,
      atwAngleDeg: atwAngleDeg !== null ? roundNum(atwAngleDeg, 3) : null,
      avSyncDeltaMs: avSyncDeltaMs !== null ? roundNum(avSyncDeltaMs, 3) : null,
      audioStatus,
      audioTimeSec: audioTimeSec !== null ? roundNum(audioTimeSec, 4) : null,
      renderTimeSec: renderTimeSec !== null ? roundNum(renderTimeSec, 4) : null,
      sortMs: roundNum(sortMs, 3),
      scannedCount: Math.round(scannedCount),
      visibleCount: Math.round(visibleCount),
      uploadOrderMs: roundNum(uploadOrderMs, 3),
      drawMs: roundNum(drawMs, 3),
      distortMs: roundNum(distortMs, 3),
      splatsDrawn: Math.round(splatsDrawn),
      poseLatencyMs: poseLatencyMs !== null ? roundNum(poseLatencyMs, 3) : null,
      resolutionScale: roundNum(resolutionScale, 3),
      tierId,
      dropped,
      mode,
      playing,
      timelineTime: timelineTime !== null ? roundNum(timelineTime, 4) : null,
      cameraYawDeg: cameraYawDeg !== null ? roundNum(cameraYawDeg, 3) : null,
      cameraPitchDeg: cameraPitchDeg !== null ? roundNum(cameraPitchDeg, 3) : null,
      cameraDist: cameraDist !== null ? roundNum(cameraDist, 4) : null,
      boundaryStress: roundNum(boundaryStress, 4),
      ...(gpuFrameIndex !== null ? { gpuFrameIndex: Math.round(gpuFrameIndex) } : {}),
      ...(streamUploadMs !== null ? { streamUploadMs: roundNum(streamUploadMs, 3) } : {})
    };
    this._frames.push(frameEntry);

    if (tierId !== null && tierId !== this._lastTierId) {
      if (this._lastTierId !== null) {
        this._tierEvents.push({
          tMs: frameEntry.tMs,
          relMs: frameEntry.relMs,
          frameIndex: this._frames.length - 1,
          fromTier: this._lastTierId,
          toTier: tierId,
          resolutionScale: frameEntry.resolutionScale
        });
      }
      this._lastTierId = tierId;
    }

    this._poseTrace.push({
      tMs: frameEntry.tMs,
      relMs: frameEntry.relMs,
      mode,
      playing,
      poseSource,
      trackingState,
      poseLatencyMs: frameEntry.poseLatencyMs,
      posePosition,
      poseOrientation,
      cameraYawDeg: frameEntry.cameraYawDeg,
      cameraPitchDeg: frameEntry.cameraPitchDeg,
      cameraDist: frameEntry.cameraDist,
      boundaryStress: frameEntry.boundaryStress
    });
  }

  async stop() {
    if (this._autoStopTimer) {
      clearTimeout(this._autoStopTimer);
      this._autoStopTimer = null;
    }
    if (this._stopPromise) {
      return this._stopPromise;
    }
    if (!this._recording && this._lastResult) {
      return this._lastResult;
    }

    this._recording = false;
    const endedAt = Date.now();
    const endedIso = new Date(endedAt).toISOString();
    const wallDurationMs = Math.max(0, nowPerfMs() - this._startedPerfMs);

    const self = this;
    this._stopPromise = (async function () {
      const mr = self._mediaRecorder;
      self._mediaRecorder = null;

      if (mr && mr.state && mr.state !== 'inactive') {
        await new Promise(function (resolve) {
          let done = false;
          const finish = function () {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, 2500);
          if (typeof timer.unref === 'function') timer.unref();

          const prevOnStop = mr.onstop;
          mr.onstop = function (ev) {
            if (typeof prevOnStop === 'function') {
              try { prevOnStop(ev); } catch (_) {}
            }
            finish();
          };
          try {
            if (typeof mr.requestData === 'function') {
              try { mr.requestData(); } catch (_) {}
            }
            mr.stop();
          } catch (_) {
            finish();
          }
        });
      }

      self._stopStreamTracks();

      const finalMime = String((mr && mr.mimeType) || self._mimeType || '');
      let blob = null;
      if (self._chunks.length > 0 && typeof Blob !== 'undefined') {
        blob = new Blob(self._chunks, { type: finalMime || 'video/webm' });
      }

      const computed = computeRecordingStats(self._frames, {
        mode: self._options.mode,
        wallDurationMs
      });

      const deviceInfo = self._getDeviceInfo ? (self._getDeviceInfo() || {}) : {};
      const sceneInfo = self._getSceneInfo ? (self._getSceneInfo() || {}) : {};
      const streamingSummary =
        (sceneInfo && sceneInfo.streaming && typeof sceneInfo.streaming === 'object' ? sceneInfo.streaming : null) ||
        self._lastStreamingStats ||
        null;
      const streamUploadSorted = self._streamUploadSamples.slice().sort(function (a, b) { return a - b; });
      const streamingPayload = streamingSummary
        ? {
            ...streamingSummary,
            ...(streamUploadSorted.length > 0
              ? {
                  meanStreamUploadMs: roundNum(meanOf(streamUploadSorted), 3),
                  p95StreamUploadMs: roundNum(percentileSorted(streamUploadSorted, 0.95), 3)
                }
              : {})
          }
        : null;

      const summary = {
        label: self._options.label || 'session',
        mode: self._options.mode || 'sbs',
        startedAt: self._startedIso,
        endedAt: endedIso,
        durationMs: computed.durationMs,
        durationSec: computed.durationSec,
        frameCount: computed.frameCount,
        meanFps: computed.meanFps,
        meanFrameMs: computed.meanFrameMs,
        p50FrameMs: computed.p50FrameMs,
        p95FrameMs: computed.p95FrameMs,
        p99FrameMs: computed.p99FrameMs,
        maxFrameMs: computed.maxFrameMs,
        droppedFrames: computed.droppedFrames,
        droppedFramePct: computed.droppedFramePct,
        atwEnabled: computed.atwEnabled,
        displayFrameCount: computed.displayFrameCount,
        displayFps: computed.displayFps,
        displayP50Ms: computed.displayP50Ms,
        displayP95Ms: computed.displayP95Ms,
        atwWarpedDegP95: computed.atwWarpedDegP95,
        atwWarpedDegMax: computed.atwWarpedDegMax,
        contentFrameCount: computed.contentFrameCount,
        contentFps: computed.contentFps,
        contentMeanMs: computed.contentMeanMs,
        contentP50Ms: computed.contentP50Ms,
        contentP95Ms: computed.contentP95Ms,
        avSyncSampleCount: computed.avSyncSampleCount,
        avSyncMeanMs: computed.avSyncMeanMs,
        avSyncP50Ms: computed.avSyncP50Ms,
        avSyncP95Ms: computed.avSyncP95Ms,
        avSyncMaxMs: computed.avSyncMaxMs,
        avSyncEvaluated: computed.avSyncEvaluated,
        avSyncPass: computed.avSyncPass,
        poseLatencySampleCount: computed.poseLatencySampleCount,
        poseLatencyMeanMs: computed.poseLatencyMeanMs,
        poseLatencyP50Ms: computed.poseLatencyP50Ms,
        poseLatencyP95Ms: computed.poseLatencyP95Ms,
        poseLatencyMaxMs: computed.poseLatencyMaxMs,
        videoSupported: self._videoSupported,
        videoMimeType: finalMime || null,
        videoBytes: blob ? blob.size : 0,
        videoError: self._videoError,
        tierEventsCount: Math.max(self._tierEvents.length, Array.isArray(deviceInfo.tierEvents) ? deviceInfo.tierEvents.length : 0),
        bottleneck: computed.bottleneck,
        gates: computed.gates,
        deviceInfo,
        sceneInfo,
        ...(streamingPayload ? { streaming: streamingPayload } : {})
      };

      const metrics = {
        stats: computed,
        tierEvents: self._tierEvents.slice(),
        frames: self._frames.slice()
      };

      const result = {
        blob,
        mimeType: finalMime,
        durationMs: computed.durationMs,
        metrics,
        poseTrace: self._poseTrace.slice(),
        summary,
        bottleneck: computed.bottleneck
      };
      self._lastResult = result;
      return result;
    })();

    return this._stopPromise;
  }

  async upload(recordingResult, options) {
    const rec = recordingResult || this._lastResult;
    if (!rec) {
      return { ok: false, error: 'No recording result to upload' };
    }
    const opts = options || {};
    let baseUrl = String(
      opts.serverUrl ||
      (this._getServerUrl ? this._getServerUrl() : '') ||
      (typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : '')
    ).trim();
    baseUrl = baseUrl.replace(/\/+$/, '');

    const endpoint = baseUrl ? (baseUrl + '/api/client/evidence') : '/api/client/evidence';
    const deviceInfo = (rec.summary && rec.summary.deviceInfo) || (this._getDeviceInfo ? this._getDeviceInfo() : {}) || {};
    const sceneInfo = (rec.summary && rec.summary.sceneInfo) || (this._getSceneInfo ? this._getSceneInfo() : {}) || {};

    let videoBase64 = '';
    if (rec.blob && rec.blob.size > 0) {
      videoBase64 = await blobToBase64Chunked(rec.blob);
    }

    const screenshots = [];
    if (Array.isArray(opts.extraScreenshots)) {
      for (let i = 0; i < opts.extraScreenshots.length; i++) {
        const item = opts.extraScreenshots[i];
        if (!item) continue;
        let pngBase64 = item.pngBase64 || '';
        if (!pngBase64 && item.dataUrl) {
          pngBase64 = String(item.dataUrl).replace(/^data:image\/png;base64,/i, '');
        }
        if (!pngBase64 && item.blob) {
          pngBase64 = await blobToBase64Chunked(item.blob);
        }
        if (pngBase64) {
          screenshots.push({
            name: String(item.name || item.label || ('shot_' + (i + 1))),
            label: String(item.label || item.name || ('shot_' + (i + 1))),
            pngBase64
          });
        }
      }
    }

    const payload = {
      deviceName: String(opts.deviceName || deviceInfo.deviceName || deviceInfo.platform || 'browser_client'),
      label: String(opts.label || (rec.summary && rec.summary.label) || 'session'),
      kind: 'recording',
      metrics: rec.metrics,
      poseTrace: rec.poseTrace,
      summary: rec.summary,
      bottleneck: rec.bottleneck,
      deviceInfo,
      sceneInfo,
      videoBase64: videoBase64 || undefined,
      videoMimeType: rec.mimeType || (rec.blob && rec.blob.type) || undefined,
      screenshots
    };

    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const text = await resp.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : {};
      } catch (_) {
        data = { ok: false, error: text || ('HTTP ' + resp.status) };
      }
      if (!resp.ok || !data.ok) {
        return {
          ok: false,
          status: resp.status,
          error: data.error || ('Upload failed with HTTP ' + resp.status),
          evidenceDir: data.evidenceDir || data.dirPath || null,
          reportUrl: data.reportUrl || null
        };
      }
      return {
        ok: true,
        evidenceDir: data.evidenceDir || data.dirPath || null,
        dirPath: data.dirPath || data.evidenceDir || null,
        relativeDir: data.relativeDir || null,
        reportPath: data.reportPath || null,
        reportUrl: data.reportUrl || null,
        error: null
      };
    } catch (err) {
      return {
        ok: false,
        evidenceDir: null,
        reportUrl: null,
        error: err && err.message ? err.message : String(err)
      };
    }
  }
}

export default EvidenceRecorder;
