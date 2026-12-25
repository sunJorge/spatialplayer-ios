import { normalizeMetadata, clampPhysPose, computeCandB2Pose, resolveCooptOpticsDefaults, computeSmartClipSceneMatch } from './poseEnvelope.js';
import { VisionWindowRenderer } from './visionWindowRenderer.js';
import { isFlagshipNative3dgsTier } from './bulletTime3dgs.js';
import { getResourceBudgetForTier } from './deviceTier.js';
import { bindMicro6dofControls } from './micro6dofControls.js';
import {
  ROOM_ASSET_CACHE_NAME,
  SPATIAL_ENV_CATALOG,
  SPATIAL_ENV_IDS,
  clampHeadPosToRoomAirWall,
  computeInFrontOfViewerPlacement,
  getRoomMetadata,
  getRoomPlacementBounds,
  getRoomVantagePresets,
  getRoomWalkableBounds,
  getSpatialEnvCatalog,
  getSpatialEnvIds,
  isOfflineBundledRoomId,
  isReal6DofRoomId,
  normalizeSpatialEnvId,
  projectViewerPlaceDeltaToWorld,
  refreshRoomsManifest,
} from './visionSpatialEnv.js';
import { SixDofPoseController, computeOpticalLensShiftLeft, quatToEulerDeg } from './sixDofPoseController.js';
import {
  Micro6dofVrBoxUi,
  DEFAULT_VR_CALIB,
  PLACEMENT_STORAGE_KEY,
  DEFAULT_PLACEMENT_POSE,
  PLACEMENT_PRESETS,
  PLAYBACK_SPEED_PRESETS,
  formatPlaybackRateLabel,
  nextPlaybackRate,
  sanitizePlacementPose,
} from './vrBoxUi.js';
import { quatRotateVec3 } from '../v2/poseMath.js';
import { VrAutoAlign } from './vrAutoAlign.js';
import { VrStatusNotices } from './vrStatusNotices.js';
import { ScreenWakeLock } from './screenWakeLock.js';
import { VrRemoteInput } from './vrRemoteInput.js';
import { MonoToast } from './monoToast.js';
import { createAvatarPanelUi } from './avatarPanelUi.js';
import { AUDIO_ASSET_CACHE_NAME, SpatialAudioEngine } from './spatialAudio.js';
import { initUpdaterAtBoot } from '../v2/appUpdater.js';
import {
  RealRoomScannerController,
  ROOM_SCAN_SECTOR_COUNT,
  ROOM_SCAN_MIN_SECTORS,
  synthesizeTestRoomSweepFrames,
} from './roomScanner.js';
import { TokenPoseSyncClient } from './tokenPoseSync.js';

const SERVER_STORAGE_KEY = 'micro6dof_server_url';
const SERVER_TOKEN_STORAGE_KEY = 'micro6dof_server_token';
const QUALITY_STORAGE_KEY = 'micro6dof_quality_pref_v1';
const HDR_STORAGE_KEY = 'micro6dof_hdr_pref_v1';
const WIDE_MODE_STORAGE_KEY = 'micro6dof_wide_angle_mode_v1';
const HDR_TUNING_STORAGE_KEY = 'micro6dof_hdr_tuning_v2';
const DEFAULT_HDR_TUNING = Object.freeze({
  preset: 'balanced',
  brightnessLockMode: 'vr_only', // 'vr_only' | 'always' | 'system'
  screenBrightness: 0.62,
  autoAmbient: false,
  brightness: 0.0,
  contrast: 0.0,
  shadowLift: 0.0,
  peakStrength: 0.95,
});
const HDR_TUNING_PRESETS = Object.freeze({
  balanced: Object.freeze({
    id: 'balanced',
    label: '自然 HDR',
    brightnessLockMode: 'vr_only',
    screenBrightness: 0.62,
    autoAmbient: false,
    brightness: 0.0,
    contrast: 0.0,
    shadowLift: 0.0,
    peakStrength: 0.95,
  }),
  bright: Object.freeze({
    id: 'bright',
    label: '明亮 HDR',
    brightnessLockMode: 'vr_only',
    screenBrightness: 0.82,
    autoAmbient: false,
    brightness: 0.04,
    contrast: 0.0,
    shadowLift: 0.14,
    peakStrength: 1.25,
  }),
  night: Object.freeze({
    id: 'night',
    label: '柔和护眼',
    brightnessLockMode: 'vr_only',
    screenBrightness: 0.45,
    autoAmbient: false,
    brightness: 0.0,
    contrast: 0.0,
    shadowLift: 0.04,
    peakStrength: 0.78,
  }),
  system: Object.freeze({
    id: 'system',
    label: '随系统亮度',
    brightnessLockMode: 'system',
    screenBrightness: 0.62,
    autoAmbient: true,
    brightness: 0.0,
    contrast: 0.0,
    shadowLift: 0.0,
    peakStrength: 0.95,
  }),
});
const CF_PRESETS_STORAGE_KEY = 'micro6dof_cf_presets_v1';
const qs = new URLSearchParams(window.location.search || window.__SPATIAL_NATIVE_LAUNCH_QUERY || '');
const isQiyuNative = Boolean(window.__QIYU_NATIVE__ || qs.get('qiyu') === '1');
const hasCapUpdaterPlugin = Boolean(window.Capacitor?.Plugins?.CapacitorUpdater);
let otaUpdater = null;
let otaCheckInFlight = false;

function persistDualPref(key, val) {
  try {
    if (val === null || val === undefined || val === '') localStorage.removeItem(key);
    else localStorage.setItem(key, String(val));
  } catch (_) {}
  try {
    window.__QIYU_NATIVE__?.savePref?.(key, val === null || val === undefined ? '' : String(val));
  } catch (_) {}
}

const POSTURE_MODE_STORAGE_KEY = 'micro6dof_posture_mode_v1';
const PLACEMENT_BY_POSTURE_STORAGE_KEY = 'micro6dof_spatial_placement_by_posture_v1';
const ORIENTATION_MODE_STORAGE_KEY = 'micro6dof_orientation_mode_v1';
const LAST_CLIP_STORAGE_KEY = 'micro6dof_last_clip_id_v1';
const LAST_ENV_STORAGE_KEY = 'micro6dof_last_env_id_v1';
const LAST_ACTIVE_TS_STORAGE_KEY = 'micro6dof_last_active_ts_v1';
const CLIP_SCENE_TUNING_STORAGE_KEY = 'micro6dof_clip_scene_tuning_v1';
const MAX_CLIP_SCENE_TUNING_ENTRIES = 64;

const DEFAULT_HOME_POSE = Object.freeze({ x: 0, y: 0, z: 0, yawDeg: 0, pitchDeg: 0, rollDeg: 0 });
const ORIENTATION_CYCLE = Object.freeze(['landscape_right', 'landscape_left', 'auto']);
const ORIENTATION_LABELS = Object.freeze({
  landscape_right: '顶左尾右(锁定)',
  landscape_left: '顶右尾左(反转)',
  auto: '自动旋转',
});

function normalizeOrientationMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'landscape_left' || s === 'left' || s === 'flipped' || s === 'reverse') return 'landscape_left';
  if (s === 'auto' || s === 'both' || s === 'free') return 'auto';
  return 'landscape_right';
}

function loadSavedOrientationMode() {
  try {
    const raw = localStorage.getItem(ORIENTATION_MODE_STORAGE_KEY);
    if (raw) return normalizeOrientationMode(raw);
  } catch (_) {}
  return 'landscape_right';
}

function readSavedLastClipId() {
  try {
    const s = String(localStorage.getItem(LAST_CLIP_STORAGE_KEY) || '').trim();
    return s || '';
  } catch (_) {
    return '';
  }
}

function readSavedLastEnvId() {
  try {
    const s = String(localStorage.getItem(LAST_ENV_STORAGE_KEY) || '').trim();
    return s || '';
  } catch (_) {
    return '';
  }
}

function readSavedLastActiveTs() {
  try {
    const n = Number(localStorage.getItem(LAST_ACTIVE_TS_STORAGE_KEY) || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch (_) {
    return 0;
  }
}

function sanitizeHomePose(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const cl = (v, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : 0;
  };
  return {
    x: +cl(src.x, -5.5, 5.5).toFixed(4),
    y: +cl(src.y, -2.2, 2.5).toFixed(4),
    z: +cl(src.z, -5.5, 5.5).toFixed(4),
    yawDeg: +cl(src.yawDeg, -180, 180).toFixed(2),
    pitchDeg: +cl(src.pitchDeg, -85, 85).toFixed(2),
    rollDeg: +cl(src.rollDeg, -180, 180).toFixed(2),
  };
}

function isNonZeroHomePose(hp) {
  if (!hp) return false;
  return (
    Math.abs(hp.x || 0) > 0.002 ||
    Math.abs(hp.y || 0) > 0.002 ||
    Math.abs(hp.z || 0) > 0.002 ||
    Math.abs(hp.yawDeg || 0) > 0.25 ||
    Math.abs(hp.pitchDeg || 0) > 0.25 ||
    Math.abs(hp.rollDeg || 0) > 0.25
  );
}

function clipSceneTuningKey(clipId, envId) {
  const c = String(clipId || '').trim();
  const e = String(envId || '').trim();
  return (c && e) ? `${c}::${e}` : '';
}

function loadClipSceneTuningMap() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CLIP_SCENE_TUNING_STORAGE_KEY) || 'null');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (_) {}
  return {};
}

function saveClipSceneTuningMap(map) {
  try {
    const entries = Object.entries(map || {});
    if (entries.length > MAX_CLIP_SCENE_TUNING_ENTRIES) {
      entries.sort((a, b) => (Number(b[1]?.ts) || 0) - (Number(a[1]?.ts) || 0));
      map = Object.fromEntries(entries.slice(0, MAX_CLIP_SCENE_TUNING_ENTRIES));
    }
    persistDualPref(CLIP_SCENE_TUNING_STORAGE_KEY, JSON.stringify(map));
  } catch (_) {}
}
const POSTURE_LABELS = Object.freeze({
  upright: '正坐',
  supine: '躺平',
  side_left: '左侧卧',
  side_right: '右侧卧',
  match: '贴合当前',
});
const POSTURE_CYCLE = Object.freeze(['upright', 'supine', 'side_left', 'side_right', 'match']);
function sanitizePostureMode(mode) {
  const s = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (POSTURE_CYCLE.includes(s)) return s;
  if (s === 'liedown' || s === 'lie_down' || s === 'flat') return 'supine';
  if (s === 'left' || s === 'sideleft') return 'side_left';
  if (s === 'right' || s === 'sideright') return 'side_right';
  if (s === 'auto' || s === 'current' || s === 'free') return 'match';
  return 'upright';
}
function readInitialPostureMode() {
  // Always restore default upright posture on fresh app entry; honor explicit ?posture= only when requested.
  try {
    const q = qs.get('posture');
    if (q) return sanitizePostureMode(q);
  } catch (_) {}
  return 'upright';
}

function getActivePostureMode() {
  if (typeof poseController !== 'undefined' && poseController) {
    return sanitizePostureMode(poseController.getPostureMode());
  }
  return typeof initialPostureMode === 'string' ? initialPostureMode : 'upright';
}

function syncPostureModeUi(mode) {
  const cur = sanitizePostureMode(mode);
  const label = POSTURE_LABELS[cur] || '正坐';
  for (const btn of Array.from(document.querySelectorAll('.posture-mode-btn'))) {
    const on = btn.dataset.postureMode === cur;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  const valEl = document.getElementById('calib-posture-val');
  if (valEl) valEl.textContent = label;
  const monoBtn = document.getElementById('btn-posture');
  if (monoBtn) {
    monoBtn.textContent = `体位: ${label}`;
    monoBtn.classList.toggle('is-active', cur !== 'upright');
  }
  if (typeof syncPlacementUi === 'function' && typeof state !== 'undefined' && state) {
    syncPlacementUi();
  }
}

let dragPlaceAccum = null;
let dragPlacePersistTimer = 0;
let avatarPlaceAccum = null;
let _inAvatarAccumUpdate = false;
let _lastPlaceTargetSig = '';
const _placeDeltaWorldScratch = new Float32Array(3);

function restorePlacementForPosture(postureMode) {
  const key = sanitizePostureMode(postureMode);
  if (typeof state === 'undefined' || !state) return { ...DEFAULT_PLACEMENT_POSE };
  dragPlaceAccum = null;
  const pairSaved = (typeof getSavedClipSceneTuning === 'function' && state.clipId && state.envId)
    ? getSavedClipSceneTuning(state.clipId, state.envId, key)
    : null;
  const map = state.placementByPosture || {};
  const saved = sanitizePlacementPose(
    pairSaved?.placementPose || map[key] || DEFAULT_PLACEMENT_POSE,
    DEFAULT_PLACEMENT_POSE
  );
  state.placementPose = saved;
  if (typeof renderer !== 'undefined' && renderer) {
    renderer.setPlacementPose(saved);
  }
  if (typeof syncPlacementUi === 'function') syncPlacementUi();
  return saved;
}

function applyPostureMode(mode, { persist = true, recenterNow = true, toast = false } = {}) {
  const next = sanitizePostureMode(mode);
  const homeSnap = (typeof state !== 'undefined' && state?.monoHomePose && typeof sanitizeHomePose === 'function')
    ? sanitizeHomePose(state.monoHomePose)
    : { ...DEFAULT_HOME_POSE };
  const hasHome = typeof isNonZeroHomePose === 'function' && isNonZeroHomePose(homeSnap);
  if (typeof poseController !== 'undefined' && poseController) {
    poseController.setPostureMode(next, { recenterNow: Boolean(recenterNow), preserveManualOffset: hasHome });
    if (recenterNow && hasHome) {
      poseController.setManualPose(homeSnap);
    }
  }
  const restoredPlacement = restorePlacementForPosture(next);
  if (recenterNow && typeof vrBoxUi !== 'undefined' && vrBoxUi) {
    vrBoxUi.onRecenter();
  }
  if (recenterNow && typeof vrAutoAlign !== 'undefined' && vrAutoAlign) {
    vrAutoAlign.onRecenter();
  }
  if (recenterNow && typeof state !== 'undefined' && state) {
    const sampledNow = (typeof poseController !== 'undefined' && poseController)
      ? poseController.sample(performance.now())
      : null;
    state.physPose.dxM = sampledNow ? sampledNow.pos[0] : 0;
    state.physPose.dyM = sampledNow ? sampledNow.pos[1] : 0;
    state.physPose.dzM = sampledNow ? -sampledNow.pos[2] : 0;
    state.headPos[0] = sampledNow ? sampledNow.pos[0] : 0;
    state.headPos[1] = sampledNow ? sampledNow.pos[1] : 0;
    state.headPos[2] = sampledNow ? sampledNow.pos[2] : 0;
    state.headQuat[0] = sampledNow ? sampledNow.quat[0] : 0;
    state.headQuat[1] = sampledNow ? sampledNow.quat[1] : 0;
    state.headQuat[2] = sampledNow ? sampledNow.quat[2] : 0;
    state.headQuat[3] = sampledNow ? sampledNow.quat[3] : 1;
    if (state.bulletActive && renderer) renderer.resetBulletTimeTransform();
  }
  syncPostureModeUi(next);
  if (typeof state !== 'undefined' && state?.nativePlayerV2Active) {
    if (typeof syncNativePlayerV2ViewConfig === 'function') {
      syncNativePlayerV2ViewConfig();
    }
    if (recenterNow) {
      if (hasHome) {
        if (typeof clearNativeV2ManualHeadPoseOnly === 'function') clearNativeV2ManualHeadPoseOnly();
        if (typeof pushNativeResetTracking === 'function') {
          pushNativeResetTracking('posture', null, next, { preserveManualOffset: true });
        }
        if (typeof pushNativeV2InteractivePose === 'function') pushNativeV2InteractivePose(homeSnap);
      } else {
        if (typeof clearNativeV2ManualPoses === 'function') {
          clearNativeV2ManualPoses();
        }
        if (typeof pushNativeResetTracking === 'function') {
          pushNativeResetTracking('posture', null, next, { preserveManualOffset: false });
        }
      }
    }
  }
  if (
    recenterNow &&
    !captureMode &&
    !hasHome &&
    typeof poseController !== 'undefined' &&
    poseController &&
    poseController.source === 'manual' &&
    typeof isNonDefaultPlacement === 'function' &&
    isNonDefaultPlacement(restoredPlacement) &&
    typeof alignManualCameraToPlacement === 'function'
  ) {
    alignManualCameraToPlacement();
  }
  if (persist) {
    persistDualPref(POSTURE_MODE_STORAGE_KEY, next);
    if (typeof state !== 'undefined' && state && state._bootInitialLoadDone && !state._applyingRemoteTokenSync && !state._restoringClipSceneTuning && !captureMode && !evalMode) {
      if (state.clipId && state.envId && typeof saveCurrentClipSceneTuning === 'function') {
        saveCurrentClipSceneTuning({ immediate: true });
      } else if (typeof tokenPoseSync !== 'undefined' && tokenPoseSync) {
        tokenPoseSync.notifyLocalChange({ immediate: false, dirtyActive: true });
      }
    }
  }
  if (toast && typeof vrBoxUi !== 'undefined' && vrBoxUi && state?.viewMode === 'sbs') {
    vrBoxUi.showToast(`体位：${POSTURE_LABELS[next] || next}`, 1600);
  }
  if (typeof state !== 'undefined' && state?.ready) renderCurrentFrame(false);
  return next;
}

// Wide-angle view: 'window' (person keeps depth, jambs frame the picture) or the previous 'flatten' behaviour.
function readWideAngleMode() {
  try {
    return localStorage.getItem(WIDE_MODE_STORAGE_KEY) === 'flatten' ? 'flatten' : 'window';
  } catch (_) {
    return 'window';
  }
}

function applyWideAngleMode(mode, persist = false) {
  const next = mode === 'flatten' ? 'flatten' : 'window';
  if (renderer) renderer.wideAngleMode = next;
  for (const btn of Array.from(document.querySelectorAll('.wide-mode-btn'))) {
    const on = btn.dataset.wideMode === next;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  const valEl = document.getElementById('calib-wide-val');
  if (valEl) valEl.textContent = next === 'flatten' ? '压平（旧）' : '窗口立体';
  if (persist) persistDualPref(WIDE_MODE_STORAGE_KEY, next);
  if (state?.ready) renderCurrentFrame(false);
}

function parseOptionalNumber(paramName) {
  const raw = qs.get(paramName);
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parses a server address (LAN IP, adb reverse `127.0.0.1:8888`, or Cloudflare Tunnel URL with `?k=` token).
 * Parity-aligned with iOS `client/src/net/remoteServer.js`.
 */
function parseServerAddress(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return { ok: true, empty: true, origin: '', token: '', displayUrl: '' };
  }
  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    if (/^(?:127\.0\.0\.1|localhost|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(candidate)) {
      candidate = `http://${candidate}`;
    } else {
      candidate = `https://${candidate}`;
    }
  }
  try {
    const u = new URL(candidate);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) {
      return { ok: false, empty: false, origin: '', token: '', displayUrl: '' };
    }
    const origin = u.origin.replace(/\/+$/, '');
    const token = (u.searchParams.get('k') || '').trim();
    const displayUrl = token ? `${origin}/?k=${token}` : origin;
    return { ok: true, empty: false, origin, token, displayUrl };
  } catch (_) {
    return { ok: false, empty: false, origin: '', token: '', displayUrl: '' };
  }
}

function isLanOrLoopbackOrigin(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
    const h = (u.hostname || '').toLowerCase();
    return (
      h === '127.0.0.1' ||
      h === 'localhost' ||
      h === '::1' ||
      h === '[::1]' ||
      h.endsWith('.local') ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(h) ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) ||
      /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(h)
    );
  } catch (_) {
    return false;
  }
}

function resolveInitialServerConfig() {
  const paramServer = qs.get('server');
  const paramToken = (qs.get('k') || '').trim();
  if (paramServer !== null) {
    const parsed = parseServerAddress(paramServer);
    if (!parsed.ok) return { origin: '', token: '', displayUrl: '' };
    const token = parsed.token || paramToken;
    const displayUrl = parsed.origin ? (token ? `${parsed.origin}/?k=${token}` : parsed.origin) : '';
    try {
      if (displayUrl) localStorage.setItem(SERVER_STORAGE_KEY, displayUrl);
      else localStorage.removeItem(SERVER_STORAGE_KEY);
      if (token) localStorage.setItem(SERVER_TOKEN_STORAGE_KEY, token);
      else localStorage.removeItem(SERVER_TOKEN_STORAGE_KEY);
    } catch (_) {}
    return { origin: parsed.origin, token, displayUrl };
  }
  const isCapacitorShell = Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.Plugins?.SpatialPose || isQiyuNative);
  if (isCapacitorShell) {
    try {
      const savedRaw = localStorage.getItem(SERVER_STORAGE_KEY) || '';
      const savedTok = (localStorage.getItem(SERVER_TOKEN_STORAGE_KEY) || '').trim();
      const parsed = parseServerAddress(savedRaw);
      if (parsed.ok && parsed.origin) {
        const token = parsed.token || savedTok;
        return {
          origin: parsed.origin,
          token,
          displayUrl: token ? `${parsed.origin}/?k=${token}` : parsed.origin,
        };
      }
    } catch (_) {}
    if (isQiyuNative) {
      // On Qiyu fresh install, prefer fast LAN HTTP :8888 first (discoverFastLanServerFirst + bundled CF fallback)
      return { origin: 'http://192.168.1.3:8888', token: '', displayUrl: 'http://192.168.1.3:8888' };
    }
    return { origin: 'https://192.168.1.3:8443', token: '', displayUrl: 'https://192.168.1.3:8443' };
  }
  return { origin: '', token: paramToken, displayUrl: '' };
}

const initialClipParam = qs.get('clip');
const initialDx = parseOptionalNumber('dx') ?? 0;
const initialDy = parseOptionalNumber('dy') ?? 0;
const initialDz = parseOptionalNumber('dz') ?? 0;
const initialHx = parseOptionalNumber('hx');
const initialHy = parseOptionalNumber('hy');
const initialHz = parseOptionalNumber('hz');
const initialYaw = parseOptionalNumber('yaw') ?? 0;
const initialPitch = parseOptionalNumber('pitch') ?? 0;
const initialRoll = parseOptionalNumber('roll') ?? 0;
let pendingInitialFrame = parseOptionalNumber('frame');
const autorun = qs.get('autorun') !== '0';
const captureMode = qs.get('capture') === '1';
const evalMode = qs.get('eval') === '1';
const featherOverride = parseOptionalNumber('feather');
const initialImmersiveParam = qs.get('immersive');
const initialMode = (isQiyuNative || qs.get('mode') === 'sbs' || qs.get('mode') === 'stereo' || qs.get('vr') === '1')
  ? 'sbs'
  : 'mono';
const initialEnvRawParam = qs.get('env');
const savedLastEnvRaw = (!initialEnvRawParam && !captureMode && !evalMode && qs.get('simSmoke') !== '1')
  ? readSavedLastEnvId()
  : '';
// Claude branch: a first launch (no URL env, nothing remembered) opens in a photoreal scene instead of the old
// low-poly-prop terrace. Automation (navigator.webdriver), capture and eval runs keep the historical default.
const PHOTOREAL_DEFAULT_ENV = 'cl_alpine_deck';
const usePhotorealDefault = !initialEnvRawParam && !savedLastEnvRaw && !captureMode && !evalMode
  && qs.get('simSmoke') !== '1' && !(typeof navigator !== 'undefined' && navigator.webdriver);
let pendingInitialEnvParam = (initialEnvRawParam || savedLastEnvRaw)
  ? String(initialEnvRawParam || savedLastEnvRaw).trim().toLowerCase()
  : (usePhotorealDefault ? PHOTOREAL_DEFAULT_ENV : '');
const initialEnvId = normalizeSpatialEnvId(
  initialEnvRawParam || savedLastEnvRaw || (captureMode && initialMode !== 'sbs' ? 'vision_void' : 'alpine_terrace')
);
const initialReplayPreset = qs.get('replay') || '';

if (captureMode) {
  document.body.classList.add('is-capture');
}

// Suppress verbose Capacitor debug bridge logs during 200Hz IMU streaming on Android/iOS
try {
  if (window.Capacitor && typeof window.Capacitor === 'object') {
    window.Capacitor.isLoggingEnabled = false;
  }
} catch (_) {}

const canvas = document.getElementById('micro6dof-canvas');
const video = document.getElementById('micro6dof-video');
const clipSelect = document.getElementById('clip-select');
const qualitySelect = document.getElementById('quality-select');
const envSelect = document.getElementById('env-select');
const sliderZ = document.getElementById('slider-z');
const poseReadout = document.getElementById('pose-readout');
const poseSourceBadge = document.getElementById('pose-source-badge');
const fpsReadout = document.getElementById('fps-readout');
const btnPlayPause = document.getElementById('btn-play-pause');
const btnSpeed = document.getElementById('btn-speed');
const speedPopoverEl = document.getElementById('speed-popover');
const speedOptBtns = Array.from(document.querySelectorAll('.speed-opt-btn'));
const btnBgRemove = document.getElementById('btn-bg-remove');
const btnAudio = document.getElementById('btn-audio');
const btnReset = document.getElementById('btn-reset');
const btnGyro = document.getElementById('btn-gyro');
const btnHdr = document.getElementById('btn-hdr');
const btnHdrTune = document.getElementById('btn-hdr-tune');
const btnPlacement = document.getElementById('btn-placement');
const btnViewExp = document.getElementById('btn-view-exp');
const btnDragPlace = document.getElementById('btn-drag-place');
const btnMonoMore = document.getElementById('btn-mono-more');
const monoMoreMenuEl = document.getElementById('mono-more-menu');
const dragPlaceBannerEl = document.getElementById('drag-place-banner');
const dragPlaceTargetRowEl = document.getElementById('drag-place-target-row');
const dragPlaceLabelEl = document.getElementById('drag-place-label');
const btnDragPlaceNear = document.getElementById('btn-drag-place-near');
const btnDragPlaceFar = document.getElementById('btn-drag-place-far');
const btnDragPlaceScaleDown = document.getElementById('btn-drag-place-scale-down');
const btnDragPlaceScaleUp = document.getElementById('btn-drag-place-scale-up');
const btnDragPlaceHere = document.getElementById('btn-drag-place-here');
const btnDragPlaceReset = document.getElementById('btn-drag-place-reset');
const btnDragPlacePushSync = document.getElementById('btn-drag-place-push-sync');
const btnDragPlaceDone = document.getElementById('btn-drag-place-done');
const btnSyncPushNow = document.getElementById('btn-sync-push-now');
const btnSyncPullNow = document.getElementById('btn-sync-pull-now');
const tokenSyncStatusEl = document.getElementById('token-sync-status');
const serverTokenSyncStatusEl = document.getElementById('server-token-sync-status');
const placementTargetRowEl = document.getElementById('placement-target-row');
const btnBulletPlacement = document.getElementById('btn-bullet-placement');
const btnBulletRecenter = document.getElementById('btn-bullet-recenter');
const btnBulletDragPlace = document.getElementById('btn-bullet-drag-place');
const btnBulletMore = document.getElementById('btn-bullet-more');
const bulletMoreMenuEl = document.getElementById('bullet-more-menu');
const btnVrSbs = document.getElementById('btn-vr-sbs');
const placementModalEl = document.getElementById('placement-modal');
const hdrTuneModalEl = document.getElementById('hdr-tune-modal');
const vrTouchSheetEl = document.getElementById('vr-touch-sheet');
const btnImmersive = document.getElementById('btn-immersive');
const btnVrImmersive = document.getElementById('btn-vr-immersive');
const btnVrBullet = document.getElementById('btn-vr-bullet');
const btnBoxFrame = document.getElementById('btn-box-frame');
const btnReplay = document.getElementById('btn-replay');
const btnBulletTime = document.getElementById('btn-bullet-time');
const angleGuidePill = document.getElementById('angle-guide-pill');
const angleGuideArrow = document.getElementById('angle-guide-arrow');
const angleGuideText = document.getElementById('angle-guide-text');
const airWallPill = document.getElementById('air-wall-pill');
const airWallText = document.getElementById('air-wall-text');
const bulletBar = document.getElementById('bullet-bar');
const bulletMomentsEl = document.getElementById('bullet-moments');
const bulletStatusEl = document.getElementById('bullet-status');
const btnBulletModeScene = document.getElementById('btn-bullet-mode-scene');
const btnBulletModeFull = document.getElementById('btn-bullet-mode-full');
const btnBulletOrbit = document.getElementById('btn-bullet-orbit');
const btnBulletSmaller = document.getElementById('btn-bullet-smaller');
const btnBulletLarger = document.getElementById('btn-bullet-larger');
const btnBulletExit = document.getElementById('btn-bullet-exit');
const errBanner = document.getElementById('error-banner');
const localCacheStatusEl = document.getElementById('local-cache-status');
const btnCacheClear = document.getElementById('btn-cache-clear');
const presetButtons = Array.from(document.querySelectorAll('.preset-btn'));

const _uaBoot = navigator.userAgent || '';
if (/Android/i.test(_uaBoot) && !/Gecko\//i.test(_uaBoot) && !isQiyuNative && video && video.style) {
  // Prevent Chromium Viz VideoFrameSubmitter from pinning extra MediaCodec AImageReader buffers
  // (NEVER apply display:none on GeckoView / Firefox, which halts background video decoding & rVFC!)
  video.style.display = 'none';
}

function showError(msg) {
  if (!errBanner) return;
  errBanner.textContent = msg;
  errBanner.hidden = false;
}

function clearError() {
  if (!errBanner) return;
  errBanner.textContent = '';
  errBanner.hidden = true;
}

function loadSavedQualityPref() {
  const qp = String(qs.get('quality') || '').trim().toLowerCase();
  if (qp === 'hd' || qp === 'mobile' || qp === 'auto') return qp;
  if (qs.get('mobileVideo') === '1') return 'mobile';
  if (qs.get('mobileVideo') === '0') return 'hd';
  try {
    const saved = String(localStorage.getItem(QUALITY_STORAGE_KEY) || '').trim().toLowerCase();
    if (saved === 'hd' || saved === 'mobile' || saved === 'auto') return saved;
  } catch (_) {}
  return 'auto';
}

function loadSavedHdrPref() {
  const hp = qs.get('hdr');
  if (hp === '1' || hp === 'true' || hp === 'on') return true;
  if (hp === '0' || hp === 'false' || hp === 'off') return false;
  try {
    return localStorage.getItem(HDR_STORAGE_KEY) === '1';
  } catch (_) {
    return false;
  }
}

function sanitizeHdrTuning(raw = {}, fallback = DEFAULT_HDR_TUNING) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_HDR_TUNING;
  const clamp = (v, lo, hi, def) => {
    const n = Number(v);
    return Number.isFinite(n) ? +Math.max(lo, Math.min(hi, n)).toFixed(3) : def;
  };
  const rawMode = src.brightnessLockMode ?? base.brightnessLockMode ?? 'vr_only';
  const brightnessLockMode = (rawMode === 'always' || rawMode === 'system' || rawMode === 'vr_only')
    ? rawMode
    : 'vr_only';
  const autoAmbient = src.autoAmbient !== undefined
    ? Boolean(src.autoAmbient)
    : (brightnessLockMode === 'system');
  const rawPreset = typeof src.preset === 'string' && (src.preset === 'custom' || HDR_TUNING_PRESETS[src.preset])
    ? src.preset
    : (base.preset || 'balanced');
  return {
    preset: rawPreset,
    brightnessLockMode,
    screenBrightness: clamp(src.screenBrightness, 0.20, 1.00, base.screenBrightness ?? 0.62),
    autoAmbient,
    brightness: clamp(src.brightness, -0.30, 0.30, base.brightness ?? 0.0),
    contrast: clamp(src.contrast, -0.30, 0.30, base.contrast ?? 0.0),
    shadowLift: clamp(src.shadowLift, -0.20, 0.35, base.shadowLift ?? 0.0),
    peakStrength: clamp(src.peakStrength, 0.50, 1.80, base.peakStrength ?? 0.95),
  };
}

function loadSavedHdrTuning() {
  try {
    const parsed = JSON.parse(localStorage.getItem(HDR_TUNING_STORAGE_KEY) || 'null');
    if (parsed && typeof parsed === 'object') {
      // Automatically migrate untouched legacy presets (old shadowLift=0.14/0.16) to natural photographic defaults
      if (
        (parsed.preset === 'balanced' || parsed.preset === 'system') &&
        Number(parsed.shadowLift) === 0.14 &&
        Number(parsed.peakStrength) === 1.0 &&
        Number(parsed.brightness || 0) === 0 &&
        Number(parsed.contrast || 0) === 0
      ) {
        return sanitizeHdrTuning({ ...parsed, shadowLift: 0.0, peakStrength: 0.95 }, DEFAULT_HDR_TUNING);
      }
      if (
        parsed.preset === 'night' &&
        Number(parsed.shadowLift) === 0.16 &&
        Number(parsed.peakStrength) === 0.75 &&
        Number(parsed.brightness || 0) === -0.04 &&
        Number(parsed.contrast || 0) === 0
      ) {
        return sanitizeHdrTuning({ ...parsed, shadowLift: 0.0, peakStrength: 0.72 }, DEFAULT_HDR_TUNING);
      }
      return sanitizeHdrTuning(parsed, DEFAULT_HDR_TUNING);
    }
  } catch (_) {}
  return { ...DEFAULT_HDR_TUNING };
}

function canDecodeHevcMain10() {
  try {
    if (!video || typeof video.canPlayType !== 'function') return false;
    const probes = [
      'video/mp4; codecs="hvc1.2.4.L150.B0"',
      'video/mp4; codecs="hvc1.2.4.L120.B0"',
      'video/mp4; codecs="hev1.2.4.L120.B0"',
      'video/mp4; codecs="hvc1"',
    ];
    return probes.some((mime) => {
      const r = video.canPlayType(mime);
      return r === 'probably' || r === 'maybe';
    });
  } catch (_) {
    return false;
  }
}

function detectHdrDisplayCapability() {
  const hevc10 = canDecodeHevcMain10();
  const forceQ = qs.get('forceHdrCapable');
  if (forceQ === '1' || forceQ === 'true') {
    return { capable: true, reason: 'query_force', hevc10 };
  }
  if (forceQ === '0' || forceQ === 'false') {
    return { capable: false, reason: 'query_off', hevc10 };
  }
  const dm = typeof poseController !== 'undefined' && poseController ? poseController.displayMetrics : null;
  if (dm && typeof dm.hdrSupported === 'boolean') {
    return {
      capable: Boolean(dm.hdrSupported),
      reason: dm.hdrSupported ? 'native_hdr_display' : 'native_sdr_display',
      hevc10,
      hdrTypes: dm.hdrTypes || null,
      potentialEdrHeadroom: dm.potentialEdrHeadroom ?? null,
    };
  }
  try {
    if (typeof window.matchMedia === 'function') {
      const dynHigh = window.matchMedia('(dynamic-range: high)').matches;
      const vidHigh = window.matchMedia('(video-dynamic-range: high)').matches;
      if (dynHigh || vidHigh) {
        return { capable: true, reason: dynHigh ? 'css_dynamic_range_high' : 'css_video_dynamic_range_high', hevc10 };
      }
    }
  } catch (_) {}
  return { capable: false, reason: 'sdr_display', hevc10 };
}

function loadSavedPlacementsByPosture(initPosture = 'upright') {
  const map = {};
  for (const pm of POSTURE_CYCLE) {
    map[pm] = { ...DEFAULT_PLACEMENT_POSE };
  }
  const urlPreset = String(qs.get('placePreset') || '').trim().toLowerCase();
  const urlPitch = parseOptionalNumber('placePitch');
  const urlYaw = parseOptionalNumber('placeYaw');
  const urlRoll = parseOptionalNumber('placeRoll');
  const urlX = parseOptionalNumber('placeX');
  const urlY = parseOptionalNumber('placeY');
  const urlZ = parseOptionalNumber('placeZ');
  const hasUrlOverride = Boolean(
    urlPreset || urlPitch !== null || urlYaw !== null || urlRoll !== null ||
    urlX !== null || urlY !== null || urlZ !== null
  );
  if (!captureMode) {
    let loadedMap = false;
    try {
      const rawMap = JSON.parse(localStorage.getItem(PLACEMENT_BY_POSTURE_STORAGE_KEY) || 'null');
      if (rawMap && typeof rawMap === 'object') {
        for (const pm of POSTURE_CYCLE) {
          if (rawMap[pm] && typeof rawMap[pm] === 'object') {
            map[pm] = sanitizePlacementPose(rawMap[pm], DEFAULT_PLACEMENT_POSE);
            loadedMap = true;
          }
        }
      }
    } catch (_) {}
    if (!loadedMap) {
      try {
        const legacy = JSON.parse(localStorage.getItem(PLACEMENT_STORAGE_KEY) || 'null');
        if (legacy && typeof legacy === 'object') {
          map.upright = sanitizePlacementPose(legacy, DEFAULT_PLACEMENT_POSE);
        }
      } catch (_) {}
    }
  }
  if (hasUrlOverride) {
    const pre = PLACEMENT_PRESETS.find((p) => p.id === urlPreset);
    const base = pre ? pre.pose : DEFAULT_PLACEMENT_POSE;
    const key = sanitizePostureMode(initPosture);
    map[key] = sanitizePlacementPose({
      preset: pre ? pre.id : 'custom',
      pitchDeg: urlPitch ?? base.pitchDeg,
      yawDeg: urlYaw ?? base.yawDeg,
      rollDeg: urlRoll ?? base.rollDeg,
      offsetX: urlX ?? base.offsetX,
      offsetY: urlY ?? base.offsetY,
      offsetZ: urlZ ?? base.offsetZ,
    }, base);
  }
  return map;
}

function loadSavedServerPresets() {
  const out = [];
  const seen = new Set();
  const push = (url, label) => {
    const u = String(url || '').trim();
    if (!u || seen.has(u)) return;
    seen.add(u);
    out.push({ url: u, label: label || u });
  };
  try {
    const saved = JSON.parse(localStorage.getItem(CF_PRESETS_STORAGE_KEY) || '[]');
    if (Array.isArray(saved)) {
      for (const item of saved) {
        if (typeof item === 'string') push(item, item);
        else if (item && item.url) push(item.url, item.label || item.url);
      }
    }
  } catch (_) {}
  try {
    const bundledDef = window.__QIYU_NATIVE__?.bundledDefaultUrl;
    if (typeof bundledDef === 'string' && bundledDef.trim()) {
      push(bundledDef.trim(), 'Cloudflare 远程隧道');
    }
    const nativePre = window.__QIYU_NATIVE__?.initialPresets;
    if (Array.isArray(nativePre)) {
      for (const item of nativePre) {
        if (typeof item === 'string') push(item, '预置隧道');
        else if (item && item.url) push(item.url, item.label || '预置隧道');
      }
    }
  } catch (_) {}
  push('http://192.168.1.3:8888', '局域网 HTTP :8888');
  push('https://192.168.1.3:8443', '局域网 HTTPS :8443');
  push('http://127.0.0.1:8888', 'USB 本地 127.0.0.1:8888');
  return out;
}

const initialServerCfg = resolveInitialServerConfig();
const initialPostureMode = readInitialPostureMode();
const initialPlacementsByPosture = loadSavedPlacementsByPosture(initialPostureMode);

const state = {
  ready: false,
  error: null,
  clipId: initialClipParam || '',
  meta: null,
  libraryClips: [],
  serverBaseUrl: initialServerCfg.origin,
  serverDisplayUrl: initialServerCfg.displayUrl,
  serverToken: initialServerCfg.token,
  activeFetchBaseUrl: initialServerCfg.origin,
  usingNativeProxy: false,
  serverOnline: false,
  serverStatusText: initialServerCfg.origin ? `连接中: ${initialServerCfg.origin}` : '同源服务器',
  serverPresets: loadSavedServerPresets(),
  qualityPreference: loadSavedQualityPref(), // 'auto' | 'hd' | 'mobile'
  hdrCapable: false,
  hdrCapabilityReason: 'sdr_display',
  hdrEnabled: loadSavedHdrPref(),
  hdrTuning: loadSavedHdrTuning(),
  hdrTuneOpen: false,
  liveScreenBrightness: null,
  liveEffectiveEdrCap: null,
  usingHdrStream: false,
  hdrCalibResult: null,
  hdrEngineKind: 'none', // 'webgpu_edr' | 'ios_metal_edr' | 'sdr_fallback' | 'none'
  nativeCapabilities: { kernelApiVersion: 1, rendererBackend: 'webgl_fallback' },
  nativePlayerV2Active: false,
  nativePlayerV2Mode: null, // 'ldi3' | 'splat3dgs' | null
  nativePoseTelemetry: null,
  userDisabledMonoSensor: false,
  _nativeReplayPoseInFlight: false,
  _nativeV2ListenersRegistered: false,
  _nativeV2ListenerHandles: [],
  _setViewModeSeq: 0,
  _setHdrEnabledSeq: 0,
  nativeHdrMetalActive: false,
  nativeHdr3dgsActive: false,
  nativeHdrPlaying: false,
  nativeHdrTimeSec: 0,
  nativePlayerDurationSec: 0,
  nativeHdrDurationSec: 0,
  _nativeHdrFrameInFlight: false,
  _lastNativeHdrTimePollMs: 0,
  trackingPreference: (isQiyuNative && !window.__QIYU_NATIVE__?.hasPose6Dof) ? 'imu_3dof' : 'world', // 'world' | 'imu_3dof'
  orientationMode: loadSavedOrientationMode(),
  monoHomePose: { ...DEFAULT_HOME_POSE },
  _restoringClipSceneTuning: false,
  _clipScenePersistTimer: 0,
  _applyingRemoteTokenSync: false,
  _lastAppliedRemoteFocusSeq: 0,
  _lastLocalActiveTs: readSavedLastActiveTs(),
  _bootInitialLoadDone: false,
  tokenSyncStatus: null,
  tokenSyncSummary: '',
  placementByPosture: initialPlacementsByPosture,
  placementPose: { ...initialPlacementsByPosture[initialPostureMode] },
  placementTarget: 'video', // 'video' | <avatar instanceId>
  placementOpen: false,
  dragPlaceMode: false,
  monoMoreOpen: false,
  bulletMoreOpen: false,
  userAudioUnmuted: false,
  diagInfo: {
    platform: isQiyuNative ? 'qiyu' : (/iPhone|iPad|iPod/i.test(_uaBoot) ? 'ios' : (/Android/i.test(_uaBoot) ? 'android' : 'web')),
    sdkInt: window.__QIYU_NATIVE__?.sdkInt ?? null,
    abis: window.__QIYU_NATIVE__?.abis ?? [],
    displayPx: window.__QIYU_NATIVE__?.displayPx || `${window.screen?.width || 0}×${window.screen?.height || 0}`,
    memoryText: window.__QIYU_NATIVE__?.memoryText || '-',
    sensorSummary: window.__QIYU_NATIVE__?.sensorSummary || '-',
    hasPose6Dof: Boolean(window.__QIYU_NATIVE__?.hasPose6Dof),
    qvrStatus: window.__QIYU_NATIVE__?.qvrStatus || '-',
    surfaceMode: window.__QIYU_NATIVE__?.surfaceMode || 'SurfaceView',
    probeStatus: isQiyuNative ? '等待连接后自动上报' : '就绪',
    bundleStatus: window.__QIYU_NATIVE__?.bundleStatus || '内置包',
    otaActionHint: '免重装同步最新渲染',
    gpuRenderer: '',
  },
  _pendingRafPngResolve: null,
  viewMode: initialMode,
  envId: initialEnvId,
  envCatalog: getSpatialEnvCatalog(),
  immersiveTheater: false,
  videoBgRemoved: false,
  playbackRate: 1.0,
  speedPopoverOpen: false,
  supportsNativeVrOverlay: false,
  _lastVrGazeFromNative: false,
  _nativeVrOverlaySentActive: false,
  _lastNativeVrOverlaySig: '',
  _lastNativeVrOverlayPushMs: 0,
  _nativeVrOverlayInFlight: false,
  _nativeVrOverlayDirtyPending: false,
  immersiveUserOverrideByOrient: { landscape: null, portrait: null },
  hudHidden: false,
  physPose: { dxM: initialDx, dyM: initialDy, dzM: initialDz },
  virtPose: [0, 0, 0],
  headPos: [initialHx ?? initialDx, initialHy ?? initialDy, initialHz ?? -initialDz],
  headQuat: [0, 0, 0, 1],
  uncoveredPixels: 0,
  interiorPixels: 0,
  borderUncovered: { top: 0, bot: 0, left: 0, right: 0 },
  videoDirty: true,
  _lastUploadedVideoTime: -1,
  _activeBlobUrl: '',
  usingMobileStream: false,
  usingNativeHdSpz: false,
  explicitCalibOverrides: { windowDistM: false, windowScale: false },
  frameCount: 0,
  fps: 0,
  replayActive: false,
  bulletActive: false,
  bulletPlacementMode: 'full',
  bulletMomentId: '',
  _wasPlayingBeforeBullet: false,
  _sensorsAutoEngagedBySbs: false,
  _readyWaiters: [],
  _rvfcHandle: null,
  _benchActive: false,
};

function apiUrl(pathStr) {
  const base = state.activeFetchBaseUrl || state.serverBaseUrl;
  const tok = !state.usingNativeProxy ? state.serverToken : '';
  if (!pathStr) return base;
  if (/^(blob:|data:)/i.test(pathStr)) return pathStr;
  if (/^https?:\/\//i.test(pathStr)) {
    try {
      const parsed = new URL(pathStr);
      const matchesServer =
        (base && parsed.origin === base) ||
        (state.serverBaseUrl && parsed.origin === state.serverBaseUrl);
      if (state.usingNativeProxy && base && matchesServer) {
        const rewritten = new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, `${base}/`);
        if (state.serverToken && rewritten.searchParams.get('k') === state.serverToken) {
          rewritten.searchParams.delete('k');
        }
        return rewritten.href;
      }
      if (tok && matchesServer) {
        parsed.searchParams.set('k', tok);
      }
      return parsed.href;
    } catch (_) {
      return pathStr;
    }
  }
  const rel = pathStr.startsWith('/') ? pathStr : `/${pathStr}`;
  if (!base) {
    if (!tok) return rel;
    try {
      const u = new URL(rel, 'http://local.invalid');
      u.searchParams.set('k', tok);
      return `${u.pathname}${u.search}${u.hash}`;
    } catch (_) {
      return rel;
    }
  }
  try {
    const resolved = new URL(rel, `${base}/`);
    if (tok) resolved.searchParams.set('k', tok);
    return resolved.href;
  } catch (_) {
    return `${base}${rel}`;
  }
}

function isSlimClientBundleShell() {
  if (qs.get('slimShell') === '1') return true;
  if (qs.get('slimShell') === '0') return false;
  if (isQiyuNative || isCapacitorNativeShell() || Boolean(window.Capacitor?.Plugins?.SpatialDisplay)) return true;
  if (/^(?:capacitor:|file:)/i.test(window.location?.protocol || '')) return true;
  const srv = String(state.activeFetchBaseUrl || state.serverBaseUrl || '').trim().replace(/\/+$/, '');
  const curOrigin = String(window.location?.origin || '').trim().replace(/\/+$/, '');
  if (srv && curOrigin && srv !== curOrigin) return true;
  return false;
}

function resolveRemoteAudioAssetUrl(file) {
  const clean = String(file || '').trim().replace(/\\/g, '/').replace(/^\.?\//, '').replace(/^\/+/, '');
  if (!clean) return '';
  const base = String(state.activeFetchBaseUrl || state.serverBaseUrl || '').trim();
  if (!base && isSlimClientBundleShell()) {
    return '';
  }
  const relPath = clean.startsWith('spatial/micro6dof/')
    ? `/${clean}`
    : `/spatial/micro6dof/${clean}`;
  const resolved = apiUrl(relPath);
  if (resolved.startsWith('/') && /^https?:$/i.test(window.location?.protocol || '') && window.location?.origin) {
    try {
      return new URL(resolved, window.location.origin).href;
    } catch (_) {}
  }
  return resolved;
}

let bootNativeProxySynced = !Boolean(
  state.serverBaseUrl && window.Capacitor?.Plugins?.SpatialDisplay?.configureRemoteServer
);

function notifyRemoteAssetServerChanged() {
  if (bootNativeProxySynced && typeof renderer !== 'undefined' && renderer?.spatialEnv?._manifestLoaded) {
    renderer.spatialEnv.setDeferRoomAssetLoad?.(false);
  }
  if (typeof renderer !== 'undefined' && renderer?.spatialEnv?.notifyRemoteServerChanged) {
    renderer.spatialEnv.notifyRemoteServerChanged();
  }
  if (typeof spatialAudio !== 'undefined' && spatialAudio?.retryWantedSamples) {
    spatialAudio.retryWantedSamples({ serverChanged: true });
  }
}

async function clearWebAssetCaches() {
  if (typeof caches === 'undefined' || typeof caches.delete !== 'function') return false;
  const results = await Promise.all([
    caches.delete(ROOM_ASSET_CACHE_NAME).catch(() => false),
    caches.delete(AUDIO_ASSET_CACHE_NAME).catch(() => false),
  ]);
  return results.some(Boolean);
}

async function syncNativeRemoteServerProxy() {
  state.activeFetchBaseUrl = state.serverBaseUrl;
  state.usingNativeProxy = false;
  if (!state.serverBaseUrl) {
    bootNativeProxySynced = true;
    notifyRemoteAssetServerChanged();
    return null;
  }
  const displayPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  if (!displayPlugin || typeof displayPlugin.configureRemoteServer !== 'function') {
    bootNativeProxySynced = true;
    notifyRemoteAssetServerChanged();
    return null;
  }
  try {
    const res = await displayPlugin.configureRemoteServer({
      url: state.serverDisplayUrl || state.serverBaseUrl,
      token: state.serverToken || '',
    });
    bootNativeProxySynced = true;
    if (res && res.ok && typeof res.proxyBaseUrl === 'string' && res.proxyBaseUrl.trim()) {
      state.activeFetchBaseUrl = res.proxyBaseUrl.trim().replace(/\/+$/, '');
      state.usingNativeProxy = true;
      notifyRemoteAssetServerChanged();
      return res;
    }
    notifyRemoteAssetServerChanged();
    return res || null;
  } catch (_) {
    bootNativeProxySynced = true;
    notifyRemoteAssetServerChanged();
    return null;
  }
}

// 6DoF tracking profiles (2026-12-09 / 2026-12-10).
// 'responsive' (default): filter-before-predict + delay-compensated gyro-camera orientation fusion +
// photon-synchronized translation prediction + IMU consistency guard.
// Bench vs 'legacy' (simulated ARKit 60 Hz): sway lag 83 -> 0 ms, worldLock 5.9 -> 1.5 px,
// lean-in lag 117 -> 17 ms, still jitter 0.11 mm, slow 10 cm glide kept. `?tracking=legacy` or `responsive_v1` switches back.
const TRACKING_PROFILE_KEY = 'micro6dof_tracking_profile_v1';
const TRACKING_PROFILES = Object.freeze({
  legacy: {
    positionSmoothing: true,
    relocJumpGuard: true,
    occluderAccumGuard: true,
    nightAutoFallback: false,
    predictionMs: 10,
  },
  responsive_v1: {
    positionSmoothing: true,
    relocJumpGuard: true,
    occluderAccumGuard: true,
    guardImuOnly: true,
    guardConsistency: true,
    consistencyWindowMs: 200,
    consistencyThresh: 0.06,
    consistencySpan: 0.15,
    nightAutoFallback: false,
    predictionMs: 10,
    oneEuroMinCutoff: 3.5,
    oneEuroZMinCutoff: 3.5,
    oneEuroBeta: 20,
    posDeadbandM: 0.001,
    translationPrediction: true,
    displayLatencyMs: 16,
  },
  responsive: {
    positionSmoothing: true,
    relocJumpGuard: true,
    occluderAccumGuard: true,
    guardImuOnly: true,
    guardConsistency: true,
    consistencyWindowMs: 200,
    consistencyThresh: 0.28,
    consistencySpan: 0.30,
    nightAutoFallback: false,
    predictionMs: 12,
    oneEuroMinCutoff: 3.0,
    oneEuroZMinCutoff: 3.0,
    oneEuroBeta: 28,
    posDeadbandM: 0.0009,
    translationPrediction: true,
    filterBeforePredict: true,
    timeAlignOrientFusion: true,
    slerpAlpha: 0.06,
    lpfLagComp: 0.85,
    lpfLagCapMs: 26,
    predNoiseFloorMps: 0.024,
    predictVelWindowMs: 60,
    predictVelDecayMs: 26,
    predictVelAlpha: 0.72,
    liveLeverArmSync: false,
    bridgeLatencyMs: 10,
    displayLatencyMs: 16,
  },
});
function readTrackingProfile() {
  try {
    const q = new URLSearchParams(window.location.search).get('tracking');
    if (q && TRACKING_PROFILES[q]) {
      try { window.localStorage.setItem(TRACKING_PROFILE_KEY, q); } catch (_) {}
      return q;
    }
    const v = window.localStorage.getItem(TRACKING_PROFILE_KEY);
    if (v && TRACKING_PROFILES[v]) return v;
  } catch (_) {}
  return 'responsive';
}
const trackingProfile = readTrackingProfile();
const poseController = new SixDofPoseController({ ...TRACKING_PROFILES[trackingProfile], postureMode: initialPostureMode });
syncPostureModeUi(initialPostureMode);
function syncSubjectCloseUpLimit(calib = null) {
  if (state.envId === 'calib_room') {
    poseController.setRoomWalkableBounds(null);
    return 3.0;
  }
  const activeCalib = calib || (typeof vrBoxUi !== 'undefined' && vrBoxUi ? vrBoxUi.getCalib() : null);
  const winDistM = Number.isFinite(renderer?.winMetrics?.winDistM)
    ? renderer.winMetrics.winDistM
    : (Number.isFinite(activeCalib?.windowDistM) ? activeCalib.windowDistM : DEFAULT_VR_CALIB.windowDistM);
  const wb = getRoomWalkableBounds(state.envId);
  poseController.setRoomWalkableBounds(wb);
  const rawLimit = (renderer && typeof renderer.getSubjectCloseUpLimitM === 'function')
    ? renderer.getSubjectCloseUpLimitM()
    : (winDistM + 0.85);
  // Allow full-room 6DoF Z traversal all the way to the true architectural front & back air-walls!
  const roomFrontLimit = wb.finite ? Math.max(0.45, -wb.minZ) : Math.max(2.25, winDistM + 0.85);
  const walkThroughLimit = Math.max(2.25, roomFrontLimit, winDistM + 0.85);
  const limitM = Math.max(0.45, Math.min(5.5, Math.max(walkThroughLimit, Number.isFinite(rawLimit) ? rawLimit : walkThroughLimit)));
  poseController.setZNearLimit(limitM);
  if (sliderZ) {
    const minAttr = Math.min(-0.50, -(wb.maxZ || 0.80)).toFixed(2);
    const maxAttr = Math.max(0.30, limitM).toFixed(2);
    if (sliderZ.min !== minAttr) sliderZ.min = minAttr;
    if (sliderZ.max !== maxAttr) sliderZ.max = maxAttr;
  }
  return limitM;
}

function syncPoseTranslationGain(calib) {
  if (state.envId === 'calib_room') {
    // 1:1 Metric Calibration Room must always remain strictly raw 1:1 sensor meters
    poseController.setTranslationGain({ xyGain: 1.0, zGain: 1.0 });
    poseController.setLeverArm([0, 0, 0]);
    poseController.setWorkspaceTether(false);
    poseController.setOccluderAccumGuard(false);
    return;
  }
  const dg = Number.isFinite(calib?.depthGain) ? calib.depthGain : 1.00;
  const xyG = +(1.0 + (dg - 1.0) * 0.35).toFixed(3);
  poseController.setTranslationGain({ xyGain: xyG, zGain: dg });
  // In SBS VR Box mode on phones, rear camera sits ~7.2cm ahead of viewer's eyes (+Z in phone RH frame);
  // on standalone VR headsets (Qiyu), Night Mode, or IMU 3DoF, lever arm MUST be [0, 0, 0] so we never
  // cancel out natural neck-pivot / inertial micro-6DoF parallax!
  poseController.setLeverArm(poseController.getRecommendedLeverArm(state.viewMode));
  // Zero-air-wall close-up walk-in: anchor Z-near limit to the actual subject eye surface (~2.4 cm clearance)
  // so ARKit/ARCore/pinch/slider can lean all the way up to a single eye filling the entire screen!
  syncSubjectCloseUpLimit(calib);
  poseController.setWorkspaceTether(true);
  poseController.setOccluderAccumGuard(true);
}
poseController.setManualPose({
  x: state.headPos[0],
  y: state.headPos[1],
  z: state.headPos[2],
  yawDeg: initialYaw,
  pitchDeg: initialPitch,
  rollDeg: initialRoll,
});

let renderer = null;
const vrBoxUi = new Micro6dofVrBoxUi({
  poseController,
  isQiyu: isQiyuNative,
  hasCapUpdater: hasCapUpdaterPlugin,
  vrHudEl: document.getElementById('vr-hud'),
  vrDividerEl: document.getElementById('vr-divider'),
  vrRotateHintEl: document.getElementById('vr-rotate-hint'),
  calibModalEl: document.getElementById('calib-modal'),
  serverModalEl: document.getElementById('server-modal'),
  touchSheetEl: vrTouchSheetEl,
  onTouchPanelChange(isOpen) {
    if (!isOpen && state.placementOpen) {
      togglePlacementModal(false);
    }
    if (!isOpen && state.hdrTuneOpen) {
      toggleHdrTuneModal(false);
    }
    syncTouchSheetUi();
  },
  onSubModalOpen(modalKind) {
    if (state.placementOpen) {
      togglePlacementModal(false);
    }
    if (state.hdrTuneOpen) {
      toggleHdrTuneModal(false);
    }
    if (modalKind === 'server') {
      refreshLocalCacheStatus().catch(() => {});
      if (typeof syncTokenSyncUi === 'function') syncTokenSyncUi();
    }
  },
  isAnySubModalOpen() {
    return Boolean(vrBoxUi.calibOpen || vrBoxUi.serverOpen || state.placementOpen || state.hdrTuneOpen);
  },
  onResetCalib() {
    if (state.explicitCalibOverrides) {
      state.explicitCalibOverrides.windowDistM = false;
      state.explicitCalibOverrides.windowScale = false;
    }
  },
  onCalibChange(nextCalib, meta = null) {
    const editedKeys = Array.isArray(meta?.keys) ? meta.keys : [];
    let touchedPerPairCalib = false;
    if (meta && meta.reset && state.explicitCalibOverrides) {
      state.explicitCalibOverrides.windowDistM = false;
      state.explicitCalibOverrides.windowScale = false;
      touchedPerPairCalib = true;
    } else if (meta && meta.persist && !state._restoringClipSceneTuning && state.explicitCalibOverrides) {
      if (editedKeys.includes('windowDistM')) {
        state.explicitCalibOverrides.windowDistM = true;
        touchedPerPairCalib = true;
      }
      if (editedKeys.includes('windowScale')) {
        state.explicitCalibOverrides.windowScale = true;
        touchedPerPairCalib = true;
      }
    }
    if (renderer) {
      renderer.setVrCalib(nextCalib, {
        explicitWindowDist: Boolean(state.explicitCalibOverrides?.windowDistM),
        explicitWindowScale: Boolean(state.explicitCalibOverrides?.windowScale),
      });
    }
    syncPoseTranslationGain(nextCalib);
    updateBoxFrameButton();
    syncNativePlayerV2ViewConfig();
    if (touchedPerPairCalib && state.ready && typeof saveCurrentClipSceneTuning === 'function') {
      saveCurrentClipSceneTuning({ immediate: false });
    }
    if (state.ready) renderCurrentFrame(false);
  },
  onAction(actionId, payload) {
    handleVrAction(actionId, payload);
  },
  onOtaCheck(opts) {
    runMicro6dofOtaCheck(opts || { manual: true, applyNow: true });
  },
  async onServerPing(rawUrl) {
    const parsed = parseServerAddress(rawUrl);
    if (!parsed.ok) {
      vrBoxUi.setServerModalState(rawUrl, '地址无效，请检查主机名或端口');
      return;
    }
    let probeBase = parsed.origin || '';
    let useProxy = false;
    const displayPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (probeBase && displayPlugin && typeof displayPlugin.configureRemoteServer === 'function') {
      try {
        const pr = await displayPlugin.configureRemoteServer({
          url: parsed.displayUrl || probeBase,
          token: parsed.token || '',
        });
        if (pr && pr.ok && typeof pr.proxyBaseUrl === 'string' && pr.proxyBaseUrl.trim()) {
          probeBase = pr.proxyBaseUrl.trim().replace(/\/+$/, '');
          useProxy = true;
        }
      } catch (_) {}
    }
    const probeUrl = !useProxy && parsed.token
      ? `${probeBase}/api/micro6dof/library?k=${encodeURIComponent(parsed.token)}`
      : `${probeBase}/api/micro6dof/library`;
    vrBoxUi.setServerModalState(parsed.displayUrl || rawUrl, `正在测试连接 ${parsed.origin || '同源'} …`);
    try {
      const resp = await fetch(probeUrl, { cache: 'no-store' });
      const data = await resp.json();
      const count = Array.isArray(data?.clips) ? data.clips.length : 0;
      vrBoxUi.setServerModalState(
        parsed.displayUrl || rawUrl,
        resp.ok && data?.ok ? `连接成功（发现 ${count} 个微6DoF片段）` : `服务器返回 HTTP ${resp.status}`
      );
    } catch (err) {
      vrBoxUi.setServerModalState(parsed.displayUrl || rawUrl, `连接失败: ${err?.message || err}`);
    } finally {
      // Restore active server proxy target if ping probed a different candidate URL without saving!
      if (useProxy && (parsed.origin !== state.serverBaseUrl || parsed.token !== state.serverToken)) {
        await syncNativeRemoteServerProxy().catch(() => {});
      }
    }
  },
  async onServerSave(rawUrl) {
    const parsed = parseServerAddress(rawUrl);
    if (!parsed.ok) {
      vrBoxUi.setServerModalState(rawUrl, '地址无效，请使用合法的 IP/域名或 http(s):// 地址');
      return;
    }
    state.serverBaseUrl = parsed.origin;
    state.serverToken = parsed.token;
    state.serverDisplayUrl = parsed.displayUrl;
    persistDualPref(SERVER_STORAGE_KEY, parsed.displayUrl || '');
    persistDualPref(SERVER_TOKEN_STORAGE_KEY, parsed.token || '');
    if (parsed.displayUrl) {
      addServerPreset(parsed.displayUrl, parsed.token ? 'Cloudflare 隧道' : parsed.origin);
    }
    await syncNativeRemoteServerProxy();
    state.serverStatusText = parsed.origin
      ? `已连接: ${parsed.origin}${state.usingNativeProxy ? ' (原生流式代理)' : ''}`
      : '已切换为本机同源';
    vrBoxUi.setServerModalState(parsed.displayUrl, state.serverStatusText);
    vrBoxUi.toggleServerModal(false);
    reloadLibraryAndCurrentClip();
    if (otaUpdater?.hasNativePlugin || isQiyuNative) {
      try { sessionStorage.removeItem('qiyu_ota_checked_session'); } catch (_) {}
      runMicro6dofOtaCheck({ manual: false, applyNow: false }).catch(() => {});
    }
  },
});

// Opt-in only (`?autoAlign=1`): never silently hijack or auto-reset the viewer's pose/depth mid-session.
const vrAutoAlign = new VrAutoAlign({ enabled: /[?&]autoAlign=1(?:&|$)/.test(location.search), allowReseat: false });
// Keep playback quiet: silence noisy tracking-limited/recovered popups; only report prolonged network stall in VR.
const vrStatusNotices = new VrStatusNotices({
  video,
  getTracking: () => ({
    source: poseController.source,
    state: poseController.trackingState,
    reason: poseController.trackingFailureReason,
    mode: poseController.nativeMode,
  }),
  trackingNotices: false,
  isActive: () => !captureMode && state.viewMode === 'sbs',
  notify: (text, ms) => vrBoxUi.showToast(text, ms),
});
// Non-VR bottom pill toast so notices (posture switches, loading, tracking loss) are visible outside VR too.
const monoToast = new MonoToast();
// Claude branch: spatial audio (scene ambience + clip audio anchored at the window), see spatialAudio.js.
const spatialAudio = new SpatialAudioEngine({
  video,
  remoteUrlResolver: resolveRemoteAudioAssetUrl,
  isLocalBundleShell: isSlimClientBundleShell,
});
const btnAmbience = document.getElementById('btn-ambience');
function updateAmbienceButtonHud() {
  if (!btnAmbience) return;
  const on = spatialAudio.isEnabled();
  btnAmbience.textContent = on ? '环境声: 开' : '环境声: 关';
  btnAmbience.classList.toggle('is-active', on);
  btnAmbience.setAttribute('aria-pressed', on ? 'true' : 'false');
}
// Event-driven WebView rAF parking state (hoisted above early UI init to avoid TDZ before bootstrap())
let _webviewLoopStarted = false;
let _webviewRafId = 0;
let _webviewSlowTimerId = 0;
let _webviewRafParked = false;
let _webviewLoopMode = 'raf'; // 'raf' | 'slow_timer' | 'parked'
let _webviewRafTicks = 0;
let _webviewSlowTimerTicks = 0;
let _webviewSbsIdleTicks = 0;
let _lastNativeVrFwdY = 0;
let _lastIdleSbsGazeMs = 0;

if (!captureMode) {
  const unlockSpatialAudio = () => { spatialAudio.unlock(); wakeWebviewLoop(); };
  ['pointerdown', 'touchend', 'keydown'].forEach((ev) => window.addEventListener(ev, unlockSpatialAudio, { passive: true }));
  window.addEventListener('gamepadconnected', () => wakeWebviewLoop());
}
btnAmbience?.addEventListener('click', () => {
  spatialAudio.unlock();
  spatialAudio.setEnabled(!spatialAudio.isEnabled());
  updateAmbienceButtonHud();
  wakeWebviewLoop();
});
updateAmbienceButtonHud();
// Claude branch: Apple-style theater dim. While the clip plays in window/immersive mode the photoreal room's exposure
// eases down (video bounce light is added after the dim, so the screen visibly lights the darker room) and eases back on
// pause, background removal or bullet time. Levels: off / light / standard (persisted).
const THEATER_DIM_KEY = 'micro6dof.theaterDim.v1';
const THEATER_DIM_LEVELS = ['off', 'light', 'standard'];
const THEATER_DIM_LABELS = { off: '调暗: 关', light: '调暗: 轻', standard: '调暗: 标准' };
let theaterDimLevel = (() => {
  try { const v = localStorage.getItem(THEATER_DIM_KEY); return THEATER_DIM_LEVELS.includes(v) ? v : 'light'; } catch (_) { return 'light'; }
})();
let theaterDimValue = 1.0;
let theaterDimPushed = 1.0;
let theaterDimForce = null; // test hook: force playing=true
const btnTheaterDim = document.getElementById('btn-theater-dim');
function updateTheaterDimButtonHud() {
  if (!btnTheaterDim) return;
  btnTheaterDim.textContent = THEATER_DIM_LABELS[theaterDimLevel] || '调暗';
  btnTheaterDim.classList.toggle('is-active', theaterDimLevel !== 'off');
  btnTheaterDim.setAttribute('aria-pressed', theaterDimLevel !== 'off' ? 'true' : 'false');
}
function setTheaterDimLevel(level) {
  theaterDimLevel = THEATER_DIM_LEVELS.includes(level) ? level : 'light';
  try { localStorage.setItem(THEATER_DIM_KEY, theaterDimLevel); } catch (_) {}
  updateTheaterDimButtonHud();
  wakeWebviewLoop();
  return theaterDimLevel;
}
function computeTheaterDimTarget() {
  if (theaterDimLevel === 'off') return 1.0;
  const nativeMedia = Boolean(state.nativePlayerV2Active || state.nativeHdrMetalActive);
  const playing = theaterDimForce ?? (nativeMedia ? Boolean(state.nativeHdrPlaying) : !video.paused);
  if (!state.ready || !playing || state.videoBgRemoved || state.bulletActive) return 1.0;
  const meanLuma = Number(getRoomMetadata(state.envId || 'alpine_terrace')?.lighting?.meanLumaLin);
  // Bright daylight rooms dim the most; an already-dark cinema barely changes.
  const std = Number.isFinite(meanLuma) ? Math.min(0.85, Math.max(0.4, 0.4 + (0.12 - meanLuma) * 2.5)) : 0.55;
  return theaterDimLevel === 'standard' ? std : 1 - (1 - std) * 0.5;
}
function updateTheaterDim(dtSec) {
  const target = computeTheaterDimTarget();
  const targetClamped = +Math.max(0.2, Math.min(1.0, Number(target) || 1.0)).toFixed(3);
  if (theaterDimValue === target && (!state.nativePlayerV2Active || Math.abs(theaterDimPushed - targetClamped) <= 1e-4)) {
    return;
  }
  const tau = target < theaterDimValue ? 0.45 : 0.3;
  const k = 1 - Math.exp(-Math.max(0, Math.min(0.1, Number(dtSec) || 0.016)) / tau);
  theaterDimValue += (target - theaterDimValue) * k;
  if (Math.abs(target - theaterDimValue) < 0.002) theaterDimValue = target;
  const clampedEnvDim = +Math.max(0.2, Math.min(1.0, Number(theaterDimValue) || 1.0)).toFixed(3);
  renderer?.spatialEnv?.setEnvDim?.(clampedEnvDim);
  if (state.nativePlayerV2Active && (Math.abs(clampedEnvDim - theaterDimPushed) > 0.02 || (theaterDimValue === target && Math.abs(theaterDimPushed - clampedEnvDim) > 1e-4))) {
    theaterDimPushed = clampedEnvDim;
    try { window.Capacitor?.Plugins?.SpatialDisplay?.setViewConfig?.({ envDim: clampedEnvDim })?.catch?.(() => {}); } catch (_) {}
  }
}
btnTheaterDim?.addEventListener('click', () => {
  const i = THEATER_DIM_LEVELS.indexOf(theaterDimLevel);
  setTheaterDimLevel(THEATER_DIM_LEVELS[(i + 1) % THEATER_DIM_LEVELS.length]);
});
updateTheaterDimButtonHud();
vrBoxUi.onToast = (text, ms) => {
  if (!captureMode && state.viewMode !== 'sbs') monoToast.show(text, ms);
};
// Ensure any interactive VR UI summon/panel/toast immediately wakes WebView rAF from parked SBS idle mode.
for (const mName of [
  'openPanel', 'closePanel', 'summonDock', 'hideDock',
  'toggleTouchPanel', 'toggleCalibModal', 'toggleServerModal',
  'showToast', 'handlePhoneSbsTap', 'handlePhoneSbsLongPress', 'onRecenter',
]) {
  if (typeof vrBoxUi[mName] === 'function') {
    const origFn = vrBoxUi[mName].bind(vrBoxUi);
    vrBoxUi[mName] = (...args) => {
      const res = origFn(...args);
      if (state.viewMode === 'sbs') wakeWebviewLoop();
      return res;
    };
  }
}

// Consumer Stratified UI: developer telemetry strip (#pose-readout, #pose-source-badge, #fps-readout)
// stays hidden by default unless toggled on in Advanced drawer or requested via ?debug=1 / ?telemetry=1.
const DEV_TELEMETRY_STORAGE_KEY = 'micro6dof_dev_telemetry_v1';
const devTelemetryStrip = document.getElementById('dev-telemetry-strip');
const btnDevTelemetry = document.getElementById('btn-dev-telemetry');
let devTelemetryVisible = (() => {
  if (qs.get('debug') === '1' || qs.get('telemetry') === '1') return true;
  try { return localStorage.getItem(DEV_TELEMETRY_STORAGE_KEY) === '1'; } catch (_) { return false; }
})();
function setDevTelemetryVisible(visible, { persist = true } = {}) {
  devTelemetryVisible = Boolean(visible);
  if (devTelemetryStrip) {
    devTelemetryStrip.hidden = !devTelemetryVisible || captureMode || state.viewMode === 'sbs';
  }
  if (btnDevTelemetry) {
    btnDevTelemetry.classList.toggle('is-active', devTelemetryVisible);
    btnDevTelemetry.setAttribute('aria-pressed', devTelemetryVisible ? 'true' : 'false');
    btnDevTelemetry.textContent = devTelemetryVisible ? '📊 隐藏坐标/帧率调试芯片' : '📊 显示坐标/帧率调试芯片';
  }
  if (persist) {
    try { localStorage.setItem(DEV_TELEMETRY_STORAGE_KEY, devTelemetryVisible ? '1' : '0'); } catch (_) {}
  }
  wakeWebviewLoop();
  return devTelemetryVisible;
}
btnDevTelemetry?.addEventListener('click', () => {
  setDevTelemetryVisible(!devTelemetryVisible, { persist: true });
});
setDevTelemetryVisible(devTelemetryVisible, { persist: false });

// Fast Real-Environment Scan -> Local Static 6DoF Spatial Scene (P1: Local Device Sandbox Only)
const roomScanModalEl = document.getElementById('room-scan-modal');
const roomScanPreviewEl = document.getElementById('room-scan-preview');
const roomScanSectorsEl = document.getElementById('room-scan-sectors');
const roomScanLockBadgeEl = document.getElementById('room-scan-lock-badge');
const roomScanProgressTextEl = document.getElementById('room-scan-progress-text');
const roomScanNameInputEl = document.getElementById('room-scan-name-input');
const roomScanEyeHeightEl = document.getElementById('room-scan-eye-height');
const roomScanEyeHeightValEl = document.getElementById('room-scan-eye-height-val');
const roomScanStatusEl = document.getElementById('room-scan-status');
const roomScanListEl = document.getElementById('room-scan-list');
const btnRoomScanStart = document.getElementById('btn-room-scan-start');
const btnRoomScanFinish = document.getElementById('btn-room-scan-finish');
const btnRoomScanCancel = document.getElementById('btn-room-scan-cancel');

if (roomScanSectorsEl && roomScanSectorsEl.childElementCount === 0) {
  for (let i = 0; i < ROOM_SCAN_SECTOR_COUNT; i++) {
    const dot = document.createElement('span');
    dot.className = 'room-scan-sector-dot';
    dot.dataset.sectorIdx = String(i);
    roomScanSectorsEl.appendChild(dot);
  }
}

const roomScanner = new RealRoomScannerController({
  getPoseSnapshot: () => {
    const euler = quatToEulerDeg(state.headQuat);
    return { yawDeg: euler.yawDeg || 0, pitchDeg: euler.pitchDeg || 0, rollDeg: euler.rollDeg || 0 };
  },
  getNativeDisplayPlugin: () => window.Capacitor?.Plugins?.SpatialDisplay || null,
  isLowPowerDevice: () => Boolean(renderer?.deviceTier?.isMobilePerf),
  onCatalogChanged: () => {
    syncEnvCatalogUi(getSpatialEnvCatalog());
    renderScannedRoomsListUi();
  },
  onActivateRoom: async (newRoomId) => {
    renderer?.spatialEnv?.invalidateLocalRoomCache?.(newRoomId);
    syncEnvCatalogUi(getSpatialEnvCatalog());
    setEnvironment(newRoomId);
  },
});

function updateRoomScanProgressUi() {
  const st = roomScanner.getScanState();
  if (roomScanLockBadgeEl) {
    roomScanLockBadgeEl.textContent = !st.scanning
      ? 'AE/AWB: 待机'
      : (st.aeAwbLocked ? 'AE/AWB: 已锁定防色差' : 'AE/AWB: 自动均衡');
  }
  if (roomScanProgressTextEl) {
    roomScanProgressTextEl.textContent = `已覆盖 ${st.coveredSectors} / ${st.totalSectors} 扇区`;
  }
  if (roomScanSectorsEl) {
    const dots = roomScanSectorsEl.children;
    for (let i = 0; i < dots.length; i++) {
      dots[i].classList.toggle('is-captured', Boolean(roomScanner.sectorFrames[i]));
    }
  }
  if (btnRoomScanFinish) {
    btnRoomScanFinish.disabled = st.coveredSectors < ROOM_SCAN_MIN_SECTORS && st.frameCount < ROOM_SCAN_MIN_SECTORS;
  }
  if (btnRoomScanCancel) {
    btnRoomScanCancel.hidden = !st.scanning;
  }
  if (btnRoomScanStart) {
    btnRoomScanStart.textContent = st.scanning ? '🔄 重新环扫' : '📷 开始环扫';
  }
  if (roomScanPreviewEl && st.scanning && roomScanner.capturedFrames.length > 0) {
    const latest = roomScanner.capturedFrames[roomScanner.capturedFrames.length - 1];
    const ctx = roomScanPreviewEl.getContext('2d');
    if (ctx && latest?.rgba) {
      const sec = Math.max(0, Math.min(ROOM_SCAN_SECTOR_COUNT - 1, Math.floor((((latest.yawDeg % 360) + 360) % 360) / (360 / ROOM_SCAN_SECTOR_COUNT))));
      const slotW = Math.floor(roomScanPreviewEl.width / ROOM_SCAN_SECTOR_COUNT);
      const tmp = document.createElement('canvas');
      tmp.width = latest.width;
      tmp.height = latest.height;
      const tctx = tmp.getContext('2d');
      if (tctx) {
        const id = tctx.createImageData(latest.width, latest.height);
        id.data.set(latest.rgba);
        tctx.putImageData(id, 0, 0);
        ctx.drawImage(tmp, sec * slotW, Math.round(roomScanPreviewEl.height * 0.16), slotW + 2, Math.round(roomScanPreviewEl.height * 0.68));
      }
    }
  }
}

async function renderScannedRoomsListUi() {
  if (!roomScanListEl) return;
  const rooms = await roomScanner.listRooms();
  roomScanListEl.innerHTML = '';
  if (rooms.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'modal-status';
    empty.textContent = '暂无本地扫描房间。点击上方「开始环扫」5–10 秒即可生成专属真实房间。';
    roomScanListEl.appendChild(empty);
    return;
  }
  for (const item of rooms) {
    const row = document.createElement('div');
    row.className = 'room-scan-item';
    row.dataset.roomId = item.id;

    const img = document.createElement('img');
    img.className = 'room-scan-item-thumb';
    img.alt = item.label;
    if (item.thumbDataUrl) img.src = item.thumbDataUrl;

    const info = document.createElement('div');
    info.className = 'room-scan-item-info';
    const title = document.createElement('div');
    title.className = 'room-scan-item-title';
    title.textContent = item.label;
    const sub = document.createElement('div');
    sub.className = 'room-scan-item-sub';
    sub.textContent = `地面 ${Number(item.floorY || -1.80).toFixed(2)}m · 覆盖 ${item.coveredSectors || 12}/12 · 🔒本机沙盒`;
    info.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'room-scan-item-actions';

    const btnUse = document.createElement('button');
    btnUse.type = 'button';
    btnUse.className = `pill-btn${state.envId === item.id ? ' is-active' : ''}`;
    btnUse.textContent = state.envId === item.id ? '使用中' : '进入';
    btnUse.addEventListener('click', () => {
      setEnvironment(item.id);
      renderScannedRoomsListUi();
    });

    const btnRename = document.createElement('button');
    btnRename.type = 'button';
    btnRename.className = 'pill-btn';
    btnRename.textContent = '改名';
    btnRename.addEventListener('click', async () => {
      const nextName = (roomScanNameInputEl?.value || '').trim();
      const targetName = (nextName && nextName !== item.label)
        ? nextName
        : (typeof window.prompt === 'function' ? (window.prompt('重命名本机房间', item.label) || '').trim() : '');
      if (!targetName) return;
      await roomScanner.renameRoom(item.id, targetName);
      renderer?.spatialEnv?.invalidateLocalRoomCache?.(item.id);
      await renderScannedRoomsListUi();
    });

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'pill-btn';
    btnDel.textContent = '删除';
    btnDel.addEventListener('click', async () => {
      const wasCurrent = state.envId === item.id;
      await roomScanner.deleteRoom(item.id);
      if (wasCurrent) {
        setEnvironment(PHOTOREAL_DEFAULT_ENV);
      }
      await renderScannedRoomsListUi();
    });

    actions.append(btnUse, btnRename, btnDel);
    row.append(img, info, actions);
    roomScanListEl.appendChild(row);
  }
}

function toggleRoomScanModal(open) {
  if (!roomScanModalEl) return false;
  const next = open === undefined ? roomScanModalEl.hidden : Boolean(open);
  if (next) {
    vrBoxUi.toggleCalibModal(false);
    vrBoxUi.toggleServerModal(false);
    if (typeof togglePlacementModal === 'function') togglePlacementModal(false);
    if (typeof toggleMonoMoreMenu === 'function') toggleMonoMoreMenu(false);
    roomScanModalEl.hidden = false;
    updateRoomScanProgressUi();
    renderScannedRoomsListUi();
  } else {
    roomScanner.stopScan().catch(() => {});
    roomScanModalEl.hidden = true;
  }
  return !roomScanModalEl.hidden;
}

document.getElementById('btn-room-scan')?.addEventListener('click', () => toggleRoomScanModal(true));
document.getElementById('btn-vts-room-scan')?.addEventListener('click', () => {
  vrBoxUi.toggleTouchPanel(false);
  toggleRoomScanModal(true);
});
document.getElementById('btn-room-scan-close')?.addEventListener('click', () => toggleRoomScanModal(false));
roomScanEyeHeightEl?.addEventListener('input', () => {
  const v = Number(roomScanEyeHeightEl.value) || 1.80;
  if (roomScanEyeHeightValEl) roomScanEyeHeightValEl.textContent = `${v.toFixed(2)} m`;
});
btnRoomScanStart?.addEventListener('click', async () => {
  if (roomScanStatusEl) roomScanStatusEl.textContent = '正在启动相机并锁定曝光/白平衡，请原地缓慢水平转身一圈（5–10 秒）…';
  if (roomScanPreviewEl) {
    const ctx = roomScanPreviewEl.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, roomScanPreviewEl.width, roomScanPreviewEl.height);
  }
  try {
    await roomScanner.startScan({
      onProgress: (st) => {
        updateRoomScanProgressUi();
        if (roomScanStatusEl) {
          roomScanStatusEl.textContent = st.coveredSectors >= ROOM_SCAN_SECTOR_COUNT
            ? '已完成 360° 全方向采集！点击「生成并进入房间」即可保存。'
            : `环扫采集中：已覆盖 ${st.coveredSectors}/${st.totalSectors} 扇区${st.detectedFloorYM ? ` · 已检测地面 ${st.detectedFloorYM.toFixed(2)}m` : ''}`;
        }
      },
    });
    updateRoomScanProgressUi();
  } catch (err) {
    if (roomScanStatusEl) roomScanStatusEl.textContent = `无法启动环扫: ${err?.message || err}`;
    updateRoomScanProgressUi();
  }
});
btnRoomScanCancel?.addEventListener('click', async () => {
  await roomScanner.stopScan();
  if (roomScanStatusEl) roomScanStatusEl.textContent = '已取消当前环扫。';
  updateRoomScanProgressUi();
});
btnRoomScanFinish?.addEventListener('click', async () => {
  const label = (roomScanNameInputEl?.value || '我的真实房间').trim() || '我的真实房间';
  const eyeHeightM = Number(roomScanEyeHeightEl?.value) || 1.80;
  if (roomScanStatusEl) roomScanStatusEl.textContent = '正在球面拼接全景、修补天顶/天底、生成轻量深度与环境光照并写入本机沙盒…';
  try {
    const res = await roomScanner.finishAndSaveScan({ label, eyeHeightM, activate: true });
    updateRoomScanProgressUi();
    await renderScannedRoomsListUi();
    if (roomScanStatusEl) {
      roomScanStatusEl.textContent = `已生成并切换至「${res.label}」（地面 ${res.floorY.toFixed(2)}m · 🔒仅存本机沙盒）`;
    }
  } catch (err) {
    if (roomScanStatusEl) roomScanStatusEl.textContent = `生成失败: ${err?.message || err}`;
  }
});
// Keep screen awake on web VR-box path (native shells hold wake lock natively).
const screenWakeLock = new ScreenWakeLock();
function syncScreenWakeLock() {
  const native = typeof poseController.hasNativeDisplayPlugin === 'function' && poseController.hasNativeDisplayPlugin();
  screenWakeLock.set(!native && !captureMode && (state.viewMode === 'sbs' || !video.paused));
}
video.addEventListener('play', syncScreenWakeLock);
video.addEventListener('pause', syncScreenWakeLock);
video.addEventListener('ended', syncScreenWakeLock);
// Bluetooth remotes / gamepads / media keys inside VR (Left/Right seek instead of shifting 6DoF origin away from real head).
const vrRemoteInput = new VrRemoteInput({
  isActive: () => state.viewMode === 'sbs' && !captureMode,
  run: (cmd) => {
    switch (cmd) {
      case 'select':
        vrBoxUi.handlePhoneSbsTap();
        break;
      case 'back':
        handleBackRequest();
        break;
      case 'seekBack':
      case 'seekFwd': {
        const sec = cmd === 'seekFwd' ? 10 : -10;
        handleVrAction('seekDelta', sec);
        vrBoxUi.showToast(sec > 0 ? '快进 10 秒' : '后退 10 秒', 1100);
        break;
      }
      case 'volUp':
      case 'volDown':
        handleVrAction('volumeDelta', cmd === 'volUp' ? 0.1 : -0.1);
        break;
      case 'togglePlay':
        handleVrAction('play');
        break;
      case 'nextClip':
      case 'prevClip':
        handleVrAction(cmd);
        break;
      default:
        break;
    }
  },
});
vrRemoteInput.attach(window);

function syncOtaStatusDisplay(customStatus = null, btnLabel = null) {
  let statusText = customStatus;
  if (!statusText) {
    if (isQiyuNative) {
      statusText = window.__QIYU_NATIVE__?.bundleStatus || '内置包';
    } else if (otaUpdater && typeof otaUpdater.getSummary === 'function') {
      const s = otaUpdater.getSummary();
      const tag = s.isOta ? 'OTA' : '内置';
      statusText = `前端版本 v${s.effectiveVersion} [${tag}]`;
      if (s.rolledBackThisBoot && s.lastFailedBundle?.version) {
        statusText += ` · 已回滚故障包 v${s.lastFailedBundle.version}`;
      } else if (s.stagedNextBundle?.version) {
        statusText += ` · 已预下载 v${s.stagedNextBundle.version}`;
      }
    } else {
      statusText = '内置包';
    }
  } else if (otaUpdater && typeof otaUpdater.getSummary === 'function') {
    const s = otaUpdater.getSummary();
    if (s?.rolledBackThisBoot && s.lastFailedBundle?.version && !String(statusText).includes('已回滚故障包')) {
      statusText = `${statusText} · 已回滚故障包 v${s.lastFailedBundle.version}`;
    }
  }
  state.diagInfo.bundleStatus = statusText;
  vrBoxUi.setOtaStatus(statusText, btnLabel);
}

async function runMicro6dofOtaCheck({ manual = false, applyNow = false } = {}) {
  if (otaCheckInFlight) {
    if (manual) vrBoxUi.showToast('正在检查前端热更新，请稍候…');
    return null;
  }
  if (isQiyuNative && typeof window.__QIYU_NATIVE__?.checkWebBundleUpdate === 'function') {
    if (!manual) {
      try {
        if (sessionStorage.getItem('qiyu_ota_checked_session') === '1') return null;
        sessionStorage.setItem('qiyu_ota_checked_session', '1');
      } catch (_) {}
    }
    const checkOnly = !applyNow;
    otaCheckInFlight = true;
    try {
      if (manual) vrBoxUi.showToast('正在检查前端热更新…');
      const res = await window.__QIYU_NATIVE__.checkWebBundleUpdate(
        state.serverDisplayUrl || state.serverBaseUrl,
        { checkOnly }
      );
      const msg = res?.message || (res?.updated ? '已更新，正在重载…' : (res?.available ? `发现热更 ${res.version || ''}` : '已是最新版本'));
      const btnHint = res?.available && checkOnly ? `点击更新 ${res.version || ''}` : null;
      syncOtaStatusDisplay(msg, btnHint);
      if (manual || res?.updated) vrBoxUi.showToast(msg);
      return res;
    } catch (err) {
      const msg = `热更新失败: ${err?.message || err}`;
      syncOtaStatusDisplay(msg);
      if (manual) vrBoxUi.showToast(msg);
      return null;
    } finally {
      otaCheckInFlight = false;
    }
  }

  otaCheckInFlight = true;
  try {
    if (!otaUpdater) {
      otaUpdater = await initUpdaterAtBoot({ params: qs });
      window.__micro6dofUpdater = otaUpdater;
      if (otaUpdater && !otaUpdater.reloadingToPendingNext) {
        await otaUpdater.notifyReady().catch(() => {});
      }
    }
    if (!otaUpdater || otaUpdater.reloadingToPendingNext) return null;

    // If a verified bundle is already staged and user clicked manually, apply it immediately!
    if (
      manual &&
      applyNow &&
      otaUpdater.stagedNextBundle?.id &&
      typeof otaUpdater.plugin?.set === 'function'
    ) {
      const nextVer = otaUpdater.stagedNextBundle.version || '';
      const msg = `正在立即切换热更 v${nextVer}…`;
      syncOtaStatusDisplay(msg);
      vrBoxUi.showToast(msg);
      await otaUpdater.plugin.set({ id: otaUpdater.stagedNextBundle.id });
      return otaUpdater.getSummary();
    }

    if (manual) {
      syncOtaStatusDisplay('正在检查前端热更新…');
      vrBoxUi.showToast('正在检查前端热更新…');
    }

    const serverUrl = state.activeFetchBaseUrl || state.serverBaseUrl;
    const authToken = state.usingNativeProxy ? '' : state.serverToken;
    const summary = await otaUpdater.checkAndStageUpdate({
      serverUrl,
      authToken,
      force: manual,
    });
    const curVer = summary?.effectiveVersion || '2.3.0';
    const srcTag = summary?.isOta ? 'OTA' : '内置';
    const manifestVer = summary?.manifest?.version || summary?.stagedNextBundle?.version || '';

    switch (summary?.checkStatus) {
      case 'staged_next': {
        state.diagInfo.otaActionHint = `点此立即切换 v${manifestVer}`;
        if (
          applyNow &&
          otaUpdater.stagedNextBundle?.id &&
          typeof otaUpdater.plugin?.set === 'function'
        ) {
          const msg = `已下载热更 v${manifestVer}，正在立即生效…`;
          syncOtaStatusDisplay(msg, `⚡ 正在切换 v${manifestVer}`);
          vrBoxUi.showToast(msg);
          await otaUpdater.plugin.set({ id: otaUpdater.stagedNextBundle.id });
        } else {
          const msg = `前端 v${curVer} [${srcTag}] → 已预下载 v${manifestVer}（下次打开生效或点立即切换）`;
          syncOtaStatusDisplay(msg, `⚡ 立即切换 v${manifestVer}`);
          vrBoxUi.showToast(`发现新版热更 v${manifestVer}，已预下载，点「检查热更新」可立即切换`);
        }
        break;
      }
      case 'up_to_date': {
        state.diagInfo.otaActionHint = `已是最新 v${curVer}`;
        const msg = `前端版本 v${curVer} [${srcTag}]（已是最新）`;
        syncOtaStatusDisplay(msg, '🔄 检查热更新');
        if (manual) vrBoxUi.showToast(`已是最新前端版本 v${curVer}`);
        break;
      }
      case 'no_manifest': {
        state.diagInfo.otaActionHint = '服务器暂未发布热更';
        const msg = `前端版本 v${curVer} [${srcTag}]（服务器暂未发布热更包）`;
        syncOtaStatusDisplay(msg, '🔄 检查热更新');
        if (manual) vrBoxUi.showToast('服务器暂未发布热更新包');
        break;
      }
      case 'verified_no_plugin': {
        state.diagInfo.otaActionHint = '当前环境刷新即最新';
        const msg = `签名校验通过 v${manifestVer}（浏览器/非热更壳直接刷新即最新）`;
        syncOtaStatusDisplay(msg, '🔄 检查热更新');
        if (manual) vrBoxUi.showToast(`服务端最新 v${manifestVer}，当前端刷新即可同步`);
        break;
      }
      case 'signature_invalid': {
        const msg = '热更新签名校验失败，已拒绝安装';
        syncOtaStatusDisplay(msg, '🔄 重新检查热更新');
        vrBoxUi.showToast(msg);
        break;
      }
      case 'skipped_min_native': {
        const minNative = summary?.manifest?.minNativeVersion || '';
        const msg = `新版本 v${manifestVer} 需原生壳 >= v${minNative}`;
        syncOtaStatusDisplay(msg, '🔄 检查热更新');
        if (manual) vrBoxUi.showToast(msg);
        break;
      }
      case 'skipped_failed_blacklist': {
        const msg = `已跳过曾启动失败的版本 v${manifestVer}`;
        syncOtaStatusDisplay(msg, '🔄 检查热更新');
        if (manual) vrBoxUi.showToast(msg);
        break;
      }
      default: {
        const detail = summary?.checkError || summary?.checkStatus || '未知错误';
        const msg = `热更新检查失败: ${detail}`;
        syncOtaStatusDisplay(msg, '🔄 重试热更新');
        if (manual) vrBoxUi.showToast(msg);
        break;
      }
    }
    return summary;
  } catch (err) {
    const msg = `热更新异常: ${err?.message || err}`;
    syncOtaStatusDisplay(msg, '🔄 重试热更新');
    if (manual) vrBoxUi.showToast(msg);
    return null;
  } finally {
    otaCheckInFlight = false;
  }
}

// Apply any URL optical/window overrides (non-persisting so E2E URL params don't pollute localStorage)
const urlCalibOverrides = {};
if (parseOptionalNumber('ipd') !== null) urlCalibOverrides.ipdMm = parseOptionalNumber('ipd');
if (parseOptionalNumber('fov') !== null) urlCalibOverrides.fovDeg = parseOptionalNumber('fov');
if (parseOptionalNumber('k1') !== null) urlCalibOverrides.k1 = parseOptionalNumber('k1');
if (parseOptionalNumber('k2') !== null) urlCalibOverrides.k2 = parseOptionalNumber('k2');
if (parseOptionalNumber('chroma') !== null) urlCalibOverrides.chroma = parseOptionalNumber('chroma');
if (parseOptionalNumber('lensPx') !== null) urlCalibOverrides.lensDistancePx = parseOptionalNumber('lensPx');
if (parseOptionalNumber('winDist') !== null) urlCalibOverrides.windowDistM = parseOptionalNumber('winDist');
if (parseOptionalNumber('winScale') !== null) urlCalibOverrides.windowScale = parseOptionalNumber('winScale');
if (parseOptionalNumber('stereoScale') !== null) urlCalibOverrides.stereoScale = parseOptionalNumber('stereoScale');
if (parseOptionalNumber('depthRelief') !== null) urlCalibOverrides.depthRelief = parseOptionalNumber('depthRelief');
if (parseOptionalNumber('parallaxGain') !== null) urlCalibOverrides.parallaxGain = parseOptionalNumber('parallaxGain');
if (parseOptionalNumber('depthGain') !== null) urlCalibOverrides.depthGain = parseOptionalNumber('depthGain');
if (qs.get('boxFrame') !== null) urlCalibOverrides.boxFrame = qs.get('boxFrame') !== '0';
if (urlCalibOverrides.windowDistM !== undefined) state.explicitCalibOverrides.windowDistM = true;
if (urlCalibOverrides.windowScale !== undefined) state.explicitCalibOverrides.windowScale = true;
if (Object.keys(urlCalibOverrides).length > 0) {
  vrBoxUi.updateCalib(urlCalibOverrides, false);
}
try {
  const elWinDist = document.getElementById('calib-win-dist');
  const elWinScale = document.getElementById('calib-win-scale');
  const elCalibReset = document.getElementById('btn-calib-reset');
  if (elWinDist) {
    elWinDist.addEventListener('input', () => { state.explicitCalibOverrides.windowDistM = true; }, true);
  }
  if (elWinScale) {
    elWinScale.addEventListener('input', () => { state.explicitCalibOverrides.windowScale = true; }, true);
  }
  if (elCalibReset) {
    elCalibReset.addEventListener('click', () => {
      state.explicitCalibOverrides.windowDistM = false;
      state.explicitCalibOverrides.windowScale = false;
    }, true);
  }
} catch (_) {}
syncPoseTranslationGain(vrBoxUi.getCalib());
vrBoxUi.setServerModalState(
  state.serverDisplayUrl || state.serverBaseUrl,
  state.serverBaseUrl ? `当前服务器: ${state.serverBaseUrl}` : '当前使用同源服务器'
);

let avatarPanelUi = null;

try {
  const targetBootEnv = pendingInitialEnvParam || state.envId;
  // Native iOS/Android/Qiyu shells render the 3D spatial environment on Native Metal/GLES — mark spatialEnv
  // externalGpuManaged BEFORE setEnvironment(...) so WKWebView/WebView never fetches & decodes duplicate 4K rooms!
  const isNativeGpuShellAtBoot = Boolean(
    !captureMode &&
    qs.get('nativePlayer') !== '0' &&
    (
      window.webkit?.messageHandlers?.bridge ||
      (
        window.Capacitor &&
        typeof window.Capacitor.isNativePlatform === 'function' &&
        window.Capacitor.isNativePlatform() &&
        typeof window.Capacitor.Plugins?.SpatialDisplay?.configureNativePlayer === 'function'
      ) ||
      (
        isQiyuNative &&
        typeof window.Capacitor?.Plugins?.SpatialDisplay?.configureNativePlayer === 'function'
      )
    )
  );
  const shouldDeferInitialRoomAssets = Boolean(
    !captureMode &&
    qs.get('simSmoke') !== '1' &&
    targetBootEnv &&
    (
      normalizeSpatialEnvId(targetBootEnv) !== targetBootEnv ||
      (
        isReal6DofRoomId(targetBootEnv) &&
        !isOfflineBundledRoomId(targetBootEnv) &&
        (isSlimClientBundleShell() || Boolean(state.serverBaseUrl))
      )
    )
  );
  renderer = new VisionWindowRenderer(canvas, {
    featherOverride,
    captureMode,
    showFrustumWalls: qs.get('walls') === '1',
    overrideTier: qs.get('tier') || null,
    viewMode: state.viewMode,
    vrCalib: vrBoxUi.getCalib(),
    vrCalibExplicit: { ...state.explicitCalibOverrides },
    initialEnvId: state.envId,
    deferRoomAssetLoad: shouldDeferInitialRoomAssets,
    externalGpuManaged: isNativeGpuShellAtBoot,
    remoteServerResolver: () => ({
      serverBaseUrl: state.activeFetchBaseUrl || state.serverBaseUrl || '',
      token: !state.usingNativeProxy ? (state.serverToken || '') : '',
      isClientBundleShell: isSlimClientBundleShell(),
    }),
    avatarAssetUrlResolver: (relPath) => apiUrl(relPath),
    onAvatarsChange(snap) {
      if (!_inAvatarAccumUpdate) avatarPlaceAccum = null;
      if (avatarPanelUi) avatarPanelUi.render(snap);
      if (typeof syncPlacementUi === 'function') syncPlacementUi();
      syncNativePlayerV2Avatars();
      if (snap && typeof snap.showAvatarsInVr === 'boolean' && snap.showAvatarsInVr !== state._lastSyncedShowAvatarsInVr) {
        state._lastSyncedShowAvatarsInVr = snap.showAvatarsInVr;
        syncNativePlayerV2ViewConfig();
      }
      if (state.ready) renderCurrentFrame(false);
      else if (renderer) renderer.renderEnvironmentPreview(state.headPos, state.headQuat);
    },
    onAvatarSpeechSync(ev) {
      pushNativePlayerV2AvatarSpeech(ev);
      if (ev?.active) wakeWebviewLoop();
    },
    onEnvAssetLoaded() {
      if (state.ready) renderCurrentFrame(false);
      else if (renderer) renderer.renderEnvironmentPreview(state.headPos, state.headQuat);
    },
  });
  if (renderer?.deviceTier) {
    document.body.classList.toggle('is-mobile-perf', Boolean(renderer.deviceTier.isMobilePerf));
  }
  if (isNativeGpuShellAtBoot && renderer?.spatialEnv && typeof renderer.spatialEnv.setExternalGpuManaged === 'function') {
    renderer.spatialEnv.setExternalGpuManaged(true);
  }
  if (isNativeGpuShellAtBoot && renderer?.avatarManager && typeof renderer.avatarManager.setExternalGpuManaged === 'function') {
    renderer.avatarManager.setExternalGpuManaged(true);
  }
  if (renderer?.spatialEnv && typeof renderer.spatialEnv.setOnCatalogUpdated === 'function') {
    renderer.spatialEnv.setOnCatalogUpdated((catalog) => {
      syncEnvCatalogUi(catalog);
    });
  }
  renderer.setEnvironment(state.envId);
  spatialAudio.setScene(state.envId, getRoomMetadata(state.envId));
  renderer.setQualityPreference(state.qualityPreference);
  renderer.setPlacementPose(state.placementPose);
  applyWideAngleMode(readWideAngleMode());
  if (typeof renderer.setHdrTuning === 'function') {
    renderer.setHdrTuning(state.hdrTuning);
  }
  if (renderer.deviceTier?.gpuRenderer) {
    state.diagInfo.gpuRenderer = renderer.deviceTier.gpuRenderer;
  }
  if (vrBoxUi.capsuleCanvas) {
    renderer.bindCapsuleCanvas(vrBoxUi.capsuleCanvas);
  }
  avatarPanelUi = createAvatarPanelUi({
    getManager: () => renderer?.avatarManager || null,
    getHeadPose: () => getHeadPose(),
    onToast: (msg) => vrBoxUi.showToast(msg),
    onSyncNative: () => syncNativePlayerV2Avatars(),
    onOpenUnifiedPlace: (instanceId) => {
      setPlacementTarget(instanceId);
      setDragPlaceMode(true);
    },
  });
  if (renderer?.avatarManager) {
    if (typeof renderer.avatarManager.setOnLocalPersist === 'function') {
      renderer.avatarManager.setOnLocalPersist(() => {
        if (state._bootInitialLoadDone && !state._applyingRemoteTokenSync && typeof tokenPoseSync !== 'undefined' && tokenPoseSync) {
          tokenPoseSync.notifyLocalChange({ immediate: false, dirtyAvatars: true });
        }
      });
    }
    // Restore persisted avatars cleanly at boot using built-in manifest (zero extra boot network latency);
    // live avatars_manifest.json refreshes on-demand when opening the Digital Human panel.
    Promise.resolve()
      .then(() => {
        if (!captureMode && qs.get('simSmoke') !== '1') {
          return renderer.avatarManager.restorePersistedState();
        }
        return null;
      })
      .then(() => {
        if (avatarPanelUi) avatarPanelUi.render();
        syncNativePlayerV2Avatars();
      })
      .catch(() => {});
  }
  if (vrBoxUi.drawerCanvas) {
    renderer.bindDrawerCanvas(vrBoxUi.drawerCanvas);
  }
  if (vrBoxUi.recenterCanvas && typeof renderer.bindRecenterCanvas === 'function') {
    renderer.bindRecenterCanvas(vrBoxUi.recenterCanvas);
  }
  if (typeof renderer.setVideoBgRemoved === 'function') {
    renderer.setVideoBgRemoved(state.videoBgRemoved);
  }
} catch (err) {
  state.error = err;
  showError(`WebGL2 initialization failed: ${err.message || err}`);
}

if (envSelect) envSelect.value = state.envId;
if (qualitySelect) {
  qualitySelect.value = state.qualityPreference;
  qualitySelect.addEventListener('change', () => {
    setPlaybackQuality(qualitySelect.value);
  });
}

function addServerPreset(url, label = '') {
  const clean = String(url || '').trim();
  if (!clean) return;
  const existing = state.serverPresets.find((p) => p.url === clean);
  if (existing) {
    if (label && existing.label === clean) existing.label = label;
  } else {
    state.serverPresets.unshift({ url: clean, label: label || clean });
    if (state.serverPresets.length > 10) state.serverPresets.length = 10;
  }
  try {
    const customOnly = state.serverPresets.filter(
      (p) => !['http://192.168.1.3:8888', 'https://192.168.1.3:8443', 'http://127.0.0.1:8888'].includes(p.url)
    );
    persistDualPref(CF_PRESETS_STORAGE_KEY, JSON.stringify(customOnly));
  } catch (_) {}
}

// Pre-allocated FPS ring buffer & scratch vectors (zero per-frame heap allocations)
const DELTA_RING_LEN = 60;
const deltaRing = new Float32Array(DELTA_RING_LEN);
let deltaRingIdx = 0;
let deltaRingCount = 0;
let lastRafTs = 0;
let lastHudTs = 0;
const _forwardLocal = [0, 0, -1];
const _forwardWorld = [0, 0, -1];
const _nativeVrGazePosScratch = new Float32Array(3);
const _nativeVrGazeQuatScratch = new Float32Array(4);
const _nativeVrGazePoseOut = { pos: _nativeVrGazePosScratch, quat: _nativeVrGazeQuatScratch, fromNative: true };
const _jsVrGazePoseOut = { pos: null, quat: null, fromNative: false };

function recordFrameDelta(now) {
  let dtSec = 1 / 60;
  if (lastRafTs > 0) {
    const dt = now - lastRafTs;
    if (dt > 0 && dt < 2000) {
      dtSec = dt / 1000;
      deltaRing[deltaRingIdx] = dt;
      deltaRingIdx = (deltaRingIdx + 1) % DELTA_RING_LEN;
      if (deltaRingCount < DELTA_RING_LEN) deltaRingCount++;
      let sum = 0;
      for (let i = 0; i < deltaRingCount; i++) sum += deltaRing[i];
      if (sum > 0) {
        state.fps = +((deltaRingCount * 1000) / sum).toFixed(2);
      }
    }
  }
  lastRafTs = now;
  return dtSec;
}

function formatEnvSelectOptionText(entry) {
  if (!entry) return '';
  const lbl = String(entry.label || entry.id || '');
  if (entry.isRealRoom && !/6DoF/i.test(lbl)) {
    return `${lbl} (6DoF实景)`;
  }
  return lbl;
}

// Claude branch: photoreal manifest scenes first in the scene list (window select + VR panel), older ones after.
// Default bundled scene `cl_alpine_deck` leads; remaining photoreal rooms download on demand & cache locally.
const PHOTOREAL_ENV_ORDER = ['cl_alpine_deck', 'cozy_pink_bedroom', 'seaside_villa_suite', 'cl_cloud_summit', 'cl_lake_lounge', 'cl_rain_reading_room', 'cl_night_lake_deck', 'cl_snow_cabin', 'cl_home_cinema'];
function orderEnvCatalog(list) {
  const rank = (id) => { const i = PHOTOREAL_ENV_ORDER.indexOf(id); return i < 0 ? PHOTOREAL_ENV_ORDER.length : i; };
  return list.map((e, i) => ({ e, i })).sort((a, b) => (rank(a.e.id) - rank(b.e.id)) || (a.i - b.i)).map((x) => x.e);
}

// Retired legacy static/debug scene IDs hidden from default consumer #env-select dropdown
// (still addressable by explicit ?env= URL param or programmatic setEnvironment for backward test compatibility).
const RETIRED_UI_SCENE_IDS = new Set(['alpine_terrace', 'sky_lounge', 'vision_mountain', 'calib_room']);

function syncEnvCatalogUi(catalog = getSpatialEnvCatalog()) {
  const list = orderEnvCatalog(Array.isArray(catalog) && catalog.length > 0 ? catalog : getSpatialEnvCatalog());
  state.envCatalog = list;
  const uiList = list.filter((e) => !RETIRED_UI_SCENE_IDS.has(e.id));
  if (envSelect) {
    const prevSig = Array.from(envSelect.options).map((o) => `${o.value}\t${o.textContent}`).join('\n');
    const nextSig = uiList.map((e) => `${e.id}\t${formatEnvSelectOptionText(e)}`).join('\n');
    if (prevSig !== nextSig) {
      envSelect.innerHTML = '';
      for (const entry of uiList) {
        const opt = document.createElement('option');
        opt.value = entry.id;
        opt.textContent = formatEnvSelectOptionText(entry);
        envSelect.appendChild(opt);
      }
    }
  }
  if (pendingInitialEnvParam && list.some((e) => e.id === pendingInitialEnvParam)) {
    const target = pendingInitialEnvParam;
    pendingInitialEnvParam = '';
    if (bootNativeProxySynced || isOfflineBundledRoomId(target)) {
      renderer?.spatialEnv?.setDeferRoomAssetLoad?.(false);
    }
    if (state.envId !== target) {
      setEnvironment(target);
      return list;
    }
  } else if (bootNativeProxySynced && renderer?.spatialEnv?._manifestLoaded) {
    renderer?.spatialEnv?.setDeferRoomAssetLoad?.(false);
  }
  const validEnvId = normalizeSpatialEnvId(state.envId);
  if (validEnvId !== state.envId) {
    setEnvironment(validEnvId);
    return list;
  }
  if (envSelect && uiList.some((e) => e.id === state.envId)) {
    envSelect.value = state.envId;
  }
  if (vrBoxUi && vrBoxUi.activePanel === 'envs') {
    vrBoxUi._lastDrawDrawerSig = '';
  }
  if (typeof syncRoom6DofUi === 'function') {
    syncRoom6DofUi(true);
  }
  return list;
}

async function refreshOnlineSpatialRooms({ force = true, serverBaseUrl = null, token = null } = {}) {
  const effBase = serverBaseUrl !== null ? serverBaseUrl : (state.activeFetchBaseUrl || state.serverBaseUrl || '');
  const effToken = token !== null ? token : (!state.usingNativeProxy ? (state.serverToken || '') : '');
  try {
    if (renderer?.spatialEnv && typeof renderer.spatialEnv.refreshRoomsManifest === 'function') {
      const res = await renderer.spatialEnv.refreshRoomsManifest({
        serverBaseUrl: effBase,
        token: effToken,
        force,
      });
      syncEnvCatalogUi(res?.catalog || getSpatialEnvCatalog());
      return res;
    }
    const res = await refreshRoomsManifest({
      serverBaseUrl: effBase,
      token: effToken,
      force,
    });
    syncEnvCatalogUi(res?.catalog || getSpatialEnvCatalog());
    return res;
  } catch (_) {
    const cat = getSpatialEnvCatalog();
    syncEnvCatalogUi(cat);
    return { ok: false, catalog: cat };
  } finally {
    renderer?.spatialEnv?.setDeferRoomAssetLoad?.(false);
  }
}

function getEnvLabel(envId) {
  const catalog = Array.isArray(state.envCatalog) && state.envCatalog.length > 0
    ? state.envCatalog
    : getSpatialEnvCatalog();
  const entry = catalog.find((e) => e.id === envId) || SPATIAL_ENV_CATALOG.find((e) => e.id === envId);
  return entry ? entry.label : envId;
}

function updatePoseHud(force = false) {
  const now = performance.now();
  const hudHidden = Boolean(
    state.hudHidden
    || document.body.classList.contains('is-hud-hidden')
    || document.body.classList.contains('hud-hidden')
    || state.viewMode === 'sbs'
  );
  if (!force && (now - lastHudTs < 120 || hudHidden)) return;
  lastHudTs = now;

  const hx = state.headPos[0];
  const hy = state.headPos[1];
  const dzWorld = -state.headPos[2];
  const telemetryShown = Boolean(devTelemetryVisible && !captureMode && state.viewMode !== 'sbs' && !hudHidden);
  if (telemetryShown || force) {
    const euler = quatToEulerDeg(state.headQuat);
    if (poseReadout) {
      const showYaw = Math.abs(euler.yawDeg) >= 0.5 || poseController.source === 'native' || poseController.source === 'replay';
      const yawSuffix = showYaw ? ` · ${euler.yawDeg >= 0 ? '+' : ''}${Math.round(euler.yawDeg)}°` : '';
      const nextPoseText = `X ${hx >= 0 ? '+' : ''}${hx.toFixed(2)}  Y ${hy >= 0 ? '+' : ''}${hy.toFixed(2)}  Z ${dzWorld >= 0 ? '+' : ''}${dzWorld.toFixed(2)} m${yawSuffix}`;
      if (poseReadout.textContent !== nextPoseText) {
        poseReadout.textContent = nextPoseText;
      }
    }
    if (poseSourceBadge) {
      const srcTag = poseController.source === 'native'
        ? (poseController.nativeMode === 'imu_3dof' || poseController.nativeDof === 3
          ? 'IMU 3DoF'
          : `AR 6DoF${poseController.poseHz > 0 ? ` ${Math.round(poseController.poseHz)}Hz` : ''}`)
        : poseController.source === 'web_gyro'
          ? 'GYRO 3DoF'
          : poseController.source === 'replay'
            ? 'REPLAY 6DoF'
            : 'MANUAL';
      const nextBadgeText = `6DoF: ${srcTag}`;
      if (poseSourceBadge.textContent !== nextBadgeText) {
        poseSourceBadge.textContent = nextBadgeText;
      }
    }
    if (fpsReadout) {
      const srcFps = state.meta?.fps ? `${Math.round(state.meta.fps)}p` : '';
      const nextFpsText = state.fps > 0
        ? `${Math.round(state.fps)} fps${srcFps ? ` · ${srcFps}` : ''}`
        : '-- fps';
      if (fpsReadout.textContent !== nextFpsText) {
        fpsReadout.textContent = nextFpsText;
      }
    }
  }
  if (sliderZ && (!hudHidden || force)) {
    const zMin = Number(sliderZ.min);
    const zMax = Number(sliderZ.max);
    const rawSliderVal = captureMode ? state.physPose.dzM : dzWorld;
    const clampedSlider = Math.max(
      Number.isFinite(zMin) ? zMin : -0.50,
      Math.min(Number.isFinite(zMax) ? zMax : 1.35, rawSliderVal)
    );
    const nextSliderVal = clampedSlider.toFixed(2);
    if (sliderZ.value !== nextSliderVal) {
      sliderZ.value = nextSliderVal;
    }
  }
  if (!hudHidden || force) {
    updateAngleGuideHud();
  }
}

const AIR_WALL_LABELS = Object.freeze({
  left: '已接近左侧墙体边界',
  right: '已接近右侧墙体边界',
  front: '已接近前方墙体边界',
  back: '已接近后方墙体边界',
  floor: '已接近地面边界',
  ceil: '已接近天花板边界',
  ceiling: '已接近天花板边界',
});

function getActiveAirWallState() {
  if (state.envId === 'calib_room' || captureMode) {
    return { clamped: false, intensity: 0, wall: null, distToWallM: Infinity, pos: [...state.headPos] };
  }
  if (state.nativePlayerV2Active && state.nativePoseTelemetry?.airWall) {
    const telAge = performance.now() - (state.nativePoseTelemetry.ts || 0);
    if (Number.isFinite(telAge) && telAge >= 0 && telAge < 900) {
      return state.nativePoseTelemetry.airWall;
    }
  }
  if (renderer && !state.nativePlayerV2Active && typeof renderer.getLastAirWallState === 'function') {
    return renderer.getLastAirWallState();
  }
  return clampHeadPosToRoomAirWall(state.headPos, state.envId);
}

function updateAirWallHud() {
  if (!airWallPill || !airWallText) return;
  if (captureMode || state.viewMode === 'sbs' || state.envId === 'calib_room') {
    airWallPill.hidden = true;
    return;
  }
  const aw = getActiveAirWallState();
  const show = Boolean(aw && aw.intensity > 0.25 && aw.wall && aw.wall !== 'none');
  airWallPill.hidden = !show;
  if (show) {
    const label = AIR_WALL_LABELS[aw.wall] || '已接近房间边界';
    airWallText.textContent = aw.clamped ? `${label} · 空气墙轻缓冲` : label;
    airWallPill.style.opacity = String(Math.min(1, 0.45 + aw.intensity * 0.55).toFixed(2));
  }
}

function syncRoom6DofUi(forceRebuildPresets = false, skipSliderId = null) {
  if (typeof state === 'undefined' || !state || typeof poseController === 'undefined' || !poseController) return;
  const wb = getRoomWalkableBounds(state.envId);
  const snap = poseController.getManualPoseSnapshot();
  const setRange = (id, valId, minV, maxV, val, fmt) => {
    const el = document.getElementById(id);
    const vEl = document.getElementById(valId);
    if (el) {
      el.min = String(+minV.toFixed(2));
      el.max = String(+maxV.toFixed(2));
      if (id !== skipSliderId) {
        const clV = Math.max(minV, Math.min(maxV, Number(val) || 0));
        el.value = String(+clV.toFixed(2));
      }
    }
    if (vEl) vEl.textContent = fmt;
  };
  setRange('cam-x', 'cam-x-val', wb.minX, wb.maxX, snap.x, `${snap.x >= 0 ? '+' : ''}${snap.x.toFixed(2)} m`);
  setRange('cam-y', 'cam-y-val', wb.minY, wb.maxY, snap.y, `${snap.y >= 0 ? '+' : ''}${snap.y.toFixed(2)} m`);
  setRange('cam-z', 'cam-z-val', wb.minZ, wb.maxZ, snap.z, `${snap.z >= 0 ? '+' : ''}${snap.z.toFixed(2)} m`);
  setRange('cam-yaw', 'cam-yaw-val', -180, 180, snap.yawDeg, `${Math.round(snap.yawDeg)}°`);
  setRange('cam-pitch', 'cam-pitch-val', -75, 75, snap.pitchDeg, `${Math.round(snap.pitchDeg)}°`);

  const presetsRow = document.getElementById('vantage-presets-row');
  if (presetsRow && (forceRebuildPresets || state._lastRenderedVantageEnvId !== state.envId || presetsRow.childElementCount === 0)) {
    state._lastRenderedVantageEnvId = state.envId;
    const presets = getRoomVantagePresets(state.envId);
    presetsRow.innerHTML = '';
    for (const pr of presets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill-btn vantage-preset-btn';
      btn.dataset.vantageId = pr.id;
      btn.textContent = pr.label;
      btn.addEventListener('click', () => {
        applyCustomRoomVantage(pr);
      });
      presetsRow.appendChild(btn);
    }
  }
  const statusEl = document.getElementById('cam-pose-status');
  if (statusEl) {
    const spanW = (wb.maxX - wb.minX).toFixed(2);
    const spanD = (wb.maxZ - wb.minZ).toFixed(2);
    statusEl.textContent = `当前站位 (${snap.x >= 0 ? '+' : ''}${snap.x.toFixed(2)}, ${snap.y >= 0 ? '+' : ''}${snap.y.toFixed(2)}, ${snap.z >= 0 ? '+' : ''}${snap.z.toFixed(2)})m · 视角 ${Math.round(snap.yawDeg)}°/${Math.round(snap.pitchDeg)}° · 空间可漫游 ${spanW}×${spanD}m`;
  }
}

function applyCustomRoomVantage(vantage) {
  if (!vantage || typeof vantage !== 'object') return;
  const aw = clampHeadPosToRoomAirWall(
    [Number(vantage.x) || 0, Number(vantage.y) || 0, Number(vantage.z) || 0],
    state.envId
  );
  setHeadPose({
    x: aw.pos[0],
    y: aw.pos[1],
    z: aw.pos[2],
    yawDeg: Number(vantage.yawDeg) || 0,
    pitchDeg: Number(vantage.pitchDeg) || 0,
    rollDeg: Number(vantage.rollDeg) || 0,
  }, true);
  state.monoHomePose = sanitizeHomePose(poseController.getManualPoseSnapshot());
  saveCurrentClipSceneTuning({ immediate: true });
  syncRoom6DofUi(false);
}

function updateAngleGuideHud() {
  if (!angleGuidePill) return;
  // Pure Apple Vision spatial/optical feedback only — never float text reminder banners over the video!
  angleGuidePill.hidden = true;
  updateAirWallHud();
}

function getBulletMoments() {
  const m = state.meta?.bullet_time?.moments;
  return Array.isArray(m) ? m : [];
}

function pickNearestBulletMoment(timeSec) {
  const moments = getBulletMoments();
  if (moments.length === 0) return null;
  let best = moments[0];
  let bestDist = Infinity;
  for (const item of moments) {
    const d = Math.abs((Number(item.time_sec) || 0) - (Number(timeSec) || 0));
    if (d < bestDist) {
      bestDist = d;
      best = item;
    }
  }
  return best;
}

function updateAudioButtonHud() {
  if (!btnAudio) return;
  const hasAudio = Boolean(state.meta?.has_audio);
  btnAudio.hidden = !hasAudio;
  if (!hasAudio) return;
  const unmuted = !video.muted;
  btnAudio.textContent = unmuted ? '原声开' : '静音';
  btnAudio.classList.toggle('is-active', unmuted);
  btnAudio.setAttribute('aria-pressed', unmuted ? 'true' : 'false');
}

function toggleAudioMute() {
  if (!state.meta?.has_audio) return;
  video.muted = !video.muted;
  state.userAudioUnmuted = !video.muted;
  if (state.nativeHdrMetalActive) {
    pushNativeHdrPlaybackUpdate({ muted: video.muted, volume: Number.isFinite(video.volume) ? video.volume : 1.0 });
  } else if (!video.muted && video.paused && !state.bulletActive) {
    video.play().catch(() => {});
  }
  updateAudioButtonHud();
}

let _lastBulletMomentsSig = '';

function updateBulletUi() {
  const moments = getBulletMoments();
  const hasBullet = moments.length > 0;
  if (btnBulletTime) {
    btnBulletTime.hidden = !hasBullet;
    btnBulletTime.classList.toggle('is-active', state.bulletActive);
    btnBulletTime.setAttribute('aria-pressed', state.bulletActive ? 'true' : 'false');
    btnBulletTime.textContent = state.bulletActive ? '返视频' : '3DGS';
  }
  if (!state.bulletActive && state.bulletMoreOpen) {
    toggleBulletMoreMenu(false);
  }
  if (btnVrBullet) {
    btnVrBullet.hidden = !hasBullet;
    btnVrBullet.classList.toggle('is-active', state.bulletActive);
    btnVrBullet.setAttribute('aria-pressed', state.bulletActive ? 'true' : 'false');
    btnVrBullet.textContent = state.bulletActive ? '返视频' : '3DGS子弹';
  }
  if (bulletBar) {
    bulletBar.hidden = !state.bulletActive || captureMode;
  }
  document.body.classList.toggle('is-bullet-time', Boolean(state.bulletActive && !captureMode));
  const bState = renderer ? renderer.getBulletTimeState() : null;
  if (btnBulletModeScene) {
    const hasScene = moments.some((m) => Boolean(m.subject_url || m.subject_mobile_url));
    btnBulletModeScene.hidden = !hasScene;
    btnBulletModeScene.classList.toggle('is-active', state.bulletPlacementMode === 'scene');
  }
  if (btnBulletModeFull) {
    const hasFull = moments.some((m) => Boolean(m.native_hd_full_url || m.full_url || m.full_mobile_url));
    btnBulletModeFull.hidden = !hasFull;
    btnBulletModeFull.classList.toggle('is-active', state.bulletPlacementMode === 'full');
  }
  if (typeof updateVideoBgRemovedUi === 'function') {
    updateVideoBgRemovedUi();
  }
  if (btnBulletOrbit) {
    const orb = Boolean(bState?.orbitActive);
    btnBulletOrbit.classList.toggle('is-active', orb);
    btnBulletOrbit.setAttribute('aria-pressed', orb ? 'true' : 'false');
  }
  if (bulletMomentsEl) {
    const momentsSig = hasBullet ? moments.map((m) => `${m.id}:${m.label || ''}`).join('|') : '';
    if (momentsSig !== _lastBulletMomentsSig) {
      _lastBulletMomentsSig = momentsSig;
      bulletMomentsEl.innerHTML = '';
      if (hasBullet) {
        for (const item of moments) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.dataset.momentId = item.id;
          btn.className = `pill-btn${item.id === state.bulletMomentId ? ' is-active' : ''}`;
          btn.textContent = item.label || item.id;
          btn.addEventListener('click', () => {
            enterBulletTime({ momentId: item.id, placementMode: state.bulletPlacementMode }).catch((err) => {
              if (bulletStatusEl) bulletStatusEl.textContent = `加载失败: ${err?.message || err}`;
            });
          });
          bulletMomentsEl.appendChild(btn);
        }
      }
    } else if (hasBullet) {
      for (const btn of bulletMomentsEl.children) {
        btn.classList.toggle('is-active', btn.dataset.momentId === state.bulletMomentId);
      }
    }
  }
  if (bulletStatusEl && bState) {
    if (bState.loading) {
      bulletStatusEl.hidden = false;
      bulletStatusEl.textContent = '…';
    } else if (bState.error) {
      bulletStatusEl.hidden = false;
      bulletStatusEl.textContent = `${bState.error}`;
    } else {
      bulletStatusEl.hidden = true;
      bulletStatusEl.textContent = '';
    }
  }
  updateImmersiveButton();
}

function isNativeFlagship3dgsCapable() {
  const hasNative3dgs = (canUseNativePlayerV2() && state.nativeCapabilities?.supportsNative3dgs !== false)
    || canUseNativeMetal3dgs();
  if (!hasNative3dgs) return false;
  const nativeTier = String(state.nativeCapabilities?.deviceTier || '').trim().toLowerCase();
  if (nativeTier === 'ios_standard' || nativeTier === 'mobile_perf' || nativeTier === 'android_legacy' || nativeTier === 'qiyu_perf') {
    return false;
  }
  if (nativeTier === 'ios_flagship' || nativeTier === 'android_flagship' || nativeTier === 'desktop_hd') {
    return true;
  }
  return isFlagshipNative3dgsTier(renderer?.deviceTier);
}

// Warm the 3DGS path in idle time once a clip with bullet-time moments is ready AND continuously
// prewarm the nearest keyframe as playback progresses so tapping 3DGS transitions without any loading pause!
// `?bt_prewarm=0` disables it; capture mode never prewarms.
let _lastPrewarmedBulletKey = '';
let _lastPrewarmAttemptMs = 0;
let _bulletDeferredPauseTimer = 0;
let _bulletSlowLoadNoticeTimer = 0;
let _bulletTransitionSeq = 0;
const _nativePrewarmedSpzUrls = new Set();
const _nativeInflightPrewarmUrls = new Set();
const MAX_NATIVE_PREWARMED_SPZ_URLS = 16;

function markNativeSpzUrlPrewarmed(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return;
  if (_nativePrewarmedSpzUrls.has(url)) {
    _nativePrewarmedSpzUrls.delete(url);
  }
  _nativePrewarmedSpzUrls.add(url);
  while (_nativePrewarmedSpzUrls.size > MAX_NATIVE_PREWARMED_SPZ_URLS) {
    const oldest = _nativePrewarmedSpzUrls.values().next().value;
    if (!oldest) break;
    _nativePrewarmedSpzUrls.delete(oldest);
  }
}

function resolveNativeBulletSpzUrl(moment, mode = 'full') {
  if (!moment || !renderer?.bulletTime?.pickMomentAsset) return '';
  const picked = renderer.bulletTime.pickMomentAsset(moment, mode || state.bulletPlacementMode || 'full', {
    urlResolver: apiUrl,
    preferNativeHd: isNativeFlagship3dgsCapable(),
    nativeDeviceTier: state.nativeCapabilities?.deviceTier || null,
  });
  return picked?.resolvedUrl ? String(picked.resolvedUrl) : '';
}

function isNativeBulletMomentPrewarmed(moment, mode = 'full') {
  const url = resolveNativeBulletSpzUrl(moment, mode);
  return Boolean(url && _nativePrewarmedSpzUrls.has(url));
}

function clearBulletTransitionTimers() {
  if (_bulletDeferredPauseTimer) {
    clearTimeout(_bulletDeferredPauseTimer);
    _bulletDeferredPauseTimer = 0;
  }
  if (_bulletSlowLoadNoticeTimer) {
    clearTimeout(_bulletSlowLoadNoticeTimer);
    _bulletSlowLoadNoticeTimer = 0;
  }
}

async function drainPrewarmResponseStream(resp) {
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
      }
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    return;
  }
  await resp.arrayBuffer();
}

function prewarmNativeBulletMomentAsset(moment, mode) {
  const url = resolveNativeBulletSpzUrl(moment, mode);
  if (!url || _nativePrewarmedSpzUrls.has(url) || _nativeInflightPrewarmUrls.has(url)) return;
  if (state.usingNativeProxy || /^https?:\/\/127\.0\.0\.1(?::\d+)?\//i.test(url)) {
    _nativeInflightPrewarmUrls.add(url);
    fetch(url, { method: 'GET', cache: 'no-store' })
      .then((r) => drainPrewarmResponseStream(r))
      .then(() => { markNativeSpzUrlPrewarmed(url); })
      .catch(() => {})
      .finally(() => { _nativeInflightPrewarmUrls.delete(url); });
  }
}

function prewarmBulletMomentTarget(moment) {
  if (!renderer || !moment || captureMode || qs.get('bt_prewarm') === '0') return;
  const mode = state.bulletPlacementMode || 'full';
  const key = `${state.clipId}:${moment.id}:${mode}`;
  if (key === _lastPrewarmedBulletKey) return;
  _lastPrewarmedBulletKey = key;

  if (canUseNativeMetal3dgs()) {
    // Never load 250MB SparkJS WASM when Native Metal 3DGS EDR will handle Bullet Time!
    // Instead silently warm iOS ProxyMediaRamCache over 127.0.0.1 and mark SPZ warm for zero-popup entry.
    prewarmNativeBulletMomentAsset(moment, mode);
    return;
  }
  if (canUseNativePlayerV2() && state.nativeCapabilities?.supportsNative3dgs !== false) {
    prewarmNativeBulletMomentAsset(moment, mode);
    return;
  }
  renderer.prewarmBulletTime(moment, { placementMode: mode, urlResolver: apiUrl }).catch(() => {});
}

function maybePrewarmNearestBulletMoment(force = false) {
  if (!renderer || captureMode || state.bulletActive || qs.get('bt_prewarm') === '0') return;
  if (getBulletMoments().length === 0) return;
  const now = performance.now();
  if (!force && now - _lastPrewarmAttemptMs < 1100) return;
  _lastPrewarmAttemptMs = now;
  const curSec = (state.nativePlayerV2Active || state.nativeHdrMetalActive)
    ? (state.nativeHdrTimeSec || 0)
    : (video.currentTime || 0);
  const nearest = pickNearestBulletMoment(curSec);
  if (nearest) prewarmBulletMomentTarget(nearest);
}

function scheduleBulletPrewarm() {
  if (!renderer || captureMode || qs.get('bt_prewarm') === '0' || getBulletMoments().length === 0) return;
  _lastPrewarmedBulletKey = '';
  const clipId = state.clipId;
  const run = () => {
    if (!renderer || state.clipId !== clipId || state.bulletActive) return;
    maybePrewarmNearestBulletMoment(true);
  };
  setTimeout(() => {
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 2200 });
    else run();
  }, 900);
}

async function enterBulletTime(opts = {}) {
  const moments = getBulletMoments();
  if (!renderer || moments.length === 0) {
    throw new Error('当前视频片段暂无 3DGS 子弹时间资产');
  }
  let targetMode = opts.placementMode || state.bulletPlacementMode || 'full';
  let moment = null;
  if (opts.momentId) {
    moment = moments.find((m) => m.id === opts.momentId) || null;
  }
  if (!moment) {
    const curSec = (state.nativePlayerV2Active || state.nativeHdrMetalActive)
      ? (state.nativeHdrTimeSec || 0)
      : (video.currentTime || 0);
    moment = pickNearestBulletMoment(curSec);
  }
  const hasFullOf = (m) => Boolean(m && (m.native_hd_full_url || m.full_url || m.full_mobile_url));
  const hasSubOf = (m) => Boolean(m && (m.subject_url || m.subject_mobile_url));
  const explicitMomentRequested = Boolean(opts.momentId) && !opts.preferMode;
  if (targetMode === 'full' && !hasFullOf(moment)) {
    if (explicitMomentRequested) {
      targetMode = 'scene';
    } else {
      const withFull = moments.find((m) => hasFullOf(m));
      if (withFull) moment = withFull;
      else targetMode = 'scene';
    }
  } else if (targetMode === 'scene' && !hasSubOf(moment)) {
    if (explicitMomentRequested) {
      targetMode = 'full';
    } else {
      const withSub = moments.find((m) => hasSubOf(m));
      if (withSub) moment = withSub;
      else targetMode = 'full';
    }
  }
  const prevActive = state.bulletActive;
  const prevMomentId = state.bulletMomentId;
  const prevMode = state.bulletPlacementMode;
  const hadReadyModel = Boolean(renderer.getBulletTimeState()?.ready);
  const useNativeV2 = canUseNativePlayerV2() && state.nativeCapabilities?.supportsNative3dgs !== false;
  const useNative3dgs = !useNativeV2 && canUseNativeMetal3dgs();
  const isImmediate = Boolean(opts.immediate);
  const isPrewarmed = (useNativeV2 || useNative3dgs)
    ? isNativeBulletMomentPrewarmed(moment, targetMode)
    : Boolean(renderer.isBulletMomentPrewarmed?.(moment, { placementMode: targetMode, urlResolver: apiUrl }));
  clearBulletTransitionTimers();
  const transitionToken = ++_bulletTransitionSeq;

  if (!prevActive) {
    state._wasPlayingBeforeBullet = (state.nativePlayerV2Active || state.nativeHdrMetalActive)
      ? Boolean(state.nativeHdrPlaying)
      : !video.paused;
    if (state.nativePlayerV2Active) {
      if (useNativeV2) {
        state.nativeHdrPlaying = false;
        syncNativePlayerV2PlaybackState({ playing: false });
      } else {
        await disableNativePlayerV2({ resumeWebgl: false });
      }
    } else if (state.nativeHdrMetalActive) {
      if (useNative3dgs) {
        // Pause native Metal AVPlayer in-place while .spz loads so Metal layer stays live with zero black flash!
        state.nativeHdrPlaying = false;
        pushNativeHdrPlaybackUpdate({ playing: false });
      } else {
        await disableNativeHdrMetal({ resumeHtmlVideo: false });
      }
    }
    if (isImmediate || useNativeV2 || useNative3dgs) {
      if (!video.paused) video.pause();
    } else if (!video.paused && !isPrewarmed) {
      // Smooth cinematic bullet-time deceleration instead of an abrupt freeze-frame while .spz decodes
      try { video.playbackRate = Math.max(0.35, (Number(state.playbackRate) || 1.0) * 0.48); } catch (_) {}
    }
  }
  state.bulletActive = true;
  state.bulletPlacementMode = targetMode;
  state.bulletMomentId = moment.id;
  setHudHidden(false);
  updateBulletUi();
  if (bulletStatusEl) {
    bulletStatusEl.hidden = true;
    bulletStatusEl.textContent = '';
  }
  if (!isPrewarmed && !isImmediate && !captureMode) {
    // Suppress loading text/toast completely on prewarmed & fast transitions so entry feels effortless!
    // On Native Metal/GLES, live 60fps 6DoF video stays rendered in-place during ~1s local CPU unpack, so only
    // show subtle slow-load notice if an un-prewarmed remote download takes > 1800ms (340ms on WebGL).
    const slowLoadDelayMs = (useNativeV2 || useNative3dgs) ? 1800 : 340;
    _bulletSlowLoadNoticeTimer = setTimeout(() => {
      _bulletSlowLoadNoticeTimer = 0;
      if (transitionToken !== _bulletTransitionSeq || !state.bulletActive) return;
      if (bulletStatusEl) {
        bulletStatusEl.hidden = false;
        bulletStatusEl.textContent = '…';
      }
      if (state.viewMode === 'sbs') {
        vrBoxUi.showToast(`3DGS ${moment.label || moment.id}…`, 1800);
      }
    }, slowLoadDelayMs);
  }

  try {
    let res = null;
    if (useNativeV2) {
      try {
        const v2Res = await configureNativePlayerV2({
          mode: 'splat3dgs',
          moment,
          placementMode: targetMode,
        });
        if (v2Res && v2Res.active !== false) {
          const effMode = v2Res.bulletMode || targetMode;
          if (typeof renderer.enterBulletTimeNativeMetal === 'function') {
            renderer.enterBulletTimeNativeMetal(moment, {
              placementMode: effMode,
              usingNativeHd: Boolean(state.usingNativeHdSpz),
            });
          }
          syncNativePlayerV2ViewConfig();
          res = { placementMode: effMode, ready: true, nativePlayerV2: true };
        }
      } catch (err) {
        console.warn('[micro6dof] Native v2 3DGS failed, falling back to WebGL2:', err);
      }
    }
    if (!res && useNative3dgs) {
      res = await activateNativeHdr3dgsForMoment(moment, targetMode);
    }
    if (!res) {
      if (state.nativePlayerV2Active) {
        await disableNativePlayerV2({ resumeWebgl: false });
      }
      if (state.nativeHdr3dgsActive) {
        await disableNativeHdr3dgs();
      }
      if (state.nativeHdrMetalActive) {
        await disableNativeHdrMetal({ resumeHtmlVideo: false });
      }
      state.usingNativeHdSpz = false;
      res = await renderer.enterBulletTime(moment, {
        placementMode: targetMode,
        urlResolver: apiUrl,
        immediate: isImmediate,
      });
    }
    if (_bulletSlowLoadNoticeTimer) {
      clearTimeout(_bulletSlowLoadNoticeTimer);
      _bulletSlowLoadNoticeTimer = 0;
    }
    if (!isImmediate && !useNativeV2 && !useNative3dgs && !video.paused) {
      // Let live video finish overlapping C2 crossfade (~320ms), then pause cleanly and restore user playbackRate
      _bulletDeferredPauseTimer = setTimeout(() => {
        _bulletDeferredPauseTimer = 0;
        if (transitionToken !== _bulletTransitionSeq || !state.bulletActive) return;
        if (!video.paused) video.pause();
        applyVideoPlaybackRateToEl();
      }, 320);
    } else {
      applyVideoPlaybackRateToEl();
    }
    state.bulletPlacementMode = res.placementMode || targetMode;
    syncSubjectCloseUpLimit();
    updateBulletUi();
    updateAngleGuideHud();
    if (state.viewMode === 'sbs' && !captureMode) {
      const hdrTag = (state.nativeHdr3dgsActive || state.hdrEngineKind === 'webgpu_edr') ? ' · HDR' : '';
      vrBoxUi.showToast(`3DGS${hdrTag} · ${state.bulletPlacementMode === 'scene' ? '主体置入' : '背景融入'}`, 1600);
    }
    renderCurrentFrame(false);
    return res;
  } catch (err) {
    clearBulletTransitionTimers();
    applyVideoPlaybackRateToEl();
    if (!prevActive || !hadReadyModel) {
      if (state.nativeHdr3dgsActive) {
        await disableNativeHdr3dgs();
      }
      renderer.exitBulletTime(true);
      state.bulletActive = false;
      state.usingNativeHdSpz = false;
      state.bulletMomentId = prevMomentId;
      state.bulletPlacementMode = prevMode;
      const shouldResume = Boolean(state._wasPlayingBeforeBullet);
      state._wasPlayingBeforeBullet = false;
      let restoredByV2OrLoad = false;
      if (!state.bulletActive && !video.getAttribute('src') && state.clipId) {
        if (canUseNativePlayerV2()) {
          try {
            const v2Res = await configureNativePlayerV2({
              mode: 'ldi3',
              preserveTimeSec: state.nativeHdrTimeSec || 0,
              preservePlaying: shouldResume,
            });
            if (v2Res) {
              restoredByV2OrLoad = true;
            }
          } catch (_) {}
        }
        if (!restoredByV2OrLoad) {
          if (state.nativePlayerV2Active) {
            await disableNativePlayerV2({ resumeWebgl: false }).catch(() => {});
          }
          try {
            await loadClip(state.clipId, {
              preserveTimeSec: state.nativeHdrTimeSec || 0,
              preservePlaying: false,
              skipNativeV2: true,
            });
            restoredByV2OrLoad = true;
          } catch (_) {}
        }
      }
      if (!restoredByV2OrLoad) {
        if (state.hdrCapable && state.hdrEnabled) {
          if (shouldResume) state.nativeHdrPlaying = true;
          syncActiveHdrEngine().catch(() => {});
        } else if (shouldResume && video.paused) {
          video.play().catch(() => {});
        }
      }
    } else {
      state.bulletMomentId = prevMomentId;
      state.bulletPlacementMode = prevMode;
    }
    updateBulletUi();
    updateAngleGuideHud();
    renderCurrentFrame(false);
    throw err;
  }
}

function exitBulletTime(immediate = false) {
  if (!renderer) return null;
  clearBulletTransitionTimers();
  _bulletTransitionSeq++;
  applyVideoPlaybackRateToEl();
  const wasActive = state.bulletActive;
  const wasNativeV2 = Boolean(state.nativePlayerV2Active);
  const wasNative3dgs = Boolean(state.nativeHdr3dgsActive);
  const shouldResumeVideo = Boolean(wasActive && state._wasPlayingBeforeBullet);
  const res = renderer.exitBulletTime(immediate);
  state.bulletActive = false;
  state.usingNativeHdSpz = false;
  state._wasPlayingBeforeBullet = false;
  syncSubjectCloseUpLimit();
  updateBulletUi();

  if ((wasNativeV2 || (!video.getAttribute('src') && state.clipId && canUseNativePlayerV2())) && wasActive) {
    state.nativeHdr3dgsActive = false;
    state.nativeHdrPlaying = shouldResumeVideo;
    if (renderer && typeof renderer.setNativeHdr3dgsActive === 'function') {
      renderer.setNativeHdr3dgsActive(false);
    }
    configureNativePlayerV2({
      mode: 'ldi3',
      preserveTimeSec: state.nativeHdrTimeSec || 0,
      preservePlaying: shouldResumeVideo,
    })
      .then((v2Res) => {
        if (!v2Res) {
          return disableNativePlayerV2({ resumeWebgl: true });
        }
        return v2Res;
      })
      .catch(() => disableNativePlayerV2({ resumeWebgl: true }).catch(() => {}));
    renderCurrentFrame(false);
    return res;
  }

  const wantsHdrResume = Boolean(wasActive && state.hdrCapable && state.hdrEnabled);
  if (wasNative3dgs) {
    state.nativeHdr3dgsActive = false;
    if (renderer && typeof renderer.setNativeHdr3dgsActive === 'function') {
      renderer.setNativeHdr3dgsActive(false);
    }
    if (wantsHdrResume) {
      // Hand off directly back to Native Metal HDR Video (Metal frees splats atomically with zero black flash!)
      state.nativeHdrPlaying = shouldResumeVideo;
      renderCurrentFrame(false);
      syncActiveHdrEngine({ forcePlaying: shouldResumeVideo }).catch(() => {});
      return res;
    }
    disableNativeHdr3dgs().catch(() => {});
  }
  if (shouldResumeVideo && video.paused && !wantsHdrResume) {
    video.play().catch(() => {});
  }
  renderCurrentFrame(false);
  if (wantsHdrResume) {
    syncActiveHdrEngine({ forcePlaying: shouldResumeVideo }).catch(() => {});
  }
  return res;
}

async function toggleBulletTime() {
  if (state.bulletActive) {
    return exitBulletTime(false);
  }
  return enterBulletTime({ placementMode: state.bulletPlacementMode });
}

function updatePlayButtonHud() {
  if (!btnPlayPause) return;
  const paused = state.nativeHdrMetalActive ? !state.nativeHdrPlaying : video.paused;
  btnPlayPause.textContent = paused ? 'Play' : 'Pause';
  btnPlayPause.setAttribute('aria-pressed', paused ? 'false' : 'true');
}

function updateBoxFrameButton() {
  if (!btnBoxFrame) return;
  const on = Boolean(vrBoxUi.calib.boxFrame) && !state.immersiveTheater;
  btnBoxFrame.classList.toggle('is-active', on);
  btnBoxFrame.setAttribute('aria-pressed', on ? 'true' : 'false');
}

function setHudHidden(hidden) {
  // Mono only (floating window or frameless theater); bullet time, view-mode changes and recenter bring the HUD back.
  const next = Boolean(hidden) && state.viewMode === 'mono' && !state.bulletActive && !captureMode;
  state.hudHidden = next;
  document.body.classList.toggle('is-hud-hidden', next);
  if (!next) wakeWebviewLoop();
  return next;
}

function updateImmersiveButton() {
  const on = Boolean(state.immersiveTheater);
  document.body.classList.toggle('is-immersive-theater', on && !captureMode);
  if (btnImmersive) {
    btnImmersive.classList.toggle('is-active', on);
    btnImmersive.setAttribute('aria-pressed', on ? 'true' : 'false');
    btnImmersive.textContent = on ? '无框空间' : '悬浮窗';
  }
  if (btnVrImmersive) {
    if (state.bulletActive) {
      btnVrImmersive.classList.remove('is-active');
      btnVrImmersive.setAttribute('aria-pressed', 'false');
      btnVrImmersive.textContent = '下个瞬间';
    } else {
      btnVrImmersive.classList.toggle('is-active', on);
      btnVrImmersive.setAttribute('aria-pressed', on ? 'true' : 'false');
      btnVrImmersive.textContent = on ? '无框空间' : '悬浮窗';
    }
  }
  updateBoxFrameButton();
}

function setImmersiveTheater(enabled, { immediate = false, user = false } = {}) {
  const next = Boolean(enabled);
  state.immersiveTheater = next;
  if (user) {
    const orientKey = (state.meta && ((state.meta.src_width || 1) / Math.max(1, state.meta.src_height || 1)) >= 1.25)
      ? 'landscape'
      : 'portrait';
    state.immersiveUserOverrideByOrient[orientKey] = next;
  }
  if (!next) {
    setHudHidden(false);
  }
  if (renderer) {
    renderer.setImmersiveTheater(next, immediate);
  }
  syncNativePlayerV2ViewConfig();
  syncSubjectCloseUpLimit();
  updateImmersiveButton();
  wakeWebviewLoop();
  if (state.ready) {
    renderCurrentFrame(false);
  }
  return next;
}

function toggleImmersiveTheater() {
  return setImmersiveTheater(!state.immersiveTheater, { immediate: false, user: true });
}

function updateHdrUi() {
  const effectiveHdr = Boolean(state.hdrCapable && state.hdrEnabled);
  const preset = state.hdrTuning?.preset || 'balanced';
  const activeSimple = !effectiveHdr ? 'off' : (preset === 'bright' ? 'bright' : 'balanced');
  if (btnHdr) {
    btnHdr.hidden = !state.hdrCapable;
    btnHdr.disabled = !state.hdrCapable;
    btnHdr.classList.toggle('is-active', effectiveHdr);
    btnHdr.setAttribute('aria-pressed', effectiveHdr ? 'true' : 'false');
    btnHdr.textContent = effectiveHdr ? '✨ HDR 开' : '✨ HDR';
  }
  if (btnHdrTune) {
    btnHdrTune.hidden = !state.hdrCapable;
    btnHdrTune.disabled = !state.hdrCapable;
    btnHdrTune.classList.toggle('is-active', Boolean(state.hdrTuneOpen));
    btnHdrTune.setAttribute('aria-pressed', state.hdrTuneOpen ? 'true' : 'false');
  }
  const hdrSection = document.getElementById('view-exp-hdr-section');
  if (hdrSection) {
    hdrSection.hidden = !state.hdrCapable;
  }
  for (const btn of Array.from(document.querySelectorAll('.hdr-simple-btn'))) {
    const m = btn.dataset.hdrSimple || 'off';
    const on = m === activeSimple;
    btn.disabled = m !== 'off' && !state.hdrCapable;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  const vtsHdrBtn = document.getElementById('btn-vts-hdr');
  if (vtsHdrBtn) {
    vtsHdrBtn.hidden = !state.hdrCapable;
    vtsHdrBtn.disabled = !state.hdrCapable;
    vtsHdrBtn.classList.toggle('is-active', effectiveHdr);
    vtsHdrBtn.textContent = effectiveHdr ? '✨ HDR 开' : '✨ HDR';
  }
  const vtsHdrTuneBtn = document.getElementById('btn-vts-hdr-tune');
  if (vtsHdrTuneBtn) {
    vtsHdrTuneBtn.hidden = !state.hdrCapable;
    vtsHdrTuneBtn.disabled = !state.hdrCapable;
    vtsHdrTuneBtn.classList.toggle('is-active', Boolean(state.hdrTuneOpen));
  }
}

async function applyHdrSimpleMode(mode, { persist = true, toast = false } = {}) {
  const m = String(mode || 'off').trim().toLowerCase();
  if (m === 'off') {
    const res = await setHdrEnabled(false, { persist });
    updateHdrUi();
    return res;
  }
  const targetPreset = m === 'bright' ? 'bright' : 'balanced';
  applyHdrTuningPreset(targetPreset, { persist, toast: false });
  const res = await setHdrEnabled(true, { persist });
  updateHdrUi();
  if (toast && state.viewMode === 'sbs' && typeof vrBoxUi !== 'undefined' && vrBoxUi) {
    vrBoxUi.showToast(targetPreset === 'bright' ? '☀ 明亮 HDR' : '✨ 自然 HDR', 1500);
  }
  return res;
}

function syncNativeScreenBrightness() {
  const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  if (!dispPlugin || typeof dispPlugin.setScreenBrightness !== 'function') return;
  const t = state.hdrTuning || DEFAULT_HDR_TUNING;
  const mode = t.brightnessLockMode || 'vr_only';
  const shouldLock = !captureMode && (
    mode === 'always' ||
    (mode === 'vr_only' && (state.viewMode === 'sbs' || state.hdrTuneOpen))
  );
  dispPlugin.setScreenBrightness({
    locked: shouldLock,
    brightness: Number(t.screenBrightness ?? 0.62),
    restore: true,
  }).then((res) => {
    if (res && Number.isFinite(res.screenBrightness)) {
      state.liveScreenBrightness = res.screenBrightness;
      if (state.hdrTuneOpen) updateHdrAmbientStatus();
    }
  }).catch(() => {});
}

function updateHdrAmbientStatus() {
  const statusEl = document.getElementById('hdr-ambient-status');
  if (!statusEl) return;
  const t = state.hdrTuning || DEFAULT_HDR_TUNING;
  const presetObj = HDR_TUNING_PRESETS[t.preset];
  const presetLabel = presetObj ? `${presetObj.label}模式` : '自定义调校';
  const dm = typeof poseController !== 'undefined' && poseController ? poseController.displayMetrics : null;
  const rawSb = Number.isFinite(state.liveScreenBrightness)
    ? state.liveScreenBrightness
    : Number(dm?.screenBrightness);
  const rawCap = Number.isFinite(state.liveEffectiveEdrCap)
    ? state.liveEffectiveEdrCap
    : Number(dm?.effectiveEdrCap);
  const targetPct = Math.round((t.screenBrightness ?? 0.62) * 100);
  const capText = Number.isFinite(rawCap) && rawCap > 1.0 ? `${rawCap.toFixed(2)}×` : `${(1.95 * (t.peakStrength ?? 1.0)).toFixed(2)}×`;
  if (t.brightnessLockMode === 'system') {
    const sbPct = Number.isFinite(rawSb) && rawSb >= 0 ? `${Math.round(rawSb * 100)}%` : '跟随系统';
    statusEl.textContent = `${presetLabel} · 系统亮度 ${sbPct} · HDR 高光上限 ${capText}`;
  } else if (t.brightnessLockMode === 'always') {
    statusEl.textContent = `${presetLabel} · 全程固定屏幕 ${targetPct}% · 高光上限 ${capText}（切出自动恢复）`;
  } else {
    const activeNote = state.viewMode === 'sbs' ? '盒内已锁定' : (state.hdrTuneOpen ? '实时预览中，进盒自动锁定' : '进盒自动锁定');
    statusEl.textContent = `${presetLabel} · ${activeNote} ${targetPct}% 屏亮 · 高光上限 ${capText}`;
  }
}

function syncHdrTuningUi() {
  const t = state.hdrTuning || DEFAULT_HDR_TUNING;
  const setSlider = (id, valId, val, fmt) => {
    const inp = document.getElementById(id);
    const em = document.getElementById(valId);
    if (inp && Number(inp.value) !== val) inp.value = String(val);
    if (em) em.textContent = fmt(val);
  };
  const fmtSignedPct = (v) => {
    const pct = Math.round(v * 100);
    return pct > 0 ? `+${pct}%` : `${pct}%`;
  };
  setSlider('hdr-screen-brightness', 'hdr-screen-brightness-val', t.screenBrightness, (v) => `${Math.round(v * 100)}%`);
  setSlider('hdr-brightness', 'hdr-brightness-val', t.brightness, fmtSignedPct);
  setSlider('hdr-contrast', 'hdr-contrast-val', t.contrast, fmtSignedPct);
  setSlider('hdr-shadow-lift', 'hdr-shadow-lift-val', t.shadowLift, fmtSignedPct);
  setSlider('hdr-peak-strength', 'hdr-peak-strength-val', t.peakStrength, (v) => `${v.toFixed(2)}×`);

  const sbInput = document.getElementById('hdr-screen-brightness');
  if (sbInput) {
    sbInput.disabled = t.brightnessLockMode === 'system';
  }
  for (const btn of Array.from(document.querySelectorAll('.hdr-preset-btn'))) {
    btn.classList.toggle('is-active', (btn.dataset.hdrPreset || '') === t.preset);
  }
  for (const btn of Array.from(document.querySelectorAll('.hdr-lock-btn'))) {
    const active = (btn.dataset.hdrLock || '') === t.brightnessLockMode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  updateHdrUi();
  updateHdrAmbientStatus();
}

function toggleHdrTuneModal(open) {
  const next = Boolean(open);
  if (next && state.hdrCapable && !state.hdrEnabled) {
    setHdrEnabled(true).catch(() => {});
  }
  state.hdrTuneOpen = next;
  const isDetails = Boolean(hdrTuneModalEl && hdrTuneModalEl.tagName === 'DETAILS');
  if (isDetails) {
    if (next) {
      if (!state.placementOpen) togglePlacementModal(true);
      hdrTuneModalEl.open = true;
      syncHdrTuningUi();
    } else {
      hdrTuneModalEl.open = false;
    }
  } else {
    if (hdrTuneModalEl) hdrTuneModalEl.hidden = !state.hdrTuneOpen;
    if (state.hdrTuneOpen) {
      if (vrBoxUi.calibOpen) vrBoxUi.toggleCalibModal(false);
      if (vrBoxUi.serverOpen) vrBoxUi.toggleServerModal(false);
      if (state.placementOpen) togglePlacementModal(false);
      syncHdrTuningUi();
    }
  }
  updateHdrUi();
  syncNativeScreenBrightness();
}

function applyHdrTuning(partial = {}, { persist = true, toast = false } = {}) {
  const merged = { ...state.hdrTuning, ...(partial || {}) };
  if (partial && partial.brightnessLockMode !== undefined && partial.autoAmbient === undefined) {
    merged.autoAmbient = partial.brightnessLockMode === 'system';
  }
  const clean = sanitizeHdrTuning(merged, state.hdrTuning);
  state.hdrTuning = clean;
  if (renderer && typeof renderer.setHdrTuning === 'function') {
    renderer.setHdrTuning(clean);
  }
  syncNativePlayerV2ViewConfig();
  if (persist && !captureMode) {
    persistDualPref(HDR_TUNING_STORAGE_KEY, JSON.stringify(clean));
  }
  syncHdrTuningUi();
  syncNativeScreenBrightness();
  if (state.ready) {
    renderCurrentFrame(false);
  }
  if (toast && typeof vrBoxUi !== 'undefined' && vrBoxUi) {
    const presetObj = HDR_TUNING_PRESETS[clean.preset];
    if (presetObj) {
      vrBoxUi.showToast(`已切换：${presetObj.label}（固定屏亮 ${Math.round(clean.screenBrightness * 100)}%）`);
    } else if (clean.brightnessLockMode === 'system') {
      vrBoxUi.showToast('已切换为跟随系统/环境光亮度');
    } else if (clean.brightnessLockMode === 'always') {
      vrBoxUi.showToast(`已开启全程固定屏幕亮度（${Math.round(clean.screenBrightness * 100)}%）`);
    } else {
      vrBoxUi.showToast(`已设为 VR 盒内固定亮度（${Math.round(clean.screenBrightness * 100)}%）`);
    }
  }
  return { ...state.hdrTuning };
}

function applyHdrTuningPreset(presetId, { persist = true, toast = true } = {}) {
  const found = HDR_TUNING_PRESETS[presetId];
  if (!found) return null;
  return applyHdrTuning({
    preset: found.id,
    brightnessLockMode: found.brightnessLockMode,
    screenBrightness: found.screenBrightness,
    autoAmbient: found.autoAmbient,
    brightness: found.brightness,
    contrast: found.contrast,
    shadowLift: found.shadowLift,
    peakStrength: found.peakStrength,
  }, { persist, toast });
}

function resetHdrTuning({ persist = true, toast = true } = {}) {
  return applyHdrTuning({ ...DEFAULT_HDR_TUNING }, { persist, toast });
}

function canUseNativePlayerV2() {
  if (captureMode || qs.get('nativePlayer') === '0') return false;
  const caps = state.nativeCapabilities || {};
  const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  return Boolean(
    Number(caps.kernelApiVersion || 1) >= 2 &&
    caps.rendererBackend &&
    caps.rendererBackend !== 'webgl_fallback' &&
    dispPlugin &&
    typeof dispPlugin.configureNativePlayer === 'function'
  );
}

function ingestNativePoseTelemetryEvent(ev) {
  if (!ev || typeof ev !== 'object') return false;
  const rawPos = ev.headPos;
  const rawQuat = ev.headQuat;
  const hasPos = (Array.isArray(rawPos) || ArrayBuffer.isView(rawPos))
    && rawPos.length >= 3
    && Number.isFinite(rawPos[0])
    && Number.isFinite(rawPos[1])
    && Number.isFinite(rawPos[2]);
  let hasQuat = false;
  let qx = 0;
  let qy = 0;
  let qz = 0;
  let qw = 1;
  if (
    (Array.isArray(rawQuat) || ArrayBuffer.isView(rawQuat))
    && rawQuat.length >= 4
    && Number.isFinite(rawQuat[0])
    && Number.isFinite(rawQuat[1])
    && Number.isFinite(rawQuat[2])
    && Number.isFinite(rawQuat[3])
  ) {
    qx = rawQuat[0];
    qy = rawQuat[1];
    qz = rawQuat[2];
    qw = rawQuat[3];
    const lenSq = qx * qx + qy * qy + qz * qz + qw * qw;
    if (Number.isFinite(lenSq) && lenSq > 1e-6) {
      const invLen = 1 / Math.sqrt(lenSq);
      qx *= invLen;
      qy *= invLen;
      qz *= invLen;
      qw *= invLen;
      hasQuat = true;
    }
  }
  if (!hasPos || !hasQuat) return false;
  const prevResetSeq = state.nativePoseTelemetry?.resetSeq ?? null;
  const hasResetSeq = Number.isFinite(ev.resetSeq);
  const nextResetSeq = hasResetSeq ? ev.resetSeq : prevResetSeq;
  const rawAw = ev.airWall && typeof ev.airWall === 'object' ? ev.airWall : null;
  const parsedAw = rawAw ? {
    clamped: Boolean(rawAw.clamped),
    intensity: Number.isFinite(Number(rawAw.intensity)) ? Number(rawAw.intensity) : 0,
    wall: typeof rawAw.wall === 'string' ? rawAw.wall : null,
    distToWallM: Number.isFinite(Number(rawAw.distToWallM)) ? Number(rawAw.distToWallM) : Infinity,
    pos: Array.isArray(rawAw.pos) && rawAw.pos.length >= 3 ? [Number(rawAw.pos[0]) || 0, Number(rawAw.pos[1]) || 0, Number(rawAw.pos[2]) || 0] : [rawPos[0], rawPos[1], rawPos[2]],
    wallPoint: Array.isArray(rawAw.wallPoint) && rawAw.wallPoint.length >= 3 ? [Number(rawAw.wallPoint[0]) || 0, Number(rawAw.wallPoint[1]) || 0, Number(rawAw.wallPoint[2]) || 0] : [rawPos[0], rawPos[1], rawPos[2]],
  } : (state.nativePoseTelemetry?.airWall || null);
  state.nativePoseTelemetry = {
    headPos: [rawPos[0], rawPos[1], rawPos[2]],
    headQuat: [qx, qy, qz, qw],
    dof: Number.isFinite(ev.dof) ? ev.dof : (state.nativePoseTelemetry?.dof ?? 0),
    trackingState: typeof ev.trackingState === 'string'
      ? ev.trackingState
      : (state.nativePoseTelemetry?.trackingState || 'unknown'),
    resetSeq: nextResetSeq,
    airWall: parsedAw,
    ts: performance.now(),
  };
  // Track world-forward Y component of head gaze (`q * (0,0,-1)` -> y = 2*(qw*qx - qy*qz))
  _lastNativeVrFwdY = 2 * (qw * qx - qy * qz);
  if (state.nativePlayerV2Active) {
    state.headPos[0] = rawPos[0];
    state.headPos[1] = rawPos[1];
    state.headPos[2] = rawPos[2];
    state.headQuat[0] = qx;
    state.headQuat[1] = qy;
    state.headQuat[2] = qz;
    state.headQuat[3] = qw;
    if (state.meta) {
      const clampedTel = clampPhysPose(rawPos[0], rawPos[1], -rawPos[2], state.meta.pose_limits);
      state.physPose.dxM = clampedTel.dxM;
      state.physPose.dyM = clampedTel.dyM;
      state.physPose.dzM = clampedTel.dzM;
    }
    if (state.viewMode !== 'sbs') {
      const hudHiddenNow = Boolean(
        state.hudHidden
        || document.body.classList.contains('is-hud-hidden')
        || document.body.classList.contains('hud-hidden')
      );
      if (!hudHiddenNow || devTelemetryVisible) {
        updatePoseHud(false);
      }
    }
  }
  if (rawAw && state.viewMode !== 'sbs') {
    updateAirWallHud();
  }
  if (hasResetSeq && prevResetSeq !== null && ev.resetSeq !== prevResetSeq) {
    vrBoxUi.onRecenter();
  }
  return true;
}

function resolveActiveVrGazePose(sampled, nowMs = performance.now()) {
  const tel = state.nativePoseTelemetry;
  if (isNativeVrOverlayActive() && !state.replayActive && tel) {
    const telTs = tel.ts || 0;
    if (Number.isFinite(telTs) && telTs > 0 && (nowMs - telTs) < 450) {
      const hp = tel.headPos;
      const hq = tel.headQuat;
      if (
        (Array.isArray(hp) || ArrayBuffer.isView(hp)) && hp.length >= 3 &&
        Number.isFinite(hp[0]) && Number.isFinite(hp[1]) && Number.isFinite(hp[2]) &&
        (Array.isArray(hq) || ArrayBuffer.isView(hq)) && hq.length >= 4 &&
        Number.isFinite(hq[0]) && Number.isFinite(hq[1]) && Number.isFinite(hq[2]) && Number.isFinite(hq[3])
      ) {
        const lenSq = hq[0] * hq[0] + hq[1] * hq[1] + hq[2] * hq[2] + hq[3] * hq[3];
        if (Number.isFinite(lenSq) && lenSq > 1e-6) {
          const invLen = 1 / Math.sqrt(lenSq);
          _nativeVrGazePosScratch[0] = hp[0];
          _nativeVrGazePosScratch[1] = hp[1];
          _nativeVrGazePosScratch[2] = hp[2];
          _nativeVrGazeQuatScratch[0] = hq[0] * invLen;
          _nativeVrGazeQuatScratch[1] = hq[1] * invLen;
          _nativeVrGazeQuatScratch[2] = hq[2] * invLen;
          _nativeVrGazeQuatScratch[3] = hq[3] * invLen;
          return _nativeVrGazePoseOut;
        }
      }
    }
  }
  _jsVrGazePoseOut.pos = sampled.pos;
  _jsVrGazePoseOut.quat = sampled.quat;
  return _jsVrGazePoseOut;
}

function formatBytesMb(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0.0 MB';
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeCacheStats(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const pickNum = (...vals) => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
    }
    return 0;
  };
  const mediaBytes = pickNum(r.mediaBytes, r.videoBytes, r.media?.bytes, r.buckets?.media?.bytes);
  const spzBytes = pickNum(r.spzBytes, r.splatBytes, r.spz?.bytes, r.buckets?.spz?.bytes);
  const roomsBytes = pickNum(r.roomsBytes, r.roomBytes, r.rooms?.bytes, r.buckets?.rooms?.bytes);
  const summedBytes = mediaBytes + spzBytes + roomsBytes;
  const totalBytes = pickNum(r.totalBytes, r.bytes, r.totalDiskBytes) || summedBytes;
  const mediaCount = pickNum(r.mediaCount, r.mediaFiles, r.videoCount, r.media?.count, r.media?.files, r.buckets?.media?.count);
  const spzCount = pickNum(r.spzCount, r.spzFiles, r.splatCount, r.spz?.count, r.spz?.files, r.buckets?.spz?.count);
  const roomsCount = pickNum(r.roomsCount, r.roomsFiles, r.roomCount, r.rooms?.count, r.rooms?.files, r.buckets?.rooms?.count);
  const summedCount = mediaCount + spzCount + roomsCount;
  const itemCount = pickNum(r.totalCount, r.totalFiles, r.itemCount, r.fileCount, r.entryCount, r.count) || summedCount;
  return { totalBytes, mediaBytes, spzBytes, roomsBytes, itemCount };
}

async function refreshLocalCacheStatus() {
  const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  if (!dispPlugin || typeof dispPlugin.getCacheStats !== 'function') {
    if (localCacheStatusEl) localCacheStatusEl.textContent = '本地缓存：浏览器自动管理';
    if (btnCacheClear) btnCacheClear.hidden = true;
    return null;
  }
  if (btnCacheClear) btnCacheClear.hidden = false;
  try {
    const raw = await dispPlugin.getCacheStats();
    const stats = normalizeCacheStats(raw);
    const text = (stats.totalBytes <= 0 && stats.itemCount <= 0)
      ? '本地缓存：0.0 MB（暂无缓存）'
      : stats.itemCount > 0
        ? `本地缓存：共 ${formatBytesMb(stats.totalBytes)}（视频 ${formatBytesMb(stats.mediaBytes)} · 3DGS ${formatBytesMb(stats.spzBytes)} · 场景 ${formatBytesMb(stats.roomsBytes)}，${stats.itemCount} 项）`
        : `本地缓存：共 ${formatBytesMb(stats.totalBytes)}（视频 ${formatBytesMb(stats.mediaBytes)} · 3DGS ${formatBytesMb(stats.spzBytes)} · 场景 ${formatBytesMb(stats.roomsBytes)}）`;
    if (localCacheStatusEl) localCacheStatusEl.textContent = text;
    return { ...stats, text };
  } catch (err) {
    if (localCacheStatusEl) {
      localCacheStatusEl.textContent = `本地缓存：读取失败 (${err?.message || err})`;
    }
    return null;
  }
}

async function clearLocalCache(scope = 'all') {
  const effScope = String(scope || 'all').toLowerCase();
  const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  if (!dispPlugin || typeof dispPlugin.clearCache !== 'function') {
    let clearedWeb = false;
    if (effScope === 'all' || effScope === 'rooms') {
      clearedWeb = await clearWebAssetCaches();
    }
    if (localCacheStatusEl) localCacheStatusEl.textContent = '本地缓存：浏览器自动管理';
    return { ok: clearedWeb, webOnly: true, unsupported: true };
  }
  if (btnCacheClear) {
    btnCacheClear.disabled = true;
    btnCacheClear.textContent = '清理中…';
  }
  try {
    const effScope = String(scope || 'all').toLowerCase();
    const result = await dispPlugin.clearCache({ scope: effScope });
    if (effScope === 'all' || effScope === 'rooms') {
      await clearWebAssetCaches();
    }
    if (effScope === 'all' || effScope === 'spz' || effScope === 'media') {
      _nativePrewarmedSpzUrls.clear();
      _nativeInflightPrewarmUrls.clear();
      _lastPrewarmedBulletKey = '';
    }
    const stats = await refreshLocalCacheStatus();
    const msg = '已清理本地缓存';
    if (localCacheStatusEl && (!stats || stats.totalBytes <= 0)) {
      localCacheStatusEl.textContent = `本地缓存：0.0 MB（${msg}）`;
    }
    if (state.viewMode === 'sbs') vrBoxUi.showToast(msg, 2000);
    else if (typeof monoToast !== 'undefined' && monoToast) monoToast.show(msg, 2000);
    return { ok: true, result, stats };
  } catch (err) {
    const errText = `清理缓存失败: ${err?.message || err}`;
    if (localCacheStatusEl) localCacheStatusEl.textContent = errText;
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (btnCacheClear) {
      btnCacheClear.disabled = false;
      btnCacheClear.textContent = '🧹 清理缓存';
    }
  }
}

async function probeNativeCapabilities() {
  const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  let caps = { kernelApiVersion: 1, rendererBackend: 'webgl_fallback' };
  if (dispPlugin && typeof dispPlugin.getCapabilities === 'function') {
    try {
      const res = await dispPlugin.getCapabilities();
      if (res && typeof res === 'object') {
        caps = {
          ...res,
          kernelApiVersion: Number(res.kernelApiVersion || 1),
          rendererBackend: res.rendererBackend || 'webgl_fallback',
        };
      }
    } catch (_) {
      caps = { kernelApiVersion: 1, rendererBackend: 'webgl_fallback' };
    }
  }
  state.nativeCapabilities = caps;
  state.supportsNativeVrOverlay = Boolean(caps.supportsNativeVrOverlay === true);
  if (!canUseNativePlayerV2() && renderer?.spatialEnv && typeof renderer.spatialEnv.setExternalGpuManaged === 'function') {
    renderer.spatialEnv.setExternalGpuManaged(false);
  }
  if (!canUseNativePlayerV2() && renderer?.avatarManager && typeof renderer.avatarManager.setExternalGpuManaged === 'function') {
    renderer.avatarManager.setExternalGpuManaged(false);
  }
  syncNativeV2VrOverlayClass();
  if (canUseNativePlayerV2() && !state._nativeV2ListenersRegistered && dispPlugin && typeof dispPlugin.addListener === 'function') {
    state._nativeV2ListenersRegistered = true;
    try {
      const h1 = await dispPlugin.addListener('nativePlayerState', (ev) => {
        if (!ev || typeof ev !== 'object' || !state.nativePlayerV2Active) return;
        if (ev.playerFailed || ev.error) {
          console.warn('[micro6dof] Native v2 player failed, falling back to WebGL2:', ev.error || ev);
          disableNativePlayerV2({ resumeWebgl: true }).catch(() => {});
          return;
        }
        if (typeof ev.playing === 'boolean') {
          const prevPlaying = state.nativeHdrPlaying;
          state.nativeHdrPlaying = ev.playing;
          updatePlayButtonHud();
          if (prevPlaying !== ev.playing) wakeWebviewLoop();
        }
        if (Number.isFinite(ev.playbackRate) && ev.playbackRate > 0.1 && Math.abs(ev.playbackRate - state.playbackRate) > 0.01) {
          state.playbackRate = ev.playbackRate;
          updatePlaybackSpeedUi();
        }
        if (Number.isFinite(ev.currentTimeSec) && ev.currentTimeSec >= 0) {
          state.nativeHdrTimeSec = ev.currentTimeSec;
          if (renderer?.setCurrentVideoTime) renderer.setCurrentVideoTime(ev.currentTimeSec);
          maybePrewarmNearestBulletMoment(false);
        }
        const evDuration = Number.isFinite(ev.duration) ? ev.duration : ev.durationSec;
        if (Number.isFinite(evDuration) && evDuration > 0) {
          state.nativePlayerDurationSec = evDuration;
          state.nativeHdrDurationSec = evDuration;
        }
        if (Number.isFinite(ev.screenBrightness)) {
          state.liveScreenBrightness = ev.screenBrightness;
        }
        if (Number.isFinite(ev.effectiveEdrCap)) {
          state.liveEffectiveEdrCap = ev.effectiveEdrCap;
        }
        if (Number.isFinite(ev.fps) && ev.fps > 0) {
          state.fps = ev.fps;
        }
        ingestNativePoseTelemetryEvent(ev);
      });
      if (h1) state._nativeV2ListenerHandles.push(h1);
    } catch (_) {}
    try {
      const h2 = await dispPlugin.addListener('nativeGazeAction', (ev) => {
        if (!ev || typeof ev !== 'object') return;
        const actionId = ev.actionId || ev.action;
        if (actionId) {
          handleVrAction(actionId, ev.payload ?? null);
        }
      });
      if (h2) state._nativeV2ListenerHandles.push(h2);
    } catch (_) {}
    try {
      const h3 = await dispPlugin.addListener('nativeVrPose', (ev) => {
        if (!ev || typeof ev !== 'object') return;
        ingestNativePoseTelemetryEvent(ev);
        if (state.viewMode === 'sbs') {
          if (isNativeVrOverlayActive() && !isSbsVrOverlayInteractiveNow() && !_webviewRafId) {
            runIdleNativeSbsGazeStep();
          } else {
            wakeWebviewLoop();
          }
        }
      });
      if (h3) state._nativeV2ListenerHandles.push(h3);
    } catch (_) {}
    try {
      const h4 = await dispPlugin.addListener('displayOrientationChanged', () => {
        // Keep JS SixDofPoseController (VR gaze UI / HUD) 100% synced with Native Metal after orientation flip!
        if (poseController && poseController.source === 'native') {
          poseController.recenter({ preserveManualOffset: true });
          poseController.setManualPose(sanitizeHomePose(state.monoHomePose));
        }
      });
      if (h4) state._nativeV2ListenerHandles.push(h4);
    } catch (_) {}
    try {
      const h5 = await dispPlugin.addListener('avatarSpeechState', (ev) => {
        if (!ev || typeof ev !== 'object') return;
        renderer?.avatarManager?.handleNativeSpeechState?.(ev);
        if (ev.active) wakeWebviewLoop();
      });
      if (h5) state._nativeV2ListenerHandles.push(h5);
    } catch (_) {}
  }
  return caps;
}

function isNativeVrOverlayActive() {
  return Boolean(state.nativePlayerV2Active && state.supportsNativeVrOverlay && state.viewMode === 'sbs' && !captureMode);
}

function stripPngDataUrl(canvasEl) {
  if (!canvasEl || typeof canvasEl.toDataURL !== 'function') return '';
  try {
    const raw = canvasEl.toDataURL('image/png');
    const comma = raw.indexOf(',');
    return comma >= 0 ? raw.slice(comma + 1) : raw;
  } catch (_) {
    return '';
  }
}

function disableNativeVrOverlayQuadsIfNeeded() {
  state._lastVrGazeFromNative = false;
  if (!state._nativeVrOverlaySentActive) return;
  state._nativeVrOverlaySentActive = false;
  state._lastNativeVrOverlaySig = '';
  state._nativeVrOverlayDirtyPending = false;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setVrOverlayQuads === 'function') {
      dispPlugin.setVrOverlayQuads({
        enabled: false,
        active: false,
        clear: true,
        surfaces: [],
        quads: [],
        reticle: { visible: false },
      }).catch(() => {});
    }
  } catch (_) {}
}

function pushNativeVrOverlayQuads(gazeState, nowMs = performance.now()) {
  if (!isNativeVrOverlayActive()) {
    disableNativeVrOverlayQuadsIfNeeded();
    return;
  }
  const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  if (!dispPlugin || typeof dispPlugin.setVrOverlayQuads !== 'function') return;
  const gs = gazeState;
  if (!gs) return;

  const firstEnable = !state._nativeVrOverlaySentActive;
  const dockDirty = Boolean(gs.textureDirty || state._nativeVrOverlayDirtyDock || (firstEnable && gs.dockVisible));
  const drawerDirty = Boolean(gs.drawerTextureDirty || state._nativeVrOverlayDirtyDrawer || (firstEnable && gs.drawerVisible));
  const recenterDirty = Boolean(gs.recenterTextureDirty || state._nativeVrOverlayDirtyRecenter || (firstEnable && gs.recenterVisible));
  const anyDirty = Boolean(dockDirty || drawerDirty || recenterDirty || state._nativeVrOverlayDirtyPending);

  const q3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) : 0);
  const q2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) : 0);
  const poseSig = [
    gs.dockVisible ? 1 : 0, q2(gs.capsuleAlpha),
    q3(gs.dockPos?.[0]), q3(gs.dockPos?.[1]), q3(gs.dockPos?.[2]),
    q3(gs.dockQuat?.[0]), q3(gs.dockQuat?.[1]), q3(gs.dockQuat?.[2]), q3(gs.dockQuat?.[3]),
    q3(gs.dockHalfW), q3(gs.dockHalfH),
    gs.drawerVisible ? 1 : 0, q2(gs.drawerAlpha),
    q3(gs.drawerPos?.[0]), q3(gs.drawerPos?.[1]), q3(gs.drawerPos?.[2]),
    q3(gs.drawerQuat?.[0]), q3(gs.drawerQuat?.[1]), q3(gs.drawerQuat?.[2]), q3(gs.drawerQuat?.[3]),
    gs.recenterVisible ? 1 : 0, q2(gs.recenterAlpha),
    q3(gs.recenterPos?.[0]), q3(gs.recenterPos?.[1]), q3(gs.recenterPos?.[2]),
    q3(gs.recenterQuat?.[0]), q3(gs.recenterQuat?.[1]), q3(gs.recenterQuat?.[2]), q3(gs.recenterQuat?.[3]),
    gs.reticleVisible ? 1 : 0, q2(gs.dwellProgress), gs.reticleWarn ? 1 : 0,
    q3(gs.reticleX), q3(gs.reticleY), q3(gs.reticleZ),
  ].join(',');

  // Skip IPC completely when world-anchored quads & reticle are unchanged and no texture is dirty!
  if (!anyDirty && poseSig === state._lastNativeVrOverlaySig) {
    return;
  }
  // Throttle non-dirty pose-only updates (~30Hz) and drop while IPC is in flight; always honor texture-dirty updates!
  if (!anyDirty && (state._nativeVrOverlayInFlight || (nowMs - state._lastNativeVrOverlayPushMs) < 32)) {
    return;
  }
  if (anyDirty && state._nativeVrOverlayInFlight) {
    state._nativeVrOverlayDirtyPending = true;
    if (dockDirty) state._nativeVrOverlayDirtyDock = true;
    if (drawerDirty) state._nativeVrOverlayDirtyDrawer = true;
    if (recenterDirty) state._nativeVrOverlayDirtyRecenter = true;
    return;
  }

  state._nativeVrOverlaySentActive = true;
  state._lastNativeVrOverlaySig = poseSig;
  state._lastNativeVrOverlayPushMs = nowMs;
  state._nativeVrOverlayDirtyPending = false;
  state._nativeVrOverlayDirtyDock = false;
  state._nativeVrOverlayDirtyDrawer = false;
  state._nativeVrOverlayDirtyRecenter = false;

  const surfaces = [
    {
      id: 'dock',
      visible: Boolean(gs.dockVisible),
      alpha: +Number(gs.capsuleAlpha ?? 0).toFixed(3),
      pos: [gs.dockPos[0], gs.dockPos[1], gs.dockPos[2]],
      quat: [gs.dockQuat[0], gs.dockQuat[1], gs.dockQuat[2], gs.dockQuat[3]],
      halfW: gs.dockHalfW,
      halfH: gs.dockHalfH,
    },
    {
      id: 'drawer',
      visible: Boolean(gs.drawerVisible),
      alpha: +Number(gs.drawerAlpha ?? 0).toFixed(3),
      pos: [gs.drawerPos[0], gs.drawerPos[1], gs.drawerPos[2]],
      quat: [gs.drawerQuat[0], gs.drawerQuat[1], gs.drawerQuat[2], gs.drawerQuat[3]],
      halfW: gs.drawerHalfW,
      halfH: gs.drawerHalfH,
    },
    {
      id: 'recenter',
      visible: Boolean(gs.recenterVisible),
      alpha: +Number(gs.recenterAlpha ?? 0).toFixed(3),
      pos: [gs.recenterPos[0], gs.recenterPos[1], gs.recenterPos[2]],
      quat: [gs.recenterQuat[0], gs.recenterQuat[1], gs.recenterQuat[2], gs.recenterQuat[3]],
      halfW: gs.recenterHalfW,
      halfH: gs.recenterHalfH,
    },
  ];
  if (dockDirty && gs.dockVisible) {
    const b64 = stripPngDataUrl(vrBoxUi.capsuleCanvas);
    if (b64) surfaces[0].pngBase64 = b64;
  }
  if (drawerDirty && gs.drawerVisible) {
    const b64 = stripPngDataUrl(vrBoxUi.drawerCanvas);
    if (b64) surfaces[1].pngBase64 = b64;
  }
  if (recenterDirty && gs.recenterVisible) {
    const b64 = stripPngDataUrl(vrBoxUi.recenterCanvas);
    if (b64) surfaces[2].pngBase64 = b64;
  }

  const isMetalBackend = state.nativeCapabilities?.rendererBackend === 'metal' || /iPhone|iPad|iPod/i.test(_uaBoot);
  const payload = {
    enabled: true,
    active: true,
    surfaces,
    ...(isMetalBackend ? {} : { quads: surfaces }),
    reticle: {
      visible: Boolean(gs.reticleVisible),
      alpha: +Number(gs.reticleAlpha ?? 0).toFixed(3),
      progress: +Number(gs.dwellProgress ?? 0).toFixed(3),
      warn: gs.reticleWarn ? 1 : 0,
      sizeM: 0.024,
      pos: [gs.reticleX, gs.reticleY, gs.reticleZ],
      quat: [gs.reticleQuat[0], gs.reticleQuat[1], gs.reticleQuat[2], gs.reticleQuat[3]],
    },
  };

  state._nativeVrOverlayInFlight = true;
  try {
    const p = dispPlugin.setVrOverlayQuads(payload);
    if (p && typeof p.finally === 'function') {
      p.catch(() => {}).finally(() => { state._nativeVrOverlayInFlight = false; });
    } else {
      state._nativeVrOverlayInFlight = false;
    }
  } catch (_) {
    state._nativeVrOverlayInFlight = false;
  }
}

function syncNativeV2VrOverlayClass() {
  const nativeOverlay = isNativeVrOverlayActive();
  if (renderer && typeof renderer.setNativeVrOverlayActive === 'function') {
    renderer.setNativeVrOverlayActive(nativeOverlay);
  }
  if (!nativeOverlay) {
    disableNativeVrOverlayQuadsIfNeeded();
  }
  try {
    // When native GPU renders the VR overlay directly, do NOT enable WebGL2 VR overlay canvas pass!
    document.documentElement.classList.toggle(
      'native-v2-vr-overlay',
      Boolean(state.nativePlayerV2Active && state.viewMode === 'sbs' && !nativeOverlay)
    );
  } catch (_) {}
}

function buildNativeV2ViewConfigPayload() {
  const calib = vrBoxUi.getCalib();
  const effectiveHdr = Boolean(state.hdrCapable && state.hdrEnabled);
  const bufW = (renderer?.canvas?.width || window.innerWidth || 1920);
  const dpr = renderer?._lastDpr || window.devicePixelRatio || 1;
  const computedLensShift = computeOpticalLensShiftLeft(
    calib.ipdMm,
    bufW,
    dpr,
    calib.lensDistancePx,
    poseController?.displayMetrics || renderer?.displayMetrics || null,
    Boolean(calib.lockHalfScreen)
  );
  const lensShift = Number.isFinite(calib.lensShift) ? calib.lensShift : computedLensShift;
  const roomMeta = getRoomMetadata(state.envId || 'alpine_terrace');
  const smartMatch = state.meta
    ? computeSmartClipSceneMatch(state.meta, roomMeta, {
        videoBgRemoved: Boolean(state.videoBgRemoved),
        hdrActive: effectiveHdr,
      })
    : null;
  const fallbackLightMatch = (!smartMatch && roomMeta)
    ? computeSmartClipSceneMatch(null, roomMeta, {
        videoBgRemoved: Boolean(state.videoBgRemoved),
        hdrActive: effectiveHdr,
      })
    : null;
  const activeLightHarmony = smartMatch?.lightingHarmony || fallbackLightMatch?.lightingHarmony || null;
  const effSubjectRoomGain = Number.isFinite(activeLightHarmony?.subjectRoomGain)
    ? activeLightHarmony.subjectRoomGain
    : 1.0;
  const effSubjectWbRgb = (Array.isArray(activeLightHarmony?.subjectWbRgb) && activeLightHarmony.subjectWbRgb.length >= 3)
    ? [
        Number.isFinite(Number(activeLightHarmony.subjectWbRgb[0])) ? Number(activeLightHarmony.subjectWbRgb[0]) : 1.0,
        Number.isFinite(Number(activeLightHarmony.subjectWbRgb[1])) ? Number(activeLightHarmony.subjectWbRgb[1]) : 1.0,
        Number.isFinite(Number(activeLightHarmony.subjectWbRgb[2])) ? Number(activeLightHarmony.subjectWbRgb[2]) : 1.0,
      ]
    : [1.0, 1.0, 1.0];
  const isIndoorArchRoom = Boolean(roomMeta?.isRealRoom && !roomMeta?.roomMetrics?.isOutdoor);
  const cooptOptics = resolveCooptOpticsDefaults(state.meta);
  const userCustomDist = Boolean(state.explicitCalibOverrides?.windowDistM)
    || (Number.isFinite(calib.windowDistM)
      && Math.abs(calib.windowDistM - DEFAULT_VR_CALIB.windowDistM) > 1e-3);
  const userCustomScale = Boolean(state.explicitCalibOverrides?.windowScale)
    || (Number.isFinite(calib.windowScale)
      && Math.abs(calib.windowScale - DEFAULT_VR_CALIB.windowScale) > 1e-3);
  let effWindowDistM = userCustomDist
    ? calib.windowDistM
    : (cooptOptics.recommendedWindowDistM ?? calib.windowDistM);
  // Same rule as the Web renderer: a bg-removed subject is never 'immersive', so it must stay inside indoor rooms (R5).
  const nativeEffImmersive = Boolean(state.immersiveTheater && !state.videoBgRemoved);
  if (isIndoorArchRoom && !userCustomDist && !nativeEffImmersive && Number.isFinite(smartMatch?.smartDistM)) {
    const frontWallM = Number(roomMeta?.roomMetrics?.frontWallDistM);
    const maxInsideM = Number.isFinite(frontWallM) && frontWallM > 0.85 ? (frontWallM - 0.45) : smartMatch.smartDistM;
    if (effWindowDistM > maxInsideM) {
      effWindowDistM = Math.min(effWindowDistM, maxInsideM);
    }
  }
  state._lastNativeWindowDistM = effWindowDistM;
  state._lastNativeBaseYOffsetM = Number.isFinite(smartMatch?.baseYOffsetM) ? smartMatch.baseYOffsetM : 0;
  const effWindowScale = userCustomScale
    ? calib.windowScale
    : (cooptOptics.recommendedWindowScale ?? calib.windowScale);
  const btState = renderer?.getBulletTimeState?.() || null;
  const bulletTransform = {
    yawDeg: Number(btState?.userYawDeg ?? renderer?.bulletTime?.userYawDeg ?? 0) || 0,
    scale: Number(btState?.userScale ?? renderer?.bulletTime?.userScale ?? 1.0) || 1.0,
    yOffsetM: Number(renderer?.bulletTime?.userYOffsetM ?? 0) || 0,
    orbitActive: Boolean(btState?.orbitActive ?? renderer?.bulletTime?.orbitActive ?? false),
  };
  return {
    viewMode: state.viewMode,
    bulletMode: state.bulletPlacementMode || 'full',
    hdrEnabled: effectiveHdr,
    hdrTuning: { ...state.hdrTuning },
    environmentId: state.envId || 'alpine_terrace',
    immersiveTheater: Boolean(state.immersiveTheater),
    envDim: +Math.max(0.2, Math.min(1.0, Number(theaterDimValue) || 1.0)).toFixed(3),
    videoBgRemoved: Boolean(state.videoBgRemoved),
    // Claude R1: Web hides the content-frustum wall mesh by default (black ring); native can follow this flag.
    showFrustumWalls: Boolean(renderer?.frustumWallsVisible),
    placementPose: { ...state.placementPose },
    postureMode: getActivePostureMode(),
    bulletTransform,
    ipdMm: calib.ipdMm,
    lensShift,
    k1: calib.k1,
    k2: calib.k2,
    chroma: calib.chroma ?? 1.0,
    reliefScale: calib.depthRelief ?? 1.0,
    frameLock: false,
    showBoxFrame: Boolean(calib.boxFrame),
    nativeGazeHud: false,
    windowDistM: effWindowDistM,
    windowScale: effWindowScale,
    windowDistExplicit: userCustomDist,
    windowScaleExplicit: userCustomScale,
    smartSceneMatch: smartMatch ? {
      physicalHeightM: smartMatch.physicalHeightM,
      smartDistM: smartMatch.smartDistM,
      baseYOffsetM: smartMatch.baseYOffsetM,
      subjectRoomGain: effSubjectRoomGain,
      subjectWbRgb: effSubjectWbRgb,
      lightingHarmony: smartMatch.lightingHarmony,
    } : (activeLightHarmony ? {
      subjectRoomGain: effSubjectRoomGain,
      subjectWbRgb: effSubjectWbRgb,
      lightingHarmony: activeLightHarmony,
    } : {
      subjectRoomGain: 1.0,
      subjectWbRgb: [1.0, 1.0, 1.0],
    }),
    fovDeg: calib.fovDeg,
    lockHalfScreen: Boolean(calib.lockHalfScreen),
    roomBox: roomMeta?.roomBox || null,
    leverArm: poseController.getRecommendedLeverArm(state.viewMode),
    showAvatarsInVr: Boolean(renderer?.avatarManager ? renderer.avatarManager.showAvatarsInVr : true),
  };
}

function syncNativePlayerV2Avatars() {
  if (!renderer?.avatarManager) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setSceneAvatars === 'function') {
      const payload = renderer.avatarManager.getNativeSyncPayload();
      dispPlugin.setSceneAvatars(payload).catch(() => {});
    }
  } catch (_) {}
}

function pushNativePlayerV2AvatarSpeech(ev) {
  if (!state.nativePlayerV2Active || !ev) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.updateAvatarSpeech === 'function') {
      dispPlugin.updateAvatarSpeech({
        active: Boolean(ev.active),
        instanceId: String(ev.instanceId || ''),
        progress: Number(ev.progress) || 0,
        weights: ev.weights || {},
      }).catch(() => {});
    }
  } catch (_) {}
}

function syncNativePlayerV2ViewConfig() {
  if (!state.nativePlayerV2Active) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setViewConfig === 'function') {
      dispPlugin.setViewConfig(buildNativeV2ViewConfigPayload()).catch(() => {});
    }
  } catch (_) {}
}

function pushNativeV2ManualHeadPose(snap, extra = null) {
  if (!state.nativePlayerV2Active || !snap) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setViewConfig === 'function') {
      dispPlugin.setViewConfig({
        manualHeadPose: {
          x: Number(snap.x) || 0,
          y: Number(snap.y) || 0,
          z: Number(snap.z) || 0,
          qx: Number(snap.quat?.[0]) || 0,
          qy: Number(snap.quat?.[1]) || 0,
          qz: Number(snap.quat?.[2]) || 0,
          qw: Number.isFinite(snap.quat?.[3]) ? snap.quat[3] : 1,
          yawDeg: Number(snap.yawDeg) || 0,
          pitchDeg: Number(snap.pitchDeg) || 0,
          rollDeg: Number(snap.rollDeg) || 0,
          mode: 'manual',
        },
        ...(extra && typeof extra === 'object' ? extra : {}),
      }).catch(() => {});
    }
  } catch (_) {}
}

function pushNativeV2ManualOffset(snap) {
  if (!state.nativePlayerV2Active || !snap) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setViewConfig === 'function') {
      dispPlugin.setViewConfig({
        manualOffset: {
          x: Number(snap.x) || 0,
          y: Number(snap.y) || 0,
          z: Number(snap.z) || 0,
          yawDeg: Number(snap.yawDeg) || 0,
          pitchDeg: Number(snap.pitchDeg) || 0,
          rollDeg: Number(snap.rollDeg) || 0,
        },
        manualHeadPose: { clear: true },
      }).catch(() => {});
    }
  } catch (_) {}
}

function clearNativeV2ManualPoses() {
  if (!state.nativePlayerV2Active) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setViewConfig === 'function') {
      dispPlugin.setViewConfig({
        manualHeadPose: { clear: true },
        manualOffset: { clear: true },
      }).catch(() => {});
    }
  } catch (_) {}
}

function pushNativeV2InteractivePose(snap) {
  if (!state.nativePlayerV2Active || !snap) return;
  if (poseController && poseController.source === 'native') {
    pushNativeV2ManualOffset(snap);
  } else {
    pushNativeV2ManualHeadPose(snap);
  }
}

function pushNativeV2ReplayPoseSample(ev) {
  if (!state.nativePlayerV2Active || !ev || typeof ev !== 'object') return null;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setViewConfig === 'function') {
      const p = Array.isArray(ev.position) ? ev.position : [ev.x ?? 0, ev.y ?? 0, ev.z ?? 0];
      const q = Array.isArray(ev.orientation) ? ev.orientation : [ev.qx ?? 0, ev.qy ?? 0, ev.qz ?? 0, ev.qw ?? 1];
      return Promise.resolve(dispPlugin.setViewConfig({
        replayPoseSample: {
          x: Number(p[0]) || 0,
          y: Number(p[1]) || 0,
          z: Number(p[2]) || 0,
          qx: Number(q[0]) || 0,
          qy: Number(q[1]) || 0,
          qz: Number(q[2]) || 0,
          qw: Number.isFinite(q[3]) ? q[3] : 1,
          tsMs: Number.isFinite(ev.t) ? ev.t : (Number.isFinite(ev.cameraTimestampMs) ? ev.cameraTimestampMs : performance.now()),
          seq: Number.isFinite(ev.seq) ? ev.seq : 0,
          tracking: ev.trackingState || 'tracking',
          relocalized: Boolean(ev.relocalized),
          dof: Number.isFinite(ev.dof) ? ev.dof : 6,
          mode: 'replay',
          alreadyRelative: Boolean(ev.alreadyRelative),
        },
      })).catch(() => {});
    }
  } catch (_) {}
  return null;
}

function pushNativeV2ReplayImuSample(ev) {
  if (!state.nativePlayerV2Active || !ev || typeof ev !== 'object') return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setViewConfig === 'function') {
      const om = Array.isArray(ev.omega) ? ev.omega : (Array.isArray(ev.rotationRate) ? ev.rotationRate : [0, 0, 0]);
      dispPlugin.setViewConfig({
        replayImuSample: {
          tMs: Number.isFinite(ev.t) ? ev.t : performance.now(),
          wx: Number(om[0]) || 0,
          wy: Number(om[1]) || 0,
          wz: Number(om[2]) || 0,
          linAccMag: Number.isFinite(ev.linAccMag) ? ev.linAccMag : 0,
        },
      }).catch(() => {});
    }
  } catch (_) {}
}

function syncNativePlayerV2PlaybackState(opts = {}) {
  if (!state.nativePlayerV2Active) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setPlaybackState === 'function') {
      dispPlugin.setPlaybackState({
        playing: Boolean(state.nativeHdrPlaying),
        currentTimeSec: Number.isFinite(state.nativeHdrTimeSec) ? state.nativeHdrTimeSec : 0,
        playbackRate: Number.isFinite(state.playbackRate) ? state.playbackRate : 1.0,
        loop: true,
        muted: Boolean(video.muted),
        volume: Number.isFinite(video.volume) ? video.volume : 1.0,
        ...opts,
      }).catch(() => {});
    }
  } catch (_) {}
}

function resolveNativeResetMode(explicitMode = null) {
  if (explicitMode) return explicitMode;
  if (state.userDisabledMonoSensor && state.viewMode !== 'sbs') return 'manual';
  if (captureMode || evalMode) return 'replay';
  if (typeof poseController !== 'undefined' && poseController && poseController.source === 'native') {
    return poseController.nativeMode || state.trackingPreference || 'world';
  }
  return state.trackingPreference || 'world';
}

function pushNativeResetTracking(reason = 'recenter', mode = null, postureMode = null, opts = null) {
  if (!state.nativePlayerV2Active && !canUseNativePlayerV2()) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.resetTracking === 'function') {
      const payload = {
        reason,
        mode: resolveNativeResetMode(mode),
        postureMode: sanitizePostureMode(postureMode || getActivePostureMode()),
      };
      if (opts && typeof opts.isolateEval === 'boolean') {
        payload.isolateEval = opts.isolateEval;
      }
      if (opts && typeof opts.preserveManualOffset === 'boolean') {
        payload.preserveManualOffset = opts.preserveManualOffset;
      }
      dispPlugin.resetTracking(payload).catch(() => {});
    }
  } catch (_) {}
}

function clearNativeV2ManualHeadPoseOnly() {
  if (!state.nativePlayerV2Active) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setViewConfig === 'function') {
      dispPlugin.setViewConfig({ manualHeadPose: { clear: true } }).catch(() => {});
    }
  } catch (_) {}
}

function syncOrientationModeUi() {
  const mode = normalizeOrientationMode(state.orientationMode);
  const label = ORIENTATION_LABELS[mode] || ORIENTATION_LABELS.landscape_right;
  const monoBtn = document.getElementById('btn-orientation-mode');
  if (monoBtn) {
    monoBtn.textContent = mode === 'landscape_left' ? '横屏: 顶右(反转)' : (mode === 'auto' ? '横屏: 自动旋转' : '横屏: 顶左(锁定)');
    monoBtn.classList.toggle('is-active', mode !== 'landscape_right');
  }
  const valEl = document.getElementById('calib-orient-val');
  if (valEl) valEl.textContent = label;
  for (const btn of Array.from(document.querySelectorAll('.orient-mode-btn'))) {
    const on = btn.dataset.orientationMode === mode;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

async function applyDisplayOrientationMode(rawMode, { persist = true, toast = false } = {}) {
  const mode = normalizeOrientationMode(rawMode);
  const changed = state.orientationMode !== mode;
  state.orientationMode = mode;
  if (persist && !captureMode && !evalMode) {
    persistDualPref(ORIENTATION_MODE_STORAGE_KEY, mode);
  }
  syncOrientationModeUi();
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setDisplayOrientation === 'function') {
      await dispPlugin.setDisplayOrientation({ mode });
    }
  } catch (_) {}
  if (changed && poseController && poseController.source === 'native') {
    // Re-anchor JS SixDofPoseController right alongside Native Metal so VR gaze UI & HUD never mirror 180°!
    poseController.recenter({ preserveManualOffset: true });
    poseController.setManualPose(sanitizeHomePose(state.monoHomePose));
  }
  if (toast) {
    const msg = `横屏方向：${ORIENTATION_LABELS[mode] || mode}`;
    if (state.viewMode === 'sbs') vrBoxUi.showToast(msg, 1800);
    else if (typeof showMonoToast === 'function') showMonoToast(msg, 1800);
  }
  return mode;
}

function cycleDisplayOrientationMode({ persist = true, toast = true } = {}) {
  const cur = normalizeOrientationMode(state.orientationMode);
  const idx = ORIENTATION_CYCLE.indexOf(cur);
  const next = ORIENTATION_CYCLE[(idx + 1) % ORIENTATION_CYCLE.length];
  return applyDisplayOrientationMode(next, { persist, toast });
}

function getSavedClipSceneTuning(clipId = state.clipId, envId = state.envId, posture = null) {
  const key = clipSceneTuningKey(clipId, envId);
  if (!key) return null;
  const map = loadClipSceneTuningMap();
  const entry = map[key];
  if (!entry || typeof entry !== 'object' || entry.deleted === true) return null;
  const curPosture = sanitizePostureMode(posture || getActivePostureMode());
  const byPosture = {};
  if (entry.placementByPosture && typeof entry.placementByPosture === 'object') {
    for (const [pk, pv] of Object.entries(entry.placementByPosture)) {
      if (pv && typeof pv === 'object') {
        byPosture[sanitizePostureMode(pk)] = sanitizePlacementPose(pv, DEFAULT_PLACEMENT_POSE);
      }
    }
  }
  const hasPosturePlacement = Boolean(byPosture[curPosture]);
  const placementPose = hasPosturePlacement
    ? byPosture[curPosture]
    : (curPosture === 'upright' && entry.placementPose
        ? sanitizePlacementPose(entry.placementPose, DEFAULT_PLACEMENT_POSE)
        : null);
  return {
    placementPose,
    placementByPosture: byPosture,
    homePose: sanitizeHomePose(entry.homePose),
    windowScale: Number.isFinite(Number(entry.windowScale)) ? Number(entry.windowScale) : null,
    windowDistM: Number.isFinite(Number(entry.windowDistM)) ? Number(entry.windowDistM) : null,
    videoBgRemoved: typeof entry.videoBgRemoved === 'boolean' ? entry.videoBgRemoved : null,
    ts: Number(entry.ts) || 0,
  };
}

function hasActiveClipSceneTuning() {
  return Boolean(
    isNonZeroHomePose(state.monoHomePose) ||
    isNonDefaultPlacement(state.placementPose) ||
    state.explicitCalibOverrides?.windowScale ||
    state.explicitCalibOverrides?.windowDistM ||
    state.videoBgRemoved ||
    state._clipScenePersistTimer
  );
}

function saveCurrentClipSceneTuning({ immediate = true } = {}) {
  if (captureMode || evalMode || state._restoringClipSceneTuning) return false;
  const key = clipSceneTuningKey(state.clipId, state.envId);
  if (!key) return false;
  if (!immediate) {
    if (state._clipScenePersistTimer && state._clipScenePersistKey !== key) {
      clearTimeout(state._clipScenePersistTimer);
      state._clipScenePersistTimer = 0;
    }
    if (!state._clipScenePersistTimer) {
      state._clipScenePersistKey = key;
      state._clipScenePersistTimer = window.setTimeout(() => {
        const expectedKey = state._clipScenePersistKey;
        state._clipScenePersistTimer = 0;
        state._clipScenePersistKey = '';
        if (clipSceneTuningKey(state.clipId, state.envId) !== expectedKey) return;
        saveCurrentClipSceneTuning({ immediate: true });
      }, 180);
    }
    return true;
  }
  if (state._clipScenePersistTimer) {
    clearTimeout(state._clipScenePersistTimer);
    state._clipScenePersistTimer = 0;
    state._clipScenePersistKey = '';
  }
  const curPosture = getActivePostureMode();
  const map = loadClipSceneTuningMap();
  const prev = (map[key] && typeof map[key] === 'object') ? map[key] : {};
  const prevByPosture = (prev.placementByPosture && typeof prev.placementByPosture === 'object')
    ? { ...prev.placementByPosture }
    : {};
  const cleanPlace = sanitizePlacementPose(state.placementPose, DEFAULT_PLACEMENT_POSE);
  prevByPosture[curPosture] = cleanPlace;
  const nowTs = Math.max(Date.now(), (Number(prev?.ts) || 0) + 1);
  map[key] = {
    placementPose: prevByPosture.upright || cleanPlace,
    placementByPosture: prevByPosture,
    homePose: sanitizeHomePose(state.monoHomePose),
    windowScale: state.explicitCalibOverrides?.windowScale ? vrBoxUi.calib.windowScale : null,
    windowDistM: state.explicitCalibOverrides?.windowDistM ? vrBoxUi.calib.windowDistM : null,
    videoBgRemoved: Boolean(state.videoBgRemoved),
    postureMode: curPosture,
    ts: nowTs,
  };
  saveClipSceneTuningMap(map);
  if (state._bootInitialLoadDone && !state._applyingRemoteTokenSync) {
    state._lastLocalActiveTs = nowTs;
    persistDualPref(LAST_ACTIVE_TS_STORAGE_KEY, String(nowTs));
    if (typeof tokenPoseSync !== 'undefined' && tokenPoseSync) {
      tokenPoseSync.notifyLocalChange({
        immediate: false,
        dirtyKeys: [key],
        dirtyActive: true,
      });
    }
  }
  return true;
}

function applyClipSceneTuningForPair(clipId, envId, { preserveExplicitPose = false, resetToSmartOnMiss = false } = {}) {
  if (captureMode || evalMode || !clipId || !envId) return { restored: false };
  if (state._clipScenePersistTimer) {
    clearTimeout(state._clipScenePersistTimer);
    state._clipScenePersistTimer = 0;
    state._clipScenePersistKey = '';
  }
  const curPosture = getActivePostureMode();
  const saved = getSavedClipSceneTuning(clipId, envId, curPosture);
  state._restoringClipSceneTuning = true;
  try {
    if (saved) {
      if (saved.placementByPosture && typeof saved.placementByPosture === 'object') {
        state.placementByPosture = {
          ...(state.placementByPosture || {}),
          ...saved.placementByPosture,
        };
      }
      if (saved.placementPose) {
        state.placementPose = sanitizePlacementPose(saved.placementPose, DEFAULT_PLACEMENT_POSE);
        if (renderer) renderer.setPlacementPose(state.placementPose);
        syncPlacementUi();
      }
      state.monoHomePose = sanitizeHomePose(saved.homePose);
      if (!preserveExplicitPose) {
        poseController.setManualPose(state.monoHomePose);
        pushNativeV2InteractivePose(poseController.getManualPoseSnapshot());
      }
      const calibPatch = {};
      if (saved.windowScale !== null && Number.isFinite(saved.windowScale)) {
        state.explicitCalibOverrides.windowScale = true;
        calibPatch.windowScale = saved.windowScale;
      } else if (urlCalibOverrides.windowScale === undefined) {
        state.explicitCalibOverrides.windowScale = false;
        calibPatch.windowScale = DEFAULT_VR_CALIB.windowScale;
      }
      if (saved.windowDistM !== null && Number.isFinite(saved.windowDistM)) {
        state.explicitCalibOverrides.windowDistM = true;
        calibPatch.windowDistM = saved.windowDistM;
      } else if (urlCalibOverrides.windowDistM === undefined) {
        state.explicitCalibOverrides.windowDistM = false;
        calibPatch.windowDistM = DEFAULT_VR_CALIB.windowDistM;
      }
      if (Object.keys(calibPatch).length > 0) {
        vrBoxUi.updateCalib(calibPatch, false);
      }
      if (typeof saved.videoBgRemoved === 'boolean') {
        state.videoBgRemoved = saved.videoBgRemoved;
        if (renderer && typeof renderer.setVideoBgRemoved === 'function') {
          renderer.setVideoBgRemoved(saved.videoBgRemoved);
        }
        if (typeof updateVideoBgRemovedUi === 'function') updateVideoBgRemovedUi();
      }
      syncNativePlayerV2ViewConfig();
      return { restored: true, tuning: saved };
    }

    // First time using this (clipId, envId) pair -> reset any previous pair's scale/dist overrides
    // and apply smart auto-matched default derived from clip + room metadata!
    const clearPatch = {};
    if (urlCalibOverrides.windowScale === undefined) {
      state.explicitCalibOverrides.windowScale = false;
      clearPatch.windowScale = DEFAULT_VR_CALIB.windowScale;
    }
    if (urlCalibOverrides.windowDistM === undefined) {
      state.explicitCalibOverrides.windowDistM = false;
      clearPatch.windowDistM = DEFAULT_VR_CALIB.windowDistM;
    }
    if (Object.keys(clearPatch).length > 0) {
      vrBoxUi.updateCalib(clearPatch, false);
    }
    const roomMeta = getRoomMetadata(envId);
    const smart = state.meta
      ? computeSmartClipSceneMatch(state.meta, roomMeta, {
          videoBgRemoved: Boolean(state.videoBgRemoved),
          hdrActive: Boolean(state.hdrCapable && state.hdrEnabled),
        })
      : null;
    const defPlace = sanitizePlacementPose(roomMeta?.defaultPlacement || DEFAULT_PLACEMENT_POSE, DEFAULT_PLACEMENT_POSE);
    if (resetToSmartOnMiss || curPosture === 'upright') {
      state.placementPose = defPlace;
      if (renderer) renderer.setPlacementPose(defPlace);
      syncPlacementUi();
    }
    state.monoHomePose = { ...DEFAULT_HOME_POSE };
    if (!preserveExplicitPose) {
      poseController.setManualPose(state.monoHomePose);
      if (resetToSmartOnMiss) {
        clearNativeV2ManualPoses();
      } else {
        pushNativeV2InteractivePose(poseController.getManualPoseSnapshot());
      }
    }
    if (resetToSmartOnMiss) {
      state.videoBgRemoved = false;
      if (renderer && typeof renderer.setVideoBgRemoved === 'function') {
        renderer.setVideoBgRemoved(false);
      }
      if (typeof updateVideoBgRemovedUi === 'function') updateVideoBgRemovedUi();
    }
    syncNativePlayerV2ViewConfig();
    return { restored: false, smart };
  } finally {
    state._restoringClipSceneTuning = false;
  }
}

function resetCurrentClipSceneToSmartDefault({ toast = true } = {}) {
  const key = clipSceneTuningKey(state.clipId, state.envId);
  let nowTs = Date.now();
  if (key) {
    const map = loadClipSceneTuningMap();
    const prevTs = Number(map[key]?.ts) || 0;
    nowTs = Math.max(nowTs, prevTs + 1);
    map[key] = { deleted: true, ts: nowTs };
    saveClipSceneTuningMap(map);
  }
  state.explicitCalibOverrides.windowScale = false;
  state.explicitCalibOverrides.windowDistM = false;
  state.videoBgRemoved = false;
  if (renderer && typeof renderer.setVideoBgRemoved === 'function') {
    renderer.setVideoBgRemoved(false);
  }
  if (typeof updateVideoBgRemovedUi === 'function') updateVideoBgRemovedUi();
  vrBoxUi.updateCalib({ windowScale: DEFAULT_VR_CALIB.windowScale, windowDistM: DEFAULT_VR_CALIB.windowDistM }, false);
  state.monoHomePose = { ...DEFAULT_HOME_POSE };
  poseController.setManualPose(state.monoHomePose);
  clearNativeV2ManualPoses();
  const roomMeta = getRoomMetadata(state.envId);
  const defPlace = sanitizePlacementPose(roomMeta?.defaultPlacement || DEFAULT_PLACEMENT_POSE, DEFAULT_PLACEMENT_POSE);
  applyPlacementPose(defPlace, { persist: false, alignManualView: false, toast: false });
  pushNativeResetTracking('recenter', null, getActivePostureMode(), { preserveManualOffset: false });
  syncNativePlayerV2ViewConfig();
  if (state.ready) renderCurrentFrame(false);
  updatePoseHud(true);
  if (key && !state._applyingRemoteTokenSync) {
    state._lastLocalActiveTs = nowTs;
    persistDualPref(LAST_ACTIVE_TS_STORAGE_KEY, String(nowTs));
    if (typeof tokenPoseSync !== 'undefined' && tokenPoseSync) {
      tokenPoseSync.notifyLocalChange({
        immediate: true,
        dirtyKeys: [key],
        dirtyActive: true,
      });
    }
  }
  if (toast) {
    const msg = '已恢复当前作品+场景智能默认';
    if (state.viewMode === 'sbs') vrBoxUi.showToast(msg, 1800);
    else monoToast.show(msg, 1800);
  }
  return { ok: true, key };
}

function getTokenSyncFetchOptions() {
  if (state.usingNativeProxy) {
    return { credentials: 'omit' };
  }
  const base = String(state.activeFetchBaseUrl || state.serverBaseUrl || '').trim();
  const curOrigin = String(window.location?.origin || '').trim();
  if (!base || !curOrigin || curOrigin === 'null') {
    return { credentials: 'same-origin' };
  }
  try {
    const targetOrigin = new URL(base, window.location?.href || 'http://127.0.0.1/').origin;
    if (targetOrigin === curOrigin) {
      return { credentials: 'same-origin' };
    }
    return { credentials: 'include' };
  } catch (_) {
    return { credentials: 'same-origin' };
  }
}

function showTokenSyncToast(msg, ms = 2400) {
  if (captureMode || !msg) return;
  if (state.viewMode === 'sbs') {
    vrBoxUi.showToast(msg, ms);
  } else {
    monoToast.show(msg, ms);
  }
}

function syncTokenSyncUi() {
  if (typeof tokenPoseSync === 'undefined' || !tokenPoseSync) return;
  const st = tokenPoseSync.getStatus();
  state.tokenSyncStatus = st;
  state.tokenSyncSummary = st.summaryText || '';
  const bindingPart = st.bindingTag
    ? st.bindingTag
    : (state.serverToken ? 'Token 已配置' : '同局域网绑定');
  let detailText = '';
  if (!st.enabled) {
    detailText = '已关闭';
  } else if (st.state === 'unsupported') {
    detailText = '当前服务器暂不支持同步';
  } else if (st.state === 'syncing') {
    detailText = '同步中…';
  } else if (st.state === 'offline') {
    detailText = st.lastSyncText || '离线';
  } else if (st.state === 'synced') {
    detailText = st.rev > 0 ? `已同步 v${st.rev} · ${st.lastSyncText}` : `已就绪 · ${st.lastSyncText}`;
  } else {
    detailText = '等待连接后自动同步';
  }
  const line = `☁ 同 Token 同步（${bindingPart}）：${detailText}`;
  if (tokenSyncStatusEl) tokenSyncStatusEl.textContent = line;
  if (serverTokenSyncStatusEl) serverTokenSyncStatusEl.textContent = line;
}

async function applyRemoteTokenSyncState(
  remoteData,
  { forceApplyFocus = false, isInitial = false, silent = false, fromPush = false } = {}
) {
  if (!remoteData || typeof remoteData !== 'object') {
    return { changed: false };
  }
  state._applyingRemoteTokenSync = true;
  let anyVisibleChange = false;
  let switchedEnv = false;
  let switchedClip = false;
  try {
    // 1. Merge remote clipSceneTuning into local storage by LWW timestamp (honoring deleted tombstones)
    const curPairKey = clipSceneTuningKey(state.clipId, state.envId);
    const localMap = loadClipSceneTuningMap();
    const prevCurSig = curPairKey && localMap[curPairKey] ? JSON.stringify(localMap[curPairKey]) : '';
    const merged = { ...localMap };
    let tuningMapChanged = false;
    const remoteTuning = (remoteData.clipSceneTuning && typeof remoteData.clipSceneTuning === 'object')
      ? remoteData.clipSceneTuning
      : {};
    for (const [k, rv] of Object.entries(remoteTuning)) {
      if (!k || !rv || typeof rv !== 'object') continue;
      const rTs = Number(rv.ts) || 0;
      const lv = merged[k];
      const lTs = Number(lv?.ts) || 0;
      if (!lv || (rTs > 0 && rTs > lTs)) {
        merged[k] = rv.deleted === true
          ? { deleted: true, ts: rTs || Date.now() }
          : { ...rv, ts: rTs || Date.now() };
        tuningMapChanged = true;
      }
    }
    if (tuningMapChanged) {
      saveClipSceneTuningMap(merged);
    }
    const nextCurSig = curPairKey && merged[curPairKey] ? JSON.stringify(merged[curPairKey]) : '';
    const curPairTuningChanged = Boolean(curPairKey && nextCurSig !== prevCurSig);

    // 2. Check remote active clip/scene focus
    const remoteActive = (remoteData.active && typeof remoteData.active === 'object') ? remoteData.active : null;
    if (remoteActive) {
      const rTsAny = Number(remoteActive.ts) || 0;
      if (rTsAny > (Number(state._lastRemoteActiveTs) || 0)) {
        state._lastRemoteActiveTs = rTsAny;
      }
    }
    if (remoteActive && !fromPush) {
      const remoteFocusSeq = Number(remoteActive.focusSeq) || 0;
      const remoteActiveTs = Number(remoteActive.ts) || 0;
      const remoteSourceId = String(remoteActive.sourceDeviceId || remoteData.lastDeviceId || '').trim();
      const fromOtherDevice = !remoteSourceId || remoteSourceId !== tokenPoseSync.deviceId;
      const shouldFollowBySeq = Boolean(
        fromOtherDevice && (
          forceApplyFocus ||
          (tokenPoseSync.followActive && (
            remoteFocusSeq > state._lastAppliedRemoteFocusSeq ||
            remoteActiveTs > (Number(state._lastLocalActiveTs) || 0)
          ))
        )
      );
      const shouldFollowOnQiyuBoot = Boolean(
        isInitial &&
        isQiyuNative &&
        remoteActive.clipId &&
        !initialClipParam &&
        fromOtherDevice &&
        remoteActiveTs > (Number(state._lastLocalActiveTs) || 0)
      );
      if (remoteFocusSeq > state._lastAppliedRemoteFocusSeq) {
        state._lastAppliedRemoteFocusSeq = remoteFocusSeq;
      }

      if (shouldFollowBySeq || shouldFollowOnQiyuBoot) {
        if (remoteActiveTs > state._lastLocalActiveTs) {
          state._lastLocalActiveTs = remoteActiveTs;
          persistDualPref(LAST_ACTIVE_TS_STORAGE_KEY, String(state._lastLocalActiveTs));
        }
        const rawRemotePosture = typeof remoteActive.postureMode === 'string' ? remoteActive.postureMode.trim() : '';
        if (rawRemotePosture) {
          const normPosture = sanitizePostureMode(rawRemotePosture);
          if (normPosture !== getActivePostureMode()) {
            applyPostureMode(normPosture, { persist: true, recenterNow: false, toast: false });
            anyVisibleChange = true;
          }
        }
        const rawRemoteEnv = String(remoteActive.envId || '').trim();
        if (rawRemoteEnv) {
          const normEnv = normalizeSpatialEnvId(rawRemoteEnv);
          const envCatalogIds = getSpatialEnvIds();
          if (normEnv && envCatalogIds.includes(normEnv) && normEnv !== state.envId) {
            setEnvironment(normEnv);
            switchedEnv = true;
            anyVisibleChange = true;
          }
        }
        const rawRemoteClip = String(remoteActive.clipId || '').trim();
        const clipExists = Boolean(
          rawRemoteClip &&
          Array.isArray(state.libraryClips) &&
          state.libraryClips.some((c) => (c.clip_id || c.id) === rawRemoteClip)
        );
        if (clipExists && rawRemoteClip !== state.clipId) {
          await loadClip(rawRemoteClip);
          switchedClip = true;
          anyVisibleChange = true;
        }
      }
    }

    // 3. Apply remote digital humans (after any envId switch so roomPlacements resolve in target room)
    if (remoteData.avatars && typeof remoteData.avatars === 'object' && renderer?.avatarManager?.applySyncedState) {
      const avRes = await renderer.avatarManager.applySyncedState(remoteData.avatars, {
        force: Boolean(forceApplyFocus && !fromPush),
      });
      if (avRes?.changed) {
        anyVisibleChange = true;
        syncNativePlayerV2Avatars();
        if (avatarPanelUi) avatarPanelUi.render(renderer.avatarManager.getStateSnapshot());
      }
    }

    // 4. Re-apply current (clipId, envId) tuning if it changed or explicit pull was requested
    const shouldReapplyPair = Boolean(
      state.clipId && state.envId && !switchedClip && !switchedEnv && (
        curPairTuningChanged || (forceApplyFocus && !fromPush)
      )
    );
    if (shouldReapplyPair) {
      const mergedEntry = curPairKey ? merged[curPairKey] : null;
      if (mergedEntry && !mergedEntry.deleted && typeof mergedEntry.postureMode === 'string') {
        const entryPosture = sanitizePostureMode(mergedEntry.postureMode);
        if (entryPosture !== getActivePostureMode()) {
          applyPostureMode(entryPosture, { persist: true, recenterNow: false, toast: false });
          anyVisibleChange = true;
        }
      }
      applyClipSceneTuningForPair(state.clipId, state.envId, {
        preserveExplicitPose: false,
        resetToSmartOnMiss: true,
      });
      if (curPairTuningChanged) anyVisibleChange = true;
    }

    // 5. Explicitly update BOTH WebGL2 and Native V2 / Qiyu immediately
    if (anyVisibleChange || shouldReapplyPair) {
      poseController.setManualPose(state.monoHomePose);
      if (renderer) renderer.setPlacementPose(state.placementPose);
      pushNativeV2InteractivePose(poseController.getManualPoseSnapshot());
      syncNativePlayerV2ViewConfig();
      syncNativePlayerV2Avatars();
      syncPlacementUi();
      syncRoom6DofUi(true);
      updatePoseHud(true);
      if (state.ready) renderCurrentFrame(false);
      else if (renderer) renderer.renderEnvironmentPreview(state.headPos, state.headQuat);
    }

    // 6. Notify user cleanly when another device pushed live changes
    const isFromOther = Boolean(
      remoteData.lastDeviceId && remoteData.lastDeviceId !== tokenPoseSync.deviceId
    );
    if (anyVisibleChange && !fromPush && isFromOther && !silent && !captureMode) {
      const label = remoteData.lastDeviceLabel || '手机端';
      showTokenSyncToast(`☁ 已同步 ${label} 的摆位与 6DoF 视角`, 2400);
    } else if (anyVisibleChange && !fromPush && isFromOther && silent && !forceApplyFocus && !captureMode) {
      const label = remoteData.lastDeviceLabel || '手机端';
      showTokenSyncToast(`☁ 已同步 ${label} 的摆位与 6DoF 视角`, 2400);
    }

    return {
      changed: anyVisibleChange,
      tuningMapChanged,
      curPairTuningChanged,
      switchedEnv,
      switchedClip,
    };
  } finally {
    state._applyingRemoteTokenSync = false;
  }
}

const tokenPoseSync = new TokenPoseSyncClient({
  isEnabledByEnv: () => (
    !captureMode &&
    !evalMode &&
    qs.get('simSmoke') !== '1' &&
    qs.get('sync') !== '0' &&
    (qs.get('sync') === '1' || state.serverSupportsTokenSync === true)
  ),
  isQiyu: isQiyuNative,
  resolveApiUrl: (p) => apiUrl(p),
  getFetchOptions: () => getTokenSyncFetchOptions(),
  getLocalPayload: ({ pushFocus = false, full = false, dirtyKeys = null, dirtyAvatars = false, dirtyActive = false } = {}) => {
    const out = {};
    const allTuning = loadClipSceneTuningMap();
    if (full) {
      out.clipSceneTuning = allTuning;
    } else if (dirtyKeys && dirtyKeys.size > 0) {
      const partial = {};
      for (const k of dirtyKeys) {
        if (k in allTuning) partial[k] = allTuning[k];
      }
      if (Object.keys(partial).length > 0) {
        out.clipSceneTuning = partial;
      }
    }
    if (renderer?.avatarManager && typeof renderer.avatarManager.exportPersistableState === 'function') {
      if (full || dirtyAvatars) {
        out.avatars = renderer.avatarManager.exportPersistableState();
      }
    }
    if (full || pushFocus || dirtyActive || (dirtyKeys && dirtyKeys.size > 0)) {
      const baseTs = pushFocus
        ? Math.max(Date.now(), (Number(state._lastRemoteActiveTs) || 0) + 1)
        : (state._lastLocalActiveTs || Date.now());
      out.active = {
        clipId: state.clipId || '',
        envId: state.envId || '',
        postureMode: getActivePostureMode(),
        pushFocus: Boolean(pushFocus),
        ts: baseTs,
      };
    }
    return out;
  },
  onRemoteState: (remoteData, meta) => applyRemoteTokenSyncState(remoteData, meta),
  onStatusChange: () => syncTokenSyncUi(),
});
syncTokenSyncUi();

async function triggerManualTokenSyncPush(triggerBtn = null) {
  if (triggerBtn) triggerBtn.disabled = true;
  state.serverSupportsTokenSync = true;
  try {
    // Flush uncommitted placement/avatar changes without clobbering a freshly saved smart-default tombstone
    if (dragPlacePersistTimer) {
      flushPlacementPersist();
    } else if (state.clipId && state.envId && !captureMode && !evalMode && (state._clipScenePersistTimer || hasActiveClipSceneTuning())) {
      saveCurrentClipSceneTuning({ immediate: true });
    }
    if (renderer?.avatarManager?.flushPersist && (state.dragPlaceMode || avatarPlaceAccum !== null)) {
      renderer.avatarManager.flushPersist();
    }
    state._lastLocalActiveTs = Math.max(Date.now(), (Number(state._lastRemoteActiveTs) || 0) + 1);
    persistDualPref(LAST_ACTIVE_TS_STORAGE_KEY, String(state._lastLocalActiveTs));
    const res = await tokenPoseSync.pushNow({ pushFocus: true });
    if (res?.ok) {
      showTokenSyncToast('☁ 已推送当前画面、摆位与 6DoF 视角到同 Token 设备（奇遇将自动同步）', 2800);
    } else if (res?.unsupported) {
      showTokenSyncToast('当前服务器版本暂不支持跨设备同步', 2400);
    } else {
      showTokenSyncToast(`同步推送失败：${res?.error || '请检查网络连接'}`, 2400);
    }
    return res;
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

async function triggerManualTokenSyncPull(triggerBtn = null) {
  if (triggerBtn) triggerBtn.disabled = true;
  state.serverSupportsTokenSync = true;
  try {
    const res = await tokenPoseSync.pullNow({ forceFull: true, applyFocus: true, silent: true });
    if (res?.ok) {
      if (res.changed) {
        showTokenSyncToast('☁ 已拉取并应用远端摆位与 6DoF 视角', 2400);
      } else if (res.rev > 0) {
        showTokenSyncToast('☁ 当前已是最新同步状态', 2000);
      } else {
        showTokenSyncToast('远端暂无已保存的摆位配置', 2000);
      }
    } else if (res?.unsupported) {
      showTokenSyncToast('当前服务器版本暂不支持跨设备同步', 2400);
    } else {
      showTokenSyncToast(`拉取同步失败：${res?.error || '请检查网络连接'}`, 2400);
    }
    return res;
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

async function disableNativePlayerV2({ resumeWebgl = false } = {}) {
  const wasActive = Boolean(state.nativePlayerV2Active);
  state.nativePlayerV2Active = false;
  state.nativePlayerV2Mode = null;
  state.nativeHdrMetalActive = false;
  state.nativeHdr3dgsActive = false;
  state.usingNativeHdSpz = false;
  state.nativeHdrPlaying = false;
  state.nativePlayerDurationSec = 0;
  state.nativeHdrDurationSec = 0;
  try {
    document.documentElement.classList.remove('native-player-active');
    document.documentElement.classList.remove('native-hdr-metal-active');
    syncNativeV2VrOverlayClass();
  } catch (_) {}
  if (renderer && typeof renderer.setNativePlayerV2Active === 'function') {
    renderer.setNativePlayerV2Active(false);
  }
  poseController?.setDirectNativeConsumerActive?.(false);
  wakeWebviewLoop();
  if (wasActive) {
    try {
      const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
      if (dispPlugin && typeof dispPlugin.configureNativePlayer === 'function') {
        await dispPlugin.configureNativePlayer({ enabled: false });
      }
    } catch (_) {}
  }
  if (resumeWebgl && state.clipId && !captureMode) {
    await loadClip(state.clipId, { preserveTimeSec: state.nativeHdrTimeSec || 0, preservePlaying: false, skipNativeV2: true }).catch(() => {});
  }
}

async function configureNativePlayerV2({
  mode = 'ldi3',
  moment = null,
  placementMode = null,
  preserveTimeSec = null,
  preservePlaying = null,
} = {}) {
  if (!canUseNativePlayerV2() || !state.meta) return null;
  const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  const meta = state.meta;
  const encClipId = encodeURIComponent(meta.media_clip_id || state.clipId || '');
  const primaryFileName = meta.video_file || 'spatial_micro6dof.mp4';
  const mobileFileName = meta.mobile_video_file || meta.media?.mobile_60fps || 'spatial_micro6dof_mobile.mp4';
  const preferMobile = Boolean(state.usingMobileStream || (meta.mobile_video_url && shouldUseMobile60fpsStream(meta)));
  const primaryRemoteUrl = apiUrl(meta.video_url || `/spatial_library/${encClipId}/${encodeURIComponent(primaryFileName)}`);
  const mobileRemoteUrl = meta.mobile_video_url ? apiUrl(meta.mobile_video_url) : '';
  const hdrRemoteUrl = meta.hdr_video_url ? apiUrl(meta.hdr_video_url) : '';
  const effectiveHdr = Boolean(state.hdrCapable && state.hdrEnabled);
  const pickedSpz = (mode === 'splat3dgs' && moment && renderer?.bulletTime?.pickMomentAsset)
    ? renderer.bulletTime.pickMomentAsset(moment, placementMode || state.bulletPlacementMode || 'full', {
        urlResolver: apiUrl,
        preferNativeHd: isNativeFlagship3dgsCapable(),
        nativeDeviceTier: state.nativeCapabilities?.deviceTier || null,
      })
    : null;
  const effBulletMode = pickedSpz?.effMode || placementMode || state.bulletPlacementMode || 'full';
  const activeMomentId = mode === 'splat3dgs' ? (moment?.id || state.bulletMomentId || '') : '';
  const wantPlaying = preservePlaying !== null ? Boolean(preservePlaying) : Boolean(state.nativeHdrPlaying);
  const startSec = Number.isFinite(preserveTimeSec) ? preserveTimeSec : (state.nativeHdrTimeSec || 0);
  const canHevc10 = Boolean(canDecodeHevcMain10() || state.nativeCapabilities?.supportsHevcMain10);
  const isHlg = Boolean(effectiveHdr && hdrRemoteUrl && !preferMobile && canHevc10);
  // Slow-link first play (iOS): with an SDR HD stream the native player may start on the mobile rendition while HD
  // downloads, then switch to HD at a loop boundary. Duration lets it compare the link speed with the HD bitrate.
  const slowLinkMobileUrl = (!preferMobile && !isHlg && mobileRemoteUrl) ? mobileRemoteUrl : '';
  const clipDurationSec = Number(meta.source?.duration_s || meta.duration_s
    || ((Number(meta.num_frames) > 0 && Number(meta.fps) > 0) ? Number(meta.num_frames) / Number(meta.fps) : 0)) || 0;
  window.__M6_LOAD_STEP__ = 'plugin_call';
  const res = await dispPlugin.configureNativePlayer({
    enabled: true,
    clipId: (mode === 'ldi3' && meta.media_clip_id) || state.clipId,
    mode,
    momentId: activeMomentId,
    videoUrl: (preferMobile && mobileRemoteUrl) ? mobileRemoteUrl : primaryRemoteUrl,
    hdrVideoUrl: isHlg ? hdrRemoteUrl : '',
    mobileVideoUrl: slowLinkMobileUrl,
    clipDurationSec,
    spzUrl: pickedSpz?.resolvedUrl || '',
    panoUrl: '',
    isHlgStream: isHlg,
    viewMode: state.viewMode,
    bulletMode: effBulletMode,
    environmentId: state.envId || 'alpine_terrace',
    spatialMeta: meta,
    hardwareTierPolicy: (typeof renderer?.deviceTier === 'string' ? renderer.deviceTier : renderer?.deviceTier?.id) || null,
    playing: wantPlaying,
    currentTimeSec: startSec,
    playbackRate: Number.isFinite(state.playbackRate) ? state.playbackRate : 1.0,
    videoBgRemoved: Boolean(state.videoBgRemoved),
    muted: Boolean(video.muted),
    volume: Number.isFinite(video.volume) ? video.volume : 1.0,
    trackingEnabled: Boolean(!state.userDisabledMonoSensor && !captureMode && !evalMode),
    // Android native vsync pacing override (`?renderFps=0` uncapped A/B, `?renderFps=90` cap); absent = native policy
    // (handheld 60 fps like iOS, VR SBS full panel rate). iOS ignores the key.
    ...(qs.get('renderFps') !== null && Number.isFinite(Number(qs.get('renderFps')))
      ? { renderFpsCap: Number(qs.get('renderFps')) }
      : {}),
  });
  window.__M6_LOAD_STEP__ = 'plugin_ret:' + (res ? String(res.active) + '/' + String(res.usingNativeRenderer) : 'null');
  if (!res || res.ok === false || res.active === false || res.usingNativeRenderer === false) {
    return null;
  }
  state.nativePlayerV2Active = true;
  state.nativePlayerV2Mode = mode;
  state.nativeHdrMetalActive = true;
  state.nativeHdr3dgsActive = mode === 'splat3dgs';
  if (mode === 'splat3dgs' && pickedSpz?.resolvedUrl) {
    markNativeSpzUrlPrewarmed(pickedSpz.resolvedUrl);
  }
  state.usingNativeHdSpz = mode === 'splat3dgs' ? Boolean(pickedSpz?.usingNativeHd) : false;
  state.nativeHdrPlaying = typeof res.playing === 'boolean' ? res.playing : wantPlaying;
  if (Number.isFinite(res.currentTimeSec) && res.currentTimeSec >= 0) {
    state.nativeHdrTimeSec = res.currentTimeSec;
  } else {
    state.nativeHdrTimeSec = startSec;
  }
  const resDuration = Number.isFinite(res.duration) ? res.duration : res.durationSec;
  if (Number.isFinite(resDuration) && resDuration > 0) {
    state.nativePlayerDurationSec = resDuration;
    state.nativeHdrDurationSec = resDuration;
  }
  state.usingHdrStream = isHlg;
  state.hdrEngineKind = state.nativeCapabilities?.rendererBackend || 'native_v2';
  try {
    video.pause();
  } catch (_) {}
  try {
    document.documentElement.classList.add('native-hdr-metal-active');
    document.documentElement.classList.add('native-player-active');
    syncNativeV2VrOverlayClass();
  } catch (_) {}
  if (renderer) {
    if (typeof renderer.setNativePlayerV2Active === 'function') renderer.setNativePlayerV2Active(true);
    if (typeof renderer.setNativeHdrMetalActive === 'function') renderer.setNativeHdrMetalActive(false);
    if (typeof renderer.setNativeHdr3dgsActive === 'function') renderer.setNativeHdr3dgsActive(mode === 'splat3dgs');
    if (typeof renderer.setHdrRenderMode === 'function') {
      const dm = typeof poseController !== 'undefined' && poseController ? poseController.displayMetrics : null;
      const edrHeadroom = Number.isFinite(Number(dm?.potentialEdrHeadroom)) ? Number(dm.potentialEdrHeadroom) : 3.5;
      renderer.setHdrRenderMode(!effectiveHdr ? 0 : (isHlg ? 1 : 2), { edrHeadroom });
    }
  }
  poseController?.setDirectNativeConsumerActive?.(true);
  syncNativePlayerV2ViewConfig();
  syncNativePlayerV2Avatars();
  updatePlayButtonHud();
  updateAudioButtonHud();
  updateHdrUi();
  wakeWebviewLoop();
  return res;
}

function pushNativeHdrPlaybackUpdate(opts = {}) {
  if (state.nativePlayerV2Active) {
    syncNativePlayerV2PlaybackState(opts);
    return;
  }
  if (!state.nativeHdrMetalActive) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.updateNativeHdrFrame === 'function') {
      dispPlugin.updateNativeHdrFrame(opts).catch(() => {});
    }
  } catch (_) {}
}

function canUseNativeMetal3dgs() {
  if (captureMode || qs.get('nativePlayer') === '0' || !state.hdrCapable || !state.hdrEnabled || !state.ready || !renderer) return false;
  if (state.hdrEngineKind === 'webgpu_edr') return false;
  const dm = typeof poseController !== 'undefined' && poseController ? poseController.displayMetrics : null;
  const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  return Boolean(
    dm?.nativeHdr3dgsSupported &&
    dispPlugin &&
    typeof dispPlugin.configureNativeHdr3dgs === 'function'
  );
}

async function disableNativeHdr3dgs({ keepTransparent = false } = {}) {
  const wasActive = Boolean(state.nativeHdr3dgsActive);
  state.nativeHdr3dgsActive = false;
  state.usingNativeHdSpz = false;
  if (renderer && typeof renderer.setNativeHdr3dgsActive === 'function') {
    renderer.setNativeHdr3dgsActive(false);
  }
  if (!keepTransparent && !state.nativeHdrMetalActive) {
    try {
      document.documentElement.classList.remove('native-hdr-metal-active');
    } catch (_) {}
  }
  if (!wasActive) return;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.configureNativeHdr3dgs === 'function') {
      const res = await dispPlugin.configureNativeHdr3dgs({ enabled: false });
      if (res && Number.isFinite(res.currentTimeSec) && res.currentTimeSec >= 0) {
        state.nativeHdrTimeSec = res.currentTimeSec;
      }
    }
  } catch (_) {}
}

async function activateNativeHdr3dgsForMoment(moment, targetMode = 'full') {
  if (!moment || !renderer?.bulletTime || !canUseNativeMetal3dgs()) return null;
  const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  const dm = typeof poseController !== 'undefined' && poseController ? poseController.displayMetrics : null;
  const edrHeadroom = Number.isFinite(Number(dm?.potentialEdrHeadroom))
    ? Number(dm.potentialEdrHeadroom)
    : 3.5;
  const picked = renderer.bulletTime.pickMomentAsset(moment, targetMode, {
    urlResolver: apiUrl,
    preferNativeHd: isNativeFlagship3dgsCapable(),
    nativeDeviceTier: state.nativeCapabilities?.deviceTier || null,
  });
  if (!picked || !picked.resolvedUrl) return null;
  try {
    const nativeRes = await dispPlugin.configureNativeHdr3dgs({
      enabled: true,
      url: picked.resolvedUrl,
      placementMode: picked.effMode,
      envId: state.envId || 'alpine_terrace',
    });
    if (!nativeRes || !nativeRes.active) {
      return null;
    }
    if (Number.isFinite(nativeRes.currentTimeSec) && nativeRes.currentTimeSec >= 0) {
      state.nativeHdrTimeSec = nativeRes.currentTimeSec;
    }
    state.nativeHdrMetalActive = false;
    state.nativeHdr3dgsActive = true;
    state.usingNativeHdSpz = Boolean(picked.usingNativeHd);
    if (picked.resolvedUrl) {
      markNativeSpzUrlPrewarmed(picked.resolvedUrl);
    }
    state.hdrEngineKind = 'ios_metal_edr';
    if (renderer && typeof renderer.setNativeHdrMetalActive === 'function') {
      renderer.setNativeHdrMetalActive(false);
    }
    if (renderer && typeof renderer.setNativeHdr3dgsActive === 'function') {
      renderer.setNativeHdr3dgsActive(true);
    }
    if (renderer && typeof renderer.setHdrRenderMode === 'function') {
      renderer.setHdrRenderMode(2, { edrHeadroom });
    }
    try {
      document.documentElement.classList.add('native-hdr-metal-active');
    } catch (_) {}
    const btState = renderer.enterBulletTimeNativeMetal(moment, {
      placementMode: picked.effMode,
      usingMobile: picked.usingMobile,
      usingNativeHd: Boolean(picked.usingNativeHd),
      url: picked.resolvedUrl,
    });
    return btState;
  } catch (err) {
    console.warn('[micro6dof] Native iOS Metal 3DGS EDR activation failed, falling back to WebGL2 SparkJS:', err);
    return null;
  }
}

async function disableNativeHdrMetal({ resumeHtmlVideo = false } = {}) {
  const wasActive = Boolean(state.nativeHdrMetalActive);
  const wasPlaying = Boolean(state.nativeHdrPlaying);
  state.nativeHdrMetalActive = false;
  state.nativeHdrPlaying = false;
  if (!state.nativeHdr3dgsActive) {
    try {
      document.documentElement.classList.remove('native-hdr-metal-active');
    } catch (_) {}
  }
  if (renderer && typeof renderer.setNativeHdrMetalActive === 'function') {
    renderer.setNativeHdrMetalActive(false);
  }
  if (!wasActive) return;
  let lastSec = state.nativeHdrTimeSec || 0;
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.configureNativeHdrPortal === 'function') {
      const res = await dispPlugin.configureNativeHdrPortal({ enabled: false });
      if (res && Number.isFinite(res.currentTimeSec) && res.currentTimeSec >= 0) {
        lastSec = res.currentTimeSec;
      }
    }
  } catch (_) {}
  state.nativeHdrTimeSec = lastSec;
  if (Number.isFinite(lastSec) && lastSec >= 0 && Number.isFinite(video.duration) && video.duration > 0) {
    try {
      video.currentTime = Math.min(lastSec, Math.max(0, video.duration - 0.05));
      state.videoDirty = true;
    } catch (_) {}
  }
  video.muted = !state.userAudioUnmuted;
  if (resumeHtmlVideo && wasPlaying && !state.bulletActive && state.ready && video.paused) {
    video.play().catch(() => {});
  }
  updatePlayButtonHud();
}

async function syncActiveHdrEngine(opts = {}) {
  if (state.nativePlayerV2Active) {
    syncNativePlayerV2ViewConfig();
    const effHdr = Boolean(state.hdrCapable && state.hdrEnabled);
    if (renderer && typeof renderer.setHdrRenderMode === 'function') {
      renderer.setHdrRenderMode(!effHdr ? 0 : (state.usingHdrStream ? 1 : 2));
    }
    return { engine: state.hdrEngineKind || 'native_v2', active: effHdr, nativePlayerV2: true };
  }
  const effectiveHdr = Boolean(state.hdrCapable && state.hdrEnabled);
  const dm = typeof poseController !== 'undefined' && poseController ? poseController.displayMetrics : null;
  const edrHeadroom = Number.isFinite(Number(dm?.potentialEdrHeadroom))
    ? Number(dm.potentialEdrHeadroom)
    : 3.5;

  if (!effectiveHdr) {
    const wasNative3dgs = Boolean(state.nativeHdr3dgsActive);
    const activeBulletMoment = (state.bulletActive && renderer?.bulletTime?.moment) ? renderer.bulletTime.moment : null;
    await disableNativeHdr3dgs();
    await disableNativeHdrMetal({ resumeHtmlVideo: true });
    state.hdrEngineKind = 'none';
    if (renderer && typeof renderer.setHdrRenderMode === 'function') {
      renderer.setHdrRenderMode(0, { edrHeadroom: 1.0 });
    }
    if (wasNative3dgs && state.bulletActive && activeBulletMoment) {
      // Seamlessly drop back to WebGL2 SparkJS SDR while keeping the exact Bullet-Time moment open
      try {
        await renderer.enterBulletTime(activeBulletMoment, {
          placementMode: state.bulletPlacementMode || 'full',
          urlResolver: apiUrl,
          immediate: true,
        });
      } catch (_) {}
    }
    if (state.ready) renderCurrentFrame(false);
    return { engine: 'none', active: false };
  }

  // Tier 1 (Primary): WebGPU rgba16float + toneMapping:'extended' hardware EDR (iOS 26+, Desktop Chrome/Safari, Android HDR)
  // Preserves 100% unified 3D spatial environments + LDI3 + 3DGS + SBS distortion + 3D Gaze UI!
  let webgpuOk = false;
  if (renderer && typeof renderer.ensureWebGpuEdrInitialized === 'function') {
    try {
      webgpuOk = Boolean(await renderer.ensureWebGpuEdrInitialized());
    } catch (_) {
      webgpuOk = false;
    }
  }
  if (webgpuOk) {
    await disableNativeHdr3dgs();
    await disableNativeHdrMetal({ resumeHtmlVideo: true });
    state.hdrEngineKind = 'webgpu_edr';
    renderer.setHdrRenderMode(state.usingHdrStream ? 1 : 2, { edrHeadroom });
    if (state.ready) renderCurrentFrame(false);
    return { engine: 'webgpu_edr', active: true };
  }

  // Tier 2A (iOS 16/17/18 Native Metal 3DGS EDR when Bullet Time is active!):
  if (state.bulletActive) {
    const curMoment = renderer?.bulletTime?.moment || (getBulletMoments().find((m) => m.id === state.bulletMomentId) || null);
    if (curMoment && canUseNativeMetal3dgs()) {
      if (state.nativeHdr3dgsActive) {
        if (renderer && typeof renderer.setHdrRenderMode === 'function') {
          renderer.setHdrRenderMode(2, { edrHeadroom });
        }
        if (state.ready) renderCurrentFrame(false);
        return { engine: 'ios_metal_edr', active: true, mode: 'splat3dgs' };
      }
      const activated = await activateNativeHdr3dgsForMoment(curMoment, state.bulletPlacementMode || 'full');
      if (activated) {
        if (state.ready) renderCurrentFrame(false);
        return { engine: 'ios_metal_edr', active: true, mode: 'splat3dgs' };
      }
    }
  }

  // Tier 2B (iOS 16/17/18 Native Hardware Fallback for Spatial Video): Native CAMetalLayer(.rgba16Float,
  // wantsExtendedDynamicRangeContent=true, .extendedLinearDisplayP3) + 10-bit VideoToolbox LDI3 Renderer!
  const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  const canNativeMetal = Boolean(
    !captureMode &&
    qs.get('nativePlayer') !== '0' &&
    !state.bulletActive &&
    state.ready &&
    state.meta &&
    dm?.nativeHdrMetalSupported &&
    dispPlugin &&
    typeof dispPlugin.configureNativeHdrPortal === 'function'
  );
  if (canNativeMetal) {
    const encClipId = encodeURIComponent(state.meta?.media_clip_id || state.clipId || '');
    const hdrPath = state.meta?.hdr_video_url || '';
    const primaryFileName = state.meta?.video_file || 'spatial_micro6dof.mp4';
    const primaryPath = state.meta?.video_url || `/spatial_library/${encClipId}/${encodeURIComponent(primaryFileName)}`;
    const metalUrl = apiUrl(hdrPath || primaryPath);
    const isHlg = Boolean(hdrPath);
    const curPlaying = opts.forcePlaying !== undefined
      ? Boolean(opts.forcePlaying)
      : (state.nativeHdrMetalActive ? Boolean(state.nativeHdrPlaying) : !video.paused);
    const curTime = (state.nativeHdrMetalActive || (Number.isFinite(state.nativeHdrTimeSec) && state.nativeHdrTimeSec > 0 && video.paused))
      ? (Number.isFinite(state.nativeHdrTimeSec) ? state.nativeHdrTimeSec : 0)
      : (Number.isFinite(video.currentTime) ? video.currentTime : 0);

    if (!video.paused) {
      video.pause();
    }
    try {
      const res = await dispPlugin.configureNativeHdrPortal({
        enabled: true,
        url: metalUrl,
        isHlg,
        playing: curPlaying,
        currentTimeSec: curTime,
        muted: !state.userAudioUnmuted,
        volume: Number.isFinite(video.volume) ? video.volume : 1.0,
      });
      if (res && res.active) {
        state.nativeHdr3dgsActive = false;
        if (renderer && typeof renderer.setNativeHdr3dgsActive === 'function') {
          renderer.setNativeHdr3dgsActive(false);
        }
        if (renderer && typeof renderer.setHdrRenderMode === 'function') {
          renderer.setHdrRenderMode(isHlg ? 1 : 2, { edrHeadroom });
        }
        if (renderer && typeof renderer.setNativeHdrMetalActive === 'function') {
          renderer.setNativeHdrMetalActive(true);
        }
        try {
          document.documentElement.classList.add('native-hdr-metal-active');
        } catch (_) {}
        state.nativeHdrMetalActive = true;
        state.nativeHdrPlaying = curPlaying;
        state.nativeHdrTimeSec = curTime;
        state.usingHdrStream = isHlg;
        state.hdrEngineKind = 'ios_metal_edr';
        updatePlayButtonHud();
        renderCurrentFrame(false);
        return { engine: 'ios_metal_edr', active: true };
      }
    } catch (err) {
      console.warn('[micro6dof] Native iOS Metal HDR activation failed, falling back cleanly:', err);
    }

    // Cleanly revert if native Metal portal activation was declined or failed
    state.nativeHdrMetalActive = false;
    try {
      document.documentElement.classList.remove('native-hdr-metal-active');
    } catch (_) {}
    if (renderer && typeof renderer.setNativeHdrMetalActive === 'function') {
      renderer.setNativeHdrMetalActive(false);
    }
    try {
      await dispPlugin.configureNativeHdrPortal({ enabled: false });
    } catch (_) {}
    if (curPlaying && !state.bulletActive && video.paused) {
      video.play().catch(() => {});
    }
  }

  // Fallback (SDR-clamped WebGL2 browser or unsupported older native shell):
  // Keep gl.drawingBufferColorSpace strictly 'srgb' so 3D room colors NEVER distort!
  await disableNativeHdr3dgs();
  await disableNativeHdrMetal({ resumeHtmlVideo: !state.bulletActive });
  state.hdrEngineKind = 'sdr_fallback';
  if (renderer && typeof renderer.setHdrRenderMode === 'function') {
    renderer.setHdrRenderMode(state.usingHdrStream ? 1 : 2, { edrHeadroom: 1.0 });
  }
  if (state.ready) renderCurrentFrame(false);
  return { engine: 'sdr_fallback', active: false };
}

function refreshHdrCapability() {
  const cap = detectHdrDisplayCapability();
  state.hdrCapable = Boolean(cap.capable);
  state.hdrCapabilityReason = cap.reason || 'sdr_display';
  const effectiveHdr = Boolean(state.hdrCapable && state.hdrEnabled);
  if (renderer && typeof renderer.setHdrRenderMode === 'function') {
    const mode = !effectiveHdr ? 0 : (state.usingHdrStream ? 1 : 2);
    renderer.setHdrRenderMode(mode);
  }
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setHdrMode === 'function') {
      dispPlugin.setHdrMode({ enabled: effectiveHdr }).catch(() => {});
    }
  } catch (_) {}
  if (state.ready) {
    syncActiveHdrEngine().catch(() => {});
  }
  updateHdrUi();
  return {
    hdrCapable: state.hdrCapable,
    hdrEnabled: effectiveHdr,
    reason: state.hdrCapabilityReason,
    hevc10: cap.hevc10,
  };
}

async function setHdrEnabled(enabled, { persist = true, reloadIfNeeded = true } = {}) {
  const seq = ++state._setHdrEnabledSeq;
  const want = Boolean(enabled);
  if (want && !state.hdrCapable) {
    updateHdrUi();
    return {
      ok: false,
      reason: 'HDR_NOT_SUPPORTED',
      hdrCapable: false,
      hdrEnabled: false,
      hdrRenderMode: 0,
    };
  }
  state.hdrEnabled = want;
  if (persist) {
    persistDualPref(HDR_STORAGE_KEY, want ? '1' : '0');
  }
  const effectiveHdr = Boolean(state.hdrCapable && state.hdrEnabled);
  try {
    const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
    if (dispPlugin && typeof dispPlugin.setHdrMode === 'function') {
      await dispPlugin.setHdrMode({ enabled: effectiveHdr });
    }
  } catch (_) {}
  if (seq !== state._setHdrEnabledSeq) {
    return { ok: false, reason: 'SUPERSEDED', hdrCapable: state.hdrCapable, hdrEnabled: Boolean(state.hdrCapable && state.hdrEnabled) };
  }

  if (state.nativePlayerV2Active) {
    const preferMobile = Boolean(state.usingMobileStream || (state.meta?.mobile_video_url && shouldUseMobile60fpsStream()));
    const canHevc10 = Boolean(canDecodeHevcMain10() || state.nativeCapabilities?.supportsHevcMain10);
    const wantHdrStream = Boolean(effectiveHdr && state.meta?.hdr_video_url && !preferMobile && canHevc10);
    if (
      reloadIfNeeded &&
      state.nativePlayerV2Mode !== 'splat3dgs' &&
      !state.bulletActive &&
      state.clipId &&
      state.ready &&
      state.usingHdrStream !== wantHdrStream
    ) {
      await configureNativePlayerV2({
        mode: state.nativePlayerV2Mode || 'ldi3',
        preserveTimeSec: Number.isFinite(state.nativeHdrTimeSec) ? state.nativeHdrTimeSec : 0,
        preservePlaying: Boolean(state.nativeHdrPlaying),
      });
      if (seq !== state._setHdrEnabledSeq) {
        return { ok: false, reason: 'SUPERSEDED', hdrCapable: state.hdrCapable, hdrEnabled: Boolean(state.hdrCapable && state.hdrEnabled) };
      }
    } else {
      syncNativePlayerV2ViewConfig();
    }
    if (renderer && typeof renderer.setHdrRenderMode === 'function') {
      renderer.setHdrRenderMode(!effectiveHdr ? 0 : (state.usingHdrStream ? 1 : 2));
    }
    updateHdrUi();
    return {
      ok: true,
      hdrCapable: state.hdrCapable,
      hdrEnabled: effectiveHdr,
      usingHdrStream: state.usingHdrStream,
      hdrRenderMode: renderer?.getHdrRenderMode?.() ?? 0,
      hdrEngineKind: state.hdrEngineKind,
      nativeHdrMetalActive: state.nativeHdrMetalActive,
      nativePlayerV2Active: true,
    };
  }

  const dm = typeof poseController !== 'undefined' && poseController ? poseController.displayMetrics : null;
  let webgpuOk = false;
  if (effectiveHdr && renderer && typeof renderer.ensureWebGpuEdrInitialized === 'function') {
    try {
      webgpuOk = Boolean(await renderer.ensureWebGpuEdrInitialized());
    } catch (_) {
      webgpuOk = false;
    }
  }
  if (seq !== state._setHdrEnabledSeq) {
    return { ok: false, reason: 'SUPERSEDED', hdrCapable: state.hdrCapable, hdrEnabled: Boolean(state.hdrCapable && state.hdrEnabled) };
  }
  const hasHdrAsset = Boolean(state.meta?.hdr_video_url);
  const preferMobile = Boolean(state.meta?.mobile_video_url) && shouldUseMobile60fpsStream();
  const willUseNativeMetal = Boolean(
    effectiveHdr &&
    !webgpuOk &&
    !captureMode &&
    qs.get('nativePlayer') !== '0' &&
    !state.bulletActive &&
    dm?.nativeHdrMetalSupported
  );
  const wantHdrStream = effectiveHdr && hasHdrAsset && !preferMobile && canDecodeHevcMain10();

  if (reloadIfNeeded && !state.bulletActive && !willUseNativeMetal && state.clipId && state.ready && state.usingHdrStream !== wantHdrStream) {
    const keepTime = state.nativeHdrMetalActive
      ? (Number.isFinite(state.nativeHdrTimeSec) ? state.nativeHdrTimeSec : 0)
      : (Number.isFinite(video.currentTime) ? video.currentTime : 0);
    const keepPlaying = state.nativeHdrMetalActive ? Boolean(state.nativeHdrPlaying) : !video.paused;
    await loadClip(state.clipId, { preserveTimeSec: keepTime, preservePlaying: keepPlaying });
  } else {
    await syncActiveHdrEngine();
  }
  if (seq !== state._setHdrEnabledSeq) {
    return { ok: false, reason: 'SUPERSEDED', hdrCapable: state.hdrCapable, hdrEnabled: Boolean(state.hdrCapable && state.hdrEnabled) };
  }
  updateHdrUi();
  if (state.viewMode === 'sbs' && typeof vrBoxUi !== 'undefined' && vrBoxUi) {
    vrBoxUi.showToast(effectiveHdr ? '✨ HDR 已开启' : '已切回标准 SDR', 1500);
  }
  return {
    ok: true,
    hdrCapable: state.hdrCapable,
    hdrEnabled: effectiveHdr,
    usingHdrStream: state.usingHdrStream,
    hdrRenderMode: renderer?.getHdrRenderMode?.() ?? 0,
    hdrEngineKind: state.hdrEngineKind,
    nativeHdrMetalActive: state.nativeHdrMetalActive,
    nativeHdr3dgsActive: state.nativeHdr3dgsActive,
  };
}

function updateSensorButton() {
  if (btnGyro) {
    const active = poseController.source === 'native' || poseController.source === 'web_gyro';
    btnGyro.classList.toggle('is-active', active);
    btnGyro.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  updateHdrUi();
  syncTouchSheetUi();
}

function updateReplayButton() {
  if (!btnReplay) return;
  btnReplay.classList.toggle('is-active', state.replayActive);
  btnReplay.setAttribute('aria-pressed', state.replayActive ? 'true' : 'false');
}

function updateVrButton() {
  if (!btnVrSbs) return;
  const isSbs = state.viewMode === 'sbs';
  btnVrSbs.classList.toggle('is-active', isSbs);
  btnVrSbs.setAttribute('aria-pressed', isSbs ? 'true' : 'false');
  btnVrSbs.textContent = isSbs ? '退出 VR SBS' : 'VR 盒子 SBS';
}

function getEffectiveClipDurationSec() {
  if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  if (Number.isFinite(state.nativePlayerDurationSec) && state.nativePlayerDurationSec > 0) {
    return state.nativePlayerDurationSec;
  }
  if (Number.isFinite(state.nativeHdrDurationSec) && state.nativeHdrDurationSec > 0) {
    return state.nativeHdrDurationSec;
  }
  if (Number.isFinite(state.meta?.duration_sec) && state.meta.duration_sec > 0) {
    return state.meta.duration_sec;
  }
  const frames = Number(state.meta?.num_frames || 0);
  const fps = Number(state.meta?.fps || 0);
  if (frames > 0 && fps > 0) return frames / fps;
  return 0;
}

function armRvfc() {
  if (state.nativePlayerV2Active || typeof video.requestVideoFrameCallback !== 'function') return;
  if (state._rvfcHandle !== null) {
    try {
      video.cancelVideoFrameCallback(state._rvfcHandle);
    } catch (_) {}
    state._rvfcHandle = null;
  }
  const onVideoFrame = () => {
    state.videoDirty = true;
    // Keep rVFC armed across seamless loop wrap (WebKit may transiently blink `ended` at loop boundary!)
    if (!video.paused && (video.loop || !video.ended)) {
      state._rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
    } else {
      state._rvfcHandle = null;
    }
  };
  state._rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
}

function applyVideoPlaybackRateToEl() {
  if (!video) return;
  const rate = Number.isFinite(state.playbackRate) && state.playbackRate > 0 ? state.playbackRate : 1.0;
  try {
    if ('preservesPitch' in video) video.preservesPitch = true;
    if ('webkitPreservesPitch' in video) video.webkitPreservesPitch = true;
    if ('mozPreservesPitch' in video) video.mozPreservesPitch = true;
    if (Math.abs((video.playbackRate || 1.0) - rate) > 1e-3) {
      video.playbackRate = rate;
    }
    video.defaultPlaybackRate = rate;
  } catch (_) {}
}

function updatePlaybackSpeedUi() {
  const rate = Number.isFinite(state.playbackRate) ? state.playbackRate : 1.0;
  const label = formatPlaybackRateLabel(rate);
  if (btnSpeed) {
    btnSpeed.textContent = label;
    btnSpeed.classList.toggle('is-active', Math.abs(rate - 1.0) > 0.015);
    btnSpeed.setAttribute('aria-expanded', state.speedPopoverOpen ? 'true' : 'false');
  }
  for (const b of speedOptBtns) {
    const r = Number(b.dataset.playbackRate);
    const active = Number.isFinite(r) && Math.abs(r - rate) < 0.015;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function toggleSpeedPopover(forceOpen = null) {
  const next = forceOpen === null ? !state.speedPopoverOpen : Boolean(forceOpen);
  state.speedPopoverOpen = next;
  if (speedPopoverEl) speedPopoverEl.hidden = !next;
  if (btnSpeed) btnSpeed.setAttribute('aria-expanded', next ? 'true' : 'false');
  return next;
}

function setPlaybackRate(rate, { toast = false } = {}) {
  const num = Number(rate);
  const clamped = Number.isFinite(num) ? Math.max(0.25, Math.min(4.0, num)) : 1.0;
  const snapped = PLAYBACK_SPEED_PRESETS.find((p) => Math.abs(p - clamped) < 0.02) ?? +clamped.toFixed(2);
  state.playbackRate = snapped;
  applyVideoPlaybackRateToEl();
  syncNativePlayerV2PlaybackState({ playbackRate: snapped });
  updatePlaybackSpeedUi();
  if (toast) {
    const msg = `播放倍速: ${formatPlaybackRateLabel(snapped)}`;
    if (state.viewMode === 'sbs') vrBoxUi.showToast(msg, 1800);
    else if (typeof monoToast !== 'undefined' && monoToast) monoToast.show(msg, 1600);
  }
  return state.playbackRate;
}

function cyclePlaybackRate({ toast = true } = {}) {
  return setPlaybackRate(nextPlaybackRate(state.playbackRate), { toast });
}

function updateVideoBgRemovedUi() {
  const active = state.bulletActive
    ? (state.bulletPlacementMode === 'scene')
    : Boolean(state.videoBgRemoved);
  if (btnBgRemove) {
    btnBgRemove.textContent = active ? '去背景✓' : '移除背景';
    btnBgRemove.classList.toggle('is-active', active);
    btnBgRemove.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function setVideoBgRemoved(enabled, { toast = false, persist = true } = {}) {
  const next = Boolean(enabled);
  state.videoBgRemoved = next;
  if (renderer && typeof renderer.setVideoBgRemoved === 'function') {
    renderer.setVideoBgRemoved(next);
  }
  syncNativePlayerV2ViewConfig();
  wakeWebviewLoop();
  updateVideoBgRemovedUi();
  if (persist) {
    saveCurrentClipSceneTuning({ immediate: true });
  }
  if (state.ready) renderCurrentFrame(false);
  if (toast) {
    const msg = next ? '已移除视频背景 · 主体直接置入当前 6DoF 房间' : '已恢复完整空间视频视窗';
    if (state.viewMode === 'sbs') vrBoxUi.showToast(msg, 2200);
    else if (typeof monoToast !== 'undefined' && monoToast) monoToast.show(msg, 1800);
  }
  return state.videoBgRemoved;
}

function toggleVideoBgRemoved({ toast = true } = {}) {
  // Unified mental model: in 3DGS bullet mode, toggles 'scene' vs 'full' seamlessly!
  if (state.bulletActive) {
    const nextMode = state.bulletPlacementMode === 'scene' ? 'full' : 'scene';
    setBulletPlacementMode(nextMode);
    updateVideoBgRemovedUi();
    return nextMode === 'scene';
  }
  return setVideoBgRemoved(!state.videoBgRemoved, { toast });
}

video.addEventListener('loadedmetadata', () => {
  applyVideoPlaybackRateToEl();
});
video.addEventListener('play', () => {
  applyVideoPlaybackRateToEl();
  updatePlayButtonHud();
  armRvfc();
});
video.addEventListener('playing', () => {
  applyVideoPlaybackRateToEl();
  state.videoDirty = true;
  if (state._rvfcHandle === null) armRvfc();
});
video.addEventListener('seeked', () => {
  applyVideoPlaybackRateToEl();
  state.videoDirty = true;
  if (!video.paused && state._rvfcHandle === null) armRvfc();
  maybePrewarmNearestBulletMoment(false);
});
video.addEventListener('timeupdate', () => {
  maybePrewarmNearestBulletMoment(false);
});
video.addEventListener('pause', () => {
  updatePlayButtonHud();
});

function buildVrGazeMetaState(sampled) {
  const bState = renderer ? renderer.getBulletTimeState() : null;
  const poseLabel = sampled.source === 'native'
    ? (poseController.nativeMode === 'imu_3dof' || poseController.nativeDof === 3
      ? (isQiyuNative ? '奇遇 3DoF' : '稳定 3DoF')
      : `AR 6DoF${poseController.poseHz > 0 ? ` ${Math.round(poseController.poseHz)}Hz` : ''}`)
    : sampled.source === 'web_gyro'
      ? 'GYRO 3DoF'
      : sampled.source === 'replay'
        ? '6DoF演示'
        : 'MANUAL';
  return {
    captureMode,
    headQuat: sampled.quat,
    postureMode: poseController.getPostureMode(),
    playing: state.nativeHdrMetalActive ? Boolean(state.nativeHdrPlaying) : !video.paused,
    muted: Boolean(video.muted),
    hasAudio: Boolean(state.meta?.has_audio),
    currentTimeSec: state.nativeHdrMetalActive
      ? (Number.isFinite(state.nativeHdrTimeSec) ? state.nativeHdrTimeSec : 0)
      : (Number.isFinite(video.currentTime) ? video.currentTime : 0),
    durationSec: getEffectiveClipDurationSec(),
    clipId: state.clipId,
    clipTitle: state.meta?.title || state.clipId || '',
    clips: state.libraryClips,
    apiUrlResolver: apiUrl,
    envId: state.envId,
    envLabel: getEnvLabel(state.envId),
    envCatalog: Array.isArray(state.envCatalog) && state.envCatalog.length > 0 ? state.envCatalog : getSpatialEnvCatalog(),
    boxFrame: vrBoxUi.calib.boxFrame,
    placementPose: { ...state.placementPose },
    replayActive: state.replayActive,
    poseSource: sampled.source,
    poseLabel,
    trackingMode: poseController.source === 'native' ? poseController.nativeMode : state.trackingPreference,
    ambienceOn: spatialAudio.isEnabled(),
    theaterDimLevel,
    fps: state.fps,
    qualityPreference: state.qualityPreference,
    usingMobileStream: Boolean(state.usingMobileStream),
    hasMobileStream: Boolean(state.meta?.mobile_video_url),
    hdrCapable: Boolean(state.hdrCapable),
    hdrEnabled: Boolean(state.hdrCapable && state.hdrEnabled),
    hdrPreset: state.hdrTuning?.preset || 'balanced',
    hasHdrStream: Boolean(state.meta?.hdr_video_url),
    bulletActive: state.bulletActive,
    bulletPlacementMode: state.bulletPlacementMode,
    bulletMomentId: state.bulletMomentId,
    bulletMoments: getBulletMoments(),
    bulletOrbitActive: Boolean(bState?.orbitActive),
    bulletYawDeg: bState?.userYawDeg ?? 0,
    bulletScale: bState?.userScale ?? 1.0,
    immersiveTheater: state.immersiveTheater,
    videoBgRemoved: Boolean(state.videoBgRemoved),
    playbackRate: Number.isFinite(state.playbackRate) ? state.playbackRate : 1.0,
    winCenterW: renderer?._winCenterWScratch
      ? [renderer._winCenterWScratch.x, renderer._winCenterWScratch.y, renderer._winCenterWScratch.z]
      : null,
    winRightW: renderer?._winRightW
      ? [renderer._winRightW.x, renderer._winRightW.y, renderer._winRightW.z]
      : null,
    winUpW: renderer?._winUpW
      ? [renderer._winUpW.x, renderer._winUpW.y, renderer._winUpW.z]
      : null,
    winHalfW: renderer?.winMetrics?.halfW ?? null,
    winHalfH: renderer?.winMetrics?.halfH ?? null,
    orientationMode: state.orientationMode,
    deviceTier: renderer?.deviceTier?.id || 'unknown',
    canvasW: canvas.width,
    canvasH: canvas.height,
    serverBaseUrl: state.serverBaseUrl,
    serverDisplayUrl: state.serverDisplayUrl,
    serverOnline: state.serverOnline,
    serverStatusText: state.serverStatusText,
    usingNativeProxy: state.usingNativeProxy,
    serverPresets: state.serverPresets,
    diagInfo: state.diagInfo,
    tokenSyncStatus: state.tokenSyncStatus,
    tokenSyncSummary: state.tokenSyncSummary,
  };
}

function fulfillPendingRafPngCapture() {
  const resolver = state._pendingRafPngResolve;
  if (!resolver) return;
  state._pendingRafPngResolve = null;
  try {
    resolver(canvas.toDataURL('image/png'));
  } catch (_) {
    resolver(null);
  }
}

function renderStandbyFrame(dtSec = 1 / 60) {
  if (!renderer) return;
  const now = performance.now();
  const sampled = poseController.sample(now);
  state.headPos[0] = sampled.pos[0];
  state.headPos[1] = sampled.pos[1];
  state.headPos[2] = sampled.pos[2];
  state.headQuat[0] = sampled.quat[0];
  state.headQuat[1] = sampled.quat[1];
  state.headQuat[2] = sampled.quat[2];
  state.headQuat[3] = sampled.quat[3];

  if (state.viewMode === 'sbs') {
    let gazeState = null;
    let renderPos = sampled.pos;
    let renderQuat = sampled.quat;
    if (!captureMode) {
      const vrPose = resolveActiveVrGazePose(sampled, now);
      state._lastVrGazeFromNative = Boolean(vrPose.fromNative);
      if (vrPose.fromNative) {
        state.headPos[0] = vrPose.pos[0];
        state.headPos[1] = vrPose.pos[1];
        state.headPos[2] = vrPose.pos[2];
        state.headQuat[0] = vrPose.quat[0];
        state.headQuat[1] = vrPose.quat[1];
        state.headQuat[2] = vrPose.quat[2];
        state.headQuat[3] = vrPose.quat[3];
        renderPos = vrPose.pos;
        renderQuat = vrPose.quat;
      }
      quatRotateVec3(_forwardWorld, vrPose.quat, _forwardLocal);
      const cap = renderer.getCapsuleWorldLayout();
      const gazeSampled = vrPose.fromNative
        ? { ...sampled, pos: vrPose.pos, quat: vrPose.quat }
        : sampled;
      gazeState = vrBoxUi.updateGaze(
        now,
        dtSec,
        vrPose.pos,
        _forwardWorld,
        cap.pos,
        cap.halfW,
        cap.halfH,
        buildVrGazeMetaState(gazeSampled)
      );
      updateVrAssist(now, gazeSampled);
      pushNativeVrOverlayQuads(gazeState, now);
    } else {
      state._lastVrGazeFromNative = false;
    }
    renderer.renderSbsStandbyFrame(renderPos, renderQuat, gazeState);
  } else {
    state._lastVrGazeFromNative = false;
    renderer.renderEnvironmentPreview(sampled.pos, sampled.quat);
  }
  fulfillPendingRafPngCapture();
}

function renderCurrentFrame(forceTexUpload = false, dtSec = 1 / 60) {
  if (!renderer) return null;
  const bulletOnlyReady = Boolean(state.meta && state.bulletActive && renderer.bulletTime?.ready);
  const nativeV2Ready = Boolean(state.meta && state.nativePlayerV2Active);
  // While the video loops or buffers it has no current frame for a moment: keep showing the last uploaded one. Falling back to the
  // standby scene here made the whole window blink out in the box view.
  const holdLastFrame = Boolean(video.readyState < 2 && !bulletOnlyReady && !nativeV2Ready && state.ready && state._lastUploadedVideoTime >= 0);
  if (!state.meta || (video.readyState < 2 && !bulletOnlyReady && !nativeV2Ready && !holdLastFrame)) {
    const hasStandbyAvatars = Boolean(renderer.avatarManager && renderer.avatarManager.hasVisibleAvatars(state.viewMode === 'sbs'));
    if ((state.viewMode === 'sbs' || hasStandbyAvatars) && !captureMode) {
      renderStandbyFrame(dtSec);
    }
    return null;
  }

  const now = performance.now();
  const sampled = poseController.sample(now);
  state.headPos[0] = sampled.pos[0];
  state.headPos[1] = sampled.pos[1];
  state.headPos[2] = sampled.pos[2];
  state.headQuat[0] = sampled.quat[0];
  state.headQuat[1] = sampled.quat[1];
  state.headQuat[2] = sampled.quat[2];
  state.headQuat[3] = sampled.quat[3];

  if (state.nativePlayerV2Active && state.replayActive && !state._nativeReplayPoseInFlight) {
    state._nativeReplayPoseInFlight = true;
    const req = pushNativeV2ReplayPoseSample({
      position: sampled.pos,
      orientation: sampled.quat,
      t: now,
      trackingState: 'tracking',
      relocalized: false,
      dof: 6,
      alreadyRelative: true,
    });
    if (req && typeof req.finally === 'function') {
      req.finally(() => { state._nativeReplayPoseInFlight = false; });
    } else {
      state._nativeReplayPoseInFlight = false;
    }
  }

  let gazeState = null;
  let renderPos = sampled.pos;
  let renderQuat = sampled.quat;
  if (state.viewMode === 'sbs' && !captureMode) {
    const vrPose = resolveActiveVrGazePose(sampled, now);
    state._lastVrGazeFromNative = Boolean(vrPose.fromNative);
    if (vrPose.fromNative) {
      state.headPos[0] = vrPose.pos[0];
      state.headPos[1] = vrPose.pos[1];
      state.headPos[2] = vrPose.pos[2];
      state.headQuat[0] = vrPose.quat[0];
      state.headQuat[1] = vrPose.quat[1];
      state.headQuat[2] = vrPose.quat[2];
      state.headQuat[3] = vrPose.quat[3];
      renderPos = vrPose.pos;
      renderQuat = vrPose.quat;
    }
    quatRotateVec3(_forwardWorld, vrPose.quat, _forwardLocal);
    const cap = renderer.getCapsuleWorldLayout();
    const gazeSampled = vrPose.fromNative
      ? {
          ...sampled,
          pos: vrPose.pos,
          quat: vrPose.quat,
          trackingState: state.nativePoseTelemetry?.trackingState || sampled.trackingState,
        }
      : sampled;
    gazeState = vrBoxUi.updateGaze(
      now,
      dtSec,
      vrPose.pos,
      _forwardWorld,
      cap.pos,
      cap.halfW,
      cap.halfH,
      buildVrGazeMetaState(gazeSampled)
    );
    updateVrAssist(now, gazeSampled);
    pushNativeVrOverlayQuads(gazeState, now);
  } else {
    state._lastVrGazeFromNative = false;
    if (!captureMode) {
      disableNativeVrOverlayQuadsIfNeeded();
      vrStatusNotices.update(now, { videoDriven: !state.nativeHdrMetalActive && !state.bulletActive });
    }
  }

  // Sync window-relative clamped physPose for HUD & backward-compatible getPose()
  const clamped = clampPhysPose(renderPos[0], renderPos[1], -renderPos[2], state.meta.pose_limits);
  state.physPose.dxM = clamped.dxM;
  state.physPose.dyM = clamped.dyM;
  state.physPose.dzM = clamped.dzM;

  const hasRvfc = !state.nativePlayerV2Active && typeof video.requestVideoFrameCallback === 'function';
  if (hasRvfc && !video.paused && state._rvfcHandle === null) {
    armRvfc();
  }
  const curVidTime = state.nativeHdrMetalActive
    ? (Number.isFinite(state.nativeHdrTimeSec) ? state.nativeHdrTimeSec : -1)
    : (Number.isFinite(video.currentTime) ? video.currentTime : -1);
  if (curVidTime >= 0 && renderer.setCurrentVideoTime) {
    renderer.setCurrentVideoTime(curVidTime);
  }
  const fallbackFrameAdvanced = (!hasRvfc || state._rvfcHandle === null)
    && !state.nativePlayerV2Active
    && !video.paused
    && Math.abs(curVidTime - state._lastUploadedVideoTime) > 1e-4;
  const portalVisible = !renderer.bulletTime || renderer.bulletTime.fade < 0.55;
  const shouldUpload = !holdLastFrame && !state.nativeHdrMetalActive && !state.nativePlayerV2Active && portalVisible && (forceTexUpload || state.videoDirty || fallbackFrameAdvanced);
  const pose = renderer.renderSixDofFrame(renderPos, renderQuat, shouldUpload, gazeState);
  if (shouldUpload) {
    state.videoDirty = false;
    state._lastUploadedVideoTime = curVidTime;
  }
  if ((state.nativeHdrMetalActive || state.nativeHdr3dgsActive) && typeof renderer.getLastNativeHdrFrameState === 'function') {
    if (!state.nativePlayerV2Active) {
      const nf = renderer.getLastNativeHdrFrameState();
      const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
      if (nf && !state._nativeHdrFrameInFlight && dispPlugin && typeof dispPlugin.updateNativeHdrFrame === 'function') {
        state._nativeHdrFrameInFlight = true;
        dispPlugin.updateNativeHdrFrame({ state: nf })
          .catch(() => {})
          .finally(() => { state._nativeHdrFrameInFlight = false; });
      }
      if (now - state._lastNativeHdrTimePollMs > 500 && dispPlugin && typeof dispPlugin.getNativeHdrTime === 'function') {
        state._lastNativeHdrTimePollMs = now;
        dispPlugin.getNativeHdrTime()
          .then((res) => {
            if (res && res.playerFailed && state.nativeHdrMetalActive && !state.nativeHdr3dgsActive) {
              console.warn('[micro6dof] Native Metal AVPlayer failed; restoring WebGL2 playback');
              disableNativeHdrMetal({ resumeHtmlVideo: true }).catch(() => {});
              return;
            }
            if (res && Number.isFinite(res.currentTimeSec) && state.nativeHdrMetalActive) {
              state.nativeHdrTimeSec = res.currentTimeSec;
              if (renderer.setCurrentVideoTime) renderer.setCurrentVideoTime(res.currentTimeSec);
            }
            if (res && Number.isFinite(res.screenBrightness)) {
              state.liveScreenBrightness = res.screenBrightness;
            }
            if (res && Number.isFinite(res.effectiveEdrCap)) {
              state.liveEffectiveEdrCap = res.effectiveEdrCap;
            }
            if (state.hdrTuneOpen) {
              updateHdrAmbientStatus();
            }
          })
          .catch(() => {});
      }
    }
  }
  if (pose) {
    state.virtPose[0] = pose.vx;
    state.virtPose[1] = pose.vy;
    state.virtPose[2] = pose.vz;
  }
  state.frameCount++;
  fulfillPendingRafPngCapture();
  return pose;
}

function setPose(dxM, dyM, dzM, shouldRender = true) {
  const limits = state.meta?.pose_limits;
  const clamped = clampPhysPose(dxM, dyM, dzM, limits);
  state.physPose.dxM = clamped.dxM;
  state.physPose.dyM = clamped.dyM;
  state.physPose.dzM = clamped.dzM;

  const snap = poseController.setManualPose({
    x: clamped.dxM,
    y: clamped.dyM,
    z: -clamped.dzM,
  });
  pushNativeV2InteractivePose(snap);

  if (state.meta) {
    const p = computeCandB2Pose(clamped.dxM, clamped.dyM, clamped.dzM, state.meta.box, state.meta.pose_limits);
    state.virtPose[0] = p.vx;
    state.virtPose[1] = p.vy;
    state.virtPose[2] = p.vz;
  }
  if (shouldRender && state.ready) {
    renderCurrentFrame(false);
  }
  updatePoseHud(!state._benchActive);
  return {
    dxM: clamped.dxM,
    dyM: clamped.dyM,
    dzM: clamped.dzM,
    dx: clamped.dxM,
    dy: clamped.dyM,
    dz: clamped.dzM,
    virtPose: [...state.virtPose],
  };
}

function getPose() {
  const { dxM, dyM, dzM } = state.physPose;
  return { dxM, dyM, dzM, dx: dxM, dy: dyM, dz: dzM };
}

function setHeadPose(opts = {}, shouldRender = true) {
  const snap = poseController.setManualPose(opts);
  const clamped = clampPhysPose(snap.x, snap.y, -snap.z, state.meta?.pose_limits);
  state.physPose.dxM = clamped.dxM;
  state.physPose.dyM = clamped.dyM;
  state.physPose.dzM = clamped.dzM;
  state.headPos[0] = snap.x;
  state.headPos[1] = snap.y;
  state.headPos[2] = snap.z;
  state.headQuat[0] = snap.quat[0];
  state.headQuat[1] = snap.quat[1];
  state.headQuat[2] = snap.quat[2];
  state.headQuat[3] = snap.quat[3];
  pushNativeV2InteractivePose(snap);
  if (shouldRender && state.ready) {
    renderCurrentFrame(false);
  }
  updatePoseHud(!state._benchActive);
  return getHeadPose();
}

function getHeadPose() {
  const now = performance.now();
  const sampled = poseController.sample(now);
  const vrPose = resolveActiveVrGazePose(sampled, now);
  const pos = vrPose.pos;
  const quat = vrPose.quat;
  const euler = quatToEulerDeg(quat);
  return {
    x: +pos[0].toFixed(4),
    y: +pos[1].toFixed(4),
    z: +pos[2].toFixed(4),
    yawDeg: euler.yawDeg,
    pitchDeg: euler.pitchDeg,
    rollDeg: euler.rollDeg,
    quat: [quat[0], quat[1], quat[2], quat[3]],
    source: vrPose.fromNative ? 'native' : sampled.source,
    trackingState: vrPose.fromNative
      ? (state.nativePoseTelemetry?.trackingState || sampled.trackingState)
      : sampled.trackingState,
  };
}

const _moveDeltaLocal = new Float32Array(3);
const _moveDeltaWorld = new Float32Array(3);

function moveInteractivePose(dx, dy, dz) {
  const sampled = poseController.sample(performance.now());
  const cur = sampled.pos;
  const maxZForward = syncSubjectCloseUpLimit();
  const man = poseController._manualPos || [0, 0, 0];
  const sensorX = cur[0] - man[0];
  const sensorY = cur[1] - man[1];
  const sensorZ = cur[2] - man[2];

  if (isNonDefaultPlacement(state.placementPose)) {
    // Camera-relative navigation when the window/3DGS is tilted, floor-flat, ceiling, or yaw-rotated
    _moveDeltaLocal[0] = Number(dx) || 0;
    _moveDeltaLocal[1] = Number(dy) || 0;
    _moveDeltaLocal[2] = -(Number(dz) || 0);
    quatRotateVec3(_moveDeltaWorld, sampled.quat, _moveDeltaLocal);
    const awPlaced = state.envId === 'calib_room'
      ? { pos: [Math.max(-3.0, Math.min(3.0, cur[0] + _moveDeltaWorld[0])), Math.max(-1.6, Math.min(2.2, cur[1] + _moveDeltaWorld[1])), Math.max(-3.0, Math.min(3.0, cur[2] + _moveDeltaWorld[2]))] }
      : clampHeadPosToRoomAirWall([cur[0] + _moveDeltaWorld[0], cur[1] + _moveDeltaWorld[1], cur[2] + _moveDeltaWorld[2]], state.envId);
    const resPlaced = setHeadPose({
      x: awPlaced.pos[0] - sensorX,
      y: awPlaced.pos[1] - sensorY,
      z: awPlaced.pos[2] - sensorZ,
    }, true);
    state.monoHomePose = sanitizeHomePose(poseController.getManualPoseSnapshot());
    saveCurrentClipSceneTuning({ immediate: false });
    if (state.placementOpen) syncRoom6DofUi(false);
    return resPlaced;
  }

  const rawDx = Number(dx) || 0;
  const rawDy = Number(dy) || 0;
  const rawDz = Number(dz) || 0;
  // Always project horizontal left/right (dx) and forward/back (dz) movement onto the viewer's current
  // horizontal facing direction so turning 90°/180° around a 360° room never scrambles left/right or forward/back!
  _moveDeltaLocal[0] = 1;
  _moveDeltaLocal[1] = 0;
  _moveDeltaLocal[2] = 0;
  quatRotateVec3(_moveDeltaWorld, sampled.quat, _moveDeltaLocal);
  let rightX = _moveDeltaWorld[0];
  let rightZ = _moveDeltaWorld[2];
  const rLen = Math.hypot(rightX, rightZ);
  if (rLen > 1e-4) {
    rightX /= rLen;
    rightZ /= rLen;
  } else {
    rightX = 1;
    rightZ = 0;
  }
  // Right-handed horizontal forward = up(0,1,0) × right(rightX,0,rightZ) -> (rightZ, 0, -rightX)
  const fwdX = rightZ;
  const fwdZ = -rightX;
  const worldDx = rightX * rawDx + fwdX * rawDz;
  const worldDz = rightZ * rawDx + fwdZ * rawDz;

  const targetX = cur[0] + worldDx;
  const targetY = cur[1] + rawDy;
  const targetZ = Math.max(-maxZForward, cur[2] + worldDz);
  const aw = state.envId === 'calib_room'
    ? { pos: [Math.max(-3.0, Math.min(3.0, targetX)), Math.max(-1.6, Math.min(2.2, targetY)), Math.max(-maxZForward, Math.min(3.0, targetZ))] }
    : clampHeadPosToRoomAirWall([targetX, targetY, targetZ], state.envId);
  // Subtract live ARKit/ARCore sensor offset so pinch/drag/slider combine cleanly with physical 6DoF tracking!
  const res = setHeadPose({
    x: aw.pos[0] - sensorX,
    y: aw.pos[1] - sensorY,
    z: aw.pos[2] - sensorZ,
  }, true);
  state.monoHomePose = sanitizeHomePose(poseController.getManualPoseSnapshot());
  saveCurrentClipSceneTuning({ immediate: false });
  if (state.placementOpen) syncRoom6DofUi(false);
  return res;
}

function setInteractiveZ(zForwardM) {
  const cur = poseController.sample(performance.now()).pos;
  const maxZForward = syncSubjectCloseUpLimit();
  const wb = getRoomWalkableBounds(state.envId);
  const minZForward = Math.min(-0.50, -(wb.maxZ || 0.80));
  const maxZFwdEff = Math.max(maxZForward, -(wb.minZ || -1.50));
  const nextZForward = Math.max(minZForward, Math.min(maxZFwdEff, Number(zForwardM) || 0));
  const man = poseController._manualPos || [0, 0, 0];
  const sensorZ = cur[2] - man[2];
  const aw = state.envId === 'calib_room'
    ? { pos: [cur[0], cur[1], -nextZForward] }
    : clampHeadPosToRoomAirWall([cur[0], cur[1], -nextZForward], state.envId);
  const res = setHeadPose({ x: man[0], y: man[1], z: aw.pos[2] - sensorZ }, true);
  state.monoHomePose = sanitizeHomePose(poseController.getManualPoseSnapshot());
  saveCurrentClipSceneTuning({ immediate: false });
  if (state.placementOpen) syncRoom6DofUi(false);
  return res;
}

function setEnvironment(rawEnvId) {
  const next = normalizeSpatialEnvId(rawEnvId);
  const changed = state.envId !== next;
  if (changed && state.clipId && !captureMode && !evalMode) {
    // Save any tuned parameters on the outgoing (clipId, envId) pair before switching scenes
    if (hasActiveClipSceneTuning()) {
      saveCurrentClipSceneTuning({ immediate: true });
    }
  }
  state.envId = next;
  pendingInitialEnvParam = '';
  if (!captureMode && !evalMode) {
    persistDualPref(LAST_ENV_STORAGE_KEY, next);
    if (changed && state._bootInitialLoadDone && !state._applyingRemoteTokenSync) {
      state._lastLocalActiveTs = Math.max(Date.now(), (Number(state._lastRemoteActiveTs) || 0) + 1, (Number(state._lastLocalActiveTs) || 0) + 1);
      persistDualPref(LAST_ACTIVE_TS_STORAGE_KEY, String(state._lastLocalActiveTs));
      if (typeof tokenPoseSync !== 'undefined' && tokenPoseSync) {
        tokenPoseSync.notifyLocalChange({ immediate: false, dirtyActive: true });
      }
    }
  }
  syncPoseTranslationGain(vrBoxUi.getCalib());
  renderer?.spatialEnv?.setDeferRoomAssetLoad?.(false);
  if (renderer) renderer.setEnvironment(next);
  avatarPlaceAccum = null;
  if (avatarPanelUi && renderer?.avatarManager) {
    avatarPanelUi.render(renderer.avatarManager.getStateSnapshot());
  }
  spatialAudio.setScene(next, getRoomMetadata(next));
  syncRoom6DofUi(true);
  if (changed && state.clipId && !captureMode && !evalMode) {
    applyClipSceneTuningForPair(state.clipId, next, { preserveExplicitPose: false, resetToSmartOnMiss: true });
  }
  syncPlacementUi();
  syncNativePlayerV2ViewConfig();
  wakeWebviewLoop();
  if (envSelect) {
    if (!Array.from(envSelect.options).some((o) => o.value === next)) {
      syncEnvCatalogUi();
    }
    envSelect.value = next;
  }
  if (state.ready) renderCurrentFrame(false);
  return next;
}

function cycleEnvironment() {
  const ids = getSpatialEnvIds();
  const idx = ids.indexOf(state.envId);
  const next = ids[(idx + 1) % ids.length];
  return setEnvironment(next);
}

async function engageVrSensors(requestedMode = null) {
  if (captureMode || evalMode || state.replayActive) return;
  const defaultTrack = (isQiyuNative && !window.__QIYU_NATIVE__?.hasPose6Dof) ? 'imu_3dof' : 'world';
  const rawMode = requestedMode || state.trackingPreference || defaultTrack;
  const desiredMode = rawMode === 'imu_3dof' ? 'imu_3dof' : 'world';
  if (poseController.hasNativePosePlugin()) {
    if (poseController.source !== 'native' || (requestedMode && poseController.nativeMode !== desiredMode)) {
      let res = await poseController.startNativeWorld({ mode: desiredMode, record: false });
      if (!res.ok && desiredMode === 'world') {
        // Automatic fallback to native gravity-fused IMU 3DoF when ARCore/ARKit/QVR is unavailable or camera blocked
        res = await poseController.startNativeImu3Dof({ record: false });
      }
      if (isQiyuNative && res?.res && typeof res.res === 'object') {
        if (typeof res.res.qvrStatus === 'string') state.diagInfo.qvrStatus = res.res.qvrStatus;
        if (typeof res.res.hasPose6Dof === 'boolean') state.diagInfo.hasPose6Dof = res.res.hasPose6Dof;
      }
      syncPoseTranslationGain(vrBoxUi.getCalib());
      updateSensorButton();
      updatePoseHud(true);
      if (res.ok) return;
    } else {
      return;
    }
  }
  if (
    /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent || '') &&
    poseController.source === 'manual' &&
    !state.replayActive
  ) {
    await poseController.startWebGyro();
    updateSensorButton();
    updatePoseHud(true);
  }
}

function ensureInteractiveNativeSensors() {
  if (captureMode || evalMode || state.replayActive || state.userDisabledMonoSensor) return;
  if (!poseController.hasNativePosePlugin()) return;
  if (poseController.source === 'native') return;
  engageVrSensors()
    .then(() => {
      if (state.nativePlayerV2Active && poseController.source === 'native' && !state.userDisabledMonoSensor) {
        clearNativeV2ManualHeadPoseOnly();
        // Preserve any mono-tuned home angle + 6DoF coordinates as additive manualOffset when sensors come online
        if (isNonZeroHomePose(state.monoHomePose)) {
          poseController.setManualPose(state.monoHomePose);
          pushNativeV2ManualOffset(poseController.getManualPoseSnapshot());
        }
      }
    })
    .catch(() => {});
}

function isNonDefaultPlacement(pose) {
  if (!pose) return false;
  return (
    Math.abs(pose.pitchDeg || 0) >= 1 ||
    Math.abs(pose.yawDeg || 0) >= 1 ||
    Math.abs(pose.rollDeg || 0) >= 1 ||
    Math.abs(pose.offsetX || 0) >= 0.01 ||
    Math.abs(pose.offsetY || 0) >= 0.01 ||
    Math.abs(pose.offsetZ || 0) >= 0.01
  );
}

function getActivePlacementBounds() {
  let r = null;
  let vb = null;
  let st = null;
  try { r = renderer; } catch (_) {}
  try { vb = vrBoxUi; } catch (_) {}
  try { st = state; } catch (_) {}
  const nativeDist = (st?.nativePlayerV2Active && Number(st._lastNativeWindowDistM) > 0.2)
    ? Number(st._lastNativeWindowDistM)
    : 0;
  const webDist = Number(r?.winMetrics?.winDistM) || 0;
  const calibDist = Number(vb?.calib?.windowDistM) || DEFAULT_VR_CALIB.windowDistM;
  const winDistM = nativeDist || (webDist >= 0.85 ? webDist : calibDist);
  const baseYOffsetM = (st?.nativePlayerV2Active && Number.isFinite(Number(st._lastNativeBaseYOffsetM)))
    ? Number(st._lastNativeBaseYOffsetM)
    : (Number(r?.winMetrics?.baseYOffsetM) || 0);
  return getRoomPlacementBounds(st?.envId || 'alpine_terrace', { winDistM, baseYOffsetM });
}

function getActiveViewerPoseForPlacement() {
  const now = performance.now();
  const sampled = poseController.sample(now);
  return resolveActiveVrGazePose(sampled, now);
}

function getSafeRenderer() {
  try {
    return renderer;
  } catch (_) {
    return null;
  }
}

function getActivePlacementTargetAvatar() {
  if (!state || state.bulletActive || state.viewMode === 'sbs' || !state.placementTarget || state.placementTarget === 'video') {
    return null;
  }
  const r = getSafeRenderer();
  const mgr = r?.avatarManager;
  if (!mgr) {
    state.placementTarget = 'video';
    return null;
  }
  const snap = mgr.getStateSnapshot();
  const hit = snap?.instances?.find((x) => x.instanceId === state.placementTarget) || null;
  if (!hit) {
    state.placementTarget = 'video';
    avatarPlaceAccum = null;
    return null;
  }
  return hit;
}

function setPlacementTarget(targetId) {
  const raw = String(targetId || 'video').trim() || 'video';
  const r = getSafeRenderer();
  if (raw === 'video' || !r?.avatarManager) {
    state.placementTarget = 'video';
  } else {
    const snap = r.avatarManager.getStateSnapshot();
    const hit = snap?.instances?.find((x) => x.instanceId === raw) || null;
    if (hit) {
      state.placementTarget = hit.instanceId;
      r.avatarManager.selectAvatar(hit.instanceId);
    } else {
      state.placementTarget = 'video';
    }
  }
  avatarPlaceAccum = null;
  dragPlaceAccum = state.dragPlaceMode ? { ...state.placementPose } : null;
  syncPlacementUi();
  return state.placementTarget;
}

function applyViewerRelativeAvatarDelta(inst, dxRight, dyUp, dzNear, { dYawDeg = 0, dScale = 0, persist = false, fromDrag = true } = {}) {
  const mgr = renderer?.avatarManager;
  if (!mgr || !inst) return null;
  const bounds = typeof mgr.getRoomBounds === 'function'
    ? mgr.getRoomBounds()
    : { minX: -2.4, maxX: 2.4, minY: -2.2, maxY: 1.4, minZ: -3.2, maxZ: 2.2, floorY: -1.8 };
  const viewer = getActiveViewerPoseForPlacement();
  // Project horizontal motion (left/right & near/far) strictly onto the floor XZ plane using viewer yaw,
  // and vertical motion (up/down) strictly along world Y, so pitched cameras NEVER float/sink standing avatars!
  const fwd = projectViewerPlaceDeltaToWorld(0, 0, -1, viewer.quat);
  let fx = fwd[0];
  let fz = fwd[2];
  let hLen = Math.hypot(fx, fz);
  let rx = 1;
  let rz = 0;
  if (hLen > 1e-4) {
    fx /= hLen;
    fz /= hLen;
    rx = -fz;
    rz = fx;
  } else {
    const right3 = projectViewerPlaceDeltaToWorld(1, 0, 0, viewer.quat);
    const rLen = Math.hypot(right3[0], right3[2]);
    if (rLen > 1e-4) {
      rx = right3[0] / rLen;
      rz = right3[2] / rLen;
      fx = rz;
      fz = -rx;
    } else {
      fx = 0;
      fz = -1;
      rx = 1;
      rz = 0;
    }
  }
  const dRight = Number(dxRight) || 0;
  const dUp = Number(dyUp) || 0;
  const dNear = Number(dzNear) || 0;
  const dWorldX = rx * dRight - fx * dNear;
  const dWorldY = dUp;
  const dWorldZ = rz * dRight - fz * dNear;
  const clampVal = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const useAccum = Boolean(fromDrag);
  const base = (useAccum && avatarPlaceAccum && avatarPlaceAccum.instanceId === inst.instanceId)
    ? avatarPlaceAccum
    : {
      instanceId: inst.instanceId,
      x: Number(inst.pos[0]) || 0,
      y: Number.isFinite(Number(inst.pos[1])) ? Number(inst.pos[1]) : bounds.floorY,
      z: Number(inst.pos[2]) || -1.78,
      yawDeg: Number(inst.yawDeg) || 0,
      scale: Number(inst.scale) || 1.0,
    };
  const nextX = clampVal(base.x + dWorldX, bounds.minX, bounds.maxX);
  const nextY = clampVal(base.y + dWorldY, bounds.minY, bounds.maxY);
  const nextZ = clampVal(base.z + dWorldZ, bounds.minZ, bounds.maxZ);
  let nextYaw = base.yawDeg + (Number(dYawDeg) || 0);
  while (nextYaw > 180) nextYaw -= 360;
  while (nextYaw < -180) nextYaw += 360;
  const nextScale = clampVal(base.scale + (Number(dScale) || 0), 0.45, 1.85);
  if (useAccum) {
    avatarPlaceAccum = {
      instanceId: inst.instanceId,
      x: nextX,
      y: nextY,
      z: nextZ,
      yawDeg: nextYaw,
      scale: nextScale,
    };
  } else {
    avatarPlaceAccum = null;
  }
  // Note: mgr.updateAvatar triggers onAvatarsChange -> syncPlacementUi() + syncNativePlayerV2Avatars() synchronously!
  _inAvatarAccumUpdate = useAccum;
  let updated = null;
  try {
    updated = mgr.updateAvatar(inst.instanceId, {
      pos: [nextX, nextY, nextZ],
      yawDeg: nextYaw,
      scale: nextScale,
    }, { persist });
  } finally {
    _inAvatarAccumUpdate = false;
  }
  if (state.ready) renderCurrentFrame(false);
  else if (renderer) renderer.renderEnvironmentPreview(state.headPos, state.headQuat);
  return updated;
}

function applyViewerRelativePlacementDelta(dxRight, dyUp, dzNear, { persist = false, fromDrag = true } = {}) {
  const targetAv = getActivePlacementTargetAvatar();
  if (targetAv) {
    return applyViewerRelativeAvatarDelta(targetAv, dxRight, dyUp, dzNear, { persist, fromDrag });
  }
  const bounds = getActivePlacementBounds();
  const viewer = getActiveViewerPoseForPlacement();
  projectViewerPlaceDeltaToWorld(dxRight, dyUp, dzNear, viewer.quat, _placeDeltaWorldScratch);
  const base = (fromDrag && dragPlaceAccum) ? dragPlaceAccum : { ...state.placementPose };
  const clampVal = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const nextX = clampVal((Number(base.offsetX) || 0) + _placeDeltaWorldScratch[0], bounds.minX, bounds.maxX);
  const nextY = clampVal((Number(base.offsetY) || 0) + _placeDeltaWorldScratch[1], bounds.minY, bounds.maxY);
  const nextZ = clampVal((Number(base.offsetZ) || 0) + _placeDeltaWorldScratch[2], bounds.minZ, bounds.maxZ);
  if (fromDrag) {
    if (!dragPlaceAccum) dragPlaceAccum = { ...state.placementPose };
    dragPlaceAccum.offsetX = nextX;
    dragPlaceAccum.offsetY = nextY;
    dragPlaceAccum.offsetZ = nextZ;
  }
  return applyPlacementPose(
    {
      preset: 'custom',
      offsetX: nextX,
      offsetY: nextY,
      offsetZ: nextZ,
    },
    { persist, alignManualView: false, toast: false, fromDrag }
  );
}

function bringPlacementInFrontOfViewer({ persist = true } = {}) {
  const targetAv = getActivePlacementTargetAvatar();
  if (targetAv && renderer?.avatarManager) {
    const mgr = renderer.avatarManager;
    const bounds = typeof mgr.getRoomBounds === 'function'
      ? mgr.getRoomBounds()
      : { minX: -2.4, maxX: 2.4, minY: -2.2, maxY: 1.4, minZ: -3.2, maxZ: 2.2, floorY: -1.8 };
    const viewer = getActiveViewerPoseForPlacement();
    const fwd = projectViewerPlaceDeltaToWorld(0, 0, -1, viewer.quat);
    const hLen = Math.hypot(fwd[0], fwd[2]);
    const fx = hLen > 1e-4 ? fwd[0] / hLen : 0;
    const fz = hLen > 1e-4 ? fwd[2] / hLen : -1;
    const hx = Number(viewer.pos?.[0]) || 0;
    const hz = Number(viewer.pos?.[2]) || 0;
    const dist = 1.65;
    const tx = Math.max(bounds.minX, Math.min(bounds.maxX, hx + fx * dist));
    const tz = Math.max(bounds.minZ, Math.min(bounds.maxZ, hz + fz * dist));
    // Face back toward viewer (avatar front is +Z at yaw=0)
    const yawDeg = Math.round((Math.atan2(-fx, -fz) * 180) / Math.PI);
    avatarPlaceAccum = null;
    const res = mgr.updateAvatar(targetAv.instanceId, {
      pos: [tx, bounds.floorY, tz],
      yawDeg,
    }, { persist });
    if (state.ready) renderCurrentFrame(false);
    else if (renderer) renderer.renderEnvironmentPreview(state.headPos, state.headQuat);
    return res;
  }
  const bounds = getActivePlacementBounds();
  const viewer = getActiveViewerPoseForPlacement();
  const nextPose = computeInFrontOfViewerPlacement({
    headPos: viewer.pos,
    headQuat: viewer.quat,
    envId: state?.envId || 'alpine_terrace',
    winDistM: bounds.winDistM,
    baseYOffsetM: bounds.baseYOffsetM,
  });
  return applyPlacementPose(nextPose, { persist, alignManualView: false, toast: false, fromDrag: false });
}

function resetActivePlacementTarget({ persist = true, alignManualView = false, toast = false } = {}) {
  const targetAv = getActivePlacementTargetAvatar();
  if (targetAv && renderer?.avatarManager) {
    avatarPlaceAccum = null;
    const res = typeof renderer.avatarManager.resetAvatarPlacement === 'function'
      ? renderer.avatarManager.resetAvatarPlacement(targetAv.instanceId)
      : renderer.avatarManager.updateAvatar(targetAv.instanceId, { scale: 1.0 });
    if (state.ready) renderCurrentFrame(false);
    else if (renderer) renderer.renderEnvironmentPreview(state.headPos, state.headQuat);
    return res;
  }
  return resetPlacementPose({ persist, alignManualView, toast });
}

function alignManualCameraToPlacement() {
  if (poseController.source !== 'manual') return;
  const p = state.placementPose;
  if (!isNonDefaultPlacement(p)) {
    setHeadPose({ x: 0, y: 0, z: 0, yawDeg: 0, pitchDeg: 0, rollDeg: 0 }, true);
    return;
  }
  const wt = renderer
    ? (typeof renderer.getActiveTargetWorldTransform === 'function'
      ? renderer.getActiveTargetWorldTransform()
      : renderer.getWindowWorldTransform())
    : null;
  const cx = wt?.center?.[0] ?? (p.offsetX || 0);
  const cy = wt?.center?.[1] ?? (p.offsetY || 0);
  const cz = wt?.center?.[2] ?? (-(vrBoxUi.calib.windowDistM || DEFAULT_VR_CALIB.windowDistM) + (p.offsetZ || 0));
  const nx = wt?.normal?.[0] ?? 0;
  const ny = wt?.normal?.[1] ?? 0;
  const nz = wt?.normal?.[2] ?? 1;
  const ux = wt?.up?.[0] ?? 0;
  const uy = wt?.up?.[1] ?? 1;
  const uz = wt?.up?.[2] ?? 0;
  const dist = 0.96;
  // When placed steeply on the floor (+Y normal) or overhead (-Y normal), step slightly back along
  // the rotated target's own up axis (-sign(ny) * up) so looking at the target stays 100% upright
  // at ANY horizontal yaw (e.g., pitch=-90°, yaw=+90°) with zero sideways twist!
  const steepHoriz = Math.abs(ny) > 0.72;
  const pullSign = steepHoriz ? -Math.sign(ny) : 0.0;
  const pullAmt = steepHoriz ? 0.18 : 0.0;
  const pullX = pullSign * ux * pullAmt;
  const pullZ = pullSign * uz * pullAmt;
  const aw = clampHeadPosToRoomAirWall([cx + nx * dist + pullX, cy + ny * dist, cz + nz * dist + pullZ], state.envId);
  const camX = aw.pos[0];
  const camY = aw.pos[1];
  const camZ = aw.pos[2];
  const dx = cx - camX;
  const dy = cy - camY;
  const dz = cz - camZ;
  const horiz = Math.max(1e-4, Math.hypot(dx, dz));
  const yawDeg = (Math.atan2(-dx, -dz) * 180) / Math.PI;
  const pitchDeg = Math.max(-80, Math.min(80, (Math.atan2(dy, horiz) * 180) / Math.PI));
  setHeadPose({ x: camX, y: camY, z: camZ, yawDeg, pitchDeg, rollDeg: 0 }, true);
}

function renderPlacementTargetChips(containerEl, instances, activeTarget) {
  if (!containerEl) return;
  const show = !state.bulletActive && Array.isArray(instances) && instances.length > 0;
  containerEl.hidden = !show;
  if (!show) return;
  containerEl.innerHTML = '';
  const targets = [
    { id: 'video', label: '🎬 空间视频' },
    ...instances.map((inst) => ({ id: inst.instanceId, label: `🧑 ${inst.label}` })),
  ];
  for (const t of targets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pill-btn place-target-btn${activeTarget === t.id ? ' is-active' : ''}`;
    btn.dataset.placeTarget = t.id;
    btn.setAttribute('aria-pressed', activeTarget === t.id ? 'true' : 'false');
    btn.textContent = t.label;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      setPlacementTarget(t.id);
    });
    containerEl.appendChild(btn);
  }
}

function syncPlacementUi() {
  const p = state.placementPose;
  const bounds = getActivePlacementBounds();
  const curPosture = getActivePostureMode();
  const postureLabel = POSTURE_LABELS[curPosture] || '正坐';
  const safeR = getSafeRenderer();
  const avSnap = safeR?.avatarManager?.getStateSnapshot?.() || null;
  const avInstances = Array.isArray(avSnap?.instances) ? avSnap.instances : [];
  const targetAv = getActivePlacementTargetAvatar();
  const isAvatarTarget = Boolean(targetAv);
  const activeTargetId = isAvatarTarget ? targetAv.instanceId : 'video';

  // Rebuild target switcher pills ONLY when target list or active target changes (never mid-click during sliders!)
  const targetSig = `${state.bulletActive ? 'bt' : 'std'}|${activeTargetId}|${avInstances.map((x) => `${x.instanceId}:${x.label}`).join(',')}`;
  if (targetSig !== _lastPlaceTargetSig) {
    _lastPlaceTargetSig = targetSig;
    renderPlacementTargetChips(dragPlaceTargetRowEl, avInstances, activeTargetId);
    renderPlacementTargetChips(placementTargetRowEl, avInstances, activeTargetId);
  }

  const setSlider = (id, valId, val, text, minV = null, maxV = null) => {
    const el = document.getElementById(id);
    const vEl = document.getElementById(valId);
    if (el) {
      if (Number.isFinite(minV)) el.min = String(+minV.toFixed(2));
      if (Number.isFinite(maxV)) el.max = String(+maxV.toFixed(2));
      el.value = String(val);
    }
    if (vEl) vEl.textContent = text;
  };
  const pitchRowEl = document.getElementById('place-pitch-row');
  const rollRowEl = document.getElementById('place-roll-row');
  const scaleRowEl = document.getElementById('place-scale-row');
  if (isAvatarTarget) {
    const avBounds = safeR?.avatarManager?.getRoomBounds?.() || { minX: -2.4, maxX: 2.4, minY: -2.2, maxY: 1.4, minZ: -3.2, maxZ: 2.2 };
    if (pitchRowEl) pitchRowEl.hidden = true;
    if (rollRowEl) rollRowEl.hidden = true;
    if (scaleRowEl) scaleRowEl.hidden = false;
    setSlider('place-yaw', 'place-yaw-val', Math.round(targetAv.yawDeg), `${Math.round(targetAv.yawDeg)}°`);
    setSlider('place-y', 'place-y-val', targetAv.pos[1], `${targetAv.pos[1].toFixed(2)} m`, avBounds.minY, avBounds.maxY);
    setSlider('place-x', 'place-x-val', targetAv.pos[0], `${targetAv.pos[0].toFixed(2)} m`, avBounds.minX, avBounds.maxX);
    setSlider('place-z', 'place-z-val', targetAv.pos[2], `${targetAv.pos[2].toFixed(2)} m`, avBounds.minZ, avBounds.maxZ);
    setSlider('place-scale', 'place-scale-val', targetAv.scale, `${targetAv.scale.toFixed(2)}×`, 0.45, 1.85);
  } else {
    if (pitchRowEl) pitchRowEl.hidden = false;
    if (rollRowEl) rollRowEl.hidden = false;
    if (scaleRowEl) scaleRowEl.hidden = true;
    setSlider('place-pitch', 'place-pitch-val', p.pitchDeg, `${p.pitchDeg}°`);
    setSlider('place-yaw', 'place-yaw-val', p.yawDeg, `${p.yawDeg}°`);
    setSlider('place-roll', 'place-roll-val', p.rollDeg, `${p.rollDeg}°`);
    setSlider('place-y', 'place-y-val', p.offsetY, `${p.offsetY.toFixed(2)} m`, bounds.minY, bounds.maxY);
    setSlider('place-x', 'place-x-val', p.offsetX, `${p.offsetX.toFixed(2)} m`, bounds.minX, bounds.maxX);
    setSlider('place-z', 'place-z-val', p.offsetZ, `${p.offsetZ.toFixed(2)} m`, bounds.minZ, bounds.maxZ);
  }

  if (btnDragPlaceScaleDown) btnDragPlaceScaleDown.hidden = !isAvatarTarget;
  if (btnDragPlaceScaleUp) btnDragPlaceScaleUp.hidden = !isAvatarTarget;
  if (btnDragPlaceReset) btnDragPlaceReset.textContent = isAvatarTarget ? '↺ 复位落地' : '↺ 竖立';
  const btnModalReset = document.getElementById('btn-placement-reset');
  if (btnModalReset) btnModalReset.textContent = isAvatarTarget ? '↺ 数字人复位落地' : '↺ 本体位恢复竖立';

  const nonDefault = isNonDefaultPlacement(p);
  if (btnPlacement) {
    btnPlacement.classList.toggle('is-active', nonDefault);
    btnPlacement.textContent = nonDefault ? `📐 ${p.pitchDeg}°` : '📐 摆角';
  }
  if (btnViewExp) {
    btnViewExp.classList.toggle('is-active', Boolean(state.placementOpen || nonDefault || curPosture !== 'upright'));
    btnViewExp.setAttribute('aria-pressed', state.placementOpen ? 'true' : 'false');
  }
  if (btnBulletPlacement) {
    btnBulletPlacement.classList.toggle('is-active', Boolean(state.placementOpen || nonDefault || curPosture !== 'upright'));
    btnBulletPlacement.textContent = '✦观影';
  }
  if (btnDragPlace) {
    btnDragPlace.classList.toggle('is-active', Boolean(state.dragPlaceMode));
    btnDragPlace.setAttribute('aria-pressed', state.dragPlaceMode ? 'true' : 'false');
  }
  if (btnBulletDragPlace) {
    btnBulletDragPlace.classList.toggle('is-active', Boolean(state.dragPlaceMode));
    btnBulletDragPlace.setAttribute('aria-pressed', state.dragPlaceMode ? 'true' : 'false');
  }
  for (const btn of Array.from(document.querySelectorAll('.placement-preset-btn'))) {
    btn.hidden = isAvatarTarget && btn.closest('#placement-modal') !== null;
    btn.classList.toggle('is-active', !isAvatarTarget && btn.dataset.placementPreset === p.preset);
  }
  const memEl = document.getElementById('placement-memory-status');
  if (memEl) {
    if (isAvatarTarget) {
      memEl.textContent = `当前摆位对象：${targetAv.label} · 位置 (${targetAv.pos[0].toFixed(2)}, ${targetAv.pos[1].toFixed(2)}, ${targetAv.pos[2].toFixed(2)})m · 偏转 ${Math.round(targetAv.yawDeg)}° · 比例 ${targetAv.scale.toFixed(2)}×（按房间自动记忆）`;
    } else {
      memEl.textContent = nonDefault
        ? `已记忆到「${postureLabel}」：俯仰 ${p.pitchDeg}° · 偏转 ${p.yawDeg}° · 横滚 ${p.rollDeg}° · 位置 (${p.offsetX.toFixed(2)}, ${p.offsetY.toFixed(2)}, ${p.offsetZ.toFixed(2)})m`
        : `已记忆到「${postureLabel}」：默认竖立（0°）· 单眼可拖拽摆放并按体位自动记忆`;
    }
  }
  if (dragPlaceLabelEl && state.dragPlaceMode) {
    if (isAvatarTarget) {
      dragPlaceLabelEl.textContent = `✋「${targetAv.label}」摆位中 · (${targetAv.pos[0].toFixed(2)}, ${targetAv.pos[1].toFixed(2)}, ${targetAv.pos[2].toFixed(2)})m · 偏转 ${Math.round(targetAv.yawDeg)}° · ${targetAv.scale.toFixed(2)}×`;
    } else {
      dragPlaceLabelEl.textContent = `✋「${postureLabel}」摆位中 · 俯仰 ${p.pitchDeg}° 偏转 ${p.yawDeg}° · 单指转角 / 双指移位`;
    }
  }
  syncDragPlaceBannerTop();
  syncRoom6DofUi(false);
}

function syncDragPlaceBannerTop() {
  if (!dragPlaceBannerEl || !state.dragPlaceMode || dragPlaceBannerEl.hidden) return;
  const topBarEl = document.querySelector('.top-bar');
  if (!topBarEl || document.body.classList.contains('is-hud-hidden')) {
    dragPlaceBannerEl.style.top = '';
    return;
  }
  const rect = topBarEl.getBoundingClientRect();
  if (rect && rect.height > 0) {
    dragPlaceBannerEl.style.top = `${Math.ceil(rect.bottom + 6)}px`;
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('resize', () => syncDragPlaceBannerTop(), { passive: true });
}

function toggleMonoMoreMenu(open) {
  const next = open === undefined ? !state.monoMoreOpen : Boolean(open);
  state.monoMoreOpen = next && state.viewMode !== 'sbs' && !captureMode;
  if (monoMoreMenuEl) monoMoreMenuEl.hidden = !state.monoMoreOpen;
  if (btnMonoMore) {
    btnMonoMore.classList.toggle('is-active', state.monoMoreOpen);
    btnMonoMore.setAttribute('aria-expanded', state.monoMoreOpen ? 'true' : 'false');
  }
  if (state.monoMoreOpen) {
    if (state.placementOpen) togglePlacementModal(false);
    if (state.dragPlaceMode) setDragPlaceMode(false);
  }
  return state.monoMoreOpen;
}

function toggleBulletMoreMenu(open) {
  const next = open === undefined ? !state.bulletMoreOpen : Boolean(open);
  state.bulletMoreOpen = next && state.bulletActive && state.viewMode !== 'sbs' && !captureMode;
  if (bulletMoreMenuEl) bulletMoreMenuEl.hidden = !state.bulletMoreOpen;
  if (btnBulletMore) {
    btnBulletMore.classList.toggle('is-active', state.bulletMoreOpen);
    btnBulletMore.setAttribute('aria-expanded', state.bulletMoreOpen ? 'true' : 'false');
  }
  if (state.bulletMoreOpen) {
    if (state.placementOpen) togglePlacementModal(false);
    if (state.dragPlaceMode) setDragPlaceMode(false);
  }
  return state.bulletMoreOpen;
}

function flushPlacementPersist() {
  if (dragPlacePersistTimer) {
    clearTimeout(dragPlacePersistTimer);
    dragPlacePersistTimer = 0;
  }
  if (captureMode || !state || !state.placementPose) return;
  const curPosture = getActivePostureMode();
  if (!state.placementByPosture || typeof state.placementByPosture !== 'object') {
    state.placementByPosture = {};
  }
  state.placementByPosture[curPosture] = state.placementPose;
  persistDualPref(PLACEMENT_BY_POSTURE_STORAGE_KEY, JSON.stringify(state.placementByPosture));
  persistDualPref(PLACEMENT_STORAGE_KEY, JSON.stringify(state.placementPose));
  saveCurrentClipSceneTuning({ immediate: true });
}

function schedulePlacementPersist() {
  if (captureMode || dragPlacePersistTimer) return;
  dragPlacePersistTimer = window.setTimeout(() => {
    dragPlacePersistTimer = 0;
    flushPlacementPersist();
  }, 160);
}

function setDragPlaceMode(enabled) {
  const next = Boolean(enabled) && state.viewMode !== 'sbs' && !captureMode;
  if (!next && state.dragPlaceMode) {
    flushPlacementPersist();
    renderer?.avatarManager?.flushPersist?.();
  }
  state.dragPlaceMode = next;
  dragPlaceAccum = next ? { ...state.placementPose } : null;
  avatarPlaceAccum = null;
  if (renderer && typeof renderer.setDragPlaceActive === 'function') {
    renderer.setDragPlaceActive(next);
  }
  if (next) {
    if (state.placementOpen) togglePlacementModal(false);
    if (state.monoMoreOpen) toggleMonoMoreMenu(false);
    if (state.bulletMoreOpen) toggleBulletMoreMenu(false);
    setHudHidden(false);
  }
  if (dragPlaceBannerEl) {
    dragPlaceBannerEl.hidden = !next;
  }
  document.body.classList.toggle('is-drag-placing', next);
  syncPlacementUi();
  if (state.ready) renderCurrentFrame(false);
  return next;
}

function syncTouchSheetUi() {
  if (!vrTouchSheetEl) return;
  const curTrack = poseController.source === 'native' ? poseController.nativeMode : state.trackingPreference;
  for (const btn of Array.from(vrTouchSheetEl.querySelectorAll('.vts-track-btn'))) {
    btn.classList.toggle('is-active', !state.replayActive && btn.dataset.vtsTrack === curTrack);
  }
  const repBtn = document.getElementById('btn-vts-replay');
  if (repBtn) repBtn.classList.toggle('is-active', Boolean(state.replayActive));
  const btBtn = document.getElementById('btn-vts-bullet');
  if (btBtn) btBtn.classList.toggle('is-active', Boolean(state.bulletActive));
  const immBtn = document.getElementById('btn-vts-immersive');
  if (immBtn) immBtn.classList.toggle('is-active', Boolean(state.immersiveTheater));
  updateHdrUi();
  syncPlacementUi();
}

function togglePlacementModal(open) {
  if (state.viewMode === 'sbs' && open && !vrBoxUi.touchPanelOpen) {
    vrBoxUi.openPanel('playback');
    return;
  }
  state.placementOpen = Boolean(open);
  if (placementModalEl) placementModalEl.hidden = !state.placementOpen;
  if (state.placementOpen) {
    if (state.monoMoreOpen) toggleMonoMoreMenu(false);
    if (state.bulletMoreOpen) toggleBulletMoreMenu(false);
    if (state.dragPlaceMode) setDragPlaceMode(false);
    if (vrBoxUi.calibOpen) vrBoxUi.toggleCalibModal(false);
    if (vrBoxUi.serverOpen) vrBoxUi.toggleServerModal(false);
    syncHdrTuningUi();
    syncPlacementUi();
    syncTokenSyncUi();
  } else {
    if (hdrTuneModalEl && hdrTuneModalEl.tagName === 'DETAILS' && hdrTuneModalEl.open) {
      hdrTuneModalEl.open = false;
    }
    if (state.hdrTuneOpen) {
      state.hdrTuneOpen = false;
      syncNativeScreenBrightness();
    }
    syncPlacementUi();
  }
}

function applyPlacementPose(partial, { persist = true, alignManualView = false, toast = false, fromDrag = false } = {}) {
  const clean = sanitizePlacementPose(
    { ...state.placementPose, ...(partial || {}) },
    state.placementPose,
    getActivePlacementBounds()
  );
  const curPosture = getActivePostureMode();
  state.placementPose = clean;
  if (!fromDrag) {
    dragPlaceAccum = state.dragPlaceMode ? { ...clean } : null;
  }
  if (!state.placementByPosture || typeof state.placementByPosture !== 'object') {
    state.placementByPosture = {};
  }
  state.placementByPosture[curPosture] = clean;
  if (renderer) {
    renderer.setPlacementPose(clean);
  }
  syncNativePlayerV2ViewConfig();
  if (persist && !captureMode) {
    flushPlacementPersist();
  }
  syncPlacementUi();
  if (alignManualView && poseController.source === 'manual' && !captureMode) {
    alignManualCameraToPlacement();
  } else if (state.ready) {
    renderCurrentFrame(false);
  }
  if (toast && state.viewMode === 'sbs') {
    const presetObj = PLACEMENT_PRESETS.find((pr) => pr.id === clean.preset);
    const label = presetObj ? presetObj.label : `俯仰 ${clean.pitchDeg}° 偏转 ${clean.yawDeg}°`;
    vrBoxUi.showToast(`已记忆到「${POSTURE_LABELS[curPosture] || curPosture}」：${label}`, 1600);
  }
  return { ...state.placementPose };
}

function applyPlacementPreset(presetId, { persist = true, alignManualView = false, toast = false } = {}) {
  const found = PLACEMENT_PRESETS.find((pr) => pr.id === presetId);
  if (!found) return null;
  return applyPlacementPose({ ...found.pose }, { persist, alignManualView, toast });
}

function resetPlacementPose({ persist = true, alignManualView = false, toast = false } = {}) {
  return applyPlacementPose({ ...DEFAULT_PLACEMENT_POSE }, { persist, alignManualView, toast });
}

const VR_ALIGN_BAD_TRACKING_RE = /limited|paused|not_?available|stopped|initiali[sz]ing|relocaliz/i;

function handleBackRequest() {
  if (captureMode) return false;
  if (state.viewMode === 'sbs') {
    if (vrBoxUi.touchPanelOpen) { vrBoxUi.toggleTouchPanel(false); return true; }
    if (vrBoxUi.activePanel) { vrBoxUi.closePanel(); return true; }
    if (vrBoxUi._dockVisible) { vrBoxUi.hideDock(); return true; }
    if (!isQiyuNative) setViewMode('mono').catch(() => {});
    return true;
  }
  if (state.dragPlaceMode) { setDragPlaceMode(false); return true; }
  if (state.monoMoreOpen) { toggleMonoMoreMenu(false); return true; }
  if (state.bulletMoreOpen) { toggleBulletMoreMenu(false); return true; }
  if (state.placementOpen) { togglePlacementModal(false); return true; }
  if (state.hdrTuneOpen) { toggleHdrTuneModal(false); return true; }
  if (vrBoxUi.calibOpen) { vrBoxUi.toggleCalibModal(false); return true; }
  if (vrBoxUi.serverOpen) { vrBoxUi.toggleServerModal(false); return true; }
  return false;
}
if (typeof window !== 'undefined') window.__micro6dofHandleBack = handleBackRequest;

function maybeShowVrMenuHint() {
  // Keep VR playback quiet: no unsolicited floating text hint banners.
  state._vrMenuHintDone = true;
}

function updateVrAssist(nowMs, sampled) {
  vrRemoteInput.pollGamepads(nowMs);
  maybeShowVrMenuHint(nowMs);
  vrStatusNotices.update(nowMs, { videoDriven: !state.nativeHdrMetalActive && !state.bulletActive });
  maybeAutoAlignVr(nowMs, sampled);
}

function maybeAutoAlignVr(nowMs, sampled) {
  if (captureMode || state.viewMode !== 'sbs' || state._vrAutoAlignPending || !sampled) return;
  const tracking = sampled.source !== 'manual' && !state.replayActive && !VR_ALIGN_BAD_TRACKING_RE.test(String(sampled.trackingState || ''));
  const uiBusy = Boolean(vrBoxUi.activePanel || vrBoxUi._dockVisible || vrBoxUi.touchPanelOpen);
  const res = vrAutoAlign.update(nowMs, sampled.pos, sampled.quat, { tracking, uiBusy });
  if (!res) return;
  // Pass lieDown: true ONLY when lying flat was detected while in upright/supine posture;
  // never clobber an explicit side_left / side_right / match posture into supine!
  state._vrAutoAlignPending = true;
  setTimeout(() => {
    state._vrAutoAlignPending = false;
    if (state.viewMode !== 'sbs') return;
    const curPosture = poseController.getPostureMode();
    const allowAutoSupine = curPosture === 'upright' || curPosture === 'supine';
    const useLieDown = Boolean(res.lieDown && allowAutoSupine);
    recenterAll({ lieDown: useLieDown ? true : null });
  }, 0);
}

async function setViewMode(mode) {
  let next = mode === 'sbs' || mode === 'stereo' ? 'sbs' : 'mono';
  if (isQiyuNative && next === 'mono') {
    vrBoxUi.showToast('奇遇一体机已锁定 VR 模式');
    return 'sbs';
  }
  const seq = ++state._setViewModeSeq;
  state.viewMode = next;
  if (next === 'sbs') {
    if (state.dragPlaceMode) setDragPlaceMode(false);
    if (state.monoMoreOpen) toggleMonoMoreMenu(false);
    if (state.bulletMoreOpen) toggleBulletMoreMenu(false);
    if (avatarPanelUi && avatarPanelUi.isOpen()) avatarPanelUi.setOpen(false);
  }
  setHudHidden(false);
  syncPoseTranslationGain(vrBoxUi.getCalib());
  if (renderer) renderer.setViewMode(next);
  syncNativeV2VrOverlayClass();
  // Preserve mono-tuned angle + 6DoF coordinates + placement when entering VR SBS (Item #2)!
  // Clear only absolute manualHeadPose lock so ARKit/IMU 6DoF layers seamlessly on top of monoHomePose!
  const preservedHomePose = sanitizeHomePose(state.monoHomePose);
  if (next === 'sbs') {
    if (hasActiveClipSceneTuning()) {
      saveCurrentClipSceneTuning({ immediate: true });
    }
    poseController.setManualPose(preservedHomePose);
    clearNativeV2ManualHeadPoseOnly();
    pushNativeV2ManualOffset(preservedHomePose);
  }
  poseController?.setDirectNativeConsumerActive?.(Boolean(state.nativePlayerV2Active));
  syncNativePlayerV2ViewConfig();
  syncNativePlayerV2Avatars();
  wakeWebviewLoop();
  updateVrButton();

  if (next === 'sbs') {
    await vrBoxUi.enterVr({ captureMode });
    if (seq !== state._setViewModeSeq || state.viewMode !== 'sbs') return state.viewMode;
    if (!captureMode && vrAutoAlign.enabled) vrAutoAlign.arm(performance.now(), 'enter');
    state._vrPutOnHintShown = false;
    state._vrEnteredAtMs = performance.now();
    state._vrMenuHintDone = true;
    if (renderer && poseController.displayMetrics) {
      renderer.setDisplayMetrics(poseController.displayMetrics);
    }
    const wasManual = poseController.source === 'manual';
    await engageVrSensors();
    if (seq !== state._setViewModeSeq || state.viewMode !== 'sbs') {
      if (wasManual && poseController.source !== 'manual') {
        if (poseController.source === 'native' && state.userDisabledMonoSensor) {
          await poseController.stopNative().catch(() => {});
        } else if (poseController.source === 'web_gyro') {
          poseController.stopWebGyro();
        }
        updateSensorButton();
        updatePoseHud(true);
      }
      return state.viewMode;
    }
    if (wasManual && poseController.source !== 'manual') {
      state._sensorsAutoEngagedBySbs = true;
    }
    // Re-anchor live ARKit/IMU origin on VR entry while strictly preserving Mono-tuned home angle + 6DoF coords!
    // Prevents inheriting phone-lifting hand motion when placing the iPhone into the VR headset.
    poseController.recenter({ preserveManualOffset: true });
    poseController.setManualPose(preservedHomePose);
    clearNativeV2ManualHeadPoseOnly();
    pushNativeResetTracking(
      'enter_vr',
      poseController.nativeMode || state.trackingPreference || 'world',
      getActivePostureMode(),
      { isolateEval: false, preserveManualOffset: true }
    );
    pushNativeV2ManualOffset(preservedHomePose);
  } else {
    await vrBoxUi.exitVr();
    if (seq !== state._setViewModeSeq || state.viewMode !== 'mono') return state.viewMode;
    vrAutoAlign.disarm();
    syncScreenWakeLock();
    if (state._sensorsAutoEngagedBySbs || poseController.source !== 'manual') {
      const shouldStopAuto = Boolean(state._sensorsAutoEngagedBySbs);
      state._sensorsAutoEngagedBySbs = false;
      if (shouldStopAuto) {
        if (poseController.source === 'native' && state.userDisabledMonoSensor) {
          await poseController.stopNative().catch(() => {});
        } else if (poseController.source === 'web_gyro') {
          poseController.stopWebGyro();
        }
      }
      updateSensorButton();
      updatePoseHud(true);
    }
    if (seq !== state._setViewModeSeq || state.viewMode !== 'mono') return state.viewMode;
    poseController.setManualPose(preservedHomePose);
    pushNativeV2InteractivePose(poseController.getManualPoseSnapshot());
  }
  syncNativeV2VrOverlayClass();
  syncNativeScreenBrightness();
  syncScreenWakeLock();
  syncNativePlayerV2ViewConfig();
  if (state.ready) renderCurrentFrame(false);
  await syncImmersiveMedia();
  return state.viewMode;
}

async function toggleSensorTracking() {
  if (state.replayActive) {
    poseController.stopReplayTrace();
    state.replayActive = false;
    updateReplayButton();
  }
  if (poseController.source === 'native') {
    const keepHome = sanitizeHomePose(state.monoHomePose);
    state.userDisabledMonoSensor = true;
    await poseController.stopNative();
    poseController.setManualPose(keepHome);
    pushNativeV2ManualHeadPose(poseController.getManualPoseSnapshot(), { manualOffset: { clear: true } });
    updateSensorButton();
    updatePoseHud(true);
    return { active: false, source: poseController.source };
  }
  if (poseController.source === 'web_gyro') {
    const keepHome = sanitizeHomePose(state.monoHomePose);
    state.userDisabledMonoSensor = true;
    poseController.stopWebGyro();
    poseController.setManualPose(keepHome);
    pushNativeV2ManualHeadPose(poseController.getManualPoseSnapshot(), { manualOffset: { clear: true } });
    updateSensorButton();
    updatePoseHud(true);
    return { active: false, source: poseController.source };
  }
  state.userDisabledMonoSensor = false;
  clearNativeV2ManualHeadPoseOnly();
  const preservedOnSensor = sanitizeHomePose(state.monoHomePose);
  if (poseController.hasNativePosePlugin()) {
    let res = await poseController.startNativeWorld({ record: false });
    if (!res.ok) {
      res = await poseController.startNativeImu3Dof({ record: false });
    }
    syncPoseTranslationGain(vrBoxUi.getCalib());
    pushNativeResetTracking(
      'sensor_on',
      poseController.nativeMode || state.trackingPreference || 'world',
      getActivePostureMode(),
      { isolateEval: false, preserveManualOffset: true }
    );
    if (isNonZeroHomePose(preservedOnSensor)) {
      poseController.setManualPose(preservedOnSensor);
      pushNativeV2ManualOffset(preservedOnSensor);
    }
    updateSensorButton();
    updatePoseHud(true);
    if (res.ok) return { active: true, source: 'native', mode: poseController.nativeMode };
  }
  const gRes = await poseController.startWebGyro();
  updateSensorButton();
  updatePoseHud(true);
  return { active: Boolean(gRes.ok), source: poseController.source, reason: gRes.reason || null };
}

function toggleReplayDemo() {
  if (state.replayActive) {
    poseController.stopReplayTrace();
    state.replayActive = false;
    if (state.nativePlayerV2Active) {
      clearNativeV2ManualPoses();
      pushNativeResetTracking(
        'replay_stop',
        null,
        getActivePostureMode(),
        { isolateEval: false }
      );
    }
  } else {
    if (state.nativePlayerV2Active) {
      clearNativeV2ManualPoses();
    }
    poseController.startReplayTrace('semicircle_6dof', { loop: true });
    state.replayActive = true;
  }
  updateReplayButton();
  updatePoseHud(true);
  if (state.ready) renderCurrentFrame(false);
  wakeWebviewLoop();
  return state.replayActive;
}

function recenterAll({
  lieDown = null,
  postureMode = null,
  anchorYawRad = null,
  anchorPitchRad = null,
  preserveHomeAnchor = true,
} = {}) {
  const prevPosture = poseController.getPostureMode();
  const homeSnap = preserveHomeAnchor ? sanitizeHomePose(state.monoHomePose) : { ...DEFAULT_HOME_POSE };
  if (!preserveHomeAnchor) {
    state.monoHomePose = { ...DEFAULT_HOME_POSE };
  }
  poseController.recenter({
    lieDown: lieDown === null || lieDown === undefined ? null : Boolean(lieDown),
    postureMode: postureMode || null,
    anchorYawRad: Number.isFinite(anchorYawRad) ? anchorYawRad : null,
    anchorPitchRad: Number.isFinite(anchorPitchRad) ? anchorPitchRad : null,
    preserveManualOffset: preserveHomeAnchor,
  });
  // Snap manual pose strictly to the user's tuned monoHomePose anchor (returns to tuned angle+coords in VR/Mono!)
  poseController.setManualPose(homeSnap);
  const nextPosture = poseController.getPostureMode();
  if (nextPosture !== prevPosture) {
    restorePlacementForPosture(nextPosture);
  }
  syncPostureModeUi(nextPosture);
  if (postureMode || lieDown !== null) {
    persistDualPref(POSTURE_MODE_STORAGE_KEY, nextPosture);
  }
  vrBoxUi.onRecenter();
  vrAutoAlign.onRecenter();
  if (preserveHomeAnchor) {
    clearNativeV2ManualHeadPoseOnly();
    pushNativeResetTracking('recenter', null, nextPosture, { preserveManualOffset: true });
    pushNativeV2InteractivePose(homeSnap);
  } else {
    clearNativeV2ManualPoses();
    pushNativeResetTracking('recenter', null, nextPosture, { preserveManualOffset: false });
  }
  const sampledNow = poseController.sample(performance.now());
  state.physPose.dxM = sampledNow.pos[0];
  state.physPose.dyM = sampledNow.pos[1];
  state.physPose.dzM = -sampledNow.pos[2];
  state.headPos[0] = sampledNow.pos[0];
  state.headPos[1] = sampledNow.pos[1];
  state.headPos[2] = sampledNow.pos[2];
  state.headQuat[0] = sampledNow.quat[0];
  state.headQuat[1] = sampledNow.quat[1];
  state.headQuat[2] = sampledNow.quat[2];
  state.headQuat[3] = sampledNow.quat[3];
  if (state.nativePoseTelemetry) {
    state.nativePoseTelemetry = {
      ...state.nativePoseTelemetry,
      headPos: [sampledNow.pos[0], sampledNow.pos[1], sampledNow.pos[2]],
      headQuat: [sampledNow.quat[0], sampledNow.quat[1], sampledNow.quat[2], sampledNow.quat[3]],
      ts: performance.now(),
    };
  }
  if (state.bulletActive && renderer) {
    renderer.resetBulletTimeTransform();
  }
  syncNativePlayerV2ViewConfig();
  if (!captureMode && poseController.source === 'manual' && !isNonZeroHomePose(homeSnap) && isNonDefaultPlacement(state.placementPose)) {
    alignManualCameraToPlacement();
  }
  setHudHidden(false);
  if (state.ready) renderCurrentFrame(false);
  updatePoseHud(true);
}

async function setPlaybackQuality(nextPref) {
  const norm = String(nextPref || 'auto').trim().toLowerCase();
  const valid = (norm === 'hd' || norm === 'mobile') ? norm : 'auto';
  const changed = state.qualityPreference !== valid;
  state.qualityPreference = valid;
  persistDualPref(QUALITY_STORAGE_KEY, valid);
  if (qualitySelect && qualitySelect.value !== valid) {
    qualitySelect.value = valid;
  }
  if (renderer) {
    renderer.setQualityPreference(valid);
  }
  if (!changed && state.ready) return valid;

  const label = valid === 'hd' ? 'HD 高清' : (valid === 'mobile' ? 'Mobile 流畅' : '自动匹配');
  vrBoxUi.showToast(`切换播放版本: ${label}`);
  if (state.clipId) {
    const keepTime = state.nativeHdrMetalActive
      ? (Number.isFinite(state.nativeHdrTimeSec) ? state.nativeHdrTimeSec : 0)
      : (Number.isFinite(video.currentTime) ? video.currentTime : 0);
    const keepPlaying = state.nativeHdrMetalActive ? Boolean(state.nativeHdrPlaying) : !video.paused;
    const keepBullet = state.bulletActive;
    const keepMomentId = state.bulletMomentId;
    const keepBulletMode = state.bulletPlacementMode;
    try {
      await loadClip(state.clipId, { preserveTimeSec: keepTime, preservePlaying: keepPlaying });
      if (keepBullet && keepMomentId) {
        await enterBulletTime({ momentId: keepMomentId, placementMode: keepBulletMode, immediate: true });
      }
    } catch (err) {
      vrBoxUi.showToast(`版本切换失败: ${err?.message || err}`);
    }
  }
  return valid;
}

async function syncCloudflareTunnelPreset() {
  try {
    const res = await fetch(apiUrl('/api/spatial/tunnel-preset'), { cache: 'no-store' });
    if (!res.ok) {
      vrBoxUi.showToast('当前网关未配置 Cloudflare 隧道');
      return null;
    }
    const data = await res.json();
    if (data && data.ok && data.available && data.url) {
      addServerPreset(data.url, data.label || `Cloudflare (${data.hostname || '隧道'})`);
      vrBoxUi.showToast(`已同步 CF 隧道: ${data.hostname || '已存入预设'}`);
      return data.url;
    }
    vrBoxUi.showToast('未检测到可用的 Cloudflare 隧道');
    return null;
  } catch (err) {
    vrBoxUi.showToast(`隧道同步失败: ${err?.message || err}`);
    return null;
  }
}

async function runLanServerScan() {
  vrBoxUi.showToast('正在扫描局域网网关 (约2秒)...');
  const found = [];
  try {
    if (typeof window.__QIYU_NATIVE__?.scanLanServers === 'function') {
      const list = await window.__QIYU_NATIVE__.scanLanServers();
      if (Array.isArray(list)) {
        for (const item of list) {
          const u = typeof item === 'string' ? item : item?.url;
          if (u) {
            addServerPreset(u, item?.label || `局域网发现 ${u.replace(/^https?:\/\//, '')}`);
            found.push(u);
          }
        }
      }
    }
  } catch (_) {}
  if (found.length === 0) {
    const disc = await autoDiscoverWorkingServer();
    if (disc) found.push(disc);
  }
  vrBoxUi.showToast(found.length > 0 ? `扫描发现 ${found.length} 个空间网关` : '未发现新局域网网关');
  return found;
}

async function captureRafPngDataUrl(timeoutMs = 3000) {
  if (state.nativePlayerV2Active) {
    try {
      const dispPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
      if (dispPlugin && typeof dispPlugin.captureEvalFrame === 'function') {
        const res = await dispPlugin.captureEvalFrame({ includeOverlay: true });
        if (typeof res === 'string' && res.startsWith('data:image/')) return res;
        if (res && typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:image/')) return res.dataUrl;
      }
    } catch (_) {}
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (state._pendingRafPngResolve === finish) {
        state._pendingRafPngResolve = null;
      }
      resolve(null);
    }, timeoutMs);
    const finish = (dataUrl) => {
      clearTimeout(timer);
      resolve(dataUrl);
    };
    state._pendingRafPngResolve = finish;
    wakeWebviewLoop();
  });
}

async function triggerDeviceSelfProbeUpload() {
  state.diagInfo.probeStatus = '正在采集实机自检并截屏...';
  vrBoxUi.showToast('开始 10 秒实机自检并上报...');
  try {
    let nativeProbe = {};
    if (typeof window.__QIYU_NATIVE__?.getProbeReport === 'function') {
      nativeProbe = await window.__QIYU_NATIVE__.getProbeReport();
    }
    const probePayload = {
      clientId: isQiyuNative ? 'qiyu_gen1' : `${state.diagInfo.platform}_client`,
      probe: {
        ...nativeProbe,
        web: {
          userAgent: navigator.userAgent || '',
          devicePixelRatio: window.devicePixelRatio || 1,
          innerWidth: window.innerWidth || 0,
          innerHeight: window.innerHeight || 0,
          canvasWidth: canvas.width,
          canvasHeight: canvas.height,
          deviceTier: renderer?.deviceTier || null,
          renderDiag: renderer?.getRenderDiagnostics?.() || null,
          fps: state.fps,
          viewMode: state.viewMode,
          usingNativeProxy: state.usingNativeProxy,
          serverBaseUrl: state.serverBaseUrl,
          clipId: state.clipId || null,
          ready: Boolean(state.ready),
          videoReadyState: video?.readyState ?? 0,
          videoWidth: video?.videoWidth ?? 0,
          videoHeight: video?.videoHeight ?? 0,
          usingMobileStream: Boolean(state.usingMobileStream),
          error: state.error ? String(state.error?.message || state.error) : null,
        },
      },
    };
    const r1 = await fetch(apiUrl('/api/spatial/v2/telemetry/probe'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(probePayload),
    });
    const pngDataUrl = await captureRafPngDataUrl(2500);
    let shotOk = false;
    if (pngDataUrl && pngDataUrl.startsWith('data:image/png;base64,')) {
      const r2 = await fetch(apiUrl('/api/spatial/v2/telemetry/screenshot'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: probePayload.clientId,
          label: isQiyuNative ? 'qiyu_boot_sbs' : 'vr_sbs',
          dataUrl: pngDataUrl,
        }),
      });
      shotOk = r2.ok;
    }
    state.diagInfo.probeStatus = r1.ok
      ? `上报成功 (${shotOk ? '含实机截屏' : '无截屏'}) ${new Date().toLocaleTimeString()}`
      : `上报返回 HTTP ${r1.status}`;
    vrBoxUi.showToast(state.diagInfo.probeStatus);
    return { ok: r1.ok, shotOk };
  } catch (err) {
    state.diagInfo.probeStatus = `上报失败: ${err?.message || err}`;
    vrBoxUi.showToast(state.diagInfo.probeStatus);
    return { ok: false, error: err?.message || String(err) };
  }
}

function handleVrAction(actionId, payload = null) {
  switch (actionId) {
    case 'play':
      if (state.bulletActive) {
        exitBulletTime(false);
        return;
      }
      if (!state.ready) return;
      if (state.nativeHdrMetalActive) {
        state.nativeHdrPlaying = !state.nativeHdrPlaying;
        pushNativeHdrPlaybackUpdate({ playing: state.nativeHdrPlaying });
        updatePlayButtonHud();
      } else if (video.paused) {
        video.play().catch(() => {});
      } else {
        video.pause();
      }
      break;
    case 'seekDelta': {
      const dur = getEffectiveClipDurationSec();
      if (!state.ready || dur <= 0) return;
      const baseT = state.nativeHdrMetalActive ? (state.nativeHdrTimeSec || 0) : (video.currentTime || 0);
      const nextT = Math.max(0, Math.min(dur - 0.05, baseT + (Number(payload) || 0)));
      if (state.nativeHdrMetalActive) {
        state.nativeHdrTimeSec = nextT;
        pushNativeHdrPlaybackUpdate({ seekSec: nextT });
      } else {
        video.currentTime = nextT;
        state.videoDirty = true;
      }
      break;
    }
    case 'seekFraction': {
      const dur = getEffectiveClipDurationSec();
      if (!state.ready || dur <= 0) return;
      const frac = Math.max(0, Math.min(1, Number(payload) || 0));
      const nextT = frac * Math.max(0, dur - 0.05);
      if (state.nativeHdrMetalActive) {
        state.nativeHdrTimeSec = nextT;
        pushNativeHdrPlaybackUpdate({ seekSec: nextT });
      } else {
        video.currentTime = nextT;
        state.videoDirty = true;
      }
      break;
    }
    case 'volumeDelta': {
      if (!state.meta?.has_audio) return;
      const nextV = Math.max(0, Math.min(1, (video.volume ?? 1) + (Number(payload) || 0)));
      video.volume = +nextV.toFixed(2);
      if (nextV > 0 && video.muted) {
        video.muted = false;
        state.userAudioUnmuted = true;
        updateAudioButtonHud();
      }
      if (state.nativeHdrMetalActive) {
        pushNativeHdrPlaybackUpdate({ muted: video.muted, volume: video.volume });
      }
      vrBoxUi.showToast(`音量: ${Math.round(video.volume * 100)}%`);
      break;
    }
    case 'toggleAudio':
      toggleAudioMute();
      break;
    case 'bulletTime':
      toggleBulletTime().catch((err) => {
        vrBoxUi.showToast(err?.message || String(err));
        showError(err?.message || String(err));
      });
      break;
    case 'setBulletMode':
      enterBulletTime({ momentId: state.bulletMomentId || undefined, placementMode: payload === 'scene' ? 'scene' : 'full', preferMode: true }).catch((err) => {
        vrBoxUi.showToast(`切换失败: ${err?.message || err}`);
      });
      break;
    case 'selectBulletMoment':
      if (payload) {
        enterBulletTime({ momentId: String(payload), placementMode: state.bulletPlacementMode }).catch((err) => {
          vrBoxUi.showToast(`加载3DGS失败: ${err?.message || err}`);
        });
      }
      break;
    case 'bulletOrbit':
      if (renderer && state.bulletActive) {
        const cur = renderer.getBulletTimeState();
        renderer.setBulletTimeTransform({ orbitActive: !cur.orbitActive });
        syncNativePlayerV2ViewConfig();
        updateBulletUi();
      }
      break;
    case 'bulletYawDelta':
      if (renderer && state.bulletActive) {
        const cur = renderer.getBulletTimeState();
        const sweetLim = state.bulletPlacementMode === 'full' ? 9.5 : 15.5;
        const targetYaw = Math.max(-sweetLim, Math.min(sweetLim, (cur.userYawDeg || 0) + (Number(payload) || 0)));
        renderer.setBulletTimeTransform({ yawDeg: targetYaw, orbitActive: false });
        syncNativePlayerV2ViewConfig();
        updateBulletUi();
      }
      break;
    case 'bulletScaleDelta':
      if (renderer && state.bulletActive) {
        const cur = renderer.getBulletTimeState();
        renderer.setBulletTimeTransform({ scale: (cur.userScale || 1.0) + (Number(payload) || 0) });
        syncNativePlayerV2ViewConfig();
        updateBulletUi();
      }
      break;
    case 'bulletReset':
      if (renderer && state.bulletActive) {
        renderer.resetBulletTimeTransform();
        syncNativePlayerV2ViewConfig();
        updateBulletUi();
        vrBoxUi.showToast('已重置 3DGS 视角');
      }
      break;
    case 'immersive':
      if (state.bulletActive) {
        cycleBulletMoment();
      } else {
        toggleImmersiveTheater();
      }
      break;
    case 'setPresentMode':
      if (payload === 'immersive') {
        setImmersiveTheater(true, { immediate: false, user: true });
      } else if (payload === 'floating') {
        setImmersiveTheater(false, { immediate: false, user: true });
        vrBoxUi.updateCalib({ boxFrame: false }, true);
      } else if (payload === 'glass') {
        const nextBox = !vrBoxUi.calib.boxFrame || state.immersiveTheater;
        if (nextBox && state.immersiveTheater) {
          setImmersiveTheater(false, { immediate: false, user: true });
        }
        vrBoxUi.updateCalib({ boxFrame: nextBox }, true);
      }
      break;
    case 'setQuality':
      setPlaybackQuality(payload);
      break;
    case 'toggleHdr':
      setHdrEnabled(!state.hdrEnabled).catch((err) => showError(err?.message || String(err)));
      break;
    case 'setHdrSimpleMode':
      applyHdrSimpleMode(payload, { persist: true, toast: true }).catch((err) => showError(err?.message || String(err)));
      break;
    case 'setTrackingMode': {
      const nextTrack = payload === 'imu_3dof' ? 'imu_3dof' : 'world';
      state.trackingPreference = nextTrack;
      state.userDisabledMonoSensor = false;
      if (state.replayActive) {
        poseController.stopReplayTrace();
        state.replayActive = false;
        updateReplayButton();
        if (state.nativePlayerV2Active) {
          clearNativeV2ManualPoses();
          pushNativeResetTracking('replay_stop', nextTrack, getActivePostureMode(), { isolateEval: false });
        }
      }
      engageVrSensors(nextTrack).then(() => {
        if (state.nativePlayerV2Active) {
          clearNativeV2ManualPoses();
          pushNativeResetTracking('tracking_mode', poseController.nativeMode || nextTrack, getActivePostureMode());
        }
        const actualMode = poseController.source === 'native' ? poseController.nativeMode : nextTrack;
        if (actualMode === 'imu_3dof' && nextTrack === 'world') {
          state.trackingPreference = 'imu_3dof';
          vrBoxUi.showToast(isQiyuNative ? 'QVR 6DoF 不可用，已自动切至稳定 3DoF' : 'AR 不可用，已自动切至稳定 3DoF');
        } else {
          vrBoxUi.showToast(
            actualMode === 'imu_3dof'
              ? '已切至稳定 3DoF (防漂移)'
              : (isQiyuNative ? '已切至头显 6DoF (QVR)' : '已切至 AR 6DoF')
          );
        }
        syncTouchSheetUi();
      });
      break;
    }
    case 'applyPlacementPreset':
      if (payload) {
        applyPlacementPreset(String(payload), { persist: true, alignManualView: state.viewMode !== 'sbs', toast: true });
      }
      break;
    case 'placementDelta': {
      const { key, delta } = payload || {};
      if (key && Number.isFinite(delta) && key in state.placementPose) {
        if (key === 'offsetX' || key === 'offsetY' || key === 'offsetZ') {
          applyViewerRelativePlacementDelta(
            key === 'offsetX' ? delta : 0,
            key === 'offsetY' ? delta : 0,
            key === 'offsetZ' ? delta : 0,
            { persist: true, fromDrag: false }
          );
        } else {
          applyPlacementPose(
            { preset: 'custom', [key]: (Number(state.placementPose[key]) || 0) + delta },
            { persist: true, alignManualView: false, toast: false }
          );
        }
      }
      break;
    }
    case 'resetPlacement':
      resetPlacementPose({ persist: true, alignManualView: state.viewMode !== 'sbs', toast: true });
      break;
    case 'cycleDisplayOrientation':
      cycleDisplayOrientationMode({ persist: true, toast: true });
      break;
    case 'resetClipSceneSmartDefault':
      resetCurrentClipSceneToSmartDefault({ toast: true });
      break;
    case 'pullRemoteTokenSync':
      vrBoxUi.showToast('正在同步手机摆位...', 1800);
      tokenPoseSync.pullNow({ forceFull: true, applyFocus: true, silent: true }).then((res) => {
        if (res?.ok && res.changed) {
          vrBoxUi.showToast('已同步手机摆位与 6DoF 视角', 2400);
        } else if (res?.ok && res.rev > 0) {
          vrBoxUi.showToast('已是最新手机摆位', 2000);
        } else if (res?.unsupported) {
          vrBoxUi.showToast('当前服务器暂不支持同步', 2400);
        } else if (res?.ok) {
          vrBoxUi.showToast('暂无可同步的手机摆位', 2200);
        } else {
          vrBoxUi.showToast(`同步失败: ${res?.error || '网络不可用'}`, 2400);
        }
      }).catch(() => {
        vrBoxUi.showToast('同步手机摆位失败', 2200);
      });
      break;
    case 'moveZ':
      moveInteractivePose(0, 0, Number(payload) || 0);
      break;
    case 'selectClip':
      if (payload) {
        vrBoxUi.closePanel();
        loadClip(String(payload)).catch((err) => {
          vrBoxUi.showToast(`加载失败: ${err?.message || err}`);
          showError(err?.message || String(err));
        });
      }
      break;
    case 'prevClip':
      cycleLibraryClip(-1);
      break;
    case 'nextClip':
      cycleLibraryClip(1);
      break;
    case 'refreshLibrary':
      populateLibrarySelect({ forceNetwork: true }).then((list) => {
        vrBoxUi.showToast(`片库已刷新 (${list.length} 部作品)`);
      });
      refreshOnlineSpatialRooms({ force: true }).catch(() => {});
      break;
    case 'refreshRooms':
      refreshOnlineSpatialRooms({ force: true }).then((res) => {
        const count = Array.isArray(res?.catalog) ? res.catalog.length : getSpatialEnvCatalog().length;
        vrBoxUi.showToast(`空间场景已刷新 (${count} 个)`);
      });
      break;
    case 'nextEnv':
      cycleEnvironment();
      break;
    case 'selectEnv':
      if (payload) {
        setEnvironment(String(payload));
        vrBoxUi.showToast(`已切换场景: ${getEnvLabel(state.envId)}`);
      }
      break;
    case 'toggleAmbience':
      spatialAudio.unlock();
      spatialAudio.setEnabled(!spatialAudio.isEnabled());
      updateAmbienceButtonHud();
      break;
    case 'cycleTheaterDim': {
      const i = THEATER_DIM_LEVELS.indexOf(theaterDimLevel);
      setTheaterDimLevel(THEATER_DIM_LEVELS[(i + 1) % THEATER_DIM_LEVELS.length]);
      break;
    }
    case 'toggleVideoBgRemoved':
      toggleVideoBgRemoved({ toast: true });
      break;
    case 'setVideoBgRemoved':
      setVideoBgRemoved(Boolean(payload), { toast: true });
      break;
    case 'cyclePlaybackRate':
      cyclePlaybackRate({ toast: true });
      break;
    case 'setPlaybackRate':
      if (Number.isFinite(Number(payload))) {
        setPlaybackRate(Number(payload), { toast: true });
      }
      break;
    case 'boxFrame':
      vrBoxUi.updateCalib({ boxFrame: !vrBoxUi.calib.boxFrame }, true);
      break;
    case 'replay':
    case 'toggleReplay':
      if (actionId === 'replay' && state.bulletActive) {
        cycleBulletMoment();
      } else {
        toggleReplayDemo();
      }
      break;
    case 'recenter':
      recenterAll({
        lieDown: null,
        anchorYawRad: Number.isFinite(payload?.anchorYawRad) ? payload.anchorYawRad : null,
        anchorPitchRad: Number.isFinite(payload?.anchorPitchRad) ? payload.anchorPitchRad : null,
      });
      break;
    case 'recenterUpright':
      recenterAll({
        lieDown: false,
        postureMode: 'upright',
        anchorYawRad: Number.isFinite(payload?.anchorYawRad) ? payload.anchorYawRad : null,
        anchorPitchRad: Number.isFinite(payload?.anchorPitchRad) ? payload.anchorPitchRad : null,
      });
      break;
    case 'recenterLieDown':
      recenterAll({
        lieDown: true,
        postureMode: 'supine',
        anchorYawRad: Number.isFinite(payload?.anchorYawRad) ? payload.anchorYawRad : null,
        anchorPitchRad: Number.isFinite(payload?.anchorPitchRad) ? payload.anchorPitchRad : null,
      });
      break;
    case 'setPostureMode':
      applyPostureMode(payload, { persist: true, recenterNow: true, toast: true });
      break;
    case 'scanLanServers':
      runLanServerScan();
      break;
    case 'syncCloudflarePreset':
      syncCloudflareTunnelPreset();
      break;
    case 'reconnectServer':
      vrBoxUi.showToast('正在重连服务器...');
      syncNativeRemoteServerProxy().then(() => reloadLibraryAndCurrentClip());
      break;
    case 'connectServerUrl':
      if (typeof payload === 'string' && payload.trim()) {
        vrBoxUi.onServerSave?.(payload.trim());
      }
      break;
    case 'runDeviceProbe':
      triggerDeviceSelfProbeUpload();
      break;
    case 'toggleSurfaceMode':
      if (typeof window.__QIYU_NATIVE__?.toggleViewSurface === 'function') {
        window.__QIYU_NATIVE__.toggleViewSurface().then((res) => {
          if (res?.surfaceMode) state.diagInfo.surfaceMode = res.surfaceMode;
          vrBoxUi.showToast(`已切换视图模式: ${state.diagInfo.surfaceMode}`);
        }).catch(() => {});
      }
      break;
    case 'checkBundleUpdate':
    case 'checkQiyuBundleUpdate':
      runMicro6dofOtaCheck({ manual: true, applyNow: true });
      break;
    case 'exitApp':
      vrBoxUi.showToast('正在退出 SpatialPlayer…', 1500);
      poseController.stopNative().catch(() => {});
      if (typeof window.__QIYU_NATIVE__?.exitApp === 'function') {
        window.__QIYU_NATIVE__.exitApp().catch(() => {});
      }
      break;
    case 'exitVr':
      if (!isQiyuNative) {
        setViewMode('mono');
      }
      break;
    default:
      break;
  }
}

async function seekFrame(frameIndex) {
  if (!state.meta) {
    throw new Error('Clip metadata not loaded');
  }
  const fps = Math.max(1, state.meta.fps ?? 16);
  const numFrames = Math.max(1, state.meta.num_frames ?? 48);
  const idx = Math.max(0, Math.min(numFrames - 1, Math.trunc(Number(frameIndex) || 0)));
  const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : numFrames / fps;
  const tTarget = Math.min(Math.max(0.0, (idx + 0.15) / fps), Math.max(0.0, dur - 0.01));

  if (!video.paused) {
    video.pause();
  }

  if (Math.abs(video.currentTime - tTarget) > 0.002) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      video.addEventListener('seeked', finish, { once: true });
      video.currentTime = tTarget;
      setTimeout(finish, 1500);
    });
  }

  await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  state.videoDirty = true;
  renderCurrentFrame(true);
  return { frameIndex: idx, timeSec: video.currentTime };
}

function readCoverageStats() {
  if (!renderer || !state.ready) {
    return {
      uncoveredPx: state.uncoveredPixels,
      uncovered_px: state.uncoveredPixels,
      totalInteriorPx: state.interiorPixels,
      interior_total_px: state.interiorPixels,
      minAlpha: 0,
      borderUncovered: { ...state.borderUncovered },
    };
  }
  const res = renderer.measureCoverage(state.physPose.dxM, state.physPose.dyM, state.physPose.dzM);
  state.uncoveredPixels = res.uncoveredPx;
  state.interiorPixels = res.totalInteriorPx;
  state.borderUncovered = res.borderUncovered;
  renderCurrentFrame(false);
  return res;
}

function captureInteriorDataUrl() {
  if (!renderer || !state.ready) {
    throw new Error('Player is not ready for capture');
  }
  const dataUrl = renderer.captureInteriorDataUrl(state.physPose.dxM, state.physPose.dyM, state.physPose.dzM);
  renderCurrentFrame(false);
  return dataUrl;
}

function notifyReadyWaiters(err = null) {
  const waiters = state._readyWaiters.splice(0, state._readyWaiters.length);
  for (const w of waiters) {
    if (err) w.reject(err);
    else {
      w.resolve({
        clipId: state.clipId,
        width: canvas.width,
        height: canvas.height,
        frameCount: state.meta?.num_frames ?? 0,
        schema: state.meta?.schema ?? 'micro6dof_mv/1',
        viewMode: state.viewMode,
        envId: state.envId,
      });
    }
  }
}

let activeLoadSeq = 0;
let activeLoadAbort = null;

async function fetchClipMetadata(clipId, signal) {
  const encId = encodeURIComponent(clipId);
  let res = await fetch(apiUrl(`/api/micro6dof/clip/${encId}`), { cache: 'no-store', signal });
  if (res.ok) {
    const payload = await res.json();
    if (payload && payload.ok && payload.clip) {
      return payload.clip;
    }
  }
  const fallbackRes = await fetch(apiUrl(`/spatial_library/${encId}/spatial_meta.json`), { cache: 'no-store', signal });
  if (!fallbackRes.ok) {
    throw new Error(`Clip not found: ${clipId} (HTTP ${res.status})`);
  }
  const rawMeta = await fallbackRes.json();
  return {
    ...rawMeta,
    clip_id: rawMeta.clip_id || clipId,
    video_url: `/spatial_library/${encId}/${encodeURIComponent(rawMeta.video_file || rawMeta.media?.primary || 'spatial_micro6dof.mp4')}`,
  };
}

// A work may name a wide companion (`immersive_clip_id`, made by wide_view.py). In a VR box its picture fills the view;
// handheld keeps the original. Only the media changes: id, title, bullet time and saved scene tuning stay those of the work.
async function resolveImmersiveMedia(baseMeta, clipId, signal) {
  const wideId = typeof baseMeta?.immersive_clip_id === 'string' ? baseMeta.immersive_clip_id.trim() : '';
  const wanted = Boolean(wideId && wideId !== clipId && state.viewMode === 'sbs' && qs.get('wide') !== '0');
  state.immersiveMediaActive = wanted;
  if (!wanted) return baseMeta;
  try {
    const wide = await fetchClipMetadata(wideId, signal);
    return { ...wide, clip_id: clipId, media_clip_id: wideId, immersive_clip_id: wideId, title: baseMeta.title, bullet_time: baseMeta.bullet_time };
  } catch (err) {
    if (signal.aborted || err?.name === 'AbortError') throw err;
    console.warn('[micro6dof] wide companion unavailable; keeping the original picture', err);
    return baseMeta;
  }
}

async function syncImmersiveMedia() {
  if (!state.clipId || !state.meta?.immersive_clip_id || state.bulletActive || qs.get('wide') === '0') return;
  if (Boolean(state.immersiveMediaActive) === (state.viewMode === 'sbs')) return;
  const native = Boolean(state.nativePlayerV2Active);
  await loadClip(state.clipId, {
    preserveTimeSec: native ? (state.nativeHdrTimeSec || 0) : (video.currentTime || 0),
    preservePlaying: native ? Boolean(state.nativeHdrPlaying) : !video.paused,
  }).catch((err) => console.warn('[micro6dof] wide companion switch failed:', err));
}

function cycleBulletMoment() {
  const moments = getBulletMoments();
  if (!moments.length) return;
  const idx = moments.findIndex((m) => m.id === state.bulletMomentId);
  const next = moments[(idx + 1 + moments.length) % moments.length];
  if (next) {
    enterBulletTime({ momentId: next.id, placementMode: state.bulletPlacementMode }).catch((err) => {
      showError(err?.message || String(err));
    });
  }
}

function shouldUseMobile60fpsStream(clipMeta = state.meta) {
  if (state.qualityPreference === 'mobile') return true;
  if (state.qualityPreference === 'hd') return false;
  if (qs.get('mobileVideo') === '1') return true;
  if (qs.get('mobileVideo') === '0') return false;
  if (renderer?.deviceTier?.preferMobileVideo) {
    return true;
  }
  // Enforce software RAM-class decode budget (`maxDecodeLongSide`, e.g. 2304 on legacy mobile_perf / android_legacy / qiyu_perf):
  // iOS standard (iPhone 12/13/14) uses BoundedLocalVideoDecoder (3-frame ring) with full 3840 HDR capability,
  // while low-end legacy Android devices still select the mobile rendition when 4K exceeds their decode ceiling.
  const effectiveTierId = state.nativeCapabilities?.deviceTier || renderer?.deviceTier?.id || '';
  const budget = (effectiveTierId ? getResourceBudgetForTier(effectiveTierId) : null)
    || renderer?.deviceTier?.resourceBudget
    || null;
  if (budget && Number.isFinite(budget.maxDecodeLongSide) && budget.maxDecodeLongSide < 3840) {
    const srcMeta = clipMeta && typeof clipMeta === 'object' ? clipMeta : null;
    const hasMobileUrl = Boolean(srcMeta?.mobile_video_url || srcMeta?.mobile_video_file || srcMeta?.media?.mobile_60fps);
    const primW = Number(srcMeta?.video_width || srcMeta?.media?.width || srcMeta?.hdr?.width || 0);
    const primH = Number(srcMeta?.video_height || srcMeta?.media?.height || srcMeta?.hdr?.height || 0);
    const primLong = Math.max(primW, primH);
    if (hasMobileUrl && primLong > budget.maxDecodeLongSide) {
      return true;
    }
  }
  if (renderer?.deviceTier) {
    return Boolean(renderer.deviceTier.preferMobileVideo);
  }
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  if (!/Android/i.test(ua)) return false;
  return /Android\s+(?:[5-9]|10)\b/i.test(ua);
}

function revokeActiveBlobUrl() {
  if (state._activeBlobUrl) {
    try { URL.revokeObjectURL(state._activeBlobUrl); } catch (_) {}
    state._activeBlobUrl = '';
  }
}

async function prefetchVideoAsBlobUrl(url, signal, maxBytes = 36 * 1024 * 1024) {
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) return null;
    const lenHdr = Number(res.headers.get('content-length') || 0);
    if (lenHdr > maxBytes) return null;
    const blob = await res.blob();
    if (!blob || blob.size === 0 || blob.size > maxBytes) return null;
    return URL.createObjectURL(blob);
  } catch (_) {
    return null;
  }
}

function isIosWebKitEnv() {
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  return /iPhone|iPad|iPod/i.test(ua) || (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isLoopbackMediaUrl(urlStr) {
  try {
    const base = (typeof window !== 'undefined' && window.location && window.location.href)
      ? window.location.href
      : 'http://127.0.0.1/';
    const u = new URL(urlStr, base);
    const h = (u.hostname || '').toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch (_) {
    return false;
  }
}

function tryLoadVideoSource(srcUrl, loadSeq, signal, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onErr);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (ok, aborted = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok, aborted });
    };
    const onLoaded = () => finish(true, false);
    const onErr = () => finish(false, loadSeq !== activeLoadSeq || signal.aborted);
    const onAbort = () => finish(false, true);

    if (signal.aborted || loadSeq !== activeLoadSeq) {
      finish(false, true);
      return;
    }
    timer = setTimeout(() => finish(false, false), timeoutMs);
    video.addEventListener('loadeddata', onLoaded, { once: true });
    video.addEventListener('error', onErr, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
    video.src = srcUrl;
    video.load();
  });
}

function getEffectiveMaxVideoDecodeHeight() {
  const tierCap = Number(renderer?.deviceTier?.maxVideoDecodeHeight || 0);
  const nativeCap = Number(window.__QIYU_NATIVE__?.maxVideoDecodeHeight || 0);
  if (tierCap > 0 && nativeCap > 0) return Math.min(tierCap, nativeCap);
  return Math.max(tierCap, nativeCap, 0);
}

function getClipStreamHeight(rawMeta, useMobile) {
  if (!rawMeta || typeof rawMeta !== 'object') return 0;
  if (useMobile) {
    const mh = Number(rawMeta.media?.mobile_height || rawMeta.mobile_video_height || 0);
    if (mh > 0) return mh;
  }
  return Number(rawMeta.video_height || rawMeta.media?.height || 0);
}

function chooseInitialClipForDevice(clips) {
  if (!Array.isArray(clips) || clips.length === 0) return '';
  const maxDecodeH = getEffectiveMaxVideoDecodeHeight();
  const useMob = shouldUseMobile60fpsStream();
  if (maxDecodeH > 0) {
    const compat = clips.filter((c) => {
      const h = getClipStreamHeight(c, useMob && Boolean(c.mobile_video_url));
      return h <= 0 || h <= maxDecodeH;
    });
    const compatWith3dgs = compat.find((c) => Array.isArray(c?.bullet_time?.moments) && c.bullet_time.moments.length > 0);
    if (compatWith3dgs) return compatWith3dgs.clip_id || compatWith3dgs.id;
    if (compat.length > 0) return compat[0].clip_id || compat[0].id;
  }
  return clips[0].clip_id || clips[0].id;
}

async function loadClip(clipId, { preserveTimeSec = null, preservePlaying = null, skipNativeV2 = false } = {}) {
  if (!renderer) {
    throw state.error || new Error('WebGL2 renderer unavailable');
  }
  if (!clipId) {
    throw new Error('No micro6dof clip specified or found in library');
  }
  const isClipSwitch = Boolean(state.ready && state.clipId && state.clipId !== clipId);
  if (isClipSwitch && !captureMode && !evalMode) {
    if (hasActiveClipSceneTuning()) {
      saveCurrentClipSceneTuning({ immediate: true });
    }
  }

  poseController.resetTracking({ reason: 'loadClip', mode: state.trackingPreference || 'world' });
  pushNativeResetTracking('loadClip', null, null, { preserveManualOffset: false });
  state.physPose.dxM = 0;
  state.physPose.dyM = 0;
  state.physPose.dzM = 0;
  state.headPos[0] = 0;
  state.headPos[1] = 0;
  state.headPos[2] = 0;
  state.headQuat[0] = 0;
  state.headQuat[1] = 0;
  state.headQuat[2] = 0;
  state.headQuat[3] = 1;

  const loadSeq = ++activeLoadSeq;
  if (activeLoadAbort) {
    activeLoadAbort.abort();
  }
  const ac = new AbortController();
  activeLoadAbort = ac;

  state.ready = false;
  state.error = null;
  state.clipId = clipId;
  if (!state.nativePlayerV2Active) {
    if (state.nativeHdr3dgsActive) {
      await disableNativeHdr3dgs();
    }
    if (state.nativeHdrMetalActive) {
      await disableNativeHdrMetal({ resumeHtmlVideo: false });
    }
  }
  renderer.exitBulletTime(true);
  state.bulletActive = false;
  state.bulletMomentId = '';
  state._wasPlayingBeforeBullet = false;
  state._lastUploadedVideoTime = -1;
  state.nativePlayerDurationSec = 0;
  state.nativeHdrDurationSec = 0;
  updateBulletUi();
  clearError();

  if (clipSelect && Array.from(clipSelect.options).some((o) => o.value === clipId)) {
    clipSelect.value = clipId;
  }

  let rawMeta;
  try {
    window.__M6_LOAD_STEP__ = 'meta';
    rawMeta = await resolveImmersiveMedia(await fetchClipMetadata(clipId, ac.signal), clipId, ac.signal);
    window.__M6_LOAD_STEP__ = 'meta_ok';
  } catch (err) {
    if (loadSeq !== activeLoadSeq || ac.signal.aborted || err?.name === 'AbortError') {
      return null;
    }
    throw err;
  }
  if (loadSeq !== activeLoadSeq || ac.signal.aborted) {
    return null;
  }

  const meta = normalizeMetadata(rawMeta, clipId);
  // Mount clip metadata & 3DGS bullet-time manifest immediately BEFORE video decode
  // so 3DGS Bullet Time works even while a slow stream buffers or if HW decoder rejects a rendition!
  state.meta = meta;
  state.usingNativeHdSpz = false;
  const btMomentsEarly = Array.isArray(meta.bullet_time?.moments) ? meta.bullet_time.moments : [];
  const hasAnyFullBtEarly = btMomentsEarly.some((m) => Boolean(m.native_hd_full_url || m.full_url || m.full_mobile_url));
  state.bulletPlacementMode = meta.bullet_time?.default_placement_mode === 'scene'
    ? 'scene'
    : (hasAnyFullBtEarly ? 'full' : 'scene');
  if (typeof renderer.setClipMetadataOnly === 'function') {
    renderer.setClipMetadataOnly(meta);
  }
  updateBulletUi();
  if (!captureMode && state.viewMode === 'sbs') {
    vrBoxUi.showToast(`正在加载: ${rawMeta.title || clipId}…`, 1800);
  }

  if (clipSelect) {
    if (!Array.from(clipSelect.options).some((o) => o.value === clipId)) {
      const opt = document.createElement('option');
      opt.value = clipId;
      const sw = Number(rawMeta.src_width || meta.src_width || 0);
      const sh = Number(rawMeta.src_height || meta.src_height || 0);
      const orientTag = (sw > 0 && sh > 0) ? (sw > sh * 1.1 ? '横版' : '竖版') : '';
      opt.textContent = (typeof rawMeta.title === 'string' && rawMeta.title.trim())
        ? rawMeta.title.trim()
        : (orientTag ? `${clipId} [${orientTag}]` : clipId);
      clipSelect.appendChild(opt);
    }
    clipSelect.value = clipId;
  }
  const preferMobile = Boolean(rawMeta.mobile_video_url) && shouldUseMobile60fpsStream(rawMeta);
  state.usingMobileStream = preferMobile;
  state.usingHdrStream = false;
  state.hdrCalibResult = null;

  if (!skipNativeV2 && canUseNativePlayerV2()) {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch (_) {}
    const v2Playing = preservePlaying !== null ? Boolean(preservePlaying) : autorun;
    const v2StartSec = Number.isFinite(preserveTimeSec) ? preserveTimeSec : 0;
    try {
      window.__M6_LOAD_STEP__ = 'native_cfg';
      const v2Res = await configureNativePlayerV2({
        mode: 'ldi3',
        preserveTimeSec: v2StartSec,
        preservePlaying: v2Playing,
      });
      window.__M6_LOAD_STEP__ = 'native_cfg_ret:' + (v2Res ? String(v2Res.active) : 'null');
      if (loadSeq !== activeLoadSeq || ac.signal.aborted) return null;
      if (v2Res && v2Res.active !== false) {
        if (activeLoadAbort === ac) activeLoadAbort = null;
        if (!captureMode && !evalMode && state.clipId) {
          persistDualPref(LAST_CLIP_STORAGE_KEY, state.clipId);
          if (!state._applyingRemoteTokenSync && state._bootInitialLoadDone) {
            state._lastLocalActiveTs = Math.max(Date.now(), (Number(state._lastRemoteActiveTs) || 0) + 1, (Number(state._lastLocalActiveTs) || 0) + 1);
            persistDualPref(LAST_ACTIVE_TS_STORAGE_KEY, String(state._lastLocalActiveTs));
            if (typeof tokenPoseSync !== 'undefined' && tokenPoseSync) {
              tokenPoseSync.notifyLocalChange({ immediate: false, dirtyActive: true });
            }
          }
        }
        const clipAspectV2 = (meta.src_width || 1) / Math.max(1, meta.src_height || 1);
        const isLandscapeV2 = clipAspectV2 >= 1.25;
        const orientKeyV2 = isLandscapeV2 ? 'landscape' : 'portrait';
        const orientOverrideV2 = state.immersiveUserOverrideByOrient[orientKeyV2];
        const wantImmV2 = initialImmersiveParam !== null
          ? initialImmersiveParam === '1'
          : (orientOverrideV2 !== null ? orientOverrideV2 : isLandscapeV2);
        setImmersiveTheater(wantImmV2, { immediate: true, user: false });
        const hasExplicitUrlPoseV2 = (
          qs.get('dx') !== null || qs.get('dy') !== null || qs.get('dz') !== null ||
          initialHx !== null || initialHy !== null || initialHz !== null ||
          qs.get('yaw') !== null || qs.get('pitch') !== null || qs.get('roll') !== null
        );
        applyClipSceneTuningForPair(state.clipId, state.envId, {
          preserveExplicitPose: hasExplicitUrlPoseV2,
          resetToSmartOnMiss: isClipSwitch,
        });
        updatePlayButtonHud();
        updateAudioButtonHud();
        ensureInteractiveNativeSensors();
        state.ready = true;
        renderCurrentFrame(false);
        notifyReadyWaiters(null);
        return meta;
      }
    } catch (err) {
      window.__M6_LOAD_STEP__ = 'native_cfg_err';
      console.warn('[micro6dof] Native v2 player configure failed; falling back to WebGL2:', err);
    }
    if (state.nativePlayerV2Active) {
      await disableNativePlayerV2({ resumeWebgl: false }).catch(() => {});
    }
  }
  const encClipId = encodeURIComponent(rawMeta.media_clip_id || clipId);
  const primaryFileName = rawMeta.video_file || meta.video_file || 'spatial_micro6dof.mp4';
  const mobileFileName = rawMeta.mobile_video_file || rawMeta.media?.mobile_60fps || 'spatial_micro6dof_mobile.mp4';
  const primaryRemoteUrl = apiUrl(
    rawMeta.video_url || `/spatial_library/${encClipId}/${encodeURIComponent(primaryFileName)}`
  );
  const mobileRemoteUrl = rawMeta.mobile_video_url ? apiUrl(rawMeta.mobile_video_url) : '';
  const hdrRemoteUrl = rawMeta.hdr_video_url ? apiUrl(rawMeta.hdr_video_url) : '';
  const wantHdrStream = Boolean(state.hdrCapable && state.hdrEnabled && hdrRemoteUrl && !preferMobile && canDecodeHevcMain10());
  const remoteVideoUrl = preferMobile && mobileRemoteUrl ? mobileRemoteUrl : primaryRemoteUrl;
  const maxDecodeH = getEffectiveMaxVideoDecodeHeight();
  const chosenHeight = getClipStreamHeight(rawMeta, preferMobile && Boolean(mobileRemoteUrl));
  const needsHwSafeMaxH = maxDecodeH > 0 && chosenHeight > maxDecodeH;
  const hwSafeCap = Math.min(2048, maxDecodeH || 2048);
  const hwSafeFileName = preferMobile && mobileRemoteUrl ? mobileFileName : primaryFileName;
  const hwSafeRemoteUrl = needsHwSafeMaxH
    ? apiUrl(`/api/micro6dof/media/${encClipId}/${encodeURIComponent(hwSafeFileName)}?maxH=${hwSafeCap}`)
    : '';

  // Build resilient ordered candidate stream list:
  //   0. Optional 10-bit HLG BT.2020 HDR master when user enabled HDR on an HDR-capable device (auto-falls back to SDR!)
  //   0b. Hardware-decoder-safe ?maxH=2048 rendition when device HW ceiling (e.g. Qiyu Snapdragon 821 maxHeight=2160)
  //       is exceeded by portrait 1296x2304 / 1800x3200 atlas videos!
  //   1. Non-iOS remote RAM Blob prefetch (0ms seamless 60fps loop over LAN/Tunnel on Desktop/Android)
  //   2. Direct HTTP/Proxy stream (primary HD or preferred mobile)
  //   3. Automatic fallback to L5.1 mobile 60fps stream if HD L5.2 ever fails HW decode!
  const candidates = [];
  if (wantHdrStream) {
    candidates.push({ url: hdrRemoteUrl, isBlob: false, isMobile: false, isHdr: true });
  }
  if (hwSafeRemoteUrl) {
    if (state.viewMode === 'sbs' && !captureMode) {
      vrBoxUi.showToast(`硬件解码适配 (${chosenHeight}p → ${hwSafeCap}p)…`, 3000);
    }
    candidates.push({ url: hwSafeRemoteUrl, isBlob: false, isMobile: preferMobile, isHdr: false, isHwSafe: true });
  }
  const estBytes = preferMobile
    ? (rawMeta.media?.mobile_size_bytes || 0)
    : (rawMeta.video_bytes || rawMeta.media?.size_bytes || 0);
  const blobOverride = qs.get('blobPrefetch');
  const allowBlobPrefetch = !wantHdrStream
    && !needsHwSafeMaxH
    && !captureMode
    && !isIosWebKitEnv()
    && !state.usingNativeProxy
    && (blobOverride === '1' || (blobOverride !== '0' && !isLoopbackMediaUrl(remoteVideoUrl)))
    && estBytes <= 36 * 1024 * 1024;
  if (allowBlobPrefetch) {
    const blobUrl = await prefetchVideoAsBlobUrl(remoteVideoUrl, ac.signal, 36 * 1024 * 1024);
    if (loadSeq !== activeLoadSeq || ac.signal.aborted) {
      if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch (_) {} }
      return null;
    }
    if (blobUrl) {
      revokeActiveBlobUrl();
      state._activeBlobUrl = blobUrl;
      candidates.push({ url: blobUrl, isBlob: true, isMobile: preferMobile, isHdr: false });
    } else {
      revokeActiveBlobUrl();
    }
  } else {
    revokeActiveBlobUrl();
  }
  candidates.push({ url: remoteVideoUrl, isBlob: false, isMobile: preferMobile, isHdr: false });
  if (!preferMobile && mobileRemoteUrl && mobileRemoteUrl !== remoteVideoUrl) {
    candidates.push({ url: mobileRemoteUrl, isBlob: false, isMobile: true, isHdr: false });
  }

  video.pause();
  video.loop = true;
  // Preserve user audio preference across clip/version switches instead of force-remuting!
  video.muted = !state.userAudioUnmuted;
  video.playsInline = true;
  video.crossOrigin = 'anonymous';

  const isLanServer = !state.serverBaseUrl || isLanOrLoopbackOrigin(state.serverBaseUrl);
  const baseLoadTimeoutMs = isLanServer ? 24000 : 38000;

  let loadedOk = false;
  for (const cand of candidates) {
    const candTimeout = cand.isHwSafe ? Math.max(baseLoadTimeoutMs, 45000) : baseLoadTimeoutMs;
    window.__M6_LOAD_STEP__ = 'webgl_src:' + String(cand.isMobile ? 'm' : '') + String(cand.isHdr ? 'h' : '');
    const res = await tryLoadVideoSource(cand.url, loadSeq, ac.signal, candTimeout);
    if (res.aborted || loadSeq !== activeLoadSeq || ac.signal.aborted) {
      return null;
    }
    if (res.ok) {
      if (cand.isHdr && meta.hdr?.calibration_strip !== false && typeof renderer.verifyHdrDepthCalibration === 'function') {
        const cal = renderer.verifyHdrDepthCalibration(video);
        state.hdrCalibResult = cal;
        if (cal && cal.ok === false) {
          console.warn('[micro6dof] HDR 10-bit depth calibration check failed; falling back to SDR + Display-P3 HDR expansion', cal);
          continue;
        }
      }
      loadedOk = true;
      state.usingMobileStream = Boolean(cand.isMobile);
      state.usingHdrStream = Boolean(cand.isHdr);
      break;
    }
    if (cand.isBlob) {
      revokeActiveBlobUrl();
    }
  }

  if (!loadedOk) {
    if (state.viewMode === 'sbs' && !captureMode && state.serverOnline) {
      const has3dgs = btMomentsEarly.length > 0;
      vrBoxUi.showToast(
        has3dgs
          ? '视频加载失败，可凝视「3DGS子弹」直接看立体定格或换片'
          : '视频解码超时或受限，请凝视「选片库」切换作品',
        3600
      );
      vrBoxUi.openPanel(has3dgs ? 'bullet' : 'clips');
      return null;
    }
    throw new Error(`Failed to load video stream: ${remoteVideoUrl}`);
  }

  state.meta = meta;
  const btMoments = btMomentsEarly;
  const hasAnyFullBt = hasAnyFullBtEarly;
  state.bulletPlacementMode = meta.bullet_time?.default_placement_mode === 'scene'
    ? 'scene'
    : (hasAnyFullBt ? 'full' : 'scene');
  renderer.setClip(meta, video);
  const effectiveHdr = Boolean(state.hdrCapable && state.hdrEnabled);
  renderer.setHdrRenderMode(!effectiveHdr ? 0 : (state.usingHdrStream ? 1 : 2));
  updateHdrUi();
  const clipAspect = (meta.src_width || 1) / Math.max(1, meta.src_height || 1);
  const isLandscapeClip = clipAspect >= 1.25;
  const orientKey = isLandscapeClip ? 'landscape' : 'portrait';
  const orientOverride = state.immersiveUserOverrideByOrient[orientKey];
  let wantImmersive = false;
  if (captureMode) {
    wantImmersive = initialImmersiveParam === '1';
  } else if (initialImmersiveParam !== null) {
    wantImmersive = initialImmersiveParam === '1';
  } else if (orientOverride !== null) {
    wantImmersive = orientOverride;
  } else {
    wantImmersive = isLandscapeClip;
  }
  setImmersiveTheater(wantImmersive, { immediate: true, user: false });
  state.videoDirty = true;
  state._lastUploadedVideoTime = -1;
  updateBulletUi();

  const initFrame = pendingInitialFrame;
  pendingInitialFrame = null;
  if (Number.isFinite(preserveTimeSec) && preserveTimeSec > 0 && Number.isFinite(video.duration) && video.duration > 0) {
    const seekT = Math.min(Math.max(0, preserveTimeSec), Math.max(0, video.duration - 0.05));
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      video.addEventListener('seeked', finish, { once: true });
      video.currentTime = seekT;
      setTimeout(finish, 1200);
    });
    if (loadSeq !== activeLoadSeq || ac.signal.aborted) return null;
  }
  const shouldPlayAfterLoad = preservePlaying !== null ? Boolean(preservePlaying) : autorun;
  if (initFrame !== null) {
    await seekFrame(initFrame);
    if (loadSeq !== activeLoadSeq || ac.signal.aborted) return null;
  } else if (shouldPlayAfterLoad) {
    try {
      await video.play();
      if (loadSeq !== activeLoadSeq || ac.signal.aborted) {
        video.pause();
        return null;
      }
      armRvfc();
    } catch (_) {
      // If unmuted autoplay is blocked on web browsers, gracefully retry muted once
      if (!video.muted) {
        video.muted = true;
        state.userAudioUnmuted = false;
        try {
          await video.play();
          armRvfc();
        } catch (__) {}
      }
    }
  } else {
    video.pause();
    if (!Number.isFinite(preserveTimeSec)) {
      await seekFrame(0);
      if (loadSeq !== activeLoadSeq || ac.signal.aborted) return null;
    }
  }

  if (loadSeq !== activeLoadSeq || ac.signal.aborted) return null;
  if (activeLoadAbort === ac) activeLoadAbort = null;

  updatePlayButtonHud();
  updateAudioButtonHud();
  if (!captureMode && !evalMode && state.clipId) {
    persistDualPref(LAST_CLIP_STORAGE_KEY, state.clipId);
    if (!state._applyingRemoteTokenSync && state._bootInitialLoadDone) {
      state._lastLocalActiveTs = Math.max(Date.now(), (Number(state._lastRemoteActiveTs) || 0) + 1, (Number(state._lastLocalActiveTs) || 0) + 1);
      persistDualPref(LAST_ACTIVE_TS_STORAGE_KEY, String(state._lastLocalActiveTs));
      if (typeof tokenPoseSync !== 'undefined' && tokenPoseSync) {
        tokenPoseSync.notifyLocalChange({ immediate: false, dirtyActive: true });
      }
    }
  }
  const hasExplicitUrlPose = (
    qs.get('dx') !== null || qs.get('dy') !== null || qs.get('dz') !== null ||
    initialHx !== null || initialHy !== null || initialHz !== null ||
    qs.get('yaw') !== null || qs.get('pitch') !== null || qs.get('roll') !== null
  );
  const tuningRes = applyClipSceneTuningForPair(state.clipId, state.envId, {
    preserveExplicitPose: hasExplicitUrlPose,
    resetToSmartOnMiss: isClipSwitch,
  });
  if (!captureMode && !hasExplicitUrlPose && !isNonZeroHomePose(state.monoHomePose) && poseController.source === 'manual' && isNonDefaultPlacement(state.placementPose)) {
    alignManualCameraToPlacement();
  } else if (!tuningRes?.restored && initialHx === null && initialHy === null && initialHz === null) {
    setPose(state.physPose.dxM, state.physPose.dyM, state.physPose.dzM, false);
  }
  state.ready = true;
  renderCurrentFrame(true);
  if (state.hdrCapable && state.hdrEnabled) {
    window.__M6_LOAD_STEP__ = 'webgl_hdr_sync';
    await syncActiveHdrEngine().catch(() => {});
  }
  window.__M6_LOAD_STEP__ = 'webgl_ready';
  notifyReadyWaiters(null);
  scheduleBulletPrewarm();

  return {
    clipId: state.clipId,
    width: canvas.width,
    height: canvas.height,
    frameCount: meta.num_frames,
    schema: meta.schema,
    viewMode: state.viewMode,
    envId: state.envId,
  };
}

function cycleLibraryClip(delta = 1) {
  const clips = Array.isArray(state.libraryClips) ? state.libraryClips : [];
  if (clips.length <= 1) {
    vrBoxUi.showToast('作品库仅有一部视频');
    return null;
  }
  const curIdx = clips.findIndex((c) => (c.clip_id || c.id) === state.clipId);
  const step = delta < 0 ? -1 : 1;
  const nextIdx = curIdx >= 0
    ? (curIdx + step + clips.length) % clips.length
    : (step > 0 ? 0 : clips.length - 1);
  const nextClip = clips[nextIdx];
  const nextId = nextClip?.clip_id || nextClip?.id;
  if (!nextId || nextId === state.clipId) return null;
  // Do NOT call exitBulletTime(true) here: it triggers video.play() + async syncActiveHdrEngine() for the OLD clip!
  // loadClip() atomically tears down both nativeHdrMetal and bulletTime before loading nextId.
  vrBoxUi.closePanel();
  const label = nextClip.title || nextId;
  vrBoxUi.showToast(`切换: ${label}`);
  loadClip(String(nextId)).catch((err) => {
    vrBoxUi.showToast(`加载失败: ${err?.message || err}`);
    showError(err?.message || String(err));
  });
  return String(nextId);
}

function applyLibraryClips(clips) {
  const safeClips = (Array.isArray(clips) ? clips : []).filter((c) => !c?.companion_of);
  state.libraryClips = safeClips;
  state.serverOnline = true;
  state.serverStatusText = `已连接 (${safeClips.length} 部作品)`;
  if (clipSelect) {
    clipSelect.innerHTML = '';
    for (const item of safeClips) {
      const id = item.clip_id || item.id;
      if (!id) continue;
      const opt = document.createElement('option');
      opt.value = id;
      const sw = Number(item.src_width || item.source?.width || 0);
      const sh = Number(item.src_height || item.source?.height || 0);
      const orientTag = (sw > 0 && sh > 0) ? (sw > sh * 1.1 ? '横版' : '竖版') : '';
      if (item.title && typeof item.title === 'string') {
        opt.textContent = item.title;
      } else if (orientTag) {
        opt.textContent = `${id} [${orientTag}]`;
      } else {
        opt.textContent = id;
      }
      clipSelect.appendChild(opt);
    }
  }
  return safeClips;
}

async function populateLibrarySelect({ forceNetwork = false } = {}) {
  const cached = state._prefetchedLibraryCache;
  if (
    !forceNetwork &&
    cached &&
    Array.isArray(cached.clips) &&
    cached.clips.length > 0 &&
    cached.origin === state.serverBaseUrl &&
    Date.now() - cached.ts < 10000
  ) {
    state.serverSupportsTokenSync = Boolean(cached.tokenSync);
    state._prefetchedLibraryCache = null;
    return applyLibraryClips(cached.clips);
  }
  const isLan = !state.serverBaseUrl || isLanOrLoopbackOrigin(state.serverBaseUrl);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), isLan ? 2600 : 15000);
  try {
    const res = await fetch(apiUrl('/api/micro6dof/library'), { cache: 'no-store', signal: ac.signal });
    clearTimeout(timer);
    if (!res.ok) {
      state.serverOnline = false;
      state.serverStatusText = `HTTP ${res.status}`;
      return [];
    }
    const data = await res.json();
    state.serverSupportsTokenSync = Boolean(data?.tokenSync || data?.capabilities?.tokenSync);
    const clips = Array.isArray(data.clips) ? data.clips : (Array.isArray(data.assets) ? data.assets : []);
    return applyLibraryClips(clips);
  } catch (err) {
    clearTimeout(timer);
    state.serverOnline = false;
    state.serverStatusText = `离线: ${err?.name === 'AbortError' ? '连接超时' : (err?.message || '无法连接')}`;
    return [];
  }
}

async function reloadLibraryAndCurrentClip() {
  try {
    refreshOnlineSpatialRooms({ force: true }).catch(() => {});
    const clips = await populateLibrarySelect();
    let targetClip = state.clipId || initialClipParam;
    if ((!targetClip || !clips.some((c) => (c.clip_id || c.id) === targetClip)) && clips.length > 0) {
      targetClip = chooseInitialClipForDevice(clips);
    }
    if (targetClip) await loadClip(targetClip);
    if (typeof tokenPoseSync !== 'undefined' && tokenPoseSync) {
      if (tokenPoseSync._running) tokenPoseSync.onServerReconnected().catch(() => {});
      else tokenPoseSync.start();
    }
  } catch (err) {
    state.error = err;
    showError(err.message || String(err));
  }
}

async function runRealtimeBench(durationSec = 2.0) {
  if (!state.ready) {
    await window.__MICRO6DOF_TEST__.waitReady(15000);
  }
  const durMs = Math.max(250, Number(durationSec) * 1000);
  const usingNativeMedia = Boolean(state.nativePlayerV2Active || state.nativeHdrMetalActive);
  const wasPaused = usingNativeMedia ? !state.nativeHdrPlaying : video.paused;
  if (!usingNativeMedia) {
    video.loop = true;
    try {
      await video.play();
      armRvfc();
    } catch (_) {}
  } else if (!state.nativeHdrPlaying) {
    state.nativeHdrPlaying = true;
    pushNativeHdrPlaybackUpdate({ playing: true });
  }

  await new Promise((r) => setTimeout(r, 150));

  const q0 = (!usingNativeMedia && video.getVideoPlaybackQuality)
    ? video.getVideoPlaybackQuality()
    : { droppedVideoFrames: 0 };
  const deltas = [];
  state._benchActive = true;
  const t0 = performance.now();
  let tPrev = t0;

  await new Promise((resolve) => {
    const step = (now) => {
      const elapsed = now - t0;
      if (elapsed >= durMs) {
        resolve();
        return;
      }
      deltas.push(now - tPrev);
      tPrev = now;
      const t = elapsed / 1000;
      setPose(0.25 * Math.sin(t * 2.4), 0.15 * Math.cos(t * 1.9), 0.15 * Math.sin(t * 1.5), true);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });

  state._benchActive = false;
  wakeWebviewLoop();
  const totalSec = Math.max(0.001, (performance.now() - t0) / 1000);
  const q1 = (!usingNativeMedia && video.getVideoPlaybackQuality)
    ? video.getVideoPlaybackQuality()
    : { droppedVideoFrames: 0 };

  if (!usingNativeMedia) {
    if (wasPaused) video.pause();
  } else if (wasPaused) {
    state.nativeHdrPlaying = false;
    pushNativeHdrPlaybackUpdate({ playing: false });
  }
  updatePlayButtonHud();

  const sorted = [...deltas].sort((a, b) => a - b);
  const mean = sorted.reduce((acc, v) => acc + v, 0) / Math.max(1, sorted.length);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || 0;
  const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] || 0;

  return {
    fps: +(deltas.length / totalSec).toFixed(2),
    frameCount: deltas.length,
    meanFrameMs: +mean.toFixed(2),
    p95FrameMs: +p95.toFixed(2),
    p99FrameMs: +p99.toFixed(2),
    maxFrameMs: +(sorted[sorted.length - 1] || 0).toFixed(2),
    droppedVideoFrames: Math.max(0, (q1.droppedVideoFrames || 0) - (q0.droppedVideoFrames || 0)),
    viewMode: state.viewMode,
    envId: state.envId,
  };
}

// Feeds the spatial audio listener with the head pose and the window position (cheap; no-op until unlocked).
function updateSpatialAudioFrame() {
  if (!spatialAudio.ctx) return;
  if (renderer?.deviceTier && spatialAudio.lowPower !== Boolean(renderer.deviceTier.isMobilePerf)) {
    spatialAudio.setLowPower(Boolean(renderer.deviceTier.isMobilePerf));
  }
  const nativeMedia = Boolean(state.nativePlayerV2Active || state.nativeHdrMetalActive);
  let headPos = null;
  let headQuat = null;
  const tel = state.nativePoseTelemetry;
  if (state.nativePlayerV2Active && tel?.headPos && tel?.headQuat) {
    headPos = [tel.headPos[0], tel.headPos[1], tel.headPos[2]];
    headQuat = [tel.headQuat[0], tel.headQuat[1], tel.headQuat[2], tel.headQuat[3]];
  } else if (renderer?.worldCamera) {
    const cam = renderer.worldCamera;
    headPos = [cam.position.x, cam.position.y, cam.position.z];
    headQuat = [cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w];
  }
  const c = renderer?._winCenterWScratch;
  const windowPos = c ? [c.x, c.y, c.z] : null;
  const playing = nativeMedia ? Boolean(state.nativeHdrPlaying) : !video.paused;
  const clipAudible = Boolean(state.meta?.has_audio) && !video.muted && playing && !state.bulletActive;
  const clipTimeSec = nativeMedia
    ? Number(state.nativeHdrTimeSec || 0)
    : Number(video.currentTime || 0);
  const dialogueDucking = state.rawMeta?.dialogue_ducking || state.meta?.dialogue_ducking || null;
  spatialAudio.update({
    headPos,
    headQuat,
    windowPos,
    clipAudible,
    useClipRouting: !nativeMedia,
    clipTimeSec,
    dialogueDucking,
  });
}

function hasConnectedGamepad() {
  try {
    const pads = navigator.getGamepads?.();
    if (!pads) return false;
    for (let i = 0; i < pads.length; i++) {
      if (pads[i]) return true;
    }
  } catch (_) {}
  return false;
}

function isSbsVrOverlayInteractiveNow() {
  // Non-native transparent WebGL2 overlay fallback still requires active WebView rAF in SBS.
  if (!isNativeVrOverlayActive()) return true;
  // Ensure at least one initial SBS frame clears WebGL canvas & registers native VR overlay quads.
  if (!state._nativeVrOverlaySentActive) return true;
  if (
    vrBoxUi._dockVisible
    || Boolean(vrBoxUi.activePanel)
    || vrBoxUi.touchPanelOpen
    || vrBoxUi.calibOpen
    || vrBoxUi.serverOpen
  ) {
    return true;
  }
  const now = performance.now();
  if (Number(vrBoxUi._toastUntilMs || 0) > now) return true;
  const gs = vrBoxUi.gazeState;
  if (gs && (
    (gs.capsuleAlpha || 0) > 0.002
    || (gs.drawerAlpha || 0) > 0.002
    || (gs.recenterAlpha || 0) > 0.002
    || Boolean(gs.reticleVisible)
    || (gs.dwellProgress || 0) > 0.001
  )) {
    return true;
  }
  // Looking down toward the folded leg-view summon badge -> wake 60fps immediately for zero-lag dwell!
  if (_lastNativeVrFwdY < -0.26) return true;
  if (hasConnectedGamepad()) return true;
  return false;
}

function runIdleNativeSbsGazeStep() {
  if (!state.nativePlayerV2Active || state.viewMode !== 'sbs' || captureMode || state._benchActive) return;
  const now = performance.now();
  const dtSec = _lastIdleSbsGazeMs > 0
    ? Math.max(0.008, Math.min(0.12, (now - _lastIdleSbsGazeMs) * 0.001))
    : (1 / 12);
  _lastIdleSbsGazeMs = now;
  _webviewSbsIdleTicks++;
  try {
    const bulletStandbyReady = Boolean(state.bulletActive && state.meta && renderer?.bulletTime?.ready);
    if (state.ready || bulletStandbyReady) {
      renderCurrentFrame(false, dtSec);
      updateSpatialAudioFrame();
      updateTheaterDim(dtSec);
    }
  } catch (err) {
    console.error('[micro6dof] idle SBS gaze step error (recovered):', err);
  }
  if (needsActiveWebviewRaf()) {
    wakeWebviewLoop();
  }
}

function needsActiveWebviewRaf() {
  if (!state.nativePlayerV2Active || captureMode || state._benchActive || !state.ready) {
    return true;
  }
  if (state.viewMode === 'sbs' && isSbsVrOverlayInteractiveNow()) return true;
  if (state.replayActive) return true;
  if (state._pendingRafPngResolve) return true;
  if (renderer?.avatarManager?.isSpeaking?.()) return true;
  const dimTarget = computeTheaterDimTarget();
  const dimTargetClamped = +Math.max(0.2, Math.min(1.0, Number(dimTarget) || 1.0)).toFixed(3);
  if (Math.abs(dimTarget - theaterDimValue) >= 0.002 || Math.abs(theaterDimPushed - dimTargetClamped) > 1e-4) {
    return true;
  }
  return false;
}

function needsSlowWebviewTimer() {
  if (!state.nativePlayerV2Active || !state.ready || captureMode) return false;
  if (spatialAudio.ctx && spatialAudio.ctx.state === 'running' && spatialAudio.isEnabled?.()) return true;
  if (devTelemetryVisible && !state.hudHidden && !document.body.classList.contains('is-hud-hidden') && state.viewMode !== 'sbs') {
    return true;
  }
  return false;
}

function runSlowWebviewHousekeepingTick() {
  _webviewSlowTimerId = 0;
  _webviewSlowTimerTicks++;
  try {
    if (needsActiveWebviewRaf()) {
      scheduleNextWebviewTick();
      return;
    }
    if (devTelemetryVisible) {
      updatePoseHud(false);
    }
    updateSpatialAudioFrame();
    updateTheaterDim(0.25);
  } catch (err) {
    console.error('[micro6dof] slow webview tick error (recovered):', err);
  } finally {
    scheduleNextWebviewTick();
  }
}

function scheduleNextWebviewTick() {
  if (_webviewRafId || _webviewSlowTimerId) return;
  if (needsActiveWebviewRaf()) {
    _webviewRafParked = false;
    _webviewLoopMode = 'raf';
    _webviewRafId = requestAnimationFrame(rafLoop);
    return;
  }
  if (needsSlowWebviewTimer()) {
    _webviewRafParked = false;
    _webviewLoopMode = 'slow_timer';
    _webviewSlowTimerId = setTimeout(runSlowWebviewHousekeepingTick, 250);
    return;
  }
  _webviewRafParked = true;
  _webviewLoopMode = 'parked';
}

function wakeWebviewLoop() {
  if (!_webviewLoopStarted) return;
  if (_webviewSlowTimerId && needsActiveWebviewRaf()) {
    clearTimeout(_webviewSlowTimerId);
    _webviewSlowTimerId = 0;
  }
  if (!_webviewRafId && !_webviewSlowTimerId) {
    scheduleNextWebviewTick();
  }
}

function rafLoop(now) {
  _webviewRafId = 0;
  _webviewRafTicks++;
  try {
    const dtSec = recordFrameDelta(now);
    if (!state._benchActive) {
      const bulletStandbyReady = Boolean(state.bulletActive && state.meta && renderer?.bulletTime?.ready);
      if (state.ready || bulletStandbyReady) {
        renderCurrentFrame(false, dtSec);
        updatePoseHud(false);
        updateSpatialAudioFrame();
        updateTheaterDim(dtSec);
        renderer?.spatialEnv?.tickAlive?.(now / 1000);
      } else if ((state.viewMode === 'sbs' || Boolean(renderer?.avatarManager?.hasVisibleAvatars?.(false))) && !captureMode) {
        // Deadlock-free 60fps standby rendering for VR SBS & active spatial digital humans!
        renderStandbyFrame(dtSec);
      }
    }
  } catch (err) {
    console.error('[micro6dof] rafLoop frame error (recovered):', err);
  } finally {
    scheduleNextWebviewTick();
  }
}

window.__MICRO6DOF_TEST__ = {
  waitReady(timeoutMs = 20000) {
    if (state.ready && state.meta) {
      return Promise.resolve({
        clipId: state.clipId,
        width: canvas.width,
        height: canvas.height,
        frameCount: state.meta.num_frames,
        schema: state.meta.schema,
        viewMode: state.viewMode,
        envId: state.envId,
      });
    }
    if (state.error) return Promise.reject(state.error);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for micro6dof player (${timeoutMs} ms)`));
      }, timeoutMs);
      state._readyWaiters.push({
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
    });
  },
  setPose: (dxM, dyM, dzM) => setPose(dxM, dyM, dzM, true),
  getPose,
  setHeadPose: (opts, extra = null) => {
    const res = setHeadPose(opts, true);
    if (extra && extra.saveAsHome) {
      state.monoHomePose = sanitizeHomePose(poseController.getManualPoseSnapshot());
      saveCurrentClipSceneTuning({ immediate: true });
    }
    return res;
  },
  getMonoHomePose: () => ({ ...state.monoHomePose }),
  getClipSceneTuning: (clipId = state.clipId, envId = state.envId) => getSavedClipSceneTuning(clipId, envId),
  resetCurrentClipSceneToSmartDefault: (opts = {}) => resetCurrentClipSceneToSmartDefault({ toast: false, ...opts }),
  getTokenSyncStatus: () => tokenPoseSync.getStatus(),
  pushTokenSyncNow: (opts = {}) => tokenPoseSync.pushNow(opts),
  pullTokenSyncNow: (opts = {}) => tokenPoseSync.pullNow(opts),
  setDisplayOrientation: (mode, opts = {}) => applyDisplayOrientationMode(mode, { persist: opts.persist !== false, toast: false }),
  getDisplayOrientation: () => state.orientationMode,
  getLastWatchedState: () => ({ clipId: readSavedLastClipId(), envId: readSavedLastEnvId() }),
  getSmartSceneMatch: () => (renderer?._lastSmartSceneMatch || null),
  getTrackingProfile: () => trackingProfile,
  getHeadPose,
  getSubjectCloseUpLimitM: () => (renderer ? renderer.getSubjectCloseUpLimitM() : null),
  syncSubjectCloseUpLimit: () => syncSubjectCloseUpLimit(),
  setViewMode,
  getViewMode: () => state.viewMode,
  setImmersiveTheater: (enabled, immediate = true) => setImmersiveTheater(enabled, { immediate, user: true }),
  getImmersiveTheater: () => Boolean(state.immersiveTheater),
  setVideoBgRemoved: (enabled) => setVideoBgRemoved(enabled, { toast: false }),
  getVideoBgRemoved: () => Boolean(state.videoBgRemoved),
  toggleVideoBgRemoved: () => toggleVideoBgRemoved({ toast: false }),
  setPlaybackRate: (rate) => setPlaybackRate(rate, { toast: false }),
  getPlaybackRate: () => state.playbackRate,
  cyclePlaybackRate: () => cyclePlaybackRate({ toast: false }),
  PLAYBACK_SPEED_PRESETS,
  getRoomShellInfo: () => renderer?.spatialEnv?.getRoomShellInfo?.() || null,
  getAirWallState: () => getActiveAirWallState(),
  getRoomWalkableBounds: (envId = state.envId) => getRoomWalkableBounds(envId),
  getRoomVantagePresets: (envId = state.envId) => getRoomVantagePresets(envId),
  getSpatialEnvCatalog: () => getSpatialEnvCatalog(),
  refreshRoomsManifest: (opts = {}) => refreshOnlineSpatialRooms(opts),
  getAvatarState: () => renderer?.avatarManager?.getStateSnapshot?.() || null,
  addAvatar: (avatarId, opts = {}) => renderer?.avatarManager?.addAvatar?.(avatarId, opts),
  removeAvatar: (instanceId) => renderer?.avatarManager?.removeAvatar?.(instanceId),
  clearAvatars: () => renderer?.avatarManager?.clearAvatars?.(),
  updateAvatar: (instanceId, patch = {}) => renderer?.avatarManager?.updateAvatar?.(instanceId, patch),
  resetAvatarPlacement: (instanceId) => renderer?.avatarManager?.resetAvatarPlacement?.(instanceId),
  getAvatarHdrState: () => renderer?.avatarManager?.getHdrUniformsSnapshot?.() || null,
  setPlacementTarget: (targetId) => setPlacementTarget(targetId),
  getPlacementTarget: () => state.placementTarget || 'video',
  speakAvatar: (instanceId, text, opts = {}) => {
    const r = renderer?.avatarManager?.speakAvatar?.(instanceId, text, opts);
    wakeWebviewLoop();
    return r;
  },
  stopAvatarSpeech: () => renderer?.avatarManager?.stopSpeech?.(),
  getWebviewRafState: () => ({
    parked: Boolean(_webviewRafParked),
    mode: _webviewLoopMode,
    rafTicks: _webviewRafTicks,
    timerTicks: _webviewSlowTimerTicks,
    sbsIdleTicks: _webviewSbsIdleTicks,
  }),
  setShowAvatarsInVr: (enabled) => {
    const res = renderer?.avatarManager?.setShowAvatarsInVr?.(enabled);
    syncNativePlayerV2ViewConfig();
    syncNativePlayerV2Avatars();
    return res;
  },
  getNativeVrOverlayState: () => ({
    supported: Boolean(state.supportsNativeVrOverlay),
    active: isNativeVrOverlayActive(),
    sentActive: Boolean(state._nativeVrOverlaySentActive),
    vrGazePoseSource: state._lastVrGazeFromNative ? 'native_sot' : 'js_pose',
  }),
  setHudHidden: (hidden) => setHudHidden(hidden),
  setEnvironment,
  getSpatialAudioState: () => spatialAudio.getDebugState(),
  getSpatialAudioEngine: () => spatialAudio,
  getTheaterDim: () => ({ level: theaterDimLevel, value: theaterDimValue, target: computeTheaterDimTarget() }),
  setTheaterDimLevel: (lv) => setTheaterDimLevel(lv),
  forceTheaterDimPlaying: (on) => { theaterDimForce = on === null || on === undefined ? null : Boolean(on); wakeWebviewLoop(); return theaterDimForce; },
  setSpatialAudioEnabled: (on) => { spatialAudio.unlock(); const r = spatialAudio.setEnabled(on); updateAmbienceButtonHud(); wakeWebviewLoop(); return r; },
  getEnvironment: () => state.envId,
  setVrCalib: (partial) => {
    const clean = (partial && typeof partial === 'object') ? { ...partial } : partial;
    if (clean && typeof clean === 'object') {
      if ('windowDistM' in clean) {
        const isNull = clean.windowDistM === null || clean.windowDistM === undefined;
        state.explicitCalibOverrides.windowDistM = !isNull;
        if (isNull) clean.windowDistM = DEFAULT_VR_CALIB.windowDistM;
      }
      if ('windowScale' in clean) {
        const isNull = clean.windowScale === null || clean.windowScale === undefined;
        state.explicitCalibOverrides.windowScale = !isNull;
        if (isNull) clean.windowScale = DEFAULT_VR_CALIB.windowScale;
      }
    }
    return vrBoxUi.updateCalib(clean, false);
  },
  getVrCalib: () => vrBoxUi.getCalib(),
  setPlacementPose: (pose, opts = {}) => applyPlacementPose(pose, { persist: opts.persist !== false, alignManualView: Boolean(opts.alignManualView), toast: false }),
  applyPlacementPreset: (presetId, opts = {}) => applyPlacementPreset(presetId, { persist: opts.persist !== false, alignManualView: opts.alignManualView !== false, toast: false }),
  getPlacementPose: () => ({ ...state.placementPose }),
  getPlacementByPosture: () => JSON.parse(JSON.stringify(state.placementByPosture || {})),
  resetPlacementPose: (opts = {}) => resetPlacementPose({ persist: opts.persist !== false, alignManualView: opts.alignManualView !== false, toast: false }),
  setDragPlaceMode: (enabled) => setDragPlaceMode(enabled),
  getDragPlaceMode: () => Boolean(state.dragPlaceMode),
  getPlacementBounds: () => getActivePlacementBounds(),
  bringPlacementInFrontOfViewer: (opts = {}) => bringPlacementInFrontOfViewer({ persist: opts.persist !== false }),
  dragPlacePan: (dx, dy, dz) => applyViewerRelativePlacementDelta(dx, dy, dz, { persist: false, fromDrag: true }),
  toggleMonoMoreMenu: (open) => toggleMonoMoreMenu(open),
  toggleBulletMoreMenu: (open) => toggleBulletMoreMenu(open),
  applyHdrSimpleMode: (mode, opts = {}) => applyHdrSimpleMode(mode, { persist: opts.persist !== false, toast: false }),
  setWideAngleMode: (mode, persist = false) => applyWideAngleMode(mode, persist),
  getWideAngleMode: () => (renderer ? renderer.wideAngleMode : readWideAngleMode()),
  cycleLibraryClip: (delta = 1) => cycleLibraryClip(delta),
  getDebugHandles: () => ({ renderer, state, vrBoxUi, poseController }),
  getWindowWorldTransform: () => (renderer ? renderer.getWindowWorldTransform() : null),
  getActiveTargetWorldTransform: () => (renderer ? renderer.getActiveTargetWorldTransform() : null),
  setPlaybackQuality,
  getPlaybackQuality: () => state.qualityPreference,
  setHdrEnabled,
  setHdrTuning: (partial, opts = {}) => applyHdrTuning(partial, { persist: opts.persist !== false, toast: false }),
  getHdrTuning: () => ({ ...state.hdrTuning }),
  applyHdrTuningPreset: (presetId, opts = {}) => applyHdrTuningPreset(presetId, { persist: opts.persist !== false, toast: false }),
  toggleHdrTuneModal: (open) => toggleHdrTuneModal(open),
  refreshHdrCapability,
  getHdrState: () => ({
    hdrCapable: Boolean(state.hdrCapable),
    hdrCapabilityReason: state.hdrCapabilityReason,
    hdrEnabled: Boolean(state.hdrCapable && state.hdrEnabled),
    usingHdrStream: Boolean(state.usingHdrStream),
    hasHdrStream: Boolean(state.meta?.hdr_video_url),
    hdrRenderMode: renderer?.getHdrRenderMode?.() ?? 0,
    hdrEngineKind: state.hdrEngineKind,
    nativeHdrMetalActive: Boolean(state.nativeHdrMetalActive),
    nativeHdr3dgsActive: Boolean(state.nativeHdr3dgsActive),
    nativePlayerV2Active: Boolean(state.nativePlayerV2Active),
    nativePlayerV2Mode: state.nativePlayerV2Mode,
    nativeCapabilities: { ...state.nativeCapabilities },
    hdrTuning: { ...state.hdrTuning },
    hdrDiagnostics: renderer?.getHdrDiagnostics?.() || null,
    hdrCalibResult: state.hdrCalibResult,
  }),
  openVrPanel: (panelId, opts) => vrBoxUi.openPanel(panelId, opts),
  closeVrPanel: () => vrBoxUi.closePanel(),
  summonVrDock: (headPos, headQuat) => vrBoxUi.summonDock(headPos || state.headPos, headQuat || state.headQuat),
  toggleVrTouchPanel: (open) => vrBoxUi.toggleTouchPanel(open),
  injectDeviceMotionSample: (ev) => {
    poseController.ingestDeviceMotionSample(ev);
    if (state.ready) renderCurrentFrame(false);
    return getHeadPose();
  },
  getVrAutoAlignState: () => vrAutoAlign.getState(),
  setVrAutoAlignEnabled: (on) => { vrAutoAlign.enabled = Boolean(on); if (!on) vrAutoAlign.disarm(); return vrAutoAlign.enabled; },
  getVrStatusNotices: () => vrStatusNotices.getState(),
  getScreenWakeLockState: () => screenWakeLock.getState(),
  getVrRemoteInputLog: () => vrRemoteInput.getLog(),
  getMonoToastState: () => monoToast.getState(),
  getVrUiState: () => ({
    activePanel: vrBoxUi.activePanel,
    serverSubTab: vrBoxUi.serverSubTab,
    calibSubTab: vrBoxUi.calibSubTab,
    dockVisible: vrBoxUi._dockVisible,
    dockFolded: vrBoxUi._dockFolded,
    touchPanelOpen: vrBoxUi.touchPanelOpen,
    isQiyu: vrBoxUi.isQiyu,
    keyboardText: vrBoxUi.keyboardText,
    gazeState: { ...vrBoxUi.gazeState },
  }),
  recenter: (opts) => { recenterAll(opts); return getHeadPose(); },
  recenterLieDown: () => { recenterAll({ lieDown: true, postureMode: 'supine' }); return getHeadPose(); },
  setPostureMode: (mode, opts = {}) => {
    const next = applyPostureMode(mode, { persist: opts.persist !== false, recenterNow: opts.recenterNow !== false, toast: Boolean(opts.toast) });
    return { postureMode: next, headPose: getHeadPose() };
  },
  getPostureMode: () => poseController.getPostureMode(),
  captureRafPngDataUrl,
  triggerDeviceSelfProbeUpload,
  injectNativePoseSample: (ev, opts = {}) => {
    poseController.ingestNativePoseSample(ev);
    if (!opts?.skipNativeBridge) {
      pushNativeV2ReplayPoseSample(ev);
    }
    if (state.ready) renderCurrentFrame(false);
    return getHeadPose();
  },
  injectNativeImuSample: (ev, opts = {}) => {
    poseController.ingestNativeImuSample(ev);
    if (!opts?.skipNativeBridge) {
      pushNativeV2ReplayImuSample(ev);
    }
    if (state.ready) renderCurrentFrame(false);
    return getHeadPose();
  },
  startReplayTrace: (traceOrPreset, opts) => {
    const res = poseController.startReplayTrace(traceOrPreset, opts);
    state.replayActive = Boolean(res.ok);
    updateReplayButton();
    if (state.ready) renderCurrentFrame(false);
    wakeWebviewLoop();
    return res;
  },
  stopReplayTrace: () => {
    poseController.stopReplayTrace();
    state.replayActive = false;
    if (state.nativePlayerV2Active) {
      clearNativeV2ManualPoses();
      pushNativeResetTracking(
        'replay_stop',
        poseController.nativeMode || state.trackingPreference || 'world',
        getActivePostureMode(),
        { isolateEval: false }
      );
    }
    updateReplayButton();
    if (state.ready) renderCurrentFrame(false);
  },
  seekFrame,
  readCoverageStats,
  measureStereoCoverage: () => {
    if (!renderer || !state.ready) return null;
    const sampled = poseController.sample(performance.now());
    const res = renderer.measureStereoCoverage(sampled.pos, sampled.quat);
    renderCurrentFrame(false);
    return res;
  },
  captureInteriorDataUrl,
  captureStereoEyeDataUrls: () => {
    if (!renderer || !state.ready) throw new Error('Player is not ready for stereo capture');
    const sampled = poseController.sample(performance.now());
    const res = renderer.captureStereoEyeDataUrls(sampled.pos, sampled.quat);
    renderCurrentFrame(false);
    return res;
  },
  loadClip,
  enterBulletTime,
  exitBulletTime,
  isBulletMomentPrewarmed: (moment, opts = {}) => (
    ((canUseNativePlayerV2() && state.nativeCapabilities?.supportsNative3dgs !== false) || canUseNativeMetal3dgs())
      ? isNativeBulletMomentPrewarmed(moment, opts.placementMode || state.bulletPlacementMode || 'full')
      : Boolean(renderer?.isBulletMomentPrewarmed?.(moment, { urlResolver: apiUrl, ...opts }))
  ),
  maybePrewarmNearestBulletMoment: (force = true) => maybePrewarmNearestBulletMoment(force),
  setDevTelemetryVisible: (visible, opts = {}) => setDevTelemetryVisible(visible, opts),
  getDevTelemetryVisible: () => Boolean(devTelemetryVisible),
  getRoomScanner: () => roomScanner,
  toggleRoomScanModal: (open) => toggleRoomScanModal(open),
  synthesizeTestRoomSweepFrames,
  setBulletTimeTransform: (opts) => {
    const res = renderer ? renderer.setBulletTimeTransform(opts) : null;
    syncNativePlayerV2ViewConfig();
    updateBulletUi();
    if (state.ready) renderCurrentFrame(false);
    return res;
  },
  syncBulletTimeSort: async () => {
    if (!renderer) return;
    renderCurrentFrame(false);
    await renderer.syncBulletTimeSort();
    renderCurrentFrame(false);
  },
  getBulletTimeState: () => (renderer ? renderer.getBulletTimeState() : null),
  runRealtimeBench,
  getDisplayMetrics: () => poseController.displayMetrics,
  getServerBaseUrl: () => state.activeFetchBaseUrl || state.serverBaseUrl,
  getServerState: () => ({
    serverBaseUrl: state.serverBaseUrl,
    activeFetchBaseUrl: state.activeFetchBaseUrl,
    usingNativeProxy: state.usingNativeProxy,
    hasToken: Boolean(state.serverToken),
  }),
  getOtaSummary: () => (otaUpdater ? otaUpdater.getSummary() : null),
  checkOtaUpdate: (opts) => runMicro6dofOtaCheck(opts || { manual: true, applyNow: false }),
  refreshLocalCacheStatus,
  clearLocalCache,
  clearWebAssetCaches,
  isSlimClientBundleShell,
  startNativeWorld: (opts) => poseController.startNativeWorld(opts),
  startNativeReplay: (opts) => poseController.startNativeReplay(opts),
  getStats() {
    const pose = getPose();
    const head = getHeadPose();
    const stereo = renderer ? renderer.getLastStereoState() : null;
    return {
      ready: state.ready,
      clipId: state.clipId,
      width: canvas.width,
      height: canvas.height,
      fps: state.fps,
      viewMode: state.viewMode,
      envId: state.envId,
      renderDiag: renderer?.getRenderDiagnostics?.() || null,
      immersiveTheater: Boolean(state.immersiveTheater),
      hudHidden: Boolean(state.hudHidden),
      poseSource: head.source,
      trackingState: head.trackingState,
      nightModeActive: poseController.nightModeActive,
      nightFallbackActive: poseController.nightFallbackActive,
      relocAbsorbedCount: poseController.relocAbsorbedCount,
      relocBlendedCount: poseController.relocBlendedCount,
      occluderDampedCount: poseController.occluderDampedCount,
      stationaryOccluderAbsorbedCount: poseController.stationaryOccluderAbsorbedCount,
      lastStationaryConf: poseController.lastStationaryConf,
      lastLinAccMag: poseController.lastLinAccMag,
      hdrCapable: Boolean(state.hdrCapable),
      hdrEnabled: Boolean(state.hdrCapable && state.hdrEnabled),
      usingHdrStream: Boolean(state.usingHdrStream),
      hdrRenderMode: renderer?.getHdrRenderMode?.() ?? 0,
      hdrEngineKind: state.hdrEngineKind,
      nativeHdrMetalActive: Boolean(state.nativeHdrMetalActive),
      nativeHdr3dgsActive: Boolean(state.nativeHdr3dgsActive),
      nativePlayerV2Active: Boolean(state.nativePlayerV2Active),
      nativePlayerV2Mode: state.nativePlayerV2Mode,
      nativeCapabilities: { ...state.nativeCapabilities },
      vrCalib: vrBoxUi.getCalib(),
      placementPose: { ...state.placementPose },
      stereoState: stereo,
      activeShotId: stereo?.activeShotId ?? null,
      windowRect: renderer ? renderer.getWindowScreenRect() : null,
      uncoveredPixels: state.uncoveredPixels,
      interiorPixels: state.interiorPixels,
      borderUncovered: { ...state.borderUncovered },
      activePose: {
        ...pose,
        virt: [...state.virtPose],
        head,
      },
      route: state.meta?.route ?? null,
      codec: state.meta?.codec ?? null,
      deviceTier: renderer?.deviceTier?.id ?? 'unknown',
      usingMobileStream: Boolean(state.usingMobileStream),
      cooptState: {
        hasHdrStats: Boolean(state.meta?.hdr_stats),
        hasRealScaleOptics: Boolean(state.meta?.real_scale_optics),
        usingNativeHdSpz: Boolean(state.usingNativeHdSpz),
      },
      frameCount: state.frameCount,
      softDegrade: 0,
    };
  },
};

function computeLiveDistToSubjectM() {
  if (!state.nativePlayerV2Active) {
    const diag = renderer?.getLastStereoState?.()?.portalDiagnostics;
    if (Number.isFinite(diag?.dPhysToSubjectM) && diag.dPhysToSubjectM > 0.01) {
      return Math.max(0.08, diag.dPhysToSubjectM);
    }
  }
  const hp = state.headPos || [0, 0, 0];
  const p = state.placementPose || {};
  const winDistM = Number.isFinite(state._lastNativeWindowDistM) && state._lastNativeWindowDistM > 0.2
    ? state._lastNativeWindowDistM
    : (Number.isFinite(renderer?.winMetrics?.winDistM) ? renderer.winMetrics.winDistM : 1.58);
  const baseY = Number.isFinite(state._lastNativeBaseYOffsetM)
    ? state._lastNativeBaseYOffsetM
    : (Number.isFinite(renderer?._lastSmartSceneMatch?.baseYOffsetM) ? renderer._lastSmartSceneMatch.baseYOffsetM : 0);
  const sx = Number(p.offsetX) || 0;
  const sy = baseY + (Number(p.offsetY) || 0);
  const sz = -winDistM + (Number(p.offsetZ) || 0);
  const d3 = Math.hypot((hp[0] || 0) - sx, (hp[1] || 0) - sy, (hp[2] || 0) - sz);
  return Number.isFinite(d3) ? Math.max(0.08, Math.min(4.5, d3)) : 1.20;
}

bindMicro6dofControls({
  canvas,
  clipSelect,
  envSelect,
  sliderZ,
  btnPlayPause,
  btnAudio,
  btnReset,
  btnGyro,
  btnVrSbs,
  btnImmersive,
  btnBoxFrame,
  btnReplay,
  btnBulletTime,
  presetButtons,
  getPose,
  onPoseDelta(dx, dy, dz) {
    moveInteractivePose(dx, dy, dz);
  },
  onSetPose(dx, dy, dz) {
    setPose(dx, dy, dz, true);
  },
  onSetZ(zForwardM) {
    setInteractiveZ(zForwardM);
  },
  onVideoPinchDelta(factor) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    const dPhys = computeLiveDistToSubjectM();
    // Distance-proportional 1:1 physical approach speed (works identically on WebGL2 AND iOS/Android Native V2!):
    // smoothly reduces step size at close range (down to ~0.06m/e-fold near subject) so close-up zooming matches
    // real physical walking instead of feeling hyper-fast!
    const stepGain = Math.min(0.54, Math.max(0.06, dPhys * 0.34));
    const dz = Math.log(factor) * stepGain;
    moveInteractivePose(0, 0, dz);
  },
  getPanScale() {
    const dPhys = computeLiveDistToSubjectM();
    const diag = !state.nativePlayerV2Active ? renderer?.getLastStereoState?.()?.portalDiagnostics : null;
    const mZoom = Math.max(1.0, Number.isFinite(diag?.macroZoom) ? diag.macroZoom : 1.0);
    // Smoothly increase lateral scan precision as you approach the subject on BOTH WebGL2 and Native Metal/GLES!
    return Math.max(0.06, Math.min(1.0, (dPhys / 1.05) / mZoom));
  },
  onLookDelta(dYawDeg, dPitchDeg) {
    poseController.addManualLookDelta(dYawDeg, dPitchDeg);
    const snap = poseController.getManualPoseSnapshot();
    state.monoHomePose = sanitizeHomePose(snap);
    pushNativeV2InteractivePose(snap);
    saveCurrentClipSceneTuning({ immediate: false });
    if (state.ready) renderCurrentFrame(false);
    updatePoseHud(true);
  },
  onLookEnd() {
    state.monoHomePose = sanitizeHomePose(poseController.getManualPoseSnapshot());
    saveCurrentClipSceneTuning({ immediate: true });
  },
  onReset() {
    recenterAll();
  },
  onTogglePlay() {
    if (!state.ready) return;
    if (state.nativeHdrMetalActive) {
      state.nativeHdrPlaying = !state.nativeHdrPlaying;
      pushNativeHdrPlaybackUpdate({ playing: state.nativeHdrPlaying });
      updatePlayButtonHud();
    } else if (video.paused) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  },
  onToggleAudio() {
    if (!state.ready) return;
    toggleAudioMute();
  },
  onSelectClip(nextId) {
    loadClip(nextId).catch((err) => {
      state.error = err;
      showError(err.message || String(err));
    });
  },
  onSelectEnv(nextEnvId) {
    setEnvironment(nextEnvId);
  },
  onCycleEnv() {
    cycleEnvironment();
  },
  onToggleVrSbs() {
    setViewMode(state.viewMode === 'sbs' ? 'mono' : 'sbs');
  },
  onToggleImmersive() {
    toggleImmersiveTheater();
  },
  onToggleSensor() {
    toggleSensorTracking();
  },
  onToggleBoxFrame() {
    const nextBox = !vrBoxUi.calib.boxFrame || state.immersiveTheater;
    if (nextBox && state.immersiveTheater) {
      setImmersiveTheater(false, { immediate: false, user: true });
    }
    vrBoxUi.updateCalib({ boxFrame: nextBox }, true);
  },
  onToggleReplay() {
    toggleReplayDemo();
  },
  onToggleBulletTime() {
    toggleBulletTime().catch((err) => {
      showError(err?.message || String(err));
    });
  },
  isBulletActive() {
    return Boolean(state.bulletActive);
  },
  onBulletDragState(isDragging) {
    if (renderer?.bulletTime?.setDragging) {
      renderer.bulletTime.setDragging(isDragging);
    }
  },
  onBulletDragDelta(dxPx, dyPx, minDim) {
    if (!renderer || !state.bulletActive) return;
    const cur = renderer.getBulletTimeState();
    const wasOrbiting = Boolean(cur.orbitActive);
    const dYaw = (dxPx / Math.max(240, minDim)) * 88;
    const dY = -(dyPx / Math.max(240, minDim)) * 0.36;
    renderer.setBulletTimeTransform({
      yawDeg: (cur.userYawDeg || 0) + dYaw,
      yOffsetM: (renderer.bulletTime?.userYOffsetM || 0) + dY,
      orbitActive: false,
    });
    syncNativePlayerV2ViewConfig();
    if (wasOrbiting) updateBulletUi();
    if (state.ready) renderCurrentFrame(false);
  },
  onBulletPinchScale(factor) {
    if (!renderer || !state.bulletActive || !Number.isFinite(factor) || factor <= 0) return;
    // Distance-proportional 1:1 physical pinch dolly in Bullet-Time 3DGS (matches video close-up feel on Web + Native V2)
    const dPhys = computeLiveDistToSubjectM();
    const stepGain = Math.min(0.54, Math.max(0.06, dPhys * 0.34));
    const dz = Math.log(factor) * stepGain;
    moveInteractivePose(0, 0, dz);
  },
  isDragPlaceActive() {
    return Boolean(state.dragPlaceMode && state.viewMode !== 'sbs' && !captureMode);
  },
  getDragMode() {
    return (state.dragPlaceMode && state.viewMode !== 'sbs' && !captureMode) ? 'place' : 'translate';
  },
  onPlacementChange() {
    // Placement pose already updated & scheduled for persistence in onDragPlacePan/Rotate
  },
  onDragPlaceRotate(dYawDeg, dPitchDeg) {
    if (!state.dragPlaceMode || state.viewMode === 'sbs') return;
    const targetAv = getActivePlacementTargetAvatar();
    if (targetAv) {
      applyViewerRelativeAvatarDelta(targetAv, 0, 0, 0, { dYawDeg });
      return;
    }
    if (!dragPlaceAccum) dragPlaceAccum = { ...state.placementPose };
    let nextYaw = (Number(dragPlaceAccum.yawDeg) || 0) + (Number(dYawDeg) || 0);
    while (nextYaw > 180) nextYaw -= 360;
    while (nextYaw < -180) nextYaw += 360;
    const nextPitch = Math.max(-95, Math.min(95, (Number(dragPlaceAccum.pitchDeg) || 0) + (Number(dPitchDeg) || 0)));
    dragPlaceAccum.yawDeg = nextYaw;
    dragPlaceAccum.pitchDeg = nextPitch;
    applyPlacementPose(
      { preset: 'custom', yawDeg: nextYaw, pitchDeg: nextPitch },
      { persist: false, alignManualView: false, toast: false, fromDrag: true }
    );
    schedulePlacementPersist();
  },
  onDragPlacePan(dx, dy, dz) {
    if (!state.dragPlaceMode || state.viewMode === 'sbs') return;
    applyViewerRelativePlacementDelta(dx, dy, dz, { persist: false, fromDrag: true });
    if (!getActivePlacementTargetAvatar()) schedulePlacementPersist();
  },
  onDragPlaceEnd() {
    if (!state.dragPlaceMode || state.viewMode === 'sbs') return;
    avatarPlaceAccum = null;
    if (getActivePlacementTargetAvatar()) {
      renderer?.avatarManager?.flushPersist?.();
    } else {
      flushPlacementPersist();
    }
  },
  onCanvasTap() {
    if (state.viewMode === 'sbs') {
      vrBoxUi.handlePhoneSbsTap();
    } else if (state.speedPopoverOpen) {
      toggleSpeedPopover(false);
    } else if (state.monoMoreOpen) {
      toggleMonoMoreMenu(false);
    } else if (state.bulletMoreOpen) {
      toggleBulletMoreMenu(false);
    } else if (
      // Tap the picture to hide / show the HUD in the floating window too, not only in the frameless theater.
      !state.dragPlaceMode &&
      !state.bulletActive &&
      !captureMode &&
      !vrBoxUi.calibOpen &&
      !vrBoxUi.serverOpen &&
      !state.placementOpen
    ) {
      setHudHidden(!state.hudHidden);
    }
  },
  onCanvasLongPress() {
    if (state.viewMode === 'sbs') {
      vrBoxUi.handlePhoneSbsLongPress();
    }
  },
  shouldSuppressDrag() {
    return state.viewMode === 'sbs';
  },
});

window.addEventListener('keydown', (ev) => {
  if (ev.code === 'Escape') {
    if (state.speedPopoverOpen) toggleSpeedPopover(false);
    if (state.dragPlaceMode) setDragPlaceMode(false);
    if (state.monoMoreOpen) toggleMonoMoreMenu(false);
    if (state.bulletMoreOpen) toggleBulletMoreMenu(false);
    if (state.placementOpen) togglePlacementModal(false);
    if (state.hdrTuneOpen) toggleHdrTuneModal(false);
    if (vrBoxUi.touchPanelOpen) vrBoxUi.toggleTouchPanel(false);
    if (state.hudHidden) setHudHidden(false);
  }
});

// Wire Unified Viewing Experience Modal (HDR + Posture + Per-Posture Placement), Compact Submenus & Mono Drag-Placement
if (btnHdr) {
  btnHdr.addEventListener('click', () => {
    setHdrEnabled(!state.hdrEnabled).catch((err) => showError(err?.message || String(err)));
  });
}
if (btnHdrTune) {
  btnHdrTune.addEventListener('click', () => toggleHdrTuneModal(!state.hdrTuneOpen));
}
if (btnPlacement) {
  btnPlacement.addEventListener('click', () => togglePlacementModal(!state.placementOpen));
}
if (btnViewExp) {
  btnViewExp.addEventListener('click', () => togglePlacementModal(!state.placementOpen));
}
if (btnBulletPlacement) {
  btnBulletPlacement.addEventListener('click', () => togglePlacementModal(!state.placementOpen));
}
if (btnDragPlace) {
  btnDragPlace.addEventListener('click', () => setDragPlaceMode(!state.dragPlaceMode));
}
if (btnBulletDragPlace) {
  btnBulletDragPlace.addEventListener('click', () => setDragPlaceMode(!state.dragPlaceMode));
}
if (btnDragPlaceDone) {
  btnDragPlaceDone.addEventListener('click', () => setDragPlaceMode(false));
}
if (btnDragPlaceHere) {
  btnDragPlaceHere.addEventListener('click', () => bringPlacementInFrontOfViewer({ persist: true }));
}
if (btnDragPlaceReset) {
  btnDragPlaceReset.addEventListener('click', () => resetActivePlacementTarget({ persist: true, alignManualView: false, toast: false }));
}

// Unified Stepless press-and-hold Chinese placement controls on #drag-place-banner
// (x-/x+/y+/y-/z+/z-/yaw+/yaw-/scale-/scale+, shared seamlessly by Spatial Video & Digital Humans!)
(() => {
  const placeNudgeBtns = Array.from(document.querySelectorAll('[data-place-nudge]'));
  if (!placeNudgeBtns.length) return;
  const HOLD_DELAY_MS = 110;
  const TAP_STEP_M = 0.08;
  const BASE_SPEED_MPS = 0.55;
  const MAX_SPEED_MPS = 1.65;
  const TAP_STEP_YAW_DEG = 8.0;
  const BASE_SPEED_YAW_DPS = 48.0;
  const MAX_SPEED_YAW_DPS = 135.0;
  const TAP_STEP_SCALE = 0.05;
  const BASE_SPEED_SCALE = 0.35;
  const MAX_SPEED_SCALE = 0.90;
  const RAMP_MS = 520;
  let activeStop = null;

  const cancelAll = () => {
    if (typeof activeStop === 'function') activeStop(false);
  };
  window.addEventListener('blur', cancelAll);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelAll();
  });

  const parseToken = (raw) => {
    const t = String(raw || '').trim().toLowerCase();
    if (t === 'x+') return { kind: 'pos', dx: 1, dy: 0, dz: 0 };
    if (t === 'x-') return { kind: 'pos', dx: -1, dy: 0, dz: 0 };
    if (t === 'y+') return { kind: 'pos', dx: 0, dy: 1, dz: 0 };
    if (t === 'y-') return { kind: 'pos', dx: 0, dy: -1, dz: 0 };
    if (t === 'z+') return { kind: 'pos', dx: 0, dy: 0, dz: 1 };
    if (t === 'z-') return { kind: 'pos', dx: 0, dy: 0, dz: -1 };
    if (t === 'yaw+') return { kind: 'yaw', sign: 1 };
    if (t === 'yaw-') return { kind: 'yaw', sign: -1 };
    if (t === 'scale+') return { kind: 'scale', sign: 1 };
    if (t === 'scale-') return { kind: 'scale', sign: -1 };
    return null;
  };

  for (const btn of placeNudgeBtns) {
    const spec = parseToken(btn.dataset.placeNudge);
    if (!spec) continue;

    const applyStep = (mag) => {
      if (!Number.isFinite(mag) || mag <= 0) return;
      const targetAv = getActivePlacementTargetAvatar();
      if (spec.kind === 'pos') {
        applyViewerRelativePlacementDelta(spec.dx * mag, spec.dy * mag, spec.dz * mag, { persist: false, fromDrag: true });
        if (!targetAv) schedulePlacementPersist();
      } else if (spec.kind === 'yaw') {
        const dYaw = spec.sign * mag;
        if (targetAv) {
          applyViewerRelativeAvatarDelta(targetAv, 0, 0, 0, { dYawDeg: dYaw });
        } else {
          if (!dragPlaceAccum) dragPlaceAccum = { ...state.placementPose };
          let ny = (Number(dragPlaceAccum.yawDeg) || 0) + dYaw;
          while (ny > 180) ny -= 360;
          while (ny < -180) ny += 360;
          dragPlaceAccum.yawDeg = ny;
          applyPlacementPose({ preset: 'custom', yawDeg: ny }, { persist: false, alignManualView: false, toast: false, fromDrag: true });
          schedulePlacementPersist();
        }
      } else if (spec.kind === 'scale') {
        if (targetAv) {
          applyViewerRelativeAvatarDelta(targetAv, 0, 0, 0, { dScale: spec.sign * mag });
        }
      }
    };

    const tapAmt = spec.kind === 'yaw' ? TAP_STEP_YAW_DEG : (spec.kind === 'scale' ? TAP_STEP_SCALE : TAP_STEP_M);
    const baseSpd = spec.kind === 'yaw' ? BASE_SPEED_YAW_DPS : (spec.kind === 'scale' ? BASE_SPEED_SCALE : BASE_SPEED_MPS);
    const maxSpd = spec.kind === 'yaw' ? MAX_SPEED_YAW_DPS : (spec.kind === 'scale' ? MAX_SPEED_SCALE : MAX_SPEED_MPS);

    let rafId = 0;
    let holding = false;
    let pointerId = null;
    let startMs = 0;
    let lastMs = 0;
    let moved = false;
    let lastStopMs = -1e9;

    const stopHold = (allowTapStep = true) => {
      if (!holding) return;
      holding = false;
      lastStopMs = performance.now();
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      btn.classList.remove('is-holding');
      if (pointerId !== null && typeof btn.releasePointerCapture === 'function') {
        try {
          if (btn.hasPointerCapture?.(pointerId)) btn.releasePointerCapture(pointerId);
        } catch (_) {}
      }
      pointerId = null;
      if (activeStop === stopHold) activeStop = null;
      if (allowTapStep && !moved) {
        applyStep(tapAmt);
      }
      avatarPlaceAccum = null;
      if (getActivePlacementTargetAvatar()) {
        renderer?.avatarManager?.flushPersist?.();
      } else {
        flushPlacementPersist();
      }
    };

    const tickHold = (nowMs) => {
      if (!holding) return;
      const heldMs = Math.max(0, nowMs - startMs);
      const dtSec = Math.min(0.05, Math.max(0.004, (nowMs - lastMs) / 1000));
      lastMs = nowMs;
      if (heldMs >= HOLD_DELAY_MS) {
        moved = true;
        const rampT = Math.min(1.0, (heldMs - HOLD_DELAY_MS) / RAMP_MS);
        const smoothT = rampT * rampT * (3.0 - 2.0 * rampT);
        const spd = baseSpd + (maxSpd - baseSpd) * smoothT;
        applyStep(spd * dtSec);
      }
      rafId = requestAnimationFrame(tickHold);
    };

    btn.addEventListener('contextmenu', (ev) => ev.preventDefault());
    btn.addEventListener('pointerdown', (ev) => {
      if (ev.button !== undefined && ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      cancelAll();
      holding = true;
      moved = false;
      pointerId = ev.pointerId ?? null;
      startMs = performance.now();
      lastMs = startMs;
      activeStop = stopHold;
      btn.classList.add('is-holding');
      if (pointerId !== null && typeof btn.setPointerCapture === 'function') {
        try { btn.setPointerCapture(pointerId); } catch (_) {}
      }
      rafId = requestAnimationFrame(tickHold);
    });
    btn.addEventListener('pointerup', (ev) => { ev.stopPropagation(); stopHold(true); });
    btn.addEventListener('pointercancel', () => stopHold(false));
    btn.addEventListener('lostpointercapture', () => stopHold(true));
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (performance.now() - lastStopMs < 350) return;
      applyStep(tapAmt);
      avatarPlaceAccum = null;
      if (getActivePlacementTargetAvatar()) {
        renderer?.avatarManager?.flushPersist?.();
      } else {
        flushPlacementPersist();
      }
    });
  }
})();

// Point 6: One-click Spatial Video Background Removal / Subject Placement toggle (unified with 3DGS scene/full!)
if (btnBgRemove) {
  btnBgRemove.addEventListener('click', () => {
    toggleVideoBgRemoved({ toast: true });
  });
}
updateVideoBgRemovedUi();

// Point 7: Playback Speed Pill + 6-Preset Popover (0.5x / 0.75x / 1.0x / 1.25x / 1.5x / 2.0x)
if (btnSpeed) {
  btnSpeed.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleSpeedPopover();
  });
}
for (const spBtn of speedOptBtns) {
  spBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const rate = Number(spBtn.dataset.playbackRate);
    if (Number.isFinite(rate)) {
      setPlaybackRate(rate, { toast: true });
    }
    toggleSpeedPopover(false);
  });
}
document.addEventListener('click', (ev) => {
  if (!state.speedPopoverOpen) return;
  if (btnSpeed && btnSpeed.contains(ev.target)) return;
  if (speedPopoverEl && speedPopoverEl.contains(ev.target)) return;
  toggleSpeedPopover(false);
});
updatePlaybackSpeedUi();
if (btnMonoMore) {
  btnMonoMore.addEventListener('click', () => toggleMonoMoreMenu());
}
if (btnBulletMore) {
  btnBulletMore.addEventListener('click', () => toggleBulletMoreMenu());
}
if (btnBulletRecenter) {
  btnBulletRecenter.addEventListener('click', () => recenterAll());
}
if (hdrTuneModalEl && hdrTuneModalEl.tagName === 'DETAILS') {
  hdrTuneModalEl.addEventListener('toggle', () => {
    state.hdrTuneOpen = Boolean(hdrTuneModalEl.open);
    if (state.hdrTuneOpen && state.hdrCapable && !state.hdrEnabled) {
      setHdrEnabled(true).catch(() => {});
    }
    if (state.hdrTuneOpen) syncHdrTuningUi();
    updateHdrUi();
    syncNativeScreenBrightness();
  });
}
for (const hdrSimpleBtn of Array.from(document.querySelectorAll('.hdr-simple-btn'))) {
  hdrSimpleBtn.addEventListener('click', () => {
    const mode = hdrSimpleBtn.dataset.hdrSimple || 'off';
    applyHdrSimpleMode(mode, { persist: true, toast: true }).catch((err) => showError(err?.message || String(err)));
  });
}
const bindElClick = (id, fn) => {
  const el = document.getElementById(id);
  if (el) el.addEventListener('click', fn);
};
bindElClick('btn-modal-drag-place', () => setDragPlaceMode(true));
bindElClick('btn-placement-close', () => togglePlacementModal(false));
bindElClick('btn-placement-align', () => recenterAll());
bindElClick('btn-placement-reset', () => resetActivePlacementTarget({ persist: true, alignManualView: false, toast: true }));
bindElClick('btn-placement-smart-reset', () => resetCurrentClipSceneToSmartDefault({ toast: true }));
bindElClick('btn-sync-push-now', () => { triggerManualTokenSyncPush(btnSyncPushNow).catch(() => {}); });
bindElClick('btn-sync-pull-now', () => { triggerManualTokenSyncPull(btnSyncPullNow).catch(() => {}); });
if (btnDragPlacePushSync) {
  btnDragPlacePushSync.addEventListener('click', (ev) => {
    ev.stopPropagation();
    triggerManualTokenSyncPush(btnDragPlacePushSync).catch(() => {});
  });
}
bindElClick('btn-orientation-mode', () => cycleDisplayOrientationMode({ persist: true, toast: true }));
for (const oriBtn of Array.from(document.querySelectorAll('.orient-mode-btn'))) {
  oriBtn.addEventListener('click', () => {
    const mode = oriBtn.dataset.orientationMode || 'landscape_right';
    applyDisplayOrientationMode(mode, { persist: true, toast: true });
  });
}
syncOrientationModeUi();

bindElClick('btn-prev-clip', () => cycleLibraryClip(-1));
bindElClick('btn-next-clip', () => cycleLibraryClip(1));
bindElClick('btn-vr-prev-clip', () => handleVrAction('prevClip'));
bindElClick('btn-vr-next-clip', () => handleVrAction('nextClip'));

for (const wideBtn of Array.from(document.querySelectorAll('.wide-mode-btn'))) {
  wideBtn.addEventListener('click', () => applyWideAngleMode(wideBtn.dataset.wideMode, true));
}

for (const postureBtn of Array.from(document.querySelectorAll('.posture-mode-btn'))) {
  postureBtn.addEventListener('click', () => {
    const mode = postureBtn.dataset.postureMode || 'upright';
    applyPostureMode(mode, { persist: true, recenterNow: true, toast: true });
    if (postureBtn.id && postureBtn.id.startsWith('btn-vts-')) {
      vrBoxUi.toggleTouchPanel(false);
    }
  });
}
bindElClick('btn-posture', () => {
  const cur = poseController.getPostureMode();
  const idx = POSTURE_CYCLE.indexOf(cur);
  const next = POSTURE_CYCLE[(idx + 1) % POSTURE_CYCLE.length];
  applyPostureMode(next, { persist: true, recenterNow: true, toast: true });
});

for (const preBtn of Array.from(document.querySelectorAll('.placement-preset-btn'))) {
  preBtn.addEventListener('click', () => {
    const pid = preBtn.dataset.placementPreset || '';
    if (pid) {
      applyPlacementPreset(pid, { persist: true, alignManualView: false, toast: true });
    }
  });
}
const bindPlacementSlider = (id, key, avatarKey = null) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('input', () => {
    const val = Number(el.value);
    const targetAv = getActivePlacementTargetAvatar();
    if (targetAv && avatarKey && renderer?.avatarManager) {
      avatarPlaceAccum = null;
      renderer.avatarManager.updateAvatar(targetAv.instanceId, { [avatarKey]: val });
      if (state.ready) renderCurrentFrame(false);
      else if (renderer) renderer.renderEnvironmentPreview(state.headPos, state.headQuat);
      return;
    }
    if (!key) return;
    // Never teleport/reset the user's camera when dragging placement sliders (Item #6 anti-chaos fix!)
    applyPlacementPose(
      { preset: 'custom', [key]: val },
      { persist: true, alignManualView: false, toast: false }
    );
  });
};
bindPlacementSlider('place-pitch', 'pitchDeg', null);
bindPlacementSlider('place-yaw', 'yawDeg', 'yawDeg');
bindPlacementSlider('place-roll', 'rollDeg', null);
bindPlacementSlider('place-y', 'offsetY', 'y');
bindPlacementSlider('place-x', 'offsetX', 'x');
bindPlacementSlider('place-z', 'offsetZ', 'z');
bindPlacementSlider('place-scale', null, 'scale');

// Custom Full-Room 6DoF Camera Coordinate & Viewpoint Controls (Mono -> VR seamless handoff)
// Note: pass raw slider coordinates directly into setHeadPose so the renderer applies the single C∞ soft
// air-wall cushion ONCE (zero double-clamping drift, zero slider-thumb fighting near real walls!).
const bindCamPoseSlider = (id, key) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('input', () => {
    const val = Number(el.value);
    if (!Number.isFinite(val)) return;
    const snap = poseController.getManualPoseSnapshot();
    const next = {
      x: key === 'x' ? val : snap.x,
      y: key === 'y' ? val : snap.y,
      z: key === 'z' ? val : snap.z,
      yawDeg: key === 'yawDeg' ? val : snap.yawDeg,
      pitchDeg: key === 'pitchDeg' ? val : snap.pitchDeg,
      rollDeg: snap.rollDeg || 0,
    };
    setHeadPose({
      x: next.x,
      y: next.y,
      z: next.z,
      yawDeg: next.yawDeg,
      pitchDeg: next.pitchDeg,
      rollDeg: next.rollDeg,
    }, true);
    state.monoHomePose = sanitizeHomePose(poseController.getManualPoseSnapshot());
    saveCurrentClipSceneTuning({ immediate: false });
    syncRoom6DofUi(false, id);
  });
};
bindCamPoseSlider('cam-x', 'x');
bindCamPoseSlider('cam-y', 'y');
bindCamPoseSlider('cam-z', 'z');
bindCamPoseSlider('cam-yaw', 'yawDeg');
bindCamPoseSlider('cam-pitch', 'pitchDeg');
bindElClick('btn-cam-pose-origin', () => {
  applyCustomRoomVantage({ x: 0, y: 0, z: 0, yawDeg: 0, pitchDeg: 0, rollDeg: 0 });
  monoToast.show('已回到房间中心', 1200);
});

// VR Long-Press Hand-Control Touch Sheet actions (Item 3)
bindElClick('btn-vts-exit-vr', () => {
  vrBoxUi.toggleTouchPanel(false);
  handleVrAction('exitVr');
});
bindElClick('btn-vts-close', () => vrBoxUi.toggleTouchPanel(false));
bindElClick('btn-vts-prev-clip', () => {
  handleVrAction('prevClip');
  vrBoxUi.toggleTouchPanel(false);
});
bindElClick('btn-vts-next-clip', () => {
  handleVrAction('nextClip');
  vrBoxUi.toggleTouchPanel(false);
});
bindElClick('btn-vts-play', () => handleVrAction('play'));
bindElClick('btn-vts-recenter', () => {
  handleVrAction('recenter');
  vrBoxUi.toggleTouchPanel(false);
});
bindElClick('btn-vts-env', () => handleVrAction('nextEnv'));
bindElClick('btn-vts-immersive', () => {
  handleVrAction('immersive');
  syncTouchSheetUi();
});
bindElClick('btn-vts-bullet', () => {
  handleVrAction('bulletTime');
  syncTouchSheetUi();
});
bindElClick('btn-vts-hdr', () => {
  setHdrEnabled(!state.hdrEnabled).catch((err) => showError(err?.message || String(err)));
});
bindElClick('btn-vts-hdr-tune', () => {
  toggleHdrTuneModal(true);
});
bindElClick('btn-hdr-tune-close', () => toggleHdrTuneModal(false));
bindElClick('btn-hdr-tune-reset', () => resetHdrTuning({ persist: true, toast: true }));
for (const preBtn of Array.from(document.querySelectorAll('.hdr-preset-btn'))) {
  preBtn.addEventListener('click', () => {
    const pid = preBtn.dataset.hdrPreset || '';
    if (pid) applyHdrTuningPreset(pid, { persist: true, toast: true });
  });
}
for (const lockBtn of Array.from(document.querySelectorAll('.hdr-lock-btn'))) {
  lockBtn.addEventListener('click', () => {
    const mode = lockBtn.dataset.hdrLock || 'vr_only';
    applyHdrTuning({ preset: 'custom', brightnessLockMode: mode, autoAmbient: mode === 'system' }, { persist: true, toast: true });
  });
}
const bindHdrSlider = (id, key, extra = {}) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('input', () => {
    const patch = { preset: 'custom', [key]: Number(el.value) };
    if (extra.unlockFromSystem && state.hdrTuning.brightnessLockMode === 'system') {
      patch.brightnessLockMode = 'vr_only';
      patch.autoAmbient = false;
    }
    applyHdrTuning(patch, { persist: true, toast: false });
  });
};
bindHdrSlider('hdr-screen-brightness', 'screenBrightness', { unlockFromSystem: true });
bindHdrSlider('hdr-brightness', 'brightness');
bindHdrSlider('hdr-contrast', 'contrast');
bindHdrSlider('hdr-shadow-lift', 'shadowLift');
bindHdrSlider('hdr-peak-strength', 'peakStrength');
bindElClick('btn-vts-summon-dock', () => {
  vrBoxUi.toggleTouchPanel(false);
  vrBoxUi.summonDock(state.headPos, state.headQuat);
});
bindElClick('btn-vts-replay', () => {
  handleVrAction('toggleReplay');
  syncTouchSheetUi();
});
bindElClick('btn-vts-open-placement', () => togglePlacementModal(true));
bindElClick('btn-vts-open-calib', () => vrBoxUi.toggleCalibModal(true));
bindElClick('btn-vts-open-server', () => vrBoxUi.toggleServerModal(true));
if (btnCacheClear) {
  btnCacheClear.addEventListener('click', () => {
    clearLocalCache('all');
  });
}
if (vrTouchSheetEl) {
  for (const tBtn of Array.from(vrTouchSheetEl.querySelectorAll('.vts-track-btn'))) {
    tBtn.addEventListener('click', () => {
      const mode = tBtn.dataset.vtsTrack || 'world';
      handleVrAction('setTrackingMode', mode);
    });
  }
}
syncPlacementUi();
syncHdrTuningUi();
syncTouchSheetUi();
syncNativeScreenBrightness();

if (angleGuidePill) {
  angleGuidePill.addEventListener('click', () => recenterAll());
}
if (btnBulletModeScene) {
  btnBulletModeScene.addEventListener('click', () => {
    enterBulletTime({ momentId: state.bulletMomentId || undefined, placementMode: 'scene', preferMode: true }).catch((err) => {
      if (bulletStatusEl) bulletStatusEl.textContent = `切换失败: ${err?.message || err}`;
    });
  });
}
if (btnBulletModeFull) {
  btnBulletModeFull.addEventListener('click', () => {
    enterBulletTime({ momentId: state.bulletMomentId || undefined, placementMode: 'full', preferMode: true }).catch((err) => {
      if (bulletStatusEl) bulletStatusEl.textContent = `切换失败: ${err?.message || err}`;
    });
  });
}
if (btnBulletOrbit) {
  btnBulletOrbit.addEventListener('click', () => {
    if (!renderer) return;
    const cur = renderer.getBulletTimeState();
    renderer.setBulletTimeTransform({ orbitActive: !cur.orbitActive });
    syncNativePlayerV2ViewConfig();
    updateBulletUi();
  });
}
if (btnBulletSmaller) {
  btnBulletSmaller.addEventListener('click', () => {
    if (!renderer) return;
    const cur = renderer.getBulletTimeState();
    renderer.setBulletTimeTransform({ scale: (cur.userScale || 1.0) - 0.12 });
    syncNativePlayerV2ViewConfig();
    renderCurrentFrame(false);
  });
}
if (btnBulletLarger) {
  btnBulletLarger.addEventListener('click', () => {
    if (!renderer) return;
    const cur = renderer.getBulletTimeState();
    renderer.setBulletTimeTransform({ scale: (cur.userScale || 1.0) + 0.12 });
    syncNativePlayerV2ViewConfig();
    renderCurrentFrame(false);
  });
}
if (btnBulletExit) {
  btnBulletExit.addEventListener('click', () => exitBulletTime(false));
}

updateBoxFrameButton();
updateImmersiveButton();
updateVrButton();
updateSensorButton();
updateReplayButton();
updateBulletUi();

// Qiyu physical BACK button hierarchy: close 3D drawer -> exit 3DGS -> recenter -> allow double-back exit
window.__QIYU_ON_BACK_KEY__ = () => {
  if (vrBoxUi.closePanel()) {
    vrBoxUi.showToast('已关闭面板');
    return true;
  }
  if (state.bulletActive) {
    exitBulletTime(false);
    vrBoxUi.showToast('已返回视频');
    return true;
  }
  if (vrBoxUi._dockVisible) {
    vrBoxUi.hideDock();
    return true;
  }
  recenterAll({ lieDown: false });
  vrBoxUi.showToast('已居中（再按一次退出）');
  return false;
};

const DEFAULT_CAPACITOR_SERVERS = Object.freeze([
  'http://192.168.1.3:8888',
  'https://192.168.1.3:8443',
  'http://127.0.0.1:8888',
]);

function isCapacitorNativeShell() {
  return Boolean(window.Capacitor?.isNativePlatform?.() || window.Capacitor?.Plugins?.SpatialPose || isQiyuNative);
}

async function probeServerCandidate(parsed, displayPlugin, hasNativeProxy, timeoutMs = 1500) {
  let fetchOrigin = parsed.origin;
  let usedProxy = false;
  if (hasNativeProxy) {
    const pr = await displayPlugin.configureRemoteServer({ url: parsed.displayUrl || parsed.origin, token: parsed.token || '' });
    if (pr && pr.ok && typeof pr.proxyBaseUrl === 'string' && pr.proxyBaseUrl.trim()) {
      fetchOrigin = pr.proxyBaseUrl.trim().replace(/\/+$/, '');
      usedProxy = true;
    }
  }
  // Fast tiny /api/spatial/ping check first (100 bytes instead of 1 MB library JSON!)
  const acPing = new AbortController();
  const pingTimer = setTimeout(() => acPing.abort(), timeoutMs);
  const pingUrl = (!usedProxy && parsed.token)
    ? `${fetchOrigin}/api/spatial/ping?k=${encodeURIComponent(parsed.token)}`
    : `${fetchOrigin}/api/spatial/ping`;
  try {
    const pRes = await fetch(pingUrl, { cache: 'no-store', signal: acPing.signal });
    clearTimeout(pingTimer);
    if (!pRes.ok) return { ok: false, usedProxy };
    const pData = await pRes.json().catch(() => null);
    if (!pData || pData.ok !== true) return { ok: false, usedProxy };
  } catch (_) {
    clearTimeout(pingTimer);
    return { ok: false, usedProxy };
  }

  // Confirm micro6dof library is accessible on this gateway
  const acLib = new AbortController();
  const libTimer = setTimeout(() => acLib.abort(), isLanOrLoopbackOrigin(parsed.origin) ? 2500 : 8000);
  const libUrl = (!usedProxy && parsed.token)
    ? `${fetchOrigin}/api/micro6dof/library?k=${encodeURIComponent(parsed.token)}`
    : `${fetchOrigin}/api/micro6dof/library`;
  try {
    const res = await fetch(libUrl, { cache: 'no-store', signal: acLib.signal });
    clearTimeout(libTimer);
    if (!res.ok) return { ok: false, usedProxy };
    const data = await res.json();
    const clips = Array.isArray(data?.clips) ? data.clips : (Array.isArray(data?.assets) ? data.assets : []);
    return { ok: clips.length > 0, clips, tokenSync: Boolean(data?.tokenSync || data?.capabilities?.tokenSync), usedProxy };
  } catch (_) {
    clearTimeout(libTimer);
    return { ok: false, usedProxy };
  }
}

async function discoverFastLanServerFirst() {
  if (!isCapacitorNativeShell() || qs.get('server') !== null) return null;
  if (state.serverBaseUrl && isLanOrLoopbackOrigin(state.serverBaseUrl)) return null;
  const displayPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  const hasNativeProxy = Boolean(displayPlugin && typeof displayPlugin.configureRemoteServer === 'function');

  const lanCandidates = [];
  const seen = new Set();
  const addLan = (raw) => {
    const p = parseServerAddress(raw);
    if (!p.ok || !p.origin || !isLanOrLoopbackOrigin(p.origin)) return;
    if (seen.has(p.origin)) return;
    seen.add(p.origin);
    lanCandidates.push(p);
  };
  // Fast-stop native Kotlin LAN scan FIRST (~30-150ms on home Wi-Fi, <=1.2s off-LAN!)
  // so freshly discovered lowest-latency LAN gateways always take priority over hardcoded fallback IPs.
  if (typeof window.__QIYU_NATIVE__?.scanLanServers === 'function') {
    try {
      const scanned = await window.__QIYU_NATIVE__.scanLanServers({ fast: true });
      if (Array.isArray(scanned)) {
        for (const item of scanned) {
          const u = typeof item === 'string' ? item : item?.url;
          if (u) {
            addServerPreset(u, item?.label || `局域网直连 ${u.replace(/^https?:\/\//, '')}`);
            addLan(u);
          }
        }
      }
    } catch (_) {}
  }
  for (const pr of state.serverPresets) addLan(pr.url);
  for (const def of DEFAULT_CAPACITOR_SERVERS) addLan(def);

  let mutatedProxy = false;
  for (const parsed of lanCandidates) {
    try {
      const r = await probeServerCandidate(parsed, displayPlugin, hasNativeProxy, 900);
      if (r.usedProxy) mutatedProxy = true;
      if (r.ok) {
        // Keep previously configured Cloudflare URL safely in serverPresets for off-LAN auto-fallback!
        if (state.serverDisplayUrl && !isLanOrLoopbackOrigin(state.serverBaseUrl)) {
          addServerPreset(state.serverDisplayUrl, 'Cloudflare 远程隧道');
        }
        state.serverBaseUrl = parsed.origin;
        state.serverDisplayUrl = parsed.displayUrl || parsed.origin;
        state.serverToken = parsed.token || '';
        state.serverSupportsTokenSync = Boolean(r.tokenSync);
        state._prefetchedLibraryCache = Array.isArray(r.clips) && r.clips.length > 0
          ? { origin: parsed.origin, clips: r.clips, tokenSync: Boolean(r.tokenSync), ts: Date.now() }
          : null;
        persistDualPref(SERVER_STORAGE_KEY, state.serverDisplayUrl);
        persistDualPref(SERVER_TOKEN_STORAGE_KEY, state.serverToken);
        await syncNativeRemoteServerProxy();
        tokenPoseSync.onServerReconnected().catch(() => {});
        refreshOnlineSpatialRooms({ force: true }).catch(() => {});
        state.serverStatusText = `已直连局域网 (极速): ${parsed.origin}`;
        vrBoxUi.setServerModalState(state.serverDisplayUrl, state.serverStatusText);
        if (state.viewMode === 'sbs' && !captureMode) {
          vrBoxUi.showToast(`已自动优选局域网极速直连 (${parsed.origin.replace(/^https?:\/\//, '')})`, 2400);
        }
        return state.serverDisplayUrl;
      }
    } catch (_) {}
  }
  if (mutatedProxy && state.serverBaseUrl) {
    await syncNativeRemoteServerProxy().catch(() => {});
  }
  return null;
}

async function autoDiscoverWorkingServer() {
  if (!isCapacitorNativeShell() || qs.get('server') !== null) return null;
  const displayPlugin = window.Capacitor?.Plugins?.SpatialDisplay;
  const hasNativeProxy = Boolean(displayPlugin && typeof displayPlugin.configureRemoteServer === 'function');
  const lanList = [];
  const remoteList = [];
  const seen = new Set();
  const addCand = (raw) => {
    const p = parseServerAddress(raw);
    if (!p.ok || !p.origin) return;
    const key = p.displayUrl || p.origin;
    if (seen.has(key)) return;
    seen.add(key);
    if (isLanOrLoopbackOrigin(p.origin)) lanList.push(p);
    else remoteList.push(p);
  };

  // On Qiyu headset, run native Kotlin LAN scanner FIRST so LAN always wins over slow remote tunnels!
  if (typeof window.__QIYU_NATIVE__?.scanLanServers === 'function') {
    try {
      const scanned = await window.__QIYU_NATIVE__.scanLanServers({ fast: true });
      if (Array.isArray(scanned)) {
        for (const item of scanned) {
          const u = typeof item === 'string' ? item : item?.url;
          if (u) {
            addServerPreset(u, item?.label || `自动发现 ${u.replace(/^https?:\/\//, '')}`);
            addCand(u);
          }
        }
      }
    } catch (_) {}
  }
  for (const def of DEFAULT_CAPACITOR_SERVERS) addCand(def);
  for (const pr of state.serverPresets) addCand(pr.url);
  if (typeof window.__QIYU_NATIVE__?.bundledDefaultUrl === 'string' && window.__QIYU_NATIVE__.bundledDefaultUrl.trim()) {
    addCand(window.__QIYU_NATIVE__.bundledDefaultUrl.trim());
  }

  // Strictly try ALL LAN gateways before falling back to remote Cloudflare tunnel presets!
  const orderedCandidates = [...lanList, ...remoteList];
  let mutatedProxy = false;
  for (const parsed of orderedCandidates) {
    if (parsed.origin === state.serverBaseUrl && parsed.token === state.serverToken) continue;
    try {
      const isLan = isLanOrLoopbackOrigin(parsed.origin);
      const r = await probeServerCandidate(parsed, displayPlugin, hasNativeProxy, isLan ? 1100 : 4500);
      if (r.usedProxy) mutatedProxy = true;
      if (r.ok) {
        state.serverBaseUrl = parsed.origin;
        state.serverDisplayUrl = parsed.displayUrl || parsed.origin;
        state.serverToken = parsed.token || '';
        state.serverSupportsTokenSync = Boolean(r.tokenSync);
        state._prefetchedLibraryCache = Array.isArray(r.clips) && r.clips.length > 0
          ? { origin: parsed.origin, clips: r.clips, tokenSync: Boolean(r.tokenSync), ts: Date.now() }
          : null;
        persistDualPref(SERVER_STORAGE_KEY, state.serverDisplayUrl);
        persistDualPref(SERVER_TOKEN_STORAGE_KEY, state.serverToken);
        await syncNativeRemoteServerProxy();
        tokenPoseSync.onServerReconnected().catch(() => {});
        refreshOnlineSpatialRooms({ force: true }).catch(() => {});
        state.serverStatusText = isLan
          ? `已自动连接局域网: ${parsed.origin}`
          : `已自动切换远程隧道: ${parsed.origin}`;
        vrBoxUi.setServerModalState(state.serverDisplayUrl, state.serverStatusText);
        if (state.viewMode === 'sbs' && !captureMode) {
          vrBoxUi.showToast(
            isLan ? `已直连局域网 (${parsed.origin.replace(/^https?:\/\//, '')})` : '离家模式：已自动切换 Cloudflare 隧道',
            2600
          );
        }
        return state.serverDisplayUrl;
      }
    } catch (_) {}
  }
  // Restore original server proxy if discovery probed candidates without finding a replacement
  if (mutatedProxy && state.serverBaseUrl) {
    await syncNativeRemoteServerProxy().catch(() => {});
  }
  return null;
}

/**
 * Built-in iOS Simulator CI Smoke Runner (`?simSmoke=1&smokeTarget=...&smokeReportUrl=...`).
 * Exercises iOS `SpatialDisplay.configureRemoteServer` loopback proxy, token-cookie auth,
 * localStorage persistence, and live WebGL2 `alpine_terrace` rendering for `tools/ios_sim_smoke.mjs`.
 */
async function runIosSimSmoke() {
  const smokeTarget = String(qs.get('smokeTarget') || '').trim();
  const smokeReportUrl = String(qs.get('smokeReportUrl') || '').trim();
  const errors = [];
  const checks = {};

  if (renderer) {
    try {
      renderer.setEnvironment('alpine_terrace');
      renderer.renderEnvironmentPreview([0, 0, 0], [0, 0, 0, 1]);
      checks.webgl2Rendered = true;
    } catch (err) {
      checks.webgl2Rendered = false;
      errors.push(`webgl2_preview: ${err?.message || err}`);
    }
  }

  const parsed = parseServerAddress(smokeTarget);
  if (!parsed.ok || !parsed.origin) {
    errors.push(`invalid_smoke_target: ${smokeTarget}`);
  } else {
    state.serverBaseUrl = parsed.origin;
    state.serverToken = parsed.token;
    state.serverDisplayUrl = parsed.displayUrl;
    try {
      localStorage.setItem(SERVER_STORAGE_KEY, parsed.displayUrl);
      if (parsed.token) localStorage.setItem(SERVER_TOKEN_STORAGE_KEY, parsed.token);
    } catch (err) {
      errors.push(`localStorage_write: ${err?.message || err}`);
    }

    const proxyRes = await syncNativeRemoteServerProxy();
    checks.nativeProxyOk = Boolean(proxyRes && proxyRes.ok && state.usingNativeProxy);
    const base = state.activeFetchBaseUrl || state.serverBaseUrl;

    try {
      const pingRes = await fetch(`${base}/api/spatial/ping`, { cache: 'no-store' });
      const pingJson = await pingRes.json();
      checks.pingOk = pingRes.ok && pingJson?.ok === true;
      if (!checks.pingOk) errors.push(`ping_failed: HTTP ${pingRes.status}`);
    } catch (err) {
      checks.pingOk = false;
      errors.push(`ping_error: ${err?.message || err}`);
    }

    try {
      const catRes = await fetch(`${base}/scenes/catalog.json`, { cache: 'no-store' });
      const catJson = await catRes.json();
      checks.catalogOk = catRes.ok && Array.isArray(catJson?.scenes) && catJson.scenes.length > 0;
      if (!checks.catalogOk) errors.push(`catalog_failed: HTTP ${catRes.status}`);
    } catch (err) {
      checks.catalogOk = false;
      errors.push(`catalog_error: ${err?.message || err}`);
    }

    try {
      const manRes = await fetch(`${base}/api/spatial/v2/app-update/manifest.json`, { cache: 'no-store' });
      checks.manifestOk = manRes.ok;
    } catch (_) {
      checks.manifestOk = false;
    }

    // Exercise SpatialDisplayPlugin ProxyMediaRamCache + 256 KB chunked serveCachedMedia() loopback streaming
    // against a deterministic 800 KB (> 3 * 256 KB chunks) binary .mp4 fixture on the mock tunnel server.
    const mediaChecks = {};
    const expectedTotalBytes = 800 * 1024;
    const verifyPattern = (buf, offset, expectedLen) => {
      const u8 = new Uint8Array(buf);
      if (u8.byteLength !== expectedLen) return { ok: false, reason: `len=${u8.byteLength}!=exp=${expectedLen}` };
      for (let i = 0; i < expectedLen; i++) {
        const g = offset + i;
        const exp = (g * 131 + ((g >>> 8) * 17)) & 0xff;
        if (u8[i] !== exp) return { ok: false, reason: `byte@${g}:got=${u8[i]}!=exp=${exp}` };
      }
      return { ok: true };
    };
    const mediaUrl = `${base}/spatial_library/sim_smoke/test_media.mp4`;
    try {
      // 1. Cold full GET (200) -> populates ProxyMediaRamCache
      const rCold = await fetch(mediaUrl, { cache: 'no-store' });
      const vCold = rCold.status === 200 ? verifyPattern(await rCold.arrayBuffer(), 0, expectedTotalBytes) : { ok: false, reason: `http_${rCold.status}` };
      mediaChecks.coldFull200 = vCold.ok;
      if (!vCold.ok) errors.push(`media_cold_200: ${vCold.reason}`);

      // 2. Warm full GET (200) -> served from RAM cache in 4 sequential 256 KB chunks
      const rWarm = await fetch(mediaUrl, { cache: 'no-store' });
      const vWarm = rWarm.status === 200 ? verifyPattern(await rWarm.arrayBuffer(), 0, expectedTotalBytes) : { ok: false, reason: `http_${rWarm.status}` };
      mediaChecks.warmFull200Chunked = vWarm.ok;
      if (!vWarm.ok) errors.push(`media_warm_200: ${vWarm.reason}`);

      // 3. Warm cross-chunk-boundary Range (512 KB = 2 exact 256 KB chunks)
      const rCross = await fetch(mediaUrl, { cache: 'no-store', headers: { Range: 'bytes=131072-655359' } });
      const crCross = rCross.headers.get('content-range') || '';
      const vCross = (rCross.status === 206 && crCross === `bytes 131072-655359/${expectedTotalBytes}`)
        ? verifyPattern(await rCross.arrayBuffer(), 131072, 524288)
        : { ok: false, reason: `http_${rCross.status}_cr_${crCross}` };
      mediaChecks.warmCrossBoundary206 = vCross.ok;
      if (!vCross.ok) errors.push(`media_cross_206: ${vCross.reason}`);

      // 4. Warm unaligned multi-chunk Range (700,000 bytes = 256K + 256K + 175,712 final partial chunk)
      const rUnalign = await fetch(mediaUrl, { cache: 'no-store', headers: { Range: 'bytes=1-700000' } });
      const crUnalign = rUnalign.headers.get('content-range') || '';
      const vUnalign = (rUnalign.status === 206 && crUnalign === `bytes 1-700000/${expectedTotalBytes}`)
        ? verifyPattern(await rUnalign.arrayBuffer(), 1, 700000)
        : { ok: false, reason: `http_${rUnalign.status}_cr_${crUnalign}` };
      mediaChecks.warmUnalignedMultiChunk206 = vUnalign.ok;
      if (!vUnalign.ok) errors.push(`media_unaligned_206: ${vUnalign.reason}`);

      // 5. Warm suffix Range (-1024)
      const rSuffix = await fetch(mediaUrl, { cache: 'no-store', headers: { Range: 'bytes=-1024' } });
      const crSuffix = rSuffix.headers.get('content-range') || '';
      const vSuffix = (rSuffix.status === 206 && crSuffix === `bytes ${expectedTotalBytes - 1024}-${expectedTotalBytes - 1}/${expectedTotalBytes}`)
        ? verifyPattern(await rSuffix.arrayBuffer(), expectedTotalBytes - 1024, 1024)
        : { ok: false, reason: `http_${rSuffix.status}_cr_${crSuffix}` };
      mediaChecks.warmSuffix206 = vSuffix.ok;
      if (!vSuffix.ok) errors.push(`media_suffix_206: ${vSuffix.reason}`);

      // 6. Warm out-of-bounds Range -> 416
      const r416 = await fetch(mediaUrl, { cache: 'no-store', headers: { Range: 'bytes=9999999-' } });
      mediaChecks.warmOob416 = r416.status === 416;
      if (!mediaChecks.warmOob416) errors.push(`media_oob_416: http_${r416.status}`);

      // 7. Warm HEAD -> 200 with Content-Length & Accept-Ranges
      const rHead = await fetch(mediaUrl, { method: 'HEAD', cache: 'no-store' });
      const headLen = Number(rHead.headers.get('content-length') || 0);
      mediaChecks.warmHead200 = rHead.status === 200 && headLen === expectedTotalBytes && (rHead.headers.get('accept-ranges') || '').toLowerCase() === 'bytes';
      if (!mediaChecks.warmHead200) errors.push(`media_head_200: http_${rHead.status}_len_${headLen}`);
    } catch (err) {
      errors.push(`media_cache_stream_error: ${err?.message || err}`);
    }
    checks.mediaCacheStreaming = mediaChecks;
    checks.cachedChunkedStreamOk = Boolean(
      mediaChecks.coldFull200
      && mediaChecks.warmFull200Chunked
      && mediaChecks.warmCrossBoundary206
      && mediaChecks.warmUnalignedMultiChunk206
      && mediaChecks.warmSuffix206
      && mediaChecks.warmOob416
      && mediaChecks.warmHead200
    );
  }

  let savedVal = '';
  try {
    savedVal = localStorage.getItem(SERVER_STORAGE_KEY) || '';
  } catch (_) {}

  const report = {
    ok: errors.length === 0 && Boolean(checks.pingOk) && Boolean(checks.catalogOk) && Boolean(checks.cachedChunkedStreamOk),
    mode: 'micro6dof_ios_sim_smoke',
    envId: state.envId,
    proxyBaseUrl: state.activeFetchBaseUrl,
    usingNativeProxy: state.usingNativeProxy,
    localStorageSaved: savedVal,
    checks,
    errors,
  };
  globalThis.__simSmokeResult = report;

  if (renderer) {
    await new Promise((r) => setTimeout(r, 350));
    try { renderer.renderEnvironmentPreview([0, 0, 0], [0, 0, 0, 1]); } catch (_) {}
  }

  if (smokeReportUrl) {
    try {
      await fetch(smokeReportUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(report),
      });
    } catch (_) {}
  }
  return report;
}

(async () => {
  try {
    otaUpdater = await initUpdaterAtBoot({ params: qs });
    window.__micro6dofUpdater = otaUpdater;
    if (otaUpdater?.reloadingToPendingNext) {
      return;
    }
  } catch (err) {
    // Allow intentional simulated-boot-failure rollback tests to abort before notifyAppReady()
    if (/Simulated startup failure/i.test(String(err?.message || err))) {
      showError(err.message || String(err));
      return;
    }
  }
  syncOtaStatusDisplay();
  _webviewLoopStarted = true;
  wakeWebviewLoop();
  if (otaUpdater && typeof otaUpdater.notifyReady === 'function') {
    await otaUpdater.notifyReady().catch(() => {});
  } else {
    try {
      window.Capacitor?.Plugins?.CapacitorUpdater?.notifyAppReady?.().catch?.(() => {});
    } catch (_) {}
  }
  if (renderer && isQiyuNative) {
    // Confirm live WebGL2 + JS module boot succeeded so QiyuWebBundleUpdater marks hot-update healthy
    try { window.__QIYU_NATIVE__?.notifyBootOk?.(); } catch (_) {}
  }
  if (qs.get('simSmoke') === '1') {
    await runIosSimSmoke();
    return;
  }
  try {
    await roomScanner.loadSavedRoomsAtBoot().catch(() => {});
    await syncNativeRemoteServerProxy();
    refreshOnlineSpatialRooms({ force: true }).catch(() => {});
    vrBoxUi.setServerModalState(
      state.serverDisplayUrl || state.serverBaseUrl,
      state.serverBaseUrl
        ? `当前服务器: ${state.serverBaseUrl}${state.usingNativeProxy ? ' (原生流式代理)' : ''}`
        : '当前使用同源服务器'
    );
    if (poseController.hasNativeDisplayPlugin()) {
      await poseController.fetchNativeDisplayMetrics();
      if (renderer && poseController.displayMetrics) {
        renderer.setDisplayMetrics(poseController.displayMetrics);
      }
      // Enforce persisted landscape orientation lock (default landscape_right: phone top LEFT, tail RIGHT)
      applyDisplayOrientationMode(state.orientationMode, { persist: false, toast: false }).catch(() => {});
    }
    await probeNativeCapabilities();
    refreshLocalCacheStatus().catch(() => {});
    refreshHdrCapability();
    if (initialReplayPreset) {
      poseController.startReplayTrace(initialReplayPreset, { loop: true });
      state.replayActive = true;
      updateReplayButton();
    }
    if (state.viewMode === 'sbs') {
      await vrBoxUi.enterVr({ captureMode });
      if (renderer && poseController.displayMetrics) {
        renderer.setDisplayMetrics(poseController.displayMetrics);
      }
      await engageVrSensors();
    } else {
      ensureInteractiveNativeSensors();
    }

    // Stage 2 Smart LAN-First Routing: if a native shell was previously pointed at a slow remote
    // Cloudflare tunnel (e.g. off-LAN session or bundled default), check fast home LAN FIRST (~100ms)
    // and upgrade seamlessly to 80 MB/s LAN, falling back automatically to Cloudflare when off-LAN!
    if (isCapacitorNativeShell() && qs.get('server') === null && (!state.serverBaseUrl || !isLanOrLoopbackOrigin(state.serverBaseUrl))) {
      await discoverFastLanServerFirst();
    }

    let clips = await populateLibrarySelect();
    if (clips.length === 0 && isCapacitorNativeShell()) {
      const discovered = await autoDiscoverWorkingServer();
      if (discovered) {
        clips = await populateLibrarySelect();
      }
    }
    if (
      state.serverOnline &&
      !captureMode &&
      qs.get('skipUpdateCheck') !== '1' &&
      (otaUpdater?.hasNativePlugin || isQiyuNative || qs.get('checkUpdate') === '1')
    ) {
      runMicro6dofOtaCheck({ manual: false, applyNow: false }).catch(() => {});
    }
    if (clips.length > 0 && isQiyuNative) {
      // Auto-sync Cloudflare tunnel preset silently when connected on LAN, and schedule 10s self-check probe!
      syncCloudflareTunnelPreset().catch(() => {});
      setTimeout(() => {
        triggerDeviceSelfProbeUpload().catch(() => {});
      }, 4500);
    }
    let targetClip = initialClipParam;
    if (!targetClip && !captureMode && !evalMode && clips.length > 0) {
      const savedLastClip = readSavedLastClipId();
      if (savedLastClip && clips.some((c) => (c.clip_id || c.id) === savedLastClip)) {
        targetClip = savedLastClip;
      }
    }
    if (!targetClip && clips.length > 0) {
      targetClip = chooseInitialClipForDevice(clips);
    }
    if (!targetClip) {
      state._bootInitialLoadDone = true;
      tokenPoseSync.start();
      if (state.viewMode === 'sbs' && !captureMode) {
        // Never deadlock in SBS VR when offline: open 3D Panel F (Server & Discovery) immediately!
        vrBoxUi.openPanel('server', { subTab: 'presets' });
        vrBoxUi.showToast('未连上电脑网关，请凝视选择预设或扫描局域网');
        return;
      }
      throw new Error('No Micro-6DoF clips found in spatial library');
    }
    await loadClip(targetClip);
    state._bootInitialLoadDone = true;
    tokenPoseSync.start();
  } catch (err) {
    state._bootInitialLoadDone = true;
    tokenPoseSync.start();
    state.error = err;
    if (state.viewMode === 'sbs' && !captureMode) {
      vrBoxUi.openPanel('server', { subTab: 'presets' });
      vrBoxUi.showToast(`连接异常: ${err.message || String(err)}`);
    } else {
      showError(err.message || String(err));
    }
    notifyReadyWaiters(err);
  }
})();
