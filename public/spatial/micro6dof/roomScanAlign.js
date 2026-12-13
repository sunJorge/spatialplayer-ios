/**
 * Room-scan sweep refinement (`public/spatial/micro6dof/roomScanAlign.js`, Claude branch 12-13).
 *
 * Image-based rotation + field-of-view + exposure correction of pose-tagged sweep frames, run before
 * `stitchPoseFramesToErp` (roomScanner.js). Pure JS, no dependencies, works on 256x192 frames.
 * Ideas borrowed from the OpenCV stitching pipeline (rotation-only bundle adjustment, focal length from the
 * 360-degree loop closure, gain compensation) and re-implemented as direct alignment on log-luminance pyramids.
 *
 * Why: on the web / Android path each frame is tagged with the app pose sampled when the capture timer fires while
 * the video frame lags it (~60-140 ms), which at a 40-70 deg/s sweep is several degrees of yaw; the path also
 * assumes hfov 68 for every phone (a OnePlus 5 4:3 stream is ~71.6). Both show as doubled edges in every overlap.
 * Auto-exposure often cannot be locked on the web, which shows as vertical brightness bands.
 *
 * refineScanFramesForStitch(frames, { hfovTrusted }) -> { ok, frames, report }
 *   frames: [{ rgba, width, height, yawDeg, pitchDeg, rollDeg, hfovDeg }] (roomScanner.js conventions)
 *   hfovTrusted: true when hfov comes from camera intrinsics (native ARKit); false estimates it from the loop.
 * Returns the input frames unchanged (ok: false) when there is too little overlap or texture to trust the result.
 */

const DEG = Math.PI / 180;
const LIN = (() => {
  const t = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    t[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }
  return t;
})();
const LOG_EPS = 0.008;

// ---------------------------------------------------------------- rotation helpers (row-major 3x3)
// Same Euler convention as roomScanner.js buildCameraBasisFromEulerDeg (YXZ, yaw=+90 looks along -X).
export function basisFromEulerDeg(yawDeg, pitchDeg, rollDeg = 0) {
  const y = (Number(yawDeg) || 0) * DEG, p = (Number(pitchDeg) || 0) * DEG, r = (Number(rollDeg) || 0) * DEG;
  const cy = Math.cos(y), sy = Math.sin(y), cp = Math.cos(p), sp = Math.sin(p), cr = Math.cos(r), sr = Math.sin(r);
  return {
    r: [cy * cr + sy * sp * sr, cp * sr, -sy * cr + cy * sp * sr],
    u: [-cy * sr + sy * sp * cr, cp * cr, sy * sr + cy * sp * cr],
    f: [-sy * cp, sp, -cy * cp],
  };
}
export function eulerDegFromBasis(b) {
  return {
    yawDeg: Math.atan2(-b.f[0], -b.f[2]) / DEG,
    pitchDeg: Math.asin(Math.max(-1, Math.min(1, b.f[1]))) / DEG,
    rollDeg: Math.atan2(b.r[1], b.u[1]) / DEG,
  };
}
function rotFromVec(w) {
  const th = Math.hypot(w[0], w[1], w[2]);
  if (th < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const x = w[0] / th, y = w[1] / th, z = w[2] / th, c = Math.cos(th), s = Math.sin(th), v = 1 - c;
  return [c + x * x * v, x * y * v - z * s, x * z * v + y * s,
    y * x * v + z * s, c + y * y * v, y * z * v - x * s,
    z * x * v - y * s, z * y * v + x * s, c + z * z * v];
}
function vecFromRot(M) {
  const c = Math.max(-1, Math.min(1, (M[0] + M[4] + M[8] - 1) / 2));
  const th = Math.acos(c);
  const vx = M[7] - M[5], vy = M[2] - M[6], vz = M[3] - M[1];
  const k = th < 1e-7 ? 0.5 : th / (2 * Math.sin(th));
  return [vx * k, vy * k, vz * k];
}
function mulMV(M, v) {
  return [M[0] * v[0] + M[1] * v[1] + M[2] * v[2], M[3] * v[0] + M[4] * v[1] + M[5] * v[2], M[6] * v[0] + M[7] * v[1] + M[8] * v[2]];
}
function mulMM(A, B) {
  const o = new Array(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j];
  return o;
}
function tr(M) { return [M[0], M[3], M[6], M[1], M[4], M[7], M[2], M[5], M[8]]; }
// camera-to-world matrix with columns (right, up, -forward): a proper rotation
function matFromBasis(b) { return [b.r[0], b.u[0], -b.f[0], b.r[1], b.u[1], -b.f[1], b.r[2], b.u[2], -b.f[2]]; }
function basisFromMat(M) { return { r: [M[0], M[3], M[6]], u: [M[1], M[4], M[7]], f: [-M[2], -M[5], -M[8]] }; }

// ---------------------------------------------------------------- log-luminance pyramids
function makeLevel(L, S, w, h, s) {
  const gx = new Float32Array(w * h), gy = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const xl = x > 0 ? p - 1 : p, xr = x < w - 1 ? p + 1 : p;
      const yu = y > 0 ? p - w : p, yd = y < h - 1 ? p + w : p;
      gx[p] = (L[xr] - L[xl]) / ((xr - xl) || 1);
      gy[p] = (L[yd] - L[yu]) / (((yd - yu) / w) || 1);
    }
  }
  return { L, S, gx, gy, w, h, s };
}
function buildPyramid(frame, levels) {
  const w0 = frame.width | 0, h0 = frame.height | 0, src = frame.rgba;
  const L0 = new Float32Array(w0 * h0), S0 = new Uint8Array(w0 * h0);
  for (let p = 0, o = 0; p < w0 * h0; p++, o += 4) {
    const R = src[o], G = src[o + 1], B = src[o + 2];
    L0[p] = Math.log(0.2126 * LIN[R] + 0.7152 * LIN[G] + 0.0722 * LIN[B] + LOG_EPS);
    S0[p] = (R >= 250 || G >= 250 || B >= 250) ? 1 : 0;
  }
  const out = [makeLevel(L0, S0, w0, h0, 1)];
  for (let l = 1; l < levels; l++) {
    const pv = out[l - 1];
    const w = pv.w >> 1, h = pv.h >> 1;
    if (w < 24 || h < 18) break;
    const L = new Float32Array(w * h), S = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const a = 2 * y * pv.w + 2 * x;
        L[y * w + x] = 0.25 * (pv.L[a] + pv.L[a + 1] + pv.L[a + pv.w] + pv.L[a + pv.w + 1]);
        S[y * w + x] = pv.S[a] | pv.S[a + 1] | pv.S[a + pv.w] | pv.S[a + pv.w + 1];
      }
    }
    out.push(makeLevel(L, S, w, h, pv.s * 2));
  }
  return out;
}
function bilin(A, w, x, y) {
  const x0 = x | 0, y0 = y | 0, tx = x - x0, ty = y - y0, p = y0 * w + x0;
  return (A[p] * (1 - tx) + A[p + 1] * tx) * (1 - ty) + (A[p + w] * (1 - tx) + A[p + w + 1] * tx) * ty;
}

// World rays of every pixel of one pyramid level of a frame (roomScanner.js pixel convention at level 0:
// nx = 2 x / (w0 - 1) - 1, ny = 1 - 2 y / (h0 - 1); a level-l pixel k covers level-0 centre s k + (s - 1) / 2).
// Parallax proxy: a handheld sweep turns the body, so the phone's camera centre circles ~0.2-0.4 m around the user.
// A ray of frame i (from centre ci) is followed to a proxy sphere of radius Dm around the panorama centre and re-aimed
// from frame j's centre cj; pairs then line up for content at that depth instead of at infinity. The result keeps the
// ray's length, so the projection code and its rotation Jacobian are unchanged (the proxy point does not move when
// camera j rotates about its own centre).
function proxyAim(dx, dy, dz, px) {
  const L = Math.hypot(dx, dy, dz), ci = px.ci, cj = px.cj;
  const ux = dx / L, uy = dy / L, uz = dz / L;
  const cd = ci[0] * ux + ci[1] * uy + ci[2] * uz, cc = ci[0] * ci[0] + ci[1] * ci[1] + ci[2] * ci[2];
  const t = -cd + Math.sqrt(Math.max(0, cd * cd - cc + px.Dm * px.Dm));
  const vx = ci[0] + t * ux - cj[0], vy = ci[1] + t * uy - cj[1], vz = ci[2] + t * uz - cj[2];
  const k = L / (Math.hypot(vx, vy, vz) || 1);
  return [vx * k, vy * k, vz * k];
}
function levelRays(lv, B, cam, px = null) {
  const { w, h, s } = lv;
  const D = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const ny = 1 - 2 * (s * y + (s - 1) / 2) / (cam.h0 - 1);
    for (let x = 0; x < w; x++) {
      const nx = 2 * (s * x + (s - 1) / 2) / (cam.w0 - 1) - 1;
      const o = (y * w + x) * 3;
      let dx = B.f[0] + nx * cam.tx * B.r[0] + ny * cam.ty * B.u[0];
      let dy = B.f[1] + nx * cam.tx * B.r[1] + ny * cam.ty * B.u[1];
      let dz = B.f[2] + nx * cam.tx * B.r[2] + ny * cam.ty * B.u[2];
      if (px) [dx, dy, dz] = proxyAim(dx, dy, dz, px);
      D[o] = dx;
      D[o + 1] = dy;
      D[o + 2] = dz;
    }
  }
  return D;
}

// ---------------------------------------------------------------- pair alignment
// Frame j's camera is rotated in world by M (3x3) on top of its measured basis Bj0; find M (and the log-gain
// offset beta = log Lj - log Li) that makes j agree with frame i over their overlap.
function zncc(lvI, lvJ, D, Bj, cam) {
  const { w: wl, h: hl, s } = lvJ;
  let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  const kxs = (cam.w0 - 1) * 0.5, kys = (cam.h0 - 1) * 0.5, off = (s - 1) * 0.5;
  for (let p = 0; p < lvI.w * lvI.h; p++) {
    if (lvI.S[p]) continue;
    const o = p * 3, dx = D[o], dy = D[o + 1], dz = D[o + 2];
    const c = Bj.f[0] * dx + Bj.f[1] * dy + Bj.f[2] * dz;
    if (c < 0.2) continue;
    const a = Bj.r[0] * dx + Bj.r[1] * dy + Bj.r[2] * dz;
    const b = Bj.u[0] * dx + Bj.u[1] * dy + Bj.u[2] * dz;
    const kx = ((a / (c * cam.tx) + 1) * kxs - off) / s;
    const ky = ((1 - b / (c * cam.ty)) * kys - off) / s;
    if (kx < 0 || ky < 0 || kx > wl - 1.001 || ky > hl - 1.001) continue;
    const vj = bilin(lvJ.L, wl, kx, ky), vi = lvI.L[p];
    n++; sx += vi; sy += vj; sxx += vi * vi; syy += vj * vj; sxy += vi * vj;
  }
  if (n < 120) return { score: -2, n };
  const cov = sxy / n - (sx / n) * (sy / n);
  const vx = sxx / n - (sx / n) ** 2, vy = syy / n - (sy / n) ** 2;
  return { score: cov / Math.sqrt(Math.max(1e-12, vx * vy)), n, beta: sy / n - sx / n };
}

function gnLevel(lvI, lvJ, D, Bj0, M0, beta0, cam, iters, stride = 1) {
  const { w: wl, h: hl, s } = lvJ;
  const kxs = (cam.w0 - 1) * 0.5, kys = (cam.h0 - 1) * 0.5, off = (s - 1) * 0.5;
  const dkx = kxs / (s * cam.tx), dky = -kys / (s * cam.ty);
  let M = M0, beta = beta0, last = null;
  for (let it = 0; it < iters; it++) {
    const Bj = { r: mulMV(M, Bj0.r), u: mulMV(M, Bj0.u), f: mulMV(M, Bj0.f) };
    const H = new Float64Array(16), g = new Float64Array(4);
    let n = 0, cost = 0;
    for (let yy = 0; yy < lvI.h; yy += stride) for (let xx = 0; xx < lvI.w; xx += stride) {
      const p = yy * lvI.w + xx;
      if (lvI.S[p]) continue;
      const o = p * 3, dx = D[o], dy = D[o + 1], dz = D[o + 2];
      const c = Bj.f[0] * dx + Bj.f[1] * dy + Bj.f[2] * dz;
      if (c < 0.2) continue;
      const a = Bj.r[0] * dx + Bj.r[1] * dy + Bj.r[2] * dz;
      const b = Bj.u[0] * dx + Bj.u[1] * dy + Bj.u[2] * dz;
      const kx = ((a / (c * cam.tx) + 1) * kxs - off) / s;
      const ky = ((1 - b / (c * cam.ty)) * kys - off) / s;
      if (kx < 1 || ky < 1 || kx > wl - 2.001 || ky > hl - 2.001) continue;
      if (lvJ.S[((ky + 0.5) | 0) * wl + ((kx + 0.5) | 0)]) continue;
      const r = bilin(lvJ.L, wl, kx, ky) - lvI.L[p] - beta;
      const gxj = bilin(lvJ.gx, wl, kx, ky), gyj = bilin(lvJ.gy, wl, kx, ky);
      // d(a, b, c)/d(omega) for a left world rotation of camera j: (r_j x d, u_j x d, f_j x d)
      const ax = Bj.r[1] * dz - Bj.r[2] * dy, ay = Bj.r[2] * dx - Bj.r[0] * dz, az = Bj.r[0] * dy - Bj.r[1] * dx;
      const bx = Bj.u[1] * dz - Bj.u[2] * dy, by = Bj.u[2] * dx - Bj.u[0] * dz, bz = Bj.u[0] * dy - Bj.u[1] * dx;
      const cx = Bj.f[1] * dz - Bj.f[2] * dy, cy = Bj.f[2] * dx - Bj.f[0] * dz, cz = Bj.f[0] * dy - Bj.f[1] * dx;
      const ic2 = 1 / (c * c);
      const J0 = gxj * dkx * (c * ax - a * cx) * ic2 + gyj * dky * (c * bx - b * cx) * ic2;
      const J1 = gxj * dkx * (c * ay - a * cy) * ic2 + gyj * dky * (c * by - b * cy) * ic2;
      const J2 = gxj * dkx * (c * az - a * cz) * ic2 + gyj * dky * (c * bz - b * cz) * ic2;
      const ar = Math.abs(r);
      const wgt = ar < 0.06 ? 1 : 0.06 / ar; // Huber
      const J = [J0, J1, J2, -1];
      for (let q = 0; q < 4; q++) {
        g[q] += wgt * J[q] * r;
        for (let t = q; t < 4; t++) H[q * 4 + t] += wgt * J[q] * J[t];
      }
      cost += wgt * r * r;
      n++;
    }
    if (n < 80 / (stride * stride)) return { M, beta, n, cost: Infinity, H: null };
    for (let q = 0; q < 4; q++) for (let t = 0; t < q; t++) H[q * 4 + t] = H[t * 4 + q];
    for (let q = 0; q < 4; q++) H[q * 4 + q] = H[q * 4 + q] * 1.001 + 1e-9 * n;
    const d = solve4(H, g);
    if (!d) break;
    M = mulMM(rotFromVec([-d[0], -d[1], -d[2]]), M);
    beta -= d[3];
    last = { n, cost: cost / n, H };
    if (Math.hypot(d[0], d[1], d[2]) < 1.5e-5 && Math.abs(d[3]) < 1e-4) break;
  }
  return { M, beta, n: last ? last.n : 0, cost: last ? last.cost : Infinity, H: last ? last.H : null };
}

function solve4(H, g) {
  // Gaussian elimination with partial pivoting on a 4x4 system H d = g
  const A = [[H[0], H[1], H[2], H[3], g[0]], [H[4], H[5], H[6], H[7], g[1]], [H[8], H[9], H[10], H[11], g[2]], [H[12], H[13], H[14], H[15], g[3]]];
  for (let c = 0; c < 4; c++) {
    let piv = c;
    for (let r = c + 1; r < 4; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    if (Math.abs(A[piv][c]) < 1e-14) return null;
    [A[c], A[piv]] = [A[piv], A[c]];
    for (let r = 0; r < 4; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 5; k++) A[r][k] -= f * A[c][k];
    }
  }
  return [A[0][4] / A[0][0], A[1][4] / A[1][1], A[2][4] / A[2][2], A[3][4] / A[3][3]];
}

function minEig3(H) {
  // smallest eigenvalue of the symmetric 3x3 rotation block (closed form)
  const a = H[0], b = H[5], c = H[10], d = H[1], e = H[6], f = H[2];
  const p1 = d * d + e * e + f * f;
  if (p1 < 1e-18) return Math.min(a, b, c);
  const q = (a + b + c) / 3;
  const p2 = (a - q) ** 2 + (b - q) ** 2 + (c - q) ** 2 + 2 * p1;
  const p = Math.sqrt(p2 / 6);
  const B = [(a - q) / p, d / p, f / p, d / p, (b - q) / p, e / p, f / p, e / p, (c - q) / p];
  const detB = B[0] * (B[4] * B[8] - B[5] * B[7]) - B[1] * (B[3] * B[8] - B[5] * B[6]) + B[2] * (B[3] * B[7] - B[4] * B[6]);
  const r = Math.max(-1, Math.min(1, detB / 2));
  const phi = Math.acos(r) / 3;
  return q + 2 * p * Math.cos(phi + (2 * Math.PI / 3));
}

function alignPair(Pi, Pj, Bi, Bj0, cam, opts, init = null, finest = 0) {
  const top = Math.min(Pi.length, Pj.length) - 1;
  const lvTopI = Pi[top], lvTopJ = Pj[top];
  const Dtop = levelRays(lvTopI, Bi, cam);
  let best = init ? { score: init.score, M: init.M, beta: init.beta } : null;
  if (!best) {
    // 1. coarse search over yaw (world up) x pitch (camera j right) so sensor errors of up to ~10 deg still
    //    converge: a 2-degree grid, then a 1-degree / 0.75-degree grid around the best cell
    best = { score: -3, M: [1, 0, 0, 0, 1, 0, 0, 0, 1], beta: 0, dyw: 0, dp: 0 };
    const tryAt = (dyw, dp) => {
      const M = mulMM(rotFromVec([0, dyw * DEG, 0]), rotFromVec(Bj0.r.map((v) => v * dp * DEG)));
      const Bj = { r: mulMV(M, Bj0.r), u: mulMV(M, Bj0.u), f: mulMV(M, Bj0.f) };
      const z = zncc(lvTopI, lvTopJ, Dtop, Bj, cam);
      const score = z.score - 0.0004 * (dyw * dyw + dp * dp);
      if (score > best.score) best = { score, M, beta: z.beta || 0, dyw, dp };
    };
    const yawR = opts.searchYawDeg, pitR = opts.searchPitchDeg;
    for (let dyw = -yawR; dyw <= yawR + 1e-9; dyw += 2) for (let dp = -pitR; dp <= pitR + 1e-9; dp += 1.5) tryAt(dyw, dp);
    const c0 = { dyw: best.dyw, dp: best.dp };
    for (const ey of [-1, 0, 1]) for (const ep of [-0.75, 0, 0.75]) if (ey || ep) tryAt(c0.dyw + ey, c0.dp + ep);
  }
  if (best.score < 0.2) return { ok: false, reason: 'no_match', score: best.score };
  // 2. Gauss-Newton coarse to fine (the 256-px level on every second pixel: same precision, a quarter of the work)
  let M = best.M, beta = best.beta, res = null;
  for (let l = top; l >= finest; l--) {
    const D = l === top ? Dtop : levelRays(Pi[l], Bi, cam);
    res = gnLevel(Pi[l], Pj[l], D, Bj0, M, beta, cam, l === 0 ? 5 : 8, Pi[l].w > 200 ? 2 : 1);
    if (!res.H) return { ok: false, reason: 'lost_overlap' };
    M = res.M; beta = res.beta;
  }
  const lam = minEig3(res.H) / Math.max(1, res.n);
  return { ok: true, M, beta, n: res.n, cost: res.cost, lam, score: best.score };
}

// ---------------------------------------------------------------- global solves (rotation graph, gains)
function solveSym(A, b, n) {
  // Cholesky-free Gaussian elimination (n <= 32)
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    const d = M[c][c] || 1e-12;
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / d;
      if (f === 0) continue;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / (M[r][r] || 1e-12);
  }
  return x;
}
// Least squares for x_j - x_i = e_ij (weights w) with a prior x_k ~ p_k (weight lam).
function solveGraph(n, edges, prior, lam) {
  const A = Array.from({ length: n }, () => new Array(n).fill(0));
  const b = new Array(n).fill(0);
  for (const { i, j, e, w } of edges) {
    A[i][i] += w; A[j][j] += w; A[i][j] -= w; A[j][i] -= w;
    b[j] += w * e; b[i] -= w * e;
  }
  for (let k = 0; k < n; k++) { A[k][k] += lam; b[k] += lam * prior[k]; }
  return solveSym(A, b, n);
}

function solveRotations(R0, pairs, opts) {
  const n = R0.length;
  let R = R0.map((m) => m.slice());
  for (let it = 0; it < 4; it++) {
    const eds = [[], [], []];
    for (const pr of pairs) {
      const E = mulMM(mulMM(R[pr.i], pr.T), tr(R[pr.j]));
      const e = vecFromRot(E);
      for (let c = 0; c < 3; c++) eds[c].push({ i: pr.i, j: pr.j, e: e[c], w: pr.w });
    }
    const pri = R.map((Rk, k) => vecFromRot(mulMM(R0[k], tr(Rk))));
    const phi = [0, 1, 2].map((c) => solveGraph(n, eds[c], pri.map((v) => v[c]), c === 1 ? opts.priorYaw : opts.priorTilt));
    let maxStep = 0;
    R = R.map((Rk, k) => {
      const w = [phi[0][k], phi[1][k], phi[2][k]];
      maxStep = Math.max(maxStep, Math.hypot(w[0], w[1], w[2]));
      return mulMM(rotFromVec(w), Rk);
    });
    if (maxStep < 1e-5) break;
  }
  return R;
}

function estimateGains(frames, R, cam, pairs, pxFor = null) {
  // per-channel log ratios over each aligned overlap (linear light), then x_j - x_i = b_ij per channel
  const n = frames.length;
  const edges = [[], [], []];
  for (const pr of pairs) {
    const fi = frames[pr.i], fj = frames[pr.j];
    const Bi = basisFromMat(R[pr.i]), Bj = basisFromMat(R[pr.j]);
    const px = pxFor ? pxFor(pr.i, pr.j) : null;
    const sum = [0, 0, 0];
    let cnt = 0;
    for (let y = 1; y < fi.height - 1; y += 2) {
      const ny = 1 - 2 * y / (cam.h0 - 1);
      for (let x = 1; x < fi.width - 1; x += 2) {
        const oi = (y * fi.width + x) * 4;
        const ri = fi.rgba[oi], gi = fi.rgba[oi + 1], bi = fi.rgba[oi + 2];
        if (ri >= 245 || gi >= 245 || bi >= 245 || ri < 6 || gi < 6 || bi < 6) continue;
        const nx = 2 * x / (cam.w0 - 1) - 1;
        let dx = Bi.f[0] + nx * cam.tx * Bi.r[0] + ny * cam.ty * Bi.u[0];
        let dy = Bi.f[1] + nx * cam.tx * Bi.r[1] + ny * cam.ty * Bi.u[1];
        let dz = Bi.f[2] + nx * cam.tx * Bi.r[2] + ny * cam.ty * Bi.u[2];
        if (px) [dx, dy, dz] = proxyAim(dx, dy, dz, px);
        const c = Bj.f[0] * dx + Bj.f[1] * dy + Bj.f[2] * dz;
        if (c < 0.2) continue;
        const sx = ((Bj.r[0] * dx + Bj.r[1] * dy + Bj.r[2] * dz) / (c * cam.tx) + 1) * 0.5 * (cam.w0 - 1);
        const sy = (1 - (Bj.u[0] * dx + Bj.u[1] * dy + Bj.u[2] * dz) / (c * cam.ty)) * 0.5 * (cam.h0 - 1);
        if (sx < 1 || sy < 1 || sx > fj.width - 2 || sy > fj.height - 2) continue;
        const oj = (((sy + 0.5) | 0) * fj.width + ((sx + 0.5) | 0)) * 4;
        const rj = fj.rgba[oj], gj = fj.rgba[oj + 1], bj = fj.rgba[oj + 2];
        if (rj >= 245 || gj >= 245 || bj >= 245 || rj < 6 || gj < 6 || bj < 6) continue;
        const v = [Math.log(LIN[rj] / LIN[ri]), Math.log(LIN[gj] / LIN[gi]), Math.log(LIN[bj] / LIN[bi])];
        for (let k = 0; k < 3; k++) sum[k] += Math.max(-0.7, Math.min(0.7, v[k]));
        cnt++;
      }
    }
    if (cnt < 200) continue;
    for (let k = 0; k < 3; k++) edges[k].push({ i: pr.i, j: pr.j, e: sum[k] / cnt, w: Math.sqrt(cnt) });
  }
  if (edges[0].length < Math.max(2, n - 2)) return null;
  if (edges.some((ch) => ch.some((e) => !Number.isFinite(e.e)))) return null;
  const gains = [0, 1, 2].map((k) => {
    const x = solveGraph(n, edges[k], new Array(n).fill(0), 0.05);
    const m = x.reduce((a, v) => a + v, 0) / n;
    return x.map((v) => v - m);
  });
  return frames.map((_, f) => [Math.exp(gains[0][f]), Math.exp(gains[1][f]), Math.exp(gains[2][f])]);
}

function applyGains(frame, g) {
  const lut = [0, 1, 2].map((k) => {
    const t = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
      const l = LIN[v] / g[k];
      const s = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
      t[v] = Math.round(Math.max(0, Math.min(1, s)) * 255);
    }
    return t;
  });
  const out = new Uint8ClampedArray(frame.rgba.length);
  for (let o = 0; o < out.length; o += 4) {
    out[o] = lut[0][frame.rgba[o]]; out[o + 1] = lut[1][frame.rgba[o + 1]]; out[o + 2] = lut[2][frame.rgba[o + 2]];
    out[o + 3] = 255;
  }
  return out;
}

function relYawDeg(Bi, Bj) {
  // signed horizontal angle from camera i's forward to camera j's forward, measured in camera i's frame
  const x = Bi.r[0] * Bj.f[0] + Bi.r[1] * Bj.f[1] + Bi.r[2] * Bj.f[2];
  const z = Bi.f[0] * Bj.f[0] + Bi.f[1] * Bj.f[1] + Bi.f[2] * Bj.f[2];
  return Math.atan2(x, z) / DEG;
}

// ---------------------------------------------------------------- main entry
export function refineScanFramesForStitch(frames, opts = {}) {
  const t0 = Date.now();
  const o = {
    hfovTrusted: false,
    levels: 0, // 0 = auto: coarsest level ~64 px wide
    searchYawDeg: 10,
    searchPitchDeg: 3,
    priorYaw: 0.02,
    priorTilt: 0.6,
    minLam: 2e-4,
    ...opts,
  };
  const list = Array.isArray(frames) ? frames.filter((f) => f && f.rgba && f.width >= 32 && f.height >= 24) : [];
  const report = { n: list.length, ms: 0, hfovIn: null, hfovOut: null, loopClosed: false, pairs: [], gains: null, used: false };
  const fail = (reason) => ({ ok: false, frames, report: { ...report, reason, ms: Date.now() - t0 } });
  if (list.length < 3) return fail('too_few_frames');
  const w0 = list[0].width | 0, h0 = list[0].height | 0;
  if (list.some((f) => (f.width | 0) !== w0 || (f.height | 0) !== h0)) return fail('mixed_sizes');
  const hfovs = list.map((f) => Number(f.hfovDeg) || 68).sort((a, b) => a - b);
  let hfov = hfovs[hfovs.length >> 1];
  report.hfovIn = hfov;

  // order by measured yaw around the circle
  const order = list.map((f, k) => ({ k, yaw: ((Number(f.yawDeg) || 0) % 360 + 360) % 360 })).sort((a, b) => a.yaw - b.yaw).map((e) => e.k);
  const F = order.map((k) => list[k]);
  const n = F.length;
  const B0 = F.map((f) => basisFromEulerDeg(f.yawDeg, f.pitchDeg, f.rollDeg));
  const R0 = B0.map(matFromBasis);
  const levels = o.levels || (w0 >= 400 ? 4 : 3);
  const P = F.map((f) => buildPyramid(f, levels));
  const gaps = F.map((f, k) => {
    const nx = F[(k + 1) % n];
    return ((Number(nx.yawDeg) - Number(f.yawDeg)) % 360 + 360) % 360 || (k === n - 1 ? 360 : 0);
  });

  const runPairs = (hfovDeg, prev = null, finest = 0) => {
    const tx = Math.tan(hfovDeg * DEG * 0.5);
    const cam = { w0, h0, tx, ty: tx * h0 / w0 }; // same as stitchPoseFramesToErp (tanHalfY = tanHalfX * fh / fw)
    const pairs = [];
    for (let k = 0; k < n; k++) {
      const j = (k + 1) % n;
      if (n === 2 && k === 1) break;
      if (gaps[k] > hfovDeg - 8) continue; // no usable overlap
      const pv = prev ? prev.find((q) => q.i === k && q.ok) : null;
      const r = alignPair(P[k], P[j], B0[k], B0[j], cam, o, pv ? { M: pv.M, beta: pv.beta, score: pv.score } : null, finest);
      if (!r.ok) { pairs.push({ i: k, j, ok: false, reason: r.reason }); continue; }
      const T = mulMM(tr(R0[k]), mulMM(r.M, R0[j]));
      pairs.push({ i: k, j, ok: true, M: r.M, T, beta: r.beta, n: r.n, cost: r.cost, lam: r.lam, score: r.score,
        step: relYawDeg(B0[k], basisFromMat(mulMM(r.M, R0[j]))) });
    }
    return { cam, pairs };
  };

  // hfov estimation iterates on the 128-px level; one full-resolution pass follows from the last estimates
  let { cam, pairs } = runPairs(hfov, null, o.hfovTrusted ? 0 : 1);
  const good = (p) => p.ok && p.lam >= o.minLam && p.n >= 150 / (p.n > 0 && w0 > 200 ? 4 : 1) && p.cost < 0.02;
  report.loopClosed = n >= 6 && pairs.length === n && pairs.every(good);

  // field of view from the 360-degree loop: tan(true_step/2) = rho tan(est_step/2), sum of true steps = 360
  if (!o.hfovTrusted && report.loopClosed) {
    for (let pass = 0; pass < 3; pass++) {
      const steps = pairs.map((p) => Math.abs(p.step) * DEG);
      const total = (rho) => steps.reduce((a, s) => a + 2 * Math.atan(rho * Math.tan(s / 2)), 0);
      let lo = 0.6, hi = 1.7;
      for (let it = 0; it < 50; it++) { const mid = (lo + hi) / 2; if (total(mid) < 2 * Math.PI) lo = mid; else hi = mid; }
      const rho = (lo + hi) / 2;
      const next = 2 * Math.atan(rho * Math.tan(hfov * DEG / 2)) / DEG;
      if (!(next > 40 && next < 100) || Math.abs(next - hfov) < 0.05) break;
      const keep = { hfov, cam, pairs };
      hfov = next;
      ({ cam, pairs } = runPairs(hfov, pairs, 1));
      if (!pairs.every(good)) { ({ hfov, cam, pairs } = keep); break; }
    }
  }
  if (!o.hfovTrusted) ({ cam, pairs } = runPairs(hfov, pairs, 0));
  report.hfovOut = hfov;

  const usable = pairs.filter(good);
  report.pairs = pairs.map((p) => ({ i: order[p.i], j: order[p.j], ok: p.ok && good(p), n: p.n || 0, cost: p.cost ? +p.cost.toFixed(4) : null, lam: p.lam ? +p.lam.toExponential(2) : null, step: p.step ? +p.step.toFixed(2) : null, reason: p.reason }));
  if (usable.length < Math.max(2, Math.ceil(n * 0.5))) return fail('too_few_reliable_pairs');

  const R = solveRotations(R0, usable.map((p) => ({ i: p.i, j: p.j, T: p.T, w: Math.sqrt(p.n) })), o);
  // sanity: no frame moved more than 15 degrees
  const moved = R.map((Rk, k) => Math.hypot(...vecFromRot(mulMM(Rk, tr(R0[k])))) / DEG);
  report.maxMoveDeg = +Math.max(...moved).toFixed(2);
  if (report.maxMoveDeg > 15) return fail('implausible_correction');

  const gains = estimateGains(F, R, cam, usable);
  if (gains) {
    const inOrder = new Array(n);
    order.forEach((k, idx) => { inOrder[k] = gains[idx].map((v) => +v.toFixed(3)); });
    report.gains = inOrder; // per input frame [r, g, b] divisor
  }
  const outSorted = F.map((f, k) => {
    const e = eulerDegFromBasis(basisFromMat(R[k]));
    return { ...f, rgba: gains ? applyGains(f, gains[k]) : f.rgba, yawDeg: e.yawDeg, pitchDeg: e.pitchDeg, rollDeg: e.rollDeg, hfovDeg: hfov };
  });
  const out = new Array(n);
  order.forEach((k, idx) => { out[k] = outSorted[idx]; });
  report.used = true;
  report.ms = Date.now() - t0;
  return { ok: true, frames: out, report };
}

// ---- parallax proxy for sweeps with known camera centres (native ARKit world tracking)
// A handheld sweep turns the body, so the phone's camera centre circles ~0.2-0.4 m around the user; near walls and
// furniture then land degrees apart in neighbouring frames whatever the rotations. With each frame's centre known, the
// stitcher places every output direction on a proxy sphere around the panorama centre and looks it up from each
// frame's own centre (stitchPoseFramesToErp parallax option). Synthetic bench (4 agent-made rooms, swing 0.15 / 0.35 m):
// +3.4 dB PSNR on average over rotation-only stitching; aligning the rotations on the images instead only drifts them.

function sweepPrep(frames, centres) {
  const list = [];
  frames.forEach((f, k) => {
    const c = Array.isArray(centres) ? centres[k] : null;
    if (f && f.rgba && f.width >= 32 && f.height >= 24 && Array.isArray(c) && c.length >= 3 && c.slice(0, 3).every(Number.isFinite)) list.push({ f, k, c: c.slice(0, 3) });
  });
  if (list.length < 6) return null;
  const w0 = list[0].f.width | 0, h0 = list[0].f.height | 0;
  if (frames.some((f) => !f || (f.width | 0) !== w0 || (f.height | 0) !== h0)) return null;
  const m = [0, 1, 2].map((a) => list.reduce((acc, e) => acc + e.c[a], 0) / list.length);
  const spreadM = Math.sqrt(list.reduce((acc, e) => acc + (e.c[0] - m[0]) ** 2 + (e.c[1] - m[1]) ** 2 + (e.c[2] - m[2]) ** 2, 0) / list.length);
  list.sort((a, b) => ((Number(a.f.yawDeg) || 0) % 360 + 360) % 360 - ((Number(b.f.yawDeg) || 0) % 360 + 360) % 360);
  const n = list.length;
  const hfovs = list.map((e) => Number(e.f.hfovDeg) || 68).sort((a, b) => a - b);
  const hfov = hfovs[n >> 1], tx = Math.tan(hfov * DEG * 0.5);
  const gaps = list.map((e, k) => {
    const nx = list[(k + 1) % n].f;
    return ((Number(nx.yawDeg) - Number(e.f.yawDeg)) % 360 + 360) % 360 || (k === n - 1 ? 360 : 0);
  });
  return { list, n, w0, h0, hfov, cam: { w0, h0, tx, ty: tx * h0 / w0 }, spreadM, gaps,
    B: list.map((e) => basisFromEulerDeg(e.f.yawDeg, e.f.pitchDeg, e.f.rollDeg)) };
}

/**
 * Proxy sphere radius for a sweep with known camera centres: the radius that best explains every neighbour overlap
 * under the sensor rotations (ZNCC of log luminance on the ~128-px level, 12 candidates 0.7-30 m, parabolic refinement
 * in log radius). centres: [x, y, z] metres per frame, same world axes as the poses, relative to the panorama centre.
 * Returns { radiusM, spreadM, scores, ms } or null when centres are missing, sizes differ, fewer than 6 frames, or the
 * phone turned in place (centres within minSpreadM: rotation-only stitching is already exact).
 */
export function estimateProxyRadius(frames, centres, { minSpreadM = 0.03 } = {}) {
  const t0 = Date.now();
  const S = Array.isArray(frames) ? sweepPrep(frames, centres) : null;
  if (!S || S.spreadM < minSpreadM) return null;
  const { list, n, cam, gaps, B } = S;
  const lv0 = buildPyramid(list[0].f, 4);
  const lvIdx = Math.max(0, lv0.findIndex((lv) => lv.w <= 160));
  const L = list.map((e, k) => (k === 0 ? lv0 : buildPyramid(e.f, lvIdx + 1))[lvIdx]);
  const cands = [0.7, 0.9, 1.15, 1.5, 1.9, 2.5, 3.2, 4.2, 5.5, 7.5, 10, 30];
  const score = (r) => {
    let sum = 0, wsum = 0;
    for (let k = 0; k < n; k++) {
      const j = (k + 1) % n;
      if (gaps[k] > S.hfov - 8) continue;
      const z = zncc(L[k], L[j], levelRays(L[k], B[k], cam, { ci: list[k].c, cj: list[j].c, Dm: r }), B[j], cam);
      if (z.score > -1) { sum += z.score * Math.sqrt(z.n); wsum += Math.sqrt(z.n); }
    }
    return wsum > 0 ? sum / wsum : -2;
  };
  const sc = cands.map(score);
  let b = 0;
  for (let k = 1; k < sc.length; k++) if (sc[k] > sc[b]) b = k;
  if (!(sc[b] > 0.2)) return null; // overlaps do not match at any depth (textureless or broken sweep)
  let radiusM = cands[b];
  if (b > 0 && b < sc.length - 1) {
    const den = sc[b - 1] - 2 * sc[b] + sc[b + 1];
    if (den < 0) {
      const t = Math.max(-0.5, Math.min(0.5, 0.5 * (sc[b - 1] - sc[b + 1]) / den));
      const la = Math.log(cands[b - 1]), lb = Math.log(cands[b]), lc = Math.log(cands[b + 1]);
      radiusM = Math.exp(t < 0 ? lb + t * (lb - la) : lb + t * (lc - lb));
    }
  }
  return { radiusM: +radiusM.toFixed(3), spreadM: +S.spreadM.toFixed(3), scores: cands.map((r, k) => [r, +sc[k].toFixed(4)]), ms: Date.now() - t0 };
}

/**
 * Exposure / white-balance correction for a native sweep that keeps the sensor rotations (auto-exposure not locked):
 * per-channel gains from the neighbour overlaps seen through the parallax proxy. Returns { ok, frames, gains } with
 * gains per input frame [r, g, b] (divisors); frames unchanged when there are too few usable overlaps.
 */
export function correctScanGainsWithProxy(frames, centres, radiusM) {
  const S = Array.isArray(frames) ? sweepPrep(frames, centres) : null;
  if (!S || !(radiusM > 0.3)) return { ok: false, frames, gains: null };
  const { list, n, cam, gaps } = S;
  const R = S.B.map(matFromBasis);
  const pairs = [];
  for (let k = 0; k < n; k++) if (gaps[k] <= S.hfov - 8) pairs.push({ i: k, j: (k + 1) % n });
  const gains = estimateGains(list.map((e) => e.f), R, cam, pairs, (i, j) => ({ ci: list[i].c, cj: list[j].c, Dm: radiusM }));
  if (!gains) return { ok: false, frames, gains: null };
  const out = frames.slice(), inOrder = new Array(frames.length).fill(null);
  list.forEach((e, idx) => { out[e.k] = { ...e.f, rgba: applyGains(e.f, gains[idx]) }; inOrder[e.k] = gains[idx].map((v) => +v.toFixed(3)); });
  return { ok: true, frames: out, gains: inOrder };
}

/**
 * Room-box depth for a sweep with known camera centres: one horizontal wall distance per azimuth column, found by
 * plane-sweep stereo over the whole wall band (|elevation| <= bandDeg) so every decision pools ~26 rows x 5 columns of
 * overlap samples, then closed by the floor plane (floorY, metres below the panorama centre, e.g. ARKit's plane) and a
 * ceiling plane. depth(az, el) = min(wall(az) / cos(el), floor, ceiling). Unconfident columns are interpolated around
 * the circle in log distance, then a 5-tap circular median. Returns { width, height, metres, walls (Float32Array per
 * column, metres), confident (fraction of columns), ms } or null. Frames should already be exposure-matched.
 */
export function estimateScanRoomDepth(frames, centres, { floorY = -1.35, ceilY = null, width = 256, height = 128, bandDeg = 18 } = {}) {
  const t0 = Date.now();
  const S = Array.isArray(frames) ? sweepPrep(frames, centres) : null;
  if (!S) return null;
  const { list, n, cam } = S;
  const lv0 = buildPyramid(list[0].f, 4);
  const lvIdx = Math.max(0, lv0.findIndex((lv) => lv.w <= 300));
  const L = list.map((e, k) => (k === 0 ? lv0 : buildPyramid(e.f, lvIdx + 1))[lvIdx]);
  const { w: lw, h: lh, s } = L[0];
  const kxs = (cam.w0 - 1) * 0.5, kys = (cam.h0 - 1) * 0.5, off = (s - 1) * 0.5;
  const W = width | 0, H = height | 0;
  if (W < 16 || H < 8) return null;
  const fy = Math.min(-0.5, Number(floorY) || -1.35);
  const cy = Number.isFinite(Number(ceilY)) && Number(ceilY) > 0.3 ? Number(ceilY) : Math.min(2.35, Math.max(1.15, 2.75 + fy));
  const planeDepth = (D, el) => {
    let d = D / Math.max(0.05, Math.cos(el));
    if (el < -1e-3) d = Math.min(d, fy / Math.sin(el));
    if (el > 1e-3) d = Math.min(d, cy / Math.sin(el));
    return d;
  };
  const cands = []; for (let k = 0; k < 20; k++) cands.push(0.6 * Math.pow(25, k / 19));
  const K = cands.length;
  const rows = [];
  for (let y = 0; y < H; y++) { const el = (0.5 - (y + 0.5) / H) * Math.PI; if (Math.abs(el) <= bandDeg * DEG) rows.push({ y, el }); }
  const raw = new Float32Array(W * K).fill(NaN), cnt = new Float32Array(W * K);
  const vals = new Float32Array(n);
  for (let x = 0; x < W; x++) {
    const az = ((x + 0.5) / W - 0.5) * 2 * Math.PI, sa = Math.sin(az), ca = -Math.cos(az);
    for (let k = 0; k < K; k++) {
      let sum = 0, num = 0;
      for (const { el } of rows) {
        const d = planeDepth(cands[k], el), ce = Math.cos(el);
        const px = d * sa * ce, py = d * Math.sin(el), pz = d * ca * ce;
        let m = 0;
        for (let i = 0; i < n; i++) {
          const c = list[i].c, B = S.B[i];
          const vx = px - c[0], vy = py - c[1], vz = pz - c[2];
          const cz = B.f[0] * vx + B.f[1] * vy + B.f[2] * vz;
          if (cz <= 0.05) continue;
          const a = B.r[0] * vx + B.r[1] * vy + B.r[2] * vz, b = B.u[0] * vx + B.u[1] * vy + B.u[2] * vz;
          const kx = ((a / (cz * cam.tx) + 1) * kxs - off) / s, ky = ((1 - b / (cz * cam.ty)) * kys - off) / s;
          if (kx < 0 || ky < 0 || kx > lw - 1.001 || ky > lh - 1.001) continue;
          if (L[i].S[((ky + 0.5) | 0) * lw + ((kx + 0.5) | 0)]) continue;
          vals[m++] = bilin(L[i].L, lw, kx, ky);
        }
        for (let a = 0; a < m; a++) for (let b = a + 1; b < m; b++) { sum += Math.min(0.3, Math.abs(vals[a] - vals[b])); num++; }
      }
      if (num >= 8) { raw[x * K + k] = sum / num; cnt[x * K + k] = num; }
    }
  }
  // pool +-2 columns, winner with a distinctness confidence, parabola in log distance
  const lr = Math.log(cands[1] / cands[0]);
  const logW = new Float32Array(W).fill(NaN);
  let confident = 0;
  for (let x = 0; x < W; x++) {
    const agg = new Float32Array(K).fill(NaN);
    for (let k = 0; k < K; k++) {
      let sum = 0, num = 0;
      for (let dx = -2; dx <= 2; dx++) { const q = ((x + dx + W) % W) * K + k; if (!Number.isNaN(raw[q])) { sum += raw[q] * cnt[q]; num += cnt[q]; } }
      if (num > 0) agg[k] = sum / num;
    }
    let best = -1, bv = Infinity, mean = 0, c = 0;
    for (let k = 0; k < K; k++) { if (Number.isNaN(agg[k])) continue; mean += agg[k]; c++; if (agg[k] < bv) { bv = agg[k]; best = k; } }
    if (c < 6 || best < 0) continue;
    mean /= c;
    if ((mean - bv) / (mean + 1e-3) < 0.15) continue;
    let ld = Math.log(cands[best]);
    if (best > 0 && best < K - 1 && !Number.isNaN(agg[best - 1]) && !Number.isNaN(agg[best + 1])) {
      const den = agg[best - 1] - 2 * bv + agg[best + 1];
      if (den > 1e-9) ld += lr * Math.max(-0.5, Math.min(0.5, 0.5 * (agg[best - 1] - agg[best + 1]) / den));
    }
    logW[x] = ld; confident++;
  }
  if (confident < W * 0.25) return null;
  // interpolate unconfident columns around the circle, then a 5-tap circular median
  const filled = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    if (!Number.isNaN(logW[x])) { filled[x] = logW[x]; continue; }
    let a = 1, b = 1;
    while (Number.isNaN(logW[(x - a + W) % W])) a++;
    while (Number.isNaN(logW[(x + b) % W])) b++;
    filled[x] = (logW[(x - a + W) % W] * b + logW[(x + b) % W] * a) / (a + b);
  }
  const walls = new Float32Array(W), win = new Float32Array(5);
  for (let x = 0; x < W; x++) { for (let d = -2; d <= 2; d++) win[d + 2] = filled[(x + d + W) % W]; win.sort(); walls[x] = Math.exp(win[2]); }
  const metres = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const el = (0.5 - (y + 0.5) / H) * Math.PI;
    for (let x = 0; x < W; x++) metres[y * W + x] = planeDepth(walls[x], el);
  }
  return { width: W, height: H, metres, walls, floorY: fy, ceilY: cy, confident: +(confident / W).toFixed(3), ms: Date.now() - t0 };
}
