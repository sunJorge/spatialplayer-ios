import * as THREE from 'three';
import { PHOTO_QUAD_VERT, PHOTO_COVERAGE_DIAG_FRAG } from './photoCompositeShader.js';

/**
 * Diagnostic helper for `bench:photo`: measures raw 3DGS alpha coverage from `_rtScene`
 * prior to Pass-2 border extension, splitting counts between outer border and inner 90% region.
 */
export function measureSceneRawCoverage(pr, marginFrac = 0.05) {
  const w = pr._sceneWidth || pr._heroWidth;
  const h = pr._sceneHeight || pr._heroHeight;
  if (!pr._rtScene || w <= 0 || h <= 0) return null;

  if (!pr._rtDiag || pr._rtDiag.width !== w || pr._rtDiag.height !== h) {
    if (pr._rtDiag) pr._rtDiag.dispose();
    pr._rtDiag = new THREE.WebGLRenderTarget(w, h, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false
    });
  }
  if (!pr._diagMat) {
    pr._diagMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: PHOTO_QUAD_VERT,
      fragmentShader: PHOTO_COVERAGE_DIAG_FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      uniforms: {
        uSceneLinearTex: { value: pr._rtScene.texture },
        uSceneSize: { value: pr._uSceneSize }
      }
    });
    pr._diagScene = new THREE.Scene();
    const m = new THREE.Mesh(pr._fsQuadGeo, pr._diagMat);
    m.frustumCulled = false;
    pr._diagScene.add(m);
  }
  pr._diagMat.uniforms.uSceneLinearTex.value = pr._rtScene.texture;

  const r = pr.renderer;
  const prevTarget = r.getRenderTarget();
  r.setRenderTarget(pr._rtDiag);
  r.render(pr._diagScene, pr._orthoCam);
  const buf = new Uint8Array(w * h * 4);
  r.readRenderTargetPixels(pr._rtDiag, 0, 0, w, h, buf);
  r.setRenderTarget(prevTarget);

  const marginX = Math.round(w * marginFrac);
  const marginY = Math.round(h * marginFrac);
  let uncapturedTotalPx = 0;
  let uncapturedBorderPx = 0;
  let uncapturedInteriorPx = 0;
  let extendedBlendBorderPx = 0;
  let minInteriorAlphaU8 = 255;

  for (let glY = 0; glY < h; glY++) {
    const y = h - 1 - glY;
    const inY = y >= marginY && y < h - marginY;
    const rowOff = glY * w * 4;
    for (let x = 0; x < w; x++) {
      const aU8 = buf[rowOff + x * 4];
      const isInterior = inY && x >= marginX && x < w - marginX;
      if (isInterior && aU8 < minInteriorAlphaU8) minInteriorAlphaU8 = aU8;
      if (aU8 < 128) {
        uncapturedTotalPx++;
        if (isInterior) uncapturedInteriorPx++;
        else uncapturedBorderPx++;
      } else if (!isInterior && aU8 < 255) {
        extendedBlendBorderPx++;
      }
    }
  }

  return {
    width: w,
    height: h,
    marginFrac,
    marginX,
    marginY,
    uncapturedTotalPx,
    uncapturedBorderPx,
    uncapturedInteriorPx,
    extendedBlendBorderPx,
    totalBorderFilledPx: uncapturedBorderPx + extendedBlendBorderPx,
    minInteriorAlpha: Number((minInteriorAlphaU8 / 255.0).toFixed(4))
  };
}
