import { createSorter, sortVisibleWithStats } from "./sort.js";

let sorter = null;
let streamWorkspace = null;
const streamFrames = new Map();
let streamOpacityFloor = 0;

function createStreamWorkspace(maxPoints) {
  const cap = Math.max(1, Math.floor(Number(maxPoints) || 1));
  return {
    support: null,
    index: null,
    depths: new Float32Array(cap),
    ids: new Uint32Array(cap),
    scores: new Float32Array(cap),
    impKeys: new Uint8Array(cap),
    impBins: new Uint32Array(256),
    keys: new Uint16Array(cap),
    bins: new Uint32Array(65536),
    maxPoints: cap,
  };
}

self.onmessage = ({ data }) => {
  try {
    if (!data || typeof data !== "object") return;
    if (data.type === "ping") {
      self.postMessage({ type: "pong" });
      return;
    }
    if (data.type === "stream_init") {
      sorter = null;
      streamFrames.clear();
      streamOpacityFloor = Number(data.opacityFloor) || 0;
      streamWorkspace = createStreamWorkspace(data.maxPoints);
      if (data.ack) {
        self.postMessage({
          type: "stream_ready",
          maxPoints: streamWorkspace.maxPoints,
        });
      }
      return;
    }
    if (data.type === "stream_put_frame") {
      const count = Number(data.count ?? data.alpha?.length ?? 0) || 0;
      if (!streamWorkspace || count > streamWorkspace.maxPoints) {
        streamWorkspace = createStreamWorkspace(
          Math.max(count, streamWorkspace?.maxPoints || 1),
        );
      }
      streamFrames.set(data.frameIndex, {
        positionTime: data.positionTime,
        velocityDuration: null,
        alpha: data.alpha,
        splatRadius: data.splatRadius || null,
        count,
        baseCount: Number(data.baseCount ?? count) || count,
        useVelocity: false,
        opacityFloor: streamOpacityFloor,
        timelineMode: 2,
      });
      return;
    }
    if (data.type === "stream_evict_frame") {
      const evicted = streamFrames.get(data.frameIndex);
      streamFrames.delete(data.frameIndex);
      if (
        evicted &&
        evicted.positionTime?.buffer instanceof ArrayBuffer &&
        evicted.positionTime.buffer.byteLength > 0 &&
        evicted.alpha?.buffer instanceof ArrayBuffer &&
        evicted.alpha.buffer.byteLength > 0
      ) {
        const bufs = [evicted.positionTime.buffer, evicted.alpha.buffer];
        const radBuf =
          evicted.splatRadius?.buffer instanceof ArrayBuffer &&
          evicted.splatRadius.buffer.byteLength > 0
            ? evicted.splatRadius.buffer
            : null;
        if (radBuf) bufs.push(radBuf);
        self.postMessage(
          {
            type: "stream_recycled",
            frameIndex: data.frameIndex,
            buffers: {
              positionTime: evicted.positionTime.buffer,
              alpha: evicted.alpha.buffer,
              splatRadius: radBuf,
            },
          },
          bufs,
        );
      }
      return;
    }
    if (data.type === "stream_clear") {
      streamFrames.clear();
      streamWorkspace = null;
      return;
    }
    if (data.type === "model") {
      streamFrames.clear();
      streamWorkspace = null;
      const model =
        data.model && typeof data.model === "object" ? { ...data.model } : {};
      if (data.splatRadius && !model.splatRadius) {
        model.splatRadius = data.splatRadius;
      }
      sorter = createSorter(model);
      if (data.ack) {
        self.postMessage({
          type: "model_ready",
          indexStats: sorter.indexStats,
        });
      }
      return;
    }
    if (
      data.frameIndex !== undefined &&
      data.frameIndex !== null &&
      streamWorkspace
    ) {
      const frameModel = streamFrames.get(data.frameIndex);
      if (!frameModel) {
        self.postMessage({
          type: "sort_miss",
          frameIndex: data.frameIndex,
          requestId: data.requestId,
        });
        return;
      }
      const result = sortVisibleWithStats(
        frameModel,
        0,
        data.view,
        data.near,
        streamWorkspace,
        {
          maxActiveSplats: data.maxActiveSplats,
          maxPointIndex: data.maxPointIndex,
          minImportanceScore: data.minImportanceScore,
          frustum: data.frustum || null,
        },
      );
      self.postMessage(
        {
          type: "sorted",
          frameIndex: data.frameIndex,
          order: result.order,
          visibleCount: result.visibleCount,
          totalVisibleCount: result.totalVisibleCount,
          scannedCount: result.scannedCount,
          prunedCount: result.prunedCount,
          culledByFrustum: result.culledByFrustum,
          sortMs: result.sortMs,
          requestId: data.requestId,
        },
        [result.order.buffer],
      );
      return;
    }
    if (!sorter) {
      self.postMessage({ type: "error", message: "Sorter model is not loaded." });
      return;
    }
    const result = sorter.sortWithStats(data.time, data.view, data.near, {
      maxActiveSplats: data.maxActiveSplats,
      maxPointIndex: data.maxPointIndex,
      minImportanceScore: data.minImportanceScore,
      frustum: data.frustum || null,
    });
    self.postMessage(
      {
        type: "sorted",
        order: result.order,
        visibleCount: result.visibleCount,
        totalVisibleCount: result.totalVisibleCount,
        scannedCount: result.scannedCount,
        prunedCount: result.prunedCount,
        culledByFrustum: result.culledByFrustum,
        sortMs: result.sortMs,
        requestId: data.requestId,
      },
      [result.order.buffer],
    );
  } catch (error) {
    self.postMessage({
      type: "error",
      message: error && error.message ? error.message : String(error),
    });
  }
};
