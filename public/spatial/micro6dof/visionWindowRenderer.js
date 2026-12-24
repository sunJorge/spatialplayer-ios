/**
 * 3D Apple Vision Spatial Environment + Floating Spatial Window + Micro-6DoF LDI3 Renderer
 * (`public/spatial/micro6dof/visionWindowRenderer.js`).
 *
 * Renders a complete virtual 6DoF 3D spatial environment (`VisionSpatialEnvironment`) containing
 * an anchored Apple Vision rounded-corner feathered floating window whose interior displays the
 * live Cand-B2 LDI3 micro-6DoF video with per-eye Kooima off-axis parallax.
 *
 * Supports:
 * - Mono 3D Spatial Stage (full 6DoF camera + floating Apple Vision window + micro-6DoF interior)
 * - SBS VR Box Stereo Mode (dual-eye L/R stereo LDI3 portal + dual-eye 3D environment + IPD +
 *   physical-width optical lens shift + Brown-Conrady k1/k2 barrel distortion + 3D gaze-dwell HUD)
 * - Exact interior RT capture & coverage diagnostics (100% compatible with Cand-B2 E2E contract)
 */
import * as THREE from 'three';
import { FULLSCREEN_QUAD_VS } from './Ldi3RectilinearShaders.js';
import { Ldi3RectilinearMesh } from './Ldi3RectilinearMesh.js';
import {
  applyKooimaCamera,
  buildAsymmetricEyeFrustum,
  computeCandB2Pose,
  computeDistanceToBoundedWindow,
  computeMonoWideFovTanY,
  computeNearFieldCushion,
  computePercivalComfortIpd,
  computeRealRoomScaleAdjust,
  computeSmartClipSceneMatch,
  computeStereoCandB2Pose,
  computeViewingEnvelope,
  computeWindowWorldMetrics,
  resolveCooptHdrSeed,
  resolveCooptOpticsDefaults,
  resolveShotAtTime,
  tanhSoftLimit,
} from './poseEnvelope.js';
import {
  VisionSpatialEnvironment,
  normalizeSpatialEnvId,
  isReal6DofRoomId,
  getRoomAmbientTint,
  getRoomMetadata,
  getRoomWalkableBounds,
  clampHeadPosToRoomAirWall,
} from './visionSpatialEnv.js';
import { SpatialAvatarManager } from './spatialAvatarManager.js';
import { computeOpticalLensShiftLeft } from './sixDofPoseController.js';
import {
  DEFAULT_VR_CALIB,
  DEFAULT_PLACEMENT_POSE,
  sanitizePlacementPose,
  DOCK_HALF_W,
  DOCK_HALF_H,
  DRAWER_HALF_W,
  DRAWER_HALF_H,
} from './vrBoxUi.js';
import { BulletTime3dgsController } from './bulletTime3dgs.js';
import { detectDeviceTier, isMobilePerfTier, clampBufferDimensions } from './deviceTier.js';
import { HdrEdrPresenter } from './hdrEdrPresenter.js';

const DEG2RAD = Math.PI / 180;
const CAPSULE_HALF_W = DOCK_HALF_W;
const CAPSULE_HALF_H = DOCK_HALF_H;
const RECENTER_HALF_W = 0.085;
const RECENTER_HALF_H = 0.085;
const RETICLE_HALF = 0.012;

const VISION_GLOW_FS = `
precision highp float;
in vec2 vUv;
uniform sampler2D uSrc;
uniform vec4 uSrcRect;
out vec4 outColor;
vec2 mapUv(vec2 uv) {
  vec2 c = clamp(uv, vec2(0.02), vec2(0.98));
  return uSrcRect.xy + c * uSrcRect.zw;
}
void main() {
  // Wide 13-tap pre-filter downsample into low-res ambient bounce field
  vec2 s1 = vec2(0.035, 0.035);
  vec2 s2 = vec2(0.075, 0.075);
  vec3 acc = texture(uSrc, mapUv(vUv)).rgb * 4.0
    + texture(uSrc, mapUv(vUv + vec2( s1.x, 0.0))).rgb * 2.0
    + texture(uSrc, mapUv(vUv + vec2(-s1.x, 0.0))).rgb * 2.0
    + texture(uSrc, mapUv(vUv + vec2(0.0,  s1.y))).rgb * 2.0
    + texture(uSrc, mapUv(vUv + vec2(0.0, -s1.y))).rgb * 2.0
    + texture(uSrc, mapUv(vUv + s1)).rgb * 1.5
    + texture(uSrc, mapUv(vUv - s1)).rgb * 1.5
    + texture(uSrc, mapUv(vUv + vec2( s1.x, -s1.y))).rgb * 1.5
    + texture(uSrc, mapUv(vUv + vec2(-s1.x,  s1.y))).rgb * 1.5
    + texture(uSrc, mapUv(vUv + vec2( s2.x, 0.0))).rgb
    + texture(uSrc, mapUv(vUv + vec2(-s2.x, 0.0))).rgb
    + texture(uSrc, mapUv(vUv + vec2(0.0,  s2.y))).rgb
    + texture(uSrc, mapUv(vUv + vec2(0.0, -s2.y))).rgb;
  outColor = vec4(acc / 22.0, 1.0);
}
`;

// Separable wide Gaussian blur pass so ambient cinema bounce is silky smooth with zero sharp pixel structure
const VISION_GLOW_BLUR_FS = `
precision highp float;
in vec2 vUv;
uniform sampler2D uSrc;
uniform vec2 uDir;
out vec4 outColor;
void main() {
  vec3 acc = texture(uSrc, clamp(vUv, 0.02, 0.98)).rgb * 0.20;
  acc += (texture(uSrc, clamp(vUv + uDir * 0.045, 0.02, 0.98)).rgb + texture(uSrc, clamp(vUv - uDir * 0.045, 0.02, 0.98)).rgb) * 0.17;
  acc += (texture(uSrc, clamp(vUv + uDir * 0.095, 0.02, 0.98)).rgb + texture(uSrc, clamp(vUv - uDir * 0.095, 0.02, 0.98)).rgb) * 0.12;
  acc += (texture(uSrc, clamp(vUv + uDir * 0.155, 0.02, 0.98)).rgb + texture(uSrc, clamp(vUv - uDir * 0.155, 0.02, 0.98)).rgb) * 0.07;
  acc += (texture(uSrc, clamp(vUv + uDir * 0.225, 0.02, 0.98)).rgb + texture(uSrc, clamp(vUv - uDir * 0.225, 0.02, 0.98)).rgb) * 0.04;
  outColor = vec4(acc, 1.0);
}
`;

const STENCIL_MASK_VS = `
precision highp float;
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const STENCIL_MASK_FS = `
precision highp float;
out vec4 outColor;
void main() {
  outColor = vec4(0.0);
}
`;

const DEPTH_CLEAR_VS = `
precision highp float;
void main() {
  // Exact far plane (NDC z = +1.0 -> depth buffer = 1.0) strictly inside stencil == 1
  gl_Position = vec4(position.xy, 1.0, 1.0);
}
`;

const DEPTH_CLEAR_FS = `
precision highp float;
out vec4 outColor;
void main() {
  outColor = vec4(0.0);
}
`;

// Apple Vision Cinema Immersion Dimming Veil (smoothly dims outer 3D environment in Immersive Theater mode
// with pure ultra-soft global ambient video color bounce — zero stretched ghost silhouettes!)
const CINEMA_VEIL_FS = `
precision highp float;
in vec2 vUv;
uniform sampler2D uGlowTex;
uniform float uAlpha;
uniform float uIsSbs;
out vec4 outColor;
void main() {
  if (uAlpha <= 0.002) discard;
  vec2 p = (vUv - 0.5) * 2.0;
  float r = length(p * vec2(0.86, 1.0));
  float vig = smoothstep(0.24, 1.32, r);
  // Pure low-frequency global ambient color wash (aspect-independent: zero vertical ghost cat ears on portrait phones!)
  vec3 globalAvg = (
    texture(uGlowTex, vec2(0.50, 0.50)).rgb * 2.0
    + texture(uGlowTex, vec2(0.24, 0.28)).rgb
    + texture(uGlowTex, vec2(0.76, 0.28)).rgb
    + texture(uGlowTex, vec2(0.24, 0.72)).rgb
    + texture(uGlowTex, vec2(0.76, 0.72)).rgb
  ) / 6.0;
  vec3 baseDark = mix(vec3(0.015, 0.019, 0.028), vec3(0.005, 0.007, 0.012), vig);
  float bounceAmp = mix(0.11, 0.08, uIsSbs) * (1.0 - 0.55 * vig);
  vec3 tint = baseDark + globalAvg * bounceAmp;
  float innerA = mix(0.92, 0.85, uIsSbs);
  float outerA = mix(0.97, 0.94, uIsSbs);
  float a = clamp(uAlpha * mix(innerA, outerA, vig), 0.0, 0.97);
  outColor = vec4(tint * a, a);
}
`;

// Content-frustum window reveal: four walls lying on the LDI camera pyramid (planes through the camera centre
// and image borders), extending from the glass plane to far depth. Every LDI3 vertex stays on its own pixel ray,
// so content never crosses these walls and they never hide real pixels: head-on they are edge-on and invisible;
// from the side they appear cleanly where the picture runs out of pixels, like the jamb of a deep window.
// position = (rx, ry, k): ray slopes of the image border, k = depth / zPortal (1 = glass plane).
const FRUSTUM_WALL_VS = `
precision highp float;
uniform float uZPortal;
in vec4 aWallInfo; // x = side (0 L, 1 R, 2 B, 3 T), yz = ambient-glow uv near that border
out vec4 vInfo;
out float vRel;
out vec3 vWorldPos;
void main() {
  float z = uZPortal * position.z;
  vInfo = aWallInfo;
  vRel = position.z - 1.0;
  vec4 wp = modelMatrix * vec4(position.x * z, position.y * z, -z, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FRUSTUM_WALL_FS = `
precision highp float;
in vec4 vInfo;
in float vRel;
in vec3 vWorldPos;
uniform sampler2D uGlowTex;
uniform float uDaylightMode;
uniform int uPortalFeatherOn;
uniform vec3 uEyeWorldPos;
uniform vec3 uWinCenterW;
uniform mat3 uWinInvRot;
uniform vec2 uWinHalfM;
uniform float uWinCornerR;
uniform float uWinFeatherM;
uniform float uPortalEdgePolish;
uniform float uPortalOpacity;
out vec4 outColor;
float sdRoundRectW(vec2 p, vec2 b, float r) {
  float cr = min(r, min(b.x, b.y));
  vec2 q = abs(p) - (b - vec2(cr));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cr;
}
float sdSquircleW(vec2 p, vec2 b) {
  vec2 n = abs(p) / max(b, vec2(0.05));
  vec2 n2 = n * n;
  vec2 n4 = n2 * n2;
  return (sqrt(sqrt(max(n4.x + n4.y, 1e-8))) - 1.0) * min(b.x, b.y);
}
void main() {
  float winMask = 1.0;
  if (uPortalFeatherOn == 1) {
    vec3 eyeL = uWinInvRot * (uEyeWorldPos - uWinCenterW);
    vec3 fragL = uWinInvRot * (vWorldPos - uWinCenterW);
    vec3 rayL = fragL - eyeL;
    float denom = abs(rayL.z) > 1e-5 ? rayL.z : -1e-5;
    float tHit = -eyeL.z / denom;
    if (tHit <= 0.0) discard;
    vec2 pl = eyeL.xy + rayL.xy * tHit;
    float sdfRect = sdRoundRectW(pl, uWinHalfM, uWinCornerR);
    float sdf = uPortalEdgePolish > 0.5 ? mix(sdfRect, sdSquircleW(pl, uWinHalfM), 0.65) : sdfRect;
    if (sdf >= 0.0008) discard;
    if (uWinFeatherM > 0.001) {
      float f = clamp(-sdf / uWinFeatherM, 0.0, 1.0);
      winMask = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    }
    if (winMask <= 0.003) discard;
  }
  vec3 bounce = texture(uGlowTex, clamp(vInfo.yz, vec2(0.03), vec2(0.97))).rgb;
  float side = vInfo.x;
  float sideShade = side > 2.5 ? 0.78 : (side > 1.5 ? 1.12 : 0.94);
  vec3 base = mix(vec3(0.030, 0.034, 0.040), vec3(0.075, 0.075, 0.080), uDaylightMode);
  float rel = max(vRel, 0.0);
  float deep = 1.0 - exp(-rel * 1.25);
  vec3 col = (base + bounce * mix(0.74, 0.30, deep)) * sideShade;
  col += (bounce * 0.22 + vec3(0.035)) * exp(-pow(rel / 0.035, 2.0));
  float a = winMask * clamp(uPortalOpacity, 0.0, 1.0);
  if (a <= 0.003) discard;
  outColor = vec4(clamp(col, 0.0, 1.0), a);
}
`;

// Wide-angle depth policy 'window' (default): keeps crisp inter-layer L1-vs-L0 3D depth at wide angles while
// tightening internal relief cliffs & L1 budget past the safe cone so limbs/jawlines stay tear-free!
const WIDE_ANGLE_WINDOW_TUNE = Object.freeze({ reliefFloor: 1.0, internalFloor: 0.38, bgFollow: true, wideL1Budget: 0.42 });

function buildContentFrustumWallGeometry(fx, fy, cx, cy, srcW, srcH, segs = 14, kFar = 60.0) {
  let rxL = (0 - cx) / fx;
  let rxR = (srcW - cx) / fx;
  let ryB = (cy - srcH) / fy;
  let ryT = cy / fy;
  const padX = (rxR - rxL) * 0.004;
  const padY = (ryT - ryB) * 0.004;
  rxL -= padX; rxR += padX; ryB -= padY; ryT += padY;
  const sides = [
    [[rxL, ryB], [rxL, ryT], 0, [0.03, 0.03], [0.03, 0.97]],
    [[rxR, ryB], [rxR, ryT], 1, [0.97, 0.03], [0.97, 0.97]],
    [[rxL, ryB], [rxR, ryB], 2, [0.03, 0.03], [0.97, 0.03]],
    [[rxL, ryT], [rxR, ryT], 3, [0.03, 0.97], [0.97, 0.97]],
  ];
  const pos = [];
  const info = [];
  const idx = [];
  for (const [a, b, id, ga, gb] of sides) {
    const base = pos.length / 3;
    for (let k = 0; k <= segs; k++) {
      const kk = Math.pow(kFar, k / segs);
      pos.push(a[0], a[1], kk, b[0], b[1], kk);
      info.push(id, ga[0], ga[1], 0, id, gb[0], gb[1], 0);
    }
    for (let k = 0; k < segs; k++) {
      const i0 = base + 2 * k;
      idx.push(i0, i0 + 1, i0 + 2, i0 + 1, i0 + 3, i0 + 2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aWallInfo', new THREE.Float32BufferAttribute(info, 4));
  g.setIndex(idx);
  return g;
}

// True 3D Recessed Architectural Window Embrasure (sill, lintel, left & right jamb walls)
// Rendered inside stencil == 1 with hardware depth write so it genuinely depth-tests against
// the live 3D LDI3 foreground subject AND the deep 3D background room!
const PORTAL_REVEAL_VS = `
precision highp float;
in vec4 aRevealInfo; // x = depthT (0 front lip -> 1 deep rear), y = cornerProximity (0..1), z = sideId, w = perimUv
out vec3 vNormalW;
out vec3 vWorldPos;
out vec3 vLocalPos;
out vec4 vRevealInfo;
void main() {
  vNormalW = normalize(mat3(modelMatrix) * normal);
  vLocalPos = position;
  vRevealInfo = aRevealInfo;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const PORTAL_REVEAL_FS = `
precision highp float;
in vec3 vNormalW;
in vec3 vWorldPos;
in vec3 vLocalPos;
in vec4 vRevealInfo;
uniform sampler2D uGlowTex;
uniform vec2 uApertureHalfM;
uniform vec3 uEyeWorldPos;
uniform float uDaylightMode;
out vec4 outColor;
void main() {
  vec3 n = normalize(vNormalW);
  vec3 v = normalize(uEyeWorldPos - vWorldPos);
  float t = clamp(vRevealInfo.x, 0.0, 1.0);
  float cornerProx = clamp(vRevealInfo.y, 0.0, 1.0);

  // Sample live interior room bounce color matching the side of the window
  vec2 glowUv = clamp(vLocalPos.xy / max(uApertureHalfM * 2.0, vec2(0.1)) + 0.5, vec2(0.06), vec2(0.94));
  vec3 roomBounce = texture(uGlowTex, glowUv).rgb;

  // Architectural warm satin plaster / brushed limestone window reveal albedo
  // Subtle differentiation: bottom sill catches warm overhead light, top lintel sits in natural overhang shadow
  vec3 plasterDay = vec3(0.82, 0.77, 0.71);
  vec3 plasterDark = vec3(0.24, 0.27, 0.33);
  vec3 baseAlbedo = mix(plasterDark, plasterDay, uDaylightMode);

  // Directional exterior skylight entering through the front opening (fades naturally with depth t)
  vec3 extLightDir = normalize(vec3(0.28, 0.72, 0.64));
  float extNdl = max(dot(n, extLightDir), 0.0);
  float frontLightFalloff = exp(-t * 1.65);

  // Bottom sill (n.y > 0) catches bright downward sky/room fill; top lintel (n.y < 0) receives natural ceiling shadow
  float sillLift = smoothstep(0.15, 0.85, n.y) * 0.24;
  float lintelShade = smoothstep(0.15, 0.85, -n.y) * 0.22;

  // Interior room light illuminating the deeper rear half of the embrasure
  vec3 intLightDir = normalize(vec3(-0.20, 0.45, -0.87));
  float intNdl = 0.42 + 0.58 * max(dot(n, intLightDir), 0.0);
  float interiorMix = smoothstep(0.08, 0.88, t);

  // Crisp 2mm recessed architectural glazing-bead groove at t = 0.14 (authentic 3D window frame depth marker!)
  float grooveDist = abs(t - 0.14);
  float glazingGroove = 1.0 - 0.42 * exp(-pow(grooveDist / 0.018, 2.0));
  // Subtle front inner lip specular bevel catch
  float frontBevel = exp(-pow(t / 0.032, 2.0)) * (0.14 + 0.18 * uDaylightMode);
  // Subtle plaster micro-grain & corner crease ambient occlusion
  float cornerAO = 1.0 - 0.34 * cornerProx * (0.35 + 0.65 * t);
  float depthAO = mix(1.0, 0.52, pow(t, 1.35));

  vec3 extCol = baseAlbedo * (0.38 + 0.56 * extNdl + sillLift - lintelShade) * frontLightFalloff;
  vec3 intCol = (baseAlbedo * 0.36 + roomBounce * 0.78) * intNdl * (0.32 + 0.68 * interiorMix);

  // Soft Fresnel sheen along satin window jambs at grazing viewing angles
  float fres = pow(1.0 - clamp(abs(dot(n, v)), 0.0, 1.0), 3.0) * 0.12 * (1.0 - t * 0.6);

  vec3 col = (extCol + intCol) * glazingGroove * cornerAO * depthAO + vec3(0.92, 0.90, 0.86) * (frontBevel + fres);
  // Gentle rear edge darkening so the jamb meets the deep 3D room naturally with zero harsh cut seam
  col *= mix(1.0, 0.74, smoothstep(0.84, 1.0, t));

  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

const PORTAL_BACK_VS = `
precision highp float;
out vec2 vLocalM;
out vec3 vWorldPos;
out vec3 vNormalW;
void main() {
  vLocalM = position.xy;
  vNormalW = normalize(mat3(modelMatrix) * vec3(0.0, 0.0, -1.0));
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const PORTAL_BACK_FS = `
precision highp float;
in vec2 vLocalM;
in vec3 vWorldPos;
in vec3 vNormalW;
uniform vec2 uApertureHalfM;
uniform vec3 uEyeWorldPos;
out vec4 outColor;
void main() {
  vec3 v = normalize(uEyeWorldPos - vWorldPos);
  float fres = pow(1.0 - clamp(abs(dot(v, normalize(vNormalW))), 0.0, 1.0), 2.2);
  vec2 nPos = abs(vLocalM) / max(uApertureHalfM, vec2(0.05));
  float edge = smoothstep(0.84, 1.0, max(nPos.x, nPos.y));
  vec3 col = vec3(0.036, 0.042, 0.058) + vec3(0.04, 0.06, 0.09) * fres + vec3(0.03, 0.04, 0.06) * edge;
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

// Subtle outer shadow & crisp inner-lip anti-aliasing rim strictly OUTSIDE the stencil opening
const PORTAL_RIM_VS = `
precision highp float;
uniform vec2 uQuadHalfM;
out vec2 vLocalM;
out vec3 vWorldPos;
out vec3 vNormalW;
void main() {
  vec2 localM = position.xy * uQuadHalfM;
  vLocalM = localM;
  vNormalW = normalize(mat3(modelMatrix) * vec3(0.0, 0.0, 1.0));
  vec4 wp = modelMatrix * vec4(localM, 0.0, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

// Analytic fullscreen ray-plane + LDI3 frustum premultiplied-alpha cutout for Native iOS 10-bit Metal EDR:
// Keeps the 3D Spatial Room (Snow Terrace / Lounge / Cinema / Jambs / Glass Frame) 100% opaque EVERYWHERE
// outside the intersection of the portal aperture (when active) AND the actual recorded LDI3 video frustum —
// even when leaning far off-axis or walking completely inside the portal (`dzToGlass <= 0.05m`, zero black wipe!).
const NATIVE_HDR_CUTOUT_VS = `
precision highp float;
out vec2 vNdc;
void main() {
  vNdc = position.xy;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const NATIVE_HDR_CUTOUT_FS = `
precision highp float;
in vec2 vNdc;
uniform mat4 uInvViewProj;
uniform vec3 uEyeWorldPos;
uniform vec3 uWinCenterW;
uniform mat3 uWinInvRot;
uniform vec2 uApertureHalfM;
uniform float uCornerRadiusM;
uniform float uFeatherM;
uniform float uUsePortalStencil;
uniform float uPortalEdgePolish;
uniform mat4 uInvModelMat;
uniform vec4 uFrustumBounds; // (rxL, rxR, ryB, ryT)
uniform float uCutoutPlaneZ; // Exact L0 border depth in LDI space
uniform float uCutoutFgPlaneZ; // Foreground L1 depth plane in LDI space (prevents close-up/off-axis L1 clipping!)
uniform float uJambsActive; // 1.0 when Metal renders depth-tested frustum jambs inside portal aperture
uniform float uFrustumFeather;
uniform float uPortalOpacity;
out vec4 outColor;

float sdRoundedBoxCutout(vec2 p, vec2 b, float r) {
  float cr = min(r, min(b.x, b.y));
  vec2 q = abs(p) - (b - vec2(cr));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cr;
}

float sdSquircleCutout(vec2 p, vec2 b) {
  vec2 n = abs(p) / max(b, vec2(0.05));
  vec2 n2 = n * n;
  vec2 n4 = n2 * n2;
  return (sqrt(sqrt(max(n4.x + n4.y, 1e-8))) - 1.0) * min(b.x, b.y);
}

float evalFrustumMask(vec3 eyeM, vec3 dirM, float zPlane, vec4 bounds, float frF) {
  if (dirM.z >= -1e-5) return 0.0;
  float zp = max(zPlane, 0.08);
  float tM = (-zp - eyeM.z) / dirM.z;
  if (tM <= 0.0) return 0.0;
  vec2 hitM = eyeM.xy + dirM.xy * tM;
  float rx = hitM.x / zp;
  float ry = hitM.y / zp;
  float u = (rx - bounds.x) / max(bounds.y - bounds.x, 1e-4);
  float v = (ry - bounds.z) / max(bounds.w - bounds.z, 1e-4);
  float inset = 0.004;
  if (u <= inset || u >= 1.0 - inset || v <= inset || v >= 1.0 - inset) return 0.0;
  float fx = smoothstep(inset, inset + frF, u) * smoothstep(inset, inset + frF, 1.0 - u);
  float fy = smoothstep(inset, inset + frF, v) * smoothstep(inset, inset + frF, 1.0 - v);
  float fRawFr = fx * fy;
  return fRawFr * fRawFr * (3.0 - 2.0 * fRawFr);
}

void main() {
  if (uPortalOpacity <= 0.002) discard;

  vec4 nearH = uInvViewProj * vec4(vNdc, -1.0, 1.0);
  vec4 farH  = uInvViewProj * vec4(vNdc,  1.0, 1.0);
  vec3 nearW = nearH.xyz / (abs(nearH.w) > 1e-6 ? nearH.w : 1e-6);
  vec3 farW  = farH.xyz  / (abs(farH.w)  > 1e-6 ? farH.w  : 1e-6);
  vec3 rayDirW = normalize(farW - nearW);

  // 1. Portal aperture mask (active when viewer is outside/dissolving glass; unconstrained when stepped inside!)
  float portalMask = 1.0;
  if (uUsePortalStencil > 0.5) {
    vec3 eyeL = uWinInvRot * (uEyeWorldPos - uWinCenterW);
    vec3 dirL = uWinInvRot * rayDirW;
    if (eyeL.z > 0.002) {
      if (dirL.z >= -1e-5) discard;
      float tHit = -eyeL.z / dirL.z;
      if (tHit <= 0.0) discard;
      vec2 pl = eyeL.xy + dirL.xy * tHit;
      float sdRect = sdRoundedBoxCutout(pl, uApertureHalfM, uCornerRadiusM);
      float sd = uPortalEdgePolish > 0.5 ? mix(sdRect, sdSquircleCutout(pl, uApertureHalfM), 0.65) : sdRect;
      if (sd >= 0.0008) discard;
      float f = max(uFeatherM, 0.003);
      float fRaw = clamp(-sd / f, 0.0, 1.0);
      portalMask = fRaw * fRaw * fRaw * (fRaw * (fRaw * 6.0 - 15.0) + 10.0);
      if (portalMask <= 0.002) discard;
    }
  }

  // 2. Recorded LDI3 video frustum mask:
  //    - When Metal renders depth-tested frustum jambs inside the portal aperture (normal 'window' mode),
  //      the entire portal aperture is covered with real L1, L0, or soft jambs (zero black background & zero L1 clipping!).
  //    - When in 'flatten' mode, leaning close, or stepped inside glass (uUsePortalStencil < 0.5), take the union
  //      of the L0 border frustum AND the L1 subject frustum so close-up faces/shoulders NEVER get clipped while
  //      the 3D spatial room stays 100% opaque everywhere outside the recorded video frustum!
  float frustumMask = 1.0;
  if (uJambsActive < 0.5 || uUsePortalStencil < 0.5) {
    vec3 eyeM = (uInvModelMat * vec4(uEyeWorldPos, 1.0)).xyz;
    vec3 dirM = mat3(uInvModelMat) * rayDirW;
    float frF = max(uFrustumFeather, 0.014);
    float mBg = evalFrustumMask(eyeM, dirM, uCutoutPlaneZ, uFrustumBounds, frF);
    float mFg = evalFrustumMask(eyeM, dirM, uCutoutFgPlaneZ, uFrustumBounds, frF);
    frustumMask = max(mBg, mFg);
    if (frustumMask <= 0.002) discard;
  }

  float winMask = portalMask * frustumMask * clamp(uPortalOpacity, 0.0, 1.0);
  if (winMask <= 0.002) discard;
  // Blend mode (ZERO, ONE_MINUS_SRC_ALPHA) multiplies dstRGB and dstA by (1 - winMask) -> exact premultiplied feather!
  outColor = vec4(0.0, 0.0, 0.0, winMask);
}
`;

// Analytic fullscreen ray-plane n=8 VisionOS squircle portal cutout for Native Metal 3DGS EDR (`full` mode):
// Punches a silky feathered window through the 3D spatial room (100% matching BULLET_EDGE_AA_FS portal geometry)
// so Metal renders full 16-bit Extended Linear Display-P3 EDR 3DGS underneath with ZERO dark double-feather seam!
const BULLET_HDR_CUTOUT_FS = `
precision highp float;
in vec2 vNdc;
uniform mat4 uClipToAnchor;
uniform vec2 uPortalCenterLocal;
uniform vec2 uPortalHalfLocal;
uniform float uPortalFeatherFrac;
uniform float uOpacity;
out vec4 outColor;

void main() {
  if (uOpacity <= 0.002) discard;
  vec4 nearH = uClipToAnchor * vec4(vNdc, -1.0, 1.0);
  vec4 farH  = uClipToAnchor * vec4(vNdc,  1.0, 1.0);
  float nw = max(abs(nearH.w), 1e-5) * (nearH.w < 0.0 ? -1.0 : 1.0);
  float fw = max(abs(farH.w), 1e-5) * (farH.w < 0.0 ? -1.0 : 1.0);
  vec3 roL = nearH.xyz / nw;
  vec3 rdL = (farH.xyz / fw) - roL;
  float denom = abs(rdL.z) > 1e-5 ? rdL.z : -1e-5;
  float tHit = -roL.z / denom;
  if (tHit <= 0.0) discard;
  vec2 hitLocal = roL.xy + rdL.xy * tHit - uPortalCenterLocal;
  vec2 halfB = max(uPortalHalfLocal, vec2(0.05));
  vec2 n = abs(hitLocal) / halfB;
  vec2 n2 = n * n;
  vec2 n4 = n2 * n2;
  vec2 n8 = n4 * n4;
  float sqR = sqrt(sqrt(sqrt(max(n8.x + n8.y, 1e-12))));
  if (sqR >= 1.0) discard;
  float fSpan = clamp(uPortalFeatherFrac, 0.06, 0.22);
  float fRaw = clamp((1.0 - sqR) / fSpan, 0.0, 1.0);
  float fC3 = fRaw * fRaw * fRaw * (fRaw * (fRaw * 6.0 - 15.0) + 10.0);
  float winMask = fC3 * clamp(uOpacity, 0.0, 1.0);
  if (winMask <= 0.002) discard;
  outColor = vec4(0.0, 0.0, 0.0, winMask);
}
`;

const PORTAL_RIM_FS = `
precision highp float;
in vec2 vLocalM;
in vec3 vWorldPos;
in vec3 vNormalW;
uniform sampler2D uGlowTex;
uniform vec2 uApertureHalfM;
uniform float uCornerRadiusM;
uniform float uGlowOutwardM;
uniform float uGlowIntensity;
uniform float uDaylightMode;
uniform float uHasCasing;
uniform float uImmersiveFade;
uniform float uPortalOpacity;
uniform float uOutOfConeLevel;
uniform vec2 uGuideDir;
uniform vec3 uEyeWorldPos;
out vec4 outColor;

float sdRoundRect(vec2 p, vec2 b, float r) {
  float cr = min(r, min(b.x, b.y));
  vec2 q = abs(p) - (b - vec2(cr));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cr;
}

void main() {
  if (!gl_FrontFacing || uPortalOpacity <= 0.005) discard;
  float sdf = sdRoundRect(vLocalM, uApertureHalfM, uCornerRadiusM);
  if (sdf < -0.022) discard;

  vec3 viewDir = normalize(uEyeWorldPos - vWorldPos);
  float fresnel = pow(1.0 - clamp(abs(dot(viewDir, normalize(vNormalW))), 0.0, 1.0), 1.8);
  vec2 texUv = clamp(vLocalM / max(uApertureHalfM * 2.0, vec2(1e-4)) + 0.5, vec2(0.02), vec2(0.98));

  // Apple Vision Frameless Portal: ZERO rectangular outline or glowing wireframe when uHasCasing == 0!
  // Only show subtle glass lip highlight when user explicitly enabled the solid glass bezel (uHasCasing == 1).
  float lipWidth = 0.0020;
  float lipCenter = 0.0004;
  float lipBand = exp(-pow((sdf - lipCenter) / lipWidth, 2.0));
  vec3 lipCol = mix(vec3(0.76, 0.88, 1.0), vec3(0.96, 0.96, 0.98), uDaylightMode);
  float lipAlpha = lipBand * (0.22 + 0.26 * fresnel) * uHasCasing * (1.0 - uImmersiveFade);

  // Subtle ambient bounce strictly in dark cinema/void environments; ZERO muddy halo over sunlit Alpine Terrace!
  float outerEdge = mix(0.0, 0.024, uHasCasing);
  float posD = max(sdf - outerEdge, 0.0);
  float falloff = max(uGlowOutwardM, 0.010);
  float normDist = posD / falloff;
  float darkRoomWeight = 1.0 - uDaylightMode;
  float glowFactor = uGlowIntensity * 0.48 * darkRoomWeight
    * exp(-pow(normDist, 1.35)) * (1.0 - smoothstep(1.8, 3.0, normDist))
    * smoothstep(outerEdge - 0.005, outerEdge + 0.004, sdf);
  vec3 glowCol = vec3(0.0);
  if (glowFactor > 0.0005) {
    // Pull border sample gently inward from the clamped edge & widen kernel proportionally to distance posD
    vec2 inwardUv = mix(texUv, vec2(0.5), clamp(0.10 + 0.28 * normDist, 0.08, 0.55));
    float spread = clamp(0.08 + 0.12 * normDist, 0.08, 0.30);
    vec3 localBlur = (
      texture(uGlowTex, clamp(inwardUv, 0.06, 0.94)).rgb * 2.0
      + texture(uGlowTex, clamp(inwardUv + vec2( spread, 0.0), 0.06, 0.94)).rgb
      + texture(uGlowTex, clamp(inwardUv + vec2(-spread, 0.0), 0.06, 0.94)).rgb
      + texture(uGlowTex, clamp(inwardUv + vec2(0.0,  spread), 0.06, 0.94)).rgb
      + texture(uGlowTex, clamp(inwardUv + vec2(0.0, -spread), 0.06, 0.94)).rgb
    ) / 6.0;
    vec3 frameAvg = (
      texture(uGlowTex, vec2(0.50, 0.50)).rgb * 2.0
      + texture(uGlowTex, vec2(0.25, 0.50)).rgb
      + texture(uGlowTex, vec2(0.75, 0.50)).rgb
      + texture(uGlowTex, vec2(0.50, 0.25)).rgb
      + texture(uGlowTex, vec2(0.50, 0.75)).rgb
    ) / 6.0;
    vec3 softAmbient = mix(localBlur, frameAvg, smoothstep(0.35, 2.2, normDist));
    glowCol = softAmbient * glowFactor;
  }

  // Keep outer portal rim 100% clean (no distracting neon cyan vertical laser line at oblique viewing angles!)
  float guideArc = 0.0;
  vec3 guideCol = vec3(0.0);

  // Soft grounding ambient shadow around outer bezel only when glass bezel is shown
  float shadowFactor = uHasCasing * uDaylightMode * 0.18 * smoothstep(0.042, 0.002, posD)
    * smoothstep(outerEdge - 0.002, outerEdge + 0.006, sdf);
  float outAlpha = clamp((lipAlpha + shadowFactor + guideArc * 0.65) * uPortalOpacity, 0.0, 0.78);
  vec3 premulRgb = (lipCol * lipAlpha + glowCol + guideCol) * uPortalOpacity;
  if (outAlpha < 0.001 && max(premulRgb.r, max(premulRgb.g, premulRgb.b)) < 0.001) discard;
  outColor = vec4(premulRgb, outAlpha);
}
`;

const WORLD_WINDOW_PORTAL_VS = `
precision highp float;
uniform vec2 uQuadHalfM;
out vec2 vLocalM;
out vec3 vWorldPos;
out vec3 vNormalW;
void main() {
  vec2 localM = position.xy * uQuadHalfM;
  vLocalM = localM;
  vNormalW = normalize(mat3(modelMatrix) * vec3(0.0, 0.0, 1.0));
  vec4 wp = modelMatrix * vec4(localM, 0.0, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const WORLD_WINDOW_PORTAL_FS = `
precision highp float;
in vec2 vLocalM;
in vec3 vWorldPos;
in vec3 vNormalW;
uniform sampler2D uSrc;
uniform sampler2D uGlowTex;
uniform vec2 uApertureHalfM;
uniform float uCornerRadiusM;
uniform float uFeatherM;
uniform float uGlowOutwardM;
uniform float uGlowIntensity;
uniform float uRimStrength;
uniform float uSharpenStrength;
uniform float uDaylightMode;
uniform vec3 uEyeWorldPos;
out vec4 outColor;

float sdRoundRect(vec2 p, vec2 b, float r) {
  float cr = min(r, min(b.x, b.y));
  vec2 q = abs(p) - (b - vec2(cr));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cr;
}

void main() {
  float sdf = sdRoundRect(vLocalM, uApertureHalfM, uCornerRadiusM);
  float featherEdge = max(uFeatherM, 0.0015);
  float vidAlpha = 1.0 - smoothstep(-featherEdge, 0.0, sdf);

  vec2 winUv = vLocalM / max(uApertureHalfM * 2.0, vec2(1e-4)) + 0.5;
  vec2 texUv = clamp(winUv, vec2(0.0), vec2(1.0));

  // Outward exponential ambient glow (full bloom in dark cinema/void; toned down in bright daylight so edges stay razor-crisp)
  float posD = max(sdf, 0.0);
  float falloff = max(uGlowOutwardM, 0.004);
  float daylightGlowAtten = mix(1.0, 0.30, uDaylightMode);
  float glowFactor = uGlowIntensity * daylightGlowAtten * exp(-posD / falloff) * (1.0 - smoothstep(falloff * 3.0, falloff * 4.2, posD));
  vec3 glowCol = (glowFactor > 0.0004 || !gl_FrontFacing) ? texture(uGlowTex, clamp(texUv, 0.02, 0.98)).rgb : vec3(0.0);

  // Sculpted Apple Vision physical frosted-glass bezel highlight + daylight grounding drop-shadow
  vec3 viewDir = normalize(uEyeWorldPos - vWorldPos);
  float fresnel = pow(1.0 - clamp(abs(dot(viewDir, normalize(vNormalW))), 0.0, 1.0), 1.65);
  float rimWidth = max(0.0030, featherEdge * 0.45);
  float rimBand = exp(-pow((sdf - 0.0010) / rimWidth, 2.0));
  float outerBezel = smoothstep(0.015, 0.003, posD) * smoothstep(-0.001, 0.002, sdf);
  float outerShadow = smoothstep(0.036, 0.004, posD) * smoothstep(0.001, 0.008, sdf) * uDaylightMode;
  float topSheen = 0.72 + 0.28 * clamp(vLocalM.y / max(uApertureHalfM.y, 0.1), -1.0, 1.0);
  vec3 rimCol = vec3(0.84, 0.92, 1.0) * (rimBand * (0.22 + 0.36 * fresnel) + outerBezel * 0.14) * uRimStrength * topSheen;
  float bezelAlpha = clamp(outerBezel * 0.34 * uRimStrength + outerShadow * 0.32, 0.0, 0.65);

  if (!gl_FrontFacing) {
    // Viewing behind the anchored spatial window in a 6DoF room:
    // render Apple Vision frosted obsidian glass back panel (no mirrored pseudoscopic stereo!).
    vec3 backGlass = vec3(0.032, 0.038, 0.056) + glowCol * 0.14 + vec3(0.05, 0.08, 0.12) * fresnel;
    float backAlpha = vidAlpha * 0.86;
    vec3 premulBack = backGlass * backAlpha + glowCol * glowFactor * 0.45 * (1.0 - backAlpha) + rimCol * 0.85;
    outColor = vec4(premulBack, backAlpha);
    return;
  }

  vec3 vidCol = vec3(0.0);
  if (vidAlpha > 0.0005) {
    vec3 c0 = texture(uSrc, texUv).rgb;
    if (uSharpenStrength > 0.001) {
      // Screen-space-matched Contrast-Adaptive Sharpening (CAS-lite): matches mip-level footprint
      // via max(texelSize, fwidth(texUv)) so micro-details stay razor sharp at BOTH neutral and close-up distances!
      vec2 px = max(1.0 / max(vec2(textureSize(uSrc, 0)), vec2(64.0)), fwidth(texUv));
      vec3 cL = texture(uSrc, clamp(texUv + vec2(-px.x, 0.0), 0.0, 1.0)).rgb;
      vec3 cR = texture(uSrc, clamp(texUv + vec2( px.x, 0.0), 0.0, 1.0)).rgb;
      vec3 cU = texture(uSrc, clamp(texUv + vec2(0.0,  px.y), 0.0, 1.0)).rgb;
      vec3 cD = texture(uSrc, clamp(texUv + vec2(0.0, -px.y), 0.0, 1.0)).rgb;
      vec3 mn = min(c0, min(min(cL, cR), min(cU, cD)));
      vec3 mx = max(c0, max(max(cL, cR), max(cU, cD)));
      vec3 amp = clamp(min(mn, 1.0 - mx) / max(mx, vec3(0.004)), 0.0, 1.0);
      vec3 w = -sqrt(amp) * (uSharpenStrength * 0.25);
      vidCol = clamp((c0 + (cL + cR + cU + cD) * w) / max(vec3(0.2), 1.0 + 4.0 * w), 0.0, 1.0);
    } else {
      vidCol = c0;
    }
    // Subtle inner glass-edge depth anchor without muddying portrait edges
    float innerEdge = smoothstep(-featherEdge * 2.0, -featherEdge * 0.15, sdf);
    vidCol *= mix(1.0, 0.94, innerEdge * uRimStrength * 0.45);
  }

  // Premultiplied alpha: opaque/feathered inside window, dark glass bezel + shadow + subtle glow outside
  float outAlpha = clamp(vidAlpha + bezelAlpha * (1.0 - vidAlpha), 0.0, 1.0);
  vec3 bezelBase = mix(vec3(0.07, 0.10, 0.15), vec3(0.02, 0.03, 0.05), outerShadow);
  vec3 bezelRgb = bezelBase * bezelAlpha * (1.0 - vidAlpha);
  vec3 premulRgb = vidCol * vidAlpha + bezelRgb + glowCol * glowFactor * (1.0 - vidAlpha) + rimCol * (1.0 - vidAlpha * 0.55);
  outColor = vec4(premulRgb, outAlpha);
}
`;

const OVERLAY_QUAD_VS = `
precision highp float;
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const CAPSULE_OVERLAY_FS = `
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform float uAlpha;
out vec4 outColor;
void main() {
  // Negative mipmap LOD bias (-0.85) prevents trilinear minification from selecting blurry half-res
  // mips on fine Chinese/English glyphs through wide 110-deg VR lenses.
  vec4 c = texture(uTex, vUv, -0.85);
  float a = c.a * uAlpha;
  outColor = vec4(c.rgb * a, a);
}
`;

const RETICLE_OVERLAY_FS = `
precision highp float;
in vec2 vUv;
uniform float uAlpha;
uniform float uDwellProgress;
uniform float uWarn;
out vec4 outColor;
void main() {
  vec2 p = (vUv - 0.5) * 2.0;
  float r = length(p);
  float dotMask = 1.0 - smoothstep(0.14, 0.22, r);
  float baseRing = (1.0 - smoothstep(0.05, 0.11, abs(r - 0.72))) * 0.38;
  float progMask = 0.0;
  if (uDwellProgress > 0.001) {
    float ang = atan(p.x, p.y);
    float normAng = ang < 0.0 ? (ang + 6.2831853) / 6.2831853 : ang / 6.2831853;
    progMask = (1.0 - smoothstep(0.07, 0.13, abs(r - 0.72)))
             * (1.0 - smoothstep(uDwellProgress - 0.02, uDwellProgress + 0.01, normAng));
  }
  float a = clamp(dotMask + baseRing + progMask, 0.0, 1.0) * uAlpha;
  vec3 activeCol = mix(vec3(0.45, 0.84, 1.0), vec3(1.0, 0.78, 0.22), clamp(uWarn, 0.0, 1.0));
  vec3 col = mix(vec3(1.0), activeCol, clamp(progMask, 0.0, 1.0));
  outColor = vec4(col * a, a);
}
`;

const CHROME_BAR_FS = `
precision highp float;
in vec2 vUv;
uniform float uAlpha;
out vec4 outColor;
void main() {
  vec2 p = (vUv - 0.5) * vec2(1.0, 0.06);
  float r = 0.028;
  vec2 q = abs(p) - (vec2(0.48, 0.028) - vec2(r));
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  float mask = 1.0 - smoothstep(-0.005, 0.004, d);
  float a = mask * uAlpha;
  outColor = vec4(vec3(0.88, 0.92, 0.98) * a, a);
}
`;

const HDR_HLG_PACK_GLSL_HELPERS = `
vec3 hdrSrgbExtToLinear(vec3 s) {
  vec3 sgn = sign(s);
  vec3 a = abs(s);
  vec3 lo = a / 12.92;
  vec3 hi = pow((a + 0.055) / 1.055, vec3(2.4));
  return sgn * mix(lo, hi, step(vec3(0.04045), a));
}

// Exact Rec.709 / extended scRGB -> Display-P3 linear matrix:
// Keeps sRGB 3D spatial rooms/UI 100% color-accurate (0 floor color shift!) while preserving full Display-P3 HDR video gamut.
vec3 hdrLin709ToLinP3(vec3 c7) {
  return max(vec3(0.0), vec3(
    0.8224620 * c7.r + 0.1775380 * c7.g,
    0.0331942 * c7.r + 0.9668058 * c7.g,
    0.0170826 * c7.r + 0.0723974 * c7.g + 0.9105200 * c7.b
  ));
}

vec3 hdrPackHlgDisplayP3(vec3 scRgbSrgbExt, float peakRatio, vec2 fragCoord) {
  vec3 linP3 = hdrLin709ToLinP3(hdrSrgbExtToLinear(scRgbSrgbExt));
  vec3 e = clamp(linP3 / max(peakRatio, 1.0), 0.0, 1.0);
  vec3 lo = sqrt(3.0 * e);
  vec3 hi = 0.17883277 * log(max(12.0 * e - 0.28466892, vec3(1e-6))) + 0.55991073;
  vec3 hlg = mix(lo, hi, step(vec3(1.0 / 12.0), e));
  // 1-LSB triangular screen-space dither eliminates 8-bit quantization banding across 10+ HDR stops
  float n1 = fract(sin(dot(fragCoord, vec2(12.9898, 78.233))) * 43758.5453);
  float n2 = fract(sin(dot(fragCoord + vec2(37.0, 17.0), vec2(12.9898, 78.233))) * 43758.5453);
  float tri = (n1 + n2 - 1.0) * (0.5 / 255.0);
  return clamp(hlg + vec3(tri), 0.0, 1.0);
}
`;

const HDR_MONO_PACK_FS = `
precision highp float;
in vec2 vUv;
uniform sampler2D uSrc;
uniform float uHdrPeakRatio;
out vec4 outColor;
` + HDR_HLG_PACK_GLSL_HELPERS + `
void main() {
  vec3 c = texture(uSrc, vUv).rgb;
  outColor = vec4(hdrPackHlgDisplayP3(c, uHdrPeakRatio, gl_FragCoord.xy), 1.0);
}
`;

const SBS_DISTORT_FS = `
precision highp float;
in vec2 vUv;
uniform sampler2D uStereoTex;
uniform vec2 uK;
uniform float uLensShiftX;
uniform float uEyeAspect;
uniform float uDistortZoom;
uniform float uChroma;
uniform float uSharpen;
uniform float uFxaa;
uniform float uHdrPackHlg;
uniform float uHdrPeakRatio;
uniform float uPreserveAlpha;
out vec4 outColor;
` + HDR_HLG_PACK_GLSL_HELPERS + `

float sbsLuma(vec3 c) {
  return dot(max(c, vec3(0.0)), vec3(0.299, 0.587, 0.114));
}

void main() {
  bool rightEye = vUv.x >= 0.5;
  float localX = rightEye ? (vUv.x - 0.5) * 2.0 : vUv.x * 2.0;
  float centerX = 0.5 + (rightEye ? -0.5 : 0.5) * uLensShiftX;
  vec2 delta = vec2((localX - centerX) * uEyeAspect, vUv.y - 0.5) * 2.0;
  float r2 = dot(delta, delta);
  float scale = (1.0 + uK.x * r2 + uK.y * r2 * r2) / max(uDistortZoom, 1.0);
  vec2 warped = delta * scale * 0.5;
  float sx = centerX + warped.x / max(uEyeAspect, 1e-4);
  float sy = 0.5 + warped.y;
  if (sx < 0.0 || sx > 1.0 || sy < 0.0 || sy > 1.0) {
    outColor = vec4(0.0, 0.0, 0.0, uPreserveAlpha > 0.5 ? 0.0 : 1.0);
    return;
  }
  float edge = smoothstep(0.0, 0.014, sx) * (1.0 - smoothstep(0.986, 1.0, sx))
             * smoothstep(0.0, 0.014, sy) * (1.0 - smoothstep(0.986, 1.0, sy));
  vec2 texSz = vec2(textureSize(uStereoTex, 0));
  vec2 px = 1.0 / max(texSz, vec2(64.0));
  float halfTexU = 0.5 * px.x;
  float halfTexV = 0.5 * px.y;
  float minU = rightEye ? (0.5 + halfTexU) : halfTexU;
  float maxU = rightEye ? (1.0 - halfTexU) : (0.5 - halfTexU);
  float uSample = rightEye
    ? clamp(0.5 + sx * 0.5, minU, maxU)
    : clamp(sx * 0.5, minU, maxU);
  vec2 uv0 = vec2(uSample, clamp(sy, halfTexV, 1.0 - halfTexV));
  vec4 s0 = texture(uStereoTex, uv0);
  vec3 c0 = s0.rgb;
  // Pass 3 UI panels (Dock/Drawer/Reticle) encode an explicit UI mask into rtStereo.a via
  // separate alpha blending (dstA *= 1 - srcA), so SBS_DISTORT_FS can skip FXAA text-smudging
  // and apply crisp text-preserving sharpening exclusively on 3D UI typography!
  // When uPreserveAlpha > 0.5 (Native Metal EDR room cutout), preserve exact premultiplied alpha!
  float uiMask = 1.0 - smoothstep(0.20, 0.85, s0.a);
  if (uPreserveAlpha > 0.5) uiMask = 0.0;

  if (uPreserveAlpha < 0.5 && (uFxaa > 0.5 || uSharpen > 0.005 || uiMask > 0.05)) {
    vec2 uvL = vec2(max(minU, uv0.x - px.x), uv0.y);
    vec2 uvR = vec2(min(maxU, uv0.x + px.x), uv0.y);
    vec2 uvU = vec2(uv0.x, min(1.0 - halfTexV, uv0.y + px.y));
    vec2 uvD = vec2(uv0.x, max(halfTexV, uv0.y - px.y));
    vec3 cL = texture(uStereoTex, uvL).rgb;
    vec3 cR = texture(uStereoTex, uvR).rgb;
    vec3 cU = texture(uStereoTex, uvU).rgb;
    vec3 cD = texture(uStereoTex, uvD).rgb;

    float fxaaBlend = 0.0;
    if (uFxaa > 0.5 && uiMask < 0.85) {
      float lM = sbsLuma(c0);
      float lL = sbsLuma(cL);
      float lR = sbsLuma(cR);
      float lU = sbsLuma(cU);
      float lD = sbsLuma(cD);
      float lMin = min(lM, min(min(lL, lR), min(lU, lD)));
      float lMax = max(lM, max(max(lL, lR), max(lU, lD)));
      float lRange = lMax - lMin;
      float edgeThresh = max(0.055, lMax * 0.125);
      // Fast-skip ~80% flat pixels; run directional FXAA 3.11-Lite ONLY on non-UI 3D geometric edges!
      if (lRange > edgeThresh) {
        vec3 cNW = texture(uStereoTex, vec2(uvL.x, uvU.y)).rgb;
        vec3 cNE = texture(uStereoTex, vec2(uvR.x, uvU.y)).rgb;
        vec3 cSW = texture(uStereoTex, vec2(uvL.x, uvD.y)).rgb;
        vec3 cSE = texture(uStereoTex, vec2(uvR.x, uvD.y)).rgb;
        float lNW = sbsLuma(cNW);
        float lNE = sbsLuma(cNE);
        float lSW = sbsLuma(cSW);
        float lSE = sbsLuma(cSE);
        float lDiagMin = min(lMin, min(min(lNW, lNE), min(lSW, lSE)));
        float lDiagMax = max(lMax, max(max(lNW, lNE), max(lSW, lSE)));

        vec2 dir = vec2(
          -((lNW + lNE) - (lSW + lSE)),
           ((lNW + lSW) - (lNE + lSE))
        );
        float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 1.0 / 64.0);
        float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
        dir = clamp(dir * rcpDirMin, vec2(-4.0), vec2(4.0)) * px;

        vec2 uvA1 = vec2(clamp(uv0.x - dir.x * (1.0 / 6.0), minU, maxU), clamp(uv0.y - dir.y * (1.0 / 6.0), halfTexV, 1.0 - halfTexV));
        vec2 uvA2 = vec2(clamp(uv0.x + dir.x * (1.0 / 6.0), minU, maxU), clamp(uv0.y + dir.y * (1.0 / 6.0), halfTexV, 1.0 - halfTexV));
        vec3 rgbA = 0.5 * (texture(uStereoTex, uvA1).rgb + texture(uStereoTex, uvA2).rgb);

        vec2 uvB1 = vec2(clamp(uv0.x - dir.x * 0.5, minU, maxU), clamp(uv0.y - dir.y * 0.5, halfTexV, 1.0 - halfTexV));
        vec2 uvB2 = vec2(clamp(uv0.x + dir.x * 0.5, minU, maxU), clamp(uv0.y + dir.y * 0.5, halfTexV, 1.0 - halfTexV));
        vec3 rgbB = rgbA * 0.5 + 0.25 * (texture(uStereoTex, uvB1).rgb + texture(uStereoTex, uvB2).rgb);

        float lB = sbsLuma(rgbB);
        vec3 fxaaCol = (lB < lDiagMin || lB > lDiagMax) ? rgbA : rgbB;
        fxaaBlend = smoothstep(edgeThresh, edgeThresh * 2.2, lRange) * 0.85 * (1.0 - uiMask);
        c0 = mix(c0, fxaaCol, fxaaBlend);
      }
    }

    // Edge-aware CAS-Lite: preserves unclamped >1.0 HDR specular headroom when uHdrPackHlg is active!
    float worldSharpen = uSharpen * (1.0 - fxaaBlend * 0.85);
    float effSharpen = mix(worldSharpen, max(uSharpen, 0.56), uiMask);
    if (effSharpen > 0.005) {
      float peakScale = uHdrPackHlg > 0.5 ? max(2.2, uHdrPeakRatio) : 1.0;
      vec3 mn = min(c0, min(min(cL, cR), min(cU, cD)));
      vec3 mx = max(c0, max(max(cL, cR), max(cU, cD)));
      vec3 amp = clamp(min(max(mn, vec3(0.0)), peakScale - mx) / max(mx, vec3(0.008)), 0.0, 1.0);
      vec3 w = -sqrt(amp) * (effSharpen * 0.24);
      vec3 sharpened = (c0 + (cL + cR + cU + cD) * w) / max(vec3(0.25), 1.0 + 4.0 * w);
      c0 = uHdrPackHlg > 0.5 ? clamp(sharpened, vec3(-0.5), vec3(peakScale)) : clamp(sharpened, 0.0, 1.0);
    }
  }
  // Lateral colour of a single PMMA box lens: blue is magnified more than green, red less, so blue is drawn
  // slightly smaller and red slightly larger around the lens centre. Uses offsets so sharpening/FXAA is kept.
  if (uChroma > 0.001) {
    vec2 toC = vec2((sx - centerX) * 0.5, sy - 0.5);
    vec2 uvRed = clamp(uv0 - toC * (0.0045 * uChroma), vec2(minU, halfTexV), vec2(maxU, 1.0 - halfTexV));
    vec2 uvBlu = clamp(uv0 + toC * (0.0075 * uChroma), vec2(minU, halfTexV), vec2(maxU, 1.0 - halfTexV));
    c0.r = max(0.0, c0.r + texture(uStereoTex, uvRed).r - s0.r);
    c0.b = max(0.0, c0.b + texture(uStereoTex, uvBlu).b - s0.b);
  }

  vec3 finalRgb = c0 * edge;
  if (uHdrPackHlg > 0.5) {
    finalRgb = hdrPackHlgDisplayP3(finalRgb, uHdrPeakRatio, gl_FragCoord.xy);
  }
  float finalAlpha = uPreserveAlpha > 0.5 ? (s0.a * edge) : 1.0;
  outColor = vec4(finalRgb, finalAlpha);
}
`;

function makeRT(w, h, withDepth = true, withMipmaps = false, anisotropy = 1, withStencil = false, samples = 0, useHalfFloat = false) {
  const opts = {
    minFilter: withMipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    type: useHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
    depthBuffer: withDepth,
    stencilBuffer: Boolean(withStencil),
    generateMipmaps: withMipmaps,
  };
  if (samples > 0) {
    opts.samples = samples;
  }
  const rt = new THREE.WebGLRenderTarget(w, h, opts);
  if (anisotropy > 1) {
    rt.texture.anisotropy = anisotropy;
  }
  return rt;
}

function sdRoundRectJs(px, py, cx, cy, hw, hh, r) {
  const cr = Math.min(r, Math.min(hw, hh));
  const qx = Math.abs(px - cx) - (hw - cr);
  const qy = Math.abs(py - cy) - (hh - cr);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - cr;
}

/**
 * Builds the aspect-accurate True 3D Architectural Recessed Spatial Window Portal geometries:
 * - `outerHousingGeom` / `outerLineGeom`: solid matte architectural window casing + deep outer box
 * - `stencilApertureGeom`: exact rounded-rect portal opening mask at front lip (`z = +0.008 m`)
 * - `innerRevealGeom` / `innerLineGeom`: true 3D recessed inner jambs/sill/lintel walls extending
 *   `revealDepthM` deep behind the glass with `5°` architectural splay (rendered inside `stencil == 1`
 *   with hardware depth write so they physically occlude & frame the live 3D LDI3 room!)
 * - `backPanelGeom`: solid frosted-obsidian rear architectural backing panel
 */
function buildArchitecturalPortalWindowGeometries(halfW, halfH, cornerRadiusM, revealDepthM, splayDeg = 5.0) {
  const hw = Math.max(0.10, halfW);
  const hh = Math.max(0.10, halfH);
  // Apple Vision generous rounded-corner spatial window curvature (smooth 8-segment corner arcs)
  const crAperture = Math.max(0.014, Math.min(cornerRadiusM * 1.12, 0.046, Math.min(hw, hh) * 0.20));
  // Strictly thin floating glass bezel (ZERO deep -Z tunnel -> mathematically 0% 穿模!)
  const revealDepth = 0.008;
  const splayOff = revealDepth * Math.tan((splayDeg * Math.PI) / 180.0);

  const makeRing = (pad, crVal) => {
    const rx = hw + pad;
    const ry = hh + pad;
    const cr = Math.max(0.005, Math.min(crVal, Math.min(rx, ry) * 0.42));
    const defs = [
      [rx - cr, ry - cr, 0, Math.PI * 0.5],
      [-(rx - cr), ry - cr, Math.PI * 0.5, Math.PI],
      [-(rx - cr), -(ry - cr), Math.PI, Math.PI * 1.5],
      [rx - cr, -(ry - cr), Math.PI * 1.5, Math.PI * 2.0],
    ];
    const pts = [];
    const segs = 8;
    for (const [cx, cy, a0, a1] of defs) {
      for (let s = 0; s <= segs; s++) {
        const a = a0 + ((a1 - a0) * s) / segs;
        const nx = Math.cos(a);
        const ny = Math.sin(a);
        pts.push([cx + nx * cr, cy + ny * cr, nx, ny]);
      }
    }
    return pts;
  };

  const apRing = makeRing(0.0, crAperture);
  const bevelRing = makeRing(0.009, crAperture + 0.005);
  const outerRing = makeRing(0.025, crAperture + 0.012);
  const rearOuterRing = makeRing(0.022, crAperture + 0.010);
  const rearInnerRing = makeRing(splayOff, crAperture + splayOff * 0.4);
  const nCount = apRing.length;

  const zAp = 0.0;
  const zBevel = 0.0075;
  const zOuterF = 0.003;
  const zBack = -revealDepth;

  // Helper: distance to closest 90-degree architectural corner for corner crease AO
  const cornerProximity = (x, y) => {
    const d0 = Math.hypot(x - hw, y - hh);
    const d1 = Math.hypot(x + hw, y - hh);
    const d2 = Math.hypot(x + hw, y + hh);
    const d3 = Math.hypot(x - hw, y + hh);
    const minD = Math.min(d0, d1, d2, d3);
    return Math.exp(-minD / 0.055);
  };

  // --- 1. Sleek Apple Vision Liquid-Glass Floating Bezel (drawn ONLY when boxFrame=true, strictly outside aperture!) ---
  const oPos = [];
  const oNorm = [];
  const oCol = [];
  const pushOuterQuad = (p0, n0, c0, p1, n1, c1, p2, n2, c2, p3, n3, c3) => {
    const verts = [
      [p0, n0, c0], [p1, n1, c1], [p2, n2, c2],
      [p0, n0, c0], [p2, n2, c2], [p3, n3, c3],
    ];
    for (const [p, n, c] of verts) {
      oPos.push(p[0], p[1], p[2]);
      oNorm.push(n[0], n[1], n[2]);
      oCol.push(c[0], c[1], c[2], c[3]);
    }
  };

  const cInnerChamfer = [0.76, 0.80, 0.86, 1.0];
  const cFaceBronze = [0.58, 0.62, 0.68, 1.0];
  const cFaceOuter = [0.36, 0.40, 0.46, 1.0];
  const cSideFront = [0.42, 0.46, 0.52, 1.0];
  const cSideRear = [0.20, 0.24, 0.30, 1.0];

  for (let i = 0; i < nCount; i++) {
    const j = (i + 1) % nCount;
    const apA = apRing[i]; const apB = apRing[j];
    const bvA = bevelRing[i]; const bvB = bevelRing[j];
    const ouA = outerRing[i]; const ouB = outerRing[j];
    const roA = rearOuterRing[i]; const roB = rearOuterRing[j];

    const dx = ouB[0] - ouA[0];
    const dy = ouB[1] - ouA[1];
    const segLen = Math.hypot(dx, dy);
    const segOutX = segLen > 1e-5 ? dy / segLen : ouA[2];
    const segOutY = segLen > 1e-5 ? -dx / segLen : ouA[3];

    // 1a. Sculpted inner chamfer rising from aperture lip to casing ridge
    const nCham = [-segOutX * 0.42, -segOutY * 0.42, 0.907];
    pushOuterQuad(
      [apA[0], apA[1], zAp], nCham, cInnerChamfer,
      [apB[0], apB[1], zAp], nCham, cInnerChamfer,
      [bvB[0], bvB[1], zBevel], nCham, cFaceBronze,
      [bvA[0], bvA[1], zBevel], nCham, cFaceBronze
    );

    // 1b. Main flat architectural face casing
    const nFace = [segOutX * 0.18, segOutY * 0.18, 0.983];
    pushOuterQuad(
      [bvA[0], bvA[1], zBevel], nFace, cFaceBronze,
      [bvB[0], bvB[1], zBevel], nFace, cFaceBronze,
      [ouB[0], ouB[1], zOuterF], nFace, cFaceOuter,
      [ouA[0], ouA[1], zOuterF], nFace, cFaceOuter
    );

    // 1c. Solid extruded 3D exterior window-box sidewall receding -revealDepth into -Z
    const nOut = [segOutX, segOutY, 0.0];
    pushOuterQuad(
      [ouA[0], ouA[1], zOuterF], nOut, cSideFront,
      [ouB[0], ouB[1], zOuterF], nOut, cSideFront,
      [roB[0], roB[1], zBack], nOut, cSideRear,
      [roA[0], roA[1], zBack], nOut, cSideRear
    );
  }

  const outerHousingGeom = new THREE.BufferGeometry();
  outerHousingGeom.setAttribute('position', new THREE.Float32BufferAttribute(oPos, 3));
  outerHousingGeom.setAttribute('normal', new THREE.Float32BufferAttribute(oNorm, 3));
  outerHousingGeom.setAttribute('color', new THREE.Float32BufferAttribute(oCol, 4));

  // Crisp subtle outer architectural trim lines
  const olPos = [];
  const olCol = [];
  const pushSeg = (arrP, arrC, a, ca, b, cb) => {
    arrP.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    arrC.push(ca[0], ca[1], ca[2], ca[3], cb[0], cb[1], cb[2], cb[3]);
  };
  const cTrimFront = [0.76, 0.72, 0.66, 0.42];
  const cTrimRear = [0.28, 0.34, 0.42, 0.25];
  for (let i = 0; i < nCount; i++) {
    const j = (i + 1) % nCount;
    pushSeg(olPos, olCol,
      [bevelRing[i][0], bevelRing[i][1], zBevel + 0.0008], cTrimFront,
      [bevelRing[j][0], bevelRing[j][1], zBevel + 0.0008], cTrimFront
    );
    pushSeg(olPos, olCol,
      [rearOuterRing[i][0], rearOuterRing[i][1], zBack], cTrimRear,
      [rearOuterRing[j][0], rearOuterRing[j][1], zBack], cTrimRear
    );
  }
  const outerLineGeom = new THREE.BufferGeometry();
  outerLineGeom.setAttribute('position', new THREE.Float32BufferAttribute(olPos, 3));
  outerLineGeom.setAttribute('color', new THREE.Float32BufferAttribute(olCol, 4));

  // --- 2. Stencil Aperture Mask (exact rounded-rect opening at z = zAp) ---
  const stPos = [];
  for (let i = 0; i < nCount; i++) {
    const j = (i + 1) % nCount;
    stPos.push(
      0, 0, zAp,
      apRing[i][0], apRing[i][1], zAp,
      apRing[j][0], apRing[j][1], zAp
    );
  }
  const stencilApertureGeom = new THREE.BufferGeometry();
  stencilApertureGeom.setAttribute('position', new THREE.Float32BufferAttribute(stPos, 3));

  // --- 3. Solid Frosted-Obsidian Rear Backing Panel (at z = zBack facing -Z, plus thin fallback panel) ---
  const bpPos = [];
  for (let i = 0; i < nCount; i++) {
    const j = (i + 1) % nCount;
    // CW winding when viewed from +Z => CCW front-facing when viewed from -Z behind the window!
    bpPos.push(
      0, 0, zBack,
      rearOuterRing[j][0], rearOuterRing[j][1], zBack,
      rearOuterRing[i][0], rearOuterRing[i][1], zBack
    );
  }
  const backPanelGeom = new THREE.BufferGeometry();
  backPanelGeom.setAttribute('position', new THREE.Float32BufferAttribute(bpPos, 3));

  const bpThinPos = [];
  for (let i = 0; i < nCount; i++) {
    const j = (i + 1) % nCount;
    bpThinPos.push(
      0, 0, -0.003,
      apRing[j][0], apRing[j][1], -0.003,
      apRing[i][0], apRing[i][1], -0.003
    );
  }
  const backPanelThinGeom = new THREE.BufferGeometry();
  backPanelThinGeom.setAttribute('position', new THREE.Float32BufferAttribute(bpThinPos, 3));

  // --- 4. TRUE 3D Inner Recessed Architectural Window Embrasure (sill, lintel, left & right jamb walls) ---
  // Rendered inside stencil == 1 with hardware depthWrite = true so L0 & L1 depth-test against it!
  const rPos = [];
  const rNorm = [];
  const rInfo = [];
  const zSteps = 6; // Subdivide depth smoothly for crisp perspective & corner AO interpolation
  const splaySin = Math.sin((splayDeg * Math.PI) / 180.0);
  const splayCos = Math.cos((splayDeg * Math.PI) / 180.0);

  for (let i = 0; i < nCount; i++) {
    const j = (i + 1) % nCount;
    const fA = apRing[i]; const fB = apRing[j];
    const bA = rearInnerRing[i]; const bB = rearInnerRing[j];

    const dx = fB[0] - fA[0];
    const dy = fB[1] - fA[1];
    const segLen = Math.hypot(dx, dy);
    // Inward normal pointing INTO the window opening
    const inX = segLen > 1e-5 ? -dy / segLen : -fA[2];
    const inY = segLen > 1e-5 ? dx / segLen : -fA[3];
    // Tilted slightly toward +Z due to 5° outward architectural splay
    const nIn = [inX * splayCos, inY * splayCos, splaySin];
    const cProxA = cornerProximity(fA[0], fA[1]);
    const cProxB = cornerProximity(fB[0], fB[1]);

    for (let s = 0; s < zSteps; s++) {
      const t0 = s / zSteps;
      const t1 = (s + 1) / zSteps;
      const z0 = zAp + (zBack - zAp) * t0;
      const z1 = zAp + (zBack - zAp) * t1;
      const p00 = [fA[0] + (bA[0] - fA[0]) * t0, fA[1] + (bA[1] - fA[1]) * t0, z0];
      const p10 = [fB[0] + (bB[0] - fB[0]) * t0, fB[1] + (bB[1] - fB[1]) * t0, z0];
      const p11 = [fB[0] + (bB[0] - fB[0]) * t1, fB[1] + (bB[1] - fB[1]) * t1, z1];
      const p01 = [fA[0] + (bA[0] - fA[0]) * t1, fA[1] + (bA[1] - fA[1]) * t1, z1];

      const verts = [
        [p00, t0, cProxA], [p01, t1, cProxA], [p11, t1, cProxB],
        [p00, t0, cProxA], [p11, t1, cProxB], [p10, t0, cProxB],
      ];
      for (const [p, tt, cp] of verts) {
        rPos.push(p[0], p[1], p[2]);
        rNorm.push(nIn[0], nIn[1], nIn[2]);
        rInfo.push(tt, cp, 0.0, i / nCount);
      }
    }
  }
  const innerRevealGeom = new THREE.BufferGeometry();
  innerRevealGeom.setAttribute('position', new THREE.Float32BufferAttribute(rPos, 3));
  innerRevealGeom.setAttribute('normal', new THREE.Float32BufferAttribute(rNorm, 3));
  innerRevealGeom.setAttribute('aRevealInfo', new THREE.Float32BufferAttribute(rInfo, 4));

  // Subtle architectural inner corner depth seams (only along the 4 corner arcs, inside stencil == 1)
  const ilPos = [];
  const ilCol = [];
  const cSeamF = [0.16, 0.14, 0.12, 0.32];
  const cSeamB = [0.06, 0.06, 0.07, 0.16];
  // 4 architectural corner crease lines (midpoint of each corner arc)
  const cornerMidIndices = [2, 8, 14, 20];
  for (const idx of cornerMidIndices) {
    const k = idx % nCount;
    pushSeg(ilPos, ilCol,
      [apRing[k][0] * 0.998, apRing[k][1] * 0.998, zAp - 0.002], cSeamF,
      [rearInnerRing[k][0] * 0.998, rearInnerRing[k][1] * 0.998, zBack], cSeamB
    );
  }
  const innerLineGeom = new THREE.BufferGeometry();
  innerLineGeom.setAttribute('position', new THREE.Float32BufferAttribute(ilPos, 3));
  innerLineGeom.setAttribute('color', new THREE.Float32BufferAttribute(ilCol, 4));

  return {
    outerHousingGeom,
    outerLineGeom,
    stencilApertureGeom,
    backPanelGeom,
    backPanelThinGeom,
    innerRevealGeom,
    innerLineGeom,
    portalCornerR: crAperture,
    revealDepth,
  };
}

function buildRecessedBoxFrameGroup() {
  const group = new THREE.Group();
  const initGeoms = buildArchitecturalPortalWindowGeometries(0.33, 0.60, 0.026, 0.185, 5.0);

  const housingMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: `
      precision highp float;
      in vec4 color;
      out vec4 vColor;
      out vec3 vNormalW;
      out vec3 vWorldPos;
      void main() {
        vColor = color;
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      precision highp float;
      in vec4 vColor;
      in vec3 vNormalW;
      in vec3 vWorldPos;
      uniform vec3 uEyeWorldPos;
      uniform float uDaylightMode;
      out vec4 outColor;
      void main() {
        vec3 n = normalize(vNormalW);
        vec3 v = normalize(uEyeWorldPos - vWorldPos);
        vec3 l = normalize(vec3(0.32, 0.78, 0.54));
        float ndl = 0.42 + 0.58 * max(dot(n, l), 0.0);
        float hemi = 0.5 + 0.5 * n.y;
        vec3 envFill = mix(vec3(0.14, 0.16, 0.20), vec3(0.36, 0.40, 0.46), hemi * uDaylightMode);
        vec3 h = normalize(l + v);
        float spec = pow(max(dot(n, h), 0.0), 28.0) * (0.14 + 0.14 * uDaylightMode);
        float fres = pow(1.0 - clamp(abs(dot(n, v)), 0.0, 1.0), 2.8) * 0.12;
        vec3 rgb = vColor.rgb * (ndl * (0.68 + 0.36 * uDaylightMode) + envFill * 0.45) + vec3(0.92, 0.88, 0.82) * (spec + fres);
        outColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
      }
    `,
    uniforms: {
      uEyeWorldPos: { value: new THREE.Vector3(0, 0, 0) },
      uDaylightMode: { value: 1.0 },
    },
    side: THREE.DoubleSide,
    transparent: false,
    depthTest: true,
    depthWrite: true,
  });

  const lineMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: `
      precision highp float;
      in vec4 color;
      out vec4 vColor;
      void main() {
        vColor = color;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      precision highp float;
      in vec4 vColor;
      out vec4 outColor;
      void main() {
        outColor = vec4(vColor.rgb * vColor.a, vColor.a);
      }
    `,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
  });

  const housingMesh = new THREE.Mesh(initGeoms.outerHousingGeom, housingMat);
  housingMesh.renderOrder = 8;
  group.add(housingMesh);

  const lineMesh = new THREE.LineSegments(initGeoms.outerLineGeom, lineMat);
  lineMesh.renderOrder = 9;
  group.add(lineMesh);

  return {
    group,
    boxMat: housingMat,
    housingMesh,
    lineMesh,
    initGeoms,
    disposables: [housingMat, lineMat],
  };
}

export function isNativeSpatialShellHost(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return false;
  if (win.webkit?.messageHandlers?.bridge) return true;
  const cap = win.Capacitor;
  if (cap && typeof cap === 'object') {
    const plat = typeof cap.getPlatform === 'function' ? String(cap.getPlatform() || '').toLowerCase() : '';
    const isNativePlat = typeof cap.isNativePlatform === 'function'
      ? Boolean(cap.isNativePlatform())
      : (plat === 'ios' || plat === 'android');
    if (isNativePlat && (plat === 'ios' || plat === 'android' || !plat)) {
      if (cap.Plugins?.SpatialDisplay && typeof cap.Plugins.SpatialDisplay.configureNativePlayer === 'function') {
        return true;
      }
    }
  }
  if (win.__QIYU_NATIVE__ && win.Capacitor?.Plugins?.SpatialDisplay && typeof win.Capacitor.Plugins.SpatialDisplay.configureNativePlayer === 'function') {
    return true;
  }
  return false;
}

export class VisionWindowRenderer {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.featherOverride = opts.featherOverride ?? null;
    this.captureMode = Boolean(opts.captureMode);
    this.viewMode = opts.viewMode === 'sbs' ? 'sbs' : 'mono';
    this.vrCalib = { ...DEFAULT_VR_CALIB, ...(opts.vrCalib || {}) };
    this._vrCalibExplicit = {
      windowDistM: Boolean(opts.vrCalibExplicit?.windowDistM),
      windowScale: Boolean(opts.vrCalibExplicit?.windowScale),
    };
    this.displayMetrics = null;

    const isQiyuBoot = Boolean(
      opts.isQiyu || (typeof globalThis !== 'undefined' && globalThis.__QIYU_NATIVE__)
    );
    const isNativeOverlayCapable = Boolean(
      isQiyuBoot ||
      (typeof window !== 'undefined' && (
        window.Capacitor?.isNativePlatform?.() ||
        window.Capacitor?.Plugins?.SpatialDisplay ||
        /iPhone|iPad|iPod/i.test(navigator?.userAgent || '')
      ))
    );
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      // On standalone VR headsets (Qiyu) that render SBS through rtStereo + fullscreen barrel distortion,
      // default backbuffer MSAA is wasted bandwidth on a 2-triangle quad; keep MSAA on desktop/mono live paths.
      antialias: !this.captureMode && !isQiyuBoot,
      powerPreference: 'high-performance',
      // Only preserve drawing buffer in captureMode (on mobile Adreno/Mali GPUs, preserveDrawingBuffer=true
      // forces a costly full-screen tile resolve/copy every frame and cuts FPS in half!).
      preserveDrawingBuffer: this.captureMode,
      // Keep alpha channel on Capacitor/native shells (iOS Metal, Android GLES, Qiyu) so transparent WebView
      // overlays (`vrBoxUi`) composite cleanly over the opaque native surface without a black backdrop!
      alpha: isNativeOverlayCapable && !this.captureMode,
      stencil: true,
    });
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.autoClear = false;
    this.renderer.shadowMap.enabled = false;
    const glCtxInit = this.renderer.getContext();
    this._hasMultisampledRTT = Boolean(this.renderer.extensions?.has?.('WEBGL_multisampled_render_to_texture'));
    this._hasHalfFloatRt = Boolean(
      glCtxInit && (glCtxInit.getExtension('EXT_color_buffer_float') || glCtxInit.getExtension('EXT_color_buffer_half_float'))
    );
    this._rtStereoSamples = 0;
    this._rtStereoHalfFloat = false;
    this._hdrMonoRt = null;
    this._hdrMonoRtW = 0;
    this._hdrMonoRtH = 0;
    this._overrideTier = opts.overrideTier || null;
    this.deviceTier = detectDeviceTier({
      gl: glCtxInit,
      overrideTier: this._overrideTier,
      captureMode: this.captureMode,
    });
    this._lastGlowMs = 0;
    this._hdrRenderMode = 0;
    this._hdrEdrPeak = 1.0;
    this._hdrEdrActive = false;
    this._hdrSceneHiSmooth = 0.95;
    this._hdrSceneMidSmooth = 0.22;
    this._hdrSceneMeterInit = false;
    this._lastHdrMeterMs = 0;
    this._hdrMeterCanvas = null;
    this._hdrMeterCtx = null;
    this.video = null;
    this._lastRealRoomScaleAdj = null;
    this._videoLightProbeCanvas = null;
    this._videoLightProbeCtx = null;
    this._videoLightProbeLastMs = 0;
    this._videoLightProbeInit = false;
    this._videoProbeTint = new THREE.Vector3(1.0, 1.0, 1.0);
    this._videoProbeLuma = 0.35;
    this._hdrHarmonyScratch = {
      hdrActive: false,
      edrPeak: 1.0,
      videoTint: this._videoProbeTint,
      videoLuma: 0.35,
      userBright: 0.0,
      winCenterW: null,
      scRgbOutput: false,
    };
    this._hdrTuning = {
      autoAmbient: false,
      brightness: 0.0,
      contrast: 0.0,
      shadowLift: 0.0,
      peakStrength: 0.95,
    };
    this._nativeHdrMetalActive = false;
    this._nativeHdr3dgsActive = false;
    this._nativePlayerV2Active = false;
    this._nativeVrOverlayActive = false;
    this._videoBgRemoved = false;
    this._nativeV2OverlayCleared = false;
    this._lastNativeHdrFrameState = null;
    this.hdrEdrPresenter = this.captureMode ? null : new HdrEdrPresenter(canvas);
    this._currentVideoTimeSec = 0;
    this._shotZfgSmooth = null;
    this._shotZbgSmooth = null;
    this._shotFgFracSmooth = null;
    this._shotConeDegSmooth = null;
    this._activeShotId = null;

    // 1. LDI3 Micro-6DoF Interior Portal Scene (offscreen Kooima camera for capture/coverage diagnostics)
    this.ldiScene = new THREE.Scene();
    this.scene = this.ldiScene; // alias for compatibility
    this.ldiCamera = new THREE.PerspectiveCamera(50, 9 / 16, 0.05, 60.0);
    this.camera = this.ldiCamera;
    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    const maxAniso = Math.min(4, this.renderer.capabilities?.getMaxAnisotropy?.() || 1);
    this.rtScene = makeRT(64, 64, true, true, maxAniso);
    this.rtSceneRight = makeRT(64, 64, true, true, maxAniso);
    this.rtCov = makeRT(64, 64, true, false, 1);
    this.rtGlow = makeRT(32, 32, false, false, 1);
    this.rtGlowBlur = makeRT(32, 32, false, false, 1);
    this.rtStereo = null;
    this._stereoRtW = 0;
    this._stereoRtH = 0;
    this.rtW = 64;
    this.rtH = 64;
    this.covBuf = new Uint8Array(64 * 64 * 4);

    // 2. Fullscreen Quad Passes (Glow 32x32 2-pass separable Gaussian blur + Optional SBS Barrel Distortion)
    const quad = new THREE.PlaneGeometry(2, 2);
    this.quadGeom = quad;

    this.glowMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_QUAD_VS,
      fragmentShader: VISION_GLOW_FS,
      uniforms: {
        uSrc: { value: this.rtScene.texture },
        uSrcRect: { value: new THREE.Vector4(0, 0, 1, 1) },
      },
      depthTest: false,
      depthWrite: false,
    });
    this.glowScene = new THREE.Scene();
    this.glowScene.add(new THREE.Mesh(quad, this.glowMat));

    this.glowBlurMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_QUAD_VS,
      fragmentShader: VISION_GLOW_BLUR_FS,
      uniforms: {
        uSrc: { value: this.rtGlow.texture },
        uDir: { value: new THREE.Vector2(1, 0) },
      },
      depthTest: false,
      depthWrite: false,
    });
    this.glowBlurScene = new THREE.Scene();
    this.glowBlurScene.add(new THREE.Mesh(quad, this.glowBlurMat));

    this.distortMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_QUAD_VS,
      fragmentShader: SBS_DISTORT_FS,
      uniforms: {
        uStereoTex: { value: null },
        uK: { value: new THREE.Vector2(0, 0) },
        uLensShiftX: { value: 0 },
        uEyeAspect: { value: 1 },
        uDistortZoom: { value: 1 },
        uChroma: { value: 0 },
        uSharpen: { value: this.captureMode ? 0.0 : 0.18 },
        uFxaa: { value: 0.0 },
        uHdrPackHlg: { value: 0.0 },
        uHdrPeakRatio: { value: 3.5 },
        uPreserveAlpha: { value: 0.0 },
      },
      depthTest: false,
      depthWrite: false,
    });
    this.distortScene = new THREE.Scene();
    this.distortScene.add(new THREE.Mesh(quad, this.distortMat));

    this.hdrMonoPackMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_QUAD_VS,
      fragmentShader: HDR_MONO_PACK_FS,
      uniforms: {
        uSrc: { value: null },
        uHdrPeakRatio: { value: 3.5 },
      },
      depthTest: false,
      depthWrite: false,
    });
    this.hdrMonoPackScene = new THREE.Scene();
    this.hdrMonoPackScene.add(new THREE.Mesh(quad, this.hdrMonoPackMat));

    // 3. Complete 3D Virtual 6DoF World Scene (Apple Vision Environment + Architectural Spatial Window)
    this.worldScene = new THREE.Scene();
    this.worldCamera = new THREE.PerspectiveCamera(60, 16 / 9, 0.04, 80.0);
    this._sbsCamL = new THREE.PerspectiveCamera(60, 1.0, 0.04, 80.0);
    this._sbsCamR = new THREE.PerspectiveCamera(60, 1.0, 0.04, 80.0);

    const uiMaxAniso = Math.min(8, this.renderer.capabilities?.getMaxAnisotropy?.() || 1);
    this._uiMaxAniso = uiMaxAniso;
    const initialExternalGpuManaged = Boolean(
      !this.captureMode &&
      (opts.externalGpuManaged !== undefined ? opts.externalGpuManaged : isNativeSpatialShellHost())
    );
    this.spatialEnv = new VisionSpatialEnvironment(this.rtGlow.texture, {
      onAssetLoaded: opts.onEnvAssetLoaded,
      remoteServerResolver: opts.remoteServerResolver,
      deferRoomAssetLoad: Boolean(opts.deferRoomAssetLoad),
      externalGpuManaged: initialExternalGpuManaged,
      initialEnvId: opts.initialEnvId,
      autoLoadManifest: opts.autoLoadManifest,
      cacheStorage: opts.cacheStorage,
      mobilePerf: isMobilePerfTier(this.deviceTier),
      maxAnisotropy: uiMaxAniso,
      resourceBudget: this.deviceTier?.resourceBudget || null,
    });
    if (initialExternalGpuManaged && typeof this.spatialEnv.setExternalGpuManaged === 'function') {
      this.spatialEnv.setExternalGpuManaged(true);
    }
    this.worldScene.add(this.spatialEnv);
    this._lastAirWallState = { clamped: false, intensity: 0, wall: null, distToWallM: Infinity, pos: [0, 0, 0] };

    // Multi-Digital-Human PBR Scene (coexists with 1 Spatial Video in Mono & VR SBS modes!)
    this.avatarScene = new THREE.Scene();
    this.avatarShadowGroup = new THREE.Group();
    this.avatarShadowGroup.name = 'SpatialAvatarShadows';
    this.worldScene.add(this.avatarShadowGroup);
    this.avatarManager = new SpatialAvatarManager({
      avatarScene: this.avatarScene,
      shadowGroup: this.avatarShadowGroup,
      externalGpuManaged: initialExternalGpuManaged,
      onChange: opts.onAvatarsChange || null,
      onSpeechSync: opts.onAvatarSpeechSync || null,
      resolveAssetUrl: opts.avatarAssetUrlResolver || null,
    });
    this._syncAvatarRoomContext();

    this.windowGroup = new THREE.Group();
    this.windowGroup.position.set(0, 0, -1.20);
    this.worldScene.add(this.windowGroup);

    // Sculpted 3D exterior architectural window casing (solid opaque housing strictly outside aperture)
    const boxBuilt = buildRecessedBoxFrameGroup();
    this.boxFrameGroup = boxBuilt.group;
    this.boxFrameMat = boxBuilt.boxMat;
    this._boxHousingMesh = boxBuilt.housingMesh;
    this._boxLineMesh = boxBuilt.lineMesh;
    this._boxFrameGeomSig = '';
    this._boxFrameDisposables = boxBuilt.disposables;
    this.windowGroup.add(this.boxFrameGroup);

    // Solid frosted-obsidian rear backing panel (visible when walking behind the floating spatial window)
    this.backPanelMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PORTAL_BACK_VS,
      fragmentShader: PORTAL_BACK_FS,
      uniforms: {
        uApertureHalfM: { value: new THREE.Vector2(0.33, 0.60) },
        uEyeWorldPos: { value: new THREE.Vector3(0, 0, 0) },
      },
      side: THREE.FrontSide,
      transparent: false,
      depthTest: true,
      depthWrite: true,
    });
    this.backPanelMesh = new THREE.Mesh(boxBuilt.initGeoms.backPanelGeom, this.backPanelMat);
    this.backPanelMesh.renderOrder = 8;
    this.windowGroup.add(this.backPanelMesh);

    this.backPanelThinMesh = new THREE.Mesh(boxBuilt.initGeoms.backPanelThinGeom, this.backPanelMat);
    this.backPanelThinMesh.renderOrder = 8;
    this.backPanelThinMesh.visible = false;
    this.windowGroup.add(this.backPanelThinMesh);

    // Legacy 2D-quad portal mesh (kept strictly for captureMode=1 Mono E2E PSNR contract)
    this.portalGeom = new THREE.PlaneGeometry(2, 2);
    this.portalMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: WORLD_WINDOW_PORTAL_VS,
      fragmentShader: WORLD_WINDOW_PORTAL_FS,
      uniforms: {
        uSrc: { value: this.rtScene.texture },
        uGlowTex: { value: this.rtGlow.texture },
        uQuadHalfM: { value: new THREE.Vector2(0.45, 0.65) },
        uApertureHalfM: { value: new THREE.Vector2(0.28, 0.48) },
        uCornerRadiusM: { value: 0.022 },
        uFeatherM: { value: 0.016 },
        uGlowOutwardM: { value: 0.044 },
        uGlowIntensity: { value: 0.18 },
        uRimStrength: { value: 0.85 },
        uSharpenStrength: { value: 0.0 },
        uDaylightMode: { value: 0.0 },
        uEyeWorldPos: { value: new THREE.Vector3(0, 0, 0) },
      },
      side: THREE.DoubleSide,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.windowMesh = new THREE.Mesh(this.portalGeom, this.portalMat);
    this.windowMesh.renderOrder = 10;
    this.windowGroup.add(this.windowMesh);

    // Clean outer-lip optical rim & grounding shadow for direct 3D stencil portal mode
    this.portalRimMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PORTAL_RIM_VS,
      fragmentShader: PORTAL_RIM_FS,
      uniforms: {
        uGlowTex: { value: this.rtGlow.texture },
        uQuadHalfM: { value: new THREE.Vector2(0.45, 0.65) },
        uApertureHalfM: { value: new THREE.Vector2(0.33, 0.60) },
        uCornerRadiusM: { value: 0.032 },
        uGlowOutwardM: { value: 0.044 },
        uGlowIntensity: { value: 0.18 },
        uDaylightMode: { value: 1.0 },
        uHasCasing: { value: 0.0 },
        uImmersiveFade: { value: 0.0 },
        uPortalOpacity: { value: 1.0 },
        uOutOfConeLevel: { value: 0.0 },
        uGuideDir: { value: new THREE.Vector2(0, 0) },
        uEyeWorldPos: { value: new THREE.Vector3(0, 0, 0) },
      },
      side: THREE.FrontSide,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.portalRimMesh = new THREE.Mesh(this.portalGeom, this.portalRimMat);
    this.portalRimMesh.position.set(0, 0, 0.0012);
    // Dedicated rim scene so outer ambient glow & directional guide arc render brightly OVER the cinema dimming veil
    this.portalRimScene = new THREE.Scene();
    this.portalRimGroup = new THREE.Group();
    this.portalRimGroup.position.set(0, 0, -1.20);
    this.portalRimGroup.add(this.portalRimMesh);
    this.portalRimScene.add(this.portalRimGroup);

    // Analytic fullscreen ray-plane + LDI3 frustum cutout scene for Native iOS 10-bit Metal EDR compositing
    this.nativeHdrCutoutMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: NATIVE_HDR_CUTOUT_VS,
      fragmentShader: NATIVE_HDR_CUTOUT_FS,
      uniforms: {
        uInvViewProj: { value: new THREE.Matrix4() },
        uEyeWorldPos: { value: new THREE.Vector3() },
        uWinCenterW: { value: new THREE.Vector3(0, 0, -1.2) },
        uWinInvRot: { value: new THREE.Matrix3() },
        uApertureHalfM: { value: new THREE.Vector2(0.33, 0.60) },
        uCornerRadiusM: { value: 0.035 },
        uFeatherM: { value: 0.036 },
        uUsePortalStencil: { value: 1.0 },
        uPortalEdgePolish: { value: 0.0 },
        uInvModelMat: { value: new THREE.Matrix4() },
        uFrustumBounds: { value: new THREE.Vector4(-0.5, 0.5, -0.5, 0.5) },
        uCutoutPlaneZ: { value: 1.5 },
        uCutoutFgPlaneZ: { value: 1.5 },
        uJambsActive: { value: 0.0 },
        uFrustumFeather: { value: 0.020 },
        uPortalOpacity: { value: 1.0 },
      },
      side: THREE.DoubleSide,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.ZeroFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.nativeHdrCutoutMesh = new THREE.Mesh(quad, this.nativeHdrCutoutMat);
    this.nativeHdrCutoutMesh.frustumCulled = false;
    this.nativeHdrCutoutGroup = new THREE.Group();
    this.nativeHdrCutoutScene = new THREE.Scene();
    this.nativeHdrCutoutScene.add(this.nativeHdrCutoutMesh);
    this._cutoutVpScratch = new THREE.Matrix4();
    this._cutoutModelScratch = new THREE.Matrix4();

    // Analytic fullscreen n=8 squircle portal cutout for Native Metal 3DGS EDR (`full` mode)
    this.bulletHdrCutoutMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: NATIVE_HDR_CUTOUT_VS,
      fragmentShader: BULLET_HDR_CUTOUT_FS,
      uniforms: {
        uClipToAnchor: { value: new THREE.Matrix4() },
        uPortalCenterLocal: { value: new THREE.Vector2(0, 0) },
        uPortalHalfLocal: { value: new THREE.Vector2(0.5, 0.35) },
        uPortalFeatherFrac: { value: 0.092 },
        uOpacity: { value: 1.0 },
      },
      side: THREE.DoubleSide,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.ZeroFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.bulletHdrCutoutMesh = new THREE.Mesh(quad, this.bulletHdrCutoutMat);
    this.bulletHdrCutoutMesh.frustumCulled = false;
    this.bulletHdrCutoutScene = new THREE.Scene();
    this.bulletHdrCutoutScene.add(this.bulletHdrCutoutMesh);
    this._btCutoutInvVpScratch = new THREE.Matrix4();
    this._btCutoutWorldToAnchorScratch = new THREE.Matrix4();
    this._btCutoutClipToAnchorScratch = new THREE.Matrix4();

    // Apple Vision Cinema Immersion Dimming Veil scene (rendered between outer 3D room & bright spatial video portal)
    this.cinemaVeilScene = new THREE.Scene();
    this.cinemaVeilMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_QUAD_VS,
      fragmentShader: CINEMA_VEIL_FS,
      uniforms: {
        uGlowTex: { value: this.rtGlow.texture },
        uAlpha: { value: 0.0 },
        uIsSbs: { value: 0.0 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.cinemaVeilMesh = new THREE.Mesh(this.quadGeom, this.cinemaVeilMat);
    this.cinemaVeilScene.add(this.cinemaVeilMesh);
    this.immersiveTheater = false;
    this._immersionFade = 0.0;
    this.humanWinMetrics = null;
    this.portalRimMesh.renderOrder = 11;

    // 4. Direct WebGL2 3D Stencil Portal Pipeline Scenes (Pass B: Stencil Mask, Pass C: Depth Clear, Pass D: 3D Portal Room)
    this.stencilMaskScene = new THREE.Scene();
    this.stencilApertureGroup = new THREE.Group();
    this.stencilApertureGroup.position.set(0, 0, -1.20);
    this.stencilMaskMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: STENCIL_MASK_VS,
      fragmentShader: STENCIL_MASK_FS,
      side: THREE.FrontSide,
      colorWrite: false,
      depthWrite: false,
      // Person-priority occlusion in BOTH BG-ON and BG-OFF (1:1 parity with iOS Metal Pass 2.8):
      // Pass B stamps stencil = 1 over overlapping foreground furniture so Pass C clears depth inside
      // the portal aperture and Pass D renders the person cleanly on top while keeping full L1/L0 self-occlusion.
      depthTest: false,
      stencilWrite: true,
      stencilRef: 1,
      stencilFunc: THREE.AlwaysStencilFunc,
      stencilFuncMask: 0xff,
      stencilWriteMask: 0xff,
      stencilFail: THREE.KeepStencilOp,
      stencilZFail: THREE.KeepStencilOp,
      stencilZPass: THREE.ReplaceStencilOp,
    });
    this.stencilApertureMesh = new THREE.Mesh(boxBuilt.initGeoms.stencilApertureGeom, this.stencilMaskMat);
    this.stencilApertureGroup.add(this.stencilApertureMesh);
    this.stencilMaskScene.add(this.stencilApertureGroup);

    this.depthClearScene = new THREE.Scene();
    this.depthClearMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: DEPTH_CLEAR_VS,
      fragmentShader: DEPTH_CLEAR_FS,
      colorWrite: false,
      depthTest: true,
      depthFunc: THREE.AlwaysDepth,
      depthWrite: true,
      stencilWrite: true,
      stencilRef: 1,
      stencilFunc: THREE.EqualStencilFunc,
      stencilFuncMask: 0xff,
      stencilWriteMask: 0x00,
      stencilFail: THREE.KeepStencilOp,
      stencilZFail: THREE.KeepStencilOp,
      stencilZPass: THREE.KeepStencilOp,
    });
    this.depthClearMesh = new THREE.Mesh(quad, this.depthClearMat);
    this.depthClearScene.add(this.depthClearMesh);

    this.portalInteriorScene = new THREE.Scene();
    this.portalWindowGroup = new THREE.Group();
    this.portalWindowGroup.position.set(0, 0, -1.20);
    this.portalInteriorScene.add(this.portalWindowGroup);

    // True 3D recessed inner window embrasure walls (sill, lintel, left & right jambs) inside stencil == 1
    this.innerRevealMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PORTAL_REVEAL_VS,
      fragmentShader: PORTAL_REVEAL_FS,
      uniforms: {
        uGlowTex: { value: this.rtGlow.texture },
        uApertureHalfM: { value: new THREE.Vector2(0.33, 0.60) },
        uEyeWorldPos: { value: new THREE.Vector3(0, 0, 0) },
        uDaylightMode: { value: 1.0 },
      },
      side: THREE.DoubleSide,
      transparent: false,
      depthTest: true,
      depthWrite: true,
      stencilWrite: true,
      stencilRef: 1,
      stencilFunc: THREE.EqualStencilFunc,
      stencilFuncMask: 0xff,
      stencilWriteMask: 0x00,
      stencilFail: THREE.KeepStencilOp,
      stencilZFail: THREE.KeepStencilOp,
      stencilZPass: THREE.KeepStencilOp,
    });
    this.innerRevealMesh = new THREE.Mesh(boxBuilt.initGeoms.innerRevealGeom, this.innerRevealMat);
    this.innerRevealMesh.renderOrder = 2;
    this.innerRevealMesh.visible = false;
    this.portalWindowGroup.add(this.innerRevealMesh);

    this.innerLineMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: `
        precision highp float;
        in vec4 color;
        out vec4 vColor;
        void main() {
          vColor = color;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        precision highp float;
        in vec4 vColor;
        out vec4 outColor;
        void main() {
          outColor = vec4(vColor.rgb * vColor.a, vColor.a);
        }
      `,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      stencilWrite: true,
      stencilRef: 1,
      stencilFunc: THREE.EqualStencilFunc,
      stencilFuncMask: 0xff,
      stencilWriteMask: 0x00,
      stencilFail: THREE.KeepStencilOp,
      stencilZFail: THREE.KeepStencilOp,
      stencilZPass: THREE.KeepStencilOp,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.innerLineMesh = new THREE.LineSegments(boxBuilt.initGeoms.innerLineGeom, this.innerLineMat);
    this.innerLineMesh.renderOrder = 3;
    this.innerLineMesh.visible = false;
    this.portalWindowGroup.add(this.innerLineMesh);

    // Apple Vision Bullet-Time High-Quality 3DGS Spatial Renderer (lazy-loads SparkJS on demand)
    this.bulletTime = new BulletTime3dgsController(this.renderer, { deviceTier: this.deviceTier });
    this._lastBulletTickMs = 0;

    // 3D world-space portal pivot for direct LDI3 rendering (matrix = M_shear * T_base)
    this.portalLdiPivot = new THREE.Group();
    this.portalLdiPivot.matrixAutoUpdate = false;
    this.portalWindowGroup.add(this.portalLdiPivot);

    // Content-frustum window reveal (see FRUSTUM_WALL_VS); `frustumWalls = false` restores the open gap for A/B.
    // `frustumWalls` keeps driving `jambsActive` (Metal walls + the HDR cutout covering the whole aperture so close-up
    // L1 shoulders are never clipped). Claude branch R1: the WebGL-drawn wall mesh itself is hidden by default
    // (`frustumWallsVisible`): its near-black shading reads as a thick black ring when leaning in (villa lz30/lz40)
    // and a dark wedge on big side steps (sx90); without it the feathered video edge sits on the room already drawn
    // in Pass A (A/B over 5 rooms x 8 poses: identical at neutral / sx±20 / sy10). `?walls=1` shows it again.
    this.frustumWalls = true;
    this.frustumWallsVisible = Boolean(opts && opts.showFrustumWalls === true);
    this.wideAngleMode = 'window';
    this._frustumWallSig = '';
    this.frustumWallMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FRUSTUM_WALL_VS,
      fragmentShader: FRUSTUM_WALL_FS,
      uniforms: {
        uZPortal: { value: 1.0 },
        uGlowTex: { value: this.rtGlow.texture },
        uDaylightMode: { value: 1.0 },
        uPortalFeatherOn: { value: 0 },
        uEyeWorldPos: { value: new THREE.Vector3() },
        uWinCenterW: { value: new THREE.Vector3() },
        uWinInvRot: { value: new THREE.Matrix3() },
        uWinHalfM: { value: new THREE.Vector2(0.35, 0.6) },
        uWinCornerR: { value: 0.035 },
        uWinFeatherM: { value: 0.036 },
        uPortalEdgePolish: { value: 0.0 },
        uPortalOpacity: { value: 1.0 },
      },
      side: THREE.DoubleSide,
      transparent: true,
      blending: THREE.NormalBlending,
      depthTest: true,
      depthWrite: true,
      stencilWrite: true,
      stencilRef: 1,
      stencilFunc: THREE.EqualStencilFunc,
      stencilFuncMask: 0xff,
      stencilWriteMask: 0x00,
      stencilFail: THREE.KeepStencilOp,
      stencilZFail: THREE.KeepStencilOp,
      stencilZPass: THREE.KeepStencilOp,
    });
    this.frustumWallMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.frustumWallMat);
    this.frustumWallMesh.renderOrder = 9;
    this.frustumWallMesh.frustumCulled = false;
    this.frustumWallMesh.visible = false;
    this.portalLdiPivot.add(this.frustumWallMesh);

    // Minimalist visionOS bottom floating glass handle pill below the window
    this.chromeBarGeom = new THREE.PlaneGeometry(0.18, 0.010);
    this.chromeBarMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: OVERLAY_QUAD_VS,
      fragmentShader: CHROME_BAR_FS,
      uniforms: { uAlpha: { value: 0.42 } },
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.chromeBarMesh = new THREE.Mesh(this.chromeBarGeom, this.chromeBarMat);
    this.chromeBarMesh.renderOrder = 12;
    this.windowGroup.add(this.chromeBarMesh);

    // 3D VR Gaze-Dwell Floating Capsule HUD & Reticle (rendered in dedicated top overlay scene)
    this.overlayScene = new THREE.Scene();
    this.capsuleTex = null;
    this.capsuleGeom = new THREE.PlaneGeometry(CAPSULE_HALF_W * 2, CAPSULE_HALF_H * 2);
    this.capsuleMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: OVERLAY_QUAD_VS,
      fragmentShader: CAPSULE_OVERLAY_FS,
      uniforms: {
        uTex: { value: null },
        uAlpha: { value: 0.0 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.capsuleMesh = new THREE.Mesh(this.capsuleGeom, this.capsuleMat);
    this.capsuleMesh.visible = false;
    this.capsuleMesh.renderOrder = 30;
    this.overlayScene.add(this.capsuleMesh);

    this.drawerTex = null;
    this.drawerGeom = new THREE.PlaneGeometry(DRAWER_HALF_W * 2, DRAWER_HALF_H * 2);
    this.drawerMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: OVERLAY_QUAD_VS,
      fragmentShader: CAPSULE_OVERLAY_FS,
      uniforms: {
        uTex: { value: null },
        uAlpha: { value: 0.0 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.drawerMesh = new THREE.Mesh(this.drawerGeom, this.drawerMat);
    this.drawerMesh.visible = false;
    this.drawerMesh.renderOrder = 32;
    this.overlayScene.add(this.drawerMesh);

    // 3rd 3D VR surface: floating centered-above-video Recenter icon (`recenterCanvas` 256x256, 0.085m half-extents)
    this.recenterTex = null;
    this.recenterGeom = new THREE.PlaneGeometry(RECENTER_HALF_W * 2, RECENTER_HALF_H * 2);
    this.recenterMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: OVERLAY_QUAD_VS,
      fragmentShader: CAPSULE_OVERLAY_FS,
      uniforms: {
        uTex: { value: null },
        uAlpha: { value: 0.0 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.recenterMesh = new THREE.Mesh(this.recenterGeom, this.recenterMat);
    this.recenterMesh.visible = false;
    this.recenterMesh.renderOrder = 34;
    this.overlayScene.add(this.recenterMesh);

    // Directional contact + cast penumbra floor shadow under subject when videoBgRemoved === true (Items 2 & 14)
    this.videoSubjectShadowGeom = new THREE.PlaneGeometry(1, 1);
    this.videoSubjectShadowGeom.rotateX(-Math.PI * 0.5);
    this.videoSubjectShadowMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: `
        precision highp float;
        out vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        precision highp float;
        in vec2 vUv;
        uniform float uStrength;
        uniform vec2 uShadowCastVec;
        uniform float uShadowScale;
        out vec4 outColor;
        void main() {
          // PlaneGeometry(1,1) rotated -PI/2 around X: p.x = +worldX, p.y = +worldZ
          vec2 p = vec2((vUv.x - 0.5) * 2.0, (0.5 - vUv.y) * 2.0);
          float r2 = dot(p, p);
          if (r2 >= 1.0) discard;
          vec2 fL = (p - vec2(-0.14, 0.0)) / vec2(0.18, 0.14);
          vec2 fR = (p - vec2( 0.14, 0.0)) / vec2(0.18, 0.14);
          vec2 fC = p / vec2(0.34, 0.22);
          float contactAo = clamp(
            0.78 * max(exp(-dot(fL, fL) * 2.15), exp(-dot(fR, fR) * 2.15)) + 0.34 * exp(-dot(fC, fC) * 2.2),
            0.0,
            1.0
          );
          float castLen = length(uShadowCastVec);
          vec2 castDir = castLen > 1e-3 ? (uShadowCastVec / castLen) : vec2(0.0, 1.0);
          vec2 castPerp = vec2(-castDir.y, castDir.x);
          float along = dot(p, castDir);
          float across = dot(p, castPerp);
          float reach = clamp(0.24 + castLen * 1.12, 0.24, 0.92);
          float tCast = clamp(along / max(reach, 0.1), 0.0, 1.0);
          float halfWid = mix(0.22, 0.44, tCast);
          float latTerm = across / max(halfWid, 0.08);
          float longMask = smoothstep(-0.16, 0.06, along) * (1.0 - smoothstep(reach * 0.42, reach, along));
          float castPenumbra = exp(-latTerm * latTerm * 1.85) * longMask * mix(0.38, 0.74, clamp(castLen * 1.8, 0.0, 1.0));
          float borderFade = 1.0 - smoothstep(0.68, 1.0, r2);
          float a = uStrength * clamp(uShadowScale, 0.12, 1.0) * clamp(max(contactAo * 0.92, castPenumbra), 0.0, 1.0) * borderFade;
          if (a < 0.004) discard;
          outColor = vec4(0.02, 0.02, 0.03, a);
        }
      `,
      uniforms: {
        uStrength: { value: 0.38 },
        uShadowCastVec: { value: new THREE.Vector2(0.0, 0.24) },
        uShadowScale: { value: 1.0 },
      },
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });
    this.videoSubjectShadowMesh = new THREE.Mesh(this.videoSubjectShadowGeom, this.videoSubjectShadowMat);
    this.videoSubjectShadowMesh.visible = false;
    this.videoSubjectShadowMesh.renderOrder = -5;
    this.worldScene.add(this.videoSubjectShadowMesh);

    this.reticleGeom = new THREE.PlaneGeometry(RETICLE_HALF * 2, RETICLE_HALF * 2);
    this.reticleMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: OVERLAY_QUAD_VS,
      fragmentShader: RETICLE_OVERLAY_FS,
      uniforms: {
        uAlpha: { value: 0.0 },
        uDwellProgress: { value: 0.0 },
        uWarn: { value: 0.0 },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.reticleMesh = new THREE.Mesh(this.reticleGeom, this.reticleMat);
    this.reticleMesh.visible = false;
    this.reticleMesh.renderOrder = 35;
    this.overlayScene.add(this.reticleMesh);

    this.meta = null;
    this.texture = null;
    this.ldiMesh = null;
    this._ldiParentMode = 'none'; // 'offscreen' | 'portal'
    this.winMetrics = null;
    this._portalCornerR = boxBuilt.initGeoms.portalCornerR;
    this._revealDepthM = boxBuilt.initGeoms.revealDepth;

    // Pre-allocated scratch buffers (zero per-frame heap allocations)
    this._bufSize = new THREE.Vector2();
    this._poseScratchL = { dxM: 0, dyM: 0, dzM: 0, vx: 0, vy: 0, vz: 0, g: 1, sd: 0 };
    this._poseScratchR = { dxM: 0, dyM: 0, dzM: 0, vx: 0, vy: 0, vz: 0, g: 1, sd: 0 };
    this._portalOpticsScratch = { zWinM: 0.774, windowDistM: 1.25 };
    this._portalEyeScratch = {
      safeEx: 0, safeEy: 0, safeDz: 1.2,
      shearX: 0, shearY: 0, scaleZ: 1.0,
      zPortal: 0.65, scaleS: 1.25, cxLdi: 0, cyLdi: 0,
      xSatFrac: 0, zSatFrac: 0,
    };
    this._lastPortalDiagnostics = {
      directPortal: true,
      recessReveal: false,
      visionImmersivePortal: true,
      zPortalLdiM: 0.65,
      bgDepthExpand: 1.0,
      scaleS: 1.25,
      shearX: 0,
      shearY: 0,
      scaleZ: 1.0,
      xSatFrac: 0,
      zSatFrac: 0,
      viewAngleDeg: 0,
      reliefAtten: 1.0,
      outOfConeLevel: 0.0,
    };
    this._winCenterWScratch = new THREE.Vector3(0, 0, -1.20);
    this.placementPose = { ...DEFAULT_PLACEMENT_POSE };
    this._winEuler = new THREE.Euler(0, 0, 0, 'YXZ');
    this._winBaseQuat = new THREE.Quaternion();
    this._winBaseQuatInv = new THREE.Quaternion();
    this._vertTiltQuatScratch = new THREE.Quaternion();
    this._vertTiltAxisScratch = new THREE.Vector3(1, 0, 0);
    this._vertGazeScratch = new THREE.Vector3();
    this._vertComfortPitchRad = 0;
    this._dragPlaceActive = false;
    this._winQuat = new THREE.Quaternion();
    this._winQuatInv = new THREE.Quaternion();
    this._winInvRotMat3 = new THREE.Matrix3();
    this._winRotMat4 = new THREE.Matrix4();
    this._winNormalW = new THREE.Vector3(0, 0, 1);
    this._winUpW = new THREE.Vector3(0, 1, 0);
    this._winRightW = new THREE.Vector3(1, 0, 0);
    this._macroNormalScratch = new THREE.Vector3(0, 0, 1);
    this._localHeadScratch = new THREE.Vector3();
    this._localEyeOffScratch = new THREE.Vector3();
    this._gazeFwdWScratch = new THREE.Vector3();
    this._viewEnvScratch = computeViewingEnvelope(0, 0, 0, 1.20);
    this._matBaseScratch = new THREE.Matrix4();
    this._matShearScratch = new THREE.Matrix4();
    this._eyePosScratch = new THREE.Vector3();
    this._headPosScratch = new THREE.Vector3();
    this._eyeOffScratch = new THREE.Vector3();
    this._headQuatScratch = new THREE.Quaternion();
    this._projCornerScratch = new THREE.Vector3();
    this._capsulePosArr = [0, -0.62, -1.16];
    this._lastClientW = 0;
    this._lastClientH = 0;
    this._lastDpr = 0;
    this._lastBufW = 0;
    this._lastBufH = 0;
    this._winRectPx = { x: 0, y: 0, w: 64, h: 64, cornerPx: 0, featherPx: 0, glowOutPx: 0 };
    this._lastLensShiftLeft = 0;
    this._glowSeeded = false;

    this._captureCanvas = null;
    this._captureCtx = null;
    this._capturePixels = null;
    this._captureImgData = null;
  }

  _syncAvatarRoomContext() {
    if (!this.avatarManager) return;
    const envId = this.spatialEnv?.envId || 'cl_alpine_deck';
    const meta = getRoomMetadata(envId);
    const bounds = getRoomWalkableBounds(meta || envId);
    const floorY = Number.isFinite(meta?.floorY) ? meta.floorY : (Number.isFinite(this._activeEnvFloorY) ? this._activeEnvFloorY : -1.8);
    const ceilY = Number.isFinite(meta?.ceilY) ? meta.ceilY : (Number.isFinite(bounds?.ceilY) ? bounds.ceilY : Math.max(floorY + 2.8, 1.6));
    this.avatarManager.setRoomContext({
      envId,
      floorY,
      ceilY,
      bounds,
      keyDir: meta?.lighting?.keyDir || null,
      keyRgb: meta?.lighting?.keyRgb || null,
      meanLumaLin: meta?.lighting?.meanLumaLin ?? null,
      envDim: this.spatialEnv?._envDim ?? 1.0,
    });
  }

  setEnvironment(envId) {
    const res = this.spatialEnv.setEnvironment(envId);
    if (this.meta) {
      this._syncWindowWorldMetrics();
    }
    this._syncLdiRoomAmbientUniforms();
    this._syncAvatarRoomContext();
    if (this.bulletTime && this.bulletTime.ready) {
      this.bulletTime.applyPlacementLayout(this.humanWinMetrics || this.winMetrics, this.spatialEnv.envId);
    }
    return res;
  }

  getEnvironment() {
    return this.spatialEnv.envId;
  }

  setDragPlaceActive(active) {
    this._dragPlaceActive = Boolean(active);
    if (this._dragPlaceActive) {
      this._vertComfortPitchRad = 0;
    }
    if (this.bulletTime && typeof this.bulletTime.setDragPlaceActive === 'function') {
      this.bulletTime.setDragPlaceActive(this._dragPlaceActive);
    }
    return this._dragPlaceActive;
  }

  setPlacementPose(pose = {}) {
    const clean = sanitizePlacementPose(pose, this.placementPose);
    this.placementPose = clean;
    if (this.bulletTime && typeof this.bulletTime.setPlacementPose === 'function') {
      this.bulletTime.setPlacementPose(clean);
    }
    if (this.meta) {
      this._syncWindowWorldMetrics();
    } else {
      const p = clean;
      const baseDist = Number.isFinite(this.vrCalib?.windowDistM) ? this.vrCalib.windowDistM : DEFAULT_VR_CALIB.windowDistM;
      this._winCenterWScratch.set(p.offsetX || 0, p.offsetY || 0, -baseDist + (p.offsetZ || 0));
      this._winEuler.set(p.pitchDeg * DEG2RAD, p.yawDeg * DEG2RAD, p.rollDeg * DEG2RAD, 'YXZ');
      this._winBaseQuat.setFromEuler(this._winEuler);
      this._winBaseQuatInv.copy(this._winBaseQuat).invert();
      this._vertComfortPitchRad = 0;
      this._winQuat.copy(this._winBaseQuat);
      this._winQuatInv.copy(this._winBaseQuatInv);
      this._winRotMat4.makeRotationFromQuaternion(this._winQuatInv);
      this._winInvRotMat3.setFromMatrix4(this._winRotMat4);
      this._winNormalW.set(0, 0, 1).applyQuaternion(this._winQuat).normalize();
      this._winUpW.set(0, 1, 0).applyQuaternion(this._winQuat).normalize();
      this._winRightW.set(1, 0, 0).applyQuaternion(this._winQuat).normalize();
      this.windowGroup.position.copy(this._winCenterWScratch);
      this.windowGroup.quaternion.copy(this._winQuat);
      this.portalRimGroup.position.copy(this._winCenterWScratch);
      this.portalRimGroup.quaternion.copy(this._winQuat);
      this.nativeHdrCutoutGroup.position.copy(this._winCenterWScratch);
      this.nativeHdrCutoutGroup.quaternion.copy(this._winQuat);
      this.stencilApertureGroup.position.copy(this._winCenterWScratch);
      this.stencilApertureGroup.quaternion.copy(this._winQuat);
      this.portalWindowGroup.position.copy(this._winCenterWScratch);
      this.portalWindowGroup.quaternion.copy(this._winQuat);
    }
    if (this.bulletTime && this.bulletTime.ready) {
      this.bulletTime.applyPlacementLayout(this.humanWinMetrics || this.winMetrics, this.spatialEnv.envId);
    }
    return this.getPlacementPose();
  }

  getPlacementPose() {
    return { ...this.placementPose };
  }

  getWindowWorldTransform() {
    return {
      center: [
        +this._winCenterWScratch.x.toFixed(4),
        +this._winCenterWScratch.y.toFixed(4),
        +this._winCenterWScratch.z.toFixed(4),
      ],
      normal: [
        +this._winNormalW.x.toFixed(4),
        +this._winNormalW.y.toFixed(4),
        +this._winNormalW.z.toFixed(4),
      ],
      up: [
        +this._winUpW.x.toFixed(4),
        +this._winUpW.y.toFixed(4),
        +this._winUpW.z.toFixed(4),
      ],
      right: [
        +this._winRightW.x.toFixed(4),
        +this._winRightW.y.toFixed(4),
        +this._winRightW.z.toFixed(4),
      ],
      quat: [
        +this._winQuat.x.toFixed(5),
        +this._winQuat.y.toFixed(5),
        +this._winQuat.z.toFixed(5),
        +this._winQuat.w.toFixed(5),
      ],
      placementPose: this.getPlacementPose(),
      isBulletAnchor: false,
    };
  }

  getActiveTargetWorldTransform() {
    if (this.bulletTime && this.bulletTime.active && this.bulletTime.ready && typeof this.bulletTime.getActiveAnchorWorldTransform === 'function') {
      return this.bulletTime.getActiveAnchorWorldTransform();
    }
    return this.getWindowWorldTransform();
  }

  setViewMode(mode) {
    const next = mode === 'sbs' ? 'sbs' : 'mono';
    if (this.viewMode !== next) {
      this.viewMode = next;
      this._lastBufW = 0;
      this._nativeV2OverlayCleared = false;
      this.syncLayout(true);
    }
    return this.viewMode;
  }

  setVrCalib(calib, opts = null) {
    const src = calib && typeof calib === 'object' ? calib : {};
    const next = { ...this.vrCalib, ...src };
    if (next.windowDistM === null || next.windowDistM === undefined) {
      next.windowDistM = DEFAULT_VR_CALIB.windowDistM;
    }
    if (next.windowScale === null || next.windowScale === undefined) {
      next.windowScale = DEFAULT_VR_CALIB.windowScale;
    }
    this.vrCalib = next;
    if (opts && typeof opts === 'object') {
      if (typeof opts.explicitWindowDist === 'boolean') {
        this._vrCalibExplicit.windowDistM = opts.explicitWindowDist;
      }
      if (typeof opts.explicitWindowScale === 'boolean') {
        this._vrCalibExplicit.windowScale = opts.explicitWindowScale;
      }
    } else if (!('ipdMm' in src)) {
      if ('windowDistM' in src) {
        this._vrCalibExplicit.windowDistM = src.windowDistM !== null && src.windowDistM !== undefined;
      }
      if ('windowScale' in src) {
        this._vrCalibExplicit.windowScale = src.windowScale !== null && src.windowScale !== undefined;
      }
    }
    this._syncWindowWorldMetrics();
  }

  setDisplayMetrics(metrics) {
    this.displayMetrics = metrics || null;
    if (metrics && typeof metrics === 'object') {
      const glCtx = this.renderer?.getContext?.() || null;
      const nextTier = detectDeviceTier({
        gl: glCtx,
        overrideTier: this._overrideTier || null,
        captureMode: this.captureMode,
        deviceModel: metrics.deviceModel || null,
        potentialEdrHeadroom: metrics.potentialEdrHeadroom ?? null,
      });
      this.deviceTier = nextTier;
      if (this.bulletTime && typeof this.bulletTime.setDeviceTier === 'function') {
        this.bulletTime.setDeviceTier(nextTier);
      }
      if (this.spatialEnv && typeof this.spatialEnv.setDeviceTier === 'function') {
        this.spatialEnv.setDeviceTier(nextTier);
      }
      if (typeof this.syncLayout === 'function') {
        this.syncLayout(true);
      }
    }
  }

  async ensureWebGpuEdrInitialized() {
    if (!this.hdrEdrPresenter) return false;
    const ok = await this.hdrEdrPresenter.init();
    if (ok && this._hdrRenderMode > 0) {
      this.setHdrRenderMode(this._hdrRenderMode);
    }
    return ok;
  }

  _syncNativeMetalUiAlpha() {
    const anyNative = Boolean(this._nativeHdrMetalActive || this._nativeHdr3dgsActive || this._nativePlayerV2Active);
    // When compositing over Native Metal EDR (video or 3DGS), 3D Gaze UI panels must write premultiplied alpha
    // (OneFactor) so they cleanly occlude the underlying 1200-nit Metal canvas instead of bleeding additively.
    const uiSrcAlpha = anyNative ? THREE.OneFactor : THREE.ZeroFactor;
    for (const mat of [this.capsuleMat, this.drawerMat, this.recenterMat, this.reticleMat]) {
      if (mat) mat.blendSrcAlpha = uiSrcAlpha;
    }
  }

  setNativeVrOverlayActive(active) {
    const next = Boolean(active);
    if (this._nativeVrOverlayActive !== next) {
      this._nativeVrOverlayActive = next;
      this._nativeV2OverlayCleared = false;
      if (next && this.renderer) {
        try {
          this.renderer.setScissorTest(false);
          this.renderer.setRenderTarget(null);
          this.renderer.setClearColor(0x000000, 0.0);
          this.renderer.clear(true, true, true);
          this._nativeV2OverlayCleared = true;
        } catch (_) {}
      }
    }
    return this._nativeVrOverlayActive;
  }

  setVideoBgRemoved(enabled) {
    const next = Boolean(enabled);
    this._videoBgRemoved = next;
    if (this.ldiMesh && typeof this.ldiMesh.setBgRemoved === 'function') {
      this.ldiMesh.setBgRemoved(next);
    }
    if (this.videoSubjectShadowMesh) {
      this.videoSubjectShadowMesh.visible = next && !this.bulletTime?.active;
    }
    if (this.meta) {
      this._syncWindowWorldMetrics();
    }
    this._syncLdiRoomAmbientUniforms();
    return this._videoBgRemoved;
  }

  getVideoBgRemoved() {
    return Boolean(this._videoBgRemoved);
  }

  setNativePlayerV2Active(active) {
    const next = Boolean(active) && !this.captureMode;
    this._nativePlayerV2Active = next;
    this._nativeV2OverlayCleared = false;
    const isRealNativeHost = isNativeSpatialShellHost() || (typeof window !== 'undefined' && Boolean(
      window.webkit?.messageHandlers?.bridge ||
      (window.Capacitor && typeof window.Capacitor.getPlatform === 'function' && window.Capacitor.getPlatform() === 'ios')
    ));
    if (this.spatialEnv && typeof this.spatialEnv.setExternalGpuManaged === 'function') {
      this.spatialEnv.setExternalGpuManaged(next && isRealNativeHost);
    }
    if (this.avatarManager && typeof this.avatarManager.setExternalGpuManaged === 'function') {
      this.avatarManager.setExternalGpuManaged(next && isRealNativeHost);
    }
    if (next && this.hdrEdrPresenter) {
      this.hdrEdrPresenter.setActive(false);
    }
    if (next && this.renderer) {
      try {
        this.renderer.setRenderTarget(null);
        this.renderer.setClearColor(0x000000, 0.0);
        this.renderer.clear(true, true, true);
        this._nativeV2OverlayCleared = true;
      } catch (_) {}
    }
    this._syncNativeMetalUiAlpha();
    this.setHdrRenderMode(this._hdrRenderMode);
    return next;
  }

  setNativeHdrMetalActive(active) {
    const next = Boolean(active) && !this.captureMode;
    this._nativeHdrMetalActive = next;
    if (next && this.hdrEdrPresenter) {
      this.hdrEdrPresenter.setActive(false);
    }
    this._syncNativeMetalUiAlpha();
    this.setHdrRenderMode(this._hdrRenderMode);
    return next;
  }

  setNativeHdr3dgsActive(active) {
    const next = Boolean(active) && !this.captureMode;
    this._nativeHdr3dgsActive = next;
    if (next && this.hdrEdrPresenter) {
      this.hdrEdrPresenter.setActive(false);
    }
    this._syncNativeMetalUiAlpha();
    this.setHdrRenderMode(this._hdrRenderMode);
    return next;
  }

  getLastNativeHdrFrameState() {
    return this._lastNativeHdrFrameState;
  }

  getHdrDiagnostics() {
    return {
      hdrRenderMode: this._hdrRenderMode || 0,
      hdrEdrActive: Boolean(this._hdrEdrActive),
      hdrEdrPeak: +Number(this._hdrEdrPeak || 1.0).toFixed(2),
      hasHalfFloatRt: Boolean(this._hasHalfFloatRt),
      nativeHdrMetalActive: Boolean(this._nativeHdrMetalActive),
      nativeHdr3dgsActive: Boolean(this._nativeHdr3dgsActive),
      nativePlayerV2Active: Boolean(this._nativePlayerV2Active),
      webGpuEdr: this.hdrEdrPresenter ? this.hdrEdrPresenter.getDiagnostics() : null,
    };
  }

  setHdrRenderMode(mode = 0, opts = {}) {
    const next = (mode === 1 || mode === 2) ? mode : 0;
    this._hdrRenderMode = next;
    const rawHeadroom = Number(
      opts?.edrHeadroom ??
      this.displayMetrics?.potentialEdrHeadroom ??
      this.displayMetrics?.currentEdrHeadroom ??
      2.3
    );
    const peakStrength = Number.isFinite(Number(this._hdrTuning?.peakStrength))
      ? Math.max(0.45, Math.min(1.90, Number(this._hdrTuning.peakStrength)))
      : 1.0;
    const hwCap = Number.isFinite(rawHeadroom) && rawHeadroom > 1.15
      ? Math.max(1.45, Math.min(3.60, rawHeadroom * 0.92))
      : 2.35;
    const desiredPeak = Math.max(1.15, Math.min(hwCap, 1.95 * peakStrength));

    const anyNativeMetal = Boolean(this._nativeHdrMetalActive || this._nativeHdr3dgsActive || this._nativePlayerV2Active);
    const webGpuReady = Boolean(this.hdrEdrPresenter && this.hdrEdrPresenter.isSupported());
    const useWebGpuEdr = next > 0 && !this.captureMode && !anyNativeMetal && this._hasHalfFloatRt && webGpuReady;
    this._hdrEdrActive = useWebGpuEdr;
    this._hdrEdrPeak = useWebGpuEdr ? desiredPeak : (next > 0 && anyNativeMetal ? desiredPeak : 1.0);

    if (this.hdrEdrPresenter) {
      this.hdrEdrPresenter.setActive(useWebGpuEdr);
    }
    try {
      const gl = this.renderer?.getContext?.();
      if (gl) {
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
        // CRITICAL: Only tag drawingBufferColorSpace='display-p3' when HDR_PACK_FS accurately converts
        // BOTH the sRGB 3D spatial room AND HDR video into Display-P3; otherwise keep 'srgb' so the
        // 3D floor/walls NEVER suffer P3 oversaturation/color shift!
        if ('drawingBufferColorSpace' in gl) {
          gl.drawingBufferColorSpace = useWebGpuEdr ? 'display-p3' : 'srgb';
        }
      }
    } catch (_) {}
    if (this.ldiMesh && typeof this.ldiMesh.setHdrRenderMode === 'function') {
      this.ldiMesh.setHdrRenderMode(next, useWebGpuEdr ? desiredPeak : 1.0);
    }
    if (this.ldiMesh && typeof this.ldiMesh.setHdrTuning === 'function') {
      this.ldiMesh.setHdrTuning(this._hdrTuning);
    }
    if (this.bulletTime && typeof this.bulletTime.setHdrRenderState === 'function') {
      this.bulletTime.setHdrRenderState(useWebGpuEdr ? next : 0, useWebGpuEdr ? desiredPeak : 1.0, this._hdrTuning);
    }
    return next;
  }

  setHdrTuning(tuning = {}) {
    const prev = this._hdrTuning || { autoAmbient: false, brightness: 0.0, contrast: 0.0, shadowLift: 0.0, peakStrength: 0.95 };
    this._hdrTuning = {
      autoAmbient: tuning?.autoAmbient !== undefined ? Boolean(tuning.autoAmbient) : prev.autoAmbient,
      brightness: Number.isFinite(Number(tuning?.brightness)) ? Math.max(-0.35, Math.min(0.35, Number(tuning.brightness))) : prev.brightness,
      contrast: Number.isFinite(Number(tuning?.contrast)) ? Math.max(-0.35, Math.min(0.35, Number(tuning.contrast))) : prev.contrast,
      shadowLift: Number.isFinite(Number(tuning?.shadowLift)) ? Math.max(-0.25, Math.min(0.40, Number(tuning.shadowLift))) : prev.shadowLift,
      peakStrength: Number.isFinite(Number(tuning?.peakStrength)) ? Math.max(0.45, Math.min(1.90, Number(tuning.peakStrength))) : prev.peakStrength,
    };
    if (this.ldiMesh && typeof this.ldiMesh.setHdrTuning === 'function') {
      this.ldiMesh.setHdrTuning(this._hdrTuning);
    }
    if (this.bulletTime && typeof this.bulletTime.setHdrRenderState === 'function') {
      this.bulletTime.setHdrRenderState(
        this._hdrEdrActive ? this._hdrRenderMode : 0,
        this._hdrEdrActive ? this._hdrEdrPeak : 1.0,
        this._hdrTuning
      );
    }
    if (this._hdrRenderMode > 0) {
      this.setHdrRenderMode(this._hdrRenderMode);
    }
    return { ...this._hdrTuning };
  }

  getHdrTuning() {
    return { ...this._hdrTuning };
  }

  getHdrRenderMode() {
    return this._hdrRenderMode || 0;
  }

  _updateWebGpuSceneLumaMeter(nowMs) {
    if (this._hdrSceneMeterInit && nowMs - this._lastHdrMeterMs < 240) return;
    const vid = this.video;
    const vw = Number(vid?.videoWidth || 0);
    const vh = Number(vid?.videoHeight || 0);
    if (vw < 32 || vh < 32) return;
    this._lastHdrMeterMs = nowMs;
    try {
      if (!this._hdrMeterCanvas) {
        this._hdrMeterCanvas = document.createElement('canvas');
        this._hdrMeterCanvas.width = 16;
        this._hdrMeterCanvas.height = 12;
        this._hdrMeterCtx = this._hdrMeterCanvas.getContext('2d', { willReadFrequently: true });
      }
      const ctx = this._hdrMeterCtx;
      if (!ctx) return;
      ctx.drawImage(vid, vw * 0.04, vh * 0.04, vw * 0.92, vh * 0.42, 0, 0, 16, 12);
      const data = ctx.getImageData(0, 0, 16, 12).data;
      const isHlg = this._hdrRenderMode === 1;
      const lumas = [];
      for (let i = 0; i < 192; i++) {
        const col = i % 16;
        const r = data[i * 4] / 255.0;
        const g = data[i * 4 + 1] / 255.0;
        const b = data[i * 4 + 2] / 255.0;
        const yRaw = 0.2627 * r + 0.6780 * g + 0.0593 * b;
        // Skip empty black mask pixels in L1 foreground quadrant (left half)
        if (col < 8 && yRaw < 0.012) continue;
        if (isHlg) {
          const e = yRaw <= 0.5
            ? (yRaw * yRaw) / 3.0
            : (Math.exp((yRaw - 0.55991073) / 0.17883277) + 0.28466892) / 12.0;
          lumas.push((e * Math.pow(Math.max(e, 1e-6), 0.20)) / 0.220);
        } else {
          const lr = r <= 0.04045 ? r / 12.92 : Math.pow((r + 0.055) / 1.055, 2.4);
          const lg = g <= 0.04045 ? g / 12.92 : Math.pow((g + 0.055) / 1.055, 2.4);
          const lb = b <= 0.04045 ? b / 12.92 : Math.pow((b + 0.055) / 1.055, 2.4);
          lumas.push(0.2126 * lr + 0.7152 * lg + 0.0722 * lb);
        }
      }
      if (lumas.length < 16) return;
      lumas.sort((a, b) => a - b);
      const nL = lumas.length;
      const newMid = Math.max(0.02, Math.min(0.60, lumas[nL >> 1]));
      const newHi = Math.max(0.20, Math.min(isHlg ? 1.80 : 1.20, lumas[Math.min(nL - 1, Math.floor((nL - 1) * 0.96))]));
      const jumpFrac = Math.abs(newHi - this._hdrSceneHiSmooth) / Math.max(this._hdrSceneHiSmooth, 0.08);
      if (!this._hdrSceneMeterInit || jumpFrac > 0.35) {
        this._hdrSceneHiSmooth = newHi;
        this._hdrSceneMidSmooth = newMid;
        this._hdrSceneMeterInit = true;
      } else {
        this._hdrSceneHiSmooth += (newHi - this._hdrSceneHiSmooth) * 0.16;
        this._hdrSceneMidSmooth += (newMid - this._hdrSceneMidSmooth) * 0.16;
      }
      if (this.ldiMesh && typeof this.ldiMesh.setHdrSceneRange === 'function') {
        this.ldiMesh.setHdrSceneRange(this._hdrSceneHiSmooth, this._hdrSceneMidSmooth);
      }
    } catch (_) {}
  }

  /**
   * Zero-stall EMA live video light probe (max 4 Hz / 250 ms via offscreen 8x8 2D canvas draw of <video>,
   * NEVER calling gl.readPixels on the WebGL canvas; falls back cleanly to meta.hdr_stats.p50_lin).
   */
  _updateLiveVideoLightProbe(nowMs) {
    const tNow = Number.isFinite(nowMs) ? nowMs : ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
    if (this._videoLightProbeInit && (tNow - this._videoLightProbeLastMs) < 250) {
      return;
    }
    const vid = this.video || this.texture?.image || null;
    const vw = Number(vid?.videoWidth || 0);
    const vh = Number(vid?.videoHeight || 0);
    const canSample = Boolean(
      vid
      && (vid.readyState === undefined || vid.readyState >= 2)
      && vw >= 16
      && vh >= 16
      && typeof document !== 'undefined'
    );
    if (!canSample) {
      const p50 = Number(this.meta?.hdr_stats?.p50_lin);
      const fallbackLuma = Number.isFinite(p50) ? Math.max(0.06, Math.min(0.85, p50)) : 0.35;
      this._videoProbeLuma = fallbackLuma;
      this._videoProbeTint.set(1.0, 1.0, 1.0);
      this._videoLightProbeLastMs = tNow;
      return;
    }

    this._videoLightProbeLastMs = tNow;
    try {
      if (!this._videoLightProbeCanvas) {
        this._videoLightProbeCanvas = document.createElement('canvas');
        this._videoLightProbeCanvas.width = 8;
        this._videoLightProbeCanvas.height = 8;
        this._videoLightProbeCtx = this._videoLightProbeCanvas.getContext('2d', { willReadFrequently: true });
      }
      const ctx = this._videoLightProbeCtx;
      if (!ctx) return;

      const rects = this.meta?.layer_rects;
      const lr = this._videoBgRemoved
        ? (rects?.[1] || rects?.[0])
        : (rects?.[0] || rects?.[1]);
      const rect = Array.isArray(lr?.rgb) && lr.rgb.length === 4 ? lr.rgb : [0.0, 0.5, 0.5, 0.5];
      // Convert WebGL bottom-up UV rect [u0, v0, du, dv] -> Canvas2D top-down pixel rect
      const sx = Math.max(0, Math.min(vw - 1, rect[0] * vw));
      const sw = Math.max(1, Math.min(vw - sx, rect[2] * vw));
      const sy = Math.max(0, Math.min(vh - 1, (1.0 - (rect[1] + rect[3])) * vh));
      const sh = Math.max(1, Math.min(vh - sy, rect[3] * vh));

      ctx.drawImage(vid, sx, sy, sw, sh, 0, 0, 8, 8);
      const data = ctx.getImageData(0, 0, 8, 8).data;
      const isHlg = this._hdrRenderMode === 1;
      let sumR = 0.0;
      let sumG = 0.0;
      let sumB = 0.0;
      let cnt = 0;
      let allR = 0.0;
      let allG = 0.0;
      let allB = 0.0;
      for (let i = 0; i < 64; i++) {
        const off = i * 4;
        const r = data[off] / 255.0;
        const g = data[off + 1] / 255.0;
        const b = data[off + 2] / 255.0;
        let lrLin;
        let lgLin;
        let lbLin;
        if (isHlg) {
          const er = r <= 0.5 ? (r * r) / 3.0 : (Math.exp((r - 0.55991073) / 0.17883277) + 0.28466892) / 12.0;
          const eg = g <= 0.5 ? (g * g) / 3.0 : (Math.exp((g - 0.55991073) / 0.17883277) + 0.28466892) / 12.0;
          const eb = b <= 0.5 ? (b * b) / 3.0 : (Math.exp((b - 0.55991073) / 0.17883277) + 0.28466892) / 12.0;
          const yS = Math.max(0.2627 * er + 0.6780 * eg + 0.0593 * eb, 1e-6);
          const oo = Math.pow(yS, 0.20) / 0.220;
          lrLin = er * oo;
          lgLin = eg * oo;
          lbLin = eb * oo;
        } else {
          lrLin = r <= 0.04045 ? r / 12.92 : Math.pow((r + 0.055) / 1.055, 2.4);
          lgLin = g <= 0.04045 ? g / 12.92 : Math.pow((g + 0.055) / 1.055, 2.4);
          lbLin = b <= 0.04045 ? b / 12.92 : Math.pow((b + 0.055) / 1.055, 2.4);
        }
        allR += lrLin;
        allG += lgLin;
        allB += lbLin;
        if (!this._videoBgRemoved || (r + g + b) >= 0.04) {
          sumR += lrLin;
          sumG += lgLin;
          sumB += lbLin;
          cnt++;
        }
      }
      const useCnt = cnt >= 6 ? cnt : 64;
      const avgR = (cnt >= 6 ? sumR : allR) / useCnt;
      const avgG = (cnt >= 6 ? sumG : allG) / useCnt;
      const avgB = (cnt >= 6 ? sumB : allB) / useCnt;
      const avgY = 0.2126 * avgR + 0.7152 * avgG + 0.0722 * avgB;
      const normDen = Math.max(avgY, 0.04);
      const rawTintR = Math.max(0.84, Math.min(1.18, avgR / normDen));
      const rawTintG = Math.max(0.84, Math.min(1.18, avgG / normDen));
      const rawTintB = Math.max(0.84, Math.min(1.18, avgB / normDen));
      const rawLuma = Math.max(0.06, Math.min(0.85, avgY));

      if (!this._videoLightProbeInit) {
        this._videoProbeTint.set(rawTintR, rawTintG, rawTintB);
        this._videoProbeLuma = rawLuma;
        this._videoLightProbeInit = true;
      } else {
        const a = 0.22;
        this._videoProbeTint.x += (rawTintR - this._videoProbeTint.x) * a;
        this._videoProbeTint.y += (rawTintG - this._videoProbeTint.y) * a;
        this._videoProbeTint.z += (rawTintB - this._videoProbeTint.z) * a;
        this._videoProbeLuma += (rawLuma - this._videoProbeLuma) * a;
      }
    } catch (_) {}
  }

  _syncLdiRoomAmbientUniforms() {
    if (!this.ldiMesh) return;
    const envId = this.spatialEnv?.envId || 'alpine_terrace';
    const { tint, isDaylight } = getRoomAmbientTint(envId);
    const inRealRoom = isDaylight && !this.captureMode && !this.immersiveTheater;
    const strength = inRealRoom ? (this._videoBgRemoved ? 0.14 : 0.06) : 0.0;

    // Smart clip-to-scene lighting, white-balance, exposure & saturation harmony
    const roomMeta = getRoomMetadata(envId);
    const smart = this.meta
      ? computeSmartClipSceneMatch(this.meta, roomMeta, {
          videoBgRemoved: Boolean(this._videoBgRemoved),
          hdrActive: (this._hdrRenderMode || 0) > 0,
        })
      : null;
    this._lastSmartSceneMatch = smart;
    const lh = smart?.lightingHarmony;
    const hTint = (inRealRoom && lh?.tintRgb) ? lh.tintRgb : [1.0, 1.0, 1.0];
    const hExp = (inRealRoom && Number.isFinite(lh?.exposureGain)) ? lh.exposureGain : 1.0;
    const hSh = (inRealRoom && Number.isFinite(lh?.shadowLift)) ? lh.shadowLift : 0.0;
    const hSat = (inRealRoom && Number.isFinite(lh?.satScale)) ? lh.satScale : 1.0;
    const hStr = (inRealRoom && Number.isFinite(lh?.strength)) ? lh.strength : 0.0;
    const hSubj = (inRealRoom && Number.isFinite(lh?.subjectRoomGain)) ? lh.subjectRoomGain : 1.0;
    const hWb = (inRealRoom && Array.isArray(lh?.subjectWbRgb) && lh.subjectWbRgb.length >= 3) ? lh.subjectWbRgb : [1.0, 1.0, 1.0];

    const applyMat = (mat) => {
      const u = mat?.uniforms;
      if (!u) return;
      if (!u.uRoomAmbientTint) {
        u.uRoomAmbientTint = { value: new THREE.Vector3(tint[0], tint[1], tint[2]) };
      } else {
        u.uRoomAmbientTint.value.set(tint[0], tint[1], tint[2]);
      }
      if (!u.uRoomAmbientStrength) {
        u.uRoomAmbientStrength = { value: strength };
      } else {
        u.uRoomAmbientStrength.value = strength;
      }
      if (!u.uClipHarmonyTint) {
        u.uClipHarmonyTint = { value: new THREE.Vector3(hTint[0], hTint[1], hTint[2]) };
      } else {
        u.uClipHarmonyTint.value.set(hTint[0], hTint[1], hTint[2]);
      }
      if (!u.uClipHarmonyParams) {
        u.uClipHarmonyParams = { value: new THREE.Vector4(hExp, hSh, hSat, hStr) };
      } else {
        u.uClipHarmonyParams.value.set(hExp, hSh, hSat, hStr);
      }
      if (!u.uSubjectRoomGain) {
        u.uSubjectRoomGain = { value: hSubj };
      } else {
        u.uSubjectRoomGain.value = hSubj;
      }
      if (!u.uSubjectWbRgb) {
        u.uSubjectWbRgb = { value: new THREE.Vector3(hWb[0], hWb[1], hWb[2]) };
      } else {
        u.uSubjectWbRgb.value.set(hWb[0], hWb[1], hWb[2]);
      }
    };
    const mats = this.ldiMesh.materials;
    if (Array.isArray(mats)) {
      for (let i = 0; i < mats.length; i++) applyMat(mats[i]);
    }
    if (this.ldiMesh.l1SolidMat) applyMat(this.ldiMesh.l1SolidMat);
    const rimDir = smart?.rimLightDir2D || [0.0, 1.0];
    const rimCol = smart?.rimLightColor || [1.0, 0.98, 0.94];
    const rimStr = (!this.captureMode && !this.immersiveTheater && this._videoBgRemoved)
      ? (Number.isFinite(smart?.rimStrength) ? smart.rimStrength : 0.28)
      : 0.0;
    if (typeof this.ldiMesh.setSubjectRimLight === 'function') {
      this.ldiMesh.setSubjectRimLight(rimDir[0], rimDir[1], rimStr, rimCol);
    }
    const castVec = smart?.shadowCastVec || [0.0, 0.24];
    const shScale = Number.isFinite(smart?.shadowScale) ? smart.shadowScale : 1.0;
    if (this.videoSubjectShadowMat?.uniforms) {
      this.videoSubjectShadowMat.uniforms.uShadowCastVec?.value?.set?.(castVec[0], castVec[1]);
      if (this.videoSubjectShadowMat.uniforms.uShadowScale) {
        this.videoSubjectShadowMat.uniforms.uShadowScale.value = shScale;
      }
    }
    if (this.bulletTime && typeof this.bulletTime.setDirectionalLightAndShadow === 'function') {
      this.bulletTime.setDirectionalLightAndShadow({
        shadowCastVec: castVec,
        shadowScale: shScale,
        rimLightDir2D: rimDir,
        rimStrength: !this.captureMode ? (isDaylight ? 0.32 : 0.18) : 0.0,
        rimLightColor: rimCol,
      });
    }
  }

  _syncHdrLightingHarmony({ scRgbOutput = false, nowMs = 0 } = {}) {
    if (!this.captureMode && !isMobilePerfTier(this.deviceTier)) {
      this._updateLiveVideoLightProbe(nowMs);
    }
    const hdrActive = Boolean(!this.captureMode && (this._hdrRenderMode || 0) > 0);
    const edrPeak = (hdrActive && this._hdrEdrActive) ? (this._hdrEdrPeak || 1.0) : 1.0;
    const scratch = this._hdrHarmonyScratch;
    scratch.hdrActive = hdrActive;
    scratch.edrPeak = edrPeak;
    scratch.videoTint = this._videoProbeTint;
    scratch.videoLuma = this._videoProbeLuma;
    scratch.userBright = Number(this._hdrTuning?.brightness || 0.0);
    scratch.winCenterW = this._winCenterWScratch;
    scratch.scRgbOutput = Boolean(scRgbOutput && !this.captureMode);
    if (this.spatialEnv && typeof this.spatialEnv.setHdrLightingHarmony === 'function') {
      this.spatialEnv.setHdrLightingHarmony(scratch);
    }
    if (this.avatarManager && typeof this.avatarManager.setHdrLightingHarmony === 'function') {
      this.avatarManager.setHdrLightingHarmony(scratch);
    }
    this._syncLdiRoomAmbientUniforms();
  }

  /**
   * Verifies that the browser/GPU video upload did not tone-map or distort the 16-level gray calibration bar
   * embedded inside unused bottom-right sub-quadrant of L0 depth cell on 10-bit HLG streams.
   */
  verifyHdrDepthCalibration(videoEl) {
    try {
      const vw = Number(videoEl?.videoWidth || 0);
      const vh = Number(videoEl?.videoHeight || 0);
      if (vw < 128 || vh < 128 || !this.renderer) return { ok: true, skipped: true };
      const gl = this.renderer.getContext();
      if (!gl) return { ok: true, skipped: true };
      const W = vw >> 1;
      const H = vh >> 1;
      const dCol = ((W / 3) | 0) & ~1;
      const ah = H >> 1;
      const dh = H - ah;
      const subW = dCol >> 1;
      const subH = dh >> 1;
      if (subW < 16 || subH < 4) return { ok: true, skipped: true };

      const prevUnpack = gl.getParameter(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL);
      const prevFlip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      const tmpTex = gl.createTexture();
      const tmpFbo = gl.createFramebuffer();
      let maxErr = 0;
      let monotonic = true;
      const samples = [];
      try {
        gl.bindTexture(gl.TEXTURE_2D, tmpTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoEl);
        gl.bindFramebuffer(gl.FRAMEBUFFER, tmpFbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tmpTex, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
          const x0 = W + subW;
          const y0 = H + ah + subH + (subH >> 1);
          const rowBuf = new Uint8Array(subW * 4);
          gl.readPixels(x0, y0, subW, 1, gl.RGBA, gl.UNSIGNED_BYTE, rowBuf);
          for (let k = 0; k < 16; k++) {
            const px = Math.min(subW - 1, Math.floor(((k + 0.5) * subW) / 16));
            const actual = rowBuf[px * 4 + 1]; // green luma channel
            const expected = k * 16 + 8;
            samples.push(actual);
            maxErr = Math.max(maxErr, Math.abs(actual - expected));
            if (k > 0 && actual + 2 < samples[k - 1]) monotonic = false;
          }
        }
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, null);
        if (tmpFbo) gl.deleteFramebuffer(tmpFbo);
        if (tmpTex) gl.deleteTexture(tmpTex);
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, prevUnpack);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlip);
      }
      const ok = samples.length === 16 ? (monotonic && maxErr <= 18) : true;
      return { ok, maxErr, monotonic, samples };
    } catch (err) {
      return { ok: true, skipped: true, error: String(err?.message || err) };
    }
  }

  bindCapsuleCanvas(canvas2d) {
    if (!canvas2d) return;
    if (this.capsuleTex) this.capsuleTex.dispose();
    this.capsuleTex = new THREE.CanvasTexture(canvas2d);
    this.capsuleTex.generateMipmaps = true;
    this.capsuleTex.minFilter = THREE.LinearMipmapLinearFilter;
    this.capsuleTex.magFilter = THREE.LinearFilter;
    this.capsuleTex.anisotropy = this._uiMaxAniso || 4;
    this.capsuleTex.colorSpace = THREE.NoColorSpace;
    this.capsuleTex.needsUpdate = true;
    this.capsuleMat.uniforms.uTex.value = this.capsuleTex;
  }

  bindDrawerCanvas(canvas2d) {
    if (!canvas2d) return;
    if (this.drawerTex) this.drawerTex.dispose();
    this.drawerTex = new THREE.CanvasTexture(canvas2d);
    this.drawerTex.generateMipmaps = true;
    this.drawerTex.minFilter = THREE.LinearMipmapLinearFilter;
    this.drawerTex.magFilter = THREE.LinearFilter;
    this.drawerTex.anisotropy = this._uiMaxAniso || 4;
    this.drawerTex.colorSpace = THREE.NoColorSpace;
    this.drawerTex.needsUpdate = true;
    this.drawerMat.uniforms.uTex.value = this.drawerTex;
  }

  bindRecenterCanvas(canvas2d) {
    if (!canvas2d) return;
    if (this.recenterTex) this.recenterTex.dispose();
    this.recenterTex = new THREE.CanvasTexture(canvas2d);
    this.recenterTex.generateMipmaps = true;
    this.recenterTex.minFilter = THREE.LinearMipmapLinearFilter;
    this.recenterTex.magFilter = THREE.LinearFilter;
    this.recenterTex.anisotropy = this._uiMaxAniso || 4;
    this.recenterTex.colorSpace = THREE.NoColorSpace;
    this.recenterTex.needsUpdate = true;
    this.recenterMat.uniforms.uTex.value = this.recenterTex;
  }

  setQualityPreference(pref) {
    if (this.bulletTime && typeof this.bulletTime.setQualityPreference === 'function') {
      return this.bulletTime.setQualityPreference(pref);
    }
    return 'auto';
  }

  getCapsuleWorldLayout() {
    const m = this.winMetrics;
    const winDist = m ? m.winDistM : DEFAULT_VR_CALIB.windowDistM;
    const halfH = m ? m.halfH : 0.605;
    const zCap = Math.max(0.45, winDist - 0.06);
    this._capsulePosArr[0] = 0;
    // Ergonomic constant ~30.5° downward VR gaze angle across any close/far window distance
    this._capsulePosArr[1] = Math.max(-zCap * 0.59, -halfH - 0.068);
    this._capsulePosArr[2] = -zCap;
    return {
      pos: this._capsulePosArr,
      halfW: CAPSULE_HALF_W,
      halfH: CAPSULE_HALF_H,
    };
  }

  _attachLdiToOffscreen() {
    if (!this.ldiMesh) return;
    if (this._ldiParentMode !== 'offscreen') {
      if (this.ldiMesh.parent) this.ldiMesh.parent.remove(this.ldiMesh);
      this.ldiScene.add(this.ldiMesh);
      this._ldiParentMode = 'offscreen';
    }
    this.ldiMesh.setPortalStencilMode(false, 1);
    this.ldiMesh.setVisionPortalState({
      featherOn: false,
      portalOpacity: 1.0,
      viewReliefAtten: 1.0,
      frostLevel: 0.0,
    });
    this.ldiMesh.setBgDepthExpand(1.0, this.meta?.box?.z_fg_m ?? 0.72);
    for (let li = 0; li < this.ldiMesh.meshes.length; li++) {
      this.ldiMesh.meshes[li].renderOrder = li;
    }
  }

  _attachLdiToPortal(bgDepthExpand = 1.0, bgAnchorZ = null) {
    if (!this.ldiMesh) return;
    if (this._ldiParentMode !== 'portal') {
      if (this.ldiMesh.parent) this.ldiMesh.parent.remove(this.ldiMesh);
      this.portalLdiPivot.add(this.ldiMesh);
      this._ldiParentMode = 'portal';
    }
    this.ldiMesh.setPortalStencilMode(true, 1);
    const anchorZ = (Number.isFinite(bgAnchorZ) && bgAnchorZ > 0.05)
      ? bgAnchorZ
      : (this.meta?.box?.z_fg_m ?? 0.72);
    this.ldiMesh.setBgDepthExpand(bgDepthExpand, anchorZ);
    // Apple Vision Soft-Feathered Spatial Portal Pass Order:
    //   1. L1_solid (10, depthWrite=true): writes foreground depth & blends cleanly over 3D env in feathered rim
    //   2. L0 (11, depthTest=true): hardware depth-rejected behind L1_solid (zero L0 bleed-through!), softly feathered over 3D env
    //   3. L1_fringe (12, polygonOffset + alpha blend): silky anti-aliased hair & clothing silhouette
    //   4. L2 (13, optional)
    if (this.ldiMesh.l1SolidMesh) this.ldiMesh.l1SolidMesh.renderOrder = 10;
    if (this.ldiMesh.meshes[0]) this.ldiMesh.meshes[0].renderOrder = 11;
    if (this.ldiMesh.meshes[1]) this.ldiMesh.meshes[1].renderOrder = 12;
    if (this.ldiMesh.meshes[2]) this.ldiMesh.meshes[2].renderOrder = 13;
  }

  setClipMetadataOnly(meta) {
    if (!meta) return;
    this.meta = meta;
    this.video = null;
    const hdrSeed = resolveCooptHdrSeed(meta);
    this._hdrSceneHiSmooth = hdrSeed.sceneHi;
    this._hdrSceneMidSmooth = hdrSeed.sceneMid;
    this._hdrSceneMeterInit = false;
    this._lastHdrMeterMs = 0;
    const p50 = Number(meta?.hdr_stats?.p50_lin);
    this._videoProbeLuma = Number.isFinite(p50) ? Math.max(0.06, Math.min(0.85, p50)) : 0.35;
    this._videoProbeTint.set(1.0, 1.0, 1.0);
    this._videoLightProbeInit = false;
    this._videoLightProbeLastMs = 0;
    this.bulletTime.clearCache();
    this.bulletTime.placementMode = meta?.bullet_time?.default_placement_mode === 'scene' ? 'scene' : 'full';
    this._syncWindowWorldMetrics();
    this.syncLayout(true);
  }

  setClip(meta, videoEl) {
    if (this.ldiMesh) {
      if (this.ldiMesh.parent) this.ldiMesh.parent.remove(this.ldiMesh);
      this.ldiMesh.dispose();
      this.ldiMesh = null;
      this._ldiParentMode = 'none';
    }
    if (this.texture) {
      this.texture.dispose();
      this.texture = null;
    }

    this.meta = meta;
    this.video = videoEl || null;
    const p50 = Number(meta?.hdr_stats?.p50_lin);
    this._videoProbeLuma = Number.isFinite(p50) ? Math.max(0.06, Math.min(0.85, p50)) : 0.35;
    this._videoProbeTint.set(1.0, 1.0, 1.0);
    this._videoLightProbeInit = false;
    this._videoLightProbeLastMs = 0;
    try {
      const gl = this.renderer?.getContext?.();
      if (gl) gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    } catch (_) {}
    const texture = new THREE.VideoTexture(videoEl);
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.format = THREE.RGBAFormat;
    texture.type = THREE.UnsignedByteType;
    texture.generateMipmaps = false;
    texture.colorSpace = THREE.NoColorSpace;
    texture.needsUpdate = true;
    this.texture = texture;

    const meshCfg = {
      ...meta,
      video_width: videoEl.videoWidth || meta.video_width,
      video_height: videoEl.videoHeight || meta.video_height,
      has_layer2: meta.has_layer2 === true,
      deviceTier: this.deviceTier,
    };
    this.ldiMesh = new Ldi3RectilinearMesh(texture, meshCfg);
    const hdrSeed = resolveCooptHdrSeed(meta);
    this._hdrSceneHiSmooth = hdrSeed.sceneHi;
    this._hdrSceneMidSmooth = hdrSeed.sceneMid;
    this._hdrSceneMeterInit = false;
    this._lastHdrMeterMs = 0;
    this.ldiMesh.setHdrRenderMode(this._hdrRenderMode || 0, this._hdrEdrActive ? this._hdrEdrPeak : 1.0);
    this.ldiMesh.setHdrSceneRange(this._hdrSceneHiSmooth, this._hdrSceneMidSmooth);
    this.ldiMesh.setHdrTuning(this._hdrTuning);
    this.ldiMesh.setBgRemoved(this._videoBgRemoved);
    if (typeof this.ldiMesh.setBustBottomFade === 'function') {
      this.ldiMesh.setBustBottomFade(Boolean(this._bustBottomFade));
    }
    this._syncLdiRoomAmbientUniforms();
    this._attachLdiToOffscreen();
    this._glowSeeded = false;
    this._lastGlowMs = 0;
    this._currentVideoTimeSec = 0;
    this._shotZfgSmooth = meta?.box?.z_fg_m || null;
    this._shotZbgSmooth = meta?.box?.z_bg_m || (meta?.box?.z_fg_m ? meta.box.z_fg_m * 1.72 : null);
    this._shotFgFracSmooth = Array.isArray(meta?.shots) && meta.shots.length > 0 && Number.isFinite(meta.shots[0]?.fg_frac)
      ? meta.shots[0].fg_frac
      : 0.45;
    this._shotConeDegSmooth = meta?.box?.cone_half_angle_deg || 12.5;
    this._activeShotId = Array.isArray(meta?.shots) && meta.shots.length > 0 ? (meta.shots[0]?.shot_id ?? 0) : null;
    this.bulletTime.clearCache();
    this.bulletTime.placementMode = meta?.bullet_time?.default_placement_mode === 'scene' ? 'scene' : 'full';

    this._lastBufW = 0;
    this._lastBufH = 0;
    this._syncWindowWorldMetrics();
    this.syncLayout(true);
  }

  setImmersiveTheater(enabled, immediate = false) {
    const next = Boolean(enabled);
    this.immersiveTheater = next;
    if (immediate) {
      this._immersionFade = next ? 1.0 : 0.0;
    }
    if (this.spatialEnv && typeof this.spatialEnv.setImmersiveTheater === 'function') {
      this.spatialEnv.setImmersiveTheater(next);
    }
    if (this.meta) {
      this._syncWindowWorldMetrics();
    }
    this._syncLdiRoomAmbientUniforms();
    return this.immersiveTheater;
  }

  getImmersiveTheater() {
    return Boolean(this.immersiveTheater);
  }

  _syncWindowWorldMetrics() {
    if (!this.meta) return;
    const cooptOptics = resolveCooptOpticsDefaults(this.meta);
    const userCustomDist = Boolean(this._vrCalibExplicit?.windowDistM)
      || (Number.isFinite(this.vrCalib.windowDistM)
        && Math.abs(this.vrCalib.windowDistM - DEFAULT_VR_CALIB.windowDistM) > 1e-3);
    const userCustomScale = Boolean(this._vrCalibExplicit?.windowScale)
      || (Number.isFinite(this.vrCalib.windowScale)
        && Math.abs(this.vrCalib.windowScale - DEFAULT_VR_CALIB.windowScale) > 1e-3);
    const effWindowDistM = userCustomDist
      ? this.vrCalib.windowDistM
      : (cooptOptics.recommendedWindowDistM ?? this.vrCalib.windowDistM);
    const effWindowScale = userCustomScale
      ? this.vrCalib.windowScale
      : (cooptOptics.recommendedWindowScale ?? this.vrCalib.windowScale);

    const envFloorMap = {
      cozy_pink_bedroom: -1.35,
      seaside_villa_suite: -1.35,
      alpine_terrace: -1.35,
      sky_lounge: -1.35,
      vision_cinema: -1.08,
      vision_mountain: -1.08,
      calib_room: -0.55,
      vision_void: -1.08,
    };
    const inRealRoom = isReal6DofRoomId(this.spatialEnv.envId);
    const envEntry = this.spatialEnv?.getRoomManifestEntry?.(this.spatialEnv.envId);
    const envFloorY = Number.isFinite(envEntry?.floorY)
      ? envEntry.floorY
      : (envFloorMap[this.spatialEnv.envId] ?? (inRealRoom ? -1.35 : -1.08));
    this._activeEnvFloorY = envFloorY;

    // VR Background Removal (`videoBgRemoved === true`) places the subject directly inside the 6DoF room
    // with NO cinema frame — so disable cinema-theater upscaling so cutout subjects match real-world room
    // furniture scale AND match 3DGS Bullet-Time `scene` mode 1:1 with zero jarring shrink!
    const effImmersive = Boolean(this.immersiveTheater && !this._videoBgRemoved && !this.captureMode);
    const scaleAdj = computeRealRoomScaleAdjust(
      this.meta.winSpec,
      this.meta.intrinsics,
      this.meta.vision_window,
      {
        inRealRoom,
        envFloorY,
        videoBgRemoved: Boolean(this._videoBgRemoved),
        userCustomDist,
        userCustomScale,
        immersiveTheater: effImmersive,
        captureMode: Boolean(this.captureMode),
        cooptOptics,
        windowDistM: effWindowDistM,
        windowScale: effWindowScale,
      }
    );
    this._lastRealRoomScaleAdj = scaleAdj;

    const humanScaleAdj = effImmersive
      ? computeRealRoomScaleAdjust(
          this.meta.winSpec,
          this.meta.intrinsics,
          this.meta.vision_window,
          {
            inRealRoom,
            envFloorY,
            videoBgRemoved: Boolean(this._videoBgRemoved),
            userCustomDist,
            userCustomScale,
            immersiveTheater: false,
            captureMode: Boolean(this.captureMode),
            cooptOptics,
            windowDistM: effWindowDistM,
            windowScale: effWindowScale,
          }
        )
      : scaleAdj;

    const humanDistM = (humanScaleAdj.active && Number.isFinite(humanScaleAdj.windowDistM))
      ? humanScaleAdj.windowDistM
      : effWindowDistM;
    const humanLongEdgeDeg = (humanScaleAdj.active && Number.isFinite(humanScaleAdj.longEdgeDeg))
      ? humanScaleAdj.longEdgeDeg
      : undefined;
    const roomMeta = getRoomMetadata(this.spatialEnv.envId);
    const smartMatch = computeSmartClipSceneMatch(this.meta, roomMeta, {
      videoBgRemoved: Boolean(this._videoBgRemoved),
      hdrActive: (this._hdrRenderMode || 0) > 0,
    });
    this._lastSmartSceneMatch = smartMatch;

    // Lock real-world physical dimensions in meters (independent of distance slider / offsetZ!)
    // so placing the subject farther away obeys true perspective instead of inflating into a giant!
    // Apply smart room-furniture physical height on indoor architectural rooms OR any clip with real_scale_optics.
    const isIndoorArchRoom = inRealRoom && !roomMeta?.roomMetrics?.isOutdoor;
    const useHumanSmartPhysicalH = inRealRoom && !this.captureMode
      && (isIndoorArchRoom || Boolean(cooptOptics?.hasRealScaleOptics));
    const useSmartPhysicalH = useHumanSmartPhysicalH && !effImmersive;
    const clampIndoorDist = (d, ignoreImmersive = false) => {
      if (!isIndoorArchRoom || userCustomDist || (!ignoreImmersive && effImmersive) || this.captureMode) return d;
      if (!Number.isFinite(smartMatch?.smartDistM)) return d;
      const frontWallM = Number(roomMeta?.roomMetrics?.frontWallDistM);
      const maxInsideM = Number.isFinite(frontWallM) && frontWallM > 0.85 ? (frontWallM - 0.45) : smartMatch.smartDistM;
      // Unified BG-ON & BG-OFF distance clamp (1:1 parity with app.js native payload & iOS Metal):
      // keep back relief clear of front wall identically in both modes so toggling background removal
      // NEVER shifts the subject forward/backward into furniture, while preserving comfortable 1.58m viewing distance
      // in roomy rooms (`frontWallDistM >= 2.1m`).
      if (d > maxInsideM) return Math.min(d, maxInsideM);
      return d;
    };
    const refDistForLock = Number.isFinite(cooptOptics?.recommendedWindowDistM)
      ? cooptOptics.recommendedWindowDistM
      : ((scaleAdj.active && Number.isFinite(scaleAdj.windowDistM))
          ? scaleAdj.windowDistM
          : (Number.isFinite(this.meta.vision_window?.window_dist_m) ? this.meta.vision_window.window_dist_m : 1.40));

    const framingKindResolved = String(
      smartMatch?.framingKind || cooptOptics?.framingKind || this.meta?.real_scale_optics?.framing_kind || ''
    ).trim();

    // Always preserve classic 1:1 human-scale metrics for Bullet-Time 'scene' ("人物置入空间") mode
    // so wide Immersive Theater cinema screens never oversize the 3DGS subject standing on the terrace!
    this.humanWinMetrics = computeWindowWorldMetrics(this.meta.winSpec, this.meta.vision_window, {
      windowDistM: clampIndoorDist(humanDistM, true),
      windowScale: effWindowScale,
      longEdgeDeg: humanLongEdgeDeg,
      featherOverride: this.featherOverride,
      immersiveTheater: false,
      physicalHeightM: useHumanSmartPhysicalH ? smartMatch.physicalHeightM : undefined,
      lockPhysicalScale: !this.captureMode,
      referenceDistM: refDistForLock,
    });
    this.humanWinMetrics.framingKind = framingKindResolved;

    const isRealRoomImmersive = inRealRoom && effImmersive;
    const inRealRoomImmersiveDefaultDist = isRealRoomImmersive && !userCustomDist && !userCustomScale;
    const winAspectPx = (this.meta.winSpec?.winW || 576) / Math.max(1, this.meta.winSpec?.winH || 1024);
    const rawFinalWindowDistM = (scaleAdj.active && Number.isFinite(scaleAdj.windowDistM))
      ? scaleAdj.windowDistM
      : (inRealRoomImmersiveDefaultDist ? Math.max(effWindowDistM, 1.88) : effWindowDistM);
    const finalWindowDistM = clampIndoorDist(rawFinalWindowDistM);
    const finalLongEdgeDeg = (scaleAdj.active && Number.isFinite(scaleAdj.longEdgeDeg))
      ? scaleAdj.longEdgeDeg
      : (isRealRoomImmersive ? Math.max(winAspectPx >= 1.2 ? 74.0 : 64.0, Number(this.meta.vision_window?.long_edge_deg) || 0) : undefined);
    const immRefDistM = isRealRoomImmersive ? Math.max(refDistForLock, 1.88) : refDistForLock;
    const m = computeWindowWorldMetrics(this.meta.winSpec, this.meta.vision_window, {
      windowDistM: finalWindowDistM,
      windowScale: effWindowScale,
      longEdgeDeg: finalLongEdgeDeg,
      featherOverride: this.featherOverride,
      immersiveTheater: effImmersive,
      physicalHeightM: useSmartPhysicalH ? smartMatch.physicalHeightM : undefined,
      lockPhysicalScale: !this.captureMode,
      referenceDistM: effImmersive ? immRefDistM : refDistForLock,
    });
    m.framingKind = framingKindResolved;
    m.shotType = smartMatch?.shotType || null;
    this.winMetrics = m;
    const isBustOrCloseupVideo = typeof smartMatch?.bustBottomFade === 'boolean'
      ? smartMatch.bustBottomFade
      : (framingKindResolved === 'portrait_closeup'
          || framingKindResolved === 'medium_body'
          || (framingKindResolved !== 'full_body' && m.aspect >= 1.15));
    this._bustBottomFade = Boolean(this._videoBgRemoved && isBustOrCloseupVideo);
    if (this.ldiMesh && typeof this.ldiMesh.setBustBottomFade === 'function') {
      this.ldiMesh.setBustBottomFade(this._bustBottomFade);
    }

    // Match 3D architectural recessed window reveal depth (~18.5 cm in world meters, scaled with window size)
    const revealDepthM = Math.max(0.14, Math.min(0.24, Math.min(m.widthM, m.heightM) * 0.28));
    this._revealDepthM = revealDepthM;

    const p = this.placementPose || DEFAULT_PLACEMENT_POSE;
    const wx = p.offsetX || 0;
    const isUpright = Math.abs(p.pitchDeg || 0) <= 12 && Math.abs(p.rollDeg || 0) <= 12;
    let baseYOffsetM = (isUpright && !effImmersive && !this.captureMode)
      ? (useSmartPhysicalH && Number.isFinite(smartMatch?.baseYOffsetM)
          ? smartMatch.baseYOffsetM
          : (scaleAdj.active ? (scaleAdj.baseYOffsetM || 0.0) : 0.0))
      : 0.0;
    const isEyeLevelBustShot = smartMatch?.shotType === 'closeup' || smartMatch?.shotType === 'half_body';
    if (inRealRoom && isUpright && !this.captureMode && isEyeLevelBustShot) {
      // Eye-level bust/closeup height applied IDENTICALLY in both BG-ON and BG-OFF (zero toggle jump!).
      baseYOffsetM = Math.max(-0.15, Math.min(0.08, baseYOffsetM));
    }
    let wy = (p.offsetY || 0) + baseYOffsetM;
    const wz = -m.winDistM + (p.offsetZ || 0);
    this._winEuler.set((p.pitchDeg || 0) * DEG2RAD, (p.yawDeg || 0) * DEG2RAD, (p.rollDeg || 0) * DEG2RAD, 'YXZ');
    this._winBaseQuat.setFromEuler(this._winEuler);
    this._winBaseQuatInv.copy(this._winBaseQuat).invert();
    this._vertComfortPitchRad = 0;
    this._winQuat.copy(this._winBaseQuat);
    this._winQuatInv.copy(this._winBaseQuatInv);
    this._winRotMat4.makeRotationFromQuaternion(this._winQuatInv);
    this._winInvRotMat3.setFromMatrix4(this._winRotMat4);
    this._winNormalW.set(0, 0, 1).applyQuaternion(this._winQuat).normalize();
    this._winUpW.set(0, 1, 0).applyQuaternion(this._winQuat).normalize();
    this._winRightW.set(1, 0, 0).applyQuaternion(this._winQuat).normalize();
    if (wy < -0.05 || Math.abs(p.pitchDeg) > 12 || Math.abs(p.rollDeg) > 12) {
      // Rotated vertical half-extent keeps tilted/rolled windows above the floor while letting -90° floor windows rest flush
      const winWorldHalfY = Math.abs(this._winUpW.y) * m.halfH + Math.abs(this._winRightW.y) * m.halfW;
      wy = Math.max(envFloorY + winWorldHalfY + 0.04, wy);
    }
    this._winCenterWScratch.set(wx, wy, wz);

    this.windowGroup.position.copy(this._winCenterWScratch);
    this.windowGroup.quaternion.copy(this._winQuat);
    this.portalRimGroup.position.copy(this._winCenterWScratch);
    this.portalRimGroup.quaternion.copy(this._winQuat);
    this.nativeHdrCutoutGroup.position.copy(this._winCenterWScratch);
    this.nativeHdrCutoutGroup.quaternion.copy(this._winQuat);
    this.stencilApertureGroup.position.copy(this._winCenterWScratch);
    this.stencilApertureGroup.quaternion.copy(this._winQuat);
    this.portalWindowGroup.position.copy(this._winCenterWScratch);
    this.portalWindowGroup.quaternion.copy(this._winQuat);

    // Keep 1:1 world-meter coordinates and rebuild exact architectural window portal geometries when metrics change
    this.boxFrameGroup.scale.set(1, 1, 1);
    const geomSig = `${m.halfW.toFixed(4)}|${m.halfH.toFixed(4)}|${m.cornerRadiusM.toFixed(4)}|${revealDepthM.toFixed(4)}`;
    if (geomSig !== this._boxFrameGeomSig && this._boxHousingMesh && this._boxLineMesh) {
      this._boxFrameGeomSig = geomSig;
      const nextGeoms = buildArchitecturalPortalWindowGeometries(m.halfW, m.halfH, m.cornerRadiusM, revealDepthM, 5.0);
      this._portalCornerR = nextGeoms.portalCornerR;
      const swapGeom = (mesh, g) => {
        if (!mesh) return;
        if (mesh.geometry) mesh.geometry.dispose();
        mesh.geometry = g;
      };
      swapGeom(this._boxHousingMesh, nextGeoms.outerHousingGeom);
      swapGeom(this._boxLineMesh, nextGeoms.outerLineGeom);
      swapGeom(this.stencilApertureMesh, nextGeoms.stencilApertureGeom);
      swapGeom(this.backPanelMesh, nextGeoms.backPanelGeom);
      swapGeom(this.backPanelThinMesh, nextGeoms.backPanelThinGeom);
      swapGeom(this.innerRevealMesh, nextGeoms.innerRevealGeom);
      swapGeom(this.innerLineMesh, nextGeoms.innerLineGeom);
    }
    const showCasing = !this._videoBgRemoved && Boolean(this.vrCalib.boxFrame) && !this.immersiveTheater && this.spatialEnv.envId !== 'vision_void';
    this.boxFrameGroup.visible = showCasing;

    const isDaylight = isReal6DofRoomId(this.spatialEnv.envId);
    if (this.boxFrameMat) {
      this.boxFrameMat.uniforms.uDaylightMode.value = isDaylight ? 1.0 : 0.0;
    }
    if (this.innerRevealMat) {
      this.innerRevealMat.uniforms.uApertureHalfM.value.set(m.halfW, m.halfH);
      this.innerRevealMat.uniforms.uDaylightMode.value = isDaylight ? 1.0 : 0.0;
    }
    if (this.backPanelMat) {
      this.backPanelMat.uniforms.uApertureHalfM.value.set(m.halfW, m.halfH);
    }
    if (this.portalRimMat) {
      const ru = this.portalRimMat.uniforms;
      ru.uQuadHalfM.value.set(m.quadHalfW, m.quadHalfH);
      ru.uApertureHalfM.value.set(m.halfW, m.halfH);
      ru.uCornerRadiusM.value = this._portalCornerR;
      ru.uGlowOutwardM.value = m.glowOutwardM;
      ru.uGlowIntensity.value = m.glowIntensity;
      ru.uDaylightMode.value = isDaylight ? 1.0 : 0.0;
      ru.uHasCasing.value = showCasing ? 1.0 : 0.0;
    }
    if (this.nativeHdrCutoutMat) {
      const cu = this.nativeHdrCutoutMat.uniforms;
      cu.uApertureHalfM.value.set(m.halfW, m.halfH);
      cu.uCornerRadiusM.value = this._portalCornerR;
    }

    const u = this.portalMat.uniforms;
    u.uQuadHalfM.value.set(m.quadHalfW, m.quadHalfH);
    u.uApertureHalfM.value.set(m.halfW, m.halfH);
    u.uCornerRadiusM.value = m.cornerRadiusM;
    u.uFeatherM.value = (!this.captureMode && this.featherOverride === null)
      ? m.featherM * (isDaylight ? 0.36 : (this.viewMode === 'sbs' ? 0.52 : 0.72))
      : m.featherM;
    u.uGlowOutwardM.value = m.glowOutwardM;
    u.uGlowIntensity.value = m.glowIntensity;
    u.uRimStrength.value = this.spatialEnv.envId === 'vision_void' ? 0.50 : 0.94;
    u.uSharpenStrength.value = this.captureMode ? 0.0 : (this.viewMode === 'sbs' ? 0.28 : 0.18);
    u.uDaylightMode.value = isDaylight ? 1.0 : 0.0;

    this.chromeBarMesh.position.set(0, -m.halfH - 0.048, 0.008);
    this.chromeBarMesh.visible = !this.captureMode;

    const cap = this.getCapsuleWorldLayout();
    this.capsuleMesh.position.set(cap.pos[0], cap.pos[1], cap.pos[2]);

    this.spatialEnv.updateGlowState(
      this.rtGlow.texture,
      this._winCenterWScratch.x,
      this._winCenterWScratch.y,
      this._winCenterWScratch.z,
      m.widthM,
      m.heightM,
      m.glowIntensity > 0.001 ? 0.90 : 0.0
    );
    if (typeof this.spatialEnv.setHdrLightingHarmony === 'function') {
      this.spatialEnv.setHdrLightingHarmony({ winCenterW: this._winCenterWScratch });
    }
    this._syncLdiRoomAmbientUniforms();
  }

  _ensureStereoRt(w, h, useHalfFloat = false) {
    const wantHalf = Boolean(useHalfFloat && this._hasHalfFloatRt);
    if (this.rtStereo && this._stereoRtW === w && this._stereoRtH === h && this._rtStereoHalfFloat === wantHalf) return;
    if (this.rtStereo) this.rtStereo.dispose();
    // Stencil buffer is mandatory for Direct 3D Stencil Portal when barrel distortion post-pass is active!
    // Performance-critical Adreno 530/540 GeckoView gate:
    //   - Without `WEBGL_multisampled_render_to_texture`, Three.js allocates external multisampled
    //     color+depth/stencil renderbuffers (~50-75 MB) + full-screen gl.blitFramebuffer every frame,
    //     crashing Adreno 540 from 60fps -> 12.5fps (4.2x collapse!).
    //   - On `mobile_perf` / `qiyu_perf` tiers, ONLY use hardware RT MSAA when true on-chip TBDR
    //     `WEBGL_multisampled_render_to_texture` is exposed; otherwise run zero-blit `samples=0` +
    //     Luma-Guided FXAA 3.11-Lite inside `SBS_DISTORT_FS` (~55-60fps AND smooth anti-aliased edges!).
    //   - On `desktop_hd` / `mobile_hd` (iPhone 12 Metal / flagship GPUs), keep hardware MSAA enabled.
    let msaaSamples = 0;
    const isMobPerf = isMobilePerfTier(this.deviceTier);
    const hasMsRtt = Boolean(this._hasMultisampledRTT);
    if (!this.captureMode && !wantHalf) {
      const desired = Number(this.deviceTier?.sbsMsaaSamples ?? 4);
      const maxCap = Number(this.renderer?.capabilities?.maxSamples || 0);
      const allowHwMsaa = !isMobPerf || hasMsRtt;
      if (allowHwMsaa && desired >= 2 && maxCap >= 2) {
        msaaSamples = Math.min(desired, maxCap);
      }
    }
    this._rtStereoSamples = msaaSamples;
    this._rtStereoHalfFloat = wantHalf;
    this.rtStereo = makeRT(w, h, true, false, 1, true, msaaSamples, wantHalf);
    this._stereoRtW = w;
    this._stereoRtH = h;
    this.distortMat.uniforms.uStereoTex.value = this.rtStereo.texture;
    this.distortMat.uniforms.uFxaa.value = (!this.captureMode && msaaSamples === 0) ? 1.0 : 0.0;
  }

  _ensureHdrMonoRt(w, h) {
    if (this._hdrMonoRt && this._hdrMonoRtW === w && this._hdrMonoRtH === h) return this._hdrMonoRt;
    if (this._hdrMonoRt) this._hdrMonoRt.dispose();
    // Keep samples=0 on RGBA16F render targets for 100% WebGL2/ANGLE/Metal framebuffer completeness
    this._hdrMonoRt = makeRT(w, h, true, false, 1, true, 0, this._hasHalfFloatRt);
    this._hdrMonoRtW = w;
    this._hdrMonoRtH = h;
    return this._hdrMonoRt;
  }

  /**
   * Computes exact shared viewing-envelope, anti-stretch relief budgets, wide-angle window mode policy,
   * and L0 border depth used identically by BOTH WebGL2 (`_renderDirectPortalEye`) AND Native iOS Metal
   * (`_buildNativeHdrFrameState`) so HDR ON and HDR OFF stay 100% geometrically identical!
   */
  _computePortalReliefState({
    localHx,
    localHy,
    localHzRel,
    dzToGlass,
    dzToSubject,
    subjectDepthBehindGlassW,
    inCloseInspectionZone,
    pe,
    depthRelief,
    showCasing,
  }) {
    const m = this.winMetrics;
    // Real-scale 6DoF optics: keep spatial window anchored in 3D room at all close distances (zero portal dissolution/blowout).
    const glassDissolve = 0.0;
    const usePortalStencil = true;
    const apertureExpand = 1.0;

    // Sightline incidence angle onto rotated window plane using head gaze vs window normal
    this._gazeFwdWScratch.set(0, 0, -1).applyQuaternion(this._headQuatScratch);
    const cosIncidence = Math.max(-1.0, Math.min(1.0, -this._gazeFwdWScratch.dot(this._winNormalW)));
    const gazeAngleDeg = Math.acos(Math.max(0.0, cosIncidence)) * (180.0 / Math.PI);

    // Dual-stage viewing envelope: crisp 3D facial volume inside cone, clean anti-stretch taper outside!
    const activeConeDeg = (Number.isFinite(this._shotConeDegSmooth) && this._shotConeDegSmooth >= 4.0)
      ? +this._shotConeDegSmooth.toFixed(2)
      : (this.meta?.box?.cone_half_angle_deg || 12.5);
    const activeSoftOutDeg = Math.max(activeConeDeg + 7.5, activeConeDeg * 1.76);
    const activeInternalConeDeg = Math.max(6.2, Math.min(9.0, activeConeDeg * 0.66));
    const activeInternalSoftOutDeg = Math.max(activeInternalConeDeg + 7.0, activeConeDeg * 1.38);
    const viewEnv = computeViewingEnvelope(
      localHx, localHy, localHzRel, m.winDistM + subjectDepthBehindGlassW,
      {
        coneDeg: activeConeDeg,
        softOutDeg: activeSoftOutDeg,
        internalConeDeg: activeInternalConeDeg,
        internalSoftOutDeg: activeInternalSoftOutDeg,
        minDzM: 0.02,
        gazeAngleDeg,
        parallaxRefDzM: m.winDistM + subjectDepthBehindGlassW,
      },
      this._viewEnvScratch
    );

    const envTune = this.envelopeTuning
      || ((this.wideAngleMode !== 'flatten' && this.frustumWalls !== false && !this.captureMode) ? WIDE_ANGLE_WINDOW_TUNE : null);
    // Keep raw optical viewingEnvelope (`viewEnv`) unmutated for diagnostics/telemetry; apply wide-angle policy
    // strictly to the shader outputs (`shaderReliefAtten`, `shaderInternalAtten`, `bgReliefAtten`).
    // Anti-"纸片人" vertical-angle guard: paired with `_vertComfortPitchRad` (which pitches the portal toward
    // the viewer so grazing incidence is already halved), softly bind L0 toward L1 (`vertBgKeep`) while
    // PRESERVING genuine 3D L1 facial/body volume (`vertL1Keep >= 0.72`) instead of crushing L1 into a flat sheet!
    // Strictly 1.0 (zero change) whenever |vertAngleDeg| <= 10 deg!
    const vertOblique = Math.max(0.0, Math.min(1.0, Number(viewEnv.vertObliqueLevel) || 0.0));
    const vertBgKeep = 1.0 - 0.52 * vertOblique;
    const vertL1Keep = 1.0 - 0.28 * vertOblique;
    const rawShaderReliefAtten = (envTune && Number.isFinite(envTune.reliefFloor))
      ? Math.max(viewEnv.reliefAtten, envTune.reliefFloor)
      : viewEnv.reliefAtten;
    const shaderReliefAtten = rawShaderReliefAtten * (1.0 - 0.32 * vertOblique);
    const rawShaderInternalAtten = (envTune && Number.isFinite(envTune.internalFloor))
      ? Math.max(viewEnv.internalReliefAtten, envTune.internalFloor)
      : viewEnv.internalReliefAtten;
    const shaderInternalAtten = rawShaderInternalAtten * vertL1Keep;
    const bgFollow = Boolean(envTune && envTune.bgFollow);
    const bgReliefAtten = ((envTune && !bgFollow) ? shaderReliefAtten : viewEnv.reliefAtten) * vertBgKeep;

    const zFgRef = pe.zFg || pe.zPortal;
    const neutralDzToSubject = m.winDistM + subjectDepthBehindGlassW;
    const macroStartDz = Math.max(0.62, neutralDzToSubject * 0.80);
    const macroEndDz = Math.max(0.32, neutralDzToSubject * 0.38);
    const macroSpanDz = Math.max(0.22, macroStartDz - macroEndDz);
    const macroFrac = Math.max(0.0, Math.min(1.0, (macroStartDz - dzToSubject) / macroSpanDz));
    const macroClose = macroFrac * macroFrac * (3.0 - 2.0 * macroFrac);
    // metric_v1 / metric_v2 assets carry true metric subject/background ratios: skip legacy background re-expansion,
    // keep full metric bgPlaneZ (no 2.65x clamp that collapsed far backgrounds when leaning in!), and preserve
    // natural anatomical 3D person relief across off-axis viewing & close-ups without cardboard flattening!
    const physicalDepth = (this.meta?.depth_mode === 'metric_v1' || this.meta?.depth_mode === 'metric_v2') && this.physicalDepth !== false;
    const bgDepthExpand = physicalDepth ? 1.0 : Math.min(1.32, this.meta?.bg_depth_restore || 1.0);
    const effBgDepthExpand = 1.0 + (bgDepthExpand - 1.0) * (1.0 - 0.35 * macroClose);

    const frustumFeather = (this.captureMode || showCasing) ? 0.0 : (usePortalStencil ? 0.020 : 0.010);
    const isoRatio = pe.scaleS / Math.max(0.15, pe.scaleSz ?? pe.scaleS);
    const fgReliefIso = this.captureMode ? 1.0 : Math.min(1.42, Math.max(1.0, isoRatio));
    const isTwoLayerShot = (this._shotFgFracSmooth ?? 0.45) >= 0.03;
    const rawShotZbg = Number.isFinite(this._shotZbgSmooth) && this._shotZbgSmooth > zFgRef + 0.05
      ? this._shotZbgSmooth
      : (zFgRef * 1.72);
    const bgPlaneCap = physicalDepth ? (zFgRef * 8.0) : (zFgRef * 2.65);
    const bgPlaneZ = (this.captureMode || !isTwoLayerShot) ? 0.0 : Math.min(bgPlaneCap, rawShotZbg);
    const bgSepBoost = (this.captureMode || !isTwoLayerShot)
      ? 1.0
      : Math.min(1.36, Math.max(1.0, Math.sqrt(Math.max(1.0, isoRatio))));

    // Close-up & lateral-scan anti-magnification / anti-stretch relief guard:
    // At normal viewing distances (>= 0.85m), keep full sculptural 3D relief (~0.21*d physical / ~0.165*d legacy).
    // When stepping close (< 0.85m) or scanning laterally across the subject at close range, smoothly tighten
    // protrusion budget (`closePerspRatio -> 0.115`) and damp lateral relief (`closeLatDamp`) so facial/body
    // features NEVER abnormally bulge, magnify, or stretch rubbery when scanning left/right!
    const zScaleW = Math.max(0.25, pe.scaleSz ?? pe.scaleS ?? 1.0);
    const closeT = Math.max(0.0, Math.min(1.0, (dzToSubject - 0.22) / 0.63));
    const closeSmooth = closeT * closeT * (3.0 - 2.0 * closeT);
    const basePerspRatio = physicalDepth ? 0.21 : 0.165;
    const effPerspRatio = 0.115 + (basePerspRatio - 0.115) * closeSmooth;
    const perspectiveSafeL1 = Math.max(0.014, (Math.max(0.10, dzToSubject) * effPerspRatio) / zScaleW);
    const wideL1Floor = physicalDepth ? 0.64 : envTune?.wideL1Budget;
    const wideL1Scale = (bgFollow && Number.isFinite(wideL1Floor))
      ? wideL1Floor + (1.0 - wideL1Floor) * bgReliefAtten
      : 1.0;
    const vertL1Scale = vertL1Keep;
    const latScanTan = Math.hypot(localHx, localHy) / Math.max(0.22, dzToSubject);
    const closeProxW = 1.0 - closeSmooth;
    const closeLatDamp = 1.0 - closeProxW * Math.max(0.0, Math.min(0.55, (latScanTan - 0.18) * 0.65));
    const l1MaxDeltaZ = this.captureMode
      ? 0.0
      : (physicalDepth
        ? Math.min(zFgRef * (0.215 - 0.065 * macroClose), perspectiveSafeL1) * wideL1Scale * vertL1Scale * closeLatDamp
        : Math.min(zFgRef * (0.140 - 0.085 * macroClose), perspectiveSafeL1) * wideL1Scale * vertL1Scale * closeLatDamp);
    const effShaderInternalAtten = physicalDepth
      ? Math.max(0.62, (bgFollow ? Math.max(rawShaderInternalAtten, 0.68) : rawShaderInternalAtten) * vertL1Keep)
      : shaderInternalAtten;
    const l0MaxDeltaZ = this.captureMode
      ? 0.0
      : (physicalDepth
        ? (zFgRef * (0.85 + 2.65 * Math.max(0.55, effShaderInternalAtten)) * (1.0 - 0.18 * macroClose))
        : (zFgRef * (0.30 + 0.34 * shaderInternalAtten) * (1.0 - 0.72 * macroClose)));
    const tanViewTheta = Math.hypot(localHx, localHy) / Math.max(0.25, dzToSubject);
    const obliqueTanScale = tanViewTheta > 0.42
      ? Math.max(0.24, Math.min(1.0, 0.42 / tanViewTheta))
      : 1.0;
    const effInternalReliefAtten = (physicalDepth
      ? effShaderInternalAtten * obliqueTanScale * (1.0 - 0.32 * macroClose)
      : shaderInternalAtten * (1.0 - 0.65 * macroClose)) * closeLatDamp;
    const cliffGuardMin = physicalDepth ? 0.52 : 0.22;
    // Keep L1 flat-reprojection target locked to `zFgRef` so oblique/downward pitch attenuation NEVER shrinks L1 XY scale!
    const flatPlaneZ = Math.max(0.15, zFgRef);
    const bgFlatZ = bgFollow ? (zFgRef + l1MaxDeltaZ + (0.024 + 0.036 * vertBgKeep)) : 0.0;
    const wallNear = Math.max(0.0, Math.min(1.0, (dzToGlass - 0.24) / 0.18));
    const wallFade = inCloseInspectionZone ? wallNear * wallNear * (3.0 - 2.0 * wallNear) : 1.0;
    const jambsActive = Boolean(
      this.frustumWalls !== false &&
      this.wideAngleMode !== 'flatten' &&
      !this.captureMode &&
      usePortalStencil &&
      glassDissolve < 0.02 &&
      wallFade > 0.003
    );

    // Exact L0 border depth (at edgeDistBg === 0, bgTaper === 0 -> dBgIntra === 0!)
    const maxDepth = Number(this.meta?.max_depth_m ?? 50.0);
    let zBgBorder = zFgRef;
    if (bgPlaneZ > zFgRef + 0.05 && zFgRef > 0.05) {
      const planeExp = Math.min(1.75, Math.max(1.0, effBgDepthExpand) * Math.max(1.0, bgSepBoost));
      zBgBorder = Math.max(zFgRef + 0.06, Math.min(maxDepth, zFgRef + (bgPlaneZ - zFgRef) * planeExp));
    }
    if (Math.abs(depthRelief - 1.0) > 1e-4 && zFgRef > 0.05) {
      const dz = zBgBorder - zFgRef;
      const effR = dz >= 0 ? 1.0 : (1.0 + (depthRelief - 1.0) * effInternalReliefAtten);
      zBgBorder = Math.max(0.16, Math.min(maxDepth, zFgRef + dz * effR));
    }
    const vAttBg = Math.max(0.0, Math.min(1.0, bgReliefAtten));
    if (vAttBg < 0.9999 && flatPlaneZ > 0.05) {
      const flatTargetBg = Math.max(flatPlaneZ + 0.005, bgFlatZ);
      zBgBorder = flatTargetBg + (zBgBorder - flatTargetBg) * vAttBg;
    }
    let zFgCutout = zFgRef;
    const vAttFg = Math.max(0.0, Math.min(1.0, shaderReliefAtten));
    if (vAttFg < 0.9999 && flatPlaneZ > 0.05) {
      zFgCutout = flatPlaneZ + (zFgCutout - flatPlaneZ) * vAttFg;
    }

    return {
      glassDissolve,
      usePortalStencil,
      apertureExpand,
      viewEnv,
      shaderReliefAtten,
      bgReliefAtten,
      bgFollow,
      zFgRef,
      zFgCutout,
      macroFrac,
      macroClose,
      bgDepthExpand,
      effBgDepthExpand,
      frustumFeather,
      fgReliefIso,
      bgPlaneZ,
      bgSepBoost,
      l1MaxDeltaZ,
      l0MaxDeltaZ,
      physicalDepth,
      effInternalReliefAtten,
      cliffGuardMin,
      flatPlaneZ,
      bgFlatZ,
      zBgBorder,
      wallFade,
      jambsActive,
    };
  }

  _buildNativeHdrFrameState({
    viewMode,
    bufW,
    bufH,
    hx, hy, hz,
    ox, oy, oz,
    tanHalfFovY,
    eyeAspect,
    lensShiftLeft,
    k1, k2,
    distortZoom,
    stereoScale,
    parallaxGain,
    depthRelief,
  }) {
    const m = this.winMetrics;
    const ws = this.meta?.winSpec;
    if (!m || !ws) return null;
    const zMin = Number(this.meta?.depth?.z_min ?? 0.35);
    const zMax = Number(this.meta?.depth?.z_max ?? 4.2);
    const zWin = Number(ws.zWin ?? 1.2);

    // Match _renderDirectPortalEye real-scale near-field cushion & window-local 6DoF optics 1:1
    const macroState = this._computeActiveMacroState(hx, hy, hz);
    const macroPushM = macroState.dPhys - macroState.dRaw;
    const effHx = hx + (macroState.normalX ?? 0) * macroPushM;
    const effHy = hy + (macroState.normalY ?? 0) * macroPushM;
    const effHz = hz + (macroState.normalZ ?? 1) * macroPushM;
    const effTanHalfFovY = tanHalfFovY;

    this._localHeadScratch.set(
      effHx - this._winCenterWScratch.x,
      effHy - this._winCenterWScratch.y,
      effHz - this._winCenterWScratch.z
    ).applyQuaternion(this._winQuatInv);
    const localHx = this._localHeadScratch.x;
    const localHy = this._localHeadScratch.y;
    const dzToGlass = this._localHeadScratch.z;
    const localHzRel = dzToGlass - m.winDistM;

    const pe = this._computeDirectPortalEye(
      localHx, localHy, localHzRel,
      0, 0, 0,
      true,
      stereoScale,
      parallaxGain,
      this._poseScratchL
    );
    const zFgRef = Number(pe?.zFg || this._shotZfgSmooth || this.meta?.box?.z_fg_m || zWin);
    const subjectDepthBehindGlassW = Math.max(0.06, Math.min(Math.max(0.55, m.winDistM * 0.55), (zFgRef - (pe?.zPortal || zWin)) * (pe?.scaleSz || pe?.scaleS || 1.0)));
    const dzToSubject = dzToGlass + subjectDepthBehindGlassW;
    const dynNearM = Math.max(0.005, Math.min(0.045, Number.isFinite(macroState.zNearM) ? macroState.zNearM : (Math.max(0.016, dzToSubject) * 0.15)));
    const effImmersiveFade = this.captureMode ? 0.0 : (this._immersionFade ?? 0);
    const showCasing = Boolean(this.vrCalib.boxFrame) && effImmersiveFade < 0.25 && this.spatialEnv.envId !== 'vision_void';
    const rel = this._computePortalReliefState({
      localHx,
      localHy,
      localHzRel,
      dzToGlass,
      dzToSubject,
      subjectDepthBehindGlassW,
      inCloseInspectionZone: macroState.inCloseXY,
      pe,
      depthRelief,
      showCasing,
    });

    // Compute exact column-major 4x4 View*Proj for Left (or Mono) & Right eyes + LDI3 pivot scale
    const computeEyeVp = (ex, ey, ez, shiftX, isRightEye, isSbsEye) => {
      const cam = this._sbsCamL;
      cam.position.set(ex, ey, ez);
      cam.quaternion.copy(this._headQuatScratch);
      cam.updateMatrixWorld(true);
      this._buildWorldProjection(cam, effTanHalfFovY, eyeAspect, shiftX, dynNearM, isRightEye, isSbsEye);
      const vp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      return Array.from(vp.elements);
    };

    const isSbs = viewMode === 'sbs';
    const lx = isSbs ? (effHx - ox) : effHx;
    const ly = isSbs ? (effHy - oy) : effHy;
    const lz = isSbs ? (effHz - oz) : effHz;
    const rx = isSbs ? (effHx + ox) : effHx;
    const ry = isSbs ? (effHy + oy) : effHy;
    const rz = isSbs ? (effHz + oz) : effHz;
    const leftVp = computeEyeVp(lx, ly, lz, isSbs ? lensShiftLeft : 0.0, false, isSbs);
    const rightVp = isSbs ? computeEyeVp(rx, ry, rz, -lensShiftLeft, true, true) : leftVp;

    const s = Number.isFinite(pe?.scaleS) ? pe.scaleS : (m.widthM / Math.max(0.1, ws.winW || 1));
    const sz = Number.isFinite(pe?.scaleSz) ? pe.scaleSz : s;
    const zPortal = Number.isFinite(pe?.zPortal) ? pe.zPortal : zWin;
    const rxC = (Number.isFinite(pe?.cxLdi) ? pe.cxLdi : 0) / Math.max(0.15, zPortal);
    const ryC = (Number.isFinite(pe?.cyLdi) ? pe.cyLdi : 0) / Math.max(0.15, zPortal);
    const pivotMat = new THREE.Matrix4().set(
      s, 0, s * rxC, 0,
      0, s, s * ryC, 0,
      0, 0, sz, sz * zPortal,
      0, 0, 0, 1
    );
    const modelMat = new THREE.Matrix4().multiplyMatrices(this.windowGroup.matrixWorld, pivotMat);

    const lr0 = this.meta?.layer_rects?.[0];
    const lr1 = this.meta?.layer_rects?.[1];
    const intr = this.meta?.intrinsics || {};
    const srcW = Number(this.meta?.src_width || 1080);
    const srcH = Number(this.meta?.src_height || 1920);
    const minHalf = Math.min(m.halfW, m.halfH);
    const floatFeatherM = Math.max(0.028, Math.min(0.056, minHalf * 0.088));
    const portalFeatherM = Math.max(0.040, Math.min(0.074, minHalf * 0.118));
    const featherWidthM = showCasing
      ? 0.0032
      : (floatFeatherM + (portalFeatherM - floatFeatherM) * effImmersiveFade);
    const organicCornerR = showCasing
      ? (this._portalCornerR ?? 0.035)
      : Math.max(this._portalCornerR ?? 0.035, minHalf * (0.12 + 0.05 * effImmersiveFade));
    const effWinHalfW = m.halfW * rel.apertureExpand;
    const effWinHalfH = m.halfH * rel.apertureExpand;
    const effWinCornerR = organicCornerR * (1.0 - 0.5 * rel.glassDissolve);
    const effWinFeatherM = featherWidthM * (1.0 - rel.glassDissolve);
    const portalEdgePolish = (!this.captureMode && !showCasing && rel.usePortalStencil) ? 1.0 : 0.0;
    const bulletFade = this.bulletTime.fade;
    const portalOpacity = bulletFade <= 0.5 ? Math.max(0.0, 1.0 - bulletFade * 2.0) : 0.0;

    return {
      viewMode,
      bufW,
      bufH,
      leftVp,
      rightVp,
      leftEyeWorld: [lx, ly, lz],
      rightEyeWorld: [rx, ry, rz],
      modelMat: Array.from(modelMat.elements),
      winWorldMat: Array.from(this.windowGroup.matrixWorld.elements),
      winHalfW: effWinHalfW,
      winHalfH: effWinHalfH,
      winCornerR: effWinCornerR,
      winFeatherM: effWinFeatherM,
      usePortalStencil: rel.usePortalStencil,
      glassDissolve: rel.glassDissolve,
      apertureExpand: rel.apertureExpand,
      portalEdgePolish,
      frustumFeather: rel.frustumFeather,
      portalOpacity,
      jambsActive: rel.jambsActive,
      wallFade: rel.wallFade,
      daylightMode: isReal6DofRoomId(this.spatialEnv.envId) ? 1.0 : 0.0,
      zWin,
      zMin,
      zMax,
      zFgRef: rel.zFgRef,
      bgPlaneZ: rel.bgPlaneZ,
      zPortal,
      l1MaxDeltaZ: rel.l1MaxDeltaZ,
      l0MaxDeltaZ: rel.l0MaxDeltaZ,
      physicalDepth: rel.physicalDepth,
      fgReliefIso: rel.fgReliefIso,
      cliffGuardMin: rel.cliffGuardMin,
      viewReliefAtten: rel.shaderReliefAtten,
      viewReliefAttenBg: rel.bgReliefAtten,
      internalReliefAtten: rel.effInternalReliefAtten,
      portalPlaneZ: rel.flatPlaneZ,
      bgDepthExpand: rel.effBgDepthExpand,
      bgSepBoost: rel.bgSepBoost,
      bgFlatZ: rel.bgFlatZ,
      depthAnchorZ: rel.zFgRef,
      invDepthScale: Number(this.meta?.inv_depth_scale_m ?? 0.30),
      maxDepth: Number(this.meta?.max_depth_m ?? 50.0),
      decode12Bit: this.meta?.decode_12bit !== false,
      intrinsics: [
        Number(intr.fx || srcW),
        Number(intr.fy || srcW),
        Number(intr.cx ?? srcW * 0.5),
        Number(intr.cy ?? srcH * 0.5),
      ],
      srcWidth: srcW,
      srcHeight: srcH,
      l0RgbRect: lr0?.rgb ? [...lr0.rgb] : [0.5, 0.5, 0.5, 0.5],
      l0DepthRect: lr0?.depth ? [...lr0.depth] : [0.5, 0.0, 1 / 6, 0.25],
      l1RgbRect: lr1?.rgb ? [...lr1.rgb] : [0.0, 0.5, 0.5, 0.5],
      l1AlphaRect: lr1?.alpha ? [...lr1.alpha] : [0.0, 0.0, 0.5, 0.5],
      l1DepthRect: lr1?.depth ? [...lr1.depth] : [2 / 3, 0.0, 1 / 6, 0.25],
      depthRelief,
      fovXRad: Number(ws.fovXRad ?? (54 * DEG2RAD)),
      fovYRad: Number(ws.fovYRad ?? (54 * DEG2RAD)),
      k1,
      k2,
      lensShiftLeft,
      eyeAspect,
      distortZoom,
      edrPeak: this._hdrEdrPeak || 1.95,
      hdrMode: this._hdrRenderMode || 1,
      hdrAutoAmbient: Boolean(this._hdrTuning?.autoAmbient),
      hdrBrightness: Number(this._hdrTuning?.brightness || 0.0),
      hdrContrast: Number(this._hdrTuning?.contrast || 0.0),
      hdrShadowLift: Number(this._hdrTuning?.shadowLift ?? 0.0),
      hdrPeakStrength: Number(this._hdrTuning?.peakStrength ?? 0.95),
      videoWidth: Number(this.meta?.video_width || 2464),
      videoHeight: Number(this.meta?.video_height || 3588),
    };
  }

  _buildNativeHdr3dgsFrameState({
    viewMode,
    bufW,
    bufH,
    camL,
    camR,
    headWorldPos,
    macroFrac = 0.0,
    splatOpacity = 1.0,
    k1 = 0,
    k2 = 0,
    distortZoom = 1.0,
    lensShiftLeft = 0.0,
    eyeAspect = 1.0,
  }) {
    if (!this.bulletTime || !this.bulletTime.ready || !camL) return null;
    camL.updateMatrixWorld(true);
    camL.matrixWorldInverse.copy(camL.matrixWorld).invert();
    const leftVpMat = new THREE.Matrix4().multiplyMatrices(camL.projectionMatrix, camL.matrixWorldInverse);
    let rightViewMatArr = Array.from(camL.matrixWorldInverse.elements);
    let rightProjMatArr = Array.from(camL.projectionMatrix.elements);
    let rightVpArr = Array.from(leftVpMat.elements);
    let rightEyeWorld = [camL.position.x, camL.position.y, camL.position.z];
    if (viewMode === 'sbs' && camR) {
      camR.updateMatrixWorld(true);
      camR.matrixWorldInverse.copy(camR.matrixWorld).invert();
      const rightVpMat = new THREE.Matrix4().multiplyMatrices(camR.projectionMatrix, camR.matrixWorldInverse);
      rightViewMatArr = Array.from(camR.matrixWorldInverse.elements);
      rightProjMatArr = Array.from(camR.projectionMatrix.elements);
      rightVpArr = Array.from(rightVpMat.elements);
      rightEyeWorld = [camR.position.x, camR.position.y, camR.position.z];
    }
    const bt = this.bulletTime.getNativeMetalTransformState(camL, macroFrac);
    const envId = this.spatialEnv?.envId || 'alpine_terrace';
    const isDaylight = isReal6DofRoomId(envId);
    return {
      mode: 'splat3dgs',
      viewMode,
      bufW,
      bufH,
      leftViewMat: Array.from(camL.matrixWorldInverse.elements),
      leftProjMat: Array.from(camL.projectionMatrix.elements),
      rightViewMat: rightViewMatArr,
      rightProjMat: rightProjMatArr,
      leftVp: Array.from(leftVpMat.elements),
      rightVp: rightVpArr,
      splatModelMat: bt.splatModelMat,
      anchorWorldMat: bt.anchorWorldMat,
      leftEyeWorld: [camL.position.x, camL.position.y, camL.position.z],
      rightEyeWorld,
      headWorldPos: headWorldPos || [camL.position.x, camL.position.y, camL.position.z],
      placementMode: bt.placementMode,
      envId,
      daylightMode: isDaylight ? 1.0 : 0.0,
      floorY: bt.floorY,
      anchorPos: bt.anchorPos,
      shadowRadiusM: bt.shadowRadiusM,
      portalCenterLocal: bt.portalCenterLocal,
      portalHalfLocal: bt.portalHalfLocal,
      portalFeatherFrac: bt.portalFeatherFrac,
      splatOpacity: Math.max(0.0, Math.min(1.0, Number.isFinite(splatOpacity) ? splatOpacity : 1.0)),
      macroSharpen: bt.macroSharpen,
      holeFill: bt.placementMode === 'full' && this.bulletTime.holeFill !== false,
      k1,
      k2,
      lensShiftLeft,
      eyeAspect,
      distortZoom,
      edrPeak: this._hdrEdrPeak || 1.95,
      hdrMode: this._hdrRenderMode || 2,
      hdrAutoAmbient: Boolean(this._hdrTuning?.autoAmbient),
      hdrBrightness: Number(this._hdrTuning?.brightness || 0.0),
      hdrContrast: Number(this._hdrTuning?.contrast || 0.0),
      hdrShadowLift: Number(this._hdrTuning?.shadowLift ?? 0.0),
      hdrPeakStrength: Number(this._hdrTuning?.peakStrength ?? 0.95),
    };
  }

  _renderBulletHdrCutoutForCamera(camera, opacity = 1.0) {
    if (!this.bulletHdrCutoutMat || !this.bulletTime?.anchorGroup || !camera) return;
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    this._cutoutVpScratch.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this._btCutoutInvVpScratch.copy(this._cutoutVpScratch).invert();
    this.bulletTime.anchorGroup.updateMatrixWorld(true);
    this._btCutoutWorldToAnchorScratch.copy(this.bulletTime.anchorGroup.matrixWorld).invert();
    this._btCutoutClipToAnchorScratch.multiplyMatrices(this._btCutoutWorldToAnchorScratch, this._btCutoutInvVpScratch);
    const cu = this.bulletHdrCutoutMat.uniforms;
    cu.uClipToAnchor.value.copy(this._btCutoutClipToAnchorScratch);
    cu.uPortalCenterLocal.value.copy(this.bulletTime._portalCenterLocal);
    cu.uPortalHalfLocal.value.copy(this.bulletTime._portalHalfLocal);
    cu.uPortalFeatherFrac.value = 0.092;
    cu.uOpacity.value = Math.max(0.0, Math.min(1.0, opacity));
    this.renderer.render(this.bulletHdrCutoutScene, this.quadCam);
  }

  getRenderDiagnostics() {
    return {
      rtStereoSamples: this._rtStereoSamples || 0,
      maxSamples: Number(this.renderer?.capabilities?.maxSamples || 0),
      hasMultisampledRTT: Boolean(this._hasMultisampledRTT),
      fxaaEnabled: (this.distortMat?.uniforms?.uFxaa?.value || 0) > 0.5,
      sharpenStrength: +(this.distortMat?.uniforms?.uSharpen?.value || 0).toFixed(3),
      stereoRtW: this._stereoRtW || 0,
      stereoRtH: this._stereoRtH || 0,
    };
  }

  syncLayout(force = false) {
    const clientW = Math.max(64, this.canvas.clientWidth || window.innerWidth || 576);
    const clientH = Math.max(64, this.canvas.clientHeight || window.innerHeight || 1024);
    const maxDpr = this.captureMode
      ? 3
      : (this.viewMode === 'sbs'
        ? (this.deviceTier?.sbsMaxDpr ?? 2.5)
        : (this.deviceTier?.monoMaxDpr ?? 3.0));
    const dpr = Math.min(maxDpr, Math.max(1, window.devicePixelRatio || 1));

    if (force || clientW !== this._lastClientW || clientH !== this._lastClientH || dpr !== this._lastDpr) {
      this._lastClientW = clientW;
      this._lastClientH = clientH;
      this._lastDpr = dpr;
      // Size drawing buffer directly in physical pixels with pixelRatio=1, and enforce
      // hard per-tier absolute physical pixel ceilings (e.g., caps 4K 3840x2160 VR headsets
      // with Adreno 530 GPUs so fragment fill-rate & rtStereo never explode by 3-9x!).
      const maxBufW = this.captureMode
        ? 0
        : (this.viewMode === 'sbs' ? (this.deviceTier?.sbsMaxBufW ?? 0) : (this.deviceTier?.monoMaxBufW ?? 0));
      const maxBufH = this.captureMode
        ? 0
        : (this.viewMode === 'sbs' ? (this.deviceTier?.sbsMaxBufH ?? 0) : (this.deviceTier?.monoMaxBufH ?? 0));
      const rawBufW = Math.max(64, Math.round(clientW * dpr) & ~1);
      const rawBufH = Math.max(64, Math.round(clientH * dpr));
      const capped = clampBufferDimensions(rawBufW, rawBufH, maxBufW, maxBufH, { forceEvenW: true, minDim: 64 });
      this.renderer.setPixelRatio(1);
      this.renderer.setSize(capped.width, capped.height, false);
    }

    this.renderer.getDrawingBufferSize(this._bufSize);
    const bufW = Math.max(64, Math.round(this._bufSize.x));
    const bufH = Math.max(64, Math.round(this._bufSize.y));

    if (!force && bufW === this._lastBufW && bufH === this._lastBufH) {
      return;
    }
    this._lastBufW = bufW;
    this._lastBufH = bufH;

    if (!this.meta) return;
    this._syncWindowWorldMetrics();

    // Size LDI3 interior portal RT:
    // - In Mono mode: preserve exact source-fit pixel dimensions (guarantees >=40dB Center PSNR on 576x1024!).
    // - In SBS mode: size cleanly to per-eye window footprint (capped for crisp 60fps dual-eye throughput).
    const ws = this.meta.winSpec;
    const vw = this.meta.vision_window;
    const srcW = this.meta.src_width;
    const srcH = this.meta.src_height;

    let rtW;
    let rtH;
    if (this.viewMode === 'sbs') {
      const isMobileUa = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
      const eyeW = Math.max(64, bufW >> 1);
      const srcLong = Math.max(ws.winW, ws.winH);
      // Preserve crisp full-HD eye pixel density when leaning close in 6DoF (no 640px mobile blur bottleneck!)
      const targetCap = isMobileUa ? 1080 : 1440;
      const footprintEdge = Math.round(Math.max(eyeW, bufH) * (isMobileUa ? 1.0 : 1.05));
      const maxEdge = Math.min(targetCap, Math.max(512, Math.min(srcLong, Math.max(footprintEdge, 768))));
      const aspect = ws.winW / Math.max(1, ws.winH);
      if (aspect >= 1) {
        rtW = Math.max(64, Math.round(maxEdge));
        rtH = Math.max(64, Math.round(maxEdge / aspect));
      } else {
        rtH = Math.max(64, Math.round(maxEdge));
        rtW = Math.max(64, Math.round(maxEdge * aspect));
      }
    } else {
      const minInset = Math.min(ws.insetLeft, ws.insetRight, ws.insetTop, ws.insetBottom);
      const outerPad = minInset < 0.04 ? Math.round(Math.min(bufW, bufH) * 0.035) : 0;
      const availW = Math.max(32, bufW - 2 * outerPad);
      const availH = Math.max(32, bufH - 2 * outerPad);
      const fitScale = Math.min(availW / srcW, availH / srcH);
      const ww = Math.max(2, ws.normW * srcW * fitScale);
      const wh = Math.max(2, ws.normH * srcH * fitScale);
      const capScale = Math.min(1.0, 1440 / Math.max(ww, wh, 1));
      rtW = Math.max(2, Math.round(ww * capScale));
      rtH = Math.max(2, Math.round(wh * capScale));
    }

    const minRtDim = Math.min(rtW, rtH);
    const cornerRatio = vw.corner_radius_ratio ?? 0.04;
    const featherRatio = this.featherOverride ?? vw.feather_window_ratio ?? 0.03;
    const glowOutRatio = vw.glow_outward_ratio ?? 0.08;
    this._winRectPx.w = rtW;
    this._winRectPx.h = rtH;
    this._winRectPx.cornerPx = cornerRatio * minRtDim;
    this._winRectPx.featherPx = featherRatio * minRtDim;
    this._winRectPx.glowOutPx = glowOutRatio * minRtDim;

    if (rtW !== this.rtW || rtH !== this.rtH) {
      this.rtW = rtW;
      this.rtH = rtH;
      this.rtScene.setSize(rtW, rtH);
      this.rtSceneRight.setSize(rtW, rtH);
      this.rtCov.setSize(rtW, rtH);
      this.covBuf = new Uint8Array(rtW * rtH * 4);
      this._capturePixels = null;
      this._captureImgData = null;
    }
  }

  _buildWorldProjection(camera, tanHalfFovY, aspect, ndcLensShiftX, nearM = 0.025, isRightEye = false, isSbs = false) {
    const near = Math.max(0.005, Math.min(0.045, Number.isFinite(nearM) ? nearM : 0.025));
    const ndcShift = isRightEye ? -(Number.isFinite(ndcLensShiftX) ? ndcLensShiftX : 0.0) : (Number.isFinite(ndcLensShiftX) ? ndcLensShiftX : 0.0);
    const frustum = buildAsymmetricEyeFrustum({
      tanHalfFovY,
      aspect,
      ndcShift,
      isRightEye,
      isSbs,
      near,
      far: 80.0,
    });
    const m = camera.projectionMatrix.elements;
    for (let i = 0; i < 16; i++) {
      m[i] = frustum.elements[i];
    }
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  }

  _updateCapsuleVisuals(gazeState) {
    this._lastGazeState = gazeState || null;
    if (!gazeState || (!gazeState.visible && !gazeState.reticleVisible && !gazeState.recenterVisible)) {
      this.capsuleMesh.visible = false;
      this.drawerMesh.visible = false;
      if (this.recenterMesh) this.recenterMesh.visible = false;
      this.reticleMesh.visible = false;
      return;
    }
    if (gazeState.textureDirty && this.capsuleTex) {
      this.capsuleTex.needsUpdate = true;
    }
    if (gazeState.drawerTextureDirty && this.drawerTex) {
      this.drawerTex.needsUpdate = true;
    }
    if (gazeState.recenterTextureDirty && this.recenterTex) {
      this.recenterTex.needsUpdate = true;
    }

    if (gazeState.dockVisible !== false && gazeState.capsuleAlpha > 0.005 && this.capsuleTex) {
      const dp = gazeState.dockPos || this.getCapsuleWorldLayout().pos;
      this.capsuleMesh.position.set(dp[0], dp[1], dp[2]);
      const dockScale = Number.isFinite(gazeState.dockScale) && gazeState.dockScale > 0 ? gazeState.dockScale : 1.0;
      // Preserve exact per-axis world aspect ratio when folded into a 1:1 circular foot-dot (zero squished ellipse!)
      const scaleX = (Number.isFinite(gazeState.dockHalfW) && gazeState.dockHalfW > 0)
        ? (gazeState.dockHalfW / CAPSULE_HALF_W)
        : dockScale;
      const scaleY = (Number.isFinite(gazeState.dockHalfH) && gazeState.dockHalfH > 0)
        ? (gazeState.dockHalfH / CAPSULE_HALF_H)
        : dockScale;
      this.capsuleMesh.scale.set(scaleX, scaleY, 1.0);
      if (gazeState.dockQuat && gazeState.dockQuat.length >= 4) {
        this.capsuleMesh.quaternion.set(
          gazeState.dockQuat[0],
          gazeState.dockQuat[1],
          gazeState.dockQuat[2],
          gazeState.dockQuat[3]
        );
      } else {
        this.capsuleMesh.rotation.set(0, gazeState.dockYawRad || 0, 0);
      }
      this.capsuleMat.uniforms.uAlpha.value = gazeState.capsuleAlpha;
      this.capsuleMesh.visible = true;
    } else {
      this.capsuleMesh.visible = false;
    }

    if (gazeState.drawerVisible && gazeState.drawerAlpha > 0.005 && this.drawerTex) {
      const drp = gazeState.drawerPos;
      this.drawerMesh.position.set(drp[0], drp[1], drp[2]);
      if (gazeState.drawerQuat && gazeState.drawerQuat.length >= 4) {
        this.drawerMesh.quaternion.set(
          gazeState.drawerQuat[0],
          gazeState.drawerQuat[1],
          gazeState.drawerQuat[2],
          gazeState.drawerQuat[3]
        );
      } else {
        this.drawerMesh.rotation.set(0, gazeState.drawerYawRad || 0, 0);
      }
      this.drawerMat.uniforms.uAlpha.value = gazeState.drawerAlpha;
      this.drawerMesh.visible = true;
    } else {
      this.drawerMesh.visible = false;
    }

    if (this.recenterMesh && gazeState.recenterVisible && (gazeState.recenterAlpha ?? 1) > 0.005 && this.recenterTex && gazeState.recenterPos) {
      const rcp = gazeState.recenterPos;
      this.recenterMesh.position.set(rcp[0], rcp[1], rcp[2]);
      const rScaleX = (Number.isFinite(gazeState.recenterHalfW) && gazeState.recenterHalfW > 0)
        ? (gazeState.recenterHalfW / RECENTER_HALF_W)
        : 1.0;
      const rScaleY = (Number.isFinite(gazeState.recenterHalfH) && gazeState.recenterHalfH > 0)
        ? (gazeState.recenterHalfH / RECENTER_HALF_H)
        : 1.0;
      this.recenterMesh.scale.set(rScaleX, rScaleY, 1.0);
      if (gazeState.recenterQuat && gazeState.recenterQuat.length >= 4) {
        this.recenterMesh.quaternion.set(
          gazeState.recenterQuat[0],
          gazeState.recenterQuat[1],
          gazeState.recenterQuat[2],
          gazeState.recenterQuat[3]
        );
      } else {
        this.recenterMesh.rotation.set(0, gazeState.recenterYawRad || 0, 0);
      }
      this.recenterMat.uniforms.uAlpha.value = gazeState.recenterAlpha ?? 1.0;
      this.recenterMesh.visible = true;
    } else if (this.recenterMesh) {
      this.recenterMesh.visible = false;
    }

    if (gazeState.reticleVisible) {
      const rz = Number.isFinite(gazeState.reticleZ) ? gazeState.reticleZ : (this.getCapsuleWorldLayout().pos[2] + 0.012);
      this.reticleMesh.position.set(gazeState.reticleX, gazeState.reticleY, rz);
      if (gazeState.reticleQuat && gazeState.reticleQuat.length >= 4) {
        this.reticleMesh.quaternion.set(
          gazeState.reticleQuat[0],
          gazeState.reticleQuat[1],
          gazeState.reticleQuat[2],
          gazeState.reticleQuat[3]
        );
      } else {
        this.reticleMesh.rotation.set(0, gazeState.reticleYawRad || 0, 0);
      }
      this.reticleMat.uniforms.uAlpha.value = gazeState.reticleAlpha;
      this.reticleMat.uniforms.uDwellProgress.value = gazeState.dwellProgress;
      this.reticleMat.uniforms.uWarn.value = gazeState.reticleWarn ? 1.0 : 0.0;
      this.reticleMesh.visible = true;
    } else {
      this.reticleMesh.visible = false;
    }
  }

  _renderLdiEye(targetRt, portalPose) {
    const r = this.renderer;
    this._attachLdiToOffscreen();
    this.ldiMesh.setDebugCoverage(false);
    applyKooimaCamera(
      this.ldiCamera,
      portalPose.vx,
      portalPose.vy,
      portalPose.vz,
      this.meta.intrinsics,
      this.meta.winSpec
    );
    r.setScissorTest(false);
    r.setRenderTarget(targetRt);
    r.setViewport(0, 0, this.rtW, this.rtH);
    r.setClearColor(0x000000, 1.0);
    r.clear(true, true, false);
    r.render(this.ldiScene, this.ldiCamera);
  }

  setCurrentVideoTime(tSec) {
    if (Number.isFinite(tSec) && tSec >= 0) {
      this._currentVideoTimeSec = tSec;
    }
  }

  _updateActiveShotParams(dtSec) {
    if (!this.meta) return;
    const sh = resolveShotAtTime(this.meta, this._currentVideoTimeSec);
    this._activeShotId = (sh && Number.isFinite(sh.shot_id)) ? sh.shot_id : null;
    const targetZfg = (sh && Number.isFinite(sh.z_fg_m) && sh.z_fg_m > 0.15)
      ? sh.z_fg_m
      : (this.meta.box?.z_fg_m || 1.25);
    const targetZbg = (sh && Number.isFinite(sh.z_bg_m) && sh.z_bg_m > targetZfg + 0.05)
      ? sh.z_bg_m
      : (Number.isFinite(this.meta.box?.z_bg_m) && this.meta.box.z_bg_m > targetZfg + 0.05
        ? this.meta.box.z_bg_m
        : targetZfg * 1.72);
    const targetFgFrac = (sh && Number.isFinite(sh.fg_frac))
      ? Math.max(0.0, Math.min(1.0, sh.fg_frac))
      : 0.45;
    const targetCone = (sh && Number.isFinite(sh.safe_cone_deg) && sh.safe_cone_deg >= 4.0)
      ? sh.safe_cone_deg
      : (this.meta.box?.cone_half_angle_deg || 12.5);
    if (!Number.isFinite(this._shotZfgSmooth)) {
      this._shotZfgSmooth = targetZfg;
      this._shotZbgSmooth = targetZbg;
      this._shotFgFracSmooth = targetFgFrac;
      this._shotConeDegSmooth = targetCone;
      return;
    }
    const alpha = 1.0 - Math.exp(-Math.max(0.001, dtSec) / 0.15); // ~150ms smooth shot cut transition
    this._shotZfgSmooth += (targetZfg - this._shotZfgSmooth) * alpha;
    this._shotZbgSmooth = Number.isFinite(this._shotZbgSmooth)
      ? (this._shotZbgSmooth + (targetZbg - this._shotZbgSmooth) * alpha)
      : targetZbg;
    this._shotFgFracSmooth = Number.isFinite(this._shotFgFracSmooth)
      ? (this._shotFgFracSmooth + (targetFgFrac - this._shotFgFracSmooth) * alpha)
      : targetFgFrac;
    this._shotConeDegSmooth += (targetCone - this._shotConeDegSmooth) * alpha;
  }

  _renderGlowPass(useDirectVideoTex = false) {
    const r = this.renderer;
    const isDaylight = isReal6DofRoomId(this.spatialEnv.envId);
    const needGlow = (this.portalMat.uniforms.uGlowIntensity.value ?? 0) > 0.0005 || this.spatialEnv.envId !== 'calib_room';
    if (!needGlow) return;
    // In bright daylight rooms without glass casing, dark-room glow spill is 0: skip after initial seed!
    if (useDirectVideoTex && isDaylight && !this.vrCalib.boxFrame && this._glowSeeded) {
      return;
    }
    // Throttle ambient bounce blur to ~15Hz on mobile GPUs (imperceptible on 32x32 soft blur, saves 3 draw passes/frame)
    const nowMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (useDirectVideoTex && this._glowSeeded && this.deviceTier?.id !== 'desktop_hd' && (nowMs - this._lastGlowMs) < 66) {
      return;
    }
    this._lastGlowMs = nowMs;
    if (useDirectVideoTex && this.texture && this.meta?.layer_rects) {
      const lr = this.meta.layer_rects[1] || this.meta.layer_rects[0];
      const rect = lr?.rgb || [0, 0, 1, 1];
      this.glowMat.uniforms.uSrc.value = this.texture;
      this.glowMat.uniforms.uSrcRect.value.set(rect[0], rect[1], rect[2], rect[3]);
    } else {
      this.glowMat.uniforms.uSrc.value = this.rtScene.texture;
      this.glowMat.uniforms.uSrcRect.value.set(0, 0, 1, 1);
    }
    r.setScissorTest(false);
    // Pass 1: 13-tap pre-filtered downsample -> rtGlow (32x32)
    r.setRenderTarget(this.rtGlow);
    r.setViewport(0, 0, 32, 32);
    r.render(this.glowScene, this.quadCam);
    // Pass 2: Wide horizontal Gaussian blur -> rtGlowBlur (32x32)
    this.glowBlurMat.uniforms.uSrc.value = this.rtGlow.texture;
    this.glowBlurMat.uniforms.uDir.value.set(1.0, 0.0);
    r.setRenderTarget(this.rtGlowBlur);
    r.setViewport(0, 0, 32, 32);
    r.render(this.glowBlurScene, this.quadCam);
    // Pass 3: Wide vertical Gaussian blur -> rtGlow (32x32) (zero pixel structure -> zero streaks!)
    this.glowBlurMat.uniforms.uSrc.value = this.rtGlowBlur.texture;
    this.glowBlurMat.uniforms.uDir.value.set(0.0, 1.0);
    r.setRenderTarget(this.rtGlow);
    r.setViewport(0, 0, 32, 32);
    r.render(this.glowBlurScene, this.quadCam);
    this._glowSeeded = true;
  }

  /**
   * Computes exact 1:1 isotropic rigid-body Apple Vision Spatial Portal placement for one eye.
   *
   * Optical invariants ("打破异次元壁" — True Dimensional Portal):
   *   1. STRICTLY ISOTROPIC 1:1:1 METRIC SCALE (`scaleSz === scaleS`): NEVER squashes Z relative to XY
   *      when leaning close (eliminates 4.4x close-up pancake/depth distortion!).
   *   2. STRICTLY ZERO AFFINE SHEAR (`shearX === 0, shearY === 0, scaleZ === 1.0`): NEVER skews faces
   *      diagonally when moving sideways close up!
   *   3. Subject sits naturally recessed BEHIND the frameless portal aperture (`zFg > zPortal`) so moving
   *      closer expands the portal around your view while keeping the person inside 100% rigid & undistorted.
   */
  _computeDirectPortalEye(hx, hy, hz, eyeOffX, eyeOffY, eyeOffZ, useRecessReveal, stereoScale, parallaxGain, poseOut) {
    const m = this.winMetrics;
    const intr = this.meta.intrinsics;
    const ws = this.meta.winSpec;
    const box = this.meta.box;

    // Place virtual frameless portal plane strictly in front of the nearest foreground point (`zNear`)
    // so hands/arms NEVER poke out in front of the portal glass into your nose!
    const zFg = Number.isFinite(this._shotZfgSmooth) && this._shotZfgSmooth > 0.15
      ? this._shotZfgSmooth
      : (box.z_fg_m || 0.718);
    const zNear = (Number.isFinite(box.z_near_m) && box.z_near_m > 0.15) ? Math.min(zFg, box.z_near_m) : (zFg * 0.88);
    // Unified world-coordinate anchor across BOTH BG-ON (`false`) and BG-OFF (`true`):
    // Anchor LDI3 subject plane `z = zFg` directly at `Z_local = 0` (`winCenterW`) in both modes so
    // toggling background removal NEVER shifts the subject forward/backward or changes physical scale!
    // Projective background-fill invariant (`scaleSz * zFg <= winDistM * 0.98`) remains strictly exact.
    const zPortal = Math.max(0.15, zFg);
    const xL = ((ws.x0 - intr.cx) / intr.fx) * zPortal;
    const xR = ((ws.x1 - intr.cx) / intr.fx) * zPortal;
    const yB = ((intr.cy - ws.y1) / intr.fy) * zPortal;
    const yT = ((intr.cy - ws.y0) / intr.fy) * zPortal;
    const cxLdi = 0.5 * (xL + xR);
    const cyLdi = 0.5 * (yB + yT);
    const wLdi = Math.max(0.05, xR - xL);
    const scaleS = m.widthM / wLdi;
    // Constant rigid Z scale satisfying the exact projective background-fill invariant (`scaleSz * zPortal <= winDistM`):
    // 1) Guarantees L0 background fills 100.0% of the frameless portal edge-to-edge (zero exterior grass bleeding inside!).
    // 2) Stays 100% CONSTANT across all head Z distances (never dynamically squashes depth as you lean closer!).
    const scaleSz = Math.min(scaleS, (m.winDistM * 0.98) / Math.max(0.15, zPortal));

    const sScale = Math.max(0.0, Math.min(2.5, Number.isFinite(stereoScale) ? stereoScale : 1.0));
    const pGain = Math.max(0.4, Math.min(3.0, Number.isFinite(parallaxGain) ? parallaxGain : 1.0));

    const dzHeadReal = Math.max(0.05, hz + m.winDistM);
    const exReal = hx * pGain + eyeOffX * sScale;
    const eyReal = hy * pGain + eyeOffY * sScale;
    const dzReal = Math.max(0.05, dzHeadReal + eyeOffZ * sScale);

    // STRICTLY ZERO AFFINE SHEAR: 100% pure Euclidean rigid-body 3D world behind the frameless portal!
    const shearX = 0.0;
    const shearY = 0.0;
    const scaleZ = 1.0;

    const out = this._portalEyeScratch;
    out.safeEx = exReal;
    out.safeEy = eyReal;
    out.safeDz = dzReal;
    out.shearX = shearX;
    out.shearY = shearY;
    out.scaleZ = scaleZ;
    out.zPortal = zPortal;
    out.zFg = zFg;
    out.zNear = zNear;
    out.scaleS = scaleS;
    out.scaleSz = scaleSz;
    out.cxLdi = cxLdi;
    out.cyLdi = cyLdi;
    out.xSatFrac = 0.0;
    out.zSatFrac = 0.0;

    // Populate diagnostic LDI-space virtual pose scratch (keeps getLastStereoState() 100% accurate!)
    if (poseOut) {
      const invS = 1.0 / Math.max(1e-4, scaleS);
      const vx = exReal * invS;
      const vy = eyReal * invS;
      const vz = zPortal - dzReal * invS;
      const g = box.g || 0.53;
      poseOut.vx = vx;
      poseOut.vy = vy;
      poseOut.vz = vz;
      poseOut.dxM = vx / Math.max(1e-4, g);
      poseOut.dyM = vy / Math.max(1e-4, g);
      poseOut.dzM = vz / Math.max(1e-4, g);
      poseOut.g = g;
      poseOut.sd = 0;
    }
    return out;
  }

  /**
   * Smooth C1 physical-cushion + optical macro telephoto curve:
   * - For `dRaw >= dKnee`: 1:1 pure physical walk-in (`dPhys = dRaw`, `macroZoom = 1.0`).
   * - For `dRaw < dKnee`: gently cushions the physical camera asymptotically to `dMin` (~4.2 cm in front of the
   *   character's eye so it NEVER clips through the mesh!) while seamlessly engaging optical macro telephoto
   *   magnification (`1.0x -> maxZoom`) with exact C1 speed continuity — ZERO air wall, letting a single eye
   *   fill 100% of the screen on wide shots, close-ups, SBS VR, AND Bullet-Time 3DGS!
   */
  _computeMacroCloseUp(dRaw, dKnee = 0.42, _dMin = 0.24, _maxZoom = 1.0) {
    const isSbs = Math.abs(dKnee - 0.52) < 0.02;
    const isBulletScene = !isSbs && Math.abs(dKnee - 0.36) < 0.02;
    return computeNearFieldCushion(dRaw, { isSbs, isBulletScene });
  }

  _getSubjectFrontWorldZ() {
    const m = this.winMetrics;
    const winDistM = m ? m.winDistM : (this.vrCalib.windowDistM || 1.40);
    const isSbs = this.viewMode === 'sbs';
    const isBulletScene = Boolean(this.bulletTime?.active && this.bulletTime?.ready && this.bulletTime.placementMode === 'scene');
    const dKnee = isSbs ? 0.52 : (isBulletScene ? 0.36 : 0.42);
    const dMin = isSbs ? 0.34 : (isBulletScene ? 0.20 : 0.24);
    if (this.bulletTime && this.bulletTime.active && this.bulletTime.ready) {
      const sub = this.bulletTime.moment?.subject;
      const anchorZ = Math.abs(this.bulletTime.anchorGroup?.position?.z || winDistM);
      let frontHalfDepth = 0.08;
      if (sub && Array.isArray(sub.bounds_min_cv)) {
        const zCore = Math.max(0.20, Math.abs(Number(sub.centroid_gl?.[2]) || Number(sub.z_core_median_m) || 0.60));
        const frontProtrusion = Math.max(0.04, Math.min(0.45, zCore - Number(sub.bounds_min_cv[2])));
        const sc = this.bulletTime.anchorGroup?.scale?.x || 1.0;
        frontHalfDepth = Math.min(anchorZ * 0.42, frontProtrusion * sc);
      }
      const frontWorldZ = Math.max(0.35, anchorZ - frontHalfDepth);
      return {
        isBullet: true,
        isBulletScene,
        frontWorldZ,
        frontHalfDepth,
        dKnee,
        dMin,
        maxZoom: 1.0,
        macroTravelM: Math.max(0.50, (anchorZ + 0.44) - frontWorldZ),
      };
    }
    if (!this.meta || !m) {
      return {
        isBullet: false,
        isBulletScene: false,
        frontWorldZ: winDistM + 0.18,
        frontDepthBehindGlassW: 0.18,
        dKnee,
        dMin,
        maxZoom: 1.0,
        macroTravelM: 0.42,
      };
    }
    const cooptOptics = resolveCooptOpticsDefaults(this.meta);
    let frontDepthBehindGlassW;
    if (cooptOptics.subjectFrontOffsetM !== null) {
      frontDepthBehindGlassW = cooptOptics.subjectFrontOffsetM;
    } else {
      const pe = this._computeDirectPortalEye(0, 0, 0, 0, 0, 0, true, 1.0, 1.0, null);
      const zFgRef = pe.zFg || pe.zPortal;
      const zSubjectFrontLdi = Math.max(pe.zPortal + 0.025, zFgRef * 0.945);
      frontDepthBehindGlassW = Math.max(0.05, Math.min(0.55, (zSubjectFrontLdi - pe.zPortal) * (pe.scaleSz || pe.scaleS)));
    }
    return {
      isBullet: false,
      isBulletScene: false,
      frontWorldZ: winDistM + frontDepthBehindGlassW,
      frontDepthBehindGlassW,
      dKnee,
      dMin,
      maxZoom: 1.0,
      macroTravelM: 0.42,
    };
  }

  _computeActiveMacroState(hx, hy, hz) {
    const info = this._getSubjectFrontWorldZ();
    const m = this.winMetrics;
    let localX = hx;
    let localY = hy;
    let distToWindow = Math.abs(hz + info.frontWorldZ);
    let dRaw = distToWindow;
    if (info.isBullet && this.bulletTime?.anchorGroup) {
      const ap = this.bulletTime.anchorGroup.position;
      this._localHeadScratch.set(hx - ap.x, hy - ap.y, hz - ap.z).applyQuaternion(this.bulletTime._placeQuatInv);
      localX = this._localHeadScratch.x;
      localY = this._localHeadScratch.y;
      const bRight = new THREE.Vector3(1, 0, 0).applyQuaternion(this.bulletTime._placeQuat).normalize();
      const bUp = new THREE.Vector3(0, 1, 0).applyQuaternion(this.bulletTime._placeQuat).normalize();
      distToWindow = computeDistanceToBoundedWindow([hx, hy, hz], ap, bRight, bUp, 0.36, 0.72);
      dRaw = Math.max(0.0, distToWindow - (info.frontHalfDepth || 0.08));
      this._macroNormalScratch.set(0, 0, 1).applyQuaternion(this.bulletTime._placeQuat).normalize();
    } else {
      this._localHeadScratch.set(
        hx - this._winCenterWScratch.x,
        hy - this._winCenterWScratch.y,
        hz - this._winCenterWScratch.z
      ).applyQuaternion(this._winQuatInv);
      localX = this._localHeadScratch.x;
      localY = this._localHeadScratch.y;
      // Use exact bounded-window Euclidean distance so tilted/oblique placements (pitch=-90°, yaw=±85°)
      // NEVER collapse rawDistM <= 0 or push the camera sideways!
      distToWindow = computeDistanceToBoundedWindow(
        [hx, hy, hz],
        this._winCenterWScratch,
        this._winRightW,
        this._winUpW,
        m ? m.halfW : 0.60,
        m ? m.halfH : 0.35
      );
      const insideWinXy = !m || (Math.abs(localX) <= m.halfW * 1.15 && Math.abs(localY) <= m.halfH * 1.15);
      const signedToSubject = this._localHeadScratch.z + (info.frontDepthBehindGlassW ?? 0.18);
      dRaw = (insideWinXy && this._localHeadScratch.z < 0.0)
        ? Math.min(distToWindow, Math.abs(signedToSubject))
        : distToWindow;
      this._macroNormalScratch.copy(this._winNormalW);
    }
    const inCloseXY = !m || (
      Math.abs(localX) <= Math.max(m.halfW * 2.2, 0.85) &&
      Math.abs(localY) <= Math.max(m.halfH * 1.8, 0.70)
    );
    const normalX = this._macroNormalScratch.x;
    const normalY = this._macroNormalScratch.y;
    const normalZ = this._macroNormalScratch.z;
    if (this.captureMode || !inCloseXY) {
      const zNearM = distToWindow < 0.12
        ? Math.max(0.005, Math.min(0.0144, distToWindow * 0.12))
        : Math.max(0.010, Math.min(0.045, Math.max(0.05, dRaw) * 0.12));
      return { ...info, inCloseXY, distToWindow, dRaw, dPhys: dRaw, dEff: Math.max(0.04, dRaw), closeFrac: 0.0, zNearM, macroZoom: 1.0, excessM: 0.0, normalX, normalY, normalZ };
    }
    const mc = computeNearFieldCushion(dRaw, {
      isSbs: this.viewMode === 'sbs',
      isBulletScene: Boolean(info.isBulletScene),
    });
    return { ...info, inCloseXY, distToWindow, dRaw, ...mc, normalX, normalY, normalZ };
  }

  /**
   * Computes the full zero-air-wall forward Z travel limit (meters from origin) covering BOTH
   * physical walk-in right up to the character's eye surface AND seamless C1 optical macro zoom
   * ("近到整个屏幕只对着一个眼睛看") across wide shots, close-ups, SBS VR, and Bullet-Time 3DGS.
   */
  getSubjectCloseUpLimitM() {
    const info = this._getSubjectFrontWorldZ();
    if (!info.isBullet) {
      const cooptOptics = resolveCooptOpticsDefaults(this.meta);
      if (cooptOptics.subjectCloseUpLimitM !== null) {
        return Math.max(0.45, +(info.frontWorldZ - cooptOptics.subjectCloseUpLimitM).toFixed(3));
      }
    }
    return Math.max(0.85, +(info.frontWorldZ + info.macroTravelM).toFixed(3));
  }

  /**
   * Renders one complete eye (Mono or Stereo L/R) using True Direct WebGL2 Apple Vision Spatial Portal
   * (zero 穿模 — no depth-intruding inner window tunnel!) + Seamless Bullet-Time 3DGS Spatial Mode:
   *   Pass A: 3D Virtual 6DoF Spatial Environment + optional slim Apple Vision Liquid-Glass Bezel (strictly outside aperture)
   *   Pass B-D (when video portal opacity > 0.01): Stencil aperture -> Depth clear -> Direct 3D LDI3 with Apple Vision
   *            ray-plane C2 soft feathering & dual-stage oblique relief relaxation (zero snake-chin / fat-shoulder warping!)
   *            OR seamless walk-through macro mode when the viewer steps past the glass right up to a single eye!
   *   OR Bullet-Time 3DGS Pass (when Bullet Time active): Hardware depth-tested SparkJS 3DGS splat + grounded floor shadow
   *   Pass E: Floating 3D VR Gaze-Dwell Capsule HUD & Reticle on top
   */
  _renderDirectPortalEye(hx, hy, hz, eyeOffX, eyeOffY, eyeOffZ, tanHalfFovY, aspect, ndcLensShiftX, poseOut, stereoScale, parallaxGain, depthRelief, eyePxW = 512, eyePxH = 512, nativeMetalCutout = false, eyeOpt = null) {
    const r = this.renderer;
    const m = this.winMetrics;
    const isDaylight = isReal6DofRoomId(this.spatialEnv.envId);
    const effImmersiveFade = (this.captureMode ? 0.0 : this._immersionFade);
    const effectiveDaylight = isDaylight ? 1.0 : 0.0;
    const bgRemoved = Boolean(this._videoBgRemoved);
    const showCasing = !bgRemoved && Boolean(this.vrCalib.boxFrame) && effImmersiveFade < 0.25 && this.spatialEnv.envId !== 'vision_void';

    // Overlapping C2 cross-fade in Mono (simultaneous video -> 3DGS dissolve, zero empty-room dip!)
    // and split-phase fast fade in SBS (avoids double stereo LDI3 + stereo 3DGS pass on mobile VR boxes).
    const bulletFade = Math.max(0.0, Math.min(1.0, Number(this.bulletTime.fade) || 0.0));
    const isSbsEye = Boolean(eyeOpt?.isSbs);
    const smoothBf = bulletFade * bulletFade * (3.0 - 2.0 * bulletFade);
    const portalOpacity = (!this.ldiMesh)
      ? 0.0
      : (isSbsEye
        ? (bulletFade <= 0.5 ? Math.max(0.0, 1.0 - bulletFade * 2.0) : 0.0)
        : ((this.bulletTime.ready || !this.bulletTime.active) ? Math.max(0.0, 1.0 - smoothBf) : 1.0));
    const bulletOpacity = isSbsEye
      ? (bulletFade > 0.5 ? Math.min(1.0, (bulletFade - 0.5) * 2.0) : 0.0)
      : (this.bulletTime.ready ? smoothBf : 0.0);
    const showPortalWindow = portalOpacity > 0.01;
    const drawBullet3dgs = bulletOpacity > 0.01 && this.bulletTime.ready;

    // Real-scale C1 near-field approach cushion along window/3DGS normal with constant eye FOV (`macroZoom === 1.0`).
    const macroState = this._computeActiveMacroState(hx, hy, hz);
    const macroPushM = macroState.dPhys - macroState.dRaw;
    const effHx = hx + (macroState.normalX ?? 0) * macroPushM;
    const effHy = hy + (macroState.normalY ?? 0) * macroPushM;
    const effHz = hz + (macroState.normalZ ?? 1) * macroPushM;
    const effTanHalfFovY = tanHalfFovY;
    const exWorld = effHx + eyeOffX;
    const eyWorld = effHy + eyeOffY;
    const ezWorld = effHz + eyeOffZ;

    // Transform viewer head & eye offset into window-local space so arbitrary pitch/yaw/roll placements
    // (upright, tilted, floor-flat, ceiling, custom) preserve exact distortion-free viewing envelope & optics!
    this._localHeadScratch.set(
      effHx - this._winCenterWScratch.x,
      effHy - this._winCenterWScratch.y,
      effHz - this._winCenterWScratch.z
    ).applyQuaternion(this._winQuatInv);
    this._localEyeOffScratch.set(eyeOffX, eyeOffY, eyeOffZ).applyQuaternion(this._winQuatInv);
    const localHx = this._localHeadScratch.x;
    const localHy = this._localHeadScratch.y;
    const dzToGlass = this._localHeadScratch.z;
    const localHzRel = dzToGlass - m.winDistM;

    // Compute exact rigid portal geometry using cushioned physical eye position so viewing envelope & close-up
    // walk-through stay anchored to the subject's true eye surface with ZERO clipping!
    const bgDepthExpand = Math.min(1.32, this.meta.bg_depth_restore || 1.0);
    const pe = this._computeDirectPortalEye(
      localHx, localHy, localHzRel,
      this._localEyeOffScratch.x, this._localEyeOffScratch.y, this._localEyeOffScratch.z,
      true,
      stereoScale,
      parallaxGain,
      poseOut
    );
    const subjectDepthBehindGlassW = Math.max(0.06, Math.min(Math.max(0.55, m.winDistM * 0.55), ((pe.zFg || pe.zPortal) - pe.zPortal) * (pe.scaleSz || pe.scaleS)));
    const dzToSubject = dzToGlass + subjectDepthBehindGlassW;
    // Generous close-inspection XY zone so shifting laterally to aim at an eye or stepping sideways close-up
    // NEVER flips `isFrontSide = false` and NEVER makes the character disappear!
    const inCloseInspectionZone = macroState.inCloseXY;
    const isFrontSide = inCloseInspectionZone ? (dzToSubject > -0.02) : (dzToGlass > 0.03);

    // Shared viewing envelope, anti-stretch relief budgets & wide-angle policy (identical across WebGL2 & iOS Metal!)
    const rel = this._computePortalReliefState({
      localHx,
      localHy,
      localHzRel,
      dzToGlass,
      dzToSubject,
      subjectDepthBehindGlassW,
      inCloseInspectionZone,
      pe,
      depthRelief,
      showCasing,
    });
    const {
      glassDissolve,
      usePortalStencil,
      apertureExpand,
      viewEnv,
      shaderReliefAtten,
      bgReliefAtten,
      zFgRef,
      zFgCutout,
      macroFrac,
      macroClose,
      effBgDepthExpand,
      frustumFeather,
      fgReliefIso,
      bgPlaneZ,
      bgSepBoost,
      l1MaxDeltaZ,
      l0MaxDeltaZ,
      physicalDepth,
      effInternalReliefAtten,
      cliffGuardMin,
      flatPlaneZ,
      bgFlatZ,
      zBgBorder,
      wallFade,
      jambsActive,
    } = rel;
    this.stencilApertureGroup.scale.set(apertureExpand, apertureExpand, 1.0);

    // Dynamically tighten camera near plane down to 0.005m when distToWindow < 0.12m so close detail never clips!
    const dynNearM = Math.max(
      0.005,
      Math.min(0.045, Number.isFinite(macroState.zNearM) ? macroState.zNearM : Math.max(0.04, macroState.distToWindow ?? dzToSubject) * 0.12)
    );

    this._eyePosScratch.set(exWorld, eyWorld, ezWorld);
    this.worldCamera.position.copy(this._eyePosScratch);
    this.worldCamera.quaternion.copy(this._headQuatScratch);
    this.worldCamera.updateMatrixWorld(true);
    this.worldCamera.matrixWorldInverse.copy(this.worldCamera.matrixWorld).invert();
    this._buildWorldProjection(
      this.worldCamera,
      effTanHalfFovY,
      aspect,
      ndcLensShiftX,
      dynNearM,
      Boolean(eyeOpt?.isRightEye),
      Boolean(eyeOpt?.isSbs)
    );

    // Update shader eye uniforms
    if (this.boxFrameMat) {
      this.boxFrameMat.uniforms.uEyeWorldPos.value.copy(this._eyePosScratch);
      this.boxFrameMat.uniforms.uDaylightMode.value = effectiveDaylight;
    }
    if (this.backPanelMat) {
      this.backPanelMat.uniforms.uEyeWorldPos.value.copy(this._eyePosScratch);
    }
    if (this.portalRimMat) {
      const ru = this.portalRimMat.uniforms;
      ru.uEyeWorldPos.value.copy(this._eyePosScratch);
      ru.uDaylightMode.value = effectiveDaylight;
      ru.uHasCasing.value = showCasing ? 1.0 : 0.0;
      ru.uImmersiveFade.value = effImmersiveFade;
      ru.uPortalOpacity.value = portalOpacity * (1.0 - glassDissolve);
      ru.uOutOfConeLevel.value = showPortalWindow ? viewEnv.outOfConeLevel : 0.0;
      ru.uGuideDir.value.set(viewEnv.dirX, viewEnv.dirY);
    }

    // Configure worldScene visibility (smoothly fade out outer bezel/rim before disabling portal stencil;
    // when videoBgRemoved === true, skip boxFrame/portalRim/backPanels/chromeBar and ground subject with contact shadow!)
    this.windowMesh.visible = false;
    this.boxFrameGroup.visible = !bgRemoved && showPortalWindow && showCasing && usePortalStencil && glassDissolve < 0.90;
    this.backPanelMesh.visible = !bgRemoved && showPortalWindow && showCasing && !isFrontSide;
    this.backPanelThinMesh.visible = !bgRemoved && showPortalWindow && !showCasing && !isFrontSide;
    this.portalRimMesh.visible = !bgRemoved && showPortalWindow && isFrontSide && usePortalStencil && glassDissolve < 0.98;
    this.chromeBarMesh.visible = !bgRemoved && showPortalWindow && !this.captureMode && isFrontSide && showCasing && usePortalStencil && glassDissolve < 0.90;
    if (this.videoSubjectShadowMesh) {
      const showSubShadow = bgRemoved && showPortalWindow && !drawBullet3dgs;
      this.videoSubjectShadowMesh.visible = showSubShadow;
      if (showSubShadow) {
        const floorY = Number.isFinite(this._activeEnvFloorY) ? this._activeEnvFloorY : -1.35;
        const shW = Math.max(0.68, (m ? m.widthM : 1.0) * 0.92);
        this.videoSubjectShadowMesh.position.set(this._winCenterWScratch.x, floorY + 0.006, this._winCenterWScratch.z);
        this.videoSubjectShadowMesh.scale.set(shW, 1, shW);
        this.videoSubjectShadowMat.uniforms.uStrength.value = 0.40 * portalOpacity;
      }
    }

    // Bullet-time 3DGS offscreen pass BEFORE the first draw into the on-screen framebuffer, keeping tile-based
    // MSAA framebuffers on-chip across the whole world -> 3DGS composite -> UI pass (zero mid-frame store/reload!).
    let btMonoPrep = null;
    const btMacroFracMono = Math.max(0.0, Math.min(1.0, (0.48 - macroState.dPhys) / 0.30));
    if (drawBullet3dgs && this.monoBulletPrepass !== false) {
      if (this.bulletTime._activeMesh && this.bulletTime._activeMesh.opacity !== 1.0) {
        this.bulletTime._activeMesh.opacity = 1.0;
      }
      this._headPosScratch.set(effHx, effHy, effHz);
      btMonoPrep = this.bulletTime.renderMonoOffscreen(
        this.worldCamera,
        eyePxW,
        eyePxH,
        this._headPosScratch,
        this.worldScene,
        { isSbs: this.viewMode === 'sbs', macroFrac: btMacroFracMono }
      );
    }

    // Clear Color + Depth + Stencil inside active viewport/scissor
    r.clear(true, true, true);

    // Disable redundant dark-room video bounce light fetches on floor when opaque 3DGS replaces video portal
    if (this.spatialEnv?._floorMat?.uniforms?.uGlowStrength) {
      this.spatialEnv._floorMat.uniforms.uGlowStrength.value = drawBullet3dgs && portalOpacity <= 0.01 ? 0.0 : 0.85;
    }

    // Pass A: Full-brightness 3D 6DoF Spatial Environment
    r.render(this.worldScene, this.worldCamera);

    // Pass A3: Subtle dark-room ambient spill (smoothly faded to 0 before crossing glass; skipped when bgRemoved)
    if (!bgRemoved && showPortalWindow && isFrontSide && usePortalStencil && glassDissolve < 0.98) {
      r.render(this.portalRimScene, this.worldCamera);
    }

    this._lastPortalDiagnostics.directPortal = true;
    this._lastPortalDiagnostics.recessReveal = false;
    this._lastPortalDiagnostics.visionImmersivePortal = !showCasing;
    this._lastPortalDiagnostics.portalWalkThrough = !usePortalStencil;
    this._lastPortalDiagnostics.glassDissolve = +glassDissolve.toFixed(4);
    this._lastPortalDiagnostics.macroZoom = +macroState.macroZoom.toFixed(4);
    this._lastPortalDiagnostics.dPhysToSubjectM = +macroState.dPhys.toFixed(4);
    this._lastPortalDiagnostics.dzToSubjectM = +dzToSubject.toFixed(4);
    this._lastPortalDiagnostics.zPortalLdiM = +pe.zPortal.toFixed(4);
    this._lastPortalDiagnostics.bgDepthExpand = +bgDepthExpand.toFixed(4);
    this._lastPortalDiagnostics.scaleS = +pe.scaleS.toFixed(4);
    this._lastPortalDiagnostics.scaleSz = +(pe.scaleSz ?? pe.scaleS).toFixed(4);
    this._lastPortalDiagnostics.shearX = +pe.shearX.toFixed(5);
    this._lastPortalDiagnostics.shearY = +pe.shearY.toFixed(5);
    this._lastPortalDiagnostics.scaleZ = +pe.scaleZ.toFixed(5);
    this._lastPortalDiagnostics.xSatFrac = +pe.xSatFrac.toFixed(4);
    this._lastPortalDiagnostics.zSatFrac = +pe.zSatFrac.toFixed(4);
    this._lastPortalDiagnostics.viewAngleDeg = viewEnv.viewAngleDeg;
    this._lastPortalDiagnostics.vertAngleDeg = viewEnv.vertAngleDeg;
    this._lastPortalDiagnostics.vertObliqueLevel = viewEnv.vertObliqueLevel;
    this._lastPortalDiagnostics.vertComfortPitchDeg = +(this._vertComfortPitchRad * (180.0 / Math.PI)).toFixed(2);
    this._lastPortalDiagnostics.shaderReliefAtten = +shaderReliefAtten.toFixed(4);
    this._lastPortalDiagnostics.reliefAtten = viewEnv.reliefAtten;
    this._lastPortalDiagnostics.bgReliefAtten = bgReliefAtten;
    this._lastPortalDiagnostics.internalReliefAtten = viewEnv.internalReliefAtten;
    this._lastPortalDiagnostics.effInternalReliefAtten = +effInternalReliefAtten.toFixed(4);
    this._lastPortalDiagnostics.l1MaxDeltaZ = +l1MaxDeltaZ.toFixed(4);
    this._lastPortalDiagnostics.fgReliefIso = +fgReliefIso.toFixed(4);
    this._lastPortalDiagnostics.outOfConeLevel = viewEnv.outOfConeLevel;
    this._lastPortalDiagnostics.immersiveTheater = Boolean(this.immersiveTheater);
    this._lastPortalDiagnostics.immersionFade = +effImmersiveFade.toFixed(3);

    let didFullViewportDepthClear = false;
    if (showPortalWindow && isFrontSide) {
      const minHalf = Math.min(m.halfW, m.halfH);
      const floatFeatherM = Math.max(0.028, Math.min(0.056, minHalf * 0.088));
      const portalFeatherM = Math.max(0.040, Math.min(0.074, minHalf * 0.118));
      const featherWidthM = showCasing
        ? 0.0032
        : (floatFeatherM + (portalFeatherM - floatFeatherM) * effImmersiveFade);
      const organicCornerR = showCasing
        ? this._portalCornerR
        : Math.max(this._portalCornerR, minHalf * (0.12 + 0.05 * effImmersiveFade));
      const effWinHalfW = m.halfW * apertureExpand;
      const effWinHalfH = m.halfH * apertureExpand;
      const effWinCornerR = organicCornerR * (1.0 - 0.5 * glassDissolve);
      const effFeatherWidthM = featherWidthM * (1.0 - glassDissolve);
      const portalEdgePolish = (!this.captureMode && !showCasing && usePortalStencil) ? 1.0 : 0.0;

      // Compute rigid LDI3 portal pivot transform (shared by LDI3 mesh, frustum jambs & Native Metal cutout!)
      const s = pe.scaleS;
      const sz = pe.scaleSz ?? s;
      const rxC = pe.cxLdi / Math.max(0.15, pe.zPortal);
      const ryC = pe.cyLdi / Math.max(0.15, pe.zPortal);
      this._matBaseScratch.set(
        s, 0, s * rxC, 0,
        0, s, s * ryC, 0,
        0, 0, sz, sz * pe.zPortal,
        0, 0, 0, 1
      );
      this.portalLdiPivot.matrix.copy(this._matBaseScratch);
      this.portalLdiPivot.matrixWorldNeedsUpdate = true;

      if (nativeMetalCutout) {
        // Tier 2 Native iOS 10-bit Metal EDR mode:
        // NEVER wipe the 3D spatial room! Metal renders depth-tested frustum jambs behind L1 when `jambsActive`,
        // and WebGL2 punches a smooth ray-plane + L0/L1-frustum-union transparent cutout so the 3D spatial room
        // ALWAYS stays opaque outside the portal/video while protruding L1 faces/shoulders NEVER get clipped!
        const intr = this.meta?.intrinsics || {};
        const srcW = Number(this.meta?.src_width || 1080);
        const srcH = Number(this.meta?.src_height || 1920);
        const fx = Number(intr.fx || srcW);
        const fy = Number(intr.fy || srcW);
        const cx = Number(intr.cx ?? srcW * 0.5);
        const cy = Number(intr.cy ?? srcH * 0.5);
        this.windowGroup.updateMatrixWorld(true);
        this._cutoutVpScratch.multiplyMatrices(this.worldCamera.projectionMatrix, this.worldCamera.matrixWorldInverse);
        this._cutoutModelScratch.multiplyMatrices(this.windowGroup.matrixWorld, this._matBaseScratch);
        const cu = this.nativeHdrCutoutMat.uniforms;
        cu.uInvViewProj.value.copy(this._cutoutVpScratch).invert();
        cu.uEyeWorldPos.value.copy(this._eyePosScratch);
        cu.uWinCenterW.value.copy(this._winCenterWScratch);
        cu.uWinInvRot.value.copy(this._winInvRotMat3);
        cu.uApertureHalfM.value.set(effWinHalfW, effWinHalfH);
        cu.uCornerRadiusM.value = effWinCornerR;
        cu.uFeatherM.value = effFeatherWidthM;
        cu.uUsePortalStencil.value = usePortalStencil ? 1.0 : 0.0;
        cu.uPortalEdgePolish.value = portalEdgePolish;
        cu.uInvModelMat.value.copy(this._cutoutModelScratch).invert();
        cu.uFrustumBounds.value.set((0 - cx) / fx, (srcW - cx) / fx, (cy - srcH) / fy, cy / fy);
        cu.uCutoutPlaneZ.value = Math.max(0.08, zBgBorder);
        cu.uCutoutFgPlaneZ.value = Math.max(0.08, zFgCutout);
        cu.uJambsActive.value = jambsActive ? 1.0 : 0.0;
        cu.uFrustumFeather.value = Math.max(frustumFeather, 0.014);
        cu.uPortalOpacity.value = portalOpacity;
        r.render(this.nativeHdrCutoutScene, this.quadCam);
      } else {
      const passedThroughGlass = inCloseInspectionZone && dzToGlass <= 0.005;
      const effPortalStencil = usePortalStencil && !bgRemoved && !passedThroughGlass;
      if (effPortalStencil) {
        // Pass B: Write stencil = 1 strictly through the smooth rounded-rect window opening
        r.render(this.stencilMaskScene, this.worldCamera);
        // Pass C: Reset depth buffer to 1.0 strictly inside stencil == 1
        r.render(this.depthClearScene, this.quadCam);
      } else {
        // Person-priority depth clear (color preserved!):
        // - When bgRemoved === true: room shell + 3D furniture + grounded floor shadow are already rendered in color;
        //   clearing ONLY the depth buffer ensures the person layer ALWAYS displays cleanly over intersecting
        //   furniture while preserving 100% of L1 self-occlusion (hands/face over torso)!
        // - When !bgRemoved (walked through glass / immersive): clear depth cleanly so LDI3 dissolves seamlessly.
        r.clear(false, true, false);
        didFullViewportDepthClear = true;
      }

      // Pass D: Direct Apple Vision Organic Frameless 3D Spatial Portal (or L1-only cutout when videoBgRemoved)
      this._attachLdiToPortal(effBgDepthExpand, zFgRef);
      this.ldiMesh.setBgRemoved(bgRemoved);
      this.ldiMesh.setPortalStencilTest(effPortalStencil, 1);
      this.ldiMesh.setPreferSinglePassL1?.(isMobilePerfTier(this.deviceTier));
      this.ldiMesh.setDebugCoverage(false);
      this.ldiMesh.setDepthRelief(depthRelief, pe.zFg || pe.zPortal);

      // Compute exact oblique viewing cosine |dot(eyeDir, winNormal)| for oblique anti-stripe guard (cosTheta < 0.38)
      const edx = this._eyePosScratch.x - this._winCenterWScratch.x;
      const edy = this._eyePosScratch.y - this._winCenterWScratch.y;
      const edz = this._eyePosScratch.z - this._winCenterWScratch.z;
      const edLen = Math.hypot(edx, edy, edz);
      const obliqueCos = edLen > 1e-4
        ? Math.min(1.0, Math.abs(edx * this._winNormalW.x + edy * this._winNormalW.y + edz * this._winNormalW.z) / edLen)
        : 1.0;

      const isMobPerf = isMobilePerfTier(this.deviceTier);
      const baseSharp = (isMobPerf && this.viewMode === 'sbs') ? 0.0 : (isMobPerf ? 0.09 : 0.12);
      const effCloseFrac = Number.isFinite(macroState.closeFrac) ? macroState.closeFrac : macroFrac;
      const macroSharpen = this.captureMode
        ? 0.0
        : Math.min(0.34, baseSharp + 0.22 * effCloseFrac);
      this.ldiMesh.setVisionPortalState({
        featherOn: effPortalStencil,
        winCenterW: this._winCenterWScratch,
        winInvRot: this._winInvRotMat3,
        winHalfW: effWinHalfW,
        winHalfH: effWinHalfH,
        winCornerR: effWinCornerR,
        winFeatherM: effFeatherWidthM,
        frustumFeather: bgRemoved ? 0.0 : frustumFeather,
        eyeWorldPos: this._eyePosScratch,
        portalOpacity,
        viewReliefAtten: shaderReliefAtten,
        viewReliefAttenBg: bgReliefAtten,
        bgFlatZ,
        internalReliefAtten: effInternalReliefAtten,
        obliqueCos,
        portalPlaneZ: flatPlaneZ,
        fgReliefIso,
        bgPlaneZ,
        bgSepBoost,
        l1MaxDeltaZ,
        l0MaxDeltaZ,
        physicalDepth,
        cliffGuardMin,
        frostLevel: 0.0,
        frostDirX: viewEnv.dirX,
        frostDirY: viewEnv.dirY,
        daylightMode: effectiveDaylight,
        portalEdgePolish: bgRemoved ? 0.0 : portalEdgePolish,
        macroSharpen,
      });

      // Permanently disable depth-intruding inner plaster walls (fixes video clipping / 穿模!)
      this.innerRevealMesh.visible = false;
      this.innerLineMesh.visible = false;
      this._updateFrustumWalls(pe.zPortal, effPortalStencil, bgRemoved ? 1.0 : glassDissolve, effectiveDaylight, bgRemoved ? 0.0 : wallFade);

      r.render(this.portalInteriorScene, this.worldCamera);
      }
    }
    // Pass D2: Spatial Digital Humans (multiple avatars coexist with 1 Spatial Video with hardware depth occlusion in Mono & VR!)
    if (!drawBullet3dgs && this.avatarManager && this.avatarManager.hasVisibleAvatars(this.viewMode === 'sbs')) {
      if (didFullViewportDepthClear) {
        // Restore opaque room shell & 3D furniture depth-only (zero color writes, LEQUAL preserves closer L1 person depth)
        // so avatars placed behind beds/chairs/tables/walls NEVER X-ray pop over room furniture when videoBgRemoved === true!
        this._restoreRoomDepthForAvatars(r, this.worldCamera);
      }
      this.avatarManager.syncViewerFillLight(this.worldCamera);
      r.render(this.avatarScene, this.worldCamera);
    }
    if (drawBullet3dgs) {
      // Bullet-Time High-Quality 3DGS Pass: subject stands directly in the 3D spatial environment
      // with full hardware depth testing and locked 1.0 opacity (never bake transient fade alpha into accumulator!)
      if (this.bulletTime._activeMesh && this.bulletTime._activeMesh.opacity !== 1.0) {
        this.bulletTime._activeMesh.opacity = 1.0;
      }
      if (this.bulletTime.shadowMat) {
        this.bulletTime.shadowMat.uniforms.uAlpha.value = bulletOpacity;
      }
      if (this.bulletTime.pedestalMat) {
        this.bulletTime.pedestalMat.uniforms.uAlpha.value = bulletOpacity;
      }
      if (this.bulletTime.veilMat) {
        // NEVER dim/black out the 3D environment in ANY 3DGS mode (scene or full)!
        this.bulletTime.veilMat.uniforms.uAlpha.value = 0.0;
      }
      if (btMonoPrep) {
        this.bulletTime.compositeMono(this.worldCamera, {
          isSbs: this.viewMode === 'sbs',
          macroFrac: btMacroFracMono,
          isMobilePerf: btMonoPrep.isMobilePerf,
        });
      } else {
        this._headPosScratch.set(effHx, effHy, effHz);
        this.bulletTime.renderForCamera(
          this.worldCamera,
          eyePxW,
          eyePxH,
          this._headPosScratch,
          this.worldScene,
          { isSbs: this.viewMode === 'sbs', macroFrac: btMacroFracMono }
        );
      }
    }

    // Pass E: Floating 3D VR Gaze-Dwell Dock, Drawer & Reticle
    // Only hide passive idle dock in macro close-up; NEVER block user-summoned dock or open 3D panels!
    const gs = this._lastGazeState;
    const hidePassiveMacro = (glassDissolve > 0.35 || macroState.macroZoom > 1.05)
      && !(gs && (gs.dockForcedVisible || gs.dockFolded || gs.drawerVisible || gs.recenterVisible || gs.reticleVisible));
    if ((this.capsuleMesh.visible && !hidePassiveMacro) || this.drawerMesh.visible || (this.recenterMesh && this.recenterMesh.visible) || this.reticleMesh.visible) {
      const prevCapVis = this.capsuleMesh.visible;
      if (hidePassiveMacro) this.capsuleMesh.visible = false;
      r.render(this.overlayScene, this.worldCamera);
      this.capsuleMesh.visible = prevCapVis;
    }
  }

  /**
   * Lightweight transparent stereo SBS overlay pass for Native Player V2 (iOS Metal / Android GLES):
   * renders ONLY Apple Vision 3D `vrBoxUi` (`overlayScene`: dock capsule, drawer, gaze reticle)
   * with exact L/R eye IPD/FOV/lensShift/Brown-Conrady alignment over the opaque native surface.
   */
  _renderNativeV2VrOverlay(headPos = [0, 0, 0], headQuat = [0, 0, 0, 1], gazeState = null) {
    const r = this.renderer;
    if (!r) return;
    // Point 8: When Native Zero-Lag VR Overlay is active, native GPU renders the VR quads directly at display VSync.
    // Clear WebGL canvas ONCE and keep WebGL2 completely idle (zero dual-GPU contention, zero VSync phase tearing!).
    if (this._nativeVrOverlayActive) {
      if (!this._nativeV2OverlayCleared) {
        const bufW = this._lastBufW || this.canvas.width || 640;
        const bufH = this._lastBufH || this.canvas.height || 360;
        r.setScissorTest(false);
        r.setRenderTarget(null);
        r.setViewport(0, 0, bufW, bufH);
        r.setClearColor(0x000000, 0.0);
        r.clear(true, true, true);
        this._nativeV2OverlayCleared = true;
      }
      return;
    }
    this.syncLayout(false);
    this._syncNativeMetalUiAlpha();
    this._updateCapsuleVisuals(gazeState);

    const hasOverlay = Boolean(this.capsuleMesh.visible || this.drawerMesh.visible || (this.recenterMesh && this.recenterMesh.visible) || this.reticleMesh.visible);
    const bufW = this._lastBufW || this.canvas.width || 640;
    const bufH = this._lastBufH || this.canvas.height || 360;
    if (!hasOverlay) {
      if (!this._nativeV2OverlayCleared) {
        r.setScissorTest(false);
        r.setRenderTarget(null);
        r.setViewport(0, 0, bufW, bufH);
        r.setClearColor(0x000000, 0.0);
        r.clear(true, true, true);
        this._nativeV2OverlayCleared = true;
      }
      return;
    }
    this._nativeV2OverlayCleared = false;

    let hx = Number.isFinite(headPos?.[0]) ? headPos[0] : 0;
    let hy = Number.isFinite(headPos?.[1]) ? headPos[1] : 0;
    let hz = Number.isFinite(headPos?.[2]) ? headPos[2] : 0;
    let airWallState = { clamped: false, intensity: 0, wall: null, distToWallM: Infinity, pos: [hx, hy, hz] };
    if (!this.captureMode && this.spatialEnv?.envId !== 'calib_room') {
      airWallState = clampHeadPosToRoomAirWall([hx, hy, hz], this.spatialEnv.envId);
      hx = airWallState.pos[0];
      hy = airWallState.pos[1];
      hz = airWallState.pos[2];
    }
    this._lastAirWallState = airWallState;
    if (this.spatialEnv) {
      if (typeof this.spatialEnv.applyRoomShellComfortOffset === 'function') {
        this.spatialEnv.applyRoomShellComfortOffset([hx, hy, hz]);
        if (this.avatarManager) {
          this.avatarManager.setRoomShellComfortOffset(this.spatialEnv._roomMeshesGroup?.position || this.spatialEnv.position);
        }
      }
      if (typeof this.spatialEnv.updateAirWallCue === 'function') {
        this.spatialEnv.updateAirWallCue(airWallState);
      }
    }
    this._headQuatScratch.set(
      Number.isFinite(headQuat?.[0]) ? headQuat[0] : 0,
      Number.isFinite(headQuat?.[1]) ? headQuat[1] : 0,
      Number.isFinite(headQuat?.[2]) ? headQuat[2] : 0,
      Number.isFinite(headQuat?.[3]) ? headQuat[3] : 1
    ).normalize();

    const ipdM = (this.vrCalib.ipdMm || 63) * 0.001;
    this._eyeOffScratch.set(0.5 * ipdM, 0, 0).applyQuaternion(this._headQuatScratch);
    const ox = this._eyeOffScratch.x;
    const oy = this._eyeOffScratch.y;
    const oz = this._eyeOffScratch.z;

    const k1 = this.vrCalib.k1 || 0;
    const k2 = this.vrCalib.k2 || 0;
    const useDistortion = Math.abs(k1) > 1e-4 || Math.abs(k2) > 1e-4;
    if (useDistortion) {
      this._ensureStereoRt(bufW, bufH, false);
      r.setRenderTarget(this.rtStereo);
    } else {
      r.setRenderTarget(null);
    }

    const halfW = bufW >> 1;
    const rightW = bufW - halfW;
    const eyeAspect = Math.max(0.1, halfW / Math.max(1, bufH));
    const tanHalfFovY = Math.tan(((this.vrCalib.fovDeg || DEFAULT_VR_CALIB.fovDeg) * 0.5) * DEG2RAD);
    const ndcLensShiftLeft = computeOpticalLensShiftLeft(
      this.vrCalib.ipdMm,
      bufW,
      this._lastDpr || 1,
      this.vrCalib.lensDistancePx,
      this.displayMetrics,
      Boolean(this.vrCalib.lockHalfScreen)
    );
    this._lastLensShiftLeft = ndcLensShiftLeft;
    const distortZoom = useDistortion
      ? Math.max(1.0, 1.0 + Math.max(0, k1) * 0.85 + Math.max(0, k2) * 0.72)
      : 1.0;
    const effTanHalfFovY = tanHalfFovY * distortZoom;

    this._sbsCamL.position.set(hx - ox, hy - oy, hz - oz);
    this._sbsCamL.quaternion.copy(this._headQuatScratch);
    this._sbsCamL.updateMatrixWorld(true);
    this._buildWorldProjection(this._sbsCamL, effTanHalfFovY, eyeAspect, ndcLensShiftLeft, 0.025, false, true);

    this._sbsCamR.position.set(hx + ox, hy + oy, hz + oz);
    this._sbsCamR.quaternion.copy(this._headQuatScratch);
    this._sbsCamR.updateMatrixWorld(true);
    this._buildWorldProjection(this._sbsCamR, effTanHalfFovY, eyeAspect, -ndcLensShiftLeft, 0.025, true, true);

    r.setScissorTest(false);
    r.setViewport(0, 0, bufW, bufH);
    r.setClearColor(0x000000, 0.0);
    r.clear(true, true, true);
    r.setScissorTest(true);

    r.setViewport(0, 0, halfW, bufH);
    r.setScissor(0, 0, halfW, bufH);
    r.render(this.overlayScene, this._sbsCamL);

    r.setViewport(halfW, 0, rightW, bufH);
    r.setScissor(halfW, 0, rightW, bufH);
    r.render(this.overlayScene, this._sbsCamR);

    r.setScissorTest(false);
    if (useDistortion) {
      const du = this.distortMat.uniforms;
      const prevPreserve = du.uPreserveAlpha.value;
      const prevFxaa = du.uFxaa.value;
      const prevSharpen = du.uSharpen.value;
      const prevHdrPack = du.uHdrPackHlg.value;
      try {
        du.uStereoTex.value = this.rtStereo.texture;
        du.uK.value.set(k1, k2);
        du.uLensShiftX.value = ndcLensShiftLeft;
        du.uEyeAspect.value = eyeAspect;
        du.uDistortZoom.value = distortZoom;
        du.uChroma.value = 0.0;
        du.uPreserveAlpha.value = 1.0;
        du.uFxaa.value = 0.0;
        du.uSharpen.value = 0.0;
        du.uHdrPackHlg.value = 0.0;
        r.setRenderTarget(null);
        r.setViewport(0, 0, bufW, bufH);
        r.setClearColor(0x000000, 0.0);
        r.clear(true, false, false);
        r.render(this.distortScene, this.quadCam);
      } finally {
        du.uPreserveAlpha.value = prevPreserve;
        du.uFxaa.value = prevFxaa;
        du.uSharpen.value = prevSharpen;
        du.uHdrPackHlg.value = prevHdrPack;
      }
    }
  }

  /**
   * Renders full 60fps stereo SBS 3D spatial environment + head-anchored 3D gaze UI even when
   * no video clip is loaded yet, switching clips, or offline — prevents VR headset deadlock!
   */
  renderSbsStandbyFrame(headPos = [0, 0, 0], headQuat = [0, 0, 0, 1], gazeState = null) {
    if (this._nativePlayerV2Active && !this.captureMode) {
      this._renderNativeV2VrOverlay(headPos, headQuat, gazeState);
      return;
    }
    this.syncLayout(false);
    const r = this.renderer;
    const bufW = this._lastBufW || this.canvas.width || 640;
    const bufH = this._lastBufH || this.canvas.height || 360;

    let hx = Number.isFinite(headPos?.[0]) ? headPos[0] : 0;
    let hy = Number.isFinite(headPos?.[1]) ? headPos[1] : 0;
    let hz = Number.isFinite(headPos?.[2]) ? headPos[2] : 0;
    let airWallState = { clamped: false, intensity: 0, wall: null, distToWallM: Infinity, pos: [hx, hy, hz] };
    if (!this.captureMode && this.spatialEnv?.envId !== 'calib_room') {
      airWallState = clampHeadPosToRoomAirWall([hx, hy, hz], this.spatialEnv.envId);
      hx = airWallState.pos[0];
      hy = airWallState.pos[1];
      hz = airWallState.pos[2];
    }
    this._lastAirWallState = airWallState;
    if (this.spatialEnv) {
      if (typeof this.spatialEnv.applyRoomShellComfortOffset === 'function') {
        this.spatialEnv.applyRoomShellComfortOffset([hx, hy, hz]);
        if (this.avatarManager) {
          this.avatarManager.setRoomShellComfortOffset(this.spatialEnv._roomMeshesGroup?.position || this.spatialEnv.position);
        }
      }
      if (typeof this.spatialEnv.updateAirWallCue === 'function') {
        this.spatialEnv.updateAirWallCue(airWallState);
      }
    }
    this._headQuatScratch.set(
      Number.isFinite(headQuat?.[0]) ? headQuat[0] : 0,
      Number.isFinite(headQuat?.[1]) ? headQuat[1] : 0,
      Number.isFinite(headQuat?.[2]) ? headQuat[2] : 0,
      Number.isFinite(headQuat?.[3]) ? headQuat[3] : 1
    ).normalize();

    const prevWinVis = this.windowGroup.visible;
    this.windowGroup.visible = false;
    this._updateCapsuleVisuals(gazeState);

    const ipdM = (this.vrCalib.ipdMm || 63) * 0.001;
    this._eyeOffScratch.set(0.5 * ipdM, 0, 0).applyQuaternion(this._headQuatScratch);
    const ox = this._eyeOffScratch.x;
    const oy = this._eyeOffScratch.y;
    const oz = this._eyeOffScratch.z;

    const k1 = this.vrCalib.k1 || 0;
    const k2 = this.vrCalib.k2 || 0;
    const useDistortion = Math.abs(k1) > 1e-4 || Math.abs(k2) > 1e-4;
    if (useDistortion) {
      this._ensureStereoRt(bufW, bufH);
      r.setRenderTarget(this.rtStereo);
    } else {
      r.setRenderTarget(null);
    }

    const halfW = bufW >> 1;
    const rightW = bufW - halfW;
    const eyeAspect = Math.max(0.1, halfW / Math.max(1, bufH));
    const tanHalfFovY = Math.tan(((this.vrCalib.fovDeg || DEFAULT_VR_CALIB.fovDeg) * 0.5) * DEG2RAD);
    const ndcLensShiftLeft = computeOpticalLensShiftLeft(
      this.vrCalib.ipdMm,
      bufW,
      this._lastDpr || 1,
      this.vrCalib.lensDistancePx,
      this.displayMetrics,
      Boolean(this.vrCalib.lockHalfScreen)
    );
    this._lastLensShiftLeft = ndcLensShiftLeft;
    const distortZoom = useDistortion
      ? Math.max(1.0, 1.0 + Math.max(0, k1) * 0.85 + Math.max(0, k2) * 0.72)
      : 1.0;
    const effTanHalfFovY = tanHalfFovY * distortZoom;

    this._sbsCamL.position.set(hx - ox, hy - oy, hz - oz);
    this._sbsCamL.quaternion.copy(this._headQuatScratch);
    this._sbsCamL.updateMatrixWorld(true);
    this._buildWorldProjection(this._sbsCamL, effTanHalfFovY, eyeAspect, ndcLensShiftLeft, 0.025, false, true);

    this._sbsCamR.position.set(hx + ox, hy + oy, hz + oz);
    this._sbsCamR.quaternion.copy(this._headQuatScratch);
    this._sbsCamR.updateMatrixWorld(true);
    this._buildWorldProjection(this._sbsCamR, effTanHalfFovY, eyeAspect, -ndcLensShiftLeft, 0.025, true, true);

    r.setScissorTest(false);
    r.setViewport(0, 0, bufW, bufH);
    r.setClearColor(0x050507, 1.0);
    r.clear(true, true, true);
    r.setScissorTest(true);

    this._syncHdrLightingHarmony({ scRgbOutput: false });
    if (this.avatarManager) {
      const nowSbsMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      const dtSbs = this._lastAvatarTickMs > 0 ? Math.min(0.1, Math.max(0.001, (nowSbsMs - this._lastAvatarTickMs) * 0.001)) : (1 / 60);
      this._lastAvatarTickMs = nowSbsMs;
      this.avatarManager.tick(dtSbs, nowSbsMs * 0.001, { isSbs: true });
    }

    r.setViewport(0, 0, halfW, bufH);
    r.setScissor(0, 0, halfW, bufH);
    r.render(this.worldScene, this._sbsCamL);
    if (this.avatarManager && this.avatarManager.hasVisibleAvatars(true)) {
      this.avatarManager.syncViewerFillLight(this._sbsCamL);
      r.render(this.avatarScene, this._sbsCamL);
    }
    if (this.capsuleMesh.visible || this.drawerMesh.visible || (this.recenterMesh && this.recenterMesh.visible) || this.reticleMesh.visible) {
      r.render(this.overlayScene, this._sbsCamL);
    }

    r.setViewport(halfW, 0, rightW, bufH);
    r.setScissor(halfW, 0, rightW, bufH);
    r.render(this.worldScene, this._sbsCamR);
    if (this.avatarManager && this.avatarManager.hasVisibleAvatars(true)) {
      this.avatarManager.syncViewerFillLight(this._sbsCamR);
      r.render(this.avatarScene, this._sbsCamR);
    }
    if (this.capsuleMesh.visible || this.drawerMesh.visible || (this.recenterMesh && this.recenterMesh.visible) || this.reticleMesh.visible) {
      r.render(this.overlayScene, this._sbsCamR);
    }

    r.setScissorTest(false);
    if (useDistortion) {
      const du = this.distortMat.uniforms;
      du.uStereoTex.value = this.rtStereo.texture;
      du.uK.value.set(k1, k2);
      du.uLensShiftX.value = ndcLensShiftLeft;
      du.uEyeAspect.value = eyeAspect;
      du.uDistortZoom.value = distortZoom;
      du.uChroma.value = this.captureMode ? 0 : Math.max(0, Number(this.vrCalib.chroma ?? 1) || 0);
      r.setRenderTarget(null);
      r.setViewport(0, 0, bufW, bufH);
      r.setClearColor(0x000000, 1.0);
      r.clear(true, false, false);
      r.render(this.distortScene, this.quadCam);
    }
    this.windowGroup.visible = prevWinVis;
  }

  /**
   * Renders the 3D 6DoF spatial environment alone (used during iOS Simulator smoke check or pre-clip preview).
   */
  renderEnvironmentPreview(headPos = [0, 0, 0], headQuat = [0, 0, 0, 1]) {
    this.syncLayout(false);
    const r = this.renderer;
    const bufW = this._lastBufW || this.canvas.width || 640;
    const bufH = this._lastBufH || this.canvas.height || 360;
    const prevWinVis = this.windowGroup.visible;
    const prevCapVis = this.capsuleMesh.visible;
    const prevRetVis = this.reticleMesh.visible;
    this.windowGroup.visible = false;
    this.capsuleMesh.visible = false;
    this.reticleMesh.visible = false;

    let hx = Number.isFinite(headPos?.[0]) ? headPos[0] : 0;
    let hy = Number.isFinite(headPos?.[1]) ? headPos[1] : 0;
    let hz = Number.isFinite(headPos?.[2]) ? headPos[2] : 0;
    let airWallState = { clamped: false, intensity: 0, wall: null, distToWallM: Infinity, pos: [hx, hy, hz] };
    if (!this.captureMode && this.spatialEnv?.envId !== 'calib_room') {
      airWallState = clampHeadPosToRoomAirWall([hx, hy, hz], this.spatialEnv.envId);
      hx = airWallState.pos[0];
      hy = airWallState.pos[1];
      hz = airWallState.pos[2];
    }
    this._lastAirWallState = airWallState;
    if (this.spatialEnv) {
      if (typeof this.spatialEnv.applyRoomShellComfortOffset === 'function') {
        this.spatialEnv.applyRoomShellComfortOffset([hx, hy, hz]);
        if (this.avatarManager) {
          this.avatarManager.setRoomShellComfortOffset(this.spatialEnv._roomMeshesGroup?.position || this.spatialEnv.position);
        }
      }
      if (typeof this.spatialEnv.updateAirWallCue === 'function') {
        this.spatialEnv.updateAirWallCue(airWallState);
      }
    }
    this._headQuatScratch.set(
      Number.isFinite(headQuat?.[0]) ? headQuat[0] : 0,
      Number.isFinite(headQuat?.[1]) ? headQuat[1] : 0,
      Number.isFinite(headQuat?.[2]) ? headQuat[2] : 0,
      Number.isFinite(headQuat?.[3]) ? headQuat[3] : 1
    ).normalize();

    const aspect = bufW / Math.max(1, bufH);
    const tanHalfFovY = Math.tan(((this.vrCalib.fovDeg || DEFAULT_VR_CALIB.fovDeg) * 0.5) * DEG2RAD) * 0.68;
    this.worldCamera.position.set(hx, hy, hz);
    this.worldCamera.quaternion.copy(this._headQuatScratch);
    this.worldCamera.updateMatrixWorld(true);
    this._buildWorldProjection(this.worldCamera, tanHalfFovY, aspect, 0.0);

    r.setScissorTest(false);
    r.setRenderTarget(null);
    r.setViewport(0, 0, bufW, bufH);
    r.setClearColor(0x050507, 1.0);
    r.clear(true, true, true);
    this._syncHdrLightingHarmony({ scRgbOutput: false });
    if (this.avatarManager) {
      const nowMsIdle = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      const dtIdle = this._lastAvatarTickMs > 0 ? Math.min(0.1, Math.max(0.001, (nowMsIdle - this._lastAvatarTickMs) * 0.001)) : (1 / 60);
      this._lastAvatarTickMs = nowMsIdle;
      this.avatarManager.tick(dtIdle, nowMsIdle * 0.001, { isSbs: false });
    }
    if (this.spatialEnv && typeof this.spatialEnv.tickAlive === 'function') {
      this.spatialEnv.tickAlive(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) * 0.001);
    }
    r.render(this.worldScene, this.worldCamera);
    if (this.avatarManager && this.avatarManager.hasVisibleAvatars(false)) {
      this.avatarManager.syncViewerFillLight(this.worldCamera);
      r.render(this.avatarScene, this.worldCamera);
    }

    this.windowGroup.visible = prevWinVis;
    this.capsuleMesh.visible = prevCapVis;
    this.reticleMesh.visible = prevRetVis;
  }

  /**
   * Backward-compatible pose render helper (Mono 0-rotation convenience wrapper).
   */
  renderPose(dxM, dyM, dzM, uploadTex = false) {
    return this.renderSixDofFrame(
      [dxM, dyM, -dzM],
      [0, 0, 0, 1],
      uploadTex,
      null
    );
  }

  async enterBulletTime(moment, opts = {}) {
    const btMetrics = this.humanWinMetrics || this.winMetrics;
    const state = await this.bulletTime.loadMoment(moment, {
      placementMode: opts.placementMode || 'full',
      urlResolver: opts.urlResolver || null,
      winMetrics: btMetrics,
      envId: this.spatialEnv.envId,
    });
    if (this.bulletWarmUp !== false && !opts.immediate && this.ldiMesh && this.bulletTime.ready && this.bulletTime.fade < 0.05) {
      // Pay first-use shader/generator compile once before cross-fade starts so entry transition stays smooth
      this.bulletTime.warmUp(this.worldCamera);
    }
    if ((opts.immediate || !this.ldiMesh) && this.bulletTime.ready) {
      this.bulletTime.fade = 1.0;
      this.bulletTime.applyPlacementLayout(btMetrics, this.spatialEnv.envId);
      if (this.bulletTime._activeMesh) this.bulletTime._activeMesh.opacity = 1.0;
      if (this.bulletTime.shadowMat) this.bulletTime.shadowMat.uniforms.uAlpha.value = 1.0;
    }
    return state || this.bulletTime.getState();
  }

  enterBulletTimeNativeMetal(moment, opts = {}) {
    const btMetrics = this.humanWinMetrics || this.winMetrics;
    const state = this.bulletTime.activateNativeMetalMoment(moment, {
      placementMode: opts.placementMode || 'full',
      usingMobile: Boolean(opts.usingMobile),
      usingNativeHd: Boolean(opts.usingNativeHd),
      url: opts.url || '',
      winMetrics: btMetrics,
      envId: this.spatialEnv.envId,
    });
    return state || this.bulletTime.getState();
  }

  prewarmBulletTime(moment, opts = {}) {
    return this.bulletTime.prewarmMoment(moment, opts);
  }

  isBulletMomentPrewarmed(moment, opts = {}) {
    return Boolean(this.bulletTime?.isMomentPrewarmed?.(
      moment,
      opts.placementMode || 'full',
      opts.urlResolver || null
    ));
  }

  exitBulletTime(immediate = false) {
    this.bulletTime.exit();
    if (immediate) {
      this.bulletTime.fade = 0.0;
    }
    return this.bulletTime.getState();
  }

  setBulletTimeTransform(opts = {}) {
    this.bulletTime.setTransform(opts);
    this.bulletTime.applyPlacementLayout(this.humanWinMetrics || this.winMetrics, this.spatialEnv.envId);
    return this.bulletTime.getState();
  }

  resetBulletTimeTransform() {
    this.bulletTime.resetTransform();
    this.bulletTime.applyPlacementLayout(this.humanWinMetrics || this.winMetrics, this.spatialEnv.envId);
    return this.bulletTime.getState();
  }

  getBulletTimeState() {
    return this.bulletTime.getState();
  }

  getLastAirWallState() {
    const s = this._lastAirWallState;
    if (!s) return { clamped: false, intensity: 0, wall: null, distToWallM: Infinity, pos: [0, 0, 0] };
    return {
      clamped: Boolean(s.clamped),
      intensity: Number(s.intensity) || 0,
      wall: s.wall || null,
      distToWallM: Number.isFinite(s.distToWallM) ? s.distToWallM : Infinity,
      pos: Array.isArray(s.pos) ? [s.pos[0], s.pos[1], s.pos[2]] : [0, 0, 0],
    };
  }

  async syncBulletTimeSort() {
    const bufW = this._lastBufW || this.canvas.width || 640;
    const bufH = this._lastBufH || this.canvas.height || 360;
    const eyeW = this.viewMode === 'sbs' ? Math.max(64, bufW >> 1) : bufW;
    await this.bulletTime.syncSortForCamera(this.worldCamera, eyeW, bufH);
    // Align lastSortedPos with cyclopean headPos so subsequent SBS L/R eye passes do not re-sort!
    if (this._headPosScratch) {
      this.bulletTime._lastSortedPos.copy(this._headPosScratch);
    }
  }

  /**
   * Full 6DoF Spatial Environment + True 3D Stencil Portal Apple Vision Window + Micro-6DoF LDI3 + Bullet-Time 3DGS.
   * `headPos` is world OpenGL RH meters `[hx, hy, hz]` (`-hz` closer to window).
   * `headQuat` is unit quaternion `[qx, qy, qz, qw]`.
   */
  renderSixDofFrame(headPos, headQuat, uploadTex = false, gazeState = null) {
    const nowAvatarMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const dtAvatarSec = this._lastAvatarTickMs > 0 ? Math.min(0.1, Math.max(0.001, (nowAvatarMs - this._lastAvatarTickMs) * 0.001)) : (1 / 60);
    this._lastAvatarTickMs = nowAvatarMs;
    const suppressAvatarsForBullet = Boolean(this.bulletTime && (this.bulletTime.active || this.bulletTime.fade > 0.5));
    if (this.avatarManager) {
      this.avatarManager.tick(dtAvatarSec, nowAvatarMs * 0.001, {
        isSbs: this.viewMode === 'sbs',
        suppressForBullet3dgs: suppressAvatarsForBullet,
      });
    }
    if (this._nativePlayerV2Active && !this.captureMode) {
      this._poseScratchL.vx = Number.isFinite(headPos?.[0]) ? headPos[0] : 0;
      this._poseScratchL.vy = Number.isFinite(headPos?.[1]) ? headPos[1] : 0;
      this._poseScratchL.vz = Number.isFinite(headPos?.[2]) ? headPos[2] : 0;
      if (this.hdrEdrPresenter?.isActive?.()) {
        this.hdrEdrPresenter.setActive(false);
      }
      if (this.viewMode === 'sbs') {
        this._renderNativeV2VrOverlay(headPos, headQuat, gazeState);
      } else if (!this._nativeV2OverlayCleared && this.renderer) {
        this.renderer.setScissorTest(false);
        this.renderer.setRenderTarget(null);
        this.renderer.setClearColor(0x000000, 0.0);
        this.renderer.clear(true, true, true);
        this._nativeV2OverlayCleared = true;
      }
      return this._poseScratchL;
    }
    const bulletReadyOnly = Boolean(this.bulletTime && this.bulletTime.active && this.bulletTime.ready);
    if (!this.meta || (!this.ldiMesh && !bulletReadyOnly)) return null;
    this.syncLayout(false);

    // Tick Bullet-Time cross-fade & Apple Vision Cinema Immersion fade cleanly
    const nowTickMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const dtSec = this._lastBulletTickMs > 0 ? Math.min(0.1, Math.max(0.001, (nowTickMs - this._lastBulletTickMs) * 0.001)) : (1 / 60);
    this._lastBulletTickMs = nowTickMs;
    this._updateActiveShotParams(dtSec);
    const immTarget = (this.immersiveTheater && !this.captureMode) ? 1.0 : 0.0;
    if (this._immersionFade < immTarget) {
      this._immersionFade = Math.min(immTarget, this._immersionFade + dtSec * 3.4);
    } else if (this._immersionFade > immTarget) {
      this._immersionFade = Math.max(immTarget, this._immersionFade - dtSec * 3.4);
    }
    if (this.bulletTime.active || this.bulletTime.fade > 0.0005) {
      this.bulletTime.tick(dtSec, this.humanWinMetrics || this.winMetrics, this.spatialEnv.envId);
    }

    if (uploadTex && this.texture && (this.captureMode || this.video?.paused || !this.texture._requestVideoFrameCallbackId)) {
      this.texture.needsUpdate = true;
    }
    if (this._hdrEdrActive && !this._nativeHdrMetalActive && this.ldiMesh && this.video && this.video.readyState >= 2) {
      this._updateWebGpuSceneLumaMeter(nowTickMs);
    }

    let hx = Number.isFinite(headPos?.[0]) ? headPos[0] : 0;
    let hy = Number.isFinite(headPos?.[1]) ? headPos[1] : 0;
    let hz = Number.isFinite(headPos?.[2]) ? headPos[2] : 0;
    let airWallState = { clamped: false, intensity: 0, wall: null, distToWallM: Infinity, pos: [hx, hy, hz] };
    if (!this.captureMode && this.spatialEnv?.envId !== 'calib_room') {
      airWallState = clampHeadPosToRoomAirWall([hx, hy, hz], this.spatialEnv.envId);
      hx = airWallState.pos[0];
      hy = airWallState.pos[1];
      hz = airWallState.pos[2];
    }
    this._lastAirWallState = airWallState;
    if (this.spatialEnv) {
      if (typeof this.spatialEnv.applyRoomShellComfortOffset === 'function') {
        this.spatialEnv.applyRoomShellComfortOffset([hx, hy, hz]);
        if (this.avatarManager) {
          this.avatarManager.setRoomShellComfortOffset(this.spatialEnv._roomMeshesGroup?.position || this.spatialEnv.position);
        }
      }
      if (typeof this.spatialEnv.updateAirWallCue === 'function') {
        this.spatialEnv.updateAirWallCue(airWallState);
      }
    }

    const qx = Number.isFinite(headQuat?.[0]) ? headQuat[0] : 0;
    const qy = Number.isFinite(headQuat?.[1]) ? headQuat[1] : 0;
    const qz = Number.isFinite(headQuat?.[2]) ? headQuat[2] : 0;
    const qw = Number.isFinite(headQuat?.[3]) ? headQuat[3] : 1;
    this._headQuatScratch.set(qx, qy, qz, qw).normalize();

    const headRelDx = hx;
    const headRelDy = hy;
    const headRelDz = -hz;

    // Vertical comfort pitch follow:
    // - STRICTLY DISABLED (0 deg) in ALL indoor 6DoF architectural rooms (`seaside_villa_suite`, `cozy_pink_bedroom`,
    //   scanned rooms, etc.) AND whenever looking down or standing above window center (`posContrib <= 0`), so the
    //   person layer stays 100% rigidly locked in 3D space with the room floor & furniture (exact 1:1 perspective scaling
    //   during vertical 6DoF motion and look-down with ZERO foot slip or miniature-person decoupling!).
    // - Only engages upward comfort tilt (`targetPitchRad > 0`) in non-indoor spaces when explicitly crouched BELOW
    //   the floating window and sweeping gaze upward.
    const curRoomMetaForVert = this.spatialEnv?.envId ? getRoomMetadata(this.spatialEnv.envId) : null;
    const isIndoorArchForVert = Boolean(
      isReal6DofRoomId(this.spatialEnv?.envId) && !curRoomMetaForVert?.roomMetrics?.isOutdoor
    );
    const hasExplicitSteepPlacement = Math.abs(this.placementPose?.pitchDeg || 0) > 25
      || Math.abs(this.placementPose?.rollDeg || 0) > 25;
    if (!isIndoorArchForVert && !this.captureMode && this.wideAngleMode !== 'flatten' && !this.bulletTime?.active && !this._dragPlaceActive && !hasExplicitSteepPlacement && this.winMetrics) {
      this._localHeadScratch.set(
        hx - this._winCenterWScratch.x,
        hy - this._winCenterWScratch.y,
        hz - this._winCenterWScratch.z
      ).applyQuaternion(this._winBaseQuatInv);
      const dzBase = this._localHeadScratch.z;
      const dyBase = this._localHeadScratch.y;
      let targetPitchRad = 0;
      if (dzBase > 0.14) {
        const rawVertDeg = (Math.atan2(dyBase, dzBase + 0.12) * 180.0) / Math.PI;
        const posContrib = -rawVertDeg; // positive ONLY when viewer is physically BELOW window center
        this._vertGazeScratch.set(0, 0, -1).applyQuaternion(this._headQuatScratch).applyQuaternion(this._winBaseQuatInv);
        const gazePitchDeg = Math.asin(Math.max(-1, Math.min(1, this._vertGazeScratch.y))) * (180.0 / Math.PI);
        const gazeEx = Math.abs(gazePitchDeg) > 10.0
          ? Math.sign(gazePitchDeg) * (Math.abs(gazePitchDeg) - 10.0)
          : 0.0;
        // Strictly upward-only (`posContrib > 4.0 && gazeEx >= 0`): NEVER tilt backward when standing above or looking down!
        if (posContrib > 4.0 && gazeEx >= -2.0) {
          const effVertDeg = posContrib + 0.55 * Math.max(0.0, gazeEx);
          if (effVertDeg > 8.0) {
            const ex = effVertDeg - 8.0;
            const ramp = Math.min(1.0, ex / 8.0);
            const followDeg = Math.min(32.0, ex * 0.72 * (ramp * ramp * (3.0 - 2.0 * ramp)));
            targetPitchRad = followDeg * DEG2RAD;
          }
        }
      }
      const alphaTilt = (dtSec > 0 && dtSec < 0.25) ? (1.0 - Math.exp(-dtSec / 0.055)) : 1.0;
      this._vertComfortPitchRad += (targetPitchRad - this._vertComfortPitchRad) * alphaTilt;
      if (Math.abs(this._vertComfortPitchRad) < 1e-4 && targetPitchRad === 0) {
        this._vertComfortPitchRad = 0;
      }
    } else {
      this._vertComfortPitchRad = 0;
    }
    if (Math.abs(this._vertComfortPitchRad) > 1e-5) {
      this._vertTiltQuatScratch.setFromAxisAngle(this._vertTiltAxisScratch, this._vertComfortPitchRad);
      this._winQuat.copy(this._winBaseQuat).multiply(this._vertTiltQuatScratch).normalize();
    } else {
      this._winQuat.copy(this._winBaseQuat);
    }
    this._winQuatInv.copy(this._winQuat).invert();
    this._winRotMat4.makeRotationFromQuaternion(this._winQuatInv);
    this._winInvRotMat3.setFromMatrix4(this._winRotMat4);
    this._winNormalW.set(0, 0, 1).applyQuaternion(this._winQuat).normalize();
    this._winUpW.set(0, 1, 0).applyQuaternion(this._winQuat).normalize();
    this._winRightW.set(1, 0, 0).applyQuaternion(this._winQuat).normalize();
    this.windowGroup.quaternion.copy(this._winQuat);
    this.portalRimGroup.quaternion.copy(this._winQuat);
    this.nativeHdrCutoutGroup.quaternion.copy(this._winQuat);
    this.stencilApertureGroup.quaternion.copy(this._winQuat);
    this.portalWindowGroup.quaternion.copy(this._winQuat);

    const r = this.renderer;
    const bufW = this._lastBufW;
    const bufH = this._lastBufH;
    const m = this.winMetrics;
    const isDaylight = isReal6DofRoomId(this.spatialEnv.envId);
    const showCasing = !this._videoBgRemoved && Boolean(this.vrCalib.boxFrame) && !this.immersiveTheater && this.spatialEnv.envId !== 'vision_void';
    this.boxFrameGroup.visible = showCasing;

    // Use True Direct 3D Stencil Portal for ALL live Mono & SBS views (and SBS capture tests / Bullet Time);
    // keep legacy flat-RT path strictly for Mono captureMode=1 E2E pixel-exact PSNR verification when Bullet Time is off.
    const useDirectPortal = !(this.captureMode && this.viewMode !== 'sbs' && !this.bulletTime.active && this.bulletTime.fade <= 0.01);

    if (this.viewMode !== 'sbs') {
      if (useDirectPortal) {
        // --- LIVE MONO TRUE 3D APPLE VISION SPATIAL PORTAL / BULLET-TIME 3DGS ---
        if ((uploadTex || !this._glowSeeded) && this.bulletTime.fade < 0.5) {
          this._renderGlowPass(true);
        }
        this._updateCapsuleVisuals(null);

        const canvasAspect = bufW / Math.max(1, bufH);
        // Real-Scale 6DoF Mono Wide-Context FOV: constant wide field independent of head Z
        // so leaning in sharpens the focal subject naturally via 1/d perspective + CAS while preserving peripheral room context.
        const btPullback = this.bulletTime.fade;
        const hm = this.humanWinMetrics || m;
        const refW = m.widthM + (hm.widthM - m.widthM) * btPullback;
        const refH = m.heightM + (hm.heightM - m.heightM) * btPullback;
        const rollRad = (this.placementPose?.rollDeg || 0) * DEG2RAD;
        const refDist = m.winDistM + (hm.winDistM - m.winDistM) * btPullback;
        const tanHalfFovY = computeMonoWideFovTanY(refW, refH, refDist, canvasAspect, rollRad);

        const useWebGpuEdrMono = Boolean(this._hdrEdrActive && this.hdrEdrPresenter?.isActive() && this._hasHalfFloatRt);
        const nonHdrBulletMono = Boolean(bulletReadyOnly && this.bulletTime.fade > 0.5 && !(this._hdrRenderMode > 0));
        const effWebGpuEdrMono = useWebGpuEdrMono && !nonHdrBulletMono;
        const useNativeMetal3dgsMono = Boolean(
          this._nativeHdr3dgsActive && bulletReadyOnly && this.bulletTime._nativeMetalMode && this.bulletTime.fade > 0.5
        );
        const useNativeMetalMono = Boolean(this._nativeHdrMetalActive && !bulletReadyOnly && this.bulletTime.fade <= 0.01);

        this._syncHdrLightingHarmony({
          scRgbOutput: Boolean(effWebGpuEdrMono && !useNativeMetal3dgsMono && !useNativeMetalMono),
          nowMs: nowTickMs,
        });

        if (useNativeMetal3dgsMono) {
          // Tier 2 Native iOS Metal 16-bit EDR 3DGS (iOS 16/17/18):
          // - `full` ("背景融入"): WebGL2 renders full 3D room + feathered n=8 squircle cutout + 3D Gaze UI
          //   while Metal renders full Filmic Apple XDR EDR 3DGS right underneath!
          // - `scene` ("主体置入"): WebGL2 clears transparent + renders ONLY 3D Gaze UI on top while Metal
          //   composites the EDR 3DGS subject over the synchronized 360° room panorama + floor shadow with 0-frame lag!
          const macroBt = this._computeActiveMacroState(hx, hy, hz);
          const pushBt = macroBt.dPhys - macroBt.dRaw;
          const effHxBt = hx + (macroBt.normalX ?? 0) * pushBt;
          const effHyBt = hy + (macroBt.normalY ?? 0) * pushBt;
          const effHzBt = hz + (macroBt.normalZ ?? 1) * pushBt;
          const btTanY = tanHalfFovY;
          const dynNearBt = Math.max(0.005, Math.min(0.045, Number.isFinite(macroBt.zNearM) ? macroBt.zNearM : 0.025));
          const btMacroFrac = Number.isFinite(macroBt.closeFrac) ? macroBt.closeFrac : 0.0;
          const btOpacity = Math.min(1.0, (this.bulletTime.fade - 0.5) * 2.0);

          this.worldCamera.position.set(effHxBt, effHyBt, effHzBt);
          this.worldCamera.quaternion.copy(this._headQuatScratch);
          this.worldCamera.updateMatrixWorld(true);
          this.worldCamera.matrixWorldInverse.copy(this.worldCamera.matrixWorld).invert();
          this._buildWorldProjection(this.worldCamera, btTanY, canvasAspect, 0.0, dynNearBt);

          this._headPosScratch.set(effHxBt, effHyBt, effHzBt);
          this.bulletTime.updateGazeFollowOnly(this.worldCamera, this._headPosScratch);
          this._lastNativeHdrFrameState = this._buildNativeHdr3dgsFrameState({
            viewMode: 'mono',
            bufW,
            bufH,
            camL: this.worldCamera,
            camR: null,
            headWorldPos: [effHxBt, effHyBt, effHzBt],
            macroFrac: btMacroFrac,
            splatOpacity: btOpacity,
            k1: 0,
            k2: 0,
            distortZoom: 1.0,
            lensShiftLeft: 0.0,
            eyeAspect: canvasAspect,
          });

          this.windowMesh.visible = false;
          this.boxFrameGroup.visible = false;
          this.backPanelMesh.visible = false;
          this.backPanelThinMesh.visible = false;
          this.portalRimMesh.visible = false;
          this.chromeBarMesh.visible = false;
          if (this.spatialEnv?._floorMat?.uniforms?.uGlowStrength) {
            this.spatialEnv._floorMat.uniforms.uGlowStrength.value = 0.0;
          }

          r.setScissorTest(false);
          r.setRenderTarget(null);
          r.setViewport(0, 0, bufW, bufH);
          if (this.bulletTime.placementMode === 'full') {
            r.setClearColor(0x050507, 1.0);
            r.clear(true, true, true);
            r.render(this.worldScene, this.worldCamera);
            this._renderBulletHdrCutoutForCamera(this.worldCamera, btOpacity);
          } else {
            r.setClearColor(0x000000, 0.0);
            r.clear(true, true, true);
          }
          const gsBt = this._lastGazeState;
          const hideCapBt = macroBt.macroZoom > 1.05
            && !(gsBt && (gsBt.dockForcedVisible || gsBt.dockFolded || gsBt.drawerVisible || gsBt.recenterVisible || gsBt.reticleVisible));
          if ((this.capsuleMesh.visible && !hideCapBt) || this.drawerMesh.visible || (this.recenterMesh && this.recenterMesh.visible) || this.reticleMesh.visible) {
            const prevCapVis = this.capsuleMesh.visible;
            if (hideCapBt) this.capsuleMesh.visible = false;
            r.render(this.overlayScene, this.worldCamera);
            this.capsuleMesh.visible = prevCapVis;
          }
          this._lastPortalDiagnostics.macroZoom = +macroBt.macroZoom.toFixed(4);
          this._lastPortalDiagnostics.dPhysToSubjectM = +macroBt.dPhys.toFixed(4);
          return this._poseScratchL;
        }

        if (useNativeMetalMono) {
          // Tier 2 Native iOS Metal 10-bit EDR renders inside the feathered aperture while WebGL2 renders the full
          // 3D Spatial Room (Snow Terrace / Lounge / Cinema / Glass Frame) around it with a transparent cutout!
          this.windowGroup.updateMatrixWorld(true);
          this._lastNativeHdrFrameState = this._buildNativeHdrFrameState({
            viewMode: 'mono',
            bufW,
            bufH,
            hx, hy, hz,
            ox: 0, oy: 0, oz: 0,
            tanHalfFovY,
            eyeAspect: canvasAspect,
            lensShiftLeft: 0,
            k1: 0, k2: 0,
            distortZoom: 1,
            stereoScale: 1.0,
            parallaxGain: this.vrCalib.parallaxGain ?? 1.00,
            depthRelief: this.vrCalib.depthRelief ?? 1.00,
          });
          r.setScissorTest(false);
          r.setRenderTarget(null);
          r.setViewport(0, 0, bufW, bufH);
          r.setClearColor(0x050507, 1.0);
          this._renderDirectPortalEye(
            hx, hy, hz,
            0, 0, 0,
            tanHalfFovY, canvasAspect, 0.0,
            this._poseScratchL,
            1.0,
            this.vrCalib.parallaxGain ?? 1.00,
            this.vrCalib.depthRelief ?? 1.00,
            bufW, bufH,
            true
          );
          return this._poseScratchL;
        }

        r.setScissorTest(false);
        if (effWebGpuEdrMono) {
          const monoRt = this._ensureHdrMonoRt(bufW, bufH);
          r.setRenderTarget(monoRt);
        } else {
          r.setRenderTarget(null);
        }
        r.setViewport(0, 0, bufW, bufH);
        r.setClearColor(0x050507, 1.0);
        this._renderDirectPortalEye(
          hx, hy, hz,
          0, 0, 0,
          tanHalfFovY, canvasAspect, 0.0,
          this._poseScratchL,
          1.0,
          this.vrCalib.parallaxGain ?? 1.00,
          this.vrCalib.depthRelief ?? 1.00,
          bufW, bufH
        );
        if (effWebGpuEdrMono) {
          this.hdrMonoPackMat.uniforms.uSrc.value = this._hdrMonoRt.texture;
          this.hdrMonoPackMat.uniforms.uHdrPeakRatio.value = this._hdrEdrPeak;
          r.setRenderTarget(null);
          r.setViewport(0, 0, bufW, bufH);
          r.setClearColor(0x000000, 1.0);
          r.clear(true, false, false);
          r.render(this.hdrMonoPackScene, this.quadCam);
          this.hdrEdrPresenter.presentFromCanvas(this.canvas, this._hdrEdrPeak);
        }
        return this._poseScratchL;
      }

      // --- MONO CAPTURE-MODE E2E LEGACY PATH (100% Cand-B2 PSNR/coverage contract parity) ---
      this.windowMesh.visible = true;
      this.portalRimMesh.visible = false;
      this.backPanelMesh.visible = false;
      this.backPanelThinMesh.visible = false;
      this.portalMat.uniforms.uRimStrength.value = this.spatialEnv.envId === 'vision_void' ? 0.50 : 0.94;
      this.portalMat.uniforms.uFeatherM.value = m.featherM;
      this.portalMat.uniforms.uSharpenStrength.value = 0.0;
      this.portalMat.uniforms.uDaylightMode.value = isDaylight ? 1.0 : 0.0;

      this._attachLdiToOffscreen();
      this.ldiMesh.setDepthRelief(1.0, this.meta.winSpec.zWin);
      const pose = computeCandB2Pose(
        headRelDx,
        headRelDy,
        headRelDz,
        this.meta.box,
        this.meta.pose_limits,
        this._poseScratchL
      );

      this._renderLdiEye(this.rtScene, pose);
      this._renderGlowPass(false);

      this._updateCapsuleVisuals(null);
      this.portalMat.uniforms.uSrc.value = this.rtScene.texture;
      this.portalMat.uniforms.uEyeWorldPos.value.set(hx, hy, hz);
      if (this.boxFrameMat) this.boxFrameMat.uniforms.uEyeWorldPos.value.set(hx, hy, hz);

      const canvasAspect = bufW / Math.max(1, bufH);
      const tanWinY = (m.heightM / 0.78) / (2.0 * m.winDistM);
      const tanWinX = ((m.widthM / 0.82) / Math.max(0.2, canvasAspect)) / (2.0 * m.winDistM);
      const tanHalfFovY = Math.max(tanWinY, tanWinX);

      this.worldCamera.position.set(hx, hy, hz);
      this.worldCamera.quaternion.copy(this._headQuatScratch);
      this.worldCamera.updateMatrixWorld(true);
      this._buildWorldProjection(this.worldCamera, tanHalfFovY, canvasAspect, 0.0);

      r.setScissorTest(false);
      r.setRenderTarget(null);
      r.setViewport(0, 0, bufW, bufH);
      r.setClearColor(0x050507, 1.0);
      r.clear(true, true, true);
      this._syncHdrLightingHarmony({ scRgbOutput: false, nowMs: nowTickMs });
      r.render(this.worldScene, this.worldCamera);
      return pose;
    }

    // --- SBS VR BOX STEREO TRUE 3D STENCIL WINDOW PORTAL ---
    if ((uploadTex || !this._glowSeeded) && this.bulletTime.fade < 0.5) {
      this._renderGlowPass(true);
    }

    const ipdM = (this.vrCalib.ipdMm || 63) * 0.001;
    // Percival / Shibata dioptric VAC comfort controller: preserves 100% physical IPD for dEff >= 0.72m
    // and bounds vergence-accommodation mismatch inside ZCSBV at ultra-close inspection.
    const macroSbs = this._computeActiveMacroState(hx, hy, hz);
    const effIpdM = this.captureMode ? ipdM : computePercivalComfortIpd(ipdM, macroSbs.dPhys);
    const stereoScale = this.vrCalib.stereoScale ?? 1.0;
    const parallaxGain = this.vrCalib.parallaxGain ?? 1.00;
    const depthRelief = this.vrCalib.depthRelief ?? 1.00;

    // Rotate local right-eye half-IPD vector into world space (keeps accurate inter-eye axis on head roll/yaw)
    this._eyeOffScratch.set(0.5 * effIpdM, 0, 0).applyQuaternion(this._headQuatScratch);
    const ox = this._eyeOffScratch.x;
    const oy = this._eyeOffScratch.y;
    const oz = this._eyeOffScratch.z;

    this._updateCapsuleVisuals(gazeState);

    const k1 = this.vrCalib.k1 || 0;
    const k2 = this.vrCalib.k2 || 0;
    const useDistortion = Math.abs(k1) > 1e-4 || Math.abs(k2) > 1e-4;

    const halfW = bufW >> 1;
    const rightW = bufW - halfW;
    const eyeAspect = Math.max(0.1, halfW / Math.max(1, bufH));
    const tanHalfFovY = Math.tan(((this.vrCalib.fovDeg || DEFAULT_VR_CALIB.fovDeg) * 0.5) * DEG2RAD);
    const ndcLensShiftLeft = computeOpticalLensShiftLeft(
      this.vrCalib.ipdMm,
      bufW,
      this._lastDpr || 1,
      this.vrCalib.lensDistancePx,
      this.displayMetrics,
      Boolean(this.vrCalib.lockHalfScreen)
    );
    this._lastLensShiftLeft = ndcLensShiftLeft;

    const distortZoom = useDistortion
      ? Math.max(1.0, 1.0 + Math.max(0, k1) * 0.85 + Math.max(0, k2) * 0.72)
      : 1.0;
    const effTanHalfFovY = tanHalfFovY * distortZoom;

    // Batched Single-RT Stereo SBS 3DGS fast path (when opaque 3DGS replaces video portal):
    // Renders L+R 3DGS into `_rtBullet` BEFORE binding `rtStereo` so `rtStereo` has ZERO mid-pass RT
    // switches (preventing WebGL2 MSAA `invalidateFramebuffer` background wipes on iOS/Desktop AND
    // keeping mobile TBDR GMEM completely on-chip for the entire world + 3DGS + UI pass!).
    const bulletFadeSbs = this.bulletTime.fade;
    const sbsOpaqueBullet = bulletFadeSbs > 0.5 && this.bulletTime.ready;
    const useNativeMetal3dgsSbs = Boolean(
      this._nativeHdr3dgsActive && sbsOpaqueBullet && this.bulletTime._nativeMetalMode
    );
    const useWebGpuEdrSbs = Boolean(
      this._hdrEdrActive
      && this.hdrEdrPresenter?.isActive()
      && this._hasHalfFloatRt
      && !(sbsOpaqueBullet && !(this._hdrRenderMode > 0))
    );
    const useNativeMetalSbs = Boolean(this._nativeHdrMetalActive && !sbsOpaqueBullet && this.bulletTime.fade <= 0.01);
    // Lens colour correction needs the post pass; low-end browsers only get it when that pass runs anyway.
    const chroma = this.captureMode ? 0 : Math.max(0, Number(this.vrCalib.chroma ?? 1) || 0);
    const needStereoRt = useDistortion || useWebGpuEdrSbs || (chroma > 1e-3 && !isMobilePerfTier(this.deviceTier));

    this._syncHdrLightingHarmony({
      scRgbOutput: Boolean(useWebGpuEdrSbs && !useNativeMetal3dgsSbs && !useNativeMetalSbs),
      nowMs: nowTickMs,
    });

    if (useNativeMetalSbs) {
      // Tier 2 Native iOS Metal 10-bit EDR renders both stereo eyes behind WKWebView while WebGL2 renders the full
      // stereo 3D Spatial Room + Glass Frame + transparent feathered cutout + 3D Gaze UI right on top!
      this.windowGroup.updateMatrixWorld(true);
      this._lastNativeHdrFrameState = this._buildNativeHdrFrameState({
        viewMode: 'sbs',
        bufW,
        bufH,
        hx, hy, hz,
        ox, oy, oz,
        tanHalfFovY: effTanHalfFovY,
        eyeAspect,
        lensShiftLeft: ndcLensShiftLeft,
        k1: useDistortion ? k1 : 0,
        k2: useDistortion ? k2 : 0,
        distortZoom,
        stereoScale,
        parallaxGain,
        depthRelief,
      });
    }

    if (useNativeMetal3dgsSbs) {
      const bulletOpacitySbs = Math.min(1.0, (bulletFadeSbs - 0.5) * 2.0);
      const pushSbs = macroSbs.dPhys - macroSbs.dRaw;
      const effHxSbs = hx + (macroSbs.normalX ?? 0) * pushSbs;
      const effHySbs = hy + (macroSbs.normalY ?? 0) * pushSbs;
      const effHzSbs = hz + (macroSbs.normalZ ?? 1) * pushSbs;
      const sbsMacroTanY = effTanHalfFovY;
      const dynNearSbs = Math.max(0.005, Math.min(0.045, Number.isFinite(macroSbs.zNearM) ? macroSbs.zNearM : 0.025));
      const btMacroFrac = Number.isFinite(macroSbs.closeFrac) ? macroSbs.closeFrac : 0.0;

      this._sbsCamL.position.set(effHxSbs - ox, effHySbs - oy, effHzSbs - oz);
      this._sbsCamL.quaternion.copy(this._headQuatScratch);
      this._sbsCamL.updateMatrixWorld(true);
      this._buildWorldProjection(this._sbsCamL, sbsMacroTanY, eyeAspect, ndcLensShiftLeft, dynNearSbs, false, true);

      this._sbsCamR.position.set(effHxSbs + ox, effHySbs + oy, effHzSbs + oz);
      this._sbsCamR.quaternion.copy(this._headQuatScratch);
      this._sbsCamR.updateMatrixWorld(true);
      this._buildWorldProjection(this._sbsCamR, sbsMacroTanY, eyeAspect, -ndcLensShiftLeft, dynNearSbs, true, true);

      this.worldCamera.position.copy(this._sbsCamL.position);
      this.worldCamera.quaternion.copy(this._sbsCamL.quaternion);
      this.worldCamera.projectionMatrix.copy(this._sbsCamL.projectionMatrix);
      this.worldCamera.projectionMatrixInverse.copy(this._sbsCamL.projectionMatrixInverse);
      this.worldCamera.updateMatrixWorld(true);

      this._headPosScratch.set(effHxSbs, effHySbs, effHzSbs);
      this.bulletTime.updateGazeFollowOnly(this._sbsCamL, this._headPosScratch);
      this._lastNativeHdrFrameState = this._buildNativeHdr3dgsFrameState({
        viewMode: 'sbs',
        bufW,
        bufH,
        camL: this._sbsCamL,
        camR: this._sbsCamR,
        headWorldPos: [effHxSbs, effHySbs, effHzSbs],
        macroFrac: btMacroFrac,
        splatOpacity: bulletOpacitySbs,
        k1: useDistortion ? k1 : 0,
        k2: useDistortion ? k2 : 0,
        distortZoom,
        lensShiftLeft: ndcLensShiftLeft,
        eyeAspect,
      });

      this.windowMesh.visible = false;
      this.boxFrameGroup.visible = false;
      this.backPanelMesh.visible = false;
      this.backPanelThinMesh.visible = false;
      this.portalRimMesh.visible = false;
      this.chromeBarMesh.visible = false;
      if (this.videoSubjectShadowMesh) this.videoSubjectShadowMesh.visible = false;
      if (this.spatialEnv?._floorMat?.uniforms?.uGlowStrength) {
        this.spatialEnv._floorMat.uniforms.uGlowStrength.value = 0.0;
      }

      if (needStereoRt) {
        this._ensureStereoRt(bufW, bufH, false);
        r.setRenderTarget(this.rtStereo);
      } else {
        r.setRenderTarget(null);
      }

      const isFullSbs = this.bulletTime.placementMode === 'full';
      r.setScissorTest(false);
      r.setViewport(0, 0, bufW, bufH);
      r.setClearColor(isFullSbs ? 0x050507 : 0x000000, isFullSbs ? 1.0 : 0.0);
      r.clear(true, true, true);
      r.setScissorTest(true);

      if (isFullSbs) {
        r.setViewport(0, 0, halfW, bufH);
        r.setScissor(0, 0, halfW, bufH);
        r.render(this.worldScene, this._sbsCamL);
        this._renderBulletHdrCutoutForCamera(this._sbsCamL, bulletOpacitySbs);

        r.setViewport(halfW, 0, rightW, bufH);
        r.setScissor(halfW, 0, rightW, bufH);
        r.render(this.worldScene, this._sbsCamR);
        this._renderBulletHdrCutoutForCamera(this._sbsCamR, bulletOpacitySbs);
      }

      const gsSbs = this._lastGazeState;
      const hideCapsuleMacro = macroSbs.macroZoom > 1.05
        && !(gsSbs && (gsSbs.dockForcedVisible || gsSbs.dockFolded || gsSbs.drawerVisible || gsSbs.recenterVisible || gsSbs.reticleVisible));
      if ((this.capsuleMesh.visible && !hideCapsuleMacro) || this.drawerMesh.visible || (this.recenterMesh && this.recenterMesh.visible) || this.reticleMesh.visible) {
        const prevCapVis = this.capsuleMesh.visible;
        if (hideCapsuleMacro) this.capsuleMesh.visible = false;
        r.setViewport(0, 0, halfW, bufH);
        r.setScissor(0, 0, halfW, bufH);
        r.render(this.overlayScene, this._sbsCamL);
        r.setViewport(halfW, 0, rightW, bufH);
        r.setScissor(halfW, 0, rightW, bufH);
        r.render(this.overlayScene, this._sbsCamR);
        this.capsuleMesh.visible = prevCapVis;
      }

      this._lastPortalDiagnostics.macroZoom = +macroSbs.macroZoom.toFixed(4);
      this._lastPortalDiagnostics.dPhysToSubjectM = +macroSbs.dPhys.toFixed(4);
    } else if (sbsOpaqueBullet) {
      const bulletOpacitySbs = Math.min(1.0, (bulletFadeSbs - 0.5) * 2.0);
      const pushSbs = macroSbs.dPhys - macroSbs.dRaw;
      const effHxSbs = hx + (macroSbs.normalX ?? 0) * pushSbs;
      const effHySbs = hy + (macroSbs.normalY ?? 0) * pushSbs;
      const effHzSbs = hz + (macroSbs.normalZ ?? 1) * pushSbs;
      const sbsMacroTanY = effTanHalfFovY;
      const dynNearSbs = Math.max(0.005, Math.min(0.045, Number.isFinite(macroSbs.zNearM) ? macroSbs.zNearM : 0.025));

      this._sbsCamL.position.set(effHxSbs - ox, effHySbs - oy, effHzSbs - oz);
      this._sbsCamL.quaternion.copy(this._headQuatScratch);
      this._sbsCamL.updateMatrixWorld(true);
      this._buildWorldProjection(this._sbsCamL, sbsMacroTanY, eyeAspect, ndcLensShiftLeft, dynNearSbs, false, true);

      this._sbsCamR.position.set(effHxSbs + ox, effHySbs + oy, effHzSbs + oz);
      this._sbsCamR.quaternion.copy(this._headQuatScratch);
      this._sbsCamR.updateMatrixWorld(true);
      this._buildWorldProjection(this._sbsCamR, sbsMacroTanY, eyeAspect, -ndcLensShiftLeft, dynNearSbs, true, true);

      // Keep worldCamera synced to left eye so syncBulletTimeSort() stays exact
      this.worldCamera.position.copy(this._sbsCamL.position);
      this.worldCamera.quaternion.copy(this._sbsCamL.quaternion);
      this.worldCamera.projectionMatrix.copy(this._sbsCamL.projectionMatrix);
      this.worldCamera.projectionMatrixInverse.copy(this._sbsCamL.projectionMatrixInverse);
      this.worldCamera.updateMatrixWorld(true);

      this.windowMesh.visible = false;
      this.boxFrameGroup.visible = false;
      this.backPanelMesh.visible = false;
      this.backPanelThinMesh.visible = false;
      this.portalRimMesh.visible = false;
      this.chromeBarMesh.visible = false;
      if (this.videoSubjectShadowMesh) this.videoSubjectShadowMesh.visible = false;
      if (this.spatialEnv?._floorMat?.uniforms?.uGlowStrength) {
        this.spatialEnv._floorMat.uniforms.uGlowStrength.value = 0.0;
      }

      if (this.bulletTime._activeMesh && this.bulletTime._activeMesh.opacity !== 1.0) {
        this.bulletTime._activeMesh.opacity = 1.0;
      }
      if (this.bulletTime.shadowMat) this.bulletTime.shadowMat.uniforms.uAlpha.value = bulletOpacitySbs;
      if (this.bulletTime.pedestalMat) this.bulletTime.pedestalMat.uniforms.uAlpha.value = bulletOpacitySbs;
      if (this.bulletTime.veilMat) this.bulletTime.veilMat.uniforms.uAlpha.value = 0.0;

      // Pre-Pass (OUTSIDE rtStereo!): Render L+R 3DGS into `_rtBullet` before binding `rtStereo`!
      this._headPosScratch.set(effHxSbs, effHySbs, effHzSbs);
      const btMacroFrac = Number.isFinite(macroSbs.closeFrac) ? macroSbs.closeFrac : 0.0;
      const btPrep = this.bulletTime.renderStereoSbsPair(
        this._sbsCamL, this._sbsCamR,
        halfW, rightW, bufH,
        this._headPosScratch,
        this.worldScene,
        { macroFrac: btMacroFrac, phase: 'offscreen' }
      );

      // Now bind target framebuffer ONCE for the entire World -> Shadow -> 3DGS Composite -> UI pass!
      if (needStereoRt) {
        this._ensureStereoRt(bufW, bufH, useWebGpuEdrSbs);
        r.setRenderTarget(this.rtStereo);
      } else {
        r.setRenderTarget(null);
      }

      // Pass 1: Clear & draw 3D spatial environment for both eyes on target FB
      r.setScissorTest(false);
      r.setViewport(0, 0, bufW, bufH);
      r.setClearColor(0x050507, 1.0);
      r.clear(true, true, true);
      r.setScissorTest(true);

      r.setViewport(0, 0, halfW, bufH);
      r.setScissor(0, 0, halfW, bufH);
      r.render(this.worldScene, this._sbsCamL);

      r.setViewport(halfW, 0, rightW, bufH);
      r.setScissor(halfW, 0, rightW, bufH);
      r.render(this.worldScene, this._sbsCamR);

      // Pass 2: Zero-RT-switch composite of shadows + L/R 3DGS onto target FB!
      if (btPrep) {
        this.bulletTime.renderStereoSbsPair(
          this._sbsCamL, this._sbsCamR,
          halfW, rightW, bufH,
          this._headPosScratch,
          null,
          { macroFrac: btMacroFrac, phase: 'composite', isMobilePerf: btPrep.isMobilePerf }
        );
      }

      // Pass 3: Floating 3D VR Gaze-Dwell Dock, Drawer & Reticle on top of both eyes
      const gsSbs = this._lastGazeState;
      const hideCapsuleMacro = macroSbs.macroZoom > 1.05
        && !(gsSbs && (gsSbs.dockForcedVisible || gsSbs.dockFolded || gsSbs.drawerVisible || gsSbs.recenterVisible || gsSbs.reticleVisible));
      if ((this.capsuleMesh.visible && !hideCapsuleMacro) || this.drawerMesh.visible || (this.recenterMesh && this.recenterMesh.visible) || this.reticleMesh.visible) {
        const prevCapVis = this.capsuleMesh.visible;
        if (hideCapsuleMacro) this.capsuleMesh.visible = false;
        r.setViewport(0, 0, halfW, bufH);
        r.setScissor(0, 0, halfW, bufH);
        r.render(this.overlayScene, this._sbsCamL);
        r.setViewport(halfW, 0, rightW, bufH);
        r.setScissor(halfW, 0, rightW, bufH);
        r.render(this.overlayScene, this._sbsCamR);
        this.capsuleMesh.visible = prevCapVis;
      }

      this._lastPortalDiagnostics.macroZoom = +macroSbs.macroZoom.toFixed(4);
      this._lastPortalDiagnostics.dPhysToSubjectM = +macroSbs.dPhys.toFixed(4);
    } else {
      if (needStereoRt) {
        this._ensureStereoRt(bufW, bufH, useWebGpuEdrSbs);
        r.setRenderTarget(this.rtStereo);
      } else {
        r.setRenderTarget(null);
      }
      r.setScissorTest(true);
      r.setClearColor(0x050507, 1.0);

      // Left eye (viewport 0..halfW)
      r.setViewport(0, 0, halfW, bufH);
      r.setScissor(0, 0, halfW, bufH);
      this._renderDirectPortalEye(
        hx, hy, hz,
        -ox, -oy, -oz,
        effTanHalfFovY, eyeAspect, ndcLensShiftLeft,
        this._poseScratchL,
        stereoScale, parallaxGain, depthRelief,
        halfW, bufH,
        useNativeMetalSbs,
        { isRightEye: false, isSbs: true }
      );

      // Right eye (viewport halfW..bufW)
      r.setViewport(halfW, 0, rightW, bufH);
      r.setScissor(halfW, 0, rightW, bufH);
      this._renderDirectPortalEye(
        hx, hy, hz,
        ox, oy, oz,
        effTanHalfFovY, eyeAspect, -ndcLensShiftLeft,
        this._poseScratchR,
        stereoScale, parallaxGain, depthRelief,
        rightW, bufH,
        useNativeMetalSbs,
        { isRightEye: true, isSbs: true }
      );
    }

    r.setScissorTest(false);

    // Optional Brown-Conrady Radial Barrel Distortion + True EDR HLG Pack Post-Pass
    if (needStereoRt) {
      const du = this.distortMat.uniforms;
      du.uStereoTex.value = this.rtStereo.texture;
      du.uK.value.set(useDistortion ? k1 : 0.0, useDistortion ? k2 : 0.0);
      du.uLensShiftX.value = ndcLensShiftLeft;
      du.uEyeAspect.value = eyeAspect;
      du.uDistortZoom.value = useDistortion ? distortZoom : 1.0;
      du.uChroma.value = chroma;
      // Avoid double-sharpening 3DGS splats (bulletTime3dgs already runs gentle single-pass CAS; uiMask still sharpens 3D UI text!)
      du.uSharpen.value = (this.captureMode || sbsOpaqueBullet) ? 0.0 : 0.18;
      du.uHdrPackHlg.value = useWebGpuEdrSbs ? 1.0 : 0.0;
      du.uHdrPeakRatio.value = this._hdrEdrPeak;
      const preserveNativeAlpha = useNativeMetalSbs || useNativeMetal3dgsSbs;
      du.uPreserveAlpha.value = preserveNativeAlpha ? 1.0 : 0.0;

      r.setRenderTarget(null);
      r.setViewport(0, 0, bufW, bufH);
      r.setClearColor(0x000000, preserveNativeAlpha ? 0.0 : 1.0);
      r.clear(true, false, false);
      r.render(this.distortScene, this.quadCam);
      if (useWebGpuEdrSbs) {
        this.hdrEdrPresenter.presentFromCanvas(this.canvas, this._hdrEdrPeak);
      }
    }

    return this._poseScratchL;
  }

  getLastStereoState() {
    return {
      viewMode: this.viewMode,
      envId: this.spatialEnv.envId,
      activeShotId: this._activeShotId,
      lensShiftLeftNdc: +this._lastLensShiftLeft.toFixed(4),
      leftVirtPose: [this._poseScratchL.vx, this._poseScratchL.vy, this._poseScratchL.vz],
      rightVirtPose: [this._poseScratchR.vx, this._poseScratchR.vy, this._poseScratchR.vz],
      winMetrics: this.winMetrics ? { ...this.winMetrics } : null,
      realRoomScaleAdj: this._lastRealRoomScaleAdj ? { ...this._lastRealRoomScaleAdj } : null,
      placementPose: this.getPlacementPose(),
      winCenterW: [
        +this._winCenterWScratch.x.toFixed(4),
        +this._winCenterWScratch.y.toFixed(4),
        +this._winCenterWScratch.z.toFixed(4),
      ],
      winNormalW: [
        +this._winNormalW.x.toFixed(4),
        +this._winNormalW.y.toFixed(4),
        +this._winNormalW.z.toFixed(4),
      ],
      portalDiagnostics: { ...this._lastPortalDiagnostics },
      viewingEnvelope: { ...this._viewEnvScratch, activeShotId: this._activeShotId },
      bulletTime: this.bulletTime.getState(),
    };
  }

  /**
   * Projects the floating Apple Vision window's 4 aperture corners into drawing-buffer coordinates
   * (`[x, y, w, h]` top-down px) for Mono diagnostics.
   */
  getWindowScreenRect() {
    if (!this.winMetrics || this.viewMode === 'sbs') return null;
    const m = this.winMetrics;
    const bufW = this._lastBufW || 1;
    const bufH = this._lastBufH || 1;
    this.windowGroup.updateMatrixWorld(true);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const corners = [
      [-m.halfW, -m.halfH],
      [m.halfW, -m.halfH],
      [m.halfW, m.halfH],
      [-m.halfW, m.halfH],
    ];
    for (const [cx, cy] of corners) {
      this._projCornerScratch.set(cx, cy, 0).applyMatrix4(this.windowGroup.matrixWorld).project(this.worldCamera);
      const sx = (this._projCornerScratch.x * 0.5 + 0.5) * bufW;
      const sy = (0.5 - this._projCornerScratch.y * 0.5) * bufH;
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    return [
      Math.round(minX),
      Math.round(minY),
      Math.round(Math.max(0, maxX - minX)),
      Math.round(Math.max(0, maxY - minY)),
    ];
  }

  _measureCoverageForVirtPose(vx, vy, vz) {
    const r = this.renderer;
    const w = this.rtW;
    const h = this.rtH;
    this._attachLdiToOffscreen();
    this.ldiMesh.setDebugCoverage(true);
    applyKooimaCamera(this.ldiCamera, vx, vy, vz, this.meta.intrinsics, this.meta.winSpec);

    r.setScissorTest(false);
    r.setRenderTarget(this.rtCov);
    r.setViewport(0, 0, w, h);
    r.setClearColor(0x000000, 0.0);
    r.clear(true, true, false);
    r.render(this.ldiScene, this.ldiCamera);
    r.readRenderTargetPixels(this.rtCov, 0, 0, w, h, this.covBuf);
    r.setRenderTarget(null);
    this.ldiMesh.setDebugCoverage(false);

    const featherPx = this._winRectPx.featherPx;
    const cornerPx = this._winRectPx.cornerPx;
    const cx = 0.5 * w;
    const cy = 0.5 * h;
    const hw = Math.max(1, 0.5 * w - featherPx);
    const hh = Math.max(1, 0.5 * h - featherPx);
    const cr = Math.max(1, cornerPx - featherPx);
    const band = Math.max(4, Math.round(Math.min(w, h) * 0.05));

    let uncovered = 0;
    let interiorTotal = 0;
    let minAlpha = 255;
    let bTop = 0;
    let bBot = 0;
    let bLeft = 0;
    let bRight = 0;

    for (let y = 0; y < h; y++) {
      const pyTop = h - 1 - y;
      const rowOff = y * w * 4;
      for (let x = 0; x < w; x++) {
        const sdf = sdRoundRectJs(x + 0.5, pyTop + 0.5, cx, cy, hw, hh, cr);
        if (sdf > 0.0) continue;
        interiorTotal++;
        const a = this.covBuf[rowOff + x * 4 + 3];
        if (a < minAlpha) minAlpha = a;
        if (a < 253) {
          uncovered++;
          if (pyTop < featherPx + band) bTop++;
          if (pyTop >= h - featherPx - band) bBot++;
          if (x < featherPx + band) bLeft++;
          if (x >= w - featherPx - band) bRight++;
        }
      }
    }

    return {
      uncoveredPx: uncovered,
      uncovered_px: uncovered,
      totalInteriorPx: interiorTotal,
      interior_total_px: interiorTotal,
      minAlpha: +(minAlpha / 255.0).toFixed(4),
      min_alpha: +(minAlpha / 255.0).toFixed(4),
      borderUncovered: { top: bTop, bot: bBot, left: bLeft, right: bRight },
    };
  }

  measureCoverage(dxM, dyM, dzM) {
    if (!this.meta || !this.ldiMesh) {
      return {
        uncoveredPx: 0,
        uncovered_px: 0,
        totalInteriorPx: 0,
        interior_total_px: 0,
        minAlpha: 1,
        borderUncovered: { top: 0, bot: 0, left: 0, right: 0 },
      };
    }
    this.syncLayout(false);
    this.ldiMesh.setDepthRelief(1.0, this.meta.winSpec.zWin);
    const pose = computeCandB2Pose(
      dxM,
      dyM,
      dzM,
      this.meta.box,
      this.meta.pose_limits,
      this._poseScratchL
    );
    return this._measureCoverageForVirtPose(pose.vx, pose.vy, pose.vz);
  }

  measureStereoCoverage(headPos, headQuat) {
    if (!this.meta || !this.ldiMesh) return null;
    this.syncLayout(false);
    const hx = headPos?.[0] || 0;
    const hy = headPos?.[1] || 0;
    const hz = headPos?.[2] || 0;
    this._headQuatScratch.set(
      headQuat?.[0] || 0,
      headQuat?.[1] || 0,
      headQuat?.[2] || 0,
      headQuat?.[3] ?? 1
    ).normalize();
    const ipdM = (this.vrCalib.ipdMm || 63) * 0.001;
    const stereoScale = this.vrCalib.stereoScale ?? 1.0;
    const parallaxGain = this.vrCalib.parallaxGain ?? 1.00;
    const depthRelief = this.vrCalib.depthRelief ?? 1.00;
    this.ldiMesh.setDepthRelief(depthRelief, this.meta.winSpec.zWin);
    const portalOptics = this.winMetrics
      ? { zWinM: this.meta.winSpec.zWin, windowDistM: this.winMetrics.winDistM }
      : null;
    this._eyeOffScratch.set(0.5 * ipdM, 0, 0).applyQuaternion(this._headQuatScratch);
    const poseL = computeStereoCandB2Pose(
      hx, hy, -hz,
      -this._eyeOffScratch.x, -this._eyeOffScratch.y, this._eyeOffScratch.z,
      this.meta.box, this.meta.pose_limits, stereoScale, this._poseScratchL, parallaxGain, portalOptics
    );
    const poseR = computeStereoCandB2Pose(
      hx, hy, -hz,
      this._eyeOffScratch.x, this._eyeOffScratch.y, -this._eyeOffScratch.z,
      this.meta.box, this.meta.pose_limits, stereoScale, this._poseScratchR, parallaxGain, portalOptics
    );
    const res = {
      left: this._measureCoverageForVirtPose(poseL.vx, poseL.vy, poseL.vz),
      right: this._measureCoverageForVirtPose(poseR.vx, poseR.vy, poseR.vz),
      leftVirtPose: [poseL.vx, poseL.vy, poseL.vz],
      rightVirtPose: [poseR.vx, poseR.vy, poseR.vz],
    };
    if (this.viewMode !== 'sbs') {
      this.ldiMesh.setDepthRelief(1.0, this.meta.winSpec.zWin);
    }
    return res;
  }

  _readRtToDataUrl(rt) {
    const w = this.rtW;
    const h = this.rtH;
    if (!this._capturePixels || this._capturePixels.length !== w * h * 4) {
      this._capturePixels = new Uint8Array(w * h * 4);
    }
    this.renderer.readRenderTargetPixels(rt, 0, 0, w, h, this._capturePixels);

    if (!this._captureCanvas) {
      this._captureCanvas = document.createElement('canvas');
      this._captureCtx = this._captureCanvas.getContext('2d');
    }
    if (this._captureCanvas.width !== w || this._captureCanvas.height !== h) {
      this._captureCanvas.width = w;
      this._captureCanvas.height = h;
      this._captureImgData = this._captureCtx.createImageData(w, h);
    }
    const pixels = this._capturePixels;
    const dst = this._captureImgData.data;
    const rowBytes = w * 4;
    for (let y = 0; y < h; y++) {
      const srcRow = (h - 1 - y) * rowBytes;
      const dstRow = y * rowBytes;
      dst.set(pixels.subarray(srcRow, srcRow + rowBytes), dstRow);
    }
    this._captureCtx.putImageData(this._captureImgData, 0, 0);
    return this._captureCanvas.toDataURL('image/png');
  }

  captureInteriorDataUrl(dxM, dyM, dzM) {
    if (!this.meta || !this.ldiMesh) {
      throw new Error('Renderer not ready for interior capture');
    }
    this.syncLayout(false);
    this.ldiMesh.setDepthRelief(1.0, this.meta.winSpec.zWin);
    const pose = computeCandB2Pose(
      dxM,
      dyM,
      dzM,
      this.meta.box,
      this.meta.pose_limits,
      this._poseScratchL
    );
    this._renderLdiEye(this.rtScene, pose);
    this.renderer.setRenderTarget(null);
    return this._readRtToDataUrl(this.rtScene);
  }

  captureStereoEyeDataUrls(headPos, headQuat) {
    if (!this.meta || !this.ldiMesh) {
      throw new Error('Renderer not ready for stereo capture');
    }
    this.syncLayout(false);
    let hx = Number.isFinite(headPos?.[0]) ? headPos[0] : 0;
    let hy = Number.isFinite(headPos?.[1]) ? headPos[1] : 0;
    let hz = Number.isFinite(headPos?.[2]) ? headPos[2] : 0;
    let airWallState = { clamped: false, intensity: 0, wall: null, distToWallM: Infinity, pos: [hx, hy, hz] };
    if (!this.captureMode && this.spatialEnv?.envId !== 'calib_room') {
      airWallState = clampHeadPosToRoomAirWall([hx, hy, hz], this.spatialEnv.envId);
      hx = airWallState.pos[0];
      hy = airWallState.pos[1];
      hz = airWallState.pos[2];
    }
    this._lastAirWallState = airWallState;
    if (this.spatialEnv) {
      if (typeof this.spatialEnv.applyRoomShellComfortOffset === 'function') {
        this.spatialEnv.applyRoomShellComfortOffset([hx, hy, hz]);
        if (this.avatarManager) {
          this.avatarManager.setRoomShellComfortOffset(this.spatialEnv._roomMeshesGroup?.position || this.spatialEnv.position);
        }
      }
      if (typeof this.spatialEnv.updateAirWallCue === 'function') {
        this.spatialEnv.updateAirWallCue(airWallState);
      }
    }
    this._headQuatScratch.set(
      Number.isFinite(headQuat?.[0]) ? headQuat[0] : 0,
      Number.isFinite(headQuat?.[1]) ? headQuat[1] : 0,
      Number.isFinite(headQuat?.[2]) ? headQuat[2] : 0,
      Number.isFinite(headQuat?.[3]) ? headQuat[3] : 1
    ).normalize();
    const ipdM = (this.vrCalib.ipdMm || 63) * 0.001;
    const stereoScale = this.vrCalib.stereoScale ?? 1.0;
    const parallaxGain = this.vrCalib.parallaxGain ?? 1.00;
    const depthRelief = this.vrCalib.depthRelief ?? 1.00;
    const portalOptics = this.winMetrics
      ? { zWinM: this.meta.winSpec.zWin, windowDistM: this.winMetrics.winDistM }
      : null;
    this._eyeOffScratch.set(0.5 * ipdM, 0, 0).applyQuaternion(this._headQuatScratch);
    const poseL = computeStereoCandB2Pose(
      hx, hy, -hz,
      -this._eyeOffScratch.x, -this._eyeOffScratch.y, this._eyeOffScratch.z,
      this.meta.box, this.meta.pose_limits, stereoScale, this._poseScratchL, parallaxGain, portalOptics
    );
    const poseR = computeStereoCandB2Pose(
      hx, hy, -hz,
      this._eyeOffScratch.x, this._eyeOffScratch.y, -this._eyeOffScratch.z,
      this.meta.box, this.meta.pose_limits, stereoScale, this._poseScratchR, parallaxGain, portalOptics
    );
    this._attachLdiToOffscreen();
    this.ldiMesh.setDepthRelief(depthRelief, this.meta.winSpec.zWin);
    this._renderLdiEye(this.rtScene, poseL);
    this._renderLdiEye(this.rtSceneRight, poseR);
    this.renderer.setRenderTarget(null);
    const leftDataUrl = this._readRtToDataUrl(this.rtScene);
    const rightDataUrl = this._readRtToDataUrl(this.rtSceneRight);
    return {
      width: this.rtW,
      height: this.rtH,
      leftDataUrl,
      rightDataUrl,
      leftVirtPose: [poseL.vx, poseL.vy, poseL.vz],
      rightVirtPose: [poseR.vx, poseR.vy, poseR.vz],
    };
  }

  _restoreRoomDepthForAvatars(r, camera) {
    if (!this.spatialEnv || !this.worldScene) return;
    const prevAvShadowVis = this.avatarShadowGroup ? this.avatarShadowGroup.visible : false;
    const prevWinVis = this.windowGroup ? this.windowGroup.visible : false;
    const prevSubShadowVis = this.videoSubjectShadowMesh ? this.videoSubjectShadowMesh.visible : false;
    const prevBg = this.worldScene.background;
    const hiddenObjs = [];
    const savedMats = [];
    const seenMats = new Set();

    const walk = (obj) => {
      if (!obj || !obj.visible) return;
      if (obj.isLine || obj.isLineSegments || obj.isPoints || obj.isSprite) {
        hiddenObjs.push([obj, obj.visible]);
        obj.visible = false;
        return;
      }
      if (obj.isMesh) {
        const rawMat = obj.material;
        const mats = Array.isArray(rawMat) ? rawMat : (rawMat ? [rawMat] : []);
        const allOpaqueDepthWrite = mats.length > 0 && mats.every((m) => m && m.depthWrite === true && !m.transparent);
        if (allOpaqueDepthWrite) {
          for (const m of mats) {
            if (!seenMats.has(m)) {
              seenMats.add(m);
              savedMats.push([m, m.colorWrite]);
              m.colorWrite = false;
            }
          }
        } else {
          hiddenObjs.push([obj, obj.visible]);
          obj.visible = false;
          return;
        }
      }
      const children = obj.children;
      if (children && children.length > 0) {
        for (let i = 0; i < children.length; i++) {
          walk(children[i]);
        }
      }
    };

    try {
      if (this.avatarShadowGroup) this.avatarShadowGroup.visible = false;
      if (this.windowGroup) this.windowGroup.visible = false;
      if (this.videoSubjectShadowMesh) this.videoSubjectShadowMesh.visible = false;
      this.worldScene.background = null;
      walk(this.spatialEnv);
      if (savedMats.length > 0) {
        r.render(this.worldScene, camera);
      }
    } finally {
      for (let i = 0; i < savedMats.length; i++) {
        savedMats[i][0].colorWrite = savedMats[i][1];
      }
      for (let i = 0; i < hiddenObjs.length; i++) {
        hiddenObjs[i][0].visible = hiddenObjs[i][1];
      }
      this.worldScene.background = prevBg;
      if (this.avatarShadowGroup) this.avatarShadowGroup.visible = prevAvShadowVis;
      if (this.windowGroup) this.windowGroup.visible = prevWinVis;
      if (this.videoSubjectShadowMesh) this.videoSubjectShadowMesh.visible = prevSubShadowVis;
    }
  }

  _updateFrustumWalls(zPortal, usePortalStencil, glassDissolve, daylight, wallFade = 1.0, explicitPortal = null) {
    const mesh = this.frustumWallMesh;
    if (!mesh) return;
    const u0 = this.ldiMesh?.meshes?.[0]?.material?.uniforms;
    const intrMeta = this.meta?.intrinsics;
    const hasIntr = Boolean((u0?.uIntrinsics && u0?.uSrcSize) || (intrMeta && this.meta?.src_width && this.meta?.src_height));
    const on = this.frustumWallsVisible === true && this.frustumWalls !== false && this.wideAngleMode !== 'flatten' && !this.captureMode
      && usePortalStencil && glassDissolve < 0.02 && wallFade > 0.003
      && hasIntr && !(u0?.uVr180Mode && u0.uVr180Mode.value === 1);
    mesh.visible = on;
    if (!on) return;
    const fx = u0?.uIntrinsics ? u0.uIntrinsics.value.x : Number(intrMeta.fx || this.meta.src_width);
    const fy = u0?.uIntrinsics ? u0.uIntrinsics.value.y : Number(intrMeta.fy || this.meta.src_width);
    const cx = u0?.uIntrinsics ? u0.uIntrinsics.value.z : Number(intrMeta.cx ?? this.meta.src_width * 0.5);
    const cy = u0?.uIntrinsics ? u0.uIntrinsics.value.w : Number(intrMeta.cy ?? this.meta.src_height * 0.5);
    const sx = u0?.uSrcSize ? u0.uSrcSize.value.x : Number(this.meta.src_width);
    const sy = u0?.uSrcSize ? u0.uSrcSize.value.y : Number(this.meta.src_height);
    const sig = `${fx.toFixed(3)}|${fy.toFixed(3)}|${cx.toFixed(3)}|${cy.toFixed(3)}|${sx}|${sy}`;
    if (sig !== this._frustumWallSig) {
      this._frustumWallSig = sig;
      mesh.geometry.dispose();
      mesh.geometry = buildContentFrustumWallGeometry(fx, fy, cx, cy, sx, sy);
    }
    const wu = this.frustumWallMat.uniforms;
    wu.uZPortal.value = Math.max(0.15, zPortal);
    wu.uDaylightMode.value = daylight;
    if (explicitPortal) {
      wu.uPortalFeatherOn.value = explicitPortal.featherOn ? 1 : 0;
      wu.uEyeWorldPos.value.copy(explicitPortal.eyeWorldPos);
      wu.uWinCenterW.value.copy(explicitPortal.winCenterW);
      wu.uWinInvRot.value.copy(explicitPortal.winInvRot);
      wu.uWinHalfM.value.set(explicitPortal.winHalfW, explicitPortal.winHalfH);
      wu.uWinCornerR.value = explicitPortal.winCornerR;
      wu.uWinFeatherM.value = explicitPortal.winFeatherM;
      wu.uPortalEdgePolish.value = explicitPortal.portalEdgePolish;
      wu.uPortalOpacity.value = (explicitPortal.portalOpacity ?? 1.0) * wallFade;
    } else if (u0) {
      wu.uPortalFeatherOn.value = u0.uPortalFeatherOn.value;
      wu.uEyeWorldPos.value.copy(u0.uEyeWorldPos.value);
      wu.uWinCenterW.value.copy(u0.uWinCenterW.value);
      wu.uWinInvRot.value.copy(u0.uWinInvRot.value);
      wu.uWinHalfM.value.copy(u0.uWinHalfM.value);
      wu.uWinCornerR.value = u0.uWinCornerR.value;
      wu.uWinFeatherM.value = u0.uWinFeatherM.value;
      wu.uPortalEdgePolish.value = u0.uPortalEdgePolish.value;
      wu.uPortalOpacity.value = (u0.uPortalOpacity?.value ?? 1.0) * wallFade;
    }
  }

  dispose() {
    if (this.ldiMesh) {
      if (this.ldiMesh.parent) this.ldiMesh.parent.remove(this.ldiMesh);
      this.ldiMesh.dispose();
    }
    if (this.texture) this.texture.dispose();
    if (this.capsuleTex) this.capsuleTex.dispose();
    if (this.drawerTex) this.drawerTex.dispose();
    if (this.recenterTex) this.recenterTex.dispose();
    if (this.videoSubjectShadowGeom) this.videoSubjectShadowGeom.dispose();
    if (this.videoSubjectShadowMat) this.videoSubjectShadowMat.dispose();
    if (this.rtStereo) this.rtStereo.dispose();
    if (this._hdrMonoRt) this._hdrMonoRt.dispose();
    if (this.hdrMonoPackMat) this.hdrMonoPackMat.dispose();
    if (this.nativeHdrCutoutMat) this.nativeHdrCutoutMat.dispose();
    if (this.bulletHdrCutoutMat) this.bulletHdrCutoutMat.dispose();
    if (this.hdrEdrPresenter) this.hdrEdrPresenter.dispose();
    this.rtScene.dispose();
    this.rtSceneRight.dispose();
    this.rtCov.dispose();
    this.rtGlow.dispose();
    if (this.rtGlowBlur) this.rtGlowBlur.dispose();
    this.glowMat.dispose();
    if (this.glowBlurMat) this.glowBlurMat.dispose();
    this.distortMat.dispose();
    this.quadGeom.dispose();
    this.portalGeom.dispose();
    this.portalMat.dispose();
    this.portalRimMat.dispose();
    if (this.cinemaVeilMat) this.cinemaVeilMat.dispose();
    this.stencilMaskMat.dispose();
    this.depthClearMat.dispose();
    this.innerRevealMat.dispose();
    if (this.frustumWallMesh?.geometry) this.frustumWallMesh.geometry.dispose();
    if (this.frustumWallMat) this.frustumWallMat.dispose();
    this.innerLineMat.dispose();
    this.backPanelMat.dispose();
    this.chromeBarGeom.dispose();
    this.chromeBarMat.dispose();
    this.capsuleGeom.dispose();
    this.capsuleMat.dispose();
    if (this.drawerGeom) this.drawerGeom.dispose();
    if (this.drawerMat) this.drawerMat.dispose();
    if (this.recenterGeom) this.recenterGeom.dispose();
    if (this.recenterMat) this.recenterMat.dispose();
    this.reticleGeom.dispose();
    this.reticleMat.dispose();
    if (this._boxHousingMesh?.geometry) this._boxHousingMesh.geometry.dispose();
    if (this._boxLineMesh?.geometry) this._boxLineMesh.geometry.dispose();
    if (this.stencilApertureMesh?.geometry) this.stencilApertureMesh.geometry.dispose();
    if (this.backPanelMesh?.geometry) this.backPanelMesh.geometry.dispose();
    if (this.backPanelThinMesh?.geometry) this.backPanelThinMesh.geometry.dispose();
    if (this.innerRevealMesh?.geometry) this.innerRevealMesh.geometry.dispose();
    if (this.innerLineMesh?.geometry) this.innerLineMesh.geometry.dispose();
    for (const d of this._boxFrameDisposables) {
      if (d && typeof d.dispose === 'function') d.dispose();
    }
    if (this.bulletTime) {
      this.bulletTime.dispose();
    }
    if (this.avatarManager) {
      this.avatarManager.dispose();
    }
    this.spatialEnv.dispose();
    this.renderer.dispose();
  }
}
