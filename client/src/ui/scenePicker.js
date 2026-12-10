/**
 * G4D-C09 Grouped Scene Picker & Persistent Corner Version Badge (`client/src/ui/scenePicker.js`).
 *
 * Pure ESM helpers (`buildGroupedCatalogView`, `formatCornerBadgeText`) work in Node.js tests
 * with ZERO DOM globals, while `createScenePicker` drives the touch-friendly 3-group dropdown:
 *   1. ⭐ 最新 (always visible, strictly 1 item)
 *   2. 🔧 校准工具 (`calib-6dof`)
 *   3. 📦 旧版本（过时，仅供对照）(collapsed by default behind "显示旧版本")
 */

const DEFAULT_GROUPS = [
  { id: "latest", title: "⭐ 最新", collapsedByDefault: false },
  { id: "calibration", title: "🔧 校准工具", collapsedByDefault: false },
  {
    id: "legacy",
    title: "📦 旧版本（过时，仅供对照）",
    collapsedByDefault: true,
    toggleShowLabel: "显示旧版本",
    toggleHideLabel: "隐藏旧版本",
  },
];

function inferGroupForVariant(sc, v, catalog) {
  if (v?.group === "latest" || v?.group === "calibration" || v?.group === "legacy") {
    return v.group;
  }
  if (sc?.group === "latest" || sc?.group === "calibration" || sc?.group === "legacy") {
    return sc.group;
  }
  if (sc?.id === "calib-6dof" || sc?.procedural || v?.procedural) {
    return "calibration";
  }
  if (
    catalog &&
    sc?.id === catalog.defaultScene &&
    (!catalog.defaultVariant || v?.id === catalog.defaultVariant)
  ) {
    return "latest";
  }
  return "legacy";
}

/**
 * Organizes any catalog JSON into the exact 3 ordered G4D-C09 groups,
 * defensively removing blank entries and deduplicating against `⭐ 最新`.
 */
export function buildGroupedCatalogView(catalog) {
  const groupDefs = new Map();
  for (const g of DEFAULT_GROUPS) {
    groupDefs.set(g.id, { ...g, items: [], sections: [] });
  }
  if (Array.isArray(catalog?.groups)) {
    for (const g of catalog.groups) {
      if (g && groupDefs.has(g.id)) {
        groupDefs.set(g.id, {
          ...groupDefs.get(g.id),
          ...g,
          items: [],
          sections: [],
        });
      }
    }
  }

  const latestFiles = new Set();
  const seenKeys = new Set();
  const scenes = Array.isArray(catalog?.scenes) ? catalog.scenes : [];

  // First pass: collect latest item(s) so stale duplicate raw files never sneak into legacy
  const rawEntries = [];
  for (const sc of scenes) {
    if (!sc || !Array.isArray(sc.variants)) continue;
    for (const v of sc.variants) {
      if (!v || !v.id) continue;
      const displayName = String(v.shortLabel || v.label || "").trim();
      if (!displayName) continue;
      const key = `${sc.id}::${v.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const groupId = inferGroupForVariant(sc, v, catalog);
      if (groupId === "latest" && v.file) latestFiles.add(v.file);
      rawEntries.push({
        key,
        sceneId: sc.id,
        variantId: v.id,
        groupId,
        displayName,
        versionTag: String(v.versionTag || "").trim(),
        contentTitle: String(v.contentTitle || "").trim(),
        releaseDate: String(v.releaseDate || "").trim(),
        cornerLabel: String(v.cornerLabel || "").trim(),
        deprecated: groupId === "legacy" || Boolean(v.deprecated),
        deprecatedReason: String(v.deprecatedReason || "").trim(),
        sectionId: sc.id,
        sectionTitle: String(sc.zh_title || sc.title || sc.id).trim(),
        sectionNote: String(v.legacySectionNote || sc.sectionNote || "").trim(),
        file: String(v.file || ""),
        variant: v,
        scene: sc,
      });
    }
  }

  const legacySectionMap = new Map();
  for (const entry of rawEntries) {
    if (entry.groupId === "legacy" && entry.file && latestFiles.has(entry.file)) {
      // Skip unstreamed duplicate of the currently active latest release
      continue;
    }
    const bucket = groupDefs.get(entry.groupId);
    if (!bucket) continue;
    if (entry.groupId === "latest" && bucket.items.length >= 1) {
      // Strictly keep 1 item in ⭐ 最新; demote any extras to legacy
      const legBucket = groupDefs.get("legacy");
      entry.groupId = "legacy";
      entry.deprecated = true;
      if (!entry.deprecatedReason) entry.deprecatedReason = "旧版本";
      legBucket.items.push(entry);
      continue;
    }
    bucket.items.push(entry);
    if (entry.groupId === "legacy") {
      let sec = legacySectionMap.get(entry.sectionId);
      if (!sec) {
        sec = {
          sceneId: entry.sectionId,
          title: entry.sectionTitle,
          note: entry.sectionNote,
          items: [],
        };
        legacySectionMap.set(entry.sectionId, sec);
        bucket.sections.push(sec);
      }
      sec.items.push(entry);
    }
  }

  return {
    groups: [
      groupDefs.get("latest"),
      groupDefs.get("calibration"),
      groupDefs.get("legacy"),
    ],
    latest: groupDefs.get("latest"),
    calibration: groupDefs.get("calibration"),
    legacy: groupDefs.get("legacy"),
  };
}

/**
 * Formats the persistent corner version badge text shown on screenshots:
 * e.g. `⭐ V5 v2 · 11-23 · OTA v1.3.2` or `📦 旧版 V4 连续 · 11-22 · OTA v1.3.2`.
 */
export function formatCornerBadgeText({
  variant = null,
  sceneId = "",
  updaterSummary = null,
  serverOtaVersion = null,
} = {}) {
  let contentPart = "";
  let prefix = "⭐";
  let isLegacy = false;

  if (variant) {
    const grp = variant.group || (variant.deprecated ? "legacy" : sceneId === "calib-6dof" ? "calibration" : "latest");
    if (grp === "calibration") prefix = "🔧";
    else if (grp === "legacy" || variant.deprecated) {
      prefix = "📦";
      isLegacy = true;
    }
    if (variant.cornerLabel) {
      contentPart = variant.cornerLabel;
    } else if (variant.versionTag && variant.releaseDate) {
      contentPart = isLegacy
        ? `${variant.versionTag} (旧) · ${variant.releaseDate}`
        : `${variant.versionTag} · ${variant.releaseDate}`;
    } else {
      contentPart = String(variant.shortLabel || variant.label || sceneId || "加载中").trim();
    }
  } else if (sceneId === "calib-6dof") {
    prefix = "🔧";
    contentPart = "6DoF 校准 · 11-23";
  } else {
    contentPart = sceneId || "初始化中";
  }

  let appPart = "Web";
  if (updaterSummary) {
    const ver = String(updaterSummary.effectiveVersion || updaterSummary.bundleVersion || "").trim();
    if (updaterSummary.isOta && ver) {
      appPart = `OTA v${ver}`;
    } else if (updaterSummary.nativePluginAvailable && ver) {
      appPart = `App v${ver}`;
    } else if (serverOtaVersion) {
      appPart = `Web · v${String(serverOtaVersion).trim()}`;
    }
  } else if (serverOtaVersion) {
    appPart = `Web · v${String(serverOtaVersion).trim()}`;
  }

  return {
    text: `${prefix} ${contentPart} · ${appPart}`,
    isLegacy,
    prefix,
    contentPart,
    appPart,
  };
}

/**
 * Mounts the interactive 3-group Scene Picker button + popover panel.
 */
export function createScenePicker({
  rootEl,
  btnEl,
  btnLabelEl,
  panelEl,
  legacySelectEl = null,
  onSelect,
  onInteract = null,
} = {}) {
  if (!btnEl || !panelEl || typeof document === "undefined") return null;

  let isOpen = false;
  let showLegacy = false;
  let currentKey = "";
  let currentCatalog = null;
  let groupedView = null;

  function setOpen(open) {
    isOpen = Boolean(open);
    panelEl.hidden = !isOpen;
    btnEl.setAttribute("aria-expanded", String(isOpen));
    rootEl?.classList?.toggle("open", isOpen);
    if (isOpen && typeof window !== "undefined") {
      try {
        if (window.innerWidth <= 600) {
          const rect = btnEl.getBoundingClientRect();
          if (rect && rect.bottom > 0) {
            const topPx = Math.round(rect.bottom + 6);
            panelEl.style.top = `${topPx}px`;
            panelEl.style.maxHeight = `${Math.max(200, Math.round(window.innerHeight - topPx - 110))}px`;
          }
        } else {
          panelEl.style.top = "";
          panelEl.style.maxHeight = "";
        }
      } catch (_) {}
    }
    if (onInteract) onInteract(isOpen);
  }

  function updateButtonLabel(selectedEntry) {
    const labelTarget = btnLabelEl || btnEl;
    if (!selectedEntry) {
      labelTarget.textContent = "选择测试场景";
      btnEl.classList.remove("is-latest", "is-calib", "is-legacy");
      return;
    }
    const icon =
      selectedEntry.groupId === "latest"
        ? "⭐"
        : selectedEntry.groupId === "calibration"
          ? "🔧"
          : "📦";
    const legacyTag = selectedEntry.deprecated ? "[旧版] " : "";
    labelTarget.textContent = `${icon} ${legacyTag}${selectedEntry.displayName}`;
    btnEl.classList.toggle("is-latest", selectedEntry.groupId === "latest");
    btnEl.classList.toggle("is-calib", selectedEntry.groupId === "calibration");
    btnEl.classList.toggle("is-legacy", selectedEntry.groupId === "legacy");
  }

  function createItemButton(entry) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sp-item";
    btn.dataset.sceneKey = entry.key;
    btn.dataset.sceneId = entry.sceneId;
    btn.dataset.variantId = entry.variantId;
    btn.dataset.group = entry.groupId;
    if (entry.key === currentKey) btn.classList.add("active");
    if (entry.deprecated) btn.classList.add("is-legacy");
    if (entry.groupId === "latest") btn.classList.add("is-latest");

    const mainRow = document.createElement("div");
    mainRow.className = "sp-item-main";

    const titleSpan = document.createElement("span");
    titleSpan.className = "sp-item-title";
    titleSpan.textContent = entry.displayName;
    mainRow.appendChild(titleSpan);

    if (entry.key === currentKey) {
      const checkSpan = document.createElement("span");
      checkSpan.className = "sp-item-check";
      checkSpan.textContent = "当前";
      mainRow.appendChild(checkSpan);
    }
    btn.appendChild(mainRow);

    if (entry.deprecated && entry.deprecatedReason) {
      const metaRow = document.createElement("div");
      metaRow.className = "sp-item-meta";
      const reasonBadge = document.createElement("span");
      reasonBadge.className = "sp-reason-pill";
      reasonBadge.textContent = entry.deprecatedReason;
      metaRow.appendChild(reasonBadge);
      btn.appendChild(metaRow);
    }

    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      setOpen(false);
      if (typeof onSelect === "function") {
        onSelect(entry.sceneId, entry.variantId, entry);
      }
    });
    return btn;
  }

  function renderPanel() {
    panelEl.innerHTML = "";
    if (!groupedView) return;

    // Group 1: ⭐ 最新
    const latestGrp = groupedView.latest;
    if (latestGrp && latestGrp.items.length > 0) {
      const sec = document.createElement("div");
      sec.className = "sp-group sp-group-latest";
      sec.dataset.group = "latest";
      const hdr = document.createElement("div");
      hdr.className = "sp-group-title";
      hdr.textContent = latestGrp.title;
      sec.appendChild(hdr);
      for (const item of latestGrp.items) {
        sec.appendChild(createItemButton(item));
      }
      panelEl.appendChild(sec);
    }

    // Group 2: 🔧 校准工具
    const calibGrp = groupedView.calibration;
    if (calibGrp && calibGrp.items.length > 0) {
      const sec = document.createElement("div");
      sec.className = "sp-group sp-group-calib";
      sec.dataset.group = "calibration";
      const hdr = document.createElement("div");
      hdr.className = "sp-group-title";
      hdr.textContent = calibGrp.title;
      sec.appendChild(hdr);
      for (const item of calibGrp.items) {
        sec.appendChild(createItemButton(item));
      }
      panelEl.appendChild(sec);
    }

    // Group 3: 📦 旧版本（过时，仅供对照） — collapsed by default!
    const legacyGrp = groupedView.legacy;
    if (legacyGrp && legacyGrp.items.length > 0) {
      const sec = document.createElement("div");
      sec.className = "sp-group sp-group-legacy";
      sec.dataset.group = "legacy";

      const hdrRow = document.createElement("div");
      hdrRow.className = "sp-legacy-header";

      const hdrTitle = document.createElement("span");
      hdrTitle.className = "sp-group-title";
      hdrTitle.textContent = legacyGrp.title;
      hdrRow.appendChild(hdrTitle);

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.id = "btn-toggle-legacy-scenes";
      toggleBtn.className = "sp-legacy-toggle";
      toggleBtn.setAttribute("aria-expanded", String(showLegacy));
      const showLbl = legacyGrp.toggleShowLabel || "显示旧版本";
      const hideLbl = legacyGrp.toggleHideLabel || "隐藏旧版本";
      toggleBtn.textContent = showLegacy
        ? `▾ ${hideLbl} (${legacyGrp.items.length})`
        : `▸ ${showLbl} (${legacyGrp.items.length})`;
      toggleBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        showLegacy = !showLegacy;
        renderPanel();
        if (onInteract) onInteract(true);
      });
      hdrRow.appendChild(toggleBtn);
      sec.appendChild(hdrRow);

      const listWrap = document.createElement("div");
      listWrap.id = "scene-picker-legacy-list";
      listWrap.className = "sp-legacy-list";
      listWrap.hidden = !showLegacy;

      if (showLegacy) {
        for (const subSec of legacyGrp.sections) {
          if (subSec.note || subSec.sceneId === "demo-h") {
            const subHdr = document.createElement("div");
            subHdr.className = "sp-sub-banner";
            if (subSec.sceneId === "demo-h") subHdr.classList.add("is-demoh");
            subHdr.textContent = subSec.note || subSec.title;
            listWrap.appendChild(subHdr);
          }
          for (const item of subSec.items) {
            listWrap.appendChild(createItemButton(item));
          }
        }
      }
      sec.appendChild(listWrap);
      panelEl.appendChild(sec);
    }
  }

  function syncLegacySelect() {
    if (!legacySelectEl || !groupedView) return;
    legacySelectEl.innerHTML = "";
    for (const grp of groupedView.groups) {
      if (!grp || grp.items.length === 0) continue;
      const og = document.createElement("optgroup");
      og.label = grp.title;
      for (const item of grp.items) {
        const opt = document.createElement("option");
        opt.value = item.key;
        opt.textContent = item.deprecated && item.deprecatedReason
          ? `${item.displayName}（${item.deprecatedReason}）`
          : item.displayName;
        if (item.key === currentKey) opt.selected = true;
        og.appendChild(opt);
      }
      legacySelectEl.appendChild(og);
    }
  }

  function populate(catalog, sceneId, variantId) {
    currentCatalog = catalog;
    groupedView = buildGroupedCatalogView(catalog);
    currentKey = sceneId && variantId ? `${sceneId}::${variantId}` : "";

    let activeEntry = null;
    for (const grp of groupedView.groups) {
      for (const item of grp.items) {
        if (item.key === currentKey) {
          activeEntry = item;
          break;
        }
      }
      if (activeEntry) break;
    }
    if (!activeEntry && groupedView.latest.items[0]) {
      activeEntry = groupedView.latest.items[0];
    }

    updateButtonLabel(activeEntry);
    renderPanel();
    syncLegacySelect();
    return groupedView;
  }

  btnEl.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setOpen(!isOpen);
  });

  document.addEventListener("pointerdown", (ev) => {
    if (!isOpen) return;
    if (rootEl && rootEl.contains(ev.target)) return;
    setOpen(false);
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && isOpen) setOpen(false);
  });

  return {
    populate,
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!isOpen),
    isOpen: () => isOpen,
    setShowLegacy: (flag) => {
      showLegacy = Boolean(flag);
      renderPanel();
    },
    isLegacyExpanded: () => showLegacy,
    getGroupedView: () => groupedView,
  };
}
