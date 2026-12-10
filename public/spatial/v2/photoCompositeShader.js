/**
 * Pass 2 GLSL ES 3.00 shaders for Spatial v2 `PhotoRenderer` (WO-04 / WO-15):
 *
 * Pass 1 (`SparkRenderer`) renders 3D Gaussians into a linear float/half-float offscreen target
 * (`uSceneLinearTex`) with premultiplied alpha (`rgb = sum T_i * a_i * c_lin_i`, `a = 1 - prod(1 - a_i)`).
 *
 * Pass 2 (`PHOTO_COMPOSITE_FRAG`) composites the rendered splats into an opaque sRGB frame (`alpha = 1.0`):
 *   - On desktop (`uSolidAlphaGate = 0.999`, `uFastBorder = 0`), preserves bit-exact WO-04/WO-07 output.
 *   - On mobile (`uSolidAlphaGate = 0.965`, `uFastBorder = 1`), skips raymarching on 99.9%+ of interior
 *     pixels and uses a zero-`exp()` 5-tap cross sampler + bilinear upsampling when `renderScale < 1.0`.
 */

export const PHOTO_QUAD_VERT = /* glsl */ `
precision highp float;
in vec3 position;
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const PHOTO_COVERAGE_DIAG_FRAG = /* glsl */ `
precision highp float;
precision highp int;
uniform sampler2D uSceneLinearTex;
uniform ivec2 uSceneSize;
out vec4 fragColor;
void main() {
  ivec2 p = clamp(ivec2(gl_FragCoord.xy), ivec2(0), uSceneSize - 1);
  float a = clamp(texelFetch(uSceneLinearTex, p, 0).a, 0.0, 1.0);
  fragColor = vec4(a, a, a, 1.0);
}
`;

export const PHOTO_BLIT_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D uCachedSrgbTex;
uniform vec2 uOutputSize;
uniform vec2 uOutputOffset;
out vec4 fragColor;
void main() {
  vec2 uv = clamp((gl_FragCoord.xy - uOutputOffset) / max(uOutputSize, vec2(1.0)), 0.0, 1.0);
  fragColor = texture(uCachedSrgbTex, uv);
}
`;

export const PHOTO_COMPOSITE_FRAG = /* glsl */ `
precision highp float;
precision highp int;

uniform sampler2D uSceneLinearTex;
uniform ivec2 uSceneSize;
uniform vec2 uOutputSize;
uniform vec2 uOutputOffset;    // (0, 0) for full-canvas mono; (vpX, vpY) for sub-viewport stereo
uniform int uFillMode;         // 0 = far-preferring edge extension (default), 1 = dark fill
uniform int uFastBorder;       // 0 = exact 5x5 Gaussian patch (desktop), 1 = fast 5-tap cross (mobile)
uniform float uSolidAlphaGate; // 0.999 on desktop, 0.965 on mobile
uniform vec3 uDarkFillLinear;  // fallback linear RGB dark fill

out vec4 fragColor;

vec3 linearToSrgb22(vec3 lin) {
  return pow(clamp(lin, 0.0, 1.0), vec3(1.0 / 2.2));
}

vec3 sampleFastCrossLinear(ivec2 centerPx) {
  ivec2 offsets[5];
  offsets[0] = ivec2(0, 0);
  offsets[1] = ivec2(-1, 0);
  offsets[2] = ivec2(1, 0);
  offsets[3] = ivec2(0, -1);
  offsets[4] = ivec2(0, 1);
  float weights[5];
  weights[0] = 0.40;
  weights[1] = 0.15;
  weights[2] = 0.15;
  weights[3] = 0.15;
  weights[4] = 0.15;

  vec3 acc = vec3(0.0);
  float wSum = 0.0;
  for (int i = 0; i < 5; i++) {
    ivec2 q = clamp(centerPx + offsets[i], ivec2(0), uSceneSize - 1);
    vec4 c = texelFetch(uSceneLinearTex, q, 0);
    if (c.a >= 0.88) {
      acc += (c.rgb / max(c.a, 1e-4)) * weights[i];
      wSum += weights[i];
    }
  }
  if (wSum > 1e-5) {
    return acc / wSum;
  }
  vec4 fb = texelFetch(uSceneLinearTex, centerPx, 0);
  return (fb.a > 1e-3) ? (fb.rgb / fb.a) : uDarkFillLinear;
}

vec3 sampleSolidLinearPatch(ivec2 centerPx) {
  if (uFastBorder == 1) {
    return sampleFastCrossLinear(centerPx);
  }
  vec3 acc = vec3(0.0);
  float wSum = 0.0;
  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      ivec2 q = clamp(centerPx + ivec2(dx, dy), ivec2(0), uSceneSize - 1);
      vec4 c = texelFetch(uSceneLinearTex, q, 0);
      if (c.a >= 0.90) {
        float w = exp(-0.35 * float(dx * dx + dy * dy));
        acc += (c.rgb / max(c.a, 1e-4)) * w;
        wSum += w;
      }
    }
  }
  if (wSum > 1e-5) {
    return acc / wSum;
  }
  vec4 fb = texelFetch(uSceneLinearTex, centerPx, 0);
  if (fb.a > 1e-3) {
    return fb.rgb / fb.a;
  }
  return uDarkFillLinear;
}

vec3 computeBorderExtensionLinear(ivec2 p) {
  if (uFillMode == 1) {
    return uDarkFillLinear;
  }

  ivec2 dirs[8];
  dirs[0] = ivec2(-1,  0);
  dirs[1] = ivec2( 1,  0);
  dirs[2] = ivec2( 0, -1);
  dirs[3] = ivec2( 0,  1);
  dirs[4] = ivec2(-1, -1);
  dirs[5] = ivec2( 1, -1);
  dirs[6] = ivec2(-1,  1);
  dirs[7] = ivec2( 1,  1);

  ivec2 hitPos[8];
  int hitDist[8];
  bool hitValid[8];
  int minDist = 100000;
  int validCount = 0;
  int maxSearch = (uFastBorder == 1) ? 144 : 256;

  for (int d = 0; d < 8; d++) {
    hitValid[d] = false;
    if (uFastBorder == 1 && d >= 4) {
      continue;
    }
    ivec2 stepVec = dirs[d];
    int s = 1;
    float hitGate = (uFastBorder == 1) ? 0.72 : 0.92;
    while (s <= maxSearch) {
      ivec2 q = p + stepVec * s;
      if (q.x < 0 || q.x >= uSceneSize.x || q.y < 0 || q.y >= uSceneSize.y) {
        break;
      }
      vec4 qc = texelFetch(uSceneLinearTex, q, 0);
      if (qc.a >= hitGate) {
        ivec2 qInner = clamp(q + stepVec * 3, ivec2(0), uSceneSize - 1);
        vec4 qic = texelFetch(uSceneLinearTex, qInner, 0);
        ivec2 chosen = (qic.a >= hitGate) ? qInner : q;
        hitPos[d] = chosen;
        hitDist[d] = s;
        hitValid[d] = true;
        if (s < minDist) {
          minDist = s;
        }
        validCount++;
        break;
      }
      if (uFastBorder == 1) {
        s += (s < 16) ? 1 : ((s < 48) ? 3 : 6);
      } else {
        s += (s < 40) ? 1 : ((s < 112) ? 2 : 4);
      }
    }
  }

  if (validCount > 0) {
    vec3 colSum = vec3(0.0);
    float wSum = 0.0;
    int distGate = minDist * 2 + 12;
    int hashJitter = (p.x * 7 + p.y * 13) & 15;

    for (int d = 0; d < 8; d++) {
      if (!hitValid[d] || hitDist[d] > distGate) {
        continue;
      }
      int dist = hitDist[d];
      ivec2 baseHit = hitPos[d];
      int mirrorStep = 2 + ((dist + hashJitter) % 21);
      ivec2 mirrorPx = clamp(baseHit + dirs[d] * mirrorStep, ivec2(0), uSceneSize - 1);
      vec4 mc = texelFetch(uSceneLinearTex, mirrorPx, 0);
      ivec2 sampleCenter = (mc.a >= 0.94) ? mirrorPx : baseHit;

      vec3 dirCol;
      if (uFastBorder == 1) {
        dirCol = sampleFastCrossLinear(sampleCenter);
      } else {
        vec3 edgeCol = sampleSolidLinearPatch(baseHit);
        vec3 innerCol = sampleSolidLinearPatch(sampleCenter);
        dirCol = mix(edgeCol, innerCol, 0.65);
      }

      float fd = float(dist);
      float w = 1.0 / (fd * fd + 4.0);
      colSum += dirCol * w;
      wSum += w;
    }

    if (wSum > 1e-7) {
      return clamp(colSum / wSum, 0.0, 1.0);
    }
  }

  return uDarkFillLinear;
}

void main() {
  vec2 localFrag = gl_FragCoord.xy - uOutputOffset;
  ivec2 p;
  vec4 direct;
  if (ivec2(uOutputSize) == uSceneSize) {
    p = clamp(ivec2(localFrag), ivec2(0), uSceneSize - 1);
    direct = texelFetch(uSceneLinearTex, p, 0);
  } else {
    vec2 uv = clamp(localFrag / max(uOutputSize, vec2(1.0)), 0.0, 1.0);
    p = clamp(ivec2(floor(uv * vec2(uSceneSize))), ivec2(0), uSceneSize - 1);
    direct = (uFastBorder == 1) ? texture(uSceneLinearTex, uv) : texelFetch(uSceneLinearTex, p, 0);
  }

  float a = clamp(direct.a, 0.0, 1.0);

  if (a >= uSolidAlphaGate) {
    vec3 unpremul = direct.rgb / max(direct.a, 1e-4);
    fragColor = vec4(linearToSrgb22(unpremul), 1.0);
    return;
  }

  vec3 extLinear = computeBorderExtensionLinear(p);
  vec3 compLinear = direct.rgb + (1.0 - a) * extLinear;
  fragColor = vec4(linearToSrgb22(compLinear), 1.0);
}
`;
