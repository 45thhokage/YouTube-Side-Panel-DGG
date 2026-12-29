/**
 * Full settings page.
 *
 * ONE per-channel system: the Channel layouts card lists the global default plus
 * every channel that has its own layout, and edits whichever one is selected
 * inline (tabs, order, width, default tab).  There is no separate layout-memory
 * or profile section any more.
 */
document.addEventListener("DOMContentLoaded", () => {
  const P = globalThis.YTSPPrefs;
  const Sort = globalThis.YTSPTabSort;

  const enabledToggle = document.getElementById("enabled-toggle");
  const modeSession = document.getElementById("mode-session");
  const modePermanent = document.getElementById("mode-permanent");
  const modeHelper = document.getElementById("mode-helper");
  const rememberToggle = document.getElementById("remember-toggle");
  const channelInput = document.getElementById("channel-input");
  const btnAddChannel = document.getElementById("btn-add-channel");
  const layoutsCount = document.getElementById("layouts-count");
  const layoutList = document.getElementById("layout-list");
  const layoutEditorTitle = document.getElementById("layout-editor-title");
  const tabPrefsEl = document.getElementById("tab-prefs");
  const playerWidthInput = document.getElementById("player-width");
  const defaultTabSel = document.getElementById("default-tab");
  const rowDefaultTab = document.getElementById("row-default-tab");
  const btnRemoveLayout = document.getElementById("btn-remove-layout");
  const btnSetGlobal = document.getElementById("btn-set-global");
  const btnClearLayouts = document.getElementById("btn-clear-layouts");
  const minSidebar = document.getElementById("min-sidebar");
  const smoothToggle = document.getElementById("smooth-toggle");
  const killChannelAutoplayToggle = document.getElementById("kill-channel-autoplay-toggle");
  const hideEmbedPauseToggle = document.getElementById("hide-embed-pause-toggle");
  const btnReset = document.getElementById("btn-reset");
  const btnClearPrefs = document.getElementById("btn-clear-prefs");
  const prefsStorageSize = document.getElementById("prefs-storage-size");
  const prefsStorageQuota = document.getElementById("prefs-storage-quota");
  const layoutsStorageSize = document.getElementById("layouts-storage-size");
  const layoutsStorageQuota = document.getElementById("layouts-storage-quota");
  const toast = document.getElementById("toast");
  const versionEl = document.getElementById("ext-version");
  const presetList = document.getElementById("preset-list");
  const presetName = document.getElementById("preset-name");
  const presetTarget = document.getElementById("preset-target");
  const btnPresetAdd = document.getElementById("btn-preset-add");
  const btnPresetRestore = document.getElementById("btn-preset-restore");
  const presetsStorageSize = document.getElementById("presets-storage-size");
  const presetEditor = document.getElementById("preset-editor");
  const presetEditorTitle = document.getElementById("preset-editor-title");
  const presetTabPrefs = document.getElementById("preset-tab-prefs");
  const presetWidthInput = document.getElementById("preset-width");
  const presetDefaultTab = document.getElementById("preset-default-tab");
  const presetEditorNote = document.getElementById("preset-editor-note");
  const btnBackupExport = document.getElementById("btn-backup-export");
  const btnBackupReplace = document.getElementById("btn-backup-replace");
  const btnBackupMerge = document.getElementById("btn-backup-merge");
  const backupFile = document.getElementById("backup-file");
  const backupNote = document.getElementById("backup-note");
  const presetEmpty = document.getElementById("preset-empty");

  // Version badge mirrors the manifest instead of a hard-coded string.
  if (versionEl && chrome.runtime && chrome.runtime.getManifest) {
    versionEl.textContent = "v" + chrome.runtime.getManifest().version;
  }

  let mode = "permanent";
  let prefs = P.defaultPrefs();
  /** Canonical channel id → layout. */
  let layouts = {};
  /** { version, seeded, items } — named layout templates. */
  let presets = P.defaultPresetStore();
  /** Preset id whose name is being edited inline, if any. */
  let renamingId = null;
  /** Preset id open in the preset editor below the list, if any. */
  let editingPresetId = null;
  /** What the next file picker does with the chosen backup. */
  let importMode = "replace";
  /** null = editing the global default, otherwise a key in `layouts`. */
  let selected = null;
  /** The save in flight, if any; an edit made meanwhile asks for another pass. */
  let saving = null;
  let saveAgain = false;
  /** Another page wrote while we were saving: re-read once the save is done. */
  let changedElsewhere = false;

  function showToast(text) {
    toast.textContent = text;
    toast.classList.add("show");
    setTimeout(() => {
      if (toast.textContent === text) {
        toast.textContent = "";
        toast.classList.remove("show");
      }
    }, 2400);
  }

  // ── page features (Row Fixer, playlist duration) ─────────────
  // Every control carries data-pref="<key>" for a field of
  // shared/feature-prefs.js; ints get a −/+ stepper built here.  Edits are
  // written with the global prefs only (no layout/preset round-trip), queued
  // so rapid clicks land in order, and re-applied over any reload of prefs
  // until they are confirmed stored.
  const F = globalThis.YTSPFeatures || null;
  const featureControls = [];
  let featurePending = {};
  let featureTimer = null;
  let featureChain = Promise.resolve();

  const FEATURE_TOASTS = {
    rowFixer: ["Row Fixer on", "Row Fixer off — YouTube's own grid is back"],
    playlistDuration: ["Playlist duration on", "Playlist duration off"],
  };

  function buildStepper(host, key, field) {
    const label = host.dataset.label || key;
    host.setAttribute("role", "group");
    host.setAttribute("aria-label", label);
    const minus = document.createElement("button");
    minus.type = "button";
    minus.textContent = "−";
    minus.setAttribute("aria-label", "Fewer: " + label);
    const out = document.createElement("output");
    out.setAttribute("aria-live", "polite");
    const plus = document.createElement("button");
    plus.type = "button";
    plus.textContent = "+";
    plus.setAttribute("aria-label", "More: " + label);
    host.append(minus, out, plus);
    minus.addEventListener("click", () => setFeature(key, (prefs[key] ?? field.def) - 1));
    plus.addEventListener("click", () => setFeature(key, (prefs[key] ?? field.def) + 1));
    return { minus, out, plus };
  }

  function setupFeatureControls() {
    if (!F) return;
    document.querySelectorAll("[data-pref]").forEach((el) => {
      const key = el.dataset.pref;
      const field = F.FIELDS[key];
      if (!field) return;
      if (field.type === "bool") {
        el.addEventListener("change", () => {
          setFeature(key, !!el.checked);
          const t = FEATURE_TOASTS[key];
          if (t) showToast(el.checked ? t[0] : t[1]);
        });
        featureControls.push({ key, field, el });
      } else {
        featureControls.push(Object.assign({ key, field, el }, buildStepper(el, key, field)));
      }
    });
  }

  function syncFeatures() {
    if (!F) return;
    featureControls.forEach((c) => {
      const v = prefs[c.key] ?? c.field.def;
      if (c.field.type === "bool") {
        c.el.checked = !!v;
      } else {
        c.out.textContent = String(v);
        c.minus.disabled = v <= c.field.min;
        c.plus.disabled = v >= c.field.max;
      }
    });
    document.querySelectorAll("[data-master]").forEach((box) => {
      const on = prefs[box.dataset.master] !== false;
      box.classList.toggle("is-off", !on);
      box.setAttribute("aria-disabled", on ? "false" : "true");
      if (!on) {
        box.querySelectorAll("input, button").forEach((ctrl) => { ctrl.disabled = true; });
      } else {
        featureControls.forEach((c) => {
          if (box.contains(c.el) && c.field.type === "bool") c.el.disabled = false;
        });
      }
    });
    const sample = document.getElementById("playlist-sample");
    if (sample) {
      sample.dataset.speeds = prefs.playlistDurationSpeeds === false ? "off" : "on";
      sample.dataset.sort = prefs.playlistSort === false ? "off" : "on";
    }
    renderRowPreview();
  }

  function setFeature(key, value) {
    const v = F.normalizeField(key, value);
    prefs[key] = v;
    featurePending[key] = v;
    syncFeatures();
    clearTimeout(featureTimer);
    featureTimer = setTimeout(saveFeatures, 180);
  }

  function saveFeatures() {
    featureChain = featureChain.then(async () => {
      const sent = Object.assign({}, featurePending);
      Object.assign(prefs, sent);
      const result = await P.saveFull(mode, prefs);
      mode = result.mode;
      Object.keys(sent).forEach((k) => {
        if (featurePending[k] === sent[k]) delete featurePending[k];
      });
      await refreshStorageUsage();
    }).catch((err) => {
      console.warn("[YTSP] saving feature settings failed", err);
    });
    return featureChain;
  }

  /** A small schematic of the Home grid, drawn from the Row Fixer counts. */
  function renderRowPreview() {
    const host = document.getElementById("row-preview");
    const caption = document.getElementById("row-preview-caption");
    if (!host || !F) return;
    const get = (k) => prefs[k] ?? F.FIELDS[k].def;
    const on = prefs.rowFixer !== false;
    const videos = on ? get("rowVideosPerRow") : 4;
    const shorts = on ? get("rowShortsPerRow") : 6;
    const posts = on ? get("rowPostsPerRow") : 3;
    const avatars = !(on && prefs.rowHideAvatars === true);
    const fullTitles = on && prefs.rowFullTitles !== false;
    const hideShorts = on && prefs.rowHideShorts === true;

    if (caption) {
      caption.textContent = on
        ? videos + " videos · " + (hideShorts ? "no Shorts" : shorts + " Shorts") + " · " + posts + " posts"
        : "YouTube default";
    }

    host.innerHTML = "";
    const add = (parent, tag, cls) => {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      parent.appendChild(node);
      return node;
    };
    const grid = (cols) => {
      const g = add(host, "div", "mock-grid");
      g.style.gridTemplateColumns = "repeat(" + cols + ", minmax(0, 1fr))";
      return g;
    };

    add(host, "div", "mock-label").textContent = "Videos";
    const vids = grid(videos);
    for (let i = 0; i < videos * 2; i++) {
      const v = add(vids, "div", "mock-video");
      add(v, "div", "mock-thumb");
      const meta = add(v, "div", "mock-meta");
      if (avatars) add(meta, "div", "mock-avatar");
      const lines = add(meta, "div", "mock-lines");
      add(lines, "i");
      if (fullTitles) add(lines, "i");
      add(lines, "i");
    }

    if (!hideShorts) {
      add(host, "div", "mock-label").textContent = "Shorts";
      const sh = grid(shorts);
      for (let i = 0; i < shorts; i++) add(sh, "div", "mock-short");
    }

    add(host, "div", "mock-label").textContent = "Posts";
    const ps = grid(posts);
    for (let i = 0; i < posts; i++) add(ps, "div", "mock-post");
  }

  // −/+ around the number fields: step the input, then fire one `change`
  // once the clicks stop, so its own handler saves the final value once.
  function setupNumberSteppers() {
    document.querySelectorAll(".num-stepper").forEach((wrap) => {
      const input = wrap.querySelector("input[type='number']");
      if (!input) return;
      let timer = null;
      // Held here, not just in the field: a re-render from another save can
      // rewrite input.value while the clicks are still being gathered.
      let pending = null;
      wrap.querySelectorAll("button[data-step]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (pending !== null) input.value = pending;
          if (btn.dataset.step === "1") input.stepUp(); else input.stepDown();
          pending = input.value;
          clearTimeout(timer);
          timer = setTimeout(() => {
            input.value = pending;
            pending = null;
            input.dispatchEvent(new Event("change"));
          }, 350);
        });
      });
    });
  }

  // Side-nav: highlight the last section whose top has passed under the
  // sticky header (the final one once the page is scrolled to the end), and
  // keep that link in view when the nav is a horizontal strip.
  function setupNav() {
    const nav = document.querySelector(".sidenav");
    const links = Array.prototype.slice.call(document.querySelectorAll(".sidenav a[href^='#']"));
    if (!nav || !links.length) return;
    const sections = links
      .map((a) => document.getElementById(a.getAttribute("href").slice(1)))
      .filter(Boolean);
    let current = null;
    let queued = false;

    const mark = () => {
      queued = false;
      const line = (parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 100) + 8;
      let id = sections.length ? sections[0].id : null;
      sections.forEach((sec) => {
        if (sec.getBoundingClientRect().top <= line) id = sec.id;
      });
      const doc = document.documentElement;
      if (window.innerHeight + window.scrollY >= doc.scrollHeight - 4 && sections.length) {
        id = sections[sections.length - 1].id;
      }
      if (id === current) return;
      current = id;
      links.forEach((a) => {
        const on = a.getAttribute("href") === "#" + id;
        a.classList.toggle("active", on);
        if (on) a.setAttribute("aria-current", "true"); else a.removeAttribute("aria-current");
        if (on && nav.scrollWidth > nav.clientWidth) {
          const left = a.offsetLeft - (nav.clientWidth - a.offsetWidth) / 2;
          nav.scrollLeft = Math.max(0, left);
        }
      });
    };
    const queue = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(mark);
    };
    window.addEventListener("scroll", queue, { passive: true });
    window.addEventListener("resize", queue);
    window.addEventListener("hashchange", queue);
    mark();
    setTimeout(mark, 60);
  }

  function updateModeUI() {
    modeSession.classList.toggle("active", mode === "session");
    modePermanent.classList.toggle("active", mode === "permanent");
    modeHelper.textContent = mode === "permanent"
      ? "Preferences are saved and will survive browser restarts."
      : "Preferences last for this browser session only (cleared on next browser launch).";
  }

  // ── what the editor below edits ──────────────────────────────

  function selectedLayout() {
    return selected && layouts[selected] ? layouts[selected] : null;
  }

  function target() {
    return selectedLayout() || prefs;
  }

  function visibleTargetTabs() {
    const t = target();
    return (t.tabOrder || []).filter((tab) => t.tabVisibility[tab] !== false);
  }

  /** A tab's name where no stylesheet capitalises it (selects, summaries). */
  function tabTitle(tab) {
    const name = P.tabLabel(tab) || "";
    return name.charAt(0).toUpperCase() + name.slice(1);
  }

  function formatWidthPct(entry) {
    const p = entry && typeof entry.playerWidthPercent === "number"
      ? entry.playerWidthPercent
      : P.DEFAULT_WIDTH;
    return Math.round(p * 100) + "%";
  }

  // ── the list ─────────────────────────────────────────────────

  function renderLayoutList() {
    const keys = Object.keys(layouts).sort((a, b) => {
      const la = P.profileDisplayName(a, layouts[a]).toLowerCase();
      const lb = P.profileDisplayName(b, layouts[b]).toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : 0;
    });

    const automatic = keys.filter((key) => layouts[key].draft).length;
    layoutsCount.textContent = keys.length === 0
      ? "No channel layouts yet — every channel uses the global default."
      : keys.length + " channel layout" + (keys.length === 1 ? "" : "s") +
        (automatic ? " · " + automatic + " automatic" : "");

    layoutList.innerHTML = "";

    const rows = [{
      key: null,
      name: "Global default",
      meta: formatWidthPct(prefs) + " · used by every channel without its own layout",
      tag: null,
    }];

    keys.forEach((key) => {
      const layout = layouts[key];
      const shown = P.profileDisplayName(key, layout);
      // Don't repeat whichever id is already the row's title.
      const aliases = (Array.isArray(layout.aliases) ? layout.aliases : [])
        .filter((a) => a && a !== shown);
      rows.push({
        key: key,
        name: shown,
        meta: [
          shown === key ? null : key,
          aliases.length ? "also: " + aliases.join(", ") : null,
          formatWidthPct(layout),
          "opens " + tabTitle(layout.activeTab),
        ].filter(Boolean).join(" · "),
        tag: layout.draft ? "automatic" : "saved",
      });
    });

    rows.forEach((row) => {
      const item = document.createElement("div");
      item.className = "memory-item clickable" + ((selected || null) === row.key ? " selected" : "");
      item.title = row.key ? "Click to edit this channel's layout" : "Click to edit the global default";

      const main = document.createElement("div");
      main.className = "memory-item-main";

      const title = document.createElement("div");
      title.className = "memory-item-title";
      title.textContent = row.name;

      const meta = document.createElement("div");
      meta.className = "memory-item-meta";
      meta.textContent = row.meta;

      main.append(title, meta);
      item.appendChild(main);

      if (row.tag) {
        const tag = document.createElement("span");
        tag.className = "tag" + (row.tag === "saved" ? " saved" : "");
        tag.textContent = row.tag;
        item.appendChild(tag);
      }

      item.addEventListener("click", () => {
        selected = row.key;
        renderLayoutList();
        renderEditor();
        renderTabs();
        // The preset rows and the preset editor both name the target they
        // apply to, which just changed.
        renderPresets();
        renderPresetEditor();
      });

      if (row.key) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "btn-x";
        remove.title = "Remove this channel layout";
        remove.textContent = "×";
        remove.addEventListener("click", (event) => {
          event.stopPropagation();
          removeLayout(row.key);
        });
        item.appendChild(remove);
      }

      layoutList.appendChild(item);
    });
  }

  // ── the editor ───────────────────────────────────────────────

  function renderEditor() {
    const layout = selectedLayout();
    const isLayout = !!layout;

    layoutEditorTitle.textContent = isLayout
      ? "Editing " + P.profileDisplayName(selected, layout)
      : "Editing the global default";

    const pct = Math.round((typeof target().playerWidthPercent === "number"
      ? target().playerWidthPercent
      : P.DEFAULT_WIDTH) * 100);
    playerWidthInput.value = String(pct);

    rowDefaultTab.style.display = isLayout ? "" : "none";
    btnRemoveLayout.disabled = !isLayout;
    btnSetGlobal.disabled = !isLayout;

    if (!isLayout) return;

    const visible = visibleTargetTabs();
    defaultTabSel.innerHTML = "";
    visible.forEach((tab) => {
      const opt = document.createElement("option");
      opt.value = tab;
      opt.textContent = tabTitle(tab);
      defaultTabSel.appendChild(opt);
    });
    defaultTabSel.value = visible.indexOf(layout.activeTab) === -1
      ? (visible[0] || "")
      : layout.activeTab;
  }

  /**
   * Render one tab list.  A channel layout, the global default and a preset are
   * all edited with these same controls, so the markup lives here once: `layout`
   * is the object being edited and `commit(message)` persists it.
   */
  function renderTabRows(container, layout, commit) {
    Sort.rebuild(container, () => buildTabRows(container, layout, commit));
  }

  function buildTabRows(container, layout, commit) {
    const order = layout.tabOrder || [];
    const visibleCount = order.filter((tab) => layout.tabVisibility[tab] !== false).length;
    container.innerHTML = "";

    const reorder = (from, to) => {
      if (to < 0 || to >= order.length || to === from) return;
      layout.tabOrder = Sort.move(order, from, to);
      // Show it now; the save that follows takes a moment.
      renderTabRows(container, layout, commit);
      commit("Tab order saved");
    };
    reorders.set(container, reorder);

    order.forEach((tab, index) => {
      const visible = layout.tabVisibility[tab] !== false;
      const row = document.createElement("div");
      row.className = "tab-row" + (visible ? "" : " hidden-tab");
      row.dataset.tab = tab;
      row.dataset.pos = String(index + 1);

      const name = document.createElement("span");
      name.className = "tab-name";
      name.textContent = P.tabLabel(tab);

      const orderBtns = document.createElement("div");
      orderBtns.className = "order-btns";

      const up = document.createElement("button");
      up.type = "button";
      up.title = "Move up";
      up.dataset.ctl = "up";
      up.setAttribute("aria-label", "Move " + P.tabLabel(tab) + " up");
      up.textContent = "↑";
      up.disabled = index === 0;
      up.addEventListener("click", () => reorder(index, index - 1));

      const down = document.createElement("button");
      down.type = "button";
      down.title = "Move down";
      down.dataset.ctl = "down";
      down.setAttribute("aria-label", "Move " + P.tabLabel(tab) + " down");
      down.textContent = "↓";
      down.disabled = index === order.length - 1;
      down.addEventListener("click", () => reorder(index, index + 1));

      orderBtns.append(up, down);

      const switchLabel = document.createElement("label");
      switchLabel.className = "switch";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.dataset.ctl = "switch";
      input.setAttribute("aria-label", "Show " + P.tabLabel(tab));
      input.checked = visible;
      // The last visible tab stays on: a layout with no tabs is not a layout.
      if (visible && visibleCount <= 1) input.disabled = true;
      input.addEventListener("change", () => {
        if (!input.checked && visibleCount <= 1) {
          input.checked = true;
          return;
        }
        layout.tabVisibility = Object.assign({}, layout.tabVisibility, { [tab]: input.checked });
        commit("Tab visibility saved");
      });
      const slider = document.createElement("span");
      slider.className = "slider";
      switchLabel.append(input, slider);

      row.append(Sort.makeGrip(P.tabLabel(tab)), name, orderBtns, switchLabel);
      container.appendChild(row);
    });
  }
  /** List element → the reorder of whatever layout it is showing right now. */
  const reorders = new Map();

  function renderTabs() {
    renderTabRows(tabPrefsEl, target(), commitLayoutEdit);
  }

  /** Persist an edit to the selected layout, stamped so the newest one wins. */
  function commitLayoutEdit(message) {
    const layout = selectedLayout();
    if (layout) layout.updatedAt = Date.now();
    return persist(message);
  }

  function syncForm() {
    enabledToggle.checked = prefs.enabled !== false;
    rememberToggle.checked = prefs.rememberPerChannel === true;
    minSidebar.value = String(prefs.minSidebarWidth || P.DEFAULT_MIN_SIDEBAR);
    smoothToggle.checked = prefs.smoothResize !== false;
    killChannelAutoplayToggle.checked = prefs.killChannelAutoplay !== false;
    hideEmbedPauseToggle.checked = prefs.hideEmbedPauseOverlay !== false;
    if (selected && !layouts[selected]) selected = null;
    updateModeUI();
    syncFeatures();
    renderLayoutList();
    renderEditor();
    renderTabs();
    renderPresets();
    renderPresetEditor();
  }

  // ── saving ───────────────────────────────────────────────────

  /**
   * Store everything this page holds.  Edits come faster than saves finish, so
   * one made while a save is in flight is never overwritten by its result: the
   * loop goes round again and only the last pass adopts what was stored.
   */
  function persist(message) {
    saveAgain = true;
    if (!saving) saving = runSaves().finally(() => { saving = null; });
    return saving.then(() => {
      if (message) showToast(message);
      return refreshStorageUsage();
    });
  }

  async function runSaves() {
    while (saveAgain) {
      saveAgain = false;
      const result = await P.saveFull(mode, prefs);
      const savedLayouts = await P.saveChannelProfiles(layouts);
      const savedPresets = await P.savePresets(presets);
      if (saveAgain) continue;

      prefs = result.prefs;
      mode = result.mode;
      layouts = savedLayouts;
      presets = savedPresets;
      // A feature edit made while this save was in flight still wins.
      Object.assign(prefs, featurePending);
      if (changedElsewhere) await reloadStore();
      syncForm();
    }
  }

  async function reloadStore() {
    changedElsewhere = false;
    const result = await P.loadState();
    const storedLayouts = await P.loadChannelProfiles();
    const storedPresets = await P.loadPresets();
    if (saveAgain) return;
    mode = result.mode;
    prefs = Object.assign(result.prefs, featurePending);
    layouts = storedLayouts;
    presets = storedPresets;
  }

  async function removeLayout(key) {
    const name = P.profileDisplayName(key, layouts[key]);
    delete layouts[key];
    if (selected === key) selected = null;
    await persist("Removed the layout for " + name);
  }

  // ── adding channels ──────────────────────────────────────────

  /**
   * Create (or find) the layout entry for a channel, seeded from the global
   * default — a channel you add here starts out looking like the global default
   * until you change it inline below.
   */
  function upsertLayout(refLike) {
    const related = [refLike.id];
    if (refLike.label && refLike.label !== refLike.id) related.push(refLike.label);
    layouts = P.consolidateChannels(layouts, related);

    const found = P.findProfile(layouts, related);
    const prev = found ? found.profile : null;
    const canonical = P.pickCanonicalChannelId(
      found ? [found.key].concat(related) : related
    ) || refLike.id;

    const aliasSet = {};
    related.forEach((id) => {
      if (id !== canonical) aliasSet[id] = true;
    });
    if (prev && Array.isArray(prev.aliases)) {
      prev.aliases.forEach((a) => {
        if (a && a !== canonical) aliasSet[a] = true;
      });
    }
    Object.keys(aliasSet).forEach((a) => { delete layouts[a]; });
    if (found && found.key !== canonical) delete layouts[found.key];

    const base = prev
      ? P.normalizeProfile(prev)
      : P.normalizeProfile({
        tabOrder: prefs.tabOrder,
        tabVisibility: prefs.tabVisibility,
        playerWidthPercent: prefs.playerWidthPercent,
      });

    // Adding a channel by hand is deliberate, so it counts as saved.
    base.draft = false;
    base.label = base.label || refLike.label || null;
    base.aliases = Object.keys(aliasSet);
    base.updatedAt = Date.now();

    layouts[canonical] = P.normalizeProfile(base);
    return { canonical: canonical, isNew: !prev };
  }

  async function addChannel() {
    const ref = P.parseChannelRef(channelInput.value);
    if (!ref) {
      showToast("Could not parse channel — use a /channel/UC… URL or id");
      return;
    }

    btnAddChannel.disabled = true;
    const prevLabel = btnAddChannel.textContent;
    btnAddChannel.textContent = "Fetching…";
    showToast("Checking home, About links, and featured channels…");

    let discovered = [{ id: ref.id, label: ref.label || null, primary: true }];
    try {
      if (P.discoverRelatedChannels) {
        discovered = await P.discoverRelatedChannels(ref);
      }
    } catch (err) {
      console.warn("[YTSP] channel discovery failed", err);
      showToast("Could not fetch related channels — adding the one you entered");
    }

    discovered.forEach((item) => {
      const result = upsertLayout({ id: item.id, label: item.label || null });
      // Attach @handle as an alias when discovery found one for the main channel
      if (item.primary && item._handle && layouts[result.canonical]) {
        const entry = layouts[result.canonical];
        const aliases = Array.isArray(entry.aliases) ? entry.aliases.slice() : [];
        if (aliases.indexOf(item._handle) === -1 && item._handle !== result.canonical) {
          aliases.push(item._handle);
          entry.aliases = aliases;
        }
        if (!entry.label && item.label) entry.label = item.label;
      }
    });

    // Ensure the channel the user typed exists, and select it for editing.
    const primaryItem = discovered.find((d) => d.primary) || discovered.find((d) => d.id === ref.id);
    const primary = upsertLayout({
      id: (primaryItem && primaryItem.id) || ref.id,
      label: (primaryItem && primaryItem.label) || ref.label || null,
    });
    const found = P.findProfile(layouts, [(primaryItem && primaryItem.id) || ref.id]);
    selected = found ? found.key : primary.canonical;

    channelInput.value = "";
    btnAddChannel.disabled = false;
    btnAddChannel.textContent = prevLabel;

    await persist(discovered.length > 1
      ? "Added " + discovered.length + " channels (1 main + linked/featured)"
      : "Channel added — edit its layout below");
  }

  async function refreshStorageUsage() {
    try {
      const usage = await P.getStorageUsage();
      const quotaNote = usage.estimated ? " (est.)" : "";
      const ofQuota = usage.quotaBytes
        ? " · " + P.formatBytes(usage.quotaBytes) + " quota"
        : "";

      prefsStorageSize.textContent = P.formatBytes(usage.prefsBytes) + quotaNote;
      prefsStorageQuota.textContent = ofQuota;

      layoutsStorageSize.textContent = P.formatBytes(usage.layoutsBytes || 0) + quotaNote;
      layoutsStorageQuota.textContent = ofQuota;

      if (presetsStorageSize) {
        presetsStorageSize.textContent = P.formatBytes(usage.presetsBytes || 0) + quotaNote;
      }
    } catch (_) {
      prefsStorageSize.textContent = "—";
      layoutsStorageSize.textContent = "—";
      if (presetsStorageSize) presetsStorageSize.textContent = "—";
    }
  }

  // ── presets ──────────────────────────────────────────────────

  /** What Apply copies onto: whatever the editor above is editing. */
  function presetApplyTargetName() {
    const layout = selectedLayout();
    return layout ? P.profileDisplayName(selected, layout) : "the global default";
  }

  function renderPresets() {
    presetList.innerHTML = "";

    presetTarget.textContent =
      "Apply copies a preset onto " + presetApplyTargetName() +
      ". “Save current as preset” captures that same layout.";

    const items = Object.keys(presets.items)
      .map((id) => presets.items[id])
      .sort((a, b) => {
        const an = String(a.name || "").toLowerCase();
        const bn = String(b.name || "").toLowerCase();
        return an < bn ? -1 : an > bn ? 1 : 0;
      });

    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "memory-empty";
      empty.textContent = "No presets — save one below, or restore the built-ins.";
      presetList.appendChild(empty);
      return;
    }

    items.forEach((preset) => {
      const row = document.createElement("div");
      row.className = "memory-item";

      const main = document.createElement("div");
      main.className = "memory-item-main";

      if (renamingId === preset.id) {
        const input = document.createElement("input");
        input.type = "text";
        input.className = "rename-input";
        input.maxLength = 60;
        input.value = preset.name;
        const commit = (save) => {
          if (renamingId !== preset.id) return;
          renamingId = null;
          const name = input.value.trim();
          if (save && name && name !== preset.name) renamePreset(preset.id, name);
          else renderPresets();
        };
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") { e.preventDefault(); commit(true); }
          else if (e.key === "Escape") { e.preventDefault(); commit(false); }
        });
        input.addEventListener("blur", () => commit(true));
        main.appendChild(input);
        row.appendChild(main);
        presetList.appendChild(row);
        setTimeout(() => { input.focus(); input.select(); }, 0);
        return;
      }

      const title = document.createElement("div");
      title.className = "memory-item-title";
      title.textContent = preset.name;

      const shown = (preset.tabOrder || []).filter((tab) => preset.tabVisibility[tab] !== false);
      const meta = document.createElement("div");
      meta.className = "memory-item-meta";
      meta.textContent = [
        shown.length + (shown.length === 1 ? " tab" : " tabs"),
        Math.round((preset.playerWidthPercent || P.DEFAULT_WIDTH) * 100) + "%",
        "opens " + tabTitle(preset.activeTab),
      ].join(" · ");

      main.append(title, meta);
      row.appendChild(main);

      // Clicking the row opens the tabs and width below — the buttons do not.
      row.classList.add("clickable");
      if (editingPresetId === preset.id) row.classList.add("selected");
      row.title = "Click to see and edit this preset's tabs and width";
      row.addEventListener("click", () => openPresetEditor(preset.id));

      const tag = document.createElement("span");
      tag.className = "tag" + (preset.builtIn ? "" : " saved");
      tag.textContent = preset.builtIn ? "built-in" : "custom";
      row.appendChild(tag);

      const apply = document.createElement("button");
      apply.type = "button";
      apply.className = "btn mini apply";
      apply.textContent = "Apply";
      apply.title = "Apply “" + preset.name + "” to " + presetApplyTargetName();
      apply.addEventListener("click", (event) => {
        event.stopPropagation();
        applyPreset(preset);
      });
      row.appendChild(apply);

      const rename = document.createElement("button");
      rename.type = "button";
      rename.className = "btn mini";
      rename.textContent = "Rename";
      rename.title = "Give this preset a different name";
      rename.addEventListener("click", (event) => {
        event.stopPropagation();
        renamingId = preset.id;
        renderPresets();
      });
      row.appendChild(rename);

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn-x";
      remove.title = "Delete this preset";
      remove.textContent = "×";
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        deletePreset(preset);
      });
      row.appendChild(remove);

      presetList.appendChild(row);
    });
  }

  // ── editing a preset ─────────────────────────────────────────
  // A preset is shown exactly as a layout: which tabs it turns on, their order,
  // the player width and the tab it opens.  Edits are stored through
  // updatePreset, so they are normalised and stamped like any other change.

  /** The preset the editor below the list is showing, if any. */
  function editingPreset() {
    return editingPresetId && presets.items[editingPresetId]
      ? presets.items[editingPresetId]
      : null;
  }

  function openPresetEditor(id) {
    editingPresetId = id;
    renderPresets();
    renderPresetEditor();
  }

  /** Persist whatever the tab rows and width field did to the open preset. */
  async function commitPresetEdit(message) {
    const preset = editingPreset();
    if (!preset) return;
    presets = P.updatePreset(presets, preset.id, {
      tabOrder: preset.tabOrder,
      tabVisibility: preset.tabVisibility,
      playerWidthPercent: preset.playerWidthPercent,
      activeTab: preset.activeTab,
    });
    // updatePreset hands back new objects: point the rows at those, or a second
    // edit made before the save lands would change a copy nobody reads.
    renderPresetEditor();
    await persist(message);
  }

  function renderPresetEditor() {
    const preset = editingPreset();
    if (!preset) {
      editingPresetId = null;
      presetEditor.style.display = "none";
      if (presetEmpty) presetEmpty.style.display = "";
      return;
    }

    presetEditor.style.display = "";
    if (presetEmpty) presetEmpty.style.display = "none";
    presetEditorTitle.textContent = "Editing the preset “" + preset.name + "”";

    const order = preset.tabOrder || [];
    const shown = order.filter((tab) => preset.tabVisibility[tab] !== false);
    presetEditorNote.textContent = shown.length + (shown.length === 1 ? " tab is" : " tabs are") +
      " turned on. “Apply” above copies this onto " + presetApplyTargetName() + ".";

    const pct = typeof preset.playerWidthPercent === "number"
      ? preset.playerWidthPercent
      : P.DEFAULT_WIDTH;
    presetWidthInput.value = String(Math.round(pct * 100));

    presetDefaultTab.innerHTML = "";
    shown.forEach((tab) => {
      const opt = document.createElement("option");
      opt.value = tab;
      opt.textContent = tabTitle(tab);
      presetDefaultTab.appendChild(opt);
    });
    presetDefaultTab.value = shown.indexOf(preset.activeTab) === -1
      ? (shown[0] || "")
      : preset.activeTab;

    renderTabRows(presetTabPrefs, preset, commitPresetEdit);
  }

  async function applyPreset(preset) {
    const layout = P.presetLayout(preset);
    const targetLayout = selectedLayout();

    if (targetLayout) {
      targetLayout.tabOrder = layout.tabOrder;
      targetLayout.tabVisibility = layout.tabVisibility;
      targetLayout.playerWidthPercent = layout.playerWidthPercent;
      targetLayout.activeTab = layout.activeTab;
      // Applying a preset is deliberate, so the channel owns a saved layout.
      targetLayout.draft = false;
      await commitLayoutEdit("Applied “" + preset.name + "” to " + P.profileDisplayName(selected, targetLayout));
      return;
    }

    prefs = P.normalizePrefs(Object.assign({}, prefs, layout));
    await persist("Applied “" + preset.name + "” to the global default");
  }

  async function deletePreset(preset) {
    const items = Object.assign({}, presets.items);
    delete items[preset.id];
    if (renamingId === preset.id) renamingId = null;
    if (editingPresetId === preset.id) editingPresetId = null;
    presets = Object.assign({}, presets, { items: items });
    await persist("Deleted the preset “" + preset.name + "”");
  }

  async function renamePreset(id, name) {
    if (!presets.items[id]) return;
    presets = P.updatePreset(presets, id, { name: name });
    await persist("Preset renamed to “" + name + "”");
  }

  /** Add back any built-in preset that is missing; never clobbers an edit. */
  async function restoreBuiltIns() {
    const items = Object.assign({}, presets.items);
    let added = 0;
    P.builtInPresets().forEach((preset) => {
      if (!items[preset.id]) { items[preset.id] = preset; added++; }
    });
    if (!added) {
      showToast("The built-in presets are already here");
      return;
    }
    presets = Object.assign({}, presets, { seeded: true, items: items });
    await persist("Restored " + added + " built-in preset" + (added === 1 ? "" : "s"));
  }

  async function addPresetFromCurrent() {
    const name = presetName.value.trim();
    if (!name) {
      showToast("Name the preset first");
      presetName.focus();
      return;
    }

    const t = target();
    const layout = selectedLayout();
    const preset = P.makePresetFromLayout(name, {
      tabOrder: t.tabOrder,
      tabVisibility: t.tabVisibility,
      playerWidthPercent: typeof t.playerWidthPercent === "number"
        ? t.playerWidthPercent
        : P.DEFAULT_WIDTH,
      activeTab: (layout && layout.activeTab) || visibleTargetTabs()[0] || null,
    });

    const items = Object.assign({}, presets.items);
    items[preset.id] = preset;
    presets = Object.assign({}, presets, { seeded: true, items: items });
    // Show it straight away: the editor is where a preset's tabs are checked.
    editingPresetId = preset.id;
    presetName.value = "";
    await persist("Saved “" + name + "” as a preset");
  }

  // ── backup & restore ─────────────────────────────────────────

  async function exportEverything() {
    btnBackupExport.disabled = true;
    try {
      const data = await P.buildBackup();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "youtube-side-panel-backup-" +
        new Date().toISOString().slice(0, 10) + ".json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);

      const layoutCount = Object.keys(data.layouts || {}).length;
      const presetCount = Object.keys((data.presets && data.presets.items) || {}).length;
      backupNote.textContent = "Exported the global default, " + layoutCount +
        " channel layout" + (layoutCount === 1 ? "" : "s") + " and " + presetCount +
        " preset" + (presetCount === 1 ? "" : "s") + ".";
      showToast("Backup downloaded");
    } catch (err) {
      console.error("[YTSP] export failed", err);
      showToast("Could not build the backup");
    } finally {
      btnBackupExport.disabled = false;
    }
  }

  function beginImport(modeName) {
    importMode = modeName;
    // Reset first: choosing the same file twice must still fire `change`.
    backupFile.value = "";
    backupFile.click();
  }

  async function importFromFile() {
    const file = backupFile.files && backupFile.files[0];
    if (!file) return;

    let text = "";
    try {
      text = await file.text();
    } catch (_) {
      showToast("Could not read that file");
      return;
    }

    const parsed = P.parseBackup(text);
    if (!parsed.ok) {
      showToast(parsed.error);
      return;
    }

    const summary = await P.applyBackup(parsed.data, { mode: importMode });

    const result = await P.loadState();
    mode = result.mode;
    prefs = result.prefs;
    layouts = await P.loadChannelProfiles();
    presets = await P.loadPresets();
    selected = null;
    syncForm();
    await refreshStorageUsage();

    const what = summary.mode === "replace"
      ? "Replaced everything with the file"
      : "Merged the file into your setup";
    backupNote.textContent = what + ": " + summary.restoredLayouts + " channel layout" +
      (summary.restoredLayouts === 1 ? "" : "s") + " came from the file — " +
      summary.totalLayouts + " stored now, " + summary.totalPresets + " presets.";
    showToast(what);
  }

  // ── controls ─────────────────────────────────────────────────

  enabledToggle.addEventListener("change", async () => {
    prefs.enabled = enabledToggle.checked;
    await persist(prefs.enabled ? "Side panel enabled" : "Side panel disabled");
  });

  modeSession.addEventListener("click", async () => {
    if (mode === "session") return;
    mode = "session";
    await persist("Storage mode: this session");
  });

  modePermanent.addEventListener("click", async () => {
    if (mode === "permanent") return;
    mode = "permanent";
    await persist("Storage mode: permanent");
  });

  rememberToggle.addEventListener("change", async () => {
    prefs.rememberPerChannel = rememberToggle.checked;
    await persist(prefs.rememberPerChannel
      ? "Channels are remembered automatically"
      : "Only layouts you save in the popup are kept");
  });

  minSidebar.addEventListener("change", async () => {
    let n = parseInt(minSidebar.value, 10);
    if (!isFinite(n)) n = P.DEFAULT_MIN_SIDEBAR;
    prefs.minSidebarWidth = Math.max(200, Math.min(480, n));
    await persist("Minimum sidebar width saved");
  });

  smoothToggle.addEventListener("change", async () => {
    prefs.smoothResize = smoothToggle.checked;
    await persist(prefs.smoothResize ? "Smooth animation on" : "Smooth animation off");
  });

  killChannelAutoplayToggle.addEventListener("change", async () => {
    prefs.killChannelAutoplay = killChannelAutoplayToggle.checked;
    await persist(prefs.killChannelAutoplay
      ? "Channel trailers no longer autoplay"
      : "Channel trailers autoplay again");
  });

  hideEmbedPauseToggle.addEventListener("change", async () => {
    prefs.hideEmbedPauseOverlay = hideEmbedPauseToggle.checked;
    await persist(prefs.hideEmbedPauseOverlay
      ? "Embed pause overlay hidden"
      : "Embed pause overlay shown");
  });

  playerWidthInput.addEventListener("change", async () => {
    let n = parseInt(playerWidthInput.value, 10);
    if (!isFinite(n)) n = Math.round(P.DEFAULT_WIDTH * 100);
    n = Math.max(15, Math.min(100, n));
    target().playerWidthPercent = n / 100;
    await commitLayoutEdit("Player width saved");
  });

  defaultTabSel.addEventListener("change", async () => {
    const layout = selectedLayout();
    if (!layout) return;
    layout.activeTab = defaultTabSel.value;
    await commitLayoutEdit("Default tab saved");
  });

  btnRemoveLayout.addEventListener("click", () => {
    if (selectedLayout()) removeLayout(selected);
  });

  btnSetGlobal.addEventListener("click", async () => {
    const layout = selectedLayout();
    if (!layout) return;
    prefs = P.normalizePrefs(Object.assign({}, prefs, {
      tabOrder: layout.tabOrder.slice(),
      tabVisibility: Object.assign({}, layout.tabVisibility),
      playerWidthPercent: layout.playerWidthPercent,
    }));
    await persist("Global default set from " + P.profileDisplayName(selected, layout));
  });

  btnClearLayouts.addEventListener("click", async () => {
    const count = Object.keys(layouts).length;
    if (!count) {
      showToast("No channel layouts to clear");
      return;
    }
    layouts = {};
    selected = null;
    await persist("Cleared " + count + " channel layout" + (count === 1 ? "" : "s"));
  });

  btnReset.addEventListener("click", async () => {
    prefs = P.resetLayoutFields(prefs);
    await persist("Global default reset (75%, all tabs)");
  });

  btnClearPrefs.addEventListener("click", async () => {
    // Keep the storage-mode choice; wipe the prefs payload back to defaults.
    prefs = P.defaultPrefs();
    prefs.enabled = enabledToggle.checked;
    await persist("Preferences data cleared");
  });

  btnPresetAdd.addEventListener("click", () => addPresetFromCurrent());
  presetName.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addPresetFromCurrent();
    }
  });
  btnPresetRestore.addEventListener("click", () => restoreBuiltIns());

  presetWidthInput.addEventListener("change", async () => {
    const preset = editingPreset();
    if (!preset) return;
    let n = parseInt(presetWidthInput.value, 10);
    if (!isFinite(n)) n = Math.round(P.DEFAULT_WIDTH * 100);
    n = Math.max(15, Math.min(100, n));
    presets = P.updatePreset(presets, preset.id, { playerWidthPercent: n / 100 });
    await persist("Preset width saved");
  });

  presetDefaultTab.addEventListener("change", async () => {
    const preset = editingPreset();
    if (!preset) return;
    presets = P.updatePreset(presets, preset.id, { activeTab: presetDefaultTab.value });
    await persist("Preset opening tab saved");
  });

  btnBackupExport.addEventListener("click", () => exportEverything());
  btnBackupReplace.addEventListener("click", () => beginImport("replace"));
  btnBackupMerge.addEventListener("click", () => beginImport("merge"));
  backupFile.addEventListener("change", () => importFromFile());

  btnAddChannel.addEventListener("click", () => addChannel());
  channelInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addChannel();
    }
  });

  // Live refresh when the popup or a YouTube tab writes.
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(async (changes, area) => {
      if (area !== "local") return;
      if (!changes[P.PREFS_KEY] && !changes[P.PROFILES_KEY] &&
          !changes[P.STORAGE_MODE_KEY] && !changes[P.PRESETS_KEY]) return;
      // Most of these are the echo of our own save, and adopting that would undo
      // an edit made since; look again when the save has finished.
      if (saving) { changedElsewhere = true; return; }

      if (changes[P.PREFS_KEY]) {
        prefs = Object.assign(P.normalizePrefs(changes[P.PREFS_KEY].newValue), featurePending);
      }
      if (changes[P.PROFILES_KEY]) {
        layouts = P.normalizeProfiles(changes[P.PROFILES_KEY].newValue);
      }
      if (changes[P.PRESETS_KEY]) {
        // Re-read through the store normaliser: the payload is
        // { version, seeded, items }, not a bare map.
        presets = await P.loadPresets();
      }
      if (changes[P.STORAGE_MODE_KEY]) {
        mode = changes[P.STORAGE_MODE_KEY].newValue === "session" ? "session" : "permanent";
      }
      syncForm();
      await refreshStorageUsage();
    });
  }

  setupFeatureControls();
  [tabPrefsEl, presetTabPrefs].forEach((list) => {
    Sort.attach(list, { onMove: (from, to) => reorders.get(list)?.(from, to) });
  });
  setupNumberSteppers();
  setupNav();

  P.loadState().then(async (result) => {
    mode = result.mode;
    prefs = result.prefs;
    layouts = await P.loadChannelProfiles();
    presets = await P.loadPresets();
    syncForm();
    await refreshStorageUsage();
  });
});
