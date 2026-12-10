/**
 * Spatial v2 In-App Settings Page & Server URL Resolver (`public/spatial/v2/settingsSheet.js`).
 */

export const DEFAULT_SERVER_URL = 'https://192.168.1.3:8443';
export const SERVER_URL_STORAGE_KEY = 'spatial_v2_server_url';
const LAST_META_STORAGE_KEY = 'spatial_v2_last_meta';
const LAST_VIDEO_STORAGE_KEY = 'spatial_v2_last_video';

let _cachedProbedBase = '';
let _cachedProbedFor = '';

export function normalizeServerUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_SERVER_URL;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export function isNativeCapacitorShell(globalObj = globalThis) {
  const cap = globalObj?.Capacitor;
  if (!cap) return false;
  if (typeof cap.isNativePlatform === 'function') return Boolean(cap.isNativePlatform());
  const p = typeof cap.getPlatform === 'function' ? cap.getPlatform() : cap.platform;
  return p === 'android' || p === 'ios';
}

export function getConfiguredServerUrl(storage = globalThis?.localStorage) {
  try {
    const saved = storage?.getItem?.(SERVER_URL_STORAGE_KEY);
    return normalizeServerUrl(saved || DEFAULT_SERVER_URL);
  } catch (_) {
    return DEFAULT_SERVER_URL;
  }
}

export function setConfiguredServerUrl(url, storage = globalThis?.localStorage) {
  const normalized = normalizeServerUrl(url);
  try { storage?.setItem?.(SERVER_URL_STORAGE_KEY, normalized); } catch (_) {}
  return normalized;
}

export function resolveSpatialServerUrl(
  pathOrUrl,
  { nativeShell = isNativeCapacitorShell(), serverUrl = getConfiguredServerUrl() } = {}
) {
  const raw = String(pathOrUrl || '').trim();
  if (!raw) return '';
  if (/^(https?:|blob:|data:)/i.test(raw)) return raw;
  if (!nativeShell) return raw;
  const base = normalizeServerUrl(serverUrl);
  try {
    const parsedBase = new URL(base);
    const token = (parsedBase.searchParams.get('k') || '').trim();
    const resolved = new URL(raw.startsWith('/') ? raw : `/${raw}`, `${parsedBase.origin}/`);
    if (token) resolved.searchParams.set('k', token);
    return resolved.href;
  } catch (_) {
    const cleanBase = base.split(/[?#]/)[0].replace(/\/+$/, '');
    return raw.startsWith('/') ? `${cleanBase}${raw}` : `${cleanBase}/${raw}`;
  }
}

export async function resolveActiveApiBaseUrl(
  preferredServerUrl,
  {
    probePath = '/api/spatial/v2/mediapipe/face_landmarker.task',
    fetchFn = globalThis?.fetch,
    nativeShell = isNativeCapacitorShell()
  } = {}
) {
  const locOrigin = globalThis?.location?.origin || '';
  const base1 = !nativeShell && /^https?:\/\//i.test(locOrigin) && !preferredServerUrl
    ? locOrigin.replace(/\/+$/, '')
    : normalizeServerUrl(preferredServerUrl || getConfiguredServerUrl());
  if (!base1.includes(':8443') || typeof fetchFn !== 'function') return base1;
  if (_cachedProbedFor === base1 && _cachedProbedBase) return _cachedProbedBase;

  try {
    const r1 = await fetchFn(`${base1}${probePath}`, { method: 'HEAD' });
    if (r1 && r1.status !== 404 && r1.status < 500) {
      _cachedProbedFor = base1; _cachedProbedBase = base1;
      return base1;
    }
  } catch (_) {}

  const base2 = base1.replace(':8443', ':9443');
  try {
    const r2 = await fetchFn(`${base2}/api/spatial/ping`, { method: 'GET' });
    if (r2 && r2.status !== 404 && r2.status < 500) {
      _cachedProbedFor = base1; _cachedProbedBase = base2;
      return base2;
    }
  } catch (_) {}
  return base1;
}

export function createSettingsSheet(app) {
  const doc = globalThis?.document;
  if (!doc) return null;

  const nativeShell = isNativeCapacitorShell();
  const backdrop = doc.createElement('div');
  backdrop.id = 'spatial-v2-settings-modal';
  backdrop.style.cssText = [
    'position:fixed', 'inset:0', 'z-index:40', 'display:none',
    'align-items:center', 'justify-content:center',
    'background:rgba(5,7,12,0.82)', 'backdrop-filter:blur(6px)', 'padding:16px'
  ].join(';');

  backdrop.innerHTML = `
    <div style="width:min(540px,94vw);max-height:92vh;overflow:auto;background:#101522;border:1px solid rgba(148,163,184,0.25);border-radius:12px;padding:18px 20px;color:#e2e8f0;font-size:13px;line-height:1.5;box-shadow:0 20px 50px rgba(0,0,0,0.6);">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
        <strong style="font-size:15px;color:#f8fafc;">SpatialPlayer 设置 (v2 外壳)</strong>
        <button id="v2-settings-close" type="button" class="v2-btn">关闭</button>
      </div>
      <div style="margin-bottom:10px;">
        <label style="display:block;color:#94a3b8;margin-bottom:4px;">本机网关服务器地址（默认 ${DEFAULT_SERVER_URL}）</label>
        <div style="display:flex;gap:8px;">
          <input id="v2-input-server-url" type="url" spellcheck="false"
            style="flex:1;padding:7px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.3);background:#090d16;color:#f1f5f9;font-size:13px;" />
          <button id="v2-btn-ping-server" type="button" class="v2-btn">测试连接</button>
        </div>
        <div id="v2-ping-result" style="margin-top:4px;font-size:12px;color:#94a3b8;"></div>
      </div>
      <div style="margin-bottom:10px;">
        <label style="display:block;color:#94a3b8;margin-bottom:4px;">位姿追踪模式 (Pose Mode)</label>
        <select id="v2-select-pose-mode"
          style="width:100%;padding:7px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.3);background:#090d16;color:#f1f5f9;font-size:12px;">
          <option value="auto">自动（手持人脸 / 头显后置）</option>
          <option value="face">强制前置人脸 (Face 6DoF)</option>
          <option value="world">强制后置世界 (World 6DoF)</option>
          <option value="off">关闭位姿追踪</option>
        </select>
      </div>
      <div style="margin-bottom:10px;">
        <label style="display:block;color:#94a3b8;margin-bottom:4px;">空间元数据路径或 URL (spatial_meta.json)</label>
        <input id="v2-input-meta-url" type="text" spellcheck="false" placeholder="/spatial_library/.../spatial_meta.json"
          style="width:100%;padding:7px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.3);background:#090d16;color:#f1f5f9;font-size:12px;" />
      </div>
      <div style="margin-bottom:12px;">
        <label style="display:block;color:#94a3b8;margin-bottom:4px;">空间视频路径或 URL (spatial.mp4)</label>
        <input id="v2-input-video-url" type="text" spellcheck="false" placeholder="/spatial_library/.../spatial.mp4"
          style="width:100%;padding:7px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.3);background:#090d16;color:#f1f5f9;font-size:12px;" />
      </div>
      <div id="v2-pose-diag" style="margin-bottom:12px;padding:8px 10px;border-radius:6px;background:#090d16;border:1px solid rgba(148,163,184,0.16);font-size:12px;color:#cbd5e1;">
        位姿状态加载中…
      </div>
      <div style="margin-bottom:14px;padding:10px 12px;border-radius:8px;background:rgba(37,99,235,0.12);border:1px solid rgba(96,165,250,0.35);">
        <div style="font-weight:600;color:#93c5fd;margin-bottom:6px;">微 6DoF 自检</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="v2-btn-selfcheck-real" type="button" class="v2-btn active">微 6DoF 自检（真实空间视频）</button>
          <button id="v2-btn-selfcheck-synth" type="button" class="v2-btn">自检（合成测试场景）</button>
        </div>
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
        <button id="v2-btn-recenter-pose" type="button" class="v2-btn">眼位重新居中</button>
        <button id="v2-btn-save-server" type="button" class="v2-btn active">保存设置</button>
        <button id="v2-btn-load-asset" type="button" class="v2-btn active">保存并加载素材</button>
      </div>
    </div>
  `;

  doc.body.appendChild(backdrop);

  const serverInput = backdrop.querySelector('#v2-input-server-url');
  const poseModeSelect = backdrop.querySelector('#v2-select-pose-mode');
  const metaInput = backdrop.querySelector('#v2-input-meta-url');
  const videoInput = backdrop.querySelector('#v2-input-video-url');
  const pingResult = backdrop.querySelector('#v2-ping-result');
  const poseDiag = backdrop.querySelector('#v2-pose-diag');

  serverInput.value = getConfiguredServerUrl();
  if (poseModeSelect && typeof app.getPoseModeOverride === 'function') {
    poseModeSelect.value = app.getPoseModeOverride();
  }
  try {
    metaInput.value = app.params.get('meta') || localStorage.getItem(LAST_META_STORAGE_KEY) || '';
    videoInput.value = app.params.get('video') || localStorage.getItem(LAST_VIDEO_STORAGE_KEY) || '';
  } catch (_) {}

  function refreshPoseDiagnostics() {
    const hp = app.getHeadPoseSummary();
    const ns = hp.nativeStatus || {};
    const arBackendLabel = ns.platform === 'ios' ? 'ARKit' : 'ARCore';
    const rawSupp = ns.arSupported ?? ns.arkitSupported ?? ns.arcoreSupported;
    const rawInst = ns.arInstalled ?? ns.arkitInstalled ?? ns.arcoreInstalled;
    const arText = rawSupp === undefined
      ? '非原生外壳 (Web/桌面)'
      : `supported=${Boolean(rawSupp)}, face=${Boolean(ns.faceSupported ?? ns.platform === 'ios')}, state=${ns.trackingState || hp.trackingState}`;
    const lat = hp.poseLatencyMs || {};
    const latText = `延迟 p95: ${Number(lat.p95Ms || 0).toFixed(1)}ms (n=${lat.sampleCount || 0})`;
    const upd = typeof app.getAppUpdateSummary === 'function' ? app.getAppUpdateSummary() : null;
    const updLine = upd
      ? `\n热更新包: v${upd.effectiveVersion} [${upd.isOta ? 'OTA' : 'builtin'}] | 通道: ${upd.channel} | 状态: ${upd.checkStatus}` +
        (upd.stagedNextBundle ? ` (待重启切换 → v${upd.stagedNextBundle.version})` : '') +
        (upd.lastFailedBundle ? ` | 上次失败回滚: v${upd.lastFailedBundle.version}` : '')
      : '';
    poseDiag.style.whiteSpace = 'pre-line';
    poseDiag.textContent =
      `位姿来源: ${hp.source} | 模式: ${hp.mode || 'idle'} (${hp.coordinateSystem || 'world'}) | 状态: ${hp.trackingState}\n` +
      `${arBackendLabel}: ${arText} | ${latText}\n` +
      `当前眼位: (${hp.eyePose.x.toFixed(3)}, ${hp.eyePose.y.toFixed(3)}, ${hp.eyePose.z.toFixed(3)}) m` +
      updLine;
  }

  let diagTimer = 0;
  function open() {
    serverInput.value = getConfiguredServerUrl();
    if (poseModeSelect && typeof app.getPoseModeOverride === 'function') {
      poseModeSelect.value = app.getPoseModeOverride();
    }
    refreshPoseDiagnostics();
    backdrop.style.display = 'flex';
    clearInterval(diagTimer);
    diagTimer = setInterval(refreshPoseDiagnostics, 500);
  }

  function close() {
    backdrop.style.display = 'none';
    clearInterval(diagTimer);
  }

  backdrop.querySelector('#v2-settings-close').addEventListener('click', close);
  backdrop.addEventListener('click', (ev) => { if (ev.target === backdrop) close(); });

  poseModeSelect.addEventListener('change', async () => {
    if (typeof app.setPoseModeOverride === 'function') {
      await app.setPoseModeOverride(poseModeSelect.value);
      refreshPoseDiagnostics();
    }
  });

  backdrop.querySelector('#v2-btn-recenter-pose').addEventListener('click', () => {
    app.recenterHeadPose();
    refreshPoseDiagnostics();
  });

  async function launchSelfCheck(scene) {
    close();
    try {
      const mod = await import('./live6DofSelfCheck.js');
      const fn = mod.openLive6DofSelfCheck || mod.default;
      if (typeof fn === 'function') await fn(app, { scene });
    } catch (err) {
      app.recordError(err?.message || String(err));
    }
  }
  backdrop.querySelector('#v2-btn-selfcheck-real').addEventListener('click', () => launchSelfCheck('real'));
  backdrop.querySelector('#v2-btn-selfcheck-synth').addEventListener('click', () => launchSelfCheck('synth'));

  backdrop.querySelector('#v2-btn-ping-server').addEventListener('click', async () => {
    let saved = setConfiguredServerUrl(serverInput.value);
    pingResult.textContent = `正在连接 ${saved}/api/spatial/ping …`;
    try {
      const active = await resolveActiveApiBaseUrl(saved, { probePath: '/api/spatial/ping' });
      if (active !== saved) {
        saved = setConfiguredServerUrl(active);
        app.onServerUrlUpdated(saved);
      }
      serverInput.value = saved;
      const resp = await fetch(`${saved}/api/spatial/ping`, { method: 'GET' });
      const data = await resp.json();
      pingResult.textContent = resp.ok && data?.ok
        ? `连接成功 (${saved}${data.encrypted ? ', TLS 已加密' : ''})`
        : `返回状态 HTTP ${resp.status}`;
    } catch (err) {
      pingResult.textContent = `连接失败: ${err.message || err}`;
    }
  });

  backdrop.querySelector('#v2-btn-save-server').addEventListener('click', () => {
    const saved = setConfiguredServerUrl(serverInput.value);
    serverInput.value = saved;
    app.onServerUrlUpdated(saved);
    pingResult.textContent = `已保存服务器地址: ${saved}`;
  });

  backdrop.querySelector('#v2-btn-load-asset').addEventListener('click', async () => {
    const saved = setConfiguredServerUrl(serverInput.value);
    serverInput.value = saved;
    app.onServerUrlUpdated(saved);
    const metaVal = metaInput.value.trim();
    const videoVal = videoInput.value.trim();
    if (!metaVal) {
      pingResult.textContent = '请填写空间元数据地址（视频需同时填写 spatial.mp4 地址）';
      return;
    }
    try {
      localStorage.setItem(LAST_META_STORAGE_KEY, metaVal);
      localStorage.setItem(LAST_VIDEO_STORAGE_KEY, videoVal);
    } catch (_) {}
    close();
    try {
      if (!videoVal && typeof app.loadPhoto === 'function') await app.loadPhoto(metaVal);
      else await app.loadAsset(metaVal, videoVal);
    } catch (err) {
      app.recordError(err.message || String(err));
    }
  });

  if (
    nativeShell &&
    !app.params.get('photo') &&
    !app.params.get('meta') &&
    !app.params.get('video') &&
    !app.params.get('selfcheck') &&
    app.params.get('hud') !== '0'
  ) {
    open();
  }

  return { open, close, refreshPoseDiagnostics };
}
