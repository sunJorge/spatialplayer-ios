/**
 * VR status notices (`public/spatial/micro6dof/vrStatusNotices.js`).
 *
 * Inside a headset nothing on the phone screen can be read, so two situations used to look like the player had
 * simply broken: the network stalls (the picture freezes) and the camera tracking degrades (dark room, lens covered,
 * plain wall: moving the head no longer moves the viewpoint). This watcher turns both into short notices on the VR
 * notice strip, with a recovery notice, rate-limited so they never nag.
 *
 * Also: the connection dropping / coming back (window offline/online events), which otherwise only shows up later as
 * an unexplained stall.
 *
 * Pure logic + one video listener set; the host passes accessors and a `notify(text, ms)` function.
 */

const HEALTHY_TRACKING = new Set(['tracking', 'normal', 'night_6dof']);

const LIMITED_TEXT = {
  insufficient_light: '环境太暗，暂时只跟随转头',
  insufficient_features: '镜头被挡或画面太单调，暂时只跟随转头',
  excessive_motion: '移动太快，稍停一下就恢复',
  relocalizing: '正在重新定位空间…',
  initializing: '正在初始化空间跟踪…',
};

export class VrStatusNotices {
  constructor({ video = null, getTracking = null, isActive = null, notify = null, trackingNotices = false } = {}) {
    this.video = video;
    this.getTracking = getTracking;
    this.isActive = isActive;
    this.notify = notify;
    // Keep tracking-degradation/recovery notices quiet by default so transient VIO blinks never spam text over video.
    this.trackingNotices = Boolean(trackingNotices);
    this.bufferDelayMs = 3500;
    this.bufferRepeatMs = 15000;
    this.trackDelayMs = 4500;
    this.trackRecoverMs = 1200;
    this.sameReasonGapMs = 30000;
    this._waitingSinceMs = -1;
    this._bufferNoticeAtMs = -1;
    this._limitedSinceMs = -1;
    this._limitedReason = '';
    this._limitedShown = false;
    this._healthySinceMs = -1;
    this._lastReasonAtMs = new Map();
    this.log = [];
    this._waitingFlag = false;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('offline', () => {
        this._wasOffline = true;
        if (!this.isActive || this.isActive()) this._say(this._now(), 'offline', '网络已断开，已缓冲的部分会继续播放', 3200);
      });
      window.addEventListener('online', () => {
        if (this._wasOffline && (!this.isActive || this.isActive())) this._say(this._now(), 'online', '网络已恢复', 1600);
        this._wasOffline = false;
      });
    }
    if (video && typeof video.addEventListener === 'function') {
      // Events only raise a flag; update() timestamps it with its own clock.
      video.addEventListener('waiting', () => { this._waitingFlag = true; });
      video.addEventListener('stalled', () => { if (!video.paused) this._waitingFlag = true; });
      const clear = () => { this._waitingFlag = false; this._waitingSinceMs = -1; this._bufferNoticeAtMs = -1; };
      video.addEventListener('playing', clear);
      video.addEventListener('canplaythrough', clear);
      video.addEventListener('seeked', clear);
      video.addEventListener('pause', clear);
      video.addEventListener('emptied', clear);
    }
  }

  _now() {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  _say(nowMs, kind, text, ms) {
    this.log.push({ t: Math.round(nowMs), kind, text });
    if (this.log.length > 50) this.log.shift();
    if (this.notify) this.notify(text, ms);
  }

  /** Call once per rendered frame. `opts.videoDriven` = the HTML video is what plays (not a native/3DGS surface). */
  update(nowMs, opts = {}) {
    const active = this.isActive ? this.isActive() : true;
    if (!active) {
      this._limitedSinceMs = -1;
      this._limitedShown = false;
      return;
    }

    // Buffering: the picture froze because the network fell behind.
    const v = this.video;
    if (this._waitingFlag && this._waitingSinceMs < 0) this._waitingSinceMs = nowMs;
    if (opts.videoDriven !== false && v && this._waitingSinceMs >= 0 && !v.paused) {
      const waited = nowMs - this._waitingSinceMs;
      if (waited >= this.bufferDelayMs && (this._bufferNoticeAtMs < 0 || nowMs - this._bufferNoticeAtMs >= this.bufferRepeatMs)) {
        this._bufferNoticeAtMs = nowMs;
        this._say(nowMs, 'buffering', '网络缓冲中…', 2600);
      }
    }

    // Tracking quality notices are opt-in (`trackingNotices: true`) to avoid distracting popups during 6DoF viewing.
    if (!this.trackingNotices) {
      this._limitedSinceMs = -1;
      this._limitedShown = false;
      return;
    }
    const tr = this.getTracking ? this.getTracking() : null;
    if (!tr || tr.source !== 'native' || tr.mode === 'imu_3dof') {
      this._limitedSinceMs = -1;
      this._limitedShown = false;
      return;
    }
    const st = String(tr.state || '').toLowerCase();
    const reason = String(tr.reason || 'none').toLowerCase();
    const healthy = HEALTHY_TRACKING.has(st) && (reason === 'none' || reason === 'ok' || reason === '');
    if (!healthy) {
      this._healthySinceMs = -1;
      if (this._limitedSinceMs < 0) {
        this._limitedSinceMs = nowMs;
        this._limitedReason = reason !== 'none' ? reason : st;
      }
      if (!this._limitedShown && nowMs - this._limitedSinceMs >= this.trackDelayMs) {
        const key = this._limitedReason || 'limited';
        const last = this._lastReasonAtMs.get(key) ?? -Infinity;
        if (nowMs - last >= this.sameReasonGapMs) {
          this._lastReasonAtMs.set(key, nowMs);
          this._say(nowMs, 'tracking_limited', LIMITED_TEXT[key] || '空间跟踪受限，暂时只跟随转头', 3000);
        }
        this._limitedShown = true;
      }
      return;
    }
    if (this._limitedSinceMs >= 0) {
      if (this._healthySinceMs < 0) this._healthySinceMs = nowMs;
      if (nowMs - this._healthySinceMs >= this.trackRecoverMs) {
        if (this._limitedShown) this._say(nowMs, 'tracking_recovered', '空间跟踪已恢复', 1600);
        this._limitedSinceMs = -1;
        this._limitedShown = false;
        this._healthySinceMs = -1;
      }
    }
  }

  getState() {
    return { waiting: this._waitingSinceMs >= 0, limited: this._limitedSinceMs >= 0, limitedShown: this._limitedShown, log: this.log.slice(-10) };
  }
}
