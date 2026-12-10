/**
 * Collapsible PC & Mobile Debug / Calibration Drawer (`client/src/ui/debugPanel.js`).
 */

export function createDebugPanel(app, containerEl) {
  if (!containerEl || typeof document === "undefined") return null;

  containerEl.innerHTML = `
    <div class="dbg-header">
      <div class="dbg-title">4DGS 调试与光学标定</div>
      <button type="button" class="dbg-close-btn" id="dbg-close" title="关闭面板">✕</button>
    </div>
    <div class="dbg-body">
      <section class="dbg-section">
        <div class="dbg-sec-title">实时遥测 (Telemetry)</div>
        <div class="dbg-metrics-grid">
          <div class="dbg-metric"><span>FPS</span><strong id="dbg-m-fps">0.0</strong></div>
          <div class="dbg-metric"><span>帧耗时 p50/p95</span><strong id="dbg-m-frame">0 / 0 ms</strong></div>
          <div class="dbg-metric"><span>Sort / Draw</span><strong id="dbg-m-sd">0 / 0 ms</strong></div>
          <div class="dbg-metric"><span>活跃 Splats</span><strong id="dbg-m-splats">0</strong></div>
          <div class="dbg-metric"><span>Pose 延迟 p95</span><strong id="dbg-m-lat">0.0 ms</strong></div>
          <div class="dbg-metric"><span>VRAM 估算</span><strong id="dbg-m-vram">0 MB</strong></div>
        </div>
        <div class="dbg-pose-line" id="dbg-m-pose">Pose: idle | Pos (0/0/0cm) | Look (0.0°/0.0°) | Stress 0%</div>
        <div class="dbg-pose-line" id="dbg-m-cov">Coverage: uncovered=0.0% | hardHoles=0.00% | covPull=0.00</div>
        <div class="dbg-pose-line" id="dbg-m-v5">V5 Meta: scale=1.00 | aspect=— | layers=—</div>
        <div class="dbg-pose-line" id="dbg-m-atw">ATW: off | Display 0.0 / Content 0.0 fps | Warp 0.00° (p95 0.00°)</div>
        <div class="dbg-pose-line" id="dbg-m-avbg">A/V Sync: 0.0 ms (p95 0.0 ms · none) | BG Mesh: off</div>
        <div class="dbg-pose-line" id="dbg-m-stream">Stream: off</div>
        <div class="dbg-stress-wrap">
          <div class="dbg-stress-label">
            <span>半圆站位软边界张力 (Standing Boundary)</span>
            <span id="dbg-m-stress-val">0%</span>
          </div>
          <div class="dbg-stress-track"><div class="dbg-stress-fill" id="dbg-m-stress-bar"></div></div>
        </div>
      </section>

      <section class="dbg-section">
        <div class="dbg-sec-title">场景与服务器 (Scene &amp; Server)</div>
        <div class="dbg-row">
          <label for="dbg-server-url">服务器地址</label>
          <div class="dbg-inline">
            <input id="dbg-server-url" type="url" spellcheck="false" placeholder="https://192.168.1.3:8793" />
            <button type="button" class="dbg-btn" id="dbg-btn-server-apply">应用</button>
          </div>
        </div>
        <div class="dbg-row">
          <label class="dbg-check-row">
            <input id="dbg-show-legacy" type="checkbox" /> 显示旧版本（过时，仅供对照）
          </label>
        </div>
        <div class="dbg-row">
          <label for="dbg-scene-select">场景 (Catalog)</label>
          <select id="dbg-scene-select"></select>
        </div>
        <div class="dbg-row">
          <label for="dbg-variant-select">版本 (Variant)</label>
          <select id="dbg-variant-select"></select>
        </div>
        <div class="dbg-row">
          <label for="dbg-tier-select">性能档位 (Device Tier)</label>
          <select id="dbg-tier-select">
            <option value="auto">Auto (自动探测)</option>
            <option value="pc_desktop">pc_desktop</option>
            <option value="full">full (无降档对比)</option>
            <option value="ios_high">ios_high</option>
            <option value="android_high">android_high</option>
            <option value="android_mid">android_mid</option>
            <option value="android_low_adreno540">android_low_adreno540</option>
          </select>
        </div>
        <div class="dbg-btn-row">
          <label class="dbg-btn dbg-file-btn">
            打开本地 .tsog/.ply
            <input id="dbg-file-model" type="file" accept=".tsog,.ply" hidden />
          </label>
          <button type="button" class="dbg-btn" id="dbg-btn-webxr">WebXR AR</button>
          <button type="button" class="dbg-btn" id="dbg-btn-selfcheck">自检闭环</button>
        </div>
      </section>

      <section class="dbg-section">
        <div class="dbg-sec-title">单眼窗户盒子与屏幕尺寸 (Window Box)</div>
        <div class="dbg-row">
          <label for="dbg-mono-scale-mode">单眼比例模式</label>
          <select id="dbg-mono-scale-mode">
            <option value="box">盒子 (微缩 · 手机/平板默认)</option>
            <option value="lifesize">真人比例 (大屏/电视/投影)</option>
          </select>
        </div>
        <div class="dbg-row">
          <label class="dbg-check-row">
            <input id="dbg-virtual-box" type="checkbox" checked /> 显示虚拟盒子边框 (增强立体窗口感)
          </label>
        </div>
        <div class="dbg-row">
          <label for="dbg-screen-diag">大屏 / PC / 投影对角线 (英寸，留空自动)</label>
          <div class="dbg-inline">
            <input id="dbg-screen-diag" type="number" min="3" max="300" step="0.5" placeholder="自动" style="width:74px;" />
            <select id="dbg-screen-aspect">
              <option value="auto">宽高比: 自动</option>
              <option value="16:9">16:9</option>
              <option value="16:10">16:10</option>
              <option value="21:9">21:9</option>
              <option value="4:3">4:3</option>
            </select>
          </div>
        </div>
        <div class="dbg-pose-line" id="dbg-m-screen-phys">物理屏幕: 自动探测</div>
      </section>

      <section class="dbg-section">
        <div class="dbg-sec-title">VR SBS 光学标定与视窗参数</div>
        <div class="dbg-slider-row">
          <label>IPD 瞳距 <span id="dbg-v-ipd">63 mm</span></label>
          <input id="dbg-s-ipd" type="range" min="55" max="72" step="0.5" value="63" />
        </div>
        <div class="dbg-slider-row">
          <label>桶形畸变 k1 <span id="dbg-v-k1">0.00</span></label>
          <input id="dbg-s-k1" type="range" min="-0.15" max="0.45" step="0.01" value="0" />
        </div>
        <div class="dbg-slider-row">
          <label>桶形畸变 k2 <span id="dbg-v-k2">0.00</span></label>
          <input id="dbg-s-k2" type="range" min="-0.15" max="0.25" step="0.01" value="0" />
        </div>
        <div class="dbg-slider-row">
          <label>VR FOV <span id="dbg-v-fov">原片</span></label>
          <input id="dbg-s-fov" type="range" min="35" max="110" step="1" value="47" />
        </div>
        <div class="dbg-slider-row">
          <label>单眼视差增益 Mono Gain <span id="dbg-v-gain">1.0×</span></label>
          <input id="dbg-s-gain" type="range" min="0.25" max="4.0" step="0.05" value="1.0" />
        </div>
        <div class="dbg-slider-row">
          <label>真实尺度 metric_scale <span id="dbg-v-scale">1.00</span></label>
          <input id="dbg-s-scale" type="range" min="0.25" max="4.0" step="0.05" value="1.0" />
        </div>
        <div class="dbg-slider-row">
          <label>渲染分辨率比例 <span id="dbg-v-res">1.00×</span></label>
          <input id="dbg-s-res" type="range" min="0.45" max="1.25" step="0.05" value="1.0" />
        </div>
        <div class="dbg-slider-row">
          <label>最大活跃点数 <span id="dbg-v-maxsplats">350k</span></label>
          <input id="dbg-s-maxsplats" type="range" min="60000" max="1500000" step="20000" value="350000" />
        </div>
        <div class="dbg-slider-row">
          <label>覆盖渐隐阈值 Coverage Fade <span id="dbg-v-cov-thresh">0.72</span></label>
          <input id="dbg-s-cov-thresh" type="range" min="0.50" max="0.92" step="0.01" value="0.72" />
        </div>
        <div class="dbg-slider-row">
          <label>覆盖过渡宽度 Transition <span id="dbg-v-cov-trans">0.36</span></label>
          <input id="dbg-s-cov-trans" type="range" min="0.06" max="0.50" step="0.01" value="0.36" />
        </div>
        <div class="dbg-slider-row">
          <label>空洞回弹阈值 Max Uncovered <span id="dbg-v-cov-maxuncov">3.0%</span></label>
          <input id="dbg-s-cov-maxuncov" type="range" min="1" max="15" step="0.5" value="3" />
        </div>
        <div class="dbg-slider-row">
          <label>半圆站位半径 (m) <span id="dbg-v-radius">0.50 m</span></label>
          <input id="dbg-s-radius" type="range" min="0.15" max="1.50" step="0.05" value="0.50" />
        </div>
        <div class="dbg-slider-row">
          <label>站位高度范围 (±m) <span id="dbg-v-height">±0.35 m</span></label>
          <input id="dbg-s-height" type="range" min="0.10" max="0.80" step="0.05" value="0.35" />
        </div>
        <div class="dbg-slider-row">
          <label>拖动灵敏度 (平移/转头) <span id="dbg-v-dragsens">1.00×</span></label>
          <input id="dbg-s-dragsens" type="range" min="0.3" max="2.5" step="0.05" value="1.0" />
        </div>
      </section>

      <section class="dbg-section">
        <div class="dbg-sec-title">位姿轨迹回放与录屏取证 (Pose Trace &amp; Bench)</div>
        <div class="dbg-btn-row">
          <label class="dbg-btn dbg-file-btn">
            导入 Trace JSON
            <input id="dbg-file-trace" type="file" accept=".json,application/json" hidden />
          </label>
          <button type="button" class="dbg-btn" id="dbg-btn-replay-stop">停止回放</button>
          <button type="button" class="dbg-btn" id="dbg-btn-trace-rec">录制轨迹</button>
          <button type="button" class="dbg-btn" id="dbg-btn-trace-exp">导出 JSON</button>
        </div>
        <div class="dbg-btn-row" style="margin-top:6px;">
          <button type="button" class="dbg-btn" id="dbg-btn-ev-start">开始录屏取证</button>
          <button type="button" class="dbg-btn" id="dbg-btn-ev-stop">停止并上传</button>
        </div>
        <div class="dbg-trace-status" id="dbg-trace-status">轨迹状态: 空闲</div>
      </section>
    </div>
  `;

  const $ = (id) => containerEl.querySelector(`#${id}`);
  const els = {
    close: $("dbg-close"),
    fps: $("dbg-m-fps"),
    frame: $("dbg-m-frame"),
    sd: $("dbg-m-sd"),
    splats: $("dbg-m-splats"),
    lat: $("dbg-m-lat"),
    vram: $("dbg-m-vram"),
    pose: $("dbg-m-pose"),
    cov: $("dbg-m-cov"),
    v5: $("dbg-m-v5"),
    atw: $("dbg-m-atw"),
    avbg: $("dbg-m-avbg"),
    stream: $("dbg-m-stream"),
    stressVal: $("dbg-m-stress-val"),
    stressBar: $("dbg-m-stress-bar"),
    serverUrl: $("dbg-server-url"),
    btnServerApply: $("dbg-btn-server-apply"),
    chkShowLegacy: $("dbg-show-legacy"),
    sceneSel: $("dbg-scene-select"),
    variantSel: $("dbg-variant-select"),
    tierSel: $("dbg-tier-select"),
    fileModel: $("dbg-file-model"),
    btnWebXr: $("dbg-btn-webxr"),
    btnSelfCheck: $("dbg-btn-selfcheck"),
    monoScaleSel: $("dbg-mono-scale-mode"),
    chkVirtualBox: $("dbg-virtual-box"),
    inScreenDiag: $("dbg-screen-diag"),
    selScreenAspect: $("dbg-screen-aspect"),
    screenPhysText: $("dbg-m-screen-phys"),
    sIpd: $("dbg-s-ipd"), vIpd: $("dbg-v-ipd"),
    sK1: $("dbg-s-k1"), vK1: $("dbg-v-k1"),
    sK2: $("dbg-s-k2"), vK2: $("dbg-v-k2"),
    sFov: $("dbg-s-fov"), vFov: $("dbg-v-fov"),
    sGain: $("dbg-s-gain"), vGain: $("dbg-v-gain"),
    sScale: $("dbg-s-scale"), vScale: $("dbg-v-scale"),
    sRes: $("dbg-s-res"), vRes: $("dbg-v-res"),
    sMaxSplats: $("dbg-s-maxsplats"), vMaxSplats: $("dbg-v-maxsplats"),
    sCovThresh: $("dbg-s-cov-thresh"), vCovThresh: $("dbg-v-cov-thresh"),
    sCovTrans: $("dbg-s-cov-trans"), vCovTrans: $("dbg-v-cov-trans"),
    sCovMaxUncov: $("dbg-s-cov-maxuncov"), vCovMaxUncov: $("dbg-v-cov-maxuncov"),
    sRadius: $("dbg-s-radius"), vRadius: $("dbg-v-radius"),
    sHeight: $("dbg-s-height"), vHeight: $("dbg-v-height"),
    sDragSens: $("dbg-s-dragsens"), vDragSens: $("dbg-v-dragsens"),
    fileTrace: $("dbg-file-trace"),
    btnReplayStop: $("dbg-btn-replay-stop"),
    btnTraceRec: $("dbg-btn-trace-rec"),
    btnTraceExp: $("dbg-btn-trace-exp"),
    btnEvStart: $("dbg-btn-ev-start"),
    btnEvStop: $("dbg-btn-ev-stop"),
    traceStatus: $("dbg-trace-status"),
  };

  let isOpen = false;
  let traceRecording = false;
  let lastCatalogRef = null;
  let lastSceneIdRef = null;
  let lastVariantIdRef = null;

  function setOpen(open) {
    isOpen = Boolean(open);
    containerEl.classList.toggle("open", isOpen);
    containerEl.setAttribute("aria-hidden", String(!isOpen));
  }

  function populateCatalog(catalog, currentSceneId, currentVariantId) {
    if (!catalog || !Array.isArray(catalog.scenes)) return;
    lastCatalogRef = catalog;
    lastSceneIdRef = currentSceneId;
    lastVariantIdRef = currentVariantId;
    const showLegacy = Boolean(els.chkShowLegacy?.checked);
    els.sceneSel.innerHTML = "";
    for (const sc of catalog.scenes) {
      const isLegacyScene = sc.group === "legacy" || Boolean(sc.deprecated);
      if (isLegacyScene && !showLegacy && sc.id !== currentSceneId) continue;
      const opt = document.createElement("option");
      opt.value = sc.id;
      const prefix =
        sc.group === "latest" ? "⭐ " : sc.group === "calibration" ? "🔧 " : "📦 ";
      opt.textContent = `${prefix}${sc.zh_title || sc.title || sc.id}`;
      if (sc.id === currentSceneId) opt.selected = true;
      els.sceneSel.appendChild(opt);
    }
    populateVariants(catalog, els.sceneSel.value || currentSceneId, currentVariantId);
  }

  function populateVariants(catalog, sceneId, currentVariantId) {
    els.variantSel.innerHTML = "";
    const sc = catalog?.scenes?.find((s) => s.id === sceneId);
    if (!sc || !Array.isArray(sc.variants)) return;
    for (const v of sc.variants) {
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = v.label || v.shortLabel || v.id;
      if (v.id === currentVariantId || (!currentVariantId && v.recommended)) {
        opt.selected = true;
      }
      els.variantSel.appendChild(opt);
    }
  }

  function formatLayersSummary(layers, personCount, bgCount) {
    if (Array.isArray(layers) && layers.length > 0) {
      return layers
        .map((l) => {
          if (typeof l === "string") return l;
          const name = l?.name || l?.id || "layer";
          const cnt = Number(l?.count);
          return Number.isFinite(cnt) ? `${name}:${Math.round(cnt / 1000)}k` : name;
        })
        .join(",");
    }
    if (layers && typeof layers === "object") {
      const entries = Object.entries(layers);
      if (entries.length > 0) {
        return entries
          .map(([k, v]) => {
            const cnt = typeof v === "object" ? Number(v?.count) : Number(v);
            return Number.isFinite(cnt) ? `${k}:${Math.round(cnt / 1000)}k` : `${k}`;
          })
          .join(",");
      }
    }
    const parts = [];
    if (Number.isFinite(Number(personCount))) parts.push(`fg:${Math.round(Number(personCount) / 1000)}k`);
    if (Number.isFinite(Number(bgCount))) parts.push(`bg:${Math.round(Number(bgCount) / 1000)}k`);
    return parts.length > 0 ? parts.join(",") : "—";
  }

  function formatV5MetaLine(v5, fallbackScale) {
    const scaleVal = Number(v5?.metricScale ?? v5?.metric_scale ?? fallbackScale ?? 1.0);
    const scaleStr = Number.isFinite(scaleVal) ? scaleVal.toFixed(2) : "1.00";
    const aspectRaw = v5?.sourceAspect ?? v5?.aspect;
    const aspectStr =
      typeof aspectRaw === "string" && aspectRaw.trim()
        ? aspectRaw.trim()
        : Number.isFinite(Number(aspectRaw)) && Number(aspectRaw) > 0
          ? Number(aspectRaw).toFixed(2)
          : "—";
    const layersStr = formatLayersSummary(
      v5?.layers,
      v5?.personCount ?? v5?.person_count,
      v5?.bgCount ?? v5?.bg_count,
    );
    return `V5 Meta: scale=${scaleStr} | aspect=${aspectStr} | layers=${layersStr}`;
  }

  function syncControlsFromState(state) {
    if (!state) return;
    const p = state.params || {};
    const c = state.calib || {};
    const tier = state.tierConfig || {};
    const cov = state.coverage || p.coverage || {};

    if (document.activeElement !== els.serverUrl) {
      els.serverUrl.value = state.configuredServerUrl || state.serverUrl || "";
    }
    els.sIpd.value = String(c.ipdMm ?? 63);
    els.vIpd.textContent = `${Number(c.ipdMm ?? 63).toFixed(1)} mm`;
    els.sK1.value = String(c.k1 ?? 0);
    els.vK1.textContent = Number(c.k1 ?? 0).toFixed(2);
    els.sK2.value = String(c.k2 ?? 0);
    els.vK2.textContent = Number(c.k2 ?? 0).toFixed(2);
    const effFov = Number.isFinite(Number(c.fovDeg)) && Number(c.fovDeg) > 0
      ? Number(c.fovDeg)
      : Number(state.fov ?? state.defaultView?.fov ?? 47);
    els.sFov.value = String(Math.round(effFov));
    els.vFov.textContent = c.fovDeg ? `${Math.round(effFov)}°` : `${Math.round(effFov)}° (原片)`;
    els.sGain.value = String(p.monoGain ?? 1.0);
    els.vGain.textContent = `${Number(p.monoGain ?? 1.0).toFixed(2)}×`;
    if (els.monoScaleSel && p.monoScaleMode) {
      els.monoScaleSel.value = p.monoScaleMode === "lifesize" ? "lifesize" : "box";
    }
    if (els.chkVirtualBox) {
      els.chkVirtualBox.checked = p.virtualBoxEnabled !== false;
    }
    if (els.inScreenDiag && document.activeElement !== els.inScreenDiag) {
      els.inScreenDiag.value = Number.isFinite(Number(p.customScreenDiagIn)) && Number(p.customScreenDiagIn) > 0
        ? String(p.customScreenDiagIn)
        : "";
    }
    if (els.selScreenAspect) {
      els.selScreenAspect.value = p.customScreenAspect || "auto";
    }
    if (els.screenPhysText) {
      const ps = state.physicalScreenMm || null;
      if (ps && ps.widthMm > 0 && ps.heightMm > 0) {
        els.screenPhysText.textContent =
          `物理屏幕: ${ps.widthMm.toFixed(1)} × ${ps.heightMm.toFixed(1)} mm (${ps.source || "auto"})`;
      } else {
        els.screenPhysText.textContent = "物理屏幕: 自动 (默认手机 139.8 × 64.6 mm)";
      }
    }
    els.sScale.value = String(p.metricScale ?? 1.0);
    els.vScale.textContent = Number(p.metricScale ?? 1.0).toFixed(2);
    const activeRes =
      state.displayMode === "stereo"
        ? tier.sbsResolutionScale ?? 1.0
        : tier.resolutionScale ?? 1.0;
    els.sRes.value = String(activeRes);
    els.vRes.textContent = `${Number(activeRes).toFixed(2)}×`;
    const activeSplats = tier.maxActiveSplats ?? 350000;
    els.sMaxSplats.value = String(activeSplats);
    els.vMaxSplats.textContent =
      activeSplats >= 1000000
        ? `${(activeSplats / 1000000).toFixed(2)}M`
        : `${Math.round(activeSplats / 1000)}k`;
    const covThresh = Number.isFinite(Number(cov.threshold)) ? Number(cov.threshold) : 0.72;
    const covTrans = Number.isFinite(Number(cov.transition)) ? Number(cov.transition) : 0.36;
    const covMaxUncovPct =
      (Number.isFinite(Number(cov.maxUncoveredRatio)) ? Number(cov.maxUncoveredRatio) : 0.03) * 100;
    els.sCovThresh.value = String(covThresh);
    els.vCovThresh.textContent = covThresh.toFixed(2);
    els.sCovTrans.value = String(covTrans);
    els.vCovTrans.textContent = covTrans.toFixed(2);
    els.sCovMaxUncov.value = String(covMaxUncovPct);
    els.vCovMaxUncov.textContent = `${covMaxUncovPct.toFixed(1)}%`;
    els.v5.textContent = formatV5MetaLine(state.v5Meta || state.sceneCameraMeta || state.meta, p.metricScale);
    const standing = state.standingSpace || {};
    const radiusM = Number.isFinite(Number(p.standingRadiusM ?? standing.radiusM))
      ? Number(p.standingRadiusM ?? standing.radiusM)
      : 0.50;
    const heightHalfM = Number.isFinite(Number(p.standingHeightHalfM ?? standing.heightHalfM))
      ? Number(p.standingHeightHalfM ?? standing.heightHalfM)
      : 0.35;
    els.sRadius.value = String(radiusM);
    els.vRadius.textContent = `${radiusM.toFixed(2)} m`;
    els.sHeight.value = String(heightHalfM);
    els.vHeight.textContent = `±${heightHalfM.toFixed(2)} m`;
    const dragSens = Number.isFinite(Number(p.dragSensitivity)) ? Number(p.dragSensitivity) : 1.0;
    els.sDragSens.value = String(dragSens);
    els.vDragSens.textContent = `${dragSens.toFixed(2)}×`;
    if (state.tierOverride && els.tierSel.value !== state.tierOverride) {
      els.tierSel.value = state.tierOverride;
    }
  }

  function updateTelemetry(snapshot) {
    if (!isOpen || !snapshot) return;
    const perf = snapshot.perf || {};
    const pose = snapshot.pose || {};
    const cam = snapshot.camera || {};
    const lat = pose.poseLatencyMs || {};
    const cov = snapshot.coverage || null;

    els.fps.textContent = Number(perf.fps || 0).toFixed(1);
    els.frame.textContent = `${Number(perf.p50FrameMs || 0).toFixed(1)} / ${Number(perf.p95FrameMs || 0).toFixed(1)} ms`;
    els.sd.textContent = `${Number(perf.sortMs || 0).toFixed(1)} / ${Number(perf.drawTotalMs || 0).toFixed(1)} ms`;
    els.splats.textContent = `${Number(perf.splatsDrawn || 0).toLocaleString()}`;
    els.lat.textContent = `${Number(lat.p95Ms || 0).toFixed(1)} ms`;
    els.vram.textContent = `${((perf.vramEstimateBytes || 0) / (1024 * 1024)).toFixed(0)} MB`;

    const hp = Array.isArray(cam.headPosM) ? cam.headPosM : [0, 0, 0];
    const xCm = (Number(hp[0] || 0) * 100).toFixed(1);
    const yCm = (Number(hp[1] || 0) * 100).toFixed(1);
    const fwdCm = (Number(hp[2] || 0) * 100).toFixed(1);
    const yaw = Number(cam.lookYawDeg ?? cam.yawDeg ?? 0).toFixed(1);
    const pitch = Number(cam.lookPitchDeg ?? cam.pitchDeg ?? 0).toFixed(1);
    const stressPct = Math.round(Math.max(0, Math.min(1, Number(cam.stress || 0))) * 100);
    els.pose.textContent =
      `Pose: ${pose.source || "idle"}/${pose.trackingState || "idle"} (${pose.poseHz || 0}Hz) | Pos (${xCm}/${yCm}/${fwdCm}cm) | Look (${yaw}°/${pitch}°) | Stress ${stressPct}%`;

    const uncovPct = (Number(cov?.uncoveredRatio || 0) * 100).toFixed(1);
    const hardHolePct = (Number(cov?.hardHoleRatio || 0) * 100).toFixed(2);
    const covPullVal = Number(
      cov?.coverageStress ?? cov?.pullStrength ?? cam.coverageStress ?? 0,
    ).toFixed(2);
    els.cov.textContent =
      `Coverage: uncovered=${uncovPct}% | hardHoles=${hardHolePct}% | covPull=${covPullVal}`;

    if (snapshot.v5Meta || snapshot.sceneCameraMeta || snapshot.meta) {
      els.v5.textContent = formatV5MetaLine(
        snapshot.v5Meta || snapshot.sceneCameraMeta || snapshot.meta,
        cam.metricScale,
      );
    }

    if (els.atw) {
      const dispFps = Number(perf.displayFps ?? perf.fps ?? 0).toFixed(1);
      const contFps = Number(perf.contentFps ?? perf.fps ?? 0).toFixed(1);
      const warpNow = Number(perf.atwAngleDeg || 0).toFixed(2);
      const warpP95 = Number(perf.atwWarpedDegP95 || 0).toFixed(2);
      const lodTag = perf.activeLodLayer ? ` | LOD:${perf.activeLodLayer}` : "";
      els.atw.textContent =
        `ATW: ${perf.atwEnabled ? "ON" : "off"} | Display ${dispFps} / Content ${contFps} fps | Warp ${warpNow}° (p95 ${warpP95}°)${lodTag}`;
    }

    if (els.avbg) {
      const avNow = Number(perf.avSyncDeltaMs || 0).toFixed(1);
      const avP95 = Number(perf.avSyncP95Ms || 0).toFixed(1);
      const audioSt = perf.audioStatus || "none";
      const bgInfo = perf.bgMeshLoaded
        ? `${Math.round(Number(perf.bgMeshTriangles || 0) / 1000)}k tris`
        : "off";
      els.avbg.textContent =
        `A/V Sync: ${avNow} ms (p95 ${avP95} ms · ${audioSt}) | BG Mesh: ${bgInfo}`;
    }

    if (els.stream) {
      const st = snapshot.streaming || perf.streaming || null;
      if (st && Number(st.numFrames) > 0) {
        const curF = Number.isFinite(Number(st.gpuFrameIndex)) && Number(st.gpuFrameIndex) >= 0
          ? Number(st.gpuFrameIndex)
          : Number(st.activeFrameIndex || 0);
        const cacheMb = ((Number(st.cpuFrameCacheBytes) || 0) / (1024 * 1024)).toFixed(0);
        const firstStr =
          st.firstFrameLoadMs !== null && st.firstFrameLoadMs !== undefined
            ? `${Math.round(Number(st.firstFrameLoadMs))}ms`
            : "—";
        const seekStr =
          st.lastSeekLoadMs !== null && st.lastSeekLoadMs !== undefined
            ? `${Math.round(Number(st.lastSeekLoadMs))}ms`
            : "—";
        els.stream.textContent =
          `Stream: f${curF}/${st.numFrames} | cache ${st.cachedFrameCount}/${st.maxCachedFrames} (${cacheMb}MB) | 1st ${firstStr} | seek ${seekStr}`;
      } else {
        els.stream.textContent = "Stream: off";
      }
    }

    els.stressVal.textContent = `${stressPct}%${cam.clamped ? " (软边界)" : ""}`;
    els.stressBar.style.width = `${stressPct}%`;
    els.stressBar.classList.toggle("high", stressPct >= 75);
  }

  els.close.addEventListener("click", () => setOpen(false));

  els.btnServerApply.addEventListener("click", async () => {
    const url = els.serverUrl.value.trim();
    if (!url) return;
    if (typeof app.applyServerUrl === "function") {
      await app.applyServerUrl(url, { refreshCatalog: true, checkOta: true });
    } else {
      app.setServerUrl(url);
      await app.refreshCatalog?.();
    }
  });

  els.chkShowLegacy?.addEventListener("change", () => {
    if (lastCatalogRef) {
      populateCatalog(lastCatalogRef, lastSceneIdRef, lastVariantIdRef);
    }
  });

  els.sceneSel.addEventListener("change", () => {
    const cat = app.getCatalog?.();
    const sc = cat?.scenes?.find((s) => s.id === els.sceneSel.value);
    const rec = sc?.variants?.find((v) => v.recommended) || sc?.variants?.[0];
    populateVariants(cat, els.sceneSel.value, rec?.id);
    if (sc && rec) app.loadCatalogVariant(sc.id, rec.id).catch(() => {});
  });

  els.variantSel.addEventListener("change", () => {
    app.loadCatalogVariant(els.sceneSel.value, els.variantSel.value).catch(() => {});
  });

  els.tierSel.addEventListener("change", () => {
    app.setParams({ tier: els.tierSel.value });
  });

  els.fileModel.addEventListener("change", (ev) => {
    const f = ev.target.files?.[0];
    if (f) app.loadScene(f).catch(() => {});
    ev.target.value = "";
  });

  els.btnWebXr.addEventListener("click", () => {
    app.toggleWebXRAR?.().catch((err) => {
      els.traceStatus.textContent = `WebXR 错误: ${err?.message || err}`;
    });
  });

  els.btnSelfCheck.addEventListener("click", () => {
    setOpen(false);
    app.openSelfCheck?.().catch((err) => {
      els.traceStatus.textContent = `自检错误: ${err?.message || err}`;
    });
  });

  els.monoScaleSel?.addEventListener("change", () => {
    app.setParams({ monoScaleMode: els.monoScaleSel.value });
  });
  els.chkVirtualBox?.addEventListener("change", () => {
    app.setParams({ virtualBoxEnabled: Boolean(els.chkVirtualBox.checked) });
  });
  els.inScreenDiag?.addEventListener("change", () => {
    const raw = els.inScreenDiag.value.trim();
    app.setParams({ customScreenDiagIn: raw === "" ? null : Number(raw) });
  });
  els.selScreenAspect?.addEventListener("change", () => {
    app.setParams({ customScreenAspect: els.selScreenAspect.value });
  });

  const bindRange = (inputEl, onVal) => {
    inputEl.addEventListener("input", () => onVal(Number(inputEl.value)));
  };
  bindRange(els.sIpd, (v) => app.setParams({ ipdMm: v }));
  bindRange(els.sK1, (v) => app.setParams({ k1: v }));
  bindRange(els.sK2, (v) => app.setParams({ k2: v }));
  bindRange(els.sFov, (v) => app.setParams({ fovDeg: v }));
  bindRange(els.sGain, (v) => app.setParams({ monoGain: v }));
  bindRange(els.sScale, (v) => app.setParams({ metricScale: v }));
  bindRange(els.sRes, (v) => {
    const mode = app.getState().displayMode;
    app.setParams(mode === "stereo" ? { sbsResolutionScale: v } : { resolutionScale: v });
  });
  bindRange(els.sMaxSplats, (v) => app.setParams({ maxActiveSplats: Math.round(v) }));

  const applyCoveragePatch = (patch) => {
    if (typeof app.setCoverageParams === "function") {
      app.setCoverageParams(patch);
    } else if (typeof app.setParams === "function") {
      app.setParams({ coverage: patch });
    } else if (typeof app.renderer?.setCoverageConfig === "function") {
      app.renderer.setCoverageConfig(patch);
    }
  };
  bindRange(els.sCovThresh, (v) => {
    els.vCovThresh.textContent = v.toFixed(2);
    applyCoveragePatch({ threshold: v });
  });
  bindRange(els.sCovTrans, (v) => {
    els.vCovTrans.textContent = v.toFixed(2);
    applyCoveragePatch({ transition: v });
  });
  bindRange(els.sCovMaxUncov, (v) => {
    els.vCovMaxUncov.textContent = `${v.toFixed(1)}%`;
    applyCoveragePatch({ maxUncoveredRatio: v / 100 });
  });

  bindRange(els.sRadius, (v) => {
    els.vRadius.textContent = `${v.toFixed(2)} m`;
    app.setParams({ standingRadiusM: v });
  });
  bindRange(els.sHeight, (v) => {
    els.vHeight.textContent = `±${v.toFixed(2)} m`;
    app.setParams({ standingHeightHalfM: v });
  });
  bindRange(els.sDragSens, (v) => {
    els.vDragSens.textContent = `${v.toFixed(2)}×`;
    app.setParams({ dragSensitivity: v });
  });

  els.fileTrace.addEventListener("change", async (ev) => {
    const f = ev.target.files?.[0];
    ev.target.value = "";
    if (!f) return;
    try {
      const json = JSON.parse(await f.text());
      await app.startPoseTraceReplay(json, { loop: true });
      els.traceStatus.textContent = `回放中: ${f.name}`;
    } catch (err) {
      els.traceStatus.textContent = `导入失败: ${err?.message || err}`;
    }
  });

  els.btnReplayStop.addEventListener("click", () => {
    app.stopPoseTraceReplay();
    els.traceStatus.textContent = "轨迹状态: 已停止回放";
  });

  els.btnTraceRec.addEventListener("click", () => {
    traceRecording = !traceRecording;
    if (traceRecording) {
      app.startPoseTraceRecord?.();
      els.btnTraceRec.textContent = "停止录制";
      els.traceStatus.textContent = "轨迹状态: 正在录制 6DoF 位姿…";
    } else {
      const tr = app.stopPoseTraceRecord?.();
      els.btnTraceRec.textContent = "录制轨迹";
      els.traceStatus.textContent = `轨迹状态: 已录制 ${tr?.samples?.length || 0} 帧`;
    }
  });

  els.btnTraceExp.addEventListener("click", () => {
    const tr = app.exportPoseTrace?.();
    if (!tr || !tr.samples?.length) {
      els.traceStatus.textContent = "暂无可导出的录制轨迹";
      return;
    }
    const blob = new Blob([JSON.stringify(tr, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `4dgs-pose-trace-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    els.traceStatus.textContent = `已导出 ${tr.samples.length} 帧轨迹 JSON`;
  });

  els.btnEvStart.addEventListener("click", async () => {
    try {
      await app.startRecording();
      els.traceStatus.textContent = "取证录屏: 录制中…";
    } catch (err) {
      els.traceStatus.textContent = `录屏失败: ${err?.message || err}`;
    }
  });

  els.btnEvStop.addEventListener("click", async () => {
    try {
      els.traceStatus.textContent = "取证录屏: 停止并上传中…";
      const res = await app.stopAndUploadRecording();
      els.traceStatus.textContent = `取证上传完成 (${res?.id || "ok"})`;
    } catch (err) {
      els.traceStatus.textContent = `上传失败: ${err?.message || err}`;
    }
  });

  return {
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!isOpen),
    isOpen: () => isOpen,
    populateCatalog,
    syncControlsFromState,
    updateTelemetry,
  };
}
