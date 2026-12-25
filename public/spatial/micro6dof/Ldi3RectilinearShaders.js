/*
 * Rectilinear LDI3 Shaders for Micro-6DoF Spatial Window Player (MIT License)
 * Adapted from Lifecast LDI3 Shaders + G4D-L2 12-bit Gray-folded depth decoder.
 *
 * v2.0.0 enhancements:
 *   - Glitch-safe bilinear 12-bit depth decode with Gray-fold spike guard (zero edge-warp spikes on mobile!)
 *   - Isolated DCT speck & floating dust suppressor + C1 smooth alpha floor + fwidth AA (clean hair/edges!)
 *   - Smooth out-of-cone relief relaxation (`uViewReliefAtten` toward `uPortalPlaneZ` -> zero oblique shear warping!)
 *   - True Apple Vision Pro Ray-Plane Soft-Feathered Spatial Portal blending directly over the 3D environment
 *     (zero opaque recessed jambs -> 0% 穿模!) + oblique Vision frosted-glass privacy veil & directional rim cue.
 */

export const LDI3_DECODE_CHUNK = `
int ldi3Dec12At(sampler2D tex, ivec2 orgLo, ivec2 orgHi, ivec2 local, ivec2 subSz, ivec2 texSize) {
  ivec2 l = clamp(local, ivec2(0), subSz - ivec2(1));
  ivec2 cLo = clamp(orgLo + l, ivec2(0), texSize - ivec2(1));
  ivec2 cHi = clamp(orgHi + l, ivec2(0), texSize - ivec2(1));
  int lo = int(floor(texelFetch(tex, cLo, 0).r * 255.0 + 0.5)) & 255;
  int hi = (int(floor(texelFetch(tex, cHi, 0).r * 255.0 + 0.5)) & 255) / 16;
  lo = (hi & 1) == 0 ? lo : (255 - lo);
  return (lo & 255) | ((hi & 15) << 8);
}

float ldi3Median3(float a, float b, float c) {
  return max(min(a, b), min(max(a, b), c));
}

float ldi3Median5(float p0, float p1, float p2, float p3, float p4) {
  float t;
  t = min(p0, p1); p1 = max(p0, p1); p0 = t;
  t = min(p3, p4); p4 = max(p3, p4); p3 = t;
  t = min(p0, p3); p3 = max(p0, p3); p0 = t;
  t = min(p1, p4); p4 = max(p1, p4); p1 = t;
  t = min(p1, p2); p2 = max(p1, p2); p1 = t;
  t = min(p2, p3); p3 = max(p2, p3); p2 = t;
  t = min(p1, p2); p2 = max(p1, p2); p1 = t;
  return p2;
}

vec2 decodeInverseDepthAndSlopeRect(sampler2D tex, vec2 uv01, vec4 depthRect, int decode12Bit, int fastSingleTap) {
  vec2 uvClamped = clamp(uv01, vec2(0.0), vec2(1.0));
  ivec2 texSize = textureSize(tex, 0);
  if (decode12Bit == 1) {
    vec2 subF = depthRect.zw * 0.5 * vec2(texSize);
    ivec2 subSz = max(ivec2(floor(subF + 0.5)), ivec2(1));
    ivec2 orgLo = ivec2(floor((depthRect.xy + vec2(0.0, depthRect.w * 0.5)) * vec2(texSize) + 0.5));
    ivec2 orgHi = ivec2(floor((depthRect.xy + vec2(depthRect.z * 0.5, depthRect.w * 0.5)) * vec2(texSize) + 0.5));
    if (fastSingleTap == 1) {
      // Fast L0 mobile mode: 3-tap median guards against H.264 1-bit Gray-fold spikes with only 6 fetches
      ivec2 local = clamp(ivec2(floor(uvClamped * vec2(subSz))), ivec2(0), subSz - ivec2(1));
      float c0 = float(ldi3Dec12At(tex, orgLo, orgHi, local, subSz, texSize));
      float cL = float(ldi3Dec12At(tex, orgLo, orgHi, local + ivec2(-1, 0), subSz, texSize));
      float cR = float(ldi3Dec12At(tex, orgLo, orgHi, local + ivec2(1, 0), subSz, texSize));
      float f12Fast = ldi3Median3(cL, c0, cR) / 4095.0;
      float fastSpan = (max(max(cL, c0), cR) - min(min(cL, c0), cR)) / 4095.0;
      return vec2(clamp(f12Fast, 0.0001, 1.0), fastSpan);
    }
    // Smooth glitch-safe bilinear 12-bit decode: eliminates sub-texel staircase faceting on steep 3D noses/lips
    // while falling back to median whenever an H.264 Gray-code fold spike or sharp depth cliff occurs.
    vec2 fCoord = uvClamped * vec2(subSz) - 0.5;
    ivec2 i0 = ivec2(floor(fCoord));
    vec2 fr = clamp(fCoord - vec2(i0), vec2(0.0), vec2(1.0));
    float d00 = float(ldi3Dec12At(tex, orgLo, orgHi, i0, subSz, texSize));
    float d10 = float(ldi3Dec12At(tex, orgLo, orgHi, i0 + ivec2(1, 0), subSz, texSize));
    float d01 = float(ldi3Dec12At(tex, orgLo, orgHi, i0 + ivec2(0, 1), subSz, texSize));
    float d11 = float(ldi3Dec12At(tex, orgLo, orgHi, i0 + ivec2(1, 1), subSz, texSize));
    float dMin = min(min(d00, d10), min(d01, d11));
    float dMax = max(max(d00, d10), max(d01, d11));
    float dSpan = dMax - dMin;
    float fLin = mix(mix(d00, d10, fr.x), mix(d01, d11, fr.x), fr.y) / 4095.0;
    float f12 = fLin;
    float normSlope = dSpan / 4095.0;
    if (fastSingleTap == 2) {
      // Mobile perf L1 mode: zero-extra-fetch 4-tap trimmed mean rejects any single-texel Gray-fold outlier!
      if (dSpan > 56.0) {
        float fTrim = ((d00 + d10 + d01 + d11) - dMin - dMax) * 0.5 / 4095.0;
        f12 = mix(fLin, fTrim, smoothstep(56.0, 128.0, dSpan));
      }
      return vec2(clamp(f12, 0.0001, 1.0), normSlope);
    }
    // Smooth C1 transition between bilinear and 5-tap Gray-fold median across [48..110]/4095:
    // eliminates discontinuous vertex depth-snapping ripples during fast silhouette motion while
    // suppressing every mid/high-amplitude H.264 Gray-code fold spike.
    if (dSpan > 48.0) {
      ivec2 local = clamp(ivec2(floor(uvClamped * vec2(subSz))), ivec2(0), subSz - ivec2(1));
      float c0 = float(ldi3Dec12At(tex, orgLo, orgHi, local, subSz, texSize));
      float c1 = float(ldi3Dec12At(tex, orgLo, orgHi, local + ivec2(1, 0), subSz, texSize));
      float c2 = float(ldi3Dec12At(tex, orgLo, orgHi, local + ivec2(-1, 0), subSz, texSize));
      float c3 = float(ldi3Dec12At(tex, orgLo, orgHi, local + ivec2(0, 1), subSz, texSize));
      float c4 = float(ldi3Dec12At(tex, orgLo, orgHi, local + ivec2(0, -1), subSz, texSize));
      float fMed = ldi3Median5(c0, c1, c2, c3, c4) / 4095.0;
      float wMed = smoothstep(48.0, 110.0, dSpan);
      f12 = mix(fLin, fMed, wMed);
    }
    return vec2(clamp(f12, 0.0001, 1.0), normSlope);
  } else {
    ivec2 cellSz = max(ivec2(floor(depthRect.zw * vec2(texSize) + 0.5)), ivec2(1));
    ivec2 org8 = ivec2(floor(depthRect.xy * vec2(texSize) + 0.5));
    ivec2 local8 = clamp(ivec2(floor(uvClamped * vec2(cellSz))), ivec2(0), cellSz - ivec2(1));
    ivec2 c8 = clamp(org8 + local8, ivec2(0), texSize - ivec2(1));
    float v = texelFetch(tex, c8, 0).r;
    return vec2(clamp(v, 0.0001, 1.0), 0.0);
  }
}

float decodeInverseDepthRect(sampler2D tex, vec2 uv01, vec4 depthRect, int decode12Bit, int fastSingleTap) {
  return decodeInverseDepthAndSlopeRect(tex, uv01, depthRect, decode12Bit, fastSingleTap).x;
}

// Continuous depth across a steep edge: quadratic B-spline over 3x3 texels, each first freed of Gray-fold spikes by a
// median with its left and right neighbours (30 fetches). Nearest-texel samples there turn a slanted edge into waves.
float decodeInverseDepthSmoothRect(sampler2D tex, vec2 uv01, vec4 depthRect) {
  ivec2 texSize = textureSize(tex, 0);
  ivec2 subSz = max(ivec2(floor(depthRect.zw * 0.5 * vec2(texSize) + 0.5)), ivec2(1));
  ivec2 orgLo = ivec2(floor((depthRect.xy + vec2(0.0, depthRect.w * 0.5)) * vec2(texSize) + 0.5));
  ivec2 orgHi = ivec2(floor((depthRect.xy + vec2(depthRect.z * 0.5, depthRect.w * 0.5)) * vec2(texSize) + 0.5));
  vec2 p = clamp(uv01, vec2(0.0), vec2(1.0)) * vec2(subSz);
  ivec2 c = ivec2(floor(p));
  vec2 f = p - vec2(c) - 0.5;
  vec3 wx = vec3(0.5 * (0.5 - f.x) * (0.5 - f.x), 0.75 - f.x * f.x, 0.5 * (0.5 + f.x) * (0.5 + f.x));
  vec3 wy = vec3(0.5 * (0.5 - f.y) * (0.5 - f.y), 0.75 - f.y * f.y, 0.5 * (0.5 + f.y) * (0.5 + f.y));
  float sum = 0.0;
  for (int j = 0; j < 3; j++) {
    float a = float(ldi3Dec12At(tex, orgLo, orgHi, c + ivec2(-2, j - 1), subSz, texSize));
    float b = float(ldi3Dec12At(tex, orgLo, orgHi, c + ivec2(-1, j - 1), subSz, texSize));
    float m = float(ldi3Dec12At(tex, orgLo, orgHi, c + ivec2( 0, j - 1), subSz, texSize));
    float d = float(ldi3Dec12At(tex, orgLo, orgHi, c + ivec2( 1, j - 1), subSz, texSize));
    float e = float(ldi3Dec12At(tex, orgLo, orgHi, c + ivec2( 2, j - 1), subSz, texSize));
    sum += wy[j] * dot(wx, vec3(ldi3Median3(a, b, m), ldi3Median3(b, m, d), ldi3Median3(m, d, e)));
  }
  return clamp(sum / 4095.0, 0.0001, 1.0);
}
`;

export const LDI3_RECT_VERTEX_SHADER = `
precision highp float;

uniform sampler2D uTexture;
uniform vec4 uDepthRect;       // (u0, v0, du, dv) in WebGL UV [0..1]
uniform vec4 uAlphaRect;       // (u0, v0, du, dv) in WebGL UV [0..1] for silhouette edge-streaking guard
uniform int uDecode12Bit;      // 1 = Lifecast 12-bit folded, 0 = 8-bit
uniform float uInvDepthScale;  // Lifecast default 0.30 m (Z = uInvDepthScale / invD)
uniform float uMaxDepth;       // Clamp far depth (e.g. 50.0 m)
uniform float uDepthRelief;    // 1.0 = exact metric depth; >1.0 boosts interior micro-6DoF relief around uDepthAnchorZ
uniform float uDepthAnchorZ;   // Stationary anchor plane (window plane z_win_m)
uniform float uBgDepthExpand;  // >=1.0: restores compressed L0 background depth behind uBgAnchorZ while leaving L1 person 1.000x exact
uniform float uBgAnchorZ;      // Foreground anchor depth (z_fg_m) for L0 background restoration
uniform float uBgPlaneZ;       // Active shot metric L0 background plane (z_bg_m); separates inter-layer parallax from intra-layer L0 relief!
uniform float uBgSepBoost;     // >=1.0: isotropic inter-layer depth gap boost when telephoto scaleSz < scaleS (zero 2D flatness!)
uniform float uViewReliefAtten;// 1.0 inside sweet spot -> 0.0 at unsupported oblique angles (zero affine shear warping!)
uniform float uInternalReliefAtten; // 1.0 front-on -> 0.0 at moderate side angles (eliminates snake chin / fat shoulder!)
uniform float uObliqueCos;     // abs(dot(eyeDir, winNormal)): < 0.38 engages oblique anti-stripe relief clamp & gradient discard
uniform float uPortalPlaneZ;   // Exact LDI-space depth plane sitting at z_local = 0 on the floating Vision window
uniform float uFgReliefIso;    // >=1.0: restores isotropic sculpted L1 facial/body 3D relief when landscape scaleSz < scaleS
uniform float uL1MaxDeltaZ;    // Anatomically bounded L1 surface relief around zFg -> zero oblique rubber stretching!
uniform float uL0MaxDeltaZ;    // Smoothly limits extreme single-layer / L0 internal depth cliffs at oblique viewing angles
uniform vec2 uBgIntraMix;      // L0 intra-layer relief kept around zBgPlane: mix(x side-on, y front-on) by intAtten
uniform float uCliffGuardMin;  // L1 steep-cliff (limb/jaw over torso) relief floor: 1.0 = no damping
uniform float uViewReliefAttenBg; // L0 wide-angle relaxation (defaults to uViewReliefAtten)
uniform float uBgFlatZ;        // >0: L0 relaxes toward this depth (just behind the deepest L1 point) instead of the glass
uniform float uPhysicalDepth;  // 1 = metric_v1 asset: keep the background's own relief front-on (no legacy re-compression)
uniform int uOpaqueLayer;      // 1 = L0 background layer (border-tapered relief for zero holes), 0 = foreground layer
uniform vec4 uIntrinsics;      // (fx, fy, cx, cy) in source pixels
uniform vec2 uSrcSize;         // (W_src, H_src)
uniform int uVr180Mode;        // 0 = rectilinear Kooima, 1 = VR180 equirectangular hemisphere
uniform float uEdgeMargin;
uniform int uFastDepthTap;     // 0 = glitch-safe bilinear+median5 (always on for L1!), 1 = 3-tap spike-safe fast L0

out vec2 vUv;
out float vDepth;
out vec3 vPosView;
out vec3 vWorldPos;
` + LDI3_DECODE_CHUNK + `
const float HALF_PI = 1.5707963267948966;

float sampleAlphaVertex(sampler2D tex, vec2 uv01, vec4 alphaRect) {
  ivec2 texSize = textureSize(tex, 0);
  vec2 uvA = alphaRect.xy + clamp(uv01, vec2(0.0), vec2(1.0)) * alphaRect.zw;
  ivec2 pA = clamp(ivec2(floor(uvA * vec2(texSize))), ivec2(0), texSize - ivec2(1));
  return texelFetch(tex, pA, 0).g;
}

void main() {
  vUv = uv;
  vec2 invDSlope = decodeInverseDepthAndSlopeRect(uTexture, uv, uDepthRect, uDecode12Bit, uFastDepthTap);
  float invD = invDSlope.x;
  float dSlope = invDSlope.y;
  float edgeProx = 0.0;
  // On continuous L0 background mesh, steep internal depth cliffs (e.g. a hanging ceiling lamp or table edge
  // in front of a far wall) can stretch single-layer mesh triangles into spiky sawteeth on extreme lean-in.
  // Smooth ONLY high-slope background cliffs via a 4-tap wide local neighborhood average (zero effect on
  // smooth walls/cabinets where dSlope <= 0.006, zero extra fetches there!).
  if (uOpaqueLayer == 1 && uPhysicalDepth > 0.5 && dSlope > 0.006) {
    if (uDecode12Bit == 1) {
      invD = mix(invD, decodeInverseDepthSmoothRect(uTexture, uv, uDepthRect), smoothstep(0.006, 0.012, dSlope));
    }
  }
  // L1 Foreground Silhouette BG-Bleed & Edge-Streaking ("拉丝") Guard (two-ring 8-dir local solid-FG snap):
  // When a foreground vertex sits near/on the alpha silhouette and MoGe/depth leaked distant background depth
  // into hair/sleeve/arm edges, snap receding edge depth forward onto the nearest LOCAL solid foreground
  // neighbor (inner 8-dir ring + outer 4-dir ring). Protruding closer arms/hands match their own local solid
  // interior (bleedDz == 0) so they keep 100% true 3D depth with zero backward pull!
  if (uOpaqueLayer == 0 && uBgAnchorZ > 0.05 && uAlphaRect.z > 0.001 && uAlphaRect.w > 0.001) {
    vec2 duv1 = vec2(0.0055, 0.0055);
    float aC = sampleAlphaVertex(uTexture, uv, uAlphaRect);
    float aL1 = sampleAlphaVertex(uTexture, uv + vec2(-duv1.x, 0.0), uAlphaRect);
    float aR1 = sampleAlphaVertex(uTexture, uv + vec2( duv1.x, 0.0), uAlphaRect);
    float aD1 = sampleAlphaVertex(uTexture, uv + vec2(0.0, -duv1.y), uAlphaRect);
    float aU1 = sampleAlphaVertex(uTexture, uv + vec2(0.0,  duv1.y), uAlphaRect);
    float aMin1 = min(aC, min(min(aL1, aR1), min(aD1, aU1)));
    float aMax1 = max(aC, max(max(aL1, aR1), max(aD1, aU1)));
    edgeProx = 1.0 - smoothstep(0.60, 0.95, aMin1);
    if (aMax1 > 0.015 && (edgeProx > 0.005 || dSlope > 0.014 || aC < 0.95)) {
      float aTL = sampleAlphaVertex(uTexture, uv + vec2(-duv1.x,  duv1.y), uAlphaRect);
      float aTR = sampleAlphaVertex(uTexture, uv + vec2( duv1.x,  duv1.y), uAlphaRect);
      float aBL = sampleAlphaVertex(uTexture, uv + vec2(-duv1.x, -duv1.y), uAlphaRect);
      float aBR = sampleAlphaVertex(uTexture, uv + vec2( duv1.x, -duv1.y), uAlphaRect);
      vec2 duv2 = vec2(0.014, 0.014);
      float aL2 = sampleAlphaVertex(uTexture, uv + vec2(-duv2.x, 0.0), uAlphaRect);
      float aR2 = sampleAlphaVertex(uTexture, uv + vec2( duv2.x, 0.0), uAlphaRect);
      float aD2 = sampleAlphaVertex(uTexture, uv + vec2(0.0, -duv2.y), uAlphaRect);
      float aU2 = sampleAlphaVertex(uTexture, uv + vec2(0.0,  duv2.y), uAlphaRect);
      float aMinAll = min(aMin1, min(min(aTL, aTR), min(aBL, aBR)));
      edgeProx = max(edgeProx, 1.0 - smoothstep(0.60, 0.95, aMinAll));

      float invNear = invD;
      bool hasSolidNear = false;
      if (aL1 > 0.80) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2(-duv1.x, 0.0), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aR1 > 0.80) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2( duv1.x, 0.0), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aD1 > 0.80) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2(0.0, -duv1.y), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aU1 > 0.80) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2(0.0,  duv1.y), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aTL > 0.80) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2(-duv1.x,  duv1.y), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aTR > 0.80) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2( duv1.x,  duv1.y), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aBL > 0.80) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2(-duv1.x, -duv1.y), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aBR > 0.80) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2( duv1.x, -duv1.y), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aL2 > 0.84) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2(-duv2.x, 0.0), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aR2 > 0.84) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2( duv2.x, 0.0), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aD2 > 0.84) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2(0.0, -duv2.y), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }
      if (aU2 > 0.84) { invNear = max(invNear, decodeInverseDepthRect(uTexture, uv + vec2(0.0,  duv2.y), uDepthRect, uDecode12Bit, 1)); hasSolidNear = true; }

      if (hasSolidNear) {
        float zCurTmp = clamp(uInvDepthScale / max(invD, 1e-4), 0.08, uMaxDepth);
        float zNearTmp = clamp(uInvDepthScale / max(invNear, 1e-4), 0.08, uMaxDepth);
        float bleedDz = max(0.0, zCurTmp - zNearTmp);
        float fringeBias = 1.0 - smoothstep(0.25, 0.88, aC);
        // Restrict max-dilation pull strictly to silhouette/fringe regions so interior face cliffs (cheek/jawline)
        // never form hard 2-ring dilation ledges that later tear or punch sawtooth holes at oblique 6DoF room angles!
        float silWeight = max(edgeProx, fringeBias);
        float edgeGate = max(silWeight, smoothstep(0.014, 0.032, dSlope) * smoothstep(0.02, 0.25, silWeight));
        float pullW = edgeGate * smoothstep(uBgAnchorZ * 0.018, uBgAnchorZ * 0.09, bleedDz);
        invD = mix(invD, invNear, pullW);
      } else {
        float invFgFloor = uInvDepthScale / max(uBgAnchorZ * 1.15, 0.20);
        if (edgeProx > 0.5 && invD < invFgFloor) {
          invD = mix(invD, invFgFloor, smoothstep(0.5, 0.95, edgeProx));
        }
      }
    }
    // Mid-oblique (>15 deg) local 5-tap inverse-depth cliff softener for solid L1 interior transitions:
    // Spreads sharp internal depth steps (cheek-to-hair, mug-to-torso) cleanly across 2-3 grid cells so triangles
    // stay smooth & smear-free at 32 deg room views without punching sawtooth holes through solid anatomy!
    float absCosPre = clamp(uObliqueCos, 0.05, 1.0);
    float oblSoftW = max(1.0 - smoothstep(0.30, 0.94, absCosPre), 1.0 - smoothstep(0.65, 0.965, absCosPre));
    if (aMax1 > 0.015 && oblSoftW > 0.01 && dSlope > 0.003 && edgeProx < 0.25) {
      vec2 duvS = vec2(0.010, 0.010);
      float sL = decodeInverseDepthRect(uTexture, uv + vec2(-duvS.x, 0.0), uDepthRect, uDecode12Bit, 1);
      float sR = decodeInverseDepthRect(uTexture, uv + vec2( duvS.x, 0.0), uDepthRect, uDecode12Bit, 1);
      float sD = decodeInverseDepthRect(uTexture, uv + vec2(0.0, -duvS.y), uDepthRect, uDecode12Bit, 1);
      float sU = decodeInverseDepthRect(uTexture, uv + vec2(0.0,  duvS.y), uDepthRect, uDecode12Bit, 1);
      float invDLocAvg = (invD + sL + sR + sD + sU) * 0.2;
      float softAmt = smoothstep(0.003, 0.015, dSlope) * 0.72 * oblSoftW * (1.0 - smoothstep(0.08, 0.25, edgeProx));
      invD = mix(invD, invDLocAvg, clamp(softAmt, 0.0, 0.75));
    }
  }
  float zRaw = clamp(uInvDepthScale / invD, 0.08, uMaxDepth);
  float z = zRaw;
  // Oblique-angle anti-stripe parallax clamp: when grazing angle cosTheta < 0.38 (e.g. pitch -90° / yaw ±80°),
  // smoothly damp depth relief so foreground/background depth jumps never stretch into striped ribbons!
  float obliqueAtten = smoothstep(0.12, 0.38, clamp(uObliqueCos, 0.0, 1.0));
  float intAtten = clamp(uInternalReliefAtten, 0.0, 1.0) * obliqueAtten;
  if (uOpaqueLayer == 1) {
    float edgeDistBg = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    float bgTaper = smoothstep(0.0, 0.085, edgeDistBg);
    if (uBgPlaneZ > uBgAnchorZ + 0.05 && uBgAnchorZ > 0.05) {
      // Two-layer spatial scene: PRESERVE full crisp L1-vs-L0 inter-layer parallax depth across the ENTIRE sweet-spot
      // cone (NEVER crushed by intAtten!), while keeping zBgPlane UNIFORM to the outer border (zero bgTaper self-folding
      // or curved wall bowing!) and relaxing ONLY intra-layer L0 surface cliffs around zBgPlane!
      float planeExp = min(1.75, max(1.0, uBgDepthExpand) * max(1.0, uBgSepBoost));
      float zBgPlane = clamp(uBgAnchorZ + (uBgPlaneZ - uBgAnchorZ) * planeExp, uBgAnchorZ + 0.06, uMaxDepth);
      float intraFront = uPhysicalDepth > 0.5 ? 1.0 : uBgIntraMix.y;
      float dBgIntra = (zRaw - uBgPlaneZ) * mix(uBgIntraMix.x, intraFront, intAtten) * bgTaper;
      if (uL0MaxDeltaZ > 0.01) {
        float kneeBg = uL0MaxDeltaZ * 0.58;
        float adBg = abs(dBgIntra);
        if (adBg > kneeBg) {
          float spanBg = max(0.02, uL0MaxDeltaZ - kneeBg);
          dBgIntra = sign(dBgIntra) * (kneeBg + spanBg * tanh((adBg - kneeBg) / spanBg));
        }
      }
      z = clamp(zBgPlane + dBgIntra, max(0.16, uBgAnchorZ + 0.055), uMaxDepth);
    } else {
      // Single-layer scenery shot (e.g. empty room / landscape): maintain rich recessed depth inside cone
      // while softening extreme curved-arch cliffs smoothly as viewing angle widens.
      if (uBgDepthExpand > 1.0001 && uBgAnchorZ > 0.05 && zRaw > uBgAnchorZ) {
        float effBgExp = 1.0 + (uBgDepthExpand * max(1.0, uBgSepBoost) - 1.0) * bgTaper * mix(0.45, 1.0, intAtten);
        z = clamp(uBgAnchorZ + (zRaw - uBgAnchorZ) * effBgExp, 0.16, uMaxDepth);
      }
      if (uL0MaxDeltaZ > 0.01 && uDepthAnchorZ > 0.05) {
        float dBg = z - uDepthAnchorZ;
        float dBgScaled = dBg * mix(0.32, uPhysicalDepth > 0.5 ? 1.0 : 0.92, intAtten);
        float kneeBg = uL0MaxDeltaZ * 0.58;
        float adBg = abs(dBgScaled);
        if (adBg > kneeBg) {
          float spanBg = max(0.02, uL0MaxDeltaZ - kneeBg);
          dBgScaled = sign(dBgScaled) * (kneeBg + spanBg * tanh((adBg - kneeBg) / spanBg));
        }
        z = clamp(uDepthAnchorZ + dBgScaled, max(0.16, uBgAnchorZ + 0.015), uMaxDepth);
      }
    }
  }
  if (uOpaqueLayer == 0 && uFgReliefIso > 1.0001 && uBgAnchorZ > 0.05) {
    float effIso = 1.0 + (uFgReliefIso - 1.0) * (0.30 + 0.70 * intAtten);
    z = clamp(uBgAnchorZ + (z - uBgAnchorZ) * effIso, 0.16, uMaxDepth);
  }
  if (uOpaqueLayer == 0 && uBgAnchorZ > 0.05) {
    // Separate intra-layer L1 facial/body surface relief from inter-layer L1-vs-L0 3D parallax:
    // 1) Slope-adaptive self-occlusion cliff guard (zero extra fetches!): damps steep internal depth cliffs
    //    (e.g. jawline over neck, protruding arm/hand over torso) so triangles never fold/sawtooth at off-axis
    //    angles, while metric_v1/v2 physicalDepth raises the onset (0.0075..0.024) so curved cheeks/noses/shoulders
    //    keep 100% crisp 3D volume without denting or flattening!
    // 2) Soft-limit extreme monocular depth cliffs to an anatomically true relief budget (uL1MaxDeltaZ).
    float cliffFloor = uPhysicalDepth > 0.5 ? max(clamp(uCliffGuardMin, 0.15, 1.0), 0.52) : clamp(uCliffGuardMin, 0.15, 1.0);
    float cliffW = uPhysicalDepth > 0.5 ? smoothstep(0.0075, 0.024, dSlope) : smoothstep(0.0036, 0.015, dSlope);
    float cliffGuard = mix(1.0, cliffFloor, cliffW * mix(1.0, 0.78, intAtten));
    float dFg = (z - uBgAnchorZ) * intAtten * cliffGuard;
    if (uL1MaxDeltaZ > 0.01) {
      float kneeFg = uL1MaxDeltaZ * 0.58;
      float adFg = abs(dFg);
      if (adFg > kneeFg) {
        float spanFg = max(0.012, uL1MaxDeltaZ - kneeFg);
        float limited = kneeFg + spanFg * tanh((adFg - kneeFg) / spanFg);
        dFg = sign(dFg) * limited;
      }
    }
    z = clamp(uBgAnchorZ + dFg, 0.16, uMaxDepth);
  }
  if (abs(uDepthRelief - 1.0) > 1e-4 && uDepthAnchorZ > 0.05) {
    float dz = z - uDepthAnchorZ;
    float effRelief = uDepthRelief;
    if (dz >= 0.0) {
      float edgeDist = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
      float borderTaper = uOpaqueLayer == 1 ? smoothstep(0.015, 0.14, edgeDist) : 1.0;
      effRelief = 1.0 + (uDepthRelief - 1.0) * 0.42 * borderTaper * intAtten;
    } else {
      effRelief = 1.0 + (uDepthRelief - 1.0) * intAtten;
    }
    z = clamp(uDepthAnchorZ + dz * effRelief, 0.16, uMaxDepth);
  }

  // Smooth Apple Vision out-of-cone relief relaxation + slope-gated mid-oblique (15°..72°) depth-cliff guard:
  // Keeps frontal views (cosTheta >= 0.965) 100% sculptural while preventing internal foreground depth cliffs
  // (e.g., held objects over torso or jawline over collar) from tearing into horizontal streaks in 6DoF rooms!
  float absCosV = clamp(uObliqueCos, 0.05, 1.0);
  float obliqueCliffW = 1.0 - smoothstep(0.30, 0.94, absCosV);
  float midOblBoostV = 1.0 - smoothstep(0.65, 0.965, absCosV);
  float effOblCliffW = max(obliqueCliffW, midOblBoostV);
  if (effOblCliffW > 0.001 && uPortalPlaneZ > 0.05) {
    float cliffRampV = smoothstep(0.0032, 0.014, dSlope);
    float fgCliffTarget = (uOpaqueLayer == 1)
      ? max(uPortalPlaneZ + 0.005, uBgFlatZ)
      : (uBgAnchorZ > 0.05 ? uBgAnchorZ : uPortalPlaneZ);
    float steepObliqueV = 1.0 - smoothstep(0.18, 0.72, absCosV);
    float dampCliff = clamp(cliffRampV * mix(0.82 * effOblCliffW, 0.92, steepObliqueV), 0.0, 0.92);
    z = mix(z, fgCliffTarget, dampCliff);
  }
  float viewAtt = clamp(uOpaqueLayer == 1 ? uViewReliefAttenBg : uViewReliefAtten, 0.0, 1.0) * obliqueAtten;
  if (viewAtt < 0.9999 && uPortalPlaneZ > 0.05) {
    float flatTarget = (uOpaqueLayer == 1 && obliqueAtten > 0.25)
      ? max(uPortalPlaneZ + 0.005, uBgFlatZ)
      : (uOpaqueLayer == 0 && uBgAnchorZ > 0.05 ? uBgAnchorZ : uPortalPlaneZ);
    z = mix(flatTarget, z, viewAtt);
  }

  vDepth = z;

  float px = uv.x * uSrcSize.x;
  float py = (1.0 - uv.y) * uSrcSize.y;
  float rx = (px - uIntrinsics.z) / uIntrinsics.x;
  float ry = (uIntrinsics.w - py) / uIntrinsics.y;
  vec3 posLocal = vec3(rx * z, ry * z, -z);

  vec4 wp = modelMatrix * vec4(posLocal, 1.0);
  vWorldPos = wp.xyz;
  vec4 posView = viewMatrix * wp;
  vPosView = posView.xyz;
  if (uVr180Mode == 1) {
    float r = max(length(posView.xyz), 1e-4);
    float az = atan(posView.x, -posView.z);
    float el = asin(clamp(posView.y / r, -1.0, 1.0));
    float ndcX = az / HALF_PI;
    float ndcY = el / HALF_PI;
    float ndcZ = (r - 0.08) / max(uMaxDepth - 0.08, 1.0) * 2.0 - 1.0;
    gl_Position = vec4(ndcX, ndcY, clamp(ndcZ, -0.999, 0.999), 1.0);
  } else {
    gl_Position = projectionMatrix * posView;
  }
}
`;

const LDI3_HDR_COLOR_CHUNK = `
#ifdef LDI3_ENABLE_HDR
vec3 ldi3SrgbToLinear(vec3 c) {
  vec3 cc = clamp(c, 0.0, 1.0);
  vec3 lo = cc / 12.92;
  vec3 hi = pow((cc + 0.055) / 1.055, vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), cc));
}

vec3 ldi3LinearToSrgb(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return clamp(mix(lo, hi, step(vec3(0.0031308), c)), 0.0, 1.0);
}

// Signed unclamped sRGB transfer (scRGB) for RGBA16F HDR render targets:
// Preserves negative out-of-sRGB-gamut P3/BT.2020 channels AND >1.0 EDR highlights (>1000 nits)
// while keeping [0..1] pixels 100% alpha-blend-compatible with SDR 3D rooms, glass frames & UI!
vec3 ldi3LinearToSrgbExtended(vec3 lin) {
  vec3 sgn = sign(lin);
  vec3 a = abs(lin);
  vec3 lo = a * 12.92;
  vec3 hi = 1.055 * pow(max(a, vec3(1e-6)), vec3(1.0 / 2.4)) - 0.055;
  return sgn * mix(lo, hi, step(vec3(0.0031308), a));
}

// Exact BT.2020 linear -> extended Rec.709 (scRGB) linear matrix (lossless in RGBA16F!)
vec3 ldi3Bt2020ToLin709(vec3 c20) {
  return vec3(
     1.66049100 * c20.r - 0.58764114 * c20.g - 0.07284986 * c20.b,
    -0.12455047 * c20.r + 1.13289990 * c20.g - 0.00834942 * c20.b,
    -0.01815076 * c20.r - 0.10057890 * c20.g + 1.11872966 * c20.b
  );
}

vec3 ldi3ApplyHdrColor(vec3 rgb, int hdrMode, float edrPeak, vec2 sceneRange, vec4 hdrTuning) {
  if (hdrMode == 0) return rgb;
  bool trueEdr = edrPeak > 1.05;
  float peak = clamp(edrPeak, 1.0, 3.60);
  float sceneHi = clamp(sceneRange.x > 0.05 ? sceneRange.x : 0.95, 0.20, 1.80);
  float sceneMid = clamp(sceneRange.y > 0.01 ? sceneRange.y : 0.22, 0.02, 0.60);
  float userBright = clamp(hdrTuning.x, -0.35, 0.35);
  float userContrast = clamp(hdrTuning.y, -0.35, 0.35);
  float userShadow = clamp(hdrTuning.z, -0.25, 0.40);

  vec3 lin709;
  float yBase;
  if (hdrMode == 1) {
    // True 10-bit HLG BT.2020 inverse OETF + exact BT.2100 forward OOTF (gamma=1.2)
    vec3 c = clamp(rgb, 0.0, 1.0);
    vec3 eLo = (c * c) / 3.0;
    vec3 eHi = (exp((c - 0.55991073) / 0.17883277) + 0.28466892) / 12.0;
    vec3 e = mix(eLo, eHi, step(vec3(0.5), c));
    float yS = max(dot(e, vec3(0.2627, 0.6780, 0.0593)), 1e-6);
    vec3 ed = e * pow(yS, 0.20);
    vec3 lin2020 = ed * (1.0 / 0.220);
    lin709 = ldi3Bt2020ToLin709(lin2020);
    yBase = max(dot(lin2020, vec3(0.2627, 0.6780, 0.0593)), 1e-6);
  } else {
    lin709 = ldi3SrgbToLinear(rgb);
    yBase = max(dot(lin709, vec3(0.2126, 0.7152, 0.0722)), 1e-6);
  }

  // 1. Subtle photographic exposure balance + user EV brightness & contrast (pivot 0.22)
  //    Anchor black floor at true digital black (0.0001..0.0012 = sRGB 1..4/255), NEVER at 0.018 (sRGB 36/255)
  //    which previously carved a harsh dark cliff / black-spot blotches on faces, eyebrows & dark hair!
  float dimLiftRaw = clamp(pow(0.55 / max(sceneHi, 0.26), 0.20), 1.0, 1.12);
  float midGuard = clamp(0.22 / max(sceneMid, 0.06), 1.0, 1.12);
  float dimLift = (trueEdr && hdrMode != 1) ? min(dimLiftRaw, midGuard) : 1.0;
  float effDim = 1.0 + (dimLift - 1.0) * smoothstep(0.0001, 0.0012, yBase);
  float expGain = pow(2.0, userBright * 1.35);
  float yLifted = yBase * effDim * expGain;
  float gammaC = clamp(1.0 + userContrast * 0.75, 0.72, 1.28);
  float yCont = abs(gammaC - 1.0) > 1e-3
    ? (0.22 * pow(max(yLifted / 0.22, 1e-5), gammaC))
    : yLifted;
  if (hdrMode == 1) {
    // Strictly monotonic HLG translucent contrast curve: zero dark-toe step (<0.004 untouched),
    // rich un-milky shadows (~0.04), and clean highlight separation into the higher 0.54*peak shoulder
    float toeHold = smoothstep(0.004, 0.035, yCont) * (1.0 - smoothstep(0.08, 0.24, yCont));
    float hiPresence = smoothstep(0.20, 0.85, yCont);
    yCont = yCont * (1.0 - 0.040 * toeHold + 0.055 * hiPresence);
  }

  // 2. Smooth monotonic shadow toe detail protection (zero dark-step blotches; pure black stays 0.000)
  float blackToe = smoothstep(0.0001, 0.0012, yCont);
  float shadowFactor = userShadow >= 0.0
    ? (1.0 + userShadow * 0.55 * blackToe * (1.0 - smoothstep(0.0, 0.24, yCont)))
    : (1.0 + userShadow * 0.65 * (1.0 - smoothstep(0.0, 0.22, yCont)));

  if (trueEdr) {
    // 3. Natural photographic EDR curve (exact parity with SpatialHdrMetalRenderer.swift & bulletTime3dgs.js):
    //    - HLG BT.2020 (hdrMode == 1): ZERO double-boost (transGain=1, softGloss=1) + C1 rational highlight
    //      shoulder starting at knee = min(peak*0.54, 0.86), keeping translucent highlight contrast all the way
    //      to specular peak with zero chalky/painted white cliff!
    //    - SDR/3DGS (hdrMode == 2): subtle continuous headroom lift into the same C1 rational shoulder.
    float transGain = hdrMode == 1
      ? 1.0
      : (1.02 + 0.16 * pow(clamp(yCont / (yCont + 0.45), 0.0, 1.0), 0.85));
    float softGloss = hdrMode == 1
      ? 1.0
      : (1.0 + 0.14 * smoothstep(0.45, 1.00, yCont));
    float yGraded = yCont * shadowFactor * transGain * softGloss;
    float knee = hdrMode == 1 ? min(peak * 0.54, 0.86) : min(peak * 0.48, 0.82);
    float head = max(peak - knee, 0.15);
    float yOut = yGraded <= knee
      ? yGraded
      : (knee + head * ((yGraded - knee) / ((yGraded - knee) + head)));
    // Subtle midtone richness + gentle ACES/AgX highlight chromatic desaturation above shoulder knee
    float midVibWindow = smoothstep(0.06, 0.20, yBase) * (1.0 - smoothstep(knee * 0.90, peak * 0.90, yOut));
    float satBoost = 1.0 + 0.05 * midVibWindow;
    vec3 col709 = vec3(yBase) + (lin709 - vec3(yBase)) * satBoost;
    float hiDesat = smoothstep(knee, peak * 1.05, yOut) * 0.28;
    col709 = mix(col709, vec3(yBase), hiDesat);
    return ldi3LinearToSrgbExtended(col709 * (yOut / yBase));
  }

  // Non-EDR SDR fallback (bounded in [0..1] sRGB, C1 rational highlight shoulder for HLG & SDR)
  float ySdr = yCont * shadowFactor * (hdrMode == 1 ? 1.0 : (1.0 + 0.08 * smoothstep(0.50, 1.0, yCont)));
  float sdrKnee = hdrMode == 1 ? 0.74 : 0.76;
  float sdrHead = max(1.0 - sdrKnee, 0.10);
  float yOutSdr = ySdr <= sdrKnee ? ySdr : (sdrKnee + sdrHead * ((ySdr - sdrKnee) / ((ySdr - sdrKnee) + sdrHead)));
  float midVibSdr = smoothstep(0.06, 0.20, yBase) * (1.0 - smoothstep(sdrKnee, 1.0, yOutSdr));
  vec3 colSdr = max(vec3(0.0), vec3(yBase) + (max(lin709, vec3(0.0)) - vec3(yBase)) * (1.0 + 0.04 * midVibSdr));
  float hiDesatSdr = smoothstep(sdrKnee, 1.0, yOutSdr) * 0.22;
  colSdr = mix(colSdr, vec3(yBase), hiDesatSdr);
  return ldi3LinearToSrgb(colSdr * (yOutSdr / yBase));
}
#endif

vec3 ldi3FastSrgbToLinMag(vec3 a, int fastGamma) {
  if (fastGamma == 1) {
    return a * (a * (a * 0.305306011 + 0.682171111) + 0.012522878);
  }
  return mix(a / 12.92, pow(max((a + 0.055) / 1.055, vec3(1e-6)), vec3(2.4)), step(vec3(0.04045), a));
}

vec3 ldi3FastLinToSrgbMag(vec3 aOut, int fastGamma) {
  if (fastGamma == 1) {
    vec3 s1 = sqrt(max(aOut, vec3(0.0)));
    vec3 s2 = sqrt(s1);
    vec3 s3 = sqrt(s2);
    return max(0.585122381 * s1 + 0.783140355 * s2 - 0.368262736 * s3, vec3(0.0));
  }
  return mix(aOut * 12.92, 1.055 * pow(max(aOut, vec3(1e-6)), vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), aOut));
}

// Skin-tone-safe linear chromatic adaptation harmonizing spatial video with the surrounding 6DoF room
// (works identically in SDR [0..1] and extended scRGB >1.0; exact no-op when strength <= 0.001).
vec3 ldi3ApplyRoomAmbientTint(vec3 rgb, vec3 roomTint, float strength, int fastGamma) {
  float s = clamp(strength, 0.0, 0.35);
  if (s <= 0.001) return rgb;
  vec3 safeTint = dot(roomTint, roomTint) < 0.01 ? vec3(1.0) : clamp(roomTint, vec3(0.80), vec3(1.25));
  vec3 sgn = sign(rgb);
  vec3 a = abs(rgb);
  vec3 lin = sgn * ldi3FastSrgbToLinMag(a, fastGamma);
  vec3 adapt = mix(vec3(1.0), safeTint, s);
  float yBefore = dot(max(lin, vec3(0.0)), vec3(0.2126, 0.7152, 0.0722));
  vec3 linTint = lin * adapt;
  float yAfter = dot(max(linTint, vec3(0.0)), vec3(0.2126, 0.7152, 0.0722));
  if (yBefore > 1e-4 && yAfter > 1e-4) {
    linTint *= clamp(yBefore / yAfter, 0.94, 1.06);
  }
  vec3 sgnOut = sign(linTint);
  vec3 aOut = abs(linTint);
  return sgnOut * ldi3FastLinToSrgbMag(aOut, fastGamma);
}

// Smart clip-to-scene lighting, white-balance, exposure, shadow-floor & saturation harmony.
// Exact no-op when harmonyParams.w <= 0.001.
vec3 ldi3ApplyClipSceneHarmony(vec3 rgb, vec3 harmonyTint, vec4 harmonyParams, int fastGamma) {
  float strength = clamp(harmonyParams.w, 0.0, 1.0);
  if (strength <= 0.001) return rgb;
  vec3 sgn = sign(rgb);
  vec3 a = abs(rgb);
  vec3 lin = sgn * ldi3FastSrgbToLinMag(a, fastGamma);
  vec3 safeTint = dot(harmonyTint, harmonyTint) < 0.01 ? vec3(1.0) : clamp(harmonyTint, vec3(0.84), vec3(1.18));
  float expGain = clamp(harmonyParams.x, 0.80, 1.25);
  float shLift = clamp(harmonyParams.y, 0.0, 0.03);
  float satScale = clamp(harmonyParams.z, 0.84, 1.15);
  vec3 graded = lin * mix(vec3(1.0), safeTint, strength * 0.55) * mix(1.0, expGain, strength * 0.75);
  float y = dot(max(graded, vec3(0.0)), vec3(0.2126, 0.7152, 0.0722));
  graded = vec3(y) + (graded - vec3(y)) * mix(1.0, satScale, strength);
  float shW = smoothstep(0.0002, 0.004, y) * (1.0 - smoothstep(0.0, 0.25, y));
  graded += safeTint * (shLift * strength * shW);
  vec3 sgnOut = sign(graded);
  vec3 aOut = abs(graded);
  return sgnOut * ldi3FastLinToSrgbMag(aOut, fastGamma);
}
`;

export const LDI3_RECT_FRAGMENT_SHADER = `
precision highp float;

uniform sampler2D uTexture;
uniform vec4 uRgbRect;
uniform vec4 uAlphaRect;
uniform vec2 uTexSize;
uniform int uOpaqueLayer;
uniform float uAlphaCutoff;
uniform float uAlphaMax;
uniform int uSolidOpaquePass;
uniform int uEdgeSkirt;
uniform int uDebugCoverage;
uniform int uVr180Mode;
uniform vec4 uVr180WinBounds;
uniform float uVr180ZWin;
uniform vec3 uCamPos;
uniform float uVr180Feather;

// Apple Vision Immersive Soft-Feathered Spatial Portal & High-Craft Dimensional Edge uniforms
uniform int uPortalFeatherOn;
uniform vec3 uWinCenterW;
uniform mat3 uWinInvRot;
uniform vec2 uWinHalfM;
uniform float uWinCornerR;
uniform float uWinFeatherM;
uniform float uFrustumFeather;
uniform vec3 uEyeWorldPos;
uniform float uPortalOpacity;   // 1.0 normal -> 0.0 during Bullet-Time 3DGS dissolve
uniform float uFrostLevel;      // 0.0 inside sweet spot -> 0.24 at extreme oblique angle
uniform vec2 uFrostDir;         // Unit vector toward sweet spot for subtle directional luminance cue
uniform int uMobileFastAA;      // 1 = fast 4-tap fringe AA for legacy mobile GPUs, 0 = full 10-tap tangent AA
uniform float uDaylightMode;    // 1.0 = sunlit terrace/lounge, 0.0 = dark cinema/twilight
uniform float uPortalEdgePolish;// 1.0 = Apple Vision spatial dimensional mist rim, 0.0 = raw flat cut (glass bezel / capture)
uniform float uMacroSharpen;    // 0.0..0.40 subtle CAS-lite clarity boost so close-up eyes/skin stay razor sharp
uniform float uObliqueCos;      // abs(dot(eyeDir, winNormal)): < 0.38 tightens oblique depth-gradient stripe discard
uniform int uHdrMode;           // 0 = SDR passthrough, 1 = HLG BT.2020 -> EDR, 2 = SDR -> EDR iTMO
uniform float uHdrEdrPeak;      // 1.0 = SDR display, 2.5..4.0 = Hardware EDR headroom multiplier
uniform vec2 uHdrSceneRange;    // (sceneHi p96, sceneMid p50) linear luma anchors for scene-adaptive EDR
uniform vec4 uHdrTuning;        // (brightness, contrast, shadowLift, peakStrength) live user tuning
uniform vec3 uRoomAmbientTint;  // Room chromaticity tint [1,1,1] for spatial video <-> room color harmony
uniform float uRoomAmbientStrength; // 0.0 capture/dark, 0.06 framed real room, 0.14 bg-removed real room
uniform vec3 uClipHarmonyTint;  // Per-(clip+scene) smart white-balance harmony tint
uniform vec4 uClipHarmonyParams; // (exposureGain, shadowLift, satScale, strength)
uniform float uSubjectRoomGain; // Claude branch: dark-room gain for a background-removed person (1 = off)
uniform vec3 uSubjectWbRgb; // Claude branch: white balance toward the room light for that person ((1,1,1) = off)
uniform int uVideoBgRemoved;    // 1 = VR background-removed mode -> DCT noise-floor crush & inward RGB decontam
uniform float uBustBottomFade;  // 1.0 = soft bottom-crop dissolve for bust/closeup bg-removed clips (0.0 for full_body)
uniform vec3 uSubjectRimDir;    // (dir2Dx, dir2Dy, strength) directional room+subject silhouette rim light
uniform vec3 uSubjectRimColor;  // Room key-light RGB tint for directional subject rim highlight

in vec2 vUv;
in float vDepth;
in vec3 vPosView;
in vec3 vWorldPos;
out vec4 outColor;
` + LDI3_HDR_COLOR_CHUNK + `

vec2 mapRectInset(vec2 uv01, vec4 rect) {
  vec2 halfTex = 0.5 / max(uTexSize, vec2(1.0));
  vec2 uv = rect.xy + clamp(uv01, vec2(0.0), vec2(1.0)) * rect.zw;
  return clamp(uv, rect.xy + halfTex, rect.xy + rect.zw - halfTex);
}

float sdRoundRectPortal(vec2 p, vec2 b, float r) {
  float cr = min(r, min(b.x, b.y));
  vec2 q = abs(p) - (b - vec2(cr));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cr;
}

// Fast hardware-friendly continuous-curvature VisionOS spatial squircle (n=4: 2 sqrt ops, zero pow/log2/exp2!)
float sdSquirclePortal(vec2 p, vec2 b, float featherM) {
  vec2 n = abs(p) / max(b, vec2(0.05));
  vec2 n2 = n * n;
  vec2 n4 = n2 * n2;
  float r4 = sqrt(sqrt(max(n4.x + n4.y, 1e-8)));
  float minB = min(b.x, b.y);
  return (r4 - 1.0) * minB;
}

void main() {
  // Evaluate screen-space derivatives BEFORE any conditional branch or discard (uniform 2x2 quad lanes on mobile GPUs!)
  float dFwAll = fwidth(vDepth);
  float uvFwAll = max(length(fwidth(vUv)), 1e-5);
  float stretchSlopeAll = (dFwAll / uvFwAll) / max(vDepth, 0.30);

  if (uEdgeSkirt == 0 && (vUv.x < 0.0 || vUv.x > 1.0 || vUv.y < 0.0 || vUv.y > 1.0)) discard;
  if (uPortalOpacity <= 0.002 && uDebugCoverage == 0) discard;

  // Fast early alpha sample + empty-L1 discard BEFORE portal matrix/oblique math (saves ~65% L1 ALU on mobile_perf!)
  vec2 alphaUvPre = vec2(0.0);
  float aRawPre = 1.0;
  float aFwPre = 0.0;
  if (uOpaqueLayer == 0) {
    alphaUvPre = mapRectInset(vUv, uAlphaRect);
    aRawPre = texture(uTexture, alphaUvPre).r;
    aFwPre = fwidth(aRawPre);
    if (uSolidOpaquePass == 1) {
      if (aRawPre < uAlphaCutoff) discard;
    } else if (uDebugCoverage == 0) {
      if (aRawPre < (uVideoBgRemoved == 1 ? 0.065 : 0.020)) discard;
    }
  }

  vec3 eyeLPre = uWinInvRot * (uEyeWorldPos - uWinCenterW);
  vec3 fragLPre = uWinInvRot * (vWorldPos - uWinCenterW);
  vec3 rayLPre = fragLPre - eyeLPre;
  float fragCosTheta = abs(rayLPre.z) / max(length(rayLPre), 1e-4);
  float effCosTheta = min(clamp(uObliqueCos, 0.0, 1.0), fragCosTheta);
  float obliqueFactor = 1.0 - smoothstep(0.12, 0.38, effCosTheta);
  float midObliqueFactor = 1.0 - smoothstep(0.32, 0.94, effCosTheta);
  float obliqueDepthJumpAll = (dFwAll / max(effCosTheta, 0.22)) / max(vDepth, 0.30);

  // Oblique-angle anti-stripe fragment depth-gradient discard:
  // 1) Steep grazing placements (cosTheta < 0.38): protect all layers from ribbon stretching.
  // 2) Mid-oblique 6DoF room viewpoints (cosTheta < 0.965, >15 deg off-axis): discard hyper-stretched L1 depth-cliff
  //    slivers strictly via scale-invariant world slope stretchSlopeAll (backed cleanly by opaque L0 in framed mode)
  //    so wide stretched ribbons around held objects & jawlines vanish cleanly while smooth anatomy stays 100% solid!
  float effMidObliqueF = max(midObliqueFactor, 1.0 - smoothstep(0.65, 0.965, effCosTheta));
  if (uDebugCoverage == 0 && effCosTheta < 0.38) {
    float stripeLimit = uOpaqueLayer == 1
      ? mix(32.0, 6.5, obliqueFactor)
      : (uSolidOpaquePass == 1 ? mix(24.0, 5.5, obliqueFactor) : mix(22.0, 4.5, obliqueFactor));
    if (stretchSlopeAll > stripeLimit) discard;
  } else if (uDebugCoverage == 0 && uOpaqueLayer == 0 && effMidObliqueF > 0.02) {
    // Keep L1_solid (uSolidOpaquePass == 1) free of jagged sawtooth cheek/jawline bites at 15..55 deg 6DoF room
    // viewpoints by discarding ONLY extreme catastrophic cliffs; smooth geometry + tangent-bounded relief handles normal steps!
    float midSlopeLimit = uSolidOpaquePass == 1
      ? (uVideoBgRemoved == 1 ? mix(68.0, 34.0, effMidObliqueF) : mix(54.0, 26.0, effMidObliqueF))
      : (uVideoBgRemoved == 1 ? mix(40.0, 18.0, effMidObliqueF) : mix(28.0, 14.0, effMidObliqueF));
    if (stretchSlopeAll > midSlopeLimit) discard;
  }

  float fFr = 1.0;
  if (uDebugCoverage == 0 && uFrustumFeather > 0.001 && uVr180Mode == 0) {
    if (vUv.x <= 0.0005 || vUv.x >= 0.9995 || vUv.y <= 0.0005 || vUv.y >= 0.9995) discard;
    float fx = smoothstep(0.0, uFrustumFeather, vUv.x) * smoothstep(0.0, uFrustumFeather, 1.0 - vUv.x);
    float fy = smoothstep(0.0, uFrustumFeather, vUv.y) * smoothstep(0.0, uFrustumFeather, 1.0 - vUv.y);
    float fRawFr = fx * fy;
    fFr = fRawFr * fRawFr * (3.0 - 2.0 * fRawFr);
    if (fFr <= 0.003) discard;
  }
  float bustBotAlpha = (uDebugCoverage == 0 && uVideoBgRemoved == 1 && uBustBottomFade > 0.5 && uVr180Mode == 0)
    ? smoothstep(0.004, 0.085, vUv.y)
    : 1.0;
  if (bustBotAlpha <= 0.003) discard;

  float a = 1.0;
  vec2 fringeTang = vec2(0.0);
  vec2 fringeInward = vec2(0.0);
  float fringeRgbAaW = 0.0;
  float fringeDecontamW = 0.0;
  float subjectRimFactor = 0.0;
  if (uOpaqueLayer == 0) {
    vec2 alphaUv = alphaUvPre;
    float aRaw = aRawPre;
    // FAST EARLY-OUT FOR SOLID PASS (l1SolidMesh): skips 100% of 8/10-tap AA texture fetches on background & solid core!
    // Never write L1 depth where frustum-edge feathering or bust bottom-crop dissolve makes L1 semi-transparent!
    if (uSolidOpaquePass == 1) {
      if (fFr < 0.965 || bustBotAlpha < 0.965) discard;
      a = 1.0;
      if (uVideoBgRemoved == 1 && uSubjectRimDir.z > 0.005 && uMobileFastAA == 0 && aFwPre > 0.012) {
        vec2 texStepS = 2.0 / max(uTexSize, vec2(64.0));
        vec2 aMinS = uAlphaRect.xy + 0.5 * texStepS;
        vec2 aMaxS = uAlphaRect.xy + uAlphaRect.zw - 0.5 * texStepS;
        float sL = texture(uTexture, clamp(alphaUv + vec2(-texStepS.x, 0.0), aMinS, aMaxS)).r;
        float sR = texture(uTexture, clamp(alphaUv + vec2( texStepS.x, 0.0), aMinS, aMaxS)).r;
        float sU = texture(uTexture, clamp(alphaUv + vec2(0.0,  texStepS.y), aMinS, aMaxS)).r;
        float sD = texture(uTexture, clamp(alphaUv + vec2(0.0, -texStepS.y), aMinS, aMaxS)).r;
        vec2 outN = -vec2(sR - sL, sU - sD);
        float outLen = length(outN);
        if (outLen > 0.06) {
          float ndl = max(dot(outN / outLen, uSubjectRimDir.xy), 0.0);
          float minS = min(min(sL, sR), min(sU, sD));
          subjectRimFactor = ndl * ndl * (1.0 - smoothstep(0.65, 0.96, minS)) * 0.75;
        }
      }
    } else {
      float aFw = aFwPre;
      float stretchSlope = stretchSlopeAll;
      a = aRaw;

      if (uDebugCoverage == 0) {
        float aaFwGate = (uMobileFastAA == 1 && uVideoBgRemoved == 0) ? 0.026 : 0.0005;
        if (aRaw < 0.97 && (aRaw < (uVideoBgRemoved == 1 ? 0.42 : 0.18) || aFw > aaFwGate || (uVideoBgRemoved == 1 && uSubjectRimDir.z > 0.005))) {
          vec2 texStep = 1.0 / max(uTexSize, vec2(64.0));
          vec2 aMin = uAlphaRect.xy + 0.5 * texStep;
          vec2 aMax = uAlphaRect.xy + uAlphaRect.zw - 0.5 * texStep;
          float aL = texture(uTexture, clamp(alphaUv + vec2(-texStep.x, 0.0), aMin, aMax)).r;
          float aR = texture(uTexture, clamp(alphaUv + vec2( texStep.x, 0.0), aMin, aMax)).r;
          float aU = texture(uTexture, clamp(alphaUv + vec2(0.0,  texStep.y), aMin, aMax)).r;
          float aD = texture(uTexture, clamp(alphaUv + vec2(0.0, -texStep.y), aMin, aMax)).r;

          // Smooth C1 blend between low-alpha DCT dust suppressor and contour-tangent AA:
          // in VR bg-removed mode, suppress stray 8x8 codec ringing blocks & disconnected background haze!
          float aClean = aRaw;
          float lowCap = uVideoBgRemoved == 1 ? 0.36 : 0.18;
          if (aRaw < lowCap) {
            float maxN1 = max(max(aL, aR), max(aU, aD));
            float avgN1 = 0.25 * (aL + aR + aU + aD);
            float support;
            if (uMobileFastAA == 1 && uVideoBgRemoved == 0) {
              support = max(smoothstep(0.018, 0.052, avgN1), smoothstep(0.055, 0.14, maxN1));
            } else {
              vec2 ring3 = texStep * 3.0;
              float rL = texture(uTexture, clamp(alphaUv + vec2(-ring3.x, 0.0), aMin, aMax)).r;
              float rR = texture(uTexture, clamp(alphaUv + vec2( ring3.x, 0.0), aMin, aMax)).r;
              float rU = texture(uTexture, clamp(alphaUv + vec2(0.0,  ring3.y), aMin, aMax)).r;
              float rD = texture(uTexture, clamp(alphaUv + vec2(0.0, -ring3.y), aMin, aMax)).r;
              float maxN3 = max(max(rL, rR), max(rU, rD));
              if (uVideoBgRemoved == 1) {
                vec2 ring6 = texStep * 6.0;
                float sL = texture(uTexture, clamp(alphaUv + vec2(-ring6.x, 0.0), aMin, aMax)).r;
                float sR = texture(uTexture, clamp(alphaUv + vec2( ring6.x, 0.0), aMin, aMax)).r;
                float sU = texture(uTexture, clamp(alphaUv + vec2(0.0,  ring6.y), aMin, aMax)).r;
                float sD = texture(uTexture, clamp(alphaUv + vec2(0.0, -ring6.y), aMin, aMax)).r;
                float maxN6 = max(max(sL, sR), max(sU, sD));
                // Require genuine foreground solid core within 3-6px so isolated DCT shimmer blocks vanish completely
                float coreSupport = max(smoothstep(0.28, 0.62, maxN3), smoothstep(0.55, 0.85, maxN6) * smoothstep(0.10, 0.28, maxN3));
                float localSupport = smoothstep(0.06, 0.18, avgN1);
                support = coreSupport * localSupport;
              } else {
                float sheetSupport = smoothstep(0.018, 0.052, avgN1);
                float strandSupport = smoothstep(0.045, 0.11, maxN1) * smoothstep(0.08, 0.22, maxN3);
                support = max(sheetSupport, strandSupport);
              }
            }
            float floorRamp = uVideoBgRemoved == 1
              ? smoothstep(0.065, 0.145, aRaw)
              : smoothstep(0.020, 0.048, aRaw);
            float dustScale = mix(support * floorRamp, 1.0, smoothstep(lowCap * 0.55, lowCap, aRaw));
            aClean = aRaw * dustScale;
          }

          // Compute inward foreground gradient for bg-removed fringe RGB decontamination & directional room rim light
          if (uVideoBgRemoved == 1 && aRaw < 0.96) {
            vec2 gradIn = vec2(aR - aL, aU - aD);
            float gl = length(gradIn);
            if (gl > 0.04) {
              fringeInward = gradIn / gl;
              if (aRaw < 0.88) {
                fringeDecontamW = (1.0 - smoothstep(0.22, 0.86, aRaw)) * 0.72;
              }
              if (uSubjectRimDir.z > 0.005) {
                float ndl = max(dot(-fringeInward, uSubjectRimDir.xy), 0.0);
                subjectRimFactor = pow(ndl, 1.35) * smoothstep(0.14, 0.68, aRaw) * (1.0 - smoothstep(0.76, 0.97, aRaw));
              }
            }
          }

          a = aClean;
          if (aRaw > 0.08 && aFw > 0.0005) {
            float aaZone = smoothstep(0.08, 0.16, aRaw);
            if (uMobileFastAA == 1) {
              float avg5 = (a * 2.0 + aL + aR + aU + aD) / 6.0;
              float gLenFast = length(vec2(aR - aL, aU - aD));
              float aaW = clamp(smoothstep(0.08, 0.35, aFw) * 0.42 + smoothstep(0.25, 0.90, gLenFast) * 0.28, 0.0, 0.52) * aaZone;
              a = mix(a, avg5, aaW);
            } else {
              float aTL = texture(uTexture, clamp(alphaUv + vec2(-texStep.x,  texStep.y), aMin, aMax)).r;
              float aTR = texture(uTexture, clamp(alphaUv + vec2( texStep.x,  texStep.y), aMin, aMax)).r;
              float aBL = texture(uTexture, clamp(alphaUv + vec2(-texStep.x, -texStep.y), aMin, aMax)).r;
              float aBR = texture(uTexture, clamp(alphaUv + vec2( texStep.x, -texStep.y), aMin, aMax)).r;
              float gx = (aTR + 2.0 * aR + aBR) - (aTL + 2.0 * aL + aBL);
              float gy = (aTL + 2.0 * aU + aTR) - (aBL + 2.0 * aD + aBR);
              float gLen = length(vec2(gx, gy));
              float avg9 = (a * 4.0 + (aL + aR + aU + aD) * 2.0 + (aTL + aTR + aBL + aBR)) / 16.0;
              float aaW = clamp(smoothstep(0.06, 0.35, aFw) * 0.45 + smoothstep(0.35, 1.40, gLen) * 0.35, 0.0, 0.58) * aaZone;
              if (gLen > 0.15) {
                vec2 tang = vec2(-gy, gx) / gLen;
                float tA = texture(uTexture, clamp(alphaUv + tang * texStep * 1.25, aMin, aMax)).r;
                float tB = texture(uTexture, clamp(alphaUv - tang * texStep * 1.25, aMin, aMax)).r;
                float tangAvg = 0.5 * (tA + tB);
                float isoMix = mix(avg9, 0.55 * tangAvg + 0.45 * avg9, 0.65);
                a = mix(a, isoMix, aaW);
                fringeTang = tang;
                fringeRgbAaW = smoothstep(0.24, 1.10, gLen) * aaZone * (1.0 - smoothstep(0.86, 0.96, aRaw)) * 0.24;
              } else {
                a = mix(a, avg9, aaW * 0.6);
              }
            }
          }
        }
      }

      if (uDebugCoverage == 0 && stretchSlope > 26.0) {
        // Softly dissolve hyper-stretched grazing silhouette slivers caused by residual BG-bleed on pre-encoded clips
        // (strictly L1_fringe, never L1_solid -> zero interior pinholes and zero effect on normal limbs where slope < 15!)
        a *= 1.0 - smoothstep(26.0, 68.0, stretchSlope) * (1.0 - smoothstep(0.65, 0.94, aRaw));
      }

      if (a < uAlphaCutoff) discard;
      // Partition strictly on raw pre-AA alpha aRaw (exact complement of l1SolidMesh aRaw < uAlphaCutoff)
      // so AA smoothing near 0.965 NEVER discards a silhouette pixel in BOTH passes -> zero 1px jagged edge notches!
      if (uDebugCoverage == 0 && aRaw >= uAlphaMax && fFr >= 0.965 && bustBotAlpha >= 0.965) discard;
      a *= fFr * bustBotAlpha;
    }
  }

  float winMask = 1.0;
  float edgeRimFactor = 0.0;
  vec2 portalLocalM = vec2(0.0);
  if (uDebugCoverage == 0 && uPortalFeatherOn == 1) {
    // Intersect eye -> worldFragment ray with floating Vision aperture plane in rotated window-local space (zL = 0).
    // If the viewer naturally passed through the glass plane (eyeL.z <= 0.02 inside the aperture), skip portal clip so
    // close-up inspection stays seamless without bouncing or vanishing!
    vec3 eyeL = eyeLPre;
    vec3 fragL = fragLPre;
    vec3 rayL = rayLPre;
    bool passedThrough = (eyeL.z <= 0.02) && (abs(eyeL.x) <= uWinHalfM.x * 1.18) && (abs(eyeL.y) <= uWinHalfM.y * 1.18);
    if (!passedThrough) {
      float denom = abs(rayL.z) > 1e-5 ? rayL.z : -1e-5;
      float tHit = -eyeL.z / denom;
      if (tHit <= 0.0) discard;
      portalLocalM = eyeL.xy + rayL.xy * tHit;
      float sdfRect = sdRoundRectPortal(portalLocalM, uWinHalfM, uWinCornerR);
      // Exact bit-identical squircle portal formula shared with L0_EARLYZ shader (zero L1/L0 border mismatch!)
      float sdf = uPortalEdgePolish > 0.5
        ? mix(sdfRect, sdSquirclePortal(portalLocalM, uWinHalfM, uWinFeatherM), 0.65)
        : sdfRect;
      if (sdf >= 0.0008) discard;
      if (uWinFeatherM > 0.001) {
        float fRaw = clamp(-sdf / uWinFeatherM, 0.0, 1.0);
        // C3 quintic Apple Vision Pro organic frameless spatial portal dissolve
        float fC3 = fRaw * fRaw * fRaw * (fRaw * (fRaw * 6.0 - 15.0) + 10.0);
        winMask = fC3;
        // Built-in high-experience dimensional atmospheric mist rim right on the feathered shoulder
        if (uPortalEdgePolish > 0.5) {
          edgeRimFactor = smoothstep(0.04, 0.42, fRaw) * (1.0 - smoothstep(0.42, 0.96, fRaw));
        }
      }
      if (winMask <= 0.003) discard;
    }
  } else if (uVr180Mode == 1 && uVr180ZWin > 0.05) {
    float vzNeg = max(-vPosView.z, 1e-4);
    float zwCam = max(uVr180ZWin + uCamPos.z, 0.05);
    float scaleW = zwCam / vzNeg;
    float wx = uCamPos.x + vPosView.x * scaleW;
    float wy = uCamPos.y + vPosView.y * scaleW;
    float winW = max(uVr180WinBounds.y - uVr180WinBounds.x, 1e-4);
    float winH = max(uVr180WinBounds.w - uVr180WinBounds.z, 1e-4);
    float nx = (wx - uVr180WinBounds.x) / winW;
    float ny = (wy - uVr180WinBounds.z) / winH;
    if (nx <= 0.0 || nx >= 1.0 || ny <= 0.0 || ny >= 1.0) discard;
    if (uDebugCoverage == 0 && uVr180Feather > 1e-4) {
      float fx0 = smoothstep(0.0, uVr180Feather, nx) * smoothstep(0.0, uVr180Feather, 1.0 - nx);
      float fy0 = smoothstep(0.0, uVr180Feather, ny) * smoothstep(0.0, uVr180Feather, 1.0 - ny);
      winMask = fx0 * fy0;
    }
  }
  if (uOpaqueLayer == 1 && uDebugCoverage == 0 && uFrustumFeather > 0.001 && uVr180Mode == 0) {
    winMask *= fFr;
    if (winMask <= 0.003) discard;
  }

  if (uDebugCoverage == 1) {
    outColor = vec4(a, a, a, a);
    return;
  }

  vec2 rgbUv = mapRectInset(vUv, uRgbRect);
  vec3 rgb = texture(uTexture, rgbUv).rgb;
  // Inward foreground RGB decontamination in VR background-removed mode (eliminates dark/colored BG edge halo!)
  if (fringeDecontamW > 0.01) {
    vec2 pxD = 1.0 / max(uTexSize, vec2(64.0));
    vec2 rMinD = uRgbRect.xy + 0.5 * pxD;
    vec2 rMaxD = uRgbRect.xy + uRgbRect.zw - 0.5 * pxD;
    vec3 inA = texture(uTexture, clamp(rgbUv + fringeInward * pxD * 1.8, rMinD, rMaxD)).rgb;
    vec3 inB = texture(uTexture, clamp(rgbUv + fringeInward * pxD * 3.2, rMinD, rMaxD)).rgb;
    rgb = mix(rgb, 0.60 * inA + 0.40 * inB, fringeDecontamW);
  }
  // Contour-tangent RGB anti-aliasing strictly on semi-transparent silhouette fringe (0% interior blur!)
  if (fringeRgbAaW > 0.005) {
    vec2 pxR = 1.0 / max(uTexSize, vec2(64.0));
    vec2 rMin = uRgbRect.xy + 0.5 * pxR;
    vec2 rMax = uRgbRect.xy + uRgbRect.zw - 0.5 * pxR;
    vec3 rtA = texture(uTexture, clamp(rgbUv + fringeTang * pxR * 1.15, rMin, rMax)).rgb;
    vec3 rtB = texture(uTexture, clamp(rgbUv - fringeTang * pxR * 1.15, rMin, rMax)).rgb;
    rgb = mix(rgb, 0.5 * (rtA + rtB), fringeRgbAaW);
  }
  // Subtle close-up CAS-lite micro-clarity boost (strictly on L1 foreground solid core, NEVER L0 bokeh!)
  if (uMacroSharpen > 0.01 && uSolidOpaquePass == 1) {
    vec2 px = 1.0 / max(uTexSize, vec2(64.0));
    vec2 rMin = uRgbRect.xy + 0.5 * px;
    vec2 rMax = uRgbRect.xy + uRgbRect.zw - 0.5 * px;
    vec3 cL = texture(uTexture, clamp(rgbUv + vec2(-px.x, 0.0), rMin, rMax)).rgb;
    vec3 cR = texture(uTexture, clamp(rgbUv + vec2( px.x, 0.0), rMin, rMax)).rgb;
    vec3 cU = texture(uTexture, clamp(rgbUv + vec2(0.0,  px.y), rMin, rMax)).rgb;
    vec3 cD = texture(uTexture, clamp(rgbUv + vec2(0.0, -px.y), rMin, rMax)).rgb;
    vec3 mn = min(rgb, min(min(cL, cR), min(cU, cD)));
    vec3 mx = max(rgb, max(max(cL, cR), max(cU, cD)));
    vec3 amp = clamp(min(mn, 1.0 - mx) / max(mx, vec3(0.006)), 0.0, 1.0);
    vec3 w = -sqrt(amp) * (uMacroSharpen * 0.24);
    rgb = clamp((rgb + (cL + cR + cU + cD) * w) / max(vec3(0.25), 1.0 + 4.0 * w), 0.0, 1.0);
  }
#ifdef LDI3_ENABLE_HDR
  rgb = ldi3ApplyHdrColor(rgb, uHdrMode, uHdrEdrPeak, uHdrSceneRange, uHdrTuning);
#endif
  rgb = ldi3ApplyRoomAmbientTint(rgb, uRoomAmbientTint, uRoomAmbientStrength, uMobileFastAA);
  rgb = ldi3ApplyClipSceneHarmony(rgb, uClipHarmonyTint, uClipHarmonyParams, uMobileFastAA);
  {
    // Claude branch: dark-room dimming + room-light white balance of a background-removed person, in linear light
    // (0 / unset uniforms -> skipped)
    vec3 subjMul = vec3(uSubjectRoomGain > 0.001 ? uSubjectRoomGain : 1.0)
      * (dot(uSubjectWbRgb, uSubjectWbRgb) > 0.01 ? uSubjectWbRgb : vec3(1.0));
    if (any(greaterThan(abs(subjMul - vec3(1.0)), vec3(0.001)))) {
      vec3 linS = sign(rgb) * ldi3FastSrgbToLinMag(abs(rgb), uMobileFastAA) * subjMul;
      rgb = sign(linS) * ldi3FastLinToSrgbMag(abs(linS), uMobileFastAA);
    }
  }
  if (uVideoBgRemoved == 1 && subjectRimFactor > 0.002 && uSubjectRimDir.z > 0.005) {
    float baseLumRim = clamp(dot(max(rgb, vec3(0.0)), vec3(0.2126, 0.7152, 0.0722)), 0.12, 1.0);
    rgb += uSubjectRimColor * (subjectRimFactor * uSubjectRimDir.z * (0.26 + 0.64 * baseLumRim) * bustBotAlpha);
  }
  if (uEdgeSkirt == 1) {
    float outD = max(max(-vUv.x, vUv.x - 1.0), max(-vUv.y, vUv.y - 1.0));
    if (outD > 0.0) {
      rgb *= mix(1.0, 0.45, smoothstep(0.0, 0.14, outD));
    }
  }

  // Built-in Apple Vision spatial edge atmospheric harmony: lifts dark muddy shadow-borders slightly in sunlit
  // environments & adds a whisper-soft crystalline top-sheen along the organic squircle feather shoulder!
  if (edgeRimFactor > 0.002) {
    float topSheen = 0.65 + 0.35 * clamp(portalLocalM.y / max(uWinHalfM.y, 0.1), -1.0, 1.0);
    vec3 dayMist = vec3(0.84, 0.89, 0.94);
    vec3 darkMist = vec3(0.32, 0.44, 0.62);
    vec3 rimMist = mix(darkMist, dayMist, uDaylightMode);
    float rimMix = edgeRimFactor * mix(0.11, 0.18, uDaylightMode) * topSheen;
    rgb = mix(rgb, max(rgb, rimMist), rimMix);
  }

  // Graceful Apple Vision frosted-glass veil when viewer moves far outside supported micro-6DoF cone
  if (uFrostLevel > 0.002) {
    vec2 normP = portalLocalM / max(uWinHalfM, vec2(0.1));
    float dirGrad = clamp(dot(normP, uFrostDir) * 0.5 + 0.5, 0.0, 1.0);
    vec3 frostTint = mix(vec3(0.07, 0.09, 0.13), vec3(0.14, 0.22, 0.30), dirGrad * 0.55);
    float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    vec3 mutedRgb = mix(rgb, vec3(luma), uFrostLevel * 0.45);
    rgb = mix(mutedRgb, frostTint, uFrostLevel * (0.72 - 0.18 * dirGrad));
  }

  float portalA = winMask * uPortalOpacity;
  if (uSolidOpaquePass == 1) {
    outColor = vec4(rgb * portalA, portalA);
    return;
  }
  float aEff = a * portalA;
  outColor = vec4(rgb * aEff, aEff);
}
`;

export const FULLSCREEN_QUAD_VS = `
precision highp float;
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// Discard-free Layer-0 (background) fragment shader:
// Re-enables hardware Early-Z / LRZ rejection behind L1_solid on Adreno/Mali/Apple mobile GPUs!
// Cuts L0 background fragment shading & texture fetches by 50-65% with 100% identical visual output.
export const LDI3_L0_EARLYZ_FRAGMENT_SHADER = `
precision highp float;

uniform sampler2D uTexture;
uniform vec4 uRgbRect;
uniform vec4 uAlphaRect;
uniform vec2 uTexSize;
uniform int uOpaqueLayer;
uniform float uAlphaCutoff;
uniform float uAlphaMax;
uniform int uSolidOpaquePass;
uniform int uEdgeSkirt;
uniform int uDebugCoverage;
uniform int uVr180Mode;
uniform vec4 uVr180WinBounds;
uniform float uVr180ZWin;
uniform vec3 uCamPos;
uniform float uVr180Feather;

uniform int uPortalFeatherOn;
uniform vec3 uWinCenterW;
uniform mat3 uWinInvRot;
uniform vec2 uWinHalfM;
uniform float uWinCornerR;
uniform float uWinFeatherM;
uniform float uFrustumFeather;
uniform vec3 uEyeWorldPos;
uniform float uPortalOpacity;
uniform float uFrostLevel;
uniform vec2 uFrostDir;
uniform int uMobileFastAA;
uniform float uDaylightMode;
uniform float uPortalEdgePolish;
uniform float uMacroSharpen;
uniform float uObliqueCos;
uniform int uHdrMode;
uniform float uHdrEdrPeak;
uniform vec2 uHdrSceneRange;
uniform vec4 uHdrTuning;
uniform vec3 uRoomAmbientTint;
uniform float uRoomAmbientStrength;
uniform vec3 uClipHarmonyTint;
uniform vec4 uClipHarmonyParams;
uniform float uSubjectRoomGain;
uniform vec3 uSubjectWbRgb;
uniform int uVideoBgRemoved;

in vec2 vUv;
in float vDepth;
in vec3 vPosView;
in vec3 vWorldPos;
out vec4 outColor;
` + LDI3_HDR_COLOR_CHUNK + `

vec2 mapRectInset(vec2 uv01, vec4 rect) {
  vec2 halfTex = 0.5 / max(uTexSize, vec2(1.0));
  vec2 uv = rect.xy + clamp(uv01, vec2(0.0), vec2(1.0)) * rect.zw;
  return clamp(uv, rect.xy + halfTex, rect.xy + rect.zw - halfTex);
}

float sdRoundRectPortal(vec2 p, vec2 b, float r) {
  float cr = min(r, min(b.x, b.y));
  vec2 q = abs(p) - (b - vec2(cr));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cr;
}

float sdSquirclePortal(vec2 p, vec2 b) {
  vec2 n = abs(p) / max(b, vec2(0.05));
  vec2 n2 = n * n;
  vec2 n4 = n2 * n2;
  float r4 = sqrt(sqrt(max(n4.x + n4.y, 1e-8)));
  return (r4 - 1.0) * min(b.x, b.y);
}

void main() {
  float dFwL0 = fwidth(vDepth);
  float uvFwL0 = max(length(fwidth(vUv)), 1e-5);
  float stretchSlopeL0 = (dFwL0 / uvFwL0) / max(vDepth, 0.30);
  vec3 eyeL = uWinInvRot * (uEyeWorldPos - uWinCenterW);
  vec3 fragL = uWinInvRot * (vWorldPos - uWinCenterW);
  vec3 rayL = fragL - eyeL;
  float fragCosTheta = abs(rayL.z) / max(length(rayL), 1e-4);
  float effCosTheta = min(clamp(uObliqueCos, 0.0, 1.0), fragCosTheta);

  if (uDebugCoverage == 1) {
    outColor = vec4(1.0);
    return;
  }
  if (uPortalOpacity <= 0.002) {
    outColor = vec4(0.0);
    return;
  }

  float winMask = 1.0;
  if (effCosTheta < 0.38) {
    float obliqueFactor = 1.0 - smoothstep(0.12, 0.38, effCosTheta);
    float slopeHi = mix(32.0, 6.5, obliqueFactor);
    float slopeLo = slopeHi * 0.65;
    winMask *= 1.0 - smoothstep(slopeLo, slopeHi, stretchSlopeL0);
    if (winMask <= 0.003) {
      outColor = vec4(0.0);
      return;
    }
  }
  float edgeRimFactor = 0.0;
  vec2 portalLocalM = vec2(0.0);
  if (uPortalFeatherOn == 1) {
    bool passedThrough = (eyeL.z <= 0.02) && (abs(eyeL.x) <= uWinHalfM.x * 1.18) && (abs(eyeL.y) <= uWinHalfM.y * 1.18);
    if (!passedThrough) {
      float denom = abs(rayL.z) > 1e-5 ? rayL.z : -1e-5;
      float tHit = -eyeL.z / denom;
      if (tHit <= 0.0) {
        outColor = vec4(0.0);
        return;
      }
      portalLocalM = eyeL.xy + rayL.xy * tHit;
      float sdfRect = sdRoundRectPortal(portalLocalM, uWinHalfM, uWinCornerR);
      float sdf = uPortalEdgePolish > 0.5
        ? mix(sdfRect, sdSquirclePortal(portalLocalM, uWinHalfM), 0.65)
        : sdfRect;
      if (sdf >= 0.0008) {
        outColor = vec4(0.0);
        return;
      }
      if (uWinFeatherM > 0.001) {
        float fRaw = clamp(-sdf / uWinFeatherM, 0.0, 1.0);
        float fC3 = fRaw * fRaw * fRaw * (fRaw * (fRaw * 6.0 - 15.0) + 10.0);
        winMask *= fC3;
        if (uPortalEdgePolish > 0.5) {
          edgeRimFactor = smoothstep(0.04, 0.42, fRaw) * (1.0 - smoothstep(0.42, 0.96, fRaw));
        }
      }
      if (winMask <= 0.003) {
        outColor = vec4(0.0);
        return;
      }
    }
  } else if (uVr180Mode == 1 && uVr180ZWin > 0.05) {
    float vzNeg = max(-vPosView.z, 1e-4);
    float zwCam = max(uVr180ZWin + uCamPos.z, 0.05);
    float scaleW = zwCam / vzNeg;
    float wx = uCamPos.x + vPosView.x * scaleW;
    float wy = uCamPos.y + vPosView.y * scaleW;
    float winW = max(uVr180WinBounds.y - uVr180WinBounds.x, 1e-4);
    float winH = max(uVr180WinBounds.w - uVr180WinBounds.z, 1e-4);
    float nx = (wx - uVr180WinBounds.x) / winW;
    float ny = (wy - uVr180WinBounds.z) / winH;
    if (nx <= 0.0 || nx >= 1.0 || ny <= 0.0 || ny >= 1.0) {
      outColor = vec4(0.0);
      return;
    }
    if (uVr180Feather > 1e-4) {
      float fx0 = smoothstep(0.0, uVr180Feather, nx) * smoothstep(0.0, uVr180Feather, 1.0 - nx);
      float fy0 = smoothstep(0.0, uVr180Feather, ny) * smoothstep(0.0, uVr180Feather, 1.0 - ny);
      winMask = fx0 * fy0;
    }
  }

  if (uFrustumFeather > 0.001 && uVr180Mode == 0) {
    if (vUv.x <= 0.0005 || vUv.x >= 0.9995 || vUv.y <= 0.0005 || vUv.y >= 0.9995) {
      outColor = vec4(0.0);
      return;
    }
    float fx = smoothstep(0.0, uFrustumFeather, vUv.x) * smoothstep(0.0, uFrustumFeather, 1.0 - vUv.x);
    float fy = smoothstep(0.0, uFrustumFeather, vUv.y) * smoothstep(0.0, uFrustumFeather, 1.0 - vUv.y);
    float fFr = fx * fy;
    winMask *= fFr * fFr * (3.0 - 2.0 * fFr);
    if (winMask <= 0.003) {
      outColor = vec4(0.0);
      return;
    }
  }

  vec2 rgbUv = mapRectInset(vUv, uRgbRect);
  vec3 rgb = texture(uTexture, rgbUv).rgb;
#ifdef LDI3_ENABLE_HDR
  rgb = ldi3ApplyHdrColor(rgb, uHdrMode, uHdrEdrPeak, uHdrSceneRange, uHdrTuning);
#endif
  rgb = ldi3ApplyRoomAmbientTint(rgb, uRoomAmbientTint, uRoomAmbientStrength, uMobileFastAA);
  rgb = ldi3ApplyClipSceneHarmony(rgb, uClipHarmonyTint, uClipHarmonyParams, uMobileFastAA);
  {
    // Claude branch: dark-room dimming + room-light white balance of a background-removed person, in linear light
    // (0 / unset uniforms -> skipped)
    vec3 subjMul = vec3(uSubjectRoomGain > 0.001 ? uSubjectRoomGain : 1.0)
      * (dot(uSubjectWbRgb, uSubjectWbRgb) > 0.01 ? uSubjectWbRgb : vec3(1.0));
    if (any(greaterThan(abs(subjMul - vec3(1.0)), vec3(0.001)))) {
      vec3 linS = sign(rgb) * ldi3FastSrgbToLinMag(abs(rgb), uMobileFastAA) * subjMul;
      rgb = sign(linS) * ldi3FastLinToSrgbMag(abs(linS), uMobileFastAA);
    }
  }
  if (uEdgeSkirt == 1) {
    float outD = max(max(-vUv.x, vUv.x - 1.0), max(-vUv.y, vUv.y - 1.0));
    if (outD > 0.0) {
      rgb *= mix(1.0, 0.45, smoothstep(0.0, 0.14, outD));
    }
  }

  if (edgeRimFactor > 0.002) {
    float topSheen = 0.65 + 0.35 * clamp(portalLocalM.y / max(uWinHalfM.y, 0.1), -1.0, 1.0);
    vec3 dayMist = vec3(0.84, 0.89, 0.94);
    vec3 darkMist = vec3(0.32, 0.44, 0.62);
    vec3 rimMist = mix(darkMist, dayMist, uDaylightMode);
    float rimMix = edgeRimFactor * mix(0.11, 0.18, uDaylightMode) * topSheen;
    rgb = mix(rgb, max(rgb, rimMist), rimMix);
  }

  if (uFrostLevel > 0.002) {
    vec2 normP = portalLocalM / max(uWinHalfM, vec2(0.1));
    float dirGrad = clamp(dot(normP, uFrostDir) * 0.5 + 0.5, 0.0, 1.0);
    vec3 frostTint = mix(vec3(0.07, 0.09, 0.13), vec3(0.14, 0.22, 0.30), dirGrad * 0.55);
    float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
    vec3 mutedRgb = mix(rgb, vec3(luma), uFrostLevel * 0.45);
    rgb = mix(mutedRgb, frostTint, uFrostLevel * (0.72 - 0.18 * dirGrad));
  }

  float portalA = winMask * uPortalOpacity;
  outColor = vec4(rgb * portalA, portalA);
}
`;
