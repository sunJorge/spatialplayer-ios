/**
 * Spatial audio for micro-6DoF scenes (Apple Vision-style presence, Claude branch).
 *
 * - Scene ambience: per-environment procedural sound beds (wind, surf, birdsong, room tone, cinema air) placed in
 *   room space with HRTF panners. No audio assets: everything is synthesised from looped noise buffers, filters and
 *   scheduled envelopes, so it costs a few hundred KB of RAM and well under 1% of a phone CPU.
 * - Head tracking: the AudioListener follows the head pose every frame, so sources stay world-locked like the
 *   picture (turn your head and the surf stays out on the balcony).
 * - Clip audio (Web media path only): the <video> element is routed through an HRTF panner at the video window plus
 *   a short room reverb whose RT60 comes from the room size and how absorptive the scene is. It is attached only
 *   after the AudioContext is running and the user has unmuted, so a suspended context can never silence the clip.
 * - Ducking: ambience drops to ~35% while clip audio plays.
 *
 * Public API (all calls are cheap and safe before unlock):
 *   const sa = new SpatialAudioEngine({ video });
 *   sa.unlock()                          // from a user gesture (tap/click/key)
 *   sa.setEnabled(bool) / sa.isEnabled()
 *   sa.setScene(envId, roomMeta)         // roomMeta = getRoomMetadata(envId) (roomMetrics.isOutdoor etc.)
 *   sa.update({ headPos, headQuat, windowPos, clipAudible, useClipRouting })   // once per frame
 *   sa.getDebugState()
 */

const PROFILE_BY_ENV = Object.freeze({
  alpine_terrace: 'mountain',
  cl_alpine_deck: 'mountain',
  cl_cloud_summit: 'mountain',
  cl_snow_cabin: 'snow',
  vision_mountain: 'mountain',
  seaside_villa_suite: 'ocean',
  cozy_pink_bedroom: 'bedroom_cozy',
  cl_lake_lounge: 'indoor_window',
  sky_lounge: 'lounge',
  vision_cinema: 'cinema',
  cl_home_cinema: 'cinema',
  cl_rain_reading_room: 'rain',
  cl_night_lake_deck: 'night',
  calib_room: 'silent',
  vision_void: 'silent',
});

// Reverb character per profile: [RT60 seconds, wet gain]. Outdoor gets only a faint early reflection off the deck.
const REVERB_BY_PROFILE = Object.freeze({
  mountain: [0.18, 0.05],
  ocean: [0.55, 0.12],
  bedroom_cozy: [0.38, 0.12],
  indoor_window: [0.42, 0.14],
  lounge: [0.5, 0.13],
  cinema: [0.28, 0.1],
  rain: [0.45, 0.13],
  night: [0.2, 0.05],
  snow: [0.4, 0.12],
  silent: [0.3, 0.08],
});

const PREF_KEY = 'micro6dof.spatialAudio.enabled.v1';
export const AUDIO_ASSET_CACHE_NAME = 'spatial-audio-assets-v1';
export const MAX_AUDIO_CACHE_ENTRIES = 24;
export const OFFLINE_BUNDLED_AUDIO_FILES = Object.freeze([
  'assets/audio/birds_dawn_loop.m4a',
  'assets/audio/hawk_calls.m4a',
]);
const OFFLINE_BUNDLED_AUDIO_SET = new Set(OFFLINE_BUNDLED_AUDIO_FILES);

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

export function isOfflineBundledAudioFile(file) {
  const clean = String(file || '').trim().replace(/\\/g, '/').replace(/^\.?\//, '').replace(/^\/+/, '');
  if (!clean) return false;
  const rel = clean.startsWith('spatial/micro6dof/')
    ? clean.slice('spatial/micro6dof/'.length)
    : (clean.startsWith('assets/') ? clean : `assets/${clean}`);
  return OFFLINE_BUNDLED_AUDIO_SET.has(rel);
}

export function buildAudioAssetCacheKeyUrl(file) {
  const clean = String(file || '').trim().replace(/\\/g, '/').replace(/^\.?\//, '').replace(/^\/+/, '').split(/[?#]/)[0];
  if (!clean) return '';
  const rel = clean.startsWith('spatial/micro6dof/')
    ? clean.slice('spatial/micro6dof/'.length)
    : (clean.startsWith('assets/') ? clean : `assets/${clean}`);
  return `https://spatial-local-cache.invalid/spatial/micro6dof/${rel}`;
}

// Recorded beds: real field recordings replace the synthetic layers that sounded fake (sine-chirp birdsong). Each file
// holds the loop plus `pad` seconds of itself on both sides, and the engine loops [pad, pad + loopSec], so an AAC
// decoder that shifts the start by its priming delay still lands on a seamless loop. Sources: assets/audio/CREDITS.md.
export const SAMPLE_BEDS = Object.freeze({
  birds: Object.freeze({ file: 'assets/audio/birds_dawn_loop.m4a', pad: 0.5, loopSec: 45 }),
  surf: Object.freeze({ file: 'assets/audio/surf_beach_loop.m4a', pad: 0.5, loopSec: 45 }),
  rain: Object.freeze({ file: 'assets/audio/rain_garden_loop.m4a', pad: 0.5, loopSec: 45 }),
  night: Object.freeze({ file: 'assets/audio/night_crickets_loop.m4a', pad: 0.5, loopSec: 45 }),
});

// Occasional recorded calls at fixed places in a scene (an owl in the treeline, a hawk over the valley, ducks on the
// lake): a sound that comes from one spot every now and then anchors the space better than a steady bed. Each file is
// a sprite of 0.3-0.6 s-separated calls; `segments` are [start, duration] in seconds with 0.1 s margins, so an AAC
// priming shift never clips a call. Sources: assets/audio/CREDITS.md (CC0, AudioSet-screened).
export const ONE_SHOT_SPRITES = Object.freeze({
  owl: Object.freeze({ file: 'assets/audio/owl_calls.m4a', segments: Object.freeze([[0.2, 3.0], [3.6, 2.95]]) }),
  hawk: Object.freeze({ file: 'assets/audio/hawk_calls.m4a', segments: Object.freeze([[0.2, 2.0], [2.6, 1.9], [4.9, 2.1]]) }),
  ducks: Object.freeze({ file: 'assets/audio/duck_calls.m4a', segments: Object.freeze([[0.2, 3.9], [4.5, 5.1]]) }),
  thunder: Object.freeze({ file: 'assets/audio/thunder_far.m4a', segments: Object.freeze([[0.2, 12.2], [12.8, 12.7], [25.9, 7.7]]) }),
});

// Per room: which calls, from where (metres, viewer at the origin facing -Z), how loud and how often (seconds).
export const ONE_SHOTS_BY_ENV = Object.freeze({
  cl_night_lake_deck: Object.freeze([
    Object.freeze({ sprite: 'owl', pos: [[-18, 7, -6], [16, 8, -14], [-12, 6, 10]], gain: 0.1, every: [35, 80], first: [8, 20], hp: 120, lp: 9000, ref: 8, rolloff: 0.7 }),
  ]),
  cl_alpine_deck: Object.freeze([
    Object.freeze({ sprite: 'hawk', pos: [[-25, 30, -45], [30, 35, -50], [0, 40, -70]], gain: 0.5, every: [50, 120], first: [10, 25], hp: 300, lp: 12000, ref: 10, rolloff: 0.6 }),
  ]),
  cl_cloud_summit: Object.freeze([
    Object.freeze({ sprite: 'hawk', pos: [[-25, 30, -45], [30, 35, -50], [0, 40, -70]], gain: 0.5, every: [50, 120], first: [10, 25], hp: 300, lp: 12000, ref: 10, rolloff: 0.6 }),
  ]),
  alpine_terrace: Object.freeze([
    Object.freeze({ sprite: 'hawk', pos: [[-25, 30, -45], [30, 35, -50], [0, 40, -70]], gain: 0.5, every: [50, 120], first: [10, 25], hp: 300, lp: 12000, ref: 10, rolloff: 0.6 }),
  ]),
  cl_rain_reading_room: Object.freeze([
    // distant thunder rolling in from beyond the garden, heard through the glass (low-passed), every few minutes
    Object.freeze({ sprite: 'thunder', pos: [[-60, 40, -150], [80, 50, -140], [0, 60, -200]], gain: 0.15, every: [100, 220], first: [25, 60], hp: 110, lp: 3500, ref: 30, rolloff: 0.3 }),
  ]),
  cl_lake_lounge: Object.freeze([
    // outside the glass: lower and duller than in the open
    Object.freeze({ sprite: 'ducks', pos: [[-9, -2, -16], [11, -2, -20]], gain: 0.16, every: [55, 120], first: [12, 30], hp: 200, lp: 3800, ref: 6, rolloff: 0.8 }),
  ]),
});

/**
 * Resolve a recorded ambience bed URL cleanly across Web, iOS Capacitor (`capacitor://localhost/...`),
 * Android Capacitor (`https://localhost/...`), and Qiyu local HTTP (`http://127.0.0.1:<port>/...`).
 */
export function resolveSampleBedUrl(file, baseUrl = null) {
  const rel = String(file || '').trim();
  if (!rel) return '';
  if (/^(?:data:|blob:|https?:\/\/|capacitor:\/\/|file:\/\/)/i.test(rel)) return rel;
  const bases = [];
  if (typeof baseUrl === 'string' && baseUrl.trim()) bases.push(baseUrl.trim());
  try {
    if (typeof import.meta !== 'undefined' && typeof import.meta.url === 'string' && import.meta.url) {
      bases.push(import.meta.url);
    }
  } catch (_) {}
  try {
    if (typeof window !== 'undefined' && window.location && window.location.href) {
      bases.push(new URL('./spatial/micro6dof/', window.location.href).href);
    }
  } catch (_) {}
  for (const base of bases) {
    try {
      return new URL(rel, base).href;
    } catch (_) {}
  }
  return rel;
}

export function resolveAmbienceProfile(envId, roomMeta = null) {
  const id = String(envId || '');
  if (PROFILE_BY_ENV[id]) return PROFILE_BY_ENV[id];
  const m = roomMeta?.roomMetrics || null;
  if (m?.isOutdoor) return 'mountain';
  if (m) return 'indoor_window';
  return 'silent';
}

/**
 * Sample vocal speech activity envelope (`dialogue_ducking/1`) at `clipTimeSec` and map to room ambience target gain:
 *   - Paused / muted / 3DGS (`!clipAudible`): `1.0` (full room soundscape).
 *   - Active speech (`act -> 1.0`): `0.26` (clear foreground voice over surf/rain/wind).
 *   - Non-speech clip passage (`act -> 0.0`): `0.68` (room soundscape breathes naturally during dialogue pauses).
 *   - Legacy clip without `dialogue_ducking`: `0.35`.
 */
export function sampleDialogueDuckingGain(dialogueDucking, clipTimeSec = 0, clipAudible = false) {
  if (!clipAudible) return 1.0;
  const dd = dialogueDucking && typeof dialogueDucking === 'object' ? dialogueDucking : null;
  const env = Array.isArray(dd?.envelope) ? dd.envelope : (Array.isArray(dd?.values) ? dd.values : null);
  const hop = Number(dd?.hop_sec ?? dd?.step_sec);
  if (!env || env.length === 0 || !Number.isFinite(hop) || hop <= 0) {
    return 0.35;
  }
  const scale = env.some((x) => Number(x) > 1.001) ? 0.01 : 1.0;
  const t = Math.max(0, Number.isFinite(Number(clipTimeSec)) ? Number(clipTimeSec) : 0);
  const pos = t / hop;
  const i0 = Math.min(env.length - 1, Math.max(0, Math.floor(pos)));
  const i1 = Math.min(env.length - 1, i0 + 1);
  const frac = Math.max(0, Math.min(1, pos - i0));
  const v0 = Math.max(0, Math.min(1, (Number(env[i0]) || 0) * scale));
  const v1 = Math.max(0, Math.min(1, (Number(env[i1]) || 0) * scale));
  const act = v0 * (1 - frac) + v1 * frac;
  const speechDuckGain = Number.isFinite(Number(dd.duck_ambience_gain))
    ? Math.max(0.12, Math.min(0.55, Number(dd.duck_ambience_gain)))
    : 0.26;
  const nonSpeechGain = 0.68;
  return +(nonSpeechGain - (nonSpeechGain - speechDuckGain) * act).toFixed(4);
}

/** Sabine-style RT60 estimate from room metrics, blended with the profile's character. */
export function estimateRoomReverb(profile, roomMeta = null) {
  const [rtBase, wet] = REVERB_BY_PROFILE[profile] || REVERB_BY_PROFILE.silent;
  const m = roomMeta?.roomMetrics || null;
  if (!m || m.isOutdoor) return { rt60: rtBase, wet };
  const w = Math.max(1.5, (Number(m.leftWallDistM) || 2) + (Number(m.rightWallDistM) || 2));
  const d = Math.max(1.5, (Number(m.frontWallDistM) || 2) + (Number(m.backWallDistM) || 1.5));
  const h = Math.max(2.2, Number(m.roomHeightM) || 2.7);
  const V = w * d * h;
  const S = 2 * (w * d + w * h + d * h);
  const alpha = profile === 'cinema' ? 0.55 : (profile === 'ocean' ? 0.18 : 0.28);
  const sabine = (0.161 * V) / Math.max(1, S * alpha);
  return { rt60: Math.min(1.2, Math.max(0.15, 0.5 * sabine + 0.5 * rtBase)), wet };
}

function makeNoiseBuffer(ctx, seconds, kind = 'pink', channels = 2) {
  const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buf = ctx.createBuffer(channels, len, ctx.sampleRate);
  for (let c = 0; c < channels; c++) {
    const d = buf.getChannelData(c);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      if (kind === 'white') {
        d[i] = w * 0.5;
      } else if (kind === 'brown') {
        last = (last + 0.02 * w) / 1.02;
        d[i] = last * 3.5;
      } else {
        // Paul Kellet's refined pink filter
        b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.969 * b2 + w * 0.153852; b3 = 0.8665 * b3 + w * 0.3104856;
        b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
        d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
        b6 = w * 0.115926;
      }
    }
    // Cross-fade the loop seam so the looped buffer never clicks.
    const fade = Math.min(len >> 3, Math.floor(ctx.sampleRate * 0.25));
    for (let i = 0; i < fade; i++) {
      const t = i / fade;
      d[i] = d[i] * t + d[len - fade + i] * (1 - t);
    }
  }
  return buf;
}

function makeImpulseResponse(ctx, rt60) {
  const secs = Math.min(2.0, Math.max(0.25, rt60 * 1.3));
  const len = Math.floor(ctx.sampleRate * secs);
  const ir = ctx.createBuffer(2, len, ctx.sampleRate);
  const decay = Math.log(1000) / Math.max(0.05, rt60); // -60 dB at rt60
  for (let c = 0; c < 2; c++) {
    const d = ir.getChannelData(c);
    for (let i = 0; i < len; i++) {
      const t = i / ctx.sampleRate;
      const early = t < 0.004 ? 0 : 1; // short pre-delay
      d[i] = (Math.random() * 2 - 1) * Math.exp(-decay * t) * early;
    }
  }
  return ir;
}

function setPannerPosition(p, x, y, z, ctx) {
  if (p.positionX) {
    const t = ctx.currentTime;
    p.positionX.setTargetAtTime(x, t, 0.02);
    p.positionY.setTargetAtTime(y, t, 0.02);
    p.positionZ.setTargetAtTime(z, t, 0.02);
  } else if (p.setPosition) {
    p.setPosition(x, y, z);
  }
}

export class SpatialAudioEngine {
  constructor({
    video = null,
    storage = null,
    lowPower = false,
    baseUrl = null,
    remoteUrlResolver = null,
    isLocalBundleShell = null,
    cacheStorage = undefined,
  } = {}) {
    this.video = video;
    // Low-power (mobile perf tier): equal-power panning instead of HRTF convolution, sparser birdsong.
    this.lowPower = Boolean(lowPower);
    this.storage = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    this.baseUrl = baseUrl;
    this.remoteUrlResolver = typeof remoteUrlResolver === 'function' ? remoteUrlResolver : null;
    this.isLocalBundleShell = isLocalBundleShell;
    this._cacheStorage = cacheStorage;
    this._cacheStats = { hits: 0, puts: 0, networkFetches: 0, localBundleReads: 0 };
    this.ctx = null;
    this.enabled = this._readPref();
    this.profile = 'silent';
    this.envId = '';
    this.roomMeta = null;
    this._scene = null; // { out: GainNode, voices: [], timers: [] }
    this._master = null;
    this._ambBus = null;
    this._clip = null; // { src, panner, dry, wet, convolver }
    this._listenerState = null;
    this._unlockTried = false;
    this._ducked = false;
    this._duckGain = 1.0;
    this._lastWindow = [0, 0, -1.6];
    this._samples = {}; // name -> decoded AudioBuffer
    this._sampleLoads = {}; // name -> in-flight Promise
    this._inflightSampleUrl = {}; // name -> primary URL used when load started
    this._serverEpoch = 0;
    this._serverFetchAbort = null;
  }

  setRemoteUrlResolver(resolverFn, { isLocalBundleShell = undefined, retryNow = true } = {}) {
    this.remoteUrlResolver = typeof resolverFn === 'function' ? resolverFn : null;
    if (isLocalBundleShell !== undefined) {
      this.isLocalBundleShell = isLocalBundleShell;
    }
    if (retryNow) {
      this.retryWantedSamples({ serverChanged: true });
    }
  }

  _getServerFetchSignal() {
    if (typeof AbortController === 'undefined') return undefined;
    if (!this._serverFetchAbort || this._serverFetchAbort.signal.aborted) {
      this._serverFetchAbort = new AbortController();
    }
    return this._serverFetchAbort.signal;
  }

  _abortInflightServerFetches() {
    this._serverEpoch += 1;
    if (this._serverFetchAbort) {
      try { this._serverFetchAbort.abort(); } catch (_) {}
      this._serverFetchAbort = null;
    }
  }

  _getCacheStorage() {
    if (this._cacheStorage !== undefined) return this._cacheStorage;
    return typeof caches !== 'undefined' ? caches : null;
  }

  _isInLocalBundleShell(localUrl = '') {
    if (typeof this.isLocalBundleShell === 'function') {
      try { return Boolean(this.isLocalBundleShell()); } catch (_) { return false; }
    }
    if (this.isLocalBundleShell !== null && this.isLocalBundleShell !== undefined) {
      return Boolean(this.isLocalBundleShell);
    }
    return /^(?:capacitor:|file:)/i.test(String(localUrl || ''));
  }

  _resolveSampleCandidateUrls(file) {
    const localUrl = resolveSampleBedUrl(file, this.baseUrl);
    let remoteUrl = '';
    if (typeof this.remoteUrlResolver === 'function') {
      try {
        remoteUrl = String(this.remoteUrlResolver(file) || '').trim();
      } catch (_) {
        remoteUrl = '';
      }
    }
    const inBundleShell = this._isInLocalBundleShell(localUrl);
    const bundledOffline = isOfflineBundledAudioFile(file);

    if (bundledOffline) {
      const out = [];
      if (localUrl) out.push(localUrl);
      if (remoteUrl && remoteUrl !== localUrl) out.push(remoteUrl);
      return { urls: out, bundledOffline, inBundleShell };
    }

    if (inBundleShell) {
      // Non-default audio tracks are omitted from offline client bundles; never hit local www/ (zero 404s!).
      return { urls: remoteUrl ? [remoteUrl] : [], bundledOffline, inBundleShell };
    }

    const out = [];
    if (remoteUrl) out.push(remoteUrl);
    if (localUrl && localUrl !== remoteUrl) out.push(localUrl);
    return { urls: out, bundledOffline, inBundleShell };
  }

  async _persistAudioCacheEntry({ cacheKeyUrl, copy }) {
    if (!cacheKeyUrl || !copy || copy.byteLength <= 0) return;
    const cs = this._getCacheStorage();
    if (!cs || typeof cs.open !== 'function') return;
    try {
      const cache = await cs.open(AUDIO_ASSET_CACHE_NAME);
      await cache.put(
        cacheKeyUrl,
        new Response(copy, {
          status: 200,
          headers: {
            'Content-Type': 'audio/mp4',
            'Content-Length': String(copy.byteLength),
          },
        })
      );
      this._cacheStats.puts += 1;
      if (typeof cache.keys === 'function' && typeof cache.delete === 'function') {
        const keys = await cache.keys();
        if (Array.isArray(keys) && keys.length > MAX_AUDIO_CACHE_ENTRIES) {
          const excess = keys.length - MAX_AUDIO_CACHE_ENTRIES;
          for (let i = 0; i < excess; i++) {
            await cache.delete(keys[i]).catch(() => {});
          }
        }
      }
    } catch (_) {}
  }

  async _evictAudioCacheEntry(cacheKeyUrl) {
    if (!cacheKeyUrl) return;
    const cs = this._getCacheStorage();
    if (!cs || typeof cs.open !== 'function') return;
    try {
      const cache = await cs.open(AUDIO_ASSET_CACHE_NAME);
      if (typeof cache.delete === 'function') {
        await cache.delete(cacheKeyUrl);
      }
    } catch (_) {}
  }

  async _fetchSampleArrayBuffer(spec, { skipCacheRead = false, signal = undefined } = {}) {
    const cacheKeyUrl = buildAudioAssetCacheKeyUrl(spec.file);
    const { urls, bundledOffline, inBundleShell } = this._resolveSampleCandidateUrls(spec.file);
    const cs = this._getCacheStorage();
    const shouldUsePersistentCache = Boolean(
      cacheKeyUrl && cs && typeof cs.open === 'function' && (!bundledOffline || !inBundleShell)
    );

    if (!skipCacheRead && cacheKeyUrl && cs && typeof cs.open === 'function') {
      try {
        const cache = await cs.open(AUDIO_ASSET_CACHE_NAME);
        const hit = await cache.match(cacheKeyUrl);
        if (hit && hit.ok) {
          const hitCt = (hit.headers && typeof hit.headers.get === 'function' && hit.headers.get('content-type')) || '';
          const ab = await hit.arrayBuffer();
          if (ab && ab.byteLength > 0 && !isHtmlOrJsonErrorPayload(ab, hitCt)) {
            this._cacheStats.hits += 1;
            return { ab, fromCache: true, cacheWrite: null, cacheKeyUrl };
          }
          if (typeof cache.delete === 'function') {
            await cache.delete(cacheKeyUrl).catch(() => {});
          }
        }
      } catch (_) {}
    }

    if (!urls.length) {
      const err = new Error('Remote audio server not connected yet');
      err.offlineDeferred = true;
      throw err;
    }

    let lastErr = null;
    for (const url of urls) {
      try {
        const r = await fetch(url, signal ? { signal } : undefined);
        if (!r || !r.ok) {
          lastErr = new Error(`HTTP ${r ? r.status : 0}`);
          continue;
        }
        const ct = (r.headers && typeof r.headers.get === 'function' && r.headers.get('content-type')) || '';
        const ab = await r.arrayBuffer();
        if (!ab || ab.byteLength <= 0 || isHtmlOrJsonErrorPayload(ab, ct)) {
          lastErr = new Error('Invalid or HTML/JSON redirect audio response');
          continue;
        }
        if (bundledOffline && inBundleShell && url === urls[0]) {
          this._cacheStats.localBundleReads += 1;
        } else {
          this._cacheStats.networkFetches += 1;
        }
        // Slice a copy BEFORE AudioContext.decodeAudioData() detaches `ab`, and commit to CacheStorage
        // ONLY after decodeAudioData succeeds so login HTML / truncated payloads can never poison cache!
        const cacheWrite = (shouldUsePersistentCache && /^https?:\/\//i.test(url))
          ? { cacheKeyUrl, copy: ab.slice(0) }
          : null;
        return { ab, fromCache: false, cacheWrite, cacheKeyUrl };
      } catch (err) {
        lastErr = err;
        if (signal && signal.aborted) break;
      }
    }
    throw lastErr || new Error('Failed to fetch audio sample');
  }

  _decodeArrayBuffer(ctxRef, ab) {
    return new Promise((resolve, reject) => {
      if (!ctxRef || typeof ctxRef.decodeAudioData !== 'function') {
        reject(new Error('AudioContext.decodeAudioData unavailable'));
        return;
      }
      let settled = false;
      const ok = (b) => { if (!settled) { settled = true; resolve(b); } };
      const fail = (e) => { if (!settled) { settled = true; reject(e || new Error('decodeAudioData failed')); } };
      try {
        const maybePromise = ctxRef.decodeAudioData(ab, ok, fail);
        if (maybePromise && typeof maybePromise.then === 'function') maybePromise.then(ok, fail);
      } catch (err) {
        fail(err);
      }
    });
  }

  /** Retry any wanted recorded beds / one-shot sprites for the active scene after connecting/switching servers. */
  retryWantedSamples({ serverChanged = false } = {}) {
    if (!this.ctx) return false;
    let triggered = false;
    const wantedNames = new Set(Array.isArray(this._scene?.wants) ? this._scene.wants : []);
    for (const c of ONE_SHOTS_BY_ENV[this.envId] || []) {
      if (c?.sprite) wantedNames.add(c.sprite);
    }

    let needAbortStaleInflight = false;
    for (const name of wantedNames) {
      if (this._samples[name] || !this._sampleLoads[name]) continue;
      const spec = SAMPLE_BEDS[name] || ONE_SHOT_SPRITES[name];
      if (!spec) continue;
      const nextPrimary = this._resolveSampleCandidateUrls(spec.file).urls[0] || '';
      const prevPrimary = this._inflightSampleUrl[name] || '';
      if ((serverChanged || nextPrimary !== prevPrimary) && nextPrimary && nextPrimary !== prevPrimary) {
        needAbortStaleInflight = true;
      }
    }
    if (needAbortStaleInflight) {
      this._abortInflightServerFetches();
      for (const name of Object.keys(this._sampleLoads)) {
        delete this._sampleLoads[name];
        delete this._inflightSampleUrl[name];
      }
    }

    for (const name of wantedNames) {
      if (!this._samples[name] && !this._sampleLoads[name]) {
        this._ensureSample(name);
        triggered = true;
      }
    }
    return triggered;
  }

  /** Fetch + decode a recorded bed once; the live scene swaps its synthetic stand-in when it arrives. */
  _ensureSample(name) {
    const spec = SAMPLE_BEDS[name] || ONE_SHOT_SPRITES[name];
    if (!spec || !this.ctx || this._samples[name] || this._sampleLoads[name] || typeof fetch !== 'function') return;
    const ctxRef = this.ctx;
    const myEpoch = this._serverEpoch;
    const signal = this._getServerFetchSignal();
    const { urls } = this._resolveSampleCandidateUrls(spec.file);
    this._inflightSampleUrl[name] = urls[0] || '';

    const loadPromise = this._fetchSampleArrayBuffer(spec, { skipCacheRead: false, signal })
      .then(async ({ ab, fromCache, cacheWrite, cacheKeyUrl }) => {
        try {
          const buf = await this._decodeArrayBuffer(ctxRef, ab);
          if (cacheWrite) {
            await this._persistAudioCacheEntry(cacheWrite);
          }
          return buf;
        } catch (decodeErr) {
          if (fromCache) {
            await this._evictAudioCacheEntry(cacheKeyUrl);
            const fresh = await this._fetchSampleArrayBuffer(spec, { skipCacheRead: true, signal });
            const freshBuf = await this._decodeArrayBuffer(ctxRef, fresh.ab);
            if (fresh.cacheWrite) {
              await this._persistAudioCacheEntry(fresh.cacheWrite);
            }
            return freshBuf;
          }
          throw decodeErr;
        }
      })
      .then((buf) => {
        if (!buf || !this.ctx || myEpoch !== this._serverEpoch) return;
        this._samples[name] = buf;
        if (this.enabled && this._scene && Array.isArray(this._scene.wants) && this._scene.wants.includes(name)) {
          this._teardownScene(1.5);
          this._buildScene();
        }
      })
      .catch((err) => {
        if (myEpoch !== this._serverEpoch || err?.name === 'AbortError') return;
        if (!err?.offlineDeferred) {
          console.warn('[spatialAudio] recorded bed unavailable, keeping the synthetic one:', name, err?.message || err);
        }
      })
      .finally(() => {
        if (this._sampleLoads[name] === loadPromise) {
          delete this._sampleLoads[name];
          delete this._inflightSampleUrl[name];
        }
      });
    this._sampleLoads[name] = loadPromise;
  }

  _loopSample(name, rate = 1) {
    const spec = SAMPLE_BEDS[name];
    const s = this.ctx.createBufferSource();
    s.buffer = this._samples[name];
    s.loop = true;
    s.playbackRate.value = rate;
    s.loopStart = spec.pad;
    s.loopEnd = spec.pad + spec.loopSec;
    s.start(this.ctx.currentTime + Math.random() * 0.05, spec.pad + Math.random() * spec.loopSec);
    return s;
  }

  _readPref() {
    try {
      const v = this.storage?.getItem(PREF_KEY);
      return v === null || v === undefined ? true : v === '1';
    } catch (_) {
      return true;
    }
  }

  isEnabled() { return this.enabled; }

  setEnabled(on) {
    this.enabled = Boolean(on);
    try { this.storage?.setItem(PREF_KEY, this.enabled ? '1' : '0'); } catch (_) {}
    if (this._master && this.ctx) {
      this._master.gain.setTargetAtTime(this.enabled ? 1 : 0, this.ctx.currentTime, 0.25);
    }
    if (this.enabled && this.ctx && !this._scene) this._buildScene();
    return this.enabled;
  }

  /** Must be called from a user gesture at least once (autoplay policy). Safe to call repeatedly. */
  unlock() {
    try {
      if (!this.ctx) {
        const Ctor = (typeof window !== 'undefined') && (window.AudioContext || window.webkitAudioContext);
        if (!Ctor) return false;
        try {
          // iOS: play through the silent switch like the video does (Audio Session API, Safari 16.4+).
          if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback';
        } catch (_) {}
        this.ctx = new Ctor({ latencyHint: 'playback' });
        this._master = this.ctx.createGain();
        this._master.gain.value = this.enabled ? 1 : 0;
        this._master.connect(this.ctx.destination);
        this._ambBus = this.ctx.createGain();
        this._ambBus.gain.value = 1;
        this._ambBus.connect(this._master);
      }
      if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
      if (this.enabled && !this._scene) this._buildScene();
      return true;
    } catch (err) {
      console.warn('[spatialAudio] unlock failed', err);
      return false;
    }
  }

  setScene(envId, roomMeta = null) {
    const nextProfile = resolveAmbienceProfile(envId, roomMeta);
    const changed = nextProfile !== this.profile || envId !== this.envId;
    this.envId = String(envId || '');
    this.roomMeta = roomMeta;
    if (!changed) return this.profile;
    this.profile = nextProfile;
    if (this.ctx) {
      this._teardownScene(0.8);
      if (this.enabled) this._buildScene();
      this._updateReverb();
    }
    return this.profile;
  }

  _teardownScene(fadeSec = 0.5) {
    const sc = this._scene;
    this._scene = null;
    if (!sc || !this.ctx) return;
    sc.timers.forEach((t) => clearTimeout(t));
    sc.alive = false;
    const t = this.ctx.currentTime;
    sc.out.gain.setTargetAtTime(0, t, fadeSec / 3);
    setTimeout(() => {
      sc.voices.forEach((v) => { try { v.stop?.(); } catch (_) {} try { v.disconnect?.(); } catch (_) {} });
      try { sc.out.disconnect(); } catch (_) {}
    }, Math.ceil(fadeSec * 1000) + 200);
  }

  /** Switch to the cheap equal-power panner on low-end tiers; rebuilds the current scene once. */
  setLowPower(on) {
    const v = Boolean(on);
    if (v === this.lowPower) return this.lowPower;
    this.lowPower = v;
    if (this.ctx && this._scene) {
      this._teardownScene(0.3);
      if (this.enabled) this._buildScene();
    }
    return this.lowPower;
  }

  _hrtf(x, y, z, ref = 2.0, rolloff = 1.0) {
    const p = this.ctx.createPanner();
    p.panningModel = this.lowPower ? 'equalpower' : 'HRTF';
    p.distanceModel = 'inverse';
    p.refDistance = ref;
    p.rolloffFactor = rolloff;
    p.maxDistance = 200;
    setPannerPosition(p, x, y, z, this.ctx);
    return p;
  }

  _loop(buf, rate = 1) {
    const s = this.ctx.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.playbackRate.value = rate;
    s.loopStart = 0;
    s.start(this.ctx.currentTime + Math.random() * 0.05, Math.random() * Math.max(0.1, buf.duration - 0.2));
    return s;
  }

  _buildScene() {
    if (!this.ctx || this.profile === 'silent') return;
    const ctx = this.ctx;
    const out = ctx.createGain();
    out.gain.value = 0;
    out.connect(this._ambBus);
    const sc = { out, voices: [], timers: [], alive: true };
    this._scene = sc;
    const pink = makeNoiseBuffer(ctx, 9, 'pink');
    const brown = makeNoiseBuffer(ctx, 7, 'brown');
    const rnd = (a, b) => a + Math.random() * (b - a);
    const later = (ms, fn) => { const id = setTimeout(() => { if (sc.alive) fn(); }, ms); sc.timers.push(id); };

    const addBed = (buf, { lp = 800, hp = 40, gain = 0.1, pos = null, rate = 1, bp = null, q = 0.7 } = {}) => {
      const s = this._loop(buf, rate);
      let node = s;
      const f1 = ctx.createBiquadFilter(); f1.type = 'highpass'; f1.frequency.value = hp; node.connect(f1); node = f1;
      const f2 = ctx.createBiquadFilter();
      if (bp) { f2.type = 'bandpass'; f2.frequency.value = bp; f2.Q.value = q; } else { f2.type = 'lowpass'; f2.frequency.value = lp; }
      node.connect(f2); node = f2;
      const g = ctx.createGain(); g.gain.value = gain; node.connect(g);
      if (pos) { const p = this._hrtf(pos[0], pos[1], pos[2], 3, 0.6); g.connect(p); p.connect(out); } else { g.connect(out); }
      sc.voices.push(s);
      return { src: s, filter: f2, gain: g };
    };

    // Slowly wandering gain/cutoff, like gusts.
    const wander = (bed, { gMin, gMax, fMin, fMax, every = [1500, 4000] }) => {
      const step = () => {
        const t = ctx.currentTime;
        bed.gain.gain.setTargetAtTime(rnd(gMin, gMax), t, rnd(0.6, 1.6));
        bed.filter.frequency.setTargetAtTime(rnd(fMin, fMax), t, rnd(0.8, 2.0));
        later(rnd(every[0], every[1]), step);
      };
      step();
    };

    const birdPhrase = (pos) => {
      const p = this._hrtf(pos[0], pos[1], pos[2], 6, 0.8);
      p.connect(out);
      const base = rnd(2600, 4200);
      const n = 2 + Math.floor(Math.random() * 4);
      let t = ctx.currentTime + 0.05;
      for (let i = 0; i < n; i++) {
        const o = ctx.createOscillator();
        o.type = 'sine';
        const g = ctx.createGain();
        const dur = rnd(0.06, 0.16);
        const f0 = base * rnd(0.9, 1.15);
        o.frequency.setValueAtTime(f0, t);
        o.frequency.exponentialRampToValueAtTime(f0 * rnd(1.15, 1.5), t + dur * 0.45);
        o.frequency.exponentialRampToValueAtTime(f0 * rnd(0.85, 1.05), t + dur);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(rnd(0.012, 0.03), t + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        o.connect(g); g.connect(p);
        o.start(t); o.stop(t + dur + 0.02);
        t += dur + rnd(0.04, 0.14);
      }
      later((t - ctx.currentTime) * 1000 + 300, () => { try { p.disconnect(); } catch (_) {} });
    };
    const birds = (dirs, every = [3500, 11000]) => {
      if (this.lowPower) every = [every[0] * 2, every[1] * 2];
      const go = () => {
        const d = dirs[Math.floor(Math.random() * dirs.length)];
        const r = rnd(8, 22);
        birdPhrase([d[0] * r + rnd(-2, 2), rnd(2, 6), d[1] * r + rnd(-2, 2)]);
        later(rnd(every[0], every[1]), go);
      };
      later(rnd(800, 3000), go);
    };

    // Recorded beds with a synthetic fallback until (or unless) the recording is decoded.
    const wants = [];
    const sampleBed = (name, { pos = null, gain = 0.3, hp = 200, lp = 14000, rate = 1, ref = 6, rolloff = 0.8 } = {}) => {
      const s = this._loopSample(name, rate);
      const f1 = ctx.createBiquadFilter(); f1.type = 'highpass'; f1.frequency.value = hp;
      const f2 = ctx.createBiquadFilter(); f2.type = 'lowpass'; f2.frequency.value = lp;
      const g = ctx.createGain(); g.gain.value = gain;
      s.connect(f1); f1.connect(f2); f2.connect(g);
      if (pos) { const p = this._hrtf(pos[0], pos[1], pos[2], ref, rolloff); g.connect(p); p.connect(out); } else { g.connect(out); }
      sc.voices.push(s);
    };
    const recorded = (name, beds, syntheticFallback) => {
      wants.push(name);
      if (this._samples[name]) {
        beds.forEach((b) => sampleBed(name, b));
      } else {
        syntheticFallback();
        this._ensureSample(name);
      }
    };
    const birdsRecorded = (beds, syntheticFallback) => recorded('birds', beds, syntheticFallback);

    // One-shot calls (ONE_SHOTS_BY_ENV): one sprite segment per call through its own panner, then a random gap.
    // Until the sprite is decoded a call is simply skipped; nothing synthetic stands in for it.
    sc.calls = [];
    const callsFor = (c) => {
      const spec = ONE_SHOT_SPRITES[c.sprite];
      if (!spec || !Array.isArray(c.pos) || !c.pos.length) return;
      this._ensureSample(c.sprite);
      const every = this.lowPower ? [c.every[0] * 1.5, c.every[1] * 1.5] : c.every;
      const fire = (reschedule = true) => {
        const buf = this._samples[c.sprite];
        if (buf && sc.alive) {
          const seg = spec.segments[Math.floor(Math.random() * spec.segments.length)];
          const p0 = c.pos[Math.floor(Math.random() * c.pos.length)];
          const pnr = this._hrtf(p0[0] + rnd(-3, 3), p0[1] + rnd(-1, 1), p0[2] + rnd(-3, 3), c.ref ?? 8, c.rolloff ?? 0.7);
          const src = ctx.createBufferSource();
          src.buffer = buf;
          src.playbackRate.value = rnd(0.96, 1.04);
          const f1 = ctx.createBiquadFilter(); f1.type = 'highpass'; f1.frequency.value = c.hp ?? 120;
          const f2 = ctx.createBiquadFilter(); f2.type = 'lowpass'; f2.frequency.value = c.lp ?? 12000;
          const g = ctx.createGain(); g.gain.value = (c.gain ?? 0.2) * rnd(0.7, 1.0);
          src.connect(f1); f1.connect(f2); f2.connect(g); g.connect(pnr); pnr.connect(out);
          sc.voices.push(src);
          src.onended = () => {
            const i = sc.voices.indexOf(src);
            if (i >= 0) sc.voices.splice(i, 1);
            try { pnr.disconnect(); } catch (_) {}
          };
          src.start(ctx.currentTime + 0.02, Math.min(seg[0], Math.max(0, buf.duration - 0.1)), seg[1]);
          sc.lastCall = { sprite: c.sprite, at: ctx.currentTime, pos: p0 };
        }
        if (reschedule) later(rnd(every[0], every[1]) * 1000, () => fire(true));
      };
      sc.calls.push(fire);
      later(rnd(c.first?.[0] ?? 8, c.first?.[1] ?? 20) * 1000, () => fire(true));
    };

    const surf = (pos, phase) => {
      const body = addBed(pink, { lp: 500, hp: 60, gain: 0.0, pos });
      const hiss = addBed(makeNoiseBuffer(ctx, 5, 'white'), { lp: 9000, hp: 2500, gain: 0.0, pos });
      const wave = () => {
        const t = ctx.currentTime;
        const swell = rnd(2.4, 3.6);
        const recede = rnd(3.5, 5.5);
        const peak = rnd(0.32, 0.5);
        body.gain.gain.cancelScheduledValues(t);
        body.gain.gain.setTargetAtTime(peak, t, swell / 3);
        body.filter.frequency.setTargetAtTime(1500, t, swell / 3);
        body.gain.gain.setTargetAtTime(0.09, t + swell, recede / 3);
        body.filter.frequency.setTargetAtTime(420, t + swell, recede / 3);
        hiss.gain.gain.cancelScheduledValues(t);
        hiss.gain.gain.setTargetAtTime(0.0, t, 0.2);
        hiss.gain.gain.setTargetAtTime(peak * 0.33, t + swell * 0.9, 0.08);
        hiss.gain.gain.setTargetAtTime(0.0, t + swell * 0.9 + 0.35, rnd(0.7, 1.2));
        later((swell + recede + rnd(0.5, 3)) * 1000, wave);
      };
      later(phase * 1000, wave);
    };

    switch (this.profile) {
      case 'mountain': {
        const bedL = addBed(pink, { bp: 520, q: 0.6, gain: 0.05, pos: [-14, 3, -6] });
        const bedR = addBed(pink, { bp: 640, q: 0.6, gain: 0.05, pos: [14, 3, -10], rate: 0.93 });
        wander(bedL, { gMin: 0.02, gMax: 0.09, fMin: 320, fMax: 900 });
        wander(bedR, { gMin: 0.02, gMax: 0.09, fMin: 320, fMax: 900 });
        addBed(brown, { lp: 160, gain: 0.05 });
        // Open meadow: two decorrelated instances of the recorded chorus left-front and right, a few metres up.
        birdsRecorded([{ pos: [-11, 5, -12], gain: 0.32 }, { pos: [13, 6, -4], gain: 0.26, rate: 0.97 }],
          () => birds([[-0.7, -0.7], [0, -1], [0.7, -0.7], [-1, 0], [1, 0]]));
        break;
      }
      case 'ocean': {
        // Recorded sandy-beach surf (public domain), three decorrelated instances along the shoreline below the
        // balcony; the synthetic swell model stays as the fallback until the recording is decoded.
        recorded('surf', [
          { pos: [-9, -4, -18], gain: 0.6, hp: 60, ref: 3, rolloff: 0.6 },
          { pos: [2, -4, -22], gain: 0.6, hp: 60, ref: 3, rolloff: 0.6, rate: 0.97 },
          { pos: [11, -4, -17], gain: 0.6, hp: 60, ref: 3, rolloff: 0.6, rate: 1.03 },
        ], () => {
          surf([-9, -4, -18], 0.3);
          surf([2, -4, -22], 3.1);
          surf([11, -4, -17], 5.7);
        });
        const breeze = addBed(pink, { bp: 680, q: 0.48, gain: 0.028, pos: [0, 1.8, -8] });
        wander(breeze, { gMin: 0.014, gMax: 0.044, fMin: 380, fMax: 1050 });
        // Pure coastal surf + sea breeze on the open balcony (no birdsong in ocean suite).
        break;
      }
      case 'bedroom_cozy': {
        // Warm, intimate sunlit feminine bedroom: soft plush room hush + delicate sheer-curtain breeze at the window
        // + ultra-gentle warm acoustic air tone (ZERO birdsong!).
        addBed(brown, { lp: 125, gain: 0.022 });
        const curtainAir = addBed(pink, { bp: 560, q: 0.55, gain: 0.016, pos: [0, 0.4, -2.8] });
        wander(curtainAir, { gMin: 0.008, gMax: 0.024, fMin: 340, fMax: 820, every: [2600, 6200] });
        const windowWarmth = addBed(pink, { bp: 1450, q: 0.75, gain: 0.0045, pos: [0.9, 0.6, -2.7], rate: 0.94 });
        wander(windowWarmth, { gMin: 0.002, gMax: 0.007, fMin: 1100, fMax: 1900, every: [3400, 7500] });
        break;
      }
      case 'indoor_window': {
        addBed(brown, { lp: 140, gain: 0.02 });
        // Calm outdoor lake/garden air heard gently through the window (no generic birdsong loop).
        const outside = addBed(pink, { bp: 760, q: 0.45, gain: 0.024, pos: [0, 0.5, -3.2] });
        wander(outside, { gMin: 0.012, gMax: 0.034, fMin: 420, fMax: 1080 });
        break;
      }
      case 'lounge': {
        addBed(brown, { lp: 150, gain: 0.03 });
        // Quiet high-rise sky lounge room tone + soft distant altitude breeze (no birdsong).
        const outside = addBed(pink, { bp: 520, q: 0.55, gain: 0.018, pos: [0, 0.5, -6] });
        wander(outside, { gMin: 0.008, gMax: 0.026, fMin: 300, fMax: 780, every: [2400, 5600] });
        break;
      }
      case 'rain': {
        // Rainy reading room: rain on the garden leaves just outside the glass (recorded, slightly muffled by the
        // window), two decorrelated instances left and right of the window, over a quiet room tone.
        addBed(brown, { lp: 140, gain: 0.02 });
        recorded('rain', [
          { pos: [-1.3, 0.4, -2.6], gain: 0.32, hp: 120, lp: 7000, ref: 2, rolloff: 0.8 },
          { pos: [1.3, 0.4, -2.6], gain: 0.32, hp: 120, lp: 7000, ref: 2, rolloff: 0.8, rate: 0.97 },
        ], () => {
          const hiss = addBed(pink, { bp: 3200, q: 0.5, gain: 0.03, pos: [0, 0.4, -2.6] });
          wander(hiss, { gMin: 0.02, gMax: 0.04, fMin: 2200, fMax: 4200 });
        });
        break;
      }
      case 'night': {
        // Moonlit lake deck: crickets and frogs along the shore (recorded night garden), three decorrelated
        // instances left, right and to the side of the deck; the cabin behind stays quiet.
        recorded('night', [
          { pos: [-9, -1.2, -10], gain: 0.6, hp: 200, ref: 4, rolloff: 0.8 },
          { pos: [10, -1.2, -8], gain: 0.56, hp: 200, ref: 4, rolloff: 0.8, rate: 0.97 },
          { pos: [12, 0.5, 4], gain: 0.36, hp: 200, ref: 4, rolloff: 0.8, rate: 1.03 },
        ], () => {
          const chirps = addBed(pink, { bp: 4600, q: 6, gain: 0.05, pos: [0, 0, -9] });
          wander(chirps, { gMin: 0.02, gMax: 0.06, fMin: 4200, fMax: 5000, every: [300, 900] });
        });
        break;
      }
      case 'snow': {
        // Snowy cabin: the stillness of snow - a quiet room tone and soft, slow gusts of wind beyond the big window,
        // muffled by the glass (no recorded bed: the screened fire-crackle recordings read as rain).
        addBed(brown, { lp: 130, gain: 0.02 });
        const gust = addBed(pink, { bp: 420, q: 0.6, gain: 0.017, pos: [0, 0.3, -2.4] });
        wander(gust, { gMin: 0.006, gMax: 0.031, fMin: 280, fMax: 650, every: [2500, 6500] });
        const hiss = addBed(pink, { bp: 2600, q: 0.7, gain: 0.003, pos: [1.2, 0.6, -2.4], rate: 0.97 });
        wander(hiss, { gMin: 0.001, gMax: 0.005, fMin: 2000, fMax: 3400, every: [3000, 8000] });
        break;
      }
      case 'cinema': {
        addBed(brown, { lp: 110, gain: 0.025 });
        addBed(pink, { hp: 180, lp: 2600, gain: 0.006, pos: [-1.4, 1.8, -1.0] });
        addBed(pink, { hp: 180, lp: 2600, gain: 0.006, pos: [1.4, 1.8, -1.0], rate: 0.97 });
        break;
      }
      default:
        break;
    }
    (ONE_SHOTS_BY_ENV[this.envId] || []).forEach(callsFor);
    sc.wants = wants;
    out.gain.setTargetAtTime(1, ctx.currentTime, 0.8);
  }

  /** Lab/debug: play call `i` of the current scene now (does not change its schedule). */
  debugFireCall(i = 0) {
    const fire = this._scene?.calls?.[i];
    if (typeof fire !== 'function') return false;
    fire(false);
    return true;
  }

  _ensureClipRouting() {
    if (this._clip || !this.ctx || !this.video || this.ctx.state !== 'running') return this._clip;
    try {
      const src = this.ctx.createMediaElementSource(this.video);
      const panner = this._hrtf(...this._lastWindow, 1.6, 0.8);
      const dry = this.ctx.createGain();
      const wet = this.ctx.createGain();
      const convolver = this.ctx.createConvolver();
      src.connect(panner);
      panner.connect(dry);
      panner.connect(convolver);
      convolver.connect(wet);
      // The clip bypasses the ambience master so the ambience toggle never mutes the clip itself.
      dry.connect(this.ctx.destination);
      wet.connect(this.ctx.destination);
      this._clip = { src, panner, dry, wet, convolver };
      this._updateReverb();
    } catch (err) {
      console.warn('[spatialAudio] clip routing unavailable', err);
      this._clip = { failed: true };
    }
    return this._clip;
  }

  _updateReverb() {
    if (!this._clip || this._clip.failed || !this.ctx) return;
    const { rt60, wet } = estimateRoomReverb(this.profile, this.roomMeta);
    this._clip.convolver.buffer = makeImpulseResponse(this.ctx, rt60);
    this._clip.wet.gain.setTargetAtTime(wet, this.ctx.currentTime, 0.2);
    this._reverb = { rt60: +rt60.toFixed(3), wet };
  }

  /**
   * Per-frame update. headPos [x,y,z] metres and headQuat [x,y,z,w] in the same world frame as windowPos.
   * clipAudible: the clip is playing with sound. useClipRouting: Web media path (not the native player).
   */
  update({
    headPos = null,
    headQuat = null,
    windowPos = null,
    clipAudible = false,
    useClipRouting = false,
    clipTimeSec = 0,
    dialogueDucking = null,
  } = {}) {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const L = this.ctx.listener;
    const t = this.ctx.currentTime;
    if (headPos && headQuat) {
      const [qx, qy, qz, qw] = headQuat;
      // Rotate -Z (forward) and +Y (up) by the head quaternion.
      const fx = -(2 * (qx * qz + qw * qy));
      const fy = -(2 * (qy * qz - qw * qx));
      const fz = -(1 - 2 * (qx * qx + qy * qy));
      const ux = 2 * (qx * qy - qw * qz);
      const uy = 1 - 2 * (qx * qx + qz * qz);
      const uz = 2 * (qy * qz + qw * qx);
      if (L.positionX) {
        L.positionX.setTargetAtTime(headPos[0], t, 0.015);
        L.positionY.setTargetAtTime(headPos[1], t, 0.015);
        L.positionZ.setTargetAtTime(headPos[2], t, 0.015);
        L.forwardX.setTargetAtTime(fx, t, 0.015);
        L.forwardY.setTargetAtTime(fy, t, 0.015);
        L.forwardZ.setTargetAtTime(fz, t, 0.015);
        L.upX.setTargetAtTime(ux, t, 0.015);
        L.upY.setTargetAtTime(uy, t, 0.015);
        L.upZ.setTargetAtTime(uz, t, 0.015);
      } else {
        L.setPosition?.(headPos[0], headPos[1], headPos[2]);
        L.setOrientation?.(fx, fy, fz, ux, uy, uz);
      }
      this._listenerState = { pos: headPos.map((v) => +v.toFixed(3)), fwd: [+fx.toFixed(3), +fy.toFixed(3), +fz.toFixed(3)] };
    }
    if (windowPos) this._lastWindow = windowPos.slice(0, 3);
    if (useClipRouting && clipAudible && this.enabled) this._ensureClipRouting();
    if (this._clip && !this._clip.failed && windowPos) setPannerPosition(this._clip.panner, windowPos[0], windowPos[1], windowPos[2], this.ctx);
    const duck = Boolean(clipAudible);
    const targetDuckGain = sampleDialogueDuckingGain(dialogueDucking, clipTimeSec, duck);
    if ((duck !== this._ducked || Math.abs(targetDuckGain - this._duckGain) >= 0.018) && this._ambBus) {
      const tau = targetDuckGain < this._duckGain ? 0.14 : 0.45;
      this._ducked = duck;
      this._duckGain = targetDuckGain;
      this._ambBus.gain.setTargetAtTime(targetDuckGain, t, tau);
    }
  }

  getDebugState() {
    return {
      enabled: this.enabled,
      ctxState: this.ctx?.state || 'none',
      profile: this.profile,
      envId: this.envId,
      voices: this._scene ? this._scene.voices.length : 0,
      recorded: Object.keys(this._samples),
      cacheStats: { ...this._cacheStats },
      sceneWants: this._scene?.wants || [],
      calls: (ONE_SHOTS_BY_ENV[this.envId] || []).map((c) => c.sprite),
      lastCall: this._scene?.lastCall || null,
      clipRouted: Boolean(this._clip && !this._clip.failed),
      clipRoutingFailed: Boolean(this._clip?.failed),
      lowPower: this.lowPower,
      ducked: this._ducked,
      duckGain: this._duckGain,
      reverb: this._reverb || null,
      listener: this._listenerState,
      window: this._lastWindow,
    };
  }
}
