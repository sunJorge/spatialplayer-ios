/**
 * Cross-Device Token-Bound Placement, 6DoF Pose, View Angle & Avatar Sync Client
 * (`micro6dof_token_sync/1`).
 *
 * Allows Phone (iOS / Android / Mobile Web) and Qiyu standalone headset connected
 * to the same server via the same `?k=<TOKEN>` link (or same LAN gateway) to
 * share clip+scene placement, 6DoF home coordinates, digital human states, and
 * active clip/scene focus seamlessly with LWW conflict resolution.
 */

export const TOKEN_SYNC_SCHEMA = 'micro6dof_token_sync/1';
export const TOKEN_SYNC_DEVICE_ID_KEY = 'micro6dof_token_sync_device_id_v1';
export const TOKEN_SYNC_ENABLED_KEY = 'micro6dof_token_sync_enabled_v1';
export const TOKEN_SYNC_FOLLOW_KEY = 'micro6dof_token_sync_follow_v1';

const DEFAULT_PULL_TIMEOUT_MS = 8000;
const DEFAULT_PUSH_TIMEOUT_MS = 10000;
const DEFAULT_DEBOUNCE_MS = 400;
const MAX_BACKOFF_MS = 15000;

function readPref(key) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage.getItem(key);
    }
  } catch (_) {}
  return null;
}

function writePref(key, value) {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (value === null || value === undefined || value === '') {
        window.localStorage.removeItem(key);
      } else {
        window.localStorage.setItem(key, String(value));
      }
    }
  } catch (_) {}
  try {
    if (typeof window !== 'undefined' && window.__QIYU_NATIVE__?.savePref) {
      window.__QIYU_NATIVE__.savePref(key, value === null || value === undefined ? '' : String(value));
    }
  } catch (_) {}
}

function generateDeviceId() {
  let suffix = '';
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(4);
      crypto.getRandomValues(bytes);
      suffix = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch (_) {}
  if (!suffix || suffix.length < 8) {
    suffix = (Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).replace(/[^a-z0-9]/g, '').slice(0, 8);
  }
  return `dev_${suffix.slice(0, 8).toLowerCase()}`;
}

function loadOrCreateDeviceId() {
  const saved = String(readPref(TOKEN_SYNC_DEVICE_ID_KEY) || '').trim();
  if (/^dev_[a-z0-9]{6,16}$/i.test(saved)) {
    return saved;
  }
  const fresh = generateDeviceId();
  writePref(TOKEN_SYNC_DEVICE_ID_KEY, fresh);
  return fresh;
}

function detectDeviceLabel(isQiyu = false) {
  if (isQiyu) return '奇遇头显';
  const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  const platform = typeof navigator !== 'undefined' ? String(navigator.platform || '') : '';
  const touchPts = typeof navigator !== 'undefined' ? Number(navigator.maxTouchPoints || 0) : 0;
  if (/iPhone|iPad|iPod/i.test(ua) || (platform === 'MacIntel' && touchPts > 1)) {
    return 'iPhone';
  }
  if (/Android/i.test(ua)) {
    return 'Android 手机';
  }
  return '桌面 Web';
}

function formatSyncTime(tsMs) {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
  try {
    const d = new Date(tsMs);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch (_) {
    return '';
  }
}

function normalizeRemoteResponse(json) {
  const root = (json && typeof json === 'object') ? json : {};
  const doc = (root.state && typeof root.state === 'object')
    ? root.state
    : ((root.data && typeof root.data === 'object') ? root.data : root);

  const revRaw = root.rev ?? doc.rev;
  const rev = Number.isFinite(Number(revRaw)) ? Number(revRaw) : 0;
  const bindingTag = String(root.bindingTag || doc.bindingTag || '').trim();
  const unchanged = Boolean(root.unchanged);
  const lastDeviceId = String(
    root.lastDeviceId || doc.lastDeviceId || doc.updatedByDeviceId || ''
  ).trim();
  const lastDeviceLabel = String(
    root.lastDeviceLabel || doc.lastDeviceLabel || doc.updatedByDeviceLabel || ''
  ).trim();
  const updatedAt = Number(root.updatedAt || doc.updatedAt || 0) || 0;

  const clipSceneTuning = (doc.clipSceneTuning && typeof doc.clipSceneTuning === 'object' && !Array.isArray(doc.clipSceneTuning))
    ? doc.clipSceneTuning
    : ((root.clipSceneTuning && typeof root.clipSceneTuning === 'object' && !Array.isArray(root.clipSceneTuning))
        ? root.clipSceneTuning
        : {});
  const avatars = (doc.avatars && typeof doc.avatars === 'object' && !Array.isArray(doc.avatars))
    ? doc.avatars
    : ((root.avatars && typeof root.avatars === 'object' && !Array.isArray(root.avatars))
        ? root.avatars
        : null);
  const active = (doc.active && typeof doc.active === 'object' && !Array.isArray(doc.active))
    ? doc.active
    : ((root.active && typeof root.active === 'object' && !Array.isArray(root.active))
        ? root.active
        : null);

  const hasTuning = Object.keys(clipSceneTuning).length > 0;
  const hasAvatars = Boolean(avatars && (Number(avatars.ts) > 0 || Array.isArray(avatars.instances)));
  const hasActive = Boolean(active && (active.clipId || active.envId || Number(active.focusSeq) > 0 || Number(active.ts) > 0));

  return {
    schema: String(root.schema || doc.schema || TOKEN_SYNC_SCHEMA),
    bindingTag,
    rev,
    unchanged,
    updatedAt,
    lastDeviceId,
    lastDeviceLabel,
    clipSceneTuning,
    avatars,
    active,
    hasData: hasTuning || hasAvatars || hasActive,
  };
}

export class TokenPoseSyncClient {
  constructor({
    isEnabledByEnv = () => true,
    isQiyu = false,
    resolveApiUrl = (p) => p,
    getFetchOptions = () => ({ credentials: 'same-origin' }),
    getLocalPayload = () => ({ clipSceneTuning: {}, avatars: null, active: null }),
    onRemoteState = null,
    onStatusChange = null,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    pullTimeoutMs = DEFAULT_PULL_TIMEOUT_MS,
    pushTimeoutMs = DEFAULT_PUSH_TIMEOUT_MS,
  } = {}) {
    this._isEnabledByEnv = typeof isEnabledByEnv === 'function' ? isEnabledByEnv : () => true;
    this._isQiyu = Boolean(isQiyu);
    this._resolveApiUrl = typeof resolveApiUrl === 'function' ? resolveApiUrl : (p) => p;
    this._getFetchOptions = typeof getFetchOptions === 'function' ? getFetchOptions : () => ({ credentials: 'same-origin' });
    this._getLocalPayload = typeof getLocalPayload === 'function' ? getLocalPayload : () => ({});
    this._onRemoteState = typeof onRemoteState === 'function' ? onRemoteState : null;
    this._onStatusChange = typeof onStatusChange === 'function' ? onStatusChange : null;

    this._debounceMs = Math.max(0, Number(debounceMs) || DEFAULT_DEBOUNCE_MS);
    this._pullTimeoutMs = Math.max(1500, Number(pullTimeoutMs) || DEFAULT_PULL_TIMEOUT_MS);
    this._pushTimeoutMs = Math.max(2000, Number(pushTimeoutMs) || DEFAULT_PUSH_TIMEOUT_MS);

    this.deviceId = loadOrCreateDeviceId();
    this.deviceLabel = detectDeviceLabel(this._isQiyu);

    const savedEnabled = readPref(TOKEN_SYNC_ENABLED_KEY);
    this._enabled = savedEnabled === '0' ? false : true;

    const savedFollow = readPref(TOKEN_SYNC_FOLLOW_KEY);
    this._followActive = savedFollow === '1'
      ? true
      : (savedFollow === '0' ? false : this._isQiyu);

    this._rev = 0;
    this._bindingTag = '';
    this._state = 'idle'; // 'idle' | 'syncing' | 'synced' | 'offline' | 'unsupported'
    this._lastDeviceId = '';
    this._lastDeviceLabel = '';
    this._lastSyncedAt = 0;
    this._lastError = '';
    this._unsupported = false;
    this._consecutiveErrors = 0;

    this._running = false;
    this._applyingRemote = false;
    this._hasCompletedInitialPull = false;
    this._pollTimer = 0;
    this._debounceTimer = 0;
    this._pendingDirty = null;
    this._inFlightPull = null;
    this._inFlightPush = null;

    this._boundOnVisibilityChange = () => this._handleVisibilityChange();
    this._boundOnOnline = () => this._handleOnline();
  }

  get enabled() {
    return this._enabled;
  }

  get followActive() {
    return this._followActive;
  }

  get rev() {
    return this._rev;
  }

  get bindingTag() {
    return this._bindingTag;
  }

  get applyingRemote() {
    return this._applyingRemote;
  }

  _isEnvAllowed() {
    try {
      return Boolean(this._isEnabledByEnv());
    } catch (_) {
      return false;
    }
  }

  _emitStatus() {
    if (!this._onStatusChange) return;
    try {
      this._onStatusChange(this.getStatus());
    } catch (_) {}
  }

  setEnabled(enabled) {
    const next = Boolean(enabled);
    if (this._enabled === next) return next;
    this._enabled = next;
    writePref(TOKEN_SYNC_ENABLED_KEY, next ? '1' : '0');
    if (!next) {
      this._clearPollTimer();
      this._clearDebounceTimer();
      this._pendingDirty = null;
      this._state = 'idle';
    } else if (this._running && this._isEnvAllowed()) {
      this._unsupported = false;
      this._consecutiveErrors = 0;
      this.pullNow({ forceFull: false, silent: true }).catch(() => {});
      this._scheduleNextPoll();
    }
    this._emitStatus();
    return next;
  }

  setFollowActive(follow) {
    const next = Boolean(follow);
    if (this._followActive === next) return next;
    this._followActive = next;
    writePref(TOKEN_SYNC_FOLLOW_KEY, next ? '1' : '0');
    this._emitStatus();
    return next;
  }

  getStatus() {
    let lastSyncText = '等待同步';
    if (!this._enabled) {
      lastSyncText = '已关闭';
    } else if (this._state === 'unsupported') {
      lastSyncText = '当前服务器暂不支持';
    } else if (this._state === 'syncing') {
      lastSyncText = '同步中…';
    } else if (this._state === 'offline') {
      lastSyncText = this._lastError ? `离线 (${this._lastError})` : '离线重试中';
    } else if (this._lastSyncedAt > 0) {
      const tStr = formatSyncTime(this._lastSyncedAt);
      const fromRemote = this._lastDeviceId && this._lastDeviceId !== this.deviceId && this._lastDeviceLabel;
      lastSyncText = fromRemote ? `${tStr} · 来自${this._lastDeviceLabel}` : `${tStr} 已同步`;
    }

    let summaryText = '';
    if (!this._enabled) {
      summaryText = '☁ 同步已关闭';
    } else if (this._state === 'unsupported') {
      summaryText = '☁ 服务器暂不支持同步';
    } else if (this._state === 'offline') {
      summaryText = '☁ 同步离线';
    } else if (this._state === 'synced') {
      const tagPart = this._bindingTag ? this._bindingTag : '同Token绑定';
      summaryText = this._rev > 0 ? `☁ ${tagPart} · v${this._rev}` : `☁ ${tagPart} · 已就绪`;
    } else if (this._state === 'syncing') {
      summaryText = '☁ 正在同步…';
    } else {
      summaryText = '☁ 同Token同步待机';
    }

    return {
      enabled: this._enabled,
      followActive: this._followActive,
      bindingTag: this._bindingTag,
      rev: this._rev,
      state: this._state,
      lastSyncText,
      lastSyncedAt: this._lastSyncedAt,
      lastDeviceId: this._lastDeviceId,
      lastDeviceLabel: this._lastDeviceLabel,
      deviceId: this.deviceId,
      deviceLabel: this.deviceLabel,
      summaryText,
    };
  }

  start() {
    if (this._running) return;
    if (!this._isEnvAllowed()) return;
    this._running = true;
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this._boundOnVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', this._boundOnOnline);
    }
    if (!this._enabled) {
      this._emitStatus();
      return;
    }
    this._emitStatus();
    if (typeof document === 'undefined' || !document.hidden) {
      this.pullNow({ forceFull: true, silent: true })
        .catch(() => {})
        .finally(() => {
          if (this._running && this._enabled && !this._unsupported) {
            this._scheduleNextPoll();
          }
        });
    } else {
      this._scheduleNextPoll();
    }
  }

  stop() {
    this._running = false;
    this._clearPollTimer();
    this._clearDebounceTimer();
    this._pendingDirty = null;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this._boundOnVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', this._boundOnOnline);
    }
  }

  onServerReconnected() {
    this._rev = 0;
    this._bindingTag = '';
    this._unsupported = false;
    this._consecutiveErrors = 0;
    this._lastError = '';
    this._hasCompletedInitialPull = false;
    this._clearPollTimer();
    if (this._running && this._enabled && this._isEnvAllowed()) {
      this._state = 'syncing';
      this._emitStatus();
      return this.pullNow({ forceFull: true, silent: true })
        .catch(() => ({ ok: false }))
        .finally(() => {
          if (this._running && this._enabled && !this._unsupported) {
            this._scheduleNextPoll();
          }
        });
    }
    this._emitStatus();
    return Promise.resolve({ ok: true, deferred: true });
  }

  _handleVisibilityChange() {
    if (!this._running || !this._enabled || !this._isEnvAllowed()) return;
    if (typeof document !== 'undefined' && document.hidden) {
      this._clearPollTimer();
      return;
    }
    if (this._unsupported) return;
    this._clearPollTimer();
    this.pullNow({ forceFull: false, silent: true })
      .catch(() => {})
      .finally(() => {
        if (this._running && this._enabled && !this._unsupported) {
          this._scheduleNextPoll();
        }
      });
  }

  _handleOnline() {
    if (!this._running || !this._enabled || !this._isEnvAllowed() || this._unsupported) return;
    this._consecutiveErrors = 0;
    this._clearPollTimer();
    this.pullNow({ forceFull: false, silent: true })
      .catch(() => {})
      .finally(() => {
        if (this._running && this._enabled && !this._unsupported) {
          this._scheduleNextPoll();
        }
      });
  }

  _clearPollTimer() {
    if (this._pollTimer) {
      clearTimeout(this._pollTimer);
      this._pollTimer = 0;
    }
  }

  _clearDebounceTimer() {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = 0;
    }
  }

  _getNextPollDelayMs() {
    const baseMs = this._isQiyu ? 2000 : 5000;
    if (this._consecutiveErrors <= 0) return baseMs;
    const exp = Math.min(4, this._consecutiveErrors);
    return Math.min(MAX_BACKOFF_MS, baseMs * Math.pow(2, exp));
  }

  _scheduleNextPoll() {
    this._clearPollTimer();
    if (!this._running || !this._enabled || this._unsupported || !this._isEnvAllowed()) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const delayMs = this._getNextPollDelayMs();
    this._pollTimer = setTimeout(() => {
      this._pollTimer = 0;
      if (!this._running || !this._enabled || this._unsupported || !this._isEnvAllowed()) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      this.pullNow({ forceFull: false, silent: true })
        .catch(() => {})
        .finally(() => {
          if (this._running && this._enabled && !this._unsupported) {
            this._scheduleNextPoll();
          }
        });
    }, delayMs);
  }

  async _fetchWithTimeout(url, init = {}, timeoutMs = DEFAULT_PULL_TIMEOUT_MS) {
    const extraOpts = this._getFetchOptions() || {};
    const ac = new AbortController();
    const timer = setTimeout(() => {
      try { ac.abort(); } catch (_) {}
    }, timeoutMs);
    try {
      return await fetch(url, {
        cache: 'no-store',
        ...extraOpts,
        ...init,
        signal: ac.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  notifyLocalChange({
    immediate = false,
    pushFocus = false,
    dirtyKeys = null,
    dirtyAvatars = false,
    dirtyActive = false,
  } = {}) {
    if (!this._enabled || !this._isEnvAllowed() || this._applyingRemote || this._unsupported) {
      return false;
    }
    if (!this._pendingDirty) {
      this._pendingDirty = {
        pushFocus: false,
        full: false,
        dirtyKeys: new Set(),
        dirtyAvatars: false,
        dirtyActive: false,
      };
    }
    const d = this._pendingDirty;
    if (pushFocus) d.pushFocus = true;
    if (dirtyAvatars) d.dirtyAvatars = true;
    if (dirtyActive) d.dirtyActive = true;
    if (Array.isArray(dirtyKeys) || dirtyKeys instanceof Set) {
      for (const k of dirtyKeys) {
        if (k) d.dirtyKeys.add(String(k));
      }
    } else if (dirtyKeys === null && !dirtyAvatars && !dirtyActive) {
      d.full = true;
    }

    this._clearDebounceTimer();
    if (immediate || this._debounceMs <= 0) {
      this._flushPendingPush().catch(() => {});
    } else {
      this._debounceTimer = setTimeout(() => {
        this._debounceTimer = 0;
        this._flushPendingPush().catch(() => {});
      }, this._debounceMs);
    }
    return true;
  }

  async _flushPendingPush() {
    if (!this._pendingDirty) return { ok: true, skipped: true };
    if (this._inFlightPush) {
      // Wait for current push; pending dirty flags remain accumulated and will flush immediately after
      return this._inFlightPush;
    }
    const batch = this._pendingDirty;
    this._pendingDirty = null;
    return this._executePush({
      full: Boolean(batch.full),
      pushFocus: Boolean(batch.pushFocus),
      dirtyKeys: batch.dirtyKeys,
      dirtyAvatars: Boolean(batch.dirtyAvatars),
      dirtyActive: Boolean(batch.dirtyActive),
      allowRetryUnsupported: false,
    });
  }

  async pushNow({ pushFocus = true } = {}) {
    if (!this._enabled || !this._isEnvAllowed()) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    this._clearDebounceTimer();
    this._pendingDirty = null;
    if (this._inFlightPush) {
      try { await this._inFlightPush; } catch (_) {}
    }
    return this._executePush({
      full: true,
      pushFocus: Boolean(pushFocus),
      dirtyKeys: null,
      dirtyAvatars: true,
      dirtyActive: true,
      allowRetryUnsupported: true,
    });
  }

  async _executePush({
    full = true,
    pushFocus = false,
    dirtyKeys = null,
    dirtyAvatars = false,
    dirtyActive = false,
    allowRetryUnsupported = false,
  } = {}) {
    if (this._unsupported && !allowRetryUnsupported) {
      return { ok: false, unsupported: true };
    }
    const task = (async () => {
      const prevState = this._state;
      this._state = 'syncing';
      this._emitStatus();

      let localPayload = {};
      try {
        localPayload = this._getLocalPayload({
          pushFocus: Boolean(pushFocus),
          full: Boolean(full),
          dirtyKeys,
          dirtyAvatars: Boolean(dirtyAvatars),
          dirtyActive: Boolean(dirtyActive),
        }) || {};
      } catch (err) {
        this._state = prevState;
        this._emitStatus();
        return { ok: false, error: err?.message || String(err) };
      }

      const body = {
        schema: TOKEN_SYNC_SCHEMA,
        deviceId: this.deviceId,
        deviceLabel: this.deviceLabel,
        pushFocus: Boolean(pushFocus),
      };
      if (localPayload.clipSceneTuning && typeof localPayload.clipSceneTuning === 'object') {
        body.clipSceneTuning = localPayload.clipSceneTuning;
      }
      if (localPayload.avatars && typeof localPayload.avatars === 'object') {
        body.avatars = localPayload.avatars;
      }
      if (localPayload.active && typeof localPayload.active === 'object') {
        body.active = {
          ...localPayload.active,
          pushFocus: Boolean(pushFocus || localPayload.active.pushFocus),
          sourceDeviceId: this.deviceId,
          sourceDeviceLabel: this.deviceLabel,
        };
      }

      const url = this._resolveApiUrl('/api/micro6dof/sync/state');
      try {
        const res = await this._fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
          this._pushTimeoutMs
        );

        if (res.status === 404 || res.status === 405 || res.status === 501) {
          this._unsupported = true;
          this._state = 'unsupported';
          this._clearPollTimer();
          this._emitStatus();
          return { ok: false, unsupported: true, status: res.status };
        }
        if (res.status === 401 || res.status === 403) {
          this._consecutiveErrors++;
          this._state = 'offline';
          this._lastError = '鉴权失败';
          this._emitStatus();
          return { ok: false, authError: true, status: res.status, error: this._lastError };
        }

        const json = await res.json().catch(() => null);
        if (!res.ok || !json || json.ok === false) {
          this._consecutiveErrors++;
          this._state = 'offline';
          this._lastError = String(json?.error || `HTTP ${res.status}`);
          this._emitStatus();
          return { ok: false, status: res.status, error: this._lastError };
        }

        const norm = normalizeRemoteResponse(json);
        this._consecutiveErrors = 0;
        this._unsupported = false;
        this._lastError = '';
        if (norm.bindingTag) this._bindingTag = norm.bindingTag;
        if (norm.rev > this._rev) this._rev = norm.rev;
        if (norm.lastDeviceId) this._lastDeviceId = norm.lastDeviceId;
        if (norm.lastDeviceLabel) this._lastDeviceLabel = norm.lastDeviceLabel;
        this._lastSyncedAt = Date.now();
        this._state = 'synced';

        if (norm.hasData && this._onRemoteState) {
          this._applyingRemote = true;
          try {
            await this._onRemoteState(norm, {
              forceApplyFocus: false,
              isInitial: false,
              silent: true,
              fromPush: true,
            });
          } catch (_) {
          } finally {
            this._applyingRemote = false;
          }
        }

        this._emitStatus();
        return {
          ok: true,
          rev: this._rev,
          bindingTag: this._bindingTag,
          remote: norm,
        };
      } catch (err) {
        this._consecutiveErrors++;
        this._state = 'offline';
        this._lastError = err?.name === 'AbortError' ? '请求超时' : (err?.message || '网络异常');
        this._emitStatus();
        return { ok: false, error: this._lastError };
      }
    })();

    this._inFlightPush = task;
    try {
      return await task;
    } finally {
      if (this._inFlightPush === task) {
        this._inFlightPush = null;
      }
      if (this._pendingDirty && this._enabled && !this._unsupported) {
        this._flushPendingPush().catch(() => {});
      }
    }
  }

  async pullNow({ forceFull = false, applyFocus = false, silent = false } = {}) {
    if (!this._enabled || !this._isEnvAllowed()) {
      return { ok: false, skipped: true, reason: 'disabled' };
    }
    const allowRetryUnsupported = Boolean(forceFull && !silent);
    if (this._unsupported && !allowRetryUnsupported) {
      return { ok: false, unsupported: true };
    }
    if (this._inFlightPull) {
      if (!forceFull && !applyFocus) {
        return this._inFlightPull;
      }
      try { await this._inFlightPull; } catch (_) {}
    }

    const task = (async () => {
      const showSyncing = !silent || this._state === 'idle';
      if (showSyncing) {
        this._state = 'syncing';
        this._emitStatus();
      }

      const path = (!forceFull && this._rev > 0)
        ? `/api/micro6dof/sync/state?sinceRev=${encodeURIComponent(String(this._rev))}`
        : '/api/micro6dof/sync/state';
      const url = this._resolveApiUrl(path);

      try {
        const res = await this._fetchWithTimeout(url, { method: 'GET' }, this._pullTimeoutMs);

        if (res.status === 404 || res.status === 405 || res.status === 501) {
          this._unsupported = true;
          this._state = 'unsupported';
          this._clearPollTimer();
          this._emitStatus();
          return { ok: false, unsupported: true, status: res.status };
        }
        if (res.status === 401 || res.status === 403) {
          this._consecutiveErrors++;
          this._state = 'offline';
          this._lastError = '鉴权失败';
          this._emitStatus();
          return { ok: false, authError: true, status: res.status, error: this._lastError };
        }
        if (res.status === 304) {
          this._consecutiveErrors = 0;
          this._unsupported = false;
          this._lastError = '';
          this._lastSyncedAt = Date.now();
          this._state = 'synced';
          this._emitStatus();
          return { ok: true, unchanged: true, changed: false, rev: this._rev, bindingTag: this._bindingTag };
        }

        const json = await res.json().catch(() => null);
        if (!res.ok || !json || json.ok === false) {
          this._consecutiveErrors++;
          this._state = 'offline';
          this._lastError = String(json?.error || `HTTP ${res.status}`);
          this._emitStatus();
          return { ok: false, status: res.status, error: this._lastError };
        }

        const norm = normalizeRemoteResponse(json);
        this._consecutiveErrors = 0;
        this._unsupported = false;
        this._lastError = '';
        if (norm.bindingTag) this._bindingTag = norm.bindingTag;
        this._lastSyncedAt = Date.now();

        if (norm.unchanged && !forceFull) {
          if (norm.rev > this._rev) this._rev = norm.rev;
          this._state = 'synced';
          this._emitStatus();
          return { ok: true, unchanged: true, changed: false, rev: this._rev, bindingTag: this._bindingTag };
        }

        const isInitial = !this._hasCompletedInitialPull;
        this._hasCompletedInitialPull = true;
        const revChanged = norm.rev !== this._rev;
        const shouldApply = Boolean(forceFull || isInitial || revChanged || applyFocus);

        this._rev = norm.rev;
        if (norm.lastDeviceId) this._lastDeviceId = norm.lastDeviceId;
        if (norm.lastDeviceLabel) this._lastDeviceLabel = norm.lastDeviceLabel;
        this._state = 'synced';

        let applied = null;
        if (shouldApply && norm.hasData && this._onRemoteState) {
          this._applyingRemote = true;
          try {
            applied = await this._onRemoteState(norm, {
              forceApplyFocus: Boolean(applyFocus),
              isInitial,
              silent: Boolean(silent),
              fromPush: false,
            });
          } finally {
            this._applyingRemote = false;
          }
        }

        this._emitStatus();
        return {
          ok: true,
          unchanged: false,
          changed: Boolean(applied?.changed),
          applied,
          rev: this._rev,
          bindingTag: this._bindingTag,
          remote: norm,
        };
      } catch (err) {
        this._consecutiveErrors++;
        this._state = 'offline';
        this._lastError = err?.name === 'AbortError' ? '请求超时' : (err?.message || '网络异常');
        this._emitStatus();
        return { ok: false, error: this._lastError };
      }
    })();

    this._inFlightPull = task;
    try {
      return await task;
    } finally {
      if (this._inFlightPull === task) {
        this._inFlightPull = null;
      }
    }
  }
}
