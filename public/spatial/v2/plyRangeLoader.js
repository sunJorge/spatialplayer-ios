/**
 * WO-15 Single-File Sorted PLY Prefix Loader (`public/spatial/v2/plyRangeLoader.js`).
 *
 * Fetches only the top `N` (`maxSplats`) most-important Gaussians from an atomic quad-tree
 * stratified importance-sorted `.ply` via HTTP `Range: bytes=0-<end>`, patches the ASCII header
 * vertex count in-place with zero buffer copies, restores two-layer Beer-Lambert opacity, and
 * applies exact per-quad `2x2` vs `4x4` tangent-plane footprint compensation.
 */

const DEFAULT_FRONT_GRID_CELLS = 768 * 768; // 589,824

export async function fetchSortedPlyPrefixBytes(
  plyUrl,
  {
    maxSplats,
    headerBytes = 670,
    vertexStrideBytes = 56,
    totalGaussians = 1179648,
    baseGrid4x4Count = 0,
    footprintAlpha = 0.90
  }
) {
  const targetN = Math.max(1024, Math.min(totalGaussians, Math.floor(Number(maxSplats) || totalGaussians)));
  const expectedPayloadBytes = headerBytes + targetN * vertexStrideBytes;
  const res = await fetch(plyUrl, {
    headers: { Range: `bytes=0-${expectedPayloadBytes - 1}` }
  });
  if (!res.ok && res.status !== 206) {
    throw new Error(`Sorted PLY Range fetch failed (${res.status}): ${plyUrl}`);
  }
  const ab = await res.arrayBuffer();
  const u8 =
    ab.byteLength > expectedPayloadBytes
      ? new Uint8Array(ab, 0, expectedPayloadBytes)
      : new Uint8Array(ab);

  const dec = new TextDecoder('ascii');
  const probeLen = Math.min(u8.byteLength, Math.max(headerBytes + 128, 2048));
  let hdrStr = dec.decode(u8.subarray(0, probeLen));
  const marker = 'end_header\n';
  const markerIdx = hdrStr.indexOf(marker);
  if (markerIdx < 0) {
    throw new Error('Invalid PLY prefix: missing end_header');
  }
  const actualHdrBytes = markerIdx + marker.length;
  hdrStr = hdrStr.slice(0, actualHdrBytes);

  const actualVerts = Math.min(
    targetN,
    Math.floor((u8.byteLength - actualHdrBytes) / vertexStrideBytes)
  );

  const patchedHdr = hdrStr.replace(/element\s+(\S+)\s+(\d+)/g, (full, elemName, numStr) => {
    const replacementNum = elemName === 'vertex' ? String(actualVerts) : '0';
    if (replacementNum.length > numStr.length) return full;
    const padded = replacementNum.padEnd(numStr.length, ' ');
    return full.slice(0, full.length - numStr.length) + padded;
  });

  if (patchedHdr.length === actualHdrBytes) {
    for (let i = 0; i < actualHdrBytes; i++) {
      u8[i] = patchedHdr.charCodeAt(i);
    }
  }

  const alpha = Number.isFinite(footprintAlpha) ? Number(footprintAlpha) : 0.90;
  if (alpha > 0 && actualVerts <= DEFAULT_FRONT_GRID_CELLS && vertexStrideBytes === 56) {
    const dv = new DataView(u8.buffer, u8.byteOffset + actualHdrBytes, actualVerts * 56);
    const n4x4 = baseGrid4x4Count > 0 ? baseGrid4x4Count : 0;
    const n2x2 = n4x4 * 4;

    if (n4x4 > 0 && actualVerts > n4x4 && actualVerts <= n2x2) {
      const completeQuads = Math.floor((actualVerts - n4x4) / 3);
      const dLog2x2 = alpha * 0.5 * Math.log(4.0);
      const dLog4x4 = alpha * 0.5 * Math.log(16.0);
      for (let i = 0; i < actualVerts; i++) {
        const base = i * 56;
        const dLog = i >= completeQuads && i < n4x4 ? dLog4x4 : dLog2x2;
        const opLogit = dv.getFloat32(base + 24, true);
        if (opLogit > -1.8) dv.setFloat32(base + 24, opLogit + 0.30, true);
        const s0 = dv.getFloat32(base + 28, true);
        const s1 = dv.getFloat32(base + 32, true);
        const s2 = dv.getFloat32(base + 36, true);
        if (s0 <= s1 && s0 <= s2) {
          dv.setFloat32(base + 32, s1 + dLog, true);
          dv.setFloat32(base + 36, s2 + dLog, true);
        } else if (s1 <= s0 && s1 <= s2) {
          dv.setFloat32(base + 28, s0 + dLog, true);
          dv.setFloat32(base + 36, s2 + dLog, true);
        } else {
          dv.setFloat32(base + 28, s0 + dLog, true);
          dv.setFloat32(base + 32, s1 + dLog, true);
        }
      }
    } else {
      const missing1x1 =
        n2x2 > 0 && actualVerts > n2x2
          ? (DEFAULT_FRONT_GRID_CELLS - actualVerts) / (DEFAULT_FRONT_GRID_CELLS - n2x2)
          : 1.0;
      const densityRatio =
        n2x2 > 0 && actualVerts > n2x2
          ? 1.0 + 3.0 * missing1x1
          : Math.min(16.0, DEFAULT_FRONT_GRID_CELLS / Math.max(1, actualVerts));
      const deltaLogScale = alpha * 0.5 * Math.log(densityRatio);
      const applyLimit = n2x2 > 0 && actualVerts > n2x2 ? n2x2 : actualVerts;
      for (let i = 0; i < actualVerts; i++) {
        const base = i * 56;
        const opLogit = dv.getFloat32(base + 24, true);
        if (opLogit > -1.8) dv.setFloat32(base + 24, opLogit + 0.30, true);
        if (i < applyLimit && deltaLogScale > 0.01) {
          const s0 = dv.getFloat32(base + 28, true);
          const s1 = dv.getFloat32(base + 32, true);
          const s2 = dv.getFloat32(base + 36, true);
          if (s0 <= s1 && s0 <= s2) {
            dv.setFloat32(base + 32, s1 + deltaLogScale, true);
            dv.setFloat32(base + 36, s2 + deltaLogScale, true);
          } else if (s1 <= s0 && s1 <= s2) {
            dv.setFloat32(base + 28, s0 + deltaLogScale, true);
            dv.setFloat32(base + 36, s2 + deltaLogScale, true);
          } else {
            dv.setFloat32(base + 28, s0 + deltaLogScale, true);
            dv.setFloat32(base + 32, s1 + deltaLogScale, true);
          }
        }
      }
    }
  }

  const trimmedBytes = actualHdrBytes + actualVerts * vertexStrideBytes;
  return {
    fileBytes: u8.byteLength === trimmedBytes ? u8 : u8.subarray(0, trimmedBytes),
    byteLength: trimmedBytes,
    loadedSplats: actualVerts,
    rangeStatus: res.status
  };
}
