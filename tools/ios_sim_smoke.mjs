#!/usr/bin/env node
/**
 * iOS Simulator Smoke Test Harness (Work Order G4D-I01).
 *
 * Pure Node.js ESM with zero external npm dependencies.
 *
 * - Runs a local Mock Tunnel Server (127.0.0.1:<mock-port>) replicating the
 *   cfproxy.js `?k=<token>` -> `302 /` + `Set-Cookie: cfk=<token>` token-cookie gate.
 * - Runs a local Report Collector Server (127.0.0.1:<report-port>) receiving
 *   `POST /smoke-report` from the running iOS Simulator app.
 * - Boots an available iPhone Simulator via `xcrun simctl`, installs the built
 *   `Debug-iphonesimulator/App.app` (with automatic temporary `arkit` capability
 *   fallback for Simulator only), launches with `SIMCTL_CHILD_SPATIAL_QUERY`,
 *   captures a screenshot + diagnostic logs on failure, and writes a structured
 *   JSON report.
 * - Supports `--dry-run-mock-only` for cross-platform self-testing of the mock
 *   HTTP servers and token-cookie gate (e.g., on Windows/Linux).
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const EXPECTED_TOKEN = 'sim_smoke_token_123';
export const DEFAULT_BUNDLE_ID = 'com.antigravity.spatialplayer';
export const DEFAULT_OUT_JSON = 'sim_smoke_report.json';
export const DEFAULT_OUT_PNG = 'sim_smoke.png';
export const DEFAULT_TIMEOUT_SEC = 90;
export const DEFAULT_MOCK_PORT = 18796;
export const DEFAULT_REPORT_PORT = 18797;
export const ARKIT_NOTE =
  'iOS Simulator does not support ARKit (ARWorldTrackingConfiguration / ARFaceTrackingConfiguration); ARKit 6DoF & TrueDepth tracking require physical iPhone hardware.';

export const MOCK_CATALOG_PAYLOAD = {
  version: 1,
  defaultSceneId: 'calib-6dof',
  scenes: [
    {
      id: 'calib-6dof',
      title: '6DoF 校准房间',
      procedural: true,
      variants: [
        {
          id: 'procedural',
          procedural: true,
          label: '6DoF 校准房间',
        },
      ],
    },
  ],
};

export function parseCliArgs(argv) {
  const opts = {
    app: null,
    bundleId: DEFAULT_BUNDLE_ID,
    outJson: DEFAULT_OUT_JSON,
    outJsonExplicit: false,
    outPng: DEFAULT_OUT_PNG,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    mockPort: DEFAULT_MOCK_PORT,
    reportPort: DEFAULT_REPORT_PORT,
    dryRunMockOnly: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for flag: ${arg}`);
      }
      i += 1;
      return argv[i];
    };

    if (arg === '--app') {
      opts.app = nextVal();
    } else if (arg.startsWith('--app=')) {
      opts.app = arg.slice('--app='.length);
    } else if (arg === '--bundle-id') {
      opts.bundleId = nextVal();
    } else if (arg.startsWith('--bundle-id=')) {
      opts.bundleId = arg.slice('--bundle-id='.length);
    } else if (arg === '--out-json') {
      opts.outJson = nextVal();
      opts.outJsonExplicit = true;
    } else if (arg.startsWith('--out-json=')) {
      opts.outJson = arg.slice('--out-json='.length);
      opts.outJsonExplicit = true;
    } else if (arg === '--out-png') {
      opts.outPng = nextVal();
    } else if (arg.startsWith('--out-png=')) {
      opts.outPng = arg.slice('--out-png='.length);
    } else if (arg === '--timeout-sec') {
      opts.timeoutSec = Number(nextVal());
    } else if (arg.startsWith('--timeout-sec=')) {
      opts.timeoutSec = Number(arg.slice('--timeout-sec='.length));
    } else if (arg === '--mock-port') {
      opts.mockPort = Number(nextVal());
    } else if (arg.startsWith('--mock-port=')) {
      opts.mockPort = Number(arg.slice('--mock-port='.length));
    } else if (arg === '--report-port') {
      opts.reportPort = Number(nextVal());
    } else if (arg.startsWith('--report-port=')) {
      opts.reportPort = Number(arg.slice('--report-port='.length));
    } else if (arg === '--dry-run-mock-only') {
      opts.dryRunMockOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec <= 0) {
    throw new Error(`Invalid --timeout-sec: ${opts.timeoutSec}`);
  }
  if (!Number.isInteger(opts.mockPort) || opts.mockPort < 0 || opts.mockPort > 65535) {
    throw new Error(`Invalid --mock-port: ${opts.mockPort}`);
  }
  if (!Number.isInteger(opts.reportPort) || opts.reportPort < 0 || opts.reportPort > 65535) {
    throw new Error(`Invalid --report-port: ${opts.reportPort}`);
  }

  return opts;
}

export function hasValidAuthCookie(cookieHeader, expectedToken = EXPECTED_TOKEN) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return false;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (name === 'cfk' && val === expectedToken) return true;
  }
  return false;
}

function applyMockCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
  const reqHeaders = req.headers['access-control-request-headers'];
  res.setHeader(
    'Access-Control-Allow-Headers',
    reqHeaders || 'Content-Type, Authorization, X-Requested-With'
  );
}

function extractUrlPathname(rawUrl) {
  try {
    return new URL(rawUrl || '/', 'http://127.0.0.1').pathname;
  } catch {
    return String(rawUrl || '/').split('?')[0];
  }
}

export const MOCK_MEDIA_PATH = '/spatial_library/sim_smoke/test_media.mp4';
export const MOCK_MEDIA_BYTES = 800 * 1024;

function buildMockMediaBuffer(size = MOCK_MEDIA_BYTES) {
  const buf = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i += 1) {
    buf[i] = (i * 131 + ((i >>> 8) * 17)) & 0xff;
  }
  return buf;
}

export function createMockTunnelServer({ token = EXPECTED_TOKEN } = {}) {
  const hits = [];
  const mockMediaBuf = buildMockMediaBuffer(MOCK_MEDIA_BYTES);

  const server = http.createServer((req, res) => {
    const method = req.method || 'GET';
    const rawUrl = req.url || '/';

    applyMockCorsHeaders(req, res);

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    } catch {
      parsedUrl = new URL('/', 'http://127.0.0.1');
    }
    const pathname = parsedUrl.pathname;
    const queryToken = parsedUrl.searchParams.get('k');
    const cookieAuthed = hasValidAuthCookie(req.headers.cookie, token);

    const recordHit = (authenticated, statusCode) => {
      hits.push({
        method,
        url: rawUrl,
        authenticated,
        statusCode,
        at: new Date().toISOString(),
      });
    };

    // Token-to-cookie handshake matching cfproxy.js: GET /?k=<token> -> 302 / + Set-Cookie
    if ((method === 'GET' || method === 'HEAD') && pathname === '/' && queryToken === token) {
      recordHit(true, 302);
      res.writeHead(302, {
        Location: '/',
        'Set-Cookie': `cfk=${token}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    // All other routes strictly require Cookie containing cfk=<token>
    if (!cookieAuthed) {
      recordHit(false, 403);
      res.writeHead(403, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : 'forbidden');
      return;
    }

    // Deterministic 800 KB (> 3 * 256 KB chunks) binary media fixture for testing iOS ProxyMediaRamCache
    // 256 KB chunked loopback streaming (200 / 206 / 416 / HEAD).
    if (pathname === MOCK_MEDIA_PATH) {
      const total = mockMediaBuf.length;
      const rangeHdr = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
      if (rangeHdr && rangeHdr.toLowerCase().startsWith('bytes=')) {
        const spec = rangeHdr.slice(6).split(',')[0].trim();
        const parts = spec.split('-');
        let start = 0;
        let end = total - 1;
        let valid = false;
        if (parts.length === 2) {
          const sStr = parts[0].trim();
          const eStr = parts[1].trim();
          if (sStr === '') {
            const suf = Number(eStr);
            if (Number.isInteger(suf) && suf > 0) {
              start = Math.max(0, total - suf);
              end = total - 1;
              valid = true;
            }
          } else {
            const ps = Number(sStr);
            if (Number.isInteger(ps) && ps >= 0 && ps < total) {
              if (eStr === '') {
                start = ps;
                end = total - 1;
                valid = true;
              } else {
                const pe = Number(eStr);
                if (Number.isInteger(pe) && pe >= ps) {
                  start = ps;
                  end = Math.min(pe, total - 1);
                  valid = true;
                }
              }
            }
          }
        }
        if (!valid) {
          recordHit(true, 416);
          res.writeHead(416, {
            'Content-Range': `bytes */${total}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': '0',
          });
          res.end();
          return;
        }
        const slice = mockMediaBuf.subarray(start, end + 1);
        recordHit(true, 206);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(slice.length),
          'Cache-Control': 'public, max-age=3600',
        });
        res.end(method === 'HEAD' ? undefined : slice);
        return;
      }
      recordHit(true, 200);
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(total),
        'Cache-Control': 'public, max-age=3600',
      });
      res.end(method === 'HEAD' ? undefined : mockMediaBuf);
      return;
    }

    let statusCode = 200;
    let payload;
    if (pathname === '/') {
      payload = { ok: true, mock: 'ios_sim_smoke', authenticated: true };
    } else if (pathname === '/api/spatial/ping') {
      payload = { ok: true, mock: 'ios_sim_smoke', encrypted: false };
    } else if (pathname === '/scenes/catalog.json') {
      payload = MOCK_CATALOG_PAYLOAD;
    } else if (pathname === '/api/spatial/v2/app-update/manifest.json') {
      payload = { available: false, channel: 'dev' };
    } else {
      statusCode = 404;
      payload = { ok: false, error: 'not_found', path: pathname };
    }

    recordHit(true, statusCode);
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(method === 'HEAD' ? undefined : body);
  });

  return { server, hits };
}

export function createReportCollectorServer() {
  let resolveReport = null;
  let settled = false;
  let latestReport = null;

  const reportPromise = new Promise((resolve) => {
    resolveReport = resolve;
  });

  const server = http.createServer((req, res) => {
    const method = req.method || 'GET';
    const pathname = extractUrlPathname(req.url || '/');

    const reqHdrs = req.headers['access-control-request-headers'];
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': reqHdrs || 'Content-Type, Authorization, Accept, Origin',
    };

    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (method === 'POST' && pathname === '/smoke-report') {
      const chunks = [];
      let totalBytes = 0;
      const MAX_BYTES = 5 * 1024 * 1024;
      let aborted = false;

      req.on('data', (chunk) => {
        if (aborted) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_BYTES) {
          aborted = true;
          res.writeHead(413, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'payload_too_large' }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (aborted) return;
        const rawText = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try {
          parsed = rawText ? JSON.parse(rawText) : {};
        } catch (err) {
          res.writeHead(400, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: `invalid_json: ${err.message}` }));
          return;
        }

        latestReport = parsed;
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));

        if (!settled && resolveReport) {
          settled = true;
          resolveReport(parsed);
        }
      });
      return;
    }

    res.writeHead(404, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  return {
    server,
    reportPromise,
    getLatestReport: () => latestReport,
  };
}

function listenServer(server, port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) {
      resolve();
      return;
    }
    try {
      server.closeAllConnections?.();
    } catch {
      // Ignore on older Node versions
    }
    server.close(() => resolve());
  });
}

export function evaluateSmokeOutcome({ appReport, mockHits, expectedToken = EXPECTED_TOKEN }) {
  const reportReceived = appReport !== null && appReport !== undefined && typeof appReport === 'object';
  const appReportOk = reportReceived && appReport.ok === true;
  const authPingHit = Array.isArray(mockHits)
    ? mockHits.some(
        (h) =>
          h &&
          h.authenticated === true &&
          h.statusCode === 200 &&
          extractUrlPathname(h.url) === '/api/spatial/ping'
      )
    : false;
  const authCatalogHit = Array.isArray(mockHits)
    ? mockHits.some(
        (h) =>
          h &&
          h.authenticated === true &&
          h.statusCode === 200 &&
          extractUrlPathname(h.url) === '/scenes/catalog.json'
      )
    : false;
  const mediaHits = Array.isArray(mockHits)
    ? mockHits.filter((h) => h && extractUrlPathname(h.url) === MOCK_MEDIA_PATH)
    : [];
  const cachedChunkedStreamOk = Boolean(
    reportReceived &&
      (appReport.mode === 'dry_run_mock_self_test' || appReport.checks?.cachedChunkedStreamOk === true)
  );
  // Upstream must be hit exactly once (cold GET 200 warm-up); all subsequent full/206/416/HEAD requests
  // must be served locally from ProxyMediaRamCache via 256 KB chunked loopback streaming!
  const mediaCacheServedWithoutUpstreamRepeat =
    reportReceived && appReport.mode === 'dry_run_mock_self_test'
      ? mediaHits.length >= 1 && mediaHits[0].statusCode === 200
      : mediaHits.length === 1 && mediaHits[0].authenticated === true && mediaHits[0].statusCode === 200 && mediaHits[0].method === 'GET';

  const rawSaved = reportReceived ? appReport.localStorageSaved : null;
  const savedStr =
    typeof rawSaved === 'string'
      ? rawSaved
      : rawSaved && typeof rawSaved === 'object'
        ? JSON.stringify(rawSaved)
        : '';
  const localStorageContainsToken = savedStr.includes(expectedToken);

  const failureReasons = [];
  if (!reportReceived) failureReasons.push('app_report_not_received');
  if (reportReceived && !appReportOk) failureReasons.push('app_report_ok_not_true');
  if (!authPingHit) failureReasons.push('missing_authenticated_200_ping_hit');
  if (!authCatalogHit) failureReasons.push('missing_authenticated_200_catalog_hit');
  if (!localStorageContainsToken) failureReasons.push('localStorageSaved_missing_expected_token');
  if (!cachedChunkedStreamOk) failureReasons.push('cached_chunked_media_stream_not_verified');
  if (!mediaCacheServedWithoutUpstreamRepeat) {
    failureReasons.push(`expected_single_upstream_media_hit_got_${mediaHits.length}`);
  }

  return {
    ok: failureReasons.length === 0,
    checks: {
      reportReceived,
      appReportOk,
      authPingHit,
      authCatalogHit,
      localStorageContainsToken,
      cachedChunkedStreamOk,
      mediaCacheServedWithoutUpstreamRepeat,
      upstreamMediaHitCount: mediaHits.length,
    },
    failureReasons,
  };
}

function parseIosRuntimeVersion(runtimeKey) {
  const m = String(runtimeKey || '').match(/SimRuntime\.iOS-(\d+)(?:-(\d+))?(?:-(\d+))?$/i);
  if (!m) return null;
  return [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0];
}

function compareSemverDesc(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return b[i] - a[i];
  }
  return 0;
}

function scoreIphoneName(name) {
  const n = String(name || '');
  if (/^iPhone 16$/i.test(n)) return 110;
  if (/^iPhone 16\b/i.test(n)) return 100;
  if (/^iPhone 15$/i.test(n)) return 90;
  if (/^iPhone 15\b/i.test(n)) return 80;
  if (/^iPhone 14$/i.test(n)) return 70;
  if (/^iPhone 14\b/i.test(n)) return 60;
  const numMatch = n.match(/^iPhone\s+(\d+)/i);
  if (numMatch) return 40 + Math.min(19, Number(numMatch[1]) || 0);
  return 30;
}

export function selectBestIphoneSimulator(simctlListJson) {
  const devicesByRuntime = simctlListJson?.devices || {};
  const iosRuntimes = [];

  for (const [runtime, devices] of Object.entries(devicesByRuntime)) {
    const version = parseIosRuntimeVersion(runtime);
    if (!version || !Array.isArray(devices)) continue;
    const iphones = devices.filter(
      (d) => d && d.isAvailable !== false && typeof d.name === 'string' && /^iPhone\b/i.test(d.name)
    );
    if (iphones.length > 0) {
      iosRuntimes.push({ runtime, version, iphones });
    }
  }

  iosRuntimes.sort((a, b) => compareSemverDesc(a.version, b.version));
  if (iosRuntimes.length === 0) {
    throw new Error('No available iPhone simulators found via `xcrun simctl list devices available -j`.');
  }

  const bestRuntime = iosRuntimes[0];
  const rankedPhones = [...bestRuntime.iphones].sort((a, b) => {
    const scoreDiff = scoreIphoneName(b.name) - scoreIphoneName(a.name);
    if (scoreDiff !== 0) return scoreDiff;
    const bootedDiff = (b.state === 'Booted' ? 1 : 0) - (a.state === 'Booted' ? 1 : 0);
    if (bootedDiff !== 0) return bootedDiff;
    return a.name.localeCompare(b.name);
  });

  const chosen = rankedPhones[0];
  return {
    udid: chosen.udid,
    name: chosen.name,
    runtime: bestRuntime.runtime,
    state: chosen.state,
  };
}

function runCommand(cmd, args, { env = process.env, allowFailure = false, timeoutMs = 120000 } = {}) {
  const res = spawnSync(cmd, args, {
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  if (!allowFailure && (res.error || res.status !== 0)) {
    const reason = res.error ? res.error.message : `exit ${res.status}`;
    throw new Error(`Command failed (${cmd} ${args.join(' ')}): ${reason}\n${combined}`);
  }
  return {
    status: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    combined,
    error: res.error || null,
  };
}

function patchAppInfoPlistForSimulator(srcAppPath) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-sim-smoke-app-'));
  const dstAppPath = path.join(tmpRoot, path.basename(srcAppPath));
  runCommand('cp', ['-R', srcAppPath, dstAppPath]);

  const plistPath = path.join(dstAppPath, 'Info.plist');
  const pyPatch = [
    'import plistlib, sys',
    'p = sys.argv[1]',
    'with open(p, "rb") as f: data = plistlib.load(f)',
    'caps = data.get("UIRequiredDeviceCapabilities")',
    'if isinstance(caps, dict):',
    '    caps.pop("arkit", None)',
    '    data["UIRequiredDeviceCapabilities"] = caps',
    'else:',
    '    data["UIRequiredDeviceCapabilities"] = ["arm64"]',
    'with open(p, "wb") as f: plistlib.dump(data, f, fmt=plistlib.FMT_BINARY)',
  ].join('\n');

  const pyRes = runCommand('python3', ['-c', pyPatch, plistPath], { allowFailure: true });
  if (pyRes.status !== 0) {
    runCommand('plutil', ['-remove', 'UIRequiredDeviceCapabilities', plistPath], { allowFailure: true });
  }

  // Re-sign ad-hoc if codesign is available so Simulator accepts the patched Info.plist
  runCommand('codesign', ['--force', '--sign', '-', '--timestamp=none', dstAppPath], {
    allowFailure: true,
  });

  return { tmpRoot, patchedAppPath: dstAppPath };
}

function httpRequestSimple(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

export async function runDryRunMockSelfTest(opts) {
  const startedAt = Date.now();
  const mock = createMockTunnelServer({ token: EXPECTED_TOKEN });
  const collector = createReportCollectorServer();

  try {
    const mockPort = await listenServer(mock.server, opts.mockPort);
    const reportPort = await listenServer(collector.server, opts.reportPort);
    const mockBase = `http://127.0.0.1:${mockPort}`;
    const reportBase = `http://127.0.0.1:${reportPort}`;

    const checks = {};
    const errors = [];
    const assertCheck = (name, cond, detail = '') => {
      checks[name] = Boolean(cond);
      if (!cond) errors.push(`${name}${detail ? `: ${detail}` : ''}`);
    };

    // 1. Unauthenticated requests must return 403 forbidden
    const unauthPing = await httpRequestSimple(`${mockBase}/api/spatial/ping`);
    assertCheck(
      'unauthPingReturns403',
      unauthPing.statusCode === 403 && unauthPing.body === 'forbidden',
      `got ${unauthPing.statusCode} ${JSON.stringify(unauthPing.body)}`
    );

    const unauthCatalog = await httpRequestSimple(`${mockBase}/scenes/catalog.json`);
    assertCheck(
      'unauthCatalogReturns403',
      unauthCatalog.statusCode === 403 && unauthCatalog.body === 'forbidden',
      `got ${unauthCatalog.statusCode} ${JSON.stringify(unauthCatalog.body)}`
    );

    const unauthManifest = await httpRequestSimple(`${mockBase}/api/spatial/v2/app-update/manifest.json`);
    assertCheck(
      'unauthManifestReturns403',
      unauthManifest.statusCode === 403 && unauthManifest.body === 'forbidden',
      `got ${unauthManifest.statusCode} ${JSON.stringify(unauthManifest.body)}`
    );

    const wrongTokenRes = await httpRequestSimple(`${mockBase}/?k=wrong_token`);
    assertCheck(
      'wrongTokenReturns403',
      wrongTokenRes.statusCode === 403 && wrongTokenRes.body === 'forbidden',
      `got ${wrongTokenRes.statusCode}`
    );

    // 2. Valid token handshake -> 302 to / with cfk cookie
    const handshake = await httpRequestSimple(`${mockBase}/?k=${EXPECTED_TOKEN}`);
    const setCookieHeader = Array.isArray(handshake.headers['set-cookie'])
      ? handshake.headers['set-cookie'].join('; ')
      : String(handshake.headers['set-cookie'] || '');
    assertCheck(
      'tokenHandshakeReturns302WithCookie',
      handshake.statusCode === 302 &&
        handshake.headers.location === '/' &&
        setCookieHeader.includes(`cfk=${EXPECTED_TOKEN}`) &&
        setCookieHeader.includes('Path=/') &&
        setCookieHeader.includes('Max-Age=2592000') &&
        setCookieHeader.includes('HttpOnly') &&
        setCookieHeader.includes('SameSite=Lax'),
      `status=${handshake.statusCode} loc=${handshake.headers.location} set-cookie=${setCookieHeader}`
    );

    const cookieHeader = `cfk=${EXPECTED_TOKEN}`;

    // 3. Authenticated endpoints return 200 with expected payloads
    const authRoot = await httpRequestSimple(`${mockBase}/`, { headers: { Cookie: cookieHeader } });
    assertCheck('authRootReturns200', authRoot.statusCode === 200, `got ${authRoot.statusCode}`);

    const authPing = await httpRequestSimple(`${mockBase}/api/spatial/ping`, {
      headers: { Cookie: cookieHeader },
    });
    const pingJson = JSON.parse(authPing.body || '{}');
    assertCheck(
      'authPingReturns200ValidJson',
      authPing.statusCode === 200 &&
        pingJson.ok === true &&
        pingJson.mock === 'ios_sim_smoke' &&
        pingJson.encrypted === false,
      `got ${authPing.statusCode} ${authPing.body}`
    );

    const authCatalog = await httpRequestSimple(`${mockBase}/scenes/catalog.json`, {
      headers: { Cookie: cookieHeader },
    });
    const catalogJson = JSON.parse(authCatalog.body || '{}');
    const calibScene = catalogJson?.scenes?.find((s) => s.id === 'calib-6dof');
    const calibVariant = calibScene?.variants?.find((v) => v.id === 'procedural');
    assertCheck(
      'authCatalogReturns200Calib6Dof',
      authCatalog.statusCode === 200 &&
        Boolean(calibScene) &&
        Boolean(calibVariant) &&
        calibVariant.procedural === true &&
        calibVariant.label === '6DoF 校准房间',
      `got ${authCatalog.statusCode} ${authCatalog.body}`
    );

    const authManifest = await httpRequestSimple(`${mockBase}/api/spatial/v2/app-update/manifest.json`, {
      headers: { Cookie: cookieHeader },
    });
    const manifestJson = JSON.parse(authManifest.body || '{}');
    assertCheck(
      'authManifestReturns200',
      authManifest.statusCode === 200 &&
        manifestJson.available === false &&
        manifestJson.channel === 'dev',
      `got ${authManifest.statusCode} ${authManifest.body}`
    );

    const authMedia = await httpRequestSimple(`${mockBase}${MOCK_MEDIA_PATH}`, {
      headers: { Cookie: cookieHeader },
    });
    assertCheck(
      'authMediaReturns200With800KB',
      authMedia.statusCode === 200 && Number(authMedia.headers['content-length']) === MOCK_MEDIA_BYTES,
      `got ${authMedia.statusCode} len=${authMedia.headers['content-length']}`
    );

    // 4. Report collector OPTIONS preflight + POST /smoke-report
    const optRes = await httpRequestSimple(`${reportBase}/smoke-report`, {
      method: 'OPTIONS',
      headers: { 'Access-Control-Request-Headers': 'content-type' },
    });
    assertCheck(
      'reportCollectorOptions204Cors',
      optRes.statusCode === 204 &&
        optRes.headers['access-control-allow-origin'] === '*' &&
        String(optRes.headers['access-control-allow-methods'] || '').includes('POST') &&
        String(optRes.headers['access-control-allow-headers'] || '').toLowerCase().includes('content-type'),
      `got ${optRes.statusCode} headers=${JSON.stringify(optRes.headers)}`
    );

    const sampleAppReport = {
      ok: true,
      mode: 'dry_run_mock_self_test',
      localStorageSaved: `${mockBase}/?k=${EXPECTED_TOKEN}`,
    };
    const postRes = await httpRequestSimple(`${reportBase}/smoke-report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sampleAppReport),
    });
    const postJson = JSON.parse(postRes.body || '{}');
    const resolvedReport = await collector.reportPromise;
    assertCheck(
      'reportCollectorPostResolvesPromise',
      postRes.statusCode === 200 &&
        postJson.ok === true &&
        resolvedReport?.ok === true &&
        resolvedReport?.localStorageSaved === sampleAppReport.localStorageSaved,
      `got ${postRes.statusCode} ${postRes.body}`
    );

    // 5. Evaluate overall outcome logic
    const evaluation = evaluateSmokeOutcome({
      appReport: resolvedReport,
      mockHits: mock.hits,
      expectedToken: EXPECTED_TOKEN,
    });
    assertCheck('evaluateSmokeOutcomePasses', evaluation.ok === true, JSON.stringify(evaluation));

    const summary = {
      ok: errors.length === 0,
      dryRunMockOnly: true,
      mockPort,
      reportPort,
      arkitNote: ARKIT_NOTE,
      checks,
      evaluation,
      mockHitsCount: mock.hits.length,
      mockHits: mock.hits,
      errors,
      elapsedMs: Date.now() - startedAt,
    };

    if (opts.outJsonExplicit && opts.outJson) {
      const outJsonAbs = path.resolve(opts.outJson);
      fs.mkdirSync(path.dirname(outJsonAbs), { recursive: true });
      fs.writeFileSync(outJsonAbs, JSON.stringify(summary, null, 2), 'utf8');
    }

    return summary;
  } finally {
    await Promise.all([closeServer(mock.server), closeServer(collector.server)]);
  }
}

export async function runIosSimulatorSmoke(opts) {
  const startedAt = Date.now();
  if (!opts.app) {
    throw new Error('Missing required --app <path to Debug-iphonesimulator/App.app>');
  }
  const appPath = path.resolve(opts.app);
  if (!fs.existsSync(appPath) || !fs.statSync(appPath).isDirectory()) {
    throw new Error(`--app path does not exist or is not a directory: ${appPath}`);
  }

  const outJsonAbs = path.resolve(opts.outJson);
  const outPngAbs = path.resolve(opts.outPng);
  fs.mkdirSync(path.dirname(outJsonAbs), { recursive: true });
  fs.mkdirSync(path.dirname(outPngAbs), { recursive: true });

  const mock = createMockTunnelServer({ token: EXPECTED_TOKEN });
  const collector = createReportCollectorServer();

  let simulatorInfo = {
    udid: null,
    name: null,
    runtime: null,
    simulatorPatchedArkitCapability: false,
  };
  let tmpPatchRoot = null;
  let appReport = null;
  let timedOut = false;
  let screenshotPath = null;
  let screenshotError = null;
  let simulatorLogsTail = [];
  let runtimeError = null;

  try {
    const mockPort = await listenServer(mock.server, opts.mockPort);
    const reportPort = await listenServer(collector.server, opts.reportPort);

    // 1. Discover available iPhone Simulator
    const listRaw = execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    });
    const chosen = selectBestIphoneSimulator(JSON.parse(listRaw));
    simulatorInfo = {
      udid: chosen.udid,
      name: chosen.name,
      runtime: chosen.runtime,
      simulatorPatchedArkitCapability: false,
    };

    // 2. Boot Simulator (ignore already booted) & wait for bootstatus
    const bootRes = runCommand('xcrun', ['simctl', 'boot', chosen.udid], { allowFailure: true });
    if (bootRes.status !== 0 && !/already booted|current state:\s*Booted/i.test(bootRes.combined)) {
      throw new Error(`Failed to boot simulator ${chosen.udid}: ${bootRes.combined}`);
    }
    runCommand('xcrun', ['simctl', 'bootstatus', chosen.udid, '-b'], { timeoutMs: 180000 });

    // 3. Install app with smart Simulator `arkit` capability fallback
    const installRes = runCommand('xcrun', ['simctl', 'install', chosen.udid, appPath], {
      allowFailure: true,
    });
    if (installRes.status !== 0) {
      if (/UIRequiredDeviceCapabilities|arkit|incompatible|not supported/i.test(installRes.combined)) {
        const patched = patchAppInfoPlistForSimulator(appPath);
        tmpPatchRoot = patched.tmpRoot;
        runCommand('xcrun', ['simctl', 'install', chosen.udid, patched.patchedAppPath]);
        simulatorInfo.simulatorPatchedArkitCapability = true;
      } else {
        throw new Error(`xcrun simctl install failed: ${installRes.combined}`);
      }
    }

    // Terminate any stale instance before fresh launch
    runCommand('xcrun', ['simctl', 'terminate', chosen.udid, opts.bundleId], {
      allowFailure: true,
    });

    // 4. Launch app with SIMCTL_CHILD_SPATIAL_QUERY
    const smokeTarget = `http://127.0.0.1:${mockPort}/?k=${EXPECTED_TOKEN}`;
    const smokeReportUrl = `http://127.0.0.1:${reportPort}/smoke-report`;
    const spatialQuery =
      `simSmoke=1&smokeTarget=${encodeURIComponent(smokeTarget)}` +
      `&smokeReportUrl=${encodeURIComponent(smokeReportUrl)}&autoload=0`;

    runCommand('xcrun', ['simctl', 'launch', chosen.udid, opts.bundleId], {
      env: {
        ...process.env,
        SIMCTL_CHILD_SPATIAL_QUERY: spatialQuery,
      },
    });

    // 5. Wait up to --timeout-sec for POST /smoke-report
    const timeoutMs = Math.round(opts.timeoutSec * 1000);
    let timer = null;
    try {
      appReport = await Promise.race([
        collector.reportPromise,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    // 6. Best-effort screenshot capture (brief framebuffer settle + 3 retries with --type=png / --mask=ignored fallback)
    const shotVariants = [
      ['simctl', 'io', chosen.udid, 'screenshot', '--type=png', outPngAbs],
      ['simctl', 'io', chosen.udid, 'screenshot', '--mask=ignored', '--type=png', outPngAbs],
      ['simctl', 'io', chosen.udid, 'screenshot', outPngAbs],
    ];
    let lastShotErr = null;
    for (let attempt = 0; attempt < shotVariants.length; attempt += 1) {
      await new Promise((r) => setTimeout(r, attempt === 0 ? 600 : 1200));
      try { fs.rmSync(outPngAbs, { force: true }); } catch {}
      const shotRes = runCommand('xcrun', shotVariants[attempt], {
        allowFailure: true,
        timeoutMs: 30000,
      });
      const statOk = fs.existsSync(outPngAbs) && fs.statSync(outPngAbs).size > 100;
      if (shotRes.status === 0 && statOk) {
        screenshotPath = outPngAbs;
        lastShotErr = null;
        break;
      }
      lastShotErr = shotRes.combined || `exit ${shotRes.status}`;
    }
    if (!screenshotPath && lastShotErr) {
      screenshotError = lastShotErr;
    }
  } catch (err) {
    runtimeError = err?.message || String(err);
  } finally {
    await Promise.all([closeServer(mock.server), closeServer(collector.server)]);
    if (tmpPatchRoot) {
      try {
        fs.rmSync(tmpPatchRoot, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  const evaluation = evaluateSmokeOutcome({
    appReport,
    mockHits: mock.hits,
    expectedToken: EXPECTED_TOKEN,
  });
  const ok = !runtimeError && evaluation.ok;

  if (!ok && simulatorInfo.udid) {
    const logRes = runCommand(
      'xcrun',
      [
        'simctl',
        'spawn',
        simulatorInfo.udid,
        'log',
        'show',
        '--last',
        '2m',
        '--predicate',
        'process == "App"',
        '--style',
        'compact',
      ],
      { allowFailure: true, timeoutMs: 30000 }
    );
    const lines = logRes.combined
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    simulatorLogsTail = lines.slice(-40);
  }

  const report = {
    ok,
    arkitNote: ARKIT_NOTE,
    simulator: simulatorInfo,
    checks: evaluation.checks,
    failureReasons: [
      ...(runtimeError ? [`runtime_error: ${runtimeError}`] : []),
      ...(timedOut ? [`timeout_after_${opts.timeoutSec}s`] : []),
      ...evaluation.failureReasons,
    ],
    appReport,
    mockHits: mock.hits,
    screenshotPath,
    ...(screenshotError ? { screenshotError } : {}),
    ...(simulatorLogsTail.length > 0 ? { simulatorLogsTail } : {}),
    elapsedMs: Date.now() - startedAt,
  };

  fs.writeFileSync(outJsonAbs, JSON.stringify(report, null, 2), 'utf8');
  return report;
}

function printUsage() {
  console.log(
    [
      'Usage: node tools/ios_sim_smoke.mjs [options]',
      '  --app <path>              Path to Debug-iphonesimulator/App.app (required unless --dry-run-mock-only)',
      `  --bundle-id <id>          Bundle identifier (default: ${DEFAULT_BUNDLE_ID})`,
      `  --out-json <path>         Output report JSON path (default: ${DEFAULT_OUT_JSON})`,
      `  --out-png <path>          Output screenshot PNG path (default: ${DEFAULT_OUT_PNG})`,
      `  --timeout-sec <N>         Wait timeout in seconds (default: ${DEFAULT_TIMEOUT_SEC})`,
      `  --mock-port <port>        Mock tunnel server port (default: ${DEFAULT_MOCK_PORT})`,
      `  --report-port <port>      Report collector server port (default: ${DEFAULT_REPORT_PORT})`,
      '  --dry-run-mock-only       Run local HTTP self-test of mock tunnel & report collector only',
    ].join('\n')
  );
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return 0;
  }

  const summary = opts.dryRunMockOnly
    ? await runDryRunMockSelfTest(opts)
    : await runIosSimulatorSmoke(opts);

  console.log(JSON.stringify(summary, null, 2));

  if (!summary.ok && Array.isArray(summary.simulatorLogsTail) && summary.simulatorLogsTail.length > 0) {
    console.error('\n=== Simulator App Log Tail (last 40 lines) ===');
    console.error(summary.simulatorLogsTail.join('\n'));
  }

  return summary.ok ? 0 : 1;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main()
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error(`IOS_SIM_SMOKE FATAL: ${err?.stack || err}`);
      process.exit(1);
    });
}
