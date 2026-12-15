/**
 * Spatial Digital Human Speech & Lip-Sync Viseme Driver (Web + Native iOS AVSpeechSynthesizer).
 *
 * Drives real-time Oculus/VRM/ARKit viseme weights synchronized with speech playback:
 *   - On native iOS Capacitor, routes audio through `SpatialDisplay.speakAvatarText` / `stopAvatarSpeech`
 *     (native `AVSpeechSynthesizer` with `.playback` + `.mixWithOthers`, never blocked by WKWebView/AVPlayer!)
 *   - On Web browsers, uses native Web SpeechSynthesis (zh-CN / en-US) when available
 *   - Always keeps deterministic phoneme-timeline viseme playback active so lip-sync runs smoothly in
 *     offline / headless / muted environments as well as live iOS Metal & desktop browsers.
 */

export const VISEME_KEYS = Object.freeze([
  'viseme_aa',
  'viseme_ee',
  'viseme_ih',
  'viseme_oh',
  'viseme_ou',
  'jawOpen',
  'mouthFunnel',
  'mouthPucker',
  'mouthSmileLeft',
  'mouthSmileRight',
]);

export const DEMO_SPEECH_PHRASES = Object.freeze([
  '你好，欢迎来到我的空间场景，我现在正在进行骨骼、表情和说话口型测试。',
  '今天窗外风景非常通透，你可以同时观看空间视频，也可以在房间里摆放多个数字人。',
  'Hello! Welcome to this spatial room. Skeletal animation, facial expressions, and lip sync are all active.',
]);

const VISEME_SHAPES = Object.freeze({
  sil: { jawOpen: 0.0, viseme_aa: 0.0, viseme_ee: 0.0, viseme_ih: 0.0, viseme_oh: 0.0, viseme_ou: 0.0, mouthFunnel: 0.0, mouthPucker: 0.0 },
  aa:  { jawOpen: 0.78, viseme_aa: 0.92, viseme_ee: 0.0, viseme_ih: 0.0, viseme_oh: 0.0, viseme_ou: 0.0, mouthFunnel: 0.08, mouthPucker: 0.0 },
  ee:  { jawOpen: 0.36, viseme_aa: 0.0, viseme_ee: 0.88, viseme_ih: 0.18, viseme_oh: 0.0, viseme_ou: 0.0, mouthFunnel: 0.0, mouthPucker: 0.0, mouthSmileLeft: 0.28, mouthSmileRight: 0.28 },
  ih:  { jawOpen: 0.42, viseme_aa: 0.0, viseme_ee: 0.22, viseme_ih: 0.86, viseme_oh: 0.0, viseme_ou: 0.0, mouthFunnel: 0.0, mouthPucker: 0.0 },
  oh:  { jawOpen: 0.62, viseme_aa: 0.0, viseme_ee: 0.0, viseme_ih: 0.0, viseme_oh: 0.92, viseme_ou: 0.14, mouthFunnel: 0.62, mouthPucker: 0.18 },
  ou:  { jawOpen: 0.30, viseme_aa: 0.0, viseme_ee: 0.0, viseme_ih: 0.0, viseme_oh: 0.18, viseme_ou: 0.90, mouthFunnel: 0.32, mouthPucker: 0.74 },
});

const CJK_VISEME_CYCLE = ['aa', 'oh', 'ee', 'ih', 'ou', 'aa', 'ee', 'oh'];

function pickVisemeForChar(ch, index) {
  if (!ch || /\s/.test(ch)) return { v: 'sil', durMs: 70 };
  if (/[，,、；;]/.test(ch)) return { v: 'sil', durMs: 210 };
  if (/[。！？.!?]/.test(ch)) return { v: 'sil', durMs: 300 };
  const lower = ch.toLowerCase();
  // English / Latin vowels & bilabial stops
  if ('aàáâäã'.includes(lower)) return { v: 'aa', durMs: 115 };
  if ('eèéêë'.includes(lower)) return { v: 'ee', durMs: 105 };
  if ('iìíîïy'.includes(lower)) return { v: 'ih', durMs: 95 };
  if ('oòóôöõ'.includes(lower)) return { v: 'oh', durMs: 120 };
  if ('uùúûüw'.includes(lower)) return { v: 'ou', durMs: 110 };
  if ('mbp'.includes(lower)) return { v: 'sil', durMs: 65 };
  if (/[a-z]/.test(lower)) return { v: CJK_VISEME_CYCLE[(lower.charCodeAt(0) + index) % CJK_VISEME_CYCLE.length], durMs: 72 };
  // CJK ideographs: deterministic rich syllable articulation using char code
  const code = ch.charCodeAt(0);
  if (code >= 0x4e00 && code <= 0x9fff) {
    const v = CJK_VISEME_CYCLE[(code + index * 3) % CJK_VISEME_CYCLE.length];
    return { v, durMs: 175 };
  }
  return { v: 'ih', durMs: 90 };
}

/**
 * Compile text into a deterministic timed viseme timeline:
 *   [{ tStartMs, tEndMs, viseme, shape }]
 */
export function buildVisemeTimeline(text, { rate = 1.0 } = {}) {
  const clean = String(text || '').trim();
  if (!clean) return { durationMs: 0, cues: [] };
  const clampedRate = Math.max(0.65, Math.min(1.5, Number(rate) || 1.0));
  const durScale = 1.0 / clampedRate;
  const cues = [];
  let cursorMs = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const picked = pickVisemeForChar(ch, i);
    const v = picked.v;
    const durMs = Math.max(30, Math.round(picked.durMs * durScale));
    // Insert a tiny consonant closure dip between consecutive same visemes for crisp syllable articulation
    if (cues.length > 0 && v !== 'sil' && cues[cues.length - 1].viseme === v) {
      const dipMs = Math.max(18, Math.round(32 * durScale));
      cues.push({ tStartMs: cursorMs, tEndMs: cursorMs + dipMs, viseme: 'sil', shape: VISEME_SHAPES.sil });
      cursorMs += dipMs;
    }
    cues.push({
      tStartMs: cursorMs,
      tEndMs: cursorMs + durMs,
      viseme: v,
      shape: VISEME_SHAPES[v] || VISEME_SHAPES.sil,
    });
    cursorMs += durMs;
  }
  const tailMs = Math.max(80, Math.round(140 * durScale));
  cues.push({ tStartMs: cursorMs, tEndMs: cursorMs + tailMs, viseme: 'sil', shape: VISEME_SHAPES.sil });
  return { durationMs: cursorMs + tailMs, cues };
}

function zeroWeights() {
  const out = {};
  for (const k of VISEME_KEYS) out[k] = 0;
  return out;
}

function resolveDefaultNativeSpeechBridge() {
  if (typeof window === 'undefined') return null;
  const cap = window.Capacitor;
  const sd = cap?.Plugins?.SpatialDisplay;
  if (!sd || typeof sd.speakAvatarText !== 'function') return null;
  const isNative = typeof cap?.isNativePlatform === 'function' ? cap.isNativePlatform() : true;
  const plat = typeof cap?.getPlatform === 'function' ? String(cap.getPlatform() || '').toLowerCase() : 'ios';
  if (!isNative || (plat && plat !== 'ios' && plat !== 'android')) return null;
  return sd;
}

export class AvatarSpeechDriver {
  constructor({ onStateChange = null, nativeBridge = undefined } = {}) {
    this._onStateChange = typeof onStateChange === 'function' ? onStateChange : null;
    this._nativeBridgeOverride = nativeBridge;
    this._active = false;
    this._instanceId = null;
    this._text = '';
    this._timeline = { durationMs: 0, cues: [] };
    this._startMs = 0;
    this._current = zeroWeights();
    this._utterance = null;
    this._usingNativeSpeech = false;
    this._nativeSpeechPending = false;
    this._webSpeechPending = false;
    this._speechSeq = 0;
    this._loop = false;
  }

  _getNativeSpeechBridge() {
    if (this._nativeBridgeOverride !== undefined) {
      return this._nativeBridgeOverride && typeof this._nativeBridgeOverride.speakAvatarText === 'function'
        ? this._nativeBridgeOverride
        : null;
    }
    return resolveDefaultNativeSpeechBridge();
  }

  get active() {
    return this._active;
  }

  get instanceId() {
    return this._instanceId;
  }

  get text() {
    return this._text;
  }

  get speechSeq() {
    return this._speechSeq;
  }

  speak(instanceId, text, { loop = false, lang = null, rate = 1.0, muteTts = false } = {}) {
    const cleanText = String(text || DEMO_SPEECH_PHRASES[0]).trim();
    if (!cleanText) {
      this.stop();
      return false;
    }
    const clampedRate = Math.max(0.65, Math.min(1.5, Number(rate) || 1.0));
    const nativeBridge = !muteTts ? this._getNativeSpeechBridge() : null;
    // Skip redundant native stopAvatarSpeech IPC when speakAvatarText is about to replace any active utterance atomically
    this.stop({ silent: true, skipNativeStop: Boolean(nativeBridge) });
    const seq = ++this._speechSeq;
    this._instanceId = String(instanceId || '');
    this._text = cleanText;
    this._timeline = buildVisemeTimeline(cleanText, { rate: clampedRate });
    this._startMs = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    this._loop = Boolean(loop);
    this._active = true;

    // Route TTS audio: prefer native iOS AVSpeechSynthesizer bridge (safely mixes with AVPlayer),
    // otherwise use browser Web Speech API while keeping deterministic viseme timeline active!
    if (!muteTts) {
      const hasCjk = /[\u4e00-\u9fff]/.test(cleanText);
      const resolvedLang = lang || (hasCjk ? 'zh-CN' : 'en-US');
      if (nativeBridge) {
        this._usingNativeSpeech = true;
        this._nativeSpeechPending = true;
        try {
          const p = nativeBridge.speakAvatarText({
            text: cleanText,
            lang: resolvedLang,
            rate: clampedRate,
            pitch: 1.04,
            instanceId: this._instanceId,
            speechSeq: seq,
          });
          if (p && typeof p.then === 'function') {
            p.then((res) => {
              if (seq !== this._speechSeq) return;
              if (!res || res.ok === false) {
                this._nativeSpeechPending = false;
              }
            }).catch(() => {
              if (seq === this._speechSeq) {
                this._nativeSpeechPending = false;
              }
            });
          }
        } catch (_) {
          // Keep viseme timeline running smoothly even if native TTS throws synchronously
          this._nativeSpeechPending = false;
        }
      } else if (typeof window !== 'undefined' && window.speechSynthesis && typeof window.SpeechSynthesisUtterance === 'function') {
        try {
          window.speechSynthesis.cancel();
          const utt = new window.SpeechSynthesisUtterance(cleanText);
          utt.lang = resolvedLang;
          utt.rate = clampedRate;
          utt.pitch = 1.04;
          this._webSpeechPending = true;
          utt.onend = () => {
            if (this._utterance === utt && seq === this._speechSeq) {
              this._webSpeechPending = false;
              if (!this._loop) {
                this.stop({ skipWebCancel: true });
              }
            }
          };
          utt.onerror = () => {
            // Keep timeline viseme animation running even if TTS engine is blocked/unavailable!
            if (this._utterance === utt && seq === this._speechSeq) {
              this._webSpeechPending = false;
              this._utterance = null;
            }
          };
          this._utterance = utt;
          window.speechSynthesis.speak(utt);
        } catch (_) {
          this._webSpeechPending = false;
          this._utterance = null;
        }
      }
    }

    if (this._onStateChange) {
      this._onStateChange({ active: true, instanceId: this._instanceId, text: this._text });
    }
    return true;
  }

  /**
   * Handle native iOS `SpatialDisplay` `"avatarSpeechState"` lifecycle events so lip-sync
   * terminates crisply when `AVSpeechSynthesizer` actually finishes speaking (without chopping
   * slow utterances mid-sentence or leaving silent mouth motion after fast utterances!).
   */
  notifyNativeSpeechState(ev = {}) {
    if (!ev || typeof ev !== 'object') return false;
    if (ev.active !== false) return false;
    const reason = String(ev.reason || '').toLowerCase();
    // Never let a cancelled prior utterance race with a newly started utterance
    if (reason && reason !== 'ended') return false;
    const evSeq = Number(ev.speechSeq);
    if (Number.isFinite(evSeq) && evSeq > 0 && evSeq !== this._speechSeq) {
      return false;
    }
    const evInst = String(ev.instanceId || '');
    if (evInst && this._instanceId && evInst !== this._instanceId) {
      return false;
    }
    this._nativeSpeechPending = false;
    if (this._active && !this._loop) {
      this.stop({ skipNativeStop: true });
      return true;
    }
    return false;
  }

  stop({ silent = false, skipNativeStop = false, skipWebCancel = false } = {}) {
    const wasActive = this._active;
    const prevId = this._instanceId;
    this._speechSeq += 1;
    this._active = false;
    this._instanceId = null;
    this._text = '';
    this._timeline = { durationMs: 0, cues: [] };
    this._utterance = null;
    this._nativeSpeechPending = false;
    this._webSpeechPending = false;
    if (this._usingNativeSpeech) {
      this._usingNativeSpeech = false;
      if (!skipNativeStop) {
        const nativeBridge = this._getNativeSpeechBridge();
        if (nativeBridge && typeof nativeBridge.stopAvatarSpeech === 'function') {
          try {
            const p = nativeBridge.stopAvatarSpeech();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch (_) {}
        }
      }
    }
    if (!skipWebCancel && typeof window !== 'undefined' && window.speechSynthesis) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
    if (wasActive && !silent && this._onStateChange) {
      this._onStateChange({ active: false, instanceId: prevId, text: '' });
    }
  }

  /**
   * Evaluate smoothly interpolated viseme weights for the current frame.
   * Returns { active, instanceId, progress, weights }.
   */
  evaluate(dtSec = 1 / 60, nowMs = (typeof performance !== 'undefined' ? performance.now() : Date.now())) {
    const target = zeroWeights();
    let progress = 0;

    if (this._active && this._timeline.durationMs > 0) {
      let elapsed = Math.max(0, nowMs - this._startMs);
      if (elapsed >= this._timeline.durationMs) {
        const maxRealTtsCeilingMs = Math.max(this._timeline.durationMs * 2.5, this._timeline.durationMs + 12000);
        const webStillSpeaking = Boolean(
          this._webSpeechPending &&
          typeof window !== 'undefined' &&
          window.speechSynthesis &&
          window.speechSynthesis.speaking
        );
        const realTtsStillActive = (this._nativeSpeechPending || webStillSpeaking) && elapsed < maxRealTtsCeilingMs;
        if (this._loop || realTtsStillActive) {
          elapsed = elapsed % this._timeline.durationMs;
        } else {
          this.stop();
        }
      }
      if (this._active) {
        progress = Math.min(1, elapsed / Math.max(1, this._timeline.durationMs));
        const cues = this._timeline.cues;
        let activeCue = cues[cues.length - 1];
        for (let i = 0; i < cues.length; i++) {
          if (elapsed < cues[i].tEndMs) {
            activeCue = cues[i];
            break;
          }
        }
        if (activeCue && activeCue.shape) {
          const localDur = Math.max(1, activeCue.tEndMs - activeCue.tStartMs);
          const localU = Math.max(0, Math.min(1, (elapsed - activeCue.tStartMs) / localDur));
          // Natural syllable envelope (fast attack, gentle release)
          const env = activeCue.viseme === 'sil' ? 0.0 : Math.sin(Math.PI * Math.pow(localU, 0.72));
          for (const k of VISEME_KEYS) {
            target[k] = (activeCue.shape[k] || 0) * (0.28 + 0.72 * env);
          }
        }
      }
    }

    const alpha = 1.0 - Math.exp(-Math.max(0.001, Math.min(0.1, dtSec)) * 22.0);
    for (const k of VISEME_KEYS) {
      const next = this._current[k] + (target[k] - this._current[k]) * alpha;
      this._current[k] = next < 1e-4 ? 0 : next;
    }

    return {
      active: this._active,
      instanceId: this._instanceId,
      progress,
      weights: { ...this._current },
    };
  }
}
