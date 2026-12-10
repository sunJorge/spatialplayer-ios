/**
 * Streaming Frame-Window & Layered Prefix Loader for Discrete 4DGS (`client/src/scene/frameStreamManager.js`).
 *
 * Pure ESM with ZERO required DOM globals so Node.js unit tests can import and verify every helper directly.
 *
 * Binary `.fgs` format (little-endian):
 *   Header (16 bytes):
 *     0..3  : magic ("FGS1", 0x31534746 LE uint32)
 *     4..5  : version (uint16 == 1 AoS 20B/splat, or uint16 == 2 SoA 19B/splat)
 *     6..7  : flags (uint16, bit 0 = has shN labels)
 *     8..11 : frameIndex (uint32)
 *     12..15: count (uint32)
 *   Body v1 (count * 20 bytes per splat):
 *     0..5  : px, py, pz (3 x uint16 LE) -> signed-log lookup table
 *     6..8  : s0, s1, s2 (3 x uint8) -> exp(2 * scales.codebook[idx]) variances
 *     9     : alpha_u8 (uint8) -> alpha_u8 / 255
 *     10..13: q0, q1, q2, q3 (4 x uint8) -> smallest-three quaternion (omitted = q3 - 252)
 *     14..16: c0, c1, c2 (3 x uint8) -> sh0.codebook[idx]
 *     17    : reserved (0)
 *     18..19: sh_label (uint16 LE) -> stored in shDc[i * 4 + 3]
 */

import { createModuleWorker } from "../../vendor/ftgs/worker.js";

export const FGS_MAGIC = 0x31534746; // "FGS1" LE
export const FGS_VERSION = 1;
export const FGS_VERSION_SOA = 2;
export const FGS_HEADER_BYTES = 16;
export const FGS_SPLAT_BYTES = 20;
export const FGS_SPLAT_BYTES_V2 = 19;

const ALPHA_U8_LUT = new Float32Array(256);
const ALPHA_HALF_LUT = new Uint16Array(256);
const QUAT_U8_LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  ALPHA_U8_LUT[i] = i / 255;
  QUAT_U8_LUT[i] = ((i / 255) * 2 - 1) * Math.SQRT1_2;
}

const _f32Buf = new Float32Array(1);
const _u32View = new Uint32Array(_f32Buf.buffer);

/** Fast IEEE-754 float32 -> uint16 half-float converter (clamps overflow to +-65504). */
export function f32ToF16(val) {
  _f32Buf[0] = val;
  const bits = _u32View[0];
  const sign = (bits >>> 16) & 0x8000;
  const exp = (bits >>> 23) & 0xff;
  const mant = bits & 0x7fffff;
  if (exp === 0xff) {
    return sign | 0x7c00 | (mant ? (mant >>> 13) | 1 : 0);
  }
  if (exp > 142) {
    return sign | 0x7bff;
  }
  if (exp < 113) {
    if (exp < 103) return sign;
    const m = mant | 0x800000;
    const shift = 126 - exp;
    return sign | ((m + (1 << (shift - 1))) >>> shift);
  }
  const rounded = mant + 0x1000;
  if (rounded >= 0x800000) {
    const newExp = exp - 111;
    return newExp > 30 ? (sign | 0x7bff) : (sign | (newExp << 10));
  }
  return sign | ((exp - 112) << 10) | (rounded >>> 13);
}
for (let i = 0; i < 256; i++) {
  ALPHA_HALF_LUT[i] = f32ToF16(ALPHA_U8_LUT[i]);
}

function toBytesAndView(input, label = "buffer") {
  if (input instanceof ArrayBuffer) {
    return {
      bytes: new Uint8Array(input),
      view: new DataView(input),
    };
  }
  if (ArrayBuffer.isView(input)) {
    return {
      bytes: new Uint8Array(input.buffer, input.byteOffset, input.byteLength),
      view: new DataView(input.buffer, input.byteOffset, input.byteLength),
    };
  }
  throw new TypeError(`Expected ArrayBuffer or TypedArray for ${label}.`);
}

export function resolveAssetUrl(relPath, manifestUrl, { authToken = "" } = {}) {
  if (!relPath) return null;
  const raw = String(relPath).trim();
  if (!raw) return null;
  if (/^(blob:|data:)/i.test(raw)) return raw;

  const baseStr = String(manifestUrl || "").trim();
  const explicitToken = String(authToken || "").trim();

  if (/^https?:\/\//i.test(raw)) {
    if (!explicitToken) return raw;
    try {
      const u = new URL(raw);
      if (baseStr && /^https?:\/\//i.test(baseStr)) {
        const b = new URL(baseStr);
        if (u.origin === b.origin) u.searchParams.set("k", explicitToken);
      } else {
        u.searchParams.set("k", explicitToken);
      }
      return u.href;
    } catch (_) {
      return raw;
    }
  }

  if (!baseStr) return raw;
  const isAbsBase = /^https?:\/\//i.test(baseStr);
  const dummyOrigin = "http://local.invalid";
  const normalizedBase = isAbsBase
    ? baseStr
    : baseStr.startsWith("/")
      ? `${dummyOrigin}${baseStr}`
      : `${dummyOrigin}/${baseStr}`;

  try {
    const parsedBase = new URL(normalizedBase);
    const baseToken = (parsedBase.searchParams.get("k") || "").trim();
    // Strip ?query and #hash BEFORE relative resolution so manifest `?k=TOKEN` never
    // collapses relative paths (e.g. `frames/f000_base.fgs`) to `/frames/...`!
    const cleanBase = `${parsedBase.origin}${parsedBase.pathname}`;
    const resolved = new URL(raw, cleanBase);
    const effectiveToken = explicitToken || baseToken;
    if (effectiveToken && resolved.origin === parsedBase.origin) {
      resolved.searchParams.set("k", effectiveToken);
    }
    return isAbsBase ? resolved.href : `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch (_) {
    return raw;
  }
}

function percentileSorted(sorted, p) {
  const n = sorted.length;
  if (n === 0) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1));
  return sorted[idx];
}

function roundNum(v, digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

export function isLanHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0" || h.endsWith(".local")) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

/**
 * Returns true when streaming over a non-LAN public host (e.g. Cloudflare Tunnel)
 * where live 25+ MB/s streaming cannot sustain 24 fps and full-clip base preload is required.
 */
export function isRemoteStreamHost(urlOrHost = "", searchParams = null) {
  const override = searchParams?.get?.("remotePreload");
  if (override === "1" || override === "true") return true;
  if (override === "0" || override === "false") return false;
  let host = "";
  const raw = String(urlOrHost || "").trim();
  if (/^https?:\/\//i.test(raw)) {
    try {
      host = new URL(raw).hostname;
    } catch (_) {}
  } else if (raw && !raw.startsWith("/")) {
    host = raw.split(":")[0];
  }
  if (!host && typeof globalThis?.location?.hostname === "string") {
    host = globalThis.location.hostname;
  }
  return !isLanHostname(host);
}

function makeAbortError(message = "The operation was aborted.") {
  if (typeof DOMException !== "undefined") {
    try {
      return new DOMException(message, "AbortError");
    } catch (_) {}
  }
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * Precomputes the 3 x 65536 signed-log position lookup tables from `manifest.means`,
 * bit-identical to `tsog.js`.
 */
export function buildPositionDecodeTables(means) {
  if (!means || !Array.isArray(means.mins) || !Array.isArray(means.maxs) || means.mins.length < 3 || means.maxs.length < 3) {
    throw new Error("Invalid means metadata: expected mins[3] and maxs[3].");
  }
  const tables = [null, null, null];
  for (let axis = 0; axis < 3; axis++) {
    const min = Number(means.mins[axis]);
    const max = Number(means.maxs[axis]);
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      throw new Error(`Invalid means range on axis ${axis}.`);
    }
    const table = new Float32Array(65536);
    const span = max - min;
    for (let code = 0; code < 65536; code++) {
      const log = min + (span * code) / 65535;
      table[code] = Math.sign(log) * Math.expm1(Math.abs(log));
    }
    tables[axis] = table;
  }
  return tables;
}

/**
 * Precomputes all reusable decode lookup tables from a streaming manifest.
 */
export function buildDecodeTables(manifest) {
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Invalid streaming manifest.");
  }
  const posTables = buildPositionDecodeTables(manifest.means);
  const scalesBook = manifest.scales?.codebook;
  const sh0Book = manifest.sh0?.codebook;
  if (!Array.isArray(scalesBook) || scalesBook.length === 0) {
    throw new Error("Invalid scales codebook in streaming manifest.");
  }
  if (!Array.isArray(sh0Book) || sh0Book.length === 0) {
    throw new Error("Invalid sh0 codebook in streaming manifest.");
  }
  const scaleVariances = Float64Array.from(scalesBook, (v) => Math.exp(2 * Number(v)));
  const sh0Codebook = Float32Array.from(sh0Book, (v) => Number(v));
  return { posTables, scaleVariances, sh0Codebook };
}

/**
 * Decodes `shN_centroids.bin` into a packed RGBA Float32Array of length `count * rest * 4`,
 * where `rest = (bands + 1)^2 - 1` and each entry `(label * rest + c)` stores `[r, g, b, 0]`.
 * Automatically supports both 3-byte packed RGB and 4-byte RGBA centroid byte streams.
 */
export function decodeShPalette(bytes, shNMeta) {
  if (!shNMeta || typeof shNMeta !== "object") {
    throw new Error("Invalid shN metadata.");
  }
  const count = Math.floor(Number(shNMeta.count) || 0);
  const bands = Math.floor(Number(shNMeta.bands ?? shNMeta.degree) || 0);
  const codebook = shNMeta.codebook;
  if (count <= 0 || bands <= 0 || !Array.isArray(codebook) || codebook.length === 0) {
    return new Float32Array(0);
  }
  const rest = (bands + 1) ** 2 - 1;
  const totalEntries = count * rest;
  const { bytes: u8 } = toBytesAndView(bytes, "shN_centroids");

  let stride = 3;
  if (shNMeta.stride === 4 || shNMeta.channels === 4 || shNMeta.bytesPerEntry === 4) {
    stride = 4;
  } else if (shNMeta.stride === 3 || shNMeta.channels === 3 || shNMeta.bytesPerEntry === 3) {
    stride = 3;
  } else if (u8.byteLength === totalEntries * 3) {
    stride = 3;
  } else if (u8.byteLength >= totalEntries * 4) {
    stride = 4;
  } else if (u8.byteLength >= totalEntries * 3) {
    stride = 3;
  } else {
    throw new Error(
      `SH palette byte buffer too small: got ${u8.byteLength} bytes, expected at least ${totalEntries * 3}.`,
    );
  }

  const bookLen = codebook.length;
  const out = new Float32Array(totalEntries * 4);
  for (let idx = 0; idx < totalEntries; idx++) {
    const srcOff = idx * stride;
    const dstOff = idx * 4;
    const rIdx = u8[srcOff];
    const gIdx = u8[srcOff + 1];
    const bIdx = u8[srcOff + 2];
    if (rIdx >= bookLen || gIdx >= bookLen || bIdx >= bookLen) {
      throw new Error(`SH palette entry ${idx} references out-of-range codebook index.`);
    }
    out[dstOff] = codebook[rIdx];
    out[dstOff + 1] = codebook[gIdx];
    out[dstOff + 2] = codebook[bIdx];
    out[dstOff + 3] = 0;
  }
  return out;
}

/**
 * Parses and validates a 16-byte `.fgs` header (supports v1 20B AoS and v2 19B SoA).
 */
export function parseFgsHeader(buf) {
  const { bytes, view } = toBytesAndView(buf, "fgs frame");
  if (bytes.byteLength < FGS_HEADER_BYTES) {
    throw new Error(`FGS buffer too small for header (${bytes.byteLength} bytes).`);
  }
  const magic = view.getUint32(0, true);
  if (magic !== FGS_MAGIC) {
    throw new Error(`Invalid FGS magic: 0x${magic.toString(16)} (expected 0x${FGS_MAGIC.toString(16)}).`);
  }
  const version = view.getUint16(4, true);
  if (version !== FGS_VERSION && version !== FGS_VERSION_SOA) {
    throw new Error(`Unsupported FGS version: ${version}.`);
  }
  const flags = view.getUint16(6, true);
  const frameIndex = view.getUint32(8, true);
  const count = view.getUint32(12, true);
  const splatBytes = version === FGS_VERSION_SOA ? FGS_SPLAT_BYTES_V2 : FGS_SPLAT_BYTES;
  const expectedBytes = FGS_HEADER_BYTES + count * splatBytes;
  if (bytes.byteLength < expectedBytes) {
    throw new Error(
      `Truncated FGS frame ${frameIndex}: got ${bytes.byteLength} bytes, expected ${expectedBytes} for ${count} splats.`,
    );
  }
  return { magic, version, flags, frameIndex, count, bytes, view };
}

function resolveDecodeTables(tables) {
  if (!tables || typeof tables !== "object") {
    throw new Error("decodeFgsFrame requires decode tables or manifest.");
  }
  const posTables =
    tables.posTables ||
    tables.positionTables ||
    (Array.isArray(tables) && tables.length === 3 ? tables : null) ||
    (tables.means ? buildPositionDecodeTables(tables.means) : null);
  if (!posTables || posTables.length < 3) {
    throw new Error("Missing position decode tables.");
  }
  let scaleVariances = tables.scaleVariances || null;
  if (!scaleVariances) {
    const rawScales = tables.scales?.codebook || tables.scalesCodebook;
    if (!Array.isArray(rawScales) || rawScales.length === 0) {
      throw new Error("Missing scaleVariances / scales.codebook in decode tables.");
    }
    scaleVariances = Float64Array.from(rawScales, (v) => Math.exp(2 * Number(v)));
  }
  let sh0Codebook = tables.sh0Codebook || null;
  if (!sh0Codebook) {
    const rawSh0 = tables.sh0?.codebook || tables.sh0Codebook;
    if (!Array.isArray(rawSh0) || rawSh0.length === 0) {
      throw new Error("Missing sh0Codebook / sh0.codebook in decode tables.");
    }
    sh0Codebook = Float32Array.from(rawSh0, (v) => Number(v));
  }
  return { posTables, scaleVariances, sh0Codebook };
}

/**
 * Decodes one frame from `baseBuf` and optional `detailBuf`, concatenating
 * `[base (0..baseCount), detail (baseCount..totalCount)]`.
 */
export function decodeFgsFrame(baseBuf, detailBuf, tables, opts = {}) {
  const baseParsed = parseFgsHeader(baseBuf);
  const detailParsed = detailBuf ? parseFgsHeader(detailBuf) : null;
  if (detailParsed && detailParsed.frameIndex !== baseParsed.frameIndex) {
    throw new Error(
      `Mismatched FGS frameIndex between base (${baseParsed.frameIndex}) and detail (${detailParsed.frameIndex}).`,
    );
  }

  const { posTables, scaleVariances, sh0Codebook } = resolveDecodeTables(tables);
  const posX = posTables[0];
  const posY = posTables[1];
  const posZ = posTables[2];
  const scaleLen = scaleVariances.length;
  const sh0Len = sh0Codebook.length;

  const baseCount = baseParsed.count;
  const detailCount = detailParsed ? detailParsed.count : 0;
  const count = baseCount + detailCount;

  const halfFloatCovariance = Boolean(opts.halfFloatCovariance);
  const covScale =
    halfFloatCovariance && Number.isFinite(Number(opts.covScale)) && Number(opts.covScale) > 0
      ? Number(opts.covScale)
      : halfFloatCovariance
        ? 256.0
        : 1.0;

  const reuse = opts.reuseBuffers && typeof opts.reuseBuffers === "object" ? opts.reuseBuffers : null;
  const allocCap = Math.max(count, Math.floor(Number(opts.bufferCapacity) || 0));
  const takeFloat32 = (buf, len, capLen) =>
    buf instanceof ArrayBuffer && buf.byteLength >= len * 4
      ? new Float32Array(buf, 0, len)
      : new Float32Array(new ArrayBuffer(capLen * 4), 0, len);
  const takeCov = (buf, len, capLen) => {
    if (halfFloatCovariance) {
      return buf instanceof ArrayBuffer && buf.byteLength >= len * 2
        ? new Uint16Array(buf, 0, len)
        : new Uint16Array(new ArrayBuffer(capLen * 2), 0, len);
    }
    return buf instanceof ArrayBuffer && buf.byteLength >= len * 4
      ? new Float32Array(buf, 0, len)
      : new Float32Array(new ArrayBuffer(capLen * 4), 0, len);
  };

  const positionTime = takeFloat32(reuse?.positionTime, count * 4, allocCap * 4);
  const covarianceA = takeCov(reuse?.covarianceA, count * 4, allocCap * 4);
  const covarianceB = takeCov(reuse?.covarianceB, count * 4, allocCap * 4);
  const shDc = takeFloat32(reuse?.shDc, count * 4, allocCap * 4);
  const alpha = takeFloat32(reuse?.alpha, count, allocCap);
  const splatRadius = takeFloat32(reuse?.splatRadius, count, allocCap);

  const f32 = _f32Buf;
  const u32 = _u32View;
  const alphaLut = ALPHA_U8_LUT;
  const quatLut = QUAT_U8_LUT;

  const packHalf = (val) => {
    f32[0] = val;
    const bits = u32[0];
    const sign = (bits >>> 16) & 0x8000;
    const exp = (bits >>> 23) & 0xff;
    const mant = bits & 0x7fffff;
    if (exp === 0xff) return sign | 0x7c00 | (mant ? (mant >>> 13) | 1 : 0);
    if (exp > 142) return sign | 0x7bff;
    if (exp < 113) {
      if (exp < 103) return sign;
      const m = mant | 0x800000;
      const shift = 126 - exp;
      return sign | ((m + (1 << (shift - 1))) >>> shift);
    }
    const rounded = mant + 0x1000;
    if (rounded >= 0x800000) {
      const newExp = exp - 111;
      return newExp > 30 ? (sign | 0x7bff) : (sign | (newExp << 10));
    }
    return sign | ((exp - 112) << 10) | (rounded >>> 13);
  };

  const decodeChunk = (parsed, startIndex) => {
    const { bytes, count: chunkCount, version } = parsed;
    const isV2 = version === FGS_VERSION_SOA;

    // Precomputed plane base offsets for FGS v2 SoA layout (19 planes of length chunkCount)
    const oPxL = FGS_HEADER_BYTES;
    const oPxH = oPxL + chunkCount;
    const oPyL = oPxH + chunkCount;
    const oPyH = oPyL + chunkCount;
    const oPzL = oPyH + chunkCount;
    const oPzH = oPzL + chunkCount;
    const oS0 = oPzH + chunkCount;
    const oS1 = oS0 + chunkCount;
    const oS2 = oS1 + chunkCount;
    const oA = oS2 + chunkCount;
    const oQ0 = oA + chunkCount;
    const oQ1 = oQ0 + chunkCount;
    const oQ2 = oQ1 + chunkCount;
    const oQ3 = oQ2 + chunkCount;
    const oC0 = oQ3 + chunkCount;
    const oC1 = oC0 + chunkCount;
    const oC2 = oC1 + chunkCount;
    const oShL = oC2 + chunkCount;
    const oShH = oShL + chunkCount;

    for (let i = 0; i < chunkCount; i++) {
      const outIdx = startIndex + i;
      const o = outIdx << 2;

      let px, py, pz, s0, s1, s2, aByte, qb0, qb1, qb2, qb3, c0, c1, c2, shLabel;
      if (isV2) {
        px = bytes[oPxL + i] | (bytes[oPxH + i] << 8);
        py = bytes[oPyL + i] | (bytes[oPyH + i] << 8);
        pz = bytes[oPzL + i] | (bytes[oPzH + i] << 8);
        s0 = bytes[oS0 + i];
        s1 = bytes[oS1 + i];
        s2 = bytes[oS2 + i];
        aByte = bytes[oA + i];
        qb0 = bytes[oQ0 + i];
        qb1 = bytes[oQ1 + i];
        qb2 = bytes[oQ2 + i];
        qb3 = bytes[oQ3 + i];
        c0 = bytes[oC0 + i];
        c1 = bytes[oC1 + i];
        c2 = bytes[oC2 + i];
        shLabel = bytes[oShL + i] | (bytes[oShH + i] << 8);
      } else {
        const off = FGS_HEADER_BYTES + i * FGS_SPLAT_BYTES;
        px = bytes[off] | (bytes[off + 1] << 8);
        py = bytes[off + 2] | (bytes[off + 3] << 8);
        pz = bytes[off + 4] | (bytes[off + 5] << 8);
        s0 = bytes[off + 6];
        s1 = bytes[off + 7];
        s2 = bytes[off + 8];
        aByte = bytes[off + 9];
        qb0 = bytes[off + 10];
        qb1 = bytes[off + 11];
        qb2 = bytes[off + 12];
        qb3 = bytes[off + 13];
        c0 = bytes[off + 14];
        c1 = bytes[off + 15];
        c2 = bytes[off + 16];
        shLabel = bytes[off + 18] | (bytes[off + 19] << 8);
      }

      positionTime[o] = posX[px];
      positionTime[o + 1] = posY[py];
      positionTime[o + 2] = posZ[pz];
      positionTime[o + 3] = 0;

      if (s0 >= scaleLen || s1 >= scaleLen || s2 >= scaleLen) {
        throw new Error(`FGS splat ${outIdx} references out-of-range scale codebook entry.`);
      }
      const v0 = scaleVariances[s0];
      const v1 = scaleVariances[s1];
      const v2 = scaleVariances[s2];
      const rms = Math.sqrt((v0 + v1 + v2) * 0.3333333333333333);
      splatRadius[outIdx] = Number.isFinite(rms) ? Math.fround(rms) : 0;

      const a = alphaLut[aByte];
      alpha[outIdx] = a;

      // Smallest-three quaternion (omitted = qb3 - 252, [w, x, y, z] matching ftgs.js)
      const omitted = qb3 - 252;
      if (omitted < 0 || omitted > 3) {
        throw new Error(`Invalid smallest-three quaternion tag ${qb3} at splat ${outIdx}.`);
      }
      const u0 = quatLut[qb0];
      const u1 = quatLut[qb1];
      const u2 = quatLut[qb2];
      const sq = u0 * u0 + u1 * u1 + u2 * u2;
      const missing = sq < 1 ? Math.sqrt(1 - sq) : 0;
      let qw, qx, qy, qz;
      if (omitted === 0) {
        qw = missing; qx = u0; qy = u1; qz = u2;
      } else if (omitted === 1) {
        qw = u0; qx = missing; qy = u1; qz = u2;
      } else if (omitted === 2) {
        qw = u0; qx = u1; qy = missing; qz = u2;
      } else {
        qw = u0; qx = u1; qy = u2; qz = missing;
      }
      // Renormalize to match covarianceFromVariances bit-identically
      const invNorm = 1 / Math.sqrt(qw * qw + qx * qx + qy * qy + qz * qz);
      const w = qw * invNorm;
      const x = qx * invNorm;
      const y = qy * invNorm;
      const z = qz * invNorm;

      const r0 = 1 - 2 * (y * y + z * z);
      const r1 = 2 * (x * y - w * z);
      const r2 = 2 * (x * z + w * y);
      const r3 = 2 * (x * y + w * z);
      const r4 = 1 - 2 * (x * x + z * z);
      const r5 = 2 * (y * z - w * x);
      const r6 = 2 * (x * z - w * y);
      const r7 = 2 * (y * z + w * x);
      const r8 = 1 - 2 * (x * x + y * y);

      const c00 = r0 * r0 * v0 + r1 * r1 * v1 + r2 * r2 * v2;
      const c01 = r0 * r3 * v0 + r1 * r4 * v1 + r2 * r5 * v2;
      const c02 = r0 * r6 * v0 + r1 * r7 * v1 + r2 * r8 * v2;
      const c11 = r3 * r3 * v0 + r4 * r4 * v1 + r5 * r5 * v2;
      const c12 = r3 * r6 * v0 + r4 * r7 * v1 + r5 * r8 * v2;
      const c22 = r6 * r6 * v0 + r7 * r7 * v1 + r8 * r8 * v2;

      if (halfFloatCovariance) {
        covarianceA[o] = packHalf(c00 * covScale);
        covarianceA[o + 1] = packHalf(c01 * covScale);
        covarianceA[o + 2] = packHalf(c02 * covScale);
        covarianceA[o + 3] = packHalf(c11 * covScale);
        covarianceB[o] = packHalf(c12 * covScale);
        covarianceB[o + 1] = packHalf(c22 * covScale);
        covarianceB[o + 2] = ALPHA_HALF_LUT[aByte];
        covarianceB[o + 3] = 0;
      } else {
        covarianceA[o] = c00;
        covarianceA[o + 1] = c01;
        covarianceA[o + 2] = c02;
        covarianceA[o + 3] = c11;
        covarianceB[o] = c12;
        covarianceB[o + 1] = c22;
        covarianceB[o + 2] = a;
        covarianceB[o + 3] = 0;
      }

      if (c0 >= sh0Len || c1 >= sh0Len || c2 >= sh0Len) {
        throw new Error(`FGS splat ${outIdx} references out-of-range sh0 codebook entry.`);
      }
      shDc[o] = sh0Codebook[c0];
      shDc[o + 1] = sh0Codebook[c1];
      shDc[o + 2] = sh0Codebook[c2];
      shDc[o + 3] = shLabel;
    }
  };

  if (baseCount > 0) decodeChunk(baseParsed, 0);
  if (detailParsed && detailCount > 0) decodeChunk(detailParsed, baseCount);

  const byteSize =
    positionTime.byteLength +
    covarianceA.byteLength +
    covarianceB.byteLength +
    shDc.byteLength +
    alpha.byteLength +
    splatRadius.byteLength;

  return {
    frameIndex: baseParsed.frameIndex,
    count,
    baseCount,
    detailCount,
    hasShLabels: Boolean((baseParsed.flags & 1) || (detailParsed && (detailParsed.flags & 1))),
    positionTime,
    covarianceA,
    covarianceB,
    halfFloatCovariance,
    covScale,
    shDc,
    alpha,
    splatRadius,
    byteSize,
  };
}

/**
 * Sliding-window frame fetcher, decoder, LRU/distance evictor, and seek accelerator.
 */
export class FrameStreamManager {
  constructor({
    manifest,
    manifestUrl = "",
    loadDetailLayer = true,
    halfFloatCovariance = false,
    covScale = 256.0,
    windowBack = 2,
    windowAhead = 8,
    maxCachedFrames = 12,
    prefetchConcurrency = 2,
    useWorker = true,
    workerCount = 3,
    buildSorterBuffers = false,
    remotePreloadMode = false,
    authToken = "",
    fetchFn = undefined,
    nowFn = null,
    onFrameReady = null,
    onFrameEvicted = null,
  } = {}) {
    if (!manifest || typeof manifest !== "object") {
      throw new Error("FrameStreamManager requires a valid manifest object.");
    }
    this.manifest = manifest;
    this.manifestUrl = String(manifestUrl || "");
    this._authToken = String(authToken || "").trim();
    this.numFrames = Math.max(
      0,
      Math.floor(
        Number(
          manifest.numFrames ??
            manifest.nFrames ??
            (Array.isArray(manifest.frames) ? manifest.frames.length : 0),
        ) || 0,
      ),
    );
    this._loadDetailLayer = Boolean(loadDetailLayer);
    this._halfFloatCovariance = Boolean(halfFloatCovariance);
    this._covScale = Number.isFinite(Number(covScale)) && Number(covScale) > 0 ? Number(covScale) : 256.0;
    this._windowBack = Math.max(0, Math.floor(Number(windowBack) || 0));
    this._windowAhead = Math.max(0, Math.floor(Number(windowAhead) || 0));
    this._maxCachedFrames = Math.max(1, Math.floor(Number(maxCachedFrames) || 12));
    this._prefetchConcurrency = Math.max(1, Math.floor(Number(prefetchConcurrency) || 2));
    const hasCustomFetch = typeof fetchFn === "function" && fetchFn !== globalThis.fetch;
    const rawFetch = typeof fetchFn === "function" ? fetchFn : globalThis.fetch;
    this._fetchFn =
      typeof rawFetch === "function"
        ? (url, init) => rawFetch.call(globalThis, url, init)
        : null;
    this._useWorker =
      Boolean(useWorker) &&
      !hasCustomFetch &&
      typeof Worker === "function";
    this._workerCount = Math.max(1, Math.min(4, Math.floor(Number(workerCount) || 2)));
    this._buildSorterBuffers = Boolean(buildSorterBuffers);
    this._remotePreloadMode = Boolean(remotePreloadMode);
    this._rawBaseStore = new Map(); // frameIndex -> ArrayBuffer (compact raw .fgs for 0-network remote looping)
    this._remoteRawStoreBytes = 0;
    this._remotePreloadMs = null;
    this._networkFetchCount = 0;
    this._frameBufferPool = []; // Recycled decoded-frame ArrayBuffer bundles (zero steady-state GC!)
    this._sorterBufferPool = []; // Recycled sort-worker ArrayBuffer bundles
    this._rawScratchPool = []; // Recycled raw .fgs staging buffers for worker transfer
    this._maxFrameSplatsCap = Math.max(
      1,
      Math.floor(
        Number(
          this._loadDetailLayer
            ? (manifest.maxTotalFrameSplats ?? manifest.max_total_frame_splats ?? manifest.maxBaseFrameSplats ?? 0)
            : (manifest.maxBaseFrameSplats ?? manifest.max_base_frame_splats ?? 0),
        ) || 0,
      ),
    );
    this._workers = [];
    this._workerInitFailed = false;
    this._workerNextIdx = 0;
    this._workerJobSeq = 0;
    this._workerJobs = new Map();
    this._lastDecodeMs = 0;
    this._nowFn =
      typeof nowFn === "function"
        ? nowFn
        : () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
    this._onFrameReady = typeof onFrameReady === "function" ? onFrameReady : null;
    this._onFrameEvicted = typeof onFrameEvicted === "function" ? onFrameEvicted : null;

    this._tables = buildDecodeTables(manifest);
    this.shPalette = null;
    this.audioUrl = manifest.audio?.file
      ? resolveAssetUrl(manifest.audio.file, this.manifestUrl, { authToken: this._authToken })
      : null;

    this._cache = new Map(); // frameIndex -> { frame, lastAccess }
    this._inFlight = new Map(); // frameIndex -> { promise, abortCtrl, priority, withDetail }
    this._prefetchQueue = [];
    this._windowSet = new Set();
    this._activeFrameIndex = 0;
    this._pinnedFrameIndex = 0;
    this._loop = manifest.playback?.loop ?? true;
    this._playing = false;
    this._accessSeq = 0;
    this._destroyed = false;

    // Telemetry counters
    this._evictedFrameCount = 0;
    this._cacheHits = 0;
    this._cacheMisses = 0;
    this._abortedFetchCount = 0;
    this._bytesFetched = 0;
    this._cpuFrameCacheBytes = 0;
    this._peakCpuFrameCacheBytes = 0;
    this._firstFrameLoadMs = null;
    this._lastSeekLoadMs = null;
    this._seekLatenciesMs = [];
  }

  _normalizeFrameIndex(frameIndex, loop = this._loop) {
    if (this.numFrames <= 0) return 0;
    const raw = Math.floor(Number(frameIndex) || 0);
    if (loop) {
      return ((raw % this.numFrames) + this.numFrames) % this.numFrames;
    }
    return raw < 0 ? 0 : raw >= this.numFrames ? this.numFrames - 1 : raw;
  }

  _getFrameMeta(frameIndex) {
    if (Array.isArray(this.manifest.frames) && this.manifest.frames[frameIndex]) {
      return this.manifest.frames[frameIndex];
    }
    const pad = String(frameIndex).padStart(3, "0");
    return {
      frameIndex,
      baseFile: `frames/f${pad}_base.fgs`,
      detailFile: null,
    };
  }

  _computeWindowOrder(centerFrame, loop) {
    if (this.numFrames <= 0) return [];
    const seen = new Set();
    const order = [];
    const push = (idx) => {
      if (idx < 0 || idx >= this.numFrames || seen.has(idx)) return;
      seen.add(idx);
      order.push(idx);
    };

    const center = this._normalizeFrameIndex(centerFrame, loop);
    push(center);
    for (let d = 1; d <= this._windowAhead; d++) {
      const idx = loop ? (center + d) % this.numFrames : center + d;
      push(idx);
    }
    for (let d = 1; d <= this._windowBack; d++) {
      const idx = loop ? (((center - d) % this.numFrames) + this.numFrames) % this.numFrames : center - d;
      push(idx);
    }
    return order;
  }

  _frameDistance(a, b, loop) {
    const d = Math.abs(a - b);
    if (!loop || this.numFrames <= 0) return d;
    return Math.min(d, this.numFrames - d);
  }

  async _fetchArrayBuffer(url, signal) {
    if (typeof this._fetchFn !== "function") {
      throw new Error("No fetch implementation available for FrameStreamManager.");
    }
    const init = { credentials: "same-origin" };
    if (this._remotePreloadMode) {
      // Avoid duplicating 154 MB inside WebKit/Safari NetworkProcess HTTP memory cache
      init.cache = "no-store";
    }
    if (signal) init.signal = signal;
    const resp = await this._fetchFn(url, init);
    if (!resp || !resp.ok) {
      throw new Error(`HTTP ${resp ? resp.status : "ERR"} fetching ${url}`);
    }
    const buf = await resp.arrayBuffer();
    this._bytesFetched += buf.byteLength;
    this._networkFetchCount += 1;
    return buf;
  }

  recycleSorterBuffers(buffers) {
    if (this._destroyed || !buffers || typeof buffers !== "object") return;
    if (!(buffers.positionTime instanceof ArrayBuffer) || buffers.positionTime.byteLength === 0) return;
    if (!(buffers.alpha instanceof ArrayBuffer) || buffers.alpha.byteLength === 0) return;
    if (this._sorterBufferPool.length < this._maxCachedFrames + 4) {
      this._sorterBufferPool.push({
        positionTime: buffers.positionTime,
        alpha: buffers.alpha,
        splatRadius:
          buffers.splatRadius instanceof ArrayBuffer && buffers.splatRadius.byteLength > 0
            ? buffers.splatRadius
            : null,
      });
    }
  }

  _recycleFrameBuffers(frame) {
    if (this._destroyed || !frame || this._frameBufferPool.length >= this._maxCachedFrames + 4) return;
    const p = frame.positionTime?.buffer;
    const cA = frame.covarianceA?.buffer;
    const cB = frame.covarianceB?.buffer;
    const sh = frame.shDc?.buffer;
    const a = frame.alpha?.buffer;
    const r = frame.splatRadius?.buffer;
    if (
      p instanceof ArrayBuffer && p.byteLength > 0 &&
      cA instanceof ArrayBuffer && cA.byteLength > 0 &&
      cB instanceof ArrayBuffer && cB.byteLength > 0 &&
      sh instanceof ArrayBuffer && sh.byteLength > 0 &&
      a instanceof ArrayBuffer && a.byteLength > 0 &&
      r instanceof ArrayBuffer && r.byteLength > 0
    ) {
      this._frameBufferPool.push({
        positionTime: p,
        covarianceA: cA,
        covarianceB: cB,
        shDc: sh,
        alpha: a,
        splatRadius: r,
      });
    }
  }

  _takeReuseBundle(transferables) {
    const reuseBuffers = this._frameBufferPool.pop() || null;
    if (reuseBuffers) {
      transferables.push(
        reuseBuffers.positionTime,
        reuseBuffers.covarianceA,
        reuseBuffers.covarianceB,
        reuseBuffers.shDc,
        reuseBuffers.alpha,
        reuseBuffers.splatRadius,
      );
    }
    const reuseSorterBuffers = this._buildSorterBuffers ? (this._sorterBufferPool.pop() || null) : null;
    if (reuseSorterBuffers) {
      transferables.push(reuseSorterBuffers.positionTime, reuseSorterBuffers.alpha);
      if (reuseSorterBuffers.splatRadius) transferables.push(reuseSorterBuffers.splatRadius);
    }
    return { reuseBuffers, reuseSorterBuffers };
  }

  _resolveWorkerUrl(url) {
    if (!url) return null;
    if (/^(https?:|blob:|data:)/i.test(url)) return url;
    try {
      const base = globalThis?.location?.href || "http://127.0.0.1/";
      return new URL(url, base).href;
    } catch (_) {
      return url;
    }
  }

  _ensureWorkerPool() {
    if (!this._useWorker || this._workerInitFailed || this._destroyed) return false;
    if (this._workers.length > 0) return true;
    const workerUrl = new URL("./fgsDecodeWorker.js", import.meta.url);
    const created = [];
    try {
      for (let i = 0; i < this._workerCount; i++) {
        const w = createModuleWorker(workerUrl);
        const slot = { worker: w, inFlight: 0 };
        w.onmessage = ({ data: msg }) => {
          if (!msg || typeof msg !== "object") return;
          if (msg.type === "init_error") {
            this._disableWorkerPool(new Error(msg.message || "fgsDecodeWorker init error"));
            return;
          }
          if (msg.type === "frame" || msg.type === "error") {
            const job = this._workerJobs.get(msg.jobId);
            if (!job) return;
            this._workerJobs.delete(msg.jobId);
            slot.inFlight = Math.max(0, slot.inFlight - 1);
            if (msg.type === "frame") {
              if (
                msg.returnedRawScratchBuf instanceof ArrayBuffer &&
                msg.returnedRawScratchBuf.byteLength > 0 &&
                this._rawScratchPool.length < 8
              ) {
                this._rawScratchPool.push(msg.returnedRawScratchBuf);
              }
              this._bytesFetched += Number(msg.bytesFetched || 0);
              if (msg.fromNetwork !== false && Number(msg.bytesFetched || 0) > 0) {
                this._networkFetchCount += 1;
              }
              this._lastDecodeMs = Number(msg.decodeMs || 0);
              job.resolve(msg.frame);
            } else if (msg.aborted) {
              job.reject(makeAbortError(msg.message || "Aborted"));
            } else {
              job.reject(new Error(msg.message || "Worker decode failed"));
            }
          }
        };
        w.onerror = (ev) => {
          this._disableWorkerPool(new Error(ev?.message || "fgsDecodeWorker crashed"));
        };
        w.postMessage({
          type: "init",
          manifest: {
            means: this.manifest.means,
            scales: this.manifest.scales,
            sh0: this.manifest.sh0,
          },
          halfFloatCovariance: this._halfFloatCovariance,
          covScale: this._covScale,
          bufferCapacity: this._maxFrameSplatsCap,
        });
        created.push(slot);
      }
      this._workers = created;
      return true;
    } catch (_) {
      for (const s of created) {
        try { s.worker.terminate(); } catch (_) {}
      }
      this._workerInitFailed = true;
      return false;
    }
  }

  _disableWorkerPool(err) {
    this._workerInitFailed = true;
    const workers = this._workers.splice(0);
    for (const s of workers) {
      s.worker.onmessage = null;
      s.worker.onerror = null;
      try { s.worker.terminate(); } catch (_) {}
    }
    const jobs = Array.from(this._workerJobs.values());
    this._workerJobs.clear();
    for (const job of jobs) {
      job.reject(err || new Error("Worker pool disabled"));
    }
  }

  _loadFrameInWorker(frameIndex, baseUrl, detailUrl, signal) {
    if (!this._ensureWorkerPool() || this._workers.length === 0) return null;
    // Pick least-loaded decode worker in pool
    let chosen = this._workers[this._workerNextIdx % this._workers.length];
    for (let i = 0; i < this._workers.length; i++) {
      const cand = this._workers[(this._workerNextIdx + i) % this._workers.length];
      if (cand.inFlight < chosen.inFlight) chosen = cand;
    }
    this._workerNextIdx = (this._workerNextIdx + 1) % this._workers.length;
    const jobId = ++this._workerJobSeq;

    return new Promise((resolve, reject) => {
      if (signal?.aborted || this._destroyed) {
        reject(makeAbortError());
        return;
      }
      const onAbort = () => {
        const job = this._workerJobs.get(jobId);
        if (job) {
          this._workerJobs.delete(jobId);
          chosen.inFlight = Math.max(0, chosen.inFlight - 1);
          try {
            chosen.worker.postMessage({ type: "abort", jobId });
          } catch (_) {}
          reject(makeAbortError());
        }
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const cleanup = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      this._workerJobs.set(jobId, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      chosen.inFlight += 1;
      try {
        const transferables = [];
        const { reuseBuffers, reuseSorterBuffers } = this._takeReuseBundle(transferables);
        chosen.worker.postMessage(
          {
            type: "load",
            jobId,
            frameIndex,
            baseUrl: this._resolveWorkerUrl(baseUrl),
            detailUrl: detailUrl ? this._resolveWorkerUrl(detailUrl) : null,
            buildSorterBuffers: this._buildSorterBuffers,
            reuseBuffers,
            reuseSorterBuffers,
          },
          transferables,
        );
      } catch (err) {
        this._workerJobs.delete(jobId);
        chosen.inFlight = Math.max(0, chosen.inFlight - 1);
        cleanup();
        reject(err);
      }
    });
  }

  _decodeRawInWorker(frameIndex, rawBaseBuf, signal) {
    if (!rawBaseBuf || !this._ensureWorkerPool() || this._workers.length === 0) return null;
    let chosen = this._workers[this._workerNextIdx % this._workers.length];
    for (let i = 0; i < this._workers.length; i++) {
      const cand = this._workers[(this._workerNextIdx + i) % this._workers.length];
      if (cand.inFlight < chosen.inFlight) chosen = cand;
    }
    this._workerNextIdx = (this._workerNextIdx + 1) % this._workers.length;
    const jobId = ++this._workerJobSeq;

    return new Promise((resolve, reject) => {
      if (signal?.aborted || this._destroyed) {
        reject(makeAbortError());
        return;
      }
      const onAbort = () => {
        const job = this._workerJobs.get(jobId);
        if (job) {
          this._workerJobs.delete(jobId);
          chosen.inFlight = Math.max(0, chosen.inFlight - 1);
          reject(makeAbortError());
        }
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      this._workerJobs.set(jobId, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      chosen.inFlight += 1;
      try {
        const needBytes = rawBaseBuf.byteLength;
        let scratchBuf = null;
        while (this._rawScratchPool.length > 0) {
          const cand = this._rawScratchPool.pop();
          if (cand instanceof ArrayBuffer && cand.byteLength >= needBytes) {
            scratchBuf = cand;
            break;
          }
        }
        if (!scratchBuf) {
          scratchBuf = new ArrayBuffer(Math.max(needBytes, 2 * 1024 * 1024));
        }
        new Uint8Array(scratchBuf, 0, needBytes).set(new Uint8Array(rawBaseBuf));
        const transferables = [scratchBuf];
        const { reuseBuffers, reuseSorterBuffers } = this._takeReuseBundle(transferables);
        chosen.worker.postMessage(
          {
            type: "decode_raw",
            jobId,
            frameIndex,
            baseBuf: scratchBuf,
            baseByteLength: needBytes,
            detailBuf: null,
            buildSorterBuffers: this._buildSorterBuffers,
            reuseBuffers,
            reuseSorterBuffers,
          },
          transferables,
        );
      } catch (err) {
        this._workerJobs.delete(jobId);
        chosen.inFlight = Math.max(0, chosen.inFlight - 1);
        cleanup();
        reject(err);
      }
    });
  }

  /**
   * Remote-mode full-clip base preload: downloads all `0..numFrames-1` base `.fgs` chunks
   * with `concurrency` parallel connections (default 8), caching raw compact `.fgs` buffers
   * in memory (~140-161 MB total, skipping detail) so playback loops infinitely with 0
   * repeat network requests while decoded Float32 frames remain sliding-window bounded (~56 MB).
   */
  async preloadAllBaseFrames({ concurrency = 8, onProgress = null, signal = null } = {}) {
    if (this._destroyed) throw makeAbortError("FrameStreamManager is destroyed.");
    if (signal?.aborted) throw makeAbortError();
    this._remotePreloadMode = true;
    this._loadDetailLayer = false;
    const total = this.numFrames;
    if (total <= 0) {
      this._remotePreloadMs = 0;
      return { loaded: 0, total: 0, bytesLoaded: 0, elapsedMs: 0 };
    }

    const t0 = this._nowFn();
    const pendingIndices = [];
    for (let i = 0; i < total; i++) {
      if (!this._rawBaseStore.has(i)) {
        pendingIndices.push(i);
      }
    }
    let loaded = total - pendingIndices.length;
    let bytesLoaded = this._remoteRawStoreBytes;
    const emitProgress = () => {
      if (typeof onProgress !== "function") return;
      const elapsedSec = Math.max(0.05, (this._nowFn() - t0) / 1000);
      const bytesPerSec = bytesLoaded / elapsedSec;
      const avgFrameBytes = loaded > 0 ? bytesLoaded / loaded : 1.33e6;
      const remBytes = Math.max(0, (total - loaded) * avgFrameBytes);
      const etaSec = bytesPerSec > 1024 ? remBytes / bytesPerSec : null;
      try {
        onProgress({
          loaded,
          total,
          pct: total > 0 ? loaded / total : 1,
          bytesLoaded,
          bytesPerSec,
          etaSec,
        });
      } catch (_) {}
    };
    emitProgress();

    let cursor = 0;
    const workerCount = Math.max(1, Math.min(16, Math.floor(Number(concurrency) || 8), pendingIndices.length || 1));
    const runOne = async () => {
      while (cursor < pendingIndices.length) {
        if (this._destroyed || signal?.aborted) throw makeAbortError();
        const idx = pendingIndices[cursor++];
        if (this._rawBaseStore.has(idx)) continue;
        const meta = this._getFrameMeta(idx);
        const baseFile = meta.baseFile || meta.base || meta.file;
        if (!baseFile) throw new Error(`Manifest missing baseFile for frame ${idx}.`);
        const baseUrl = resolveAssetUrl(baseFile, this.manifestUrl, { authToken: this._authToken });
        let buf = null;
        let lastErr = null;
        // Retry transient tunnel hiccups (skip retry on AbortError or 401/403/404 auth/path errors)
        for (let attempt = 0; attempt < 3; attempt++) {
          if (this._destroyed || signal?.aborted) throw makeAbortError();
          try {
            buf = await this._fetchArrayBuffer(baseUrl, signal);
            break;
          } catch (err) {
            lastErr = err;
            if (this._destroyed || signal?.aborted || err?.name === "AbortError") throw makeAbortError();
            if (/HTTP (401|403|404)\b/.test(String(err?.message || ""))) break;
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
            }
          }
        }
        if (!buf) throw lastErr || new Error(`Failed to preload frame ${idx}`);
        if (this._destroyed || signal?.aborted) throw makeAbortError();
        if (!this._rawBaseStore.has(idx)) {
          this._rawBaseStore.set(idx, buf);
          this._remoteRawStoreBytes += buf.byteLength;
          bytesLoaded = this._remoteRawStoreBytes;
          loaded += 1;
        }
        emitProgress();
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runOne()));
    const elapsedMs = Math.max(0, this._nowFn() - t0);
    this._remotePreloadMs = elapsedMs;
    return {
      loaded: this._rawBaseStore.size,
      total,
      bytesLoaded: this._remoteRawStoreBytes,
      elapsedMs,
    };
  }

  async init(signal = null) {
    if (this._destroyed) throw makeAbortError("FrameStreamManager is destroyed.");
    if (signal?.aborted) throw makeAbortError();
    // Warm up decode worker pool immediately while shN_centroids.bin downloads
    this._ensureWorkerPool();
    this.audioUrl = this.manifest.audio?.file
      ? resolveAssetUrl(this.manifest.audio.file, this.manifestUrl, { authToken: this._authToken })
      : null;

    const shN = this.manifest.shN;
    const shFile = shN ? (shN.centroidsFile || shN.file || null) : null;
    if (shN && Number(shN.count) > 0 && shFile) {
      const shUrl = resolveAssetUrl(shFile, this.manifestUrl, { authToken: this._authToken });
      const buf = await this._fetchArrayBuffer(shUrl, signal);
      if (this._destroyed || signal?.aborted) throw makeAbortError();
      this.shPalette = decodeShPalette(buf, shN);
    } else {
      this.shPalette = null;
    }

    return {
      shPalette: this.shPalette,
      audioUrl: this.audioUrl,
      tables: this._tables,
    };
  }

  hasFrame(frameIndex) {
    return this._cache.has(frameIndex);
  }

  /**
   * Returns `targetFrame` if cached, otherwise the closest cached frame within
   * `[target - maxBehind, target + maxAhead]` (preferring minimal temporal distance)
   * so playback never stalls on an old GPU frame if a single frame arrives 5 ms late.
   */
  findNearestCachedFrame(targetFrame, { maxBehind = 8, maxAhead = 2, loop = this._loop } = {}) {
    if (this.numFrames <= 0 || this._cache.size === 0) return -1;
    const center = this._normalizeFrameIndex(targetFrame, loop);
    if (this._cache.has(center)) return center;
    const maxStep = Math.max(maxBehind, maxAhead);
    for (let d = 1; d <= maxStep; d++) {
      if (d <= maxBehind) {
        const prev = loop
          ? (((center - d) % this.numFrames) + this.numFrames) % this.numFrames
          : center - d;
        if (prev >= 0 && prev < this.numFrames && this._cache.has(prev)) return prev;
      }
      if (d <= maxAhead) {
        const next = loop ? (center + d) % this.numFrames : center + d;
        if (next >= 0 && next < this.numFrames && this._cache.has(next)) return next;
      }
    }
    return -1;
  }

  getFrame(frameIndex) {
    const entry = this._cache.get(frameIndex);
    if (!entry) return null;
    entry.lastAccess = ++this._accessSeq;
    return entry.frame;
  }

  setLoadDetailLayer(flag) {
    this._loadDetailLayer = Boolean(flag);
  }

  setFirstFrameLoadMs(ms) {
    const val = Number(ms);
    if (Number.isFinite(val) && val >= 0) {
      this._firstFrameLoadMs = val;
    }
  }

  _evictIfNeeded() {
    while (this._cache.size > this._maxCachedFrames) {
      let victimKey = -1;
      let victimOutside = false;
      let victimDist = -1;
      let victimAccess = Infinity;

      for (const [idx, entry] of this._cache.entries()) {
        if (idx === this._pinnedFrameIndex || idx === this._activeFrameIndex) continue;
        const outside = !this._windowSet.has(idx);
        const dist = this._frameDistance(idx, this._activeFrameIndex, this._loop);
        if (
          victimKey === -1 ||
          (outside && !victimOutside) ||
          (outside === victimOutside &&
            (dist > victimDist || (dist === victimDist && entry.lastAccess < victimAccess)))
        ) {
          victimKey = idx;
          victimOutside = outside;
          victimDist = dist;
          victimAccess = entry.lastAccess;
        }
      }

      if (victimKey === -1) break;
      const evicted = this._cache.get(victimKey);
      this._cache.delete(victimKey);
      this._cpuFrameCacheBytes = Math.max(0, this._cpuFrameCacheBytes - (evicted?.frame?.byteSize || 0));
      this._evictedFrameCount += 1;
      if (this._onFrameEvicted) {
        try {
          this._onFrameEvicted(victimKey);
        } catch (_) {}
      }
      if (this._useWorker && !this._workerInitFailed) {
        this._recycleFrameBuffers(evicted?.frame);
      }
    }
  }

  _insertFrame(frame) {
    const prev = this._cache.get(frame.frameIndex);
    if (prev) {
      this._cpuFrameCacheBytes = Math.max(0, this._cpuFrameCacheBytes - (prev.frame?.byteSize || 0));
    }
    this._cache.set(frame.frameIndex, { frame, lastAccess: ++this._accessSeq });
    this._cpuFrameCacheBytes += frame.byteSize;
    if (this._cpuFrameCacheBytes > this._peakCpuFrameCacheBytes) {
      this._peakCpuFrameCacheBytes = this._cpuFrameCacheBytes;
    }
    if (this._onFrameReady) {
      try {
        this._onFrameReady(frame);
      } catch (_) {}
    }
    this._evictIfNeeded();
  }

  _startFetch(frameIndex, priority = "high") {
    const existing = this._inFlight.get(frameIndex);
    if (existing) {
      if (priority === "high") existing.priority = "high";
      return existing;
    }

    const abortCtrl = new AbortController();
    const meta = this._getFrameMeta(frameIndex);
    const baseFile = meta.baseFile || meta.base || meta.file;
    if (!baseFile) {
      throw new Error(`Manifest missing baseFile for frame ${frameIndex}.`);
    }
    const baseUrl = resolveAssetUrl(baseFile, this.manifestUrl, { authToken: this._authToken });
    const rawDetailFile = meta.detailFile ?? meta.detail ?? null;
    const hasDetail =
      this._loadDetailLayer &&
      Boolean(rawDetailFile) &&
      meta.detailCount !== 0;
    const detailUrl = hasDetail
      ? resolveAssetUrl(rawDetailFile, this.manifestUrl, { authToken: this._authToken })
      : null;

    const t0 = this._nowFn();
    const record = {
      frameIndex,
      abortCtrl,
      priority,
      withDetail: hasDetail,
      promise: null,
    };

    record.promise = (async () => {
      try {
        let frame = null;
        let rawCached = this._rawBaseStore.get(frameIndex) || null;
        if (!rawCached && this._remotePreloadMode) {
          // Remote mode: always store compact raw base .fgs in RAM first (0 repeat network fetches ever!)
          const baseBuf = await this._fetchArrayBuffer(baseUrl, abortCtrl.signal);
          if (this._destroyed || abortCtrl.signal.aborted) {
            throw makeAbortError();
          }
          if (!this._rawBaseStore.has(frameIndex)) {
            this._rawBaseStore.set(frameIndex, baseBuf);
            this._remoteRawStoreBytes += baseBuf.byteLength;
          }
          rawCached = this._rawBaseStore.get(frameIndex) || baseBuf;
        }
        if (rawCached) {
          // Remote preloaded raw .fgs hit: decode purely from local RAM (0 network requests!)
          if (this._useWorker && !this._workerInitFailed) {
            try {
              const wp = this._decodeRawInWorker(frameIndex, rawCached, abortCtrl.signal);
              if (wp) frame = await wp;
            } catch (workerErr) {
              if (this._destroyed || abortCtrl.signal.aborted || workerErr?.name === "AbortError") {
                throw makeAbortError();
              }
              this._disableWorkerPool(workerErr);
            }
          }
          if (!frame) {
            frame = decodeFgsFrame(rawCached, null, this._tables, {
              halfFloatCovariance: this._halfFloatCovariance,
              covScale: this._covScale,
            });
          }
        } else {
          if (this._useWorker && !this._workerInitFailed) {
            try {
              const wp = this._loadFrameInWorker(frameIndex, baseUrl, detailUrl, abortCtrl.signal);
              if (wp) {
                frame = await wp;
              }
            } catch (workerErr) {
              if (this._destroyed || abortCtrl.signal.aborted || workerErr?.name === "AbortError") {
                throw makeAbortError();
              }
              // Fall back cleanly to main-thread fetch+decode if worker failed to boot
              this._disableWorkerPool(workerErr);
            }
          }
          if (!frame) {
            const [baseBuf, detailBuf] = await Promise.all([
              this._fetchArrayBuffer(baseUrl, abortCtrl.signal),
              detailUrl ? this._fetchArrayBuffer(detailUrl, abortCtrl.signal) : Promise.resolve(null),
            ]);
            if (this._destroyed || abortCtrl.signal.aborted) {
              throw makeAbortError();
            }
            if (this._remotePreloadMode && !this._rawBaseStore.has(frameIndex)) {
              this._rawBaseStore.set(frameIndex, baseBuf);
              this._remoteRawStoreBytes += baseBuf.byteLength;
            }
            frame = decodeFgsFrame(baseBuf, detailBuf, this._tables, {
              halfFloatCovariance: this._halfFloatCovariance,
              covScale: this._covScale,
            });
          }
        }
        if (this._destroyed || abortCtrl.signal.aborted) {
          throw makeAbortError();
        }
        if (this._firstFrameLoadMs === null) {
          this._firstFrameLoadMs = Math.max(0, this._nowFn() - t0);
        }
        this._insertFrame(frame);
        return frame;
      } finally {
        if (this._inFlight.get(frameIndex) === record) {
          this._inFlight.delete(frameIndex);
        }
        if (!this._destroyed) {
          this._pumpPrefetch();
        }
      }
    })();

    this._inFlight.set(frameIndex, record);
    return record;
  }

  _pumpPrefetch() {
    if (this._destroyed || this.numFrames <= 0) return;
    while (this._inFlight.size < this._prefetchConcurrency && this._prefetchQueue.length > 0) {
      const idx = this._prefetchQueue.shift();
      if (this._cache.has(idx) || this._inFlight.has(idx) || !this._windowSet.has(idx)) {
        continue;
      }
      const rec = this._startFetch(idx, "prefetch");
      // Swallow background AbortError / transient prefetch errors to avoid unhandled rejections.
      rec.promise.catch(() => {});
    }
  }

  _abortOutOfWindowFetches(abortHighPriority = false) {
    const hysteresisDist = abortHighPriority ? 0 : Math.max(8, this._windowAhead + 4);
    const maxBehindBeforeAbort = Math.max(8, this._windowBack);
    for (const [idx, rec] of this._inFlight.entries()) {
      if (this._windowSet.has(idx)) continue;
      if (!abortHighPriority && rec.priority === "high") continue;
      if (!abortHighPriority) {
        const behindDist = this._loop
          ? (((this._activeFrameIndex - idx) % this.numFrames) + this.numFrames) % this.numFrames
          : this._activeFrameIndex - idx;
        const isStaleBehind =
          this._playing &&
          this.numFrames > 0 &&
          behindDist > maxBehindBeforeAbort &&
          behindDist <= this.numFrames * 0.5;
        if (
          !isStaleBehind &&
          this._frameDistance(idx, this._activeFrameIndex, this._loop) <= hysteresisDist
        ) {
          continue;
        }
      }
      this._inFlight.delete(idx);
      this._abortedFetchCount += 1;
      try {
        rec.abortCtrl.abort();
      } catch (_) {}
    }
  }

  async ensureFrame(frameIndex, { priority = "high", signal = null } = {}) {
    if (this._destroyed) throw makeAbortError("FrameStreamManager is destroyed.");
    if (signal?.aborted) throw makeAbortError();
    const idx = this._normalizeFrameIndex(frameIndex, this._loop);

    const cached = this._cache.get(idx);
    if (cached) {
      cached.lastAccess = ++this._accessSeq;
      this._cacheHits += 1;
      return cached.frame;
    }

    this._cacheMisses += 1;
    const rec = this._startFetch(idx, priority);
    if (!signal) {
      return rec.promise;
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(makeAbortError());
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      rec.promise.then(
        (frame) => {
          signal.removeEventListener("abort", onAbort);
          resolve(frame);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  updatePlayhead(frameIndex, { playing = true, loop = true, startPrefetch = true } = {}) {
    if (this._destroyed || this.numFrames <= 0) return [];
    this._loop = Boolean(loop);
    this._playing = Boolean(playing);
    const idx = this._normalizeFrameIndex(frameIndex, this._loop);
    this._activeFrameIndex = idx;
    this._pinnedFrameIndex = idx;

    const order = this._computeWindowOrder(idx, this._loop);
    this._windowSet = new Set(order);

    // Abort stale in-flight prefetches that fell far outside the new sliding window
    this._abortOutOfWindowFetches(false);

    // Enforce bounded cache size (never evicting pinned/active frame)
    this._evictIfNeeded();

    this._prefetchQueue = [];
    if (playing) {
      const aheadLimit = Math.min(order.length, 1 + this._windowAhead);
      const startOffset =
        !this._cache.has(idx) && !this._inFlight.has(idx) && aheadLimit > 2 ? 2 : 0;
      for (let i = startOffset; i < aheadLimit; i++) {
        const f = order[i];
        if (!this._cache.has(f) && !this._inFlight.has(f)) {
          this._prefetchQueue.push(f);
        }
      }
      for (let i = 0; i < startOffset; i++) {
        const f = order[i];
        if (!this._cache.has(f) && !this._inFlight.has(f)) {
          this._prefetchQueue.push(f);
        }
      }
    } else {
      for (let i = 0; i < order.length; i++) {
        const f = order[i];
        if (!this._cache.has(f) && !this._inFlight.has(f)) {
          this._prefetchQueue.push(f);
        }
      }
    }

    if (startPrefetch) {
      this._pumpPrefetch();
    }
    return order;
  }

  async seekToFrame(frameIndex, { loop = true, playing = false, signal = null } = {}) {
    if (this._destroyed) throw makeAbortError("FrameStreamManager is destroyed.");
    this._loop = Boolean(loop);
    const target = this._normalizeFrameIndex(frameIndex, this._loop);
    const t0 = this._nowFn();

    this._activeFrameIndex = target;
    this._pinnedFrameIndex = target;
    const order = this._computeWindowOrder(target, this._loop);
    this._windowSet = new Set(order);

    // Immediately abort stale out-of-window fetches (including stale seeks) so target frame gets full bandwidth
    this._abortOutOfWindowFetches(true);
    this._evictIfNeeded();

    // Queue surrounding frames AFTER starting high-priority target frame fetch
    this._prefetchQueue = [];
    for (let i = 0; i < order.length; i++) {
      const f = order[i];
      if (f !== target && !this._cache.has(f) && !this._inFlight.has(f)) {
        this._prefetchQueue.push(f);
      }
    }

    const frame = await this.ensureFrame(target, { priority: "high", signal });
    const seekMs = Math.max(0, this._nowFn() - t0);
    this._lastSeekLoadMs = seekMs;
    this._seekLatenciesMs.push(seekMs);
    if (this._seekLatenciesMs.length > 256) {
      this._seekLatenciesMs.shift();
    }

    if (!this._destroyed) {
      this._pumpPrefetch();
    }
    return frame;
  }

  getStats() {
    const sortedSeeks = this._seekLatenciesMs.slice().sort((a, b) => a - b);
    const cachedFrames = Array.from(this._cache.keys()).sort((a, b) => a - b);
    return {
      activeFrameIndex: this._activeFrameIndex,
      pinnedFrameIndex: this._pinnedFrameIndex,
      numFrames: this.numFrames,
      loadDetailLayer: this._loadDetailLayer,
      halfFloatCovariance: this._halfFloatCovariance,
      cachedFrameCount: this._cache.size,
      cachedFrames,
      windowBack: this._windowBack,
      windowAhead: this._windowAhead,
      maxCachedFrames: this._maxCachedFrames,
      prefetchConcurrency: this._prefetchConcurrency,
      evictedFrameCount: this._evictedFrameCount,
      cacheHits: this._cacheHits,
      cacheMisses: this._cacheMisses,
      abortedFetchCount: this._abortedFetchCount,
      bytesFetched: this._bytesFetched,
      cpuFrameCacheBytes: this._cpuFrameCacheBytes,
      peakCpuFrameCacheBytes: this._peakCpuFrameCacheBytes,
      firstFrameLoadMs: roundNum(this._firstFrameLoadMs, 2),
      lastSeekLoadMs: roundNum(this._lastSeekLoadMs, 2),
      seekCount: this._seekLatenciesMs.length,
      seekP50Ms: roundNum(percentileSorted(sortedSeeks, 0.5), 2),
      seekP95Ms: roundNum(percentileSorted(sortedSeeks, 0.95), 2),
      seekMaxMs: sortedSeeks.length > 0 ? roundNum(sortedSeeks[sortedSeeks.length - 1], 2) : null,
      inFlightCount: this._inFlight.size,
      remotePreloadMode: this._remotePreloadMode,
      remotePreloadedFrames: this._rawBaseStore.size,
      remoteRawStoreBytes: this._remoteRawStoreBytes,
      remotePreloadMs: roundNum(this._remotePreloadMs, 1),
      networkFetchCount: this._networkFetchCount,
    };
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._rawBaseStore.clear();
    this._remoteRawStoreBytes = 0;
    this._frameBufferPool.length = 0;
    this._sorterBufferPool.length = 0;
    this._rawScratchPool.length = 0;
    for (const [, rec] of this._inFlight.entries()) {
      try {
        rec.abortCtrl.abort();
      } catch (_) {}
    }
    this._inFlight.clear();
    for (const s of this._workers) {
      s.worker.onmessage = null;
      s.worker.onerror = null;
      try { s.worker.terminate(); } catch (_) {}
    }
    this._workers = [];
    for (const job of this._workerJobs.values()) {
      try { job.reject(makeAbortError("FrameStreamManager destroyed")); } catch (_) {}
    }
    this._workerJobs.clear();
    this._prefetchQueue = [];
    this._windowSet.clear();
    const cachedKeys = Array.from(this._cache.keys());
    this._cache.clear();
    this._cpuFrameCacheBytes = 0;
    if (this._onFrameEvicted) {
      for (const idx of cachedKeys) {
        try {
          this._onFrameEvicted(idx);
        } catch (_) {}
      }
    }
  }
}
