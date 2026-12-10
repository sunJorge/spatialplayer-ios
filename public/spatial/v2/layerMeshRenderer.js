import * as THREE from 'three';
import {
  rectToVec4,
  createCellDepthTarget,
  createSceneTarget,
  createCompositeTarget,
  configurePinholeProjection,
  createLayerMeshPipeline
} from './layerMeshMaterials.js';
import { AtlasSourceController } from './atlasSourceLoader.js';

/**
 * Spatial v2 Approach A Renderer: Layered Depth Mesh (`V1`/`V2` + Occlusion Layer `OL`
 * with cliff scissoring, 2-cell silhouette seam welding, and opaque far-side extension).
 */
export class LayerMeshRenderer {
  constructor(options = {}) {
    const {
      canvas = null,
      renderer = null,
      meshStep = 2,
      cliffThreshold = 0.05,
      autoResizeCanvas = true
    } = options;

    if (!canvas && !renderer) {
      throw new Error('LayerMeshRenderer requires either { canvas } or { renderer }');
    }

    if (renderer) {
      this.renderer = renderer;
      this.canvas = canvas || renderer.domElement;
      this._ownsRenderer = false;
    } else {
      const mobileFastSwap =
        options.preserveDrawingBuffer === undefined &&
        /Android|iPhone|iPad|iPod/i.test(globalThis?.navigator?.userAgent || '');
      const gl = canvas.getContext('webgl2', {
        antialias: false,
        alpha: !mobileFastSwap,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: options.preserveDrawingBuffer ?? !mobileFastSwap,
        powerPreference: 'high-performance'
      });
      if (!gl) {
        throw new Error('LayerMeshRenderer requires a WebGL2 context');
      }
      this.renderer = new THREE.WebGLRenderer({ canvas, context: gl, antialias: false });
      this.renderer.autoClear = false;
      this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
      this.renderer.toneMapping = THREE.NoToneMapping;
      this.canvas = canvas;
      this._ownsRenderer = true;
    }

    const gl = this.renderer.getContext();
    this._hasFloatRt = Boolean(gl.getExtension('EXT_color_buffer_float'));
    if (!this._hasFloatRt) {
      gl.getExtension('EXT_color_buffer_half_float');
    }

    this._autoResizeCanvas = Boolean(autoResizeCanvas);
    this._meshStep = Math.max(1, Math.round(meshStep));
    this._cliffThreshold = Math.max(0.002, Number(cliffThreshold) || 0.05);
    this._debugView = 'composite';

    this.meta = null;
    this._frameIndex = 0;
    this._eyeMode = 'mono';
    this._eyeOffset = { x: 0.0, y: 0.0, z: 0.0 };
    this._activePrimaryId = 'V1';
    this._studioDecodeFlag = 0;
    this._cellDepthDirty = true;
    this._sceneDirty = true;
    this._lastAtlasTexVersion = -1;

    this._heroWidth = 0;
    this._heroHeight = 0;
    this._atlasWidth = 0;
    this._atlasHeight = 0;
    this._gridCols = 0;
    this._gridRows = 0;
    this._viewsById = { V1: null, V2: null };
    this._perShot = [];

    this._rtCellDepth = null;
    this._rtScene = null;
    this._rtComposite = null;
    this._compositeDirty = true;
    this._drawBufVec = new THREE.Vector2();
    this._prevClearColor = new THREE.Color();
    this._prevViewport = new THREE.Vector4();
    this._prevScissor = new THREE.Vector4();

    const pipe = createLayerMeshPipeline(this._meshStep, this._cliffThreshold);
    this._u = pipe.u;
    this._fsQuadGeo = pipe.fsQuadGeo;
    this._orthoCam = pipe.orthoCam;
    this._prepassMat = pipe.prepassMat;
    this._prepassScene = pipe.prepassScene;
    this._mainMeshGeo = pipe.mainMeshGeo;
    this._olMeshGeo = pipe.olMeshGeo;
    this._mainMeshMat = pipe.mainMeshMat;
    this._olMeshMat = pipe.olMeshMat;
    this.scene = pipe.scene;
    this.mainMesh = pipe.mainMesh;
    this.occlusionMesh = pipe.occlusionMesh;
    this.camera = pipe.camera;
    this._compositeMat = pipe.compositeMat;
    this._compositeScene = pipe.compositeScene;
    this._blitMat = pipe.blitMat;
    this._blitScene = pipe.blitScene;

    this._sourceCtrl = new AtlasSourceController((tex) => {
      this._prepassMat.uniforms.uAtlasTex.value = tex;
      this._mainMeshMat.uniforms.uAtlasTex.value = tex;
      this._olMeshMat.uniforms.uAtlasTex.value = tex;
      this._syncStudioUniform();
      this._cellDepthDirty = true;
      this._sceneDirty = true;
    });
  }

  _syncStudioUniform() {
    if (!this._sourceCtrl) return;
    const flag = this._sourceCtrl.isVideoStudioDecode ? 1 : 0;
    if (flag !== this._studioDecodeFlag) {
      this._studioDecodeFlag = flag;
      this._prepassMat.uniforms.uVideoStudioDecode.value = flag;
      this._mainMeshMat.uniforms.uVideoStudioDecode.value = flag;
      this._olMeshMat.uniforms.uVideoStudioDecode.value = flag;
      this._cellDepthDirty = true;
      this._sceneDirty = true;
    }
  }

  onVideoUpload(callback) {
    this._sourceCtrl.onUploadSample = callback;
  }

  getLastUploadMs() {
    return this._sourceCtrl.lastUploadMs;
  }

  getUploadCount() {
    return this._sourceCtrl.uploadCount;
  }

  isRvfcSupported() {
    return this._sourceCtrl.rvfcSupported;
  }

  getVideoColorDiagnostic() {
    return {
      hasStandardColorTags: this._sourceCtrl.hasStandardColorTags,
      studioRangeCompensated: this._sourceCtrl.isVideoStudioDecode,
      colorTagInfo: this._sourceCtrl.colorTagInfo
    };
  }

  setDebugView(mode) {
    const m = String(mode || 'composite');
    this._debugView = m;
    this.mainMesh.visible = m !== 'occlusion';
    this.occlusionMesh.visible = m !== 'primary';
    const depthVis = m === 'depth' ? 1 : 0;
    this._mainMeshMat.uniforms.uDebugViewMode.value = depthVis;
    this._olMeshMat.uniforms.uDebugViewMode.value = depthVis;
    this._compositeMat.uniforms.uBypassFill.value = m === 'composite' ? 0 : 1;
    this._sceneDirty = true;
    this._compositeDirty = true;
  }

  setMeshStep(step) {
    const nextStep = Math.max(1, Math.round(Number(step) || 2));
    if (nextStep === this._meshStep) return;
    this._meshStep = nextStep;
    this._prepassMat.uniforms.uMeshStep.value = nextStep;
    this._mainMeshMat.uniforms.uMeshStep.value = nextStep;
    this._olMeshMat.uniforms.uMeshStep.value = nextStep;
    if (this._heroWidth > 0 && this._heroHeight > 0) {
      this._allocateCellDepthTarget();
    }
    this._cellDepthDirty = true;
    this._sceneDirty = true;
  }

  setCliffThreshold(threshold) {
    const next = Math.max(0.002, Number(threshold) || 0.05);
    this._cliffThreshold = next;
    this._prepassMat.uniforms.uCliffThreshold.value = next;
    this._mainMeshMat.uniforms.uCliffThreshold.value = next;
    this._olMeshMat.uniforms.uCliffThreshold.value = next;
    this._compositeMat.uniforms.uCliffThreshold.value = next;
    this._cellDepthDirty = true;
    this._sceneDirty = true;
    this._compositeDirty = true;
  }

  async load(meta, source) {
    let resolvedMeta = meta;
    if (typeof meta === 'string') {
      if (meta.trim().startsWith('{')) {
        resolvedMeta = JSON.parse(meta);
      } else {
        const res = await fetch(meta);
        if (!res.ok) throw new Error(`Failed to fetch spatial_meta.json: ${res.status}`);
        resolvedMeta = await res.json();
      }
    }
    if (!resolvedMeta || resolvedMeta.schema !== 'spatial_scene/2') {
      throw new Error(`Unsupported spatial metadata schema: ${resolvedMeta && resolvedMeta.schema}`);
    }

    this.meta = resolvedMeta;
    const media = resolvedMeta.media;
    const geom = resolvedMeta.geometry || {};
    const intr = geom.intrinsics || {};
    const depthEnc = geom.depthEncoding || {};

    this._heroWidth = Number(media.heroWidth);
    this._heroHeight = Number(media.heroHeight);
    this._atlasWidth = Number(media.atlasWidth);
    this._atlasHeight = Number(media.atlasHeight);

    if (this._ownsRenderer && this._autoResizeCanvas) {
      this.renderer.setSize(this._heroWidth, this._heroHeight, false);
    }

    this._u.atlasSize.set(this._atlasWidth, this._atlasHeight);
    this._u.heroSize.set(this._heroWidth, this._heroHeight);
    this._u.sceneSize.set(this._heroWidth, this._heroHeight);

    this._viewsById = { V1: null, V2: null };
    for (const v of media.views || []) {
      this._viewsById[v.id] = v;
    }
    const v1 = this._viewsById.V1;
    if (!v1) throw new Error('spatial_meta.json missing V1 hero view');
    rectToVec4(v1.color, this._u.v1ColorRect);
    rectToVec4(v1.depth, this._u.v1DepthRect);

    if (!media.occlusion || !media.occlusion.color || !media.occlusion.depth) {
      throw new Error('spatial_meta.json missing occlusion color/depth rects');
    }
    rectToVec4(media.occlusion.color, this._u.olColorRect);
    rectToVec4(media.occlusion.depth, this._u.olDepthRect);

    const codeMin = Number.isFinite(depthEnc.codeMin) ? Number(depthEnc.codeMin) : 80.0;
    const codeMax = Number.isFinite(depthEnc.codeMax) ? Number(depthEnc.codeMax) : 940.0;
    const isLegacyPngDepth = Number(depthEnc.occlusionInvalidCode) === 0 && codeMin < 80.0;
    const occCutoff = Number.isFinite(depthEnc.occlusionInvalidBelow)
      ? isLegacyPngDepth
        ? Number(depthEnc.occlusionInvalidBelow) * 0.75
        : Number(depthEnc.occlusionInvalidBelow)
      : 72.0;
    const legacyDepthFlag = isLegacyPngDepth ? 1 : 0;
    this._u.depthCodeRange.set(codeMin, codeMax - codeMin, occCutoff);
    this._prepassMat.uniforms.uLegacyFullRangeDepth.value = legacyDepthFlag;
    this._mainMeshMat.uniforms.uLegacyFullRangeDepth.value = legacyDepthFlag;
    this._olMeshMat.uniforms.uLegacyFullRangeDepth.value = legacyDepthFlag;
    this._mainMeshMat.uniforms.uOccInvalidCutoff.value = occCutoff;
    this._olMeshMat.uniforms.uOccInvalidCutoff.value = occCutoff;
    this._perShot = Array.isArray(depthEnc.perShot) ? depthEnc.perShot : [];
    this._updateShotBoundsForFrame(0);

    const hFovDeg = Number(intr.hFovDeg) || 70.0;
    const fx = Number.isFinite(intr.fx)
      ? Number(intr.fx)
      : this._heroWidth / (2.0 * Math.tan((hFovDeg * Math.PI) / 360.0));
    const fy = Number.isFinite(intr.fy) ? Number(intr.fy) : fx;
    const cx = Number.isFinite(intr.cx) ? Number(intr.cx) : (this._heroWidth - 1) * 0.5;
    const cy = Number.isFinite(intr.cy) ? Number(intr.cy) : (this._heroHeight - 1) * 0.5;
    this._u.intrinsics.set(fx, fy, cx, cy);
    configurePinholeProjection(this.camera, this._heroWidth, this._heroHeight, fx, fy, cx, cy);

    this._allocateSceneTarget();
    this._allocateCellDepthTarget();

    this._sourceCtrl.configureMeta(resolvedMeta, this._atlasWidth, this._atlasHeight);
    this._sourceCtrl.bindSource(source);
    if (this._sourceCtrl.sourceKind === 'video') {
      await this._sourceCtrl.inspectVideoColorFormat();
    }
    this._syncStudioUniform();
    this._applyEyeSelection();
    this._updateCameraPoseMatrix();
    this._cellDepthDirty = true;
    this._sceneDirty = true;

    if (this._sourceCtrl.sourceKind === 'frames' || this._sourceCtrl.sourceKind === 'provider') {
      if (this._sourceCtrl.getFrameCount() > 0) {
        await this.setFrame(0);
      }
    }
    return this;
  }

  _allocateCellDepthTarget() {
    const cols = Math.ceil(this._heroWidth / this._meshStep);
    const rows = Math.ceil(this._heroHeight / this._meshStep);
    this._gridCols = cols;
    this._gridRows = rows;
    this._u.gridSize.set(cols, rows);
    this._mainMeshGeo.instanceCount = cols * rows;
    this._olMeshGeo.instanceCount = cols * rows;
    this._cellDepthDirty = true;
    this._sceneDirty = true;

    if (this._rtCellDepth && this._rtCellDepth.width === cols && this._rtCellDepth.height === rows) {
      return;
    }
    if (this._rtCellDepth) this._rtCellDepth.dispose();
    this._rtCellDepth = createCellDepthTarget(cols, rows, this._hasFloatRt);
    this._mainMeshMat.uniforms.uCellTex.value = this._rtCellDepth.texture;
    this._olMeshMat.uniforms.uCellTex.value = this._rtCellDepth.texture;
  }

  _allocateSceneTarget() {
    const w = this._heroWidth;
    const h = this._heroHeight;
    this._sceneDirty = true;
    this._compositeDirty = true;
    if (this._rtScene && this._rtScene.width === w && this._rtScene.height === h) return;
    if (this._rtScene) {
      if (this._rtScene.depthTexture) this._rtScene.depthTexture.dispose();
      this._rtScene.dispose();
    }
    if (this._rtComposite) this._rtComposite.dispose();
    this._rtScene = createSceneTarget(w, h);
    this._rtComposite = createCompositeTarget(w, h);
    this._compositeMat.uniforms.uSceneColorTex.value = this._rtScene.texture;
    this._compositeMat.uniforms.uSceneDepthTex.value = this._rtScene.depthTexture;
    this._blitMat.uniforms.uCompTex.value = this._rtComposite.texture;
  }

  _updateShotBoundsForFrame(frameIdx) {
    let zNear = 0.92;
    let zFar = 8.5;
    for (let i = 0; i < this._perShot.length; i++) {
      const s = this._perShot[i];
      if (frameIdx >= s.start && frameIdx < s.end) {
        zNear = Number(s.zNear);
        zFar = Number(s.zFar);
        break;
      }
    }
    if (this._perShot.length > 0 && frameIdx >= this._perShot[this._perShot.length - 1].end) {
      const last = this._perShot[this._perShot.length - 1];
      zNear = Number(last.zNear);
      zFar = Number(last.zFar);
    }
    this._u.invNearFar.set(1.0 / zNear, 1.0 / zFar);
  }

  setFrame(index) {
    const idx = Math.max(0, Math.floor(Number(index) || 0));
    this._frameIndex = idx;
    this._updateShotBoundsForFrame(idx);
    this._cellDepthDirty = true;
    this._sceneDirty = true;
    return this._sourceCtrl.setFrame(idx).then(() => {
      this._syncStudioUniform();
      this._cellDepthDirty = true;
      this._sceneDirty = true;
      return this;
    });
  }

  _applyEyeSelection() {
    if (!this.meta) return;
    const wantRight = this._eyeMode === 'right' && Boolean(this._viewsById.V2);
    const nextPrimaryId = wantRight ? 'V2' : 'V1';
    const view = this._viewsById[nextPrimaryId];
    if (nextPrimaryId !== this._activePrimaryId) {
      this._activePrimaryId = nextPrimaryId;
      this._cellDepthDirty = true;
      this._sceneDirty = true;
    }
    rectToVec4(view.color, this._u.primaryColorRect);
    rectToVec4(view.depth, this._u.primaryDepthRect);
    this._u.primaryOrigin.set(Number(view.baselineM) || 0.0, 0.0, 0.0);
  }

  _updateCameraPoseMatrix() {
    let baseX = 0.0;
    if (this._eyeMode === 'right') {
      baseX = Number(this._viewsById.V2?.baselineM ?? this.meta?.geometry?.baselineM ?? 0.063);
    } else if (this._eyeMode === 'left') {
      baseX = Number(this._viewsById.V1?.baselineM ?? 0.0);
    }
    const cx = baseX + this._eyeOffset.x;
    const cy = this._eyeOffset.y;
    const cz = this._eyeOffset.z;

    this.camera.position.set(cx, cy, cz);
    this.camera.matrixWorld.makeTranslation(cx, cy, cz);
    this.camera.matrixWorldInverse.makeTranslation(-cx, -cy, -cz);
  }

  _assignEyeOffset(eyeOffsetMeters) {
    if (Array.isArray(eyeOffsetMeters)) {
      this._eyeOffset.x = Number(eyeOffsetMeters[0]) || 0.0;
      this._eyeOffset.y = Number(eyeOffsetMeters[1]) || 0.0;
      this._eyeOffset.z = Number(eyeOffsetMeters[2]) || 0.0;
    } else if (eyeOffsetMeters && typeof eyeOffsetMeters === 'object') {
      this._eyeOffset.x = Number(eyeOffsetMeters.x) || 0.0;
      this._eyeOffset.y = Number(eyeOffsetMeters.y) || 0.0;
      this._eyeOffset.z = Number(eyeOffsetMeters.z) || 0.0;
    } else {
      this._eyeOffset.x = 0.0;
      this._eyeOffset.y = 0.0;
      this._eyeOffset.z = 0.0;
    }
  }

  setEyePose(eyeOffsetMeters, eye = 'mono') {
    if (eye !== 'left' && eye !== 'right' && eye !== 'mono') {
      throw new Error(`Invalid eye mode "${eye}": expected "left" | "right" | "mono"`);
    }
    const prevX = this._eyeOffset.x;
    const prevY = this._eyeOffset.y;
    const prevZ = this._eyeOffset.z;
    const prevEye = this._eyeMode;
    this._assignEyeOffset(eyeOffsetMeters);
    this._eyeMode = eye;
    if (
      Math.abs(this._eyeOffset.x - prevX) > 1e-6 ||
      Math.abs(this._eyeOffset.y - prevY) > 1e-6 ||
      Math.abs(this._eyeOffset.z - prevZ) > 1e-6 ||
      this._eyeMode !== prevEye
    ) {
      this._sceneDirty = true;
    }
    this._applyEyeSelection();
    this._updateCameraPoseMatrix();
  }

  _syncVideoState() {
    const liveVideoFrame = this._sourceCtrl.syncVideoForRender(this.renderer);
    if (liveVideoFrame >= 0) {
      this._frameIndex = liveVideoFrame;
      this._updateShotBoundsForFrame(liveVideoFrame);
      this._syncStudioUniform();
      this._cellDepthDirty = true;
      this._sceneDirty = true;
    }
    const texVer = this._sourceCtrl.activeTex ? Number(this._sourceCtrl.activeTex.version || 0) : -1;
    if (texVer !== this._lastAtlasTexVersion) {
      this._lastAtlasTexVersion = texVer;
      this._cellDepthDirty = true;
      this._sceneDirty = true;
    }
  }

  _renderCellDepthPrepass(r) {
    r.setRenderTarget(this._rtCellDepth);
    r.render(this._prepassScene, this._orthoCam);
    this._cellDepthDirty = false;
    this._sceneDirty = true;
  }

  _renderOffscreenPasses(r) {
    if (this._cellDepthDirty) {
      this._renderCellDepthPrepass(r);
    }
    if (this._sceneDirty) {
      r.setRenderTarget(this._rtScene);
      r.setClearColor(0x000000, 0.0);
      r.clear(true, true, false);
      r.render(this.scene, this.camera);
      this._sceneDirty = false;
      this._compositeDirty = true;
    }
    if (this._compositeDirty) {
      r.setRenderTarget(this._rtComposite);
      this._u.outputViewport.set(0, 0, this._heroWidth, this._heroHeight);
      r.render(this._compositeScene, this._orthoCam);
      this._compositeDirty = false;
    }
  }

  render() {
    if (!this.meta || !this._sourceCtrl.activeTex) return;
    this._syncVideoState();
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    const prevClearAlpha = r.getClearAlpha();
    r.getClearColor(this._prevClearColor);
    r.autoClear = false;
    this._renderOffscreenPasses(r);
    r.setRenderTarget(prevTarget);
    if (prevTarget) {
      this._u.outputViewport.set(0, 0, prevTarget.width, prevTarget.height);
    } else {
      r.getDrawingBufferSize(this._drawBufVec);
      this._u.outputViewport.set(0, 0, this._drawBufVec.x, this._drawBufVec.y);
    }
    r.render(this._blitScene, this._orthoCam);
    r.setClearColor(this._prevClearColor, prevClearAlpha);
    r.autoClear = prevAutoClear;
  }

  renderStereo(eyeOffsetMeters) {
    if (!this.meta || !this._sourceCtrl.activeTex) return;
    if (eyeOffsetMeters !== undefined) this._assignEyeOffset(eyeOffsetMeters);
    this._syncVideoState();
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    const prevClearAlpha = r.getClearAlpha();
    const prevScissorTest = r.getScissorTest();
    const prevEyeMode = this._eyeMode;
    r.getClearColor(this._prevClearColor);
    r.getViewport(this._prevViewport);
    r.getScissor(this._prevScissor);
    r.autoClear = false;

    let outW = 1;
    let outH = 1;
    if (prevTarget) {
      outW = prevTarget.width; outH = prevTarget.height;
    } else {
      r.getDrawingBufferSize(this._drawBufVec);
      outW = this._drawBufVec.x; outH = this._drawBufVec.y;
    }
    const pr = r.getPixelRatio() || 1;
    r.setRenderTarget(prevTarget);
    r.setScissorTest(false);
    r.setViewport(0, 0, outW / pr, outH / pr);
    r.setClearColor(0x000000, 1.0);
    r.clear(true, true, false);

    const halfW = Math.max(1, Math.floor(outW * 0.5));
    const heroAspect = this._heroWidth / Math.max(1, this._heroHeight);
    for (let eyeIdx = 0; eyeIdx < 2; eyeIdx++) {
      const boxX = eyeIdx === 0 ? 0 : halfW;
      const boxW = eyeIdx === 0 ? halfW : Math.max(1, outW - halfW);
      let vpW = boxW;
      let vpH = Math.round(boxW / heroAspect);
      if (vpH > outH) { vpH = outH; vpW = Math.round(outH * heroAspect); }
      const vpX = boxX + Math.floor((boxW - vpW) * 0.5);
      const vpY = Math.floor((outH - vpH) * 0.5);
      this._eyeMode = eyeIdx === 0 ? 'left' : 'right';
      this._applyEyeSelection();
      this._updateCameraPoseMatrix();
      this._sceneDirty = true;
      r.setScissorTest(false);
      this._renderOffscreenPasses(r);
      r.setRenderTarget(prevTarget);
      r.setViewport(vpX / pr, vpY / pr, vpW / pr, vpH / pr);
      r.setScissor(vpX / pr, vpY / pr, vpW / pr, vpH / pr);
      r.setScissorTest(true);
      this._u.outputViewport.set(vpX, vpY, vpW, vpH);
      r.render(this._blitScene, this._orthoCam);
    }

    r.setViewport(this._prevViewport);
    r.setScissor(this._prevScissor);
    r.setScissorTest(prevScissorTest);
    r.setClearColor(this._prevClearColor, prevClearAlpha);
    r.autoClear = prevAutoClear;
    this._eyeMode = prevEyeMode;
    this._applyEyeSelection();
    this._updateCameraPoseMatrix();
    this._sceneDirty = true;
  }

  dispose() {
    if (this._rtCellDepth) this._rtCellDepth.dispose();
    if (this._rtComposite) this._rtComposite.dispose();
    if (this._rtScene) {
      if (this._rtScene.depthTexture) this._rtScene.depthTexture.dispose();
      this._rtScene.dispose();
    }
    this._sourceCtrl.dispose();
    this._fsQuadGeo.dispose();
    this._mainMeshGeo.dispose();
    this._olMeshGeo.dispose();
    this._prepassMat.dispose();
    this._mainMeshMat.dispose();
    this._olMeshMat.dispose();
    this._compositeMat.dispose();
    this._blitMat.dispose();
    if (this._ownsRenderer) this.renderer.dispose();
  }
}

export default LayerMeshRenderer;
