import * as THREE from 'three';
import {
  FULLSCREEN_QUAD_VERT,
  CELL_DEPTH_PREPASS_FRAG,
  LAYER_MESH_VERT,
  LAYER_MESH_FRAG
} from './layerMeshShaders.js';
import { FAR_FILL_COMPOSITE_FRAG } from './farFillShader.js';

export const CAM_NEAR = 0.15;
export const CAM_FAR = 60.0;

const BLIT_COMPOSITE_FRAG = /* glsl */ `
precision highp float;
precision highp int;
uniform sampler2D uCompTex;
uniform ivec2 uSceneSize;
uniform vec4 uOutputViewport;
out vec4 fragColor;
void main() {
  vec2 localFrag = gl_FragCoord.xy - uOutputViewport.xy;
  if (ivec2(uOutputViewport.zw) == uSceneSize) {
    ivec2 p = clamp(ivec2(localFrag), ivec2(0), uSceneSize - 1);
    fragColor = vec4(texelFetch(uCompTex, p, 0).rgb, 1.0);
  } else {
    vec2 uv = clamp(localFrag / max(uOutputViewport.zw, vec2(1.0)), vec2(0.0), vec2(1.0));
    fragColor = vec4(texture(uCompTex, uv).rgb, 1.0);
  }
}
`;

export function createCompositeTarget(w, h) {
  return new THREE.WebGLRenderTarget(w, h, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false
  });
}

export function rectToVec4(arr, targetVec4) {
  targetVec4.set(arr[0], arr[1], arr[2], arr[3]);
  return targetVec4;
}

export function createCellDepthTarget(cols, rows, hasFloatRt) {
  return new THREE.WebGLRenderTarget(cols, rows, {
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    format: THREE.RGBAFormat,
    type: hasFloatRt ? THREE.FloatType : THREE.HalfFloatType,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false
  });
}

export function createSceneTarget(w, h) {
  const depthTex = new THREE.DepthTexture(w, h, THREE.FloatType);
  depthTex.format = THREE.DepthFormat;
  depthTex.minFilter = THREE.NearestFilter;
  depthTex.magFilter = THREE.NearestFilter;
  depthTex.generateMipmaps = false;

  return new THREE.WebGLRenderTarget(w, h, {
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    depthBuffer: true,
    stencilBuffer: false,
    depthTexture: depthTex,
    generateMipmaps: false
  });
}

export function createCellInstancedGeometry() {
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0]), 3)
  );
  geo.setIndex([0, 1, 2, 2, 1, 3]);
  geo.instanceCount = 1;
  return geo;
}

export function configurePinholeProjection(camera, w, h, fx, fy, cx, cy) {
  const near = CAM_NEAR;
  const far = CAM_FAR;
  camera.fov = (2.0 * Math.atan((h * 0.5) / fy) * 180.0) / Math.PI;
  camera.aspect = w / h;
  camera.near = near;
  camera.far = far;

  const m00 = (2.0 * fx) / w;
  const m11 = (2.0 * fy) / h;
  const m02 = 1.0 - (2.0 * (cx + 0.5)) / w;
  const m12 = (2.0 * (cy + 0.5)) / h - 1.0;
  const m22 = -(far + near) / (far - near);
  const m23 = (-2.0 * far * near) / (far - near);

  camera.projectionMatrix.set(
    m00, 0.0, m02, 0.0,
    0.0, m11, m12, 0.0,
    0.0, 0.0, m22, m23,
    0.0, 0.0, -1.0, 0.0
  );
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
}

export function createLayerMeshPipeline(meshStep, cliffThreshold) {
  const u = {
    atlasSize: new THREE.Vector2(1, 1),
    heroSize: new THREE.Vector2(1, 1),
    gridSize: new THREE.Vector2(1, 1),
    intrinsics: new THREE.Vector4(1000, 1000, 0.5, 0.5),
    primaryColorRect: new THREE.Vector4(0, 0, 1, 1),
    primaryDepthRect: new THREE.Vector4(0, 0, 1, 1),
    v1ColorRect: new THREE.Vector4(0, 0, 1, 1),
    v1DepthRect: new THREE.Vector4(0, 0, 1, 1),
    olColorRect: new THREE.Vector4(0, 0, 1, 1),
    olDepthRect: new THREE.Vector4(0, 0, 1, 1),
    invNearFar: new THREE.Vector2(1.0 / 0.92, 1.0 / 8.5),
    depthCodeRange: new THREE.Vector3(80.0, 860.0, 72.0),
    primaryOrigin: new THREE.Vector3(0, 0, 0),
    olOrigin: new THREE.Vector3(0, 0, 0),
    sceneSize: new THREE.Vector2(1, 1),
    outputViewport: new THREE.Vector4(0, 0, 1, 1),
    camNearFar: new THREE.Vector2(CAM_NEAR, CAM_FAR)
  };

  const fsQuadGeo = new THREE.BufferGeometry();
  fsQuadGeo.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]), 3)
  );
  fsQuadGeo.setIndex([0, 1, 2, 2, 1, 3]);
  const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const prepassMat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: FULLSCREEN_QUAD_VERT,
    fragmentShader: CELL_DEPTH_PREPASS_FRAG,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    uniforms: {
      uAtlasTex: { value: null },
      uAtlasSize: { value: u.atlasSize },
      uHeroSize: { value: u.heroSize },
      uGridSize: { value: u.gridSize },
      uMeshStep: { value: meshStep },
      uPrimaryColorRect: { value: u.primaryColorRect },
      uPrimaryDepthRect: { value: u.primaryDepthRect },
      uV1ColorRect: { value: u.v1ColorRect },
      uV1DepthRect: { value: u.v1DepthRect },
      uOlColorRect: { value: u.olColorRect },
      uOlDepthRect: { value: u.olDepthRect },
      uInvNearFar: { value: u.invNearFar },
      uDepthCodeRange: { value: u.depthCodeRange },
      uCliffThreshold: { value: cliffThreshold },
      uVideoStudioDecode: { value: 0 },
      uLegacyFullRangeDepth: { value: 0 }
    }
  });
  const prepassScene = new THREE.Scene();
  const prepassMesh = new THREE.Mesh(fsQuadGeo, prepassMat);
  prepassMesh.frustumCulled = false;
  prepassScene.add(prepassMesh);

  const mainMeshGeo = createCellInstancedGeometry();
  const olMeshGeo = createCellInstancedGeometry();

  const makeLayerMat = (isOcclusion, originVec) =>
    new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: LAYER_MESH_VERT,
      fragmentShader: LAYER_MESH_FRAG,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: true,
      blending: THREE.NoBlending,
      uniforms: {
        uCellTex: { value: null },
        uAtlasTex: { value: null },
        uAtlasSize: { value: u.atlasSize },
        uGridSize: { value: u.gridSize },
        uHeroSize: { value: u.heroSize },
        uMeshStep: { value: meshStep },
        uIntrinsics: { value: u.intrinsics },
        uSourceOrigin: { value: originVec },
        uCliffThreshold: { value: cliffThreshold },
        uPrimaryColorRect: { value: u.primaryColorRect },
        uV1ColorRect: { value: u.v1ColorRect },
        uOlColorRect: { value: u.olColorRect },
        uOlDepthRect: { value: u.olDepthRect },
        uInvNearFar: { value: u.invNearFar },
        uOccInvalidCutoff: { value: 72.0 },
        uIsOcclusion: { value: isOcclusion ? 1 : 0 },
        uVideoStudioDecode: { value: 0 },
        uLegacyFullRangeDepth: { value: 0 },
        uDebugViewMode: { value: 0 }
      }
    });

  const mainMeshMat = makeLayerMat(false, u.primaryOrigin);
  const olMeshMat = makeLayerMat(true, u.olOrigin);

  const scene = new THREE.Scene();
  const mainMesh = new THREE.Mesh(mainMeshGeo, mainMeshMat);
  mainMesh.frustumCulled = false;
  mainMesh.renderOrder = 0;

  const occlusionMesh = new THREE.Mesh(olMeshGeo, olMeshMat);
  occlusionMesh.frustumCulled = false;
  occlusionMesh.renderOrder = 1;

  scene.add(mainMesh);
  scene.add(occlusionMesh);

  const camera = new THREE.PerspectiveCamera(45, 16 / 9, CAM_NEAR, CAM_FAR);
  camera.matrixAutoUpdate = false;

  const compositeMat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: FULLSCREEN_QUAD_VERT,
    fragmentShader: FAR_FILL_COMPOSITE_FRAG,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    uniforms: {
      uSceneColorTex: { value: null },
      uSceneDepthTex: { value: null },
      uSceneSize: { value: u.sceneSize },
      uOutputViewport: { value: u.outputViewport },
      uCamNearFar: { value: u.camNearFar },
      uCliffThreshold: { value: cliffThreshold },
      uBypassFill: { value: 0 }
    }
  });
  const compositeScene = new THREE.Scene();
  const compMesh = new THREE.Mesh(fsQuadGeo, compositeMat);
  compMesh.frustumCulled = false;
  compositeScene.add(compMesh);

  const blitMat = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: FULLSCREEN_QUAD_VERT,
    fragmentShader: BLIT_COMPOSITE_FRAG,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    uniforms: {
      uCompTex: { value: null },
      uSceneSize: { value: u.sceneSize },
      uOutputViewport: { value: u.outputViewport }
    }
  });
  const blitScene = new THREE.Scene();
  const blitMesh = new THREE.Mesh(fsQuadGeo, blitMat);
  blitMesh.frustumCulled = false;
  blitScene.add(blitMesh);

  return {
    u,
    fsQuadGeo,
    orthoCam,
    prepassMat,
    prepassScene,
    mainMeshGeo,
    olMeshGeo,
    mainMeshMat,
    olMeshMat,
    scene,
    mainMesh,
    occlusionMesh,
    camera,
    compositeMat,
    compositeScene,
    blitMat,
    blitScene
  };
}
