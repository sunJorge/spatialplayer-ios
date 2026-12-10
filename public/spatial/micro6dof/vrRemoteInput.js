/**
 * Bluetooth remotes, gamepads and media keys in VR (`public/spatial/micro6dof/vrRemoteInput.js`).
 *
 * Many VR boxes ship with a small Bluetooth remote. In "key" mode its joystick sends arrow keys and its buttons send
 * Enter / Escape; in "game" mode it is a gamepad; in "music" mode it sends media keys. In VR the desktop debug keys
 * used to take these: every arrow press added 5 cm of manual viewpoint offset on top of head tracking (the scene slid
 * away from the viewer, cumulatively), and Enter / back / media keys did nothing.
 *
 * In VR only (the desktop keys are untouched otherwise, and letter keys stay with the desktop controls):
 *   Enter / Space / gamepad A       -> same as a screen tap: open the dock, or activate the gazed control
 *   Escape / Backspace / gamepad B  -> back: close the touch sheet, the open panel, or fold the dock
 *   Left / Right / d-pad            -> seek -10 s / +10 s
 *   Up / Down / d-pad               -> volume +/-
 *   media play-pause / next / prev  -> play-pause / next clip / previous clip (also via Media Session)
 */
const KEY_MAP = {
  Enter: 'select', NumpadEnter: 'select', Space: 'select', Select: 'select',
  Escape: 'back', Backspace: 'back', BrowserBack: 'back', GoBack: 'back',
  ArrowLeft: 'seekBack', ArrowRight: 'seekFwd', ArrowUp: 'volUp', ArrowDown: 'volDown',
  MediaPlayPause: 'togglePlay', MediaPlay: 'togglePlay', MediaPause: 'togglePlay',
  MediaTrackNext: 'nextClip', MediaTrackPrevious: 'prevClip',
};
// Standard gamepad mapping: 0 A, 1 B, 9 start, 12 up, 13 down, 14 left, 15 right.
const PAD_MAP = { 0: 'select', 1: 'back', 9: 'togglePlay', 12: 'volUp', 13: 'volDown', 14: 'seekBack', 15: 'seekFwd' };

export class VrRemoteInput {
  constructor({ isActive = () => false, run = () => {} } = {}) {
    this.isActive = isActive;
    this.run = run;
    this._padPrev = new Map();
    this._lastRepeatMs = new Map();
    this.log = [];
  }

  attach(win) {
    if (!win || typeof win.addEventListener !== 'function') return;
    // Capture phase so VR mappings win over the desktop debug keys that would push the viewpoint around.
    win.addEventListener('keydown', (ev) => this._onKey(ev), true);
    const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : null;
    if (ms && typeof ms.setActionHandler === 'function') {
      const bind = (action, cmd) => {
        try { ms.setActionHandler(action, () => this._fire(cmd, 'media')); } catch (_) {}
      };
      bind('play', 'togglePlay');
      bind('pause', 'togglePlay');
      bind('nexttrack', 'nextClip');
      bind('previoustrack', 'prevClip');
      bind('seekforward', 'seekFwd');
      bind('seekbackward', 'seekBack');
    }
  }

  _onKey(ev) {
    if (!this.isActive()) return;
    const tag = ev.target && ev.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const cmd = KEY_MAP[ev.code] || KEY_MAP[ev.key];
    if (!cmd) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    // Held keys auto-repeat: let steppers repeat, but not select/back (one action per press).
    if (ev.repeat && (cmd === 'select' || cmd === 'back' || cmd === 'togglePlay' || cmd === 'nextClip' || cmd === 'prevClip')) return;
    this._fire(cmd, 'key');
  }

  _fire(cmd, via) {
    this.log.push({ cmd, via, ms: Math.round(typeof performance !== 'undefined' ? performance.now() : Date.now()) });
    if (this.log.length > 40) this.log.shift();
    try { this.run(cmd); } catch (_) {}
  }

  /** Poll connected gamepads once per frame while in VR (fires on press, repeats steppers every 300 ms while held). */
  pollGamepads(nowMs) {
    if (!this.isActive() || typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') return;
    let pads;
    try { pads = navigator.getGamepads(); } catch (_) { return; }
    for (const pad of pads || []) {
      if (!pad || !pad.buttons) continue;
      for (const [idxStr, cmd] of Object.entries(PAD_MAP)) {
        const idx = Number(idxStr);
        const pressed = Boolean(pad.buttons[idx]?.pressed);
        const key = `${pad.index}:${idx}`;
        const was = this._padPrev.get(key) || false;
        if (pressed && !was) {
          this._fire(cmd, 'pad');
          this._lastRepeatMs.set(key, nowMs + 250);
        } else if (pressed && (cmd === 'seekBack' || cmd === 'seekFwd' || cmd === 'volUp' || cmd === 'volDown')) {
          const next = this._lastRepeatMs.get(key) ?? nowMs;
          if (nowMs >= next) {
            this._fire(cmd, 'pad');
            this._lastRepeatMs.set(key, nowMs + 300);
          }
        }
        this._padPrev.set(key, pressed);
      }
    }
  }

  getLog() {
    return this.log.slice(-20);
  }
}
