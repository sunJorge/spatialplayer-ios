/**
 * Spatial v2 Self-Hosted `@capgo/capacitor-updater` Client, Ed25519 Manifest Verification,
 * Broken-Bundle Rollback Guard, Reload Query Persistence & Version Badge (`public/spatial/v2/appUpdater.js`).
 */

import {
  NATIVE_SHELL_MIN_VERSION,
  BUNDLE_VERSION,
  BUNDLE_CHANNEL,
  BUNDLE_LABEL,
  BUNDLE_BUILT_AT,
  SIMULATE_BOOT_FAILURE,
  APP_UPDATE_KEY_ID,
  APP_UPDATE_PUBLIC_KEY_RAW_HEX
} from './appUpdateConfig.js';
import { isNativeCapacitorShell } from './settingsSheet.js';

export const RELOAD_QUERY_KEY = 'spatial_updater_reload_query';
export const STAGED_THIS_SESSION_KEY = 'spatial_updater_staged_session';
export const PROMOTING_SESSION_KEY = 'spatial_updater_promoting';
export const LAST_FAILED_KEY = 'spatial_updater_last_failed';
export const FAILED_BLACKLIST_KEY = 'spatial_updater_failed_blacklist';
export const UPDATE_CHANNEL_STORAGE_KEY = 'spatial_v2_update_channel';
export const RELOAD_QUERY_TTL_MS = 60000;

export const LIVE_HASH_PATHS = [
  '/index.html',
  '/spatial/v2/app.js',
  '/spatial/v2/appUpdater.js',
  '/spatial/v2/appUpdateConfig.js',
  '/spatial/v2/layerMeshRenderer.js',
  '/spatial/v2/farFillShader.js',
  '/spatial/v2/headpose.js',
  '/spatial/v2/renditionSelector.js'
];

function safeGet(st, k) { try { return st?.getItem?.(k) ?? null; } catch (_) { return null; } }
function safeSet(st, k, v) { try { st?.setItem?.(k, v); } catch (_) {} }
function safeDel(st, k) { try { st?.removeItem?.(k); } catch (_) {} }

function hexToBytes(hex) {
  const s = String(hex || '').trim();
  if (!s || s.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(s)) return null;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function decodeSignatureBytes(sigRaw) {
  const s = String(sigRaw || '').trim();
  if (!s) return null;
  if (/^[0-9a-fA-F]{128}$/.test(s)) return hexToBytes(s);
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) return null;
  try {
    if (typeof atob === 'function') {
      const bin = atob(padded);
      if (bin.length !== 64) return null;
      const out = new Uint8Array(64);
      for (let i = 0; i < 64; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(padded, 'base64');
      return buf.length === 64 ? new Uint8Array(buf) : null;
    }
  } catch (_) {}
  return null;
}

export function buildCanonicalManifestMessage({ channel, version, minNativeVersion, sha256 }) {
  return [
    'spatial-app-update-v1',
    `channel=${String(channel || '').trim()}`,
    `version=${String(version || '').trim()}`,
    `minNativeVersion=${String(minNativeVersion || '').trim()}`,
    `sha256=${String(sha256 || '').trim().toLowerCase()}`
  ].join('\n');
}

// Lazy RFC 8032 Ed25519 curve arithmetic using BigInt() calls (esbuild target=chrome80 clean)
let ed25519Ctx = null;
function getEd25519Ctx() {
  if (ed25519Ctx) return ed25519Ctx;
  const BI = BigInt;
  const B0 = BI(0);
  const B1 = BI(1);
  const B2 = BI(2);
  const P = (B1 << BI(255)) - BI(19);
  const L = (B1 << BI(252)) + BI('27742317777372353535851937790883648493');
  const mod = (a, m = P) => { const r = a % m; return r < B0 ? r + m : r; };
  const modPow = (base, exp, m = P) => {
    let res = B1, b = mod(base, m), e = exp;
    while (e > B0) { if ((e & B1) === B1) res = mod(res * b, m); b = mod(b * b, m); e >>= B1; }
    return res;
  };
  const modInv = (a, m = P) => modPow(a, m - B2, m);
  const D = mod(BI(-121665) * modInv(BI(121666)));
  const D2 = mod(D * B2);
  const SQRT_M1 = modPow(B2, (P - B1) >> B2);

  const recoverX = (y, sign) => {
    const y2 = mod(y * y), u = mod(y2 - B1), v = mod(D * y2 + B1);
    const v3 = mod(mod(v * v) * v), v7 = mod(mod(v3 * v3) * v);
    let x = mod(mod(u * v3) * modPow(mod(u * v7), (P - BI(5)) >> BI(3)));
    const vx2 = mod(v * mod(x * x));
    if (vx2 !== u) {
      if (vx2 === mod(-u)) x = mod(x * SQRT_M1);
      else return null;
    }
    if (x === B0 && sign === 1) return null;
    return Number(x & B1) !== sign ? P - x : x;
  };

  const decodePoint = (bytes) => {
    if (!bytes || bytes.length !== 32) return null;
    let y = B0;
    for (let i = 0; i < 32; i++) y |= BI(i === 31 ? bytes[31] & 0x7f : bytes[i]) << BI(i * 8);
    if (y >= P) return null;
    const x = recoverX(y, (bytes[31] >>> 7) & 1);
    return x === null ? null : { X: x, Y: y, Z: B1, T: mod(x * y) };
  };

  const pointAdd = (p1, p2) => {
    const a = mod((p1.Y - p1.X) * (p2.Y - p2.X)), b = mod((p1.Y + p1.X) * (p2.Y + p2.X));
    const c = mod(mod(p1.T * D2) * p2.T), d = mod(mod(p1.Z * B2) * p2.Z);
    const e = mod(b - a), f = mod(d - c), g = mod(d + c), h = mod(b + a);
    return { X: mod(e * f), Y: mod(g * h), Z: mod(f * g), T: mod(e * h) };
  };

  const scalarMult = (pt, scalar) => {
    let acc = { X: B0, Y: B1, Z: B1, T: B0 }, cur = pt, s = scalar;
    while (s > B0) { if ((s & B1) === B1) acc = pointAdd(acc, cur); cur = pointAdd(cur, cur); s >>= B1; }
    return acc;
  };

  const decodeLE = (bytes) => {
    let n = B0;
    for (let i = 0; i < bytes.length; i++) n |= BI(bytes[i]) << BI(i * 8);
    return n;
  };

  const by = mod(BI(4) * modInv(BI(5))), bx = recoverX(by, 0);
  ed25519Ctx = { B0, L, mod, decodePoint, pointAdd, scalarMult, decodeLE, BASE: { X: bx, Y: by, Z: B1, T: mod(bx * by) } };
  return ed25519Ctx;
}

export async function verifyEd25519Rfc8032(pubBytes, sigBytes, msgBytes) {
  const subtle = globalThis?.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') return false;
  const ctx = getEd25519Ctx();
  const sScalar = ctx.decodeLE(sigBytes.subarray(32, 64));
  if (sScalar >= ctx.L) return false;
  const R = ctx.decodePoint(sigBytes.subarray(0, 32));
  const A = ctx.decodePoint(pubBytes);
  if (!R || !A) return false;

  const hashInput = new Uint8Array(64 + msgBytes.length);
  hashInput.set(sigBytes.subarray(0, 32), 0);
  hashInput.set(pubBytes, 32);
  hashInput.set(msgBytes, 64);
  const digest = new Uint8Array(await subtle.digest('SHA-512', hashInput));
  const k = ctx.mod(ctx.decodeLE(digest), ctx.L);
  const lhs = ctx.scalarMult(ctx.BASE, sScalar);
  const rhs = ctx.pointAdd(R, ctx.scalarMult(A, k));
  return (
    ctx.mod(lhs.X * rhs.Z - rhs.X * lhs.Z) === ctx.B0 &&
    ctx.mod(lhs.Y * rhs.Z - rhs.Y * lhs.Z) === ctx.B0
  );
}

export async function verifyManifestSignatureEd25519(
  manifest,
  publicKeyRawHex = APP_UPDATE_PUBLIC_KEY_RAW_HEX,
  options = {}
) {
  if (!manifest || typeof manifest !== 'object') return false;
  const channel = String(manifest.channel || '').trim();
  const version = String(manifest.version || '').trim();
  const url = String(manifest.url || '').trim();
  const minNativeVersion = String(manifest.minNativeVersion || '').trim();
  const sha256 = String(manifest.sha256 || '').trim().toLowerCase();
  const signature = String(manifest.signature || '').trim();
  if (!channel || !version || !url || !minNativeVersion || !signature) return false;
  if (!/^[0-9a-f]{64}$/.test(sha256)) return false;

  const pubBytes = hexToBytes(publicKeyRawHex);
  const sigBytes = decodeSignatureBytes(signature);
  if (!pubBytes || pubBytes.length !== 32 || !sigBytes || sigBytes.length !== 64) return false;

  const msgBytes = new TextEncoder().encode(
    buildCanonicalManifestMessage({ channel, version, minNativeVersion, sha256 })
  );
  const subtle = globalThis?.crypto?.subtle;
  if (subtle && !options.forceFallback) {
    try {
      const key = await subtle.importKey('raw', pubBytes, { name: 'Ed25519' }, false, ['verify']);
      return Boolean(await subtle.verify({ name: 'Ed25519' }, key, sigBytes, msgBytes));
    } catch (_) {}
  }
  try {
    return await verifyEd25519Rfc8032(pubBytes, sigBytes, msgBytes);
  } catch (_) {
    return false;
  }
}

function parseSemverParts(ver) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/i.exec(String(ver || '').trim());
  return m ? { core: [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0)], pre: m[4] ? m[4].split('.') : [] } : null;
}

export function compareSemver(a, b) {
  const pa = parseSemverParts(a) || { core: [0, 0, 0], pre: [] };
  const pb = parseSemverParts(b) || { core: [0, 0, 0], pre: [] };
  for (let i = 0; i < 3; i++) if (pa.core[i] !== pb.core[i]) return pa.core[i] > pb.core[i] ? 1 : -1;
  if (!pa.pre.length || !pb.pre.length) return pa.pre.length === pb.pre.length ? 0 : (pa.pre.length ? -1 : 1);
  for (let i = 0, len = Math.max(pa.pre.length, pb.pre.length); i < len; i++) {
    if (i >= pa.pre.length || i >= pb.pre.length) return i >= pa.pre.length ? -1 : 1;
    const ai = pa.pre[i], bi = pb.pre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai), bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) > Number(bi) ? 1 : -1;
    return aNum !== bNum ? (aNum ? -1 : 1) : (ai < bi ? -1 : 1);
  }
  return 0;
}

export function isMinNativeVersionSatisfied(nativeVersion, minNativeVersion) {
  const minStr = String(minNativeVersion || '').trim();
  if (!minStr) return true;
  if (!parseSemverParts(nativeVersion) || !parseSemverParts(minStr)) return false;
  return compareSemver(nativeVersion, minStr) >= 0;
}

export function resolveEffectiveSearchString(win = globalThis.window) {
  const rawSearch = String(win?.location?.search || win?.__SPATIAL_NATIVE_LAUNCH_QUERY || '');
  const ls = win?.localStorage || globalThis.localStorage;
  const inNative =
    isNativeCapacitorShell(win || globalThis) ||
    Boolean((win || globalThis)?.Capacitor?.Plugins?.CapacitorUpdater);

  if (rawSearch && rawSearch !== '?') {
    if (inNative) safeSet(ls, RELOAD_QUERY_KEY, JSON.stringify({ search: rawSearch, savedAt: Date.now() }));
    return rawSearch;
  }
  const savedRaw = safeGet(ls, RELOAD_QUERY_KEY);
  if (savedRaw) {
    try {
      const parsed = JSON.parse(savedRaw);
      const ageMs = Date.now() - Number(parsed?.savedAt || 0);
      if (parsed?.search && ageMs >= 0 && ageMs <= RELOAD_QUERY_TTL_MS) return String(parsed.search);
    } catch (_) {}
    safeDel(ls, RELOAD_QUERY_KEY);
  }
  return '';
}

function readJsonMap(storage, key) {
  const raw = safeGet(storage, key);
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch (_) {
    return {};
  }
}

function recordFailedBundle(ls, bundle) {
  const sha256 = String(bundle?.checksum || bundle?.sha256 || '').trim().toLowerCase();
  const version = String(bundle?.version || '').trim();
  const entry = {
    id: String(bundle?.id || ''),
    version,
    sha256,
    status: String(bundle?.status || 'error'),
    failedAt: new Date().toISOString()
  };
  safeSet(ls, LAST_FAILED_KEY, JSON.stringify(entry));
  const blacklist = readJsonMap(ls, FAILED_BLACKLIST_KEY);
  if (sha256) blacklist[sha256] = entry;
  if (version) blacklist[version] = entry;
  safeSet(ls, FAILED_BLACKLIST_KEY, JSON.stringify(blacklist));
  return entry;
}

let cachedScriptHashes = null;
let cachedScriptHashesPromise = null;

export function computeLiveScriptHashes(paths = LIVE_HASH_PATHS) {
  if (cachedScriptHashesPromise) return cachedScriptHashesPromise;
  cachedScriptHashesPromise = (async () => {
    const subtle = globalThis?.crypto?.subtle;
    if (typeof fetch !== 'function' || !subtle || typeof subtle.digest !== 'function') {
      cachedScriptHashes = {};
      return cachedScriptHashes;
    }
    const entries = await Promise.all(
      paths.map(async (p) => {
        try {
          const resp = await fetch(p, { cache: 'no-store' });
          if (!resp.ok) return [p, null];
          const hash = new Uint8Array(await subtle.digest('SHA-256', await resp.arrayBuffer()));
          return [p, bytesToHex(hash)];
        } catch (_) {
          return [p, null];
        }
      })
    );
    cachedScriptHashes = Object.fromEntries(entries);
    return cachedScriptHashes;
  })();
  return cachedScriptHashesPromise;
}

export async function notifyNativeAppReady(updaterController) {
  if (!updaterController) return null;
  if (updaterController.appReadyNotified) return updaterController.appReadyResult;
  if (updaterController.plugin && typeof updaterController.plugin.notifyAppReady === 'function') {
    updaterController.appReadyResult = await updaterController.plugin.notifyAppReady();
  } else {
    updaterController.appReadyResult = { ok: true, native: false };
  }
  updaterController.appReadyNotified = true;
  updaterController.updateBadge();
  return updaterController.appReadyResult;
}

export async function initUpdaterAtBoot({ params, plugin } = {}) {
  const activePlugin =
    plugin !== undefined ? plugin : globalThis?.Capacitor?.Plugins?.CapacitorUpdater || null;
  const ls = globalThis?.localStorage;
  const ss = globalThis?.sessionStorage;
  const doc = globalThis?.document;

  const simulateFailure =
    SIMULATE_BOOT_FAILURE === true ||
    globalThis.__SPATIAL_SIMULATE_BOOT_FAILURE === true ||
    params?.get?.('simulateBootFailure') === '1';

  if (simulateFailure) {
    const failMsg = `启动失败 (故障包 ${BUNDLE_VERSION}) — 等待自动回滚…`;
    const badgeEl = doc?.getElementById?.('spatial-v2-version-badge');
    if (badgeEl) {
      Object.assign(badgeEl.style, {
        display: 'block',
        background: 'rgba(127, 29, 29, 0.92)',
        borderColor: 'rgba(248, 113, 113, 0.85)',
        color: '#fecaca'
      });
      badgeEl.textContent = failMsg;
    }
    const statusEl = doc?.getElementById?.('spatial-v2-status');
    if (statusEl) { statusEl.textContent = failMsg; statusEl.classList.add('error'); }
    throw new Error(`Simulated startup failure in bundle ${BUNDLE_VERSION}`);
  }

  let current = null, pendingNextBundle = null, rolledBackThisBoot = false, lastFailedBundle = null;
  const savedLastFailed = safeGet(ls, LAST_FAILED_KEY);
  if (savedLastFailed) { try { lastFailedBundle = JSON.parse(savedLastFailed); } catch (_) {} }

  if (activePlugin) {
    const failedRes = await Promise.resolve(activePlugin.getFailedUpdate?.()).catch(() => null);
    if (failedRes?.bundle) {
      lastFailedBundle = recordFailedBundle(ls, failedRes.bundle);
      rolledBackThisBoot = true;
    }
    current = await Promise.resolve(activePlugin.current?.()).catch(() => null);
    pendingNextBundle = await Promise.resolve(activePlugin.getNextBundle?.()).catch(() => null);

    const stagedThisSession = safeGet(ss, STAGED_THIS_SESSION_KEY);
    const promotingId = safeGet(ss, PROMOTING_SESSION_KEY);
    if (promotingId && current?.bundle?.id === promotingId) {
      safeDel(ss, PROMOTING_SESSION_KEY);
    } else if (
      pendingNextBundle?.id &&
      pendingNextBundle.status !== 'error' &&
      pendingNextBundle.id !== current?.bundle?.id &&
      stagedThisSession !== pendingNextBundle.id &&
      promotingId !== pendingNextBundle.id
    ) {
      const qs = params?.toString?.() || '';
      if (qs) safeSet(ls, RELOAD_QUERY_KEY, JSON.stringify({ search: `?${qs}`, savedAt: Date.now() }));
      safeSet(ss, PROMOTING_SESSION_KEY, pendingNextBundle.id);
      Promise.resolve(activePlugin.reload?.()).catch(() => {});
      const reloadingCtrl = { reloadingToPendingNext: true, pendingBundle: pendingNextBundle, hasNativePlugin: true, plugin: activePlugin };
      if (typeof window !== 'undefined') window.__spatialV2Updater = reloadingCtrl;
      return reloadingCtrl;
    }
  }

  const paramChannel = params?.get?.('channel') ? String(params.get('channel')).trim() : '';
  if (paramChannel) safeSet(ls, UPDATE_CHANNEL_STORAGE_KEY, paramChannel);
  const initialChannel = paramChannel || safeGet(ls, UPDATE_CHANNEL_STORAGE_KEY) || 'dev';

  const controller = {
    reloadingToPendingNext: false, hasNativePlugin: Boolean(activePlugin), plugin: activePlugin,
    channel: initialChannel, current, pendingNextBundle, stagedNextBundle: null,
    lastFailedBundle, rolledBackThisBoot, appReadyNotified: false, appReadyResult: null,
    checkStatus: 'idle', checkError: null, lastCheckedAt: null, latestManifest: null,
    badgeText: '', checkPromise: null,

    getEffectiveState() {
      const curBundle = this.current?.bundle || null;
      const nonBuiltinNative = Boolean(curBundle?.id && curBundle.id !== 'builtin');
      const isOta = nonBuiltinNative || Boolean(BUNDLE_CHANNEL && BUNDLE_CHANNEL !== 'builtin');
      const effectiveVersion = nonBuiltinNative ? String(curBundle.version || BUNDLE_VERSION) : BUNDLE_VERSION;
      const nativeVersion = String(this.current?.native || NATIVE_SHELL_MIN_VERSION || '1.0.0').trim();
      return { curBundle, nonBuiltinNative, isOta, effectiveVersion, nativeVersion };
    },

    updateBadge() {
      const { isOta, effectiveVersion } = this.getEffectiveState();
      let text = `SpatialPlayer · Bundle v${effectiveVersion} [${isOta ? 'OTA' : 'builtin'}]`;
      if (BUNDLE_LABEL) text += ` · ${BUNDLE_LABEL}`;
      if (this.rolledBackThisBoot && this.lastFailedBundle?.version) {
        text += ` [已回滚故障包 ${this.lastFailedBundle.version}]`;
      }
      if (this.checkStatus === 'staged_next' && this.stagedNextBundle?.version) {
        text += ` [已就绪待重启切换 → v${this.stagedNextBundle.version}]`;
      }
      this.badgeText = text;
      const badgeEl = doc?.getElementById?.('spatial-v2-version-badge');
      if (badgeEl) badgeEl.textContent = text;
      return text;
    },

    notifyReady() { return notifyNativeAppReady(this); },
    computeScriptHashes() { return computeLiveScriptHashes(); },
    waitForCheck() { return this.checkPromise ? this.checkPromise : Promise.resolve(this.getSummary()); },

    async checkAndStageUpdate(opts = {}) {
      const finish = (status, err = null) => {
        this.checkStatus = status;
        this.checkError = err;
        this.updateBadge();
        return this.getSummary();
      };
      this.channel = String(
        opts.channel || params?.get?.('channel') || safeGet(ls, UPDATE_CHANNEL_STORAGE_KEY) || this.channel || 'dev'
      ).trim() || 'dev';
      if (!opts.force && params?.get?.('skipUpdateCheck') === '1') return finish('skipped');

      if (this.plugin && typeof this.plugin.current === 'function') {
        this.current = (await Promise.resolve(this.plugin.current()).catch(() => null)) || this.current;
      }
      const { curBundle, nonBuiltinNative, effectiveVersion, nativeVersion } = this.getEffectiveState();
      const rawServer = String(opts.serverUrl || '').trim();
      let baseOrigin = '';
      let embeddedToken = '';
      if (rawServer) {
        try {
          const candidate = /^https?:\/\//i.test(rawServer) ? rawServer : `https://${rawServer}`;
          const parsedSrv = new URL(candidate);
          baseOrigin = parsedSrv.origin.replace(/\/+$/, '');
          embeddedToken = String(parsedSrv.searchParams.get('k') || '').trim();
        } catch (_) {
          baseOrigin = rawServer.split(/[?#]/)[0].replace(/\/+$/, '');
        }
      }
      const authToken = String(opts.authToken || embeddedToken || '').trim();
      let manifestUrl;
      if (baseOrigin) {
        const mUrl = new URL('/api/spatial/v2/app-update/manifest.json', `${baseOrigin}/`);
        mUrl.searchParams.set('channel', this.channel);
        if (authToken) mUrl.searchParams.set('k', authToken);
        manifestUrl = mUrl.href;
      } else {
        const q = new URLSearchParams({ channel: this.channel });
        if (authToken) q.set('k', authToken);
        manifestUrl = `/api/spatial/v2/app-update/manifest.json?${q.toString()}`;
      }

      this.checkStatus = 'checking';
      this.checkError = null;
      this.lastCheckedAt = new Date().toISOString();

      let rawJson;
      try {
        const resp = await fetch(manifestUrl, { cache: 'no-store' });
        if (resp.status === 404 || resp.status === 204) return finish('no_manifest');
        if (!resp.ok) return finish('fetch_failed', `HTTP ${resp.status}`);
        rawJson = await resp.json();
      } catch (err) {
        return finish('fetch_failed', String(err?.message || err));
      }

      const manifest = rawJson && typeof rawJson.manifest === 'object' && rawJson.manifest !== null ? rawJson.manifest : rawJson;
      if (!manifest || manifest.available === false || !manifest.version) return finish('no_manifest');
      this.latestManifest = manifest;

      const manifestVersion = String(manifest.version || '').trim();
      const manifestSha = String(manifest.sha256 || '').trim().toLowerCase();
      const activeChecksum = String(curBundle?.checksum || '').trim().toLowerCase();

      if (manifestVersion === effectiveVersion && (!nonBuiltinNative || !activeChecksum || activeChecksum === manifestSha)) {
        return finish('up_to_date');
      }
      const allowDowngrade = Boolean(opts.allowDowngrade) || params?.get?.('allowDowngrade') === '1';
      if (!allowDowngrade && parseSemverParts(manifestVersion) && parseSemverParts(effectiveVersion) && compareSemver(manifestVersion, effectiveVersion) < 0) {
        return finish('up_to_date');
      }
      if (!isMinNativeVersionSatisfied(nativeVersion, manifest.minNativeVersion)) {
        return finish('skipped_min_native');
      }

      const allowRetry = Boolean(opts.allowRetryFailed) || params?.get?.('allowRetryFailed') === '1';
      const blacklist = readJsonMap(ls, FAILED_BLACKLIST_KEY);
      if (!allowRetry && ((manifestSha && blacklist[manifestSha]) || blacklist[manifestVersion])) {
        return finish('skipped_failed_blacklist');
      }

      if (!(await verifyManifestSignatureEd25519(manifest, opts.publicKeyRawHex))) {
        return finish('signature_invalid');
      }
      if (!this.plugin || typeof this.plugin.download !== 'function') {
        return finish('verified_no_plugin');
      }

      const baseHref = baseOrigin ? `${baseOrigin}/` : globalThis?.location?.href || 'http://localhost/';
      const resolvedZip = new URL(manifest.url, baseHref);
      if (authToken && (!baseOrigin || resolvedZip.origin === baseOrigin)) {
        resolvedZip.searchParams.set('k', authToken);
      }
      const zipUrl = resolvedZip.href;
      try {
        const downloaded = await this.plugin.download({ url: zipUrl, version: manifestVersion, checksum: manifestSha });
        await this.plugin.next({ id: downloaded.id });
        safeSet(ss, STAGED_THIS_SESSION_KEY, downloaded.id);
        this.stagedNextBundle = { id: downloaded.id, version: manifestVersion, sha256: manifestSha };
        this.pendingNextBundle = downloaded;
        return finish('staged_next');
      } catch (err) {
        return finish('download_failed', String(err?.message || err));
      }
    },

    startBackgroundCheck({ serverUrl, authToken } = {}) {
      const done = (st) => { this.checkStatus = st; this.updateBadge(); return (this.checkPromise = Promise.resolve(this.getSummary())); };
      if (params?.get?.('skipUpdateCheck') === '1') return done('skipped');
      const explicitWeb = params?.get?.('checkUpdate') === '1' || Boolean(params?.get?.('channel'));
      if (!this.hasNativePlugin && !explicitWeb) return done('not_native');
      this.checkPromise = this.checkAndStageUpdate({ serverUrl, authToken });
      return this.checkPromise;
    },

    getSummary() {
      const { curBundle, isOta, effectiveVersion, nativeVersion } = this.getEffectiveState();
      return {
        bundleVersion: BUNDLE_VERSION, bundleChannel: BUNDLE_CHANNEL, bundleLabel: BUNDLE_LABEL,
        bundleBuiltAt: BUNDLE_BUILT_AT, minNativeShellVersion: NATIVE_SHELL_MIN_VERSION, keyId: APP_UPDATE_KEY_ID,
        effectiveVersion, source: isOta ? 'ota' : 'builtin', isOta,
        nativePluginAvailable: this.hasNativePlugin, nativeVersion, currentBundle: curBundle,
        nextBundle: this.stagedNextBundle || this.pendingNextBundle || null,
        stagedNextBundle: this.stagedNextBundle, lastFailedBundle: this.lastFailedBundle,
        rolledBackThisBoot: this.rolledBackThisBoot, failedBlacklist: readJsonMap(ls, FAILED_BLACKLIST_KEY),
        appReadyNotified: this.appReadyNotified, channel: this.channel,
        checkStatus: this.checkStatus, checkError: this.checkError, lastCheckedAt: this.lastCheckedAt,
        manifest: this.latestManifest, badgeText: this.badgeText, scriptHashes: cachedScriptHashes
      };
    },

    async getSummaryAsync() {
      await computeLiveScriptHashes();
      return this.getSummary();
    }
  };

  controller.updateBadge();
  if (typeof window !== 'undefined' && window.location) {
    computeLiveScriptHashes();
    window.__spatialV2Updater = controller;
  }
  return controller;
}
