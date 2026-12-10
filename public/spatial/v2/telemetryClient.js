/**
 * Spatial v2 Telemetry & Remote Control Client (`?telemetry=1`).
 * Reports `{ device, fps, frameTimeMs, textureUploadMs, droppedFrames, errors, eyePose, headPose }`
 * every 2 seconds (or `?telemetryMs=`) to `/api/spatial/v2/telemetry` and executes remote commands
 * (`load_asset`, `set_eye_pose`, `capture_screenshot`, `set_pose_and_screenshot`,
 *  `start_pose_replay`, `stop_pose_replay`, `export_pose_recording`, `get_pose_snapshot`)
 * via HTTP long-polling.
 */
export function startTelemetryClient(app, options = {}) {
  const defaultEndpoint =
    typeof app.resolveServerUrl === 'function'
      ? app.resolveServerUrl('/api/spatial/v2/telemetry')
      : '/api/spatial/v2/telemetry';
  const endpoint = options.endpoint || defaultEndpoint;
  const intervalMs = Math.max(100, Number(options.intervalMs) || 2000);
  const clientId =
    options.clientId ||
    `v2_${Math.random().toString(36).slice(2, 9)}_${Date.now().toString(36)}`;

  let stopped = false;
  let reportCount = 0;
  const executedCommands = new Set();
  const winDtBuf = new Float32Array(2048);
  let winDtCount = 0;
  let prevWinTs = performance.now();
  let prevTotalFrames = -1;
  let prevDroppedFrames = -1;
  let prevUploadCount = -1;
  let attachedDtHook = false;

  if (typeof app.onRenderFrameDt === 'function' && !app._onFrameDtSample && app.params?.get('probe') !== '1') {
    attachedDtHook = true;
    app.onRenderFrameDt((dt) => {
      if (winDtCount < winDtBuf.length) winDtBuf[winDtCount++] = dt;
    });
  }

  function consumeWindowStats(stats) {
    const now = performance.now();
    const windowDurationMs = Number(Math.max(1, now - prevWinTs).toFixed(2));
    prevWinTs = now;

    const totalNow = Number(stats.totalFrames || 0);
    const droppedNow = Number(stats.droppedFrames || 0);
    const uploadNow = Number(stats.uploadCount || 0);

    const deltaTotal = prevTotalFrames >= 0 ? Math.max(0, totalNow - prevTotalFrames) : 0;
    const deltaDropped = prevDroppedFrames >= 0 ? Math.max(0, droppedNow - prevDroppedFrames) : 0;
    const deltaUploads = prevUploadCount >= 0 ? Math.max(0, uploadNow - prevUploadCount) : 0;
    prevTotalFrames = totalNow;
    prevDroppedFrames = droppedNow;
    prevUploadCount = uploadNow;

    let dtStats = null;
    if (winDtCount > 0) {
      const sorted = Array.from(winDtBuf.subarray(0, winDtCount)).sort((a, b) => a - b);
      let sum = 0;
      for (let i = 0; i < winDtCount; i++) sum += sorted[i];
      const mean = sum / winDtCount;
      dtStats = {
        sampleCount: winDtCount,
        meanMs: Number(mean.toFixed(3)),
        p50Ms: Number(sorted[Math.min(winDtCount - 1, Math.max(0, Math.ceil(0.5 * winDtCount) - 1))].toFixed(3)),
        p95Ms: Number(sorted[Math.min(winDtCount - 1, Math.max(0, Math.ceil(0.95 * winDtCount) - 1))].toFixed(3)),
        maxMs: Number(sorted[winDtCount - 1].toFixed(3)),
        renderFps: Number((1000 / Math.max(0.001, mean)).toFixed(2))
      };
      winDtCount = 0;
    }

    const effTotal = deltaTotal || deltaUploads;
    const presented = Math.max(0, effTotal - deltaDropped);
    return {
      windowDurationMs,
      deltaTotalVideoFrames: effTotal,
      deltaDroppedVideoFrames: deltaDropped,
      deltaUploadedFrames: deltaUploads,
      droppedFrameRatio: effTotal > 0 ? Number((deltaDropped / effTotal).toFixed(6)) : 0,
      videoPresentedFps: Number(((presented * 1000) / windowDurationMs).toFixed(2)),
      frameTimeMs: dtStats || stats.frameTimeMs || null
    };
  }

  async function postAck(commandId, ok, result = null, error = null) {
    try {
      await fetch(`${endpoint}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, commandId, ok, result, error })
      });
    } catch (_) {}
  }

  async function uploadScreenshot(commandId, label) {
    const blob = await app.capturePngBlob();
    const qs = new URLSearchParams({
      clientId,
      commandId: commandId || '',
      label: label || 'remote'
    });
    const resp = await fetch(`${endpoint}/screenshot?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: blob
    });
    if (!resp.ok) {
      throw new Error(`Screenshot upload failed (${resp.status})`);
    }
    return resp.json();
  }

  async function executeCommand(cmd) {
    if (!cmd || !cmd.commandId || executedCommands.has(cmd.commandId)) return;
    executedCommands.add(cmd.commandId);
    const p = cmd.payload || {};

    try {
      if (cmd.type === 'load_asset') {
        if (p.photo) {
          await app.loadPhoto(p.photo, { plyUrl: p.ply });
        } else {
          await app.loadAsset(p.meta, p.video);
        }
        app.renderNow();
        await postAck(cmd.commandId, true, {
          photo: p.photo || null,
          meta: p.meta || null,
          video: p.video || null,
          mediaKind: typeof app.getMediaKind === 'function' ? app.getMediaKind() : 'video',
          videoDecodeFallback: app.getVideoDecodeFallback ? app.getVideoDecodeFallback() : null
        });
        return;
      }

      if (cmd.type === 'set_eye_pose') {
        if (p.mode === 'mono' || p.mode === 'stereo') {
          app.setDisplayMode(p.mode);
        }
        app.setEyePose({ x: p.x, y: p.y, z: p.z });
        app.renderNow();
        await postAck(cmd.commandId, true, { eyePose: app.getEyePose(), mode: app.getDisplayMode() });
        return;
      }

      if (cmd.type === 'capture_screenshot') {
        app.renderNow();
        await uploadScreenshot(cmd.commandId, p.label || 'capture');
        return;
      }

      if (cmd.type === 'set_pose_and_screenshot') {
        if (p.mode === 'mono' || p.mode === 'stereo') {
          app.setDisplayMode(p.mode);
        }
        if (Number.isFinite(Number(p.frame))) {
          await app.seekToFrame(Number(p.frame));
        }
        app.setEyePose({ x: p.x, y: p.y, z: p.z });
        app.renderNow();
        await uploadScreenshot(cmd.commandId, p.label || 'pose_shot');
        return;
      }

      if (cmd.type === 'start_pose_replay') {
        const status = await app.startPoseReplay(p);
        await postAck(cmd.commandId, true, status);
        return;
      }

      if (cmd.type === 'stop_pose_replay') {
        const status = await app.stopPoseReplay();
        await postAck(cmd.commandId, true, status);
        return;
      }

      if (cmd.type === 'export_pose_recording') {
        const rec = await app.exportPoseRecording(p);
        await postAck(cmd.commandId, true, rec);
        return;
      }

      if (cmd.type === 'get_pose_snapshot') {
        if (app.headPose && typeof app.headPose.refreshNativeStatus === 'function') {
          await app.headPose.refreshNativeStatus();
        }
        if (typeof app.syncHeadPoseNow === 'function') {
          app.syncHeadPoseNow();
        }
        const appUpdate =
          typeof app.getAppUpdateSummaryAsync === 'function'
            ? await app.getAppUpdateSummaryAsync()
            : typeof app.getAppUpdateSummary === 'function'
              ? app.getAppUpdateSummary()
              : null;
        await postAck(cmd.commandId, true, {
          eyePose: app.getEyePose(),
          headPose: app.getHeadPoseSummary(),
          appUpdate
        });
        return;
      }

      if (cmd.type === 'check_app_update' || cmd.type === 'get_app_update_status') {
        if (cmd.type === 'check_app_update' && app.updater?.checkAndStageUpdate) {
          await app.updater.checkAndStageUpdate({
            serverUrl: p.serverUrl || app._serverUrl,
            channel: p.channel || undefined,
            force: true,
            allowRetryFailed: Boolean(p.allowRetryFailed)
          });
        }
        const appUpdate =
          typeof app.getAppUpdateSummaryAsync === 'function'
            ? await app.getAppUpdateSummaryAsync()
            : typeof app.getAppUpdateSummary === 'function'
              ? app.getAppUpdateSummary()
              : null;
        await postAck(cmd.commandId, true, { appUpdate });
        return;
      }

      await postAck(cmd.commandId, false, null, `Unknown command type: ${cmd.type}`);
    } catch (err) {
      app.recordError(`telemetry_cmd(${cmd.type}): ${err.message || err}`);
      await postAck(cmd.commandId, false, null, String(err.message || err));
    }
  }

  async function processCommands(cmds) {
    if (!Array.isArray(cmds) || cmds.length === 0) return;
    for (const c of cmds) {
      if (stopped) break;
      await executeCommand(c);
    }
  }

  async function sendReportOnce() {
    if (stopped) return;
    if (app.headPose && typeof app.headPose.refreshNativeStatus === 'function') {
      await app.headPose.refreshNativeStatus();
    }
    const stats = app.getPerfSnapshot();
    const windowStats = consumeWindowStats(stats);
    const mergedFrameTimeMs = {
      ...(windowStats.frameTimeMs || stats.frameTimeMs || {}),
      windowStats
    };
    const payload = {
      clientId,
      device: app.getDeviceInfo(),
      fps: Number((windowStats.frameTimeMs?.renderFps ?? stats.fps).toFixed(2)),
      frameTimeMs: mergedFrameTimeMs,
      textureUploadMs: Number(stats.lastUploadMs.toFixed(3)),
      droppedFrames: stats.droppedFrames,
      errors: app.getCapturedErrors(),
      mode: app.getDisplayMode(),
      eyePose: app.getEyePose(),
      headPose: typeof app.getHeadPoseSummary === 'function' ? app.getHeadPoseSummary() : null,
      appUpdate: typeof app.getAppUpdateSummary === 'function' ? app.getAppUpdateSummary() : null,
      videoDecodeFallback:
        typeof app.getVideoDecodeFallback === 'function' ? app.getVideoDecodeFallback() : null,
      videoTime: stats.videoTime,
      uploadCount: stats.uploadCount
    };
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (resp.ok) {
        const json = await resp.json();
        reportCount = Number(json.reportCount || reportCount + 1);
        await processCommands(json.commands);
      }
    } catch (err) {
      app.recordError(`telemetry_post: ${err.message || err}`);
    }
  }

  async function pollLoop() {
    while (!stopped) {
      try {
        const qs = new URLSearchParams({ clientId, timeoutMs: '10000' });
        const resp = await fetch(`${endpoint}/poll?${qs.toString()}`);
        if (resp.ok) {
          const json = await resp.json();
          await processCommands(json.commands);
        } else {
          await new Promise((r) => setTimeout(r, 500));
        }
      } catch (_) {
        if (!stopped) {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    }
  }

  sendReportOnce();
  const timerId = setInterval(sendReportOnce, intervalMs);
  pollLoop();

  return {
    clientId,
    getReportCount: () => reportCount,
    sendReportOnce,
    stop() {
      stopped = true;
      clearInterval(timerId);
      if (attachedDtHook && typeof app.onRenderFrameDt === 'function') {
        app.onRenderFrameDt(null);
      }
    }
  };
}
