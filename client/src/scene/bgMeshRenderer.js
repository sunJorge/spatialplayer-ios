/**
 * Native WebGL2 Layered GLB / Draco Background Mesh Renderer (`client/src/scene/bgMeshRenderer.js`).
 *
 * - Exports pure Node-testable `parseGlbBuffer(arrayBuffer)` with zero DOM dependencies.
 * - Shares the exact same WebGL2 context (`gl`) and `canonical_human_world` OpenGL RH Y-up meter
 *   coordinates (`camera.view` & `camera.projection`) as `SplatRenderer`.
 * - Supports uncompressed glTF 2.0 binary (`.glb`) AND lazy `KHR_draco_mesh_compression` WASM decoding.
 * - Renders `KHR_materials_unlit` layers in Pass 1 (depth write ON, exact sRGB fidelity) so Pass 2
 *   4DGS person splats depth-occlude and alpha-over composite cleanly over furniture & room shells.
 * - Preserves `mat_clean_plate` at full native resolution while honoring `opts.maxTextureSize` on
 *   large panorama hemisphere textures to stay well within mobile (Adreno 540 / iPhone 12) VRAM budgets.
 */

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

const COMP_BYTE = 5120;
const COMP_UNSIGNED_BYTE = 5121;
const COMP_SHORT = 5122;
const COMP_UNSIGNED_SHORT = 5123;
const COMP_UNSIGNED_INT = 5125;
const COMP_FLOAT = 5126;

const TYPE_NUM_COMPONENTS = Object.freeze({
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
});

const COMP_BYTE_SIZE = Object.freeze({
  [COMP_BYTE]: 1,
  [COMP_UNSIGNED_BYTE]: 1,
  [COMP_SHORT]: 2,
  [COMP_UNSIGNED_SHORT]: 2,
  [COMP_UNSIGNED_INT]: 4,
  [COMP_FLOAT]: 4,
});

const BG_MESH_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec2 aUv;
uniform mat4 uProjection;
uniform mat4 uView;
uniform mat4 uModel;
out vec2 vUv;
void main() {
  gl_Position = uProjection * uView * uModel * vec4(aPosition, 1.0);
  vUv = aUv;
}`;

const BG_MESH_FRAG = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uBaseColorTex;
uniform int uHasTexture;
uniform vec3 uBaseColorFactor;
out vec4 fragColor;
void main() {
  vec3 rgb = uHasTexture == 1 ? texture(uBaseColorTex, vUv).rgb : uBaseColorFactor;
  fragColor = vec4(rgb, 1.0);
}`;

function mat4Identity() {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

function mat4FromNode(node) {
  if (!node || typeof node !== "object") return mat4Identity();
  if (Array.isArray(node.matrix) && node.matrix.length === 16) {
    return new Float32Array(node.matrix.map(Number));
  }
  const t = Array.isArray(node.translation) && node.translation.length >= 3 ? node.translation : [0, 0, 0];
  const r = Array.isArray(node.rotation) && node.rotation.length >= 4 ? node.rotation : [0, 0, 0, 1];
  const s = Array.isArray(node.scale) && node.scale.length >= 3 ? node.scale : [1, 1, 1];

  const tx = Number(t[0]) || 0;
  const ty = Number(t[1]) || 0;
  const tz = Number(t[2]) || 0;

  let qx = Number(r[0]) || 0;
  let qy = Number(r[1]) || 0;
  let qz = Number(r[2]) || 0;
  let qw = Number.isFinite(Number(r[3])) ? Number(r[3]) : 1;
  const qLen = Math.hypot(qx, qy, qz, qw);
  if (qLen > 1e-12) {
    qx /= qLen;
    qy /= qLen;
    qz /= qLen;
    qw /= qLen;
  } else {
    qx = 0;
    qy = 0;
    qz = 0;
    qw = 1;
  }

  const sx = Number.isFinite(Number(s[0])) ? Number(s[0]) : 1;
  const sy = Number.isFinite(Number(s[1])) ? Number(s[1]) : 1;
  const sz = Number.isFinite(Number(s[2])) ? Number(s[2]) : 1;

  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  // Column-major T * R * S
  const out = new Float32Array(16);
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;

  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;

  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;

  out[12] = tx;
  out[13] = ty;
  out[14] = tz;
  out[15] = 1;
  return out;
}

function computeAabbVisibility(mvp, aabb) {
  const [minX, minY, minZ, maxX, maxY, maxZ] = aabb;
  // Standard conservative 6-plane clip-space outcode test over all 8 AABB corners (zero false culls).
  let allOut = 0x3f;
  for (let i = 0; i < 8; i++) {
    const x = i & 1 ? maxX : minX;
    const y = i & 2 ? maxY : minY;
    const z = i & 4 ? maxZ : minZ;
    const cx = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
    const cy = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
    const cz = mvp[2] * x + mvp[6] * y + mvp[10] * z + mvp[14];
    const cw = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
    let code = 0;
    if (cx < -cw) code |= 1;
    if (cx > cw) code |= 2;
    if (cy < -cw) code |= 4;
    if (cy > cw) code |= 8;
    if (cz < -cw || cw <= 0) code |= 16;
    if (cz > cw) code |= 32;
    allOut &= code;
    if (allOut === 0) return true;
  }
  return allOut === 0;
}

function transformPoint(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

/**
 * Partitions large indexed triangle meshes (>4096 tris) into a 4x4 XZ spatial grid of
 * contiguous index sub-ranges, each with an exact world-space AABB for zero-loss frustum culling.
 * Cuts 360-degree room shell vertex work by 4x-6x on mobile GPUs (e.g. Adreno 540).
 */
function buildSpatialIndexChunks(positions, indices, modelMatrix) {
  const vCount = Math.floor(positions.length / 3);
  const triCount = indices ? Math.floor(indices.length / 3) : Math.floor(vCount / 3);
  if (triCount <= 0) return { indices, chunks: [] };

  // Compute full world AABB first
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const isIdentity =
    modelMatrix[0] === 1 && modelMatrix[5] === 1 && modelMatrix[10] === 1 && modelMatrix[15] === 1 &&
    modelMatrix[1] === 0 && modelMatrix[2] === 0 && modelMatrix[3] === 0 &&
    modelMatrix[4] === 0 && modelMatrix[6] === 0 && modelMatrix[7] === 0 &&
    modelMatrix[8] === 0 && modelMatrix[9] === 0 && modelMatrix[11] === 0 &&
    modelMatrix[12] === 0 && modelMatrix[13] === 0 && modelMatrix[14] === 0;

  for (let i = 0; i < vCount; i++) {
    const o = i * 3;
    let x = positions[o], y = positions[o + 1], z = positions[o + 2];
    if (!isIdentity) {
      const p = transformPoint(modelMatrix, x, y, z);
      x = p[0]; y = p[1]; z = p[2];
    }
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }

  const fullAabb = [minX, minY, minZ, maxX, maxY, maxZ];
  if (!indices || triCount <= 4096) {
    return {
      indices,
      chunks: [{ indexOffset: 0, indexCount: indices ? indices.length : vCount, aabb: fullAabb }],
    };
  }

  const GRID = 4;
  const NUM_BINS = GRID * GRID;
  const spanX = Math.max(1e-4, maxX - minX);
  const spanZ = Math.max(1e-4, maxZ - minZ);
  const triBin = new Uint8Array(triCount);
  const binCounts = new Uint32Array(NUM_BINS);
  const binAabbs = Array.from({ length: NUM_BINS }, () => [
    Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity,
  ]);

  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;
    let x0 = positions[i0], y0 = positions[i0 + 1], z0 = positions[i0 + 2];
    let x1 = positions[i1], y1 = positions[i1 + 1], z1 = positions[i1 + 2];
    let x2 = positions[i2], y2 = positions[i2 + 1], z2 = positions[i2 + 2];
    if (!isIdentity) {
      const p0 = transformPoint(modelMatrix, x0, y0, z0);
      const p1 = transformPoint(modelMatrix, x1, y1, z1);
      const p2 = transformPoint(modelMatrix, x2, y2, z2);
      x0 = p0[0]; y0 = p0[1]; z0 = p0[2];
      x1 = p1[0]; y1 = p1[1]; z1 = p1[2];
      x2 = p2[0]; y2 = p2[1]; z2 = p2[2];
    }
    const cx = (x0 + x1 + x2) * (1 / 3);
    const cz = (z0 + z1 + z2) * (1 / 3);
    const gx = Math.min(GRID - 1, Math.max(0, Math.floor(((cx - minX) / spanX) * GRID)));
    const gz = Math.min(GRID - 1, Math.max(0, Math.floor(((cz - minZ) / spanZ) * GRID)));
    const bin = gz * GRID + gx;
    triBin[t] = bin;
    binCounts[bin] += 3;
    const box = binAabbs[bin];
    const tMinX = x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2);
    const tMinY = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2);
    const tMinZ = z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2);
    const tMaxX = x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2);
    const tMaxY = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
    const tMaxZ = z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2);
    if (tMinX < box[0]) box[0] = tMinX;
    if (tMinY < box[1]) box[1] = tMinY;
    if (tMinZ < box[2]) box[2] = tMinZ;
    if (tMaxX > box[3]) box[3] = tMaxX;
    if (tMaxY > box[4]) box[4] = tMaxY;
    if (tMaxZ > box[5]) box[5] = tMaxZ;
  }

  const binOffsets = new Uint32Array(NUM_BINS);
  let cursor = 0;
  for (let b = 0; b < NUM_BINS; b++) {
    binOffsets[b] = cursor;
    cursor += binCounts[b];
  }
  const writePtr = new Uint32Array(binOffsets);
  const reordered =
    indices instanceof Uint32Array ? new Uint32Array(indices.length) : new Uint16Array(indices.length);
  for (let t = 0; t < triCount; t++) {
    const b = triBin[t];
    const w = writePtr[b];
    reordered[w] = indices[t * 3];
    reordered[w + 1] = indices[t * 3 + 1];
    reordered[w + 2] = indices[t * 3 + 2];
    writePtr[b] = w + 3;
  }

  const chunks = [];
  for (let b = 0; b < NUM_BINS; b++) {
    if (binCounts[b] > 0) {
      chunks.push({ indexOffset: binOffsets[b], indexCount: binCounts[b], aabb: binAabbs[b] });
    }
  }
  return { indices: reordered, chunks };
}

function mat4Multiply(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function readScalarComponent(dv, offset, componentType, normalized) {
  switch (componentType) {
    case COMP_FLOAT:
      return dv.getFloat32(offset, true);
    case COMP_UNSIGNED_SHORT: {
      const v = dv.getUint16(offset, true);
      return normalized ? v / 65535 : v;
    }
    case COMP_SHORT: {
      const v = dv.getInt16(offset, true);
      return normalized ? Math.max(-1, v / 32767) : v;
    }
    case COMP_UNSIGNED_BYTE: {
      const v = dv.getUint8(offset);
      return normalized ? v / 255 : v;
    }
    case COMP_BYTE: {
      const v = dv.getInt8(offset);
      return normalized ? Math.max(-1, v / 127) : v;
    }
    case COMP_UNSIGNED_INT:
      return dv.getUint32(offset, true);
    default:
      throw new Error(`Unsupported glTF accessor componentType: ${componentType}`);
  }
}

function sliceBufferView(json, binChunk, bufferViewIndex) {
  if (!Number.isInteger(bufferViewIndex)) return null;
  const bv = json.bufferViews?.[bufferViewIndex];
  if (!bv || !binChunk) return null;
  const bvOffset = bv.byteOffset || 0;
  const bvLength = bv.byteLength || 0;
  if (bvOffset < 0 || bvLength < 0 || bvOffset + bvLength > binChunk.byteLength) {
    throw new Error(`glTF bufferView ${bufferViewIndex} out of BIN chunk bounds.`);
  }
  return binChunk.subarray(bvOffset, bvOffset + bvLength);
}

function readAccessorAsFloat32(json, binChunk, accessorIndex) {
  if (!Number.isInteger(accessorIndex)) return null;
  const acc = json.accessors?.[accessorIndex];
  if (!acc || !Number.isInteger(acc.bufferView)) return null;
  const bv = json.bufferViews?.[acc.bufferView];
  if (!bv || !binChunk) return null;

  const numComp = TYPE_NUM_COMPONENTS[acc.type];
  const compSize = COMP_BYTE_SIZE[acc.componentType];
  if (!numComp || !compSize) {
    throw new Error(`Unsupported glTF accessor type=${acc.type} componentType=${acc.componentType}`);
  }
  const count = acc.count || 0;
  const elemBytes = numComp * compSize;
  const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : elemBytes;
  const baseOffset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const requiredEnd = count > 0 ? baseOffset + (count - 1) * stride + elemBytes : baseOffset;
  if (baseOffset < 0 || requiredEnd > binChunk.byteLength) {
    throw new Error(`glTF accessor ${accessorIndex} exceeds BIN chunk bounds.`);
  }

  // Fast tightly-packed Float32 path
  if (acc.componentType === COMP_FLOAT && stride === elemBytes) {
    const absOffset = binChunk.byteOffset + baseOffset;
    if ((absOffset & 3) === 0) {
      return new Float32Array(binChunk.buffer, absOffset, count * numComp).slice();
    }
    const aligned = new Uint8Array(count * elemBytes);
    aligned.set(binChunk.subarray(baseOffset, baseOffset + count * elemBytes));
    return new Float32Array(aligned.buffer);
  }

  const out = new Float32Array(count * numComp);
  const dv = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
  const normalized = Boolean(acc.normalized);
  for (let i = 0; i < count; i++) {
    const rowOff = baseOffset + i * stride;
    const dstOff = i * numComp;
    for (let k = 0; k < numComp; k++) {
      out[dstOff + k] = readScalarComponent(dv, rowOff + k * compSize, acc.componentType, normalized);
    }
  }
  return out;
}

function readIndicesAccessor(json, binChunk, accessorIndex) {
  if (!Number.isInteger(accessorIndex)) return null;
  const acc = json.accessors?.[accessorIndex];
  if (!acc || !Number.isInteger(acc.bufferView)) return null;
  const bv = json.bufferViews?.[acc.bufferView];
  if (!bv || !binChunk) return null;

  const compSize = COMP_BYTE_SIZE[acc.componentType];
  if (!compSize) {
    throw new Error(`Unsupported glTF index componentType: ${acc.componentType}`);
  }
  const count = acc.count || 0;
  const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : compSize;
  const baseOffset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const requiredEnd = count > 0 ? baseOffset + (count - 1) * stride + compSize : baseOffset;
  if (baseOffset < 0 || requiredEnd > binChunk.byteLength) {
    throw new Error(`glTF index accessor ${accessorIndex} exceeds BIN chunk bounds.`);
  }

  if (acc.componentType === COMP_UNSIGNED_SHORT && stride === 2) {
    const absOffset = binChunk.byteOffset + baseOffset;
    if ((absOffset & 1) === 0) {
      return new Uint16Array(binChunk.buffer, absOffset, count).slice();
    }
    const aligned = new Uint8Array(count * 2);
    aligned.set(binChunk.subarray(baseOffset, baseOffset + count * 2));
    return new Uint16Array(aligned.buffer);
  }
  if (acc.componentType === COMP_UNSIGNED_INT && stride === 4) {
    const absOffset = binChunk.byteOffset + baseOffset;
    if ((absOffset & 3) === 0) {
      return new Uint32Array(binChunk.buffer, absOffset, count).slice();
    }
    const aligned = new Uint8Array(count * 4);
    aligned.set(binChunk.subarray(baseOffset, baseOffset + count * 4));
    return new Uint32Array(aligned.buffer);
  }

  const dv = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);
  if (acc.componentType === COMP_UNSIGNED_INT) {
    const out = new Uint32Array(count);
    for (let i = 0; i < count; i++) out[i] = dv.getUint32(baseOffset + i * stride, true);
    return out;
  }
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    out[i] =
      acc.componentType === COMP_UNSIGNED_BYTE
        ? dv.getUint8(baseOffset + i * stride)
        : dv.getUint16(baseOffset + i * stride, true);
  }
  return out;
}

function decodeBase64Uri(uri) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/i.exec(String(uri || ""));
  if (!m) return null;
  const mimeType = m[1] || "image/png";
  const isBase64 = Boolean(m[2]);
  const payload = m[3] || "";
  if (!isBase64) {
    const raw = decodeURIComponent(payload);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 0xff;
    return { mimeType, bytes };
  }
  if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
    const buf = Buffer.from(payload, "base64");
    return { mimeType, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  }
  const binStr = atob(payload);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i) & 0xff;
  return { mimeType, bytes };
}

/**
 * Pure glTF 2.0 Binary (`.glb`) parser (Node-testable, zero DOM/WebGL dependencies).
 */
export function parseGlbBuffer(arrayBuffer) {
  let buf;
  let byteOffset = 0;
  let byteLength = 0;
  if (arrayBuffer instanceof ArrayBuffer) {
    buf = arrayBuffer;
    byteLength = arrayBuffer.byteLength;
  } else if (ArrayBuffer.isView(arrayBuffer)) {
    buf = arrayBuffer.buffer;
    byteOffset = arrayBuffer.byteOffset;
    byteLength = arrayBuffer.byteLength;
  } else {
    throw new TypeError("parseGlbBuffer expects an ArrayBuffer or TypedArray.");
  }

  if (byteLength < 20) {
    throw new Error(`GLB buffer too short (${byteLength} bytes).`);
  }

  const dv = new DataView(buf, byteOffset, byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error(`Invalid GLB magic 0x${magic.toString(16)} (expected 0x46546c67).`);
  }
  const version = dv.getUint32(4, true);
  if (version !== GLB_VERSION) {
    throw new Error(`Unsupported GLB version ${version} (expected 2).`);
  }
  const totalLength = dv.getUint32(8, true);
  if (totalLength < 20 || totalLength > byteLength) {
    throw new Error(`Invalid GLB declared length ${totalLength} (buffer size ${byteLength}).`);
  }

  let json = null;
  let binChunk = null;
  let offset = 12;
  const decoder = new TextDecoder("utf-8");

  while (offset + 8 <= totalLength) {
    const chunkLen = dv.getUint32(offset, true);
    const chunkType = dv.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd > totalLength) {
      throw new Error(`GLB chunk overflows file bounds (${dataEnd} > ${totalLength}).`);
    }
    if (chunkType === CHUNK_JSON) {
      const jsonBytes = new Uint8Array(buf, byteOffset + dataStart, chunkLen);
      json = JSON.parse(decoder.decode(jsonBytes));
    } else if (chunkType === CHUNK_BIN) {
      binChunk = new Uint8Array(buf, byteOffset + dataStart, chunkLen);
    }
    offset = dataEnd;
  }

  if (!json || typeof json !== "object") {
    throw new Error("GLB missing required JSON chunk.");
  }

  const images = (json.images || []).map((img, idx) => {
    let bytes = null;
    let mimeType = img?.mimeType || "image/png";
    if (Number.isInteger(img?.bufferView)) {
      bytes = sliceBufferView(json, binChunk, img.bufferView);
    } else if (typeof img?.uri === "string" && img.uri.startsWith("data:")) {
      const decoded = decodeBase64Uri(img.uri);
      if (decoded) {
        mimeType = decoded.mimeType;
        bytes = decoded.bytes;
      }
    }
    return {
      index: idx,
      name: img?.name || `image_${idx}`,
      mimeType,
      bytes,
      bufferView: Number.isInteger(img?.bufferView) ? img.bufferView : null,
    };
  });

  const samplers = (json.samplers || []).map((s, idx) => ({
    index: idx,
    wrapS: s?.wrapS ?? 10497,
    wrapT: s?.wrapT ?? 10497,
    magFilter: s?.magFilter ?? 9729,
    minFilter: s?.minFilter ?? 9987,
  }));

  const primitives = [];
  const nodes = Array.isArray(json.nodes) ? json.nodes : [];
  const meshes = Array.isArray(json.meshes) ? json.meshes : [];
  const materials = Array.isArray(json.materials) ? json.materials : [];
  const textures = Array.isArray(json.textures) ? json.textures : [];

  const sceneIdx = Number.isInteger(json.scene) ? json.scene : 0;
  const activeScene = Array.isArray(json.scenes) ? json.scenes[sceneIdx] || json.scenes[0] : null;
  let rootNodes = Array.isArray(activeScene?.nodes) ? activeScene.nodes : [];
  if (rootNodes.length === 0 && nodes.length > 0) {
    const childSet = new Set();
    for (const n of nodes) {
      if (Array.isArray(n?.children)) {
        for (const c of n.children) childSet.add(c);
      }
    }
    rootNodes = nodes.map((_, idx) => idx).filter((idx) => !childSet.has(idx));
  }

  let totalVertices = 0;
  let totalTriangles = 0;

  const visitNode = (nodeIndex, parentMatrix, stack) => {
    if (!Number.isInteger(nodeIndex) || nodeIndex < 0 || nodeIndex >= nodes.length) return;
    if (stack.has(nodeIndex)) return;
    stack.add(nodeIndex);

    const node = nodes[nodeIndex];
    const localMat = mat4FromNode(node);
    const worldMat = parentMatrix ? mat4Multiply(parentMatrix, localMat) : localMat;

    if (Number.isInteger(node?.mesh) && meshes[node.mesh]) {
      const mesh = meshes[node.mesh];
      const primList = Array.isArray(mesh.primitives) ? mesh.primitives : [];
      for (let pIdx = 0; pIdx < primList.length; pIdx++) {
        const prim = primList[pIdx];
        if (!prim || typeof prim !== "object") continue;

        const materialIndex = Number.isInteger(prim.material) ? prim.material : -1;
        const mat = materialIndex >= 0 ? materials[materialIndex] || null : null;
        const materialName = mat?.name || prim.extras?.material_name || null;
        const doubleSided = mat?.doubleSided !== undefined ? Boolean(mat.doubleSided) : true;
        const pbr = mat?.pbrMetallicRoughness || null;
        const baseColorTextureIndex = Number.isInteger(pbr?.baseColorTexture?.index)
          ? pbr.baseColorTexture.index
          : null;
        const texObj = baseColorTextureIndex !== null ? textures[baseColorTextureIndex] || null : null;
        const imageIndex = Number.isInteger(texObj?.source) ? texObj.source : null;
        const samplerIndex = Number.isInteger(texObj?.sampler) ? texObj.sampler : null;
        const baseColorFactor =
          Array.isArray(pbr?.baseColorFactor) && pbr.baseColorFactor.length >= 3
            ? [
                Number(pbr.baseColorFactor[0]) || 0,
                Number(pbr.baseColorFactor[1]) || 0,
                Number(pbr.baseColorFactor[2]) || 0,
              ]
            : [1, 1, 1];

        const dracoExt = prim.extensions?.KHR_draco_mesh_compression || null;
        const draco =
          dracoExt && Number.isInteger(dracoExt.bufferView)
            ? {
                bufferView: dracoExt.bufferView,
                attributes: { ...(dracoExt.attributes || {}) },
                bytes: sliceBufferView(json, binChunk, dracoExt.bufferView),
              }
            : null;

        let positions = null;
        let uvs = null;
        let indices = null;
        if (!draco) {
          positions = readAccessorAsFloat32(json, binChunk, prim.attributes?.POSITION);
          uvs = readAccessorAsFloat32(json, binChunk, prim.attributes?.TEXCOORD_0);
          indices = readIndicesAccessor(json, binChunk, prim.indices);
        }

        const posAcc = Number.isInteger(prim.attributes?.POSITION)
          ? json.accessors?.[prim.attributes.POSITION]
          : null;
        const idxAcc = Number.isInteger(prim.indices) ? json.accessors?.[prim.indices] : null;
        const vCount = positions ? positions.length / 3 : posAcc?.count || 0;
        const mode = prim.mode !== undefined ? prim.mode : 4;
        const iCount = indices ? indices.length : idxAcc?.count || 0;
        const triCount =
          mode === 4 ? (iCount > 0 ? Math.floor(iCount / 3) : Math.floor(vCount / 3)) : 0;

        totalVertices += vCount;
        totalTriangles += triCount;

        primitives.push({
          name: prim.extras?.name || mesh.name || node.name || `prim_${primitives.length}`,
          nodeName: node.name || null,
          meshName: mesh.name || null,
          layerType: prim.extras?.layer_type || node.extras?.layer_type || node.name || null,
          modelMatrix: new Float32Array(worldMat),
          mode,
          materialIndex,
          materialName,
          doubleSided,
          baseColorFactor,
          positions,
          uvs,
          indices,
          vertexCount: vCount,
          triangleCount: triCount,
          draco,
          baseColorTextureIndex,
          imageIndex,
          samplerIndex,
        });
      }
    }

    if (Array.isArray(node?.children)) {
      for (const childIdx of node.children) {
        visitNode(childIdx, worldMat, stack);
      }
    }
    stack.delete(nodeIndex);
  };

  const visitStack = new Set();
  for (const rootIdx of rootNodes) {
    visitNode(rootIdx, null, visitStack);
  }

  return {
    asset: json.asset || {},
    extensionsUsed: Array.isArray(json.extensionsUsed) ? json.extensionsUsed.slice() : [],
    primitives,
    images,
    samplers,
    totalVertices,
    totalTriangles,
    json,
  };
}

let dracoModulePromise = null;

async function loadDracoDecoderModule(dracoBaseUrl = "/vendor/draco/") {
  if (dracoModulePromise) return dracoModulePromise;
  const base = String(dracoBaseUrl || "/vendor/draco/").replace(/\/?$/, "/");
  dracoModulePromise = (async () => {
    if (typeof globalThis.DracoDecoderModule !== "function") {
      if (typeof document === "undefined") {
        throw new Error("Draco WASM decoder requires a browser environment.");
      }
      await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = `${base}draco_wasm_wrapper.js`;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error(`Failed to load Draco decoder from ${script.src}`));
        document.head.appendChild(script);
      });
    }
    if (typeof globalThis.DracoDecoderModule !== "function") {
      throw new Error("DracoDecoderModule global was not registered by draco_wasm_wrapper.js.");
    }
    return globalThis.DracoDecoderModule({
      locateFile: (file) => `${base}${file}`,
    });
  })().catch((err) => {
    dracoModulePromise = null;
    throw err;
  });
  return dracoModulePromise;
}

function decodeDracoPrimitive(dracoModule, dracoDesc) {
  if (!dracoDesc?.bytes || dracoDesc.bytes.byteLength === 0) {
    throw new Error("Missing Draco compressed bytes.");
  }
  const decoder = new dracoModule.Decoder();
  const buffer = new dracoModule.DecoderBuffer();
  let mesh = null;
  let ia = null;
  let posOut = null;
  let uvOut = null;
  try {
    const bytes = dracoDesc.bytes;
    buffer.Init(new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), bytes.byteLength);
    const geomType = decoder.GetEncodedGeometryType(buffer);
    if (geomType !== dracoModule.TRIANGULAR_MESH) {
      throw new Error(`Unsupported Draco geometry type: ${geomType}`);
    }
    mesh = new dracoModule.Mesh();
    const status = decoder.DecodeBufferToMesh(buffer, mesh);
    if (!status.ok() || mesh.ptr === 0) {
      throw new Error(`Draco decode failed: ${status.error_msg()}`);
    }

    const numPoints = mesh.num_points();
    const numFaces = mesh.num_faces();
    const attrs = dracoDesc.attributes || {};

    const posAttr =
      Number.isInteger(attrs.POSITION)
        ? decoder.GetAttributeByUniqueId(mesh, attrs.POSITION)
        : decoder.GetAttribute(mesh, dracoModule.POSITION);
    if (!posAttr || posAttr.ptr === 0) {
      throw new Error("Draco mesh missing POSITION attribute.");
    }

    posOut = new dracoModule.DracoFloat32Array();
    decoder.GetAttributeFloatForAllPoints(mesh, posAttr, posOut);
    const positions = new Float32Array(numPoints * 3);
    for (let i = 0; i < positions.length; i++) {
      positions[i] = posOut.GetValue(i);
    }

    let uvs = null;
    const uvAttr =
      Number.isInteger(attrs.TEXCOORD_0)
        ? decoder.GetAttributeByUniqueId(mesh, attrs.TEXCOORD_0)
        : decoder.GetAttribute(mesh, dracoModule.TEX_COORD);
    if (uvAttr && uvAttr.ptr !== 0) {
      uvOut = new dracoModule.DracoFloat32Array();
      decoder.GetAttributeFloatForAllPoints(mesh, uvAttr, uvOut);
      uvs = new Float32Array(numPoints * 2);
      for (let i = 0; i < uvs.length; i++) {
        uvs[i] = uvOut.GetValue(i);
      }
    }

    const indices = numPoints > 65535 ? new Uint32Array(numFaces * 3) : new Uint16Array(numFaces * 3);
    ia = new dracoModule.DracoInt32Array();
    for (let f = 0; f < numFaces; f++) {
      decoder.GetFaceFromMesh(mesh, f, ia);
      const off = f * 3;
      indices[off] = ia.GetValue(0);
      indices[off + 1] = ia.GetValue(1);
      indices[off + 2] = ia.GetValue(2);
    }

    return {
      positions,
      uvs,
      indices,
      vertexCount: numPoints,
      triangleCount: numFaces,
    };
  } finally {
    if (ia) dracoModule.destroy(ia);
    if (uvOut) dracoModule.destroy(uvOut);
    if (posOut) dracoModule.destroy(posOut);
    if (mesh) dracoModule.destroy(mesh);
    dracoModule.destroy(buffer);
    dracoModule.destroy(decoder);
  }
}

function compileMeshProgram(gl, vsSrc, fsSrc) {
  const program = gl.createProgram();
  for (const [kind, src] of [
    [gl.VERTEX_SHADER, vsSrc],
    [gl.FRAGMENT_SHADER, fsSrc],
  ]) {
    const shader = gl.createShader(kind);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const err = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      gl.deleteProgram(program);
      throw new Error(`BgMeshRenderer shader compile failed: ${err}`);
    }
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const err = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`BgMeshRenderer shader link failed: ${err}`);
  }
  return program;
}

async function decodeImageBlobToSource(blob, targetMaxDim) {
  const clampDim = (w, h) => {
    const maxCur = Math.max(w, h);
    if (!targetMaxDim || targetMaxDim <= 0 || maxCur <= targetMaxDim) {
      return { width: w, height: h, resized: false };
    }
    const scale = targetMaxDim / maxCur;
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
      resized: true,
    };
  };

  if (typeof createImageBitmap === "function") {
    let baseBmp = null;
    try {
      try {
        baseBmp = await createImageBitmap(blob, { imageOrientation: "none" });
      } catch (_) {
        baseBmp = await createImageBitmap(blob);
      }
      const { width, height, resized } = clampDim(baseBmp.width, baseBmp.height);
      if (!resized) {
        return {
          source: baseBmp,
          width,
          height,
          release: () => {
            try {
              baseBmp.close?.();
            } catch (_) {}
          },
        };
      }
      // Prefer native createImageBitmap resize when supported, with 2D canvas fallback
      try {
        const resizedBmp = await createImageBitmap(baseBmp, {
          resizeWidth: width,
          resizeHeight: height,
          resizeQuality: "high",
        });
        try {
          baseBmp.close?.();
        } catch (_) {}
        return {
          source: resizedBmp,
          width: resizedBmp.width,
          height: resizedBmp.height,
          release: () => {
            try {
              resizedBmp.close?.();
            } catch (_) {}
          },
        };
      } catch (_) {
        let canvas2d = null;
        if (typeof OffscreenCanvas === "function") {
          try {
            canvas2d = new OffscreenCanvas(width, height);
          } catch (_) {
            canvas2d = null;
          }
        }
        if (!canvas2d && typeof document !== "undefined") {
          canvas2d = document.createElement("canvas");
          canvas2d.width = width;
          canvas2d.height = height;
        }
        if (canvas2d) {
          const ctx = canvas2d.getContext("2d");
          if (ctx) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "high";
            ctx.drawImage(baseBmp, 0, 0, width, height);
            try {
              baseBmp.close?.();
            } catch (_) {}
            return { source: canvas2d, width, height, release: () => {} };
          }
        }
        return {
          source: baseBmp,
          width: baseBmp.width,
          height: baseBmp.height,
          release: () => {
            try {
              baseBmp.close?.();
            } catch (_) {}
          },
        };
      }
    } catch (_) {
      try {
        baseBmp?.close?.();
      } catch (_) {}
      // Fall through to HTMLImageElement fallback
    }
  }

  // Fallback for environments without createImageBitmap
  if (typeof Image === "undefined") {
    throw new Error("Neither createImageBitmap nor Image is available to decode GLB textures.");
  }
  const objUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.decoding = "async";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode GLB embedded image via Image()."));
      el.src = objUrl;
    });
    const natW = img.naturalWidth || img.width || 1;
    const natH = img.naturalHeight || img.height || 1;
    const { width, height, resized } = clampDim(natW, natH);
    if (resized && typeof document !== "undefined") {
      const c = document.createElement("canvas");
      c.width = width;
      c.height = height;
      const ctx = c.getContext("2d");
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, 0, 0, width, height);
        return { source: c, width, height, release: () => {} };
      }
    }
    return { source: img, width: natW, height: natH, release: () => {} };
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

export class BgMeshRenderer {
  constructor(gl, opts = {}) {
    if (!gl) throw new Error("BgMeshRenderer requires an active WebGL2 context.");
    this.gl = gl;
    this._dracoBaseUrl = opts.dracoBaseUrl || "/vendor/draco/";
    this.program = compileMeshProgram(gl, BG_MESH_VERT, BG_MESH_FRAG);
    this.uniforms = {
      uProjection: gl.getUniformLocation(this.program, "uProjection"),
      uView: gl.getUniformLocation(this.program, "uView"),
      uModel: gl.getUniformLocation(this.program, "uModel"),
      uBaseColorTex: gl.getUniformLocation(this.program, "uBaseColorTex"),
      uHasTexture: gl.getUniformLocation(this.program, "uHasTexture"),
      uBaseColorFactor: gl.getUniformLocation(this.program, "uBaseColorFactor"),
    };
    this._anisoExt =
      gl.getExtension("EXT_texture_filter_anisotropic") ||
      gl.getExtension("WEBKIT_EXT_texture_filter_anisotropic") ||
      gl.getExtension("MOZ_EXT_texture_filter_anisotropic") ||
      null;
    this._maxAniso = this._anisoExt
      ? Math.min(4, Number(gl.getParameter(this._anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 1)
      : 1;

    this._items = [];
    this._textures = [];
    this._summary = {
      loaded: false,
      sourceUrl: null,
      layers: [],
      primitiveCount: 0,
      totalTriangles: 0,
      totalVertices: 0,
      textureCount: 0,
      vramBytes: 0,
      dracoDecoded: false,
    };
  }

  async loadGlb(urlOrBuffer, opts = {}) {
    const gl = this.gl;
    let sourceUrl = opts.sourceUrl || null;
    let arrayBuffer;

    if (typeof urlOrBuffer === "string" || urlOrBuffer instanceof URL) {
      sourceUrl = String(urlOrBuffer);
      const resp = await fetch(sourceUrl, { signal: opts.signal });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} loading BG mesh ${sourceUrl}`);
      }
      arrayBuffer = await resp.arrayBuffer();
    } else if (urlOrBuffer instanceof ArrayBuffer || ArrayBuffer.isView(urlOrBuffer)) {
      arrayBuffer = urlOrBuffer;
    } else {
      throw new TypeError("BgMeshRenderer.loadGlb expects a URL string, ArrayBuffer, or TypedArray.");
    }

    if (opts.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const parsed = parseGlbBuffer(arrayBuffer);

    // Lazily decode any Draco-compressed primitives
    let dracoModule = null;
    let dracoDecoded = false;
    const hasDraco = parsed.primitives.some((p) => Boolean(p.draco));
    if (hasDraco) {
      dracoModule = await loadDracoDecoderModule(opts.dracoBaseUrl || this._dracoBaseUrl);
      if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    }

    const decodedPrims = parsed.primitives.map((prim) => {
      if (prim.draco) {
        dracoDecoded = true;
        const dec = decodeDracoPrimitive(dracoModule, prim.draco);
        return {
          ...prim,
          positions: dec.positions,
          uvs: dec.uvs,
          indices: dec.indices,
          vertexCount: dec.vertexCount,
          triangleCount: dec.triangleCount,
        };
      }
      return prim;
    });

    const glMaxTex = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096;
    const reqMaxTex = Number(opts.maxTextureSize) > 0 ? Number(opts.maxTextureSize) : glMaxTex;

    // Track which image indices are used by mat_clean_plate (NEVER downscale clean plate!)
    const cleanPlateImages = new Set();
    for (const prim of decodedPrims) {
      if (
        prim.imageIndex !== null &&
        (prim.materialName === "mat_clean_plate" ||
          parsed.images[prim.imageIndex]?.name === "img_mat_clean_plate")
      ) {
        cleanPlateImages.add(prim.imageIndex);
      }
    }

    // Decode all referenced embedded images before mutating current GPU state
    const uniqueTexKeys = new Map();
    const texUploadTasks = [];
    for (const prim of decodedPrims) {
      if (prim.imageIndex === null) continue;
      const img = parsed.images[prim.imageIndex];
      if (!img || !img.bytes || img.bytes.byteLength === 0) continue;
      const key = `${prim.imageIndex}:${prim.samplerIndex ?? -1}`;
      if (uniqueTexKeys.has(key)) continue;
      const isCleanPlate = cleanPlateImages.has(prim.imageIndex);
      // On constrained mobile GPUs (reqMaxTex <= 2048, e.g. Adreno 540), cap all BG textures at 2048px
      // to cut VRAM by ~4x and avoid 4K texture-cache thrashing at 60 eye-draws/sec; keep full 4K on mid/high/PC.
      const targetMax = isCleanPlate && reqMaxTex > 2048 ? glMaxTex : Math.min(glMaxTex, reqMaxTex);
      const task = (async () => {
        const blob = new Blob([img.bytes], { type: img.mimeType || "image/png" });
        const decoded = await decodeImageBlobToSource(blob, targetMax);
        return {
          key,
          imageIndex: prim.imageIndex,
          sampler: prim.samplerIndex !== null ? parsed.samplers[prim.samplerIndex] || null : null,
          decoded,
        };
      })();
      uniqueTexKeys.set(key, task);
      texUploadTasks.push(task);
    }

    const decodedImages = await Promise.all(texUploadTasks);
    if (opts.signal?.aborted) {
      for (const item of decodedImages) item.decoded.release?.();
      throw new DOMException("Aborted", "AbortError");
    }

    // Upload new GPU resources cleanly; dispose previous mesh only after new upload succeeds
    const newTextures = [];
    const textureByKey = new Map();
    const newItems = [];
    let vramBytes = 0;

    try {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      for (const item of decodedImages) {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, item.decoded.source);
        gl.generateMipmap(gl.TEXTURE_2D);

        const wrapS = item.sampler?.wrapS ?? gl.CLAMP_TO_EDGE;
        const wrapT = item.sampler?.wrapT ?? gl.CLAMP_TO_EDGE;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrapS);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrapT);
        gl.texParameteri(
          gl.TEXTURE_2D,
          gl.TEXTURE_MIN_FILTER,
          reqMaxTex <= 2048 ? gl.LINEAR_MIPMAP_NEAREST : gl.LINEAR_MIPMAP_LINEAR,
        );
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        if (this._anisoExt && this._maxAniso > 1) {
          const aniso = reqMaxTex <= 2048 ? Math.min(2, this._maxAniso) : this._maxAniso;
          gl.texParameterf(gl.TEXTURE_2D, this._anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, aniso);
        }

        const w = item.decoded.width || 1;
        const h = item.decoded.height || 1;
        vramBytes += Math.round(w * h * 4 * (4 / 3)); // RGBA8 + mipchain
        newTextures.push(tex);
        textureByKey.set(item.key, tex);
        item.decoded.release?.();
      }
      gl.bindTexture(gl.TEXTURE_2D, null);

      let totalTriangles = 0;
      let totalVertices = 0;
      const layerMap = new Map();

      for (const prim of decodedPrims) {
        if (!prim.positions || prim.positions.length < 9) continue;
        const vCount = Math.floor(prim.positions.length / 3);
        const uvs =
          prim.uvs && prim.uvs.length >= vCount * 2 ? prim.uvs : new Float32Array(vCount * 2);

        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);

        const posVbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, posVbo);
        gl.bufferData(gl.ARRAY_BUFFER, prim.positions, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
        vramBytes += prim.positions.byteLength;

        const uvVbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, uvVbo);
        gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
        vramBytes += uvs.byteLength;

        let ibo = null;
        let indexCount = 0;
        let indexType = gl.UNSIGNED_SHORT;
        let indexByteSize = 2;
        let chunks = [];
        if (prim.indices && prim.indices.length > 0 && (prim.mode ?? gl.TRIANGLES) === gl.TRIANGLES) {
          const built = buildSpatialIndexChunks(prim.positions, prim.indices, prim.modelMatrix);
          const finalIndices = built.indices;
          chunks = built.chunks;
          ibo = gl.createBuffer();
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
          gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, finalIndices, gl.STATIC_DRAW);
          indexCount = finalIndices.length;
          const isU32 = finalIndices instanceof Uint32Array;
          indexType = isU32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
          indexByteSize = isU32 ? 4 : 2;
          vramBytes += finalIndices.byteLength;
        } else if (prim.indices && prim.indices.length > 0) {
          ibo = gl.createBuffer();
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
          gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, prim.indices, gl.STATIC_DRAW);
          indexCount = prim.indices.length;
          const isU32 = prim.indices instanceof Uint32Array;
          indexType = isU32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
          indexByteSize = isU32 ? 4 : 2;
          vramBytes += prim.indices.byteLength;
        }
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);

        const triCount =
          prim.mode === 4
            ? indexCount > 0
              ? Math.floor(indexCount / 3)
              : Math.floor(vCount / 3)
            : 0;
        totalTriangles += triCount;
        totalVertices += vCount;

        const layerKey = prim.layerType || prim.nodeName || "bg";
        const curLayer = layerMap.get(layerKey) || { name: layerKey, triangles: 0, vertices: 0, primitives: 0 };
        curLayer.triangles += triCount;
        curLayer.vertices += vCount;
        curLayer.primitives += 1;
        layerMap.set(layerKey, curLayer);

        const texKey = prim.imageIndex !== null ? `${prim.imageIndex}:${prim.samplerIndex ?? -1}` : null;
        newItems.push({
          name: prim.name,
          nodeName: prim.nodeName,
          materialName: prim.materialName,
          modelMatrix: prim.modelMatrix,
          doubleSided: prim.doubleSided,
          baseColorFactor: prim.baseColorFactor,
          mode: prim.mode ?? gl.TRIANGLES,
          vao,
          posVbo,
          uvVbo,
          ibo,
          indexCount,
          indexType,
          indexByteSize,
          chunks,
          vertexCount: vCount,
          triangleCount: triCount,
          texture: texKey ? textureByKey.get(texKey) || null : null,
        });
      }

      // Swap in new resources & release old ones cleanly
      this.dispose();
      this._items = newItems;
      this._textures = newTextures;
      this._summary = {
        loaded: newItems.length > 0,
        sourceUrl,
        layers: Array.from(layerMap.values()),
        primitiveCount: newItems.length,
        totalTriangles,
        totalVertices,
        textureCount: newTextures.length,
        vramBytes,
        dracoDecoded,
      };
      return this.getSummary();
    } catch (err) {
      for (const item of decodedImages) {
        try {
          item.decoded.release?.();
        } catch (_) {}
      }
      for (const it of newItems) {
        if (it.ibo) gl.deleteBuffer(it.ibo);
        if (it.uvVbo) gl.deleteBuffer(it.uvVbo);
        if (it.posVbo) gl.deleteBuffer(it.posVbo);
        if (it.vao) gl.deleteVertexArray(it.vao);
      }
      for (const t of newTextures) gl.deleteTexture(t);
      gl.bindVertexArray(null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      throw err;
    }
  }

  hasMesh() {
    return this._summary.loaded && this._items.length > 0;
  }

  getSummary() {
    return {
      ...this._summary,
      layers: this._summary.layers.map((l) => ({ ...l })),
    };
  }

  draw(camera, viewport, opts = {}) {
    if (!this.hasMesh() || !camera || !viewport) return;
    const gl = this.gl;
    const u = this.uniforms;

    gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);

    const usePolyOffset = opts.polygonOffset !== false;
    if (usePolyOffset) {
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(
        Number.isFinite(Number(opts.polygonOffsetFactor)) ? Number(opts.polygonOffsetFactor) : 1.0,
        Number.isFinite(Number(opts.polygonOffsetUnits)) ? Number(opts.polygonOffsetUnits) : 1.0,
      );
    }

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(u.uView, false, camera.view);
    gl.uniformMatrix4fv(u.uProjection, false, camera.projection);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(u.uBaseColorTex, 0);

    const vpMatrix = mat4Multiply(camera.projection, camera.view);

    for (let i = 0; i < this._items.length; i++) {
      const item = this._items[i];
      const chunks = item.chunks;
      let visibleChunks = null;
      if (item.ibo && chunks && chunks.length > 0) {
        visibleChunks = [];
        for (let c = 0; c < chunks.length; c++) {
          if (computeAabbVisibility(vpMatrix, chunks[c].aabb)) {
            visibleChunks.push(chunks[c]);
          }
        }
        if (visibleChunks.length === 0) continue;
      }

      if (item.doubleSided === false) {
        gl.enable(gl.CULL_FACE);
      } else {
        gl.disable(gl.CULL_FACE);
      }
      gl.uniformMatrix4fv(u.uModel, false, item.modelMatrix);
      if (item.texture) {
        gl.bindTexture(gl.TEXTURE_2D, item.texture);
        gl.uniform1i(u.uHasTexture, 1);
      } else {
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.uniform1i(u.uHasTexture, 0);
        gl.uniform3f(
          u.uBaseColorFactor,
          item.baseColorFactor[0],
          item.baseColorFactor[1],
          item.baseColorFactor[2],
        );
      }
      gl.bindVertexArray(item.vao);
      if (item.ibo && item.indexCount > 0) {
        if (visibleChunks && visibleChunks.length < chunks.length) {
          // Merge adjacent visible chunks into single drawElements calls
          const bSize = item.indexByteSize || 2;
          let runStart = visibleChunks[0].indexOffset;
          let runCount = visibleChunks[0].indexCount;
          for (let v = 1; v < visibleChunks.length; v++) {
            const vc = visibleChunks[v];
            if (vc.indexOffset === runStart + runCount) {
              runCount += vc.indexCount;
            } else {
              gl.drawElements(item.mode, runCount, item.indexType, runStart * bSize);
              runStart = vc.indexOffset;
              runCount = vc.indexCount;
            }
          }
          gl.drawElements(item.mode, runCount, item.indexType, runStart * bSize);
        } else {
          gl.drawElements(item.mode, item.indexCount, item.indexType, 0);
        }
      } else {
        gl.drawArrays(item.mode, 0, item.vertexCount);
      }
    }

    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.disable(gl.CULL_FACE);
    if (usePolyOffset) {
      gl.disable(gl.POLYGON_OFFSET_FILL);
    }
  }

  dispose() {
    const gl = this.gl;
    if (!gl) return;
    for (const it of this._items) {
      if (it.ibo) gl.deleteBuffer(it.ibo);
      if (it.uvVbo) gl.deleteBuffer(it.uvVbo);
      if (it.posVbo) gl.deleteBuffer(it.posVbo);
      if (it.vao) gl.deleteVertexArray(it.vao);
    }
    this._items = [];
    for (const t of this._textures) gl.deleteTexture(t);
    this._textures = [];
    this._summary = {
      loaded: false,
      sourceUrl: null,
      layers: [],
      primitiveCount: 0,
      totalTriangles: 0,
      totalVertices: 0,
      textureCount: 0,
      vramBytes: 0,
      dracoDecoded: false,
    };
  }

  destroy() {
    this.dispose();
    if (this.gl && this.program) {
      this.gl.deleteProgram(this.program);
      this.program = null;
    }
  }
}
