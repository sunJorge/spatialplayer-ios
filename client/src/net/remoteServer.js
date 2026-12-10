/**
 * Remote Tunnel / LAN Server URL Parser, Persistence & Native iOS Proxy Coordinator
 * (`client/src/net/remoteServer.js`).
 *
 * Pure ESM with ZERO required DOM globals so Node.js unit tests can import and verify every helper directly.
 */

export const SERVER_URL_STORAGE_KEY = "spatial_v2_server_url";
export const SERVER_TOKEN_STORAGE_KEY = "spatial_v2_server_token";
export const DEFAULT_SERVER_ORIGIN = "https://192.168.1.3:8793";

/**
 * Returns true for empty, loopback, `.local` mDNS, or RFC1918/link-local LAN hostnames;
 * returns false for public domains (e.g. `*.trycloudflare.com`).
 */
export function isLanHostname(hostname) {
  const h = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h.endsWith(".local")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

/**
 * Parses a user-entered server address (LAN IP/URL or Cloudflare Tunnel URL with optional `?k=` token).
 */
export function parseServerUrlInput(rawInput, fallbackOrigin = DEFAULT_SERVER_ORIGIN) {
  const rawStr = String(rawInput ?? "");
  const trimmed = rawStr.trim();
  const fallbackTrimmed = String(fallbackOrigin || DEFAULT_SERVER_ORIGIN).trim() || DEFAULT_SERVER_ORIGIN;
  const source = trimmed || fallbackTrimmed;

  let candidate = source;
  if (!/^https?:\/\//i.test(candidate)) {
    if (/^(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(candidate)) {
      candidate = `http://${candidate}`;
    } else {
      candidate = `https://${candidate}`;
    }
  }

  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) {
      throw new Error("Missing hostname");
    }
    const origin = parsed.origin.replace(/\/+$/, "");
    const hostname = parsed.hostname;
    const token = (parsed.searchParams.get("k") || "").trim();
    const hasToken = Boolean(token);
    const isRemote = !isLanHostname(hostname);
    const displayUrl = hasToken ? `${origin}/?k=${token}` : origin;
    return {
      ok: true,
      rawInput: rawStr,
      origin,
      hostname,
      token,
      hasToken,
      isRemote,
      displayUrl,
    };
  } catch (err) {
    let fbOrigin = DEFAULT_SERVER_ORIGIN;
    let fbHost = "192.168.1.3";
    try {
      const fb = new URL(
        /^https?:\/\//i.test(fallbackTrimmed) ? fallbackTrimmed : `https://${fallbackTrimmed}`,
      );
      fbOrigin = fb.origin.replace(/\/+$/, "");
      fbHost = fb.hostname;
    } catch (_) {}
    return {
      ok: false,
      error: err?.message || String(err),
      rawInput: rawStr,
      origin: fbOrigin,
      hostname: fbHost,
      token: "",
      hasToken: false,
      isRemote: !isLanHostname(fbHost),
      displayUrl: fbOrigin,
    };
  }
}

/**
 * Extracts a clean `protocol//host[:port]` origin from any server URL input
 * (stripping any path, `?k=` query string, hash, or trailing slash).
 */
export function extractCleanOrigin(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return "";
  const candidate = /^https?:\/\//i.test(raw)
    ? raw
    : /^(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(raw)
      ? `http://${raw}`
      : `https://${raw}`;
  try {
    const u = new URL(candidate);
    if (!u.hostname) return "";
    return u.origin.replace(/\/+$/, "");
  } catch (_) {
    return "";
  }
}

/**
 * Cleanly attaches `k=<token>` as a query parameter (preserving existing query params
 * such as `?channel=dev`), without ever concatenating `/?k=TOKEN/path`.
 * When `targetOrigin` is supplied, only attaches the token to matching-origin URLs.
 */
export function appendAuthTokenToUrl(urlStr, token, { targetOrigin = "" } = {}) {
  const raw = String(urlStr || "").trim();
  const tok = String(token || "").trim();
  if (!raw || !tok) return raw;
  if (/^(blob:|data:)/i.test(raw)) return raw;
  const cleanTarget = targetOrigin ? extractCleanOrigin(targetOrigin) : "";
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (cleanTarget && parsed.origin !== cleanTarget) return raw;
      parsed.searchParams.set("k", tok);
      return parsed.href;
    } catch (_) {
      return raw;
    }
  }
  try {
    const dummyOrigin = "http://local.invalid";
    const normalized = raw.startsWith("/") ? `${dummyOrigin}${raw}` : `${dummyOrigin}/${raw}`;
    const parsed = new URL(normalized);
    parsed.searchParams.set("k", tok);
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch (_) {
    return raw;
  }
}

/**
 * Resolves any server-relative or absolute path against the clean server origin.
 * - NEVER glues `/?k=TOKEN` into the path (`/?k=TOKEN/scenes/...` is impossible).
 * - When `usingNativeProxy` is true, targets the clean `127.0.0.1` loopback proxy origin
 *   (the native proxy injects `Cookie: cfk=<token>` upstream) and strips redundant `?k=`.
 * - When `usingNativeProxy` is false and `token` is present, cleanly appends `k=<token>`
 *   as a query parameter (preserving existing params like `?channel=dev` -> `?channel=dev&k=<token>`).
 */
export function resolveServerUrl(
  pathOrUrl,
  {
    activeFetchBaseUrl = "",
    logicalOrigin = "",
    token = "",
    usingNativeProxy = false,
    attachToken = true,
  } = {},
) {
  const raw = String(pathOrUrl || "").trim();
  if (!raw) return "";
  if (/^(blob:|data:)/i.test(raw)) return raw;

  const baseInput = String(activeFetchBaseUrl || "").trim();
  const baseParsed = baseInput ? parseServerUrlInput(baseInput, baseInput) : null;
  const cleanBaseOrigin = baseParsed?.ok ? baseParsed.origin : extractCleanOrigin(baseInput);
  const cleanLogicalOrigin = logicalOrigin ? extractCleanOrigin(logicalOrigin) : cleanBaseOrigin;
  const effectiveToken = String(token || baseParsed?.token || "").trim();

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const matchesServer =
        (cleanBaseOrigin && parsed.origin === cleanBaseOrigin) ||
        (cleanLogicalOrigin && parsed.origin === cleanLogicalOrigin);
      if (usingNativeProxy && cleanBaseOrigin && matchesServer) {
        const rewritten = new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, `${cleanBaseOrigin}/`);
        if (effectiveToken && rewritten.searchParams.get("k") === effectiveToken) {
          rewritten.searchParams.delete("k");
        }
        return rewritten.href;
      }
      if (!usingNativeProxy && attachToken && effectiveToken && matchesServer) {
        parsed.searchParams.set("k", effectiveToken);
      }
      return parsed.href;
    } catch (_) {
      return raw;
    }
  }

  const normalizedRel = raw.startsWith("/") ? raw : `/${raw}`;
  if (!cleanBaseOrigin) {
    return !usingNativeProxy && attachToken && effectiveToken
      ? appendAuthTokenToUrl(normalizedRel, effectiveToken)
      : normalizedRel;
  }

  try {
    const resolved = new URL(normalizedRel, `${cleanBaseOrigin}/`);
    if (!usingNativeProxy && attachToken && effectiveToken) {
      resolved.searchParams.set("k", effectiveToken);
    }
    return resolved.href;
  } catch (_) {
    return `${cleanBaseOrigin}${normalizedRel}`;
  }
}

/**
 * Resolves a manifest-relative asset path (e.g. `frames/f000_base.fgs`, `shN_centroids.bin`,
 * `audio/track.mp3`) or root-relative/absolute path (`bgMeshUrl`, `bgMetaUrl`) against the
 * manifest's clean directory (stripping any `?k=` query string before `new URL()` resolution),
 * then cleanly attaches `?k=<token>` when not using the native proxy.
 */
export function resolveManifestAssetUrl(relOrAbs, manifestUrl, serverOpts = {}) {
  if (!relOrAbs) return null;
  const raw = String(relOrAbs).trim();
  if (!raw) return null;
  if (/^(blob:|data:)/i.test(raw)) return raw;
  if (/^https?:\/\//i.test(raw) || raw.startsWith("/")) {
    return resolveServerUrl(raw, serverOpts);
  }

  const mStr = String(manifestUrl || "").trim();
  if (mStr) {
    try {
      const isAbs = /^https?:\/\//i.test(mStr);
      const dummyOrigin = "http://local.invalid";
      const parsedManifest = new URL(
        isAbs ? mStr : mStr.startsWith("/") ? `${dummyOrigin}${mStr}` : `${dummyOrigin}/${mStr}`,
      );
      const manifestToken = (parsedManifest.searchParams.get("k") || "").trim();
      const cleanManifestBase = `${parsedManifest.origin}${parsedManifest.pathname}`;
      const resolved = new URL(raw, cleanManifestBase);

      const usingNativeProxy = Boolean(serverOpts?.usingNativeProxy);
      const effectiveToken = String(serverOpts?.token || manifestToken || "").trim();
      if (!usingNativeProxy && serverOpts?.attachToken !== false && effectiveToken) {
        resolved.searchParams.set("k", effectiveToken);
      }
      return isAbs ? resolved.href : `${resolved.pathname}${resolved.search}${resolved.hash}`;
    } catch (_) {}
  }

  return resolveServerUrl(raw, serverOpts);
}

/**
 * Determines whether streaming scenes must use remote full-clip base preload
 * (`concurrency: 8`, base-only, 0 repeat downloads).
 * ALWAYS returns true whenever the configured server is a non-LAN origin
 * (even when requests route through the iOS `127.0.0.1` native loopback proxy),
 * unless explicitly overridden by `?remotePreload=0`.
 */
export function shouldUseRemotePreload({
  isRemoteServer = false,
  logicalServerUrl = "",
  configuredServerUrl = "",
  activeFetchBaseUrl = "",
  resolvedManifestUrl = "",
  searchParams = null,
} = {}) {
  const override = searchParams?.get?.("remotePreload");
  if (override === "1" || override === "true") return true;
  if (override === "0" || override === "false") return false;
  if (isRemoteServer === true) return true;

  for (const candidate of [logicalServerUrl, configuredServerUrl]) {
    const raw = String(candidate || "").trim();
    if (!raw) continue;
    const parsed = parseServerUrlInput(raw, "");
    if (parsed.ok && parsed.hostname && !isLanHostname(parsed.hostname)) {
      return true;
    }
  }

  return isRemoteServerHost(resolvedManifestUrl || activeFetchBaseUrl, searchParams);
}

/**
 * Returns true when the target server is a public/remote host (e.g. Cloudflare Tunnel)
 * requiring full-clip base preload rather than live streaming.
 * Honors `searchParams.get("remotePreload")` (`1`/`true` -> true, `0`/`false` -> false).
 */
export function isRemoteServerHost(urlOrHost = "", searchParams = null) {
  const override = searchParams?.get?.("remotePreload");
  if (override === "1" || override === "true") return true;
  if (override === "0" || override === "false") return false;

  let host = "";
  const raw = String(urlOrHost || "").trim();
  if (/^https?:\/\//i.test(raw)) {
    try {
      host = new URL(raw).hostname;
    } catch (_) {}
  } else if (raw && !raw.startsWith("/")) {
    const authority = raw.split(/[/?#]/)[0];
    if (authority.startsWith("[")) {
      const closeIdx = authority.indexOf("]");
      host = closeIdx > 0 ? authority.slice(1, closeIdx) : authority;
    } else {
      host = authority.split(":")[0];
    }
  }
  if (!host && typeof globalThis?.location?.hostname === "string") {
    host = globalThis.location.hostname;
  }
  return !isLanHostname(host);
}

/**
 * Parses and persists server `displayUrl` (`spatial_v2_server_url`) and optional token
 * (`spatial_v2_server_token`) to Web Storage.
 */
export function saveServerConfig(
  rawInput,
  storage = globalThis?.localStorage,
  fallbackOrigin = DEFAULT_SERVER_ORIGIN,
) {
  const parsed = parseServerUrlInput(rawInput, fallbackOrigin);
  if (parsed.ok && storage) {
    try {
      storage.setItem?.(SERVER_URL_STORAGE_KEY, parsed.displayUrl);
    } catch (_) {}
    try {
      if (parsed.hasToken) {
        storage.setItem?.(SERVER_TOKEN_STORAGE_KEY, parsed.token);
      } else {
        storage.removeItem?.(SERVER_TOKEN_STORAGE_KEY);
      }
    } catch (_) {}
  }
  return parsed;
}

/**
 * Loads persisted server config from Web Storage (falling back to `fallbackOrigin`).
 */
export function loadSavedServerConfig(
  storage = globalThis?.localStorage,
  fallbackOrigin = DEFAULT_SERVER_ORIGIN,
) {
  let savedUrl = "";
  let savedToken = "";
  try {
    savedUrl = String(storage?.getItem?.(SERVER_URL_STORAGE_KEY) || "").trim();
    savedToken = String(storage?.getItem?.(SERVER_TOKEN_STORAGE_KEY) || "").trim();
  } catch (_) {}

  const parsed = parseServerUrlInput(savedUrl, fallbackOrigin);
  if (parsed.ok && !parsed.hasToken && savedToken) {
    return {
      ...parsed,
      token: savedToken,
      hasToken: true,
      displayUrl: `${parsed.origin}/?k=${savedToken}`,
    };
  }
  return parsed;
}

/**
 * Parses & persists a server address, then activates the iOS native loopback proxy
 * (`SpatialDisplay.configureRemoteServer`) when available, or performs best-effort
 * web cookie warm-up for `?k=` token-protected endpoints.
 */
export async function configureNativeOrWebServer(
  rawInput,
  {
    plugins = undefined,
    storage = undefined,
    fetchFn = undefined,
    nativeShell = undefined,
    fallbackOrigin = DEFAULT_SERVER_ORIGIN,
  } = {},
) {
  const resolvedStorage = storage !== undefined ? storage : globalThis?.localStorage;
  const resolvedPlugins = plugins !== undefined ? plugins : globalThis?.Capacitor?.Plugins;
  const resolvedFetch = fetchFn !== undefined ? fetchFn : globalThis?.fetch;

  const parsed = saveServerConfig(rawInput, resolvedStorage, fallbackOrigin);
  if (!parsed.ok) {
    return {
      ...parsed,
      logicalOrigin: parsed.origin,
      activeFetchBaseUrl: parsed.origin,
      usingNativeProxy: false,
      proxyInfo: null,
    };
  }

  const configureRemote = resolvedPlugins?.SpatialDisplay?.configureRemoteServer;
  if (typeof configureRemote === "function") {
    try {
      const res = await configureRemote.call(resolvedPlugins.SpatialDisplay, {
        url: parsed.displayUrl,
        token: parsed.token,
      });
      if (res && res.ok && typeof res.proxyBaseUrl === "string" && res.proxyBaseUrl.trim()) {
        return {
          ...parsed,
          logicalOrigin: parsed.origin,
          activeFetchBaseUrl: res.proxyBaseUrl.trim().replace(/\/+$/, ""),
          usingNativeProxy: true,
          proxyInfo: res,
        };
      }
      return {
        ...parsed,
        logicalOrigin: parsed.origin,
        activeFetchBaseUrl: parsed.origin,
        usingNativeProxy: false,
        proxyInfo: res || null,
      };
    } catch (err) {
      return {
        ...parsed,
        logicalOrigin: parsed.origin,
        activeFetchBaseUrl: parsed.origin,
        usingNativeProxy: false,
        proxyInfo: { ok: false, error: err?.message || String(err) },
      };
    }
  }

  if (parsed.hasToken && typeof resolvedFetch === "function") {
    try {
      const warmupUrl = `${parsed.origin}/?k=${encodeURIComponent(parsed.token)}`;
      await Promise.resolve(
        resolvedFetch(warmupUrl, {
          credentials: "include",
          mode: "no-cors",
        }),
      ).catch(() => {});
    } catch (_) {}
  }

  return {
    ...parsed,
    logicalOrigin: parsed.origin,
    activeFetchBaseUrl: parsed.origin,
    usingNativeProxy: false,
    proxyInfo: null,
    nativeShell: Boolean(nativeShell),
  };
}
