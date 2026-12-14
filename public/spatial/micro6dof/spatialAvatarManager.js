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
  rev: '20261214-v2350',
  avatars: [
    {
      id: 'lan_static',
      version: '20261214-v2350',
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

    // REQUIREMENT: Enter VR mode -> display added digital humans by default!
    this._showAvatarsInVr = true;
    this._roomFloorY = -1.8;
    this._roomBounds = { minX: -2.4, maxX: 2.4, minZ: -3.2, maxZ: 2.2 };
    this._roomShellOffset = new THREE.Vector3(0, 0, 0);
    this._envDim = 1.0;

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

    // Set up studio-balanced portrait PBR lighting inside avatarScene so faces & outfits are
    // warmly and naturally lit (never dark backlit silhouettes even when standing in front of bright windows!)
    if (this._avatarScene) {
      this._avatarRootGroup = new THREE.Group();
      this._avatarRootGroup.name = 'SpatialAvatarsRoot';
      this._avatarScene.add(this._avatarRootGroup);

      this._ambientLight = new THREE.AmbientLight(0xfff9f4, 0.85);
      this._hemiLight = new THREE.HemisphereLight(0xfbfcff, 0x9c8e82, 1.35);
      // Warm front-3/4 portrait key light (viewer side +Z) so facial details & clothing shine clearly
      this._keyLight = new THREE.DirectionalLight(0xfff6ec, 1.65);
      this._keyLight.position.set(1.6, 2.8, 3.2);
      // Soft side/window rim light matching room exterior direction
      this._fillLight = new THREE.DirectionalLight(0xdcebff, 0.95);
      this._fillLight.position.set(-1.8, 2.0, -2.4);
      this._avatarScene.add(this._ambientLight, this._hemiLight, this._keyLight, this._fillLight);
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

  setExternalGpuManaged(flag) {
    const next = Boolean(flag);
    if (this._externalGpuManaged === next) return;
    this._externalGpuManaged = next;
    if (this._avatarRootGroup) this._avatarRootGroup.visible = !next;
    if (this._shadowGroup) this._shadowGroup.visible = !next;
  }

  isExternalGpuManaged() {
    return this._externalGpuManaged;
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

  setShowAvatarsInVr(enabled) {
    const next = Boolean(enabled);
    if (this._showAvatarsInVr === next) return next;
    this._showAvatarsInVr = next;
    this._persistState();
    this._emitChange();
    return next;
  }

  setRoomContext({ floorY = -1.8, bounds = null, keyDir = null, keyRgb = null, envDim = 1.0 } = {}) {
    const nextFloor = Number.isFinite(Number(floorY)) ? Number(floorY) : -1.8;
    const floorChanged = Math.abs(nextFloor - this._roomFloorY) > 1e-4;
    this._roomFloorY = nextFloor;
    const prevBounds = this._roomBounds;
    let boundsChanged = false;
    if (bounds && typeof bounds === 'object') {
      const margin = 0.28;
      const nextBounds = {
        minX: Number.isFinite(bounds.minX) ? bounds.minX + margin : -2.4,
        maxX: Number.isFinite(bounds.maxX) ? bounds.maxX - margin : 2.4,
        minZ: Number.isFinite(bounds.minZ) ? bounds.minZ + margin : -3.2,
        maxZ: Number.isFinite(bounds.maxZ) ? bounds.maxZ - margin : 2.2,
      };
      boundsChanged = Math.abs(nextBounds.minX - prevBounds.minX) > 1e-4
        || Math.abs(nextBounds.maxX - prevBounds.maxX) > 1e-4
        || Math.abs(nextBounds.minZ - prevBounds.minZ) > 1e-4
        || Math.abs(nextBounds.maxZ - prevBounds.maxZ) > 1e-4;
      this._roomBounds = nextBounds;
    }
    this._envDim = clampVal(Number(envDim) || 1.0, 0.25, 1.2);
    // Keep front-facing portrait key light in front of viewer (+Z) so avatars standing in front of
    // sunlit windows receive natural interior bounce illumination instead of backlit darkness!
    if (this._fillLight && Array.isArray(keyDir) && keyDir.length >= 3) {
      this._fillLight.position.set(keyDir[0] * 3.5, Math.max(1.6, keyDir[1] * 3.5), keyDir[2] * 3.5);
    }
    if (this._keyLight && Array.isArray(keyRgb) && keyRgb.length >= 3) {
      this._keyLight.color.setRGB(clampVal(keyRgb[0], 0.78, 1.12), clampVal(keyRgb[1], 0.78, 1.12), clampVal(keyRgb[2], 0.78, 1.12));
    }
    if (this._ambientLight) this._ambientLight.intensity = 0.85 * this._envDim;
    if (this._hemiLight) this._hemiLight.intensity = 1.35 * this._envDim;
    if (this._keyLight) this._keyLight.intensity = 1.65 * this._envDim;
    if (this._fillLight) this._fillLight.intensity = 0.95 * this._envDim;

    if (floorChanged || boundsChanged) {
      let anyMoved = false;
      for (const inst of this._instances) {
        const nx = clampVal(inst.pos[0], this._roomBounds.minX, this._roomBounds.maxX);
        const ny = this._roomFloorY;
        const nz = clampVal(inst.pos[2], this._roomBounds.minZ, this._roomBounds.maxZ);
        if (Math.abs(nx - inst.pos[0]) > 1e-4 || Math.abs(ny - inst.pos[1]) > 1e-4 || Math.abs(nz - inst.pos[2]) > 1e-4) {
          inst.pos[0] = +nx.toFixed(3);
          inst.pos[1] = +ny.toFixed(3);
          inst.pos[2] = +nz.toFixed(3);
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
    const pos = Array.isArray(opts.pos) && opts.pos.length >= 3
      ? [
          clampVal(Number(opts.pos[0]) || 0, this._roomBounds.minX, this._roomBounds.maxX),
          this._roomFloorY,
          clampVal(Number(opts.pos[2]) || -1.78, this._roomBounds.minZ, this._roomBounds.maxZ),
        ]
      : slot.pos;
    const yawDeg = Number.isFinite(Number(opts.yawDeg)) ? Number(opts.yawDeg) : slot.yawDeg;
    const scale = clampVal(Number(opts.scale) || 1.0, 0.45, 1.85);
    const instanceId = opts.instanceId ? String(opts.instanceId) : `av_${this._nextSeq++}`;
    const sameCount = this._instances.filter((x) => x.avatarId === entry.id).length + 1;
    const label = opts.label || (sameCount > 1 ? `${entry.label} #${sameCount}` : entry.label);

    const inst = {
      instanceId,
      avatarId: entry.id,
      label,
      pos: [...pos],
      yawDeg,
      scale,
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
    };

    this._instances.push(inst);
    this._selectedInstanceId = instanceId;
    this._persistState();
    this._emitChange();

    if (!this._externalGpuManaged && this._avatarRootGroup) {
      await this._attachWebglInstance(inst, entry);
    }
    return this._serializeInstance(inst);
  }

  async _attachWebglInstance(inst, entry) {
    try {
      const tpl = await this._loadGlbTemplate(entry);
      // Verify instance wasn't removed while loading
      if (!this._instances.includes(inst)) return;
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
            morphMeshes.push(obj);
          }
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const mat of mats) {
            if (!mat) continue;
            if (mat.map) mat.map.colorSpace = THREE.SRGBColorSpace;
            mat.needsUpdate = true;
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
      inst.shadowMesh.position.set(inst.pos[0], inst.pos[1] + 0.008, inst.pos[2]);
      const rad = 0.72 * inst.scale;
      inst.shadowMesh.scale.set(rad, 1, rad);
      inst.shadowMesh.visible = Boolean(inst.visible);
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

  updateAvatar(instanceId, patch = {}) {
    const inst = this._instances.find((x) => x.instanceId === String(instanceId || ''));
    if (!inst) return null;
    if (Array.isArray(patch.pos) && patch.pos.length >= 3) {
      inst.pos[0] = +clampVal(Number(patch.pos[0]) || 0, this._roomBounds.minX, this._roomBounds.maxX).toFixed(3);
      inst.pos[1] = +this._roomFloorY.toFixed(3);
      inst.pos[2] = +clampVal(Number(patch.pos[2]) || -1.78, this._roomBounds.minZ, this._roomBounds.maxZ).toFixed(3);
    }
    if (patch.x !== undefined) inst.pos[0] = +clampVal(Number(patch.x) || 0, this._roomBounds.minX, this._roomBounds.maxX).toFixed(3);
    if (patch.z !== undefined) inst.pos[2] = +clampVal(Number(patch.z) || -1.78, this._roomBounds.minZ, this._roomBounds.maxZ).toFixed(3);
    if (patch.yawDeg !== undefined) {
      let y = Number(patch.yawDeg) || 0;
      while (y > 180) y -= 360;
      while (y < -180) y += 360;
      inst.yawDeg = +y.toFixed(1);
    }
    if (patch.scale !== undefined) {
      inst.scale = +clampVal(Number(patch.scale) || 1.0, 0.45, 1.85).toFixed(2);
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
    }
    this._syncInstanceTransform(inst);
    this._persistState();
    this._emitChange();
    return this._serializeInstance(inst);
  }

  selectAvatar(instanceId) {
    const hit = this._instances.find((x) => x.instanceId === String(instanceId || ''));
    this._selectedInstanceId = hit ? hit.instanceId : (this._instances[0]?.instanceId || null);
    this._emitChange();
    return this._selectedInstanceId;
  }

  removeAvatar(instanceId) {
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
    this._persistState();
    this._emitChange();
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

  /**
   * Per-frame animation, expression, blink, and lip-sync update (WebGL2 + iOS speech sync).
   */
  tick(dtSec, nowSec, { isSbs = false, suppressForBullet3dgs = false } = {}) {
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

        const exprPreset = AVATAR_EXPRESSION_PRESETS[inst.expression] || AVATAR_EXPRESSION_PRESETS.neutral;
        const isSpeakingThis = speechSnap.active && speechSnap.instanceId === inst.instanceId;
        const smoothAlpha = 1.0 - Math.exp(-dt * 14.0);

        for (const mesh of inst.morphMeshes) {
          const dict = mesh.morphTargetDictionary;
          const inf = mesh.morphTargetInfluences;
          if (!dict || !inf) continue;
          for (const [mName, mIdx] of Object.entries(dict)) {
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
            const prev = inf[mIdx] || 0;
            inf[mIdx] = prev + (clampVal(tgt, 0, 1) - prev) * smoothAlpha;
          }
        }
      }
    }

    // Stream live lip-sync viseme weights to iOS Metal at ~30Hz while speaking
    if (this._externalGpuManaged && this._onSpeechSync && speechSnap.active && (nowMs - this._lastSpeechSyncMs >= 33)) {
      this._lastSpeechSyncMs = nowMs;
      this._onSpeechSync({
        active: true,
        instanceId: speechSnap.instanceId,
        progress: +speechSnap.progress.toFixed(3),
        weights: speechSnap.weights,
      });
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

  _persistState() {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const saveable = this._instances
        .filter((inst) => !this._catalog.get(inst.avatarId)?.isLocalCustom)
        .map((inst) => ({
          instanceId: inst.instanceId,
          avatarId: inst.avatarId,
          label: inst.label,
          pos: inst.pos,
          yawDeg: inst.yawDeg,
          scale: inst.scale,
          visible: inst.visible,
          animation: inst.animation,
          expression: inst.expression,
        }));
      window.localStorage.setItem(
        AVATAR_STORAGE_KEY,
        JSON.stringify({
          v: 1,
          showAvatarsInVr: this._showAvatarsInVr,
          instances: saveable,
        })
      );
    } catch (_) {}
  }

  async restorePersistedState() {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      const raw = window.localStorage.getItem(AVATAR_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (typeof parsed?.showAvatarsInVr === 'boolean') {
        this._showAvatarsInVr = parsed.showAvatarsInVr;
      }
      if (Array.isArray(parsed?.instances)) {
        for (const item of parsed.instances.slice(0, MAX_SCENE_AVATARS)) {
          if (item?.avatarId && this._catalog.has(item.avatarId)) {
            await this.addAvatar(item.avatarId, {
              pos: item.pos,
              yawDeg: item.yawDeg,
              scale: item.scale,
              visible: item.visible,
              animation: item.animation,
              expression: item.expression,
              label: item.label,
            });
          }
        }
      }
    } catch (_) {}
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
