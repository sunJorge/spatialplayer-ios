/**
 * 1:1 Metric 6DoF Calibration Test Room Renderer (`client/src/scene/calibRoomRenderer.js`).
 *
 * Pure procedural WebGL2 geometry (ZERO Gaussians, 3 draw calls, ~250 triangles) designed to run at
 * locked 60 fps on mobile GPUs (e.g. OnePlus 5 Adreno 540) in BOTH Mono Off-Axis Window and VR SBS modes.
 *
 * Metric Room Specification (RH Y-up, 1 world unit = 1.000 meter):
 * - Default neutral eye:  `[0.0, 0.55, 0.0]`, looking straight along `-Z` toward `[0.0, 0.55, -0.50]`
 *   (so Mono Kooima virtual window plane sits at `z = -0.50 m` and VR SBS measures exact distances from `z = 0`).
 * - Floor (`y = 0.0 m`):  exact `0.50 m x 0.50 m` anti-aliased checkerboard with `1.0 m` major lines and
 *   `0.10 m` central Z-track ticks (moving 30 cm shifts 0.6 floor tiles).
 * - Numbered distance pillars with front faces at exact distances from origin `z = 0`:
 *     - `#1 · 0.5m` at `x = -0.24 m, z_front = -0.50 m` (amber)
 *     - `#2 · 1.0m` at `x =  0.00 m, z_front = -1.00 m` (sky-cyan hero pillar; moving forward 30 cm brings it to 0.70 m -> 1.43x larger)
 *     - `#3 · 2.0m` at `x = +0.52 m, z_front = -2.00 m` (emerald)
 *     - `#4 · 4.0m` at `x = -0.82 m, z_front = -4.00 m` (violet)
 * - `1.000 m` graduated horizontal metric ruler at `z = -1.00 m, y = 0.22 m` (`x ∈ [-0.50, +0.50] m`, 1 cm / 5 cm / 10 cm ticks).
 * - `0.500 m` graduated vertical metric ruler at `x = +0.26 m, z = -1.00 m` (`y ∈ [0.30, 0.80] m`).
 * - RGB Coordinate Axes (`+X` Red, `+Y` Green, `+Z` Blue, plus `-Z FWD` indicator) at `(-0.38, 0.03, -1.00)`.
 */

export const CALIB_ROOM_VIEW = Object.freeze({
  eye: [0.0, 0.55, 0.0],
  target: [0.0, 0.55, -0.50],
  up: "y",
  fov: 58.0,
  windowPlaneDistM: 0.50,
});

export const CALIB_ROOM_META = Object.freeze({
  id: "calib-6dof",
  title: "calib-6dof · 6DoF 1:1 米制校准房间 (60fps)",
  zh_title: "calib-6dof · 6DoF 米制校准房间",
  procedural: "calib-6dof",
  metric_scale: 1.0,
  standingClampEnabled: false,
  autoRecenterOnConvergence: false,
  windowPlaneZ: -0.50,
  view: CALIB_ROOM_VIEW,
  landmarks: Object.freeze([
    { id: 1, label: "#1 · 0.5m", x: -0.24, zFront: -0.50, distanceM: 0.50 },
    { id: 2, label: "#2 · 1.0m", x: 0.00, zFront: -1.00, distanceM: 1.00 },
    { id: 3, label: "#3 · 2.0m", x: 0.52, zFront: -2.00, distanceM: 2.00 },
    { id: 4, label: "#4 · 4.0m", x: -0.82, zFront: -4.00, distanceM: 4.00 },
  ]),
  kooimaMarkers: Object.freeze([
    { id: "win_z0", label: "WINDOW z=0 (d=0.0m)", worldPos: [0.00, 0.78, -0.50], depthBehindWindowM: 0.00, rgb: [255, 20, 217] },
    { id: "depth_05m", label: "BEHIND d=0.5m", worldPos: [-0.18, 0.78, -1.00], depthBehindWindowM: 0.50, rgb: [255, 235, 13] },
    { id: "depth_10m", label: "BEHIND d=1.0m", worldPos: [0.22, 0.78, -1.50], depthBehindWindowM: 1.00, rgb: [26, 255, 64] },
    { id: "depth_35m", label: "BEHIND d=3.5m", worldPos: [1.85, 1.65, -4.00], depthBehindWindowM: 3.50, rgb: [255, 82, 13] },
  ]),
});

const GRID_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
uniform mat4 uView;
uniform mat4 uProj;
out vec3 vWorldPos;
out vec3 vNormal;
void main() {
  vWorldPos = aPos;
  vNormal = aNormal;
  gl_Position = uProj * uView * vec4(aPos, 1.0);
}
`;

const GRID_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec3 vNormal;
out vec4 fragColor;

float gridLine(vec2 coord, float spacing, float widthPx) {
  vec2 p = coord / spacing;
  vec2 g = abs(fract(p - 0.5) - 0.5) / max(fwidth(p), vec2(1e-4));
  float d = min(g.x, g.y);
  return 1.0 - smoothstep(widthPx * 0.5, widthPx * 0.5 + 1.0, d);
}

void main() {
  vec3 n = normalize(vNormal);
  float dist = length(vWorldPos - vec3(0.0, 0.55, 0.0));
  float fog = clamp(1.0 - smoothstep(5.5, 13.5, dist), 0.18, 1.0);
  vec3 col;

  if (n.y > 0.5) {
    // Floor (y = 0): exact 0.5m x 0.5m anti-aliased checkerboard
    vec2 tile = vWorldPos.xz / 0.5;
    vec2 fw = max(fwidth(tile), vec2(1e-4));
    vec2 f = fract(tile);
    vec2 cell = floor(tile);
    float checker = mod(cell.x + cell.y, 2.0);
    // Soften high-frequency moire far away
    float aaFade = clamp(1.0 - max(fw.x, fw.y) * 1.6, 0.0, 1.0);
    float cMix = mix(0.5, checker, aaFade);
    vec3 cDark = vec3(0.115, 0.140, 0.185);
    vec3 cLight = vec3(0.205, 0.245, 0.310);
    col = mix(cDark, cLight, cMix);

    // 0.5m crisp sub-border
    float line05 = gridLine(vWorldPos.xz, 0.5, 1.2);
    col = mix(col, vec3(0.32, 0.40, 0.52), line05 * 0.55);

    // 1.0m major metric grid lines
    float line10 = gridLine(vWorldPos.xz, 1.0, 1.8);
    col = mix(col, vec3(0.24, 0.72, 0.92), line10 * 0.72);

    // Central Z ruler track (|x| <= 0.5m): subtle 10cm (0.1m) depth ticks for 30cm walk verification
    if (abs(vWorldPos.x) <= 0.50 && vWorldPos.z <= 0.5 && vWorldPos.z >= -4.5) {
      float zTick = gridLine(vec2(vWorldPos.z, 0.25), 0.1, 1.1);
      col = mix(col, vec3(0.85, 0.92, 1.0), zTick * 0.22);
    }

    // Highlighted exact distance stripes at z = -0.5, -1.0, -2.0, -4.0 m
    float d05 = abs(vWorldPos.z + 0.50);
    float d10 = abs(vWorldPos.z + 1.00);
    float d20 = abs(vWorldPos.z + 2.00);
    float d40 = abs(vWorldPos.z + 4.00);
    float fwZ = max(fwidth(vWorldPos.z), 0.002);
    float s05 = 1.0 - smoothstep(0.007, 0.007 + fwZ * 1.5, d05);
    float s10 = 1.0 - smoothstep(0.010, 0.010 + fwZ * 1.5, d10);
    float s20 = 1.0 - smoothstep(0.010, 0.010 + fwZ * 1.5, d20);
    float s40 = 1.0 - smoothstep(0.012, 0.012 + fwZ * 1.5, d40);
    col = mix(col, vec3(0.96, 0.62, 0.08), s05 * 0.90);
    col = mix(col, vec3(0.22, 0.78, 0.98), s10 * 0.95);
    col = mix(col, vec3(0.10, 0.78, 0.52), s20 * 0.90);
    col = mix(col, vec3(0.68, 0.36, 0.96), s40 * 0.90);

    // Center X = 0 sightline
    float fwX = max(fwidth(vWorldPos.x), 0.002);
    float sCenter = 1.0 - smoothstep(0.005, 0.005 + fwX * 1.5, abs(vWorldPos.x));
    col = mix(col, vec3(0.95, 0.97, 1.0), sCenter * 0.45);
  } else if (n.y < -0.5) {
    // Ceiling (y = 2.6m)
    col = vec3(0.075, 0.092, 0.125);
    float g05 = gridLine(vWorldPos.xz, 0.5, 1.0);
    float g10 = gridLine(vWorldPos.xz, 1.0, 1.4);
    col = mix(col, vec3(0.16, 0.21, 0.28), g05 * 0.45);
    col = mix(col, vec3(0.22, 0.45, 0.62), g10 * 0.55);
  } else {
    // Metric room walls (0.5m grid + 1.0m major lines + horizon line at eye height y = 0.55m)
    vec2 wallCoord = abs(n.x) > 0.5 ? vWorldPos.zy : vWorldPos.xy;
    col = vec3(0.090, 0.112, 0.152);
    float g05 = gridLine(wallCoord, 0.5, 1.1);
    float g10 = gridLine(wallCoord, 1.0, 1.6);
    col = mix(col, vec3(0.19, 0.24, 0.33), g05 * 0.55);
    col = mix(col, vec3(0.22, 0.58, 0.78), g10 * 0.65);

    // Eye-level horizon band (y = 0.55 m)
    float fwY = max(fwidth(vWorldPos.y), 0.002);
    float hLine = 1.0 - smoothstep(0.006, 0.006 + fwY * 1.5, abs(vWorldPos.y - 0.55));
    col = mix(col, vec3(0.95, 0.80, 0.35), hLine * 0.55);
  }

  col *= fog;
  fragColor = vec4(col, 1.0);
}
`;

const SOLID_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;
uniform mat4 uView;
uniform mat4 uProj;
out vec3 vNormal;
out vec3 vColor;
void main() {
  vNormal = aNormal;
  vColor = aColor;
  gl_Position = uProj * uView * vec4(aPos, 1.0);
}
`;

const SOLID_FS = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vColor;
out vec4 fragColor;
void main() {
  vec3 n = normalize(vNormal);
  vec3 l1 = normalize(vec3(0.45, 0.85, 0.55));
  vec3 l2 = normalize(vec3(-0.6, 0.3, -0.4));
  float diff = 0.42 + 0.48 * max(dot(n, l1), 0.0) + 0.16 * max(dot(n, l2), 0.0);
  fragColor = vec4(vColor * diff, 1.0);
}
`;

const LABEL_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec2 aUv;
uniform mat4 uView;
uniform mat4 uProj;
out vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = uProj * uView * vec4(aPos, 1.0);
}
`;

const LABEL_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uAtlas;
out vec4 fragColor;
void main() {
  vec4 c = texture(uAtlas, vUv);
  if (c.a < 0.08) discard;
  fragColor = c;
}
`;

const DISTORT_VS = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = 0.5 * p + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const DISTORT_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform float uK1;
uniform float uK2;
uniform float uLensShiftX;
uniform float uEyeAspect;
uniform float uDistortZoom;
out vec4 fragColor;
void main() {
  float centerX = 0.5 + 0.5 * uLensShiftX;
  vec2 delta = vec2((vUv.x - centerX) * uEyeAspect, vUv.y - 0.5) * 2.0;
  float r2 = dot(delta, delta);
  float scale = (1.0 + uK1 * r2 + uK2 * r2 * r2) / max(uDistortZoom, 1.0);
  vec2 warped = delta * scale * 0.5;
  vec2 uv = vec2(centerX + warped.x / max(uEyeAspect, 1e-4), 0.5 + warped.y);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  float edge = smoothstep(0.0, 0.012, uv.x) * (1.0 - smoothstep(0.988, 1.0, uv.x))
             * smoothstep(0.0, 0.012, uv.y) * (1.0 - smoothstep(0.988, 1.0, uv.y));
  vec4 c = texture(uTex, uv);
  fragColor = vec4(c.rgb * edge, 1.0);
}
`;

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || "shader compile failed";
    gl.deleteShader(sh);
    throw new Error(`CalibRoomRenderer shader error: ${log}`);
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
    const log = gl.getProgramInfoLog(prog) || "program link failed";
    gl.deleteProgram(prog);
    throw new Error(`CalibRoomRenderer link error: ${log}`);
  }
  return prog;
}

function pushQuadGrid(arr, p0, p1, p2, p3, n) {
  const pts = [p0, p1, p2, p0, p2, p3];
  for (const p of pts) {
    arr.push(p[0], p[1], p[2], n[0], n[1], n[2]);
  }
}

function pushBox(arr, cx, cy, cz, sx, sy, sz, col) {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const x0 = cx - hx, x1 = cx + hx;
  const y0 = cy - hy, y1 = cy + hy;
  const z0 = cz - hz, z1 = cz + hz;
  const faces = [
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]],   // +Z front
    [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]],  // -Z back
    [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]],   // +X right
    [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]],  // -X left
    [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]],   // +Y top
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]],  // -Y bottom
  ];
  for (const [p0, p1, p2, p3, n] of faces) {
    const pts = [p0, p1, p2, p0, p2, p3];
    for (const p of pts) {
      arr.push(p[0], p[1], p[2], n[0], n[1], n[2], col[0], col[1], col[2]);
    }
  }
}

function pushLabelQuad(arr, cx, cy, cz, width, height, u0, v0, u1, v1) {
  const hw = width * 0.5;
  const hh = height * 0.5;
  // Facing +Z (toward viewer)
  const verts = [
    [cx - hw, cy - hh, cz, u0, v1],
    [cx + hw, cy - hh, cz, u1, v1],
    [cx + hw, cy + hh, cz, u1, v0],
    [cx - hw, cy - hh, cz, u0, v1],
    [cx + hw, cy + hh, cz, u1, v0],
    [cx - hw, cy + hh, cz, u0, v0],
  ];
  for (const v of verts) {
    arr.push(v[0], v[1], v[2], v[3], v[4]);
  }
}

function buildLabelAtlasCanvas() {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 1024;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.clearRect(0, 0, 1024, 1024);

  const drawBadge = (x, y, w, h, accent, numText, distText, subText) => {
    ctx.fillStyle = "rgba(10, 15, 24, 0.94)";
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = accent;
    ctx.lineWidth = 10;
    ctx.strokeRect(x + 6, y + 6, w - 12, h - 12);

    ctx.fillStyle = accent;
    ctx.fillRect(x + 12, y + 12, w - 24, 62);
    ctx.fillStyle = "#081018";
    ctx.font = "bold 42px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(numText, x + w * 0.5, y + 44);

    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 76px system-ui, -apple-system, sans-serif";
    ctx.fillText(distText, x + w * 0.5, y + 132);

    ctx.fillStyle = "#cbd5e1";
    ctx.font = "600 28px system-ui, -apple-system, sans-serif";
    ctx.fillText(subText, x + w * 0.5, y + 206);
  };

  // Top half (4 badges: 256x256 each at y=0..256)
  drawBadge(0, 0, 256, 256, "#f59e0b", "PILLAR #1", "0.5 m", "WINDOW PLANE");
  drawBadge(256, 0, 256, 256, "#38bdf8", "PILLAR #2", "1.0 m", "+30cm -> 0.7m");
  drawBadge(512, 0, 256, 256, "#10b981", "PILLAR #3", "2.0 m", "MID DEPTH");
  drawBadge(768, 0, 256, 256, "#a855f7", "PILLAR #4", "4.0 m", "FAR DEPTH");

  // Middle band (y=256..512, full 1024px wide): 1.000 m horizontal metric ruler (-50..+50 cm)
  {
    const rx = 0, ry = 256, rw = 1024, rh = 256;
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(rx, ry, rw, rh);
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = 8;
    ctx.strokeRect(rx + 4, ry + 4, rw - 8, rh - 8);

    // Header strip
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(rx + 8, ry + 8, rw - 16, 52);
    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 30px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("1.00 m METRIC RULER  (100 cm · 1:1 TRUE SCALE)", rx + rw * 0.5, ry + 34);

    // Exact edge-to-edge ticks: 0 cm -> x=0, 100 cm -> x=1024
    for (let cm = 0; cm <= 100; cm++) {
      const tx = (cm / 100) * rw;
      const is10 = cm % 10 === 0;
      const is5 = cm % 5 === 0;
      const tickH = is10 ? 96 : is5 ? 62 : 34;
      ctx.strokeStyle = cm === 50 ? "#ef4444" : is10 ? "#0f172a" : "#475569";
      ctx.lineWidth = cm === 50 ? 6 : is10 ? 4 : is5 ? 2.5 : 1.5;
      ctx.beginPath();
      ctx.moveTo(tx, ry + 64);
      ctx.lineTo(tx, ry + 64 + tickH);
      ctx.stroke();

      if (is10) {
        const relCm = cm - 50;
        const txt = relCm === 0 ? "0" : relCm > 0 ? `+${relCm}` : `${relCm}`;
        ctx.fillStyle = cm === 50 ? "#dc2626" : "#0f172a";
        ctx.font = "bold 28px system-ui, -apple-system, sans-serif";
        ctx.textAlign = cm === 0 ? "left" : cm === 100 ? "right" : "center";
        ctx.textBaseline = "top";
        ctx.fillText(txt, cm === 0 ? tx + 6 : cm === 100 ? tx - 6 : tx, ry + 174);
      }
    }
    ctx.fillStyle = "#334155";
    ctx.font = "bold 22px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("cm   (30 cm = 3 major divisions = 0.6 floor tiles)", rx + rw * 0.5, ry + 216);
  }

  // Bottom-left (x=0..256, y=512..1024): 0.50 m vertical ruler
  {
    const vx = 0, vy = 512, vw = 256, vh = 512;
    ctx.fillStyle = "#f1f5f9";
    ctx.fillRect(vx, vy, vw, vh);
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = 6;
    ctx.strokeRect(vx + 3, vy + 3, vw - 6, vh - 6);
    for (let cm = 0; cm <= 50; cm++) {
      const ty = vy + vh - (cm / 50) * vh;
      const is10 = cm % 10 === 0;
      const is5 = cm % 5 === 0;
      const tickW = is10 ? 84 : is5 ? 52 : 28;
      ctx.strokeStyle = is10 ? "#0f172a" : "#475569";
      ctx.lineWidth = is10 ? 4 : is5 ? 2.5 : 1.5;
      ctx.beginPath();
      ctx.moveTo(vx + 8, ty);
      ctx.lineTo(vx + 8 + tickW, ty);
      ctx.stroke();
      if (is10) {
        ctx.fillStyle = "#0f172a";
        ctx.font = "bold 30px system-ui, -apple-system, sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = cm === 0 ? "bottom" : cm === 50 ? "top" : "middle";
        ctx.fillText(`${cm}cm`, vx + 102, ty);
      }
    }
  }

  // Bottom-right (x=272..1008, y=520..760): RGB Axis Legend Card (padded cleanly from vertical ruler)
  {
    const ax = 272, ay = 520, aw = 736, ah = 236;
    ctx.fillStyle = "rgba(10, 15, 24, 0.94)";
    ctx.fillRect(ax, ay, aw, ah);
    ctx.strokeStyle = "#64748b";
    ctx.lineWidth = 6;
    ctx.strokeRect(ax + 4, ay + 4, aw - 8, ah - 8);
    ctx.font = "bold 40px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#ef4444";
    ctx.fillText("+X  RED (RIGHT)", ax + 36, ay + 58);
    ctx.fillStyle = "#22c55e";
    ctx.fillText("+Y  GREEN (UP)", ax + 36, ay + 120);
    ctx.fillStyle = "#3b82f6";
    ctx.fillText("+Z  BLUE (BACK) / -Z (FWD)", ax + 36, ay + 182);
  }

  // Bottom-right lower (x=272..1008, y=776..1012): Overhead Room Sign (padded cleanly inside UV box)
  {
    const wx = 272, wy = 776, ww = 736, wh = 236;
    ctx.fillStyle = "rgba(15, 23, 42, 0.92)";
    ctx.fillRect(wx, wy, ww, wh);
    ctx.strokeStyle = "#f59e0b";
    ctx.lineWidth = 8;
    ctx.strokeRect(wx + 5, wy + 5, ww - 10, wh - 10);
    ctx.fillStyle = "#fbbf24";
    ctx.font = "bold 34px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("6DoF METRIC CALIBRATION ROOM (1:1)", wx + ww * 0.5, wy + 80);
    ctx.fillStyle = "#e2e8f0";
    ctx.font = "600 28px system-ui, -apple-system, sans-serif";
    ctx.fillText("Floor Tile = 0.50 m  |  Pillars: 0.5 / 1 / 2 / 4 m", wx + ww * 0.5, wy + 158);
  }

  return canvas;
}

export class CalibRoomRenderer {
  constructor(gl) {
    this.gl = gl;
    this._disposed = false;
    this._gridProg = createProgram(gl, GRID_VS, GRID_FS);
    this._solidProg = createProgram(gl, SOLID_VS, SOLID_FS);
    this._labelProg = createProgram(gl, LABEL_VS, LABEL_FS);
    this._distortProg = createProgram(gl, DISTORT_VS, DISTORT_FS);

    this._uGridView = gl.getUniformLocation(this._gridProg, "uView");
    this._uGridProj = gl.getUniformLocation(this._gridProg, "uProj");
    this._uSolidView = gl.getUniformLocation(this._solidProg, "uView");
    this._uSolidProj = gl.getUniformLocation(this._solidProg, "uProj");
    this._uLabelView = gl.getUniformLocation(this._labelProg, "uView");
    this._uLabelProj = gl.getUniformLocation(this._labelProg, "uProj");
    this._uLabelAtlas = gl.getUniformLocation(this._labelProg, "uAtlas");
    this._uDistTex = gl.getUniformLocation(this._distortProg, "uTex");
    this._uDistK1 = gl.getUniformLocation(this._distortProg, "uK1");
    this._uDistK2 = gl.getUniformLocation(this._distortProg, "uK2");
    this._uDistLensShiftX = gl.getUniformLocation(this._distortProg, "uLensShiftX");
    this._uDistEyeAspect = gl.getUniformLocation(this._distortProg, "uEyeAspect");
    this._uDistZoom = gl.getUniformLocation(this._distortProg, "uDistortZoom");

    this._buildRoomGridGeometry();
    this._buildSolidGeometry();
    this._buildLabelGeometryAndAtlas();
    this._emptyVao = gl.createVertexArray();

    // Optional per-eye FBO for VR lens barrel distortion
    this._eyeFbo = null;
    this._eyeColorTex = null;
    this._eyeDepthRb = null;
    this._eyeFboW = 0;
    this._eyeFboH = 0;
  }

  _buildRoomGridGeometry() {
    const gl = this.gl;
    const arr = [];
    const xMin = -3.5, xMax = 3.5;
    const yMin = 0.0, yMax = 2.6;
    const zNear = 2.5, zFar = -6.5;

    // Floor (y = 0, normal +Y)
    pushQuadGrid(arr, [xMin, yMin, zNear], [xMax, yMin, zNear], [xMax, yMin, zFar], [xMin, yMin, zFar], [0, 1, 0]);
    // Ceiling (y = 2.6, normal -Y)
    pushQuadGrid(arr, [xMin, yMax, zFar], [xMax, yMax, zFar], [xMax, yMax, zNear], [xMin, yMax, zNear], [0, -1, 0]);
    // Front far wall (z = -6.5, normal +Z)
    pushQuadGrid(arr, [xMin, yMin, zFar], [xMax, yMin, zFar], [xMax, yMax, zFar], [xMin, yMax, zFar], [0, 0, 1]);
    // Rear wall (z = +2.5, normal -Z)
    pushQuadGrid(arr, [xMax, yMin, zNear], [xMin, yMin, zNear], [xMin, yMax, zNear], [xMax, yMax, zNear], [0, 0, -1]);
    // Left wall (x = -3.5, normal +X)
    pushQuadGrid(arr, [xMin, yMin, zNear], [xMin, yMin, zFar], [xMin, yMax, zFar], [xMin, yMax, zNear], [1, 0, 0]);
    // Right wall (x = +3.5, normal -X)
    pushQuadGrid(arr, [xMax, yMin, zFar], [xMax, yMin, zNear], [xMax, yMax, zNear], [xMax, yMax, zFar], [-1, 0, 0]);

    const data = new Float32Array(arr);
    this._gridVertCount = data.length / 6;
    this._gridVao = gl.createVertexArray();
    this._gridVbo = gl.createBuffer();
    gl.bindVertexArray(this._gridVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._gridVbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    gl.bindVertexArray(null);
  }

  _buildSolidGeometry() {
    const gl = this.gl;
    const arr = [];

    // Helper: striped metric pillar with front face at exact zFront
    const addPillar = (x, zFront, width, height, mainCol, stripeCol) => {
      const cz = zFront - width * 0.5;
      // Base pedestal
      pushBox(arr, x, 0.015, cz, width + 0.04, 0.03, width + 0.04, [0.16, 0.20, 0.26]);
      // Main shaft in 10 cm alternating bands for immediate scale visual reading
      const segH = 0.10;
      const nSeg = Math.max(1, Math.round(height / segH));
      for (let i = 0; i < nSeg; i++) {
        const y0 = 0.03 + i * segH;
        const sh = Math.min(segH, 0.03 + height - y0);
        if (sh <= 0.005) break;
        const c = i % 2 === 0 ? mainCol : stripeCol;
        pushBox(arr, x, y0 + sh * 0.5, cz, width, sh, width, c);
      }
      // Top cap
      pushBox(arr, x, 0.03 + height + 0.012, cz, width + 0.025, 0.024, width + 0.025, mainCol);
    };

    // #1 · 0.50 m (amber, cleanly left on window plane so all 4 pillars are unobstructed)
    addPillar(-0.30, -0.50, 0.060, 0.66, [0.96, 0.62, 0.06], [0.58, 0.36, 0.05]);

    // #2 · 1.00 m (sky-cyan hero pillar centered at x = 0.00 m, front face at exact z = -1.000 m)
    addPillar(0.00, -1.00, 0.12, 0.88, [0.22, 0.75, 0.97], [0.10, 0.34, 0.52]);

    // #3 · 2.00 m (emerald, right)
    addPillar(0.50, -2.00, 0.18, 1.22, [0.08, 0.76, 0.52], [0.05, 0.38, 0.26]);

    // #4 · 4.00 m (violet, far left-mid)
    addPillar(-0.88, -4.00, 0.28, 1.72, [0.68, 0.36, 0.96], [0.34, 0.17, 0.52]);

    // 1.000 m horizontal ruler backing plate & end-posts at z = -1.00 m, y = 0.22 m
    pushBox(arr, 0.0, 0.22, -1.012, 1.00, 0.11, 0.016, [0.12, 0.16, 0.22]);
    // End markers at exact x = -0.50 m and x = +0.50 m (bright red endcaps)
    pushBox(arr, -0.504, 0.14, -1.00, 0.008, 0.28, 0.024, [0.95, 0.25, 0.25]);
    pushBox(arr, +0.504, 0.14, -1.00, 0.008, 0.28, 0.024, [0.95, 0.25, 0.25]);

    // 0.500 m vertical ruler backing plate at x = +0.46 m, z = -1.00 m, y = 0.30..0.80 m (clear of Pillar #3 sightline!)
    pushBox(arr, 0.46, 0.55, -1.012, 0.095, 0.50, 0.014, [0.12, 0.16, 0.22]);

    // Subtle 0.50 m virtual window frame border posts (helps Mono window-depth perception!)
    const wfCol = [0.42, 0.48, 0.58];
    pushBox(arr, -0.44, 0.55, -0.50, 0.010, 0.52, 0.010, wfCol);
    pushBox(arr, +0.44, 0.55, -0.50, 0.010, 0.52, 0.010, wfCol);
    pushBox(arr, 0.00, 0.81, -0.50, 0.89, 0.010, 0.010, wfCol);
    pushBox(arr, 0.00, 0.29, -0.50, 0.89, 0.010, 0.010, wfCol);

    // High-contrast Kooima Off-Axis Window Acceptance Markers (thin front-facing targets at exact window/depth planes):
    // 1. WIN_Z0 (d = 0.00 m ON window plane z = -0.50 m) — bright magenta target (MUST stay <= 1 px on ±15 cm shift!)
    pushBox(arr, 0.00, 0.78, -0.501, 0.026, 0.026, 0.002, [1.0, 0.08, 0.85]);
    // 2. DEPTH_05M (d = 0.50 m behind window, z = -1.00 m) — bright yellow target
    pushBox(arr, -0.18, 0.78, -1.001, 0.044, 0.044, 0.002, [1.0, 0.92, 0.05]);
    // 3. DEPTH_10M (d = 1.00 m behind window, z = -1.50 m) — bright lime-green target
    pushBox(arr, +0.22, 0.78, -1.501, 0.064, 0.064, 0.002, [0.10, 1.0, 0.25]);
    // 4. DEPTH_35M (d = 3.50 m behind window, z = -4.00 m) — bright orange-red target (unobstructed upper-right lane)
    pushBox(arr, +1.85, 1.65, -4.001, 0.160, 0.160, 0.002, [1.0, 0.32, 0.05]);

    // RGB Coordinate Axes at (-0.38, 0.03, -1.00), each 0.32 m long with tip block
    const ax0 = -0.38, ay0 = 0.03, az0 = -1.00;
    const axLen = 0.32;
    const thick = 0.016;
    // Origin hub (white)
    pushBox(arr, ax0, ay0, az0, 0.032, 0.032, 0.032, [0.95, 0.97, 1.0]);
    // +X Red
    pushBox(arr, ax0 + axLen * 0.5, ay0, az0, axLen, thick, thick, [0.96, 0.22, 0.22]);
    pushBox(arr, ax0 + axLen + 0.018, ay0, az0, 0.036, 0.034, 0.034, [1.0, 0.32, 0.32]);
    // +Y Green
    pushBox(arr, ax0, ay0 + axLen * 0.5, az0, thick, axLen, thick, [0.16, 0.86, 0.38]);
    pushBox(arr, ax0, ay0 + axLen + 0.018, az0, 0.034, 0.036, 0.034, [0.26, 0.96, 0.48]);
    // +Z Blue (toward viewer)
    pushBox(arr, ax0, ay0, az0 + axLen * 0.5, thick, thick, axLen, [0.22, 0.52, 0.98]);
    pushBox(arr, ax0, ay0, az0 + axLen + 0.018, 0.034, 0.034, 0.036, [0.34, 0.64, 1.0]);
    // -Z Forward cyan-blue pointer into room
    pushBox(arr, ax0, ay0, az0 - axLen * 0.35, 0.010, 0.010, axLen * 0.70, [0.18, 0.78, 0.92]);

    const data = new Float32Array(arr);
    this._solidVertCount = data.length / 9;
    this._solidVao = gl.createVertexArray();
    this._solidVbo = gl.createBuffer();
    gl.bindVertexArray(this._solidVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._solidVbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 36, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 36, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 36, 24);
    gl.bindVertexArray(null);
  }

  _buildLabelGeometryAndAtlas() {
    const gl = this.gl;
    const arr = [];

    // Pillar #1 badge (front face at z = -0.50 + 0.003)
    pushLabelQuad(arr, -0.30, 0.55, -0.497, 0.105, 0.105, 0.002, 0.002, 0.248, 0.248);
    // Pillar #2 hero badge (front face at exact z = -1.00 + 0.004)
    pushLabelQuad(arr, 0.00, 0.58, -0.996, 0.20, 0.20, 0.252, 0.002, 0.498, 0.248);
    // Pillar #3 badge (z = -2.00 + 0.006)
    pushLabelQuad(arr, 0.50, 0.78, -1.994, 0.32, 0.32, 0.502, 0.002, 0.748, 0.248);
    // Pillar #4 badge (z = -4.00 + 0.008)
    pushLabelQuad(arr, -0.88, 1.12, -3.992, 0.56, 0.56, 0.752, 0.002, 0.998, 0.248);

    // 1.000 m horizontal metric ruler face (exact width = 1.000 m at z = -1.000 m!)
    pushLabelQuad(arr, 0.00, 0.22, -0.998, 1.00, 0.11, 0.001, 0.252, 0.999, 0.498);

    // 0.500 m vertical ruler face (exact height = 0.500 m at x = +0.46 m, z = -1.000 m, clear of Pillar #3!)
    pushLabelQuad(arr, 0.46, 0.55, -0.998, 0.095, 0.50, 0.002, 0.502, 0.248, 0.998);

    // RGB axes legend card cleanly beside RGB axes at (-0.28, 0.38, -1.00)
    pushLabelQuad(arr, -0.28, 0.38, -1.00, 0.28, 0.092, 0.266, 0.508, 0.984, 0.738);

    // Overhead calibration room banner at z = -1.98, y = 1.48
    pushLabelQuad(arr, 0.00, 1.48, -1.98, 1.28, 0.36, 0.266, 0.758, 0.984, 0.988);

    const data = new Float32Array(arr);
    this._labelVertCount = data.length / 5;
    this._labelVao = gl.createVertexArray();
    this._labelVbo = gl.createBuffer();
    gl.bindVertexArray(this._labelVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this._labelVbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
    gl.bindVertexArray(null);

    this._atlasTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._atlasTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    const atlasCanvas = buildLabelAtlasCanvas();
    if (atlasCanvas) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlasCanvas);
      gl.generateMipmap(gl.TEXTURE_2D);
    } else {
      const px = new Uint8Array([255, 255, 255, 255]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  _ensureEyeFbo(w, h) {
    const gl = this.gl;
    const tw = Math.max(64, Math.round(w));
    const th = Math.max(64, Math.round(h));
    if (this._eyeFbo && this._eyeFboW === tw && this._eyeFboH === th) return;
    if (this._eyeColorTex) gl.deleteTexture(this._eyeColorTex);
    if (this._eyeDepthRb) gl.deleteRenderbuffer(this._eyeDepthRb);
    if (this._eyeFbo) gl.deleteFramebuffer(this._eyeFbo);

    this._eyeFbo = gl.createFramebuffer();
    this._eyeColorTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._eyeColorTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, tw, th, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this._eyeDepthRb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, this._eyeDepthRb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24 || gl.DEPTH_COMPONENT16, tw, th);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this._eyeFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this._eyeColorTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this._eyeDepthRb);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    this._eyeFboW = tw;
    this._eyeFboH = th;
  }

  _drawScenePass(view, projection) {
    const gl = this.gl;
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);

    // 1. Procedural metric room grid
    gl.useProgram(this._gridProg);
    gl.uniformMatrix4fv(this._uGridView, false, view);
    gl.uniformMatrix4fv(this._uGridProj, false, projection);
    gl.bindVertexArray(this._gridVao);
    gl.drawArrays(gl.TRIANGLES, 0, this._gridVertCount);

    // 2. Solid pillars, rulers backing & RGB axes
    gl.useProgram(this._solidProg);
    gl.uniformMatrix4fv(this._uSolidView, false, view);
    gl.uniformMatrix4fv(this._uSolidProj, false, projection);
    gl.bindVertexArray(this._solidVao);
    gl.drawArrays(gl.TRIANGLES, 0, this._solidVertCount);

    // 3. Crisp metric labels & graduated rulers
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this._labelProg);
    gl.uniformMatrix4fv(this._uLabelView, false, view);
    gl.uniformMatrix4fv(this._uLabelProj, false, projection);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this._atlasTex);
    gl.uniform1i(this._uLabelAtlas, 0);
    gl.bindVertexArray(this._labelVao);
    gl.drawArrays(gl.TRIANGLES, 0, this._labelVertCount);

    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
  }

  renderMono(cam, width, height) {
    if (this._disposed || !cam) return;
    const gl = this.gl;
    const w = Math.max(2, Math.round(width));
    const h = Math.max(2, Math.round(height));
    // Render through depth-attached FBO + blit so Z-buffering is exact even when the
    // shared SplatRenderer WebGL2 canvas was created with `depth: false`.
    this._ensureEyeFbo(w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._eyeFbo);
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, this._eyeFboW, this._eyeFboH);
    gl.clearColor(0.06, 0.075, 0.105, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this._drawScenePass(cam.view, cam.projection);

    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this._eyeFbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, this._eyeFboW, this._eyeFboH, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  renderStereoSBS(leftCam, rightCam, width, height, opts = {}) {
    if (this._disposed || !leftCam || !rightCam) return;
    const gl = this.gl;
    const halfW = Math.max(1, Math.floor(width / 2));
    const rightW = Math.max(1, width - halfW);
    const k1 = opts.distortionEnabled ? Number(opts.k1) || 0 : 0;
    const k2 = opts.distortionEnabled ? Number(opts.k2) || 0 : 0;
    const useDistort = Math.abs(k1) > 1e-5 || Math.abs(k2) > 1e-5;

    if (!useDistort) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, width, height);
      gl.clearColor(0.06, 0.075, 0.105, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      gl.enable(gl.SCISSOR_TEST);
      // Left eye
      gl.viewport(0, 0, halfW, height);
      gl.scissor(0, 0, halfW, height);
      this._drawScenePass(leftCam.view, leftCam.projection);

      // Right eye
      gl.viewport(halfW, 0, rightW, height);
      gl.scissor(halfW, 0, rightW, height);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      this._drawScenePass(rightCam.view, rightCam.projection);

      gl.disable(gl.SCISSOR_TEST);
      return;
    }

    // With Cardboard/VR-box barrel distortion via overscanned offscreen eye FBO (minimal corner black borders + exact IPD lens center!)
    const eyeAspect = Math.max(0.1, halfW / Math.max(1, height));
    const lensShiftLeft = Number.isFinite(Number(opts.lensShiftX)) ? Number(opts.lensShiftX) : 0;
    const distortZoom = Math.min(1.45, Math.max(1.0, 1.0 + Math.max(0, k1) * 1.15 + Math.max(0, k2) * 1.35));
    const scaleProjForOverscan = (proj, zoom) => {
      if (zoom <= 1.0001) return proj;
      const out = new Float32Array(proj);
      out[0] = proj[0] / zoom;
      out[5] = proj[5] / zoom;
      return out;
    };

    this._ensureEyeFbo(halfW, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0.0, 0.0, 0.0, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const drawDistortedEye = (cam, vx, vw, shiftX) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this._eyeFbo);
      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, this._eyeFboW, this._eyeFboH);
      gl.clearColor(0.06, 0.075, 0.105, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      this._drawScenePass(cam.view, scaleProjForOverscan(cam.projection, distortZoom));

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.viewport(vx, 0, vw, height);
      gl.useProgram(this._distortProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this._eyeColorTex);
      gl.uniform1i(this._uDistTex, 0);
      gl.uniform1f(this._uDistK1, k1);
      gl.uniform1f(this._uDistK2, k2);
      if (this._uDistLensShiftX) gl.uniform1f(this._uDistLensShiftX, shiftX);
      if (this._uDistEyeAspect) gl.uniform1f(this._uDistEyeAspect, eyeAspect);
      if (this._uDistZoom) gl.uniform1f(this._uDistZoom, distortZoom);
      gl.bindVertexArray(this._emptyVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    };

    drawDistortedEye(leftCam, 0, halfW, lensShiftLeft);
    drawDistortedEye(rightCam, halfW, rightW, -lensShiftLeft);
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const gl = this.gl;
    if (this._gridVao) gl.deleteVertexArray(this._gridVao);
    if (this._gridVbo) gl.deleteBuffer(this._gridVbo);
    if (this._solidVao) gl.deleteVertexArray(this._solidVao);
    if (this._solidVbo) gl.deleteBuffer(this._solidVbo);
    if (this._labelVao) gl.deleteVertexArray(this._labelVao);
    if (this._labelVbo) gl.deleteBuffer(this._labelVbo);
    if (this._emptyVao) gl.deleteVertexArray(this._emptyVao);
    if (this._atlasTex) gl.deleteTexture(this._atlasTex);
    if (this._eyeColorTex) gl.deleteTexture(this._eyeColorTex);
    if (this._eyeDepthRb) gl.deleteRenderbuffer(this._eyeDepthRb);
    if (this._eyeFbo) gl.deleteFramebuffer(this._eyeFbo);
    if (this._gridProg) gl.deleteProgram(this._gridProg);
    if (this._solidProg) gl.deleteProgram(this._solidProg);
    if (this._labelProg) gl.deleteProgram(this._labelProg);
    if (this._distortProg) gl.deleteProgram(this._distortProg);
  }
}
