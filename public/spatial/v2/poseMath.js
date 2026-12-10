/**
 * Pure Quaternion & Spatial Coordinate Math Helpers (`public/spatial/v2/poseMath.js`).
 * Zero heap allocations on hot paths; shared by `headpose.js` and Node unit tests.
 */

const DEG_TO_RAD = Math.PI / 180;
const SQRT_HALF = Math.SQRT1_2;
export const HARD_LIMIT_M = 0.10;
export const LINEAR_LIMIT_M = 0.063;
const SOFT_SPAN_M = HARD_LIMIT_M - LINEAR_LIMIT_M; // 0.037m

export function clamp(v, minV, maxV) {
  return v < minV ? minV : v > maxV ? maxV : v;
}

export function smoothstep01(t) {
  const u = clamp(t, 0, 1);
  return u * u * (3 - 2 * u);
}

/**
 * C1-continuous per-axis soft limit (SPATIAL_V2_PLAN §4.3.2):
 *   |v| <= 6.3cm : 1:1 exact
 *   |v| >  6.3cm : smooth tanh saturation asymptotically approaching 10.0cm
 */
export function softLimitAxisMeters(v) {
  const absV = Math.abs(v);
  if (absV <= LINEAR_LIMIT_M) return v;
  const sign = v < 0 ? -1 : 1;
  const cappedExcess = Math.min(absV - LINEAR_LIMIT_M, 0.25);
  return sign * (LINEAR_LIMIT_M + SOFT_SPAN_M * Math.tanh(cappedExcess / SOFT_SPAN_M));
}

export function quatIdentity(out) {
  out[0] = 0;
  out[1] = 0;
  out[2] = 0;
  out[3] = 1;
  return out;
}

export function quatCopy(out, q) {
  out[0] = q[0];
  out[1] = q[1];
  out[2] = q[2];
  out[3] = q[3];
  return out;
}

export function quatNormalize(out, q) {
  const lenSq = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
  if (lenSq <= 1e-24) return quatIdentity(out);
  const inv = 1 / Math.sqrt(lenSq);
  out[0] = q[0] * inv;
  out[1] = q[1] * inv;
  out[2] = q[2] * inv;
  out[3] = q[3] * inv;
  return out;
}

export function quatConjugate(out, q) {
  out[0] = -q[0];
  out[1] = -q[1];
  out[2] = -q[2];
  out[3] = q[3];
  return out;
}

export function quatMultiply(out, a, b) {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
  return out;
}

export function quatSlerp(out, a, b, t) {
  const alpha = clamp(t, 0, 1);
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];
  let cosHalf = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (cosHalf < 0) {
    cosHalf = -cosHalf;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  if (cosHalf >= 0.9995) {
    out[0] = a[0] + alpha * (bx - a[0]);
    out[1] = a[1] + alpha * (by - a[1]);
    out[2] = a[2] + alpha * (bz - a[2]);
    out[3] = a[3] + alpha * (bw - a[3]);
    return quatNormalize(out, out);
  }
  const halfTheta = Math.acos(clamp(cosHalf, -1, 1));
  const sinHalf = Math.sqrt(1 - cosHalf * cosHalf);
  const ra = Math.sin((1 - alpha) * halfTheta) / sinHalf;
  const rb = Math.sin(alpha * halfTheta) / sinHalf;
  out[0] = a[0] * ra + bx * rb;
  out[1] = a[1] * ra + by * rb;
  out[2] = a[2] * ra + bz * rb;
  out[3] = a[3] * ra + bw * rb;
  return quatNormalize(out, out);
}

export function quatRotateVec3(out, q, v) {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const vx = v[0], vy = v[1], vz = v[2];
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

export function quatIntegrateOmega(out, q, omegaRadSec, dtSec, scratchDelta) {
  if (dtSec <= 0) return quatCopy(out, q);
  const wx = omegaRadSec[0];
  const wy = omegaRadSec[1];
  const wz = omegaRadSec[2];
  const mag = Math.hypot(wx, wy, wz);
  const delta = scratchDelta || [0, 0, 0, 1];
  if (mag < 1e-8) {
    delta[0] = 0.5 * wx * dtSec;
    delta[1] = 0.5 * wy * dtSec;
    delta[2] = 0.5 * wz * dtSec;
    delta[3] = 1;
  } else {
    const halfAngle = 0.5 * mag * dtSec;
    const s = Math.sin(halfAngle) / mag;
    delta[0] = wx * s;
    delta[1] = wy * s;
    delta[2] = wz * s;
    delta[3] = Math.cos(halfAngle);
  }
  quatMultiply(out, q, delta);
  return quatNormalize(out, out);
}

/**
 * Remaps a 3D vector from Android/Web natural portrait frame (+X right, +Y top, +Z out-of-screen)
 * into Landscape Right-Handed Y-Up frame (+X right, +Y up, +Z out-of-screen / -Z forward).
 */
export function remapDeviceVectorToLandscape(out, vx, vy, vz, screenRotationDeg = 90) {
  const rot = ((Math.round(screenRotationDeg / 90) * 90) % 360 + 360) % 360;
  if (rot === 90) {
    out[0] = -vy;
    out[1] = vx;
    out[2] = vz;
  } else if (rot === 270) {
    out[0] = vy;
    out[1] = -vx;
    out[2] = vz;
  } else if (rot === 180) {
    out[0] = -vx;
    out[1] = -vy;
    out[2] = vz;
  } else {
    out[0] = vx;
    out[1] = vy;
    out[2] = vz;
  }
  return out;
}

/**
 * Converts OpenCV camera pose (+X right, +Y down, +Z forward) into
 * OpenGL / Three.js right-handed Y-up pose (+X right, +Y up, -Z forward).
 */
export function convertOpenCvPoseToRhYup(outPos, outQuat, pos, quat) {
  outPos[0] = pos[0];
  outPos[1] = -pos[1];
  outPos[2] = -pos[2];
  outQuat[0] = quat[0];
  outQuat[1] = -quat[1];
  outQuat[2] = -quat[2];
  outQuat[3] = quat[3];
  return quatNormalize(outQuat, outQuat);
}

const _qW3cMinusX90 = [-SQRT_HALF, 0, 0, SQRT_HALF];
const _qTmpA = [0, 0, 0, 1];
const _qTmpB = [0, 0, 0, 1];
const _qTmpC = [0, 0, 0, 1];

export function deviceOrientationToQuaternion(
  out,
  alphaDeg,
  betaDeg,
  gammaDeg,
  screenRotationDeg = 90
) {
  const ha = 0.5 * (Number(alphaDeg) || 0) * DEG_TO_RAD;
  const hb = 0.5 * (Number(betaDeg) || 0) * DEG_TO_RAD;
  const hg = 0.5 * (Number(gammaDeg) || 0) * DEG_TO_RAD;
  const hs = -0.5 * (Number(screenRotationDeg) || 0) * DEG_TO_RAD;

  _qTmpA[0] = 0;
  _qTmpA[1] = 0;
  _qTmpA[2] = Math.sin(ha);
  _qTmpA[3] = Math.cos(ha);
  quatMultiply(_qTmpB, _qW3cMinusX90, _qTmpA);

  _qTmpA[0] = Math.sin(hb);
  _qTmpA[1] = 0;
  _qTmpA[2] = 0;
  _qTmpA[3] = Math.cos(hb);
  quatMultiply(_qTmpC, _qTmpB, _qTmpA);

  _qTmpA[0] = 0;
  _qTmpA[1] = Math.sin(hg);
  _qTmpA[2] = 0;
  _qTmpA[3] = Math.cos(hg);
  quatMultiply(_qTmpB, _qTmpC, _qTmpA);

  _qTmpA[0] = 0;
  _qTmpA[1] = 0;
  _qTmpA[2] = Math.sin(hs);
  _qTmpA[3] = Math.cos(hs);
  quatMultiply(out, _qTmpB, _qTmpA);
  return quatNormalize(out, out);
}

export function extractHorizontalYawRad(q) {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const fx = -2 * (x * z + w * y);
  const fy = -2 * (y * z - w * x);
  const fz = -(1 - 2 * (x * x + y * y));
  const horizSq = fx * fx + fz * fz;
  // Near zenith/nadir (lying flat on back looking straight up/down), forward projects to ~0 horizontally;
  // fall back smoothly to local -Y (feet direction when supine) or +Y (when prone) to avoid singularity!
  if (horizSq < 0.04) {
    const ux = 2 * (x * y - w * z);
    const uz = 2 * (y * z + w * x);
    const sign = fy >= 0 ? -1 : 1;
    const rx = sign * ux;
    const rz = sign * uz;
    if (rx * rx + rz * rz < 1e-8) return 0;
    if (horizSq < 1e-4) return Math.atan2(-rx, -rz);
    const blend = smoothstep01((Math.sqrt(horizSq) - 0.01) / 0.19);
    const fLen = Math.sqrt(horizSq);
    const rLen = Math.hypot(rx, rz);
    const bx = (fx / fLen) * blend + (rx / rLen) * (1 - blend);
    const bz = (fz / fLen) * blend + (rz / rLen) * (1 - blend);
    if (bx * bx + bz * bz < 1e-8) return Math.atan2(-rx, -rz);
    return Math.atan2(-bx, -bz);
  }
  return Math.atan2(-fx, -fz);
}

/**
 * Converts a 3x3 right-handed orthonormal rotation matrix (column vectors `rx,ry,rz`, `ux,uy,uz`, `bx,by,bz`)
 * into a unit quaternion `[qx, qy, qz, qw]`.
 */
function mat3ColumnsToQuat(out, m00, m10, m20, m01, m11, m21, m02, m12, m22) {
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    out[3] = 0.25 * s;
    out[0] = (m21 - m12) / s;
    out[1] = (m02 - m20) / s;
    out[2] = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
    out[3] = (m21 - m12) / s;
    out[0] = 0.25 * s;
    out[1] = (m01 + m10) / s;
    out[2] = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
    out[3] = (m02 - m20) / s;
    out[0] = (m01 + m10) / s;
    out[1] = 0.25 * s;
    out[2] = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    out[3] = (m10 - m01) / s;
    out[0] = (m02 + m20) / s;
    out[1] = (m12 + m21) / s;
    out[2] = 0.25 * s;
  }
  return quatNormalize(out, out);
}

export const POSTURE_MODES = Object.freeze(['upright', 'supine', 'side_left', 'side_right', 'match']);

export function normalizePostureMode(mode, fallback = 'upright') {
  const s = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (POSTURE_MODES.includes(s)) return s;
  if (s === 'liedown' || s === 'lie_down' || s === 'flat') return 'supine';
  if (s === 'left' || s === 'sideleft') return 'side_left';
  if (s === 'right' || s === 'sideright') return 'side_right';
  if (s === 'auto' || s === 'current' || s === 'free') return 'match';
  return POSTURE_MODES.includes(fallback) ? fallback : 'upright';
}

function buildHorizontalForward(q, sideRightY = 0) {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const fx = -2 * (x * z + w * y);
  const fz = -(1 - 2 * (x * x + y * y));
  const hLen = Math.hypot(fx, fz);
  if (hLen >= 0.15) {
    return [fx / hLen, fz / hLen];
  }
  if (sideRightY !== 0) {
    // When side-lying and looking near straight up/down (hLen < 0.15), top-of-head U_head = q * [0, 1, 0]
    // stays horizontal, so body-facing horizontal forward is F_horiz = cross(U_head_horiz, [0, sideRightY, 0])!
    const ux = 2 * (x * y - w * z);
    const uz = 2 * (y * z + w * x);
    const uLen = Math.hypot(ux, uz);
    if (uLen >= 1e-4) {
      return [(-uz * sideRightY) / uLen, (ux * sideRightY) / uLen];
    }
  }
  const yaw = extractHorizontalYawRad(q);
  return [-Math.sin(yaw), -Math.cos(yaw)];
}

/**
 * Computes an origin-recenter inverse quaternion `out` for `q`:
 *   - `upright` (`lieDown = false`): removes horizontal yaw only (preserves gravity horizon & pitch).
 *   - `supine`  (躺平模式): aligns reclined/flat-on-back ceiling viewing to a level upright horizon with zero
 *               zenith gimbal lock; if triggered while still sitting upright (<25° pitch), pre-tilts the virtual
 *               world +85° overhead along current yaw so lying back lands squarely level.
 *   - `side_left`  (左侧卧): left ear down / right ear toward ceiling (+Y); aligns entire 3D scene, window,
 *               3DGS, and VR UI upright relative to left-side-lying eyes with rock-solid gravity-locked horizon.
 *   - `side_right` (右侧卧): right ear down / left ear toward ceiling (+Y); exact mirror of `side_left`.
 *   - `match`   (贴合当前体位): full 3-axis quaternion lock (`conj(q)`) so ANY arbitrary posture (reclined sofa,
 *               propped pillow, tilted side-lying) becomes an instant level forward horizon.
 *   - Legacy `{ lieDown: true }` without `postureMode`: aligns current forward vector to level forward at any pitch.
 */
export function computeRecenterQuat(out, q, { lieDown = false, postureMode = null } = {}) {
  const explicitMode = postureMode ? normalizePostureMode(postureMode, 'upright') : null;
  const effectiveMode = explicitMode || (lieDown ? '_legacy_liedown' : 'upright');

  if (effectiveMode === 'upright') {
    const yaw = extractHorizontalYawRad(q);
    const half = -0.5 * yaw;
    out[0] = 0;
    out[1] = Math.sin(half);
    out[2] = 0;
    out[3] = Math.cos(half);
    return out;
  }

  if (effectiveMode === 'match') {
    const qNorm = _qTmpA;
    quatNormalize(qNorm, q);
    return quatConjugate(out, qNorm);
  }

  if (effectiveMode === 'side_left' || effectiveMode === 'side_right') {
    const ry = effectiveMode === 'side_left' ? 1 : -1;
    const [fhx, fhz] = buildHorizontalForward(q, ry);
    const bx = -fhx, by = 0, bz = -fhz;
    const rx = 0, rz = 0;
    // Right-handed basis: U = cross(B, R) = cross([-fhx, 0, -fhz], [0, ±1, 0]) = [±fhz, 0, ∓fhx]
    const ux = by * rz - bz * ry;
    const uy = bz * rx - bx * rz;
    const uz = bx * ry - by * rx;
    const qBasis = _qTmpA;
    mat3ColumnsToQuat(qBasis, rx, ry, rz, ux, uy, uz, bx, by, bz);
    return quatConjugate(out, qBasis);
  }

  const x = q[0], y = q[1], z = q[2], w = q[3];
  // Head forward in world = q * [0, 0, -1], so local +Z back axis = -forward
  const fx = -2 * (x * z + w * y);
  const fy = -2 * (y * z - w * x);
  const fz = -(1 - 2 * (x * x + y * y));
  const fLen = Math.hypot(fx, fy, fz);
  if (fLen < 1e-6) return quatIdentity(out);
  const fnx = fx / fLen, fny = fy / fLen, fnz = fz / fLen;

  // Explicit supine preset triggered while still upright/level (pitch < ~25°): pre-tilt virtual world +85° overhead!
  if (effectiveMode === 'supine' && fny < 0.42) {
    const yaw = extractHorizontalYawRad(q);
    const hy = 0.5 * yaw;
    const hp = 0.5 * (85 * DEG_TO_RAD);
    const cy = Math.cos(hy), sy = Math.sin(hy);
    const cp = Math.cos(hp), sp = Math.sin(hp);
    // q_posture = Ry(yaw) * Rx(+85°)
    const qBasis = _qTmpA;
    qBasis[0] = cy * sp;
    qBasis[1] = sy * cp;
    qBasis[2] = -sy * sp;
    qBasis[3] = cy * cp;
    quatNormalize(qBasis, qBasis);
    return quatConjugate(out, qBasis);
  }

  // Head's physical right vector in world = q * [1, 0, 0]
  const hrx = 1 - 2 * (y * y + z * z);
  const hry = 2 * (x * y + w * z);
  const hrz = 2 * (x * z - w * y);

  // World-level right vector = cross(forward, [0, 1, 0]) = [-fnz, 0, fnx]
  const wrLen = Math.hypot(fnz, fnx);
  // Head-projected right orthogonal to forward (singularity-free at ±90 deg zenith!)
  const dotHR = hrx * fnx + hry * fny + hrz * fnz;
  let prx = hrx - dotHR * fnx;
  let pry = hry - dotHR * fny;
  let prz = hrz - dotHR * fnz;
  const prLen = Math.hypot(prx, pry, prz);
  if (prLen > 1e-6) {
    prx /= prLen; pry /= prLen; prz /= prLen;
  } else {
    prx = 1; pry = 0; prz = 0;
  }

  // Smoothly keep world-level horizon while upright/reclined, blending cleanly to head's own shoulder-right near zenith.
  const absFy = Math.abs(fny);
  const blendLo = effectiveMode === 'supine' ? 0.58 : 0.85;
  const blendSpan = effectiveMode === 'supine' ? 0.24 : 0.13;
  let rx = prx, ry = pry, rz = prz;
  if (wrLen > 1e-4 && absFy < 0.985) {
    const wrx = -fnz / wrLen;
    const wrz = fnx / wrLen;
    // Align world-right sign with head-right if user is inverted (> 90 deg roll)
    const signAlign = (wrx * prx + wrz * prz) < 0 ? -1 : 1;
    const worldWeight = 1.0 - smoothstep01((absFy - blendLo) / blendSpan);
    rx = signAlign * wrx * worldWeight + prx * (1 - worldWeight);
    ry = pry * (1 - worldWeight);
    rz = signAlign * wrz * worldWeight + prz * (1 - worldWeight);
    const rLen = Math.hypot(rx, ry, rz);
    if (rLen > 1e-6) {
      rx /= rLen; ry /= rLen; rz /= rLen;
    }
  }

  // Right-handed basis: X = right, Z = -forward, Y = cross(Z, X) = cross(-forward, right) = cross(right, forward)
  const bx = -fnx, by = -fny, bz = -fnz;
  const ux = by * rz - bz * ry;
  const uy = bz * rx - bx * rz;
  const uz = bx * ry - by * rx;

  const qBasis = _qTmpA;
  mat3ColumnsToQuat(qBasis, rx, ry, rz, ux, uy, uz, bx, by, bz);
  return quatConjugate(out, qBasis);
}
