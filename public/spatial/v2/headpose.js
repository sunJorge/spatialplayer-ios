/**
 * Spatial v2 Unified Head Pose Controller (`public/spatial/v2/headpose.js`).
 * Unifies `native` (ARKit TrueDepth face / ARKit-ARCore world / replay), `mediapipe`, `web`, and `mouse`.
 */

import {
  HARD_LIMIT_M, clamp, smoothstep01, softLimitAxisMeters, quatIdentity, quatCopy,
  quatNormalize, quatConjugate, quatMultiply, quatSlerp, quatRotateVec3, quatIntegrateOmega,
  remapDeviceVectorToLandscape, convertOpenCvPoseToRhYup, deviceOrientationToQuaternion,
  extractHorizontalYawRad
} from './poseMath.js';
import {
  computeScreenCenterEyeFromArKit, isHealthyTrackingState,
  resolveNativeArCapability, isNativeFaceSupported
} from './facePoseMath.js';
import { FaceLossTransitionController, stepWorldRecenterCarry, PoseLatencyTracker } from './oneEuroFilter.js';

export {
  softLimitAxisMeters, quatIdentity, quatCopy, quatNormalize, quatConjugate, quatMultiply,
  quatSlerp, quatRotateVec3, quatIntegrateOmega, remapDeviceVectorToLandscape,
  convertOpenCvPoseToRhYup, deviceOrientationToQuaternion
};

const DEG_TO_RAD = Math.PI / 180;
const DEFAULT_NECK_VEC = [0.0, 0.075, -0.08];

export class HeadPoseController {
  constructor(options = {}) {
    this._nowFn = typeof options.now === 'function'
      ? options.now : () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    this._plugin = options.plugin !== undefined ? options.plugin : globalThis?.Capacitor?.Plugins?.SpatialPose || null;
    this._window = options.eventTarget !== undefined ? options.eventTarget : globalThis?.window || null;
    this._customMediaPipeFactory = typeof options.mediaPipeFactory === 'function' ? options.mediaPipeFactory : null;
    this._serverUrlResolver = typeof options.serverUrlResolver === 'function' ? options.serverUrlResolver : null;
    this._predictionSec = clamp(Number(options.predictionMs ?? 35) / 1000, 0, 0.06);
    this._lossGraceMs = Number.isFinite(options.lossGraceMs) ? Number(options.lossGraceMs) : 200;
    this._fallbackTransitionMs = Number.isFinite(options.fallbackTransitionMs) ? Math.max(1, Number(options.fallbackTransitionMs)) : 300;
    this._stalePoseTimeoutMs = Number.isFinite(options.stalePoseTimeoutMs) ? Number(options.stalePoseTimeoutMs) : 250;
    this._slerpAlpha = clamp(Number(options.slerpAlpha ?? 0.08), 0.005, 1.0);
    this._leverArm = [Number(options.leverArmMeters?.[0] || 0), Number(options.leverArmMeters?.[1] || 0), Number(options.leverArmMeters?.[2] || 0)];
    this._neckVec = [0, 1, 2].map((i) => Number(options.neckVectorMeters?.[i] ?? DEFAULT_NECK_VEC[i]));

    this._defaultOneEuro = options.oneEuro !== false;
    this._faceOneEuroEnabled = this._defaultOneEuro;
    this._defaultNominalFaceDistanceM = Number.isFinite(options.nominalFaceDistanceM) ? Number(options.nominalFaceDistanceM) : NaN;
    this._nominalFaceDistanceM = this._defaultNominalFaceDistanceM;
    this._faceCtrl = new FaceLossTransitionController({
      minCutoff: options.oneEuroMinCutoff ?? 1.4, beta: options.oneEuroBeta ?? 28.0,
      dCutoff: options.oneEuroDCutoff ?? 1.0, oneEuro: this._defaultOneEuro,
      staleTimeoutMs: Number.isFinite(options.faceStaleTimeoutMs) ? Number(options.faceStaleTimeoutMs) : 200
    });
    this._faceCenterXY = [0, 0]; this._originFaceZ = 0.4;
    this._hasFaceZOrigin = false; this._lastRawFace = [0, 0, 0.4]; this._hasLastRawFace = false;
    this._latency = new PoseLatencyTracker(512);
    this._pendingPoseCameraHostMs = -1; this._pendingPoseUnrendered = false;

    this._source = 'mouse'; this._mode = 'idle'; this._trackingState = 'idle';
    this._coordinateSystem = 'world_rh_yup'; this._nativeStatus = null; this._started = false;
    this._poseSub = null; this._posePending = null;
    this._imuSub = null; this._imuPending = null; this._imuWanted = false; this._mpTracker = null;
    this._hasClockOffset = false; this._clockOffsetMs = 0;
    this._hasOrigin = false; this._originEyeWorld = [0, 0, 0]; this._qOriginYawInv = [0, 0, 0, 1];
    this._originNativeMs = -1; this._lastPoseElapsedMs = 0;
    this._hasWebOrigin = false; this._qWebOriginInv = [0, 0, 0, 1];
    this._hasOrientation = false; this._qFused = [0, 0, 0, 1]; this._qPredicted = [0, 0, 0, 1];
    this._omega = [0, 0, 0]; this._gyroBias = [0, 0, 0]; this._lastImuHostMs = -1;
    this._lastNativePoseHostMs = -1; this._nativeTrackingHealthy = false;
    this._poseRateWinStartMs = -1; this._poseRateWinCount = 0; this._jsPoseHz = 0;
    this._imuRateWinStartMs = -1; this._imuRateWinCount = 0; this._jsImuHz = 0;
    this._viewerPosRaw = [0, 0, 0]; this._lastTrustedPos = [0, 0, 0];
    this._qAnchorAtLoss = [0, 0, 0, 1]; this._lossStartMs = -1; this._wasDegraded = false;
    this._recoveryStartMs = -1; this._recoveryDelta = [0, 0, 0]; this._unclampedPos = [0, 0, 0];
    this._worldRecenterActive = false; this._worldRecenterCurrent = [0, 0, 0];
    this._outEye = { x: 0, y: 0, z: 0 }; this._outOfBounds = false;
    this._sPosA = [0, 0, 0]; this._sPosB = [0, 0, 0]; this._sPosC = [0, 0, 0];
    this._sQuatA = [0, 0, 0, 1]; this._sQuatB = [0, 0, 0, 1]; this._sQuatC = [0, 0, 0, 1];
  }

  getActiveSource() { return this._source; }
  getTrackingState() { return this._trackingState; }
  getNativeStatus() { return this._nativeStatus; }
  isOutOfBounds() { return this._outOfBounds; }
  getLatencyStats() { return this._latency.getStats(); }
  setLeverArm(v) { this._leverArm[0] = Number(v?.[0] || 0); this._leverArm[1] = Number(v?.[1] || 0); this._leverArm[2] = Number(v?.[2] || 0); }
  resetFaceOrigin() { this._faceCenterXY[0] = 0; this._faceCenterXY[1] = 0; this._hasFaceZOrigin = false; this._hasLastRawFace = false; }

  markPoseRendered(renderNowMs = this._nowFn()) {
    if (!this._pendingPoseUnrendered) return null;
    this._pendingPoseUnrendered = false;
    const lat = Math.max(0, Number(renderNowMs) - this._pendingPoseCameraHostMs);
    this._latency.record(lat);
    return lat;
  }

  recenterToCurrentFace() {
    if (this._hasLastRawFace) {
      this._faceCenterXY[0] = this._lastRawFace[0]; this._faceCenterXY[1] = this._lastRawFace[1];
      this._originFaceZ = this._lastRawFace[2]; this._hasFaceZOrigin = true;
    }
    this._faceCtrl.reset();
    this._outEye.x = 0; this._outEye.y = 0; this._outEye.z = 0; this._outOfBounds = false;
  }

  recenter() {
    if (this._mode === 'face' && this._hasLastRawFace) this.recenterToCurrentFace();
    else if (this._mode === 'face') { this.resetFaceOrigin(); this._faceCtrl.reset(); }
    this._hasOrigin = false; this._hasWebOrigin = false;
    this._originNativeMs = -1; this._lastPoseElapsedMs = 0;
    this._lossStartMs = -1; this._wasDegraded = false; this._recoveryStartMs = -1;
    this._worldRecenterActive = false; this._worldRecenterCurrent.fill(0);
    this._lastTrustedPos.fill(0); this._viewerPosRaw.fill(0);
    this._unclampedPos.fill(0); this._recoveryDelta.fill(0);
    this._outEye.x = 0; this._outEye.y = 0; this._outEye.z = 0; this._outOfBounds = false;
  }

  _shouldListenImu() {
    if (!this._started) return false;
    return this._mode === 'face' ? this._source === 'web' : !(this._nativeTrackingHealthy && this._mode === 'world');
  }

  _bindPluginSub(subKey, pendKey, evName, fn, keepFn) {
    if (!this._started || typeof this._plugin?.addListener !== 'function') return null;
    if (this[subKey] || this[pendKey]) return this[pendKey];
    const p = Promise.resolve(this._plugin.addListener(evName, fn))
      .then(async (sub) => {
        this[pendKey] = null;
        if (!sub) return;
        if (!keepFn()) { try { await sub.remove?.(); } catch (_) {} return; }
        this[subKey] = sub;
      })
      .catch(() => { this[pendKey] = null; });
    this[pendKey] = p;
    return p;
  }

  _ensurePoseListener() {
    return this._bindPluginSub('_poseSub', '_posePending', 'pose', (ev) => this.ingestNativePose(ev), () => this._started);
  }

  _ensureImuListener() {
    this._imuWanted = true;
    return this._bindPluginSub('_imuSub', '_imuPending', 'imu', (ev) => this.ingestNativeImu(ev), () => this._imuWanted && this._shouldListenImu());
  }

  _releaseImuListener() {
    this._imuWanted = false; this._omega.fill(0);
    this._lastImuHostMs = -1; this._imuRateWinStartMs = -1; this._imuRateWinCount = 0; this._jsImuHz = 0;
    const sub = this._imuSub; this._imuSub = null;
    if (sub?.remove) { try { const r = sub.remove(); if (r?.catch) r.catch(() => {}); } catch (_) {} }
  }

  async _stopMediaPipeTracker() {
    const t = this._mpTracker; this._mpTracker = null;
    if (t?.stop) { try { await t.stop(); } catch (_) {} }
  }

  async _startMediaPipeFallback(options = {}) {
    await this._stopMediaPipeTracker();
    try {
      const trackerOpts = {
        now: this._nowFn,
        serverUrl: options.serverUrl || (this._serverUrlResolver ? this._serverUrlResolver() : ''),
        onPose: (ev) => this.ingestNativePose(ev)
      };
      const tracker = this._customMediaPipeFactory
        ? await this._customMediaPipeFactory(trackerOpts)
        : new (await import('./mediaPipeFacePose.js')).MediaPipeFacePoseTracker(trackerOpts);
      if (!this._started || this._mode !== 'face') { await tracker.stop?.(); return false; }
      await tracker.start();
      if (!this._started || this._mode !== 'face') { await tracker.stop?.(); return false; }
      this._mpTracker = tracker; this._source = 'mediapipe'; this._trackingState = 'initializing';
      this._coordinateSystem = 'screen_center'; this._releaseImuListener();
      return true;
    } catch (_) {
      this._mpTracker = null;
      this._source = this._plugin && this._window ? 'web' : 'mouse';
      this._trackingState = 'face_fallback_gyro';
      if (this._plugin) await this._ensureImuListener();
      this._attachWebOrientationListeners();
      return false;
    }
  }

  async refreshNativeStatus() {
    if (typeof this._plugin?.getStatus === 'function') {
      try { const s = await this._plugin.getStatus(); if (s && typeof s === 'object') this._nativeStatus = s; } catch (_) {}
    }
    return this._nativeStatus;
  }

  async exportRecording(options = {}) {
    if (typeof this._plugin?.exportRecording !== 'function') throw new Error('SpatialPose.exportRecording is not available');
    return this._plugin.exportRecording(options);
  }

  async start(options = {}) {
    const mode = options.mode || 'world';
    if (this._started) {
      await this._stopMediaPipeTracker();
      if (typeof this._plugin?.stop === 'function') { try { await this._plugin.stop(); } catch (_) {} }
      this._hasClockOffset = false;
      this._nativeTrackingHealthy = false; this._hasLastRawFace = false;
      this.recenter();
    }
    this._started = true; this._mode = mode;
    this._faceOneEuroEnabled = options.oneEuro !== undefined ? Boolean(options.oneEuro) : this._defaultOneEuro;
    this._nominalFaceDistanceM = Number.isFinite(options.nominalFaceDistanceM) ? Number(options.nominalFaceDistanceM) : this._defaultNominalFaceDistanceM;
    this._faceCtrl.setFilterEnabled(this._faceOneEuroEnabled); this._faceCtrl.reset();
    this.resetFaceOrigin(); this._latency.reset(); this._pendingPoseUnrendered = false;
    this._coordinateSystem = mode === 'face' ? 'screen_center' : 'world_rh_yup';
    this._detachWebOrientationListeners();

    if (typeof this._plugin?.getStatus === 'function') {
      try {
        const status = await this._plugin.getStatus();
        this._nativeStatus = status || null;
        await this._ensurePoseListener();
        if (this._shouldListenImu()) await this._ensureImuListener(); else this._releaseImuListener();
        if (typeof this._plugin.start === 'function') {
          const startArgs = { mode };
          for (const k of ['poses', 'url', 'record', 'holdFinal', 'loop', 'useHardwareImu']) {
            if (options[k] !== undefined) startArgs[k] = options[k];
          }
          const startRes = await this._plugin.start(startArgs);
          if (startRes && typeof startRes === 'object') this._nativeStatus = { ...this._nativeStatus, ...startRes };
        }
        if (mode === 'face') {
          if (isNativeFaceSupported(this._nativeStatus)) {
            this._source = 'native'; this._trackingState = String(this._nativeStatus?.trackingState || 'initializing');
            this._releaseImuListener();
            return this.getStatusSummary();
          }
          if (typeof this._plugin.stop === 'function') { try { await this._plugin.stop(); } catch (_) {} }
          await this._startMediaPipeFallback(options);
          return this.getStatusSummary();
        }
        const cap = resolveNativeArCapability(this._nativeStatus || status);
        if (mode === 'replay' || (cap.supported && cap.installed)) {
          this._source = 'native'; this._trackingState = String(this._nativeStatus?.trackingState || 'initializing');
        } else {
          this._source = 'web';
          this._trackingState = this._nativeStatus?.platform === 'ios' ? 'arkit_unavailable_gyro_fallback' : 'arcore_unavailable_gyro_fallback';
          if (mode !== 'replay') this._attachWebOrientationListeners();
        }
      } catch (err) {
        if (mode === 'face') {
          this._nativeStatus = { faceSupported: false, error: String(err?.message || err) };
          await this._startMediaPipeFallback(options);
          return this.getStatusSummary();
        }
        this._nativeStatus = { arSupported: false, arcoreSupported: false, arkitSupported: false, error: String(err?.message || err) };
        this._source = this._window ? 'web' : 'mouse'; this._trackingState = 'plugin_error_gyro_fallback';
        if (mode !== 'replay') this._attachWebOrientationListeners();
      }
    } else if (mode === 'face') {
      const isMob = /Android|iPhone|iPad|iPod/i.test(globalThis?.navigator?.userAgent || '');
      if (this._customMediaPipeFactory || options.allowDesktopWebcam || isMob) await this._startMediaPipeFallback(options);
      else { this._source = 'mouse'; this._trackingState = 'idle'; this._attachWebOrientationListeners(); }
    } else if (mode !== 'replay') {
      this._attachWebOrientationListeners();
    }
    return this.getStatusSummary();
  }

  async stop() {
    this._started = false; this._mode = 'idle'; this._imuWanted = false; this._worldRecenterActive = false;
    await this._stopMediaPipeTracker();
    if (this._posePending) { try { await this._posePending; } catch (_) {} }
    if (this._imuPending) { try { await this._imuPending; } catch (_) {} }
    const subs = [this._poseSub, this._imuSub]; this._poseSub = null; this._imuSub = null;
    for (const sub of subs) { try { await sub?.remove?.(); } catch (_) {} }
    this._detachWebOrientationListeners();
    if (typeof this._plugin?.stop === 'function') { try { await this._plugin.stop(); } catch (_) {} }
    this._source = 'mouse'; this._trackingState = 'stopped';
  }

  getStatusSummary() {
    const ns = this._nativeStatus || {};
    return {
      source: this._source, mode: this._mode, coordinateSystem: this._coordinateSystem, trackingState: this._trackingState,
      poseHz: Number((Number(ns.poseHz) || this._jsPoseHz || 0).toFixed(2)),
      imuHz: Number((Number(ns.imuHz) || this._jsImuHz || 0).toFixed(2)),
      jsPoseHz: Number(this._jsPoseHz.toFixed(2)), jsImuHz: Number(this._jsImuHz.toFixed(2)),
      poseElapsedMs: Number(this._lastPoseElapsedMs.toFixed(2)), poseLatencyMs: this._latency.getStats(),
      nativeStatus: this._nativeStatus, eyePose: { x: this._outEye.x, y: this._outEye.y, z: this._outEye.z }, outOfBounds: this._outOfBounds
    };
  }

  _resolveHostTimeMs(nativeTMs) {
    const now = this._nowFn();
    if (!Number.isFinite(nativeTMs)) return now;
    const off = now - nativeTMs;
    if (!this._hasClockOffset) { this._clockOffsetMs = off; this._hasClockOffset = true; }
    else this._clockOffsetMs += 0.05 * (off - this._clockOffsetMs);
    return nativeTMs + this._clockOffsetMs;
  }

  ingestNativeImu(ev) {
    if (!ev || (this._source === 'native' && this._nativeTrackingHealthy && this._mode === 'world')) return;
    if (this._mode === 'face' && (this._source === 'native' || this._source === 'mediapipe')) return;
    if (Array.isArray(ev.samples) && ev.samples.length > 0) {
      for (let i = 0; i < ev.samples.length; i++) {
        const s = ev.samples[i];
        if (Array.isArray(s) && s.length >= 4) this._ingestSingleImu(s[0], s[1], s[2], s[3], null, NaN);
      }
      return;
    }
    const arr = ev.omega || ev.rotationRate;
    if (!Array.isArray(arr) || arr.length < 3) return;
    this._ingestSingleImu(Number(ev.t), Number(arr[0]) || 0, Number(arr[1]) || 0, Number(arr[2]) || 0, ev.coordinateSystem, Number(ev.rawScreenRotationDeg));
  }

  _ingestSingleImu(rawT, wx, wy, wz, coordinateSystem, rawRotDeg) {
    if (coordinateSystem === 'portrait_rh_yup' || Number.isFinite(rawRotDeg)) {
      remapDeviceVectorToLandscape(this._sPosA, wx, wy, wz, Number.isFinite(rawRotDeg) ? rawRotDeg : 90);
      wx = this._sPosA[0]; wy = this._sPosA[1]; wz = this._sPosA[2];
    }
    const sampleHostMs = this._resolveHostTimeMs(rawT);
    if (this._imuRateWinStartMs < 0) { this._imuRateWinStartMs = sampleHostMs; this._imuRateWinCount = 0; }
    else if (sampleHostMs - this._imuRateWinStartMs >= 500) {
      this._jsImuHz = ((this._imuRateWinCount + 1) * 1000) / (sampleHostMs - this._imuRateWinStartMs);
      this._imuRateWinStartMs = sampleHostMs; this._imuRateWinCount = 0;
    } else this._imuRateWinCount += 1;

    const rawMag = Math.hypot(wx, wy, wz);
    if (rawMag <= 0.012) {
      this._gyroBias[0] += 0.02 * (wx - this._gyroBias[0]);
      this._gyroBias[1] += 0.02 * (wy - this._gyroBias[1]);
      this._gyroBias[2] += 0.02 * (wz - this._gyroBias[2]);
    }
    let cx = wx - this._gyroBias[0], cy = wy - this._gyroBias[1], cz = wz - this._gyroBias[2];
    if (rawMag <= 0.012 && Math.hypot(cx, cy, cz) <= 0.005) { cx = 0; cy = 0; cz = 0; }
    const rawDtSec = this._lastImuHostMs >= 0 ? (sampleHostMs - this._lastImuHostMs) / 1000 : -1;
    this._omega[0] = cx; this._omega[1] = cy; this._omega[2] = cz;
    if (rawDtSec > 0 && rawDtSec <= 0.05 && this._hasOrientation) quatIntegrateOmega(this._qFused, this._qFused, this._omega, rawDtSec, this._sQuatA);
    else if (!this._hasOrientation) { quatIdentity(this._qFused); this._hasOrientation = true; }
    this._lastImuHostMs = sampleHostMs;
    if (this._source === 'mouse') { this._source = 'web'; this._trackingState = 'imu_gyro'; }
  }

  ingestNativePose(ev) {
    if (!ev) return;
    const jsReceiveMs = this._nowFn(), rawNativeMs = Number(ev.t), hostMs = this._resolveHostTimeMs(rawNativeMs);
    const rawCamMs = Number(ev.cameraTimestampMs);
    const nativeDelayMs = Number.isFinite(rawNativeMs) && Number.isFinite(rawCamMs) ? Math.max(0, rawNativeMs - rawCamMs) : 0;
    this._pendingPoseCameraHostMs = this._source === 'mediapipe' && Number.isFinite(rawCamMs) ? rawCamMs : jsReceiveMs - nativeDelayMs;
    this._pendingPoseUnrendered = true;

    if (this._poseRateWinStartMs < 0) { this._poseRateWinStartMs = hostMs; this._poseRateWinCount = 0; }
    else if (hostMs - this._poseRateWinStartMs >= 500) {
      this._jsPoseHz = ((this._poseRateWinCount + 1) * 1000) / (hostMs - this._poseRateWinStartMs);
      this._poseRateWinStartMs = hostMs; this._poseRateWinCount = 0;
    } else this._poseRateWinCount += 1;

    const rawState = String(ev.trackingState || 'unknown');
    this._trackingState = rawState;
    if (this._source === 'mouse') this._source = 'native';
    if (ev.coordinateSystem) this._coordinateSystem = String(ev.coordinateSystem);

    if (this._mode === 'face' || ev.coordinateSystem === 'screen_center') {
      this._coordinateSystem = ev.coordinateSystem || 'screen_center';
      if (rawState === 'face_unsupported' && this._source === 'native') { this._startMediaPipeFallback().catch(() => {}); return; }
      if (!isHealthyTrackingState(rawState)) { this._nativeTrackingHealthy = false; this._faceCtrl.ingestLoss(hostMs); return; }
      let pos = ev.position;
      if ((!Array.isArray(pos) || pos.length < 3) && Array.isArray(ev.cameraTransform) && Array.isArray(ev.faceTransform)) {
        pos = computeScreenCenterEyeFromArKit(ev);
      }
      if (!Array.isArray(pos) || pos.length < 3) return;
      const px = Number(pos[0]) || 0, py = Number(pos[1]) || 0, pz = Number(pos[2]) || 0;
      this._lastRawFace[0] = px; this._lastRawFace[1] = py; this._lastRawFace[2] = pz; this._hasLastRawFace = true;
      if (!this._hasFaceZOrigin) {
        this._originFaceZ = Number.isFinite(this._nominalFaceDistanceM) ? this._nominalFaceDistanceM : pz;
        this._hasFaceZOrigin = true; this._originNativeMs = Number.isFinite(rawNativeMs) ? rawNativeMs : hostMs;
      }
      this._lastPoseElapsedMs = Math.max(0, (Number.isFinite(rawNativeMs) ? rawNativeMs : hostMs) - this._originNativeMs);
      this._sPosA[0] = px - this._faceCenterXY[0]; this._sPosA[1] = py - this._faceCenterXY[1]; this._sPosA[2] = pz - this._originFaceZ;
      this._faceCtrl.ingestTrackingSample(this._sPosA, hostMs);
      this._nativeTrackingHealthy = true; this._lastNativePoseHostMs = hostMs;
      return;
    }

    if (!isHealthyTrackingState(rawState)) {
      const wasHealthy = this._nativeTrackingHealthy;
      if (wasHealthy || this._lossStartMs < 0) {
        this._nativeTrackingHealthy = false;
        if (wasHealthy) this._lastImuHostMs = hostMs;
        if (this._lossStartMs < 0) { this._lossStartMs = hostMs; quatCopy(this._qAnchorAtLoss, this._qFused); }
      }
      const reason = String(ev.trackingFailureReason || '');
      if ((reason === 'insufficient_features' || reason === 'initializing') && Math.hypot(this._lastTrustedPos[0], this._lastTrustedPos[1], this._lastTrustedPos[2]) > HARD_LIMIT_M) {
        this._hasOrigin = false; this._lastTrustedPos.fill(0);
      }
      if (this._mode === 'world' && this._nativeStatus?.platform === 'ios' && rawState === 'limited' && Array.isArray(ev.orientation) && ev.orientation.length >= 4 && Number(ev.poseHz) >= 45) {
        this._sQuatA[0] = Number(ev.orientation[0]) || 0; this._sQuatA[1] = Number(ev.orientation[1]) || 0;
        this._sQuatA[2] = Number(ev.orientation[2]) || 0; this._sQuatA[3] = Number(ev.orientation[3] ?? 1);
        quatNormalize(this._sQuatA, this._sQuatA); quatMultiply(this._sQuatB, this._qOriginYawInv, this._sQuatA);
        quatNormalize(this._qFused, this._sQuatB);
        this._hasOrientation = true; this._lastNativePoseHostMs = hostMs; this._releaseImuListener();
        return;
      }
      this._ensureImuListener();
      return;
    }

    const pos = ev.position, ori = ev.orientation;
    if (!Array.isArray(pos) || pos.length < 3 || !Array.isArray(ori) || ori.length < 4) return;
    this._sPosA[0] = Number(pos[0]) || 0; this._sPosA[1] = Number(pos[1]) || 0; this._sPosA[2] = Number(pos[2]) || 0;
    this._sQuatA[0] = Number(ori[0]) || 0; this._sQuatA[1] = Number(ori[1]) || 0;
    this._sQuatA[2] = Number(ori[2]) || 0; this._sQuatA[3] = Number(ori[3] ?? 1);
    quatNormalize(this._sQuatA, this._sQuatA);

    if (ev.coordinateSystem === 'opencv') convertOpenCvPoseToRhYup(this._sPosA, this._sQuatA, this._sPosA, this._sQuatA);
    else if (ev.coordinateSystem === 'portrait_rh_yup') {
      const rotDeg = Number.isFinite(ev.rawScreenRotationDeg) ? ev.rawScreenRotationDeg : 90;
      remapDeviceVectorToLandscape(this._sPosA, this._sPosA[0], this._sPosA[1], this._sPosA[2], rotDeg);
      const hs = -0.5 * rotDeg * DEG_TO_RAD;
      this._sQuatB[0] = 0; this._sQuatB[1] = 0; this._sQuatB[2] = Math.sin(hs); this._sQuatB[3] = Math.cos(hs);
      quatMultiply(this._sQuatC, this._sQuatA, this._sQuatB); quatNormalize(this._sQuatA, this._sQuatC);
    }

    quatRotateVec3(this._sPosB, this._sQuatA, this._leverArm);
    const eyeWorldX = this._sPosA[0] + this._sPosB[0], eyeWorldY = this._sPosA[1] + this._sPosB[1], eyeWorldZ = this._sPosA[2] + this._sPosB[2];

    if (!this._hasOrigin) {
      this._originEyeWorld[0] = eyeWorldX; this._originEyeWorld[1] = eyeWorldY; this._originEyeWorld[2] = eyeWorldZ;
      const yaw0 = extractHorizontalYawRad(this._sQuatA);
      this._qOriginYawInv[0] = 0; this._qOriginYawInv[1] = Math.sin(-0.5 * yaw0);
      this._qOriginYawInv[2] = 0; this._qOriginYawInv[3] = Math.cos(-0.5 * yaw0);
      this._originNativeMs = Number.isFinite(rawNativeMs) ? rawNativeMs : hostMs;
      this._hasOrigin = true;
    }
    this._lastPoseElapsedMs = Math.max(0, (Number.isFinite(rawNativeMs) ? rawNativeMs : hostMs) - this._originNativeMs);

    this._sPosC[0] = eyeWorldX - this._originEyeWorld[0];
    this._sPosC[1] = eyeWorldY - this._originEyeWorld[1];
    this._sPosC[2] = eyeWorldZ - this._originEyeWorld[2];
    quatRotateVec3(this._viewerPosRaw, this._qOriginYawInv, this._sPosC);
    if (this._mode === 'world' && Math.hypot(this._viewerPosRaw[0], this._viewerPosRaw[1], this._viewerPosRaw[2]) > 0.25) {
      this._originEyeWorld[0] = eyeWorldX; this._originEyeWorld[1] = eyeWorldY; this._originEyeWorld[2] = eyeWorldZ;
      this._viewerPosRaw[0] = 0; this._viewerPosRaw[1] = 0; this._viewerPosRaw[2] = 0;
      if (this._nativeTrackingHealthy) {
        this._worldRecenterActive = true;
        this._worldRecenterCurrent[0] = this._outEye.x; this._worldRecenterCurrent[1] = this._outEye.y; this._worldRecenterCurrent[2] = this._outEye.z;
      }
    }
    quatMultiply(this._sQuatB, this._qOriginYawInv, this._sQuatA);
    quatNormalize(this._sQuatB, this._sQuatB);

    if (!this._hasOrientation) { quatCopy(this._qFused, this._sQuatB); this._hasOrientation = true; }
    else quatSlerp(this._qFused, this._qFused, this._sQuatB, this._slerpAlpha);

    if (!this._nativeTrackingHealthy && this._wasDegraded) {
      this._recoveryStartMs = hostMs;
      this._recoveryDelta[0] = this._unclampedPos[0] - this._viewerPosRaw[0];
      this._recoveryDelta[1] = this._unclampedPos[1] - this._viewerPosRaw[1];
      this._recoveryDelta[2] = this._unclampedPos[2] - this._viewerPosRaw[2];
      this._wasDegraded = false;
    }
    this._nativeTrackingHealthy = true;
    if (this._mode === 'world') this._releaseImuListener();
    this._lossStartMs = -1; this._lastNativePoseHostMs = hostMs;
    this._lastTrustedPos[0] = this._viewerPosRaw[0]; this._lastTrustedPos[1] = this._viewerPosRaw[1]; this._lastTrustedPos[2] = this._viewerPosRaw[2];
  }

  ingestDeviceOrientation(ev) {
    if (this._source === 'native' || this._source === 'mediapipe' || !ev || ev.alpha === null || ev.beta === null || ev.gamma === null) return;
    if (!Number.isFinite(Number(ev.alpha)) && !Number.isFinite(Number(ev.beta)) && !Number.isFinite(Number(ev.gamma))) return;
    const screenAngle = Number.isFinite(ev.screenRotationDeg)
      ? Number(ev.screenRotationDeg) : Number(this._window?.screen?.orientation?.angle ?? this._window?.orientation ?? 90);
    deviceOrientationToQuaternion(this._sQuatA, ev.alpha, ev.beta, ev.gamma, screenAngle);
    const isFirstWebSample = !this._hasWebOrigin;
    if (isFirstWebSample) {
      const yaw0 = extractHorizontalYawRad(this._sQuatA);
      this._qWebOriginInv[0] = 0; this._qWebOriginInv[1] = Math.sin(-0.5 * yaw0);
      this._qWebOriginInv[2] = 0; this._qWebOriginInv[3] = Math.cos(-0.5 * yaw0);
      this._hasWebOrigin = true;
    }
    quatMultiply(this._sQuatB, this._qWebOriginInv, this._sQuatA);
    quatNormalize(this._sQuatB, this._sQuatB);
    if (!this._hasOrientation || (isFirstWebSample && !this._nativeTrackingHealthy)) {
      quatCopy(this._qFused, this._sQuatB); this._hasOrientation = true;
      if (this._lossStartMs >= 0) quatCopy(this._qAnchorAtLoss, this._sQuatB);
    } else quatSlerp(this._qFused, this._qFused, this._sQuatB, 0.15);
    if (this._source === 'mouse') { this._source = 'web'; this._trackingState = 'deviceorientation'; }
  }

  _attachWebOrientationListeners() {
    if (!this._window || typeof this._window.addEventListener !== 'function' || this._onDomDeviceOrientation) return;
    this._onDomDeviceOrientation = (ev) => this.ingestDeviceOrientation(ev);
    this._window.addEventListener('deviceorientation', this._onDomDeviceOrientation);
  }

  _detachWebOrientationListeners() {
    if (!this._window || !this._onDomDeviceOrientation) return;
    this._window.removeEventListener('deviceorientation', this._onDomDeviceOrientation);
    this._onDomDeviceOrientation = null;
  }

  update(nowMs = this._nowFn()) {
    if (this._source === 'mouse') return null;
    if (this._mode === 'face' && (this._source === 'native' || this._source === 'mediapipe')) {
      const fp = this._faceCtrl.update(nowMs);
      if (this._nativeTrackingHealthy && this._faceCtrl.isLost()) {
        this._nativeTrackingHealthy = false; this._trackingState = 'face_lost';
      }
      const ux = fp[0], uy = fp[1], uz = fp[2];
      this._unclampedPos[0] = ux; this._unclampedPos[1] = uy; this._unclampedPos[2] = uz;
      this._outOfBounds = Math.abs(ux) > HARD_LIMIT_M || Math.abs(uy) > HARD_LIMIT_M || Math.abs(uz) > HARD_LIMIT_M;
      this._outEye.x = softLimitAxisMeters(ux); this._outEye.y = softLimitAxisMeters(uy); this._outEye.z = softLimitAxisMeters(uz);
      return this._outEye;
    }

    const imuAgeSec = this._lastImuHostMs >= 0 ? (nowMs - this._lastImuHostMs) / 1000 : 999;
    quatIntegrateOmega(this._qPredicted, this._qFused, this._omega, imuAgeSec <= 0.1 ? this._predictionSec : 0, this._sQuatA);

    if (this._source === 'native') {
      if (this._nativeTrackingHealthy && this._lastNativePoseHostMs >= 0 && nowMs - this._lastNativePoseHostMs > this._stalePoseTimeoutMs) {
        this._nativeTrackingHealthy = false; this._trackingState = 'paused';
        this._lossStartMs = this._lastNativePoseHostMs + this._stalePoseTimeoutMs;
        quatCopy(this._qAnchorAtLoss, this._qPredicted); this._ensureImuListener();
      }
      if (this._nativeTrackingHealthy) {
        let rx = this._viewerPosRaw[0], ry = this._viewerPosRaw[1], rz = this._viewerPosRaw[2];
        if (this._recoveryStartMs >= 0) {
          const recElapsed = nowMs - this._recoveryStartMs;
          if (recElapsed < this._fallbackTransitionMs) {
            const keepW = 1 - smoothstep01(recElapsed / this._fallbackTransitionMs);
            rx += keepW * this._recoveryDelta[0]; ry += keepW * this._recoveryDelta[1]; rz += keepW * this._recoveryDelta[2];
          } else this._recoveryStartMs = -1;
        }
        this._unclampedPos[0] = rx; this._unclampedPos[1] = ry; this._unclampedPos[2] = rz;
      } else {
        if (!this._imuSub && !this._imuPending) this._ensureImuListener();
        if (this._lossStartMs < 0) { this._lossStartMs = nowMs; quatCopy(this._qAnchorAtLoss, this._qPredicted); }
        const lossElapsed = Math.max(0, nowMs - this._lossStartMs);
        quatConjugate(this._sQuatB, this._qAnchorAtLoss);
        quatMultiply(this._sQuatC, this._sQuatB, this._qPredicted);
        quatNormalize(this._sQuatC, this._sQuatC);
        quatRotateVec3(this._sPosA, this._sQuatC, this._neckVec);
        const neckDx = this._sPosA[0] - this._neckVec[0], neckDy = this._sPosA[1] - this._neckVec[1], neckDz = this._sPosA[2] - this._neckVec[2];
        let blend = 0;
        if (lossElapsed > this._lossGraceMs) {
          blend = smoothstep01((lossElapsed - this._lossGraceMs) / this._fallbackTransitionMs);
          this._wasDegraded = true;
        } else if (Math.hypot(neckDx, neckDy, neckDz) > 1e-5) this._wasDegraded = true;
        this._unclampedPos[0] = this._lastTrustedPos[0] + blend * neckDx;
        this._unclampedPos[1] = this._lastTrustedPos[1] + blend * neckDy;
        this._unclampedPos[2] = this._lastTrustedPos[2] + blend * neckDz;
      }
    } else {
      quatRotateVec3(this._sPosA, this._qPredicted, this._neckVec);
      this._unclampedPos[0] = this._sPosA[0] - this._neckVec[0];
      this._unclampedPos[1] = this._sPosA[1] - this._neckVec[1];
      this._unclampedPos[2] = this._sPosA[2] - this._neckVec[2];
    }

    const ux = this._unclampedPos[0], uy = this._unclampedPos[1], uz = this._unclampedPos[2];
    this._outOfBounds = Math.abs(ux) > HARD_LIMIT_M || Math.abs(uy) > HARD_LIMIT_M || Math.abs(uz) > HARD_LIMIT_M;
    const tx = softLimitAxisMeters(ux), ty = softLimitAxisMeters(uy), tz = softLimitAxisMeters(uz);
    if (this._worldRecenterActive) {
      this._worldRecenterActive = stepWorldRecenterCarry(this._worldRecenterCurrent, tx, ty, tz, 0.0045);
      this._outEye.x = this._worldRecenterCurrent[0]; this._outEye.y = this._worldRecenterCurrent[1]; this._outEye.z = this._worldRecenterCurrent[2];
    } else {
      this._outEye.x = tx; this._outEye.y = ty; this._outEye.z = tz;
    }
    return this._outEye;
  }
}
