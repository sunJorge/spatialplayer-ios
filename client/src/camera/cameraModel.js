/**
 * Pure 4DGS 6DoF Stereo & Off-Axis Window Camera Model (`client/src/camera/cameraModel.js`).
 * Zero DOM dependencies — shared directly by browser player and Node.js unit tests.
 */

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export const PRESENTATION = Object.freeze({
  defaultIpdMm: 63,
  minIpdMm: 55,
  maxIpdMm: 72,
  defaultFovDeg: 90,
  minFovDeg: 70,
  maxFovDeg: 110,
});

export const DEFAULT_WINDOW_CONFIG = Object.freeze({
  boxFillRatio: 0.85,
  boxSubjectDepthRatio: 0.15,
  defaultPhoneWidthMm: 139.8,
  defaultPhoneHeightMm: 64.6,
  defaultDesktopDiagIn: 24.0,
  defaultDesktopAspect: 16 / 9,
});

export function parseAspectRatioString(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0.2 && raw < 6.0) return raw;
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s || s === "auto") return null;
  if (s.includes(":")) {
    const [a, b] = s.split(":").map(Number);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) return a / b;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0.2 && n < 6.0 ? n : null;
}

/**
 * Computes physical screen width & height in millimeters from diagonal (inches) and aspect ratio.
 * Always returns landscape-ordered `{ widthMm >= heightMm }`.
 */
export function computePhysicalScreenFromDiagonal(diagInches, aspectRatio = 16 / 9) {
  const diag = Number(diagInches);
  const asp = parseAspectRatioString(aspectRatio) || (16 / 9);
  if (!Number.isFinite(diag) || diag < 3 || diag > 300) return null;
  const diagMm = diag * 25.4;
  const hMm = diagMm / Math.sqrt(asp * asp + 1);
  const wMm = hMm * asp;
  return {
    widthMm: Math.max(wMm, hMm),
    heightMm: Math.min(wMm, hMm),
    diagInches: diag,
    aspect: Math.max(wMm, hMm) / Math.min(wMm, hMm),
  };
}

/**
 * Pure single-eye Kooima Generalized Perspective off-axis camera builder.
 *
 * The virtual camera always looks strictly perpendicular to the screen plane (`basis`),
 * with asymmetric frustum edges derived directly from the 4 window borders relative to the eye.
 * Guarantees 0.000 px shift and 0.000 px stereo disparity on the glass window plane (`P_win`).
 */
export function computeKooimaEyeCamera({
  eyeScreenPhysM = [0, 0, 0.45],
  windowCenterScene = [0, 0, -0.5],
  basis = null,
  halfWinWScene = 0.5,
  halfWinHScene = 0.28,
  scenePerPhysM = 1.0,
  near = 0.01,
  far = 2000.0,
  offAxisStrength = 1.0,
  windowAlign = 1.0,
  fallbackHalfW = null,
  fallbackHalfH = null,
} = {}) {
  const b = basis || { right: [1, 0, 0], up: [0, 1, 0], back: [0, 0, 1] };
  const s = Math.max(1e-4, Number(scenePerPhysM) || 1.0);
  const exPhys = Number(eyeScreenPhysM?.[0]) || 0;
  const eyPhys = Number(eyeScreenPhysM?.[1]) || 0;
  const ezPhys = Math.max(0.08, Number(eyeScreenPhysM?.[2]) || 0.45);

  const exScene = exPhys * s;
  const eyScene = eyPhys * s;
  const eyeToWinScene = Math.max(0.05, ezPhys * s);

  const eye = [
    windowCenterScene[0] + exScene * b.right[0] + eyScene * b.up[0] + eyeToWinScene * b.back[0],
    windowCenterScene[1] + exScene * b.right[1] + eyScene * b.up[1] + eyeToWinScene * b.back[1],
    windowCenterScene[2] + exScene * b.right[2] + eyScene * b.up[2] + eyeToWinScene * b.back[2],
  ];
  const view = buildViewMatrixFromBasis(b.right, b.up, b.back, eye);

  const effNear = clamp(Number(near) || 0.01, 0.005, Math.max(0.01, eyeToWinScene * 0.94));
  const effFar = Math.max(effNear + 1.0, Number(far) || 2000.0);
  const align = clamp(Number(windowAlign ?? 1.0), 0, 1);
  const shear = clamp(Number(offAxisStrength ?? 1.0), 0, 1.5) * align;

  const dynHalfW = (effNear / eyeToWinScene) * Math.max(1e-4, halfWinWScene);
  const dynHalfH = (effNear / eyeToWinScene) * Math.max(1e-4, halfWinHScene);
  const effHalfW =
    Number.isFinite(Number(fallbackHalfW)) && align < 0.9999
      ? Number(fallbackHalfW) + (dynHalfW - Number(fallbackHalfW)) * align
      : dynHalfW;
  const effHalfH =
    Number.isFinite(Number(fallbackHalfH)) && align < 0.9999
      ? Number(fallbackHalfH) + (dynHalfH - Number(fallbackHalfH)) * align
      : dynHalfH;

  const shiftFracX = -(exScene / Math.max(1e-5, halfWinWScene)) * shear;
  const shiftFracY = -(eyScene / Math.max(1e-5, halfWinHScene)) * shear;

  const left = (-1 + shiftFracX) * effHalfW;
  const right = (1 + shiftFracX) * effHalfW;
  const bottom = (-1 + shiftFracY) * effHalfH;
  const top = (1 + shiftFracY) * effHalfH;
  const projection = buildOffAxisProjection(left, right, bottom, top, effNear, effFar);
  const fov = 2 * Math.atan(Math.max(1e-5, halfWinHScene) / eyeToWinScene);

  return {
    eye,
    view,
    projection,
    near: effNear,
    far: effFar,
    fov,
    shiftFrac: [shiftFracX, shiftFracY],
    frustum: { left, right, bottom, top },
  };
}

/**
 * Computes left-eye NDC horizontal optical center shift so left and right VR eye centers
 * physically align to `ipdMm` (e.g. 63mm) on a screen of landscape physical width `screenWidthMm`.
 * Positive shift moves left/right eye centers inward toward the midline (wide phones > 126mm);
 * negative shift moves them outward (narrow phones < 126mm, e.g. OnePlus 5 at 122mm -> -0.0328).
 */
export function computePhysicalNdcLensShiftLeft(ipdMm = PRESENTATION.defaultIpdMm, screenWidthMm = 0) {
  const sw = Number(screenWidthMm);
  const ipd = Number(ipdMm);
  if (!Number.isFinite(sw) || sw < 60 || sw > 400 || !Number.isFinite(ipd) || ipd <= 0) {
    return 0;
  }
  const halfScreenMm = sw * 0.5;
  return clamp((halfScreenMm - ipd) / Math.max(1e-3, halfScreenMm), -0.35, 0.35);
}

/**
 * Computes FOV overscan multiplier compensating positive Cardboard/VR-box barrel distortion
 * `(k1, k2)` so distorted stereo views fill >94% of each half-screen with minimal corner black bars.
 */
export function computeBarrelOverscan(k1 = 0, k2 = 0) {
  const c1 = Math.max(0, Number(k1) || 0);
  const c2 = Math.max(0, Number(k2) || 0);
  if (c1 <= 1e-5 && c2 <= 1e-5) return 1.0;
  return clamp(1.0 + c1 * 1.15 + c2 * 1.35, 1.0, 1.45);
}

export const DEFAULT_VIEW = Object.freeze({
  eye: [0.0, 1.5696, 3.1026],
  target: [0.0, 0.0, 0.0],
  up: "y",
  fov: 78.15,
});

export const DEFAULT_LIMITS = Object.freeze({
  yawMinDeg: -55,
  yawMaxDeg: 55,
  pitchMinDeg: -15,
  pitchMaxDeg: 20,
  distMinFactor: 0.6,
  distMaxFactor: 1.6,
  softKneeRatio: 0.78,
  maxLookDevYawDeg: 45,
  maxLookDevPitchDeg: 25,
});

export const CONSERVATIVE_LIMITS = Object.freeze({
  yawMinDeg: -35,
  yawMaxDeg: 35,
  pitchMinDeg: -15,
  pitchMaxDeg: 20,
  distMinFactor: 0.72,
  distMaxFactor: 1.4,
  softKneeRatio: 0.72,
  maxLookDevYawDeg: 35,
  maxLookDevPitchDeg: 20,
  maxUncoveredRatio: 0.03,
});

export const DEFAULT_STANDING_SPACE = Object.freeze({
  radiusM: 0.50,
  rearDepthM: 0.45,
  heightHalfM: 0.35,
  softKneeRatio: 1.0,
  overSpanM: 0.14,
  rearSoftDepthM: 0.45,
});

const MAX_LOOK_PITCH_RAD = 85 * DEG2RAD;

export const DEFAULT_COVERAGE_META = Object.freeze({
  threshold: 0.72,
  transition: 0.36,
  maxUncoveredRatio: 0.03,
  vignetteStrength: 0.55,
  backdropCenter: Object.freeze([0.115, 0.122, 0.145]),
  backdropEdge: Object.freeze([0.062, 0.066, 0.082]),
});

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function smoothstep01(t) {
  const u = clamp(t, 0, 1);
  return u * u * (3 - 2 * u);
}

function wrapPi(rad) {
  let a = rad;
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function normalize3(v) {
  const n = Math.hypot(v[0], v[1], v[2]);
  if (n < 1e-12) return [0, 0, 1];
  return [v[0] / n, v[1] / n, v[2] / n];
}

function quatNormalizeLocal(q) {
  const x = Number(q?.[0]) || 0;
  const y = Number(q?.[1]) || 0;
  const z = Number(q?.[2]) || 0;
  const w = q?.[3] !== undefined && Number.isFinite(Number(q[3])) ? Number(q[3]) : 1;
  const len = Math.hypot(x, y, z, w);
  if (len < 1e-12) return [0, 0, 0, 1];
  return [x / len, y / len, z / len, w / len];
}

function quatRotateVec3Local(q, v) {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const vx = v[0], vy = v[1], vz = v[2];
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

function quatSlerpLocal(a, b, t) {
  const alpha = clamp(t, 0, 1);
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];
  let cosHalf = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (cosHalf < 0) {
    cosHalf = -cosHalf;
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  if (cosHalf >= 0.9995) {
    return quatNormalizeLocal([
      a[0] + alpha * (bx - a[0]),
      a[1] + alpha * (by - a[1]),
      a[2] + alpha * (bz - a[2]),
      a[3] + alpha * (bw - a[3]),
    ]);
  }
  const halfTheta = Math.acos(clamp(cosHalf, -1, 1));
  const sinHalf = Math.sqrt(Math.max(1e-12, 1 - cosHalf * cosHalf));
  const ra = Math.sin((1 - alpha) * halfTheta) / sinHalf;
  const rb = Math.sin(alpha * halfTheta) / sinHalf;
  return quatNormalizeLocal([
    a[0] * ra + bx * rb,
    a[1] * ra + by * rb,
    a[2] * ra + bz * rb,
    a[3] * ra + bw * rb,
  ]);
}

function quatFromEulerYXZ(yaw, pitch, roll) {
  const hy = yaw * 0.5, hp = pitch * 0.5, hr = roll * 0.5;
  const cy = Math.cos(hy), sy = Math.sin(hy);
  const cp = Math.cos(hp), sp = Math.sin(hp);
  const cr = Math.cos(hr), sr = Math.sin(hr);
  // q = qY * qX * qZ
  return quatNormalizeLocal([
    cy * sp * cr + sy * cp * sr,
    sy * cp * cr - cy * sp * sr,
    cy * cp * sr - sy * sp * cr,
    cy * cp * cr + sy * sp * sr,
  ]);
}

function quatMultiplyLocal(a, b) {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  return quatNormalizeLocal([
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ]);
}

function normalizeStandingSpace(space) {
  const s = space && typeof space === "object" ? space : DEFAULT_STANDING_SPACE;
  const radiusM = clamp(
    Number.isFinite(Number(s.radiusM)) ? Number(s.radiusM) : DEFAULT_STANDING_SPACE.radiusM,
    0.15,
    1.50,
  );
  const rawRear =
    s.rearDepthM !== undefined && Number.isFinite(Number(s.rearDepthM))
      ? Number(s.rearDepthM)
      : s.rearSoftDepthM !== undefined && Number.isFinite(Number(s.rearSoftDepthM))
        ? Number(s.rearSoftDepthM)
        : DEFAULT_STANDING_SPACE.rearDepthM;
  const rearDepthM = clamp(rawRear, 0.0, 1.50);
  const heightHalfM = clamp(
    Number.isFinite(Number(s.heightHalfM)) ? Number(s.heightHalfM) : DEFAULT_STANDING_SPACE.heightHalfM,
    0.10,
    0.80,
  );
  const softKneeRatio = clamp(
    Number.isFinite(Number(s.softKneeRatio)) ? Number(s.softKneeRatio) : DEFAULT_STANDING_SPACE.softKneeRatio,
    0.10,
    1.0,
  );
  const overSpanM = clamp(
    Number.isFinite(Number(s.overSpanM)) ? Number(s.overSpanM) : DEFAULT_STANDING_SPACE.overSpanM,
    0.02,
    0.50,
  );
  return { radiusM, rearDepthM, heightHalfM, softKneeRatio, overSpanM, rearSoftDepthM: rearDepthM };
}

function clampOutsideAxis(v, lo, hi, overSpan) {
  if (v >= lo && v <= hi) {
    return { value: v, boundary: v, stress: 0, clamped: false, out: false };
  }
  const tail = Math.max(0.02, overSpan);
  if (v > hi) {
    const excess = v - hi;
    const t = Math.min(Math.tanh(excess / tail), 1 - 1e-6);
    return { value: hi + tail * t, boundary: hi, stress: clamp(t, 0, 1), clamped: true, out: true };
  }
  const excess = lo - v;
  const t = Math.min(Math.tanh(excess / tail), 1 - 1e-6);
  return { value: lo - tail * t, boundary: lo, stress: clamp(t, 0, 1), clamped: true, out: true };
}

/**
 * 1:1 Metric Standing Space position-only soft boundary (zero DOM dependencies).
 *
 * Local head displacement from original camera `base.eye` in meters:
 *   `posM = [dx, dy, dfwd]` where `+dx = right`, `+dy = up`, `+dfwd = forward (-back)` toward the scene.
 *
 * Default standing zone (`radiusM = 0.50 m`, `rearDepthM = 0.45 m`, `heightHalfM = 0.35 m`, `softKneeRatio = 1.0`):
 * - Strictly 1:1 linear with ZERO compression everywhere INSIDE the allowed volume:
 *     - Forward half (`dfwd >= 0`): semicircle `hypot(dx, dfwd) <= radiusM` (allows >= 0.40 m forward approach).
 *     - Rear half (`dfwd < 0`): `-rearDepthM <= dfwd < 0` and `|dx| <= radiusM` (allows >= 0.40 m backward retreat).
 *     - Vertical: `|dy| <= heightHalfM`.
 * - Smooth C1 `tanh` elastic resistance applies ONLY OUTSIDE the boundary (`outOfBounds === true`),
 *   with `boundaryPosM` projected onto the nearest point on the standing boundary (never snapping to origin).
 */
export function clampStandingPosition(posM = [0, 0, 0], space = DEFAULT_STANDING_SPACE) {
  const sp = normalizeStandingSpace(space);
  const R = sp.radiusM;
  const rearD = sp.rearDepthM;
  const H = sp.heightHalfM;
  const knee = sp.softKneeRatio;
  const over = sp.overSpanM;
  const strictLinearInside = knee >= 0.999;

  let dx = 0;
  let dy = 0;
  let dfwd = 0;
  if (Array.isArray(posM)) {
    dx = Number(posM[0]) || 0;
    dy = Number(posM[1]) || 0;
    dfwd = Number(posM[2]) || 0;
  } else if (posM && typeof posM === "object") {
    dx = Number(posM.x ?? posM.dx) || 0;
    dy = Number(posM.y ?? posM.dy) || 0;
    dfwd = Number(posM.fwd ?? posM.dfwd ?? posM.z) || 0;
  }

  // 1. Vertical clamp + exact hard boundary
  let cy, by, yStress, yClamped, yOut;
  if (strictLinearInside) {
    const yRes = clampOutsideAxis(dy, -H, H, over);
    cy = yRes.value;
    by = yRes.boundary;
    yStress = yRes.stress;
    yClamped = yRes.clamped;
    yOut = yRes.out;
  } else {
    const yRes = elasticClamp(dy, -H, H, knee, 0);
    cy = yRes.value;
    by = clamp(dy, -H, H);
    yStress = yRes.stress;
    yClamped = yRes.clamped;
    yOut = Math.abs(dy) > H + 1e-9;
  }

  // 2. Horizontal standing zone (forward semicircle radius R + rear box [-rearD, 0) x [-R, +R])
  let cx = 0;
  let cfwd = 0;
  let bx = 0;
  let bfwd = 0;
  let horizStress = 0;
  let horizClamped = false;
  let horizOut = false;

  if (dfwd >= 0) {
    const r = Math.hypot(dx, dfwd);
    if (strictLinearInside) {
      if (r <= R + 1e-9) {
        cx = dx;
        cfwd = dfwd;
        bx = dx;
        bfwd = dfwd;
        horizStress = 0;
        horizClamped = false;
        horizOut = false;
      } else {
        const excess = r - R;
        const t = Math.min(Math.tanh(excess / over), 1 - 1e-6);
        const rOut = R + over * t;
        const s = rOut / r;
        cx = dx * s;
        cfwd = dfwd * s;
        const bs = R / r;
        bx = dx * bs;
        bfwd = dfwd * bs;
        horizStress = clamp(t, 0, 1);
        horizClamped = true;
        horizOut = true;
      }
    } else {
      const rRes = elasticClamp(r, 0, R, knee, 0);
      if (r > 1e-12) {
        const s = rRes.value / r;
        cx = dx * s;
        cfwd = dfwd * s;
      }
      horizStress = rRes.stress;
      horizClamped = rRes.clamped;
      if (r > R + 1e-9) {
        const bs = R / r;
        bx = dx * bs;
        bfwd = dfwd * bs;
        horizOut = true;
      } else {
        bx = dx;
        bfwd = dfwd;
      }
    }
  } else {
    if (strictLinearInside) {
      const xRes = clampOutsideAxis(dx, -R, R, over);
      const zRes = clampOutsideAxis(dfwd, -rearD, 0, over);
      cx = xRes.value;
      cfwd = zRes.value;
      bx = xRes.boundary;
      bfwd = zRes.boundary;
      horizStress = Math.max(xRes.stress, zRes.stress);
      horizClamped = xRes.clamped || zRes.clamped;
      horizOut = xRes.out || zRes.out;
    } else {
      const xRes = elasticClamp(dx, -R, R, knee, 0);
      const zRes =
        rearD > 1e-6
          ? elasticClamp(dfwd, -rearD, 0, knee, 0)
          : { value: 0, stress: 1, clamped: true };
      cx = xRes.value;
      cfwd = zRes.value;
      bx = clamp(dx, -R, R);
      bfwd = clamp(dfwd, -rearD, 0);
      horizStress = Math.max(xRes.stress, zRes.stress);
      horizClamped = xRes.clamped || zRes.clamped;
      horizOut = dfwd < -rearD - 1e-9 || Math.abs(dx) > R + 1e-9;
    }
  }

  return {
    posM: [cx, cy, cfwd],
    boundaryPosM: [bx, by, bfwd],
    stress: clamp(Math.max(horizStress, yStress), 0, 1),
    clamped: horizClamped || yClamped,
    outOfBounds: horizOut || yOut,
    standingSpace: sp,
  };
}

/**
 * C1 smooth elastic rubber-band compression using tanh.
 * - Strictly 1:1 linear inside [center - kneeNeg, center + kneePos].
 * - Smoothly compressed beyond the knee and asymptotically strictly inside (minVal, maxVal).
 */
export function elasticClamp(value, minVal, maxVal, kneeRatio = 0.78, center = undefined) {
  const v = Number(value) || 0;
  const lo = Number(minVal);
  const hi = Number(maxVal);
  if (!(hi > lo)) {
    return { value: lo, stress: 1, clamped: true };
  }
  const k = clamp(Number(kneeRatio) || 0.78, 0.05, 0.99);
  const c =
    center !== undefined && Number.isFinite(center)
      ? clamp(center, lo, hi)
      : lo <= 0 && hi >= 0
        ? 0
        : 0.5 * (lo + hi);

  if (v >= c) {
    const span = hi - c;
    if (span <= 1e-12) return { value: hi, stress: 1, clamped: v > hi };
    const knee = span * k;
    const tail = span - knee;
    const delta = v - c;
    if (delta <= knee) {
      return { value: v, stress: 0, clamped: false };
    }
    const excess = delta - knee;
    // Cap slightly below 1 so output is guaranteed strictly < maxVal even for huge inputs.
    const t = Math.min(Math.tanh(excess / tail), 1 - 1e-6);
    return {
      value: c + knee + tail * t,
      stress: clamp(t, 0, 1),
      clamped: true,
    };
  } else {
    const span = c - lo;
    if (span <= 1e-12) return { value: lo, stress: 1, clamped: v < lo };
    const knee = span * k;
    const tail = span - knee;
    const delta = c - v;
    if (delta <= knee) {
      return { value: v, stress: 0, clamped: false };
    }
    const excess = delta - knee;
    const t = Math.min(Math.tanh(excess / tail), 1 - 1e-6);
    return {
      value: c - (knee + tail * t),
      stress: clamp(t, 0, 1),
      clamped: true,
    };
  }
}

export function buildViewMatrixFromBasis(right, up, back, eye) {
  return new Float32Array([
    right[0], up[0], back[0], 0,
    right[1], up[1], back[1], 0,
    right[2], up[2], back[2], 0,
    -dot3(right, eye),
    -dot3(up, eye),
    -dot3(back, eye),
    1,
  ]);
}

export function lookAtMatrix(eye, target, upVec) {
  const back = normalize3([eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]]);
  let right = cross3(upVec, back);
  if (Math.hypot(right[0], right[1], right[2]) < 1e-6) {
    right = cross3([0, 0, 1], back);
  }
  right = normalize3(right);
  const vertical = cross3(back, right);
  return {
    right,
    up: vertical,
    back,
    view: buildViewMatrixFromBasis(right, vertical, back, eye),
  };
}

/**
 * Standard OpenGL column-major off-axis asymmetric frustum projection (glFrustum / Kooima).
 */
export function buildOffAxisProjection(left, right, bottom, top, near = 0.01, far = 2000.0) {
  const rl = Math.max(1e-7, right - left);
  const tb = Math.max(1e-7, top - bottom);
  const fn = Math.max(1e-7, far - near);
  const m = new Float32Array(16);
  m[0] = (2 * near) / rl;
  m[5] = (2 * near) / tb;
  m[8] = (right + left) / rl;
  m[9] = (top + bottom) / tb;
  m[10] = -(far + near) / fn;
  m[11] = -1;
  m[14] = -(2 * far * near) / fn;
  return m;
}

/**
 * Stereo lens-shifted perspective projection matching public/spatial/renderer.js.
 */
export function buildStereoProjection(tanHalfFovY, aspect, ndcLensShiftX = 0, near = 0.01, far = 2000.0) {
  const f = 1.0 / Math.max(1e-4, tanHalfFovY);
  const nf = 1.0 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / Math.max(1e-4, aspect);
  m[5] = f;
  m[8] = -ndcLensShiftX;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

export function normalizeBaseView(view) {
  const v = view && typeof view === "object" ? view : DEFAULT_VIEW;
  const eye = Array.isArray(v.eye) && v.eye.length === 3 ? v.eye.map(Number) : [...DEFAULT_VIEW.eye];
  const target =
    Array.isArray(v.target) && v.target.length === 3 ? v.target.map(Number) : [...DEFAULT_VIEW.target];
  const up = v.up === "z" ? "z" : "y";
  const fov = Number.isFinite(Number(v.fov)) ? clamp(Number(v.fov), 10, 120) : DEFAULT_VIEW.fov;
  const windowPlaneDistM =
    Number.isFinite(Number(v.windowPlaneDistM)) && Number(v.windowPlaneDistM) > 0.05
      ? Number(v.windowPlaneDistM)
      : null;
  const upVec = up === "z" ? [0, 0, 1] : [0, 1, 0];
  const offset0 = [eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]];
  const dist0 = Math.max(1e-4, Math.hypot(offset0[0], offset0[1], offset0[2]));
  const yaw0 = Math.atan2(offset0[0], up === "z" ? -offset0[1] : offset0[2]);
  const pitch0 = Math.asin(clamp(offset0[up === "z" ? 2 : 1] / dist0, -0.999999, 0.999999));
  const basis0 = lookAtMatrix(eye, target, upVec);
  return { eye, target, up, upVec, fov, dist0, yaw0, pitch0, basis0, windowPlaneDistM };
}

/**
 * Projects a 3D world-space point `[wx, wy, wz]` through `cam.view` and `cam.projection`
 * into OpenGL NDC (`[-1, 1]`) and screen pixel coordinates (`[0, widthPx] x [0, heightPx]`,
 * origin top-left). Pure math, zero DOM dependencies.
 */
export function projectWorldPointToScreenPx(worldPos, cam, widthPx = 1280, heightPx = 720) {
  const wx = Number(worldPos?.[0]) || 0;
  const wy = Number(worldPos?.[1]) || 0;
  const wz = Number(worldPos?.[2]) || 0;
  const v = cam?.view;
  const p = cam?.projection;
  if (!v || !p || v.length < 16 || p.length < 16) {
    return { ndcX: NaN, ndcY: NaN, ndcZ: NaN, pxX: NaN, pxY: NaN, visible: false };
  }
  const vx = v[0] * wx + v[4] * wy + v[8] * wz + v[12];
  const vy = v[1] * wx + v[5] * wy + v[9] * wz + v[13];
  const vz = v[2] * wx + v[6] * wy + v[10] * wz + v[14];
  const vw = v[3] * wx + v[7] * wy + v[11] * wz + v[15];

  const cx = p[0] * vx + p[4] * vy + p[8] * vz + p[12] * vw;
  const cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13] * vw;
  const cz = p[2] * vx + p[6] * vy + p[10] * vz + p[14] * vw;
  const cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15] * vw;

  if (!Number.isFinite(cw) || Math.abs(cw) < 1e-9) {
    return { ndcX: NaN, ndcY: NaN, ndcZ: NaN, pxX: NaN, pxY: NaN, visible: false };
  }
  const ndcX = cx / cw;
  const ndcY = cy / cw;
  const ndcZ = cz / cw;
  const pxX = (ndcX * 0.5 + 0.5) * widthPx;
  const pxY = (0.5 - ndcY * 0.5) * heightPx;
  const visible = cw > 0 && ndcZ >= -1 && ndcZ <= 1 && ndcX >= -1 && ndcX <= 1 && ndcY >= -1 && ndcY <= 1;
  return { ndcX, ndcY, ndcZ, pxX, pxY, visible, clipW: cw, viewZ: vz };
}

function parseAspectValue(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const ratioMatch = /^(\d+(?:\.\d+)?)\s*[:/x×]\s*(\d+(?:\.\d+)?)$/i.exec(trimmed);
    if (ratioMatch) {
      const w = Number(ratioMatch[1]);
      const h = Number(ratioMatch[2]);
      if (w > 0 && h > 0) return w / h;
    }
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

function parseTuple2(val) {
  if (Array.isArray(val) && val.length >= 2) {
    const lo = Number(val[0]);
    const hi = Number(val[1]);
    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      return lo <= hi ? [lo, hi] : [hi, lo];
    }
  }
  return null;
}

function parseStructuredLimits(raw, baseLimits = CONSERVATIVE_LIMITS) {
  const out = {
    yawMinDeg: baseLimits.yawMinDeg,
    yawMaxDeg: baseLimits.yawMaxDeg,
    pitchMinDeg: baseLimits.pitchMinDeg,
    pitchMaxDeg: baseLimits.pitchMaxDeg,
    distMinFactor: baseLimits.distMinFactor,
    distMaxFactor: baseLimits.distMaxFactor,
    softKneeRatio: baseLimits.softKneeRatio,
    maxLookDevYawDeg: baseLimits.maxLookDevYawDeg ?? DEFAULT_LIMITS.maxLookDevYawDeg,
    maxLookDevPitchDeg: baseLimits.maxLookDevPitchDeg ?? DEFAULT_LIMITS.maxLookDevPitchDeg,
    maxUncoveredRatio: baseLimits.maxUncoveredRatio ?? CONSERVATIVE_LIMITS.maxUncoveredRatio,
  };
  if (!raw || typeof raw !== "object") return out;

  const yawTuple =
    parseTuple2(raw.yaw_deg) ||
    parseTuple2(raw.yaw_range) ||
    parseTuple2(raw.yawRange) ||
    parseTuple2(raw.yawDeg);
  if (yawTuple) {
    out.yawMinDeg = yawTuple[0];
    out.yawMaxDeg = yawTuple[1];
  }
  const maxYaw = Number(raw.max_yaw_deg ?? raw.maxYawDeg);
  if (Number.isFinite(maxYaw) && maxYaw > 0) {
    out.yawMinDeg = -Math.abs(maxYaw);
    out.yawMaxDeg = Math.abs(maxYaw);
  }
  const yawMin = Number(raw.yawMinDeg ?? raw.yaw_min_deg);
  const yawMax = Number(raw.yawMaxDeg ?? raw.yaw_max_deg);
  if (Number.isFinite(yawMin)) out.yawMinDeg = yawMin;
  if (Number.isFinite(yawMax)) out.yawMaxDeg = yawMax;

  const pitchTuple =
    parseTuple2(raw.pitch_deg) ||
    parseTuple2(raw.pitch_range) ||
    parseTuple2(raw.pitchRange) ||
    parseTuple2(raw.pitchDeg);
  if (pitchTuple) {
    out.pitchMinDeg = pitchTuple[0];
    out.pitchMaxDeg = pitchTuple[1];
  }
  const maxPitch = Number(raw.max_pitch_deg ?? raw.maxPitchDeg);
  if (Number.isFinite(maxPitch) && maxPitch > 0) {
    out.pitchMinDeg = -Math.abs(maxPitch);
    out.pitchMaxDeg = Math.abs(maxPitch);
  }
  const pitchMin = Number(raw.pitchMinDeg ?? raw.pitch_min_deg);
  const pitchMax = Number(raw.pitchMaxDeg ?? raw.pitch_max_deg);
  if (Number.isFinite(pitchMin)) out.pitchMinDeg = pitchMin;
  if (Number.isFinite(pitchMax)) out.pitchMaxDeg = pitchMax;

  const distTuple =
    parseTuple2(raw.dist_factor) ||
    parseTuple2(raw.dist_range) ||
    parseTuple2(raw.distRange) ||
    parseTuple2(raw.distFactor);
  if (distTuple) {
    out.distMinFactor = Math.max(0.1, distTuple[0]);
    out.distMaxFactor = Math.max(out.distMinFactor + 0.05, distTuple[1]);
  }
  const distMin = Number(raw.distMinFactor ?? raw.dist_min_factor);
  const distMax = Number(raw.distMaxFactor ?? raw.dist_max_factor);
  if (Number.isFinite(distMin) && distMin > 0) out.distMinFactor = distMin;
  if (Number.isFinite(distMax) && distMax > 0) out.distMaxFactor = distMax;

  const knee = Number(raw.softKneeRatio ?? raw.soft_knee_ratio);
  if (Number.isFinite(knee)) out.softKneeRatio = clamp(knee, 0.1, 0.98);

  const lookYaw = Number(raw.maxLookDevYawDeg ?? raw.max_look_dev_yaw_deg);
  if (Number.isFinite(lookYaw) && lookYaw > 0) out.maxLookDevYawDeg = lookYaw;
  const lookPitch = Number(raw.maxLookDevPitchDeg ?? raw.max_look_dev_pitch_deg);
  if (Number.isFinite(lookPitch) && lookPitch > 0) out.maxLookDevPitchDeg = lookPitch;

  const maxUncov = Number(raw.maxUncoveredRatio ?? raw.max_uncovered_ratio);
  if (Number.isFinite(maxUncov) && maxUncov > 0) {
    out.maxUncoveredRatio = clamp(maxUncov, 0.005, 0.5);
  }

  return out;
}

function parseAngleRangeString(angleRange) {
  if (typeof angleRange !== "string" || !angleRange.trim()) return null;
  const text = angleRange.trim();
  const yawMatch = /(?:±|\+\/-)\s*(\d+(?:\.\d+)?)\s*°?\s*yaw/i.exec(text);
  const pitchMatch = /(?:±|\+\/-)\s*(\d+(?:\.\d+)?)\s*°?\s*(?:pitch|仰俯)/i.exec(text);
  const full360 = /360\s*°/.test(text);
  const genericSym = !yawMatch && !full360 ? /(?:±|\+\/-)\s*(\d+(?:\.\d+)?)\s*°/.exec(text) : null;

  if (!yawMatch && !pitchMatch && !full360 && !genericSym) return null;

  let yawDeg = null;
  if (yawMatch) yawDeg = Number(yawMatch[1]);
  else if (full360) yawDeg = 55;
  else if (genericSym) yawDeg = Number(genericSym[1]);

  const base = yawDeg !== null && yawDeg >= 45 ? DEFAULT_LIMITS : CONSERVATIVE_LIMITS;
  const out = {
    ...base,
    maxUncoveredRatio: CONSERVATIVE_LIMITS.maxUncoveredRatio,
  };
  if (Number.isFinite(yawDeg) && yawDeg > 0) {
    out.yawMinDeg = -Math.abs(yawDeg);
    out.yawMaxDeg = Math.abs(yawDeg);
  }
  if (pitchMatch) {
    const pDeg = Number(pitchMatch[1]);
    if (Number.isFinite(pDeg) && pDeg > 0) {
      out.pitchMinDeg = -Math.abs(pDeg);
      out.pitchMaxDeg = Math.abs(pDeg);
    }
  }
  return out;
}

function mergeCoverageMeta(...sources) {
  const out = {
    threshold: DEFAULT_COVERAGE_META.threshold,
    transition: DEFAULT_COVERAGE_META.transition,
    maxUncoveredRatio: DEFAULT_COVERAGE_META.maxUncoveredRatio,
    vignetteStrength: DEFAULT_COVERAGE_META.vignetteStrength,
    backdropCenter: [...DEFAULT_COVERAGE_META.backdropCenter],
    backdropEdge: [...DEFAULT_COVERAGE_META.backdropEdge],
  };
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    const thr = Number(src.threshold ?? src.fade_threshold ?? src.alpha_threshold ?? src.alphaThreshold);
    if (Number.isFinite(thr)) out.threshold = clamp(thr, 0.50, 0.95);
    const trans = Number(src.transition ?? src.fade_transition ?? src.transition_width ?? src.transitionWidth);
    if (Number.isFinite(trans)) out.transition = clamp(trans, 0.06, 0.50);
    const maxUncov = Number(src.maxUncoveredRatio ?? src.max_uncovered_ratio);
    if (Number.isFinite(maxUncov)) out.maxUncoveredRatio = clamp(maxUncov, 0.005, 0.5);
    const vig = Number(src.vignetteStrength ?? src.vignette_strength);
    if (Number.isFinite(vig)) out.vignetteStrength = clamp(vig, 0.0, 2.0);
    const bc = src.backdropCenter ?? src.backdrop_center;
    if (Array.isArray(bc) && bc.length >= 3 && bc.every((x) => Number.isFinite(Number(x)))) {
      out.backdropCenter = [clamp(Number(bc[0]), 0, 1), clamp(Number(bc[1]), 0, 1), clamp(Number(bc[2]), 0, 1)];
    }
    const be = src.backdropEdge ?? src.backdrop_edge;
    if (Array.isArray(be) && be.length >= 3 && be.every((x) => Number.isFinite(Number(x)))) {
      out.backdropEdge = [clamp(Number(be[0]), 0, 1), clamp(Number(be[1]), 0, 1), clamp(Number(be[2]), 0, 1)];
    }
  }
  return out;
}

/**
 * Parse V5 TSOG metadata + optional catalog scene/variant entries into a unified camera,
 * limits, metric scale, source framing, and coverage configuration.
 */
export function parseSceneCameraMeta(tsogMeta = null, catalogScene = null, catalogVariant = null) {
  const sourceCamera =
    tsogMeta?.source_camera || catalogVariant?.source_camera || catalogScene?.source_camera || null;

  const rawWidth = Number(
    sourceCamera?.width ?? tsogMeta?.width ?? catalogVariant?.width ?? catalogScene?.width,
  );
  const rawHeight = Number(
    sourceCamera?.height ?? tsogMeta?.height ?? catalogVariant?.height ?? catalogScene?.height,
  );
  const sourceWidth = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : null;
  const sourceHeight = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : null;

  let sourceAspect = null;
  if (sourceWidth && sourceHeight) {
    sourceAspect = sourceWidth / sourceHeight;
  } else {
    sourceAspect =
      parseAspectValue(sourceCamera?.aspect) ??
      parseAspectValue(tsogMeta?.aspect) ??
      parseAspectValue(catalogVariant?.aspect) ??
      parseAspectValue(catalogScene?.aspect) ??
      null;
  }

  let derivedFovDeg = null;
  const fy = Number(sourceCamera?.fy);
  const camH = Number(sourceCamera?.height ?? sourceHeight);
  if (Number.isFinite(fy) && fy > 0 && Number.isFinite(camH) && camH > 0) {
    derivedFovDeg = 2 * Math.atan(camH / (2 * fy)) * RAD2DEG;
  } else {
    const camFov = Number(sourceCamera?.fov_y_deg ?? sourceCamera?.fovDeg ?? sourceCamera?.fov);
    if (Number.isFinite(camFov) && camFov > 0) {
      derivedFovDeg = camFov;
    }
  }

  const rawView = tsogMeta?.view || catalogVariant?.view || catalogScene?.view || null;
  const fallbackView = catalogVariant?.view || catalogScene?.view || DEFAULT_VIEW;
  const baseEye =
    Array.isArray(rawView?.eye) && rawView.eye.length === 3
      ? rawView.eye.map(Number)
      : Array.isArray(fallbackView?.eye) && fallbackView.eye.length === 3
        ? fallbackView.eye.map(Number)
        : [...DEFAULT_VIEW.eye];
  const baseTarget =
    Array.isArray(rawView?.target) && rawView.target.length === 3
      ? rawView.target.map(Number)
      : Array.isArray(fallbackView?.target) && fallbackView.target.length === 3
        ? fallbackView.target.map(Number)
        : [...DEFAULT_VIEW.target];
  const baseUp = rawView?.up === "z" ? "z" : rawView?.up === "y" ? "y" : fallbackView?.up === "z" ? "z" : "y";

  let resolvedFov;
  if (rawView && Number.isFinite(Number(rawView.fov)) && Number(rawView.fov) > 0) {
    resolvedFov = clamp(Number(rawView.fov), 10, 120);
  } else if (Number.isFinite(derivedFovDeg) && derivedFovDeg > 0) {
    resolvedFov = clamp(derivedFovDeg, 10, 120);
  } else if (Number.isFinite(Number(fallbackView?.fov)) && Number(fallbackView.fov) > 0) {
    resolvedFov = clamp(Number(fallbackView.fov), 10, 120);
  } else {
    resolvedFov = DEFAULT_VIEW.fov;
  }

  const view = {
    eye: baseEye,
    target: baseTarget,
    up: baseUp,
    fov: resolvedFov,
  };

  const rawMetricScale =
    tsogMeta?.metric_scale ?? catalogVariant?.metric_scale ?? catalogScene?.metric_scale ?? 1.0;
  const metricScale =
    Number.isFinite(Number(rawMetricScale)) && Number(rawMetricScale) > 0
      ? clamp(Number(rawMetricScale), 0.05, 20.0)
      : 1.0;

  let limits;
  let limitsSource;
  if (tsogMeta?.view_range && typeof tsogMeta.view_range === "object") {
    limits = parseStructuredLimits(tsogMeta.view_range, CONSERVATIVE_LIMITS);
    limitsSource = "tsog_view_range";
  } else if (tsogMeta?.limits && typeof tsogMeta.limits === "object") {
    limits = parseStructuredLimits(tsogMeta.limits, CONSERVATIVE_LIMITS);
    limitsSource = "tsog_limits";
  } else if (catalogVariant?.view_range && typeof catalogVariant.view_range === "object") {
    limits = parseStructuredLimits(catalogVariant.view_range, CONSERVATIVE_LIMITS);
    limitsSource = "catalog_variant_view_range";
  } else if (catalogVariant?.limits && typeof catalogVariant.limits === "object") {
    limits = parseStructuredLimits(catalogVariant.limits, CONSERVATIVE_LIMITS);
    limitsSource = "catalog_variant_limits";
  } else if (catalogScene?.view_range && typeof catalogScene.view_range === "object") {
    limits = parseStructuredLimits(catalogScene.view_range, CONSERVATIVE_LIMITS);
    limitsSource = "catalog_scene_view_range";
  } else if (catalogScene?.limits && typeof catalogScene.limits === "object") {
    limits = parseStructuredLimits(catalogScene.limits, CONSERVATIVE_LIMITS);
    limitsSource = "catalog_scene_limits";
  } else {
    const parsedAngle =
      parseAngleRangeString(catalogVariant?.angle_range) ||
      parseAngleRangeString(catalogScene?.angle_range);
    if (parsedAngle) {
      limits = parsedAngle;
      limitsSource = "catalog_angle_range";
    } else {
      limits = { ...CONSERVATIVE_LIMITS };
      limitsSource = "conservative_default";
    }
  }

  const coverage = mergeCoverageMeta(
    catalogScene?.coverage,
    catalogVariant?.coverage,
    tsogMeta?.coverage,
  );
  const hasExplicitCovMax =
    tsogMeta?.coverage?.maxUncoveredRatio !== undefined ||
    tsogMeta?.coverage?.max_uncovered_ratio !== undefined ||
    catalogVariant?.coverage?.maxUncoveredRatio !== undefined ||
    catalogVariant?.coverage?.max_uncovered_ratio !== undefined ||
    catalogScene?.coverage?.maxUncoveredRatio !== undefined ||
    catalogScene?.coverage?.max_uncovered_ratio !== undefined;
  if (!hasExplicitCovMax && Number.isFinite(limits.maxUncoveredRatio)) {
    coverage.maxUncoveredRatio = limits.maxUncoveredRatio;
  } else {
    limits.maxUncoveredRatio = coverage.maxUncoveredRatio;
  }

  const layers = tsogMeta?.layers || catalogVariant?.layers || catalogScene?.layers || null;
  const personCount = Number.isFinite(Number(tsogMeta?.person_count))
    ? Number(tsogMeta.person_count)
    : null;
  const bgCount = Number.isFinite(Number(tsogMeta?.bg_count)) ? Number(tsogMeta.bg_count) : null;

  return {
    view,
    metricScale,
    limits,
    limitsSource,
    coverage,
    sourceCamera,
    sourceWidth,
    sourceHeight,
    sourceAspect,
    layers,
    personCount,
    bgCount,
  };
}

function mergeLimits(limits) {
  if (!limits || typeof limits !== "object") return DEFAULT_LIMITS;
  return {
    yawMinDeg: Number.isFinite(limits.yawMinDeg) ? limits.yawMinDeg : DEFAULT_LIMITS.yawMinDeg,
    yawMaxDeg: Number.isFinite(limits.yawMaxDeg) ? limits.yawMaxDeg : DEFAULT_LIMITS.yawMaxDeg,
    pitchMinDeg: Number.isFinite(limits.pitchMinDeg) ? limits.pitchMinDeg : DEFAULT_LIMITS.pitchMinDeg,
    pitchMaxDeg: Number.isFinite(limits.pitchMaxDeg) ? limits.pitchMaxDeg : DEFAULT_LIMITS.pitchMaxDeg,
    distMinFactor: Number.isFinite(limits.distMinFactor) ? limits.distMinFactor : DEFAULT_LIMITS.distMinFactor,
    distMaxFactor: Number.isFinite(limits.distMaxFactor) ? limits.distMaxFactor : DEFAULT_LIMITS.distMaxFactor,
    softKneeRatio: Number.isFinite(limits.softKneeRatio) ? limits.softKneeRatio : DEFAULT_LIMITS.softKneeRatio,
    maxLookDevYawDeg: Number.isFinite(limits.maxLookDevYawDeg)
      ? limits.maxLookDevYawDeg
      : DEFAULT_LIMITS.maxLookDevYawDeg,
    maxLookDevPitchDeg: Number.isFinite(limits.maxLookDevPitchDeg)
      ? limits.maxLookDevPitchDeg
      : DEFAULT_LIMITS.maxLookDevPitchDeg,
  };
}

function sphericalToEye(target, up, yaw, pitch, dist) {
  const clampedPitch = clamp(pitch, -1.52, 1.52);
  const horiz = Math.cos(clampedPitch) * dist;
  const off = [
    Math.sin(yaw) * horiz,
    Math.sin(clampedPitch) * dist,
    Math.cos(yaw) * horiz,
  ];
  if (up === "z") {
    const tmp = off[1];
    off[1] = -off[2];
    off[2] = tmp;
  }
  return [target[0] + off[0], target[1] + off[1], target[2] + off[2]];
}

function computeBoundedOrbitalEye(
  base,
  sceneDx,
  sceneDy,
  sceneDz,
  touchOffset,
  limits,
  coveragePullOffset = null,
) {
  const tYaw = Number(touchOffset?.yawRad) || 0;
  const tPitch = Number(touchOffset?.pitchRad) || 0;
  const tZoom = Number(touchOffset?.zoomDelta) || 0;
  const cYaw = Number(coveragePullOffset?.pullYawRad ?? coveragePullOffset?.yawRad) || 0;
  const cPitch = Number(coveragePullOffset?.pullPitchRad ?? coveragePullOffset?.pitchRad) || 0;
  const cZoom = Number(coveragePullOffset?.pullZoom ?? coveragePullOffset?.zoomDelta) || 0;

  const isZero =
    Math.abs(sceneDx) < 1e-12 &&
    Math.abs(sceneDy) < 1e-12 &&
    Math.abs(sceneDz) < 1e-12 &&
    Math.abs(tYaw) < 1e-12 &&
    Math.abs(tPitch) < 1e-12 &&
    Math.abs(tZoom) < 1e-12 &&
    Math.abs(cYaw) < 1e-12 &&
    Math.abs(cPitch) < 1e-12 &&
    Math.abs(cZoom) < 1e-12;

  if (isZero) {
    return {
      eye: [...base.eye],
      yawDeltaRad: 0,
      pitchDeltaRad: 0,
      distFactor: 1.0,
      stress: 0,
      clamped: false,
    };
  }

  const { right, up, back } = base.basis0;
  const rawEye = [
    base.eye[0] + sceneDx * right[0] + sceneDy * up[0] + sceneDz * back[0],
    base.eye[1] + sceneDx * right[1] + sceneDy * up[1] + sceneDz * back[1],
    base.eye[2] + sceneDx * right[2] + sceneDy * up[2] + sceneDz * back[2],
  ];
  const rawOff = [
    rawEye[0] - base.target[0],
    rawEye[1] - base.target[1],
    rawEye[2] - base.target[2],
  ];
  const rawDist = Math.max(1e-5, Math.hypot(rawOff[0], rawOff[1], rawOff[2]));
  const rawYaw = Math.atan2(rawOff[0], base.up === "z" ? -rawOff[1] : rawOff[2]);
  const rawPitch = Math.asin(clamp(rawOff[base.up === "z" ? 2 : 1] / rawDist, -0.999999, 0.999999));

  const dYawRaw = wrapPi(rawYaw - base.yaw0) + tYaw + cYaw;
  const dPitchRaw = rawPitch - base.pitch0 + tPitch + cPitch;
  const distFactorRaw = (rawDist / base.dist0) * Math.exp(tZoom + cZoom);

  const yawRes = elasticClamp(
    dYawRaw,
    limits.yawMinDeg * DEG2RAD,
    limits.yawMaxDeg * DEG2RAD,
    limits.softKneeRatio,
    0,
  );
  const pitchRes = elasticClamp(
    dPitchRaw,
    limits.pitchMinDeg * DEG2RAD,
    limits.pitchMaxDeg * DEG2RAD,
    limits.softKneeRatio,
    0,
  );
  const distRes = elasticClamp(
    distFactorRaw,
    limits.distMinFactor,
    limits.distMaxFactor,
    limits.softKneeRatio,
    1.0,
  );

  const eye = sphericalToEye(
    base.target,
    base.up,
    base.yaw0 + yawRes.value,
    base.pitch0 + pitchRes.value,
    base.dist0 * distRes.value,
  );

  return {
    eye,
    yawDeltaRad: yawRes.value,
    pitchDeltaRad: pitchRes.value,
    distFactor: distRes.value,
    stress: Math.max(yawRes.stress, pitchRes.stress, distRes.stress),
    clamped: yawRes.clamped || pitchRes.clamped || distRes.clamped,
  };
}

function clampHeadLookQuaternion(headQuat, limits) {
  const q = quatNormalizeLocal(headQuat);
  if (Math.abs(q[0]) < 1e-9 && Math.abs(q[1]) < 1e-9 && Math.abs(q[2]) < 1e-9) {
    return { q: [0, 0, 0, 1], stress: 0, clamped: false };
  }
  const f = quatRotateVec3Local(q, [0, 0, -1]);
  const r = quatRotateVec3Local(q, [1, 0, 0]);
  const u = quatRotateVec3Local(q, [0, 1, 0]);
  const rawYaw = Math.atan2(-f[0], -f[2]);
  const rawPitch = Math.asin(clamp(f[1], -1, 1));
  // Roll around view axis
  const rollAxisRight = normalize3([Math.cos(rawYaw), 0, -Math.sin(rawYaw)]);
  const rawRoll = Math.atan2(dot3(u, rollAxisRight), dot3(r, rollAxisRight));

  const yawRes = elasticClamp(
    rawYaw,
    -limits.maxLookDevYawDeg * DEG2RAD,
    limits.maxLookDevYawDeg * DEG2RAD,
    limits.softKneeRatio,
    0,
  );
  const pitchRes = elasticClamp(
    rawPitch,
    -limits.maxLookDevPitchDeg * DEG2RAD,
    limits.maxLookDevPitchDeg * DEG2RAD,
    limits.softKneeRatio,
    0,
  );
  const rollClamped = clamp(rawRoll, -35 * DEG2RAD, 35 * DEG2RAD);
  return {
    q: quatFromEulerYXZ(yawRes.value, pitchRes.value, rollClamped),
    stress: Math.max(yawRes.stress, pitchRes.stress),
    clamped: yawRes.clamped || pitchRes.clamped,
  };
}

function guardLookQuaternion(headQuat) {
  const q = quatNormalizeLocal(headQuat);
  if (Math.abs(q[0]) < 1e-9 && Math.abs(q[1]) < 1e-9 && Math.abs(q[2]) < 1e-9) {
    return { q: [0, 0, 0, 1], yawRad: 0, pitchRad: 0, rollRad: 0, pitchGuarded: false };
  }
  const f = quatRotateVec3Local(q, [0, 0, -1]);
  const r = quatRotateVec3Local(q, [1, 0, 0]);
  const u = quatRotateVec3Local(q, [0, 1, 0]);
  const rawYaw = Math.atan2(-f[0], -f[2]);
  const rawPitch = Math.asin(clamp(f[1], -1, 1));
  const rollAxisRight = normalize3([Math.cos(rawYaw), 0, -Math.sin(rawYaw)]);
  const rawRoll = Math.atan2(dot3(u, rollAxisRight), dot3(r, rollAxisRight));

  if (Math.abs(rawPitch) <= MAX_LOOK_PITCH_RAD) {
    return { q, yawRad: rawYaw, pitchRad: rawPitch, rollRad: rawRoll, pitchGuarded: false };
  }
  const guardedPitch = clamp(rawPitch, -MAX_LOOK_PITCH_RAD, MAX_LOOK_PITCH_RAD);
  return {
    q: quatFromEulerYXZ(rawYaw, guardedPitch, rawRoll),
    yawRad: rawYaw,
    pitchRad: guardedPitch,
    rollRad: rawRoll,
    pitchGuarded: true,
  };
}

function extractUserStandingOffset(touchOffset, baseDist0, scale) {
  if (!touchOffset || typeof touchOffset !== "object") {
    return { posM: [0, 0, 0], lookYawRad: 0, lookPitchRad: 0 };
  }
  const lookYawRad = Number(touchOffset.lookYawRad ?? touchOffset.yawRad) || 0;
  const lookPitchRad = clamp(
    Number(touchOffset.lookPitchRad ?? touchOffset.pitchRad) || 0,
    -MAX_LOOK_PITCH_RAD,
    MAX_LOOK_PITCH_RAD,
  );
  if (Array.isArray(touchOffset.posM) && touchOffset.posM.length >= 3) {
    return {
      posM: [
        Number(touchOffset.posM[0]) || 0,
        Number(touchOffset.posM[1]) || 0,
        Number(touchOffset.posM[2]) || 0,
      ],
      lookYawRad,
      lookPitchRad,
    };
  }
  const legacyZoom = Number(touchOffset.zoomDelta) || 0;
  const legacyFwdM = Math.abs(legacyZoom) > 1e-12
    ? (1 - Math.exp(legacyZoom)) * baseDist0 * scale
    : 0;
  return {
    posM: [0, 0, legacyFwdM],
    lookYawRad,
    lookPitchRad,
  };
}

function rotateBasisByLocalQuat(basis, qLocal) {
  if (Math.abs(qLocal[0]) < 1e-9 && Math.abs(qLocal[1]) < 1e-9 && Math.abs(qLocal[2]) < 1e-9) {
    return basis;
  }
  const rLoc = quatRotateVec3Local(qLocal, [1, 0, 0]);
  const uLoc = quatRotateVec3Local(qLocal, [0, 1, 0]);
  const bLoc = quatRotateVec3Local(qLocal, [0, 0, 1]);
  const combine = (v) => [
    basis.right[0] * v[0] + basis.up[0] * v[1] + basis.back[0] * v[2],
    basis.right[1] * v[0] + basis.up[1] * v[1] + basis.back[1] * v[2],
    basis.right[2] * v[0] + basis.up[2] * v[1] + basis.back[2] * v[2],
  ];
  return {
    right: normalize3(combine(rLoc)),
    up: normalize3(combine(uLoc)),
    back: normalize3(combine(bLoc)),
  };
}

/**
 * VR SBS Dual-Eye 6DoF Stereo Frame Model (G4D-C05 Semicircle Standing Space).
 *
 * - NO orbital target lock and NO angular yaw/pitch clamping.
 * - Head position is translated from `base.eye` inside the semicircle standing zone
 *   (position-only soft boundary via `clampStandingPosition`).
 * - Head orientation is `base.basis0` rotated by unclamped 3DoF `lookQuat = trackingLookQuat ∘ userLookQuat`
 *   (full ±180° yaw; only guards extreme pitch at ±85° to prevent gimbal inversion).
 * - At zero headPosM, identity headQuat, zero touchOffset, and no calib.fovDeg override,
 *   midCam outputs the exact original baseView eye, view matrix, and fov.
 */
export function computeStereoFrame({
  baseView = DEFAULT_VIEW,
  headPosM = [0, 0, 0],
  headQuat = [0, 0, 0, 1],
  touchOffset = null,
  coveragePullOffset = null,
  standingSpace = null,
  standingClampEnabled = true,
  calib = null,
  aspect = 1.0,
  metricScale = 1.0,
  limits = null,
  near = 0.01,
  far = 2000.0,
} = {}) {
  const base = normalizeBaseView(baseView);
  const space = normalizeStandingSpace(standingSpace || touchOffset?.standingSpace);
  const scale = Math.max(0.05, Number(metricScale) || 1.0);
  const eyeAspect = Math.max(0.1, Number(aspect) || 1.0);
  const clampOn = standingClampEnabled !== false;

  // Convert RH Y-up headPosM (+X right, +Y up, +Z back) to standing-space (+dx right, +dy up, +dfwd forward)
  const trackDxM = Number(headPosM?.[0]) || 0;
  const trackDyM = Number(headPosM?.[1]) || 0;
  const trackDfwdM = -(Number(headPosM?.[2]) || 0);

  const userOff = extractUserStandingOffset(touchOffset, base.dist0, scale);
  const rawPosM = [
    trackDxM + userOff.posM[0],
    trackDyM + userOff.posM[1],
    trackDfwdM + userOff.posM[2],
  ];
  const posRes = clampOn
    ? clampStandingPosition(rawPosM, space)
    : {
        posM: [...rawPosM],
        boundaryPosM: [...rawPosM],
        stress: 0,
        clamped: false,
        outOfBounds: false,
        standingSpace: space,
      };
  const [cx, cy, cfwd] = posRes.posM;

  const { right: r0, up: u0, back: b0 } = base.basis0;
  const fwd0 = [-b0[0], -b0[1], -b0[2]];
  const midEye = [
    base.eye[0] + (cx / scale) * r0[0] + (cy / scale) * u0[0] + (cfwd / scale) * fwd0[0],
    base.eye[1] + (cx / scale) * r0[1] + (cy / scale) * u0[1] + (cfwd / scale) * fwd0[1],
    base.eye[2] + (cx / scale) * r0[2] + (cy / scale) * u0[2] + (cfwd / scale) * fwd0[2],
  ];

  const trackingLookQuat = quatNormalizeLocal(headQuat);
  const userLookQuat =
    Math.abs(userOff.lookYawRad) > 1e-9 || Math.abs(userOff.lookPitchRad) > 1e-9
      ? quatFromEulerYXZ(userOff.lookYawRad, userOff.lookPitchRad, 0)
      : [0, 0, 0, 1];
  const combinedLookQuat = quatMultiplyLocal(trackingLookQuat, userLookQuat);
  const look = guardLookQuaternion(combinedLookQuat);
  const midBasis = rotateBasisByLocalQuat(base.basis0, look.q);
  const midView = buildViewMatrixFromBasis(midBasis.right, midBasis.up, midBasis.back, midEye);

  const ipdMm = clamp(
    Number(calib?.ipdMm ?? PRESENTATION.defaultIpdMm) || PRESENTATION.defaultIpdMm,
    PRESENTATION.minIpdMm,
    PRESENTATION.maxIpdMm,
  );
  const fovDeg =
    calib && Number.isFinite(Number(calib.fovDeg)) && Number(calib.fovDeg) > 0
      ? clamp(Number(calib.fovDeg), 20, 120)
      : base.fov;
  const fovRad = fovDeg * DEG2RAD;
  const tanHalfFovY = Math.tan(fovRad * 0.5);

  let ndcLensShiftLeft = 0;
  if (calib && Number.isFinite(calib.ndcLensShiftLeft)) {
    ndcLensShiftLeft = clamp(Number(calib.ndcLensShiftLeft), -0.45, 0.45);
  } else if (calib && calib.lensDistancePx > 0 && calib.viewportHalfW > 0) {
    const lensPx = calib.lensDistancePx * (Number(calib.dpr) || 1);
    ndcLensShiftLeft = clamp(1.0 - lensPx / Math.max(1, calib.viewportHalfW), -0.45, 0.45);
  } else if (calib && Number(calib.screenWidthMm) >= 60) {
    ndcLensShiftLeft = computePhysicalNdcLensShiftLeft(ipdMm, Number(calib.screenWidthMm));
  }

  const halfIpdScene = (ipdMm * 0.0005) / scale;
  const leftEye = [
    midEye[0] - halfIpdScene * midBasis.right[0],
    midEye[1] - halfIpdScene * midBasis.right[1],
    midEye[2] - halfIpdScene * midBasis.right[2],
  ];
  const rightEye = [
    midEye[0] + halfIpdScene * midBasis.right[0],
    midEye[1] + halfIpdScene * midBasis.right[1],
    midEye[2] + halfIpdScene * midBasis.right[2],
  ];

  const leftView = buildViewMatrixFromBasis(midBasis.right, midBasis.up, midBasis.back, leftEye);
  const rightView = buildViewMatrixFromBasis(midBasis.right, midBasis.up, midBasis.back, rightEye);
  const midProj = buildStereoProjection(tanHalfFovY, eyeAspect, 0, near, far);
  const leftProj = buildStereoProjection(tanHalfFovY, eyeAspect, ndcLensShiftLeft, near, far);
  const rightProj = buildStereoProjection(tanHalfFovY, eyeAspect, -ndcLensShiftLeft, near, far);

  const lookYawDeg = look.yawRad * RAD2DEG;
  const lookPitchDeg = look.pitchRad * RAD2DEG;
  const distFactor = Math.max(0.05, 1 - (cfwd / scale) / base.dist0);

  return {
    midCam: { eye: midEye, view: midView, projection: midProj, near, fov: fovRad },
    leftCam: { eye: leftEye, view: leftView, projection: leftProj, near, fov: fovRad },
    rightCam: { eye: rightEye, view: rightView, projection: rightProj, near, fov: fovRad },
    state: {
      mode: "stereo",
      headPosM: [cx, cy, cfwd],
      rawHeadPosM: rawPosM,
      lookYawDeg,
      lookPitchDeg,
      yawDeg: lookYawDeg,
      pitchDeg: lookPitchDeg,
      distFactor,
      stress: posRes.stress,
      coverageStress: 0,
      coveragePullActive: false,
      clamped: posRes.clamped,
      outOfBounds: posRes.outOfBounds,
      standingSpace: { radiusM: space.radiusM, rearDepthM: space.rearDepthM, heightHalfM: space.heightHalfM },
      standingClampEnabled: clampOn,
      ipdMm,
      fovDeg,
      ndcLensShiftLeft,
      metricScale: scale,
    },
  };
}

/**
 * Single-Eye / Stereo-Ready Full-Screen 3D Window Off-Axis Model
 * (True Physical Kooima Generalized Perspective — Fishtank VR Box Mode + Life-Size Mode).
 *
 * Shared identically by iOS (ARKit TrueDepth `ARFaceTrackingConfiguration`) and Android (MediaPipe):
 * 1. Screen is a physical glass window (`physW × physH` meters). Eye coordinates `(ex, ey, D)`
 *    are strictly relative to screen center in meters; phone rotation/motion NEVER participates.
 * 2. Two scale modes:
 *    - `"box"` (Miniature Fishtank / Diorama Box — default on phones & tablets):
 *      Uniform isotropic scaling (ZERO depth compression!) so foreground subject height equals
 *      `~85%` of physical screen height (`boxScale = 0.85 * physH / H_subj`), with the glass
 *      window plane placed just in front of the subject's front surface (`d_torso = 0.15 * physH`
 *      behind the glass) and the background scaled by the exact same isotropic ratio behind it.
 *      Result: leaning 40→30 cm increases angular size by +32% with <1% screen shrinkage;
 *      shifting ±15 cm keeps the person centered inside the box while revealing ~±20° side profile!
 *    - `"lifesize"` (1:1 Real-World Scale — large screens / TVs / projectors & `calib-6dof`):
 *      1:1 metric scene placement (`windowPlaneDistM` explicit or in front of default viewpoint).
 * 3. Stereo-ready dual-eye Kooima: ALWAYS computes cyclopean `cam` PLUS `leftCam` & `rightCam`
 *    (each with its own off-axis Kooima frustum sharing the exact same zero-parallax glass plane,
 *    using tracked `leftEyeOffsetM`/`rightEyeOffsetM` or `±IPD/2`, default `63 mm`), ready for
 *    Anaglyph Red-Cyan, Half-SBS, Full-SBS, Top-Bottom, and future 120 Hz active shutter glasses.
 */
export function computeMonoOffAxisFrame({
  baseView = DEFAULT_VIEW,
  eyeScreenM = [0, 0, 0],
  eyeDistanceM = null,
  leftEyeOffsetM = null,
  rightEyeOffsetM = null,
  ipdMm = PRESENTATION.defaultIpdMm,
  deviceQuat = [0, 0, 0, 1],
  touchOffset = null,
  coveragePullOffset = null,
  standingSpace = null,
  standingClampEnabled = true,
  monoGain = 1.0,
  monoScaleMode = "lifesize",
  sceneBounds = null,
  boxFillRatio = DEFAULT_WINDOW_CONFIG.boxFillRatio,
  boxSubjectDepthRatio = DEFAULT_WINDOW_CONFIG.boxSubjectDepthRatio,
  aspect = 16 / 9,
  screenWidthMm = 0,
  screenHeightMm = 0,
  windowPlaneDistM = null,
  metricScale = 1.0,
  limits = null,
  nominalFaceDistM = 0.45,
  gyroStabilizeWeight = 0.0,
  offAxisStrength = 1.0,
  near = 0.01,
  far = 2000.0,
} = {}) {
  const base = normalizeBaseView(baseView);
  const space = normalizeStandingSpace(standingSpace || touchOffset?.standingSpace);
  const scale = Math.max(0.05, Number(metricScale) || 1.0);
  const gain = clamp(Number.isFinite(Number(monoGain)) ? Number(monoGain) : 1.0, 0.25, 4.0);
  const viewAspect = Math.max(0.1, Number(aspect) || 1.0);
  const faceDist = clamp(
    Number.isFinite(Number(nominalFaceDistM)) && Number(nominalFaceDistM) > 0.1
      ? Number(nominalFaceDistM)
      : 0.45,
    0.15,
    2.0,
  );
  const clampOn = standingClampEnabled !== false;
  const effIpdMm = clamp(
    Number(ipdMm ?? PRESENTATION.defaultIpdMm) || PRESENTATION.defaultIpdMm,
    PRESENTATION.minIpdMm,
    PRESENTATION.maxIpdMm,
  );
  const halfIpdM = effIpdMm * 0.0005;

  // Resolve physical screen dimensions (meters), oriented to match active viewport orientation
  let physW = Number(screenWidthMm) >= 35 ? Number(screenWidthMm) * 0.001 : 0;
  let physH = Number(screenHeightMm) >= 30 ? Number(screenHeightMm) * 0.001 : 0;
  if (physW > 0 && physH > 0) {
    const longM = Math.max(physW, physH);
    const shortM = Math.min(physW, physH);
    if (viewAspect >= 1.0) {
      physW = longM;
      physH = shortM;
    } else {
      physW = shortM;
      physH = longM;
    }
  } else if (physW > 0) {
    physH = physW / viewAspect;
  } else if (physH > 0) {
    physW = physH * viewAspect;
  }

  // Pure eye position relative to screen center in meters (phone rotation NEVER participates!)
  const ex = Number(eyeScreenM?.[0]) || 0;
  const ey = Number(eyeScreenM?.[1]) || 0;
  const ez = Number(eyeScreenM?.[2]) || 0;
  const hasExplicitEyeDist = Number.isFinite(Number(eyeDistanceM)) && Number(eyeDistanceM) > 0.05;

  const explicitWinDist =
    Number.isFinite(Number(windowPlaneDistM)) && Number(windowPlaneDistM) > 0.05
      ? Number(windowPlaneDistM)
      : base.windowPlaneDistM;
  const requestedBox = String(monoScaleMode || "").toLowerCase() === "box";
  // Keep explicit calibration rooms (`calib-6dof` with windowPlaneDistM: 0.50) strictly 1:1 metric!
  const isBoxMode = requestedBox && !explicitWinDist;

  // Dual-eye physical offsets relative to cyclopean eye midpoint (meters, screen-aligned)
  const leftOffPhys =
    Array.isArray(leftEyeOffsetM) && leftEyeOffsetM.length >= 3
      ? [Number(leftEyeOffsetM[0]) || -halfIpdM, Number(leftEyeOffsetM[1]) || 0, Number(leftEyeOffsetM[2]) || 0]
      : [-halfIpdM, 0, 0];
  const rightOffPhys =
    Array.isArray(rightEyeOffsetM) && rightEyeOffsetM.length >= 3
      ? [Number(rightEyeOffsetM[0]) || halfIpdM, Number(rightEyeOffsetM[1]) || 0, Number(rightEyeOffsetM[2]) || 0]
      : [halfIpdM, 0, 0];

  const userOff = extractUserStandingOffset(touchOffset, base.dist0, scale);
  // Camera orientation is ALWAYS strictly perpendicular to the screen plane (`base.basis0`),
  // NEVER lookAt, NEVER rotated by deviceQuat/gyro (only explicit touch drag rotates look).
  const userLookQuat =
    Math.abs(userOff.lookYawRad) > 1e-9 || Math.abs(userOff.lookPitchRad) > 1e-9
      ? quatFromEulerYXZ(userOff.lookYawRad, userOff.lookPitchRad, 0)
      : [0, 0, 0, 1];
  const look = guardLookQuaternion(userLookQuat);
  const basis = rotateBasisByLocalQuat(base.basis0, look.q);
  const lookAngle = Math.hypot(look.yawRad, look.pitchRad);
  const windowAlign = Math.cos(clamp(lookAngle, 0, Math.PI * 0.5));
  const lookYawDeg = look.yawRad * RAD2DEG;
  const lookPitchDeg = look.pitchRad * RAD2DEG;

  const { right: r0, up: u0, back: b0 } = base.basis0;
  const fwd0 = [-b0[0], -b0[1], -b0[2]];
  const fovDeg = base.fov;
  const fovRad = fovDeg * DEG2RAD;
  const tanHalfFovY = Math.tan(fovRad * 0.5);

  // =========================================================================
  // BRANCH A: MINIATURE BOX MODE ("盒子 (微缩)" — True Isotropic Fishtank VR)
  // =========================================================================
  if (isBoxMode) {
    // Fallback to iPhone 12 effective OLED dimensions (139.8 x 64.6 mm) if display metrics absent
    const fallbackShort = DEFAULT_WINDOW_CONFIG.defaultPhoneHeightMm * 0.001;
    const effPhysH = physH > 0 ? physH : (viewAspect >= 1.0 ? fallbackShort : fallbackShort / viewAspect);
    const effPhysW = effPhysH * viewAspect;

    // Level the physical diorama glass plane gently toward upright vertical (clamped within ±5°).
    // Steep downward capture cameras (e.g. demo-s_v5 at -15.2° pitch) would otherwise place the
    // zoomed-out Box camera up near the ceiling staring down into the floor; levelling to ~-3.8°
    // puts the virtual viewer eye at real standing eye height (~1.65 m) looking straight through the
    // diorama window into the full room background while staying strictly perpendicular to the glass!
    const upAxis = base.upVec;
    const b0Up = dot3(b0, upAxis);
    const b0PitchRad = Math.asin(clamp(b0Up, -0.999999, 0.999999));
    const maxBoxPitchRad = 5 * DEG2RAD;
    const boxPitchRad = clamp(b0PitchRad * 0.25, -maxBoxPitchRad, maxBoxPitchRad);
    let boxBack0 = b0;
    let boxRight0 = r0;
    let boxUp0 = u0;
    if (Math.abs(b0PitchRad - boxPitchRad) > 1e-4) {
      const horizBack = [
        b0[0] - b0Up * upAxis[0],
        b0[1] - b0Up * upAxis[1],
        b0[2] - b0Up * upAxis[2],
      ];
      const hLen = Math.hypot(horizBack[0], horizBack[1], horizBack[2]);
      if (hLen > 1e-5) {
        const hb = [horizBack[0] / hLen, horizBack[1] / hLen, horizBack[2] / hLen];
        const cp = Math.cos(boxPitchRad);
        const sp = Math.sin(boxPitchRad);
        boxBack0 = normalize3([
          hb[0] * cp + upAxis[0] * sp,
          hb[1] * cp + upAxis[1] * sp,
          hb[2] * cp + upAxis[2] * sp,
        ]);
        boxRight0 = normalize3(cross3(upAxis, boxBack0));
        boxUp0 = normalize3(cross3(boxBack0, boxRight0));
      }
    }
    const boxBasis = rotateBasisByLocalQuat({ right: boxRight0, up: boxUp0, back: boxBack0 }, look.q);

    // Estimate foreground subject height & geometric vertical center in scene units
    const frustumH0 = Math.max(0.25, 2 * base.dist0 * tanHalfFovY);
    let subjectHeightScene = frustumH0;
    let subjectCenter = [...base.target];
    if (
      sceneBounds &&
      Array.isArray(sceneBounds.min) &&
      Array.isArray(sceneBounds.max) &&
      sceneBounds.min.length >= 3 &&
      sceneBounds.max.length >= 3
    ) {
      const bH = Number(sceneBounds.max[1]) - Number(sceneBounds.min[1]);
      if (Number.isFinite(bH) && bH > 0.15 && bH >= frustumH0 * 0.35 && bH <= frustumH0 * 2.2) {
        subjectHeightScene = bH;
        // Frame the full subject height cleanly inside the box with balanced top/bottom breathing room
        const midY = 0.5 * (Number(sceneBounds.min[1]) + Number(sceneBounds.max[1])) + 0.03 * bH;
        if (Number.isFinite(midY)) {
          subjectCenter[1] = midY;
        }
      }
    }

    const fillRatio = clamp(Number(boxFillRatio) || DEFAULT_WINDOW_CONFIG.boxFillRatio, 0.50, 0.98);
    const depthRatio = clamp(Number(boxSubjectDepthRatio) || DEFAULT_WINDOW_CONFIG.boxSubjectDepthRatio, 0.04, 0.40);

    // Uniform isotropic scale (NO depth compression — preserves exact 3D scene geometry!):
    //   subjectHeightPhys = fillRatio * effPhysH  (~85% of physical screen height)
    const scenePerPhysM = (subjectHeightScene / (fillRatio * effPhysH)) / scale;
    const boxScale = 1.0 / scenePerPhysM;
    const halfWinH = 0.5 * effPhysH * scenePerPhysM;
    const halfWinW = 0.5 * effPhysW * scenePerPhysM;

    // Zero-parallax glass window plane placed just in front of the person's torso center:
    //   d_phys = 0.15 * effPhysH behind the glass (~9.7 mm on iPhone 12)
    const subjectDepthPhysM = depthRatio * effPhysH;
    const subjectDepthScene = subjectDepthPhysM * scenePerPhysM;
    const windowPlaneCenter = [
      subjectCenter[0] + subjectDepthScene * boxBack0[0],
      subjectCenter[1] + subjectDepthScene * boxBack0[1],
      subjectCenter[2] + subjectDepthScene * boxBack0[2],
    ];

    // Standing-space clamp in PHYSICAL viewer meters (1:1 linear inside ±0.50m!)
    const livePhysD = hasExplicitEyeDist
      ? clamp(Number(eyeDistanceM), 0.12, 2.5)
      : clamp(faceDist + ez * gain, 0.12, 2.5);
    const trackDxPhys = ex * gain;
    const trackDyPhys = ey * gain;
    const trackDfwdPhys = faceDist - livePhysD;
    const rawPosM = [
      trackDxPhys + userOff.posM[0],
      trackDyPhys + userOff.posM[1],
      trackDfwdPhys + userOff.posM[2],
    ];
    const posRes = clampOn
      ? clampStandingPosition(rawPosM, space)
      : {
          posM: [...rawPosM],
          boundaryPosM: [...rawPosM],
          stress: 0,
          clamped: false,
          outOfBounds: false,
          standingSpace: space,
        };
    const [cx, cy, cfwd] = posRes.posM;
    const eyePhysD = Math.max(0.12, faceDist - cfwd);
    const eyeToWinScene = eyePhysD * scenePerPhysM;

    // Clean diorama cutaway near plane:
    // Placed slightly in front of glass (`popOutMarginScene = 0.25 * subjectHeightScene`) so
    // outstretched hands never clip while rear room walls behind the viewer are cleanly cut away!
    const popOutMarginScene = 0.25 * subjectHeightScene;
    const boxNear = Math.max(0.02, Math.min(eyeToWinScene * 0.88, eyeToWinScene - popOutMarginScene));
    const boxFar = Math.max(far, eyeToWinScene + 80 * scenePerPhysM);
    const fallbackHalfH = boxNear * tanHalfFovY;
    const fallbackHalfW = fallbackHalfH * viewAspect;

    const camOptsBase = {
      windowCenterScene: windowPlaneCenter,
      basis: boxBasis,
      halfWinWScene: halfWinW,
      halfWinHScene: halfWinH,
      scenePerPhysM,
      near: boxNear,
      far: boxFar,
      offAxisStrength,
      windowAlign,
      fallbackHalfW,
      fallbackHalfH,
    };

    const midCam = computeKooimaEyeCamera({
      ...camOptsBase,
      eyeScreenPhysM: [cx, cy, eyePhysD],
    });
    const leftCam = computeKooimaEyeCamera({
      ...camOptsBase,
      eyeScreenPhysM: [cx + leftOffPhys[0], cy + leftOffPhys[1], Math.max(0.10, eyePhysD + leftOffPhys[2])],
    });
    const rightCam = computeKooimaEyeCamera({
      ...camOptsBase,
      eyeScreenPhysM: [cx + rightOffPhys[0], cy + rightOffPhys[1], Math.max(0.10, eyePhysD + rightOffPhys[2])],
    });

    const boxDepthScene = 0.65 * (2 * halfWinH);
    const distFactor = Math.max(0.05, eyePhysD / Math.max(0.12, faceDist));

    return {
      cam: {
        eye: midCam.eye,
        view: midCam.view,
        projection: midCam.projection,
        near: midCam.near,
        far: midCam.far,
        fov: midCam.fov,
      },
      leftCam: {
        eye: leftCam.eye,
        view: leftCam.view,
        projection: leftCam.projection,
        near: leftCam.near,
        far: leftCam.far,
        fov: leftCam.fov,
      },
      rightCam: {
        eye: rightCam.eye,
        view: rightCam.view,
        projection: rightCam.projection,
        near: rightCam.near,
        far: rightCam.far,
        fov: rightCam.fov,
      },
      state: {
        mode: "mono",
        monoScaleMode: "box",
        headPosM: [cx, cy, cfwd],
        rawHeadPosM: rawPosM,
        lookYawDeg,
        lookPitchDeg,
        yawDeg: lookYawDeg,
        pitchDeg: lookPitchDeg,
        distFactor,
        stress: posRes.stress,
        coverageStress: 0,
        coveragePullActive: false,
        clamped: posRes.clamped,
        outOfBounds: posRes.outOfBounds,
        standingSpace: { radiusM: space.radiusM, rearDepthM: space.rearDepthM, heightHalfM: space.heightHalfM },
        standingClampEnabled: clampOn,
        fovDeg: midCam.fov * RAD2DEG,
        monoGain: gain,
        metricScale: scale,
        boxScale,
        scenePerPhysM,
        subjectHeightScene,
        subjectDepthBehindGlassPhysM: subjectDepthPhysM,
        subjectDepthBehindGlassScene: subjectDepthScene,
        offAxisShift: midCam.shiftFrac,
        stabilizedEyeM: [ex, ey, ez],
        windowPlaneCenter,
        windowPlaneDistM: eyePhysD,
        eyeToWindowM: eyePhysD,
        eyeToWindowSceneM: eyeToWinScene,
        windowSizeM: [2 * halfWinW, 2 * halfWinH],
        physicalScreenM: [effPhysW, effPhysH],
        ipdMm: effIpdMm,
        stereoReady: true,
        virtualBox: {
          center: windowPlaneCenter,
          right: boxBasis.right,
          up: boxBasis.up,
          back: boxBasis.back,
          halfW: halfWinW,
          halfH: halfWinH,
          depth: boxDepthScene,
        },
      },
    };
  }

  // =========================================================================
  // BRANCH B: LIFE-SIZE MODE ("真人比例" — Large Screen / TV / Projector & calib-6dof)
  // =========================================================================
  const winDist0 = explicitWinDist
    ? Math.max(0.12, explicitWinDist)
    : base.dist0 <= 0.65
      ? Math.max(0.15, base.dist0)
      : Math.max(0.20, Math.min(base.dist0 * 0.48, faceDist));

  const trackDxM = ex * gain;
  const trackDyM = ey * gain;
  const trackDfwdM = hasExplicitEyeDist
    ? (winDist0 - clamp(Number(eyeDistanceM), 0.12, 2.5))
    : -ez * gain;

  const rawPosM = [
    trackDxM + userOff.posM[0],
    trackDyM + userOff.posM[1],
    trackDfwdM + userOff.posM[2],
  ];
  const posRes = clampOn
    ? clampStandingPosition(rawPosM, space)
    : {
        posM: [...rawPosM],
        boundaryPosM: [...rawPosM],
        stress: 0,
        clamped: false,
        outOfBounds: false,
        standingSpace: space,
      };
  const [cx, cy, cfwd] = posRes.posM;

  // Fixed window plane center in scene world space: `P_win = base.eye + winDist0 * fwd0`
  const windowPlaneCenter = [
    base.eye[0] + winDist0 * fwd0[0],
    base.eye[1] + winDist0 * fwd0[1],
    base.eye[2] + winDist0 * fwd0[2],
  ];

  // Live eye-to-window perpendicular distance `D` in scene units (strictly positive)
  const eyeToWinDist = Math.max(0.08, winDist0 - cfwd / scale);
  const halfH = near * tanHalfFovY;
  const halfW = halfH * viewAspect;

  // On large displays/projectors with explicit custom physical screen dimensions (physH >= 0.25m,
  // not calib-6dof), size the window to true 1:1 physical screen meters; otherwise match base FOV.
  const useTrueLargeScreenWindow = !explicitWinDist && physH >= 0.25 && physW >= 0.30;
  const halfWinH = useTrueLargeScreenWindow
    ? Math.max(0.10, (0.5 * physH) / scale)
    : Math.max(0.02, winDist0 * tanHalfFovY);
  const halfWinW = Math.max(0.02, halfWinH * viewAspect);

  const scenePerPhysLife = 1.0 / scale;
  const lifeCamOptsBase = {
    windowCenterScene: windowPlaneCenter,
    basis,
    halfWinWScene: halfWinW,
    halfWinHScene: halfWinH,
    scenePerPhysM: scenePerPhysLife,
    near,
    far,
    offAxisStrength,
    windowAlign,
    fallbackHalfW: halfW,
    fallbackHalfH: halfH,
  };

  const midCam = computeKooimaEyeCamera({
    ...lifeCamOptsBase,
    eyeScreenPhysM: [cx, cy, eyeToWinDist * scale],
  });
  const leftCam = computeKooimaEyeCamera({
    ...lifeCamOptsBase,
    eyeScreenPhysM: [cx + leftOffPhys[0], cy + leftOffPhys[1], Math.max(0.08, eyeToWinDist * scale + leftOffPhys[2])],
  });
  const rightCam = computeKooimaEyeCamera({
    ...lifeCamOptsBase,
    eyeScreenPhysM: [cx + rightOffPhys[0], cy + rightOffPhys[1], Math.max(0.08, eyeToWinDist * scale + rightOffPhys[2])],
  });

  const distFactor = Math.max(0.05, 1 - (cfwd / scale) / base.dist0);

  return {
    cam: {
      eye: midCam.eye,
      view: midCam.view,
      projection: midCam.projection,
      near: midCam.near,
      far: midCam.far,
      fov: fovRad,
    },
    leftCam: {
      eye: leftCam.eye,
      view: leftCam.view,
      projection: leftCam.projection,
      near: leftCam.near,
      far: leftCam.far,
      fov: leftCam.fov,
    },
    rightCam: {
      eye: rightCam.eye,
      view: rightCam.view,
      projection: rightCam.projection,
      near: rightCam.near,
      far: rightCam.far,
      fov: rightCam.fov,
    },
    state: {
      mode: "mono",
      monoScaleMode: "lifesize",
      headPosM: [cx, cy, cfwd],
      rawHeadPosM: rawPosM,
      lookYawDeg,
      lookPitchDeg,
      yawDeg: lookYawDeg,
      pitchDeg: lookPitchDeg,
      distFactor,
      stress: posRes.stress,
      coverageStress: 0,
      coveragePullActive: false,
      clamped: posRes.clamped,
      outOfBounds: posRes.outOfBounds,
      standingSpace: { radiusM: space.radiusM, rearDepthM: space.rearDepthM, heightHalfM: space.heightHalfM },
      standingClampEnabled: clampOn,
      fovDeg,
      monoGain: gain,
      metricScale: scale,
      boxScale: 1.0,
      scenePerPhysM: scenePerPhysLife,
      subjectDepthBehindGlassPhysM: Math.max(0, (base.dist0 - winDist0) * scale),
      subjectDepthBehindGlassScene: Math.max(0, base.dist0 - winDist0),
      offAxisShift: midCam.shiftFrac,
      stabilizedEyeM: [ex, ey, ez],
      windowPlaneCenter,
      windowPlaneDistM: winDist0,
      eyeToWindowM: eyeToWinDist,
      eyeToWindowSceneM: eyeToWinDist,
      windowSizeM: [2 * halfWinW, 2 * halfWinH],
      physicalScreenM: [physW, physH],
      ipdMm: effIpdMm,
      stereoReady: true,
      virtualBox: {
        center: windowPlaneCenter,
        right: basis.right,
        up: basis.up,
        back: basis.back,
        halfW: halfWinW,
        halfH: halfWinH,
        depth: 0.65 * (2 * halfWinH),
      },
    },
  };
}

/**
 * Semantic alias emphasizing stereo-ready dual-eye Kooima off-axis window generation.
 */
export function computeDualEyeKooimaFrame(opts = {}) {
  return computeMonoOffAxisFrame(opts);
}

/**
 * Persistent non-locking Standing Space + Free 3DoF Look Controller (G4D-C05).
 * Exported as both `TouchOrbitController` (backward compat) and `StandingSpaceController`.
 *
 * - Stores BOTH persistent head position `posM = [dx, dy, dfwd]` (meters inside the floor semicircle)
 *   AND persistent unclamped head look `lookYawRad, lookPitchRad` (radians; pitch guarded only at ±85°).
 * - Zero spring-back to origin on release (G4D-C04 contract strictly preserved).
 * - Short release inertia (<= 180ms decay, zeroed if pointer paused > 45ms, never reverses).
 * - Boundary-only elastic rebound in `step(dtSec)`: if `posM` was dragged outside the semicircle
 *   (`r > R`, `dfwd < 0`, or `|dy| > H`), smoothly pulls `posM` back ONLY to the nearest point on the
 *   semicircle/height boundary, NEVER to `(0, 0, 0)`.
 * - Explicit `animateToZero(250)` smoothly resets BOTH position & look within <= 300ms.
 */
export class TouchOrbitController {
  constructor({
    standingSpace = null,
    yawSensitivity = 70 * DEG2RAD,
    pitchSensitivity = 45 * DEG2RAD,
    sensitivity = 1.0,
    inertiaTauSec = 0.045,
    maxInertiaSec = 0.18,
    boundaryTauSec = 0.07,
    recenterDurationMs = 250,
    limits = null,
    holdOnDesktop = true,
  } = {}) {
    this._standingSpace = normalizeStandingSpace(standingSpace);
    this.baseYawSensitivity = Number(yawSensitivity) > 0 ? Number(yawSensitivity) : 70 * DEG2RAD;
    this.basePitchSensitivity = Number(pitchSensitivity) > 0 ? Number(pitchSensitivity) : 45 * DEG2RAD;
    this.sensitivity = clamp(Number(sensitivity) || 1.0, 0.25, 3.0);
    this.yawSensitivity = this.baseYawSensitivity * this.sensitivity;
    this.pitchSensitivity = this.basePitchSensitivity * this.sensitivity;
    this.inertiaTauSec = Math.max(0.015, Math.min(0.08, Number(inertiaTauSec) || 0.045));
    this.maxInertiaSec = Math.max(0.05, Math.min(0.2, Number(maxInertiaSec) || 0.18));
    this.boundaryTauSec = Math.max(0.02, Number(boundaryTauSec) || 0.07);
    this.recenterDurationMs = clamp(Number(recenterDurationMs) || 250, 50, 300);
    this.holdOnDesktop = Boolean(holdOnDesktop);

    // Persistent standing head position [dx, dy, dfwd] in meters + free 3DoF look (radians)
    this.posM = [0, 0, 0];
    this.lookYawRad = 0;
    this.lookPitchRad = 0;
    this.zoomDelta = 0;
    this.dragging = false;
    this._lastWasTouch = false;

    // Short release inertia state (<= 180ms total coast, never reverses)
    this._velPosX = 0;
    this._velPosY = 0;
    this._velLookYaw = 0;
    this._velLookPitch = 0;
    this._lastMoveMs = -1;
    this._inertiaActive = false;
    this._inertiaElapsedSec = 0;
    this._inertiaPosXCoast = 0;
    this._inertiaPosYCoast = 0;
    this._inertiaYawCoast = 0;
    this._inertiaPitchCoast = 0;

    // Smooth <= 300ms recenter state (triggered ONLY by Recenter button / double-tap / R)
    this._recentering = false;
    this._recenterElapsedSec = 0;
    this._recenterDurSec = this.recenterDurationMs / 1000;
    this._recenterStartPos = [0, 0, 0];
    this._recenterStartYaw = 0;
    this._recenterStartPitch = 0;
    this._recenterStartZoom = 0;

    this._limits = mergeLimits(limits);
  }

  get yawRad() {
    return this.lookYawRad;
  }

  set yawRad(v) {
    this.lookYawRad = Number.isFinite(v) ? wrapPi(v) : 0;
  }

  get pitchRad() {
    return this.lookPitchRad;
  }

  set pitchRad(v) {
    this.lookPitchRad = Number.isFinite(v) ? clamp(v, -MAX_LOOK_PITCH_RAD, MAX_LOOK_PITCH_RAD) : 0;
  }

  setStandingSpace(space) {
    if (!space || typeof space !== "object") return;
    this._standingSpace = normalizeStandingSpace({
      ...this._standingSpace,
      ...space,
    });
  }

  getStandingSpace() {
    return { ...this._standingSpace };
  }

  setSensitivity(mult) {
    this.sensitivity = clamp(Number(mult) || 1.0, 0.25, 3.0);
    this.yawSensitivity = this.baseYawSensitivity * this.sensitivity;
    this.pitchSensitivity = this.basePitchSensitivity * this.sensitivity;
  }

  setLimits(limits) {
    if (!limits || typeof limits !== "object") return;
    this._limits = mergeLimits(limits);
  }

  beginDrag(isTouch = true, nowMs = null) {
    this.dragging = true;
    this._lastWasTouch = Boolean(isTouch);
    this._recentering = false;
    this._inertiaActive = false;
    this._velPosX = 0;
    this._velPosY = 0;
    this._velLookYaw = 0;
    this._velLookPitch = 0;
    this._inertiaElapsedSec = 0;
    this._inertiaPosXCoast = 0;
    this._inertiaPosYCoast = 0;
    this._inertiaYawCoast = 0;
    this._inertiaPitchCoast = 0;
    this._lastMoveMs = Number.isFinite(nowMs)
      ? nowMs
      : (typeof performance !== "undefined" ? performance.now() : Date.now());
  }

  /**
   * Translate head X/Y inside semicircle standing space.
   * Scaled naturally to standing-space diameter (`2 * radiusM`, `2 * heightHalfM`) so dragging
   * half screen width (`|dxNorm| = 0.5`) moves ≈ `radiusM` (0.50m default).
   */
  addPanDelta(dxNorm, dyNorm, dtSec = null, nowMs = null) {
    this._recentering = false;
    const dx = Number(dxNorm) || 0;
    const dy = Number(dyNorm) || 0;
    const R = this._standingSpace.radiusM;
    const H = this._standingSpace.heightHalfM;
    const panScaleX = 2.0 * R * this.sensitivity;
    const panScaleY = 2.0 * H * this.sensitivity;

    // Grab-world pan: dragging cursor left (dx < 0) moves viewpoint right (+dxM); dragging down (dy > 0) moves up (+dyM)
    const dPosX = -dx * panScaleX;
    const dPosY = dy * panScaleY;
    const maxOverX = Math.max(R * 2.5, R + 0.5);
    const maxOverY = Math.max(H * 2.5, H + 0.35);
    this.posM[0] = clamp(this.posM[0] + dPosX, -maxOverX, maxOverX);
    this.posM[1] = clamp(this.posM[1] + dPosY, -maxOverY, maxOverY);

    const tNow = Number.isFinite(nowMs)
      ? nowMs
      : (typeof performance !== "undefined" ? performance.now() : Date.now());
    const dt = Number.isFinite(dtSec) && dtSec > 0
      ? clamp(dtSec, 0.004, 0.1)
      : (this._lastMoveMs > 0 ? clamp((tNow - this._lastMoveMs) / 1000, 0.004, 0.1) : 0.016);
    this._lastMoveMs = tNow;

    const maxVelX = Math.max(2.0, R * 4.0);
    const maxVelY = Math.max(1.5, H * 4.0);
    const instVx = clamp(dPosX / dt, -maxVelX, maxVelX);
    const instVy = clamp(dPosY / dt, -maxVelY, maxVelY);
    this._velPosX = this._velPosX * 0.65 + instVx * 0.35;
    this._velPosY = this._velPosY * 0.65 + instVy * 0.35;
    this._velLookYaw = 0;
    this._velLookPitch = 0;
  }

  /**
   * Rotate head freely in 3DoF (unclamped yaw across full 360°; pitch guarded only at ±85°).
   * Baseline: half screen width (`|dxNorm| = 0.5`) rotates ±35° (`70°/width * sensitivity`).
   */
  addLookDelta(dxNorm, dyNorm, dtSec = null, nowMs = null) {
    this._recentering = false;
    const dx = Number(dxNorm) || 0;
    const dy = Number(dyNorm) || 0;
    // Grab-panorama look: dragging cursor right (dx > 0) pans scene right (camera rotates +yaw left)
    const dYaw = dx * this.yawSensitivity;
    const dPitch = dy * this.pitchSensitivity;
    this.lookYawRad = wrapPi(this.lookYawRad + dYaw);
    this.lookPitchRad = clamp(this.lookPitchRad + dPitch, -MAX_LOOK_PITCH_RAD, MAX_LOOK_PITCH_RAD);

    const tNow = Number.isFinite(nowMs)
      ? nowMs
      : (typeof performance !== "undefined" ? performance.now() : Date.now());
    const dt = Number.isFinite(dtSec) && dtSec > 0
      ? clamp(dtSec, 0.004, 0.1)
      : (this._lastMoveMs > 0 ? clamp((tNow - this._lastMoveMs) / 1000, 0.004, 0.1) : 0.016);
    this._lastMoveMs = tNow;

    const instYaw = clamp(dYaw / dt, -2.5, 2.5);
    const instPitch = clamp(dPitch / dt, -1.8, 1.8);
    this._velLookYaw = this._velLookYaw * 0.65 + instYaw * 0.35;
    this._velLookPitch = this._velLookPitch * 0.65 + instPitch * 0.35;
    this._velPosX = 0;
    this._velPosY = 0;
  }

  /**
   * Move head forward (+dFwdM) or backward (-dFwdM) along the viewing axis (meters).
   */
  addDollyDelta(dFwdM) {
    this._recentering = false;
    const R = this._standingSpace.radiusM;
    const rearD = this._standingSpace.rearDepthM ?? this._standingSpace.rearSoftDepthM ?? 0.45;
    const rearCap = Math.max(rearD * 2.5, rearD + 0.5, 0.9);
    const fwdCap = Math.max(R * 2.5, R + 0.5);
    this.posM[2] = clamp(this.posM[2] + (Number(dFwdM) || 0), -rearCap, fwdCap);
  }

  // Legacy compatibility wrappers
  addDelta(dxNorm, dyNorm, isTouch = true, dtSec = null, nowMs = null) {
    this._lastWasTouch = Boolean(isTouch);
    this.addPanDelta(dxNorm, dyNorm, dtSec, nowMs);
  }

  addZoomDelta(dz) {
    const delta = Number(dz) || 0;
    this.addDollyDelta(-delta * Math.max(0.35, this._standingSpace.radiusM * 0.9));
  }

  nudge(dYawRad = 0, dPitchRad = 0, dZoom = 0) {
    if (this.dragging || this._recentering) return;
    if (Number.isFinite(dYawRad) && dYawRad !== 0) {
      this.lookYawRad = wrapPi(this.lookYawRad + dYawRad);
    }
    if (Number.isFinite(dPitchRad) && dPitchRad !== 0) {
      this.lookPitchRad = clamp(this.lookPitchRad + dPitchRad, -MAX_LOOK_PITCH_RAD, MAX_LOOK_PITCH_RAD);
    }
    if (Number.isFinite(dZoom) && dZoom !== 0) {
      this.addZoomDelta(dZoom);
    }
  }

  setOffset({ posM, lookYawRad, lookPitchRad, yawRad, pitchRad, zoomDelta } = {}) {
    this._recentering = false;
    this._inertiaActive = false;
    this._velPosX = 0;
    this._velPosY = 0;
    this._velLookYaw = 0;
    this._velLookPitch = 0;
    if (Array.isArray(posM) && posM.length >= 3) {
      this.posM[0] = Number(posM[0]) || 0;
      this.posM[1] = Number(posM[1]) || 0;
      this.posM[2] = Number(posM[2]) || 0;
    }
    const yVal = lookYawRad !== undefined ? lookYawRad : yawRad;
    const pVal = lookPitchRad !== undefined ? lookPitchRad : pitchRad;
    if (Number.isFinite(yVal)) this.lookYawRad = wrapPi(yVal);
    if (Number.isFinite(pVal)) this.lookPitchRad = clamp(pVal, -MAX_LOOK_PITCH_RAD, MAX_LOOK_PITCH_RAD);
    if (Number.isFinite(zoomDelta)) this.zoomDelta = clamp(zoomDelta, -1.2, 1.2);
  }

  release(nowMs = null) {
    this.dragging = false;
    const tNow = Number.isFinite(nowMs)
      ? nowMs
      : (typeof performance !== "undefined" ? performance.now() : Date.now());
    const idleMs = this._lastMoveMs > 0 ? tNow - this._lastMoveMs : 999;

    const hasPanVel = Math.abs(this._velPosX) >= 0.04 || Math.abs(this._velPosY) >= 0.04;
    const hasLookVel = Math.abs(this._velLookYaw) >= 0.08 || Math.abs(this._velLookPitch) >= 0.08;

    // If user paused pointer > 45ms before lifting finger/mouse, stop dead with zero coast
    if (idleMs > 45 || (!hasPanVel && !hasLookVel)) {
      this._velPosX = 0;
      this._velPosY = 0;
      this._velLookYaw = 0;
      this._velLookPitch = 0;
      this._inertiaActive = false;
      return;
    }

    // Short directional coast (<= 180ms total, zero reversal)
    this._velPosX *= 0.35;
    this._velPosY *= 0.35;
    this._velLookYaw *= 0.35;
    this._velLookPitch *= 0.35;
    this._inertiaActive = true;
    this._inertiaElapsedSec = 0;
    this._inertiaPosXCoast = 0;
    this._inertiaPosYCoast = 0;
    this._inertiaYawCoast = 0;
    this._inertiaPitchCoast = 0;
  }

  animateToZero(durationMs = this.recenterDurationMs) {
    const durMs = clamp(Number(durationMs) || this.recenterDurationMs, 1, 300);
    this.dragging = false;
    this._inertiaActive = false;
    this._velPosX = 0;
    this._velPosY = 0;
    this._velLookYaw = 0;
    this._velLookPitch = 0;
    if (
      Math.hypot(this.posM[0], this.posM[1], this.posM[2]) < 1e-4 &&
      Math.abs(this.lookYawRad) < 1e-4 &&
      Math.abs(this.lookPitchRad) < 1e-4 &&
      Math.abs(this.zoomDelta) < 1e-4
    ) {
      this.reset();
      return;
    }
    this._recentering = true;
    this._recenterElapsedSec = 0;
    this._recenterDurSec = durMs / 1000;
    this._recenterStartPos = [this.posM[0], this.posM[1], this.posM[2]];
    this._recenterStartYaw = wrapPi(this.lookYawRad);
    this._recenterStartPitch = this.lookPitchRad;
    this._recenterStartZoom = this.zoomDelta;
  }

  step(dtSec) {
    const dt = Math.max(0, Math.min(0.25, Number(dtSec) || 0));
    if (dt <= 0) return;

    // 1. Explicit smooth recenter transition (<= 300ms) for BOTH position & look
    if (this._recentering) {
      this._recenterElapsedSec += dt;
      if (this._recenterElapsedSec >= this._recenterDurSec) {
        this.reset();
      } else {
        const keep = 1 - smoothstep01(this._recenterElapsedSec / this._recenterDurSec);
        this.posM[0] = this._recenterStartPos[0] * keep;
        this.posM[1] = this._recenterStartPos[1] * keep;
        this.posM[2] = this._recenterStartPos[2] * keep;
        this.lookYawRad = this._recenterStartYaw * keep;
        this.lookPitchRad = this._recenterStartPitch * keep;
        this.zoomDelta = this._recenterStartZoom * keep;
      }
      return;
    }

    if (this.dragging) return;

    // 2. Short tactile inertia coast after fast flick (<= 180ms, never reverses, never pushes outside semicircle)
    if (this._inertiaActive) {
      this._inertiaElapsedSec += dt;
      if (this._inertiaElapsedSec >= this.maxInertiaSec) {
        this._inertiaActive = false;
        this._velPosX = 0;
        this._velPosY = 0;
        this._velLookYaw = 0;
        this._velLookPitch = 0;
      } else {
        const decay = Math.exp(-dt / this.inertiaTauSec);
        const R = this._standingSpace.radiusM;
        const H = this._standingSpace.heightHalfM;
        const maxPanCoastX = Math.max(0.03, R * 0.08);
        const maxPanCoastY = Math.max(0.025, H * 0.08);
        const maxLookCoastRad = 0.08; // ~4.5 deg cap

        let stepX = this._velPosX * dt;
        let stepY = this._velPosY * dt;
        if (Math.abs(this._inertiaPosXCoast + stepX) > maxPanCoastX) {
          stepX = Math.sign(stepX) * Math.max(0, maxPanCoastX - Math.abs(this._inertiaPosXCoast));
          this._velPosX = 0;
        }
        if (Math.abs(this._inertiaPosYCoast + stepY) > maxPanCoastY) {
          stepY = Math.sign(stepY) * Math.max(0, maxPanCoastY - Math.abs(this._inertiaPosYCoast));
          this._velPosY = 0;
        }
        if (Math.abs(stepX) > 1e-9 || Math.abs(stepY) > 1e-9) {
          const nextPos = [this.posM[0] + stepX, this.posM[1] + stepY, this.posM[2]];
          const nextCheck = clampStandingPosition(nextPos, this._standingSpace);
          if (!nextCheck.outOfBounds) {
            this.posM[0] = nextPos[0];
            this.posM[1] = nextPos[1];
            this._inertiaPosXCoast += stepX;
            this._inertiaPosYCoast += stepY;
          } else {
            this._velPosX = 0;
            this._velPosY = 0;
          }
        }

        let stepYaw = this._velLookYaw * dt;
        let stepPitch = this._velLookPitch * dt;
        if (Math.abs(this._inertiaYawCoast + stepYaw) > maxLookCoastRad) {
          stepYaw = Math.sign(stepYaw) * Math.max(0, maxLookCoastRad - Math.abs(this._inertiaYawCoast));
          this._velLookYaw = 0;
        }
        if (Math.abs(this._inertiaPitchCoast + stepPitch) > maxLookCoastRad * 0.7) {
          stepPitch = Math.sign(stepPitch) * Math.max(0, maxLookCoastRad * 0.7 - Math.abs(this._inertiaPitchCoast));
          this._velLookPitch = 0;
        }
        // Unclamped yaw coast; pitch guarded only at ±85°
        if (Math.abs(stepYaw) > 1e-9) {
          this.lookYawRad = wrapPi(this.lookYawRad + stepYaw);
          this._inertiaYawCoast += stepYaw;
        }
        const nextPitch = this.lookPitchRad + stepPitch;
        if (Math.abs(nextPitch) <= MAX_LOOK_PITCH_RAD) {
          this.lookPitchRad = nextPitch;
          this._inertiaPitchCoast += stepPitch;
        } else {
          this._velLookPitch = 0;
        }

        this._velPosX *= decay;
        this._velPosY *= decay;
        this._velLookYaw *= decay;
        this._velLookPitch *= decay;
        if (
          Math.abs(this._velPosX) < 0.005 &&
          Math.abs(this._velPosY) < 0.005 &&
          Math.abs(this._velLookYaw) < 0.01 &&
          Math.abs(this._velLookPitch) < 0.01
        ) {
          this._inertiaActive = false;
          this._velPosX = 0;
          this._velPosY = 0;
          this._velLookYaw = 0;
          this._velLookPitch = 0;
        }
      }
    }

    // 3. Position-ONLY boundary elastic rebound:
    //    If posM was dragged outside the semicircle (r > R, dfwd < 0, or |dy| > H),
    //    smoothly pull posM back ONLY to the nearest point on the semicircle/height boundary,
    //    NEVER back to (0, 0, 0). Look yaw has NO angular limit and NEVER rebounds!
    const posCheck = clampStandingPosition(this.posM, this._standingSpace);
    if (posCheck.outOfBounds) {
      const bAlpha = 1 - Math.exp(-dt / this.boundaryTauSec);
      const bp = posCheck.boundaryPosM;
      this.posM[0] += (bp[0] - this.posM[0]) * bAlpha;
      this.posM[1] += (bp[1] - this.posM[1]) * bAlpha;
      this.posM[2] += (bp[2] - this.posM[2]) * bAlpha;
      if (Math.hypot(bp[0] - this.posM[0], bp[1] - this.posM[1], bp[2] - this.posM[2]) < 1e-4) {
        this.posM[0] = bp[0];
        this.posM[1] = bp[1];
        this.posM[2] = bp[2];
      }
    }
  }

  reset() {
    this.posM[0] = 0;
    this.posM[1] = 0;
    this.posM[2] = 0;
    this.lookYawRad = 0;
    this.lookPitchRad = 0;
    this.zoomDelta = 0;
    this.dragging = false;
    this._velPosX = 0;
    this._velPosY = 0;
    this._velLookYaw = 0;
    this._velLookPitch = 0;
    this._inertiaActive = false;
    this._inertiaElapsedSec = 0;
    this._inertiaPosXCoast = 0;
    this._inertiaPosYCoast = 0;
    this._inertiaYawCoast = 0;
    this._inertiaPitchCoast = 0;
    this._recentering = false;
    this._recenterElapsedSec = 0;
  }

  getOffset() {
    return {
      posM: [this.posM[0], this.posM[1], this.posM[2]],
      lookYawRad: this.lookYawRad,
      lookPitchRad: this.lookPitchRad,
      // Backward-compatible aliases
      yawRad: this.lookYawRad,
      pitchRad: this.lookPitchRad,
      zoomDelta: this.zoomDelta,
      dragging: this.dragging,
      recentering: this._recentering,
      inertiaActive: this._inertiaActive,
      sensitivity: this.sensitivity,
      standingSpace: { ...this._standingSpace },
      active:
        this.dragging ||
        this._recentering ||
        Math.hypot(this.posM[0], this.posM[1], this.posM[2]) > 1e-4 ||
        Math.abs(this.lookYawRad) > 1e-4 ||
        Math.abs(this.lookPitchRad) > 1e-4,
    };
  }
}

export const StandingSpaceController = TouchOrbitController;

/**
 * Smooth <= 300ms (default 250ms) smoothstep recenter transition.
 * Auto-recenter on first pose uses snapZero(); manual recenter uses trigger().
 */
export class RecenterSmoother {
  constructor({ durationMs = 250 } = {}) {
    this.durationMs = Math.max(1, Number(durationMs) || 250);
    this._active = false;
    this._startMs = 0;
    this._posDelta = [0, 0, 0];
    this._quatDelta = [0, 0, 0, 1];
  }

  snapZero() {
    this._active = false;
    this._posDelta = [0, 0, 0];
    this._quatDelta = [0, 0, 0, 1];
  }

  trigger(posDelta = [0, 0, 0], quatDelta = [0, 0, 0, 1], nowMs = 0) {
    this._posDelta = [
      Number(posDelta?.[0]) || 0,
      Number(posDelta?.[1]) || 0,
      Number(posDelta?.[2]) || 0,
    ];
    this._quatDelta = quatNormalizeLocal(quatDelta);
    this._startMs = Number(nowMs) || 0;
    this._active = true;
  }

  sample(nowMs = 0) {
    if (!this._active) {
      return { posOffset: [0, 0, 0], quatOffset: [0, 0, 0, 1], active: false, progress: 1 };
    }
    const elapsed = Math.max(0, (Number(nowMs) || 0) - this._startMs);
    if (elapsed >= this.durationMs) {
      this.snapZero();
      return { posOffset: [0, 0, 0], quatOffset: [0, 0, 0, 1], active: false, progress: 1 };
    }
    const p = smoothstep01(elapsed / this.durationMs);
    const keep = 1 - p;
    return {
      posOffset: [
        this._posDelta[0] * keep,
        this._posDelta[1] * keep,
        this._posDelta[2] * keep,
      ],
      quatOffset: quatSlerpLocal(this._quatDelta, [0, 0, 0, 1], p),
      active: true,
      progress: p,
    };
  }

  evaluate(nowMs = 0) {
    return this.sample(nowMs);
  }
}

/**
 * Pure coverage-driven C1 elastic pullback guard (zero DOM dependencies).
 * Watches real-time uncovered viewport ratio from `renderer.readCoverageStats()` and
 * smoothly applies a `tanh` rubber-band pull-back toward neutral view whenever excess
 * uncovered area exceeds `maxUncoveredRatio` (default 3%).
 */
export class CoverageElasticGuard {
  constructor({
    maxUncoveredRatio = 0.03,
    relaxTauSec = 0.18,
    engageTauSec = 0.06,
    maxPullYawRad = 0.65,
    maxPullPitchRad = 0.35,
    maxPullZoom = 0.35,
  } = {}) {
    this.maxUncoveredRatio = clamp(Number(maxUncoveredRatio) || 0.03, 0.005, 0.5);
    this.relaxTauSec = Math.max(0.02, Number(relaxTauSec) || 0.18);
    this.engageTauSec = Math.max(0.01, Number(engageTauSec) || 0.06);
    this.maxPullYawRad = Math.max(0.05, Number(maxPullYawRad) || 0.65);
    this.maxPullPitchRad = Math.max(0.05, Number(maxPullPitchRad) || 0.35);
    this.maxPullZoom = Math.max(0.05, Number(maxPullZoom) || 0.35);

    this.baselineUncoveredRatio = 0;
    this.baselineCaptured = false;
    this.pullYawRad = 0;
    this.pullPitchRad = 0;
    this.pullZoom = 0;
    this.coverageStress = 0;
    this.excessUncovered = 0;
    this.active = false;
    this._lastUncoveredRatio = 0;
  }

  clearPull() {
    this.pullYawRad = 0;
    this.pullPitchRad = 0;
    this.pullZoom = 0;
    this.coverageStress = 0;
    this.excessUncovered = 0;
    this.active = false;
  }

  reset() {
    this.baselineUncoveredRatio = 0;
    this.baselineCaptured = false;
    this.clearPull();
    this._lastUncoveredRatio = 0;
  }

  setBaseline(uncoveredRatio) {
    this.baselineUncoveredRatio = clamp(Number(uncoveredRatio) || 0, 0, 0.95);
    this.baselineCaptured = true;
  }

  captureBaseline(uncoveredRatio) {
    this.setBaseline(uncoveredRatio);
  }

  setMaxUncoveredRatio(ratio) {
    this.maxUncoveredRatio = clamp(Number(ratio) || 0.03, 0.005, 0.5);
  }

  getOffset() {
    return {
      active: this.active,
      pullYawRad: this.pullYawRad,
      pullPitchRad: this.pullPitchRad,
      pullZoom: this.pullZoom,
      yawRad: this.pullYawRad,
      pitchRad: this.pullPitchRad,
      zoomDelta: this.pullZoom,
      coverageStress: this.coverageStress,
      excessUncovered: this.excessUncovered,
      baselineUncoveredRatio: this.baselineUncoveredRatio,
      maxUncoveredRatio: this.maxUncoveredRatio,
      uncoveredRatio: this._lastUncoveredRatio,
    };
  }

  update(coverageStats, currentState = null, dtSec = 1 / 60) {
    const dt = clamp(Number(dtSec) > 0 ? Number(dtSec) : 1 / 60, 0.001, 0.25);

    if (!coverageStats || coverageStats.valid === false || !Number.isFinite(Number(coverageStats.uncoveredRatio))) {
      const decay = Math.exp(-dt / this.relaxTauSec);
      this.pullYawRad *= decay;
      this.pullPitchRad *= decay;
      this.pullZoom *= decay;
      this.coverageStress *= decay;
      this.excessUncovered = 0;
      if (Math.abs(this.pullYawRad) < 1e-5) this.pullYawRad = 0;
      if (Math.abs(this.pullPitchRad) < 1e-5) this.pullPitchRad = 0;
      if (Math.abs(this.pullZoom) < 1e-5) this.pullZoom = 0;
      if (this.coverageStress < 1e-4) this.coverageStress = 0;
      this.active =
        Math.abs(this.pullYawRad) > 1e-4 ||
        Math.abs(this.pullPitchRad) > 1e-4 ||
        Math.abs(this.pullZoom) > 1e-4 ||
        this.coverageStress > 1e-3;
      return this.getOffset();
    }

    const uncovered = clamp(Number(coverageStats.uncoveredRatio) || 0, 0, 1);
    const leftU = clamp(Number(coverageStats.leftUncoveredRatio) || 0, 0, 1);
    const rightU = clamp(Number(coverageStats.rightUncoveredRatio) || 0, 0, 1);
    const topU = clamp(Number(coverageStats.topUncoveredRatio) || 0, 0, 1);
    const bottomU = clamp(Number(coverageStats.bottomUncoveredRatio) || 0, 0, 1);
    const horizImb = rightU - leftU;
    const vertImb = topU - bottomU;
    this._lastUncoveredRatio = uncovered;

    const hasState = Boolean(currentState && typeof currentState === "object");
    const curYawDeg = Number(currentState?.yawDeg) || 0;
    const curPitchDeg = Number(currentState?.pitchDeg) || 0;
    const curDist = Number.isFinite(Number(currentState?.distFactor)) && Number(currentState.distFactor) > 0
      ? Number(currentState.distFactor)
      : 1.0;

    // Auto-capture neutral baseline once when camera is genuinely at neutral view
    if (
      !this.baselineCaptured &&
      hasState &&
      Math.abs(curYawDeg) < 1.5 &&
      Math.abs(curPitchDeg) < 1.5 &&
      Math.abs(curDist - 1.0) < 0.04 &&
      Math.abs(horizImb) < 0.05 &&
      Math.abs(vertImb) < 0.05
    ) {
      this.baselineUncoveredRatio = clamp(uncovered, 0, 0.95);
      this.baselineCaptured = true;
    }

    const baseUncov = Math.max(0, this.baselineUncoveredRatio);
    let excessOverLimit = 0;
    if (baseUncov < this.maxUncoveredRatio) {
      excessOverLimit = Math.max(0, uncovered - this.maxUncoveredRatio);
    } else {
      const aboveBaseline = Math.max(0, uncovered - baseUncov);
      excessOverLimit = Math.max(0, aboveBaseline - this.maxUncoveredRatio);
    }
    this.excessUncovered = excessOverLimit;

    if (excessOverLimit > 1e-6) {
      const pullStrength = Math.tanh((excessOverLimit / Math.max(0.01, this.maxUncoveredRatio)) * 0.85);
      const curYawRad = curYawDeg * DEG2RAD;
      const curPitchRad = curPitchDeg * DEG2RAD;
      const curZoom = Math.log(Math.max(0.1, curDist));

      const normDenom = Math.max(0.02, uncovered);
      const horizWeight = clamp(Math.abs(horizImb) / normDenom, 0, 1);
      const vertWeight = clamp(Math.abs(vertImb) / normDenom, 0, 1);

      let targetYaw = 0;
      if (Math.abs(curYawRad) > 1e-3) {
        targetYaw = -curYawRad * pullStrength * (0.55 + 0.45 * horizWeight);
      } else if (Math.abs(horizImb) > 1e-4) {
        targetYaw = -Math.sign(horizImb) * pullStrength * horizWeight * this.maxPullYawRad;
      }

      let targetPitch = 0;
      if (Math.abs(curPitchRad) > 1e-3) {
        targetPitch = -curPitchRad * pullStrength * (0.55 + 0.45 * vertWeight);
      } else if (Math.abs(vertImb) > 1e-4) {
        targetPitch = -Math.sign(vertImb) * pullStrength * vertWeight * this.maxPullPitchRad;
      }

      let targetZoom = 0;
      if (curZoom > 1e-3) {
        targetZoom = -curZoom * pullStrength;
      } else if (curZoom < -1e-3) {
        targetZoom = -curZoom * pullStrength * 0.5;
      } else if (Math.abs(targetYaw) < 1e-4 && Math.abs(targetPitch) < 1e-4) {
        targetZoom = -0.15 * pullStrength;
      }

      targetYaw = clamp(targetYaw, -this.maxPullYawRad, this.maxPullYawRad);
      targetPitch = clamp(targetPitch, -this.maxPullPitchRad, this.maxPullPitchRad);
      targetZoom = clamp(targetZoom, -this.maxPullZoom, this.maxPullZoom);

      const alpha = 1 - Math.exp(-dt / this.engageTauSec);
      this.pullYawRad += (targetYaw - this.pullYawRad) * alpha;
      this.pullPitchRad += (targetPitch - this.pullPitchRad) * alpha;
      this.pullZoom += (targetZoom - this.pullZoom) * alpha;
      this.coverageStress += (pullStrength - this.coverageStress) * alpha;
      this.active = true;
    } else {
      const decay = Math.exp(-dt / this.relaxTauSec);
      this.pullYawRad *= decay;
      this.pullPitchRad *= decay;
      this.pullZoom *= decay;
      this.coverageStress *= decay;
      if (Math.abs(this.pullYawRad) < 1e-5) this.pullYawRad = 0;
      if (Math.abs(this.pullPitchRad) < 1e-5) this.pullPitchRad = 0;
      if (Math.abs(this.pullZoom) < 1e-5) this.pullZoom = 0;
      if (this.coverageStress < 1e-4) this.coverageStress = 0;
      this.active =
        Math.abs(this.pullYawRad) > 1e-4 ||
        Math.abs(this.pullPitchRad) > 1e-4 ||
        Math.abs(this.pullZoom) > 1e-4 ||
        this.coverageStress > 1e-3;
    }

    return this.getOffset();
  }
}
