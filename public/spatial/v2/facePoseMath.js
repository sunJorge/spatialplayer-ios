/**
 * Pure Screen-Center Face 6DoF Coordinate Math (`public/spatial/v2/facePoseMath.js`).
 * Zero DOM dependencies; shared by browser runtime and Node unit tests.
 */

import { clamp, quatNormalize, quatRotateVec3 } from './poseMath.js';

export const IPHONE_PORTRAIT_CAMERA_OFFSETS_M = Object.freeze({
  'iPhone13,2': [0.0072, 0.0655, 0.0], // iPhone 12
  'iPhone13,3': [0.0072, 0.0655, 0.0], // iPhone 12 Pro
  'iPhone13,1': [0.0072, 0.0585, 0.0], // iPhone 12 mini
  'iPhone13,4': [0.0072, 0.0725, 0.0], // iPhone 12 Pro Max
  'iPhone14,5': [-0.0055, 0.0660, 0.0],
  'iPhone14,2': [-0.0055, 0.0660, 0.0],
  'iPhone14,7': [-0.0055, 0.0660, 0.0],
  'iPhone15,2': [0.0050, 0.0625, 0.0],
  'iPhone15,4': [0.0050, 0.0625, 0.0],
  'iPhone16,1': [0.0050, 0.0625, 0.0],
  'iPhone17,1': [0.0050, 0.0625, 0.0],
  'iPhone17,3': [0.0050, 0.0625, 0.0]
});

export const DEFAULT_IPHONE_PORTRAIT_OFFSET_M = Object.freeze([0.0, 0.0650, 0.0]);
export const DEFAULT_ANDROID_PORTRAIT_OFFSET_M = Object.freeze([-0.0180, 0.0680, 0.0]);

export function getPortraitOffset(modelIdentifier) {
  const key = String(modelIdentifier || '').trim();
  const exact = IPHONE_PORTRAIT_CAMERA_OFFSETS_M[key];
  if (exact) return [exact[0], exact[1], exact[2]];
  if (/android|oneplus|a5000/i.test(key)) {
    return [...DEFAULT_ANDROID_PORTRAIT_OFFSET_M];
  }
  return [...DEFAULT_IPHONE_PORTRAIT_OFFSET_M];
}

export function normalizeScreenOrientation(orientation = 'landscapeRight') {
  if (typeof orientation === 'number' && Number.isFinite(orientation)) {
    const deg = (((Math.round(orientation / 90) * 90) % 360) + 360) % 360;
    if (deg === 270) return 'landscapeLeft';
    if (deg === 0) return 'portrait';
    if (deg === 180) return 'portraitUpsideDown';
    return 'landscapeRight';
  }
  const s = String(orientation || '').trim();
  if (s === 'landscapeLeft' || s === 'landscape-secondary' || s === '270' || s === '-90') return 'landscapeLeft';
  if (s === 'portrait' || s === 'portrait-primary' || s === '0') return 'portrait';
  if (s === 'portraitUpsideDown' || s === 'portrait-secondary' || s === '180') return 'portraitUpsideDown';
  return 'landscapeRight';
}

export function portraitOffsetToScreenOffset(portraitOffset, orientation = 'landscapeRight') {
  const px = Number(portraitOffset?.[0]) || 0;
  const py = Number(portraitOffset?.[1]) || 0;
  const pz = Number(portraitOffset?.[2]) || 0;
  const mode = normalizeScreenOrientation(orientation);
  if (mode === 'landscapeLeft') return [py, -px, pz];
  if (mode === 'portrait') return [px, py, pz];
  if (mode === 'portraitUpsideDown') return [-px, -py, pz];
  return [-py, px, pz];
}

export function mat4InvertRigid(m) {
  const r00 = m[0], r10 = m[1], r20 = m[2];
  const r01 = m[4], r11 = m[5], r21 = m[6];
  const r02 = m[8], r12 = m[9], r22 = m[10];
  const tx = m[12], ty = m[13], tz = m[14];
  return [
    r00, r01, r02, 0,
    r10, r11, r12, 0,
    r20, r21, r22, 0,
    -(r00 * tx + r10 * ty + r20 * tz),
    -(r01 * tx + r11 * ty + r21 * tz),
    -(r02 * tx + r12 * ty + r22 * tz),
    1
  ];
}

export function mat4TransformPoint(m, p) {
  const x = p[0], y = p[1], z = p[2];
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14]
  ];
}

export function mat4FromRotationTranslation(quatXYZW = [0, 0, 0, 1], pos = [0, 0, 0]) {
  const q = quatNormalize([0, 0, 0, 1], quatXYZW);
  const c0 = quatRotateVec3([0, 0, 0], q, [1, 0, 0]);
  const c1 = quatRotateVec3([0, 0, 0], q, [0, 1, 0]);
  const c2 = quatRotateVec3([0, 0, 0], q, [0, 0, 1]);
  return [
    c0[0], c0[1], c0[2], 0, c1[0], c1[1], c1[2], 0, c2[0], c2[1], c2[2], 0,
    Number(pos[0]) || 0, Number(pos[1]) || 0, Number(pos[2]) || 0, 1
  ];
}

export function buildArKitViewMatrix(cameraTransform, orientation = 'landscapeRight') {
  const inv = mat4InvertRigid(cameraTransform);
  const mode = normalizeScreenOrientation(orientation);
  if (mode === 'landscapeRight') return inv;
  if (mode === 'landscapeLeft') {
    return [
      -inv[0], -inv[1], inv[2], 0, -inv[4], -inv[5], inv[6], 0,
      -inv[8], -inv[9], inv[10], 0, -inv[12], -inv[13], inv[14], 1
    ];
  }
  if (mode === 'portrait') {
    return [
      -inv[1], inv[0], inv[2], 0, -inv[5], inv[4], inv[6], 0,
      -inv[9], inv[8], inv[10], 0, -inv[13], inv[12], inv[14], 1
    ];
  }
  return [
    inv[1], -inv[0], inv[2], 0, inv[5], -inv[4], inv[6], 0,
    inv[9], -inv[8], inv[10], 0, inv[13], -inv[12], inv[14], 1
  ];
}

export function buildPhoneCameraTransformInWorld({
  screenCenterWorld = [0, 0, 0],
  phoneQuatWorld = [0, 0, 0, 1],
  orientation = 'landscapeRight',
  modelIdentifier = 'iPhone13,2'
} = {}) {
  const mode = normalizeScreenOrientation(orientation);
  const q = quatNormalize([0, 0, 0, 1], phoneQuatWorld);
  const camOffScr = portraitOffsetToScreenOffset(getPortraitOffset(modelIdentifier), mode);
  let xCamInScr = [-1, 0, 0], yCamInScr = [0, 1, 0];
  if (mode === 'landscapeLeft') { xCamInScr = [1, 0, 0]; yCamInScr = [0, -1, 0]; }
  else if (mode === 'portrait') { xCamInScr = [0, 1, 0]; yCamInScr = [1, 0, 0]; }
  else if (mode === 'portraitUpsideDown') { xCamInScr = [0, -1, 0]; yCamInScr = [-1, 0, 0]; }
  const c0 = quatRotateVec3([0, 0, 0], q, xCamInScr);
  const c1 = quatRotateVec3([0, 0, 0], q, yCamInScr);
  const c2 = quatRotateVec3([0, 0, 0], q, [0, 0, -1]);
  const offW = quatRotateVec3([0, 0, 0], q, camOffScr);
  return [
    c0[0], c0[1], c0[2], 0, c1[0], c1[1], c1[2], 0, c2[0], c2[1], c2[2], 0,
    (Number(screenCenterWorld[0]) || 0) + offW[0],
    (Number(screenCenterWorld[1]) || 0) + offW[1],
    (Number(screenCenterWorld[2]) || 0) + offW[2],
    1
  ];
}

export function computeScreenCenterEyeFromArKit({
  cameraTransform, faceTransform, leftEyeTransform, rightEyeTransform,
  orientation = 'landscapeRight', modelIdentifier = 'iPhone13,2'
}) {
  let eyeMidLocal = [0, 0.028, 0.025];
  if (Array.isArray(leftEyeTransform) && leftEyeTransform.length >= 15 &&
      Array.isArray(rightEyeTransform) && rightEyeTransform.length >= 15) {
    const lx = Number(leftEyeTransform[12]) || 0, ly = Number(leftEyeTransform[13]) || 0, lz = Number(leftEyeTransform[14]) || 0;
    const rx = Number(rightEyeTransform[12]) || 0, ry = Number(rightEyeTransform[13]) || 0, rz = Number(rightEyeTransform[14]) || 0;
    if (Math.hypot(lx, ly, lz) >= 1e-5 || Math.hypot(rx, ry, rz) >= 1e-5) {
      eyeMidLocal = [0.5 * (lx + rx), 0.5 * (ly + ry), 0.5 * (lz + rz)];
    }
  }
  const eyeMidWorld = mat4TransformPoint(faceTransform, eyeMidLocal);
  const pView = mat4TransformPoint(buildArKitViewMatrix(cameraTransform, orientation), eyeMidWorld);
  const camOffScr = portraitOffsetToScreenOffset(getPortraitOffset(modelIdentifier), orientation);
  return [camOffScr[0] - pView[0], camOffScr[1] + pView[1], camOffScr[2] - pView[2]];
}

export function estimateStereoEyesFromLandmarks2D({
  landmarks, videoWidth = 640, videoHeight = 480, hFovDeg = 62, ipdMeters = 0.063,
  screenRotationDeg = 90, portraitOffset = DEFAULT_ANDROID_PORTRAIT_OFFSET_M
}) {
  if (!Array.isArray(landmarks) || landmarks.length < 363) return null;
  let lx, ly, rx, ry;
  if (landmarks.length >= 474 && landmarks[468] && landmarks[473]) {
    lx = Number(landmarks[468].x); ly = Number(landmarks[468].y);
    rx = Number(landmarks[473].x); ry = Number(landmarks[473].y);
  } else {
    lx = 0.5 * (Number(landmarks[33].x) + Number(landmarks[133].x));
    ly = 0.5 * (Number(landmarks[33].y) + Number(landmarks[133].y));
    rx = 0.5 * (Number(landmarks[362].x) + Number(landmarks[263].x));
    ry = 0.5 * (Number(landmarks[362].y) + Number(landmarks[263].y));
  }
  if (!Number.isFinite(lx) || !Number.isFinite(ly) || !Number.isFinite(rx) || !Number.isFinite(ry)) return null;
  const uL = lx * videoWidth, vL = ly * videoHeight, uR = rx * videoWidth, vR = ry * videoHeight;
  const fx = Math.max(videoWidth, videoHeight) / (2 * Math.tan((hFovDeg * Math.PI) / 360));
  const pxDist = Math.max(12, Math.hypot(uR - uL, vR - vL));
  const zCam = clamp((ipdMeters * fx) / pxDist, 0.15, 1.20);
  const camOffScr = portraitOffsetToScreenOffset(portraitOffset, screenRotationDeg);
  const toScreenEye = (u, v) => {
    const xCam = ((u - 0.5 * videoWidth) / fx) * zCam;
    const yCamDown = ((v - 0.5 * videoHeight) / fx) * zCam;
    return [camOffScr[0] - xCam, camOffScr[1] - yCamDown, camOffScr[2] + zCam];
  };
  // In unmirrored front-camera image, subject's anatomical left eye (landmark 468) is on screen RIGHT (+xScr)
  // and subject's anatomical right eye (landmark 473) is on screen LEFT (-xScr); order by viewer's left/right:
  const pA = toScreenEye(uL, vL);
  const pB = toScreenEye(uR, vR);
  const leftEye = pA[0] <= pB[0] ? pA : pB;
  const rightEye = pA[0] <= pB[0] ? pB : pA;
  const mid = [
    0.5 * (leftEye[0] + rightEye[0]),
    0.5 * (leftEye[1] + rightEye[1]),
    0.5 * (leftEye[2] + rightEye[2]),
  ];
  return { mid, leftEye, rightEye };
}

export function estimateEyeFromLandmarks2D(opts) {
  const res = estimateStereoEyesFromLandmarks2D(opts);
  return res ? res.mid : null;
}

export function isHealthyTrackingState(rawState) {
  const s = String(rawState || '').trim().toLowerCase();
  return s === 'tracking' || s === 'normal';
}

export function resolveNativeArCapability(statusObj) {
  const supported = Boolean(statusObj?.arSupported ?? statusObj?.arkitSupported ?? statusObj?.arcoreSupported);
  const installed = Boolean(
    statusObj?.arInstalled ?? statusObj?.arkitInstalled ??
      (statusObj?.arkitSupported !== undefined ? statusObj.arkitSupported : statusObj?.arcoreInstalled)
  );
  return { supported, installed };
}

export function isNativeFaceSupported(ns) {
  if (!ns || typeof ns !== 'object') return false;
  const ts = String(ns.trackingState || '').trim().toLowerCase();
  if (ts === 'face_unsupported' || ts === 'unavailable' || ts === 'permission_denied') return false;
  return ns.faceSupported === true || (ns.platform === 'ios' && ns.faceSupported !== false);
}
