/**
 * Background Web Worker for zero-main-thread `.fgs` fetching, decoding, and sorter-buffer prep
 * (`client/src/scene/fgsDecodeWorker.js`).
 *
 * Offloads HTTP arrayBuffer reception, FGS v1/v2 binary unpacking, quaternion->covariance math,
 * IEEE-754 FP16 packing, and sorter buffer cloning completely off the browser UI/RAF thread,
 * returning all TypedArray buffers zero-copy via Transferable lists.
 */

import { buildDecodeTables, decodeFgsFrame } from "./frameStreamManager.js";

let decodeTables = null;
let halfFloatCovariance = false;
let covScale = 256.0;
let bufferCapacity = 0;
const activeAborts = new Map();

function makeAbortError(message = "Aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

async function fetchBuffer(url, signal) {
  const init = { credentials: "same-origin" };
  if (signal) init.signal = signal;
  const resp = await fetch(url, init);
  if (!resp || !resp.ok) {
    throw new Error(`HTTP ${resp ? resp.status : "ERR"} fetching ${url}`);
  }
  return resp.arrayBuffer();
}

self.onmessage = async ({ data }) => {
  if (!data || typeof data !== "object") return;

  if (data.type === "ping") {
    self.postMessage({ type: "pong" });
    return;
  }

  if (data.type === "init") {
    try {
      decodeTables = buildDecodeTables(data.manifest);
      halfFloatCovariance = Boolean(data.halfFloatCovariance);
      covScale =
        Number.isFinite(Number(data.covScale)) && Number(data.covScale) > 0
          ? Number(data.covScale)
          : 256.0;
      bufferCapacity = Math.max(0, Math.floor(Number(data.bufferCapacity) || 0));
      self.postMessage({ type: "ready" });
    } catch (err) {
      self.postMessage({
        type: "init_error",
        message: err?.message || String(err),
      });
    }
    return;
  }

  if (data.type === "abort") {
    const ctrl = activeAborts.get(data.jobId);
    if (ctrl) {
      activeAborts.delete(data.jobId);
      try {
        ctrl.abort();
      } catch (_) {}
    }
    return;
  }

  if (data.type === "load" || data.type === "decode_raw") {
    const jobId = data.jobId;
    const isRawDecode = data.type === "decode_raw";
    const abortCtrl = new AbortController();
    activeAborts.set(jobId, abortCtrl);
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();

    try {
      if (!decodeTables) {
        throw new Error("fgsDecodeWorker is not initialized.");
      }
      let baseBuf = null;
      let detailBuf = null;
      let rawScratchBuf = null;
      let bytesFetched = 0;
      if (isRawDecode) {
        rawScratchBuf = data.baseBuf || null;
        detailBuf = data.detailBuf || null;
        if (!rawScratchBuf) {
          throw new Error("decode_raw requires baseBuf ArrayBuffer.");
        }
        const byteLen = Number(data.baseByteLength) || rawScratchBuf.byteLength;
        baseBuf = new Uint8Array(rawScratchBuf, 0, Math.min(byteLen, rawScratchBuf.byteLength));
      } else {
        [baseBuf, detailBuf] = await Promise.all([
          fetchBuffer(data.baseUrl, abortCtrl.signal),
          data.detailUrl ? fetchBuffer(data.detailUrl, abortCtrl.signal) : Promise.resolve(null),
        ]);
        if (abortCtrl.signal.aborted) {
          throw makeAbortError();
        }
        bytesFetched = baseBuf.byteLength + (detailBuf ? detailBuf.byteLength : 0);
      }

      const tDec = typeof performance !== "undefined" ? performance.now() : Date.now();
      const frame = decodeFgsFrame(baseBuf, detailBuf, decodeTables, {
        halfFloatCovariance,
        covScale,
        reuseBuffers: data.reuseBuffers || null,
        bufferCapacity,
      });
      const decodeMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - tDec;

      if (abortCtrl.signal.aborted) {
        throw makeAbortError();
      }

      // Build independent sorter-worker copies OFF the main thread (reusing pooled ArrayBuffers when available!)
      let sortPos = null;
      let sortAlpha = null;
      let sortRadius = null;
      if (data.buildSorterBuffers) {
        const rs = data.reuseSorterBuffers && typeof data.reuseSorterBuffers === "object"
          ? data.reuseSorterBuffers
          : null;
        const cap = Math.max(frame.count, bufferCapacity);
        sortPos =
          rs?.positionTime instanceof ArrayBuffer && rs.positionTime.byteLength >= frame.positionTime.byteLength
            ? new Float32Array(rs.positionTime, 0, frame.positionTime.length)
            : new Float32Array(new ArrayBuffer(cap * 16), 0, frame.positionTime.length);
        sortPos.set(frame.positionTime);
        sortAlpha =
          rs?.alpha instanceof ArrayBuffer && rs.alpha.byteLength >= frame.alpha.byteLength
            ? new Float32Array(rs.alpha, 0, frame.alpha.length)
            : new Float32Array(new ArrayBuffer(cap * 4), 0, frame.alpha.length);
        sortAlpha.set(frame.alpha);
        if (frame.splatRadius) {
          sortRadius =
            rs?.splatRadius instanceof ArrayBuffer && rs.splatRadius.byteLength >= frame.splatRadius.byteLength
              ? new Float32Array(rs.splatRadius, 0, frame.splatRadius.length)
              : new Float32Array(new ArrayBuffer(cap * 4), 0, frame.splatRadius.length);
          sortRadius.set(frame.splatRadius);
        }
        frame._sorterPayload = {
          positionTime: sortPos,
          alpha: sortAlpha,
          splatRadius: sortRadius,
        };
      }

      const transferables = [
        frame.positionTime.buffer,
        frame.covarianceA.buffer,
        frame.covarianceB.buffer,
        frame.shDc.buffer,
        frame.alpha.buffer,
        frame.splatRadius.buffer,
      ];
      if (sortPos) transferables.push(sortPos.buffer);
      if (sortAlpha) transferables.push(sortAlpha.buffer);
      if (sortRadius) transferables.push(sortRadius.buffer);
      if (rawScratchBuf instanceof ArrayBuffer && rawScratchBuf.byteLength > 0) {
        transferables.push(rawScratchBuf);
      }

      const totalMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
      self.postMessage(
        {
          type: "frame",
          jobId,
          frame,
          returnedRawScratchBuf: rawScratchBuf,
          bytesFetched,
          fromNetwork: !isRawDecode,
          decodeMs,
          totalMs,
        },
        transferables,
      );
    } catch (err) {
      const aborted =
        abortCtrl.signal.aborted || err?.name === "AbortError";
      self.postMessage({
        type: "error",
        jobId,
        aborted,
        message: err?.message || String(err),
      });
    } finally {
      if (activeAborts.get(jobId) === abortCtrl) {
        activeAborts.delete(jobId);
      }
    }
  }
};
