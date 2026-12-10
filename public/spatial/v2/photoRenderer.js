import * as THREE from 'three';
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark';
import { PHOTO_QUAD_VERT, PHOTO_COMPOSITE_FRAG, PHOTO_BLIT_FRAG } from './photoCompositeShader.js';
import { measureSceneRawCoverage } from './photoCoverageDiag.js';
import { fetchSortedPlyPrefixBytes } from './plyRangeLoader.js';

const CAM_NEAR = 0.08;
const CAM_FAR = 80.0;

function resolveRelativeUrl(relPath, baseHref) {
  if (!relPath) return '';
  try { return new URL(relPath, baseHref).href; } catch (_) { return relPath; }
}

/**
 * Spatial v2 Photo Renderer (WO-04 / WO-07 / WO-15: Apple ml-sharp -> 3DGS .ply/.spz -> @sparkjsdev/spark).
 */
export class PhotoRenderer {
  constructor(options = {}) {
    const {
      canvas = null, renderer = null, blurAmount = 0.0, preBlurAmount = 0.0,
      maxStdDev = Math.sqrt(8), minAlpha = 0.5 * (1.0 / 255.0), clipXY = 1.6,
      fillMode = 'extend', autoResizeCanvas = true, preferHalfFloat = false,
      renderScale = 1.0, usePackedSplats = false, fastBorder = false,
      solidAlphaGate = 0.999, minSortIntervalMs = 0, enableFrameCache = false, warmupOnLoad = false
    } = options;

    if (!canvas && !renderer) throw new Error('PhotoRenderer requires either { canvas } or { renderer }');
    if (renderer) {
      this.renderer = renderer;
      this.canvas = canvas || renderer.domElement;
      this._ownsRenderer = false;
    } else {
      const gl = canvas.getContext('webgl2', {
        antialias: false, alpha: true, depth: true, stencil: false,
        premultipliedAlpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance'
      });
      if (!gl) throw new Error('PhotoRenderer requires a WebGL2 context');
      this.renderer = new THREE.WebGLRenderer({ canvas, context: gl, antialias: false });
      this.renderer.autoClear = false;
      this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
      this.renderer.toneMapping = THREE.NoToneMapping;
      this.canvas = canvas;
      this._ownsRenderer = true;
    }

    const gl = this.renderer.getContext();
    this._hasFloatRt = Boolean(
      gl.getExtension('EXT_color_buffer_float') && gl.getExtension('EXT_float_blend')
    );
    gl.getExtension('EXT_color_buffer_half_float');
    gl.getExtension('OES_texture_half_float_linear');

    this._autoResizeCanvas = Boolean(autoResizeCanvas);
    this._preferHalfFloat = Boolean(preferHalfFloat);
    this._renderScale = Math.min(1.0, Math.max(0.25, Number(renderScale) || 1.0));
    this._usePackedSplats = Boolean(usePackedSplats);
    this._fastBorder = Boolean(fastBorder);
    this._solidAlphaGate = Number.isFinite(solidAlphaGate) ? Number(solidAlphaGate) : 0.999;
    this._minSortIntervalMs = Math.max(0, Number(minSortIntervalMs) || 0);
    this._enableFrameCache = Boolean(enableFrameCache);
    this._warmupOnLoad = Boolean(warmupOnLoad);
    this._maxSplats = Math.max(0, Math.floor(Number(options.maxSplats) || 0));
    this._footprintAlpha = Number.isFinite(options.footprintAlpha) ? Number(options.footprintAlpha) : 0.85;

    this._blurAmount = Number.isFinite(blurAmount) ? Number(blurAmount) : 0.0;
    this._preBlurAmount = Number.isFinite(preBlurAmount) ? Number(preBlurAmount) : 0.0;
    this._maxStdDev = Number.isFinite(maxStdDev) ? Number(maxStdDev) : Math.sqrt(8);
    this._minAlpha = Number.isFinite(minAlpha) ? Number(minAlpha) : 0.5 / 255.0;
    this._clipXY = Number.isFinite(clipXY) ? Number(clipXY) : 1.6;

    this.meta = null;
    this._heroWidth = 0;
    this._heroHeight = 0;
    this._sceneWidth = 0;
    this._sceneHeight = 0;
    this._baselineM = 0.063;
    this._eyeMode = 'mono';
    this._eyeOffset = { x: 0.0, y: 0.0, z: 0.0 };
    this._eyeQuat = new THREE.Quaternion(0, 0, 0, 1);
    this._hasCustomQuat = false;
    this._unitScale = new THREE.Vector3(1, 1, 1);
    this._eyeLocalVec = new THREE.Vector3();

    this._spark = null;
    this._splatMesh = null;
    this._rtScene = null;
    this._rtComposite = null;
    this._rtDiag = null;
    this._diagMat = null;
    this._diagScene = null;
    this._blitMat = null;
    this._blitScene = null;

    this._sceneDirty = true;
    this._lastLoadTimings = null;
    this._drawBufVec = new THREE.Vector2();
    this._prevClearColor = new THREE.Color();
    this._lastSortedQuat = new THREE.Quaternion(0, 0, 0, 1);

    this._initScenesAndMaterials(fillMode);
  }

  _initScenesAndMaterials(fillMode) {
    this._uSceneSize = new THREE.Vector2(1, 1);
    this._uOutputSize = new THREE.Vector2(1, 1);
    this._uOutputOffset = new THREE.Vector2(0, 0);
    this._uDarkFillLinear = new THREE.Vector3(0.008, 0.010, 0.014);

    const fsQuadGeo = new THREE.BufferGeometry();
    fsQuadGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]), 3)
    );
    fsQuadGeo.setIndex([0, 1, 2, 2, 1, 3]);
    this._fsQuadGeo = fsQuadGeo;
    this._orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(45, 16 / 9, CAM_NEAR, CAM_FAR);
    this.camera.matrixAutoUpdate = false;

    this._compositeMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PHOTO_QUAD_VERT,
      fragmentShader: PHOTO_COMPOSITE_FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      uniforms: {
        uSceneLinearTex: { value: null },
        uSceneSize: { value: this._uSceneSize },
        uOutputSize: { value: this._uOutputSize },
        uOutputOffset: { value: this._uOutputOffset },
        uFillMode: { value: fillMode === 'dark' ? 1 : 0 },
        uFastBorder: { value: this._fastBorder ? 1 : 0 },
        uSolidAlphaGate: { value: this._solidAlphaGate },
        uDarkFillLinear: { value: this._uDarkFillLinear }
      }
    });
    this._compositeScene = new THREE.Scene();
    const compMesh = new THREE.Mesh(fsQuadGeo, this._compositeMat);
    compMesh.frustumCulled = false;
    this._compositeScene.add(compMesh);
  }

  configurePerformanceProfile(profile = {}) {
    if (profile.preferHalfFloat !== undefined) this._preferHalfFloat = Boolean(profile.preferHalfFloat);
    if (profile.renderScale !== undefined) {
      this._renderScale = Math.min(1.0, Math.max(0.25, Number(profile.renderScale) || 1.0));
    }
    if (profile.usePackedSplats !== undefined) this._usePackedSplats = Boolean(profile.usePackedSplats);
    if (profile.fastBorder !== undefined) {
      this._fastBorder = Boolean(profile.fastBorder);
      this._compositeMat.uniforms.uFastBorder.value = this._fastBorder ? 1 : 0;
    }
    if (Number.isFinite(profile.solidAlphaGate)) {
      this._solidAlphaGate = Number(profile.solidAlphaGate);
      this._compositeMat.uniforms.uSolidAlphaGate.value = this._solidAlphaGate;
    }
    if (Number.isFinite(profile.maxStdDev)) this._maxStdDev = Number(profile.maxStdDev);
    if (Number.isFinite(profile.minAlpha)) this._minAlpha = Number(profile.minAlpha);
    if (Number.isFinite(profile.minSortIntervalMs)) {
      this._minSortIntervalMs = Math.max(0, Number(profile.minSortIntervalMs));
    }
    if (profile.enableFrameCache !== undefined) this._enableFrameCache = Boolean(profile.enableFrameCache);
    if (profile.warmupOnLoad !== undefined) this._warmupOnLoad = Boolean(profile.warmupOnLoad);
    if (profile.maxSplats !== undefined) this._maxSplats = Math.max(0, Math.floor(Number(profile.maxSplats) || 0));
    if (Number.isFinite(profile.footprintAlpha)) this._footprintAlpha = Number(profile.footprintAlpha);
    this._sceneDirty = true;
  }

  setFillMode(mode) {
    this._compositeMat.uniforms.uFillMode.value = mode === 'dark' ? 1 : 0;
    this._sceneDirty = true;
  }

  setBlurParams({ blurAmount, preBlurAmount } = {}) {
    if (Number.isFinite(blurAmount)) {
      this._blurAmount = Number(blurAmount);
      if (this._spark) this._spark.blurAmount = this._blurAmount;
    }
    if (Number.isFinite(preBlurAmount)) {
      this._preBlurAmount = Number(preBlurAmount);
      if (this._spark) this._spark.preBlurAmount = this._preBlurAmount;
    }
    this._sceneDirty = true;
  }

  async load(meta, plyUrl) {
    const tLoadStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let resolvedMeta = meta;
    let metaBaseHref = typeof window !== 'undefined' && window.location ? window.location.href : '';

    if (typeof meta === 'string') {
      if (meta.trim().startsWith('{')) {
        resolvedMeta = JSON.parse(meta);
      } else {
        metaBaseHref = resolveRelativeUrl(meta, metaBaseHref);
        const res = await fetch(meta);
        if (!res.ok) throw new Error(`Failed to fetch photo_meta.json: ${res.status}`);
        resolvedMeta = await res.json();
      }
    }

    if (!resolvedMeta || resolvedMeta.schema !== 'spatial_scene/2') {
      throw new Error(`Unsupported spatial metadata schema: ${resolvedMeta && resolvedMeta.schema}`);
    }
    if (resolvedMeta.kind && resolvedMeta.kind !== 'photo') {
      throw new Error(`PhotoRenderer expected kind="photo", got "${resolvedMeta.kind}"`);
    }

    const media = resolvedMeta.media || {};
    const geom = resolvedMeta.geometry || {};
    const intr = geom.intrinsics || {};
    const w = Number(media.heroWidth || media.width);
    const h = Number(media.heroHeight || media.height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      throw new Error(`Invalid photo dimensions in metadata: ${w}x${h}`);
    }

    const resolvedPlyUrl = plyUrl || resolveRelativeUrl(media.file, metaBaseHref);
    if (!resolvedPlyUrl) throw new Error('PhotoRenderer.load requires plyUrl or meta.media.file');

    this._disposeSplatObjects();
    this.meta = resolvedMeta;
    this._heroWidth = w;
    this._heroHeight = h;
    const scale = this._renderScale;
    const sceneW = scale >= 0.999 ? w : Math.max(16, Math.round((w * scale) / 2) * 2);
    const sceneH = scale >= 0.999 ? h : Math.max(16, Math.round((h * scale) / 2) * 2);
    this._sceneWidth = sceneW;
    this._sceneHeight = sceneH;
    this._baselineM = Number.isFinite(geom.baselineM) ? Number(geom.baselineM) : 0.063;

    if (this._ownsRenderer && this._autoResizeCanvas) this.renderer.setSize(w, h, false);
    this._uSceneSize.set(sceneW, sceneH);

    const hFovDeg = Number(intr.hFovDeg) || 70.0;
    const baseFx = Number.isFinite(intr.fx)
      ? Number(intr.fx)
      : Number.isFinite(intr.fPx)
        ? Number(intr.fPx)
        : w / (2.0 * Math.tan((hFovDeg * Math.PI) / 360.0));
    const baseFy = Number.isFinite(intr.fy) ? Number(intr.fy) : baseFx;
    const baseCx = Number.isFinite(intr.cx) ? Number(intr.cx) : (w - 1) * 0.5;
    const baseCy = Number.isFinite(intr.cy) ? Number(intr.cy) : (h - 1) * 0.5;
    const sx = sceneW / w;
    const sy = sceneH / h;
    this._configurePinholeCamera(
      baseFx * sx, baseFy * sy, (baseCx + 0.5) * sx - 0.5, (baseCy + 0.5) * sy - 0.5
    );
    this._allocateSceneTarget();
    this._updateCameraPoseMatrix();

    const useExtSplats = !this._usePackedSplats;
    this._spark = new SparkRenderer({
      renderer: this.renderer,
      onDirty: () => { this._sceneDirty = true; },
      premultipliedAlpha: true, autoUpdate: false, preUpdate: false,
      accumExtSplats: useExtSplats, sortRadial: false, enableLod: false, enableDriveLod: false,
      blurAmount: this._blurAmount, preBlurAmount: this._preBlurAmount,
      maxStdDev: this._maxStdDev, minAlpha: this._minAlpha, clipXY: this._clipXY,
      minSortIntervalMs: this._minSortIntervalMs
    });
    this._spark.readPause = 0;
    this._spark.renderSize.set(sceneW, sceneH);
    this.scene.add(this._spark);

    const tSplatStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const totalGaussians = Number(media.numGaussians) || 0;
    const isRangeCapablePly =
      this._maxSplats > 0 &&
      (totalGaussians === 0 || this._maxSplats < totalGaussians) &&
      (media.format === 'ply_3dgs_importance_sorted' || resolvedPlyUrl.toLowerCase().endsWith('_sorted.ply'));
    let rangeFetchedBytes = null;
    if (isRangeCapablePly) {
      rangeFetchedBytes = await fetchSortedPlyPrefixBytes(resolvedPlyUrl, {
        maxSplats: this._maxSplats,
        headerBytes: Number(media.headerBytes) || 670,
        vertexStrideBytes: Number(media.vertexStrideBytes) || 56,
        totalGaussians: totalGaussians || 1179648,
        baseGrid4x4Count: Number(media.baseGrid4x4Count) || 0,
        footprintAlpha: this._footprintAlpha
      });
      this._splatMesh = new SplatMesh({
        fileBytes: rangeFetchedBytes.fileBytes, fileType: 'ply',
        extSplats: useExtSplats, lod: false, enableLod: false, editable: false, raycastable: false
      });
    } else {
      this._splatMesh = new SplatMesh({
        url: resolvedPlyUrl, extSplats: useExtSplats, lod: false, enableLod: false,
        editable: false, raycastable: false
      });
    }

    const qArr = Array.isArray(media.threeJsQuaternionXYZW) ? media.threeJsQuaternionXYZW : [1, 0, 0, 0];
    this._splatMesh.quaternion.set(
      Number(qArr[0]) || 0.0, Number(qArr[1]) || 0.0, Number(qArr[2]) || 0.0, Number(qArr[3]) || 0.0
    );
    this._splatMesh.updateMatrixWorld(true);
    this.scene.add(this._splatMesh);

    await this._splatMesh.initialized;
    const tInitDone = typeof performance !== 'undefined' ? performance.now() : Date.now();
    await this.syncSort();
    const tSortDone = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (this._warmupOnLoad) this._runShaderWarmup();
    const tWarmDone = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._sceneDirty = true;

    this._lastLoadTimings = {
      url: resolvedPlyUrl,
      numGaussians:
        typeof this._splatMesh.packedSplats?.numSplats === 'number'
          ? this._splatMesh.packedSplats.numSplats
          : typeof this._splatMesh.extSplats?.numSplats === 'number'
            ? this._splatMesh.extSplats.numSplats
            : Number(media.numGaussians) || 0,
      heroWidth: w, heroHeight: h, sceneWidth: sceneW, sceneHeight: sceneH,
      renderScale: Number((sceneW / w).toFixed(4)),
      rtType: !this._preferHalfFloat && this._hasFloatRt ? 'RGBA32F' : 'RGBA16F',
      usePackedSplats: this._usePackedSplats,
      transferredBytes: rangeFetchedBytes ? rangeFetchedBytes.byteLength : Number(media.fileSizeBytes) || null,
      rangePartialUsed: Boolean(rangeFetchedBytes),
      fetchAndDecodeMs: Number((tInitDone - tSplatStart).toFixed(2)),
      sortMs: Number((tSortDone - tInitDone).toFixed(2)),
      warmupMs: Number((tWarmDone - tSortDone).toFixed(2)),
      totalLoadMs: Number((tWarmDone - tLoadStart).toFixed(2))
    };
    return this;
  }

  _runShaderWarmup() {
    if (!this._rtScene || !this._spark) return;
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevScissor = r.getScissorTest();
    r.setRenderTarget(this._rtScene);
    r.setScissor(0, 0, Math.min(16, this._sceneWidth), Math.min(16, this._sceneHeight));
    r.setScissorTest(true);
    r.render(this.scene, this.camera);
    r.setScissorTest(prevScissor);
    r.setRenderTarget(prevTarget);
  }

  async syncSort() {
    if (!this._spark || !this._splatMesh) return;
    this._spark.renderSize.set(this._sceneWidth || this._heroWidth, this._sceneHeight || this._heroHeight);
    await this._spark.update({ scene: this.scene, camera: this.camera });
    this._lastSortedQuat.copy(this.camera.quaternion);
    this._sceneDirty = true;
  }

  _configurePinholeCamera(fx, fy, cx, cy) {
    const w = this._sceneWidth || this._heroWidth;
    const h = this._sceneHeight || this._heroHeight;
    const near = CAM_NEAR;
    const far = CAM_FAR;
    this.camera.fov = (2.0 * Math.atan((h * 0.5) / fy) * 180.0) / Math.PI;
    this.camera.aspect = w / h;
    this.camera.near = near;
    this.camera.far = far;

    const m00 = (2.0 * fx) / w;
    const m11 = (2.0 * fy) / h;
    const m02 = 1.0 - (2.0 * (cx + 0.5)) / w;
    const m12 = (2.0 * (cy + 0.5)) / h - 1.0;
    const m22 = -(far + near) / (far - near);
    const m23 = (-2.0 * far * near) / (far - near);

    this.camera.projectionMatrix.set(
      m00, 0.0, m02, 0.0, 0.0, m11, m12, 0.0, 0.0, 0.0, m22, m23, 0.0, 0.0, -1.0, 0.0
    );
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
  }

  _allocateSceneTarget() {
    const w = this._sceneWidth || this._heroWidth;
    const h = this._sceneHeight || this._heroHeight;
    const rtType = !this._preferHalfFloat && this._hasFloatRt ? THREE.FloatType : THREE.HalfFloatType;
    const filter = w !== this._heroWidth || h !== this._heroHeight ? THREE.LinearFilter : THREE.NearestFilter;
    if (
      this._rtScene && this._rtScene.width === w && this._rtScene.height === h &&
      this._rtScene.texture.type === rtType && this._rtScene.texture.magFilter === filter
    ) {
      return;
    }
    if (this._rtScene) this._rtScene.dispose();
    this._rtScene = new THREE.WebGLRenderTarget(w, h, {
      minFilter: filter, magFilter: filter, format: THREE.RGBAFormat, type: rtType,
      depthBuffer: false, stencilBuffer: false, generateMipmaps: false
    });
    this._compositeMat.uniforms.uSceneLinearTex.value = this._rtScene.texture;
  }

  _ensureCompositeCacheTarget(outW, outH) {
    if (!this._rtComposite || this._rtComposite.width !== outW || this._rtComposite.height !== outH) {
      if (this._rtComposite) this._rtComposite.dispose();
      this._rtComposite = new THREE.WebGLRenderTarget(outW, outH, {
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat, type: THREE.UnsignedByteType,
        depthBuffer: false, stencilBuffer: false, generateMipmaps: false
      });
    }
    if (!this._blitMat) {
      this._blitMat = new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3, vertexShader: PHOTO_QUAD_VERT, fragmentShader: PHOTO_BLIT_FRAG,
        depthTest: false, depthWrite: false, blending: THREE.NoBlending,
        uniforms: {
          uCachedSrgbTex: { value: this._rtComposite.texture },
          uOutputSize: { value: this._uOutputSize },
          uOutputOffset: { value: this._uOutputOffset }
        }
      });
      this._blitScene = new THREE.Scene();
      const m = new THREE.Mesh(this._fsQuadGeo, this._blitMat);
      m.frustumCulled = false;
      this._blitScene.add(m);
    }
    this._blitMat.uniforms.uCachedSrgbTex.value = this._rtComposite.texture;
  }

  _updateCameraPoseMatrix() {
    let baseX = 0.0;
    if (this._eyeMode === 'left') baseX = -0.5 * this._baselineM;
    else if (this._eyeMode === 'right') baseX = 0.5 * this._baselineM;

    if (!this._hasCustomQuat) {
      const cx = baseX + this._eyeOffset.x;
      const cy = this._eyeOffset.y;
      const cz = this._eyeOffset.z;
      this.camera.position.set(cx, cy, cz);
      this.camera.quaternion.set(0, 0, 0, 1);
      this.camera.matrixWorld.makeTranslation(cx, cy, cz);
      this.camera.matrixWorldInverse.makeTranslation(-cx, -cy, -cz);
      return;
    }

    this._eyeLocalVec.set(baseX, 0.0, 0.0).applyQuaternion(this._eyeQuat);
    const cx = this._eyeOffset.x + this._eyeLocalVec.x;
    const cy = this._eyeOffset.y + this._eyeLocalVec.y;
    const cz = this._eyeOffset.z + this._eyeLocalVec.z;
    this.camera.position.set(cx, cy, cz);
    this.camera.quaternion.copy(this._eyeQuat);
    this.camera.matrixWorld.compose(this.camera.position, this.camera.quaternion, this._unitScale);
    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();
  }

  setEyePose(eyeOffsetMeters, eye = 'mono', orientationQuat = null) {
    if (eye !== 'left' && eye !== 'right' && eye !== 'mono') {
      throw new Error(`Invalid eye mode "${eye}": expected "left" | "right" | "mono"`);
    }
    const prevX = this._eyeOffset.x, prevY = this._eyeOffset.y, prevZ = this._eyeOffset.z;
    const prevMode = this._eyeMode;
    const prevQx = this._eyeQuat.x, prevQy = this._eyeQuat.y, prevQz = this._eyeQuat.z, prevQw = this._eyeQuat.w;

    let quatInput = orientationQuat;
    if (Array.isArray(eyeOffsetMeters)) {
      this._eyeOffset.x = Number(eyeOffsetMeters[0]) || 0.0;
      this._eyeOffset.y = Number(eyeOffsetMeters[1]) || 0.0;
      this._eyeOffset.z = Number(eyeOffsetMeters[2]) || 0.0;
    } else if (eyeOffsetMeters && typeof eyeOffsetMeters === 'object') {
      this._eyeOffset.x = Number(eyeOffsetMeters.x) || 0.0;
      this._eyeOffset.y = Number(eyeOffsetMeters.y) || 0.0;
      this._eyeOffset.z = Number(eyeOffsetMeters.z) || 0.0;
      if (!quatInput && eyeOffsetMeters.quaternion) quatInput = eyeOffsetMeters.quaternion;
    } else {
      this._eyeOffset.x = 0.0; this._eyeOffset.y = 0.0; this._eyeOffset.z = 0.0;
    }

    if (Array.isArray(quatInput) && quatInput.length >= 4) {
      this._eyeQuat.set(
        Number(quatInput[0]) || 0.0, Number(quatInput[1]) || 0.0, Number(quatInput[2]) || 0.0,
        Number.isFinite(Number(quatInput[3])) ? Number(quatInput[3]) : 1.0
      ).normalize();
      this._hasCustomQuat =
        Math.abs(this._eyeQuat.x) > 1e-8 || Math.abs(this._eyeQuat.y) > 1e-8 ||
        Math.abs(this._eyeQuat.z) > 1e-8 || Math.abs(1.0 - Math.abs(this._eyeQuat.w)) > 1e-8;
    } else if (quatInput && typeof quatInput === 'object') {
      this._eyeQuat.set(
        Number(quatInput.x) || 0.0, Number(quatInput.y) || 0.0, Number(quatInput.z) || 0.0,
        Number.isFinite(Number(quatInput.w)) ? Number(quatInput.w) : 1.0
      ).normalize();
      this._hasCustomQuat =
        Math.abs(this._eyeQuat.x) > 1e-8 || Math.abs(this._eyeQuat.y) > 1e-8 ||
        Math.abs(this._eyeQuat.z) > 1e-8 || Math.abs(1.0 - Math.abs(this._eyeQuat.w)) > 1e-8;
    } else {
      this._eyeQuat.set(0, 0, 0, 1);
      this._hasCustomQuat = false;
    }

    this._eyeMode = eye;
    if (
      prevMode !== eye ||
      Math.abs(this._eyeOffset.x - prevX) > 1e-6 || Math.abs(this._eyeOffset.y - prevY) > 1e-6 ||
      Math.abs(this._eyeOffset.z - prevZ) > 1e-6 || Math.abs(this._eyeQuat.x - prevQx) > 1e-6 ||
      Math.abs(this._eyeQuat.y - prevQy) > 1e-6 || Math.abs(this._eyeQuat.z - prevQz) > 1e-6 ||
      Math.abs(this._eyeQuat.w - prevQw) > 1e-6
    ) {
      this._sceneDirty = true;
    }
    this._updateCameraPoseMatrix();
  }

  render() {
    if (!this.meta || !this._spark || !this._splatMesh || !this._rtScene) return;

    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevAutoClear = r.autoClear;
    const prevClearAlpha = r.getClearAlpha();
    r.getClearColor(this._prevClearColor);
    r.autoClear = false;

    let outW = 1, outH = 1;
    if (prevTarget) {
      outW = prevTarget.width; outH = prevTarget.height;
    } else {
      r.getDrawingBufferSize(this._drawBufVec);
      outW = this._drawBufVec.x; outH = this._drawBufVec.y;
    }

    if (this._enableFrameCache && !prevTarget) {
      this._ensureCompositeCacheTarget(outW, outH);
      if (this._sceneDirty) {
        r.setRenderTarget(this._rtScene);
        r.setClearColor(0x000000, 0.0);
        r.clear(true, false, false);
        r.render(this.scene, this.camera);

        r.setRenderTarget(this._rtComposite);
        this._uOutputOffset.set(0, 0);
        this._uOutputSize.set(outW, outH);
        r.render(this._compositeScene, this._orthoCam);
        this._sceneDirty = false;
      }
      r.setRenderTarget(null);
      this._uOutputOffset.set(0, 0);
      this._uOutputSize.set(outW, outH);
      r.render(this._blitScene, this._orthoCam);
    } else {
      r.setRenderTarget(this._rtScene);
      r.setClearColor(0x000000, 0.0);
      r.clear(true, false, false);
      r.render(this.scene, this.camera);

      r.setRenderTarget(prevTarget);
      this._uOutputOffset.set(0, 0);
      this._uOutputSize.set(outW, outH);
      r.render(this._compositeScene, this._orthoCam);
      this._sceneDirty = false;
    }

    r.setClearColor(this._prevClearColor, prevClearAlpha);
    r.autoClear = prevAutoClear;

    const qDot = Math.abs(this.camera.quaternion.dot(this._lastSortedQuat));
    const sortQuatEps = this._minSortIntervalMs > 0 ? 2e-4 : 1e-5;
    if (1.0 - qDot > sortQuatEps && !this._spark.sorting) {
      this._lastSortedQuat.copy(this.camera.quaternion);
      this._spark.update({ scene: this.scene, camera: this.camera }).catch(() => {});
    }
  }

  measureRawCoverage(marginFrac = 0.05) { return measureSceneRawCoverage(this, marginFrac); }

  _disposeSplatObjects() {
    if (this._splatMesh) { this.scene.remove(this._splatMesh); this._splatMesh.dispose(); this._splatMesh = null; }
    if (this._spark) { this.scene.remove(this._spark); this._spark.dispose(); this._spark = null; }
  }

  dispose() {
    this._disposeSplatObjects();
    if (this._rtScene) { this._rtScene.dispose(); this._rtScene = null; }
    if (this._rtComposite) { this._rtComposite.dispose(); this._rtComposite = null; }
    if (this._rtDiag) { this._rtDiag.dispose(); this._rtDiag = null; }
    if (this._diagMat) { this._diagMat.dispose(); this._diagMat = null; }
    if (this._blitMat) { this._blitMat.dispose(); this._blitMat = null; }
    this._fsQuadGeo.dispose();
    this._compositeMat.dispose();
    if (this._ownsRenderer) this.renderer.dispose();
  }
}

export default PhotoRenderer;
