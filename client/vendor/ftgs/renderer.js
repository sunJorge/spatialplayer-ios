import { canUseXR } from "./xr.js";

export const DEFAULT_COVERAGE_CONFIG = Object.freeze({
  enabled: true,
  threshold: 0.72,
  transition: 0.36,
  backdropCenter: Object.freeze([0.115, 0.122, 0.145]),
  backdropEdge: Object.freeze([0.062, 0.066, 0.082]),
  vignetteStrength: 0.55,
  windowBounds: Object.freeze([0.0, 0.0, 1.0, 1.0]),
  windowFeather: 0.0,
});

const VERTEX = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
layout(location=0) in vec2 corner;
layout(location=1) in uint splatId;
uniform sampler2D positions, velocities, covarianceA, covarianceB, harmonics;
uniform mat4 view, projection;
uniform vec3 eye;
uniform vec2 viewport, focal;
uniform float time, nearPlane, opacityFloor, maxSplatRadiusPx, minSplatRadiusPx, covInvScale;
uniform int coefficients, shDegree, timelineMode, harmonicPointCount;
uniform int coreMask, coreShift, shMask, shShift;
uniform bool useVelocity;
out mediump vec2 gaussian;
flat out mediump vec4 color;

vec4 loadCore(sampler2D tex, int i) {
  return texelFetch(tex, ivec2(i & coreMask, i >> coreShift), 0);
}

vec4 loadShTex(int i) {
  return texelFetch(harmonics, ivec2(i & shMask, i >> shShift), 0);
}

vec3 loadShCoeff(int index, int dcLabel, int coeffIdx) {
  int offset = harmonicPointCount > 0
    ? harmonicPointCount + dcLabel * (coefficients - 1) + coeffIdx - 1
    : index * coefficients + coeffIdx;
  return loadShTex(offset).xyz;
}

vec3 shColor(int index, vec3 d) {
  vec4 dc = loadShTex(harmonicPointCount > 0 ? index : index * coefficients);
  vec3 rgb = vec3(0.5) + 0.28209479177387814 * dc.xyz;
  if (shDegree <= 0 || coefficients <= 1) return max(rgb, vec3(0.0));

  int dcLabel = int(dc.w + 0.5);
  float x = d.x, y = d.y, z = d.z;
  rgb += (-0.4886025119029199 * y) * loadShCoeff(index, dcLabel, 1);
  rgb += ( 0.4886025119029199 * z) * loadShCoeff(index, dcLabel, 2);
  rgb += (-0.4886025119029199 * x) * loadShCoeff(index, dcLabel, 3);
  if (shDegree <= 1 || coefficients <= 4) return max(rgb, vec3(0.0));

  float xx = x * x, yy = y * y, zz = z * z;
  rgb += ( 1.0925484305920792 * x * y) * loadShCoeff(index, dcLabel, 4);
  rgb += (-1.0925484305920792 * y * z) * loadShCoeff(index, dcLabel, 5);
  rgb += ( 0.31539156525252005 * (2.0 * zz - xx - yy)) * loadShCoeff(index, dcLabel, 6);
  rgb += (-1.0925484305920792 * x * z) * loadShCoeff(index, dcLabel, 7);
  rgb += ( 0.5462742152960396 * (xx - yy)) * loadShCoeff(index, dcLabel, 8);
  if (shDegree <= 2 || coefficients <= 9) return max(rgb, vec3(0.0));

  rgb += (-0.5900435899266435 * y * (3.0 * xx - yy)) * loadShCoeff(index, dcLabel, 9);
  rgb += ( 2.890611442640554 * x * y * z) * loadShCoeff(index, dcLabel, 10);
  rgb += (-0.4570457994644658 * y * (4.0 * zz - xx - yy)) * loadShCoeff(index, dcLabel, 11);
  rgb += ( 0.3731763325901154 * z * (2.0 * zz - 3.0 * xx - 3.0 * yy)) * loadShCoeff(index, dcLabel, 12);
  rgb += (-0.4570457994644658 * x * (4.0 * zz - xx - yy)) * loadShCoeff(index, dcLabel, 13);
  rgb += ( 1.445305721320277 * z * (xx - yy)) * loadShCoeff(index, dcLabel, 14);
  rgb += (-0.5900435899266435 * x * (xx - 3.0 * yy)) * loadShCoeff(index, dcLabel, 15);
  return max(rgb, vec3(0.0));
}

void main() {
  int id = int(splatId);
  gaussian = corner;
  color = vec4(0.0);

  vec4 p = loadCore(positions, id);
  if (timelineMode == 1 && time != p.w) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  vec3 world = p.xyz;
  float dt = 0.0;
  float timeDecay = 1.0;
  if (timelineMode == 0) {
    vec4 v = loadCore(velocities, id);
    dt = time - p.w;
    if (useVelocity) world += v.xyz * dt;
    float invDur = dt / v.w;
    timeDecay = exp(-0.5 * invDur * invDur);
  }

  vec3 center = (view * vec4(world, 1.0)).xyz;
  float depth = -center.z;
  if (depth <= nearPlane) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  vec4 clip = projection * vec4(center, 1.0);
  if (clip.w <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }
  vec3 ndcCenter = clip.xyz / clip.w;
  if (ndcCenter.z < -1.0 || ndcCenter.z > 1.0) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  vec4 b = loadCore(covarianceB, id);
  float opacity = timelineMode == 0 ? max(opacityFloor, b.z * timeDecay) : b.z;
  if (opacity < 1.0 / 255.0) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  vec4 a = loadCore(covarianceA, id) * covInvScale;
  vec2 bCov = b.xy * covInvScale;
  mat3 C = mat3(a.x, a.y, a.z, a.y, a.w, bCov.x, a.z, bCov.x, bCov.y);
  vec3 right = vec3(view[0][0], view[1][0], view[2][0]);
  vec3 up = vec3(view[0][1], view[1][1], view[2][1]);
  vec3 back = vec3(view[0][2], view[1][2], view[2][2]);

  // Bound the covariance Jacobian outside the frustum, as in the CUDA rasterizer.
  vec2 halfFov = viewport / (2.0 * focal);
  vec2 slope = clamp(center.xy / depth, (projection[2].xy - 1.3) * halfFov, (projection[2].xy + 1.3) * halfFov);
  vec3 jx = (focal.x / depth) * (right + slope.x * back);
  vec3 jy = (focal.y / depth) * (up + slope.y * back);
  float aa = dot(jx, C * jx) + 0.3;
  float ab = dot(jx, C * jy);
  float bb = dot(jy, C * jy) + 0.3;
  float mid = 0.5 * (aa + bb);
  float delta = length(vec2(0.5 * (aa - bb), ab));
  float l1 = max(mid + delta, 0.1);
  float l2 = max(mid - delta, 0.1);

  // Tight alpha-cutoff sigma bound: bit-identical to 3.0 sigma while eliminating 30-55% transparent overdraw!
  float sigmaBound = min(3.0, sqrt(2.0 * log(max(1.02, opacity * 255.0))) + 0.02);
  float rPx = sqrt(l1) * sigmaBound;
  float minR = max(0.05, minSplatRadiusPx);
  if (rPx < minR) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  // Clamp maximum pixel radius (prevents Adreno/mobile fill-rate cliff).
  float maxR = max(1.0, maxSplatRadiusPx);
  float radiusScale = rPx > maxR ? (maxR / rPx) : 1.0;
  float rClamped = rPx * radiusScale;

  // Early frustum cull BEFORE evaluating spherical harmonics.
  vec2 ndcPad = (2.0 * rClamped) / max(viewport, vec2(1.0));
  if (abs(ndcCenter.x) > 1.0 + ndcPad.x || abs(ndcCenter.y) > 1.0 + ndcPad.y) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }

  vec2 tightCorner = corner * (sigmaBound * (1.0 / 3.0));
  gaussian = tightCorner;

  vec2 axis = abs(ab) > 0.000001 ? normalize(vec2(ab, l1 - aa)) : (aa >= bb ? vec2(1.0, 0.0) : vec2(0.0, 1.0));
  vec2 offset = (tightCorner.x * sqrt(l1) * axis + tightCorner.y * sqrt(l2) * vec2(-axis.y, axis.x)) * radiusScale;
  vec2 ndc = ndcCenter.xy + offset * 2.0 / viewport;
  gl_Position = vec4(ndc, ndcCenter.z, 1.0);

  // OpenGL ES 3.0 / WebGL 2.0 TRIANGLE_STRIP (4-vertex tight quad) has provoking vertices gl_VertexID == 2 & 3:
  // cuts harmonics texture fetches / SH ALU by 50% while minimizing tile-binning overdraw vs circumscribing triangle!
  if (gl_VertexID >= 2) {
    vec3 direction = world - eye;
    direction /= max(length(direction), 0.000001);
    color = vec4(shColor(id, direction), opacity);
  }
}`;

const FRAGMENT = `#version 300 es
precision mediump float;
in mediump vec2 gaussian;
flat in mediump vec4 color;
out mediump vec4 fragColor;
void main() {
  mediump float radius = dot(gaussian, gaussian);
  if (radius > 9.0) discard;
  mediump float alpha = min(0.99, color.a * exp(-0.5 * radius));
  if (alpha < 1.0 / 255.0) discard;
  fragColor = vec4(color.rgb * alpha, alpha);
}`;

const FULLSCREEN_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

// Unified Coverage-Aware Vignette Composite + Optional VR SBS Barrel Distortion + 60Hz Rotational ATW shader.
// Hard-black-hole invariant: fadeLo >= 0.50 ALWAYS when uCoverageEnabled == 1, so for any
// pixel with s.a < 0.50 we have aEff <= s.a < 0.50 <= fadeLo => covW == 0.0 guaranteed.
const COMPOSITE_FRAG = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
uniform sampler2D uSceneTex;
uniform int uStereoMode;
uniform int uStereoOutputMode;
uniform int uCoverageEnabled;
uniform int uRawCoverageMode;
uniform int uAtwEnabled;
uniform int uHasBgMesh;
uniform mat3 uAtwRotL;
uniform mat3 uAtwRotR;
uniform vec3 uAtwTransL;
uniform vec3 uAtwTransR;
uniform vec4 uAtwSrcProjL;
uniform vec4 uAtwSrcProjR;
uniform vec4 uAtwDstProjL;
uniform vec4 uAtwDstProjR;
uniform vec2 uK;
uniform float uDistortZoom;
uniform float uLensShiftX;
uniform float uEyeAspect;
uniform vec2 uTexelSize;
uniform float uCoverageThreshold;
uniform float uCoverageTransition;
uniform vec3 uBackdropCenter;
uniform vec3 uBackdropEdge;
uniform float uVignetteStrength;
uniform vec4 uWindowBounds;
uniform float uWindowFeather;
uniform vec3 uClearRgb;
out vec4 fragColor;

vec4 sampleCompositeEye(vec2 eyeUvIn, bool isRight, float eyeXMin, float eyeXMax, out float atwEdgeOut) {
  vec2 eyeUv = eyeUvIn;
  vec2 sampleUv = (uStereoMode == 1)
    ? vec2(isRight ? (0.5 + eyeUv.x * 0.5) : (eyeUv.x * 0.5), eyeUv.y)
    : eyeUv;
  atwEdgeOut = 1.0;

  if (uAtwEnabled == 1) {
    bool useRight = (uStereoMode == 1) && isRight;
    mat3 atwRot = useRight ? uAtwRotR : uAtwRotL;
    vec3 atwTrans = useRight ? uAtwTransR : uAtwTransL;
    vec4 srcP = useRight ? uAtwSrcProjR : uAtwSrcProjL;
    vec4 dstP = useRight ? uAtwDstProjR : uAtwDstProjL;
    vec2 ndcDst = eyeUv * 2.0 - 1.0;
    vec3 rayDst = vec3(
      (ndcDst.x + dstP.z) / max(abs(dstP.x), 1e-4),
      (ndcDst.y + dstP.w) / max(abs(dstP.y), 1e-4),
      -1.0
    );
    vec3 vSrc = atwRot * rayDst + atwTrans;
    if (vSrc.z >= -1e-4) {
      atwEdgeOut = 0.0;
    } else {
      float invNegZ = 1.0 / (-vSrc.z);
      vec2 srcNdc = vec2(
        srcP.x * vSrc.x * invNegZ - srcP.z,
        srcP.y * vSrc.y * invNegZ - srcP.w
      );
      vec2 srcEyeUv = srcNdc * 0.5 + 0.5;
      float bx = smoothstep(-0.015, 0.002, srcEyeUv.x) * (1.0 - smoothstep(0.998, 1.015, srcEyeUv.x));
      float by = smoothstep(-0.015, 0.002, srcEyeUv.y) * (1.0 - smoothstep(0.998, 1.015, srcEyeUv.y));
      atwEdgeOut = clamp(bx * by, 0.0, 1.0);
      vec2 clampedSrc = clamp(srcEyeUv, vec2(0.0), vec2(1.0));
      eyeUv = clampedSrc;
      sampleUv = (uStereoMode == 1)
        ? vec2(isRight ? (0.5 + clampedSrc.x * 0.5) : (clampedSrc.x * 0.5), clampedSrc.y)
        : clampedSrc;
    }
  }

  vec2 halfTex = uTexelSize * 0.5;
  vec2 uvLo = vec2(eyeXMin + halfTex.x, halfTex.y);
  vec2 uvHi = vec2(eyeXMax - halfTex.x, 1.0 - halfTex.y);
  vec2 clampedUv = clamp(sampleUv, uvLo, uvHi);
  vec4 s = texture(uSceneTex, clampedUv);

  if (uHasBgMesh == 1 && uRawCoverageMode == 0) {
    vec3 outRgb = s.rgb;
    if (uAtwEnabled == 1) {
      outRgb = mix(uBackdropEdge, outRgb, atwEdgeOut);
    }
    return vec4(outRgb, 1.0);
  }

  vec2 s1 = uTexelSize * 3.0;
  float aNear = 0.25 * (
    texture(uSceneTex, clamp(clampedUv + vec2( s1.x, 0.0), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(-s1.x, 0.0), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(0.0,  s1.y), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(0.0, -s1.y), uvLo, uvHi)).a
  );
  vec2 s2 = uTexelSize * 10.0;
  float aMid = 0.25 * (
    texture(uSceneTex, clamp(clampedUv + vec2( s2.x,  s2.y), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(-s2.x,  s2.y), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2( s2.x, -s2.y), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(-s2.x, -s2.y), uvLo, uvHi)).a
  );
  vec2 s3 = uTexelSize * 22.0;
  float aFar = 0.25 * (
    texture(uSceneTex, clamp(clampedUv + vec2( s3.x, 0.0), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(-s3.x, 0.0), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(0.0,  s3.y), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(0.0, -s3.y), uvLo, uvHi)).a
  );
  float aWide = 0.55 * aMid + 0.45 * aFar;
  float aEff = min(s.a, 0.35 * s.a + 0.30 * aNear + 0.35 * aWide);
  float fadeLo = clamp(uCoverageThreshold - 0.5 * uCoverageTransition, 0.50, 0.94);
  float fadeHi = clamp(uCoverageThreshold + 0.5 * uCoverageTransition, fadeLo + 0.04, 0.99);
  float covW = uCoverageEnabled == 1 ? smoothstep(fadeLo, fadeHi, aEff) : 1.0;

  if (uCoverageEnabled == 1 && uWindowFeather > 1e-4) {
    float f = max(uWindowFeather, 1e-4);
    float wx = smoothstep(uWindowBounds.x - f, uWindowBounds.x + f * 0.35, eyeUv.x)
             * (1.0 - smoothstep(uWindowBounds.z - f * 0.35, uWindowBounds.z + f, eyeUv.x));
    float wy = smoothstep(uWindowBounds.y - f, uWindowBounds.y + f * 0.35, eyeUv.y)
             * (1.0 - smoothstep(uWindowBounds.w - f * 0.35, uWindowBounds.w + f, eyeUv.y));
    float winMask = clamp(wx * wy, 0.0, 1.0);
    float sideBgContinuity = smoothstep(0.84, 0.97, aWide) * smoothstep(0.82, 0.96, aFar);
    covW *= mix(sideBgContinuity, 1.0, winMask);
  }

  if (uRawCoverageMode == 1) {
    float isUncovered = s.a < 0.5 ? 1.0 : 0.0;
    return vec4(s.a, covW, isUncovered, 1.0);
  }

  vec3 outRgb;
  if (uCoverageEnabled == 1) {
    vec3 splatRgb = clamp(s.rgb / max(s.a, 0.05), 0.0, 1.0);
    vec2 d = (eyeUv - vec2(0.5)) * 2.0;
    vec3 bg = mix(uBackdropCenter, uBackdropEdge, clamp(dot(d, d) * uVignetteStrength, 0.0, 1.0));
    outRgb = mix(bg, splatRgb, covW);
  } else {
    outRgb = clamp(s.rgb + uClearRgb * (1.0 - s.a), 0.0, 1.0);
  }

  if (uAtwEnabled == 1) {
    outRgb = mix(uBackdropEdge, outRgb, atwEdgeOut);
  }
  return vec4(outRgb, 1.0);
}

void main() {
  // Stereo-ready debug outputs from dual-eye Kooima content FBO:
  //   uStereoOutputMode == 2: Red-Cyan Anaglyph (Dubois least-squares color-preserving matrix)
  //   uStereoOutputMode == 3/4: Half-Width / Full-Width Side-by-Side (zero distortion)
  //   uStereoOutputMode == 5: Top-Bottom / Over-Under (HDMI 1.4 3D TV/projector format)
  if (uStereoOutputMode == 2 && uStereoMode == 1) {
    float edgeL = 1.0;
    float edgeR = 1.0;
    vec3 L = clamp(sampleCompositeEye(vUv, false, 0.0, 0.5, edgeL).rgb, 0.0, 1.0);
    vec3 R = clamp(sampleCompositeEye(vUv, true, 0.5, 1.0, edgeR).rgb, 0.0, 1.0);
    float rOut = clamp(
       0.456100 * L.r + 0.500484 * L.g + 0.176381 * L.b
      - 0.043471 * R.r - 0.087939 * R.g - 0.001555 * R.b, 0.0, 1.0);
    float gOut = clamp(
      -0.040082 * L.r - 0.037825 * L.g - 0.015759 * L.b
      + 0.378476 * R.r + 0.733640 * R.g - 0.018450 * R.b, 0.0, 1.0);
    float bOut = clamp(
      -0.015216 * L.r - 0.020597 * L.g - 0.005469 * L.b
      - 0.072153 * R.r - 0.112961 * R.g + 1.226400 * R.b, 0.0, 1.0);
    fragColor = vec4(rOut, gOut, bOut, 1.0);
    return;
  }

  if (uStereoOutputMode == 5 && uStereoMode == 1) {
    // Top half (vUv.y >= 0.5) = Left eye, Bottom half (vUv.y < 0.5) = Right eye
    bool isTop = vUv.y >= 0.5;
    vec2 tbEyeUv = vec2(vUv.x, isTop ? (vUv.y - 0.5) * 2.0 : vUv.y * 2.0);
    float edgeTB = 1.0;
    fragColor = sampleCompositeEye(tbEyeUv, !isTop, isTop ? 0.0 : 0.5, isTop ? 0.5 : 1.0, edgeTB);
    return;
  }

  vec2 eyeUv = vUv;
  float eyeXMin = 0.0;
  float eyeXMax = 1.0;
  float lensEdge = 1.0;
  bool hasDistort = false;
  bool rightEye = false;

  if (uStereoMode == 1) {
    rightEye = vUv.x >= 0.5;
    float localX = rightEye ? (vUv.x - 0.5) * 2.0 : vUv.x * 2.0;
    eyeXMin = rightEye ? 0.5 : 0.0;
    eyeXMax = rightEye ? 1.0 : 0.5;
    hasDistort = (uStereoOutputMode <= 1) && (abs(uK.x) > 1e-4 || abs(uK.y) > 1e-4);
    if (hasDistort) {
      float centerX = 0.5 + (rightEye ? -0.5 : 0.5) * uLensShiftX;
      vec2 delta = vec2((localX - centerX) * uEyeAspect, vUv.y - 0.5) * 2.0;
      float r2 = dot(delta, delta);
      float zoom = max(uDistortZoom, 1.0);
      vec2 warped = delta * ((1.0 + uK.x * r2 + uK.y * r2 * r2) / zoom) * 0.5;
      float sx = centerX + warped.x / max(uEyeAspect, 1e-4);
      float sy = 0.5 + warped.y;
      if (sx < 0.0 || sx > 1.0 || sy < 0.0 || sy > 1.0) {
        fragColor = vec4(0.0, 0.0, 0.0, 1.0);
        return;
      }
      lensEdge = smoothstep(0.0, 0.015, sx) * (1.0 - smoothstep(0.985, 1.0, sx))
               * smoothstep(0.0, 0.015, sy) * (1.0 - smoothstep(0.985, 1.0, sy));
      eyeUv = vec2(sx, sy);
    } else {
      eyeUv = vec2(localX, vUv.y);
    }
  }

  float atwEdge = 1.0;
  vec4 col = sampleCompositeEye(eyeUv, rightEye, eyeXMin, eyeXMax, atwEdge);
  if (hasDistort) {
    col.rgb *= lensEdge;
  }
  fragColor = col;
}`;

// Lightweight 64x36 coverage probe shader: outputs (rawAlpha, covW, isUncovered, isHardHole).
const COV_PROBE_FRAG = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
uniform sampler2D uSceneTex;
uniform int uStereoMode;
uniform int uStereoOutputMode;
uniform int uCoverageEnabled;
uniform vec2 uTexelSize;
uniform float uCoverageThreshold;
uniform float uCoverageTransition;
uniform vec4 uWindowBounds;
uniform float uWindowFeather;
out vec4 fragColor;

void main() {
  float eyeXMin = 0.0;
  float eyeXMax = 1.0;
  vec2 eyeUv = vUv;
  if (uStereoMode == 1) {
    bool rightEye = vUv.x >= 0.5;
    eyeXMin = rightEye ? 0.5 : 0.0;
    eyeXMax = rightEye ? 1.0 : 0.5;
    eyeUv = vec2(rightEye ? (vUv.x - 0.5) * 2.0 : vUv.x * 2.0, vUv.y);
  }

  vec2 halfTex = uTexelSize * 0.5;
  vec2 uvLo = vec2(eyeXMin + halfTex.x, halfTex.y);
  vec2 uvHi = vec2(eyeXMax - halfTex.x, 1.0 - halfTex.y);
  vec2 clampedUv = clamp(vUv, uvLo, uvHi);

  float rawAlpha = texture(uSceneTex, clampedUv).a;
  vec2 stepUv = uTexelSize * 1.5;
  float a4 = 0.25 * (
    texture(uSceneTex, clamp(clampedUv + vec2( stepUv.x, 0.0), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(-stepUv.x, 0.0), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(0.0,  stepUv.y), uvLo, uvHi)).a +
    texture(uSceneTex, clamp(clampedUv + vec2(0.0, -stepUv.y), uvLo, uvHi)).a
  );

  float aEff = min(rawAlpha, 0.5 * rawAlpha + 0.5 * a4);
  float fadeLo = clamp(uCoverageThreshold - 0.5 * uCoverageTransition, 0.50, 0.94);
  float fadeHi = clamp(uCoverageThreshold + 0.5 * uCoverageTransition, fadeLo + 0.04, 0.99);
  float covW = uCoverageEnabled == 1 ? smoothstep(fadeLo, fadeHi, aEff) : 1.0;

  if (uCoverageEnabled == 1 && uWindowFeather > 1e-4) {
    float f = max(uWindowFeather, 1e-4);
    float wx = smoothstep(uWindowBounds.x, uWindowBounds.x + f, eyeUv.x)
             * (1.0 - smoothstep(uWindowBounds.z - f, uWindowBounds.z, eyeUv.x));
    float wy = smoothstep(uWindowBounds.y, uWindowBounds.y + f, eyeUv.y)
             * (1.0 - smoothstep(uWindowBounds.w - f, uWindowBounds.w, eyeUv.y));
    covW *= clamp(wx * wy, 0.0, 1.0);
  }

  float isUncovered = rawAlpha < 0.5 ? 1.0 : 0.0;
  float isHardHole = (rawAlpha < 0.5 && covW > 0.01) ? 1.0 : 0.0;
  fragColor = vec4(rawAlpha, covW, isUncovered, isHardHole);
}`;

function nowMs() {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstepGlsl(edge0, edge1, x) {
  const denom = Math.max(1e-6, edge1 - edge0);
  const t = clamp((x - edge0) / denom, 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

function normalizeColor3(val, fallback) {
  if (Array.isArray(val) && val.length >= 3) {
    const r = Number(val[0]);
    const g = Number(val[1]);
    const b = Number(val[2]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [clamp(r, 0, 1), clamp(g, 0, 1), clamp(b, 0, 1)];
    }
  }
  return [fallback[0], fallback[1], fallback[2]];
}

function normalizeBounds4(val, fallback) {
  if (Array.isArray(val) && val.length >= 4) {
    const u0 = Number(val[0]);
    const v0 = Number(val[1]);
    const u1 = Number(val[2]);
    const v1 = Number(val[3]);
    if (
      Number.isFinite(u0) &&
      Number.isFinite(v0) &&
      Number.isFinite(u1) &&
      Number.isFinite(v1) &&
      u1 > u0 &&
      v1 > v0
    ) {
      return [clamp(u0, 0, 1), clamp(v0, 0, 1), clamp(u1, 0, 1), clamp(v1, 0, 1)];
    }
  }
  return [fallback[0], fallback[1], fallback[2], fallback[3]];
}

function normalizeCoverageConfig(base, patch = null) {
  const src = patch && typeof patch === "object" ? { ...base, ...patch } : { ...base };
  const threshold = clamp(
    Number.isFinite(Number(src.threshold)) ? Number(src.threshold) : DEFAULT_COVERAGE_CONFIG.threshold,
    0.50,
    0.95,
  );
  const transition = clamp(
    Number.isFinite(Number(src.transition)) ? Number(src.transition) : DEFAULT_COVERAGE_CONFIG.transition,
    0.06,
    0.50,
  );
  const fadeLo = clamp(threshold - 0.5 * transition, 0.50, 0.94);
  const fadeHi = clamp(threshold + 0.5 * transition, fadeLo + 0.04, 0.99);
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : true,
    threshold,
    transition,
    fadeLo,
    fadeHi,
    backdropCenter: normalizeColor3(src.backdropCenter, DEFAULT_COVERAGE_CONFIG.backdropCenter),
    backdropEdge: normalizeColor3(src.backdropEdge, DEFAULT_COVERAGE_CONFIG.backdropEdge),
    vignetteStrength: clamp(
      Number.isFinite(Number(src.vignetteStrength))
        ? Number(src.vignetteStrength)
        : DEFAULT_COVERAGE_CONFIG.vignetteStrength,
      0.0,
      2.0,
    ),
    windowBounds: normalizeBounds4(src.windowBounds, DEFAULT_COVERAGE_CONFIG.windowBounds),
    windowFeather: clamp(
      Number.isFinite(Number(src.windowFeather)) ? Number(src.windowFeather) : 0.0,
      0.0,
      0.45,
    ),
  };
}

function compileProgram(gl, vsSrc, fsSrc) {
  const program = gl.createProgram();
  for (const [kind, source] of [
    [gl.VERTEX_SHADER, vsSrc],
    [gl.FRAGMENT_SHADER, fsSrc],
  ]) {
    const shader = gl.createShader(kind);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const error = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      gl.deleteProgram(program);
      throw new Error(`Shader compilation failed: ${error}`);
    }
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const error = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(error || "Shader link failed");
  }
  return program;
}

/**
 * Pure Node-testable ATW delta rotation helper (zero DOM dependencies).
 * Computes column-major 3x3 M = R_src * transpose(R_dst) mapping a camera-space ray
 * from current display camera `dstView` into cached content camera `srcView`.
 */
export function computeAtwDeltaRotation(srcView, dstView) {
  const m = new Float32Array(9);
  if (!srcView || !dstView || srcView.length < 11 || dstView.length < 11) {
    m[0] = 1;
    m[4] = 1;
    m[8] = 1;
    return { matrix: m, angleDeg: 0 };
  }
  for (let col = 0; col < 3; col++) {
    const d0 = dstView[col];
    const d1 = dstView[4 + col];
    const d2 = dstView[8 + col];
    m[col * 3 + 0] = srcView[0] * d0 + srcView[4] * d1 + srcView[8] * d2;
    m[col * 3 + 1] = srcView[1] * d0 + srcView[5] * d1 + srcView[9] * d2;
    m[col * 3 + 2] = srcView[2] * d0 + srcView[6] * d1 + srcView[10] * d2;
  }
  const trace = m[0] + m[4] + m[8];
  const cosTheta = clamp((trace - 1.0) * 0.5, -1.0, 1.0);
  const angleDeg = Math.acos(cosTheta) * (180 / Math.PI);
  return { matrix: m, angleDeg };
}

/**
 * Pure Node-testable 6DoF Planar-Depth ATW translation helper (zero DOM dependencies).
 * Computes `t = clamp((R_src * (dstEye - srcEye)) / refDepthM)` so translational parallax
 * (lateral XY shift + Z forward/back zoom on nominal focus plane `refDepthM`) reprojects at 60 Hz!
 */
export function computeAtwDeltaTranslation(srcView, srcEye, dstEye, refDepthM = 1.0) {
  const out = new Float32Array(3);
  if (
    !srcView ||
    srcView.length < 11 ||
    !srcEye ||
    srcEye.length < 3 ||
    !dstEye ||
    dstEye.length < 3
  ) {
    return out;
  }
  const dx = (Number(dstEye[0]) || 0) - (Number(srcEye[0]) || 0);
  const dy = (Number(dstEye[1]) || 0) - (Number(srcEye[1]) || 0);
  const dz = (Number(dstEye[2]) || 0) - (Number(srcEye[2]) || 0);
  if (Math.abs(dx) < 1e-7 && Math.abs(dy) < 1e-7 && Math.abs(dz) < 1e-7) {
    return out;
  }
  const tx = srcView[0] * dx + srcView[4] * dy + srcView[8] * dz;
  const ty = srcView[1] * dx + srcView[5] * dy + srcView[9] * dz;
  const tz = srcView[2] * dx + srcView[6] * dy + srcView[10] * dz;
  const dRef = Math.max(0.5, Number(refDepthM) || 1.0);
  out[0] = clamp(tx / dRef, -0.35, 0.35);
  out[1] = clamp(ty / dRef, -0.35, 0.35);
  out[2] = clamp(tz / dRef, -0.45, 0.45);
  return out;
}

/**
 * Pure Node-testable CPU mirror of the GLSL 6DoF ATW fragment reprojection.
 */
export function projectAtwNdc(ndcX, ndcY, dstProj, deltaRotMat3, srcProj, deltaTrans = null) {
  const rx = (ndcX + dstProj[8]) / dstProj[0];
  const ry = (ndcY + dstProj[9]) / dstProj[5];
  const rz = -1.0;

  const tx = deltaTrans ? Number(deltaTrans[0]) || 0 : 0;
  const ty = deltaTrans ? Number(deltaTrans[1]) || 0 : 0;
  const tz = deltaTrans ? Number(deltaTrans[2]) || 0 : 0;

  const vx = deltaRotMat3[0] * rx + deltaRotMat3[3] * ry + deltaRotMat3[6] * rz + tx;
  const vy = deltaRotMat3[1] * rx + deltaRotMat3[4] * ry + deltaRotMat3[7] * rz + ty;
  const vz = deltaRotMat3[2] * rx + deltaRotMat3[5] * ry + deltaRotMat3[8] * rz + tz;

  if (vz >= -1e-4) {
    return { valid: false, u: -1, v: -1, ndcX: 0, ndcY: 0 };
  }
  const invNegZ = 1.0 / -vz;
  const srcNdcX = srcProj[0] * vx * invNegZ - srcProj[8];
  const srcNdcY = srcProj[5] * vy * invNegZ - srcProj[9];
  const u = srcNdcX * 0.5 + 0.5;
  const v = srcNdcY * 0.5 + 0.5;
  const valid = u >= 0 && u <= 1 && v >= 0 && v <= 1;
  return { valid, u, v, ndcX: srcNdcX, ndcY: srcNdcY };
}

/**
 * Widens both H/V FOV cleanly by `overscan` (e.g. 1.08) during ATW content rendering
 * while symmetrically scaling off-axis shear (`proj[8]`, `proj[9]`) so overscan margins
 * stay centered around `[-1/ov, +1/ov]` for arbitrary Kooima asymmetric frustums.
 */
export function scaleProjectionForOverscan(proj, overscan = 1.0) {
  const out = new Float32Array(proj);
  const ov = Number(overscan);
  if (Number.isFinite(ov) && ov > 1.0001) {
    out[0] = proj[0] / ov;
    out[5] = proj[5] / ov;
    out[8] = proj[8] / ov;
    out[9] = proj[9] / ov;
  }
  return out;
}

const IDENTITY_MAT3 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
const ZERO_VEC3 = new Float32Array([0, 0, 0]);
const DEFAULT_PROJ_VEC4 = [1, 1, 0, 0];

/** Fast IEEE-754 float32 -> uint16 half-float packer (clamps overflow to +-65504). */
export function float32ToFloat16Array(src) {
  const u32 = new Uint32Array(src.buffer, src.byteOffset, src.length);
  const dst = new Uint16Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const bits = u32[i];
    const sign = (bits >>> 16) & 0x8000;
    const exp = (bits >>> 23) & 0xff;
    const mant = bits & 0x7fffff;
    if (exp === 0xff) {
      dst[i] = sign | 0x7c00 | (mant ? (mant >>> 13) | 1 : 0);
    } else if (exp > 142) {
      dst[i] = sign | 0x7bff;
    } else if (exp < 113) {
      if (exp < 103) {
        dst[i] = sign;
      } else {
        const m = mant | 0x800000;
        const shift = 126 - exp;
        dst[i] = sign | ((m + (1 << (shift - 1))) >>> shift);
      }
    } else {
      const rounded = mant + 0x1000;
      if (rounded >= 0x800000) {
        const newExp = exp - 111;
        dst[i] = newExp > 30 ? (sign | 0x7bff) : (sign | (newExp << 10));
      } else {
        dst[i] = sign | ((exp - 112) << 10) | (rounded >>> 13);
      }
    }
  }
  return dst;
}

export class SplatRenderer {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    const gl = (this.gl = canvas.getContext("webgl2", {
      alpha: options.alpha ?? true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
      xrCompatible: canUseXR(),
    }));
    if (!gl) {
      throw new Error(
        "WebGL2 is unavailable. Enable browser hardware acceleration or try a desktop browser.",
      );
    }

    this.textures = [];
    this.textureBytes = 0;
    this.orderCapacity = 0;
    this.lastOrder = null;
    this._fallbackProj = new Float32Array(16);
    this._streamingState = null;
    this._streamHalfScratch = null;
    this._streamFloatScratch = null;

    // Double-buffered offscreen RGBA8 + Depth24/16 Content FBOs (supports 60Hz ATW + 30Hz sliced content)
    this._contentFbos = [
      { fbo: null, colorTex: null, depthRb: null, depthBytesPerPixel: 4, width: 0, height: 0, poseSnapshot: null, hasBgMesh: false, fence: null },
      { fbo: null, colorTex: null, depthRb: null, depthBytesPerPixel: 4, width: 0, height: 0, poseSnapshot: null, hasBgMesh: false, fence: null },
    ];
    this._frontSlot = 0;
    this._backSlot = 1;
    this._hasFrontContent = false;
    this._contentFence = null;
    this._activeContentJob = null;
    this._bgMeshRenderer = null;

    // Active front FBO aliases (keeps readCoverageStats & pollCoverageStatsAsync 100% compatible)
    this._sceneFbo = null;
    this._sceneTex = null;
    this._sceneFboW = 0;
    this._sceneFboH = 0;
    this._lastStereoMode = false;
    this._lastHasDistortion = false;

    // Fast 64x36 coverage probe FBO
    this._covFbo = null;
    this._covTex = null;
    this._covFboW = 0;
    this._covFboH = 0;
    this._covReadBuf = null;
    this._fullSceneReadBuf = null;
    this._fullCanvasReadBuf = null;

    this._coverageConfig = normalizeCoverageConfig(DEFAULT_COVERAGE_CONFIG, options.coverage || null);
    this._lastCoverageConfig = { ...this._coverageConfig };

    this._lastTimings = {
      uploadOrderMs: 0,
      streamUploadMs: 0,
      drawLeftMs: 0,
      drawRightMs: 0,
      distortMs: 0,
      compositeMs: 0,
      displayDrawMs: 0,
      atwAngleDeg: 0,
      drawTotalMs: 0,
      splatsDrawn: 0,
      fboWidth: 0,
      fboHeight: 0,
      vramEstimateBytes: 0,
    };

    this.program = compileProgram(gl, VERTEX, FRAGMENT);
    this.uniforms = Object.fromEntries(
      [
        "positions",
        "velocities",
        "covarianceA",
        "covarianceB",
        "harmonics",
        "view",
        "projection",
        "eye",
        "viewport",
        "time",
        "focal",
        "nearPlane",
        "opacityFloor",
        "maxSplatRadiusPx",
        "minSplatRadiusPx",
        "covInvScale",
        "coefficients",
        "harmonicPointCount",
        "shDegree",
        "useVelocity",
        "timelineMode",
        "coreMask",
        "coreShift",
        "shMask",
        "shShift",
      ].map((name) => [name, gl.getUniformLocation(this.program, name)]),
    );

    this.compositeProgram = compileProgram(gl, FULLSCREEN_VERT, COMPOSITE_FRAG);
    this.compositeUniforms = Object.fromEntries(
      [
        "uSceneTex",
        "uStereoMode",
        "uStereoOutputMode",
        "uCoverageEnabled",
        "uRawCoverageMode",
        "uAtwEnabled",
        "uHasBgMesh",
        "uAtwRotL",
        "uAtwRotR",
        "uAtwTransL",
        "uAtwTransR",
        "uAtwSrcProjL",
        "uAtwSrcProjR",
        "uAtwDstProjL",
        "uAtwDstProjR",
        "uK",
        "uDistortZoom",
        "uLensShiftX",
        "uEyeAspect",
        "uTexelSize",
        "uCoverageThreshold",
        "uCoverageTransition",
        "uBackdropCenter",
        "uBackdropEdge",
        "uVignetteStrength",
        "uWindowBounds",
        "uWindowFeather",
        "uClearRgb",
      ].map((name) => [name, gl.getUniformLocation(this.compositeProgram, name)]),
    );

    this.covProbeProgram = compileProgram(gl, FULLSCREEN_VERT, COV_PROBE_FRAG);
    this.covProbeUniforms = Object.fromEntries(
      [
        "uSceneTex",
        "uStereoMode",
        "uStereoOutputMode",
        "uCoverageEnabled",
        "uTexelSize",
        "uCoverageThreshold",
        "uCoverageTransition",
        "uWindowBounds",
        "uWindowFeather",
      ].map((name) => [name, gl.getUniformLocation(this.covProbeProgram, name)]),
    );

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    this.corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-3, -3, 3, -3, -3, 3, 3, 3]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.order = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.order);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, 0);
    gl.vertexAttribDivisor(1, 1);

    this.quadVao = gl.createVertexArray();
    gl.bindVertexArray(this.quadVao);
    this.quadVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);
  }

  setCoverageConfig(cfg = {}) {
    this._coverageConfig = normalizeCoverageConfig(this._coverageConfig, cfg);
    this._lastCoverageConfig = { ...this._coverageConfig };
    return this.getLastCoverageConfig();
  }

  getLastCoverageConfig() {
    const c = this._lastCoverageConfig || this._coverageConfig;
    return {
      ...c,
      backdropCenter: [...c.backdropCenter],
      backdropEdge: [...c.backdropEdge],
      windowBounds: [...c.windowBounds],
    };
  }

  setBgMeshRenderer(bgMeshRenderer) {
    this._bgMeshRenderer = bgMeshRenderer || null;
    this._updateVramEstimate();
  }

  getBgMeshRenderer() {
    return this._bgMeshRenderer;
  }

  hasFrontContent() {
    return Boolean(this._hasFrontContent && this._contentFbos[this._frontSlot]?.poseSnapshot);
  }

  getFrontPoseSnapshot() {
    return this._contentFbos[this._frontSlot]?.poseSnapshot || null;
  }

  resetAtwState() {
    const gl = this.gl;
    if (this._contentFence) {
      try { gl.deleteSync(this._contentFence); } catch (_) {}
      this._contentFence = null;
    }
    this._activeContentJob = null;
    this._hasFrontContent = false;
    for (const slot of this._contentFbos) {
      if (slot.fence) {
        try { gl.deleteSync(slot.fence); } catch (_) {}
        slot.fence = null;
      }
      slot.poseSnapshot = null;
      slot.hasBgMesh = false;
    }
  }

  isContentGpuIdle() {
    const slot = this._contentFbos[this._backSlot];
    const fence = slot?.fence || this._contentFence;
    if (!fence) return true;
    const gl = this.gl;
    if (typeof gl.clientWaitSync !== "function") {
      try { gl.deleteSync(fence); } catch (_) {}
      if (slot && slot.fence === fence) slot.fence = null;
      if (this._contentFence === fence) this._contentFence = null;
      return true;
    }
    const res = gl.clientWaitSync(fence, 0, 0);
    if (res === gl.ALREADY_SIGNALED || res === gl.CONDITION_SATISFIED || res === gl.WAIT_FAILED) {
      try { gl.deleteSync(fence); } catch (_) {}
      if (slot && slot.fence === fence) slot.fence = null;
      if (this._contentFence === fence) this._contentFence = null;
      return true;
    }
    return false;
  }

  _updateVramEstimate() {
    let fboBytes = this._covFboW * this._covFboH * 4;
    for (const slot of this._contentFbos) {
      if (slot && slot.fbo) {
        fboBytes += slot.width * slot.height * (4 + (slot.depthBytesPerPixel || 4));
      }
    }
    const orderBytes = this.orderCapacity * 4;
    const bgBytes = this._bgMeshRenderer?.getSummary?.()?.vramBytes || 0;
    this._lastTimings.vramEstimateBytes = this.textureBytes + fboBytes + orderBytes + bgBytes;
  }

  makeTexture(values, { halfFloat = false } = {}) {
    const gl = this.gl;
    const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const texels = values.length / 4;
    const width = Math.min(
      max,
      Math.max(1, 2 ** Math.ceil(Math.log2(Math.sqrt(texels)))),
    );
    const height = Math.ceil(texels / width);
    if (height > max) {
      throw new Error("This model exceeds this GPU's texture capacity.");
    }

    const uploadWithFormat = (useHalf) => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const internalFormat = useHalf ? gl.RGBA16F : gl.RGBA32F;
      const uploadType = useHalf ? gl.HALF_FLOAT : gl.FLOAT;
      const uploadData = useHalf ? float32ToFloat16Array(values) : values;
      gl.texStorage2D(gl.TEXTURE_2D, 1, internalFormat, width, height);
      const full = Math.floor(texels / width);
      const tail = texels % width;
      if (full) {
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          0,
          width,
          full,
          gl.RGBA,
          uploadType,
          uploadData.subarray(0, full * width * 4),
        );
      }
      if (tail) {
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          0,
          full,
          tail,
          1,
          gl.RGBA,
          uploadType,
          uploadData.subarray(full * width * 4),
        );
      }
      if (gl.getError() !== gl.NO_ERROR) {
        gl.deleteTexture(texture);
        return null;
      }
      return { texture, bytes: width * height * (useHalf ? 8 : 16), halfFloat: useHalf, width };
    };

    if (halfFloat) {
      const res = uploadWithFormat(true);
      if (res) return res;
    }
    const res = uploadWithFormat(false);
    if (!res) throw new Error("GPU upload failed. Try a smaller model.");
    return res;
  }

  setModel(model, options = {}) {
    const halfFloatVelocity = Boolean(options.halfFloatVelocity);
    const halfFloatCovariance = Boolean(options.halfFloatCovariance);
    let halfFloatHarmonics = Boolean(options.halfFloatHarmonics);

    // Compact harmonics store integer SH palette labels in dc.w. Float16 is only exact
    // for integers up to 2048; preserve RGBA32F when labels > 2048 and SH degree > 0.
    const harmonicPointCount = model.harmonicPointCount ?? 0;
    const effectiveMaxDegree =
      options.maxShDegree !== undefined ? options.maxShDegree : model.degree;
    if (halfFloatHarmonics && harmonicPointCount > 0 && effectiveMaxDegree > 0 && model.coefficients > 1) {
      const paletteCount = Math.round(
        (model.sh.length / 4 - harmonicPointCount) / (model.coefficients - 1),
      );
      if (paletteCount > 2048) {
        halfFloatHarmonics = false;
      }
    }

    // Scale covariance entries by 256.0 before FP16 packing so small Gaussian variances
    // stay in full-precision normal FP16 range (2.4e-7..255.0) while keeping opacity (b.z) unscaled.
    const covScale = halfFloatCovariance ? 256.0 : 1.0;
    let covAArr = model.covarianceA;
    let covBArr = model.covarianceB;
    if (halfFloatCovariance) {
      covAArr = new Float32Array(model.covarianceA.length);
      for (let i = 0; i < covAArr.length; i++) covAArr[i] = model.covarianceA[i] * covScale;
      covBArr = new Float32Array(model.covarianceB.length);
      for (let i = 0; i < covBArr.length; i += 4) {
        covBArr[i] = model.covarianceB[i] * covScale;
        covBArr[i + 1] = model.covarianceB[i + 1] * covScale;
        covBArr[i + 2] = model.covarianceB[i + 2];
        covBArr[i + 3] = model.covarianceB[i + 3];
      }
    }

    const specs = [
      { array: model.positionTime, halfFloat: false },
      { array: model.velocityDuration, halfFloat: halfFloatVelocity },
      { array: covAArr, halfFloat: halfFloatCovariance },
      { array: covBArr, halfFloat: halfFloatCovariance },
      { array: model.sh, halfFloat: halfFloatHarmonics },
    ];

    const created = [];
    const widths = [];
    let totalBytes = 0;
    try {
      for (const spec of specs) {
        const item = this.makeTexture(spec.array, { halfFloat: spec.halfFloat });
        created.push(item.texture);
        widths.push(item.width);
        totalBytes += item.bytes;
      }
    } catch (error) {
      created.forEach((t) => this.gl.deleteTexture(t));
      throw error;
    }

    this.textures.forEach((t) => this.gl.deleteTexture(t));
    this.textures = created;
    this._streamingState = null;
    this._streamHalfScratch = null;
    this._streamFloatScratch = null;
    this._covInvScale = covScale > 1.0 ? 1.0 / covScale : 1.0;
    this._coreTexWidth = Math.max(1, widths[0] || 1);
    this._coreTexShift = Math.round(Math.log2(this._coreTexWidth));
    this._coreTexMask = this._coreTexWidth - 1;
    this._shTexWidth = Math.max(1, widths[4] || 1);
    this._shTexShift = Math.round(Math.log2(this._shTexWidth));
    this._shTexMask = this._shTexWidth - 1;
    this.textureBytes = totalBytes;
    this.coefficients = model.coefficients;
    this.harmonicPointCount = harmonicPointCount;
    this.useVelocity = model.useVelocity;
    this.opacityFloor = model.opacityFloor;
    this.timelineMode = model.timelineMode ?? 0;
    this.lastOrder = null;
    this._updateVramEstimate();
  }

  _allocFixedTexture(width, height, { halfFloat = false } = {}) {
    const gl = this.gl;
    const tryAlloc = (useHalf) => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const internalFormat = useHalf ? gl.RGBA16F : gl.RGBA32F;
      gl.texStorage2D(gl.TEXTURE_2D, 1, internalFormat, width, height);
      if (gl.getError() !== gl.NO_ERROR) {
        gl.deleteTexture(texture);
        return null;
      }
      return {
        texture,
        width,
        height,
        halfFloat: useHalf,
        bytes: width * height * (useHalf ? 8 : 16),
      };
    };

    if (halfFloat) {
      const res = tryAlloc(true);
      if (res) return res;
    }
    const res = tryAlloc(false);
    if (!res) {
      throw new Error(`Streaming texture allocation failed (${width}x${height}).`);
    }
    return res;
  }

  _uploadSubTexels(texture, width, texelCount, data, uploadType, startRow = 0) {
    const gl = this.gl;
    if (texelCount <= 0) return;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    const fullRows = Math.floor(texelCount / width);
    const tail = texelCount % width;
    if (fullRows > 0) {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        startRow,
        width,
        fullRows,
        gl.RGBA,
        uploadType,
        data.subarray(0, fullRows * width * 4),
      );
    }
    if (tail > 0) {
      const tailStart = fullRows * width * 4;
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        startRow + fullRows,
        tail,
        1,
        gl.RGBA,
        uploadType,
        data.subarray(tailStart, texelCount * 4),
      );
    }
  }

  _packFloat32ToHalfScratch(src, elemCount, scaleRgb = 1.0, scaleAll4 = true) {
    if (!this._streamHalfScratch || this._streamHalfScratch.length < elemCount) {
      this._streamHalfScratch = new Uint16Array(elemCount);
    }
    const dst = this._streamHalfScratch;
    const needScale = scaleRgb !== 1.0;
    let srcFloats = src;
    if (needScale) {
      if (!this._streamFloatScratch || this._streamFloatScratch.length < elemCount) {
        this._streamFloatScratch = new Float32Array(elemCount);
      }
      srcFloats = this._streamFloatScratch;
      if (scaleAll4) {
        for (let i = 0; i < elemCount; i++) srcFloats[i] = src[i] * scaleRgb;
      } else {
        for (let i = 0; i < elemCount; i += 4) {
          srcFloats[i] = src[i] * scaleRgb;
          srcFloats[i + 1] = src[i + 1] * scaleRgb;
          srcFloats[i + 2] = src[i + 2];
          srcFloats[i + 3] = src[i + 3];
        }
      }
    }
    const u32 = new Uint32Array(srcFloats.buffer, srcFloats.byteOffset, elemCount);
    for (let i = 0; i < elemCount; i++) {
      const bits = u32[i];
      const sign = (bits >>> 16) & 0x8000;
      const exp = (bits >>> 23) & 0xff;
      const mant = bits & 0x7fffff;
      if (exp === 0xff) {
        dst[i] = sign | 0x7c00 | (mant ? (mant >>> 13) | 1 : 0);
      } else if (exp > 142) {
        dst[i] = sign | 0x7bff;
      } else if (exp < 113) {
        if (exp < 103) {
          dst[i] = sign;
        } else {
          const m = mant | 0x800000;
          const shift = 126 - exp;
          dst[i] = sign | ((m + (1 << (shift - 1))) >>> shift);
        }
      } else {
        const rounded = mant + 0x1000;
        if (rounded >= 0x800000) {
          const newExp = exp - 111;
          dst[i] = newExp > 30 ? (sign | 0x7bff) : (sign | (newExp << 10));
        } else {
          dst[i] = sign | ((exp - 112) << 10) | (rounded >>> 13);
        }
      }
    }
    return dst;
  }

  /**
   * Allocates fixed-capacity WebGL2 textures ONCE for zero-realloc per-frame streaming uploads.
   * Static SH centroid palette is uploaded ONCE at exact row `paletteStartRow`, `x = 0`.
   */
  initStreamingModel(spec, options = {}) {
    const gl = this.gl;
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const maxPoints = Math.max(1, Math.floor(Number(spec?.maxPoints) || 1));
    const degree = clamp(Math.floor(Number(spec?.degree) || 0), 0, 3);
    const coefficients =
      Number.isInteger(spec?.coefficients) && spec.coefficients >= 1
        ? spec.coefficients
        : (degree + 1) ** 2;
    const shPalette = spec?.shPalette || null;
    const shPaletteCount = Math.max(0, Math.floor(Number(spec?.shPaletteCount) || 0));
    const hasPalette = Boolean(coefficients > 1 && shPaletteCount > 0 && shPalette && shPalette.length > 0);
    const opacityFloor = Number(spec?.opacityFloor) || 0;

    const effectiveMaxDegree =
      options.maxShDegree !== undefined ? options.maxShDegree : degree;
    const wantHalfCov = Boolean(options.halfFloatCovariance);
    let wantHalfHarm = Boolean(options.halfFloatHarmonics);
    if (wantHalfHarm && hasPalette && shPaletteCount > 2048 && effectiveMaxDegree > 0 && coefficients > 1) {
      wantHalfHarm = false;
    }

    let coreWidth = Math.min(maxTex, Math.max(1, 2 ** Math.ceil(Math.log2(Math.sqrt(maxPoints)))));
    let coreHeight = Math.ceil(maxPoints / coreWidth);
    while (coreHeight > maxTex && coreWidth < maxTex) {
      coreWidth = Math.min(maxTex, coreWidth * 2);
      coreHeight = Math.ceil(maxPoints / coreWidth);
    }
    if (coreHeight > maxTex) {
      throw new Error("Streaming model exceeds GPU texture capacity.");
    }

    let shWidth = coreWidth;
    let shHeight = coreHeight;
    let alignedHarmonicPointCount = 0;
    let paletteStartRow = coreHeight;
    let paletteTexels = 0;

    if (hasPalette) {
      const rest = coefficients - 1;
      paletteTexels = Math.min(shPaletteCount * rest, Math.floor(shPalette.length / 4));
      const estTotalTexels = maxPoints + paletteTexels;
      shWidth = Math.min(maxTex, Math.max(1, 2 ** Math.ceil(Math.log2(Math.sqrt(Math.max(1, estTotalTexels))))));
      alignedHarmonicPointCount = Math.ceil(maxPoints / shWidth) * shWidth;
      paletteStartRow = alignedHarmonicPointCount / shWidth;
      shHeight = paletteStartRow + Math.ceil(paletteTexels / shWidth);
      while (shHeight > maxTex && shWidth < maxTex) {
        shWidth = Math.min(maxTex, shWidth * 2);
        alignedHarmonicPointCount = Math.ceil(maxPoints / shWidth) * shWidth;
        paletteStartRow = alignedHarmonicPointCount / shWidth;
        shHeight = paletteStartRow + Math.ceil(paletteTexels / shWidth);
      }
      if (shHeight > maxTex) {
        throw new Error("Streaming model harmonics exceed GPU texture capacity.");
      }
    }

    const created = [];
    let posRes, velRes, covARes, covBRes, harmRes;
    try {
      posRes = this._allocFixedTexture(coreWidth, coreHeight, { halfFloat: false });
      created.push(posRes.texture);

      velRes = this._allocFixedTexture(1, 1, { halfFloat: false });
      created.push(velRes.texture);
      gl.bindTexture(gl.TEXTURE_2D, velRes.texture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.FLOAT, new Float32Array(4));

      covARes = this._allocFixedTexture(coreWidth, coreHeight, { halfFloat: wantHalfCov });
      created.push(covARes.texture);
      covBRes = this._allocFixedTexture(coreWidth, coreHeight, { halfFloat: covARes.halfFloat });
      created.push(covBRes.texture);
      // Ensure covA and covB agree on halfFloat if driver rejected RGBA16F on second alloc
      if (covARes.halfFloat !== covBRes.halfFloat) {
        gl.deleteTexture(covARes.texture);
        covARes = this._allocFixedTexture(coreWidth, coreHeight, { halfFloat: false });
        created[2] = covARes.texture;
      }

      harmRes = this._allocFixedTexture(shWidth, shHeight, { halfFloat: wantHalfHarm });
      created.push(harmRes.texture);

      if (hasPalette && paletteTexels > 0) {
        const palSlice = shPalette.subarray(0, paletteTexels * 4);
        const palData = harmRes.halfFloat ? float32ToFloat16Array(palSlice) : palSlice;
        const palType = harmRes.halfFloat ? gl.HALF_FLOAT : gl.FLOAT;
        this._uploadSubTexels(harmRes.texture, shWidth, paletteTexels, palData, palType, paletteStartRow);
      }
    } catch (error) {
      created.forEach((t) => gl.deleteTexture(t));
      throw error;
    }

    this.textures.forEach((t) => gl.deleteTexture(t));
    this.textures = created;

    const actualHalfCov = Boolean(covARes.halfFloat && covBRes.halfFloat);
    const actualHalfHarm = Boolean(harmRes.halfFloat);
    const covScale = actualHalfCov ? 256.0 : 1.0;

    this._covInvScale = actualHalfCov ? 1.0 / covScale : 1.0;
    this._coreTexWidth = coreWidth;
    this._coreTexShift = Math.round(Math.log2(coreWidth));
    this._coreTexMask = coreWidth - 1;
    this._shTexWidth = shWidth;
    this._shTexShift = Math.round(Math.log2(shWidth));
    this._shTexMask = shWidth - 1;
    this.textureBytes = posRes.bytes + velRes.bytes + covARes.bytes + covBRes.bytes + harmRes.bytes;
    this.coefficients = hasPalette ? coefficients : 1;
    this.harmonicPointCount = hasPalette ? alignedHarmonicPointCount : 0;
    this.useVelocity = false;
    this.opacityFloor = opacityFloor;
    this.timelineMode = 2;
    this.lastOrder = null;

    this._streamingState = {
      active: true,
      maxPoints,
      coreWidth,
      coreHeight,
      shWidth,
      shHeight,
      alignedHarmonicPointCount,
      paletteStartRow: hasPalette ? paletteStartRow : shHeight,
      halfFloatCovariance: actualHalfCov,
      halfFloatHarmonics: actualHalfHarm,
      covScale,
    };
    this._streamHalfScratch = null;
    this._streamFloatScratch = null;
    this._updateVramEstimate();
    return {
      ...this._streamingState,
      textureBytes: this.textureBytes,
    };
  }

  /**
   * Zero-realloc per-frame GPU texture upload via `gl.texSubImage2D` for `[0..frame.count)` texels.
   * Never touches the static SH palette rows (`>= paletteStartRow`).
   */
  uploadStreamingFrame(frame) {
    const st = this._streamingState;
    if (!st || !st.active || this.textures.length < 5) {
      throw new Error("Streaming model is not initialized on SplatRenderer.");
    }
    if (!frame || typeof frame.count !== "number") {
      throw new Error("uploadStreamingFrame requires a decoded frame object.");
    }
    const gl = this.gl;
    const t0 = nowMs();
    const count = Math.min(Math.max(0, Math.floor(frame.count)), st.maxPoints);
    if (count === 0) {
      this._lastTimings.streamUploadMs = 0;
      this.lastOrder = null;
      return 0;
    }

    const elemCount = count * 4;

    const unpackHalfToFloatScratch = (srcU16, invScale, scaleAll4) => {
      if (!this._streamFloatScratch || this._streamFloatScratch.length < elemCount) {
        this._streamFloatScratch = new Float32Array(elemCount);
      }
      const dst = this._streamFloatScratch;
      for (let i = 0; i < elemCount; i++) {
        const h = srcU16[i];
        const s = (h & 0x8000) ? -1 : 1;
        const e = (h >>> 10) & 0x1f;
        const m = h & 0x03ff;
        let v;
        if (e === 0) v = s * 5.960464477539063e-8 * m;
        else if (e === 31) v = m ? NaN : s * Infinity;
        else v = s * (1 + m / 1024) * 2 ** (e - 15);
        const lane = i & 3;
        dst[i] = (scaleAll4 || lane < 2) ? v * invScale : v;
      }
      return dst;
    };

    // 1. positions (always RGBA32F)
    this._uploadSubTexels(this.textures[0], st.coreWidth, count, frame.positionTime, gl.FLOAT, 0);

    // 2. covarianceA & covarianceB (pre-packed FP16 Uint16Array fast path OR Float32Array)
    if (st.halfFloatCovariance) {
      if (frame.covarianceA instanceof Uint16Array && frame.covarianceB instanceof Uint16Array) {
        const frameScale = Number(frame.covScale) > 0 ? Number(frame.covScale) : st.covScale;
        this._covInvScale = 1.0 / frameScale;
        this._uploadSubTexels(this.textures[2], st.coreWidth, count, frame.covarianceA, gl.HALF_FLOAT, 0);
        this._uploadSubTexels(this.textures[3], st.coreWidth, count, frame.covarianceB, gl.HALF_FLOAT, 0);
      } else {
        this._covInvScale = 1.0 / st.covScale;
        const covAHalf = this._packFloat32ToHalfScratch(frame.covarianceA, elemCount, st.covScale, true);
        this._uploadSubTexels(this.textures[2], st.coreWidth, count, covAHalf, gl.HALF_FLOAT, 0);
        const covBHalf = this._packFloat32ToHalfScratch(frame.covarianceB, elemCount, st.covScale, false);
        this._uploadSubTexels(this.textures[3], st.coreWidth, count, covBHalf, gl.HALF_FLOAT, 0);
      }
    } else {
      this._covInvScale = 1.0;
      if (frame.covarianceA instanceof Uint16Array && frame.covarianceB instanceof Uint16Array) {
        const invScale = 1.0 / (Number(frame.covScale) > 0 ? Number(frame.covScale) : 256.0);
        const covAF32 = unpackHalfToFloatScratch(frame.covarianceA, invScale, true);
        this._uploadSubTexels(this.textures[2], st.coreWidth, count, covAF32, gl.FLOAT, 0);
        const covBF32 = unpackHalfToFloatScratch(frame.covarianceB, invScale, false);
        this._uploadSubTexels(this.textures[3], st.coreWidth, count, covBF32, gl.FLOAT, 0);
      } else {
        this._uploadSubTexels(this.textures[2], st.coreWidth, count, frame.covarianceA, gl.FLOAT, 0);
        this._uploadSubTexels(this.textures[3], st.coreWidth, count, frame.covarianceB, gl.FLOAT, 0);
      }
    }

    // 3. harmonics DC + sh_label rows ONLY (strictly below static paletteStartRow)
    if (st.halfFloatHarmonics) {
      const shHalf = this._packFloat32ToHalfScratch(frame.shDc, elemCount, 1.0, true);
      this._uploadSubTexels(this.textures[4], st.shWidth, count, shHalf, gl.HALF_FLOAT, 0);
    } else {
      this._uploadSubTexels(this.textures[4], st.shWidth, count, frame.shDc, gl.FLOAT, 0);
    }

    this.lastOrder = null;
    const elapsed = nowMs() - t0;
    this._lastTimings.streamUploadMs = elapsed;
    return elapsed;
  }

  _ensureCanvasSize(resolution = 1, maxDpr = 2) {
    const { canvas } = this;
    const dprCap = clamp(Number(maxDpr) || 2, 1.0, 2.0);
    const dpr = Math.min(dprCap, (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1);
    const cssW = canvas.clientWidth || canvas.width || 1280;
    const cssH = canvas.clientHeight || canvas.height || 720;
    const scale = dpr * clamp(Number(resolution) || 1, 0.25, 2.0);
    const width = Math.max(2, Math.round(cssW * scale));
    const height = Math.max(2, Math.round(cssH * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    return { width, height, dpr, scale };
  }

  _syncFrontAliases() {
    const front = this._contentFbos[this._frontSlot];
    this._sceneFbo = front?.fbo || null;
    this._sceneTex = front?.colorTex || null;
    this._sceneFboW = front?.width || 0;
    this._sceneFboH = front?.height || 0;
  }

  _ensureContentSlot(slotIndex, width, height) {
    const gl = this.gl;
    const slot = this._contentFbos[slotIndex];
    if (slot.fbo && slot.width === width && slot.height === height) return slot;

    if (slot.colorTex) gl.deleteTexture(slot.colorTex);
    if (slot.depthRb) gl.deleteRenderbuffer(slot.depthRb);
    if (slot.fbo) gl.deleteFramebuffer(slot.fbo);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

    let depthRb = gl.createRenderbuffer();
    let depthBytesPerPixel = 4;
    gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);

    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      // Fallback to 16-bit depth renderbuffer for mobile drivers lacking DEPTH_COMPONENT24 FBO support
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, width, height);
      depthBytesPerPixel = 2;
    }

    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    slot.fbo = fbo;
    slot.colorTex = tex;
    slot.depthRb = depthRb;
    slot.depthBytesPerPixel = depthBytesPerPixel;
    slot.width = width;
    slot.height = height;
    slot.poseSnapshot = null;
    slot.hasBgMesh = false;

    if (slotIndex === this._frontSlot) {
      this._syncFrontAliases();
    }
    this._updateVramEstimate();
    return slot;
  }

  _ensureSceneFbo(width, height) {
    const slot = this._ensureContentSlot(this._frontSlot, width, height);
    this._syncFrontAliases();
    return slot;
  }

  _ensureCovFbo(width, height) {
    const gl = this.gl;
    if (this._covFbo && this._covFboW === width && this._covFboH === height) return;
    if (this._covFence) {
      try { gl.deleteSync(this._covFence); } catch (_) {}
      this._covFence = null;
    }
    if (this._covPbo) gl.deleteBuffer(this._covPbo);
    this._covPbo = null;
    this._covPboMeta = null;
    if (this._covTex) gl.deleteTexture(this._covTex);
    if (this._covFbo) gl.deleteFramebuffer(this._covFbo);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this._covTex = tex;
    this._covFbo = fbo;
    this._covFboW = width;
    this._covFboH = height;
    this._covReadBuf = new Uint8Array(width * height * 4);
    // Async WebGL2 PIXEL_PACK_BUFFER for zero-stall coverage probing during RAF
    if (typeof gl.PIXEL_PACK_BUFFER === "number" && typeof gl.fenceSync === "function") {
      const pbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, width * height * 4, gl.STREAM_READ);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this._covPbo = pbo;
      this._covPboMeta = null;
    }
    this._updateVramEstimate();
  }

  _uploadOrder(order) {
    const gl = this.gl;
    if (!order || order.length === 0) return 0;
    if (this.lastOrder === order) return 0;
    const t0 = nowMs();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.order);
    if (order.length > this.orderCapacity) {
      this.orderCapacity = Math.max(order.length, Math.ceil(this.orderCapacity * 1.25));
      gl.bufferData(gl.ARRAY_BUFFER, this.orderCapacity * 4, gl.DYNAMIC_DRAW);
      this._updateVramEstimate();
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, order);
    this.lastOrder = order;
    return nowMs() - t0;
  }

  _bindSplatProgramAndTextures(time, degree, maxSplatRadiusPx, minSplatRadiusPx = 0.25) {
    const gl = this.gl;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    const u = this.uniforms;
    const texNames = ["positions", "velocities", "covarianceA", "covarianceB", "harmonics"];
    for (let i = 0; i < 5; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[i]);
      gl.uniform1i(u[texNames[i]], i);
    }
    gl.uniform1f(u.time, time);
    gl.uniform1i(u.coefficients, this.coefficients);
    gl.uniform1i(u.harmonicPointCount, this.harmonicPointCount);
    gl.uniform1i(u.shDegree, clamp(Math.floor(degree ?? 0), 0, 3));
    gl.uniform1i(u.useVelocity, this.useVelocity ? 1 : 0);
    gl.uniform1i(u.timelineMode, this.timelineMode);
    gl.uniform1i(u.coreMask, this._coreTexMask ?? 0);
    gl.uniform1i(u.coreShift, this._coreTexShift ?? 0);
    gl.uniform1i(u.shMask, this._shTexMask ?? 0);
    gl.uniform1i(u.shShift, this._shTexShift ?? 0);
    gl.uniform1f(u.opacityFloor, this.opacityFloor);
    gl.uniform1f(u.maxSplatRadiusPx, maxSplatRadiusPx > 0 ? maxSplatRadiusPx : 512.0);
    gl.uniform1f(u.covInvScale, this._covInvScale ?? 1.0);
    const minR =
      Number.isFinite(Number(minSplatRadiusPx)) && Number(minSplatRadiusPx) > 0
        ? Number(minSplatRadiusPx)
        : 0.25;
    gl.uniform1f(u.minSplatRadiusPx, minR);
  }

  _resolveCameraProjection(camera, width, height) {
    if (camera?.projection) return camera.projection;
    const f = 1 / Math.tan((camera?.fov || Math.PI / 4) / 2);
    const p = new Float32Array(16);
    p[0] = (f * height) / Math.max(1, width);
    p[5] = f;
    p[10] = -1;
    p[11] = -1;
    p[14] = -2 * (camera?.near || 0.01);
    return p;
  }

  _makeCameraSnapshot(camera, overscan, width, height) {
    if (!camera) return null;
    const baseProj = this._resolveCameraProjection(camera, width, height);
    const proj = overscan > 1.0001 ? scaleProjectionForOverscan(baseProj, overscan) : new Float32Array(baseProj);
    return {
      ...camera,
      view: new Float32Array(camera.view),
      projection: proj,
      eye: camera.eye ? new Float32Array(camera.eye) : new Float32Array(3),
    };
  }

  _drawEyeBound(orderLength, camera, viewport, startInstance = 0) {
    const gl = this.gl;
    const u = this.uniforms;
    const { x, y, width, height } = viewport;
    gl.viewport(x, y, width, height);
    gl.uniformMatrix4fv(u.view, false, camera.view);
    let projection = camera.projection;
    if (!projection) {
      const f = 1 / Math.tan((camera.fov || Math.PI / 4) / 2);
      const p = this._fallbackProj;
      p.fill(0);
      p[0] = (f * height) / Math.max(1, width);
      p[5] = f;
      p[10] = -1;
      p[11] = -1;
      p[14] = -2 * (camera.near || 0.01);
      projection = p;
    }
    gl.uniformMatrix4fv(u.projection, false, projection);
    gl.uniform3fv(u.eye, camera.eye);
    gl.uniform2f(u.viewport, width, height);
    gl.uniform2f(u.focal, (width * projection[0]) / 2, (height * projection[5]) / 2);
    gl.uniform1f(u.nearPlane, camera.near ?? 0.01);
    if (orderLength > 0) {
      if (startInstance > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.order);
        gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, startInstance * 4);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, orderLength);
        gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, 0);
      } else {
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, orderLength);
      }
    }
  }

  /**
   * Shared-depth 2-pass eye renderer:
   * - With BG mesh: Pass 1 renders layered GLB mesh (depth write ON, exact sRGB) into shared depth buffer;
   *   Pass 2 renders 4DGS person splats (depth test LEQUAL, depth write OFF, premultiplied alpha-over).
   * - Without BG mesh: legacy 3DGS-only path (clear [0,0,0,0], depth test OFF, exact coverage alpha).
   */
  _drawEyeContent(
    orderLen,
    camera,
    viewport,
    {
      time = 0,
      degree = 0,
      maxSplatRadiusPx = 512.0,
      minSplatRadiusPx = 0.25,
      bgMeshRenderer = undefined,
      virtualBoxOverlay = null,
      virtualBoxSpec = null,
      clearEye = true,
      startInstance = 0,
      instanceCount = orderLen,
    } = {},
  ) {
    const gl = this.gl;
    const activeBg = bgMeshRenderer !== undefined ? bgMeshRenderer : this._bgMeshRenderer;
    const useBg = Boolean(activeBg && typeof activeBg.hasMesh === "function" && activeBg.hasMesh());

    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(viewport.x, viewport.y, viewport.width, viewport.height);

    if (clearEye) {
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      if (useBg) {
        gl.clearColor(0.062, 0.066, 0.082, 1.0);
        gl.clearDepth(1.0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        // Pass 1: Layered background/foreground mesh writes shared depth & unlit sRGB color
        activeBg.draw(camera, viewport, { polygonOffset: true });
      } else {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
    }

    // Pass 2: 4DGS person splats (depth-tested against Pass 1 when BG mesh active)
    if (this.textures.length > 0 && instanceCount > 0) {
      if (useBg) {
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(false);
      } else {
        gl.disable(gl.DEPTH_TEST);
        gl.depthMask(false);
      }
      this._bindSplatProgramAndTextures(time, degree, maxSplatRadiusPx, minSplatRadiusPx);
      this._drawEyeBound(instanceCount, camera, viewport, startInstance);
    }

    // Pass 3 (optional): Subtle 3D recessed virtual diorama box overlay on final slice of this eye
    if (
      virtualBoxOverlay &&
      virtualBoxSpec &&
      typeof virtualBoxOverlay.draw === "function" &&
      startInstance + instanceCount >= orderLen
    ) {
      virtualBoxOverlay.draw(camera, viewport, virtualBoxSpec, { depthTest: false });
    }

    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.disable(gl.SCISSOR_TEST);
    return useBg;
  }

  /**
   * Begins a sliced double-buffered content frame into `_contentFbos[_backSlot]`.
   * Both stereo eyes share the exact same `time` and pose snapshot for strict stereo sync.
   */
  beginContentFrame({
    stereoMode = false,
    stereoOutputMode = "mono",
    leftCam = null,
    rightCam = null,
    monoCam = null,
    time = 0,
    degree = 0,
    resolution = 1,
    maxDpr = 2,
    maxSplatRadiusPx = 512.0,
    minSplatRadiusPx = 0.25,
    overscan = 1.0,
    order = null,
    bgMeshRenderer = undefined,
    virtualBoxOverlay = null,
    virtualBoxSpec = null,
  } = {}) {
    const activeBg = bgMeshRenderer !== undefined ? bgMeshRenderer : this._bgMeshRenderer;
    const useBg = Boolean(activeBg && typeof activeBg.hasMesh === "function" && activeBg.hasMesh());
    if (!this.textures.length && !useBg) return false;

    const { width, height, scale } = this._ensureCanvasSize(resolution, maxDpr);
    this._ensureContentSlot(this._backSlot, width, height);
    const uploadMs = this._uploadOrder(order);
    const ov = clamp(Number(overscan) || 1.0, 1.0, 1.35);
    const halfW = width >> 1;
    const rightW = width - halfW;

    this._activeContentJob = {
      slotIndex: this._backSlot,
      stereoMode: Boolean(stereoMode),
      stereoOutputMode: String(stereoOutputMode || (stereoMode ? "vr_sbs" : "mono")),
      width,
      height,
      scale,
      leftCam: stereoMode ? this._makeCameraSnapshot(leftCam, ov, halfW, height) : null,
      rightCam: stereoMode ? this._makeCameraSnapshot(rightCam, ov, rightW, height) : null,
      monoCam: stereoMode ? null : this._makeCameraSnapshot(monoCam, ov, width, height),
      time,
      degree,
      maxSplatRadiusPx,
      minSplatRadiusPx,
      overscan: ov,
      orderLen: order ? order.length : 0,
      bgMeshRenderer: activeBg,
      virtualBoxOverlay,
      virtualBoxSpec,
      hasBgMesh: useBg,
      uploadMs,
      drawLeftMs: 0,
      drawRightMs: 0,
      startedAtMs: nowMs(),
    };
    return true;
  }

  /**
   * Renders slice `sliceIndex` of `totalSlices` for the active back-slot content job,
   * and places a non-blocking WebGL2 fenceSync so callers can pace GPU work across vsyncs.
   */
  renderContentSlice(sliceIndex = 0, totalSlices = 1) {
    const job = this._activeContentJob;
    if (!job) return { ok: false, drawMs: 0 };
    const gl = this.gl;
    const slot = this._contentFbos[job.slotIndex];
    if (!slot || !slot.fbo) return { ok: false, drawMs: 0 };

    const nSlices = Math.max(1, Math.floor(Number(totalSlices) || 1));
    const idx = clamp(Math.floor(Number(sliceIndex) || 0), 0, nSlices - 1);
    const halfW = job.width >> 1;
    const rightW = job.width - halfW;
    const orderLen = job.orderLen;
    const drawOptsBase = {
      time: job.time,
      degree: job.degree,
      maxSplatRadiusPx: job.maxSplatRadiusPx,
      minSplatRadiusPx: job.minSplatRadiusPx,
      bgMeshRenderer: job.bgMeshRenderer,
      virtualBoxOverlay: job.virtualBoxOverlay,
      virtualBoxSpec: job.virtualBoxSpec,
    };

    const t0 = nowMs();
    gl.bindFramebuffer(gl.FRAMEBUFFER, slot.fbo);

    if (job.stereoMode) {
      if (nSlices === 1) {
        const tL = nowMs();
        this._drawEyeContent(orderLen, job.leftCam, { x: 0, y: 0, width: halfW, height: job.height }, { ...drawOptsBase, clearEye: true, startInstance: 0, instanceCount: orderLen });
        job.drawLeftMs += nowMs() - tL;
        const tR = nowMs();
        this._drawEyeContent(orderLen, job.rightCam, { x: halfW, y: 0, width: rightW, height: job.height }, { ...drawOptsBase, clearEye: true, startInstance: 0, instanceCount: orderLen });
        job.drawRightMs += nowMs() - tR;
      } else if (nSlices === 2) {
        if (idx === 0) {
          const tL = nowMs();
          this._drawEyeContent(orderLen, job.leftCam, { x: 0, y: 0, width: halfW, height: job.height }, { ...drawOptsBase, clearEye: true, startInstance: 0, instanceCount: orderLen });
          job.drawLeftMs += nowMs() - tL;
        } else {
          const tR = nowMs();
          this._drawEyeContent(orderLen, job.rightCam, { x: halfW, y: 0, width: rightW, height: job.height }, { ...drawOptsBase, clearEye: true, startInstance: 0, instanceCount: orderLen });
          job.drawRightMs += nowMs() - tR;
        }
      } else {
        const leftSlices = Math.ceil(nSlices / 2);
        const rightSlices = Math.max(1, nSlices - leftSlices);
        if (idx < leftSlices) {
          const start = Math.floor((idx * orderLen) / leftSlices);
          const end = Math.floor(((idx + 1) * orderLen) / leftSlices);
          const tL = nowMs();
          this._drawEyeContent(orderLen, job.leftCam, { x: 0, y: 0, width: halfW, height: job.height }, { ...drawOptsBase, clearEye: idx === 0, startInstance: start, instanceCount: Math.max(0, end - start) });
          job.drawLeftMs += nowMs() - tL;
        } else {
          const rIdx = idx - leftSlices;
          const start = Math.floor((rIdx * orderLen) / rightSlices);
          const end = Math.floor(((rIdx + 1) * orderLen) / rightSlices);
          const tR = nowMs();
          this._drawEyeContent(orderLen, job.rightCam, { x: halfW, y: 0, width: rightW, height: job.height }, { ...drawOptsBase, clearEye: rIdx === 0, startInstance: start, instanceCount: Math.max(0, end - start) });
          job.drawRightMs += nowMs() - tR;
        }
      }
    } else {
      const start = Math.floor((idx * orderLen) / nSlices);
      const end = Math.floor(((idx + 1) * orderLen) / nSlices);
      const tM = nowMs();
      this._drawEyeContent(orderLen, job.monoCam, { x: 0, y: 0, width: job.width, height: job.height }, { ...drawOptsBase, clearEye: idx === 0, startInstance: start, instanceCount: Math.max(0, end - start) });
      job.drawLeftMs += nowMs() - tM;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.flush();

    return { ok: true, sliceIndex: idx, totalSlices: nSlices, drawMs: nowMs() - t0 };
  }

  /**
   * Commits the completed back-slot content frame to the active front slot (atomic swap),
   * and attaches a non-blocking per-slot WebGL2 fenceSync so double-buffered content frames
   * overlap cleanly at 30Hz while still applying GPU backpressure if the GPU falls behind.
   */
  finishContentFrame(completedAtMs = nowMs()) {
    const job = this._activeContentJob;
    if (!job) return false;
    const slot = this._contentFbos[job.slotIndex];
    if (!slot) {
      this._activeContentJob = null;
      return false;
    }

    const gl = this.gl;
    if (typeof gl.fenceSync === "function") {
      if (slot.fence) {
        try { gl.deleteSync(slot.fence); } catch (_) {}
      }
      slot.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
    }

    slot.hasBgMesh = job.hasBgMesh;
    slot.poseSnapshot = {
      stereoMode: job.stereoMode,
      stereoOutputMode: job.stereoOutputMode || (job.stereoMode ? "vr_sbs" : "mono"),
      leftView: job.leftCam ? new Float32Array(job.leftCam.view) : null,
      leftProj: job.leftCam ? new Float32Array(job.leftCam.projection) : null,
      leftEye: job.leftCam?.eye ? new Float32Array(job.leftCam.eye) : null,
      rightView: job.rightCam ? new Float32Array(job.rightCam.view) : null,
      rightProj: job.rightCam ? new Float32Array(job.rightCam.projection) : null,
      rightEye: job.rightCam?.eye ? new Float32Array(job.rightCam.eye) : null,
      monoView: job.monoCam ? new Float32Array(job.monoCam.view) : null,
      monoProj: job.monoCam ? new Float32Array(job.monoCam.projection) : null,
      monoEye: job.monoCam?.eye ? new Float32Array(job.monoCam.eye) : null,
      overscan: job.overscan,
      width: job.width,
      height: job.height,
      renderedAtMs: completedAtMs,
      timelineTime: job.time,
      hasBgMesh: job.hasBgMesh,
    };

    const prevFront = this._frontSlot;
    this._frontSlot = job.slotIndex;
    this._backSlot = prevFront === job.slotIndex ? (job.slotIndex ^ 1) : prevFront;
    this._hasFrontContent = true;
    this._lastStereoMode = job.stereoMode;
    this._syncFrontAliases();

    this._lastTimings.uploadOrderMs = job.uploadMs;
    this._lastTimings.drawLeftMs = job.drawLeftMs;
    this._lastTimings.drawRightMs = job.drawRightMs;
    this._lastTimings.splatsDrawn = job.orderLen;
    this._lastTimings.fboWidth = job.width;
    this._lastTimings.fboHeight = job.height;
    this._lastTimings.drawTotalMs = job.uploadMs + job.drawLeftMs + job.drawRightMs + (this._lastTimings.compositeMs || 0);
    this._updateVramEstimate();

    this._activeContentJob = null;
    return true;
  }

  _compositeToCanvas({
    width,
    height,
    stereoMode = false,
    stereoOutputMode = 0,
    k1 = 0,
    k2 = 0,
    distortZoom = 1.0,
    lensShiftX = 0,
    eyeAspect = 1.0,
    covCfg,
    rawCoverageMode = false,
    clearColor = [10 / 255, 10 / 255, 10 / 255, 1],
    atwEnabled = false,
    hasBgMesh = false,
    atwRotL = IDENTITY_MAT3,
    atwRotR = IDENTITY_MAT3,
    atwTransL = ZERO_VEC3,
    atwTransR = ZERO_VEC3,
    atwSrcProjL = DEFAULT_PROJ_VEC4,
    atwSrcProjR = DEFAULT_PROJ_VEC4,
    atwDstProjL = DEFAULT_PROJ_VEC4,
    atwDstProjR = DEFAULT_PROJ_VEC4,
    sourceTex = null,
    sourceW = 0,
    sourceH = 0,
  }) {
    const gl = this.gl;
    const u = this.compositeUniforms;
    const tex = sourceTex || this._sceneTex;
    const texW = sourceW || this._sceneFboW;
    const texH = sourceH || this._sceneFboH;
    const outModeInt =
      typeof stereoOutputMode === "number"
        ? stereoOutputMode
        : stereoOutputMode === "anaglyph"
          ? 2
          : stereoOutputMode === "sbs_half"
            ? 3
            : stereoOutputMode === "sbs_full"
              ? 4
              : stereoOutputMode === "top_bottom"
                ? 5
                : stereoMode
                  ? 1
                  : 0;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    gl.useProgram(this.compositeProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(u.uSceneTex, 0);
    gl.uniform1i(u.uStereoMode, stereoMode ? 1 : 0);
    if (u.uStereoOutputMode) gl.uniform1i(u.uStereoOutputMode, outModeInt);
    gl.uniform1i(u.uCoverageEnabled, covCfg.enabled ? 1 : 0);
    gl.uniform1i(u.uRawCoverageMode, rawCoverageMode ? 1 : 0);
    gl.uniform1i(u.uAtwEnabled, atwEnabled ? 1 : 0);
    gl.uniform1i(u.uHasBgMesh, hasBgMesh ? 1 : 0);
    gl.uniformMatrix3fv(u.uAtwRotL, false, atwRotL);
    gl.uniformMatrix3fv(u.uAtwRotR, false, atwRotR);
    gl.uniform3fv(u.uAtwTransL, atwTransL);
    gl.uniform3fv(u.uAtwTransR, atwTransR);
    gl.uniform4f(u.uAtwSrcProjL, atwSrcProjL[0], atwSrcProjL[1], atwSrcProjL[2], atwSrcProjL[3]);
    gl.uniform4f(u.uAtwSrcProjR, atwSrcProjR[0], atwSrcProjR[1], atwSrcProjR[2], atwSrcProjR[3]);
    gl.uniform4f(u.uAtwDstProjL, atwDstProjL[0], atwDstProjL[1], atwDstProjL[2], atwDstProjL[3]);
    gl.uniform4f(u.uAtwDstProjR, atwDstProjR[0], atwDstProjR[1], atwDstProjR[2], atwDstProjR[3]);
    gl.uniform2f(u.uK, k1, k2);
    if (u.uDistortZoom) gl.uniform1f(u.uDistortZoom, Math.max(1.0, Number(distortZoom) || 1.0));
    gl.uniform1f(u.uLensShiftX, lensShiftX);
    gl.uniform1f(u.uEyeAspect, eyeAspect);
    gl.uniform2f(u.uTexelSize, 1.0 / Math.max(1, texW), 1.0 / Math.max(1, texH));
    gl.uniform1f(u.uCoverageThreshold, covCfg.threshold);
    gl.uniform1f(u.uCoverageTransition, covCfg.transition);
    gl.uniform3f(u.uBackdropCenter, covCfg.backdropCenter[0], covCfg.backdropCenter[1], covCfg.backdropCenter[2]);
    gl.uniform3f(u.uBackdropEdge, covCfg.backdropEdge[0], covCfg.backdropEdge[1], covCfg.backdropEdge[2]);
    gl.uniform1f(u.uVignetteStrength, covCfg.vignetteStrength);
    gl.uniform4f(
      u.uWindowBounds,
      covCfg.windowBounds[0],
      covCfg.windowBounds[1],
      covCfg.windowBounds[2],
      covCfg.windowBounds[3],
    );
    gl.uniform1f(u.uWindowFeather, covCfg.windowFeather);
    gl.uniform3f(u.uClearRgb, clearColor[0] ?? 0, clearColor[1] ?? 0, clearColor[2] ?? 0);
    gl.bindVertexArray(this.quadVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  /**
   * 60Hz Rotational Asynchronous Timewarp (ATW) + Optional Barrel Distortion display pass.
   * Reprojects the latest completed front-slot content FBO into `displayCamFrame` in <1ms.
   */
  renderDisplayAtw(displayCamFrame, opts = {}) {
    const front = this._contentFbos[this._frontSlot];
    const snap = front?.poseSnapshot;
    if (!this._hasFrontContent || !front?.colorTex || !snap) {
      return { atwAngleDeg: 0, displayDrawMs: 0, valid: false };
    }

    const stereoMode = Boolean(snap.stereoMode);
    const stereoOutputMode = String(opts.stereoOutputMode || snap.stereoOutputMode || (stereoMode ? "vr_sbs" : "mono"));
    const isWindowStereoOut =
      stereoOutputMode === "anaglyph" ||
      stereoOutputMode === "sbs_half" ||
      stereoOutputMode === "sbs_full" ||
      stereoOutputMode === "top_bottom";
    const covCfg = normalizeCoverageConfig(this._coverageConfig, opts.coverage || null);
    this._lastCoverageConfig = covCfg;
    const calib = opts.calib || null;
    const k1 = stereoMode && !isWindowStereoOut && calib ? Number(calib.k1) || 0 : 0;
    const k2 = stereoMode && !isWindowStereoOut && calib ? Number(calib.k2) || 0 : 0;
    const useDistortion = stereoMode && !isWindowStereoOut && (Math.abs(k1) > 1e-4 || Math.abs(k2) > 1e-4);
    const distortZoom = useDistortion
      ? clamp(1.0 + Math.max(0, k1) * 1.15 + Math.max(0, k2) * 1.35, 1.0, 1.45)
      : 1.0;
    this._lastStereoMode = stereoMode;
    this._lastHasDistortion = useDistortion;

    const width = this.canvas.width || snap.width;
    const height = this.canvas.height || snap.height;
    const halfW = width >> 1;
    const eyeAspect = stereoMode ? Math.max(0.1, halfW / Math.max(1, height)) : Math.max(0.1, width / Math.max(1, height));

    let ndcLensShiftLeft = 0;
    if (stereoMode && calib) {
      if (Number.isFinite(calib.ndcLensShiftLeft)) {
        ndcLensShiftLeft = calib.ndcLensShiftLeft;
      } else if (calib.lensDistancePx > 0) {
        const dpr = Math.min(2, (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1);
        const resScale = Number(opts.resolution) || 1;
        const lensPx = calib.lensDistancePx * dpr * resScale;
        ndcLensShiftLeft = clamp(1.0 - lensPx / Math.max(1, halfW), -0.45, 0.45);
      }
    }

    const atwEnabled = opts.atwEnabled !== false;
    const refDepthM = Math.max(0.5, Number(opts.refDepthM) || 1.0);
    let rotL = IDENTITY_MAT3;
    let rotR = IDENTITY_MAT3;
    let transL = ZERO_VEC3;
    let transR = ZERO_VEC3;
    let srcProjL = DEFAULT_PROJ_VEC4;
    let srcProjR = DEFAULT_PROJ_VEC4;
    let dstProjL = DEFAULT_PROJ_VEC4;
    let dstProjR = DEFAULT_PROJ_VEC4;
    let atwAngleDeg = 0;

    if (atwEnabled && displayCamFrame) {
      if (stereoMode && snap.leftView && snap.rightView && displayCamFrame.leftCam && displayCamFrame.rightCam) {
        const rL = computeAtwDeltaRotation(snap.leftView, displayCamFrame.leftCam.view);
        const rR = computeAtwDeltaRotation(snap.rightView, displayCamFrame.rightCam.view);
        rotL = rL.matrix;
        rotR = rR.matrix;
        transL = computeAtwDeltaTranslation(snap.leftView, snap.leftEye, displayCamFrame.leftCam.eye, refDepthM);
        transR = computeAtwDeltaTranslation(snap.rightView, snap.rightEye, displayCamFrame.rightCam.eye, refDepthM);
        atwAngleDeg = Math.max(rL.angleDeg, rR.angleDeg);
        const dlP = this._resolveCameraProjection(displayCamFrame.leftCam, halfW, height);
        const drP = this._resolveCameraProjection(displayCamFrame.rightCam, width - halfW, height);
        srcProjL = [snap.leftProj[0], snap.leftProj[5], snap.leftProj[8], snap.leftProj[9]];
        srcProjR = [snap.rightProj[0], snap.rightProj[5], snap.rightProj[8], snap.rightProj[9]];
        dstProjL = [dlP[0] / distortZoom, dlP[5] / distortZoom, dlP[8], dlP[9]];
        dstProjR = [drP[0] / distortZoom, drP[5] / distortZoom, drP[8], drP[9]];
      } else if (!stereoMode && snap.monoView && displayCamFrame.cam) {
        const rM = computeAtwDeltaRotation(snap.monoView, displayCamFrame.cam.view);
        rotL = rM.matrix;
        rotR = rM.matrix;
        transL = computeAtwDeltaTranslation(snap.monoView, snap.monoEye, displayCamFrame.cam.eye, refDepthM);
        transR = transL;
        atwAngleDeg = rM.angleDeg;
        const dmP = this._resolveCameraProjection(displayCamFrame.cam, width, height);
        srcProjL = [snap.monoProj[0], snap.monoProj[5], snap.monoProj[8], snap.monoProj[9]];
        srcProjR = srcProjL;
        dstProjL = [dmP[0], dmP[5], dmP[8], dmP[9]];
        dstProjR = dstProjL;
      }
    }

    const t0 = nowMs();
    this._compositeToCanvas({
      width,
      height,
      stereoMode,
      stereoOutputMode,
      k1: useDistortion ? k1 : 0,
      k2: useDistortion ? k2 : 0,
      distortZoom,
      lensShiftX: ndcLensShiftLeft,
      eyeAspect,
      covCfg,
      rawCoverageMode: Boolean(opts.rawCoverageMode),
      clearColor: opts.clearColor ?? (stereoMode ? [5 / 255, 5 / 255, 7 / 255, 1] : [10 / 255, 10 / 255, 10 / 255, 1]),
      atwEnabled,
      hasBgMesh: Boolean(snap.hasBgMesh),
      atwRotL: rotL,
      atwRotR: rotR,
      atwTransL: transL,
      atwTransR: transR,
      atwSrcProjL: srcProjL,
      atwSrcProjR: srcProjR,
      atwDstProjL: dstProjL,
      atwDstProjR: dstProjR,
      sourceTex: front.colorTex,
      sourceW: front.width,
      sourceH: front.height,
    });
    const displayDrawMs = nowMs() - t0;

    this._lastTimings.compositeMs = displayDrawMs;
    this._lastTimings.displayDrawMs = displayDrawMs;
    this._lastTimings.distortMs = useDistortion ? displayDrawMs : 0;
    this._lastTimings.atwAngleDeg = atwAngleDeg;

    return { atwAngleDeg, displayDrawMs, valid: true };
  }

  beginXRFrame(layer) {
    this.beginClear(layer.framebuffer, [0, 0, 0, 0]);
  }

  beginClear(framebuffer = null, clearColor = [10 / 255, 10 / 255, 10 / 255, 1]) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3] ?? 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  drawEyeIntoViewport(order, camera, time, degree, viewport, opts = {}) {
    if (!this.textures.length) return;
    const gl = this.gl;
    const maxSplatRadiusPx = opts.maxSplatRadiusPx ?? 512.0;
    const minSplatRadiusPx = opts.minSplatRadiusPx ?? 0.25;
    const uploadMs = this._uploadOrder(order);
    const tDraw = nowMs();
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(viewport.x, viewport.y, viewport.width, viewport.height);
    this._bindSplatProgramAndTextures(time, degree, maxSplatRadiusPx, minSplatRadiusPx);
    this._drawEyeBound(order ? order.length : 0, camera, viewport);
    gl.disable(gl.SCISSOR_TEST);
    const drawMs = nowMs() - tDraw;
    this._lastTimings.uploadOrderMs = uploadMs;
    this._lastTimings.drawLeftMs = drawMs;
    this._lastTimings.drawRightMs = 0;
    this._lastTimings.distortMs = 0;
    this._lastTimings.compositeMs = 0;
    this._lastTimings.drawTotalMs = uploadMs + drawMs;
    this._lastTimings.splatsDrawn = order ? order.length : 0;
    this._lastTimings.fboWidth = viewport.width;
    this._lastTimings.fboHeight = viewport.height;
    this._updateVramEstimate();
  }

  drawMono(order, camera, time, degree, opts = {}) {
    const activeBg = opts.bgMeshRenderer !== undefined ? opts.bgMeshRenderer : this._bgMeshRenderer;
    const useBg = Boolean(activeBg && typeof activeBg.hasMesh === "function" && activeBg.hasMesh());
    if (!this.textures.length && !useBg) return;
    const gl = this.gl;
    const resolution = opts.resolution ?? 1;
    const maxSplatRadiusPx = opts.maxSplatRadiusPx ?? 512.0;
    const minSplatRadiusPx = opts.minSplatRadiusPx ?? 0.25;
    const clearColor = opts.clearColor ?? [10 / 255, 10 / 255, 10 / 255, 1];
    const covCfg = normalizeCoverageConfig(this._coverageConfig, opts.coverage || null);
    const rawCoverageMode = Boolean(opts.rawCoverageMode);
    this._lastCoverageConfig = covCfg;
    this._lastStereoMode = false;
    this._lastHasDistortion = false;

    const { width, height } = this._ensureCanvasSize(resolution);
    const tTotal = nowMs();

    const slot = this._ensureContentSlot(this._frontSlot, width, height);
    this._syncFrontAliases();
    const uploadMs = this._uploadOrder(order);
    const orderLen = order ? order.length : 0;
    const camSnap = this._makeCameraSnapshot(camera, 1.0, width, height);

    const tDraw = nowMs();
    gl.bindFramebuffer(gl.FRAMEBUFFER, slot.fbo);
    const renderedBg = this._drawEyeContent(orderLen, camSnap, { x: 0, y: 0, width, height }, {
      time,
      degree,
      maxSplatRadiusPx,
      minSplatRadiusPx,
      bgMeshRenderer: activeBg,
      virtualBoxOverlay: opts.virtualBoxOverlay || null,
      virtualBoxSpec: opts.virtualBoxSpec || null,
      clearEye: true,
      startInstance: 0,
      instanceCount: orderLen,
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const drawMs = nowMs() - tDraw;

    slot.hasBgMesh = renderedBg;
    slot.poseSnapshot = {
      stereoMode: false,
      leftView: null,
      leftProj: null,
      rightView: null,
      rightProj: null,
      monoView: new Float32Array(camSnap.view),
      monoProj: new Float32Array(camSnap.projection),
      overscan: 1.0,
      width,
      height,
      renderedAtMs: nowMs(),
      timelineTime: time,
      hasBgMesh: renderedBg,
    };
    this._hasFrontContent = true;

    const tComp = nowMs();
    this._compositeToCanvas({
      width,
      height,
      stereoMode: false,
      k1: 0,
      k2: 0,
      lensShiftX: 0,
      eyeAspect: Math.max(0.1, width / height),
      covCfg,
      rawCoverageMode,
      clearColor,
      atwEnabled: false,
      hasBgMesh: renderedBg,
    });
    const compMs = nowMs() - tComp;

    const totalMs = nowMs() - tTotal;
    this._lastTimings.uploadOrderMs = uploadMs;
    this._lastTimings.drawLeftMs = drawMs;
    this._lastTimings.drawRightMs = 0;
    this._lastTimings.distortMs = 0;
    this._lastTimings.compositeMs = compMs;
    this._lastTimings.displayDrawMs = compMs;
    this._lastTimings.atwAngleDeg = 0;
    this._lastTimings.drawTotalMs = totalMs;
    this._lastTimings.splatsDrawn = orderLen;
    this._lastTimings.fboWidth = width;
    this._lastTimings.fboHeight = height;
    this._updateVramEstimate();
  }

  drawStereoSBS(order, leftCam, rightCam, time, degree, opts = {}) {
    const activeBg = opts.bgMeshRenderer !== undefined ? opts.bgMeshRenderer : this._bgMeshRenderer;
    const useBg = Boolean(activeBg && typeof activeBg.hasMesh === "function" && activeBg.hasMesh());
    if (!this.textures.length && !useBg) return;
    const gl = this.gl;
    const resolution = opts.resolution ?? 1;
    const calib = opts.calib || null;
    const maxSplatRadiusPx = opts.maxSplatRadiusPx ?? 512.0;
    const minSplatRadiusPx = opts.minSplatRadiusPx ?? 0.25;
    const clearColor = opts.clearColor ?? [5 / 255, 5 / 255, 7 / 255, 1];
    const covCfg = normalizeCoverageConfig(this._coverageConfig, opts.coverage || null);
    const rawCoverageMode = Boolean(opts.rawCoverageMode);
    this._lastCoverageConfig = covCfg;

    const { width: devW, height: devH, scale } = this._ensureCanvasSize(resolution);
    const stereoOutputMode = String(opts.stereoOutputMode || "vr_sbs");
    const isWindowStereoOut =
      stereoOutputMode === "anaglyph" ||
      stereoOutputMode === "sbs_half" ||
      stereoOutputMode === "sbs_full" ||
      stereoOutputMode === "top_bottom";
    const k1 = !isWindowStereoOut && calib ? Number(calib.k1) || 0 : 0;
    const k2 = !isWindowStereoOut && calib ? Number(calib.k2) || 0 : 0;
    const useDistortion = !isWindowStereoOut && (Math.abs(k1) > 1e-4 || Math.abs(k2) > 1e-4);
    const distortZoom = useDistortion
      ? clamp(1.0 + Math.max(0, k1) * 1.15 + Math.max(0, k2) * 1.35, 1.0, 1.45)
      : 1.0;
    this._lastStereoMode = true;
    this._lastHasDistortion = useDistortion;

    const tTotal = nowMs();
    const slot = this._ensureContentSlot(this._frontSlot, devW, devH);
    this._syncFrontAliases();

    const uploadMs = this._uploadOrder(order);
    const orderLen = order ? order.length : 0;
    const halfW = devW >> 1;
    const rightW = devW - halfW;
    const leftSnap = this._makeCameraSnapshot(leftCam, distortZoom, halfW, devH);
    const rightSnap = this._makeCameraSnapshot(rightCam, distortZoom, rightW, devH);

    gl.bindFramebuffer(gl.FRAMEBUFFER, slot.fbo);

    const tLeft = nowMs();
    const renderedBgL = this._drawEyeContent(orderLen, leftSnap, { x: 0, y: 0, width: halfW, height: devH }, {
      time,
      degree,
      maxSplatRadiusPx,
      minSplatRadiusPx,
      bgMeshRenderer: activeBg,
      virtualBoxOverlay: opts.virtualBoxOverlay || null,
      virtualBoxSpec: opts.virtualBoxSpec || null,
      clearEye: true,
      startInstance: 0,
      instanceCount: orderLen,
    });
    const drawLeftMs = nowMs() - tLeft;

    const tRight = nowMs();
    const renderedBgR = this._drawEyeContent(orderLen, rightSnap, { x: halfW, y: 0, width: rightW, height: devH }, {
      time,
      degree,
      maxSplatRadiusPx,
      minSplatRadiusPx,
      bgMeshRenderer: activeBg,
      virtualBoxOverlay: opts.virtualBoxOverlay || null,
      virtualBoxSpec: opts.virtualBoxSpec || null,
      clearEye: true,
      startInstance: 0,
      instanceCount: orderLen,
    });
    const drawRightMs = nowMs() - tRight;

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const renderedBg = Boolean(renderedBgL || renderedBgR);
    slot.hasBgMesh = renderedBg;
    slot.poseSnapshot = {
      stereoMode: true,
      stereoOutputMode,
      leftView: new Float32Array(leftSnap.view),
      leftProj: new Float32Array(leftSnap.projection),
      rightView: new Float32Array(rightSnap.view),
      rightProj: new Float32Array(rightSnap.projection),
      monoView: null,
      monoProj: null,
      overscan: 1.0,
      width: devW,
      height: devH,
      renderedAtMs: nowMs(),
      timelineTime: time,
      hasBgMesh: renderedBg,
    };
    this._hasFrontContent = true;

    const tComp = nowMs();
    const eyeAspect = Math.max(0.1, halfW / devH);
    let ndcLensShiftLeft = 0;
    if (!isWindowStereoOut && calib && Number.isFinite(calib.ndcLensShiftLeft)) {
      ndcLensShiftLeft = calib.ndcLensShiftLeft;
    } else if (!isWindowStereoOut && calib && calib.lensDistancePx > 0) {
      const lensPx = calib.lensDistancePx * scale;
      ndcLensShiftLeft = clamp(1.0 - lensPx / Math.max(1, halfW), -0.45, 0.45);
    }

    this._compositeToCanvas({
      width: devW,
      height: devH,
      stereoMode: true,
      stereoOutputMode,
      k1: useDistortion ? k1 : 0,
      k2: useDistortion ? k2 : 0,
      distortZoom,
      lensShiftX: ndcLensShiftLeft,
      eyeAspect,
      covCfg,
      rawCoverageMode,
      clearColor,
      atwEnabled: false,
      hasBgMesh: renderedBg,
    });
    const compMs = nowMs() - tComp;

    const drawTotalMs = nowMs() - tTotal;
    this._lastTimings.uploadOrderMs = uploadMs;
    this._lastTimings.drawLeftMs = drawLeftMs;
    this._lastTimings.drawRightMs = drawRightMs;
    this._lastTimings.distortMs = useDistortion ? compMs : 0;
    this._lastTimings.compositeMs = compMs;
    this._lastTimings.displayDrawMs = compMs;
    this._lastTimings.atwAngleDeg = 0;
    this._lastTimings.drawTotalMs = drawTotalMs;
    this._lastTimings.splatsDrawn = orderLen;
    this._lastTimings.fboWidth = devW;
    this._lastTimings.fboHeight = devH;
    this._updateVramEstimate();
  }

  /**
   * Read per-pixel splat coverage statistics from the last rendered `_sceneFbo`.
   * - Default (`fullRes: false`): downsamples into a tiny 64x36 RGBA8 probe FBO (~9 KB readPixels).
   * - `fullRes: true`: reads full-resolution `_sceneFbo` RGBA pixels in JS and evaluates exact
   *   `uncoveredRatio`, `hardHoleRatio` (mirroring shader `fadeLo`/`fadeHi`/`smoothstep`),
   *   `meanAlpha`, `p10Alpha`, and rendered canvas pure-black hole cross-check.
   */
  readCoverageStats({ width = 64, height = 36, fullRes = false } = {}) {
    const t0 = nowMs();
    const gl = this.gl;
    const cfg = this._lastCoverageConfig || this._coverageConfig;

    if (!this._sceneFbo || this._sceneFboW <= 0 || this._sceneFboH <= 0) {
      return {
        valid: false,
        fullRes: Boolean(fullRes),
        width: 0,
        height: 0,
        totalPixels: 0,
        uncoveredPixels: 0,
        uncoveredRatio: 0,
        hardHolePixels: 0,
        hardHoleRatio: 0,
        meanAlpha: 0,
        p10Alpha: 0,
        leftUncoveredRatio: 0,
        rightUncoveredRatio: 0,
        topUncoveredRatio: 0,
        bottomUncoveredRatio: 0,
        coverageEnabled: cfg.enabled,
        threshold: cfg.threshold,
        transition: cfg.transition,
        readMs: 0,
      };
    }

    const stereo = Boolean(this._lastStereoMode);

    if (fullRes) {
      const w = this._sceneFboW;
      const h = this._sceneFboH;
      const needed = w * h * 4;
      if (!this._fullSceneReadBuf || this._fullSceneReadBuf.length !== needed) {
        this._fullSceneReadBuf = new Uint8Array(needed);
      }
      const buf = this._fullSceneReadBuf;

      let canvasChecked = false;
      let canvasBuf = null;
      try {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this._sceneFbo);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);

        if (this.canvas.width === w && this.canvas.height === h) {
          if (!this._fullCanvasReadBuf || this._fullCanvasReadBuf.length !== needed) {
            this._fullCanvasReadBuf = new Uint8Array(needed);
          }
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this._fullCanvasReadBuf);
          // Verify drawing buffer wasn't cleared by compositor before checking canvas pixels
          for (let i = 0; i < needed; i += 64) {
            if (
              this._fullCanvasReadBuf[i] > 0 ||
              this._fullCanvasReadBuf[i + 1] > 0 ||
              this._fullCanvasReadBuf[i + 2] > 0
            ) {
              canvasChecked = true;
              canvasBuf = this._fullCanvasReadBuf;
              break;
            }
          }
        }
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }

      const totalPixels = w * h;
      const halfW = w >> 1;
      const halfH = h >> 1;
      const eyeQuarterW = halfW >> 1;
      const rightMidX = halfW + ((w - halfW) >> 1);
      const fadeLo = cfg.fadeLo;
      const fadeHi = cfg.fadeHi;
      const feather = cfg.windowFeather;
      const wb = cfg.windowBounds;
      const hist = new Uint32Array(256);

      let uncoveredPixels = 0;
      let hardHolePixels = 0;
      let uncoveredPureBlackPixels = 0;
      let alphaSum = 0;
      let leftUncov = 0;
      let rightUncov = 0;
      let topUncov = 0;
      let bottomUncov = 0;
      let leftTotal = 0;
      let rightTotal = 0;
      let topTotal = 0;
      let bottomTotal = 0;

      for (let y = 0; y < h; y++) {
        const yUp = Math.min(h - 1, y + 2);
        const yDn = Math.max(0, y - 2);
        const isTop = y >= halfH;
        const rowOff = y * w;
        const rowUpOff = yUp * w;
        const rowDnOff = yDn * w;
        const eyeV = (y + 0.5) / h;

        for (let x = 0; x < w; x++) {
          const isRightHalfEye = stereo
            ? x < halfW
              ? x >= eyeQuarterW
              : x >= rightMidX
            : x >= halfW;
          const eyeMinX = stereo ? (x < halfW ? 0 : halfW) : 0;
          const eyeMaxX = stereo ? (x < halfW ? halfW - 1 : w - 1) : w - 1;
          const xLt = Math.max(eyeMinX, x - 2);
          const xRt = Math.min(eyeMaxX, x + 2);

          const idx = (rowOff + x) << 2;
          const aByte = buf[idx + 3];
          hist[aByte]++;
          const rawAlpha = aByte / 255;
          alphaSum += rawAlpha;

          const a4 =
            (buf[((rowOff + xRt) << 2) + 3] +
              buf[((rowOff + xLt) << 2) + 3] +
              buf[((rowUpOff + x) << 2) + 3] +
              buf[((rowDnOff + x) << 2) + 3]) /
            (4 * 255);
          const aEff = Math.min(rawAlpha, 0.5 * rawAlpha + 0.5 * a4);
          let covW = cfg.enabled ? smoothstepGlsl(fadeLo, fadeHi, aEff) : 1.0;

          if (cfg.enabled && feather > 1e-4) {
            const eyeU = stereo
              ? x < halfW
                ? (x + 0.5) / Math.max(1, halfW)
                : (x - halfW + 0.5) / Math.max(1, w - halfW)
              : (x + 0.5) / w;
            const wx =
              smoothstepGlsl(wb[0], wb[0] + feather, eyeU) *
              (1.0 - smoothstepGlsl(wb[2] - feather, wb[2], eyeU));
            const wy =
              smoothstepGlsl(wb[1], wb[1] + feather, eyeV) *
              (1.0 - smoothstepGlsl(wb[3] - feather, wb[3], eyeV));
            covW *= clamp(wx * wy, 0.0, 1.0);
          }

          if (isRightHalfEye) rightTotal++;
          else leftTotal++;
          if (isTop) topTotal++;
          else bottomTotal++;

          if (rawAlpha < 0.5) {
            uncoveredPixels++;
            if (isRightHalfEye) rightUncov++;
            else leftUncov++;
            if (isTop) topUncov++;
            else bottomUncov++;
            if (covW > 0.01) {
              hardHolePixels++;
            }
            if (canvasBuf && !this._lastHasDistortion) {
              if (canvasBuf[idx] < 6 && canvasBuf[idx + 1] < 6 && canvasBuf[idx + 2] < 6) {
                uncoveredPureBlackPixels++;
              }
            }
          }
        }
      }

      const p10Target = Math.max(1, Math.floor(totalPixels * 0.1));
      let acc = 0;
      let p10Byte = 0;
      for (let b = 0; b < 256; b++) {
        acc += hist[b];
        if (acc >= p10Target) {
          p10Byte = b;
          break;
        }
      }

      return {
        valid: true,
        fullRes: true,
        width: w,
        height: h,
        totalPixels,
        uncoveredPixels,
        uncoveredRatio: uncoveredPixels / totalPixels,
        hardHolePixels,
        hardHoleRatio: hardHolePixels / totalPixels,
        uncoveredPureBlackPixels,
        uncoveredPureBlackRatio: canvasChecked ? uncoveredPureBlackPixels / totalPixels : 0,
        canvasChecked,
        meanAlpha: alphaSum / totalPixels,
        p10Alpha: p10Byte / 255,
        leftUncoveredRatio: leftTotal > 0 ? leftUncov / leftTotal : 0,
        rightUncoveredRatio: rightTotal > 0 ? rightUncov / rightTotal : 0,
        topUncoveredRatio: topTotal > 0 ? topUncov / topTotal : 0,
        bottomUncoveredRatio: bottomTotal > 0 ? bottomUncov / bottomTotal : 0,
        coverageEnabled: cfg.enabled,
        threshold: cfg.threshold,
        transition: cfg.transition,
        readMs: nowMs() - t0,
      };
    }

    // Fast GPU-downsampled 64x36 coverage probe
    const probeW = Math.max(8, Math.min(256, Math.round(Number(width) || 64)));
    const probeH = Math.max(8, Math.min(256, Math.round(Number(height) || 36)));
    this._ensureCovFbo(probeW, probeH);

    const u = this.covProbeUniforms;
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._covFbo);
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, probeW, probeH);
      gl.disable(gl.BLEND);
      gl.useProgram(this.covProbeProgram);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this._sceneTex);
      gl.uniform1i(u.uSceneTex, 0);
      gl.uniform1i(u.uStereoMode, stereo ? 1 : 0);
      gl.uniform1i(u.uCoverageEnabled, cfg.enabled ? 1 : 0);
      gl.uniform2f(
        u.uTexelSize,
        1.0 / Math.max(1, this._sceneFboW),
        1.0 / Math.max(1, this._sceneFboH),
      );
      gl.uniform1f(u.uCoverageThreshold, cfg.threshold);
      gl.uniform1f(u.uCoverageTransition, cfg.transition);
      gl.uniform4f(
        u.uWindowBounds,
        cfg.windowBounds[0],
        cfg.windowBounds[1],
        cfg.windowBounds[2],
        cfg.windowBounds[3],
      );
      gl.uniform1f(u.uWindowFeather, cfg.windowFeather);
      gl.bindVertexArray(this.quadVao);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);
      gl.readPixels(0, 0, probeW, probeH, gl.RGBA, gl.UNSIGNED_BYTE, this._covReadBuf);
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }

    return this._parseCovProbeBuf(this._covReadBuf, probeW, probeH, stereo, cfg, nowMs() - t0);
  }

  /**
   * Zero-stall WebGL2 asynchronous PBO coverage probe for the 60fps RAF loop.
   * Never calls synchronous gl.readPixels on the CPU! Returns fresh stats only once the
   * GPU fence signals (typically 1-2 frames later), taking < 0.1ms on the main thread.
   */
  pollCoverageStatsAsync({ width = 64, height = 36, kickIfIdle = true } = {}) {
    const gl = this.gl;
    const t0 = nowMs();
    if (!this._sceneFbo || this._sceneFboW <= 0 || this._sceneFboH <= 0) return null;

    const probeW = Math.max(8, Math.min(256, Math.round(Number(width) || 64)));
    const probeH = Math.max(8, Math.min(256, Math.round(Number(height) || 36)));
    this._ensureCovFbo(probeW, probeH);

    // Fallback cleanly if driver lacks WebGL2 PBO/fenceSync
    if (!this._covPbo || typeof gl.fenceSync !== "function" || typeof gl.getBufferSubData !== "function") {
      return kickIfIdle ? this.readCoverageStats({ fullRes: false, width: probeW, height: probeH }) : null;
    }

    let result = null;
    if (this._covFence) {
      const waitRes = gl.clientWaitSync(this._covFence, 0, 0);
      if (waitRes === gl.ALREADY_SIGNALED || waitRes === gl.CONDITION_SATISFIED) {
        try {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this._covPbo);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this._covReadBuf);
          const meta = this._covPboMeta || {
            probeW,
            probeH,
            stereo: Boolean(this._lastStereoMode),
            cfg: this._lastCoverageConfig || this._coverageConfig,
          };
          result = this._parseCovProbeBuf(
            this._covReadBuf,
            meta.probeW,
            meta.probeH,
            meta.stereo,
            meta.cfg,
            nowMs() - t0,
          );
        } catch (_) {
          result = null;
        } finally {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
          try { gl.deleteSync(this._covFence); } catch (_) {}
          this._covFence = null;
          this._covPboMeta = null;
        }
      } else if (waitRes === gl.WAIT_FAILED) {
        try { gl.deleteSync(this._covFence); } catch (_) {}
        this._covFence = null;
        this._covPboMeta = null;
      } else {
        // Still executing on GPU — return without blocking!
        return null;
      }
    }

    if (kickIfIdle && !this._covFence) {
      const stereo = Boolean(this._lastStereoMode);
      const cfg = this._lastCoverageConfig || this._coverageConfig;
      const u = this.covProbeUniforms;
      try {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this._covFbo);
        gl.disable(gl.SCISSOR_TEST);
        gl.viewport(0, 0, probeW, probeH);
        gl.disable(gl.BLEND);
        gl.useProgram(this.covProbeProgram);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this._sceneTex);
        gl.uniform1i(u.uSceneTex, 0);
        gl.uniform1i(u.uStereoMode, stereo ? 1 : 0);
        gl.uniform1i(u.uCoverageEnabled, cfg.enabled ? 1 : 0);
        gl.uniform2f(
          u.uTexelSize,
          1.0 / Math.max(1, this._sceneFboW),
          1.0 / Math.max(1, this._sceneFboH),
        );
        gl.uniform1f(u.uCoverageThreshold, cfg.threshold);
        gl.uniform1f(u.uCoverageTransition, cfg.transition);
        gl.uniform4f(
          u.uWindowBounds,
          cfg.windowBounds[0],
          cfg.windowBounds[1],
          cfg.windowBounds[2],
          cfg.windowBounds[3],
        );
        gl.uniform1f(u.uWindowFeather, cfg.windowFeather);
        gl.bindVertexArray(this.quadVao);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this._covPbo);
        gl.readPixels(0, 0, probeW, probeH, gl.RGBA, gl.UNSIGNED_BYTE, 0);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        this._covFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        this._covPboMeta = { probeW, probeH, stereo, cfg };
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      }
    }

    return result;
  }

  _parseCovProbeBuf(buf, probeW, probeH, stereo, cfg, readMs) {
    const totalPixels = probeW * probeH;
    const halfW = probeW >> 1;
    const halfH = probeH >> 1;
    const eyeQuarterW = halfW >> 1;
    const rightMidX = halfW + ((probeW - halfW) >> 1);
    const hist = new Uint32Array(256);

    let uncoveredPixels = 0;
    let hardHolePixels = 0;
    let alphaSum = 0;
    let leftUncov = 0;
    let rightUncov = 0;
    let topUncov = 0;
    let bottomUncov = 0;
    let leftTotal = 0;
    let rightTotal = 0;
    let topTotal = 0;
    let bottomTotal = 0;

    for (let y = 0; y < probeH; y++) {
      const isTop = y >= halfH;
      const rowOff = y * probeW;
      for (let x = 0; x < probeW; x++) {
        const isRightHalfEye = stereo
          ? x < halfW
            ? x >= eyeQuarterW
            : x >= rightMidX
          : x >= halfW;
        if (isRightHalfEye) rightTotal++;
        else leftTotal++;
        if (isTop) topTotal++;
        else bottomTotal++;

        const idx = (rowOff + x) << 2;
        const rawAlphaByte = buf[idx];
        const isUncov = buf[idx + 2] >= 128;
        const isHole = buf[idx + 3] >= 128;
        hist[rawAlphaByte]++;
        alphaSum += rawAlphaByte / 255;

        if (isUncov) {
          uncoveredPixels++;
          if (isRightHalfEye) rightUncov++;
          else leftUncov++;
          if (isTop) topUncov++;
          else bottomUncov++;
        }
        if (isHole) {
          hardHolePixels++;
        }
      }
    }

    const p10Target = Math.max(1, Math.floor(totalPixels * 0.1));
    let acc = 0;
    let p10Byte = 0;
    for (let b = 0; b < 256; b++) {
      acc += hist[b];
      if (acc >= p10Target) {
        p10Byte = b;
        break;
      }
    }

    return {
      valid: true,
      fullRes: false,
      width: probeW,
      height: probeH,
      totalPixels,
      uncoveredPixels,
      uncoveredRatio: uncoveredPixels / totalPixels,
      hardHolePixels,
      hardHoleRatio: hardHolePixels / totalPixels,
      meanAlpha: alphaSum / totalPixels,
      p10Alpha: p10Byte / 255,
      leftUncoveredRatio: leftTotal > 0 ? leftUncov / leftTotal : 0,
      rightUncoveredRatio: rightTotal > 0 ? rightUncov / rightTotal : 0,
      topUncoveredRatio: topTotal > 0 ? topUncov / topTotal : 0,
      bottomUncoveredRatio: bottomTotal > 0 ? bottomUncov / bottomTotal : 0,
      coverageEnabled: cfg.enabled,
      threshold: cfg.threshold,
      transition: cfg.transition,
      readMs,
    };
  }

  // Backward-compatible draw() entry point matching upstream FTGSPlayer.
  draw(order, camera, time, degree, resolution = 1, viewport = null) {
    if (!viewport) {
      this.drawMono(order, camera, time, degree, { resolution });
      return;
    }
    this.drawEyeIntoViewport(order, camera, time, degree, viewport);
  }

  getLastFrameTimings() {
    return { ...this._lastTimings };
  }

  destroy() {
    const gl = this.gl;
    this.lastOrder = null;
    gl.useProgram(null);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.textures.forEach((t) => gl.deleteTexture(t));
    this.textures = [];
    this._streamingState = null;
    this._streamHalfScratch = null;
    this._streamFloatScratch = null;
    if (this._contentFence) {
      try { gl.deleteSync(this._contentFence); } catch (_) {}
      this._contentFence = null;
    }
    this._activeContentJob = null;
    this._hasFrontContent = false;
    for (const slot of this._contentFbos) {
      if (slot.fence) {
        try { gl.deleteSync(slot.fence); } catch (_) {}
        slot.fence = null;
      }
      if (slot.colorTex) gl.deleteTexture(slot.colorTex);
      if (slot.depthRb) gl.deleteRenderbuffer(slot.depthRb);
      if (slot.fbo) gl.deleteFramebuffer(slot.fbo);
      slot.colorTex = null;
      slot.depthRb = null;
      slot.fbo = null;
      slot.poseSnapshot = null;
    }
    this._sceneTex = null;
    this._sceneFbo = null;
    this._bgMeshRenderer = null;
    if (this._covFence) {
      try { gl.deleteSync(this._covFence); } catch (_) {}
      this._covFence = null;
    }
    if (this._covPbo) gl.deleteBuffer(this._covPbo);
    this._covPbo = null;
    this._covPboMeta = null;
    if (this._covTex) gl.deleteTexture(this._covTex);
    if (this._covFbo) gl.deleteFramebuffer(this._covFbo);
    this._covTex = null;
    this._covFbo = null;
    this._covReadBuf = null;
    this._fullSceneReadBuf = null;
    this._fullCanvasReadBuf = null;
    gl.deleteBuffer(this.order);
    gl.deleteBuffer(this.corners);
    gl.deleteBuffer(this.quadVbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteVertexArray(this.quadVao);
    gl.deleteProgram(this.program);
    gl.deleteProgram(this.compositeProgram);
    gl.deleteProgram(this.covProbeProgram);
  }
}
