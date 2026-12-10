/**
 * Keep the screen awake while the viewer cannot touch it (`public/spatial/micro6dof/screenWakeLock.js`).
 *
 * In the native app the display plugin keeps the screen on. In a browser (public web player) nothing did: with the
 * phone inside a VR box, or held as a window while the video plays, nobody touches the screen and the system dims and
 * locks it after its auto-lock time. This wraps the Screen Wake Lock API (Chrome 84+, Safari 16.4+): hold the lock
 * while wanted, re-acquire it when the page becomes visible again (the browser drops it when hidden), release it when
 * no longer wanted. Unsupported or refused requests are ignored.
 */
export class ScreenWakeLock {
  constructor() {
    this.supported = typeof navigator !== 'undefined' && Boolean(navigator.wakeLock && navigator.wakeLock.request);
    this._sentinel = null;
    this._want = false;
    this._pending = false;
    this.lastError = '';
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && this._want) this._acquire();
      });
    }
  }

  set(want) {
    this._want = Boolean(want);
    if (this._want) this._acquire();
    else this._release();
  }

  async _acquire() {
    if (!this.supported || this._sentinel || this._pending) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    this._pending = true;
    try {
      const s = await navigator.wakeLock.request('screen');
      if (!this._want) {
        try { await s.release(); } catch (_) {}
        return;
      }
      this._sentinel = s;
      s.addEventListener('release', () => { if (this._sentinel === s) this._sentinel = null; });
    } catch (err) {
      this.lastError = String(err?.name || err?.message || err);
    } finally {
      this._pending = false;
    }
  }

  async _release() {
    const s = this._sentinel;
    this._sentinel = null;
    if (s) {
      try { await s.release(); } catch (_) {}
    }
  }

  getState() {
    return { supported: this.supported, want: this._want, held: Boolean(this._sentinel), lastError: this.lastError };
  }
}
