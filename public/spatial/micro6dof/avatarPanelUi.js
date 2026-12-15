/**
 * Apple Vision Glass UI Controller for Spatial Digital Humans (`#avatar-modal`, `#btn-avatars`, `#btn-vr-avatars`).
 *
 * Lets the user manage 0..6 simultaneous digital humans alongside 1 Spatial Video in Mono mode,
 * control skeletal animations, ARKit/VRM facial expressions, and live lip-sync speech, import
 * local Blender `.glb` files on Web, and toggle default VR visibility (ON by default).
 */

import { DEMO_SPEECH_PHRASES } from './avatarSpeechDriver.js';

const ANIM_LABELS = Object.freeze({
  idle: '待机 Idle',
  wave: '挥手 Wave',
  talk: '交谈 Talk',
  static: '静止 Static',
});

const EXPR_LABELS = Object.freeze({
  neutral: '自然',
  happy: '微笑',
  surprised: '惊讶',
  sad: '柔和',
  angry: '严肃',
});

export function createAvatarPanelUi({
  getManager,
  getHeadPose = null,
  onToast = null,
  onSyncNative = null,
  onModalToggle = null,
  onOpenUnifiedPlace = null,
} = {}) {
  const modalEl = document.getElementById('avatar-modal');
  const btnOpen = document.getElementById('btn-avatars');
  const btnClose = document.getElementById('btn-avatar-close');
  const btnVrToggle = document.getElementById('btn-vr-avatars');
  const summaryEl = document.getElementById('avatar-scene-summary');
  const chkVrDefault = document.getElementById('chk-avatar-vr-default');
  const catalogEl = document.getElementById('avatar-catalog-list');
  const instancesEl = document.getElementById('avatar-instance-list');
  const btnClearAll = document.getElementById('btn-avatar-clear-all');
  const inputLocalGlb = document.getElementById('input-avatar-local-glb');
  const btnImportGlb = document.getElementById('btn-avatar-import-glb');
  const inspectorEl = document.getElementById('avatar-inspector');
  const inspectorTitleEl = document.getElementById('avatar-inspector-title');
  const inspectorCapsEl = document.getElementById('avatar-inspector-caps');
  const sliderX = document.getElementById('avatar-pos-x');
  const valX = document.getElementById('avatar-pos-x-val');
  const sliderY = document.getElementById('avatar-pos-y');
  const valY = document.getElementById('avatar-pos-y-val');
  const sliderZ = document.getElementById('avatar-pos-z');
  const valZ = document.getElementById('avatar-pos-z-val');
  const sliderYaw = document.getElementById('avatar-yaw');
  const valYaw = document.getElementById('avatar-yaw-val');
  const sliderScale = document.getElementById('avatar-scale');
  const valScale = document.getElementById('avatar-scale-val');
  const btnOpenDragPlace = document.getElementById('btn-avatar-open-drag-place');
  const btnPlaceHere = document.getElementById('btn-avatar-place-here');
  const btnResetPos = document.getElementById('btn-avatar-reset-pos');
  const animRowEl = document.getElementById('avatar-anim-row');
  const exprRowEl = document.getElementById('avatar-expr-row');
  const speechSectionEl = document.getElementById('avatar-speech-section');
  const speechInputEl = document.getElementById('avatar-speech-input');
  const btnSpeak = document.getElementById('btn-avatar-speak');
  const btnStopSpeak = document.getElementById('btn-avatar-stop-speak');
  const speechPresetsEl = document.getElementById('avatar-speech-presets');
  const statusEl = document.getElementById('avatar-modal-status');

  let open = false;

  function toast(msg) {
    if (typeof onToast === 'function' && msg) onToast(msg);
  }

  function setStatus(msg) {
    if (statusEl) statusEl.textContent = String(msg || '');
  }

  function setOpen(next) {
    open = Boolean(next);
    if (modalEl) modalEl.hidden = !open;
    if (btnOpen) {
      btnOpen.classList.toggle('is-active', open);
      btnOpen.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    if (open) {
      renderUi();
      const mgr = typeof getManager === 'function' ? getManager() : null;
      if (mgr && typeof mgr.loadManifest === 'function') {
        mgr.loadManifest({ force: true }).then(() => {
          if (open) renderUi();
        }).catch(() => {});
      }
    }
    if (typeof onModalToggle === 'function') onModalToggle(open);
  }

  function renderUi(snapshotArg = null) {
    const mgr = typeof getManager === 'function' ? getManager() : null;
    if (!mgr) return;
    const snap = snapshotArg || mgr.getStateSnapshot();
    const count = snap.instances.length;
    const visCount = snap.instances.filter((x) => x.visible).length;

    if (btnOpen) {
      btnOpen.textContent = count > 0 ? `🧑 数字人 (${count})` : '🧑 数字人';
    }
    if (btnVrToggle) {
      const vrOn = Boolean(snap.showAvatarsInVr);
      btnVrToggle.textContent = count > 0
        ? `🧑 数字人(${visCount}): ${vrOn ? '开' : '关'}`
        : `🧑 数字人: ${vrOn ? '开' : '关'}`;
      btnVrToggle.classList.toggle('is-active', vrOn && count > 0);
      btnVrToggle.setAttribute('aria-pressed', vrOn ? 'true' : 'false');
    }
    if (summaryEl) {
      summaryEl.textContent = `当前场景：1 个空间视频 + ${count} 个数字人（${snap.showAvatarsInVr ? '进入 VR 默认显示' : 'VR 中已隐藏'}）`;
    }
    if (chkVrDefault) {
      chkVrDefault.checked = Boolean(snap.showAvatarsInVr);
    }
    if (btnClearAll) {
      btnClearAll.hidden = count === 0;
    }
    if (btnImportGlb) {
      const isNativeMetal = typeof mgr.isExternalGpuManaged === 'function' && mgr.isExternalGpuManaged();
      btnImportGlb.title = isNativeMetal
        ? 'iOS 原生 Metal 需通过 prepare_avatar.py 转为 .smav 入库；本地 .glb 即时导入仅支持 Web 预览'
        : '直接从本机导入 Blender 导出的 .glb 数字人';
      btnImportGlb.textContent = isNativeMetal ? '📂 仅 Web 支持本地 GLB' : '📂 导入本地 GLB';
    }

    // 1. Render Catalog Add Cards
    if (catalogEl) {
      catalogEl.innerHTML = '';
      for (const item of snap.catalog) {
        const card = document.createElement('div');
        card.className = 'avatar-catalog-card';
        const tags = [];
        tags.push(item.rigged ? '骨骼动画' : '静态模型');
        if (item.hasExpressions) tags.push('面部表情');
        if (item.hasLipSync) tags.push('说话口型');
        if (item.heightM) tags.push(`${Number(item.heightM).toFixed(2)}m`);

        const info = document.createElement('div');
        info.className = 'avatar-catalog-info';
        const title = document.createElement('div');
        title.className = 'avatar-catalog-title';
        title.textContent = item.label || item.id;
        const meta = document.createElement('div');
        meta.className = 'avatar-catalog-meta';
        meta.textContent = tags.join(' · ');
        info.append(title, meta);

        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'pill-btn cta-immersive-btn avatar-add-btn';
        addBtn.dataset.addAvatarId = item.id;
        addBtn.textContent = '＋ 添加到场景';
        addBtn.addEventListener('click', async () => {
          addBtn.disabled = true;
          try {
            setStatus(`正在加载「${item.label || item.id}」…`);
            const added = await mgr.addAvatar(item.id);
            setStatus(`已添加「${added.label}」（可继续添加多个数字人与空间视频同框）`);
            toast(`已添加数字人：${added.label}`);
            if (typeof onSyncNative === 'function') onSyncNative();
          } catch (err) {
            setStatus(String(err?.message || err || '添加失败'));
            toast(String(err?.message || err || '添加失败'));
          } finally {
            addBtn.disabled = false;
          }
        });

        card.append(info, addBtn);
        catalogEl.appendChild(card);
      }
    }

    // 2. Render Active Instances List
    if (instancesEl) {
      instancesEl.innerHTML = '';
      if (count === 0) {
        const empty = document.createElement('div');
        empty.className = 'modal-status';
        empty.textContent = '尚未添加数字人；点击上方「＋ 添加到场景」即可与 1 个空间视频同时显示。';
        instancesEl.appendChild(empty);
      } else {
        for (const inst of snap.instances) {
          const row = document.createElement('div');
          row.className = `avatar-instance-chip${inst.instanceId === snap.selectedInstanceId ? ' is-selected' : ''}`;
          row.dataset.instanceId = inst.instanceId;

          const selBtn = document.createElement('button');
          selBtn.type = 'button';
          selBtn.className = 'pill-btn avatar-select-btn';
          selBtn.classList.toggle('is-active', inst.instanceId === snap.selectedInstanceId);
          const badge = inst.speaking ? ' 🗣' : (inst.loadError ? ' ⚠' : (!inst.loaded ? ' …' : ''));
          selBtn.textContent = `${inst.label}${badge}`;
          selBtn.addEventListener('click', () => {
            mgr.selectAvatar(inst.instanceId);
          });

          const visBtn = document.createElement('button');
          visBtn.type = 'button';
          visBtn.className = 'pill-btn avatar-vis-btn';
          visBtn.title = inst.visible ? '隐藏该数字人' : '显示该数字人';
          visBtn.textContent = inst.visible ? '👁' : '🚫';
          visBtn.addEventListener('click', () => {
            mgr.updateAvatar(inst.instanceId, { visible: !inst.visible });
            if (typeof onSyncNative === 'function') onSyncNative();
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'pill-btn avatar-del-btn';
          delBtn.title = '从场景移除';
          delBtn.textContent = '✕';
          delBtn.addEventListener('click', () => {
            mgr.removeAvatar(inst.instanceId);
            if (typeof onSyncNative === 'function') onSyncNative();
          });

          row.append(selBtn, visBtn, delBtn);
          instancesEl.appendChild(row);
        }
      }
    }

    // 3. Render Selected Avatar Inspector
    const sel = snap.instances.find((x) => x.instanceId === snap.selectedInstanceId) || snap.instances[0] || null;
    if (inspectorEl) {
      inspectorEl.hidden = !sel;
    }
    if (!sel) return;

    if (inspectorTitleEl) inspectorTitleEl.textContent = sel.label;
    if (inspectorCapsEl) {
      const capParts = [];
      capParts.push(sel.rigged ? '✅ 支持骨骼动画' : '🗿 静态网格模型');
      capParts.push(sel.hasExpressions ? '✅ 支持面部表情' : '— 无表情形态键');
      capParts.push(sel.hasLipSync ? '✅ 支持说话口型' : '— 无口型 Viseme');
      if (sel.loadError) capParts.push(`⚠ ${sel.loadError}`);
      inspectorCapsEl.textContent = capParts.join(' · ');
    }

    const bounds = typeof mgr.getRoomBounds === 'function' ? mgr.getRoomBounds() : null;
    if (sliderX) {
      if (bounds) { sliderX.min = String(+bounds.minX.toFixed(2)); sliderX.max = String(+bounds.maxX.toFixed(2)); }
      sliderX.value = String(sel.pos[0]);
    }
    if (valX) valX.textContent = `${sel.pos[0] >= 0 ? '+' : ''}${sel.pos[0].toFixed(2)} m`;
    if (sliderY) {
      if (bounds) { sliderY.min = String(+bounds.minY.toFixed(2)); sliderY.max = String(+bounds.maxY.toFixed(2)); }
      sliderY.value = String(sel.pos[1]);
    }
    if (valY) valY.textContent = `${sel.pos[1].toFixed(2)} m`;
    if (sliderZ) {
      if (bounds) { sliderZ.min = String(+bounds.minZ.toFixed(2)); sliderZ.max = String(+bounds.maxZ.toFixed(2)); }
      sliderZ.value = String(sel.pos[2]);
    }
    if (valZ) valZ.textContent = `${sel.pos[2].toFixed(2)} m`;
    if (sliderYaw) sliderYaw.value = String(sel.yawDeg);
    if (valYaw) valYaw.textContent = `${Math.round(sel.yawDeg)}°`;
    if (sliderScale) sliderScale.value = String(sel.scale);
    if (valScale) valScale.textContent = `${sel.scale.toFixed(2)}×`;

    // Animation chips
    if (animRowEl) {
      animRowEl.innerHTML = '';
      const entry = snap.catalog.find((c) => c.id === sel.avatarId);
      const anims = sel.rigged ? (entry?.animations || ['idle', 'wave', 'talk', 'static']) : ['static'];
      for (const aName of anims) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `pill-btn avatar-anim-btn${sel.animation === aName ? ' is-active' : ''}`;
        b.dataset.avatarAnim = aName;
        b.textContent = ANIM_LABELS[aName] || aName;
        b.disabled = !sel.rigged && aName !== 'static';
        b.addEventListener('click', () => {
          mgr.updateAvatar(sel.instanceId, { animation: aName });
          if (typeof onSyncNative === 'function') onSyncNative();
        });
        animRowEl.appendChild(b);
      }
    }

    // Expression chips
    if (exprRowEl) {
      exprRowEl.innerHTML = '';
      const exprs = sel.hasExpressions ? ['neutral', 'happy', 'surprised', 'sad', 'angry'] : ['neutral'];
      for (const eName of exprs) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `pill-btn avatar-expr-btn${sel.expression === eName ? ' is-active' : ''}`;
        b.dataset.avatarExpr = eName;
        b.textContent = EXPR_LABELS[eName] || eName;
        b.disabled = !sel.hasExpressions && eName !== 'neutral';
        b.addEventListener('click', () => {
          mgr.updateAvatar(sel.instanceId, { expression: eName });
          if (typeof onSyncNative === 'function') onSyncNative();
        });
        exprRowEl.appendChild(b);
      }
    }

    // Speech controls
    if (speechSectionEl) {
      speechSectionEl.hidden = !sel.hasLipSync;
    }
    if (btnSpeak) {
      btnSpeak.disabled = !sel.hasLipSync;
      btnSpeak.textContent = sel.speaking ? '🗣 说话中…' : '🗣 开始说话';
      btnSpeak.classList.toggle('is-active', Boolean(sel.speaking));
    }
    if (btnStopSpeak) {
      btnStopSpeak.hidden = !sel.speaking;
    }
  }

  // Bind static UI controls
  btnOpen?.addEventListener('click', () => setOpen(!open));
  btnClose?.addEventListener('click', () => setOpen(false));
  btnVrToggle?.addEventListener('click', () => {
    const mgr = getManager?.();
    if (!mgr) return;
    const next = mgr.setShowAvatarsInVr(!mgr.showAvatarsInVr);
    toast(next ? 'VR 模式：数字人已显示' : 'VR 模式：数字人已隐藏');
    if (typeof onSyncNative === 'function') onSyncNative();
  });

  chkVrDefault?.addEventListener('change', () => {
    const mgr = getManager?.();
    if (!mgr) return;
    mgr.setShowAvatarsInVr(Boolean(chkVrDefault.checked));
    if (typeof onSyncNative === 'function') onSyncNative();
  });

  btnClearAll?.addEventListener('click', () => {
    const mgr = getManager?.();
    if (!mgr) return;
    mgr.clearAvatars();
    setStatus('已清空场景中的所有数字人');
    if (typeof onSyncNative === 'function') onSyncNative();
  });

  btnImportGlb?.addEventListener('click', () => {
    inputLocalGlb?.click();
  });

  inputLocalGlb?.addEventListener('change', async () => {
    const file = inputLocalGlb.files?.[0];
    inputLocalGlb.value = '';
    if (!file) return;
    const mgr = getManager?.();
    if (!mgr) return;
    try {
      setStatus(`正在导入本地 Blender GLB：${file.name}…`);
      const added = await mgr.importLocalGlbFile(file);
      setStatus(`已导入并添加到场景：${added.label}`);
      toast(`已导入本地模型：${file.name}`);
    } catch (err) {
      setStatus(String(err?.message || err || '导入失败'));
      toast(String(err?.message || err || '导入失败'));
    }
  });

  const bindSelectedSlider = (el, key) => {
    el?.addEventListener('input', () => {
      const mgr = getManager?.();
      if (!mgr) return;
      const snap = mgr.getStateSnapshot();
      const id = snap.selectedInstanceId || snap.instances[0]?.instanceId;
      if (!id) return;
      mgr.updateAvatar(id, { [key]: Number(el.value) });
      if (typeof onSyncNative === 'function') onSyncNative();
    });
  };
  bindSelectedSlider(sliderX, 'x');
  bindSelectedSlider(sliderY, 'y');
  bindSelectedSlider(sliderZ, 'z');
  bindSelectedSlider(sliderYaw, 'yawDeg');
  bindSelectedSlider(sliderScale, 'scale');

  btnOpenDragPlace?.addEventListener('click', () => {
    const mgr = getManager?.();
    if (!mgr) return;
    const snap = mgr.getStateSnapshot();
    const id = snap.selectedInstanceId || snap.instances[0]?.instanceId;
    if (!id) return;
    setOpen(false);
    if (typeof onOpenUnifiedPlace === 'function') {
      onOpenUnifiedPlace(id);
    }
  });

  btnPlaceHere?.addEventListener('click', () => {
    const mgr = getManager?.();
    if (!mgr) return;
    const snap = mgr.getStateSnapshot();
    const id = snap.selectedInstanceId || snap.instances[0]?.instanceId;
    if (!id) return;
    const hp = typeof getHeadPose === 'function' ? getHeadPose() : null;
    const hx = Number(hp?.x) || 0;
    const hz = Number(hp?.z) || 0;
    const yawRad = ((Number(hp?.yawDeg) || 0) * Math.PI) / 180;
    const fx = -Math.sin(yawRad);
    const fz = -Math.cos(yawRad);
    const dist = 1.65;
    const bounds = typeof mgr.getRoomBounds === 'function' ? mgr.getRoomBounds() : null;
    mgr.updateAvatar(id, {
      x: hx + fx * dist,
      y: bounds ? bounds.floorY : undefined,
      z: hz + fz * dist,
      yawDeg: (Number(hp?.yawDeg) || 0),
    });
    if (typeof onSyncNative === 'function') onSyncNative();
  });

  btnResetPos?.addEventListener('click', () => {
    const mgr = getManager?.();
    if (!mgr) return;
    const snap = mgr.getStateSnapshot();
    const id = snap.selectedInstanceId || snap.instances[0]?.instanceId;
    if (!id) return;
    if (typeof mgr.resetAvatarPlacement === 'function') {
      mgr.resetAvatarPlacement(id);
    } else {
      const slot = mgr.computeNextAvatarSlot();
      mgr.updateAvatar(id, { pos: slot.pos, yawDeg: slot.yawDeg, scale: 1.0 });
    }
    if (typeof onSyncNative === 'function') onSyncNative();
  });

  if (speechPresetsEl) {
    speechPresetsEl.innerHTML = '';
    DEMO_SPEECH_PHRASES.forEach((phrase, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pill-btn avatar-speech-preset-btn';
      b.textContent = i === 0 ? '示例 1 (中文测试)' : (i === 1 ? '示例 2 (场景介绍)' : 'Sample 3 (EN)');
      b.addEventListener('click', () => {
        if (speechInputEl) speechInputEl.value = phrase;
        const mgr = getManager?.();
        const snap = mgr?.getStateSnapshot();
        const id = snap?.selectedInstanceId || snap?.instances[0]?.instanceId;
        if (mgr && id) {
          mgr.speakAvatar(id, phrase);
          if (typeof onSyncNative === 'function') onSyncNative();
        }
      });
      speechPresetsEl.appendChild(b);
    });
  }

  btnSpeak?.addEventListener('click', () => {
    const mgr = getManager?.();
    if (!mgr) return;
    const snap = mgr.getStateSnapshot();
    const id = snap.selectedInstanceId || snap.instances[0]?.instanceId;
    if (!id) return;
    const txt = (speechInputEl?.value || '').trim() || DEMO_SPEECH_PHRASES[0];
    if (speechInputEl && !speechInputEl.value.trim()) speechInputEl.value = txt;
    mgr.speakAvatar(id, txt);
    if (typeof onSyncNative === 'function') onSyncNative();
  });

  btnStopSpeak?.addEventListener('click', () => {
    const mgr = getManager?.();
    if (!mgr) return;
    mgr.stopSpeech();
    if (typeof onSyncNative === 'function') onSyncNative();
  });

  return {
    render: renderUi,
    setOpen,
    isOpen: () => open,
  };
}
