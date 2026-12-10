/**
 * Subtle 3D Recessed Virtual Box / Diorama Frame Overlay (`client/src/scene/virtualBoxOverlay.js`).
 *
 * Renders a lightweight translucent inner box receding behind the Kooima glass window plane (`P_win`):
 * - Front rim pinned at `d = 0` on the physical screen edges (`0 px` shift on head movement).
 * - Four soft gradient receding inner walls + subtle corner depth ribs extending behind the glass,
 *   dramatically reinforcing the fishtank VR / tabletop diorama "looking into a box" cue.
 * - Drawn in world space using the exact eye `view` & `projection` (works in Mono, Anaglyph, SBS, Top-Bottom).
 */

const BOX_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aLocalPos;
layout(location = 1) in vec4 aColor;
uniform mat4 uView;
uniform mat4 uProj;
uniform vec3 uWinCenter;
uniform vec3 uRight;
uniform vec3 uUp;
uniform vec3 uBack;
uniform vec3 uScale;
out vec4 vColor;
void main() {
  vec3 p = aLocalPos * uScale;
  vec3 world = uWinCenter + p.x * uRight + p.y * uUp + p.z * uBack;
  vColor = aColor;
  gl_Position = uProj * uView * vec4(world, 1.0);
}
`;

const BOX_FS = `#version 300 es
precision mediump float;
in vec4 vColor;
out vec4 fragColor;
void main() {
  fragColor = vec4(vColor.rgb * vColor.a, vColor.a);
}
`;

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const msg = gl.getShaderInfoLog(sh) || "VirtualBoxOverlay shader compile error";
    gl.deleteShader(sh);
    throw new Error(msg);
  }
  return sh;
}

function createProgram(gl, vsSrc, fsSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const msg = gl.getProgramInfoLog(prog) || "VirtualBoxOverlay link error";
    gl.deleteProgram(prog);
    throw new Error(msg);
  }
  return prog;
}

export class VirtualBoxOverlay {
  constructor(gl) {
    this.gl = gl;
    this._disposed = false;
    this._prog = createProgram(gl, BOX_VS, BOX_FS);
    this._uView = gl.getUniformLocation(this._prog, "uView");
    this._uProj = gl.getUniformLocation(this._prog, "uProj");
    this._uWinCenter = gl.getUniformLocation(this._prog, "uWinCenter");
    this._uRight = gl.getUniformLocation(this._prog, "uRight");
    this._uUp = gl.getUniformLocation(this._prog, "uUp");
    this._uBack = gl.getUniformLocation(this._prog, "uBack");
    this._uScale = gl.getUniformLocation(this._prog, "uScale");

    this._wallVao = null;
    this._wallVbo = null;
    this._wallVertCount = 0;
    this._lineVao = null;
    this._lineVbo = null;
    this._lineVertCount = 0;

    this._buildGeometry();
  }

  _buildGeometry() {
    const gl = this.gl;
    // Normalized box coordinates:
    //   x in [-1, +1] -> scaled by halfWinW
    //   y in [-1, +1] -> scaled by halfWinH
    //   z in [0, -1]  -> scaled by boxDepth (0 = glass window plane, -1 = recessed back)
    const wallVerts = [];
    const pushQuad = (p0, c0, p1, c1, p2, c2, p3, c3) => {
      const pts = [
        [p0, c0], [p1, c1], [p2, c2],
        [p0, c0], [p2, c2], [p3, c3],
      ];
      for (const [p, c] of pts) {
        wallVerts.push(p[0], p[1], p[2], c[0], c[1], c[2], c[3]);
      }
    };

    // Subtle dark slate inner box walls fading from glass rim (alpha 0.26) -> back (alpha 0.0)
    const frontC = [0.05, 0.08, 0.13, 0.26];
    const midC = [0.07, 0.11, 0.17, 0.10];
    const backC = [0.05, 0.08, 0.13, 0.0];
    const e = 0.996;
    const zMid = -0.35;
    const zBack = -1.0;

    // Left inner wall (x = -e)
    pushQuad([-e, -e, 0], frontC, [-e, -e, zMid], midC, [-e, e, zMid], midC, [-e, e, 0], frontC);
    pushQuad([-e, -e, zMid], midC, [-e, -e, zBack], backC, [-e, e, zBack], backC, [-e, e, zMid], midC);
    // Right inner wall (x = +e)
    pushQuad([e, -e, 0], frontC, [e, e, 0], frontC, [e, e, zMid], midC, [e, -e, zMid], midC);
    pushQuad([e, -e, zMid], midC, [e, e, zMid], midC, [e, e, zBack], backC, [e, -e, zBack], backC);
    // Top inner wall (y = +e)
    pushQuad([-e, e, 0], frontC, [-e, e, zMid], midC, [e, e, zMid], midC, [e, e, 0], frontC);
    pushQuad([-e, e, zMid], midC, [-e, e, zBack], backC, [e, e, zBack], backC, [e, e, zMid], midC);
    // Bottom inner wall (y = -e)
    pushQuad([-e, -e, 0], frontC, [e, -e, 0], frontC, [e, -e, zMid], midC, [-e, -e, zMid], midC);
    pushQuad([-e, -e, zMid], midC, [e, -e, zMid], midC, [e, -e, zBack], backC, [-e, -e, zBack], backC);

    const wallArr = new Float32Array(wallVerts);
    this._wallVertCount = wallArr.length / 7;
    this._wallVao = gl.createVertexArray();
    this._wallVbo = gl.createBuffer();
    gl.bindVertexArray(this._wallVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._wallVbo);
    gl.bufferData(gl.ARRAY_BUFFER, wallArr, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
    gl.bindVertexArray(null);

    // Clean recessed architectural wireframe: glass bezel + corner ribs + 3 depth rings
    const lineVerts = [];
    const pushSeg = (a, ca, b, cb) => {
      lineVerts.push(a[0], a[1], a[2], ca[0], ca[1], ca[2], ca[3]);
      lineVerts.push(b[0], b[1], b[2], cb[0], cb[1], cb[2], cb[3]);
    };
    const pushRect = (z, col) => {
      pushSeg([-e, -e, z], col, [e, -e, z], col);
      pushSeg([e, -e, z], col, [e, e, z], col);
      pushSeg([e, e, z], col, [-e, e, z], col);
      pushSeg([-e, e, z], col, [-e, -e, z], col);
    };

    // Front glass bezel (pinned on screen edge, subtle cool cyan-white)
    pushRect(0.0, [0.72, 0.88, 1.0, 0.34]);
    // Recessed depth rings (strong perspective cues inside the box!)
    pushRect(-0.22, [0.58, 0.78, 0.96, 0.22]);
    pushRect(-0.55, [0.52, 0.72, 0.92, 0.13]);
    pushRect(-0.92, [0.45, 0.65, 0.85, 0.06]);

    // 4 corner receding ribs from glass plane to box back
    const ribF = [0.72, 0.88, 1.0, 0.36];
    const ribB = [0.45, 0.65, 0.85, 0.04];
    for (const [cx, cy] of [[-e, -e], [e, -e], [e, e], [-e, e]]) {
      pushSeg([cx, cy, 0.0], ribF, [cx, cy, zBack], ribB);
    }

    // Subtle mid-wall guide lines (left/right horizon + top/bottom centerline)
    const tickF = [0.62, 0.80, 0.96, 0.16];
    const tickB = [0.45, 0.65, 0.85, 0.02];
    for (const [mx, my] of [[-e, 0], [e, 0], [0, -e], [0, e]]) {
      pushSeg([mx, my, 0.0], tickF, [mx, my, zBack], tickB);
    }

    const lineArr = new Float32Array(lineVerts);
    this._lineVertCount = lineArr.length / 7;
    this._lineVao = gl.createVertexArray();
    this._lineVbo = gl.createBuffer();
    gl.bindVertexArray(this._lineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._lineVbo);
    gl.bufferData(gl.ARRAY_BUFFER, lineArr, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
    gl.bindVertexArray(null);
  }

  /**
   * Draws the virtual box frame anchored to `boxSpec` inside the active framebuffer/viewport.
   * `boxSpec = { center: [x,y,z], right: [x,y,z], up: [x,y,z], back: [x,y,z], halfW, halfH, depth }`
   */
  draw(camera, viewport, boxSpec, { depthTest = true } = {}) {
    if (this._disposed || !camera || !viewport || !boxSpec) return;
    const gl = this.gl;
    const halfW = Number(boxSpec.halfW);
    const halfH = Number(boxSpec.halfH);
    const depth = Number(boxSpec.depth);
    if (!(halfW > 1e-4) || !(halfH > 1e-4) || !(depth > 1e-4)) return;

    gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
    gl.disable(gl.CULL_FACE);
    if (depthTest) {
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
    } else {
      gl.disable(gl.DEPTH_TEST);
    }
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(this._prog);
    gl.uniformMatrix4fv(this._uView, false, camera.view);
    gl.uniformMatrix4fv(this._uProj, false, camera.projection);
    gl.uniform3fv(this._uWinCenter, boxSpec.center);
    gl.uniform3fv(this._uRight, boxSpec.right);
    gl.uniform3fv(this._uUp, boxSpec.up);
    gl.uniform3fv(this._uBack, boxSpec.back);
    gl.uniform3f(this._uScale, halfW, halfH, depth);

    // 1. Soft translucent recessed walls
    gl.bindVertexArray(this._wallVao);
    gl.drawArrays(gl.TRIANGLES, 0, this._wallVertCount);

    // 2. Crisp glass bezel & receding corner/depth ribs
    gl.bindVertexArray(this._lineVao);
    gl.drawArrays(gl.LINES, 0, this._lineVertCount);

    gl.bindVertexArray(null);
    gl.depthMask(true);
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const gl = this.gl;
    if (this._wallVao) gl.deleteVertexArray(this._wallVao);
    if (this._wallVbo) gl.deleteBuffer(this._wallVbo);
    if (this._lineVao) gl.deleteVertexArray(this._lineVao);
    if (this._lineVbo) gl.deleteBuffer(this._lineVbo);
    if (this._prog) gl.deleteProgram(this._prog);
  }
}
