/**
 * Apple Vision Bullet-Time High-Quality 3DGS Spatial Renderer (`public/spatial/micro6dof/bulletTime3dgs.js`).
 *
 * Dynamically imports `@sparkjsdev/spark` (`SparkRenderer`, `SplatMesh`) on demand so standard 60fps
 * spatial video sessions incur zero WASM/3DGS startup overhead.
 *
 * Supports two Apple Vision spatial presentation modes in BOTH Mono and SBS VR Box Stereo:
 *   1. `full`  ("背景融入" — default): Renders the full high-density frozen 3DGS scene (subject + room)
 *      with a smooth 3D world-space VisionOS squircle portal feathering seamlessly into the 3D room.
 *   2. `scene` ("主体置入"): Places the segmented foreground 3DGS subject directly inside
 *      the active 3D spatial environment (Alpine Terrace, Lakeview Lounge, Vision Cinema, etc.) with
 *      hardware depth-testing against the 3D room, grounded floor contact shadow & spatial aura,
 *      wide-angle 6DoF inspection, and optional slow Matrix-style Bullet-Time orbit.
 */
import * as THREE from 'three';
import { isMobilePerfTier, clampBufferDimensions } from './deviceTier.js';
import { isReal6DofRoomId, normalizeSpatialEnvId, getDynamicRoomEntry } from './visionSpatialEnv.js';

export function isFlagshipNative3dgsTier(tier) {
  if (!tier || typeof tier !== 'object') return false;
  const id = String(tier.id || '').trim().toLowerCase();
  if (id === 'ios_standard' || id === 'mobile_perf' || id === 'android_legacy' || id === 'qiyu_perf') {
    return false;
  }
  return (
    id === 'ios_flagship'
    || id === 'android_flagship'
    || id === 'desktop_hd'
    || Boolean(tier.isAndroidFlagship)
  );
}

const FLOOR_SHADOW_VS = `
precision highp float;
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FLOOR_SHADOW_FS = `
precision highp float;
in vec2 vUv;
uniform float uAlpha;
uniform float uDaylightMode;
uniform vec2 uShadowCastVec;
uniform float uShadowScale;
out vec4 outColor;
void main() {
  // PlaneGeometry rotated -PI/2 around X: p.x = +worldX, p.y = +worldZ
  vec2 p = vec2((vUv.x - 0.5) * 2.0, (0.5 - vUv.y) * 2.0);
  if (dot(p, p) > 1.0) discard;
  // Dual-foot contact ambient occlusion + directional room-light cast penumbra (no undirected black sticker disc!)
  vec2 fL = (p - vec2(-0.14, 0.0)) / vec2(0.18, 0.14);
  vec2 fR = (p - vec2( 0.14, 0.0)) / vec2(0.18, 0.14);
  vec2 fC = p / vec2(0.34, 0.22);
  float contactAo = clamp(
    0.76 * max(exp(-dot(fL, fL) * 2.15), exp(-dot(fR, fR) * 2.15)) + 0.34 * exp(-dot(fC, fC) * 2.2),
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
  float castPenumbra = exp(-latTerm * latTerm * 1.85) * longMask * mix(0.36, 0.72, clamp(castLen * 1.8, 0.0, 1.0));
  float r2 = dot(p, p);
  float borderFade = 1.0 - smoothstep(0.68, 1.0, r2);
  float shadow = clamp(max(contactAo * 0.92, castPenumbra), 0.0, 1.0)
    * borderFade
    * mix(0.28, 0.38, uDaylightMode)
    * clamp(uShadowScale, 0.12, 1.0);
  float r = sqrt(r2);
  float ring = exp(-pow((r - 0.62) / 0.055, 2.0)) * (1.0 - uDaylightMode) * 0.08 * clamp(uShadowScale, 0.25, 1.0);
  vec3 ringCol = vec3(0.42, 0.74, 0.98);
  float a = clamp((shadow + ring) * uAlpha, 0.0, 0.65);
  if (a <= 0.002) discard;
  vec3 premul = ringCol * ring * uAlpha;
  outColor = vec4(premul, a);
}
`;

// Refined Apple Vision subtle dark-glass grounding mist (only used in dark cinema/void scenes, never floating bright white over daylight grass!)
const PEDESTAL_FS = `
precision highp float;
in vec2 vUv;
uniform float uAlpha;
uniform float uDaylightMode;
out vec4 outColor;
void main() {
  vec2 p = (vUv - 0.5) * 2.0;
  float r = length(p);
  if (r > 1.0) discard;
  float disc = exp(-r * r * 2.8) * mix(0.22, 0.0, uDaylightMode);
  float rim = exp(-pow((r - 0.78) / 0.055, 2.0)) * mix(0.14, 0.0, uDaylightMode);
  vec3 baseCol = vec3(0.06, 0.10, 0.16);
  vec3 rimCol = vec3(0.45, 0.76, 0.98);
  float a = clamp((disc + rim) * uAlpha, 0.0, 0.45);
  if (a <= 0.002) discard;
  vec3 premul = (baseCol * disc + rimCol * rim) * uAlpha;
  outColor = vec4(premul, a);
}
`;

// Apple Vision Cinema Immersion Dimming Veil for Full-Scene 3DGS mode (hides raw frustum edges cleanly)
const IMMERSION_VEIL_VS = `
precision highp float;
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const IMMERSION_VEIL_FS = `
precision highp float;
in vec2 vUv;
uniform float uAlpha;
out vec4 outColor;
void main() {
  vec2 p = (vUv - 0.5) * 2.0;
  float r = length(p * vec2(1.0, 0.82));
  float vig = smoothstep(0.30, 1.30, r);
  vec3 col = mix(vec3(0.018, 0.022, 0.034), vec3(0.006, 0.008, 0.014), vig);
  float a = clamp(uAlpha * mix(0.88, 0.97, vig), 0.0, 0.97);
  outColor = vec4(col * a, a);
}
`;

// Ultra-lightweight depth-only prepass shaders for `scene` mode hardware occlusion (zero color/texture/PBR work!)
const DEPTH_ONLY_VS = `
precision highp float;
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const DEPTH_ONLY_FS = `
precision highp float;
out vec4 outColor;
void main() {
  outColor = vec4(0.0);
}
`;

// Vertex shader computes exact anchor-local unprojected near/far ray endpoints at the 4 quad vertices
// (saves 4 mat4*vec4 multiplies + normalize() per pixel on Adreno 540 while staying bit-for-bit identical!).
const BULLET_EDGE_AA_VS = `
precision highp float;
uniform mat4 uClipToAnchor;
uniform vec4 uUvRect; // [uOff, vOff, uScale, vScale]: (0,0,1,1) mono; (0,0,0.5,1) SBS L; (0.5,0,0.5,1) SBS R
out vec2 vUv;
out vec4 vNearL;
out vec4 vFarL;
void main() {
  vUv = uUvRect.xy + uv * uUvRect.zw;
  vNearL = uClipToAnchor * vec4(position.xy, -1.0, 1.0);
  vFarL  = uClipToAnchor * vec4(position.xy,  1.0, 1.0);
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// Real-Time Subpixel Contour-Tangent Edge-AA + 1px Interior Micro-Crack Healer + True 3D World-Space Spatial Portal Edge.
// - In `full` ("背景融入") mode: intersects interpolated 3D camera ray onto the 3DGS world-anchored portal plane, clipping 100% of
//   pitted/bumpy/honeycomb raw frustum splat edges cleanly into a smooth VisionOS squircle portal with atmospheric rim!
// - In `scene` ("主体置入") mode: 1px micro-crack healer + detached dust suppressor + contour-tangent AA (0% interior blur!).
const BULLET_EDGE_AA_FS = `
precision highp float;
in vec2 vUv;
in vec4 vNearL;
in vec4 vFarL;
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform vec4 uUvClamp; // [uMin, vMin, uMax, vMax] prevents L/R eye seam bleed in batched SBS RT!
uniform float uFullPortalFeather;
uniform float uMobilePerf;
uniform float uDaylightMode;
uniform vec2 uPortalCenterLocal;
uniform vec2 uPortalHalfLocal;
uniform float uPortalFeatherFrac;
uniform float uMacroSharpen;
uniform float uHoleFill;
uniform float uHdrMode;
uniform float uHdrEdrPeak;
uniform vec4 uHdrTuning;
uniform vec2 uHdrSceneLuma;
uniform vec3 uSubjectRimDir;
uniform vec3 uSubjectRimColor;
uniform float uFadeAlpha;
out vec4 outColor;

vec4 tapRt(vec2 uv) {
  return texture(uTex, clamp(uv, uUvClamp.xy, uUvClamp.zw));
}

vec3 linearToSrgb(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  if (uMobilePerf > 0.5) {
    // Hardware-friendly 3-sqrt sRGB approximation (max error < 0.002 vs exact IEC 61966-2-1, zero pow()!)
    vec3 s1 = sqrt(c);
    vec3 s2 = sqrt(s1);
    vec3 s3 = sqrt(s2);
    return clamp(0.585122381 * s1 + 0.783140355 * s2 - 0.368262736 * s3, 0.0, 1.0);
  }
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return clamp(mix(lo, hi, step(vec3(0.0031308), c)), 0.0, 1.0);
}

vec3 linearToSrgbExt(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(1e-6)), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

// Filmic Apple XDR EDR grading for WebGPU rgba16float extended scRGB path (iOS 26 / Desktop HDR):
// Identical luminance curve & live user tuning to SpatialHdrMetalRenderer.swift (gradeLinearRec709ToDisplayP3Edr)!
// When uHdrMode <= 0.5 or uHdrEdrPeak <= 1.02, returns exact bit-identical SDR sRGB [0, 1].
vec3 encodeBulletDisplayRgb(vec3 lin7) {
  if (uHdrMode <= 0.5 || uHdrEdrPeak <= 1.02) {
    return linearToSrgb(lin7);
  }
  float peak = clamp(uHdrEdrPeak, 1.15, 3.60);
  float sceneHi = clamp(uHdrSceneLuma.x > 0.05 ? uHdrSceneLuma.x : 0.88, 0.20, 1.20);
  float sceneMid = clamp(uHdrSceneLuma.y > 0.01 ? uHdrSceneLuma.y : 0.22, 0.02, 0.60);
  float userBright = clamp(uHdrTuning.x, -0.35, 0.35);
  float userContrast = clamp(uHdrTuning.y, -0.35, 0.35);
  float userShadow = clamp(uHdrTuning.z, -0.25, 0.40);

  vec3 cLin = max(lin7, vec3(0.0));
  float yBase = max(dot(cLin, vec3(0.2126, 0.7152, 0.0722)), 1e-6);

  float dimLiftRaw = clamp(pow(0.55 / max(sceneHi, 0.26), 0.20), 1.0, 1.12);
  float midGuard = clamp(0.22 / max(sceneMid, 0.06), 1.0, 1.12);
  float dimLift = min(dimLiftRaw, midGuard);
  float effDim = 1.0 + (dimLift - 1.0) * smoothstep(0.0001, 0.0012, yBase);

  float expGain = pow(2.0, userBright * 1.35);
  float yLifted = yBase * effDim * expGain;
  float gammaC = clamp(1.0 + userContrast * 0.75, 0.72, 1.28);
  float yCont = abs(gammaC - 1.0) > 1e-3
    ? (0.22 * pow(max(yLifted / 0.22, 1e-5), gammaC))
    : yLifted;

  float blackToe = smoothstep(0.0001, 0.0012, yCont);
  float shadowFactor = userShadow >= 0.0
    ? (1.0 + userShadow * 0.55 * blackToe * (1.0 - smoothstep(0.0, 0.24, yCont)))
    : (1.0 + userShadow * 0.65 * (1.0 - smoothstep(0.0, 0.22, yCont)));

  float transGain = 1.02 + 0.16 * pow(clamp(yCont / (yCont + 0.45), 0.0, 1.0), 0.85);
  float softGloss = 1.0 + 0.14 * smoothstep(0.45, 1.00, yCont);

  float yGraded = yCont * shadowFactor * transGain * softGloss;
  float knee = min(peak * 0.48, 0.82);
  float head = max(peak - knee, 0.15);
  float yOut = yGraded <= knee
    ? yGraded
    : (knee + head * ((yGraded - knee) / ((yGraded - knee) + head)));

  float midVibWindow = smoothstep(0.06, 0.20, yBase) * (1.0 - smoothstep(knee * 0.90, peak * 0.90, yOut));
  float satBoost = 1.0 + 0.05 * midVibWindow;
  vec3 colAdj = max(vec3(0.0), vec3(yBase) + (cLin - vec3(yBase)) * satBoost);
  float hiDesat = smoothstep(knee, peak * 1.05, yOut) * 0.28;
  colAdj = mix(colAdj, vec3(yBase), hiDesat);
  vec3 linOut = colAdj * (yOut / yBase);
  return linearToSrgbExt(linOut);
}

// Fast perceptual gamma-2.0 CAS-lite (reuses already-fetched neighbors when provided -> 1 sqrt/tap instead of 3,
// zero brightness bias, zero linear-space highlight haloing, and skips 100% of taps whenever uMacroSharpen <= 0.01!).
vec3 applyBulletCas(vec3 lin0, vec4 cL, vec4 cR, vec4 cU, vec4 cD) {
  float minA = min(min(cL.a, cR.a), min(cU.a, cD.a));
  if (minA < 0.80) return lin0;
  vec3 g0 = sqrt(max(lin0, vec3(0.0)));
  vec3 gL = sqrt(clamp(cL.rgb / max(cL.a, 1e-4), 0.0, 1.0));
  vec3 gR = sqrt(clamp(cR.rgb / max(cR.a, 1e-4), 0.0, 1.0));
  vec3 gU = sqrt(clamp(cU.rgb / max(cU.a, 1e-4), 0.0, 1.0));
  vec3 gD = sqrt(clamp(cD.rgb / max(cD.a, 1e-4), 0.0, 1.0));
  vec3 mn = min(g0, min(min(gL, gR), min(gU, gD)));
  vec3 mx = max(g0, max(max(gL, gR), max(gU, gD)));
  vec3 amp = clamp(min(mn, 1.0 - mx) / max(mx, vec3(0.01)), 0.0, 1.0);
  vec3 w = -sqrt(amp) * (uMacroSharpen * 0.28);
  vec3 gSharp = clamp((g0 + (gL + gR + gU + gD) * w) / max(vec3(0.25), 1.0 + 4.0 * w), 0.0, 1.0);
  return gSharp * gSharp;
}

vec4 finishPremulSrgb(vec3 srgb, float a, float rimGlow, float topFactor) {
  float effA = a * clamp(uFadeAlpha, 0.0, 1.0);
  if (effA <= 0.003) return vec4(0.0);
  if (rimGlow > 0.002) {
    // Built-in Apple Vision Pro spatial dimensional mist rim: harmonizes indoor tones smoothly into daylight or dark rooms
    vec3 dayMist = vec3(0.86, 0.91, 0.96);
    vec3 darkMist = vec3(0.36, 0.48, 0.66);
    vec3 mistCol = mix(darkMist, dayMist, uDaylightMode);
    float mistAmt = rimGlow * mix(0.14, 0.22, uDaylightMode) * (0.68 + 0.32 * topFactor);
    srgb = mix(srgb, max(srgb, mistCol), mistAmt);
  }
  return vec4(srgb * effA, effA);
}

vec4 encodePremulSrgb(vec4 premulLin, float outerMask, float rimGlow, float topFactor) {
  float a = clamp(premulLin.a * outerMask, 0.0, 1.0);
  if (a <= 0.003) return vec4(0.0);
  vec3 linRgb = clamp(premulLin.rgb / max(premulLin.a, 1e-4), 0.0, 1.0);
  return finishPremulSrgb(encodeBulletDisplayRgb(linRgb), a, rimGlow, topFactor);
}

vec4 encodePremulSrgbCas(vec4 premulLin, float outerMask, float rimGlow, float topFactor) {
  float a = clamp(premulLin.a * outerMask, 0.0, 1.0);
  if (a <= 0.003) return vec4(0.0);
  vec3 lin0 = clamp(premulLin.rgb / max(premulLin.a, 1e-4), 0.0, 1.0);
  if (uMacroSharpen > 0.01 && premulLin.a >= 0.85) {
    vec4 cL = tapRt(vUv + vec2(-uTexel.x, 0.0));
    vec4 cR = tapRt(vUv + vec2( uTexel.x, 0.0));
    vec4 cU = tapRt(vUv + vec2(0.0,  uTexel.y));
    vec4 cD = tapRt(vUv + vec2(0.0, -uTexel.y));
    lin0 = applyBulletCas(lin0, cL, cR, cU, cD);
  }
  return finishPremulSrgb(encodeBulletDisplayRgb(lin0), a, rimGlow, topFactor);
}

// Full-scene hole fill: tight local micro-gap healer (2px + 5px rings ONLY; zero long-range 11px/28px silhouette cloning!)
// Runs strictly inside the VisionOS squircle portal on genuine uncovered gaps (c.a < 0.36).
vec4 fillFullHole(vec4 c) {
  vec4 acc = vec4(0.0);
  for (int k = 0; k < 6; k++) {
    float ang = float(k) * 1.0472;
    vec2 d = vec2(cos(ang), sin(ang)) * uTexel;
    acc += tapRt(vUv + d * 2.0) + 0.45 * tapRt(vUv + d.yx * vec2(-1.0, 1.0) * 5.0);
  }
  if (acc.a < 0.18) return c;
  vec3 fillLin = acc.rgb / acc.a;
  float support = clamp((acc.a - 0.18) / 2.2, 0.0, 1.0);
  return c + (1.0 - c.a) * vec4(fillLin, 1.0) * support;
}

void main() {
  vec4 c = texture(uTex, vUv);
  bool holeFill = uFullPortalFeather > 0.5 && uHoleFill > 0.5;
  if (c.a <= 0.002 && !holeFill) discard;

  // True 3D World-Space Spatial Portal Edge in full ("背景融入") mode:
  // Uses vertex-interpolated anchor-local ray endpoints (zero per-pixel mat4 multiplies or normalize()!)
  float outerMask = 1.0;
  float rimGlow = 0.0;
  float topFactor = 0.5;
  if (uFullPortalFeather > 0.5) {
    float nw = max(abs(vNearL.w), 1e-5) * (vNearL.w < 0.0 ? -1.0 : 1.0);
    float fw = max(abs(vFarL.w), 1e-5) * (vFarL.w < 0.0 ? -1.0 : 1.0);
    vec3 roL = vNearL.xyz / nw;
    vec3 rdL = (vFarL.xyz / fw) - roL;
    float denom = abs(rdL.z) > 1e-5 ? rdL.z : -1e-5;
    float tHit = -roL.z / denom;
    if (tHit <= 0.0) discard;
    vec2 hitLocal = roL.xy + rdL.xy * tHit - uPortalCenterLocal;
    vec2 halfB = max(uPortalHalfLocal, vec2(0.05));
    vec2 n = abs(hitLocal) / halfB;
    topFactor = clamp(hitLocal.y / halfB.y * 0.5 + 0.5, 0.0, 1.0);
    // Fast hardware-friendly n=8 VisionOS spatial superellipse (3 sqrts, zero pow()! Generous straight sides
    // preserve full sleeves/shoulders/hair while smoothly rounding corners and clipping 100% of pitted raw borders!)
    vec2 n2 = n * n;
    vec2 n4 = n2 * n2;
    vec2 n8 = n4 * n4;
    float sqR = sqrt(sqrt(sqrt(max(n8.x + n8.y, 1e-12))));
    if (sqR >= 1.0) discard;
    if (holeFill && c.a < 0.36) {
      c = fillFullHole(c);
      if (c.a <= 0.002) discard;
    }
    float fSpan = clamp(uPortalFeatherFrac, 0.06, 0.22);
    float fRaw = clamp((1.0 - sqR) / fSpan, 0.0, 1.0);
    // C3 quintic organic spatial feather (silky smooth dissolve with zero band crease)
    float fC3 = fRaw * fRaw * fRaw * (fRaw * (fRaw * 6.0 - 15.0) + 10.0);
    // Alpha-density guard strictly in outer shoulder suppresses any sparse pitted border splat gaps
    float densityGuard = mix(smoothstep(0.18, 0.72, c.a), 1.0, smoothstep(0.28, 0.78, fRaw));
    outerMask = fC3 * densityGuard;
    if (outerMask <= 0.003) discard;
    rimGlow = smoothstep(0.05, 0.44, fRaw) * (1.0 - smoothstep(0.44, 0.96, fRaw));

    // Fast path for full-scene portal (zero wasted 16-tap silhouette dust lookups on solid interior!)
    if (uMobilePerf > 0.5 || c.a >= 0.96) {
      outColor = encodePremulSrgbCas(c, outerMask, rimGlow, topFactor);
      return;
    }
  }

  // Exact zero-diff early-out on mobile_perf solid interior pixels:
  // when c.a >= 0.96, micro-crack heal (<0.45), fringe cleanup (<0.84), and tangent AA (1-smoothstep(0.75,0.96))
  // are all mathematically zero, skipping 4 neighbor texture taps whenever uMacroSharpen <= 0.01!
  if (uMobilePerf > 0.5 && c.a >= 0.96) {
    outColor = encodePremulSrgbCas(c, outerMask, rimGlow, topFactor);
    return;
  }

  vec4 nL = tapRt(vUv + vec2(-uTexel.x,  0.0));
  vec4 nR = tapRt(vUv + vec2( uTexel.x,  0.0));
  vec4 nD = tapRt(vUv + vec2( 0.0, -uTexel.y));
  vec4 nU = tapRt(vUv + vec2( 0.0,  uTexel.y));

  if (uMobilePerf > 0.5) {
    // Lean 5-tap pass for legacy mobile GPUs (OnePlus 5 Adreno 540): micro-crack heal + clean fringe AA
    if (c.a < 0.45) {
      float sCnt = step(0.72, nL.a) + step(0.72, nR.a) + step(0.72, nD.a) + step(0.72, nU.a);
      if (sCnt >= 3.0) {
        vec4 fillCol = (nL * step(0.72, nL.a) + nR * step(0.72, nR.a) + nD * step(0.72, nD.a) + nU * step(0.72, nU.a)) / sCnt;
        c = mix(c, fillCol, 0.78);
      }
    }
    if (uFullPortalFeather < 0.5 && c.a < 0.84) {
      float avg4 = 0.25 * (nL.a + nR.a + nD.a + nU.a);
      float keep = smoothstep(0.14, 0.42, avg4);
      float fringeCrisp = mix(smoothstep(0.10, 0.28, c.a), 1.0, smoothstep(0.28, 0.48, c.a));
      float aClean = clamp(c.a * mix(keep, 1.0, smoothstep(0.45, 0.80, c.a)) * fringeCrisp, 0.0, 1.0);
      if (aClean <= 0.004) discard;
      c *= (aClean / max(c.a, 1e-4));
    }
    vec4 iso4 = (c * 4.0 + nL + nR + nD + nU) / 8.0;
    vec2 grad4 = vec2(nR.a - nL.a, nU.a - nD.a);
    float gLen4 = length(grad4);
    float stW = smoothstep(0.45, 1.15, gLen4) * smoothstep(0.18, 0.55, c.a) * (1.0 - smoothstep(0.75, 0.96, c.a));
    vec4 res4 = mix(c, iso4, stW * 0.24);
    if (res4.a * outerMask <= 0.004) discard;
    vec4 enc4 = encodePremulSrgb(res4, outerMask, rimGlow, topFactor);
    if (uFullPortalFeather < 0.5 && uSubjectRimDir.z > 0.005 && gLen4 > 0.08) {
      float ndl4 = max(dot(-grad4 / gLen4, uSubjectRimDir.xy), 0.0);
      float rimB4 = ndl4 * smoothstep(0.14, 0.65, res4.a) * (1.0 - smoothstep(0.75, 0.97, res4.a));
      enc4.rgb += uSubjectRimColor * (rimB4 * uSubjectRimDir.z * 0.48 * enc4.a);
    }
    outColor = enc4;
    return;
  }

  vec4 nTL = tapRt(vUv + vec2(-uTexel.x,  uTexel.y));
  vec4 nTR = tapRt(vUv + vec2( uTexel.x,  uTexel.y));
  vec4 nBL = tapRt(vUv + vec2(-uTexel.x, -uTexel.y));
  vec4 nBR = tapRt(vUv + vec2( uTexel.x, -uTexel.y));

  float aMin = min(c.a, min(min(min(nL.a, nR.a), min(nD.a, nU.a)), min(min(nTL.a, nTR.a), min(nBL.a, nBR.a))));
  float aMax = max(c.a, max(max(max(nL.a, nR.a), max(nD.a, nU.a)), max(max(nTL.a, nTR.a), max(nBL.a, nBR.a))));

  // Fast exit: empty air or solid interior (reuses already-fetched nL/nR/nU/nD for zero-extra-fetch perceptual CAS!)
  if (aMax <= 0.002) discard;
  if (aMin >= 0.985) {
    float aOut = clamp(c.a * outerMask, 0.0, 1.0);
    vec3 lin0 = clamp(c.rgb / max(c.a, 1e-4), 0.0, 1.0);
    if (uMacroSharpen > 0.01) {
      lin0 = applyBulletCas(lin0, nL, nR, nU, nD);
    }
    outColor = finishPremulSrgb(encodeBulletDisplayRgb(lin0), aOut, rimGlow, topFactor);
    return;
  }

  // Interior 1px splat micro-crack healer: seals isolated subpixel holes surrounded by >=6 solid splat neighbors
  if (c.a < 0.45) {
    float sL = step(0.72, nL.a), sR = step(0.72, nR.a), sD = step(0.72, nD.a), sU = step(0.72, nU.a);
    float sTL = step(0.72, nTL.a), sTR = step(0.72, nTR.a), sBL = step(0.72, nBL.a), sBR = step(0.72, nBR.a);
    float solidCnt = sL + sR + sD + sU + sTL + sTR + sBL + sBR;
    if (solidCnt >= 6.0) {
      vec4 fillCol = (
        nL * sL * 2.0 + nR * sR * 2.0 + nD * sD * 2.0 + nU * sU * 2.0 +
        nTL * sTL + nTR * sTR + nBL * sBL + nBR * sBR
      ) / max(1.0, (sL + sR + sD + sU) * 2.0 + (sTL + sTR + sBL + sBR));
      c = mix(c, fillCol, smoothstep(5.5, 7.0, solidCnt));
    }
  }

  // Isolated matting-speck suppressor & crisp silhouette cleanup in scene mode
  if (uFullPortalFeather < 0.5 && c.a < 0.86) {
    float avgN1 = (nL.a + nR.a + nD.a + nU.a + nTL.a + nTR.a + nBL.a + nBR.a) * 0.125;
    vec2 t2 = uTexel * 2.0;
    vec2 t3 = uTexel * 3.0;
    float maxN2 = max(
      max(tapRt(vUv + vec2(-t2.x, 0.0)).a, tapRt(vUv + vec2(t2.x, 0.0)).a),
      max(tapRt(vUv + vec2(0.0, -t2.y)).a, tapRt(vUv + vec2(0.0, t2.y)).a)
    );
    float maxN3 = max(
      max(tapRt(vUv + vec2(-t3.x, 0.0)).a, tapRt(vUv + vec2(t3.x, 0.0)).a),
      max(tapRt(vUv + vec2(0.0, -t3.y)).a, tapRt(vUv + vec2(0.0, t3.y)).a)
    );
    float bodyConn = smoothstep(0.22, 0.62, max(maxN2, maxN3));
    float localMass = smoothstep(0.10, 0.34, avgN1);
    float keepSupp = max(localMass * bodyConn, smoothstep(0.58, 0.86, avgN1));
    float dustGate = mix(keepSupp, 1.0, smoothstep(0.50, 0.84, c.a) * smoothstep(0.40, 0.78, avgN1));
    float fringeCrisp = mix(smoothstep(0.08, 0.26, c.a), 1.0, smoothstep(0.26, 0.48, c.a));
    float aClean = clamp(c.a * dustGate * fringeCrisp, 0.0, 1.0);
    if (aClean <= 0.004) discard;
    c *= (aClean / max(c.a, 1e-4));
  }

  float gx = (nTR.a + 2.0 * nR.a + nBR.a) - (nTL.a + 2.0 * nL.a + nBL.a);
  float gy = (nTL.a + 2.0 * nU.a + nTR.a) - (nBL.a + 2.0 * nD.a + nBR.a);
  float gLen = length(vec2(gx, gy));

  vec4 iso = (
    c * 6.0 +
    (nL + nR + nD + nU) * 1.5 +
    (nTL + nTR + nBL + nBR) * 0.5
  ) / 14.0;
  float stairW = smoothstep(0.70, 1.65, gLen) * smoothstep(0.18, 0.55, c.a) * (1.0 - smoothstep(0.75, 0.96, c.a));
  vec4 res = mix(c, iso, stairW * 0.22);
  if (res.a * outerMask <= 0.004) discard;
  vec4 enc = encodePremulSrgb(res, outerMask, rimGlow, topFactor);
  if (uFullPortalFeather < 0.5 && uSubjectRimDir.z > 0.005 && gLen > 0.14) {
    float ndl = max(dot(-vec2(gx, gy) / gLen, uSubjectRimDir.xy), 0.0);
    float rimB = pow(ndl, 1.35) * smoothstep(0.14, 0.68, res.a) * (1.0 - smoothstep(0.76, 0.97, res.a));
    enc.rgb += uSubjectRimColor * (rimB * uSubjectRimDir.z * 0.52 * enc.a);
  }
  outColor = enc;
}
`;

export const ENV_FLOOR_Y = Object.freeze({
  cozy_pink_bedroom: -1.80,
  seaside_villa_suite: -1.80,
  alpine_terrace: -1.35,
  sky_lounge: -1.35,
  vision_cinema: -1.08,
  vision_mountain: -1.08,
  calib_room: -0.55,
  vision_void: -1.08,
});

export function resolveBulletEnvFloorY(envId) {
  const id = normalizeSpatialEnvId(envId);
  if (Object.prototype.hasOwnProperty.call(ENV_FLOOR_Y, id)) {
    return ENV_FLOOR_Y[id];
  }
  const dyn = getDynamicRoomEntry(id);
  if (dyn && Number.isFinite(dyn.floorY)) {
    return dyn.floorY;
  }
  return isReal6DofRoomId(id) ? -1.35 : -1.08;
}

export class BulletTime3dgsController {
  constructor(renderer, opts = {}) {
    this.renderer = renderer;
    this.deviceTier = opts.deviceTier || null;
    this._sparkMod = null;
    this._spark = null;
    this._sparkScene = new THREE.Scene();

    // World anchor group (placed at [posX, posY, -distM] in world meters; rotates cleanly for user inspection!)
    this.anchorGroup = new THREE.Group();
    this._sparkScene.add(this.anchorGroup);

    // Inner subject centering pivot (places OpenCV->OpenGL subject centroid at exact [0, 0, 0])
    this.splatPivot = new THREE.Group();
    this.anchorGroup.add(this.splatPivot);

    // Lightweight transform mirror for Native Metal 3DGS EDR (zero SparkJS allocation on iOS 16-18!)
    this._splatTransformProxy = new THREE.Object3D();
    this._splatTransformProxy.quaternion.set(1, 0, 0, 0);
    this.splatPivot.add(this._splatTransformProxy);
    this._nativeMetalMode = false;
    this._lastShadowRadiusM = 0.55;
    this._lastEnvId = 'alpine_terrace';

    // Subtle grounded spatial contact shadow + Apple Vision anchor halo on the 3D environment floor
    this.shadowScene = new THREE.Scene();
    this.shadowMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FLOOR_SHADOW_VS,
      fragmentShader: FLOOR_SHADOW_FS,
      uniforms: {
        uAlpha: { value: 0.0 },
        uDaylightMode: { value: 1.0 },
        uShadowCastVec: { value: new THREE.Vector2(0.0, 0.24) },
        uShadowScale: { value: 1.0 },
      },
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.shadowGeom = new THREE.PlaneGeometry(1.10, 1.10);
    this.shadowMesh = new THREE.Mesh(this.shadowGeom, this.shadowMat);
    this.shadowMesh.rotation.x = -Math.PI * 0.5;
    this.shadowMesh.visible = false;
    this.shadowScene.add(this.shadowMesh);

    // Apple Vision floating spatial portrait plinth right under the subject's natural lower crop line
    this.pedestalMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FLOOR_SHADOW_VS,
      fragmentShader: PEDESTAL_FS,
      uniforms: {
        uAlpha: { value: 0.0 },
        uDaylightMode: { value: 1.0 },
        uShadowCastVec: { value: new THREE.Vector2(0.0, 0.24) },
        uShadowScale: { value: 1.0 },
      },
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.pedestalGeom = new THREE.PlaneGeometry(0.76, 0.76);
    this.pedestalMesh = new THREE.Mesh(this.pedestalGeom, this.pedestalMat);
    this.pedestalMesh.rotation.x = -Math.PI * 0.5;
    this.pedestalMesh.visible = false;
    this.shadowScene.add(this.pedestalMesh);

    // Apple Vision cinema immersion dimming veil (used behind `full` 3DGS mode so single-view frustum blends seamlessly)
    this.veilScene = new THREE.Scene();
    this.veilCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.veilGeom = new THREE.PlaneGeometry(2, 2);
    this.veilMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: IMMERSION_VEIL_VS,
      fragmentShader: IMMERSION_VEIL_FS,
      uniforms: { uAlpha: { value: 0.0 } },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.veilMesh = new THREE.Mesh(this.veilGeom, this.veilMat);
    this.veilScene.add(this.veilMesh);

    // Lightweight depth-only overrideMaterial for `scene` mode hardware occlusion (zero PBR/sky fragment shading!)
    this._depthOnlyMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: DEPTH_ONLY_VS,
      fragmentShader: DEPTH_ONLY_FS,
      colorWrite: false,
      depthTest: true,
      depthWrite: true,
    });
    this._depthHiddenScratch = [];

    // Offscreen premultiplied-alpha RT + 1-pass contour-tangent Edge-AA composite scene for `scene` & `full` modes
    this._rtBullet = null;
    this._rtBulletW = 0;
    this._rtBulletH = 0;
    this._prevViewport = new THREE.Vector4();
    this._prevScissor = new THREE.Vector4();
    this._compVpScratch = new THREE.Vector4();
    this._compScissorPrev = new THREE.Vector4();
    this._compCornerScratch = new THREE.Vector4();
    this._compScissorRect = { x: 0, y: 0, w: 0, h: 0 };
    this._prewarm = null;
    this._prewarmSeq = 0;
    this._suppressNextDt = false;
    this.edgeAaScene = new THREE.Scene();
    this.edgeAaMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: BULLET_EDGE_AA_VS,
      fragmentShader: BULLET_EDGE_AA_FS,
      uniforms: {
        uTex: { value: null },
        uTexel: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
        uUvRect: { value: new THREE.Vector4(0, 0, 1, 1) },
        uUvClamp: { value: new THREE.Vector4(0, 0, 1, 1) },
        uFullPortalFeather: { value: 1.0 },
        uMobilePerf: { value: isMobilePerfTier(this.deviceTier) ? 1.0 : 0.0 },
        uDaylightMode: { value: 1.0 },
        uClipToAnchor: { value: new THREE.Matrix4() },
        uPortalCenterLocal: { value: new THREE.Vector2(0, 0) },
        uPortalHalfLocal: { value: new THREE.Vector2(0.5, 0.35) },
        uPortalFeatherFrac: { value: 0.095 },
        uMacroSharpen: { value: 0.0 },
        uHoleFill: { value: 1.0 },
        uFadeAlpha: { value: 1.0 },
        uHdrMode: { value: 0.0 },
        uHdrEdrPeak: { value: 1.0 },
        uHdrTuning: { value: new THREE.Vector4(0.0, 0.0, 0.0, 0.95) },
        uHdrSceneLuma: { value: new THREE.Vector2(0.88, 0.22) },
        uSubjectRimDir: { value: new THREE.Vector3(0.0, 1.0, 0.0) },
        uSubjectRimColor: { value: new THREE.Vector3(1.0, 0.98, 0.94) },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.edgeAaMesh = new THREE.Mesh(this.veilGeom, this.edgeAaMat);
    this.edgeAaScene.add(this.edgeAaMesh);

    const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
    this._isMobileDevice = /Android|iPhone|iPad|iPod/i.test(ua);
    this._maxCacheEntries = this.deviceTier?.bulletMaxCacheEntries ?? (this._isMobileDevice ? 1 : 3);
    this._maxSplatPointsBudget = Number(this.deviceTier?.resourceBudget?.maxSplatPoints) || 1200000;
    this._usingMobileAsset = false;
    this._usingNativeHdAsset = false;
    this._portalCenterLocal = new THREE.Vector2(0, 0);
    this._portalHalfLocal = new THREE.Vector2(0.5, 0.35);
    this._fullPortalSpec = null;
    this._camLocalScratch = new THREE.Vector3();
    this._lastDaylightMode = 1.0;
    this._closeupRtActive = false;
    this._viewProjScratch = new THREE.Matrix4();
    this._invViewProjScratch = new THREE.Matrix4();
    this._worldToAnchorScratch = new THREE.Matrix4();
    this._clipToAnchorScratch = new THREE.Matrix4();
    this._cache = new Map(); // url -> { splatMesh, url, loadedAt } (LRU order: oldest first)
    this._activeMesh = null;
    this._activeUrl = '';
    this._loadSeq = 0;
    this._meshRevision = 0;
    this._appliedMeshRevision = -1;

    this.active = false;
    this.loading = false;
    this.ready = false;
    this.error = null;
    this.placementMode = 'full'; // 'full' (背景融入 — default) | 'scene' (主体置入)
    this.qualityPreference = 'auto'; // 'auto' | 'hd' | 'mobile'
    this.moment = null;
    this.orbitActive = false;
    this.orbitPhaseRad = 0;
    this.fade = 0.0; // 0 -> 1 smooth cross-fade

    // Interactive user placement offsets in 3D scene
    this.userScale = 1.0;
    this.userDistOffsetM = 0.0;
    this.userYawDeg = 0.0;
    this.userYOffsetM = 0.0;
    this._isDragging = false;
    this._dragPlaceActive = false;
    this._followYawDeg = 0.0;
    this._followPitchDeg = 0.0;
    this._neutralCamScratch = new THREE.Vector3();

    // Persistent arbitrary spatial placement pose (Item 7 + Addenda 1 & 2: shared across Video & 3DGS full/scene)
    this.placementPose = {
      preset: 'upright',
      pitchDeg: 0,
      yawDeg: 0,
      rollDeg: 0,
      offsetX: 0,
      offsetY: 0,
      offsetZ: 0,
    };
    this._placeEuler = new THREE.Euler(0, 0, 0, 'YXZ');
    this._placeQuat = new THREE.Quaternion();
    this._placeQuatInv = new THREE.Quaternion();
    this._localInteractEuler = new THREE.Euler(0, 0, 0, 'YXZ');
    this._localInteractQuat = new THREE.Quaternion();
    this._relCamScratch = new THREE.Vector3();
    this._anchorNormalScratch = new THREE.Vector3(0, 0, 1);
    this._anchorUpScratch = new THREE.Vector3(0, 1, 0);
    this._anchorRightScratch = new THREE.Vector3(1, 0, 0);

    this._lastSortedPos = new THREE.Vector3(NaN, NaN, NaN);
    this._lastSortedQuat = new THREE.Quaternion(0, 0, 0, 1);
    this._lastSortedAnchorQuat = new THREE.Quaternion(0, 0, 0, 1);
    this._lastSortedYaw = NaN;
    this._tmpQuat = new THREE.Quaternion();
  }

  setPlacementPose(pose = {}) {
    if (!pose || typeof pose !== 'object') return this.getPlacementPose();
    const clampVal = (v, lo, hi, fb) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb;
    };
    const next = {
      preset: typeof pose.preset === 'string' && pose.preset.trim() ? pose.preset.trim() : this.placementPose.preset,
      pitchDeg: clampVal(pose.pitchDeg, -95, 95, this.placementPose.pitchDeg),
      yawDeg: clampVal(pose.yawDeg, -180, 180, this.placementPose.yawDeg),
      rollDeg: clampVal(pose.rollDeg, -180, 180, this.placementPose.rollDeg),
      offsetX: clampVal(pose.offsetX, -12.0, 12.0, this.placementPose.offsetX),
      offsetY: clampVal(pose.offsetY, -4.0, 4.0, this.placementPose.offsetY),
      offsetZ: clampVal(pose.offsetZ, -12.0, 12.0, this.placementPose.offsetZ),
    };
    this.placementPose = next;
    const deg2rad = Math.PI / 180.0;
    this._placeEuler.set(next.pitchDeg * deg2rad, next.yawDeg * deg2rad, next.rollDeg * deg2rad, 'YXZ');
    this._placeQuat.setFromEuler(this._placeEuler);
    this._placeQuatInv.copy(this._placeQuat).invert();
    this._lastSortedPos.set(NaN, NaN, NaN);
    return this.getPlacementPose();
  }

  getPlacementPose() {
    return { ...this.placementPose };
  }

  getActiveAnchorWorldTransform() {
    const q = this._placeQuat;
    const p = this.anchorGroup.position;
    this._anchorNormalScratch.set(0, 0, 1).applyQuaternion(q).normalize();
    this._anchorUpScratch.set(0, 1, 0).applyQuaternion(q).normalize();
    this._anchorRightScratch.set(1, 0, 0).applyQuaternion(q).normalize();
    return {
      center: [+p.x.toFixed(4), +p.y.toFixed(4), +p.z.toFixed(4)],
      normal: [
        +this._anchorNormalScratch.x.toFixed(4),
        +this._anchorNormalScratch.y.toFixed(4),
        +this._anchorNormalScratch.z.toFixed(4),
      ],
      up: [
        +this._anchorUpScratch.x.toFixed(4),
        +this._anchorUpScratch.y.toFixed(4),
        +this._anchorUpScratch.z.toFixed(4),
      ],
      right: [
        +this._anchorRightScratch.x.toFixed(4),
        +this._anchorRightScratch.y.toFixed(4),
        +this._anchorRightScratch.z.toFixed(4),
      ],
      quat: [+q.x.toFixed(5), +q.y.toFixed(5), +q.z.toFixed(5), +q.w.toFixed(5)],
      placementPose: this.getPlacementPose(),
      isBulletAnchor: true,
    };
  }

  _applyAnchorQuaternion(effPitchDeg, effYawDeg) {
    const deg2rad = Math.PI / 180.0;
    this._localInteractEuler.set(effPitchDeg * deg2rad, effYawDeg * deg2rad, 0, 'YXZ');
    this._localInteractQuat.setFromEuler(this._localInteractEuler);
    this.anchorGroup.quaternion.copy(this._placeQuat).multiply(this._localInteractQuat);
  }

  _computeRotatedFloorClearanceM(hx, hy, hz) {
    // Exact rotated bounding-box world-Y half-extent (`|R[1][0]|*hx + |R[1][1]|*hy + |R[1][2]|*hz`)
    // so tilted, rolled, or floor-placed 3DGS assets (both `full` and `scene`) never sink below `floorY`!
    const pq = this._placeQuat;
    const r10 = Math.abs(2.0 * (pq.x * pq.y + pq.w * pq.z));
    const r11 = Math.abs(1.0 - 2.0 * (pq.x * pq.x + pq.z * pq.z));
    const r12 = Math.abs(2.0 * (pq.y * pq.z - pq.w * pq.x));
    return r10 * hx + r11 * hy + r12 * hz + 0.03;
  }

  async _ensureSpark() {
    if (this._spark && this._sparkMod) return;
    if (!this._sparkMod) {
      this._sparkMod = await import('@sparkjsdev/spark');
    }
    const { SparkRenderer } = this._sparkMod;
    if (!this._spark) {
      const tier = this.deviceTier;
      const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
      const isMobile = /Android|iPhone|iPad|iPod/i.test(ua);
      const isMobilePerf = isMobilePerfTier(tier);
      const useExtSplats = tier?.bulletUseExtSplats ?? !isMobilePerf;
      this._spark = new SparkRenderer({
        renderer: this.renderer,
        premultipliedAlpha: true,
        autoUpdate: false,
        preUpdate: false,
        accumExtSplats: useExtSplats,
        sortRadial: true,
        enableLod: false,
        enableDriveLod: false,
        blurAmount: 0.24,
        preBlurAmount: 0.0,
        maxStdDev: tier?.bulletMaxStdDev ?? (isMobile ? Math.sqrt(5.6) : Math.sqrt(6.0)),
        minPixelRadius: tier?.bulletMinPixelRadius ?? 0.0,
        maxPixelRadius: tier?.bulletMaxPixelRadius ?? 512,
        minAlpha: tier?.bulletMinAlpha ?? (8.0 / 255.0),
        clipXY: isMobilePerf ? 1.25 : 1.4,
        minSortIntervalMs: tier?.bulletMinSortMs ?? (isMobile ? 48 : 28),
        depthTest: true,
      });
      this._spark.readPause = 0;
      this._sparkScene.add(this._spark);
    }
  }

  _clearActiveMesh() {
    if (this._activeMesh && this._activeMesh.parent) {
      this._activeMesh.parent.remove(this._activeMesh);
    }
    this._activeMesh = null;
    this._activeUrl = '';
    this.ready = false;
  }

  _evictCacheToLimit(limit = this._maxCacheEntries, keepUrl = '') {
    const cap = Math.max(0, Number.isFinite(limit) ? limit : this._maxCacheEntries);
    if (this._cache.size <= cap) return;
    for (const [url, entry] of Array.from(this._cache.entries())) {
      if (this._cache.size <= cap) break;
      if (url === keepUrl || entry.splatMesh === this._activeMesh) continue;
      this._cache.delete(url);
      if (entry.splatMesh && entry.splatMesh.parent) {
        entry.splatMesh.parent.remove(entry.splatMesh);
      }
      try { entry.splatMesh.dispose(); } catch (_) {}
    }
  }

  setDirectionalLightAndShadow({
    shadowCastVec = null,
    shadowScale = 1.0,
    rimLightDir2D = null,
    rimStrength = 0.0,
    rimLightColor = null,
  } = {}) {
    if (this.shadowMat?.uniforms) {
      if (Array.isArray(shadowCastVec) && shadowCastVec.length >= 2 && this.shadowMat.uniforms.uShadowCastVec?.value) {
        this.shadowMat.uniforms.uShadowCastVec.value.set(
          Number(shadowCastVec[0]) || 0.0,
          Number(shadowCastVec[1]) || 0.0
        );
      }
      if (this.shadowMat.uniforms.uShadowScale) {
        this.shadowMat.uniforms.uShadowScale.value = Number.isFinite(Number(shadowScale))
          ? Math.max(0.12, Math.min(1.0, Number(shadowScale)))
          : 1.0;
      }
    }
    if (this.edgeAaMat?.uniforms) {
      const rx = Array.isArray(rimLightDir2D) && Number.isFinite(Number(rimLightDir2D[0])) ? Number(rimLightDir2D[0]) : 0.0;
      const ry = Array.isArray(rimLightDir2D) && Number.isFinite(Number(rimLightDir2D[1])) ? Number(rimLightDir2D[1]) : 1.0;
      const rl = Math.hypot(rx, ry);
      const nx = rl > 1e-4 ? rx / rl : 0.0;
      const ny = rl > 1e-4 ? ry / rl : 1.0;
      const st = Number.isFinite(Number(rimStrength)) ? Math.max(0.0, Math.min(1.0, Number(rimStrength))) : 0.0;
      this.edgeAaMat.uniforms.uSubjectRimDir?.value?.set?.(nx, ny, st);
      if (Array.isArray(rimLightColor) && rimLightColor.length >= 3) {
        this.edgeAaMat.uniforms.uSubjectRimColor?.value?.set?.(
          Number(rimLightColor[0]) || 1.0,
          Number(rimLightColor[1]) || 0.98,
          Number(rimLightColor[2]) || 0.94
        );
      }
    }
  }

  setDragPlaceActive(active) {
    const next = Boolean(active);
    if (this._dragPlaceActive === next) return next;
    this._dragPlaceActive = next;
    if (next && (Math.abs(this._followYawDeg) > 1e-3 || Math.abs(this._followPitchDeg) > 1e-3)) {
      this._followYawDeg = 0.0;
      this._followPitchDeg = 0.0;
      const orbitDeg = this.orbitActive
        ? Math.sin(this.orbitPhaseRad) * (this.placementMode === 'full' ? 8.0 : 16.0)
        : 0.0;
      this._applyAnchorQuaternion(0.0, this.userYawDeg + orbitDeg);
      this.anchorGroup.updateMatrixWorld(true);
    }
    return next;
  }

  setQualityPreference(pref) {
    const norm = String(pref || 'auto').trim().toLowerCase();
    this.qualityPreference = (norm === 'hd' || norm === 'mobile') ? norm : 'auto';
    return this.qualityPreference;
  }

  setHdrRenderState(hdrMode = 0, edrPeak = 1.0, hdrTuning = null, sceneLuma = null) {
    const eu = this.edgeAaMat?.uniforms;
    if (!eu) return;
    eu.uHdrMode.value = hdrMode > 0 ? 1.0 : 0.0;
    eu.uHdrEdrPeak.value = (hdrMode > 0 && Number.isFinite(edrPeak) && edrPeak > 1.02) ? edrPeak : 1.0;
    if (hdrTuning && typeof hdrTuning === 'object') {
      eu.uHdrTuning.value.set(
        Number.isFinite(Number(hdrTuning.brightness)) ? Number(hdrTuning.brightness) : 0.0,
        Number.isFinite(Number(hdrTuning.contrast)) ? Number(hdrTuning.contrast) : 0.0,
        Number.isFinite(Number(hdrTuning.shadowLift)) ? Number(hdrTuning.shadowLift) : 0.0,
        Number.isFinite(Number(hdrTuning.peakStrength)) ? Number(hdrTuning.peakStrength) : 0.95
      );
    }
    if (sceneLuma && Number.isFinite(sceneLuma.hi) && Number.isFinite(sceneLuma.mid)) {
      eu.uHdrSceneLuma.value.set(sceneLuma.hi, sceneLuma.mid);
    }
  }

  pickMomentAsset(
    moment,
    placementMode = 'full',
    { urlResolver = null, qualityPreference = null, preferNativeHd = false, nativeDeviceTier = null } = {}
  ) {
    if (qualityPreference) {
      this.setQualityPreference(qualityPreference);
    }
    const picked = this._pickMomentAsset(moment, placementMode, {
      preferNativeHd: Boolean(preferNativeHd),
      nativeDeviceTier,
    });
    const resolvedUrl = (picked.rawUrl && typeof urlResolver === 'function')
      ? urlResolver(picked.rawUrl)
      : (picked.rawUrl || '');
    return { ...picked, resolvedUrl };
  }

  /**
   * Activates a Bullet-Time 3DGS moment in lightweight Native iOS Metal EDR mode (iOS 16/17/18):
   * preserves 100% identical layout, gaze-assist anti-hole envelope, drag/orbit/scale/placement pose
   * and portal bounds math WITHOUT importing SparkJS WASM or allocating WebGL2 splat textures!
   */
  activateNativeMetalMoment(
    moment,
    { placementMode = 'full', usingMobile = false, usingNativeHd = false, url = '', winMetrics = null, envId = 'alpine_terrace' } = {}
  ) {
    if (!moment || typeof moment !== 'object') {
      throw new Error('Bullet-time moment metadata is required');
    }
    this._loadSeq += 1;
    this._prewarmSeq += 1;
    this._prewarm = null;
    this._clearActiveMesh();
    if (this._isMobileDevice) {
      this._evictCacheToLimit(0);
      this._disposeBulletRt();
    }
    this._nativeMetalMode = true;
    this.error = null;
    this.loading = false;
    this.moment = moment;
    this.placementMode = placementMode === 'scene' ? 'scene' : 'full';
    this._usingMobileAsset = Boolean(usingMobile);
    this._usingNativeHdAsset = Boolean(usingNativeHd);
    this._activeUrl = url || '';
    this.applyPlacementLayout(winMetrics, envId);
    this.ready = true;
    this.active = true;
    this.fade = 1.0;
    return this.getState();
  }

  async loadMoment(moment, { placementMode = 'full', urlResolver = null, winMetrics = null, envId = 'alpine_terrace', qualityPreference = null } = {}) {
    if (!moment || typeof moment !== 'object') {
      throw new Error('Bullet-time moment metadata is required');
    }
    const seq = ++this._loadSeq;
    this._nativeMetalMode = false;
    this.error = null;
    this.loading = true;
    this.moment = moment;
    if (qualityPreference) {
      this.setQualityPreference(qualityPreference);
    }

    const { effMode, rawUrl, usingMobile, usingNativeHd } = this._pickMomentAsset(moment, placementMode);
    this.placementMode = effMode;
    this._usingMobileAsset = usingMobile;
    this._usingNativeHdAsset = Boolean(usingNativeHd);

    if (!rawUrl) {
      this.loading = false;
      this.error = new Error('No 3DGS asset URL available for this bullet-time moment');
      throw this.error;
    }

    const resolvedUrl = typeof urlResolver === 'function' ? urlResolver(rawUrl) : rawUrl;
    try {
      await this._ensureSpark();
      if (seq !== this._loadSeq) return null;

      let cached = this._cache.get(resolvedUrl);
      if (!cached && this._prewarm && this._prewarm.url === resolvedUrl) {
        // An idle-time prewarm of this exact asset is in flight: reuse it instead of decoding twice.
        try { await this._prewarm.promise; } catch (_) {}
        if (seq !== this._loadSeq) return null;
        cached = this._cache.get(resolvedUrl);
      }
      if (cached) {
        // Refresh LRU recency
        this._cache.delete(resolvedUrl);
        this._cache.set(resolvedUrl, cached);
      } else {
        // Free any already-inactive cached SplatMeshes before allocating new GPU buffers
        this._evictCacheToLimit(Math.max(0, this._maxCacheEntries - 1), this._activeUrl);
        const splatMesh = this._createSplatMesh(resolvedUrl);
        try {
          let initTimer = null;
          await Promise.race([
            splatMesh.initialized,
            new Promise((_, reject) => {
              initTimer = setTimeout(() => reject(new Error('Timed out initializing SparkJS SplatMesh (25000ms)')), 25000);
            }),
          ]).finally(() => {
            if (initTimer) clearTimeout(initTimer);
          });
        } catch (initErr) {
          try { splatMesh.dispose(); } catch (_) {}
          throw initErr;
        }
        if (seq !== this._loadSeq) {
          try { splatMesh.dispose(); } catch (_) {}
          return null;
        }
        cached = { splatMesh, url: resolvedUrl, loadedAt: performance.now() };
        this._cache.set(resolvedUrl, cached);
      }

      if (seq !== this._loadSeq) return null;

      this._clearActiveMesh();
      this._activeMesh = cached.splatMesh;
      this._activeMesh.opacity = 1.0;
      this._activeUrl = resolvedUrl;
      this._meshRevision += 1;
      this.splatPivot.add(this._activeMesh);
      this._evictCacheToLimit(this._maxCacheEntries, resolvedUrl);

      this.applyPlacementLayout(winMetrics, envId);
      this.ready = true;
      this.loading = false;
      this.active = true;
      this._lastSortedPos.set(NaN, NaN, NaN);
      return this.getState();
    } catch (err) {
      if (seq === this._loadSeq) {
        this.loading = false;
        this.error = err instanceof Error ? err : new Error(String(err));
      }
      throw err;
    }
  }

  setDeviceTier(tier) {
    if (!tier || typeof tier !== 'object') return;
    this.deviceTier = tier;
    this._maxCacheEntries = Math.max(1, Number(tier?.bulletMaxCacheEntries ?? this._maxCacheEntries ?? 1));
    if (Number.isFinite(Number(tier?.resourceBudget?.maxSplatPoints))) {
      this._maxSplatPointsBudget = Number(tier.resourceBudget.maxSplatPoints);
    }
    if (this._spark) {
      this._spark.maxStdDev = tier?.bulletMaxStdDev ?? this._spark.maxStdDev;
      this._spark.minPixelRadius = tier?.bulletMinPixelRadius ?? this._spark.minPixelRadius;
      this._spark.maxPixelRadius = tier?.bulletMaxPixelRadius ?? this._spark.maxPixelRadius;
      this._spark.minAlpha = tier?.bulletMinAlpha ?? this._spark.minAlpha;
    }
  }

  /** Asset URL + effective placement for a moment: requested mode and quality/tier rendition, with clean fallbacks. */
  _pickMomentAsset(moment, placementMode = 'full', { preferNativeHd = false, nativeDeviceTier = null } = {}) {
    const preferMobile = this.qualityPreference === 'mobile'
      ? true
      : (this.qualityPreference === 'hd' ? false : Boolean(this.deviceTier?.preferMobile3dgs));
    const nativeTierId = typeof nativeDeviceTier === 'string' ? nativeDeviceTier.trim().toLowerCase() : '';
    let flagshipAllowed = false;
    if (
      nativeTierId === 'ios_standard'
      || nativeTierId === 'mobile_perf'
      || nativeTierId === 'android_legacy'
      || nativeTierId === 'qiyu_perf'
    ) {
      flagshipAllowed = false;
    } else if (
      nativeTierId === 'ios_flagship'
      || nativeTierId === 'android_flagship'
      || nativeTierId === 'desktop_hd'
    ) {
      flagshipAllowed = true;
    } else {
      flagshipAllowed = isFlagshipNative3dgsTier(this.deviceTier);
    }
    const nativeHdUrl = typeof moment?.native_hd_full_url === 'string' ? moment.native_hd_full_url.trim() : '';
    const allowNativeHd = Boolean(
      preferNativeHd
      && !preferMobile
      && flagshipAllowed
      && nativeHdUrl
    );
    const fullUrl = preferMobile
      ? (moment.full_mobile_url || moment.full_url)
      : (allowNativeHd ? nativeHdUrl : (moment.full_url || moment.full_mobile_url));
    const subUrl = preferMobile ? (moment.subject_mobile_url || moment.subject_url) : (moment.subject_url || moment.subject_mobile_url);
    let effMode = placementMode === 'full' ? 'full' : 'scene';
    const rawUrl = effMode === 'full' ? (fullUrl || subUrl) : (subUrl || fullUrl);
    if (effMode === 'full' && !fullUrl && subUrl) {
      effMode = 'scene';
    } else if (effMode === 'scene' && !subUrl && fullUrl) {
      effMode = 'full';
    }
    const usingNativeHd = Boolean(
      effMode === 'full'
      && allowNativeHd
      && nativeHdUrl
      && rawUrl === nativeHdUrl
    );
    const usingMobile = Boolean(
      preferMobile && (
        (effMode === 'full' && moment.full_mobile_url && rawUrl === moment.full_mobile_url)
        || (effMode === 'scene' && moment.subject_mobile_url && rawUrl === moment.subject_mobile_url)
      )
    );
    return { effMode, rawUrl, usingMobile, usingNativeHd };
  }

  _createSplatMesh(url) {
    const { SplatMesh } = this._sparkMod;
    const useExtSplats = this.deviceTier?.bulletUseExtSplats ?? !isMobilePerfTier(this.deviceTier);
    const splatMesh = new SplatMesh({
      url,
      extSplats: useExtSplats,
      lod: false,
      enableLod: false,
      editable: false,
      raycastable: false,
    });
    // OpenCV (+X right, +Y down, +Z forward) -> Three.js OpenGL RH Y-up (+X right, +Y up, -Z forward)
    splatMesh.quaternion.set(1, 0, 0, 0);
    return splatMesh;
  }

  /**
   * Idle-time warm-up for the first bullet-time entry: imports Spark, creates the SparkRenderer and decodes the
   * moment's SplatMesh into the single-entry LRU cache without activating it.
   * No-op while a moment is loading or active; cancelled safely on clip switch (`clearCache()`).
   */
  isMomentPrewarmed(moment, placementMode = 'full', urlResolver = null) {
    if (!moment || typeof moment !== 'object') return false;
    const { rawUrl } = this._pickMomentAsset(moment, placementMode);
    if (!rawUrl) return false;
    const resolvedUrl = typeof urlResolver === 'function' ? urlResolver(rawUrl) : rawUrl;
    return this._cache.has(resolvedUrl);
  }

  prewarmMoment(moment, { placementMode = 'full', urlResolver = null } = {}) {
    if (!moment || typeof moment !== 'object' || this.loading || this.active) return Promise.resolve(false);
    const { rawUrl } = this._pickMomentAsset(moment, placementMode);
    if (!rawUrl) return Promise.resolve(false);
    const resolvedUrl = typeof urlResolver === 'function' ? urlResolver(rawUrl) : rawUrl;
    if (this._cache.has(resolvedUrl)) return Promise.resolve(true);
    if (this._prewarm) return this._prewarm.url === resolvedUrl ? this._prewarm.promise : Promise.resolve(false);
    const pwSeq = this._prewarmSeq;
    const promise = (async () => {
      await this._ensureSpark();
      if (pwSeq !== this._prewarmSeq || this.loading || this.active || this._cache.has(resolvedUrl)) {
        return this._cache.has(resolvedUrl);
      }
      this._evictCacheToLimit(Math.max(0, this._maxCacheEntries - 1), this._activeUrl);
      const splatMesh = this._createSplatMesh(resolvedUrl);
      try {
        await splatMesh.initialized;
      } catch (_) {
        try { splatMesh.dispose(); } catch (_) {}
        return false;
      }
      if (pwSeq !== this._prewarmSeq || this._cache.has(resolvedUrl)) {
        try { splatMesh.dispose(); } catch (_) {}
        return this._cache.has(resolvedUrl);
      }
      this._cache.set(resolvedUrl, { splatMesh, url: resolvedUrl, loadedAt: performance.now(), prewarmed: true });
      this._evictCacheToLimit(this._maxCacheEntries, this._activeUrl || resolvedUrl);
      return true;
    })().catch(() => false).finally(() => {
      if (this._prewarm && this._prewarm.promise === promise) this._prewarm = null;
    });
    this._prewarm = { url: resolvedUrl, promise };
    return promise;
  }

  applyPlacementLayout(winMetrics, envId = 'alpine_terrace') {
    if (!this.moment || (!this._activeMesh && !this._nativeMetalMode)) return;
    this._lastEnvId = envId || 'alpine_terrace';
    const winDistM = Number.isFinite(winMetrics?.winDistM) ? winMetrics.winDistM : 1.20;
    const winHeightM = Number.isFinite(winMetrics?.heightM) ? winMetrics.heightM : 1.15;
    const winWidthM = Number.isFinite(winMetrics?.widthM) ? winMetrics.widthM : (winHeightM * 0.5625);
    const sub = this.moment.subject || null;
    const isRealRoom = isReal6DofRoomId(envId);
    const isDaylight = isRealRoom;
    this._lastDaylightMode = isDaylight ? 1.0 : 0.0;

    if (sub && Array.isArray(sub.centroid_gl)) {
      // Unified same-framing 3D layout shared by BOTH `full` ("背景融入") AND `scene` ("主体置入"):
      // Toggling between 融入 and 置入 keeps the subject at the EXACT same 3D world spot, size, and height —
      // only the background room & built-in Apple Vision spatial portal edge dissolve in/out seamlessly!
      const sceneWinDistM = Math.max(0.90, Math.min(1.80, winDistM));
      const sceneWinH = winHeightM;
      const sceneWinW = winWidthM;
      const rawH = Math.max(0.20, Number(sub.height_m) || 0.88);
      const rawW = Math.max(0.20, Number(sub.width_m) || 0.45);
      const rawD = (Array.isArray(sub.bounds_min_cv) && Array.isArray(sub.bounds_max_cv))
        ? Math.max(0.05, Number(sub.bounds_max_cv[2]) - Number(sub.bounds_min_cv[2]))
        : 0.45;
      const isPortraitSubject = rawH > rawW * 1.15;
      const isCloseOrLandscape = (winWidthM > winHeightM * 1.15)
        || (rawD / Math.max(rawH, rawW) < 0.24)
        || (Number(sub.z_core_median_m) > 0 && Number(sub.z_core_median_m) < 0.42);
      const framingKind = String(winMetrics?.framingKind || this.moment?.framing_kind || '').trim();
      const isBustOrCloseup = framingKind === 'portrait_closeup' || (!isPortraitSubject && framingKind !== 'full_body') || isCloseOrLandscape;
      const groundPortraitInRealRoom = isRealRoom && this.placementMode === 'scene' && isPortraitSubject && !isBustOrCloseup;
      const heightFill = groundPortraitInRealRoom
        ? 0.84
        : (isRealRoom && this.placementMode === 'scene' && isBustOrCloseup
            ? 0.90
            : (isPortraitSubject ? 0.72 : (isCloseOrLandscape ? 0.80 : 0.84)));
      const widthFill = isCloseOrLandscape ? 0.90 : 0.88;

      const cx = Number(sub.centroid_gl[0]) || 0;
      const bMinCvY = Array.isArray(sub.bounds_min_cv) ? Number(sub.bounds_min_cv[1]) : ((Number(sub.centroid_cv?.[1]) || 0) - 0.5 * rawH);
      const bMaxCvY = Array.isArray(sub.bounds_max_cv) ? Number(sub.bounds_max_cv[1]) : ((Number(sub.centroid_cv?.[1]) || 0) + 0.5 * rawH);
      const midCvY = 0.5 * (bMinCvY + bMaxCvY);
      const cy = Number.isFinite(midCvY) ? -midCvY : (Number(sub.centroid_gl[1]) || 0);
      const cz = Number(sub.centroid_gl[2]) || -0.53;
      const zCore = Math.max(0.20, Math.abs(cz));

      // Physically exact front-clearance cap: only clamp against front protrusion toward viewer (zCore - bounds_min_cv[2]),
      // NEVER against distant background splats behind the subject (bounds_max_cv[2]) which previously crushed close-ups!
      const frontHalfD = Array.isArray(sub.bounds_min_cv)
        ? Math.max(0.08, Math.min(0.65, zCore - Number(sub.bounds_min_cv[2])))
        : Math.max(0.08, Math.min(0.45, rawD * 0.42));
      const maxFrontScale = Math.max(0.45, (sceneWinDistM - 0.24) / frontHalfD);
      const baseScale = Math.min(
        (sceneWinH * heightFill) / rawH,
        (sceneWinW * widthFill) / rawW,
        maxFrontScale
      );
      const effScale = baseScale * this.userScale;

      if (this._activeMesh) {
        this._activeMesh.position.set(-cx, -cy, -cz);
        this._activeMesh.scale.set(1, 1, 1);
        this._activeMesh.quaternion.set(1, 0, 0, 0);
      }
      this._splatTransformProxy.position.set(-cx, -cy, -cz);
      this._splatTransformProxy.scale.set(1, 1, 1);
      this._splatTransformProxy.quaternion.set(1, 0, 0, 0);

      const srcW = Math.max(64, Number(this.moment.width) || 1920);
      const srcH = Math.max(64, Number(this.moment.height) || 1080);
      const fPx = Math.max(100, Number(this.moment.f_px) || Math.max(srcW, srcH) * 0.95);
      const rawHalfW = (0.5 * srcW / fPx) * zCore;
      const rawHalfH = (0.5 * srcH / fPx) * zCore;

      const envNearNudge = envId === 'alpine_terrace' ? -0.02 : 0.0;
      const floorY = resolveBulletEnvFloorY(envId);
      const targetX = this.placementPose.offsetX;
      const targetZ = -(sceneWinDistM + envNearNudge + this.userDistOffsetM) + this.placementPose.offsetZ;
      const bottomLocalGlY = -(bMaxCvY - midCvY);
      const bottomExtentM = Math.max(0.10, -bottomLocalGlY * effScale);
      const baseAnchorY = groundPortraitInRealRoom
        ? Math.max(-1.15, Math.min(0.0, floorY + bottomExtentM + 0.04))
        : (isPortraitSubject
          ? -0.02
          : (envId === 'alpine_terrace' ? (isCloseOrLandscape ? 0.04 : 0.03) : 0.02));
      let anchorY = baseAnchorY + this.userYOffsetM + this.placementPose.offsetY;
      const isTilted = Math.abs(this.placementPose.pitchDeg) > 12 || Math.abs(this.placementPose.rollDeg) > 12;
      if (this.placementPose.offsetY < -0.05 || isTilted) {
        // Exact rotated bounding-box world-Y half-extent for BOTH `scene` and `full` modes so tilted,
        // rolled, or lowered 3DGS assets never clip or sink below the environment floor!
        const subHx = Math.max(0.08, rawW * 0.48 * effScale);
        const subHy = Math.max(0.10, rawH * 0.48 * effScale);
        const subHz = Math.max(0.08, rawD * 0.45 * effScale);
        const hx = this.placementMode === 'full'
          ? Math.max(subHx, Math.min(1.20, rawHalfW * 0.92 * effScale))
          : subHx;
        const hy = this.placementMode === 'full'
          ? Math.max(subHy, Math.min(1.20, rawHalfH * 0.92 * effScale))
          : subHy;
        const backClearM = this._computeRotatedFloorClearanceM(hx, hy, subHz);
        anchorY = Math.max(floorY + backClearM, anchorY);
      }
      this.anchorGroup.position.set(targetX, anchorY, targetZ);
      this.anchorGroup.scale.setScalar(effScale);
      const maxOrbitDeg = this.placementMode === 'full' ? 8.0 : 16.0;
      const orbitDeg = this.orbitActive ? Math.sin(this.orbitPhaseRad) * maxOrbitDeg : 0.0;
      const effYawDeg = this.userYawDeg + orbitDeg + this._followYawDeg;
      const effPitchDeg = this._followPitchDeg;
      this._applyAnchorQuaternion(effPitchDeg, effYawDeg);

      // Compute exact 3D local-space frustum portal bounds for `full` ("背景融入") mode so the n=8 squircle
      // portal preserves the full subject (sleeves/shoulders/hair bun) identically to `scene` mode while
      // cleanly slicing away 100% of pitted/honeycomb raw ml-sharp outer splats at every yaw angle!
      // Ensure portal bounds cover the subject's full XY projection onto zCore (never slice off wide sleeves or top hair!),
      // bounded safely inside the clean raw frustum border (97.4% base minus yaw/pitch parallax inset).
      const subMaxDx = Array.isArray(sub.bounds_min_cv) && Array.isArray(sub.bounds_max_cv)
        ? Math.max(Math.abs(Number(sub.bounds_min_cv[0]) || 0), Math.abs(Number(sub.bounds_max_cv[0]) || 0))
        : 0;
      const subMaxDy = Array.isArray(sub.bounds_min_cv) && Array.isArray(sub.bounds_max_cv)
        ? Math.max(Math.abs(Number(sub.bounds_min_cv[1]) || 0), Math.abs(Number(sub.bounds_max_cv[1]) || 0))
        : 0;
      this._fullPortalSpec = { rawHalfW, rawHalfH, subMaxDx, subMaxDy, cx, cy, zCore };
      this._updateFullPortalBounds(effYawDeg, effPitchDeg, 0.0);

      if (this.placementMode === 'scene') {
        const pedestalY = Math.max(floorY + 0.02, anchorY + bottomLocalGlY * effScale + 0.015);
        const subWidthWorldM = rawW * effScale;
        const plinthScaleX = Math.max(0.90 * this.userScale, (subWidthWorldM * 1.04) / 0.76);
        const plinthScaleY = 0.90 * this.userScale;
        const hidePedestalTilted = Math.abs(this.placementPose.pitchDeg) > 25 || Math.abs(this.placementPose.rollDeg) > 25;
        this.pedestalMesh.position.set(targetX, pedestalY, targetZ);
        this.pedestalMesh.scale.set(plinthScaleX, plinthScaleY, 1.0);
        this.pedestalMat.uniforms.uDaylightMode.value = isDaylight ? 1.0 : 0.0;
        this.pedestalMat.uniforms.uAlpha.value = (isDaylight || hidePedestalTilted) ? 0.0 : this.fade;
        this.pedestalMesh.visible = !isDaylight && !hidePedestalTilted && this.fade > 0.02;

        const shadowScaleX = Math.max(1.18 * this.userScale, (subWidthWorldM * 1.48) / 1.10);
        this._lastShadowRadiusM = 0.55 * shadowScaleX;
        this.shadowMesh.position.set(targetX, floorY + 0.008, targetZ);
        this.shadowMesh.scale.set(shadowScaleX, shadowScaleX, 1.0);
        this.shadowMat.uniforms.uDaylightMode.value = isDaylight ? 1.0 : 0.0;
        this.shadowMat.uniforms.uAlpha.value = this.fade;
        this.shadowMesh.visible = this.fade > 0.02;
      } else {
        this._lastShadowRadiusM = 0.55 * this.userScale;
        this.shadowMesh.visible = false;
        this.pedestalMesh.visible = false;
      }
      this.veilMat.uniforms.uAlpha.value = 0.0;
    } else {
      // Fallback when moment has no subject metadata
      const zCore = Math.max(0.24, Number(sub?.z_core_median_m) || 0.54);
      const isLandscape = winWidthM > winHeightM * 1.15;
      const fullDistM = Math.max(0.90, Math.min(1.80, winDistM));
      const scaleFull = (fullDistM * (isLandscape ? 0.90 : 0.72)) / zCore * this.userScale;
      if (this._activeMesh) {
        this._activeMesh.position.set(0, 0, zCore);
        this._activeMesh.scale.set(1, 1, 1);
        this._activeMesh.quaternion.set(1, 0, 0, 0);
      }
      this._splatTransformProxy.position.set(0, 0, zCore);
      this._splatTransformProxy.scale.set(1, 1, 1);
      this._splatTransformProxy.quaternion.set(1, 0, 0, 0);
      this._lastShadowRadiusM = 0.55 * this.userScale;

      const srcW = Math.max(64, Number(this.moment.width) || 1920);
      const srcH = Math.max(64, Number(this.moment.height) || 1080);
      const fPx = Math.max(100, Number(this.moment.f_px) || Math.max(srcW, srcH) * 0.95);
      const portalHalfW = (0.5 * srcW / fPx) * zCore * 0.89;
      const portalHalfH = (0.5 * srcH / fPx) * zCore * 0.90;

      const floorY = resolveBulletEnvFloorY(envId);
      const targetX = this.placementPose.offsetX;
      const targetZ = -(fullDistM + this.userDistOffsetM) + this.placementPose.offsetZ;
      let anchorY = (isLandscape ? 0.0 : -0.04) + this.userYOffsetM + this.placementPose.offsetY;
      const isTilted = Math.abs(this.placementPose.pitchDeg) > 12 || Math.abs(this.placementPose.rollDeg) > 12;
      if (this.placementPose.offsetY < -0.05 || isTilted) {
        const hx = Math.max(0.08, Math.min(1.20, portalHalfW * scaleFull));
        const hy = Math.max(0.10, Math.min(1.20, portalHalfH * scaleFull));
        const hz = Math.max(0.08, Math.min(0.60, zCore * 0.40 * scaleFull));
        const backClearM = this._computeRotatedFloorClearanceM(hx, hy, hz);
        anchorY = Math.max(floorY + backClearM, anchorY);
      }
      this.anchorGroup.position.set(targetX, anchorY, targetZ);
      this.anchorGroup.scale.setScalar(scaleFull);
      const orbitDeg = this.orbitActive ? Math.sin(this.orbitPhaseRad) * 8.0 : 0.0;
      const effYawDeg = this.userYawDeg + orbitDeg + this._followYawDeg;
      const effPitchDeg = this._followPitchDeg;
      this._applyAnchorQuaternion(effPitchDeg, effYawDeg);
      this._fullPortalSpec = null;
      this._portalCenterLocal.set(0, 0);
      this._portalHalfLocal.set(portalHalfW, portalHalfH);
      this.shadowMesh.visible = false;
      this.pedestalMesh.visible = false;
      this.veilMat.uniforms.uAlpha.value = 0.0;
    }

    this.anchorGroup.updateMatrixWorld(true);
  }

  /**
   * Compile the splat, Spark generator and composite programs for the active model before the cross-fade starts
   * (renders once into a tiny 64x64 offscreen target, then suppresses the stalled frame's dt so cross-fade stays smooth).
   */
  warmUp(camera) {
    if (!this._spark || !this._activeMesh || !this.ready || !camera) return false;
    this._warmedMeshes = this._warmedMeshes || new WeakSet();
    if (this._warmedMeshes.has(this._activeMesh)) return false;
    const r = this.renderer;
    const prevRt = r.getRenderTarget();
    const prevScissorTest = r.getScissorTest();
    const prevColorSpace = r.outputColorSpace;
    r.getViewport(this._prevViewport);
    r.getScissor(this._prevScissor);
    const allowHalfFloat = this.deviceTier ? Boolean(this.deviceTier.bulletHalfFloatRt) : true;
    const canHalfFloat = allowHalfFloat && Boolean(
      r?.extensions?.has?.('EXT_color_buffer_half_float')
      || r?.extensions?.has?.('EXT_color_buffer_float')
    );
    const rt = new THREE.WebGLRenderTarget(64, 64, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: canHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    rt.texture.colorSpace = THREE.NoColorSpace;
    const rtComp = new THREE.WebGLRenderTarget(16, 16, { depthBuffer: false, stencilBuffer: false, generateMipmaps: false });
    const prevEdgeTex = this.edgeAaMat.uniforms.uTex.value;
    try {
      r.setRenderTarget(rt);
      r.setScissorTest(false);
      r.setViewport(0, 0, 64, 64);
      r.setClearColor(0x000000, 0.0);
      r.clear(true, true, false);
      this._spark.lastSortTime = 0;
      this._spark.update({ scene: this._sparkScene, camera }).catch(() => {});
      r.outputColorSpace = THREE.SRGBColorSpace;
      r.render(this._sparkScene, camera);
      r.outputColorSpace = prevColorSpace;
      this.edgeAaMat.uniforms.uTex.value = rt.texture;
      r.setRenderTarget(rtComp);
      r.setViewport(0, 0, 16, 16);
      r.clear(true, false, false);
      r.render(this.edgeAaScene, this.veilCam);
    } finally {
      this.edgeAaMat.uniforms.uTex.value = prevEdgeTex;
      r.setRenderTarget(prevRt);
      r.setViewport(this._prevViewport);
      r.setScissor(this._prevScissor);
      r.setScissorTest(prevScissorTest);
      r.outputColorSpace = prevColorSpace;
      r.setClearColor(0x050507, 1.0);
      rt.dispose();
      rtComp.dispose();
    }
    this._warmedMeshes.add(this._activeMesh);
    this._lastSortedPos.copy(camera.position);
    this._lastSortedQuat.copy(camera.quaternion);
    this._lastSortedAnchorQuat.copy(this.anchorGroup.quaternion);
    this._lastSortedYaw = this.anchorGroup.rotation.y;
    this._appliedMeshRevision = this._meshRevision;
    this._suppressNextDt = true;
    return true;
  }

  tick(dtSec, winMetrics, envId) {
    let dt = Math.min(0.1, Math.max(0.001, Number.isFinite(dtSec) ? dtSec : 1 / 60));
    if (this._suppressNextDt || (this.fade > 0.0 && this.fade < 1.0)) {
      this._suppressNextDt = false;
      dt = Math.min(dt, 1 / 30);
    }
    const targetFade = this.active && this.ready ? 1.0 : 0.0;
    const speed = 3.2; // ~0.31s silky Vision cross-fade
    if (this.fade < targetFade) {
      this.fade = Math.min(targetFade, this.fade + dt * speed);
    } else if (this.fade > targetFade) {
      this.fade = Math.max(targetFade, this.fade - dt * speed);
    }

    if (this.active && this.ready && this.orbitActive) {
      this.orbitPhaseRad = (this.orbitPhaseRad + dt * 0.65) % (Math.PI * 2);
    }

    // Silky Apple Vision rubber-band spring-back: if user dragged slightly past the verified solid
    // Difix3D+ envelope, gently ease back into the crystal-clear sweet spot on release (zero jarring wall, zero text!)
    if (this.active && this.ready && !this._isDragging) {
      const sweetYaw = this.placementMode === 'full' ? 10.0 : 16.0;
      if (Math.abs(this.userYawDeg) > sweetYaw + 0.05) {
        const targetYaw = Math.sign(this.userYawDeg) * sweetYaw;
        const alpha = 1.0 - Math.exp(-dt * 7.5);
        this.userYawDeg += (targetYaw - this.userYawDeg) * alpha;
      }
    }

    if (this.fade > 0.005 && this.ready) {
      this.applyPlacementLayout(winMetrics, envId);
      // Always keep SplatMesh opacity strictly at 1.0 so SparkJS NEVER bakes translucent alpha
      // into its GPU splat accumulator during entry transition!
      if (this._activeMesh && this._activeMesh.opacity !== 1.0) {
        this._activeMesh.opacity = 1.0;
      }
      if (this.fade < 0.999) {
        const popT = Math.min(1.0, Math.max(0.0, (this.fade - 0.5) * 2.0));
        const popScale = 0.94 + 0.06 * (popT * popT * (3.0 - 2.0 * popT));
        this.anchorGroup.scale.multiplyScalar(popScale);
        this.anchorGroup.updateMatrixWorld(true);
      }
    } else if (!this.active && !this.loading && this.fade <= 0.001 && this._isMobileDevice && this._cache.size > 0) {
      // On mobile (4 GB iPhone 12), once Bullet Time finishes fading out back to 60fps video,
      // release GPU splat textures & offscreen Edge-AA RT immediately (iOS ProxyMediaRamCache keeps .spz bytes warm).
      this._clearActiveMesh();
      this._evictCacheToLimit(0);
      this._disposeBulletRt();
    }
  }

  _ensureBulletRt(w, h, rtScaleOverride = null, { forceEvenW = false } = {}) {
    const rtScale = (Number.isFinite(rtScaleOverride) && rtScaleOverride > 0.2)
      ? rtScaleOverride
      : (this.deviceTier?.bulletRtScale ?? 1.0);
    const maxW = Number(this.deviceTier?.bulletMaxBufW) || 0;
    const maxH = Number(this.deviceTier?.bulletMaxBufH) || 0;
    const capped = clampBufferDimensions(w * rtScale, h * rtScale, maxW, maxH, { forceEvenW, minDim: 64 });
    const rw = capped.width;
    const rh = capped.height;
    if (this._rtBullet && Math.abs(this._rtBulletW - rw) <= (forceEvenW ? 0 : 1) && this._rtBulletH === rh) {
      return this._rtBullet;
    }
    this._disposeBulletRt();
    const allowHalfFloat = this.deviceTier ? Boolean(this.deviceTier.bulletHalfFloatRt) : true;
    const canHalfFloat = allowHalfFloat && Boolean(
      this.renderer?.extensions?.has?.('EXT_color_buffer_half_float')
      || this.renderer?.extensions?.has?.('EXT_color_buffer_float')
    );
    const rt = new THREE.WebGLRenderTarget(rw, rh, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: canHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    // SparkJS encodes Linear premultiplied RGBA into normal WebGLRenderTargets; keep NoColorSpace so
    // raw linear texels pass straight into BULLET_EDGE_AA_FS for linear AA + exact linearToSrgb output!
    rt.texture.colorSpace = THREE.NoColorSpace;
    this._rtBullet = rt;
    this._rtBulletW = rw;
    this._rtBulletH = rh;
    this.edgeAaMat.uniforms.uTex.value = rt.texture;
    this.edgeAaMat.uniforms.uTexel.value.set(1.0 / rw, 1.0 / rh);
    return rt;
  }

  _disposeBulletRt() {
    if (this._rtBullet) {
      try { this._rtBullet.dispose(); } catch (_) {}
      this._rtBullet = null;
    }
    this._rtBulletW = 0;
    this._rtBulletH = 0;
    if (this.edgeAaMat) {
      this.edgeAaMat.uniforms.uTex.value = null;
    }
  }

  async syncSortForCamera(camera, renderW, renderH) {
    if (!this._spark || !this._activeMesh || !this.ready) return;
    this._spark.renderSize.set(Math.max(64, renderW), Math.max(64, renderH));
    // Wait for any in-flight WASM sort to settle so SparkRenderer.updateInternal never skips
    // accumulator generation (`h && this.sorting => p=false`) or throttles via minSortIntervalMs.
    const tStart = performance.now();
    while (this._spark && this._spark.sorting && (performance.now() - tStart) < 25000) {
      await new Promise((res) => setTimeout(res, 16));
    }
    if (!this._spark || !this._activeMesh || !this.ready) return;
    const targetRev = this._meshRevision;
    this._spark.lastSortTime = 0;
    await this._spark.update({ scene: this._sparkScene, camera });
    while (this._spark && this._spark.sorting && (performance.now() - tStart) < 35000) {
      await new Promise((res) => setTimeout(res, 16));
    }
    if (
      this._spark
      && this._spark.display
      && this._spark.latestMappingVersion !== undefined
      && this._spark.display.mappingVersion !== this._spark.latestMappingVersion
    ) {
      this._spark.lastSortTime = 0;
      await this._spark.update({ scene: this._sparkScene, camera });
      while (this._spark && this._spark.sorting && (performance.now() - tStart) < 45000) {
        await new Promise((res) => setTimeout(res, 16));
      }
    }
    if (
      this._spark
      && this._spark.display
      && this._spark.display.mappingVersion === this._spark.latestMappingVersion
      && targetRev === this._meshRevision
    ) {
      this._appliedMeshRevision = targetRev;
    }
    this._lastSortedPos.copy(camera.position);
    this._lastSortedQuat.copy(camera.quaternion);
    this._lastSortedAnchorQuat.copy(this.anchorGroup.quaternion);
    this._lastSortedYaw = this.anchorGroup.rotation.y;
  }

  _updateGazeFollowEnvelope(camera, sortAnchorPos = null) {
    // Physical 6DoF ARKit/ARCore Gaze-Assist Anti-Hole Envelope (evaluated in placement-local frame so
    // floor-flat, tilted, ceiling, or arbitrarily angled 3DGS statues stay distortion-free & calm!):
    const refPos = sortAnchorPos || camera.position;
    let nextFollowYaw = 0.0;
    let nextFollowPitch = 0.0;
    if (!this._dragPlaceActive) {
      this._relCamScratch.subVectors(refPos, this.anchorGroup.position).applyQuaternion(this._placeQuatInv);
      const dxCam = this._relCamScratch.x;
      const dyCam = this._relCamScratch.y;
      const dzCam = Math.max(0.45, Math.max(0.03, this._relCamScratch.z));
      let headYawDeg = (Math.atan2(dxCam, dzCam) * 180.0) / Math.PI;
      let headPitchDeg = (Math.atan2(dyCam, Math.hypot(dxCam, dzCam)) * 180.0) / Math.PI;
      // Preserve intentional custom/tilted placement orientation at neutral camera (0,0,0):
      // evaluate gaze-follow relative to the neutral viewer direction so drag-placed angles are NEVER undone!
      const hasCustomAngle = Math.abs(this.placementPose.yawDeg) > 1.0
        || Math.abs(this.placementPose.pitchDeg) > 1.0
        || Math.abs(this.placementPose.rollDeg) > 1.0;
      if (hasCustomAngle) {
        this._neutralCamScratch.set(0, 0, 0).sub(this.anchorGroup.position).applyQuaternion(this._placeQuatInv);
        const ndx = this._neutralCamScratch.x;
        const ndy = this._neutralCamScratch.y;
        const ndz = Math.max(0.45, Math.max(0.03, this._neutralCamScratch.z));
        const relToOriginYaw = headYawDeg - (Math.atan2(ndx, ndz) * 180.0) / Math.PI;
        const relToOriginPitch = headPitchDeg - (Math.atan2(ndy, Math.hypot(ndx, ndz)) * 180.0) / Math.PI;
        if (Math.abs(relToOriginYaw) < Math.abs(headYawDeg)) headYawDeg = relToOriginYaw;
        if (Math.abs(relToOriginPitch) < Math.abs(headPitchDeg)) headPitchDeg = relToOriginPitch;
      }
      const freeHeadYaw = this.placementMode === 'full' ? 8.0 : 13.0;
      const softHeadSpan = this.placementMode === 'full' ? 4.0 : 6.0;
      if (Math.abs(headYawDeg) > freeHeadYaw) {
        const ex = Math.abs(headYawDeg) - freeHeadYaw;
        nextFollowYaw = Math.sign(headYawDeg) * (ex - softHeadSpan * Math.tanh(ex / softHeadSpan));
      }
      const isExplicitTilt = Math.abs(this.placementPose.pitchDeg) > 18 || Math.abs(this.placementPose.rollDeg) > 18;
      const freeHeadPitch = isExplicitTilt
        ? (this.placementMode === 'full' ? 14.0 : 18.0)
        : (this.placementMode === 'full' ? 6.0 : 10.0);
      const softPitchSpan = 5.0;
      if (Math.abs(headPitchDeg) > freeHeadPitch) {
        const ep = Math.abs(headPitchDeg) - freeHeadPitch;
        nextFollowPitch = -Math.sign(headPitchDeg) * (ep - softPitchSpan * Math.tanh(ep / softPitchSpan));
        if (isExplicitTilt) {
          nextFollowPitch = Math.max(-10.0, Math.min(10.0, nextFollowPitch));
        }
      }
    }
    if (Math.abs(nextFollowYaw - this._followYawDeg) > 1e-3 || Math.abs(nextFollowPitch - this._followPitchDeg) > 1e-3) {
      this._followYawDeg = nextFollowYaw;
      this._followPitchDeg = nextFollowPitch;
      const orbitDeg = this.orbitActive
        ? Math.sin(this.orbitPhaseRad) * (this.placementMode === 'full' ? 8.0 : 16.0)
        : 0.0;
      this._applyAnchorQuaternion(this._followPitchDeg, this.userYawDeg + orbitDeg + this._followYawDeg);
      this.anchorGroup.updateMatrixWorld(true);
    }
    return refPos;
  }

  updateGazeFollowOnly(camera, sortAnchorPos = null) {
    if (!this.ready || !camera) return;
    this._updateGazeFollowEnvelope(camera, sortAnchorPos);
    this.anchorGroup.updateMatrixWorld(true);
    this._splatTransformProxy.updateMatrixWorld(true);
  }

  /**
   * Computes exact world/local matrices and squircle portal bounds for Native Metal 3DGS EDR
   * AND WebGL2 transparent portal cutout — 1:1 geometry parity with SparkJS!
   */
  getNativeMetalTransformState(camera, macroFrac = 0.0) {
    this.anchorGroup.updateMatrixWorld(true);
    this._splatTransformProxy.updateMatrixWorld(true);
    const mCl = Math.max(0.0, Math.min(1.0, Number.isFinite(macroFrac) ? macroFrac : 0.0));
    if (this.placementMode === 'full' && camera) {
      this._worldToAnchorScratch.copy(this.anchorGroup.matrixWorld).invert();
      if (this._fullPortalSpec) {
        this._camLocalScratch.copy(camera.position).applyMatrix4(this._worldToAnchorScratch);
        const safeCz = Math.max(0.20, Math.abs(this._camLocalScratch.z));
        const relYawDeg = (-Math.atan2(this._camLocalScratch.x, safeCz) * 180.0) / Math.PI;
        const relPitchDeg = (Math.atan2(this._camLocalScratch.y, safeCz) * 180.0) / Math.PI;
        this._updateFullPortalBounds(relYawDeg, relPitchDeg, mCl);
      }
    }
    const p = this.anchorGroup.position;
    return {
      splatModelMat: Array.from(this._splatTransformProxy.matrixWorld.elements),
      anchorWorldMat: Array.from(this.anchorGroup.matrixWorld.elements),
      anchorPos: [p.x, p.y, p.z],
      portalCenterLocal: [this._portalCenterLocal.x, this._portalCenterLocal.y],
      portalHalfLocal: [this._portalHalfLocal.x, this._portalHalfLocal.y],
      portalFeatherFrac: 0.092,
      placementMode: this.placementMode,
      floorY: resolveBulletEnvFloorY(this._lastEnvId),
      shadowRadiusM: this._lastShadowRadiusM || 0.55,
      macroSharpen: Math.min(0.30, 0.12 + 0.18 * mCl),
    };
  }

  _updateGazeFollowAndSort(camera, renderW, renderH, sortAnchorPos = null) {
    const refPos = this._updateGazeFollowEnvelope(camera, sortAnchorPos);

    this._spark.renderSize.set(Math.max(64, renderW), Math.max(64, renderH));

    // Re-sort splats ONLY when active SplatMesh changed (including deferred SparkJS mapping swaps),
    // or cyclopean head position, orientation, placement rotation, or bullet-time orbit moved noticeably.
    const needsMeshSync = (this._appliedMeshRevision !== this._meshRevision)
      || Boolean(
        this._spark.display
        && this._spark.latestMappingVersion !== undefined
        && this._spark.display.mappingVersion !== this._spark.latestMappingVersion
      );
    const posMoved = !Number.isFinite(this._lastSortedPos.x)
      || this._lastSortedPos.distanceToSquared(refPos) > 0.0004;
    const qDot = Math.abs(camera.quaternion.dot(this._lastSortedQuat));
    const anchorQDot = Math.abs(this.anchorGroup.quaternion.dot(this._lastSortedAnchorQuat));
    const yawDiff = Math.abs((this._lastSortedYaw || 0) - this.anchorGroup.rotation.y);
    if ((needsMeshSync || posMoved || 1.0 - qDot > 1e-4 || 1.0 - anchorQDot > 1e-4 || yawDiff > 0.01) && !this._spark.sorting) {
      const targetRev = this._meshRevision;
      if (needsMeshSync) {
        // Never throttle moment/mode switches behind minSortIntervalMs
        this._spark.lastSortTime = 0;
      }
      this._lastSortedPos.copy(refPos);
      this._lastSortedQuat.copy(camera.quaternion);
      this._lastSortedAnchorQuat.copy(this.anchorGroup.quaternion);
      this._lastSortedYaw = this.anchorGroup.rotation.y;
      this._spark.update({ scene: this._sparkScene, camera }).then(() => {
        if (
          this._spark
          && this._spark.display
          && this._spark.display.mappingVersion === this._spark.latestMappingVersion
          && targetRev === this._meshRevision
        ) {
          this._appliedMeshRevision = targetRev;
        }
      }).catch(() => {});
    }
  }

  _applyTierSparkBudgets(isSbs, macroFrac) {
    const tier = this.deviceTier;
    const isMobilePerf = isMobilePerfTier(tier);
    const hasCappedBudgets = isMobilePerf
      || Boolean(tier?.isAndroidFlagship)
      || tier?.id === 'ios_standard'
      || (Number(tier?.bulletCloseupRtScale ?? 1) < 0.999)
      || (Number(tier?.bulletSbsRtScale ?? 1) < 0.999);
    const mCl = Math.max(0.0, Math.min(1.0, Number.isFinite(macroFrac) ? macroFrac : 0.0));
    let effRtScale = tier?.bulletRtScale ?? 1.0;
    if (hasCappedBudgets) {
      if (isSbs) {
        effRtScale = tier.bulletSbsRtScale ?? 0.58;
        if (this._spark) {
          this._spark.maxStdDev = isMobilePerf
            ? Math.sqrt(2.6)
            : Math.min(tier.bulletMaxStdDev ?? Math.sqrt(4.0), Math.sqrt(4.0));
          this._spark.minPixelRadius = tier.bulletSbsMinPixelRadius ?? tier.bulletMinPixelRadius ?? 0.82;
          this._spark.maxPixelRadius = isMobilePerf
            ? Math.min(tier.bulletMaxPixelRadius ?? 112, 64)
            : Math.min(tier.bulletMaxPixelRadius ?? 192, 160);
          this._spark.minAlpha = isMobilePerf ? (20.0 / 255.0) : (tier.bulletMinAlpha ?? (12.0 / 255.0));
        }
      } else {
        if (!this._closeupRtActive && macroFrac > 0.32) this._closeupRtActive = true;
        else if (this._closeupRtActive && macroFrac < 0.16) this._closeupRtActive = false;
        effRtScale = this._closeupRtActive
          ? (tier.bulletCloseupRtScale ?? tier.bulletRtScale ?? 0.78)
          : (tier.bulletRtScale ?? 0.80);
        if (this._spark) {
          const baseStd = tier.bulletMaxStdDev ?? Math.sqrt(4.0);
          const closeStd = isMobilePerf ? Math.sqrt(3.4) : Math.min(baseStd, Math.sqrt(4.0));
          this._spark.maxStdDev = baseStd + (closeStd - baseStd) * mCl;
          this._spark.minPixelRadius = tier.bulletMinPixelRadius ?? 0.42;
          this._spark.maxPixelRadius = Math.round((tier.bulletMaxPixelRadius ?? 192) - (isMobilePerf ? 20 : 24) * mCl);
          this._spark.minAlpha = (tier.bulletMinAlpha ?? (12.0 / 255.0)) + (4.0 / 255.0) * mCl;
        }
      }
    }
    if (!isMobilePerf && this._spark) {
      // HD tiers (iPhone 12 / Desktop / Android Flagship): adapt EWA blurAmount smoothly from 0.22 down to 0.13 on close-up
      // so individual facial/eye splats stay crisp instead of smearing like watercolor!
      this._spark.blurAmount = +(0.22 - 0.09 * mCl).toFixed(3);
    }
    return { isMobilePerf, effRtScale };
  }

  _renderDepthOnlyPrepass(depthScene, camera) {
    if (!depthScene) return;
    const r = this.renderer;
    const hidden = this._depthHiddenScratch;
    hidden.length = 0;
    // Skip non-depth-writing meshes (4K sky domes, transparent glass) + override with zero-cost depth-only shader!
    depthScene.traverse((obj) => {
      if (!obj.visible || !obj.isMesh || !obj.material) return;
      const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      if (mat && mat.depthWrite === false) {
        obj.visible = false;
        hidden.push(obj);
      }
    });
    const prevOverride = depthScene.overrideMaterial;
    depthScene.overrideMaterial = this._depthOnlyMat;
    r.state.buffers.color.setMask(false);
    r.state.buffers.color.setLocked(true);
    r.render(depthScene, camera);
    r.state.buffers.color.setLocked(false);
    r.state.buffers.color.setMask(true);
    depthScene.overrideMaterial = prevOverride;
    for (let i = 0; i < hidden.length; i++) {
      hidden[i].visible = true;
    }
    hidden.length = 0;
  }

  _updateFullPortalBounds(relYawDeg, relPitchDeg, macroFrac = 0.0) {
    if (!this._fullPortalSpec) return;
    const { rawHalfW, rawHalfH, subMaxDx, subMaxDy, cx, cy } = this._fullPortalSpec;
    const absYaw = Math.abs(Number.isFinite(relYawDeg) ? relYawDeg : 0.0);
    const absPitch = Math.abs(Number.isFinite(relPitchDeg) ? relPitchDeg : 0.0);
    const mCl = Math.max(0.0, Math.min(1.0, Number.isFinite(macroFrac) ? macroFrac : 0.0));
    const macroExpand = mCl * Math.max(0.0, 1.0 - absYaw / 8.0) * 0.036;
    const yawInset = Math.min(0.150, absYaw * 0.0090);
    const yawVertInset = Math.min(0.058, absYaw * 0.0044);
    const pitchInset = Math.min(0.088, absPitch * 0.0055);
    const maxCleanHalfW = rawHalfW * Math.min(0.985, 0.952 - yawInset + macroExpand);
    const maxCleanHalfH = rawHalfH * Math.min(0.985, 0.956 - pitchInset - yawVertInset + macroExpand);
    const baseHalfW = rawHalfW * Math.min(0.980, 0.940 - yawInset + macroExpand);
    const baseHalfH = rawHalfH * Math.min(0.980, 0.946 - pitchInset - yawVertInset + macroExpand);
    const portalHalfW = Math.max(0.12, Math.min(maxCleanHalfW, Math.max(baseHalfW, subMaxDx * 1.02)));
    const portalHalfH = Math.max(0.10, Math.min(maxCleanHalfH, Math.max(baseHalfH, subMaxDy * 1.02)));
    // Shift portal center AWAY from the foreshortened far-background frustum edge:
    // For relYawDeg > 0 (camLocal.x < 0, looking +X into deep background), the +X edge runs out first -> shift -X!
    const yawCenterShiftX = -Math.sign(relYawDeg || 0) * Math.min(0.068, absYaw * 0.0045) * rawHalfW;
    const pitchCenterShiftY = Math.sign(relPitchDeg || 0) * Math.min(0.048, absPitch * 0.0034) * rawHalfH;
    this._portalCenterLocal.set(-cx + yawCenterShiftX, -cy + pitchCenterShiftY);
    this._portalHalfLocal.set(portalHalfW, portalHalfH);
  }

  _setEdgeAaCompositeUniforms(camera, isMobilePerf, uOff = 0.0, uScale = 1.0, macroFrac = 0.0, isSbs = false) {
    const eu = this.edgeAaMat.uniforms;
    const isAndroidFlagship = Boolean(this.deviceTier?.isAndroidFlagship);
    const halfTx = 0.5 / Math.max(1, this._rtBulletW);
    const halfTy = 0.5 / Math.max(1, this._rtBulletH);
    eu.uUvRect.value.set(uOff, 0.0, uScale, 1.0);
    eu.uUvClamp.value.set(uOff + halfTx, halfTy, uOff + uScale - halfTx, 1.0 - halfTy);
    eu.uFullPortalFeather.value = this.placementMode === 'full' ? 1.0 : 0.0;
    const rawF = Math.max(0.0, Math.min(1.0, Number.isFinite(this.fade) ? this.fade : 1.0));
    eu.uFadeAlpha.value = isSbs
      ? Math.max(0.0, Math.min(1.0, (rawF - 0.5) * 2.0))
      : (rawF * rawF * (3.0 - 2.0 * rawF));
    const mCl = Math.max(0.0, Math.min(1.0, Number.isFinite(macroFrac) ? macroFrac : 0.0));
    // Full-scene neighbor hole fill runs in BOTH Mono and SBS on HD iOS/Desktop tiers;
    // legacy mobile_perf skips SBS and Android flagship skips heavy multi-tap hole fill in SBS/close-up to keep 60fps.
    eu.uHoleFill.value = (
      this.holeFill === false
      || (isMobilePerf && isSbs)
      || (isAndroidFlagship && (isSbs || mCl > 0.25))
    ) ? 0.0 : 1.0;
    eu.uMobilePerf.value = (isMobilePerf || isAndroidFlagship) ? 1.0 : 0.0;
    eu.uDaylightMode.value = this._lastDaylightMode;
    // Gentle single-pass perceptual sRGB CAS (zero double-sharpen grain on 3DGS splats; crisp eyes on close-up!)
    eu.uMacroSharpen.value = (isMobilePerf && isSbs)
      ? (mCl > 0.25 ? Math.min(0.20, (mCl - 0.25) * 0.26) : 0.0)
      : Math.min(0.30, (isMobilePerf ? 0.08 : 0.12) + 0.18 * mCl);
    if (this.placementMode === 'full') {
      camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
      this._viewProjScratch.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this._invViewProjScratch.copy(this._viewProjScratch).invert();
      this._worldToAnchorScratch.copy(this.anchorGroup.matrixWorld).invert();
      this._clipToAnchorScratch.multiplyMatrices(this._worldToAnchorScratch, this._invViewProjScratch);
      if (this._fullPortalSpec) {
        this._camLocalScratch.copy(camera.position).applyMatrix4(this._worldToAnchorScratch);
        const safeCz = Math.max(0.20, Math.abs(this._camLocalScratch.z));
        const relYawDeg = (-Math.atan2(this._camLocalScratch.x, safeCz) * 180.0) / Math.PI;
        const relPitchDeg = (Math.atan2(this._camLocalScratch.y, safeCz) * 180.0) / Math.PI;
        this._updateFullPortalBounds(relYawDeg, relPitchDeg, mCl);
      }
      eu.uClipToAnchor.value.copy(this._clipToAnchorScratch);
      eu.uPortalCenterLocal.value.copy(this._portalCenterLocal);
      eu.uPortalHalfLocal.value.copy(this._portalHalfLocal);
      eu.uPortalFeatherFrac.value = 0.092;
    }
  }

  /**
   * Renders the grounded floor shadow + spatial plinth (scene mode) and SparkJS 3DGS splats for one camera:
   * offscreen splat pass into `_rtBullet`, then the premultiplied composite onto the bound framebuffer.
   * Callers that can should run `renderMonoOffscreen()` BEFORE their first on-screen draw of the frame and
   * `compositeMono()` afterwards (see `_renderDirectPortalEye`), avoiding mid-frame tile-GPU RT switches.
   */
  renderForCamera(camera, renderW, renderH, sortAnchorPos = null, depthScene = null, { isSbs = false, macroFrac = 0.0 } = {}) {
    const prep = this.renderMonoOffscreen(camera, renderW, renderH, sortAnchorPos, depthScene, { isSbs, macroFrac });
    if (!prep) return;
    this.compositeMono(camera, { isSbs, macroFrac, isMobilePerf: prep.isMobilePerf });
  }

  /**
   * Phase 1 of single-camera 3DGS pass: renders splats into `_rtBullet` and restores the caller's target
   * BEFORE the first draw into the on-screen framebuffer (keeps tile-based MSAA FBs on-chip on Apple/Adreno/Mali).
   */
  renderMonoOffscreen(camera, renderW, renderH, sortAnchorPos = null, depthScene = null, { isSbs = false, macroFrac = 0.0 } = {}) {
    if (!this._spark || !this._activeMesh || !this.ready || this.fade <= 0.005) return null;
    const r = this.renderer;
    const prevRt = r.getRenderTarget();
    const prevScissorTest = r.getScissorTest();
    const prevColorSpace = r.outputColorSpace;
    r.getViewport(this._prevViewport);
    r.getScissor(this._prevScissor);

    this._updateGazeFollowAndSort(camera, renderW, renderH, sortAnchorPos);

    const { isMobilePerf, effRtScale } = this._applyTierSparkBudgets(isSbs, macroFrac);
    const rt = this._ensureBulletRt(renderW, renderH, effRtScale);
    this._spark.renderSize.set(this._rtBulletW, this._rtBulletH);
    r.setScissorTest(false);
    r.setRenderTarget(rt);
    r.setViewport(0, 0, this._rtBulletW, this._rtBulletH);
    r.setClearColor(0x000000, 0.0);
    r.clear(true, true, false);

    // Person-priority rendering in `scene` mode: skip room-furniture depth prepass so the 3DGS subject
    // ALWAYS displays cleanly in front of inevitably overlapping furniture while keeping full internal Gaussian sorting
    // and grounded floor contact shadows!
    void depthScene;

    r.outputColorSpace = THREE.SRGBColorSpace;
    r.render(this._sparkScene, camera);
    r.outputColorSpace = prevColorSpace;

    r.setRenderTarget(prevRt);
    r.setViewport(this._prevViewport);
    r.setScissor(this._prevScissor);
    r.setScissorTest(prevScissorTest);
    r.setClearColor(0x050507, 1.0);
    return { ready: true, isMobilePerf };
  }

  /**
   * Phase 2 of single-camera 3DGS pass: grounded shadow/plinth (scene mode) + portal-scissored composite of `_rtBullet`.
   */
  compositeMono(camera, { isSbs = false, macroFrac = 0.0, isMobilePerf = null } = {}) {
    if (!this._spark || !this._activeMesh || !this.ready || this.fade <= 0.005 || !this._rtBullet) return;
    const r = this.renderer;
    if (this.placementMode !== 'full' && (this.shadowMesh.visible || this.pedestalMesh.visible)) {
      r.render(this.shadowScene, camera);
    }
    const effMobilePerf = isMobilePerf !== null ? Boolean(isMobilePerf) : isMobilePerfTier(this.deviceTier);
    r.setClearColor(0x050507, 1.0);
    this._setEdgeAaCompositeUniforms(camera, effMobilePerf, 0.0, 1.0, macroFrac, isSbs);
    const prevScissorTest = r.getScissorTest();
    r.getViewport(this._compVpScratch);
    r.getScissor(this._compScissorPrev);
    const sc = this.compositeScissor !== false
      ? this._fullPortalScreenRect(this._compVpScratch, prevScissorTest ? this._compScissorPrev : null)
      : null;
    if (sc) {
      if (sc.w <= 0 || sc.h <= 0) return;
      r.setScissorTest(true);
      r.setScissor(sc.x, sc.y, sc.w, sc.h);
    }
    r.render(this.edgeAaScene, this.veilCam);
    if (sc) {
      r.setScissor(this._compScissorPrev);
      r.setScissorTest(prevScissorTest);
    }
  }

  /**
   * Conservative viewport-pixel rect of the `full`-mode portal: bounds all superellipse pixels on anchor z=0.
   */
  _fullPortalScreenRect(vp, clipRect = null) {
    if (this.placementMode !== 'full' || !this._fullPortalSpec) return null;
    const c = this._portalCenterLocal;
    const hx = Math.max(this._portalHalfLocal.x, 0.05);
    const hy = Math.max(this._portalHalfLocal.y, 0.05);
    const aw = this.anchorGroup.matrixWorld;
    const p = this._compCornerScratch;
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (let i = 0; i < 4; i++) {
      p.set(c.x + ((i & 1) ? hx : -hx), c.y + ((i & 2) ? hy : -hy), 0.0, 1.0).applyMatrix4(aw).applyMatrix4(this._viewProjScratch);
      if (!(p.w > 1e-4)) return null;
      const nx = p.x / p.w;
      const ny = p.y / p.w;
      if (nx < minX) minX = nx;
      if (nx > maxX) maxX = nx;
      if (ny < minY) minY = ny;
      if (ny > maxY) maxY = ny;
    }
    let x0 = Math.floor(vp.x + (minX * 0.5 + 0.5) * vp.z) - 2;
    let x1 = Math.ceil(vp.x + (maxX * 0.5 + 0.5) * vp.z) + 2;
    let y0 = Math.floor(vp.y + (minY * 0.5 + 0.5) * vp.w) - 2;
    let y1 = Math.ceil(vp.y + (maxY * 0.5 + 0.5) * vp.w) + 2;
    x0 = Math.max(x0, vp.x); y0 = Math.max(y0, vp.y);
    x1 = Math.min(x1, vp.x + vp.z); y1 = Math.min(y1, vp.y + vp.w);
    if (clipRect) {
      x0 = Math.max(x0, clipRect.x); y0 = Math.max(y0, clipRect.y);
      x1 = Math.min(x1, clipRect.x + clipRect.z); y1 = Math.min(y1, clipRect.y + clipRect.w);
    }
    const out = this._compScissorRect;
    out.x = x0; out.y = y0; out.w = Math.max(0, x1 - x0); out.h = Math.max(0, y1 - y0);
    return out;
  }

  /**
   * Phase 1 of Batched Single-RT Stereo SBS 3DGS Pass:
   * Renders BOTH eyes into ONE side-by-side offscreen RT (`_rtBullet`) BEFORE the caller binds
   * `rtStereo`. Keeping this offscreen pass strictly outside `rtStereo` eliminates mid-pass RT
   * switches (preventing WebGL2 MSAA `invalidateFramebuffer` background wipes on iOS/Desktop AND
   * cutting Adreno TBDR GMEM unresolve/resolve roundtrips on mobile!).
   */
  renderStereoSbsOffscreen(camL, camR, halfW, rightW, bufH, sortAnchorPos = null, depthScene = null, { macroFrac = 0.0 } = {}) {
    if (!this._spark || !this._activeMesh || !this.ready || this.fade <= 0.005) return null;
    const r = this.renderer;
    const prevRt = r.getRenderTarget();
    const prevScissorTest = r.getScissorTest();
    const prevColorSpace = r.outputColorSpace;
    r.getViewport(this._prevViewport);
    r.getScissor(this._prevScissor);

    this._updateGazeFollowAndSort(camL, halfW, bufH, sortAnchorPos);

    const { isMobilePerf, effRtScale } = this._applyTierSparkBudgets(true, macroFrac);
    const rt = this._ensureBulletRt(halfW + rightW, bufH, effRtScale, { forceEvenW: true });
    const rtHalfW = this._rtBulletW >> 1;
    const rtH = this._rtBulletH;

    // Single RT bind + single clear for BOTH stereo eyes!
    r.setRenderTarget(rt);
    r.setScissorTest(false);
    r.setViewport(0, 0, this._rtBulletW, rtH);
    r.setClearColor(0x000000, 0.0);
    r.clear(true, true, false);
    r.setScissorTest(true);

    // Left eye inside RT [0..rtHalfW]
    this._spark.renderSize.set(rtHalfW, rtH);
    r.setViewport(0, 0, rtHalfW, rtH);
    r.setScissor(0, 0, rtHalfW, rtH);
    if (this.placementMode === 'scene' && depthScene) {
      this._renderDepthOnlyPrepass(depthScene, camL);
    }
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.render(this._sparkScene, camL);

    // Right eye inside RT [rtHalfW..rtW]
    r.setViewport(rtHalfW, 0, rtHalfW, rtH);
    r.setScissor(rtHalfW, 0, rtHalfW, rtH);
    if (this.placementMode === 'scene' && depthScene) {
      this._renderDepthOnlyPrepass(depthScene, camR);
    }
    r.render(this._sparkScene, camR);
    r.outputColorSpace = prevColorSpace;

    r.setRenderTarget(prevRt);
    r.setViewport(this._prevViewport);
    r.setScissor(this._prevScissor);
    r.setScissorTest(prevScissorTest);
    r.setClearColor(0x050507, 1.0);
    return { ready: true, isMobilePerf };
  }

  /**
   * Phase 2 of Batched Single-RT Stereo SBS 3DGS Pass:
   * Draws grounded contact shadow/plinth and composites both L+R eyes from `_rtBullet` directly
   * onto the currently bound target framebuffer with ZERO render-target switches.
   */
  compositeStereoSbsPair(camL, camR, halfW, rightW, bufH, { macroFrac = 0.0, isMobilePerf = null } = {}) {
    if (!this._spark || !this._activeMesh || !this.ready || this.fade <= 0.005 || !this._rtBullet) return;
    const r = this.renderer;
    const prevScissorTest = r.getScissorTest();
    r.getViewport(this._prevViewport);
    r.getScissor(this._prevScissor);

    const effMobilePerf = isMobilePerf !== null ? Boolean(isMobilePerf) : isMobilePerfTier(this.deviceTier);

    r.setScissorTest(true);
    if (this.placementMode !== 'full' && (this.shadowMesh.visible || this.pedestalMesh.visible)) {
      r.setViewport(0, 0, halfW, bufH);
      r.setScissor(0, 0, halfW, bufH);
      r.render(this.shadowScene, camL);
      r.setViewport(halfW, 0, rightW, bufH);
      r.setScissor(halfW, 0, rightW, bufH);
      r.render(this.shadowScene, camR);
    }

    r.setViewport(0, 0, halfW, bufH);
    r.setScissor(0, 0, halfW, bufH);
    this._setEdgeAaCompositeUniforms(camL, effMobilePerf, 0.0, 0.5, macroFrac, true);
    r.render(this.edgeAaScene, this.veilCam);

    r.setViewport(halfW, 0, rightW, bufH);
    r.setScissor(halfW, 0, rightW, bufH);
    this._setEdgeAaCompositeUniforms(camR, effMobilePerf, 0.5, 0.5, macroFrac, true);
    r.render(this.edgeAaScene, this.veilCam);

    r.setViewport(this._prevViewport);
    r.setScissor(this._prevScissor);
    r.setScissorTest(prevScissorTest);
  }

  /**
   * Batched Single-RT Stereo SBS 3DGS Pass supporting split `phase`:
   *   - `phase: 'offscreen'`: renders L+R 3DGS into `_rtBullet` BEFORE `rtStereo` is bound.
   *   - `phase: 'composite'`: draws shadows + composites L+R `_rtBullet` onto active FB with zero RT switch.
   *   - `phase: 'both'` (default): backward-compatible combined pass.
   */
  renderStereoSbsPair(
    camL,
    camR,
    halfW,
    rightW,
    bufH,
    sortAnchorPos = null,
    depthScene = null,
    { macroFrac = 0.0, phase = 'both', isMobilePerf = null } = {}
  ) {
    if (phase === 'offscreen') {
      return this.renderStereoSbsOffscreen(camL, camR, halfW, rightW, bufH, sortAnchorPos, depthScene, { macroFrac });
    }
    if (phase === 'composite') {
      this.compositeStereoSbsPair(camL, camR, halfW, rightW, bufH, { macroFrac, isMobilePerf });
      return null;
    }
    const prep = this.renderStereoSbsOffscreen(camL, camR, halfW, rightW, bufH, sortAnchorPos, depthScene, { macroFrac });
    if (!prep) return null;
    this.compositeStereoSbsPair(camL, camR, halfW, rightW, bufH, { macroFrac, isMobilePerf: prep.isMobilePerf });
    return prep;
  }

  exit() {
    this._loadSeq += 1;
    this.active = false;
    this.loading = false;
    this._nativeMetalMode = false;
    this.orbitActive = false;
    this.resetTransform();
    this.shadowMesh.visible = false;
    this.pedestalMesh.visible = false;
    this.veilMat.uniforms.uAlpha.value = 0.0;
  }

  setDragging(isDragging) {
    this._isDragging = Boolean(isDragging);
  }

  setTransform({ scale, distOffsetM, yawDeg, yOffsetM, orbitActive } = {}) {
    if (Number.isFinite(scale)) this.userScale = Math.max(0.65, Math.min(1.60, scale));
    if (Number.isFinite(distOffsetM)) this.userDistOffsetM = Math.max(-0.45, Math.min(0.90, distOffsetM));
    if (Number.isFinite(yawDeg)) {
      // Elastic rubber-band yaw limit around the verified solid multi-view cone (never spin into shattered back side!)
      const freeLim = this.placementMode === 'full' ? 10.0 : 16.0;
      const maxLim = this.placementMode === 'full' ? 15.0 : 21.0;
      const wrapped = ((((yawDeg + 180) % 360) + 360) % 360) - 180;
      const absY = Math.abs(wrapped);
      if (absY <= freeLim) {
        this.userYawDeg = wrapped;
      } else {
        const span = Math.max(1.0, maxLim - freeLim);
        this.userYawDeg = Math.sign(wrapped) * (freeLim + span * Math.tanh((absY - freeLim) / span));
      }
    }
    if (Number.isFinite(yOffsetM)) this.userYOffsetM = Math.max(-0.35, Math.min(0.35, yOffsetM));
    if (orbitActive !== undefined) this.orbitActive = Boolean(orbitActive);
  }

  resetTransform() {
    this.userScale = 1.0;
    this.userDistOffsetM = 0.0;
    this.userYawDeg = 0.0;
    this.userYOffsetM = 0.0;
    this._followYawDeg = 0.0;
    this._followPitchDeg = 0.0;
  }

  getState() {
    return {
      active: this.active,
      loading: this.loading,
      ready: this.ready,
      fade: +this.fade.toFixed(3),
      placementMode: this.placementMode,
      momentId: this.moment?.id || null,
      momentLabel: this.moment?.label || '',
      numGaussians: this.placementMode === 'full'
        ? (this._usingMobileAsset
          ? (this.moment?.full?.mobile_num_gaussians || this.moment?.full_mobile?.num_gaussians || this.moment?.full?.num_gaussians || 0)
          : (this._usingNativeHdAsset
            ? (this.moment?.subject_priority_density?.num_gaussians || this.moment?.native_hd_full?.num_gaussians || this.moment?.full?.num_gaussians || 0)
            : (this.moment?.full?.num_gaussians || 0)))
        : (this._usingMobileAsset
          ? (this.moment?.subject?.mobile_num_gaussians || this.moment?.subject_mobile?.num_gaussians || this.moment?.subject?.num_gaussians || 0)
          : (this.moment?.subject?.num_gaussians || 0)),
      usingMobileAsset: Boolean(this._usingMobileAsset),
      usingNativeHdAsset: Boolean(this._usingNativeHdAsset),
      deviceTier: this.deviceTier?.id || 'default',
      orbitActive: this.orbitActive,
      userScale: +this.userScale.toFixed(2),
      userDistOffsetM: +this.userDistOffsetM.toFixed(2),
      userYawDeg: +this.userYawDeg.toFixed(1),
      followYawDeg: +this._followYawDeg.toFixed(1),
      placementPose: this.getPlacementPose(),
      cachedMeshCount: this._cache.size,
      maxCacheEntries: this._maxCacheEntries,
      sorting: Boolean(this._spark?.sorting),
      nativeMetalMode: Boolean(this._nativeMetalMode),
      error: this.error ? (this.error.message || String(this.error)) : null,
    };
  }

  clearCache() {
    this._prewarmSeq += 1;
    this._prewarm = null;
    this.exit();
    this._clearActiveMesh();
    this._nativeMetalMode = false;
    this._meshRevision += 1;
    this._appliedMeshRevision = -1;
    if (this._spark && typeof this._spark.clearSplats === 'function') {
      try { this._spark.clearSplats(); } catch (_) {}
    }
    this.fade = 0.0;
    this.placementMode = 'full';
    this._usingMobileAsset = false;
    this._usingNativeHdAsset = false;
    this.moment = null;
    this.error = null;
    for (const entry of this._cache.values()) {
      try { entry.splatMesh.dispose(); } catch (_) {}
    }
    this._cache.clear();
  }

  dispose() {
    this.clearCache();
    if (this._spark) {
      this._sparkScene.remove(this._spark);
      try { this._spark.dispose(); } catch (_) {}
      this._spark = null;
    }
    this.shadowGeom.dispose();
    this.shadowMat.dispose();
    this.pedestalGeom.dispose();
    this.pedestalMat.dispose();
    this.veilGeom.dispose();
    this.veilMat.dispose();
    this.edgeAaMat.dispose();
    if (this._depthOnlyMat) this._depthOnlyMat.dispose();
    this._disposeBulletRt();
  }
}
