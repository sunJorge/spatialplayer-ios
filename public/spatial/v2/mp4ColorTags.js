/**
 * ISO-BMFF (`colr` `nclx`/`nclc`) + ITU-T H.265 (`hvcC` SPS VUI) color-tag inspector
 * for Spatial v2 `<video>` sources (WO-06).
 *
 * Distinguishes standard color-tagged streams (e.g. BT.709 limited-range `tv`, CICP 1/1/1)
 * from legacy untagged full-range streams — even when Chromium's demuxer guesses HD BT.709
 * studio range on `VideoFrame.colorSpace` for untagged `>= 720p` videos.
 */

class RbspBitReader {
  constructor(rbspBytes) {
    this.bytes = rbspBytes;
    this.bitOffset = 0;
    this.totalBits = rbspBytes.length * 8;
  }

  readBits(n) {
    if (n === 0) return 0;
    if (this.bitOffset + n > this.totalBits) {
      throw new RangeError('RBSP bit overrun');
    }
    let val = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = this.bitOffset >>> 3;
      const bitIdx = 7 - (this.bitOffset & 7);
      val = val * 2 + ((this.bytes[byteIdx] >>> bitIdx) & 1);
      this.bitOffset++;
    }
    return val;
  }

  readFlag() {
    return this.readBits(1) === 1;
  }

  readUE() {
    let leadingZeros = 0;
    while (this.bitOffset < this.totalBits && this.readBits(1) === 0) {
      leadingZeros++;
      if (leadingZeros > 31) throw new RangeError('Invalid Exp-Golomb code');
    }
    if (leadingZeros === 0) return 0;
    return (1 << leadingZeros) - 1 + this.readBits(leadingZeros);
  }

  readSE() {
    const codeNum = this.readUE();
    return (codeNum & 1) === 1 ? (codeNum + 1) >> 1 : -(codeNum >> 1);
  }
}

function unescapeHevcRbsp(nalBytes, startOffset = 2) {
  const out = new Uint8Array(Math.max(0, nalBytes.length - startOffset));
  let w = 0;
  let zeros = 0;
  for (let i = startOffset; i < nalBytes.length; i++) {
    const b = nalBytes[i];
    if (zeros >= 2 && b === 0x03) {
      zeros = 0;
      continue;
    }
    out[w++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, w);
}

function skipHevcScalingListData(br) {
  for (let sizeId = 0; sizeId < 4; sizeId++) {
    const step = sizeId === 3 ? 3 : 1;
    for (let matrixId = 0; matrixId < 6; matrixId += step) {
      const predModeFlag = br.readFlag();
      if (!predModeFlag) {
        br.readUE();
      } else {
        const coefNum = Math.min(64, 1 << (4 + (sizeId << 1)));
        if (sizeId > 1) br.readSE();
        for (let i = 0; i < coefNum; i++) br.readSE();
      }
    }
  }
}

export function parseHevcSpsVui(nalBytes) {
  if (!nalBytes || nalBytes.length < 4) return null;
  const rbsp = unescapeHevcRbsp(nalBytes, 2);
  const br = new RbspBitReader(rbsp);

  br.readBits(4); // sps_video_parameter_set_id
  const maxSubLayersMinus1 = br.readBits(3);
  br.readFlag(); // sps_temporal_id_nesting_flag

  // profile_tier_level(1, maxSubLayersMinus1)
  br.readBits(8); // profile_space(2) + tier(1) + profile_idc(5)
  br.readBits(32); // profile_compatibility_flags
  br.readBits(24); // constraint_indicator_flags high
  br.readBits(24); // constraint_indicator_flags low
  br.readBits(8); // general_level_idc

  const subProfilePresent = [];
  const subLevelPresent = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    subProfilePresent.push(br.readFlag());
    subLevelPresent.push(br.readFlag());
  }
  if (maxSubLayersMinus1 > 0) {
    for (let i = maxSubLayersMinus1; i < 8; i++) br.readBits(2);
  }
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (subProfilePresent[i]) {
      br.readBits(32);
      br.readBits(32);
      br.readBits(24);
    }
    if (subLevelPresent[i]) br.readBits(8);
  }

  br.readUE(); // sps_seq_parameter_set_id
  const chromaFormatIdc = br.readUE();
  if (chromaFormatIdc === 3) br.readFlag();
  br.readUE(); // pic_width_in_luma_samples
  br.readUE(); // pic_height_in_luma_samples
  if (br.readFlag()) {
    br.readUE();
    br.readUE();
    br.readUE();
    br.readUE();
  }
  br.readUE(); // bit_depth_luma_minus8
  br.readUE(); // bit_depth_chroma_minus8
  const log2MaxPocLsbMinus4 = br.readUE();

  const subOrderPresent = br.readFlag();
  for (let i = subOrderPresent ? 0 : maxSubLayersMinus1; i <= maxSubLayersMinus1; i++) {
    br.readUE();
    br.readUE();
    br.readUE();
  }

  for (let k = 0; k < 6; k++) br.readUE();

  if (br.readFlag()) {
    if (br.readFlag()) skipHevcScalingListData(br);
  }
  br.readFlag(); // amp_enabled_flag
  br.readFlag(); // sample_adaptive_offset_enabled_flag
  if (br.readFlag()) {
    br.readBits(4);
    br.readBits(4);
    br.readUE();
    br.readUE();
    br.readFlag();
  }

  const numStRps = br.readUE();
  const numDeltaPocs = new Int32Array(numStRps);
  for (let idx = 0; idx < numStRps; idx++) {
    const interPred = idx !== 0 ? br.readFlag() : false;
    if (interPred) {
      const refIdx = idx - 1;
      br.readFlag(); // delta_rps_sign
      br.readUE(); // abs_delta_rps_minus1
      let nextCount = 0;
      for (let j = 0; j <= numDeltaPocs[refIdx]; j++) {
        const used = br.readFlag();
        const useDelta = used ? true : br.readFlag();
        if (used || useDelta) nextCount++;
      }
      numDeltaPocs[idx] = nextCount;
    } else {
      const nNeg = br.readUE();
      const nPos = br.readUE();
      for (let j = 0; j < nNeg; j++) {
        br.readUE();
        br.readFlag();
      }
      for (let j = 0; j < nPos; j++) {
        br.readUE();
        br.readFlag();
      }
      numDeltaPocs[idx] = nNeg + nPos;
    }
  }

  if (br.readFlag()) {
    const numLt = br.readUE();
    for (let i = 0; i < numLt; i++) {
      br.readBits(log2MaxPocLsbMinus4 + 4);
      br.readFlag();
    }
  }
  br.readFlag(); // sps_temporal_mvp_enabled_flag
  br.readFlag(); // strong_intra_smoothing_enabled_flag

  const vuiPresent = br.readFlag();
  if (!vuiPresent) {
    return { vuiPresent: false };
  }
  if (br.readFlag()) {
    const arIdc = br.readBits(8);
    if (arIdc === 255) {
      br.readBits(16);
      br.readBits(16);
    }
  }
  if (br.readFlag()) br.readFlag();

  const videoSignalTypePresent = br.readFlag();
  if (!videoSignalTypePresent) {
    return { vuiPresent: true, videoSignalTypePresent: false };
  }
  const videoFormat = br.readBits(3);
  const fullRange = br.readFlag();
  const colourDescriptionPresent = br.readFlag();
  if (!colourDescriptionPresent) {
    return {
      vuiPresent: true,
      videoSignalTypePresent: true,
      videoFormat,
      fullRange,
      colourDescriptionPresent: false
    };
  }
  return {
    vuiPresent: true,
    videoSignalTypePresent: true,
    videoFormat,
    fullRange,
    colourDescriptionPresent: true,
    primaries: br.readBits(8),
    transfer: br.readBits(8),
    matrix: br.readBits(8)
  };
}

function readAscii4(u8, off) {
  return String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
}

function readU32BE(u8, off) {
  return (
    ((u8[off] << 24) >>> 0) +
    ((u8[off + 1] << 16) >>> 0) +
    ((u8[off + 2] << 8) >>> 0) +
    u8[off + 3]
  );
}

function readU16BE(u8, off) {
  return (u8[off] << 8) | u8[off + 1];
}

function parseHvccBox(u8, payloadStart, payloadEnd) {
  if (payloadEnd - payloadStart < 23) return null;
  const numArrays = u8[payloadStart + 22];
  let p = payloadStart + 23;
  for (let a = 0; a < numArrays && p + 3 <= payloadEnd; a++) {
    const nalType = u8[p] & 0x3f;
    const numNalus = readU16BE(u8, p + 1);
    p += 3;
    for (let n = 0; n < numNalus && p + 2 <= payloadEnd; n++) {
      const nalLen = readU16BE(u8, p);
      p += 2;
      if (p + nalLen > payloadEnd) return null;
      if (nalType === 33) {
        try {
          return parseHevcSpsVui(u8.subarray(p, p + nalLen));
        } catch (_) {
          return null;
        }
      }
      p += nalLen;
    }
  }
  return null;
}

const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
const VISUAL_SAMPLE_ENTRIES = new Set(['hvc1', 'hev1', 'avc1', 'avc3', 'av01', 'vp09']);

export function parseMp4ColorTagsFromBytes(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let foundMoov = false;
  let colr = null;
  let vui = null;
  let codecTag = null;

  const walk = (start, end) => {
    let pos = start;
    while (pos + 8 <= end) {
      let size = readU32BE(u8, pos);
      const type = readAscii4(u8, pos + 4);
      let hdr = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        const hi = readU32BE(u8, pos + 8);
        const lo = readU32BE(u8, pos + 12);
        size = hi * 4294967296 + lo;
        hdr = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < hdr || pos + size > end) break;

      const payloadStart = pos + hdr;
      const boxEnd = pos + size;

      if (type === 'moov') foundMoov = true;

      if (CONTAINER_BOXES.has(type)) {
        walk(payloadStart, boxEnd);
      } else if (type === 'stsd') {
        if (payloadStart + 8 <= boxEnd) {
          walk(payloadStart + 8, boxEnd);
        }
      } else if (VISUAL_SAMPLE_ENTRIES.has(type)) {
        codecTag = type;
        if (payloadStart + 78 <= boxEnd) {
          walk(payloadStart + 78, boxEnd);
        }
      } else if (type === 'colr' && payloadStart + 10 <= boxEnd) {
        const colrType = readAscii4(u8, payloadStart);
        if ((colrType === 'nclx' || colrType === 'nclc') && payloadStart + 10 <= boxEnd) {
          const primaries = readU16BE(u8, payloadStart + 4);
          const transfer = readU16BE(u8, payloadStart + 6);
          const matrix = readU16BE(u8, payloadStart + 8);
          const fullRange =
            colrType === 'nclx' && payloadStart + 11 <= boxEnd
              ? (u8[payloadStart + 10] & 0x80) !== 0
              : null;
          colr = { colrType, primaries, transfer, matrix, fullRange };
        }
      } else if (type === 'hvcC') {
        const parsedVui = parseHvccBox(u8, payloadStart, boxEnd);
        if (parsedVui) vui = parsedVui;
      }
      pos = boxEnd;
    }
  };

  walk(0, u8.length);

  const isExplicitCicp = (obj) =>
    Boolean(
      obj &&
        Number.isFinite(obj.primaries) &&
        obj.primaries !== 2 &&
        Number.isFinite(obj.transfer) &&
        obj.transfer !== 2 &&
        Number.isFinite(obj.matrix) &&
        obj.matrix !== 2
    );

  const hasColrTags = isExplicitCicp(colr);
  const hasVuiTags = Boolean(vui && vui.colourDescriptionPresent && isExplicitCicp(vui));
  const hasStandardColorTags = hasColrTags || hasVuiTags;

  const active = hasVuiTags ? vui : hasColrTags ? colr : vui || colr;
  const fullRange =
    vui && typeof vui.fullRange === 'boolean'
      ? vui.fullRange
      : colr && typeof colr.fullRange === 'boolean'
        ? colr.fullRange
        : null;

  const cicpName = (code) => (code === 1 ? 'bt709' : code === 2 ? 'unspecified' : String(code ?? 'none'));

  return {
    foundMoov,
    codecTag,
    hasColrBox: Boolean(colr),
    hasVuiColorTags: hasVuiTags,
    hasStandardColorTags,
    isUntagged: foundMoov && !hasStandardColorTags,
    colorPrimaries: active ? cicpName(active.primaries) : 'unspecified',
    colorTransfer: active ? cicpName(active.transfer) : 'unspecified',
    colorSpace: active ? cicpName(active.matrix) : 'unspecified',
    colorRange: fullRange === true ? 'pc' : fullRange === false ? 'tv' : 'unspecified',
    fullRange,
    colr,
    vui
  };
}

async function fetchByteSlice(url, start, end) {
  const resp = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}` }
  });
  if (!resp.ok && resp.status !== 206) {
    throw new Error(`HTTP ${resp.status}`);
  }
  let totalSize = null;
  const cr = resp.headers.get('content-range');
  if (cr) {
    const m = /\/(\d+)$/.exec(cr);
    if (m) totalSize = Number(m[1]);
  }
  if (resp.status === 206) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    return { bytes: buf, totalSize };
  }
  // Fallback if server ignored Range and returned 200: stream only (end - start + 1) bytes
  const maxBytes = end - start + 1;
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let collected = 0;
    while (collected < start + maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      collected += value.byteLength;
    }
    try {
      await reader.cancel();
    } catch (_) {}
    const merged = new Uint8Array(collected);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.byteLength;
    }
    return {
      bytes: merged.subarray(Math.min(start, merged.length), Math.min(start + maxBytes, merged.length)),
      totalSize: merged.length
    };
  }
  const full = new Uint8Array(await resp.arrayBuffer());
  return {
    bytes: full.subarray(Math.min(start, full.length), Math.min(end + 1, full.length)),
    totalSize: full.length
  };
}

export async function inspectVideoUrlColorTags(url) {
  if (!url || typeof fetch !== 'function') return null;
  try {
    const head = await fetchByteSlice(url, 0, 131071);
    const parsedHead = parseMp4ColorTagsFromBytes(head.bytes);
    if (parsedHead.foundMoov) {
      return parsedHead;
    }
    if (head.totalSize && head.totalSize > 131072) {
      const tailStart = Math.max(0, head.totalSize - 262144);
      const tail = await fetchByteSlice(url, tailStart, head.totalSize - 1);
      const parsedTail = parseMp4ColorTagsFromBytes(tail.bytes);
      if (parsedTail.foundMoov) return parsedTail;
    }
    return parsedHead;
  } catch (_) {
    return null;
  }
}
