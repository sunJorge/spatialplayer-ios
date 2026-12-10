import * as e from "three";
import { Color as t, FileLoader as n, Loader as r, Matrix4 as i, Quaternion as a, Vector3 as o } from "three";
import { SPARK_WASM_B64_0 } from "./spark-wasm-0.js";
import { SPARK_WASM_B64_1 } from "./spark-wasm-1.js";
const _sparkFsqCam = new e.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const _sparkFsqGeo = new e.BufferGeometry();
_sparkFsqGeo.setAttribute("position", new e.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
_sparkFsqGeo.setAttribute("uv", new e.Float32BufferAttribute([0, 2, 0, 0, 2, 0], 2));
class s {
  constructor(m) { this._mesh = new e.Mesh(_sparkFsqGeo, m); }
  dispose() { this._mesh.geometry.dispose(); }
  render(r) { r.render(this._mesh, _sparkFsqCam); }
  get material() { return this._mesh.material; }
  set material(v) { this._mesh.material = v; }
}
//#region \0rolldown/runtime.js
var c = Object.defineProperty, l = (e, t) => {
	let n = {};
	for (var r in e) c(n, r, {
		get: e[r],
		enumerable: !0
	});
	return t || c(n, Symbol.toStringTag, { value: "Module" }), n;
}, u = Uint8Array, d = Uint16Array, f = Int32Array, p = new u([
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	1,
	1,
	1,
	1,
	2,
	2,
	2,
	2,
	3,
	3,
	3,
	3,
	4,
	4,
	4,
	4,
	5,
	5,
	5,
	5,
	0,
	0,
	0,
	0
]), m = new u([
	0,
	0,
	0,
	0,
	1,
	1,
	2,
	2,
	3,
	3,
	4,
	4,
	5,
	5,
	6,
	6,
	7,
	7,
	8,
	8,
	9,
	9,
	10,
	10,
	11,
	11,
	12,
	12,
	13,
	13,
	0,
	0
]), h = new u([
	16,
	17,
	18,
	0,
	8,
	7,
	9,
	6,
	10,
	5,
	11,
	4,
	12,
	3,
	13,
	2,
	14,
	1,
	15
]), g = function(e, t) {
	for (var n = new d(31), r = 0; r < 31; ++r) n[r] = t += 1 << e[r - 1];
	for (var i = new f(n[30]), r = 1; r < 30; ++r) for (var a = n[r]; a < n[r + 1]; ++a) i[a] = a - n[r] << 5 | r;
	return {
		b: n,
		r: i
	};
}, _ = g(p, 2), v = _.b, y = _.r;
v[28] = 258, y[258] = 28;
var b = g(m, 0), ee = b.b;
b.r;
for (var x = new d(32768), S = 0; S < 32768; ++S) {
	var C = (S & 43690) >> 1 | (S & 21845) << 1;
	C = (C & 52428) >> 2 | (C & 13107) << 2, C = (C & 61680) >> 4 | (C & 3855) << 4, x[S] = ((C & 65280) >> 8 | (C & 255) << 8) >> 1;
}
for (var te = (function(e, t, n) {
	for (var r = e.length, i = 0, a = new d(t); i < r; ++i) e[i] && ++a[e[i] - 1];
	var o = new d(t);
	for (i = 1; i < t; ++i) o[i] = o[i - 1] + a[i - 1] << 1;
	var s;
	if (n) {
		s = new d(1 << t);
		var c = 15 - t;
		for (i = 0; i < r; ++i) if (e[i]) for (var l = i << 4 | e[i], u = t - e[i], f = o[e[i] - 1]++ << u, p = f | (1 << u) - 1; f <= p; ++f) s[x[f] >> c] = l;
	} else for (s = new d(r), i = 0; i < r; ++i) e[i] && (s[i] = x[o[e[i] - 1]++] >> 15 - e[i]);
	return s;
}), w = new u(288), S = 0; S < 144; ++S) w[S] = 8;
for (var S = 144; S < 256; ++S) w[S] = 9;
for (var S = 256; S < 280; ++S) w[S] = 7;
for (var S = 280; S < 288; ++S) w[S] = 8;
for (var ne = new u(32), S = 0; S < 32; ++S) ne[S] = 5;
var re = /*#__PURE__*/ te(w, 9, 1), ie = /*#__PURE__*/ te(ne, 5, 1), ae = function(e) {
	for (var t = e[0], n = 1; n < e.length; ++n) e[n] > t && (t = e[n]);
	return t;
}, oe = function(e, t, n) {
	var r = t / 8 | 0;
	return (e[r] | e[r + 1] << 8) >> (t & 7) & n;
}, se = function(e, t) {
	var n = t / 8 | 0;
	return (e[n] | e[n + 1] << 8 | e[n + 2] << 16) >> (t & 7);
}, ce = function(e) {
	return (e + 7) / 8 | 0;
}, le = function(e, t, n) {
	return (t == null || t < 0) && (t = 0), (n == null || n > e.length) && (n = e.length), new u(e.subarray(t, n));
}, ue = [
	"unexpected EOF",
	"invalid block type",
	"invalid length/literal",
	"invalid distance",
	"stream finished",
	"no stream handler",
	,
	"no callback",
	"invalid UTF-8 data",
	"extra field too long",
	"date not in range 1980-2099",
	"filename too long",
	"stream finishing",
	"invalid zip data"
], T = function(e, t, n) {
	var r = Error(t || ue[e]);
	if (r.code = e, Error.captureStackTrace && Error.captureStackTrace(r, T), !n) throw r;
	return r;
}, de = function(e, t, n, r) {
	var i = e.length, a = r ? r.length : 0;
	if (!i || t.f && !t.l) return n || new u(0);
	var o = !n, s = o || t.i != 2, c = t.i;
	o && (n = new u(i * 3));
	var l = function(e) {
		var t = n.length;
		if (e > t) {
			var r = new u(Math.max(t * 2, e));
			r.set(n), n = r;
		}
	}, d = t.f || 0, f = t.p || 0, g = t.b || 0, _ = t.l, y = t.d, b = t.m, x = t.n, S = i * 8;
	do {
		if (!_) {
			d = oe(e, f, 1);
			var C = oe(e, f + 1, 3);
			if (f += 3, !C) {
				var w = ce(f) + 4, ne = e[w - 4] | e[w - 3] << 8, ue = w + ne;
				if (ue > i) {
					c && T(0);
					break;
				}
				s && l(g + ne), n.set(e.subarray(w, ue), g), t.b = g += ne, t.p = f = ue * 8, t.f = d;
				continue;
			}
			if (C == 1) _ = re, y = ie, b = 9, x = 5;
			else if (C == 2) {
				var de = oe(e, f, 31) + 257, fe = oe(e, f + 10, 15) + 4, pe = de + oe(e, f + 5, 31) + 1;
				f += 14;
				for (var E = new u(pe), me = new u(19), he = 0; he < fe; ++he) me[h[he]] = oe(e, f + he * 3, 7);
				f += fe * 3;
				for (var ge = ae(me), _e = (1 << ge) - 1, ve = te(me, ge, 1), he = 0; he < pe;) {
					var ye = ve[oe(e, f, _e)];
					f += ye & 15;
					var w = ye >> 4;
					if (w < 16) E[he++] = w;
					else {
						var be = 0, xe = 0;
						for (w == 16 ? (xe = 3 + oe(e, f, 3), f += 2, be = E[he - 1]) : w == 17 ? (xe = 3 + oe(e, f, 7), f += 3) : w == 18 && (xe = 11 + oe(e, f, 127), f += 7); xe--;) E[he++] = be;
					}
				}
				var Se = E.subarray(0, de), Ce = E.subarray(de);
				b = ae(Se), x = ae(Ce), _ = te(Se, b, 1), y = te(Ce, x, 1);
			} else T(1);
			if (f > S) {
				c && T(0);
				break;
			}
		}
		s && l(g + 131072);
		for (var we = (1 << b) - 1, Te = (1 << x) - 1, Ee = f;; Ee = f) {
			var be = _[se(e, f) & we], De = be >> 4;
			if (f += be & 15, f > S) {
				c && T(0);
				break;
			}
			if (be || T(2), De < 256) n[g++] = De;
			else if (De == 256) {
				Ee = f, _ = null;
				break;
			} else {
				var Oe = De - 254;
				if (De > 264) {
					var he = De - 257, ke = p[he];
					Oe = oe(e, f, (1 << ke) - 1) + v[he], f += ke;
				}
				var Ae = y[se(e, f) & Te], je = Ae >> 4;
				Ae || T(3), f += Ae & 15;
				var Ce = ee[je];
				if (je > 3) {
					var ke = m[je];
					Ce += se(e, f) & (1 << ke) - 1, f += ke;
				}
				if (f > S) {
					c && T(0);
					break;
				}
				s && l(g + 131072);
				var D = g + Oe;
				if (g < Ce) {
					var O = a - Ce, Me = Math.min(Ce, D);
					for (O + g < 0 && T(3); g < Me; ++g) n[g] = r[O + g];
				}
				for (; g < D; ++g) n[g] = n[g - Ce];
			}
		}
		t.l = _, t.p = Ee, t.b = g, t.f = d, _ && (d = 1, t.m = b, t.d = y, t.n = x);
	} while (!d);
	return g != n.length && o ? le(n, 0, g) : n.subarray(0, g);
}, fe = /*#__PURE__*/ new u(0), pe = function(e, t) {
	return e[t] | e[t + 1] << 8;
}, E = function(e, t) {
	return (e[t] | e[t + 1] << 8 | e[t + 2] << 16 | e[t + 3] << 24) >>> 0;
}, me = function(e, t) {
	return E(e, t) + E(e, t + 4) * 4294967296;
}, he = function(e) {
	(e[0] != 31 || e[1] != 139 || e[2] != 8) && T(6, "invalid gzip data");
	var t = e[3], n = 10;
	t & 4 && (n += (e[10] | e[11] << 8) + 2);
	for (var r = (t >> 3 & 1) + (t >> 4 & 1); r > 0; r -= !e[n++]);
	return n + (t & 2);
}, ge = /* @__PURE__ */ function() {
	function e(e, t) {
		typeof e == "function" && (t = e, e = {}), this.ondata = t;
		var n = e && e.dictionary && e.dictionary.subarray(-32768);
		this.s = {
			i: 0,
			b: n ? n.length : 0
		}, this.o = new u(32768), this.p = new u(0), n && this.o.set(n);
	}
	return e.prototype.e = function(e) {
		if (this.ondata || T(5), this.d && T(4), !this.p.length) this.p = e;
		else if (e.length) {
			var t = new u(this.p.length + e.length);
			t.set(this.p), t.set(e, this.p.length), this.p = t;
		}
	}, e.prototype.c = function(e) {
		this.s.i = +(this.d = e || !1);
		var t = this.s.b, n = de(this.p, this.s, this.o);
		this.ondata(le(n, t, this.s.b), this.d), this.o = le(n, this.s.b - 32768), this.s.b = this.o.length, this.p = le(this.p, this.s.p / 8 | 0), this.s.p &= 7;
	}, e.prototype.push = function(e, t) {
		this.e(e), this.c(t);
	}, e;
}();
function _e(e, t) {
	return de(e, { i: 2 }, t && t.out, t && t.dictionary);
}
var ve = /* @__PURE__ */ function() {
	function e(e, t) {
		this.v = 1, this.r = 0, ge.call(this, e, t);
	}
	return e.prototype.push = function(e, t) {
		if (ge.prototype.e.call(this, e), this.r += e.length, this.v) {
			var n = this.p.subarray(this.v - 1), r = n.length > 3 ? he(n) : 4;
			if (r > n.length) {
				if (!t) return;
			} else this.v > 1 && this.onmember && this.onmember(this.r - n.length);
			this.p = n.subarray(r), this.v = 0;
		}
		ge.prototype.c.call(this, t), this.s.f && !this.s.l && !t && (this.v = ce(this.s.p) + 9, this.s = { i: 0 }, this.o = new u(0), this.push(new u(0), t));
	}, e;
}(), ye = typeof TextDecoder < "u" && /*#__PURE__*/ new TextDecoder();
try {
	ye.decode(fe, { stream: !0 });
} catch {}
var be = function(e) {
	for (var t = "", n = 0;;) {
		var r = e[n++], i = (r > 127) + (r > 223) + (r > 239);
		if (n + i > e.length) return {
			s: t,
			r: le(e, n - 1)
		};
		i ? i == 3 ? (r = ((r & 15) << 18 | (e[n++] & 63) << 12 | (e[n++] & 63) << 6 | e[n++] & 63) - 65536, t += String.fromCharCode(55296 | r >> 10, 56320 | r & 1023)) : i & 1 ? t += String.fromCharCode((r & 31) << 6 | e[n++] & 63) : t += String.fromCharCode((r & 15) << 12 | (e[n++] & 63) << 6 | e[n++] & 63) : t += String.fromCharCode(r);
	}
};
function xe(e, t) {
	if (t) {
		for (var n = "", r = 0; r < e.length; r += 16384) n += String.fromCharCode.apply(null, e.subarray(r, r + 16384));
		return n;
	}
	if (ye) return ye.decode(e);
	var i = be(e), a = i.s, n = i.r;
	return n.length && T(8), a;
}
var Se = function(e, t) {
	return t + 30 + pe(e, t + 26) + pe(e, t + 28);
}, Ce = function(e, t, n) {
	var r = pe(e, t + 28), i = xe(e.subarray(t + 46, t + 46 + r), !(pe(e, t + 8) & 2048)), a = t + 46 + r, o = E(e, t + 20), s = n && o == 4294967295 ? we(e, a) : [
		o,
		E(e, t + 24),
		E(e, t + 42)
	], c = s[0], l = s[1], u = s[2];
	return [
		pe(e, t + 10),
		c,
		l,
		i,
		a + pe(e, t + 30) + pe(e, t + 32),
		u
	];
}, we = function(e, t) {
	for (; pe(e, t) != 1; t += 4 + pe(e, t + 2));
	return [
		me(e, t + 12),
		me(e, t + 4),
		me(e, t + 20)
	];
};
function Te(e, t) {
	for (var n = {}, r = e.length - 22; E(e, r) != 101010256; --r) (!r || e.length - r > 65558) && T(13);
	var i = pe(e, r + 8);
	if (!i) return {};
	var a = E(e, r + 16), o = a == 4294967295 || i == 65535;
	if (o) {
		var s = E(e, r - 12);
		o = E(e, s) == 101075792, o && (i = E(e, s + 32), a = E(e, s + 48));
	}
	for (var c = t && t.filter, l = 0; l < i; ++l) {
		var d = Ce(e, a, o), f = d[0], p = d[1], m = d[2], h = d[3], g = d[4], _ = d[5], v = Se(e, _);
		a = g, (!c || c({
			name: h,
			size: p,
			originalSize: m,
			compression: f
		})) && (f ? f == 8 ? n[h] = _e(e.subarray(v, v + p), { out: new u(m) }) : T(14, "unknown compression type " + f) : n[h] = le(e, v, v + p));
	}
	return n;
}
//#endregion
//#region src/defines.ts
var Ee = /* @__PURE__ */ l({
	DEFAULT_SPLAT_ENCODING: () => Le,
	LN_SCALE_MAX: () => 9,
	LN_SCALE_MIN: () => -12,
	LN_SCALE_ZERO: () => -30,
	SCALE_MAX: () => Ae,
	SCALE_MIN: () => ke,
	SCALE_ZERO: () => je,
	SPLAT_TEX_DEPTH: () => Me,
	SPLAT_TEX_DEPTH_BITS: () => 11,
	SPLAT_TEX_DEPTH_MASK: () => Fe,
	SPLAT_TEX_HEIGHT: () => O,
	SPLAT_TEX_HEIGHT_BITS: () => 11,
	SPLAT_TEX_HEIGHT_MASK: () => Pe,
	SPLAT_TEX_LAYER_BITS: () => 22,
	SPLAT_TEX_MIN_HEIGHT: () => 1,
	SPLAT_TEX_WIDTH: () => D,
	SPLAT_TEX_WIDTH_BITS: () => 11,
	SPLAT_TEX_WIDTH_MASK: () => Ne,
	SplatFileType: () => Ie
}), De = -12, Oe = 9, ke = Math.exp(-12), Ae = Math.exp(9), je = Math.exp(-30), D = 2048, O = 2048, Me = 2048, Ne = 2047, Pe = 2047, Fe = 2047, Ie = /* @__PURE__ */ function(e) {
	return e.PLY = "ply", e.SPZ = "spz", e.SPLAT = "splat", e.KSPLAT = "ksplat", e.PCSOGS = "pcsogs", e.PCSOGSZIP = "pcsogszip", e.RAD = "rad", e;
}({}), Le = {
	rgbMin: 0,
	rgbMax: 1,
	lnScaleMin: -12,
	lnScaleMax: 9,
	sh1Max: 1,
	sh2Max: 1,
	sh3Max: 1,
	lodOpacity: !1
};
//#endregion
//#region src/dyno/types.ts
function Re(e) {
	return e === "bool" || e === "bvec2" || e === "bvec3" || e === "bvec4";
}
function ze(e) {
	return e === "int" || e === "uint" || e === "float";
}
function k(e) {
	return e === "int" || e === "ivec2" || e === "ivec3" || e === "ivec4";
}
function A(e) {
	return e === "uint" || e === "uvec2" || e === "uvec3" || e === "uvec4";
}
function Be(e) {
	return e === "float" || e === "vec2" || e === "vec3" || e === "vec4";
}
function Ve(e) {
	return e === "mat2" || e === "mat2x2" || e === "mat2x3" || e === "mat2x4" || e === "mat3" || e === "mat3x2" || e === "mat3x3" || e === "mat3x4" || e === "mat4" || e === "mat4x2" || e === "mat4x3" || e === "mat4x4";
}
function He(e) {
	return Be(e) || Ve(e);
}
function Ue(e) {
	return e === "vec2" || e === "ivec2" || e === "uvec2";
}
function We(e) {
	return e === "vec3" || e === "ivec3" || e === "uvec3";
}
function Ge(e) {
	return e === "vec4" || e === "ivec4" || e === "uvec4";
}
function Ke(e) {
	return Ue(e) || We(e) || Ge(e);
}
function qe(e) {
	return e === "mat2" || e === "mat2x2";
}
function Je(e) {
	return e === "mat3" || e === "mat3x3";
}
function Ye(e) {
	return e === "mat4" || e === "mat4x4";
}
function Xe(e) {
	switch (e) {
		case "vec2": return "float";
		case "vec3": return "float";
		case "vec4": return "float";
		case "ivec2": return "int";
		case "ivec3": return "int";
		case "ivec4": return "int";
		case "uvec2": return "uint";
		case "uvec3": return "uint";
		case "uvec4": return "uint";
		default: throw Error(`Invalid vector type: ${e}`);
	}
}
function Ze(e) {
	switch (e) {
		case "vec2":
		case "ivec2":
		case "uvec2": return 2;
		case "vec3":
		case "ivec3":
		case "uvec3": return 3;
		case "vec4":
		case "ivec4":
		case "uvec4": return 4;
		default: throw Error(`Invalid vector type: ${e}`);
	}
}
function Qe(e) {
	if (ze(e)) return "float";
	if (Ue(e)) return "vec2";
	if (We(e)) return "vec3";
	if (Ge(e)) return "vec4";
	throw Error(`Invalid vector type: ${e}`);
}
function $e(e) {
	if (ze(e)) return "uint";
	if (Ue(e)) return "uvec2";
	if (We(e)) return "uvec3";
	if (Ge(e)) return "uvec4";
	throw Error(`Invalid vector type: ${e}`);
}
function et(e) {
	if (ze(e)) return "int";
	if (Ue(e)) return "ivec2";
	if (We(e)) return "ivec3";
	if (Ge(e)) return "ivec4";
	throw Error(`Invalid vector type: ${e}`);
}
function tt(e) {
	if (typeof e == "string") return e;
	if (typeof e == "object" && e.type) return e.type;
	throw Error(`Invalid DynoType: ${String(e)}`);
}
function j(e) {
	return Math.trunc(e).toString();
}
function M(e) {
	return `${Math.max(0, Math.trunc(e)).toString()}u`;
}
function N(e) {
	return e === Infinity ? "INFINITY" : e === -Infinity ? "-INFINITY" : Number.isInteger(e) ? e.toFixed(1) : e.toString();
}
//#endregion
//#region src/dyno/value.ts
function P(e) {
	return e instanceof nt ? e.type : e.dynoOut().type;
}
var nt = class {
	constructor(e) {
		this.__isDynoValue = !0, this.type = e;
	}
}, F = class extends nt {
	constructor(e, t) {
		super(e.outTypes[t]), this.dyno = e, this.key = t;
	}
}, rt = class extends nt {
	constructor(e, t) {
		super(e), this.literal = t;
	}
	getLiteral() {
		return this.literal;
	}
};
function it(e, t) {
	return new rt(e, t);
}
var at = class extends rt {
	constructor(e, t) {
		super(e, ""), this.value = t;
	}
	getLiteral() {
		let { type: t, value: n } = this;
		switch (t) {
			case "bool": return n ? "true" : "false";
			case "uint": return M(n);
			case "int": return j(n);
			case "float": return N(n);
			case "bvec2": {
				let e = n;
				return `bvec2(${e[0]}, ${e[1]})`;
			}
			case "uvec2": {
				if (n instanceof e.Vector2) return `uvec2(${M(n.x)}, ${M(n.y)})`;
				let t = n;
				return `uvec2(${M(t[0])}, ${M(t[1])})`;
			}
			case "ivec2": {
				if (n instanceof e.Vector2) return `ivec2(${j(n.x)}, ${j(n.y)})`;
				let t = n;
				return `ivec2(${j(t[0])}, ${j(t[1])})`;
			}
			case "vec2": {
				if (n instanceof e.Vector2) return `vec2(${N(n.x)}, ${N(n.y)})`;
				let t = n;
				return `vec2(${N(t[0])}, ${N(t[1])})`;
			}
			case "bvec3": {
				let e = n;
				return `bvec3(${e[0]}, ${e[1]}, ${e[2]})`;
			}
			case "uvec3": {
				if (n instanceof e.Vector3) return `uvec3(${M(n.x)}, ${M(n.y)}, ${M(n.z)})`;
				let t = n;
				return `uvec3(${M(t[0])}, ${M(t[1])}, ${M(t[2])})`;
			}
			case "ivec3": {
				if (n instanceof e.Vector3) return `ivec3(${j(n.x)}, ${j(n.y)}, ${j(n.z)})`;
				let t = n;
				return `ivec3(${j(t[0])}, ${j(t[1])}, ${j(t[2])})`;
			}
			case "vec3": {
				if (n instanceof e.Vector3) return `vec3(${N(n.x)}, ${N(n.y)}, ${N(n.z)})`;
				let t = n;
				return `vec3(${N(t[0])}, ${N(t[1])}, ${N(t[2])})`;
			}
			case "bvec4": {
				let e = n;
				return `bvec4(${e[0]}, ${e[1]}, ${e[2]}, ${e[3]})`;
			}
			case "uvec4": {
				if (n instanceof e.Vector4) return `uvec4(${M(n.x)}, ${M(n.y)}, ${M(n.z)}, ${M(n.w)})`;
				let t = n;
				return `uvec4(${M(t[0])}, ${M(t[1])}, ${M(t[2])}, ${M(t[3])})`;
			}
			case "ivec4": {
				if (n instanceof e.Vector4) return `ivec4(${j(n.x)}, ${j(n.y)}, ${j(n.z)}, ${j(n.w)})`;
				let t = n;
				return `ivec4(${j(t[0])}, ${j(t[1])}, ${j(t[2])}, ${j(t[3])})`;
			}
			case "vec4": {
				if (n instanceof e.Vector4 || n instanceof e.Quaternion) return `vec4(${N(n.x)}, ${N(n.y)}, ${N(n.z)}, ${N(n.w)})`;
				let t = n;
				return `vec4(${N(t[0])}, ${N(t[1])}, ${N(t[2])}, ${N(t[3])})`;
			}
			case "mat2":
			case "mat2x2": {
				let r = n, i = r instanceof e.Matrix2 ? r.elements : n;
				return `${t}(${[
					,
					,
					,
					,
				].fill(0).map((e, t) => N(i[t])).join(", ")})`;
			}
			case "mat2x3": {
				let e = n;
				return `${t}(${[
					,
					,
					,
					,
					,
					,
				].fill(0).map((t, n) => N(e[n])).join(", ")})`;
			}
			case "mat2x4": {
				let e = n;
				return `${t}(${Array(8).fill(0).map((t, n) => N(e[n])).join(", ")})`;
			}
			case "mat3":
			case "mat3x3": {
				let r = n, i = r instanceof e.Matrix3 ? r.elements : n;
				return `${t}(${Array(9).fill(0).map((e, t) => N(i[t])).join(", ")})`;
			}
			case "mat3x2": {
				let e = n;
				return `${t}(${[
					,
					,
					,
					,
					,
					,
				].fill(0).map((t, n) => N(e[n])).join(", ")})`;
			}
			case "mat3x4": {
				let e = n;
				return `${t}(${Array(12).fill(0).map((t, n) => N(e[n])).join(", ")})`;
			}
			case "mat4":
			case "mat4x4": {
				let r = n, i = r instanceof e.Matrix4 ? r.elements : n;
				return `${t}(${Array(16).fill(0).map((e, t) => N(i[t])).join(", ")})`;
			}
			case "mat4x2": {
				let e = n;
				return `${t}(${Array(8).fill(0).map((t, n) => N(e[n])).join(", ")})`;
			}
			case "mat4x3": {
				let e = n;
				return `${t}(${Array(12).fill(0).map((t, n) => N(e[n])).join(", ")})`;
			}
			default: throw Error(`Type not implemented: ${String(t)}`);
		}
	}
};
function I(e, t) {
	return new at(e, t);
}
function ot(e) {
	let t = String(e);
	if (Re(e)) return `${t}(false)`;
	if (He(e)) return `${t}(0.0)`;
	if (k(e)) return `${t}(0)`;
	if (A(e)) return `${t}(0u)`;
	throw Error(`Type not implemented: ${t}`);
}
function st(e) {
	let t = String(e);
	if (Re(e)) return `${t}(true)`;
	if (He(e)) return `${t}(1.0)`;
	if (k(e)) return `${t}(1)`;
	if (A(e)) return `${t}(1u)`;
	throw Error(`Type not implemented: ${t}`);
}
function ct(e) {
	let t = String(e);
	if (Re(e)) return `${t}(true)`;
	if (He(e)) return `${t}(-1.0)`;
	if (k(e)) return `${t}(-1)`;
	if (A(e)) return `${t}(0xFFFFFFFFu)`;
	throw Error(`Type not implemented: ${t}`);
}
//#endregion
//#region src/dyno/base.ts
var lt = "    ", ut = class {
	constructor({ indent: e } = {}) {
		this.globals = /* @__PURE__ */ new Set(), this.statements = [], this.uniforms = {}, this.declares = /* @__PURE__ */ new Set(), this.updaters = [], this.sequence = 0, this.indent = lt, this.indent = e ?? lt;
	}
	nextSequence() {
		return this.sequence++;
	}
}, L = class {
	constructor({ inTypes: e, outTypes: t, inputs: n, update: r, globals: i, statements: a, generate: o }) {
		this.inTypes = e ?? {}, this.outTypes = t ?? {}, this.inputs = n ?? {}, this.update = r, this.globals = i, this.statements = a, this.generate = o ?? (({ inputs: e, outputs: t, compile: n }) => ({
			globals: this.globals?.({
				inputs: e,
				outputs: t,
				compile: n
			}),
			statements: this.statements?.({
				inputs: e,
				outputs: t,
				compile: n
			})
		}));
	}
	get outputs() {
		let e = {};
		for (let t in this.outTypes) e[t] = new F(this, t);
		return e;
	}
	apply(e) {
		return Object.assign(this.inputs, e), this.outputs;
	}
	compile({ inputs: e, outputs: t, compile: n }) {
		let r = [`// ${this.constructor.name}(${Object.values(e).join(", ")}) => (${Object.values(t).join(", ")})`], i = [];
		for (let e in t) {
			let r = t[e];
			r && !n.declares.has(r) && (n.declares.add(r), i.push(e));
		}
		let { globals: a, statements: o, uniforms: s } = this.generate({
			inputs: e,
			outputs: t,
			compile: n
		});
		for (let e of a ?? []) n.globals.add(e);
		for (let e in s) n.uniforms[e] = s[e];
		this.update && n.updaters.push(this.update);
		for (let e of i) {
			let i = t[e];
			i && (n.uniforms[i] || r.push(`${pt(i, this.outTypes[e])};`));
		}
		return o?.length && (r.push("{"), r.push(...o.map((e) => n.indent + e)), r.push("}")), r;
	}
}, dt = class extends L {
	constructor({ inTypes: e, outTypes: t, inputs: n, update: r, globals: i, construct: a }) {
		super({
			inTypes: e,
			outTypes: t,
			inputs: n,
			update: r,
			globals: i,
			generate: (e) => this.generateBlock(e)
		}), this.construct = a;
	}
	generateBlock({ inputs: e, outputs: t, compile: n }) {
		let r = {}, i = {};
		for (let t in e) e[t] != null && (r[t] = new rt(this.inTypes[t], e[t]));
		for (let e in t) t[e] != null && (i[e] = new nt(this.outTypes[e]));
		let a = { roots: [] }, o = this.construct(r, i, a);
		for (let r of this.globals?.({
			inputs: e,
			outputs: t,
			compile: n
		}) ?? []) n.globals.add(r);
		let s = [], c = /* @__PURE__ */ new Map();
		function l(e, t, r) {
			let i = c.get(e);
			if (!i) {
				i = {
					sequence: n.nextSequence(),
					outNames: /* @__PURE__ */ new Map(),
					newOuts: /* @__PURE__ */ new Set()
				}, c.set(e, i);
				for (let t in e.inputs) {
					let n = e.inputs[t];
					for (; n;) {
						if (n instanceof nt) {
							n instanceof F && l(n.dyno, n.key);
							break;
						}
						if (typeof n.dynoOut != "function") throw Error(`dynoOut is not a function for ${n.constructor.name}`);
						n = n.dynoOut();
					}
				}
				s.push(e);
			}
			t && (r || i.newOuts.add(t), i.outNames.set(t, r ?? `${t}_${i.sequence}`));
		}
		for (let e of a.roots) l(e);
		for (let e in i) {
			let n = o?.[e] ?? i[e];
			for (; n;) {
				if (n instanceof nt) {
					n instanceof F && l(n.dyno, n.key, t[e]);
					break;
				}
				n = n.dynoOut();
			}
			i[e] = n;
		}
		let u = [];
		for (let e of s) {
			let t = {}, r = {};
			for (let n in e.inputs) {
				let r = e.inputs[n];
				for (; r;) {
					if (r instanceof nt) {
						if (r instanceof rt) t[n] = r.getLiteral();
						else if (r instanceof F) {
							let e = c.get(r.dyno)?.outNames.get(r.key);
							if (!e) throw Error(`Source not found for ${r.dyno.constructor.name}.${r.key}`);
							t[n] = e;
						}
						break;
					}
					r = r.dynoOut();
				}
			}
			let i = c.get(e) ?? { outNames: /* @__PURE__ */ new Map() };
			for (let [e, t] of i.outNames.entries()) r[e] = t;
			let a = e.compile({
				inputs: t,
				outputs: r,
				compile: n
			});
			u.push(a);
		}
		let d = [];
		for (let e in t) i[e] instanceof rt && d.push(`${t[e]} = ${i[e].getLiteral()};`);
		return d.length > 0 && u.push(d), { statements: u.flatMap((e, t) => t === 0 ? e : ["", ...e]) };
	}
};
function R(e, t, n, { update: r, globals: i } = {}) {
	return new dt({
		inTypes: e,
		outTypes: t,
		construct: n,
		update: r,
		globals: i
	});
}
function ft({ inTypes: e, outTypes: t, inputs: n, update: r, globals: i, statements: a, generate: o }) {
	return new L({
		inTypes: e,
		outTypes: t,
		inputs: n,
		update: r,
		globals: i,
		statements: a,
		generate: o
	});
}
function pt(e, t, n) {
	let r = typeof t == "string" ? t : t.type;
	if (!r) throw Error(`Invalid DynoType: ${String(t)}`);
	return `${r} ${e}${n == null ? "" : `[${n}]`}`;
}
function z(e) {
	let t = !1, n = e.split("\n").map((e) => {
		let n = e.trimEnd();
		return t ? n : n.length > 0 ? (t = !0, n) : null;
	}).filter((e) => e != null);
	for (; n.length > 0 && n[n.length - 1].length === 0;) n.pop();
	if (n.length === 0) return [];
	let r = n[0].match(/^\s*/)?.[0];
	if (!r) return n;
	let i = RegExp(`^${r}`);
	return n.map((e) => e.replace(i, ""));
}
function B(e) {
	return z(e).join("\n");
}
var V = class extends L {
	constructor({ a: e, outKey: t, outTypeFunc: n }) {
		let r = { a: P(e) }, i = n(P(e));
		super({
			inTypes: r,
			outTypes: { [t]: i },
			inputs: { a: e }
		}), this.outKey = t;
	}
	dynoOut() {
		return new F(this, this.outKey);
	}
}, H = class extends L {
	constructor({ a: e, b: t, outKey: n, outTypeFunc: r }) {
		let i = {
			a: P(e),
			b: P(t)
		}, a = r(P(e), P(t));
		super({
			inTypes: i,
			outTypes: { [n]: a },
			inputs: {
				a: e,
				b: t
			}
		}), this.outKey = n;
	}
	dynoOut() {
		return new F(this, this.outKey);
	}
}, mt = class extends L {
	constructor({ a: e, b: t, c: n, outKey: r, outTypeFunc: i }) {
		let a = {
			a: P(e),
			b: P(t),
			c: P(n)
		}, o = i(P(e), P(t), P(n));
		super({
			inTypes: a,
			outTypes: { [r]: o },
			inputs: {
				a: e,
				b: t,
				c: n
			}
		}), this.outKey = r;
	}
	dynoOut() {
		return new F(this, this.outKey);
	}
}, ht = /* @__PURE__ */ l({
	DataCache: () => Ft,
	FreeList: () => Vt,
	GunzipReader: () => Bn,
	IDENT_VERTEX_SHADER: () => dn,
	Sint8ToFloat: () => Pt,
	Uint8ToFloat: () => Nt,
	averagePositions: () => fn,
	averageQuaternions: () => pn,
	coinciDist: () => mn,
	computeMaxSplats: () => en,
	coorientDist: () => _n,
	decodeExtRgb: () => Fn,
	decodeExtSplat: () => Ut,
	decodeQuatEulerXyz888: () => Dn,
	decodeQuatOctXy1010R12: () => kn,
	decodeQuatOctXy88R8: () => Tn,
	decodeQuatXyz888: () => xn,
	decompressPartialGzip: () => zn,
	encodeExt3Rgb: () => Rn,
	encodeExtRgb: () => Pn,
	encodeExtSh12Rgb: () => Ln,
	encodeExtSh1Rgb: () => In,
	encodeExtSplat: () => Ht,
	encodeQuatEulerXyz888: () => En,
	encodeQuatOctXy1010R12: () => On,
	encodeQuatOctXy88R8: () => wn,
	encodeQuatXyz888: () => bn,
	encodeSh1Rgb: () => jn,
	encodeSh2Rgb: () => Mn,
	encodeSh3Rgb: () => Nn,
	epsilonSign: () => yn,
	flipPixels: () => cn,
	floatBitsToUint: () => wt,
	floatToSint8: () => Mt,
	floatToUint8: () => jt,
	fromHalf: () => Et,
	getTextureSize: () => W,
	getTransferable: () => Rt,
	isAndroid: () => nn,
	isIos: () => on,
	isMobile: () => tn,
	isOculus: () => rn,
	isQuest2: () => an,
	isVisionPro: () => sn,
	mapFilterObject: () => Lt,
	mapObject: () => It,
	newArray: () => zt,
	normalize: () => Ct,
	omitUndefined: () => un,
	pixelsToPngUrl: () => ln,
	removeWhere: () => Bt,
	setPackedSplat: () => Wt,
	setPackedSplatCenter: () => Gt,
	setPackedSplatOpacity: () => Zt,
	setPackedSplatQuat: () => Jt,
	setPackedSplatRgb: () => Xt,
	setPackedSplatRgba: () => Yt,
	setPackedSplatScales: () => Kt,
	threeMrtArray: () => _t,
	threeRevision: () => gt,
	toHalf: () => U,
	uintBitsToFloat: () => Tt,
	unpackSplat: () => $t,
	uploadU32DataTextureRows: () => Vn,
	withinCoinciDist: () => gn,
	withinCoorientDist: () => vn,
	withinDist: () => hn
}), gt = Number.parseInt(e.REVISION), _t = gt >= 179, vt = /* @__PURE__ */ new Float32Array(1), yt = new Uint32Array(vt.buffer), bt = "Float16Array" in globalThis, xt = bt ? new globalThis.Float16Array(1) : null, St = new Uint16Array(xt?.buffer);
function Ct(e) {
	let t = Math.sqrt(e.reduce((e, t) => e + t * t, 0));
	return e.map((e) => e / t);
}
function wt(e) {
	return vt[0] = e, yt[0];
}
function Tt(e) {
	return yt[0] = e, vt[0];
}
var U = bt ? Dt : Ot, Et = bt ? kt : At;
function Dt(e) {
	return xt[0] = e, St[0];
}
function Ot(e) {
	vt[0] = e;
	let t = yt[0], n = t >> 31 & 1, r = t >> 23 & 255, i = t & 8388607, a = n << 15;
	if (r === 255) return i === 0 ? a | 31744 : a | 32767;
	let o = r - 127 + 15;
	if (o >= 31) return a | 31744;
	if (o <= 0) return o < -10 ? a : a | (i | 8388608) >> 1 - o + 13;
	let s = i >> 13;
	return a | o << 10 | s;
}
function kt(e) {
	return St[0] = e, xt[0];
}
function At(e) {
	let t = e >> 15 & 1, n = e >> 10 & 31, r = e & 1023, i;
	if (n === 0) {
		if (r === 0) i = t << 31;
		else {
			let e = r, n = -14;
			for (; !(e & 1024);) e <<= 1, n--;
			e &= 1023;
			let a = n + 127, o = e << 13;
			i = t << 31 | a << 23 | o;
		}
	} else if (n === 31) i = r === 0 ? t << 31 | 2139095040 : t << 31 | 2143289344;
	else {
		let e = n - 15 + 127, a = r << 13;
		i = t << 31 | e << 23 | a;
	}
	return yt[0] = i, vt[0];
}
function jt(e) {
	return Math.max(0, Math.min(255, Math.round(e * 255)));
}
function Mt(e) {
	return Math.max(-127, Math.min(127, Math.round(e * 127)));
}
function Nt(e) {
	return e / 255;
}
function Pt(e) {
	return e / 127;
}
var Ft = class {
	constructor({ asyncFetch: e, dispose: t, maxItems: n = 5 }) {
		this.asyncFetch = e, this.dispose = t, this.maxItems = n, this.items = [], this.pending = /* @__PURE__ */ new Map();
	}
	has(e) {
		return this.items.some((t) => t.key === e);
	}
	getImmediate(e) {
		let t = this.items.findIndex((t) => t.key === e);
		if (t >= 0) {
			let e = this.items.splice(t, 1)[0];
			return this.items.push(e), e.data;
		}
	}
	async getFetch(e) {
		let t = this.getImmediate(e);
		if (t !== void 0) return t;
		let n = this.pending.get(e);
		return n || (n = this.asyncFetch(e).then((t) => {
			for (this.pending.delete(e), this.items.push({
				key: e,
				data: t
			}); this.items.length > this.maxItems;) {
				let e = this.items.shift();
				e && this.dispose && this.dispose(e.data);
			}
			return t;
		}), this.pending.set(e, n), n);
	}
};
function It(e, t) {
	let n = Object.entries(e).map(([e, n]) => [e, t(n, e)]);
	return Object.fromEntries(n);
}
function Lt(e, t) {
	let n = Object.entries(e).map(([e, n]) => [e, t(n, e)]).filter(([e, t]) => t !== void 0);
	return Object.fromEntries(n);
}
function Rt(e) {
	let t = [], n = /* @__PURE__ */ new Set();
	function r(e) {
		e && typeof e == "object" && !n.has(e) && (n.add(e), e instanceof ArrayBuffer ? t.push(e) : ArrayBuffer.isView(e) ? t.push(e.buffer) : Array.isArray(e) ? e.forEach(r) : Object.values(e).forEach(r));
	}
	return r(e), t;
}
function zt(e, t) {
	return Array(e).fill(null).map((e, n) => t(n));
}
function Bt(e, t) {
	let n = 0;
	for (let r of e) t(r) || (e[n++] = r);
	e.length = n;
}
var Vt = class {
	constructor({ allocate: e, dispose: t, valid: n }) {
		this.items = [], this.allocate = e, this.dispose = t, this.valid = n;
	}
	alloc(e) {
		for (;;) {
			let t = this.items.pop();
			if (!t) break;
			if (this.valid(t, e)) return t;
			this.dispose && this.dispose(t);
		}
		return this.allocate(e);
	}
	free(e) {
		this.items.push(e);
	}
	disposeAll() {
		let e;
		for (e = this.items.pop(); e;) this.dispose && this.dispose(e), e = this.items.pop();
	}
};
function Ht(e, t, n, r, i, a, o, s, c, l, u, d, f, p, m, h) {
	let g = t * 4, [_, v] = e;
	_[g] = wt(n), _[g + 1] = wt(r), _[g + 2] = wt(i), _[g + 3] = U(f), v[g] = U(p) | U(m) << 16, v[g + 1] = U(h) | U(Math.log(a)) << 16, v[g + 2] = U(Math.log(o)) | U(Math.log(s)) << 16, v[g + 3] = On(c, l, u, d);
}
function Ut(e, t) {
	let n = Qt, r = t * 4, [i, a] = e;
	return n.center.x = Tt(i[r]), n.center.y = Tt(i[r + 1]), n.center.z = Tt(i[r + 2]), n.opacity = Et(i[r + 3] & 65535), n.color.r = Et(a[r] & 65535), n.color.g = Et(a[r] >>> 16), n.color.b = Et(a[r + 1] & 65535), n.scales.x = Math.exp(Et(a[r + 1] >>> 16)), n.scales.y = Math.exp(Et(a[r + 2] & 65535)), n.scales.z = Math.exp(Et(a[r + 2] >>> 16)), kn(a[r + 3], n.quaternion), n;
}
function Wt(e, t, n, r, i, a, o, s, c, l, u, d, f, p, m, h, g) {
	let _ = g?.rgbMin ?? 0, v = (g?.rgbMax ?? 1) - _, y = jt((p - _) / v), b = jt((m - _) / v), ee = jt((h - _) / v), x = jt(g?.lodOpacity ? .5 * f : f), S = wn(qt.set(c, l, u, d)), C = S & 255, te = S >>> 8 & 255, w = S >>> 16 & 255, ne = g?.lnScaleMin ?? -12, re = 254 / ((g?.lnScaleMax ?? 9) - ne), ie = a < je ? 0 : Math.min(255, Math.max(1, Math.round((Math.log(a) - ne) * re) + 1)), ae = o < je ? 0 : Math.min(255, Math.max(1, Math.round((Math.log(o) - ne) * re) + 1)), oe = s < je ? 0 : Math.min(255, Math.max(1, Math.round((Math.log(s) - ne) * re) + 1)), se = U(n), ce = U(r), le = U(i), ue = t * 4;
	e[ue] = y | b << 8 | ee << 16 | x << 24, e[ue + 1] = se | ce << 16, e[ue + 2] = le | C << 16 | te << 24, e[ue + 3] = ie | ae << 8 | oe << 16 | w << 24;
}
function Gt(e, t, n, r, i) {
	let a = U(n), o = U(r), s = U(i), c = t * 4;
	e[c + 1] = a | o << 16, e[c + 2] = s | e[c + 2] & 4294901760;
}
function Kt(e, t, n, r, i, a) {
	let o = a?.lnScaleMin ?? -12, s = 254 / ((a?.lnScaleMax ?? 9) - o), c = n < je ? 0 : Math.min(255, Math.max(1, Math.round((Math.log(n) - o) * s) + 1)), l = r < je ? 0 : Math.min(255, Math.max(1, Math.round((Math.log(r) - o) * s) + 1)), u = i < je ? 0 : Math.min(255, Math.max(1, Math.round((Math.log(i) - o) * s) + 1)), d = t * 4;
	e[d + 3] = c | l << 8 | u << 16 | e[d + 3] & 4278190080;
}
var qt = new e.Quaternion();
function Jt(e, t, n, r, i, a) {
	let o = wn(qt.set(n, r, i, a)), s = o & 255, c = o >>> 8 & 255, l = o >>> 16 & 255, u = t * 4;
	e[u + 2] = e[u + 2] & 65535 | s << 16 | c << 24, e[u + 3] = e[u + 3] & 16777215 | l << 24;
}
function Yt(e, t, n, r, i, a, o) {
	let s = o?.rgbMin ?? 0, c = (o?.rgbMax ?? 1) - s, l = jt((n - s) / c), u = jt((r - s) / c), d = jt((i - s) / c), f = jt(o?.lodOpacity ? .5 * a : a), p = t * 4;
	e[p] = l | u << 8 | d << 16 | f << 24;
}
function Xt(e, t, n, r, i, a) {
	let o = a?.rgbMin ?? 0, s = (a?.rgbMax ?? 1) - o, c = jt((n - o) / s), l = jt((r - o) / s), u = jt((i - o) / s), d = t * 4;
	e[d] = c | l << 8 | u << 16 | e[d] & 4278190080;
}
function Zt(e, t, n, r) {
	let i = jt(r?.lodOpacity ? .5 * n : n), a = t * 4;
	e[a] = e[a] & 16777215 | i << 24;
}
var Qt = {
	center: new e.Vector3(),
	scales: new e.Vector3(),
	quaternion: new e.Quaternion(),
	color: new e.Color(),
	opacity: 0
};
function $t(e, t, n) {
	let r = Qt, i = t * 4, a = e[i], o = e[i + 1], s = e[i + 2], c = e[i + 3], l = n?.rgbMin ?? 0, u = (n?.rgbMax ?? 1) - l;
	r.color.set(l + (a & 255) / 255 * u, l + (a >>> 8 & 255) / 255 * u, l + (a >>> 16 & 255) / 255 * u), r.opacity = (a >>> 24 & 255) / 255, n?.lodOpacity && (r.opacity = 2 * r.opacity), r.center.set(Et(o & 65535), Et(o >>> 16 & 65535), Et(s & 65535));
	let d = n?.lnScaleMin ?? -12, f = ((n?.lnScaleMax ?? 9) - d) / 254, p = c & 255;
	r.scales.x = p === 0 ? 0 : Math.exp(d + (p - 1) * f);
	let m = c >>> 8 & 255;
	r.scales.y = m === 0 ? 0 : Math.exp(d + (m - 1) * f);
	let h = c >>> 16 & 255;
	return r.scales.z = h === 0 ? 0 : Math.exp(d + (h - 1) * f), Tn(s >>> 16 & 65535 | c >>> 8 & 16711680, r.quaternion), r;
}
function W(e) {
	let t = D, n = Math.max(1, Math.min(O, Math.ceil(e / t))), r = Math.ceil(e / (t * n));
	return {
		width: t,
		height: n,
		depth: r,
		maxSplats: t * n * r
	};
}
function en(e) {
	let t = D, n = Math.max(1, Math.min(O, Math.ceil(e / t))), r = Math.ceil(e / (t * n));
	return t * n * r;
}
function tn() {
	return navigator.platform.toLowerCase().startsWith("win") ? !1 : navigator.maxTouchPoints > 0 || /Mobi|Android|iPhone|iPad|iPod|Opera Mini|IEMobile/.test(navigator.userAgent);
}
function nn() {
	return /Android/.test(navigator.userAgent) || /Tizen/.test(navigator.userAgent);
}
function rn() {
	return !!navigator.xr && /Oculus/.test(navigator.userAgent);
}
function an() {
	return rn() && /Quest 2/.test(navigator.userAgent);
}
function on() {
	return /iPhone|iPad/.test(navigator.userAgent);
}
function sn() {
	return !!navigator.xr && on() && /Safari/.test(navigator.userAgent) && tn();
}
function cn(e, t, n) {
	let r = new Uint8Array(t * 4);
	for (let i = 0; i < n / 2; i++) {
		let a = i * t * 4, o = (n - 1 - i) * t * 4;
		r.set(e.subarray(a, a + t * 4)), e.set(e.subarray(o, o + t * 4), a), e.set(r, o);
	}
	return e;
}
function ln(e, t, n) {
	let r = document.createElement("canvas");
	r.width = t, r.height = n;
	let i = r.getContext("2d");
	if (!i) throw Error("Can't get 2d context");
	let a = i.createImageData(t, n);
	return a.data.set(e), i.putImageData(a, 0, 0), r.toDataURL("image/png");
}
function un(e) {
	return Object.fromEntries(Object.entries(e).filter(([e, t]) => t !== void 0));
}
var dn = B("\n  precision highp float;\n\n  in vec3 position;\n\n  void main() {\n    gl_Position = vec4(position.xy, 0.0, 1.0);\n  }\n");
function fn(t) {
	let n = new e.Vector3();
	for (let e of t) n.add(e);
	return n.divideScalar(t.length);
}
function pn(t) {
	if (t.length === 0) return new e.Quaternion();
	let n = t[0].clone();
	for (let e = 1; e < t.length; e++) t[e].dot(t[0]) < 0 ? (n.x -= t[e].x, n.y -= t[e].y, n.z -= t[e].z, n.w -= t[e].w) : (n.x += t[e].x, n.y += t[e].y, n.z += t[e].z, n.w += t[e].w);
	return n.normalize();
}
function mn(t, n) {
	let r = new e.Vector3(0, 0, 0).applyMatrix4(t), i = new e.Vector3(0, 0, 0).applyMatrix4(n), a = new e.Vector3(0, 0, -1).applyMatrix4(t).sub(r).normalize(), o = new e.Vector3(0, 0, -1).applyMatrix4(n).sub(i).normalize();
	return {
		distance: r.distanceTo(i),
		coincidence: a.dot(o)
	};
}
function hn({ matrix1: t, matrix2: n, maxDistance: r }) {
	let i = new e.Vector3(0, 0, 0).applyMatrix4(t), a = new e.Vector3(0, 0, 0).applyMatrix4(n);
	return i.distanceTo(a) <= r;
}
function gn({ matrix1: e, matrix2: t, maxDistance: n, minCoincidence: r }) {
	let { distance: i, coincidence: a } = mn(e, t);
	return i <= n && (r == null || a >= r);
}
function _n(t, n) {
	let [r, i] = [new e.Vector3(), new e.Quaternion()], [a, o] = [new e.Vector3(), new e.Quaternion()];
	return t.decompose(r, i, new e.Vector3()), n.decompose(a, o, new e.Vector3()), {
		distance: r.distanceTo(a),
		coorient: Math.abs(i.dot(o))
	};
}
function vn({ matrix1: e, matrix2: t, maxDistance: n, minCoorient: r }) {
	let { distance: i, coorient: a } = _n(e, t);
	return i <= n && (r == null || a >= r);
}
function yn(e, t = .001) {
	return Math.abs(e) < t ? 0 : Math.sign(e);
}
function bn(e) {
	let t = e.w < 0, n = Mt(t ? -e.x : e.x), r = Mt(t ? -e.y : e.y), i = Mt(t ? -e.z : e.z), a = n & 255, o = r & 255, s = i & 255;
	return a | o << 8 | s << 16;
}
function xn(e, t) {
	let n = e << 24 >> 24, r = e << 16 >> 24, i = e << 8 >> 24;
	t.set(n / 127, r / 127, i / 127, 0);
	let a = t.x * t.x + t.y * t.y + t.z * t.z;
	return t.w = Math.sqrt(Math.max(0, 1 - a)), t;
}
var Sn = new e.Quaternion(), Cn = new e.Vector3();
function wn(e) {
	let t = Sn.copy(e).normalize();
	t.w < 0 && t.set(-t.x, -t.y, -t.z, -t.w);
	let n = 2 * Math.acos(t.w), r = Math.sqrt(t.x * t.x + t.y * t.y + t.z * t.z), i = r < 1e-6 ? Cn.set(1, 0, 0) : Cn.set(t.x, t.y, t.z).divideScalar(r), a = Math.abs(i.x) + Math.abs(i.y) + Math.abs(i.z), o = i.x / a, s = i.y / a;
	if (i.z < 0) {
		let e = o;
		o = (1 - Math.abs(s)) * (o >= 0 ? 1 : -1), s = (1 - Math.abs(e)) * (s >= 0 ? 1 : -1);
	}
	let c = o * .5 + .5, l = s * .5 + .5, u = Math.round(c * 255), d = Math.round(l * 255);
	return Math.round(255 / Math.PI * n) << 16 | d << 8 | u;
}
function Tn(e, t) {
	let n = e & 255, r = e >>> 8 & 255, i = e >>> 16 & 255, a = n / 255, o = r / 255, s = (a - .5) * 2, c = (o - .5) * 2, l = 1 - (Math.abs(s) + Math.abs(c)), u = Math.max(-l, 0);
	s += s >= 0 ? -u : u, c += c >= 0 ? -u : u;
	let d = Cn.set(s, c, l).normalize(), f = i / 255 * Math.PI * .5, p = Math.sin(f), m = Math.cos(f);
	return t.set(d.x * p, d.y * p, d.z * p, m), t;
}
function En(e) {
	let t = e.clone().normalize(), n = 2 * (t.w * t.x + t.y * t.z), r = 1 - 2 * (t.x * t.x + t.y * t.y), i = Math.atan2(n, r), a = 2 * (t.w * t.y - t.z * t.x), o = Math.abs(a) >= 1 ? Math.PI / 2 * Math.sign(a) : Math.asin(a), s = 2 * (t.w * t.z + t.x * t.y), c = 1 - 2 * (t.y * t.y + t.z * t.z), l = Math.atan2(s, c), u = (i + Math.PI) / (2 * Math.PI), d = (o + Math.PI) / (2 * Math.PI), f = (l + Math.PI) / (2 * Math.PI), p = Math.round(u * 255), m = Math.round(d * 255);
	return Math.round(f * 255) << 16 | m << 8 | p;
}
function Dn(e, t) {
	let n = e & 255, r = e >>> 8 & 255, i = e >>> 16 & 255, a = n / 255, o = r / 255, s = i / 255, c = 2 * Math.PI * a - Math.PI, l = 2 * Math.PI * o - Math.PI, u = 2 * Math.PI * s - Math.PI, d = Math.cos(c * .5), f = Math.sin(c * .5), p = Math.cos(l * .5), m = Math.sin(l * .5), h = Math.cos(u * .5), g = Math.sin(u * .5);
	return t.w = d * p * h + f * m * g, t.x = f * p * h - d * m * g, t.y = d * m * h + f * p * g, t.z = d * p * g - f * m * h, t.normalize(), t;
}
function On(e, t, n, r) {
	let i = Math.sqrt(e * e + t * t + n * n + r * r), a = (r < 0 ? -e : e) / i, o = (r < 0 ? -t : t) / i, s = (r < 0 ? -n : n) / i, c = (r < 0 ? -r : r) / i, l = 2 * Math.acos(c), u = Math.sqrt(a * a + o * o + s * s), d = u < 1e-6 ? 1 : a / u, f = u < 1e-6 ? 0 : o / u, p = u < 1e-6 ? 0 : s / u, m = Math.abs(d) + Math.abs(f) + Math.abs(p), h = d / m, g = f / m;
	if (p < 0) {
		let e = h;
		h = (1 - Math.abs(g)) * (h >= 0 ? 1 : -1), g = (1 - Math.abs(e)) * (g >= 0 ? 1 : -1);
	}
	let _ = h * .5 + .5, v = g * .5 + .5, y = Math.round(_ * 1023), b = Math.round(v * 1023);
	return Math.round(4095 / Math.PI * l) << 20 | b << 10 | y;
}
function kn(e, t) {
	let n = e & 1023, r = e >>> 10 & 1023, i = e >>> 20 & 4095, a = n / 1023, o = r / 1023, s = (a - .5) * 2, c = (o - .5) * 2, l = 1 - (Math.abs(s) + Math.abs(c)), u = Math.max(-l, 0);
	s += s >= 0 ? -u : u, c += c >= 0 ? -u : u;
	let d = Math.sqrt(s * s + c * c + l * l), f = d < 1e-6 ? 0 : s / d, p = d < 1e-6 ? 0 : c / d, m = d < 1e-6 ? 0 : l / d, h = i / 4095 * Math.PI * .5, g = Math.sin(h), _ = Math.cos(h);
	return t.set(f * g, p * g, m * g, _), t;
}
function An(e, t, n, r) {
	let i = Math.round(Math.max(-127, Math.min(127, e * 127))), a = Math.round(Math.max(-127, Math.min(127, t * 127))), o = Math.round(Math.max(-127, Math.min(127, n * 127))), s = Math.round(Math.max(-127, Math.min(127, r * 127)));
	return i & 255 | (a & 255) << 8 | (o & 255) << 16 | (s & 255) << 24;
}
function jn(e, t, n, r) {
	let i = 63 / (r?.sh1Max ?? 1), a = t * 2;
	for (let t = 0; t < 9; ++t) {
		let r = n[t] * i, o = Math.round(Math.max(-63, Math.min(63, r))) & 127, s = t * 7, c = s + 7, l = Math.floor(s / 32), u = s - l * 32, d = o << u & 4294967295;
		if (e[a + l] |= d, c > l * 32 + 32) {
			let t = o >>> 32 - u & 4294967295;
			e[a + l + 1] |= t;
		}
	}
}
function Mn(e, t, n, r) {
	let i = 1 / (r?.sh2Max ?? 1);
	e[t * 4 + 0] = An(n[0] * i, n[1] * i, n[2] * i, n[3] * i), e[t * 4 + 1] = An(n[4] * i, n[5] * i, n[6] * i, n[7] * i), e[t * 4 + 2] = An(n[8] * i, n[9] * i, n[10] * i, n[11] * i), e[t * 4 + 3] = An(n[12] * i, n[13] * i, n[14] * i, 0);
}
function Nn(e, t, n, r) {
	let i = 31 / (r?.sh3Max ?? 1), a = t * 4;
	for (let t = 0; t < 21; ++t) {
		let r = n[t] * i, o = Math.round(Math.max(-31, Math.min(31, r))) & 63, s = t * 6, c = s + 6, l = Math.floor(s / 32), u = s - l * 32, d = o << u & 4294967295;
		if (e[a + l] |= d, c > l * 32 + 32) {
			let t = o >>> 32 - u & 4294967295;
			e[a + l + 1] |= t;
		}
	}
}
function Pn(e, t, n) {
	let r = Math.abs(e), i = Math.abs(t), a = Math.abs(n), o = Math.max(0, Math.min(31, Math.ceil(Math.log2(Math.max(r, i, a))) + 15)), s = 2 ** (o - 15) / 255, c = Math.round(Math.max(0, Math.min(255, r / s))), l = Math.round(Math.max(0, Math.min(255, i / s))), u = Math.round(Math.max(0, Math.min(255, a / s))), d = o << 3 | e < 0 | (t < 0 ? 2 : 0) | (n < 0 ? 4 : 0);
	return c | l << 8 | u << 16 | d << 24;
}
function Fn(e) {
	let t = Qt.color, n = 2 ** ((e >>> 27 & 31) - 15) / 255, r = (e & 255) * n, i = (e >>> 8 & 255) * n, a = (e >>> 16 & 255) * n;
	return t.r = e & 16777216 ? -r : r, t.g = e & 33554432 ? -i : i, t.b = e & 67108864 ? -a : a, t;
}
function In(e, t, n) {
	let r = t * 4;
	for (let t = 0; t < 3; ++t) {
		let i = t * 3;
		e[r + t] = Pn(n[i], n[i + 1], n[i + 2]);
	}
}
function Ln(e, t, n, r, i) {
	let a = n * 4;
	for (let t = 0; t < 3; ++t) {
		let n = t * 3;
		e[a + t] = Pn(r[n], r[n + 1], r[n + 2]);
	}
	e[a + 3] = Pn(i[0], i[1], i[2]);
	for (let e = 1; e < 5; ++e) {
		let n = e * 5;
		t[a + (e - 1)] = Pn(i[n], i[n + 1], i[n + 2]);
	}
}
function Rn(e, t, n, r) {
	let i = n * 4;
	for (let t = 0; t < 4; ++t) {
		let n = t * 3;
		e[i + t] = Pn(r[n], r[n + 1], r[n + 2]);
	}
	for (let e = 4; e < 7; ++e) {
		let n = e * 3;
		t[i + (e - 4)] = Pn(r[n], r[n + 1], r[n + 2]);
	}
}
function zn(e, t) {
	let n = [], r = 0, i = null, a = new ve((e, a) => {
		if (n.push(e), r += e.length, a || r >= t) {
			let e = new Uint8Array(r), a = 0;
			for (let t of n) e.set(t, a), a += t.length;
			i = e.slice(0, t);
		}
	}), o = 1024, s = 0;
	for (; i == null && s < e.length;) {
		let t = e.slice(s, s + o);
		a.push(t, !1), s += o;
	}
	if (i == null && (a.push(/* @__PURE__ */ new Uint8Array(), !0), i == null)) throw Error("Failed to decompress partial gzip");
	return i;
}
var Bn = class {
	constructor({ fileBytes: e, chunkBytes: t = 65536 }) {
		this.fileBytes = e, this.chunkBytes = t, this.chunks = [], this.totalBytes = 0;
		let n = new DecompressionStream("gzip"), r = new Blob([e]).stream().pipeThrough(n);
		this.reader = r.getReader();
	}
	async read(e) {
		for (; this.totalBytes < e;) {
			let { value: e, done: t } = await this.reader.read();
			if (t) break;
			this.chunks.push(e), this.totalBytes += e.length;
		}
		if (this.totalBytes < e) throw Error(`Unexpected EOF: needed ${e}, got ${this.totalBytes}`);
		let t = new Uint8Array(this.totalBytes), n = 0;
		for (let e of this.chunks) t.set(e, n), n += e.length;
		let r = t.subarray(0, e);
		return this.chunks = [t.subarray(e)], this.totalBytes -= e, r;
	}
};
function Vn(e, t, n, r, i) {
	let a = e.getContext(), o = e.properties.get(t)?.__webglTexture;
	if (!o) throw Error("texture not found");
	let s = a.getParameter(a.UNPACK_FLIP_Y_WEBGL), c = a.getParameter(a.UNPACK_PREMULTIPLY_ALPHA_WEBGL);
	e.state.activeTexture(a.TEXTURE0), e.state.bindTexture(a.TEXTURE_2D, o), a.bindBuffer(a.PIXEL_UNPACK_BUFFER, null), a.pixelStorei(a.UNPACK_FLIP_Y_WEBGL, !1), a.pixelStorei(a.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !1), a.texSubImage2D(a.TEXTURE_2D, 0, 0, 0, n, r, a.RGBA_INTEGER, a.UNSIGNED_INT, i), e.state.unbindTexture(), a.pixelStorei(a.UNPACK_FLIP_Y_WEBGL, s), a.pixelStorei(a.UNPACK_PREMULTIPLY_ALPHA_WEBGL, c);
}
//#endregion
//#region rust/spark-rs/pkg/spark_rs.js
var Hn = class e {
	static __wrap(t) {
		t >>>= 0;
		let n = Object.create(e.prototype);
		return n.__wbg_ptr = t, er.register(n, n.__wbg_ptr, n), n;
	}
	__destroy_into_raw() {
		let e = this.__wbg_ptr;
		return this.__wbg_ptr = 0, er.unregister(this), e;
	}
	free() {
		let e = this.__destroy_into_raw();
		K.__wbg_chunkdecoder_free(e, 0);
	}
	finish() {
		let e = this.__destroy_into_raw(), t = K.chunkdecoder_finish(e);
		if (t[2]) throw G(t[1]);
		return G(t[0]);
	}
	push(e) {
		let t = K.chunkdecoder_push(this.__wbg_ptr, e);
		if (t[1]) throw G(t[0]);
	}
};
Symbol.dispose && (Hn.prototype[Symbol.dispose] = Hn.prototype.free);
var Un = class e {
	static __wrap(t) {
		t >>>= 0;
		let n = Object.create(e.prototype);
		return n.__wbg_ptr = t, tr.register(n, n.__wbg_ptr, n), n;
	}
	__destroy_into_raw() {
		let e = this.__wbg_ptr;
		return this.__wbg_ptr = 0, tr.unregister(this), e;
	}
	free() {
		let e = this.__destroy_into_raw();
		K.__wbg_csplatarray_free(e, 0);
	}
	bhatt_lod(e) {
		K.csplatarray_bhatt_lod(this.__wbg_ptr, e);
	}
	has_lod() {
		return K.csplatarray_has_lod(this.__wbg_ptr) !== 0;
	}
	inject_rgba8(e) {
		K.csplatarray_inject_rgba8(this.__wbg_ptr, e);
	}
	len() {
		return K.csplatarray_len(this.__wbg_ptr) >>> 0;
	}
	tiny_lod(e, t) {
		K.csplatarray_tiny_lod(this.__wbg_ptr, e, t);
	}
	to_extsplats() {
		let e = K.csplatarray_to_extsplats(this.__wbg_ptr);
		if (e[2]) throw G(e[1]);
		return G(e[0]);
	}
	to_extsplats_lod() {
		let e = K.csplatarray_to_extsplats_lod(this.__wbg_ptr);
		if (e[2]) throw G(e[1]);
		return G(e[0]);
	}
	to_packedsplats() {
		let e = K.csplatarray_to_packedsplats(this.__wbg_ptr);
		if (e[2]) throw G(e[1]);
		return G(e[0]);
	}
	to_packedsplats_lod() {
		let e = K.csplatarray_to_packedsplats_lod(this.__wbg_ptr);
		if (e[2]) throw G(e[1]);
		return G(e[0]);
	}
	get maxShDegree() {
		return K.__wbg_get_csplatarray_maxShDegree(this.__wbg_ptr) >>> 0;
	}
	get numSplats() {
		return K.__wbg_get_csplatarray_numSplats(this.__wbg_ptr) >>> 0;
	}
	set maxShDegree(e) {
		K.__wbg_set_csplatarray_maxShDegree(this.__wbg_ptr, e);
	}
	set numSplats(e) {
		K.__wbg_set_csplatarray_numSplats(this.__wbg_ptr, e);
	}
};
Symbol.dispose && (Un.prototype[Symbol.dispose] = Un.prototype.free);
var Wn = class e {
	static __wrap(t) {
		t >>>= 0;
		let n = Object.create(e.prototype);
		return n.__wbg_ptr = t, nr.register(n, n.__wbg_ptr, n), n;
	}
	__destroy_into_raw() {
		let e = this.__wbg_ptr;
		return this.__wbg_ptr = 0, nr.unregister(this), e;
	}
	free() {
		let e = this.__destroy_into_raw();
		K.__wbg_gsplatarray_free(e, 0);
	}
	get maxShDegree() {
		return K.__wbg_get_gsplatarray_maxShDegree(this.__wbg_ptr) >>> 0;
	}
	get numSplats() {
		return K.__wbg_get_gsplatarray_numSplats(this.__wbg_ptr) >>> 0;
	}
	bhatt_lod(e) {
		K.gsplatarray_bhatt_lod(this.__wbg_ptr, e);
	}
	concat(t) {
		ir(t, e);
		let n = K.gsplatarray_concat(this.__wbg_ptr, t.__wbg_ptr);
		if (n[1]) throw G(n[0]);
	}
	encode_to_spz(e, t, n) {
		let r = this.__destroy_into_raw(), i = K.gsplatarray_encode_to_spz(r, e, t, Sr(n) ? 4294967297 : n >>> 0);
		if (i[2]) throw G(i[1]);
		return G(i[0]);
	}
	has_lod() {
		return K.gsplatarray_has_lod(this.__wbg_ptr) !== 0;
	}
	inject_rgba8(e) {
		K.gsplatarray_inject_rgba8(this.__wbg_ptr, e);
	}
	len() {
		return K.gsplatarray_len(this.__wbg_ptr) >>> 0;
	}
	tiny_lod(e, t) {
		K.gsplatarray_tiny_lod(this.__wbg_ptr, e, t);
	}
	to_extsplats() {
		let e = K.gsplatarray_to_extsplats(this.__wbg_ptr);
		if (e[2]) throw G(e[1]);
		return G(e[0]);
	}
	to_extsplats_lod() {
		let e = K.gsplatarray_to_extsplats_lod(this.__wbg_ptr);
		if (e[2]) throw G(e[1]);
		return G(e[0]);
	}
	to_packedsplats(e) {
		let t = K.gsplatarray_to_packedsplats(this.__wbg_ptr, e);
		if (t[2]) throw G(t[1]);
		return G(t[0]);
	}
	to_packedsplats_lod(e) {
		let t = K.gsplatarray_to_packedsplats_lod(this.__wbg_ptr, e);
		if (t[2]) throw G(t[1]);
		return G(t[0]);
	}
	transform(e) {
		let t = K.gsplatarray_transform(this.__wbg_ptr, e);
		if (t[1]) throw G(t[0]);
	}
	set maxShDegree(e) {
		K.__wbg_set_gsplatarray_maxShDegree(this.__wbg_ptr, e);
	}
	set numSplats(e) {
		K.__wbg_set_gsplatarray_numSplats(this.__wbg_ptr, e);
	}
};
Symbol.dispose && (Wn.prototype[Symbol.dispose] = Wn.prototype.free);
function Gn(e) {
	let t = K.decode_rad_header(e);
	if (t[2]) throw G(t[1]);
	return G(t[0]);
}
function Kn(e, t) {
	var n = Sr(e) ? 0 : Cr(e, K.__wbindgen_malloc, K.__wbindgen_realloc), r = kr, i = Sr(t) ? 0 : Cr(t, K.__wbindgen_malloc, K.__wbindgen_realloc), a = kr;
	let o = K.decode_to_gsplatarray(n, r, i, a);
	if (o[2]) throw G(o[1]);
	return Hn.__wrap(o[0]);
}
function qn(e, t, n, r) {
	let i = K.extsplats_to_gsplatarray(e, t, n, Sr(r) ? 0 : rr(r));
	if (i[2]) throw G(i[1]);
	return Wn.__wrap(i[0]);
}
function Jn() {
	return K.get_raycast_buffer();
}
function Yn() {
	return K.get_raycast_buffer2();
}
function Xn(e, t, n, r) {
	let i = K.packedsplats_to_gsplatarray(e, t, Sr(n) ? 0 : rr(n), r);
	if (i[2]) throw G(i[1]);
	return Wn.__wrap(i[0]);
}
function Zn(e, t, n, r, i, a, o, s, c, l) {
	return K.raycast_ext_buffers(e, t, n, r, i, a, o, s, c, l);
}
function Qn(e, t, n, r, i, a, o, s, c, l, u, d, f) {
	return K.raycast_packed_buffer(e, t, n, r, i, a, o, s, c, l, u, d, f);
}
function $n() {
	return {
		__proto__: null,
		"./spark_rs_bg.js": {
			__proto__: null,
			__wbg_Error_2e59b1b37a9a34c3: function(e, t) {
				return Error(mr(e, t));
			},
			__wbg___wbindgen_boolean_get_a86c216575a75c30: function(e) {
				let t = e, n = typeof t == "boolean" ? t : void 0;
				return Sr(n) ? 16777215 : +!!n;
			},
			__wbg___wbindgen_debug_string_dd5d2d07ce9e6c57: function(e, t) {
				let n = Cr(ar(t), K.__wbindgen_malloc, K.__wbindgen_realloc), r = kr;
				dr().setInt32(e + 4, r, !0), dr().setInt32(e + 0, n, !0);
			},
			__wbg___wbindgen_in_4bd7a57e54337366: function(e, t) {
				return e in t;
			},
			__wbg___wbindgen_is_falsy_c6ddfae1bb56d5ef: function(e) {
				return !e;
			},
			__wbg___wbindgen_is_function_49868bde5eb1e745: function(e) {
				return typeof e == "function";
			},
			__wbg___wbindgen_is_object_40c5a80572e8f9d3: function(e) {
				let t = e;
				return typeof t == "object" && !!t;
			},
			__wbg___wbindgen_is_undefined_c0cca72b82b86f4d: function(e) {
				return e === void 0;
			},
			__wbg___wbindgen_jsval_loose_eq_3a72ae764d46d944: function(e, t) {
				return e == t;
			},
			__wbg___wbindgen_number_get_7579aab02a8a620c: function(e, t) {
				let n = t, r = typeof n == "number" ? n : void 0;
				dr().setFloat64(e + 8, Sr(r) ? 0 : r, !0), dr().setInt32(e + 0, !Sr(r), !0);
			},
			__wbg___wbindgen_string_get_914df97fcfa788f2: function(e, t) {
				let n = t, r = typeof n == "string" ? n : void 0;
				var i = Sr(r) ? 0 : Cr(r, K.__wbindgen_malloc, K.__wbindgen_realloc), a = kr;
				dr().setInt32(e + 4, a, !0), dr().setInt32(e + 0, i, !0);
			},
			__wbg___wbindgen_throw_81fc77679af83bc6: function(e, t) {
				throw Error(mr(e, t));
			},
			__wbg_call_7f2987183bb62793: function() {
				return xr(function(e, t) {
					return e.call(t);
				}, arguments);
			},
			__wbg_csplatarray_new: function(e) {
				return Un.__wrap(e);
			},
			__wbg_done_547d467e97529006: function(e) {
				return e.done;
			},
			__wbg_error_a6fa202b58aa1cd3: function(e, t) {
				let n, r;
				try {
					n = e, r = t, console.error(mr(e, t));
				} finally {
					K.__wbindgen_free(n, r, 1);
				}
			},
			__wbg_get_4848e350b40afc16: function(e, t) {
				return e[t >>> 0];
			},
			__wbg_get_ed0642c4b9d31ddf: function() {
				return xr(function(e, t) {
					return Reflect.get(e, t);
				}, arguments);
			},
			__wbg_get_f96702c6245e4ef9: function() {
				return xr(function(e, t) {
					return Reflect.get(e, t);
				}, arguments);
			},
			__wbg_get_unchecked_7d7babe32e9e6a54: function(e, t) {
				return e[t >>> 0];
			},
			__wbg_get_with_ref_key_6412cf3094599694: function(e, t) {
				return e[t];
			},
			__wbg_gsplatarray_new: function(e) {
				return Wn.__wrap(e);
			},
			__wbg_instanceof_ArrayBuffer_ff7c1337a5e3b33a: function(e) {
				let t;
				try {
					t = e instanceof ArrayBuffer;
				} catch {
					t = !1;
				}
				return t;
			},
			__wbg_instanceof_Uint8Array_4b8da683deb25d72: function(e) {
				let t;
				try {
					t = e instanceof Uint8Array;
				} catch {
					t = !1;
				}
				return t;
			},
			__wbg_isArray_db61795ad004c139: function(e) {
				return Array.isArray(e);
			},
			__wbg_iterator_de403ef31815a3e6: function() {
				return Symbol.iterator;
			},
			__wbg_length_0c32cb8543c8e4c8: function(e) {
				return e.length;
			},
			__wbg_length_1e701798fdcaa3b4: function(e) {
				return e.length;
			},
			__wbg_length_6e821edde497a532: function(e) {
				return e.length;
			},
			__wbg_length_a4ca9e78359b5f1f: function(e) {
				return e.length;
			},
			__wbg_length_fd4646b401926788: function(e) {
				return e.length;
			},
			__wbg_new_227d7c05414eb861: function() {
				return /* @__PURE__ */ Error();
			},
			__wbg_new_4f9fafbb3909af72: function() {
				return {};
			},
			__wbg_new_a560378ea1240b14: function(e) {
				return new Uint8Array(e);
			},
			__wbg_new_f3c9df4f38f3f798: function() {
				return [];
			},
			__wbg_new_from_slice_2580ff33d0d10520: function(e, t) {
				return new Uint8Array(lr(e, t));
			},
			__wbg_new_with_length_26bffbe236bf73f9: function(e) {
				return new Float32Array(e >>> 0);
			},
			__wbg_new_with_length_41a22191b9bdfd66: function(e) {
				return new Uint32Array(e >>> 0);
			},
			__wbg_next_01132ed6134b8ef5: function(e) {
				return e.next;
			},
			__wbg_next_b3713ec761a9dbfd: function() {
				return xr(function(e) {
					return e.next();
				}, arguments);
			},
			__wbg_prototypesetcall_3e05eb9545565046: function(e, t, n) {
				Uint8Array.prototype.set.call(lr(e, t), n);
			},
			__wbg_prototypesetcall_64c287a27cc24d27: function(e, t, n) {
				Uint16Array.prototype.set.call(sr(e, t), n);
			},
			__wbg_prototypesetcall_e42275e601e14eeb: function(e, t, n) {
				Uint32Array.prototype.set.call(cr(e, t), n);
			},
			__wbg_push_6bdbc990be5ac37b: function(e, t) {
				return e.push(t);
			},
			__wbg_set_448126769bf7c181: function(e, t, n) {
				e.set(cr(t, n));
			},
			__wbg_set_6be42768c690e380: function(e, t, n) {
				e[t] = n;
			},
			__wbg_set_6c60b2e8ad0e9383: function(e, t, n) {
				e[t >>> 0] = n;
			},
			__wbg_set_81b4174352e6a095: function(e, t, n) {
				e.set(t, n >>> 0);
			},
			__wbg_set_8ee2d34facb8466e: function() {
				return xr(function(e, t, n) {
					return Reflect.set(e, t, n);
				}, arguments);
			},
			__wbg_set_a98c8da6557e63de: function(e, t, n) {
				e.set(or(t, n));
			},
			__wbg_set_index_338a66e40fc45dee: function(e, t, n) {
				e[t >>> 0] = n >>> 0;
			},
			__wbg_stack_3b0d974bbf31e44f: function(e, t) {
				let n = t.stack, r = Cr(n, K.__wbindgen_malloc, K.__wbindgen_realloc), i = kr;
				dr().setInt32(e + 4, i, !0), dr().setInt32(e + 0, r, !0);
			},
			__wbg_subarray_0f98d3fb634508ad: function(e, t, n) {
				return e.subarray(t >>> 0, n >>> 0);
			},
			__wbg_subarray_517cd0f1811ab872: function(e, t, n) {
				return e.subarray(t >>> 0, n >>> 0);
			},
			__wbg_subarray_d51e89458b3fdbf6: function(e, t, n) {
				return e.subarray(t >>> 0, n >>> 0);
			},
			__wbg_value_7f6052747ccf940f: function(e) {
				return e.value;
			},
			__wbindgen_cast_0000000000000001: function(e) {
				return e;
			},
			__wbindgen_cast_0000000000000002: function(e, t) {
				return or(e, t);
			},
			__wbindgen_cast_0000000000000003: function(e, t) {
				return cr(e, t);
			},
			__wbindgen_cast_0000000000000004: function(e, t) {
				return mr(e, t);
			},
			__wbindgen_cast_0000000000000005: function(e) {
				return BigInt.asUintN(64, e);
			},
			__wbindgen_init_externref_table: function() {
				let e = K.__wbindgen_externrefs, t = e.grow(4);
				e.set(0, void 0), e.set(t + 0, void 0), e.set(t + 1, null), e.set(t + 2, !0), e.set(t + 3, !1);
			}
		}
	};
}
var er = typeof FinalizationRegistry > "u" ? {
	register: () => {},
	unregister: () => {}
} : new FinalizationRegistry((e) => K.__wbg_chunkdecoder_free(e >>> 0, 1)), tr = typeof FinalizationRegistry > "u" ? {
	register: () => {},
	unregister: () => {}
} : new FinalizationRegistry((e) => K.__wbg_csplatarray_free(e >>> 0, 1)), nr = typeof FinalizationRegistry > "u" ? {
	register: () => {},
	unregister: () => {}
} : new FinalizationRegistry((e) => K.__wbg_gsplatarray_free(e >>> 0, 1));
function rr(e) {
	let t = K.__externref_table_alloc();
	return K.__wbindgen_externrefs.set(t, e), t;
}
function ir(e, t) {
	if (!(e instanceof t)) throw Error(`expected instance of ${t.name}`);
}
function ar(e) {
	let t = typeof e;
	if (t == "number" || t == "boolean" || e == null) return `${e}`;
	if (t == "string") return `"${e}"`;
	if (t == "symbol") {
		let t = e.description;
		return t == null ? "Symbol" : `Symbol(${t})`;
	}
	if (t == "function") {
		let t = e.name;
		return typeof t == "string" && t.length > 0 ? `Function(${t})` : "Function";
	}
	if (Array.isArray(e)) {
		let t = e.length, n = "[";
		t > 0 && (n += ar(e[0]));
		for (let r = 1; r < t; r++) n += ", " + ar(e[r]);
		return n += "]", n;
	}
	let n = /\[object ([^\]]+)\]/.exec(toString.call(e)), r;
	if (n && n.length > 1) r = n[1];
	else return toString.call(e);
	if (r == "Object") try {
		return "Object(" + JSON.stringify(e) + ")";
	} catch {
		return "Object";
	}
	return e instanceof Error ? `${e.name}: ${e.message}\n${e.stack}` : r;
}
function or(e, t) {
	return e >>>= 0, pr().subarray(e / 4, e / 4 + t);
}
function sr(e, t) {
	return e >>>= 0, gr().subarray(e / 2, e / 2 + t);
}
function cr(e, t) {
	return e >>>= 0, vr().subarray(e / 4, e / 4 + t);
}
function lr(e, t) {
	return e >>>= 0, br().subarray(e / 1, e / 1 + t);
}
var ur = null;
function dr() {
	return (ur === null || ur.buffer.detached === !0 || ur.buffer.detached === void 0 && ur.buffer !== K.memory.buffer) && (ur = new DataView(K.memory.buffer)), ur;
}
var fr = null;
function pr() {
	return (fr === null || fr.byteLength === 0) && (fr = new Float32Array(K.memory.buffer)), fr;
}
function mr(e, t) {
	return e >>>= 0, Dr(e, t);
}
var hr = null;
function gr() {
	return (hr === null || hr.byteLength === 0) && (hr = new Uint16Array(K.memory.buffer)), hr;
}
var _r = null;
function vr() {
	return (_r === null || _r.byteLength === 0) && (_r = new Uint32Array(K.memory.buffer)), _r;
}
var yr = null;
function br() {
	return (yr === null || yr.byteLength === 0) && (yr = new Uint8Array(K.memory.buffer)), yr;
}
function xr(e, t) {
	try {
		return e.apply(this, t);
	} catch (e) {
		let t = rr(e);
		K.__wbindgen_exn_store(t);
	}
}
function Sr(e) {
	return e == null;
}
function Cr(e, t, n) {
	if (n === void 0) {
		let n = Or.encode(e), r = t(n.length, 1) >>> 0;
		return br().subarray(r, r + n.length).set(n), kr = n.length, r;
	}
	let r = e.length, i = t(r, 1) >>> 0, a = br(), o = 0;
	for (; o < r; o++) {
		let t = e.charCodeAt(o);
		if (t > 127) break;
		a[i + o] = t;
	}
	if (o !== r) {
		o !== 0 && (e = e.slice(o)), i = n(i, r, r = o + e.length * 3, 1) >>> 0;
		let t = br().subarray(i + o, i + r), a = Or.encodeInto(e, t);
		o += a.written, i = n(i, r, o, 1) >>> 0;
	}
	return kr = o, i;
}
function G(e) {
	let t = K.__wbindgen_externrefs.get(e);
	return K.__externref_table_dealloc(e), t;
}
var wr = new TextDecoder("utf-8", {
	ignoreBOM: !0,
	fatal: !0
});
wr.decode();
var Tr = 2146435072, Er = 0;
function Dr(e, t) {
	return Er += t, Er >= Tr && (wr = new TextDecoder("utf-8", {
		ignoreBOM: !0,
		fatal: !0
	}), wr.decode(), Er = t), wr.decode(br().subarray(e, e + t));
}
var Or = new TextEncoder();
"encodeInto" in Or || (Or.encodeInto = function(e, t) {
	let n = Or.encode(e);
	return t.set(n), {
		read: e.length,
		written: n.length
	};
});
var kr = 0, K;
function Ar(e, t) {
	return K = e.exports, ur = null, fr = null, hr = null, _r = null, yr = null, K.__wbindgen_start(), K;
}
async function jr(e, t) {
	if (typeof Response == "function" && e instanceof Response) {
		if (typeof WebAssembly.instantiateStreaming == "function") try {
			return await WebAssembly.instantiateStreaming(e, t);
		} catch (t) {
			if (e.ok && n(e.type) && e.headers.get("Content-Type") !== "application/wasm") console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", t);
			else throw t;
		}
		let r = await e.arrayBuffer();
		return await WebAssembly.instantiate(r, t);
	}
	{
		let n = await WebAssembly.instantiate(e, t);
		return n instanceof WebAssembly.Instance ? {
			instance: n,
			module: e
		} : n;
	}
	function n(e) {
		switch (e) {
			case "basic":
			case "cors":
			case "default": return !0;
		}
		return !1;
	}
}
async function Mr(e) {
	if (K !== void 0) return K;
	e !== void 0 && (Object.getPrototypeOf(e) === Object.prototype ? {module_or_path: e} = e : console.warn("using deprecated parameters for the initialization function; pass a single object instead"));
	let t = $n();
	(typeof e == "string" || typeof Request == "function" && e instanceof Request || typeof URL == "function" && e instanceof URL) && (e = fetch(e));
	let { instance: n, module: r } = await jr(await e, t);
	return Ar(n, r);
}
//#endregion
//#region virtual:decode-64
function Nr(e) {
	return e > 64 && e < 91 ? e - 65 : e > 96 && e < 123 ? e - 71 : e > 47 && e < 58 ? e + 4 : e === 43 ? 62 : e === 47 ? 63 : 0;
}
function Pr(e, t) {
	let n = e.replace(/[^A-Za-z0-9+/]/g, ""), r = n.length, i = t ? Math.ceil((r * 3 + 1 >> 2) / t) * t : r * 3 + 1 >> 2, a = new Uint8Array(i), o, s, c = 0, l = 0;
	for (let e = 0; e < r; e++) if (s = e & 3, c |= Nr(n.charCodeAt(e)) << 6 * (3 - s), s === 3 || r - e === 1) {
		for (o = 0; o < 3 && l < i;) a[l] = c >>> (16 >>> o & 24) & 255, o++, l++;
		c = 0;
	}
	return a;
}
function Fr(e) {
	if (typeof Uint8Array.fromBase64 == "function") return Uint8Array.fromBase64(e);
	let t = atob(e), n = t.length, r = new Uint8Array(n);
	for (let e = 0; e < n; e++) r[e] = t.charCodeAt(e);
	return r;
}
//#endregion
//#region rust/spark-rs/pkg/spark_rs_bg.wasm?arraybuffer&base64
var Ir = (typeof atob == "function" ? Fr : Pr)((SPARK_WASM_B64_0 + SPARK_WASM_B64_1)).buffer, Lr = WebAssembly.compile(Ir), Rr = !1, zr = Mr({ module_or_path: Lr }).then((e) => {
	Rr = !0;
});
function Br() {
	return Rr;
}
//#endregion
//#region src/worker.ts?worker&inline
var Vr = "(function(){var e=class e{static __wrap(t){t>>>=0;let n=Object.create(e.prototype);return n.__wbg_ptr=t,S.register(n,n.__wbg_ptr,n),n}__destroy_into_raw(){let e=this.__wbg_ptr;return this.__wbg_ptr=0,S.unregister(this),e}free(){let e=this.__destroy_into_raw();J.__wbg_chunkdecoder_free(e,0)}finish(){let e=this.__destroy_into_raw(),t=J.chunkdecoder_finish(e);if(t[2])throw U(t[1]);return U(t[0])}push(e){let t=J.chunkdecoder_push(this.__wbg_ptr,e);if(t[1])throw U(t[0])}};Symbol.dispose&&(e.prototype[Symbol.dispose]=e.prototype.free);var t=class e{static __wrap(t){t>>>=0;let n=Object.create(e.prototype);return n.__wbg_ptr=t,C.register(n,n.__wbg_ptr,n),n}__destroy_into_raw(){let e=this.__wbg_ptr;return this.__wbg_ptr=0,C.unregister(this),e}free(){let e=this.__destroy_into_raw();J.__wbg_csplatarray_free(e,0)}bhatt_lod(e){J.csplatarray_bhatt_lod(this.__wbg_ptr,e)}has_lod(){return J.csplatarray_has_lod(this.__wbg_ptr)!==0}inject_rgba8(e){J.csplatarray_inject_rgba8(this.__wbg_ptr,e)}len(){return J.csplatarray_len(this.__wbg_ptr)>>>0}tiny_lod(e,t){J.csplatarray_tiny_lod(this.__wbg_ptr,e,t)}to_extsplats(){let e=J.csplatarray_to_extsplats(this.__wbg_ptr);if(e[2])throw U(e[1]);return U(e[0])}to_extsplats_lod(){let e=J.csplatarray_to_extsplats_lod(this.__wbg_ptr);if(e[2])throw U(e[1]);return U(e[0])}to_packedsplats(){let e=J.csplatarray_to_packedsplats(this.__wbg_ptr);if(e[2])throw U(e[1]);return U(e[0])}to_packedsplats_lod(){let e=J.csplatarray_to_packedsplats_lod(this.__wbg_ptr);if(e[2])throw U(e[1]);return U(e[0])}get maxShDegree(){return J.__wbg_get_csplatarray_maxShDegree(this.__wbg_ptr)>>>0}get numSplats(){return J.__wbg_get_csplatarray_numSplats(this.__wbg_ptr)>>>0}set maxShDegree(e){J.__wbg_set_csplatarray_maxShDegree(this.__wbg_ptr,e)}set numSplats(e){J.__wbg_set_csplatarray_numSplats(this.__wbg_ptr,e)}};Symbol.dispose&&(t.prototype[Symbol.dispose]=t.prototype.free);var n=class e{static __wrap(t){t>>>=0;let n=Object.create(e.prototype);return n.__wbg_ptr=t,w.register(n,n.__wbg_ptr,n),n}__destroy_into_raw(){let e=this.__wbg_ptr;return this.__wbg_ptr=0,w.unregister(this),e}free(){let e=this.__destroy_into_raw();J.__wbg_gsplatarray_free(e,0)}get maxShDegree(){return J.__wbg_get_gsplatarray_maxShDegree(this.__wbg_ptr)>>>0}get numSplats(){return J.__wbg_get_gsplatarray_numSplats(this.__wbg_ptr)>>>0}bhatt_lod(e){J.gsplatarray_bhatt_lod(this.__wbg_ptr,e)}concat(t){E(t,e);let n=J.gsplatarray_concat(this.__wbg_ptr,t.__wbg_ptr);if(n[1])throw U(n[0])}encode_to_spz(e,t,n){let r=this.__destroy_into_raw(),i=J.gsplatarray_encode_to_spz(r,e,t,z(n)?4294967297:n>>>0);if(i[2])throw U(i[1]);return U(i[0])}has_lod(){return J.gsplatarray_has_lod(this.__wbg_ptr)!==0}inject_rgba8(e){J.gsplatarray_inject_rgba8(this.__wbg_ptr,e)}len(){return J.gsplatarray_len(this.__wbg_ptr)>>>0}tiny_lod(e,t){J.gsplatarray_tiny_lod(this.__wbg_ptr,e,t)}to_extsplats(){let e=J.gsplatarray_to_extsplats(this.__wbg_ptr);if(e[2])throw U(e[1]);return U(e[0])}to_extsplats_lod(){let e=J.gsplatarray_to_extsplats_lod(this.__wbg_ptr);if(e[2])throw U(e[1]);return U(e[0])}to_packedsplats(e){let t=J.gsplatarray_to_packedsplats(this.__wbg_ptr,e);if(t[2])throw U(t[1]);return U(t[0])}to_packedsplats_lod(e){let t=J.gsplatarray_to_packedsplats_lod(this.__wbg_ptr,e);if(t[2])throw U(t[1]);return U(t[0])}transform(e){let t=J.gsplatarray_transform(this.__wbg_ptr,e);if(t[1])throw U(t[0])}set maxShDegree(e){J.__wbg_set_gsplatarray_maxShDegree(this.__wbg_ptr,e)}set numSplats(e){J.__wbg_set_gsplatarray_numSplats(this.__wbg_ptr,e)}};Symbol.dispose&&(n.prototype[Symbol.dispose]=n.prototype.free);function r(e,t,n,r,i,a){let o=J.bhatt_lod_extsplats(e,t,n,z(r)?0:T(r),i,z(a)?0:T(a));if(o[2])throw U(o[1]);return U(o[0])}function i(e,t,n,r,i,a){let o=J.bhatt_lod_packedsplats(e,t,z(n)?0:T(n),r,z(i)?0:T(i),a);if(o[2])throw U(o[1]);return U(o[0])}function a(t,n,r){var i=z(t)?0:H(t,J.__wbindgen_malloc,J.__wbindgen_realloc),a=q,o=z(n)?0:H(n,J.__wbindgen_malloc,J.__wbindgen_realloc),s=q;let c=J.decode_to_csplatarray(i,a,o,s,r);if(c[2])throw U(c[1]);return e.__wrap(c[0])}function o(t,n,r,i,a){var o=z(t)?0:H(t,J.__wbindgen_malloc,J.__wbindgen_realloc),s=q,c=z(n)?0:H(n,J.__wbindgen_malloc,J.__wbindgen_realloc),l=q;let u=J.decode_to_extsplats(o,s,c,l,z(r)?0:T(r),z(i)?0:T(i),z(a)?0:T(a));if(u[2])throw U(u[1]);return e.__wrap(u[0])}function s(t,n){var r=z(t)?0:H(t,J.__wbindgen_malloc,J.__wbindgen_realloc),i=q,a=z(n)?0:H(n,J.__wbindgen_malloc,J.__wbindgen_realloc),o=q;let s=J.decode_to_gsplatarray(r,i,a,o);if(s[2])throw U(s[1]);return e.__wrap(s[0])}function c(t,n,r,i,a,o){var s=z(t)?0:H(t,J.__wbindgen_malloc,J.__wbindgen_realloc),c=q,l=z(n)?0:H(n,J.__wbindgen_malloc,J.__wbindgen_realloc),u=q;let d=J.decode_to_packedsplats(s,c,l,u,r,z(i)?0:T(i),z(a)?0:T(a),z(o)?0:T(o));if(d[2])throw U(d[1]);return e.__wrap(d[0])}function l(e){J.dispose_lod_tree(e)}function u(e,t,n,r,i,a,o,s,c,l,u){let d=B(r,J.__wbindgen_malloc),f=q,p=B(i,J.__wbindgen_malloc),m=q,h=V(a,J.__wbindgen_malloc),g=q,_=V(o,J.__wbindgen_malloc),v=q,y=V(s,J.__wbindgen_malloc),b=q,x=V(c,J.__wbindgen_malloc),S=q,C=V(l,J.__wbindgen_malloc),w=q,T=V(u,J.__wbindgen_malloc),E=q,D=J.dynamic_traverse_lod_trees(e,t,z(n)?4294967297:Math.fround(n),d,f,p,m,h,g,_,v,y,b,x,S,C,w,T,E);if(D[2])throw U(D[1]);return U(D[0])}function d(e,t){let n=J.get_lod_tree_level(e,t);if(n[2])throw U(n[1]);return U(n[0])}function f(e,t){let n=J.init_lod_tree(e,t);if(n[2])throw U(n[1]);return U(n[0])}function p(e){let t=J.new_lod_tree(e);if(t[2])throw U(t[1]);return U(t[0])}function m(e){let t=J.new_shared_lod_tree(e);if(t[2])throw U(t[1]);return U(t[0])}function h(e,t,n){return J.sort32_splats(e,t,n)>>>0}function g(e,t,n){return J.sort_splats(e,t,n)>>>0}function _(e,t,n,r,i,a,o){let s=J.tiny_lod_extsplats(e,t,n,z(r)?0:T(r),i,a,z(o)?0:T(o));if(s[2])throw U(s[1]);return U(s[0])}function v(e,t,n,r,i,a,o){let s=J.tiny_lod_packedsplats(e,t,z(n)?0:T(n),r,i,z(a)?0:T(a),o);if(s[2])throw U(s[1]);return U(s[0])}function y(e,t,n,r,i,a,o,s,c,l,u){let d=B(r,J.__wbindgen_malloc),f=q,p=B(i,J.__wbindgen_malloc),m=q,h=V(a,J.__wbindgen_malloc),g=q,_=V(o,J.__wbindgen_malloc),v=q,y=V(s,J.__wbindgen_malloc),b=q,x=V(c,J.__wbindgen_malloc),S=q,C=V(l,J.__wbindgen_malloc),w=q,T=V(u,J.__wbindgen_malloc),E=q,D=J.traverse_lod_trees(e,t,z(n)?4294967297:Math.fround(n),d,f,p,m,h,g,_,v,y,b,x,S,C,w,T,E);if(D[2])throw U(D[1]);return U(D[0])}function b(e,t,n,r,i){let a=B(e,J.__wbindgen_malloc),o=q,s=B(t,J.__wbindgen_malloc),c=q,l=B(n,J.__wbindgen_malloc),u=q,d=B(r,J.__wbindgen_malloc),f=q,p=J.update_lod_trees(a,o,s,c,l,u,d,f,i);if(p[2])throw U(p[1]);return U(p[0])}function x(){return{__proto__:null,\"./spark_rs_bg.js\":{__proto__:null,__wbg_Error_2e59b1b37a9a34c3:function(e,t){return Error(N(e,t))},__wbg___wbindgen_boolean_get_a86c216575a75c30:function(e){let t=e,n=typeof t==`boolean`?t:void 0;return z(n)?16777215:+!!n},__wbg___wbindgen_debug_string_dd5d2d07ce9e6c57:function(e,t){let n=H(D(t),J.__wbindgen_malloc,J.__wbindgen_realloc),r=q;j().setInt32(e+4,r,!0),j().setInt32(e+0,n,!0)},__wbg___wbindgen_in_4bd7a57e54337366:function(e,t){return e in t},__wbg___wbindgen_is_falsy_c6ddfae1bb56d5ef:function(e){return!e},__wbg___wbindgen_is_function_49868bde5eb1e745:function(e){return typeof e==`function`},__wbg___wbindgen_is_object_40c5a80572e8f9d3:function(e){let t=e;return typeof t==`object`&&!!t},__wbg___wbindgen_is_undefined_c0cca72b82b86f4d:function(e){return e===void 0},__wbg___wbindgen_jsval_loose_eq_3a72ae764d46d944:function(e,t){return e==t},__wbg___wbindgen_number_get_7579aab02a8a620c:function(e,t){let n=t,r=typeof n==`number`?n:void 0;j().setFloat64(e+8,z(r)?0:r,!0),j().setInt32(e+0,!z(r),!0)},__wbg___wbindgen_string_get_914df97fcfa788f2:function(e,t){let n=t,r=typeof n==`string`?n:void 0;var i=z(r)?0:H(r,J.__wbindgen_malloc,J.__wbindgen_realloc),a=q;j().setInt32(e+4,a,!0),j().setInt32(e+0,i,!0)},__wbg___wbindgen_throw_81fc77679af83bc6:function(e,t){throw Error(N(e,t))},__wbg_call_7f2987183bb62793:function(){return R(function(e,t){return e.call(t)},arguments)},__wbg_csplatarray_new:function(e){return t.__wrap(e)},__wbg_done_547d467e97529006:function(e){return e.done},__wbg_error_a6fa202b58aa1cd3:function(e,t){let n,r;try{n=e,r=t,console.error(N(e,t))}finally{J.__wbindgen_free(n,r,1)}},__wbg_get_4848e350b40afc16:function(e,t){return e[t>>>0]},__wbg_get_ed0642c4b9d31ddf:function(){return R(function(e,t){return Reflect.get(e,t)},arguments)},__wbg_get_f96702c6245e4ef9:function(){return R(function(e,t){return Reflect.get(e,t)},arguments)},__wbg_get_unchecked_7d7babe32e9e6a54:function(e,t){return e[t>>>0]},__wbg_get_with_ref_key_6412cf3094599694:function(e,t){return e[t]},__wbg_gsplatarray_new:function(e){return n.__wrap(e)},__wbg_instanceof_ArrayBuffer_ff7c1337a5e3b33a:function(e){let t;try{t=e instanceof ArrayBuffer}catch{t=!1}return t},__wbg_instanceof_Uint8Array_4b8da683deb25d72:function(e){let t;try{t=e instanceof Uint8Array}catch{t=!1}return t},__wbg_isArray_db61795ad004c139:function(e){return Array.isArray(e)},__wbg_iterator_de403ef31815a3e6:function(){return Symbol.iterator},__wbg_length_0c32cb8543c8e4c8:function(e){return e.length},__wbg_length_1e701798fdcaa3b4:function(e){return e.length},__wbg_length_6e821edde497a532:function(e){return e.length},__wbg_length_a4ca9e78359b5f1f:function(e){return e.length},__wbg_length_fd4646b401926788:function(e){return e.length},__wbg_new_227d7c05414eb861:function(){return/* @__PURE__ */ Error()},__wbg_new_4f9fafbb3909af72:function(){return{}},__wbg_new_a560378ea1240b14:function(e){return new Uint8Array(e)},__wbg_new_f3c9df4f38f3f798:function(){return[]},__wbg_new_from_slice_2580ff33d0d10520:function(e,t){return new Uint8Array(te(e,t))},__wbg_new_with_length_26bffbe236bf73f9:function(e){return new Float32Array(e>>>0)},__wbg_new_with_length_41a22191b9bdfd66:function(e){return new Uint32Array(e>>>0)},__wbg_next_01132ed6134b8ef5:function(e){return e.next},__wbg_next_b3713ec761a9dbfd:function(){return R(function(e){return e.next()},arguments)},__wbg_prototypesetcall_3e05eb9545565046:function(e,t,n){Uint8Array.prototype.set.call(te(e,t),n)},__wbg_prototypesetcall_64c287a27cc24d27:function(e,t,n){Uint16Array.prototype.set.call(ee(e,t),n)},__wbg_prototypesetcall_e42275e601e14eeb:function(e,t,n){Uint32Array.prototype.set.call(k(e,t),n)},__wbg_push_6bdbc990be5ac37b:function(e,t){return e.push(t)},__wbg_set_448126769bf7c181:function(e,t,n){e.set(k(t,n))},__wbg_set_6be42768c690e380:function(e,t,n){e[t]=n},__wbg_set_6c60b2e8ad0e9383:function(e,t,n){e[t>>>0]=n},__wbg_set_81b4174352e6a095:function(e,t,n){e.set(t,n>>>0)},__wbg_set_8ee2d34facb8466e:function(){return R(function(e,t,n){return Reflect.set(e,t,n)},arguments)},__wbg_set_a98c8da6557e63de:function(e,t,n){e.set(O(t,n))},__wbg_set_index_338a66e40fc45dee:function(e,t,n){e[t>>>0]=n>>>0},__wbg_stack_3b0d974bbf31e44f:function(e,t){let n=t.stack,r=H(n,J.__wbindgen_malloc,J.__wbindgen_realloc),i=q;j().setInt32(e+4,i,!0),j().setInt32(e+0,r,!0)},__wbg_subarray_0f98d3fb634508ad:function(e,t,n){return e.subarray(t>>>0,n>>>0)},__wbg_subarray_517cd0f1811ab872:function(e,t,n){return e.subarray(t>>>0,n>>>0)},__wbg_subarray_d51e89458b3fdbf6:function(e,t,n){return e.subarray(t>>>0,n>>>0)},__wbg_value_7f6052747ccf940f:function(e){return e.value},__wbindgen_cast_0000000000000001:function(e){return e},__wbindgen_cast_0000000000000002:function(e,t){return O(e,t)},__wbindgen_cast_0000000000000003:function(e,t){return k(e,t)},__wbindgen_cast_0000000000000004:function(e,t){return N(e,t)},__wbindgen_cast_0000000000000005:function(e){return BigInt.asUintN(64,e)},__wbindgen_init_externref_table:function(){let e=J.__wbindgen_externrefs,t=e.grow(4);e.set(0,void 0),e.set(t+0,void 0),e.set(t+1,null),e.set(t+2,!0),e.set(t+3,!1)}}}}let S=typeof FinalizationRegistry>`u`?{register:()=>{},unregister:()=>{}}:new FinalizationRegistry(e=>J.__wbg_chunkdecoder_free(e>>>0,1)),C=typeof FinalizationRegistry>`u`?{register:()=>{},unregister:()=>{}}:new FinalizationRegistry(e=>J.__wbg_csplatarray_free(e>>>0,1)),w=typeof FinalizationRegistry>`u`?{register:()=>{},unregister:()=>{}}:new FinalizationRegistry(e=>J.__wbg_gsplatarray_free(e>>>0,1));function T(e){let t=J.__externref_table_alloc();return J.__wbindgen_externrefs.set(t,e),t}function E(e,t){if(!(e instanceof t))throw Error(`expected instance of ${t.name}`)}function D(e){let t=typeof e;if(t==`number`||t==`boolean`||e==null)return`${e}`;if(t==`string`)return`\"${e}\"`;if(t==`symbol`){let t=e.description;return t==null?`Symbol`:`Symbol(${t})`}if(t==`function`){let t=e.name;return typeof t==`string`&&t.length>0?`Function(${t})`:`Function`}if(Array.isArray(e)){let t=e.length,n=`[`;t>0&&(n+=D(e[0]));for(let r=1;r<t;r++)n+=`, `+D(e[r]);return n+=`]`,n}let n=/\\[object ([^\\]]+)\\]/.exec(toString.call(e)),r;if(n&&n.length>1)r=n[1];else return toString.call(e);if(r==`Object`)try{return`Object(`+JSON.stringify(e)+`)`}catch{return`Object`}return e instanceof Error?`${e.name}: ${e.message}\\n${e.stack}`:r}function O(e,t){return e>>>=0,ne().subarray(e/4,e/4+t)}function ee(e,t){return e>>>=0,re().subarray(e/2,e/2+t)}function k(e,t){return e>>>=0,ie().subarray(e/4,e/4+t)}function te(e,t){return e>>>=0,L().subarray(e/1,e/1+t)}let A=null;function j(){return(A===null||A.buffer.detached===!0||A.buffer.detached===void 0&&A.buffer!==J.memory.buffer)&&(A=new DataView(J.memory.buffer)),A}let M=null;function ne(){return(M===null||M.byteLength===0)&&(M=new Float32Array(J.memory.buffer)),M}function N(e,t){return e>>>=0,ae(e,t)}let P=null;function re(){return(P===null||P.byteLength===0)&&(P=new Uint16Array(J.memory.buffer)),P}let F=null;function ie(){return(F===null||F.byteLength===0)&&(F=new Uint32Array(J.memory.buffer)),F}let I=null;function L(){return(I===null||I.byteLength===0)&&(I=new Uint8Array(J.memory.buffer)),I}function R(e,t){try{return e.apply(this,t)}catch(e){let t=T(e);J.__wbindgen_exn_store(t)}}function z(e){return e==null}function B(e,t){let n=t(e.length*4,4)>>>0;return ie().set(e,n/4),q=e.length,n}function V(e,t){let n=t(e.length*4,4)>>>0;return ne().set(e,n/4),q=e.length,n}function H(e,t,n){if(n===void 0){let n=K.encode(e),r=t(n.length,1)>>>0;return L().subarray(r,r+n.length).set(n),q=n.length,r}let r=e.length,i=t(r,1)>>>0,a=L(),o=0;for(;o<r;o++){let t=e.charCodeAt(o);if(t>127)break;a[i+o]=t}if(o!==r){o!==0&&(e=e.slice(o)),i=n(i,r,r=o+e.length*3,1)>>>0;let t=L().subarray(i+o,i+r),a=K.encodeInto(e,t);o+=a.written,i=n(i,r,o,1)>>>0}return q=o,i}function U(e){let t=J.__wbindgen_externrefs.get(e);return J.__externref_table_dealloc(e),t}let W=new TextDecoder(`utf-8`,{ignoreBOM:!0,fatal:!0});W.decode();let G=0;function ae(e,t){return G+=t,G>=2146435072&&(W=new TextDecoder(`utf-8`,{ignoreBOM:!0,fatal:!0}),W.decode(),G=t),W.decode(L().subarray(e,e+t))}let K=new TextEncoder;`encodeInto`in K||(K.encodeInto=function(e,t){let n=K.encode(e);return t.set(n),{read:e.length,written:n.length}});let q=0,J;function oe(e,t){return J=e.exports,A=null,M=null,P=null,F=null,I=null,J.__wbindgen_start(),J}async function se(e,t){if(typeof Response==`function`&&e instanceof Response){if(typeof WebAssembly.instantiateStreaming==`function`)try{return await WebAssembly.instantiateStreaming(e,t)}catch(t){if(e.ok&&n(e.type)&&e.headers.get(`Content-Type`)!==`application/wasm`)console.warn(\"`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\\n\",t);else throw t}let r=await e.arrayBuffer();return await WebAssembly.instantiate(r,t)}{let n=await WebAssembly.instantiate(e,t);return n instanceof WebAssembly.Instance?{instance:n,module:e}:n}function n(e){switch(e){case`basic`:case`cors`:case`default`:return!0}return!1}}async function ce(e){if(J!==void 0)return J;e!==void 0&&(Object.getPrototypeOf(e)===Object.prototype?{module_or_path:e}=e:console.warn(`using deprecated parameters for the initialization function; pass a single object instead`));let t=x();(typeof e==`string`||typeof Request==`function`&&e instanceof Request||typeof URL==`function`&&e instanceof URL)&&(e=fetch(e));let{instance:n,module:r}=await se(await e,t);return oe(n,r)}let le={sortSplats16:ue,sortSplats32:de,loadPackedSplats:fe,loadExtSplats:pe,tinyLodPackedSplats:me,qualityLodPackedSplats:he,tinyLodExtSplats:ge,qualityLodExtSplats:_e,newLodTree:ve,newSharedLodTree:ye,initLodTree:be,disposeLodTree:xe,updateLodTrees:Se,traverseLodTrees:Ce,getLodTreeLevel:we,nextChunk:Ee};async function Y(e){let{id:t,name:n,args:r}=e.data;try{let e=le[n];if(!e)throw Error(`Unknown worker RPC: ${n}`);let i=await e(r,{sendStatus:e=>{self.postMessage({id:t,status:e},{transfer:$(e)})}});self.postMessage({id:t,result:i},{transfer:$(i)})}catch(e){console.warn(`Worker error: ${e}`),self.postMessage({id:t,error:e,trapped:e instanceof WebAssembly.RuntimeError},{transfer:$(e)})}}function ue({numSplats:e,readback:t,ordering:n}){return{activeSplats:g(e,t,n),readback:t,ordering:n}}function de({numSplats:e,readback:t,ordering:n}){return{activeSplats:h(e,t,n),readback:t,ordering:n}}async function X({decoder:e,fileBytes:t,url:n,requestHeader:r,withCredentials:i,chunked:a,chunkedLength:o,sendStatus:s}){let c,l=0;if(t)c=new ReadableStream({start(e){e.enqueue(t),e.close()}}),l=t.length;else if(n){let e=new Request(n,{headers:r?new Headers(r):void 0,credentials:i?`include`:`same-origin`}),t=await fetch(e);if(!t.ok||!t.body)throw Error(`Failed to fetch \"${n}\": ${t.status} ${t.statusText}`);c=t.body;let a=Number.parseInt(t.headers.get(`Content-Length`)||`0`);l=Number.isNaN(a)?0:a}else if(a)c=new ReadableStream({async start(e){async function t(){let t=new Promise(e=>{Te=e});s({nextChunk:!0});let n=await t;return n.length===0?(e.close(),!0):(e.enqueue(n),!1)}let n;do n=await t();while(!n)}}),l=o??0;else throw Error(`No url or fileBytes provided`);let u=c.getReader(),d=0;for(;;){let{done:t,value:n}=await u.read();if(t){u.releaseLock();break}d+=n.length,s({loaded:d,total:l}),e.push(n)}return e.finish()}function Z(e){return{numSplats:e.numSplats,packedArray:e.packed,extra:{sh1:e.sh1,sh2:e.sh2,sh3:e.sh3,sh1Codes:e.sh1Codes,sh2Codes:e.sh2Codes,sh3Codes:e.sh3Codes,lodTree:e.lodTree},splatEncoding:e.splatEncoding}}async function fe({url:e,requestHeader:t,withCredentials:n,fileBytes:r,fileType:i,pathName:o,chunked:s,chunkedLength:l,encoding:u,lod:d,lodBase:f,lodAbove:p,nonLod:m,sh1Codes:h,sh2Codes:g,sh3Codes:_},{sendStatus:v}){if(!d){let a=Z(await X({decoder:c(i,o??e,u,h,g,_),fileBytes:r,url:e,requestHeader:t,withCredentials:n,chunked:s,chunkedLength:l,sendStatus:v}));return a.splatEncoding.lodOpacity?{lodSplats:a}:a}let y=await X({decoder:a(i,o??e,u),fileBytes:r,url:e,requestHeader:t,withCredentials:n,chunked:s,chunkedLength:l,sendStatus:v});if(y.has_lod())return{lodSplats:Z(y.to_packedsplats_lod())};if(p!==void 0&&y.len()<p)return Z(y.to_packedsplats());let b={};m&&(b=Z(y.to_packedsplats()));let x=y.len(),S=d===`quality`?`Bhatt`:`Tiny`;console.log(`Loaded ${x} splats. Starting ${S} LoD build...`);let C=performance.now();if(d===`quality`){let e=Math.max(1.1,Math.min(2,f??1.25));y.bhatt_lod(e)}else{let e=Math.max(1.1,Math.min(2,f??1.5));y.tiny_lod(e,!1)}let w=performance.now()-C;console.log(`${S} LoD: ${x} -> ${y.len()} (${w} ms)`);let T=y.to_packedsplats_lod();return b.lodSplats=Z(T),b}function Q(e){return{numSplats:e.numSplats,extArrays:[e.ext0,e.ext1],extra:{sh1:e.sh1,sh2:e.sh2,sh3a:e.sh3a,sh3b:e.sh3b,sh1Codes:e.sh1Codes,sh2Codes:e.sh2Codes,sh3Codes:e.sh3Codes,lodTree:e.lodTree}}}async function pe({url:e,requestHeader:t,withCredentials:n,fileBytes:r,fileType:i,pathName:a,chunked:c,chunkedLength:l,lod:u,lodBase:d,lodAbove:f,nonLod:p,sh1Codes:m,sh2Codes:h,sh3Codes:g},{sendStatus:_}){if(!u){let s=Q(await X({decoder:o(i,a??e,m,h,g),fileBytes:r,url:e,requestHeader:t,withCredentials:n,chunked:c,chunkedLength:l,sendStatus:_}));return s.extra.lodTree?{lodSplats:s}:s}let v=await X({decoder:s(i,a??e),fileBytes:r,url:e,requestHeader:t,withCredentials:n,chunked:c,chunkedLength:l,sendStatus:_});if(v.has_lod())return{lodSplats:Q(v.to_extsplats_lod())};if(f!==void 0&&v.len()<f)return Q(v.to_extsplats());let y={};p&&(y=Q(v.to_extsplats()));let b=v.len(),x=u===`quality`?`Bhatt`:`Tiny`;console.log(`Loaded ${b} splats. Starting ${x} LoD build...`);let S=performance.now();if(u===`quality`){let e=Math.max(1.1,Math.min(2,d??1.75));v.bhatt_lod(e)}else{let e=Math.max(1.1,Math.min(2,d??1.5));v.tiny_lod(e,!1)}let C=performance.now()-S;console.log(`${x} LoD: ${b} -> ${v.len()} (${C} ms)`);let w=v.to_extsplats_lod();return y.lodSplats=Q(w),y}async function me({numSplats:e,packedArray:t,extra:n,lodBase:r,rgba:i,encoding:a}){let o=Math.max(1.1,Math.min(2,r??1.5)),s=performance.now(),c=v(e,t,n,o,!1,i,a),l=performance.now()-s,u=Z(c);return console.log(`Tiny LoD: ${e} -> ${u.numSplats} (${l} ms)`),u}async function he({numSplats:e,packedArray:t,extra:n,lodBase:r,rgba:a,encoding:o}){let s=Math.max(1.1,Math.min(2,r??1.75)),c=performance.now(),l=i(e,t,n,s,a,o),u=performance.now()-c,d=Z(l);return console.log(`Bhatt LoD: ${e} -> ${d.numSplats} (${u} ms)`),d}async function ge({numSplats:e,extArrays:t,extra:n,lodBase:r,rgba:i,encoding:a}){let o=Math.max(1.1,Math.min(2,r??1.5)),s=performance.now(),c=_(e,t[0],t[1],n,o,!1,i),l=performance.now()-s,u=Q(c);return console.log(`Tiny LoD: ${e} -> ${u.numSplats} (${l} ms)`),u}async function _e({numSplats:e,extArrays:t,extra:n,lodBase:i,rgba:a,encoding:o}){let s=Math.max(1.1,Math.min(2,i??1.75)),c=performance.now(),l=r(e,t[0],t[1],n,s,a),u=performance.now()-c,d=Q(l);return console.log(`Bhatt LoD: ${e} -> ${d.numSplats} (${u} ms)`),d}function ve({capacity:e}){let{lodId:t}=p(e);return{lodId:t}}function ye({lodId:e}){let{lodId:t}=m(e);return{lodId:t}}function be({numSplats:e,lodTree:t}){let{lodId:n,chunkToPage:r}=f(e,t);return{lodId:n,chunkToPage:r}}function xe({lodId:e}){l(e)}function Se({ranges:e}){b(new Uint32Array(e.map(({lodId:e})=>e)),new Uint32Array(e.map(({pageBase:e})=>e)),new Uint32Array(e.map(({chunkBase:e})=>e)),new Uint32Array(e.map(({count:e})=>e)),e.map(({lodTreeData:e})=>e))}function Ce({maxSplats:e,pixelScaleLimit:t,lastPixelLimit:n,instances:r,traverseMode:i}){let a=Object.entries(r),o=new Uint32Array(a.map(([e,t])=>t.lodId)),s=new Uint32Array(a.map(([e,t])=>t.rootPage??4294967295)),c=new Float32Array(a.flatMap(([e,t])=>{if(t.viewToObjectCols.length!==16)throw Error(`Incorrect array size for viewToObjectCols`);return t.viewToObjectCols})),l=new Float32Array(a.map(([e,t])=>t.lodScale)),d=new Float32Array(a.map(([e,t])=>t.behindFoveate)),f=new Float32Array(a.map(([e,t])=>t.coneFov0)),p=new Float32Array(a.map(([e,t])=>t.coneFov)),m=new Float32Array(a.map(([e,t])=>t.coneFoveate)),{instanceIndices:h,chunks:g,pixelLimit:_}=(i===`dynamic`?u:y)(e,t,n,o,s,c,l,d,m,f,p);return{keyIndices:a.reduce((e,[t,n],r)=>(e[t]=h[r],e),{}),chunks:g,pixelLimit:_}}function we({lodId:e,level:t}){return d(e,t)}let Te=e=>{};async function Ee({chunk:e}){Te(e)}function $(e){let t=[],n=/* @__PURE__ */ new Set;function r(e){e&&typeof e==`object`&&!n.has(e)&&(n.add(e),e instanceof ArrayBuffer?t.push(e):ArrayBuffer.isView(e)?t.push(e.buffer):Array.isArray(e)?e.forEach(r):Object.values(e).forEach(r))}return r(e),t}async function De(){let e,t=new Promise(t=>{e=t}),n=[],r=t=>{if(t.data.name===`init-wasm`){e(t.data.module);return}n.push(t)};self.addEventListener(`message`,r),await ce({module_or_path:await t}),self.removeEventListener(`message`,r),self.addEventListener(`message`,Y);for(let e of n)Y(e);n.length=0}De().catch(console.error)})();\n//# sourceMappingURL=worker-CfEXfboN.js.map", Hr = typeof self < "u" && self.Blob && new Blob(["(self.URL || self.webkitURL).revokeObjectURL(self.location.href);", Vr], { type: "text/javascript;charset=utf-8" });
function Ur(e) {
	let t;
	try {
		if (t = Hr && (self.URL || self.webkitURL).createObjectURL(Hr), !t) throw "";
		let n = new Worker(t, { name: e?.name });
		return n.addEventListener("error", () => {
			(self.URL || self.webkitURL).revokeObjectURL(t);
		}), n;
	} catch {
		return new Worker("data:text/javascript;charset=utf-8," + encodeURIComponent(Vr), { name: e?.name });
	}
}
//#endregion
//#region src/SplatWorker.ts
var Wr = class e {
	static {
		this.currentId = 0;
	}
	constructor() {
		this.queue = null, this.messages = {}, this.trapped = !1, this.worker = new Ur(), this.worker.onmessage = (e) => this.onMessage(e), Lr.then((e) => {
			this.worker.postMessage({
				name: "init-wasm",
				module: e
			});
		});
	}
	onMessage(e) {
		let { id: t, result: n, error: r, status: i, trapped: a } = e.data;
		a && (this.trapped = !0);
		let o = this.messages[t];
		o && (r === void 0 ? i === void 0 ? (delete this.messages[t], o.resolve(n)) : o.onStatus?.(i) : (delete this.messages[t], o.reject(r)));
	}
	tryExclusive(e) {
		return this.queue == null ? this.exclusive(e) : null;
	}
	async exclusive(e) {
		let t = this.queue;
		t == null ? this.queue = [] : await new Promise((e) => {
			t.push(() => e(void 0));
		});
		try {
			return await e(this);
		} finally {
			this.queue != null && (this.queue.length === 0 ? this.queue = null : this.queue.shift()());
		}
	}
	async call(t, n, r = {}) {
		let i = ++e.currentId, a = new Promise((e, t) => {
			this.messages[i] = {
				resolve: e,
				reject: t,
				onStatus: r.onStatus
			};
		});
		return this.worker.postMessage({
			id: i,
			name: t,
			args: n
		}, { transfer: Rt(n) }), await a;
	}
	dispose() {
		this.worker.terminate();
		let e = Object.values(this.messages);
		this.messages = {};
		for (let t of e) t.reject(/* @__PURE__ */ Error("Worker terminate"));
	}
}, Gr = new class {
	constructor(e = 4) {
		this.numWorkers = 0, this.freelist = [], this.queue = [], this.maxWorkers = e;
	}
	async withWorker(e) {
		let t = await this.allocWorker();
		try {
			return await e(t);
		} finally {
			this.freeWorker(t);
		}
	}
	async allocWorker() {
		let e = this.freelist.pop();
		if (e) return e;
		if (this.numWorkers < this.maxWorkers) {
			let e = new Wr();
			return this.numWorkers += 1, e;
		}
		return new Promise((e) => {
			this.queue.push(e);
		});
	}
	freeWorker(e) {
		if (this.numWorkers > this.maxWorkers) {
			--this.numWorkers;
			return;
		}
		if (e.trapped) {
			e.dispose(), this.freeWorker(new Wr());
			return;
		}
		let t = this.queue.shift();
		if (t) {
			t(e);
			return;
		}
		this.freelist.push(e);
	}
}(), q = { type: "Gsplat" }, J = { type: "CovSplat" }, Kr = { type: "PackedSplats" }, qr = { type: "ExtSplats" }, Jr = { type: "CovSplats" }, Yr = (e) => new mi({ packedSplats: e }), Xr = (e, t) => new gi({
	packedSplats: e,
	index: t
}), Zr = (e, t, n, r) => new _i({
	packedSplats: e,
	index: t,
	base: n,
	count: r
}), Qr = (e) => new yi({ extSplats: e }), $r = (e, t) => new xi({
	extSplats: e,
	index: t
}), ei = (e) => new Si({ covsplats: e }), ti = (e, t) => new wi({
	covSplats: e,
	index: t
}), ni = (e) => new Ti({ gsplat: e }), ri = (e) => new Ei({ gsplat: e }), ii = ({ gsplat: e, flags: t, index: n, center: r, scales: i, quaternion: a, rgba: o, rgb: s, opacity: c, x: l, y: u, z: d, r: f, g: p, b: m }) => new Di({
	gsplat: e,
	flags: t,
	index: n,
	center: r,
	scales: i,
	quaternion: a,
	rgba: o,
	rgb: s,
	opacity: c,
	x: l,
	y: u,
	z: d,
	r: f,
	g: p,
	b: m
}), ai = (e) => new ki({ gsplat: e }), oi = (e) => new Ai({ gsplat: e }), si = (e) => new ji({ gsplat: e }), ci = (e) => new Mi({ gsplat: e }), li = (e, { scale: t, rotate: n, translate: r, recolor: i }) => new Ni({
	gsplat: e,
	scale: t,
	rotate: n,
	translate: r,
	recolor: i
}), ui = (e) => new Ri({ index: e }), di = (e) => new zi({ index: e }), Y = B("\n  struct Gsplat {\n    vec3 center;\n    uint flags;\n    vec3 scales;\n    int index;\n    vec4 quaternion;\n    vec4 rgba;\n  };\n  const uint GSPLAT_FLAG_ACTIVE = 1u << 0u;\n\n  bool isGsplatActive(uint flags) {\n    return (flags & GSPLAT_FLAG_ACTIVE) != 0u;\n  }\n"), fi = B("\n  struct CovSplat {\n    vec3 center;\n    uint flags;\n    vec4 rgba;\n    vec3 xxyyzz;\n    int index;\n    vec3 xyxzyz;\n  };\n\n  bool isCovSplatActive(uint flags) {\n    return (flags & GSPLAT_FLAG_ACTIVE) != 0u;\n  }\n"), pi = B("\n  struct PackedSplats {\n    usampler2DArray textureArray;\n    int numSplats;\n    vec4 rgbMinMaxLnScaleMinMax;\n    bool lodOpacity;\n  };\n"), mi = class extends V {
	constructor({ packedSplats: e }) {
		super({
			a: e,
			outKey: "numSplats",
			outTypeFunc: () => "int"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.numSplats} = ${e.a}.numSplats;`];
	}
}, hi = B("\n  bool readPackedArray(usampler2DArray texture, int numSplats, vec4 rgbMinMaxLnScaleMinMax, int index, out Gsplat gsplat) {\n    if ((index >= 0) && (index < numSplats)) {\n      uvec4 packedData = texelFetch(texture, splatTexCoord(index), 0);\n      unpackSplatEncoding(packedData, gsplat.center, gsplat.scales, gsplat.quaternion, gsplat.rgba, rgbMinMaxLnScaleMinMax);\n      return true;\n    } else {\n      return false;\n    }\n  }\n"), gi = class extends L {
	constructor({ packedSplats: e, index: t }) {
		super({
			inTypes: {
				packedSplats: Kr,
				index: "int"
			},
			outTypes: { gsplat: q },
			inputs: {
				packedSplats: e,
				index: t
			},
			globals: () => [
				Y,
				pi,
				hi
			],
			statements: ({ inputs: e, outputs: t }) => {
				let { gsplat: n } = t;
				if (!n) return [];
				let { packedSplats: r, index: i } = e, a;
				return a = r && i ? z(`
            ${n}.flags = 0u;
            if (readPackedArray(${r}.textureArray, ${r}.numSplats, ${r}.rgbMinMaxLnScaleMinMax, ${i}, ${n})) {
              if (${r}.lodOpacity) {
                ${n}.rgba.a = 2.0 * ${n}.rgba.a;
              }
              bool zeroSize = all(equal(${n}.scales, vec3(0.0, 0.0, 0.0)));
              ${n}.flags = zeroSize ? 0u : GSPLAT_FLAG_ACTIVE;
            }
          `) : [`${n}.flags = 0u;`], a.push(`${n}.index = ${i ?? "0"};`), a;
			}
		});
	}
	dynoOut() {
		return new F(this, "gsplat");
	}
}, _i = class extends L {
	constructor({ packedSplats: e, index: t, base: n, count: r }) {
		super({
			inTypes: {
				packedSplats: Kr,
				index: "int",
				base: "int",
				count: "int"
			},
			outTypes: { gsplat: q },
			inputs: {
				packedSplats: e,
				index: t,
				base: n,
				count: r
			},
			globals: () => [
				Y,
				pi,
				hi
			],
			statements: ({ inputs: e, outputs: t }) => {
				let { gsplat: n } = t;
				if (!n) return [];
				let { packedSplats: r, index: i, base: a, count: o } = e, s;
				return s = r && i && a && o ? z(`
            ${n}.flags = 0u;
            if (readPackedArray(${r}.textureArray, ${r}.numSplats, ${r}.rgbMinMaxLnScaleMinMax, ${i}, ${n})) {
              if (${r}.lodOpacity) {
                ${n}.rgba.a = 2.0 * ${n}.rgba.a;
              }
              bool zeroSize = all(equal(${n}.scales, vec3(0.0, 0.0, 0.0)));
              ${n}.flags = zeroSize ? 0u : GSPLAT_FLAG_ACTIVE;
            }
          `) : [`${n}.flags = 0u;`], s.push(`${n}.index = ${i ?? "0"};`), s;
			}
		});
	}
	dynoOut() {
		return new F(this, "gsplat");
	}
}, vi = B("\n  struct ExtSplats {\n    usampler2DArray textureArray1;\n    usampler2DArray textureArray2;\n    int numSplats;\n  };\n"), yi = class extends V {
	constructor({ extSplats: e }) {
		super({
			a: e,
			outKey: "numSplats",
			outTypeFunc: () => "int"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.numSplats} = ${e.a}.numSplats;`];
	}
}, bi = B("\n  void readExtArrays(usampler2DArray texture1, usampler2DArray texture2, int numSplats, int index, out Gsplat gsplat) {\n    gsplat.flags = 0u;\n    if ((index >= 0) && (index < numSplats)) {\n      ivec3 coord = splatTexCoord(index);\n      uvec4 packed1 = texelFetch(texture1, coord, 0);\n      uvec4 packed2 = texelFetch(texture2, coord, 0);\n      unpackSplatExt(packed1, packed2, gsplat.center, gsplat.scales, gsplat.quaternion, gsplat.rgba);\n      gsplat.flags = all(equal(gsplat.scales, vec3(0.0, 0.0, 0.0))) ? 0u : GSPLAT_FLAG_ACTIVE;\n      gsplat.index = index;\n    }\n  }\n"), xi = class extends L {
	constructor({ extSplats: e, index: t }) {
		super({
			inTypes: {
				extSplats: qr,
				index: "int"
			},
			outTypes: { gsplat: q },
			inputs: {
				extSplats: e,
				index: t
			},
			globals: () => [
				Y,
				vi,
				bi
			],
			statements: ({ inputs: e, outputs: t }) => {
				let { gsplat: n } = t;
				if (!n) return [`${n}.flags = 0u;`];
				let { extSplats: r, index: i } = e;
				return r && i ? z(`
            readExtArrays(${r}.textureArray1, ${r}.textureArray2, ${r}.numSplats, ${i}, ${n});
          `) : [`${n}.flags = 0u;`];
			}
		});
	}
	dynoOut() {
		return new F(this, "gsplat");
	}
}, Si = class extends V {
	constructor({ covsplats: e }) {
		super({
			a: e,
			outKey: "numSplats",
			outTypeFunc: () => "int"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.numSplats} = ${e.a}.numSplats;`];
	}
}, Ci = B("\n  void readCovArrays(usampler2DArray texture1, usampler2DArray texture2, int numSplats, int index, out CovSplat covsplat) {\n    covsplat.flags = 0u;\n    if ((index >= 0) && (index < numSplats)) {\n      ivec3 coord = splatTexCoord(index);\n      uvec4 packed1 = texelFetch(texture1, coord, 0);\n      uvec4 packed2 = texelFetch(texture2, coord, 0);\n      unpackSplatExtCov(packed1, packed2, covsplat.center, covsplat.rgba, covsplat.xxyyzz, covsplat.xyxzyz);\n      covsplat.flags = (all(equal(covsplat.xxyyzz, vec3(0.0))) && all(equal(covsplat.xyxzyz, vec3(0.0)))) ? 0u : GSPLAT_FLAG_ACTIVE;\n      gsplat.index = index;\n    }\n  }\n"), wi = class extends L {
	constructor({ covSplats: e, index: t }) {
		super({
			inTypes: {
				covSplats: Jr,
				index: "int"
			},
			outTypes: { covsplat: J },
			inputs: {
				covSplats: e,
				index: t
			},
			globals: () => [
				Y,
				fi,
				Ci
			],
			statements: ({ inputs: e, outputs: t }) => {
				let { covsplat: n } = t;
				if (!n) return [`${n}.flags = 0u;`];
				let { covSplats: r, index: i } = e;
				return r && i ? z(`
            readCovArrays(${r}.textureArray, ${r}.numSplats, ${i}, ${n});
          `) : [`${n}.flags = 0u;`];
			}
		});
	}
	dynoOut() {
		return new F(this, "covsplat");
	}
}, Ti = class extends L {
	constructor({ gsplat: e }) {
		super({
			inTypes: { gsplat: q },
			outTypes: { covsplat: J },
			inputs: { gsplat: e },
			globals: () => [Y, fi],
			statements: ({ inputs: e, outputs: t }) => {
				let { gsplat: n } = e, { covsplat: r } = t;
				return n ? z(`
          ${r}.flags = 0u;
          if (isGsplatActive(${n}.flags)) {
            ${r}.flags = ${n}.flags;
            ${r}.index = ${n}.index;
            ${r}.rgba = ${n}.rgba;
            ${r}.center = ${n}.center;
            mat3 m = scaleQuaternionToMatrix(${n}.scales, ${n}.quaternion);
            m = m * transpose(m);
            ${r}.xxyyzz = vec3(m[0][0], m[1][1], m[2][2]);
            ${r}.xyxzyz = vec3(m[0][1], m[0][2], m[1][2]);
          }
        `) : [`${r}.flags = 0u;`];
			}
		});
	}
	dynoOut() {
		return new F(this, "covsplat");
	}
}, Ei = class extends L {
	constructor({ gsplat: e }) {
		super({
			inTypes: { gsplat: q },
			outTypes: {
				flags: "uint",
				active: "bool",
				index: "int",
				center: "vec3",
				scales: "vec3",
				quaternion: "vec4",
				rgba: "vec4",
				rgb: "vec3",
				opacity: "float",
				x: "float",
				y: "float",
				z: "float",
				r: "float",
				g: "float",
				b: "float"
			},
			inputs: { gsplat: e },
			globals: () => [Y],
			statements: ({ inputs: e, outputs: t }) => {
				let { gsplat: n } = e, { flags: r, active: i, index: a, center: o, scales: s, quaternion: c, rgba: l, rgb: u, opacity: d, x: f, y: p, z: m, r: h, g, b: _ } = t;
				return [
					r ? `${r} = ${n ? `${n}.flags` : "0u"};` : null,
					i ? `${i} = isGsplatActive(${n ? `${n}.flags` : "0u"});` : null,
					a ? `${a} = ${n ? `${n}.index` : "0"};` : null,
					o ? `${o} = ${n ? `${n}.center` : "vec3(0.0, 0.0, 0.0)"};` : null,
					s ? `${s} = ${n ? `${n}.scales` : "vec3(0.0, 0.0, 0.0)"};` : null,
					c ? `${c} = ${n ? `${n}.quaternion` : "vec4(0.0, 0.0, 0.0, 1.0)"};` : null,
					l ? `${l} = ${n ? `${n}.rgba` : "vec4(0.0, 0.0, 0.0, 0.0)"};` : null,
					u ? `${u} = ${n ? `${n}.rgba.rgb` : "vec3(0.0, 0.0, 0.0)"};` : null,
					d ? `${d} = ${n ? `${n}.rgba.a` : "0.0"};` : null,
					f ? `${f} = ${n ? `${n}.center.x` : "0.0"};` : null,
					p ? `${p} = ${n ? `${n}.center.y` : "0.0"};` : null,
					m ? `${m} = ${n ? `${n}.center.z` : "0.0"};` : null,
					h ? `${h} = ${n ? `${n}.rgba.r` : "0.0"};` : null,
					g ? `${g} = ${n ? `${n}.rgba.g` : "0.0"};` : null,
					_ ? `${_} = ${n ? `${n}.rgba.b` : "0.0"};` : null
				].filter(Boolean);
			}
		});
	}
}, Di = class extends L {
	constructor({ gsplat: e, flags: t, index: n, center: r, scales: i, quaternion: a, rgba: o, rgb: s, opacity: c, x: l, y: u, z: d, r: f, g: p, b: m }) {
		super({
			inTypes: {
				gsplat: q,
				flags: "uint",
				index: "int",
				center: "vec3",
				scales: "vec3",
				quaternion: "vec4",
				rgba: "vec4",
				rgb: "vec3",
				opacity: "float",
				x: "float",
				y: "float",
				z: "float",
				r: "float",
				g: "float",
				b: "float"
			},
			outTypes: { gsplat: q },
			inputs: {
				gsplat: e,
				flags: t,
				index: n,
				center: r,
				scales: i,
				quaternion: a,
				rgba: o,
				rgb: s,
				opacity: c,
				x: l,
				y: u,
				z: d,
				r: f,
				g: p,
				b: m
			},
			globals: () => [Y],
			statements: ({ inputs: e, outputs: t }) => {
				let { gsplat: n } = t;
				if (!n) return [];
				let { gsplat: r, flags: i, index: a, center: o, scales: s, quaternion: c, rgba: l, rgb: u, opacity: d, x: f, y: p, z: m, r: h, g, b: _ } = e;
				return [
					`${n}.flags = ${i ?? (r ? `${r}.flags` : "0u")};`,
					`${n}.index = ${a ?? (r ? `${r}.index` : "0")};`,
					`${n}.center = ${o ?? (r ? `${r}.center` : "vec3(0.0, 0.0, 0.0)")};`,
					`${n}.scales = ${s ?? (r ? `${r}.scales` : "vec3(0.0, 0.0, 0.0)")};`,
					`${n}.quaternion = ${c ?? (r ? `${r}.quaternion` : "vec4(0.0, 0.0, 0.0, 1.0)")};`,
					`${n}.rgba = ${l ?? (r ? `${r}.rgba` : "vec4(0.0, 0.0, 0.0, 0.0)")};`,
					u ? `${n}.rgba.rgb = ${u};` : null,
					d ? `${n}.rgba.a = ${d};` : null,
					f ? `${n}.center.x = ${f};` : null,
					p ? `${n}.center.y = ${p};` : null,
					m ? `${n}.center.z = ${m};` : null,
					h ? `${n}.rgba.r = ${h};` : null,
					g ? `${n}.rgba.g = ${g};` : null,
					_ ? `${n}.rgba.b = ${_};` : null
				].filter(Boolean);
			}
		});
	}
	dynoOut() {
		return new F(this, "gsplat");
	}
}, Oi = B("\n  vec3 gsplatNormal(vec3 scales, vec4 quaternion) {\n    float minScale = min(scales.x, min(scales.y, scales.z));\n    vec3 normal;\n    if (scales.z == minScale) {\n      normal = vec3(0.0, 0.0, 1.0);\n    } else if (scales.y == minScale) {\n      normal = vec3(0.0, 1.0, 0.0);\n    } else {\n      normal = vec3(1.0, 0.0, 0.0);\n    }\n    return quatVec(quaternion, normal);\n  }\n"), ki = class extends V {
	constructor({ gsplat: e }) {
		super({
			a: e,
			outKey: "normal",
			outTypeFunc: () => "vec3"
		}), this.globals = () => [Y, Oi], this.statements = ({ inputs: e, outputs: t }) => [`${t.normal} = gsplatNormal(${e.a}.scales, ${e.a}.quaternion);`];
	}
}, Ai = class extends V {
	constructor({ gsplat: e }) {
		super({
			a: e,
			outKey: "xaxis",
			outTypeFunc: () => "vec3"
		}), this.globals = () => [Y], this.statements = ({ inputs: e, outputs: t }) => [`${t.xaxis} = quatVec(${e.a}.quaternion, vec3(1.0, 0.0, 0.0));`];
	}
}, ji = class extends V {
	constructor({ gsplat: e }) {
		super({
			a: e,
			outKey: "yaxis",
			outTypeFunc: () => "vec3"
		}), this.globals = () => [Y], this.statements = ({ inputs: e, outputs: t }) => [`${t.yaxis} = quatVec(${e.a}.quaternion, vec3(0.0, 1.0, 0.0));`];
	}
}, Mi = class extends V {
	constructor({ gsplat: e }) {
		super({
			a: e,
			outKey: "zaxis",
			outTypeFunc: () => "vec3"
		}), this.globals = () => [Y], this.statements = ({ inputs: e, outputs: t }) => [`${t.zaxis} = quatVec(${e.a}.quaternion, vec3(0.0, 0.0, 1.0));`];
	}
}, Ni = class extends L {
	constructor({ gsplat: e, scale: t, rotate: n, translate: r, recolor: i }) {
		super({
			inTypes: {
				gsplat: q,
				scale: "float",
				rotate: "vec4",
				translate: "vec3",
				recolor: "vec4"
			},
			outTypes: { gsplat: q },
			inputs: {
				gsplat: e,
				scale: t,
				rotate: n,
				translate: r,
				recolor: i
			},
			globals: () => [Y],
			statements: ({ inputs: e, outputs: t, compile: n }) => {
				let { gsplat: r } = t;
				if (!r || !e.gsplat) return [];
				let { scale: i, rotate: a, translate: o, recolor: s } = e, c = n.indent;
				return [
					`${r} = ${e.gsplat};`,
					`if (isGsplatActive(${r}.flags)) {`,
					i ? `${c}${r}.center *= ${i};` : null,
					a ? `${c}${r}.center = quatVec(${a}, ${r}.center);` : null,
					o ? `${c}${r}.center += ${o};` : null,
					i ? `${c}${r}.scales *= ${i};` : null,
					a ? `${c}${r}.quaternion = quatQuat(${a}, ${r}.quaternion);` : null,
					s ? `${c}${r}.rgba *= ${s};` : null,
					"}"
				].filter(Boolean);
			}
		});
	}
	dynoOut() {
		return new F(this, "gsplat");
	}
}, Pi = (e) => new Ii({ covsplat: e }), Fi = ({ covsplat: e, flags: t, index: n, center: r, rgba: i, rgb: a, opacity: o, x: s, y: c, z: l, r: u, g: d, b: f }) => new Li({
	covsplat: e,
	flags: t,
	index: n,
	center: r,
	rgba: i,
	rgb: a,
	opacity: o,
	x: s,
	y: c,
	z: l,
	r: u,
	g: d,
	b: f
}), Ii = class extends L {
	constructor({ covsplat: e }) {
		super({
			inTypes: { covsplat: J },
			outTypes: {
				flags: "uint",
				active: "bool",
				index: "int",
				center: "vec3",
				rgba: "vec4",
				rgb: "vec3",
				opacity: "float",
				x: "float",
				y: "float",
				z: "float",
				r: "float",
				g: "float",
				b: "float"
			},
			inputs: { covsplat: e },
			globals: () => [fi],
			statements: ({ inputs: e, outputs: t }) => {
				let { covsplat: n } = e, { flags: r, active: i, index: a, center: o, rgba: s, rgb: c, opacity: l, x: u, y: d, z: f, r: p, g: m, b: h } = t;
				return [
					r ? `${r} = ${n ? `${n}.flags` : "0u"};` : null,
					i ? `${i} = isCovSplatActive(${n ? `${n}.flags` : "0u"});` : null,
					a ? `${a} = ${n ? `${n}.index` : "0"};` : null,
					o ? `${o} = ${n ? `${n}.center` : "vec3(0.0, 0.0, 0.0)"};` : null,
					s ? `${s} = ${n ? `${n}.rgba` : "vec4(0.0, 0.0, 0.0, 0.0)"};` : null,
					c ? `${c} = ${n ? `${n}.rgba.rgb` : "vec3(0.0, 0.0, 0.0)"};` : null,
					l ? `${l} = ${n ? `${n}.rgba.a` : "0.0"};` : null,
					u ? `${u} = ${n ? `${n}.center.x` : "0.0"};` : null,
					d ? `${d} = ${n ? `${n}.center.y` : "0.0"};` : null,
					f ? `${f} = ${n ? `${n}.center.z` : "0.0"};` : null,
					p ? `${p} = ${n ? `${n}.rgba.r` : "0.0"};` : null,
					m ? `${m} = ${n ? `${n}.rgba.g` : "0.0"};` : null,
					h ? `${h} = ${n ? `${n}.rgba.b` : "0.0"};` : null
				].filter(Boolean);
			}
		});
	}
}, Li = class extends L {
	constructor({ covsplat: e, flags: t, index: n, center: r, rgba: i, rgb: a, opacity: o, x: s, y: c, z: l, r: u, g: d, b: f }) {
		super({
			inTypes: {
				covsplat: J,
				flags: "uint",
				index: "int",
				center: "vec3",
				rgba: "vec4",
				rgb: "vec3",
				opacity: "float",
				x: "float",
				y: "float",
				z: "float",
				r: "float",
				g: "float",
				b: "float"
			},
			outTypes: { covsplat: J },
			inputs: {
				covsplat: e,
				flags: t,
				index: n,
				center: r,
				rgba: i,
				rgb: a,
				opacity: o,
				x: s,
				y: c,
				z: l,
				r: u,
				g: d,
				b: f
			},
			globals: () => [fi],
			statements: ({ inputs: e, outputs: t }) => {
				let { covsplat: n } = t;
				if (!n) return [];
				let { covsplat: r, flags: i, index: a, center: o, rgba: s, rgb: c, opacity: l, x: u, y: d, z: f, r: p, g: m, b: h } = e;
				return [
					`${n}.flags = ${i ?? (r ? `${r}.flags` : "0u")};`,
					`${n}.index = ${a ?? (r ? `${r}.index` : "0")};`,
					`${n}.center = ${o ?? (r ? `${r}.center` : "vec3(0.0, 0.0, 0.0)")};`,
					`${n}.rgba = ${s ?? (r ? `${r}.rgba` : "vec4(0.0, 0.0, 0.0, 0.0)")};`,
					c ? `${n}.rgba.rgb = ${c};` : null,
					l ? `${n}.rgba.a = ${l};` : null,
					u ? `${n}.center.x = ${u};` : null,
					d ? `${n}.center.y = ${d};` : null,
					f ? `${n}.center.z = ${f};` : null,
					p ? `${n}.rgba.r = ${p};` : null,
					m ? `${n}.rgba.g = ${m};` : null,
					h ? `${n}.rgba.b = ${h};` : null,
					`${n}.xxyyzz = ${r ? `${r}.xxyyzz` : "vec3(0.0, 0.0, 0.0)"};`,
					`${n}.xyxzyz = ${r ? `${r}.xyxzyz` : "vec3(0.0, 0.0, 0.0)"};`
				].filter(Boolean);
			}
		});
	}
	dynoOut() {
		return new F(this, "covsplat");
	}
}, Ri = class extends L {
	constructor({ index: e }) {
		super({
			inTypes: { index: "int" },
			outTypes: { coord: "ivec3" },
			inputs: { index: e },
			statements: ({ inputs: e, outputs: t }) => {
				let { index: n } = e, { coord: r } = t;
				return !n || !r ? [] : [`${r} = splatTexCoord(${n});`];
			}
		});
	}
	dynoOut() {
		return new F(this, "coord");
	}
}, zi = class extends L {
	constructor({ index: e }) {
		super({
			inTypes: { index: "int" },
			outTypes: { coord: "ivec3" },
			inputs: { index: e },
			statements: ({ inputs: e, outputs: t }) => {
				let { index: n } = e, { coord: r } = t;
				return !n || !r ? [] : [`${r} = pagedSplatTexCoord(${n});`];
			}
		});
	}
	dynoOut() {
		return new F(this, "coord");
	}
}, Bi = (e, t) => new qi({
	gsplat: e,
	rgbMinMaxLnScaleMinMax: t
}), Vi = (e, t) => new Ji({
	covsplat: e,
	rgbMinMaxLnScaleMinMax: t
}), Hi = (e) => new Yi({ gsplat: e }), Ui = (e) => new Xi({ covsplat: e }), Wi = (e, t, n, r) => new Zi({
	gsplat: e,
	viewCenter: t,
	viewDir: n,
	sortRadial: r
}), Gi = (e, t, n, r) => new Qi({
	covsplat: e,
	viewCenter: t,
	viewDir: n,
	sortRadial: r
}), Ki = (e) => new $i({ rgba8: e }), qi = class extends L {
	constructor({ gsplat: e, rgbMinMaxLnScaleMinMax: t }) {
		super({
			inTypes: {
				gsplat: q,
				rgbMinMaxLnScaleMinMax: "vec4"
			},
			inputs: {
				gsplat: e,
				rgbMinMaxLnScaleMinMax: t
			},
			globals: () => [Y],
			statements: ({ inputs: e, outputs: t }) => {
				let { gsplat: n, rgbMinMaxLnScaleMinMax: r } = e;
				return n && r ? z(`
            if (isGsplatActive(${n}.flags)) {
              target = packSplatEncoding(${n}.center, ${n}.scales, ${n}.quaternion, ${n}.rgba, ${r});
            } else {
              target = uvec4(0u, 0u, 0u, 0u);
            }
          `) : ["target = uvec4(0u, 0u, 0u, 0u);"];
			}
		});
	}
}, Ji = class extends L {
	constructor({ covsplat: e, rgbMinMaxLnScaleMinMax: t }) {
		super({
			inTypes: {
				covsplat: J,
				rgbMinMaxLnScaleMinMax: "vec4"
			},
			inputs: {
				covsplat: e,
				rgbMinMaxLnScaleMinMax: t
			},
			globals: () => [fi],
			statements: ({ inputs: e }) => {
				let { covsplat: t, rgbMinMaxLnScaleMinMax: n } = e;
				return t && n ? z(`
            if (isCovSplatActive(${t}.flags)) {
              target = packSplatCovEncoding(${t}.center, ${t}.rgba, ${t}.xxyyzz, ${t}.xyxzyz, ${n});
            } else {
              target = uvec4(0u);
            }
          `) : ["target = uvec4(0u);"];
			}
		});
	}
}, Yi = class extends L {
	constructor({ gsplat: e }) {
		super({
			inTypes: { gsplat: q },
			inputs: { gsplat: e },
			globals: () => [Y],
			statements: ({ inputs: e }) => {
				let { gsplat: t } = e;
				return t ? z(`
            if (isGsplatActive(${t}.flags)) {
              packSplatExt(target, target2, ${t}.center, ${t}.scales, ${t}.quaternion, ${t}.rgba);
            } else {
              target = uvec4(0u);
              target2 = uvec4(0u);
            }
          `) : ["target = uvec4(0u);", "target2 = uvec4(0u);"];
			}
		});
	}
}, Xi = class extends L {
	constructor({ covsplat: e }) {
		super({
			inTypes: { covsplat: J },
			inputs: { covsplat: e },
			globals: () => [fi],
			statements: ({ inputs: e }) => {
				let { covsplat: t } = e;
				return t ? z(`
            if (isCovSplatActive(${t}.flags)) {
              packSplatExtCov(target, target2, ${t}.center, ${t}.rgba, ${t}.xxyyzz, ${t}.xyxzyz);
            } else {
              target = uvec4(0u);
              target2 = uvec4(0u);
            }
          `) : ["target = uvec4(0u);", "target2 = uvec4(0u);"];
			}
		});
	}
}, Zi = class extends L {
	constructor({ gsplat: e, viewCenter: t, viewDir: n, sortRadial: r }) {
		super({
			inTypes: {
				gsplat: q,
				viewCenter: "vec3",
				viewDir: "vec3",
				sortRadial: "bool"
			},
			inputs: {
				gsplat: e,
				viewCenter: t,
				viewDir: n,
				sortRadial: r
			},
			globals: () => [Y],
			statements: ({ inputs: e }) => {
				let { gsplat: t, viewCenter: n, viewDir: r, sortRadial: i } = e;
				return t && n && r && i ? z(`
            float metric = 1.0 / 0.0;
            if (isGsplatActive(${t}.flags)) {
              vec3 center = ${t}.center - ${n};
              if (${i}) {
                metric = length(center);
              } else {
                float bias = 100.0; // reduce popping
                metric = dot(center, ${r}) + bias;
              }
            }
            target3 = floatToVec4(metric);
          `) : [];
			}
		});
	}
}, Qi = class extends L {
	constructor({ covsplat: e, viewCenter: t, viewDir: n, sortRadial: r }) {
		super({
			inTypes: {
				covsplat: J,
				viewCenter: "vec3",
				viewDir: "vec3",
				sortRadial: "bool"
			},
			inputs: {
				covsplat: e,
				viewCenter: t,
				viewDir: n,
				sortRadial: r
			},
			globals: () => [fi],
			statements: ({ inputs: e }) => {
				let { covsplat: t, viewCenter: n, viewDir: r, sortRadial: i } = e;
				return t && n && r && i ? z(`
            float metric = 1.0 / 0.0;
            if (isCovSplatActive(${t}.flags)) {
              vec3 center = ${t}.center - ${n};
              if (${i}) {
                metric = length(center);
              } else {
                float bias = 100.0; // reduce popping
                metric = dot(center, ${r}) + bias;
              }
            }
            target3 = floatToVec4(metric);
          `) : [];
			}
		});
	}
}, $i = class extends L {
	constructor({ rgba8: e }) {
		super({
			inTypes: { rgba8: "vec4" },
			inputs: { rgba8: e },
			statements: ({ inputs: e, outputs: t }) => [`target = ${e.rgba8 ?? "vec4(0.0, 0.0, 0.0, 0.0)"};`]
		});
	}
	dynoOut() {
		return new F(this, "rgba8");
	}
}, ea = (e, t, n) => new X({
	key: e,
	type: t,
	value: n
}), ta = (e = !1, t) => new Wa({
	key: t,
	value: e
}), na = (e = 0, t) => new Ga({
	key: t,
	value: e
}), ra = (e = 0, t) => new Ka({
	key: t,
	value: e
}), ia = (e = 0, t) => new qa({
	key: t,
	value: e
}), aa = (e, t) => new Ja({
	key: t,
	value: e
}), oa = (e, t) => new Ya({
	key: t,
	value: e
}), sa = (e, t) => new Xa({
	key: t,
	value: e
}), ca = (e, t) => new Za({
	key: t,
	value: e
}), la = (e, t) => new Qa({
	key: t,
	value: e
}), ua = (e, t) => new $a({
	key: t,
	value: e
}), da = (e, t) => new eo({
	key: t,
	value: e
}), fa = (e, t) => new to({
	key: t,
	value: e
}), pa = (e, t) => new no({
	key: t,
	value: e
}), ma = (e, t) => new ro({
	key: t,
	value: e
}), ha = (e, t) => new io({
	key: t,
	value: e
}), ga = (e, t) => new ao({
	key: t,
	value: e
}), _a = (e, t) => new oo({
	key: t,
	value: e
}), va = (e, t) => new so({
	key: t,
	value: e
}), ya = (e, t) => new co({
	key: t,
	value: e
}), ba = (e, t) => new lo({
	key: t,
	value: e
}), xa = (e, t) => new uo({
	key: t,
	value: e
}), Sa = (e, t) => new fo({
	key: t,
	value: e
}), Ca = (e, t) => new po({
	key: t,
	value: e
}), wa = (e, t) => new mo({
	key: t,
	value: e
}), Ta = (e, t) => new ho({
	key: t,
	value: e
}), Ea = (e, t) => new go({
	key: t,
	value: e
}), Da = (e, t) => new _o({
	key: t,
	value: e
}), Oa = (e, t) => new vo({
	key: t,
	value: e
}), ka = (e, t) => new yo({
	key: t,
	value: e
}), Aa = (e, t) => new bo({
	key: t,
	value: e
}), ja = (e, t) => new xo({
	key: t,
	value: e
}), Ma = (e, t) => new So({
	key: t,
	value: e
}), Na = (e, t) => new Co({
	key: e,
	value: t
}), Pa = (e, t) => new wo({
	key: t,
	value: e
}), Fa = (e, t) => new To({
	key: t,
	value: e
}), Ia = (e, t) => new Eo({
	key: t,
	value: e
}), La = (e, t) => new Do({
	key: t,
	value: e
}), Ra = (e, t) => new Oo({
	key: t,
	value: e
}), za = (e, t) => new ko({
	key: t,
	value: e
}), Ba = (e, t) => new Ao({
	key: t,
	value: e
}), Va = (e, t) => new jo({
	key: t,
	value: e
}), Ha = (e, t) => new Mo({
	key: t,
	value: e
}), Ua = (e, t) => new No({
	key: t,
	value: e
}), X = class extends L {
	constructor({ key: e, type: t, count: n, value: r, update: i, globals: a }) {
		e ??= "value", super({
			outTypes: { [e]: t },
			update: () => {
				if (i) {
					let e = i(this.value);
					e !== void 0 && (this.value = e);
				}
				this.uniform.value = this.value;
			},
			generate: ({ inputs: r, outputs: i }) => {
				let o = a?.({
					inputs: r,
					outputs: i
				}) ?? [], s = {}, c = i[e];
				return c && (o.push(`uniform ${pt(c, t, n)};`), s[c] = this.uniform), {
					globals: o,
					uniforms: s
				};
			}
		}), this.type = t, this.count = n, this.value = r, this.uniform = { value: r }, this.outKey = e;
	}
	dynoOut() {
		return new F(this, this.outKey);
	}
}, Wa = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "bool",
			value: t,
			update: n
		});
	}
}, Ga = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "uint",
			value: t,
			update: n
		});
	}
}, Ka = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "int",
			value: t,
			update: n
		});
	}
}, qa = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "float",
			value: t,
			update: n
		});
	}
}, Ja = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "bvec2",
			value: t,
			update: n
		});
	}
}, Ya = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "uvec2",
			value: t,
			update: n
		});
	}
}, Xa = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "ivec2",
			value: t,
			update: n
		});
	}
}, Za = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "vec2",
			value: t,
			update: n
		});
	}
}, Qa = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "bvec3",
			value: t,
			update: n
		});
	}
}, $a = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "uvec3",
			value: t,
			update: n
		});
	}
}, eo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "ivec3",
			value: t,
			update: n
		});
	}
}, to = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "vec3",
			value: t,
			update: n
		});
	}
}, no = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "bvec4",
			value: t,
			update: n
		});
	}
}, ro = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "uvec4",
			value: t,
			update: n
		});
	}
}, io = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "ivec4",
			value: t,
			update: n
		});
	}
}, ao = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "vec4",
			value: t,
			update: n
		});
	}
}, oo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat2",
			value: t,
			update: n
		});
	}
}, so = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat2x2",
			value: t,
			update: n
		});
	}
}, co = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat2x3",
			value: t,
			update: n
		});
	}
}, lo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat2x4",
			value: t,
			update: n
		});
	}
}, uo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat3",
			value: t,
			update: n
		});
	}
}, fo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat3x2",
			value: t,
			update: n
		});
	}
}, po = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat3x3",
			value: t,
			update: n
		});
	}
}, mo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat3x4",
			value: t,
			update: n
		});
	}
}, ho = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat4",
			value: t,
			update: n
		});
	}
}, go = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat4x2",
			value: t,
			update: n
		});
	}
}, _o = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat4x3",
			value: t,
			update: n
		});
	}
}, vo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "mat4x4",
			value: t,
			update: n
		});
	}
}, yo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "usampler2D",
			value: t,
			update: n
		});
	}
}, bo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "isampler2D",
			value: t,
			update: n
		});
	}
}, xo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "sampler2D",
			value: t,
			update: n
		});
	}
}, So = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "usampler2DArray",
			value: t,
			update: n
		});
	}
}, Co = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "isampler2DArray",
			value: t,
			update: n
		});
	}
}, wo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "sampler2DArray",
			value: t,
			update: n
		});
	}
}, To = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "usampler3D",
			value: t,
			update: n
		});
	}
}, Eo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "isampler3D",
			value: t,
			update: n
		});
	}
}, Do = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "sampler3D",
			value: t,
			update: n
		});
	}
}, Oo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "usamplerCube",
			value: t,
			update: n
		});
	}
}, ko = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "isamplerCube",
			value: t,
			update: n
		});
	}
}, Ao = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "samplerCube",
			value: t,
			update: n
		});
	}
}, jo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "sampler2DShadow",
			value: t,
			update: n
		});
	}
}, Mo = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "sampler2DArrayShadow",
			value: t,
			update: n
		});
	}
}, No = class extends X {
	constructor({ key: e, value: t, update: n }) {
		super({
			key: e,
			type: "samplerCubeShadow",
			value: t,
			update: n
		});
	}
}, Po = class {
	constructor({ graph: e, inputs: t, outputs: n, template: r, consoleLog: i }) {
		this.graph = e, this.template = r, this.inputs = t ?? {}, this.outputs = n ?? {};
		let a = new ut({ indent: this.template.indent });
		for (let e in this.outputs) this.outputs[e] && a.declares.add(this.outputs[e]);
		let o = e.compile({
			inputs: this.inputs,
			outputs: this.outputs,
			compile: a
		});
		this.shader = r.generate({
			globals: a.globals,
			statements: o
		}), this.uniforms = a.uniforms, this.updaters = a.updaters, i && (console.log("*** COMPILED SHADER", this.shader), console.log("*** UNIFORMS", this.uniforms));
	}
	prepareMaterial() {
		return Lo(this);
	}
	update() {
		for (let e of this.updaters) e();
	}
}, Fo = class {
	constructor(e) {
		let t = e.match(/^([ \t]*)\{\{\s*GLOBALS\s*\}\}/m), n = e.match(/^([ \t]*)\{\{\s*STATEMENTS\s*\}\}/m);
		if (!t || !n) throw Error("Template must contain {{ GLOBALS }} and {{ STATEMENTS }}");
		this.before = e.substring(0, t.index), this.between = e.substring(t.index + t[0].length, n.index), this.after = e.substring(n.index + n[0].length), this.indent = n[1];
	}
	generate({ globals: e, statements: t }) {
		return this.before + Array.from(e).join("\n\n") + this.between + t.map((e) => this.indent + e).join("\n") + this.after;
	}
}, Io = /* @__PURE__ */ new WeakMap();
function Lo(t) {
	let n = Io.get(t);
	return n || (n = new e.RawShaderMaterial({
		glslVersion: e.GLSL3,
		vertexShader: dn,
		fragmentShader: t.shader,
		uniforms: t.uniforms
	}), Io.set(t, n), n);
}
//#endregion
//#region src/dyno/mathTypes.ts
function Ro(e, t, n = "add") {
	let r = () => {
		throw Error(`Invalid ${n} types: ${e}, ${t}`);
	};
	if (e === t) return e;
	if (e === "int") {
		if (k(t)) return t;
		r();
	}
	if (t === "int") {
		if (k(e)) return e;
		r();
	}
	if (e === "uint") {
		if (A(t)) return t;
		r();
	}
	if (t === "uint") {
		if (A(e)) return e;
		r();
	}
	if (e === "float") {
		if (He(t)) return t;
		r();
	}
	if (t === "float") {
		if (He(e)) return e;
		r();
	}
	throw Error(`Invalid ${n} types: ${e}, ${t}`);
}
function zo(e, t) {
	return Ro(e, t, "sub");
}
function Bo(e, t) {
	let n = () => {
		throw Error(`Invalid mul types: ${e}, ${t}`);
	}, r = (e) => e;
	if (e === "int") {
		if (k(t)) return r(t);
		n();
	}
	if (t === "int") {
		if (k(e)) return r(e);
		n();
	}
	if (e === "uint") {
		if (A(t)) return r(t);
		n();
	}
	if (t === "uint") {
		if (A(e)) return r(e);
		n();
	}
	if (e === "float") {
		if (He(t)) return r(t);
		n();
	}
	if (t === "float") {
		if (He(e)) return r(e);
		n();
	}
	if (k(e) || A(e) || k(t) || A(t)) {
		if (e === t) return r(e);
		n();
	}
	if (e === "vec2") {
		if (t === "vec2" || qe(t)) return r("vec2");
		if (t === "mat3x2") return r("vec3");
		if (t === "mat4x2") return r("vec4");
		n();
	}
	if (e === "vec3") {
		if (t === "mat2x3") return r("vec2");
		if (t === "vec3" || Je(t)) return r("vec3");
		if (t === "mat4x3") return r("vec4");
		n();
	}
	if (e === "vec4") {
		if (t === "mat2x4") return r("vec2");
		if (t === "mat3x4") return r("vec3");
		if (t === "vec4" || Ye(t)) return r("vec4");
		n();
	}
	if (t === "vec2") {
		if (qe(e)) return r("vec2");
		if (e === "mat2x3") return r("vec3");
		if (e === "mat2x4") return r("vec4");
		n();
	}
	if (t === "vec3") {
		if (e === "mat3x2") return r("vec2");
		if (Je(e)) return r("vec3");
		if (e === "mat3x4") return r("vec4");
		n();
	}
	if (t === "vec4") {
		if (e === "mat4x2") return r("vec2");
		if (e === "mat4x3") return r("vec3");
		if (Ye(e)) return r("vec4");
		n();
	}
	if (qe(e)) {
		if (qe(t)) return r("mat2");
		if (t === "mat3x2") return r("mat3x2");
		if (t === "mat4x2") return r("mat4x2");
		n();
	}
	if (e === "mat2x3") {
		if (qe(t)) return r("mat2x3");
		if (t === "mat3x2") return r("mat3");
		if (t === "mat4x2") return r("mat4x3");
		n();
	}
	if (e === "mat2x4") {
		if (qe(t)) return r("mat2x4");
		if (t === "mat3x2") return r("mat3x4");
		if (t === "mat4x2") return r("mat4");
		n();
	}
	if (e === "mat3x2") {
		if (t === "mat2x3") return r("mat2");
		if (Je(t)) return r("mat3x2");
		if (t === "mat4x3") return r("mat4x2");
		n();
	}
	if (Je(e)) {
		if (t === "mat2x3") return r("mat2x3");
		if (Je(t)) return r("mat3");
		if (t === "mat4x3") return r("mat4x3");
		n();
	}
	if (e === "mat3x4") {
		if (t === "mat2x3") return r("mat2x4");
		if (Je(t)) return r("mat3x4");
		if (t === "mat4x3") return r("mat4");
		n();
	}
	if (e === "mat4x2") {
		if (t === "mat2x4") return r("mat2");
		if (t === "mat3x4") return r("mat3x2");
		if (Ye(t)) return r("mat4x2");
		n();
	}
	if (e === "mat4x3") {
		if (t === "mat2x4") return r("mat2x3");
		if (t === "mat3x4") return r("mat3");
		if (Ye(t)) return r("mat4x3");
		n();
	}
	if (Ye(e)) {
		if (t === "mat2x4") return r("mat2x4");
		if (t === "mat3x4") return r("mat3x4");
		if (Ye(t)) return r("mat4");
		n();
	}
	throw Error(`Invalid mul types: ${e}, ${t}`);
}
function Vo(e, t) {
	return Ro(e, t, "div");
}
function Ho(e, t) {
	if (e === t) return e;
	if (e === "int") {
		if (k(t)) return t;
	} else if (t === "int") {
		if (k(e)) return e;
	} else if (e === "uint") {
		if (A(t)) return t;
	} else if (t === "uint" && A(e)) return e;
	throw Error(`Invalid imod types: ${e}, ${t}`);
}
function Uo(e, t) {
	if (e === t || t === "float") return e;
	throw Error(`Invalid mod types: ${e}, ${t}`);
}
function Wo(e) {
	return e;
}
function Go(e) {
	return e;
}
function Ko(e) {
	return e;
}
function qo(e) {
	return e;
}
function Jo(e) {
	return e;
}
function Yo(e) {
	return e;
}
function Xo(e) {
	return e;
}
function Zo(e) {
	return e;
}
function Qo(e) {
	return e;
}
function $o(e) {
	return e;
}
function es(e) {
	return e;
}
function ts(e) {
	return e;
}
function ns(e) {
	return e;
}
function rs(e) {
	return e;
}
function is(e) {
	return e;
}
function as(e) {
	return e;
}
function os(e) {
	return e;
}
function ss(e, t, n = "min") {
	if (e === t) return e;
	if (t === "float") {
		if (Be(e)) return e;
	} else if (t === "int") {
		if (k(e)) return e;
	} else if (t === "uint" && A(e)) return e;
	throw Error(`Invalid ${n} types: ${e}, ${t}`);
}
function cs(e, t) {
	return ss(e, t, "max");
}
function ls(e, t, n) {
	if (t === "float") {
		if (Be(e)) return e;
	} else if (t === "int") {
		if (k(e)) return e;
	} else if (t === "uint" && A(e)) return e;
	throw Error(`Invalid clamp types: ${e}, ${t}`);
}
function us(e, t, n) {
	if (n === e || n === "float" || n === "bool" && e === "float" || n === "bvec2" && e === "vec2" || n === "bvec3" && e === "vec3" || n === "bvec4" && e === "vec4") return e;
	throw Error(`Invalid mix types: ${e}, ${t}, ${n}`);
}
function ds(e, t) {
	if (e === t || t === "float") return t;
	throw Error(`Invalid step types: ${e}, ${t}`);
}
function fs(e, t, n) {
	if (e === t && (e === n || e === "float")) return n;
	throw Error(`Invalid smoothstep types: ${e}, ${t}, ${n}`);
}
function ps(e, t = "isNan") {
	if (e === "float") return "bool";
	if (e === "vec2") return "bvec2";
	if (e === "vec3") return "bvec3";
	if (e === "vec4") return "bvec4";
	throw Error(`Invalid ${t} types: ${e}`);
}
function ms(e) {
	return ps(e, "isInf");
}
//#endregion
//#region src/dyno/math.ts
var Z = (e, t) => new Ws({
	a: e,
	b: t
}), hs = (e, t) => new Gs({
	a: e,
	b: t
}), Q = (e, t) => new Ks({
	a: e,
	b: t
}), gs = (e, t) => new qs({
	a: e,
	b: t
}), _s = (e, t) => new Js({
	a: e,
	b: t
}), vs = (e, t) => new Ys({
	a: e,
	b: t
}), ys = (e) => new Xs({ a: e }).outputs, bs = (e) => new Zs({ a: e }), xs = (e) => new Qs({ a: e }), Ss = (e) => new $s({ a: e }), Cs = (e) => new ec({ a: e }), ws = (e) => new tc({ a: e }), Ts = (e) => new nc({ a: e }), Es = (e) => new rc({ a: e }), Ds = (e) => new ic({ a: e }), Os = (e, t) => new ac({
	a: e,
	b: t
}), ks = (e) => new oc({ a: e }), As = (e) => new sc({ a: e }), js = (e) => new cc({ a: e }), Ms = (e) => new lc({ a: e }), Ns = (e) => new uc({ a: e }), Ps = (e) => new dc({ a: e }), Fs = (e) => new fc({ a: e }), Is = (e, t) => new pc({
	a: e,
	b: t
}), Ls = (e, t) => new mc({
	a: e,
	b: t
}), Rs = (e, t, n) => new hc({
	a: e,
	min: t,
	max: n
}), zs = (e, t, n) => new gc({
	a: e,
	b: t,
	t: n
}), Bs = (e, t) => new _c({
	edge: e,
	x: t
}), Vs = (e, t, n) => new vc({
	edge0: e,
	edge1: t,
	x: n
}), Hs = (e) => new yc({ a: e }), Us = (e) => new bc({ a: e }), Ws = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "sum",
			outTypeFunc: Ro
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.sum} = ${e.a} + ${e.b};`];
	}
}, Gs = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "difference",
			outTypeFunc: zo
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.difference} = ${e.a} - ${e.b};`];
	}
}, Ks = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "product",
			outTypeFunc: Bo
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.product} = ${e.a} * ${e.b};`];
	}
}, qs = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "quotient",
			outTypeFunc: Vo
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.quotient} = ${e.a} / ${e.b};`];
	}
}, Js = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "remainder",
			outTypeFunc: Ho
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.remainder} = ${e.a} % ${e.b};`];
	}
}, Ys = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "remainder",
			outTypeFunc: Uo
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.remainder} = mod(${e.a}, ${e.b});`];
	}
}, Xs = class extends L {
	constructor({ a: e }) {
		let t = { a: P(e) }, n = Wo(t.a);
		super({
			inTypes: t,
			outTypes: {
				fract: n,
				integer: n
			},
			inputs: { a: e }
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.fract} = modf(${e.a}, ${t.integer});`];
	}
}, Zs = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "neg",
			outTypeFunc: Go
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.neg} = -${e.a};`];
	}
}, Qs = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "abs",
			outTypeFunc: Ko
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.abs} = abs(${e.a});`];
	}
}, $s = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "sign",
			outTypeFunc: qo
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.sign} = sign(${e.a});`];
	}
}, ec = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "floor",
			outTypeFunc: Jo
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.floor} = floor(${e.a});`];
	}
}, tc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "ceil",
			outTypeFunc: Yo
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.ceil} = ceil(${e.a});`];
	}
}, nc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "trunc",
			outTypeFunc: Xo
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.trunc} = trunc(${e.a});`];
	}
}, rc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "round",
			outTypeFunc: Zo
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.round} = round(${e.a});`];
	}
}, ic = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "fract",
			outTypeFunc: Qo
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.fract} = fract(${e.a});`];
	}
}, ac = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "power",
			outTypeFunc: $o
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.power} = pow(${e.a}, ${e.b});`];
	}
}, oc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "exp",
			outTypeFunc: es
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.exp} = exp(${e.a});`];
	}
}, sc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "exp2",
			outTypeFunc: ts
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.exp2} = exp2(${e.a});`];
	}
}, cc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "log",
			outTypeFunc: ns
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.log} = log(${e.a});`];
	}
}, lc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "log2",
			outTypeFunc: rs
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.log2} = log2(${e.a});`];
	}
}, uc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "sqr",
			outTypeFunc: is
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.sqr} = ${e.a} * ${e.a};`];
	}
}, dc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "sqrt",
			outTypeFunc: as
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.sqrt} = sqrt(${e.a});`];
	}
}, fc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "inversesqrt",
			outTypeFunc: os
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.inversesqrt} = inversesqrt(${e.a});`];
	}
}, pc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "min",
			outTypeFunc: ss
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.min} = min(${e.a}, ${e.b});`];
	}
}, mc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "max",
			outTypeFunc: cs
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.max} = max(${e.a}, ${e.b});`];
	}
}, hc = class extends mt {
	constructor({ a: e, min: t, max: n }) {
		super({
			a: e,
			b: t,
			c: n,
			outKey: "clamp",
			outTypeFunc: ls
		}), this.statements = ({ inputs: e, outputs: t }) => {
			let { a: n, b: r, c: i } = e;
			return [`${t.clamp} = clamp(${n}, ${r}, ${i});`];
		};
	}
}, gc = class extends mt {
	constructor({ a: e, b: t, t: n }) {
		super({
			a: e,
			b: t,
			c: n,
			outKey: "mix",
			outTypeFunc: us
		}), this.statements = ({ inputs: e, outputs: t }) => {
			let { a: n, b: r, c: i } = e;
			return [`${t.mix} = mix(${n}, ${r}, ${i});`];
		};
	}
}, _c = class extends H {
	constructor({ edge: e, x: t }) {
		super({
			a: e,
			b: t,
			outKey: "step",
			outTypeFunc: ds
		}), this.statements = ({ inputs: e, outputs: t }) => {
			let { a: n, b: r } = e;
			return [`${t.step} = step(${n}, ${r});`];
		};
	}
}, vc = class extends mt {
	constructor({ edge0: e, edge1: t, x: n }) {
		super({
			a: e,
			b: t,
			c: n,
			outKey: "smoothstep",
			outTypeFunc: fs
		}), this.statements = ({ inputs: e, outputs: t }) => {
			let { a: n, b: r, c: i } = e;
			return [`${t.smoothstep} = smoothstep(${n}, ${r}, ${i});`];
		};
	}
}, yc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "isNan",
			outTypeFunc: ps
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.isNan} = isNan(${e.a});`];
	}
}, bc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "isInf",
			outTypeFunc: ms
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.isInf} = isInf(${e.a});`];
	}
}, xc = (e, t) => new Lc({
	a: e,
	b: t
}), Sc = (e, t) => new Rc({
	a: e,
	b: t
}), Cc = (e, t) => new zc({
	a: e,
	b: t
}), wc = (e) => new Bc({ a: e }), Tc = (e, t) => new tl({
	a: e,
	b: t
}), Ec = (e, t) => new nl({
	a: e,
	b: t
}), Dc = (e, t) => new Vc({
	a: e,
	b: t
}), Oc = (e, t) => new Hc({
	a: e,
	b: t
}), kc = (e, t) => new Uc({
	a: e,
	b: t
}), Ac = (e, t) => new Wc({
	a: e,
	b: t
}), jc = (e, t) => new Gc({
	a: e,
	b: t
}), Mc = (e, t) => new Kc({
	a: e,
	b: t
}), Nc = (e) => new qc({ a: e }), Pc = (e) => new Jc({ a: e }), Fc = (e, t, n) => new Yc({
	cond: e,
	t,
	f: n
}), Ic = (e) => new el({ a: e }), Lc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: (e, t) => e,
			outKey: "and"
		}), this.statements = ({ inputs: e, outputs: t }) => this.outTypes.and === "bool" ? [`${t.and} = ${e.a} && ${e.b};`] : [`${t.and} = ${e.a} & ${e.b};`];
	}
}, Rc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: (e, t) => e,
			outKey: "or"
		}), this.statements = ({ inputs: e, outputs: t }) => this.outTypes.or === "bool" ? [`${t.or} = ${e.a} || ${e.b};`] : [`${t.or} = ${e.a} | ${e.b};`];
	}
}, zc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: (e, t) => e,
			outKey: "xor"
		}), this.statements = ({ inputs: e, outputs: t }) => this.outTypes.xor === "bool" ? [`${t.xor} = ${e.a} ^^ ${e.b};`] : [`${t.xor} = ${e.a} ^ ${e.b};`];
	}
}, Bc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "not"
		}), this.statements = ({ inputs: e, outputs: t }) => this.outTypes.not === "bool" ? [`${t.not} = !${e.a};`] : [`${t.not} = not(${e.a});`];
	}
}, Vc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: (e, t) => Xc(e, "lessThan"),
			outKey: "lessThan"
		}), this.statements = ({ inputs: e, outputs: t }) => this.outTypes.lessThan === "bool" ? [`${t.lessThan} = ${e.a} < ${e.b};`] : [`${t.lessThan} = lessThan(${e.a}, ${e.b});`];
	}
}, Hc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: (e, t) => Xc(e, "lessThanEqual"),
			outKey: "lessThanEqual"
		}), this.statements = ({ inputs: e, outputs: t }) => this.outTypes.lessThanEqual === "bool" ? [`${t.lessThanEqual} = ${e.a} <= ${e.b};`] : [`${t.lessThanEqual} = lessThanEqual(${e.a}, ${e.b});`];
	}
}, Uc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: (e, t) => Xc(e, "greaterThan"),
			outKey: "greaterThan"
		}), this.statements = ({ inputs: e, outputs: t }) => this.outTypes.greaterThan === "bool" ? [`${t.greaterThan} = ${e.a} > ${e.b};`] : [`${t.greaterThan} = greaterThan(${e.a}, ${e.b});`];
	}
}, Wc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: (e, t) => Xc(e, "greaterThanEqual"),
			outKey: "greaterThanEqual"
		}), this.statements = ({ inputs: e, outputs: t }) => this.outTypes.greaterThanEqual === "bool" ? [`${t.greaterThanEqual} = ${e.a} >= ${e.b};`] : [`${t.greaterThanEqual} = greaterThanEqual(${e.a}, ${e.b});`];
	}
}, Gc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: Zc,
			outKey: "equal"
		}), this.statements = ({ inputs: e, outputs: t }) => this.outTypes.equal === "bool" ? [`${t.equal} = ${e.a} == ${e.b};`] : [`${t.equal} = equal(${e.a}, ${e.b});`];
	}
}, Kc = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: Qc,
			outKey: "notEqual"
		}), this.statements = ({ inputs: e, outputs: t }) => this.outTypes.notEqual === "bool" ? [`${t.notEqual} = ${e.a} != ${e.b};`] : [`${t.notEqual} = notEqual(${e.a}, ${e.b});`];
	}
}, qc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outTypeFunc: (e) => "bool",
			outKey: "any"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.any} = any(${e.a});`];
	}
}, Jc = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outTypeFunc: (e) => "bool",
			outKey: "all"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.all} = all(${e.a});`];
	}
}, Yc = class extends mt {
	constructor({ cond: e, t, f: n }) {
		super({
			a: e,
			b: t,
			c: n,
			outKey: "select",
			outTypeFunc: (e, t, n) => t
		}), this.statements = ({ inputs: e, outputs: t }) => {
			let { a: n, b: r, c: i } = e;
			return [`${t.select} = (${n}) ? (${r}) : (${i});`];
		};
	}
};
function Xc(e, t) {
	if (ze(e)) return "bool";
	if (e === "ivec2" || e === "uvec2" || e === "vec2") return "bvec2";
	if (e === "ivec3" || e === "uvec3" || e === "vec3") return "bvec3";
	if (e === "ivec4" || e === "uvec4" || e === "vec4") return "bvec4";
	throw Error(`Invalid ${t} type: ${e}`);
}
function Zc(e, t = "equal") {
	if (ze(e)) return "bool";
	if (Re(e)) return e;
	if (e === "ivec2" || e === "uvec2" || e === "vec2") return "bvec2";
	if (e === "ivec3" || e === "uvec3" || e === "vec3") return "bvec3";
	if (e === "ivec4" || e === "uvec4" || e === "vec4") return "bvec4";
	throw Error(`Invalid ${t} type: ${e}`);
}
function Qc(e) {
	return Zc(e, "notEqual");
}
function $c(e) {
	if (Re(e)) return "bool";
	if (k(e)) return "int";
	if (A(e)) return "uint";
	throw Error(`Invalid compXor type: ${e}`);
}
var el = class extends V {
	constructor({ a: e }) {
		let t = $c(P(e));
		super({
			a: e,
			outTypeFunc: (e) => t,
			outKey: "compXor"
		}), this.statements = ({ inputs: e, outputs: n }) => {
			if (ze(this.outTypes.compXor)) return [`${n.compXor} = ${e.a};`];
			let r = (Ue(t) ? ["x", "y"] : We(t) ? [
				"x",
				"y",
				"z"
			] : [
				"x",
				"y",
				"z",
				"w"
			]).map((t) => `${e.a}.${t}`), i = Re(t) ? "^^" : "^";
			return [`${n.compXor} = ${r.join(` ${i} `)};`];
		};
	}
}, tl = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: (e, t) => e,
			outKey: "shr"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.shr} = ${e.a} >> ${e.b};`];
	}
}, nl = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: (e, t) => e,
			outKey: "shl"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.shl} = ${e.a} << ${e.b};`];
	}
}, rl = (e) => new Nl({ value: e }), il = (e) => new Pl({ value: e }), al = (e) => new Fl({ value: e }), ol = (e) => new Il({ value: e }), sl = (e) => new Ll({ value: e }), cl = (e) => new Rl({ value: e }), ll = (e) => new zl({ value: e }), ul = (e) => new Bl({ value: e }), dl = (e) => new Vl({ value: e }), fl = (e) => new Hl({ value: e }), pl = (e) => new Ul({ value: e }), ml = (e) => new Wl({ value: e }), hl = (e) => new Gl({ value: e }), gl = (e) => new Kl({ value: e }), _l = (e) => new ql({ value: e }), vl = (e) => new Jl({ value: e }), yl = (e) => new Yl({ value: e }), bl = (e) => new Xl({ value: e }), xl = (e) => new Zl({ value: e }), Sl = (e) => new Ql({ value: e }), Cl = (e) => new $l({ value: e }), wl = (e) => new eu({ value: e }), Tl = (e) => new tu({ value: e }), El = (e) => new nu({ value: e }), Dl = (e) => new ru({ value: e }), Ol = (e) => new iu({ value: e }), kl = (e) => new au({ value: e }), Al = (e) => new ou({ value: e }), jl = (e) => new su({ value: e }), Ml = (e) => new cu({ value: e }), $ = class extends V {
	constructor({ value: e, outType: t, outKey: n }) {
		super({
			a: e,
			outTypeFunc: () => t,
			outKey: n
		}), this.statements = ({ inputs: e, outputs: r }) => [`${r[n]} = ${tt(t)}(${e.a});`];
	}
}, Nl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "bool",
			outKey: "bool"
		});
	}
}, Pl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "int",
			outKey: "int"
		});
	}
}, Fl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "uint",
			outKey: "uint"
		});
	}
}, Il = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "float",
			outKey: "float"
		});
	}
}, Ll = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "bvec2",
			outKey: "bvec2"
		});
	}
}, Rl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "bvec3",
			outKey: "bvec3"
		});
	}
}, zl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "bvec4",
			outKey: "bvec4"
		});
	}
}, Bl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "ivec2",
			outKey: "ivec2"
		});
	}
}, Vl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "ivec3",
			outKey: "ivec3"
		});
	}
}, Hl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "ivec4",
			outKey: "ivec4"
		});
	}
}, Ul = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "uvec2",
			outKey: "uvec2"
		});
	}
}, Wl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "uvec3",
			outKey: "uvec3"
		});
	}
}, Gl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "uvec4",
			outKey: "uvec4"
		});
	}
}, Kl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "vec2",
			outKey: "vec2"
		});
	}
}, ql = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "vec3",
			outKey: "vec3"
		});
	}
}, Jl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "vec4",
			outKey: "vec4"
		});
	}
}, Yl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "mat2",
			outKey: "mat2"
		});
	}
}, Xl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "mat3",
			outKey: "mat3"
		});
	}
}, Zl = class extends $ {
	constructor({ value: e }) {
		super({
			value: e,
			outType: "mat4",
			outKey: "mat4"
		});
	}
}, Ql = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "int",
			outTypeFunc: () => "int"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.int} = floatBitsToInt(${e.a});`];
	}
}, $l = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "uint",
			outTypeFunc: () => "uint"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.uint} = floatBitsToUint(${e.a});`];
	}
}, eu = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "float",
			outTypeFunc: () => "float"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.float} = intBitsToFloat(${e.a});`];
	}
}, tu = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "float",
			outTypeFunc: () => "float"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.float} = uintBitsToFloat(${e.a});`];
	}
}, nu = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "uint",
			outTypeFunc: () => "uint"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.uint} = packSnorm2x16(${e.a});`];
	}
}, ru = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "vec2",
			outTypeFunc: () => "vec2"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.vec2} = unpackSnorm2x16(${e.a});`];
	}
}, iu = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "uint",
			outTypeFunc: () => "uint"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.uint} = packUnorm2x16(${e.a});`];
	}
}, au = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "vec2",
			outTypeFunc: () => "vec2"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.vec2} = unpackUnorm2x16(${e.a});`];
	}
}, ou = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "uint",
			outTypeFunc: () => "uint"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.uint} = packHalf2x16(${e.a});`];
	}
}, su = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "vec2",
			outTypeFunc: () => "vec2"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.vec2} = unpackHalf2x16(${e.a});`];
	}
}, cu = class extends V {
	constructor({ value: e }) {
		super({
			a: e,
			outKey: "rgba8",
			outTypeFunc: () => "vec4"
		}), this.statements = ({ inputs: e, outputs: t }) => [`uvec4 uRgba = uvec4(${e.a} & 0xffu, (${e.a} >> 8u) & 0xffu, (${e.a} >> 16u) & 0xffu, (${e.a} >> 24u) & 0xffu);`, `${t.rgba8} = vec4(uRgba) / 255.0;`];
	}
}, lu = (e) => new Du({ a: e }), uu = (e, t) => new Ou({
	a: e,
	b: t
}), du = (e, t) => new ku({
	a: e,
	b: t
}), fu = (e, t) => new Au({
	a: e,
	b: t
}), pu = (e) => new ju({ a: e }), mu = (e, t, n) => new Iu({
	a: e,
	b: t,
	c: n
}), hu = (e, t) => new Lu({
	incident: e,
	normal: t
}), gu = (e, t, n) => new Ru({
	incident: e,
	normal: t,
	eta: n
}), _u = (e) => new qu({ vector: e }), vu = ({ vector: e, vectorType: t, x: n, y: r, z: i, w: a, r: o, g: s, b: c, a: l }) => new Ju({
	vector: e,
	vectorType: t,
	x: n,
	y: r,
	z: i,
	w: a,
	r: o,
	g: s,
	b: c,
	a: l
}), yu = (e) => new Nu({ a: e }), bu = (e, t) => new Fu({
	a: e,
	b: t
}), xu = (e, t) => new Xu({
	vector: e,
	select: t
}), Su = (e, t) => new zu({
	a: e,
	b: t
}), Cu = (e, t) => new Vu({
	a: e,
	b: t
}), wu = (e) => new Uu({ a: e }), Tu = (e) => new Wu({ a: e }), Eu = (e) => new Gu({ a: e }), Du = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outTypeFunc: (e) => "float",
			outKey: "length"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.length} = length(${e.a});`];
	}
}, Ou = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "distance",
			outTypeFunc: (e, t) => "float"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.distance} = distance(${e.a}, ${e.b});`];
	}
}, ku = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "dot",
			outTypeFunc: (e, t) => "float"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.dot} = dot(${e.a}, ${e.b});`];
	}
}, Au = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "cross",
			outTypeFunc: (e, t) => "vec3"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.cross} = cross(${e.a}, ${e.b});`];
	}
}, ju = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "normalize"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.normalize} = normalize(${e.a});`];
	}
};
function Mu(e) {
	if (e === "vec3") return "vec2";
	if (e === "vec4") return "vec3";
	throw Error("Invalid type");
}
var Nu = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outTypeFunc: (e) => Mu(e),
			outKey: "projected"
		}), this.statements = ({ inputs: e, outputs: t }) => {
			if (this.inTypes.a === "vec3") return [`${t.projected} = ${e.a}.xy / ${e.a}.z;`];
			if (this.inTypes.a === "vec4") return [`${t.projected} = ${e.a}.xyz / ${e.a}.w;`];
			throw Error("Invalid type");
		};
	}
};
function Pu(e) {
	if (e === "float") return "vec2";
	if (e === "vec2") return "vec3";
	if (e === "vec3") return "vec4";
	throw Error("Invalid type");
}
var Fu = class extends H {
	constructor({ a: e, b: t }) {
		let n = Pu(P(e));
		super({
			a: e,
			b: t,
			outKey: "extend",
			outTypeFunc: () => n
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.extend} = ${n}(${e.a}, ${e.b});`];
	}
}, Iu = class extends mt {
	constructor({ a: e, b: t, c: n }) {
		super({
			a: e,
			b: t,
			c: n,
			outKey: "forward",
			outTypeFunc: (e, t, n) => e
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.forward} = faceforward(${e.a}, ${e.b}, ${e.c});`];
	}
}, Lu = class extends H {
	constructor({ incident: e, normal: t }) {
		super({
			a: e,
			b: t,
			outKey: "reflection",
			outTypeFunc: (e, t) => e
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.reflection} = reflect(${e.a}, ${e.b});`];
	}
}, Ru = class extends mt {
	constructor({ incident: e, normal: t, eta: n }) {
		super({
			a: e,
			b: t,
			c: n,
			outKey: "refraction",
			outTypeFunc: (e, t, n) => e
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.refraction} = refract(${e.a}, ${e.b}, ${e.c});`];
	}
}, zu = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "product",
			outTypeFunc: (e, t) => e
		}), this.statements = ({ inputs: n, outputs: r }) => [`${r.product} = matrixCompMult(${e}, ${t});`];
	}
};
function Bu(e, t) {
	if (e === "vec2") {
		if (t === "vec2") return "mat2";
		if (t === "vec3") return "mat3x2";
		if (t === "vec4") return "mat4x2";
	}
	if (e === "vec3") {
		if (t === "vec2") return "mat2x3";
		if (t === "vec3") return "mat3";
		if (t === "vec4") return "mat4x3";
	}
	if (e === "vec4") {
		if (t === "vec2") return "mat2x4";
		if (t === "vec3") return "mat3x4";
		if (t === "vec4") return "mat4";
	}
	throw Error(`Invalid outer type: ${e}, ${t}`);
}
var Vu = class extends H {
	constructor({ a: e, b: t }) {
		super({
			a: e,
			b: t,
			outKey: "outer",
			outTypeFunc: Bu
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.outer} = outerProduct(${e.a}, ${e.b});`];
	}
};
function Hu(e) {
	if (e === "mat2") return "mat2";
	if (e === "mat3") return "mat3";
	if (e === "mat4") return "mat4";
	if (e === "mat2x2") return "mat2x2";
	if (e === "mat2x3") return "mat3x2";
	if (e === "mat2x4") return "mat4x2";
	if (e === "mat3x2") return "mat2x3";
	if (e === "mat3x3") return "mat3x3";
	if (e === "mat3x4") return "mat4x3";
	if (e === "mat4x2") return "mat2x4";
	if (e === "mat4x3") return "mat3x4";
	if (e === "mat4x4") return "mat4x4";
	throw Error(`Invalid transpose type: ${e}`);
}
var Uu = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "transpose",
			outTypeFunc: Hu
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.transpose} = transpose(${e.a});`];
	}
}, Wu = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "det",
			outTypeFunc: (e) => "float"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.det} = determinant(${e.a});`];
	}
}, Gu = class extends V {
	constructor({ a: e }) {
		super({
			a: e,
			outKey: "inverse",
			outTypeFunc: (e) => e
		}), this.statements = ({ inputs: t, outputs: n }) => [`${n.inverse} = inverse(${e});`];
	}
};
function Ku(e) {
	let t = (e) => e;
	switch (e) {
		case "vec2": return t({
			x: "float",
			y: "float",
			r: "float",
			g: "float"
		});
		case "vec3": return t({
			x: "float",
			y: "float",
			z: "float",
			r: "float",
			g: "float",
			b: "float"
		});
		case "vec4": return t({
			x: "float",
			y: "float",
			z: "float",
			w: "float",
			r: "float",
			g: "float",
			b: "float",
			a: "float"
		});
		case "ivec2": return t({
			x: "int",
			y: "int",
			r: "int",
			g: "int"
		});
		case "ivec3": return t({
			x: "int",
			y: "int",
			z: "int",
			r: "int",
			g: "int",
			b: "int"
		});
		case "ivec4": return t({
			x: "int",
			y: "int",
			z: "int",
			w: "int",
			r: "int",
			g: "int",
			b: "int",
			a: "int"
		});
		case "uvec2": return t({
			x: "uint",
			y: "uint",
			r: "uint",
			g: "uint"
		});
		case "uvec3": return t({
			x: "uint",
			y: "uint",
			z: "uint",
			r: "uint",
			g: "uint",
			b: "uint"
		});
		case "uvec4": return t({
			x: "uint",
			y: "uint",
			z: "uint",
			w: "uint",
			r: "uint",
			g: "uint",
			b: "uint",
			a: "uint"
		});
		default: throw Error(`Invalid vector type: ${e}`);
	}
}
var qu = class extends L {
	constructor({ vector: e }) {
		let t = { vector: P(e) }, n = Ku(t.vector);
		super({
			inTypes: t,
			outTypes: n,
			inputs: { vector: e }
		}), this.statements = ({ inputs: e, outputs: t }) => {
			let { x: n, y: r, z: i, w: a, r: o, g: s, b: c, a: l } = t, { vector: u } = e;
			return [
				n ? `${n} = ${u}.x;` : null,
				r ? `${r} = ${u}.y;` : null,
				i ? `${i} = ${u}.z;` : null,
				a ? `${a} = ${u}.w;` : null,
				o ? `${o} = ${u}.r;` : null,
				s ? `${s} = ${u}.g;` : null,
				c ? `${c} = ${u}.b;` : null,
				l ? `${l} = ${u}.a;` : null
			].filter(Boolean);
		};
	}
}, Ju = class extends L {
	constructor({ vector: e, vectorType: t, x: n, y: r, z: i, w: a, r: o, g: s, b: c, a: l }) {
		if (!e && !t) throw Error("Either vector or vectorType must be provided");
		let u = t ?? P(e), d = Xe(u), f = Ze(u), p = {
			vector: u,
			x: d,
			y: d,
			r: d,
			g: d
		}, m = {
			vector: e,
			x: n,
			y: r,
			r: o,
			g: s
		};
		f >= 3 && (Object.assign(p, {
			z: d,
			b: d
		}), Object.assign(m, {
			z: i,
			b: c
		})), f >= 4 && (Object.assign(p, {
			w: d,
			a: d
		}), Object.assign(m, {
			w: a,
			a: l
		})), super({
			inTypes: p,
			outTypes: { vector: u },
			inputs: m
		}), this.statements = ({ inputs: e, outputs: t }) => {
			let { vector: n } = t, { vector: r, x: i, y: a, z: o, w: s, r: c, g: l, b: u, a: p } = e, m = [`${n}.x = ${i ?? c ?? (r ? `${r}.x` : ot(d))};`, `${n}.y = ${a ?? l ?? (r ? `${r}.y` : ot(d))};`];
			return f >= 3 && m.push(`${n}.z = ${o ?? u ?? (r ? `${r}.z` : ot(d))};`), f >= 4 && m.push(`${n}.w = ${s ?? p ?? (r ? `${r}.w` : ot(d))};`), m;
		};
	}
	dynoOut() {
		return new F(this, "vector");
	}
};
function Yu(e, t) {
	let n = null;
	if (Be(e) ? n = t.length === 1 ? "float" : t.length === 2 ? "vec2" : t.length === 3 ? "vec3" : t.length === 4 ? "vec4" : null : k(e) ? n = t.length === 1 ? "int" : t.length === 2 ? "ivec2" : t.length === 3 ? "ivec3" : t.length === 4 ? "ivec4" : null : A(e) && (n = t.length === 1 ? "uint" : t.length === 2 ? "uvec2" : t.length === 3 ? "uvec3" : t.length === 4 ? "uvec4" : null), n == null) throw Error(`Invalid swizzle: ${t}`);
	return n;
}
var Xu = class extends V {
	constructor({ vector: e, select: t }) {
		super({
			a: e,
			outKey: "swizzle",
			outTypeFunc: (e) => Yu(e, t)
		}), this.statements = ({ inputs: e, outputs: n }) => [`${n.swizzle} = ${e.a}.${t};`];
	}
}, Zu = (e, t, n) => new dd({
	index: e,
	from: t,
	to: n
}), Qu = (e) => new md({ value: e }), $u = (e) => new fd({ state: e }), ed = (e) => new pd({ state: e }), td = (e) => new hd({ value: e }), nd = (e) => new gd({ value: e }), rd = (e) => new _d({ value: e }), id = (e) => new vd({ value: e }), ad = (e) => new yd({ value: e }), od = (e) => new bd({ value: e }), sd = (e) => new xd({ value: e }), cd = (e) => new Sd({ value: e }), ld = (e, t, n) => new Cd({
	z: e,
	zNear: t,
	zFar: n
}).outputs.depth, ud = (e) => new wd({ index: e }), dd = class extends L {
	constructor({ from: e, to: t, index: n }) {
		super({
			inTypes: {
				from: "int",
				to: "int",
				index: "int"
			},
			outTypes: { index: "int" },
			inputs: {
				from: e,
				to: t,
				index: n
			},
			statements: ({ inputs: e, outputs: t }) => [`${t.index} = ${e.index} - ${e.from} + ${e.to};`]
		});
	}
	dynoOut() {
		return new F(this, "index");
	}
}, fd = class extends L {
	constructor({ state: e }) {
		let t = P(e);
		super({
			inTypes: { state: t },
			outTypes: { state: "uint" },
			inputs: { state: e },
			globals: () => [B("\n          uint pcg_next(uint state) {\n            return state * 747796405u + 2891336453u;\n          }\n        ")],
			statements: ({ inputs: e, outputs: n }) => {
				let r = t === "uint" ? `${e.state}` : t === "int" ? `uint(${e.state})` : `floatBitsToUint(${e.state})`;
				return [`${n.state} = pcg_next(${r});`];
			}
		});
	}
	dynoOut() {
		return new F(this, "state");
	}
}, pd = class extends L {
	constructor({ state: e }) {
		super({
			inTypes: { state: "uint" },
			outTypes: { hash: "uint" },
			inputs: { state: e },
			globals: () => [B("\n          uint pcg_hash(uint state) {\n            uint hash = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;\n            return (hash >> 22u) ^ hash;\n          }\n        ")],
			statements: ({ inputs: e, outputs: t }) => [`${t.hash} = pcg_hash(${e.state});`]
		});
	}
	dynoOut() {
		return new F(this, "hash");
	}
}, md = class extends L {
	constructor({ value: e }) {
		let t = P(e), n = $e(t);
		super({
			inTypes: { value: t },
			outTypes: { state: "uint" },
			inputs: { value: e },
			globals: () => [B("\n          uint pcg_mix(uint value) {\n            return value;\n          }\n          uint pcg_mix(uvec2 value) {\n            return value.x + 0x9e3779b9u * value.y;\n          }\n          uint pcg_mix(uvec3 value) {\n            return value.x + 0x9e3779b9u * value.y + 0x85ebca6bu * value.z;\n          }\n          uint pcg_mix(uvec4 value) {\n            return value.x + 0x9e3779b9u * value.y + 0x85ebca6bu * value.z + 0xc2b2ae35u * value.w;\n          }\n        ")],
			statements: ({ inputs: e, outputs: r }) => {
				let i = A(t) ? `${e.value}` : k(t) ? `${n}(${e.value})` : `floatBitsToUint(${e.value})`;
				return [`${n} bits = ${i};`, `${r.state} = pcg_mix(bits);`];
			}
		});
	}
	dynoOut() {
		return new F(this, "state");
	}
}, hd = class extends dt {
	constructor({ value: e }) {
		super({
			inTypes: { value: P(e) },
			outTypes: { hash: "uint" },
			inputs: { value: e },
			construct: ({ value: e }) => {
				if (!e) throw Error("value is required");
				let t = new md({ value: e }).outputs.state;
				return t = new fd({ state: t }).outputs.state, new pd({ state: t }).outputs;
			}
		});
	}
	dynoOut() {
		return new F(this, "hash");
	}
}, gd = class extends dt {
	constructor({ value: e }) {
		super({
			inTypes: { value: P(e) },
			outTypes: { hash: "uvec2" },
			inputs: { value: e },
			construct: ({ value: e }) => {
				if (!e) throw Error("value is required");
				let t = new md({ value: e }).outputs.state;
				t = new fd({ state: t }).outputs.state;
				let n = new pd({ state: t }).outputs.hash;
				t = new fd({ state: t }).outputs.state;
				let r = new pd({ state: t }).outputs.hash;
				return { hash: vu({
					vectorType: "uvec2",
					x: n,
					y: r
				}) };
			}
		});
	}
	dynoOut() {
		return new F(this, "hash");
	}
}, _d = class extends dt {
	constructor({ value: e }) {
		super({
			inTypes: { value: P(e) },
			outTypes: { hash: "uvec3" },
			inputs: { value: e },
			construct: ({ value: e }) => {
				if (!e) throw Error("value is required");
				let t = new md({ value: e }).outputs.state;
				t = new fd({ state: t }).outputs.state;
				let n = new pd({ state: t }).outputs.hash;
				t = new fd({ state: t }).outputs.state;
				let r = new pd({ state: t }).outputs.hash;
				t = new fd({ state: t }).outputs.state;
				let i = new pd({ state: t }).outputs.hash;
				return { hash: vu({
					vectorType: "uvec3",
					x: n,
					y: r,
					z: i
				}) };
			}
		});
	}
	dynoOut() {
		return new F(this, "hash");
	}
}, vd = class extends dt {
	constructor({ value: e }) {
		super({
			inTypes: { value: P(e) },
			outTypes: { hash: "uvec4" },
			inputs: { value: e },
			construct: ({ value: e }) => {
				if (!e) throw Error("value is required");
				let t = new md({ value: e }).outputs.state;
				t = new fd({ state: t }).outputs.state;
				let n = new pd({ state: t }).outputs.hash;
				t = new fd({ state: t }).outputs.state;
				let r = new pd({ state: t }).outputs.hash;
				t = new fd({ state: t }).outputs.state;
				let i = new pd({ state: t }).outputs.hash;
				t = new fd({ state: t }).outputs.state;
				let a = new pd({ state: t }).outputs.hash;
				return { hash: vu({
					vectorType: "uvec4",
					x: n,
					y: r,
					z: i,
					w: a
				}) };
			}
		});
	}
	dynoOut() {
		return new F(this, "hash");
	}
}, yd = class extends dt {
	constructor({ value: e }) {
		super({
			inTypes: { value: P(e) },
			outTypes: { hash: "float" },
			inputs: { value: e },
			construct: ({ value: e }) => {
				if (!e) throw Error("value is required");
				return { hash: Q(ol(td(e)), I("float", 1 / 2 ** 32)) };
			}
		});
	}
	dynoOut() {
		return new F(this, "hash");
	}
}, bd = class extends dt {
	constructor({ value: e }) {
		super({
			inTypes: { value: P(e) },
			outTypes: { hash: "vec2" },
			inputs: { value: e },
			construct: ({ value: e }) => {
				if (!e) throw Error("value is required");
				return { hash: Q(gl(nd(e)), I("float", 1 / 2 ** 32)) };
			}
		});
	}
	dynoOut() {
		return new F(this, "hash");
	}
}, xd = class extends dt {
	constructor({ value: e }) {
		super({
			inTypes: { value: P(e) },
			outTypes: { hash: "vec3" },
			inputs: { value: e },
			construct: ({ value: e }) => {
				if (!e) throw Error("value is required");
				return { hash: Q(_l(rd(e)), I("float", 1 / 2 ** 32)) };
			}
		});
	}
	dynoOut() {
		return new F(this, "hash");
	}
}, Sd = class extends dt {
	constructor({ value: e }) {
		super({
			inTypes: { value: P(e) },
			outTypes: { hash: "vec4" },
			inputs: { value: e },
			construct: ({ value: e }) => {
				if (!e) throw Error("value is required");
				return { hash: Q(vl(id(e)), I("float", 1 / 2 ** 32)) };
			}
		});
	}
	dynoOut() {
		return new F(this, "hash");
	}
}, Cd = class extends L {
	constructor({ z: e, zNear: t, zFar: n }) {
		super({
			inTypes: {
				z: "float",
				zNear: "float",
				zFar: "float"
			},
			outTypes: { depth: "float" },
			inputs: {
				z: e,
				zNear: t,
				zFar: n
			},
			statements: ({ inputs: e, outputs: t }) => [`float clamped = clamp(${e.z}, ${e.zNear}, ${e.zFar});`, `${t.depth} = (log2(clamped + 1.0) - log2(${e.zNear} + 1.0)) / (log2(${e.zFar} + 1.0) - log2(${e.zNear} + 1.0));`]
		});
	}
	dynoOut() {
		return new F(this, "depth");
	}
}, wd = class extends L {
	constructor({ index: e }) {
		super({
			inTypes: { index: "int" },
			outTypes: { color: "vec3" },
			inputs: { index: e },
			statements: ({ inputs: e, outputs: t }) => [`${t.color} = debugColorHue(uint(${e.index}));`]
		});
	}
	dynoOut() {
		return new F(this, "color");
	}
}, Td = (e, { scale: t, scales: n, rotate: r, translate: i }) => new Od({
	position: e,
	scale: t,
	scales: n,
	rotate: r,
	translate: i
}).outputs.position, Ed = (e, { scale: t, scales: n, rotate: r }) => new kd({
	dir: e,
	scale: t,
	scales: n,
	rotate: r
}).outputs.dir, Dd = (e, { rotate: t }) => new Ad({
	quaternion: e,
	rotate: t
}).outputs.quaternion, Od = class extends L {
	constructor({ position: e, scale: t, scales: n, rotate: r, translate: i }) {
		super({
			inTypes: {
				position: "vec3",
				scale: "float",
				scales: "vec3",
				rotate: "vec4",
				translate: "vec3"
			},
			outTypes: { position: "vec3" },
			inputs: {
				position: e,
				scale: t,
				scales: n,
				rotate: r,
				translate: i
			},
			statements: ({ inputs: e, outputs: t }) => {
				let { position: n } = t;
				if (!n) return [];
				let { scale: r, scales: i, rotate: a, translate: o } = e;
				return [
					`${n} = ${e.position ?? "vec3(0.0, 0.0, 0.0)"};`,
					r ? `${n} *= ${r};` : null,
					i ? `${n} *= ${i};` : null,
					a ? `${n} = quatVec(${a}, ${n});` : null,
					o ? `${n} += ${o};` : null
				].filter(Boolean);
			}
		});
	}
}, kd = class extends L {
	constructor({ dir: e, scale: t, scales: n, rotate: r }) {
		super({
			inTypes: {
				dir: "vec3",
				scale: "float",
				scales: "vec3",
				rotate: "vec4"
			},
			outTypes: { dir: "vec3" },
			inputs: {
				dir: e,
				scale: t,
				scales: n,
				rotate: r
			},
			statements: ({ inputs: e, outputs: t }) => {
				let { dir: n } = t;
				if (!n) return [];
				let { scale: r, scales: i, rotate: a } = e;
				return [
					`${n} = ${e.dir ?? "vec3(0.0, 0.0, 0.0)"};`,
					r ? `${n} *= ${r};` : null,
					i ? `${n} *= ${i};` : null,
					a ? `${n} = quatVec(${a}, ${n});` : null
				].filter(Boolean);
			}
		});
	}
}, Ad = class extends L {
	constructor({ quaternion: e, rotate: t }) {
		super({
			inTypes: {
				quaternion: "vec4",
				rotate: "vec4"
			},
			outTypes: { quaternion: "vec4" },
			inputs: {
				quaternion: e,
				rotate: t
			},
			statements: ({ inputs: e, outputs: n }) => {
				let { quaternion: r } = n;
				return r ? [`${r} = ${e.quaternion ?? "vec4(0.0, 0.0, 0.0, 1.0)"};`, t ? `${r} = quatQuat(${e.rotate}, ${r});` : null].filter(Boolean) : [];
			}
		});
	}
}, jd = () => {
	throw Error("Not implemented");
}, Md = () => {
	throw Error("Not implemented");
}, Nd = () => {
	throw Error("Not implemented");
}, Pd = () => {
	throw Error("Not implemented");
}, Fd = () => {
	throw Error("Not implemented");
}, Id = () => {
	throw Error("Not implemented");
}, Ld = (e, t) => new Bd({
	texture: e,
	lod: t
}), Rd = (e, t, n) => new Vd({
	texture: e,
	coord: t,
	bias: n
}), zd = (e, t, n) => new Hd({
	texture: e,
	coord: t,
	lod: n
}), Bd = class extends L {
	constructor({ texture: e, lod: t }) {
		let n = P(e);
		super({
			inTypes: {
				texture: n,
				lod: "int"
			},
			outTypes: { size: Ud(n) },
			inputs: {
				texture: e,
				lod: t
			},
			statements: ({ inputs: e, outputs: t }) => [`${t.size} = textureSize(${e.texture}, ${e.lod ?? "0"});`]
		});
	}
	dynoOut() {
		return new F(this, "size");
	}
}, Vd = class extends L {
	constructor({ texture: e, coord: t, bias: n }) {
		let r = P(e);
		super({
			inTypes: {
				texture: r,
				coord: Wd(r),
				bias: "float"
			},
			outTypes: { sample: Gd(r) },
			inputs: {
				texture: e,
				coord: t,
				bias: n
			},
			statements: ({ inputs: e, outputs: t }) => [`${t.sample} = texture(${e.texture}, ${e.coord}${e.bias ? `, ${e.bias}` : ""});`]
		});
	}
	dynoOut() {
		return new F(this, "sample");
	}
}, Hd = class extends L {
	constructor({ texture: e, coord: t, lod: n }) {
		let r = P(e);
		super({
			inTypes: {
				texture: r,
				coord: Ud(r),
				lod: "int"
			},
			outTypes: { texel: Gd(r) },
			inputs: {
				texture: e,
				coord: t,
				lod: n
			},
			statements: ({ inputs: e, outputs: t }) => [`${t.texel} = texelFetch(${e.texture}, ${e.coord}, ${e.lod ?? "0"});`]
		});
	}
	dynoOut() {
		return new F(this, "texel");
	}
};
function Ud(e) {
	switch (e) {
		case "sampler2D":
		case "usampler2D":
		case "isampler2D":
		case "samplerCube":
		case "usamplerCube":
		case "isamplerCube":
		case "sampler2DShadow":
		case "samplerCubeShadow": return "ivec2";
		case "sampler3D":
		case "usampler3D":
		case "isampler3D":
		case "sampler2DArray":
		case "usampler2DArray":
		case "isampler2DArray":
		case "sampler2DArrayShadow": return "ivec3";
		default: throw Error(`Invalid texture type: ${e}`);
	}
}
function Wd(e) {
	switch (e) {
		case "sampler2D":
		case "usampler2D":
		case "isampler2D": return "vec2";
		case "sampler3D":
		case "usampler3D":
		case "isampler3D":
		case "samplerCube":
		case "usamplerCube":
		case "isamplerCube":
		case "sampler2DArray":
		case "usampler2DArray":
		case "isampler2DArray":
		case "sampler2DShadow": return "vec3";
		case "samplerCubeShadow":
		case "sampler2DArrayShadow": return "vec4";
		default: throw Error(`Invalid texture type: ${e}`);
	}
}
function Gd(e) {
	switch (e) {
		case "sampler2D":
		case "sampler2DArray":
		case "sampler3D":
		case "samplerCube":
		case "sampler2DShadow": return "vec4";
		case "usampler2D":
		case "usampler2DArray":
		case "usampler3D":
		case "usamplerCube": return "uvec4";
		case "isampler2D":
		case "isampler2DArray":
		case "isampler3D":
		case "isamplerCube": return "ivec4";
		case "samplerCubeShadow":
		case "sampler2DArrayShadow": return "float";
		default: throw Error(`Invalid texture type: ${e}`);
	}
}
//#endregion
//#region src/dyno/trig.ts
var Kd = (e) => new cf({ degrees: e }), qd = (e) => new lf({ radians: e }), Jd = (e) => new uf({ radians: e }), Yd = (e) => new df({ radians: e }), Xd = (e) => new ff({ radians: e }), Zd = (e) => new pf({ sin: e }), Qd = (e) => new mf({ cos: e }), $d = (e) => new hf({ tan: e }), ef = (e, t) => new gf({
	y: e,
	x: t
}), tf = (e) => new _f({ x: e }), nf = (e) => new vf({ x: e }), rf = (e) => new yf({ x: e }), af = (e) => new bf({ x: e }), of = (e) => new xf({ x: e }), sf = (e) => new Sf({ x: e }), cf = class extends V {
	constructor({ degrees: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "radians"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.radians} = radians(${e.a});`];
	}
}, lf = class extends V {
	constructor({ radians: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "degrees"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.degrees} = degrees(${e.a});`];
	}
}, uf = class extends V {
	constructor({ radians: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "sin"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.sin} = sin(${e.a});`];
	}
}, df = class extends V {
	constructor({ radians: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "cos"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.cos} = cos(${e.a});`];
	}
}, ff = class extends V {
	constructor({ radians: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "tan"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.tan} = tan(${e.a});`];
	}
}, pf = class extends V {
	constructor({ sin: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "asin"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.asin} = asin(${e.a});`];
	}
}, mf = class extends V {
	constructor({ cos: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "acos"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.acos} = acos(${e.a});`];
	}
}, hf = class extends V {
	constructor({ tan: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "atan"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.atan} = atan(${e.a});`];
	}
}, gf = class extends H {
	constructor({ y: e, x: t }) {
		super({
			a: e,
			b: t,
			outTypeFunc: (e, t) => e,
			outKey: "atan2"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.atan2} = atan2(${e.a}, ${e.b});`];
	}
}, _f = class extends V {
	constructor({ x: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "sinh"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.sinh} = sinh(${e.a});`];
	}
}, vf = class extends V {
	constructor({ x: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "cosh"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.cosh} = cosh(${e.a});`];
	}
}, yf = class extends V {
	constructor({ x: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "tanh"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.tanh} = tanh(${e.a});`];
	}
}, bf = class extends V {
	constructor({ x: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "asinh"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.asinh} = asinh(${e.a});`];
	}
}, xf = class extends V {
	constructor({ x: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "acosh"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.acosh} = acosh(${e.a});`];
	}
}, Sf = class extends V {
	constructor({ x: e }) {
		super({
			a: e,
			outTypeFunc: (e) => e,
			outKey: "atanh"
		}), this.statements = ({ inputs: e, outputs: t }) => [`${t.atanh} = atanh(${e.a});`];
	}
}, Cf = /* @__PURE__ */ l({
	Abs: () => Qs,
	Acos: () => mf,
	Acosh: () => xf,
	Add: () => Ws,
	All: () => Jc,
	And: () => Lc,
	Any: () => qc,
	Asin: () => pf,
	Asinh: () => bf,
	Atan: () => hf,
	Atan2: () => gf,
	Atanh: () => Sf,
	BVec2: () => Ll,
	BVec3: () => Rl,
	BVec4: () => zl,
	BinaryOp: () => H,
	Bool: () => Nl,
	Ceil: () => tc,
	Clamp: () => hc,
	Combine: () => Ju,
	CombineCovSplat: () => Li,
	CombineGsplat: () => Di,
	CompMult: () => zu,
	CompXor: () => el,
	Compilation: () => ut,
	Cos: () => df,
	Cosh: () => vf,
	CovSplat: () => J,
	Cross: () => Au,
	DebugColorHue: () => wd,
	Degrees: () => lf,
	Determinant: () => Wu,
	Distance: () => Ou,
	Div: () => qs,
	Dot: () => ku,
	Dyno: () => L,
	DynoBlock: () => dt,
	DynoBool: () => Wa,
	DynoBvec2: () => Ja,
	DynoBvec3: () => Qa,
	DynoBvec4: () => no,
	DynoConst: () => at,
	DynoFloat: () => qa,
	DynoInt: () => Ka,
	DynoIsampler2D: () => bo,
	DynoIsampler2DArray: () => Co,
	DynoIsampler3D: () => Eo,
	DynoIsamplerCube: () => ko,
	DynoIvec2: () => Xa,
	DynoIvec3: () => eo,
	DynoIvec4: () => io,
	DynoLiteral: () => rt,
	DynoMat2: () => oo,
	DynoMat2x2: () => so,
	DynoMat2x3: () => co,
	DynoMat2x4: () => lo,
	DynoMat3: () => uo,
	DynoMat3x2: () => fo,
	DynoMat3x3: () => po,
	DynoMat3x4: () => mo,
	DynoMat4: () => ho,
	DynoMat4x2: () => go,
	DynoMat4x3: () => _o,
	DynoMat4x4: () => vo,
	DynoOutput: () => F,
	DynoProgram: () => Po,
	DynoProgramTemplate: () => Fo,
	DynoRemapIndex: () => dd,
	DynoSampler2D: () => xo,
	DynoSampler2DArray: () => wo,
	DynoSampler2DArrayShadow: () => Mo,
	DynoSampler2DShadow: () => jo,
	DynoSampler3D: () => Do,
	DynoSamplerCube: () => Ao,
	DynoSamplerCubeShadow: () => No,
	DynoUint: () => Ga,
	DynoUniform: () => X,
	DynoUsampler2D: () => yo,
	DynoUsampler2DArray: () => So,
	DynoUsampler3D: () => To,
	DynoUsamplerCube: () => Oo,
	DynoUvec2: () => Ya,
	DynoUvec3: () => $a,
	DynoUvec4: () => ro,
	DynoValue: () => nt,
	DynoVec2: () => Za,
	DynoVec3: () => to,
	DynoVec4: () => ao,
	Equal: () => Gc,
	Exp: () => oc,
	Exp2: () => sc,
	ExtendVec: () => Fu,
	FaceForward: () => Iu,
	Float: () => Il,
	FloatBitsToInt: () => Ql,
	FloatBitsToUint: () => $l,
	Floor: () => ec,
	Fract: () => ic,
	GreaterThan: () => Uc,
	GreaterThanEqual: () => Wc,
	Gsplat: () => q,
	GsplatNormal: () => ki,
	GsplatToCovSplat: () => Ti,
	GsplatXAxis: () => Ai,
	GsplatYAxis: () => ji,
	GsplatZAxis: () => Mi,
	Hash: () => hd,
	Hash2: () => gd,
	Hash3: () => _d,
	Hash4: () => vd,
	HashFloat: () => yd,
	HashVec2: () => bd,
	HashVec3: () => xd,
	HashVec4: () => Sd,
	IMod: () => Js,
	IVec2: () => Bl,
	IVec3: () => Vl,
	IVec4: () => Hl,
	Int: () => Pl,
	IntBitsToFloat: () => eu,
	Inverse: () => Gu,
	InverseSqrt: () => fc,
	IsInf: () => bc,
	IsNan: () => yc,
	Length: () => Du,
	LessThan: () => Vc,
	LessThanEqual: () => Hc,
	Log: () => cc,
	Log2: () => lc,
	Mat2: () => Yl,
	Mat3: () => Xl,
	Mat4: () => Zl,
	Max: () => mc,
	Min: () => pc,
	Mix: () => gc,
	Mod: () => Ys,
	Modf: () => Xs,
	Mul: () => Ks,
	Neg: () => Zs,
	Normalize: () => ju,
	NormalizedDepth: () => Cd,
	Not: () => Bc,
	NotEqual: () => Kc,
	NumCovSplats: () => Si,
	NumExtSplats: () => yi,
	NumPackedSplats: () => mi,
	Or: () => Rc,
	Outer: () => Vu,
	OutputCovSplat: () => Ji,
	OutputExtCovSplat: () => Xi,
	OutputExtendedSplat: () => Yi,
	OutputPackedSplat: () => qi,
	OutputRgba8: () => $i,
	PackHalf2x16: () => ou,
	PackSnorm2x16: () => nu,
	PackUnorm2x16: () => iu,
	PagedSplatTexCoord: () => zi,
	PcgHash: () => pd,
	PcgMix: () => md,
	PcgNext: () => fd,
	Pow: () => ac,
	ProjectH: () => Nu,
	Radians: () => cf,
	ReadCovSplat: () => wi,
	ReadExtSplat: () => xi,
	ReadPackedSplat: () => gi,
	ReadPackedSplatRange: () => _i,
	ReflectVec: () => Lu,
	RefractVec: () => Ru,
	Round: () => rc,
	Select: () => Yc,
	Shl: () => nl,
	Shr: () => tl,
	Sign: () => $s,
	SimpleCast: () => $,
	Sin: () => uf,
	Sinh: () => _f,
	Smoothstep: () => vc,
	SplatTexCoord: () => Ri,
	Split: () => qu,
	SplitCovSplat: () => Ii,
	SplitGsplat: () => Ei,
	Sqr: () => uc,
	Sqrt: () => dc,
	Step: () => _c,
	Sub: () => Gs,
	Swizzle: () => Xu,
	TCovSplats: () => Jr,
	TExtSplats: () => qr,
	TPackedSplats: () => Kr,
	Tan: () => ff,
	Tanh: () => yf,
	TexelFetch: () => Hd,
	Texture: () => Vd,
	TextureSize: () => Bd,
	TransformDir: () => kd,
	TransformGsplat: () => Ni,
	TransformPosition: () => Od,
	TransformQuaternion: () => Ad,
	Transpose: () => Uu,
	TrinaryOp: () => mt,
	Trunc: () => nc,
	UVec2: () => Ul,
	UVec3: () => Wl,
	UVec4: () => Gl,
	Uint: () => Fl,
	UintBitsToFloat: () => tu,
	UintToRgba8: () => cu,
	UnaryOp: () => V,
	UnpackHalf2x16: () => su,
	UnpackSnorm2x16: () => ru,
	UnpackUnorm2x16: () => au,
	Vec2: () => Kl,
	Vec3: () => ql,
	Vec4: () => Jl,
	Xor: () => zc,
	abs: () => xs,
	acos: () => Qd,
	acosh: () => of,
	add: () => Z,
	all: () => Pc,
	and: () => xc,
	any: () => Nc,
	arrayIndex: () => Fd,
	arrayLength: () => Id,
	asin: () => Zd,
	asinh: () => af,
	atan: () => $d,
	atan2: () => ef,
	atanh: () => sf,
	bool: () => rl,
	bvec2: () => sl,
	bvec3: () => cl,
	bvec4: () => ll,
	ceil: () => ws,
	clamp: () => Rs,
	combine: () => vu,
	combineCovSplat: () => Fi,
	combineGsplat: () => ii,
	comment: () => Pd,
	compMult: () => Su,
	compXor: () => Ic,
	cos: () => Yd,
	cosh: () => nf,
	cross: () => fu,
	debugColorHue: () => ud,
	defineCovSplat: () => fi,
	defineExtSplats: () => vi,
	defineGsplat: () => Y,
	defineGsplatNormal: () => Oi,
	definePackedSplats: () => pi,
	degrees: () => qd,
	determinant: () => Tu,
	distance: () => uu,
	div: () => gs,
	dot: () => du,
	dyno: () => ft,
	dynoBlock: () => R,
	dynoBool: () => ta,
	dynoBvec2: () => aa,
	dynoBvec3: () => la,
	dynoBvec4: () => pa,
	dynoConst: () => I,
	dynoDeclare: () => pt,
	dynoFloat: () => ia,
	dynoFor: () => Nd,
	dynoIf: () => jd,
	dynoInt: () => ra,
	dynoIsampler2D: () => Aa,
	dynoIsampler2DArray: () => Na,
	dynoIsampler3D: () => Ia,
	dynoIsamplerCube: () => za,
	dynoIvec2: () => sa,
	dynoIvec3: () => da,
	dynoIvec4: () => ha,
	dynoLiteral: () => it,
	dynoMat2: () => _a,
	dynoMat2x2: () => va,
	dynoMat2x3: () => ya,
	dynoMat2x4: () => ba,
	dynoMat3: () => xa,
	dynoMat3x2: () => Sa,
	dynoMat3x3: () => Ca,
	dynoMat3x4: () => wa,
	dynoMat4: () => Ta,
	dynoMat4x2: () => Ea,
	dynoMat4x3: () => Da,
	dynoMat4x4: () => Oa,
	dynoSampler2D: () => ja,
	dynoSampler2DArray: () => Pa,
	dynoSampler2DArrayShadow: () => Ha,
	dynoSampler2DShadow: () => Va,
	dynoSampler3D: () => La,
	dynoSamplerCube: () => Ba,
	dynoSamplerCubeShadow: () => Ua,
	dynoSwitch: () => Md,
	dynoUint: () => na,
	dynoUsampler2D: () => ka,
	dynoUsampler2DArray: () => Ma,
	dynoUsampler3D: () => Fa,
	dynoUsamplerCube: () => Ra,
	dynoUvec2: () => oa,
	dynoUvec3: () => ua,
	dynoUvec4: () => ma,
	dynoVec2: () => ca,
	dynoVec3: () => fa,
	dynoVec4: () => ga,
	equal: () => jc,
	exp: () => ks,
	exp2: () => As,
	extendVec: () => bu,
	faceforward: () => mu,
	float: () => ol,
	floatBitsToInt: () => Sl,
	floatBitsToUint: () => Cl,
	floor: () => Cs,
	fract: () => Ds,
	greaterThan: () => kc,
	greaterThanEqual: () => Ac,
	gsplatNormal: () => ai,
	gsplatToCovSplat: () => ni,
	gsplatXAxis: () => oi,
	gsplatYAxis: () => si,
	gsplatZAxis: () => ci,
	hash: () => td,
	hash2: () => nd,
	hash3: () => rd,
	hash4: () => id,
	hashFloat: () => ad,
	hashVec2: () => od,
	hashVec3: () => sd,
	hashVec4: () => cd,
	imod: () => _s,
	int: () => il,
	intBitsToFloat: () => wl,
	inverse: () => Eu,
	inversesqrt: () => Fs,
	isAllFloatType: () => He,
	isBoolType: () => Re,
	isFloatType: () => Be,
	isInf: () => Us,
	isIntType: () => k,
	isMat2: () => qe,
	isMat3: () => Je,
	isMat4: () => Ye,
	isMatFloatType: () => Ve,
	isNan: () => Hs,
	isScalarType: () => ze,
	isUintType: () => A,
	isVector2Type: () => Ue,
	isVector3Type: () => We,
	isVector4Type: () => Ge,
	isVectorType: () => Ke,
	ivec2: () => ul,
	ivec3: () => dl,
	ivec4: () => fl,
	length: () => lu,
	lessThan: () => Dc,
	lessThanEqual: () => Oc,
	literalNegOne: () => ct,
	literalOne: () => st,
	literalZero: () => ot,
	log: () => js,
	log2: () => Ms,
	mat2: () => yl,
	mat3: () => bl,
	mat4: () => xl,
	max: () => Ls,
	min: () => Is,
	mix: () => zs,
	mod: () => vs,
	modf: () => ys,
	mul: () => Q,
	neg: () => bs,
	normalize: () => pu,
	normalizedDepth: () => ld,
	not: () => wc,
	notEqual: () => Mc,
	numCovSplats: () => ei,
	numExtSplats: () => Qr,
	numPackedSplats: () => Yr,
	numberAsFloat: () => N,
	numberAsInt: () => j,
	numberAsUint: () => M,
	or: () => Sc,
	outer: () => Cu,
	outputCovSplat: () => Vi,
	outputCovSplatDepth: () => Gi,
	outputExtCovSplat: () => Ui,
	outputExtendedSplat: () => Hi,
	outputPackedSplat: () => Bi,
	outputRgba8: () => Ki,
	outputSplatDepth: () => Wi,
	packHalf2x16: () => Al,
	packSnorm2x16: () => El,
	packUnorm2x16: () => Ol,
	pagedSplatTexCoord: () => di,
	pcgHash: () => ed,
	pcgMix: () => Qu,
	pcgNext: () => $u,
	pow: () => Os,
	projectH: () => yu,
	radians: () => Kd,
	readCovSplat: () => ti,
	readExtSplat: () => $r,
	readPackedSplat: () => Xr,
	readPackedSplatRange: () => Zr,
	reflectVec: () => hu,
	refractVec: () => gu,
	remapIndex: () => Zu,
	round: () => Es,
	sameSizeIvec: () => et,
	sameSizeUvec: () => $e,
	sameSizeVec: () => Qe,
	select: () => Fc,
	shl: () => Ec,
	shr: () => Tc,
	sign: () => Ss,
	sin: () => Jd,
	sinh: () => tf,
	smoothstep: () => Vs,
	splatTexCoord: () => ui,
	split: () => _u,
	splitCovSplat: () => Pi,
	splitGsplat: () => ri,
	sqr: () => Ns,
	sqrt: () => Ps,
	step: () => Bs,
	sub: () => hs,
	swizzle: () => xu,
	tan: () => Xd,
	tanh: () => rf,
	texelFetch: () => zd,
	texture: () => Rd,
	textureSize: () => Ld,
	transformDir: () => Ed,
	transformGsplat: () => li,
	transformPos: () => Td,
	transformQuat: () => Dd,
	transpose: () => wu,
	trunc: () => Ts,
	typeLiteral: () => tt,
	uint: () => al,
	uintBitsToFloat: () => Tl,
	uintToRgba8: () => Ml,
	uniform: () => ea,
	unindent: () => B,
	unindentLines: () => z,
	unpackHalf2x16: () => jl,
	unpackSnorm2x16: () => Dl,
	unpackUnorm2x16: () => kl,
	uvec2: () => pl,
	uvec3: () => ml,
	uvec4: () => hl,
	valType: () => P,
	vec2: () => gl,
	vec3: () => _l,
	vec4: () => vl,
	vectorDim: () => Ze,
	vectorElementType: () => Xe,
	xor: () => Cc
}), wf = "precision highp float;\nprecision highp int;\nprecision highp sampler2D;\nprecision highp usampler2D;\nprecision highp isampler2D;\nprecision highp sampler2DArray;\nprecision highp usampler2DArray;\nprecision highp isampler2DArray;\nprecision highp sampler3D;\nprecision highp usampler3D;\nprecision highp isampler3D;\n\n#include <splatDefines>\n\nuniform uint targetLayer;\nuniform int targetBase;\nuniform int targetCount;\n\nout uvec4 target;\n\n{{ GLOBALS }}\n\nvoid produceSplat(int _index) {\n    {{ STATEMENTS }}\n}\n\nvoid main() {\n    int targetIndex = int(targetLayer << SPLAT_TEX_LAYER_BITS) + int(uint(gl_FragCoord.y) << SPLAT_TEX_WIDTH_BITS) + int(gl_FragCoord.x);\n    int index = targetIndex - targetBase;\n\n    target = uvec4(0u, 0u, 0u, 0u);\n    if ((index >= 0) && (index < targetCount)) {\n        produceSplat(index);\n    }\n}", Tf = "precision highp float;\nprecision highp int;\nprecision highp sampler2D;\nprecision highp usampler2D;\nprecision highp isampler2D;\nprecision highp sampler2DArray;\nprecision highp usampler2DArray;\nprecision highp isampler2DArray;\nprecision highp sampler3D;\nprecision highp usampler3D;\nprecision highp isampler3D;\n\n#include <splatDefines>\n\nuniform uint targetLayer;\nuniform int targetBase;\nuniform int targetCount;\n\nlayout(location = 0) out uvec4 target;\nlayout(location = 1) out vec4 target3;\n\n{{ GLOBALS }}\n\nvoid produceSplat(int _index) {\n    {{ STATEMENTS }}\n}\n\nvoid main() {\n    int targetIndex = int(targetLayer << SPLAT_TEX_LAYER_BITS) + int(uint(gl_FragCoord.y) << SPLAT_TEX_WIDTH_BITS) + int(gl_FragCoord.x);\n    int index = targetIndex - targetBase;\n\n    \n    target = uvec4(0u, 0u, 0u, 0u);\n\n    \n    target3 = floatToVec4(1.0 / 0.0);\n\n    if ((index >= 0) && (index < targetCount)) {\n        produceSplat(index);\n    }\n}", Ef = "precision highp float;\nprecision highp int;\nprecision highp sampler2D;\nprecision highp usampler2D;\nprecision highp isampler2D;\nprecision highp sampler2DArray;\nprecision highp usampler2DArray;\nprecision highp isampler2DArray;\nprecision highp sampler3D;\nprecision highp usampler3D;\nprecision highp isampler3D;\n\n#include <splatDefines>\n\nuniform uint targetLayer;\nuniform int targetBase;\nuniform int targetCount;\n\nlayout(location = 0) out uvec4 target;\nlayout(location = 1) out uvec4 target2;\nlayout(location = 2) out vec4 target3;\n\n{{ GLOBALS }}\n\nvoid produceSplat(int _index) {\n    {{ STATEMENTS }}\n}\n\nvoid main() {\n    int targetIndex = int(targetLayer << SPLAT_TEX_LAYER_BITS) + int(uint(gl_FragCoord.y) << SPLAT_TEX_WIDTH_BITS) + int(gl_FragCoord.x);\n    int index = targetIndex - targetBase;\n\n    \n    target = uvec4(0u, 0u, 0u, 0u);\n    target2 = uvec4(0u, 0u, 0u, 0u);\n\n    \n    target3 = floatToVec4(1.0 / 0.0);\n\n    if ((index >= 0) && (index < targetCount)) {\n        produceSplat(index);\n    }\n}", Df = "precision highp float;\nprecision highp int;\nprecision highp sampler2D;\nprecision highp usampler2D;\nprecision highp isampler2D;\nprecision highp sampler2DArray;\nprecision highp usampler2DArray;\nprecision highp isampler2DArray;\nprecision highp sampler3D;\nprecision highp usampler3D;\nprecision highp isampler3D;\n\n#include <splatDefines>\n\nuniform uint targetLayer;\nuniform int targetBase;\nuniform int targetCount;\n\nout vec4 target;\n\n{{ GLOBALS }}\n\nvoid computeReadback(int _index) {\n    {{ STATEMENTS }}\n}\n\nvoid main() {\n    int targetIndex = int(targetLayer << SPLAT_TEX_LAYER_BITS) + int(uint(gl_FragCoord.y) << SPLAT_TEX_WIDTH_BITS) + int(gl_FragCoord.x);\n    int index = targetIndex - targetBase;\n\n    if ((index >= 0) && (index < targetCount)) {\n        computeReadback(index);\n    } else {\n        target = vec4(0.0, 0.0, 0.0, 0.0);\n    }\n}", Of = "const float LN_SCALE_MIN = -12.0;\nconst float LN_SCALE_MAX = 9.0;\n\nconst uint SPLAT_TEX_WIDTH_BITS = 11u;\nconst uint SPLAT_TEX_HEIGHT_BITS = 11u;\nconst uint SPLAT_TEX_DEPTH_BITS = 11u;\nconst uint SPLAT_TEX_LAYER_BITS = SPLAT_TEX_WIDTH_BITS + SPLAT_TEX_HEIGHT_BITS;\n\nconst uint SPLAT_TEX_WIDTH = 1u << SPLAT_TEX_WIDTH_BITS;\nconst uint SPLAT_TEX_HEIGHT = 1u << SPLAT_TEX_HEIGHT_BITS;\nconst uint SPLAT_TEX_DEPTH = 1u << SPLAT_TEX_DEPTH_BITS;\n\nconst uint SPLAT_TEX_WIDTH_MASK = SPLAT_TEX_WIDTH - 1u;\nconst uint SPLAT_TEX_HEIGHT_MASK = SPLAT_TEX_HEIGHT - 1u;\nconst uint SPLAT_TEX_DEPTH_MASK = SPLAT_TEX_DEPTH - 1u;\n\nconst uint F16_INF = 0x7c00u;\nconst float PI = 3.1415926535897932384626433832795;\n\nconst float INFINITY = 1.0 / 0.0;\nconst float NEG_INFINITY = -INFINITY;\n\nfloat sqr(float x) {\n    return x * x;\n}\n\nfloat pow4(float x) {\n    float x2 = x * x;\n    return x2 * x2;\n}\n\nfloat pow8(float x) {\n    float x4 = pow4(x);\n    return x4 * x4;\n}\n\nvec3 srgbToLinear(vec3 rgb) {\n    return pow(rgb, vec3(2.2));\n}\n\nvec3 linearToSrgb(vec3 rgb) {\n    return pow(rgb, vec3(1.0 / 2.2));\n}\n\nuint encodeQuatOctXy88R8(vec4 q) {\n    \n    if (q.w < 0.0) {\n        q = -q;\n    }\n    \n    float theta = 2.0 * acos(q.w);\n    float halfTheta = theta * 0.5;\n    float s = sin(halfTheta);\n    \n    vec3 axis = (abs(s) < 1e-6) ? vec3(1.0, 0.0, 0.0) : q.xyz / s;\n    \n    \n    \n    float sum = abs(axis.x) + abs(axis.y) + abs(axis.z);\n    vec2 p = vec2(axis.x, axis.y) / sum;\n    \n    if (axis.z < 0.0) {\n        float oldPx = p.x;\n        p.x = (1.0 - abs(p.y)) * (p.x >= 0.0 ? 1.0 : -1.0);\n        p.y = (1.0 - abs(oldPx)) * (p.y >= 0.0 ? 1.0 : -1.0);\n    }\n    \n    float u_f = p.x * 0.5 + 0.5;\n    float v_f = p.y * 0.5 + 0.5;\n    \n    uint quantU = uint(clamp(round(u_f * 255.0), 0.0, 255.0));\n    uint quantV = uint(clamp(round(v_f * 255.0), 0.0, 255.0));\n    \n    \n    \n    uint angleInt = uint(clamp(round((theta / 3.14159265359) * 255.0), 0.0, 255.0));\n    \n    \n    return (angleInt << 16u) | (quantV << 8u) | quantU;\n}\n\nvec4 decodeQuatOctXy88R8(uint encoded) {\n    \n    uint quantU = encoded & uint(0xFFu);               \n    uint quantV = (encoded >> 8u) & uint(0xFFu);         \n    uint angleInt = encoded >> 16u;                      \n\n    \n    float u_f = float(quantU) / 255.0;\n    float v_f = float(quantV) / 255.0;\n    vec2 f = vec2(u_f * 2.0 - 1.0, v_f * 2.0 - 1.0);\n\n    vec3 axis = vec3(f.xy, 1.0 - abs(f.x) - abs(f.y));\n    float t = max(-axis.z, 0.0);\n    axis.x += (axis.x >= 0.0) ? -t : t;\n    axis.y += (axis.y >= 0.0) ? -t : t;\n    axis = normalize(axis);\n    \n    \n    float theta = (float(angleInt) / 255.0) * 3.14159265359;\n    float halfTheta = theta * 0.5;\n    float s = sin(halfTheta);\n    float w = cos(halfTheta);\n    \n    return vec4(axis * s, w);\n}\n\nuint encodeQuatOctXy1010R12(vec4 q) {\n    \n    if (q.w < 0.0) {\n        q = -q;\n    }\n    \n    float halfTheta = acos(q.w);\n    float theta = 2.0 * halfTheta;\n    float s = sin(halfTheta);\n    \n    vec3 axis = (abs(s) < 1e-6) ? vec3(1.0, 0.0, 0.0) : q.xyz / s;\n    \n    \n    \n    float sum = abs(axis.x) + abs(axis.y) + abs(axis.z);\n    vec2 p = vec2(axis.x, axis.y) / sum;\n    \n    if (axis.z < 0.0) {\n        float oldPx = p.x;\n        p.x = (1.0 - abs(p.y)) * (p.x >= 0.0 ? 1.0 : -1.0);\n        p.y = (1.0 - abs(oldPx)) * (p.y >= 0.0 ? 1.0 : -1.0);\n    }\n    \n    float u_f = p.x * 0.5 + 0.5;\n    float v_f = p.y * 0.5 + 0.5;\n    \n    uint quantU = uint(clamp(round(u_f * 1023.0), 0.0, 1023.0));\n    uint quantV = uint(clamp(round(v_f * 1023.0), 0.0, 1023.0));\n    \n    \n    \n    uint angleInt = uint(clamp(round((theta / PI) * 4095.0), 0.0, 4095.0));\n    \n    \n    return (angleInt << 20u) | (quantV << 10u) | quantU;\n}\n\nvec4 decodeQuatOctXy1010R12(uint encoded) {\n    \n    uint quantU = encoded & uint(0x3FFu);               \n    uint quantV = (encoded >> 10u) & uint(0x3FFu);         \n    uint angleInt = encoded >> 20u;                      \n\n    \n    float u_f = float(quantU) / 1023.0;\n    float v_f = float(quantV) / 1023.0;\n    vec2 f = vec2(u_f * 2.0 - 1.0, v_f * 2.0 - 1.0);\n\n    vec3 axis = vec3(f.xy, 1.0 - abs(f.x) - abs(f.y));\n    float t = max(-axis.z, 0.0);\n    axis.x += (axis.x >= 0.0) ? -t : t;\n    axis.y += (axis.y >= 0.0) ? -t : t;\n    axis = normalize(axis);\n    \n    \n    float theta = (float(angleInt) / 4095.0) * PI;\n    float halfTheta = theta * 0.5;\n    float s = sin(halfTheta);\n    float w = cos(halfTheta);\n    \n    return vec4(axis * s, w);\n}\n\nuvec4 packSplatEncoding(\n    vec3 center, vec3 scales, vec4 quaternion, vec4 rgba, vec4 rgbMinMaxLnScaleMinMax\n) {\n    float rgbMin = rgbMinMaxLnScaleMinMax.x;\n    float rgbMax = rgbMinMaxLnScaleMinMax.y;\n    vec3 encRgb = (rgba.rgb - vec3(rgbMin)) / (rgbMax - rgbMin);\n    uvec4 uRgba = uvec4(round(clamp(vec4(encRgb, rgba.a) * 255.0, 0.0, 255.0)));\n\n    uint uQuat = encodeQuatOctXy88R8(quaternion);\n    \n    \n    uvec3 uQuat3 = uvec3(uQuat & 0xffu, (uQuat >> 8u) & 0xffu, (uQuat >> 16u) & 0xffu);\n\n    \n    float lnScaleMin = rgbMinMaxLnScaleMinMax.z;\n    float lnScaleMax = rgbMinMaxLnScaleMinMax.w;\n    float lnScaleScale = 254.0 / (lnScaleMax - lnScaleMin);\n    uvec3 uScales = uvec3(\n        (scales.x == 0.0) ? 0u : uint(round(clamp((log(scales.x) - lnScaleMin) * lnScaleScale, 0.0, 254.0))) + 1u,\n        (scales.y == 0.0) ? 0u : uint(round(clamp((log(scales.y) - lnScaleMin) * lnScaleScale, 0.0, 254.0))) + 1u,\n        (scales.z == 0.0) ? 0u : uint(round(clamp((log(scales.z) - lnScaleMin) * lnScaleScale, 0.0, 254.0))) + 1u\n    );\n\n    \n    uint word0 = uRgba.r | (uRgba.g << 8u) | (uRgba.b << 16u) | (uRgba.a << 24u);\n    uint word1 = packHalf2x16(center.xy);\n    uint word2 = packHalf2x16(vec2(center.z, 0.0)) | (uQuat3.x << 16u) | (uQuat3.y << 24u);\n    uint word3 = uScales.x | (uScales.y << 8u) | (uScales.z << 16u) | (uQuat3.z << 24u);\n    return uvec4(word0, word1, word2, word3);\n}\n\nuvec4 packSplat(vec3 center, vec3 scales, vec4 quaternion, vec4 rgba) {\n    return packSplatEncoding(center, scales, quaternion, rgba, vec4(0.0, 1.0, LN_SCALE_MIN, LN_SCALE_MAX));\n}\n\nvoid unpackSplatEncoding(uvec4 packedData, out vec3 center, out vec3 scales, out vec4 quaternion, out vec4 rgba, vec4 rgbMinMaxLnScaleMinMax) {\n    uint word0 = packedData.x, word1 = packedData.y, word2 = packedData.z, word3 = packedData.w;\n\n    uvec4 uRgba = uvec4(word0 & 0xffu, (word0 >> 8u) & 0xffu, (word0 >> 16u) & 0xffu, (word0 >> 24u) & 0xffu);\n    float rgbMin = rgbMinMaxLnScaleMinMax.x;\n    float rgbMax = rgbMinMaxLnScaleMinMax.y;\n    rgba = (vec4(uRgba) / 255.0);\n    rgba.rgb = rgba.rgb * (rgbMax - rgbMin) + rgbMin;\n\n    center = vec4(\n        unpackHalf2x16(word1),\n        unpackHalf2x16(word2 & 0xffffu)\n    ).xyz;\n\n    uvec3 uScales = uvec3(word3 & 0xffu, (word3 >> 8u) & 0xffu, (word3 >> 16u) & 0xffu);\n    float lnScaleMin = rgbMinMaxLnScaleMinMax.z;\n    float lnScaleMax = rgbMinMaxLnScaleMinMax.w;\n    float lnScaleScale = (lnScaleMax - lnScaleMin) / 254.0;\n    scales = vec3(\n        (uScales.x == 0u) ? 0.0 : exp(lnScaleMin + float(uScales.x - 1u) * lnScaleScale),\n        (uScales.y == 0u) ? 0.0 : exp(lnScaleMin + float(uScales.y - 1u) * lnScaleScale),\n        (uScales.z == 0u) ? 0.0 : exp(lnScaleMin + float(uScales.z - 1u) * lnScaleScale)\n    );\n\n    uint uQuat = ((word2 >> 16u) & 0xFFFFu) | ((word3 >> 8u) & 0xFF0000u);\n    quaternion = decodeQuatOctXy88R8(uQuat);\n    \n    \n}\n\nvoid unpackSplat(uvec4 packedData, out vec3 center, out vec3 scales, out vec4 quaternion, out vec4 rgba) {\n    unpackSplatEncoding(packedData, center, scales, quaternion, rgba, vec4(0.0, 1.0, LN_SCALE_MIN, LN_SCALE_MAX));\n}\n\nuvec4 packSplatCovEncoding(\n    vec3 center, vec4 rgba, vec3 xxyyzz, vec3 xyxzyz, vec4 rgbMinMaxLnScaleMinMax\n) {\n    float rgbMin = rgbMinMaxLnScaleMinMax.x;\n    float rgbMax = rgbMinMaxLnScaleMinMax.y;\n    vec3 encRgb = (rgba.rgb - vec3(rgbMin)) / (rgbMax - rgbMin);\n    uvec4 uRgba = uvec4(round(clamp(vec4(encRgb, rgba.a) * 255.0, 0.0, 255.0)));\n\n    float lnScaleMin = rgbMinMaxLnScaleMinMax.z;\n    float lnScaleMax = rgbMinMaxLnScaleMinMax.w;\n    float diagScale = 255.0 / (2.0 * (lnScaleMax - lnScaleMin));\n    uvec3 uXxyyzz = uvec3(round(clamp((log(xxyyzz) - 2.0 * lnScaleMin) * diagScale, 0.0, 255.0)));\n\n    vec3 xyxzyzCor = vec3(\n        clamp(xyxzyz.x / sqrt(xxyyzz.x * xxyyzz.y), -1.0, 1.0),\n        clamp(xyxzyz.y / sqrt(xxyyzz.x * xxyyzz.z), -1.0, 1.0),\n        clamp(xyxzyz.z / sqrt(xxyyzz.y * xxyyzz.z), -1.0, 1.0)\n    );\n    ivec3 iXyxzyzCor = ivec3(round(xyxzyzCor * 127.0));\n\n    \n    uint word0 = uRgba.r | (uRgba.g << 8u) | (uRgba.b << 16u) | (uRgba.a << 24u);\n    uint word1 = packHalf2x16(center.xy);\n    uint word2 = packHalf2x16(vec2(center.z, 0.0)) |\n        ((uint(iXyxzyzCor.y) & 0xffu) << 16u) |\n        ((uint(iXyxzyzCor.z) & 0xffu) << 24u);\n    uint word3 =\n        uXxyyzz.x | (uXxyyzz.y << 8u) | (uXxyyzz.z << 16u) |\n        ((uint(iXyxzyzCor.x) & 0xffu) << 24u);\n    return uvec4(word0, word1, word2, word3);\n}\n\nvoid unpackSplatCovEncoding(uvec4 packedData, out vec3 center, out vec4 rgba, out vec3 xxyyzz, out vec3 xyxzyz, vec4 rgbMinMaxLnScaleMinMax) {\n    uint word0 = packedData.x, word1 = packedData.y, word2 = packedData.z, word3 = packedData.w;\n\n    uvec4 uRgba = uvec4(word0 & 0xffu, (word0 >> 8u) & 0xffu, (word0 >> 16u) & 0xffu, (word0 >> 24u) & 0xffu);\n    float rgbMin = rgbMinMaxLnScaleMinMax.x;\n    float rgbMax = rgbMinMaxLnScaleMinMax.y;\n    rgba = (vec4(uRgba) / 255.0);\n    rgba.rgb = rgba.rgb * (rgbMax - rgbMin) + rgbMin;\n\n    center = vec3(\n        unpackHalf2x16(word1),\n        unpackHalf2x16(word2 & 0xffffu).x\n    );\n\n    uvec3 uXxyyzz = uvec3(word3 & 0xffu, (word3 >> 8u) & 0xffu, (word3 >> 16u) & 0xffu);\n    ivec3 iXyxzyzCor = ivec3(int(word3) >> 24, int(word2 << 8u) >> 24, int(word2) >> 24);\n\n    float lnScaleMin = rgbMinMaxLnScaleMinMax.z;\n    float lnScaleMax = rgbMinMaxLnScaleMinMax.w;\n    float diagScale = 2.0 * (lnScaleMax - lnScaleMin) / 255.0;\n    xxyyzz = exp(2.0 * lnScaleMin + vec3(uXxyyzz) * diagScale);\n\n    vec3 xyxzyzCor = vec3(iXyxzyzCor) / 127.0;\n    xyxzyz = xyxzyzCor * vec3(\n        sqrt(xxyyzz.x * xxyyzz.y),\n        sqrt(xxyyzz.x * xxyyzz.z),\n        sqrt(xxyyzz.y * xxyyzz.z)\n    );\n}\n\nvoid packSplatExtCov(\n    out uvec4 packedData, out uvec4 packedData2,\n    vec3 center, vec4 rgba, vec3 xxyyzz, vec3 xyxzyz\n) {\n    packedData.x = floatBitsToUint(center.x);\n    packedData.y = floatBitsToUint(center.y);\n    packedData.z = floatBitsToUint(center.z);\n    packedData.w = packHalf2x16(vec2(rgba.a, rgba.b));\n    packedData2.x = packHalf2x16(rgba.rg);\n\n    vec3 xyxzyzCor = vec3(\n        clamp(xyxzyz.x / sqrt(xxyyzz.x * xxyyzz.y), -1.0, 1.0),\n        clamp(xyxzyz.y / sqrt(xxyyzz.x * xxyyzz.z), -1.0, 1.0),\n        clamp(xyxzyz.z / sqrt(xxyyzz.y * xxyyzz.z), -1.0, 1.0)\n    );\n    xyxzyzCor = sign(xyxzyzCor) * clamp(log(abs(xyxzyzCor)), -100.0, -0.0000001);\n    xxyyzz = log(xxyyzz);\n\n    packedData2.y = packHalf2x16(vec2(xxyyzz.x, xxyyzz.y));\n    packedData2.z = packHalf2x16(vec2(xxyyzz.z, xyxzyzCor.x));\n    packedData2.w = packHalf2x16(vec2(xyxzyzCor.y, xyxzyzCor.z));\n}\n\nvoid unpackSplatExtCov(\n    uvec4 packedData, uvec4 packedData2,\n    out vec3 center, out vec4 rgba, out vec3 xxyyzz, out vec3 xyxzyz\n) {\n    center.x = uintBitsToFloat(packedData.x);\n    center.y = uintBitsToFloat(packedData.y);\n    center.z = uintBitsToFloat(packedData.z);\n\n    vec2 ab = unpackHalf2x16(packedData.w);\n    vec2 rg = unpackHalf2x16(packedData2.x);\n    rgba = vec4(rg, ab.y, ab.x);\n\n    vec2 xxyy = unpackHalf2x16(packedData2.y);\n    vec2 zzxy = unpackHalf2x16(packedData2.z);\n    vec2 xzyz = unpackHalf2x16(packedData2.w);\n    xxyyzz = exp(vec3(xxyy.x, xxyy.y, zzxy.x));\n    xyxzyz = vec3(zzxy.y, xzyz.x, xzyz.y);\n    xyxzyz = -sign(xyxzyz) * exp(-abs(xyxzyz));\n    xyxzyz *= vec3(\n        sqrt(xxyyzz.x * xxyyzz.y),\n        sqrt(xxyyzz.x * xxyyzz.z),\n        sqrt(xxyyzz.y * xxyyzz.z)\n    );\n}\n\nvoid packSplatExt(\n    out uvec4 packedData, out uvec4 packedData2,\n    vec3 center, vec3 scales, vec4 quaternion, vec4 rgba\n) {\n    packedData.x = floatBitsToUint(center.x);\n    packedData.y = floatBitsToUint(center.y);\n    packedData.z = floatBitsToUint(center.z);\n    packedData.w = packHalf2x16(vec2(rgba.a, 0.0));\n\n    packedData2.x = packHalf2x16(rgba.rg);\n    packedData2.y = packHalf2x16(vec2(rgba.b, log(scales.x)));\n    packedData2.z = packHalf2x16(log(scales.yz));\n    packedData2.w = encodeQuatOctXy1010R12(quaternion);\n}\n\nvec4 unpackSplatExtCenterAlpha(uvec4 packedData) {\n    return vec4(\n        uintBitsToFloat(packedData.x),\n        uintBitsToFloat(packedData.y),\n        uintBitsToFloat(packedData.z),\n        unpackHalf2x16(packedData.w).x\n    );\n}\n\nfloat unpackSplatExtAlpha(uvec4 packedData) {\n    return unpackHalf2x16(packedData.w).x;\n}\n\nvoid unpackSplatExt(\n    uvec4 packedData, uvec4 packedData2,\n    out vec3 center, out vec3 scales, out vec4 quaternion, out vec4 rgba\n) {\n    center.x = uintBitsToFloat(packedData.x);\n    center.y = uintBitsToFloat(packedData.y);\n    center.z = uintBitsToFloat(packedData.z);\n    rgba.a = unpackHalf2x16(packedData.w).x;\n\n    rgba.rg = unpackHalf2x16(packedData2.x);\n    vec2 split = unpackHalf2x16(packedData2.y);\n    rgba.b = split.x;\n    scales.x = exp(split.y);\n    scales.yz = exp(unpackHalf2x16(packedData2.z));\n    quaternion = decodeQuatOctXy1010R12(packedData2.w);\n}\n\nuint encodeExtRgb(vec3 rgb) {\n    vec3 absRgb = abs(rgb);\n    float maxAbs = max(absRgb.r, max(absRgb.g, absRgb.b));\n\n    int base = clamp(int(ceil(log2(maxAbs))) + 15, 0, 31);\n    float divisor = exp2(float(base - 15)) / 255.0;\n\n    uvec3 uRgb = uvec3(round(clamp(absRgb / divisor, 0.0, 255.0)));\n    uint expSigns = (uint(base) << 3u) | ((rgb.r < 0.0 ? 0x1u : 0u) | (rgb.g < 0.0 ? 0x2u : 0u) | (rgb.b < 0.0 ? 0x4u : 0u));\n    return uRgb.r | (uRgb.g << 8u) | (uRgb.b << 16u) | (expSigns << 24u);\n}\n\nvec3 decodeExtRgb(uint encoded) {\n    uint biasedBase = (encoded >> 27u) & 0x1fu;\n    float divisor = exp2(float(int(biasedBase) - 15)) / 255.0;\n\n    vec3 rgb = vec3(uvec3(encoded & 0xffu, (encoded >> 8u) & 0xffu, (encoded >> 16u) & 0xffu));\n    rgb *= divisor;\n\n    return vec3(\n        ((encoded & 0x1000000u) != 0u) ? -rgb.r : rgb.r,\n        ((encoded & 0x2000000u) != 0u) ? -rgb.g : rgb.g,\n        ((encoded & 0x4000000u) != 0u) ? -rgb.b : rgb.b\n    );\n}\n\nvec3 quatVec(vec4 q, vec3 v) {\n    \n    vec3 t = 2.0 * cross(q.xyz, v);\n    return v + q.w * t + cross(q.xyz, t);\n}\n\nvec4 quatQuat(vec4 q1, vec4 q2) {\n    return vec4(\n        q1.w * q2.x + q1.x * q2.w + q1.y * q2.z - q1.z * q2.y,\n        q1.w * q2.y - q1.x * q2.z + q1.y * q2.w + q1.z * q2.x,\n        q1.w * q2.z + q1.x * q2.y - q1.y * q2.x + q1.z * q2.w,\n        q1.w * q2.w - q1.x * q2.x - q1.y * q2.y - q1.z * q2.z\n    );\n}\n\nmat3 quaternionToMatrix(vec4 q) {\n    return mat3(\n        (1.0 - 2.0 * (q.y * q.y + q.z * q.z)),\n        (2.0 * (q.x * q.y + q.w * q.z)),\n        (2.0 * (q.x * q.z - q.w * q.y)),\n        (2.0 * (q.x * q.y - q.w * q.z)),\n        (1.0 - 2.0 * (q.x * q.x + q.z * q.z)),\n        (2.0 * (q.y * q.z + q.w * q.x)),\n        (2.0 * (q.x * q.z + q.w * q.y)),\n        (2.0 * (q.y * q.z - q.w * q.x)),\n        (1.0 - 2.0 * (q.x * q.x + q.y * q.y))\n    );\n}\n\nmat3 scaleQuaternionToMatrix(vec3 s, vec4 q) {\n    \n    return mat3(\n        s.x * (1.0 - 2.0 * (q.y * q.y + q.z * q.z)),\n        s.x * (2.0 * (q.x * q.y + q.w * q.z)),\n        s.x * (2.0 * (q.x * q.z - q.w * q.y)),\n        s.y * (2.0 * (q.x * q.y - q.w * q.z)),\n        s.y * (1.0 - 2.0 * (q.x * q.x + q.z * q.z)),\n        s.y * (2.0 * (q.y * q.z + q.w * q.x)),\n        s.z * (2.0 * (q.x * q.z + q.w * q.y)),\n        s.z * (2.0 * (q.y * q.z - q.w * q.x)),\n        s.z * (1.0 - 2.0 * (q.x * q.x + q.y * q.y))\n    );\n}\n\nvec4 slerp(vec4 q1, vec4 q2, float t) {\n    \n    float cosHalfTheta = dot(q1, q2);\n\n    \n    if (abs(cosHalfTheta) >= 0.999) {\n        return q1;\n    }\n    \n    \n    \n    if (cosHalfTheta < 0.0) {\n        q2 = -q2;\n        cosHalfTheta = -cosHalfTheta;\n    }\n\n    \n    float halfTheta = acos(cosHalfTheta);\n    float sinHalfTheta = sqrt(1.0 - cosHalfTheta * cosHalfTheta);\n\n    \n    float ratioA = sin((1.0 - t) * halfTheta) / sinHalfTheta;\n    float ratioB = sin(t * halfTheta) / sinHalfTheta;\n\n    \n    return q1 * ratioA + q2 * ratioB;\n}\n\nivec3 splatTexCoord(int index) {\n    uint x = uint(index) & SPLAT_TEX_WIDTH_MASK;\n    uint y = (uint(index) >> SPLAT_TEX_WIDTH_BITS) & SPLAT_TEX_HEIGHT_MASK;\n    uint z = uint(index) >> SPLAT_TEX_LAYER_BITS;\n    return ivec3(x, y, z);\n}\n\nivec3 pagedSplatTexCoord(int index) {\n    return ivec3(index & 255, (index >> 8) & 255, index >> 16);\n}\n\nvec4 uintToVec4(uint u32) {\n    uvec4 bytes = uvec4(\n        u32 & 0xFFu,\n        (u32 >> 8u) & 0xFFu,\n        (u32 >> 16u) & 0xFFu,\n        (u32 >> 24u) & 0xFFu\n    );\n    return vec4(bytes) / 255.0;\n}\n\nvec4 floatToVec4(float f) {\n    uint u32 = floatBitsToUint(f);\n    return uintToVec4(u32);\n}\n\nvec3 debugColorHue(uint i) {\n    \n    float hue = fract(float(i) * 0.61803398875);\n    \n    vec3 rgb = clamp(abs(mod(hue*6.0 + vec3(0.0,4.0,2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);\n    return mix(vec3(1.0), rgb, 0.85); \n}", kf = "precision highp float;\nprecision highp int;\n\n#include <splatDefines>\n\nuniform float near;\nuniform float far;\nuniform bool encodeLinear;\nuniform float time;\nuniform bool debugFlag;\nuniform float maxStdDev;\nuniform float minAlpha;\nuniform bool disableFalloff;\nuniform float falloff;\n\nout vec4 fragColor;\n\nin vec4 vRgba;\nin vec2 vSplatUv;\nin vec3 vNdc;\nflat in uint vSplatIndex;\nflat in float adjustedStdDev;\n\n#include <logdepthbuf_pars_fragment>\n\nvoid main() {\n    vec4 rgba = vRgba;\n\n    float z2 = dot(vSplatUv, vSplatUv);\n    if (z2 > (adjustedStdDev * adjustedStdDev)) {\n        discard;\n    }\n\n    if (false) {\n    \n        float a = rgba.a;\n        float shifted = sqrt(z2) - max(0.0, a - 1.0);\n        float exponent = -0.5 * max(1.0, a) * sqr(max(0.0, shifted));\n        float min1a = min(1.0, a);\n        rgba.a = mix(min1a, min1a * exp(exponent), falloff);\n    } else {\n        \n        if (rgba.a <= 1.0) {\n            rgba.a = mix(rgba.a, rgba.a * exp(-0.5 * z2), falloff);\n        } else {\n            float a = exp((rgba.a*rgba.a - 1.0) / 2.718281828459045);\n            float alpha = 1.0 - pow(1.0 - exp(-0.5 * z2), a);\n            rgba.a = mix(1.0, alpha, falloff);\n        }\n    }\n\n    if (rgba.a < minAlpha) {\n        discard;\n    }\n    if (encodeLinear) {\n        rgba.rgb = srgbToLinear(rgba.rgb);\n    }\n\n    #ifdef PREMULTIPLIED_ALPHA\n        fragColor = vec4(rgba.rgb * rgba.a, rgba.a);\n    #else\n        fragColor = rgba;\n    #endif\n\n    #include <logdepthbuf_fragment>\n}", Af = "precision highp float;\nprecision highp int;\nprecision highp usampler2DArray;\n\n#include <splatDefines>\n\nout vec4 vRgba;\nout vec2 vSplatUv;\nout vec3 vNdc;\nflat out uint vSplatIndex;\nflat out float adjustedStdDev;\n\nuniform vec2 renderSize;\nuniform vec4 renderToViewQuat;\nuniform vec3 renderToViewPos;\nuniform mat3 renderToViewBasis;\nuniform float maxStdDev;\nuniform float minPixelRadius;\nuniform float maxPixelRadius;\nuniform bool enableExtSplats;\nuniform bool enableCovSplats;\nuniform float time;\nuniform float deltaTime;\nuniform bool debugFlag;\nuniform float minAlpha;\nuniform bool enable2DGS;\nuniform bool lodInflate;\nuniform float blurAmount;\nuniform float preBlurAmount;\nuniform float focalDistance;\nuniform float apertureAngle;\nuniform float clipXY;\nuniform float focalAdjustment;\n\nuniform usampler2D ordering;\nuniform usampler2DArray extSplats;\nuniform usampler2DArray extSplats2;\n\nbool isPerspectiveMatrix( mat4 m ) {\n    return m[ 2 ][ 3 ] == -1.0;\n}\n\n#include <logdepthbuf_pars_vertex>\n\nvoid main() {\n    \n    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);\n\n    ivec2 orderingCoord = ivec2((gl_InstanceID >> 2) & 4095, gl_InstanceID >> 14);\n    uint splatIndex = texelFetch(ordering, orderingCoord, 0)[gl_InstanceID & 3];\n    if (splatIndex == 0xffffffffu) {\n        \n        return;\n    }\n\n    ivec3 texCoord = splatTexCoord(int(splatIndex));\n    vec3 center, scales, xxyyzz, xyxzyz;\n    vec4 quaternion, rgba;\n    mat3 cov3D;\n    bvec3 zeroScales = bvec3(false);\n\n    if (enableExtSplats) {\n        uvec4 ext1 = texelFetch(extSplats, texCoord, 0);\n        float alpha = unpackSplatExtAlpha(ext1);\n        if ((alpha == 0.0) || (alpha < minAlpha)) {\n            return;\n        }\n        uvec4 ext2 = texelFetch(extSplats2, texCoord, 0);\n\n        if (!enableCovSplats) {\n            unpackSplatExt(ext1, ext2, center, scales, quaternion, rgba);\n            zeroScales = equal(scales, vec3(0.0));\n            if (all(zeroScales)) {\n                return;\n            }\n        } else {\n            unpackSplatExtCov(ext1, ext2, center, rgba, xxyyzz, xyxzyz);\n            if (all(equal(xxyyzz, vec3(0.0))) && all(equal(xyxzyz, vec3(0.0)))) {\n                return;\n            }\n        }\n    } else {\n        uvec4 packedData = texelFetch(extSplats, texCoord, 0);\n        if (!enableCovSplats) {\n            unpackSplatEncoding(packedData, center, scales, quaternion, rgba, vec4(0.0, 1.0, LN_SCALE_MIN, LN_SCALE_MAX));\n            zeroScales = equal(scales, vec3(0.0));\n            if (all(zeroScales)) {\n                return;\n            }\n        } else {\n            unpackSplatCovEncoding(packedData, center, rgba, xxyyzz, xyxzyz, vec4(0.0, 1.0, LN_SCALE_MIN, LN_SCALE_MAX));\n            if (all(equal(xxyyzz, vec3(0.0))) && all(equal(xyxzyz, vec3(0.0)))) {\n                return;\n            }\n        }\n\n        rgba.a *= 2.0;\n        if ((rgba.a == 0.0) || (rgba.a < minAlpha)) {\n            return;\n        }\n    }\n\n    \n    \n    rgba.rgb = max(rgba.rgb, vec3(0.0));\n\n    adjustedStdDev = maxStdDev;\n    if (rgba.a > 1.0) {\n        \n        rgba.a = min(rgba.a * 4.0 - 3.0, 5.0);\n\n        if (lodInflate) {\n            \n            float opacity = exp((rgba.a * rgba.a - 1.0) / 2.718281828459045);\n            float rescale = pow(opacity, 1.0 / 3.0);\n            scales *= rescale;\n            rgba.a = 1.0;\n        }\n\n        \n        adjustedStdDev = maxStdDev + 0.7 * (rgba.a - 1.0);\n    }\n\n    \n    vec3 viewCenter = (!enableCovSplats ? quatVec(renderToViewQuat, center) : (renderToViewBasis * center)) + renderToViewPos;\n\n    \n    if (viewCenter.z >= 0.0) {\n        return;\n    }\n\n    \n    vec4 clipCenter = projectionMatrix * vec4(viewCenter, 1.0);\n\n    \n    if (abs(clipCenter.z) >= clipCenter.w) {\n        return;\n    }\n\n    \n    float clip = clipXY * clipCenter.w;\n    if (abs(clipCenter.x) > clip || abs(clipCenter.y) > clip) {\n        return;\n    }\n\n    vRgba = rgba;\n    vSplatUv = position.xy * adjustedStdDev;\n\n    \n    vSplatIndex = splatIndex;\n\n    if (!enableCovSplats) {\n        \n        vec4 viewQuaternion = quatQuat(renderToViewQuat, quaternion);\n\n        if (enable2DGS && any(zeroScales)) {\n            vec3 offset;\n            if (zeroScales.z) {\n                offset = vec3(vSplatUv.xy * scales.xy, 0.0);\n            } else if (zeroScales.y) {\n                offset = vec3(vSplatUv.x * scales.x, 0.0, vSplatUv.y * scales.z);\n            } else {\n                offset = vec3(0.0, vSplatUv.xy * scales.yz);\n            }\n\n            vec3 viewPos = viewCenter + quatVec(viewQuaternion, offset);\n            gl_Position = projectionMatrix * vec4(viewPos, 1.0);\n            vNdc = gl_Position.xyz / gl_Position.w;\n\n            #include <logdepthbuf_vertex>\n            return;\n        }\n\n        \n        mat3 RS = scaleQuaternionToMatrix(scales, viewQuaternion);\n        cov3D = RS * transpose(RS);\n    } else {\n        cov3D = mat3(\n            xxyyzz.x, xyxzyz.x, xyxzyz.y,\n            xyxzyz.x, xxyyzz.y, xyxzyz.z,\n            xyxzyz.y, xyxzyz.z, xxyyzz.z\n        );\n        cov3D = renderToViewBasis * cov3D * transpose(renderToViewBasis);\n    }\n\n    \n    vec2 scaledRenderSize = renderSize * focalAdjustment;\n    vec2 focal = 0.5 * scaledRenderSize * vec2(projectionMatrix[0][0], projectionMatrix[1][1]);\n\n    mat3 J;\n    if (isOrthographic) {\n        J = mat3(\n            focal.x, 0.0, 0.0,\n            0.0, focal.y, 0.0,\n            0.0, 0.0, 0.0\n        );\n    } else {\n        float invZ = 1.0 / viewCenter.z;\n        vec2 J1 = focal * invZ;\n        vec2 J2 = -(J1 * viewCenter.xy) * invZ;\n        J = mat3(\n            J1.x, 0.0, J2.x,\n            0.0, J1.y, J2.y,\n            0.0, 0.0, 0.0\n        );\n    }\n\n    \n    \n    mat3 cov2D = transpose(J) * cov3D * J;\n    float a = cov2D[0][0];\n    float d = cov2D[1][1];\n    float b = cov2D[0][1];\n\n    \n    a += preBlurAmount;\n    d += preBlurAmount;\n\n    float fullBlurAmount = blurAmount;\n    if ((focalDistance > 0.0) && (apertureAngle > 0.0)) {\n        float focusRadius = maxPixelRadius;\n        if (viewCenter.z < 0.0) {\n            float focusBlur = abs((-viewCenter.z - focalDistance) / viewCenter.z);\n            float apertureRadius = focal.x * tan(0.5 * apertureAngle);\n            focusRadius = focusBlur * apertureRadius;\n        }\n        fullBlurAmount = clamp(sqr(focusRadius), blurAmount, sqr(maxPixelRadius));\n    }\n\n    \n    float detOrig = a * d - b * b;\n    a += fullBlurAmount;\n    d += fullBlurAmount;\n    float det = a * d - b * b;\n\n    \n    float blurAdjust = sqrt(max(0.0, detOrig / det));\n    rgba.a *= blurAdjust;\n    if (rgba.a < minAlpha) {\n        return;\n    }\n    vRgba.a = rgba.a;\n\n    \n    float eigenAvg = 0.5 * (a + d);\n    float halfDiagDiff = 0.5 * (a - d);\n    float eigenDelta = sqrt(sqr(halfDiagDiff) + sqr(b));\n    float eigen1 = eigenAvg + eigenDelta;\n    float eigen2 = max(0.0, det / eigen1);\n\n    vec2 eigenVec1Unnorm = (halfDiagDiff >= 0.0)\n        ? vec2(eigenDelta + halfDiagDiff, b)\n        : vec2(b, eigenDelta - halfDiagDiff);\n    float eigenVec1Len2 = dot(eigenVec1Unnorm, eigenVec1Unnorm);\n    vec2 eigenVec1 = (eigenVec1Len2 > 0.0)\n        ? eigenVec1Unnorm * inversesqrt(eigenVec1Len2) : vec2(1.0, 0.0);\n    vec2 eigenVec2 = vec2(eigenVec1.y, -eigenVec1.x);\n\n    float scale1 = min(maxPixelRadius, adjustedStdDev * sqrt(eigen1));\n    float scale2 = min(maxPixelRadius, adjustedStdDev * sqrt(eigen2));\n    if (scale1 < minPixelRadius && scale2 < minPixelRadius) {\n        return;\n    }\n\n    \n    vec2 pixelOffset = position.x * eigenVec1 * scale1 + position.y * eigenVec2 * scale2;\n    vec2 ndcOffset = (2.0 / scaledRenderSize) * pixelOffset;\n\n    \n    vec3 ndcCenter = clipCenter.xyz / clipCenter.w;\n    vec3 ndc = vec3(ndcCenter.xy + ndcOffset, ndcCenter.z);\n\n    vNdc = ndc;\n    gl_Position = vec4(ndc.xy * clipCenter.w, clipCenter.zw);\n\n    #include <logdepthbuf_vertex>\n}", jf = null;
function Mf() {
	return jf ||= (e.ShaderChunk.splatDefines = Of, {
		splatVertex: Af,
		splatFragment: kf,
		computeVec4Template: Df,
		computeUvec4Vec4Template: Tf,
		computeUvec4x2Vec4Template: Ef,
		computeUvec4Template: wf
	}), jf;
}
//#endregion
//#region src/PackedSplats.ts
var Nf = class t {
	constructor(t = {}) {
		this.maxSplats = 0, this.numSplats = 0, this.packedArray = null, this.maxSh = 3, this.isInitialized = !1, this.target = null, this.source = null, this.needsUpdate = !0, this.extra = {}, this.dyno = new Pf({ packedSplats: this }), this.splatEncoding = {
			...Le,
			...t.splatEncoding
		}, this.dynoRgbMinMaxLnScaleMinMax = new ao({
			key: "rgbMinMaxLnScaleMinMax",
			value: new e.Vector4(),
			update: (e) => (e.set(this.splatEncoding.rgbMin, this.splatEncoding.rgbMax, this.splatEncoding.lnScaleMin, this.splatEncoding.lnScaleMax), e)
		}), this.dynoNumSh = new Ka({
			key: "numSh",
			value: 0,
			update: () => Math.min(this.getNumSh(), this.maxSh)
		}), this.dynoShMax = new to({
			key: "shMax",
			value: new e.Vector3(),
			update: (e) => (e.set(this.splatEncoding.sh1Max, this.splatEncoding.sh2Max, this.splatEncoding.sh3Max), e)
		}), this.initialized = Promise.resolve(this), this.reinitialize(t);
	}
	reinitialize(e) {
		this.isInitialized = !1, this.extra = {}, this.maxSplats = e.maxSplats ?? 0, this.splatEncoding = {
			...Le,
			...e.splatEncoding
		}, this.lod = e.lod, this.nonLod = e.nonLod, e.url || e.fileBytes || e.stream || e.construct ? this.initialized = this.asyncInitialize(e).then(() => (this.isInitialized = !0, this)) : (this.initialize(e), this.isInitialized = !0, this.initialized = Promise.resolve(this));
	}
	initialize(e) {
		this.extra = e.extra ?? {}, this.splatEncoding = e.splatEncoding ? {
			...Le,
			...e.splatEncoding
		} : this.splatEncoding, this.lodSplats = e.lodSplats, e.packedArray ? (this.packedArray = e.packedArray, this.numSplats = e.numSplats ?? this.packedArray.length / 4, this.maxSplats = Math.floor(this.packedArray.length / 4), this.maxSplats = Math.floor(this.maxSplats / D) * D, this.numSplats = Math.min(this.maxSplats, e.numSplats ?? Infinity)) : (this.maxSplats = e.maxSplats ?? 0, this.numSplats = 0);
	}
	async asyncInitialize(e) {
		let { url: t, fileBytes: n, fileType: r, fileName: i, stream: a, streamLength: o, requestHeader: s, withCredentials: c, construct: l, lod: u, nonLod: d, lodAbove: f } = e;
		this.lod = u, this.nonLod = d;
		let p = new Cp();
		if (s && p.setRequestHeader(s), p.setWithCredentials(c ?? !1), (n || t || a) && await p.loadInternalAsync({
			packedSplats: this,
			url: t,
			fileBytes: n,
			fileType: r,
			fileName: i,
			stream: a,
			streamLength: o,
			onProgress: e.onProgress,
			lodAbove: f
		}), l) {
			let e = l(this);
			e instanceof Promise && await e;
		}
	}
	dispose() {
		this.target &&= (this.target.dispose(), this.target.texture.source.data = null, null), this.source &&= (this.source.dispose(), this.source.source.data = null, null), this.packedArray = null;
		for (let t in this.extra) {
			let n = this.extra[t];
			if (n instanceof X) {
				let t = n.value;
				t instanceof e.Texture && (t.dispose(), t.source.data = null);
			}
		}
		this.extra = {}, this.disposeLodSplats();
	}
	prepareFetchSplat() {}
	getNumSplats() {
		return this.numSplats;
	}
	hasRgbDir() {
		return Math.min(this.getNumSh(), this.maxSh) > 0;
	}
	getNumSh() {
		return this.extra.sh1 ? this.extra.sh2 ? this.extra.sh3 ? 3 : 2 : 1 : 0;
	}
	setMaxSh(e) {
		this.maxSh = e;
	}
	fetchSplat({ index: e, viewOrigin: t }) {
		let n = Xr(this.dyno, e);
		if (this.hasRgbDir() && t) {
			let r = ri(n).outputs.center, i = pu(hs(r, t)), { sh1Texture: a, sh2Texture: o, sh3Texture: s } = this.ensureShTextures(), { rgb: c } = Rf({
				coord: ui(e),
				viewDir: i,
				numSh: this.dynoNumSh,
				sh1Texture: a,
				sh2Texture: o,
				sh3Texture: s,
				shMax: this.dynoShMax
			});
			c = Z(c, ri(n).outputs.rgb), n = ii({
				gsplat: n,
				rgb: c
			});
		}
		return n;
	}
	ensureShTextures() {
		if (!this.extra.sh1) return {};
		let t = this.extra.sh1Texture;
		if (!t) {
			let n = this.extra.sh1, { width: r, height: i, depth: a, maxSplats: o } = W(n.length / 2);
			if (n.length < o * 2) {
				let e = new Uint32Array(o * 2);
				e.set(n), this.extra.sh1 = e, n = e;
			}
			let s = new e.DataArrayTexture(n, r, i, a);
			s.format = e.RGIntegerFormat, s.type = e.UnsignedIntType, s.internalFormat = "RG32UI", s.needsUpdate = !0, t = new So({
				value: s,
				key: "sh1"
			}), this.extra.sh1Texture = t;
		}
		if (!this.extra.sh2) return { sh1Texture: t };
		let n = this.extra.sh2Texture;
		if (!n) {
			let t = this.extra.sh2, { width: r, height: i, depth: a, maxSplats: o } = W(t.length / 4);
			if (t.length < o * 4) {
				let e = new Uint32Array(o * 4);
				e.set(t), this.extra.sh2 = e, t = e;
			}
			let s = new e.DataArrayTexture(t, r, i, a);
			s.format = e.RGBAIntegerFormat, s.type = e.UnsignedIntType, s.internalFormat = "RGBA32UI", s.needsUpdate = !0, n = new So({
				value: s,
				key: "sh2"
			}), this.extra.sh2Texture = n;
		}
		if (!this.extra.sh3) return {
			sh1Texture: t,
			sh2Texture: n
		};
		let r = this.extra.sh3Texture;
		if (!r) {
			let t = this.extra.sh3, { width: n, height: i, depth: a, maxSplats: o } = W(t.length / 4);
			if (t.length < o * 4) {
				let e = new Uint32Array(o * 4);
				e.set(t), this.extra.sh3 = e, t = e;
			}
			let s = new e.DataArrayTexture(t, n, i, a);
			s.format = e.RGBAIntegerFormat, s.type = e.UnsignedIntType, s.internalFormat = "RGBA32UI", s.needsUpdate = !0, r = new So({
				value: s,
				key: "sh3"
			}), this.extra.sh3Texture = r;
		}
		return {
			sh1Texture: t,
			sh2Texture: n,
			sh3Texture: r
		};
	}
	ensureSplats(e) {
		let t = e <= this.maxSplats ? this.maxSplats : Math.max(e, 2 * this.maxSplats), n = this.packedArray ? this.packedArray.length / 4 : 0;
		if (!this.packedArray || t > n) {
			this.maxSplats = W(t).maxSplats;
			let e = new Uint32Array(this.maxSplats * 4);
			this.packedArray && e.set(this.packedArray), this.packedArray = e;
		}
		return this.packedArray;
	}
	ensureSplatsSh(e, t) {
		let n, r;
		if (e === 0) return this.ensureSplats(t);
		if (e === 1) n = 2, r = "sh1";
		else if (e === 2) n = 4, r = "sh2";
		else if (e === 3) n = 4, r = "sh3";
		else throw Error(`Invalid level: ${e}`);
		let i = this.extra[r], a = i ? i.length / n : 0, o = t <= a ? a : Math.max(t, 2 * a);
		if (!i || o > a) {
			a = W(o).maxSplats;
			let e = new Uint32Array(a * n);
			i && e.set(i), this.extra[r] = e;
		}
		return this.extra[r];
	}
	getSplat(e) {
		if (!this.packedArray || e >= this.numSplats) throw Error("Invalid index");
		return $t(this.packedArray, e, this.splatEncoding);
	}
	setSplat(e, t, n, r, i, a) {
		Wt(this.ensureSplats(e + 1), e, t.x, t.y, t.z, n.x, n.y, n.z, r.x, r.y, r.z, r.w, i, a.r, a.g, a.b), this.numSplats = Math.max(this.numSplats, e + 1);
	}
	pushSplat(e, t, n, r, i) {
		Wt(this.ensureSplats(this.numSplats + 1), this.numSplats, e.x, e.y, e.z, t.x, t.y, t.z, n.x, n.y, n.z, n.w, r, i.r, i.g, i.b), ++this.numSplats;
	}
	forEachSplat(e) {
		if (this.packedArray && this.numSplats) for (let t = 0; t < this.numSplats; ++t) {
			let n = $t(this.packedArray, t, this.splatEncoding);
			e(t, n.center, n.scales, n.quaternion, n.opacity, n.color);
		}
	}
	ensureGenerate(t) {
		if (this.target && (t ?? 1) <= this.maxSplats) return !1;
		this.target && this.target.dispose();
		let n = W(t ?? 1), { width: r, height: i, depth: a } = n;
		return this.maxSplats = n.maxSplats, this.target = new e.WebGLArrayRenderTarget(r, i, a, {
			depthBuffer: !1,
			stencilBuffer: !1,
			generateMipmaps: !1,
			magFilter: e.NearestFilter,
			minFilter: e.NearestFilter
		}), this.target.texture.format = e.RGBAIntegerFormat, this.target.texture.type = e.UnsignedIntType, this.target.texture.internalFormat = "RGBA32UI", this.target.scissorTest = !0, !0;
	}
	generateMapping(e) {
		let t = 0, n = e.map((e) => {
			let n = t, r = Math.ceil(e / D) * D;
			return t += r, {
				base: n,
				count: e
			};
		});
		return {
			maxSplats: t,
			mapping: n
		};
	}
	getTexture() {
		return this.target ? this.target.texture : this.source || this.packedArray ? this.maybeUpdateSource() : t.getEmptyArray;
	}
	maybeUpdateSource() {
		if (!this.packedArray) throw Error("No packed splats");
		if (this.needsUpdate || !this.source) {
			if (this.needsUpdate = !1, this.source) {
				let { width: e, height: t, depth: n } = this.source.image;
				this.maxSplats !== e * t * n && (this.source.dispose(), this.source = null);
			}
			if (this.source) this.packedArray.buffer !== this.source.image.data.buffer && (this.source.image.data = new Uint8Array(this.packedArray.buffer));
			else {
				let { width: t, height: n, depth: r } = W(this.maxSplats);
				this.source = new e.DataArrayTexture(this.packedArray, t, n, r), this.source.format = e.RGBAIntegerFormat, this.source.type = e.UnsignedIntType, this.source.internalFormat = "RGBA32UI", this.source.needsUpdate = !0;
			}
			this.source.needsUpdate = !0;
		}
		return this.source;
	}
	static {
		this.getEmptyArray = (() => {
			let { width: t, height: n, depth: r, maxSplats: i } = W(1), a = new Uint32Array(i * 4), o = new e.DataArrayTexture(a, t, n, r);
			return o.format = e.RGBAIntegerFormat, o.type = e.UnsignedIntType, o.internalFormat = "RGBA32UI", o.needsUpdate = !0, o;
		})();
	}
	prepareProgramMaterial(e) {
		let n = t.generatorProgram.get(e);
		if (!n) {
			let r = R({ index: "int" }, {}, ({ index: t }, n, { roots: r }) => {
				e.inputs.index = t;
				let i = e.outputs.gsplat, a = Bi(i, this.dynoRgbMinMaxLnScaleMinMax);
				r.push(a);
			});
			t.programTemplate ||= new Fo(Mf().computeUvec4Template), n = new Po({
				graph: r,
				inputs: { index: "_index" },
				outputs: { output: "target" },
				template: t.programTemplate
			}), Object.assign(n.uniforms, {
				targetLayer: { value: 0 },
				targetBase: { value: 0 },
				targetCount: { value: 0 }
			}), t.generatorProgram.set(e, n);
		}
		let r = n.prepareMaterial();
		return t.fullScreenQuad.material = r, {
			program: n,
			material: r
		};
	}
	saveRenderState(e) {
		return {
			target: e.getRenderTarget(),
			xrEnabled: e.xr.enabled,
			autoClear: e.autoClear
		};
	}
	resetRenderState(e, t) {
		e.setRenderTarget(t.target), e.xr.enabled = t.xrEnabled, e.autoClear = t.autoClear;
	}
	generate({ generator: e, base: n, count: r, renderer: i }) {
		if (!this.target) throw Error("Target must be initialized with ensureSplats");
		if (n + r > this.maxSplats) throw Error("Base + count exceeds maxSplats");
		let { program: a, material: o } = this.prepareProgramMaterial(e);
		a.update();
		let s = this.saveRenderState(i), c = Math.ceil((n + r) / D) * D, l = D * O;
		for (o.uniforms.targetBase.value = n, o.uniforms.targetCount.value = r; n < c;) {
			let e = Math.floor(n / l);
			o.uniforms.targetLayer.value = e;
			let r = e * l, a = Math.floor((n - r) / D), s = Math.min(O, Math.ceil((c - r) / D));
			this.target.scissor.set(0, a, D, s - a), i.setRenderTarget(this.target, e), i.xr.enabled = !1, i.autoClear = !1, t.fullScreenQuad.render(i), n += D * (s - a);
		}
		return this.resetRenderState(i, s), { nextBase: c };
	}
	disposeLodSplats() {
		this.lodSplats &&= (this.lodSplats.dispose(), void 0);
	}
	async createLodSplats({ rgbaArray: e, quality: n } = {}) {
		let r = typeof this.lod == "number" ? Math.max(1.1, Math.min(2, this.lod)) : n ? 1.75 : 1.5, i = this.packedArray.slice(), a = e ? (await e.getArray()).slice() : void 0, o = {
			sh1: this.extra.sh1?.slice(),
			sh2: this.extra.sh2?.slice(),
			sh3: this.extra.sh3?.slice()
		}, s = await Gr.withWorker(async (e) => await e.call(n ? "qualityLodPackedSplats" : "tinyLodPackedSplats", {
			numSplats: this.numSplats,
			packedArray: i,
			extra: o,
			lodBase: r,
			rgba: a,
			encoding: this.splatEncoding
		})), c = new t(s);
		this.lodSplats && this.lodSplats.dispose(), this.lodSplats = c, this.nonLod = !0, this.lod = !n || "quality";
	}
	extractSplats(e, n) {
		let r = W(e.length).maxSplats, i = new t({ maxSplats: r });
		for (let t = 0; t < e.length; t++) {
			let r = this.getSplat(e[t]);
			if (n) {
				let n = (e[t] >>> 16) * .61803398875;
				n -= Math.floor(n);
				let i = Math.max(0, Math.min(1, Math.abs(n * 6 - 3) - 1)), a = Math.max(0, Math.min(1, Math.abs(n * 6 + 1) - 1)), o = Math.max(0, Math.min(1, Math.abs(n * 6 - 1) - 1));
				r.color.r *= i, r.color.g *= a, r.color.b *= o;
			}
			i.pushSplat(r.center, r.scales, r.quaternion, r.opacity, r.color);
		}
		return i;
	}
	static {
		this.programTemplate = null;
	}
	static {
		this.generatorProgram = /* @__PURE__ */ new WeakMap();
	}
	static {
		this.fullScreenQuad = new s(new e.RawShaderMaterial({ visible: !1 }));
	}
	static {
		this.emptyUint32x4 = (() => {
			let { width: t, height: n, depth: r, maxSplats: i } = W(1), a = new Uint32Array(i * 4), o = new e.DataArrayTexture(a, t, n, r);
			return o.format = e.RGBAIntegerFormat, o.type = e.UnsignedIntType, o.internalFormat = "RGBA32UI", o.needsUpdate = !0, o;
		})();
	}
	static {
		this.emptyUint32x2 = (() => {
			let { width: t, height: n, depth: r, maxSplats: i } = W(1), a = new Uint32Array(i * 2), o = new e.DataArrayTexture(a, t, n, r);
			return o.format = e.RGIntegerFormat, o.type = e.UnsignedIntType, o.internalFormat = "RG32UI", o.needsUpdate = !0, o;
		})();
	}
}, Pf = class extends X {
	constructor({ packedSplats: t } = {}) {
		super({
			key: "packedSplats",
			type: Kr,
			globals: () => [pi],
			value: {
				textureArray: Nf.getEmptyArray,
				numSplats: 0,
				rgbMinMaxLnScaleMinMax: new e.Vector4(),
				lodOpacity: !1
			},
			update: (e) => {
				let t = this.packedSplats?.splatEncoding ?? Le;
				return e.textureArray = this.packedSplats?.getTexture() ?? Nf.getEmptyArray, e.numSplats = this.packedSplats?.numSplats ?? 0, e.rgbMinMaxLnScaleMinMax.set(t.rgbMin, t.rgbMax, t.lnScaleMin, t.lnScaleMax), e.lodOpacity = t.lodOpacity, e;
			}
		}), this.packedSplats = t;
	}
}, Ff = B("\n  vec3 evaluatePackedSH1(uvec2 packedData, vec3 viewDir, float sh1Max) {\n    // Extract sint7 values packed into 2 x uint32\n    vec3 sh1_0 = vec3(ivec3(\n      int(packedData.x << 25u) >> 25,\n      int(packedData.x << 18u) >> 25,\n      int(packedData.x << 11u) >> 25\n    ));\n    vec3 sh1_1 = vec3(ivec3(\n      int(packedData.x << 4u) >> 25,\n      int((packedData.x >> 3u) | (packedData.y << 29u)) >> 25,\n      int(packedData.y << 22u) >> 25\n    ));\n    vec3 sh1_2 = vec3(ivec3(\n      int(packedData.y << 15u) >> 25,\n      int(packedData.y << 8u) >> 25,\n      int(packedData.y << 1u) >> 25\n    ));\n\n    vec3 rgb = sh1_0 * (-0.4886025 * viewDir.y)\n      + sh1_1 * (0.4886025 * viewDir.z)\n      + sh1_2 * (-0.4886025 * viewDir.x);\n    return rgb * (sh1Max / 63.0);\n  }\n"), If = B("\n  vec3 evaluatePackedSH2(uvec4 packedData, vec3 viewDir, float sh2Max) {\n    // Extract sint8 values packed into 4 x uint32\n    vec3 sh2_0 = vec3(ivec3(\n      int(packedData.x << 24u) >> 24,\n      int(packedData.x << 16u) >> 24,\n      int(packedData.x << 8u) >> 24\n    ));\n    vec3 sh2_1 = vec3(ivec3(\n      int(packedData.x) >> 24,\n      int(packedData.y << 24u) >> 24,\n      int(packedData.y << 16u) >> 24\n    ));\n    vec3 sh2_2 = vec3(ivec3(\n      int(packedData.y << 8u) >> 24,\n      int(packedData.y) >> 24,\n      int(packedData.z << 24u) >> 24\n    ));\n    vec3 sh2_3 = vec3(ivec3(\n      int(packedData.z << 16u) >> 24,\n      int(packedData.z << 8u) >> 24,\n      int(packedData.z) >> 24\n    ));\n    vec3 sh2_4 = vec3(ivec3(\n      int(packedData.w << 24u) >> 24,\n      int(packedData.w << 16u) >> 24,\n      int(packedData.w << 8u) >> 24\n    ));\n\n    vec3 rgb = sh2_0 * (1.0925484 * viewDir.x * viewDir.y)\n      + sh2_1 * (-1.0925484 * viewDir.y * viewDir.z)\n      + sh2_2 * (0.3153915 * (2.0 * viewDir.z * viewDir.z - viewDir.x * viewDir.x - viewDir.y * viewDir.y))\n      + sh2_3 * (-1.0925484 * viewDir.x * viewDir.z)\n      + sh2_4 * (0.5462742 * (viewDir.x * viewDir.x - viewDir.y * viewDir.y));\n    return rgb * (sh2Max / 127.0);\n  }\n"), Lf = B("\n  vec3 evaluatePackedSH3(uvec4 packedData, vec3 viewDir, float sh3Max) {\n    // Extract sint6 values packed into 4 x uint32\n    vec3 sh3_0 = vec3(ivec3(\n      int(packedData.x << 26u) >> 26,\n      int(packedData.x << 20u) >> 26,\n      int(packedData.x << 14u) >> 26\n    ));\n    vec3 sh3_1 = vec3(ivec3(\n      int(packedData.x << 8u) >> 26,\n      int(packedData.x << 2u) >> 26,\n      int((packedData.x >> 4u) | (packedData.y << 28u)) >> 26\n    ));\n    vec3 sh3_2 = vec3(ivec3(\n      int(packedData.y << 22u) >> 26,\n      int(packedData.y << 16u) >> 26,\n      int(packedData.y << 10u) >> 26\n    ));\n    vec3 sh3_3 = vec3(ivec3(\n      int(packedData.y << 4u) >> 26,\n      int((packedData.y >> 2u) | (packedData.z << 30u)) >> 26,\n      int(packedData.z << 24u) >> 26\n    ));\n    vec3 sh3_4 = vec3(ivec3(\n      int(packedData.z << 18u) >> 26,\n      int(packedData.z << 12u) >> 26,\n      int(packedData.z << 6u) >> 26\n    ));\n    vec3 sh3_5 = vec3(ivec3(\n      int(packedData.z) >> 26,\n      int(packedData.w << 26u) >> 26,\n      int(packedData.w << 20u) >> 26\n    ));\n    vec3 sh3_6 = vec3(ivec3(\n      int(packedData.w << 14u) >> 26,\n      int(packedData.w << 8u) >> 26,\n      int(packedData.w << 2u) >> 26\n    ));\n\n    float xx = viewDir.x * viewDir.x;\n    float yy = viewDir.y * viewDir.y;\n    float zz = viewDir.z * viewDir.z;\n    float xy = viewDir.x * viewDir.y;\n    float yz = viewDir.y * viewDir.z;\n    float zx = viewDir.z * viewDir.x;\n\n    vec3 rgb = sh3_0 * (-0.5900436 * viewDir.y * (3.0 * xx - yy))\n      + sh3_1 * (2.8906114 * xy * viewDir.z) +\n      + sh3_2 * (-0.4570458 * viewDir.y * (4.0 * zz - xx - yy))\n      + sh3_3 * (0.3731763 * viewDir.z * (2.0 * zz - 3.0 * xx - 3.0 * yy))\n      + sh3_4 * (-0.4570458 * viewDir.x * (4.0 * zz - xx - yy))\n      + sh3_5 * (1.4453057 * viewDir.z * (xx - yy))\n      + sh3_6 * (-0.5900436 * viewDir.x * (xx - 3.0 * yy));\n    return rgb * (sh3Max / 31.0);\n  }\n");
function Rf({ coord: e, viewDir: t, numSh: n, sh1Texture: r, sh2Texture: i, sh3Texture: a, shMax: o }) {
	return new L({
		inTypes: {
			coord: "ivec3",
			viewDir: "vec3",
			numSh: "int",
			sh1Texture: "usampler2DArray",
			sh2Texture: "usampler2DArray",
			sh3Texture: "usampler2DArray",
			shMax: "vec3"
		},
		outTypes: { rgb: "vec3" },
		inputs: {
			coord: e,
			viewDir: t,
			numSh: n,
			sh1Texture: r,
			sh2Texture: i,
			sh3Texture: a,
			shMax: o
		},
		globals: () => [
			Ff,
			If,
			Lf
		],
		statements: ({ inputs: e, outputs: t }) => {
			let n = ["vec3 rgb = vec3(0.0);"];
			return e.sh1Texture && (n.push(...z(`
          if (${e.numSh} >= 1) {
            vec3 sh1Rgb = evaluatePackedSH1(texelFetch(${e.sh1Texture}, ${e.coord}, 0).rg, ${e.viewDir}, ${e.shMax}.x);
            rgb += sh1Rgb;
          `)), e.sh2Texture && (n.push(...z(`
            if (${e.numSh} >= 2) {
              vec3 sh2Rgb = evaluatePackedSH2(texelFetch(${e.sh2Texture}, ${e.coord}, 0), ${e.viewDir}, ${e.shMax}.y);
              rgb += sh2Rgb;
            `)), e.sh3Texture && n.push(...z(`
              if (${e.numSh} >= 3) {
                vec3 sh3Rgb = evaluatePackedSH3(texelFetch(${e.sh3Texture}, ${e.coord}, 0), ${e.viewDir}, ${e.shMax}.z);
                rgb += sh3Rgb;
              }
            `)), n.push("}")), n.push("}")), n.push(`${t.rgb} = rgb;`), n;
		}
	}).outputs;
}
//#endregion
//#region src/PagedSplatsFetcher.ts
var zf = class {
	constructor(e) {
		this.fileBytes = e;
	}
	async fetchRange(e, t, n) {
		if (t < 0 || t > 0 && t + n > this.fileBytes.length) throw Error(`Invalid chunk offset or bytes: ${t} + ${n} > ${this.fileBytes.length}`);
		return this.fileBytes.slice(t, t + n);
	}
	async fetchChunkFile(e, t) {
		throw Error("Chunked RAD file not supported with fileBytes");
	}
	async fetchChunkById(e, t) {
		throw Error("Chunked RAD file not supported with fileBytes");
	}
}, Bf = class {
	constructor(e, t, n) {
		this.rootUrl = e, this.requestHeader = t, this.withCredentials = n;
	}
	async fetchRange(e, t, n) {
		return await this.fetchRangeImpl({
			url: this.rootUrl,
			requestHeader: this.requestHeader,
			withCredentials: this.withCredentials,
			signal: e,
			offset: t,
			bytes: n
		});
	}
	async fetchChunkFile(e, t) {
		let n = new URL(this.rootUrl, globalThis.location.href).toString(), r = new URL(t, n).toString();
		return await this.fetchRangeImpl({
			url: r,
			requestHeader: this.requestHeader,
			withCredentials: this.withCredentials,
			signal: e
		});
	}
	async fetchChunkById(e, t) {
		let n = this.rootUrl.replace(/-lod-0\./, `-lod-${t}.`);
		return await this.fetchRangeImpl({
			url: n,
			requestHeader: this.requestHeader,
			withCredentials: this.withCredentials,
			signal: e
		});
	}
	async fetchRangeImpl({ url: e, requestHeader: t, withCredentials: n, offset: r, bytes: i, signal: a }) {
		let o = new Request(e, {
			headers: t ? new Headers(t) : void 0,
			credentials: n ? "include" : "same-origin",
			signal: a
		});
		r !== void 0 && i !== void 0 && o.headers.set("Range", `bytes=${r}-${r + i - 1}`);
		let s = await fetch(o);
		if (!s.ok || !s.body) throw Error(`Failed to fetch "${e}": ${s.status} ${s.statusText}`);
		return new Uint8Array(await s.arrayBuffer());
	}
}, Vf = class t {
	constructor(n) {
		this.abortController = new AbortController(), this.pager = n.pager, this.numSh = 0, this.maxSh = n.maxSh ?? 3, this.numSplats = 0, this.dynoNumSplats = new Ka({ value: 0 }), this.dynoIndices = new yo({ value: t.emptyIndicesTexture }), this.rgbMinMaxLnScaleMinMax = new ao({ value: new e.Vector4(0, 1, -12, 9) }), this.lodOpacity = new Wa({ value: !1 }), this.dynoNumSh = new Ka({ value: 0 }), this.shMax = new to({ value: new e.Vector3() });
		let r = n.fileType;
		if (n.fileBytes) r ??= wp(n.fileBytes), this.fetchSource = new zf(n.fileBytes);
		else if (n.fetchSource) this.fetchSource = n.fetchSource;
		else if (n.rootUrl) r ??= Ep(n.rootUrl), this.fetchSource = new Bf(n.rootUrl, n.requestHeader, n.withCredentials);
		else throw Error("No url, fileBytes or fetchSource provided");
		if (!r) throw Error("Unable to determine file type");
		this.fileType = r, this.fileType === Ie.RAD && (this.radMetaPromise = this.getRadMeta());
	}
	dispose() {
		this.dynoIndices.value !== t.emptyIndicesTexture && (this.dynoIndices.value.dispose(), this.dynoIndices.value = t.emptyIndicesTexture), this.abortController.abort();
	}
	setMaxSh(e) {
		this.maxSh = e;
	}
	getRadMeta() {
		return this.radMetaPromise ? this.radMetaPromise : (this.radMetaPromise = (async () => {
			await zr;
			for (let e of [
				65536,
				262144,
				1048576
			]) {
				let t = await this.fetchSource.fetchRange(this.abortController.signal, 0, e), n = Gn(t);
				if (n) return n;
				if (t.length < e) break;
			}
			throw Error("Failed to decode RAD header");
		})().then((e) => e), this.radMetaPromise.catch((e) => {
			e.name !== "AbortError" && console.error(e);
		}), this.radMetaPromise);
	}
	async fetchDecodeChunk(e) {
		let t;
		if (this.fileType === Ie.RAD) {
			let { meta: n, chunksStart: r } = await this.getRadMeta();
			if (e < 0 || e >= n.chunks.length) throw Error(`Chunk index out of range: ${e} (max: ${n.chunks.length - 1})`);
			let { offset: i, bytes: a, filename: o } = n.chunks[e];
			o ? t = await this.fetchSource.fetchChunkFile(this.abortController.signal, o) : (i += r, t = await this.fetchSource.fetchRange(this.abortController.signal, i, a));
		} else t = await this.fetchSource.fetchChunkById(this.abortController.signal, e);
		return await Gr.withWorker(async (e) => {
			if (!this.pager) throw Error("PagedSplats.pager not set");
			if (!this.pager.extSplats) {
				let n = await e.call("loadPackedSplats", {
					fileBytes: t,
					fileType: this.fileType,
					sh1Codes: this.sh1Codes?.slice(),
					sh2Codes: this.sh2Codes?.slice(),
					sh3Codes: this.sh3Codes?.slice()
				});
				if (!("lodSplats" in n)) throw Error("Loaded chunk does not contain LoD splats");
				let r = n.lodSplats;
				return this.splatEncoding || (this.splatEncoding = r.splatEncoding, this.numSh = r.extra.sh3 ? 3 : r.extra.sh2 ? 2 : +!!r.extra.sh1, this.rgbMinMaxLnScaleMinMax.value.set(this.splatEncoding.rgbMin, this.splatEncoding.rgbMax, this.splatEncoding.lnScaleMin, this.splatEncoding.lnScaleMax), this.lodOpacity.value = this.splatEncoding.lodOpacity, this.shMax.value.set(this.splatEncoding.sh1Max, this.splatEncoding.sh2Max, this.splatEncoding.sh3Max)), this.sh1Codes = r.extra.sh1Codes ?? this.sh1Codes, this.sh2Codes = r.extra.sh2Codes ?? this.sh2Codes, this.sh3Codes = r.extra.sh3Codes ?? this.sh3Codes, r;
			}
			let n = this.sh3Codes, r = await e.call("loadExtSplats", {
				fileBytes: t,
				fileType: this.fileType,
				sh1Codes: this.sh1Codes?.slice(),
				sh2Codes: this.sh2Codes?.slice(),
				sh3Codes: n ? [n[0].slice(), n[1].slice()] : void 0
			});
			if (!("lodSplats" in r)) throw Error("Loaded chunk does not contain LoD splats");
			let i = r.lodSplats;
			return this.splatEncoding || (this.splatEncoding = Le, this.numSh = i.extra.sh3a && i.extra.sh3b ? 3 : i.extra.sh2 ? 2 : +!!i.extra.sh1), this.sh1Codes = i.extra.sh1Codes ?? this.sh1Codes, this.sh2Codes = i.extra.sh2Codes ?? this.sh2Codes, this.sh3Codes = i.extra.sh3Codes ?? this.sh3Codes, i;
		});
	}
	clear() {
		this.numSplats = 0, this.dynoNumSplats.value = 0;
	}
	update(n, r) {
		if (!this.pager) throw Error("PagedSplats.pager not set");
		let i = this.pager.renderer;
		this.numSplats = n, this.dynoNumSplats.value = this.numSplats;
		let a = Math.ceil(n / 16384), o = this.dynoIndices.value === t.emptyIndicesTexture ? void 0 : this.dynoIndices.value;
		if (o && a > o.image.height && (o.dispose(), o = void 0), !o) o = new e.DataTexture(r, 4096, a, e.RGBAIntegerFormat, e.UnsignedIntType), o.internalFormat = "RGBA32UI", o.needsUpdate = !0, i.initTexture(o), this.dynoIndices.value = o;
		else {
			let e = o.image.data;
			e.set(r.subarray(0, n)), Vn(i, o, 4096, a, e);
		}
	}
	prepareFetchSplat() {}
	getNumSplats() {
		return this.numSplats;
	}
	hasRgbDir() {
		return this.pager ? Math.min(this.numSh, this.maxSh, this.pager.maxSh) > 0 : !1;
	}
	getNumSh() {
		return this.numSh;
	}
	fetchSplat({ index: e, viewOrigin: t }) {
		if (!this.pager) throw Error("PagedSplats.pager not set");
		let n = this.pager.readIndex.apply({
			index: e,
			numSplats: this.dynoNumSplats,
			indices: this.dynoIndices
		}).index;
		return this.pager.extSplats ? this.hasRgbDir() && t ? (this.dynoNumSh.value = Math.min(this.numSh, this.maxSh, this.pager.maxSh), this.pager.readSplatExtDir.apply({
			index: n,
			viewOrigin: t,
			numSh: this.dynoNumSh
		}).gsplat) : this.pager.readSplatExt.apply({ index: n }).gsplat : this.hasRgbDir() && t ? (this.dynoNumSh.value = Math.min(this.numSh, this.maxSh, this.pager.maxSh), this.pager.readSplatDir.apply({
			index: n,
			rgbMinMaxLnScaleMinMax: this.rgbMinMaxLnScaleMinMax,
			lodOpacity: this.lodOpacity,
			viewOrigin: t,
			numSh: this.dynoNumSh,
			shMax: this.shMax
		}).gsplat) : this.pager.readSplat.apply({
			index: n,
			rgbMinMaxLnScaleMinMax: this.rgbMinMaxLnScaleMinMax,
			lodOpacity: this.lodOpacity
		}).gsplat;
	}
	forEachSplat(e) {
		if (!this.pager || !this.numSplats) return;
		let t = this.pager.extSplats, n = this.dynoIndices.value.image.data, r = this.pager.packedTexture.value.image.data, i = [r, this.pager.extTexture.value.image.data];
		for (let a = 0; a < this.numSplats; ++a) {
			let o = n[a], s = t ? Ut(i, o) : $t(r, o, this.splatEncoding);
			e(a, s.center, s.scales, s.quaternion, s.opacity, s.color);
		}
	}
	static {
		this.emptyIndicesTexture = (() => {
			let t = /* @__PURE__ */ new Uint32Array(16384), n = new e.DataTexture(t, 4096, 1);
			return n.format = e.RGBAIntegerFormat, n.type = e.UnsignedIntType, n.internalFormat = "RGBA32UI", n.needsUpdate = !0, n;
		})();
	}
}, Hf = class t {
	constructor({ renderer: e } = {}) {
		this.renderer = e, this.capacity = 0, this.count = 0;
	}
	dispose() {
		this.target &&= (this.target.dispose(), void 0);
	}
	static ensureBuffer(e, t) {
		let n = Math.ceil(Math.max(1, e) / D) * D * 4;
		if (t.byteLength >= n) return t;
		let r = new ArrayBuffer(n);
		if (t instanceof ArrayBuffer) return r;
		let i = t.constructor;
		return new i(r);
	}
	ensureBuffer(e, n) {
		return t.ensureBuffer(e, n);
	}
	ensureCapacity(t) {
		let { width: n, height: r, depth: i, maxSplats: a } = W(t);
		(!this.target || a > this.capacity) && (this.dispose(), this.capacity = a, this.target = new e.WebGLArrayRenderTarget(n, r, i, {
			depthBuffer: !1,
			stencilBuffer: !1,
			generateMipmaps: !1,
			magFilter: e.NearestFilter,
			minFilter: e.NearestFilter
		}), this.target.texture.format = e.RGBAFormat, this.target.texture.type = e.UnsignedByteType, this.target.texture.internalFormat = "RGBA8", this.target.scissorTest = !0);
	}
	prepareProgramMaterial(e) {
		let n = t.readbackProgram.get(e);
		if (!n) {
			let r = R({ index: "int" }, { rgba8: "vec4" }, ({ index: t }) => (e.inputs.index = t, { rgba8: new $i({ rgba8: e.outputs.rgba8 }) }));
			t.programTemplate ||= new Fo(Mf().computeVec4Template), n = new Po({
				graph: r,
				inputs: { index: "_index" },
				outputs: { rgba8: "target" },
				template: t.programTemplate
			}), Object.assign(n.uniforms, {
				targetLayer: { value: 0 },
				targetBase: { value: 0 },
				targetCount: { value: 0 }
			}), t.readbackProgram.set(e, n);
		}
		let r = n.prepareMaterial();
		return t.fullScreenQuad.material = r, {
			program: n,
			material: r
		};
	}
	saveRenderState(e) {
		return {
			target: e.getRenderTarget(),
			xrEnabled: e.xr.enabled,
			autoClear: e.autoClear
		};
	}
	resetRenderState(e, t) {
		e.setRenderTarget(t.target), e.xr.enabled = t.xrEnabled, e.autoClear = t.autoClear;
	}
	process({ count: e, material: n }) {
		let r = this.renderer;
		if (!r) throw Error("No renderer");
		if (!this.target) throw Error("No target");
		let i = D * O;
		n.uniforms.targetBase.value = 0, n.uniforms.targetCount.value = e;
		let a = 0;
		for (; a < e;) {
			let o = Math.floor(a / i), s = o * i, c = Math.min(O, Math.ceil((e - s) / D));
			n.uniforms.targetLayer.value = o, this.target.scissor.set(0, 0, D, c), r.setRenderTarget(this.target, o), r.xr.enabled = !1, r.autoClear = !1, t.fullScreenQuad.render(r), a += D * c;
		}
		this.count = e;
	}
	async read({ readback: e }) {
		let t = this.renderer;
		if (!t) throw Error("No renderer");
		if (!this.target) throw Error("No target");
		let n = Math.ceil(this.count / D) * D;
		if (e.byteLength < n * 4) throw Error(`Readback buffer too small: ${e.byteLength} < ${n * 4}`);
		let r = new Uint8Array(e instanceof ArrayBuffer ? e : e.buffer), i = D * O, a = 0, o = [];
		for (; a < this.count;) {
			let e = Math.floor(a / i), n = e * i, s = Math.min(O, Math.ceil((this.count - n) / D));
			t.setRenderTarget(this.target, e);
			let c = D * s * 4, l = r.subarray(n * 4, n * 4 + c), u = t?.readRenderTargetPixelsAsync(this.target, 0, 0, D, s, l);
			o.push(u), a += D * s;
		}
		return Promise.all(o).then(() => e);
	}
	render({ reader: e, count: t, renderer: n }) {
		if (this.renderer = n || this.renderer, !this.renderer) throw Error("No renderer");
		this.ensureCapacity(t);
		let { program: r, material: i } = this.prepareProgramMaterial(e);
		r.update();
		let a = this.saveRenderState(this.renderer);
		this.process({
			count: t,
			material: i
		}), this.resetRenderState(this.renderer, a);
	}
	async readback({ readback: e }) {
		if (!this.renderer) throw Error("No renderer");
		let t = this.saveRenderState(this.renderer), n = this.read({ readback: e });
		return this.resetRenderState(this.renderer, t), n;
	}
	async renderReadback({ reader: e, count: t, renderer: n, readback: r }) {
		if (this.renderer = n || this.renderer, !this.renderer) throw Error("No renderer");
		this.ensureCapacity(t);
		let { program: i, material: a } = this.prepareProgramMaterial(e);
		i.update();
		let o = this.saveRenderState(this.renderer);
		this.process({
			count: t,
			material: a
		});
		let s = this.read({ readback: r });
		return this.resetRenderState(this.renderer, o), s;
	}
	getTexture() {
		return this.target?.texture;
	}
	static {
		this.programTemplate = null;
	}
	static {
		this.readbackProgram = /* @__PURE__ */ new WeakMap();
	}
	static {
		this.fullScreenQuad = new s(new e.RawShaderMaterial({ visible: !1 }));
	}
}, Uf = class t {
	constructor(e = {}) {
		if (this.capacity = 0, this.count = 0, this.array = null, this.readback = null, this.source = null, this.needsUpdate = !0, this.dyno = new X({
			key: "rgbaArray",
			type: Wf,
			globals: () => [Gf],
			value: {
				texture: t.getEmpty(),
				count: 0
			},
			update: (e) => (e.texture = this.getTexture(), e.count = this.count, e)
		}), e.array) {
			this.array = e.array;
			let t = Math.floor(this.array.length / 4);
			this.capacity = Math.ceil(t / D) * D, this.capacity > t && (this.array = new Uint8Array(this.capacity * 4), this.array.set(e.array)), this.count = Math.min(t, e.count ?? Infinity);
		} else this.capacity = e.capacity ?? 0, this.count = 0;
	}
	dispose() {
		this.readback &&= (this.readback.dispose(), null), this.source &&= (this.source.dispose(), null);
	}
	ensureCapacity(e) {
		if (!this.array || e > (this.array?.length ?? 0) / 4) {
			this.capacity = W(e).maxSplats;
			let t = new Uint8Array(this.capacity * 4);
			this.array && t.set(this.array), this.array = t;
		}
		return this.array;
	}
	getTexture() {
		let e = this.readback?.getTexture();
		return (this.source || this.array) && (e = this.maybeUpdateSource()), e ?? t.getEmpty();
	}
	maybeUpdateSource() {
		if (!this.array) throw Error("No array");
		if (this.needsUpdate || !this.source) {
			if (this.needsUpdate = !1, this.source) {
				let { width: e, height: t, depth: n } = this.source.image;
				this.capacity !== e * t * n && (this.source.dispose(), this.source = null);
			}
			if (this.source) this.array.buffer !== this.source.image.data.buffer && (this.source.image.data = new Uint8Array(this.array.buffer));
			else {
				let { width: t, height: n, depth: r } = W(this.capacity);
				this.source = new e.DataArrayTexture(this.array, t, n, r), this.source.format = e.RGBAFormat, this.source.type = e.UnsignedByteType, this.source.internalFormat = "RGBA8", this.source.needsUpdate = !0;
			}
			this.source.needsUpdate = !0;
		}
		return this.source;
	}
	render({ reader: e, count: t, renderer: n }) {
		this.readback ||= new Hf({ renderer: n }), this.readback.render({
			reader: e,
			count: t,
			renderer: n
		}), this.capacity = this.readback.capacity, this.count = this.readback.count;
	}
	fromPackedSplats({ packedSplats: e, base: n, count: r, renderer: i }) {
		let { dynoSplats: a, dynoBase: o, dynoCount: s, reader: c } = t.makeDynos();
		return a.packedSplats = e, o.value = n, s.value = r, this.render({
			reader: c,
			count: r,
			renderer: i
		}), this;
	}
	async read() {
		if (!this.readback) throw Error("No readback");
		return (!this.array || this.array.length < this.count * 4) && (this.array = new Uint8Array(this.capacity * 4)), (await this.readback.readback({ readback: this.array })).subarray(0, this.count * 4);
	}
	async getArray() {
		if (this.readback) return await this.read();
		if (this.array) return this.array;
		throw Error("No array");
	}
	static {
		this.emptySource = null;
	}
	static getEmpty() {
		if (!t.emptySource) {
			let n = /* @__PURE__ */ new Uint8Array(4);
			t.emptySource = new e.DataArrayTexture(n, 1, 1, 1), t.emptySource.format = e.RGBAFormat, t.emptySource.type = e.UnsignedByteType, t.emptySource.internalFormat = "RGBA8", t.emptySource.needsUpdate = !0;
		}
		return t.emptySource;
	}
	static {
		this.dynos = null;
	}
	static makeDynos() {
		if (!t.dynos) {
			let e = new Pf(), n = new Ka({ value: 0 }), r = new Ka({ value: 0 }), i = R({ index: "int" }, { rgba8: "vec4" }, ({ index: t }) => {
				if (!t) throw Error("index is undefined");
				return t = Z(t, n), { rgba8: ri(Zr(e, t, n, r)).outputs.rgba };
			});
			t.dynos = {
				dynoSplats: e,
				dynoBase: n,
				dynoCount: r,
				reader: i
			};
		}
		return t.dynos;
	}
}, Wf = { type: "RgbaArray" }, Gf = B("\n  struct RgbaArray {\n    sampler2DArray texture;\n    int count;\n  };\n");
function Kf(e, t) {
	return new L({
		inTypes: {
			rgba: Wf,
			index: "int"
		},
		outTypes: { rgba: "vec4" },
		inputs: {
			rgba: e,
			index: t
		},
		globals: () => [Gf],
		statements: ({ inputs: e, outputs: t }) => z(`
        if ((${e.index} >= 0) && (${e.index} < ${e.rgba}.count)) {
          ${t.rgba} = texelFetch(${e.rgba}.texture, splatTexCoord(${e.index}), 0);
        } else {
          ${t.rgba} = vec4(0.0, 0.0, 0.0, 0.0);
        }
      `)
	}).outputs.rgba;
}
//#endregion
//#region src/SplatEdit.ts
var qf = /* @__PURE__ */ function(e) {
	return e.ALL = "all", e.PLANE = "plane", e.SPHERE = "sphere", e.BOX = "box", e.ELLIPSOID = "ellipsoid", e.CYLINDER = "cylinder", e.CAPSULE = "capsule", e.INFINITE_CONE = "infinite_cone", e;
}({});
function Jf(e) {
	switch (e) {
		case "all": return 0;
		case "plane": return 1;
		case "sphere": return 2;
		case "box": return 3;
		case "ellipsoid": return 4;
		case "cylinder": return 5;
		case "capsule": return 6;
		case "infinite_cone": return 7;
		default: throw Error(`Unknown SDF type: ${e}`);
	}
}
var Yf = /* @__PURE__ */ function(e) {
	return e.MULTIPLY = "multiply", e.SET_RGB = "set_rgb", e.ADD_RGBA = "add_rgba", e;
}({});
function Xf(e) {
	switch (e) {
		case "multiply": return 0;
		case "set_rgb": return 1;
		case "add_rgba": return 2;
		default: throw Error(`Unknown blend mode: ${e}`);
	}
}
var Zf = class extends e.Object3D {
	constructor(t = {}) {
		super(), this.isSplatEditSdf = !0;
		let { type: n, invert: r, opacity: i, color: a, displace: o, radius: s } = t;
		this.type = n ?? "sphere", this.invert = r ?? !1, this.opacity = i ?? 1, this.color = a ?? new e.Color(1, 1, 1), this.displace = o ?? new e.Vector3(0, 0, 0), this.radius = s ?? 0;
	}
};
function Qf(e) {
	return e.isSplatEditSdf;
}
var $f = class t extends e.Object3D {
	static {
		this.nextOrdering = 1;
	}
	constructor(e = {}) {
		let { name: n, rgbaBlendMode: r = "multiply", sdfSmooth: i = 0, softEdge: a = 0, invert: o = !1, sdfs: s = null } = e;
		super(), this.isSplatEdit = !0, this.rgbaBlendMode = r, this.sdfSmooth = i, this.softEdge = a, this.invert = o, this.sdfs = s, this.ordering = t.nextOrdering++, this.name = n ?? `Edit ${this.ordering}`;
	}
	addSdf(e) {
		this.sdfs ??= [], this.sdfs.includes(e) || this.sdfs.push(e);
	}
	removeSdf(e) {
		this.sdfs != null && (this.sdfs = this.sdfs.filter((t) => t !== e));
	}
};
function ep(e) {
	return e.isSplatEdit;
}
var tp = class {
	constructor({ maxSdfs: e, maxEdits: t }) {
		this.maxSdfs = Math.max(16, e ?? 0), this.numSdfs = 0, this.sdfData = new Uint32Array(this.maxSdfs * 8 * 4), this.sdfFloatData = new Float32Array(this.sdfData.buffer), this.sdfTexture = this.newSdfTexture(this.sdfData, this.maxSdfs), this.dynoSdfArray = new X({
			key: "sdfArray",
			type: np,
			globals: () => [rp],
			value: {
				numSdfs: 0,
				sdfTexture: this.sdfTexture
			},
			update: (e) => (e.numSdfs = this.numSdfs, e.sdfTexture = this.sdfTexture, e)
		}), this.maxEdits = Math.max(16, t ?? 0), this.numEdits = 0, this.editData = new Uint32Array(this.maxEdits * 4), this.editFloatData = new Float32Array(this.editData.buffer), this.dynoNumEdits = new Ka({ value: 0 }), this.dynoEdits = this.newEdits(this.editData, this.maxEdits);
	}
	newSdfTexture(t, n) {
		let r = new e.DataTexture(t, 8, n, e.RGBAIntegerFormat, e.UnsignedIntType);
		return r.internalFormat = "RGBA32UI", r.needsUpdate = !0, r;
	}
	newEdits(e, t) {
		return new X({
			key: "edits",
			type: "uvec4",
			count: t,
			globals: () => [ip],
			value: e
		});
	}
	ensureCapacity({ maxSdfs: e, maxEdits: t }) {
		let n = !1;
		return e > this.sdfTexture.image.height && (this.sdfTexture.dispose(), this.maxSdfs = Math.max(this.maxSdfs * 2, e), this.sdfData = new Uint32Array(this.maxSdfs * 8 * 4), this.sdfFloatData = new Float32Array(this.sdfData.buffer), this.sdfTexture = this.newSdfTexture(this.sdfData, this.maxSdfs)), t > (this.dynoEdits.count ?? 0) && (this.maxEdits = Math.max(this.maxEdits * 2, t), this.editData = new Uint32Array(this.maxEdits * 4), this.editFloatData = new Float32Array(this.editData.buffer), this.dynoEdits = this.newEdits(this.editData, this.maxEdits), n = !0), n;
	}
	updateEditData(e, t) {
		let n = this.editData[e] !== t;
		return this.editData[e] = t, n;
	}
	updateEditFloatData(e, t) {
		sp[0] = t;
		let n = this.editFloatData[e] !== sp[0];
		return n && (this.editFloatData[e] = sp[0]), n;
	}
	encodeEdit(e, { sdfFirst: t, sdfCount: n, invert: r, rgbaBlendMode: i, softEdge: a, sdfSmooth: o }) {
		let s = e * 4, c = !1;
		return c = this.updateEditData(s + 0, i | (r ? 256 : 0)) || c, c = this.updateEditData(s + 1, t | n << 16) || c, c = this.updateEditFloatData(s + 2, a) || c, c = this.updateEditFloatData(s + 3, o) || c, c;
	}
	updateSdfData(e, t) {
		let n = this.sdfData[e] !== t;
		return this.sdfData[e] = t, n;
	}
	updateSdfFloatData(e, t) {
		sp[0] = t;
		let n = this.sdfFloatData[e] !== sp[0];
		return n && (this.sdfFloatData[e] = sp[0]), n;
	}
	encodeSdf(e, { sdfType: t, invert: n, center: r, quaternion: i, scale: a, sizes: o }, s) {
		let c = e * 32, l = t | (n ? 256 : 0), u = !1;
		u = this.updateSdfFloatData(c + 0, r?.x ?? 0) || u, u = this.updateSdfFloatData(c + 1, r?.y ?? 0) || u, u = this.updateSdfFloatData(c + 2, r?.z ?? 0) || u, u = this.updateSdfData(c + 3, l) || u, u = this.updateSdfFloatData(c + 4, i?.x ?? 0) || u, u = this.updateSdfFloatData(c + 5, i?.y ?? 0) || u, u = this.updateSdfFloatData(c + 6, i?.z ?? 0) || u, u = this.updateSdfFloatData(c + 7, i?.w ?? 0) || u, u = this.updateSdfFloatData(c + 8, a?.x ?? 0) || u, u = this.updateSdfFloatData(c + 9, a?.y ?? 0) || u, u = this.updateSdfFloatData(c + 10, a?.z ?? 0) || u, u = this.updateSdfData(c + 11, 0) || u, u = this.updateSdfFloatData(c + 12, o?.x ?? 0) || u, u = this.updateSdfFloatData(c + 13, o?.y ?? 0) || u, u = this.updateSdfFloatData(c + 14, o?.z ?? 0) || u, u = this.updateSdfFloatData(c + 15, o?.w ?? 0) || u;
		let d = Math.min(4, s.length);
		for (let e = 0; e < d; ++e) {
			let t = c + 16 + e * 4;
			u = this.updateSdfFloatData(t + 0, s[e].x) || u, u = this.updateSdfFloatData(t + 1, s[e].y) || u, u = this.updateSdfFloatData(t + 2, s[e].z) || u, u = this.updateSdfFloatData(t + 3, s[e].w) || u;
		}
		return u;
	}
	update(t) {
		let n = t.reduce((e, { sdfs: t }) => e + t.length, 0), r = this.ensureCapacity({
			maxEdits: t.length,
			maxSdfs: n
		}), i = [new e.Vector4(), new e.Vector4()], a = new e.Vector3(), o = new e.Quaternion(), s = new e.Vector3(), c = new e.Vector4(), l = 0, u = r;
		t.length !== this.dynoNumEdits.value && (this.dynoNumEdits.value = t.length, this.numEdits = t.length, u = !0);
		for (let [e, { edit: n, sdfs: r }] of t.entries()) {
			u = this.encodeEdit(e, {
				sdfFirst: l,
				sdfCount: r.length,
				invert: n.invert,
				rgbaBlendMode: Xf(n.rgbaBlendMode),
				softEdge: n.softEdge,
				sdfSmooth: n.sdfSmooth
			}) || u;
			let t = !1;
			for (let e of r) c.set(e.scale.x, e.scale.y, e.scale.z, e.radius), e.scale.setScalar(1), e.updateMatrixWorld(), e.matrixWorld.clone().invert().decompose(a, o, s), e.scale.set(c.x, c.y, c.z), e.updateMatrixWorld(), i[0].set(e.color.r, e.color.g, e.color.b, e.opacity), i[1].set(e.displace.x, e.displace.y, e.displace.z, 1), t = this.encodeSdf(l, {
				sdfType: Jf(e.type),
				invert: e.invert,
				center: a,
				quaternion: o,
				scale: s,
				sizes: c
			}, i) || t, l += 1;
			this.numSdfs = l, t && (this.sdfTexture.needsUpdate = !0), u ||= t;
		}
		return {
			updated: u,
			dynoUpdated: r
		};
	}
	modify(e) {
		return ap(e, this.dynoSdfArray, this.dynoNumEdits, this.dynoEdits);
	}
	modifyCov(e) {
		return op(e, this.dynoSdfArray, this.dynoNumEdits, this.dynoEdits);
	}
}, np = { type: "SdfArray" }, rp = B("\n  struct SdfArray {\n    int numSdfs;\n    usampler2D sdfTexture;\n  };\n\n  void unpackSdfArray(\n    usampler2D sdfTexture, int sdfIndex, out uint flags,\n    out vec3 center, out vec4 quaternion, out vec3 scale, out vec4 sizes,\n    int numValues, out vec4 values[4]\n  ) {\n    uvec4 temp = texelFetch(sdfTexture, ivec2(0, sdfIndex), 0);\n    flags = temp.w;\n    center = vec3(uintBitsToFloat(temp.x), uintBitsToFloat(temp.y), uintBitsToFloat(temp.z));\n\n    temp = texelFetch(sdfTexture, ivec2(1, sdfIndex), 0);\n    quaternion = vec4(uintBitsToFloat(temp.x), uintBitsToFloat(temp.y), uintBitsToFloat(temp.z), uintBitsToFloat(temp.w));\n\n    temp = texelFetch(sdfTexture, ivec2(2, sdfIndex), 0);\n    scale = vec3(uintBitsToFloat(temp.x), uintBitsToFloat(temp.y), uintBitsToFloat(temp.z));\n\n    temp = texelFetch(sdfTexture, ivec2(3, sdfIndex), 0);\n    sizes = vec4(uintBitsToFloat(temp.x), uintBitsToFloat(temp.y), uintBitsToFloat(temp.z), uintBitsToFloat(temp.w));\n\n    for (int i = 0; i < numValues; ++i) {\n      temp = texelFetch(sdfTexture, ivec2(4 + i, sdfIndex), 0);\n      values[i] = vec4(uintBitsToFloat(temp.x), uintBitsToFloat(temp.y), uintBitsToFloat(temp.z), uintBitsToFloat(temp.w));\n    }\n  }\n\n  const uint SDF_FLAG_TYPE = 0xFFu;\n  const uint SDF_FLAG_INVERT = 1u << 8u;\n\n  const uint SDF_TYPE_ALL = 0u;\n  const uint SDF_TYPE_PLANE = 1u;\n  const uint SDF_TYPE_SPHERE = 2u;\n  const uint SDF_TYPE_BOX = 3u;\n  const uint SDF_TYPE_ELLIPSOID = 4u;\n  const uint SDF_TYPE_CYLINDER = 5u;\n  const uint SDF_TYPE_CAPSULE = 6u;\n  const uint SDF_TYPE_INFINITE_CONE = 7u;\n\n  float evaluateSdfArray(\n    usampler2D sdfTexture, int numSdfs, int sdfFirst, int sdfCount, vec3 pos,\n    float smoothK, int numValues, out vec4 outValues[4]\n  ) {\n    float distanceAccum = (smoothK == 0.0) ? 1.0 / 0.0 : 0.0;\n    float maxExp = -1.0 / 0.0;\n    for (int i = 0; i < numValues; ++i) {\n        outValues[i] = vec4(0.0);\n    }\n\n    uint flags;\n    vec3 center, scale;\n    vec4 quaternion, sizes;\n    vec4 values[4];\n\n    int sdfLast = min(sdfFirst + sdfCount, numSdfs);\n    for (int index = sdfFirst; index < sdfLast; ++index) {\n      unpackSdfArray(sdfTexture, index, flags, center, quaternion, scale, sizes, numValues, values);\n      uint sdfType = flags & SDF_FLAG_TYPE;\n      vec3 sdfPos = quatVec(quaternion, pos * scale) + center;\n\n      float distance;\n      switch (sdfType) {\n        case SDF_TYPE_ALL:\n          distance = -1.0 / 0.0;\n          break;\n        case SDF_TYPE_PLANE: {\n          distance = sdfPos.z;\n          break;\n        }\n        case SDF_TYPE_SPHERE: {\n          distance = length(sdfPos) - sizes.w;\n          break;\n        }\n        case SDF_TYPE_BOX: {\n          vec3 q = abs(sdfPos) - sizes.xyz + sizes.w;\n          distance = length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - sizes.w;\n          break;\n        }\n        case SDF_TYPE_ELLIPSOID: {\n          vec3 sizes = sizes.xyz;\n          float k0 = length(sdfPos / sizes);\n          float k1 = length(sdfPos / dot(sizes, sizes));\n          distance = k0 * (k0 - 1.0) / k1;\n          break;\n        }\n        case SDF_TYPE_CYLINDER: {\n          vec2 d = abs(vec2(length(sdfPos.xz), sdfPos.y)) - sizes.wy;\n          distance = min(max(d.x, d.y), 0.0) + length(max(d, 0.0));\n          break;\n        }\n        case SDF_TYPE_CAPSULE: {\n          sdfPos.y -= clamp(sdfPos.y, -0.5 * sizes.y, 0.5 * sizes.y);\n          distance = length(sdfPos) - sizes.w;\n          break;\n        }\n        case SDF_TYPE_INFINITE_CONE: {\n          float angle = 0.25 * PI * sizes.w;\n          vec2 c = vec2(sin(angle), cos(angle));\n          vec2 q = vec2(length(sdfPos.xy), -sdfPos.z);\n          float d = length(q - c * max(dot(q, c), 0.0));\n          distance = d * (((q.x * c.y - q.y * c.x) < 0.0) ? -1.0 : 1.0);\n          break;\n        }\n      }\n\n      if ((flags & SDF_FLAG_INVERT) != 0u) {\n        distance = -distance;\n      }\n\n      if (smoothK == 0.0) {\n        if (distance < distanceAccum) {\n          distanceAccum = distance;\n          for (int i = 0; i < numValues; ++i) {\n            outValues[i] = values[i];\n          }\n        }\n      } else {\n        float scaledDistance = -distance / smoothK;\n        if (scaledDistance > maxExp) {\n          float scale = exp(maxExp - scaledDistance);\n          distanceAccum *= scale;\n          for (int i = 0; i < numValues; ++i) {\n            outValues[i] *= scale;\n          }\n          maxExp = scaledDistance;\n        }\n\n        float weight = exp(scaledDistance - maxExp);\n        distanceAccum += weight;\n        for (int i = 0; i < numValues; ++i) {\n          outValues[i] += weight * values[i];\n        }\n      }\n    }\n\n    if (smoothK == 0.0) {\n      return distanceAccum;\n    } else {\n      // Very distant SDFs may result in 0 accumulation\n      if (distanceAccum == 0.0) {\n        return 1.0 / 0.0;\n      }\n      for (int i = 0; i < numValues; ++i) {\n        outValues[i] /= distanceAccum;\n      }\n      return (-log(distanceAccum) - maxExp) * smoothK;\n    }\n  }\n\n  float modulateSdfArray(\n    usampler2D sdfTexture, int numSdfs, int sdfFirst, int sdfCount, vec3 pos,\n    float smoothK, int numValues, out vec4 values[4],\n    float softEdge, bool invert\n  ) {\n    float distance = evaluateSdfArray(sdfTexture, numSdfs, sdfFirst, sdfCount, pos, smoothK, numValues, values);\n    if (invert) {\n      distance = -distance;\n    }\n\n    return (softEdge == 0.0) ? ((distance < 0.0) ? 1.0 : 0.0)\n      : clamp(-distance / softEdge + 0.5, 0.0, 1.0);\n  }\n"), ip = B("\n  const uint EDIT_FLAG_BLEND = 0xFFu;\n  const uint EDIT_BLEND_MULTIPLY = 0u;\n  const uint EDIT_BLEND_SET_RGB = 1u;\n  const uint EDIT_BLEND_ADD_RGBA = 2u;\n  const uint EDIT_FLAG_INVERT = 0x100u;\n\n  void decodeEdit(\n    uvec4 packedEdit, out int sdfFirst, out int sdfCount,\n    out bool invert, out uint rgbaBlendMode, out float softEdge, out float sdfSmooth\n  ) {\n    rgbaBlendMode = packedEdit.x & EDIT_FLAG_BLEND;\n    invert = (packedEdit.x & EDIT_FLAG_INVERT) != 0u;\n\n    sdfFirst = int(packedEdit.y & 0xFFFFu);\n    sdfCount = int(packedEdit.y >> 16u);\n\n    softEdge = uintBitsToFloat(packedEdit.z);\n    sdfSmooth = uintBitsToFloat(packedEdit.w);\n  }\n\n  void applyRgbaDisplaceEdit(\n    usampler2D sdfTexture, int numSdfs, int sdfFirst, int sdfCount, inout vec3 pos,\n    float smoothK, float softEdge, bool invert, uint rgbaBlendMode, inout vec4 rgba\n  ) {\n    vec4 values[4];\n    float modulate = modulateSdfArray(sdfTexture, numSdfs, sdfFirst, sdfCount, pos, smoothK, 2, values, softEdge, invert);\n    // On Android, moving values[0] is necessary to work around a compiler bug.\n    vec4 sdfRgba = values[0];\n    vec4 sdfDisplaceScale = values[1];\n\n    vec4 target;\n    switch (rgbaBlendMode) {\n      case EDIT_BLEND_MULTIPLY:\n        target = rgba * sdfRgba;\n        break;\n      case EDIT_BLEND_SET_RGB:\n        target = vec4(sdfRgba.rgb, rgba.a * sdfRgba.a);\n        break;\n      case EDIT_BLEND_ADD_RGBA:\n        target = rgba + sdfRgba;\n        break;\n      default:\n        // Debug output if blend mode not set\n        target = vec4(fract(pos), 1.0);\n    }\n    rgba = mix(rgba, target, modulate);\n    pos += sdfDisplaceScale.xyz * modulate;\n  }\n\n  void applyPackedRgbaDisplaceEdit(uvec4 packedEdit, usampler2D sdfTexture, int numSdfs, inout vec3 pos, inout vec4 rgba) {\n    int sdfFirst, sdfCount;\n    bool invert;\n    uint rgbaBlendMode;\n    float softEdge, sdfSmooth;\n    decodeEdit(packedEdit, sdfFirst, sdfCount, invert, rgbaBlendMode, softEdge, sdfSmooth);\n    applyRgbaDisplaceEdit(sdfTexture, numSdfs, sdfFirst, sdfCount, pos, sdfSmooth, softEdge, invert, rgbaBlendMode, rgba);\n  }\n");
function ap(e, t, n, r) {
	return new L({
		inTypes: {
			gsplat: q,
			sdfArray: np,
			numEdits: "int",
			rgbaDisplaceEdits: "uvec4"
		},
		outTypes: { gsplat: q },
		globals: () => [rp, ip],
		inputs: {
			gsplat: e,
			sdfArray: t,
			numEdits: n,
			rgbaDisplaceEdits: r
		},
		statements: ({ inputs: e, outputs: t }) => {
			let { sdfArray: n, numEdits: r, rgbaDisplaceEdits: i } = e, { gsplat: a } = t;
			return z(`
        ${a} = ${e.gsplat};
        if (isGsplatActive(${a}.flags)) {
          for (int editIndex = 0; editIndex < ${r}; ++editIndex) {
            applyPackedRgbaDisplaceEdit(
              ${i}[editIndex], ${n}.sdfTexture, ${n}.numSdfs,
              ${a}.center, ${a}.rgba
            );
          }
        }
      `);
		}
	}).outputs.gsplat;
}
function op(e, t, n, r) {
	return new L({
		inTypes: {
			covsplat: J,
			sdfArray: np,
			numEdits: "int",
			rgbaDisplaceEdits: "uvec4"
		},
		outTypes: { covsplat: J },
		globals: () => [rp, ip],
		inputs: {
			covsplat: e,
			sdfArray: t,
			numEdits: n,
			rgbaDisplaceEdits: r
		},
		statements: ({ inputs: e, outputs: t }) => {
			let { sdfArray: n, numEdits: r, rgbaDisplaceEdits: i } = e, { covsplat: a } = t;
			return z(`
        ${a} = ${e.covsplat};
        if (isCovSplatActive(${a}.flags)) {
          for (int editIndex = 0; editIndex < ${r}; ++editIndex) {
            applyPackedRgbaDisplaceEdit(
              ${i}[editIndex], ${n}.sdfTexture, ${n}.numSdfs,
              ${a}.center, ${a}.rgba
            );
          }
        }
      `);
		}
	}).outputs.covsplat;
}
var sp = /* @__PURE__ */ new Float32Array(1), cp = class {
	constructor(e) {
		this.modifier = e, this.cache = /* @__PURE__ */ new Map();
	}
	apply(e) {
		let t = this.cache.get(e);
		return t || (t = R({ index: "int" }, { gsplat: q }, ({ index: t }) => {
			let { gsplat: n } = e.apply({ index: t });
			return this.modifier.apply({ gsplat: n });
		}), this.cache.set(e, t)), t;
	}
}, lp = class {
	constructor() {
		this.scale = new qa({ value: -Infinity }), this.rotate = new ao({ value: new e.Quaternion(Infinity, Infinity, Infinity, Infinity) }), this.translate = new to({ value: new e.Vector3(Infinity, Infinity, Infinity) });
	}
	apply(e) {
		return Td(e, {
			scale: this.scale,
			rotate: this.rotate,
			translate: this.translate
		});
	}
	applyDir(e) {
		return Ed(e, { rotate: this.rotate });
	}
	applyGsplat(e) {
		return li(e, {
			scale: this.scale,
			rotate: this.rotate,
			translate: this.translate
		});
	}
	updateFromMatrix(t) {
		let n = new e.Vector3(), r = new e.Quaternion(), i = new e.Vector3();
		t.decompose(i, r, n);
		let a = (n.x + n.y + n.z) / 3, o = !1;
		return a !== this.scale.value && (this.scale.value = a, o = !0), i.equals(this.translate.value) || (this.translate.value.copy(i), o = !0), r.equals(this.rotate.value) || (this.rotate.value.copy(r), o = !0), o;
	}
	update(e) {
		return e.updateMatrixWorld(), this.updateFromMatrix(e.matrixWorld);
	}
}, up = class {
	constructor() {
		this.basis = new uo({ value: new e.Matrix3() }), this.offset = new to({ value: new e.Vector3() });
	}
	apply(e) {
		return Z(Q(this.basis, e), this.offset);
	}
	applyDir(e) {
		return Q(this.basis, e);
	}
	applyCovSplat(e) {
		return new L({
			inTypes: {
				covsplat: J,
				basis: "mat3",
				offset: "vec3"
			},
			outTypes: { covsplat: J },
			inputs: {
				covsplat: e,
				basis: this.basis,
				offset: this.offset
			},
			statements: ({ inputs: e, outputs: t }) => {
				let { covsplat: n, basis: r, offset: i } = e;
				return !n || !r || !i ? [`${t.covsplat}.flags = 0u;`] : z(`
          ${t.covsplat}.flags = 0u;
          if (isCovSplatActive(${n}.flags)) {
            ${t.covsplat}.flags = ${n}.flags;
            ${t.covsplat}.index = ${n}.index;
            ${t.covsplat}.rgba = ${n}.rgba;

            ${t.covsplat}.center = ${r} * ${n}.center + ${i};
            
            mat3 cov = mat3(
              ${n}.xxyyzz.x, ${n}.xyxzyz.x, ${n}.xyxzyz.y,
              ${n}.xyxzyz.x, ${n}.xxyyzz.y, ${n}.xyxzyz.z,
              ${n}.xyxzyz.y, ${n}.xyxzyz.z, ${n}.xxyyzz.z
            );
            cov = ${r} * cov * transpose(${r});
            ${t.covsplat}.xxyyzz = vec3(cov[0][0], cov[1][1], cov[2][2]);
            ${t.covsplat}.xyxzyz = vec3(cov[0][1], cov[0][2], cov[1][2]);
          }
        `);
			}
		}).outputs.covsplat;
	}
	updateFromMatrix(t) {
		let n = new e.Matrix3().setFromMatrix4(t), r = new e.Vector3().setFromMatrixColumn(t, 3), i = !n.equals(this.basis.value) || !r.equals(this.offset.value);
		return i && (this.basis.value.copy(n), this.offset.value.copy(r)), i;
	}
	update(e) {
		return e.updateMatrixWorld(), this.updateFromMatrix(e.matrixWorld);
	}
}, dp = class extends e.Object3D {
	constructor({ numSplats: e, generator: t, covGenerator: n, construct: r, update: i }) {
		if (super(), this.numSplats = e ?? 0, this.generator = t, this.covGenerator = n, this.frameUpdate = i, this.version = 0, this.mappingVersion = 0, r) {
			let e = r(this);
			Object.assign(this, e);
		}
	}
	updateVersion() {
		this.version += 1;
	}
	updateMappingVersion() {
		this.mappingVersion += 1, this.version += 1;
	}
	set needsUpdate(e) {
		e && this.updateVersion();
	}
}, fp = 256, pp = 256, mp = fp * pp, hp = class t {
	constructor(e) {
		this.fetchPause = 0, this.splatsChunkToPage = /* @__PURE__ */ new Map(), this.pageToSplatsChunk = [], this.renderer = e.renderer, this.extSplats = e.extSplats ?? !1, this.pageSplats = mp, this.maxSplats = e.maxSplats ?? 16777216, this.maxPages = Math.ceil(this.maxSplats / mp), this.maxSplats = this.maxPages * mp, this.maxSh = e.maxSh ?? 3, this.curSh = 0, this.autoDrive = e.autoDrive ?? !0, this.numFetchers = e.numFetchers ?? 3, this.onUpdate = e.onUpdate, this.splatsChunkToPage = /* @__PURE__ */ new Map(), this.pageToSplatsChunk = Array(this.maxPages), this.pageFreelist = Array.from({ length: this.maxPages }, (e, t) => t), this.pageLru = /* @__PURE__ */ new Set(), this.freeablePages = [], this.newUploads = [], this.readyUploads = [], this.lodTreeUpdates = [], this.fetchers = [], this.fetched = [], this.fetchPriority = [], this.packedTexture = new So({ value: this.newUint32ArrayTexture(4) }), this.extTexture = new So({ value: this.extSplats ? this.newUint32ArrayTexture(4) : t.emptyExtTexture });
		let n = this.extSplats ? t.emptyExtShTextures : t.emptyShTextures;
		this.shTextures = n.map((e) => new So({ value: e })), this.readIndex = R({
			index: "int",
			numSplats: "int",
			indices: "usampler2D"
		}, { index: "int" }, ({ index: e, numSplats: t, indices: n }) => new L({
			inTypes: {
				index: "int",
				numSplats: "int",
				indices: "usampler2D"
			},
			outTypes: { index: "int" },
			inputs: {
				index: e,
				numSplats: t,
				indices: n
			},
			statements: ({ inputs: e, outputs: t }) => z(`
            if (${e.index} >= ${e.numSplats}) {
              return;
            }

            ivec2 indexCoord = ivec2((${e.index} >> 2) & 4095, ${e.index} >> 14);
            uint index = texelFetch(${e.indices}, indexCoord, 0)[${e.index} & 3];
            ${t.index} = int(index);
          `)
		}).outputs), this.readSplat = R({
			index: "int",
			rgbMinMaxLnScaleMinMax: "vec4",
			lodOpacity: "bool"
		}, { gsplat: q }, ({ index: e, rgbMinMaxLnScaleMinMax: t, lodOpacity: n }) => new L({
			inTypes: {
				index: "int",
				packedTexture: "usampler2DArray",
				rgbMinMaxLnScaleMinMax: "vec4",
				lodOpacity: "bool"
			},
			outTypes: { gsplat: q },
			inputs: {
				index: e,
				packedTexture: this.packedTexture,
				rgbMinMaxLnScaleMinMax: t,
				lodOpacity: n
			},
			globals: () => [Y],
			statements: ({ inputs: e, outputs: t }) => z(`
            int index = ${e.index};
            ivec3 splatCoord = pagedSplatTexCoord(index);
            uvec4 packedData = texelFetch(${e.packedTexture}, splatCoord, 0);

            unpackSplatEncoding(packedData, ${t.gsplat}.center, ${t.gsplat}.scales, ${t.gsplat}.quaternion, ${t.gsplat}.rgba, ${e.rgbMinMaxLnScaleMinMax});
            if ((${t.gsplat}.rgba.a == 0.0) || all(equal(${t.gsplat}.scales, vec3(0.0, 0.0, 0.0)))) {
              return;
            }
            
            ${t.gsplat}.index = index;
            ${t.gsplat}.flags = GSPLAT_FLAG_ACTIVE;
            if (${e.lodOpacity}) {
              ${t.gsplat}.rgba.a *= 2.0;
            }
          `)
		}).outputs), this.readSplatDir = R({
			index: "int",
			rgbMinMaxLnScaleMinMax: "vec4",
			lodOpacity: "bool",
			viewOrigin: "vec3",
			numSh: "int",
			shMax: "vec3"
		}, { gsplat: q }, ({ index: e, rgbMinMaxLnScaleMinMax: t, lodOpacity: n, viewOrigin: r, numSh: i, shMax: a }) => {
			if (!e || !t || !n || !r || !i || !a) throw Error("index and viewOrigin are required");
			let o = this.readSplat.apply({
				index: e,
				rgbMinMaxLnScaleMinMax: t,
				lodOpacity: n
			}).gsplat, s = ri(o).outputs.center, c = pu(hs(s, r)), l = Rf({
				coord: di(e),
				viewDir: c,
				numSh: i,
				sh1Texture: this.shTextures[0],
				sh2Texture: this.shTextures[1],
				sh3Texture: this.shTextures[2],
				shMax: a
			}).rgb;
			return l = Z(l, ri(o).outputs.rgb), o = ii({
				gsplat: o,
				rgb: l
			}), { gsplat: o };
		}), this.readSplatExt = R({ index: "int" }, { gsplat: q }, ({ index: e }) => new L({
			inTypes: {
				index: "int",
				extTexture1: "usampler2DArray",
				extTexture2: "usampler2DArray"
			},
			outTypes: { gsplat: q },
			inputs: {
				index: e,
				extTexture1: this.packedTexture,
				extTexture2: this.extTexture
			},
			globals: () => [Y],
			statements: ({ inputs: e, outputs: t }) => z(`
            int index = ${e.index};
            ivec3 splatCoord = ivec3(index & 255, (index >> 8) & 255, index >> 16);
            uvec4 ext1 = texelFetch(${e.extTexture1}, splatCoord, 0);
            float alpha = unpackSplatExtAlpha(ext1);
            if (alpha == 0.0) {
              return;
            }

            uvec4 ext2 = texelFetch(${e.extTexture2}, splatCoord, 0);
            unpackSplatExt(ext1, ext2, ${t.gsplat}.center, ${t.gsplat}.scales, ${t.gsplat}.quaternion, ${t.gsplat}.rgba);
            if (all(equal(${t.gsplat}.scales, vec3(0.0, 0.0, 0.0)))) {
              return;
            }

            ${t.gsplat}.index = index;
            ${t.gsplat}.flags = GSPLAT_FLAG_ACTIVE;
          `)
		}).outputs), this.readSplatExtDir = R({
			index: "int",
			viewOrigin: "vec3",
			numSh: "int"
		}, { gsplat: q }, ({ index: e, viewOrigin: t, numSh: n }) => {
			if (!e || !t || !n) throw Error("index and viewOrigin are required");
			let r = this.readSplatExt.apply({ index: e }).gsplat, i = ri(r).outputs.center, a = pu(hs(i, t)), o = Pp({
				coord: di(e),
				viewDir: a,
				numSh: n,
				sh1Texture: this.shTextures[0],
				sh2Texture: this.shTextures[1],
				sh3TextureA: this.shTextures[2],
				sh3TextureB: this.shTextures[3]
			}).rgb;
			return o = Z(o, ri(r).outputs.rgb), r = ii({
				gsplat: r,
				rgb: o
			}), { gsplat: r };
		});
	}
	dispose() {
		this.autoDrive = !1, this.numFetchers = 0, this.onUpdate = void 0, this.packedTexture.value.dispose(), this.packedTexture.value.source.data = null, this.extTexture.value !== t.emptyExtTexture && (this.extTexture.value.dispose(), this.extTexture.value.source.data = null);
		let e = this.extSplats ? t.emptyExtShTextures : t.emptyShTextures;
		for (let t = 0; t < e.length; t++) {
			let n = this.shTextures[t].value;
			n !== e[t] && (n.dispose(), n.source.data = null);
		}
	}
	ensureShTextures(e) {
		let n = this.extSplats ? t.emptyExtShTextures : t.emptyShTextures;
		for (let r = 0; r < e; r++) if (this.shTextures[r].value === n[r]) {
			let e = this.shTextures[r].value === t.emptyUint32x2 ? 2 : 4;
			this.shTextures[r].value = this.newUint32ArrayTexture(e);
		}
	}
	allocatePage() {
		return this.pageFreelist.shift();
	}
	getSplatsChunk(e, t) {
		let n = this.splatsChunkToPage.get(e);
		if (n) return n[t];
	}
	insertSplatsChunkPage(e, t, n, r) {
		this.splatsChunkToPage.has(e) || this.splatsChunkToPage.set(e, []);
		let i = this.splatsChunkToPage.get(e);
		if (!i) throw Error("impossible");
		t >= i.length && (i.length = t + 1);
		let a = {
			page: n,
			lru: r
		};
		return i[t] = a, this.pageLru.add(a), this.pageToSplatsChunk[n] = {
			splats: e,
			chunk: t,
			time: performance.now()
		}, this.pageToSplatsChunk[n];
	}
	removeSplatsChunkPage(e, t, n) {
		let r = this.splatsChunkToPage.get(e);
		if (!r) throw Error("impossible");
		let i = r[t];
		if (!i) throw Error(`pageLru not found for splats: ${e}, chunk: ${t}, page: ${n}`);
		for (this.pageLru.delete(i), r[t] = void 0; r.length > 0 && r[r.length - 1] === void 0;) r.pop();
		for (r.length === 0 && this.splatsChunkToPage.delete(e), this.pageToSplatsChunk[n] = void 0; this.pageToSplatsChunk.length > 0 && this.pageToSplatsChunk[this.pageToSplatsChunk.length - 1] === void 0;) this.pageToSplatsChunk.pop();
	}
	removeSplats(e) {
		let t = /* @__PURE__ */ new Set(), n = this.splatsChunkToPage.get(e);
		if (n) {
			for (; n.length > 0;) {
				let e = n.pop();
				if (e) {
					let { page: n } = e;
					this.pageToSplatsChunk[n] = void 0, t.add(n), this.pageFreelist.push(n), this.pageLru.delete(e);
				}
			}
			this.splatsChunkToPage.delete(e), this.freeablePages = this.freeablePages.filter((e) => !t.has(e));
		}
		Bt(this.fetched, (t) => t.splats === e), Bt(this.lodTreeUpdates, (t) => t.splats === e), Bt(this.newUploads, (e) => t.has(e.page)), Bt(this.readyUploads, (e) => t.has(e.page)), Bt(this.fetchers, (t) => t.splats === e), Bt(this.fetchPriority, (t) => t.splats === e), e.clear();
	}
	uploadPage(t, n, r, i) {
		let a = t * mp;
		_p(this.packedTexture, t, a * 4, n), i && _p(this.extTexture, t, a * 4, i), this.curSh = Math.max(this.curSh, Math.min(r.length, 3)), this.ensureShTextures(r.length);
		for (let n = 0; n < r.length; n++) {
			let i = r[n], o = this.shTextures[n].value.format === e.RGIntegerFormat ? 2 : 4;
			_p(this.shTextures[n], t, a * o, i);
		}
	}
	newUint32ArrayTexture(t) {
		let n = new Uint32Array(this.maxPages * fp * pp * t), r = new e.DataArrayTexture(n, fp, pp, this.maxPages);
		return r.format = t === 2 ? e.RGIntegerFormat : e.RGBAIntegerFormat, r.type = e.UnsignedIntType, r.internalFormat = t === 2 ? "RG32UI" : "RGBA32UI", r.needsUpdate = !0, r.source.dataReady = !1, this.renderer.initTexture(r), r;
	}
	driveFetchers() {
		let e = [], t = [], n = 0;
		for (let { splats: r, chunk: i } of this.fetchPriority) {
			let a = this.getSplatsChunk(r, i);
			if (a) {
				n >= this.maxPages ? t.push(a) : e.push(a), n += 1;
				continue;
			}
			if (this.fetched.some(({ splats: e, chunk: t }) => r === e && i === t) || this.fetchers.some(({ splats: e, chunk: t }) => r === e && i === t)) {
				n += 1;
				continue;
			}
			if (n < this.maxPages && this.fetchers.length < this.numFetchers) {
				n += 1;
				let e = {
					splats: r,
					chunk: i
				};
				this.fetchers.push(e), r.fetchDecodeChunk(i).then(async (t) => {
					!r.abortController.signal.aborted && this.fetchers.includes(e) && (this.fetched.push({
						splats: r,
						chunk: i,
						data: t
					}), this.fetchPause > 0 && await new Promise((e) => setTimeout(e, this.fetchPause)));
				}, async (e) => {
					e.name !== "AbortError" && console.warn(e);
					let t = 250 + 500 * Math.random();
					await new Promise((e) => setTimeout(e, t));
				}).finally(() => {
					let t = this.fetchers.indexOf(e);
					t >= 0 && (this.fetchers[t] = this.fetchers[this.fetchers.length - 1], this.fetchers.length--), this.processFetched(), this.onUpdate?.();
				}).then((e) => {
					this.autoDrive && this.driveFetchers();
				});
			}
		}
		let r = performance.now();
		for (let e of t.reverse()) e.lru = r, this.pageLru.delete(e), this.pageLru.add(e);
		let i = new Set(this.pageLru);
		for (let t of e.reverse()) i.delete(t), t.lru = r, this.pageLru.delete(t), this.pageLru.add(t);
		this.freeablePages = Array.from(i).map(({ page: e }) => e);
	}
	allocateFreeable() {
		let e = this.freeablePages.shift();
		if (e === void 0) return;
		let t = this.pageToSplatsChunk[e];
		if (!t) throw Error(`splatsChunk not found for page: ${e}`);
		let { splats: n, chunk: r } = t;
		return this.removeSplatsChunkPage(n, r, e), this.lodTreeUpdates.push({
			splats: n,
			page: e,
			chunk: r,
			numSplats: mp
		}), e;
	}
	processFetched() {
		let e = performance.now();
		for (;;) {
			let t = this.fetched.shift();
			if (!t) break;
			let { splats: n, chunk: r, data: i } = t, a = this.allocatePage();
			if (a === void 0 && (a = this.allocateFreeable(), a === void 0)) return;
			this.insertSplatsChunkPage(n, r, a, e);
			let { numSplats: o, extra: s } = i;
			if (this.lodTreeUpdates.push({
				splats: n,
				page: a,
				chunk: r,
				numSplats: o,
				lodTree: s.lodTree
			}), gp(i, this.extSplats)) {
				let e = i.extArrays, t = e[0], n = e[1], r = [
					i.extra.sh1,
					i.extra.sh2,
					i.extra.sh3a,
					i.extra.sh3b
				], s = r.findIndex((e) => !e);
				s >= 0 && (r.length = s), this.newUploads.push({
					page: a,
					numSplats: o,
					packedArray: t,
					extArray: n,
					shArrays: r
				});
			} else {
				let e = i.packedArray, t = [
					i.extra.sh1,
					i.extra.sh2,
					i.extra.sh3
				], n = t.findIndex((e) => !e);
				n >= 0 && (t.length = n), this.newUploads.push({
					page: a,
					numSplats: o,
					packedArray: e,
					shArrays: t
				});
			}
		}
	}
	processUploads() {
		for (;;) {
			let e = this.readyUploads.shift();
			if (!e) break;
			let { page: t, numSplats: n, packedArray: r, extArray: i, shArrays: a } = e;
			this.uploadPage(t, r, a, i);
		}
	}
	isFetching() {
		return this.fetchers.length > 0;
	}
	hasQueued() {
		return this.fetched.length > 0 || this.newUploads.length > 0 || this.lodTreeUpdates.length > 0;
	}
	isPending() {
		return this.isFetching() || this.hasQueued();
	}
	consumeLodTreeUpdates() {
		let e = this.lodTreeUpdates;
		return this.lodTreeUpdates = [], this.readyUploads.push(...this.newUploads), this.newUploads = [], e;
	}
	static {
		this.emptyUint32x4 = (() => {
			let { width: t, height: n, depth: r, maxSplats: i } = W(1), a = new Uint32Array(i * 4), o = new e.DataArrayTexture(a, t, n, r);
			return o.format = e.RGBAIntegerFormat, o.type = e.UnsignedIntType, o.internalFormat = "RGBA32UI", o.needsUpdate = !0, o;
		})();
	}
	static {
		this.emptyUint32x2 = (() => {
			let { width: t, height: n, depth: r, maxSplats: i } = W(1), a = new Uint32Array(i * 2), o = new e.DataArrayTexture(a, t, n, r);
			return o.format = e.RGIntegerFormat, o.type = e.UnsignedIntType, o.internalFormat = "RG32UI", o.needsUpdate = !0, o;
		})();
	}
	static {
		this.emptyPackedTexture = this.emptyUint32x4;
	}
	static {
		this.emptyExtTexture = this.emptyUint32x4;
	}
	static {
		this.emptyShTextures = [
			this.emptyUint32x2,
			this.emptyUint32x4,
			this.emptyUint32x4
		];
	}
	static {
		this.emptyExtShTextures = [
			this.emptyUint32x4,
			this.emptyUint32x4,
			this.emptyUint32x4,
			this.emptyUint32x4
		];
	}
};
function gp(e, t) {
	return t;
}
function _p(e, t, n, r) {
	e.value.image.data.subarray(n, n + r.length).set(r), e.value.addLayerUpdate(t), e.value.needsUpdate = !0, e.value.source.dataReady = !0;
}
//#endregion
//#region src/SplatMesh.ts
var vp = class {
	constructor() {
		this.fetchDyno = new L({
			inTypes: {},
			outTypes: { gsplat: q },
			globals: () => [Y],
			statements: ({ outputs: e }) => z(`
      ${e.gsplat}.flags = 0u;
      return;
    `)
		}).outputs.gsplat;
	}
	prepareFetchSplat() {}
	dispose() {}
	getNumSplats() {
		return 0;
	}
	hasRgbDir() {
		return !1;
	}
	getNumSh() {
		return 0;
	}
	setMaxSh(e) {}
	fetchSplat({ index: e }) {
		return this.fetchDyno;
	}
	forEachSplat() {}
}, yp = class t extends dp {
	constructor(t = {}) {
		if (super({ update: (e) => this.update(e) }), this.isInitialized = !1, this.recolor = new e.Color(1, 1, 1), this.opacity = 1, this.generatorDirty = !0, this.enableViewToObject = !1, this.enableViewToWorld = !1, this.enableWorldToView = !1, this.skinning = null, this.edits = null, this.rgbaDisplaceEdits = null, this.splatRgba = null, this.maxSh = 3, this.showLodPageDyno = new Ka({ value: 0 }), t.splats) this.splats = t.splats, this.numSplats = t.splats.getNumSplats();
		else if (t.paged) {
			t.extSplats && console.warn("To set extSplats with the paged option, set SparkRenderer.pagedExtSplats");
			let e = t.url ?? "";
			if (t.paged instanceof Vf) this.paged = t.paged;
			else {
				let n = {
					rootUrl: e,
					requestHeader: t.requestHeader,
					withCredentials: t.withCredentials
				};
				if (t.paged instanceof hp) n.pager = t.paged;
				else if (t.paged === !0) n.fileType = t.fileType;
				else throw Error("Invalid paged option");
				this.paged = new Vf(n);
			}
			this.splats = this.paged;
		} else t.extSplats ? (this.extSplats = t.extSplats instanceof kp ? t.extSplats : new kp(), t.extSplats = this.extSplats, this.numSplats = this.extSplats.numSplats, this.splats = this.extSplats) : t.packedSplats ? (this.packedSplats = t.packedSplats, this.packedSplats.splatEncoding = {
			...Le,
			...t.splatEncoding
		}, this.splats = this.packedSplats) : this.packedSplats = new Nf();
		if (this.editable = t.editable ?? !0, this.raycastable = t.raycastable ?? !0, this.minRaycastOpacity = t.minRaycastOpacity ?? .2, this.onFrame = t.onFrame, this.context = {
			transform: new lp(),
			viewToWorld: new lp(),
			worldToView: new lp(),
			viewToObject: new lp(),
			covTransform: new up(),
			covViewToWorld: new up(),
			covWorldToView: new up(),
			covViewToObject: new up(),
			recolor: new ao({ value: new e.Vector4().setScalar(-Infinity) }),
			time: new qa({ value: 0 }),
			deltaTime: new qa({ value: 0 }),
			numSplats: new Ka({ value: 0 }),
			splats: new vp(),
			enableLod: new Wa({ value: !1 }),
			lodIndices: new yo({
				value: Sp,
				key: "lodIndices"
			})
		}, this.covSplats = t.covSplats ?? !1, this.covSplats && !this.extSplats) throw Error("CovSplats requires ExtSplats");
		if (this.objectModifiers = t.objectModifier ? [t.objectModifier] : void 0, this.worldModifiers = t.worldModifier ? [t.worldModifier] : void 0, t.objectModifiers && (this.objectModifiers = t.objectModifiers), t.worldModifiers && (this.worldModifiers = t.worldModifiers), this.enableLod = t.enableLod, this.lodScale = t.lodScale ?? 1, this.behindFoveate = t.behindFoveate, this.coneFov0 = t.coneFov0, this.coneFov = t.coneFov, this.coneFoveate = t.coneFoveate, this.updateGenerator(), t.url || t.fileBytes || t.stream || t.constructSplats || t.packedSplats && !t.packedSplats.isInitialized || this.extSplats && !this.extSplats.isInitialized) this.initialized = this.asyncInitialize(t).then(async () => {
			if (this.updateGenerator(), this.isInitialized = !0, this.dispatchEvent({ type: "initialized" }), t.onLoad) {
				let e = t.onLoad(this);
				e instanceof Promise && await e;
			}
			return this;
		});
		else if (this.isInitialized = !0, this.initialized = Promise.resolve(this), t.onLoad) {
			let e = t.onLoad(this);
			e instanceof Promise && (this.initialized = e.then(() => this));
		}
	}
	async asyncInitialize(e) {
		let { url: t, fileBytes: n, fileType: r, fileName: i, stream: a, streamLength: o, requestHeader: s, withCredentials: c, maxSplats: l, constructSplats: u, onProgress: d, splatEncoding: f, lod: p, nonLod: m, lodAbove: h } = e;
		if (this.packedSplats) {
			if (t || n || a || u) {
				let e = {
					url: t,
					fileBytes: n,
					fileType: r,
					fileName: i,
					stream: a,
					streamLength: o,
					requestHeader: s,
					withCredentials: c,
					maxSplats: l,
					construct: u,
					onProgress: d,
					splatEncoding: f,
					lod: p,
					nonLod: m,
					lodAbove: h
				};
				this.packedSplats.reinitialize(e);
			}
			await this.packedSplats.initialized, this.splats = this.packedSplats;
		} else if (this.extSplats && (t || n || a || u)) {
			let e = u;
			this.extSplats.reinitialize({
				url: t,
				fileBytes: n,
				fileType: r,
				fileName: i,
				stream: a,
				streamLength: o,
				requestHeader: s,
				withCredentials: c,
				maxSplats: l,
				construct: e,
				onProgress: d,
				lod: p,
				nonLod: m,
				lodAbove: h
			}), await this.extSplats.initialized, this.splats = this.extSplats;
		}
		this.splats && (this.numSplats = this.splats.getNumSplats(), this.updateGenerator());
	}
	static {
		this.dynoTime = new qa({ value: 0 });
	}
	pushSplat(e, t, n, r, i) {
		this.packedSplats ? this.packedSplats.pushSplat(e, t, n, r, i) : this.extSplats && this.extSplats.pushSplat(e, t, n, r, i);
	}
	forEachSplat(e) {
		this.splats?.forEachSplat(e);
	}
	dispose() {
		super.dispose?.(), this.splats && this.splats !== this.packedSplats && this.splats !== this.extSplats && (this.splats.dispose(), this.splats = void 0), this.packedSplats &&= (this.packedSplats.dispose(), void 0), this.extSplats &&= (this.extSplats.dispose(), void 0);
	}
	getBoundingBox(t = !0) {
		if (!this.initialized) throw Error("Cannot get bounding box before SplatMesh is initialized");
		let n = new e.Vector3(Infinity, Infinity, Infinity), r = new e.Vector3(-Infinity, -Infinity, -Infinity), i = new e.Vector3(), a = [-1, 1];
		function o(e, o, s, c, l, u) {
			if (t) n.min(o), r.max(o);
			else for (let e of a) for (let t of a) for (let l of a) i.set(e * s.x, t * s.y, l * s.z), i.applyQuaternion(c), i.add(o), n.min(i), r.max(i);
		}
		return this.splats?.forEachSplat(o), new e.Box3(n, r);
	}
	set objectModifier(e) {
		this.objectModifiers = e ? [e] : void 0;
	}
	set worldModifier(e) {
		this.worldModifiers = e ? [e] : void 0;
	}
	constructGenerator(e) {
		if (this.covSplats) return this.constructCovGenerator(e);
		let { transform: t, viewToObject: n, recolor: r } = e, i = R({ index: "int" }, { gsplat: q }, ({ index: i }) => {
			if (!i) throw Error("index is undefined");
			i = bp(e.lodIndices, i, e.numSplats, e.enableLod, this.showLodPageDyno), e.splats.setMaxSh(this.maxSh), e.splats.prepareFetchSplat();
			let a = e.splats.fetchSplat({
				index: i,
				viewOrigin: n.translate
			});
			if (this.splatRgba && (a = xp(a, this.splatRgba.dyno, i, e.enableLod)), this.skinning && (a = this.skinning.modify(a)), this.objectModifiers) for (let e of this.objectModifiers) a = e.apply({ gsplat: a }).gsplat;
			a = t.applyGsplat(a);
			let o = Q(r, ri(a).outputs.rgba);
			if (a = ii({
				gsplat: a,
				rgba: o
			}), this.rgbaDisplaceEdits && (a = this.rgbaDisplaceEdits.modify(a)), this.worldModifiers) for (let e of this.worldModifiers) a = e.apply({ gsplat: a }).gsplat;
			return { gsplat: a };
		});
		this.generator = i, this.covGenerator = void 0;
	}
	constructCovGenerator(e) {
		let { covTransform: t, covViewToObject: n, recolor: r } = e, i = R({ index: "int" }, { covsplat: J }, ({ index: i }) => {
			if (!i) throw Error("index is undefined");
			i = bp(e.lodIndices, i, e.numSplats, e.enableLod, this.showLodPageDyno), e.splats.prepareFetchSplat();
			let a = e.splats.fetchSplat({
				index: i,
				viewOrigin: n.offset
			});
			if (this.splatRgba && (a = xp(a, this.splatRgba.dyno, i, e.enableLod)), this.objectModifiers) for (let e of this.objectModifiers) a = e.apply({ gsplat: a }).gsplat;
			let o = ni(a);
			if (this.skinning && (o = this.skinning.modifyCov(o)), this.covObjectModifiers) for (let e of this.covObjectModifiers) o = e.apply({ covsplat: o }).covsplat;
			o = t.applyCovSplat(o);
			let s = Q(r, Pi(o).outputs.rgba);
			if (o = Fi({
				covsplat: o,
				rgba: s
			}), this.rgbaDisplaceEdits && (o = this.rgbaDisplaceEdits.modifyCov(o)), this.covWorldModifiers) for (let e of this.covWorldModifiers) o = e.apply({ covsplat: o }).covsplat;
			return { covsplat: o };
		});
		this.generator = void 0, this.covGenerator = i;
	}
	updateGenerator() {
		this.generatorDirty = !0;
	}
	update({ renderer: n, time: r, deltaTime: i, viewToWorld: a, camera: o, renderSize: s, globalEdits: c, lodIndices: l }) {
		this.context.time.value = r, this.context.deltaTime.value = i, t.dynoTime.value = r, this.showLodPageDyno.value = this.showLodPage ?? -1;
		let u = this.splats ?? this.packedSplats ?? this.extSplats;
		u && (this.context.splats = u), this.numSplats = this.context.splats.getNumSplats();
		let d = !1, f = this.packedSplats?.lodSplats ?? this.extSplats?.lodSplats;
		if (this.context.enableLod.value = f != null && l != null, this.enableLod === !1 && (this.context.enableLod.value = !1), this.context.lodIndices.value = l?.texture ?? Sp, this.context.enableLod.value && f && (this.context.splats = f, this.numSplats = l?.numSplats ?? 0), this.context.numSplats.value = this.numSplats, this.context.splats !== this.lastSplats && (this.lastSplats = this.context.splats, this.generatorDirty = !0), this.covSplats) {
			this.context.covTransform.update(this) && (d = !0), this.context.covViewToWorld.updateFromMatrix(a) && this.enableViewToWorld && (d = !0);
			let e = a.clone().invert();
			this.context.covWorldToView.updateFromMatrix(e) && this.enableWorldToView && (d = !0);
			let t = this.matrixWorld.clone().invert().multiply(a);
			this.context.covViewToObject.updateFromMatrix(t) && (this.enableViewToObject || this.context.splats.hasRgbDir()) && (d = !0);
		} else {
			this.context.transform.update(this) && (d = !0), this.context.viewToWorld.updateFromMatrix(a) && this.enableViewToWorld && (d = !0);
			let t = a.clone().invert();
			this.context.worldToView.updateFromMatrix(t) && this.enableWorldToView && (d = !0);
			let n = new e.Matrix4().compose(this.context.transform.translate.value, this.context.transform.rotate.value, new e.Vector3().setScalar(this.context.transform.scale.value)).invert().multiply(a);
			this.context.viewToObject.updateFromMatrix(n) && (this.enableViewToObject || this.context.splats.hasRgbDir()) && (d = !0);
		}
		let p = new e.Vector4(this.recolor.r, this.recolor.g, this.recolor.b, this.opacity);
		p.equals(this.context.recolor.value) || (this.context.recolor.value.copy(p), d = !0);
		let m = this.editable ? (this.edits ?? []).concat(c) : [];
		this.editable && !this.edits && this.traverseVisible((e) => {
			ep(e) && m.push(e);
		}), m.sort((e, t) => e.ordering - t.ordering);
		let h = m.map((e) => {
			if (e.sdfs != null) return {
				edit: e,
				sdfs: e.sdfs
			};
			let t = [];
			return e.traverseVisible((e) => {
				Qf(e) && t.push(e);
			}), {
				edit: e,
				sdfs: t
			};
		});
		if (h.length > 0 && !this.rgbaDisplaceEdits) {
			let e = h.length, t = h.reduce((e, t) => e + t.sdfs.length, 0);
			this.rgbaDisplaceEdits = new tp({
				maxEdits: e,
				maxSdfs: t
			}), this.generatorDirty = !0;
		}
		if (this.rgbaDisplaceEdits) {
			let e = this.rgbaDisplaceEdits.update(h);
			d ||= e.updated, e.dynoUpdated && (this.generatorDirty = !0);
		}
		this.generatorDirty && (this.constructGenerator(this.context), this.generatorDirty = !1, d = !0), d && this.updateVersion(), this.onFrame?.({
			mesh: this,
			time: r,
			deltaTime: i
		});
	}
	raycast(n, r) {
		if (!Br() || !this.raycastable || !this.packedSplats && !this.extSplats && !this.paged) return;
		let i = this.paged != null, a = i ? this.paged?.pager?.extSplats ?? !1 : this.extSplats != null, { near: o, far: s, ray: c } = n, l = this.matrixWorld.clone().invert(), u = new e.Matrix3().setFromMatrix4(l), d = c.origin.clone().applyMatrix4(l), f = c.direction.clone().applyMatrix3(u), p = Jn(), m = p.length / 4, h = 0, g = this.raycastIndices?.numSplats ?? (i ? this.paged?.numSplats : this.context.numSplats.value) ?? 0, _ = this.raycastIndices?.indices ?? (i ? this.paged?.dynoIndices.value.image.data : this.context.enableLod.value ? this.context.lodIndices.value.image.data : null) ?? null;
		if (a) {
			let e = Yn(), t = i ? this.paged?.pager?.packedTexture.value.image.data : _ ? this.extSplats?.lodSplats?.extArrays[0] : this.extSplats?.extArrays[0], n = i ? this.paged?.pager?.extTexture.value.image.data : _ ? this.extSplats?.lodSplats?.extArrays[1] : this.extSplats?.extArrays[1];
			if (!t || !n) return;
			for (let r = 0; r < g; r += m) {
				let i = Math.min(m, g - r);
				if (!_) p.set(t.subarray(r * 4, (r + i) * 4)), e.set(n.subarray(r * 4, (r + i) * 4));
				else for (let a = 0; a < i; ++a) {
					let i = _[r + a], o = a * 4, s = i * 4;
					p[o] = t[s], p[o + 1] = t[s + 1], p[o + 2] = t[s + 2], p[o + 3] = t[s + 3], e[o] = n[s], e[o + 1] = n[s + 1], e[o + 2] = n[s + 2], e[o + 3] = n[s + 3];
				}
				let a = Zn(d.x, d.y, d.z, f.x, f.y, f.z, this.minRaycastOpacity, o, s, i);
				h = this.appendRaycastBuffer(h, a);
			}
		} else {
			let e = i ? this.paged?.pager?.packedTexture.value.image.data : _ ? this.packedSplats?.lodSplats?.packedArray : this.packedSplats?.packedArray;
			if (!e) return;
			let t = (i ? this.paged?.splatEncoding : this.packedSplats?.splatEncoding) ?? Le;
			for (let n = 0; n < g; n += m) {
				let r = Math.min(m, g - n);
				if (!_) p.set(e.subarray(n * 4, (n + r) * 4));
				else for (let t = 0; t < r; ++t) {
					let r = _[n + t], i = t * 4, a = r * 4;
					p[i] = e[a], p[i + 1] = e[a + 1], p[i + 2] = e[a + 2], p[i + 3] = e[a + 3];
				}
				let i = Qn(d.x, d.y, d.z, f.x, f.y, f.z, this.minRaycastOpacity, o, s, r, t.lnScaleMin, t.lnScaleMax, t.lodOpacity);
				h = this.appendRaycastBuffer(h, i);
			}
		}
		for (let e of t.raycastBuffer.subarray(0, h)) {
			let t = c.direction.clone().multiplyScalar(e).add(c.origin);
			r.push({
				distance: e,
				point: t,
				object: this
			});
		}
	}
	static {
		this.raycastBuffer = /* @__PURE__ */ new Float32Array(1024);
	}
	appendRaycastBuffer(e, n) {
		let r = e + n.length, i = t.raycastBuffer.length;
		if (r > i) {
			for (; i < r;) i *= 2;
			let n = new Float32Array(i);
			n.set(t.raycastBuffer.subarray(0, e)), t.raycastBuffer = n;
		}
		return t.raycastBuffer.set(n, e), e + n.length;
	}
	async createLodSplats({ rgbaArray: e, quality: t } = {}) {
		this.packedSplats ? await this.packedSplats.createLodSplats({
			quality: t,
			rgbaArray: e
		}) : this.extSplats && await this.extSplats.createLodSplats({
			quality: t,
			rgbaArray: e
		});
	}
};
function bp(e, t, n, r, i) {
	return ft({
		inTypes: {
			lodIndices: "usampler2D",
			index: "int",
			numSplats: "int",
			enableLod: "bool",
			showLodPage: "int"
		},
		outTypes: { index: "int" },
		inputs: {
			lodIndices: e,
			index: t,
			numSplats: n,
			enableLod: r,
			showLodPage: i
		},
		statements: ({ inputs: e, outputs: t }) => z(`
        int index = ${e.index};
        if (${e.showLodPage} < 0) {
          if (index >= ${e.numSplats}) {
            return;
          }
          if (${e.enableLod}) {
            ivec2 lodIndexCoord = ivec2((index >> 2) & 4095, index >> 14);
            uint splatIndex = texelFetch(${e.lodIndices}, lodIndexCoord, 0)[index & 3];
            ${t.index} = int(splatIndex);
          } else {
            ${t.index} = index;
          }
        } else {
          int start = ${e.showLodPage} << 16;
          if (index >= 65536) {
            return;
          }
          ${t.index} = start + index;
        }
      `)
	}).outputs.index;
}
function xp(e, t, n, r) {
	return ft({
		inTypes: {
			gsplat: q,
			rgba: Wf,
			index: "int",
			enableLod: "bool"
		},
		outTypes: { gsplat: q },
		inputs: {
			gsplat: e,
			rgba: t,
			index: n,
			enableLod: r
		},
		statements: ({ inputs: e, outputs: t }) => z(`
        ${t.gsplat} = ${e.gsplat};
        if (!${e.enableLod} && (${e.index} >= 0) && (${e.index} < ${e.rgba}.count)) {
          ${t.gsplat}.rgba = texelFetch(${e.rgba}.texture, splatTexCoord(${e.index}), 0);
        }
      `)
	}).outputs.gsplat;
}
var Sp = (() => {
	let t = new e.DataTexture(/* @__PURE__ */ new Uint32Array(16384), 4096, 1, e.RGBAIntegerFormat, e.UnsignedIntType);
	return t.internalFormat = "RGBA32UI", t.needsUpdate = !0, t;
})(), Cp = class extends r {
	constructor(e) {
		super(e), this.fileLoader = new n(e);
	}
	load(e, t, n, r) {
		return this.loadInternal({
			url: e,
			onLoad: t,
			onProgress: n,
			onError: r
		});
	}
	async loadAsync(e, t) {
		return new Promise((n, r) => {
			this.load(e, (e) => {
				n(e);
			}, t, r);
		});
	}
	parse(e) {
		return new yp({ packedSplats: e });
	}
	loadInternal({ packedSplats: e, extSplats: t, url: n, fileBytes: r, fileType: i, fileName: a, stream: o, streamLength: s, onLoad: c, onProgress: l, onError: u, lod: d, nonLod: f, lodAbove: p, lodBase: m }) {
		r instanceof ArrayBuffer && (r = new Uint8Array(r));
		let h = r ? void 0 : this.manager.resolveURL((this.path ?? "") + (n ?? "")), g = o?.getReader();
		this.manager.itemStart(h ?? ""), Gr.withWorker(async (n) => {
			let u = e?.lod ?? t?.lod;
			u && (d = u);
			let _ = e?.nonLod ?? t?.nonLod;
			_ !== void 0 && (f = _);
			let v = async (e) => {
				let { loaded: t, total: r } = e;
				if (t !== void 0 && l && l(new ProgressEvent("progress", {
					lengthComputable: r !== 0,
					loaded: t,
					total: r
				})), e.nextChunk) {
					let e;
					if (!g) e = /* @__PURE__ */ new Uint8Array();
					else {
						let { done: t, value: n } = await g.read();
						t ? (g.releaseLock(), g = void 0, e = /* @__PURE__ */ new Uint8Array()) : e = n;
					}
					n.call("nextChunk", { chunk: e });
				}
			}, y = h ? new URL(h, window.location.href).toString() : void 0, b = await n.call(t ? "loadExtSplats" : "loadPackedSplats", {
				url: y,
				requestHeader: this.requestHeader,
				withCredentials: this.withCredentials,
				fileBytes: r?.slice(),
				fileType: i,
				pathName: h || a,
				chunked: o !== void 0,
				chunkedLength: s,
				encoding: e?.splatEncoding,
				lod: d,
				lodBase: m,
				nonLod: f,
				lodAbove: p
			}, { onStatus: v }), ee = b;
			"lodSplats" in b && (ee.lodSplats = t ? new kp({ ...b.lodSplats }) : new Nf({
				...b.lodSplats,
				maxSplats: e?.maxSplats
			}));
			let x;
			t ? (x = t, t.initialize(ee)) : (x = e ?? new Nf(), x.initialize(ee)), c?.(x);
		}).catch((e) => {
			this.manager.itemError(h ?? ""), u?.(e);
		}).finally(() => {
			this.manager.itemEnd(h ?? "");
		});
	}
	async loadInternalAsync({ packedSplats: e, extSplats: t, url: n, fileBytes: r, fileType: i, fileName: a, stream: o, streamLength: s, onProgress: c, lod: l, nonLod: u, lodAbove: d, lodBase: f }) {
		return new Promise((p, m) => {
			this.loadInternal({
				packedSplats: e,
				extSplats: t,
				url: n,
				fileBytes: r,
				fileType: i,
				fileName: a,
				stream: o,
				streamLength: s,
				onLoad: p,
				onProgress: c,
				onError: m,
				lod: l,
				nonLod: u,
				lodAbove: d,
				lodBase: f
			});
		});
	}
};
function wp(e) {
	let t = new DataView(e.buffer).getUint32(0, !0);
	if ((t & 16777215) == 7957616) return Ie.PLY;
	if ((t & 16777215) == 559903) {
		let t = zn(e, 4);
		return new DataView(t.buffer).getUint32(0, !0) === 1347635022 ? Ie.SPZ : void 0;
	}
	if (t === 67324752) return Op(e) ? Ie.PCSOGSZIP : void 0;
	if (t === 1347635022) return Ie.SPZ;
	if (t === 809779538) return Ie.RAD;
}
function Tp(e) {
	let t = e.split(/[?#]/, 1)[0], n = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")), r = t.slice(n + 1), i = r.lastIndexOf(".");
	return i <= 0 || i === r.length - 1 ? "" : r.slice(i + 1).toLowerCase();
}
function Ep(e) {
	let t = Tp(e);
	if (t === "ply") return Ie.PLY;
	if (t === "spz") return Ie.SPZ;
	if (t === "splat") return Ie.SPLAT;
	if (t === "ksplat") return Ie.KSPLAT;
	if (t === "sog") return Ie.PCSOGSZIP;
	if (t === "rad") return Ie.RAD;
}
function Dp(e) {
	try {
		let t;
		if (typeof e == "string") t = e;
		else {
			let n = e instanceof ArrayBuffer ? new Uint8Array(e) : e;
			if (n.length > 65536) return;
			t = new TextDecoder().decode(n);
		}
		let n = JSON.parse(t);
		if (!n || typeof n != "object" || Array.isArray(n)) return;
		let r = n.version === 2;
		for (let e of [
			"means",
			"scales",
			"quats",
			"sh0"
		]) {
			if (!n[e] || typeof n[e] != "object" || Array.isArray(n[e])) return;
			if (r) {
				if (!n[e].files || (e === "scales" || e === "sh0") && !n[e].codebook || e === "means" && (!n[e].mins || !n[e].maxs)) return;
			} else if (!n[e].shape || !n[e].files || e !== "quats" && (!n[e].mins || !n[e].maxs)) return;
		}
		return n;
	} catch {
		return;
	}
}
function Op(e) {
	try {
		let t = e instanceof ArrayBuffer ? new Uint8Array(e) : e, n = null, r = Te(t, { filter: ({ name: e }) => e.split(/[\\/]/).pop() === "meta.json" && (n = e, !0) });
		if (!n) return;
		let i = Dp(r[n]);
		return i ? {
			name: n,
			json: i
		} : void 0;
	} catch {
		return;
	}
}
//#endregion
//#region src/ExtSplats.ts
var kp = class t {
	constructor(e = {}) {
		this.maxSplats = 0, this.numSplats = 0, this.extra = {}, this.maxSh = 3, this.isInitialized = !1, this.extArrays = [/* @__PURE__ */ new Uint32Array(), /* @__PURE__ */ new Uint32Array()], this.textures = [t.emptyTexture, t.emptyTexture], this.extra = {}, this.dyno = new Ap({ extSplats: this }), this.dynoNumSh = new Ka({
			key: "numSh",
			value: 0,
			update: () => Math.min(this.getNumSh(), this.maxSh)
		}), this.initialized = Promise.resolve(this), this.reinitialize(e);
	}
	reinitialize(e) {
		this.isInitialized = !1, this.extra = {}, this.maxSplats = e.maxSplats ?? 0, this.lod = e.lod, this.nonLod = e.nonLod, e.url || e.fileBytes || e.stream || e.construct ? this.initialized = this.asyncInitialize(e).then(() => (this.isInitialized = !0, this)) : (this.initialize(e), this.isInitialized = !0, this.initialized = Promise.resolve(this));
	}
	initialize(e) {
		this.extra = e.extra ?? {}, this.lodSplats = e.lodSplats, e.extArrays ? (this.extArrays = e.extArrays, this.maxSplats = Math.floor(Math.min(this.extArrays[0].length / 4, this.extArrays[1].length / 4)), this.numSplats = e.numSplats ?? this.maxSplats, this.maxSplats = Math.floor(this.maxSplats / D) * D, this.numSplats = Math.min(this.maxSplats, e.numSplats ?? Infinity), this.updateTextures()) : (this.maxSplats = e.maxSplats ?? 0, this.numSplats = 0, this.extArrays = [/* @__PURE__ */ new Uint32Array(), /* @__PURE__ */ new Uint32Array()]);
	}
	async asyncInitialize(e) {
		let { url: t, fileBytes: n, fileType: r, fileName: i, stream: a, streamLength: o, requestHeader: s, withCredentials: c, construct: l, lod: u, nonLod: d, lodAbove: f } = e;
		this.lod = u, this.nonLod = d;
		let p = new Cp();
		if (s && p.setRequestHeader(s), p.setWithCredentials(c ?? !1), (n || t || a) && await p.loadInternalAsync({
			extSplats: this,
			url: t,
			fileBytes: n,
			fileType: r,
			fileName: i,
			stream: a,
			streamLength: o,
			onProgress: e.onProgress,
			lodAbove: f
		}), l) {
			let e = l(this);
			e instanceof Promise && await e;
		}
	}
	dispose() {
		this.textures[0] !== t.emptyTexture && (this.textures[0].dispose(), this.textures[0].source.data = null, this.textures[0] = t.emptyTexture), this.textures[1] !== t.emptyTexture && (this.textures[1].dispose(), this.textures[1].source.data = null, this.textures[1] = t.emptyTexture), this.extArrays = [/* @__PURE__ */ new Uint32Array(), /* @__PURE__ */ new Uint32Array()];
		for (let t in this.extra) {
			let n = this.extra[t];
			if (n instanceof X) {
				let t = n.value;
				t instanceof e.Texture && (t.dispose(), t.source.data = null);
			}
		}
		this.extra = {}, this.disposeLodSplats();
	}
	prepareFetchSplat() {}
	getNumSplats() {
		return this.numSplats;
	}
	hasRgbDir() {
		return Math.min(this.getNumSh(), this.maxSh) > 0;
	}
	getNumSh() {
		return this.extra.sh1 ? this.extra.sh2 ? !this.extra.sh3a || !this.extra.sh3b ? 2 : 3 : 1 : 0;
	}
	setMaxSh(e) {
		this.maxSh = e;
	}
	fetchSplat({ index: e, viewOrigin: t }) {
		let n = $r(this.dyno, e);
		if (this.hasRgbDir() && t) {
			let r = ri(n).outputs.center, i = pu(hs(r, t)), { sh1Texture: a, sh2Texture: o, sh3TextureA: s, sh3TextureB: c } = this.ensureShTextures(), { rgb: l } = Pp({
				coord: ui(e),
				viewDir: i,
				numSh: this.dynoNumSh,
				sh1Texture: a,
				sh2Texture: o,
				sh3TextureA: s,
				sh3TextureB: c
			});
			l = Z(l, ri(n).outputs.rgb), n = ii({
				gsplat: n,
				rgb: l
			});
		}
		return n;
	}
	ensureShTextures() {
		if (!this.extra.sh1) return {};
		let t = this.extra.sh1Texture;
		if (!t) {
			let n = this.extra.sh1, { width: r, height: i, depth: a, maxSplats: o } = W(n.length / 4);
			if (n.length < o * 4) {
				let e = new Uint32Array(o * 4);
				e.set(n), this.extra.sh1 = e, n = e;
			}
			t = new So({
				value: Fp(n, r, i, a, e.RGBAIntegerFormat, e.UnsignedIntType, "RGBA32UI"),
				key: "sh1"
			}), this.extra.sh1Texture = t;
		}
		if (!this.extra.sh2) return { sh1Texture: t };
		let n = this.extra.sh2Texture;
		if (!n) {
			let t = this.extra.sh2, { width: r, height: i, depth: a, maxSplats: o } = W(t.length / 4);
			if (t.length < o * 4) {
				let e = new Uint32Array(o * 4);
				e.set(t), this.extra.sh2 = e, t = e;
			}
			n = new So({
				value: Fp(t, r, i, a, e.RGBAIntegerFormat, e.UnsignedIntType, "RGBA32UI"),
				key: "sh2"
			}), this.extra.sh2Texture = n;
		}
		if (!this.extra.sh3a || !this.extra.sh3b) return {
			sh1Texture: t,
			sh2Texture: n
		};
		let r = this.extra.sh3TextureA;
		if (!r) {
			let t = this.extra.sh3a, { width: n, height: i, depth: a, maxSplats: o } = W(t.length / 4);
			if (t.length < o * 4) {
				let e = new Uint32Array(o * 4);
				e.set(t), this.extra.sh3a = e, t = e;
			}
			r = new So({
				value: Fp(t, n, i, a, e.RGBAIntegerFormat, e.UnsignedIntType, "RGBA32UI"),
				key: "sh3"
			}), this.extra.sh3TextureA = r;
		}
		let i = this.extra.sh3TextureB;
		if (!i) {
			let t = this.extra.sh3b, { width: n, height: r, depth: a, maxSplats: o } = W(t.length / 4);
			if (t.length < o * 4) {
				let e = new Uint32Array(o * 4);
				e.set(t), this.extra.sh3b = e, t = e;
			}
			i = new So({
				value: Fp(t, n, r, a, e.RGBAIntegerFormat, e.UnsignedIntType, "RGBA32UI"),
				key: "sh3b"
			}), this.extra.sh3TextureB = i;
		}
		return {
			sh1Texture: t,
			sh2Texture: n,
			sh3TextureA: r,
			sh3TextureB: i
		};
	}
	ensureSplats(e) {
		let t = e <= this.maxSplats ? this.maxSplats : Math.max(e, 2 * this.maxSplats), n = this.extArrays[0] ? this.extArrays[0].length / 4 : 0;
		if (!this.extArrays[0] || t > n) {
			this.maxSplats = W(t).maxSplats;
			let e = new Uint32Array(this.maxSplats * 4), n = new Uint32Array(this.maxSplats * 4);
			this.extArrays[0] && (e.set(this.extArrays[0]), n.set(this.extArrays[1])), this.extArrays[0] = e, this.extArrays[1] = n;
		}
		return this.extArrays;
	}
	getSplat(e) {
		if (e >= this.numSplats) throw Error("Invalid index");
		return Ut(this.extArrays, e);
	}
	setSplat(e, t, n, r, i, a) {
		Ht(this.ensureSplats(e + 1), e, t.x, t.y, t.z, n.x, n.y, n.z, r.x, r.y, r.z, r.w, i, a.r, a.g, a.b), this.numSplats = Math.max(this.numSplats, e + 1);
	}
	pushSplat(e, t, n, r, i) {
		Ht(this.ensureSplats(this.numSplats + 1), this.numSplats, e.x, e.y, e.z, t.x, t.y, t.z, n.x, n.y, n.z, n.w, r, i.r, i.g, i.b), ++this.numSplats;
	}
	forEachSplat(e) {
		if (this.numSplats) for (let t = 0; t < this.numSplats; ++t) {
			let n = Ut(this.extArrays, t);
			e(t, n.center, n.scales, n.quaternion, n.opacity, n.color);
		}
	}
	updateTextures() {
		if (this.textures[0] !== t.emptyTexture) {
			let { width: e, height: n, depth: r } = this.textures[0].image;
			this.maxSplats !== e * n * r && (this.textures[0].dispose(), this.textures[0] = t.emptyTexture, this.textures[1].dispose(), this.textures[1] = t.emptyTexture);
		}
		if (this.textures[0] === t.emptyTexture) {
			let { width: t, height: n, depth: r } = W(this.maxSplats);
			this.textures[0] = Fp(this.extArrays[0], t, n, r, e.RGBAIntegerFormat, e.UnsignedIntType, "RGBA32UI"), this.textures[1] = Fp(this.extArrays[1], t, n, r, e.RGBAIntegerFormat, e.UnsignedIntType, "RGBA32UI");
		} else this.extArrays[0].buffer !== this.textures[0].image.data.buffer && (this.textures[0].image.data = new Uint8Array(this.extArrays[0].buffer), this.textures[1].image.data = new Uint8Array(this.extArrays[1].buffer), this.textures[0].needsUpdate = !0, this.textures[1].needsUpdate = !0);
	}
	extractSplats(e, n) {
		let r = W(e.length).maxSplats, i = new t({ maxSplats: r });
		for (let t = 0; t < e.length; t++) {
			let r = this.getSplat(e[t]);
			if (n) {
				let n = (e[t] >>> 16) * .61803398875;
				n -= Math.floor(n);
				let i = Math.max(0, Math.min(1, Math.abs(n * 6 - 3) - 1)), a = Math.max(0, Math.min(1, Math.abs(n * 6 + 1) - 1)), o = Math.max(0, Math.min(1, Math.abs(n * 6 - 1) - 1));
				r.color.r *= i, r.color.g *= a, r.color.b *= o;
			}
			i.pushSplat(r.center, r.scales, r.quaternion, r.opacity, r.color);
		}
		return i;
	}
	static {
		this.emptyArray = (() => {
			let { width: t, height: n, depth: r, maxSplats: i } = W(1), a = new Uint32Array(i * 4), o = new e.DataArrayTexture(a, t, n, r);
			return o.format = e.RGBAIntegerFormat, o.type = e.UnsignedIntType, o.internalFormat = "RGBA32UI", o.needsUpdate = !0, o;
		})();
	}
	static {
		this.emptyTexture = Fp(null, 1, 1, 1, e.RGBAIntegerFormat, e.UnsignedIntType, "RGBA32UI");
	}
	disposeLodSplats() {
		this.lodSplats &&= (this.lodSplats.dispose(), void 0);
	}
	async createLodSplats({ rgbaArray: e, quality: n } = {}) {
		let r = typeof this.lod == "number" ? Math.max(1.1, Math.min(2, this.lod)) : n ? 1.75 : 1.5, i = [this.extArrays[0].slice(), this.extArrays[1].slice()], a = e ? (await e.getArray()).slice() : void 0, o = {
			sh1: this.extra.sh1?.slice(),
			sh2: this.extra.sh2?.slice(),
			sh3a: this.extra.sh3a?.slice(),
			sh3b: this.extra.sh3b?.slice()
		}, s = await Gr.withWorker(async (e) => await e.call(n ? "qualityLodExtSplats" : "tinyLodExtSplats", {
			numSplats: this.numSplats,
			extArrays: i,
			extra: o,
			lodBase: r,
			rgba: a
		})), c = new t(s);
		this.lodSplats && this.lodSplats.dispose(), this.lodSplats = c, this.nonLod = !0, this.lod = !n || "quality";
	}
	static {
		this.emptyUint32x4 = (() => {
			let { width: t, height: n, depth: r, maxSplats: i } = W(1), a = new Uint32Array(i * 4), o = new e.DataArrayTexture(a, t, n, r);
			return o.format = e.RGBAIntegerFormat, o.type = e.UnsignedIntType, o.internalFormat = "RGBA32UI", o.needsUpdate = !0, o;
		})();
	}
}, Ap = class extends X {
	constructor({ extSplats: e } = {}) {
		super({
			key: "extSplats",
			type: qr,
			globals: () => [vi],
			value: {
				textureArray1: kp.emptyTexture,
				textureArray2: kp.emptyTexture,
				numSplats: 0
			},
			update: (e) => (e.textureArray1 = this.extSplats?.textures[0] ?? kp.emptyTexture, e.textureArray2 = this.extSplats?.textures[1] ?? kp.emptyTexture, e.numSplats = this.extSplats?.numSplats ?? 0, e)
		}), this.extSplats = e;
	}
}, jp = B("\n  vec3 evaluateExtSH1(uvec4 packedData, vec3 viewDir) {\n    vec3 sh1_0 = decodeExtRgb(packedData.x);\n    vec3 sh1_1 = decodeExtRgb(packedData.y);\n    vec3 sh1_2 = decodeExtRgb(packedData.z);\n\n    return sh1_0 * (-0.4886025 * viewDir.y)\n      + sh1_1 * (0.4886025 * viewDir.z)\n      + sh1_2 * (-0.4886025 * viewDir.x);\n  }\n"), Mp = B("\n  vec3 evaluateExtSH12(uvec4 packed1, uvec4 packed2, vec3 viewDir) {\n    vec3 sh1_0 = decodeExtRgb(packed1.x);\n    vec3 sh1_1 = decodeExtRgb(packed1.y);\n    vec3 sh1_2 = decodeExtRgb(packed1.z);\n\n    vec3 sh2_0 = decodeExtRgb(packed1.w);\n    vec3 sh2_1 = decodeExtRgb(packed2.x);\n    vec3 sh2_2 = decodeExtRgb(packed2.y);\n    vec3 sh2_3 = decodeExtRgb(packed2.z);\n    vec3 sh2_4 = decodeExtRgb(packed2.w);\n\n    vec3 sh1Rgb = sh1_0 * (-0.4886025 * viewDir.y)\n      + sh1_1 * (0.4886025 * viewDir.z)\n      + sh1_2 * (-0.4886025 * viewDir.x);\n\n    vec3 sh2Rgb = sh2_0 * (1.0925484 * viewDir.x * viewDir.y)\n      + sh2_1 * (-1.0925484 * viewDir.y * viewDir.z)\n      + sh2_2 * (0.3153915 * (2.0 * viewDir.z * viewDir.z - viewDir.x * viewDir.x - viewDir.y * viewDir.y))\n      + sh2_3 * (-1.0925484 * viewDir.x * viewDir.z)\n      + sh2_4 * (0.5462742 * (viewDir.x * viewDir.x - viewDir.y * viewDir.y));\n\n    return sh1Rgb + sh2Rgb;\n  }\n"), Np = B("\n  vec3 evaluateExtSH3(uvec4 packedA, uvec4 packedB, vec3 viewDir) {\n    vec3 sh3_0 = decodeExtRgb(packedA.x);\n    vec3 sh3_1 = decodeExtRgb(packedA.y);\n    vec3 sh3_2 = decodeExtRgb(packedA.z);\n    vec3 sh3_3 = decodeExtRgb(packedA.w);\n    vec3 sh3_4 = decodeExtRgb(packedB.x);\n    vec3 sh3_5 = decodeExtRgb(packedB.y);\n    vec3 sh3_6 = decodeExtRgb(packedB.z);\n\n    float xx = viewDir.x * viewDir.x;\n    float yy = viewDir.y * viewDir.y;\n    float zz = viewDir.z * viewDir.z;\n    float xy = viewDir.x * viewDir.y;\n    float yz = viewDir.y * viewDir.z;\n    float zx = viewDir.z * viewDir.x;\n\n    return sh3_0 * (-0.5900436 * viewDir.y * (3.0 * xx - yy))\n      + sh3_1 * (2.8906114 * xy * viewDir.z) +\n      + sh3_2 * (-0.4570458 * viewDir.y * (4.0 * zz - xx - yy))\n      + sh3_3 * (0.3731763 * viewDir.z * (2.0 * zz - 3.0 * xx - 3.0 * yy))\n      + sh3_4 * (-0.4570458 * viewDir.x * (4.0 * zz - xx - yy))\n      + sh3_5 * (1.4453057 * viewDir.z * (xx - yy))\n      + sh3_6 * (-0.5900436 * viewDir.x * (xx - 3.0 * yy));\n  }\n");
function Pp({ coord: e, viewDir: t, numSh: n, sh1Texture: r, sh2Texture: i, sh3TextureA: a, sh3TextureB: o }) {
	return new L({
		inTypes: {
			coord: "ivec3",
			viewDir: "vec3",
			numSh: "int",
			sh1Texture: "usampler2DArray",
			sh2Texture: "usampler2DArray",
			sh3TextureA: "usampler2DArray",
			sh3TextureB: "usampler2DArray"
		},
		outTypes: { rgb: "vec3" },
		inputs: {
			coord: e,
			viewDir: t,
			numSh: n,
			sh1Texture: r,
			sh2Texture: i,
			sh3TextureA: a,
			sh3TextureB: o
		},
		globals: () => [
			jp,
			Mp,
			Np
		],
		statements: ({ inputs: e, outputs: t }) => {
			let n = ["vec3 rgb = vec3(0.0);"];
			return e.sh1Texture && (e.sh2Texture ? (n.push(...z(`
            if (${e.numSh} == 1) {
              rgb = evaluateExtSH1(texelFetch(${e.sh1Texture}, ${e.coord}, 0), ${e.viewDir});
            } else if (${e.numSh} >= 2) {
              rgb = evaluateExtSH12(texelFetch(${e.sh1Texture}, ${e.coord}, 0), texelFetch(${e.sh2Texture}, ${e.coord}, 0), ${e.viewDir});
            `)), e.sh3TextureA && e.sh3TextureB && n.push(...z(`
              if (${e.numSh} >= 3) {
                rgb += evaluateExtSH3(texelFetch(${e.sh3TextureA}, ${e.coord}, 0), texelFetch(${e.sh3TextureB}, ${e.coord}, 0), ${e.viewDir});
              }
            `)), n.push("}")) : n.push(...z(`
            if (${e.numSh} >= 1) {
              rgb = evaluateExtSH1(texelFetch(${e.sh1Texture}, ${e.coord}, 0), ${e.viewDir});
            }
            `))), n.push(`${t.rgb} = rgb;`), n;
		}
	}).outputs;
}
function Fp(t, n, r, i, a, o, s) {
	let c = new e.DataArrayTexture(t, n, r, i);
	return c.format = a, c.type = o, c.internalFormat = s, c.needsUpdate = !0, c;
}
//#endregion
//#region src/SplatAccumulator.ts
var Ip = class t {
	static {
		this.viewCenterUniform = new to({ value: new e.Vector3() });
	}
	static {
		this.viewDirUniform = new to({ value: new e.Vector3() });
	}
	static {
		this.sortRadialUniform = new Wa({ value: !0 });
	}
	constructor({ extSplats: t, covSplats: n } = {}) {
		if (this.time = 0, this.deltaTime = 0, this.viewToWorld = new e.Matrix4(), this.viewOrigin = new e.Vector3(), this.viewDirection = new e.Vector3(), this.maxSplats = 0, this.numSplats = 0, this.target = null, this.mapping = [], this.version = -1, this.mappingVersion = -1, this.readback = null, this.readbackSplats = [], !_t) throw Error("Spark requires THREE.js r179 or above");
		this.extSplats = t ?? !0, this.covSplats = n ?? !1;
	}
	dispose() {
		this.target &&= (this.target.dispose(), null);
	}
	getTextures() {
		return this.target ? this.target.textures : t.emptyTextures;
	}
	static {
		this.emptyTexture = (() => {
			let { width: t, height: n, depth: r, maxSplats: i } = W(1), a = new Uint32Array(i * 4), o = new e.DataArrayTexture(a, t, n, r);
			return o.format = e.RGBAIntegerFormat, o.type = e.UnsignedIntType, o.internalFormat = "RGBA32UI", o.needsUpdate = !0, o;
		})();
	}
	static {
		this.emptyTextures = [t.emptyTexture, t.emptyTexture];
	}
	generateMapping(e) {
		let t = 0, n = e.map((e) => {
			let n = t, r = Math.ceil(e / D) * D;
			return t += r, {
				base: n,
				count: e
			};
		});
		return {
			maxSplats: t,
			mapping: n
		};
	}
	ensureGenerate({ maxSplats: t }) {
		if (this.target && (t ?? 1) <= this.maxSplats) return !1;
		this.dispose();
		let n = W(t ?? 1), { width: r, height: i, depth: a } = n;
		if (this.maxSplats = n.maxSplats, this.target = new e.WebGLArrayRenderTarget(r, i, a, {
			depthBuffer: !1,
			stencilBuffer: !1,
			generateMipmaps: !1,
			magFilter: e.NearestFilter,
			minFilter: e.NearestFilter,
			format: e.RGBAIntegerFormat,
			type: e.UnsignedIntType
		}), this.target.scissorTest = !0, this.extSplats) {
			let t = this.target.texture.clone(), n = this.target.texture.clone();
			n.format = e.RGBAFormat, n.type = e.UnsignedByteType, n.internalFormat = "RGBA8", this.target.textures = [
				this.target.texture,
				t,
				n
			];
		} else {
			let t = this.target.texture.clone();
			t.format = e.RGBAFormat, t.type = e.UnsignedByteType, t.internalFormat = "RGBA8", this.target.textures = [this.target.texture, t];
		}
		return !0;
	}
	saveRenderState(e) {
		return {
			target: e.getRenderTarget(),
			activeCubeFace: e.getActiveCubeFace(),
			activeMipmapLevel: e.getActiveMipmapLevel(),
			xrEnabled: e.xr.enabled,
			autoClear: e.autoClear
		};
	}
	resetRenderState(e, t) {
		e.setRenderTarget(t.target, t.activeCubeFace, t.activeMipmapLevel), e.xr.enabled = t.xrEnabled, e.autoClear = t.autoClear;
	}
	prepareProgramMaterial(e, n) {
		let r = e ?? n;
		if (!r) throw Error("Either generator or covGenerator must be provided");
		let i = t.generatorProgram.get(r);
		i || (i = new Po({
			graph: R({ index: "int" }, {}, ({ index: r }, i, { roots: a }) => {
				if (e && (e.inputs.index = r), n && (n.inputs.index = r), this.extSplats) {
					if (!this.covSplats) {
						if (e) {
							let t = Hi(e.outputs.gsplat);
							a.push(t);
						} else throw Error("Generator must be provided");
					} else if (n) {
						let e = Ui(n.outputs.covsplat);
						a.push(e);
					} else if (e) {
						let t = Ui(ni(e.outputs.gsplat));
						a.push(t);
					} else throw Error("Generator must be provided");
				} else {
					if (this.covSplats) {
						let r;
						if (n) r = n.outputs.covsplat;
						else if (e) r = ni(e.outputs.gsplat);
						else throw Error("Generator must be provided");
						let i = hs(Pi(r).outputs.center, t.viewCenterUniform), o = Q(Pi(r).outputs.opacity, I("float", .5));
						r = Fi({
							covsplat: r,
							center: i,
							opacity: o
						});
						let s = Vi(r, I("vec4", [
							0,
							1,
							-12,
							9
						]));
						a.push(s);
					} else if (e) {
						let n = hs(ri(e.outputs.gsplat).outputs.center, t.viewCenterUniform), r = Q(ri(e.outputs.gsplat).outputs.opacity, I("float", .5)), i = Bi(ii({
							gsplat: e.outputs.gsplat,
							center: n,
							opacity: r
						}), I("vec4", [
							0,
							1,
							-12,
							9
						]));
						a.push(i);
					} else throw Error("Generator must be provided");
					if (!e) throw Error("Generator must be provided");
				}
				if (e) {
					let n = Wi(e.outputs.gsplat, t.viewCenterUniform, t.viewDirUniform, t.sortRadialUniform);
					a.push(n);
				}
				if (n) {
					let e = Gi(n.outputs.covsplat, t.viewCenterUniform, t.viewDirUniform, t.sortRadialUniform);
					a.push(e);
				}
			}),
			inputs: { index: "_index" },
			outputs: {},
			template: this.extSplats ? t.programExtTemplate : t.programTemplate
		}), t.generatorProgram.set(r, i)), Object.assign(i.uniforms, {
			targetLayer: { value: 0 },
			targetBase: { value: 0 },
			targetCount: { value: 0 }
		});
		let a = i.prepareMaterial();
		return t.fullScreenQuad.material = a, {
			program: i,
			material: a
		};
	}
	static {
		this.programExtTemplate = new Fo(Mf().computeUvec4x2Vec4Template);
	}
	static {
		this.programTemplate = new Fo(Mf().computeUvec4Vec4Template);
	}
	static {
		this.generatorProgram = /* @__PURE__ */ new WeakMap();
	}
	static {
		this.fullScreenQuad = new s(new e.RawShaderMaterial({ visible: !1 }));
	}
	generate({ generator: e, covGenerator: n, base: r, count: i, renderer: a }) {
		if (!this.target) throw Error("Target must be initialized with ensureGenerate");
		if (r + i > this.maxSplats) throw Error("Base + count exceeds maxSplats");
		let { program: o, material: s } = this.prepareProgramMaterial(e, n);
		o.update();
		let c = this.saveRenderState(a), l = Math.ceil((r + i) / D) * D, u = D * O;
		for (s.uniforms.targetBase.value = r, s.uniforms.targetCount.value = i; r < l;) {
			let e = Math.floor(r / u);
			s.uniforms.targetLayer.value = e;
			let n = e * u, i = Math.floor((r - n) / D), o = Math.min(O, Math.ceil((l - n) / D));
			this.target.scissor.set(0, i, D, o - i), a.setRenderTarget(this.target, e), a.xr.enabled = !1, a.autoClear = !1, t.fullScreenQuad.render(a), r += D * (o - i);
		}
		return this.resetRenderState(a, c), { nextBase: l };
	}
	prepareGenerate({ renderer: e, scene: n, timer: r, camera: i, sortRadial: a, renderSize: o, previous: s, lodInstances: c }) {
		this.viewToWorld.copy(i.matrixWorld), i.getWorldPosition(this.viewOrigin), i.getWorldDirection(this.viewDirection), t.viewCenterUniform.value.copy(this.viewOrigin), t.viewDirUniform.value.copy(this.viewDirection), t.sortRadialUniform.value = a, this.time = r.getElapsed(), this.deltaTime = r.getDelta();
		let l = [];
		n.traverse((e) => {
			e instanceof dp && (!i.layers || i.layers.test(e.layers)) && l.push(e);
		});
		let u = /* @__PURE__ */ new Set();
		n.traverseVisible((e) => {
			if (ep(e)) {
				let t = e.parent;
				for (; t != null && !(t instanceof yp);) t = t.parent;
				t ?? u.add(e);
			}
		});
		let d = Array.from(u);
		for (let t of l) try {
			t.frameUpdate?.({
				renderer: e,
				object: t,
				time: this.time,
				deltaTime: this.deltaTime,
				viewToWorld: this.viewToWorld,
				camera: i,
				renderSize: o,
				globalEdits: d,
				lodIndices: c && t instanceof yp ? c.get(t) : void 0
			});
		} catch (e) {
			console.error("frameUpdate error", e), t.generator = void 0, t.covGenerator = void 0, t.generatorError = e;
		}
		let f = [];
		n.traverseVisible((e) => {
			e instanceof dp && (!i.layers || i.layers.test(e.layers)) && f.push(e);
		});
		let p = f.map((e) => e.numSplats), { maxSplats: m, mapping: h } = this.generateMapping(p), g = s.mapping.reduce((e, t) => (e.set(t.node, t), e), /* @__PURE__ */ new Map());
		this.mapping = [], this.numSplats = 0, h.forEach(({ base: e, count: t }, n) => {
			let r = f[n], i = g.get(r);
			i && i.count !== r.numSplats && r.updateMappingVersion();
			let { generator: a, covGenerator: o } = r;
			if ((a || o) && t > 0) {
				let { version: n, mappingVersion: i } = r;
				this.mapping.push({
					node: r,
					generator: a,
					covGenerator: o,
					version: n,
					mappingVersion: i,
					base: e,
					count: t
				}), this.numSplats = Math.max(this.numSplats, e + t);
			}
		});
		let { splatsUpdated: _, mappingUpdated: v } = s.checkVersions(this.mapping);
		return this.version = s.version + +!!_, this.mappingVersion = s.mappingVersion + +!!v, {
			sameMapping: !v,
			version: this.version,
			mappingVersion: this.mappingVersion,
			visibleGenerators: f,
			generate: () => {
				this.ensureGenerate({ maxSplats: m });
				for (let { node: t, base: n, count: r } of this.mapping) {
					let { generator: i, covGenerator: a } = t;
					(i || a) && r > 0 && this.generate({
						generator: i,
						covGenerator: a,
						base: n,
						count: r,
						renderer: e
					});
				}
			},
			readback: async () => {
				let t = this.getTextures();
				this.readbackSplats.length === 0 && (this.readbackSplats = [new So({
					value: t[0],
					key: "extSplats"
				}), new So({
					value: t[1],
					key: "extSplats"
				})]), this.readbackSplats[0].value = t[0], this.readbackSplats[1].value = t[1], this.readback ||= new Hf({ renderer: e });
				let n = this.readback, r = this.extSplats ? 8 : 4, i = n.ensureBuffer(this.numSplats * r, /* @__PURE__ */ new Uint32Array()), a = R({ index: "int" }, { rgba8: "vec4" }, ({ index: e }) => ({ rgba8: new L({
					inTypes: {
						index: "int",
						extSplats1: "usampler2DArray",
						extSplats2: "usampler2DArray"
					},
					outTypes: { rgba8: "vec4" },
					inputs: {
						index: e,
						extSplats1: this.readbackSplats[0],
						extSplats2: this.readbackSplats[1]
					},
					statements: ({ inputs: e, outputs: t }) => this.extSplats ? z(`
                    int indexDiv8 = ${e.index} >> 3;
                    ivec3 coord = splatTexCoord(indexDiv8);
                    uvec4 packedData;
                    if ((${e.index} & 4) == 0) {
                      packedData = texelFetch(${e.extSplats1}, coord, 0);
                    } else {
                      packedData = texelFetch(${e.extSplats2}, coord, 0);
                    }

                    int indexMod4 = ${e.index} & 3;
                    uint data = (indexMod4 == 0) ? packedData.x
                      : (indexMod4 == 1) ? packedData.y
                      : (indexMod4 == 2) ? packedData.z
                      : packedData.w;
                    ${t.rgba8} = uintToVec4(data);
                  `) : z(`
                  int indexDiv4 = ${e.index} >> 2;
                  ivec3 coord = splatTexCoord(indexDiv4);
                  uvec4 packedData = texelFetch(${e.extSplats1}, coord, 0);

                  int indexMod4 = ${e.index} & 3;
                  uint data = (indexMod4 == 0) ? packedData.x
                    : (indexMod4 == 1) ? packedData.y
                    : (indexMod4 == 2) ? packedData.z
                    : packedData.w;
                  ${t.rgba8} = uintToVec4(data);
                `)
				}).outputs.rgba8 }));
				return await n.renderReadback({
					reader: a,
					count: this.numSplats * r,
					renderer: e,
					readback: i
				});
			}
		};
	}
	checkVersions(e) {
		if (this.mapping.length !== e.length) return {
			splatsUpdated: !0,
			mappingUpdated: !0
		};
		let t = this.mapping.some((t, n) => {
			let r = e[n];
			return t.node !== r.node || t.base !== r.base || t.count !== r.count || t.mappingVersion !== r.mappingVersion;
		});
		return t ? {
			splatsUpdated: !0,
			mappingUpdated: !0
		} : {
			splatsUpdated: this.mapping.some((t, n) => t.version !== e[n].version),
			mappingUpdated: t
		};
	}
	mappingChanged() {
		return this.mapping.some(({ node: e, mappingVersion: t }) => e.mappingVersion !== t);
	}
}, Lp = class extends e.InstancedBufferGeometry {
	constructor() {
		super(), this.setAttribute("position", new e.BufferAttribute(Rp, 3)), this.setIndex(new e.BufferAttribute(zp, 1));
	}
}, Rp = new Float32Array([
	-1,
	-1,
	0,
	1,
	-1,
	0,
	1,
	1,
	0,
	-1,
	1,
	0
]), zp = new Uint16Array([
	0,
	1,
	2,
	0,
	2,
	3
]), Bp = class t extends e.Mesh {
	constructor(n) {
		if (!n) throw Error("SparkRenderer options are required");
		if (!n.renderer) throw Error("renderer is required in SparkRenderer options");
		let r = t.makeUniforms();
		Object.assign(r, n.extraUniforms ?? {});
		let i = Mf(), a = n.premultipliedAlpha ?? !0, o = new Lp(), s = new e.ShaderMaterial({
			glslVersion: e.GLSL3,
			vertexShader: n.vertexShader ?? i.splatVertex,
			fragmentShader: n.fragmentShader ?? i.splatFragment,
			uniforms: r,
			premultipliedAlpha: a,
			transparent: n.transparent ?? !0,
			depthTest: n.depthTest ?? !0,
			depthWrite: n.depthWrite ?? !1,
			side: e.DoubleSide,
			allowOverride: !1
		});
		super(o, s), this.renderSize = new e.Vector2(), this.lastFrame = -1, this.updateTimeoutId = void 0, this.orderingTexture = null, this.maxSplats = 0, this.activeSplats = 0, this.accumulators = [], this.isDisposed = !1, this.sorting = !1, this.sortDirty = !1, this.latestMappingVersion = -1, this.lastSortTime = 0, this.sortWorker = null, this.sortTimeoutId = void 0, this.sortedCenter = new e.Vector3().setScalar(-Infinity), this.sortedDir = new e.Vector3().setScalar(0), this.readback32 = /* @__PURE__ */ new Uint32Array(), this.initWatched = /* @__PURE__ */ new WeakSet(), this.lastLodRaycastTime = 0, this.lodWorker = null, this.lodMeshes = [], this.lodDirty = !1, this.lodIds = /* @__PURE__ */ new Map(), this.lodIdToSplats = /* @__PURE__ */ new Map(), this.lodInitQueue = [], this.lodInitFailed = /* @__PURE__ */ new WeakSet(), this.lodInstances = /* @__PURE__ */ new Map(), this.lodUpdates = [], this.lastTraverseTime = 0, this.pagerId = 0, this.superXY = 1, this.flushAfterGenerate = !1, this.flushAfterRead = !1, this.readPause = 1, this.sortPause = 0, this.sortDelay = 0, this.pageSizeWarning = !1, this.material = s, this.uniforms = r, this.frustumCulled = !1, this.renderer = n.renderer, this.onDirty = n.onDirty, this.dirty = !0, this.autoUpdate = n.autoUpdate ?? !0, this.preUpdate = n.preUpdate ?? !0, this.maxStdDev = n.maxStdDev ?? Math.sqrt(8), this.minPixelRadius = n.minPixelRadius ?? 0, this.maxPixelRadius = n.maxPixelRadius ?? 512, this.accumExtSplats = n.accumExtSplats ?? !1, this.covSplats = n.covSplats ?? !1, this.minAlpha = n.minAlpha ?? 1 / 255 * .5, this.enable2DGS = n.enable2DGS ?? !1, this.preBlurAmount = n.preBlurAmount ?? 0, this.blurAmount = n.blurAmount ?? .3, this.focalDistance = n.focalDistance ?? 0, this.apertureAngle = n.apertureAngle ?? 0, this.falloff = n.falloff ?? 1, this.clipXY = n.clipXY ?? 1.4, this.focalAdjustment = n.focalAdjustment ?? 1, this.sortRadial = n.sortRadial ?? !0, this.minSortIntervalMs = n.minSortIntervalMs ?? 0, this.enableLod = n.enableLod ?? !0, this.enableDriveLod = n.enableDriveLod ?? this.enableLod, this.enableLodFetching = n.enableLodFetching ?? !0, this.lodSplatCount = n.lodSplatCount, this.lodSplatScale = n.lodSplatScale ?? 1, this.lodRenderScale = n.lodRenderScale ?? 1, this.lodInflate = n.lodInflate ?? !1, this.lodTraverseMode = n.lodTraverseMode ?? "standard", this.pagedExtSplats = n.pagedExtSplats ?? !1;
		let c = tn() ? on() ? 96 : 128 : 256;
		this.maxPagedSplats = n.maxPagedSplats ?? c * 65536, this.numLodFetchers = n.numLodFetchers ?? 3, this.lodCleanupTimeoutMs = n.lodCleanupTimeoutMs ?? 3e3, this.behindFoveate = n.behindFoveate ?? .2, this.coneFov0 = n.coneFov0 ?? 90, this.coneFov = n.coneFov ?? 120, this.coneFoveate = n.coneFoveate ?? .4, this.lodRaycast = n.lodRaycast === void 0 ? tn() ? 1e4 : 25e3 : n.lodRaycast, this.lodRaycastIntervalMs = n.lodRaycastIntervalMs ?? 500, this.timer = n.timer ?? new e.Timer(), this.ownsTimer = !!n.timer;
		let l = {
			extSplats: this.accumExtSplats,
			covSplats: this.covSplats
		};
		this.display = new Ip(l), this.current = this.display, this.accumulators.push(new Ip(l)), this.accumulators.push(new Ip(l));
		let u = this.renderer.getContext().getExtension("WEBGL_provoking_vertex");
		if (u && u.provokingVertexWEBGL(u.FIRST_VERTEX_CONVENTION_WEBGL), n.target) {
			let { width: t, height: r, doubleBuffer: i, superXY: a, ...o } = n.target, s = Math.max(1, Math.min(4, a ?? 1));
			if (t * s > 8192 || r * s > 8192) throw Error("Target size too large");
			this.superXY = s;
			let c = t * s, l = r * s, u = {
				format: e.RGBAFormat,
				type: e.UnsignedByteType,
				colorSpace: e.SRGBColorSpace,
				...o
			};
			this.target = new e.WebGLRenderTarget(c, l, u), i && (this.backTarget = new e.WebGLRenderTarget(c, l, u));
		}
	}
	static makeUniforms() {
		return {
			renderSize: { value: new e.Vector2() },
			near: { value: .1 },
			far: { value: 1e3 },
			renderToViewQuat: { value: new e.Quaternion() },
			renderToViewPos: { value: new e.Vector3() },
			renderToViewBasis: { value: new e.Matrix3() },
			renderToViewOffset: { value: new e.Vector3() },
			maxStdDev: { value: 1 },
			minPixelRadius: { value: 0 },
			maxPixelRadius: { value: 512 },
			minAlpha: { value: 1 / 255 * .5 },
			enable2DGS: { value: !1 },
			lodInflate: { value: !1 },
			preBlurAmount: { value: 0 },
			blurAmount: { value: .3 },
			focalDistance: { value: 0 },
			apertureAngle: { value: 0 },
			falloff: { value: 1 },
			clipXY: { value: 1.4 },
			focalAdjustment: { value: 1 },
			encodeLinear: { value: !1 },
			ordering: {
				type: "t",
				value: t.emptyOrdering
			},
			enableExtSplats: { value: !1 },
			enableCovSplats: { value: !1 },
			extSplats: {
				type: "t",
				value: Ip.emptyTexture
			},
			extSplats2: {
				type: "t",
				value: Ip.emptyTexture
			},
			time: { value: 0 },
			deltaTime: { value: 0 },
			debugFlag: { value: !1 }
		};
	}
	dispose() {
		this.isDisposed = !0, super.dispose?.(), this.updateTimeoutId !== void 0 && (clearTimeout(this.updateTimeoutId), this.updateTimeoutId = void 0), this.sortTimeoutId !== void 0 && (clearTimeout(this.sortTimeoutId), this.sortTimeoutId = void 0), this.geometry.dispose(), this.material.dispose(), this.target &&= (this.target.dispose(), void 0), this.backTarget &&= (this.backTarget.dispose(), void 0), this.orderingTexture &&= (this.orderingTexture.dispose(), null);
		let e = /* @__PURE__ */ new Set();
		e.add(this.display), e.add(this.current);
		for (let t of this.accumulators) e.add(t);
		for (let t of e) t.dispose();
		for (let e of this.lodInstances.values()) e.texture.dispose();
		this.lodInstances.clear(), this.sortWorker &&= (this.sortWorker.dispose(), null), this.lodWorker &&= (this.lodWorker.dispose(), null), this.pager &&= (this.pager.dispose(), void 0);
	}
	dropErrorIfDisposed(e) {
		if (!this.isDisposed) throw e;
	}
	setDirty() {
		!this.isDisposed && !this.dirty && (this.dirty = !0, this.onDirty?.());
	}
	onBeforeRender(n, r, i) {
		let a = t.sparkOverride ?? this, o = n.info.render.frame, s = o !== a.lastFrame;
		if (a.lastFrame = o, a.autoUpdate && s) {
			let e = a.preUpdate && !n.xr.isPresenting, t = n.xr.isPresenting ? n.xr.getCamera() : i;
			e ? a.updateInternal({
				scene: r,
				camera: t,
				autoUpdate: !0
			}).catch((e) => a.dropErrorIfDisposed(e)) : a.updateTimeoutId === void 0 && (a.updateTimeoutId = setTimeout(() => {
				a.updateTimeoutId = void 0, a.updateInternal({
					scene: r,
					camera: t,
					autoUpdate: !0
				}).catch((e) => a.dropErrorIfDisposed(e));
			}, 1));
		}
		let c = n.getRenderTarget(), l = Vp(c), u = i.viewport ?? n.getCurrentViewport(new e.Vector4());
		if (u.z > 1 && u.w > 1) a.renderSize.set(u.z, u.w);
		else if (c) {
			if (a.renderSize.set(c.width, c.height), l && a.renderSize.x === 1 && a.renderSize.y === 1) {
				let e = n.xr.getSession()?.renderState.baseLayer;
				e && (a.renderSize.x = e.framebufferWidth, a.renderSize.y = e.framebufferHeight);
			}
		} else n.getDrawingBufferSize(a.renderSize);
		this.uniforms.renderSize.value.copy(a.renderSize);
		let d = i;
		this.uniforms.near.value = d.near, this.uniforms.far.value = d.far;
		let f = this.geometry;
		f.instanceCount = a.activeSplats;
		let p = new e.Matrix4();
		a.display.extSplats || p.makeTranslation(a.display.viewOrigin);
		let m = i.matrixWorld.clone().invert().multiply(p);
		m.decompose(this.uniforms.renderToViewPos.value, this.uniforms.renderToViewQuat.value, new e.Vector3()), this.uniforms.renderToViewBasis.value.setFromMatrix4(m), this.uniforms.maxStdDev.value = a.maxStdDev, this.uniforms.minPixelRadius.value = a.minPixelRadius, this.uniforms.maxPixelRadius.value = a.maxPixelRadius, this.uniforms.minAlpha.value = a.minAlpha, this.uniforms.enable2DGS.value = a.enable2DGS, this.uniforms.lodInflate.value = a.lodInflate, this.uniforms.preBlurAmount.value = a.preBlurAmount, this.uniforms.blurAmount.value = a.blurAmount, this.uniforms.focalDistance.value = a.focalDistance, this.uniforms.apertureAngle.value = a.apertureAngle, this.uniforms.falloff.value = a.falloff, this.uniforms.clipXY.value = a.clipXY, this.uniforms.focalAdjustment.value = a.focalAdjustment;
		let h = c === null ? n.outputColorSpace : l ? c.texture.colorSpace : e.ColorManagement.workingColorSpace;
		if (this.uniforms.encodeLinear.value = h !== e.SRGBColorSpace, this.uniforms.ordering.value = a.orderingTexture ?? t.emptyOrdering, this.uniforms.enableExtSplats.value = a.display.extSplats, this.uniforms.enableCovSplats.value = a.display.covSplats, a.display.extSplats) {
			let e = a.display.getTextures();
			this.uniforms.extSplats.value = e[0], this.uniforms.extSplats2.value = e[1];
		} else {
			let e = a.display.getTextures();
			this.uniforms.extSplats.value = e[0], this.uniforms.extSplats2.value = e[0];
		}
		this.uniforms.time.value = a.display.time, this.uniforms.deltaTime.value = a.display.deltaTime, this.uniforms.debugFlag.value = performance.now() / 1e3 % 2 < 1, a.dirty = !1;
	}
	clearSplats() {
		this.activeSplats = 0, this.display.numSplats = 0, this.setDirty();
	}
	async update({ scene: e, camera: t }) {
		await this.updateInternal({
			scene: e,
			camera: t,
			autoUpdate: !1
		});
	}
	async updateInternal({ scene: t, camera: n, autoUpdate: r }) {
		if (this.isDisposed) return;
		let i = this.renderer;
		this.ownsTimer && this.timer.update();
		let a = n.getWorldPosition(new e.Vector3()), o = n.getWorldDirection(new e.Vector3()), s = a.distanceTo(this.sortedCenter) > .001 || o.dot(this.sortedDir) < .999, c = this.accumulators.pop();
		if (!c) throw Error("No next accumulator");
		if (c === this.current) throw Error("Next accumulator is the same as the current accumulator");
		let { version: l, mappingVersion: u, visibleGenerators: d, generate: f } = c.prepareGenerate({
			renderer: i,
			scene: t,
			timer: this.timer,
			camera: n,
			sortRadial: this.sortRadial ?? !0,
			renderSize: this.renderSize,
			previous: this.current,
			lodInstances: this.enableLod ? this.lodInstances : void 0
		});
		for (let e of d) if (e instanceof yp && !e.isInitialized && !this.initWatched.has(e)) {
			this.initWatched.add(e);
			let t = () => {
				e.removeEventListener("initialized", t), this.initWatched.delete(e), this.setDirty();
			};
			e.addEventListener("initialized", t);
		}
		let p = !0, m = s || l !== this.current.version, h = u !== this.display.mappingVersion;
		this.latestMappingVersion = u, r && !m && (p = !1), h && this.sorting && (p = !1), p ? (f(), this.flushAfterGenerate && i.getContext().flush(), this.display.mappingVersion === c.mappingVersion ? (this.accumulators.push(this.display), this.display = c) : this.display !== this.current && this.accumulators.push(this.current), this.current = c, this.sortDirty = !0, this.setDirty()) : this.accumulators.push(c), this.enableDriveLod && this.driveLod({
			visibleGenerators: d,
			camera: n,
			scene: t
		}), await this.driveSort();
	}
	async driveSort() {
		if (this.isDisposed || this.sorting || !this.sortDirty || this.latestMappingVersion !== this.current.mappingVersion || this.current.mappingChanged()) return;
		this.sortTimeoutId !== void 0 && (clearTimeout(this.sortTimeoutId), this.sortTimeoutId = void 0);
		let t = performance.now(), n = this.lastSortTime ? this.lastSortTime + this.minSortIntervalMs : t;
		if (t < n) {
			this.sortTimeoutId = setTimeout(() => {
				this.sortTimeoutId = void 0, this.driveSort().catch((e) => this.dropErrorIfDisposed(e));
			}, n - t);
			return;
		}
		if (this.sorting = !0, this.sortDirty = !1, this.lastSortTime = t, this.readPause > 0 && await new Promise((e) => setTimeout(e, this.readPause)), this.isDisposed) return;
		let r = this.current;
		this.sortedCenter.copy(r.viewOrigin), this.sortedDir.copy(r.viewDirection);
		let { numSplats: i, maxSplats: a } = r, o = Math.max(1, Math.ceil(a / 16384)), s = o * 16384;
		this.maxSplats = Math.max(this.maxSplats, s);
		let c = new Uint32Array(this.maxSplats), l = Hf.ensureBuffer(a, this.readback32);
		if (this.readback32 = l, await this.readbackDepth({
			current: r,
			renderer: this.renderer,
			numSplats: i,
			readback: l
		}), this.sortPause > 0 && await new Promise((e) => setTimeout(e, this.sortPause)), this.isDisposed) return;
		this.sortWorker ||= new Wr();
		let u = await this.sortWorker.call("sortSplats32", {
			numSplats: i,
			readback: l,
			ordering: c
		});
		if (this.sortDelay > 0 && await new Promise((e) => setTimeout(e, this.sortDelay)), !this.isDisposed) {
			if (this.readback32 = u.readback, this.activeSplats = u.activeSplats, this.orderingTexture && o > this.orderingTexture.image.height && (this.orderingTexture.dispose(), this.orderingTexture = null), this.orderingTexture) {
				let e = this.renderer;
				e.properties.has(this.orderingTexture) ? Vn(e, this.orderingTexture, 4096, o, u.ordering) : this.orderingTexture.needsUpdate = !0;
			} else {
				let t = new e.DataTexture(u.ordering, 4096, o, e.RGBAIntegerFormat, e.UnsignedIntType);
				t.internalFormat = "RGBA32UI", t.needsUpdate = !0, this.orderingTexture = t;
			}
			this.current.mappingVersion === r.mappingVersion && this.current.mappingVersion !== this.display.mappingVersion && (this.accumulators.push(this.display), this.display = this.current), this.sorting = !1, this.setDirty(), this.driveSort().catch((e) => this.dropErrorIfDisposed(e));
		}
	}
	ensureLodWorker() {
		return this.lodWorker ||= new Wr(), this.lodWorker;
	}
	defaultSplatTarget() {
		return rn() ? 5e5 : sn() ? 75e4 : nn() ? 1e6 : on() ? 15e5 : 25e5;
	}
	driveLod({ visibleGenerators: t, camera: n, scene: r }) {
		let i = this.defaultSplatTarget(), a = (this.lodSplatCount ?? i) * this.lodSplatScale, o = 0;
		if (n instanceof e.PerspectiveCamera) o = 2 * (1 / n.projectionMatrix.elements[5]) / this.renderSize.y;
		else if (n instanceof e.OrthographicCamera) {
			let e = (n.top - n.bottom) / n.zoom, t = (n.right - n.left) / n.zoom, r = e / Math.max(1, this.renderSize.y), i = t / Math.max(1, this.renderSize.x);
			o = Math.min(i, r);
		}
		o *= this.lodRenderScale;
		let s = new e.Vector3(), c = new e.Quaternion();
		if (this.current.viewToWorld.decompose(s, c, new e.Vector3()), this.lodPosOverride && s.copy(this.lodPosOverride), this.lodQuatOverride && c.copy(this.lodQuatOverride).normalize(), this.lastLod) {
			this.lastLod.maxSplats !== a && (this.lodDirty = !0), Math.abs(this.lastLod.pixelScaleLimit - o) > 1e-5 * o && (this.lodDirty = !0);
			let e = s.distanceTo(this.lastLod.pos), t = Math.max(0, 1 - e / 1), n = c.dot(this.lastLod.quat);
			t * Math.max(0, 1 - (1 - n) / .01) < .999 && (this.lodDirty = !0);
		}
		let l = this.enableLod ? t.filter((e) => e instanceof yp && (e.packedSplats?.lodSplats || e.extSplats?.lodSplats || e.paged) && e.enableLod !== !1) : [], u = l.some((e) => e.paged);
		this.lodMeshes.length === l.length ? l.some((e, t) => e !== this.lodMeshes[t].mesh || e.version > this.lodMeshes[t].version) && (this.lodDirty = !0) : this.lodDirty = !0, this.lodMeshes = l.map((e) => ({
			mesh: e,
			version: e.version + 1
		})), this.lodInitQueue = [];
		let d = performance.now();
		for (let e of l) {
			let t = e.packedSplats?.lodSplats ?? e.extSplats?.lodSplats ?? e.paged;
			if (t) {
				let e = this.lodIds.get(t);
				e ? e.lastTouched = d : this.lodInitFailed.has(t) || this.lodInitQueue.push(t);
			}
		}
		this.ensureLodWorker().tryExclusive(async (e) => {
			try {
				await this.driveLodExclusive(e, {
					hasPaged: u,
					lodMeshes: l,
					viewPos: s,
					viewQuat: c,
					pixelScaleLimit: o,
					maxSplats: a
				});
			} catch (e) {
				this.dropErrorIfDisposed(e);
			} finally {
				(this.lodDirty || this.lodInitQueue.length > 0 || this.pager?.hasQueued()) && this.setDirty();
			}
		});
	}
	async driveLodExclusive(t, { hasPaged: n, lodMeshes: r, viewPos: i, viewQuat: a, pixelScaleLimit: o, maxSplats: s }) {
		if (n && !this.pager) {
			this.pager = new hp({
				renderer: this.renderer,
				extSplats: this.pagedExtSplats,
				maxSplats: this.maxPagedSplats,
				numFetchers: this.numLodFetchers,
				onUpdate: () => this.setDirty()
			});
			let { lodId: e } = await t.call("newLodTree", { capacity: this.pager.maxSplats });
			this.pagerId = e;
		}
		if (this.pager) for (let { mesh: e } of this.lodMeshes) e.paged && !e.paged.pager && (e.paged.pager = this.pager);
		if (this.lodInitQueue.length > 0) {
			let e = this.lodInitQueue;
			for (this.lodInitQueue = []; e.length > 0;) {
				let n = e.shift();
				if (n) try {
					await this.initLodTree(t, n), this.lodDirty = !0;
				} catch (e) {
					if (this.isDisposed) return;
					this.lodInitFailed.add(n), console.error("initLodTree error", e);
				}
			}
		}
		if (this.pager) {
			let e = this.pager.consumeLodTreeUpdates();
			for (let { splats: t, page: n, chunk: r, numSplats: i, lodTree: a } of e) {
				let e = this.lodIds.get(t);
				e && (a && r === 0 ? e.rootPage = n : !a && r === 0 && e.rootPage === n && (e.rootPage = void 0, t.clear()), this.lodUpdates.push({
					lodId: e.lodId,
					pageBase: n * this.pager.pageSplats,
					chunkBase: r * this.pager.pageSplats,
					count: i,
					lodTreeData: a
				}));
			}
		}
		if (this.lodUpdates.length > 0) {
			let e = this.lodUpdates;
			this.lodUpdates = [], await t.call("updateLodTrees", { ranges: e }), this.lodDirty = !0;
		}
		if (this.lodDirty) {
			let n = performance.now(), c = new e.Vector3();
			if (this.lastLod) {
				let e = Math.max(1, n - this.lastLod.timestamp);
				c.copy(i).sub(this.lastLod.pos).multiplyScalar(this.lastTraverseTime / e);
			}
			this.lastLod = {
				pos: i,
				quat: a,
				pixelScaleLimit: o,
				maxSplats: s,
				timestamp: n
			}, this.lodDirty = !1, await this.updateLodInstances(t, c, r, s, i, a, o), this.currentLod = this.lastLod, this.setDirty();
		}
		await this.cleanupLodTrees(t);
	}
	async initLodTree(e, t) {
		if (t instanceof Nf || t instanceof kp) {
			let { lodId: n } = await e.call("initLodTree", {
				numSplats: t.numSplats ?? 0,
				lodTree: t.extra.lodTree.slice()
			});
			this.lodIds.set(t, {
				lodId: n,
				lastTouched: performance.now()
			}), this.lodIdToSplats.set(n, t);
		} else {
			let { lodId: n } = await e.call("newSharedLodTree", { lodId: this.pagerId });
			this.lodIds.set(t, {
				lodId: n,
				lastTouched: performance.now()
			}), this.lodIdToSplats.set(n, t);
		}
	}
	async updateLodInstances(t, n, r, i, a, o, s) {
		let c = /* @__PURE__ */ new Map(), l = new e.Matrix4().compose(a, o, new e.Vector3().setScalar(1)), u = r.reduce((e, t) => {
			c.set(t.uuid, t);
			let n = t.matrixWorld.clone().invert().multiply(l), r = t.packedSplats?.lodSplats ?? t.extSplats?.lodSplats ?? t.paged;
			if (!r) return e;
			let i = this.lodIds.get(r);
			return !i || this.pager && t.paged && i.rootPage === void 0 || (e[t.uuid] = {
				instanceId: t.uuid,
				lodId: i.lodId,
				rootPage: i.rootPage,
				viewToObjectCols: n.elements,
				lodScale: t.lodScale,
				behindFoveate: t.behindFoveate ?? this.behindFoveate,
				coneFov0: t.coneFov0 ?? this.coneFov0,
				coneFov: t.coneFov ?? this.coneFov,
				coneFoveate: t.coneFoveate ?? this.coneFoveate
			}), e;
		}, {}), d = performance.now(), f = await t.call("traverseLodTrees", {
			maxSplats: i,
			pixelScaleLimit: s,
			lastPixelLimit: this.lastPixelLimit,
			instances: u,
			traverseMode: this.lodTraverseMode
		});
		this.lastTraverseTime = performance.now() - d;
		let { keyIndices: p, chunks: m, pixelLimit: h } = f;
		this.lastPixelLimit = h;
		let g = Object.values(p).reduce((e, { numSplats: t }) => e + t, 0);
		if (this.updateLodIndices(c, p), this.pager) {
			this.pager.processUploads();
			let t = r.map((t) => {
				if (!t.paged || !this.pager) return null;
				let n = t.getWorldPosition(new e.Vector3());
				return {
					splats: t.paged,
					distance: n.distanceTo(a)
				};
			}).filter((e) => e !== null);
			!this.pageSizeWarning && t.length > this.pager.maxPages && (this.pageSizeWarning = !0, console.warn(`# paged SplatMeshes exceeds maxPages: ${t.length} > ${this.pager.maxPages}`)), t.sort((e, t) => e.distance - t.distance), this.pager.fetchPriority = t.map(({ splats: e }) => ({
				splats: e,
				chunk: 0
			}));
			for (let [e, t] of m) {
				let n = this.lodIdToSplats.get(e);
				n instanceof Vf && t !== 0 && this.pager.fetchPriority.push({
					splats: n,
					chunk: t
				});
			}
			this.pager.autoDrive = this.enableLodFetching, this.enableLodFetching && this.pager.driveFetchers();
		}
		if (this.lodRaycast && performance.now() - this.lastLodRaycastTime >= this.lodRaycastIntervalMs) {
			this.lastLodRaycastTime = performance.now();
			let e = performance.now(), n = await t.call("traverseLodTrees", {
				maxSplats: Math.min(this.lodRaycast, Math.round(g * .1)),
				pixelScaleLimit: s,
				instances: u,
				traverseMode: this.lodTraverseMode
			});
			performance.now() - e;
			let { keyIndices: r } = n;
			Object.values(r).reduce((e, { numSplats: t }) => e + t, 0);
			for (let [e, t] of Object.entries(r)) {
				let n = c.get(e);
				n.raycastIndices = t;
			}
		}
	}
	async cleanupLodTrees(e) {
		let t = new Set(this.lodMeshes.map(({ mesh: e }) => e.packedSplats?.lodSplats ?? e.extSplats?.lodSplats ?? e.paged)), n = performance.now(), r = [];
		for (let [e, i] of this.lodIds.entries()) t.has(e) || i.lastTouched <= n - this.lodCleanupTimeoutMs && r.push({
			splats: e,
			lodId: i.lodId
		});
		for (let { splats: e, lodId: t } of r) {
			this.lodIds.delete(e), this.lodIdToSplats.delete(t);
			for (let [e, n] of this.lodInstances.entries()) n.lodId === t && (n.texture.dispose(), this.lodInstances.delete(e));
			e instanceof Vf && this.pager?.removeSplats(e);
		}
		for (let { lodId: t } of r) await e.call("disposeLodTree", { lodId: t });
	}
	updateLodIndices(t, n) {
		for (let [r, i] of Object.entries(n)) {
			let { lodId: n, numSplats: a, indices: o } = i, s = t.get(r);
			if (s.paged) s.paged.update(a, o);
			else {
				let t = this.lodInstances.get(s);
				t && o.length > t.indices.length && (t.texture.dispose(), t = void 0);
				let r = Math.ceil(o.length / 16384);
				if (t) {
					t.numSplats = a;
					let e = this.renderer;
					e.properties.has(t.texture) && Vn(e, t.texture, 4096, r, o);
				} else {
					let i = r * 16384;
					if (o.length !== i) throw Error("Indices length != capacity");
					let c = new e.DataTexture(o, 4096, r, e.RGBAIntegerFormat, e.UnsignedIntType);
					c.internalFormat = "RGBA32UI", c.needsUpdate = !0, t = {
						lodId: n,
						numSplats: a,
						indices: o,
						texture: c
					}, this.lodInstances.set(s, t);
				}
			}
			s.updateMappingVersion();
		}
	}
	async readbackDepth({ current: e, renderer: t, numSplats: n, readback: r }) {
		if (!t) throw Error("No renderer");
		if (!e.target) throw Error("No target");
		let i = Math.ceil(n / D) * D;
		if (r.byteLength < i * 4) throw Error(`Readback buffer too small: ${r.byteLength} < ${i * 4}`);
		let a = new Uint8Array(r.buffer), o = this.saveRenderState(t), s = D * O, c = 0, l = [];
		for (; c < n;) {
			let r = Math.floor(c / s), i = r * s, o = Math.min(O, Math.ceil((n - i) / D)), u = D * o * 4, d = a.subarray(i * 4, i * 4 + u);
			t.setRenderTarget(e.target, r);
			let f = t.readRenderTargetPixelsAsync(e.target, 0, 0, D, o, d, void 0, e.extSplats ? 2 : 1);
			l.push(f), this.flushAfterRead && t.getContext().flush(), c += D * o;
		}
		return this.resetRenderState(t, o), Promise.all(l).then(() => r);
	}
	saveRenderState(e) {
		return {
			target: e.getRenderTarget(),
			xrEnabled: e.xr.enabled,
			autoClear: e.autoClear
		};
	}
	resetRenderState(e, t) {
		e.setRenderTarget(t.target), e.xr.enabled = t.xrEnabled, e.autoClear = t.autoClear;
	}
	static {
		this.emptyOrdering = (() => {
			let t = /* @__PURE__ */ new Uint32Array(16384), n = new e.DataTexture(t, 4096, 1);
			return n.format = e.RGBAIntegerFormat, n.type = e.UnsignedIntType, n.internalFormat = "RGBA32UI", n.needsUpdate = !0, n;
		})();
	}
	render(e, n) {
		try {
			t.sparkOverride = this, this.renderer.render(e, n);
		} finally {
			t.sparkOverride = void 0;
		}
	}
	renderTarget({ scene: e, camera: n }) {
		let r = this.backTarget ?? this.target;
		if (!r) throw Error("No target");
		let i = this.renderer.getRenderTarget();
		try {
			this.renderer.setRenderTarget(r), t.sparkOverride = this, this.renderer.render(e, n);
		} finally {
			t.sparkOverride = void 0, this.renderer.setRenderTarget(i);
		}
		return r !== this.target && ([this.target, this.backTarget] = [this.backTarget, this.target]), r;
	}
	async readTarget() {
		if (!this.target) throw Error("Must initialize with target");
		let { width: e, height: t } = this.target, n = e * t * 4;
		(!this.superPixels || this.superPixels.length < n) && (this.superPixels = new Uint8Array(n));
		let r = this.superPixels;
		await this.renderer.readRenderTargetPixelsAsync(this.target, 0, 0, e, t, r);
		let { superXY: i } = this;
		if (i === 1) return r;
		let a = e / i, o = t / i, s = a * o * 4;
		(!this.targetPixels || this.targetPixels.length < s) && (this.targetPixels = new Uint8Array(s));
		let c = this.targetPixels, l = i * i;
		for (let t = 0; t < o; t++) {
			let n = t * a;
			for (let o = 0; o < a; o++) {
				let a = o * i, s = 0, u = 0, d = 0, f = 0;
				for (let n = 0; n < i; n++) {
					let o = (t * i + n) * e;
					for (let e = 0; e < i; e++) {
						let t = (o + a + e) * 4;
						s += r[t], u += r[t + 1], d += r[t + 2], f += r[t + 3];
					}
				}
				let p = (n + o) * 4;
				c[p] = s / l, c[p + 1] = u / l, c[p + 2] = d / l, c[p + 3] = f / l;
			}
		}
		return c;
	}
	async renderReadTarget({ scene: e, camera: t }) {
		return this.renderTarget({
			scene: e,
			camera: t
		}), this.readTarget();
	}
	static {
		this.cubeRender = null;
	}
	static {
		this.pmrem = null;
	}
	async renderCubeMap({ scene: n, worldCenter: r, size: i = 256, near: a = .1, far: o = 1e3, hideObjects: s = [], update: c = !0, filter: l = !1 }) {
		if (!t.cubeRender || t.cubeRender.target.width !== i || t.cubeRender.near !== a || t.cubeRender.far !== o) {
			t.cubeRender && t.cubeRender.target.dispose();
			let n = new e.WebGLCubeRenderTarget(i, {
				format: e.RGBAFormat,
				type: e.UnsignedByteType,
				generateMipmaps: l,
				minFilter: l ? e.LinearMipMapLinearFilter : e.LinearFilter,
				magFilter: e.LinearFilter,
				colorSpace: l ? e.LinearSRGBColorSpace : e.SRGBColorSpace
			}), r = new e.CubeCamera(a, o, n);
			t.cubeRender = {
				target: n,
				cubeCamera: r,
				near: a,
				far: o
			};
		}
		let { target: u, cubeCamera: d } = t.cubeRender;
		d.position.copy(r);
		let f = /* @__PURE__ */ new Map();
		for (let e of s) f.set(e, e.visible), e.visible = !1;
		if (c) {
			let t = new e.Camera();
			t.position.copy(r), await this.update({
				scene: n,
				camera: t
			});
		}
		try {
			t.sparkOverride = this, d.update(this.renderer, n);
		} finally {
			t.sparkOverride = void 0;
		}
		for (let [e, t] of f.entries()) e.visible = t;
		return u.texture;
	}
	async readCubeTargets() {
		if (!t.cubeRender) throw Error("No cube render");
		let e = t.cubeRender.target.texture, n = [], r = [];
		for (let i = 0; i < e.images.length; ++i) {
			let { width: a, height: o } = e.images[i], s = a * o * 4, c = new Uint8Array(s);
			r.push(c);
			let l = this.renderer.readRenderTargetPixelsAsync(t.cubeRender.target, 0, 0, a, o, c, i);
			n.push(l);
		}
		return await Promise.all(n), r;
	}
	async renderEnvMap({ scene: n, worldCenter: r, size: i = 256, near: a = .1, far: o = 1e3, hideObjects: s = [], update: c = !0 }) {
		let l = await this.renderCubeMap({
			scene: n,
			worldCenter: r,
			size: i,
			near: a,
			far: o,
			hideObjects: s,
			update: c,
			filter: !0
		});
		return t.pmrem ||= new e.PMREMGenerator(this.renderer), t.pmrem?.fromCubemap(l).texture;
	}
	recurseSetEnvMap(t, n) {
		t.traverse((t) => {
			if (t instanceof e.Mesh) {
				if (Array.isArray(t.material)) for (let r of t.material) r instanceof e.MeshStandardMaterial && (r.envMap = n);
				else t.material instanceof e.MeshStandardMaterial && (t.material.envMap = n);
			}
		});
	}
	async getLodTreeLevel(e, t, n = !1) {
		let r = this.lodInstances.get(e);
		if (!r) return null;
		let i = await this.ensureLodWorker().exclusive(async (e) => await e.call("getLodTreeLevel", {
			lodId: r.lodId,
			level: t
		}));
		if (e.packedSplats?.lodSplats) return new yp({ packedSplats: e.packedSplats.lodSplats.extractSplats(i.indices, n) });
		if (e.extSplats?.lodSplats) return new yp({ extSplats: e.extSplats.lodSplats.extractSplats(i.indices, n) });
		throw Error("Only LoD-enabled PackedSplats and ExtSplats are supported");
	}
	get premultipliedAlpha() {
		return this.material.premultipliedAlpha;
	}
	set premultipliedAlpha(e) {
		this.material.premultipliedAlpha !== e && (this.material.premultipliedAlpha = e, this.material.needsUpdate = !0);
	}
};
function Vp(e) {
	return e?.isXRRenderTarget;
}
//#endregion
//#region src/spz.ts
async function Hp(e) {
	await zr;
	let t = [], { inputs: n, clipXyz: r, maxSh: i, fractionalBits: a = 12, opacityThreshold: o, version: s } = e;
	for (let e of n) {
		let n = e.transform?.scale ?? 1, i = e.transform?.quaternion ?? [
			0,
			0,
			0,
			1
		], a = e.transform?.translate ?? [
			0,
			0,
			0
		], s = r ? [...r.min, ...r.max] : void 0, c = e.fileType;
		c || (c = wp(e.fileBytes), !c && e.pathOrUrl && (c = Ep(e.pathOrUrl)));
		let l = Kn(c, e.pathOrUrl), u = e.fileBytes, d = 1048576;
		for (let e = 0; e < u.length; e += d) l.push(u.subarray(e, Math.min(e + d, u.length)));
		let f = l.finish();
		f.transform({
			translation: a,
			rotation: i,
			scale: n,
			clip: s,
			opacityThreshold: o ?? 0
		}), t.push(f);
	}
	let c = t[0];
	for (let e = 1; e < t.length; e++) c.concat(t[e]);
	return {
		fileBytes: c.encode_to_spz(i ?? 3, a, s),
		clippedCount: 0
	};
}
async function Up(e, t, n) {
	await zr;
	let r = typeof t == "number" ? {
		maxSh: t,
		fractionalBits: n
	} : t ?? {}, i = r.maxSh ?? 3, a = r.fractionalBits ?? 12;
	if (e instanceof kp) return { fileBytes: qn(e.numSplats, e.extArrays[0], e.extArrays[1], e.extra).encode_to_spz(i, a, r.version) };
	if (e instanceof Nf) {
		if (!e.packedArray) throw Error("PackedSplats has no splat data");
		return { fileBytes: Xn(e.numSplats, e.packedArray, e.extra, e.splatEncoding).encode_to_spz(i, a, r.version) };
	}
	throw Error("writeSpz requires PackedSplats or ExtSplats");
}
//#endregion
//#region src/SplatSkinning.ts
var Wp = /* @__PURE__ */ function(e) {
	return e.DUAL_QUATERNION = "dual_quaternion", e.LINEAR_BLEND = "linear_blend", e;
}({}), Gp = class t {
	constructor(t) {
		this.mesh = t.mesh, this.numSplats = t.numSplats ?? this.mesh.numSplats, this.mode = t.mode ?? "dual_quaternion";
		let { width: n, height: r, depth: i, maxSplats: a } = W(this.numSplats);
		this.skinData = new Uint16Array(a * 4), this.skinTexture = new e.DataArrayTexture(this.skinData, n, r, i), this.skinTexture.format = e.RGBAIntegerFormat, this.skinTexture.type = e.UnsignedShortType, this.skinTexture.internalFormat = "RGBA16UI", this.skinTexture.needsUpdate = !0, this.numBones = t.numBones ?? 256, this.boneData = new Float32Array(this.numBones * 16), this.boneTexture = new e.DataTexture(this.boneData, 4, this.numBones, e.RGBAFormat, e.FloatType), this.boneTexture.internalFormat = "RGBA32F", this.boneTexture.needsUpdate = !0, this.boneRestQuatPosScale = zt(this.numBones, () => ({
			quat: new e.Quaternion(),
			pos: new e.Vector3(),
			scale: new e.Vector3()
		})), this.boneRestInvMats = this.mode === "linear_blend" ? zt(this.numBones, () => new e.Matrix4()) : [], this.uniform = new X({
			key: "skinning",
			type: Kp,
			globals: () => [qp],
			value: {
				numSplats: this.numSplats,
				numBones: this.numBones,
				skinTexture: this.skinTexture,
				boneTexture: this.boneTexture
			}
		});
	}
	modify(e) {
		if (this.mode === "linear_blend") throw Error("Linear blend skinning requires covSplats=true");
		return Yp(e, this.uniform);
	}
	modifyCov(e) {
		return this.mode === "dual_quaternion" ? Qp(e, this.uniform) : $p(e, this.uniform);
	}
	setRestQuatPos(e, n, r) {
		this.boneRestQuatPosScale[e].quat.copy(n), this.boneRestQuatPosScale[e].pos.copy(r), this.boneRestQuatPosScale[e].scale.copy(t.UNIT_SCALE), this.mode === "linear_blend" && this.boneRestInvMats[e].compose(r, n, t.UNIT_SCALE).invert(), this.setBoneQuatPos(e, n, r);
	}
	getRestQuatPos(e, t, n) {
		t.copy(this.boneRestQuatPosScale[e].quat), n.copy(this.boneRestQuatPosScale[e].pos);
	}
	setRestQuatPosScale(e, t, n, r) {
		this.boneRestQuatPosScale[e].quat.copy(t), this.boneRestQuatPosScale[e].pos.copy(n), this.boneRestQuatPosScale[e].scale.copy(r), this.mode === "linear_blend" && this.boneRestInvMats[e].compose(n, t, r).invert(), this.setBoneQuatPosScale(e, t, n, r);
	}
	getRestQuatPosScale(e, t, n, r) {
		t.copy(this.boneRestQuatPosScale[e].quat), n.copy(this.boneRestQuatPosScale[e].pos), r.copy(this.boneRestQuatPosScale[e].scale);
	}
	setRestMatrix(e, t) {
		if (this.mode !== "linear_blend") throw Error("setRestMat only supported for linear blend skinning");
		this.boneRestInvMats[e].copy(t).invert(), this.setBoneMatrix(e, t);
	}
	getRestMatrix(e, t) {
		if (this.mode !== "linear_blend") throw Error("getRestMat only supported for linear blend skinning");
		t.copy(this.boneRestInvMats[e]).invert();
	}
	setBoneQuatPos(e, n, r) {
		if (this.mode === "dual_quaternion") {
			t.relQuat.copy(this.boneRestQuatPosScale[e].quat).invert(), t.relPos.copy(r).sub(this.boneRestQuatPosScale[e].pos), t.relQuat.multiply(n), t.dual.set(t.relPos.x, t.relPos.y, t.relPos.z, 0).multiply(t.relQuat);
			let i = e * 16;
			this.boneData[i + 0] = t.relQuat.x, this.boneData[i + 1] = t.relQuat.y, this.boneData[i + 2] = t.relQuat.z, this.boneData[i + 3] = t.relQuat.w, this.boneData[i + 4] = .5 * t.dual.x, this.boneData[i + 5] = .5 * t.dual.y, this.boneData[i + 6] = .5 * t.dual.z, this.boneData[i + 7] = .5 * t.dual.w;
		} else this.setBoneQuatPosScale(e, n, r, t.UNIT_SCALE);
	}
	setBoneQuatPosScale(e, n, r, i) {
		if (this.mode === "dual_quaternion") throw Error("setBoneQuatPosScale only supported for linear blend skinning");
		t.skinMat.compose(r, n, i), this.setBoneMatrix(e, t.skinMat);
	}
	setBoneMatrix(e, n) {
		if (this.mode !== "linear_blend") throw Error("setBoneMatrix only supported for linear blend skinning");
		t.skinMat.multiplyMatrices(this.boneRestInvMats[e], n);
		let r = e * 16;
		this.boneData[r + 0] = t.skinMat.elements[0], this.boneData[r + 1] = t.skinMat.elements[1], this.boneData[r + 2] = t.skinMat.elements[2], this.boneData[r + 3] = t.skinMat.elements[4], this.boneData[r + 4] = t.skinMat.elements[5], this.boneData[r + 5] = t.skinMat.elements[6], this.boneData[r + 6] = t.skinMat.elements[8], this.boneData[r + 7] = t.skinMat.elements[9], this.boneData[r + 8] = t.skinMat.elements[10], this.boneData[r + 9] = t.skinMat.elements[12], this.boneData[r + 10] = t.skinMat.elements[13], this.boneData[r + 11] = t.skinMat.elements[14];
	}
	setSplatBones(e, t, n) {
		let r = e * 4;
		this.skinData[r + 0] = Math.min(255, Math.max(0, Math.round(n.x * 255))) + (t.x << 8), this.skinData[r + 1] = Math.min(255, Math.max(0, Math.round(n.y * 255))) + (t.y << 8), this.skinData[r + 2] = Math.min(255, Math.max(0, Math.round(n.z * 255))) + (t.z << 8), this.skinData[r + 3] = Math.min(255, Math.max(0, Math.round(n.w * 255))) + (t.w << 8);
	}
	updateBones() {
		this.boneTexture.needsUpdate = !0, this.mesh.needsUpdate = !0;
	}
	static {
		this.UNIT_SCALE = /*@__PURE__*/ new e.Vector3(1, 1, 1);
	}
	static {
		this.relQuat = /*@__PURE__*/ new e.Quaternion();
	}
	static {
		this.relPos = /*@__PURE__*/ new e.Vector3();
	}
	static {
		this.dual = /*@__PURE__*/ new e.Quaternion();
	}
	static {
		this.skinMat = /*@__PURE__*/ new e.Matrix4();
	}
}, Kp = { type: "GsplatSkinning" }, qp = /*@__PURE__*/ B("\n  struct GsplatSkinning {\n    int numSplats;\n    int numBones;\n    usampler2DArray skinTexture;\n    sampler2D boneTexture;\n  };\n"), Jp = /*@__PURE__*/ B("\n  void applyGsplatSkinning(\n    int numSplats, int numBones,\n    usampler2DArray skinTexture, sampler2D boneTexture,\n    int splatIndex, inout vec3 center, inout vec4 quaternion\n  ) {\n    if ((splatIndex < 0) || (splatIndex >= numSplats)) {\n      return;\n    }\n\n    uvec4 skinData = texelFetch(skinTexture, splatTexCoord(splatIndex), 0);\n\n    float weights[4];\n    weights[0] = float(skinData.x & 0xffu) / 255.0;\n    weights[1] = float(skinData.y & 0xffu) / 255.0;\n    weights[2] = float(skinData.z & 0xffu) / 255.0;\n    weights[3] = float(skinData.w & 0xffu) / 255.0;\n\n    uint boneIndices[4];\n    boneIndices[0] = (skinData.x >> 8u) & 0xffu;\n    boneIndices[1] = (skinData.y >> 8u) & 0xffu;\n    boneIndices[2] = (skinData.z >> 8u) & 0xffu;\n    boneIndices[3] = (skinData.w >> 8u) & 0xffu;\n\n    vec4 quat = vec4(0.0);\n    vec4 dual = vec4(0.0);\n    for (int i = 0; i < 4; i++) {\n      if (weights[i] > 0.0) {\n        int boneIndex = int(boneIndices[i]);\n        vec4 boneQuat = vec4(0.0, 0.0, 0.0, 1.0);\n        vec4 boneDual = vec4(0.0);\n        if (boneIndex < numBones) {\n          boneQuat = texelFetch(boneTexture, ivec2(0, boneIndex), 0);\n          boneDual = texelFetch(boneTexture, ivec2(1, boneIndex), 0);\n        }\n\n        if ((i > 0) && (dot(quat, boneQuat) < 0.0)) {\n          // Flip sign if next blend is pointing in the opposite direction\n          boneQuat = -boneQuat;\n          boneDual = -boneDual;\n        }\n        quat += weights[i] * boneQuat;\n        dual += weights[i] * boneDual;\n      }\n    }\n\n    // Normalize dual quaternion\n    float norm = length(quat);\n    quat /= norm;\n    dual /= norm;\n    vec3 translate = vec3(\n      2.0 * (-dual.w * quat.x + dual.x * quat.w - dual.y * quat.z + dual.z * quat.y),\n      2.0 * (-dual.w * quat.y + dual.x * quat.z + dual.y * quat.w - dual.z * quat.x),\n      2.0 * (-dual.w * quat.z - dual.x * quat.y + dual.y * quat.x + dual.z * quat.w)\n    );\n\n    center = quatVec(quat, center) + translate;\n    quaternion = quatQuat(quat, quaternion);\n  }\n");
function Yp(e, t) {
	return new L({
		inTypes: {
			gsplat: q,
			skinning: Kp
		},
		outTypes: { gsplat: q },
		globals: () => [qp, Jp],
		inputs: {
			gsplat: e,
			skinning: t
		},
		statements: ({ inputs: e, outputs: t }) => {
			let { skinning: n } = e, { gsplat: r } = t;
			return z(`
        ${r} = ${e.gsplat};
        if (isGsplatActive(${r}.flags)) {
          applyGsplatSkinning(
            ${n}.numSplats, ${n}.numBones,
            ${n}.skinTexture, ${n}.boneTexture,
            ${r}.index, ${r}.center, ${r}.quaternion
          );
        }
      `);
		}
	}).outputs.gsplat;
}
var Xp = /*@__PURE__*/ B("\n  void applyCovSplatDQSkinning(\n    int numSplats, int numBones,\n    usampler2DArray skinTexture, sampler2D boneTexture,\n    int splatIndex, inout vec3 center, inout vec3 xxyyzz, inout vec3 xyxzyz\n  ) {\n    if ((splatIndex < 0) || (splatIndex >= numSplats)) {\n      return;\n    }\n\n    uvec4 skinData = texelFetch(skinTexture, splatTexCoord(splatIndex), 0);\n\n    float weights[4];\n    weights[0] = float(skinData.x & 0xffu) / 255.0;\n    weights[1] = float(skinData.y & 0xffu) / 255.0;\n    weights[2] = float(skinData.z & 0xffu) / 255.0;\n    weights[3] = float(skinData.w & 0xffu) / 255.0;\n\n    uint boneIndices[4];\n    boneIndices[0] = (skinData.x >> 8u) & 0xffu;\n    boneIndices[1] = (skinData.y >> 8u) & 0xffu;\n    boneIndices[2] = (skinData.z >> 8u) & 0xffu;\n    boneIndices[3] = (skinData.w >> 8u) & 0xffu;\n\n    vec4 quat = vec4(0.0);\n    vec4 dual = vec4(0.0);\n    for (int i = 0; i < 4; i++) {\n      if (weights[i] > 0.0) {\n        int boneIndex = int(boneIndices[i]);\n        vec4 boneQuat = vec4(0.0, 0.0, 0.0, 1.0);\n        vec4 boneDual = vec4(0.0);\n        if (boneIndex < numBones) {\n          boneQuat = texelFetch(boneTexture, ivec2(0, boneIndex), 0);\n          boneDual = texelFetch(boneTexture, ivec2(1, boneIndex), 0);\n        }\n\n        if ((i > 0) && (dot(quat, boneQuat) < 0.0)) {\n          // Flip sign if next blend is pointing in the opposite direction\n          boneQuat = -boneQuat;\n          boneDual = -boneDual;\n        }\n        quat += weights[i] * boneQuat;\n        dual += weights[i] * boneDual;\n      }\n    }\n\n    // Normalize dual quaternion\n    float norm = length(quat);\n    quat /= norm;\n    dual /= norm;\n    vec3 translate = vec3(\n      2.0 * (-dual.w * quat.x + dual.x * quat.w - dual.y * quat.z + dual.z * quat.y),\n      2.0 * (-dual.w * quat.y + dual.x * quat.z + dual.y * quat.w - dual.z * quat.x),\n      2.0 * (-dual.w * quat.z - dual.x * quat.y + dual.y * quat.x + dual.z * quat.w)\n    );\n    mat3 basis = quaternionToMatrix(quat);\n\n    center = quatVec(quat, center) + translate;\n\n    mat3 cov = mat3(xxyyzz.x, xyxzyz.x, xyxzyz.y, xyxzyz.x, xxyyzz.y, xyxzyz.z, xyxzyz.y, xyxzyz.z, xxyyzz.z);\n    cov = basis * cov * transpose(basis);\n    xxyyzz = vec3(cov[0][0], cov[1][1], cov[2][2]);\n    xyxzyz = vec3(cov[0][1], cov[0][2], cov[1][2]);\n  }\n"), Zp = /*@__PURE__*/ B("\n  void applyCovSplatLBSkinning(\n    int numSplats, int numBones,\n    usampler2DArray skinTexture, sampler2D boneTexture,\n    int splatIndex, inout vec3 center, inout vec3 xxyyzz, inout vec3 xyxzyz\n  ) {\n    if ((splatIndex < 0) || (splatIndex >= numSplats)) {\n      return;\n    }\n\n    uvec4 skinData = texelFetch(skinTexture, splatTexCoord(splatIndex), 0);\n\n    float weights[4];\n    weights[0] = float(skinData.x & 0xffu) / 255.0;\n    weights[1] = float(skinData.y & 0xffu) / 255.0;\n    weights[2] = float(skinData.z & 0xffu) / 255.0;\n    weights[3] = float(skinData.w & 0xffu) / 255.0;\n\n    uint boneIndices[4];\n    boneIndices[0] = (skinData.x >> 8u) & 0xffu;\n    boneIndices[1] = (skinData.y >> 8u) & 0xffu;\n    boneIndices[2] = (skinData.z >> 8u) & 0xffu;\n    boneIndices[3] = (skinData.w >> 8u) & 0xffu;\n\n    mat3 basis = mat3(0.0);\n    vec3 offset = vec3(0.0);\n\n    for (int i = 0; i < 4; i++) {\n      if (weights[i] > 0.0) {\n        int boneIndex = int(boneIndices[i]);\n        if (boneIndex < numBones) {\n          vec4 v0 = texelFetch(boneTexture, ivec2(0, boneIndex), 0);\n          vec4 v1 = texelFetch(boneTexture, ivec2(1, boneIndex), 0);\n          vec4 v2 = texelFetch(boneTexture, ivec2(2, boneIndex), 0);\n          basis += weights[i] * mat3(v0.x, v0.y, v0.z, v0.w, v1.x, v1.y, v1.z, v1.w, v2.x);\n          offset += weights[i] * vec3(v2.y, v2.z, v2.w);\n        }\n      }\n    }\n\n    center = basis * center + offset;\n\n    mat3 cov = mat3(xxyyzz.x, xyxzyz.x, xyxzyz.y, xyxzyz.x, xxyyzz.y, xyxzyz.z, xyxzyz.y, xyxzyz.z, xxyyzz.z);\n    cov = basis * cov * transpose(basis);\n    xxyyzz = vec3(cov[0][0], cov[1][1], cov[2][2]);\n    xyxzyz = vec3(cov[0][1], cov[0][2], cov[1][2]);\n  }\n");
function Qp(e, t) {
	return new L({
		inTypes: {
			covsplat: J,
			skinning: Kp
		},
		outTypes: { covsplat: J },
		globals: () => [qp, Xp],
		inputs: {
			covsplat: e,
			skinning: t
		},
		statements: ({ inputs: e, outputs: t }) => {
			let { skinning: n } = e, { covsplat: r } = t;
			return z(`
        ${r} = ${e.covsplat};
        if (isCovSplatActive(${r}.flags)) {
          applyCovSplatDQSkinning(
            ${n}.numSplats, ${n}.numBones,
            ${n}.skinTexture, ${n}.boneTexture,
            ${r}.index, ${r}.center, ${r}.xxyyzz, ${r}.xyxzyz
          );
        }
      `);
		}
	}).outputs.covsplat;
}
function $p(e, t) {
	return new L({
		inTypes: {
			covsplat: J,
			skinning: Kp
		},
		outTypes: { covsplat: J },
		globals: () => [qp, Zp],
		inputs: {
			covsplat: e,
			skinning: t
		},
		statements: ({ inputs: e, outputs: t }) => {
			let { skinning: n } = e, { covsplat: r } = t;
			return z(`
        ${r} = ${e.covsplat};
        if (isCovSplatActive(${r}.flags)) {
          applyCovSplatLBSkinning(
            ${n}.numSplats, ${n}.numBones,
            ${n}.skinTexture, ${n}.boneTexture,
            ${r}.index, ${r}.center, ${r}.xxyyzz, ${r}.xyxzyz
          );
        }
      `);
		}
	}).outputs.covsplat;
}
//#endregion
//#region src/splatConstructors.ts
function em({ splats: t, extents: n, stepSize: r = 1, pointRadius: i = .01, pointShadowScale: a = 2, opacity: o = 1, color: s }) {
	let c = 1e-6, l = new e.Vector3(), u = new e.Vector3(), d = new e.Quaternion(0, 0, 0, 1);
	s ??= (e, t) => e.set(.55 + .45 * Math.cos(t.x * 1), .55 + .45 * Math.cos(t.y * 1), .55 + .45 * Math.cos(t.z * 1));
	let f = new e.Color();
	for (let e = n.min.z; e < n.max.z + c; e += r) for (let p = n.min.y; p < n.max.y + c; p += r) for (let m = n.min.x; m < n.max.x + c; m += r) {
		l.set(m, p, e);
		for (let e = 0; e < 2; ++e) u.setScalar(i * (e ? 1 : a)), e ? typeof s == "function" ? s(f, l) : f.copy(s) : f.setScalar(0), t.pushSplat(l, u, d, o, f);
	}
}
function tm({ splats: t, scale: n = .25, axisRadius: r = .0075, axisShadowScale: i = 2, origins: a = [new e.Vector3()] }) {
	let o = new e.Vector3(), s = new e.Vector3(), c = new e.Quaternion(0, 0, 0, 1), l = new e.Color();
	for (let e of a) for (let a = 0; a < 3; ++a) {
		o.set(e.x + (a === 0 ? n : 0), e.y + (a === 1 ? n : 0), e.z + (a === 2 ? n : 0));
		for (let e = 0; e < 2; ++e) s.set((a === 0 ? n : r) * (e ? 1 : i), (a === 1 ? n : r) * (e ? 1 : i), (a === 2 ? n : r) * (e ? 1 : i)), l.setRGB(e === 0 ? 0 : +(a === 0), e === 0 ? 0 : +(a === 1), e === 0 ? 0 : +(a === 2)), t.pushSplat(o, s, c, 1, l);
	}
}
function nm({ splats: t, origin: n = new e.Vector3(), radius: r = 1, maxDepth: i = 3, filter: a = null, pointRadius: o = .02, pointThickness: s = .001, color: c = new e.Color(1, 1, 1) }) {
	let l = {};
	function u(e) {
		if (a && !a(e)) return;
		let t = `${e.x},${e.y},${e.z}`;
		l[t] || (l[t] = e);
	}
	function d(t, n, r, a) {
		if (u(n), u(r), u(a), t >= i) return;
		let o = new e.Vector3().addVectors(n, r).normalize(), s = new e.Vector3().addVectors(r, a).normalize(), c = new e.Vector3().addVectors(a, n).normalize();
		d(t + 1, n, o, c), d(t + 1, o, r, s), d(t + 1, c, s, a), d(t + 1, o, s, c);
	}
	for (let t of [-1, 1]) for (let n of [-1, 1]) for (let r of [-1, 1]) d(0, new e.Vector3(t, 0, 0), new e.Vector3(0, n, 0), new e.Vector3(0, 0, r));
	let f = Object.values(l), p = new e.Vector3(o, o, s), m = new e.Quaternion(), h = typeof c == "function" ? new e.Color() : c;
	for (let i of f) m.setFromUnitVectors(new e.Vector3(0, 0, -1), i), typeof c == "function" && c(h, i), i.multiplyScalar(r), i.add(n), t.pushSplat(i, p, m, 1, h);
}
function rm({ text: t, font: n, fontSize: r, color: i, rgb: a, dotRadius: o, textAlign: s, lineHeight: c, objectScale: l }) {
	n ??= "Arial", r ??= 32, i ??= new e.Color(1, 1, 1), o ??= .8, s ??= "start", c ??= 1, l ??= 1;
	let u = t.split("\n"), d = document.createElement("canvas"), f = d.getContext("2d");
	if (!f) throw Error("Failed to create canvas context");
	f.font = `${r}px ${n}`, f.textAlign = s;
	let p = f.measureText(""), m = p.fontBoundingBoxAscent + p.fontBoundingBoxDescent, h = Infinity, g = -Infinity, _ = Infinity, v = -Infinity;
	for (let e = 0; e < u.length; ++e) {
		let t = f.measureText(u[e]), n = m * c * e;
		h = Math.min(h, -t.actualBoundingBoxLeft), g = Math.max(g, t.actualBoundingBoxRight), _ = Math.min(_, n - t.actualBoundingBoxAscent), v = Math.max(v, n + t.actualBoundingBoxDescent);
	}
	let y = Math.floor(h), b = Math.floor(_), ee = Math.ceil(g) - y, x = Math.ceil(v) - b;
	d.width = ee, d.height = x, f.font = `${r}px ${n}`, f.textAlign = s, f.textBaseline = "alphabetic", f.fillStyle = "#FFFFFF";
	for (let e = 0; e < u.length; ++e) {
		let t = m * c * e - b;
		f.fillText(u[e], -y, t);
	}
	let S = f.getImageData(0, 0, ee, x), C = new Uint8Array(S.data.buffer), te = new Nf(), w = new e.Vector3(), ne = new e.Vector3().setScalar(o * l), re = new e.Quaternion(0, 0, 0, 1);
	a ??= new e.Color(1, 1, 1);
	let ie = 0;
	for (let e = 0; e < x; ++e) for (let t = 0; t < ee; ++t) {
		let n = C[ie + 3];
		if (n > 0) {
			let r = n / 255;
			w.set(t - .5 * (ee - 1), .5 * (x - 1) - e, 0), w.multiplyScalar(l), te.pushSplat(w, ne, re, r, a);
		}
		ie += 4;
	}
	let ae = new yp({ packedSplats: te });
	return ae.recolor = i, ae;
}
function im({ url: t, dotRadius: n, subXY: r, forEachSplat: i }) {
	return n ??= .8, r = Math.max(1, Math.floor(r ?? 1)), new yp({ constructSplats: async (a) => new Promise((o, s) => {
		let c = new Image();
		c.crossOrigin = "anonymous", c.onerror = s, c.onload = () => {
			let { width: t, height: l } = c, u = document.createElement("canvas");
			u.width = t, u.height = l;
			let d = u.getContext("2d");
			if (!d) {
				s(/* @__PURE__ */ Error("Failed to create canvas context"));
				return;
			}
			d.imageSmoothingEnabled = !0, d.imageSmoothingQuality = "high";
			let f = Math.round(t / r), p = Math.round(l / r);
			d.drawImage(c, 0, 0, f, p);
			try {
				let t = d.getImageData(0, 0, f, p), r = new Uint8Array(t.data.buffer), s = new e.Vector3(), c = new e.Vector3().setScalar(n), l = new e.Quaternion(0, 0, 0, 1), u = new e.Color(), m = 0;
				for (let e = 0; e < p; ++e) for (let t = 0; t < f; ++t) {
					let o = m * 4, d = r[o + 3];
					if (d > 0) {
						let h = d / 255;
						u.set(r[o + 0] / 255, r[o + 1] / 255, r[o + 2] / 255), s.set(t - .5 * (f - 1), .5 * (p - 1) - e, 0), c.setScalar(n), l.set(0, 0, 0, 1);
						let g = !0;
						if (i) {
							let e = i(f, p, m, s, c, l, h, u);
							h = e ?? h, g = e !== null;
						}
						g && a.pushSplat(s, c, l, h, u);
					}
					m += 1;
				}
				o();
			} catch (e) {
				s(e);
			}
		}, c.src = t;
	}) });
}
//#endregion
//#region src/generators/static.ts
function am({ box: t, cells: n, dotScale: r, color: i, opacity: a }) {
	n.x = Math.max(1, Math.round(n.x)), n.y = Math.max(1, Math.round(n.y)), n.z = Math.max(1, Math.round(n.z)), a ??= 1;
	let o = n.x * n.y * n.z, s = I("int", n.x), c = I("int", n.y);
	I("int", n.z);
	let l = ia(0), u = new dp({
		numSplats: o,
		generator: R({ index: "int" }, { gsplat: q }, ({ index: o }) => {
			if (!o) throw Error("index is undefined");
			let u = _s(o, s), f = gs(o, s), p = vu({
				vectorType: "ivec3",
				x: u,
				y: _s(f, c),
				z: gs(f, c)
			}), m = sd(vu({
				vectorType: "ivec2",
				x: o,
				y: Sl(l)
			})), h = I("vec3", t.min), g = hs(I("vec3", t.max), h), _ = gs(Z(_l(p), m), I("vec3", n)), v, y, b;
			i ? (v = I("float", i.r), y = I("float", i.g), b = I("float", i.b)) : {r: v, g: y, b} = _u(_).outputs;
			let ee = vu({
				vectorType: "vec4",
				r: v,
				g: y,
				b,
				a: I("float", a)
			}), x = Z(h, Q(g, _)), S = _l(I("float", r)), C = I("vec4", new e.Quaternion(0, 0, 0, 1)), te = ii({
				flags: it("uint", "GSPLAT_FLAG_ACTIVE"),
				index: o,
				center: x,
				scales: S,
				quaternion: C,
				rgba: ee
			});
			return te = d.applyGsplat(te), { gsplat: te };
		}, { globals: () => [Y] }),
		update: ({ time: e }) => {
			l.value = e, d.update(u), u.updateVersion();
		}
	}), d = new lp();
	return u;
}
//#endregion
//#region src/generators/snow.ts
var om = {
	box: new e.Box3(new e.Vector3(-1, -1, -1), new e.Vector3(1, 1, 1)),
	density: 100,
	fallDirection: new e.Vector3(-1, -3, 1).normalize(),
	fallVelocity: .02,
	wanderScale: .04,
	wanderVariance: 2,
	color1: new e.Color(1, 1, 1),
	color2: new e.Color(.5, .5, 1),
	minScale: .001,
	maxScale: .005,
	anisoScale: new e.Vector3(1, 1, 1)
}, sm = {
	box: new e.Box3(new e.Vector3(-2, -1, -2), new e.Vector3(2, 5, 2)),
	density: 10,
	fallDirection: new e.Vector3(0, -1, 0),
	fallVelocity: 2,
	wanderScale: .1,
	wanderVariance: 1,
	color1: new e.Color(1, 1, 1),
	color2: new e.Color(.25, .25, .5),
	minScale: .005,
	maxScale: .01,
	anisoScale: new e.Vector3(.1, 1, .1)
};
function cm({ box: t, minY: n, numSplats: r, density: i, anisoScale: a, minScale: o, maxScale: s, fallDirection: c, fallVelocity: l, wanderScale: u, wanderVariance: d, color1: f, color2: p, opacity: m, onFrame: h }) {
	t ??= new e.Box3(new e.Vector3(-1, -1, -1), new e.Vector3(1, 1, 1));
	let g = (t.max.x - t.min.x) * (t.max.y - t.min.y) * (t.max.z - t.min.z);
	i ??= 100, r ??= Math.max(1, Math.min(1e6, Math.round(g * i)));
	let _ = ia(o ?? .001), v = ia(s ?? .005), y = fa((a?.clone() ?? new e.Vector3(1, 1, 1)).normalize()), b = fa((c ?? new e.Vector3(0, -1, 0)).normalize()), ee = ia(l ?? .02), x = ia(u ?? .01), S = ia(d ?? 2), C = fa(f ?? new e.Color(1, 1, 1)), te = fa(p ?? new e.Color(.5, .5, 1)), w = ia(m ?? 1), ne = ia(0), re = fa(new e.Vector3(0, 0, 0)), ie = fa(t.min), ae = fa(t.max), oe = ia(n ?? -Infinity), se = hs(ae, ie), ce = new dp({
		numSplats: r,
		generator: R({ index: "int" }, { gsplat: q }, ({ index: t }) => {
			if (!t) throw Error("index not defined");
			let n = cd(t), r = _u(n).outputs.w, i = _l(n), a = Ds(Q(r, I("float", 100)));
			a = Jd(Q(it("float", "PI"), a)), a = Z(_, Q(a, hs(v, _)));
			let o = Q(a, y), s = Ds(Q(r, I("float", 10))), c = Ds(r), l = Q(zs(C, te, c), s), u = cd(vu({
				vectorType: "ivec2",
				x: t,
				y: I("int", 6837)
			})), d = _l(u), f = Q(_u(u).outputs.w, S);
			f = Z(ne, f), i = Z(i, re);
			let p = vs(i, I("vec3", new e.Vector3(1, 1, 1)));
			i = Z(ie, Q(se, p));
			let m = I("vec4", new e.Quaternion(0, 0, 0, 1));
			d = Jd(Z(_l(f), d)), d = Q(d, x);
			let h = Z(i, d), g = _u(h).outputs.y;
			g = Ls(oe, g), h = vu({
				vector: h,
				y: g
			});
			let b = ii({
				flags: it("uint", "GSPLAT_FLAG_ACTIVE"),
				index: t,
				center: h,
				scales: o,
				quaternion: m,
				rgb: l,
				opacity: w
			});
			return b = le.applyGsplat(b), { gsplat: b };
		}, { globals: () => [Y] }),
		update: ({ object: e, time: t, deltaTime: n }) => {
			ne.value = t, le.update(ce);
			let r = b.value.clone().multiplyScalar(ee.value * n);
			re.value.add(r), e.visible = w.value > 0, h?.({
				object: e,
				time: t,
				deltaTime: n
			}), ce.updateVersion();
		}
	}), le = new lp();
	return {
		snow: ce,
		min: ie,
		max: ae,
		minY: oe,
		color1: C,
		color2: te,
		opacity: w,
		fallVelocity: ee,
		wanderVariance: S,
		wanderScale: x,
		fallDirection: b,
		minScale: _,
		maxScale: v,
		anisoScale: y
	};
}
//#endregion
//#region src/generators.ts
var lm = /* @__PURE__ */ l({
	DEFAULT_RAIN: () => sm,
	DEFAULT_SNOW: () => om,
	snowBox: () => cm,
	staticBox: () => am
});
//#endregion
//#region src/modifiers/normalColor.ts
function um(e) {
	return R({ gsplat: q }, { gsplat: q }, ({ gsplat: t }) => {
		if (!t) throw Error("No gsplat input");
		let n = ai(t), r = e.applyGsplat(t), i = ri(r).outputs.center;
		n = Fc(Ac(du(i, ai(r)), I("float", 0)), bs(n), n);
		let a = Z(Q(n, I("float", .5)), I("float", .5));
		return t = ii({
			gsplat: t,
			rgb: a
		}), { gsplat: t };
	});
}
function dm(e) {
	e.enableWorldToView = !0, e.worldModifier = um(e.context.worldToView), e.updateGenerator();
}
//#endregion
//#region src/modifiers/depthColor.ts
function fm(e, t, n, r) {
	return R({ gsplat: q }, { gsplat: q }, ({ gsplat: i }) => {
		if (!i) throw Error("No gsplat input");
		let { center: a } = ri(i).outputs;
		a = e.apply(a);
		let { z: o } = _u(a).outputs, s = ld(bs(o), t, n);
		return s = Fc(r, hs(I("float", 1), s), s), i = ii({
			gsplat: i,
			r: s,
			g: s,
			b: s
		}), { gsplat: i };
	});
}
function pm(e, t, n, r) {
	e.enableWorldToView = !0;
	let i = I("float", t), a = I("float", n), o = I("bool", r ?? !1);
	return e.worldModifier = fm(e.context.worldToView, i, a, o), e.updateGenerator(), {
		minDepth: i,
		maxDepth: a,
		reverse: o
	};
}
//#endregion
//#region src/modifiers.ts
var mm = /* @__PURE__ */ l({
	makeDepthColorModifier: () => fm,
	makeNormalColorModifier: () => um,
	setDepthColor: () => pm,
	setWorldNormalColor: () => dm
}), hm = .5, gm = .5, _m = 0, vm = {
	w: "wrist",
	t0: "thumb-metacarpal",
	t1: "thumb-phalanx-proximal",
	t2: "thumb-phalanx-distal",
	t3: "thumb-tip",
	i0: "index-finger-metacarpal",
	i1: "index-finger-phalanx-proximal",
	i2: "index-finger-phalanx-intermediate",
	i3: "index-finger-phalanx-distal",
	i4: "index-finger-tip",
	m0: "middle-finger-metacarpal",
	m1: "middle-finger-phalanx-proximal",
	m2: "middle-finger-phalanx-intermediate",
	m3: "middle-finger-phalanx-distal",
	m4: "middle-finger-tip",
	r0: "ring-finger-metacarpal",
	r1: "ring-finger-phalanx-proximal",
	r2: "ring-finger-phalanx-intermediate",
	r3: "ring-finger-phalanx-distal",
	r4: "ring-finger-tip",
	p0: "pinky-finger-metacarpal",
	p1: "pinky-finger-phalanx-proximal",
	p2: "pinky-finger-phalanx-intermediate",
	p3: "pinky-finger-phalanx-distal",
	p4: "pinky-finger-tip"
}, ym = /*@__PURE__*/ Object.keys(vm), bm = /*@__PURE__*/ ym.reduce((e, t) => e + 1, 0), xm = {
	w: 0,
	t0: 1,
	t1: 2,
	t2: 3,
	t3: 4,
	i0: 5,
	i1: 6,
	i2: 7,
	i3: 8,
	i4: 9,
	m0: 10,
	m1: 11,
	m2: 12,
	m3: 13,
	m4: 14,
	r0: 15,
	r1: 16,
	r2: 17,
	r3: 18,
	r4: 19,
	p0: 20,
	p1: 21,
	p2: 22,
	p3: 23,
	p4: 24
}, Sm = {
	w: .02,
	t0: .015,
	t1: .012,
	t2: .0105,
	t3: .0085,
	i0: .022,
	i1: .012,
	i2: .0085,
	i3: .0075,
	i4: .0065,
	m0: .021,
	m1: .012,
	m2: .008,
	m3: .0075,
	m4: .0065,
	r0: .019,
	r1: .011,
	r2: .0075,
	r3: .007,
	r4: .006,
	p0: .012,
	p1: .01,
	p2: .007,
	p3: .0065,
	p4: .0055
}, Cm = [
	[
		"w",
		"t0",
		"t1",
		"t2",
		"t3"
	],
	[
		"w",
		"i0",
		"i1",
		"i2",
		"i3",
		"i4"
	],
	[
		"w",
		"m0",
		"m1",
		"m2",
		"m3",
		"m4"
	],
	[
		"w",
		"r0",
		"r1",
		"r2",
		"r3",
		"r4"
	],
	[
		"w",
		"p0",
		"p1",
		"p2",
		"p3",
		"p4"
	]
], wm = [
	[
		8,
		10,
		8,
		6
	],
	[
		8,
		19,
		14,
		8,
		6
	],
	[
		8,
		19,
		14,
		8,
		6
	],
	[
		8,
		19,
		14,
		8,
		6
	],
	[
		8,
		19,
		14,
		8,
		6
	]
], Tm = [
	"t3",
	"i4",
	"m4",
	"r4",
	"p4"
], Em = [
	"i4",
	"m4",
	"r4",
	"p4"
], Dm = /* @__PURE__ */ function(e) {
	return e.left = "left", e.right = "right", e;
}({}), Om = Object.keys(Dm), km = class {
	constructor() {
		this.hands = {}, this.last = {}, this.values = {}, this.tests = {}, this.lastTests = {}, this.updated = !1;
	}
	update({ xr: e, xrFrame: t }) {
		let n = e.getSession();
		if (!n) return;
		let r = e.getReferenceSpace();
		if (r && t.getJointPose) {
			this.last = this.hands, this.lastTests = this.tests, this.hands = {}, this.values = {}, this.tests = {};
			for (let e of n.inputSources) {
				if (!e.hand) continue;
				let n = e.handedness;
				this.hands[n] = {};
				for (let i of ym) {
					let s = e.hand.get(vm[i]);
					if (s) {
						let e = t.getJointPose(s, r);
						if (e) {
							let { position: t, orientation: r } = e.transform;
							this.hands[n][i] = {
								position: new o(t.x, t.y, t.z),
								quaternion: new a(r.x, r.y, r.z, r.w),
								radius: e.radius || .001
							};
						}
					}
				}
			}
			for (let e of Om) for (let { key: t, value: n } of [
				{
					key: `${e}AllTips`,
					value: this.allTipsTouching(e)
				},
				{
					key: `${e}IndexThumb`,
					value: this.touching(e, "i4", e, "t3")
				},
				{
					key: `${e}MiddleThumb`,
					value: this.touching(e, "m4", e, "t3")
				},
				{
					key: `${e}RingThumb`,
					value: this.touching(e, "r4", e, "t3")
				},
				{
					key: `${e}PinkyThumb`,
					value: this.touching(e, "p4", e, "t3")
				},
				{
					key: `${e}TriTips`,
					value: this.triTipsTouching(e)
				}
			]) this.values[t] = n, this.tests[t] = n === 1 ? !0 : n === 0 ? !1 : this.lastTests[t] ?? !1;
		}
	}
	makeGhostMesh() {
		let e = new o(), n = new o(.01, .01, .01), r = new a(0, 0, 0, 1), i = new t(1, 1, 1), s = Math.PI * 3;
		new t(1, 1, 1);
		let c = 1, l = new yp({ onFrame: () => {
			if (!l.packedSplats) return;
			let t = 0;
			for (let a of Om) {
				let o = this.hands[a];
				for (let [u, d] of Cm.entries()) for (let f = 1; f < d.length; ++f) {
					let p = wm[u][f - 1] * 2, m = f + 1 === d.length, h = o?.[d[f - 1]], g = o?.[d[f]];
					for (let o = 0; o < p; ++o) {
						let u = (o + .5) / p;
						if (c = 0, h && g) {
							e.copy(h.position).lerp(g.position, u), r.copy(h.quaternion).slerp(g.quaternion, u);
							let t = Sm[d[f - 1]], o = Sm[d[f]], l = (1 - u) * t + u * o;
							m && u > .8 && (l *= Math.sqrt(1 - ((u - .8) / .2) ** 2)), n.set(.65 * l, .5 * l, .003), i.set(.55 + .45 * Math.sin(e.x * s), .55 + .45 * Math.sin(e.y * s), .55 + .45 * Math.sin(e.z * s)), a === "right" && i.set(1 - i.r, 1 - i.g, 1 - i.b), c = .75;
						}
						l.packedSplats.setSplat(t, e, n, r, c, i), t += 1;
					}
				}
			}
			l.packedSplats.numSplats = t, l.packedSplats.needsUpdate = !0, l.numSplats = t, l.updateVersion();
		} });
		return l;
	}
	distance(e, t, n, r, i = !1) {
		let a = i ? this.last[e] : this.hands[e], o = i ? this.last[n] : this.hands[n], s = a?.[t], c = o?.[r];
		return !s || !c ? Infinity : s.position.distanceTo(c.position);
	}
	separation(e, t, n, r, i = !1) {
		let a = this.distance(e, t, n, r, i);
		return a === Infinity ? Infinity : a - Sm[t] - Sm[r];
	}
	touching(e, t, n, r, i = !1) {
		let a = this.separation(e, t, n, r, i);
		return a === Infinity ? Infinity : 1 - Math.max(0, Math.min(1, a / .01 - _m));
	}
	allTipsTouching(e, t = !1) {
		return Math.min(this.touching(e, "t3", e, "i4", t), this.touching(e, "i4", e, "m4", t), this.touching(e, "m4", e, "r4", t), this.touching(e, "r4", e, "p4", t));
	}
	triTipsTouching(e, t = !1) {
		return Math.min(this.touching(e, "t3", e, "i4", t), this.touching(e, "i4", e, "m4", t), this.touching(e, "m4", e, "t3", t));
	}
}, Am = class {
	constructor({ xrHands: e, control: t, moveInertia: n, rotateInertia: r }) {
		this.lastGrip = {}, this.lastPivot = new o(), this.rotateVelocity = 0, this.velocity = new o(), this.xrHands = e, this.control = t, this.moveInertia = n ?? hm, this.rotateInertia = r ?? gm;
	}
	update(e) {
		let t = {};
		for (let e of Om) {
			let n = this.xrHands.hands[e];
			n && this.xrHands.tests[`${e}MiddleThumb`] && (t[e] = new o().add(n.t3?.position ?? new o()).add(n.i4?.position ?? new o()).add(n.m4?.position ?? new o()).add(n.r4?.position ?? new o()).add(n.p4?.position ?? new o()).multiplyScalar(1 / 5));
		}
		if (t.left && t.right && this.lastGrip.left && this.lastGrip.right) {
			let n = t.left.clone().add(t.right).multiplyScalar(.5), r = this.lastGrip.left.clone().add(this.lastGrip.right).multiplyScalar(.5);
			this.lastPivot = n;
			let i = n.clone().applyMatrix4(this.control.matrix);
			i.sub(r.clone().applyMatrix4(this.control.matrix)), i.multiplyScalar(1 / e), this.velocity.lerp(i, 1 - Math.exp(-20 * e));
			let a = Math.atan2(t.left.z - n.z, t.left.x - n.x) - Math.atan2(this.lastGrip.left.z - r.z, this.lastGrip.left.x - r.x);
			a > Math.PI ? a -= Math.PI * 2 : a < -Math.PI && (a += Math.PI * 2);
			let o = a / e, s = Math.exp(-20 * e);
			this.rotateVelocity = this.rotateVelocity * s + o * (1 - s);
		} else if (this.rotateVelocity *= Math.exp(-e / this.rotateInertia), t.left && this.lastGrip.left) {
			let n = t.left.clone().applyMatrix4(this.control.matrix);
			n.sub(this.lastGrip.left.clone().applyMatrix4(this.control.matrix)), n.multiplyScalar(1 / e), this.velocity.lerp(n, 1 - Math.exp(-20 * e));
		} else if (t.right && this.lastGrip.right) {
			let n = t.right.clone().applyMatrix4(this.control.matrix);
			n.sub(this.lastGrip.right.clone().applyMatrix4(this.control.matrix)), n.multiplyScalar(1 / e), this.velocity.lerp(n, 1 - Math.exp(-20 * e));
		} else this.velocity.multiplyScalar(Math.exp(-e / this.moveInertia));
		let n = this.lastPivot.clone().negate(), r = new i().makeTranslation(n).premultiply(new i().makeRotationY(this.rotateVelocity * e)).premultiply(new i().makeTranslation(this.lastPivot));
		this.control.matrix.multiply(r), this.control.matrix.decompose(this.control.position, this.control.quaternion, this.control.scale), this.control.updateMatrixWorld(!0), this.control.position.sub(this.velocity.clone().multiplyScalar(e)), this.lastGrip = t;
	}
}, jm = 1, Mm = 4, Nm = 2, Pm = 5, Fm = 1 / 5, Im = !1, Lm = (t, n) => t.leftIsHand ? new e.Vector3() : new e.Vector3(t.left?.axes[2] ?? 0, (t.left?.buttons[0].value ?? 0) - (t.left?.buttons[1].value ?? 0), t.left?.axes[3] ?? 0), Rm = (t, n) => t.rightIsHand ? new e.Vector3() : new e.Vector3(t.right?.axes[2] ?? 0, 0, 0), zm = (e, t) => e.rightIsHand ? !1 : e.right?.buttons[0]?.pressed ?? !1, Bm = (e, t) => e.rightIsHand ? !1 : e.right?.buttons[1]?.pressed ?? !1, Vm = /Quest|OculusBrowser|VisionOS|XRBrowser|Pico|Lynx|MagicLeap/i;
function Hm() {
	let e = navigator.userAgent ?? "";
	if (Vm.test(e)) return !1;
	if (/Android/i.test(e) || /Mobile/i.test(e)) return !0;
	let t = navigator.userAgentData;
	return t && typeof t.mobile == "boolean" ? t.mobile : !1;
}
var Um = class t {
	constructor(e) {
		this.lastControllersUpdate = 0, this.hands = [], this.renderer = e.renderer, this.xr = navigator.xr, this.mode = "initializing", this.onEnterXr = e.onEnterXr, this.onExitXr = e.onExitXr, this.enableHands = e.enableHands ?? !1, this.controllers = e.controllers, Promise.resolve().then(() => {
			if (!this.xr) {
				this.mode = "not_supported";
				return;
			}
			if (!e.allowMobileXr && Hm()) {
				this.mode = "not_supported";
				return;
			}
			this.enableHands && (this.hands = [new Zm(Dm.left), new Zm(Dm.right)]);
			let n, r;
			if (e.element ? n = e.element : e.elementId ? n = document.getElementById(e.elementId) ?? void 0 : (n = t.createButton(), r = e.button == null || typeof e.button == "boolean" ? {} : e.button), !n) throw Error("No element or button provided");
			n.style.display = "none", n.classList.add("hidden"), this.button = r, this.element = n;
			let i = e.onMouseLeaveOpacity?.toString();
			return i !== void 0 && (n.addEventListener("mouseleave", () => {
				n.style.opacity = i;
			}), n.addEventListener("mouseenter", () => {
				n.style.opacity = "";
			})), this.initializeXr(e);
		}).then(() => e.onReady?.(this.mode !== "not_supported")).catch((e) => {
			alert(`Error initializing SparkXr: ${e}`);
		});
	}
	async initializeXr(e) {
		if (!this.xr || !this.element) return;
		let t = this.element, n = {
			vr: ["immersive-vr"],
			ar: ["immersive-ar"],
			arvr: ["immersive-ar", "immersive-vr"],
			vrar: ["immersive-vr", "immersive-ar"]
		}[e.mode ?? "vrar"];
		if (!n) throw Error(`Invalid mode: ${e.mode}`);
		let r = null;
		for (let e of n) if (await this.xr.isSessionSupported(e)) {
			r = e;
			break;
		}
		if (!r) {
			this.mode = "not_supported";
			return;
		}
		this.mode = r;
		let i = e.referenceSpaceType ?? "local";
		this.renderer.xr.enabled = !0, this.renderer.xr.setReferenceSpaceType(i), e.fixedFoveation !== void 0 && this.renderer.xr.setFoveation(e.fixedFoveation);
		let a = e.frameBufferScaleFactor ?? .5;
		this.renderer.xr.setFramebufferScaleFactor(a);
		let o = e.sessionInit?.optionalFeatures ?? [];
		e.enableHands && o.push("hand-tracking");
		let s = e.sessionInit?.requiredFeatures ?? [];
		s.push(i), this.sessionInit = {
			...e.sessionInit,
			optionalFeatures: o,
			requiredFeatures: s
		}, t.addEventListener("click", () => {
			this.toggleXr();
		}), this.updateElement();
	}
	async toggleXr() {
		if (this.xr && this.sessionInit) {
			if (this.session) this.session.end();
			else try {
				let e = this.mode, t = await this.xr.requestSession(e, this.sessionInit);
				this.session = t;
				let n = () => {
					t?.removeEventListener("end", n), t?.removeEventListener("visibilitychange", i), this.session = void 0, this.updateElement(), this.onExitXr?.();
				}, r = t.visibilityState, i = () => {
					t?.visibilityState === "visible-blurred" && r === "visible" && t?.end(), r = t?.visibilityState;
				};
				return this.session?.addEventListener("end", n), this.session?.addEventListener("visibilitychange", i), await this.renderer.xr.setSession(this.session), this.onEnterXr?.();
			} catch (e) {
				console.error("Error requesting XR session", e);
				return;
			}
		}
	}
	updateElement() {
		let e = this.mode, t = this.element;
		if (t) {
			t.style.display = "", t.classList.remove("hidden");
			let n = typeof this.button == "boolean" ? {} : this.button;
			if (n) {
				if (this.session) {
					let r = (e === "immersive-vr" ? n.exitVrHtml : n.exitArHtml) ?? n.exitXrHtml, i = (e === "immersive-vr" ? n.exitVrText : n.exitArText) ?? n.exitXrText;
					r ? t.innerHTML = r : t.textContent = i || (e === "immersive-vr" ? "EXIT VR" : "EXIT AR");
				} else {
					let r = (e === "immersive-vr" ? n.enterVrHtml : n.enterArHtml) ?? n.enterXrHtml, i = (e === "immersive-vr" ? n.enterVrText : n.enterArText) ?? n.enterXrText;
					r ? t.innerHTML = r : t.textContent = i || (e === "immersive-vr" ? "ENTER VR" : "ENTER AR");
				}
				t.style.display = "";
			}
		}
	}
	static createButton() {
		let e = document.createElement("button");
		return Object.assign(e.style, {
			position: "absolute",
			bottom: "20px",
			left: "50%",
			transform: "translateX(-50%)",
			padding: "40px 40px",
			border: "2px solid #fff",
			borderRadius: "16px",
			background: "rgba(0,0,0,0.1)",
			color: "#fff",
			font: "bold 28px sans-serif",
			textAlign: "center",
			userSelect: "none",
			zIndex: "999"
		}), document.body.appendChild(e), e;
	}
	xrSupported() {
		return !!this.xr;
	}
	static {
		this.JointEnum = vm;
	}
	static {
		this.JOINT_IDS = ym;
	}
	static {
		this.NUM_JOINTS = bm;
	}
	static {
		this.JOINT_INDEX = xm;
	}
	static {
		this.JOINT_RADIUS = Sm;
	}
	static {
		this.JOINT_SEGMENTS = Cm;
	}
	static {
		this.JOINT_SEGMENT_STEPS = wm;
	}
	static {
		this.JOINT_TIPS = Tm;
	}
	static {
		this.FINGER_TIPS = Em;
	}
	static {
		this.Hand = Dm;
	}
	static {
		this.HANDS = Om;
	}
	left() {
		return this.hands[0];
	}
	right() {
		return this.hands[1];
	}
	updateControllers(t) {
		let n = t.parent, r = performance.now(), i = (r - (this.lastControllersUpdate || r)) / 1e3;
		this.lastControllersUpdate = r;
		let a = {};
		for (let e of this.renderer.xr.getSession()?.inputSources ?? []) {
			let t = e.gamepad;
			t && (e.handedness === "left" || e.handedness === "right") && (a[e.handedness] = t, e.handedness === "left" ? a.leftIsHand = !!e.hand : e.handedness === "right" && (a.rightIsHand = !!e.hand));
		}
		let o = (this.controllers?.getRotate ?? Rm)(a, this);
		if (o.multiply(new e.Vector3(this.controllers?.rotateSpeed ?? 4, this.controllers?.rotateSpeed ?? 4, this.controllers?.rollSpeed ?? 2)), o.manhattanLength() > 0) {
			o.multiplyScalar(i);
			let r = new e.Euler(-o.y, -o.x, o.z, "YXZ"), a = new e.Quaternion().setFromEuler(r), s = t.getWorldPosition(new e.Vector3());
			n.parent?.worldToLocal(s), n.position.sub(s), n.position.applyQuaternion(a), n.position.add(s), n.quaternion.premultiply(a);
		}
		let s = (this.controllers?.getMove ?? Lm)(a, this), c = this.controllers?.moveSpeed ?? 1;
		(this.controllers?.getFast ?? zm)(a, this) && (c *= 5), (this.controllers?.getSlow ?? Bm)(a, this) && (c *= Fm), this.controllers?.moveHeading ? s.applyQuaternion(t.quaternion) : this.controllers?.moveDirection && (Gm.setFromQuaternion(t.quaternion, "YXZ"), Gm.x = 0, Gm.z = 0, Km.setFromEuler(Gm), s.applyQuaternion(Km)), s.applyQuaternion(n.quaternion), s.multiplyScalar(i * c), n.position.add(s);
	}
	updateHands({ xrFrame: t }) {
		let n = this.renderer.xr.getSession();
		if (!n) return;
		let r = this.renderer.xr.getReferenceSpace();
		if (r && t.getJointPose) {
			for (let e of this.hands) e && (e.lastJoints = e.joints, e.joints = void 0);
			for (let i of n.inputSources) {
				if (!i.hand) continue;
				let n = i.handedness, a = this.hands[n === Dm.left ? 0 : 1];
				if (a) for (let n of ym) {
					let o = i.hand.get(vm[n]);
					if (o) {
						let i = t.getJointPose(o, r);
						if (i) {
							let { position: t, orientation: r } = i.transform;
							a.joints ||= {}, a.joints[n] = {
								position: new e.Vector3(t.x, t.y, t.z),
								quaternion: new e.Quaternion(r.x, r.y, r.z, r.w),
								radius: Sm[n]
							};
						}
					}
				}
			}
		}
	}
	makeJointSplats(e) {
		let t = new rh(e);
		return t.onFrame = () => {
			let n = this.hands[e === Dm.left ? 0 : 1]?.joints;
			t.updateJoints(n);
		}, t;
	}
	snapshotHands(e) {
		return {
			time: e,
			hands: [this.hands[0]?.snapshotJoints(), this.hands[1]?.snapshotJoints()]
		};
	}
}, Wm = (e) => Math.round(e * 1e4) / 1e4, Gm = new e.Euler(0, 0, 0, "YXZ"), Km = new e.Quaternion(), qm = new e.Quaternion();
function Jm(e, t) {
	if (!e.length) return null;
	let n = e[0], r = e[e.length - 1];
	if (t < n.time || t > r.time) return null;
	let i = Qm(e, t);
	if (i === -1) return null;
	let a = e[i], o = e[i + 1];
	if (!o) return Xm(a, t);
	let s = o.time - a.time;
	return Ym(a, o, s > 0 ? (t - a.time) / s : 0, t);
}
function Ym(e, t, n, r) {
	let i = Math.max(e.hands.length, t.hands.length);
	return {
		time: r,
		hands: Array.from({ length: i }, (r, i) => $m(e.hands[i], t.hands[i], n))
	};
}
function Xm(e, t) {
	return {
		time: t,
		hands: e.hands.map((e) => th(e))
	};
}
var Zm = class t {
	constructor(e) {
		this.hand = e;
	}
	static newFromSnapshot(n, r) {
		let i = new t(n);
		i.joints = {};
		for (let t of ym) {
			let n = r[t];
			n && (i.joints[t] = {
				position: new e.Vector3(n.pos[0], n.pos[1], n.pos[2]),
				quaternion: new e.Quaternion(n.quat[0], n.quat[1], n.quat[2], n.quat[3]),
				radius: n.radius
			});
		}
		return i;
	}
	valid() {
		return !!this.joints;
	}
	snapshotJoints() {
		if (!this.joints) return;
		let e = {};
		for (let t of ym) {
			let n = this.joints[t];
			n && (e[t] = {
				pos: n.position.toArray().map(Wm),
				quat: n.quaternion.toArray().map(Wm),
				radius: Wm(n.radius)
			});
		}
		return e;
	}
	toFlatArray() {
		if (!this.joints) return;
		let e = /* @__PURE__ */ new Float32Array(176);
		e[0] = this.hand === Dm.left ? 0 : 1;
		let t = 1;
		for (let n of ym) {
			let r = this.joints[n];
			r && (e[t] = r.position.x, e[t + 1] = r.position.y, e[t + 2] = r.position.z, e[t + 3] = r.quaternion.x, e[t + 4] = r.quaternion.y, e[t + 5] = r.quaternion.z, e[t + 6] = r.quaternion.w), t += 7;
		}
		return e;
	}
};
function Qm(e, t) {
	let n = 0, r = e.length - 1;
	for (; n <= r;) {
		let i = n + r >> 1;
		e[i].time <= t ? n = i + 1 : r = i - 1;
	}
	return r;
}
function $m(e, t, n = 0) {
	if (!e || !t) return;
	let r = {};
	for (let i of ym) {
		let a = eh(e[i], t[i], n);
		a && (r[i] = a);
	}
	return r;
}
function eh(e, t, n = 0) {
	if (e && t) return {
		pos: e.pos.map((e, r) => e + (t.pos[r] - e) * n),
		quat: Km.fromArray(e.quat).slerp(qm.fromArray(t.quat), n).toArray(),
		radius: e.radius + (t.radius - e.radius) * n
	};
}
function th(e) {
	if (!e) return;
	let t = {};
	for (let n of ym) {
		let r = e[n];
		r && (t[n] = nh(r));
	}
	return t;
}
function nh(e) {
	return {
		pos: [...e.pos],
		quat: [...e.quat],
		radius: e.radius
	};
}
var rh = class extends yp {
	constructor(t) {
		super({}), this.scratchCenter = new e.Vector3(), this.scratchQuat = new e.Quaternion(0, 0, 0, 1), this.scratchScales = new e.Vector3().setScalar(.01), this.scratchColor = new e.Color(1, 1, 1), this.hand = t;
	}
	updateJoints(e) {
		if (this.visible = !1, !e || !this.packedSplats) return;
		this.visible = !0;
		let t = 0;
		for (let n of ym) {
			let r = e[n];
			r && (this.scratchCenter.copy(r.position), this.scratchQuat.copy(r.quaternion), this.scratchScales.set(r.radius, .75 * r.radius, 1.5 * r.radius), this.packedSplats.setSplat(t, this.scratchCenter, this.scratchScales, this.scratchQuat, .75, this.scratchColor), t += 1);
		}
		this.packedSplats.numSplats = t, this.packedSplats.needsUpdate = !0, this.numSplats = t, this.updateVersion();
	}
}, ih = 1, ah = 2, oh = .002, sh = .006, ch = .0015, lh = .15, uh = .15, dh = .1, fh = 2, ph = 0, mh = 500, hh = 500, gh = 200, _h = 400, vh = 25, yh = 1e-4, bh = {
	KeyW: new e.Vector3(0, 0, -1),
	KeyS: new e.Vector3(0, 0, 1),
	KeyA: new e.Vector3(-1, 0, 0),
	KeyD: new e.Vector3(1, 0, 0),
	KeyE: new e.Vector3(0, 1, 0),
	KeyQ: new e.Vector3(0, -1, 0)
}, xh = {
	ArrowUp: new e.Vector3(0, 0, -1),
	ArrowDown: new e.Vector3(0, 0, 1),
	ArrowLeft: new e.Vector3(-1, 0, 0),
	ArrowRight: new e.Vector3(1, 0, 0),
	PageUp: new e.Vector3(0, 1, 0),
	PageDown: new e.Vector3(0, -1, 0)
};
new e.Vector3(0, 0, 1), new e.Vector3(0, 0, -1);
var Sh = {
	Home: new e.Vector3(0, -1, 0),
	End: new e.Vector3(0, 1, 0),
	Insert: new e.Vector3(-1, 0, 0),
	Delete: new e.Vector3(1, 0, 0)
}, Ch = new e.Vector3(0, 1, 0);
function wh(t) {
	let n = t.up.clone().normalize();
	if (t.parent) {
		let r = new e.Quaternion();
		t.parent.getWorldQuaternion(r), n.applyQuaternion(r.invert()).normalize();
	}
	return new e.Quaternion().setFromUnitVectors(Ch, n);
}
function Th(t) {
	let n = t.quaternion.clone();
	return new e.Euler().setFromQuaternion(n.premultiply(wh(t).invert()), "YXZ");
}
var Eh = class {
	constructor({ canvas: e }) {
		this.lastTime = 0, this.fpsMovement = new Dh({}), this.pointerControls = new kh({ canvas: e });
	}
	update(e, t) {
		let n = performance.now(), r = (n - (this.lastTime || n)) / 1e3;
		this.lastTime = n;
		let i = this.fpsMovement.update(r, e);
		return this.pointerControls.update(r, e, t) && (i = !0), i;
	}
}, Dh = class {
	constructor({ moveSpeed: t, rollSpeed: n, stickThreshold: r, rotateSpeed: i, keycodeMoveMapping: a, keycodeRotateMapping: o, gamepadMapping: s, capsMultiplier: c, shiftMultiplier: l, ctrlMultiplier: u, xr: d } = {}) {
		this.enable = !0, this.extraMove = new e.Vector3(), this.moveSpeed = t ?? ih, this.rollSpeed = n ?? ah, this.stickThreshold = r ?? dh, this.rotateSpeed = i ?? fh, this.keycodeMoveMapping = a ?? {
			...bh,
			...xh
		}, this.keycodeRotateMapping = o ?? { ...Sh }, this.gamepadMapping = s ?? {
			4: "rollLeft",
			5: "rollRight",
			6: "ctrl",
			7: "shift"
		}, this.capsMultiplier = c ?? 10, this.shiftMultiplier = l ?? 5, this.ctrlMultiplier = u ?? 1 / 5, this.xr = d, this.keydown = {}, this.keycode = {}, document.addEventListener("keydown", (e) => {
			this.keydown[e.key] = !0, this.keycode[e.code] = !0;
		}), document.addEventListener("keyup", (e) => {
			this.keydown[e.key] = !1, this.keycode[e.code] = !1;
		}), window.addEventListener("blur", () => {
			this.keydown = {}, this.keycode = {};
		});
	}
	update(t, n) {
		if (!this.enable) return !1;
		let r = [new e.Vector2(), new e.Vector2()], i = navigator.getGamepads()[0];
		i && (r[0].set(i.axes[0], i.axes[1]), r[1].set(i.axes[2], i.axes[3]));
		let a = i?.buttons.map((e) => e.pressed) || [], o = Array.from(this.xr?.getSession()?.inputSources ?? []);
		for (let e of o) {
			let t = e.gamepad;
			if (t) switch (e.handedness) {
				case "none":
					r[0].x += t.axes[0], r[0].y += t.axes[1], r[1].x += t.axes[2], r[1].y += t.axes[3];
					break;
				case "left":
					r[0].x += t.axes[2], r[0].y += t.axes[3];
					break;
				case "right": r[1].x += t.axes[2], r[1].y += t.axes[3];
			}
		}
		for (let e of r) e.x = Math.abs(e.x) >= this.stickThreshold ? e.x : 0, e.y = Math.abs(e.y) >= this.stickThreshold ? e.y : 0;
		let s = new e.Vector3(r[1].x, r[1].y, 0);
		for (let [e, t] of Object.entries(this.keycodeRotateMapping)) this.keycode[e] && s.add(t);
		for (let e in this.gamepadMapping) if (a[Number.parseInt(e)]) switch (this.gamepadMapping[e]) {
			case "rollLeft":
				s.z += 1;
				break;
			case "rollRight": --s.z;
		}
		s.multiply(new e.Vector3(this.rotateSpeed, this.rotateSpeed, this.rollSpeed));
		let c = s.length() > yh;
		if (s.manhattanLength() > 0) {
			s.multiplyScalar(t);
			let e = Th(n);
			e.y -= s.x, e.x = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, e.x - s.y)), e.z = Math.max(-Math.PI, Math.min(Math.PI, e.z + s.z)), n.quaternion.setFromEuler(e).premultiply(wh(n));
		}
		let l = new e.Vector3(r[0].x, 0, r[0].y);
		l.add(this.extraMove);
		for (let [e, t] of Object.entries(this.keycodeMoveMapping)) this.keycode[e] && l.add(t);
		let u = 1;
		this.keydown.CapsLock && (u *= this.capsMultiplier), (this.keycode.ShiftLeft || this.keycode.ShiftRight) && (u *= this.shiftMultiplier), (this.keycode.ControlLeft || this.keycode.ControlRight) && (u *= this.ctrlMultiplier);
		for (let e in this.gamepadMapping) if (a[Number.parseInt(e)]) switch (this.gamepadMapping[e]) {
			case "shift":
				u *= this.shiftMultiplier;
				break;
			case "ctrl": u *= this.ctrlMultiplier;
		}
		return l.length() > yh && (c = !0), l.applyQuaternion(n.quaternion), n.position.add(l.multiplyScalar(this.moveSpeed * u * t)), c;
	}
};
function Oh(t, n) {
	let r = t.clone(), i = n.parent;
	if (i) {
		let t = new e.Quaternion();
		i.getWorldQuaternion(t), r.applyQuaternion(t.invert());
	}
	return r;
}
var kh = class {
	constructor({ canvas: t, rotateSpeed: n, slideSpeed: r, scrollSpeed: i, swapRotateSlide: a, reverseRotate: o, reverseSlide: s, reverseSwipe: c, reverseScroll: l, moveInertia: u, rotateInertia: d, pointerRollScale: f, doublePress: p, pressMoveDelayMs: m, pressMoveAccelMs: h, pressMoveSpeed: g, doublePressMoveSpeed: _, triplePressMoveSpeed: v, pressMoveCenter: y }) {
		this.enable = !0, this.canvas = t, this.rotateSpeed = n ?? oh, this.slideSpeed = r ?? sh, this.scrollSpeed = i ?? ch, this.swapRotateSlide = a ?? !1, this.reverseRotate = o ?? (nn() || on()), this.reverseSlide = s ?? !1, this.reverseSwipe = c ?? !1, this.reverseScroll = l ?? !1, this.moveInertia = u ?? uh, this.rotateInertia = d ?? lh, this.pointerRollScale = f ?? ph, this.doublePress = p ?? (() => {}), this.doublePressLimitMs = _h, this.doublePressDistance = vh, this.pressMoveDelayMs = m ?? mh, this.pressMoveAccelMs = h ?? hh, this.pressMoveSpeed = g ?? 0, this.doublePressMoveSpeed = _ ?? this.pressMoveSpeed * 5, this.triplePressMoveSpeed = v ?? this.doublePressMoveSpeed * 5, this.pressMoveCenter = y ?? !0, this.doublePressed = void 0, this.triplePressed = !1, this.lastUp = null, this.lastLastUp = null, this.rotating = null, this.sliding = null, this.lastDown = null, this.dualPress = !1, this.scroll = new e.Vector3(), this.rotateVelocity = new e.Vector3(), this.moveVelocity = new e.Vector3(), t.addEventListener("pointerdown", (e) => {
			let n = this.getPointerPosition(e), r = n.clone(), i = n.clone(), a = !this.swapRotateSlide && !this.rotating && (e.pointerType !== "mouse" || e.button === 0) || this.swapRotateSlide && this.sliding && !this.rotating && (e.pointerType !== "mouse" || e.button === 1), { pointerId: o } = e, s = performance.now();
			if (a) this.rotating = {
				initial: r,
				last: i,
				position: n,
				pointerId: o,
				timeStamp: s
			}, this.lastDown = this.rotating, t.setPointerCapture(e.pointerId), this.dualPress = !1;
			else if (!this.sliding) {
				let a = e.pointerType === "mouse" ? e.button : void 0;
				this.sliding = {
					initial: r,
					last: i,
					position: n,
					pointerId: o,
					button: a,
					timeStamp: s
				}, this.lastDown = this.sliding, t.setPointerCapture(e.pointerId), this.dualPress = this.rotating != null && s - this.rotating.timeStamp < gh;
			}
			if (this.lastUp) {
				let e = this.lastUp.position.distanceTo(n), t = s - this.lastUp.timeStamp;
				if (e < this.doublePressDistance && t < this.doublePressLimitMs && (this.doublePressed = performance.now(), this.triplePressed = !1, this.lastLastUp)) {
					let e = this.lastLastUp.position.distanceTo(this.lastUp.position), t = this.lastUp.timeStamp - this.lastLastUp.timeStamp;
					e < this.doublePressDistance && t < this.doublePressLimitMs && (this.triplePressed = !0);
				}
			}
		});
		let b = (e) => {
			this.rotating?.pointerId === e.pointerId ? (this.rotating = null, t.releasePointerCapture(e.pointerId), this.dualPress && this.sliding && (t.releasePointerCapture(this.sliding.pointerId), this.sliding = null)) : this.sliding?.pointerId === e.pointerId && (this.sliding = null, t.releasePointerCapture(e.pointerId), this.dualPress && this.rotating && (t.releasePointerCapture(this.rotating.pointerId), this.rotating = null)), this.doublePressed = void 0, this.triplePressed = !1;
			let n = this.getPointerPosition(e), r = this.lastUp;
			this.lastLastUp = this.lastUp;
			let i = performance.now();
			if (this.lastUp = {
				position: n,
				timeStamp: i
			}, r && r.position.distanceTo(n) < this.doublePressDistance) {
				let e = i - r.timeStamp;
				e < this.doublePressLimitMs && this.doublePress({
					position: n,
					intervalMs: e
				});
			}
		};
		document.addEventListener("pointerup", b), document.addEventListener("pointercancel", b), document.addEventListener("pointermove", (e) => {
			this.rotating?.pointerId === e.pointerId ? this.rotating.position = this.getPointerPosition(e) : this.sliding?.pointerId === e.pointerId && (this.sliding.position = this.getPointerPosition(e));
		}), t.addEventListener("contextmenu", (e) => {
			e.preventDefault();
		}), t.addEventListener("wheel", (t) => {
			this.scroll.add(new e.Vector3(t.deltaX, t.deltaY, t.deltaZ)), t.preventDefault();
		});
	}
	getPointerPosition(t) {
		let n = this.canvas.getBoundingClientRect();
		return new e.Vector2(t.clientX - n.left, t.clientY - n.top);
	}
	update(t, n, r) {
		if (!this.enable || !(t > 0)) return !1;
		let i = performance.now(), a = !1;
		if (this.dualPress && this.rotating && this.sliding) {
			let i = [this.rotating.position.clone().sub(this.rotating.last), this.sliding.position.clone().sub(this.sliding.last)], o = i[0].dot(i[1]);
			if (o >= .2) {
				let r = i[0].clone().add(i[1]), o = new e.Vector3(r.x, -r.y, 0);
				o.multiplyScalar(this.slideSpeed * (this.reverseSwipe ? 1 : -1)), o.applyQuaternion(n.quaternion), n.position.add(o), this.moveVelocity = o.clone().multiplyScalar(1 / t), o.length() > yh && (a = !0);
			} else if (o <= -.2) {
				let o = this.sliding.last.clone().sub(this.rotating.last), s = o.length();
				o.multiplyScalar(1 / s).normalize();
				let c = new e.Vector2(-o.y, o.x), l = [i[0].dot(o), i[1].dot(o)], u = [i[0].dot(c), i[1].dot(c)], d = this.rotating.last.clone().add(this.sliding.last).multiplyScalar(.5), f = new e.Vector3(), p = r ?? (n instanceof e.Camera ? n : void 0);
				if (p) {
					let t = new e.Vector2(d.x / this.canvas.clientWidth * 2 - 1, -(d.y / this.canvas.clientHeight) * 2 + 1), r = new e.Raycaster();
					r.setFromCamera(t, p), f = Oh(r.ray.direction, n);
				}
				let m = l[1] - l[0], h = f.multiplyScalar(m * this.slideSpeed);
				n.position.add(h), this.moveVelocity = h.clone().multiplyScalar(1 / t), h.length() > yh && (a = !0);
				let g = [Math.atan(u[0] / (-.5 * s)), Math.atan(u[1] / (.5 * s))], _ = .5 * (g[0] + g[1]) * this.pointerRollScale, v = Th(n);
				v.z = Math.max(-Math.PI, Math.min(Math.PI, v.z + .5 * _)), n.quaternion.setFromEuler(v).premultiply(wh(n)), Math.abs(_) > yh && (a = !0);
			}
			this.rotating.last.copy(this.rotating.position), this.sliding.last.copy(this.sliding.position);
		} else {
			let o = new e.Vector3();
			if (this.rotating && !this.dualPress) {
				let e = this.rotating.position.clone().sub(this.rotating.last);
				this.rotating.last.copy(this.rotating.position), o.set(e.x, e.y, 0), o.multiplyScalar(this.rotateSpeed * (this.reverseRotate ? -1 : 1)), this.rotateVelocity = o.clone().multiplyScalar(1 / t), o.length() > yh && (a = !0);
			} else this.rotateVelocity.multiplyScalar(Math.exp(-t / this.rotateInertia)), o.addScaledVector(this.rotateVelocity, t), this.rotateVelocity.length() * .1 > yh && (a = !0);
			let s = Th(n);
			if (s.y -= o.x, s.x = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, s.x - o.y)), s.z *= Math.exp(-0 * t), n.quaternion.setFromEuler(s).premultiply(wh(n)), this.sliding && !this.dualPress) {
				let r = this.sliding.position.clone().sub(this.sliding.last);
				this.sliding.last.copy(this.sliding.position);
				let i = this.sliding.button === 2 ? new e.Vector3(r.x, -r.y, 0) : new e.Vector3(r.x, 0, r.y);
				i.multiplyScalar(this.slideSpeed * (this.reverseSlide ? -1 : 1)), i.applyQuaternion(n.quaternion), n.position.add(i), this.moveVelocity = i.clone().multiplyScalar(1 / t), i.length() > yh && (a = !0);
			} else {
				let o = new e.Vector3();
				if (this.sliding || this.rotating) {
					let t = this.lastDown?.last ?? new e.Vector2(), a = r ?? (n instanceof e.Camera ? n : void 0);
					if (a) {
						let r = this.pressMoveCenter ? new e.Vector2(0, 0) : new e.Vector2(t.x / this.canvas.clientWidth * 2 - 1, -(t.y / this.canvas.clientHeight) * 2 + 1), i = new e.Raycaster();
						i.setFromCamera(r, a), o.copy(Oh(i.ray.direction, n)).normalize();
					}
					if (this.doublePressed) {
						this.pressHeld = !1;
						let e = (performance.now() - this.doublePressed) / this.pressMoveAccelMs;
						e = Math.max(0, Math.min(1, e)), o.multiplyScalar((this.triplePressed ? this.triplePressMoveSpeed : this.doublePressMoveSpeed) * e);
					} else {
						let e = 0;
						this.lastDown && (e = (i - (this.lastDown?.timeStamp ?? i) - this.pressMoveDelayMs) / this.pressMoveAccelMs, this.lastDown.position.distanceTo(this.lastDown.initial) < this.doublePressDistance ? this.pressHeld === void 0 && e > 0 && (this.pressHeld = !0) : this.pressHeld === void 0 && (this.pressHeld = !1)), this.pressHeld ? o.multiplyScalar(this.pressMoveSpeed * Math.max(0, Math.min(1, e))) : o.set(0, 0, 0);
					}
				} else this.pressHeld = void 0;
				let s = Math.exp(-t / this.moveInertia);
				this.moveVelocity.lerpVectors(o, this.moveVelocity, s), n.position.addScaledVector(this.moveVelocity, t), this.moveVelocity.length() * .1 > yh && (a = !0);
			}
		}
		let o = this.scroll.multiplyScalar(this.scrollSpeed);
		return o.set(o.x, o.z, o.y), this.reverseScroll && o.multiplyScalar(-1), o.applyQuaternion(n.quaternion), n.position.add(o), o.length() > yh && (a = !0), this.scroll.set(0, 0, 0), a;
	}
}, Ah = "\nprecision highp float;\nprecision highp int;\n\n#include <splatDefines>\n\nuniform float near;\nuniform float far;\nuniform mat4 projectionMatrix;\nuniform bool encodeLinear;\nuniform float time;\nuniform bool debugFlag;\nuniform float maxStdDev;\nuniform float minAlpha;\nuniform bool disableFalloff;\nuniform float falloff;\n\nuniform vec3 diskCenter;\nuniform vec3 diskNormal;\nuniform float diskRadius;\nuniform bool diskTwoSided;\n\nout vec4 fragColor;\n\nin vec4 vRgba;\nin vec2 vSplatUv;\nin vec3 vNdc;\nflat in uint vSplatIndex;\nflat in float adjustedStdDev;\n\nvoid main() {\n    if (diskRadius != 0.0) {\n        // Portal rendering:\n        // - diskRadius > 0: render \"behind portal\" only through the disk (discard outside or in-front-of plane).\n        // - diskRadius < 0: render \"in front of portal\" everywhere, but discard fragments behind the plane when looking through the disk.\n\n        // View ray direction from NDC (view space is -Z forward).\n        vec3 viewDir = normalize(vec3(\n            vNdc.x / projectionMatrix[0][0],\n            vNdc.y / projectionMatrix[1][1],\n            -1.0\n        ));\n\n        // Reconstruct view-space *axial* depth (-viewPos.z) from NDC Z.\n        float ndcZ = vNdc.z;\n        float depth = (2.0 * near * far) / (far + near - ndcZ * (far - near));\n        // Convert axial depth to ray-parameter t (viewPos = t * viewDir).\n        float rayT = depth / max(1e-6, -viewDir.z);\n\n        float radius = abs(diskRadius);\n        float radius2 = radius * radius;\n        bool renderBehind = (diskRadius > 0.0);\n\n        vec3 diskN = normalize(diskNormal);\n\n        // Ray-plane intersection for plane (diskCenter, diskN), with ray origin at (0,0,0).\n        float denom = dot(viewDir, diskN);\n        bool allowPortal = diskTwoSided ? (abs(denom) > 1e-6) : (denom < -1e-6);\n\n        bool hitsDisk = false;\n        float t = 0.0;\n        if (allowPortal) {\n            t = dot(diskCenter, diskN) / denom;\n            if (t > 0.0) {\n                vec3 q = t * viewDir - diskCenter;\n                hitsDisk = (dot(q, q) <= radius2);\n            }\n        }\n\n        // Small bias to avoid flicker at the plane.\n        float eps = 1e-4 * max(1.0, abs(t));\n\n        if (renderBehind) {\n            // Behind-pass: only render through the portal disk, and only behind the plane along the ray.\n            if (!hitsDisk) discard;\n            if (rayT <= t + eps) discard;\n        } else {\n            // Front-pass: render everything, except when the ray goes through the disk, discard what's behind the plane.\n            if (hitsDisk && (rayT >= t - eps)) discard;\n        }\n    }\n\n    vec4 rgba = vRgba;\n\n    float z2 = dot(vSplatUv, vSplatUv);\n    if (z2 > (adjustedStdDev * adjustedStdDev)) {\n        discard;\n    }\n\n    float a = rgba.a;\n    float shifted = sqrt(z2) - max(0.0, a - 1.0);\n    float exponent = -0.5 * max(1.0, a) * sqr(max(0.0, shifted));\n    rgba.a = min(1.0, a) * exp(exponent);\n\n    if (rgba.a < minAlpha) {\n        discard;\n    }\n    if (encodeLinear) {\n        rgba.rgb = srgbToLinear(rgba.rgb);\n    }\n\n    #ifdef PREMULTIPLIED_ALPHA\n        fragColor = vec4(rgba.rgb * rgba.a, rgba.a);\n    #else\n        fragColor = rgba;\n    #endif\n}\n", jh = class {
	constructor(t) {
		this.portalPairs = [], this.lastCameraWorld = new e.Vector3().setScalar(NaN), this.prefetchActive = !1, this.scratch = {
			quat: new e.Quaternion(),
			scale: new e.Vector3(),
			center0: new e.Vector3(),
			center1: new e.Vector3(),
			normal0: new e.Vector3(),
			normal1: new e.Vector3(),
			centerT: new e.Vector3(),
			normalT: new e.Vector3(),
			prevCameraWorld: new e.Vector3(),
			currCameraWorld: new e.Vector3(),
			hit: new e.Vector3(),
			offset: new e.Vector3(),
			camWorld: new e.Matrix4(),
			newCamWorld: new e.Matrix4(),
			invCamLocal: new e.Matrix4(),
			newLocalFrame: new e.Matrix4(),
			cameraWorldPos: new e.Vector3(),
			viewDir: new e.Vector3(),
			portalCenter: new e.Vector3(),
			toPortal: new e.Vector3()
		}, this.renderer = t.renderer, this.scene = t.scene, this.camera = t.camera, this.localFrame = t.localFrame, this.defaultPortalRadius = t.defaultPortalRadius ?? 1, this.portalCrossEps = t.portalCrossEps ?? 1e-6;
		let n = t.sparkOptions ?? {};
		this.portalRenderer = new Bp({
			renderer: this.renderer,
			extraUniforms: {
				diskCenter: { value: new e.Vector3() },
				diskNormal: { value: new e.Vector3() },
				diskRadius: { value: 0 },
				diskTwoSided: { value: !1 }
			},
			fragmentShader: Ah,
			...n
		}), this.scene.add(this.portalRenderer), this.behindRenderer = new Bp({
			renderer: this.renderer,
			enableDriveLod: !1,
			...n
		}), this.camera2 = this.camera.clone(), this.scene.add(this.camera2);
	}
	addPortalPair(t) {
		let n = {
			entryPortal: new e.Object3D(),
			exitPortal: new e.Object3D(),
			radius: t?.radius ?? this.defaultPortalRadius,
			onCross: t?.onCross,
			_entryBefore: new e.Matrix4(),
			_exitBefore: new e.Matrix4()
		};
		return this.scene.add(n.entryPortal), this.scene.add(n.exitPortal), this.portalPairs.push(n), n;
	}
	removePortalPair(e) {
		let t = this.portalPairs.indexOf(e);
		t !== -1 && (this.scene.remove(e.entryPortal), this.scene.remove(e.exitPortal), this.portalPairs.splice(t, 1));
	}
	getEntryToExitTransform(e) {
		return e.entryPortal.matrixWorld.clone().invert().premultiply(e.exitPortal.matrixWorld);
	}
	getExitToEntryTransform(e) {
		return e.exitPortal.matrixWorld.clone().invert().premultiply(e.entryPortal.matrixWorld);
	}
	setPortalDiskUniforms(t, n, r, i) {
		t.updateMatrixWorld(!0), n.updateMatrixWorld(!0);
		let a = t.matrixWorld.clone().invert(), o = n.matrixWorld.clone().premultiply(a), s = new e.Quaternion(), c = this.portalRenderer.uniforms;
		o.decompose(c.diskCenter.value, s, new e.Vector3()), c.diskNormal.value.set(0, 0, 1).applyQuaternion(s), c.diskRadius.value = r, c.diskTwoSided.value = i;
	}
	getPortalPlane(e, t, n) {
		e.decompose(t, this.scratch.quat, this.scratch.scale), n.set(0, 0, 1).applyQuaternion(this.scratch.quat).normalize();
	}
	getSegmentDiskCrossing(e, t, n, r, i) {
		this.getPortalPlane(n, this.scratch.center0, this.scratch.normal0), this.getPortalPlane(r, this.scratch.center1, this.scratch.normal1);
		let a = this.scratch.offset.copy(e).sub(this.scratch.center0).dot(this.scratch.normal0), o = this.scratch.offset.copy(t).sub(this.scratch.center1).dot(this.scratch.normal1);
		if (a > this.portalCrossEps && o > this.portalCrossEps || a < -this.portalCrossEps && o < -this.portalCrossEps) return null;
		let s = a - o;
		if (Math.abs(s) < this.portalCrossEps) return null;
		let c = a / s;
		return c < 0 || c > 1 || (this.scratch.hit.lerpVectors(e, t, c), this.scratch.centerT.copy(this.scratch.center0).lerp(this.scratch.center1, c), this.scratch.normalT.copy(this.scratch.normal0).lerp(this.scratch.normal1, c).normalize(), this.scratch.offset.copy(this.scratch.hit).sub(this.scratch.centerT), this.scratch.offset.addScaledVector(this.scratch.normalT, -this.scratch.offset.dot(this.scratch.normalT)), this.scratch.offset.lengthSq() > i * i) ? null : c;
	}
	teleport(e) {
		this.scratch.camWorld.copy(this.camera.matrixWorld), this.scratch.newCamWorld.copy(this.scratch.camWorld).premultiply(e), this.scratch.invCamLocal.copy(this.camera.matrix).invert(), this.scratch.newLocalFrame.copy(this.scratch.newCamWorld).multiply(this.scratch.invCamLocal), this.scratch.newLocalFrame.decompose(this.localFrame.position, this.localFrame.quaternion, this.localFrame.scale), this.localFrame.updateMatrixWorld(!0), this.camera.updateMatrixWorld(!0);
	}
	updateTeleportation() {
		if (this.portalPairs.length === 0) return;
		if (this.camera.getWorldPosition(this.scratch.currCameraWorld), !Number.isFinite(this.lastCameraWorld.x)) {
			this.lastCameraWorld.copy(this.scratch.currCameraWorld);
			return;
		}
		this.scratch.prevCameraWorld.copy(this.lastCameraWorld);
		let e = null, t = null, n = !0;
		for (let r of this.portalPairs) {
			r.entryPortal.updateMatrixWorld(!0), r.exitPortal.updateMatrixWorld(!0), r._entryBefore.copy(r.entryPortal.matrixWorld), r._exitBefore.copy(r.exitPortal.matrixWorld);
			let i = this.getSegmentDiskCrossing(this.scratch.prevCameraWorld, this.scratch.currCameraWorld, r._entryBefore, r.entryPortal.matrixWorld, r.radius);
			i !== null && (e === null || i < e) && (e = i, t = r, n = !0);
			let a = this.getSegmentDiskCrossing(this.scratch.prevCameraWorld, this.scratch.currCameraWorld, r._exitBefore, r.exitPortal.matrixWorld, r.radius);
			a !== null && (e === null || a < e) && (e = a, t = r, n = !1);
		}
		if (t === null) {
			this.lastCameraWorld.copy(this.scratch.currCameraWorld);
			return;
		}
		n ? this.teleport(this.getEntryToExitTransform(t)) : this.teleport(this.getExitToEntryTransform(t)), this.camera.getWorldPosition(this.lastCameraWorld), t.onCross && Promise.resolve(t.onCross(t, n)).catch((e) => {
			console.error("Error in portal onCross callback:", e);
		});
	}
	findPrimaryPortal() {
		if (this.portalPairs.length === 0) return null;
		this.camera.getWorldPosition(this.scratch.cameraWorldPos), this.camera.getWorldDirection(this.scratch.viewDir);
		let e = -Infinity, t = null, n = !0;
		for (let r of this.portalPairs) {
			r.entryPortal.getWorldPosition(this.scratch.portalCenter), this.scratch.toPortal.copy(this.scratch.portalCenter).sub(this.scratch.cameraWorldPos);
			let i = this.scratch.toPortal.length(), a = this.scratch.toPortal.normalize().dot(this.scratch.viewDir) / i;
			a > e && (e = a, t = r, n = !0), r.exitPortal.getWorldPosition(this.scratch.portalCenter), this.scratch.toPortal.copy(this.scratch.portalCenter).sub(this.scratch.cameraWorldPos);
			let o = this.scratch.toPortal.length(), s = this.scratch.toPortal.normalize().dot(this.scratch.viewDir) / o;
			s > e && (e = s, t = r, n = !1);
		}
		return t ? {
			pair: t,
			primaryIsEntry: n,
			primaryPortal: n ? t.entryPortal : t.exitPortal,
			otherPortal: n ? t.exitPortal : t.entryPortal
		} : null;
	}
	render() {
		let e = this.findPrimaryPortal();
		if (!e) {
			this.prefetchActive &&= !1, this.renderer.autoClear = !0, this.renderer.render(this.scene, this.camera);
			return;
		}
		this.prefetchActive ||= !0;
		let { pair: t, primaryIsEntry: n, primaryPortal: r, otherPortal: i } = e;
		(n ? this.camera.matrixWorld.clone().premultiply(this.getEntryToExitTransform(t)) : this.camera.matrixWorld.clone().premultiply(this.getExitToEntryTransform(t))).decompose(this.camera2.position, this.camera2.quaternion, this.camera2.scale), this.camera2.updateMatrixWorld(!0), this.shareLodInstances(), this.setPortalDiskUniforms(this.camera2, i, t.radius, !0), this.renderer.autoClear = !0, this.behindRenderer.render(this.scene, this.camera2), this.setPortalDiskUniforms(this.camera, r, -t.radius, !0), this.renderer.autoClear = !1, this.portalRenderer.render(this.scene, this.camera);
	}
	shareLodInstances() {
		this.behindRenderer.lodInstances.clear();
		for (let [e, t] of this.portalRenderer.lodInstances) this.behindRenderer.lodInstances.set(e, t);
	}
	animateLoopHook() {
		this.updateTeleportation(), this.render();
	}
	updateAspect(e) {
		this.camera2.aspect = e, this.camera2.updateProjectionMatrix();
	}
	dispose() {
		this.scene.remove(this.portalRenderer), this.scene.remove(this.camera2);
		for (let e of this.portalPairs) this.scene.remove(e.entryPortal), this.scene.remove(e.exitPortal);
		this.portalPairs = [], this.portalRenderer.dispose(), this.behindRenderer.dispose();
	}
};
//#endregion
export { Pm as DEFAULT_CONTROLLER_FAST_MULTIPLIER, zm as DEFAULT_CONTROLLER_GETFAST, Lm as DEFAULT_CONTROLLER_GETMOVE, Rm as DEFAULT_CONTROLLER_GETROTATE, Bm as DEFAULT_CONTROLLER_GETSLOW, Im as DEFAULT_CONTROLLER_MOVE_HEADING, jm as DEFAULT_CONTROLLER_MOVE_SPEED, Nm as DEFAULT_CONTROLLER_ROLL_SPEED, Mm as DEFAULT_CONTROLLER_ROTATE_SPEED, Fm as DEFAULT_CONTROLLER_SLOW_MULTIPLIER, Ah as DISK_PORTAL_FRAGMENT_SHADER, kp as ExtSplats, Em as FINGER_TIPS, Dh as FpsMovement, Om as HANDS, Dm as Hand, Am as HandMovement, ym as JOINT_IDS, xm as JOINT_INDEX, Sm as JOINT_RADIUS, Cm as JOINT_SEGMENTS, wm as JOINT_SEGMENT_STEPS, Tm as JOINT_TIPS, vm as JointEnum, rh as JointSplats, Oe as LN_SCALE_MAX, De as LN_SCALE_MIN, bm as NUM_JOINTS, Nf as PackedSplats, Vf as PagedSplats, kh as PointerControls, Hf as Readback, Uf as RgbaArray, Pt as Sint8ToFloat, Eh as SparkControls, jh as SparkPortals, Bp as SparkRenderer, Um as SparkXr, Ip as SplatAccumulator, $f as SplatEdit, Yf as SplatEditRgbaBlendMode, Zf as SplatEditSdf, qf as SplatEditSdfType, tp as SplatEdits, Ie as SplatFileType, dp as SplatGenerator, Cp as SplatLoader, yp as SplatMesh, cp as SplatModifier, hp as SplatPager, Gp as SplatSkinning, Wp as SplatSkinningMode, lp as SplatTransformer, Nt as Uint8ToFloat, Zm as XrHand, km as XrHands, tm as constructAxes, em as constructGrid, nm as constructSpherePoints, Ee as defines, Cf as dyno, cn as flipPixels, Mt as floatToSint8, jt as floatToUint8, Et as fromHalf, lm as generators, wp as getSplatFileType, im as imageSplats, nn as isAndroid, on as isIos, tn as isMobile, rn as isOculus, an as isQuest2, sn as isVisionPro, Jm as lerpHandsSnapshots, mm as modifiers, ln as pixelsToPngUrl, Kf as readRgbaArray, Wt as setPackedSplat, rm as textSplats, U as toHalf, Hp as transcodeSpz, $t as unpackSplat, ht as utils, Up as writeSpz };

