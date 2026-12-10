/**
 * Pass 0 & Pass 1 GLSL ES 3.00 shaders for Spatial v2 Approach A (`LayerMeshRenderer`).
 *
 * Pass 0 (`CELL_DEPTH_PREPASS_FRAG`):
 *   Resolves per-cell inverse metric depth (m^-1) for Primary (`V1`/`V2`) and Occlusion (`OL`)
 *   meshes once per video/atlas frame, with color-guided sub-texel cliff snapping and a 2-cell
 *   seamless background weld where `OL` meets `V1`'s directly visible far surface.
 *
 * Pass 1 (`LAYER_MESH_VERT` / `LAYER_MESH_FRAG`):
 *   Deforms instanced grid quads (step = N pixels, default 2) in 3D camera space, symmetrically
 *   averaging corners across smooth surfaces while scissoring (splitting) corners cleanly at
 *   depth cliffs (`|Δ(1/Z)| > uCliffThreshold`). Uses projective texture coordinates `(s*Z, t*Z, Z)`
 *   so view-0 reconstruction and off-axis perspective foreshortening are exact.
 */

export const FULLSCREEN_QUAD_VERT = /* glsl */ `
precision highp float;

in vec3 position;

void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const CELL_DEPTH_PREPASS_FRAG = /* glsl */ `
precision highp float;
precision highp int;

uniform sampler2D uAtlasTex;
uniform vec2 uAtlasSize;
uniform vec2 uHeroSize;
uniform ivec2 uGridSize;
uniform float uMeshStep;

uniform vec4 uPrimaryColorRect;
uniform vec4 uPrimaryDepthRect;
uniform vec4 uV1ColorRect;
uniform vec4 uV1DepthRect;
uniform vec4 uOlColorRect;
uniform vec4 uOlDepthRect;

uniform vec2 uInvNearFar;        // (1 / zNear, 1 / zFar)
uniform vec3 uDepthCodeRange;    // (codeMin=80, codeSpan=860, occInvalidCutoff=72)
uniform float uCliffThreshold;   // inverse meters (m^-1), e.g. 0.05
uniform int uVideoStudioDecode;  // 1 ONLY when untagged legacy video needs studio->full compensation
uniform int uLegacyFullRangeDepth; // 1 ONLY for legacy full-range PNGs (occlusionInvalidCode == 0)

out vec4 fragColor;

vec3 recoverStudioVideoColor(vec3 c) {
  float yp = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  float cbp = (c.b - yp) / 1.8556;
  float crp = (c.r - yp) / 1.5748;
  float yFull = (yp * 876.0 + 64.0) / 1023.0;
  float cbFull = cbp * (896.0 / 1023.0);
  float crFull = crp * (896.0 / 1023.0);
  return clamp(vec3(
    yFull + 1.402 * crFull,
    yFull - 0.344136 * cbFull - 0.714136 * crFull,
    yFull + 1.772 * cbFull
  ), 0.0, 1.0);
}

vec3 sampleRectLinear(vec4 rect, vec2 stNorm) {
  vec2 px = clamp(stNorm * rect.zw, vec2(0.5), rect.zw - 0.5);
  vec3 raw = texture(uAtlasTex, (rect.xy + px) / uAtlasSize).rgb;
  return (uVideoStudioDecode == 1) ? recoverStudioVideoColor(raw) : raw;
}

float decodeDepthTexel(vec4 depthRect, ivec2 coord, bool isOcc, out bool valid) {
  ivec2 maxC = ivec2(depthRect.zw) - 1;
  ivec2 c = clamp(coord, ivec2(0), maxC);
  ivec2 atlasPx = ivec2(depthRect.xy) + c;
  float rawG = texelFetch(uAtlasTex, atlasPx, 0).g;
  if (uVideoStudioDecode == 1) {
    float code10 = rawG * 876.0 + 64.0;
    float studioCutoff = max(uDepthCodeRange.z, 69.256);
    if (code10 < studioCutoff && (isOcc || rawG < 0.006)) {
      valid = false;
      return 0.0;
    }
    valid = true;
    float v = clamp((code10 - uDepthCodeRange.x) / uDepthCodeRange.y, 0.0, 1.0);
    return mix(uInvNearFar.y, uInvNearFar.x, v);
  }
  float code10 = (uLegacyFullRangeDepth == 1) ? (rawG * 1023.0) : (rawG * 876.0 + 64.0);
  if (code10 < uDepthCodeRange.z) {
    valid = false;
    return 0.0;
  }
  valid = true;
  float v = clamp((code10 - uDepthCodeRange.x) / uDepthCodeRange.y, 0.0, 1.0);
  return mix(uInvNearFar.y, uInvNearFar.x, v);
}

float sampleDepthBilinearSmooth(vec4 depthRect, vec2 stNorm, bool isOcc, float fallbackInvZ) {
  vec2 pos = stNorm * depthRect.zw - 0.5;
  ivec2 base = ivec2(floor(pos));
  vec2 f = clamp(pos - vec2(base), vec2(0.0), vec2(1.0));

  bool v00, v10, v01, v11;
  float d00 = decodeDepthTexel(depthRect, base, isOcc, v00);
  float d10 = decodeDepthTexel(depthRect, base + ivec2(1, 0), isOcc, v10);
  float d01 = decodeDepthTexel(depthRect, base + ivec2(0, 1), isOcc, v01);
  float d11 = decodeDepthTexel(depthRect, base + ivec2(1, 1), isOcc, v11);

  if (!v00 || !v10 || !v01 || !v11) {
    return fallbackInvZ;
  }
  return mix(mix(d00, d10, f.x), mix(d01, d11, f.x), f.y);
}

float resolvePrimaryInvZ(float x0, float y0, float x1, float y1, vec2 stCenter) {
  ivec2 dCenter = ivec2(floor(stCenter * uPrimaryDepthRect.zw));
  float dMin = 1e9;
  float dMax = -1e9;
  ivec2 nearCoord = dCenter;
  ivec2 farCoord = dCenter;

  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      bool ok;
      ivec2 c = dCenter + ivec2(dx, dy);
      float invZ = decodeDepthTexel(uPrimaryDepthRect, c, false, ok);
      if (ok) {
        if (invZ > dMax) {
          dMax = invZ;
          nearCoord = c;
        }
        if (invZ < dMin) {
          dMin = invZ;
          farCoord = c;
        }
      }
    }
  }

  bool okSelf;
  float selfInvZ = decodeDepthTexel(uPrimaryDepthRect, dCenter, false, okSelf);
  if (!okSelf) {
    selfInvZ = (dMax >= dMin) ? dMax : uInvNearFar.y;
  }
  if (dMax < dMin) {
    return selfInvZ;
  }

  if ((dMax - dMin) <= uCliffThreshold) {
    return sampleDepthBilinearSmooth(uPrimaryDepthRect, stCenter, false, selfInvZ);
  }

  vec2 stNear = (vec2(clamp(nearCoord, ivec2(0), ivec2(uPrimaryDepthRect.zw) - 1)) + 0.5) / uPrimaryDepthRect.zw;
  vec2 stFar = (vec2(clamp(farCoord, ivec2(0), ivec2(uPrimaryDepthRect.zw) - 1)) + 0.5) / uPrimaryDepthRect.zw;
  vec3 colNear = sampleRectLinear(uPrimaryColorRect, stNear);
  vec3 colFar = sampleRectLinear(uPrimaryColorRect, stFar);
  vec3 diffNF = colNear - colFar;

  if (dot(diffNF, diffNF) > 0.0020) {
    int nearVotes = 0;
    for (int sy = 0; sy < 2; sy++) {
      for (int sx = 0; sx < 2; sx++) {
        vec2 subHero = vec2(
          mix(x0, x1, 0.25 + 0.5 * float(sx)),
          mix(y0, y1, 0.25 + 0.5 * float(sy))
        );
        vec3 colSub = sampleRectLinear(uPrimaryColorRect, subHero / uHeroSize);
        vec3 dn = colSub - colNear;
        vec3 df = colSub - colFar;
        if (dot(dn, dn) <= dot(df, df) * 1.05) {
          nearVotes++;
        }
      }
    }
    return (nearVotes > 0) ? dMax : dMin;
  }

  vec2 pos = stCenter * uPrimaryDepthRect.zw - 0.5;
  ivec2 b = ivec2(floor(pos));
  bool ok0, ok1, ok2, ok3;
  float z0 = decodeDepthTexel(uPrimaryDepthRect, b, false, ok0);
  float z1 = decodeDepthTexel(uPrimaryDepthRect, b + ivec2(1, 0), false, ok1);
  float z2 = decodeDepthTexel(uPrimaryDepthRect, b + ivec2(0, 1), false, ok2);
  float z3 = decodeDepthTexel(uPrimaryDepthRect, b + ivec2(1, 1), false, ok3);
  return max(max(z0, z1), max(z2, z3));
}

void resolveOcclusionCell(vec2 stCenter, float invZPrim, out float outOlInvZ, out float outOlSource) {
  ivec2 olCenter = ivec2(floor(stCenter * uOlDepthRect.zw));
  bool selfValid;
  float selfInvZ = decodeDepthTexel(uOlDepthRect, olCenter, true, selfValid);

  if (selfValid) {
    float olMin = selfInvZ;
    float olMax = selfInvZ;
    ivec2 nearCoord = olCenter;
    ivec2 farCoord = olCenter;
    bool hasInvalidNeighbor = false;

    for (int dy = -1; dy <= 1; dy++) {
      for (int dx = -1; dx <= 1; dx++) {
        bool v;
        ivec2 c = olCenter + ivec2(dx, dy);
        float d = decodeDepthTexel(uOlDepthRect, c, true, v);
        if (!v) {
          hasInvalidNeighbor = true;
        } else {
          if (d > olMax) {
            olMax = d;
            nearCoord = c;
          }
          if (d < olMin) {
            olMin = d;
            farCoord = c;
          }
        }
      }
    }

    if ((olMax - olMin) <= uCliffThreshold) {
      if (!hasInvalidNeighbor) {
        outOlInvZ = sampleDepthBilinearSmooth(uOlDepthRect, stCenter, true, selfInvZ);
        outOlSource = 0.0;
      } else {
        outOlInvZ = selfInvZ;
        outOlSource = 0.5;
      }
      return;
    }

    vec2 stNear = (vec2(clamp(nearCoord, ivec2(0), ivec2(uOlDepthRect.zw) - 1)) + 0.5) / uOlDepthRect.zw;
    vec2 stFar = (vec2(clamp(farCoord, ivec2(0), ivec2(uOlDepthRect.zw) - 1)) + 0.5) / uOlDepthRect.zw;
    vec3 colNear = sampleRectLinear(uOlColorRect, stNear);
    vec3 colFar = sampleRectLinear(uOlColorRect, stFar);
    vec3 colMid = sampleRectLinear(uOlColorRect, stCenter);
    vec3 diffNF = colNear - colFar;

    if (dot(diffNF, diffNF) > 0.0020) {
      vec3 dn = colMid - colNear;
      vec3 df = colMid - colFar;
      outOlInvZ = (dot(dn, dn) <= dot(df, df)) ? olMax : olMin;
    } else {
      outOlInvZ = selfInvZ;
    }
    outOlSource = hasInvalidNeighbor ? 0.5 : 0.0;
    return;
  }

  float bestDist2 = 1e9;
  float nearestValidOlInvZ = 0.0;
  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      bool v;
      float d = decodeDepthTexel(uOlDepthRect, olCenter + ivec2(dx, dy), true, v);
      if (v) {
        float r2 = float(dx * dx + dy * dy);
        if (r2 < bestDist2) {
          bestDist2 = r2;
          nearestValidOlInvZ = d;
        }
      }
    }
  }

  if (bestDist2 > 100.0) {
    outOlInvZ = 0.0;
    outOlSource = 0.0;
    return;
  }

  ivec2 v1Center = ivec2(floor(stCenter * uV1DepthRect.zw));
  float v1MinInvZ = 1e9;
  float v1MaxInvZ = -1e9;
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      bool ok;
      float d = decodeDepthTexel(uV1DepthRect, v1Center + ivec2(dx, dy), false, ok);
      if (ok) {
        v1MinInvZ = min(v1MinInvZ, d);
        v1MaxInvZ = max(v1MaxInvZ, d);
      }
    }
  }

  bool v1PureFar = ((v1MaxInvZ - v1MinInvZ) <= uCliffThreshold) &&
    (abs(v1MaxInvZ - nearestValidOlInvZ) <= uCliffThreshold * 1.5) &&
    (abs(invZPrim - nearestValidOlInvZ) <= uCliffThreshold * 1.5);

  if (v1PureFar) {
    outOlInvZ = v1MinInvZ;
    outOlSource = 1.0;
    return;
  }

  if (bestDist2 <= 2.5 && invZPrim > nearestValidOlInvZ + uCliffThreshold) {
    outOlInvZ = nearestValidOlInvZ;
    outOlSource = 0.5;
    return;
  }

  outOlInvZ = 0.0;
  outOlSource = 0.0;
}

void main() {
  int cellX = clamp(int(gl_FragCoord.x), 0, uGridSize.x - 1);
  int cellY = clamp(int(gl_FragCoord.y), 0, uGridSize.y - 1);

  float x0 = float(cellX) * uMeshStep;
  float x1 = min(x0 + uMeshStep, uHeroSize.x);
  float y0 = float(cellY) * uMeshStep;
  float y1 = min(y0 + uMeshStep, uHeroSize.y);

  vec2 stCenter = vec2(0.5 * (x0 + x1) / uHeroSize.x, 0.5 * (y0 + y1) / uHeroSize.y);

  float invZPrim = resolvePrimaryInvZ(x0, y0, x1, y1, stCenter);
  float invZOl = 0.0;
  float olSource = 0.0;
  resolveOcclusionCell(stCenter, invZPrim, invZOl, olSource);

  fragColor = vec4(invZPrim, invZOl, olSource, 1.0);
}
`;

export const LAYER_MESH_VERT = /* glsl */ `
precision highp float;
precision highp int;

in vec3 position;

uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;

uniform sampler2D uCellTex;
uniform ivec2 uGridSize;
uniform vec2 uHeroSize;
uniform float uMeshStep;
uniform vec4 uIntrinsics;    // (fx, fy, cx, cy)
uniform vec3 uSourceOrigin;  // (baselineX, 0, 0) for primary view, (0, 0, 0) for OL
uniform float uCliffThreshold;
uniform int uIsOcclusion;

out vec3 vProjUv;
flat out float vOlSource;

float readCellInvZ(ivec2 c) {
  vec4 d = texelFetch(uCellTex, clamp(c, ivec2(0), uGridSize - 1), 0);
  return (uIsOcclusion == 1) ? d.g : d.r;
}

void main() {
  int cellIdx = gl_InstanceID;
  int cellX = cellIdx % uGridSize.x;
  int cellY = cellIdx / uGridSize.x;

  vec4 selfCell = texelFetch(uCellTex, ivec2(cellX, cellY), 0);
  float selfInvZ = (uIsOcclusion == 1) ? selfCell.g : selfCell.r;
  vOlSource = selfCell.b;

  if (selfInvZ <= 1e-5) {
    vProjUv = vec3(0.0, 0.0, 1.0);
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  int cornerX = int(position.x + 0.5);
  int cornerY = int(position.y + 0.5);
  int gx = cellX + cornerX;
  int gy = cellY + cornerY;

  float d00 = readCellInvZ(ivec2(gx - 1, gy - 1));
  float d10 = readCellInvZ(ivec2(gx,     gy - 1));
  float d01 = readCellInvZ(ivec2(gx - 1, gy    ));
  float d11 = readCellInvZ(ivec2(gx,     gy    ));

  float vals[4];
  vals[0] = d00;
  vals[1] = d10;
  vals[2] = d01;
  vals[3] = d11;

  float dMin = selfInvZ;
  float dMax = selfInvZ;
  bool allFourValid = true;
  for (int i = 0; i < 4; i++) {
    if (vals[i] > 1e-5) {
      dMin = min(dMin, vals[i]);
      dMax = max(dMax, vals[i]);
    } else {
      allFourValid = false;
    }
  }

  float cornerInvZ = selfInvZ;
  if (allFourValid && (dMax - dMin) <= uCliffThreshold) {
    cornerInvZ = 0.25 * (d00 + d10 + d01 + d11);
  } else {
    float sumInvZ = 0.0;
    float cnt = 0.0;
    for (int i = 0; i < 4; i++) {
      if (vals[i] > 1e-5 && abs(vals[i] - selfInvZ) <= uCliffThreshold) {
        sumInvZ += vals[i];
        cnt += 1.0;
      }
    }
    cornerInvZ = (cnt > 0.0) ? (sumInvZ / cnt) : selfInvZ;
  }

  float zMeters = 1.0 / max(cornerInvZ, 1e-4);
  float xEdge = min(float(gx) * uMeshStep, uHeroSize.x);
  float yEdge = min(float(gy) * uMeshStep, uHeroSize.y);

  float sNorm = xEdge / uHeroSize.x;
  float tNorm = yEdge / uHeroSize.y;

  float uPx = xEdge - 0.5;
  float vPx = yEdge - 0.5;
  float worldX = uSourceOrigin.x + (uPx - uIntrinsics.z) * zMeters / uIntrinsics.x;
  float worldY = uSourceOrigin.y + (uIntrinsics.w - vPx) * zMeters / uIntrinsics.y;
  float worldZ = uSourceOrigin.z - zMeters;

  vProjUv = vec3(sNorm * zMeters, tNorm * zMeters, zMeters);

  vec4 clipPos = projectionMatrix * modelViewMatrix * vec4(worldX, worldY, worldZ, 1.0);
  if (uIsOcclusion == 1) {
    clipPos.z += 2.0e-4 * clipPos.w;
  }
  gl_Position = clipPos;
}
`;

export const LAYER_MESH_FRAG = /* glsl */ `
precision highp float;
precision highp int;

uniform sampler2D uAtlasTex;
uniform vec2 uAtlasSize;
uniform vec4 uPrimaryColorRect;
uniform vec4 uV1ColorRect;
uniform vec4 uOlColorRect;
uniform vec4 uOlDepthRect;
uniform vec2 uInvNearFar;
uniform float uOccInvalidCutoff;
uniform int uIsOcclusion;
uniform int uVideoStudioDecode;
uniform int uLegacyFullRangeDepth;
uniform int uDebugViewMode; // 0 = normal color, 1 = inverse-depth colormap

in vec3 vProjUv;
flat in float vOlSource;

out vec4 fragColor;

vec3 recoverStudioVideoColor(vec3 c) {
  float yp = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  float cbp = (c.b - yp) / 1.8556;
  float crp = (c.r - yp) / 1.5748;
  float yFull = (yp * 876.0 + 64.0) / 1023.0;
  float cbFull = cbp * (896.0 / 1023.0);
  float crFull = crp * (896.0 / 1023.0);
  return clamp(vec3(
    yFull + 1.402 * crFull,
    yFull - 0.344136 * cbFull - 0.714136 * crFull,
    yFull + 1.772 * cbFull
  ), 0.0, 1.0);
}

vec3 sampleRectLinear(vec4 rect, vec2 stNorm) {
  vec2 px = clamp(stNorm * rect.zw, vec2(0.5), rect.zw - 0.5);
  vec3 raw = texture(uAtlasTex, (rect.xy + px) / uAtlasSize).rgb;
  return (uVideoStudioDecode == 1) ? recoverStudioVideoColor(raw) : raw;
}

bool isOlDepthTexelValid(ivec2 c) {
  ivec2 maxC = ivec2(uOlDepthRect.zw) - 1;
  ivec2 clamped = clamp(c, ivec2(0), maxC);
  float rawG = texelFetch(uAtlasTex, ivec2(uOlDepthRect.xy) + clamped, 0).g;
  if (uVideoStudioDecode == 1) {
    float code10 = rawG * 876.0 + 64.0;
    return code10 >= max(uOccInvalidCutoff, 69.256);
  }
  float code10 = (uLegacyFullRangeDepth == 1) ? (rawG * 1023.0) : (rawG * 876.0 + 64.0);
  return code10 >= uOccInvalidCutoff;
}

void main() {
  if (uDebugViewMode == 1) {
    float invZ = 1.0 / max(vProjUv.z, 1e-4);
    float t = clamp((invZ - uInvNearFar.y) / max(uInvNearFar.x - uInvNearFar.y, 1e-5), 0.0, 1.0);
    vec3 farCol = vec3(0.10, 0.14, 0.42);
    vec3 midCol = vec3(0.12, 0.68, 0.62);
    vec3 nearCol = vec3(0.99, 0.86, 0.24);
    vec3 depthRgb = (t < 0.5) ? mix(farCol, midCol, t * 2.0) : mix(midCol, nearCol, (t - 0.5) * 2.0);
    fragColor = vec4(depthRgb, 1.0);
    return;
  }

  vec2 st = clamp(vProjUv.xy / max(vProjUv.z, 1e-5), vec2(0.0), vec2(1.0));

  if (uIsOcclusion == 0) {
    fragColor = vec4(sampleRectLinear(uPrimaryColorRect, st), 1.0);
    return;
  }

  if (vOlSource > 0.75) {
    fragColor = vec4(sampleRectLinear(uV1ColorRect, st), 1.0);
    return;
  }

  if (vOlSource > 0.25) {
    ivec2 dc = ivec2(floor(st * uOlDepthRect.zw));
    if (!isOlDepthTexelValid(dc)) {
      float bestR2 = 1e9;
      vec2 bestCenter = st * uOlDepthRect.zw;
      for (int dy = -2; dy <= 2; dy++) {
        for (int dx = -2; dx <= 2; dx++) {
          ivec2 cand = dc + ivec2(dx, dy);
          if (isOlDepthTexelValid(cand)) {
            float r2 = float(dx * dx + dy * dy);
            if (r2 < bestR2) {
              bestR2 = r2;
              bestCenter = vec2(cand) + 0.5;
            }
          }
        }
      }
      st = clamp(bestCenter / uOlDepthRect.zw, vec2(0.0), vec2(1.0));
      dc = ivec2(floor(st * uOlDepthRect.zw));
    }
    vec2 nudge = vec2(0.0);
    for (int dy = -1; dy <= 1; dy++) {
      for (int dx = -1; dx <= 1; dx++) {
        if (dx == 0 && dy == 0) continue;
        if (!isOlDepthTexelValid(dc + ivec2(dx, dy))) {
          nudge -= vec2(float(dx), float(dy));
        }
      }
    }
    float nLen = length(nudge);
    if (nLen > 1e-3) {
      st = clamp(st + 1.25 * (nudge / nLen) / uOlColorRect.zw, vec2(0.0), vec2(1.0));
    }
  }

  fragColor = vec4(sampleRectLinear(uOlColorRect, st), 1.0);
}
`;
