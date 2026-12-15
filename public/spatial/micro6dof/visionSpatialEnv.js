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
  'cozy_pink_bedroom',
  'seaside_villa_suite',
  'alpine_terrace',
  'sky_lounge',
  'vision_cinema',
  'vision_mountain',
  'calib_room',
  'vision_void',
]);

export const REAL_6DOF_ROOM_IDS = Object.freeze([
  'cozy_pink_bedroom',
  'seaside_villa_suite',
  'alpine_terrace',
  'sky_lounge',
]);

export const SPATIAL_ENV_CATALOG = Object.freeze([
  { id: 'cozy_pink_bedroom', label: '温馨粉调卧室', enLabel: 'Cozy Pink Bedroom' },
  { id: 'seaside_villa_suite', label: '海景别墅套房', enLabel: 'Seaside Villa Suite' },
  { id: 'alpine_terrace', label: '雪山露台', enLabel: 'Alpine Terrace' },
  { id: 'sky_lounge', label: '湖景客厅', enLabel: 'Lakeview Lounge' },
  { id: 'vision_cinema', label: 'Vision 影院', enLabel: 'Vision Cinema' },
  { id: 'vision_mountain', label: '暮光雪山', enLabel: 'Twilight Peaks' },
  { id: 'calib_room', label: '6DoF 校准室', enLabel: '6DoF Metric Room' },
  { id: 'vision_void', label: '纯暗沉浸', enLabel: 'Dark Void' },
]);

const ASSETS_BASE_URL = new URL('./assets/', import.meta.url).href;
export const ROOM_ASSET_CACHE_NAME = 'spatial-room-assets-v1';
export const MAX_ROOM_CACHE_ENTRIES = 160;
export const OFFLINE_BUNDLED_ROOM_IDS = Object.freeze(['cl_alpine_deck']);
const OFFLINE_BUNDLED_ROOM_SET = new Set(OFFLINE_BUNDLED_ROOM_IDS);

function isHtmlOrJsonErrorPayload(ab, contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml+xml') || ct.includes('application/json')) {
    return true;
  }
  if (!(ab instanceof ArrayBuffer) || ab.byteLength <= 0) return true;
  const u8 = new Uint8Array(ab, 0, Math.min(64, ab.byteLength));
  let i = 0;
  if (u8.length >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) i = 3;
  while (i < u8.length && u8[i] <= 0x20) i++;
  if (i < u8.length && (u8[i] === 0x3c || u8[i] === 0x7b)) {
    return true;
  }
  return false;
}

export function isOfflineBundledRoomId(envId) {
  return OFFLINE_BUNDLED_ROOM_SET.has(String(envId || '').trim().toLowerCase());
}

export function buildRoomAssetCacheKeyUrl(rawRelOrUrl, version = '') {
  const raw = String(rawRelOrUrl || '').trim();
  if (!raw || /^(?:data:|blob:)/i.test(raw)) return '';
  let rel = '';
  let extractedVer = String(version || '').trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      if (!extractedVer && u.searchParams.has('v')) {
        extractedVer = String(u.searchParams.get('v') || '').trim();
      }
      const marker = '/spatial/micro6dof/assets/';
      const idx = u.pathname.indexOf(marker);
      if (idx >= 0) {
        rel = u.pathname.slice(idx + marker.length);
      } else {
        rel = u.pathname.replace(/^\/+/, '');
      }
    } catch (_) {
      rel = raw.split(/[?#]/)[0];
    }
  } else {
    const qIdx = raw.search(/[?#]/);
    if (qIdx >= 0 && !extractedVer) {
      try {
        const u = new URL(raw, 'https://spatial-local-cache.invalid/');
        if (u.searchParams.has('v')) extractedVer = String(u.searchParams.get('v') || '').trim();
      } catch (_) {}
    }
    rel = (qIdx >= 0 ? raw.slice(0, qIdx) : raw)
      .replace(/\\/g, '/')
      .replace(/^\.?\//, '')
      .replace(/^\/+/, '');
    if (rel.startsWith('spatial/micro6dof/assets/')) {
      rel = rel.slice('spatial/micro6dof/assets/'.length);
    } else if (rel.startsWith('assets/')) {
      rel = rel.slice('assets/'.length);
    }
  }
  rel = rel.replace(/^\/+/, '');
  if (!rel) return '';
  const verQuery = extractedVer ? `?v=${encodeURIComponent(extractedVer)}` : '';
  return `https://spatial-local-cache.invalid/spatial/micro6dof/assets/${rel}${verQuery}`;
}

const BUILTIN_ENV_CATALOG_MAP = new Map(SPATIAL_ENV_CATALOG.map((item) => [item.id, item]));
const BUILTIN_PROCEDURAL_ENV_IDS = Object.freeze([
  'vision_cinema',
  'vision_mountain',
  'calib_room',
  'vision_void',
]);

// Dynamic online rooms registry populated from remote/LAN/bundled `rooms_manifest.json`
const _dynamicRooms = new Map(); // id -> { id, label, shortLabel, enLabel, swatches, version, isRealRoom: true, isDynamic: true, entry }
const _builtInRoomOverrides = new Map(); // builtInId -> { label, shortLabel, enLabel, swatches, version, entry }
let _latestManifestMeta = {
  rev: '',
  assetBaseUrl: ASSETS_BASE_URL,
  token: '',
  source: 'default',
};

function isValidDynamicRoomId(key) {
  return typeof key === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(key);
}

function resolveBuiltInSpatialEnvId(s) {
  if (s === 'cozy_pink_bedroom' || s === 'pink_bedroom' || s === 'cozy_bedroom' || s === 'bedroom' || s === 'pink') return 'cozy_pink_bedroom';
  if (s === 'seaside_villa_suite' || s === 'seaside_villa' || s === 'seaside' || s === 'villa' || s === 'ocean_villa' || s === 'sea_villa') return 'seaside_villa_suite';
  if (s === 'terrace' || s === 'alpine' || s === 'alpine_terrace' || s === 'alps' || s === 'real') return 'alpine_terrace';
  if (s === 'sky_lounge' || s === 'lake_lounge' || s === 'living' || s === 'living_room' || s === 'interior') return 'sky_lounge';
  if (s === 'cinema' || s === 'lounge' || s === 'vision_lounge' || s === 'vision_cinema') return 'vision_cinema';
  if (s === 'mountain' || s === 'hood' || s === 'mthood' || s === 'vision_mountain') return 'vision_mountain';
  if (s === 'calib' || s === 'calib-6dof' || s === 'calib_6dof' || s === 'calib_room' || s === 'room') return 'calib_room';
  if (s === 'void' || s === 'dark' || s === 'vision_void' || s === 'none') return 'vision_void';
  return null;
}

export function normalizeSpatialEnvId(rawId) {
  const s = String(rawId || '').trim().toLowerCase();
  if (!s) return 'alpine_terrace';
  const builtIn = resolveBuiltInSpatialEnvId(s);
  if (builtIn) return builtIn;
  if (_dynamicRooms.has(s)) return s;
  return 'alpine_terrace';
}

export function isReal6DofRoomId(envId) {
  const id = normalizeSpatialEnvId(envId);
  return REAL_6DOF_ROOM_IDS.includes(id) || _dynamicRooms.has(id);
}

const ROOM_AMBIENT_TINTS = Object.freeze({
  cozy_pink_bedroom: Object.freeze([1.03, 0.985, 0.975]),
  seaside_villa_suite: Object.freeze([0.995, 1.005, 1.02]),
  alpine_terrace: Object.freeze([0.98, 1.00, 1.03]),
  sky_lounge: Object.freeze([1.02, 0.995, 0.96]),
});

export function getRoomAmbientTint(envId) {
  const id = normalizeSpatialEnvId(envId);
  const isDaylight = isReal6DofRoomId(id);
  const base = ROOM_AMBIENT_TINTS[id];
  return {
    tint: base ? [base[0], base[1], base[2]] : [1.0, 1.0, 1.0],
    isDaylight,
  };
}

export function getSpatialEnvCatalog() {
  const list = [];
  for (const id of REAL_6DOF_ROOM_IDS) {
    const base = BUILTIN_ENV_CATALOG_MAP.get(id);
    const ov = _builtInRoomOverrides.get(id);
    list.push({
      id,
      label: ov?.label || base.label,
      shortLabel: ov?.shortLabel || ov?.label || base.label,
      enLabel: ov?.enLabel || base.enLabel,
      swatches: Array.isArray(ov?.swatches) && ov.swatches.length >= 3 ? [...ov.swatches] : null,
      version: ov?.version || '',
      isRealRoom: true,
      isDynamic: false,
    });
  }
  for (const dyn of _dynamicRooms.values()) {
    list.push({
      id: dyn.id,
      label: dyn.label,
      shortLabel: dyn.shortLabel || dyn.label,
      enLabel: dyn.enLabel || dyn.id,
      swatches: Array.isArray(dyn.swatches) && dyn.swatches.length >= 3 ? [...dyn.swatches] : null,
      version: dyn.version || '',
      isRealRoom: true,
      isDynamic: true,
    });
  }
  for (const id of BUILTIN_PROCEDURAL_ENV_IDS) {
    const base = BUILTIN_ENV_CATALOG_MAP.get(id);
    list.push({
      id,
      label: base.label,
      shortLabel: base.label,
      enLabel: base.enLabel,
      swatches: null,
      version: '',
      isRealRoom: false,
      isDynamic: false,
    });
  }
  return list;
}

export function getSpatialEnvIds() {
  return getSpatialEnvCatalog().map((entry) => entry.id);
}

export function getDynamicRoomEntry(envId) {
  const id = normalizeSpatialEnvId(envId);
  return _dynamicRooms.get(id)?.entry || _builtInRoomOverrides.get(id)?.entry || null;
}

export function getLatestRoomsManifestMeta() {
  return { ..._latestManifestMeta };
}

export function clearDynamicRoomsRegistry() {
  _dynamicRooms.clear();
  _builtInRoomOverrides.clear();
  _latestManifestMeta = {
    rev: '',
    assetBaseUrl: ASSETS_BASE_URL,
    token: '',
    source: 'default',
  };
}

export const ROOM_SHELL_SEGMENTS_W = 160;
export const ROOM_SHELL_SEGMENTS_H = 80;

export const DEFAULT_ROOMS_MANIFEST = Object.freeze({
  schema: 'spatial_rooms_manifest/2',
  rooms: {
    cozy_pink_bedroom: {
      id: 'cozy_pink_bedroom',
      label: '温馨粉调卧室',
      full3dArch: true,
      erp: 'cozy_pink_bedroom_vista_v3.jpg',
      depth: 'cozy_pink_bedroom_depth.png',
      alive: 'cozy_pink_bedroom_vista_v3_alive.png',
      sky: 'cozy_pink_bedroom_vista_v3_sky.jpg',
      skyBand: [0.0, 0.56],
      skyTurnsPerHour: 2.6,
      dMinM: 1.15,
      dMaxM: 6.0,
      floorY: -1.8,
      ceilY: 1.25,
      rx: 2.75,
      rz: 2.68,
      yawOffsetDeg: 0,
      exposure: 0.98,
      fallbackTheme: 2,
      roomBox: {
        front: 3.58,
        back: 2.7,
        left: 2.72,
        right: 2.72,
        floorY: -1.8,
        ceilY: 1.25,
        yawDeg: 0.0,
        polygon: [
          [-2.72, 2.7],
          [-2.72, -2.18],
          [-1.75, -2.18],
          [-1.75, -3.58],
          [1.75, -3.58],
          [1.75, -2.18],
          [2.72, -2.18],
          [2.72, 2.7],
        ],
      },
      roomMetrics: {
        floorY: -1.8,
        ceilY: 1.25,
        roomHeightM: 3.05,
        frontWallDistM: 2.2,
        leftWallDistM: 2.75,
        rightWallDistM: 2.75,
        backWallDistM: 2.68,
        minWallDistM: 2.2,
        safeStageDistM: 1.62,
        safeWalkRadiusM: 0.78,
        isOutdoor: false,
      },
      lighting: {
        ambientRgb: [1.14, 1.0, 0.92],
        keyRgb: [1.015, 1.0, 0.965],
        keyDir: [-0.22, 0.44, -0.871],
        colorTempK: 5250,
        meanLumaLin: 0.44,
        contrast: 2.95,
        saturation: 0.17,
        daylight: true,
      },
      defaultPlacement: { preset: 'upright', pitchDeg: 0, yawDeg: 0, rollDeg: 0, offsetX: 0, offsetY: 0, offsetZ: 0 },
      meshes: [],
      props: [],
    },
    seaside_villa_suite: {
      id: 'seaside_villa_suite',
      label: '海景别墅套房',
      full3dArch: true,
      erp: 'seaside_villa_suite_vista_v3.jpg',
      depth: 'seaside_villa_suite_depth.png',
      alive: 'seaside_villa_suite_vista_v3_alive.png',
      sky: 'seaside_villa_suite_vista_v3_sky.jpg',
      skyBand: [0.0, 0.495],
      skyTurnsPerHour: 2.0,
      dMinM: 1.15,
      dMaxM: 6.0,
      floorY: -1.8,
      ceilY: 1.35,
      rx: 2.82,
      rz: 2.68,
      yawOffsetDeg: 0,
      exposure: 1.0,
      fallbackTheme: 3,
      roomBox: {
        front: 3.58,
        back: 2.7,
        left: 2.78,
        right: 2.78,
        floorY: -1.8,
        ceilY: 1.35,
        yawDeg: 0.0,
        polygon: [
          [-2.78, 2.7],
          [-2.78, -2.14],
          [-1.98, -2.14],
          [-1.98, -3.58],
          [1.98, -3.58],
          [1.98, -2.14],
          [2.78, -2.14],
          [2.78, 2.7],
        ],
      },
      roomMetrics: {
        floorY: -1.8,
        ceilY: 1.35,
        roomHeightM: 3.15,
        frontWallDistM: 2.16,
        leftWallDistM: 2.82,
        rightWallDistM: 2.82,
        backWallDistM: 2.68,
        minWallDistM: 2.16,
        safeStageDistM: 1.62,
        safeWalkRadiusM: 1.15,
        isOutdoor: false,
      },
      lighting: {
        ambientRgb: [1.08, 1.02, 0.94],
        keyRgb: [1.06, 1.01, 0.93],
        keyDir: [0.24, 0.48, -0.843],
        colorTempK: 5550,
        meanLumaLin: 0.44,
        contrast: 3.25,
        saturation: 0.19,
        daylight: true,
      },
      defaultPlacement: { preset: 'upright', pitchDeg: 0, yawDeg: 0, rollDeg: 0, offsetX: 0, offsetY: 0, offsetZ: 0 },
      meshes: [],
      props: [],
    },
    alpine_terrace: {
      id: 'alpine_terrace',
      label: '雪山露台',
      erp: 'alpine_terrace.jpg',
      depth: 'alpine_terrace_depth.png',
      dMinM: 1.15,
      dMaxM: 48.0,
      floorY: -1.35,
      ceilY: 3.5,
      rx: 4.0,
      rz: 4.8,
      yawOffsetDeg: (0.56 - 0.75) * 360,
      exposure: 0.98,
      fallbackTheme: 0,
      roomMetrics: {
        floorY: -1.35,
        ceilY: 3.5,
        roomHeightM: 4.85,
        frontWallDistM: 32.735,
        leftWallDistM: 8.291,
        rightWallDistM: 24.435,
        backWallDistM: 40.779,
        minWallDistM: 3.034,
        safeStageDistM: 1.62,
        safeWalkRadiusM: 1.35,
        isOutdoor: true,
      },
      lighting: {
        ambientRgb: [0.8155, 1.0456, 1.1389],
        keyRgb: [0.8103, 0.9797, 1.2099],
        keyDir: [-0.62, 0.646, -0.444],
        colorTempK: 7929,
        meanLumaLin: 0.2349,
        contrast: 4.308,
        saturation: 0.3765,
        daylight: true,
      },
      defaultPlacement: { preset: 'upright', pitchDeg: 0, yawDeg: 0, rollDeg: 0, offsetX: 0, offsetY: 0, offsetZ: 0 },
      meshes: [],
      props: [],
    },
    sky_lounge: {
      id: 'sky_lounge',
      label: '湖景客厅',
      erp: 'sky_lounge_vista.jpg',
      depth: 'sky_lounge_depth.png',
      dMinM: 1.15,
      dMaxM: 48.0,
      floorY: -1.35,
      ceilY: 3.5,
      rx: 4.0,
      rz: 4.8,
      yawOffsetDeg: (0.72 - 0.75) * 360,
      exposure: 0.96,
      fallbackTheme: 1,
      roomMetrics: {
        floorY: -1.35,
        ceilY: 3.5,
        roomHeightM: 4.85,
        frontWallDistM: 38.54,
        leftWallDistM: 35.821,
        rightWallDistM: 33.758,
        backWallDistM: 33.777,
        minWallDistM: 8.541,
        safeStageDistM: 1.62,
        safeWalkRadiusM: 1.35,
        isOutdoor: true,
      },
      lighting: {
        ambientRgb: [0.8126, 0.9051, 1.25],
        keyRgb: [1.0277, 0.9864, 0.986],
        keyDir: [0.793, 0.488, -0.364],
        colorTempK: 9500,
        meanLumaLin: 0.2445,
        contrast: 12.0,
        saturation: 0.3451,
        daylight: true,
      },
      defaultPlacement: { preset: 'upright', pitchDeg: 0, yawDeg: 0, rollDeg: 0, offsetX: 0, offsetY: 0, offsetZ: 0 },
      meshes: [],
      props: [],
    },
  },
});

/**
 * Returns full normalized spatial room metadata (roomMetrics, lighting, defaultPlacement, floorY)
 * for smart clip-to-scene scale, lighting, and color matching.
 */
export function getRoomMetadata(envId) {
  const id = normalizeSpatialEnvId(envId);
  const dyn = _dynamicRooms.get(id)?.entry || _builtInRoomOverrides.get(id)?.entry || null;
  const fb = DEFAULT_ROOMS_MANIFEST.rooms[id] || null;
  const src = dyn || fb;
  const isReal = isReal6DofRoomId(id);
  const isDark = !isReal;
  const floorY = Number.isFinite(Number(src?.floorY)) ? Number(src.floorY) : (id === 'calib_room' ? -0.55 : -1.20);
  const ceilY = Number.isFinite(Number(src?.ceilY)) ? Number(src.ceilY) : (isReal ? 2.2 : 3.2);
  const roomMetrics = src?.roomMetrics || fb?.roomMetrics || {
    floorY,
    ceilY,
    roomHeightM: Math.max(2.1, ceilY - floorY),
    frontWallDistM: isReal ? 2.6 : 6.0,
    leftWallDistM: isReal ? 2.2 : 5.0,
    rightWallDistM: isReal ? 2.2 : 5.0,
    backWallDistM: isReal ? 1.8 : 4.0,
    minWallDistM: isReal ? 1.4 : 3.0,
    safeStageDistM: isReal ? 1.58 : 1.55,
    safeWalkRadiusM: isReal ? 0.72 : 1.25,
    isOutdoor: !isReal || id === 'alpine_terrace' || id === 'sky_lounge',
  };
  const lighting = src?.lighting || fb?.lighting || {
    ambientRgb: isDark ? [0.92, 0.96, 1.06] : [1.0, 1.0, 1.0],
    keyRgb: [1.0, 1.0, 1.0],
    keyDir: [0.0, 0.45, -0.89],
    colorTempK: isDark ? 6500 : 5600,
    meanLumaLin: isDark ? 0.14 : 0.34,
    contrast: 3.0,
    saturation: 0.22,
    daylight: isReal,
  };
  const defaultPlacement = src?.defaultPlacement || fb?.defaultPlacement || {
    preset: 'upright',
    pitchDeg: 0,
    yawDeg: 0,
    rollDeg: 0,
    offsetX: 0,
    offsetY: 0,
    offsetZ: 0,
  };
  const roomBox = (src?.roomBox && typeof src.roomBox === 'object')
    ? src.roomBox
    : ((fb?.roomBox && typeof fb.roomBox === 'object') ? fb.roomBox : null);
  return {
    id,
    isRealRoom: isReal,
    floorY,
    ceilY,
    roomBox,
    roomMetrics,
    lighting,
    defaultPlacement,
  };
}

export const ROOM_AIR_WALL_MARGIN_M = 0.28;
export const ROOM_AIR_WALL_FLOOR_MARGIN_M = 0.34;
export const ROOM_AIR_WALL_CEIL_MARGIN_M = 0.26;
export const ROOM_AIR_WALL_WARN_BAND_M = 0.22;
export const ROOM_AIR_WALL_CUSHION_M = 0.14;

/**
 * Computes true architectural full-room walkable bounds for any room or environment.
 * Indoor rooms use their exact fitted 6-plane architectural boundaries (`roomBox` or `roomMetrics`),
 * unlocking 100% rigid 1:1 full-room 6DoF traversal with soft air-wall protection only at real walls.
 */
export function getRoomWalkableBounds(envIdOrMeta) {
  const meta = (envIdOrMeta && typeof envIdOrMeta === 'object')
    ? envIdOrMeta
    : getRoomMetadata(envIdOrMeta || 'alpine_terrace');
  const rm = meta?.roomMetrics || {};
  const rb = meta?.roomBox || null;
  const isOutdoor = Boolean(rm.isOutdoor) || (!meta?.isRealRoom);
  const floorY = Number.isFinite(Number(rb?.floorY))
    ? Number(rb.floorY)
    : (Number.isFinite(Number(rm.floorY)) ? Number(rm.floorY) : (Number(meta?.floorY) || -1.35));
  const ceilY = Number.isFinite(Number(rb?.ceilY))
    ? Number(rb.ceilY)
    : (Number.isFinite(Number(rm.ceilY)) ? Number(rm.ceilY) : (isOutdoor ? 3.5 : 1.65));

  let leftWall;
  let rightWall;
  let frontWall;
  let backWall;
  if (rb && Number.isFinite(Number(rb.front)) && Number.isFinite(Number(rb.back)) && Number.isFinite(Number(rb.left)) && Number.isFinite(Number(rb.right))) {
    frontWall = Math.max(0.75, Number(rb.front));
    backWall = Math.max(0.75, Number(rb.back));
    leftWall = Math.max(0.75, Number(rb.left));
    rightWall = Math.max(0.75, Number(rb.right));
  } else if (!isOutdoor && Number.isFinite(Number(rm.frontWallDistM)) && Number.isFinite(Number(rm.backWallDistM))) {
    frontWall = Math.max(0.80, Math.min(6.0, Number(rm.frontWallDistM)));
    backWall = Math.max(0.80, Math.min(6.0, Number(rm.backWallDistM)));
    leftWall = Math.max(0.80, Math.min(6.0, Number(rm.leftWallDistM) || 2.0));
    rightWall = Math.max(0.80, Math.min(6.0, Number(rm.rightWallDistM) || 2.0));
  } else {
    frontWall = 3.8;
    backWall = 3.4;
    leftWall = 3.8;
    rightWall = 3.8;
  }

  const wallMargin = ROOM_AIR_WALL_MARGIN_M;
  const floorMargin = ROOM_AIR_WALL_FLOOR_MARGIN_M;
  const ceilMargin = ROOM_AIR_WALL_CEIL_MARGIN_M;
  const minX = -Math.max(0.35, leftWall - wallMargin);
  const maxX = Math.max(0.35, rightWall - wallMargin);
  const minZ = -Math.max(0.35, frontWall - wallMargin);
  const maxZ = Math.max(0.35, backWall - wallMargin);
  const minY = Math.min(-0.15, floorY + floorMargin);
  const maxY = Math.max(0.25, Math.min(isOutdoor ? 1.85 : 2.10, ceilY - ceilMargin));

  const rawPoly = Array.isArray(rb?.polygon) && rb.polygon.length >= 4
    ? rb.polygon
      .filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
      .map((p) => [Number(p[0]), Number(p[1])])
    : null;
  const polygon = (rawPoly && rawPoly.length >= 4) ? normalizeRoomPolygonCW(rawPoly) : null;
  const yawDeg = Number.isFinite(Number(rb?.yawDeg)) ? Number(rb.yawDeg) : 0;

  return {
    isOutdoor,
    finite: !isOutdoor,
    leftWall,
    rightWall,
    frontWall,
    backWall,
    floorY,
    ceilY,
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    wallMargin,
    warnBand: ROOM_AIR_WALL_WARN_BAND_M,
    cushion: ROOM_AIR_WALL_CUSHION_M,
    polygon,
    yawDeg,
  };
}

export const PLACEMENT_WALL_MARGIN_M = 0.02;
export const PLACEMENT_OUTDOOR_EXTENT_M = 8.0;
export const PLACEMENT_SAFETY_LIMITS = Object.freeze({
  minX: -12.0,
  maxX: 12.0,
  minY: -4.0,
  maxY: 4.0,
  minZ: -12.0,
  maxZ: 12.0,
});

/**
 * Computes full-room placement bounds for the spatial window / 3DGS anchor so ANY position
 * the user can reach via 6DoF — all the way to the outermost architectural room walls —
 * is 100% reachable in placement mode without artificial inner air-walls.
 */
export function getRoomPlacementBounds(envIdOrMeta, { winDistM = 1.62, baseYOffsetM = 0 } = {}) {
  const wb = getRoomWalkableBounds(envIdOrMeta);
  const safeWinDist = Number.isFinite(Number(winDistM)) && Number(winDistM) > 0.1
    ? Number(winDistM)
    : 1.62;
  const safeBaseY = Number.isFinite(Number(baseYOffsetM)) ? Number(baseYOffsetM) : 0;

  let worldMinX;
  let worldMaxX;
  let worldMinY;
  let worldMaxY;
  let worldMinZ;
  let worldMaxZ;

  if (wb.isOutdoor) {
    worldMinX = Math.min(wb.minX, -PLACEMENT_OUTDOOR_EXTENT_M);
    worldMaxX = Math.max(wb.maxX, PLACEMENT_OUTDOOR_EXTENT_M);
    worldMinZ = Math.min(wb.minZ, -PLACEMENT_OUTDOOR_EXTENT_M);
    worldMaxZ = Math.max(wb.maxZ, PLACEMENT_OUTDOOR_EXTENT_M);
    worldMinY = Math.min(wb.minY, wb.floorY + 0.06, -1.5);
    worldMaxY = Math.max(wb.maxY, 3.2);
  } else {
    let extLeft = wb.leftWall;
    let extRight = wb.rightWall;
    let extFront = wb.frontWall;
    let extBack = wb.backWall;
    if (Array.isArray(wb.polygon) && wb.polygon.length >= 4) {
      const yawRad = ((Number(wb.yawDeg) || 0) * Math.PI) / 180;
      const cosY = Math.cos(yawRad);
      const sinY = Math.sin(yawRad);
      for (const pt of wb.polygon) {
        const wx = pt[0] * cosY + pt[1] * sinY;
        const wz = -pt[0] * sinY + pt[1] * cosY;
        if (-wx > extLeft) extLeft = -wx;
        if (wx > extRight) extRight = wx;
        if (-wz > extFront) extFront = -wz;
        if (wz > extBack) extBack = wz;
      }
    }
    worldMinX = Math.min(wb.minX, -(extLeft - PLACEMENT_WALL_MARGIN_M));
    worldMaxX = Math.max(wb.maxX, extRight - PLACEMENT_WALL_MARGIN_M);
    worldMinZ = Math.min(wb.minZ, -(extFront - PLACEMENT_WALL_MARGIN_M));
    worldMaxZ = Math.max(wb.maxZ, extBack - PLACEMENT_WALL_MARGIN_M);
    worldMinY = Math.min(wb.minY, wb.floorY + 0.06);
    worldMaxY = Math.max(wb.maxY, wb.ceilY - 0.06);
  }

  const clampLim = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const minX = +clampLim(Math.min(-1.5, worldMinX), PLACEMENT_SAFETY_LIMITS.minX, 0).toFixed(2);
  const maxX = +clampLim(Math.max(1.5, worldMaxX), 0, PLACEMENT_SAFETY_LIMITS.maxX).toFixed(2);
  const minY = +clampLim(Math.min(-1.4, worldMinY - safeBaseY), PLACEMENT_SAFETY_LIMITS.minY, 0).toFixed(2);
  const maxY = +clampLim(Math.max(1.4, worldMaxY - safeBaseY), 0, PLACEMENT_SAFETY_LIMITS.maxY).toFixed(2);
  const minZ = +clampLim(Math.min(-1.5, worldMinZ + safeWinDist), PLACEMENT_SAFETY_LIMITS.minZ, 0).toFixed(2);
  const maxZ = +clampLim(Math.max(1.5, worldMaxZ + safeWinDist), 0, PLACEMENT_SAFETY_LIMITS.maxZ).toFixed(2);

  return {
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    worldMinX: +worldMinX.toFixed(3),
    worldMaxX: +worldMaxX.toFixed(3),
    worldMinY: +worldMinY.toFixed(3),
    worldMaxY: +worldMaxY.toFixed(3),
    worldMinZ: +worldMinZ.toFixed(3),
    worldMaxZ: +worldMaxZ.toFixed(3),
    winDistM: safeWinDist,
    baseYOffsetM: safeBaseY,
    isOutdoor: wb.isOutdoor,
  };
}

/**
 * Projects a viewer-space placement delta (dxRight, dyUp, dzNear) into room world space
 * using the user's current 6DoF viewing quaternion.
 *   - dxRight > 0: screen right
 *   - dyUp > 0:    screen up
 *   - dzNear > 0:  pull closer toward viewer (-forward); dzNear < 0: push farther (+forward)
 * At identity quaternion (default gaze), returns (dxRight, dyUp, dzNear) unchanged.
 */
export function projectViewerPlaceDeltaToWorld(dxRight, dyUp, dzNear, viewerQuat, out = null) {
  const vx = Number(dxRight) || 0;
  const vy = Number(dyUp) || 0;
  const vz = Number(dzNear) || 0;
  const res = out || [0, 0, 0];
  let qx = Number(viewerQuat?.[0]) || 0;
  let qy = Number(viewerQuat?.[1]) || 0;
  let qz = Number(viewerQuat?.[2]) || 0;
  let qw = Number(viewerQuat?.[3]);
  if (!Number.isFinite(qw)) qw = 1;
  const len = Math.hypot(qx, qy, qz, qw);
  if (len < 1e-6) {
    res[0] = vx;
    res[1] = vy;
    res[2] = vz;
    return res;
  }
  qx /= len;
  qy /= len;
  qz /= len;
  qw /= len;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  res[0] = vx + qw * tx + (qy * tz - qz * ty);
  res[1] = vy + qw * ty + (qz * tx - qx * tz);
  res[2] = vz + qw * tz + (qx * ty - qy * tx);
  return res;
}

/**
 * Computes a comfortable placement directly in front of the viewer's current 6DoF coordinate & gaze,
 * facing the viewer (`yawDeg`) and staying inside the active room's placement bounds.
 */
export function computeInFrontOfViewerPlacement({
  headPos = [0, 0, 0],
  headQuat = [0, 0, 0, 1],
  envId = 'alpine_terrace',
  winDistM = 1.62,
  baseYOffsetM = 0,
  preferredDistM = null,
} = {}) {
  const bounds = getRoomPlacementBounds(envId, { winDistM, baseYOffsetM });
  const hx = Number(headPos?.[0]) || 0;
  const hy = Number(headPos?.[1]) || 0;
  const hz = Number(headPos?.[2]) || 0;
  const fwd = projectViewerPlaceDeltaToWorld(0, 0, -1, headQuat);
  const fLen = Math.hypot(fwd[0], fwd[1], fwd[2]);
  const fx = fLen > 1e-5 ? fwd[0] / fLen : 0;
  const fy = fLen > 1e-5 ? fwd[1] / fLen : 0;
  const fz = fLen > 1e-5 ? fwd[2] / fLen : -1;

  const prefDist = Number.isFinite(Number(preferredDistM)) && Number(preferredDistM) > 0.2
    ? Number(preferredDistM)
    : Math.min(bounds.winDistM, 1.85);

  // Slab ray-box intersection from headPos along fwd to room walls so standing near a wall places flush in front of it
  let tMax = prefDist;
  const clampRayAxis = (orig, dir, lo, hi) => {
    if (Math.abs(dir) < 1e-5) return;
    const targetWall = dir > 0 ? hi : lo;
    const t = (targetWall - orig) / dir;
    if (t > 0 && t < tMax) tMax = t;
  };
  clampRayAxis(hx, fx, bounds.worldMinX, bounds.worldMaxX);
  clampRayAxis(hy, fy, bounds.worldMinY, bounds.worldMaxY);
  clampRayAxis(hz, fz, bounds.worldMinZ, bounds.worldMaxZ);
  const effDist = Math.max(0.45, Math.min(prefDist, tMax));

  const targetX = hx + fx * effDist;
  const targetY = hy + fy * effDist;
  const targetZ = hz + fz * effDist;
  const clampVal = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const offsetX = +clampVal(targetX, bounds.minX, bounds.maxX).toFixed(2);
  const offsetY = +clampVal(targetY - bounds.baseYOffsetM, bounds.minY, bounds.maxY).toFixed(2);
  const offsetZ = +clampVal(targetZ + bounds.winDistM, bounds.minZ, bounds.maxZ).toFixed(2);

  const horizLen = Math.hypot(fx, fz);
  const yawDeg = horizLen > 1e-4 ? Math.round((Math.atan2(-fx, -fz) * 180) / Math.PI) : 0;
  const pitchDeg = Math.round(clampVal((Math.asin(clampVal(fy, -1, 1)) * 180) / Math.PI, -85, 85));

  return {
    preset: 'custom',
    pitchDeg,
    yawDeg,
    rollDeg: 0,
    offsetX,
    offsetY,
    offsetZ,
  };
}

function normalizeRoomPolygonCW(poly) {
  if (!Array.isArray(poly) || poly.length < 4) return poly;
  let signedArea2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    signedArea2 += a[0] * b[1] - b[0] * a[1];
  }
  return signedArea2 >= 0 ? poly : [...poly].reverse();
}

function queryRoomPolygon2D(px, pz, poly) {
  let inside = false;
  let minDist = Infinity;
  let bestWx = px;
  let bestWz = pz;
  let bestInNx = 0;
  let bestInNz = 1;
  let bestEdgeIdx = -1;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const x1 = a[0];
    const z1 = a[1];
    const x2 = b[0];
    const z2 = b[1];
    if (((z1 > pz) !== (z2 > pz)) && (px < ((x2 - x1) * (pz - z1)) / ((z2 - z1) || 1e-12) + x1)) {
      inside = !inside;
    }
    const ex = x2 - x1;
    const ez = z2 - z1;
    const l2 = ex * ex + ez * ez;
    const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((px - x1) * ex + (pz - z1) * ez) / l2)) : 0;
    const wx = x1 + t * ex;
    const wz = z1 + t * ez;
    const d = Math.hypot(px - wx, pz - wz);
    if (d < minDist) {
      minDist = d;
      bestWx = wx;
      bestWz = wz;
      bestEdgeIdx = i;
      const elen = Math.sqrt(Math.max(l2, 1e-12));
      // For CW-ordered (x,z) polygon around origin, inward normal is (-ez, +ex) / elen
      bestInNx = -ez / elen;
      bestInNz = ex / elen;
    }
  }
  return {
    inside,
    signedDist: inside ? minDist : -minDist,
    dist: minDist,
    wx: bestWx,
    wz: bestWz,
    inNx: bestInNx,
    inNz: bestInNz,
    edgeIdx: bestEdgeIdx,
  };
}

function classifyHorizontalWallSide(inNx, inNz) {
  if (Math.abs(inNx) >= Math.abs(inNz)) {
    return inNx >= 0 ? 'left' : 'right';
  }
  return inNz >= 0 ? 'front' : 'back';
}

/**
 * Pure C∞ soft air-wall boundary clamp for cyclopean head coordinates inside a room.
 * Inside the walkable interior (away from real walls), returns the EXACT input coordinates unchanged
 * (`intensity = 0`, `clamped = false`). Approaching a real wall triggers a smooth tanh cushion and
 * returns soft air-wall intensity (`0..1`), nearest wall side, and world-space wall contact point.
 * For star-shaped polygon rooms (including concave L-steps and diagonal chamfers), uses radial
 * safe-region bisection so sliding around reflex corners is strictly continuous (zero teleport jumps).
 */
export function clampHeadPosToRoomAirWall(rawPos, boundsOrEnvId = null) {
  const b = (boundsOrEnvId && typeof boundsOrEnvId === 'object' && Number.isFinite(boundsOrEnvId.minX))
    ? boundsOrEnvId
    : getRoomWalkableBounds(boundsOrEnvId);
  const rx = Number(Array.isArray(rawPos) ? rawPos[0] : rawPos?.x) || 0;
  const ry = Number(Array.isArray(rawPos) ? rawPos[1] : rawPos?.y) || 0;
  const rz = Number(Array.isArray(rawPos) ? rawPos[2] : rawPos?.z) || 0;

  const softClampAxis = (v, lo, hi, cushion) => {
    const span = Math.max(0.20, hi - lo);
    const effCush = Math.min(cushion, span * 0.22);
    const softLo = lo + effCush;
    const softHi = hi - effCush;
    if (v > softHi) {
      return softHi + effCush * Math.tanh((v - softHi) / Math.max(0.01, effCush));
    }
    if (v < softLo) {
      return softLo - effCush * Math.tanh((softLo - v) / Math.max(0.01, effCush));
    }
    return v;
  };

  const cy = softClampAxis(ry, b.minY, b.maxY, Math.min(b.cushion, 0.10));
  const dFloor = (cy - b.floorY) - ROOM_AIR_WALL_FLOOR_MARGIN_M;
  const dCeil = (b.ceilY - cy) - ROOM_AIR_WALL_CEIL_MARGIN_M;

  let cx;
  let cz;
  let nearest;
  if (Array.isArray(b.polygon) && b.polygon.length >= 4) {
    const poly = normalizeRoomPolygonCW(b.polygon);
    const yawRad = ((Number(b.yawDeg) || 0) * Math.PI) / 180;
    const cosY = Math.cos(yawRad);
    const sinY = Math.sin(yawRad);
    // Transform into local polygon frame
    let lx = rx * cosY - rz * sinY;
    let lz = rx * sinY + rz * cosY;
    const effCush = Math.max(0.04, Math.min(b.cushion || 0.14, 0.16));
    const wallMargin = Math.max(0.18, b.wallMargin || ROOM_AIR_WALL_MARGIN_M);
    const softReq = wallMargin + effCush;
    const q0 = queryRoomPolygon2D(lx, lz, poly);
    let qFinal = q0;
    if (!(q0.inside && q0.signedDist >= softReq)) {
      const r = Math.hypot(lx, lz);
      if (r > 1e-5) {
        const dx = lx / r;
        const dz = lz / r;
        // Exact continuous radial bisection onto star-shaped safe interior (zero reflex-corner jump!)
        let loS = 0;
        let hiS = r;
        for (let i = 0; i < 16; i++) {
          const mid = 0.5 * (loS + hiS);
          const qm = queryRoomPolygon2D(dx * mid, dz * mid, poly);
          if (qm.inside && qm.signedDist >= softReq) loS = mid;
          else hiS = mid;
        }
        const rSoft = loS;
        let loH = rSoft;
        let hiH = Math.max(r, rSoft + effCush * 3.0);
        for (let exp = 0; exp < 6; exp++) {
          const qh = queryRoomPolygon2D(dx * hiH, dz * hiH, poly);
          if (!qh.inside || qh.signedDist <= wallMargin) break;
          hiH *= 1.5;
        }
        for (let i = 0; i < 16; i++) {
          const mid = 0.5 * (loH + hiH);
          const qm = queryRoomPolygon2D(dx * mid, dz * mid, poly);
          if (qm.inside && qm.signedDist >= wallMargin) loH = mid;
          else hiH = mid;
        }
        const rHard = loH;
        const span = Math.max(0.01, rHard - rSoft);
        const over = Math.max(0, r - rSoft);
        const rClamped = rSoft + span * Math.tanh(over / span);
        lx = dx * rClamped;
        lz = dz * rClamped;
        qFinal = queryRoomPolygon2D(lx, lz, poly);
      }
    }
    // Rotate clamped position and wall contact point back to world space
    cx = lx * cosY + lz * sinY;
    cz = -lx * sinY + lz * cosY;
    const wxW = qFinal.wx * cosY + qFinal.wz * sinY;
    const wzW = -qFinal.wx * sinY + qFinal.wz * cosY;
    const inNxW = qFinal.inNx * cosY + qFinal.inNz * sinY;
    const inNzW = -qFinal.inNx * sinY + qFinal.inNz * cosY;
    const dPoly = qFinal.signedDist - wallMargin;
    const polyWall = {
      side: classifyHorizontalWallSide(inNxW, inNzW),
      clearance: dPoly,
      point: [wxW, cy, wzW],
    };
    const vWalls = [
      polyWall,
      { side: 'floor', clearance: dFloor, point: [cx, b.floorY, cz] },
      { side: 'ceiling', clearance: dCeil, point: [cx, b.ceilY, cz] },
    ];
    nearest = vWalls[0];
    for (let i = 1; i < vWalls.length; i++) {
      if (vWalls[i].clearance < nearest.clearance) nearest = vWalls[i];
    }
  } else {
    cx = softClampAxis(rx, b.minX, b.maxX, b.cushion);
    cz = softClampAxis(rz, b.minZ, b.maxZ, b.cushion);

    // Distance from clamped camera to each real architectural plane
    const dLeft = (cx - (-b.leftWall)) - b.wallMargin;
    const dRight = (b.rightWall - cx) - b.wallMargin;
    const dFront = (cz - (-b.frontWall)) - b.wallMargin;
    const dBack = (b.backWall - cz) - b.wallMargin;

    const walls = [
      { side: 'left', clearance: dLeft, point: [-b.leftWall, cy, cz] },
      { side: 'right', clearance: dRight, point: [b.rightWall, cy, cz] },
      { side: 'front', clearance: dFront, point: [cx, cy, -b.frontWall] },
      { side: 'back', clearance: dBack, point: [cx, cy, b.backWall] },
      { side: 'floor', clearance: dFloor, point: [cx, b.floorY, cz] },
      { side: 'ceiling', clearance: dCeil, point: [cx, b.ceilY, cz] },
    ];
    nearest = walls[0];
    for (let i = 1; i < walls.length; i++) {
      if (walls[i].clearance < nearest.clearance) nearest = walls[i];
    }
  }

  const warnBand = Math.max(0.06, b.warnBand || 0.22);
  const rawT = nearest.clearance <= 1e-3 ? 1 : ((warnBand - nearest.clearance) / warnBand);
  const t = Math.max(0, Math.min(1, rawT));
  const intensity = t * t * (3 - 2 * t);
  const clamped = (Math.abs(cx - rx) > 1e-4) || (Math.abs(cy - ry) > 1e-4) || (Math.abs(cz - rz) > 1e-4);

  return {
    pos: [cx, cy, cz],
    clamped,
    intensity,
    wall: intensity > 0.01 ? nearest.side : 'none',
    clearanceM: Math.max(0, nearest.clearance),
    distToWallM: Math.max(0, nearest.clearance + b.wallMargin),
    wallPoint: nearest.point,
  };
}

/**
 * Generates generic full-room custom 6DoF vantage presets strictly from any room's architectural bounds.
 * 100% R1 generic — works automatically on every built-in and dynamic online room!
 */
export function getRoomVantagePresets(envIdOrMeta) {
  const b = getRoomWalkableBounds(envIdOrMeta);
  const clampSafe = (x, y, z) => {
    const r = clampHeadPosToRoomAirWall([x, y, z], b);
    return r.pos.map((v) => +v.toFixed(2));
  };
  const center = [0, 0, 0];
  const frontSpot = clampSafe(0, 0, Math.max(b.minZ * 0.62, -1.35));
  const leftSpot = clampSafe(Math.max(b.minX * 0.58, -1.85), -0.05, Math.min(b.maxZ * 0.25, 0.35));
  const rightSpot = clampSafe(Math.min(b.maxX * 0.58, 1.35), -0.05, Math.min(b.maxZ * 0.20, 0.25));
  const backSpot = clampSafe(0, 0.05, Math.min(b.maxZ * 0.65, 1.25));
  return [
    { id: 'center', label: '房间中心', x: center[0], y: center[1], z: center[2], yawDeg: 0, pitchDeg: 0 },
    { id: 'front', label: '靠前近景', x: frontSpot[0], y: frontSpot[1], z: frontSpot[2], yawDeg: 0, pitchDeg: 0 },
    { id: 'left', label: '左侧视角', x: leftSpot[0], y: leftSpot[1], z: leftSpot[2], yawDeg: -22, pitchDeg: 0 },
    { id: 'right', label: '右侧视角', x: rightSpot[0], y: rightSpot[1], z: rightSpot[2], yawDeg: 22, pitchDeg: 0 },
    { id: 'back', label: '退后全景', x: backSpot[0], y: backSpot[1], z: backSpot[2], yawDeg: 0, pitchDeg: 0 },
  ];
}

/**
 * Pure C∞ anti-distortion comfort offset for depth-displaced 360° room shells during large 6DoF movement.
 * Inside `rFree`, returns `[0, 0, 0]` so walls, floor, and 3D furniture share 100% locked 1:1 parallax.
 * When the user walks close to a room wall (beyond `safeWalkRadiusM * 0.55`), smoothly yields the shell
 * radially so the camera never clips into or grazing-stretches a single-viewpoint ERP wall.
 */
export function computeRoomShellComfortOffset(camPos, roomMetrics = null) {
  if (!camPos) return [0, 0, 0];
  const cx = Number(Array.isArray(camPos) ? camPos[0] : camPos.x) || 0;
  const cy = Number(Array.isArray(camPos) ? camPos[1] : camPos.y) || 0;
  const cz = Number(Array.isArray(camPos) ? camPos[2] : camPos.z) || 0;
  const safeR = Math.max(0.45, Math.min(2.2, Number(roomMetrics?.safeWalkRadiusM) || 0.72));
  const rFree = Math.min(0.36, safeR * 0.55);
  const rCap = Math.max(0.14, safeR * 0.85 - rFree);
  const rXz = Math.hypot(cx, cz);
  let ox = 0;
  let oz = 0;
  if (rXz > rFree && rXz > 1e-6) {
    const excess = rXz - rFree;
    const rEff = rFree + rCap * Math.tanh(excess / rCap);
    const shift = rXz - rEff;
    ox = (cx / rXz) * shift;
    oz = (cz / rXz) * shift;
  }
  const floorY = Number.isFinite(Number(roomMetrics?.floorY)) ? Number(roomMetrics.floorY) : -1.35;
  const ceilY = Number.isFinite(Number(roomMetrics?.ceilY)) ? Number(roomMetrics.ceilY) : 1.65;
  const minCamY = floorY + 0.35;
  const maxCamY = ceilY - 0.30;
  let oy = 0;
  if (cy < minCamY) oy = cy - minCamY;
  else if (cy > maxCamY) oy = cy - maxCamY;
  return [ox, oy, oz];
}

export const SM3D_MAGIC = 'SM3D';
export const SM3D_VERSION = 1;
export const SM3D_VERSION_PBR = 2;
export const SM3D_HEADER_BYTES = 40;
export const SM3D_VERTEX_STRIDE_BYTES = 32;
export const SM3D_V2_VERTEX_STRIDE_BYTES = 48;

/**
 * Pure parser for the locked `.sm3d` v1 (32B stride) and v2 PBR (48B stride with orthogonal tangent)
 * little-endian binary volumetric mesh formats:
 *   - Bytes  0..3 : ASCII "SM3D" (0x53, 0x4D, 0x33, 0x44)
 *   - Bytes  4..7 : uint32 version = 1 or 2
 *   - Bytes  8..11: uint32 vertexCount
 *   - Bytes 12..15: uint32 indexCount (positive multiple of 3, CCW front-facing triangles)
 *   - Bytes 16..27: float32[3] bboxMin (meters; normalized bboxMin.y == 0.0, centered XZ)
 *   - Bytes 28..39: float32[3] bboxMax (meters)
 *   - v1 vertices (32B): interleaved float32[8]  [px, py, pz, nx, ny, nz, u, v]
 *   - v2 vertices (48B): interleaved float32[12] [px, py, pz, nx, ny, nz, u, v, tx, ty, tz, tw]
 *   - Index array: uint32[indexCount] triangle indices
 *
 * Returns de-interleaved typed arrays ready for `THREE.BufferGeometry`.
 */
export function parseSm3dBuffer(arrayBuffer) {
  let buffer;
  let byteOffset = 0;
  let byteLength = 0;
  if (arrayBuffer instanceof ArrayBuffer) {
    buffer = arrayBuffer;
    byteLength = arrayBuffer.byteLength;
  } else if (ArrayBuffer.isView(arrayBuffer)) {
    buffer = arrayBuffer.buffer;
    byteOffset = arrayBuffer.byteOffset;
    byteLength = arrayBuffer.byteLength;
  } else {
    throw new Error('Invalid SM3D input: expected ArrayBuffer or ArrayBufferView');
  }

  if (byteLength < SM3D_HEADER_BYTES) {
    throw new Error(`Invalid SM3D buffer: truncated header (${byteLength} < ${SM3D_HEADER_BYTES} bytes)`);
  }

  const view = new DataView(buffer, byteOffset, byteLength);
  if (
    view.getUint8(0) !== 0x53 ||
    view.getUint8(1) !== 0x4D ||
    view.getUint8(2) !== 0x33 ||
    view.getUint8(3) !== 0x44
  ) {
    throw new Error('Invalid SM3D buffer: bad magic header (expected "SM3D")');
  }

  const version = view.getUint32(4, true);
  if (version !== SM3D_VERSION && version !== SM3D_VERSION_PBR) {
    throw new Error(`Unsupported SM3D version: ${version} (expected ${SM3D_VERSION} or ${SM3D_VERSION_PBR})`);
  }

  const vertexCount = view.getUint32(8, true);
  const indexCount = view.getUint32(12, true);
  if (vertexCount === 0) {
    throw new Error('Invalid SM3D buffer: vertexCount must be > 0');
  }
  if (indexCount === 0 || indexCount % 3 !== 0) {
    throw new Error(`Invalid SM3D buffer: indexCount (${indexCount}) must be a positive multiple of 3`);
  }

  const strideBytes = version === SM3D_VERSION_PBR ? SM3D_V2_VERTEX_STRIDE_BYTES : SM3D_VERTEX_STRIDE_BYTES;
  const vertexBytes = vertexCount * strideBytes;
  const indexBytes = indexCount * 4;
  const requiredBytes = SM3D_HEADER_BYTES + vertexBytes + indexBytes;
  if (!Number.isSafeInteger(requiredBytes) || byteLength < requiredBytes) {
    throw new Error(`Invalid SM3D buffer: truncated payload (${byteLength} < ${requiredBytes} bytes)`);
  }

  const bboxMin = [
    view.getFloat32(16, true),
    view.getFloat32(20, true),
    view.getFloat32(24, true),
  ];
  const bboxMax = [
    view.getFloat32(28, true),
    view.getFloat32(32, true),
    view.getFloat32(36, true),
  ];
  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(bboxMin[i]) || !Number.isFinite(bboxMax[i])) {
      throw new Error('Invalid SM3D buffer: non-finite bounding box values');
    }
  }

  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const tangents = new Float32Array(vertexCount * 4);

  let off = SM3D_HEADER_BYTES;
  for (let i = 0; i < vertexCount; i++) {
    const p3 = i * 3;
    const p2 = i * 2;
    const p4 = i * 4;
    positions[p3] = view.getFloat32(off, true);
    positions[p3 + 1] = view.getFloat32(off + 4, true);
    positions[p3 + 2] = view.getFloat32(off + 8, true);
    normals[p3] = view.getFloat32(off + 12, true);
    normals[p3 + 1] = view.getFloat32(off + 16, true);
    normals[p3 + 2] = view.getFloat32(off + 20, true);
    uvs[p2] = view.getFloat32(off + 24, true);
    uvs[p2 + 1] = view.getFloat32(off + 28, true);
    if (version === SM3D_VERSION_PBR) {
      tangents[p4] = view.getFloat32(off + 32, true);
      tangents[p4 + 1] = view.getFloat32(off + 36, true);
      tangents[p4 + 2] = view.getFloat32(off + 40, true);
      tangents[p4 + 3] = view.getFloat32(off + 44, true);
    } else {
      tangents[p4] = 1.0;
      tangents[p4 + 1] = 0.0;
      tangents[p4 + 2] = 0.0;
      tangents[p4 + 3] = 1.0;
    }
    off += strideBytes;
  }

  const indices = new Uint32Array(indexCount);
  for (let i = 0; i < indexCount; i++) {
    const idx = view.getUint32(off, true);
    if (idx >= vertexCount) {
      throw new Error(`Invalid SM3D buffer: triangle index ${idx} out of bounds (vertexCount=${vertexCount})`);
    }
    indices[i] = idx;
    off += 4;
  }

  return {
    version,
    vertexCount,
    indexCount,
    bboxMin,
    bboxMax,
    positions,
    normals,
    uvs,
    tangents,
    indices,
  };
}

/**
 * Builds a `THREE.BufferGeometry` directly from the de-interleaved output of `parseSm3dBuffer()`.
 */
export function buildSm3dBufferGeometry(parsed) {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(parsed.positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(parsed.normals, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(parsed.uvs, 2));
  if (parsed.tangents instanceof Float32Array && parsed.tangents.length === parsed.vertexCount * 4) {
    geom.setAttribute('aTangent', new THREE.BufferAttribute(parsed.tangents, 4));
  }
  geom.setIndex(new THREE.BufferAttribute(parsed.indices, 1));
  if (Array.isArray(parsed.bboxMin) && Array.isArray(parsed.bboxMax)) {
    geom.boundingBox = new THREE.Box3(
      new THREE.Vector3(parsed.bboxMin[0], parsed.bboxMin[1], parsed.bboxMin[2]),
      new THREE.Vector3(parsed.bboxMax[0], parsed.bboxMax[1], parsed.bboxMax[2])
    );
    geom.boundingSphere = new THREE.Sphere();
    geom.boundingBox.getBoundingSphere(geom.boundingSphere);
  } else {
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
  }
  return geom;
}

function normalizeAssetBaseUrl(rawBase) {
  const s = String(rawBase || '').trim();
  if (!s) return ASSETS_BASE_URL;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      u.search = '';
      u.hash = '';
      if (/\.json$/i.test(u.pathname)) {
        u.pathname = u.pathname.replace(/[^/]+$/, '');
      }
      if (!u.pathname.endsWith('/')) {
        u.pathname += '/';
      }
      return u.href;
    } catch (_) {
      return s.endsWith('/') ? s : `${s}/`;
    }
  }
  if (s.startsWith('/')) {
    let p = s.split(/[?#]/)[0];
    if (/\.json$/i.test(p)) p = p.replace(/[^/]+$/, '');
    if (!p.endsWith('/')) p += '/';
    if (typeof location !== 'undefined' && /^https?:/i.test(location.origin || '')) {
      try {
        return new URL(p, `${location.origin}/`).href;
      } catch (_) {}
    }
    return p;
  }
  try {
    const u = new URL(s, ASSETS_BASE_URL);
    u.search = '';
    u.hash = '';
    if (/\.json$/i.test(u.pathname)) {
      u.pathname = u.pathname.replace(/[^/]+$/, '');
    }
    if (!u.pathname.endsWith('/')) {
      u.pathname += '/';
    }
    return u.href;
  } catch (_) {
    return ASSETS_BASE_URL;
  }
}

export function resolveRoomAssetUrl(relOrAbs, opts = {}) {
  if (!relOrAbs || typeof relOrAbs !== 'string') return '';
  const trimmed = relOrAbs.trim();
  if (!trimmed) return '';
  if (/^(data:|blob:|file:|capacitor:)/i.test(trimmed)) return trimmed;

  const explicitBase = Boolean(opts && typeof opts === 'object' && opts.assetBaseUrl && String(opts.assetBaseUrl).trim());
  const baseHref = explicitBase ? normalizeAssetBaseUrl(opts.assetBaseUrl) : ASSETS_BASE_URL;
  const ver = String((opts && (opts.version ?? opts.rev)) || '').trim();
  const tok = String((opts && opts.token) || '').trim();

  let baseOrigin = '';
  if (/^https?:\/\//i.test(baseHref)) {
    try { baseOrigin = new URL(baseHref).origin; } catch (_) {}
  }

  let resolved = '';
  if (/^https?:\/\//i.test(trimmed)) {
    resolved = trimmed;
  } else if (trimmed.startsWith('/')) {
    if (explicitBase && baseOrigin) {
      try {
        resolved = new URL(trimmed, baseHref).href;
      } catch (_) {
        resolved = `${baseOrigin}${trimmed}`;
      }
    } else {
      resolved = trimmed;
    }
  } else {
    const cleaned = trimmed.replace(/^\.?\/*assets\//i, '').replace(/^\.\//, '');
    if (/^https?:\/\//i.test(baseHref) || /^file:\/\//i.test(baseHref) || /^[a-z][a-z0-9+.-]*:\/\//i.test(baseHref)) {
      try {
        resolved = new URL(cleaned, baseHref).href;
      } catch (_) {
        resolved = `${baseHref}${cleaned}`;
      }
    } else {
      resolved = `${baseHref.replace(/\/+$/, '')}/${cleaned}`;
    }
  }

  if (!ver && !tok) return resolved;

  if (/^https?:\/\//i.test(resolved)) {
    try {
      const u = new URL(resolved);
      if (ver && !u.searchParams.has('v')) u.searchParams.set('v', ver);
      if (tok && !u.searchParams.has('k') && (!explicitBase || !baseOrigin || u.origin === baseOrigin)) {
        u.searchParams.set('k', tok);
      }
      return u.href;
    } catch (_) {
      return resolved;
    }
  }
  if (resolved.startsWith('/')) {
    try {
      const u = new URL(resolved, 'http://local.invalid');
      if (ver && !u.searchParams.has('v')) u.searchParams.set('v', ver);
      if (tok && !u.searchParams.has('k')) u.searchParams.set('k', tok);
      return `${u.pathname}${u.search}${u.hash}`;
    } catch (_) {
      return resolved;
    }
  }
  if (ver && !/^file:\/\//i.test(resolved)) {
    try {
      const u = new URL(resolved);
      if (!u.searchParams.has('v')) u.searchParams.set('v', ver);
      return u.href;
    } catch (_) {
      return resolved;
    }
  }
  return resolved;
}

/**
 * Decodes an 8-bit log-depth pixel value (`0..255`) into metric radial distance (meters):
 *   depthM = dMinM * Math.pow(dMaxM / dMinM, px / 255.0)
 */
export function decodeLogDepthMeters(px, dMinM = 1.4, dMaxM = 18.0) {
  const minD = Math.max(0.35, Number.isFinite(dMinM) ? Number(dMinM) : 1.4);
  const maxD = Math.max(minD + 0.1, Number.isFinite(dMaxM) ? Number(dMaxM) : 18.0);
  const p = Math.max(0, Math.min(255, Number.isFinite(px) ? Number(px) : 128));
  return minD * Math.pow(maxD / minD, p / 255.0);
}

/**
 * Shapes canonical inward-facing spherical unit directions into a true metric 3D room shell
 * (`rx = 4.0m, floorY = -1.35m, ceilY = +2.2m, rz = 4.8m`) centered at world `[0, 0, 0]` so
 * even before `<room>_depth.png` loads, walking in 6DoF yields genuine metric wall/floor parallax.
 */
export function buildMetricRoomShellPositions(
  unitDirs,
  { rx = 4.0, rz = 4.8, floorY = -1.35, ceilY = 2.2 } = {},
  outPositions = null
) {
  const nVerts = Math.floor(unitDirs.length / 3);
  const out = outPositions && outPositions.length === nVerts * 3
    ? outPositions
    : new Float32Array(nVerts * 3);
  const safeRx = Math.max(1.5, Number(rx) || 4.0);
  const safeRz = Math.max(1.5, Number(rz) || 4.8);
  const safeFloorY = Number.isFinite(floorY) ? Number(floorY) : -1.35;
  const safeCeilY = Number.isFinite(ceilY) ? Number(ceilY) : 2.2;
  for (let i = 0; i < nVerts; i++) {
    const i3 = i * 3;
    const dx = unitDirs[i3];
    const dy = unitDirs[i3 + 1];
    const dz = unitDirs[i3 + 2];
    const tx = Math.abs(dx) > 1e-4 ? safeRx / Math.abs(dx) : 1e6;
    const tz = Math.abs(dz) > 1e-4 ? safeRz / Math.abs(dz) : 1e6;
    const ty = dy < -1e-4
      ? Math.abs(safeFloorY) / Math.abs(dy)
      : (dy > 1e-4 ? Math.abs(safeCeilY) / dy : 1e6);
    // Smooth superquadric room-corner blend (p = 6) avoids sharp seam creases while preserving flat floor/walls
    const invP = Math.pow(1 / tx, 6) + Math.pow(1 / tz, 6) + Math.pow(1 / ty, 6);
    const t = Math.max(1.0, Math.min(9.5, Math.pow(Math.max(invP, 1e-12), -1 / 6)));
    let py = dy * t;
    const minY = safeFloorY - 0.002;
    if (py < minY) py = minY;
    out[i3] = dx * t;
    out[i3 + 1] = py;
    out[i3 + 2] = dz * t;
  }
  return out;
}

/**
 * Displaces every vertex of the `160×80` spherical UV room shell radially using an 8-bit log-depth
 * image (`RGBA` Uint8Array/Uint8ClampedArray or 1-channel Uint8Array), clamping floor vertices
 * tightly to `y >= floorY - 0.002` so grounded 3D furniture never hovers over a sagging floor.
 */
export function displaceRoomShellByDepth(
  unitDirs,
  uvs,
  depthPixels,
  imgW,
  imgH,
  { dMinM = 1.4, dMaxM = 18.0, floorY = -1.35, channels = 4 } = {},
  outPositions = null
) {
  const nVerts = Math.floor(unitDirs.length / 3);
  const out = outPositions && outPositions.length === nVerts * 3
    ? outPositions
    : new Float32Array(nVerts * 3);
  const safeW = Math.max(1, imgW | 0);
  const safeH = Math.max(1, imgH | 0);
  const stride = Math.max(1, channels | 0);
  const minY = (Number.isFinite(floorY) ? Number(floorY) : -1.35) - 0.002;

  const samplePx = (u, v) => {
    const uc = ((u % 1) + 1) % 1;
    const vc = Math.max(0, Math.min(1, 1 - v)); // flipY equirectangular UV -> top-down image Y
    const fx = uc * (safeW - 1);
    const fy = vc * (safeH - 1);
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = (x0 + 1) % safeW;
    const y1 = Math.min(safeH - 1, y0 + 1);
    const tx = fx - x0;
    const ty = fy - y0;
    const p00 = depthPixels[(y0 * safeW + x0) * stride] ?? 128;
    const p10 = depthPixels[(y0 * safeW + x1) * stride] ?? p00;
    const p01 = depthPixels[(y1 * safeW + x0) * stride] ?? p00;
    const p11 = depthPixels[(y1 * safeW + x1) * stride] ?? p00;
    const top = p00 + (p10 - p00) * tx;
    const bot = p01 + (p11 - p01) * tx;
    return top + (bot - top) * ty;
  };

  for (let i = 0; i < nVerts; i++) {
    const i3 = i * 3;
    const i2 = i * 2;
    const dx = unitDirs[i3];
    const dy = unitDirs[i3 + 1];
    const dz = unitDirs[i3 + 2];
    const px = samplePx(uvs[i2], uvs[i2 + 1]);
    const depthM = decodeLogDepthMeters(px, dMinM, dMaxM);
    let pxW = dx * depthM;
    let pyW = dy * depthM;
    let pzW = dz * depthM;
    if (pyW < minY) {
      pyW = minY;
    }
    out[i3] = pxW;
    out[i3 + 1] = pyW;
    out[i3 + 2] = pzW;
  }
  return out;
}

export function normalizeRoomManifestEntry(roomId, raw = {}, fallback = {}, opts = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  const rawKey = String(roomId || src.id || fb.id || '').trim().toLowerCase();
  const builtInId = resolveBuiltInSpatialEnvId(rawKey);
  const id = builtInId || (isValidDynamicRoomId(rawKey) ? rawKey : normalizeSpatialEnvId(rawKey));
  const isDynamic = !builtInId && isValidDynamicRoomId(id);

  const roomVersion = String(src.version ?? src.rev ?? opts?.rev ?? opts?.version ?? fb.version ?? '').trim();
  const urlOpts = {
    assetBaseUrl: opts?.assetBaseUrl || '',
    version: roomVersion,
    token: opts?.token || '',
  };

  const floorY = Number.isFinite(Number(src.floorY ?? src.floor_y))
    ? Number(src.floorY ?? src.floor_y)
    : (fb.floorY ?? -1.35);

  const hasExplicitMeshes = Array.isArray(src.meshes);
  const hasExplicitProps = Array.isArray(src.props);
  const rawMeshes = hasExplicitMeshes
    ? src.meshes
    : ((hasExplicitProps && src.props.length > 0) ? [] : (Array.isArray(fb.meshes) ? fb.meshes : []));
  const meshes = rawMeshes
    .map((m, idx) => {
      if (!m || typeof m !== 'object') return null;
      const meshFile = m.mesh || m.meshUrl || m.mesh_url || m.file || m.url || '';
      if (!meshFile) return null;
      const texFile = m.texture || m.textureUrl || m.texture_url || m.albedo || m.albedoUrl || '';
      const normalFile = m.normal || m.normalUrl || m.normal_url || m.normalMap || '';
      const ormFile = m.orm || m.ormUrl || m.orm_url || m.ormMap || '';
      const meshVer = String(m.version ?? m.rev ?? roomVersion).trim();
      const meshUrlOpts = meshVer === roomVersion ? urlOpts : { ...urlOpts, version: meshVer };
      const pos = Array.isArray(m.pos) && m.pos.length >= 3
        ? [
          Number.isFinite(Number(m.pos[0])) ? Number(m.pos[0]) : 0,
          Number.isFinite(Number(m.pos[1])) ? Number(m.pos[1]) : floorY,
          Number.isFinite(Number(m.pos[2])) ? Number(m.pos[2]) : -1.6,
        ]
        : [
          Number.isFinite(Number(m.x)) ? Number(m.x) : 0,
          Number.isFinite(Number(m.y)) ? Number(m.y) : floorY,
          Number.isFinite(Number(m.z)) ? Number(m.z) : -1.6,
        ];
      const rawScale = Number(m.scale ?? m.scaleM ?? 1.0);
      const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1.0;
      const hasExplicitShadow =
        m.shadowRadiusM !== undefined || m.shadow_radius_m !== undefined || m.shadowRadius !== undefined;
      const rawShadow = hasExplicitShadow ? Number(m.shadowRadiusM ?? m.shadow_radius_m ?? m.shadowRadius) : 0.55;
      const shadowRadiusM = Number.isFinite(rawShadow) && rawShadow >= 0 ? rawShadow : 0.55;
      const doubleSided = Boolean(
        m.doubleSided ?? m.double_sided ?? m.twoSided ?? m.two_sided ?? false
      );
      const bakedGi = Boolean(m.bakedGi ?? m.baked_gi ?? false);
      return {
        id: String(m.id || `${id}_mesh_${idx}`),
        mesh: meshFile,
        meshUrl: resolveRoomAssetUrl(meshFile, meshUrlOpts),
        texture: texFile,
        textureUrl: resolveRoomAssetUrl(texFile, meshUrlOpts),
        normal: normalFile,
        normalUrl: resolveRoomAssetUrl(normalFile, meshUrlOpts),
        orm: ormFile,
        ormUrl: resolveRoomAssetUrl(ormFile, meshUrlOpts),
        pos,
        yawDeg: Number(m.yawDeg ?? m.yaw_deg ?? m.yaw ?? 0) || 0,
        scale,
        shadowRadiusM,
        doubleSided,
        bakedGi,
      };
    })
    .filter(Boolean);

  // Keep legacy props[] loader intact ONLY when a room manifest explicitly provides non-empty props[]
  // (or fallback has props[] when meshes[] is empty; DEFAULT_ROOMS_MANIFEST uses props: [] so no duplicate 2D cards load).
  const rawProps = hasExplicitProps
    ? src.props
    : (meshes.length > 0 ? [] : (Array.isArray(fb.props) ? fb.props : []));
  const props = rawProps.map((p, idx) => {
    const pos = Array.isArray(p?.pos) && p.pos.length >= 3
      ? [Number(p.pos[0]) || 0, Number(p.pos[1]) || 0, Number(p.pos[2]) || -1.6]
      : [Number(p?.x) || 0, Number(p?.y) || 0, Number(p?.z) || -1.6];
    const img = p?.file || p?.image || p?.url || p?.texture || p?.src || '';
    return {
      id: String(p?.id || `${id}_prop_${idx}`),
      file: img,
      image: img,
      url: resolveRoomAssetUrl(img, urlOpts),
      pos,
      widthM: Math.max(0.10, Number(p?.widthM ?? p?.width_m ?? p?.width ?? 0.6) || 0.6),
      heightM: Math.max(0.10, Number(p?.heightM ?? p?.height_m ?? p?.height ?? 1.2) || 1.2),
      yawDeg: Number(p?.yawDeg ?? p?.yaw_deg ?? p?.yaw ?? 0) || 0,
    };
  });
  const full3dArch = Boolean(src.full3dArch ?? src.full_3d_arch ?? src.skyBackdropOnly ?? fb.full3dArch ?? false);
  const hasExplicitPanoField = (
    ('erp' in src) || ('erpFile' in src) || ('vista' in src) || ('vistaFile' in src) || ('vistaUrl' in src) ||
    ('windowVista' in src) || ('pano' in src) || ('panoUrl' in src) || ('pano_url' in src) || ('image' in src)
  );
  const explicitPanoRaw = src.erp || src.erpFile || src.vista || src.vistaFile || src.vistaUrl || src.windowVista || src.pano || src.panoUrl || src.pano_url || src.image || '';
  const panoRaw = full3dArch
    ? (hasExplicitPanoField ? explicitPanoRaw : (fb.erp || fb.pano || ''))
    : (explicitPanoRaw || fb.erp || fb.pano || '');
  const depthRaw = src.depth || src.depthUrl || src.depth_url || src.depthMap || fb.depth || '';
  const resolvedPanoUrl = resolveRoomAssetUrl(panoRaw, urlOpts);
  const resolvedDepthUrl = resolveRoomAssetUrl(depthRaw, urlOpts);
  // Claude branch: optional living-environment mask (R = water, G = sky) for subtle water ripples / glints.
  // Never inherit stale fallback alive/sky assets when the manifest swaps erp/vista to a different asset!
  const panoChangedFromFallback = Boolean(explicitPanoRaw && fb.erp && explicitPanoRaw !== fb.erp);
  const hasExplicitAliveField = ('alive' in src) || ('aliveMask' in src);
  const hasExplicitSkyField = ('sky' in src) || ('skyPlate' in src);
  const aliveRaw = (hasExplicitAliveField || panoChangedFromFallback)
    ? (src.alive || src.aliveMask || '')
    : (fb.alive || '');
  const resolvedAliveUrl = aliveRaw ? resolveRoomAssetUrl(aliveRaw, urlOpts) : '';
  // Claude branch: optional living-sky plate (the ERP's sky band, non-sky filled) turned slowly inside the sky mask.
  const skyRaw = (hasExplicitSkyField || panoChangedFromFallback)
    ? (src.sky || src.skyPlate || '')
    : (fb.sky || '');
  const skyBandRaw = Array.isArray(src.skyBand) ? src.skyBand : null;
  const skyBand = (skyBandRaw && skyBandRaw.length === 2 && Number(skyBandRaw[1]) > Number(skyBandRaw[0]))
    ? [Math.max(0, Number(skyBandRaw[0])), Math.min(1, Number(skyBandRaw[1]))]
    : null;
  const resolvedSkyUrl = (skyRaw && aliveRaw && skyBand) ? resolveRoomAssetUrl(skyRaw, urlOpts) : '';
  const skyTurnsPerHour = Number.isFinite(Number(src.skyTurnsPerHour)) ? Math.max(0, Math.min(6, Number(src.skyTurnsPerHour))) : 2;
  // Claude branch: falling rain drawn inside the alive mask's B channel (the view through the window glass).
  const rainAmt = Number.isFinite(Number(src.rain)) ? Math.max(0, Math.min(1.5, Number(src.rain))) : 0;
  const snowAmt = Number.isFinite(Number(src.snow)) ? Math.max(0, Math.min(1.5, Number(src.snow))) : 0;
  const outsideInf = Boolean(src.outsideInf) && Boolean(aliveRaw);
  const rawYaw = src.yawOffsetDeg ?? src.yaw_offset_deg;
  const yawOffsetDeg = (Number.isFinite(Number(rawYaw)) && (Number(rawYaw) !== 0 || !(id === 'alpine_terrace' || id === 'sky_lounge')))
    ? Number(rawYaw)
    : (fb.yawOffsetDeg ?? 0);
  const rawSwatches = src.swatches || src.colors || src.palette || fb.swatches;
  const swatches = Array.isArray(rawSwatches) && rawSwatches.length >= 3
    ? rawSwatches.slice(0, 3).map((c) => String(c))
    : null;
  const label = String(src.label || fb.label || id);
  const shortLabel = String(src.shortLabel || src.short_label || fb.shortLabel || label);
  const enLabel = String(src.enLabel || src.en_label || fb.enLabel || id);
  return {
    id,
    label,
    shortLabel,
    enLabel,
    version: roomVersion,
    swatches,
    isDynamic,
    erp: panoRaw,
    erpUrl: resolvedPanoUrl,
    pano: panoRaw,
    panoUrl: resolvedPanoUrl,
    depth: depthRaw,
    depthUrl: resolvedDepthUrl,
    alive: aliveRaw || null,
    aliveUrl: resolvedAliveUrl || null,
    sky: skyRaw || null,
    skyUrl: resolvedSkyUrl || null,
    skyBand,
    skyTurnsPerHour,
    rainAmt,
    snowAmt,
    outsideInf,
    full3dArch,
    dMinM: Math.max(0.35, Number(src.dMinM ?? src.d_min_m ?? src.depthMinM ?? fb.dMinM ?? 1.15) || 1.15),
    dMaxM: Math.max(2.0, Number(src.dMaxM ?? src.d_max_m ?? src.depthMaxM ?? fb.dMaxM ?? 28.0) || 28.0),
    floorY,
    ceilY: Number.isFinite(Number(src.ceilY ?? src.ceil_y)) ? Number(src.ceilY ?? src.ceil_y) : (fb.ceilY ?? 2.2),
    rx: Number.isFinite(Number(src.rx)) ? Number(src.rx) : (fb.rx ?? 4.0),
    rz: Number.isFinite(Number(src.rz)) ? Number(src.rz) : (fb.rz ?? 4.8),
    yawOffsetDeg,
    exposure: Number.isFinite(Number(src.exposure)) ? Number(src.exposure) : (fb.exposure ?? 0.98),
    fallbackTheme: Number.isFinite(Number(src.fallbackTheme)) ? Number(src.fallbackTheme) : (fb.fallbackTheme ?? 0),
    roomBox: (src.roomBox && typeof src.roomBox === 'object') ? src.roomBox : (fb.roomBox || null),
    roomMetrics: (src.roomMetrics && typeof src.roomMetrics === 'object') ? src.roomMetrics : (fb.roomMetrics || null),
    lighting: (src.lighting && typeof src.lighting === 'object') ? src.lighting : (fb.lighting || null),
    defaultPlacement: (src.defaultPlacement && typeof src.defaultPlacement === 'object') ? src.defaultPlacement : (fb.defaultPlacement || null),
    meshes,
    props,
  };
}

/**
 * Builds an exact 6-plane inward-facing architectural room box mesh (24 vertices, 12 triangles)
 * for Manhattan indoor rooms (`roomBox: { front, back, left, right, floorY, ceilY, yawDeg }`).
 * Combined with per-fragment seamless equirectangular sampling (`textureGrad`), every flat wall,
 * molding, sliding doorframe, floor tile, and ocean horizon stays 100% projectively straight
 * from ANY custom 6DoF coordinate inside the room with ZERO 8-bit quantization water-ripples!
 */
export function buildAnalyticalRoomBoxGeometry(roomBox) {
  const f = Math.max(0.75, Number(roomBox?.front) || 2.4);
  const b = Math.max(0.75, Number(roomBox?.back) || 1.4);
  const l = Math.max(0.75, Number(roomBox?.left) || 2.0);
  const r = Math.max(0.75, Number(roomBox?.right) || 2.0);
  const y0 = Number.isFinite(Number(roomBox?.floorY)) ? Number(roomBox.floorY) : -1.35;
  const y1 = Number.isFinite(Number(roomBox?.ceilY)) ? Number(roomBox.ceilY) : 1.50;
  const yawRad = ((Number(roomBox?.yawDeg) || 0) * Math.PI) / 180;
  const cosY = Math.cos(yawRad);
  const sinY = Math.sin(yawRad);

  const rawPoly = Array.isArray(roomBox?.polygon)
    ? roomBox.polygon
      .filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
      .map((p) => [Number(p[0]), Number(p[1])])
    : null;

  if (rawPoly && rawPoly.length >= 4) {
    // Ensure CW ordering in (x,z) around origin (signedArea > 0) so all walls, floor, and ceiling face INWARD!
    let signedArea2 = 0;
    for (let i = 0; i < rawPoly.length; i++) {
      const a = rawPoly[i];
      const bn = rawPoly[(i + 1) % rawPoly.length];
      signedArea2 += a[0] * bn[1] - bn[0] * a[1];
    }
    const poly = signedArea2 >= 0 ? rawPoly : [...rawPoly].reverse();
    const n = poly.length;
    const rotXz = (x, z) => [x * cosY + z * sinY, -x * sinY + z * cosY];
    const worldPts = poly.map(([x, z]) => rotXz(x, z));

    // N vertical wall quads (4*N verts) + floor fan (N+1 verts) + ceiling fan (N+1 verts)
    const vertCount = 4 * n + 2 * (n + 1);
    const positions = new Float32Array(vertCount * 3);
    const uvs = new Float32Array(vertCount * 2);
    const indices = new Uint16Array(12 * n);
    let vp = 0;
    let ip = 0;

    // 1. Vertical walls (inward-facing CCW from inside room)
    for (let i = 0; i < n; i++) {
      const [x0, z0] = worldPts[i];
      const [x1, z1] = worldPts[(i + 1) % n];
      const base = vp;
      positions.set([x0, y0, z0, x1, y0, z1, x1, y1, z1, x0, y1, z0], vp * 3);
      vp += 4;
      indices.set([base, base + 1, base + 2, base, base + 2, base + 3], ip);
      ip += 6;
    }

    // 2. Flat floor polygon fan around capture origin (0, y0, 0), facing +Y (inward)
    const floorCenter = vp;
    positions.set([0, y0, 0], vp * 3);
    vp += 1;
    const floorRingStart = vp;
    for (let i = 0; i < n; i++) {
      positions.set([worldPts[i][0], y0, worldPts[i][1]], vp * 3);
      vp += 1;
    }
    for (let i = 0; i < n; i++) {
      const i0 = floorRingStart + i;
      const i1 = floorRingStart + ((i + 1) % n);
      indices.set([floorCenter, i1, i0], ip);
      ip += 3;
    }

    // 3. Flat ceiling polygon fan around capture origin (0, y1, 0), facing -Y (inward)
    const ceilCenter = vp;
    positions.set([0, y1, 0], vp * 3);
    vp += 1;
    const ceilRingStart = vp;
    for (let i = 0; i < n; i++) {
      positions.set([worldPts[i][0], y1, worldPts[i][1]], vp * 3);
      vp += 1;
    }
    for (let i = 0; i < n; i++) {
      const i0 = ceilRingStart + i;
      const i1 = ceilRingStart + ((i + 1) % n);
      indices.set([ceilCenter, i0, i1], ip);
      ip += 3;
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geom.setIndex(new THREE.BufferAttribute(indices, 1));
    geom.computeBoundingSphere();
    return geom;
  }

  // 6 inward-facing flat quads (CCW winding as seen from inside the room [0,0,0])
  const rawPositions = [
    // Front wall (z = -f, facing +Z)
    -l, y0, -f,   r, y0, -f,   r, y1, -f,  -l, y1, -f,
    // Back wall (z = +b, facing -Z)
     r, y0,  b,  -l, y0,  b,  -l, y1,  b,   r, y1,  b,
    // Left wall (x = -l, facing +X)
    -l, y0,  b,  -l, y0, -f,  -l, y1, -f,  -l, y1,  b,
    // Right wall (x = +r, facing -X)
     r, y0, -f,   r, y0,  b,   r, y1,  b,   r, y1, -f,
    // Floor (y = y0, facing +Y)
    -l, y0,  b,   r, y0,  b,   r, y0, -f,  -l, y0, -f,
    // Ceiling (y = y1, facing -Y)
    -l, y1, -f,   r, y1, -f,   r, y1,  b,  -l, y1,  b,
  ];
  const positions = new Float32Array(rawPositions.length);
  for (let i = 0; i < rawPositions.length; i += 3) {
    const x = rawPositions[i];
    const y = rawPositions[i + 1];
    const z = rawPositions[i + 2];
    positions[i] = x * cosY + z * sinY;
    positions[i + 1] = y;
    positions[i + 2] = -x * sinY + z * cosY;
  }
  const uvs = new Float32Array(24 * 2);
  const indices = new Uint16Array([
     0,  1,  2,   0,  2,  3,
     4,  5,  6,   4,  6,  7,
     8,  9, 10,   8, 10, 11,
    12, 13, 14,  12, 14, 15,
    16, 17, 18,  16, 18, 19,
    20, 21, 22,  20, 22, 23,
  ]);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  geom.computeBoundingSphere();
  return geom;
}

function extractManifestRoomPairs(manifest) {
  const pairs = [];
  if (!manifest || typeof manifest !== 'object') return pairs;
  const rawRooms = manifest.rooms;
  if (Array.isArray(rawRooms)) {
    for (const item of rawRooms) {
      if (item && typeof item === 'object' && item.id) {
        pairs.push([item.id, item]);
      }
    }
  } else if (rawRooms && typeof rawRooms === 'object') {
    for (const [k, v] of Object.entries(rawRooms)) {
      if (v && typeof v === 'object') {
        pairs.push([k, v]);
      }
    }
  }
  return pairs;
}

/**
 * Registers dynamic online rooms (and updates built-in room overrides) from a `rooms_manifest.json`
 * payload against its resolved `assetBaseUrl`, enabling zero-rebuild / zero-OTA online room discovery.
 */
export function registerDynamicRoomsFromManifest(manifest, assetBaseUrl = '', opts = {}) {
  if (!manifest || typeof manifest !== 'object') {
    return {
      ok: false,
      rev: '',
      assetBaseUrl: normalizeAssetBaseUrl(assetBaseUrl),
      roomIds: [],
      dynamicRoomIds: Array.from(_dynamicRooms.keys()),
      entries: new Map(),
      catalog: getSpatialEnvCatalog(),
    };
  }
  const hasExplicitBase = Boolean(assetBaseUrl && String(assetBaseUrl).trim());
  const resolvedBase = hasExplicitBase ? normalizeAssetBaseUrl(assetBaseUrl) : ASSETS_BASE_URL;
  const manifestRev = String(opts?.rev ?? opts?.version ?? manifest.rev ?? manifest.version ?? '').trim();
  const token = String(opts?.token ?? '').trim();
  const merge = Boolean(opts?.merge);

  if (!merge) {
    const preservedLocalScans = [];
    for (const [k, v] of _dynamicRooms.entries()) {
      if (v && v.isLocalScan) preservedLocalScans.push([k, v]);
    }
    _dynamicRooms.clear();
    for (const [k, v] of preservedLocalScans) {
      _dynamicRooms.set(k, v);
    }
    _builtInRoomOverrides.clear();
  }

  const pairs = extractManifestRoomPairs(manifest);
  const entries = new Map();

  for (const [rawId, rawEntry] of pairs) {
    const rawKey = String(rawId || rawEntry?.id || '').trim().toLowerCase();
    if (!rawKey) continue;
    const builtInId = resolveBuiltInSpatialEnvId(rawKey);
    // Ignore procedural built-in IDs in rooms_manifest.json so they remain procedural
    if (builtInId && !REAL_6DOF_ROOM_IDS.includes(builtInId)) continue;
    if (!builtInId && !isValidDynamicRoomId(rawKey)) continue;

    const targetId = builtInId || rawKey;
    const fb = builtInId ? (DEFAULT_ROOMS_MANIFEST.rooms[builtInId] || {}) : {};
    const normEntry = normalizeRoomManifestEntry(targetId, rawEntry, fb, {
      assetBaseUrl: hasExplicitBase ? resolvedBase : '',
      rev: manifestRev,
      token,
    });
    entries.set(targetId, normEntry);

    if (builtInId) {
      const staticItem = BUILTIN_ENV_CATALOG_MAP.get(builtInId);
      _builtInRoomOverrides.set(builtInId, {
        label: rawEntry?.label ? String(rawEntry.label) : (staticItem?.label || normEntry.label),
        shortLabel: rawEntry?.shortLabel || rawEntry?.short_label
          ? String(rawEntry.shortLabel || rawEntry.short_label)
          : (staticItem?.label || normEntry.shortLabel),
        enLabel: rawEntry?.enLabel || rawEntry?.en_label
          ? String(rawEntry.enLabel || rawEntry.en_label)
          : (staticItem?.enLabel || normEntry.enLabel),
        swatches: normEntry.swatches,
        version: normEntry.version,
        entry: normEntry,
      });
    } else {
      _dynamicRooms.set(targetId, {
        id: targetId,
        label: normEntry.label,
        shortLabel: normEntry.shortLabel,
        enLabel: normEntry.enLabel,
        swatches: normEntry.swatches,
        version: normEntry.version,
        isRealRoom: true,
        isDynamic: true,
        entry: normEntry,
      });
    }
  }

  _latestManifestMeta = {
    rev: manifestRev,
    assetBaseUrl: resolvedBase,
    token,
    source: String(opts?.source || (hasExplicitBase ? 'remote' : 'bundled')),
  };

  return {
    ok: entries.size > 0,
    rev: manifestRev,
    assetBaseUrl: resolvedBase,
    roomIds: Array.from(entries.keys()),
    dynamicRoomIds: Array.from(_dynamicRooms.keys()),
    entries,
    catalog: getSpatialEnvCatalog(),
  };
}

/**
 * Registers or updates local device-sandboxed user-scanned 6DoF rooms (never cleared by remote manifest refresh).
 */
export function registerLocalScannedRooms(scannedRooms = []) {
  const list = Array.isArray(scannedRooms) ? scannedRooms : [scannedRooms];
  const registeredIds = [];
  for (const rawEntry of list) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const rawKey = String(rawEntry.id || '').trim().toLowerCase();
    if (!rawKey || resolveBuiltInSpatialEnvId(rawKey) || !isValidDynamicRoomId(rawKey)) continue;
    const normEntry = normalizeRoomManifestEntry(rawKey, rawEntry, {}, {});
    _dynamicRooms.set(rawKey, {
      id: rawKey,
      label: normEntry.label,
      shortLabel: normEntry.shortLabel,
      enLabel: normEntry.enLabel,
      swatches: normEntry.swatches,
      version: normEntry.version,
      isRealRoom: true,
      isDynamic: true,
      isLocalScan: true,
      entry: normEntry,
    });
    registeredIds.push(rawKey);
  }
  return {
    ok: registeredIds.length > 0,
    registeredIds,
    catalog: getSpatialEnvCatalog(),
  };
}

export function removeLocalScannedRoom(roomId) {
  const key = String(roomId || '').trim().toLowerCase();
  if (!key) return false;
  const existing = _dynamicRooms.get(key);
  if (!existing || !existing.isLocalScan) return false;
  return _dynamicRooms.delete(key);
}

/**
 * Online-first rooms manifest fetcher (LAN or Oracle Cloud) with `?rev=<timestamp>` cache-buster
 * & `?k=<token>` auth support, falling back cleanly to bundled `./assets/rooms_manifest.json` offline.
 */
export async function refreshRoomsManifest({
  serverBaseUrl = '',
  token = '',
  force = true,
  timeoutMs = 5000,
  fetchImpl = null,
  onCatalogUpdated = null,
} = {}) {
  const fetcher = typeof fetchImpl === 'function'
    ? fetchImpl
    : (typeof fetch === 'function' ? fetch : null);
  const cleanServer = String(serverBaseUrl || '').trim().replace(/\/+$/, '');
  const cleanToken = String(token || '').trim();
  const candidates = [];

  if (cleanServer && /^https?:\/\//i.test(cleanServer)) {
    const remoteAssetBase = `${cleanServer}/spatial/micro6dof/assets/`;
    try {
      const u = new URL('rooms_manifest.json', remoteAssetBase);
      if (force) u.searchParams.set('rev', String(Date.now()));
      if (cleanToken) u.searchParams.set('k', cleanToken);
      candidates.push({
        url: u.href,
        assetBaseUrl: remoteAssetBase,
        token: cleanToken,
        source: 'remote',
      });
    } catch (_) {}
  }

  // Bundled / same-origin fallback (or primary when serverBaseUrl is empty)
  try {
    const localBase = ASSETS_BASE_URL;
    const localUrl = new URL('rooms_manifest.json', localBase);
    const isHttpLocal = /^https?:$/i.test(localUrl.protocol);
    if (!candidates.length && isHttpLocal) {
      if (force) localUrl.searchParams.set('rev', String(Date.now()));
      if (cleanToken) localUrl.searchParams.set('k', cleanToken);
    }
    const alreadySame = candidates.some(
      (c) => c.assetBaseUrl.replace(/\/+$/, '') === localBase.replace(/\/+$/, '')
    );
    if (!alreadySame) {
      candidates.push({
        url: localUrl.href,
        assetBaseUrl: isHttpLocal && cleanServer ? localBase : '',
        token: candidates.length ? '' : cleanToken,
        source: candidates.length ? 'bundled' : (isHttpLocal ? 'local' : 'bundled'),
      });
    }
  } catch (_) {}

  if (!fetcher || candidates.length === 0) {
    const catalog = getSpatialEnvCatalog();
    if (typeof onCatalogUpdated === 'function') {
      try { onCatalogUpdated(catalog, { source: 'fallback', rev: _latestManifestMeta.rev, assetBaseUrl: ASSETS_BASE_URL }); } catch (_) {}
    }
    return {
      ok: false,
      source: 'fallback',
      manifestUrl: '',
      assetBaseUrl: ASSETS_BASE_URL,
      token: '',
      rev: _latestManifestMeta.rev,
      manifest: null,
      entries: new Map(),
      roomIds: [],
      dynamicRoomIds: Array.from(_dynamicRooms.keys()),
      catalog,
    };
  }

  for (const cand of candidates) {
    let timer = null;
    let ac = null;
    try {
      const fetchOpts = { cache: force ? 'no-store' : 'no-cache' };
      if (typeof AbortController !== 'undefined' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        ac = new AbortController();
        fetchOpts.signal = ac.signal;
        timer = setTimeout(() => { try { ac.abort(); } catch (_) {} }, timeoutMs);
      }
      const res = await fetcher(cand.url, fetchOpts);
      if (timer) clearTimeout(timer);
      if (!res || !res.ok) continue;
      const json = await res.json();
      if (!json || typeof json !== 'object' || !json.rooms) continue;

      const reg = registerDynamicRoomsFromManifest(json, cand.assetBaseUrl, {
        token: cand.token,
        source: cand.source,
      });
      const result = {
        ok: reg.ok,
        source: cand.source,
        manifestUrl: cand.url,
        assetBaseUrl: reg.assetBaseUrl,
        token: cand.token,
        rev: reg.rev,
        manifest: json,
        entries: reg.entries,
        roomIds: reg.roomIds,
        dynamicRoomIds: reg.dynamicRoomIds,
        catalog: reg.catalog,
      };
      if (typeof onCatalogUpdated === 'function') {
        try { onCatalogUpdated(result.catalog, result); } catch (_) {}
      }
      return result;
    } catch (_) {
      if (timer) clearTimeout(timer);
      // Try next fallback candidate cleanly
    }
  }

  const catalog = getSpatialEnvCatalog();
  if (typeof onCatalogUpdated === 'function') {
    try { onCatalogUpdated(catalog, { source: 'fallback', rev: _latestManifestMeta.rev, assetBaseUrl: ASSETS_BASE_URL }); } catch (_) {}
  }
  return {
    ok: false,
    source: 'fallback',
    manifestUrl: '',
    assetBaseUrl: ASSETS_BASE_URL,
    token: '',
    rev: _latestManifestMeta.rev,
    manifest: null,
    entries: new Map(),
    roomIds: [],
    dynamicRoomIds: Array.from(_dynamicRooms.keys()),
    catalog,
  };
}

// True 6DoF Depth-Displaced 3D Room Shell Shader (world-centered at [0,0,0], instant sunlit room fallback before JPG decodes)
const PANO_SKY_VS = `
precision highp float;
out vec2 vUv;
out vec3 vDir;
out vec3 vWorldPos;
void main() {
  vUv = uv;
  vDir = normalize(position);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const PANO_SKY_FS = `
precision highp float;
in vec2 vUv;
in vec3 vDir;
in vec3 vWorldPos;
uniform sampler2D uPanoTex;
uniform int uTexReady;
uniform float uExposure;
uniform int uFallbackTheme; // 0 = alpine sunlit, 1 = lakeview warm daylight, 2 = cozy_pink_bedroom, 3 = seaside_villa_suite
uniform float uHdrActive;
uniform float uRoomHdrPeak;
uniform vec3 uVideoTint;
uniform float uVideoLuma;
uniform float uUserBright;
uniform vec3 uWinCenterW;
uniform float uScRgbOutput;
uniform float uUseAnalyticalErp;
uniform float uCenterOffset;
uniform vec4 uAirWallPos; // xyz = nearest point on approached real wall, w = soft intensity [0..1]
uniform sampler2D uAliveTex; // Claude branch: R = water, G = sky (living-environment mask)
uniform float uHasAlive;
uniform float uAliveTime;
uniform sampler2D uSkyTex; // Claude branch: living-sky plate = ERP rows uSkyBand.x..y with non-sky filled
uniform float uHasSky;
uniform vec3 uSkyBand; // (top row fraction, bottom row fraction, rotation phase 0..1)
uniform float uRainAmt; // Claude branch: falling rain strength inside the alive B (window glass) mask
uniform float uSnowAmt; // Claude branch: falling snow strength inside the alive B (window glass) mask
uniform float uOutsideInf; // Claude branch: 1 = sample the alive B (window) view at infinity
uniform float uFull3dSkyOnly; // Full-3D architectural room: 1 = infinite view-ray exterior sky dome (depthWrite=false)
out vec4 outColor;

vec3 srgbToLinear(vec3 c) {
  vec3 cc = clamp(c, 0.0, 1.0);
  vec3 lo = cc / 12.92;
  vec3 hi = pow(max((cc + 0.055) / 1.055, vec3(1e-6)), vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), cc));
}

vec3 linearToSrgb(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(1e-6)), vec3(1.0 / 2.4)) - 0.055;
  return clamp(mix(lo, hi, step(vec3(0.0031308), c)), 0.0, 1.0);
}

vec3 srgbToLinearMesh(vec3 c) {
  vec3 cc = clamp(c, 0.0, 1.0);
  vec3 lo = cc / 12.92;
  vec3 hi = pow(max((cc + 0.055) / 1.055, vec3(1e-6)), vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), cc));
}

vec3 linearToSrgbMesh(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(1e-6)), vec3(1.0 / 2.4)) - 0.055;
  return clamp(mix(lo, hi, step(vec3(0.0031308), c)), 0.0, 1.0);
}

vec3 softShoulderSdrMesh(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  if (y <= 0.82) return clamp(c, 0.0, 1.0);
  float head = 0.18;
  float yOut = 0.82 + head * ((y - 0.82) / ((y - 0.82) + head));
  return clamp(c * (yOut / max(y, 1e-6)), 0.0, 1.0);
}

vec3 linearToSrgbExtended(vec3 lin) {
  vec3 sgn = sign(lin);
  vec3 a = abs(lin);
  vec3 lo = a * 12.92;
  vec3 hi = 1.055 * pow(max(a, vec3(1e-6)), vec3(1.0 / 2.4)) - 0.055;
  return sgn * mix(lo, hi, step(vec3(0.0031308), a));
}

vec3 softShoulderSdr(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  if (y <= 0.82) return clamp(c, 0.0, 1.0);
  float head = 0.18;
  float yOut = 0.82 + head * ((y - 0.82) / ((y - 0.82) + head));
  return clamp(c * (yOut / max(y, 1e-6)), 0.0, 1.0);
}

vec3 applyRoomHdrHarmony(vec3 baseSrgb) {
  vec3 lin = srgbToLinear(baseSrgb);
  float preDimLuma = dot(lin, vec3(0.2126, 0.7152, 0.0722));
  float expAdapt = uHdrActive > 0.5
    ? (uExposure * mix(0.84, 1.06, smoothstep(0.08, 0.45, uVideoLuma)) * pow(2.0, clamp(uUserBright, -0.35, 0.35) * 0.35))
    : uExposure;
  lin *= expAdapt;
  vec3 safeTint = dot(uVideoTint, uVideoTint) < 0.01 ? vec3(1.0) : clamp(uVideoTint, vec3(0.84), vec3(1.18));
  vec3 wbTint = mix(vec3(1.0), safeTint, uHdrActive > 0.5 ? 0.22 : 0.08);
  lin *= wbTint;
  float dist = length(vWorldPos - uWinCenterW);
  if (uFull3dSkyOnly < 0.5) {
    vec3 bounce = safeTint * clamp(uVideoLuma, 0.0, 0.85) * 0.14 * exp(-(dist * dist) / 3.2) * (0.4 + 0.6 * uHdrActive);
    lin += bounce;
  }
  if (uRoomHdrPeak > 1.02) {
    float y = dot(lin, vec3(0.2126, 0.7152, 0.0722));
    float hiT = smoothstep(0.58, 1.0, max(preDimLuma, y));
    lin *= 1.0 + (uRoomHdrPeak - 1.0) * hiT * hiT * 0.92;
  }
  if (uScRgbOutput > 0.5) {
    return linearToSrgbExtended(lin);
  }
  return linearToSrgb(softShoulderSdr(lin));
}

// Claude branch + v2.3.47 living window scenery (shared by analytical ERP and depth-shell paths).
// Water (alive R): multi-band rolling coastal swell + capillary shimmer + dancing sunlit water glints (<0.15ms GPU).
vec2 aliveWaterUv(vec2 uv, float w, out float glint) {
  glint = 0.0;
  if (w <= 0.02) return uv;
  float t = uAliveTime;
  float swell = sin(t * 0.85 + uv.y * 170.0 + sin(uv.x * 92.0 - t * 0.36) * 1.8);
  float r1 = sin(t * 1.32 + uv.y * 580.0 + uv.x * 110.0 + sin(uv.x * 290.0 + t * 0.62) * 1.6);
  float r2 = cos(t * 1.65 + uv.x * 760.0 + uv.y * 220.0 - t * 0.34);
  float spark = max(0.0, r1 * r2);
  spark = spark * spark * spark;
  glint = w * (0.42 * r1 * r2 + 0.35 * swell + 1.15 * spark);
  return uv + w * vec2(0.00022 * r2 + 0.00020 * swell, 0.00038 * r1 + 0.00030 * swell);
}
// Gentle outdoor foliage / palm breeze sway on Full-3D exterior vistas (alive B when rain==0 & snow==0).
vec2 aliveBreezeUv(vec2 uv, float bw, out float sunPulse) {
  sunPulse = 0.0;
  if (uFull3dSkyOnly < 0.5 || uRainAmt > 0.001 || uSnowAmt > 0.001 || bw <= 0.02) return uv;
  float t = uAliveTime;
  float sway = sin(t * 0.95 + uv.y * 64.0 + uv.x * 96.0) * 0.65 + cos(t * 0.58 - uv.x * 48.0) * 0.35;
  sunPulse = bw * sin(t * 0.65 + uv.x * 36.0 + uv.y * 24.0) * 0.65;
  return uv + bw * vec2(0.00068 * sway, 0.00022 * sway);
}
// Sky (alive G): the sky plate turns slowly around the zenith and shows only inside the eroded sky mask, so ridges,
// roofs and window frames never move. uv = ERP uv (v = 1 at the zenith).
vec3 aliveSkyMix(vec3 base, vec2 uv, float sw, vec2 dx, vec2 dy) {
  if (uHasSky < 0.5 || sw <= 0.01) return base;
  float span = max(uSkyBand.y - uSkyBand.x, 1e-4);
  float pv = ((1.0 - uv.y) - uSkyBand.x) / span;
  if (pv <= 0.0 || pv >= 1.0) return base;
  float bandFade = smoothstep(0.0, 0.025, pv) * (1.0 - smoothstep(0.955, 1.0, pv));
  vec2 suv = vec2(fract(uv.x - uSkyBand.z), 1.0 - pv);
  vec3 sky = textureGrad(uSkyTex, suv, vec2(dx.x, dx.y / span), vec2(dy.x, dy.y / span)).rgb;
  return mix(base, sky, sw * bandFade);
}
// Rain (alive B): thin streaks falling outside the window, one random phase/speed per column, two depth layers,
// slight wind slant; they only lighten the view a little, like backlit rain against an overcast sky.
float aliveRainLayer(vec2 uv, float cols, float period, float speed, float t, float seed, float halfW) {
  float rows = 1.0 - uv.y;
  float x = uv.x * cols + rows * cols * 0.012;
  float ci = floor(x);
  // Hoskins hash (multiply/fract only): cheaper than sin() on mobile GPUs.
  vec2 h = fract(vec2(ci * 0.1031, ci * 0.1030 + seed * 0.0973));
  h += dot(h, h.yx + 33.33);
  float r1 = fract((h.x + h.y) * h.x);
  float r2 = fract((h.x + h.y) * h.y);
  float seg = fract(rows / period - t * speed * (0.75 + 0.5 * r2) - r1 * 9.0);
  float streak = smoothstep(0.0, 0.06, seg) * (1.0 - smoothstep(0.06, 0.5, seg));
  float line = 1.0 - smoothstep(halfW * 0.4, halfW, abs(fract(x) - 0.5));
  return streak * line * step(0.5, r2);
}
vec3 aliveRainMix(vec3 base, vec2 uv, float rw) {
  if (uRainAmt <= 0.001 || rw <= 0.01) return base;
  float t = uAliveTime;
  float far = aliveRainLayer(uv, 1400.0, 0.045, 7.0, t, 1.0, 0.2);
  float near = aliveRainLayer(uv, 700.0, 0.08, 9.5, t, 2.0, 0.26);
  float k = rw * uRainAmt * (0.10 * far + 0.20 * near);
  return base + (vec3(0.93, 0.96, 1.0) - base) * k;
}

// Snow (alive B): soft flakes drifting down outside the window, at most one per cell of a grid in ERP space, two depth
// layers, a slow sideways sway (triangle wave, no sin) and a little twinkle of size; hash only, cheap on mobile GPUs.
float aliveSnowLayer(vec2 uv, float cols, float speed, float t, float seed, float size) {
  vec2 p = vec2(uv.x * cols, (1.0 - uv.y) * cols * 0.5);
  p.y -= t * speed;
  float sway = abs(fract(p.y * 0.07 + seed * 0.37) - 0.5) * 4.0 - 1.0;
  p.x += sway * 0.55;
  vec2 ci = floor(p);
  vec2 f = fract(p) - 0.5;
  vec2 h = fract(vec2(ci.x * 0.1031 + ci.y * 0.1137, ci.x * 0.1030 + ci.y * 0.0973 + seed * 0.0973));
  h += dot(h, h.yx + 33.33);
  vec2 off = fract((h.xx + h.yx) * h.xy) - 0.5;
  float present = step(0.5, fract((h.x + h.y) * 7.13));
  float r = size * (0.7 + 0.6 * fract(h.y * 13.7));
  float d = length(f - off * 0.6);
  return present * (1.0 - smoothstep(r * 0.35, r, d));
}
vec3 aliveSnowMix(vec3 base, vec2 uv, float w) {
  if (uSnowAmt <= 0.001 || w <= 0.01) return base;
  float t = uAliveTime;
  float far = aliveSnowLayer(uv, 900.0, 2.6, t, 1.0, 0.2);
  float near = aliveSnowLayer(uv, 360.0, 1.9, t, 2.0, 0.24);
  float k = w * uSnowAmt * clamp(0.45 * far + 0.8 * near, 0.0, 1.0);
  return base + (vec3(0.97, 0.98, 1.0) - base) * k;
}

void main() {
  vec3 baseSrgb;
  if (uTexReady == 1) {
    if (uUseAnalyticalErp > 0.5) {
      vec3 d = uFull3dSkyOnly > 0.5 ? normalize(vWorldPos - cameraPosition) : normalize(vWorldPos);
      float uRaw = atan(d.x, -d.z) / 6.28318530718 + uCenterOffset;
      float u1 = fract(uRaw);
      float u2 = fract(uRaw + 0.5);
      float vErp = clamp(1.0 - acos(clamp(d.y, -1.0, 1.0)) / 3.14159265359, 0.001, 0.999);
      vec2 ddx1 = vec2(dFdx(u1), dFdx(vErp));
      vec2 ddx2 = vec2(dFdx(u2), dFdx(vErp));
      vec2 ddy1 = vec2(dFdy(u1), dFdy(vErp));
      vec2 ddy2 = vec2(dFdy(u2), dFdy(vErp));
      vec2 ddx = (abs(ddx1.x) < abs(ddx2.x)) ? ddx1 : ddx2;
      vec2 ddy = (abs(ddy1.x) < abs(ddy2.x)) ? ddy1 : ddy2;
      // Keep base ERP scenery on the single continuous analytical room-box UV (u1, vErp):
      // never snap discontinuously between eye-ray (u1I, vI) and wall-ray (u1, vErp) on single-ERP rooms,
      // which previously exposed dual-layer overlapping trees & duplicate window mullions when moving camera!
      // Instead, apply eye-ray infinite depth parallax strictly to procedural exterior rain/snow layers
      // (which are mathematically seamless across 360 deg with zero window-edge fold or overlap).
      vec2 weatherUv = vec2(u1, vErp);
      if (uFull3dSkyOnly < 0.5 && uOutsideInf > 0.5 && uHasAlive > 0.5) {
        vec3 rdI = normalize(vWorldPos - cameraPosition);
        float uRawI = atan(rdI.x, -rdI.z) / 6.28318530718 + uCenterOffset;
        float u1I = fract(uRawI);
        float vI = clamp(1.0 - acos(clamp(rdI.y, -1.0, 1.0)) / 3.14159265359, 0.001, 0.999);
        weatherUv = vec2(u1I, vI);
      }
      vec3 aliveM = (uHasAlive > 0.5) ? texture(uAliveTex, vec2(u1, vErp)).rgb : vec3(0.0); // R water, G sky, B window/breeze
      float aliveGlint = 0.0;
      float breezePulse = 0.0;
      vec2 uvErp = aliveWaterUv(vec2(u1, vErp), aliveM.r, aliveGlint);
      uvErp = aliveBreezeUv(uvErp, aliveM.b, breezePulse);
      baseSrgb = textureGrad(uPanoTex, uvErp, ddx, ddy).rgb;
      baseSrgb *= 1.0 + 0.085 * aliveGlint * smoothstep(0.28, 0.84, dot(baseSrgb, vec3(0.333))) + 0.036 * breezePulse;
      baseSrgb = aliveSkyMix(baseSrgb, vec2(u1, vErp), aliveM.g, ddx, ddy);
      baseSrgb = aliveRainMix(baseSrgb, weatherUv, aliveM.b);
      baseSrgb = aliveSnowMix(baseSrgb, weatherUv, aliveM.b);
    } else {
      // Depth-shell rooms (outdoor decks): same living water / sky, sampled with the shell's ERP uv.
      vec2 shellDx = dFdx(vUv);
      vec2 shellDy = dFdy(vUv);
      vec3 shellM = (uHasAlive > 0.5) ? texture(uAliveTex, vUv).rgb : vec3(0.0); // R water, G sky, B rain
      float shellGlint = 0.0;
      vec2 uvShell = aliveWaterUv(vUv, shellM.r, shellGlint);
      baseSrgb = textureGrad(uPanoTex, uvShell, shellDx, shellDy).rgb;
      baseSrgb *= 1.0 + 0.085 * shellGlint * smoothstep(0.28, 0.84, dot(baseSrgb, vec3(0.333)));
      baseSrgb = aliveSkyMix(baseSrgb, vUv, shellM.g, shellDx, shellDy);
      baseSrgb = aliveRainMix(baseSrgb, vUv, shellM.b);
      baseSrgb = aliveSnowMix(baseSrgb, vUv, shellM.b);
    }
  } else {
    vec3 d = normalize(vDir);
    float h = clamp(d.y, -1.0, 1.0);
    if (uFallbackTheme == 2) {
      // Cozy Pink Bedroom warm daylight architectural gradient (blush plaster walls, cream ceiling, soft oak floor)
      vec3 ceilCol = vec3(0.95, 0.90, 0.89);
      vec3 wallCol = vec3(0.92, 0.78, 0.80);
      vec3 wainscot = vec3(0.84, 0.68, 0.71);
      vec3 floorCol = vec3(0.68, 0.55, 0.46);
      float wallSun = 0.92 + 0.12 * clamp(-d.z * 0.6 + d.x * 0.4, -0.5, 0.8);
      vec3 col = h >= 0.34
        ? mix(wallCol, ceilCol, smoothstep(0.34, 0.68, h))
        : (h >= -0.22
            ? mix(wainscot, wallCol, smoothstep(-0.22, 0.25, h)) * wallSun
            : mix(wainscot * 0.82, floorCol, smoothstep(-0.22, -0.42, h)));
      // Subtle 6DoF spatial paneling rhythm along walls/floor so 6DoF parallax is immediately readable offline
      float plank = 0.97 + 0.03 * sin(vWorldPos.x * 12.0) * sin(vWorldPos.z * 12.0);
      baseSrgb = clamp(col * plank, 0.0, 1.0);
    } else if (uFallbackTheme == 3) {
      // Seaside Villa Suite airy sunlit white plaster + turquoise ocean horizon + warm travertine floor
      vec3 skyCol = vec3(0.32, 0.62, 0.88);
      vec3 seaCol = vec3(0.14, 0.56, 0.74);
      vec3 horizonCol = vec3(0.84, 0.92, 0.96);
      vec3 travertine = vec3(0.82, 0.76, 0.66);
      vec3 plaster = vec3(0.93, 0.91, 0.87);
      float oceanMask = smoothstep(0.25, 0.75, -d.z);
      vec3 upper = mix(plaster, mix(horizonCol, skyCol, smoothstep(0.02, 0.55, h)), oceanMask);
      vec3 lower = h > -0.22
        ? mix(plaster * 0.90, mix(horizonCol, seaCol, smoothstep(0.0, -0.18, h)), oceanMask)
        : mix(travertine * 0.92, travertine * 0.78, smoothstep(-0.22, -0.65, h));
      vec3 col = h >= 0.0 ? upper : lower;
      float tile = 0.97 + 0.03 * cos(vWorldPos.x * 6.0) * cos(vWorldPos.z * 6.0);
      baseSrgb = clamp(col * tile, 0.0, 1.0);
    } else {
      vec3 zenith = uFallbackTheme == 0 ? vec3(0.24, 0.46, 0.78) : vec3(0.28, 0.48, 0.76);
      vec3 horizon = uFallbackTheme == 0 ? vec3(0.76, 0.86, 0.96) : vec3(0.86, 0.85, 0.82);
      vec3 ground = uFallbackTheme == 0 ? vec3(0.30, 0.40, 0.24) : vec3(0.26, 0.34, 0.42);
      baseSrgb = h >= 0.0
        ? mix(horizon, zenith, smoothstep(0.0, 0.70, h))
        : mix(horizon * 0.75, ground, smoothstep(0.0, -0.25, h));
    }
  }
  vec3 finalCol = applyRoomHdrHarmony(baseSrgb);
  // Sleek Apple-Vision-style orthonormal surface-tangent dual-scale hairline air-wall shimmer (no muddy grey ring!)
  if (uAirWallPos.w > 0.01) {
    float dW = length(vWorldPos - uAirWallPos.xyz);
    float radial = exp(-(dW * dW) / 0.16);
    float innerHalo = exp(-(dW * dW) / 0.045);
    vec3 dPdx = dFdx(vWorldPos);
    vec3 dPdy = dFdy(vWorldPos);
    vec3 rawN = cross(dPdx * 1024.0, dPdy * 1024.0);
    float rawNLen = length(rawN);
    vec3 surfN = rawNLen > 1e-6 ? (rawN / rawNLen) : vec3(0.0, 0.0, 1.0);
    // Snap near-cardinal wall/floor normals to exact unit axes to eliminate 2x2-quad derivative noise
    vec3 absN = abs(surfN);
    if (absN.y > 0.96) surfN = vec3(0.0, sign(surfN.y), 0.0);
    else if (absN.x > 0.96) surfN = vec3(sign(surfN.x), 0.0, 0.0);
    else if (absN.z > 0.96) surfN = vec3(0.0, 0.0, sign(surfN.z));
    vec3 refUp = abs(surfN.y) > 0.70 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
    vec3 tanU = normalize(cross(refUp, surfN));
    vec3 tanV = cross(surfN, tanU);
    vec2 gCoord = vec2(dot(vWorldPos, tanU), dot(vWorldPos, tanV)) * 8.0;
    vec2 gFw = vec2(
      (abs(dot(dPdx, tanU)) + abs(dot(dPdy, tanU))) * 8.0,
      (abs(dot(dPdx, tanV)) + abs(dot(dPdy, tanV))) * 8.0
    );
    vec2 gDist = abs(fract(gCoord - 0.5) - 0.5) / max(gFw, vec2(0.002));
    float fineGrid = 1.0 - smoothstep(0.22, 1.18, min(gDist.x, gDist.y));
    vec2 gMajorCoord = gCoord * 0.5;
    vec2 gMajorDist = abs(fract(gMajorCoord - 0.5) - 0.5) / max(gFw * 0.5, vec2(0.002));
    float majorGrid = 1.0 - smoothstep(0.25, 1.25, min(gMajorDist.x, gMajorDist.y));
    float gridLine = clamp(majorGrid * 0.85 + fineGrid * 0.42, 0.0, 1.0);
    float cue = uAirWallPos.w * (radial * (0.045 + 0.32 * gridLine) + innerHalo * 0.075);
    finalCol = mix(finalCol, vec3(0.68, 0.93, 1.0), clamp(cue, 0.0, 0.38));
  }
  outColor = vec4(finalCol, 1.0);
}
`;

// Layered Photorealistic Foreground Reference Prop Shader (depth-tested RGBA quad + ground AO)
const PROP_QUAD_VS = `
precision highp float;
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const PROP_QUAD_FS = `
precision highp float;
in vec2 vUv;
uniform sampler2D uPropTex;
uniform float uOpacity;
out vec4 outColor;
void main() {
  vec4 tex = texture(uPropTex, vUv);
  float a = tex.a * uOpacity;
  if (a < 0.04) discard;
  // Subtle grounded contact ambient occlusion near the bottom edge so props sit naturally on the floor
  float footAo = mix(0.86, 1.0, smoothstep(0.0, 0.12, vUv.y));
  outColor = vec4(tex.rgb * footAo, a);
}
`;

// Grounded Radial Contact Shadow Disc beneath each layered foreground reference prop
const PROP_SHADOW_VS = `
precision highp float;
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const PROP_SHADOW_FS = `
precision highp float;
in vec2 vUv;
uniform float uStrength;
uniform float uRectness;
out vec4 outColor;
void main() {
  vec2 d = (vUv - vec2(0.5)) * 2.0;
  float rect = clamp(uRectness, 0.0, 0.90);
  float boxT = smoothstep(0.0, 0.70, rect);
  // Pure rounded-box SDF (cornerR smoothly interpolates from circle 0.76 -> grounded furniture footprint 0.22):
  // Never discards furniture corners/legs at (±0.80, ±0.80), casting solid contact AO right under all 4 legs!
  vec2 halfBox = mix(vec2(0.76), vec2(0.84), boxT);
  float cornerR = mix(0.76, 0.22, boxT);
  vec2 q = abs(d) - (halfBox - vec2(cornerR));
  float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cornerR;
  float penumbra = mix(0.24, 0.16, boxT);
  if (sd >= penumbra) discard;
  float tOut = clamp(sd / max(penumbra, 1e-4), 0.0, 1.0);
  float edgeFade = 1.0 - tOut * tOut * (3.0 - 2.0 * tOut);
  float r2 = dot(d, d);
  float coreW = mix(exp(-r2 * 2.8), mix(1.0, 0.76, clamp((sd + 0.55) / 0.55, 0.0, 1.0)), boxT);
  float a = uStrength * coreW * edgeFade;
  if (a < 0.004) discard;
  outColor = vec4(0.025, 0.025, 0.035, a);
}
`;

// Real 3D Volumetric Furniture Mesh Shader (.sm3d v1 diffuse + .sm3d v2 Full Cook-Torrance GGX PBR + 4K Room IBL)
// Cross-platform shading formula shared across WebGL2, iOS Metal, and Android GLES/Vulkan.
const ROOM_MESH_VS = `
precision highp float;
in vec4 aTangent;
out vec2 vUv;
out vec3 vWorldPos;
out vec3 vWorldNormal;
out vec3 vWorldTangent;
out float vTangentW;
void main() {
  vUv = uv;
  mat3 m3 = mat3(modelMatrix);
  vec3 wn = m3 * normal;
  float wnLen = length(wn);
  vWorldNormal = wnLen > 1e-5 ? (wn / wnLen) : vec3(0.0, 1.0, 0.0);
  vec3 wt = m3 * aTangent.xyz;
  float wtLen = length(wt);
  vWorldTangent = wtLen > 1e-5 ? (wt / wtLen) : vec3(1.0, 0.0, 0.0);
  vTangentW = abs(aTangent.w) > 0.5 ? sign(aTangent.w) : 1.0;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const ROOM_MESH_FS = `
precision highp float;
const float PI = 3.14159265359;
in vec2 vUv;
in vec3 vWorldPos;
in vec3 vWorldNormal;
in vec3 vWorldTangent;
in float vTangentW;
uniform sampler2D uAlbedoTex;
uniform sampler2D uNormalTex;
uniform sampler2D uOrmTex;
uniform sampler2D uEnvErp;
uniform float uHasTex;
uniform float uHasNormal;
uniform float uHasOrm;
uniform float uHasEnv;
uniform float uMaxMip;
uniform float uExposure;
uniform vec3 uKeyDir;
uniform vec3 uKeyColor;
uniform float uHdrActive;
uniform float uRoomHdrPeak;
uniform vec3 uVideoTint;
uniform float uVideoLuma;
uniform float uUserBright;
uniform vec3 uWinCenterW;
uniform float uScRgbOutput;
uniform float uHasSh9;
uniform vec3 uSh9[9];
uniform float uBakedGi;
out vec4 outColor;

vec2 dirToErpUvFlipY(vec3 d) {
  float phi = atan(d.x, -d.z);
  float theta = acos(clamp(d.y, -1.0, 1.0));
  // Three.js TextureLoader loads room ERP with flipY=true (v=1 top/zenith, v=0 bottom/nadir)
  return vec2(fract(phi / (2.0 * PI) + 0.5), 1.0 - clamp(theta / PI, 0.002, 0.998));
}

vec3 sampleEnvLinear(vec3 d, float lod) {
  vec3 lin;
  if (uHasEnv < 0.5) {
    float h = 0.5 + 0.5 * clamp(d.y, -1.0, 1.0);
    lin = mix(vec3(0.28, 0.25, 0.22), vec3(0.85, 0.88, 0.92), h);
  } else {
    vec3 c = textureLod(uEnvErp, dirToErpUvFlipY(normalize(d)), clamp(lod, 0.0, uMaxMip)).rgb;
    lin = pow(max(c, vec3(1e-6)), vec3(2.2)) * step(vec3(1e-6), c);
  }
  if (uRoomHdrPeak > 1.02) {
    float y = dot(lin, vec3(0.2126, 0.7152, 0.0722));
    float hiT = smoothstep(0.55, 1.0, y);
    lin *= 1.0 + (uRoomHdrPeak - 1.0) * hiT * hiT * 1.15;
  }
  return lin;
}

float D_GGX(float NdotH, float r) {
  float a = r * r;
  float a2 = a * a;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / max(PI * denom * denom, 1e-6);
}

float G_SchlickGGX(float NdotX, float r) {
  float k = (r + 1.0);
  k = (k * k) * 0.125;
  return NdotX / max(NdotX * (1.0 - k) + k, 1e-6);
}

vec3 F_Schlick(float cosTheta, vec3 F0) {
  return F0 + (1.0 - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

vec3 F_SchlickRoughness(float cosTheta, vec3 F0, float r) {
  return F0 + (max(vec3(1.0 - r), F0) - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

vec3 srgbToLinearMesh(vec3 c) {
  vec3 cc = clamp(c, 0.0, 1.0);
  vec3 lo = cc / 12.92;
  vec3 hi = pow(max((cc + 0.055) / 1.055, vec3(1e-6)), vec3(2.4));
  return mix(lo, hi, step(vec3(0.04045), cc));
}

vec3 linearToSrgbMesh(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(1e-6)), vec3(1.0 / 2.4)) - 0.055;
  return clamp(mix(lo, hi, step(vec3(0.0031308), c)), 0.0, 1.0);
}

vec3 softShoulderSdrMesh(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  if (y <= 0.82) return clamp(c, 0.0, 1.0);
  float head = 0.18;
  float yOut = 0.82 + head * ((y - 0.82) / ((y - 0.82) + head));
  return clamp(c * (yOut / max(y, 1e-6)), 0.0, 1.0);
}

vec3 linearToSrgbExtended(vec3 lin) {
  vec3 sgn = sign(lin);
  vec3 a = abs(lin);
  vec3 lo = a * 12.92;
  vec3 hi = 1.055 * pow(max(a, vec3(1e-6)), vec3(1.0 / 2.4)) - 0.055;
  return sgn * mix(lo, hi, step(vec3(0.0031308), a));
}

vec3 acesToneMap(vec3 x) {
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 acesToneMapHdr(vec3 x, float peak) {
  vec3 c = max(x, vec3(0.0));
  if (peak <= 1.02) {
    return acesToneMap(c);
  }
  vec3 sdr = acesToneMap(c);
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  if (y <= 0.55) {
    return sdr;
  }
  float sY = clamp((y * (2.51 * y + 0.03)) / (y * (2.43 * y + 0.59) + 0.14), 0.0, 1.0);
  float head = max(peak - 1.0, 0.0);
  float yEx = y - 0.55;
  float yBoost = head * (yEx / (yEx + max(head * 1.4, 0.55)));
  float yOut = min(peak, sY + yBoost);
  float sdrY = max(dot(sdr, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
  vec3 hdrCol = sdr * (yOut / sdrY);
  float hiDesat = smoothstep(0.85, max(peak, 1.05), yOut) * 0.22;
  return mix(hdrCol, vec3(yOut), hiDesat);
}

void main() {
  vec3 albedoSrgb = uHasTex > 0.5 ? texture(uAlbedoTex, vUv).rgb : vec3(0.82, 0.78, 0.74);
  vec3 N = normalize(vWorldNormal);
  if (!gl_FrontFacing) N = -N;
  vec3 safeTint = dot(uVideoTint, uVideoTint) < 0.01 ? vec3(1.0) : clamp(uVideoTint, vec3(0.84), vec3(1.18));
  float safeVideoLuma = clamp(uVideoLuma, 0.0, 0.85);

  // Backward-compatible v1 diffuse path for meshes without PBR normal/ORM maps
  if (uHasNormal < 0.5 && uHasOrm < 0.5) {
    if (uBakedGi > 0.5) {
      vec3 bakedLin = srgbToLinearMesh(albedoSrgb);
      float preDimLuma = dot(bakedLin, vec3(0.2126, 0.7152, 0.0722));
      float expAdapt = uHdrActive > 0.5
        ? (uExposure * mix(0.86, 1.06, smoothstep(0.08, 0.45, safeVideoLuma)) * pow(2.0, clamp(uUserBright, -0.35, 0.35) * 0.35))
        : uExposure;
      vec3 wbTint = mix(vec3(1.0), safeTint, uHdrActive > 0.5 ? 0.22 : 0.08);
      vec3 toWinB = uWinCenterW - vWorldPos;
      float distB = length(toWinB);
      float nWinB = max(dot(N, distB > 1e-4 ? (toWinB / distB) : vec3(0.0, 0.0, 1.0)), 0.0);
      vec3 bounceB = safeTint * safeVideoLuma * 0.24 * nWinB / (1.0 + 0.45 * distB * distB);
      vec3 linB = bakedLin * expAdapt * wbTint + bakedLin * bounceB;
      if (uRoomHdrPeak > 1.02) {
        float y = dot(linB, vec3(0.2126, 0.7152, 0.0722));
        float hiT = smoothstep(0.58, 1.0, max(preDimLuma, y));
        linB *= 1.0 + (uRoomHdrPeak - 1.0) * hiT * hiT * 0.92;
      }
      if (uScRgbOutput > 0.5) {
        outColor = vec4(linearToSrgbExtended(linB), 1.0);
      } else {
        outColor = vec4(linearToSrgbMesh(softShoulderSdrMesh(linB)), 1.0);
      }
      return;
    }
    float hemi = 0.5 + 0.5 * N.y;
    float keyDot = max(dot(N, normalize(vec3(0.25, 0.72, 0.65))), 0.0);
    float rimDot = max(dot(N, normalize(vec3(-0.35, 0.35, -0.86))), 0.0);
    float shade = 0.78 + 0.14 * hemi + 0.14 * keyDot + 0.06 * rimDot;
    float keyMean = max((uKeyColor.r + uKeyColor.g + uKeyColor.b) * (1.0 / 3.0), 1e-3);
    vec3 keyTint = clamp(uKeyColor / keyMean, vec3(0.65), vec3(1.35));
    float darkKeyGain = clamp(keyMean / 1.55, 0.30, 1.0);
    if (uHdrActive < 0.5 && uScRgbOutput < 0.5) {
      vec3 linGain = max(keyTint * (uExposure * darkKeyGain), vec3(1e-6));
      vec3 lit = clamp(albedoSrgb * shade * pow(linGain, vec3(1.0 / 2.2)), 0.0, 1.0);
      outColor = vec4(lit, 1.0);
      return;
    }
    vec3 linV1 = pow(max(albedoSrgb, vec3(1e-6)), vec3(2.2)) * step(vec3(1e-6), albedoSrgb) * shade;
    float expV1 = uExposure * mix(0.86, 1.06, smoothstep(0.08, 0.45, safeVideoLuma)) * pow(2.0, clamp(uUserBright, -0.35, 0.35) * 0.35);
    vec3 toWinV1 = uWinCenterW - vWorldPos;
    float distV1 = length(toWinV1);
    float nWinV1 = max(dot(N, distV1 > 1e-4 ? (toWinV1 / distV1) : vec3(0.0, 0.0, 1.0)), 0.0);
    vec3 bounceV1 = safeTint * safeVideoLuma * 0.24 * nWinV1 / (1.0 + 0.45 * distV1 * distV1);
    vec3 mappedV1 = acesToneMapHdr((linV1 + linV1 * bounceV1) * expV1, uRoomHdrPeak);
    if (uScRgbOutput > 0.5) {
      outColor = vec4(linearToSrgbExtended(mappedV1), 1.0);
    } else {
      vec3 clV1 = clamp(mappedV1, 0.0, 1.0);
      outColor = vec4(pow(max(clV1, vec3(1e-6)), vec3(1.0 / 2.2)) * step(vec3(1e-6), clV1), 1.0);
    }
    return;
  }

  vec3 albedo = uBakedGi > 0.5
    ? srgbToLinearMesh(albedoSrgb)
    : (pow(max(albedoSrgb, vec3(1e-6)), vec3(2.2)) * step(vec3(1e-6), albedoSrgb));
  if (uHasNormal > 0.5) {
    vec3 T = vWorldTangent - N * dot(N, vWorldTangent);
    float tLen = length(T);
    if (tLen > 1e-4) {
      T /= tLen;
      vec3 B = cross(N, T) * vTangentW;
      vec3 nTex = texture(uNormalTex, vUv).xyz * 2.0 - 1.0;
      N = normalize(T * nTex.x + B * nTex.y + N * nTex.z);
    }
  }

  float ao = 1.0;
  float roughness = 0.68;
  float metallic = 0.02;
  if (uHasOrm > 0.5) {
    vec3 orm = texture(uOrmTex, vUv).rgb;
    ao = clamp(orm.r, 0.08, 1.0);
    roughness = clamp(orm.g, 0.06, 1.0);
    metallic = clamp(orm.b, 0.0, 1.0);
  }

  vec3 V = normalize(cameraPosition - vWorldPos);
  float NdotV = max(dot(N, V), 0.001);
  vec3 F0 = mix(vec3(0.04), albedo, metallic);

  vec3 L = normalize(uKeyDir);
  vec3 H = normalize(V + L);
  float NdotL = max(dot(N, L), 0.0);
  float NdotH = max(dot(N, H), 0.0);
  float HdotV = max(dot(H, V), 0.0);

  vec3 direct = vec3(0.0);
  vec3 directSpec = vec3(0.0);
  if (NdotL > 0.0) {
    float D = D_GGX(NdotH, roughness);
    float G = G_SchlickGGX(NdotV, roughness) * G_SchlickGGX(NdotL, roughness);
    vec3 F = F_Schlick(HdotV, F0);
    vec3 spec = (D * G * F) / max(4.0 * NdotV * NdotL, 1e-4);
    vec3 kD = (vec3(1.0) - F) * (1.0 - metallic);
    direct = (kD * albedo / PI + spec) * uKeyColor * NdotL;
    directSpec = spec * uKeyColor * NdotL * 0.38 * ao;
  }

  // Soft 2nd fill light from spatial video window illuminating nearby 3D PBR furniture
  vec3 toWin = uWinCenterW - vWorldPos;
  float winDist = length(toWin);
  vec3 Lwin = winDist > 1e-4 ? (toWin / winDist) : vec3(0.0, 0.0, 1.0);
  float NdotLwin = max(dot(N, Lwin), 0.0);
  vec3 winFill = vec3(0.0);
  if (NdotLwin > 0.0) {
    vec3 Hwin = normalize(V + Lwin);
    float NdotHwin = max(dot(N, Hwin), 0.0);
    float HdotVwin = max(dot(Hwin, V), 0.0);
    float Dwin = D_GGX(NdotHwin, max(roughness, 0.22));
    float Gwin = G_SchlickGGX(NdotV, roughness) * G_SchlickGGX(NdotLwin, roughness);
    vec3 Fwin = F_Schlick(HdotVwin, F0);
    vec3 specWin = (Dwin * Gwin * Fwin) / max(4.0 * NdotV * NdotLwin, 1e-4);
    vec3 kDwin = (vec3(1.0) - Fwin) * (1.0 - metallic);
    vec3 winLightCol = safeTint * safeVideoLuma * 0.38 / (1.0 + 0.45 * winDist * winDist);
    winFill = (kDwin * albedo / PI + specWin) * winLightCol * NdotLwin;
  }

  vec3 kS_env = F_SchlickRoughness(NdotV, F0, roughness);
  vec3 kD_env = (vec3(1.0) - kS_env) * (1.0 - metallic);
  vec3 irr;
  if (uHasSh9 > 0.5) {
    irr = max(
      uSh9[0]
      + uSh9[1] * N.y
      + uSh9[2] * N.z
      + uSh9[3] * N.x
      + uSh9[4] * (N.x * N.y)
      + uSh9[5] * (N.y * N.z)
      + uSh9[6] * (3.0 * N.z * N.z - 1.0)
      + uSh9[7] * (N.x * N.z)
      + uSh9[8] * (N.x * N.x - N.y * N.y),
      vec3(0.0)
    );
    if (uRoomHdrPeak > 1.02) {
      float ySh = dot(irr, vec3(0.2126, 0.7152, 0.0722));
      float hiSh = smoothstep(0.55, 1.0, ySh);
      irr *= 1.0 + (uRoomHdrPeak - 1.0) * hiSh * hiSh * 1.15;
    }
  } else {
    irr = sampleEnvLinear(N, uMaxMip - 0.5) * 0.65
        + sampleEnvLinear(normalize(N + vec3(0.0, 0.5, 0.0)), uMaxMip - 0.5) * 0.25
        + sampleEnvLinear(vec3(0.0, -1.0, 0.0), uMaxMip - 0.5) * 0.10;
  }
  vec3 diffuseIBL = kD_env * albedo * irr * ao * 0.94;

  vec3 R = reflect(-V, N);
  float specLod = roughness * (uMaxMip - 0.35);
  vec3 envSpec = sampleEnvLinear(R, specLod);
  float envBrdf = mix(0.88, 0.32, roughness * roughness);
  float specAO = clamp(pow(NdotV + ao, exp2(-16.0 * roughness - 1.0)) - 1.0 + ao, 0.0, 1.0);
  vec3 specularIBL = envSpec * kS_env * envBrdf * specAO * 1.12;

  float expAdapt = uHdrActive > 0.5
    ? (uExposure * mix(0.86, 1.06, smoothstep(0.08, 0.45, safeVideoLuma)) * pow(2.0, clamp(uUserBright, -0.35, 0.35) * 0.35))
    : uExposure;
  if (uBakedGi > 0.5) {
    vec3 wbTint = mix(vec3(1.0), safeTint, uHdrActive > 0.5 ? 0.22 : 0.08);
    vec3 bakedDiff = kD_env * albedo * mix(0.88, 1.0, ao);
    float preDimLuma = dot(bakedDiff, vec3(0.2126, 0.7152, 0.0722));
    vec3 linBaked = (bakedDiff + specularIBL * 0.55 + directSpec) * expAdapt * wbTint + winFill * mix(0.50, 1.0, ao);
    if (uRoomHdrPeak > 1.02) {
      float y = dot(linBaked, vec3(0.2126, 0.7152, 0.0722));
      float hiT = smoothstep(0.58, 1.0, max(preDimLuma, y));
      linBaked *= 1.0 + (uRoomHdrPeak - 1.0) * hiT * hiT * 0.92;
    }
    if (uScRgbOutput > 0.5) {
      outColor = vec4(linearToSrgbExtended(linBaked), 1.0);
    } else {
      outColor = vec4(linearToSrgbMesh(softShoulderSdrMesh(linBaked)), 1.0);
    }
    return;
  }
  vec3 color = (direct + winFill) * mix(0.45, 1.0, ao) + diffuseIBL + specularIBL;
  vec3 mapped = acesToneMapHdr(color * expAdapt * 0.96, uRoomHdrPeak);
  if (uScRgbOutput > 0.5) {
    outColor = vec4(linearToSrgbExtended(mapped), 1.0);
  } else {
    vec3 cl = clamp(mapped, 0.0, 1.0);
    outColor = vec4(pow(max(cl, vec3(1e-6)), vec3(1.0 / 2.2)) * step(vec3(1e-6), cl), 1.0);
  }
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
    this._onCatalogUpdated = typeof opts.onCatalogUpdated === 'function' ? opts.onCatalogUpdated : null;
    this._remoteServerResolver = typeof opts.remoteServerResolver === 'function' ? opts.remoteServerResolver : null;
    this._deferRoomAssetLoad = Boolean(opts.deferRoomAssetLoad);
    this._externalGpuManaged = Boolean(opts.externalGpuManaged);
    this._cacheStorage = opts.cacheStorage;
    this._roomCacheStats = { hits: 0, puts: 0, networkFetches: 0 };
    this._serverEpoch = 0;
    this._serverFetchAbort = null;
    this._lastServerConfigSig = '';
    this._maxAnisotropy = Math.max(1, Math.min(8, Number(opts.maxAnisotropy) || 4));
    this._disposables = [];
    this._panoCache = new Map();
    this._depthShellCache = new Map(); // envId -> { positions: Float32Array, fromDepthMap: boolean, loading: boolean }
    this._propTexCache = new Map(); // url -> { tex, ready, failed }
    this._roomManifest = new Map();
    this._manifestLoaded = false;
    this._manifestRefreshSeq = 0;
    this._manifestRev = '';
    this._manifestAssetBaseUrl = ASSETS_BASE_URL;
    this._manifestToken = '';
    this._initFallbackManifest();
    this._panoLoader = new THREE.TextureLoader();
    if (typeof this._panoLoader.setCrossOrigin === 'function') {
      this._panoLoader.setCrossOrigin('anonymous');
    }

    // 0. True 6DoF Depth-Displaced 3D Room Shell (96x48 spherical UV mesh centered at world [0, 0, 0] — NOT camera-locked!)
    const panoGeom = new THREE.SphereGeometry(1.0, ROOM_SHELL_SEGMENTS_W, ROOM_SHELL_SEGMENTS_H);
    panoGeom.scale(-1, 1, 1); // Un-mirrored inward-facing real-world orientation
    const posAttr = panoGeom.getAttribute('position');
    const uvAttr = panoGeom.getAttribute('uv');
    this._shellUnitDirs = new Float32Array(posAttr.count * 3);
    this._shellUvs = new Float32Array(uvAttr.count * 2);
    for (let i = 0; i < posAttr.count; i++) {
      const vx = posAttr.getX(i);
      const vy = posAttr.getY(i);
      const vz = posAttr.getZ(i);
      const len = Math.hypot(vx, vy, vz) || 1;
      this._shellUnitDirs[i * 3] = vx / len;
      this._shellUnitDirs[i * 3 + 1] = vy / len;
      this._shellUnitDirs[i * 3 + 2] = vz / len;
      this._shellUvs[i * 2] = uvAttr.getX(i);
      this._shellUvs[i * 2 + 1] = uvAttr.getY(i);
    }
    // Shape immediately into real metric 3D room shell (rx=4.0m, floorY=-1.35m, ceilY=+2.2m, rz=4.8m) for instant 6DoF parallax!
    const initShellPos = buildMetricRoomShellPositions(this._shellUnitDirs, { rx: 4.0, rz: 4.8, floorY: -1.35, ceilY: 2.2 });
    posAttr.array.set(initShellPos);
    posAttr.needsUpdate = true;
    panoGeom.computeBoundingSphere();
    this._panoGeom = panoGeom;
    this._activeShellEnvId = null;
    this._activeShellHasDepth = false;

    this._hdrHarmony = {
      hdrActive: 0.0,
      roomHdrPeak: 1.0,
      videoTint: new THREE.Vector3(1.0, 1.0, 1.0),
      videoLuma: 0.35,
      userBright: 0.0,
      winCenterW: new THREE.Vector3(0.0, 0.0, -1.40),
      scRgbOutput: 0.0,
    };

    this._panoMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PANO_SKY_VS,
      fragmentShader: PANO_SKY_FS,
      uniforms: {
        uPanoTex: { value: null },
        uTexReady: { value: 0 },
        uExposure: { value: 1.0 },
        uFallbackTheme: { value: 0 },
        uHdrActive: { value: 0.0 },
        uRoomHdrPeak: { value: 1.0 },
        uVideoTint: { value: new THREE.Vector3(1.0, 1.0, 1.0) },
        uVideoLuma: { value: 0.35 },
        uUserBright: { value: 0.0 },
        uWinCenterW: { value: new THREE.Vector3(0.0, 0.0, -1.40) },
        uScRgbOutput: { value: 0.0 },
        uUseAnalyticalErp: { value: 0.0 },
        uCenterOffset: { value: 0.50 },
        uAirWallPos: { value: new THREE.Vector4(0.0, 0.0, 0.0, 0.0) },
        uAliveTex: { value: null },
        uHasAlive: { value: 0.0 },
        uAliveTime: { value: 0.0 },
        uSkyTex: { value: null },
        uHasSky: { value: 0.0 },
        uSkyBand: { value: new THREE.Vector3(0.0, 0.0, 0.0) },
        uRainAmt: { value: 0.0 },
        uSnowAmt: { value: 0.0 },
        uOutsideInf: { value: 0.0 },
        uFull3dSkyOnly: { value: 0.0 },
      },
      side: THREE.FrontSide,
      depthWrite: true,
      depthTest: true,
    });
    this._aliveCache = new Map();
    this._skyTex = null;
    this._skyTexUrl = '';
    this._skyLoadingUrl = '';
    this._skyTurnsPerHour = 0;
    this._panoSkyMesh = new THREE.Mesh(panoGeom, this._panoMat);
    this._panoSkyMesh.position.set(0, 0, 0); // Strictly world-locked at [0, 0, 0] for true 6DoF translation parallax!
    this._panoSkyMesh.renderOrder = -22;
    this._panoSkyMesh.frustumCulled = false;
    this._panoBoxMesh = new THREE.Mesh(
      buildAnalyticalRoomBoxGeometry({ front: 2.4, back: 1.4, left: 2.0, right: 2.0, floorY: -1.35, ceilY: 1.50 }),
      this._panoMat
    );
    this._panoBoxMesh.position.set(0, 0, 0);
    this._panoBoxMesh.renderOrder = -22;
    this._panoBoxMesh.frustumCulled = false;
    this._panoBoxMesh.visible = false;
    this._activeRoomBox = null;
    this._boxGeomCache = new Map();
    this._disposables.push(panoGeom, this._panoBoxMesh.geometry, this._panoMat);

    // 0b. Layered Photorealistic Foreground Reference Props Group (legacy manifest props[] + grounded radial contact shadow discs)
    // Keep group renderOrder=0 so child leaf renderOrders (-9/-8/-7/-6) sort cleanly AFTER _panoBoxMesh/_panoSkyMesh (-22)!
    this._propsGroup = new THREE.Group();
    this._propsGroup.renderOrder = 0;
    this._propUnitQuadGeom = new THREE.PlaneGeometry(1, 1);
    this._propShadowGeom = new THREE.PlaneGeometry(1, 1);
    this._propShadowGeom.rotateX(-Math.PI * 0.5);
    this._propShadowMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PROP_SHADOW_VS,
      fragmentShader: PROP_SHADOW_FS,
      uniforms: { uStrength: { value: 0.34 }, uRectness: { value: 0.0 } },
      transparent: true,
      depthWrite: false,
      depthTest: true,
    });
    this._activePropEntries = [];
    this._disposables.push(this._propUnitQuadGeom, this._propShadowGeom, this._propShadowMat);

    // 0c. Real 3D Volumetric Furniture Meshes Group (`spatial_rooms_manifest/2` meshes[] .sm3d + _albedo.jpg + oriented footprint contact shadow)
    // Keep group renderOrder=0 so child mesh renderOrder=-8 sorts strictly AFTER _panoBoxMesh/_panoSkyMesh (-22)!
    this._roomMeshesGroup = new THREE.Group();
    this._roomMeshesGroup.renderOrder = 0;
    this._roomMeshPlaceholderGeom = new THREE.BufferGeometry();
    this._roomMeshShadowMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PROP_SHADOW_VS,
      fragmentShader: PROP_SHADOW_FS,
      uniforms: { uStrength: { value: 0.34 }, uRectness: { value: 0.68 } },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this._activeMeshEntries = [];
    // Claude branch: playback theater dim (Apple-style 'Dim'), multiplies room/mesh exposure; video bounce stays undimmed.
    this._envDim = 1.0;
    // Claude branch: room-switch fade. Switching rooms used to flash the default sunlit placeholder until the next
    // panorama arrived (about 1 s at 20 Mbps, longer on phones) and then pop the room in; now the room shell and its
    // meshes go dark at the switch and fade in once the panorama (and depth shell) are ready. Off under automation so
    // screenshot tests see the settled room; `switchFadeEnabled` overrides.
    this._switchFade = 1.0;
    this._switchPending = false;
    this._switchStartMs = 0;
    this._switchFadeLastMs = 0;
    this._lastSwitchEnvId = null;
    this.switchFadeEnabled = !(typeof navigator !== 'undefined' && navigator.webdriver);
    this._panoBaseExposure = 1.0;
    this._sm3dGeomCache = new Map(); // meshUrl -> { geom, parsed, ready, failed, promise }
    this._sm3dTexCache = new Map();  // texUrl  -> { tex, ready, failed, callbacks }
    const rb = opts.resourceBudget || null;
    this._maxCachedRoomPanos = Math.max(1, Number(rb?.maxCachedRoomPanos) || 1);
    this._maxCachedMeshRooms = Math.max(1, Number(rb?.maxCachedMeshRooms) || 1);
    this._cachedMeshRoomOrder = [];
    this._cachedMeshUrlsByRoom = new Map();
    this._immersiveTheater = false;
    this._disposed = false;
    this._autoLoadManifest = opts.autoLoadManifest !== false;
    this._disposables.push(this._roomMeshPlaceholderGeom, this._roomMeshShadowMat);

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
      this._panoBoxMesh,
      this._roomMeshesGroup,
      this._propsGroup,
      this._alpineGroup,
      this._skyLoungeGroup,
      this._skyMesh,
      this._mtnGroup,
      this._floorMesh,
      this._loungeGroup,
      this._calibGroup
    );
    this.setEnvironment(opts.initialEnvId || 'alpine_terrace');
    if (this._autoLoadManifest) {
      this._loadRoomsManifestAsync();
    }
  }

  setOnCatalogUpdated(fn) {
    this._onCatalogUpdated = typeof fn === 'function' ? fn : null;
  }

  setRemoteServerResolver(fn, { notify = false } = {}) {
    this._remoteServerResolver = typeof fn === 'function' ? fn : null;
    if (notify) this.notifyRemoteServerChanged();
  }

  setDeferRoomAssetLoad(defer) {
    const next = Boolean(defer);
    if (this._deferRoomAssetLoad === next) return next;
    this._deferRoomAssetLoad = next;
    if (!next && isReal6DofRoomId(this.envId)) {
      this._applyRealRoomConfig(this.envId);
    }
    return next;
  }

  notifyRemoteServerChanged() {
    const cfg = this._getRemoteServerConfig();
    const nextSig = `${cfg.serverBaseUrl}|${cfg.token}|${cfg.isClientBundleShell ? 1 : 0}`;
    if (nextSig !== this._lastServerConfigSig) {
      this._lastServerConfigSig = nextSig;
      this._abortInflightRoomServerFetches();
    }
    if (!this._disposed && !this._deferRoomAssetLoad && isReal6DofRoomId(this.envId)) {
      this._applyRealRoomConfig(this.envId);
    }
  }

  _getServerFetchSignal() {
    if (typeof AbortController === 'undefined') return undefined;
    if (!this._serverFetchAbort || this._serverFetchAbort.signal.aborted) {
      this._serverFetchAbort = new AbortController();
    }
    return this._serverFetchAbort.signal;
  }

  _abortInflightRoomServerFetches() {
    this._serverEpoch += 1;
    if (this._serverFetchAbort) {
      try { this._serverFetchAbort.abort(); } catch (_) {}
      this._serverFetchAbort = null;
    }
    for (const [k, v] of Array.from(this._panoCache.entries())) {
      if (!v?.ready) this._panoCache.delete(k);
    }
    for (const [k, v] of Array.from(this._sm3dGeomCache.entries())) {
      if (!v?.ready) this._sm3dGeomCache.delete(k);
    }
    for (const [k, v] of Array.from(this._sm3dTexCache.entries())) {
      if (!v?.ready) this._sm3dTexCache.delete(k);
    }
    for (const [k, v] of Array.from(this._propTexCache.entries())) {
      if (!v?.ready) this._propTexCache.delete(k);
    }
    for (const [k, v] of Array.from(this._aliveCache.entries())) {
      if (!v?.ready) this._aliveCache.delete(k);
    }
    for (const v of this._depthShellCache.values()) {
      if (v && !v.fromDepthMap && v.loading) {
        v.loading = false;
      }
    }
    this._skyLoadingUrl = '';
  }

  _getCacheStorage() {
    if (this._cacheStorage !== undefined) return this._cacheStorage;
    return typeof caches !== 'undefined' ? caches : null;
  }

  _getRemoteServerConfig() {
    let cfg = null;
    if (typeof this._remoteServerResolver === 'function') {
      try { cfg = this._remoteServerResolver(); } catch (_) { cfg = null; }
    }
    const serverBaseUrl = String(cfg?.serverBaseUrl || '').trim().replace(/\/+$/, '');
    const token = String(cfg?.token || '').trim();
    const isClientBundleShell = cfg && cfg.isClientBundleShell !== undefined
      ? Boolean(cfg.isClientBundleShell)
      : (typeof window !== 'undefined' && /^capacitor:/i.test(window.location?.protocol || ''));
    return { serverBaseUrl, token, isClientBundleShell };
  }

  _buildRoomAssetFetchSpec(rawRelOrUrl, envId, roomVersion = '', fallbackResolvedUrl = '') {
    const raw = String(rawRelOrUrl || fallbackResolvedUrl || '').trim();
    if (!raw || this._deferRoomAssetLoad) {
      return { primaryUrl: '', urls: [], cacheKeyUrl: '', allowNetwork: false, usePersistentCache: false };
    }
    if (/^(?:data:|blob:)/i.test(raw)) {
      return { primaryUrl: raw, urls: [raw], cacheKeyUrl: '', allowNetwork: true, usePersistentCache: false };
    }
    const id = String(envId || '').trim().toLowerCase();
    if (_dynamicRooms.get(id)?.isLocalScan) {
      const u = fallbackResolvedUrl || raw;
      return { primaryUrl: u, urls: u ? [u] : [], cacheKeyUrl: '', allowNetwork: Boolean(u), usePersistentCache: false };
    }

    const ver = String(roomVersion || '').trim();
    const bundledOffline = isOfflineBundledRoomId(id);
    const { serverBaseUrl, token, isClientBundleShell } = this._getRemoteServerConfig();
    const remoteAssetBase = (serverBaseUrl && /^https?:\/\//i.test(serverBaseUrl))
      ? `${serverBaseUrl}/spatial/micro6dof/assets/`
      : '';

    if (bundledOffline) {
      if (isClientBundleShell) {
        const localUrl = resolveRoomAssetUrl(raw, { assetBaseUrl: ASSETS_BASE_URL, version: ver });
        const remoteUrl = remoteAssetBase
          ? resolveRoomAssetUrl(raw, { assetBaseUrl: remoteAssetBase, version: ver, token })
          : '';
        const urls = [];
        if (localUrl) urls.push(localUrl);
        if (remoteUrl && remoteUrl !== localUrl) urls.push(remoteUrl);
        return {
          primaryUrl: urls[0] || '',
          urls,
          cacheKeyUrl: '',
          allowNetwork: urls.length > 0,
          usePersistentCache: false,
        };
      }
      const u = fallbackResolvedUrl || resolveRoomAssetUrl(raw, {
        assetBaseUrl: remoteAssetBase || ASSETS_BASE_URL,
        version: ver,
        token: remoteAssetBase ? token : this._manifestToken,
      });
      return {
        primaryUrl: u,
        urls: u ? [u] : [],
        cacheKeyUrl: '',
        allowNetwork: Boolean(u),
        usePersistentCache: false,
      };
    }

    const cacheKeyUrl = buildRoomAssetCacheKeyUrl(raw, ver);
    if (isClientBundleShell) {
      // Non-default rooms are omitted from offline client bundles; never probe local www/ (zero 404s!).
      const remoteUrl = remoteAssetBase
        ? resolveRoomAssetUrl(raw, { assetBaseUrl: remoteAssetBase, version: ver, token })
        : '';
      return {
        primaryUrl: remoteUrl,
        urls: remoteUrl ? [remoteUrl] : [],
        cacheKeyUrl,
        allowNetwork: Boolean(remoteUrl),
        usePersistentCache: true,
      };
    }

    const resolvedUrl = remoteAssetBase
      ? resolveRoomAssetUrl(raw, { assetBaseUrl: remoteAssetBase, version: ver, token })
      : (fallbackResolvedUrl || resolveRoomAssetUrl(raw, { version: ver, token: this._manifestToken }));
    return {
      primaryUrl: resolvedUrl,
      urls: resolvedUrl ? [resolvedUrl] : [],
      cacheKeyUrl,
      allowNetwork: Boolean(resolvedUrl),
      usePersistentCache: true,
    };
  }

  async _persistRoomAssetCache(cacheWrite) {
    if (!cacheWrite || !cacheWrite.cacheKeyUrl || !cacheWrite.copy || cacheWrite.copy.byteLength <= 0) return;
    const cs = this._getCacheStorage();
    if (!cs || typeof cs.open !== 'function') return;
    try {
      const cache = await cs.open(ROOM_ASSET_CACHE_NAME);
      await cache.put(
        cacheWrite.cacheKeyUrl,
        new Response(cacheWrite.copy, {
          status: 200,
          headers: {
            'Content-Type': cacheWrite.contentType || 'application/octet-stream',
            'Content-Length': String(cacheWrite.copy.byteLength),
          },
        })
      );
      this._roomCacheStats.puts += 1;
      if (typeof cache.keys === 'function' && typeof cache.delete === 'function') {
        const keys = await cache.keys();
        if (Array.isArray(keys) && keys.length > MAX_ROOM_CACHE_ENTRIES) {
          const excess = keys.length - MAX_ROOM_CACHE_ENTRIES;
          for (let i = 0; i < excess; i++) {
            await cache.delete(keys[i]).catch(() => {});
          }
        }
      }
    } catch (_) {}
  }

  async _evictRoomAssetCache(cacheKeyUrl) {
    if (!cacheKeyUrl) return;
    const cs = this._getCacheStorage();
    if (!cs || typeof cs.open !== 'function') return;
    try {
      const cache = await cs.open(ROOM_ASSET_CACHE_NAME);
      if (typeof cache.delete === 'function') {
        await cache.delete(cacheKeyUrl);
      }
    } catch (_) {}
  }

  async _fetchRoomAssetBytes(spec, mimeHint = 'application/octet-stream', { skipCacheRead = false } = {}) {
    const cs = this._getCacheStorage();
    const cacheKeyUrl = spec?.cacheKeyUrl || '';
    const canUseCache = Boolean(spec?.usePersistentCache && cacheKeyUrl && cs && typeof cs.open === 'function');

    if (!skipCacheRead && canUseCache) {
      try {
        const cache = await cs.open(ROOM_ASSET_CACHE_NAME);
        const hit = await cache.match(cacheKeyUrl);
        if (hit && hit.ok) {
          const ct = (hit.headers && typeof hit.headers.get === 'function' && hit.headers.get('content-type')) || mimeHint;
          const ab = await hit.arrayBuffer();
          if (ab && ab.byteLength > 0 && !isHtmlOrJsonErrorPayload(ab, ct)) {
            this._roomCacheStats.hits += 1;
            return { arrayBuffer: ab, contentType: ct, fromCache: true, cacheWrite: null };
          }
          if (typeof cache.delete === 'function') {
            await cache.delete(cacheKeyUrl).catch(() => {});
          }
        }
      } catch (_) {}
    }

    const urls = Array.isArray(spec?.urls) ? spec.urls.filter(Boolean) : [];
    if (!spec?.allowNetwork || urls.length === 0 || typeof fetch !== 'function') {
      const err = new Error('Remote room asset deferred (offline or no server configured)');
      err.offlineDeferred = true;
      throw err;
    }

    const cfg = this._getRemoteServerConfig();
    this._lastServerConfigSig = `${cfg.serverBaseUrl}|${cfg.token}|${cfg.isClientBundleShell ? 1 : 0}`;
    const signal = this._getServerFetchSignal();
    let lastErr = null;
    for (const url of urls) {
      try {
        const res = await fetch(url, signal ? { signal } : undefined);
        if (!res || !res.ok) {
          lastErr = new Error(`HTTP ${res ? res.status : 0}`);
          continue;
        }
        const ct = (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || mimeHint;
        const ab = await res.arrayBuffer();
        if (!ab || ab.byteLength <= 0 || isHtmlOrJsonErrorPayload(ab, ct)) {
          lastErr = new Error('Invalid or HTML/JSON redirect room asset response');
          continue;
        }
        this._roomCacheStats.networkFetches += 1;
        // Commit to persistent CacheStorage ONLY after image decode / parseSm3dBuffer succeeds!
        const cacheWrite = (canUseCache && /^https?:\/\//i.test(url))
          ? { cacheKeyUrl, copy: ab.slice(0), contentType: ct }
          : null;
        return { arrayBuffer: ab, contentType: ct, fromCache: false, cacheWrite };
      } catch (err) {
        lastErr = err;
        if (signal && signal.aborted) break;
      }
    }
    throw lastErr || new Error('Failed to fetch room asset');
  }

  _loadImageWithCache(spec, mimeHint, onImgLoad, onImgError) {
    if (typeof Image === 'undefined' || typeof document === 'undefined') {
      if (onImgError) onImgError(new Error('DOM Image unavailable'));
      return;
    }
    const cs = this._getCacheStorage();
    const shouldUseFetchCache = Boolean(
      spec?.usePersistentCache && spec?.cacheKeyUrl && cs && typeof cs.open === 'function' && typeof URL?.createObjectURL === 'function'
    );
    if (!shouldUseFetchCache) {
      const urls = Array.isArray(spec?.urls) ? spec.urls.filter(Boolean) : [];
      if (!spec?.allowNetwork || urls.length === 0) {
        const err = new Error('Room image deferred');
        err.offlineDeferred = true;
        if (onImgError) onImgError(err);
        return;
      }
      const tryDirectIndex = (idx) => {
        if (idx >= urls.length) {
          if (onImgError) onImgError(new Error('All image candidate URLs failed'));
          return;
        }
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => onImgLoad(img);
        img.onerror = () => tryDirectIndex(idx + 1);
        img.src = urls[idx];
      };
      tryDirectIndex(0);
      return;
    }

    const attemptLoad = (skipCacheRead) => {
      this._fetchRoomAssetBytes(spec, mimeHint, { skipCacheRead })
        .then(({ arrayBuffer, contentType, fromCache, cacheWrite }) => {
          if (this._disposed) return;
          const blob = new Blob([arrayBuffer], { type: contentType || mimeHint || 'image/jpeg' });
          const blobUrl = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            try { URL.revokeObjectURL(blobUrl); } catch (_) {}
            if (cacheWrite) {
              this._persistRoomAssetCache(cacheWrite);
            }
            onImgLoad(img);
          };
          img.onerror = (err) => {
            try { URL.revokeObjectURL(blobUrl); } catch (_) {}
            if (fromCache && !skipCacheRead) {
              this._evictRoomAssetCache(spec.cacheKeyUrl).finally(() => attemptLoad(true));
              return;
            }
            if (onImgError) onImgError(err || new Error('Blob image decode failed'));
          };
          img.src = blobUrl;
        })
        .catch((err) => {
          if (onImgError) onImgError(err);
        });
    };
    attemptLoad(false);
  }

  _loadTextureWithCache(spec, mimeHint, onTexLoad, onTexError) {
    if (typeof Image === 'undefined' || typeof document === 'undefined') {
      if (onTexError) onTexError(new Error('DOM Image unavailable'));
      return;
    }
    const cs = this._getCacheStorage();
    const shouldUseFetchCache = Boolean(
      spec?.usePersistentCache && spec?.cacheKeyUrl && cs && typeof cs.open === 'function' && typeof URL?.createObjectURL === 'function'
    );
    const urls = Array.isArray(spec?.urls) ? spec.urls.filter(Boolean) : [];
    if (!shouldUseFetchCache && spec?.allowNetwork && urls.length === 1) {
      this._panoLoader.load(urls[0], onTexLoad, undefined, onTexError);
      return;
    }
    this._loadImageWithCache(
      spec,
      mimeHint,
      (img) => {
        const tex = new THREE.Texture(img);
        onTexLoad(tex);
      },
      onTexError
    );
  }

  _initFallbackManifest() {
    for (const [id, entry] of Object.entries(DEFAULT_ROOMS_MANIFEST.rooms)) {
      this._roomManifest.set(id, normalizeRoomManifestEntry(id, entry, entry));
    }
  }

  _loadRoomsManifestAsync() {
    if (typeof fetch !== 'function') return;
    this.refreshRoomsManifest({ force: true }).catch(() => {
      // Offline / manifest not generated yet: fallback manifest remains seamlessly active
    });
  }

  _applyRegisteredRooms(reg, { source = 'manifest', emitCatalog = true, merge = false, token = '' } = {}) {
    if (!reg || !reg.entries || reg.entries.size === 0) return false;
    if (!merge) {
      for (const existingId of Array.from(this._roomManifest.keys())) {
        if (!REAL_6DOF_ROOM_IDS.includes(existingId) && !_dynamicRooms.has(existingId)) {
          this._roomManifest.delete(existingId);
          this._depthShellCache.delete(existingId);
        }
      }
    }
    let updated = 0;
    for (const [id, nextEntry] of reg.entries.entries()) {
      const prevEntry = this._roomManifest.get(id);
      const depthChanged = !prevEntry
        || prevEntry.depthUrl !== nextEntry.depthUrl
        || prevEntry.dMinM !== nextEntry.dMinM
        || prevEntry.dMaxM !== nextEntry.dMaxM
        || prevEntry.floorY !== nextEntry.floorY
        || prevEntry.rx !== nextEntry.rx
        || prevEntry.rz !== nextEntry.rz;
      const prevCanonicalPano = prevEntry
        ? buildRoomAssetCacheKeyUrl(prevEntry.erp || prevEntry.panoUrl || '', prevEntry.version || '')
        : '';
      const nextCanonicalPano = buildRoomAssetCacheKeyUrl(nextEntry.erp || nextEntry.panoUrl || '', nextEntry.version || '');
      const panoAssetsChanged = Boolean(prevEntry) && (
        prevEntry.version !== nextEntry.version
        || prevEntry.erp !== nextEntry.erp
        || prevCanonicalPano !== nextCanonicalPano
        || prevEntry.alive !== nextEntry.alive
        || prevEntry.sky !== nextEntry.sky
        || Boolean(prevEntry.full3dArch) !== Boolean(nextEntry.full3dArch)
      );
      this._roomManifest.set(id, nextEntry);
      if (depthChanged) {
        this._depthShellCache.delete(id);
      }
      if (panoAssetsChanged) {
        const prefix = `${id}::`;
        for (const [k, rec] of Array.from(this._panoCache.entries())) {
          if (k.startsWith(prefix)) {
            this._panoCache.delete(k);
            if (rec?.tex && typeof rec.tex.dispose === 'function') {
              try { rec.tex.dispose(); } catch (_) {}
            }
          }
        }
        if (this.envId === id && this._panoMat?.uniforms) {
          if (this._panoMat.uniforms.uPanoTex) this._panoMat.uniforms.uPanoTex.value = null;
          if (this._panoMat.uniforms.uTexReady) this._panoMat.uniforms.uTexReady.value = 0;
          if (this._panoMat.uniforms.uAliveTex) this._panoMat.uniforms.uAliveTex.value = null;
          if (this._panoMat.uniforms.uHasAlive) this._panoMat.uniforms.uHasAlive.value = 0.0;
          if (this._panoMat.uniforms.uSkyTex) this._panoMat.uniforms.uSkyTex.value = null;
          if (this._panoMat.uniforms.uHasSky) this._panoMat.uniforms.uHasSky.value = 0.0;
          if (this._skyTex) {
            try { this._skyTex.dispose(); } catch (_) {}
            this._skyTex = null;
            this._skyTexUrl = '';
          }
        }
      }
      updated++;
    }
    this._manifestLoaded = updated > 0;
    this._manifestRev = reg.rev || '';
    this._manifestAssetBaseUrl = reg.assetBaseUrl || ASSETS_BASE_URL;
    this._manifestToken = token || '';

    const normalizedCur = normalizeSpatialEnvId(this.envId);
    if (normalizedCur !== this.envId) {
      this.setEnvironment(normalizedCur);
    } else if (updated > 0 && isReal6DofRoomId(this.envId)) {
      this._applyRealRoomConfig(this.envId);
    }
    if (emitCatalog && this._onCatalogUpdated) {
      try {
        this._onCatalogUpdated(reg.catalog || getSpatialEnvCatalog(), {
          rev: this._manifestRev,
          assetBaseUrl: this._manifestAssetBaseUrl,
          source,
        });
      } catch (_) {}
    }
    return this._manifestLoaded;
  }

  applyRoomsManifest(manifestJson, opts = {}) {
    if (!manifestJson || typeof manifestJson !== 'object') return false;
    const reg = registerDynamicRoomsFromManifest(manifestJson, opts.assetBaseUrl || '', {
      token: opts.token || '',
      rev: opts.rev || '',
      merge: Boolean(opts.merge),
      source: opts.source || (opts.assetBaseUrl ? 'remote' : 'manual'),
    });
    return this._applyRegisteredRooms(reg, {
      source: opts.source || (opts.assetBaseUrl ? 'remote' : 'manual'),
      emitCatalog: opts.emitCatalog !== false,
      merge: Boolean(opts.merge),
      token: opts.token || '',
    });
  }

  async refreshRoomsManifest({ serverBaseUrl = '', token = '', force = true, timeoutMs = 5000, fetchImpl = null } = {}) {
    const seq = ++this._manifestRefreshSeq;
    const res = await refreshRoomsManifest({
      serverBaseUrl,
      token,
      force,
      timeoutMs,
      fetchImpl,
    });
    if (this._disposed || seq !== this._manifestRefreshSeq) {
      return { ...res, stale: true };
    }
    if (res.ok && res.entries && res.entries.size > 0) {
      this._applyRegisteredRooms(res, {
        source: res.source,
        emitCatalog: true,
        merge: false,
        token: res.token,
      });
    } else if (this._onCatalogUpdated) {
      try {
        this._onCatalogUpdated(res.catalog || getSpatialEnvCatalog(), {
          rev: this._manifestRev,
          assetBaseUrl: this._manifestAssetBaseUrl,
          source: res.source || 'fallback',
        });
      } catch (_) {}
    }
    return res;
  }

  getRoomManifestEntry(envId) {
    const id = normalizeSpatialEnvId(envId);
    const dyn = getDynamicRoomEntry(id);
    if (dyn && _dynamicRooms.get(id)?.isLocalScan) {
      return dyn;
    }
    return this._roomManifest.get(id) || dyn || null;
  }

  invalidateLocalRoomCache(envId) {
    const id = String(envId || '').trim().toLowerCase();
    if (!id) return;
    this._roomManifest.delete(id);
    this._depthShellCache.delete(id);
    if (this._panoTextureCache) this._panoTextureCache.delete(id);
    if (this.envId === id && isReal6DofRoomId(id)) {
      this._applyRealRoomConfig(id);
    }
  }

  getRoomShellInfo() {
    const entry = this.getRoomManifestEntry(this.envId);
    let loadedPropsCount = 0;
    for (const pe of this._activePropEntries) {
      if (pe.loaded) loadedPropsCount++;
    }
    let loadedMeshesCount = 0;
    let totalMeshTriangles = 0;
    for (const me of this._activeMeshEntries) {
      if (me.geomLoaded) {
        totalMeshTriangles += Math.floor((me.indexCount || 0) / 3);
      }
      if (me.loaded) loadedMeshesCount++;
    }
    return {
      envId: this.envId,
      isRealRoom: isReal6DofRoomId(this.envId),
      hasDepthDisplaced: Boolean(this._activeShellHasDepth),
      exactRoomBox: Boolean(this._activeRoomBox),
      full3dArch: Boolean(entry?.full3dArch),
      shellVertexCount: this._panoGeom ? this._panoGeom.getAttribute('position').count : 0,
      meshGrid: [ROOM_SHELL_SEGMENTS_W, ROOM_SHELL_SEGMENTS_H],
      activePropsCount: this._activePropEntries.length,
      loadedPropsCount,
      activeMeshesCount: this._activeMeshEntries.length,
      loadedMeshesCount,
      totalMeshTriangles,
      meshesVisible: Boolean(this._roomMeshesGroup?.visible),
      immersiveTheater: Boolean(this._immersiveTheater),
      manifestLoaded: this._manifestLoaded,
      manifestRev: this._manifestRev,
      manifestAssetBaseUrl: this._manifestAssetBaseUrl,
      catalogCount: getSpatialEnvCatalog().length,
      floorY: entry ? entry.floorY : (this.envId === 'calib_room' ? -0.55 : -1.20),
      panoTexReady: Boolean(this._panoMat?.uniforms?.uTexReady?.value === 1),
      roomCacheStats: { ...this._roomCacheStats },
    };
  }

  _applyShellPositions(positions, fromDepthMap) {
    if (!this._panoGeom || !positions) return;
    const attr = this._panoGeom.getAttribute('position');
    if (attr && attr.array.length === positions.length) {
      attr.array.set(positions);
      attr.needsUpdate = true;
      this._panoGeom.computeBoundingSphere();
      this._activeShellHasDepth = Boolean(fromDepthMap);
    }
  }

  _ensureRoomDepthShell(envId, entry) {
    let shellEntry = this._depthShellCache.get(envId);
    if (shellEntry) {
      this._applyShellPositions(shellEntry.positions, shellEntry.fromDepthMap);
      if (shellEntry.fromDepthMap || shellEntry.loading) {
        return;
      }
    } else {
      // Instant metric 3D room shell (rx=4.0m, floorY=-1.35m, ceilY=+2.2m, rz=4.8m) before depth PNG arrives
      const fallbackPos = buildMetricRoomShellPositions(this._shellUnitDirs, {
        rx: entry?.rx ?? 4.0,
        rz: entry?.rz ?? 4.8,
        floorY: entry?.floorY ?? -1.35,
        ceilY: entry?.ceilY ?? 2.2,
      });
      shellEntry = { positions: fallbackPos, fromDepthMap: false, loading: false };
      this._depthShellCache.set(envId, shellEntry);
      this._applyShellPositions(fallbackPos, false);
    }

    if (typeof Image === 'undefined' || typeof document === 'undefined') return;
    const depthSpec = this._buildRoomAssetFetchSpec(
      entry?.depth || entry?.depthUrl,
      envId,
      entry?.version,
      entry?.depthUrl
    );
    if (!depthSpec.primaryUrl && !depthSpec.cacheKeyUrl) return;
    const myEpoch = this._serverEpoch;
    shellEntry.loading = true;
    this._loadImageWithCache(
      depthSpec,
      'image/png',
      (img) => {
        if (this._serverEpoch !== myEpoch) return;
        shellEntry.loading = false;
        try {
          const w = Math.min(512, Math.max(16, img.naturalWidth || img.width || 512));
          const h = Math.min(256, Math.max(16, img.naturalHeight || img.height || 256));
          const cv = document.createElement('canvas');
          cv.width = w;
          cv.height = h;
          const ctx = cv.getContext('2d', { willReadFrequently: true });
          if (!ctx) return;
          ctx.drawImage(img, 0, 0, w, h);
          const imgData = ctx.getImageData(0, 0, w, h);
          const displaced = displaceRoomShellByDepth(
            this._shellUnitDirs,
            this._shellUvs,
            imgData.data,
            w,
            h,
            {
              dMinM: entry.dMinM,
              dMaxM: entry.dMaxM,
              floorY: entry.floorY,
              channels: 4,
            }
          );
          shellEntry.positions = displaced;
          shellEntry.fromDepthMap = true;
          if (this.envId === envId) {
            this._applyShellPositions(displaced, true);
          }
          if (this._onAssetLoaded) this._onAssetLoaded(envId);
        } catch (_) {
          // Keep metric 3D room shell cleanly active on canvas/CORS failure
        }
      },
      () => {
        if (this._serverEpoch !== myEpoch) return;
        shellEntry.loading = false;
        // Metric 3D room shell fallback stays cleanly active (and retries automatically when server connects!)
      }
    );
  }

  _clearActiveRoomMeshes() {
    for (const item of this._activeMeshEntries) {
      if (item.meshObj) this._roomMeshesGroup.remove(item.meshObj);
      if (item.shadowMesh) this._roomMeshesGroup.remove(item.shadowMesh);
      if (item.mat) item.mat.dispose();
    }
    this._activeMeshEntries.length = 0;
  }

  _loadSm3dGeometry(specOrUrl, onReady) {
    const fetchSpec = (specOrUrl && typeof specOrUrl === 'object')
      ? specOrUrl
      : {
        primaryUrl: String(specOrUrl || ''),
        urls: specOrUrl ? [String(specOrUrl)] : [],
        cacheKeyUrl: '',
        allowNetwork: Boolean(specOrUrl),
        usePersistentCache: false,
      };
    const cacheKey = fetchSpec.cacheKeyUrl || fetchSpec.primaryUrl;
    if (!cacheKey) return;
    let entry = this._sm3dGeomCache.get(cacheKey);
    if (entry) {
      if (entry.ready && entry.geom) {
        onReady(entry);
      } else if (!entry.failed && entry.promise) {
        entry.promise.then((res) => {
          if (res && res.ready && res.geom && !this._disposed) onReady(res);
        });
      }
      return;
    }
    if (typeof fetch !== 'function' && !fetchSpec.cacheKeyUrl) return;
    entry = { geom: null, parsed: null, ready: false, failed: false, promise: null };
    this._sm3dGeomCache.set(cacheKey, entry);
    const decodeSm3d = async ({ arrayBuffer, fromCache, cacheWrite }) => {
      try {
        const parsed = parseSm3dBuffer(arrayBuffer);
        if (cacheWrite) {
          await this._persistRoomAssetCache(cacheWrite);
        }
        return parsed;
      } catch (parseErr) {
        if (fromCache) {
          await this._evictRoomAssetCache(fetchSpec.cacheKeyUrl);
          const fresh = await this._fetchRoomAssetBytes(fetchSpec, 'application/octet-stream', { skipCacheRead: true });
          const parsedFresh = parseSm3dBuffer(fresh.arrayBuffer);
          if (fresh.cacheWrite) {
            await this._persistRoomAssetCache(fresh.cacheWrite);
          }
          return parsedFresh;
        }
        throw parseErr;
      }
    };
    entry.promise = this._fetchRoomAssetBytes(fetchSpec, 'application/octet-stream')
      .then((fetched) => {
        if (this._disposed) return null;
        return decodeSm3d(fetched);
      })
      .then((parsed) => {
        if (!parsed || this._disposed) return null;
        const geom = buildSm3dBufferGeometry(parsed);
        entry.parsed = parsed;
        entry.geom = geom;
        entry.ready = true;
        this._disposables.push(geom);
        return entry;
      })
      .catch(() => {
        entry.failed = true;
        if (this._sm3dGeomCache.get(cacheKey) === entry) {
          this._sm3dGeomCache.delete(cacheKey);
        }
        return null;
      });
    entry.promise.then((res) => {
      if (res && res.ready && res.geom && !this._disposed) onReady(res);
    });
  }

  _loadSm3dTexture(specOrUrl, onDone) {
    const fetchSpec = (specOrUrl && typeof specOrUrl === 'object')
      ? specOrUrl
      : {
        primaryUrl: String(specOrUrl || ''),
        urls: specOrUrl ? [String(specOrUrl)] : [],
        cacheKeyUrl: '',
        allowNetwork: Boolean(specOrUrl),
        usePersistentCache: false,
      };
    const cacheKey = fetchSpec.cacheKeyUrl || fetchSpec.primaryUrl;
    if (!cacheKey) {
      onDone(null, false);
      return;
    }
    if (typeof Image === 'undefined' || typeof document === 'undefined') {
      onDone(null, false);
      return;
    }
    let entry = this._sm3dTexCache.get(cacheKey);
    if (entry) {
      if (entry.ready) {
        onDone(entry.tex, true);
      } else if (entry.failed) {
        onDone(null, false);
      } else {
        entry.callbacks.push(onDone);
      }
      return;
    }
    entry = { tex: null, ready: false, failed: false, callbacks: [onDone] };
    this._sm3dTexCache.set(cacheKey, entry);
    this._loadTextureWithCache(
      fetchSpec,
      'image/jpeg',
      (tex) => {
        if (this._disposed) {
          tex.dispose();
          return;
        }
        // LOCKED .sm3d v1 UV contract: (0, 0) = top-left of JPEG texture -> flipY MUST be false!
        tex.flipY = false;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.anisotropy = this._maxAnisotropy;
        // Linear-matched with ROOM_MESH_FS & renderer.outputColorSpace = LinearSRGBColorSpace (matches uPanoTex)
        tex.colorSpace = THREE.NoColorSpace;
        tex.needsUpdate = true;
        entry.tex = tex;
        entry.ready = true;
        this._disposables.push(tex);
        const cbs = entry.callbacks.splice(0);
        for (const cb of cbs) cb(tex, true);
      },
      () => {
        entry.failed = true;
        if (this._sm3dTexCache.get(cacheKey) === entry) {
          this._sm3dTexCache.delete(cacheKey);
        }
        const cbs = entry.callbacks.splice(0);
        for (const cb of cbs) cb(null, false);
      }
    );
  }

  _evictRoomMeshCachesToBudget(keepEnvId) {
    const keep = String(keepEnvId || '');
    if (keep) {
      this._cachedMeshRoomOrder = this._cachedMeshRoomOrder.filter((id) => id !== keep);
      this._cachedMeshRoomOrder.push(keep);
    }
    const activeUrls = new Set();
    for (const id of this._cachedMeshRoomOrder.slice(-this._maxCachedMeshRooms)) {
      const urls = this._cachedMeshUrlsByRoom.get(id);
      if (urls) {
        for (const u of urls) activeUrls.add(u);
      }
    }
    while (this._cachedMeshRoomOrder.length > this._maxCachedMeshRooms) {
      const evictEnv = this._cachedMeshRoomOrder.shift();
      if (!evictEnv || evictEnv === keep) continue;
      const urls = this._cachedMeshUrlsByRoom.get(evictEnv);
      this._cachedMeshUrlsByRoom.delete(evictEnv);
      if (!urls) continue;
      for (const u of urls) {
        if (activeUrls.has(u)) continue;
        const texEntry = this._sm3dTexCache.get(u);
        if (texEntry) {
          if (texEntry.tex && typeof texEntry.tex.dispose === 'function') {
            try { texEntry.tex.dispose(); } catch (_) {}
          }
          this._sm3dTexCache.delete(u);
        }
        const geomEntry = this._sm3dGeomCache.get(u);
        if (geomEntry) {
          if (geomEntry.geom && typeof geomEntry.geom.dispose === 'function') {
            try { geomEntry.geom.dispose(); } catch (_) {}
          }
          this._sm3dGeomCache.delete(u);
        }
      }
    }
  }

  _syncRoomMeshes(envId, entry) {
    this._clearActiveRoomMeshes();
    if (this._externalGpuManaged || !entry || !Array.isArray(entry.meshes) || entry.meshes.length === 0) {
      this._roomMeshesGroup.visible = false;
      return;
    }
    const roomUrls = new Set();
    const resolvedMeshSpecs = entry.meshes.map((spec) => {
      const meshFetch = this._buildRoomAssetFetchSpec(spec.mesh || spec.meshUrl, envId, entry.version, spec.meshUrl);
      const texFetch = (spec.texture || spec.textureUrl)
        ? this._buildRoomAssetFetchSpec(spec.texture || spec.textureUrl, envId, entry.version, spec.textureUrl)
        : null;
      const normFetch = (spec.normal || spec.normalUrl)
        ? this._buildRoomAssetFetchSpec(spec.normal || spec.normalUrl, envId, entry.version, spec.normalUrl)
        : null;
      const ormFetch = (spec.orm || spec.ormUrl)
        ? this._buildRoomAssetFetchSpec(spec.orm || spec.ormUrl, envId, entry.version, spec.ormUrl)
        : null;
      const mKey = meshFetch.cacheKeyUrl || meshFetch.primaryUrl;
      const tKey = texFetch ? (texFetch.cacheKeyUrl || texFetch.primaryUrl) : '';
      const nKey = normFetch ? (normFetch.cacheKeyUrl || normFetch.primaryUrl) : '';
      const oKey = ormFetch ? (ormFetch.cacheKeyUrl || ormFetch.primaryUrl) : '';
      if (mKey) roomUrls.add(mKey);
      if (tKey) roomUrls.add(tKey);
      if (nKey) roomUrls.add(nKey);
      if (oKey) roomUrls.add(oKey);
      return { spec, meshFetch, texFetch, normFetch, ormFetch };
    });
    this._cachedMeshUrlsByRoom.set(envId, roomUrls);
    this._evictRoomMeshCachesToBudget(envId);
    this._roomMeshesGroup.visible = !this._immersiveTheater;
    const exposure = Number.isFinite(entry.exposure) ? entry.exposure : 0.98;
    // Manifest-driven physical PBR key lighting (R1 generic — no hardcoded room switches!)
    const lt = entry.lighting || {};
    const rawKd = Array.isArray(lt.keyDir) && lt.keyDir.length >= 3 ? lt.keyDir : [0.20, 0.65, -0.73];
    const keyDir = new THREE.Vector3(
      Number(rawKd[0]) || 0.0,
      Math.max(0.48, Number(rawKd[1]) || 0.62),
      Number(rawKd[2]) || -0.70
    ).normalize();
    const rawKr = Array.isArray(lt.keyRgb) && lt.keyRgb.length >= 3 ? lt.keyRgb : [1.0, 0.97, 0.93];
    const krMean = Math.max(0.35, ((Number(rawKr[0]) || 1.0) + (Number(rawKr[1]) || 1.0) + (Number(rawKr[2]) || 1.0)) / 3.0);
    const keyScale = lt.daylight === false ? 1.55 : 2.18;
    const keyColor = new THREE.Vector3(
      Math.min(2.65, Math.max(1.20, ((Number(rawKr[0]) || 1.0) / krMean) * keyScale)),
      Math.min(2.65, Math.max(1.20, ((Number(rawKr[1]) || 1.0) / krMean) * keyScale)),
      Math.min(2.65, Math.max(1.20, ((Number(rawKr[2]) || 1.0) / krMean) * keyScale))
    );
    // Dark rooms (night deck, cinema): the furniture key follows the panorama's measured brightness, so props are lit
    // like the floor next to them instead of like daytime. Rooms at or above meanLumaLin 0.2 keep the full key.
    const sceneLuma = Number(lt.meanLumaLin);
    const keyGain = Number.isFinite(sceneLuma) && sceneLuma > 0 ? Math.min(1.0, Math.max(0.3, sceneLuma / 0.2)) : 1.0;
    keyColor.multiplyScalar(keyGain);
    const hasSh9 = Array.isArray(lt.sh9) && lt.sh9.length === 9 && lt.sh9.every((c) => Array.isArray(c) && c.length >= 3);
    const sh9Vecs = Array.from({ length: 9 }, (_, idx) => {
      if (!hasSh9) return new THREE.Vector3(0, 0, 0);
      const c = lt.sh9[idx];
      return new THREE.Vector3(
        Number.isFinite(Number(c[0])) ? Number(c[0]) : 0,
        Number.isFinite(Number(c[1])) ? Number(c[1]) : 0,
        Number.isFinite(Number(c[2])) ? Number(c[2]) : 0
      );
    });
    const activePanoTex = this._panoMat?.uniforms?.uTexReady?.value > 0.5 ? this._panoMat.uniforms.uPanoTex.value : null;

    for (const { spec, meshFetch, texFetch, normFetch, ormFetch } of resolvedMeshSpecs) {
      const [px, py, pz] = spec.pos;
      const isThinFoliage = Boolean(spec.doubleSided)
        || /(plant|palm|leaf|leaves|foliage|fern|tree|monstera|olive|ficus|flower|botanical)/i.test(spec.id || spec.mesh || '');
      const h = this._hdrHarmony;
      const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: ROOM_MESH_VS,
        fragmentShader: ROOM_MESH_FS,
        uniforms: {
          uAlbedoTex: { value: null },
          uNormalTex: { value: null },
          uOrmTex: { value: null },
          uEnvErp: { value: activePanoTex },
          uHasTex: { value: 0.0 },
          uHasNormal: { value: 0.0 },
          uHasOrm: { value: 0.0 },
          uHasEnv: { value: activePanoTex ? 1.0 : 0.0 },
          uMaxMip: { value: 9.0 },
          uExposure: { value: exposure * (this._envDim ?? 1.0) * (this._switchFade ?? 1.0) },
          uKeyDir: { value: keyDir.clone() },
          uKeyColor: { value: keyColor.clone() },
          uHdrActive: { value: h.hdrActive },
          uRoomHdrPeak: { value: h.roomHdrPeak },
          uVideoTint: { value: h.videoTint.clone() },
          uVideoLuma: { value: h.videoLuma },
          uUserBright: { value: h.userBright },
          uWinCenterW: { value: h.winCenterW.clone() },
          uScRgbOutput: { value: h.scRgbOutput },
          uHasSh9: { value: hasSh9 ? 1.0 : 0.0 },
          uSh9: { value: sh9Vecs.map((v) => v.clone()) },
          uBakedGi: { value: spec.bakedGi ? 1.0 : 0.0 },
        },
        side: isThinFoliage ? THREE.DoubleSide : THREE.FrontSide,
        depthTest: true,
        depthWrite: true,
      });

      const meshObj = new THREE.Mesh(this._roomMeshPlaceholderGeom, mat);
      meshObj.name = spec.id;
      meshObj.position.set(px, py, pz);
      meshObj.rotation.y = (spec.yawDeg * Math.PI) / 180;
      meshObj.scale.setScalar(spec.scale);
      meshObj.renderOrder = -8;
      meshObj.visible = false;

      const hasShadowDisc = Number.isFinite(spec.shadowRadiusM) && spec.shadowRadiusM > 0.01;
      const shadowRadius = hasShadowDisc ? spec.shadowRadiusM : 0.0;
      const shadowMesh = hasShadowDisc
        ? new THREE.Mesh(this._propShadowGeom, this._roomMeshShadowMat)
        : null;
      if (shadowMesh) {
        shadowMesh.name = `${spec.id}_shadow`;
        shadowMesh.position.set(px, py + 0.004, pz);
        shadowMesh.rotation.y = (spec.yawDeg * Math.PI) / 180;
        shadowMesh.scale.set(shadowRadius * 2, 1, shadowRadius * 2);
        shadowMesh.renderOrder = -9;
        shadowMesh.visible = false;
        this._roomMeshesGroup.add(shadowMesh, meshObj);
      } else {
        this._roomMeshesGroup.add(meshObj);
      }

      const skipHeavyPbrMaps = Boolean(this._mobilePerf);
      const hasTexSpec = Boolean(texFetch && (texFetch.cacheKeyUrl || texFetch.primaryUrl));
      const hasNormSpec = Boolean(normFetch && (normFetch.cacheKeyUrl || normFetch.primaryUrl));
      const hasOrmSpec = Boolean(ormFetch && (ormFetch.cacheKeyUrl || ormFetch.primaryUrl));
      const rec = {
        spec,
        mat,
        meshObj,
        shadowMesh,
        geomLoaded: false,
        texSettled: !hasTexSpec,
        normalSettled: skipHeavyPbrMaps || !hasNormSpec,
        ormSettled: skipHeavyPbrMaps || !hasOrmSpec,
        texLoaded: false,
        loaded: false,
        vertexCount: 0,
        indexCount: 0,
        baseExposure: exposure,
      };
      this._activeMeshEntries.push(rec);

      const tryReveal = () => {
        if (this._disposed || this.envId !== envId || !this._activeMeshEntries.includes(rec)) return;
        if (rec.geomLoaded && rec.texSettled && rec.normalSettled && rec.ormSettled) {
          meshObj.visible = true;
          if (shadowMesh) shadowMesh.visible = true;
          rec.loaded = true;
          if (this._onAssetLoaded) this._onAssetLoaded(envId);
        }
      };

      this._loadSm3dGeometry(meshFetch, (geomEntry) => {
        if (this._disposed || this.envId !== envId || !this._activeMeshEntries.includes(rec)) return;
        meshObj.geometry = geomEntry.geom;
        rec.geomLoaded = true;
        rec.vertexCount = geomEntry.parsed ? geomEntry.parsed.vertexCount : 0;
        rec.indexCount = geomEntry.parsed ? geomEntry.parsed.indexCount : 0;
        // Fit oriented contact AO shadow to real parsed .sm3d mesh footprint bbox + yawDeg when elongated or larger than shadowRadiusM
        const bMin = geomEntry.parsed?.bboxMin;
        const bMax = geomEntry.parsed?.bboxMax;
        if (shadowMesh && Array.isArray(bMin) && Array.isArray(bMax) && bMin.length >= 3 && bMax.length >= 3) {
          const sc = Math.max(0.1, Number(spec.scale) || 1.0);
          const spanX = Math.max(0, (bMax[0] - bMin[0]) * 0.5 * sc);
          const spanZ = Math.max(0, (bMax[2] - bMin[2]) * 0.5 * sc);
          const aspect = spanZ > 1e-4 ? (spanX / spanZ) : 1.0;
          const isElongated = aspect > 1.22 || aspect < 0.82;
          const exceedsRadius = (spanX * 1.15 > shadowRadius) || (spanZ * 1.15 > shadowRadius);
          if (isElongated || exceedsRadius) {
            const cxL = (bMin[0] + bMax[0]) * 0.5 * sc;
            const czL = (bMin[2] + bMax[2]) * 0.5 * sc;
            const yawR = ((Number(spec.yawDeg) || 0) * Math.PI) / 180;
            const cY = Math.cos(yawR);
            const sY = Math.sin(yawR);
            const wxOff = cxL * cY + czL * sY;
            const wzOff = -cxL * sY + czL * cY;
            const halfX = Math.max(spanX * 1.18, isElongated ? shadowRadius * sc * 0.72 : shadowRadius, 0.14);
            const halfZ = Math.max(spanZ * 1.18, isElongated ? shadowRadius * sc * 0.72 : shadowRadius, 0.14);
            shadowMesh.position.set(px + wxOff, py + 0.004, pz + wzOff);
            shadowMesh.rotation.y = yawR;
            shadowMesh.scale.set(halfX * 2.0, 1.0, halfZ * 2.0);
          }
        }
        tryReveal();
      });

      if (hasTexSpec) {
        this._loadSm3dTexture(texFetch, (tex, ok) => {
          if (this._disposed || this.envId !== envId || !this._activeMeshEntries.includes(rec)) return;
          if (ok && tex) {
            mat.uniforms.uAlbedoTex.value = tex;
            mat.uniforms.uHasTex.value = 1.0;
            rec.texLoaded = true;
          }
          rec.texSettled = true;
          tryReveal();
        });
      }

      if (hasNormSpec && !skipHeavyPbrMaps) {
        this._loadSm3dTexture(normFetch, (tex, ok) => {
          if (this._disposed || this.envId !== envId || !this._activeMeshEntries.includes(rec)) return;
          if (ok && tex) {
            mat.uniforms.uNormalTex.value = tex;
            mat.uniforms.uHasNormal.value = 1.0;
          }
          rec.normalSettled = true;
          tryReveal();
        });
      }

      if (hasOrmSpec && !skipHeavyPbrMaps) {
        this._loadSm3dTexture(ormFetch, (tex, ok) => {
          if (this._disposed || this.envId !== envId || !this._activeMeshEntries.includes(rec)) return;
          if (ok && tex) {
            mat.uniforms.uOrmTex.value = tex;
            mat.uniforms.uHasOrm.value = 1.0;
          }
          rec.ormSettled = true;
          tryReveal();
        });
      }
    }
  }

  _clearActiveProps() {
    for (const item of this._activePropEntries) {
      if (item.quadMesh) this._propsGroup.remove(item.quadMesh);
      if (item.shadowMesh) this._propsGroup.remove(item.shadowMesh);
      if (item.mat) item.mat.dispose();
    }
    this._activePropEntries.length = 0;
  }

  _syncRoomProps(envId, entry) {
    this._clearActiveProps();
    if (this._externalGpuManaged || !entry || !Array.isArray(entry.props) || entry.props.length === 0) {
      this._propsGroup.visible = false;
      return;
    }
    this._propsGroup.visible = !this._immersiveTheater;
    const floorY = Number.isFinite(entry.floorY) ? entry.floorY : -1.35;

    for (const prop of entry.props) {
      const [px, py, pz] = prop.pos;
      const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: PROP_QUAD_VS,
        fragmentShader: PROP_QUAD_FS,
        uniforms: {
          uPropTex: { value: null },
          uOpacity: { value: 1.0 },
        },
        side: THREE.DoubleSide,
        transparent: true,
        depthTest: true,
        depthWrite: false,
      });
      const quadMesh = new THREE.Mesh(this._propUnitQuadGeom, mat);
      quadMesh.position.set(px, py, pz);
      quadMesh.scale.set(prop.widthM, prop.heightM, 1);
      quadMesh.rotation.y = (prop.yawDeg * Math.PI) / 180;
      quadMesh.renderOrder = -6;
      quadMesh.visible = false; // Stay hidden until photorealistic RGBA PNG loads cleanly!

      const shadowMesh = new THREE.Mesh(this._propShadowGeom, this._propShadowMat);
      shadowMesh.position.set(px, floorY + 0.006, pz);
      const sw = Math.max(0.28, prop.widthM * 0.72);
      shadowMesh.scale.set(sw, 1, sw * 0.85);
      shadowMesh.renderOrder = -7;
      shadowMesh.visible = false;

      this._propsGroup.add(shadowMesh, quadMesh);
      const rec = { prop, mat, quadMesh, shadowMesh, loaded: false };
      this._activePropEntries.push(rec);

      if (typeof Image === 'undefined' || typeof document === 'undefined') continue;
      const propSpec = this._buildRoomAssetFetchSpec(prop.file || prop.url, envId, entry.version, prop.url);
      const cacheKey = propSpec.cacheKeyUrl || propSpec.primaryUrl;
      if (!cacheKey) continue;
      const cached = this._propTexCache.get(cacheKey);
      if (cached) {
        if (cached.ready && cached.tex) {
          mat.uniforms.uPropTex.value = cached.tex;
          quadMesh.visible = true;
          shadowMesh.visible = true;
          rec.loaded = true;
        }
        continue;
      }

      const texEntry = { tex: null, ready: false, failed: false };
      this._propTexCache.set(cacheKey, texEntry);
      this._loadTextureWithCache(
        propSpec,
        'image/png',
        (tex) => {
          if (this._disposed) {
            tex.dispose();
            return;
          }
          tex.generateMipmaps = true;
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.anisotropy = this._maxAnisotropy;
          tex.colorSpace = THREE.NoColorSpace;
          tex.needsUpdate = true;
          texEntry.tex = tex;
          texEntry.ready = true;
          this._disposables.push(tex);
          if (this.envId === envId && this._activePropEntries.includes(rec)) {
            mat.uniforms.uPropTex.value = tex;
            quadMesh.visible = true;
            shadowMesh.visible = true;
            rec.loaded = true;
          }
          if (this._onAssetLoaded) this._onAssetLoaded(envId);
        },
        () => {
          texEntry.failed = true;
          if (this._propTexCache.get(cacheKey) === texEntry) {
            this._propTexCache.delete(cacheKey);
          }
        }
      );
    }
  }

  setExternalGpuManaged(managed) {
    const next = Boolean(managed);
    const changed = this._externalGpuManaged !== next;
    this._externalGpuManaged = next;
    if (next) {
      // Native Metal / GLES / Vulkan owns 100% of 3D room rendering -> ALWAYS hide ALL WebGL2 room & procedural groups
      // (prevents 1-3s alpine_terrace procedural flash during Qiyu/Android/iOS boot!) and evict duplicate 4K textures.
      if (this._panoBoxMesh) this._panoBoxMesh.visible = false;
      if (this._panoSkyMesh) this._panoSkyMesh.visible = false;
      if (this._roomMeshesGroup) this._roomMeshesGroup.visible = false;
      if (this._propsGroup) this._propsGroup.visible = false;
      if (this._alpineGroup) this._alpineGroup.visible = false;
      if (this._skyLoungeGroup) this._skyLoungeGroup.visible = false;
      if (this._skyMesh) this._skyMesh.visible = false;
      if (this._mtnGroup) this._mtnGroup.visible = false;
      if (this._floorMesh) this._floorMesh.visible = false;
      if (this._loungeGroup) this._loungeGroup.visible = false;
      if (this._calibGroup) this._calibGroup.visible = false;
      if (!changed) return next;
      this._clearActiveRoomMeshes();
      this._clearActiveProps();
      if (this._panoMat?.uniforms?.uPanoTex) {
        this._panoMat.uniforms.uPanoTex.value = null;
        this._panoMat.uniforms.uTexReady.value = 0;
      }
      for (const entry of this._panoCache.values()) {
        if (entry?.tex && typeof entry.tex.dispose === 'function') {
          try { entry.tex.dispose(); } catch (_) {}
        }
      }
      this._panoCache.clear();
      for (const entry of this._sm3dTexCache.values()) {
        if (entry?.tex && typeof entry.tex.dispose === 'function') {
          try { entry.tex.dispose(); } catch (_) {}
        }
      }
      this._sm3dTexCache.clear();
    } else if (changed) {
      this.setEnvironment(this.envId);
    }
    return next;
  }

  _applyRealRoomConfig(envId) {
    const entry = this.getRoomManifestEntry(envId);
    if (!entry) return;
    this._panoSkyMesh.rotation.y = (entry.yawOffsetDeg * Math.PI) / 180;
    this._panoBaseExposure = entry.exposure;
    this._panoMat.uniforms.uExposure.value = entry.exposure * (this._envDim ?? 1.0) * (this._switchFade ?? 1.0);
    this._panoMat.uniforms.uFallbackTheme.value = entry.fallbackTheme;
    const uCenter = (((0.75 + (Number(entry.yawOffsetDeg) || 0) / 360) % 1) + 1) % 1;
    this._panoMat.uniforms.uCenterOffset.value = uCenter;
    // Full 6DoF room shells (cozy_pink_bedroom, seaside_villa_suite) write depth directly so foreground 3D meshes &
    // spatial video subject depth-test cleanly; alpine_terrace/sky_lounge keep depthWrite=false so their 1:1
    // architectural cedar deck / oak lounge overlays never Z-fight against the outer shell.
    const hasProceduralDeck = envId === 'alpine_terrace' || envId === 'sky_lounge';
    const isFull3dArch = Boolean(entry.full3dArch);
    this._panoMat.depthWrite = !hasProceduralDeck && !isFull3dArch;
    this._panoMat.depthTest = !isFull3dArch;
    if (this._panoMat?.uniforms?.uFull3dSkyOnly) {
      this._panoMat.uniforms.uFull3dSkyOnly.value = isFull3dArch ? 1.0 : 0.0;
    }

    const rb = entry.roomBox;
    const useExactBox = Boolean(
      !hasProceduralDeck &&
      rb &&
      Number.isFinite(Number(rb.front)) &&
      Number.isFinite(Number(rb.back)) &&
      Number.isFinite(Number(rb.left)) &&
      Number.isFinite(Number(rb.right))
    );
    if (this._panoMat?.uniforms?.uRainAmt) this._panoMat.uniforms.uRainAmt.value = Number(entry?.rainAmt) || 0;
    if (this._panoMat?.uniforms?.uSnowAmt) this._panoMat.uniforms.uSnowAmt.value = Number(entry?.snowAmt) || 0;
    if (this._panoMat?.uniforms?.uOutsideInf) this._panoMat.uniforms.uOutsideInf.value = entry?.outsideInf ? 1.0 : 0.0;
    if (this._externalGpuManaged) {
      this._activeRoomBox = useExactBox ? rb : null;
      this._activeShellHasDepth = Boolean(useExactBox || entry.depthUrl);
      this._panoBoxMesh.visible = false;
      this._panoSkyMesh.visible = false;
      this._clearActiveRoomMeshes();
      this._clearActiveProps();
      return;
    }
    if (useExactBox) {
      const polySig = Array.isArray(rb.polygon) ? rb.polygon.map((p) => `${p[0]},${p[1]}`).join(';') : '';
      const boxKey = `${rb.front}|${rb.back}|${rb.left}|${rb.right}|${rb.floorY}|${rb.ceilY}|${polySig}`;
      let boxGeom = this._boxGeomCache.get(boxKey);
      if (!boxGeom) {
        boxGeom = buildAnalyticalRoomBoxGeometry(rb);
        this._boxGeomCache.set(boxKey, boxGeom);
        this._disposables.push(boxGeom);
      }
      this._panoBoxMesh.geometry = boxGeom;
      this._panoBoxMesh.rotation.y = ((Number(rb.yawDeg) || 0) * Math.PI) / 180;
      this._panoBoxMesh.position.set(0, 0, 0);
      this._panoBoxMesh.visible = true;
      this._panoSkyMesh.visible = false;
      this._panoMat.uniforms.uUseAnalyticalErp.value = 1.0;
      this._activeRoomBox = rb;
      this._activeShellHasDepth = true;
    } else {
      this._panoBoxMesh.visible = false;
      this._panoSkyMesh.visible = true;
      this._panoMat.uniforms.uUseAnalyticalErp.value = 0.0;
      this._activeRoomBox = null;
      this._ensureRoomDepthShell(envId, entry);
    }

    this._ensurePanoTexture(envId, entry.panoUrl);
    this._ensureAliveTexture(envId, entry);
    this._ensureSkyTexture(envId, entry);
    this._syncRoomMeshes(envId, entry);
    this._syncRoomProps(envId, entry);
  }

  _ensurePanoTexture(envId, explicitUrl = '') {
    if (typeof Image === 'undefined' || typeof document === 'undefined') {
      if (this.envId === envId) {
        if (this._panoMat?.uniforms?.uPanoTex) this._panoMat.uniforms.uPanoTex.value = null;
        this._panoMat.uniforms.uTexReady.value = 0;
      }
      return;
    }
    const entryCfg = this.getRoomManifestEntry(envId);
    const panoSpec = this._buildRoomAssetFetchSpec(
      entryCfg?.erp || explicitUrl || entryCfg?.panoUrl || '',
      envId,
      entryCfg?.version,
      explicitUrl || entryCfg?.panoUrl || ''
    );
    const specKey = panoSpec.cacheKeyUrl || panoSpec.primaryUrl;
    if (!specKey) {
      if (this.envId === envId) {
        if (this._panoMat?.uniforms?.uPanoTex) this._panoMat.uniforms.uPanoTex.value = null;
        this._panoMat.uniforms.uTexReady.value = 0;
      }
      return;
    }
    const cacheKey = `${envId}::${specKey}`;
    const cached = this._panoCache.get(cacheKey);
    if (cached) {
      if (cached.ready && this.envId === envId) {
        this._panoMat.uniforms.uPanoTex.value = cached.tex;
        this._panoMat.uniforms.uTexReady.value = 1;
        for (const rec of this._activeMeshEntries) {
          if (rec?.mat?.uniforms?.uEnvErp) {
            rec.mat.uniforms.uEnvErp.value = cached.tex;
            rec.mat.uniforms.uHasEnv.value = 1.0;
          }
        }
      } else if (this.envId === envId) {
        this._panoMat.uniforms.uPanoTex.value = null;
        this._panoMat.uniforms.uTexReady.value = 0;
      }
      return;
    }

    const entry = { tex: null, ready: false };
    this._panoCache.set(cacheKey, entry);
    // Enforce software resource budget (`maxCachedRoomPanos`) LRU eviction in WebGL2 too
    while (this._panoCache.size > this._maxCachedRoomPanos) {
      const oldestKey = this._panoCache.keys().next().value;
      if (!oldestKey || oldestKey === cacheKey) break;
      const oldEntry = this._panoCache.get(oldestKey);
      this._panoCache.delete(oldestKey);
      if (oldEntry?.tex && typeof oldEntry.tex.dispose === 'function') {
        try { oldEntry.tex.dispose(); } catch (_) {}
      }
    }
    this._panoMat.uniforms.uPanoTex.value = null;
    this._panoMat.uniforms.uTexReady.value = 0;

    this._loadTextureWithCache(
      panoSpec,
      'image/jpeg',
      (tex) => {
        if (this._disposed) {
          tex.dispose();
          return;
        }
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.anisotropy = this._mobilePerf ? 1 : this._maxAnisotropy;
        tex.colorSpace = THREE.NoColorSpace;
        tex.needsUpdate = true;
        entry.tex = tex;
        entry.ready = true;
        this._disposables.push(tex);
        if (this.envId === envId) {
          this._panoMat.uniforms.uPanoTex.value = tex;
          this._panoMat.uniforms.uTexReady.value = 1;
          for (const rec of this._activeMeshEntries) {
            if (rec?.mat?.uniforms?.uEnvErp) {
              rec.mat.uniforms.uEnvErp.value = tex;
              rec.mat.uniforms.uHasEnv.value = 1.0;
            }
          }
        }
        if (this._onAssetLoaded) this._onAssetLoaded(envId);
      },
      () => {
        // Delete unready placeholder so connecting to remote server cleanly retries!
        if (this._panoCache.get(cacheKey) === entry) {
          this._panoCache.delete(cacheKey);
        }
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

  setImmersiveTheater(enabled) {
    this._immersiveTheater = Boolean(enabled);
    const ext = Boolean(this._externalGpuManaged);
    const isRealRoom = isReal6DofRoomId(this.envId);
    if (this._roomMeshesGroup) {
      this._roomMeshesGroup.visible = !ext && isRealRoom && !this._immersiveTheater && this._activeMeshEntries.length > 0;
    }
    if (this._propsGroup) {
      this._propsGroup.visible = !ext && isRealRoom && !this._immersiveTheater && this._activePropEntries.length > 0;
    }
    return this._immersiveTheater;
  }

  setEnvironment(rawEnvId) {
    const id = normalizeSpatialEnvId(rawEnvId);
    const envChanged = id !== this.envId;
    this.envId = id;
    if (envChanged && this._panoMat?.uniforms) {
      // Immediately clear previous room's pano/alive/sky texture bindings so old vistas can NEVER bleed on switch!
      if (this._panoMat.uniforms.uPanoTex) this._panoMat.uniforms.uPanoTex.value = null;
      if (this._panoMat.uniforms.uTexReady) this._panoMat.uniforms.uTexReady.value = 0;
      if (this._panoMat.uniforms.uAliveTex) this._panoMat.uniforms.uAliveTex.value = null;
      if (this._panoMat.uniforms.uHasAlive) this._panoMat.uniforms.uHasAlive.value = 0.0;
      if (this._panoMat.uniforms.uSkyTex) this._panoMat.uniforms.uSkyTex.value = null;
      if (this._panoMat.uniforms.uHasSky) this._panoMat.uniforms.uHasSky.value = 0.0;
    }
    if (id !== this._lastSwitchEnvId) {
      this._lastSwitchEnvId = id;
      if (this.switchFadeEnabled && isReal6DofRoomId(id)) {
        this._switchFade = 0.0;
        this._switchPending = true;
        this._switchReadyFrames = 0;
        this._switchStartMs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      } else {
        this._switchFade = 1.0;
        this._switchPending = false;
      }
    }

    const isAlpine = id === 'alpine_terrace';
    const isSkyLounge = id === 'sky_lounge';
    const isRealRoom = isReal6DofRoomId(id);
    const isCinema = id === 'vision_cinema';
    const isMountain = id === 'vision_mountain';
    const isCalib = id === 'calib_room';
    const isVoid = id === 'vision_void';

    const ext = Boolean(this._externalGpuManaged);
    this._panoSkyMesh.visible = !ext && isRealRoom && !this._activeRoomBox;
    this._panoSkyMesh.position.set(0, 0, 0);
    if (this._panoBoxMesh) {
      this._panoBoxMesh.visible = false;
      this._panoBoxMesh.position.set(0, 0, 0);
    }
    this._roomMeshesGroup.visible = !ext && isRealRoom && !this._immersiveTheater;
    this._propsGroup.visible = !ext && isRealRoom && !this._immersiveTheater;
    this._alpineGroup.visible = !ext && isAlpine;
    this._skyLoungeGroup.visible = !ext && isSkyLounge;
    this._skyMesh.visible = !ext && (isCinema || isMountain);
    this._mtnGroup.visible = !ext && (isCinema || isMountain);
    this._floorMesh.visible = !ext && (isCinema || isMountain || isVoid);
    this._loungeGroup.visible = !ext && isCinema;
    this._calibGroup.visible = !ext && isCalib;

    if (isRealRoom) {
      this._applyRealRoomConfig(id);
    } else {
      this._activeRoomBox = null;
      this._clearActiveRoomMeshes();
      this._clearActiveProps();
    }

    if (isCinema) {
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

  setHdrLightingHarmony({
    hdrActive,
    edrPeak,
    videoTint,
    videoLuma,
    userBright,
    winCenterW,
    scRgbOutput,
  } = {}) {
    const h = this._hdrHarmony;
    if (hdrActive !== undefined) {
      h.hdrActive = hdrActive ? 1.0 : 0.0;
    }
    const isHdr = h.hdrActive > 0.5;
    if (edrPeak !== undefined || hdrActive !== undefined) {
      const rawPeak = Number.isFinite(Number(edrPeak)) ? Number(edrPeak) : 1.0;
      h.roomHdrPeak = isHdr
        ? Math.max(1.0, Math.min(1.85, 1.0 + Math.max(0.0, rawPeak - 1.0) * 0.62))
        : 1.0;
    }
    if (videoTint) {
      const rx = Array.isArray(videoTint) ? Number(videoTint[0]) : Number(videoTint.x);
      const gy = Array.isArray(videoTint) ? Number(videoTint[1]) : Number(videoTint.y);
      const bz = Array.isArray(videoTint) ? Number(videoTint[2]) : Number(videoTint.z);
      h.videoTint.set(
        Number.isFinite(rx) ? Math.max(0.84, Math.min(1.18, rx)) : 1.0,
        Number.isFinite(gy) ? Math.max(0.84, Math.min(1.18, gy)) : 1.0,
        Number.isFinite(bz) ? Math.max(0.84, Math.min(1.18, bz)) : 1.0
      );
    }
    if (videoLuma !== undefined && Number.isFinite(Number(videoLuma))) {
      h.videoLuma = Math.max(0.06, Math.min(0.85, Number(videoLuma)));
    }
    if (userBright !== undefined && Number.isFinite(Number(userBright))) {
      h.userBright = Math.max(-0.35, Math.min(0.35, Number(userBright)));
    }
    if (winCenterW) {
      const wx = Array.isArray(winCenterW) ? Number(winCenterW[0]) : Number(winCenterW.x);
      const wy = Array.isArray(winCenterW) ? Number(winCenterW[1]) : Number(winCenterW.y);
      const wz = Array.isArray(winCenterW) ? Number(winCenterW[2]) : Number(winCenterW.z);
      if (Number.isFinite(wx) && Number.isFinite(wy) && Number.isFinite(wz)) {
        h.winCenterW.set(wx, wy, wz);
      }
    }
    if (scRgbOutput !== undefined) {
      h.scRgbOutput = scRgbOutput ? 1.0 : 0.0;
    }

    this._applyHdrHarmonyToMaterials();
    return h;
  }

  /** Claude branch: living-environment mask (water ripples / glints) for the active photoreal room, if it has one. */
  _ensureAliveTexture(envId, entry) {
    const u = this._panoMat?.uniforms;
    if (!u?.uHasAlive) return;
    if (typeof Image === 'undefined' || typeof document === 'undefined' || !(entry?.alive || entry?.aliveUrl)) {
      u.uHasAlive.value = 0.0;
      u.uAliveTex.value = null;
      return;
    }
    const aliveSpec = this._buildRoomAssetFetchSpec(
      entry.alive || entry.aliveUrl,
      envId,
      entry?.version,
      entry.aliveUrl || ''
    );
    const cacheKey = aliveSpec.cacheKeyUrl || aliveSpec.primaryUrl;
    if (!cacheKey) { u.uHasAlive.value = 0.0; u.uAliveTex.value = null; return; }
    const hit = this._aliveCache.get(cacheKey);
    if (hit?.ready) { u.uAliveTex.value = hit.tex; u.uHasAlive.value = 1.0; return; }
    u.uHasAlive.value = 0.0;
    u.uAliveTex.value = null;
    if (hit) return;
    const rec = { tex: null, ready: false };
    this._aliveCache.set(cacheKey, rec);
    this._loadTextureWithCache(
      aliveSpec,
      'image/png',
      (tex) => {
        if (this._disposed) { tex.dispose(); return; }
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.generateMipmaps = false;
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.colorSpace = THREE.NoColorSpace;
        tex.needsUpdate = true;
        rec.tex = tex;
        rec.ready = true;
        this._disposables.push(tex);
        if (this.envId === envId) { u.uAliveTex.value = tex; u.uHasAlive.value = 1.0; }
        if (this._onAssetLoaded) this._onAssetLoaded(envId);
      },
      () => {
        rec.failed = true;
        if (this._aliveCache.get(cacheKey) === rec) {
          this._aliveCache.delete(cacheKey);
        }
      }
    );
  }

  /**
   * Claude branch: living-sky plate. Only the current scene's plate stays in memory (about 9 MB of texture for a
   * 4096 x 555 band); leaving a sky scene frees it, coming back reloads the small JPEG.
   */
  _ensureSkyTexture(envId, entry) {
    const u = this._panoMat?.uniforms;
    if (!u?.uHasSky) return;
    const band = entry?.skyBand;
    this._skyTurnsPerHour = Number(entry?.skyTurnsPerHour) || 0;
    const rawSky = (entry?.sky && entry?.alive && band) ? entry.sky : (entry?.skyUrl || '');
    if (!rawSky || !band || typeof Image === 'undefined' || typeof document === 'undefined') {
      u.uHasSky.value = 0.0;
      u.uSkyTex.value = null;
      if (this._skyTex) { this._skyTex.dispose(); this._skyTex = null; this._skyTexUrl = ''; }
      this._skyLoadingUrl = '';
      return;
    }
    const skySpec = this._buildRoomAssetFetchSpec(rawSky, envId, entry?.version, entry?.skyUrl || '');
    const cacheKey = skySpec.cacheKeyUrl || skySpec.primaryUrl;
    if (!cacheKey) {
      u.uHasSky.value = 0.0;
      u.uSkyTex.value = null;
      return;
    }
    u.uSkyBand.value.x = band[0];
    u.uSkyBand.value.y = band[1];
    if (this._skyTex && this._skyTexUrl === cacheKey) { u.uSkyTex.value = this._skyTex; u.uHasSky.value = 1.0; return; }
    u.uHasSky.value = 0.0;
    u.uSkyTex.value = null;
    if (this._skyLoadingUrl === cacheKey) return;
    this._skyLoadingUrl = cacheKey;
    this._loadTextureWithCache(
      skySpec,
      'image/jpeg',
      (tex) => {
        if (this._disposed || this._skyLoadingUrl !== cacheKey) { tex.dispose(); return; }
        this._skyLoadingUrl = '';
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.anisotropy = this._mobilePerf ? 1 : this._maxAnisotropy;
        tex.colorSpace = THREE.NoColorSpace;
        tex.needsUpdate = true;
        if (this._skyTex) this._skyTex.dispose();
        this._skyTex = tex;
        this._skyTexUrl = cacheKey;
        if (this.envId === envId) { u.uSkyTex.value = tex; u.uHasSky.value = 1.0; }
        if (this._onAssetLoaded) this._onAssetLoaded(envId);
      },
      () => { if (this._skyLoadingUrl === cacheKey) this._skyLoadingUrl = ''; }
    );
  }

  /** Claude branch: advance the living-environment clock (seconds). */
  tickAlive(timeSec) {
    if (this._externalGpuManaged) return;
    this._tickSwitchFade();
    const u = this._panoMat?.uniforms;
    if (u?.uAliveTime) u.uAliveTime.value = (Number(timeSec) || 0) % 3600;
    if (u?.uSkyBand && this._skyTurnsPerHour > 0) {
      // Whole turns per hour from the unwrapped clock, so the phase never jumps.
      const ph = ((Number(timeSec) || 0) * this._skyTurnsPerHour / 3600) % 1;
      u.uSkyBand.value.z = ph < 0 ? ph + 1 : ph;
    }
  }

  /** Claude branch: theater dim multiplier (0.2..1) for the photoreal room shell and its PBR meshes. */
  setEnvDim(f) {
    const v = Math.max(0.2, Math.min(1.0, Number(f) || 1.0));
    if (Math.abs(v - this._envDim) < 1e-3) return this._envDim;
    this._envDim = v;
    this._applyRoomExposure();
    return this._envDim;
  }

  /** Room shell + PBR meshes exposure = base x theater dim x room-switch fade. */
  _applyRoomExposure() {
    const k = (this._envDim ?? 1.0) * (this._switchFade ?? 1.0);
    const pu = this._panoMat?.uniforms;
    if (pu?.uExposure && Number.isFinite(this._panoBaseExposure)) pu.uExposure.value = this._panoBaseExposure * k;
    for (let i = 0; i < this._activeMeshEntries.length; i++) {
      const rec = this._activeMeshEntries[i];
      const mu = rec?.mat?.uniforms;
      if (mu?.uExposure && Number.isFinite(rec.baseExposure)) mu.uExposure.value = rec.baseExposure * k;
    }
  }

  /** Room-switch fade: panorama decoded and, for depth-shell rooms, the depth shell built (or given up). */
  _isRoomReadyForFade(envId) {
    if (this._panoMat?.uniforms?.uTexReady?.value !== 1) return false;
    if (this._activeRoomBox) return true;
    const shell = this._depthShellCache?.get(envId);
    return !shell || shell.fromDepthMap === true || shell.loading === false;
  }

  _tickSwitchFade() {
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const dt = this._switchFadeLastMs ? Math.min(0.1, Math.max(0, (now - this._switchFadeLastMs) / 1000)) : 0;
    this._switchFadeLastMs = now;
    if (this._switchPending) {
      // A few frames after the texture flag so the upload is on screen; give up after 4 s (the placeholder fades in).
      if (this._isRoomReadyForFade(this.envId)) {
        this._switchReadyFrames = (this._switchReadyFrames || 0) + 1;
        if (this._switchReadyFrames >= 2) this._switchPending = false;
      } else if (now - this._switchStartMs > 4000) {
        this._switchPending = false;
      }
      return;
    }
    if (this._switchFade < 1.0) {
      this._switchFade = Math.min(1.0, this._switchFade + dt / 0.5);
      this._applyRoomExposure();
    }
  }

  getEnvDim() {
    return this._envDim;
  }

  _applyHdrHarmonyToMaterials() {
    const h = this._hdrHarmony;
    const pu = this._panoMat?.uniforms;
    if (pu) {
      pu.uHdrActive.value = h.hdrActive;
      pu.uRoomHdrPeak.value = h.roomHdrPeak;
      pu.uVideoTint.value.copy(h.videoTint);
      pu.uVideoLuma.value = h.videoLuma;
      pu.uUserBright.value = h.userBright;
      pu.uWinCenterW.value.copy(h.winCenterW);
      pu.uScRgbOutput.value = h.scRgbOutput;
    }
    for (let i = 0; i < this._activeMeshEntries.length; i++) {
      const mu = this._activeMeshEntries[i]?.mat?.uniforms;
      if (!mu) continue;
      mu.uHdrActive.value = h.hdrActive;
      mu.uRoomHdrPeak.value = h.roomHdrPeak;
      mu.uVideoTint.value.copy(h.videoTint);
      mu.uVideoLuma.value = h.videoLuma;
      mu.uUserBright.value = h.userBright;
      mu.uWinCenterW.value.copy(h.winCenterW);
      mu.uScRgbOutput.value = h.scRgbOutput;
    }
  }

  updateAirWallCue(airWallState) {
    const u = this._panoMat?.uniforms?.uAirWallPos;
    if (!u) return;
    if (airWallState && airWallState.intensity > 0.01 && Array.isArray(airWallState.wallPoint)) {
      u.value.set(
        Number(airWallState.wallPoint[0]) || 0,
        Number(airWallState.wallPoint[1]) || 0,
        Number(airWallState.wallPoint[2]) || 0,
        Math.max(0, Math.min(1, Number(airWallState.intensity) || 0))
      );
    } else {
      u.value.set(0, 0, 0, 0);
    }
  }

  applyRoomShellComfortOffset(camPos) {
    // True Full-Room 6DoF Rigid World Lock:
    // Room walls, floor, ceiling, 3D PBR furniture, and spatial video/3DGS NEVER slide away from each other
    // or diverge between left & right eyes in VR! Soft air-wall boundary clamping acts on the cyclopean head
    // position at the true architectural walls, keeping 100% locked 1:1 parallax everywhere inside the room.
    if (this._panoSkyMesh) this._panoSkyMesh.position.set(0, 0, 0);
    if (this._panoBoxMesh) this._panoBoxMesh.position.set(0, 0, 0);
    if (this._roomMeshesGroup) this._roomMeshesGroup.position.set(0, 0, 0);
    if (this._propsGroup) this._propsGroup.position.set(0, 0, 0);
    if (camPos && isReal6DofRoomId(this.envId)) {
      const aw = clampHeadPosToRoomAirWall(camPos, getRoomWalkableBounds(this.envId));
      this.updateAirWallCue(aw);
    } else {
      this.updateAirWallCue(null);
    }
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
    this._disposed = true;
    if (this._skyTex) { this._skyTex.dispose(); this._skyTex = null; }
    this._clearActiveRoomMeshes();
    this._clearActiveProps();
    for (const d of this._disposables) {
      if (d && typeof d.dispose === 'function') d.dispose();
    }
    this._disposables.length = 0;
    this._sm3dGeomCache.clear();
    this._sm3dTexCache.clear();
    this._propTexCache.clear();
    this._panoCache.clear();
    this._depthShellCache.clear();
  }
}
