/**
 * Popup — a compact header (status + master enable) over five tabs:
 *   Panel     channel layout, presets, DGG chat, storage mode
 *   Tabs      the sidebar tab list (order / visibility) for channel or global
 *   Rows      Row Fixer (shared/feature-prefs.js, group "rows")
 *   Playlists playlist duration + sorting (group "playlist")
 *   Player    Audio Defender (its own store) + playback tweaks (group "playback")
 * Reset and the full Settings page sit in the footer.
 */
document.addEventListener("DOMContentLoaded", () => {
  const P = globalThis.YTSPPrefs;
  const Sort = globalThis.YTSPTabSort;

  const dot = document.getElementById("status-dot");
  const label = document.getElementById("status-label");
  const enabledToggle = document.getElementById("enabled-toggle");
  const modeSession = document.getElementById("mode-session");
  const modePermanent = document.getElementById("mode-permanent");
  const modeHelper = document.getElementById("mode-helper");
  const tabPrefsEl = document.getElementById("tab-prefs");
  const btnReset = document.getElementById("btn-reset");
  const btnOptions = document.getElementById("btn-options");
  const btnDgg = document.getElementById("btn-dgg");
  const btnProfileSave = document.getElementById("btn-profile-save");
  const btnProfileLabel = document.getElementById("btn-profile-label");
  const btnProfileRemove = document.getElementById("btn-profile-remove");
  const profileActions = document.getElementById("profile-actions");
  const profileHelper = document.getElementById("profile-helper");
  const rememberToggle = document.getElementById("remember-toggle");
  const rememberHelper = document.getElementById("remember-helper");
  const presetSelect = document.getElementById("preset-select");
  const btnPresetApply = document.getElementById("btn-preset-apply");
  const tabsScope = document.getElementById("tabs-scope");
  const tabsHelper = document.getElementById("tabs-helper");
  const btnSaveGlobal = document.getElementById("btn-save-global");
  // The same two actions sit under the Tabs list, where the edits are made.
  const btnTabsSave = document.getElementById("btn-tabs-save");
  const btnTabsSaveLabel = document.getElementById("btn-tabs-save-label");
  const btnTabsGlobal = document.getElementById("btn-tabs-global");
  const toast = document.getElementById("toast");
  const versionEl = document.getElementById("ext-version");

  // Version badge mirrors the manifest instead of a hard-coded string.
  if (versionEl && chrome.runtime && chrome.runtime.getManifest) {
    versionEl.textContent = "v" + chrome.runtime.getManifest().version;
  }

  // Audio Defender controls.  Audio settings are their own store
  // (chrome.storage key tp_audio_settings), independent of ytspPrefs and of the
  // channel layout, so this block neither reads nor writes either of them.
  const audioEnabled = document.getElementById("audio-enabled");
  const audioPreset = document.getElementById("audio-preset");
  const audioBoost = document.getElementById("audio-boost");
  const audioBoostVal = document.getElementById("audio-boost-val");
  const audioMono = document.getElementById("audio-mono");
  const AUDIO_KEY = "tp_audio_settings";
  // Output gain a preset carries with it. Boost is the only preset that sets
  // one; the in-player menu reads the same number out of its own table, so
  // picking Boost here lands where picking it there does.
  const AUDIO_PRESET_BOOST = { boost: 2 };

  // The in-page store's schema version. The popup writes whole objects back,
  // so it has to carry the version it was written for: a lower one would make
  // content/audio.js read the Advanced override as the old millisecond bag and
  // drop it.
  const AUDIO_SCHEMA = 2;

  function normalizeAudio(raw) {
    const d = {
      v: AUDIO_SCHEMA,
      on: false,
      preset: "leveler",
      boost: 1,
      strength: 50,
      mono: false,
      eq: null,
      agc: null,
      adv: null,
      customs: {},
      perChannel: {},
    };
    const s = raw && typeof raw === "object" ? raw : {};
    return Object.assign(d, s);
  }

  let mode = "permanent";
  let prefs = P.defaultPrefs();
  /** The save in flight, if any; an edit made meanwhile asks for another pass. */
  let saving = null;
  let saveAgain = false;
  let prefsEdited = false;
  let tabsEdited = false;

  /** All saved channel profiles, keyed by canonical channel id. */
  let profiles = {};
  /** { version, seeded, items } — named layout presets (templates). */
  let presets = P.defaultPresetStore();
  /** Set when the active tab's channel has a layout (saved or not). */
  let activeProfileKey = null;
  /** Status reported by the content script for the active tab. */
  let profileStatus = null;
  /** Rows for a channel that has no layer yet, until the first edit lands. */
  let pendingChannel = null;
  /** "global" only when the user explicitly switched the chip off the channel. */
  let scopeChoice = null;
  /** The Audio Defender's own store, read once and kept in sync. */
  let audioState = null;

  // ── Popup tabs ───────────────────────────────────────────────
  // Roving-tabindex tablist; the last tab picked is remembered, and
  // `#tab=<name>` in the URL picks the opening tab (used by the previews).
  const TAB_STORE_KEY = "ytsp-popup-tab";

  function setupPopupTabs() {
    const tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"][data-tab]'));
    if (!tabs.length) return;
    const names = tabs.map((t) => t.dataset.tab);

    function select(name, focus) {
      if (names.indexOf(name) === -1) name = names[0];
      tabs.forEach((tab) => {
        const on = tab.dataset.tab === name;
        tab.setAttribute("aria-selected", on ? "true" : "false");
        tab.tabIndex = on ? 0 : -1;
        const panel = document.getElementById(tab.getAttribute("aria-controls"));
        if (panel) panel.hidden = !on;
        if (on && focus) tab.focus();
      });
      try { localStorage.setItem(TAB_STORE_KEY, name); } catch (_) {}
    }

    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => select(tab.dataset.tab, false));
      tab.addEventListener("keydown", (e) => {
        let next = -1;
        if (e.key === "ArrowRight") next = (i + 1) % tabs.length;
        else if (e.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = tabs.length - 1;
        if (next === -1) return;
        e.preventDefault();
        select(names[next], true);
      });
    });

    let initial = null;
    try {
      const m = /(?:^#|&)tab=([\w-]+)/.exec(location.hash || "");
      if (m) initial = m[1];
    } catch (_) {}
    if (!initial) {
      try { initial = localStorage.getItem(TAB_STORE_KEY); } catch (_) {}
    }
    select(initial || names[0], false);
  }

  // ── Page features (Row Fixer, playlist duration, playback) ───
  // Every control carries data-pref="<key>" for a field of
  // shared/feature-prefs.js; ints get a −/+ stepper built here.  They are
  // written with the global prefs only — never through the channel layout.
  const F = globalThis.YTSPFeatures || null;
  const featureControls = [];
  /** Feature edits not yet confirmed written; re-applied over any reload of prefs. */
  let featurePending = {};
  let featureTimer = null;
  let featureChain = Promise.resolve();

  const MASTER_TOASTS = {
    rowFixer: ["Row Fixer on", "Row Fixer off"],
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
    host.title = label + " (" + field.min + "–" + field.max + ")";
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
          const t = MASTER_TOASTS[key];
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
      box.querySelectorAll("input, button").forEach((ctrl) => {
        if (!on) ctrl.disabled = true;
      });
      if (on) {
        featureControls.forEach((c) => {
          if (!box.contains(c.el)) return;
          if (c.field.type === "bool") c.el.disabled = false;
        });
      }
    });
    const sample = document.querySelector("#playlist-sample");
    if (sample) {
      sample.dataset.speeds = prefs.playlistDurationSpeeds === false ? "off" : "on";
      sample.dataset.sort = prefs.playlistSort === false ? "off" : "on";
    }
  }

  function setFeature(key, value) {
    const v = F.normalizeField(key, value);
    prefs[key] = v;
    featurePending[key] = v;
    syncFeatures();
    clearTimeout(featureTimer);
    featureTimer = setTimeout(saveFeatures, 160);
  }

  /** Write the global prefs only; queued so rapid clicks land in order. */
  function saveFeatures() {
    featureChain = featureChain.then(async () => {
      const sent = Object.assign({}, featurePending);
      Object.assign(prefs, sent);
      const result = await P.saveFull(mode, prefs);
      mode = result.mode;
      Object.keys(sent).forEach((k) => {
        if (featurePending[k] === sent[k]) delete featurePending[k];
      });
      refreshPrefsStorage();
    }).catch((err) => {
      console.warn("[YTSP] saving feature settings failed", err);
    });
    return featureChain;
  }

  function showToast(text) {
    toast.textContent = text;
    toast.classList.add("show");
    setTimeout(() => {
      if (toast.textContent === text) toast.classList.remove("show");
    }, 2000);
  }

  function setStatus(kind, text) {
    dot.className = "dot" + (kind === "active" ? " active" : kind === "off" ? " off" : "");
    label.textContent = text;
  }

  function refreshStatusLine() {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (!tab?.url) {
        setStatus("idle", "No active tab");
        return;
      }
      try {
        const url = new URL(tab.url);
        const isYouTube = url.hostname === "www.youtube.com" || url.hostname === "youtube.com";
        const isWatch = isYouTube && (url.pathname === "/watch" || url.pathname === "/watch/");
        if (!prefs.enabled) {
          setStatus("off", isWatch ? "Disabled on this page" : "Extension disabled");
        } else if (isWatch) {
          setStatus("active", "Active — sidebar visible");
        } else if (isYouTube) {
          setStatus("idle", "Ready — click any video");
        } else {
          setStatus("idle", "Not on YouTube");
        }
      } catch (_) {
        setStatus("idle", "No active tab");
      }
    });
  }

  function updateModeUI() {
    modeSession.classList.toggle("active", mode === "session");
    modePermanent.classList.toggle("active", mode === "permanent");
    modeHelper.textContent = mode === "permanent"
      ? "Preferences are saved and will survive browser restarts."
      : "Preferences last for this browser session only (cleared next launch).";
  }

  async function refreshPrefsStorage() {
    const el = document.getElementById("prefs-storage-size");
    if (!el || !P.getStorageUsage) return;
    try {
      const usage = await P.getStorageUsage();
      const note = usage.estimated ? " (est.)" : "";
      el.textContent = P.formatBytes(usage.prefsBytes) + note;
    } catch (_) {
      el.textContent = "—";
    }
  }

  /** On a video we edit the channel; everywhere else the global default. */
  function onVideo() {
    return !!(profileStatus && profileStatus.onWatchPage);
  }

  function scope() {
    if (!onVideo()) return "global";
    return scopeChoice === "global" ? "global" : "channel";
  }

  /**
   * The channel layer the rows edit.  A channel with no layer yet starts from
   * what is live on the page (the global default) — the first edit is sent to
   * the page, which stores it against this channel only.
   */
  function channelSource() {
    const live = profileStatus && profileStatus.layout;

    // The page's live layer is not the stored one whenever auto-remembering is
    // off: an edit applies to this session only and the store keeps the layout
    // it had before.  Reading the store back here showed the opposite of what
    // the panel was using, and because every re-render after a write comes
    // through here, a switch the user had just turned on went straight back
    // off.  So the live layer wins while it is the session's.
    if (profileStatus && profileStatus.session && live) {
      if (!pendingChannel) {
        pendingChannel = {
          tabOrder: (live.tabOrder || []).slice(),
          tabVisibility: Object.assign({}, live.tabVisibility),
          playerWidthPercent: live.playerWidthPercent,
          activeTab: live.activeTab,
          draft: true,
        };
      }
      return pendingChannel;
    }

    if (activeProfileKey && profiles[activeProfileKey]) return profiles[activeProfileKey];

    // A channel with no layer yet starts from what is live on the page (the
    // global default) — the first edit is sent to the page, which stores it
    // against this channel only.
    if (!pendingChannel) {
      const base = live || {
        tabOrder: prefs.tabOrder,
        tabVisibility: prefs.tabVisibility,
        playerWidthPercent: prefs.playerWidthPercent,
      };
      pendingChannel = {
        tabOrder: (base.tabOrder || []).slice(),
        tabVisibility: Object.assign({}, base.tabVisibility),
        playerWidthPercent: base.playerWidthPercent,
        activeTab: base.activeTab,
        draft: true,
      };
    }
    return pendingChannel;
  }

  /**
   * What the tab rows edit.  While watching a video this is the video's
   * channel, so setting a channel up can never rewrite the global default that
   * every other channel falls back to.
   */
  function tabSource() {
    return scope() === "channel" ? channelSource() : prefs;
  }

  function visibleCount() {
    const src = tabSource();
    return (src.tabOrder || []).filter((t) => src.tabVisibility[t] !== false).length;
  }

  function renderTabs() {
    Sort.rebuild(tabPrefsEl, buildTabRows);
  }

  function buildTabRows() {
    const src = tabSource();
    tabPrefsEl.innerHTML = "";
    (src.tabOrder || []).forEach((tab, index) => {
      const visible = src.tabVisibility[tab] !== false;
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
      up.addEventListener("click", () => moveTab(index, index - 1));

      const down = document.createElement("button");
      down.type = "button";
      down.title = "Move down";
      down.dataset.ctl = "down";
      down.setAttribute("aria-label", "Move " + P.tabLabel(tab) + " down");
      down.textContent = "↓";
      down.disabled = index === (src.tabOrder || []).length - 1;
      down.addEventListener("click", () => moveTab(index, index + 1));

      orderBtns.append(up, down);

      const switchLabel = document.createElement("label");
      switchLabel.className = "switch";
      switchLabel.title = visible ? "Hide tab" : "Show tab";

      const input = document.createElement("input");
      input.type = "checkbox";
      input.dataset.ctl = "switch";
      input.setAttribute("aria-label", "Show " + P.tabLabel(tab));
      input.checked = visible;
      if (visible && visibleCount() <= 1) input.disabled = true;
      input.addEventListener("change", () => toggleTab(tab, input.checked));

      const slider = document.createElement("span");
      slider.className = "slider";
      switchLabel.append(input, slider);

      row.append(Sort.makeGrip(P.tabLabel(tab)), name, orderBtns, switchLabel);
      tabPrefsEl.appendChild(row);
    });
  }

  function syncForm() {
    enabledToggle.checked = prefs.enabled !== false;
    rememberToggle.checked = prefs.rememberPerChannel === true;
    rememberHelper.textContent = prefs.rememberPerChannel === true
      ? "Changes to this channel are stored as you watch, without pressing Save."
      : "Off: changes apply now but are forgotten when the page reloads. Save, or apply a preset, to keep one.";
    updateModeUI();
    syncFeatures();
    renderPresetOptions();
    refreshProfileSection();
    refreshStatusLine();
    refreshPrefsStorage();
  }

  /** Preset picker: every preset, in name order, keeping the current choice. */
  function renderPresetOptions() {
    const previous = presetSelect.value;
    const items = Object.keys(presets.items)
      .map((id) => presets.items[id])
      .sort((a, b) => {
        const an = String(a.name || "").toLowerCase();
        const bn = String(b.name || "").toLowerCase();
        return an < bn ? -1 : an > bn ? 1 : 0;
      });

    presetSelect.innerHTML = "";
    if (!items.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No presets";
      presetSelect.appendChild(opt);
      btnPresetApply.disabled = true;
      return;
    }

    items.forEach((preset) => {
      const opt = document.createElement("option");
      opt.value = preset.id;
      opt.textContent = preset.name + " · " +
        Math.round((preset.playerWidthPercent || P.DEFAULT_WIDTH) * 100) + "%";
      presetSelect.appendChild(opt);
    });
    if (previous && presets.items[previous]) presetSelect.value = previous;
    btnPresetApply.disabled = false;
  }

  /**
   * Store what the popup is showing.  Edits come faster than saves finish, so a
   * save never overwrites the state an edit has changed in the meantime: it
   * goes round again with the newer state and only then adopts the result.
   */
  function persist(channelTabs) {
    if (channelTabs === true) tabsEdited = true;
    else prefsEdited = true;
    saveAgain = true;
    if (!saving) {
      saving = runSaves().finally(() => { saving = null; });
    }
    return saving;
  }

  async function runSaves() {
    while (saveAgain) {
      saveAgain = false;
      if (prefsEdited) {
        prefsEdited = false;
        const result = await P.saveFull(mode, prefs);
        if (!saveAgain) {
          prefs = result.prefs;
          mode = result.mode;
          // A feature edit made while this save was in flight still wins.
          Object.assign(prefs, featurePending);
        }
      }
      // A channel's tabs go to the page, which owns that layer; the global
      // prefs are not touched, and nothing on the page reloads because of it.
      if (tabsEdited) {
        tabsEdited = false;
        await persistChannelLayout();
      }
    }
    syncForm();
  }

  /**
   * Hand a layout to the page, which writes it onto the current channel's layer
   * (creating an unsaved one if this channel has none) and reports back what it
   * stored.  The global default is not part of this message at all.
   */
  async function sendChannelLayout(payload) {
    const response = await sendToActiveTab(
      Object.assign({ type: "ytsp-apply-channel-layout" }, payload)
    );

    if (!response || !response.ok) {
      showToast("Could not reach the page — reload the video");
      return false;
    }

    const stored = await P.loadChannelProfiles();
    // The rows moved on while the page was busy: keep them, the next pass
    // sends what they say now.
    if (saveAgain) return true;

    activeProfileKey = response.key || null;
    profiles = stored;
    profileStatus = {
      hasProfile: !!activeProfileKey,
      draft: !!response.draft,
      session: !!response.session,
      key: activeProfileKey,
      label: response.label || null,
      channelLabel: response.channelLabel || profileStatus?.channelLabel || null,
      onWatchPage: true,
      // Keep the rows in step with what the page now shows, including for a
      // session-only layer that never reaches storage.
      layout: response.layout || {
        tabOrder: (payload.tabOrder || []).slice(),
        tabVisibility: Object.assign({}, payload.tabVisibility || {}),
        playerWidthPercent: typeof payload.playerWidthPercent === "number"
          ? payload.playerWidthPercent
          : (profileStatus?.layout?.playerWidthPercent || prefs.playerWidthPercent),
        activeTab: payload.activeTab || profileStatus?.layout?.activeTab || null,
      },
    };
    pendingChannel = null;
    return true;
  }

  async function persistChannelLayout() {
    const src = channelSource();
    return sendChannelLayout({
      tabOrder: src.tabOrder,
      tabVisibility: src.tabVisibility,
    });
  }

  /** Does this channel have a layout of its own, stored or for this session? */
  function hasLayer() {
    return !!(activeProfileKey && (profiles[activeProfileKey] || profileStatus?.session));
  }

  /** Drop this channel's layer so it falls back to the global default. */
  async function removeChannelLayer() {
    const response = hasLayer()
      ? await sendToActiveTab({ type: "ytsp-remove-channel-profile" })
      : { ok: true };

    pendingChannel = null;
    activeProfileKey = null;
    profiles = await P.loadChannelProfiles();
    profileStatus = {
      hasProfile: false,
      draft: false,
      key: null,
      label: null,
      channelLabel: profileStatus?.channelLabel || null,
      onWatchPage: onVideo(),
    };
    refreshProfileSection();
    return !!(response && response.ok);
  }

  /** Put the tab at `from` where `to` is — one step for the arrows, any for a drag. */
  async function moveTab(from, to) {
    const src = tabSource();
    if (to < 0 || to >= (src.tabOrder || []).length || to === from) return;
    src.tabOrder = Sort.move(src.tabOrder, from, to);
    renderTabs();
    await persist(scope() === "channel");
  }

  async function toggleTab(tab, show) {
    if (!show && visibleCount() <= 1) {
      renderTabs();
      return;
    }
    const src = tabSource();
    src.tabVisibility = Object.assign({}, src.tabVisibility, { [tab]: !!show });
    renderTabs();
    await persist(scope() === "channel");
  }

  // ── Channel profile section ──────────────────────────────────

  function setSaveButton(text, unsaved) {
    btnProfileLabel.textContent = text;
    btnTabsSaveLabel.textContent = text;
    btnProfileSave.classList.toggle("on", unsaved);
    btnTabsSave.classList.toggle("on", unsaved);
  }

  function refreshProfileSection() {
    const video = onVideo();
    const channelScope = scope() === "channel";
    const stored = activeProfileKey && profiles[activeProfileKey] ? profiles[activeProfileKey] : null;
    // A session-only layer lives on the page, not in storage, but it is still
    // this channel's layout — the Save button has to stay reachable for it.
    const sessionLayer = !!(profileStatus && profileStatus.session && profileStatus.layout);
    const name = profileStatus?.label || profileStatus?.channelLabel || "this channel";
    const draft = stored ? !!stored.draft : true;

    // Scope chip — clickable while watching, so a global change is still one
    // click away from inside a channel's own layout.
    tabsScope.textContent = channelScope ? "Channel: " + name : "Global default";
    tabsScope.classList.toggle("global", !channelScope);
    tabsScope.disabled = !video;
    tabsScope.title = !video
      ? "Open a video to give its channel its own layout"
      : (channelScope
        ? "Editing this channel only \u2014 click to edit the global default instead"
        : "Editing the global default \u2014 click to edit this channel instead");

    if (channelScope) {
      if (sessionLayer) {
        tabsHelper.textContent = "Not saved yet \u2014 save these tabs for " + name +
          ", or make them the default everywhere.";
      } else if (stored && !draft) {
        tabsHelper.textContent = "The saved layout for " + name +
          ". Every other channel still uses the global default.";
      } else {
        tabsHelper.textContent = "Drag a tab to reorder it. Changes apply to " + name + " only.";
      }
    } else if (video) {
      tabsHelper.textContent =
        "The global default, for every channel without its own layout. Changes save as you make them.";
    } else {
      tabsHelper.textContent =
        "Drag a tab to reorder it. This is the global default; changes save as you make them.";
    }

    // Under the list, saving to a channel only makes sense while its tabs are
    // the ones shown.  Both rows of buttons do exactly the same thing.
    btnTabsSave.style.display = channelScope ? "" : "none";
    btnTabsGlobal.style.display = channelScope ? "" : "none";
    btnSaveGlobal.disabled = !video;

    if (!profileStatus) {
      renderTabs();
      return;
    }

    if (!video) {
      btnProfileSave.disabled = true;
      setSaveButton("Save layout for this channel", false);
      profileActions.style.display = "none";
      profileHelper.textContent = "Open a YouTube video to save a layout for its channel.";
      renderTabs();
      return;
    }

    btnProfileSave.disabled = false;

    // The save button lights up only while there is something to save.
    if (sessionLayer) {
      setSaveButton(stored && !draft ? "Update saved layout" : "Save layout for this channel", true);
      profileActions.style.display = "";
      profileHelper.textContent = "Unsaved changes on " + name + ". Save to keep them after a reload.";
    } else if (stored && !draft) {
      setSaveButton("Update saved layout", false);
      profileActions.style.display = "";
      profileHelper.textContent =
        "Saved for " + name + ". Other channels still use the global default.";
    } else if (stored) {
      setSaveButton("Save layout for this channel", false);
      profileActions.style.display = "";
      profileHelper.textContent =
        "Captured automatically for " + name + ". Save to make it a layout you manage in Settings.";
    } else {
      setSaveButton("Save layout for this channel", false);
      profileActions.style.display = "none";
      profileHelper.textContent = name + " uses the global default.";
    }

    renderTabs();
  }

  function activeTabQuery(callback) {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      const isYouTube = tab?.url && /^https?:\/\/(www\.)?youtube\.com\//.test(tab.url);
      callback(tab?.id && isYouTube ? tab : null);
    });
  }

  /** Promisified chrome.tabs.sendMessage to the active YouTube tab. */
  function sendToActiveTab(message) {
    return new Promise((resolve) => {
      activeTabQuery((tab) => {
        if (!tab) {
          resolve(null);
          return;
        }
        chrome.tabs.sendMessage(tab.id, message, (response) => {
          if (chrome.runtime.lastError || !response) {
            resolve(null);
            return;
          }
          resolve(response);
        });
      });
    });
  }

  /** Ask the content script which layer (if any) owns the open video. */
  function refreshFromActiveTab() {
    activeTabQuery((tab) => {
      if (!tab) {
        activeProfileKey = null;
        pendingChannel = null;
        profileStatus = { hasProfile: false, draft: false, label: null, onWatchPage: false };
        refreshProfileSection();
        return;
      }
      chrome.tabs.sendMessage(tab.id, { type: "ytsp-channel-profile-status" }, async (response) => {
        pendingChannel = null;
        // Re-read the store: the page may have created a layer since the popup
        // was opened (a width drag, or the DGG pull).
        profiles = await P.loadChannelProfiles();
        if (chrome.runtime.lastError || !response) {
          activeProfileKey = null;
          profileStatus = { hasProfile: false, draft: false, label: null, onWatchPage: false };
        } else {
          profileStatus = response;
          activeProfileKey = response.hasProfile ? response.key : null;
        }
        refreshProfileSection();
      });
    });
  }

  btnProfileSave.addEventListener("click", () => saveChannelLayout(btnProfileSave));
  btnTabsSave.addEventListener("click", () => saveChannelLayout(btnTabsSave));

  function saveChannelLayout(button) {
    const before = activeProfileKey ? profiles[activeProfileKey] : null;
    const wasSaved = !!(before && !before.draft);
    activeTabQuery((tab) => {
      if (!tab) {
        showToast("Open a YouTube video first");
        return;
      }
      button.disabled = true;
      chrome.tabs.sendMessage(tab.id, { type: "ytsp-save-channel-profile" }, async (response) => {
        button.disabled = false;
        if (chrome.runtime.lastError || !response?.ok) {
          showToast("Could not reach the page — reload the video");
          return;
        }
        activeProfileKey = response.profile?.key || null;
        pendingChannel = null;
        profiles = await P.loadChannelProfiles();
        profileStatus = {
          hasProfile: !!activeProfileKey,
          draft: false,
          key: activeProfileKey,
          label: response.profile?.label || profileStatus?.label || null,
          channelLabel: profileStatus?.channelLabel || null,
          onWatchPage: true,
        };
        refreshProfileSection();
        showToast(wasSaved ? "Layout updated for this channel" : "Layout saved for this channel");
      });
    });
  }

  // Explicit global save: works even while a channel profile is active, where
  // the tab rows would otherwise only ever edit that profile.
  btnSaveGlobal.addEventListener("click", () => saveGlobalDefault(btnSaveGlobal));
  btnTabsGlobal.addEventListener("click", () => saveGlobalDefault(btnTabsGlobal));

  function saveGlobalDefault(button) {
    activeTabQuery((tab) => {
      if (!tab) {
        showToast("Open a YouTube tab first");
        return;
      }
      button.disabled = true;
      chrome.tabs.sendMessage(tab.id, { type: "ytsp-save-global-layout" }, async (response) => {
        button.disabled = false;
        if (chrome.runtime.lastError || !response?.ok) {
          showToast("Could not reach the page — reload the video");
          return;
        }
        const result = await P.loadState();
        prefs = result.prefs;
        mode = result.mode;
        syncForm();
        // Unsaved edits that just became the default are no longer this
        // channel's own; ask the page what it shows now.
        refreshFromActiveTab();
        showToast("This layout is now the global default");
      });
    });
  }

  rememberToggle.addEventListener("change", async () => {
    prefs.rememberPerChannel = rememberToggle.checked;
    await persist();
    showToast(prefs.rememberPerChannel
      ? "Layout changes are stored automatically"
      : "Capturing off — press Save to keep a layout");
  });

  // Apply a whole preset (tabs, order, width and opening tab) in one click, to
  // whichever layout the rows above are editing.
  btnPresetApply.addEventListener("click", async () => {
    const preset = presets.items[presetSelect.value];
    if (!preset) {
      showToast("Pick a preset first");
      return;
    }

    const layout = P.presetLayout(preset);
    btnPresetApply.disabled = true;
    try {
      if (scope() === "channel") {
        // saved:true — applying a preset is an instruction, so it is stored
        // even while automatic capture is off.
        const ok = await sendChannelLayout({
          tabOrder: layout.tabOrder,
          tabVisibility: layout.tabVisibility,
          playerWidthPercent: layout.playerWidthPercent,
          activeTab: layout.activeTab,
          saved: true,
        });
        if (!ok) return;
        showToast("Applied “" + preset.name + "” to " +
          (profileStatus?.label || profileStatus?.channelLabel || "this channel"));
      } else {
        prefs = P.normalizePrefs(Object.assign({}, prefs, layout));
        await persist();
        showToast("Applied “" + preset.name + "” to the global default");
      }
      refreshProfileSection();
    } finally {
      btnPresetApply.disabled = false;
    }
  });

  btnProfileRemove.addEventListener("click", async () => {
    if (!onVideo()) {
      showToast("Open a YouTube video first");
      return;
    }
    btnProfileRemove.disabled = true;
    const ok = await removeChannelLayer();
    btnProfileRemove.disabled = false;
    showToast(ok
      ? "This channel now uses the global default"
      : "Nothing to remove here");
  });

  // Switch which layout the rows edit — the channel or the global default.
  tabsScope.addEventListener("click", () => {
    if (!onVideo()) return;
    scopeChoice = scope() === "channel" ? "global" : null;
    refreshProfileSection();
  });

  enabledToggle.addEventListener("change", async () => {
    prefs.enabled = enabledToggle.checked;
    await persist();
    showToast(prefs.enabled ? "Side panel enabled" : "Side panel disabled");
  });

  modeSession.addEventListener("click", async () => {
    if (mode === "session") return;
    mode = "session";
    await persist();
    showToast("This session only");
  });

  modePermanent.addEventListener("click", async () => {
    if (mode === "permanent") return;
    mode = "permanent";
    await persist();
    showToast("Saved permanently");
  });

  btnReset.addEventListener("click", async () => {
    // Scoped like everything else: on a video this resets the channel back to
    // the global default; otherwise it resets the global default itself.
    if (scope() === "channel") {
      if (!hasLayer()) {
        showToast("This channel already uses the global default");
        return;
      }
      await removeChannelLayer();
      showToast("This channel uses the global default again");
      return;
    }
    prefs = P.resetLayoutFields(prefs);
    await persist();
    showToast("Global default reset (tabs + 75%)");
  });

  btnOptions.addEventListener("click", () => {
    P.openOptionsPage();
  });

  // ── Audio Defender ─────────────────────────────────────────────
  function syncAudioForm(a) {
    audioEnabled.checked = !!a.on;
    audioPreset.value = a.preset;
    if (audioPreset.value !== a.preset) audioPreset.value = "leveler";
    audioBoost.value = a.boost;
    audioBoostVal.textContent = Math.round(Number(a.boost) * 100) + "%";
    audioMono.checked = !!a.mono;
  }

  function saveAudio(patch) {
    const next = normalizeAudio(Object.assign({}, audioState, patch));
    audioState = next;
    syncAudioForm(audioState);
    const payload = {};
    payload[AUDIO_KEY] = next;
    chrome.storage.local.set(payload, () => {
      void chrome.runtime.lastError;
    });
    notifyAudioTabs();
  }

  function notifyAudioTabs() {
    try {
      chrome.tabs.query({ url: ["https://www.youtube.com/*"] }, (tabs) => {
        if (chrome.runtime.lastError || !tabs || !tabs.length) return;
        tabs.forEach((tab) => {
          if (!tab.id) return;
          chrome.tabs.sendMessage(tab.id, { type: "tp-audio-settings-changed" }, () => {
            void chrome.runtime.lastError;
          });
        });
      });
    } catch (_) {}
  }

  audioEnabled.addEventListener("change", () => {
    if (!audioState) return;
    saveAudio({ on: audioEnabled.checked });
    showToast(audioEnabled.checked ? "Audio Defender on" : "Audio Defender off");
  });

  audioPreset.addEventListener("change", () => {
    if (!audioState) return;
    // A preset arrives whole: its own EQ curve and leveler setting (by
    // clearing the overrides, so both follow the new preset), its own Boost,
    // and strength back to neutral. The in-player menu does the same thing.
    const patch = {
      preset: audioPreset.value,
      adv: null,
      eq: null,
      agc: null,
      strength: 50,
      boost: AUDIO_PRESET_BOOST[audioPreset.value] || 1,
    };
    saveAudio(patch);
    showToast("Preset: " + audioPreset.options[audioPreset.selectedIndex].text);
  });

  audioBoost.addEventListener("input", () => {
    if (!audioState) return;
    const boost = Number(audioBoost.value) || 1;
    audioBoostVal.textContent = Math.round(boost * 100) + "%";
    saveAudio({ boost });
  });

  audioMono.addEventListener("change", () => {
    if (!audioState) return;
    saveAudio({ mono: audioMono.checked });
  });

  btnDgg.addEventListener("click", () => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      const isYouTube = tab?.url &&
        /^https?:\/\/(www\.)?youtube\.com\//.test(tab.url);
      if (!tab?.id || !isYouTube) {
        showToast("Open a YouTube video first");
        return;
      }
      btnDgg.disabled = true;
      chrome.tabs.sendMessage(
        tab.id,
        { type: "ytsp-pull-dgg-chat" },
        (response) => {
          btnDgg.disabled = false;
          if (chrome.runtime.lastError || !response?.ok) {
            showToast("Could not reach the page — reload the video");
            return;
          }
          showToast("DGG chat pulled into the Dgg tab");
          window.close();
        }
      );
    });
  });

  setupPopupTabs();
  setupFeatureControls();
  Sort.attach(tabPrefsEl, { onMove: moveTab });

  (async () => {
    const result = await P.loadState();
    mode = result.mode;
    prefs = result.prefs;
    profiles = await P.loadChannelProfiles();
    presets = await P.loadPresets();
    pendingChannel = null;
    syncForm();
    refreshFromActiveTab();
  })();

  chrome.storage.local.get(AUDIO_KEY, (result) => {
    audioState = normalizeAudio(result && result[AUDIO_KEY]);
    syncAudioForm(audioState);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[AUDIO_KEY]) return;
    const incoming = normalizeAudio(changes[AUDIO_KEY].newValue);
    if (JSON.stringify(incoming) === JSON.stringify(audioState)) return;
    audioState = incoming;
    syncAudioForm(audioState);
  });
});
