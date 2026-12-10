/**
 * Notices outside VR (`public/spatial/micro6dof/monoToast.js`).
 *
 * All player notices go through `vrBoxUi.showToast()`, which only draws inside the VR scene. In the normal hand-held
 * window view nothing was shown: "正在加载…", "AR 不可用，已自动切至稳定 3DoF", quality switches, posture changes,
 * buffering or tracking problems all happened silently. This is a small bottom pill for the non-VR view; it never
 * takes input and stays out of captures.
 */
const STYLE_ID = 'micro6dof-mono-toast-style';

export class MonoToast {
  constructor(doc = (typeof document !== 'undefined' ? document : null)) {
    this.doc = doc;
    this.el = null;
    this._hideTimer = null;
    this.lastText = '';
    this.shownCount = 0;
  }

  _ensure() {
    if (this.el || !this.doc || !this.doc.body) return this.el;
    if (!this.doc.getElementById(STYLE_ID)) {
      const st = this.doc.createElement('style');
      st.id = STYLE_ID;
      st.textContent = `
#mono-toast{position:fixed;left:50%;bottom:calc(env(safe-area-inset-bottom,0px) + 88px);transform:translate(-50%,8px);
  max-width:min(86vw,560px);padding:9px 18px;border-radius:999px;background:rgba(10,18,32,.86);color:#f1f8ff;
  font:600 15px/1.35 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;text-align:center;
  border:1px solid rgba(147,224,255,.45);box-shadow:0 6px 24px rgba(0,0,0,.35);opacity:0;pointer-events:none;
  transition:opacity .22s ease,transform .22s ease;z-index:60;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#mono-toast.show{opacity:1;transform:translate(-50%,0)}
body.is-sbs-vr #mono-toast,body.is-capture #mono-toast{display:none!important}`;
      this.doc.head.appendChild(st);
    }
    const el = this.doc.createElement('div');
    el.id = 'mono-toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    this.doc.body.appendChild(el);
    this.el = el;
    return el;
  }

  show(text, durationMs = 2400) {
    const el = this._ensure();
    if (!el) return;
    this.lastText = String(text || '');
    this.shownCount += 1;
    el.textContent = this.lastText;
    el.classList.add('show');
    if (this._hideTimer) clearTimeout(this._hideTimer);
    this._hideTimer = setTimeout(() => el.classList.remove('show'), Math.max(900, Number(durationMs) || 2400));
  }

  hide() {
    if (this._hideTimer) clearTimeout(this._hideTimer);
    if (this.el) this.el.classList.remove('show');
  }

  getState() {
    return { visible: Boolean(this.el && this.el.classList.contains('show')), text: this.lastText, shownCount: this.shownCount };
  }
}
