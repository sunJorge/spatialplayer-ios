/**
 * Pass 2 GLSL ES 3.00 shader for Spatial v2 `LayerMeshRenderer`:
 * Far-side surface extension & opaque output composite (`alpha = 1` invariant).
 *
 * Covered pixels (`alpha > 0.5`) pass through untouched (`alpha = 1.0`).
 * Uncovered pixels (triple-layer disocclusion slivers where neither `V1` nor `OL`
 * had observations, or outer frustum borders) search 8 directions, select the
 * FARTHER surrounding surface (`min 1/Z`), and extend its texture with a 2px
 * soft depth-gated Gaussian kernel — strictly opaque (`alpha = 1.0`, zero transparency).
 * Supports sub-viewport rendering (`uOutputViewport`) for side-by-side stereo viewports.
 */

export const FAR_FILL_COMPOSITE_FRAG = /* glsl */ `
precision highp float;
precision highp int;

uniform sampler2D uSceneColorTex;
uniform sampler2D uSceneDepthTex;
uniform ivec2 uSceneSize;
uniform vec4 uOutputViewport;  // (x, y, width, height) in drawing-buffer pixels
uniform vec2 uCamNearFar;      // (near, far) of PerspectiveCamera
uniform float uCliffThreshold; // inverse meters (m^-1)
uniform int uBypassFill;       // 1 = show uncovered pixels as dark debug background

out vec4 fragColor;

float fetchInvZ(ivec2 p) {
  float hw = texelFetch(uSceneDepthTex, p, 0).r;
  return (1.0 - hw) / uCamNearFar.x + hw / uCamNearFar.y;
}

vec3 sampleBlurredFarPatch(ivec2 centerPx, float refInvZ) {
  const ivec2 OFF[5] = ivec2[5](
    ivec2(0, 0), ivec2(-2, 0), ivec2(2, 0), ivec2(0, -2), ivec2(0, 2)
  );
  const float W[5] = float[5](1.0, 0.5, 0.5, 0.5, 0.5);
  vec3 acc = vec3(0.0);
  float wSum = 0.0;
  float gate = uCliffThreshold * 1.5;
  for (int i = 0; i < 5; i++) {
    ivec2 q = clamp(centerPx + OFF[i], ivec2(0), uSceneSize - 1);
    vec4 c = texelFetch(uSceneColorTex, q, 0);
    if (c.a > 0.5 && (i == 0 || abs(fetchInvZ(q) - refInvZ) <= gate)) {
      acc += c.rgb * W[i];
      wSum += W[i];
    }
  }
  return (wSum > 1e-5) ? (acc / wSum) : texelFetch(uSceneColorTex, centerPx, 0).rgb;
}

void main() {
  vec2 localFrag = gl_FragCoord.xy - uOutputViewport.xy;
  ivec2 p;
  if (ivec2(uOutputViewport.zw) == uSceneSize) {
    p = clamp(ivec2(localFrag), ivec2(0), uSceneSize - 1);
  } else {
    vec2 uv = localFrag / max(uOutputViewport.zw, vec2(1.0));
    p = clamp(ivec2(floor(uv * vec2(uSceneSize))), ivec2(0), uSceneSize - 1);
  }

  vec4 direct = texelFetch(uSceneColorTex, p, 0);
  if (direct.a > 0.5) {
    fragColor = vec4(direct.rgb, 1.0);
    return;
  }

  if (uBypassFill == 1) {
    fragColor = vec4(0.06, 0.07, 0.09, 1.0);
    return;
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
  float hitInvZ[8];
  vec3 hitCol[8];
  bool hitValid[8];
  float minInvZ = 1e9;
  int validDirCount = 0;

  for (int d = 0; d < 8; d++) {
    hitValid[d] = false;
    ivec2 stepVec = dirs[d];
    int s = 1;
    int prevS = 0;
    while (s <= 160) {
      ivec2 q = p + stepVec * s;
      if (q.x < 0 || q.x >= uSceneSize.x || q.y < 0 || q.y >= uSceneSize.y) {
        break;
      }
      vec4 qc = texelFetch(uSceneColorTex, q, 0);
      if (qc.a > 0.5) {
        int hitS = s;
        if (s - prevS > 1) {
          int midS = (prevS + s) >> 1;
          ivec2 qm = p + stepVec * midS;
          vec4 qmc = texelFetch(uSceneColorTex, qm, 0);
          if (qmc.a > 0.5) {
            q = qm;
            qc = qmc;
            hitS = midS;
          }
        }
        ivec2 qInner = clamp(q + stepVec * 2, ivec2(0), uSceneSize - 1);
        vec4 qic = texelFetch(uSceneColorTex, qInner, 0);
        ivec2 chosen = (qic.a > 0.5) ? qInner : q;
        vec3 chosenRgb = (qic.a > 0.5) ? qic.rgb : qc.rgb;
        float invZ = fetchInvZ(chosen);
        hitPos[d] = chosen;
        hitDist[d] = hitS;
        hitInvZ[d] = invZ;
        hitCol[d] = chosenRgb;
        hitValid[d] = true;
        minInvZ = min(minInvZ, invZ);
        validDirCount++;
        break;
      }
      prevS = s;
      s += (s < 12) ? 1 : ((s < 44) ? 2 : 6);
    }
  }

  if (validDirCount > 0) {
    vec3 colSum = vec3(0.0);
    float weightSum = 0.0;
    float farGate = minInvZ + uCliffThreshold;

    for (int d = 0; d < 8; d++) {
      if (!hitValid[d] || hitInvZ[d] > farGate) {
        continue;
      }
      int dist = hitDist[d];
      ivec2 baseHit = hitPos[d];
      int mirrorOffset = 1 + (dist % 23);
      ivec2 mirrorPx = clamp(baseHit + dirs[d] * mirrorOffset, ivec2(0), uSceneSize - 1);
      vec4 mc = texelFetch(uSceneColorTex, mirrorPx, 0);
      ivec2 sampleCenter = baseHit;
      if (mc.a > 0.5 && abs(fetchInvZ(mirrorPx) - hitInvZ[d]) <= uCliffThreshold) {
        sampleCenter = mirrorPx;
      }

      vec3 patchCol = sampleBlurredFarPatch(sampleCenter, hitInvZ[d]);
      vec3 dirCol = (sampleCenter == baseHit) ? patchCol : mix(hitCol[d], patchCol, 0.65);

      float w = 1.0 / float(dist + 2);
      colSum += dirCol * w;
      weightSum += w;
    }

    if (weightSum > 1e-6) {
      fragColor = vec4(clamp(colSum / weightSum, 0.0, 1.0), 1.0);
      return;
    }
  }

  for (int r = 16; r < 2048; r += 32) {
    for (int d = 0; d < 4; d++) {
      ivec2 q = clamp(p + dirs[d] * r, ivec2(0), uSceneSize - 1);
      vec4 qc = texelFetch(uSceneColorTex, q, 0);
      if (qc.a > 0.5) {
        fragColor = vec4(qc.rgb, 1.0);
        return;
      }
    }
  }

  fragColor = vec4(0.25, 0.27, 0.30, 1.0);
}
`;
