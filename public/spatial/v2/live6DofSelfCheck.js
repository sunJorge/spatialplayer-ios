/**
 * Spatial v2 Guided Micro-6DoF Self-Check UI, Runner & Telemetry Uploader (`live6DofSelfCheck.js`).
 * Implements WO-22 Item 4: 9 segments (3s each), per-segment pure WebGL PNG capture,
 * automatic :8443 -> :9443 fallback, server upload, and on-phone pass/fail verdict table.
 */

import {
  SELF_CHECK_SEGMENTS,
  computeLiveDisplacementProgress,
  evaluateSelfCheckRun
} from './live6DofEval.js';
import { setConfiguredServerUrl } from './settingsSheet.js';

export const SELF_CHECK_SCENES = Object.freeze({
  real: Object.freeze({
    key: 'real', labelZh: '真实空间视频',
    metaUrl: '/spatial_library/l/spatial_meta.json', videoUrl: '/spatial_library/l/spatial.mp4', frame: 45
  }),
  synth: Object.freeze({
    key: 'synth', labelZh: '合成测试场景',
    metaUrl: '/spatial_library/synth/spatial_meta.json', videoUrl: '/spatial_library/synth/spatial.mp4', frame: 45
  })
});

function escapeHtml(raw) {
  return String(raw ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function fetchWithTimeout(url, timeoutMs = 3500) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : 0;
  try {
    return await fetch(url, { method: 'GET', ...(ctrl ? { signal: ctrl.signal } : {}) });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function ensureSelfCheckServerUrl(app) {
  const curServer = String(app?._serverUrl || '').trim().replace(/\/+$/, '');
  const probeUrl = typeof app?.resolveServerUrl === 'function'
    ? app.resolveServerUrl('/spatial_library/l/spatial_meta.json')
    : `${curServer}/spatial_library/l/spatial_meta.json`;
  let primaryOk = false;
  try {
    const r = await fetchWithTimeout(probeUrl, 3500);
    primaryOk = Boolean(r && r.ok);
  } catch (_) {
    primaryOk = false;
  }
  if (!primaryOk && curServer.includes(':8443')) {
    const fallback9443Url = curServer.replace(':8443', ':9443');
    try {
      const r2 = await fetchWithTimeout(`${fallback9443Url}/spatial_library/l/spatial_meta.json`, 3500);
      if (r2 && r2.ok) {
        setConfiguredServerUrl(fallback9443Url);
        if (typeof app.onServerUrlUpdated === 'function') app.onServerUrlUpdated(fallback9443Url);
        else app._serverUrl = fallback9443Url;
        return fallback9443Url;
      }
    } catch (_) {}
  }
  return app?._serverUrl || curServer;
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function readFaceDetectedStatus(app, hp) {
  if (hp?.faceDetected === true || hp?.nativeStatus?.faceDetected === true) return true;
  if (typeof app?.headPose?.isFaceDetected === 'function' && app.headPose.isFaceDetected()) return true;
  const src = String(hp?.source || '').toLowerCase(), st = String(hp?.trackingState || '').toLowerCase();
  return (src === 'native' || src === 'mediapipe') && /^(tracking|normal|face|face_tracking|mediapipe_face|active|ok)$/.test(st);
}

function readPoseLatencySampleMs(app, hp) {
  const candidates = [
    hp?.poseLatencyMs?.lastMs,
    typeof hp?.poseLatencyMs === 'number' ? hp.poseLatencyMs : null,
    app?.headPose?.poseLatencyMs?.lastMs,
    app?.headPose?._lastPoseLatencyMs,
    hp?.nativeStatus?.poseLatencyMs
  ];
  for (const c of candidates) {
    const v = Number(c);
    if (Number.isFinite(v) && v > 0) return Number(v.toFixed(2));
  }
  return null;
}

function readUnclampedEyePose(app, hp) {
  if (hp?.unclampedEyePose && typeof hp.unclampedEyePose === 'object') {
    return { x: Number(hp.unclampedEyePose.x) || 0, y: Number(hp.unclampedEyePose.y) || 0, z: Number(hp.unclampedEyePose.z) || 0 };
  }
  const arr = app?.headPose?._unclampedPos;
  return Array.isArray(arr) && arr.length >= 3
    ? { x: Number(arr[0]) || 0, y: Number(arr[1]) || 0, z: Number(arr[2]) || 0 }
    : null;
}

const formatSignCm = (v) => `${(Number(v) || 0) >= 0 ? '+' : ''}${(Number(v) || 0).toFixed(1)}`;

function badgeHtml(pass, passText = '通过', failText = '不通过') {
  const bg = pass ? 'rgba(22,163,74,0.25)' : 'rgba(220,38,38,0.28)';
  const bd = pass ? 'rgba(74,222,128,0.65)' : 'rgba(248,113,113,0.7)';
  const fg = pass ? '#86efac' : '#fca5a5';
  return `<span style="display:inline-block;padding:1px 7px;border-radius:999px;background:${bg};border:1px solid ${bd};color:${fg};font-weight:600;font-size:11px;">${pass ? passText : failText}</span>`;
}

export function openLive6DofSelfCheck(app, options = {}) {
  const doc = globalThis?.document;
  if (!doc || !app) throw new Error('openLive6DofSelfCheck requires browser document and app instance');
  globalThis.__spatialV2SelfCheck?.close?.();
  app._settingsSheet?.close?.();

  let sceneKey = options.scene === 'synth' ? 'synth' : 'real';
  const readyCountdownMs = Number.isFinite(options.readyCountdownMs) ? Math.max(0, Number(options.readyCountdownMs)) : 2000;
  const transitionMs = Number.isFinite(options.transitionMs) ? Math.max(0, Number(options.transitionMs)) : 1000;
  const autoStart = options.autoStart !== false;

  let disposed = false, phase = 'loading', hudRafId = 0, runToken = 0, resolveDonePromise = null;
  const whenDone = new Promise((r) => { resolveDonePromise = r; });

  const overlay = doc.createElement('div');
  overlay.id = 'spatial-v2-selfcheck-overlay';
  overlay.style.cssText = [
    'position:fixed', 'top:10px', 'left:50%', 'transform:translateX(-50%)', 'width:min(620px,95vw)',
    'max-height:88vh', 'overflow-y:auto', 'z-index:55', 'background:rgba(9,13,24,0.82)',
    'backdrop-filter:blur(8px)', 'border:1px solid rgba(148,163,184,0.28)', 'border-radius:12px',
    'padding:10px 14px', 'color:#e2e8f0', 'font-size:12px', 'line-height:1.45', 'box-shadow:0 14px 36px rgba(0,0,0,0.55)'
  ].join(';');

  overlay.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong style="font-size:13px;color:#f8fafc;">微 6DoF 引导自检</strong>
        <button id="sc-scene-real" type="button" class="v2-btn">真实空间视频</button>
        <button id="sc-scene-synth" type="button" class="v2-btn">合成测试场景</button>
      </div>
      <div style="display:flex;align-items:center;gap:6px;">
        <span id="sc-face-badge" style="padding:2px 8px;border-radius:999px;font-size:11px;">检测中…</span>
        <button id="sc-btn-close" type="button" class="v2-btn">关闭</button>
      </div>
    </div>
    <div id="sc-live-pose" style="margin-top:5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:#93c5fd;">
      眼位: X +0.0cm | Y +0.0cm | Z +0.0cm
    </div>
    <div id="sc-body" style="margin-top:8px;"></div>`;
  doc.body.appendChild(overlay);

  const btnReal = overlay.querySelector('#sc-scene-real');
  const btnSynth = overlay.querySelector('#sc-scene-synth');
  const btnClose = overlay.querySelector('#sc-btn-close');
  const faceBadge = overlay.querySelector('#sc-face-badge');
  const livePoseEl = overlay.querySelector('#sc-live-pose');
  const bodyEl = overlay.querySelector('#sc-body');

  function syncSceneButtons() {
    btnReal.classList.toggle('active', sceneKey === 'real');
    btnSynth.classList.toggle('active', sceneKey === 'synth');
    const busy = phase === 'loading' || phase === 'ready' || phase === 'running' || phase === 'uploading';
    btnReal.disabled = busy;
    btnSynth.disabled = busy;
  }

  function tickHud() {
    if (disposed) return;
    hudRafId = requestAnimationFrame(tickHud);
    const hp = typeof app.getHeadPoseSummary === 'function' ? app.getHeadPoseSummary() : {};
    const ep = typeof app.getEyePose === 'function' ? app.getEyePose() : { x: 0, y: 0, z: 0 };
    const faceOk = readFaceDetectedStatus(app, hp);
    faceBadge.textContent = faceOk ? `已检测到人脸 ✓ (${hp.source || 'live'})` : '未检测到人脸 — 请正对前置摄像头';
    faceBadge.style.background = faceOk ? 'rgba(22,163,74,0.24)' : 'rgba(217,119,6,0.26)';
    faceBadge.style.border = faceOk ? '1px solid rgba(74,222,128,0.6)' : '1px solid rgba(251,191,36,0.6)';
    faceBadge.style.color = faceOk ? '#86efac' : '#fde68a';
    livePoseEl.textContent =
      `眼位: X ${formatSignCm((ep.x || 0) * 100)}cm | Y ${formatSignCm((ep.y || 0) * 100)}cm | ` +
      `Z ${formatSignCm((ep.z || 0) * 100)}cm | 帧率: ${Number(app._fps || 0).toFixed(0)}fps`;
  }
  hudRafId = requestAnimationFrame(tickHud);

  function renderIdlePrompt(statusNote = '') {
    phase = 'idle';
    syncSceneButtons();
    const note = statusNote || `场景已就绪（${SELF_CHECK_SCENES[sceneKey].labelZh} · 第 45 帧暂停），请正对前置摄像头后点击开始。`;
    bodyEl.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
      <span style="color:#cbd5e1;">${escapeHtml(note)}</span>
      <button id="sc-btn-start" type="button" class="v2-btn active" style="font-weight:600;padding:6px 14px;">开始 27 秒自检</button>
    </div>`;
    bodyEl.querySelector('#sc-btn-start')?.addEventListener('click', () => { startRun(); });
  }

  async function setupScene(targetSceneKey) {
    sceneKey = targetSceneKey === 'synth' ? 'synth' : 'real';
    phase = 'loading';
    syncSceneButtons();
    const cfg = SELF_CHECK_SCENES[sceneKey];
    bodyEl.innerHTML = `<div style="color:#cbd5e1;">正在切换人脸 6DoF 模式并加载「${cfg.labelZh}」…</div>`;
    app.setDisplayMode('mono');
    app._manualEyeLocked = false;
    if (app.headPose && app.headPose._mode !== 'face') {
      await app.headPose.start({ mode: 'face', record: true });
    }
    await ensureSelfCheckServerUrl(app);
    await app.loadAsset(cfg.metaUrl, cfg.videoUrl, { paused: true, frame: cfg.frame });
    app.video?.pause?.();
    app.renderNow();
  }

  function waitCancelableWindow(durationMs, token, onFrame) {
    return new Promise((resolve) => {
      if (durationMs <= 0) { resolve(true); return; }
      const t0 = performance.now();
      const step = (now) => {
        if (disposed || token !== runToken) { resolve(false); return; }
        const relMs = now - t0;
        onFrame(Math.min(durationMs, relMs), durationMs);
        if (relMs >= durationMs) { resolve(true); return; }
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  function renderVerdictCard(evaluation, uploadInfo) {
    phase = 'done';
    syncSceneButtons();
    const st = evaluation.stationary, lat = evaluation.latency, psnr = evaluation.psnr;
    const motionRows = evaluation.segments.slice(1).map((seg) => {
      const dirTxt = seg.directionOk ? '方向✓' : '方向✗';
      const ampTxt = `${Number(seg.signedPrimaryCm || 0).toFixed(2)}cm / ≥${(seg.minAmpM * 100).toFixed(0)}cm`;
      const crossTxt = seg.crossAxisPct === null ? '∞%' : `${seg.crossAxisPct.toFixed(1)}%`;
      return `<tr style="border-top:1px solid rgba(148,163,184,0.14);">
        <td style="padding:3px 6px;">${escapeHtml(seg.titleZh)}</td>
        <td style="padding:3px 6px;">${dirTxt} · ${ampTxt}</td>
        <td style="padding:3px 6px;">串轴 ${crossTxt}</td>
        <td style="padding:3px 6px;text-align:right;">${badgeHtml(seg.pass)}</td></tr>`;
    }).join('');
    const psnrCell = psnr.evaluated
      ? `最低 ${psnr.minPsnrDb} dB (≥30dB) ${badgeHtml(psnr.pass)}`
      : `<span style="color:#93c5fd;">${escapeHtml(psnr.labelZh)}</span>`;
    const uploadCell = uploadInfo.ok
      ? `<span style="color:#86efac;">已上传 selfcheckId=${escapeHtml(uploadInfo.selfcheckId)}</span>`
      : `<span style="color:#fca5a5;">上传失败: ${escapeHtml(uploadInfo.error)}</span>`;
    const otherSceneKey = sceneKey === 'real' ? 'synth' : 'real';
    const otherLabel = sceneKey === 'real' ? '再测合成场景' : '再测真实场景';

    bodyEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <strong style="font-size:13px;color:${evaluation.overallPass ? '#86efac' : '#fca5a5'};">
          自检结论：${evaluation.overallPass ? '设备端全项通过 ✓' : '存在未达标项 ✗'}${!evaluation.antiReplayOk ? '（禁止回放模式通过）' : ''}
        </strong>${badgeHtml(evaluation.overallPass)}
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:11.5px;margin-bottom:8px;">
        <tr style="border-top:1px solid rgba(148,163,184,0.2);">
          <td style="padding:3px 6px;">1/9 静止抖动 RMS</td>
          <td colspan="2" style="padding:3px 6px;">${st.rmsMm ?? '—'} mm (≤ 1.5 mm) · 有效率 ${Math.round((st.healthySampleRatio || 0) * 100)}%</td>
          <td style="padding:3px 6px;text-align:right;">${badgeHtml(st.pass)}</td></tr>
        <tr style="border-top:1px solid rgba(148,163,184,0.14);">
          <td style="padding:3px 6px;">位姿延迟 p95</td>
          <td colspan="2" style="padding:3px 6px;">${lat.p95Ms ?? '—'} ms (≤ 60 ms · p50=${lat.p50Ms ?? '—'} ms, n=${lat.sampleCount})</td>
          <td style="padding:3px 6px;text-align:right;">${badgeHtml(lat.pass)}</td></tr>
        ${motionRows}
        <tr style="border-top:1px solid rgba(148,163,184,0.2);">
          <td style="padding:3px 6px;">画质参考 PSNR</td>
          <td colspan="3" style="padding:3px 6px;text-align:right;">${psnrCell}</td></tr>
        <tr style="border-top:1px solid rgba(148,163,184,0.14);">
          <td style="padding:3px 6px;">服务器归档</td>
          <td colspan="3" style="padding:3px 6px;text-align:right;">${uploadCell}</td></tr>
      </table>
      <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
        <button id="sc-btn-other-scene" type="button" class="v2-btn">${otherLabel}</button>
        <button id="sc-btn-retry" type="button" class="v2-btn active">重测本场景</button>
        <button id="sc-btn-done-close" type="button" class="v2-btn">关闭</button>
      </div>`;
    bodyEl.querySelector('#sc-btn-other-scene')?.addEventListener('click', () => { switchSceneAndStart(otherSceneKey); });
    bodyEl.querySelector('#sc-btn-retry')?.addEventListener('click', () => { startRun(); });
    bodyEl.querySelector('#sc-btn-done-close')?.addEventListener('click', () => { close(); });
  }

  async function startRun() {
    const token = ++runToken;
    try {
      if (!app._loaded) await setupScene(sceneKey);
      app.setDisplayMode('mono');
      app._manualEyeLocked = false;
      if (app.headPose && app.headPose._mode !== 'face') await app.headPose.start({ mode: 'face', record: true });
      app.video?.pause?.();

      phase = 'ready';
      syncSceneButtons();
      const okReady = await waitCancelableWindow(readyCountdownMs, token, (rel, dur) => {
        bodyEl.innerHTML = `<div style="font-size:14px;font-weight:600;color:#fde68a;">请自然端稳手机正对屏幕中心… (${Math.max(0, (dur - rel) / 1000).toFixed(1)}s)</div>`;
      });
      if (!okReady) return;

      if (typeof app.headPose?.recenterToCurrentFace === 'function') {
        app.headPose.recenterToCurrentFace();
        app.setEyePose({ x: 0, y: 0, z: 0 }, false, false, true);
      } else {
        app.recenterHeadPose();
      }

      phase = 'running';
      syncSceneButtons();
      const cfg = SELF_CHECK_SCENES[sceneKey];
      const recordedSegments = [];
      let liveBaseline = { x: 0, y: 0, z: 0 };

      for (let idx = 0; idx < SELF_CHECK_SEGMENTS.length; idx++) {
        const seg = SELF_CHECK_SEGMENTS[idx];
        if (idx >= 2 && transitionMs > 0) {
          const okTrans = await waitCancelableWindow(transitionMs, token, (rel, dur) => {
            bodyEl.innerHTML = `<div style="font-size:13px;color:#93c5fd;font-weight:600;">请回正到中心位，准备 ${escapeHtml(seg.titleZh)} (${Math.max(0, (dur - rel) / 1000).toFixed(1)}s)…</div>
              <div style="color:#cbd5e1;margin-top:2px;">下一项：${escapeHtml(seg.instructionZh)}</div>`;
          });
          if (!okTrans) return;
        }

        bodyEl.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:baseline;">
            <strong style="font-size:15px;color:#f8fafc;">${escapeHtml(seg.titleZh)}</strong>
            <span id="sc-seg-timer" style="font-family:ui-monospace,monospace;font-size:13px;color:#93c5fd;">3.0s</span>
          </div>
          <div style="font-size:13px;color:#fef08a;margin:3px 0 6px;">${escapeHtml(seg.instructionZh)}</div>
          <div style="height:8px;border-radius:999px;background:rgba(30,41,59,0.9);overflow:hidden;">
            <div id="sc-prog-bar" style="height:100%;width:0%;background:#3b82f6;transition:background 0.12s;"></div>
          </div>
          <div id="sc-prog-label" style="margin-top:4px;font-size:11px;color:#cbd5e1;">采集中…</div>`;
        const timerEl = bodyEl.querySelector('#sc-seg-timer');
        const barEl = bodyEl.querySelector('#sc-prog-bar');
        const progLabelEl = bodyEl.querySelector('#sc-prog-label');

        const samples = [];
        let shotPromise = null, shotMeta = null;
        const triggerCapture = (relMs) => {
          if (shotPromise) return;
          app.syncHeadPoseNow?.();
          shotMeta = {
            screenshotEyePose: { ...app.getEyePose() },
            frameIndex: Number(app.renderer?._frameIndex ?? cfg.frame ?? 45),
            screenshotRelMs: Number(relMs.toFixed(1)),
            canvasWidth: app.canvas?.width || app.renderer?._heroWidth || 0,
            canvasHeight: app.canvas?.height || app.renderer?._heroHeight || 0
          };
          shotPromise = app.capturePngBlob();
        };

        const okSeg = await waitCancelableWindow(seg.durationMs, token, (relMs, dur) => {
          const hp = app.getHeadPoseSummary(), eyePose = { ...app.getEyePose() }, unclamped = readUnclampedEyePose(app, hp);
          samples.push({
            relMs: Number(relMs.toFixed(2)),
            monoMs: Number((hp?.poseElapsedMs ?? relMs).toFixed(2)),
            nativeT: Number((hp?.lastNativeT ?? app.headPose?.lastNativeT ?? performance.now()).toFixed(2)),
            eyePose, ...(unclamped ? { unclampedEyePose: unclamped } : {}),
            trackingState: String(hp?.trackingState || 'unknown'),
            source: String(hp?.source || 'unknown'),
            mode: String(hp?.mode || app.headPose?._mode || 'unknown'),
            fps: Number((app._fps || 0).toFixed(1)),
            poseLatencyMs: readPoseLatencySampleMs(app, hp)
          });
          if (timerEl) timerEl.textContent = `${Math.max(0, (dur - relMs) / 1000).toFixed(1)}s`;
          if (seg.kind === 'stationary') {
            if (barEl) { barEl.style.width = `${Math.min(100, (relMs / dur) * 100).toFixed(1)}%`; barEl.style.background = '#22c55e'; }
            if (progLabelEl) progLabelEl.textContent = '保持静止标定中心基准与抖动…';
            if (relMs >= 2400) triggerCapture(relMs);
          } else {
            const prog = computeLiveDisplacementProgress(seg, unclamped || eyePose, liveBaseline);
            if (barEl) { barEl.style.width = `${Math.min(100, Math.max(0, prog.ratio * 100)).toFixed(1)}%`; barEl.style.background = prog.met ? '#22c55e' : '#3b82f6'; }
            if (progLabelEl) progLabelEl.textContent = `当前方向位移: ${prog.signedCm} cm / 目标 ≥ ${prog.targetCm} cm ${prog.met ? '✓ 已达标请保持' : ''}`;
            if ((relMs >= 2100 && prog.met) || relMs >= 2650) triggerCapture(relMs);
          }
        });
        if (!okSeg) return;

        if (!shotPromise) triggerCapture(seg.durationMs);
        const blob = await shotPromise;
        if (seg.id === 'stationary') {
          const settled = samples.filter((s) => s.relMs >= 300);
          const arr = settled.length >= 5 ? settled : samples;
          if (arr.length > 0) {
            liveBaseline = {
              x: arr.reduce((a, s) => a + s.eyePose.x, 0) / arr.length,
              y: arr.reduce((a, s) => a + s.eyePose.y, 0) / arr.length,
              z: arr.reduce((a, s) => a + s.eyePose.z, 0) / arr.length
            };
          }
        }
        recordedSegments.push({ id: seg.id, index: seg.index, titleZh: seg.titleZh, ...shotMeta, blob, samples });
      }

      phase = 'uploading';
      syncSceneButtons();
      bodyEl.innerHTML = '<div style="color:#93c5fd;">正在计算自检评分并上传 9 张纯渲染截图至服务器…</div>';

      const selfcheckId = `sc_${sceneKey}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const headPoseSummary = app.getHeadPoseSummary();
      const latencyStats = typeof app.headPose?.getLatencyStats === 'function' ? app.headPose.getLatencyStats() : null;
      let evaluation = evaluateSelfCheckRun({ headPoseSummary, latencyStats, segments: recordedSegments });

      const segmentsForUpload = [];
      for (const { blob, ...rest } of recordedSegments) {
        segmentsForUpload.push({ ...rest, pngBase64: await blobToBase64(blob) });
      }

      const payload = {
        selfcheckId, createdAt: new Date().toISOString(),
        clientId: app._telemetry?.clientId || app.params?.get('clientId') || 'selfcheck_phone',
        scene: sceneKey, frameIndex: Number(app.renderer?._frameIndex ?? cfg.frame ?? 45),
        metaUrl: cfg.metaUrl, videoUrl: cfg.videoUrl,
        renditionSelection: app.getRenditionSelection?.() || null,
        rendererConfig: {
          heroWidth: app.renderer?._heroWidth || 0, heroHeight: app.renderer?._heroHeight || 0,
          meshStep: app.getMeshStep?.() || 2, cliffThreshold: app.getCliffThreshold?.() || 0.05
        },
        device: app.getDeviceInfo?.() || {}, headPoseSummary, latencyStats, evaluation,
        segments: segmentsForUpload
      };

      const wantJudge = Boolean(options.judge || app.params?.get('judge') === '1');
      const endpoint = app.resolveServerUrl(`/api/spatial/v2/telemetry/selfcheck${wantJudge ? '?judge=1' : ''}`);
      let uploadInfo = { ok: false, selfcheckId, error: '' };
      try {
        const resp = await fetch(endpoint, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
        });
        const resJson = await resp.json();
        if (!resp.ok || !resJson?.ok) throw new Error(resJson?.error || `HTTP ${resp.status}`);
        uploadInfo = { ok: true, selfcheckId: resJson.selfcheckId || selfcheckId, dirPath: resJson.dirPath || null };
        if (resJson.evaluation) evaluation = resJson.evaluation;
      } catch (upErr) {
        uploadInfo = { ok: false, selfcheckId, error: String(upErr?.message || upErr) };
      }

      if (disposed || token !== runToken) return;
      const finalOut = { selfcheckId: uploadInfo.selfcheckId, scene: sceneKey, evaluation, upload: uploadInfo };
      globalThis.__spatialV2LastSelfCheckResult = finalOut;
      renderVerdictCard(evaluation, uploadInfo);
      if (resolveDonePromise) { resolveDonePromise(finalOut); resolveDonePromise = null; }
    } catch (err) {
      if (disposed || token !== runToken) return;
      phase = 'error';
      syncSceneButtons();
      app.recordError?.(`selfcheck: ${err.message || err}`);
      bodyEl.innerHTML = `<div style="color:#fca5a5;">自检执行出错: ${escapeHtml(err.message || err)}
        <button id="sc-err-retry" type="button" class="v2-btn active" style="margin-left:8px;">重试</button></div>`;
      bodyEl.querySelector('#sc-err-retry')?.addEventListener('click', () => { switchSceneAndStart(sceneKey); });
    }
  }

  async function switchSceneAndStart(nextKey, shouldStart = true) {
    runToken += 1;
    try {
      await setupScene(nextKey);
      if (disposed) return;
      if (shouldStart) await startRun();
      else renderIdlePrompt();
    } catch (err) {
      phase = 'error';
      syncSceneButtons();
      bodyEl.innerHTML = `<div style="color:#fca5a5;">加载场景失败: ${escapeHtml(err.message || err)}</div>`;
    }
  }

  function close() {
    if (disposed) return;
    disposed = true;
    runToken += 1;
    if (hudRafId) { cancelAnimationFrame(hudRafId); hudRafId = 0; }
    overlay.remove();
    if (globalThis.__spatialV2SelfCheck === handle) globalThis.__spatialV2SelfCheck = null;
  }

  btnClose.addEventListener('click', close);
  btnReal.addEventListener('click', () => { if (sceneKey !== 'real') switchSceneAndStart('real', false); });
  btnSynth.addEventListener('click', () => { if (sceneKey !== 'synth') switchSceneAndStart('synth', false); });

  const handle = {
    overlay, getState: () => ({ phase, scene: sceneKey, disposed }),
    startRun, switchScene: (k) => switchSceneAndStart(k, false), close, whenDone
  };
  globalThis.__spatialV2SelfCheck = handle;
  switchSceneAndStart(sceneKey, autoStart);
  return handle;
}

export const startLive6DofSelfCheck = openLive6DofSelfCheck;
export default openLive6DofSelfCheck;
