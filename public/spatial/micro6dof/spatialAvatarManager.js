/**
 * Spatial Digital Human Manager (WebGL2 Three.js + Native iOS Metal State Sync).
 *
 * Enables placing multiple digital humans (0..6) simultaneously alongside 1 Spatial Video
 * inside any 6DoF room in BOTH Mono mode AND VR SBS Stereo mode (with VR display ON by default!).
 *
 * Supports:
 *   - Static Blender GLB characters (e.g., `lan_static` from Lan_Full.glb)
 *   - Rigged humanoid GLB characters with skeletal animations (`idle`, `wave`, `talk`),
 *     ARKit/VRM facial expressions (`neutral`, `happy`, `surprised`, `sad`, `angry`),
 *     automatic natural eye blinking, and live lip-sync speech visemes!
 *   - Local user `.glb` import on Web for instant Blender workflow testing!
 *   - Seamless Native iOS Metal sync (`externalGpuManaged === true`) without duplicate WebGL2 geometry.
 */

import * as THREE from 'three';
import { AvatarSpeechDriver, DEMO_SPEECH_PHRASES, VISEME_KEYS } from './avatarSpeechDriver.js';

let _gltfRuntimePromise = null;
function loadGltfRuntime() {
  if (!_gltfRuntimePromise) {
    _gltfRuntimePromise = Promise.all([
      import('../../vendor/three-addons/loaders/GLTFLoader.js'),
      import('../../vendor/three-addons/utils/SkeletonUtils.js'),
    ]).then(([gltfMod, skelMod]) => ({
      GLTFLoader: gltfMod.GLTFLoader,
      cloneSkinnedObject: skelMod.clone,
    }));
  }
  return _gltfRuntimePromise;
}

export const AVATAR_STORAGE_KEY = 'micro6dof_scene_avatars_v1';
export const MAX_SCENE_AVATARS = 6;
export const AVATAR_ASSET_CACHE_NAME = 'spatial-avatar-assets-v1';

export const AVATAR_EXPRESSION_PRESETS = Object.freeze({
  neutral: {},
  happy: {
    mouthSmileLeft: 0.88,
    mouthSmileRight: 0.88,
    jawOpen: 0.14,
    browInnerUp: 0.18,
  },
  surprised: {
    jawOpen: 0.72,
    mouthFunnel: 0.45,
    browInnerUp: 0.92,
  },
  sad: {
    mouthFrownLeft: 0.78,
    mouthFrownRight: 0.78,
    browInnerUp: 0.65,
  },
  angry: {
    browDownLeft: 0.88,
    browDownRight: 0.88,
    mouthFrownLeft: 0.55,
    mouthFrownRight: 0.55,
    jawOpen: 0.16,
  },
});

export const DEFAULT_AVATARS_MANIFEST = Object.freeze({
  schema: 'spatial_avatars_manifest/1',
  rev: '20261215-v2354',
  avatars: [
    {
      id: 'lan_static',
      version: '20261215-v2354',
      label: '兰 · 静态数字人',
      description: '本地 Blender 静态数字人 (Lan_Full，高精面部 PBR 优化，兼容 Web + iOS Metal)',
      kind: 'static',
      rigged: false,
      hasExpressions: false,
      hasLipSync: false,
      bundledOffline: false,
      glb: 'lan_static/lan_static.glb',
      smav: 'lan_static/lan_static.smav',
      textures: [
        'lan_static/tex_collar_albedo.jpg',
        'lan_static/tex_collar_orm.jpg',
        'lan_static/tex_complexion_albedo.jpg',
        'lan_static/tex_face_albedo.jpg',
        'lan_static/tex_face_orm.jpg',
        'lan_static/tex_silk_albedo.jpg',
        'lan_static/tex_silk_orm.jpg',
      ],
      heightM: 1.6798,
      triangles: 54496,
      animations: ['static'],
      expressions: ['neutral'],
      defaultAnimation: 'static',
      defaultExpression: 'neutral',
    },
    {
      id: 'open_humanoid',
      version: '20261214-v2350',
      label: '开源标准人形 (骨骼/表情/说话)',
      description: 'CC0 开源 20 骨骼标准人形，内置 17 项 ARKit/VRM 面部表情与说话口型 Viseme 及 Idle/Wave/Talk 骨骼动画',
      kind: 'rigged',
      license: 'CC0-1.0',
      rigged: true,
      hasExpressions: true,
      hasLipSync: true,
      bundledOffline: true,
      glb: 'open_humanoid/open_humanoid.glb',
      smav: 'open_humanoid/open_humanoid.smav',
      textures: [
        'open_humanoid/tex_face_albedo.jpg',
        'open_humanoid/tex_body_albedo.jpg',
      ],
      heightM: 1.707,
      triangles: 3656,
      jointCount: 20,
      animations: ['idle', 'wave', 'talk', 'static'],
      expressions: ['neutral', 'happy', 'surprised', 'sad', 'angry'],
      defaultAnimation: 'idle',
      defaultExpression: 'neutral',
    },
  ],
});

// Natural semicircle staging slots beside the central 1 Spatial Video (at x=0, z~-1.6)
const DEFAULT_AVATAR_SLOTS = Object.freeze([
  { x: -0.92, z: -1.78, yawDeg: 22 },
  { x: 0.92, z: -1.78, yawDeg: -22 },
  { x: -1.52, z: -1.42, yawDeg: 42 },
  { x: 1.52, z: -1.42, yawDeg: -42 },
  { x: -0.52, z: -2.28, yawDeg: 12 },
  { x: 0.52, z: -2.28, yawDeg: -12 },
]);

function clampVal(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function createContactShadowMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    uniforms: {
      uAlpha: { value: 0.42 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uAlpha;
      varying vec2 vUv;
      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float r2 = dot(p, p);
        float a = exp(-r2 * 3.4) * (1.0 - smoothstep(0.65, 1.0, sqrt(r2)));
        gl_FragColor = vec4(0.02, 0.025, 0.035, a * uAlpha);
      }
    `,
  });
}

function normalizeLoadedGltfRoot(root) {
  // Ensure grounded at minY = 0 and centered horizontally if wildly offset
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  if (!box.isEmpty()) {
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);
    // Normalize extreme scales (e.g., cm-exported Blender models > 5m or mm < 0.2m) to 1.68m
    let scaleFix = 1.0;
    if (size.y > 4.5 || (size.y > 0.001 && size.y < 0.35)) {
      scaleFix = 1.68 / size.y;
    }
    const wrapper = new THREE.Group();
    wrapper.name = 'AvatarNormalizedWrapper';
    const alreadyGrounded = scaleFix === 1.0
      && Math.abs(box.min.y) < 0.015
      && Math.abs(center.x) < 0.05
      && Math.abs(center.z) < 0.05;
    if (!alreadyGrounded) {
      root.scale.multiplyScalar(scaleFix);
      root.position.set(-center.x * scaleFix, -box.min.y * scaleFix, -center.z * scaleFix);
    }
    wrapper.add(root);
    wrapper.updateMatrixWorld(true);
    return {
      wrapper,
      heightM: +(size.y * scaleFix).toFixed(4),
    };
  }
  const wrapper = new THREE.Group();
  wrapper.add(root);
  return { wrapper, heightM: 1.68 };
}

function inspectLoadedModelCapabilities(root, animations) {
  let rigged = false;
  let morphTargetNames = [];
  let triangles = 0;
  root.traverse((obj) => {
    if (obj.isSkinnedMesh) rigged = true;
    if (obj.isMesh && obj.geometry) {
      const idx = obj.geometry.index;
      const pos = obj.geometry.attributes?.position;
      triangles += idx ? Math.floor(idx.count / 3) : (pos ? Math.floor(pos.count / 3) : 0);
      if (obj.morphTargetDictionary && Object.keys(obj.morphTargetDictionary).length > 0) {
        for (const k of Object.keys(obj.morphTargetDictionary)) {
          if (!morphTargetNames.includes(k)) morphTargetNames.push(k);
        }
      }
    }
  });
  const clipNames = Array.isArray(animations)
    ? animations.map((c) => String(c?.name || '').trim()).filter(Boolean)
    : [];
  const hasExpressions = morphTargetNames.some((n) => /smile|blink|brow|jaw|frown/i.test(n));
  const hasLipSync = morphTargetNames.some((n) => /viseme|jawopen|mouthfunnel|mouthpucker/i.test(n));
  return {
    rigged,
    morphTargetNames,
    clipNames,
    hasExpressions,
    hasLipSync,
    triangles,
  };
}

export class SpatialAvatarManager {
  constructor({
    avatarScene = null,
    shadowGroup = null,
    externalGpuManaged = false,
    onChange = null,
    onSpeechSync = null,
    resolveAssetUrl = null,
  } = {}) {
    this._avatarScene = avatarScene;
    this._shadowGroup = shadowGroup;
    this._externalGpuManaged = Boolean(externalGpuManaged);
    this._onChange = typeof onChange === 'function' ? onChange : null;
    this._onSpeechSync = typeof onSpeechSync === 'function' ? onSpeechSync : null;
    this._resolveAssetUrl = typeof resolveAssetUrl === 'function' ? resolveAssetUrl : null;

    this._catalog = new Map();
    this._manifestRev = DEFAULT_AVATARS_MANIFEST.rev;
    this._manifestLoaded = false;
    this._templateCache = new Map(); // avatarId -> { gltf, caps, loadingPromise }
    this._instances = []; // Array of runtime avatar instance records
    this._selectedInstanceId = null;
    this._nextSeq = 1;
    this._lastPersistTs = 0;
    this._suppressSyncTs = false;
    this._applyingSyncedState = false;
    this._onLocalPersist = null;

    // REQUIREMENT: Enter VR mode -> display added digital humans by default!
    this._showAvatarsInVr = true;
    this._roomId = 'alpine_terrace';
    this._roomFloorY = -1.8;
    this._roomCeilY = 1.6;
    this._roomBounds = { minX: -2.4, maxX: 2.4, minY: -2.2, maxY: 1.4, minZ: -3.2, maxZ: 2.2 };
    this._roomShellOffset = new THREE.Vector3(0, 0, 0);
    this._envDim = 1.0;
    this._roomMeanLuma = 0.30;
    this._portraitKeyGain = 1.0;
    this._keyDirUnit = new THREE.Vector3(0.28, 0.60, 0.75).normalize();
    this._camFwdScratch = new THREE.Vector3(0, 0, -1);

    // Shared linear->sRGB/scRGB + Filmic Portrait EDR uniforms (fixes renderer.outputColorSpace=LinearSRGBColorSpace
    // double-darkening gamma bug AND unlocks true WebGPU EDR >1.0 highlight expansion matching iOS Metal 1:1!)
    this._hdrUniforms = {
      uAvatarHdrPeak: { value: 1.0 },
      uAvatarScRgbOut: { value: 0.0 },
      uAvatarExpAdapt: { value: 1.0 },
      uAvatarWbTint: { value: new THREE.Vector3(1, 1, 1) },
    };

    this._loader = null;
    this._cloneSkinnedObject = null;
    this._shadowGeo = new THREE.PlaneGeometry(1.0, 1.0);
    this._shadowGeo.rotateX(-Math.PI / 2);

    this._speechDriver = new AvatarSpeechDriver({
      onStateChange: (ev) => {
        let restoredAny = false;
        for (const inst of this._instances) {
          const isSpeakingNow = Boolean(ev.active && ev.instanceId === inst.instanceId);
          const wasSpeaking = Boolean(inst.speaking);
          inst.speaking = isSpeakingNow;
          if (!inst.speaking) {
            inst.speechText = '';
            if (wasSpeaking && inst._preSpeechAnim) {
              const prevAnim = inst._preSpeechAnim;
              inst._preSpeechAnim = '';
              if (inst.animation === 'talk' && prevAnim !== 'talk') {
                inst.animation = prevAnim;
                this._applyInstanceAnimation(inst, prevAnim, false);
                restoredAny = true;
              }
            }
          } else {
            inst.speechText = ev.text || '';
          }
        }
        if (restoredAny) this._persistState();
        this._emitChange();
        if (this._onSpeechSync) {
          this._onSpeechSync({
            active: Boolean(ev.active),
            instanceId: ev.instanceId || '',
            text: ev.text || '',
            weights: {},
          });
        }
      },
    });
    this._lastSpeechSyncMs = 0;

    // Set up studio-balanced portrait PBR lighting inside avatarScene (exact parity with iOS Metal):
    // warm front-3/4 portrait key + opposite soft fill + subtle back rim so faces & clothes are
    // warmly and naturally lit (zero dark backlit silhouettes, zero green tree tint!).
    if (this._avatarScene) {
      this._avatarRootGroup = new THREE.Group();
      this._avatarRootGroup.name = 'SpatialAvatarsRoot';
      this._avatarScene.add(this._avatarRootGroup);

      this._ambientLight = new THREE.AmbientLight(0xfffaf6, 0.92);
      this._hemiLight = new THREE.HemisphereLight(0xfcfdff, 0xa89b90, 1.05);
      // Warm front-3/4 portrait key light (viewer side +Z) so facial details & clothing shine clearly
      this._keyLight = new THREE.DirectionalLight(0xfffaf4, 2.10);
      this._keyLight.position.set(1.6, 2.6, 3.2);
      // Soft opposite front fill light (eliminates pitch-black nose/cheek/under-chin shadows!)
      this._fillLight = new THREE.DirectionalLight(0xf2f7ff, 1.05);
      this._fillLight.position.set(-2.0, 1.4, 2.8);
      // Subtle back/top separation rim light so hair & shoulders pop cleanly from any room
      this._rimLight = new THREE.DirectionalLight(0xfff4e8, 0.65);
      this._rimLight.position.set(-1.2, 2.4, -3.0);
      this._avatarScene.add(this._ambientLight, this._hemiLight, this._keyLight, this._fillLight, this._rimLight);
    } else {
      this._avatarRootGroup = null;
    }

    this._applyManifestData(DEFAULT_AVATARS_MANIFEST);
  }

  _applyManifestData(manifest) {
    if (!manifest || !Array.isArray(manifest.avatars)) return;
    if (manifest.rev) this._manifestRev = String(manifest.rev);
    for (const raw of manifest.avatars) {
      if (!raw || !raw.id) continue;
      const id = String(raw.id).trim();
      const prev = this._catalog.get(id);
      this._catalog.set(id, {
        ...raw,
        id,
        isLocalCustom: Boolean(raw.isLocalCustom || prev?.isLocalCustom),
        localBlobUrl: raw.localBlobUrl || prev?.localBlobUrl || '',
      });
    }
  }

  _releaseWebglResources() {
    for (const inst of this._instances) {
      if (inst.mixer) {
        try { inst.mixer.stopAllAction(); } catch (_) {}
        inst.mixer = null;
      }
      inst.actions.clear();
      inst.activeActionName = '';
      inst.morphMeshes = [];
      if (inst.rootGroup) {
        if (this._avatarRootGroup) {
          this._avatarRootGroup.remove(inst.rootGroup);
        }
        inst.rootGroup = null;
      }
      inst.modelObj = null;
      if (inst.shadowMesh) {
        if (this._shadowGroup) {
          this._shadowGroup.remove(inst.shadowMesh);
        }
        try { inst.shadowMesh.material?.dispose?.(); } catch (_) {}
        inst.shadowMesh = null;
      }
      inst.loaded = true;
    }
    for (const rec of this._templateCache.values()) {
      const root = rec?.gltf?.scene;
      if (!root) continue;
      try {
        root.traverse((obj) => {
          if (obj.isMesh) {
            obj.geometry?.dispose?.();
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const mat of mats) {
              if (!mat) continue;
              for (const k of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap']) {
                mat[k]?.dispose?.();
              }
              mat.dispose?.();
            }
          }
        });
      } catch (_) {}
    }
    this._templateCache.clear();
  }

  setExternalGpuManaged(flag) {
    const next = Boolean(flag);
    if (this._externalGpuManaged === next) return;
    this._externalGpuManaged = next;
    if (this._avatarRootGroup) this._avatarRootGroup.visible = !next;
    if (this._shadowGroup) this._shadowGroup.visible = !next;
    if (next) {
      this._releaseWebglResources();
    } else if (this._avatarRootGroup) {
      for (const inst of this._instances) {
        if (!inst.rootGroup) {
          const entry = this._catalog.get(inst.avatarId);
          if (entry) {
            this._attachWebglInstance(inst, entry).catch(() => {});
          }
        }
      }
    }
  }

  isExternalGpuManaged() {
    return this._externalGpuManaged;
  }

  isSpeaking() {
    return Boolean(this._speechDriver?.active);
  }

  setAssetUrlResolver(fn) {
    this._resolveAssetUrl = typeof fn === 'function' ? fn : null;
  }

  _resolveUrl(relPath) {
    const clean = String(relPath || '').replace(/^\/+/, '');
    if (!clean) return '';
    if (/^(?:https?:|blob:|data:)/i.test(clean)) return clean;
    const baseRel = clean.startsWith('spatial/micro6dof/assets/avatars/')
      ? `/${clean}`
      : (clean.startsWith('avatars/')
          ? `/spatial/micro6dof/assets/${clean}`
          : `/spatial/micro6dof/assets/avatars/${clean}`);
    if (this._resolveAssetUrl) {
      try {
        const resolved = this._resolveAssetUrl(baseRel);
        if (resolved) return resolved;
      } catch (_) {}
    }
    return baseRel;
  }

  async loadManifest({ force = false } = {}) {
    if (this._manifestLoaded && !force) return this.getCatalog();
    this._manifestLoaded = true;
    if (typeof fetch !== 'function') {
      return this.getCatalog();
    }
    const url = this._resolveUrl('avatars_manifest.json');
    const tryApply = (data) => {
      if (data && Array.isArray(data.avatars)) {
        this._applyManifestData(data);
        this._emitChange();
        return true;
      }
      return false;
    };
    try {
      const hasCaches = typeof caches !== 'undefined' && typeof caches?.open === 'function';
      const cache = hasCaches ? await caches.open(AVATAR_ASSET_CACHE_NAME).catch(() => null) : null;
      if (cache && !force) {
        const hit = await cache.match(url).catch(() => null);
        if (hit && hit.ok) {
          const cachedData = await hit.json().catch(() => null);
          if (tryApply(cachedData)) {
            return this.getCatalog();
          }
        }
      }
      const resp = await fetch(url, { cache: force ? 'no-cache' : 'default' });
      if (resp && resp.ok) {
        if (cache) {
          try { await cache.put(url, resp.clone()); } catch (_) {}
        }
        const data = await resp.json().catch(() => null);
        tryApply(data);
        return this.getCatalog();
      }
      if (cache && force) {
        const fallbackHit = await cache.match(url).catch(() => null);
        if (fallbackHit && fallbackHit.ok) {
          const fallbackData = await fallbackHit.json().catch(() => null);
          tryApply(fallbackData);
        }
      }
    } catch (_) {
      // Keep built-in DEFAULT_AVATARS_MANIFEST safely when offline
    }
    return this.getCatalog();
  }

  getCatalog() {
    return Array.from(this._catalog.values()).map((a) => ({ ...a }));
  }

  getCatalogEntry(avatarId) {
    const hit = this._catalog.get(String(avatarId || ''));
    return hit ? { ...hit } : null;
  }

  get showAvatarsInVr() {
    return this._showAvatarsInVr;
  }

  get lastPersistTs() {
    return this._lastPersistTs;
  }

  get isApplyingSyncedState() {
    return this._applyingSyncedState;
  }

  setOnLocalPersist(cb) {
    this._onLocalPersist = typeof cb === 'function' ? cb : null;
  }

  setShowAvatarsInVr(enabled) {
    const next = Boolean(enabled);
    if (this._showAvatarsInVr === next) return next;
    this._showAvatarsInVr = next;
    this._persistState();
    this._emitChange();
    return next;
  }

  getRoomBounds() {
    return {
      ...this._roomBounds,
      floorY: this._roomFloorY,
      ceilY: this._roomCeilY,
      roomId: this._roomId,
    };
  }

  setHdrLightingHarmony({
    hdrActive = false,
    edrPeak = 1.0,
    videoTint = null,
    videoLuma = 0.30,
    userBright = 0.0,
    scRgbOutput = false,
  } = {}) {
    const isHdr = Boolean(hdrActive);
    const rawPeak = Number(edrPeak) || 1.0;
    // Hero Digital Humans receive full subject-grade XDR headroom (up to 2.85x, exact 1:1 parity with iOS Metal!)
    const avatarHdrPeak = (isHdr && rawPeak > 1.02)
      ? clampVal(1.0 + (rawPeak - 1.0) * 0.82, 1.0, 2.85)
      : 1.0;
    const vLuma = clampVal(Number(videoLuma) || 0.30, 0.04, 1.0);
    const uBright = clampVal(Number(userBright) || 0.0, -0.35, 0.35);
    const smoothT = clampVal((vLuma - 0.08) / 0.37, 0.0, 1.0);
    const sStep = smoothT * smoothT * (3.0 - 2.0 * smoothT);
    const expAdapt = isHdr
      ? ((0.92 + (1.08 - 0.92) * sStep) * Math.pow(2.0, uBright * 0.35))
      : 1.0;
    const wbMix = isHdr ? 0.22 : 0.08;
    const tr = clampVal(Number(videoTint?.x ?? videoTint?.[0] ?? 1.0) || 1.0, 0.84, 1.18);
    const tg = clampVal(Number(videoTint?.y ?? videoTint?.[1] ?? 1.0) || 1.0, 0.84, 1.18);
    const tb = clampVal(Number(videoTint?.z ?? videoTint?.[2] ?? 1.0) || 1.0, 0.84, 1.18);

    this._hdrUniforms.uAvatarHdrPeak.value = avatarHdrPeak;
    this._hdrUniforms.uAvatarScRgbOut.value = scRgbOutput ? 1.0 : 0.0;
    this._hdrUniforms.uAvatarExpAdapt.value = expAdapt;
    this._hdrUniforms.uAvatarWbTint.value.set(
      1.0 + (tr - 1.0) * wbMix,
      1.0 + (tg - 1.0) * wbMix,
      1.0 + (tb - 1.0) * wbMix
    );
  }

  getHdrUniformsSnapshot() {
    return {
      hdrPeak: this._hdrUniforms.uAvatarHdrPeak.value,
      scRgbOut: this._hdrUniforms.uAvatarScRgbOut.value,
      expAdapt: this._hdrUniforms.uAvatarExpAdapt.value,
      wbTint: [
        this._hdrUniforms.uAvatarWbTint.value.x,
        this._hdrUniforms.uAvatarWbTint.value.y,
        this._hdrUniforms.uAvatarWbTint.value.z,
      ],
      portraitKeyGain: this._portraitKeyGain,
    };
  }

  _patchAvatarMaterial(mat) {
    if (!mat) return;
    // Never sample raw unblurred room ERP as mirror envMap on human skin/clothes!
    mat.envMap = null;
    if ('envMapIntensity' in mat) mat.envMapIntensity = 0.0;
    if (mat.map) mat.map.colorSpace = THREE.SRGBColorSpace;
    // Enforce soft dielectric roughness floor on skin & cloth so specular highlights look natural
    if (typeof mat.metalness === 'number' && mat.metalness < 0.15) {
      if (mat.roughnessMap) {
        if (typeof mat.roughness === 'number') mat.roughness = Math.max(0.24, mat.roughness);
      } else if (typeof mat.roughness === 'number') {
        mat.roughness = Math.max(0.32, mat.roughness);
      }
    }
    if (mat.userData?.__portraitEdrPatched) {
      mat.needsUpdate = true;
      return;
    }
    mat.userData = { ...(mat.userData || {}), __portraitEdrPatched: true };
    const hdrU = this._hdrUniforms;
    mat.customProgramCacheKey = () => 'spatial-avatar-portrait-edr-v1';
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uAvatarHdrPeak = hdrU.uAvatarHdrPeak;
      shader.uniforms.uAvatarScRgbOut = hdrU.uAvatarScRgbOut;
      shader.uniforms.uAvatarExpAdapt = hdrU.uAvatarExpAdapt;
      shader.uniforms.uAvatarWbTint = hdrU.uAvatarWbTint;
      shader.fragmentShader = shader.fragmentShader
        .replace(
          'void main() {',
          `uniform float uAvatarHdrPeak;
uniform float uAvatarScRgbOut;
uniform float uAvatarExpAdapt;
uniform vec3 uAvatarWbTint;
void main() {`
        )
        .replace(
          '#include <colorspace_fragment>',
          `{
  vec3 avLin = max(gl_FragColor.rgb, vec3(0.0)) * uAvatarExpAdapt * uAvatarWbTint;
  if (uAvatarHdrPeak > 1.02 && uAvatarScRgbOut > 0.5) {
    float avatarPeak = uAvatarHdrPeak;
    float yAv = dot(avLin, vec3(0.2126, 0.7152, 0.0722));
    float edrSpan = min(avatarPeak - 1.0, 1.85);
    float midLift = 1.0 + edrSpan * 0.24 * smoothstep(0.08, 0.52, yAv);
    float hiT = smoothstep(0.28, 0.88, yAv);
    float hiBoost = 1.0 + edrSpan * hiT * hiT * 1.10;
    avLin *= midLift * hiBoost;
    float yOut = dot(avLin, vec3(0.2126, 0.7152, 0.0722));
    float knee = avatarPeak * 0.84;
    if (yOut > knee) {
      float head = max(avatarPeak - knee, 0.05);
      float ySoft = knee + head * ((yOut - knee) / ((yOut - knee) + head));
      avLin *= (ySoft / max(yOut, 1e-6));
    }
  } else {
    float yAv = dot(avLin, vec3(0.2126, 0.7152, 0.0722));
    if (yAv > 0.82) {
      float head = 0.18;
      float ySoft = 0.82 + head * ((yAv - 0.82) / ((yAv - 0.82) + head));
      avLin *= (ySoft / max(yAv, 1e-6));
    }
    avLin = clamp(avLin, 0.0, 1.0);
  }
  vec3 aEnc = (uAvatarScRgbOut > 0.5) ? max(avLin, vec3(0.0)) : clamp(avLin, 0.0, 1.0);
  vec3 loEnc = aEnc * 12.92;
  vec3 hiEnc = 1.055 * pow(max(aEnc, vec3(1e-6)), vec3(1.0 / 2.4)) - 0.055;
  gl_FragColor.rgb = mix(loEnc, hiEnc, step(vec3(0.0031308), aEnc));
}`
        );
    };
    mat.needsUpdate = true;
  }

  setRoomContext({ envId = null, floorY = -1.8, ceilY = null, bounds = null, keyDir = null, keyRgb = null, meanLumaLin = null, envDim = 1.0 } = {}) {
    const nextRoomId = envId ? String(envId).trim() : this._roomId;
    const roomChanged = Boolean(nextRoomId && nextRoomId !== this._roomId);
    this._roomId = nextRoomId || this._roomId;
    const nextFloor = Number.isFinite(Number(floorY)) ? Number(floorY) : -1.8;
    const nextCeil = Number.isFinite(Number(ceilY))
      ? Number(ceilY)
      : (Number.isFinite(Number(bounds?.ceilY)) ? Number(bounds.ceilY) : Math.max(nextFloor + 2.8, 1.6));
    const floorChanged = Math.abs(nextFloor - this._roomFloorY) > 1e-4;
    this._roomFloorY = nextFloor;
    this._roomCeilY = nextCeil;

    const prevBounds = this._roomBounds;
    let boundsChanged = false;
    const margin = 0.28;
    const minY = +(nextFloor - 0.40).toFixed(3);
    const maxY = +Math.max(nextFloor + 2.6, nextCeil - 0.20).toFixed(3);
    if (bounds && typeof bounds === 'object') {
      const nextBounds = {
        minX: Number.isFinite(bounds.minX) ? bounds.minX + margin : -2.4,
        maxX: Number.isFinite(bounds.maxX) ? bounds.maxX - margin : 2.4,
        minY,
        maxY,
        minZ: Number.isFinite(bounds.minZ) ? bounds.minZ + margin : -3.2,
        maxZ: Number.isFinite(bounds.maxZ) ? bounds.maxZ - margin : 2.2,
      };
      boundsChanged = Math.abs(nextBounds.minX - prevBounds.minX) > 1e-4
        || Math.abs(nextBounds.maxX - prevBounds.maxX) > 1e-4
        || Math.abs(nextBounds.minY - prevBounds.minY) > 1e-4
        || Math.abs(nextBounds.maxY - prevBounds.maxY) > 1e-4
        || Math.abs(nextBounds.minZ - prevBounds.minZ) > 1e-4
        || Math.abs(nextBounds.maxZ - prevBounds.maxZ) > 1e-4;
      this._roomBounds = nextBounds;
    } else if (floorChanged) {
      this._roomBounds = { ...this._roomBounds, minY, maxY };
      boundsChanged = true;
    }

    // Never dim hero Digital Humans with theater background envDim (keeps portraits radiant like Spatial Video!)
    this._envDim = 1.0;
    if (Number.isFinite(Number(meanLumaLin)) && Number(meanLumaLin) > 0) {
      this._roomMeanLuma = Number(meanLumaLin);
    }
    // Portrait perceptual room-luminance adaptation (1:1 parity with iOS Metal: floor 0.76 prevents black faces in dark rooms!)
    const keyGain = clampVal(Math.sqrt(Math.max(this._roomMeanLuma, 0.04) / 0.28), 0.76, 1.15);
    this._portraitKeyGain = keyGain;

    // Desaturate room keyRgb 72% toward warm studio white [0.92..1.08] so bright green outdoor trees
    // in cl_rain_reading_room NEVER tint skin or white clothes green!
    let kR = 1.0; let kG = 0.985; let kB = 0.965;
    if (Array.isArray(keyRgb) && keyRgb.length >= 3) {
      const r0 = Number(keyRgb[0]) || 1.0;
      const g0 = Number(keyRgb[1]) || 1.0;
      const b0 = Number(keyRgb[2]) || 1.0;
      const mean = Math.max(0.35, (r0 + g0 + b0) / 3.0);
      kR = clampVal(1.0 * 0.72 + (r0 / mean) * 0.28, 0.92, 1.08);
      kG = clampVal(0.985 * 0.72 + (g0 / mean) * 0.28, 0.92, 1.08);
      kB = clampVal(0.965 * 0.72 + (b0 / mean) * 0.28, 0.92, 1.08);
    }
    if (this._keyLight) {
      this._keyLight.color.setRGB(kR, kG, kB);
      if (Array.isArray(keyDir) && keyDir.length >= 3) {
        const kx = (Number(keyDir[0]) || 0.2) * 0.45 + 0.26;
        const ky = clampVal((Number(keyDir[1]) || 0.6) * 0.55 + 0.34, 0.42, 0.78);
        const kz = Math.max(0.58, Math.abs(Number(keyDir[2]) || 0.7) * 0.62 + 0.36);
        this._keyDirUnit.set(kx, ky, kz).normalize();
        this._keyLight.position.set(kx * 3.5, ky * 3.5, kz * 3.5);
        if (this._fillLight) this._fillLight.position.set(-kx * 3.0, 1.4, 2.8);
        if (this._rimLight) this._rimLight.position.set(-kx * 1.8, 2.4, -3.0);
      }
      this._keyLight.intensity = 2.10 * keyGain * this._envDim;
    }
    if (this._ambientLight) this._ambientLight.intensity = 0.92 * keyGain * this._envDim;
    if (this._hemiLight) this._hemiLight.intensity = 1.05 * keyGain * this._envDim;
    if (this._fillLight) this._fillLight.intensity = 1.05 * keyGain * this._envDim;
    if (this._rimLight) this._rimLight.intensity = 0.65 * keyGain * this._envDim;

    if (roomChanged || floorChanged || boundsChanged) {
      let anyMoved = false;
      for (const inst of this._instances) {
        const saved = roomChanged && inst.roomPlacements && inst.roomPlacements[this._roomId];
        let nx; let ny; let nz; let nYaw = inst.yawDeg; let nScale = inst.scale;
        if (saved && Array.isArray(saved.pos) && saved.pos.length >= 3) {
          nx = clampVal(Number(saved.pos[0]) || 0, this._roomBounds.minX, this._roomBounds.maxX);
          ny = clampVal(Number.isFinite(Number(saved.pos[1])) ? Number(saved.pos[1]) : this._roomFloorY, this._roomBounds.minY, this._roomBounds.maxY);
          nz = clampVal(Number(saved.pos[2]) || -1.78, this._roomBounds.minZ, this._roomBounds.maxZ);
          if (Number.isFinite(Number(saved.yawDeg))) nYaw = Number(saved.yawDeg);
          if (Number.isFinite(Number(saved.scale))) nScale = clampVal(Number(saved.scale), 0.45, 1.85);
        } else {
          nx = clampVal(inst.pos[0], this._roomBounds.minX, this._roomBounds.maxX);
          // On switching to an unvisited room, ground feet cleanly on the new room's floorY (never leak a lifted Y from another room!)
          const yOff = (!roomChanged && Number.isFinite(Number(inst.yOffsetFromFloor))) ? Number(inst.yOffsetFromFloor) : 0;
          ny = clampVal(this._roomFloorY + yOff, this._roomBounds.minY, this._roomBounds.maxY);
          nz = clampVal(inst.pos[2], this._roomBounds.minZ, this._roomBounds.maxZ);
        }
        if (
          Math.abs(nx - inst.pos[0]) > 1e-4
          || Math.abs(ny - inst.pos[1]) > 1e-4
          || Math.abs(nz - inst.pos[2]) > 1e-4
          || Math.abs(nYaw - inst.yawDeg) > 1e-3
          || Math.abs(nScale - inst.scale) > 1e-3
        ) {
          inst.pos[0] = +nx.toFixed(3);
          inst.pos[1] = +ny.toFixed(3);
          inst.pos[2] = +nz.toFixed(3);
          inst.yawDeg = +nYaw.toFixed(1);
          inst.scale = +nScale.toFixed(2);
          inst.yOffsetFromFloor = +(inst.pos[1] - this._roomFloorY).toFixed(3);
          this._syncInstanceTransform(inst);
          anyMoved = true;
        }
      }
      if (anyMoved) {
        this._persistState();
        this._emitChange();
      }
    }
  }

  setRoomShellComfortOffset(vec3) {
    if (!vec3) return;
    this._roomShellOffset.set(Number(vec3.x) || 0, Number(vec3.y) || 0, Number(vec3.z) || 0);
    if (this._avatarRootGroup) {
      this._avatarRootGroup.position.copy(this._roomShellOffset);
    }
    if (this._shadowGroup) {
      this._shadowGroup.position.copy(this._roomShellOffset);
    }
  }

  computeNextAvatarSlot() {
    const idx = this._instances.length;
    const base = DEFAULT_AVATAR_SLOTS[idx % DEFAULT_AVATAR_SLOTS.length];
    // Avoid colliding with an already occupied slot
    let candX = base.x;
    let candZ = base.z;
    for (let attempt = 0; attempt < DEFAULT_AVATAR_SLOTS.length; attempt++) {
      const slot = DEFAULT_AVATAR_SLOTS[(idx + attempt) % DEFAULT_AVATAR_SLOTS.length];
      const occupied = this._instances.some((inst) => Math.hypot(inst.pos[0] - slot.x, inst.pos[2] - slot.z) < 0.45);
      if (!occupied) {
        candX = slot.x;
        candZ = slot.z;
        return {
          pos: [
            +clampVal(candX, this._roomBounds.minX, this._roomBounds.maxX).toFixed(3),
            +this._roomFloorY.toFixed(3),
            +clampVal(candZ, this._roomBounds.minZ, this._roomBounds.maxZ).toFixed(3),
          ],
          yawDeg: slot.yawDeg,
        };
      }
    }
    return {
      pos: [
        +clampVal(candX, this._roomBounds.minX, this._roomBounds.maxX).toFixed(3),
        +this._roomFloorY.toFixed(3),
        +clampVal(candZ, this._roomBounds.minZ, this._roomBounds.maxZ).toFixed(3),
      ],
      yawDeg: base.yawDeg,
    };
  }

  async _loadGlbTemplate(entry) {
    const id = entry.id;
    const hit = this._templateCache.get(id);
    if (hit?.gltf) return hit;
    if (hit?.loadingPromise) return hit.loadingPromise;

    const url = entry.localBlobUrl || this._resolveUrl(entry.glb);
    const rec = { gltf: null, caps: null, loadingPromise: null };
    rec.loadingPromise = loadGltfRuntime().then(({ GLTFLoader, cloneSkinnedObject }) => {
      if (!this._loader) this._loader = new GLTFLoader();
      this._cloneSkinnedObject = cloneSkinnedObject;
      return new Promise((resolve, reject) => {
        this._loader.load(
          url,
          (gltf) => {
            const norm = normalizeLoadedGltfRoot(gltf.scene);
            const caps = inspectLoadedModelCapabilities(norm.wrapper, gltf.animations);
            rec.gltf = { scene: norm.wrapper, animations: gltf.animations || [], heightM: norm.heightM };
            rec.caps = caps;
            rec.loadingPromise = null;
            const cur = this._catalog.get(id);
            if (cur) {
              cur.heightM = norm.heightM;
              cur.rigged = Boolean(cur.rigged || caps.rigged);
              cur.hasExpressions = Boolean(cur.hasExpressions || caps.hasExpressions);
              cur.hasLipSync = Boolean(cur.hasLipSync || caps.hasLipSync);
              cur.triangles = caps.triangles || cur.triangles;
              if (caps.clipNames.length > 0 && cur.isLocalCustom) {
                cur.animations = [...new Set([...caps.clipNames, 'static'])];
                cur.defaultAnimation = caps.clipNames[0];
              }
            }
            resolve(rec);
          },
          undefined,
          (err) => {
            this._templateCache.delete(id);
            reject(err);
          }
        );
      });
    });
    this._templateCache.set(id, rec);
    return rec.loadingPromise;
  }

  async importLocalGlbFile(file) {
    if (!file) throw new Error('请选择有效的 Blender 导出 .glb 模型文件');
    if (this._externalGpuManaged) {
      throw new Error('iOS 原生 Metal 模式需通过 prepare_avatar.py 转为 .smav 资产后入库使用；本地 .glb 实时导入仅支持 Web 端预览');
    }
    const name = String(file.name || 'custom_avatar.glb');
    const isGlb = /\.glb$/i.test(name);
    const isGltf = /\.gltf$/i.test(name);
    if (!isGlb && !isGltf) {
      throw new Error('请选择有效的 Blender 导出 .glb / .gltf 模型文件');
    }
    // Validate magic header BEFORE registering into catalog to avoid zombie entries on corrupt files
    if (typeof file.slice === 'function' && typeof file.arrayBuffer === 'function') {
      if (isGlb) {
        if ((file.size || 0) < 20) {
          throw new Error('GLB 文件已损坏或为空（缺少 glTF 2.0 二进制头）');
        }
        const hdr = new DataView(await file.slice(0, 12).arrayBuffer());
        const magic = hdr.getUint32(0, true);
        const ver = hdr.getUint32(4, true);
        if (magic !== 0x46546c67 || ver !== 2) {
          throw new Error('无效的 GLB 文件：文件头不是标准 glTF 2.0 二进制格式');
        }
      } else {
        const headText = await file.slice(0, 4096).text();
        if (!headText.trim().startsWith('{')) {
          throw new Error('无效的 glTF 文件：缺少有效 JSON 结构');
        }
      }
    }
    const blobUrl = URL.createObjectURL(file);
    const slug = name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]+/g, '_').slice(0, 32) || 'custom';
    const avatarId = `local_${slug}_${Date.now().toString(36)}`;
    const entry = {
      id: avatarId,
      version: 'local',
      label: `本地模型 · ${name.replace(/\.[^.]+$/, '')}`,
      description: '用户从本机导入的 Blender GLB 数字人模型',
      kind: 'custom',
      rigged: false,
      hasExpressions: false,
      hasLipSync: false,
      isLocalCustom: true,
      localBlobUrl: blobUrl,
      glb: blobUrl,
      smav: '',
      heightM: 1.68,
      animations: ['static'],
      expressions: ['neutral'],
      defaultAnimation: 'static',
      defaultExpression: 'neutral',
    };
    this._catalog.set(avatarId, entry);
    try {
      await this._loadGlbTemplate(entry);
    } catch (err) {
      this._catalog.delete(avatarId);
      this._templateCache.delete(avatarId);
      try { URL.revokeObjectURL(blobUrl); } catch (_) {}
      throw new Error(`本地模型解析失败：${err?.message || '请确认该文件为有效 Blender glTF 2.0 (.glb)'}`);
    }
    this._emitChange();
    return this.addAvatar(avatarId);
  }

  async addAvatar(avatarId, opts = {}) {
    if (this._instances.length >= MAX_SCENE_AVATARS) {
      throw new Error(`单场景最多同时添加 ${MAX_SCENE_AVATARS} 个数字人`);
    }
    const entry = this._catalog.get(String(avatarId || ''));
    if (!entry) {
      throw new Error(`未找到数字人资产: ${avatarId}`);
    }
    const slot = this.computeNextAvatarSlot();
    const savedRoom = (opts.roomPlacements && typeof opts.roomPlacements === 'object')
      ? opts.roomPlacements[this._roomId]
      : null;
    const rawPos = (savedRoom && Array.isArray(savedRoom.pos) && savedRoom.pos.length >= 3)
      ? savedRoom.pos
      : (Array.isArray(opts.pos) && opts.pos.length >= 3 ? opts.pos : null);
    const pos = rawPos
      ? [
          +clampVal(Number(rawPos[0]) || 0, this._roomBounds.minX, this._roomBounds.maxX).toFixed(3),
          +clampVal(Number.isFinite(Number(rawPos[1])) ? Number(rawPos[1]) : this._roomFloorY, this._roomBounds.minY, this._roomBounds.maxY).toFixed(3),
          +clampVal(Number(rawPos[2]) || -1.78, this._roomBounds.minZ, this._roomBounds.maxZ).toFixed(3),
        ]
      : slot.pos;
    const yawDeg = Number.isFinite(Number(savedRoom?.yawDeg))
      ? Number(savedRoom.yawDeg)
      : (Number.isFinite(Number(opts.yawDeg)) ? Number(opts.yawDeg) : slot.yawDeg);
    const scale = clampVal(Number(savedRoom?.scale ?? opts.scale) || 1.0, 0.45, 1.85);
    const instanceId = opts.instanceId ? String(opts.instanceId) : `av_${this._nextSeq++}`;
    const seqMatch = /^av_(\d+)$/.exec(instanceId);
    if (seqMatch) {
      this._nextSeq = Math.max(this._nextSeq, Number(seqMatch[1]) + 1);
    }
    const sameCount = this._instances.filter((x) => x.avatarId === entry.id).length + 1;
    const label = opts.label || (sameCount > 1 ? `${entry.label} #${sameCount}` : entry.label);
    const roomPlacements = (opts.roomPlacements && typeof opts.roomPlacements === 'object')
      ? JSON.parse(JSON.stringify(opts.roomPlacements))
      : {};
    // Seed initial room placement so moving this avatar in another room and returning never leaks coordinates back!
    if (this._roomId && !roomPlacements[this._roomId]) {
      roomPlacements[this._roomId] = {
        pos: [...pos],
        yawDeg,
        scale,
      };
    }

    const inst = {
      instanceId,
      avatarId: entry.id,
      label,
      pos: [...pos],
      yOffsetFromFloor: +(pos[1] - this._roomFloorY).toFixed(3),
      yawDeg,
      scale,
      roomPlacements,
      visible: opts.visible !== false,
      animation: String(opts.animation || entry.defaultAnimation || (entry.rigged ? 'idle' : 'static')),
      expression: String(opts.expression || entry.defaultExpression || 'neutral'),
      speaking: false,
      speechText: '',
      rigged: Boolean(entry.rigged),
      hasExpressions: Boolean(entry.hasExpressions),
      hasLipSync: Boolean(entry.hasLipSync),
      heightM: Number(entry.heightM) || 1.68,
      loaded: this._externalGpuManaged, // Native Metal loads independently via setSceneAvatars
      loadError: '',
      // Three.js WebGL2 runtime handles
      rootGroup: null,
      modelObj: null,
      shadowMesh: null,
      mixer: null,
      actions: new Map(),
      activeActionName: '',
      morphMeshes: [],
      blinkNextAt: 2.0 + Math.random() * 2.5,
      blinkVal: 0,
      exprWeights: {},
      _morphSettled: false,
      _lastMorphExpr: String(opts.expression || entry.defaultExpression || 'neutral'),
    };

    this._instances.push(inst);
    this._selectedInstanceId = instanceId;
    if (!opts.skipPersist) {
      this._persistState();
    }
    if (!opts.skipEmit) {
      this._emitChange();
    }

    if (!this._externalGpuManaged && this._avatarRootGroup) {
      await this._attachWebglInstance(inst, entry);
    }
    return this._serializeInstance(inst);
  }

  async _attachWebglInstance(inst, entry) {
    try {
      const tpl = await this._loadGlbTemplate(entry);
      // Verify instance wasn't removed or handed off to Native GPU while loading
      if (!this._instances.includes(inst) || this._externalGpuManaged) return;
      const cloned = this._cloneSkinnedObject ? this._cloneSkinnedObject(tpl.gltf.scene) : tpl.gltf.scene.clone(true);
      const group = new THREE.Group();
      group.name = `AvatarInstance_${inst.instanceId}`;
      group.add(cloned);

      // Ensure proper PBR material settings & collect morph target meshes
      const morphMeshes = [];
      cloned.traverse((obj) => {
        if (obj.isMesh) {
          obj.frustumCulled = false;
          if (obj.morphTargetDictionary && obj.morphTargetInfluences) {
            obj._morphEntries = Object.entries(obj.morphTargetDictionary);
            morphMeshes.push(obj);
          }
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const mat of mats) {
            if (!mat) continue;
            this._patchAvatarMaterial(mat);
          }
        }
      });

      inst.rootGroup = group;
      inst.modelObj = cloned;
      inst.morphMeshes = morphMeshes;
      inst.heightM = tpl.gltf.heightM || inst.heightM;
      inst.rigged = Boolean(entry.rigged || tpl.caps?.rigged);
      inst.hasExpressions = Boolean(entry.hasExpressions || tpl.caps?.hasExpressions);
      inst.hasLipSync = Boolean(entry.hasLipSync || tpl.caps?.hasLipSync);

      // Set up AnimationMixer & clips
      if (tpl.gltf.animations && tpl.gltf.animations.length > 0) {
        inst.mixer = new THREE.AnimationMixer(cloned);
        for (const clip of tpl.gltf.animations) {
          const action = inst.mixer.clipAction(clip);
          action.setLoop(THREE.LoopRepeat, Infinity);
          inst.actions.set(clip.name.toLowerCase(), action);
        }
        this._applyInstanceAnimation(inst, inst.animation, true);
      }

      // Grounded contact shadow disc in worldScene
      if (this._shadowGroup) {
        const smat = createContactShadowMaterial();
        const smesh = new THREE.Mesh(this._shadowGeo, smat);
        smesh.name = `AvatarShadow_${inst.instanceId}`;
        smesh.renderOrder = 2;
        this._shadowGroup.add(smesh);
        inst.shadowMesh = smesh;
      }

      this._avatarRootGroup.add(group);
      inst.loaded = true;
      inst.loadError = '';
      this._syncInstanceTransform(inst);
      this._emitChange();
    } catch (err) {
      inst.loaded = false;
      inst.loadError = String(err?.message || err || '加载失败');
      this._emitChange();
    }
  }

  _syncInstanceTransform(inst) {
    if (!inst) return;
    if (inst.rootGroup) {
      inst.rootGroup.position.set(inst.pos[0], inst.pos[1], inst.pos[2]);
      inst.rootGroup.rotation.set(0, THREE.MathUtils.degToRad(inst.yawDeg), 0);
      inst.rootGroup.scale.setScalar(inst.scale);
      inst.rootGroup.visible = Boolean(inst.visible);
    }
    if (inst.shadowMesh) {
      // Keep contact shadow anchored on the room floor & fade smoothly as avatar rises above floorY
      const liftH = Math.max(0, inst.pos[1] - this._roomFloorY);
      inst.shadowMesh.position.set(inst.pos[0], this._roomFloorY + 0.008, inst.pos[2]);
      const rad = 0.72 * inst.scale * (1.0 + Math.min(0.45, liftH * 0.25));
      inst.shadowMesh.scale.set(rad, 1, rad);
      const shadowAlpha = 0.42 * Math.exp(-liftH * 1.4);
      if (inst.shadowMesh.material?.uniforms?.uAlpha) {
        inst.shadowMesh.material.uniforms.uAlpha.value = shadowAlpha;
      }
      inst.shadowMesh.visible = Boolean(inst.visible) && shadowAlpha > 0.015;
    }
  }

  _applyInstanceAnimation(inst, animName, immediate = false) {
    if (!inst?.mixer || inst.actions.size === 0) return;
    const key = String(animName || 'idle').toLowerCase();
    if (key === 'static') {
      for (const act of inst.actions.values()) {
        act.stop();
      }
      inst.activeActionName = 'static';
      return;
    }
    const targetAction = inst.actions.get(key) || inst.actions.values().next().value;
    if (!targetAction) return;
    if (inst.activeActionName === key && targetAction.isRunning()) return;
    const prevAction = inst.actions.get(inst.activeActionName);
    targetAction.reset();
    targetAction.setEffectiveTimeScale(1.0);
    targetAction.setEffectiveWeight(1.0);
    targetAction.play();
    if (prevAction && prevAction !== targetAction && !immediate) {
      prevAction.crossFadeTo(targetAction, 0.28, false);
    } else {
      for (const [k, act] of inst.actions.entries()) {
        if (act !== targetAction) act.stop();
      }
    }
    inst.activeActionName = key;
  }

  updateAvatar(instanceId, patch = {}, { persist = true } = {}) {
    const inst = this._instances.find((x) => x.instanceId === String(instanceId || ''));
    if (!inst) return null;
    let transformTouched = false;
    if (Array.isArray(patch.pos) && patch.pos.length >= 3) {
      inst.pos[0] = +clampVal(Number(patch.pos[0]) || 0, this._roomBounds.minX, this._roomBounds.maxX).toFixed(3);
      const rawY = Number(patch.pos[1]);
      inst.pos[1] = +clampVal(Number.isFinite(rawY) ? rawY : this._roomFloorY, this._roomBounds.minY, this._roomBounds.maxY).toFixed(3);
      inst.pos[2] = +clampVal(Number(patch.pos[2]) || -1.78, this._roomBounds.minZ, this._roomBounds.maxZ).toFixed(3);
      transformTouched = true;
    }
    if (patch.x !== undefined) {
      inst.pos[0] = +clampVal(Number(patch.x) || 0, this._roomBounds.minX, this._roomBounds.maxX).toFixed(3);
      transformTouched = true;
    }
    if (patch.y !== undefined) {
      const rawY = Number(patch.y);
      inst.pos[1] = +clampVal(Number.isFinite(rawY) ? rawY : this._roomFloorY, this._roomBounds.minY, this._roomBounds.maxY).toFixed(3);
      transformTouched = true;
    }
    if (patch.z !== undefined) {
      inst.pos[2] = +clampVal(Number(patch.z) || -1.78, this._roomBounds.minZ, this._roomBounds.maxZ).toFixed(3);
      transformTouched = true;
    }
    if (patch.yawDeg !== undefined) {
      let y = Number(patch.yawDeg) || 0;
      while (y > 180) y -= 360;
      while (y < -180) y += 360;
      inst.yawDeg = +y.toFixed(1);
      transformTouched = true;
    }
    if (patch.scale !== undefined) {
      inst.scale = +clampVal(Number(patch.scale) || 1.0, 0.45, 1.85).toFixed(2);
      transformTouched = true;
    }
    if (transformTouched) {
      inst.yOffsetFromFloor = +(inst.pos[1] - this._roomFloorY).toFixed(3);
      if (!inst.roomPlacements || typeof inst.roomPlacements !== 'object') {
        inst.roomPlacements = {};
      }
      if (this._roomId) {
        inst.roomPlacements[this._roomId] = {
          pos: [...inst.pos],
          yawDeg: inst.yawDeg,
          scale: inst.scale,
        };
      }
    }
    if (patch.visible !== undefined) {
      inst.visible = Boolean(patch.visible);
    }
    if (patch.animation !== undefined) {
      inst.animation = String(patch.animation || 'idle');
      inst._preSpeechAnim = '';
      this._applyInstanceAnimation(inst, inst.animation, false);
    }
    if (patch.expression !== undefined) {
      inst.expression = String(patch.expression || 'neutral');
      inst._morphSettled = false;
    }
    this._syncInstanceTransform(inst);
    if (persist) {
      this._persistState();
    }
    this._emitChange();
    return this._serializeInstance(inst);
  }

  flushPersist() {
    this._persistState();
  }

  resetAvatarPlacement(instanceId) {
    const idx = this._instances.findIndex((x) => x.instanceId === String(instanceId || ''));
    if (idx < 0) return null;
    const inst = this._instances[idx];
    const base = DEFAULT_AVATAR_SLOTS[idx % DEFAULT_AVATAR_SLOTS.length];
    const slotPos = [
      +clampVal(base.x, this._roomBounds.minX, this._roomBounds.maxX).toFixed(3),
      +this._roomFloorY.toFixed(3),
      +clampVal(base.z, this._roomBounds.minZ, this._roomBounds.maxZ).toFixed(3),
    ];
    if (inst.roomPlacements && this._roomId) {
      delete inst.roomPlacements[this._roomId];
    }
    return this.updateAvatar(inst.instanceId, {
      pos: slotPos,
      yawDeg: base.yawDeg,
      scale: 1.0,
    });
  }

  selectAvatar(instanceId) {
    const hit = this._instances.find((x) => x.instanceId === String(instanceId || ''));
    this._selectedInstanceId = hit ? hit.instanceId : (this._instances[0]?.instanceId || null);
    this._emitChange();
    return this._selectedInstanceId;
  }

  removeAvatar(instanceId, { skipPersist = false, skipEmit = false } = {}) {
    const idx = this._instances.findIndex((x) => x.instanceId === String(instanceId || ''));
    if (idx < 0) return false;
    const [inst] = this._instances.splice(idx, 1);
    if (this._speechDriver.instanceId === inst.instanceId) {
      this._speechDriver.stop();
    }
    if (inst.mixer) inst.mixer.stopAllAction();
    if (inst.rootGroup && this._avatarRootGroup) {
      this._avatarRootGroup.remove(inst.rootGroup);
    }
    if (inst.shadowMesh && this._shadowGroup) {
      this._shadowGroup.remove(inst.shadowMesh);
      inst.shadowMesh.material?.dispose?.();
    }
    if (this._selectedInstanceId === inst.instanceId) {
      this._selectedInstanceId = this._instances[0]?.instanceId || null;
    }
    if (!skipPersist) {
      this._persistState();
    }
    if (!skipEmit) {
      this._emitChange();
    }
    return true;
  }

  clearAvatars() {
    while (this._instances.length > 0) {
      this.removeAvatar(this._instances[0].instanceId);
    }
  }

  speakAvatar(instanceId, text, opts = {}) {
    const inst = this._instances.find((x) => x.instanceId === String(instanceId || ''));
    if (!inst) return false;
    // Automatically switch rigged avatar to expressive `talk` gesture while speaking if idle,
    // and remember `_preSpeechAnim` so it returns cleanly to `idle` once speech finishes!
    if (inst.rigged && inst.animation === 'idle') {
      inst._preSpeechAnim = 'idle';
      inst.animation = 'talk';
      this._applyInstanceAnimation(inst, 'talk', false);
    }
    const phrase = String(text || DEMO_SPEECH_PHRASES[0]).trim();
    return this._speechDriver.speak(inst.instanceId, phrase, opts);
  }

  stopSpeech() {
    this._speechDriver.stop();
  }

  handleNativeSpeechState(ev) {
    return this._speechDriver.notifyNativeSpeechState(ev);
  }

  hasVisibleAvatars(isSbs = false) {
    if (isSbs && !this._showAvatarsInVr) return false;
    return this._instances.some((inst) => inst.visible);
  }

  syncViewerFillLight(camera) {
    if (!camera || !this._fillLight) return;
    // Viewer-hemisphere soft studio fill & rim (exact 1:1 parity with iOS Metal L_fill / L_rim):
    // guarantees avatars placed anywhere in 360 deg (including 180 deg behind room center) stay warmly lit!
    const fwd = this._camFwdScratch.set(0, 0, -1).applyQuaternion(camera.quaternion);
    const vx = -fwd.x;
    const vy = -fwd.y;
    const vz = -fwd.z;
    const hLen = Math.hypot(vx, vz);
    const rx = hLen > 1e-4 ? (vz / hLen) : 1.0;
    const rz = hLen > 1e-4 ? (-vx / hLen) : 0.0;
    const fx = -rx * 0.34 + vx * 0.88;
    const fy = 0.32 + clampVal(vy * 0.25, -0.15, 0.25);
    const fz = -rz * 0.34 + vz * 0.88;
    const fLen = Math.hypot(fx, fy, fz) || 1.0;
    this._fillLight.position.set((fx / fLen) * 3.5, (fy / fLen) * 3.5, (fz / fLen) * 3.5);
    const keyDotV = this._keyDirUnit.x * vx + this._keyDirUnit.y * vy + this._keyDirUnit.z * vz;
    const tBack = clampVal((0.15 - keyDotV) / 0.70, 0.0, 1.0);
    const sBack = tBack * tBack * (3.0 - 2.0 * tBack);
    const backlitBoost = 1.0 + sBack * 0.72;
    this._fillLight.intensity = 1.05 * this._portraitKeyGain * this._envDim * backlitBoost;
    if (this._rimLight) {
      const rmx = -rx * 0.35 - vx * 0.78;
      const rmy = 0.62;
      const rmz = -rz * 0.35 - vz * 0.78;
      const rmLen = Math.hypot(rmx, rmy, rmz) || 1.0;
      this._rimLight.position.set((rmx / rmLen) * 3.5, (rmy / rmLen) * 3.5, (rmz / rmLen) * 3.5);
    }
  }

  /**
   * Per-frame animation, expression, blink, and lip-sync update (WebGL2 + iOS speech sync).
   */
  tick(dtSec, nowSec, { isSbs = false, suppressForBullet3dgs = false, camera = null } = {}) {
    if (this._externalGpuManaged) {
      if (this._avatarRootGroup && this._avatarRootGroup.visible) this._avatarRootGroup.visible = false;
      if (this._shadowGroup && this._shadowGroup.visible) this._shadowGroup.visible = false;
      if (!this._speechDriver.active) return;
      const dtExt = clampVal(Number(dtSec) || 1 / 60, 0.001, 0.08);
      const nowMsExt = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      const speechSnapExt = this._speechDriver.evaluate(dtExt, nowMsExt);
      if (this._onSpeechSync && speechSnapExt.active && (nowMsExt - this._lastSpeechSyncMs >= 33)) {
        this._lastSpeechSyncMs = nowMsExt;
        this._onSpeechSync({
          active: true,
          instanceId: speechSnapExt.instanceId,
          progress: +speechSnapExt.progress.toFixed(3),
          weights: speechSnapExt.weights,
        });
      }
      return;
    }
    if (camera) {
      this.syncViewerFillLight(camera);
    }
    const dt = clampVal(Number(dtSec) || 1 / 60, 0.001, 0.08);
    const nowMs = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const speechSnap = this._speechDriver.evaluate(dt, nowMs);

    const groupVisible = !this._externalGpuManaged && !suppressForBullet3dgs && (!isSbs || this._showAvatarsInVr);
    if (this._avatarRootGroup) this._avatarRootGroup.visible = groupVisible;
    if (this._shadowGroup) this._shadowGroup.visible = groupVisible;

    for (const inst of this._instances) {
      if (!inst.visible) continue;
      if (inst.mixer && inst.activeActionName !== 'static') {
        inst.mixer.update(dt);
      }

      // Evaluate automatic blink + expression preset + live speech visemes
      if (inst.morphMeshes.length > 0) {
        // Automatic natural blink every 2.8..5.2 seconds
        const prevBlink = inst.blinkVal;
        if (nowSec >= inst.blinkNextAt) {
          const blinkPhase = (nowSec - inst.blinkNextAt) / 0.16;
          if (blinkPhase <= 1.0) {
            inst.blinkVal = Math.sin(blinkPhase * Math.PI);
          } else {
            inst.blinkVal = 0;
            inst.blinkNextAt = nowSec + 2.8 + ((inst.instanceId.charCodeAt(inst.instanceId.length - 1) % 7) * 0.35);
          }
        } else {
          inst.blinkVal = 0;
        }

        const isSpeakingThis = speechSnap.active && speechSnap.instanceId === inst.instanceId;
        if (inst.blinkVal > 1e-4 || prevBlink > 1e-4 || isSpeakingThis || inst._lastMorphExpr !== inst.expression) {
          inst._morphSettled = false;
          inst._lastMorphExpr = inst.expression;
        }
        if (inst._morphSettled) continue;

        const exprPreset = AVATAR_EXPRESSION_PRESETS[inst.expression] || AVATAR_EXPRESSION_PRESETS.neutral;
        const smoothAlpha = 1.0 - Math.exp(-dt * 14.0);
        let maxResidual = 0;

        for (const mesh of inst.morphMeshes) {
          const dict = mesh.morphTargetDictionary;
          const inf = mesh.morphTargetInfluences;
          if (!dict || !inf) continue;
          const entries = mesh._morphEntries || (mesh._morphEntries = Object.entries(dict));
          for (let ei = 0; ei < entries.length; ei++) {
            const mName = entries[ei][0];
            const mIdx = entries[ei][1];
            let tgt = Number(exprPreset[mName]) || 0;
            if (mName === 'eyeBlinkLeft' || mName === 'eyeBlinkRight') {
              tgt = Math.max(tgt, inst.blinkVal);
            }
            if (isSpeakingThis && speechSnap.weights[mName] !== undefined) {
              // Speech visemes smoothly override/combine with mouth expression
              if (mName.startsWith('viseme_') || mName === 'jawOpen' || mName === 'mouthFunnel' || mName === 'mouthPucker') {
                tgt = Math.max(tgt * 0.25, speechSnap.weights[mName]);
              } else {
                tgt = Math.min(1.0, tgt + speechSnap.weights[mName] * 0.5);
              }
            }
            const clampedTgt = clampVal(tgt, 0, 1);
            const prev = inf[mIdx] || 0;
            const diff = clampedTgt - prev;
            const nextVal = Math.abs(diff) < 1e-4 ? clampedTgt : (prev + diff * smoothAlpha);
            inf[mIdx] = nextVal;
            const rem = Math.abs(clampedTgt - nextVal);
            if (rem > maxResidual) maxResidual = rem;
          }
        }
        if (maxResidual < 1e-4 && !isSpeakingThis && inst.blinkVal === 0) {
          inst._morphSettled = true;
        }
      }
    }
  }

  _serializeInstance(inst) {
    const entry = this._catalog.get(inst.avatarId);
    const activeMorphs = {};
    if (inst.morphMeshes?.[0]?.morphTargetDictionary && inst.morphMeshes?.[0]?.morphTargetInfluences) {
      const dict = inst.morphMeshes[0].morphTargetDictionary;
      const inf = inst.morphMeshes[0].morphTargetInfluences;
      for (const [k, idx] of Object.entries(dict)) {
        const v = +(inf[idx] || 0).toFixed(3);
        if (v > 0.001) activeMorphs[k] = v;
      }
    }
    return {
      instanceId: inst.instanceId,
      avatarId: inst.avatarId,
      label: inst.label,
      pos: [...inst.pos],
      yawDeg: inst.yawDeg,
      scale: inst.scale,
      visible: inst.visible,
      animation: inst.animation,
      expression: inst.expression,
      speaking: inst.speaking,
      speechText: inst.speechText,
      rigged: inst.rigged,
      hasExpressions: inst.hasExpressions,
      hasLipSync: inst.hasLipSync,
      heightM: inst.heightM,
      loaded: inst.loaded,
      loadError: inst.loadError,
      smav: entry?.smav || '',
      glb: entry?.glb || '',
      textures: Array.isArray(entry?.textures) ? [...entry.textures] : [],
      version: entry?.version || this._manifestRev,
      activeMorphs,
    };
  }

  getStateSnapshot() {
    return {
      manifestRev: this._manifestRev,
      showAvatarsInVr: this._showAvatarsInVr,
      selectedInstanceId: this._selectedInstanceId,
      catalog: this.getCatalog(),
      instances: this._instances.map((i) => this._serializeInstance(i)),
      speech: {
        active: this._speechDriver.active,
        instanceId: this._speechDriver.instanceId,
        text: this._speechDriver.text,
      },
    };
  }

  getNativeSyncPayload() {
    return {
      showInVr: this._showAvatarsInVr,
      manifestRev: this._manifestRev,
      avatars: this._instances.map((inst) => {
        const entry = this._catalog.get(inst.avatarId);
        return {
          instanceId: inst.instanceId,
          avatarId: inst.avatarId,
          smav: entry?.smav || '',
          version: entry?.version || this._manifestRev,
          pos: [inst.pos[0], inst.pos[1], inst.pos[2]],
          yawDeg: inst.yawDeg,
          scale: inst.scale,
          visible: inst.visible,
          animation: inst.animation,
          expression: inst.expression,
          speaking: inst.speaking,
        };
      }),
    };
  }

  exportPersistableState() {
    const saveable = this._instances
      .filter((inst) => !this._catalog.get(inst.avatarId)?.isLocalCustom)
      .map((inst) => ({
        instanceId: inst.instanceId,
        avatarId: inst.avatarId,
        label: inst.label,
        pos: [inst.pos[0], inst.pos[1], inst.pos[2]],
        yawDeg: inst.yawDeg,
        scale: inst.scale,
        roomPlacements: inst.roomPlacements ? JSON.parse(JSON.stringify(inst.roomPlacements)) : {},
        visible: Boolean(inst.visible),
        animation: inst.animation,
        expression: inst.expression,
      }));
    return {
      v: 1,
      ts: this._lastPersistTs || Date.now(),
      showAvatarsInVr: Boolean(this._showAvatarsInVr),
      instances: saveable,
    };
  }

  _persistState() {
    if (!this._suppressSyncTs) {
      this._lastPersistTs = Date.now();
    }
    const payload = this.exportPersistableState();
    const serialized = JSON.stringify(payload);
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.setItem(AVATAR_STORAGE_KEY, serialized);
      } catch (_) {}
    }
    try {
      window.__QIYU_NATIVE__?.savePref?.(AVATAR_STORAGE_KEY, serialized);
    } catch (_) {}
    if (!this._suppressSyncTs && this._onLocalPersist) {
      try {
        this._onLocalPersist(payload);
      } catch (_) {}
    }
  }

  async applySyncedState(remoteAvatars, { force = false } = {}) {
    if (!remoteAvatars || typeof remoteAvatars !== 'object') {
      return { applied: false, changed: false };
    }
    const remoteTs = Number(remoteAvatars.ts) || 0;
    if (!force && (remoteTs <= 0 || remoteTs <= this._lastPersistTs)) {
      return { applied: false, changed: false };
    }
    const rawList = Array.isArray(remoteAvatars.instances)
      ? remoteAvatars.instances.slice(0, MAX_SCENE_AVATARS)
      : [];

    const validTargets = [];
    const targetById = new Map();
    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object') continue;
      const instanceId = String(raw.instanceId || '').trim();
      const avatarId = String(raw.avatarId || '').trim();
      if (!instanceId || !avatarId) continue;
      if (targetById.has(instanceId)) continue;
      const normalized = {
        instanceId,
        avatarId,
        label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : '',
        pos: Array.isArray(raw.pos) && raw.pos.length >= 3 ? raw.pos : null,
        yawDeg: Number.isFinite(Number(raw.yawDeg)) ? Number(raw.yawDeg) : null,
        scale: Number.isFinite(Number(raw.scale)) ? Number(raw.scale) : null,
        roomPlacements: (raw.roomPlacements && typeof raw.roomPlacements === 'object' && !Array.isArray(raw.roomPlacements))
          ? JSON.parse(JSON.stringify(raw.roomPlacements))
          : {},
        visible: raw.visible !== false,
        animation: typeof raw.animation === 'string' && raw.animation.trim() ? raw.animation.trim() : '',
        expression: typeof raw.expression === 'string' && raw.expression.trim() ? raw.expression.trim() : '',
      };
      targetById.set(instanceId, normalized);
      validTargets.push(normalized);
    }

    let changed = false;
    this._suppressSyncTs = true;
    this._applyingSyncedState = true;
    try {
      if (typeof remoteAvatars.showAvatarsInVr === 'boolean' && remoteAvatars.showAvatarsInVr !== this._showAvatarsInVr) {
        this._showAvatarsInVr = remoteAvatars.showAvatarsInVr;
        changed = true;
      }

      // 1. Remove any non-custom instance that is no longer present (or switched avatarId)
      const toRemove = this._instances.filter((inst) => {
        if (this._catalog.get(inst.avatarId)?.isLocalCustom) return false;
        const target = targetById.get(inst.instanceId);
        return !target || target.avatarId !== inst.avatarId;
      });
      for (const inst of toRemove) {
        this.removeAvatar(inst.instanceId, { skipPersist: true, skipEmit: true });
        changed = true;
      }

      // 2. Update existing instances IN PLACE (zero GLB reload flicker) or add new ones
      for (const item of validTargets) {
        const existing = this._instances.find(
          (x) => x.instanceId === item.instanceId && x.avatarId === item.avatarId
        );
        if (existing) {
          const savedRoom = (item.roomPlacements && this._roomId && item.roomPlacements[this._roomId])
            ? item.roomPlacements[this._roomId]
            : null;
          const rawPos = (savedRoom && Array.isArray(savedRoom.pos) && savedRoom.pos.length >= 3)
            ? savedRoom.pos
            : item.pos;
          const nx = rawPos
            ? +clampVal(Number(rawPos[0]) || 0, this._roomBounds.minX, this._roomBounds.maxX).toFixed(3)
            : existing.pos[0];
          const ny = rawPos
            ? +clampVal(Number.isFinite(Number(rawPos[1])) ? Number(rawPos[1]) : this._roomFloorY, this._roomBounds.minY, this._roomBounds.maxY).toFixed(3)
            : existing.pos[1];
          const nz = rawPos
            ? +clampVal(Number(rawPos[2]) || -1.78, this._roomBounds.minZ, this._roomBounds.maxZ).toFixed(3)
            : existing.pos[2];

          let nYaw = Number.isFinite(Number(savedRoom?.yawDeg))
            ? Number(savedRoom.yawDeg)
            : (item.yawDeg !== null ? item.yawDeg : existing.yawDeg);
          while (nYaw > 180) nYaw -= 360;
          while (nYaw < -180) nYaw += 360;
          nYaw = +nYaw.toFixed(1);

          const nScale = +clampVal(
            Number.isFinite(Number(savedRoom?.scale))
              ? Number(savedRoom.scale)
              : (item.scale !== null ? item.scale : existing.scale),
            0.45,
            1.85
          ).toFixed(2);
          const nVis = Boolean(item.visible);
          const nAnim = item.animation || existing.animation;
          const nExpr = item.expression || existing.expression;
          const nLabel = item.label || existing.label;

          const prevRoomSig = JSON.stringify(existing.roomPlacements || {});
          const nextRoomSig = JSON.stringify(item.roomPlacements || {});
          const instChanged = (
            Math.abs(nx - existing.pos[0]) > 1e-4 ||
            Math.abs(ny - existing.pos[1]) > 1e-4 ||
            Math.abs(nz - existing.pos[2]) > 1e-4 ||
            Math.abs(nYaw - existing.yawDeg) > 1e-3 ||
            Math.abs(nScale - existing.scale) > 1e-3 ||
            nVis !== existing.visible ||
            nAnim !== existing.animation ||
            nExpr !== existing.expression ||
            nLabel !== existing.label ||
            prevRoomSig !== nextRoomSig
          );

          if (instChanged) {
            existing.pos[0] = nx;
            existing.pos[1] = ny;
            existing.pos[2] = nz;
            existing.yOffsetFromFloor = +(ny - this._roomFloorY).toFixed(3);
            existing.yawDeg = nYaw;
            existing.scale = nScale;
            existing.roomPlacements = item.roomPlacements;
            existing.visible = nVis;
            existing.label = nLabel;
            if (nAnim !== existing.animation) {
              existing.animation = nAnim;
              existing._preSpeechAnim = '';
              this._applyInstanceAnimation(existing, existing.animation, false);
            }
            existing.expression = nExpr;
            this._syncInstanceTransform(existing);
            changed = true;
          }
        } else if (this._catalog.has(item.avatarId) && this._instances.length < MAX_SCENE_AVATARS) {
          await this.addAvatar(item.avatarId, {
            instanceId: item.instanceId,
            pos: item.pos,
            yawDeg: item.yawDeg,
            scale: item.scale,
            roomPlacements: item.roomPlacements,
            visible: item.visible,
            animation: item.animation || undefined,
            expression: item.expression || undefined,
            label: item.label || undefined,
            skipPersist: true,
            skipEmit: true,
          });
          changed = true;
        }
      }

      if (remoteTs > 0) {
        this._lastPersistTs = Math.max(this._lastPersistTs, remoteTs);
      }
      this._persistState();
    } finally {
      this._suppressSyncTs = false;
      this._applyingSyncedState = false;
    }

    if (changed) {
      this._emitChange();
    }
    return { applied: true, changed };
  }

  async restorePersistedState() {
    if (typeof window === 'undefined' || !window.localStorage) return;
    this._suppressSyncTs = true;
    try {
      const raw = window.localStorage.getItem(AVATAR_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const savedTs = Number(parsed?.ts) || 0;
      if (savedTs > 0) {
        this._lastPersistTs = savedTs;
      } else if (Array.isArray(parsed?.instances) && parsed.instances.length > 0) {
        this._lastPersistTs = 1;
      }
      if (typeof parsed?.showAvatarsInVr === 'boolean') {
        this._showAvatarsInVr = parsed.showAvatarsInVr;
      }
      if (Array.isArray(parsed?.instances)) {
        for (const item of parsed.instances.slice(0, MAX_SCENE_AVATARS)) {
          if (item?.avatarId && this._catalog.has(item.avatarId)) {
            await this.addAvatar(item.avatarId, {
              instanceId: item.instanceId || undefined,
              pos: item.pos,
              yawDeg: item.yawDeg,
              scale: item.scale,
              roomPlacements: item.roomPlacements || {},
              visible: item.visible,
              animation: item.animation,
              expression: item.expression,
              label: item.label,
              skipPersist: true,
            });
          }
        }
      }
    } catch (_) {
    } finally {
      this._suppressSyncTs = false;
    }
  }

  _emitChange() {
    if (this._onChange) {
      try {
        this._onChange(this.getStateSnapshot());
      } catch (_) {}
    }
  }

  dispose() {
    this._speechDriver.stop({ silent: true });
    this.clearAvatars();
    this._shadowGeo.dispose();
  }
}
