/**
 * Interactive 6DoF Spatial Scene + Micro-6DoF Window Controls
 * (`public/spatial/micro6dof/micro6dofControls.js`):
 * - Left-drag: translate head X/Y (micro-6DoF parallax & 3D scene movement)
 * - Shift+drag vertical / mouse wheel / Depth-Z slider: translate head Z
 * - Right-drag or Alt+drag (or Look button): rotate 3D head look (yaw/pitch) around the 360° virtual environment
 * - Keyboard: WASD / Arrows (XY), Q/E/PgUp/PgDn (Z), J/L/I/K (yaw/pitch), V (SBS VR Box),
 *   G (cycle spatial env), B (box frame), R/Home (recenter), Space (play/pause)
 * - Buttons: 6-axis presets, VR SBS toggle, 6DoF/Gyro sensor toggle, Replay demo, Box frame, Env selector, Clip selector
 */

export function bindMicro6dofControls(ctx) {
  const {
    canvas,
    clipSelect,
    envSelect,
    sliderZ,
    btnPlayPause,
    btnAudio,
    btnReset,
    btnGyro,
    btnVrSbs,
    btnImmersive,
    btnBoxFrame,
    btnReplay,
    btnBulletTime,
    presetButtons,
    onPoseDelta,
    onSetPose,
    onSetZ,
    onVideoPinchDelta,
    onLookDelta,
    onLookEnd,
    onReset,
    onTogglePlay,
    onToggleAudio,
    onSelectClip,
    onSelectEnv,
    onCycleEnv,
    onToggleVrSbs,
    onToggleImmersive,
    onToggleSensor,
    onToggleBoxFrame,
    onToggleReplay,
    onToggleBulletTime,
    isBulletActive,
    isDragPlaceActive,
    getDragMode,
    onDragPlaceRotate,
    onDragPlacePan,
    onDragPlaceEnd,
    onPlacementChange,
    onBulletDragDelta,
    onBulletDragState,
    onBulletPinchScale,
    getPanScale,
    onCanvasTap,
    onCanvasLongPress,
    shouldSuppressDrag,
  } = ctx;

  let dragging = false;
  let dragMode = 'translate'; // 'translate' | 'z' | 'look' | 'bullet_orbit' | 'place_rotate' | 'place_pan'
  let lastX = 0;
  let lastY = 0;
  let downX = 0;
  let downY = 0;
  let movedPx = 0;
  let maxDispPx = 0;
  let longPressTimer = null;
  let longPressFired = false;
  const activePointers = new Map();
  let lastPinchDist = 0;
  let lastPinchMidX = 0;
  let lastPinchMidY = 0;

  const isPlaceModeActive = () => (
    (typeof isDragPlaceActive === 'function' && Boolean(isDragPlaceActive()))
    || (typeof getDragMode === 'function' && getDragMode() === 'place')
    || dragMode === 'place'
    || dragMode === 'place_rotate'
    || dragMode === 'place_pan'
  );

  const cancelLongPress = () => {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  };

  canvas.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
  });

  // Block iOS WebKit / WKWebView native page pinch-zoom & gesture hijacking so 2-finger pinch always drives
  // our zero-air-wall close-up walk-in & macro single-eye zoom!
  const preventIosGesture = (ev) => {
    ev.preventDefault();
  };
  canvas.addEventListener('gesturestart', preventIosGesture, { passive: false });
  canvas.addEventListener('gesturechange', preventIosGesture, { passive: false });
  canvas.addEventListener('gestureend', preventIosGesture, { passive: false });
  canvas.addEventListener(
    'touchstart',
    (ev) => {
      if (ev.touches && ev.touches.length >= 2) ev.preventDefault();
    },
    { passive: false }
  );
  canvas.addEventListener(
    'touchmove',
    (ev) => {
      if (ev.touches && ev.touches.length >= 2) ev.preventDefault();
    },
    { passive: false }
  );

  canvas.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0 && ev.button !== 2) return;
    activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    try {
      canvas.setPointerCapture(ev.pointerId);
    } catch (_) {}
    if (activePointers.size === 2) {
      cancelLongPress();
      const pts = Array.from(activePointers.values());
      lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      lastPinchMidX = 0.5 * (pts[0].x + pts[1].x);
      lastPinchMidY = 0.5 * (pts[0].y + pts[1].y);
      dragging = false;
      return;
    }
    dragging = true;
    lastX = ev.clientX;
    lastY = ev.clientY;
    downX = ev.clientX;
    downY = ev.clientY;
    movedPx = 0;
    maxDispPx = 0;
    longPressFired = false;
    cancelLongPress();
    if (typeof onCanvasLongPress === 'function' && (ev.pointerType === 'touch' || ev.button === 0)) {
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        if (dragging && activePointers.size === 1 && maxDispPx < 18) {
          longPressFired = true;
          onCanvasLongPress();
        }
      }, 550);
    }
    if (typeof isDragPlaceActive === 'function' && isDragPlaceActive()) {
      dragMode = (ev.button === 2 || ev.shiftKey) ? 'place_pan' : 'place_rotate';
    } else if (ev.button === 2 || ev.altKey) {
      dragMode = 'look';
    } else if (ev.shiftKey) {
      dragMode = 'z';
    } else if (isBulletActive && isBulletActive()) {
      dragMode = 'bullet_orbit';
      if (onBulletDragState) onBulletDragState(true);
    } else if (ev.pointerType === 'touch' || ev.pointerType === 'pen') {
      // Touch swipe in mono mode adjusts viewing angle (yaw/pitch); buttons adjust 6DoF coordinates (Item #2)
      dragMode = 'look';
    } else {
      dragMode = 'translate';
    }
  });

  window.addEventListener('pointermove', (ev) => {
    if (activePointers.has(ev.pointerId)) {
      activePointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (activePointers.size === 2) {
        const pts = Array.from(activePointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const midX = 0.5 * (pts[0].x + pts[1].x);
        const midY = 0.5 * (pts[0].y + pts[1].y);
        if (isPlaceModeActive()) {
          const rect = canvas.getBoundingClientRect();
          const minDim = Math.max(240, Math.min(rect.width, rect.height));
          const dxM = ((midX - lastPinchMidX) / minDim) * 1.60;
          const dyM = -((midY - lastPinchMidY) / minDim) * 1.60;
          const dzM = (lastPinchDist > 12 && dist > 12) ? Math.log(dist / lastPinchDist) * 1.00 : 0;
          if (typeof onDragPlacePan === 'function') {
            onDragPlacePan(dxM, dyM, dzM);
          }
          if (typeof onPlacementChange === 'function' && (Math.abs(dxM) > 1e-5 || Math.abs(dyM) > 1e-5 || Math.abs(dzM) > 1e-5)) {
            onPlacementChange({ dxM, dyM, dzM, placeZDelta: dzM, source: 'pinch' });
          }
          lastPinchMidX = midX;
          lastPinchMidY = midY;
          lastPinchDist = dist;
          return;
        }
        if (lastPinchDist > 12 && dist > 12) {
          const factor = dist / lastPinchDist;
          if (isBulletActive && isBulletActive()) {
            if (onBulletPinchScale) onBulletPinchScale(factor);
          } else if (onVideoPinchDelta) {
            onVideoPinchDelta(factor);
          }
        }
        lastPinchMidX = midX;
        lastPinchMidY = midY;
        lastPinchDist = dist;
        return;
      }
    }
    if (!dragging) return;
    const dxPx = ev.clientX - lastX;
    const dyPx = ev.clientY - lastY;
    lastX = ev.clientX;
    lastY = ev.clientY;
    movedPx += Math.hypot(dxPx, dyPx);
    const dispPx = Math.hypot(ev.clientX - downX, ev.clientY - downY);
    if (dispPx > maxDispPx) maxDispPx = dispPx;
    if (maxDispPx >= 18) cancelLongPress();
    if (typeof shouldSuppressDrag === 'function' && shouldSuppressDrag()) {
      return;
    }

    const rect = canvas.getBoundingClientRect();
    const minDim = Math.max(240, Math.min(rect.width, rect.height));
    const panMul = (typeof getPanScale === 'function') ? Math.max(0.08, Math.min(1.0, Number(getPanScale()) || 1.0)) : 1.0;
    const scale = (0.60 / minDim) * panMul;

    if (dragMode === 'place_rotate') {
      if (typeof onDragPlaceRotate === 'function') {
        const degPerPx = 150 / minDim;
        onDragPlaceRotate(dxPx * degPerPx, dyPx * degPerPx);
      }
    } else if (dragMode === 'place_pan') {
      if (typeof onDragPlacePan === 'function') {
        const panMPerPx = 1.15 / minDim;
        onDragPlacePan(dxPx * panMPerPx, -dyPx * panMPerPx, 0);
      }
    } else if (dragMode === 'look' || ev.altKey) {
      if (onLookDelta) {
        const degPerPx = 120 / minDim;
        onLookDelta(-dxPx * degPerPx, -dyPx * degPerPx);
      }
    } else if (dragMode === 'bullet_orbit') {
      if (onBulletDragDelta) {
        onBulletDragDelta(dxPx, dyPx, minDim);
      }
    } else if (dragMode === 'z' || ev.shiftKey) {
      onPoseDelta(0, 0, -dyPx * scale);
    } else {
      onPoseDelta(dxPx * scale, -dyPx * scale, 0);
    }
  });

  const endDrag = (ev) => {
    cancelLongPress();
    const wasMultiTouch = activePointers.size >= 2;
    if (ev && activePointers.has(ev.pointerId)) {
      activePointers.delete(ev.pointerId);
      if (activePointers.size < 2) {
        lastPinchDist = 0;
        if (wasMultiTouch && typeof isDragPlaceActive === 'function' && isDragPlaceActive() && typeof onDragPlaceEnd === 'function') {
          onDragPlaceEnd();
        }
      }
    }
    if (!dragging) return;
    if ((dragMode === 'place_rotate' || dragMode === 'place_pan') && typeof onDragPlaceEnd === 'function') {
      onDragPlaceEnd();
    }
    if (dragMode === 'bullet_orbit' && onBulletDragState) {
      onBulletDragState(false);
    }
    if (dragMode === 'look' && maxDispPx >= 4 && typeof onLookEnd === 'function') {
      onLookEnd();
    }
    dragging = false;
    if (longPressFired) {
      longPressFired = false;
      return;
    }
    const dist = Math.hypot((ev?.clientX ?? downX) - downX, (ev?.clientY ?? downY) - downY);
    if (maxDispPx < 12 && dist < 12 && (ev?.detail ?? 1) <= 1 && onCanvasTap) {
      onCanvasTap();
    }
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  canvas.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault();
      const rawDy = Number.isFinite(ev.deltaY) ? ev.deltaY : 0;
      const panMul = (typeof getPanScale === 'function') ? Math.max(0.10, Math.min(1.0, Number(getPanScale()) || 1.0)) : 1.0;
      const dz = (rawDy < 0 ? 1 : -1) * 0.025 * panMul;
      if (isPlaceModeActive()) {
        const placeDz = Math.abs(rawDy) > 1
          ? Math.max(-0.14, Math.min(0.14, -rawDy * 0.0009))
          : (dz * 1.6);
        if (typeof onDragPlacePan === 'function') {
          onDragPlacePan(0, 0, placeDz);
        }
        if (typeof onPlacementChange === 'function' && Math.abs(placeDz) > 1e-5) {
          onPlacementChange({ dxM: 0, dyM: 0, dzM: placeDz, placeZDelta: placeDz, source: 'wheel' });
        }
        if (typeof onDragPlaceEnd === 'function') onDragPlaceEnd();
        return;
      }
      onPoseDelta(0, 0, dz);
    },
    { passive: false }
  );

  canvas.addEventListener('dblclick', () => {
    onReset();
  });

  window.addEventListener('keydown', (ev) => {
    const tag = ev.target && ev.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    const step = ev.shiftKey ? 0.01 : 0.05;
    const lookStep = ev.shiftKey ? 1.5 : 5.0;
    switch (ev.code) {
      case 'ArrowRight':
      case 'KeyD':
        ev.preventDefault();
        onPoseDelta(step, 0, 0);
        break;
      case 'ArrowLeft':
      case 'KeyA':
        ev.preventDefault();
        onPoseDelta(-step, 0, 0);
        break;
      case 'ArrowUp':
      case 'KeyW':
        ev.preventDefault();
        onPoseDelta(0, step, 0);
        break;
      case 'ArrowDown':
      case 'KeyS':
        ev.preventDefault();
        onPoseDelta(0, -step, 0);
        break;
      case 'KeyQ':
      case 'PageUp':
        ev.preventDefault();
        onPoseDelta(0, 0, step);
        break;
      case 'KeyE':
      case 'PageDown':
        ev.preventDefault();
        onPoseDelta(0, 0, -step);
        break;
      case 'KeyJ':
        ev.preventDefault();
        if (onLookDelta) onLookDelta(lookStep, 0);
        break;
      case 'KeyL':
        ev.preventDefault();
        if (onLookDelta) onLookDelta(-lookStep, 0);
        break;
      case 'KeyI':
        ev.preventDefault();
        if (onLookDelta) onLookDelta(0, lookStep);
        break;
      case 'KeyK':
        ev.preventDefault();
        if (onLookDelta) onLookDelta(0, -lookStep);
        break;
      case 'KeyV':
        if (tag === 'SELECT') return;
        ev.preventDefault();
        if (onToggleVrSbs) onToggleVrSbs();
        break;
      case 'KeyF':
        if (tag === 'SELECT') return;
        ev.preventDefault();
        if (onToggleImmersive) onToggleImmersive();
        break;
      case 'KeyG':
        if (tag === 'SELECT') return;
        ev.preventDefault();
        if (onCycleEnv) onCycleEnv();
        break;
      case 'KeyB':
        if (tag === 'SELECT') return;
        ev.preventDefault();
        if (onToggleBoxFrame) onToggleBoxFrame();
        break;
      case 'KeyT':
        if (tag === 'SELECT') return;
        ev.preventDefault();
        if (onToggleBulletTime) onToggleBulletTime();
        break;
      case 'KeyM':
        if (tag === 'SELECT') return;
        ev.preventDefault();
        if (onToggleAudio) onToggleAudio();
        break;
      case 'KeyR':
      case 'Home':
        ev.preventDefault();
        onReset();
        break;
      case 'Space':
        if (tag === 'BUTTON' || tag === 'SELECT') return;
        ev.preventDefault();
        onTogglePlay();
        break;
      default:
        break;
    }
  });

  if (sliderZ) {
    sliderZ.addEventListener('input', () => {
      const val = Number(sliderZ.value);
      if (Number.isFinite(val)) {
        if (onSetZ) {
          onSetZ(val);
        } else {
          const cur = ctx.getPose();
          onSetPose(cur.dxM, cur.dyM, val);
        }
      }
    });
  }

  if (btnPlayPause) btnPlayPause.addEventListener('click', () => onTogglePlay());
  if (btnAudio && onToggleAudio) btnAudio.addEventListener('click', () => onToggleAudio());
  if (btnReset) btnReset.addEventListener('click', () => onReset());
  if (btnVrSbs && onToggleVrSbs) btnVrSbs.addEventListener('click', () => onToggleVrSbs());
  if (btnImmersive && onToggleImmersive) btnImmersive.addEventListener('click', () => onToggleImmersive());
  if (btnGyro && onToggleSensor) btnGyro.addEventListener('click', () => onToggleSensor());
  if (btnBoxFrame && onToggleBoxFrame) btnBoxFrame.addEventListener('click', () => onToggleBoxFrame());
  if (btnReplay && onToggleReplay) btnReplay.addEventListener('click', () => onToggleReplay());
  if (btnBulletTime && onToggleBulletTime) btnBulletTime.addEventListener('click', () => onToggleBulletTime());

  if (presetButtons) {
    const HOLD_DELAY_MS = 110;
    const TAP_STEP_M = 0.05;
    const BASE_SPEED_MPS = 0.36;
    const MAX_SPEED_MPS = 0.78;
    const RAMP_MS = 550;
    let activeStopHold = null;

    const cancelActiveHold = () => {
      if (typeof activeStopHold === 'function') {
        activeStopHold(false);
      }
    };
    window.addEventListener('blur', cancelActiveHold);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) cancelActiveHold();
    });

    for (const btn of presetButtons) {
      const hasNudge = btn.dataset.nudgeX !== undefined
        || btn.dataset.nudgeY !== undefined
        || btn.dataset.nudgeZ !== undefined;

      if (!hasNudge) {
        btn.addEventListener('click', () => {
          const px = Number(btn.dataset.dx ?? 0);
          const py = Number(btn.dataset.dy ?? 0);
          const pz = Number(btn.dataset.dz ?? 0);
          onSetPose(px, py, pz);
        });
        continue;
      }

      const dirX = Number(btn.dataset.nudgeX ?? 0) || 0;
      const dirY = Number(btn.dataset.nudgeY ?? 0) || 0;
      const dirZ = Number(btn.dataset.nudgeZ ?? 0) || 0;

      const applyRelativeStep = (distM) => {
        if (!Number.isFinite(distM) || distM <= 0) return;
        const panScale = (dirZ === 0 && typeof getPanScale === 'function')
          ? Math.max(0.24, Math.min(1.0, Number(getPanScale()) || 1.0))
          : 1.0;
        const s = distM * panScale;
        onPoseDelta(dirX * s, dirY * s, dirZ * s);
      };

      let holdRaf = 0;
      let holding = false;
      let holdPointerId = null;
      let holdStartMs = 0;
      let lastTickMs = 0;
      let continuousMoved = false;
      let lastPointerStopMs = -1e9;

      const stopHold = (allowTapStep = true) => {
        if (!holding) return;
        holding = false;
        lastPointerStopMs = performance.now();
        if (holdRaf) {
          cancelAnimationFrame(holdRaf);
          holdRaf = 0;
        }
        btn.classList.remove('is-holding');
        if (holdPointerId !== null && typeof btn.releasePointerCapture === 'function') {
          try {
            if (btn.hasPointerCapture?.(holdPointerId)) {
              btn.releasePointerCapture(holdPointerId);
            }
          } catch (_) {}
        }
        holdPointerId = null;
        if (activeStopHold === stopHold) activeStopHold = null;
        if (allowTapStep && !continuousMoved) {
          applyRelativeStep(TAP_STEP_M);
        }
      };

      const tickHold = (nowMs) => {
        if (!holding) return;
        const heldMs = Math.max(0, nowMs - holdStartMs);
        const dtSec = Math.min(0.05, Math.max(0.004, (nowMs - lastTickMs) / 1000));
        lastTickMs = nowMs;
        if (heldMs >= HOLD_DELAY_MS) {
          continuousMoved = true;
          const rampT = Math.min(1.0, (heldMs - HOLD_DELAY_MS) / RAMP_MS);
          const smoothT = rampT * rampT * (3.0 - 2.0 * rampT);
          const speedMps = BASE_SPEED_MPS + (MAX_SPEED_MPS - BASE_SPEED_MPS) * smoothT;
          applyRelativeStep(speedMps * dtSec);
        }
        holdRaf = requestAnimationFrame(tickHold);
      };

      btn.addEventListener('contextmenu', (ev) => ev.preventDefault());

      btn.addEventListener('pointerdown', (ev) => {
        if (ev.pointerType === 'mouse' && ev.button !== 0) return;
        ev.preventDefault();
        cancelActiveHold();
        holding = true;
        holdPointerId = ev.pointerId;
        holdStartMs = performance.now();
        lastTickMs = holdStartMs;
        continuousMoved = false;
        btn.classList.add('is-holding');
        if (typeof btn.setPointerCapture === 'function') {
          try {
            btn.setPointerCapture(ev.pointerId);
          } catch (_) {}
        }
        activeStopHold = stopHold;
        holdRaf = requestAnimationFrame(tickHold);
      });

      btn.addEventListener('pointerup', (ev) => {
        if (holdPointerId !== null && ev.pointerId !== holdPointerId) return;
        stopHold(true);
      });

      btn.addEventListener('pointercancel', (ev) => {
        if (holdPointerId !== null && ev.pointerId !== holdPointerId) return;
        stopHold(false);
      });

      btn.addEventListener('lostpointercapture', () => {
        stopHold(false);
      });

      btn.addEventListener('click', (ev) => {
        if (holding || (performance.now() - lastPointerStopMs) < 300) {
          lastPointerStopMs = -1e9;
          return;
        }
        ev.preventDefault();
        applyRelativeStep(TAP_STEP_M);
      });
    }
  }

  if (clipSelect) {
    clipSelect.addEventListener('change', () => {
      if (clipSelect.value) onSelectClip(clipSelect.value);
    });
  }

  if (envSelect && onSelectEnv) {
    envSelect.addEventListener('change', () => {
      if (envSelect.value) onSelectEnv(envSelect.value);
    });
  }
}
