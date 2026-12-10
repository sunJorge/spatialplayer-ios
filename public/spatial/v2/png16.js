/**
 * 8-bit & 16-bit PNG decoding and zero-allocation IEEE-754 float16 packing
 * for Spatial v2 LayerMeshRenderer (`public/spatial/v2/`).
 */

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function float32ToFloat16Bits(val) {
  if (val <= 0.0) return 0x0000;
  if (val >= 1.0) return 0x3c00;

  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = val;
  const bits = u32[0];

  const sign = (bits >>> 16) & 0x8000;
  const exp32 = (bits >>> 23) & 0xff;
  const mant32 = bits & 0x007fffff;

  let exp16 = exp32 - 127 + 15;
  if (exp16 >= 31) {
    return sign | 0x7c00;
  }
  if (exp16 > 0) {
    let mant16 = mant32 >>> 13;
    const rem = mant32 & 0x1fff;
    if (rem > 0x1000 || (rem === 0x1000 && (mant16 & 1) === 1)) {
      mant16 += 1;
      if (mant16 === 0x0400) {
        mant16 = 0;
        exp16 += 1;
      }
    }
    return sign | (exp16 << 10) | mant16;
  }
  if (exp16 >= -10) {
    const shift = 14 - exp16;
    const fullMant = 0x00800000 | mant32;
    let mant16 = fullMant >>> shift;
    const half = 1 << (shift - 1);
    const rem = fullMant & ((1 << shift) - 1);
    if (rem > half || (rem === half && (mant16 & 1) === 1)) {
      mant16 += 1;
    }
    return sign | mant16;
  }
  return sign;
}

export const U16_TO_F16_LUT = (() => {
  const lut = new Uint16Array(65536);
  for (let i = 0; i < 65536; i++) {
    lut[i] = float32ToFloat16Bits(i / 65535.0);
  }
  return lut;
})();

export const U8_TO_F16_LUT = (() => {
  const lut = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    lut[i] = float32ToFloat16Bits(i / 255.0);
  }
  return lut;
})();

export const F16_ONE = 0x3c00;

/**
 * Packs 8-bit or 16-bit Grayscale/RGB/RGBA data into a preallocated RGBA16F Uint16Array
 * (`length === width * height * 4`) with zero heap allocations.
 */
export function packPixelsToRgba16F(srcData, width, height, channels, bitDepth, dstRgbaF16) {
  const pixelCount = width * height;
  const lut = bitDepth === 16 ? U16_TO_F16_LUT : U8_TO_F16_LUT;

  if (channels === 3) {
    for (let i = 0, s = 0, d = 0; i < pixelCount; i++, s += 3, d += 4) {
      dstRgbaF16[d] = lut[srcData[s]];
      dstRgbaF16[d + 1] = lut[srcData[s + 1]];
      dstRgbaF16[d + 2] = lut[srcData[s + 2]];
      dstRgbaF16[d + 3] = F16_ONE;
    }
  } else if (channels === 4) {
    for (let i = 0, d = 0; i < pixelCount; i++, d += 4) {
      dstRgbaF16[d] = lut[srcData[d]];
      dstRgbaF16[d + 1] = lut[srcData[d + 1]];
      dstRgbaF16[d + 2] = lut[srcData[d + 2]];
      dstRgbaF16[d + 3] = lut[srcData[d + 3]];
    }
  } else if (channels === 1) {
    for (let i = 0, d = 0; i < pixelCount; i++, d += 4) {
      const v = lut[srcData[i]];
      dstRgbaF16[d] = v;
      dstRgbaF16[d + 1] = v;
      dstRgbaF16[d + 2] = v;
      dstRgbaF16[d + 3] = F16_ONE;
    }
  } else {
    throw new Error(`Unsupported channel count: ${channels}`);
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p >= a ? p - a : a - p;
  const pb = p >= b ? p - b : b - p;
  const pc = p >= c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

async function inflateZlibBytes(compressedU8) {
  if (typeof DecompressionStream !== 'undefined') {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    writer.write(compressedU8);
    writer.close();
    const buf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(buf);
  }
  const zlib = await import('node:zlib');
  const out = zlib.inflateSync(compressedU8);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/**
 * Decodes an 8-bit or 16-bit non-interlaced PNG ArrayBuffer/Uint8Array, preserving
 * full 16-bit precision (`Uint16Array` for bitDepth=16, `Uint8Array` for bitDepth=8).
 */
export async function decodePngBytes(inputBuffer) {
  const bytes = inputBuffer instanceof Uint8Array
    ? inputBuffer
    : new Uint8Array(inputBuffer);

  if (bytes.length < 33) {
    throw new Error('Invalid PNG buffer (too short)');
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error('Invalid PNG signature');
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  let idatTotal = 0;

  while (offset + 8 <= bytes.length) {
    const len = view.getUint32(offset, false);
    const c0 = bytes[offset + 4];
    const c1 = bytes[offset + 5];
    const c2 = bytes[offset + 6];
    const c3 = bytes[offset + 7];
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    offset = dataEnd + 4;

    if (c0 === 73 && c1 === 72 && c2 === 68 && c3 === 82) {
      // IHDR
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      if (bytes[dataStart + 12] !== 0) {
        throw new Error('Interlaced PNG is not supported');
      }
    } else if (c0 === 73 && c1 === 68 && c2 === 65 && c3 === 84) {
      // IDAT
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
      idatTotal += len;
    } else if (c0 === 73 && c1 === 69 && c2 === 78 && c3 === 68) {
      // IEND
      break;
    }
  }

  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!channels || (bitDepth !== 8 && bitDepth !== 16)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  let compressed;
  if (idatChunks.length === 1) {
    compressed = idatChunks[0];
  } else {
    compressed = new Uint8Array(idatTotal);
    let pos = 0;
    for (let i = 0; i < idatChunks.length; i++) {
      compressed.set(idatChunks[i], pos);
      pos += idatChunks[i].length;
    }
  }

  const inflated = await inflateZlibBytes(compressed);
  const bpp = channels * (bitDepth >>> 3);
  const rowBytes = width * bpp;
  const recon = new Uint8Array(height * rowBytes);

  for (let y = 0; y < height; y++) {
    const srcRow = y * (1 + rowBytes);
    const filter = inflated[srcRow];
    const dstRow = y * rowBytes;
    const prevRow = (y - 1) * rowBytes;

    if (filter === 0) {
      recon.set(inflated.subarray(srcRow + 1, srcRow + 1 + rowBytes), dstRow);
    } else if (filter === 1) {
      for (let x = 0; x < bpp; x++) {
        recon[dstRow + x] = inflated[srcRow + 1 + x];
      }
      for (let x = bpp; x < rowBytes; x++) {
        recon[dstRow + x] = (inflated[srcRow + 1 + x] + recon[dstRow + x - bpp]) & 0xff;
      }
    } else if (filter === 2) {
      if (y === 0) {
        recon.set(inflated.subarray(srcRow + 1, srcRow + 1 + rowBytes), dstRow);
      } else {
        for (let x = 0; x < rowBytes; x++) {
          recon[dstRow + x] = (inflated[srcRow + 1 + x] + recon[prevRow + x]) & 0xff;
        }
      }
    } else if (filter === 3) {
      for (let x = 0; x < rowBytes; x++) {
        const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
        const b = y > 0 ? recon[prevRow + x] : 0;
        recon[dstRow + x] = (inflated[srcRow + 1 + x] + ((a + b) >>> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let x = 0; x < rowBytes; x++) {
        const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
        const b = y > 0 ? recon[prevRow + x] : 0;
        const c = (x >= bpp && y > 0) ? recon[prevRow + x - bpp] : 0;
        recon[dstRow + x] = (inflated[srcRow + 1 + x] + paeth(a, b, c)) & 0xff;
      }
    } else {
      throw new Error(`Unsupported PNG row filter: ${filter}`);
    }
  }

  if (bitDepth === 8) {
    return { width, height, bitDepth, channels, data: recon };
  }

  const sampleCount = width * height * channels;
  const out16 = new Uint16Array(sampleCount);
  for (let i = 0, p = 0; i < sampleCount; i++, p += 2) {
    out16[i] = (recon[p] << 8) | recon[p + 1];
  }
  return { width, height, bitDepth, channels, data: out16 };
}
