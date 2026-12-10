/**
 * Interactive pointer, wheel, double-click/double-tap, and keyboard input bindings
 * (`public/spatial/v2/playerInputs.js`). Touch/pen drag never locks handheld 6DoF.
 */

export const EYE_LIMIT_M = 0.10;
const DOUBLE_TAP_MAX_MS = 300;
const DOUBLE_TAP_MAX_DIST_PX = 32;
const TAP_SLOP_PX = 18;

function isMousePointer(ev) {
  if (ev?.pointerType !== 'mouse') return false;
  const cap = globalThis?.Capacitor;
  if (cap) {
    const native = typeof cap.isNativePlatform === 'function'
      ? cap.isNativePlatform()
      : (cap.platform === 'ios' || cap.platform === 'android');
    if (native) return false;
  }
  const ua = globalThis?.navigator?.userAgent || '';
  if (/Android|iPhone|iPad|iPod/i.test(ua)) return false;
  return true;
}

function isTouchLikePointer(ev) {
  return ev?.pointerType !== 'pen' && !isMousePointer(ev);
}

export function bindPlayerInputs(app) {
  if (app.btnMono) app.btnMono.addEventListener('click', () => app.setDisplayMode('mono'));
  if (app.btnStereo) app.btnStereo.addEventListener('click', () => app.setDisplayMode('stereo'));
  if (app.btnSettings) {
    app.btnSettings.addEventListener('click', () => {
      if (app._settingsSheet) app._settingsSheet.open();
    });
  }

  let dragging = false, lastClientX = 0, lastClientY = 0;
  let activeTouchId = null, touchStartX = 0, touchStartY = 0, touchMovedBeyondSlop = false;
  let lastTapMs = -1e9, lastTapX = 0, lastTapY = 0;

  app.canvas.addEventListener('pointerdown', (ev) => {
    if (!isMousePointer(ev)) {
      if (isTouchLikePointer(ev)) {
        activeTouchId = ev.pointerId;
        touchStartX = Number(ev.clientX) || 0;
        touchStartY = Number(ev.clientY) || 0;
        touchMovedBeyondSlop = false;
      }
      return;
    }
    dragging = true;
    lastClientX = ev.clientX;
    lastClientY = ev.clientY;
    try { app.canvas.setPointerCapture(ev.pointerId); } catch (_) {}
  });

  app.canvas.addEventListener('pointermove', (ev) => {
    if (!isMousePointer(ev)) {
      if (isTouchLikePointer(ev) && ev.pointerId === activeTouchId) {
        if (Math.hypot((Number(ev.clientX) || 0) - touchStartX, (Number(ev.clientY) || 0) - touchStartY) > TAP_SLOP_PX) {
          touchMovedBeyondSlop = true;
        }
      }
      return;
    }
    if (!dragging) return;
    const rect = app.canvas.getBoundingClientRect();
    const dx = ((ev.clientX - lastClientX) / Math.max(1, rect.width)) * (2.0 * EYE_LIMIT_M);
    const dy = (-(ev.clientY - lastClientY) / Math.max(1, rect.height)) * (2.0 * EYE_LIMIT_M);
    lastClientX = ev.clientX;
    lastClientY = ev.clientY;
    app.setEyePose({ x: app._eyePose.x + dx, y: app._eyePose.y + dy, z: app._eyePose.z }, false, true);
  });

  app.canvas.addEventListener('pointerup', (ev) => {
    if (!isMousePointer(ev)) {
      if (isTouchLikePointer(ev) && ev.pointerId === activeTouchId) {
        const upX = Number(ev.clientX) || 0, upY = Number(ev.clientY) || 0;
        if (!touchMovedBeyondSlop && Math.hypot(upX - touchStartX, upY - touchStartY) <= TAP_SLOP_PX) {
          const now = Number.isFinite(ev.timeStamp) && ev.timeStamp > 0
            ? Number(ev.timeStamp)
            : (typeof performance !== 'undefined' ? performance.now() : Date.now());
          if (now - lastTapMs <= DOUBLE_TAP_MAX_MS && Math.hypot(upX - lastTapX, upY - lastTapY) < DOUBLE_TAP_MAX_DIST_PX) {
            lastTapMs = -1e9;
            app.recenterHeadPose();
          } else {
            lastTapMs = now; lastTapX = upX; lastTapY = upY;
          }
        }
        activeTouchId = null;
      }
      return;
    }
    dragging = false;
  });

  app.canvas.addEventListener('pointercancel', (ev) => {
    if (!isMousePointer(ev)) { activeTouchId = null; touchMovedBeyondSlop = true; return; }
    dragging = false;
  });

  app.canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const dz = (ev.deltaY > 0 ? 1 : -1) * 0.005;
    app.setEyePose({ x: app._eyePose.x, y: app._eyePose.y, z: app._eyePose.z + dz }, false, true);
  }, { passive: false });

  app.canvas.addEventListener('dblclick', () => app.recenterHeadPose());

  const keyDeltas = {
    ArrowLeft: [-1, 0, 0], ArrowRight: [1, 0, 0], ArrowUp: [0, 1, 0],
    ArrowDown: [0, -1, 0], PageUp: [0, 0, -1], PageDown: [0, 0, 1]
  };
  window.addEventListener('keydown', (ev) => {
    const d = keyDeltas[ev.code];
    if (d) {
      ev.preventDefault();
      const step = ev.shiftKey ? 0.002 : 0.01;
      app.setEyePose({ x: app._eyePose.x + d[0] * step, y: app._eyePose.y + d[1] * step, z: app._eyePose.z + d[2] * step }, false, true);
    } else if (ev.code === 'KeyR' || ev.code === 'Home') {
      app.recenterHeadPose();
    } else if (ev.code === 'Space') {
      if (app._mediaKind === 'photo' || !app.video.getAttribute('src')) return;
      if (app.video.paused) app.video.play().catch(() => {});
      else app.video.pause();
    }
  });
}
