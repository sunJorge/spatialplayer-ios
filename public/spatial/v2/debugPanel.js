import GUI from 'lil-gui';

/**
 * Spatial v2 Debug GUI (`?debug=1`), backed by pinned local `lil-gui@0.21.0`.
 * Exposes eye pose (±10cm), meshStep, cliffThreshold, single-layer inspection
 * (`composite` / `primary` / `occlusion` / `depth`), `mono` / `stereo` switch,
 * live FPS, and per-new-frame WebGL texture upload duration (ms).
 */
export function createDebugPanel(app) {
  const formatRenditionLabel = () => {
    if (typeof app.getMediaKind === 'function' && app.getMediaKind() === 'photo') return 'PHOTO (3DGS)';
    const sel = typeof app.getRenditionSelection === 'function' ? app.getRenditionSelection() : null;
    if (!sel) return '未加载';
    return `${String(sel.selectedTier || '4k').toUpperCase()} (${sel.selectedCodec || 'hevc_main10'})`;
  };
  const pose = app.getEyePose();
  const state = {
    eyeX: pose.x,
    eyeY: pose.y,
    eyeZ: pose.z,
    resetEye() {
      app.setEyePose({ x: 0, y: 0, z: 0 });
    },
    mode: app.getDisplayMode(),
    layerView: app.getDebugView(),
    meshStep: app.getMeshStep(),
    cliffThreshold: app.getCliffThreshold(),
    rendition: formatRenditionLabel(),
    fps: '0.0',
    uploadMs: '0.00 ms',
    droppedFrames: 0
  };

  const gui = new GUI({ title: 'Spatial v2 Debug', width: 290 });

  const poseFolder = gui.addFolder('眼位 Eye Pose (m)');
  const cEyeX = poseFolder
    .add(state, 'eyeX', -0.1, 0.1, 0.001)
    .name('eye.x (左右 m)')
    .onChange((v) => app.setEyePose({ x: v, y: state.eyeY, z: state.eyeZ }, true));
  const cEyeY = poseFolder
    .add(state, 'eyeY', -0.1, 0.1, 0.001)
    .name('eye.y (上下 m)')
    .onChange((v) => app.setEyePose({ x: state.eyeX, y: v, z: state.eyeZ }, true));
  const cEyeZ = poseFolder
    .add(state, 'eyeZ', -0.1, 0.1, 0.001)
    .name('eye.z (前后 m)')
    .onChange((v) => app.setEyePose({ x: state.eyeX, y: state.eyeY, z: v }, true));
  poseFolder.add(state, 'resetEye').name('重置眼位 (0, 0, 0)');
  poseFolder.open();

  const renderFolder = gui.addFolder('渲染与单层查看');
  const cMode = renderFolder
    .add(state, 'mode', {
      '手持/桌面 (mono)': 'mono',
      'VR 盒子 (stereo)': 'stereo'
    })
    .name('显示模式')
    .onChange((v) => app.setDisplayMode(v, true));

  const cLayer = renderFolder
    .add(state, 'layerView', {
      '完整合成 (composite)': 'composite',
      '主视图 (primary)': 'primary',
      '遮挡层 (occlusion)': 'occlusion',
      '深度图 (depth)': 'depth'
    })
    .name('查看层')
    .onChange((v) => app.setDebugView(v));

  const cStep = renderFolder
    .add(state, 'meshStep', { '1 px': 1, '2 px (默认)': 2, '4 px': 4, '8 px': 8 })
    .name('meshStep')
    .onChange((v) => app.setMeshStep(Number(v)));

  const cCliff = renderFolder
    .add(state, 'cliffThreshold', 0.005, 0.25, 0.005)
    .name('cliffThreshold')
    .onChange((v) => app.setCliffThreshold(Number(v)));
  renderFolder.open();

  const perfFolder = gui.addFolder('实时指标');
  const cRend = perfFolder.add(state, 'rendition').name('当前档位').disable();
  const cFps = perfFolder.add(state, 'fps').name('实时 FPS').disable();
  const cUpload = perfFolder.add(state, 'uploadMs').name('纹理上传耗时').disable();
  const cDrop = perfFolder.add(state, 'droppedFrames').name('累计丢帧').disable();
  perfFolder.open();

  return {
    gui,
    syncFromApp() {
      const p = app.getEyePose();
      state.eyeX = Number(p.x.toFixed(4));
      state.eyeY = Number(p.y.toFixed(4));
      state.eyeZ = Number(p.z.toFixed(4));
      state.mode = app.getDisplayMode();
      state.layerView = app.getDebugView();
      state.meshStep = app.getMeshStep();
      state.cliffThreshold = app.getCliffThreshold();
      state.rendition = formatRenditionLabel();
      cEyeX.updateDisplay();
      cEyeY.updateDisplay();
      cEyeZ.updateDisplay();
      cMode.updateDisplay();
      cLayer.updateDisplay();
      cStep.updateDisplay();
      cCliff.updateDisplay();
      cRend.updateDisplay();
    },
    updateMetrics(fps, uploadMs, droppedFrames) {
      state.fps = fps.toFixed(1);
      state.uploadMs = `${uploadMs.toFixed(2)} ms`;
      state.droppedFrames = droppedFrames;
      cFps.updateDisplay();
      cUpload.updateDisplay();
      cDrop.updateDisplay();
    },
    dispose() {
      gui.destroy();
    }
  };
}
