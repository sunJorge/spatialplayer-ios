import { readFTGS } from "./ftgs.js";
import { throwIfAborted } from "./scheduling.js";

/** Detect packaged TSOG by its ZIP signature; keep filename-free Blob loading. */
export async function readModel(blob, options = {}) {
  throwIfAborted(options.signal);
  const signature = new DataView(await blob.slice(0, 4).arrayBuffer());
  if (
    signature.byteLength === 4 &&
    signature.getUint32(0, true) === 0x04034b50
  ) {
    const { readTSOG } = await import("./tsog.js");
    return readTSOG(blob, { compactHarmonics: true, ...options });
  }
  const ftgs = await readFTGS(blob, options);
  let splatRadius = ftgs.splatRadius;
  if (!splatRadius && ftgs.covarianceA && ftgs.covarianceB) {
    splatRadius = new Float32Array(ftgs.count);
    for (let i = 0; i < ftgs.count; i++) {
      const o = i * 4;
      const trace = ftgs.covarianceA[o] + ftgs.covarianceA[o + 3] + ftgs.covarianceB[o + 1];
      splatRadius[i] = trace > 0 ? Math.sqrt(trace / 3) : 0;
    }
  }
  return {
    ...ftgs,
    splatRadius,
    format: "ftgs-ply",
    timelineMode: 0,
  };
}
