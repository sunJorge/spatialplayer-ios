/**
 * Fast Real-Environment Scan -> Local Static 6DoF Spatial Scene (`public/spatial/micro6dof/roomScanner.js`).
 *
 * Implements `docs/spatial/TODO_BACKLOG.md` P1:
 *   1. 5–10s guided horizontal room sweep (12 azimuth sectors, 30° each) with locked AE/AWB
 *      (native ARKit/ARCore `roomScanControl` when inside native shell, or Web `getUserMedia` +
 *      locked `exposureMode`/`whiteBalanceMode` track constraints).
 *   2. Pose-assisted spherical equirectangular (ERP) stitcher using 3D camera orientation
 *      (yaw/pitch/roll) + raised-cosine multi-band feather blending + automatic zenith/nadir
 *      harmonic blind-spot completion (zero polar pinch/black holes).
 *   3. Real floor plane (`floorY`) calibration (from ARKit/ARCore horizontal plane anchor or
 *      calibrated lens-to-floor height) + lightweight metric 8-bit log-depth shell (`256x128` PNG)
 *      + Order-2 Spherical Harmonics (`sh9`) irradiance & dominant room key-light extraction.
 *   4. 100% local device sandbox storage ONLY (iOS `Application Support/SpatialRooms/user_scans/`
 *      excluded from backup, Android `filesDir/spatial_rooms/user_scans/`, and Web IndexedDB
 *      `spatial_local_scanned_rooms_v1`) — ZERO cloud/network upload, with preview, activate,
 *      rename, and delete lifecycle management.
 */

import { registerLocalScannedRooms, removeLocalScannedRoom } from './visionSpatialEnv.js';
import { refineScanFramesForStitch, estimateProxyRadius, correctScanGainsWithProxy, estimateScanRoomDepth } from './roomScanAlign.js';

export const ROOM_SCAN_SECTOR_COUNT = 12;
export const ROOM_SCAN_MIN_SECTORS = 4;
export const ROOM_SCAN_ID_PREFIX = 'local_scan_';
export const LOCAL_SCAN_ID_RE = /^local_scan_[a-z0-9_]{3,48}$/;
const IDB_NAME = 'spatial_local_scanned_rooms_v1';
const IDB_STORE = 'scanned_rooms';
const IDB_VERSION = 1;

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

function srgbByteToLinear(b) {
  const c = clamp(b, 0, 255) / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToHex(rLin, gLin, bLin) {
  const enc = (x) => {
    const c = Math.max(0, Math.min(1, x));
    const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return Math.round(clamp(s * 255, 0, 255)).toString(16).padStart(2, '0');
  };
  return `#${enc(rLin)}${enc(gLin)}${enc(bLin)}`;
}

function buildCameraBasisFromEulerDeg(yawDeg, pitchDeg, rollDeg = 0) {
  // Right-handed Y-up world: yaw=0 looks along -Z, yaw=+90 looks along -X (standard Three.js YXZ order)
  const yaw = (Number(yawDeg) || 0) * DEG2RAD;
  const pitch = (Number(pitchDeg) || 0) * DEG2RAD;
  const roll = (Number(rollDeg) || 0) * DEG2RAD;

  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cr = Math.cos(roll), sr = Math.sin(roll);

  // Forward vector in world space (camera -Z axis rotated by Ry(yaw)*Rx(pitch)*Rz(roll))
  const fx = -sy * cp;
  const fy = sp;
  const fz = -cy * cp;

  // Right vector in world space (camera +X axis)
  const rx = cy * cr + sy * sp * sr;
  const ry = cp * sr;
  const rz = -sy * cr + cy * sp * sr;

  // Up vector in world space (camera +Y axis)
  const ux = -cy * sr + sy * sp * cr;
  const uy = cp * cr;
  const uz = sy * sr + cy * sp * cr;

  return {
    right: [rx, ry, rz],
    up: [ux, uy, uz],
    fwd: [fx, fy, fz],
  };
}

export function azimuthDegToSector(yawDeg) {
  let norm = ((Number(yawDeg) || 0) % 360 + 360) % 360;
  return Math.min(ROOM_SCAN_SECTOR_COUNT - 1, Math.floor((norm / 360) * ROOM_SCAN_SECTOR_COUNT));
}

/**
 * Extracts Order-2 Spherical Harmonics (`sh9`: 9 RGB triplets), ambient/key colors, and dominant
 * key-light direction from an RGBA equirectangular panorama buffer, matching `planar_room_depth.py`.
 */
export function extractLightingAndSh9FromErpRgba(rgba, width, height) {
  const w = Math.max(4, width | 0);
  const h = Math.max(2, height | 0);
  const sh = Array.from({ length: 9 }, () => [0, 0, 0]);
  let weightSum = 0;
  let lumaSum = 0;
  let keyWx = 0, keyWy = 0, keyWz = 0;
  let keyR = 0, keyG = 0, keyB = 0, keyWeight = 0;

  const stepX = Math.max(1, Math.floor(w / 128));
  const stepY = Math.max(1, Math.floor(h / 64));
  const dTheta = (2 * Math.PI * stepX) / w;
  const dPhi = (Math.PI * stepY) / h;

  for (let y = Math.floor(stepY * 0.5); y < h; y += stepY) {
    const v = (y + 0.5) / h;
    const thetaPolar = v * Math.PI; // 0 at zenith (+Y), pi at nadir (-Y)
    const sinPolar = Math.sin(thetaPolar);
    if (sinPolar <= 1e-4) continue;
    const dy = Math.cos(thetaPolar);
    const dOmega = sinPolar * dTheta * dPhi;

    for (let x = Math.floor(stepX * 0.5); x < w; x += stepX) {
      const u = (x + 0.5) / w;
      // Match VisionSpatialEnvironment ERP convention: u=0.5 -> -Z (yaw=0)
      const az = (u - 0.5) * 2 * Math.PI;
      const dx = Math.sin(az) * sinPolar;
      const dz = -Math.cos(az) * sinPolar;

      const idx = (y * w + x) * 4;
      const rL = srgbByteToLinear(rgba[idx]);
      const gL = srgbByteToLinear(rgba[idx + 1]);
      const bL = srgbByteToLinear(rgba[idx + 2]);
      const luma = 0.2126 * rL + 0.7152 * gL + 0.0722 * bL;

      weightSum += dOmega;
      lumaSum += luma * dOmega;

      // Pre-convolved Order-2 Ramamoorthi-Hanrahan diffuse irradiance SH coefficients (c_k^2 * A_l / pi)
      // matching `planar_room_depth.py::compute_erp_sh9_irradiance` and Z-polar runtime shaders (`visionSpatialEnv.js`,
      // `SpatialHdrMetalRenderer.swift`): for uniform linear radiance L, sh9[0] == L and sh9[1..8] == 0.
      const basis = [
        1.0 / (4.0 * Math.PI),
        dy * (1.0 / (2.0 * Math.PI)),
        dz * (1.0 / (2.0 * Math.PI)),
        dx * (1.0 / (2.0 * Math.PI)),
        (dx * dy) * (15.0 / (16.0 * Math.PI)),
        (dy * dz) * (15.0 / (16.0 * Math.PI)),
        (3.0 * dz * dz - 1.0) * (5.0 / (64.0 * Math.PI)),
        (dx * dz) * (15.0 / (16.0 * Math.PI)),
        (dx * dx - dy * dy) * (15.0 / (64.0 * Math.PI)),
      ];
      for (let k = 0; k < 9; k++) {
        const bw = basis[k] * dOmega;
        sh[k][0] += rL * bw;
        sh[k][1] += gL * bw;
        sh[k][2] += bL * bw;
      }

      // Upper-hemisphere bright light sources drive dominant key-light vector
      if (dy > -0.15) {
        const kw = Math.pow(Math.max(0, luma), 2.2) * dOmega;
        keyWx += dx * kw;
        keyWy += Math.max(0.08, dy) * kw;
        keyWz += dz * kw;
        keyR += rL * kw;
        keyG += gL * kw;
        keyB += bL * kw;
        keyWeight += kw;
      }
    }
  }

  const meanLumaLin = weightSum > 1e-5 ? lumaSum / weightSum : 0.28;
  // Normalize discrete solid-angle sum to exact 4*pi over the sphere (matches compute_erp_sh9_irradiance)
  const omegaNorm = weightSum > 1e-5 ? ((4.0 * Math.PI) / weightSum) : 1.0;
  const sh9 = sh.map((rgb) => [
    +(rgb[0] * omegaNorm).toFixed(5),
    +(rgb[1] * omegaNorm).toFixed(5),
    +(rgb[2] * omegaNorm).toFixed(5),
  ]);

  const ambRaw = [
    Math.max(0.02, sh9[0][0]),
    Math.max(0.02, sh9[0][1]),
    Math.max(0.02, sh9[0][2]),
  ];
  const ambAvg = Math.max(1e-4, (ambRaw[0] + ambRaw[1] + ambRaw[2]) / 3);
  const ambientRgb = ambRaw.map((c) => +clamp(c / ambAvg, 0.65, 1.38).toFixed(4));

  let keyDir = [0.0, 0.42, -0.9075];
  const keyLen = Math.hypot(keyWx, keyWy, keyWz);
  if (keyLen > 1e-5) {
    keyDir = [
      +(keyWx / keyLen).toFixed(4),
      +clamp(keyWy / keyLen, 0.12, 0.92).toFixed(4),
      +(keyWz / keyLen).toFixed(4),
    ];
    const kl2 = Math.hypot(keyDir[0], keyDir[1], keyDir[2]) || 1;
    keyDir = [+(keyDir[0] / kl2).toFixed(4), +(keyDir[1] / kl2).toFixed(4), +(keyDir[2] / kl2).toFixed(4)];
  }

  let keyRgb = [1.0, 0.98, 0.94];
  if (keyWeight > 1e-5) {
    const kr = keyR / keyWeight, kg = keyG / keyWeight, kb = keyB / keyWeight;
    const kAvg = Math.max(1e-4, (kr + kg + kb) / 3);
    keyRgb = [
      +clamp(kr / kAvg, 0.68, 1.35).toFixed(4),
      +clamp(kg / kAvg, 0.68, 1.35).toFixed(4),
      +clamp(kb / kAvg, 0.68, 1.35).toFixed(4),
    ];
  }

  const swatches = [
    linearToHex(ambientRgb[0] * 0.42, ambientRgb[1] * 0.42, ambientRgb[2] * 0.42),
    linearToHex(keyRgb[0] * 0.68, keyRgb[1] * 0.68, keyRgb[2] * 0.68),
    linearToHex(ambientRgb[0] * 0.16, ambientRgb[1] * 0.16, ambientRgb[2] * 0.16),
  ];

  return {
    ambientRgb,
    keyRgb,
    keyDir,
    meanLumaLin: +clamp(meanLumaLin, 0.04, 0.92).toFixed(4),
    daylight: meanLumaLin >= 0.22,
    sh9,
    swatches,
  };
}

// Bilinear ERP depth lookup (u, v in 0..1, wraps in u) for the parallax proxy.
function sampleProxyDepth(dep, u, v) {
  const w = dep.width | 0, h = dep.height | 0, m = dep.metres;
  const fx = u * w - 0.5, fy = Math.min(h - 1.001, Math.max(0, v * h - 0.5));
  const x0 = Math.floor(fx), y0 = fy | 0, tx = fx - x0, ty = fy - y0;
  const xa = ((x0 % w) + w) % w, xb = (xa + 1) % w;
  const a = m[y0 * w + xa] * (1 - tx) + m[y0 * w + xb] * tx;
  const b = m[(y0 + 1) * w + xa] * (1 - tx) + m[(y0 + 1) * w + xb] * tx;
  return a * (1 - ty) + b * ty;
}

/**
 * Pose-assisted spherical equirectangular stitcher with raised-cosine feather blending
 * and smooth zenith/nadir + azimuth gap harmonic completion.
 *
 * parallax (optional): { centres: [[x, y, z] per frame, metres, same world axes as the poses, relative to the panorama
 * centre], radiusM: proxy sphere radius, depth: optional { width, height, metres: Float32Array } ERP depth from the
 * panorama centre }. A handheld sweep turns the body, so the camera sits ~0.2-0.4 m in front of the turning axis and
 * near walls and furniture land degrees apart in neighbouring frames. Each output direction is placed on the proxy
 * surface and projected into every frame from that frame's own camera centre, so content near the proxy depth lines
 * up again (roomScanAlign.estimateProxyRadius picks the radius from the overlaps).
 */
export function stitchPoseFramesToErp(frames, {
  erpWidth = 1024,
  erpHeight = 512,
  parallax = null,
} = {}) {
  const W = Math.max(64, erpWidth | 0);
  const H = Math.max(32, erpHeight | 0);
  const accumR = new Float32Array(W * H);
  const accumG = new Float32Array(W * H);
  const accumB = new Float32Array(W * H);
  const accumW = new Float32Array(W * H);
  const pRadius = parallax ? Math.max(0.3, Number(parallax.radiusM) || 2.5) : 0;
  const pDepth = parallax && parallax.depth && parallax.depth.metres ? parallax.depth : null;

  const validFrames = Array.isArray(frames) ? frames.filter((f) => f && f.rgba && f.width >= 4 && f.height >= 4) : [];
  if (validFrames.length === 0) {
    throw new Error('未采集到有效环扫画面帧');
  }

  // Precompute spherical ray unit vectors per row/col for fast inner-loop projection
  const sinAz = new Float32Array(W);
  const cosAz = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    const u = (x + 0.5) / W;
    const az = (u - 0.5) * 2 * Math.PI;
    sinAz[x] = Math.sin(az);
    cosAz[x] = -Math.cos(az);
  }

  for (const frame of validFrames) {
    const fw = frame.width | 0;
    const fh = frame.height | 0;
    const src = frame.rgba;
    const hfovRad = clamp(Number(frame.hfovDeg) || 68, 35, 115) * DEG2RAD;
    const tanHalfX = Math.tan(hfovRad * 0.5);
    const tanHalfY = tanHalfX * (fh / fw);
    const basis = buildCameraBasisFromEulerDeg(frame.yawDeg || 0, frame.pitchDeg || 0, frame.rollDeg || 0);
    const [rx, ry, rz] = basis.right;
    const [ux, uy, uz] = basis.up;
    const [fx, fy, fz] = basis.fwd;
    const fi = frames.indexOf(frame); // parallax.centres follows the caller's frame order
    const cen = parallax && Array.isArray(parallax.centres) && Array.isArray(parallax.centres[fi]) ? parallax.centres[fi] : null;

    // Bounding elevation band to avoid scanning irrelevant rows (seen through the proxy, a frame's rows move by up to
    // asin(|centre| / nearest proxy depth))
    let pxMargin = 0;
    if (cen) {
      let dMin = pRadius;
      if (pDepth) { dMin = Infinity; for (let i = 0; i < pDepth.metres.length; i++) dMin = Math.min(dMin, pDepth.metres[i]); }
      pxMargin = Math.asin(clamp(Math.sqrt(cen[0] * cen[0] + cen[1] * cen[1] + cen[2] * cen[2]) / Math.max(0.3, dMin), 0, 1));
    }
    const maxHalfDiag = Math.atan(Math.hypot(tanHalfX, tanHalfY)) + 0.06 + pxMargin;
    const centerEl = Math.asin(clamp(fy, -1, 1));
    const elMin = Math.max(-Math.PI * 0.5, centerEl - maxHalfDiag);
    const elMax = Math.min(Math.PI * 0.5, centerEl + maxHalfDiag);
    const yStart = Math.max(0, Math.floor(((Math.PI * 0.5 - elMax) / Math.PI) * H));
    const yEnd = Math.min(H - 1, Math.ceil(((Math.PI * 0.5 - elMin) / Math.PI) * H));

    for (let y = yStart; y <= yEnd; y++) {
      const v = (y + 0.5) / H;
      const polar = v * Math.PI;
      const sinP = Math.sin(polar);
      const dy = Math.cos(polar);
      const rowOff = y * W;

      for (let x = 0; x < W; x++) {
        let dx = sinAz[x] * sinP;
        let dz = cosAz[x] * sinP;
        let dyy = dy;
        if (cen) {
          const D = pDepth ? sampleProxyDepth(pDepth, (x + 0.5) / W, (y + 0.5) / H) : pRadius;
          const vx = D * dx - cen[0], vy = D * dy - cen[1], vz = D * dz - cen[2];
          const iL = 1 / (Math.sqrt(vx * vx + vy * vy + vz * vz) || 1);
          dx = vx * iL; dyy = vy * iL; dz = vz * iL;
        }

        const camZ = dx * fx + dyy * fy + dz * fz;
        if (camZ <= 0.05) continue;

        const nx = (dx * rx + dyy * ry + dz * rz) / (camZ * tanHalfX);
        if (nx <= -1.0 || nx >= 1.0) continue;
        const ny = (dx * ux + dyy * uy + dz * uz) / (camZ * tanHalfY);
        if (ny <= -1.0 || ny >= 1.0) continue;

        // Raised-cosine 2D feathering weight eliminates exposure/alignment seam edges
        const wx = Math.cos(nx * Math.PI * 0.5);
        const wy = Math.cos(ny * Math.PI * 0.5);
        const w = Math.max(1e-4, wx * wx * wy * wy);

        const sx = clamp((nx * 0.5 + 0.5) * (fw - 1), 0, fw - 1.001);
        const sy = clamp((0.5 - ny * 0.5) * (fh - 1), 0, fh - 1.001);
        const x0 = sx | 0;
        const y0 = sy | 0;
        const tx = sx - x0;
        const ty = sy - y0;
        const i00 = (y0 * fw + x0) * 4;
        const i10 = i00 + 4;
        const i01 = i00 + fw * 4;
        const i11 = i01 + 4;

        const w00 = (1 - tx) * (1 - ty);
        const w10 = tx * (1 - ty);
        const w01 = (1 - tx) * ty;
        const w11 = tx * ty;

        const r = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11;
        const g = src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11;
        const b = src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11;

        const p = rowOff + x;
        accumR[p] += r * w;
        accumG[p] += g * w;
        accumB[p] += b * w;
        accumW[p] += w;
      }
    }
  }

  const outRgba = new Uint8ClampedArray(W * H * 4);
  const rowValidCount = new Int32Array(H);

  for (let y = 0; y < H; y++) {
    const rowOff = y * W;
    for (let x = 0; x < W; x++) {
      const p = rowOff + x;
      const w = accumW[p];
      if (w > 1e-4) {
        const o = p * 4;
        outRgba[o] = Math.round(accumR[p] / w);
        outRgba[o + 1] = Math.round(accumG[p] / w);
        outRgba[o + 2] = Math.round(accumB[p] / w);
        outRgba[o + 3] = 255;
        rowValidCount[y]++;
      }
    }
  }

  // 1. Horizontal circular wrap-around interpolation for any uncovered azimuth gaps on partially valid rows
  for (let y = 0; y < H; y++) {
    const validCnt = rowValidCount[y];
    if (validCnt <= 0 || validCnt >= W) continue;
    const rowOff = y * W;
    let firstValid = -1;
    for (let x = 0; x < W; x++) {
      if (accumW[rowOff + x] > 1e-4) {
        firstValid = x;
        break;
      }
    }
    if (firstValid < 0) continue;

    let prevValid = firstValid;
    for (let step = 1; step <= W; step++) {
      const x = (firstValid + step) % W;
      if (accumW[rowOff + x] > 1e-4 || step === W) {
        const gap = (x - prevValid + W) % W;
        if (gap > 1) {
          const pA = (rowOff + prevValid) * 4;
          const pB = (rowOff + x) * 4;
          for (let g = 1; g < gap; g++) {
            const gx = (prevValid + g) % W;
            const t = 0.5 - 0.5 * Math.cos((g / gap) * Math.PI);
            const po = (rowOff + gx) * 4;
            outRgba[po] = Math.round(outRgba[pA] * (1 - t) + outRgba[pB] * t);
            outRgba[po + 1] = Math.round(outRgba[pA + 1] * (1 - t) + outRgba[pB + 1] * t);
            outRgba[po + 2] = Math.round(outRgba[pA + 2] * (1 - t) + outRgba[pB + 2] * t);
            outRgba[po + 3] = 255;
            accumW[rowOff + gx] = 1e-3;
          }
        }
        prevValid = x;
      }
    }
    rowValidCount[y] = W;
  }

  // 2. Smooth zenith & nadir harmonic pole completion (eliminates ceiling/floor black holes & polar swirl)
  let topValidRow = -1;
  let botValidRow = -1;
  for (let y = 0; y < H; y++) {
    if (rowValidCount[y] > 0) {
      if (topValidRow < 0) topValidRow = y;
      botValidRow = y;
    }
  }
  if (topValidRow < 0) {
    outRgba.fill(48);
    for (let i = 3; i < outRgba.length; i += 4) outRgba[i] = 255;
    return { rgba: outRgba, width: W, height: H };
  }

  // Fill any intermediate empty rows vertically
  let lastY = topValidRow;
  for (let y = topValidRow + 1; y <= botValidRow; y++) {
    if (rowValidCount[y] > 0) {
      if (y - lastY > 1) {
        for (let gy = lastY + 1; gy < y; gy++) {
          const t = (gy - lastY) / (y - lastY);
          for (let x = 0; x < W; x++) {
            const pA = (lastY * W + x) * 4;
            const pB = (y * W + x) * 4;
            const po = (gy * W + x) * 4;
            outRgba[po] = Math.round(outRgba[pA] * (1 - t) + outRgba[pB] * t);
            outRgba[po + 1] = Math.round(outRgba[pA + 1] * (1 - t) + outRgba[pB + 1] * t);
            outRgba[po + 2] = Math.round(outRgba[pA + 2] * (1 - t) + outRgba[pB + 2] * t);
            outRgba[po + 3] = 255;
          }
        }
      }
      lastY = y;
    }
  }

  // Zenith cap [0 .. topValidRow-1]: converge smoothly to ring average so zenith pole is C1-continuous
  if (topValidRow > 0) {
    let mr = 0, mg = 0, mb = 0;
    for (let x = 0; x < W; x++) {
      const p = (topValidRow * W + x) * 4;
      mr += outRgba[p];
      mg += outRgba[p + 1];
      mb += outRgba[p + 2];
    }
    mr /= W; mg /= W; mb /= W;
    for (let y = 0; y < topValidRow; y++) {
      const t = y / Math.max(1, topValidRow); // 0 at exact zenith pole -> 1 at topValidRow
      const s = 0.5 - 0.5 * Math.cos(t * Math.PI);
      for (let x = 0; x < W; x++) {
        const pSrc = (topValidRow * W + x) * 4;
        const po = (y * W + x) * 4;
        outRgba[po] = Math.round(mr * (1 - s) + outRgba[pSrc] * s);
        outRgba[po + 1] = Math.round(mg * (1 - s) + outRgba[pSrc + 1] * s);
        outRgba[po + 2] = Math.round(mb * (1 - s) + outRgba[pSrc + 2] * s);
        outRgba[po + 3] = 255;
      }
    }
  }

  // Nadir cap [botValidRow+1 .. H-1]: converge smoothly to darkened floor ring average so nadir pole is C1-continuous
  if (botValidRow < H - 1) {
    let mr = 0, mg = 0, mb = 0;
    for (let x = 0; x < W; x++) {
      const p = (botValidRow * W + x) * 4;
      mr += outRgba[p];
      mg += outRgba[p + 1];
      mb += outRgba[p + 2];
    }
    mr = (mr / W) * 0.90;
    mg = (mg / W) * 0.90;
    mb = (mb / W) * 0.90;
    const span = Math.max(1, (H - 1) - botValidRow);
    for (let y = botValidRow + 1; y < H; y++) {
      const t = (y - botValidRow) / span; // 0 at botValidRow -> 1 at exact nadir pole
      const s = 0.5 - 0.5 * Math.cos(t * Math.PI);
      for (let x = 0; x < W; x++) {
        const pSrc = (botValidRow * W + x) * 4;
        const po = (y * W + x) * 4;
        outRgba[po] = Math.round(outRgba[pSrc] * (1 - s) + mr * s);
        outRgba[po + 1] = Math.round(outRgba[pSrc + 1] * (1 - s) + mg * s);
        outRgba[po + 2] = Math.round(outRgba[pSrc + 2] * (1 - s) + mb * s);
        outRgba[po + 3] = 255;
      }
    }
  }

  return { rgba: outRgba, width: W, height: H };
}

/**
 * Synthesizes a lightweight metric 8-bit log-depth map (`256x128`) calibrated to `floorY`
 * and estimated room wall shell so static scanned rooms have natural micro-6DoF parallax
 * and exact floor plane grounding.
 */
export function buildMetricDepthFromErpAndFloor(erpRgba, erpWidth, erpHeight, {
  floorY = -1.35,
  ceilY = 1.40,
  roomRadiusXM = 2.35,
  roomRadiusZM = 2.55,
  dMinM = 0.95,
  dMaxM = 8.50,
  depthWidth = 256,
  depthHeight = 128,
  wallsM = null,
} = {}) {
  const dw = Math.max(32, depthWidth | 0);
  const dh = Math.max(16, depthHeight | 0);
  // Measured walls (Claude branch round 20): horizontal wall distance per azimuth column from the scan's own stereo
  // (roomScanAlign.estimateScanRoomDepth, native captures with camera positions) replace the assumed ellipse.
  const walls = (wallsM && wallsM.length >= 16 && Array.prototype.every.call(wallsM, (v) => Number.isFinite(v) && v > 0.3)) ? wallsM : null;
  const wallAtU = (u) => {
    const n = walls.length, f = u * n - 0.5, i0 = Math.floor(f), t = f - i0;
    const a = walls[((i0 % n) + n) % n], b = walls[(((i0 + 1) % n) + n) % n];
    return Math.exp(Math.log(a) * (1 - t) + Math.log(b) * t);
  };
  const effFloorY = clamp(floorY, -2.20, -0.65);
  const effCeilY = clamp(ceilY, 0.95, 2.60);
  const logDenom = Math.log(dMaxM / dMinM);

  // Estimate gentle azimuth wall-distance modulation from horizon luminance/gradient cues
  const wallScaleByCol = new Float32Array(dw);
  for (let x = 0; x < dw; x++) {
    const ex = Math.min(erpWidth - 1, Math.floor(((x + 0.5) / dw) * erpWidth));
    let horizonLuma = 0;
    let count = 0;
    const y0 = Math.floor(erpHeight * 0.34);
    const y1 = Math.ceil(erpHeight * 0.62);
    for (let ey = y0; ey < y1; ey += 2) {
      const idx = (ey * erpWidth + ex) * 4;
      horizonLuma += (0.2126 * erpRgba[idx] + 0.7152 * erpRgba[idx + 1] + 0.0722 * erpRgba[idx + 2]) / 255;
      count++;
    }
    const meanL = count > 0 ? horizonLuma / count : 0.45;
    // Brighter window/opening sectors recede slightly further; darker near-wall sectors sit slightly closer
    wallScaleByCol[x] = clamp(0.88 + 0.30 * meanL, 0.84, 1.24);
  }

  // Circular box-blur on wallScaleByCol so wall shell is C1 smooth (zero jagged depth cliffs)
  const smoothWallScale = new Float32Array(dw);
  const kRadius = 6;
  for (let x = 0; x < dw; x++) {
    let s = 0;
    for (let k = -kRadius; k <= kRadius; k++) {
      s += wallScaleByCol[(x + k + dw) % dw];
    }
    smoothWallScale[x] = s / (2 * kRadius + 1);
  }

  const gray = new Uint8Array(dw * dh);
  const depthRgba = new Uint8ClampedArray(dw * dh * 4);

  for (let y = 0; y < dh; y++) {
    const v = (y + 0.5) / dh;
    const polar = v * Math.PI;
    const sinP = Math.sin(polar);
    const dy = Math.cos(polar);

    for (let x = 0; x < dw; x++) {
      const u = (x + 0.5) / dw;
      const az = (u - 0.5) * 2 * Math.PI;
      const dx = Math.sin(az) * sinP;
      const dz = -Math.cos(az) * sinP;

      // Ellipsoidal/soft-box horizontal wall intersection distance (or the measured wall of this column)
      const horizDenom = Math.hypot(dx / Math.max(1.1, roomRadiusXM), dz / Math.max(1.1, roomRadiusZM));
      const dWall = walls
        ? wallAtU(u) / Math.max(0.05, sinP)
        : (horizDenom > 1e-4 ? (1.0 / horizDenom) : dMaxM) * smoothWallScale[x];
      const dFloor = dy < -1e-3 ? Math.abs(effFloorY) / (-dy) : dMaxM;
      const dCeil = dy > 1e-3 ? effCeilY / dy : dMaxM;

      // Smooth min between wall & floor/ceiling planes
      const dPlane = Math.min(dFloor, dCeil);
      const dMetric = clamp(Math.min(dWall, dPlane), dMinM, dMaxM);
      const normLog = clamp(Math.log(dMetric / dMinM) / logDenom, 0, 1);
      const byteVal = Math.round(normLog * 255);

      const idx = y * dw + x;
      gray[idx] = byteVal;
      const o = idx * 4;
      depthRgba[o] = byteVal;
      depthRgba[o + 1] = byteVal;
      depthRgba[o + 2] = byteVal;
      depthRgba[o + 3] = 255;
    }
  }

  return {
    gray,
    rgba: depthRgba,
    width: dw,
    height: dh,
    dMinM,
    dMaxM,
    floorY: +effFloorY.toFixed(3),
    ceilY: +effCeilY.toFixed(3),
  };
}

// Pure JS minimal uncompressed/zlib PNG encoder fallback when OffscreenCanvas/HTMLCanvasElement is unavailable (Node tests)
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function encodeRgbaToPngBytesFallback(rgba, width, height) {
  const rowBytes = width * 4 + 1;
  const raw = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const dstOff = y * rowBytes;
    raw[dstOff] = 0; // filter type 0
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), dstOff + 1);
  }
  // Zlib stored blocks (65535 max per block)
  const blocks = [];
  let pos = 0;
  while (pos < raw.length) {
    const len = Math.min(65535, raw.length - pos);
    const last = (pos + len >= raw.length) ? 1 : 0;
    const hdr = new Uint8Array(5);
    hdr[0] = last;
    hdr[1] = len & 0xff;
    hdr[2] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    hdr[3] = nlen & 0xff;
    hdr[4] = (nlen >>> 8) & 0xff;
    blocks.push(hdr, raw.subarray(pos, pos + len));
    pos += len;
  }
  let zLen = 2 + 4;
  for (const b of blocks) zLen += b.length;
  const zlib = new Uint8Array(zLen);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  let zp = 2;
  for (const b of blocks) {
    zlib.set(b, zp);
    zp += b.length;
  }
  const ad = adler32(raw);
  zlib[zp] = (ad >>> 24) & 0xff;
  zlib[zp + 1] = (ad >>> 16) & 0xff;
  zlib[zp + 2] = (ad >>> 8) & 0xff;
  zlib[zp + 3] = ad & 0xff;

  const makeChunk = (typeStr, data) => {
    const chunk = new Uint8Array(12 + data.length);
    const dv = new DataView(chunk.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) chunk[4 + i] = typeStr.charCodeAt(i);
    chunk.set(data, 8);
    dv.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)), false);
    return chunk;
  };

  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, width, false);
  idv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const cIhdr = makeChunk('IHDR', ihdr);
  const cIdat = makeChunk('IDAT', zlib);
  const cIend = makeChunk('IEND', new Uint8Array(0));
  const total = new Uint8Array(sig.length + cIhdr.length + cIdat.length + cIend.length);
  let p = 0;
  for (const part of [sig, cIhdr, cIdat, cIend]) {
    total.set(part, p);
    p += part.length;
  }
  return total;
}

function uint8ToBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function encodeRgbaToDataUrl(rgba, width, height, mimeType = 'image/jpeg', quality = 0.86) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    const ctx = c.getContext('2d');
    if (ctx && typeof ctx.createImageData === 'function') {
      const imgData = ctx.createImageData(width, height);
      imgData.data.set(rgba);
      ctx.putImageData(imgData, 0, 0);
      const dataUrl = c.toDataURL(mimeType, quality);
      if (dataUrl && dataUrl.startsWith('data:image/')) {
        return dataUrl;
      }
    }
  }
  const pngBytes = encodeRgbaToPngBytesFallback(rgba, width, height);
  return `data:image/png;base64,${uint8ToBase64(pngBytes)}`;
}

function resizeRgbaNearestOrBilinear(rgba, srcW, srcH, dstW, dstH) {
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor(((y + 0.5) / dstH) * srcH));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor(((x + 0.5) / dstW) * srcW));
      const si = (sy * srcW + sx) * 4;
      const di = (y * dstW + x) * 4;
      out[di] = rgba[si];
      out[di + 1] = rgba[si + 1];
      out[di + 2] = rgba[si + 2];
      out[di + 3] = 255;
    }
  }
  return out;
}

/**
 * Generates 100% synthetic room sweep frames (walls, warm window light, wood floor, ceiling)
 * for deterministic unit/E2E verification without accessing any real camera or user media.
 *
 * When `boxRoomM` (e.g. `{ front: 1.8, back: 2.2, left: 2.1, right: 2.5 }`) is provided, ray-casts
 * each frame from a handheld body-turn arc `posM = [horizFwdX * swingRadiusM, 0, horizFwdZ * swingRadiusM]`
 * against an exact metric 3D rectangular room (`x in [-left, +right]`, `y in [floorY, ceilY]`,
 * `z in [-front, +back]`) textured with multi-scale non-periodic spatial detail, architectural window
 * mullions, wood floor planks, and coffered ceiling panels, attaching `posM` to each returned frame.
 * When `boxRoomM` is omitted (`null`), 100% preserves the legacy rotation-only synthetic pattern.
 */
export function synthesizeTestRoomSweepFrames({
  sectorCount = 12,
  frameWidth = 96,
  frameHeight = 72,
  hfovDeg = 72,
  floorY = -1.35,
  warmWindowAzimuthDeg = 25,
  swingRadiusM = 0,
  boxRoomM = null,
} = {}) {
  const frames = [];
  const winAz = warmWindowAzimuthDeg * DEG2RAD;
  const useBoxRoom = Boolean(boxRoomM && typeof boxRoomM === 'object');
  const swingR = Math.max(0, Number(swingRadiusM) || 0);
  const x0 = useBoxRoom ? -clamp(Number(boxRoomM.left) || 2.1, 0.8, 12.0) : -2.1;
  const x1 = useBoxRoom ? clamp(Number(boxRoomM.right) || 2.5, 0.8, 12.0) : 2.5;
  const z0 = useBoxRoom ? -clamp(Number(boxRoomM.front) || 1.8, 0.8, 12.0) : -1.8;
  const z1 = useBoxRoom ? clamp(Number(boxRoomM.back) || 2.2, 0.8, 12.0) : 2.2;
  const y0 = clamp(Number(floorY) || -1.35, -2.20, -0.65);
  const y1 = useBoxRoom && Number.isFinite(Number(boxRoomM.ceil))
    ? clamp(Number(boxRoomM.ceil), 0.95, 3.20)
    : clamp(2.75 + y0, 1.15, 2.35);

  const hash3 = (ix, iy, iz) => {
    let v = Math.imul((ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791), 2654435761) >>> 0;
    v = ((v ^ (v >>> 13)) * 1274126177) >>> 0;
    return ((v ^ (v >>> 16)) & 0xffff) / 65535.0;
  };

  for (let i = 0; i < sectorCount; i++) {
    const yawDeg = (i / sectorCount) * 360 - 180;
    const pitchDeg = (i % 2 === 0) ? -4 : 4;
    const rgba = new Uint8ClampedArray(frameWidth * frameHeight * 4);
    const basis = buildCameraBasisFromEulerDeg(yawDeg, pitchDeg, 0);
    const tanHalfX = Math.tan((hfovDeg * DEG2RAD) * 0.5);
    const tanHalfY = tanHalfX * (frameHeight / frameWidth);

    if (useBoxRoom) {
      const yawRad = yawDeg * DEG2RAD;
      const cx = -Math.sin(yawRad) * swingR;
      const cy = 0;
      const cz = -Math.cos(yawRad) * swingR;
      const denomW = Math.max(1, frameWidth - 1);
      const denomH = Math.max(1, frameHeight - 1);
      const [fx, fy, fz] = basis.fwd;
      const [rx, ry, rz] = basis.right;
      const [ux, uy, uz] = basis.up;

      for (let y = 0; y < frameHeight; y++) {
        const ny = 1 - (2 * y) / denomH;
        const rowDx = fx + ny * tanHalfY * ux;
        const rowDy = fy + ny * tanHalfY * uy;
        const rowDz = fz + ny * tanHalfY * uz;
        for (let x = 0; x < frameWidth; x++) {
          const nx = (2 * x) / denomW - 1;
          const dx = rowDx + nx * tanHalfX * rx;
          const dy = rowDy + nx * tanHalfX * ry;
          const dz = rowDz + nx * tanHalfX * rz;

          let t = 1e9;
          let hitFace = 0; // 0=wallX, 1=floor/ceil, 2=wallZ
          if (dx > 1e-9) {
            const tx = (x1 - cx) / dx;
            if (tx < t) { t = tx; hitFace = 0; }
          } else if (dx < -1e-9) {
            const tx = (x0 - cx) / dx;
            if (tx < t) { t = tx; hitFace = 0; }
          }
          if (dz > 1e-9) {
            const tz = (z1 - cz) / dz;
            if (tz < t) { t = tz; hitFace = 2; }
          } else if (dz < -1e-9) {
            const tz = (z0 - cz) / dz;
            if (tz < t) { t = tz; hitFace = 2; }
          }
          if (dy > 1e-9) {
            const ty = (y1 - cy) / dy;
            if (ty < t) { t = ty; hitFace = 1; }
          } else if (dy < -1e-9) {
            const ty = (y0 - cy) / dy;
            if (ty < t) { t = ty; hitFace = 1; }
          }

          const hx = cx + t * dx;
          const hy = cy + t * dy;
          const hz = cz + t * dz;

          const qx = Math.floor(hx * 3.2), qy = Math.floor(hy * 3.2), qz = Math.floor(hz * 3.2);
          const mx = Math.floor(hx * 11.5), my = Math.floor(hy * 11.5), mz = Math.floor(hz * 11.5);
          const hCoarse = hash3(qx, qy, qz);
          const hFine = hash3(mx, my, mz);
          const hTint = hash3(mz, qx, my);

          let r = 132, g = 126, b = 118;
          if (hitFace === 1 && dy < 0) {
            // Warm larch/oak floor planks + board joints + fine grain (non-saturated [36..218])
            const boardIdx = Math.floor(hx / 0.14);
            const boardFrac = (hx / 0.14) - boardIdx;
            const seam = (boardFrac < 0.045 || boardFrac > 0.955) ? 0.68 : 1.0;
            const grain = 0.86 + 0.24 * hash3(boardIdx, 0, Math.floor(hz * 4.5)) + 0.10 * hFine;
            r = (138 + 26 * hCoarse) * grain * seam;
            g = (102 + 20 * hCoarse) * grain * seam;
            b = (70 + 14 * hTint) * grain * seam;
          } else if (hitFace === 1) {
            // Coffered matte ceiling with subtle acoustic panel texture
            const panelSeam = (Math.abs((hx - Math.round(hx * 1.25) / 1.25)) < 0.02 || Math.abs((hz - Math.round(hz * 1.25) / 1.25)) < 0.02) ? 0.84 : 1.0;
            const base = (196 + 22 * hCoarse + 12 * hFine) * panelSeam;
            r = base;
            g = base - 3;
            b = base - 8;
          } else {
            // Textured architectural walls: wainscoting below -0.45m, framed panels/window mullions, rich multi-scale blocks
            const uWall = hitFace === 0 ? hz : hx;
            const isFrontWindow = (hitFace === 2 && dz < 0 && Math.abs(hx - 0.35) < 0.72 && hy > -0.28 && hy < 0.78);
            if (isFrontWindow) {
              const mullion = (Math.abs(hx - 0.35) < 0.028 || Math.abs(hy - 0.25) < 0.028 || Math.abs(Math.abs(hx - 0.35) - 0.70) < 0.032) ? 1 : 0;
              if (mullion) {
                r = 78 + 18 * hFine;
                g = 68 + 16 * hFine;
                b = 58 + 14 * hFine;
              } else {
                r = 198 + 28 * hCoarse + 10 * hFine;
                g = 188 + 24 * hCoarse + 10 * hFine;
                b = 166 + 22 * hTint + 8 * hFine;
              }
            } else if (hy < -0.48) {
              // Wood wainscoting + chair rail molding
              const rail = hy > -0.53 ? 0.76 : 1.0;
              const stile = Math.abs((uWall - Math.round(uWall * 2.0) / 2.0)) < 0.024 ? 0.80 : 1.0;
              const base = (92 + 54 * hCoarse + 26 * hFine) * rail * stile;
              r = base * 1.08;
              g = base * 0.93;
              b = base * 0.78;
            } else {
              // Textured upper walls with framed artwork / shelving grid + warm directional light gradient
              const azApprox = Math.atan2(hx, -hz);
              const winGlow = Math.max(0, Math.cos(azApprox - winAz)) * 22;
              const gridEdge = (Math.abs((uWall - Math.round(uWall * 1.6) / 1.6)) < 0.022 || Math.abs((hy - Math.round(hy * 1.8) / 1.8)) < 0.020) ? 0.74 : 1.0;
              const base = (76 + 96 * hCoarse + 36 * hFine + winGlow) * gridEdge;
              r = base + 12 * hTint;
              g = base * 0.95 + 8 * hFine;
              b = base * 0.88 + 10 * (1 - hTint);
            }
          }

          const o = (y * frameWidth + x) * 4;
          rgba[o] = Math.round(clamp(r, 24, 238));
          rgba[o + 1] = Math.round(clamp(g, 24, 238));
          rgba[o + 2] = Math.round(clamp(b, 24, 238));
          rgba[o + 3] = 255;
        }
      }
      frames.push({
        rgba,
        width: frameWidth,
        height: frameHeight,
        yawDeg,
        pitchDeg,
        rollDeg: 0,
        hfovDeg,
        floorY: y0,
        posM: [+cx.toFixed(5), +cy.toFixed(5), +cz.toFixed(5)],
      });
      continue;
    }

    for (let y = 0; y < frameHeight; y++) {
      const ny = 1 - 2 * ((y + 0.5) / frameHeight);
      for (let x = 0; x < frameWidth; x++) {
        const nx = 2 * ((x + 0.5) / frameWidth) - 1;
        let dx = basis.fwd[0] + nx * tanHalfX * basis.right[0] + ny * tanHalfY * basis.up[0];
        let dy = basis.fwd[1] + nx * tanHalfX * basis.right[1] + ny * tanHalfY * basis.up[1];
        let dz = basis.fwd[2] + nx * tanHalfX * basis.right[2] + ny * tanHalfY * basis.up[2];
        const len = Math.hypot(dx, dy, dz) || 1;
        dx /= len; dy /= len; dz /= len;

        const az = Math.atan2(dx, -dz);
        const winAlign = Math.max(0, Math.cos(az - winAz));
        let r = 148, g = 142, b = 136;
        if (dy < -0.26) {
          // Warm hardwood floor pattern
          const plank = 0.5 + 0.5 * Math.sin((dx / Math.max(0.12, -dy)) * 9.0);
          r = 126 + 22 * plank;
          g = 92 + 16 * plank;
          b = 64 + 12 * plank;
        } else if (dy > 0.38) {
          // Soft matte ceiling
          r = 212; g = 210; b = 206;
        } else {
          // Walls + bright warm window light patch
          const winMask = Math.pow(winAlign, 6) * (Math.abs(dy) < 0.24 ? 1.0 : 0.25);
          r = 144 + 105 * winMask;
          g = 140 + 96 * winMask;
          b = 136 + 78 * winMask;
        }
        const o = (y * frameWidth + x) * 4;
        rgba[o] = Math.round(clamp(r, 0, 255));
        rgba[o + 1] = Math.round(clamp(g, 0, 255));
        rgba[o + 2] = Math.round(clamp(b, 0, 255));
        rgba[o + 3] = 255;
      }
    }
    frames.push({
      rgba,
      width: frameWidth,
      height: frameHeight,
      yawDeg,
      pitchDeg,
      rollDeg: 0,
      hfovDeg,
      floorY,
    });
  }
  return frames;
}

class LocalScannedRoomStore {
  constructor() {
    this._memMap = new Map();
    this._dbPromise = null;
  }

  _openIdb() {
    if (this._dbPromise) return this._dbPromise;
    if (typeof indexedDB === 'undefined' || !indexedDB) {
      return Promise.resolve(null);
    }
    this._dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
    return this._dbPromise;
  }

  async listAll() {
    const db = await this._openIdb();
    const merged = new Map(this._memMap);
    if (db) {
      const rows = await new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, 'readonly');
          const req = tx.objectStore(IDB_STORE).getAll();
          req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
          req.onerror = () => resolve([]);
        } catch (_) {
          resolve([]);
        }
      });
      for (const r of rows) {
        if (r && r.id) merged.set(r.id, r);
      }
    }
    return Array.from(merged.values()).sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
  }

  async put(record) {
    if (!record || !record.id) return record;
    this._memMap.set(record.id, record);
    const db = await this._openIdb();
    if (db) {
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, 'readwrite');
          tx.objectStore(IDB_STORE).put(record);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (_) {
          resolve(false);
        }
      });
    }
    return record;
  }

  async delete(id) {
    const existed = this._memMap.delete(id);
    const db = await this._openIdb();
    if (db) {
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_STORE, 'readwrite');
          tx.objectStore(IDB_STORE).delete(id);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (_) {
          resolve(false);
        }
      });
      return true;
    }
    return existed;
  }
}

export class RealRoomScannerController {
  constructor(options = {}) {
    this.getPoseSnapshot = typeof options.getPoseSnapshot === 'function' ? options.getPoseSnapshot : () => ({ yawDeg: 0, pitchDeg: 0, rollDeg: 0 });
    this.getNativeDisplayPlugin = typeof options.getNativeDisplayPlugin === 'function'
      ? options.getNativeDisplayPlugin
      : () => (typeof globalThis !== 'undefined' ? globalThis.Capacitor?.Plugins?.SpatialDisplay || null : null);
    this.onCatalogChanged = typeof options.onCatalogChanged === 'function' ? options.onCatalogChanged : null;
    this.onActivateRoom = typeof options.onActivateRoom === 'function' ? options.onActivateRoom : null;
    this.isLowPowerDevice = typeof options.isLowPowerDevice === 'function' ? options.isLowPowerDevice : () => false;

    this.store = new LocalScannedRoomStore();
    this.scanning = false;
    this.aeAwbLocked = false;
    this.lockMode = 'idle'; // 'idle' | 'native_ar_locked' | 'web_track_locked' | 'web_auto_fallback'
    this.capturedFrames = [];
    this.sectorFrames = new Array(ROOM_SCAN_SECTOR_COUNT).fill(null);
    this.detectedFloorYM = null;
    this._scanTimer = null;
    this._mediaStream = null;
    this._videoEl = null;
    this._capCanvas = null;
    this._capCtx = null;
    this._scanStartedMs = 0;
    this._savedRoomsCache = [];
    this._liveDevicePose = null;
    this._orientationCleanup = null;
  }

  async _startLiveDeviceOrientationTracking() {
    this._stopLiveDeviceOrientationTracking();
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    try {
      if (
        typeof DeviceOrientationEvent !== 'undefined' &&
        typeof DeviceOrientationEvent.requestPermission === 'function'
      ) {
        await DeviceOrientationEvent.requestPermission().catch(() => null);
      }
    } catch (_) {}

    let yawOriginDeg = null;
    const onOrient = (ev) => {
      if (!ev || ev.alpha == null || ev.beta == null || ev.gamma == null) return;
      const a = Number(ev.alpha) * DEG2RAD;
      const b = Number(ev.beta) * DEG2RAD;
      const g = Number(ev.gamma) * DEG2RAD;
      if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(g)) return;

      // W3C Z-X'-Y'' intrinsic matrix: rear camera looks along -Z_dev in ENU (East, North, Up),
      // completely free of 180-deg gimbal flips when phone is held upright near beta = 90 deg.
      const cA = Math.cos(a), sA = Math.sin(a);
      const cB = Math.cos(b), sB = Math.sin(b);
      const cG = Math.cos(g), sG = Math.sin(g);
      const fwdEast = -(cA * sG + sA * sB * cG);
      const fwdNorth = -(sA * sG - cA * sB * cG);
      const fwdUp = -(cB * cG);
      const horizLen = Math.hypot(fwdEast, fwdNorth);
      if (horizLen < 1e-3) return;

      const rawYawDeg = Math.atan2(-fwdEast, fwdNorth) * RAD2DEG;
      if (yawOriginDeg === null) yawOriginDeg = rawYawDeg;
      let relYawDeg = rawYawDeg - yawOriginDeg;
      while (relYawDeg > 180) relYawDeg -= 360;
      while (relYawDeg < -180) relYawDeg += 360;
      const pitchDeg = Math.asin(clamp(fwdUp, -1, 1)) * RAD2DEG;

      this._liveDevicePose = {
        yawDeg: relYawDeg,
        pitchDeg: clamp(pitchDeg, -75, 75),
        rollDeg: 0,
      };
    };

    window.addEventListener('deviceorientationabsolute', onOrient, true);
    window.addEventListener('deviceorientation', onOrient, true);
    this._orientationCleanup = () => {
      try { window.removeEventListener('deviceorientationabsolute', onOrient, true); } catch (_) {}
      try { window.removeEventListener('deviceorientation', onOrient, true); } catch (_) {}
    };
  }

  _stopLiveDeviceOrientationTracking() {
    if (this._orientationCleanup) {
      const fn = this._orientationCleanup;
      this._orientationCleanup = null;
      fn();
    }
    this._liveDevicePose = null;
  }

  getCoveredSectorCount() {
    let n = 0;
    for (let i = 0; i < ROOM_SCAN_SECTOR_COUNT; i++) {
      if (this.sectorFrames[i]) n++;
    }
    return n;
  }

  getScanState() {
    return {
      scanning: this.scanning,
      aeAwbLocked: this.aeAwbLocked,
      lockMode: this.lockMode,
      coveredSectors: this.getCoveredSectorCount(),
      totalSectors: ROOM_SCAN_SECTOR_COUNT,
      frameCount: this.capturedFrames.length,
      detectedFloorYM: this.detectedFloorYM,
      savedRoomCount: this._savedRoomsCache.length,
    };
  }

  _buildManifestEntryFromRecord(rec) {
    const floorY = clamp(Number(rec.floorY) || -1.35, -2.20, -0.65);
    const ceilY = clamp(Number(rec.ceilY) || 1.42, 1.00, 2.60);
    const rx = clamp(Number(rec.rx) || 2.35, 1.20, 6.00);
    const rz = clamp(Number(rec.rz) || 2.55, 1.20, 6.00);
    return {
      id: rec.id,
      version: String(rec.updatedAtMs || rec.createdAtMs || 1),
      label: String(rec.label || '我的真实房间'),
      shortLabel: String(rec.label || '我的房间').slice(0, 10),
      enLabel: 'Scanned Real Room',
      erp: rec.erpDataUrl,
      depth: rec.depthDataUrl,
      dMinM: Number(rec.dMinM) || 0.95,
      dMaxM: Number(rec.dMaxM) || 8.50,
      floorY,
      ceilY,
      rx,
      rz,
      yawOffsetDeg: 0,
      exposure: 1.0,
      swatches: Array.isArray(rec.swatches) && rec.swatches.length === 3 ? rec.swatches : ['#64748b', '#cbd5e1', '#1e293b'],
      roomMetrics: {
        floorY,
        ceilY,
        roomHeightM: +(ceilY - floorY).toFixed(3),
        frontWallDistM: rz,
        leftWallDistM: rx,
        rightWallDistM: rx,
        backWallDistM: rz,
        minWallDistM: Math.min(rx, rz),
        safeStageDistM: +Math.min(1.65, rz * 0.72).toFixed(3),
        safeWalkRadiusM: +Math.min(0.85, Math.min(rx, rz) * 0.36).toFixed(3),
        isOutdoor: false,
      },
      lighting: {
        ...(rec.lighting || {
          ambientRgb: [1.0, 0.98, 0.95],
          keyRgb: [1.02, 0.99, 0.94],
          keyDir: [0.0, 0.42, -0.9075],
          meanLumaLin: 0.30,
          daylight: true,
        }),
        ...(Array.isArray(rec.lighting?.sh9 || rec.sh9) ? { sh9: rec.lighting?.sh9 || rec.sh9 } : {}),
      },
      sh9: rec.lighting?.sh9 || rec.sh9 || null,
      meshes: [],
      props: [],
      localSandboxOnly: true,
    };
  }

  async loadSavedRoomsAtBoot() {
    const localRecords = await this.store.listAll();
    const plugin = this.getNativeDisplayPlugin();
    if (plugin && typeof plugin.roomScanListLocal === 'function') {
      try {
        const nativeRes = await plugin.roomScanListLocal();
        const nativeList = Array.isArray(nativeRes?.rooms) ? nativeRes.rooms : [];
        for (const nr of nativeList) {
          if (nr && nr.id && LOCAL_SCAN_ID_RE.test(String(nr.id)) && !localRecords.some((r) => r.id === nr.id) && nr.erpDataUrl && nr.depthDataUrl) {
            await this.store.put(nr);
            localRecords.push(nr);
          }
        }
      } catch (_) {}
    }
    this._savedRoomsCache = localRecords;
    if (localRecords.length > 0) {
      const entries = localRecords.map((r) => this._buildManifestEntryFromRecord(r));
      registerLocalScannedRooms(entries);
      if (this.onCatalogChanged) this.onCatalogChanged(this._savedRoomsCache);
    }
    return this._savedRoomsCache;
  }

  async listRooms() {
    this._savedRoomsCache = await this.store.listAll();
    return this._savedRoomsCache.map((r) => ({
      id: r.id,
      label: r.label,
      floorY: r.floorY,
      ceilY: r.ceilY,
      coveredSectors: r.coveredSectors || ROOM_SCAN_SECTOR_COUNT,
      createdAtMs: r.createdAtMs,
      updatedAtMs: r.updatedAtMs,
      thumbDataUrl: r.thumbDataUrl || r.erpDataUrl,
      lighting: r.lighting,
      sh9: r.sh9,
      localSandboxOnly: true,
    }));
  }

  ingestPoseFrame(frame) {
    if (!frame || !frame.rgba || frame.width < 4 || frame.height < 4) return null;
    const sector = azimuthDegToSector(frame.yawDeg || 0);
    const entry = {
      rgba: frame.rgba,
      width: frame.width | 0,
      height: frame.height | 0,
      yawDeg: Number(frame.yawDeg) || 0,
      pitchDeg: Number(frame.pitchDeg) || 0,
      rollDeg: Number(frame.rollDeg) || 0,
      hfovDeg: clamp(Number(frame.hfovDeg) || 68, 35, 115),
      // camera position in metres (native ARKit world tracking); the stitcher uses it against handheld parallax
      posM: Array.isArray(frame.posM) && frame.posM.length >= 3 && frame.posM.slice(0, 3).every((v) => Number.isFinite(Number(v)))
        ? frame.posM.slice(0, 3).map(Number)
        : null,
      tsMs: Date.now(),
    };
    if (Number.isFinite(Number(frame.floorY)) && Number(frame.floorY) < -0.45) {
      this.detectedFloorYM = clamp(Number(frame.floorY), -2.20, -0.65);
    }
    // Keep sharpest/latest frame per sector + up to 24 total frames so 5-10s sweep uses <15 MB RAM
    this.sectorFrames[sector] = entry;
    this.capturedFrames.push(entry);
    if (this.capturedFrames.length > 24) {
      this.capturedFrames.shift();
    }
    return { sector, coveredSectors: this.getCoveredSectorCount() };
  }

  async startScan({ onProgress = null } = {}) {
    await this.stopScan();
    this.scanning = true;
    this.aeAwbLocked = false;
    this.lockMode = 'starting';
    this.capturedFrames = [];
    this.sectorFrames.fill(null);
    this.detectedFloorYM = null;
    this._scanStartedMs = Date.now();

    const plugin = this.getNativeDisplayPlugin();
    let usingNativeCapture = false;
    if (plugin && typeof plugin.roomScanControl === 'function') {
      try {
        const res = await plugin.roomScanControl({ action: 'start', lockAeAwb: true });
        if (res && res.ok) {
          usingNativeCapture = true;
          this.aeAwbLocked = Boolean(res.aeAwbLocked !== false);
          this.lockMode = this.aeAwbLocked ? 'native_ar_locked' : 'native_ar';
          if (Number.isFinite(Number(res.floorY)) && Number(res.floorY) < -0.45) {
            this.detectedFloorYM = clamp(Number(res.floorY), -2.20, -0.65);
          }
        }
      } catch (_) {}
    }

    if (!usingNativeCapture) {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        this.scanning = false;
        this.lockMode = 'idle';
        throw new Error('当前环境不支持摄像头采集（请在真机 App 或 HTTPS 页面中开启相机权限）');
      }
      await this._startLiveDeviceOrientationTracking();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
      });
      this._mediaStream = stream;
      const track = stream.getVideoTracks()[0] || null;
      this.lockMode = 'web_auto_fallback';

      // Settle auto-exposure for 240ms, then lock exposureMode & whiteBalanceMode so panorama has zero brightness banding!
      if (track && typeof track.getCapabilities === 'function' && typeof track.applyConstraints === 'function') {
        setTimeout(async () => {
          if (!this.scanning || !this._mediaStream) return;
          try {
            const caps = track.getCapabilities() || {};
            const adv = {};
            if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('manual')) {
              adv.exposureMode = 'manual';
            }
            if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('manual')) {
              adv.whiteBalanceMode = 'manual';
            }
            if (Object.keys(adv).length > 0) {
              await track.applyConstraints({ advanced: [adv] });
              this.aeAwbLocked = true;
              this.lockMode = 'web_track_locked';
            }
          } catch (_) {}
        }, 240);
      }

      const vid = document.createElement('video');
      vid.muted = true;
      vid.playsInline = true;
      vid.setAttribute('playsinline', '');
      vid.srcObject = stream;
      await vid.play().catch(() => {});
      this._videoEl = vid;
      const capC = document.createElement('canvas');
      // Mainstream device tiers capture 512x384 (twice the angular detail of the stitched room); low-power tiers
      // (deviceTier isMobilePerf) keep 256x192.
      const hiResScan = !this.isLowPowerDevice();
      capC.width = hiResScan ? 512 : 256;
      capC.height = hiResScan ? 384 : 192;
      this._capCanvas = capC;
      this._capCtx = capC.getContext('2d', { willReadFrequently: true });
    }

    this._scanTimer = setInterval(async () => {
      if (!this.scanning) return;
      try {
        if (usingNativeCapture && plugin && typeof plugin.roomScanControl === 'function') {
          const snap = await plugin.roomScanControl({ action: 'captureFrame' });
          if (snap && snap.ok && snap.jpegBase64) {
            const decoded = await this._decodeBase64ImageToRgba(`data:image/jpeg;base64,${snap.jpegBase64}`, 256, 192);
            if (decoded) {
              this.ingestPoseFrame({
                rgba: decoded.rgba,
                width: decoded.width,
                height: decoded.height,
                yawDeg: snap.yawDeg ?? this.getPoseSnapshot().yawDeg,
                pitchDeg: snap.pitchDeg ?? this.getPoseSnapshot().pitchDeg,
                rollDeg: snap.rollDeg ?? 0,
                hfovDeg: snap.hfovDeg ?? 66,
                posM: snap.position,
                floorY: snap.floorY,
              });
            }
          }
        } else if (this._videoEl && this._capCtx && this._videoEl.readyState >= 2) {
          const cw = this._capCanvas.width;
          const ch = this._capCanvas.height;
          this._capCtx.drawImage(this._videoEl, 0, 0, cw, ch);
          const imgData = this._capCtx.getImageData(0, 0, cw, ch);
          const rawPose = this.getPoseSnapshot() || {};
          const rawFrozen =
            Math.abs(Number(rawPose.yawDeg) || 0) < 1e-4 &&
            Math.abs(Number(rawPose.pitchDeg) || 0) < 1e-4 &&
            Math.abs(Number(rawPose.rollDeg) || 0) < 1e-4;
          const pose = (rawFrozen && this._liveDevicePose) ? this._liveDevicePose : rawPose;
          this.ingestPoseFrame({
            rgba: new Uint8ClampedArray(imgData.data),
            width: cw,
            height: ch,
            yawDeg: pose.yawDeg || 0,
            pitchDeg: pose.pitchDeg || 0,
            rollDeg: pose.rollDeg || 0,
            hfovDeg: 68,
          });
        }
        if (typeof onProgress === 'function') {
          onProgress(this.getScanState());
        }
      } catch (_) {}
    }, 320);

    return this.getScanState();
  }

  async _decodeBase64ImageToRgba(dataUrl, targetW = 256, targetH = 192) {
    if (typeof Image === 'undefined' || typeof document === 'undefined') return null;
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const w = (img.naturalWidth >= 16 ? img.naturalWidth : targetW) | 0;
        const h = (img.naturalHeight >= 16 ? img.naturalHeight : targetH) | 0;
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        if (!ctx) { resolve(null); return; }
        ctx.drawImage(img, 0, 0, w, h);
        const d = ctx.getImageData(0, 0, w, h);
        resolve({ rgba: new Uint8ClampedArray(d.data), width: w, height: h });
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  async stopScan() {
    this.scanning = false;
    this._stopLiveDeviceOrientationTracking();
    if (this._scanTimer) {
      clearInterval(this._scanTimer);
      this._scanTimer = null;
    }
    if (this._mediaStream) {
      for (const t of this._mediaStream.getTracks()) {
        try { t.stop(); } catch (_) {}
      }
      this._mediaStream = null;
    }
    if (this._videoEl) {
      try { this._videoEl.srcObject = null; } catch (_) {}
      this._videoEl = null;
    }
    const plugin = this.getNativeDisplayPlugin();
    if (plugin && typeof plugin.roomScanControl === 'function') {
      try { await plugin.roomScanControl({ action: 'stop' }); } catch (_) {}
    }
    this.lockMode = 'idle';
  }

  /**
   * Builds, persists (in local device sandbox ONLY), registers, and optionally activates
   * a static 6DoF room from captured pose-tagged frames.
   */
  async buildAndSaveRoomFromFrames(frames, {
    label = '我的真实房间',
    eyeHeightM = 1.80,
    erpWidth = null,
    erpHeight = null,
    activate = true,
    hfovTrusted = false,
    exposureLocked = false,
  } = {}) {
    const sourceFrames = Array.isArray(frames) && frames.length > 0
      ? frames
      : this.sectorFrames.filter(Boolean);
    if (sourceFrames.length === 0) {
      throw new Error('尚未采集到环扫帧，请缓慢水平转动手机采集至少 4 个方向');
    }

    const lowPower = Boolean(this.isLowPowerDevice());
    // ERP width follows the frames' angular detail (256-px frames -> 1536, 512-px frames -> 2048 on mainstream
    // tiers); low-power tiers keep 1024.
    const f0 = sourceFrames[0] || {};
    const framePxPerDeg = (Number(f0.width) || 256) / clamp(Number(f0.hfovDeg) || 68, 35, 115);
    const autoErpW = Math.round((360 * framePxPerDeg) / 256) * 256;
    const targetErpW = erpWidth || (lowPower ? 1024 : clamp(autoErpW, 1536, 2048));
    const targetErpH = erpHeight || Math.round(targetErpW * 0.5);

    // 0. Image-based rotation / field-of-view / exposure refinement of the sweep (roomScanAlign.js, Claude branch):
    //    removes the doubled edges from timer-sampled poses and the assumed 68-degree hfov on the web path, and the
    //    exposure bands when AE could not be locked. Keeps the sensor poses when the overlaps are too weak to trust.
    //    Native ARKit frames also carry the camera position: a handheld sweep turns the body, so the phone circles
    //    ~0.2-0.4 m around the user and near walls / furniture land degrees apart in neighbouring frames whatever the
    //    rotations. Then the stitch looks every direction up from each frame's own centre through a proxy sphere
    //    (radius from the overlaps) and keeps the ARKit rotations (aligning them on the images under that parallax
    //    only drifts them); synthetic bench +3.4 dB PSNR at 0.15-0.35 m swing (Claude branch round 19).
    let stitchFrames = sourceFrames;
    let scanAlign = null;
    let parallax = null;
    try {
      const isValidPos3 = (p) => Array.isArray(p) && p.length >= 3
        && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])) && Number.isFinite(Number(p[2]));
      const posFrames = sourceFrames.filter((f) => isValidPos3(f?.posM));
      if (hfovTrusted && posFrames.length >= 6) {
        const m = [0, 1, 2].map((a) => posFrames.reduce((acc, f) => acc + Number(f.posM[a]), 0) / posFrames.length);
        const centres = sourceFrames.map((f) => (isValidPos3(f?.posM) ? [0, 1, 2].map((a) => Number(f.posM[a]) - m[a]) : null));
        const est = estimateProxyRadius(sourceFrames, centres);
        if (est) {
          parallax = { centres, radiusM: est.radiusM };
          scanAlign = { used: true, mode: 'parallaxProxy', radiusM: est.radiusM, spreadM: est.spreadM, ms: est.ms };
          if (!exposureLocked) {
            const g = correctScanGainsWithProxy(sourceFrames, centres, est.radiusM);
            if (g.ok) stitchFrames = g.frames;
          }
        }
      }
      if (!parallax) {
        const refined = refineScanFramesForStitch(sourceFrames, { hfovTrusted: Boolean(hfovTrusted) });
        scanAlign = { used: refined.ok, reason: refined.report.reason || null, hfovDeg: refined.report.hfovOut, ms: refined.report.ms };
        if (refined.ok) stitchFrames = refined.frames;
      }
    } catch (_) {}

    // 1. Pose-assisted spherical ERP stitch + raised-cosine feather blend + zenith/nadir completion
    const stitched = stitchPoseFramesToErp(stitchFrames, {
      erpWidth: targetErpW,
      erpHeight: targetErpH,
      parallax,
    });

    // 2. Calibrate metric floorY (prefer ARKit/ARCore plane anchor when detected, else -eyeHeightM; default 1.80m adult height)
    const calibratedFloorY = Number.isFinite(this.detectedFloorYM) && this.detectedFloorYM < -0.45
      ? this.detectedFloorYM
      : -clamp(Number(eyeHeightM) || 1.80, 0.75, 2.20);
    const ceilY = clamp(2.85 + calibratedFloorY, 0.95, 2.35);

    // 2b. Native sweeps with camera positions: measure the room itself (one wall distance per azimuth column from
    //     stereo over the overlaps, closed by the floor / ceiling planes). Synthetic bench at a 0.35 m swing: median
    //     depth error 6-8% versus 15-29% for the assumed 2.35 x 2.55 m ellipse (Claude branch round 20).
    let roomBox = null;
    if (parallax) {
      try {
        roomBox = estimateScanRoomDepth(stitchFrames, parallax.centres, { floorY: calibratedFloorY, ceilY });
      } catch (_) { roomBox = null; }
    }
    const wallNear = (deg) => {  // median measured wall distance within +-10 degrees of an azimuth
      const n = roomBox.walls.length, c = Math.round(((deg / 360 + 0.5) * n) - 0.5), v = [];
      for (let k = -Math.round(n / 36); k <= Math.round(n / 36); k++) v.push(roomBox.walls[((c + k) % n + n) % n]);
      v.sort((a, b) => a - b);
      return v[v.length >> 1];
    };
    if (parallax && scanAlign) {
      scanAlign.roomBox = roomBox ? {
        confident: roomBox.confident,
        ms: roomBox.ms,
        frontM: +wallNear(0).toFixed(3),
        backM: +wallNear(180).toFixed(3),
        leftM: +wallNear(-90).toFixed(3),
        rightM: +wallNear(90).toFixed(3),
      } : null;
    }

    // 3. Lightweight metric 8-bit log-depth shell (`256x128`)
    const depthPack = buildMetricDepthFromErpAndFloor(stitched.rgba, stitched.width, stitched.height, {
      floorY: calibratedFloorY,
      ceilY,
      wallsM: roomBox ? roomBox.walls : null,
    });

    // 4. Extract Order-2 Spherical Harmonics (`sh9`) + room ambient/key light direction
    const lightPack = extractLightingAndSh9FromErpRgba(stitched.rgba, stitched.width, stitched.height);

    // 5. Encode ERP JPEG, Depth PNG, and compact 256x128 preview thumbnail
    const erpDataUrl = await encodeRgbaToDataUrl(stitched.rgba, stitched.width, stitched.height, 'image/jpeg', 0.86);
    const depthDataUrl = await encodeRgbaToDataUrl(depthPack.rgba, depthPack.width, depthPack.height, 'image/png');
    const thumbRgba = resizeRgbaNearestOrBilinear(stitched.rgba, stitched.width, stitched.height, 256, 128);
    const thumbDataUrl = await encodeRgbaToDataUrl(thumbRgba, 256, 128, 'image/jpeg', 0.78);

    const nowMs = Date.now();
    const randTag = Math.random().toString(36).slice(2, 6);
    const roomId = `${ROOM_SCAN_ID_PREFIX}${nowMs.toString(36)}_${randTag}`;
    const cleanLabel = String(label || '我的真实房间').trim().slice(0, 32) || '我的真实房间';

    let coveredSectors = 0;
    const sectorMask = new Uint8Array(ROOM_SCAN_SECTOR_COUNT);
    for (const f of sourceFrames) {
      const s = azimuthDegToSector(f.yawDeg || 0);
      if (!sectorMask[s]) {
        sectorMask[s] = 1;
        coveredSectors++;
      }
    }

    const record = {
      id: roomId,
      label: cleanLabel,
      floorY: depthPack.floorY,
      ceilY: depthPack.ceilY,
      dMinM: depthPack.dMinM,
      dMaxM: depthPack.dMaxM,
      // measured on native sweeps (front wall for the screen placement, mean of the side walls), else the defaults
      rx: roomBox ? +clamp((wallNear(-90) + wallNear(90)) / 2, 1.2, 6.0).toFixed(3) : 2.35,
      rz: roomBox ? +clamp(wallNear(0), 1.2, 6.0).toFixed(3) : 2.55,
      coveredSectors,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      erpDataUrl,
      depthDataUrl,
      thumbDataUrl,
      swatches: lightPack.swatches,
      lighting: {
        ambientRgb: lightPack.ambientRgb,
        keyRgb: lightPack.keyRgb,
        keyDir: lightPack.keyDir,
        meanLumaLin: lightPack.meanLumaLin,
        daylight: lightPack.daylight,
        sh9: lightPack.sh9,
      },
      sh9: lightPack.sh9,
      localSandboxOnly: true,
    };

    // Persist to local browser IndexedDB sandbox
    await this.store.put(record);

    // Persist to native iOS / Android app-private sandbox (if running inside Capacitor native shell)
    const plugin = this.getNativeDisplayPlugin();
    if (plugin && typeof plugin.roomScanSaveLocal === 'function') {
      try {
        await plugin.roomScanSaveLocal({
          id: record.id,
          label: record.label,
          floorY: record.floorY,
          ceilY: record.ceilY,
          dMinM: record.dMinM,
          dMaxM: record.dMaxM,
          rx: record.rx,
          rz: record.rz,
          erpDataUrl: record.erpDataUrl,
          depthDataUrl: record.depthDataUrl,
          thumbDataUrl: record.thumbDataUrl,
          swatches: record.swatches,
          lighting: record.lighting,
          sh9: record.sh9,
        });
      } catch (_) {}
    }

    const manifestEntry = this._buildManifestEntryFromRecord(record);
    registerLocalScannedRooms([manifestEntry]);
    this._savedRoomsCache = await this.store.listAll();
    if (this.onCatalogChanged) this.onCatalogChanged(this._savedRoomsCache);
    if (activate && this.onActivateRoom) {
      await this.onActivateRoom(record.id);
    }

    return {
      ok: true,
      id: record.id,
      label: record.label,
      floorY: record.floorY,
      ceilY: record.ceilY,
      rx: record.rx,
      rz: record.rz,
      coveredSectors,
      lighting: record.lighting,
      sh9: record.sh9,
      erpWidth: stitched.width,
      erpHeight: stitched.height,
      depthWidth: depthPack.width,
      depthHeight: depthPack.height,
      thumbDataUrl: record.thumbDataUrl,
      localSandboxOnly: true,
      scanAlign,
    };
  }

  async finishAndSaveScan(opts = {}) {
    const frames = this.sectorFrames.filter(Boolean);
    const list = frames.length >= ROOM_SCAN_MIN_SECTORS ? frames : [...this.capturedFrames];
    // Native ARKit frames carry hfov from the camera intrinsics; the web path assumes 68 deg (estimated from the loop).
    const hfovTrusted = String(this.lockMode || '').startsWith('native');
    const exposureLocked = Boolean(this.aeAwbLocked);
    await this.stopScan();
    return this.buildAndSaveRoomFromFrames(list, { hfovTrusted, exposureLocked, ...opts });
  }

  async renameRoom(roomId, newLabel) {
    const id = String(roomId || '').trim().toLowerCase();
    const cleanLabel = String(newLabel || '').trim().slice(0, 32);
    if (!LOCAL_SCAN_ID_RE.test(id) || !cleanLabel) return { ok: false, reason: 'invalid_input' };
    const all = await this.store.listAll();
    const found = all.find((r) => r.id === id);
    if (!found) return { ok: false, reason: 'not_found' };

    const updated = { ...found, label: cleanLabel, updatedAtMs: Date.now() };
    await this.store.put(updated);

    const plugin = this.getNativeDisplayPlugin();
    if (plugin && typeof plugin.roomScanRenameLocal === 'function') {
      try { await plugin.roomScanRenameLocal({ id, label: cleanLabel }); } catch (_) {}
    }

    registerLocalScannedRooms([this._buildManifestEntryFromRecord(updated)]);
    this._savedRoomsCache = await this.store.listAll();
    if (this.onCatalogChanged) this.onCatalogChanged(this._savedRoomsCache);
    return { ok: true, id, label: cleanLabel };
  }

  async deleteRoom(roomId) {
    const id = String(roomId || '').trim().toLowerCase();
    if (!LOCAL_SCAN_ID_RE.test(id)) return { ok: false, reason: 'invalid_id' };
    await this.store.delete(id);
    removeLocalScannedRoom(id);

    const plugin = this.getNativeDisplayPlugin();
    if (plugin && typeof plugin.roomScanDeleteLocal === 'function') {
      try { await plugin.roomScanDeleteLocal({ id }); } catch (_) {}
    }

    this._savedRoomsCache = await this.store.listAll();
    if (this.onCatalogChanged) this.onCatalogChanged(this._savedRoomsCache);
    return { ok: true, id };
  }
}
