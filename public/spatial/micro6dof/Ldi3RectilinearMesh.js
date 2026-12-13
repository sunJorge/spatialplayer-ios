/*
 * Rectilinear LDI3 Mesh for Micro-6DoF Spatial Window Player (MIT License)
 * Adapted from Lifecast Ldi3Mesh.js + G4D-L2 3-layer validation.
 *
 * v2.0.0:
 *   - Always runs glitch-safe bilinear + 5-tap Gray-fold median on L1 (zero mobile edge spikes/warping!)
 *   - Supports Direct Apple Vision Soft-Feathered Spatial Portal order:
 *       L1_solid (depthWrite=true, feathered outer rim) -> L0 (depthTest rejects behind L1_solid, feathered outer rim)
 *       -> L1_fringe (polygonOffset anti-stairstep alpha blend) -> L2
 *   - Supports smooth out-of-cone relief relaxation (`setViewEnvelope`) eliminating oblique face distortion.
 */
import * as THREE from 'three';
import {
  LDI3_RECT_VERTEX_SHADER,
  LDI3_RECT_FRAGMENT_SHADER,
  LDI3_L0_EARLYZ_FRAGMENT_SHADER,
} from './Ldi3RectilinearShaders.js';

export const NUM_LAYERS = 3;

function isValidRect4(arr) {
  return Array.isArray(arr) && arr.length === 4 && arr.every((v) => typeof v === 'number' && Number.isFinite(v));
}

export function validateLayerRects(layerRects) {
  if (!Array.isArray(layerRects) || layerRects.length !== NUM_LAYERS) {
    throw new Error(`Invalid config.layer_rects: expected ${NUM_LAYERS}-element array`);
  }
  for (let i = 0; i < NUM_LAYERS; i++) {
    const lr = layerRects[i];
    if (!lr || typeof lr !== 'object') {
      throw new Error(`Invalid config.layer_rects[${i}]: expected object`);
    }
    if (!isValidRect4(lr.rgb) || !isValidRect4(lr.depth) || !isValidRect4(lr.alpha)) {
      throw new Error(`Invalid config.layer_rects[${i}]: rgb, depth, and alpha must be 4-number tuples`);
    }
  }
  return layerRects;
}

function makeRectilinearGridGeometry(gridW, gridH, skirtPad = 0.0) {
  const hasSkirt = Number.isFinite(skirtPad) && skirtPad > 1e-4;
  const uVals = [];
  const vVals = [];
  if (hasSkirt) uVals.push(-skirtPad);
  for (let i = 0; i <= gridW; i++) uVals.push(i / gridW);
  if (hasSkirt) uVals.push(1.0 + skirtPad);
  if (hasSkirt) vVals.push(-skirtPad);
  for (let j = 0; j <= gridH; j++) vVals.push(j / gridH);
  if (hasSkirt) vVals.push(1.0 + skirtPad);

  const cols = uVals.length;
  const rows = vVals.length;
  const verts = new Float32Array(cols * rows * 3);
  const uvs = new Float32Array(cols * rows * 2);
  let p = 0;
  let t = 0;
  for (let j = 0; j < rows; j++) {
    const v = vVals[j];
    for (let i = 0; i < cols; i++) {
      const u = uVals[i];
      verts[p++] = u;
      verts[p++] = v;
      verts[p++] = 0.0;
      uvs[t++] = u;
      uvs[t++] = v;
    }
  }
  const indices = new Uint32Array((cols - 1) * (rows - 1) * 6);
  let k = 0;
  for (let j = 0; j < rows - 1; j++) {
    for (let i = 0; i < cols - 1; i++) {
      const a = i + cols * j;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      // Alternating checkerboard diagonals eliminate directional sawtooth aliasing on slanted person contours!
      if (((i + j) & 1) === 0) {
        indices[k++] = a;
        indices[k++] = b;
        indices[k++] = c;
        indices[k++] = b;
        indices[k++] = d;
        indices[k++] = c;
      } else {
        indices[k++] = a;
        indices[k++] = b;
        indices[k++] = d;
        indices[k++] = a;
        indices[k++] = d;
        indices[k++] = c;
      }
    }
  }
  const geom = new THREE.BufferGeometry();
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  geom.setAttribute('position', new THREE.BufferAttribute(verts, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  return geom;
}

export class Ldi3RectilinearMesh extends THREE.Object3D {
  constructor(texture, config) {
    super();
    if (!config || typeof config !== 'object') {
      throw new Error('Invalid Ldi3RectilinearMesh config');
    }
    this.materials = [];
    this.meshes = [];
    this._portalStencilOn = false;
    this._debugCoverageOn = false;
    this._bgRemoved = false;

    const layerRects = validateLayerRects(config.layer_rects);
    const decode12Bit = config.decode_12bit === false ? 0 : 1;
    const invDepthScale = config.inv_depth_scale_m ?? 0.30;
    const maxDepth = config.max_depth_m ?? 50.0;
    const depthAnchorZ = Number.isFinite(config.winSpec?.zWin) && config.winSpec.zWin > 0.05
      ? config.winSpec.zWin
      : (Number.isFinite(config.window?.z_win_m) && config.window.z_win_m > 0.05 ? config.window.z_win_m : 0.774);
    const bgAnchorZ = Number.isFinite(config.box?.z_fg_m) && config.box.z_fg_m > 0.05
      ? config.box.z_fg_m
      : depthAnchorZ;
    const srcW = config.src_width;
    const srcH = config.src_height;
    if (!Number.isFinite(srcW) || srcW <= 0 || !Number.isFinite(srcH) || srcH <= 0) {
      throw new Error('Invalid config.src_width/src_height: expected positive finite numbers');
    }
    const texW = Number.isFinite(config.video_width) && config.video_width > 0 ? config.video_width : 3840;
    const texH = Number.isFinite(config.video_height) && config.video_height > 0 ? config.video_height : 2160;
    const intr = config.intrinsics;
    if (
      !intr ||
      !Number.isFinite(intr.fx) || intr.fx <= 0 ||
      !Number.isFinite(intr.fy) || intr.fy <= 0 ||
      !Number.isFinite(intr.cx) ||
      !Number.isFinite(intr.cy)
    ) {
      throw new Error('Invalid config.intrinsics: expected positive finite fx, fy and finite cx, cy');
    }
    const rawBgW = config.mesh_grid_w ?? (srcW >= srcH ? 240 : 144);
    const rawBgH = config.mesh_grid_h ?? (srcW >= srcH ? 180 : 256);
    const isHdSource = Math.max(srcW, srcH) >= 1200;
    const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
    const isAndroidUa = /Android/i.test(ua);
    const isIosUa = /iPhone|iPad|iPod/i.test(ua);
    const tier = config.deviceTier || null;
    const isMobilePerf = tier
      ? (typeof tier.isMobilePerf === 'boolean' ? tier.isMobilePerf : (tier.id === 'mobile_perf' || tier.id === 'qiyu_perf'))
      : (isAndroidUa && !isIosUa);
    const bgTargetLong = tier
      ? tier.bgGridMaxLong
      : (isHdSource ? (isMobilePerf ? 144 : 240) : Math.max(rawBgW, rawBgH));
    const fgTargetLong = tier
      ? tier.fgGridMaxLong
      : (isHdSource ? (isMobilePerf ? 192 : 360) : Math.max(rawBgW, rawBgH));
    // Properly cap DOWN for mobile_perf (e.g. OnePlus 5 Adreno 540: 144x81 L0, 192x108 L1) while preserving
    // full sculpted density on iPhone 12 (mobile_hd) & Desktop!
    const bgScale = Math.min(1.0, bgTargetLong / Math.max(rawBgW, rawBgH, 1));
    const gridW = Math.max(64, Math.round(rawBgW * bgScale));
    const gridH = Math.max(64, Math.round(rawBgH * bgScale));
    const rawFgW = (Number.isFinite(config.fg_mesh_grid_w) && config.fg_mesh_grid_w > 0)
      ? Math.round(config.fg_mesh_grid_w)
      : (isHdSource ? (srcW >= srcH ? 360 : 204) : gridW);
    const rawFgH = (Number.isFinite(config.fg_mesh_grid_h) && config.fg_mesh_grid_h > 0)
      ? Math.round(config.fg_mesh_grid_h)
      : (isHdSource ? (srcW >= srcH ? 270 : 360) : gridH);

    const fgScale = Math.min(1.0, fgTargetLong / Math.max(rawFgW, rawFgH, 1));
    const fgGridW = Math.max(gridW, Math.round(rawFgW * fgScale));
    const fgGridH = Math.max(gridH, Math.round(rawFgH * fgScale));
    const hasLayer2 = config.has_layer2 === true;
    const l0FastTapMode = tier ? (tier.l0FastDepthTap ?? 0) : (isMobilePerf ? 1 : 0);
    const l1FastTapMode = tier ? (tier.l1FastDepthTap ?? 0) : (isMobilePerf ? 2 : 0);
    const mobileFastAA = tier ? (tier.mobileFastAA ?? 0) : (isMobilePerf ? 1 : 0);
    this._l1FastTapMode = l1FastTapMode;

    const bgGeom = makeRectilinearGridGeometry(gridW, gridH, 0.0);
    const bgSkirtGeom = makeRectilinearGridGeometry(gridW, gridH, 0.28);
    const fgGeom = (fgGridW === gridW && fgGridH === gridH)
      ? bgGeom
      : makeRectilinearGridGeometry(fgGridW, fgGridH, 0.0);
    this.sharedGeom = bgGeom;
    this.bgGeom = bgGeom;
    this.bgSkirtGeom = bgSkirtGeom;
    this.fgGeom = fgGeom;

    const makeUniforms = (lr, isOpaque, solidOpaquePass = false, fastDepthTap = 0) => ({
      uTexture: { value: texture },
      uRgbRect: { value: new THREE.Vector4(lr.rgb[0], lr.rgb[1], lr.rgb[2], lr.rgb[3]) },
      uDepthRect: { value: new THREE.Vector4(lr.depth[0], lr.depth[1], lr.depth[2], lr.depth[3]) },
      uAlphaRect: { value: new THREE.Vector4(lr.alpha[0], lr.alpha[1], lr.alpha[2], lr.alpha[3]) },
      uTexSize: { value: new THREE.Vector2(texW, texH) },
      uDecode12Bit: { value: decode12Bit },
      uInvDepthScale: { value: invDepthScale },
      uMaxDepth: { value: maxDepth },
      uDepthRelief: { value: 1.0 },
      uDepthAnchorZ: { value: depthAnchorZ },
      uBgDepthExpand: { value: 1.0 },
      uBgAnchorZ: { value: bgAnchorZ },
      uBgPlaneZ: { value: 0.0 },
      uBgSepBoost: { value: 1.0 },
      uViewReliefAtten: { value: 1.0 },
      uInternalReliefAtten: { value: 1.0 },
      uObliqueCos: { value: 1.0 },
      uPortalPlaneZ: { value: depthAnchorZ },
      uFgReliefIso: { value: 1.0 },
      uL1MaxDeltaZ: { value: 0.0 },
      uL0MaxDeltaZ: { value: 0.0 },
      uViewReliefAttenBg: { value: 1.0 },
      uBgFlatZ: { value: 0.0 },
      uBgIntraMix: { value: new THREE.Vector2(0.18, 0.88) },
      uCliffGuardMin: { value: 0.28 },
      uPhysicalDepth: { value: 0.0 },
      uIntrinsics: { value: new THREE.Vector4(intr.fx, intr.fy, intr.cx, intr.cy) },
      uSrcSize: { value: new THREE.Vector2(srcW, srcH) },
      uOpaqueLayer: { value: isOpaque ? 1 : 0 },
      uAlphaCutoff: { value: solidOpaquePass ? 0.965 : 0.008 },
      uAlphaMax: { value: 2.0 },
      uSolidOpaquePass: { value: solidOpaquePass ? 1 : 0 },
      uEdgeSkirt: { value: 0 },
      uFastDepthTap: { value: Number(fastDepthTap) || 0 },
      uMobileFastAA: { value: mobileFastAA ? 1 : 0 },
      uDebugCoverage: { value: 0 },
      uVr180Mode: { value: 0 },
      uVr180WinBounds: { value: new THREE.Vector4(-1, 1, -1, 1) },
      uVr180ZWin: { value: 0.0 },
      uCamPos: { value: new THREE.Vector3(0, 0, 0) },
      uVr180Feather: { value: 0.03 },
      uEdgeMargin: { value: 0.0 },
      uPortalFeatherOn: { value: 0 },
      uWinCenterW: { value: new THREE.Vector3(0, 0, -1.2) },
      uWinInvRot: { value: new THREE.Matrix3() },
      uWinHalfM: { value: new THREE.Vector2(0.35, 0.60) },
      uWinCornerR: { value: 0.035 },
      uWinFeatherM: { value: 0.036 },
      uFrustumFeather: { value: 0.0 },
      uEyeWorldPos: { value: new THREE.Vector3(0, 0, 0) },
      uPortalOpacity: { value: 1.0 },
      uFrostLevel: { value: 0.0 },
      uFrostDir: { value: new THREE.Vector2(0, 0) },
      uDaylightMode: { value: 1.0 },
      uPortalEdgePolish: { value: 0.0 },
      uMacroSharpen: { value: 0.0 },
      uHdrMode: { value: 0 },
      uHdrEdrPeak: { value: 1.0 },
      uHdrSceneRange: { value: new THREE.Vector2(0.95, 0.22) },
      uHdrTuning: { value: new THREE.Vector4(0.0, 0.0, 0.0, 0.95) },
      uRoomAmbientTint: { value: new THREE.Vector3(1.0, 1.0, 1.0) },
      uRoomAmbientStrength: { value: 0.0 },
      uClipHarmonyTint: { value: new THREE.Vector3(1.0, 1.0, 1.0) },
      uClipHarmonyParams: { value: new THREE.Vector4(1.0, 0.0, 1.0, 0.0) },
      uSubjectRoomGain: { value: 1.0 },
      uSubjectWbRgb: { value: new THREE.Vector3(1, 1, 1) },
      uVideoBgRemoved: { value: 0 },
      uBustBottomFade: { value: 0.0 },
      uSubjectRimDir: { value: new THREE.Vector3(0.0, 1.0, 0.0) },
      uSubjectRimColor: { value: new THREE.Vector3(1.0, 0.98, 0.94) },
    });

    for (let li = 0; li < NUM_LAYERS; li++) {
      const lr = layerRects[li];
      const opaqueVal = lr.opaque ?? (li === 0 ? 1 : 0);
      const isOpaque = opaqueVal === 1 || li === 0;
      const fastTapMode = li === 0 ? l0FastTapMode : l1FastTapMode;
      const uniforms = makeUniforms(lr, isOpaque, false, fastTapMode);

      const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: LDI3_RECT_VERTEX_SHADER,
        fragmentShader: (li === 0 && isOpaque) ? LDI3_L0_EARLYZ_FRAGMENT_SHADER : LDI3_RECT_FRAGMENT_SHADER,
        uniforms,
        side: THREE.DoubleSide,
        transparent: !isOpaque,
        depthTest: isOpaque,
        depthWrite: isOpaque,
        polygonOffset: !isOpaque,
        polygonOffsetFactor: !isOpaque ? -0.35 : 0,
        polygonOffsetUnits: !isOpaque ? -1.0 : 0,
        blending: isOpaque ? THREE.NoBlending : THREE.CustomBlending,
        blendEquation: THREE.AddEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneMinusSrcAlphaFactor,
        blendEquationAlpha: THREE.AddEquation,
        blendSrcAlpha: THREE.OneFactor,
        blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
      });

      const mesh = new THREE.Mesh(li === 0 ? bgGeom : fgGeom, mat);
      mesh.renderOrder = li;
      mesh.frustumCulled = false;
      if (li === 2 && !hasLayer2) {
        mesh.visible = false;
      }
      this.materials.push(mat);
      this.meshes.push(mesh);
      this.add(mesh);
    }

    // Pass 1 for L1 foreground in Direct 3D Stencil Portal mode:
    // Solid-core alpha>=0.965 pass with hardware depthWrite=true (and exact bilinear+median depth, NEVER single-tap!)
    // so protruding 3D nose occludes far cheek, raised hand occludes chest, AND in the feathered outer Apple Vision rim
    // L1_solid writes depth FIRST so L0 background is hardware-rejected behind L1_solid (zero L0 bleed-through!).
    const lr1 = layerRects[1];
    this.l1SolidMat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: LDI3_RECT_VERTEX_SHADER,
      fragmentShader: LDI3_RECT_FRAGMENT_SHADER,
      uniforms: makeUniforms(lr1, false, true, l1FastTapMode),
      side: THREE.DoubleSide,
      transparent: true,
      depthTest: true,
      depthWrite: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.l1SolidMesh = new THREE.Mesh(fgGeom, this.l1SolidMat);
    this.l1SolidMesh.renderOrder = 1;
    this.l1SolidMesh.frustumCulled = false;
    this.l1SolidMesh.visible = false;
    this.add(this.l1SolidMesh);
  }

  _allMaterials() {
    return this.l1SolidMat ? [...this.materials, this.l1SolidMat] : this.materials;
  }

  /**
   * Claude branch: single-pass L1 on low-end tiers. On a OnePlus 5 (Adreno 540, mono portal, cinema) the L1 solid
   * pass alone costs ~15 ms: 24 -> 38 fps without it, while the image changes only in the window's bottom feather
   * (<1.3% of pixels differ by >8/255 on desktop A/B). High tiers keep the two-pass solid core.
   */
  setPreferSinglePassL1(on) {
    const v = Boolean(on);
    if (v === Boolean(this._preferSinglePassL1)) return;
    this._preferSinglePassL1 = v;
    this._syncL1TwoPassState();
  }

  _syncL1TwoPassState() {
    const useTwoPass = this._portalStencilOn && !this._preferSinglePassL1 && !this._debugCoverageOn && (this.meshes[1]?.visible !== false);
    if (this.l1SolidMesh && this.l1SolidMat) {
      this.l1SolidMesh.visible = useTwoPass;
    }
    if (this.materials[1]) {
      // Exact partition (< 0.965 vs >= 0.965) prevents double-blending in the feathered Apple Vision rim,
      // while polygonOffset on L1_fringe prevents any Z-precision hairline stairstep at the boundary.
      this.materials[1].uniforms.uAlphaMax.value = useTwoPass ? 0.965 : 2.0;
      this.materials[1].uniforms.uFastDepthTap.value = this._l1FastTapMode ?? 0;
    }
    if (this.meshes[1]) {
      this.meshes[1].geometry = this.fgGeom;
    }
  }

  setDebugCoverage(enabled) {
    this._debugCoverageOn = Boolean(enabled);
    const val = enabled ? 1 : 0;
    for (let li = 0; li < this.materials.length; li++) {
      const m = this.materials[li];
      m.uniforms.uDebugCoverage.value = val;
      if (li === 0) {
        if (enabled) {
          m.transparent = false;
          m.blending = THREE.NoBlending;
        }
      }
    }
    if (this.l1SolidMat) {
      this.l1SolidMat.uniforms.uDebugCoverage.value = val;
    }
    this._syncL1TwoPassState();
  }

  setDepthRelief(relief, anchorZ = null) {
    const r = Number.isFinite(relief) ? Math.max(0.5, Math.min(3.0, relief)) : 1.0;
    for (const mat of this._allMaterials()) {
      const u = mat.uniforms;
      u.uDepthRelief.value = r;
      if (Number.isFinite(anchorZ) && anchorZ > 0.05) {
        u.uDepthAnchorZ.value = anchorZ;
      }
    }
  }

  setBgDepthExpand(expand, bgAnchorZ = null) {
    const e = Number.isFinite(expand) ? Math.max(1.0, Math.min(2.2, expand)) : 1.0;
    for (const mat of this._allMaterials()) {
      const u = mat.uniforms;
      u.uBgDepthExpand.value = e;
      if (Number.isFinite(bgAnchorZ) && bgAnchorZ > 0.05) {
        u.uBgAnchorZ.value = bgAnchorZ;
      }
    }
  }

  /**
   * Configures Apple Vision ray-plane soft feathering, out-of-cone relief relaxation & oblique privacy frost.
   */
  setVisionPortalState({
    featherOn = false,
    winCenterW = null,
    winInvRot = null,
    winHalfW = 0.35,
    winHalfH = 0.60,
    winCornerR = 0.035,
    winFeatherM = 0.036,
    frustumFeather = 0.0,
    eyeWorldPos = null,
    portalOpacity = 1.0,
    viewReliefAtten = 1.0,
    viewReliefAttenBg = null,
    bgFlatZ = 0.0,
    internalReliefAtten = 1.0,
    obliqueCos = 1.0,
    portalPlaneZ = 0.65,
    fgReliefIso = 1.0,
    bgPlaneZ = 0.0,
    bgSepBoost = 1.0,
    l1MaxDeltaZ = 0.0,
    l0MaxDeltaZ = 0.0,
    cliffGuardMin = 0.28,
    frostLevel = 0.0,
    frostDirX = 0.0,
    frostDirY = 0.0,
    daylightMode = 1.0,
    portalEdgePolish = 0.0,
    macroSharpen = 0.0,
    physicalDepth = false,
  } = {}) {
    const fOn = featherOn ? 1 : 0;
    const pOp = Number.isFinite(portalOpacity) ? Math.max(0.0, Math.min(1.0, portalOpacity)) : 1.0;
    const rAtt = Number.isFinite(viewReliefAtten) ? Math.max(0.0, Math.min(1.0, viewReliefAtten)) : 1.0;
    const iAtt = Number.isFinite(internalReliefAtten) ? Math.max(0.0, Math.min(1.0, internalReliefAtten)) : rAtt;
    const oCos = Number.isFinite(obliqueCos) ? Math.max(0.0, Math.min(1.0, obliqueCos)) : 1.0;
    const fLvl = Number.isFinite(frostLevel) ? Math.max(0.0, Math.min(0.65, frostLevel)) : 0.0;
    const frF = Number.isFinite(frustumFeather) ? Math.max(0.0, Math.min(0.18, frustumFeather)) : 0.0;
    const fgIso = Number.isFinite(fgReliefIso) ? Math.max(1.0, Math.min(1.68, fgReliefIso)) : 1.0;
    const bgPlZ = Number.isFinite(bgPlaneZ) && bgPlaneZ > 0.05 ? Math.min(25.0, bgPlaneZ) : 0.0;
    const bgBoost = Number.isFinite(bgSepBoost) ? Math.max(1.0, Math.min(1.60, bgSepBoost)) : 1.0;
    const l1Dz = Number.isFinite(l1MaxDeltaZ) ? Math.max(0.0, Math.min(0.80, l1MaxDeltaZ)) : 0.0;
    const l0Dz = Number.isFinite(l0MaxDeltaZ) ? Math.max(0.0, Math.min(3.50, l0MaxDeltaZ)) : 0.0;
    const dLight = Number.isFinite(daylightMode) ? Math.max(0.0, Math.min(1.0, daylightMode)) : 1.0;
    const ePolish = Number.isFinite(portalEdgePolish) ? Math.max(0.0, Math.min(1.0, portalEdgePolish)) : 0.0;
    const mSharp = Number.isFinite(macroSharpen) ? Math.max(0.0, Math.min(0.55, macroSharpen)) : 0.0;
    for (const mat of this._allMaterials()) {
      const u = mat.uniforms;
      u.uPortalFeatherOn.value = fOn;
      if (winCenterW) u.uWinCenterW.value.copy(winCenterW);
      if (winInvRot) u.uWinInvRot.value.copy(winInvRot);
      u.uWinHalfM.value.set(winHalfW, winHalfH);
      u.uWinCornerR.value = winCornerR;
      u.uWinFeatherM.value = winFeatherM;
      u.uFrustumFeather.value = frF;
      if (eyeWorldPos) u.uEyeWorldPos.value.copy(eyeWorldPos);
      u.uPortalOpacity.value = pOp;
      u.uViewReliefAtten.value = rAtt;
      u.uViewReliefAttenBg.value = Number.isFinite(viewReliefAttenBg) ? Math.max(0.0, Math.min(1.0, viewReliefAttenBg)) : rAtt;
      u.uBgFlatZ.value = Number.isFinite(bgFlatZ) && bgFlatZ > 0.05 ? Math.min(25.0, bgFlatZ) : 0.0;
      u.uInternalReliefAtten.value = iAtt;
      if (u.uObliqueCos) u.uObliqueCos.value = oCos;
      if (Number.isFinite(portalPlaneZ) && portalPlaneZ > 0.05) {
        u.uPortalPlaneZ.value = portalPlaneZ;
      }
      u.uFgReliefIso.value = fgIso;
      u.uBgPlaneZ.value = bgPlZ;
      u.uBgSepBoost.value = bgBoost;
      u.uL1MaxDeltaZ.value = l1Dz;
      u.uL0MaxDeltaZ.value = l0Dz;
      if (u.uCliffGuardMin && Number.isFinite(cliffGuardMin)) {
        u.uCliffGuardMin.value = Math.max(0.15, Math.min(1.0, cliffGuardMin));
      }
      u.uFrostLevel.value = fLvl;
      u.uFrostDir.value.set(frostDirX, frostDirY);
      u.uDaylightMode.value = dLight;
      u.uPortalEdgePolish.value = ePolish;
      u.uMacroSharpen.value = mSharp;
      if (u.uPhysicalDepth) u.uPhysicalDepth.value = physicalDepth ? 1.0 : 0.0;
    }
  }

  /**
   * Toggles strictly the hardware stencil test without altering L1 two-pass state or blending,
   * enabling seamless walk-through past the glass aperture into single-eye ultra-close-up inspection.
   */
  setPortalStencilTest(enabled, stencilRef = 1) {
    const on = Boolean(enabled);
    for (const mat of this._allMaterials()) {
      mat.stencilWrite = on;
      mat.stencilRef = stencilRef;
      mat.stencilFunc = on ? THREE.EqualStencilFunc : THREE.AlwaysStencilFunc;
      mat.stencilFuncMask = 0xff;
      mat.stencilWriteMask = 0x00;
    }
  }

  setPortalStencilMode(enabled, stencilRef = 1) {
    const on = Boolean(enabled);
    this._portalStencilOn = on;
    for (let li = 0; li < this.materials.length; li++) {
      const mat = this.materials[li];
      const isOpaque = li === 0;
      mat.stencilWrite = on;
      mat.stencilRef = stencilRef;
      mat.stencilFunc = on ? THREE.EqualStencilFunc : THREE.AlwaysStencilFunc;
      mat.stencilFuncMask = 0xff;
      mat.stencilWriteMask = 0x00;
      mat.stencilFail = THREE.KeepStencilOp;
      mat.stencilZFail = THREE.KeepStencilOp;
      mat.stencilZPass = THREE.KeepStencilOp;
      mat.depthTest = on ? true : isOpaque;
      // In Direct Portal mode, L1_solid (renderOrder=10) already wrote exact foreground depth;
      // L0 (renderOrder=11, discard-free Early-Z shader) tests against L1_solid depth and blends cleanly
      // over the 3D background without needing depthWrite (so zero-alpha corner pixels never pollute depth!).
      mat.depthWrite = (li === 0 && on) ? false : isOpaque;
      if (li === 0) {
        // In Direct Apple Vision Portal mode, L0 blends smoothly in the outer feathered rim over Pass A's 3D environment!
        mat.transparent = on;
        mat.blending = on ? THREE.CustomBlending : THREE.NoBlending;
        mat.uniforms.uEdgeSkirt.value = on ? 1 : 0;
        if (this.meshes[0]) {
          this.meshes[0].geometry = on ? this.bgSkirtGeom : this.bgGeom;
        }
      }
    }
    if (this.l1SolidMat) {
      this.l1SolidMat.stencilWrite = on;
      this.l1SolidMat.stencilRef = stencilRef;
      this.l1SolidMat.stencilFunc = on ? THREE.EqualStencilFunc : THREE.AlwaysStencilFunc;
      this.l1SolidMat.stencilFuncMask = 0xff;
      this.l1SolidMat.stencilWriteMask = 0x00;
      this.l1SolidMat.stencilFail = THREE.KeepStencilOp;
      this.l1SolidMat.stencilZFail = THREE.KeepStencilOp;
      this.l1SolidMat.stencilZPass = THREE.KeepStencilOp;
      this.l1SolidMat.depthTest = true;
      this.l1SolidMat.depthWrite = true;
    }
    this._syncL1TwoPassState();
  }

  setHdrRenderMode(mode = 0, edrPeak = 1.0) {
    const m = (mode === 1 || mode === 2) ? mode : 0;
    const peak = m > 0 ? Math.max(1.0, Math.min(6.0, Number(edrPeak) || 1.0)) : 1.0;
    const needDefine = m > 0;
    for (const mat of this._allMaterials()) {
      if (mat.uniforms?.uHdrMode) {
        mat.uniforms.uHdrMode.value = m;
      }
      if (mat.uniforms?.uHdrEdrPeak) {
        mat.uniforms.uHdrEdrPeak.value = peak;
      }
      const hasDefine = Boolean(mat.defines && mat.defines.LDI3_ENABLE_HDR);
      if (needDefine !== hasDefine) {
        if (needDefine) {
          mat.defines = { ...(mat.defines || {}), LDI3_ENABLE_HDR: 1 };
        } else if (mat.defines) {
          const next = { ...mat.defines };
          delete next.LDI3_ENABLE_HDR;
          mat.defines = next;
        }
        mat.needsUpdate = true;
      }
    }
    return m;
  }

  setHdrSceneRange(sceneHi = 0.95, sceneMid = 0.22) {
    const hi = Number.isFinite(sceneHi) ? Math.max(0.20, Math.min(1.80, sceneHi)) : 0.95;
    const mid = Number.isFinite(sceneMid) ? Math.max(0.02, Math.min(0.60, sceneMid)) : 0.22;
    for (const mat of this._allMaterials()) {
      if (mat.uniforms?.uHdrSceneRange?.value) {
        mat.uniforms.uHdrSceneRange.value.set(hi, mid);
      }
    }
  }

  setHdrTuning(tuning = {}) {
    const numOr = (v, minV, maxV, fb) => (
      v !== null
      && v !== undefined
      && typeof v !== 'boolean'
      && typeof v !== 'object'
      && !(typeof v === 'string' && v.trim() === '')
      && Number.isFinite(Number(v))
        ? Math.max(minV, Math.min(maxV, Number(v)))
        : fb
    );
    const b = numOr(tuning?.brightness, -0.35, 0.35, 0.0);
    const c = numOr(tuning?.contrast, -0.35, 0.35, 0.0);
    const s = numOr(tuning?.shadowLift, -0.25, 0.40, 0.0);
    const p = numOr(tuning?.peakStrength, 0.45, 1.90, 0.95);
    for (const mat of this._allMaterials()) {
      if (mat.uniforms?.uHdrTuning?.value) {
        mat.uniforms.uHdrTuning.value.set(b, c, s, p);
      }
    }
  }

  setBgRemoved(enabled) {
    const next = Boolean(enabled);
    this._bgRemoved = next;
    if (this.meshes[0]) {
      this.meshes[0].visible = !next;
    }
    for (const mat of this._allMaterials()) {
      if (mat.uniforms?.uVideoBgRemoved) {
        mat.uniforms.uVideoBgRemoved.value = next ? 1 : 0;
      }
    }
    this._syncL1TwoPassState();
    return this._bgRemoved;
  }

  setBustBottomFade(enabled) {
    const next = Boolean(enabled);
    this._bustBottomFade = next;
    for (const mat of this._allMaterials()) {
      if (mat.uniforms?.uBustBottomFade) {
        mat.uniforms.uBustBottomFade.value = next ? 1.0 : 0.0;
      }
    }
    return next;
  }

  setSubjectRimLight(dirX = 0.0, dirY = 1.0, strength = 0.0, colorRgb = null) {
    const dx = Number.isFinite(Number(dirX)) ? Number(dirX) : 0.0;
    const dy = Number.isFinite(Number(dirY)) ? Number(dirY) : 1.0;
    const len = Math.hypot(dx, dy);
    const nx = len > 1e-4 ? dx / len : 0.0;
    const ny = len > 1e-4 ? dy / len : 1.0;
    const st = Number.isFinite(Number(strength)) ? Math.max(0.0, Math.min(1.0, Number(strength))) : 0.0;
    const cr = Array.isArray(colorRgb) && colorRgb.length >= 3
      ? [Number(colorRgb[0]) || 1.0, Number(colorRgb[1]) || 0.98, Number(colorRgb[2]) || 0.94]
      : [1.0, 0.98, 0.94];
    for (const mat of this._allMaterials()) {
      if (mat.uniforms?.uSubjectRimDir?.value) {
        mat.uniforms.uSubjectRimDir.value.set(nx, ny, st);
      }
      if (mat.uniforms?.uSubjectRimColor?.value) {
        mat.uniforms.uSubjectRimColor.value.set(cr[0], cr[1], cr[2]);
      }
    }
  }

  setLayerVisible(idx, visible) {
    if (this.meshes[idx]) {
      this.meshes[idx].visible = (idx === 0 && this._bgRemoved) ? false : visible;
    }
    if (idx === 1) {
      this._syncL1TwoPassState();
    }
  }

  dispose() {
    this.bgGeom.dispose();
    if (this.bgSkirtGeom && this.bgSkirtGeom !== this.bgGeom) {
      this.bgSkirtGeom.dispose();
    }
    if (this.fgGeom && this.fgGeom !== this.bgGeom) {
      this.fgGeom.dispose();
    }
    for (const m of this.materials) {
      m.dispose();
    }
    if (this.l1SolidMat) {
      this.l1SolidMat.dispose();
    }
  }
}
