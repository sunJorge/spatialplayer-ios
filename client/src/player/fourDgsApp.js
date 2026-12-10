/**
 * 4DGS 6DoF Spatial Player Application (`client/src/player/fourDgsApp.js`).
 *
 * - Decoupled 60fps+ RAF render loop (always draws latest 6DoF pose immediately using the
 *   most recent sorted splat order while async CSR-indexed sort worker runs in background).
 * - Pause freezes animation clock & audio while keeping 6DoF tracking & non-locking touch orbit live at 60fps.
 * - Supports VR SBS Dual-Eye + calibrated barrel distortion, Single-Eye Off-Axis Window + gyro stabilization,
 *   Android Chrome WebXR immersive-ar, Native Capacitor SpatialPose + OTA Updater, and deterministic Pose Replay.
 */

import { SplatRenderer, DEFAULT_COVERAGE_CONFIG } from "../../vendor/ftgs/renderer.js";
import { readModelInWorker } from "../../vendor/ftgs/decode.js";
import { openZip } from "../../vendor/ftgs/zip.js";
import { boundsForModel } from "../../vendor/ftgs/ftgs.js";
import { createSorter, sortVisibleWithStats } from "../../vendor/ftgs/sort.js";
import { createModuleWorker } from "../../vendor/ftgs/worker.js";
import { AudioTrack } from "../../vendor/ftgs/audio.js";
import { resolvePlayback } from "../../vendor/ftgs/playback.js";
import {
  PRESENTATION,
  DEFAULT_VIEW,
  DEFAULT_LIMITS,
  DEFAULT_STANDING_SPACE,
  DEFAULT_WINDOW_CONFIG,
  computeBarrelOverscan,
  computePhysicalScreenFromDiagonal,
  parseAspectRatioString,
  computeStereoFrame,
  computeMonoOffAxisFrame,
  TouchOrbitController,
  CoverageElasticGuard,
  parseSceneCameraMeta,
} from "../camera/cameraModel.js";
import { PoseController } from "../pose/poseController.js";
import { TierManager, loadTiersConfig, parseEmbeddedLayers } from "../perf/tierManager.js";
import { BgMeshRenderer } from "../scene/bgMeshRenderer.js";
import { FrameStreamManager, isRemoteStreamHost } from "../scene/frameStreamManager.js";
import { CalibRoomRenderer, CALIB_ROOM_META, CALIB_ROOM_VIEW } from "../scene/calibRoomRenderer.js";
import { VirtualBoxOverlay } from "../scene/virtualBoxOverlay.js";
import { createDebugPanel } from "../ui/debugPanel.js";
import { createScenePicker, formatCornerBadgeText } from "../ui/scenePicker.js";
import {
  SERVER_URL_STORAGE_KEY,
  parseServerUrlInput,
  loadSavedServerConfig,
  configureNativeOrWebServer,
  resolveServerUrl,
  resolveManifestAssetUrl,
  shouldUseRemotePreload,
} from "../net/remoteServer.js";
import {
  initUpdaterAtBoot,
  resolveEffectiveSearchString,
} from "/spatial/v2/appUpdater.js";
import {
  getConfiguredServerUrl,
  setConfiguredServerUrl,
  isNativeCapacitorShell,
  normalizeServerUrl,
} from "/spatial/v2/settingsSheet.js";

const CALIB_STORAGE_KEY = "4dgs_vr_calib_v1";
const DRAG_SENS_STORAGE_KEY = "4dgs_drag_sens_v1";
const STANDING_SPACE_STORAGE_KEY = "4dgs_standing_space_v1";
const WINDOW_SETTINGS_STORAGE_KEY = "4dgs_window_settings_v1";
const FRAME_RING_SIZE = 256;
const PERF_WINDOW_MAX_SAMPLES = 18000;

function detectDefaultMonoScaleMode() {
  if (isNativeCapacitorShell()) return "box";
  const ua = String(globalThis?.navigator?.userAgent || "");
  if (/Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(ua)) return "box";
  // Default to Miniature Box mode on desktop too unless user selects Life-Size or enters large display
  return "box";
}

function loadSavedWindowSettings() {
  const def = {
    monoScaleMode: detectDefaultMonoScaleMode(),
    virtualBoxEnabled: true,
    customScreenDiagIn: null,
    customScreenAspect: "auto",
  };
  try {
    const raw = globalThis.localStorage?.getItem(WINDOW_SETTINGS_STORAGE_KEY);
    if (!raw) return def;
    const p = JSON.parse(raw);
    const mode = p?.monoScaleMode === "lifesize" ? "lifesize" : p?.monoScaleMode === "box" ? "box" : def.monoScaleMode;
    const diag = Number(p?.customScreenDiagIn);
    return {
      monoScaleMode: mode,
      virtualBoxEnabled: p?.virtualBoxEnabled !== undefined ? Boolean(p.virtualBoxEnabled) : true,
      customScreenDiagIn: Number.isFinite(diag) && diag >= 3 && diag <= 300 ? diag : null,
      customScreenAspect: typeof p?.customScreenAspect === "string" && p.customScreenAspect.trim()
        ? p.customScreenAspect.trim()
        : "auto",
    };
  } catch (_) {
    return def;
  }
}

function saveWindowSettings(cfg) {
  try {
    const diag = Number(cfg?.customScreenDiagIn);
    globalThis.localStorage?.setItem(
      WINDOW_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        monoScaleMode: cfg?.monoScaleMode === "lifesize" ? "lifesize" : "box",
        virtualBoxEnabled: cfg?.virtualBoxEnabled !== false,
        customScreenDiagIn: Number.isFinite(diag) && diag >= 3 && diag <= 300 ? diag : null,
        customScreenAspect: String(cfg?.customScreenAspect || "auto"),
      }),
    );
  } catch (_) {}
}

function loadSavedStandingSpace() {
  const def = {
    radiusM: DEFAULT_STANDING_SPACE.radiusM,
    heightHalfM: DEFAULT_STANDING_SPACE.heightHalfM,
  };
  try {
    const raw = globalThis.localStorage?.getItem(STANDING_SPACE_STORAGE_KEY);
    if (!raw) return def;
    const p = JSON.parse(raw);
    return {
      radiusM: clamp(
        Number.isFinite(Number(p?.radiusM)) ? Number(p.radiusM) : def.radiusM,
        0.15,
        1.50,
      ),
      heightHalfM: clamp(
        Number.isFinite(Number(p?.heightHalfM)) ? Number(p.heightHalfM) : def.heightHalfM,
        0.10,
        0.80,
      ),
    };
  } catch (_) {
    return def;
  }
}

function saveStandingSpace(space) {
  try {
    const payload = {
      radiusM: clamp(Number(space?.radiusM) || DEFAULT_STANDING_SPACE.radiusM, 0.15, 1.50),
      heightHalfM: clamp(Number(space?.heightHalfM) || DEFAULT_STANDING_SPACE.heightHalfM, 0.10, 0.80),
    };
    globalThis.localStorage?.setItem(STANDING_SPACE_STORAGE_KEY, JSON.stringify(payload));
  } catch (_) {}
}

function loadSavedDragSensitivity() {
  try {
    const raw = globalThis.localStorage?.getItem(DRAG_SENS_STORAGE_KEY);
    if (raw === null || raw === undefined || raw === "") return 1.0;
    const v = Number(raw);
    return Number.isFinite(v) ? clamp(v, 0.3, 2.5) : 1.0;
  } catch (_) {
    return 1.0;
  }
}

function saveDragSensitivity(val) {
  try {
    globalThis.localStorage?.setItem(DRAG_SENS_STORAGE_KEY, String(clamp(Number(val) || 1.0, 0.3, 2.5)));
  } catch (_) {}
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function nowMs() {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function loadSavedCalib() {
  const def = {
    ipdMm: PRESENTATION.defaultIpdMm,
    fovDeg: null,
    lensDistancePx: 0,
    k1: 0.10,
    k2: 0.02,
  };
  try {
    const raw = globalThis.localStorage?.getItem(CALIB_STORAGE_KEY);
    if (!raw) return def;
    const p = JSON.parse(raw);
    const savedFov =
      p.fovDeg !== null && p.fovDeg !== undefined && Number.isFinite(Number(p.fovDeg)) && Number(p.fovDeg) > 0
        ? clamp(Number(p.fovDeg), 35, PRESENTATION.maxFovDeg)
        : null;
    return {
      ipdMm: clamp(Number(p.ipdMm) || def.ipdMm, PRESENTATION.minIpdMm, PRESENTATION.maxIpdMm),
      fovDeg: savedFov,
      lensDistancePx: clamp(Number(p.lensDistancePx) || 0, 0, 700),
      k1: Number.isFinite(Number(p.k1)) ? clamp(Number(p.k1), -0.15, 0.45) : def.k1,
      k2: Number.isFinite(Number(p.k2)) ? clamp(Number(p.k2), -0.15, 0.25) : def.k2,
    };
  } catch (_) {
    return def;
  }
}

function saveCalib(calib) {
  try {
    globalThis.localStorage?.setItem(CALIB_STORAGE_KEY, JSON.stringify(calib));
  } catch (_) {}
}

function summarizeRing(ring, count) {
  const n = Math.min(ring.length, count);
  if (n <= 0) return { sampleCount: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, fps: 0 };
  const arr = Array.from(ring.subarray(0, n)).sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += arr[i];
  const mean = sum / n;
  return {
    sampleCount: n,
    meanMs: Number(mean.toFixed(2)),
    p50Ms: Number(arr[Math.min(n - 1, Math.max(0, Math.ceil(0.5 * n) - 1))].toFixed(2)),
    p95Ms: Number(arr[Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1))].toFixed(2)),
    maxMs: Number(arr[n - 1].toFixed(2)),
    fps: Number((1000 / Math.max(0.1, mean)).toFixed(1)),
  };
}

function summarizeScalarRing(ring, count, digits = 2) {
  const n = Math.min(ring.length, count);
  if (n <= 0) return { sampleCount: 0, mean: 0, p50: 0, p95: 0, max: 0 };
  const arr = Array.from(ring.subarray(0, n)).sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += arr[i];
  const mean = sum / n;
  return {
    sampleCount: n,
    mean: Number(mean.toFixed(digits)),
    p50: Number(arr[Math.min(n - 1, Math.max(0, Math.ceil(0.5 * n) - 1))].toFixed(digits)),
    p95: Number(arr[Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1))].toFixed(digits)),
    max: Number(arr[n - 1].toFixed(digits)),
  };
}

function sliceDecodedModelToPrefix(data, prefixCount) {
  const n = Math.min(data.count, Math.max(1, Math.floor(prefixCount)));
  if (n >= data.count) return data;
  let sh;
  let harmonicPointCount = data.harmonicPointCount ?? 0;
  if (harmonicPointCount > 0 && data.coefficients > 1) {
    // Compact harmonics: [0..oldCount*4) per-point DC+label, followed by shared SH centroid palette
    const oldPointFloats = harmonicPointCount * 4;
    const paletteTail = data.sh.subarray(oldPointFloats);
    const newSh = new Float32Array(n * 4 + paletteTail.length);
    newSh.set(data.sh.subarray(0, n * 4), 0);
    newSh.set(paletteTail, n * 4);
    sh = newSh;
    harmonicPointCount = n;
  } else {
    const stride = (data.coefficients || 1) * 4;
    sh = data.sh.slice(0, n * stride);
    harmonicPointCount = 0;
  }
  return {
    ...data,
    count: n,
    harmonicPointCount,
    positionTime: data.positionTime.slice(0, n * 4),
    velocityDuration: data.velocityDuration.slice(0, n * 4),
    covarianceA: data.covarianceA.slice(0, n * 4),
    covarianceB: data.covarianceB.slice(0, n * 4),
    alpha: data.alpha.slice(0, n),
    splatRadius: data.splatRadius ? data.splatRadius.slice(0, n) : null,
    sh,
  };
}

async function peekTsogRawMeta(blob) {
  try {
    if (!(blob instanceof Blob) || blob.size < 32) return null;
    const sig = new DataView(await blob.slice(0, 4).arrayBuffer());
    if (sig.byteLength < 4 || sig.getUint32(0, true) !== 0x04034b50) return null;
    const archive = await openZip(blob);
    const bytes = await archive.read("meta.json", 4 * 1024 * 1024);
    return JSON.parse(new TextDecoder("utf-8").decode(bytes));
  } catch (_) {
    return null;
  }
}

function viewDiffers(a, b, threshold = 1e-4) {
  if (!a || !b) return true;
  let diff = 0;
  for (let i = 0; i < 16; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > diff) diff = d;
  }
  return diff > threshold;
}

function inferAudioMimeType(filePath, explicitMime = null) {
  if (explicitMime && typeof explicitMime === "string") return explicitMime;
  const lower = String(filePath || "").toLowerCase();
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
  if (lower.endsWith(".ogg") || lower.endsWith(".oga")) return "audio/ogg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".webm")) return "audio/webm";
  if (lower.endsWith(".aac")) return "audio/aac";
  return "audio/mpeg";
}

export class FourDgsPlayerApp {
  constructor(dom) {
    this.dom = dom;
    this.canvas = dom.canvas;
    const searchStr = resolveEffectiveSearchString(window);
    this.params = new URLSearchParams(searchStr || window.location.search || "");

    const nativeShell = isNativeCapacitorShell();
    const serverParam = this.params.get("server");
    const savedRaw = (() => {
      try {
        return globalThis.localStorage?.getItem(SERVER_URL_STORAGE_KEY) || "";
      } catch (_) {
        return "";
      }
    })();
    const originFallback =
      !nativeShell && /^https?:\/\//i.test(window.location.origin)
        ? window.location.origin.replace(/\/+$/, "")
        : "https://192.168.1.3:8793";
    const kParam = (this.params.get("k") || "").trim();
    const initialInput = serverParam
      ? serverParam
      : nativeShell
        ? savedRaw
          ? loadSavedServerConfig(globalThis.localStorage, "https://192.168.1.3:8793").displayUrl
          : "https://192.168.1.3:8793"
        : kParam
          ? `${originFallback}/?k=${kParam}`
          : originFallback;
    const initialParsed = parseServerUrlInput(initialInput, originFallback);
    this._initialServerInput = initialParsed.displayUrl;
    this._configuredServerUrl = initialParsed.displayUrl;
    this._logicalServerUrl = initialParsed.origin;
    this._serverUrl = initialParsed.origin;
    this._serverToken = initialParsed.token;
    this._usingNativeProxy = false;
    this._isRemoteServer = initialParsed.isRemote;
    this._serverProxyInfo = null;
    this._lastServerPingOk = false;
    this._lastServerPingError = null;
    this._serverSavePromise = null;
    this._remotePreloading = false;
    this._simSmokeResult = null;

    const modeParam = String(this.params.get("mode") || "").toLowerCase();
    this._displayMode = modeParam === "stereo" || modeParam === "sbs" ? "stereo" : "mono";
    this._hudHidden = this.params.get("hud") === "0";
    this._hudForceVisible = this.params.get("hud") === "1";
    this._sbsHudVisible = false;
    this._sbsHudHideTimer = null;
    this._sbsToastTimer = null;
    this._sbsSingleTapTimer = null;
    this._displayMetrics = null;
    this._immersiveActive = false;
    if (this._hudHidden) document.body.classList.add("hud-hidden");

    this.renderer = new SplatRenderer(this.canvas, { alpha: false });
    this._bgMeshRenderer = new BgMeshRenderer(this.renderer.gl, {
      dracoBaseUrl: "/vendor/draco/",
    });
    this._virtualBoxOverlay = null;
    try {
      this._virtualBoxOverlay = new VirtualBoxOverlay(this.renderer.gl);
    } catch (_) {}
    this._bgMeta = null;
    this._calibRoomRenderer = null;
    this._calibRoomActive = false;

    // URL overrides for ATW, slicing, BG mesh, and sidecar layer boundaries
    const atwParam = this.params.get("atw");
    this._atwParamOverride =
      atwParam === "1" || atwParam === "true"
        ? true
        : atwParam === "0" || atwParam === "false"
          ? false
          : null;
    const atwSlicesParam = Number(this.params.get("atwSlices"));
    this._atwSlicesOverride =
      Number.isFinite(atwSlicesParam) && atwSlicesParam >= 1
        ? clamp(Math.floor(atwSlicesParam), 1, 8)
        : null;
    this._bgMeshParam = this.params.has("bgMesh")
      ? String(this.params.get("bgMesh") || "").trim()
      : null;
    this._layersMetaParam = this.params.has("layersMeta")
      ? String(this.params.get("layersMeta") || "").trim()
      : null;

    this.tierManager = new TierManager({
      gl: this.renderer.gl,
      overrideTier: this.params.get("tier") || "auto",
    });
    const savedDragSens = this.params.has("dragSens")
      ? clamp(Number(this.params.get("dragSens")) || 1.0, 0.3, 2.5)
      : loadSavedDragSensitivity();
    const savedStanding = loadSavedStandingSpace();
    const rawRadiusParam = this.params.get("radius") ?? this.params.get("standingRadius");
    const rawHeightParam = this.params.get("height") ?? this.params.get("standingHeight");
    const standingRadiusM =
      rawRadiusParam !== null && Number.isFinite(Number(rawRadiusParam))
        ? clamp(Number(rawRadiusParam), 0.15, 1.50)
        : savedStanding.radiusM;
    const standingHeightHalfM =
      rawHeightParam !== null && Number.isFinite(Number(rawHeightParam))
        ? clamp(Number(rawHeightParam), 0.10, 0.80)
        : savedStanding.heightHalfM;
    this.touchOrbit = new TouchOrbitController({
      standingSpace: { radiusM: standingRadiusM, heightHalfM: standingHeightHalfM },
      sensitivity: savedDragSens,
      recenterDurationMs: 250,
      limits: DEFAULT_LIMITS,
    });
    this.poseController = new PoseController({
      serverUrlResolver: () => this._serverUrl,
      predictionMs: 18,
    });

    this._calib = loadSavedCalib();
    if (this.params.has("ipd")) {
      this._calib.ipdMm = clamp(Number(this.params.get("ipd")), PRESENTATION.minIpdMm, PRESENTATION.maxIpdMm);
    }
    if (this.params.has("k1")) {
      this._calib.k1 = clamp(Number(this.params.get("k1")), -0.15, 0.45);
    }
    if (this.params.has("k2")) {
      this._calib.k2 = clamp(Number(this.params.get("k2")), -0.15, 0.25);
    }
    if (this.params.has("fov")) {
      const rawFov = String(this.params.get("fov") || "").trim().toLowerCase();
      this._calib.fovDeg = rawFov === "auto" || rawFov === "0" ? null : clamp(Number(rawFov), 35, PRESENTATION.maxFovDeg);
    }
    const savedWin = loadSavedWindowSettings();
    const rawScaleMode = String(this.params.get("scaleMode") || this.params.get("windowMode") || "").trim().toLowerCase();
    const monoScaleMode =
      rawScaleMode === "lifesize" || rawScaleMode === "life" || rawScaleMode === "real"
        ? "lifesize"
        : rawScaleMode === "box" || rawScaleMode === "mini" || rawScaleMode === "miniature"
          ? "box"
          : savedWin.monoScaleMode;
    const rawBoxFrame = this.params.get("boxFrame") ?? this.params.get("virtualBox");
    const virtualBoxEnabled =
      rawBoxFrame === "0" || rawBoxFrame === "false"
        ? false
        : rawBoxFrame === "1" || rawBoxFrame === "true"
          ? true
          : savedWin.virtualBoxEnabled;
    const rawDiag = Number(this.params.get("screenDiagIn") ?? this.params.get("diagIn"));
    const customScreenDiagIn =
      Number.isFinite(rawDiag) && rawDiag >= 3 && rawDiag <= 300 ? rawDiag : savedWin.customScreenDiagIn;
    const customScreenAspect = String(
      this.params.get("screenAspect") || savedWin.customScreenAspect || "auto",
    ).trim();

    this._params = {
      monoGain: clamp(Number(this.params.get("monoGain") || this.params.get("gain") || 1.0), 0.25, 4.0),
      monoScaleMode,
      virtualBoxEnabled,
      customScreenDiagIn,
      customScreenAspect,
      metricScale: clamp(Number(this.params.get("metricScale") || 1.0), 0.25, 4.0),
      gyroStabilizeWeight: clamp(Number(this.params.get("gyroStabilizeWeight") ?? 0.0), 0, 1),
      standingClampEnabled: this.params.get("clamp") === "0" ? false : true,
      dragSensitivity: savedDragSens,
      standingRadiusM,
      standingHeightHalfM,
      holdOrbitOnDesktop: true,
      limits: { ...DEFAULT_LIMITS },
    };

    // Coverage-aware window presentation & elastic pullback guard (W1)
    this._coverageParams = {
      ...DEFAULT_COVERAGE_CONFIG,
      maxUncoveredRatio: clamp(Number(this.params.get("maxUncovered") || 0.03), 0.005, 0.25),
    };
    if (this.params.has("covThreshold")) {
      this._coverageParams.threshold = clamp(Number(this.params.get("covThreshold")), 0.50, 0.94);
    }
    if (this.params.has("covTransition")) {
      this._coverageParams.transition = clamp(Number(this.params.get("covTransition")), 0.06, 0.50);
    }
    this.renderer.setCoverageConfig(this._coverageParams);
    this.coverageGuard = new CoverageElasticGuard({
      maxUncoveredRatio: this._coverageParams.maxUncoveredRatio,
    });
    this._lastCoverageStats = null;
    this._lastCoverageGuardState = null;
    this._coverageProbeCounter = 0;
    this._covReadMsLast = 0;
    this._exactAngleHold = false;
    this._v5Meta = null;

    // Scene & playback state
    this._catalog = null;
    this._currentSceneId = null;
    this._currentVariantId = null;
    this._sceneMeta = null;
    this._baseView = { ...DEFAULT_VIEW };
    this._modelInfo = null;
    this._audio = null;
    this._muted = this.params.get("mute") === "1" || this.params.get("muted") === "1";
    this._playing = false;
    this._time = 0;
    this._loadGen = 0;
    this._loadAbort = null;
    this._status = "initializing";
    this._progress = 0;
    this._lastError = null;
    this._updater = null;

    // Decoupled background sorter state
    this._sortWorker = null;
    this._mainThreadSorter = null;
    this._sortPending = false;
    this._sortRequestId = 0;
    this._sortDirty = true;
    this._lastSortDispatchMs = -1;
    this._latestOrder = new Uint32Array(0);
    this._latestOrderTime = 0;
    this._lastSortedTime = -1;
    this._lastSortedView = null;
    this._lastSortedMaxPointIndex = 0;
    this._firstSortResolve = null;
    this._sortStats = { sortMs: 0, scannedCount: 0, visibleCount: 0, totalVisibleCount: 0 };

    // Streaming frame-window & atomic frame-flip state (G4D-C08/C10)
    this._streamManager = null;
    this._streamManifest = null;
    this._streamManifestUrl = null;
    this._gpuFrameIndex = -1;
    this._pendingFrameSwap = null;
    this._hasUnrenderedStreamFrame = false;
    this._preSortedFrame = null;
    this._pendingSortIsPresort = false;
    this._pendingSortFrameIndex = -1;
    this._lastStreamTargetFrame = -1;
    this._sbsContentStreak = 0;
    this._audioStalledTicks = 0;
    this._prevAudioTimeSec = NaN;
    this._mainThreadStreamFrames = new Map();
    this._mainThreadStreamWorkspace = null;
    this._seekWaitResolvers = [];
    this._pendingForcedSeekFrame = -1;
    this._peakMemory = {
      peakJsHeapBytes: 0,
      peakCpuFrameCacheBytes: 0,
      peakVramEstimateBytes: 0,
    };

    // Latest camera & pose snapshot
    this._lastCameraFrame = null;
    this._lastPoseState = null;

    // ATW sliced content pipeline & A/V sync telemetry state
    this._contentInFlight = false;
    this._contentSliceNext = 0;
    this._contentTotalSlices = 1;
    this._lastContentStartMs = -1;
    this._contentNextDueMs = -1;
    this._lastContentSwapMs = -1;
    this._lastContentDtMs = 0;
    this._contentFrameCountTotal = 0;
    this._lastAtwAngleDeg = 0;
    this._lastAvSyncDeltaMs = 0;
    this._audioSeekPending = false;
    this._contentDtRing = new Float32Array(FRAME_RING_SIZE);
    this._contentDtIdx = 0;
    this._contentDtCount = 0;
    this._atwAngleRing = new Float32Array(FRAME_RING_SIZE);
    this._atwAngleIdx = 0;
    this._atwAngleCount = 0;
    this._avSyncRing = new Float32Array(FRAME_RING_SIZE);
    this._avSyncIdx = 0;
    this._avSyncCount = 0;

    // Frame timing telemetry & rolling thermal window
    this._rafId = 0;
    this._prevRafMs = -1;
    this._frameDtRing = new Float32Array(FRAME_RING_SIZE);
    this._frameDtIdx = 0;
    this._frameDtCount = 0;
    this._lastUiSyncMs = 0;
    this._perfWindow = {
      startMs: nowMs(),
      dts: [],
      contentDts: [],
      atwAngles: [],
      avSyncDeltas: [],
      contentFrameCount: 0,
      sortMs: [],
      drawMs: [],
      splats: [],
    };

    // Bench recorder & closed-loop automation handles
    this._recorder = null;
    this._lastRecorder = null;
    this._lastAutoUpload = null;
    this._lastAutoSelfCheck = null;
    this._lastThermalRun = null;
    this._lastFaceProbe = null;

    this.debugPanel = createDebugPanel(this, dom.debugDrawer);
    if (this.params.get("debug") === "1") this.debugPanel?.open();

    this.scenePicker = createScenePicker({
      rootEl: dom.scenePickerRoot,
      btnEl: dom.scenePickerBtn,
      btnLabelEl: dom.scenePickerBtnLabel,
      panelEl: dom.scenePickerPanel,
      legacySelectEl: dom.hudSceneSelect,
      onSelect: (scId, varId) => {
        this.loadCatalogVariant(scId, varId).catch(() => {});
      },
      onInteract: (opened) => {
        if (this._displayMode === "stereo") {
          if (opened && this._sbsHudHideTimer) {
            clearTimeout(this._sbsHudHideTimer);
            this._sbsHudHideTimer = null;
          } else if (!opened && this._sbsHudVisible) {
            this._resetSbsHudAutoHide(3000);
          }
        }
      },
    });

    this._bindDomControls();
    this._bindCanvasGestures();
    this._syncModeUi();
    this._syncCornerVersionBadge();

    this.ready = this._boot();
  }

  async _boot() {
    // 1. Initialize Capacitor OTA Updater (re-throws simulated boot failure for rollback!)
    try {
      this._updater = await initUpdaterAtBoot({ params: this.params });
      if (this._updater?.reloadingToPendingNext) return this.getState();
    } catch (err) {
      if (/Simulated startup failure/i.test(String(err?.message || err))) {
        this._setStatus(`启动失败: ${err.message}`, true);
        throw err;
      }
      // On plain browser or missing plugin, ignore non-fatal updater init issues.
    }

    // 1b. Configure remote server / iOS loopback proxy FIRST (before OTA check & catalog fetch!)
    await this.applyServerUrl(this._initialServerInput, {
      refreshCatalog: false,
      checkOta: false,
      autoLoadDefault: false,
      ping: false,
    }).catch(() => {});

    // 2. Load device-tiers.json configuration
    try {
      const tiers = await loadTiersConfig("/client/device-tiers.json");
      this.tierManager.setTiersMap(tiers);
      this.tierManager.setTierOverride(this.params.get("tier") || "auto");
    } catch (_) {}

    // 3. Start RAF immediately so 60fps loop is ready
    this._prevRafMs = nowMs();
    this._rafId = requestAnimationFrame((t) => this._tick(t));

    // 3a. Refresh physical screen metrics & apply SBS immersive mode if booted directly in SBS
    this._refreshDisplayMetrics().catch(() => {});
    if (this._displayMode === "stereo") {
      this._applyImmersiveFullscreen(true, { fromUserGesture: false }).catch(() => {});
    }
    window.addEventListener("resize", () => {
      this._refreshDisplayMetrics().catch(() => {});
      this._layoutStageBannerBelowTopbar();
    });
    window.addEventListener("orientationchange", () => {
      setTimeout(() => {
        this._refreshDisplayMetrics().catch(() => {});
        this._layoutStageBannerBelowTopbar();
      }, 150);
    });

    // 3b. Notify Capacitor Updater right after core JS + WebGL2 renderer + RAF boot cleanly
    // (MUST run before multi-megabyte network scene download so Capgo's 5s appReadyTimeout never triggers false rollback!)
    try {
      await this._updater?.notifyReady?.();
      this._syncCornerVersionBadge();
      if (this._updater?.hasNativePlugin) {
        const bgCheck = this._updater.startBackgroundCheck?.({
          serverUrl: this._serverUrl,
          authToken: this._usingNativeProxy ? "" : this._serverToken,
        });
        if (bgCheck && typeof bgCheck.then === "function") {
          bgCheck
            .then((summary) => {
              this._syncServerModalOtaStatus(summary);
              this._syncCornerVersionBadge();
            })
            .catch(() => {});
        }
      }
      this._syncServerModalOtaStatus();
    } catch (_) {}

    // 4. Start pose pipeline (supports ?replayUrl= directly for MuMu, OnePlus 5 & PC deterministic tests;
    //    skipped during ?simSmoke=1 so iOS Simulator never blocks on camera permission / MediaPipe fallback)
    const replayUrl = this.params.get("replayUrl");
    const replayLoop = this.params.get("replayLoop") !== "0";
    const replayMode = this.params.get("replayMode") || "auto";
    if (this.params.get("simSmoke") === "1") {
      // Simulator smoke test queries SpatialPose.getStatus() directly without opening camera.
    } else if (replayUrl) {
      const fullReplayUrl = this._resolveUrl(replayUrl);
      try {
        await this.poseController.startTraceReplay(fullReplayUrl, {
          loop: replayLoop,
          preferNative: replayMode === "native",
          mode: this._displayMode === "stereo" ? "world" : undefined,
        });
      } catch (err) {
        this._lastError = `Replay load failed: ${err?.message || err}`;
      }
    } else {
      await this.poseController
        .start({ mode: this._displayMode === "stereo" ? "world" : "face" })
        .catch(() => {});
    }

    // 5. Fetch scene catalog & auto-load default/requested scene (skipped during ?simSmoke=1 which drives modal connect)
    this.debugPanel?.syncControlsFromState(this.getState());
    if (this.params.get("simSmoke") === "1") {
      this._setStatus("iOS 模拟器自检模式 (simSmoke=1) 运行中…");
    } else if (this.params.get("autoload") !== "0") {
      await this.refreshCatalog();
      const streamParam = this.params.get("stream");
      const sceneParam = this.params.get("scene");
      const variantParam = this.params.get("variant");
      const autoplay = this.params.get("autoplay") !== "0";
      if (streamParam) {
        try {
          const resolvedStream = this._resolveUrl(streamParam);
          await this.loadStreamingScene(resolvedStream, { autoplay });
        } catch (err) {
          this._setStatus(`流式场景加载失败: ${err?.message || err}`, true);
        }
      } else if (sceneParam === "calib-6dof" || sceneParam === "calib") {
        try {
          const calibSc = this._catalog?.scenes?.find((s) => s.id === "calib-6dof") || null;
          const calibVar = calibSc?.variants?.[0] || null;
          if (calibSc && calibVar) {
            await this.loadCatalogVariant(calibSc.id, calibVar.id, { autoplay });
          } else {
            await this.loadProceduralScene("calib-6dof", { autoplay });
          }
        } catch (err) {
          this._setStatus(`校准场景加载失败: ${err?.message || err}`, true);
        }
      } else if (sceneParam && /manifest\.json(\?|$)/i.test(sceneParam)) {
        try {
          const resolved = sceneParam.includes("/")
            ? this._resolveUrl(sceneParam)
            : this._resolveUrl(`/scenes/${sceneParam}`);
          await this.loadStreamingScene(resolved, { autoplay });
        } catch (err) {
          this._setStatus(`流式场景加载失败: ${err?.message || err}`, true);
        }
      } else if (sceneParam && /\.(tsog|ply)(\?|$)/i.test(sceneParam)) {
        // Prefer catalog variant match so catalog.json view/limits/fps are automatically applied
        const baseFile = sceneParam.split("/").pop().split("?")[0];
        let matchedScene = null;
        let matchedVariant = null;
        if (this._catalog?.scenes?.length) {
          for (const sc of this._catalog.scenes) {
            const v = sc.variants?.find(
              (item) => item && (item.file === baseFile || item.file === sceneParam || item.id === sceneParam),
            );
            if (v) {
              matchedScene = sc;
              matchedVariant = v;
              break;
            }
          }
        }
        try {
          if (matchedScene && matchedVariant) {
            await this.loadCatalogVariant(matchedScene.id, matchedVariant.id, { autoplay });
          } else {
            const resolved = sceneParam.includes("/")
              ? this._resolveUrl(sceneParam)
              : this._resolveUrl(`/scenes/${sceneParam}`);
            await this.loadScene(resolved, { autoplay });
          }
        } catch (err) {
          this._setStatus(`场景加载失败: ${err?.message || err}`, true);
        }
      } else if (this._catalog?.scenes?.length) {
        const targetScene = sceneParam || this._catalog.defaultScene || "demo-s";
        const sc =
          this._catalog.scenes.find((s) => s.id === targetScene) || this._catalog.scenes[0];
        const variant =
          (variantParam &&
            sc.variants?.find((v) => v.id === variantParam || v.file === variantParam)) ||
          (this._catalog.defaultVariant &&
            sc.variants?.find((v) => v.id === this._catalog.defaultVariant)) ||
          sc.variants?.find((v) => v.recommended) ||
          sc.variants?.[0];
        if (sc && variant) {
          try {
            await this.loadCatalogVariant(sc.id, variant.id, { autoplay });
          } catch (err) {
            this._setStatus(`默认场景加载失败: ${err?.message || err}`, true);
          }
        }
      } else if (
        isNativeCapacitorShell() &&
        !this._hudHidden &&
        this.params.get("autoload") !== "0" &&
        this.params.get("simSmoke") !== "1"
      ) {
        this._setStatus("无法连接默认服务器 · 请粘贴 Cloudflare 隧道或局域网地址");
        this.openServerModal();
      } else {
        this._setStatus("就绪 · 拖放 .tsog/.ftgs.ply 或配置服务器地址加载场景");
      }
    } else {
      this._setStatus("就绪 (autoload=0)");
    }

    if (this.params.get("showLegacy") === "1") {
      this.setShowLegacyScenes(true);
    }
    if (this.params.get("openPicker") === "1") {
      this.openScenePicker();
    }

    const autoSelfCheck = String(this.params.get("autoSelfCheck") || "").trim();
    if (this.params.get("selfcheck") === "1" || autoSelfCheck) {
      this.openSelfCheck()
        .then(async (handle) => {
          if (autoSelfCheck && handle && typeof handle.runTest === "function") {
            const selfCheckSec = Number(this.params.get("selfCheckSec") || 0);
            const selfCheckSettleSec = Number(this.params.get("selfCheckSettleSec") || NaN);
            const scDevice =
              this.params.get("deviceName") ||
              this.getDeviceInfo().deviceName ||
              "android_app";
            const runOpts = { deviceName: scDevice, autoUpload: true };
            if (selfCheckSec > 0) runOpts.durationSec = selfCheckSec;
            if (Number.isFinite(selfCheckSettleSec) && selfCheckSettleSec >= 0) {
              runOpts.minStableSec = selfCheckSettleSec;
            }
            try {
              const res = await handle.runTest(autoSelfCheck, runOpts);
              this._lastAutoSelfCheck = res;
            } catch (err) {
              this._lastAutoSelfCheck = { ok: false, error: err?.message || String(err) };
            }
          }
        })
        .catch(() => {});
    }

    // 7. Optional automated in-app recording & evidence upload (?autoRecordSec=32&deviceName=mumu_android12&recordLabel=sbs_v4)
    const autoRecordSec = Number(this.params.get("autoRecordSec") || 0);
    if (autoRecordSec > 0 && this._modelInfo) {
      const recLabel =
        this.params.get("recordLabel") ||
        `${this._displayMode === "stereo" ? "sbs" : "mono"}_${this._currentVariantId || "scene"}`;
      const recDevice =
        this.params.get("deviceName") ||
        this.getDeviceInfo().deviceName ||
        "android_app";
      this._runAutoRecordAndUpload(autoRecordSec, recDevice, recLabel).catch((err) => {
        this._lastError = `AutoRecord failed: ${err?.message || err}`;
        this._setStatus(`自动录屏失败: ${this._lastError}`, true);
      });
    }

    // 8. Optional automated thermal rolling perf profiler (?autoThermalSec=300&thermalIntervalSec=30&deviceName=...&recordLabel=...)
    const autoThermalSec = Number(
      this.params.get("autoThermalSec") ||
        (this.params.has("thermalMinutes") ? Number(this.params.get("thermalMinutes")) * 60 : 0),
    );
    if (autoThermalSec > 0 && this._modelInfo) {
      const intervalSec = clamp(Number(this.params.get("thermalIntervalSec") || 30), 5, 120);
      const thermDevice =
        this.params.get("deviceName") ||
        this.getDeviceInfo().deviceName ||
        "android_app";
      const thermLabel =
        this.params.get("recordLabel") ||
        `thermal_${this._displayMode === "stereo" ? "sbs" : "mono"}_${this._currentVariantId || "scene"}`;
      this._runAutoThermalProfile(autoThermalSec, intervalSec, thermDevice, thermLabel).catch((err) => {
        this._lastError = `AutoThermal failed: ${err?.message || err}`;
        this._setStatus(`热降频采样失败: ${this._lastError}`, true);
      });
    }

    // 9. Optional automated mono front-camera / gyro fallback probe (?autoFaceProbeSec=20&deviceName=...)
    const autoFaceProbeSec = Number(this.params.get("autoFaceProbeSec") || 0);
    if (autoFaceProbeSec > 0) {
      const fpDevice =
        this.params.get("deviceName") ||
        this.getDeviceInfo().deviceName ||
        "android_app";
      const fpLabel = this.params.get("recordLabel") || "face_probe";
      this._runAutoFaceProbe(autoFaceProbeSec, fpDevice, fpLabel).catch((err) => {
        this._lastError = `AutoFaceProbe failed: ${err?.message || err}`;
        this._setStatus(`人脸探针失败: ${this._lastError}`, true);
      });
    }

    // 10. Built-in iOS Simulator Smoke Test Runner (?simSmoke=1&smokeTarget=...&smokeReportUrl=...)
    if (this.params.get("simSmoke") === "1") {
      await this._runSimulatorSmokeTest();
    }

    return this.getState();
  }

  getPerfWindowAndReset() {
    const win = this._perfWindow;
    const endMs = nowMs();
    const durationMs = Math.max(1, endMs - (win.startMs || endMs));
    const dts = win.dts;
    const n = dts.length;
    const sorted = dts.slice().sort((a, b) => a - b);
    let sum = 0;
    let dropped = 0;
    for (let i = 0; i < n; i++) {
      sum += dts[i];
      if (dts[i] > 22.0) dropped += 1;
    }
    const meanFrameMs = n > 0 ? sum / n : 0;
    const p50 = n > 0 ? sorted[Math.min(n - 1, Math.max(0, Math.ceil(0.5 * n) - 1))] : 0;
    const p95 = n > 0 ? sorted[Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1))] : 0;
    const max = n > 0 ? sorted[n - 1] : 0;
    const meanFps = meanFrameMs > 0 ? 1000 / meanFrameMs : 0;
    const droppedPct = n > 0 ? (dropped / n) * 100 : 0;

    const meanArr = (arr) => {
      if (!arr.length) return 0;
      let s = 0;
      for (let i = 0; i < arr.length; i++) s += arr[i];
      return s / arr.length;
    };
    const sortSorted = win.sortMs.slice().sort((a, b) => a - b);
    const sortP95 = sortSorted.length
      ? sortSorted[Math.min(sortSorted.length - 1, Math.max(0, Math.ceil(0.95 * sortSorted.length) - 1))]
      : 0;

    const cDts = win.contentDts || [];
    const cn = cDts.length;
    const cSorted = cDts.slice().sort((a, b) => a - b);
    const contentMeanMs = cn > 0 ? meanArr(cDts) : 0;
    const contentP50Ms = cn > 0 ? cSorted[Math.min(cn - 1, Math.max(0, Math.ceil(0.5 * cn) - 1))] : 0;
    const contentP95Ms = cn > 0 ? cSorted[Math.min(cn - 1, Math.max(0, Math.ceil(0.95 * cn) - 1))] : 0;
    const contentFps = contentMeanMs > 0 ? 1000 / contentMeanMs : 0;

    const atwSorted = (win.atwAngles || []).slice().sort((a, b) => a - b);
    const atwWarpedDegP95 = atwSorted.length
      ? atwSorted[Math.min(atwSorted.length - 1, Math.max(0, Math.ceil(0.95 * atwSorted.length) - 1))]
      : 0;
    const atwWarpedDegMax = atwSorted.length ? atwSorted[atwSorted.length - 1] : 0;

    const avSorted = (win.avSyncDeltas || []).slice().sort((a, b) => a - b);
    const avSyncP95Ms = avSorted.length
      ? avSorted[Math.min(avSorted.length - 1, Math.max(0, Math.ceil(0.95 * avSorted.length) - 1))]
      : 0;
    const avSyncMeanMs = avSorted.length ? meanArr(avSorted) : 0;
    const avSyncMaxMs = avSorted.length ? avSorted[avSorted.length - 1] : 0;

    const tierCfg = this.tierManager.getActiveConfig();
    const resScale =
      this._displayMode === "stereo"
        ? tierCfg.sbsResolutionScale ?? 1.0
        : tierCfg.resolutionScale ?? 1.0;
    const bgSummary = this._bgMeshRenderer?.getSummary?.() || null;
    const audioMetrics = this._audio?.getMetrics?.() || null;
    const layerState = this.tierManager.getEmbeddedLayerState();

    const result = {
      timestampIso: new Date().toISOString(),
      mode: this._displayMode === "stereo" ? "sbs" : "mono",
      durationMs: Number(durationMs.toFixed(1)),
      sampleCount: n,
      meanFrameMs: Number(meanFrameMs.toFixed(2)),
      p50: Number(p50.toFixed(2)),
      p95: Number(p95.toFixed(2)),
      max: Number(max.toFixed(2)),
      p50FrameMs: Number(p50.toFixed(2)),
      p95FrameMs: Number(p95.toFixed(2)),
      maxFrameMs: Number(max.toFixed(2)),
      meanFps: Number(meanFps.toFixed(2)),
      displayFps: Number(meanFps.toFixed(2)),
      displayP50Ms: Number(p50.toFixed(2)),
      displayP95Ms: Number(p95.toFixed(2)),
      contentFps: Number(contentFps.toFixed(2)),
      contentP50Ms: Number(contentP50Ms.toFixed(2)),
      contentP95Ms: Number(contentP95Ms.toFixed(2)),
      contentFrameCount: win.contentFrameCount || cn,
      atwEnabled: this._isAtwActive(),
      atwAngleDeg: Number((this._lastAtwAngleDeg || 0).toFixed(3)),
      atwWarpedDegP95: Number(atwWarpedDegP95.toFixed(3)),
      atwWarpedDegMax: Number(atwWarpedDegMax.toFixed(3)),
      avSyncSampleCount: avSorted.length,
      avSyncDeltaMs: Number((this._lastAvSyncDeltaMs || 0).toFixed(2)),
      avSyncMeanMs: Number(avSyncMeanMs.toFixed(2)),
      avSyncP95Ms: Number(avSyncP95Ms.toFixed(2)),
      avSyncMaxMs: Number(avSyncMaxMs.toFixed(2)),
      audioStatus: audioMetrics?.status || "none",
      bgMeshLoaded: Boolean(bgSummary?.loaded),
      bgMeshTriangles: Number(bgSummary?.totalTriangles || 0),
      activeLodLayer: layerState.activeLodLayer,
      streaming: this._getStreamingStats(),
      droppedFrames: dropped,
      droppedPct: Number(droppedPct.toFixed(2)),
      tierId: this.tierManager.getDeviceInfo().activeTierId,
      resolutionScale: Number(resScale),
      sortMs: Number(meanArr(win.sortMs).toFixed(2)),
      sortMsP95: Number(sortP95.toFixed(2)),
      drawMs: Number(meanArr(win.drawMs).toFixed(2)),
      splatsDrawn: Math.round(meanArr(win.splats)),
    };

    this._perfWindow = {
      startMs: endMs,
      dts: [],
      contentDts: [],
      atwAngles: [],
      avSyncDeltas: [],
      contentFrameCount: 0,
      sortMs: [],
      drawMs: [],
      splats: [],
    };
    return result;
  }

  async _postClientEvidence(payload) {
    const endpoint = this._resolveUrl("/api/client/evidence");
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return resp.json();
  }

  async _runAutoThermalProfile(totalSec, intervalSec, deviceName, label) {
    const mode = this._displayMode === "stereo" ? "sbs" : "mono";
    const startMs = nowMs();
    const snapshots = [];
    this.getPerfWindowAndReset();
    this._setStatus(`热降频采样中 (0s / ${Math.round(totalSec)}s · ${mode})…`);

    let idx = 0;
    while (this._status !== "destroyed") {
      const elapsedSec = (nowMs() - startMs) / 1000;
      const remainSec = totalSec - elapsedSec;
      if (remainSec <= 0.25) break;
      const waitSec = Math.min(intervalSec, remainSec);
      await new Promise((r) => setTimeout(r, Math.max(500, Math.round(waitSec * 1000))));
      if (this._status === "destroyed") break;
      idx += 1;
      const curElapsedSec = Number(((nowMs() - startMs) / 1000).toFixed(1));
      const win = this.getPerfWindowAndReset();
      const snap = { index: idx, elapsedSec: curElapsedSec, ...win };
      snapshots.push(snap);
      this._setStatus(
        `热降频采样 ${Math.round(curElapsedSec)}s/${Math.round(totalSec)}s · p50=${win.p50}ms p95=${win.p95}ms · drop=${win.droppedPct}% · ${win.tierId}`,
      );
      try {
        await this._postClientEvidence({
          kind: "thermal_sample",
          deviceName,
          label: `${label}_s${String(idx).padStart(2, "0")}`,
          summary: {
            kind: "thermal_sample",
            label: `${label}_s${String(idx).padStart(2, "0")}`,
            mode,
            totalTargetSec: totalSec,
            intervalSec,
            ...snap,
          },
          metrics: { snapshot: snap },
          deviceInfo: this.getDeviceInfo(),
          sceneInfo: this.getSceneState(),
        });
      } catch (_) {}
    }

    const totalFrames = snapshots.reduce((a, s) => a + (s.sampleCount || 0), 0);
    const totalDropped = snapshots.reduce((a, s) => a + (s.droppedFrames || 0), 0);
    const meanOfField = (field) =>
      snapshots.length
        ? Number((snapshots.reduce((a, s) => a + (Number(s[field]) || 0), 0) / snapshots.length).toFixed(2))
        : 0;
    const summaryPayload = {
      kind: "thermal_summary",
      label: `${label}_summary`,
      mode,
      totalTargetSec: totalSec,
      intervalSec,
      snapshotCount: snapshots.length,
      totalFrames,
      totalDropped,
      overallDroppedPct: totalFrames > 0 ? Number(((totalDropped / totalFrames) * 100).toFixed(2)) : 0,
      meanP50Ms: meanOfField("p50"),
      meanP95Ms: meanOfField("p95"),
      meanFps: meanOfField("meanFps"),
      maxP95Ms: snapshots.length ? Math.max(...snapshots.map((s) => Number(s.p95) || 0)) : 0,
      finalTierId: snapshots.length ? snapshots[snapshots.length - 1].tierId : this.tierManager.getDeviceInfo().activeTierId,
      snapshots,
    };

    let uploadResp = null;
    try {
      uploadResp = await this._postClientEvidence({
        kind: "thermal_summary",
        deviceName,
        label: `${label}_summary`,
        summary: summaryPayload,
        metrics: { snapshots },
        deviceInfo: this.getDeviceInfo(),
        sceneInfo: this.getSceneState(),
      });
    } catch (err) {
      uploadResp = { ok: false, error: err?.message || String(err) };
    }
    this._lastThermalRun = { ok: Boolean(uploadResp?.ok), summary: summaryPayload, upload: uploadResp };
    this._setStatus(
      `热降频采样完成 (${snapshots.length} 段) · meanP50=${summaryPayload.meanP50Ms}ms · maxP95=${summaryPayload.maxP95Ms}ms`,
    );
    return this._lastThermalRun;
  }

  async _runAutoFaceProbe(durationSec, deviceName, label) {
    const startMs = nowMs();
    const samples = [];
    this._setStatus(`前置人脸跟踪探针采集中 (${Math.round(durationSec)}s)…`);

    const stepMs = 33; // ~30 Hz for accurate RMS noise & drift measurement
    const targetMs = Math.max(1000, Math.round(durationSec * 1000));
    while (this._status !== "destroyed") {
      const t = nowMs();
      const relMs = Number((t - startMs).toFixed(1));
      const pose = this.poseController.getStatusSummary();
      const cam = this._lastCameraFrame?.state || null;
      samples.push({
        tMs: Number(t.toFixed(1)),
        relMs,
        mode: this._displayMode,
        poseSource: pose.source,
        trackingState: pose.trackingState,
        poseHz: pose.poseHz,
        imuHz: pose.imuHz,
        eyeScreenM: Array.isArray(pose.eyeScreenM) ? pose.eyeScreenM.map((v) => Number(Number(v || 0).toFixed(5))) : [0, 0, 0],
        deviceQuat: Array.isArray(pose.deviceQuat) ? pose.deviceQuat.map((v) => Number(Number(v || 0).toFixed(5))) : [0, 0, 0, 1],
        cameraHeadPosM: Array.isArray(cam?.headPosM) ? cam.headPosM.map((v) => Number(Number(v || 0).toFixed(4))) : [0, 0, 0],
      });
      if (relMs >= targetMs) break;
      await new Promise((r) => setTimeout(r, stepMs));
    }

    const uniqueSources = [...new Set(samples.map((s) => s.poseSource))];
    const uniqueStates = [...new Set(samples.map((s) => s.trackingState))];
    const maxPoseHz = samples.reduce((m, s) => Math.max(m, Number(s.poseHz) || 0), 0);
    const maxImuHz = samples.reduce((m, s) => Math.max(m, Number(s.imuHz) || 0), 0);
    const faceLostSamples = samples.filter((s) => /lost|fallback|idle|unavailable/i.test(String(s.trackingState || ""))).length;
    const trackedSamples = samples.filter((s) => /^tracking|normal$/i.test(String(s.trackingState || "")));
    const gyroActiveSamples = samples.filter(
      (s) =>
        (Number(s.imuHz) || 0) > 0 ||
        Math.abs(s.deviceQuat[0]) > 1e-4 ||
        Math.abs(s.deviceQuat[1]) > 1e-4 ||
        Math.abs(s.deviceQuat[2]) > 1e-4,
    ).length;

    // Compute camera-head static RMS jitter (mm) & max drift (mm) across tracked window
    const evalSet = trackedSamples.length >= 10 ? trackedSamples : samples;
    let meanX = 0, meanY = 0, meanZ = 0;
    for (const s of evalSet) {
      meanX += s.cameraHeadPosM[0];
      meanY += s.cameraHeadPosM[1];
      meanZ += s.cameraHeadPosM[2];
    }
    if (evalSet.length > 0) {
      meanX /= evalSet.length;
      meanY /= evalSet.length;
      meanZ /= evalSet.length;
    }
    let sumSq = 0;
    let maxDevM = 0;
    for (const s of evalSet) {
      const dx = s.cameraHeadPosM[0] - meanX;
      const dy = s.cameraHeadPosM[1] - meanY;
      const dz = s.cameraHeadPosM[2] - meanZ;
      const d2 = dx * dx + dy * dy + dz * dz;
      sumSq += d2;
      const d = Math.sqrt(d2);
      if (d > maxDevM) maxDevM = d;
    }
    const camHeadRmsMm = evalSet.length > 0 ? Number((Math.sqrt(sumSq / evalSet.length) * 1000).toFixed(3)) : 0;
    const camHeadMaxDriftMm = Number((maxDevM * 1000).toFixed(3));
    const poseEnd = this.poseController.getStatusSummary();
    const perfSnap = this._buildTelemetrySnapshot().perf;

    const summary = {
      kind: "face_probe",
      label,
      mode: this._displayMode === "stereo" ? "sbs" : "mono",
      durationSec: Number(((nowMs() - startMs) / 1000).toFixed(2)),
      sampleCount: samples.length,
      trackedSampleCount: trackedSamples.length,
      sampleHz: 30,
      uniquePoseSources: uniqueSources,
      uniqueTrackingStates: uniqueStates,
      maxPoseHz: Number(maxPoseHz.toFixed(2)),
      maxImuHz: Number(maxImuHz.toFixed(2)),
      faceLostSamples,
      gyroActiveSamples,
      monoGain: this._params.monoGain,
      gyroStabilizeWeight: this._params.gyroStabilizeWeight,
      camHeadRmsMm,
      camHeadMaxDriftMm,
      faceMetrics: poseEnd.faceMetrics || null,
      poseLatencyMs: poseEnd.poseLatencyMs || null,
      displayFps: perfSnap.displayFps,
      displayP95Ms: perfSnap.displayP95Ms,
    };

    let uploadResp = null;
    try {
      uploadResp = await this._postClientEvidence({
        kind: "face_probe",
        deviceName,
        label,
        summary,
        metrics: { samples },
        poseTrace: samples,
        deviceInfo: this.getDeviceInfo(),
        sceneInfo: this.getSceneState(),
      });
    } catch (err) {
      uploadResp = { ok: false, error: err?.message || String(err) };
    }
    this._lastFaceProbe = { ok: Boolean(uploadResp?.ok), summary, upload: uploadResp };
    this._setStatus(
      `人脸探针完成 (${samples.length} 点) · RMS=${camHeadRmsMm}mm · latP50=${summary.poseLatencyMs?.p50Ms ?? 0}ms · ${perfSnap.displayFps}fps`,
    );
    return this._lastFaceProbe;
  }

  async _runAutoRecordAndUpload(durationSec, deviceName, label) {
    const mode = this._displayMode === "stereo" ? "sbs" : "mono";
    const recordVideo = this.params.get("recordVideo") !== "0";
    this._setStatus(`自动录屏采集中 (${durationSec}s · ${mode})…`);
    await this.startRecording({ label, mode, fps: 30, recordVideo });
    const extraScreenshots = [];
    const midMs = Math.max(1500, Math.round(durationSec * 500));
    await new Promise((r) => setTimeout(r, midMs));
    try {
      const blob = await this.capturePngBlob();
      if (blob && blob.size > 0) {
        extraScreenshots.push({ name: `${mode}_mid_frame`, label: `${mode.toUpperCase()} Mid Frame`, blob });
      }
    } catch (_) {}
    const remainMs = Math.max(500, Math.round(durationSec * 1000) - midMs);
    await new Promise((r) => setTimeout(r, remainMs));
    try {
      const blob = await this.capturePngBlob();
      if (blob && blob.size > 0) {
        extraScreenshots.push({ name: `${mode}_end_frame`, label: `${mode.toUpperCase()} End Frame`, blob });
      }
    } catch (_) {}
    const res = await this.stopRecording();
    const upload = await this.uploadRecording(res, {
      deviceName,
      label,
      extraScreenshots,
    });
    this._lastAutoUpload = {
      ok: Boolean(upload?.ok),
      label,
      deviceName,
      summary: res?.summary || null,
      bottleneck: res?.bottleneck || null,
      upload,
    };
    if (upload?.ok) {
      this._setStatus(
        `证据上传完成 · ${res?.summary?.meanFps ?? 0} FPS · p50=${res?.summary?.p50FrameMs ?? 0}ms · ${upload.relativeDir || ""}`,
      );
    } else {
      this._setStatus(`证据上传失败: ${upload?.error || "unknown"}`, true);
    }
    return this._lastAutoUpload;
  }

  _serverUrlOptions() {
    return {
      activeFetchBaseUrl: this._serverUrl,
      logicalOrigin: this._logicalServerUrl,
      token: this._serverToken,
      usingNativeProxy: this._usingNativeProxy,
    };
  }

  _resolveUrl(pathOrUrl) {
    return resolveServerUrl(pathOrUrl, this._serverUrlOptions());
  }

  getServerUrl() {
    return this._serverUrl;
  }

  getConfiguredServerUrl() {
    return this._configuredServerUrl || this._serverUrl;
  }

  getLogicalServerUrl() {
    return this._logicalServerUrl || this._serverUrl;
  }

  setServerUrl(url) {
    const parsed = parseServerUrlInput(url);
    if (parsed.ok) {
      this._configuredServerUrl = parsed.displayUrl;
      this._logicalServerUrl = parsed.origin;
      this._serverUrl = parsed.origin;
      this._serverToken = parsed.token;
      this._isRemoteServer = parsed.isRemote;
      setConfiguredServerUrl(parsed.displayUrl);
    } else {
      this._serverUrl = setConfiguredServerUrl(normalizeServerUrl(url));
      this._configuredServerUrl = this._serverUrl;
      this._logicalServerUrl = this._serverUrl;
    }
    this.applyServerUrl(url, { refreshCatalog: false, checkOta: false, ping: false }).catch(() => {});
    this.debugPanel?.syncControlsFromState(this.getState());
    return this._serverUrl;
  }

  _setServerModalConnStatus(text, tone = "") {
    const el = this.dom.serverConnStatus;
    if (!el) return;
    el.textContent = text;
    el.classList.remove("ok", "error");
    if (tone === "ok" || tone === "error") {
      el.classList.add(tone);
    }
  }

  _formatOtaStatusText(summary) {
    if (!summary) {
      return this._updater?.hasNativePlugin
        ? "热更新 (OTA): 待检查"
        : "热更新 (OTA): Web 浏览器模式 (无需原生热更新)";
    }
    const ver = summary.effectiveVersion || summary.bundleVersion || "builtin";
    const src = summary.isOta ? "OTA" : "builtin";
    switch (summary.checkStatus) {
      case "checking":
        return `热更新 (OTA): 正在检查更新… (当前 v${ver} [${src}])`;
      case "up_to_date":
        return `热更新 (OTA): 已是最新 v${ver} [${src}]`;
      case "staged_next":
        return `热更新 (OTA): 已就绪新版本 v${summary.stagedNextBundle?.version || "?"}，点击可重启切换`;
      case "no_manifest":
        return `热更新 (OTA): 当前 v${ver} [${src}] · 服务端暂无新热更包`;
      case "fetch_failed":
        return `热更新 (OTA): 检查失败 (${summary.checkError || "网络错误"}) · 当前 v${ver}`;
      case "download_failed":
        return `热更新 (OTA): 下载失败 (${summary.checkError || "未知错误"}) · 当前 v${ver}`;
      case "signature_invalid":
        return `热更新 (OTA): 签名校验失败 · 已拒绝安装 (当前 v${ver})`;
      case "skipped_min_native":
        return `热更新 (OTA): 需要升级原生外壳 (当前 v${ver})`;
      case "not_native":
        return `热更新 (OTA): Web 模式 · 当前 v${ver} [${src}]`;
      default:
        return `热更新 (OTA): 当前 v${ver} [${src}] · ${summary.checkStatus || "idle"}`;
    }
  }

  _syncServerModalOtaStatus(summary = null) {
    const el = this.dom.serverOtaStatus;
    if (!el) return;
    const resolved = summary || this._updater?.getSummary?.() || null;
    el.textContent = this._formatOtaStatusText(resolved);
  }

  openServerModal() {
    const modal = this.dom.serverModal;
    if (!modal) return;
    modal.hidden = false;
    if (this.dom.serverUrlInput) {
      this.dom.serverUrlInput.value = this._configuredServerUrl || this._serverUrl || "";
    }
    if (this._lastServerPingOk) {
      const modeDesc = this._isRemoteServer
        ? this._usingNativeProxy
          ? "连接成功 · 公网隧道已鉴权 (原生代理 · 自动整段预载)"
          : "连接成功 · 公网隧道已鉴权 (自动整段预载)"
        : this._usingNativeProxy
          ? "连接成功 · 局域网原生代理"
          : "连接成功 · 局域网直连";
      this._setServerModalConnStatus(modeDesc, "ok");
    } else if (this._lastServerPingError) {
      this._setServerModalConnStatus(`连接异常: ${this._lastServerPingError}`, "error");
    } else {
      const hint = this._isRemoteServer ? "公网隧道 (将启用整段预载)" : "局域网地址";
      this._setServerModalConnStatus(`当前配置: ${this._logicalServerUrl} (${hint})`);
    }
    this._syncServerModalOtaStatus();
  }

  closeServerModal() {
    if (this.dom.serverModal) {
      this.dom.serverModal.hidden = true;
    }
  }

  async checkOtaUpdate({ autoReload = true } = {}) {
    if (!this._updater) {
      this._syncServerModalOtaStatus(null);
      return null;
    }
    if (this.dom.serverOtaStatus) {
      this.dom.serverOtaStatus.textContent = "热更新 (OTA): 正在检查更新…";
    }
    try {
      const res = await this._updater.checkAndStageUpdate({
        serverUrl: this._serverUrl,
        authToken: this._usingNativeProxy ? "" : this._serverToken,
        force: true,
      });
      this._syncServerModalOtaStatus(res);
      if (
        autoReload &&
        res?.checkStatus === "staged_next" &&
        typeof this._updater.plugin?.reload === "function"
      ) {
        if (this.dom.serverOtaStatus) {
          this.dom.serverOtaStatus.textContent = `热更新 (OTA): 发现新版本 v${res.stagedNextBundle?.version || ""}，正在重启生效…`;
        }
        await this._updater.plugin.reload();
      }
      return res;
    } catch (err) {
      const msg = err?.message || String(err);
      if (this.dom.serverOtaStatus) {
        this.dom.serverOtaStatus.textContent = `热更新 (OTA): 检查失败 (${msg})`;
      }
      return { ok: false, checkStatus: "error", checkError: msg };
    }
  }

  async applyServerUrl(
    rawUrl,
    { refreshCatalog = true, checkOta = true, autoLoadDefault = false, ping = true } = {},
  ) {
    const cfg = await configureNativeOrWebServer(rawUrl, {
      plugins: globalThis?.Capacitor?.Plugins,
      storage: globalThis?.localStorage,
      fetchFn: globalThis?.fetch,
      nativeShell: isNativeCapacitorShell(),
    });
    if (!cfg.ok) {
      this._lastServerPingOk = false;
      this._lastServerPingError = cfg.error || "无效的服务器地址";
      this._setServerModalConnStatus(`地址格式无效: ${this._lastServerPingError}`, "error");
      return { ok: false, ...cfg };
    }

    this._configuredServerUrl = cfg.displayUrl;
    this._logicalServerUrl = cfg.origin;
    this._serverUrl = cfg.activeFetchBaseUrl;
    this._serverToken = cfg.token;
    this._usingNativeProxy = Boolean(cfg.usingNativeProxy);
    this._isRemoteServer = Boolean(cfg.isRemote);
    this._serverProxyInfo = cfg.proxyInfo || null;
    if (this._bgMeshRenderer) {
      this._bgMeshRenderer._dracoBaseUrl = "/vendor/draco/";
    }

    if (this.dom.serverUrlInput && document.activeElement !== this.dom.serverUrlInput) {
      this.dom.serverUrlInput.value = this._configuredServerUrl;
    }
    this.debugPanel?.syncControlsFromState(this.getState());

    let pingOk = false;
    let pingError = null;
    if (ping) {
      const pingCtrl = new AbortController();
      const pingTimer = setTimeout(() => pingCtrl.abort(), 5000);
      try {
        const resp = await fetch(this._resolveUrl("/api/spatial/ping"), {
          cache: "no-store",
          signal: pingCtrl.signal,
        });
        pingOk = Boolean(resp && resp.ok);
        if (!pingOk) {
          pingError = `HTTP ${resp ? resp.status : "ERR"}`;
        }
      } catch (err) {
        pingError = err?.name === "AbortError" ? "连接超时 (5s)" : (err?.message || String(err));
      } finally {
        clearTimeout(pingTimer);
      }
      this._lastServerPingOk = pingOk;
      this._lastServerPingError = pingOk ? null : pingError;
    }

    let catalog = null;
    if (refreshCatalog) {
      catalog = await this.refreshCatalog();
    }

    const connected = pingOk || Boolean(catalog?.scenes?.length);
    if (ping || refreshCatalog) {
      if (connected) {
        const modeText = this._isRemoteServer
          ? this._usingNativeProxy
            ? "连接成功 · 公网隧道已鉴权 (原生代理 · 自动整段预载)"
            : "连接成功 · 公网隧道已鉴权 (自动整段预载)"
          : this._usingNativeProxy
            ? "连接成功 · 局域网原生代理"
            : "连接成功 · 局域网直连";
        const sceneTag = catalog?.scenes?.length ? ` · ${catalog.scenes.length} 个场景` : "";
        this._setServerModalConnStatus(`${modeText}${sceneTag}`, "ok");
      } else {
        this._setServerModalConnStatus(`连接失败: ${pingError || "无法获取场景目录"}`, "error");
      }
    }

    if (checkOta) {
      if (this._updater?.hasNativePlugin) {
        await this.checkOtaUpdate({ autoReload: false }).catch(() => {});
      } else {
        this._syncServerModalOtaStatus();
      }
    }

    if (autoLoadDefault && catalog?.scenes?.length && !this._modelInfo) {
      const defaultId = catalog.defaultScene || catalog.scenes[0].id;
      const sc = catalog.scenes.find((s) => s.id === defaultId) || catalog.scenes[0];
      const variant =
        (catalog.defaultVariant && sc.variants?.find((v) => v.id === catalog.defaultVariant)) ||
        sc.variants?.find((v) => v.recommended) ||
        sc.variants?.[0];
      if (sc && variant) {
        this.loadCatalogVariant(sc.id, variant.id, { autoplay: true }).catch(() => {});
      }
    }

    this.debugPanel?.syncControlsFromState(this.getState());
    return {
      ok: ping || refreshCatalog ? connected : true,
      pingOk,
      pingError,
      catalogOk: Boolean(catalog?.scenes?.length),
      config: cfg,
      serverUrl: this._serverUrl,
      logicalServerUrl: this._logicalServerUrl,
      configuredServerUrl: this._configuredServerUrl,
      usingNativeProxy: this._usingNativeProxy,
      isRemoteServer: this._isRemoteServer,
    };
  }

  async _handleServerModalSave() {
    const raw = this.dom.serverUrlInput?.value ?? "";
    const btn = this.dom.btnServerSave;
    if (btn) btn.disabled = true;
    this._setServerModalConnStatus("正在保存并测试连接…");
    const task = this.applyServerUrl(raw, {
      refreshCatalog: true,
      checkOta: true,
      autoLoadDefault: !this._modelInfo && this.params.get("simSmoke") !== "1",
      ping: true,
    });
    this._serverSavePromise = task;
    try {
      return await task;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async _runSimulatorSmokeTest() {
    const smokeTarget = String(this.params.get("smokeTarget") || "").trim();
    const smokeReportUrl = String(this.params.get("smokeReportUrl") || "").trim();
    const errors = [];
    const checks = {};

    // 1. Verify DOM & WebGL2 renderer initialized
    const webgl2Ready = Boolean(this.renderer?.gl);
    const tierId = this.tierManager.getDeviceInfo().activeTierId;
    checks.webgl2Ready = webgl2Ready;
    checks.tierDetected = Boolean(tierId);

    // 2. Open Server Settings modal, fill smokeTarget, trigger #btn-server-save click (real user flow!)
    let modalOpened = false;
    let saveCompleted = false;
    try {
      this.openServerModal();
      modalOpened = Boolean(this.dom.serverModal && !this.dom.serverModal.hidden);
      if (this.dom.serverUrlInput && smokeTarget) {
        this.dom.serverUrlInput.value = smokeTarget;
      }
      this._serverSavePromise = null;
      if (this.dom.btnServerSave) {
        this.dom.btnServerSave.click();
      } else {
        this._handleServerModalSave();
      }

      // 3. Wait for save + connection + refreshCatalog() to finish (up to 10s)
      const waitDeadline = nowMs() + 10000;
      while (!this._serverSavePromise && nowMs() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (this._serverSavePromise) {
        await Promise.race([
          this._serverSavePromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error("Server save timeout (10s)")), 10000)),
        ]);
        saveCompleted = true;
      } else {
        errors.push("btn-server-save click did not trigger save handler");
      }
    } catch (err) {
      errors.push(`Server modal flow error: ${err?.message || err}`);
    }
    checks.modalOpened = modalOpened;
    checks.saveCompleted = saveCompleted;

    // 4. Verify localStorage persistence of spatial_v2_server_url (containing ?k= when target has token)
    let localStorageSaved = "";
    try {
      localStorageSaved = String(globalThis.localStorage?.getItem(SERVER_URL_STORAGE_KEY) || "");
    } catch (_) {}
    const expectedParsed = smokeTarget ? parseServerUrlInput(smokeTarget) : null;
    const expectedDisplayUrl = expectedParsed?.displayUrl || "";
    checks.localStorageMatches = Boolean(
      expectedDisplayUrl
        ? localStorageSaved === expectedDisplayUrl && (!expectedParsed.hasToken || localStorageSaved.includes("?k="))
        : Boolean(localStorageSaved),
    );

    // 5. Verify native proxy, ping & catalog scenes (including calib-6dof)
    const displayPlugin = globalThis?.Capacitor?.Plugins?.SpatialDisplay || null;
    const hasConfigureRemote = typeof displayPlugin?.configureRemoteServer === "function";
    checks.nativeProxyUsed = hasConfigureRemote ? Boolean(this._usingNativeProxy) : true;
    checks.proxyLoopbackUrl = hasConfigureRemote
      ? String(this._serverUrl || "").startsWith("http://127.0.0.1:")
      : true;
    checks.pingOk = Boolean(this._lastServerPingOk);
    const catalogScenes = Array.isArray(this._catalog?.scenes)
      ? this._catalog.scenes.map((s) => s.id)
      : [];
    checks.catalogLoaded = catalogScenes.length > 0;
    checks.hasCalib6Dof = catalogScenes.includes("calib-6dof");

    // 6. Call SpatialDisplay.getDisplayMetrics & setImmersiveMode if plugin present
    let displayMetrics = null;
    let immersiveResult = null;
    if (displayPlugin) {
      if (typeof displayPlugin.getDisplayMetrics === "function") {
        try {
          displayMetrics = await displayPlugin.getDisplayMetrics();
        } catch (err) {
          errors.push(`getDisplayMetrics error: ${err?.message || err}`);
        }
      }
      if (typeof displayPlugin.setImmersiveMode === "function") {
        try {
          immersiveResult = await displayPlugin.setImmersiveMode({
            enabled: true,
            lockLandscape: true,
            keepScreenOn: true,
          });
        } catch (err) {
          errors.push(`setImmersiveMode error: ${err?.message || err}`);
        }
      }
    }
    checks.displayMetricsOk = displayPlugin ? Boolean(displayMetrics?.ok) : true;
    checks.immersiveOk = displayPlugin ? Boolean(immersiveResult?.ok) : true;

    // 7. Call SpatialPose.getStatus() if plugin present (explicitly recording Simulator ARKit unavailability)
    let poseStatus = null;
    const posePlugin = globalThis?.Capacitor?.Plugins?.SpatialPose || null;
    if (posePlugin && typeof posePlugin.getStatus === "function") {
      try {
        const rawPose = await posePlugin.getStatus();
        const arkitSupported = Boolean(rawPose?.arkitSupported ?? rawPose?.arSupported ?? false);
        const faceSupported = Boolean(rawPose?.faceSupported ?? false);
        const platform = String(rawPose?.platform || "unknown");
        poseStatus = {
          ...rawPose,
          arkitSupported,
          faceSupported,
          platform,
          simulatorNote:
            platform === "ios" && !arkitSupported
              ? "ARKit is unavailable on iOS Simulator (expected)"
              : null,
        };
      } catch (err) {
        errors.push(`SpatialPose.getStatus error: ${err?.message || err}`);
      }
    }
    checks.poseStatusOk = posePlugin ? Boolean(poseStatus) : true;

    const ok = errors.length === 0 && Object.values(checks).every(Boolean);
    const report = {
      ok,
      checks,
      tierId,
      serverState: {
        configuredServerUrl: this._configuredServerUrl,
        logicalServerUrl: this._logicalServerUrl,
        activeFetchBaseUrl: this._serverUrl,
        usingNativeProxy: this._usingNativeProxy,
        isRemoteServer: this._isRemoteServer,
        pingOk: this._lastServerPingOk,
        pingError: this._lastServerPingError,
        proxyInfo: this._serverProxyInfo,
      },
      displayMetrics,
      immersiveResult,
      poseStatus,
      localStorageSaved,
      catalogScenes,
      userAgent: globalThis?.navigator?.userAgent || "",
      errors,
    };
    this._simSmokeResult = report;
    if (typeof globalThis !== "undefined") {
      globalThis.__simSmokeResult = report;
    }

    // 8. POST JSON report to smokeReportUrl
    if (smokeReportUrl) {
      try {
        await fetch(smokeReportUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(report),
        });
      } catch (err) {
        report.errors.push(`smokeReportUrl POST failed: ${err?.message || err}`);
      }
    }

    this._setStatus(
      ok
        ? `simSmoke PASS · ${tierId} · scenes=${catalogScenes.length}`
        : `simSmoke FAIL · ${errors.join("; ") || JSON.stringify(checks)}`,
      !ok,
    );
    return report;
  }

  getCatalog() {
    return this._catalog;
  }

  async refreshCatalog() {
    const candidates = isNativeCapacitorShell()
      ? [this._resolveUrl("/scenes/catalog.json")]
      : [this._resolveUrl("/scenes/catalog.json"), "/scenes/catalog.json"];
    for (const url of candidates) {
      try {
        const resp = await fetch(url, { cache: "no-store" });
        if (resp.ok) {
          this._catalog = await resp.json();
          this.debugPanel?.populateCatalog(
            this._catalog,
            this._currentSceneId,
            this._currentVariantId,
          );
          this._populateHudSceneSelect();
          return this._catalog;
        }
      } catch (_) {}
    }
    this._catalog = null;
    return null;
  }

  _populateHudSceneSelect() {
    if (!this._catalog || !Array.isArray(this._catalog.scenes)) return;
    if (this.scenePicker) {
      this.scenePicker.populate(this._catalog, this._currentSceneId, this._currentVariantId);
    } else {
      const sel = this.dom.hudSceneSelect;
      if (!sel) return;
      sel.innerHTML = "";
      const curKey = `${this._currentSceneId || ""}::${this._currentVariantId || ""}`;
      for (const sc of this._catalog.scenes) {
        if (!Array.isArray(sc.variants)) continue;
        for (const v of sc.variants) {
          const opt = document.createElement("option");
          const key = `${sc.id}::${v.id}`;
          opt.value = key;
          opt.textContent = v.shortLabel || v.label || `${sc.id} / ${v.id}`;
          if (key === curKey) opt.selected = true;
          sel.appendChild(opt);
        }
      }
    }
    this._syncCornerVersionBadge();
  }

  _syncCornerVersionBadge() {
    const el = this.dom.cornerBadge;
    const formatted = formatCornerBadgeText({
      variant: this._currentVariantMeta || null,
      sceneId: this._currentSceneId || "",
      updaterSummary: this._updater?.getSummary?.() || null,
      serverOtaVersion: this._catalog?.serverOtaVersion || null,
    });
    this._cornerBadgeText = formatted.text;
    if (!el) return formatted.text;
    el.textContent = formatted.text;
    el.classList.toggle("is-legacy", Boolean(formatted.isLegacy));
    el.classList.toggle("is-calib", formatted.prefix === "🔧");
    el.classList.toggle("is-latest", formatted.prefix === "⭐");
    return formatted.text;
  }

  openScenePicker() {
    this.scenePicker?.open?.();
  }

  closeScenePicker() {
    this.scenePicker?.close?.();
  }

  setShowLegacyScenes(flag) {
    this.scenePicker?.setShowLegacy?.(Boolean(flag));
  }

  _updateStageBanner(variant) {
    const banner = this.dom.stageBanner;
    const tagEl = this.dom.stageTag;
    const textEl = this.dom.stageText;
    if (!banner || !textEl) return;
    const note = variant?.stageNote || variant?.notice || "";
    if (!note) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    banner.classList.remove("severity-wip", "severity-info", "severity-warn");
    const sev = variant?.stageSeverity || "wip";
    banner.classList.add(`severity-${sev}`);
    if (tagEl) {
      tagEl.textContent = variant?.stageTag || "⭐ 最新";
      tagEl.hidden = false;
    }
    textEl.textContent = note;
    this._layoutStageBannerBelowTopbar();
  }

  _layoutStageBannerBelowTopbar() {
    const banner = this.dom.stageBanner;
    const topbar = typeof document !== "undefined" ? document.getElementById("fourdgs-topbar") : null;
    if (!banner || banner.hidden || !topbar) return;
    try {
      const rect = topbar.getBoundingClientRect();
      if (rect && rect.bottom > 0) {
        banner.style.top = `${Math.round(rect.bottom + 6)}px`;
      }
    } catch (_) {}
  }

  async loadCatalogVariant(sceneId, variantId = null, opts = {}) {
    if (!this._catalog) await this.refreshCatalog();
    const sc = this._catalog?.scenes?.find((s) => s.id === sceneId);
    if (!sc) throw new Error(`Scene '${sceneId}' not found in catalog.`);
    const variant =
      (variantId &&
        sc.variants?.find((v) => v.id === variantId || v.file === variantId)) ||
      sc.variants?.find((v) => v.recommended) ||
      sc.variants?.[0];
    if (!variant) throw new Error(`Variant '${variantId}' not found in scene '${sceneId}'.`);

    this._currentSceneId = sc.id;
    this._currentVariantId = variant.id;
    this._currentVariantMeta = variant;
    const rawStreamManifest =
      variant.streamManifestUrl ||
      variant.stream_manifest_url ||
      variant.streamUrl ||
      variant.manifestUrl ||
      (variant.file && /manifest\.json(\?|$)/i.test(variant.file)
        ? (variant.file.startsWith("/") || /^https?:/i.test(variant.file) ? variant.file : `/scenes/${variant.file}`)
        : null);
    const url = rawStreamManifest
      ? this._resolveUrl(
          rawStreamManifest.startsWith("/") || /^https?:/i.test(rawStreamManifest)
            ? rawStreamManifest
            : `/scenes/${rawStreamManifest}`,
        )
      : this._resolveUrl(`/scenes/${variant.file}`);
    const view = variant.view || sc.view || null;
    const limits = variant.limits || sc.limits || null;
    const metricScale = variant.metric_scale ?? sc.metric_scale ?? null;
    const rawBgMeshUrl = variant.bgMeshUrl || variant.bg_mesh_url || sc.bgMeshUrl || sc.bg_mesh_url || null;
    const rawBgMetaUrl = variant.bgMetaUrl || variant.bg_meta_url || sc.bgMetaUrl || sc.bg_meta_url || null;
    const rawLayersMetaUrl =
      variant.layersMetaUrl || variant.layers_meta_url || sc.layersMetaUrl || sc.layers_meta_url || null;
    this.debugPanel?.populateCatalog(this._catalog, sc.id, variant.id);
    this._populateHudSceneSelect();
    this._updateStageBanner(variant);
    this._syncCornerVersionBadge();
    const loadOpts = {
      name: variant.shortLabel || `${sc.id}/${variant.id}`,
      view,
      limits,
      metricScale,
      bgMeshUrl: rawBgMeshUrl ? this._resolveUrl(rawBgMeshUrl) : null,
      bgMetaUrl: rawBgMetaUrl ? this._resolveUrl(rawBgMetaUrl) : null,
      layersMetaUrl: rawLayersMetaUrl ? this._resolveUrl(rawLayersMetaUrl) : null,
      catalogScene: sc,
      catalogVariant: variant,
      fps: Number(variant.fps ?? sc.fps) > 0 ? Number(variant.fps ?? sc.fps) : null,
      autoplay: opts.autoplay ?? true,
    };
    if (variant.procedural || sc.procedural || sc.id === "calib-6dof") {
      return this.loadProceduralScene(variant.procedural || sc.procedural || "calib-6dof", loadOpts);
    }
    if (rawStreamManifest) {
      return this.loadStreamingScene(url, loadOpts);
    }
    return this.loadScene(url, loadOpts);
  }

  async loadProceduralScene(kind = "calib-6dof", opts = {}) {
    ++this._loadGen;
    this._loadAbort?.abort();
    this._loadAbort = null;
    this._destroyStreamingState();
    this._terminateSorter();
    this._bgMeshRenderer.dispose();
    this.renderer.setBgMeshRenderer(null);
    this._bgMeta = null;
    this._audio?.destroy();
    this._audio = null;
    this._playing = false;
    this._time = 0;
    this._lastError = null;
    this._resetAtwPipeline();

    if (!this._calibRoomRenderer) {
      this._calibRoomRenderer = new CalibRoomRenderer(this.renderer.gl);
    }
    this._calibRoomActive = true;
    this._currentSceneId = opts.catalogScene?.id || kind || "calib-6dof";
    this._currentVariantId = opts.catalogVariant?.id || "calib-6dof-room";
    this._currentVariantMeta = opts.catalogVariant || {
      id: "calib-6dof-room",
      group: "calibration",
      versionTag: "6DoF 校准",
      releaseDate: "11-23",
      cornerLabel: "6DoF 校准 · 11-23",
      stageTag: "🔧 6DoF 校准",
      stageSeverity: "info",
      stageNote: "1:1 米制校准房间（默认关闭限位 · 60fps 直出）",
    };

    this._baseView = opts.view ? { ...opts.view } : { ...CALIB_ROOM_VIEW };
    this._params.metricScale = 1.0;
    // Standing space clamp OFF by default in calib-6dof unless ?clamp=1 explicitly requested
    this._params.standingClampEnabled = this.params.get("clamp") === "1";
    this.poseController.setAutoRecenterOnConvergence(false);
    this.coverageGuard.reset();
    this._exactAngleHold = false;
    this._v5Meta = {
      view: this._baseView,
      metricScale: 1.0,
      sourceAspect: null,
      layers: null,
    };

    this._modelInfo = {
      name: "calib-6dof",
      format: "procedural",
      procedural: kind || "calib-6dof",
      timelineMode: 0,
      count: 0,
      sourceCount: 0,
      degree: 0,
      nFrames: 1,
      fps: 60,
      duration: 0,
      playable: false,
      loop: false,
      playbackRate: 1,
      bounds: { center: [0, 0.55, -1.5], radius: 4.5 },
      hasAudio: false,
      sourceAspect: null,
      layers: null,
      personCount: 0,
      bgCount: 0,
      bgMeshLoaded: false,
      bgMeshTriangles: 0,
      embeddedLayers: { hasEmbeddedLayers: false, activeLodLayer: "procedural" },
    };
    this._sceneMeta = { ...CALIB_ROOM_META };
    this._latestOrder = new Uint32Array(0);
    this._latestOrderTime = 0;
    this.touchOrbit.reset();
    this._status = "ready";
    this._progress = 1;
    this._updateProgressBar(1, false);
    this._updateStageBanner(this._currentVariantMeta);
    this.debugPanel?.populateCatalog(this._catalog, this._currentSceneId, this._currentVariantId);
    this._populateHudSceneSelect();

    const camFrame = this._computeCameraFrame(nowMs());
    this._renderNow(camFrame);

    if (this.poseController.getStatusSummary().replayActive) {
      this.poseController.restartReplay();
    }

    this._setStatus("calib-6dof · 1:1 米制校准房间 (60fps 直出 · 限位关闭)");
    this.debugPanel?.syncControlsFromState(this.getState());
    this._syncTransportUi();
    return this.getState();
  }

  async _createSortWorkerChecked() {
    let worker;
    try {
      worker = createModuleWorker(
        new URL("../../vendor/ftgs/sort-worker.js", import.meta.url),
      );
    } catch (_) {
      return null;
    }
    const ok = await new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.onmessage = null;
        worker.onerror = null;
        if (!val) {
          try { worker.terminate(); } catch (_) {}
        }
        resolve(val);
      };
      const timer = setTimeout(() => done(false), 1800);
      worker.onmessage = ({ data }) => {
        if (data?.type === "pong") done(true);
      };
      worker.onerror = () => done(false);
      try {
        worker.postMessage({ type: "ping" });
      } catch (_) {
        done(false);
      }
    });
    return ok ? worker : null;
  }

  async loadScene(input, opts = {}) {
    if (typeof input === "string" && /manifest\.json(\?|$)/i.test(input)) {
      return this.loadStreamingScene(input, opts);
    }
    if (input instanceof URL && /manifest\.json(\?|$)/i.test(input.pathname)) {
      return this.loadStreamingScene(input.href, opts);
    }
    const gen = ++this._loadGen;
    this._loadAbort?.abort();
    const abortCtrl = (this._loadAbort = new AbortController());
    this._calibRoomActive = false;
    this._params.standingClampEnabled = this.params.get("clamp") === "0" ? false : true;
    this.poseController.setAutoRecenterOnConvergence(true);
    this._destroyStreamingState();
    this._status = "loading";
    this._progress = 0;
    this._lastError = null;
    this._setStatus("正在下载并解码 4DGS 场景…");
    this._updateProgressBar(0.02, true);

    const tierCfg = this.tierManager.getActiveConfig();
    const maxPoints = opts.maxPoints ?? tierCfg.maxPoints ?? 3000000;

    // Resolve BG mesh, BG meta & embedded layer sidecar URLs (honoring URL overrides)
    let resolvedBgMeshUrl = null;
    if (this._bgMeshParam !== null) {
      if (!/^(0|false|none|off)$/i.test(this._bgMeshParam) && this._bgMeshParam.length > 0) {
        resolvedBgMeshUrl = this._resolveUrl(this._bgMeshParam);
      }
    } else if (opts.bgMeshUrl) {
      resolvedBgMeshUrl = this._resolveUrl(opts.bgMeshUrl);
    }
    const resolvedBgMetaUrl = opts.bgMetaUrl ? this._resolveUrl(opts.bgMetaUrl) : null;
    let resolvedLayersMetaUrl = null;
    if (this._layersMetaParam) {
      resolvedLayersMetaUrl = this._resolveUrl(this._layersMetaParam);
    } else if (opts.layersMetaUrl) {
      resolvedLayersMetaUrl = this._resolveUrl(opts.layersMetaUrl);
    }

    // Start parallel fetches for BG mesh, BG meta, and explicit layers sidecar alongside TSOG
    // (wrap errors so an early TSOG abort/error never triggers an unhandled Promise rejection)
    const bgMeshFetchPromise = resolvedBgMeshUrl
      ? fetch(resolvedBgMeshUrl, { signal: abortCtrl.signal })
          .then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status} loading BG mesh ${resolvedBgMeshUrl}`);
            return r.arrayBuffer();
          })
          .then((buf) => ({ buf, error: null }))
          .catch((error) => ({ buf: null, error }))
      : Promise.resolve({ buf: null, error: null });
    const bgMetaFetchPromise = resolvedBgMetaUrl
      ? fetch(resolvedBgMetaUrl, { signal: abortCtrl.signal })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
      : Promise.resolve(null);
    const explicitLayersFetchPromise = resolvedLayersMetaUrl
      ? fetch(resolvedLayersMetaUrl, { signal: abortCtrl.signal })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
      : Promise.resolve(null);

    let pendingAudio = null;
    try {
      let blob = input;
      let name = opts.name;
      let inputUrlStr = null;
      if (typeof input === "string" || input instanceof URL) {
        inputUrlStr = String(input);
        const resp = await fetch(inputUrlStr, { signal: abortCtrl.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ${input}`);
        blob = await resp.blob();
        if (!name) name = inputUrlStr.split("/").pop() || "4dgs-scene";
      } else if (blob instanceof Blob && !name) {
        name = blob.name || "local-scene";
      }
      if (!(blob instanceof Blob)) {
        throw new TypeError("loadScene expects a URL, File, or Blob.");
      }

      // Peek raw TSOG meta.json + explicit sidecar BEFORE decode so embedded layered prefix
      // models are never strided by tsog.js subsampling when slicing to baseCount.
      const [rawTsogMeta, explicitSidecar] = await Promise.all([
        peekTsogRawMeta(blob),
        explicitLayersFetchPromise,
      ]);
      if (gen !== this._loadGen) return this.getState();

      let sidecarMeta = explicitSidecar || opts.sidecarMeta || null;
      const preInlineMeta = {
        ...(opts.catalogScene || {}),
        ...(opts.catalogVariant || {}),
        ...(rawTsogMeta || {}),
      };
      let preLayers = parseEmbeddedLayers(preInlineMeta, sidecarMeta, rawTsogMeta?.count || 0);

      // Sidecar layers JSON is fetched only when explicitly declared via `catalogVariant.layersMetaUrl`
      // or `?layersMeta=...` (prevents noisy 404 console logs on non-sidecar scenes).
      if (gen !== this._loadGen) return this.getState();

      // For embedded layered prefix scenes, decode full sequential indices so [0..baseCount) is exact
      // (tsog.js strides uniformly whenever maxPoints < meta.count), then slice to [0..baseCount) below.
      const decodeMaxPoints =
        preLayers.hasEmbeddedLayers && rawTsogMeta?.count > 0
          ? Math.max(maxPoints, rawTsogMeta.count)
          : maxPoints;

      let data = await readModelInWorker(blob, {
        maxPoints: decodeMaxPoints,
        signal: abortCtrl.signal,
        onProgress: (p) => {
          if (gen !== this._loadGen) return;
          this._progress = p;
          this._updateProgressBar(p, true);
          this._setStatus(`解码 4DGS 资产 ${(p * 100).toFixed(0)}%…`);
        },
      });
      if (gen !== this._loadGen) return this.getState();

      // Merge raw TSOG meta (preserving custom embedded-layer fields not whitelisted in tsog.js)
      const fullTsogMeta = rawTsogMeta ? { ...rawTsogMeta, ...(data.meta || {}) } : (data.meta || null);
      const layerInfo = parseEmbeddedLayers(
        fullTsogMeta || opts.catalogVariant || null,
        sidecarMeta,
        data.sourceCount || data.count,
      );

      let loadedDetailLayer = false;
      if (layerInfo.hasEmbeddedLayers) {
        if (tierCfg.loadDetailLayer === false && layerInfo.baseCount > 0 && layerInfo.baseCount < data.count) {
          // Low-end device: load & upload ONLY the base layer prefix [0..baseCount)
          data = sliceDecodedModelToPrefix(data, layerInfo.baseCount);
          loadedDetailLayer = false;
        } else {
          loadedDetailLayer = true;
        }
      }
      this.tierManager.setSceneLayeredMode(layerInfo, { loadedDetailLayer });

      // Await parallel BG mesh & BG meta fetches, then upload or cleanly dispose previous BG mesh
      const [bgMeshRes, bgMeta] = await Promise.all([bgMeshFetchPromise, bgMetaFetchPromise]);
      if (gen !== this._loadGen) return this.getState();
      if (bgMeshRes?.error) throw bgMeshRes.error;
      const bgMeshBuf = bgMeshRes?.buf || null;
      this._bgMeta = bgMeta || null;
      if (bgMeshBuf && resolvedBgMeshUrl) {
        this._setStatus("加载分层背景 Mesh 纹理…");
        await this._bgMeshRenderer.loadGlb(bgMeshBuf, {
          sourceUrl: resolvedBgMeshUrl,
          maxTextureSize: tierCfg.maxBgTextureSize || 4096,
          signal: abortCtrl.signal,
        });
        if (gen !== this._loadGen) return this.getState();
        this.renderer.setBgMeshRenderer(this._bgMeshRenderer);
      } else {
        this._bgMeshRenderer.dispose();
        this.renderer.setBgMeshRenderer(null);
      }

      // Resolve playback timing (prefers TSOG metadata -> positive catalog fps -> 24fps fallback; handles static 3DGS)
      const optFps = Number(opts.fps);
      const validOptFps = Number.isFinite(optFps) && optFps > 0 ? optFps : undefined;
      const nativeFps =
        (Number(data.playback?.fps) > 0 ? Number(data.playback.fps) : undefined) ??
        (Number(data.fps) > 0 ? Number(data.fps) : undefined);
      const fallbackFps = validOptFps ?? nativeFps ?? 24;
      const playback = resolvePlayback(data, {
        fps: nativeFps ? undefined : fallbackFps,
      });

      if (data.audio?.blob) {
        pendingAudio = new AudioTrack(data.audio.blob, () => this._syncTransportUi());
      }

      // Upload GPU textures (respecting tier half-float policy)
      this.renderer.setModel(data, {
        halfFloatVelocity: tierCfg.halfFloatVelocity,
        halfFloatCovariance: tierCfg.halfFloatCovariance,
        halfFloatHarmonics: tierCfg.halfFloatHarmonics,
        maxShDegree: tierCfg.maxShDegree,
      });

      // Set up async sort worker (with automatic main-thread CSR fallback if worker blocked)
      this._terminateSorter();
      const worker = await this._createSortWorkerChecked();
      if (gen !== this._loadGen) {
        worker?.terminate();
        pendingAudio?.destroy();
        return this.getState();
      }

      const sortModelPayload = {
        positionTime: data.positionTime,
        velocityDuration: data.velocityDuration,
        alpha: data.alpha,
        splatRadius: data.splatRadius || null,
        useVelocity: data.useVelocity,
        opacityFloor: data.opacityFloor,
        timelineMode: data.timelineMode,
        nFrames: data.nFrames,
      };

      if (worker) {
        this._connectSortWorker(worker, sortModelPayload);
      } else {
        this._mainThreadSorter = createSorter(sortModelPayload);
      }

      // Parse unified V5 + catalog camera view, limits, metricScale & coverage metadata (W1 / W3)
      const parsedMeta = parseSceneCameraMeta(
        fullTsogMeta,
        opts.catalogScene || null,
        opts.catalogVariant || null,
      );
      this._v5Meta = parsedMeta;

      const hasExplicitMetaView = Boolean(
        fullTsogMeta?.view ||
          fullTsogMeta?.source_camera ||
          opts.view ||
          opts.catalogVariant?.view ||
          opts.catalogScene?.view ||
          this._bgMeta?.default_camera?.view,
      );
      this._baseView = hasExplicitMetaView
        ? (parsedMeta.view || opts.view || this._bgMeta?.default_camera?.view)
        : {
            eye: [
              data.bounds.center[0],
              data.bounds.center[1] + data.bounds.radius * 0.4,
              data.bounds.center[2] + data.bounds.radius * 2.2,
            ],
            target: [...data.bounds.center],
            up: "y",
            fov: 60,
          };
      this._params.limits = opts.limits
        ? { ...parsedMeta.limits, ...opts.limits }
        : { ...parsedMeta.limits };
      this.touchOrbit.setLimits(this._params.limits);
      if (Number.isFinite(opts.metricScale)) {
        this._params.metricScale = clamp(opts.metricScale, 0.25, 4.0);
      } else if (Number.isFinite(parsedMeta.metricScale)) {
        this._params.metricScale = clamp(parsedMeta.metricScale, 0.25, 4.0);
      }

      // Apply scene coverage parameters (preserving explicit URL query overrides if present)
      if (parsedMeta.coverage) {
        const covPatch = { ...parsedMeta.coverage };
        if (this.params.has("covThreshold")) delete covPatch.threshold;
        if (this.params.has("covTransition")) delete covPatch.transition;
        if (this.params.has("maxUncovered")) delete covPatch.maxUncoveredRatio;
        this.setCoverageParams(covPatch);
      }
      this.coverageGuard.reset();
      this._exactAngleHold = false;

      this._audio?.destroy();
      this._audio = pendingAudio;
      pendingAudio = null;
      this._audioSeekPending = false;

      const bgSummary = this._bgMeshRenderer.getSummary();
      const embeddedState = this.tierManager.getEmbeddedLayerState();

      this._modelInfo = {
        name,
        format: data.format,
        timelineMode: data.timelineMode,
        count: data.count,
        sourceCount: data.sourceCount,
        degree: data.degree,
        nFrames: playback.nFrames,
        fps: playback.fps,
        duration: playback.duration,
        playable: playback.playable,
        loop: playback.loop,
        playbackRate: playback.playbackRate,
        bounds: data.bounds,
        hasAudio: Boolean(this._audio),
        sourceAspect: parsedMeta.sourceAspect ?? null,
        layers: parsedMeta.layers ?? null,
        personCount: parsedMeta.personCount ?? null,
        bgCount: parsedMeta.bgCount ?? null,
        bgMeshLoaded: bgSummary.loaded,
        bgMeshTriangles: bgSummary.totalTriangles,
        embeddedLayers: embeddedState,
      };
      this._sceneMeta = fullTsogMeta || null;

      this._time = 0;
      this._latestOrder = new Uint32Array(0);
      this._latestOrderTime = 0;
      this._lastSortedTime = -1;
      this._lastSortedView = null;
      this._lastSortedMaxPointIndex = 0;
      this._lastSortDispatchMs = -1;
      this._sortDirty = true;
      this._resetAtwPipeline();
      this.touchOrbit.reset();
      this._status = "ready";
      this._progress = 1;
      this._updateProgressBar(1, false);

      // Trigger and await first sort so canvas immediately renders splats before loadScene resolves
      const firstSortPromise = new Promise((resolve) => {
        this._firstSortResolve = resolve;
        setTimeout(() => {
          if (this._firstSortResolve === resolve) {
            this._firstSortResolve = null;
            resolve();
          }
        }, 2500);
      });
      this._computeCameraAndDispatchSort(nowMs(), true);
      await firstSortPromise;
      this._renderNow();
      // Capture baseline uncovered ratio at neutral default view for coverage-driven elastic pullback
      try {
        const initCov = this.renderer.readCoverageStats({ fullRes: false });
        this._lastCoverageStats = initCov;
        if (initCov && initCov.valid) {
          this.coverageGuard.captureBaseline(initCov.uncoveredRatio);
        }
      } catch (_) {}

      if (opts.autoplay !== false && this._modelInfo.playable) {
        this.play();
      } else {
        this.pause();
      }

      // Sync standard 30s replay start with scene-ready playback so recording begins cleanly at t=0 origin
      if (this.poseController.getStatusSummary().replayActive) {
        this.poseController.restartReplay();
      }

      const bgTag = bgSummary.loaded ? ` · BG ${Math.round(bgSummary.totalTriangles / 1000)}k tris` : "";
      const lodTag = embeddedState.hasEmbeddedLayers ? ` · LOD:${embeddedState.activeLodLayer}` : "";
      this._setStatus(
        `${name} · ${(data.count / 1e6).toFixed(2)}M splats${bgTag}${lodTag} · ${playback.fps.toFixed(0)}fps · ${tierCfg.id}`,
      );
      this.debugPanel?.syncControlsFromState(this.getState());
      this._syncTransportUi();
      return this.getState();
    } catch (err) {
      pendingAudio?.destroy();
      if (gen !== this._loadGen) return this.getState();
      this._status = "error";
      this._lastError = err?.message || String(err);
      this._updateProgressBar(0, false);
      this._setStatus(`加载失败: ${this._lastError}`, true);
      throw err;
    }
  }

  _terminateSorter() {
    if (this._sortWorker) {
      this._sortWorker.onmessage = null;
      this._sortWorker.onerror = null;
      try { this._sortWorker.terminate(); } catch (_) {}
      this._sortWorker = null;
    }
    this._mainThreadSorter = null;
    this._sortPending = false;
  }

  _connectSortWorker(worker, modelPayload) {
    this._sortWorker = worker;
    this._sortPending = false;
    worker.onmessage = ({ data: msg }) => {
      if (this._sortWorker !== worker) return;
      if (msg.type === "error") {
        this._sortPending = false;
        this._lastError = `Sort worker error: ${msg.message}`;
        return;
      }
      if (msg.type === "sorted") {
        this._sortPending = false;
        this._latestOrder = msg.order;
        this._latestOrderTime = this._pendingSortTime;
        this._sortStats.sortMs = Number(msg.sortMs || 0);
        this._sortStats.scannedCount = Number(msg.scannedCount || 0);
        this._sortStats.visibleCount = Number(msg.visibleCount || msg.order.length);
        this._sortStats.totalVisibleCount = Number(msg.totalVisibleCount || msg.order.length);
        this._sortStats.culledByFrustum = Number(msg.culledByFrustum || 0);
        if (this._firstSortResolve) {
          const fn = this._firstSortResolve;
          this._firstSortResolve = null;
          fn();
        }
      }
    };
    worker.onerror = (ev) => {
      if (this._sortWorker !== worker) return;
      this._sortPending = false;
      this._lastError = `Sort worker crashed: ${ev?.message || "unknown"}`;
    };
    const transferables = [
      modelPayload.positionTime.buffer,
      modelPayload.velocityDuration.buffer,
      modelPayload.alpha.buffer,
    ];
    if (modelPayload.splatRadius?.buffer && !transferables.includes(modelPayload.splatRadius.buffer)) {
      transferables.push(modelPayload.splatRadius.buffer);
    }
    worker.postMessage({ type: "model", model: modelPayload }, transferables);
  }

  _resolveManifestRelativeUrl(relOrAbs, manifestUrl) {
    return resolveManifestAssetUrl(relOrAbs, manifestUrl, this._serverUrlOptions());
  }

  _resolveSeekWaiters(frameIndex = -1) {
    if (!this._seekWaitResolvers.length) return;
    const remaining = [];
    for (const item of this._seekWaitResolvers) {
      if (frameIndex < 0 || item.frameIndex === frameIndex) {
        clearTimeout(item.timer);
        try {
          item.resolve(frameIndex);
        } catch (_) {}
      } else {
        remaining.push(item);
      }
    }
    this._seekWaitResolvers = remaining;
  }

  _destroyStreamingState() {
    this._resolveSeekWaiters(-1);
    if (this._streamManager) {
      try {
        this._streamManager.destroy();
      } catch (_) {}
      this._streamManager = null;
    }
    this._streamManifest = null;
    this._streamManifestUrl = null;
    this._gpuFrameIndex = -1;
    this._pendingFrameSwap = null;
    this._hasUnrenderedStreamFrame = false;
    this._preSortedFrame = null;
    this._pendingSortIsPresort = false;
    this._pendingSortFrameIndex = -1;
    this._lastStreamTargetFrame = -1;
    this._pendingForcedSeekFrame = -1;
    this._remotePreloading = false;
    this._mainThreadStreamFrames.clear();
    this._mainThreadStreamWorkspace = null;
  }

  _updatePeakMemory() {
    const jsHeap = Number(globalThis.performance?.memory?.usedJSHeapSize) || 0;
    const cpuCache = Number(this._streamManager?.getStats?.()?.cpuFrameCacheBytes) || 0;
    const vram = Number(this.renderer?.getLastFrameTimings?.()?.vramEstimateBytes) || 0;
    if (jsHeap > this._peakMemory.peakJsHeapBytes) this._peakMemory.peakJsHeapBytes = jsHeap;
    if (cpuCache > this._peakMemory.peakCpuFrameCacheBytes) {
      this._peakMemory.peakCpuFrameCacheBytes = cpuCache;
    }
    if (vram > this._peakMemory.peakVramEstimateBytes) {
      this._peakMemory.peakVramEstimateBytes = vram;
    }
  }

  _getStreamingStats() {
    if (!this._streamManager) return null;
    const st = this._streamManager.getStats();
    const glT = this.renderer?.getLastFrameTimings?.() || {};
    const jsHeapBytes = Number(globalThis.performance?.memory?.usedJSHeapSize) || 0;
    const vramEstimateBytes = Number(glT.vramEstimateBytes || 0);
    if (jsHeapBytes > this._peakMemory.peakJsHeapBytes) {
      this._peakMemory.peakJsHeapBytes = jsHeapBytes;
    }
    if (st.cpuFrameCacheBytes > this._peakMemory.peakCpuFrameCacheBytes) {
      this._peakMemory.peakCpuFrameCacheBytes = st.cpuFrameCacheBytes;
    }
    if (vramEstimateBytes > this._peakMemory.peakVramEstimateBytes) {
      this._peakMemory.peakVramEstimateBytes = vramEstimateBytes;
    }
    return {
      ...st,
      gpuFrameIndex: this._gpuFrameIndex,
      streamUploadMs: Number((glT.streamUploadMs || 0).toFixed(3)),
      jsHeapBytes,
      peakJsHeapBytes: this._peakMemory.peakJsHeapBytes,
      vramEstimateBytes,
      peakVramEstimateBytes: this._peakMemory.peakVramEstimateBytes,
    };
  }

  _initMainThreadStreamSorter(maxPoints, opacityFloor = 0) {
    const cap = Math.max(1, Math.floor(Number(maxPoints) || 1));
    this._mainThreadStreamFrames.clear();
    this._mainThreadStreamWorkspace = {
      support: null,
      index: null,
      depths: new Float32Array(cap),
      ids: new Uint32Array(cap),
      scores: new Float32Array(cap),
      impKeys: new Uint8Array(cap),
      impBins: new Uint32Array(256),
      keys: new Uint16Array(cap),
      bins: new Uint32Array(65536),
      maxPoints: cap,
      opacityFloor: Number(opacityFloor) || 0,
    };
  }

  _registerStreamFrameWithSorter(frame) {
    if (!frame) return;
    if (this._sortWorker) {
      const posCopy = frame.positionTime.slice();
      const alphaCopy = frame.alpha.slice();
      const radCopy = frame.splatRadius ? frame.splatRadius.slice() : null;
      const transferables = [posCopy.buffer, alphaCopy.buffer];
      if (radCopy) transferables.push(radCopy.buffer);
      try {
        this._sortWorker.postMessage(
          {
            type: "stream_put_frame",
            frameIndex: frame.frameIndex,
            count: frame.count,
            baseCount: frame.baseCount,
            positionTime: posCopy,
            alpha: alphaCopy,
            splatRadius: radCopy,
          },
          transferables,
        );
      } catch (_) {}
      return;
    }
    if (this._mainThreadStreamWorkspace) {
      if (frame.count > this._mainThreadStreamWorkspace.maxPoints) {
        this._initMainThreadStreamSorter(frame.count, this._mainThreadStreamWorkspace.opacityFloor);
      }
      this._mainThreadStreamFrames.set(frame.frameIndex, {
        positionTime: frame.positionTime,
        velocityDuration: null,
        alpha: frame.alpha,
        splatRadius: frame.splatRadius || null,
        count: frame.count,
        baseCount: frame.baseCount,
        useVelocity: false,
        opacityFloor: this._mainThreadStreamWorkspace.opacityFloor || 0,
        timelineMode: 2,
      });
    }
  }

  _evictStreamFrameFromSorter(frameIndex) {
    if (this._sortWorker) {
      try {
        this._sortWorker.postMessage({ type: "stream_evict_frame", frameIndex });
      } catch (_) {}
    }
    this._mainThreadStreamFrames.delete(frameIndex);
  }

  _commitPendingStreamFrame() {
    const swap = this._pendingFrameSwap;
    if (!swap || !this._streamManager) return false;
    const frame = this._streamManager.getFrame(swap.frameIndex);
    if (!frame) {
      this._pendingFrameSwap = null;
      return false;
    }
    this.renderer.uploadStreamingFrame(frame);
    this._gpuFrameIndex = frame.frameIndex;
    this._hasUnrenderedStreamFrame = true;
    this._latestOrder = swap.order;
    this._latestOrderTime = frame.frameIndex;
    if (this._modelInfo) {
      this._modelInfo.count = frame.count;
      this._modelInfo.baseCount = frame.baseCount;
      this._modelInfo.detailCount = frame.detailCount;
    }
    this._pendingFrameSwap = null;
    this._updatePeakMemory();
    if (this._firstSortResolve) {
      const fn = this._firstSortResolve;
      this._firstSortResolve = null;
      fn();
    }
    this._resolveSeekWaiters(frame.frameIndex);
    return true;
  }

  _connectStreamingSortWorker(worker, maxPoints, opacityFloor = 0) {
    this._sortWorker = worker;
    this._sortPending = false;
    worker.onmessage = ({ data: msg }) => {
      if (this._sortWorker !== worker) return;
      if (msg.type === "error") {
        this._sortPending = false;
        this._pendingSortIsPresort = false;
        this._lastError = `Sort worker error: ${msg.message}`;
        return;
      }
      if (msg.type === "stream_recycled") {
        this._streamManager?.recycleSorterBuffers?.(msg.buffers);
        return;
      }
      if (msg.type === "sort_miss") {
        this._sortPending = false;
        this._pendingSortIsPresort = false;
        const missed = this._streamManager?.getFrame(msg.frameIndex);
        if (missed) {
          this._registerStreamFrameWithSorter(missed);
          this._sortDirty = true;
        }
        return;
      }
      if (msg.type === "sorted") {
        this._sortPending = false;
        const wasPresort = Boolean(this._pendingSortIsPresort);
        this._pendingSortIsPresort = false;
        const reqId = Number(msg.requestId || 0);
        if (reqId > 0 && reqId < (this._lastAppliedSortRequestId || 0)) {
          return;
        }
        if (reqId > 0) this._lastAppliedSortRequestId = reqId;
        this._sortStats.sortMs = Number(msg.sortMs || 0);
        this._sortStats.scannedCount = Number(msg.scannedCount || 0);
        this._sortStats.visibleCount = Number(msg.visibleCount || msg.order.length);
        this._sortStats.totalVisibleCount = Number(msg.totalVisibleCount || msg.order.length);
        this._sortStats.culledByFrustum = Number(msg.culledByFrustum || 0);

        const sortedFrameIdx =
          msg.frameIndex !== undefined && msg.frameIndex !== null
            ? Number(msg.frameIndex)
            : this._pendingSortFrameIndex;

        if (wasPresort && sortedFrameIdx !== this._lastStreamTargetFrame) {
          this._preSortedFrame = { frameIndex: sortedFrameIdx, order: msg.order };
        } else if (sortedFrameIdx === this._gpuFrameIndex) {
          this._latestOrder = msg.order;
          this._latestOrderTime = sortedFrameIdx;
          if (this._firstSortResolve) {
            const fn = this._firstSortResolve;
            this._firstSortResolve = null;
            fn();
          }
          this._resolveSeekWaiters(sortedFrameIdx);
        } else {
          this._pendingFrameSwap = { frameIndex: sortedFrameIdx, order: msg.order };
          if (!this._contentInFlight && !this._isAtwActive()) {
            this._commitPendingStreamFrame();
          }
        }

        if (this._pendingForcedSeekFrame >= 0 && this._pendingForcedSeekFrame !== sortedFrameIdx) {
          const nextSeekFrame = this._pendingForcedSeekFrame;
          this._pendingForcedSeekFrame = -1;
          if (this._streamManager?.hasFrame(nextSeekFrame)) {
            this._sortDirty = true;
            this._computeCameraAndDispatchSort(nowMs(), true);
          }
        }
      }
    };
    worker.onerror = (ev) => {
      if (this._sortWorker !== worker) return;
      this._sortPending = false;
      this._lastError = `Sort worker crashed: ${ev?.message || "unknown"}`;
    };
    worker.postMessage({
      type: "stream_init",
      maxPoints: Math.max(1, Math.floor(Number(maxPoints) || 1)),
      opacityFloor: Number(opacityFloor) || 0,
    });
  }

  async loadStreamingScene(manifestUrl, opts = {}) {
    const loadStartMs = nowMs();
    const gen = ++this._loadGen;
    this._loadAbort?.abort();
    const abortCtrl = (this._loadAbort = new AbortController());
    this._calibRoomActive = false;
    this._params.standingClampEnabled = this.params.get("clamp") === "0" ? false : true;
    this.poseController.setAutoRecenterOnConvergence(true);
    this._destroyStreamingState();
    this._terminateSorter();
    this._audio?.destroy();
    this._audio = null;

    this._status = "loading";
    this._progress = 0;
    this._lastError = null;
    this._setStatus("正在加载流式 4DGS 场景清单…");
    this._updateProgressBar(0.05, true);

    const resolvedManifestUrl = this._resolveUrl(manifestUrl);
    const tierCfg = this.tierManager.getActiveConfig();
    const bgMeshDisabled =
      this._bgMeshParam !== null && /^(0|false|none|off)$/i.test(this._bgMeshParam);
    const preBgMeshUrl = bgMeshDisabled
      ? null
      : this._bgMeshParam
        ? this._resolveUrl(this._bgMeshParam)
        : opts.bgMeshUrl
          ? this._resolveUrl(opts.bgMeshUrl)
          : null;
    const preBgMetaUrl = opts.bgMetaUrl ? this._resolveUrl(opts.bgMetaUrl) : null;

    const startBgMeshFetch = (url) =>
      url
        ? fetch(url, { signal: abortCtrl.signal })
            .then((r) => {
              if (!r.ok) throw new Error(`HTTP ${r.status} loading BG mesh ${url}`);
              return r.arrayBuffer();
            })
            .then((buf) => ({ buf, url, error: null }))
            .catch((error) => ({ buf: null, url, error }))
        : Promise.resolve({ buf: null, url: null, error: null });

    const startBgMetaFetch = (url) =>
      url
        ? fetch(url, { signal: abortCtrl.signal })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
        : Promise.resolve(null);

    let bgMeshFetchPromise = preBgMeshUrl ? startBgMeshFetch(preBgMeshUrl) : null;
    let bgMetaFetchPromise = preBgMetaUrl ? startBgMetaFetch(preBgMetaUrl) : null;

    let pendingAudio = null;
    try {
      const manifestResp = await fetch(resolvedManifestUrl, {
        cache: "no-store",
        signal: abortCtrl.signal,
      });
      if (!manifestResp.ok) {
        throw new Error(`HTTP ${manifestResp.status} loading stream manifest ${resolvedManifestUrl}`);
      }
      const manifest = await manifestResp.json();
      if (gen !== this._loadGen) return this.getState();

      this._progress = 0.2;
      this._updateProgressBar(0.2, true);
      this._setStatus("正在加载首帧、SH 调色板与背景网格…");

      // Launch manifest-declared BG mesh / BG meta fetches in parallel if not already started
      if (!bgMeshFetchPromise && !bgMeshDisabled) {
        const rawManifestBg = manifest.bgMeshUrl || manifest.bg_mesh_url || null;
        const manifestBgUrl = rawManifestBg
          ? this._resolveManifestRelativeUrl(rawManifestBg, resolvedManifestUrl)
          : null;
        bgMeshFetchPromise = startBgMeshFetch(manifestBgUrl);
      } else if (!bgMeshFetchPromise) {
        bgMeshFetchPromise = Promise.resolve({ buf: null, url: null, error: null });
      }
      if (!bgMetaFetchPromise) {
        const rawManifestBgMeta = manifest.bgMetaUrl || manifest.bg_meta_url || null;
        const manifestBgMetaUrl = rawManifestBgMeta
          ? this._resolveManifestRelativeUrl(rawManifestBgMeta, resolvedManifestUrl)
          : null;
        bgMetaFetchPromise = startBgMetaFetch(manifestBgMetaUrl);
      }

      // Parse scalable base/detail layer layout from streaming manifest
      const baseTotalCount = Number(manifest.baseTotalCount ?? manifest.base_total_count ?? 0) || 0;
      const detailTotalCount = Number(manifest.detailTotalCount ?? manifest.detail_total_count ?? 0) || 0;
      const totalCount =
        Number(manifest.totalCount ?? manifest.total_count ?? (baseTotalCount + detailTotalCount)) || 0;
      const hasEmbeddedLayers = Boolean(
        (manifest.scalableLayers || manifest.scalable_layers || detailTotalCount > 0) &&
          baseTotalCount > 0 &&
          detailTotalCount > 0,
      );
      const layerInfo = {
        hasEmbeddedLayers,
        baseCount: hasEmbeddedLayers ? baseTotalCount : totalCount,
        detailCount: hasEmbeddedLayers ? detailTotalCount : 0,
        totalCount,
        layers: hasEmbeddedLayers
          ? [
              { name: "base", start: 0, end: baseTotalCount, count: baseTotalCount },
              { name: "detail", start: baseTotalCount, end: totalCount, count: detailTotalCount },
            ]
          : totalCount > 0
            ? [{ name: "full", start: 0, end: totalCount, count: totalCount }]
            : [],
        source: "stream_manifest",
      };
      // ALWAYS force remote full-clip base preload whenever the configured server is a non-LAN origin
      // (even when requests route through the iOS 127.0.0.1 native loopback proxy!).
      const remoteMode = shouldUseRemotePreload({
        isRemoteServer: this._isRemoteServer,
        logicalServerUrl: this._logicalServerUrl,
        configuredServerUrl: this._configuredServerUrl,
        activeFetchBaseUrl: this._serverUrl,
        resolvedManifestUrl,
        searchParams: this.params,
      });

      // Remote non-LAN hosts skip detail layer and preload all base frames into compact RAM cache
      const loadedDetailLayer = remoteMode
        ? false
        : Boolean(hasEmbeddedLayers && tierCfg.loadDetailLayer !== false);
      const effectiveHalfFloatCov = remoteMode ? true : Boolean(tierCfg.halfFloatCovariance);
      this.tierManager.setSceneLayeredMode(layerInfo, { loadedDetailLayer });

      const streamManager = new FrameStreamManager({
        manifest,
        manifestUrl: resolvedManifestUrl,
        authToken: this._usingNativeProxy ? "" : this._serverToken,
        loadDetailLayer: loadedDetailLayer,
        halfFloatCovariance: effectiveHalfFloatCov,
        windowBack: remoteMode ? 1 : (tierCfg.streamWindowBack ?? 2),
        windowAhead: remoteMode ? 5 : (tierCfg.streamWindowAhead ?? 8),
        maxCachedFrames: remoteMode ? 8 : (tierCfg.streamMaxCachedFrames ?? 12),
        prefetchConcurrency: remoteMode ? 3 : (tierCfg.streamPrefetchConcurrency ?? 2),
        remotePreloadMode: remoteMode,
        buildSorterBuffers: false,
        onFrameReady: (frame) => {
          if (gen !== this._loadGen || this._streamManager !== streamManager) return;
          this._registerStreamFrameWithSorter(frame);
        },
        onFrameEvicted: (frameIndex) => {
          if (this._streamManager !== streamManager) return;
          this._evictStreamFrameFromSorter(frameIndex);
        },
      });
      this._streamManager = streamManager;
      this._streamManifest = manifest;
      this._streamManifestUrl = resolvedManifestUrl;

      const audioUrl = manifest.audio?.file
        ? this._resolveManifestRelativeUrl(manifest.audio.file, resolvedManifestUrl)
        : null;
      const audioFetchPromise = audioUrl
        ? fetch(audioUrl, { signal: abortCtrl.signal, credentials: "same-origin" })
            .then((r) => (r.ok ? r.arrayBuffer() : null))
            .catch(() => null)
        : Promise.resolve(null);

      // Overlap shN palette init, frame 0 fetch+decode, sort worker ping, BG mesh, BG meta, and audio!
      const [initRes, frame0, worker, bgMeshRes, bgMeta, audioBuf] = await Promise.all([
        streamManager.init(abortCtrl.signal),
        streamManager.ensureFrame(0, { priority: "high", signal: abortCtrl.signal }),
        this._createSortWorkerChecked(),
        bgMeshFetchPromise,
        bgMetaFetchPromise,
        audioFetchPromise,
      ]);

      if (gen !== this._loadGen) {
        worker?.terminate();
        return this.getState();
      }
      if (bgMeshRes?.error) throw bgMeshRes.error;

      this._progress = remoteMode ? 0.12 : 0.7;
      this._updateProgressBar(this._progress, true);

      // In LAN mode, start sliding-window prefetch immediately in parallel with BG GLB upload.
      // In remote mode, defer prefetch until preloadAllBaseFrames finishes so 100% bandwidth feeds sequential preload.
      if (!remoteMode) {
        streamManager.updatePlayhead(0, {
          playing: opts.autoplay !== false,
          loop: Boolean(manifest.playback?.loop ?? true),
        });
      }

      // Upload BG mesh if present
      this._bgMeta = bgMeta || null;
      if (bgMeshRes?.buf && bgMeshRes?.url) {
        this._setStatus("加载分层背景 Mesh 纹理…");
        await this._bgMeshRenderer.loadGlb(bgMeshRes.buf, {
          sourceUrl: bgMeshRes.url,
          maxTextureSize: tierCfg.maxBgTextureSize || 4096,
          signal: abortCtrl.signal,
        });
        if (gen !== this._loadGen) {
          worker?.terminate();
          return this.getState();
        }
        this.renderer.setBgMeshRenderer(this._bgMeshRenderer);
      } else {
        this._bgMeshRenderer.dispose();
        this.renderer.setBgMeshRenderer(null);
      }

      // Instantiate AudioTrack if audio was loaded
      if (audioBuf && audioBuf.byteLength > 0) {
        const mimeType = inferAudioMimeType(manifest.audio?.file, manifest.audio?.mimeType);
        pendingAudio = new AudioTrack(new Blob([audioBuf], { type: mimeType }), () =>
          this._syncTransportUi(),
        );
      }

      // Allocate fixed-capacity zero-realloc streaming GPU textures ONCE
      const maxBaseFrameSplats =
        Number(manifest.maxBaseFrameSplats ?? manifest.max_base_frame_splats ?? frame0.baseCount) ||
        frame0.baseCount;
      const maxTotalFrameSplats =
        Number(manifest.maxTotalFrameSplats ?? manifest.max_total_frame_splats ?? frame0.count) ||
        frame0.count;
      const maxPoints = Math.max(
        1,
        frame0.count,
        loadedDetailLayer ? maxTotalFrameSplats : maxBaseFrameSplats,
      );
      const degree = Number.isInteger(manifest.degree)
        ? manifest.degree
        : Number(manifest.shN?.bands ?? 0);
      const coefficients = Number.isInteger(manifest.coefficients)
        ? manifest.coefficients
        : (degree + 1) ** 2;

      this.renderer.initStreamingModel(
        {
          maxPoints,
          degree,
          coefficients,
          shPalette: initRes.shPalette,
          shPaletteCount: Number(manifest.shN?.count || 0),
          opacityFloor: 0,
        },
        {
          halfFloatCovariance: effectiveHalfFloatCov,
          halfFloatHarmonics: Boolean(tierCfg.halfFloatHarmonics),
          maxShDegree: tierCfg.maxShDegree,
        },
      );

      // Connect streaming sort worker (or main-thread fallback) & register frame 0
      if (worker) {
        this._connectStreamingSortWorker(worker, maxPoints, 0);
      } else {
        this._initMainThreadStreamSorter(maxPoints, 0);
      }
      this._registerStreamFrameWithSorter(frame0);

      // Upload frame 0 into GPU textures
      this.renderer.uploadStreamingFrame(frame0);
      this._gpuFrameIndex = frame0.frameIndex;
      this._pendingFrameSwap = null;
      this._lastStreamTargetFrame = frame0.frameIndex;

      // Parse camera view, limits, metricScale, and coverage metadata
      const parsedMeta = parseSceneCameraMeta(
        manifest,
        opts.catalogScene || null,
        opts.catalogVariant || null,
      );
      this._v5Meta = parsedMeta;

      const frame0Bounds =
        manifest.bounds &&
        Array.isArray(manifest.bounds.center) &&
        Number.isFinite(Number(manifest.bounds.radius))
          ? manifest.bounds
          : boundsForModel(frame0.positionTime);
      const hasExplicitMetaView = Boolean(
        manifest?.view ||
          manifest?.source_camera ||
          opts.view ||
          opts.catalogVariant?.view ||
          opts.catalogScene?.view ||
          this._bgMeta?.default_camera?.view,
      );
      this._baseView = hasExplicitMetaView
        ? parsedMeta.view || opts.view || this._bgMeta?.default_camera?.view
        : {
            eye: [
              frame0Bounds.center[0],
              frame0Bounds.center[1] + frame0Bounds.radius * 0.4,
              frame0Bounds.center[2] + frame0Bounds.radius * 2.2,
            ],
            target: [...frame0Bounds.center],
            up: "y",
            fov: 60,
          };
      this._params.limits = opts.limits
        ? { ...parsedMeta.limits, ...opts.limits }
        : { ...parsedMeta.limits };
      this.touchOrbit.setLimits(this._params.limits);
      if (Number.isFinite(opts.metricScale)) {
        this._params.metricScale = clamp(opts.metricScale, 0.25, 4.0);
      } else if (Number.isFinite(parsedMeta.metricScale)) {
        this._params.metricScale = clamp(parsedMeta.metricScale, 0.25, 4.0);
      }

      if (parsedMeta.coverage) {
        const covPatch = { ...parsedMeta.coverage };
        if (this.params.has("covThreshold")) delete covPatch.threshold;
        if (this.params.has("covTransition")) delete covPatch.transition;
        if (this.params.has("maxUncovered")) delete covPatch.maxUncoveredRatio;
        this.setCoverageParams(covPatch);
      }
      this.coverageGuard.reset();
      this._exactAngleHold = false;

      this._audio?.destroy();
      this._audio = pendingAudio;
      pendingAudio = null;
      this._audioSeekPending = false;

      const numFrames =
        Math.max(
          1,
          Math.floor(
            Number(
              manifest.numFrames ??
                manifest.nFrames ??
                (Array.isArray(manifest.frames) ? manifest.frames.length : 1),
            ) || 1,
          ),
        );
      const optFps = Number(opts.fps);
      const fps =
        Number(manifest.playback?.fps) > 0
          ? Number(manifest.playback.fps)
          : Number(manifest.fps) > 0
            ? Number(manifest.fps)
            : Number.isFinite(optFps) && optFps > 0
              ? optFps
              : 24;
      const duration =
        Number(manifest.duration) > 0
          ? Number(manifest.duration)
          : numFrames > 1
            ? numFrames / fps
            : 0;
      const loop = manifest.playback?.loop ?? true;
      const rawPlaybackRate = manifest.playback?.playbackRate ?? manifest.playback?.rate;
      const playbackRate = Number(rawPlaybackRate) > 0 ? Number(rawPlaybackRate) : 1;

      const bgSummary = this._bgMeshRenderer.getSummary();
      const embeddedState = this.tierManager.getEmbeddedLayerState();
      const sceneName =
        opts.name || manifest.name || manifest.id || resolvedManifestUrl.split("/").slice(-2, -1)[0] || "stream-scene";

      this._modelInfo = {
        name: sceneName,
        format: "fgs-stream",
        streaming: true,
        timelineMode: 1,
        nFrames: numFrames,
        fps,
        duration,
        count: frame0.count,
        baseCount: frame0.baseCount,
        detailCount: frame0.detailCount,
        sourceCount: totalCount || frame0.count,
        baseTotalCount,
        detailTotalCount,
        maxBaseFrameSplats,
        maxTotalFrameSplats,
        degree,
        playable: numFrames > 1,
        loop: Boolean(loop),
        playbackRate,
        bounds: frame0Bounds,
        hasAudio: Boolean(this._audio),
        sourceAspect: parsedMeta.sourceAspect ?? null,
        layers: parsedMeta.layers ?? layerInfo.layers,
        personCount: parsedMeta.personCount ?? totalCount,
        bgCount: parsedMeta.bgCount ?? 0,
        bgMeshLoaded: bgSummary.loaded,
        bgMeshTriangles: bgSummary.totalTriangles,
        embeddedLayers: embeddedState,
        manifestUrl: resolvedManifestUrl,
        remotePreloadMode: remoteMode,
      };
      this._sceneMeta = manifest;

      this._time = 0;
      this._latestOrder = new Uint32Array(0);
      this._latestOrderTime = 0;
      this._lastSortedTime = -1;
      this._lastSortedView = null;
      this._lastSortedMaxPointIndex = 0;
      this._lastSortDispatchMs = -1;
      this._sortDirty = true;
      this._resetAtwPipeline();
      this.touchOrbit.reset();
      this._status = "ready";
      this._remotePreloading = Boolean(remoteMode && numFrames > 1);
      this._progress = remoteMode ? 0.01 : 1;
      this._updateProgressBar(this._progress, remoteMode);

      // Trigger and await first sort of frame 0, then render immediately
      const firstSortPromise = new Promise((resolve) => {
        this._firstSortResolve = resolve;
        setTimeout(() => {
          if (this._firstSortResolve === resolve) {
            this._firstSortResolve = null;
            resolve();
          }
        }, 2500);
      });
      this._computeCameraAndDispatchSort(nowMs(), true);
      await firstSortPromise;
      this._renderNow();

      const firstFrameLoadMs = nowMs() - loadStartMs;
      streamManager.setFirstFrameLoadMs(firstFrameLoadMs);
      this._updatePeakMemory();

      try {
        const initCov = this.renderer.readCoverageStats({ fullRes: false });
        this._lastCoverageStats = initCov;
        if (initCov && initCov.valid) {
          this.coverageGuard.captureBaseline(initCov.uncoveredRatio);
        }
      } catch (_) {}

      let remotePreloadSummary = null;
      if (remoteMode && numFrames > 1) {
        this.pause();
        this._remotePreloading = true;
        this._syncTransportUi();
        remotePreloadSummary = await streamManager.preloadAllBaseFrames({
          concurrency: 8,
          signal: abortCtrl.signal,
          onProgress: ({ loaded, total, pct, bytesLoaded, bytesPerSec, etaSec }) => {
            if (gen !== this._loadGen) return;
            this._progress = pct;
            this._updateProgressBar(pct, true);
            const mb = (bytesLoaded / (1024 * 1024)).toFixed(1);
            const mbps = (bytesPerSec / (1024 * 1024)).toFixed(1);
            const etaStr =
              Number.isFinite(etaSec) && etaSec > 0.5 && loaded < total
                ? ` · 约 ${Math.ceil(etaSec)}s`
                : "";
            this._setStatus(
              `远程预载 ${loaded}/${total} 帧 (${Math.round(pct * 100)}%) · ${mb} MB · ${mbps} MB/s${etaStr}`,
            );
          },
        });
        if (gen !== this._loadGen) return this.getState();

        // Pre-warm decoded frames 1..6 directly from RAM store (0 network fetches) before playback begins
        const warmCount = Math.min(6, numFrames - 1);
        if (warmCount > 0) {
          await Promise.all(
            Array.from({ length: warmCount }, (_, i) =>
              streamManager
                .ensureFrame(i + 1, { priority: "high", signal: abortCtrl.signal })
                .catch(() => null),
            ),
          );
        }
        if (gen !== this._loadGen) return this.getState();
        this._remotePreloading = false;
        this._progress = 1;
        this._updateProgressBar(1, false);
        this._updatePeakMemory();
      }

      if (opts.autoplay !== false && this._modelInfo.playable) {
        this.play();
      } else {
        this.pause();
      }

      // Kick off sliding-window background prefetch (in remote mode this decodes purely from RAM!)
      streamManager.updatePlayhead(0, {
        playing: this._playing,
        loop: this._modelInfo.loop,
      });

      if (this.poseController.getStatusSummary().replayActive) {
        this.poseController.restartReplay();
      }

      const bgTag = bgSummary.loaded ? ` · BG ${Math.round(bgSummary.totalTriangles / 1000)}k tris` : "";
      const lodTag = embeddedState.hasEmbeddedLayers ? ` · LOD:${embeddedState.activeLodLayer}` : "";
      if (remotePreloadSummary) {
        const mb = (remotePreloadSummary.bytesLoaded / (1024 * 1024)).toFixed(1);
        const sec = (remotePreloadSummary.elapsedMs / 1000).toFixed(1);
        this._setStatus(
          `${sceneName} [远程缓存 ${remotePreloadSummary.loaded}/${numFrames}f · ${mb}MB · ${sec}s]${bgTag} · 0复下 · ${tierCfg.id}`,
        );
      } else {
        this._setStatus(
          `${sceneName} [Stream ${numFrames}f] · ${(frame0.count / 1e3).toFixed(0)}k/f${bgTag}${lodTag} · 1st ${Math.round(firstFrameLoadMs)}ms · ${tierCfg.id}`,
        );
      }
      this.debugPanel?.syncControlsFromState(this.getState());
      this._syncTransportUi();
      return this.getState();
    } catch (err) {
      pendingAudio?.destroy();
      if (gen !== this._loadGen) return this.getState();
      this._destroyStreamingState();
      this._status = "error";
      this._lastError = err?.message || String(err);
      this._updateProgressBar(0, false);
      this._setStatus(`流式场景加载失败: ${this._lastError}`, true);
      throw err;
    }
  }

  _currentShaderTime() {
    if (!this._modelInfo) return 0;
    if (this._modelInfo.timelineMode === 1) {
      return Math.min(
        this._modelInfo.nFrames - 1,
        Math.floor(this._time * this._modelInfo.nFrames),
      );
    }
    return this._time;
  }

  _computeCameraFrame(now) {
    const pose = this.poseController.update(now);
    this._lastPoseState = pose;
    const touchOffset = this.touchOrbit.getOffset();
    const coveragePullOffset = this._exactAngleHold ? null : this.coverageGuard.getOffset();

    const cssW = Math.max(1, this.canvas.clientWidth || this.canvas.width || window.innerWidth || 1280);
    const cssH = Math.max(1, this.canvas.clientHeight || this.canvas.height || window.innerHeight || 720);
    const tierCfg = this.tierManager.getActiveConfig();
    const dprCap =
      this._displayMode === "stereo"
        ? clamp(Number(tierCfg.sbsMaxDpr ?? tierCfg.maxDpr) || 2.0, 1.0, 2.0)
        : clamp(Number(tierCfg.maxDpr) || 2.0, 1.0, 2.0);
    const dpr = Math.min(dprCap, window.devicePixelRatio || 1);

    const standingSpace = {
      radiusM: this._params.standingRadiusM,
      heightHalfM: this._params.standingHeightHalfM,
    };

    if (this._displayMode === "stereo") {
      const resScale = tierCfg.sbsResolutionScale ?? 1.0;
      const devW = Math.max(2, Math.round(cssW * dpr * resScale));
      const devH = Math.max(2, Math.round(cssH * dpr * resScale));
      const halfW = devW >> 1;
      const eyeAspect = Math.max(0.1, halfW / devH);
      const frame = computeStereoFrame({
        baseView: this._baseView,
        headPosM: pose.headPosM,
        headQuat: pose.headQuat,
        touchOffset,
        coveragePullOffset,
        standingSpace,
        standingClampEnabled: this._params.standingClampEnabled,
        calib: {
          ...this._calib,
          dpr: dpr * resScale,
          viewportHalfW: halfW,
          screenWidthMm: this._getPhysicalLandscapeWidthMm(),
        },
        aspect: eyeAspect,
        metricScale: this._params.metricScale,
        limits: this._params.limits,
      });
      this._lastCameraFrame = frame;
      return frame;
    }

    const aspect = cssW / cssH;
    const physScreen = this._getPhysicalScreenDimensionsMm();
    const sceneBounds = this._modelInfo?.bounds || this._sceneMeta?.bounds || null;
    const frame = computeMonoOffAxisFrame({
      baseView: this._baseView,
      eyeScreenM: pose.eyeScreenM,
      eyeDistanceM: pose.eyeDistanceM,
      leftEyeOffsetM: pose.leftEyeOffsetM || null,
      rightEyeOffsetM: pose.rightEyeOffsetM || null,
      ipdMm: this._calib?.ipdMm ?? PRESENTATION.defaultIpdMm,
      nominalFaceDistM: pose.originFaceDistM || 0.45,
      deviceQuat: [0, 0, 0, 1],
      touchOffset,
      coveragePullOffset,
      standingSpace,
      standingClampEnabled: this._params.standingClampEnabled,
      monoGain: this._params.monoGain,
      monoScaleMode: this._calibRoomActive ? "lifesize" : this._params.monoScaleMode,
      sceneBounds,
      aspect,
      screenWidthMm: physScreen.widthMm,
      screenHeightMm: physScreen.heightMm,
      metricScale: this._params.metricScale,
      limits: this._params.limits,
      gyroStabilizeWeight: 0.0,
    });
    this._lastCameraFrame = frame;
    return frame;
  }

  _computeCameraAndDispatchSort(now, force = false) {
    const camFrame = this._computeCameraFrame(now);
    if (!this._modelInfo || this._status === "loading" || this._calibRoomActive) return camFrame;

    const tierCfg = this.tierManager.getActiveConfig();
    const layerState = this.tierManager.getEmbeddedLayerState();
    const sortCam = this._displayMode === "stereo" ? camFrame.midCam : camFrame.cam;
    const viewThresh = Number.isFinite(tierCfg.sortViewDiffThreshold) ? tierCfg.sortViewDiffThreshold : 1e-4;
    const camChanged = viewDiffers(sortCam.view, this._lastSortedView, viewThresh);
    const minIntervalMs = Number(tierCfg.sortMinIntervalMs) || 0;
    const intervalElapsed = this._lastSortDispatchMs < 0 || now - this._lastSortDispatchMs >= minIntervalMs;
    const rawTierMaxSplats =
      this._displayMode === "stereo" && Number(tierCfg.sbsMaxActiveSplats) > 0
        ? Math.min(Number(tierCfg.maxActiveSplats) || Infinity, Number(tierCfg.sbsMaxActiveSplats))
        : (tierCfg.maxActiveSplats || 0);

    // Streaming frame-window sort path (discrete per-frame cache + layered prefix base/full)
    if (this._modelInfo.streaming && this._streamManager) {
      const nFrames = Math.max(1, this._modelInfo.nFrames || 1);
      const dur = Number(this._modelInfo.duration) || 0;
      const fps = Number(this._modelInfo.fps) || 24;
      let targetTimeNorm = this._time;
      // During live playback, apply centered half-frame + ATW/sort pipeline phase lookahead
      // so the displayed frame swaps dead-on in phase with the master audio clock (<= 30-40ms p95 A/V sync).
      // When paused or forced (initial load / seek), use exact zero-lookahead floor(this._time * nFrames).
      if (this._playing && !force && dur > 0) {
        const atwOn = this._isAtwActive();
        const slices = atwOn ? this._getContentSlices(tierCfg) : 1;
        const rate = this._modelInfo.playbackRate || 1;
        const audioFrozenAtLoopStart = Boolean(
          this._time * dur < 0.046 ||
            (this._audioStalledTicks >= 1 && this._time * dur < 0.065),
        );
        const pipelineDelaySec = audioFrozenAtLoopStart
          ? 0
          : atwOn
            ? slices >= 2
              ? 0.054
              : 0.034
            : 0.012;
        const leadSec = (0.5 / Math.max(1, fps) + pipelineDelaySec) * rate;
        const nextNorm = this._time + leadSec / dur;
        targetTimeNorm = this._modelInfo.loop ? ((nextNorm % 1) + 1) % 1 : Math.min(1, nextNorm);
      }
      const targetFrame = Math.min(nFrames - 1, Math.max(0, Math.floor(targetTimeNorm * nFrames)));
      if (!this._remotePreloading && (targetFrame !== this._lastStreamTargetFrame || force)) {
        this._lastStreamTargetFrame = targetFrame;
        this._streamManager.updatePlayhead(targetFrame, {
          playing: this._playing,
          loop: this._modelInfo.loop,
        });
      }

      const nearestIdx =
        typeof this._streamManager.findNearestCachedFrame === "function"
          ? this._streamManager.findNearestCachedFrame(targetFrame, {
              maxBehind: 8,
              maxAhead: 2,
              loop: this._modelInfo.loop,
            })
          : this._streamManager.hasFrame(targetFrame)
            ? targetFrame
            : -1;
      const sortFrameIdx = nearestIdx >= 0 ? nearestIdx : this._gpuFrameIndex;
      if (sortFrameIdx < 0) return camFrame;
      const sortFrame = this._streamManager.getFrame(sortFrameIdx);
      if (!sortFrame) return camFrame;

      const maxPointIndex = layerState.hasEmbeddedLayers
        ? layerState.activeLodLayer === "base"
          ? sortFrame.baseCount
          : sortFrame.count
        : 0;
      const maxActiveSplats = layerState.hasEmbeddedLayers ? 0 : rawTierMaxSplats;
      const layerChanged = maxPointIndex !== this._lastSortedMaxPointIndex;
      if (layerChanged) {
        this._preSortedFrame = null;
      }

      // 0ms-latency instant commit if next video frame was already pre-sorted in background!
      if (
        !force &&
        !layerChanged &&
        sortFrameIdx !== this._gpuFrameIndex &&
        this._preSortedFrame &&
        this._preSortedFrame.frameIndex === sortFrameIdx
      ) {
        const pre = this._preSortedFrame;
        this._preSortedFrame = null;
        this._sortDirty = false;
        this._lastSortedTime = sortFrameIdx;
        this._lastSortedMaxPointIndex = maxPointIndex;
        this._pendingFrameSwap = { frameIndex: pre.frameIndex, order: pre.order };
      }

      const alreadyPendingSwap = Boolean(
        this._pendingFrameSwap && this._pendingFrameSwap.frameIndex === sortFrameIdx,
      );
      const frameChanged =
        sortFrameIdx !== this._lastSortedTime ||
        (sortFrameIdx !== this._gpuFrameIndex && !alreadyPendingSwap);

      const nearArg = Math.max(0.005, Number(sortCam.near) || 0.01);
      // Person-only foreground streaming scenes sit inside the viewing frustum; frustum=null activates
      // sort.js's 1-dot-product depth-only fast-path (~2x faster sortMs on SD835).
      const frustum = null;
      const allowCamOnlySort = !this._playing || nFrames <= 1;

      if (
        !this._sortPending &&
        (force ||
          this._sortDirty ||
          layerChanged ||
          frameChanged ||
          (allowCamOnlySort && camChanged && intervalElapsed))
      ) {
        this._sortDirty = false;
        this._lastSortedTime = sortFrameIdx;
        this._lastSortedView = new Float32Array(sortCam.view);
        this._lastSortedMaxPointIndex = maxPointIndex;
        this._pendingSortTime = sortFrameIdx;
        this._pendingSortFrameIndex = sortFrameIdx;
        this._pendingSortIsPresort = false;
        this._lastSortDispatchMs = now;

        if (this._sortWorker) {
          this._sortPending = true;
          const requestId = ++this._sortRequestId;
          this._sortWorker.postMessage({
            type: "sort",
            frameIndex: sortFrameIdx,
            time: 0,
            view: sortCam.view,
            near: nearArg,
            maxActiveSplats,
            maxPointIndex,
            frustum,
            requestId,
          });
        } else if (this._mainThreadStreamWorkspace) {
          let frameModel = this._mainThreadStreamFrames.get(sortFrameIdx);
          if (!frameModel) {
            this._registerStreamFrameWithSorter(sortFrame);
            frameModel = this._mainThreadStreamFrames.get(sortFrameIdx);
          }
          if (frameModel) {
            const res = sortVisibleWithStats(
              frameModel,
              0,
              sortCam.view,
              nearArg,
              this._mainThreadStreamWorkspace,
              { maxActiveSplats, maxPointIndex, frustum },
            );
            this._sortStats.sortMs = res.sortMs;
            this._sortStats.scannedCount = res.scannedCount;
            this._sortStats.visibleCount = res.visibleCount;
            this._sortStats.totalVisibleCount = res.totalVisibleCount;
            this._sortStats.culledByFrustum = Number(res.culledByFrustum || 0);
            if (sortFrameIdx === this._gpuFrameIndex) {
              this._latestOrder = res.order;
              this._latestOrderTime = sortFrameIdx;
              if (this._firstSortResolve) {
                const fn = this._firstSortResolve;
                this._firstSortResolve = null;
                fn();
              }
              this._resolveSeekWaiters(sortFrameIdx);
            } else {
              this._pendingFrameSwap = { frameIndex: sortFrameIdx, order: res.order };
              if (!this._contentInFlight) {
                this._commitPendingStreamFrame();
              }
            }
          }
        }
      } else if (
        !this._sortPending &&
        this._sortWorker &&
        this._playing &&
        nFrames > 1 &&
        !force
      ) {
        // Background 1-frame lookahead pre-sort: while current frame is on screen, pre-sort (k+1)
        const nextFrameIdx = this._modelInfo.loop
          ? (sortFrameIdx + 1) % nFrames
          : Math.min(nFrames - 1, sortFrameIdx + 1);
        if (
          nextFrameIdx !== sortFrameIdx &&
          (!this._preSortedFrame || this._preSortedFrame.frameIndex !== nextFrameIdx) &&
          this._streamManager.hasFrame(nextFrameIdx)
        ) {
          const nextFrame = this._streamManager.getFrame(nextFrameIdx);
          if (nextFrame) {
            const nextMaxPointIndex = layerState.hasEmbeddedLayers
              ? layerState.activeLodLayer === "base"
                ? nextFrame.baseCount
                : nextFrame.count
              : 0;
            this._sortPending = true;
            this._pendingSortFrameIndex = nextFrameIdx;
            this._pendingSortIsPresort = true;
            const requestId = ++this._sortRequestId;
            this._sortWorker.postMessage({
              type: "sort",
              frameIndex: nextFrameIdx,
              time: 0,
              view: sortCam.view,
              near: nearArg,
              maxActiveSplats,
              maxPointIndex: nextMaxPointIndex,
              frustum,
              requestId,
            });
          }
        }
      }
      return camFrame;
    }

    let shaderTime = this._currentShaderTime();
    // Predict 1 frame (16ms) ahead while playing continuous 4DGS so async sort order lands dead-on in phase
    // with rendered splat temporal Gaussians (eliminates stale-order fade/melting on fast motion).
    if (this._playing && this._modelInfo.timelineMode === 0 && this._modelInfo.duration > 0) {
      const lookahead = (0.016 * (this._modelInfo.playbackRate || 1)) / this._modelInfo.duration;
      shaderTime = this._modelInfo.loop ? (shaderTime + lookahead) % 1 : Math.min(1, shaderTime + lookahead);
    }
    const timeChanged = Math.abs(shaderTime - this._lastSortedTime) > 1e-6;

    // Embedded layered prefix scenes use `maxPointIndex` prefix scanning (NO importance pruning!);
    // legacy single-layer scenes retain `maxActiveSplats` importance-pruning fallback.
    const maxPointIndex = layerState.hasEmbeddedLayers
      ? Math.min(this._modelInfo.count, this.tierManager.getActiveMaxPointIndex())
      : 0;
    const maxActiveSplats = layerState.hasEmbeddedLayers ? 0 : rawTierMaxSplats;
    const layerChanged = maxPointIndex !== this._lastSortedMaxPointIndex;

    if (!this._sortPending && (force || this._sortDirty || layerChanged || ((timeChanged || camChanged) && intervalElapsed))) {
      this._sortDirty = false;
      this._lastSortedTime = shaderTime;
      this._lastSortedView = new Float32Array(sortCam.view);
      this._lastSortedMaxPointIndex = maxPointIndex;
      this._pendingSortTime = shaderTime;
      this._lastSortDispatchMs = now;

      const nearArg = Math.max(0.005, Number(sortCam.near) || 0.01);
      const cssW = Math.max(1, this.canvas.clientWidth || this.canvas.width || window.innerWidth || 1280);
      const cssH = Math.max(1, this.canvas.clientHeight || this.canvas.height || window.innerHeight || 720);
      const eyeAspect = this._displayMode === "stereo" ? Math.max(0.1, (cssW * 0.5) / cssH) : cssW / cssH;
      const fovRad = Number(sortCam.fov) > 0.05 ? Number(sortCam.fov) : Math.PI / 3;
      const baseTanY = Math.tan(fovRad * 0.5);
      // Derive conservative frustum bounds directly from the actual asymmetric Kooima projection
      // matrix (`|x/z| <= (1 + |proj[8]|) / proj[0]`) so wide off-axis shifts never false-cull splats!
      const frustumScale = this._displayMode === "stereo" ? 1.55 : 1.38;
      const proj = sortCam.projection;
      const effTanX =
        proj && proj[0] > 1e-4
          ? ((1 + Math.abs(proj[8] || 0)) / proj[0]) * frustumScale
          : baseTanY * eyeAspect * frustumScale;
      const effTanY =
        proj && proj[5] > 1e-4
          ? ((1 + Math.abs(proj[9] || 0)) / proj[5]) * frustumScale
          : baseTanY * frustumScale;
      const frustum = {
        tanHalfFovX: effTanX,
        tanHalfFovY: effTanY,
        pad: this._displayMode === "stereo" ? 0.45 : 0.25,
      };

      if (this._sortWorker) {
        this._sortPending = true;
        const requestId = ++this._sortRequestId;
        this._sortWorker.postMessage({
          type: "sort",
          time: shaderTime,
          view: sortCam.view,
          near: nearArg,
          maxActiveSplats,
          maxPointIndex,
          frustum,
          requestId,
        });
      } else if (this._mainThreadSorter) {
        const res = this._mainThreadSorter.sortWithStats(shaderTime, sortCam.view, nearArg, {
          maxActiveSplats,
          maxPointIndex,
          frustum,
        });
        this._latestOrder = res.order;
        this._latestOrderTime = shaderTime;
        this._sortStats.sortMs = res.sortMs;
        this._sortStats.scannedCount = res.scannedCount;
        this._sortStats.visibleCount = res.visibleCount;
        this._sortStats.totalVisibleCount = res.totalVisibleCount;
        this._sortStats.culledByFrustum = Number(res.culledByFrustum || 0);
        if (this._firstSortResolve) {
          const fn = this._firstSortResolve;
          this._firstSortResolve = null;
          fn();
        }
      }
    }
    return camFrame;
  }

  _isAtwActive() {
    if (this._calibRoomActive) return false;
    if (this._atwParamOverride !== null) return this._atwParamOverride;
    return Boolean(this.tierManager.getActiveConfig().atwEnabled);
  }

  _getContentSlices(tierCfg) {
    if (this._atwSlicesOverride !== null) return this._atwSlicesOverride;
    const raw =
      this._displayMode === "stereo"
        ? tierCfg.contentSlicesSbs ?? 1
        : tierCfg.contentSlicesMono ?? 1;
    return clamp(Math.floor(Number(raw) || 1), 1, 8);
  }

  _resetAtwPipeline() {
    this.renderer.resetAtwState();
    this._contentInFlight = false;
    this._contentSliceNext = 0;
    this._contentTotalSlices = 1;
    this._lastContentStartMs = -1;
    this._contentNextDueMs = -1;
    this._lastContentSwapMs = -1;
    this._lastContentDtMs = 0;
    this._lastAtwAngleDeg = 0;
    this._sbsContentStreak = 0;
    this._preSortedFrame = null;
  }

  _recordContentCompletion(contentDtMs) {
    const dt = Number(contentDtMs);
    if (!Number.isFinite(dt) || dt <= 0) return;
    this._lastContentDtMs = dt;
    this._contentFrameCountTotal += 1;
    this._contentDtRing[this._contentDtIdx] = dt;
    this._contentDtIdx = (this._contentDtIdx + 1) % FRAME_RING_SIZE;
    if (this._contentDtCount < FRAME_RING_SIZE) this._contentDtCount++;
    const win = this._perfWindow;
    win.contentFrameCount += 1;
    if (win.contentDts.length < PERF_WINDOW_MAX_SAMPLES) {
      win.contentDts.push(dt);
    }
  }

  _recordAtwAngle(angleDeg) {
    const deg = Number.isFinite(Number(angleDeg)) ? Math.max(0, Number(angleDeg)) : 0;
    this._lastAtwAngleDeg = deg;
    this._atwAngleRing[this._atwAngleIdx] = deg;
    this._atwAngleIdx = (this._atwAngleIdx + 1) % FRAME_RING_SIZE;
    if (this._atwAngleCount < FRAME_RING_SIZE) this._atwAngleCount++;
    if (this._perfWindow.atwAngles.length < PERF_WINDOW_MAX_SAMPLES) {
      this._perfWindow.atwAngles.push(deg);
    }
  }

  _currentRenderedTimeSec() {
    if (!this._modelInfo || !(this._modelInfo.duration > 0)) return 0;
    const frontSnap = this.renderer.getFrontPoseSnapshot?.();
    if (this._isAtwActive() && frontSnap && Number.isFinite(frontSnap.timelineTime)) {
      if (this._modelInfo.timelineMode === 1 && this._modelInfo.nFrames > 0) {
        return (frontSnap.timelineTime / this._modelInfo.nFrames) * this._modelInfo.duration;
      }
      return clamp(frontSnap.timelineTime, 0, 1) * this._modelInfo.duration;
    }
    if (this._modelInfo.timelineMode === 1 && this._modelInfo.nFrames > 0) {
      return (this._latestOrderTime / this._modelInfo.nFrames) * this._modelInfo.duration;
    }
    return this._time * this._modelInfo.duration;
  }

  _getEffectiveCoverage() {
    return {
      ...this._coverageParams,
      windowBounds: [0.0, 0.0, 1.0, 1.0],
      windowFeather: 0.0,
    };
  }

  _renderCalibRoom(camFrame) {
    if (!this._calibRoomRenderer || !camFrame) return;
    const cssW = Math.max(1, this.canvas.clientWidth || window.innerWidth || 1280);
    const cssH = Math.max(1, this.canvas.clientHeight || window.innerHeight || 720);
    const dpr = Math.min(2.0, window.devicePixelRatio || 1);
    const rawW = Math.max(2, Math.round(cssW * dpr));
    const rawH = Math.max(2, Math.round(cssH * dpr));
    const capScale = Math.min(1.0, 1920 / Math.max(1, rawW), 1080 / Math.max(1, rawH));
    const width = Math.max(2, Math.round(rawW * capScale));
    const height = Math.max(2, Math.round(rawH * capScale));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    const t0 = nowMs();
    if (this._displayMode === "stereo") {
      const k1 = Number(this._calib?.k1) || 0;
      const k2 = Number(this._calib?.k2) || 0;
      this._calibRoomRenderer.renderStereoSBS(camFrame.leftCam, camFrame.rightCam, width, height, {
        distortionEnabled: Math.abs(k1) > 1e-4 || Math.abs(k2) > 1e-4,
        k1,
        k2,
        lensShiftX: camFrame.state?.ndcLensShiftLeft ?? 0,
      });
    } else {
      this._calibRoomRenderer.renderMono(camFrame.cam, width, height);
    }
    const drawMs = nowMs() - t0;
    this.renderer._lastTimings.drawLeftMs = drawMs;
    this.renderer._lastTimings.drawRightMs = 0;
    this.renderer._lastTimings.drawTotalMs = drawMs;
    this.renderer._lastTimings.displayDrawMs = drawMs;
    this.renderer._lastTimings.splatsDrawn = 0;
    this.renderer._lastTimings.fboWidth = width;
    this.renderer._lastTimings.fboHeight = height;
  }

  _renderNow(camFrame = this._lastCameraFrame) {
    if (this._calibRoomActive && this._calibRoomRenderer && camFrame) {
      this._renderCalibRoom(camFrame);
      return;
    }
    if (!this._modelInfo || !camFrame || !this._latestOrder) return;
    const tierCfg = this.tierManager.getActiveConfig();
    const effectiveDegree = Math.min(this._modelInfo.degree, tierCfg.maxShDegree ?? 3);
    const maxRadius = tierCfg.maxSplatRadiusPx ?? 512;
    const minRadius =
      this._displayMode === "stereo" && Number(tierCfg.sbsMinSplatRadiusPx) > 0
        ? Math.max(tierCfg.minSplatRadiusPx ?? 0.25, Number(tierCfg.sbsMinSplatRadiusPx))
        : (tierCfg.minSplatRadiusPx ?? 0.25);
    const renderTime =
      this._modelInfo.timelineMode === 1 ? this._latestOrderTime : this._currentShaderTime();
    const effectiveCoverage = this._getEffectiveCoverage();

    if (this._displayMode === "stereo") {
      this.renderer.drawStereoSBS(
        this._latestOrder,
        camFrame.leftCam,
        camFrame.rightCam,
        renderTime,
        effectiveDegree,
        {
          resolution: tierCfg.sbsResolutionScale ?? 1.0,
          calib: {
            ...this._calib,
            ndcLensShiftLeft: camFrame.state.ndcLensShiftLeft,
          },
          maxSplatRadiusPx: maxRadius,
          minSplatRadiusPx: minRadius,
          coverage: effectiveCoverage,
          bgMeshRenderer: this._bgMeshRenderer,
        },
      );
    } else {
      const showBox =
        !this._calibRoomActive &&
        this._params.virtualBoxEnabled &&
        camFrame.state?.monoScaleMode === "box" &&
        Boolean(camFrame.state?.virtualBox);
      this.renderer.drawMono(
        this._latestOrder,
        camFrame.cam,
        renderTime,
        effectiveDegree,
        {
          resolution: tierCfg.resolutionScale ?? 1.0,
          maxSplatRadiusPx: maxRadius,
          minSplatRadiusPx: minRadius,
          coverage: effectiveCoverage,
          bgMeshRenderer: this._bgMeshRenderer,
          virtualBoxOverlay: showBox ? this._virtualBoxOverlay : null,
          virtualBoxSpec: showBox ? camFrame.state.virtualBox : null,
        },
      );
    }
  }

  _tick(now) {
    if (this._status === "destroyed") return;
    this._rafId = requestAnimationFrame((t) => this._tick(t));

    // Skip normal RAF draw while WebXR owns the frame loop
    if (this.poseController.getStatusSummary().webXrActive) return;

    const dtMs = this._prevRafMs > 0 ? Math.max(0.1, now - this._prevRafMs) : 16.67;
    this._prevRafMs = now;
    this._lastFrameDtMs = dtMs;
    const dtSec = Math.min(0.25, dtMs / 1000);

    this._frameDtRing[this._frameDtIdx] = dtMs;
    this._frameDtIdx = (this._frameDtIdx + 1) % FRAME_RING_SIZE;
    if (this._frameDtCount < FRAME_RING_SIZE) this._frameDtCount++;

    // Advance animation clock ONLY when playing; use playing AudioTrack as master clock for <15ms A/V sync!
    if (this._playing && this._modelInfo?.playable && this._modelInfo.duration > 0) {
      const dur = this._modelInfo.duration;
      const rate = this._modelInfo.playbackRate || 1;
      const audioM = this._audio?.getMetrics?.() || null;
      const audioMasterActive = Boolean(
        audioM &&
          audioM.status === "playing" &&
          !audioM.paused &&
          audioM.readyState >= 2 &&
          Number.isFinite(audioM.currentTime),
      );
      const effectiveAudioDur =
        audioM && Number.isFinite(audioM.duration) && audioM.duration > 0
          ? Math.min(dur, audioM.duration)
          : dur;

      if (audioMasterActive && !this._audioSeekPending) {
        if (
          Number.isFinite(this._prevAudioTimeSec) &&
          Math.abs(audioM.currentTime - this._prevAudioTimeSec) < 1e-5
        ) {
          this._audioStalledTicks = (this._audioStalledTicks || 0) + 1;
        } else {
          this._audioStalledTicks = 0;
        }
        this._prevAudioTimeSec = audioM.currentTime;
        if (this._modelInfo.loop && audioM.currentTime >= effectiveAudioDur - 0.012) {
          this._time = 0;
          this._audioStalledTicks = 1;
          this._prevAudioTimeSec = 0;
          this._audio.retry();
          this._syncAudio(true);
        } else if (!this._modelInfo.loop && audioM.currentTime >= dur) {
          this._time = 1;
          this.pause();
        } else {
          this._time = clamp(audioM.currentTime / dur, 0, 1);
          this._syncAudio(false);
        }
      } else {
        this._audioStalledTicks = 0;
        this._prevAudioTimeSec = NaN;
        this._audioSeekPending = false;
        const next = this._time + (dtSec * rate) / dur;
        const wrapped = this._modelInfo.loop && next >= 1;
        this._time = this._modelInfo.loop ? next % 1 : Math.min(1, next);
        if (wrapped && this._audio) this._audio.retry();
        this._syncAudio(wrapped);
        if (!this._modelInfo.loop && next >= 1) {
          this.pause();
        }
      }
    }

    // Step non-locking touch orbit (runs during BOTH play and pause!)
    this.touchOrbit.step(dtSec);

    // Update 6DoF pose + camera, trigger background sort
    const camFrame = this._computeCameraAndDispatchSort(now, false);

    let completedContentDtMs = null;
    const atwActive = this._isAtwActive();

    if (this._modelInfo && this._status === "ready" && this._latestOrder && camFrame) {
      const tierCfg = this.tierManager.getActiveConfig();
      const effectiveDegree = Math.min(this._modelInfo.degree, tierCfg.maxShDegree ?? 3);
      const maxRadius = tierCfg.maxSplatRadiusPx ?? 512;
      const isStereo = this._displayMode === "stereo";
      const minRadius =
        isStereo && Number(tierCfg.sbsMinSplatRadiusPx) > 0
          ? Math.max(tierCfg.minSplatRadiusPx ?? 0.25, Number(tierCfg.sbsMinSplatRadiusPx))
          : (tierCfg.minSplatRadiusPx ?? 0.25);
      const resolution = isStereo
        ? (tierCfg.sbsResolutionScale ?? 1.0)
        : (tierCfg.resolutionScale ?? 1.0);
      const maxDpr = isStereo
        ? clamp(Number(tierCfg.sbsMaxDpr ?? tierCfg.maxDpr) || 2.0, 1.0, 2.0)
        : clamp(Number(tierCfg.maxDpr) || 2.0, 1.0, 2.0);
      const effectiveCoverage = this._getEffectiveCoverage();

      if (atwActive) {
        const rawTargetContentFps =
          isStereo && Number(tierCfg.sbsContentTargetFps) > 0
            ? Number(tierCfg.sbsContentTargetFps)
            : Number(tierCfg.contentTargetFps) || 30;
        const targetContentFps = Math.max(10, rawTargetContentFps);
        const contentPeriodMs = 1000 / targetContentFps;
        const totalSlices = this._getContentSlices(tierCfg);
        const barrelOverscan = isStereo
          ? computeBarrelOverscan(this._calib?.k1, this._calib?.k2)
          : 1.0;
        const overscan = clamp(
          Math.max(Number(tierCfg.atwOverscan) || 1.06, barrelOverscan),
          1.0,
          1.45,
        );

        const computeContentTime = (slicesCount) => {
          if (this._modelInfo.timelineMode === 1) return this._latestOrderTime;
          let t = this._currentShaderTime();
          if (this._playing && slicesCount >= 2 && this._modelInfo.duration > 0) {
            // Predict (slicesCount - 1) vsyncs ahead so sliced content swaps right in phase with master audio clock
            const ahead = ((slicesCount - 1) * 0.01667 * (this._modelInfo.playbackRate || 1)) / this._modelInfo.duration;
            t = this._modelInfo.loop ? (t + ahead) % 1 : Math.min(1, t + ahead);
          }
          // Guard ONLY across loop wraparound (0.995 -> 0.002, >1.0s jump) so shader never renders
          // end-of-clip splat IDs with start-of-clip shader time while preserving <30ms normal A/V sync.
          if (this._modelInfo.timelineMode === 0 && this._modelInfo.duration > 1.5 && Number.isFinite(this._latestOrderTime)) {
            const rawDiffSec = Math.abs(t - this._latestOrderTime) * this._modelInfo.duration;
            if (rawDiffSec > 1.0) {
              return this._latestOrderTime;
            }
          }
          return t;
        };

        const showVirtualBox =
          !isStereo &&
          !this._calibRoomActive &&
          this._params.virtualBoxEnabled &&
          camFrame.state?.monoScaleMode === "box" &&
          Boolean(camFrame.state?.virtualBox);

        if (!this.renderer.hasFrontContent()) {
          if (this._pendingFrameSwap) {
            this._commitPendingStreamFrame();
          }
          // Ensure valid initial front buffer synchronously before first ATW display pass
          const started = this.renderer.beginContentFrame({
            stereoMode: isStereo,
            leftCam: camFrame.leftCam,
            rightCam: camFrame.rightCam,
            monoCam: camFrame.cam,
            time: computeContentTime(1),
            degree: effectiveDegree,
            resolution,
            maxDpr,
            maxSplatRadiusPx: maxRadius,
            minSplatRadiusPx: minRadius,
            overscan,
            order: this._latestOrder,
            bgMeshRenderer: this._bgMeshRenderer,
            virtualBoxOverlay: showVirtualBox ? this._virtualBoxOverlay : null,
            virtualBoxSpec: showVirtualBox ? camFrame.state.virtualBox : null,
          });
          if (started) {
            this.renderer.renderContentSlice(0, 1);
            this.renderer.finishContentFrame(now);
            this._lastContentStartMs = now;
            this._contentNextDueMs = now + contentPeriodMs;
            this._lastContentSwapMs = now;
            this._contentInFlight = false;
            if (this._pendingFrameSwap) {
              this._commitPendingStreamFrame();
            }
            completedContentDtMs = contentPeriodMs;
            this._recordContentCompletion(completedContentDtMs);
          }
        } else {
          if (!this._contentInFlight) {
            if (this._pendingFrameSwap) {
              this._commitPendingStreamFrame();
            }
            const hasNewStreamFrame = Boolean(this._hasUnrenderedStreamFrame);
            const backSlotIdle = this.renderer.isContentGpuIdle();
            const minNewFrameGapMs = totalSlices === 1 ? 24 : 0;
            const canCommitNewFrameNow =
              hasNewStreamFrame &&
              (this._lastContentSwapMs < 0 || now - this._lastContentSwapMs >= minNewFrameGapMs);
            // On 2-slice SBS, guarantee 1 ATW-only GPU breather vsync after every 10 consecutive
            // 2-slice content frames (10/21 * 60 = 28.57fps >= 28fps) so Adreno 540 drains cleanly
            // while keeping display p95 <= 16.8ms on both OnePlus 5 units.
            const forceSbsBreather = totalSlices >= 2 && this._sbsContentStreak >= 10;
            const isDue =
              !forceSbsBreather &&
              (this._contentNextDueMs < 0 ||
                now + 4.5 >= this._contentNextDueMs ||
                canCommitNewFrameNow);
            if (forceSbsBreather || (backSlotIdle && !isDue)) {
              this._sbsContentStreak = 0;
            }
            if (backSlotIdle && isDue) {
              const started = this.renderer.beginContentFrame({
                stereoMode: isStereo,
                leftCam: camFrame.leftCam,
                rightCam: camFrame.rightCam,
                monoCam: camFrame.cam,
                time: computeContentTime(totalSlices),
                degree: effectiveDegree,
                resolution,
                maxDpr,
                maxSplatRadiusPx: maxRadius,
                minSplatRadiusPx: minRadius,
                overscan,
                order: this._latestOrder,
                bgMeshRenderer: this._bgMeshRenderer,
                virtualBoxOverlay: showVirtualBox ? this._virtualBoxOverlay : null,
                virtualBoxSpec: showVirtualBox ? camFrame.state.virtualBox : null,
              });
              if (started) {
                this._hasUnrenderedStreamFrame = false;
                this._contentInFlight = true;
                this._contentTotalSlices = totalSlices;
                this._contentSliceNext = 0;
                this._sbsContentStreak = totalSlices >= 2 ? (this._sbsContentStreak || 0) + 1 : 0;
                this._lastContentStartMs = now;
                if (
                  this._contentNextDueMs < 0 ||
                  now - this._contentNextDueMs > contentPeriodMs * 2 ||
                  canCommitNewFrameNow
                ) {
                  this._contentNextDueMs = now + contentPeriodMs;
                } else {
                  this._contentNextDueMs += contentPeriodMs;
                }
                this.renderer.renderContentSlice(0, totalSlices);
                this._contentSliceNext = 1;
              }
            }
          } else if (this._contentSliceNext < this._contentTotalSlices) {
            // Advance immediately to next slice on the following vsync (e.g. Left Eye on even vsync, Right Eye on odd vsync -> exact 30Hz content!)
            this.renderer.renderContentSlice(this._contentSliceNext, this._contentTotalSlices);
            this._contentSliceNext += 1;
          }

          if (this._contentInFlight && this._contentSliceNext >= this._contentTotalSlices) {
            this.renderer.finishContentFrame(now);
            this._contentInFlight = false;
            if (this._pendingFrameSwap) {
              this._commitPendingStreamFrame();
            }
            const cDt =
              this._lastContentSwapMs > 0
                ? Math.max(0.1, now - this._lastContentSwapMs)
                : 1000 / targetContentFps;
            this._lastContentSwapMs = now;
            completedContentDtMs = cDt;
            this._recordContentCompletion(cDt);
          }
        }

        // ALWAYS run <1ms 60Hz 6DoF (Rotational + Depth-Plane Translational Parallax) ATW display pass on EVERY vsync!
        const bvEye = this._baseView?.eye || [0, 0, 0];
        const bvTgt = this._baseView?.target || [0, 0, -1];
        const fallbackRefDepth = Math.hypot(bvTgt[0] - bvEye[0], bvTgt[1] - bvEye[1], bvTgt[2] - bvEye[2]) || 1.0;
        const boxRefDepth =
          !isStereo && camFrame.state?.monoScaleMode === "box" && Number(camFrame.state?.eyeToWindowSceneM) > 0.2
            ? Number(camFrame.state.eyeToWindowSceneM) + Number(camFrame.state.subjectDepthBehindGlassScene || 0)
            : fallbackRefDepth;
        const refDepthM = clamp(boxRefDepth, 0.5, 45.0);
        const atwRes = this.renderer.renderDisplayAtw(camFrame, {
          stereoMode: isStereo,
          resolution,
          refDepthM,
          calib: {
            ...this._calib,
            ndcLensShiftLeft: camFrame.state?.ndcLensShiftLeft,
          },
          coverage: effectiveCoverage,
          atwEnabled: true,
        });
        this._recordAtwAngle(atwRes?.atwAngleDeg || 0);
      } else {
        if (this._pendingFrameSwap) {
          this._commitPendingStreamFrame();
        }
        this._renderNow(camFrame);
        completedContentDtMs = dtMs;
        this._recordContentCompletion(dtMs);
        this._recordAtwAngle(0);
      }
    }

    // Measure live A/V sync delta while playing with audio
    let avSyncSampleThisTick = null;
    if (this._playing && this._audio && this._modelInfo?.duration > 0) {
      const postAudioM = this._audio.getMetrics?.() || null;
      if (postAudioM && postAudioM.status === "playing" && !postAudioM.paused && postAudioM.readyState >= 2) {
        const dur = this._modelInfo.duration;
        const renderedSec = this._currentRenderedTimeSec();
        let diffSec = Math.abs(postAudioM.currentTime - renderedSec);
        if (this._modelInfo.loop && dur > 0.2 && diffSec > dur * 0.5) {
          diffSec = Math.abs(dur - diffSec);
        }
        const avDeltaMs = diffSec * 1000;
        avSyncSampleThisTick = avDeltaMs;
        this._lastAvSyncDeltaMs = avDeltaMs;
        this._avSyncRing[this._avSyncIdx] = avDeltaMs;
        this._avSyncIdx = (this._avSyncIdx + 1) % FRAME_RING_SIZE;
        if (this._avSyncCount < FRAME_RING_SIZE) this._avSyncCount++;
        if (this._perfWindow.avSyncDeltas.length < PERF_WINDOW_MAX_SAMPLES) {
          this._perfWindow.avSyncDeltas.push(avDeltaMs);
        }
      }
    }

    this._lastTickContentInfo = {
      isContentFrame: completedContentDtMs !== null,
      contentDtMs: completedContentDtMs,
      avSyncDeltaMs: avSyncSampleThisTick,
    };

    if (this._modelInfo && this._status === "ready") {
      this.tierManager.recordFrame(dtMs, this._displayMode, {
        atwActive,
        contentDtMs: completedContentDtMs,
      });
      const win = this._perfWindow;
      if (win.dts.length < PERF_WINDOW_MAX_SAMPLES) {
        const glT = this.renderer.getLastFrameTimings();
        win.dts.push(dtMs);
        win.sortMs.push(Number(this._sortStats.sortMs || 0));
        win.drawMs.push(Number((glT.drawLeftMs || 0) + (glT.drawRightMs || 0)));
        win.splats.push(Number(glT.splatsDrawn || 0));
      }
    }

    // Measure pose-to-photon latency right after WebGL display submission
    this.poseController.markRendered(nowMs());

    // Zero-stall WebGL2 async PBO 64x36 coverage probe (telemetry only — skip FBO/PBO work when debug drawer closed or in calib room)
    if (this._modelInfo && this._status === "ready" && !this._calibRoomActive && !this._exactAngleHold && this.debugPanel?.isOpen?.()) {
      try {
        const orbitSt = this.touchOrbit.getOffset();
        const kickIfIdle = !orbitSt.recentering && (++this._coverageProbeCounter % 16 === 0);
        const cov = this.renderer.pollCoverageStatsAsync({ width: 64, height: 36, kickIfIdle });
        if (cov && cov.valid) {
          this._lastCoverageStats = cov;
          this._covReadMsLast = Number(cov.readMs || 0);
          this.coverageGuard.clearPull();
          this._lastCoverageGuardState = this.coverageGuard.getOffset();
        }
      } catch (_) {}
    }

    // Notify evidence recorder if active
    if (this._recorder && typeof this._recorder.onFrame === "function") {
      try {
        this._recorder.onFrame(this._buildRecorderFrameSample(now, dtMs));
      } catch (_) {}
    }

    // Throttled UI/telemetry update (~10 Hz)
    if (now - this._lastUiSyncMs >= 100) {
      this._lastUiSyncMs = now;
      this._updatePeakMemory();
      this._syncTransportUi();
      const snap = this._buildTelemetrySnapshot();
      if (this._calibRoomActive && this._status === "ready") {
        const hp = snap.camera?.headPosM || [0, 0, 0];
        const xCm = (hp[0] * 100).toFixed(1);
        const yCm = (hp[1] * 100).toFixed(1);
        const fwdCm = (hp[2] * 100).toFixed(1);
        const distTo1m = Math.max(0.05, 1.0 - hp[2]).toFixed(2);
        const modeTag = this._displayMode === "stereo" ? "VR SBS" : `单眼 ${this._params.monoGain.toFixed(1)}×`;
        const srcTag = snap.pose?.source || "idle";
        this._setStatus(
          `calib-6dof (${modeTag}·${srcTag}) | X:${xCm} Y:${yCm} Z:${fwdCm}cm | 距1m柱:${distTo1m}m | ${snap.perf.fps.toFixed(0)}fps`,
        );
      }
      this.debugPanel?.updateTelemetry(snap);
    }
  }

  _syncAudio(seek = false) {
    if (!this._audio || !this._modelInfo) return;
    this._audio.sync(
      this._time * this._modelInfo.duration,
      {
        playing: this._playing,
        playbackRate: this._modelInfo.playbackRate || 1,
        muted: this._muted,
        volume: 1,
      },
      seek,
    );
  }

  play() {
    if (!this._modelInfo?.playable) return this.getState();
    if (this._time >= 1) this._time = 0;
    this._playing = true;
    this._audio?.retry();
    this._syncAudio(true);
    this._syncTransportUi();
    return this.getState();
  }

  pause() {
    this._playing = false;
    this._audio?.pause();
    this._syncTransportUi();
    return this.getState();
  }

  seek(normalizedTime) {
    const t = clamp(Number(normalizedTime) || 0, 0, 1);
    this._time = t;
    this._audioSeekPending = true;
    this._sortDirty = true;
    this._preSortedFrame = null;
    this._syncAudio(true);
    this._syncTransportUi();
    if (this._modelInfo?.streaming && this._streamManager) {
      const nFrames = Math.max(1, this._modelInfo.nFrames || 1);
      const targetFrame = Math.min(nFrames - 1, Math.max(0, Math.floor(t * nFrames)));
      this._lastStreamTargetFrame = targetFrame;
      this._streamManager
        .seekToFrame(targetFrame, {
          loop: this._modelInfo.loop,
          playing: this._playing,
        })
        .then(() => {
          this._sortDirty = true;
        })
        .catch(() => {});
    }
    return this.getState();
  }

  async seekAndWait(normalizedTime) {
    const totalStartMs = nowMs();
    const t = clamp(Number(normalizedTime) || 0, 0, 1);
    this._time = t;
    this._audioSeekPending = true;
    this._sortDirty = true;
    this._preSortedFrame = null;
    this._syncAudio(true);
    this._syncTransportUi();

    if (!this._modelInfo?.streaming || !this._streamManager) {
      const camFrame = this._computeCameraAndDispatchSort(nowMs(), true);
      this._renderNow(camFrame);
      return {
        frameIndex: this._currentShaderTime(),
        loadMs: 0,
        totalSeekMs: Number((nowMs() - totalStartMs).toFixed(2)),
        state: this.getState(),
      };
    }

    const nFrames = Math.max(1, this._modelInfo.nFrames || 1);
    const targetFrame = Math.min(nFrames - 1, Math.max(0, Math.floor(t * nFrames)));
    this._lastStreamTargetFrame = targetFrame;

    const loadStartMs = nowMs();
    const frame = await this._streamManager.seekToFrame(targetFrame, {
      loop: this._modelInfo.loop,
      playing: this._playing,
    });
    const loadMs = nowMs() - loadStartMs;

    // Ensure sorter has this frame (idempotent if already registered by onFrameReady)
    this._registerStreamFrameWithSorter(frame);

    // Abort any stale mid-slice ATW content frame so targetFrame commits & renders immediately
    if (this._contentInFlight) {
      this._resetAtwPipeline();
    }

    const sortCommitPromise = new Promise((resolve) => {
      const entry = {
        frameIndex: targetFrame,
        resolve,
        timer: setTimeout(() => {
          this._seekWaitResolvers = this._seekWaitResolvers.filter((x) => x !== entry);
          resolve(targetFrame);
        }, 2500),
      };
      this._seekWaitResolvers.push(entry);
    });

    this._sortDirty = true;
    if (this._sortPending) {
      this._pendingForcedSeekFrame = targetFrame;
    } else {
      this._computeCameraAndDispatchSort(nowMs(), true);
    }
    await sortCommitPromise;

    if (this._pendingFrameSwap) {
      this._commitPendingStreamFrame();
    } else if (this._gpuFrameIndex !== targetFrame) {
      this.renderer.uploadStreamingFrame(frame);
      this._gpuFrameIndex = targetFrame;
      this._latestOrderTime = targetFrame;
    }

    const camFrame = this._computeCameraFrame(nowMs());
    this._renderNow(camFrame);
    this._updatePeakMemory();

    return {
      frameIndex: targetFrame,
      loadMs: Number(loadMs.toFixed(2)),
      totalSeekMs: Number((nowMs() - totalStartMs).toFixed(2)),
      state: this.getState(),
    };
  }

  recenter({ instant = false } = {}) {
    this._exactAngleHold = false;
    this.coverageGuard.clearPull();
    const t = nowMs();
    if (instant) {
      this.touchOrbit.reset();
      this.poseController.recenter(t);
      this.poseController._recenterSmoother?.snapZero?.();
    } else {
      // Smooth <= 300ms (250ms) transition back to origin; never blocks rendering on sort
      this.touchOrbit.animateToZero(250);
      this.poseController.recenter(t);
    }
    this._sortDirty = true;
    return this.getState();
  }

  async setDisplayMode(mode, { fromUserGesture = false } = {}) {
    const m = String(mode || "").toLowerCase();
    const next = m === "stereo" || m === "sbs" ? "stereo" : "mono";
    if (next === this._displayMode) {
      if (next === "stereo" && fromUserGesture) {
        await this._applyImmersiveFullscreen(true, { fromUserGesture: true });
      }
      return this.getState();
    }
    this._displayMode = next;
    if (next === "stereo") {
      this._sbsHudVisible = this._hudForceVisible;
    } else {
      this._hideSbsHud();
    }
    this._syncModeUi();
    this._sortDirty = true;
    this._resetAtwPipeline();

    await this._applyImmersiveFullscreen(next === "stereo", { fromUserGesture });

    const st = this.poseController.getStatusSummary();
    if (!st.replayActive && !st.webXrActive) {
      await this.poseController.requestMotionPermission();
      await this.poseController
        .start({ mode: next === "stereo" ? "world" : "face" })
        .catch(() => {});
    }
    this.debugPanel?.syncControlsFromState(this.getState());
    return this.getState();
  }

  _getPhysicalScreenDimensionsMm() {
    // 1. User-specified custom screen diagonal (inches) + aspect ratio (PC / TV / Projector)
    const customDiag = Number(this._params?.customScreenDiagIn);
    if (Number.isFinite(customDiag) && customDiag >= 3 && customDiag <= 300) {
      const parsedAsp = parseAspectRatioString(this._params?.customScreenAspect);
      const cssW = Math.max(1, this.canvas?.clientWidth || window?.innerWidth || 16);
      const cssH = Math.max(1, this.canvas?.clientHeight || window?.innerHeight || 9);
      const fallbackAsp = Math.max(cssW, cssH) / Math.min(cssW, cssH);
      const res = computePhysicalScreenFromDiagonal(customDiag, parsedAsp || fallbackAsp);
      if (res) {
        return { widthMm: res.widthMm, heightMm: res.heightMm, source: "custom" };
      }
    }
    // 2. Native device metrics (iPhone 12: 139.8 x 64.6 mm; Android: xdpi / ydpi)
    if (this._displayMetrics) {
      const lw = Number(this._displayMetrics.landscapeWidthMm ?? this._displayMetrics.screenWidthMm);
      const lh = Number(this._displayMetrics.landscapeHeightMm ?? this._displayMetrics.screenHeightMm);
      if (lw >= 60 && lh >= 35) {
        return { widthMm: lw, heightMm: lh, source: "native" };
      }
      const xdpi = Number(this._displayMetrics.xdpi);
      const ydpi = Number(this._displayMetrics.ydpi);
      const wPx = Number(this._displayMetrics.widthPx);
      const hPx = Number(this._displayMetrics.heightPx);
      if (xdpi > 40 && ydpi > 40 && wPx > 0 && hPx > 0) {
        const wMm = (wPx / xdpi) * 25.4;
        const hMm = (hPx / ydpi) * 25.4;
        return { widthMm: Math.max(wMm, hMm), heightMm: Math.min(wMm, hMm), source: "native_dpi" };
      }
    }
    // 3. Mobile browser heuristic fallback
    const widthMm = this._getPhysicalLandscapeWidthMm();
    if (widthMm >= 60) {
      const cssW = Math.max(1, window?.screen?.width || window?.innerWidth || 1398);
      const cssH = Math.max(1, window?.screen?.height || window?.innerHeight || 646);
      const longCss = Math.max(cssW, cssH);
      const shortCss = Math.min(cssW, cssH);
      return { widthMm, heightMm: widthMm * (shortCss / longCss), source: "mobile_ua" };
    }
    return { widthMm: 0, heightMm: 0, source: "default" };
  }

  _getPhysicalLandscapeWidthMm() {
    if (this._displayMetrics && Number(this._displayMetrics.landscapeWidthMm) >= 60) {
      return Number(this._displayMetrics.landscapeWidthMm);
    }
    // Fallback heuristic for non-native mobile browsers (iPhone 12: 139.8 x 64.6 mm, OnePlus 5: 122 x 68.6 mm)
    if (typeof window !== "undefined") {
      const ua = String(navigator?.userAgent || "");
      if (/ONEPLUS A5000/i.test(ua)) return 122.0;
      if (/iPhone/i.test(ua)) {
        const longCss = Math.max(window.screen?.width || 0, window.screen?.height || 0);
        if (longCss >= 840 && longCss <= 855) return 139.8; // iPhone 12 / 13 / 14 (6.1")
        if (longCss >= 920) return 154.0; // iPhone Pro Max / Plus (6.7")
      }
      const isMobile = /Android|iPhone|iPad|iPod/i.test(ua);
      if (isMobile) {
        const longCss = Math.max(window.screen?.width || 0, window.screen?.height || 0);
        if (longCss >= 640 && longCss <= 1024) {
          // Standard CSS reference pixel is 96 CSS px/inch (~0.2646 mm), mobile viewport ~0.185 mm/CSS px
          return clamp(longCss * 0.175, 112, 168);
        }
      }
    }
    return 0;
  }

  async _refreshDisplayMetrics() {
    const plugin = globalThis?.Capacitor?.Plugins?.SpatialDisplay;
    if (plugin && typeof plugin.getDisplayMetrics === "function") {
      try {
        const m = await plugin.getDisplayMetrics();
        if (m && m.ok) {
          this._displayMetrics = m;
          this._immersiveActive = Boolean(m.immersive);
          return m;
        }
      } catch (_) {}
    }
    return this._displayMetrics;
  }

  _showSbsToast(message, durationMs = 3500) {
    const el = this.dom.sbsToast;
    if (!el) return;
    if (this._sbsToastTimer) {
      clearTimeout(this._sbsToastTimer);
      this._sbsToastTimer = null;
    }
    el.textContent = message;
    el.hidden = false;
    this._sbsToastTimer = setTimeout(() => {
      el.hidden = true;
      this._sbsToastTimer = null;
    }, Math.max(800, durationMs));
  }

  _revealSbsHud(autoHideMs = 3000) {
    if (this._displayMode !== "stereo" || this._hudHidden) return;
    this._sbsHudVisible = true;
    document.body.classList.add("sbs-hud-visible");
    this._resetSbsHudAutoHide(autoHideMs);
  }

  _hideSbsHud() {
    if (this._sbsHudHideTimer) {
      clearTimeout(this._sbsHudHideTimer);
      this._sbsHudHideTimer = null;
    }
    this._sbsHudVisible = false;
    document.body.classList.remove("sbs-hud-visible");
  }

  _resetSbsHudAutoHide(autoHideMs = 3000) {
    if (this._sbsHudHideTimer) {
      clearTimeout(this._sbsHudHideTimer);
      this._sbsHudHideTimer = null;
    }
    if (this._displayMode !== "stereo" || this._hudForceVisible) return;
    if (this.dom.debugDrawer?.classList?.contains("open")) return;
    this._sbsHudHideTimer = setTimeout(() => {
      if (this._displayMode === "stereo" && !this.dom.debugDrawer?.classList?.contains("open") && !this._hudForceVisible) {
        this._hideSbsHud();
      }
    }, Math.max(500, autoHideMs));
  }

  async _applyImmersiveFullscreen(enable, { fromUserGesture = false } = {}) {
    const systemBarsPlugin = globalThis?.Capacitor?.Plugins?.SystemBars;
    if (systemBarsPlugin) {
      try {
        if (enable && typeof systemBarsPlugin.hide === "function") {
          await systemBarsPlugin.hide({ bar: "NavigationBar" });
        } else if (!enable && typeof systemBarsPlugin.show === "function") {
          await systemBarsPlugin.show({ bar: "NavigationBar" });
        }
      } catch (_) {}
    }
    const displayPlugin = globalThis?.Capacitor?.Plugins?.SpatialDisplay;
    if (displayPlugin && typeof displayPlugin.setImmersiveMode === "function") {
      try {
        const res = await displayPlugin.setImmersiveMode({
          enabled: Boolean(enable),
          lockLandscape: Boolean(enable),
          keepScreenOn: Boolean(enable),
        });
        if (res && res.ok) {
          this._displayMetrics = res;
          this._immersiveActive = Boolean(res.immersive);
        }
        return true;
      } catch (_) {}
    }

    // Web browser Fullscreen API + Screen Orientation Lock + iOS Safari fallback hint
    if (typeof document === "undefined") return false;
    const docEl = document.documentElement;
    if (enable) {
      const reqFs = docEl?.requestFullscreen || docEl?.webkitRequestFullscreen;
      if (typeof reqFs === "function" && fromUserGesture) {
        try {
          await reqFs.call(docEl, { navigationUI: "hide" });
          this._immersiveActive = true;
        } catch (_) {
          try {
            await reqFs.call(docEl);
            this._immersiveActive = true;
          } catch (__) {}
        }
        try {
          if (typeof screen?.orientation?.lock === "function") {
            await screen.orientation.lock("landscape");
          }
        } catch (_) {}
      } else if (typeof reqFs !== "function" && fromUserGesture) {
        const isIos = /iPhone|iPad|iPod/i.test(navigator?.userAgent || "");
        if (isIos && !isNativeCapacitorShell()) {
          this._showSbsToast(
            "iOS Safari 不支持网页全屏：请横屏观看，或点击“分享 → 添加到主屏幕”以全屏沉浸体验 SBS",
            3600,
          );
        }
      }
      return this._immersiveActive;
    }

    // Exit Web Fullscreen & unlock orientation
    this._immersiveActive = false;
    try {
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        const exitFs = document.exitFullscreen || document.webkitExitFullscreen;
        if (typeof exitFs === "function") await exitFs.call(document);
      }
    } catch (_) {}
    try {
      if (typeof screen?.orientation?.unlock === "function") {
        screen.orientation.unlock();
      }
    } catch (_) {}
    return true;
  }

  async setMode(mode) {
    return this.setDisplayMode(mode);
  }

  setDistortion(cfg = {}) {
    if (!cfg || typeof cfg !== "object") return this.getState();
    const patch = { ...cfg };
    if (cfg.enabled === false) {
      patch.k1 = 0;
      patch.k2 = 0;
    }
    return this.setParams(patch);
  }

  setCameraAngles({ yawDeg = 0, pitchDeg = 0, distScale = 1.0, posM = null, bypassClamp = false, springBack = false, exact = false } = {}) {
    const lookYawRad = (Number(yawDeg) || 0) * (Math.PI / 180);
    const lookPitchRad = (Number(pitchDeg) || 0) * (Math.PI / 180);
    const zoomDelta = Math.log(clamp(Number(distScale) || 1.0, 0.25, 3.0));
    const resolvedPosM = Array.isArray(posM) && posM.length >= 3
      ? [Number(posM[0]) || 0, Number(posM[1]) || 0, Number(posM[2]) || 0]
      : [0, 0, Math.abs(Number(distScale) - 1.0) > 1e-6 ? (1 - clamp(Number(distScale) || 1.0, 0.25, 3.0)) * this._params.standingRadiusM : 0];
    this._exactAngleHold = Boolean(exact);
    if (exact) {
      this.coverageGuard.reset();
    }
    const t = nowMs();
    this.touchOrbit.beginDrag(true, t);
    this.touchOrbit.setOffset({ posM: resolvedPosM, lookYawRad, lookPitchRad, zoomDelta });
    if (!exact || bypassClamp || springBack) {
      // Release with zero coast velocity: stays put if inside standing space, or rebounds ONLY to semicircle boundary
      this.touchOrbit.release(t + 100);
    }
    this._sortDirty = true;
    const camFrame = this._computeCameraAndDispatchSort(t, true);
    this._renderNow(camFrame);
    return this.getState();
  }

  setCoverageParams(patch = {}) {
    if (!patch || typeof patch !== "object") return this.getState();
    const next = { ...this._coverageParams };
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    if (Number.isFinite(Number(patch.threshold))) {
      next.threshold = clamp(Number(patch.threshold), 0.50, 0.94);
    }
    if (Number.isFinite(Number(patch.transition))) {
      next.transition = clamp(Number(patch.transition), 0.06, 0.50);
    }
    if (Number.isFinite(Number(patch.vignetteStrength))) {
      next.vignetteStrength = clamp(Number(patch.vignetteStrength), 0, 1.5);
    }
    if (Array.isArray(patch.backdropCenter) && patch.backdropCenter.length >= 3) {
      next.backdropCenter = patch.backdropCenter.slice(0, 3).map(Number);
    }
    if (Array.isArray(patch.backdropEdge) && patch.backdropEdge.length >= 3) {
      next.backdropEdge = patch.backdropEdge.slice(0, 3).map(Number);
    }
    if (Array.isArray(patch.windowBounds) && patch.windowBounds.length >= 4) {
      next.windowBounds = patch.windowBounds.slice(0, 4).map(Number);
    }
    if (Number.isFinite(Number(patch.windowFeather))) {
      next.windowFeather = clamp(Number(patch.windowFeather), 0, 0.5);
    }
    if (Number.isFinite(Number(patch.maxUncoveredRatio))) {
      next.maxUncoveredRatio = clamp(Number(patch.maxUncoveredRatio), 0.005, 0.25);
      this.coverageGuard.setMaxUncoveredRatio(next.maxUncoveredRatio);
    }
    this._coverageParams = next;
    this.renderer.setCoverageConfig(next);
    this.debugPanel?.syncControlsFromState(this.getState());
    return this.getState();
  }

  setParams(patch = {}) {
    if (!patch || typeof patch !== "object") return this.getState();
    let calibChanged = false;
    if (Number.isFinite(patch.ipdMm)) {
      this._calib.ipdMm = clamp(patch.ipdMm, PRESENTATION.minIpdMm, PRESENTATION.maxIpdMm);
      calibChanged = true;
    }
    if (patch.fovDeg === null) {
      this._calib.fovDeg = null;
      calibChanged = true;
    } else if (Number.isFinite(patch.fovDeg)) {
      this._calib.fovDeg = clamp(patch.fovDeg, 35, PRESENTATION.maxFovDeg);
      calibChanged = true;
    }
    if (Number.isFinite(patch.lensDistancePx)) {
      this._calib.lensDistancePx = clamp(patch.lensDistancePx, 0, 700);
      calibChanged = true;
    }
    if (Number.isFinite(patch.k1)) {
      this._calib.k1 = clamp(patch.k1, -0.15, 0.45);
      calibChanged = true;
    }
    if (Number.isFinite(patch.k2)) {
      this._calib.k2 = clamp(patch.k2, -0.15, 0.25);
      calibChanged = true;
    }
    if (calibChanged) saveCalib(this._calib);

    if (Number.isFinite(patch.monoGain)) {
      this._params.monoGain = clamp(patch.monoGain, 0.25, 4.0);
    }
    let windowSettingsChanged = false;
    if (typeof patch.monoScaleMode === "string") {
      const m = patch.monoScaleMode.trim().toLowerCase();
      if (m === "box" || m === "lifesize") {
        this._params.monoScaleMode = m;
        windowSettingsChanged = true;
      }
    }
    if (patch.virtualBoxEnabled !== undefined) {
      this._params.virtualBoxEnabled = Boolean(patch.virtualBoxEnabled);
      windowSettingsChanged = true;
    }
    if (patch.customScreenDiagIn === null || patch.customScreenDiagIn === "") {
      this._params.customScreenDiagIn = null;
      windowSettingsChanged = true;
    } else if (Number.isFinite(Number(patch.customScreenDiagIn))) {
      const d = Number(patch.customScreenDiagIn);
      this._params.customScreenDiagIn = d >= 3 && d <= 300 ? d : null;
      windowSettingsChanged = true;
    }
    if (typeof patch.customScreenAspect === "string") {
      this._params.customScreenAspect = patch.customScreenAspect.trim() || "auto";
      windowSettingsChanged = true;
    }
    if (windowSettingsChanged) {
      saveWindowSettings(this._params);
      this._resetAtwPipeline();
    }
    if (Number.isFinite(patch.metricScale)) {
      this._params.metricScale = clamp(patch.metricScale, 0.25, 4.0);
    }
    if (Number.isFinite(patch.gyroStabilizeWeight)) {
      this._params.gyroStabilizeWeight = clamp(patch.gyroStabilizeWeight, 0, 1);
    }
    if (patch.standingClampEnabled !== undefined) {
      this._params.standingClampEnabled = Boolean(patch.standingClampEnabled);
    }
    if (
      patch.oneEuroMinCutoff !== undefined ||
      patch.oneEuroBeta !== undefined ||
      patch.oneEuroDCutoff !== undefined
    ) {
      this.poseController.setOneEuroParams({
        minCutoff: patch.oneEuroMinCutoff,
        beta: patch.oneEuroBeta,
        dCutoff: patch.oneEuroDCutoff,
      });
    }
    if (Number.isFinite(patch.dragSensitivity)) {
      this._params.dragSensitivity = clamp(patch.dragSensitivity, 0.3, 2.5);
      this.touchOrbit.setSensitivity(this._params.dragSensitivity);
      saveDragSensitivity(this._params.dragSensitivity);
    }
    let standingChanged = false;
    const rawRad = patch.standingRadiusM ?? patch.standingSpace?.radiusM;
    if (Number.isFinite(Number(rawRad))) {
      this._params.standingRadiusM = clamp(Number(rawRad), 0.15, 1.50);
      standingChanged = true;
    }
    const rawHeight = patch.standingHeightHalfM ?? patch.standingSpace?.heightHalfM;
    if (Number.isFinite(Number(rawHeight))) {
      this._params.standingHeightHalfM = clamp(Number(rawHeight), 0.10, 0.80);
      standingChanged = true;
    }
    if (standingChanged) {
      const nextSpace = {
        radiusM: this._params.standingRadiusM,
        heightHalfM: this._params.standingHeightHalfM,
      };
      this.touchOrbit.setStandingSpace(nextSpace);
      saveStandingSpace(nextSpace);
    }
    if (patch.holdOrbitOnDesktop !== undefined) {
      this._params.holdOrbitOnDesktop = Boolean(patch.holdOrbitOnDesktop);
      this.touchOrbit.holdOnDesktop = this._params.holdOrbitOnDesktop;
    }
    if (patch.limits && typeof patch.limits === "object") {
      this._params.limits = { ...this._params.limits, ...patch.limits };
      this.touchOrbit.setLimits(this._params.limits);
    }
    if (patch.coverage && typeof patch.coverage === "object") {
      this.setCoverageParams(patch.coverage);
    }
    if (patch.atwEnabled !== undefined) {
      this._atwParamOverride = patch.atwEnabled === null ? null : Boolean(patch.atwEnabled);
      this._resetAtwPipeline();
    }
    if (patch.atwSlices !== undefined) {
      this._atwSlicesOverride =
        patch.atwSlices === null ? null : clamp(Math.floor(Number(patch.atwSlices) || 1), 1, 8);
    }
    if (typeof patch.tier === "string") {
      this.tierManager.setTierOverride(patch.tier);
      this._resetAtwPipeline();
    }
    const tierOverrides = {};
    for (const k of [
      "atwEnabled",
      "atwOverscan",
      "contentTargetFps",
      "contentSlicesSbs",
      "contentSlicesMono",
      "maxBgTextureSize",
      "lodLayerMode",
      "loadDetailLayer",
      "resolutionScale",
      "sbsResolutionScale",
      "maxActiveSplats",
      "maxShDegree",
      "maxSplatRadiusPx",
      "minSplatRadiusPx",
      "sortMinIntervalMs",
      "sortViewDiffThreshold",
      "maxPoints",
      "streamWindowBack",
      "streamWindowAhead",
      "streamMaxCachedFrames",
      "streamPrefetchConcurrency",
    ]) {
      if (patch[k] !== undefined) tierOverrides[k] = patch[k];
    }
    if (Object.keys(tierOverrides).length > 0) {
      this.tierManager.setManualOverrides(tierOverrides);
    }
    if (patch.loadDetailLayer !== undefined && this._streamManager) {
      this._streamManager.setLoadDetailLayer(Boolean(patch.loadDetailLayer));
    }
    this._sortDirty = true;
    this.debugPanel?.syncControlsFromState(this.getState());
    return this.getState();
  }

  injectTouchOrbit({ dxNorm = 0, dyNorm = 0, zoomDelta = 0, dFwdM = 0, mode = "pan", release = false, posM, lookYawRad, lookPitchRad, yawRad, pitchRad } = {}) {
    const t = nowMs();
    if (Array.isArray(posM) || Number.isFinite(lookYawRad) || Number.isFinite(lookPitchRad) || Number.isFinite(yawRad) || Number.isFinite(pitchRad)) {
      this.touchOrbit.beginDrag(true, t);
      this.touchOrbit.setOffset({ posM, lookYawRad, lookPitchRad, yawRad, pitchRad, zoomDelta });
    } else {
      this.touchOrbit.beginDrag(true, t);
      if (dxNorm || dyNorm) {
        if (mode === "look") this.touchOrbit.addLookDelta(dxNorm, dyNorm, null, t);
        else this.touchOrbit.addPanDelta(dxNorm, dyNorm, null, t);
      }
      if (dFwdM) this.touchOrbit.addDollyDelta(dFwdM);
      else if (zoomDelta) this.touchOrbit.addZoomDelta(zoomDelta);
    }
    if (release) this.touchOrbit.release(t + 100);
    this._sortDirty = true;
    const camFrame = this._computeCameraAndDispatchSort(t, true);
    this._renderNow(camFrame);
    return this.getState();
  }

  injectPoseSample(sample) {
    this.poseController.injectPoseSample(sample);
    this._sortDirty = true;
    const camFrame = this._computeCameraAndDispatchSort(nowMs(), true);
    this._renderNow(camFrame);
    return this.getPoseState();
  }

  async startPoseTraceReplay(traceOrUrl, opts = {}) {
    const resolved = typeof traceOrUrl === "string" ? this._resolveUrl(traceOrUrl) : traceOrUrl;
    const res = await this.poseController.startTraceReplay(resolved, opts);
    this._sortDirty = true;
    return res;
  }

  stopPoseTraceReplay() {
    this.poseController.stopTraceReplay();
    return this.getPoseState();
  }

  startPoseTraceRecord() {
    this.poseController.startTraceRecord();
  }

  stopPoseTraceRecord() {
    return this.poseController.stopTraceRecord();
  }

  exportPoseTrace() {
    return this.poseController.exportTrace();
  }

  async startWebXRAR() {
    this._displayMode = "stereo";
    this._syncModeUi();
    await this.poseController.startWebXR(this.renderer, {
      overlayRoot: document.body,
      onFrame: (now, _frame, layer) => {
        const tierCfg = this.tierManager.getActiveConfig();
        const camFrame = this._computeCameraAndDispatchSort(now, false);
        const w = layer.framebufferWidth;
        const h = layer.framebufferHeight;
        const halfW = w >> 1;
        const degree = Math.min(this._modelInfo?.degree ?? 0, tierCfg.maxShDegree ?? 3);
        const renderTime =
          this._modelInfo?.timelineMode === 1 ? this._latestOrderTime : this._currentShaderTime();
        this.renderer.beginClear(layer.framebuffer, [0, 0, 0, 1]);
        this.renderer.drawEyeIntoViewport(
          this._latestOrder,
          camFrame.leftCam,
          renderTime,
          degree,
          { x: 0, y: 0, width: halfW, height: h },
          { maxSplatRadiusPx: tierCfg.maxSplatRadiusPx },
        );
        this.renderer.drawEyeIntoViewport(
          this._latestOrder,
          camFrame.rightCam,
          renderTime,
          degree,
          { x: halfW, y: 0, width: w - halfW, height: h },
          { maxSplatRadiusPx: tierCfg.maxSplatRadiusPx },
        );
        this.poseController.markRendered(nowMs());
      },
      onEnd: () => {
        this._setStatus("WebXR AR 已退出");
      },
    });
    this._setStatus("WebXR AR 6DoF SBS 运行中");
    return this.getPoseState();
  }

  async stopWebXRAR() {
    await this.poseController.stopWebXR();
    return this.getPoseState();
  }

  async toggleWebXRAR() {
    if (this.poseController.getStatusSummary().webXrActive) {
      return this.stopWebXRAR();
    }
    return this.startWebXRAR();
  }

  async startRecording(opts = {}) {
    let mod;
    try {
      mod = await import("../bench/recorder.js");
    } catch (err) {
      throw new Error(`EvidenceRecorder module unavailable: ${err?.message || err}`);
    }
    const RecorderCtor = mod.EvidenceRecorder || mod.default;
    if (typeof RecorderCtor !== "function") {
      throw new Error("EvidenceRecorder export not found in client/src/bench/recorder.js");
    }
    this._recorder = new RecorderCtor({
      canvas: this.canvas,
      getFrameStats: () => this._buildRecorderFrameSample(nowMs(), this._lastFrameDtMs || 16.67),
      getPoseSample: () => this.getPoseSample(),
      getDeviceInfo: () => this.getDeviceInfo(),
      getSceneInfo: () => this.getSceneState(),
      getServerUrl: () => this.getServerUrl(),
    });
    this._lastRecorder = this._recorder;
    return this._recorder.start(opts);
  }

  async stopRecording() {
    if (!this._recorder) throw new Error("No active recording.");
    const rec = this._recorder;
    this._recorder = null;
    this._lastRecorder = rec;
    return rec.stop();
  }

  async uploadRecording(recordingResult, opts = {}) {
    const rec = this._recorder || this._lastRecorder;
    if (!rec) throw new Error("No recording available to upload.");
    return rec.upload(recordingResult, opts);
  }

  async stopAndUploadRecording(opts = {}) {
    const result = await this.stopRecording();
    return this.uploadRecording(result, opts);
  }

  async openSelfCheck(opts = {}) {
    let mod;
    try {
      mod = await import("../bench/selfCheck.js");
    } catch (err) {
      throw new Error(`SelfCheck module unavailable: ${err?.message || err}`);
    }
    const fn = mod.openClientSelfCheck || mod.default;
    if (typeof fn !== "function") {
      throw new Error("openClientSelfCheck export not found in client/src/bench/selfCheck.js");
    }
    return fn(this, opts);
  }

  async capturePngBlob() {
    // Re-render synchronously right before readback so preserveDrawingBuffer=false never yields a blank PNG.
    const camFrame = this._computeCameraFrame(nowMs());
    this._renderNow(camFrame);
    return new Promise((resolve, reject) => {
      this.canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("canvas.toBlob returned null"));
      }, "image/png");
    });
  }

  getDeviceInfo() {
    return this.tierManager.getDeviceInfo();
  }

  getStreamingStats() {
    return this._getStreamingStats();
  }

  getPoseSample() {
    const s = this.poseController.getStatusSummary();
    const activePos = s.mode === "face" ? s.eyeScreenM : s.headPosM;
    const activeOri = s.mode === "face" ? s.deviceQuat : s.headQuat;
    const latStats = s.poseLatencyMs || {};
    const latLast = latStats.sampleCount > 0 ? Number(latStats.lastMs || 0) : null;
    return {
      ...s,
      poseSource: s.source,
      position: [...activePos],
      orientation: [...activeOri],
      posePosition: [...activePos],
      poseOrientation: [...activeOri],
      eyePose: { x: activePos[0], y: activePos[1], z: activePos[2] },
      poseLatencyMs: latLast,
      poseLatencyStats: latStats,
      camera: this._lastCameraFrame?.state || null,
      touchOrbit: this.touchOrbit.getOffset(),
    };
  }

  getPoseState() {
    const s = this.poseController.getStatusSummary();
    const activePos = s.mode === "face" ? s.eyeScreenM : s.headPosM;
    const activeOri = s.mode === "face" ? s.deviceQuat : s.headQuat;
    return {
      ...s,
      poseSource: s.source,
      position: [...activePos],
      orientation: [...activeOri],
      posePosition: [...activePos],
      poseOrientation: [...activeOri],
      eyePose: { x: activePos[0], y: activePos[1], z: activePos[2] },
      camera: this._lastCameraFrame?.state || null,
      touchOrbit: this.touchOrbit.getOffset(),
    };
  }

  _buildRecorderFrameSample(tMs, dtMs) {
    const glT = this.renderer.getLastFrameTimings();
    const poseSample = this.getPoseSample();
    const cam = this._lastCameraFrame?.state || {};
    const tierCfg = this.tierManager.getActiveConfig();
    const resScale =
      this._displayMode === "stereo"
        ? tierCfg.sbsResolutionScale ?? 1.0
        : tierCfg.resolutionScale ?? 1.0;
    const bgSummary = this._bgMeshRenderer?.getSummary?.() || null;
    const audioMetrics = this._audio?.getMetrics?.() || null;
    const layerState = this.tierManager.getEmbeddedLayerState();
    const streamStats = this._getStreamingStats();
    const contentStats = summarizeRing(this._contentDtRing, this._contentDtCount);
    const atwStats = summarizeScalarRing(this._atwAngleRing, this._atwAngleCount, 3);
    const avStats = summarizeScalarRing(this._avSyncRing, this._avSyncCount, 2);
    const tickInfo = this._lastTickContentInfo || {
      isContentFrame: !this._isAtwActive(),
      contentDtMs: !this._isAtwActive() ? dtMs : null,
      avSyncDeltaMs: null,
    };
    return {
      tMs,
      dtMs,
      fps: dtMs > 0 ? 1000 / dtMs : 0,
      displayFps: dtMs > 0 ? 1000 / dtMs : 0,
      isContentFrame: Boolean(tickInfo.isContentFrame),
      contentDtMs: tickInfo.contentDtMs !== null ? Number(tickInfo.contentDtMs.toFixed(3)) : null,
      contentFps: contentStats.fps,
      contentP50Ms: contentStats.p50Ms,
      contentP95Ms: contentStats.p95Ms,
      contentFrameCount: this._contentFrameCountTotal,
      atwEnabled: this._isAtwActive(),
      atwAngleDeg: Number((this._lastAtwAngleDeg || 0).toFixed(3)),
      atwWarpedDegP95: atwStats.p95,
      avSyncDeltaMs: tickInfo.avSyncDeltaMs !== null ? Number(tickInfo.avSyncDeltaMs.toFixed(2)) : null,
      avSyncP95Ms: avStats.p95,
      audioStatus: audioMetrics?.status || "none",
      bgMeshLoaded: Boolean(bgSummary?.loaded),
      bgMeshTriangles: Number(bgSummary?.totalTriangles || 0),
      activeLodLayer: layerState.activeLodLayer,
      ...(streamStats
        ? {
            gpuFrameIndex: this._gpuFrameIndex,
            streamUploadMs: Number((glT.streamUploadMs || 0).toFixed(3)),
            cpuFrameCacheBytes: streamStats.cpuFrameCacheBytes,
            streaming: streamStats,
          }
        : {}),
      sortMs: this._sortStats.sortMs,
      scannedCount: this._sortStats.scannedCount,
      visibleCount: this._sortStats.visibleCount,
      culledByFrustum: this._sortStats.culledByFrustum || 0,
      covReadMs: Number((this._covReadMsLast || 0).toFixed(3)),
      uploadOrderMs: glT.uploadOrderMs,
      drawMs: (glT.drawLeftMs || 0) + (glT.drawRightMs || 0),
      distortMs: glT.distortMs || 0,
      splatsDrawn: glT.splatsDrawn || 0,
      poseLatencyMs: poseSample.poseLatencyMs,
      resolutionScale: resScale,
      tierId: this.tierManager.getDeviceInfo().activeTierId,
      mode: this._displayMode === "stereo" ? "sbs" : "mono",
      playing: this._playing,
      timelineTime: this._time,
      cameraYawDeg: cam.yawDeg ?? 0,
      cameraPitchDeg: cam.pitchDeg ?? 0,
      cameraDist: cam.distFactor ?? 1,
      boundaryStress: cam.stress ?? 0,
      poseSource: poseSample.poseSource,
      trackingState: poseSample.trackingState,
      posePosition: poseSample.posePosition,
      poseOrientation: poseSample.poseOrientation,
    };
  }

  getSceneState() {
    return {
      status: this._status,
      progress: this._progress,
      sceneId: this._currentSceneId,
      variantId: this._currentVariantId,
      model: this._modelInfo,
      bgMesh: this._bgMeshRenderer?.getSummary?.() || null,
      bgMeta: this._bgMeta,
      embeddedLayers: this.tierManager.getEmbeddedLayerState(),
      streaming: this._getStreamingStats(),
      baseView: this._baseView,
      meta: this._sceneMeta,
      time: this._time,
      playing: this._playing,
      error: this._lastError,
    };
  }

  _buildTelemetrySnapshot() {
    const frameStats = summarizeRing(this._frameDtRing, this._frameDtCount);
    const contentStats = summarizeRing(this._contentDtRing, this._contentDtCount);
    const atwStats = summarizeScalarRing(this._atwAngleRing, this._atwAngleCount, 3);
    const avStats = summarizeScalarRing(this._avSyncRing, this._avSyncCount, 2);
    const bgSummary = this._bgMeshRenderer?.getSummary?.() || null;
    const audioMetrics = this._audio?.getMetrics?.() || null;
    const layerState = this.tierManager.getEmbeddedLayerState();
    const streamStats = this._getStreamingStats();
    const glT = this.renderer.getLastFrameTimings();
    return {
      perf: {
        ...glT,
        fps: frameStats.fps,
        meanFrameMs: frameStats.meanMs,
        p50FrameMs: frameStats.p50Ms,
        p95FrameMs: frameStats.p95Ms,
        maxFrameMs: frameStats.maxMs,
        sampleCount: frameStats.sampleCount,
        displayFps: frameStats.fps,
        displayP50Ms: frameStats.p50Ms,
        displayP95Ms: frameStats.p95Ms,
        contentFps: contentStats.fps,
        contentP50Ms: contentStats.p50Ms,
        contentP95Ms: contentStats.p95Ms,
        contentFrameCount: this._contentFrameCountTotal,
        atwEnabled: this._isAtwActive(),
        atwAngleDeg: Number((this._lastAtwAngleDeg || 0).toFixed(3)),
        atwWarpedDegP95: atwStats.p95,
        avSyncDeltaMs: Number((this._lastAvSyncDeltaMs || 0).toFixed(2)),
        avSyncP95Ms: avStats.p95,
        audioStatus: audioMetrics?.status || "none",
        bgMeshLoaded: Boolean(bgSummary?.loaded),
        bgMeshTriangles: Number(bgSummary?.totalTriangles || 0),
        activeLodLayer: layerState.activeLodLayer,
        streamUploadMs: Number((glT.streamUploadMs || 0).toFixed(3)),
        streaming: streamStats,
        sortMs: Number(this._sortStats.sortMs.toFixed(2)),
        scannedCount: this._sortStats.scannedCount,
        visibleCount: this._sortStats.visibleCount,
        totalVisibleCount: this._sortStats.totalVisibleCount,
        culledByFrustum: this._sortStats.culledByFrustum || 0,
        covReadMs: Number((this._covReadMsLast || 0).toFixed(3)),
      },
      streaming: streamStats,
      pose: this.poseController.getStatusSummary(),
      camera: this._lastCameraFrame?.state || null,
      coverage: {
        ...(this._lastCoverageStats || {}),
        guard: this._lastCoverageGuardState || null,
        config: { ...this._coverageParams },
      },
      v5Meta: this._v5Meta,
    };
  }

  isReady() {
    return this._status === "ready" && Boolean(this._modelInfo);
  }

  getState() {
    const snap = this._buildTelemetrySnapshot();
    const cam = snap.camera || {};
    return {
      status: this._status,
      ready: this._status === "ready" && Boolean(this._modelInfo),
      sceneLoaded: Boolean(this._modelInfo),
      loaded: Boolean(this._modelInfo),
      displayMode: this._displayMode,
      mode: this._displayMode === "stereo" ? "sbs" : "mono",
      immersiveActive: this._immersiveActive,
      sbsHudVisible: this._sbsHudVisible,
      displayMetrics: this._displayMetrics,
      physicalScreenMm: this._getPhysicalScreenDimensionsMm(),
      playing: this._playing,
      time: this._time,
      timelineTime: this._time,
      muted: this._muted,
      serverUrl: this._serverUrl,
      configuredServerUrl: this._configuredServerUrl,
      logicalServerUrl: this._logicalServerUrl,
      usingNativeProxy: this._usingNativeProxy,
      isRemoteServer: this._isRemoteServer,
      simSmokeResult: this._simSmokeResult,
      sceneId: this._currentSceneId,
      variantId: this._currentVariantId,
      model: this._modelInfo,
      splatCount: this._modelInfo?.count ?? 0,
      defaultView: this._baseView,
      fov: cam.fovDeg ?? this._baseView?.fov ?? null,
      cameraHeadPosM: cam.headPosM ?? [0, 0, 0],
      cameraLookYawDeg: cam.lookYawDeg ?? cam.yawDeg ?? 0,
      cameraLookPitchDeg: cam.lookPitchDeg ?? cam.pitchDeg ?? 0,
      cameraYawDeg: cam.yawDeg ?? 0,
      cameraPitchDeg: cam.pitchDeg ?? 0,
      cameraDist: cam.distFactor ?? 1,
      boundaryStress: cam.stress ?? 0,
      standingSpace: {
        radiusM: this._params.standingRadiusM,
        heightHalfM: this._params.standingHeightHalfM,
      },
      calib: { ...this._calib },
      params: { ...this._params },
      coverage: snap.coverage,
      stageNote: this._currentVariantMeta?.stageNote || null,
      stageTag: this._currentVariantMeta?.stageTag || null,
      cornerBadgeText: this._cornerBadgeText || null,
      coverageConfig: { ...this._coverageParams },
      v5Meta: this._v5Meta,
      bgMesh: this._bgMeshRenderer?.getSummary?.() || null,
      bgMeta: this._bgMeta,
      embeddedLayers: this.tierManager.getEmbeddedLayerState(),
      activeLodLayer: this.tierManager.getEmbeddedLayerState().activeLodLayer,
      streaming: snap.streaming,
      tierOverride: this.tierManager.getDeviceInfo().overrideTier,
      tierId: this.tierManager.getDeviceInfo().activeTierId,
      tierConfig: this.tierManager.getActiveConfig(),
      perf: snap.perf,
      pose: snap.pose,
      camera: snap.camera,
      touchOrbit: this.touchOrbit.getOffset(),
      updater: this._updater?.getSummary?.() || null,
      lastAutoUpload: this._lastAutoUpload,
      lastAutoSelfCheck: this._lastAutoSelfCheck,
      lastThermalRun: this._lastThermalRun,
      lastFaceProbe: this._lastFaceProbe,
      error: this._lastError,
    };
  }

  _setStatus(text, isError = false) {
    const el = this.dom.statusEl;
    if (!el) return;
    el.textContent = text;
    el.classList.toggle("error", Boolean(isError));
  }

  _updateProgressBar(p, visible) {
    const wrap = this.dom.progressWrap;
    const fill = this.dom.progressFill;
    if (!wrap || !fill) return;
    wrap.hidden = !visible;
    fill.style.width = `${Math.round(clamp(p, 0, 1) * 100)}%`;
  }

  _syncModeUi() {
    const isStereo = this._displayMode === "stereo";
    this.dom.btnMono?.classList.toggle("active", !isStereo);
    this.dom.btnStereo?.classList.toggle("active", isStereo);
    if (this.dom.vrDivider) this.dom.vrDivider.hidden = !isStereo;
    document.body.classList.toggle("sbs-immersive", isStereo);
    if (isStereo) {
      if (this._hudForceVisible && !this._hudHidden) {
        this._sbsHudVisible = true;
        document.body.classList.add("sbs-hud-visible");
      } else if (!this._sbsHudVisible) {
        document.body.classList.remove("sbs-hud-visible");
      }
    } else {
      this._hideSbsHud();
    }
  }

  _syncTransportUi() {
    if (this.dom.btnPlay) {
      this.dom.btnPlay.textContent = this._playing ? "暂停" : "播放";
    }
    if (this.dom.seekBar && document.activeElement !== this.dom.seekBar) {
      this.dom.seekBar.value = String(Math.round(this._time * 1000));
    }
    if (this.dom.timeLabel && this._modelInfo) {
      const cur = (this._time * this._modelInfo.duration).toFixed(2);
      const dur = this._modelInfo.duration.toFixed(2);
      this.dom.timeLabel.textContent = `${cur}s / ${dur}s`;
    }
    if (this.dom.btnMute) {
      this.dom.btnMute.textContent = this._muted ? "取消静音" : "静音";
    }
  }

  _bindDomControls() {
    this.dom.btnMono?.addEventListener("click", () => this.setDisplayMode("mono", { fromUserGesture: true }));
    this.dom.btnStereo?.addEventListener("click", () => this.setDisplayMode("stereo", { fromUserGesture: true }));
    this.dom.btnRecenter?.addEventListener("click", () => {
      this.recenter();
      if (this._displayMode === "stereo") this._resetSbsHudAutoHide(3000);
    });
    this.dom.btnServerSettings?.addEventListener("click", () => {
      this.openServerModal();
      if (this._displayMode === "stereo" && this._sbsHudHideTimer) {
        clearTimeout(this._sbsHudHideTimer);
        this._sbsHudHideTimer = null;
      }
    });
    this.dom.btnServerClose?.addEventListener("click", () => this.closeServerModal());
    this.dom.serverModal?.addEventListener("click", (ev) => {
      if (ev.target === this.dom.serverModal) this.closeServerModal();
    });
    this.dom.btnServerSave?.addEventListener("click", () => {
      this._handleServerModalSave().catch((err) => {
        this._setServerModalConnStatus(`保存失败: ${err?.message || err}`, "error");
      });
    });
    this.dom.serverUrlInput?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        this.dom.btnServerSave?.click();
      }
    });
    this.dom.btnServerCheckOta?.addEventListener("click", () => {
      this.checkOtaUpdate({ autoReload: true }).catch(() => {});
    });
    this.dom.btnSelfCheck?.addEventListener("click", () => this.openSelfCheck().catch(() => {}));
    this.dom.btnDebug?.addEventListener("click", () => {
      this.debugPanel?.toggle();
      if (this._displayMode === "stereo") {
        if (this.dom.debugDrawer?.classList?.contains("open")) {
          if (this._sbsHudHideTimer) {
            clearTimeout(this._sbsHudHideTimer);
            this._sbsHudHideTimer = null;
          }
        } else {
          this._resetSbsHudAutoHide(3000);
        }
      }
    });
    // Keep SBS temporary controls alive for 3s on any HUD interaction
    for (const chromeEl of document.querySelectorAll(".hud-chrome")) {
      chromeEl.addEventListener("pointerdown", () => {
        if (this._displayMode === "stereo" && this._sbsHudVisible) {
          this._resetSbsHudAutoHide(3000);
        }
      });
    }
    this.dom.hudSceneSelect?.addEventListener("change", () => {
      const val = String(this.dom.hudSceneSelect.value || "");
      const [scId, varId] = val.split("::");
      if (scId && varId) {
        this.loadCatalogVariant(scId, varId).catch(() => {});
      }
    });
    this.dom.btnStageBannerClose?.addEventListener("click", () => {
      if (this.dom.stageBanner) this.dom.stageBanner.hidden = true;
    });
    this.dom.btnPlay?.addEventListener("click", () => {
      if (this._playing) this.pause();
      else this.play();
    });
    this.dom.btnMute?.addEventListener("click", () => {
      this._muted = !this._muted;
      this._syncAudio(false);
      this._syncTransportUi();
    });
    this.dom.seekBar?.addEventListener("input", () => {
      this.seek(Number(this.dom.seekBar.value) / 1000);
    });

    window.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && this.dom.serverModal && !this.dom.serverModal.hidden) {
        this.closeServerModal();
        return;
      }
      if (ev.target && ["INPUT", "SELECT", "TEXTAREA"].includes(ev.target.tagName)) return;
      if (ev.code === "Space") {
        ev.preventDefault();
        if (this._playing) this.pause();
        else this.play();
      } else if (ev.code === "KeyR") {
        ev.preventDefault();
        this.recenter();
      } else if (ev.code === "KeyD") {
        this.debugPanel?.toggle();
      }
    });

    // Local .tsog / .ftgs.ply file drag-and-drop
    window.addEventListener("dragover", (ev) => ev.preventDefault());
    window.addEventListener("drop", (ev) => {
      ev.preventDefault();
      const file = ev.dataTransfer?.files?.[0];
      if (file) this.loadScene(file).catch(() => {});
    });
  }

  _bindCanvasGestures() {
    const canvas = this.canvas;
    const pointers = new Map();
    let lastTapMs = 0;
    let lastTapX = 0;
    let lastTapY = 0;

    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    canvas.addEventListener("dblclick", () => this.recenter());

    canvas.addEventListener("pointerdown", (ev) => {
      canvas.setPointerCapture?.(ev.pointerId);
      const isTouch = ev.pointerType === "touch";
      const button = Number(ev.button ?? 0);
      // PC: Left-drag = pan head inside semicircle; Right-drag OR Shift+Left-drag = 3DoF turn head (look).
      // Touch: 1-finger drag = pan head inside semicircle; 2-finger pinch = forward/back dolly.
      const dragMode = !isTouch && (button === 2 || (button === 0 && ev.shiftKey)) ? "look" : "pan";
      pointers.set(ev.pointerId, {
        x: ev.clientX,
        y: ev.clientY,
        startX: ev.clientX,
        startY: ev.clientY,
        isTouch,
        button,
        dragMode,
        moved: false,
      });
      this.touchOrbit.beginDrag(isTouch, nowMs());
    });

    canvas.addEventListener("pointermove", (ev) => {
      const prev = pointers.get(ev.pointerId);
      if (!prev) return;
      const dx = ev.clientX - prev.x;
      const dy = ev.clientY - prev.y;
      if (Math.hypot(ev.clientX - prev.startX, ev.clientY - prev.startY) > 6) {
        prev.moved = true;
      }

      if (pointers.size === 2) {
        const other = [...pointers.entries()].find(([id]) => id !== ev.pointerId)?.[1];
        if (other) {
          const before = Math.hypot(prev.x - other.x, prev.y - other.y);
          const after = Math.hypot(ev.clientX - other.x, ev.clientY - other.y);
          if (before > 1 && after > 1) {
            // Pinch-out (after > before) moves forward (+dFwdM) toward scene; pinch-in moves back.
            const dollyScale = Math.max(0.35, this._params.standingRadiusM * 0.9) * this._params.dragSensitivity;
            this.touchOrbit.addDollyDelta(Math.log(after / before) * dollyScale);
          }
        }
      } else {
        const w = Math.max(1, canvas.clientWidth || window.innerWidth);
        const h = Math.max(1, canvas.clientHeight || window.innerHeight);
        const activeMode =
          !prev.isTouch && (prev.button === 2 || ev.shiftKey) ? "look" : prev.dragMode;
        if (activeMode === "look") {
          this.touchOrbit.addLookDelta(dx / w, dy / h, null, nowMs());
        } else {
          this.touchOrbit.addPanDelta(dx / w, dy / h, null, nowMs());
        }
      }

      prev.x = ev.clientX;
      prev.y = ev.clientY;
    });

    const onUp = (ev) => {
      const info = pointers.get(ev.pointerId);
      pointers.delete(ev.pointerId);
      const t = nowMs();
      if (info && !info.moved && pointers.size === 0) {
        if (t - lastTapMs <= 320 && Math.hypot(ev.clientX - lastTapX, ev.clientY - lastTapY) <= 28) {
          if (this._sbsSingleTapTimer) {
            clearTimeout(this._sbsSingleTapTimer);
            this._sbsSingleTapTimer = null;
          }
          if (info.isTouch) {
            this.recenter();
          }
          lastTapMs = 0;
          return;
        } else {
          lastTapMs = t;
          lastTapX = ev.clientX;
          lastTapY = ev.clientY;
          if (this._displayMode === "stereo" && !this._hudHidden && !this._hudForceVisible) {
            if (this._sbsSingleTapTimer) clearTimeout(this._sbsSingleTapTimer);
            this._sbsSingleTapTimer = setTimeout(() => {
              this._sbsSingleTapTimer = null;
              if (this._displayMode !== "stereo") return;
              if (this._sbsHudVisible) this._hideSbsHud();
              else this._revealSbsHud(3000);
            }, 260);
          }
        }
      }
      if (pointers.size === 0) {
        this.coverageGuard.clearPull();
        this.touchOrbit.release(t);
      }
    };
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onUp);
    canvas.addEventListener("lostpointercapture", onUp);

    canvas.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        const t = nowMs();
        // Scroll up (deltaY < 0) moves forward (+dFwdM) into the semicircle; scroll down moves back.
        const stepM = -ev.deltaY * 0.0006 * this._params.dragSensitivity;
        this.touchOrbit.beginDrag(false, t);
        this.touchOrbit.addDollyDelta(stepM);
        this.touchOrbit.release(t + 100);
      },
      { passive: false },
    );
  }
}

function bootBrowserApp() {
  if (typeof document === "undefined") return;
  const canvas = document.getElementById("fourdgs-canvas");
  if (!canvas) return;
  const app = new FourDgsPlayerApp({
    canvas,
    statusEl: document.getElementById("spatial-v2-status"),
    progressWrap: document.getElementById("fourdgs-progress"),
    progressFill: document.getElementById("fourdgs-progress-fill"),
    vrDivider: document.getElementById("fourdgs-vr-divider"),
    btnMono: document.getElementById("btn-mode-mono"),
    btnStereo: document.getElementById("btn-mode-stereo"),
    btnRecenter: document.getElementById("btn-recenter"),
    btnServerSettings: document.getElementById("btn-server-settings"),
    serverModal: document.getElementById("fourdgs-server-modal"),
    serverUrlInput: document.getElementById("server-url-input"),
    serverConnStatus: document.getElementById("server-conn-status"),
    serverOtaStatus: document.getElementById("server-ota-status"),
    btnServerSave: document.getElementById("btn-server-save"),
    btnServerCheckOta: document.getElementById("btn-server-check-ota"),
    btnServerClose: document.getElementById("btn-server-close"),
    btnSelfCheck: document.getElementById("btn-selfcheck-top"),
    btnDebug: document.getElementById("btn-debug-toggle"),
    scenePickerRoot: document.getElementById("scene-picker-root"),
    scenePickerBtn: document.getElementById("scene-picker-btn"),
    scenePickerBtnLabel: document.getElementById("scene-picker-btn-label"),
    scenePickerPanel: document.getElementById("scene-picker-panel"),
    hudSceneSelect: document.getElementById("hud-scene-select"),
    cornerBadge: document.getElementById("fourdgs-corner-badge"),
    stageBanner: document.getElementById("fourdgs-stage-banner"),
    stageTag: document.getElementById("fourdgs-stage-tag"),
    stageText: document.getElementById("fourdgs-stage-text"),
    btnStageBannerClose: document.getElementById("btn-stage-banner-close"),
    btnPlay: document.getElementById("btn-play-pause"),
    btnMute: document.getElementById("btn-mute"),
    seekBar: document.getElementById("fourdgs-seek"),
    timeLabel: document.getElementById("fourdgs-time"),
    sbsToast: document.getElementById("fourdgs-sbs-toast"),
    debugDrawer: document.getElementById("fourdgs-debug-drawer"),
  });
  window.__fourDgsApp = app;
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootBrowserApp, { once: true });
  } else {
    bootBrowserApp();
  }
}
