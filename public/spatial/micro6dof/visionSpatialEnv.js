/**
 * 3D 6DoF Spatial Environments (`public/spatial/micro6dof/visionSpatialEnv.js`).
 *
 * Ultra-lightweight WebGL2 / Three.js 3D virtual 6DoF scenes (<= 6 draw calls, zero per-frame allocations)
 * designed to run at locked 60 FPS on both desktop and mobile (Adreno 540 / Apple A14+) in Mono and SBS VR Box modes:
 *   - `alpine_terrace`  : Photorealistic 4K CC0 Alps Mountain Lookout Terrace + 1:1 Cedar Deck, Glass Railing, Table & Olive Planter
 *   - `sky_lounge`      : Photorealistic 4K CC0 Mountain Lake Panoramic Living Room + 1:1 Oak Floor, Console, Floor Lamp & Ficus
 *   - `vision_cinema`   : Apple Vision Dark Spatial Lounge & Twilight Horizon with live floor video bounce light
 *   - `vision_mountain` : Apple Vision Mt. Hood Twilight Peaks & Dark Alpine Lake Reflection
 *   - `calib_room`      : 1:1 Metric 6DoF Calibration Room (reused from iOS/Android `calibRoomRenderer.js`)
 *   - `vision_void`     : Pure Dark Apple Vision Cinema Stage with subtle floor reflection
 */
import * as THREE from 'three';

export const SPATIAL_ENV_IDS = Object.freeze([
  'alpine_terrace',
  'sky_lounge',
  'vision_cinema',
  'vision_mountain',
  'calib_room',
  'vision_void',
]);

export const SPATIAL_ENV_CATALOG = Object.freeze([
  { id: 'alpine_terrace', label: '雪山露台', enLabel: 'Alpine Terrace' },
  { id: 'sky_lounge', label: '湖景客厅', enLabel: 'Lakeview Lounge' },
  { id: 'vision_cinema', label: 'Vision 影院', enLabel: 'Vision Cinema' },
  { id: 'vision_mountain', label: '暮光雪山', enLabel: 'Twilight Peaks' },
  { id: 'calib_room', label: '6DoF 校准室', enLabel: '6DoF Metric Room' },
  { id: 'vision_void', label: '纯暗沉浸', enLabel: 'Dark Void' },
]);

export function normalizeSpatialEnvId(rawId) {
  const s = String(rawId || '').trim().toLowerCase();
  if (s === 'terrace' || s === 'alpine' || s === 'alpine_terrace' || s === 'alps' || s === 'real') return 'alpine_terrace';
  if (s === 'sky_lounge' || s === 'lake_lounge' || s === 'living' || s === 'living_room' || s === 'interior') return 'sky_lounge';
  if (s === 'cinema' || s === 'lounge' || s === 'vision_lounge' || s === 'vision_cinema') return 'vision_cinema';
  if (s === 'mountain' || s === 'hood' || s === 'mthood' || s === 'vision_mountain') return 'vision_mountain';
  if (s === 'calib' || s === 'calib-6dof' || s === 'calib_6dof' || s === 'calib_room' || s === 'room') return 'calib_room';
  if (s === 'void' || s === 'dark' || s === 'vision_void' || s === 'none') return 'vision_void';
  return 'alpine_terrace';
}

const PANO_ASSET_URLS = Object.freeze({
  alpine_terrace: new URL('./assets/alpine_terrace.jpg', import.meta.url).href,
  sky_lounge: new URL('./assets/sky_lounge_vista.jpg', import.meta.url).href,
});

// Photorealistic CC0 360 Panorama Sky Dome Shader (instant sunlit sky fallback while 4K JPG decodes)
const PANO_SKY_VS = `
precision highp float;
out vec2 vUv;
out vec3 vDir;
void main() {
  vUv = uv;
  vDir = normalize(position);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const PANO_SKY_FS = `
precision highp float;
in vec2 vUv;
in vec3 vDir;
uniform sampler2D uPanoTex;
uniform int uTexReady;
uniform float uExposure;
uniform int uFallbackTheme; // 0 = alpine sunlit, 1 = lakeview warm daylight
out vec4 outColor;

void main() {
  if (uTexReady == 1) {
    vec3 rgb = texture(uPanoTex, vUv).rgb * uExposure;
    outColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
    return;
  }
  vec3 d = normalize(vDir);
  float h = clamp(d.y, -1.0, 1.0);
  vec3 zenith = uFallbackTheme == 0 ? vec3(0.24, 0.46, 0.78) : vec3(0.28, 0.48, 0.76);
  vec3 horizon = uFallbackTheme == 0 ? vec3(0.76, 0.86, 0.96) : vec3(0.86, 0.85, 0.82);
  vec3 ground = uFallbackTheme == 0 ? vec3(0.30, 0.40, 0.24) : vec3(0.26, 0.34, 0.42);
  vec3 col = h >= 0.0
    ? mix(horizon, zenith, smoothstep(0.0, 0.70, h))
    : mix(horizon * 0.75, ground, smoothstep(0.0, -0.25, h));
  outColor = vec4(col, 1.0);
}
`;

// Real-world Timber Deck / European Oak Floor Shader with Analytic Contact AO & Live Window Bounce
const REAL_FLOOR_VS = `
precision highp float;
out vec3 vWorldPos;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const REAL_FLOOR_FS = `
precision highp float;
in vec3 vWorldPos;
uniform sampler2D uWoodTex;
uniform sampler2D uGlowTex;
uniform vec2 uTileScale;
uniform vec3 uWinCenter;
uniform vec2 uWinSize;
uniform float uGlowStrength;
uniform int uSceneKind; // 0 = alpine_terrace cedar deck, 1 = sky_lounge oak interior
out vec4 outColor;

float contactPad(vec2 p, vec2 c, vec2 r, float strength) {
  vec2 d = (p - c) / max(r, vec2(0.05));
  return 1.0 - strength * exp(-dot(d, d) * 1.8);
}

void main() {
  vec2 uv = vWorldPos.xz / max(uTileScale, vec2(0.2));
  vec3 albedo = texture(uWoodTex, uv).rgb;

  // Directional sunlit shading + gentle perspective depth falloff
  float sunGrad = uSceneKind == 0
    ? (0.94 + 0.14 * clamp(-vWorldPos.z * 0.28 + vWorldPos.x * 0.14, -0.5, 0.8))
    : (0.76 + 0.30 * smoothstep(2.2, -2.2, vWorldPos.z));

  float ao = 1.0;
  if (uSceneKind == 0) {
    // Contact shadows beneath left table, right olive planter, lounge chair, far planter & railing perimeter
    ao *= contactPad(vWorldPos.xz, vec2(-0.96, -1.48), vec2(0.36, 0.36), 0.34);
    ao *= contactPad(vWorldPos.xz, vec2(2.42, -1.96), vec2(0.34, 0.34), 0.38);
    ao *= contactPad(vWorldPos.xz, vec2(1.92, -1.75), vec2(0.55, 0.55), 0.32);
    ao *= contactPad(vWorldPos.xz, vec2(-2.05, -1.92), vec2(0.34, 0.34), 0.32);
    ao *= 1.0 - 0.18 * smoothstep(-2.00, -2.38, vWorldPos.z);
  } else {
    // Interior console, brass floor lamp, ficus pot & perimeter wall cove AO
    ao *= contactPad(vWorldPos.xz, vec2(0.0, -1.95), vec2(1.05, 0.34), 0.42);
    ao *= contactPad(vWorldPos.xz, vec2(-1.04, -1.55), vec2(0.28, 0.28), 0.30);
    ao *= contactPad(vWorldPos.xz, vec2(1.04, -1.60), vec2(0.34, 0.34), 0.38);
    ao *= 1.0 - 0.24 * smoothstep(2.45, 3.10, abs(vWorldPos.x));
    ao *= 1.0 - 0.22 * smoothstep(-2.05, -2.45, vWorldPos.z);
  }

  vec3 col = albedo * sunGrad * ao;

  // Soft floor bounce reflection directly beneath the floating spatial video window
  vec2 delta = vWorldPos.xz - uWinCenter.xz;
  vec2 rUv = vec2(
    clamp(0.5 + delta.x / max(uWinSize.x * 2.8, 0.9), 0.10, 0.90),
    clamp(0.30 + (delta.y + 1.2) / 4.2, 0.10, 0.90)
  );
  vec3 vidBounce = texture(uGlowTex, rUv).rgb;
  vec2 ell = vec2(delta.x / max(uWinSize.x * 1.9, 0.72), (delta.y - 0.25) / 1.55);
  float pool = exp(-dot(ell, ell) * 1.55) * uGlowStrength;
  float bounceGain = uSceneKind == 0 ? 0.11 : 0.20;
  col += vidBounce * pool * bounceGain;

  // Warm interior lamp pool on oak floor
  if (uSceneKind == 1) {
    vec2 lp = (vWorldPos.xz - vec2(-1.04, -1.55)) / 1.05;
    col += vec3(0.22, 0.15, 0.07) * exp(-dot(lp, lp) * 1.4) * 0.45;
  }

  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

// Real-Scale PBR-Lite Sunlit Architectural & Botanical Prop Shader (single merged draw call!)
const REAL_SOLID_VS = `
precision highp float;
in vec3 color;
in vec3 aMat; // x = roughness (0..1), y = metalness (0..1), z = baked vertex AO (0..1)
out vec3 vNormalW;
out vec3 vWorldPos;
out vec3 vColor;
out vec3 vMat;
void main() {
  vNormalW = normalize(mat3(modelMatrix) * normal);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vColor = color;
  vMat = aMat;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const REAL_SOLID_FS = `
precision highp float;
in vec3 vNormalW;
in vec3 vWorldPos;
in vec3 vColor;
in vec3 vMat;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uGroundColor;
uniform vec3 uWarmLampPos;
uniform vec3 uWarmLampColor;
out vec4 outColor;

void main() {
  vec3 n = normalize(vNormalW);
  vec3 v = normalize(cameraPosition - vWorldPos);
  vec3 l = normalize(uSunDir);
  float rough = clamp(vMat.x, 0.08, 1.0);
  float metal = clamp(vMat.y, 0.0, 1.0);
  float ao = clamp(vMat.z, 0.25, 1.0);

  // Sky / ground hemisphere GI + direct sun diffuse
  float hemi = 0.5 + 0.5 * n.y;
  vec3 ambient = mix(uGroundColor, uSkyColor, hemi) * ao;
  float ndl = max(dot(n, l), 0.0);
  float wrapDiff = max((dot(n, l) + 0.25) / 1.25, 0.0);
  vec3 diff = uSunColor * mix(ndl, wrapDiff, 0.35);

  // Subtle Blinn-Phong specular sheen (brushed bronze, travertine stone, ceramic mug, oiled wood)
  vec3 h = normalize(l + v);
  float shininess = mix(96.0, 10.0, rough);
  float specStr = mix(0.06, 0.58, metal) + (1.0 - rough) * 0.16;
  float spec = pow(max(dot(n, h), 0.0), shininess) * specStr * ndl;
  vec3 specCol = mix(vec3(1.0), vColor, metal) * uSunColor * spec;

  // Local warm accent point light (patio lantern in alpine_terrace, designer floor lamp in sky_lounge)
  vec3 toLamp = uWarmLampPos - vWorldPos;
  float d2 = dot(toLamp, toLamp);
  float att = 1.0 / (1.0 + d2 * 1.15);
  float lampNdl = max(dot(n, normalize(toLamp)), 0.0) * 0.72 + 0.28;
  vec3 warmFill = uWarmLampColor * att * lampNdl;

  // Gentle Fresnel sky rim for crisp 3D silhouette readability in stereo VR
  float fres = pow(1.0 - max(dot(n, v), 0.0), 3.0) * (1.0 - rough * 0.65);
  vec3 rim = uSkyColor * fres * 0.16;

  // Organic dappled leaf micro-variation for botanical foliage (eliminates smooth plastic-ball look at 0 draw-call cost!)
  vec3 albedo = vColor;
  if (albedo.g > albedo.r * 1.12 && rough > 0.68) {
    vec3 p3 = vWorldPos * 26.0;
    float dapple = sin(p3.x + sin(p3.z * 1.37)) * cos(p3.y * 1.25 + sin(p3.x * 1.13))
                 + 0.5 * sin(p3.z * 2.1 - p3.y * 1.8);
    float leafShade = clamp(0.88 + 0.16 * dapple + 0.10 * n.y, 0.66, 1.18);
    albedo *= leafShade;
  }

  vec3 base = albedo * (ambient * 0.62 + diff * 0.58 + warmFill);
  vec3 col = base + specCol + rim;
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

// Tempered Architectural Glass Shader (balustrade & panoramic window panes)
const REAL_GLASS_VS = `
precision highp float;
out vec3 vNormalW;
out vec3 vWorldPos;
void main() {
  vNormalW = normalize(mat3(modelMatrix) * normal);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const REAL_GLASS_FS = `
precision highp float;
in vec3 vNormalW;
in vec3 vWorldPos;
uniform vec3 uGlassTint;
uniform float uBaseAlpha;
out vec4 outColor;
void main() {
  vec3 n = normalize(vNormalW);
  vec3 v = normalize(cameraPosition - vWorldPos);
  float ndv = abs(dot(n, v));
  float fres = pow(1.0 - clamp(ndv, 0.0, 1.0), 2.6);
  // Subtle diagonal sky reflection glint
  float glint = smoothstep(0.70, 0.96, sin((vWorldPos.x * 1.4 + vWorldPos.y * 1.8) * 1.2) * 0.5 + 0.5) * 0.12;
  float a = clamp(uBaseAlpha + fres * 0.34 + glint, 0.04, 0.52);
  vec3 col = mix(uGlassTint, vec3(0.86, 0.94, 1.0), clamp(fres * 0.75 + glint * 1.5, 0.0, 1.0));
  outColor = vec4(col * a, a);
}
`;

// Warm Glowing Architectural Fixture Shader (patio lantern, floor lamp shade, ceiling cove)
const REAL_EMISSIVE_VS = `
precision highp float;
in vec3 color;
out vec3 vNormalW;
out vec3 vColor;
void main() {
  vNormalW = normalize(mat3(modelMatrix) * normal);
  vColor = color;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const REAL_EMISSIVE_FS = `
precision highp float;
in vec3 vNormalW;
in vec3 vColor;
out vec4 outColor;
void main() {
  float shade = 0.84 + 0.16 * clamp(vNormalW.y * 0.5 + 0.5, 0.0, 1.0);
  outColor = vec4(clamp(vColor * shade, 0.0, 1.0), 1.0);
}
`;

const SKY_VS = `
precision highp float;
out vec3 vDir;
void main() {
  vDir = normalize(position);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const SKY_FS = `
precision highp float;
in vec3 vDir;
uniform int uTheme; // 0 = vision_cinema, 1 = vision_mountain
out vec4 outColor;

float hash21(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

void main() {
  vec3 d = normalize(vDir);
  float h = clamp(d.y, -1.0, 1.0);
  float up = clamp(h, 0.0, 1.0);
  float az = (uTheme == 1 || h > 0.02) ? atan(d.x, -d.z) : 0.0; // skip trig below horizon in cinema

  vec3 col;
  if (uTheme == 1) {
    // Twilight Alpine Sky (Mt. Hood dusk palette)
    vec3 zenith = vec3(0.020, 0.032, 0.075);
    vec3 midSky = vec3(0.055, 0.072, 0.145);
    vec3 horizon = vec3(0.165, 0.115, 0.150);
    vec3 duskGlow = vec3(0.32, 0.17, 0.12) * exp(-abs(az) * 1.4) * exp(-abs(h - 0.04) * 10.0);
    col = mix(horizon, midSky, smoothstep(0.0, 0.26, up));
    col = mix(col, zenith, smoothstep(0.20, 0.85, up));
    col += duskGlow * 0.55;
    if (h < 0.0) {
      col = mix(horizon * 0.45, vec3(0.015, 0.020, 0.038), smoothstep(0.0, -0.35, h));
    }
  } else {
    // Apple Vision Spatial Cinema Twilight (dark obsidian zenith, subtle slate-blue horizon & soft aurora)
    vec3 zenith = vec3(0.014, 0.018, 0.032);
    vec3 midSky = vec3(0.026, 0.036, 0.062);
    vec3 horizon = vec3(0.052, 0.072, 0.118);
    col = mix(horizon, midSky, smoothstep(0.0, 0.24, up));
    col = mix(col, zenith, smoothstep(0.18, 0.78, up));
    if (h > 0.04) {
      // Subtle translucent aurora ribbon high behind the window (zero pow()!)
      float ribbon = sin(az * 2.5 + 0.6) * 0.08 + cos(az * 4.0 - 0.4) * 0.04;
      float ad = (h - 0.28 - ribbon) * 8.5;
      float auroraBand = exp(-ad * ad) * smoothstep(0.05, 0.3, up);
      col += vec3(0.035, 0.085, 0.135) * auroraBand * 0.55;
    } else if (h < 0.0) {
      col = mix(horizon * 0.40, vec3(0.012, 0.014, 0.022), smoothstep(0.0, -0.30, h));
    }
  }

  // Crisp subtle starfield above horizon (fast polynomial asin avoids transcendental stall on Adreno 540)
  if (h > 0.06) {
    float elevApprox = up * (1.0 + 0.16667 * up * up);
    vec2 starGrid = vec2(az * 42.0, elevApprox * 42.0);
    vec2 cell = floor(starGrid);
    vec2 f = fract(starGrid) - 0.5;
    float rnd = hash21(cell);
    if (rnd > 0.968) {
      float star = smoothstep(0.18, 0.02, length(f)) * smoothstep(0.06, 0.28, h);
      float tint = fract(rnd * 97.3);
      vec3 starCol = mix(vec3(0.75, 0.86, 1.0), vec3(1.0, 0.92, 0.80), tint);
      col += starCol * star * (uTheme == 1 ? 0.58 : 0.42);
    }
  }

  outColor = vec4(col, 1.0);
}
`;

const FLOOR_VS = `
precision highp float;
out vec3 vWorldPos;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FLOOR_FS = `
precision highp float;
in vec3 vWorldPos;
uniform int uTheme; // 0 = vision_cinema, 1 = vision_mountain, 2 = vision_void
uniform sampler2D uGlowTex;
uniform vec3 uWinCenter;
uniform vec2 uWinSize;
uniform float uGlowStrength;
uniform float uMobilePerf;
out vec4 outColor;

float ringLine(float r, float spacing, float widthPx) {
  float p = r / spacing;
  float g = abs(fract(p - 0.5) - 0.5) / max(fwidth(p), 1e-4);
  return 1.0 - smoothstep(widthPx * 0.5, widthPx * 0.5 + 1.0, g);
}

float gridLine2(vec2 coord, float spacing, float widthPx) {
  vec2 p = coord / spacing;
  vec2 g = abs(fract(p - 0.5) - 0.5) / max(fwidth(p), vec2(1e-4));
  float d = min(g.x, g.y);
  return 1.0 - smoothstep(widthPx * 0.5, widthPx * 0.5 + 1.0, d);
}

void main() {
  float radial = length(vWorldPos.xz);
  float distFade = 1.0 - smoothstep(4.5, 16.5, radial);

  vec3 baseCol;
  if (uTheme == 1) {
    // Dark glassy alpine reflection lake (organic multi-frequency ripples, zero grid moire)
    float w1 = sin(vWorldPos.z * 3.4 + sin(vWorldPos.x * 1.35) * 1.4);
    float w2 = cos(vWorldPos.z * 7.8 - vWorldPos.x * 1.9 + 0.7);
    float ripple = (0.62 * w1 + 0.38 * w2) * smoothstep(14.0, 2.5, radial);
    baseCol = vec3(0.020, 0.028, 0.052) + vec3(0.006, 0.010, 0.018) * ripple * distFade;
    float shore = smoothstep(5.5, 14.0, radial);
    baseCol = mix(baseCol, vec3(0.015, 0.019, 0.032), shore);
  } else if (uTheme == 2) {
    // Pure dark void floor (subtle reflection catcher only)
    baseCol = vec3(0.0196, 0.0196, 0.0275);
  } else {
    // Architectural obsidian cinema lounge platform
    baseCol = vec3(0.020, 0.024, 0.036);
    if (distFade > 0.002) {
      float subGrid = gridLine2(vWorldPos.xz, 1.0, 1.05);
      float rings = ringLine(radial, 1.5, 1.25);
      baseCol += vec3(0.042, 0.064, 0.098) * subGrid * 0.32 * distFade;
      baseCol += vec3(0.072, 0.120, 0.180) * rings * 0.28 * distFade;
      // Center sightline accent
      float fwX = max(fwidth(vWorldPos.x), 0.003);
      float centerGuide = (1.0 - smoothstep(0.004, 0.004 + fwX * 1.4, abs(vWorldPos.x)))
        * smoothstep(0.5, -0.4, vWorldPos.z) * smoothstep(-6.0, -1.5, vWorldPos.z);
      baseCol += vec3(0.09, 0.15, 0.23) * centerGuide * 0.22;
    }
  }

  vec3 col = baseCol;
  if (uGlowStrength > 0.005) {
    vec2 delta = vWorldPos.xz - uWinCenter.xz;
    vec2 ell = vec2(delta.x / max(uWinSize.x * 1.85, 0.72), (delta.y - 0.30) / 1.55);
    float ellSq = dot(ell, ell);
    if (ellSq < 4.5) {
      vec2 rUv = vec2(
        clamp(0.5 + delta.x / max(uWinSize.x * 2.8, 0.9), 0.12, 0.88),
        clamp(0.32 + (delta.y + 1.2) / 4.2, 0.12, 0.88)
      );
      vec3 vidBounce;
      if (uMobilePerf > 0.5) {
        // uGlowTex is already 32x32 2-pass Gaussian blurred: 1 bilinear tap cuts floor texture bandwidth 5x!
        vidBounce = texture(uGlowTex, rUv).rgb;
      } else {
        vec2 bOff = vec2(0.14, 0.16);
        vidBounce = (
          texture(uGlowTex, rUv).rgb * 2.0 +
          texture(uGlowTex, clamp(rUv + vec2( bOff.x,  bOff.y), 0.04, 0.96)).rgb +
          texture(uGlowTex, clamp(rUv + vec2(-bOff.x,  bOff.y), 0.04, 0.96)).rgb +
          texture(uGlowTex, clamp(rUv + vec2( bOff.x, -bOff.y), 0.04, 0.96)).rgb +
          texture(uGlowTex, clamp(rUv + vec2(-bOff.x, -bOff.y), 0.04, 0.96)).rgb
        ) / 6.0;
      }
      float pool = exp(-ellSq * 1.45) * uGlowStrength;
      float sheen = uTheme == 1 ? 0.34 : (uTheme == 2 ? 0.18 : 0.26);
      col += vidBounce * pool * sheen;
    }
  }
  if (uTheme != 2) {
    col = mix(vec3(0.015, 0.018, 0.028), col, clamp(distFade + 0.15, 0.0, 1.0));
  }
  outColor = vec4(col, 1.0);
}
`;

const MOUNTAIN_VS = `
precision highp float;
out float vHeight;
out vec3 vWorldPos;
void main() {
  vHeight = position.y;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const MOUNTAIN_FS = `
precision highp float;
in float vHeight;
in vec3 vWorldPos;
uniform vec3 uBaseColor;
uniform vec3 uPeakColor;
uniform float uMaxHeight;
uniform float uSnowMix;
out vec4 outColor;
void main() {
  float t = clamp((vHeight + 1.2) / max(uMaxHeight, 0.5), 0.0, 1.0);
  vec3 col = mix(uBaseColor, uPeakColor, smoothstep(0.18, 0.95, t));
  if (uSnowMix > 0.01) {
    float snow = smoothstep(0.62, 0.92, t);
    col = mix(col, vec3(0.30, 0.35, 0.48), snow * uSnowMix);
  }
  // Subtle atmospheric depth haze near base
  float baseHaze = smoothstep(0.28, 0.0, t);
  col = mix(col, uBaseColor * 1.15, baseHaze * 0.4);
  outColor = vec4(col, 1.0);
}
`;

const PILLAR_VS = `
precision highp float;
out vec3 vNormalW;
out vec3 vLocalPos;
void main() {
  vNormalW = normalize(mat3(modelMatrix) * normal);
  vLocalPos = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const PILLAR_FS = `
precision highp float;
in vec3 vNormalW;
in vec3 vLocalPos;
uniform vec3 uAccentColor;
out vec4 outColor;
void main() {
  vec3 n = normalize(vNormalW);
  float key = 0.32 + 0.48 * max(dot(n, normalize(vec3(0.35, 0.75, 0.55))), 0.0);
  vec3 stone = vec3(0.048, 0.058, 0.082) * key;
  // Soft vertical spatial light strip along inner face
  float strip = smoothstep(0.038, 0.008, abs(vLocalPos.x)) * smoothstep(-1.1, -0.3, vLocalPos.y) * smoothstep(1.15, 0.4, vLocalPos.y);
  vec3 col = stone + uAccentColor * strip * 0.45;
  outColor = vec4(col, 1.0);
}
`;

// Exact 1:1 Metric 6DoF Calibration Room Shaders (reused/ported from iOS/Android calibRoomRenderer.js)
const CALIB_GRID_VS = `
precision highp float;
out vec3 vWorldPos;
out vec3 vNormalW;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vNormalW = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const CALIB_GRID_FS = `
precision highp float;
in vec3 vWorldPos;
in vec3 vNormalW;
out vec4 outColor;

float gridLine(vec2 coord, float spacing, float widthPx) {
  vec2 p = coord / spacing;
  vec2 g = abs(fract(p - 0.5) - 0.5) / max(fwidth(p), vec2(1e-4));
  float d = min(g.x, g.y);
  return 1.0 - smoothstep(widthPx * 0.5, widthPx * 0.5 + 1.0, d);
}

void main() {
  vec3 n = normalize(vNormalW);
  float dist = length(vWorldPos);
  float fog = clamp(1.0 - smoothstep(5.5, 13.5, dist), 0.20, 1.0);
  vec3 col;

  if (n.y > 0.5) {
    // Floor (y = -0.55m): exact 0.5m x 0.5m anti-aliased checkerboard
    vec2 tile = vWorldPos.xz / 0.5;
    vec2 fw = max(fwidth(tile), vec2(1e-4));
    vec2 cell = floor(tile);
    float checker = mod(cell.x + cell.y, 2.0);
    float aaFade = clamp(1.0 - max(fw.x, fw.y) * 1.6, 0.0, 1.0);
    float cMix = mix(0.5, checker, aaFade);
    col = mix(vec3(0.095, 0.118, 0.158), vec3(0.175, 0.212, 0.272), cMix);

    float line05 = gridLine(vWorldPos.xz, 0.5, 1.2);
    col = mix(col, vec3(0.30, 0.38, 0.50), line05 * 0.55);

    float line10 = gridLine(vWorldPos.xz, 1.0, 1.8);
    col = mix(col, vec3(0.24, 0.72, 0.92), line10 * 0.72);

    if (abs(vWorldPos.x) <= 0.50 && vWorldPos.z <= 0.5 && vWorldPos.z >= -4.5) {
      float zTick = gridLine(vec2(vWorldPos.z, 0.25), 0.1, 1.1);
      col = mix(col, vec3(0.85, 0.92, 1.0), zTick * 0.22);
    }

    float fwZ = max(fwidth(vWorldPos.z), 0.002);
    float s05 = 1.0 - smoothstep(0.007, 0.007 + fwZ * 1.5, abs(vWorldPos.z + 0.50));
    float s10 = 1.0 - smoothstep(0.010, 0.010 + fwZ * 1.5, abs(vWorldPos.z + 1.00));
    float s20 = 1.0 - smoothstep(0.010, 0.010 + fwZ * 1.5, abs(vWorldPos.z + 2.00));
    float s40 = 1.0 - smoothstep(0.012, 0.012 + fwZ * 1.5, abs(vWorldPos.z + 4.00));
    col = mix(col, vec3(0.96, 0.62, 0.08), s05 * 0.90);
    col = mix(col, vec3(0.22, 0.78, 0.98), s10 * 0.95);
    col = mix(col, vec3(0.10, 0.78, 0.52), s20 * 0.90);
    col = mix(col, vec3(0.68, 0.36, 0.96), s40 * 0.90);

    float fwX = max(fwidth(vWorldPos.x), 0.002);
    float sCenter = 1.0 - smoothstep(0.005, 0.005 + fwX * 1.5, abs(vWorldPos.x));
    col = mix(col, vec3(0.95, 0.97, 1.0), sCenter * 0.45);
  } else if (n.y < -0.5) {
    col = vec3(0.068, 0.084, 0.115);
    col = mix(col, vec3(0.15, 0.20, 0.27), gridLine(vWorldPos.xz, 0.5, 1.0) * 0.45);
    col = mix(col, vec3(0.20, 0.42, 0.58), gridLine(vWorldPos.xz, 1.0, 1.4) * 0.55);
  } else {
    vec2 wallCoord = abs(n.x) > 0.5 ? vWorldPos.zy : vWorldPos.xy;
    col = vec3(0.082, 0.102, 0.140);
    col = mix(col, vec3(0.18, 0.23, 0.31), gridLine(wallCoord, 0.5, 1.1) * 0.55);
    col = mix(col, vec3(0.20, 0.54, 0.74), gridLine(wallCoord, 1.0, 1.6) * 0.65);

    // Eye-level horizon band (y = 0.0m in eye-origin coordinates)
    float fwY = max(fwidth(vWorldPos.y), 0.002);
    float hLine = 1.0 - smoothstep(0.006, 0.006 + fwY * 1.5, abs(vWorldPos.y));
    col = mix(col, vec3(0.95, 0.80, 0.35), hLine * 0.55);
  }

  col *= fog;
  outColor = vec4(col, 1.0);
}
`;

const CALIB_SOLID_VS = `
precision highp float;
in vec3 color;
out vec3 vNormalW;
out vec3 vColor;
void main() {
  vNormalW = normalize(mat3(modelMatrix) * normal);
  vColor = color;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const CALIB_SOLID_FS = `
precision highp float;
in vec3 vNormalW;
in vec3 vColor;
out vec4 outColor;
void main() {
  vec3 n = normalize(vNormalW);
  float diff = 0.44 + 0.46 * max(dot(n, normalize(vec3(0.45, 0.85, 0.55))), 0.0)
             + 0.15 * max(dot(n, normalize(vec3(-0.6, 0.3, -0.4))), 0.0);
  outColor = vec4(vColor * diff, 1.0);
}
`;

const CALIB_LABEL_VS = `
precision highp float;
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const CALIB_LABEL_FS = `
precision highp float;
in vec2 vUv;
uniform sampler2D uAtlas;
out vec4 outColor;
void main() {
  vec4 c = texture(uAtlas, vUv);
  if (c.a < 0.08) discard;
  outColor = c;
}
`;

function pushCalibLabelQuad(posArr, uvArr, cx, cy, cz, width, height, u0, v0, u1, v1) {
  const hw = width * 0.5;
  const hh = height * 0.5;
  const verts = [
    [cx - hw, cy - hh, cz, u0, v1],
    [cx + hw, cy - hh, cz, u1, v1],
    [cx + hw, cy + hh, cz, u1, v0],
    [cx - hw, cy - hh, cz, u0, v1],
    [cx + hw, cy + hh, cz, u1, v0],
    [cx - hw, cy + hh, cz, u0, v0],
  ];
  for (const v of verts) {
    posArr.push(v[0], v[1], v[2]);
    uvArr.push(v[3], v[4]);
  }
}

function buildCalibLabelAtlasCanvas() {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, 1024, 512);

  const drawBadge = (x, y, w, h, accent, numText, distText, subText) => {
    ctx.fillStyle = 'rgba(10, 15, 24, 0.94)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 10;
    ctx.strokeRect(x + 6, y + 6, w - 12, h - 12);
    ctx.fillStyle = accent;
    ctx.fillRect(x + 12, y + 12, w - 24, 62);
    ctx.fillStyle = '#081018';
    ctx.font = 'bold 40px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(numText, x + w * 0.5, y + 44);
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 74px system-ui, -apple-system, sans-serif';
    ctx.fillText(distText, x + w * 0.5, y + 132);
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '600 26px system-ui, -apple-system, sans-serif';
    ctx.fillText(subText, x + w * 0.5, y + 206);
  };

  drawBadge(0, 0, 256, 256, '#f59e0b', 'PILLAR #1', '0.5 m', 'NEAR REF');
  drawBadge(256, 0, 256, 256, '#38bdf8', 'PILLAR #2', '1.0 m', '+30cm -> 0.7m');
  drawBadge(512, 0, 256, 256, '#10b981', 'PILLAR #3', '2.0 m', 'MID DEPTH');
  drawBadge(768, 0, 256, 256, '#a855f7', 'PILLAR #4', '4.0 m', 'FAR DEPTH');

  // Bottom half (y=256..512): exact 1.000 m graduated horizontal metric ruler (-50..+50 cm)
  const rx = 0;
  const ry = 256;
  const rw = 1024;
  const rh = 256;
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(rx, ry, rw, rh);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 8;
  ctx.strokeRect(rx + 4, ry + 4, rw - 8, rh - 8);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(rx + 8, ry + 8, rw - 16, 52);
  ctx.fillStyle = '#38bdf8';
  ctx.font = 'bold 30px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('1.00 m METRIC RULER  (100 cm · 1:1 6DoF SCALE)', rx + rw * 0.5, ry + 34);

  for (let cm = 0; cm <= 100; cm++) {
    const tx = (cm / 100) * rw;
    const is10 = cm % 10 === 0;
    const is5 = cm % 5 === 0;
    const tickH = is10 ? 96 : is5 ? 62 : 34;
    ctx.strokeStyle = cm === 50 ? '#ef4444' : is10 ? '#0f172a' : '#475569';
    ctx.lineWidth = cm === 50 ? 6 : is10 ? 4 : is5 ? 2.5 : 1.5;
    ctx.beginPath();
    ctx.moveTo(tx, ry + 64);
    ctx.lineTo(tx, ry + 64 + tickH);
    ctx.stroke();
    if (is10) {
      const relCm = cm - 50;
      const txt = relCm === 0 ? '0' : relCm > 0 ? `+${relCm}` : `${relCm}`;
      ctx.fillStyle = cm === 50 ? '#dc2626' : '#0f172a';
      ctx.font = 'bold 28px system-ui, -apple-system, sans-serif';
      ctx.textAlign = cm === 0 ? 'left' : cm === 100 ? 'right' : 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(txt, cm === 0 ? tx + 6 : cm === 100 ? tx - 6 : tx, ry + 174);
    }
  }
  ctx.fillStyle = '#334155';
  ctx.font = 'bold 22px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('cm   (30 cm = 3 major divisions = 0.6 floor tiles)', rx + rw * 0.5, ry + 216);

  return canvas;
}

function buildMountainRingGeometry(radius, floorY, baseHeight, ampHeight, seedPhase, segments = 96) {
  const verts = new Float32Array((segments + 1) * 2 * 3);
  const indices = new Uint16Array(segments * 6);
  let vp = 0;
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const x = Math.sin(a) * radius;
    const z = -Math.cos(a) * radius;
    // Layered smooth ridge silhouette with a dramatic hero peak slightly off-center ahead
    const ridge =
      0.48 * Math.pow(0.5 + 0.5 * Math.sin(a * 3.0 + seedPhase), 1.4) +
      0.30 * Math.pow(0.5 + 0.5 * Math.cos(a * 7.0 - seedPhase * 1.7), 1.6) +
      0.16 * (0.5 + 0.5 * Math.sin(a * 13.0 + seedPhase * 2.9)) +
      0.26 * Math.exp(-Math.pow((a - 0.35) * 2.2, 2.0)) +
      0.22 * Math.exp(-Math.pow((a - (Math.PI * 2 - 0.45)) * 2.5, 2.0));
    const topY = floorY + baseHeight + ridge * ampHeight;
    // bottom vertex
    verts[vp++] = x;
    verts[vp++] = floorY - 0.25;
    verts[vp++] = z;
    // top vertex
    verts[vp++] = x;
    verts[vp++] = topY;
    verts[vp++] = z;
  }
  let ip = 0;
  for (let i = 0; i < segments; i++) {
    const b0 = i * 2;
    const t0 = b0 + 1;
    const b1 = b0 + 2;
    const t1 = b0 + 3;
    indices[ip++] = b0;
    indices[ip++] = t0;
    indices[ip++] = b1;
    indices[ip++] = b1;
    indices[ip++] = t0;
    indices[ip++] = t1;
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(verts, 3));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  return geom;
}

function pushCalibQuad(posArr, normArr, p0, p1, p2, p3, n) {
  const pts = [p0, p1, p2, p0, p2, p3];
  for (const p of pts) {
    posArr.push(p[0], p[1], p[2]);
    normArr.push(n[0], n[1], n[2]);
  }
}

function pushColoredBox(posArr, normArr, colArr, cx, cy, cz, sx, sy, sz, col) {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const x0 = cx - hx;
  const x1 = cx + hx;
  const y0 = cy - hy;
  const y1 = cy + hy;
  const z0 = cz - hz;
  const z1 = cz + hz;
  const faces = [
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]],
    [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]],
    [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]],
    [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]],
    [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]],
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]],
  ];
  for (const [a, b, c, d, n] of faces) {
    for (const p of [a, b, c, a, c, d]) {
      posArr.push(p[0], p[1], p[2]);
      normArr.push(n[0], n[1], n[2]);
      colArr.push(col[0], col[1], col[2]);
    }
  }
}

/**
 * Generates a seamless tileable high-resolution wood texture on Canvas2D (no external downloads needed).
 * - `cedar`: Outdoor sunlit honey-cedar terrace decking with dark expansion seams & stainless screw dots.
 * - `oak`  : Warm Scandinavian brushed wide-plank interior oak parquet with staggered board joints.
 */
function buildWoodFloorTexture(kind = 'cedar', anisotropy = 4) {
  if (typeof document === 'undefined') return null;
  const size = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  let seed = kind === 'cedar' ? 1337 : 4242;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const planks = kind === 'cedar' ? 8 : 6;
  const plankH = size / planks;

  for (let p = 0; p < planks; p++) {
    const y0 = p * plankH;
    const toneShift = (rand() - 0.5) * 18;
    const rBase = (kind === 'cedar' ? 156 : 168) + toneShift;
    const gBase = (kind === 'cedar' ? 114 : 138) + toneShift * 0.85;
    const bBase = (kind === 'cedar' ? 76 : 104) + toneShift * 0.65;

    ctx.fillStyle = `rgb(${Math.round(rBase)},${Math.round(gBase)},${Math.round(bBase)})`;
    ctx.fillRect(0, y0, size, plankH);

    // Subtle organic wood-grain fibers along each board
    const fibers = kind === 'cedar' ? 38 : 28;
    for (let f = 0; f < fibers; f++) {
      const fy = y0 + 3 + rand() * (plankH - 6);
      const dark = rand() > 0.42;
      const alpha = 0.04 + rand() * 0.09;
      ctx.strokeStyle = dark
        ? `rgba(48, 28, 14, ${alpha.toFixed(3)})`
        : `rgba(225, 190, 145, ${(alpha * 0.7).toFixed(3)})`;
      ctx.lineWidth = 1 + rand() * 2.4;
      ctx.beginPath();
      const waveAmp = 1.5 + rand() * 4.0;
      const waveFreq = 0.004 + rand() * 0.008;
      const phase = rand() * Math.PI * 2;
      ctx.moveTo(0, fy);
      for (let x = 32; x <= size; x += 32) {
        ctx.lineTo(x, fy + Math.sin(x * waveFreq + phase) * waveAmp);
      }
      ctx.stroke();
    }

    // Occasional subtle warm wood knot
    if (rand() > 0.55) {
      const kx = 90 + rand() * (size - 180);
      const ky = y0 + plankH * (0.25 + rand() * 0.5);
      const rx = 14 + rand() * 16;
      const ry = 4 + rand() * 5;
      const grad = ctx.createRadialGradient(kx, ky, 1, kx, ky, rx);
      grad.addColorStop(0, 'rgba(62, 36, 18, 0.34)');
      grad.addColorStop(0.55, 'rgba(84, 52, 26, 0.14)');
      grad.addColorStop(1, 'rgba(84, 52, 26, 0.0)');
      ctx.save();
      ctx.translate(kx, ky);
      ctx.scale(1, ry / rx);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Staggered cross-board seam
    const seamX = Math.round(((p * 397 + 180) % (size - 120)) + 60);
    ctx.fillStyle = kind === 'cedar' ? 'rgba(34, 22, 12, 0.62)' : 'rgba(66, 48, 30, 0.36)';
    ctx.fillRect(seamX, y0, kind === 'cedar' ? 4 : 2, plankH);

    // Horizontal deck/plank groove + beveled sun highlight
    ctx.fillStyle = kind === 'cedar' ? 'rgba(28, 18, 10, 0.78)' : 'rgba(58, 42, 26, 0.34)';
    ctx.fillRect(0, y0, size, kind === 'cedar' ? 5 : 2.5);
    ctx.fillStyle = 'rgba(255, 232, 200, 0.12)';
    ctx.fillRect(0, y0 + (kind === 'cedar' ? 5 : 2.5), size, 2);

    if (kind === 'cedar') {
      // Subtle recessed deck screw dots flanking cross-seams
      ctx.fillStyle = 'rgba(42, 34, 28, 0.45)';
      for (const sx of [seamX - 18, seamX + 20]) {
        ctx.beginPath();
        ctx.arc(sx, y0 + plankH * 0.24, 2.4, 0, Math.PI * 2);
        ctx.arc(sx, y0 + plankH * 0.76, 2.4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = Math.max(1, Math.min(8, Number(anisotropy) || 4));
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Lightweight merged BufferGeometry builder for 1:1 PBR-lite props & architecture (single draw call!).
 */
class LitMeshBuilder {
  constructor() {
    this.pos = [];
    this.norm = [];
    this.col = [];
    this.mat = []; // [roughness, metalness, ao]
  }

  pushTri(p0, p1, p2, n0, n1, n2, col, rough = 0.72, metal = 0.0, ao = 1.0) {
    this.pos.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
    this.norm.push(n0[0], n0[1], n0[2], n1[0], n1[1], n1[2], n2[0], n2[1], n2[2]);
    this.col.push(col[0], col[1], col[2], col[0], col[1], col[2], col[0], col[1], col[2]);
    this.mat.push(rough, metal, ao, rough, metal, ao, rough, metal, ao);
  }

  pushBox(cx, cy, cz, sx, sy, sz, col, rough = 0.72, metal = 0.0, yawRad = 0, aoBot = 0.78, aoTop = 1.0) {
    const hx = sx * 0.5;
    const hy = sy * 0.5;
    const hz = sz * 0.5;
    const cosY = Math.cos(yawRad);
    const sinY = Math.sin(yawRad);
    const xf = (lx, ly, lz) => [
      cx + lx * cosY + lz * sinY,
      cy + ly,
      cz - lx * sinY + lz * cosY,
    ];
    const nf = (nx, ny, nz) => [
      nx * cosY + nz * sinY,
      ny,
      -nx * sinY + nz * cosY,
    ];
    const faces = [
      [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz], [0, 0, 1], [aoBot, aoBot, aoTop, aoTop]],
      [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz], [0, 0, -1], [aoBot, aoBot, aoTop, aoTop]],
      [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz], [-1, 0, 0], [aoBot, aoBot, aoTop, aoTop]],
      [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz], [1, 0, 0], [aoBot, aoBot, aoTop, aoTop]],
      [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz], [0, 1, 0], [aoTop, aoTop, aoTop, aoTop]],
      [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz], [0, -1, 0], [aoBot, aoBot, aoBot, aoBot]],
    ];
    for (const [a, b, c, d, n, aos] of faces) {
      const pa = xf(a[0], a[1], a[2]);
      const pb = xf(b[0], b[1], b[2]);
      const pc = xf(c[0], c[1], c[2]);
      const pd = xf(d[0], d[1], d[2]);
      const wn = nf(n[0], n[1], n[2]);
      const verts = [
        [pa, aos[0]], [pb, aos[1]], [pc, aos[2]],
        [pa, aos[0]], [pc, aos[2]], [pd, aos[3]],
      ];
      for (const [p, aoVal] of verts) {
        this.pos.push(p[0], p[1], p[2]);
        this.norm.push(wn[0], wn[1], wn[2]);
        this.col.push(col[0], col[1], col[2]);
        this.mat.push(rough, metal, aoVal);
      }
    }
  }

  pushCylinder(cx, yBot, cz, rBot, rTop, height, segs, col, rough = 0.65, metal = 0.0, capTop = true, capBot = true, aoBot = 0.72, aoTop = 1.0) {
    const yTop = yBot + height;
    const slope = (rBot - rTop) / Math.max(height, 1e-4);
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const c0 = Math.cos(a0);
      const s0 = Math.sin(a0);
      const c1 = Math.cos(a1);
      const s1 = Math.sin(a1);

      const nLen = Math.hypot(1, slope);
      const n0 = [c0 / nLen, slope / nLen, s0 / nLen];
      const n1 = [c1 / nLen, slope / nLen, s1 / nLen];

      const p0b = [cx + rBot * c0, yBot, cz + rBot * s0];
      const p1b = [cx + rBot * c1, yBot, cz + rBot * s1];
      const p0t = [cx + rTop * c0, yTop, cz + rTop * s0];
      const p1t = [cx + rTop * c1, yTop, cz + rTop * s1];

      // Side quad (CCW outward)
      const sideVerts = [
        [p0b, n0, aoBot], [p0t, n0, aoTop], [p1t, n1, aoTop],
        [p0b, n0, aoBot], [p1t, n1, aoTop], [p1b, n1, aoBot],
      ];
      for (const [p, n, ao] of sideVerts) {
        this.pos.push(p[0], p[1], p[2]);
        this.norm.push(n[0], n[1], n[2]);
        this.col.push(col[0], col[1], col[2]);
        this.mat.push(rough, metal, ao);
      }

      if (capTop && rTop > 1e-4) {
        this.pushTri([cx, yTop, cz], p1t, p0t, [0, 1, 0], [0, 1, 0], [0, 1, 0], col, rough, metal, aoTop);
      }
      if (capBot && rBot > 1e-4) {
        this.pushTri([cx, yBot, cz], p0b, p1b, [0, -1, 0], [0, -1, 0], [0, -1, 0], col, rough, metal, aoBot);
      }
    }
  }

  pushFoliageSphere(cx, cy, cz, rx, ry, rz, col, rough = 0.78) {
    // Smooth organic multi-facet botanical leaf canopy (zero checkerboard faceting)
    const segU = 12;
    const segV = 7;
    for (let iv = 0; iv < segV; iv++) {
      const t0 = (iv / segV) * Math.PI;
      const t1 = ((iv + 1) / segV) * Math.PI;
      const st0 = Math.sin(t0);
      const ct0 = Math.cos(t0);
      const st1 = Math.sin(t1);
      const ct1 = Math.cos(t1);
      for (let iu = 0; iu < segU; iu++) {
        const p0 = (iu / segU) * Math.PI * 2;
        const p1 = ((iu + 1) / segU) * Math.PI * 2;
        const vtx = (st, ct, ph) => {
          const wob = 1.0 + 0.09 * Math.sin(ph * 3.0 + ct * 3.5) * st + 0.05 * Math.cos(ph * 5.0 - ct * 2.5) * st;
          const lx = st * Math.cos(ph) * wob;
          const ly = ct * wob;
          const lz = st * Math.sin(ph) * wob;
          const nLen = Math.hypot(lx / rx, ly / ry, lz / rz) || 1;
          return {
            p: [cx + lx * rx, cy + ly * ry, cz + lz * rz],
            n: [(lx / rx) / nLen, (ly / ry) / nLen, (lz / rz) / nLen],
            ao: 0.62 + 0.38 * (0.5 + 0.5 * ct),
          };
        };
        const a = vtx(st0, ct0, p0);
        const b = vtx(st1, ct1, p0);
        const c = vtx(st1, ct1, p1);
        const d = vtx(st0, ct0, p1);
        // Smooth sunlit crown-to-underside botanical gradient (no checkerboard!)
        const crownGrad = 0.86 + 0.22 * (0.5 + 0.5 * ((ct0 + ct1) * 0.5));
        const cTint = [col[0] * crownGrad, col[1] * crownGrad, col[2] * crownGrad];
        if (iv > 0) {
          this.pushTri(a.p, c.p, b.p, a.n, c.n, b.n, cTint, rough, 0.0, (a.ao + b.ao + c.ao) / 3);
        }
        if (iv < segV - 1) {
          this.pushTri(a.p, d.p, c.p, a.n, d.n, c.n, cTint, rough, 0.0, (a.ao + c.ao + d.ao) / 3);
        }
      }
    }
  }

  buildGeometry() {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(this.norm, 3));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geom.setAttribute('aMat', new THREE.Float32BufferAttribute(this.mat, 3));
    return geom;
  }
}

function pushGlassQuad(posArr, normArr, p0, p1, p2, p3, n) {
  for (const p of [p0, p1, p2, p0, p2, p3]) {
    posArr.push(p[0], p[1], p[2]);
    normArr.push(n[0], n[1], n[2]);
  }
}

export class VisionSpatialEnvironment extends THREE.Group {
  constructor(glowTexture, opts = {}) {
    super();
    this.envId = 'alpine_terrace';
    this._onAssetLoaded = typeof opts.onAssetLoaded === 'function' ? opts.onAssetLoaded : null;
    this._maxAnisotropy = Math.max(1, Math.min(8, Number(opts.maxAnisotropy) || 4));
    this._disposables = [];
    this._panoCache = new Map();
    this._panoLoader = new THREE.TextureLoader();

    // 0. Photorealistic 4K CC0 360 Panorama Sky Dome (alpine_terrace & sky_lounge)
    const panoGeom = new THREE.SphereGeometry(38, 48, 24);
    panoGeom.scale(-1, 1, 1); // Un-mirrored inward-facing real-world orientation
    this._panoMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PANO_SKY_VS,
      fragmentShader: PANO_SKY_FS,
      uniforms: {
        uPanoTex: { value: null },
        uTexReady: { value: 0 },
        uExposure: { value: 1.0 },
        uFallbackTheme: { value: 0 },
      },
      side: THREE.FrontSide,
      depthWrite: false,
      depthTest: true,
    });
    this._panoSkyMesh = new THREE.Mesh(panoGeom, this._panoMat);
    this._panoSkyMesh.renderOrder = -22;
    this._panoSkyMesh.frustumCulled = false;
    this._disposables.push(panoGeom, this._panoMat);

    // 1. Real-World 1:1 Photorealistic Scenes (`alpine_terrace` & `sky_lounge`)
    this._realFloorMats = [];
    this._alpineGroup = this._buildAlpineTerraceGroup(glowTexture);
    this._skyLoungeGroup = this._buildSkyLoungeGroup(glowTexture);

    // 2. Shared 360 Procedural Twilight Sky Dome (vision_cinema & vision_mountain)
    const skyGeom = new THREE.SphereGeometry(38, 32, 20);
    this._skyMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: SKY_VS,
      fragmentShader: SKY_FS,
      uniforms: { uTheme: { value: 0 } },
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: true,
    });
    this._skyMesh = new THREE.Mesh(skyGeom, this._skyMat);
    this._skyMesh.renderOrder = -20;
    this._skyMesh.frustumCulled = false;
    this._disposables.push(skyGeom, this._skyMat);

    // 3. Shared Reflective Floor Plane (vision_cinema, vision_mountain, vision_void)
    const floorGeom = new THREE.PlaneGeometry(36, 36);
    floorGeom.rotateX(-Math.PI * 0.5);
    this._floorMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FLOOR_VS,
      fragmentShader: FLOOR_FS,
      uniforms: {
        uTheme: { value: 0 },
        uGlowTex: { value: glowTexture },
        uWinCenter: { value: new THREE.Vector3(0, 0, -1.35) },
        uWinSize: { value: new THREE.Vector2(0.62, 1.15) },
        uGlowStrength: { value: 0.85 },
        uMobilePerf: { value: opts.mobilePerf ? 1.0 : 0.0 },
      },
      depthWrite: true,
      depthTest: true,
    });
    this._floorMesh = new THREE.Mesh(floorGeom, this._floorMat);
    this._floorMesh.position.set(0, -1.20, 0);
    this._floorMesh.renderOrder = -10;
    this._disposables.push(floorGeom, this._floorMat);

    // 4. Layered 360 Mountain Silhouette Rings (vision_cinema & vision_mountain)
    this._mtnGroup = new THREE.Group();
    const nearMtnGeom = buildMountainRingGeometry(19.0, -1.20, 1.35, 3.6, 0.4, 96);
    const farMtnGeom = buildMountainRingGeometry(31.0, -1.20, 2.6, 6.2, 1.9, 96);
    this._nearMtnMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: MOUNTAIN_VS,
      fragmentShader: MOUNTAIN_FS,
      uniforms: {
        uBaseColor: { value: new THREE.Vector3(0.018, 0.025, 0.044) },
        uPeakColor: { value: new THREE.Vector3(0.048, 0.068, 0.115) },
        uMaxHeight: { value: 5.5 },
        uSnowMix: { value: 0.0 },
      },
      side: THREE.BackSide,
      depthWrite: true,
      depthTest: true,
    });
    this._farMtnMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: MOUNTAIN_VS,
      fragmentShader: MOUNTAIN_FS,
      uniforms: {
        uBaseColor: { value: new THREE.Vector3(0.024, 0.034, 0.060) },
        uPeakColor: { value: new THREE.Vector3(0.072, 0.095, 0.155) },
        uMaxHeight: { value: 9.2 },
        uSnowMix: { value: 0.0 },
      },
      side: THREE.BackSide,
      depthWrite: true,
      depthTest: true,
    });
    const nearMtn = new THREE.Mesh(nearMtnGeom, this._nearMtnMat);
    const farMtn = new THREE.Mesh(farMtnGeom, this._farMtnMat);
    nearMtn.renderOrder = -15;
    farMtn.renderOrder = -16;
    this._mtnGroup.add(farMtn, nearMtn);
    this._disposables.push(nearMtnGeom, farMtnGeom, this._nearMtnMat, this._farMtnMat);

    // 5. Minimalist Architectural Lounge Pillars (vision_cinema only - strong 6DoF parallax cues)
    this._loungeGroup = new THREE.Group();
    const pillarGeom = new THREE.BoxGeometry(0.16, 2.40, 0.22);
    this._pillarMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PILLAR_VS,
      fragmentShader: PILLAR_FS,
      uniforms: {
        uAccentColor: { value: new THREE.Vector3(0.32, 0.68, 0.96) },
      },
      depthWrite: true,
      depthTest: true,
    });
    const pillarCoords = [
      [-1.72, 0.0, -2.15],
      [1.72, 0.0, -2.15],
      [-2.95, 0.0, -4.10],
      [2.95, 0.0, -4.10],
      [-2.35, 0.0, 1.85],
      [2.35, 0.0, 1.85],
    ];
    for (const [px, py, pz] of pillarCoords) {
      const m = new THREE.Mesh(pillarGeom, this._pillarMat);
      m.position.set(px, py, pz);
      m.renderOrder = -8;
      this._loungeGroup.add(m);
    }
    this._disposables.push(pillarGeom, this._pillarMat);

    // 6. 1:1 Metric 6DoF Calibration Room (calib_room, reused from iOS/Android calibRoomRenderer.js)
    this._calibGroup = this._buildCalibRoomGroup();

    this.add(
      this._panoSkyMesh,
      this._alpineGroup,
      this._skyLoungeGroup,
      this._skyMesh,
      this._mtnGroup,
      this._floorMesh,
      this._loungeGroup,
      this._calibGroup
    );
    this.setEnvironment('alpine_terrace');
  }

  _ensurePanoTexture(envId) {
    const url = PANO_ASSET_URLS[envId];
    if (!url) return;
    const cached = this._panoCache.get(envId);
    if (cached) {
      if (cached.ready && this.envId === envId) {
        this._panoMat.uniforms.uPanoTex.value = cached.tex;
        this._panoMat.uniforms.uTexReady.value = 1;
      } else if (this.envId === envId) {
        this._panoMat.uniforms.uTexReady.value = 0;
      }
      return;
    }

    const entry = { tex: null, ready: false };
    this._panoCache.set(envId, entry);
    this._panoMat.uniforms.uTexReady.value = 0;

    this._panoLoader.load(
      url,
      (tex) => {
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.anisotropy = this._maxAnisotropy;
        tex.colorSpace = THREE.NoColorSpace;
        tex.needsUpdate = true;
        entry.tex = tex;
        entry.ready = true;
        this._disposables.push(tex);
        if (this.envId === envId) {
          this._panoMat.uniforms.uPanoTex.value = tex;
          this._panoMat.uniforms.uTexReady.value = 1;
        }
        if (this._onAssetLoaded) this._onAssetLoaded(envId);
      },
      undefined,
      () => {
        // Fallback gradient sky remains cleanly active on load failure
      }
    );
  }

  _buildAlpineTerraceGroup(glowTexture) {
    const group = new THREE.Group();
    const floorY = -1.35; // True 1:1 seated/relaxed standing eye height = 1.35 m above cedar deck

    // 1. Sunlit Cedar Wood Deck (6.8 m wide x 4.8 m deep)
    const cedarTex = buildWoodFloorTexture('cedar', this._maxAnisotropy);
    const deckGeom = new THREE.PlaneGeometry(6.8, 4.8);
    deckGeom.rotateX(-Math.PI * 0.5);
    const deckMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: REAL_FLOOR_VS,
      fragmentShader: REAL_FLOOR_FS,
      uniforms: {
        uWoodTex: { value: cedarTex },
        uGlowTex: { value: glowTexture },
        uTileScale: { value: new THREE.Vector2(1.35, 1.25) },
        uWinCenter: { value: new THREE.Vector3(0, 0, -1.35) },
        uWinSize: { value: new THREE.Vector2(0.62, 1.15) },
        uGlowStrength: { value: 0.85 },
        uSceneKind: { value: 0 },
      },
      depthWrite: true,
      depthTest: true,
    });
    const deckMesh = new THREE.Mesh(deckGeom, deckMat);
    deckMesh.position.set(0, floorY, 0.0);
    deckMesh.renderOrder = -12;
    group.add(deckMesh);
    this._realFloorMats.push(deckMat);
    if (cedarTex) this._disposables.push(cedarTex);
    this._disposables.push(deckGeom, deckMat);

    // 2. Merged 1:1 Real-Scale Architecture & Furniture Props (single draw call!)
    const b = new LitMeshBuilder();
    const cedarWarm = [0.64, 0.44, 0.27];
    const cedarDark = [0.46, 0.31, 0.19];
    const bronzeDark = [0.16, 0.17, 0.19];
    const stoneLight = [0.85, 0.82, 0.76];
    const terracotta = [0.70, 0.37, 0.25];
    const soilDark = [0.22, 0.16, 0.12];
    const oliveTrunk = [0.36, 0.28, 0.21];
    const oliveLeafA = [0.26, 0.44, 0.24];
    const oliveLeafB = [0.34, 0.52, 0.28];
    const ceramicCream = [0.92, 0.90, 0.85];
    const linenCream = [0.88, 0.85, 0.79];
    const bookCover = [0.18, 0.31, 0.44];

    // Deck perimeter fascia trim (gives true architectural slab thickness at terrace edge)
    b.pushBox(0, floorY - 0.08, -2.41, 6.84, 0.16, 0.06, cedarDark, 0.78, 0.0);
    b.pushBox(-3.41, floorY - 0.08, 0.0, 0.06, 0.16, 4.84, cedarDark, 0.78, 0.0);
    b.pushBox(3.41, floorY - 0.08, 0.0, 0.06, 0.16, 4.84, cedarDark, 0.78, 0.0);

    // 1:1 Building-Code Terrace Railing (0.98 m height -> top handrail at y = -0.37 m)
    const railH = 0.98;
    const railTopY = floorY + railH;
    const railZ = -2.35;
    // Front bronze posts (center span -1.15..+1.15 kept clear behind floating window!)
    for (const px of [-3.36, -2.28, -1.15, 1.15, 2.28, 3.36]) {
      b.pushBox(px, floorY + railH * 0.5, railZ, 0.055, railH, 0.055, bronzeDark, 0.35, 0.75);
      b.pushBox(px, floorY + 0.015, railZ, 0.11, 0.03, 0.11, bronzeDark, 0.38, 0.75);
    }
    // Side bronze posts
    for (const sx of [-3.36, 3.36]) {
      for (const pz of [-1.20, 0.0, 1.20, 2.34]) {
        b.pushBox(sx, floorY + railH * 0.5, pz, 0.055, railH, 0.055, bronzeDark, 0.35, 0.75);
      }
    }
    // Oiled cedar handrails (0.085 m wide x 0.045 m thick) + bottom glass clamp rails
    b.pushBox(0, railTopY, railZ, 6.82, 0.045, 0.085, cedarWarm, 0.58, 0.0);
    b.pushBox(0, floorY + 0.08, railZ, 6.72, 0.032, 0.038, bronzeDark, 0.35, 0.75);
    b.pushBox(-3.36, railTopY, 0.0, 0.085, 0.045, 4.78, cedarWarm, 0.58, 0.0);
    b.pushBox(3.36, railTopY, 0.0, 0.085, 0.045, 4.78, cedarWarm, 0.58, 0.0);

    // Overhead Open-Air Timber Pergola (ceiling height 2.77 m -> y = +1.42 m)
    const pergY = floorY + 2.77;
    for (const [px, pz] of [[-2.75, -2.26], [2.75, -2.26], [-2.75, 2.15], [2.75, 2.15]]) {
      b.pushBox(px, floorY + 2.77 * 0.5, pz, 0.14, 2.77, 0.14, cedarDark, 0.72, 0.0);
    }
    // Perimeter pergola beams & airy sunlit cross-rafters overhead
    b.pushBox(0, pergY, -2.26, 5.85, 0.14, 0.12, cedarWarm, 0.68, 0.0);
    b.pushBox(0, pergY, 2.15, 5.85, 0.14, 0.12, cedarWarm, 0.68, 0.0);
    b.pushBox(-2.75, pergY, -0.05, 0.12, 0.14, 4.55, cedarWarm, 0.68, 0.0);
    b.pushBox(2.75, pergY, -0.05, 0.12, 0.14, 4.55, cedarWarm, 0.68, 0.0);
    for (let i = 0; i < 6; i++) {
      const rz = -1.90 + i * 0.68;
      b.pushBox(0, pergY + 0.07, rz, 5.65, 0.075, 0.048, cedarWarm, 0.68, 0.0);
    }

    // LEFT 1:1 HUMAN-SCALE REFERENCE CLUSTER (x = -0.96, z = -1.48):
    // Round Travertine & Matte-Steel Bistro Coffee Table (height 0.56 m, diameter 0.54 m)
    const tblX = -0.96;
    const tblZ = -1.48;
    const tblH = 0.56;
    const tblTopY = floorY + tblH;
    b.pushCylinder(tblX, tblTopY - 0.032, tblZ, 0.27, 0.275, 0.032, 20, stoneLight, 0.42, 0.05);
    b.pushCylinder(tblX, tblTopY - 0.046, tblZ, 0.25, 0.25, 0.014, 16, bronzeDark, 0.35, 0.75);
    for (let li = 0; li < 3; li++) {
      const ang = (li / 3) * Math.PI * 2 + 0.4;
      const lx = tblX + Math.cos(ang) * 0.185;
      const lz = tblZ + Math.sin(ang) * 0.185;
      b.pushCylinder(lx, floorY, lz, 0.014, 0.012, tblH - 0.035, 8, bronzeDark, 0.32, 0.80);
    }
    // Real-scale ceramic coffee mug (height 0.10 m, diameter 0.084 m) + coaster
    b.pushCylinder(tblX + 0.11, tblTopY, tblZ + 0.09, 0.048, 0.048, 0.006, 12, cedarDark, 0.70, 0.0);
    b.pushCylinder(tblX + 0.11, tblTopY + 0.006, tblZ + 0.09, 0.040, 0.043, 0.096, 14, ceramicCream, 0.22, 0.05);
    b.pushBox(tblX + 0.155, tblTopY + 0.055, tblZ + 0.09, 0.022, 0.052, 0.014, ceramicCream, 0.24, 0.05);
    // Real-scale hardcover photography book (24 cm x 18 cm x 2.4 cm)
    b.pushBox(tblX + 0.02, tblTopY + 0.012, tblZ - 0.08, 0.24, 0.024, 0.18, bookCover, 0.65, 0.0, 0.28);
    b.pushBox(tblX + 0.02, tblTopY + 0.012, tblZ - 0.08, 0.232, 0.018, 0.172, ceramicCream, 0.80, 0.0, 0.28);
    // Bronze patio lantern frame (height 0.26 m) around glowing warm lantern core
    const lanX = tblX - 0.11;
    const lanZ = tblZ - 0.02;
    b.pushCylinder(lanX, tblTopY, lanZ, 0.072, 0.068, 0.020, 12, bronzeDark, 0.32, 0.82);
    b.pushCylinder(lanX, tblTopY + 0.21, lanZ, 0.074, 0.048, 0.036, 12, bronzeDark, 0.32, 0.82);
    for (let r = 0; r < 4; r++) {
      const a = (r / 4) * Math.PI * 2 + Math.PI * 0.25;
      b.pushBox(lanX + Math.cos(a) * 0.062, tblTopY + 0.115, lanZ + Math.sin(a) * 0.062, 0.009, 0.19, 0.009, bronzeDark, 0.32, 0.82);
    }

    // RIGHT 1:1 HUMAN-SCALE REFERENCE CLUSTER (x = +1.00, z = -1.52):
    // Architectural Terracotta Planter (0.46 m tall) + Sculpted 1.54 m Mediterranean Olive Tree
    const addPlanterTree = (px, pz, potH, potR, treeTopH, potCol) => {
      b.pushCylinder(px, floorY, pz, potR * 0.78, potR, potH, 20, potCol, 0.74, 0.0, false, true);
      // Hollow decorative pot lip band + recessed dark potting soil disk
      b.pushCylinder(px, floorY + potH - 0.045, pz, potR * 1.05, potR * 1.07, 0.050, 20, potCol, 0.70, 0.0, false, true);
      b.pushCylinder(px, floorY + potH - 0.024, pz, potR * 0.97, potR * 0.97, 0.014, 18, soilDark, 0.96, 0.0, true, false);
      const trunkBase = floorY + potH - 0.015;
      const trunkH = treeTopH - potH - 0.34;
      b.pushCylinder(px, trunkBase, pz, 0.024, 0.016, trunkH, 10, oliveTrunk, 0.86, 0.0);
      b.pushCylinder(px - 0.032, trunkBase + trunkH * 0.45, pz + 0.022, 0.013, 0.008, trunkH * 0.46, 8, oliveTrunk, 0.86, 0.0);
      b.pushCylinder(px + 0.035, trunkBase + trunkH * 0.52, pz - 0.020, 0.012, 0.008, trunkH * 0.44, 8, oliveTrunk, 0.86, 0.0);
      const canY = trunkBase + trunkH;
      const oliveLeafSun = [0.42, 0.58, 0.32];
      b.pushFoliageSphere(px, canY + 0.14, pz, 0.21, 0.19, 0.20, oliveLeafA, 0.80);
      b.pushFoliageSphere(px - 0.15, canY + 0.04, pz + 0.08, 0.15, 0.13, 0.15, oliveLeafB, 0.78);
      b.pushFoliageSphere(px + 0.16, canY + 0.06, pz - 0.05, 0.16, 0.14, 0.15, oliveLeafB, 0.78);
      b.pushFoliageSphere(px + 0.04, canY + 0.27, pz + 0.03, 0.15, 0.13, 0.14, oliveLeafSun, 0.76);
      b.pushFoliageSphere(px - 0.11, canY + 0.20, pz - 0.06, 0.13, 0.12, 0.13, oliveLeafSun, 0.76);
      b.pushFoliageSphere(px + 0.11, canY - 0.05, pz + 0.09, 0.13, 0.11, 0.13, oliveLeafA, 0.82);
      b.pushFoliageSphere(px - 0.06, canY - 0.07, pz - 0.10, 0.13, 0.11, 0.13, oliveLeafA, 0.82);
    };
    addPlanterTree(2.42, -1.96, 0.46, 0.19, 1.54, terracotta);
    addPlanterTree(-2.05, -1.92, 0.42, 0.18, 1.42, terracotta);

    // 1:1 Oiled Cedar Outdoor Lounge Armchair (right side, angled gently inward)
    const chX = 1.92;
    const chZ = -1.75;
    const chYaw = -0.52;
    b.pushBox(chX, floorY + 0.36, chZ, 0.72, 0.08, 0.70, cedarWarm, 0.68, 0.0, chYaw);
    b.pushBox(chX, floorY + 0.44, chZ, 0.64, 0.11, 0.62, linenCream, 0.90, 0.0, chYaw);
    // Backrest & cushion (offset back along local -Z rotated by chYaw)
    const bkDx = -Math.sin(chYaw) * 0.28;
    const bkDz = -Math.cos(chYaw) * 0.28;
    b.pushBox(chX + bkDx, floorY + 0.68, chZ + bkDz, 0.66, 0.42, 0.10, linenCream, 0.90, 0.0, chYaw);
    b.pushBox(chX + bkDx * 1.18, floorY + 0.64, chZ + bkDz * 1.18, 0.72, 0.48, 0.05, cedarDark, 0.70, 0.0, chYaw);
    for (const side of [-0.34, 0.34]) {
      const sx = chX + Math.cos(chYaw) * side;
      const sz = chZ - Math.sin(chYaw) * side;
      b.pushBox(sx, floorY + 0.56, sz, 0.06, 0.05, 0.68, cedarWarm, 0.65, 0.0, chYaw);
      b.pushBox(sx, floorY + 0.28, sz, 0.055, 0.56, 0.055, cedarDark, 0.70, 0.0, chYaw);
    }

    const solidGeom = b.buildGeometry();
    const solidMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: REAL_SOLID_VS,
      fragmentShader: REAL_SOLID_FS,
      uniforms: {
        uSunDir: { value: new THREE.Vector3(0.42, 0.72, -0.55).normalize() },
        uSunColor: { value: new THREE.Vector3(1.12, 1.05, 0.94) },
        uSkyColor: { value: new THREE.Vector3(0.62, 0.78, 0.98) },
        uGroundColor: { value: new THREE.Vector3(0.46, 0.38, 0.28) },
        uWarmLampPos: { value: new THREE.Vector3(lanX, tblTopY + 0.12, lanZ) },
        uWarmLampColor: { value: new THREE.Vector3(0.55, 0.34, 0.14) },
      },
      depthWrite: true,
      depthTest: true,
    });
    const solidMesh = new THREE.Mesh(solidGeom, solidMat);
    solidMesh.renderOrder = -9;
    group.add(solidMesh);
    this._disposables.push(solidGeom, solidMat);

    // 3. Tempered Glass Balustrade Panels (1 draw call)
    const gPos = [];
    const gNorm = [];
    const gBot = floorY + 0.10;
    const gTop = railTopY - 0.03;
    pushGlassQuad(gPos, gNorm, [-3.32, gBot, railZ], [3.32, gBot, railZ], [3.32, gTop, railZ], [-3.32, gTop, railZ], [0, 0, 1]);
    pushGlassQuad(gPos, gNorm, [-3.36, gBot, 2.30], [-3.36, gBot, railZ], [-3.36, gTop, railZ], [-3.36, gTop, 2.30], [1, 0, 0]);
    pushGlassQuad(gPos, gNorm, [3.36, gBot, railZ], [3.36, gBot, 2.30], [3.36, gTop, 2.30], [3.36, gTop, railZ], [-1, 0, 0]);
    const glassGeom = new THREE.BufferGeometry();
    glassGeom.setAttribute('position', new THREE.Float32BufferAttribute(gPos, 3));
    glassGeom.setAttribute('normal', new THREE.Float32BufferAttribute(gNorm, 3));
    const glassMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: REAL_GLASS_VS,
      fragmentShader: REAL_GLASS_FS,
      uniforms: {
        uGlassTint: { value: new THREE.Vector3(0.68, 0.84, 0.90) },
        uBaseAlpha: { value: 0.14 },
      },
      side: THREE.DoubleSide,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    const glassMesh = new THREE.Mesh(glassGeom, glassMat);
    glassMesh.renderOrder = -6;
    group.add(glassMesh);
    this._disposables.push(glassGeom, glassMat);

    // 4. Glowing Warm Glass Patio Lantern Core (1 draw call)
    const em = new LitMeshBuilder();
    em.pushCylinder(lanX, tblTopY + 0.022, lanZ, 0.046, 0.046, 0.185, 12, [1.0, 0.86, 0.56], 0.2, 0.0);
    const emGeom = em.buildGeometry();
    const emMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: REAL_EMISSIVE_VS,
      fragmentShader: REAL_EMISSIVE_FS,
      depthWrite: true,
      depthTest: true,
    });
    const emMesh = new THREE.Mesh(emGeom, emMat);
    emMesh.renderOrder = -8;
    group.add(emMesh);
    this._disposables.push(emGeom, emMat);

    return group;
  }

  _buildSkyLoungeGroup(glowTexture) {
    const group = new THREE.Group();
    const floorY = -1.35;
    const ceilY = 1.45; // 2.80 m architectural ceiling height
    const roomHalfW = 3.10;
    const frontZ = -2.45;
    const backZ = 2.55;

    // 1. Wide-Plank European Oak Floor
    const oakTex = buildWoodFloorTexture('oak', this._maxAnisotropy);
    const floorGeom = new THREE.PlaneGeometry(roomHalfW * 2, backZ - frontZ);
    floorGeom.rotateX(-Math.PI * 0.5);
    const floorMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: REAL_FLOOR_VS,
      fragmentShader: REAL_FLOOR_FS,
      uniforms: {
        uWoodTex: { value: oakTex },
        uGlowTex: { value: glowTexture },
        uTileScale: { value: new THREE.Vector2(1.45, 1.45) },
        uWinCenter: { value: new THREE.Vector3(0, 0, -1.35) },
        uWinSize: { value: new THREE.Vector2(0.62, 1.15) },
        uGlowStrength: { value: 0.90 },
        uSceneKind: { value: 1 },
      },
      depthWrite: true,
      depthTest: true,
    });
    const floorMesh = new THREE.Mesh(floorGeom, floorMat);
    floorMesh.position.set(0, floorY, (frontZ + backZ) * 0.5);
    floorMesh.renderOrder = -12;
    group.add(floorMesh);
    this._realFloorMats.push(floorMat);
    if (oakTex) this._disposables.push(oakTex);
    this._disposables.push(floorGeom, floorMat);

    // 2. Merged 1:1 Panoramic Living Room Architecture & Designer Furniture (single draw call!)
    const b = new LitMeshBuilder();
    const plasterWarm = [0.90, 0.89, 0.86];
    const plasterCeil = [0.97, 0.96, 0.94];
    const walnut = [0.38, 0.26, 0.17];
    const oakLight = [0.74, 0.60, 0.44];
    const travertine = [0.84, 0.80, 0.73];
    const mullionDark = [0.15, 0.16, 0.18];
    const brass = [0.80, 0.65, 0.36];
    const ceramicWhite = [0.91, 0.90, 0.88];
    const sofaGray = [0.54, 0.53, 0.52];
    const ficusLeafA = [0.16, 0.36, 0.19];
    const ficusLeafB = [0.22, 0.44, 0.23];
    const trunkCol = [0.32, 0.24, 0.18];

    // Low architectural stone/plaster sill across front panoramic window (y = -1.35..-0.90 m,
    // cleanly conceals lower baked deck of lake panorama so ONLY sparkling mountain lake & sky show!)
    b.pushBox(0, floorY + 0.225, frontZ, roomHalfW * 2 + 0.16, 0.45, 0.22, plasterWarm, 0.82, 0.0);
    b.pushBox(0, floorY + 0.46, frontZ, roomHalfW * 2 + 0.12, 0.04, 0.26, travertine, 0.45, 0.05);
    // Upper panoramic window header beam + ceiling slab
    b.pushBox(0, ceilY - 0.09, frontZ, roomHalfW * 2 + 0.20, 0.18, 0.24, plasterWarm, 0.85, 0.0);
    b.pushBox(0, ceilY + 0.04, (frontZ + backZ) * 0.5, roomHalfW * 2 + 0.24, 0.08, backZ - frontZ + 0.24, plasterCeil, 0.90, 0.0);
    // Warm timber ceiling soffit accent beams
    for (const bx of [-2.4, -1.2, 0.0, 1.2, 2.4]) {
      b.pushBox(bx, ceilY - 0.025, -0.30, 0.075, 0.05, 4.10, oakLight, 0.65, 0.0);
    }
    // Panoramic window mullions framing the sparkling lake view cleanly at x = ±1.42 m & ±3.02 m
    const winMidY = (floorY + 0.48 + ceilY - 0.18) * 0.5;
    const winSpanH = (ceilY - 0.18) - (floorY + 0.48);
    for (const mx of [-3.02, -1.42, 1.42, 3.02]) {
      b.pushBox(mx, winMidY, frontZ, 0.075, winSpanH, 0.11, mullionDark, 0.34, 0.72);
    }
    // Left, right & back warm architectural gallery walls
    const wallH = ceilY - floorY;
    const wallMidY = (floorY + ceilY) * 0.5;
    b.pushBox(-roomHalfW - 0.06, wallMidY, (frontZ + backZ) * 0.5, 0.12, wallH, backZ - frontZ + 0.20, plasterWarm, 0.88, 0.0);
    b.pushBox(roomHalfW + 0.06, wallMidY, (frontZ + backZ) * 0.5, 0.12, wallH, backZ - frontZ + 0.20, plasterWarm, 0.88, 0.0);
    b.pushBox(0, wallMidY, backZ + 0.06, roomHalfW * 2 + 0.24, wallH, 0.12, plasterWarm, 0.88, 0.0);
    // Oak baseboards
    b.pushBox(-roomHalfW + 0.015, floorY + 0.06, (frontZ + backZ) * 0.5, 0.03, 0.12, backZ - frontZ, oakLight, 0.62, 0.0);
    b.pushBox(roomHalfW - 0.015, floorY + 0.06, (frontZ + backZ) * 0.5, 0.03, 0.12, backZ - frontZ, oakLight, 0.62, 0.0);
    // Left acoustic oak slat accent panel
    for (let s = 0; s < 10; s++) {
      b.pushBox(-roomHalfW + 0.025, wallMidY, -1.75 + s * 0.14, 0.035, wallH - 0.20, 0.055, oakLight, 0.65, 0.0);
    }
    // Right framed minimalist gallery print
    b.pushBox(roomHalfW - 0.02, 0.05, -0.75, 0.03, 0.92, 0.72, walnut, 0.58, 0.0);
    b.pushBox(roomHalfW - 0.032, 0.05, -0.75, 0.012, 0.82, 0.62, [0.92, 0.91, 0.88], 0.85, 0.0);
    b.pushBox(roomHalfW - 0.038, -0.02, -0.75, 0.008, 0.42, 0.44, [0.32, 0.46, 0.58], 0.85, 0.0);

    // 1:1 Low Travertine & Walnut Media Console directly beneath floating window (z = -1.95 m, height 0.42 m)
    const conZ = -1.95;
    b.pushBox(0, floorY + 0.24, conZ, 1.78, 0.28, 0.40, walnut, 0.58, 0.0);
    b.pushBox(0, floorY + 0.40, conZ, 1.82, 0.045, 0.43, travertine, 0.36, 0.06);
    for (const lx of [-0.78, 0.78]) {
      for (const lz of [-0.14, 0.14]) {
        b.pushBox(lx, floorY + 0.05, conZ + lz, 0.04, 0.10, 0.04, mullionDark, 0.32, 0.78);
      }
    }
    // Sleek soundbar + small architectural decor books & ceramic vase on console top
    const conTopY = floorY + 0.422;
    b.pushBox(0, conTopY + 0.035, conZ + 0.04, 0.76, 0.068, 0.095, mullionDark, 0.45, 0.35);
    b.pushBox(-0.62, conTopY + 0.016, conZ, 0.26, 0.032, 0.19, [0.24, 0.32, 0.42], 0.70, 0.0, 0.10);
    b.pushBox(-0.61, conTopY + 0.042, conZ, 0.22, 0.022, 0.16, [0.76, 0.66, 0.54], 0.72, 0.0, -0.14);
    b.pushCylinder(0.64, conTopY, conZ - 0.02, 0.055, 0.034, 0.21, 14, ceramicWhite, 0.28, 0.05);

    // LEFT 1:1 DESIGNER BRASS FLOOR LAMP (x = -1.04, z = -1.55, total height 1.62 m -> exact eye-level scale lock!)
    const lampX = -1.04;
    const lampZ = -1.55;
    b.pushCylinder(lampX, floorY, lampZ, 0.155, 0.15, 0.038, 18, travertine, 0.36, 0.06);
    b.pushCylinder(lampX, floorY + 0.038, lampZ, 0.013, 0.011, 1.34, 10, brass, 0.26, 0.88);
    b.pushCylinder(lampX, floorY + 1.34, lampZ, 0.024, 0.024, 0.03, 10, brass, 0.26, 0.88);

    // RIGHT 1:1 POTTED INDOOR FICUS TREE (x = +1.04, z = -1.60, total height 1.54 m)
    const fpX = 1.04;
    const fpZ = -1.60;
    b.pushCylinder(fpX, floorY, fpZ, 0.15, 0.185, 0.42, 20, ceramicWhite, 0.28, 0.05, false, true);
    b.pushCylinder(fpX, floorY + 0.39, fpZ, 0.190, 0.193, 0.036, 20, ceramicWhite, 0.26, 0.05, false, true);
    b.pushCylinder(fpX, floorY + 0.398, fpZ, 0.176, 0.176, 0.014, 18, [0.20, 0.15, 0.11], 0.96, 0.0, true, false);
    b.pushCylinder(fpX, floorY + 0.40, fpZ, 0.022, 0.015, 0.74, 10, trunkCol, 0.84, 0.0);
    b.pushCylinder(fpX - 0.04, floorY + 0.74, fpZ + 0.02, 0.012, 0.008, 0.34, 8, trunkCol, 0.84, 0.0);
    const fCanY = floorY + 1.14;
    const ficusSun = [0.28, 0.52, 0.27];
    b.pushFoliageSphere(fpX, fCanY + 0.15, fpZ, 0.22, 0.20, 0.21, ficusLeafA, 0.72);
    b.pushFoliageSphere(fpX - 0.15, fCanY + 0.04, fpZ + 0.08, 0.16, 0.14, 0.15, ficusLeafB, 0.70);
    b.pushFoliageSphere(fpX + 0.16, fCanY + 0.07, fpZ - 0.06, 0.17, 0.15, 0.16, ficusLeafB, 0.70);
    b.pushFoliageSphere(fpX + 0.04, fCanY + 0.28, fpZ + 0.03, 0.15, 0.14, 0.15, ficusSun, 0.68);
    b.pushFoliageSphere(fpX - 0.10, fCanY + 0.21, fpZ - 0.05, 0.14, 0.13, 0.14, ficusSun, 0.68);
    b.pushFoliageSphere(fpX + 0.09, fCanY - 0.04, fpZ + 0.09, 0.13, 0.12, 0.13, ficusLeafA, 0.74);

    // Side Modern Fabric Armchair on Left (x = -2.15, z = -0.55) for peripheral 6DoF room presence
    b.pushBox(-2.15, floorY + 0.32, -0.55, 0.78, 0.26, 0.82, sofaGray, 0.90, 0.0, 0.32);
    b.pushBox(-2.42, floorY + 0.58, -0.64, 0.22, 0.46, 0.80, sofaGray, 0.90, 0.0, 0.32);
    b.pushBox(-2.15, floorY + 0.10, -0.55, 0.70, 0.20, 0.74, walnut, 0.65, 0.0, 0.32);

    const solidGeom = b.buildGeometry();
    const solidMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: REAL_SOLID_VS,
      fragmentShader: REAL_SOLID_FS,
      uniforms: {
        uSunDir: { value: new THREE.Vector3(0.25, 0.45, -0.85).normalize() },
        uSunColor: { value: new THREE.Vector3(0.96, 0.97, 0.99) },
        uSkyColor: { value: new THREE.Vector3(0.84, 0.88, 0.94) },
        uGroundColor: { value: new THREE.Vector3(0.74, 0.70, 0.64) },
        uWarmLampPos: { value: new THREE.Vector3(lampX, floorY + 1.48, lampZ) },
        uWarmLampColor: { value: new THREE.Vector3(0.85, 0.64, 0.38) },
      },
      depthWrite: true,
      depthTest: true,
    });
    const solidMesh = new THREE.Mesh(solidGeom, solidMat);
    solidMesh.renderOrder = -9;
    group.add(solidMesh);
    this._disposables.push(solidGeom, solidMat);

    // 3. Subtle Panoramic Window Glass Glint (1 draw call)
    const gPos = [];
    const gNorm = [];
    pushGlassQuad(
      gPos, gNorm,
      [-2.98, floorY + 0.48, frontZ],
      [2.98, floorY + 0.48, frontZ],
      [2.98, ceilY - 0.18, frontZ],
      [-2.98, ceilY - 0.18, frontZ],
      [0, 0, 1]
    );
    const glassGeom = new THREE.BufferGeometry();
    glassGeom.setAttribute('position', new THREE.Float32BufferAttribute(gPos, 3));
    glassGeom.setAttribute('normal', new THREE.Float32BufferAttribute(gNorm, 3));
    const glassMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: REAL_GLASS_VS,
      fragmentShader: REAL_GLASS_FS,
      uniforms: {
        uGlassTint: { value: new THREE.Vector3(0.76, 0.86, 0.92) },
        uBaseAlpha: { value: 0.05 },
      },
      side: THREE.DoubleSide,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    const glassMesh = new THREE.Mesh(glassGeom, glassMat);
    glassMesh.renderOrder = -6;
    group.add(glassMesh);
    this._disposables.push(glassGeom, glassMat);

    // 4. Warm Glowing Designer Linen Drum Lamp Shade + Architectural Ceiling Cove Lights (1 draw call)
    const em = new LitMeshBuilder();
    em.pushCylinder(lampX, floorY + 1.32, lampZ, 0.175, 0.155, 0.30, 18, [1.0, 0.91, 0.72], 0.5, 0.0, false, false);
    em.pushBox(-roomHalfW + 0.06, ceilY - 0.03, -0.30, 0.04, 0.025, 4.0, [1.0, 0.92, 0.78], 0.4, 0.0);
    em.pushBox(roomHalfW - 0.06, ceilY - 0.03, -0.30, 0.04, 0.025, 4.0, [1.0, 0.92, 0.78], 0.4, 0.0);
    const emGeom = em.buildGeometry();
    const emMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: REAL_EMISSIVE_VS,
      fragmentShader: REAL_EMISSIVE_FS,
      side: THREE.DoubleSide,
      depthWrite: true,
      depthTest: true,
    });
    const emMesh = new THREE.Mesh(emGeom, emMat);
    emMesh.renderOrder = -8;
    group.add(emMesh);
    this._disposables.push(emGeom, emMat);

    return group;
  }

  _buildCalibRoomGroup() {
    const group = new THREE.Group();
    const pos = [];
    const norm = [];
    const floorY = -0.55;
    const ceilY = 2.05;
    const wX = 3.5;
    const zNear = 3.2;
    const zFar = -6.2;

    // Floor (+Y)
    pushCalibQuad(pos, norm, [-wX, floorY, zNear], [wX, floorY, zNear], [wX, floorY, zFar], [-wX, floorY, zFar], [0, 1, 0]);
    // Ceiling (-Y)
    pushCalibQuad(pos, norm, [-wX, ceilY, zFar], [wX, ceilY, zFar], [wX, ceilY, zNear], [-wX, ceilY, zNear], [0, -1, 0]);
    // Front wall (+Z)
    pushCalibQuad(pos, norm, [-wX, floorY, zFar], [wX, floorY, zFar], [wX, ceilY, zFar], [-wX, ceilY, zFar], [0, 0, 1]);
    // Back wall (-Z)
    pushCalibQuad(pos, norm, [wX, floorY, zNear], [-wX, floorY, zNear], [-wX, ceilY, zNear], [wX, ceilY, zNear], [0, 0, -1]);
    // Left wall (+X)
    pushCalibQuad(pos, norm, [-wX, floorY, zNear], [-wX, floorY, zFar], [-wX, ceilY, zFar], [-wX, ceilY, zNear], [1, 0, 0]);
    // Right wall (-X)
    pushCalibQuad(pos, norm, [wX, floorY, zFar], [wX, floorY, zNear], [wX, ceilY, zNear], [wX, ceilY, zFar], [-1, 0, 0]);

    const roomGeom = new THREE.BufferGeometry();
    roomGeom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    roomGeom.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
    const roomMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: CALIB_GRID_VS,
      fragmentShader: CALIB_GRID_FS,
      side: THREE.FrontSide,
      depthWrite: true,
      depthTest: true,
    });
    const roomMesh = new THREE.Mesh(roomGeom, roomMat);
    roomMesh.renderOrder = -12;
    group.add(roomMesh);

    // Distance landmark pillars (10 cm alternating metric bands + badges, ported from calibRoomRenderer.js)
    // Placed inside SBS 90 deg FOV while cleanly framing the floating spatial window at z = -1.20 m
    const sPos = [];
    const sNorm = [];
    const sCol = [];
    const addBandedPillar = (x, zFront, w, h, mainCol, stripeCol) => {
      const cz = zFront - w * 0.5;
      pushColoredBox(sPos, sNorm, sCol, x, floorY + 0.015, cz, w + 0.036, 0.03, w + 0.036, [0.16, 0.20, 0.26]);
      const segH = 0.10;
      const nSeg = Math.max(1, Math.round(h / segH));
      for (let i = 0; i < nSeg; i++) {
        const y0 = floorY + 0.03 + i * segH;
        const sh = Math.min(segH, floorY + 0.03 + h - y0);
        if (sh <= 0.005) break;
        pushColoredBox(sPos, sNorm, sCol, x, y0 + sh * 0.5, cz, w, sh, w, i % 2 === 0 ? mainCol : stripeCol);
      }
      pushColoredBox(sPos, sNorm, sCol, x, floorY + 0.03 + h + 0.012, cz, w + 0.022, 0.024, w + 0.022, mainCol);
    };

    // #1 0.50 m amber (azimuth ~35 deg left, clearly visible in both Mono & SBS!)
    addBandedPillar(-0.36, -0.50, 0.065, 0.62, [0.96, 0.62, 0.06], [0.58, 0.36, 0.05]);
    // #2 1.00 m cyan (right of floating window)
    addBandedPillar(0.62, -1.00, 0.12, 0.92, [0.22, 0.75, 0.97], [0.10, 0.34, 0.52]);
    // #3 2.00 m emerald (mid-left, unobstructed lane between Pillar #1 and window!)
    addBandedPillar(-0.84, -2.00, 0.20, 1.32, [0.08, 0.76, 0.52], [0.05, 0.38, 0.26]);
    // #4 4.00 m violet (far-right, unobstructed lane between window and Pillar #2!)
    addBandedPillar(1.48, -4.00, 0.30, 1.85, [0.68, 0.36, 0.96], [0.34, 0.17, 0.52]);

    // 1.000 m horizontal metric ruler backing plate at z = -1.00 m on floor edge
    pushColoredBox(sPos, sNorm, sCol, 0.0, floorY + 0.055, -1.012, 1.00, 0.11, 0.014, [0.12, 0.16, 0.22]);
    pushColoredBox(sPos, sNorm, sCol, -0.504, floorY + 0.07, -1.00, 0.008, 0.14, 0.022, [0.95, 0.25, 0.25]);
    pushColoredBox(sPos, sNorm, sCol, +0.504, floorY + 0.07, -1.00, 0.008, 0.14, 0.022, [0.95, 0.25, 0.25]);

    // RGB coordinate axes gizmo at (-0.72, floorY + 0.03, -1.10) (cleanly clear of ruler & pillars)
    const axX = -0.72;
    const axY = floorY + 0.03;
    const axZ = -1.10;
    pushColoredBox(sPos, sNorm, sCol, axX, axY, axZ, 0.028, 0.028, 0.028, [0.95, 0.97, 1.0]);
    pushColoredBox(sPos, sNorm, sCol, axX + 0.12, axY, axZ, 0.24, 0.016, 0.016, [0.96, 0.22, 0.22]); // +X Red
    pushColoredBox(sPos, sNorm, sCol, axX, axY + 0.12, axZ, 0.016, 0.24, 0.016, [0.16, 0.88, 0.38]); // +Y Green
    pushColoredBox(sPos, sNorm, sCol, axX, axY, axZ + 0.12, 0.016, 0.016, 0.24, [0.22, 0.52, 0.98]); // +Z Blue

    const solidGeom = new THREE.BufferGeometry();
    solidGeom.setAttribute('position', new THREE.Float32BufferAttribute(sPos, 3));
    solidGeom.setAttribute('normal', new THREE.Float32BufferAttribute(sNorm, 3));
    solidGeom.setAttribute('color', new THREE.Float32BufferAttribute(sCol, 3));
    const solidMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: CALIB_SOLID_VS,
      fragmentShader: CALIB_SOLID_FS,
      depthWrite: true,
      depthTest: true,
    });
    const solidMesh = new THREE.Mesh(solidGeom, solidMat);
    solidMesh.renderOrder = -9;
    group.add(solidMesh);

    // Crisp mipmapped distance badges & 1.00 m metric ruler (reused from calibRoomRenderer.js)
    const lPos = [];
    const lUv = [];
    pushCalibLabelQuad(lPos, lUv, -0.36, floorY + 0.48, -0.496, 0.098, 0.098, 0.002, 0.004, 0.248, 0.496);
    pushCalibLabelQuad(lPos, lUv, 0.62, floorY + 0.62, -0.995, 0.18, 0.18, 0.252, 0.004, 0.498, 0.496);
    pushCalibLabelQuad(lPos, lUv, -0.84, floorY + 0.86, -1.992, 0.30, 0.30, 0.502, 0.004, 0.748, 0.496);
    pushCalibLabelQuad(lPos, lUv, 1.48, floorY + 1.24, -3.990, 0.52, 0.52, 0.752, 0.004, 0.998, 0.496);
    pushCalibLabelQuad(lPos, lUv, 0.0, floorY + 0.055, -0.998, 1.00, 0.11, 0.001, 0.504, 0.999, 0.996);

    const atlasCanvas = buildCalibLabelAtlasCanvas();
    if (atlasCanvas) {
      const atlasTex = new THREE.CanvasTexture(atlasCanvas);
      atlasTex.flipY = false;
      atlasTex.generateMipmaps = true;
      atlasTex.minFilter = THREE.LinearMipmapLinearFilter;
      atlasTex.magFilter = THREE.LinearFilter;
      atlasTex.anisotropy = this._maxAnisotropy;
      atlasTex.colorSpace = THREE.NoColorSpace;
      atlasTex.needsUpdate = true;

      const labelGeom = new THREE.BufferGeometry();
      labelGeom.setAttribute('position', new THREE.Float32BufferAttribute(lPos, 3));
      labelGeom.setAttribute('uv', new THREE.Float32BufferAttribute(lUv, 2));
      const labelMat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: CALIB_LABEL_VS,
        fragmentShader: CALIB_LABEL_FS,
        uniforms: { uAtlas: { value: atlasTex } },
        transparent: true,
        depthWrite: true,
        depthTest: true,
      });
      const labelMesh = new THREE.Mesh(labelGeom, labelMat);
      labelMesh.renderOrder = -8;
      group.add(labelMesh);
      this._disposables.push(atlasTex, labelGeom, labelMat);
    }

    this._disposables.push(roomGeom, roomMat, solidGeom, solidMat);
    return group;
  }

  setEnvironment(rawEnvId) {
    const id = normalizeSpatialEnvId(rawEnvId);
    this.envId = id;

    const isAlpine = id === 'alpine_terrace';
    const isSkyLounge = id === 'sky_lounge';
    const isCinema = id === 'vision_cinema';
    const isMountain = id === 'vision_mountain';
    const isCalib = id === 'calib_room';
    const isVoid = id === 'vision_void';

    this._panoSkyMesh.visible = isAlpine || isSkyLounge;
    this._alpineGroup.visible = isAlpine;
    this._skyLoungeGroup.visible = isSkyLounge;
    this._skyMesh.visible = isCinema || isMountain;
    this._mtnGroup.visible = isCinema || isMountain;
    this._floorMesh.visible = isCinema || isMountain || isVoid;
    this._loungeGroup.visible = isCinema;
    this._calibGroup.visible = isCalib;

    if (isAlpine) {
      // Align sunlit Alps peaks (u = 0.56) straight ahead (-Z) behind floating window
      this._panoSkyMesh.rotation.y = (0.56 - 0.75) * Math.PI * 2;
      this._panoMat.uniforms.uExposure.value = 0.98;
      this._panoMat.uniforms.uFallbackTheme.value = 0;
      this._ensurePanoTexture('alpine_terrace');
    } else if (isSkyLounge) {
      // Align mountain lake & golden clouds (u = 0.72) straight outside panoramic glass window
      this._panoSkyMesh.rotation.y = (0.72 - 0.75) * Math.PI * 2;
      this._panoMat.uniforms.uExposure.value = 0.96;
      this._panoMat.uniforms.uFallbackTheme.value = 1;
      this._ensurePanoTexture('sky_lounge');
    } else if (isCinema) {
      this._skyMat.uniforms.uTheme.value = 0;
      this._floorMat.uniforms.uTheme.value = 0;
      this._nearMtnMat.uniforms.uBaseColor.value.set(0.016, 0.022, 0.038);
      this._nearMtnMat.uniforms.uPeakColor.value.set(0.045, 0.064, 0.108);
      this._nearMtnMat.uniforms.uSnowMix.value = 0.0;
      this._farMtnMat.uniforms.uBaseColor.value.set(0.022, 0.030, 0.052);
      this._farMtnMat.uniforms.uPeakColor.value.set(0.068, 0.092, 0.145);
      this._farMtnMat.uniforms.uSnowMix.value = 0.0;
    } else if (isMountain) {
      this._skyMat.uniforms.uTheme.value = 1;
      this._floorMat.uniforms.uTheme.value = 1;
      this._nearMtnMat.uniforms.uBaseColor.value.set(0.024, 0.030, 0.056);
      this._nearMtnMat.uniforms.uPeakColor.value.set(0.085, 0.095, 0.165);
      this._nearMtnMat.uniforms.uSnowMix.value = 0.58;
      this._farMtnMat.uniforms.uBaseColor.value.set(0.042, 0.046, 0.088);
      this._farMtnMat.uniforms.uPeakColor.value.set(0.145, 0.125, 0.185);
      this._farMtnMat.uniforms.uSnowMix.value = 0.72;
    } else if (isVoid) {
      this._floorMat.uniforms.uTheme.value = 2;
    }
    return id;
  }

  updateGlowState(glowTexture, winCenterX, winCenterY, winCenterZ, winW, winH, glowStrength) {
    const u = this._floorMat.uniforms;
    u.uGlowTex.value = glowTexture;
    u.uWinCenter.value.set(winCenterX, winCenterY, winCenterZ);
    u.uWinSize.value.set(winW, winH);
    u.uGlowStrength.value = glowStrength;

    for (const fm of this._realFloorMats) {
      const fu = fm.uniforms;
      fu.uGlowTex.value = glowTexture;
      fu.uWinCenter.value.set(winCenterX, winCenterY, winCenterZ);
      fu.uWinSize.value.set(winW, winH);
      fu.uGlowStrength.value = glowStrength;
    }
  }

  dispose() {
    for (const d of this._disposables) {
      if (d && typeof d.dispose === 'function') d.dispose();
    }
    this._disposables.length = 0;
  }
}
