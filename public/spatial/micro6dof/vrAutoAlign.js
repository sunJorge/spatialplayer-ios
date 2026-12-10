/**
 * VR auto-alignment for phone VR boxes and headsets (`public/spatial/micro6dof/vrAutoAlign.js`).
 *
 * Tracking starts wherever the phone is when the user taps VR — usually in the hand, chest-high, tilted down — and
 * the scene is anchored there. Once the phone is in the headset and on the face, the head is typically 20–40 cm
 * higher/closer and turned, so the first view starts outside the comfortable viewing box (and with a sideways
 * window) until the user finds "Center" by nodding three times and gazing at it.
 *
 * This watcher waits for the put-on phase to end (motion settles into calm, head-like motion) and then asks for one
 * recenter. It arms when VR is entered, when the app returns from the background, and after an unmistakable
 * "headset off and on again" episode (fast handling with a big tilt and >= 15 cm travel).
 * It only expects a put-on when the phone was not in a head-worn attitude when armed (e.g. tilted down in the hand)
 * or after such an off-and-on episode; if VR starts with the phone already on the head (standalone headsets, or a
 * box worn before entering), it corrects only a real misplacement (>= 20 cm), so looking around, turning or leaning
 * never moves the scene. A manual recenter cancels a pending auto-alignment.
 *
 * Pure logic, no DOM: `update()` returns `{ lieDown }` on the frame where a recenter should happen, else null.
 */

const RAD2DEG = 180 / Math.PI;

function quatAngleDeg(a, b) {
  // Angle of the rotation taking a to b.
  const d = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return 2 * Math.acos(Math.min(1, d)) * RAD2DEG;
}

function forwardOf(q) {
  // q applied to (0, 0, -1)
  const [x, y, z, w] = q;
  return [-(2 * (x * z + w * y)), -(2 * (y * z - w * x)), -(1 - 2 * (x * x + y * y))];
}

function upOf(q) {
  // q applied to (0, 1, 0)
  const [x, y, z, w] = q;
  return [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)];
}

export function headAttitudeDeg(q) {
  const f = forwardOf(q);
  const u = upOf(q);
  const pitch = Math.asin(Math.max(-1, Math.min(1, f[1]))) * RAD2DEG;
  const yaw = Math.atan2(-f[0], -f[2]) * RAD2DEG;
  // Roll: tilt of the head's up vector away from the vertical plane through the gaze direction.
  const horiz = Math.hypot(f[0], f[2]);
  let roll = 0;
  if (horiz > 1e-3) {
    const rx = -f[2] / horiz;
    const rz = f[0] / horiz; // right vector (horizontal) = forward x worldUp
    roll = Math.asin(Math.max(-1, Math.min(1, -(u[0] * rx + u[2] * rz)))) * RAD2DEG;
  }
  return { yaw, pitch, roll };
}

export class VrAutoAlign {
  constructor(opts = {}) {
    this.settleMs = opts.settleMs ?? 900;            // continuous calm needed before aligning
    this.calmDegPerSec = opts.calmDegPerSec ?? 24;   // head turning slower than this counts as calm
    this.calmMps = opts.calmMps ?? 0.10;             // and moving slower than this
    this.handleDegPerSec = opts.handleDegPerSec ?? 120; // faster than this = phone being handled
    this.handleMps = opts.handleMps ?? 0.45;
    this.armWindowMs = opts.armWindowMs ?? 30000;    // give up if the user never settles
    this.minOffsetM = opts.minOffsetM ?? 0.05;       // only realign when it changes something visible
    this.minYawDeg = opts.minYawDeg ?? 7;
    this.minPitchDeg = opts.minPitchDeg ?? 12;
    this.maxUprightRollDeg = opts.maxUprightRollDeg ?? 28; // side-lying etc. is left to the posture logic
    this.lieDownPitchDeg = opts.lieDownPitchDeg ?? 52;     // gaze this far up while calm = lying on the back
    this.minArmedMs = opts.minArmedMs ?? 1200;       // nobody puts a headset on faster than this
    this.uprightPitchMinDeg = opts.uprightPitchMinDeg ?? -25; // head-worn gaze range when upright
    this.uprightPitchMaxDeg = opts.uprightPitchMaxDeg ?? 40;
    this.misplacedOffsetM = opts.misplacedOffsetM ?? 0.20; // when already on the head: only fix a real misplacement
    this.reArmTravelM = opts.reArmTravelM ?? 0.15;
    this.reArmTiltDeg = opts.reArmTiltDeg ?? 40;
    // Disabled mid-session reseat re-arming by default: brisk head tilts or 6DoF lean-ins must NEVER
    // silently trigger a full recenter that resets the viewer's view and depth!
    this.allowReseat = Boolean(opts.allowReseat);
    this.enabled = opts.enabled !== false;
    this.reset();
  }

  reset() {
    this.state = 'idle'; // idle | armed | aligned
    this.reason = null;
    this._armedAtMs = -1;
    this._calmSinceMs = -1;
    this._prevMs = -1;
    this._prevPos = null;
    this._prevQuat = null;
    this._angSpeed = 0;
    this._linSpeed = 0;
    this._episode = null; // handling episode: { startPos, maxTilt, travel }
    this._expectPutOn = false;
    this._entryChecked = false;
    this._trackingSinceMs = -1;
    this.lastAlign = null;
    this.alignCount = 0;
  }

  arm(nowMs, reason = 'enter') {
    if (!this.enabled) return;
    this.state = 'armed';
    this.reason = reason;
    this._armedAtMs = nowMs;
    this._calmSinceMs = -1;
    this._episode = null;
    // A detected off-and-on means a put-on is under way; otherwise the first attitude after arming decides.
    this._expectPutOn = reason === 'reseat';
    this._entryChecked = reason === 'reseat';
  }

  _isHeadWorn(att) {
    if (att.pitch >= this.lieDownPitchDeg) return true; // lying on the back, looking up
    return Math.abs(att.roll) <= this.maxUprightRollDeg && att.pitch >= this.uprightPitchMinDeg && att.pitch <= this.uprightPitchMaxDeg;
  }

  disarm() {
    this.state = this.state === 'armed' ? 'idle' : this.state;
    this._calmSinceMs = -1;
  }

  /** A manual recenter (or our own) cancels anything pending. */
  onRecenter() {
    if (this.state === 'armed') this.state = 'aligned';
    this._calmSinceMs = -1;
    this._episode = null;
  }

  /**
   * @param {number} nowMs
   * @param {ArrayLike<number>} pos recentered head position (m)
   * @param {ArrayLike<number>} quat recentered head orientation [x, y, z, w]
   * @param {{ tracking?: boolean, uiBusy?: boolean }} ctx
   * @returns {{ lieDown: boolean, reason: string } | null}
   */
  update(nowMs, pos, quat, ctx = {}) {
    if (!this.enabled || !pos || !quat) return null;
    if (!ctx.tracking) {
      // No valid pose yet (tracking still starting, lost, or manual): nothing to judge; re-seed when it returns.
      this._prevMs = -1;
      this._calmSinceMs = -1;
      this._trackingSinceMs = -1;
      return null;
    }
    if (this._trackingSinceMs < 0) this._trackingSinceMs = nowMs;
    const p = [Number(pos[0]) || 0, Number(pos[1]) || 0, Number(pos[2]) || 0];
    const q = [Number(quat[0]) || 0, Number(quat[1]) || 0, Number(quat[2]) || 0, Number.isFinite(Number(quat[3])) ? Number(quat[3]) : 1];
    if (this._prevMs < 0 || nowMs - this._prevMs > 400) {
      this._prevMs = nowMs;
      this._prevPos = p;
      this._prevQuat = q;
      this._calmSinceMs = -1;
      return null;
    }
    const dt = Math.max(1e-3, (nowMs - this._prevMs) / 1000);
    if (dt < 0.004) return null;
    const ang = quatAngleDeg(this._prevQuat, q) / dt;
    const lin = Math.hypot(p[0] - this._prevPos[0], p[1] - this._prevPos[1], p[2] - this._prevPos[2]) / dt;
    const k = 1 - Math.exp(-dt / 0.12);
    this._angSpeed += k * (ang - this._angSpeed);
    this._linSpeed += k * (lin - this._linSpeed);
    this._prevMs = nowMs;
    this._prevPos = p;
    this._prevQuat = q;

    const att = headAttitudeDeg(q);
    const handling = this._angSpeed > this.handleDegPerSec || this._linSpeed > this.handleMps;
    const calm = this._angSpeed < this.calmDegPerSec && this._linSpeed < this.calmMps;

    // Mid-session headset off-and-on re-arming is strictly opt-in (`allowReseat: true`) so normal 6DoF
    // head tilts/movements NEVER misidentify an abnormal state and reset view + depth!
    if (this.state !== 'armed') {
      if (!this.allowReseat) return null;
      if (handling) {
        if (!this._episode) this._episode = { startPos: p.slice(), maxTilt: 0, travel: 0 };
      }
      if (this._episode) {
        const tilt = Math.max(Math.abs(att.roll), att.pitch < 0 ? -att.pitch : 0);
        this._episode.maxTilt = Math.max(this._episode.maxTilt, tilt);
        this._episode.travel = Math.max(this._episode.travel,
          Math.hypot(p[0] - this._episode.startPos[0], p[1] - this._episode.startPos[1], p[2] - this._episode.startPos[2]));
        if (calm) {
          const ep = this._episode;
          this._episode = null;
          if (ep.maxTilt >= this.reArmTiltDeg && ep.travel >= this.reArmTravelM) {
            this.arm(nowMs, 'reseat');
          }
        }
      }
      if (this.state !== 'armed') return null;
    }

    if (!this._entryChecked) {
      // Judge the attitude at arming only once orientation has had time to converge after tracking (re)starts.
      if (nowMs - this._trackingSinceMs < 300) {
        this._calmSinceMs = -1;
        return null;
      }
      this._entryChecked = true;
      this._expectPutOn = !this._isHeadWorn(att);
      if (!this._expectPutOn) {
        // Already head-worn when entering VR: do NOT auto-recenter later when the user walks >=20cm in 6DoF!
        this.state = 'aligned';
        return null;
      }
    }
    if (nowMs - this._armedAtMs > this.armWindowMs) {
      this.state = 'idle';
      return null;
    }
    if (nowMs - this._armedAtMs < this.minArmedMs) {
      this._calmSinceMs = -1;
      return null;
    }
    if (ctx.uiBusy || !calm) {
      this._calmSinceMs = -1;
      return null;
    }
    if (this._calmSinceMs < 0) this._calmSinceMs = nowMs;
    if (nowMs - this._calmSinceMs < this.settleMs) return null;

    const lieDown = att.pitch >= this.lieDownPitchDeg;
    if (!this._isHeadWorn(att)) return null; // still in the hand / on the lap: wait for the put-on

    const offset = Math.hypot(p[0], p[1], p[2]);
    if (!this._expectPutOn) {
      // Already on the head when armed: only a real misplacement is worth moving the scene for; keep watching.
      if (offset < this.misplacedOffsetM) {
        this._calmSinceMs = -1;
        return null;
      }
    } else {
      const needs = lieDown || offset >= this.minOffsetM || Math.abs(att.yaw) >= this.minYawDeg || Math.abs(att.pitch) >= this.minPitchDeg;
      if (!needs) {
        this.state = 'aligned';
        this._calmSinceMs = -1;
        return null;
      }
    }
    this.state = 'aligned';
    this._calmSinceMs = -1;
    this.alignCount += 1;
    this.lastAlign = {
      atMs: nowMs, reason: this.reason, lieDown,
      offsetM: +offset.toFixed(3), yawDeg: +att.yaw.toFixed(1), pitchDeg: +att.pitch.toFixed(1), rollDeg: +att.roll.toFixed(1),
    };
    return { lieDown, reason: this.reason };
  }

  /** True once VR started with the phone not head-worn and the put-on has not finished yet. */
  isAwaitingPutOn() {
    return this.state === 'armed' && this._entryChecked && this._expectPutOn;
  }

  getState() {
    return {
      enabled: this.enabled,
      state: this.state,
      reason: this.reason,
      expectPutOn: this._expectPutOn,
      alignCount: this.alignCount,
      lastAlign: this.lastAlign,
      angSpeedDegPerSec: +this._angSpeed.toFixed(1),
      linSpeedMps: +this._linSpeed.toFixed(3),
    };
  }
}
