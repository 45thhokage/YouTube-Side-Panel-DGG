/**
 * audio.js — Audio Defender (player button + in-player menu)
 *
 * Exposes YTSP.Audio: initFunc / appendPlayerButton / onGenerationTeardown /
 * onSubStateChanged. Companion engine: content/audio_inj.js (MAIN world),
 * spoken to over the CustomEvents CMD/EVT.
 *
 * ── The model ──────────────────────────────────────────────────────────
 * A preset is one set of dynamics values plus where its tone sits and whether
 * its loudness leveler runs. Strength is a modifier laid over whatever preset
 * is selected:
 *
 *   n = (strength − 50) / 50            // −1 … 0 … +1
 *   50%  = the preset's own values, exactly
 *   100% = leveler 8 dB lower, ×1.75 ratio, limiter 4 dB lower  (digs deeper)
 *   0%   = the reverse: the compressor barely engages
 *
 * So 50% is the preset's character and everything above it works the audio
 * harder — and because the engine pays out less post gain the harder the pair
 * works (and Boost is a plain multiplier on top), turning the Defender on at
 * 100% Boost is level-neutral, and raising Strength makes it quieter, not
 * louder.
 *
 * Advanced rows are a direct override of the preset's own numbers. They are
 * kept (so a tweak survives a reload) and they take over the whole dynamics
 * section until Reset, a preset switch, or a move of the Strength slider —
 * matching how the reference behaves, minus the amnesia on reload.
 *
 * Settings live under their own key (tp_audio_settings), independent of the
 * layout prefs and of the channel layouts.
 */
(function () {
  "use strict";

  var YTSP = (window.YTSP = window.YTSP || {});
  if (YTSP.Audio) return;

  var CMD = "tp_audio_cmd_v1";
  var EVT = "tp_audio_evt_v1";
  var SETTINGS_KEY = "tp_audio_settings";
  var SCHEMA = 2;
  var MAX_CUSTOMS = 12;
  var MAX_CHANNELS = 40;
  var BOOST_MIN = 0.25;
  var BOOST_MAX = 6;
  var BAND_LABELS = ["63", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
  var ZERO_BANDS = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  var NUDGE_MS = 30000; // a tweak while the Defender is off nudges at most this often
  var LEV_DEFAULTS = { on: true, thr: -28, knee: 24, ratio: 4, att: 0.025, rel: 0.4 };
  var LIM_DEFAULTS = { thr: -10, knee: 0, ratio: 20, att: 0.003, rel: 0.1 };

  // ── Presets ────────────────────────────────────────────────────
  // Values are the preset's character at the default 50% strength. Strength
  // moves them from here (see the header); it never replaces them.
  //
  // `agc` is the loudness leveler: where the preset holds the stream, in LUFS,
  // and how far it may correct; it is off in every preset until the user turns
  // it on. `eq` is the preset's own tone; a preset with no
  // bands ships with the equalizer off. `defaultBoost` is the only thing a
  // preset may set on the Boost slider.
  var PRESETS = {
    leveler: {
      label: "Leveler",
      comp: true,
      lev: { on: true, thr: -28, knee: 24, ratio: 4, att: 0.025, rel: 0.4 },
      lim: { thr: -10, knee: 0, ratio: 20, att: 0.003, rel: 0.1 },
      agc: { on: false, target: -18, maxDb: 12 },
      eq: null,
    },
    max: {
      label: "Max",
      comp: true,
      lev: { on: true, thr: -40, knee: 12, ratio: 8, att: 0.01, rel: 0.25 },
      lim: { thr: -14, knee: 0, ratio: 20, att: 0.003, rel: 0.08 },
      agc: { on: false, target: -16, maxDb: 15 },
      eq: null,
    },
    audiobang: {
      label: "AudioBang",
      comp: true,
      lev: { on: false, thr: -28, knee: 24, ratio: 4, att: 0.025, rel: 0.4 },
      lim: { thr: -6, knee: 0, ratio: 20, att: 0.003, rel: 0.06 },
      agc: { on: false, target: -18, maxDb: 12 },
      eq: null,
    },
    boost: {
      label: "Boost",
      comp: true,
      defaultBoost: 2,
      lev: { on: false, thr: -28, knee: 24, ratio: 4, att: 0.025, rel: 0.4 },
      lim: { thr: -6, knee: 3, ratio: 20, att: 0.003, rel: 0.08 },
      agc: { on: false, target: -18, maxDb: 12 },
      eq: null,
    },
    night: {
      label: "Night",
      comp: true,
      lev: { on: true, thr: -35, knee: 24, ratio: 6, att: 0.02, rel: 0.4 },
      lim: { thr: -12, knee: 0, ratio: 20, att: 0.003, rel: 0.1 },
      agc: { on: false, target: -20, maxDb: 12 },
      eq: { on: true, bands: [-8, -5, -2, 0, 1, 2, 0, -3, -4] },
    },
    voice: {
      label: "Voice",
      comp: true,
      lev: { on: true, thr: -30, knee: 20, ratio: 3, att: 0.015, rel: 0.3 },
      lim: { thr: -8, knee: 0, ratio: 20, att: 0.003, rel: 0.08 },
      agc: { on: false, target: -16, maxDb: 12 },
      eq: { on: true, bands: [-6, -2, -3, -1, 1, 3, 2, -2, -3] },
    },
    music: {
      label: "Music",
      comp: true,
      lev: { on: false, thr: -28, knee: 24, ratio: 4, att: 0.025, rel: 0.4 },
      lim: { thr: -8, knee: 6, ratio: 12, att: 0.005, rel: 0.15 },
      agc: { on: false, target: -18, maxDb: 12 },
      eq: { on: true, bands: [3, 2, 0, -1, 0, 1, 1, 2, 3] },
    },
    cinema: {
      label: "Cinema",
      comp: true,
      lev: { on: true, thr: -24, knee: 30, ratio: 2.5, att: 0.05, rel: 0.5 },
      lim: { thr: -6, knee: 0, ratio: 20, att: 0.003, rel: 0.1 },
      agc: { on: false, target: -18, maxDb: 12 },
      eq: { on: true, bands: [4, 1, -2, -1, 1, 2, 2, 2, 4] },
    },
    // The three this build has always had. Their character is unchanged: the
    // values above are the ones they played at 50% under the old model, now
    // expressed as the preset itself so Strength moves them the same way it
    // moves the others.
    vocal: {
      label: "Vocal",
      comp: true,
      lev: { on: true, thr: -30, knee: 20, ratio: 3, att: 0.015, rel: 0.3 },
      lim: { thr: -8, knee: 0, ratio: 20, att: 0.003, rel: 0.08 },
      agc: { on: false, target: -16, maxDb: 12 },
      eq: { on: true, bands: [-6, -3, -1.5, 0, 0, 2, 3, 1.5, 1] },
    },
    bass: {
      label: "Bass",
      comp: true,
      lev: { on: true, thr: -24, knee: 30, ratio: 2.5, att: 0.05, rel: 0.5 },
      lim: { thr: -6, knee: 0, ratio: 20, att: 0.003, rel: 0.1 },
      agc: { on: false, target: -18, maxDb: 12 },
      eq: { on: true, bands: [5, 3.5, -1.5, -1, 0, 0, 0.5, 0.5, 0] },
    },
    clarity: {
      label: "Clarity",
      comp: true,
      lev: { on: true, thr: -35, knee: 24, ratio: 6, att: 0.02, rel: 0.4 },
      lim: { thr: -12, knee: 0, ratio: 20, att: 0.003, rel: 0.1 },
      agc: { on: false, target: -20, maxDb: 14 },
      eq: { on: true, bands: [-4, -2.5, -1.5, -0.5, 0, 1.5, 2.5, 2, 1] },
    },
  };
  var PRESET_ORDER = [
    "leveler", "max", "audiobang", "boost", "night", "voice", "music", "cinema",
    "vocal", "bass", "clarity",
  ];

  // ── Wording ────────────────────────────────────────────────────
  var EN = {
    title: "Audio Defender",
    enable: "Enable Audio Defender",
    disable: "Disable Audio Defender",
    presets: "Presets",
    preset_leveler: "Leveler",
    preset_max: "Max",
    preset_audiobang: "AudioBang",
    preset_boost: "Boost",
    preset_night: "Night",
    preset_voice: "Voice",
    preset_music: "Music",
    preset_cinema: "Cinema",
    preset_vocal: "Vocal",
    preset_bass: "Bass",
    preset_clarity: "Clarity",
    boost: "Boost",
    strength: "Strength",
    compressor: "Compressor",
    equalizer: "Equalizer",
    mono: "Mono",
    applies: "Applies to",
    allChannels: "All channels",
    thisChannel: "This channel",
    scopeHintAll: "One shared setup - it applies on every channel",
    scopeHintChannel: "Only for {name} - other channels keep the shared setup",
    scopeHintDormant:
      "Shared setup in use - this channel's own tweaks are saved for when you switch back",
    advanced: "Advanced",
    threshold: "Threshold",
    ratio: "Ratio",
    attack: "Attack",
    release: "Release",
    limiterThreshold: "Limiter threshold",
    reset: "Reset",
    presetNamePh: "New preset name",
    save: "Save",
    del: "Delete",
    cancel: "Cancel",
    deleteConfirm: 'Delete preset "{name}"?',
    meterOutput: "Output",
    limiting: "Limiting",
    statusClick: "Click the player once to activate audio",
    statusCollision: "Another extension already processes this video's audio",
    statusTaint: "Audio Defender isn't available for this clip",
    nudge: "Enable the Audio Defender",
    note: "Your volume slider keeps working as usual",
    loudness: "Loudness leveler",
    loudnessTarget: "Leveler target",
    presetSaved: "Preset saved",
    tipMaster: "Turns audio processing on or off for this player",
    tipMeter: "Live output level - the red shading at the right edge shows active limiting",
    tipBoost: "Extra volume on top of the preset - like a second volume knob",
    tipStrength:
      "How hard the selected preset works - it moves the thresholds and ratio for you; higher digs deeper and holds tighter",
    tipComp:
      "Evens out loud and quiet parts. Turn it off to hear the stream at its natural dynamics (the EQ still works)",
    tipEq:
      "Shapes the tone across nine frequency bands. Works alongside the compressor - use either, both, or neither",
    tipMono:
      "Folds every audio channel into both ears - for streams where the sound only comes out of one side. Off = the original channel layout, untouched",
    tipScopeAll: "One shared setup used on every channel",
    tipScopeChannel:
      "Give THIS channel its own preset and tweaks - your saved presets stay available everywhere",
    tipPresets: "Pick a ready-made tuning or one you saved yourself. Click to show or hide the list",
    tipSave: "Saves the current sliders and advanced values as your own preset",
    tipSaveHint: "Tweak the sliders, then save the result as your own preset",
    tipAdvanced: "Direct control of the preset internals - threshold, ratio and timing sliders",
    tipThr: "Level where the leveler starts working - lower catches more of the audio",
    tipRatio: "How strongly audio above the threshold is reduced",
    tipAttack: "How fast it reacts to a loudness jump (in milliseconds)",
    tipRelease: "How fast it lets go after a loud moment (in milliseconds)",
    tipLim: "Ceiling for sudden spikes - the lower it sits, the stronger the clamp",
    tipReset: "Back to the selected preset's own values",
    tipLoudness:
      "Holds a quiet video and a loud one at the same loudness, the way a broadcast leveler does - off until you turn it on",
    tipLoudnessTarget:
      "The loudness the leveler aims for - -14 is a punchy mix, -20 is late-night listening",
    tipPreset_leveler: "Evens out loudness differences for a steady level - the best default for most streams",
    tipPreset_max: "Maximum evenness - everything lands at the same loudness",
    tipPreset_audiobang: "Hands-off until a sudden spike (alerts, screams) - then clamps it instantly",
    tipPreset_boost: "Makes quiet streams louder, with spike protection built in",
    tipPreset_night: "Evening mode - quiet voices come up, loud moments stay held down",
    tipPreset_voice: "Tuned for talk streams - keeps speech clear and at a steady level",
    tipPreset_music: "Gentle peak control that preserves musical dynamics",
    tipPreset_cinema: "A light touch for movies and high-production streams - only harsh peaks are tamed",
    tipPreset_vocal: "Our talk preset - presence around 2-4 kHz, rumble trimmed, level held",
    tipPreset_bass: "Weight without pumping - the slowest attack and longest release of the set",
    tipPreset_clarity: "Speech made legible at low volume: mud out, consonants up, level held",
  };

  var S = null;
  var platform = "";
  var i18n = null;
  var hooks = {};
  var inited = false;
  var btn = null;
  var menu = null;
  var tip = null;
  var refs = null;
  var pollT = 0;
  var hoverT = 0;
  var leaveT = 0;
  var tipT = 0;
  var hintT = 0;
  var nudgeLast = 0;
  var applyT = 0;
  var saveT = 0;
  var pingT = 0;
  var gotState = false;
  var lastWritten = null;
  var pendingDelete = null;
  var meter = { rms: 0, peak: 0, gr: 0, lufs: -70 };
  var eng = { ok: true, err: null, ctxState: "none", running: false };

  function clamp(v, a, b) {
    return Math.min(b, Math.max(a, v));
  }

  // Number with a default, clamped — for anything read back out of storage.
  function num(v, lo, hi, dflt) {
    var n = Number(v);
    return isFinite(n) ? clamp(n, lo, hi) : dflt;
  }

  /** Puts one of our own icon strings into a node, without innerHTML. */
  function setSvg(node, markup) {
    var doc = new DOMParser().parseFromString(markup, "text/html");
    node.replaceChildren(doc.body.firstChild);
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function t(k, vars) {
    var s = null;
    try {
      if (i18n && typeof i18n.t === "function") s = i18n.t(k);
    } catch (_) {}
    if (!s) s = EN[k] != null ? EN[k] : k;
    if (vars) {
      for (var key in vars) s = String(s).split("{" + key + "}").join(vars[key]);
    }
    return s;
  }

  function presetLabel(id) {
    var c = S && S.customs && S.customs[id];
    if (c && c.label) return c.label;
    return t("preset_" + id);
  }

  function presetTip(id) {
    var k = "tipPreset_" + id;
    return EN[k] ? t(k) : "";
  }

  // ── Formatting (display only; the engine sees real numbers) ────
  function fmtBoost(v) {
    return Math.round(Number(v) * 100) + "%";
  }

  function fmtPct(v) {
    return Math.round(Number(v)) + "%";
  }

  function fmtDb(v) {
    return Math.round(Number(v)) + " dB";
  }

  function fmtRatio(v) {
    return Math.round(Number(v) * 10) / 10 + ":1";
  }

  function fmtMs(v) {
    return Math.round(Number(v) * 1000) + " ms";
  }

  // EQ readout above each fader: the number alone, because nine "+2 dB" labels
  // in a 280px panel is noise, and the band label already sits under it.
  function fmtEqNum(v) {
    var n = Math.round(Number(v) || 0);
    return n > 0 ? "+" + n : String(n);
  }

  function copyParams(src, dflt) {
    src = src && typeof src === "object" ? src : {};
    return {
      on: src.on == null ? !!dflt.on : !!src.on,
      thr: num(src.thr, -100, 0, dflt.thr),
      knee: num(src.knee, 0, 40, dflt.knee),
      ratio: num(src.ratio, 1, 20, dflt.ratio),
      att: num(src.att, 0, 1, dflt.att),
      rel: num(src.rel, 0.01, 1, dflt.rel),
    };
  }

  function nineBands(src) {
    var out = ZERO_BANDS.slice();
    if (src && src.length) {
      for (var i = 0; i < 9; i++) out[i] = clamp(num(src[i], -12, 12, 0), -12, 12);
    }
    return out;
  }

  // ── Settings store ─────────────────────────────────────────────
  // { v, on, preset, boost, strength, mono,
  //   eq:  { on, bands } | null   — null follows the preset
  //   agc: { on, target } | null  — null follows the preset
  //   adv: { thr, ratio, att, rel, limThr, comp } | null
  //   customs: { name → preset }, perChannel: { "youtube:UC…" → override } }
  function defaults() {
    return {
      v: SCHEMA,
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
  }

  function normalizeCustom(name, raw) {
    var d = raw && raw.def ? raw.def : raw || {};
    return {
      label: (raw && raw.label) || name,
      lev: copyParams(d.lev, LEV_DEFAULTS),
      lim: copyParams(d.lim, LIM_DEFAULTS),
      comp: d.comp !== false,
      eq: d.eq && d.eq.bands ? { on: !!d.eq.on, bands: nineBands(d.eq.bands) } : null,
      agc: d.agc
        ? {
            on: !!d.agc.on,
            target: num(d.agc.target, -24, -12, -18),
            maxDb: num(d.agc.maxDb, 3, 18, 12),
          }
        : null,
      boost: num(raw && raw.boost, BOOST_MIN, BOOST_MAX, 1),
      strength: num(raw && raw.strength, 0, 100, 50),
    };
  }

  // An Advanced override offers whatever rows the user has touched, so a bag
  // holding only, say, `comp:false` is still an override. A bag that names
  // nothing at all is not one.
  function sanitizeAdv(a) {
    if (!a || typeof a !== "object") return null;
    var out = {
      thr: num(a.thr, -100, 0, null),
      ratio: num(a.ratio, 1, 20, null),
      att: num(a.att, 0, 1, null),
      rel: num(a.rel, 0.01, 1, null),
      limThr: num(a.limThr, -100, 0, null),
      comp: a.comp == null ? null : !!a.comp,
    };
    for (var k in out) {
      if (out[k] != null) return out;
    }
    return null;
  }

  // Everything read out of storage goes through here, so a hand-edited or
  // older store can never produce a params payload the engine has to guess at.
  function normalize(raw) {
    raw = raw && typeof raw === "object" ? raw : {};
    var s = defaults();
    s.on = !!raw.on;
    s.preset = typeof raw.preset === "string" ? raw.preset : "leveler";
    s.boost = num(raw.boost, BOOST_MIN, BOOST_MAX, 1);
    s.strength = num(raw.strength, 0, 100, 50);
    s.mono = !!raw.mono;

    s.customs = {};
    if (raw.customs && typeof raw.customs === "object") {
      Object.keys(raw.customs).slice(0, MAX_CUSTOMS).forEach(function (name) {
        var key = String(name).slice(0, 24);
        if (!key || PRESETS[key]) return;
        s.customs[key] = normalizeCustom(key, raw.customs[name]);
      });
    }

    // v1 kept the EQ curve and the leveler inside `adv`, with millisecond
    // timing that no longer means the same thing. Those two settings are
    // lifted out (they are the user's own work); the timing bag is dropped
    // rather than reinterpreted.
    var old = raw.adv && typeof raw.adv === "object" ? raw.adv : null;
    s.eq = raw.eq && raw.eq.bands ? { on: !!raw.eq.on, bands: nineBands(raw.eq.bands) } : null;
    s.agc = raw.agc && typeof raw.agc === "object"
      ? { on: !!raw.agc.on, target: num(raw.agc.target, -24, -12, -18) }
      : null;
    if (old) {
      if (!s.eq && old.eqBands && old.eqBands.length === 9) {
        s.eq = { on: old.eqOn !== false, bands: nineBands(old.eqBands) };
      }
      if (!s.agc && (old.agcOn != null || old.agcTarget != null)) {
        s.agc = { on: !!old.agcOn, target: num(old.agcTarget, -24, -12, -18) };
      }
    }
    // Only a bag this schema wrote is read back as the Advanced override: v1
    // kept millisecond timing in the same fields, and reinterpreting those as
    // seconds would slam attack and release to their ceilings.
    s.adv = sanitizeAdv(raw.v === SCHEMA ? raw.adv : null);

    s.perChannel = {};
    if (raw.perChannel && typeof raw.perChannel === "object") {
      Object.keys(raw.perChannel)
        .map(function (key) {
          return { key: key, o: raw.perChannel[key] || {} };
        })
        .sort(function (x, y) {
          return (y.o.ts || 0) - (x.o.ts || 0);
        })
        .slice(0, MAX_CHANNELS)
        .forEach(function (row) {
          var key = String(row.key).toLowerCase().slice(0, 80);
          if (!key || !/^youtube:./.test(key)) return;
          var o = row.o;
          s.perChannel[key] = {
            on: !!o.on,
            preset: typeof o.preset === "string" ? o.preset : "leveler",
            boost: num(o.boost, BOOST_MIN, BOOST_MAX, 1),
            strength: num(o.strength, 0, 100, 50),
            mono: !!o.mono,
            eq: o.eq && o.eq.bands ? { on: !!o.eq.on, bands: nineBands(o.eq.bands) } : null,
            agc: o.agc && typeof o.agc === "object"
              ? { on: !!o.agc.on, target: num(o.agc.target, -24, -12, -18) }
              : null,
            adv: sanitizeAdv(o.adv),
            use: o.use !== false,
            ts: o.ts || 0,
          };
        });
    }

    // A preset name that no longer resolves (a deleted custom, an older
    // build's roster) falls back rather than leaving the menu pointing at
    // nothing.
    if (!PRESETS[s.preset] && !s.customs[s.preset]) s.preset = "leveler";
    return s;
  }

  function load() {
    return new Promise(function (res) {
      try {
        chrome.storage.local.get(SETTINGS_KEY, function (r) {
          S = normalize(r && r[SETTINGS_KEY]);
          res();
        });
      } catch (_) {
        S = defaults();
        res();
      }
    });
  }

  function persist() {
    if (!S) return;
    var snap = JSON.parse(JSON.stringify(S));
    lastWritten = JSON.stringify(snap);
    if (saveT) clearTimeout(saveT);
    saveT = setTimeout(function () {
      saveT = 0;
      var payload = {};
      payload[SETTINGS_KEY] = snap;
      try {
        chrome.storage.local.set(payload);
      } catch (_) {}
    }, 250);
  }

  function trimCustoms() {
    if (!S || !S.customs) return;
    var keys = Object.keys(S.customs);
    while (keys.length > MAX_CUSTOMS) delete S.customs[keys.shift()];
  }

  function trimChannels() {
    if (!S || !S.perChannel) return;
    var keys = Object.keys(S.perChannel);
    if (keys.length <= MAX_CHANNELS) return;
    keys.sort(function (a, b) {
      return (S.perChannel[a].ts || 0) - (S.perChannel[b].ts || 0);
    });
    while (keys.length > MAX_CHANNELS) delete S.perChannel[keys.shift()];
  }

  // ── State model ────────────────────────────────────────────────
  // O() → this channel's override (or null)   H() → "channel" | "all"
  // I() → the effective settings for this channel
  function channelName() {
    try {
      if (YTSP && typeof YTSP.getChannelId === "function") return YTSP.getChannelId() || "";
    } catch (_) {}
    try {
      if (hooks && typeof hooks.getChannelName === "function") return hooks.getChannelName() || "";
    } catch (_) {}
    return "";
  }

  function channelKey() {
    var n = String(channelName() || "").toLowerCase();
    return n ? platform + ":" + n : "";
  }

  function O() {
    var k = channelKey();
    return k && S && S.perChannel[k] ? S.perChannel[k] : null;
  }

  function H() {
    var o = O();
    return o && o.use !== false ? "channel" : "all";
  }

  // Everything in this build is unlocked; the seam stays so an entitlement
  // check can be dropped in here without touching the call sites.
  function sub() {
    try {
      return hooks && typeof hooks.isSubscriber === "function" ? !!hooks.isSubscriber() : false;
    } catch (_) {
      return false;
    }
  }

  function I() {
    if (!S) {
      return {
        on: false, preset: "leveler", boost: 1, strength: 50, mono: false,
        eq: null, agc: null, adv: null,
      };
    }
    var eff = {
      on: !!S.on,
      preset: S.preset || "leveler",
      boost: num(S.boost, BOOST_MIN, BOOST_MAX, 1),
      strength: num(S.strength, 0, 100, 50),
      mono: !!S.mono,
      eq: S.eq || null,
      agc: S.agc || null,
      adv: S.adv || null,
    };
    var o = O();
    if (o && o.use !== false) {
      eff = {
        on: !!o.on,
        preset: o.preset || eff.preset,
        boost: num(o.boost, BOOST_MIN, BOOST_MAX, 1),
        strength: num(o.strength, 0, 100, 50),
        mono: !!o.mono,
        eq: o.eq || null,
        agc: o.agc || null,
        adv: o.adv || null,
      };
    }
    if (!sub()) eff.on = false;
    return eff;
  }

  function setEff(patch) {
    if (!S) return;
    if (H() === "channel") {
      var k = channelKey();
      var o = S.perChannel[k];
      if (!o) {
        var cur = I();
        o = {
          on: cur.on, preset: cur.preset, boost: cur.boost, strength: cur.strength,
          mono: cur.mono, eq: cur.eq, agc: cur.agc, adv: cur.adv, use: true, ts: Date.now(),
        };
        S.perChannel[k] = o;
      }
      o.use = true;
      o.ts = Date.now();
      for (var key in patch) o[key] = patch[key];
      trimChannels();
    } else {
      for (var key2 in patch) S[key2] = patch[key2];
    }
    persist();
    renderAll();
    syncEngine();
  }

  function resolvePreset(id) {
    if (S && S.customs && S.customs[id]) return S.customs[id];
    return PRESETS[id] || PRESETS.leveler;
  }

  // ── The strength model (single source of truth) ────────────────
  // computeComp is what the engine is sent AND what the Advanced rows display,
  // so the menu can never show one value while another is processed.
  function computeComp(eff) {
    return computeCompFrom(eff, resolvePreset(eff.preset));
  }

  function computeCompFrom(eff, d) {
    var lev = copyParams(d.lev, LEV_DEFAULTS);
    var lim = copyParams(d.lim, LIM_DEFAULTS);
    var a = eff.adv;
    if (a && (a.thr != null || a.ratio != null || a.att != null || a.rel != null || a.limThr != null)) {
      // Advanced is a direct override: it replaces the preset's numbers for
      // the rows it names, and Strength stops applying until it is cleared.
      if (a.thr != null) lev.thr = clamp(a.thr, -100, 0);
      if (a.ratio != null) lev.ratio = clamp(a.ratio, 1, 20);
      if (a.att != null) lev.att = clamp(a.att, 0, 1);
      if (a.rel != null) lev.rel = clamp(a.rel, 0.01, 1);
      if (a.limThr != null) lim.thr = clamp(a.limThr, -100, 0);
    } else {
      var n = (num(eff.strength, 0, 100, 50) - 50) / 50;
      if (lev.on) {
        lev.thr = clamp(lev.thr - 8 * n, -100, 0);
        lev.ratio = clamp(lev.ratio * (1 + 0.75 * n), 1.5, 20);
      }
      lim.thr = clamp(lim.thr - 4 * n, -100, 0);
    }
    return { lev: lev, lim: lim };
  }

  function compOn(eff) {
    var a = eff.adv;
    if (a && a.comp != null) return !!a.comp;
    return resolvePreset(eff.preset).comp !== false;
  }

  // The equalizer: the user's curve when they have one, otherwise the preset's.
  function currentEq(eff) {
    eff = eff || I();
    var d = resolvePreset(eff.preset);
    var mine = eff.eq;
    var presetEq = d.eq && d.eq.bands ? d.eq : null;
    var bands = nineBands(mine && mine.bands ? mine.bands : presetEq ? presetEq.bands : ZERO_BANDS);
    var on = mine ? !!mine.on : !!(presetEq && presetEq.on);
    if (!sub()) on = false;
    return { on: on, bands: bands };
  }

  // The loudness leveler: off by default; the preset supplies the target.
  function currentAgc(eff) {
    eff = eff || I();
    var def = resolvePreset(eff.preset).agc || {};
    var mine = eff.agc;
    var target = mine && mine.target != null ? mine.target : def.target;
    return {
      on: mine ? !!mine.on : !!def.on,
      target: clamp(num(target, -24, -12, -18), -24, -12),
      maxDb: clamp(num(def.maxDb, 3, 18, 12), 3, 18),
    };
  }

  // The full params payload for the engine, resolved against one settings
  // object. payload() is the live one; payloadFor() is how it is tested.
  function payloadFor(eff) {
    var c = computeComp(eff);
    var eq = currentEq(eff);
    return {
      lev: c.lev,
      lim: c.lim,
      comp: compOn(eff),
      eq: { on: eq.on, bands: eq.bands },
      boost: clamp(num(eff.boost, BOOST_MIN, BOOST_MAX, 1), BOOST_MIN, BOOST_MAX),
      mono: !!eff.mono,
      agc: currentAgc(eff),
    };
  }

  function payload() {
    return payloadFor(I());
  }

  // A custom preset stores resolved values, not a recipe: what you hear when
  // you save it is what it plays back.
  function bakeCustom(name) {
    var eff = I();
    var p = payload();
    var eq = currentEq(eff);
    var agc = currentAgc(eff);
    return {
      label: name,
      lev: p.lev,
      lim: p.lim,
      comp: p.comp,
      eq: { on: eq.on, bands: eq.bands },
      agc: { on: agc.on, target: agc.target, maxDb: agc.maxDb },
      boost: p.boost,
      strength: num(eff.strength, 0, 100, 50),
    };
  }

  // ── Engine comms ───────────────────────────────────────────────
  function send(d) {
    try {
      // Firefox hides extension objects from the page unless they are cloned in.
      if (typeof cloneInto === "function") d = cloneInto(d, window);
      window.dispatchEvent(new CustomEvent(CMD, { detail: d }));
    } catch (_) {}
  }

  function pingUntil() {
    if (pingT) return;
    var tries = 0;
    pingT = setInterval(function () {
      tries++;
      send({ cmd: "ping" });
      if (gotState || tries > 15) {
        clearInterval(pingT);
        pingT = 0;
      }
    }, 700);
  }

  function syncEngine() {
    if (applyT) clearTimeout(applyT);
    applyT = setTimeout(function () {
      applyT = 0;
      if (!inited) return;
      if (I().on) send({ cmd: "apply", params: payload() });
      else send({ cmd: "bypass" });
      send({ cmd: "meter", on: menuOpen() && I().on });
    }, 120);
  }

  function menuOpen() {
    return !!(menu && menu.style.display !== "none");
  }

  function onEngineEvt(e) {
    var d = e.detail || {};
    if (!d || !d.type) return;
    if (d.type === "meter") {
      meter = d;
      if (menuOpen()) updateMeterUI();
    } else if (d.type === "state") {
      gotState = true;
      eng = d;
      if (menuOpen()) {
        updateStatus();
        if (d.err) renderAll();
      }
    }
  }

  // ── Styles ─────────────────────────────────────────────────────
  function injectCss() {
    var ACC = "#ff2d7a";
    var ACC_HI = "#ff5f9c";
    var css =
      // Player button
      ".tp_audio_btn{width:48px;height:48px;align-self:center;display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;color:#fff;opacity:.9;border-radius:4px;flex:0 0 auto;line-height:0;-webkit-user-select:none;user-select:none}" +
      ".tp_audio_btn:hover{opacity:1;background:rgba(255,255,255,.12)}" +
      ".tp_audio_btn.on{color:#7dd97b}" +
      // The YouTube control row is 48px tall; keep the 24px shield centered in
      // that box, with no optical offset that can make it look low or high.
      ".tp_audio_btn svg{display:block;transform:none}" +
      // Menu shell
      ".tp_audio_menu{position:fixed;z-index:2147483000;width:280px;max-width:280px;background:rgba(17,19,24,.97);border:1px solid #2b3038;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.55);color:#e8eaed;font:12px/1.4 Roboto,Arial,sans-serif;padding:10px 12px;display:none;max-height:calc(100vh - 16px);overflow-y:auto;scrollbar-width:thin;box-sizing:border-box;-webkit-user-select:none;user-select:none}" +
      ".tp_audio_titlerow{display:flex;align-items:center;gap:8px}" +
      ".tp_audio_tshield{color:" + ACC + ";display:flex;flex:0 0 auto}" +
      ".tp_audio_tshield svg{width:22px;height:22px;display:block}" +
      ".tp_audio_title{flex:1;min-width:0;font-weight:600;font-size:12.5px;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      // Switch
      ".tp_audio_switch{position:relative;display:inline-block;width:34px;height:18px;flex:0 0 auto;cursor:pointer}" +
      ".tp_audio_switch input{opacity:0;width:0;height:0;position:absolute}" +
      ".tp_audio_track{position:absolute;top:0;left:0;right:0;bottom:0;background:#3a414b;border-radius:9px;transition:background .15s}" +
      ".tp_audio_switch input:checked + .tp_audio_track{background:" + ACC + "}" +
      ".tp_audio_knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:left .15s;pointer-events:none}" +
      ".tp_audio_switch input:checked + .tp_audio_track + .tp_audio_knob{left:18px}" +
      ".tp_audio_switch input:focus-visible + .tp_audio_track{box-shadow:0 0 0 2px rgba(255,45,122,.55)}" +
      // Meter
      ".tp_audio_meterwrap{margin:7px 0 0}" +
      ".tp_audio_meter{position:relative;height:8px;border-radius:4px;background:#23272e;overflow:hidden}" +
      ".tp_audio_meterfill{position:absolute;top:0;left:0;bottom:0;width:0;background:linear-gradient(90deg,#2f9e44,#e8b30e 65%,#e03131);transition:width .08s linear}" +
      ".tp_audio_metergr{position:absolute;top:0;bottom:0;right:0;width:0;background:rgba(224,49,49,.45);transition:width .12s linear}" +
      ".tp_audio_legend{display:flex;justify-content:space-between;gap:8px;margin-top:3px;font-size:10px;color:#9aa4b2}" +
      ".tp_audio_loudo{font-variant-numeric:tabular-nums}" +
      // The status line only takes room when it has something to say: an idle
      // menu keeps no empty gap between the meter and the Boost row.
      ".tp_audio_status{font-size:11px;color:#e8b30e;margin:0}" +
      ".tp_audio_status:not(:empty){margin:5px 0 0}" +
      ".tp_audio_status.warn{color:#ff7a45;font-weight:600;padding-left:7px;border-left:2px solid #ff7a45}" +
      // Sections
      ".tp_audio_section{margin:6px 0 0;padding:8px 0 0;border-top:1px solid rgba(255,255,255,.08)}" +
      ".tp_audio_section.tight{margin-top:4px;padding-top:5px}" +
      // No divider and no padding: the first stage after the meter is set off
      // by plain space alone.
      ".tp_audio_section.plain{margin-top:9px;padding-top:0;border-top:0}" +
      ".tp_audio_seclabel{font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:#8b93a1;margin:0 0 4px}" +
      ".tp_audio_row{display:flex;align-items:center;gap:8px;margin:6px 0}" +
      ".tp_audio_row.tight{margin:3px 0}" +
      ".tp_audio_lab{width:70px;flex:0 0 auto;font-size:11px;color:#cfd6df;display:flex;align-items:center;gap:6px}" +
      ".tp_audio_lab.sm{width:88px;font-size:10px;color:#9aa4b2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:block}" +
      // Same language as the equalizer: a slim rail, here with a pill for a thumb. The
      // pink part runs up to the thumb; paintRanges() sets where it ends.
      "#tp_audio_menu .tp_audio_row input[type=range]{-webkit-appearance:none!important;appearance:none!important;flex:1;min-width:0;height:18px;margin:0;padding:0;border:0;background:transparent!important;cursor:pointer}" +
      "#tp_audio_menu .tp_audio_row input[type=range]::-webkit-slider-runnable-track{-webkit-appearance:none;box-sizing:border-box;width:100%;height:4px;border:0;border-radius:2px;background:linear-gradient(to right," + ACC + " var(--tp-fill,50%),rgba(255,255,255,.28) var(--tp-fill,50%));box-shadow:none}" +
      "#tp_audio_menu .tp_audio_row input[type=range]::-webkit-slider-thumb{-webkit-appearance:none!important;appearance:none!important;margin-top:-3px;box-sizing:border-box;width:16px;height:10px;border:1px solid rgba(255,255,255,.65);border-radius:5px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.45)}" +
      "#tp_audio_menu .tp_audio_row input[type=range]:hover:not(:disabled)::-webkit-slider-thumb{border-color:#fff;background:" + ACC_HI + "}" +
      "#tp_audio_menu .tp_audio_row input[type=range]::-moz-range-track{box-sizing:border-box;width:100%;height:4px;border:0;border-radius:2px;background:linear-gradient(to right," + ACC + " var(--tp-fill,50%),rgba(255,255,255,.28) var(--tp-fill,50%))}" +
      "#tp_audio_menu .tp_audio_row input[type=range]::-moz-range-thumb{box-sizing:border-box;width:16px;height:10px;border:1px solid rgba(255,255,255,.65);border-radius:5px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.45)}" +
      "#tp_audio_menu .tp_audio_row input[type=range]:hover:not(:disabled)::-moz-range-thumb{border-color:#fff;background:" + ACC_HI + "}" +
      "#tp_audio_menu .tp_audio_row input[type=range]:focus-visible{outline:2px solid rgba(255,45,122,.65);outline-offset:2px;border-radius:4px}" +
      "#tp_audio_menu .tp_audio_row input[type=range]:disabled{cursor:default;opacity:.45}" +
      ".tp_audio_val{width:52px;flex:0 0 auto;text-align:right;font-size:11px;color:#e8eaed;font-variant-numeric:tabular-nums}" +
      ".tp_audio_val.sm{width:46px;font-size:10px;color:#9aa4b2}" +
      ".tp_audio_row.disabled{opacity:.45}" +
      ".tp_audio_row.disabled .tp_audio_lab{color:#9aa4b2}" +
      ".tp_audio_row .tp_audio_rowicon{flex:0 0 auto;display:flex;width:14px;height:14px;color:#9aa4b2}" +
      ".tp_audio_row .tp_audio_rowicon svg{width:100%;height:100%;display:block}" +
      // Expanders (Compressor / Equalizer)
      ".tp_audio_exphead{position:relative;display:flex;align-items:center;gap:8px;padding:3px 0 3px 2px;border-radius:6px}" +
      ".tp_audio_exptrigger{flex:1 1 auto;display:flex;align-items:center;gap:6px;min-width:0;background:none;border:0;padding:2px 0;margin:0;cursor:pointer;color:#cfd6df;font:inherit;font-weight:600;font-size:11.5px;text-align:left}" +
      ".tp_audio_exptrigger:hover{color:#fff}" +
      ".tp_audio_exptrigger:focus-visible{outline:2px solid " + ACC + ";outline-offset:2px;border-radius:4px}" +
      ".tp_audio_expicon{flex:0 0 auto;display:flex;width:15px;height:15px;color:#9aa4b2}" +
      ".tp_audio_expicon svg{width:100%;height:100%;display:block}" +
      ".tp_audio_exptrigger:hover .tp_audio_expicon{color:#e8eaed}" +
      ".tp_audio_expchev{flex:0 0 auto;width:6px;height:6px;border-right:2px solid #9aa4b2;border-bottom:2px solid #9aa4b2;transform:rotate(-45deg);transition:transform .18s}" +
      ".tp_audio_expander.open .tp_audio_expchev{transform:rotate(45deg)}" +
      ".tp_audio_expbody{padding:0 0 2px 2px}" +
      ".tp_audio_expbody[hidden]{display:none}" +
      // Keep the EQ name, chevron and switch as a normal-flow row above a
      // separate fader row. No transformed or absolute controls can cross it.
      "#tp_audio_menu .tp_audio_eqexpander.open>.tp_audio_exphead{box-sizing:border-box;min-height:32px;margin:0;padding:4px 0 6px 2px;background:#111318;border-bottom:1px solid rgba(255,255,255,.12)}" +
      "#tp_audio_menu .tp_audio_eqexpander.open>.tp_audio_expbody{padding:10px 0 2px 2px}" +
      "#tp_audio_menu .tp_audio_eqexpander.open .tp_audio_eqrow{margin:0 0 3px}" +
      ".tp_audio_expcaption{font-size:9.5px;text-transform:uppercase;letter-spacing:.05em;color:#8b93a1;margin:8px 0 2px}" +
      ".tp_audio_minibtn{flex:0 0 auto;padding:4px 10px;border:1px solid #333a44;border-radius:6px;background:#1a1e24;color:#e8eaed;font-size:11px;font-family:inherit;cursor:pointer;-webkit-user-select:none;user-select:none}" +
      ".tp_audio_minibtn:hover{border-color:" + ACC + "}" +
      ".tp_audio_minibtn.primary{background:#2a1a24;color:#fff}" +
      ".tp_audio_minibtn.danger{background:rgba(224,49,49,.25);color:#fff}" +
      ".tp_audio_minibtn.danger:hover{background:#e03131;border-color:#e03131}" +
      // Preset chips
      ".tp_audio_chips{display:flex;flex-wrap:wrap;gap:5px;margin:2px 0}" +
      ".tp_audio_chip{position:relative;display:inline-flex;align-items:center;padding:3px 10px;border:1px solid #333a44;border-radius:14px;font-size:11px;cursor:pointer;color:#cfd6df;background:#1a1e24;-webkit-user-select:none;user-select:none}" +
      ".tp_audio_chip:hover{border-color:#4a5462;color:#fff}" +
      ".tp_audio_chip.sel{border-color:" + ACC + ";background:#2a1a24;color:#fff}" +
      ".tp_audio_chip.own{padding-right:14px}" +
      ".tp_audio_chip .tp_audio_chipx{display:none;position:absolute;top:-5px;right:-4px;width:13px;height:13px;border-radius:50%;background:#3a3a3d;color:#e8eaed;font-size:9px;line-height:13px;text-align:center}" +
      ".tp_audio_chip:hover .tp_audio_chipx{display:block}" +
      ".tp_audio_chip .tp_audio_chipx:hover{background:#e03131}" +
      ".tp_audio_delrow{display:none;align-items:center;gap:6px;margin:6px 0 0}" +
      ".tp_audio_delrow.show{display:flex}" +
      ".tp_audio_deltext{flex:1;min-width:0;font-size:10.5px;color:#cfd6df;overflow-wrap:anywhere}" +
      // EQ follows the compressor's slider language: a clean rail, a centered
      // light thumb, and a separate, legible value at either end. Keep the
      // range horizontal internally and rotate its whole box into the column;
      // Chromium's vertical native range thumb is not centered consistently.
      ".tp_audio_eqrow{display:grid;grid-template-columns:repeat(9,minmax(0,1fr));align-items:stretch;gap:2px;margin:9px 0 3px}" +
      ".tp_audio_eqrow.bypassed{opacity:.76}" +
      ".tp_audio_band{box-sizing:border-box;display:flex;flex-direction:column;align-items:stretch;min-width:0;padding:0;border:0;background:transparent}" +
      ".tp_audio_bandval{box-sizing:border-box;display:flex;align-items:center;justify-content:center;flex:0 0 24px;width:100%;height:24px;margin:0 0 6px;color:#e8eaed;font-size:13px;font-weight:500;line-height:24px;font-variant-numeric:tabular-nums;white-space:nowrap;transition:color .12s}" +
      ".tp_audio_band:hover .tp_audio_bandval,.tp_audio_band:focus-within .tp_audio_bandval{color:#fff}" +
      ".tp_audio_bandtrack{position:relative;box-sizing:border-box;flex:0 0 84px;width:100%;height:84px;margin:0 auto}" +
      // The rail and its 0 dB tick belong to the track box, not to the range
      // input: whatever length the browser gives the input, the line can never
      // run through the value above it or the frequency below it.
      ".tp_audio_bandtrack::before{content:'';position:absolute;left:50%;top:3px;bottom:3px;width:4px;margin-left:-2px;border-radius:2px;background:rgba(255,255,255,.28);pointer-events:none}" +
      ".tp_audio_bandtrack::after{content:'';position:absolute;left:50%;top:50%;width:12px;height:1px;margin-left:-6px;background:rgba(255,255,255,.62);pointer-events:none}" +
      // width is pinned with !important: if the UA default wins instead, the rail
      // comes out ~130px long, overflows the 84px track box and lands straight on
      // the frequency captions (and the thumb at -12 covers them outright).
      "#tp_audio_menu .tp_audio_bandfader{-webkit-appearance:none!important;appearance:none!important;box-sizing:border-box;position:absolute;left:50%;top:50%;display:block;z-index:1;width:84px!important;height:18px!important;min-width:84px!important;max-width:84px!important;min-height:18px!important;margin:0;padding:0;border:0;outline-offset:2px;background:transparent!important;cursor:pointer;touch-action:none;opacity:1!important;transform:translate(-50%,-50%) rotate(-90deg);transform-origin:center center}" +
      "#tp_audio_menu .tp_audio_bandfader::-webkit-slider-runnable-track{-webkit-appearance:none;box-sizing:border-box;width:100%;height:4px;border:0;border-radius:2px;background:transparent;box-shadow:none}" +
      "#tp_audio_menu .tp_audio_bandfader::-webkit-slider-thumb{-webkit-appearance:none!important;appearance:none!important;box-sizing:border-box;width:12px;height:12px;margin-top:-4px;border:1px solid rgba(255,255,255,.65);border-radius:50%;background:#e8eaed;box-shadow:0 1px 2px rgba(0,0,0,.45)}" +
      "#tp_audio_menu .tp_audio_bandfader:hover::-webkit-slider-thumb{border-color:#fff;background:" + ACC_HI + "}" +
      "#tp_audio_menu .tp_audio_bandfader:focus-visible{outline:2px solid rgba(255,45,122,.65);outline-offset:2px;border-radius:4px}" +
      "#tp_audio_menu .tp_audio_bandfader:disabled{cursor:default}" +
      "#tp_audio_menu .tp_audio_bandfader::-moz-range-track{box-sizing:border-box;width:100%;height:4px;border:0;border-radius:2px;background:transparent}" +
      "#tp_audio_menu .tp_audio_bandfader::-moz-range-thumb{box-sizing:border-box;width:12px;height:12px;border:1px solid rgba(255,255,255,.65);border-radius:50%;background:#e8eaed;box-shadow:0 1px 2px rgba(0,0,0,.45)}" +
      "#tp_audio_menu .tp_audio_bandfader:hover::-moz-range-thumb{border-color:#fff;background:" + ACC_HI + "}" +
      // The fader rail ends flush with the track box, so the label needs more
      // than a token gap to read as a caption below the line, not a tick on it.
      ".tp_audio_bandfreq{box-sizing:border-box;display:flex;align-items:center;justify-content:center;flex:0 0 23px;width:100%;height:23px;margin-top:8px;color:#cfd6df;font-size:12px;font-weight:500;line-height:23px;font-variant-numeric:tabular-nums;white-space:nowrap}" +
      // Scope
      // Two labels, one narrow control: the buttons share the width and never
      // break a label across lines.
      ".tp_audio_seg{display:inline-flex;flex:1 1 auto;min-width:0;background:rgba(255,255,255,.07);border-radius:999px;padding:2px}" +
      ".tp_audio_segbtn{flex:1 1 0;min-width:0;background:transparent;border:0;border-radius:999px;padding:2px 6px;font:600 10px/1.4 inherit;font-family:inherit;color:#cfd6df;cursor:pointer;white-space:nowrap;text-align:center}" +
      ".tp_audio_segbtn:hover{background:rgba(255,255,255,.1);color:#fff}" +
      ".tp_audio_segbtn.sel{background:" + ACC + ";color:#fff}" +
      ".tp_audio_hint{margin:4px 0 0;font-size:10px;color:#8b93a1;line-height:1.35}" +
      // Save + footer
      ".tp_audio_text{flex:1;min-width:0;background:#1a1e24;border:1px solid #333a44;border-radius:6px;color:#e8eaed;padding:4px 8px;font-size:11px;font-family:inherit;outline:none;box-sizing:border-box}" +
      ".tp_audio_text:focus{border-color:" + ACC + "}" +
      ".tp_audio_note{margin:10px 0 0;font-size:10px;color:#8b93a1;line-height:1.35}" +
      // Tooltip + nudge
      "#tp_audio_tipbox{position:fixed;z-index:2147483600;display:none;pointer-events:none;max-width:240px;background:#0c0e12;border:1px solid #2b3038;color:#e8eaed;font:11px/1.35 Roboto,Arial,sans-serif;padding:5px 8px;border-radius:6px;box-shadow:0 4px 14px rgba(0,0,0,.5)}" +
      "#tp_audio_nudgehint{position:fixed;z-index:2147483600;display:none;background:#e03131;color:#fff;font:11px Roboto,Arial,sans-serif;padding:4px 8px;border-radius:6px;box-shadow:0 4px 14px rgba(0,0,0,.5);pointer-events:none;max-width:220px}" +
      "@keyframes tp_audio_nudge{0%{transform:rotate(0)}20%{transform:rotate(-9deg)}40%{transform:rotate(9deg)}60%{transform:rotate(-6deg)}80%{transform:rotate(4deg)}100%{transform:rotate(0)}}" +
      ".tp_audio_nudge{animation:tp_audio_nudge 620ms ease}" +
      ".tp_audio_nudge_ring{box-shadow:0 0 0 2px rgba(224,49,49,.9),0 0 10px rgba(224,49,49,.55);border-radius:9px}" +
      "@media (prefers-reduced-motion:reduce){.tp_audio_nudge{animation:none}.tp_audio_expchev,.tp_audio_meterfill,.tp_audio_metergr,.tp_audio_knob,.tp_audio_track{transition:none}}";
    var stEl = document.getElementById("ytsp-audio-css");
    if (stEl) {
      // A stylesheet with this id can be a leftover from an older build of the
      // extension in a tab that outlived a reload.  Point it at today's CSS
      // instead of letting the stale copy win for the life of the page —
      // an early return here is how a tab keeps rendering rules that no longer
      // exist in any file on disk.
      if (stEl.textContent !== css) stEl.textContent = css;
    } else {
      stEl = document.createElement("style");
      stEl.id = "ytsp-audio-css";
      stEl.textContent = css;
      (document.head || document.documentElement).appendChild(stEl);
    }
    // Fingerprint for the DevTools console: it proves which build is live.
    console.log("YouTube Side Panel: audio stylesheet " + css.length + " bytes");
  }

  // ── Glyphs (our own drawings) ──────────────────────────────────
  function shieldSvg(on, size) {
    var bars =
      '<rect x="7.9" y="10" width="1.6" height="4" rx="0.6"/><rect x="10.9" y="7.5" width="1.6" height="6.5" rx="0.6"/><rect x="13.9" y="9" width="1.6" height="5" rx="0.6"/>';
    var barsOff = on ? bars : bars.replace(/<rect /g, '<rect opacity="0.45" ');
    var strike = on
      ? ""
      : '<line x1="4.5" y1="4.5" x2="19.5" y2="19.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>';
    return (
      '<svg viewBox="0 0 24 24" width="' +
      size +
      '" height="' +
      size +
      '" fill="currentColor" aria-hidden="true"><path d="M12 2 20 5 V11 C20 16.7 16.5 20.5 12 22 C7.5 20.5 4 16.7 4 11 V5 Z" opacity="0.35"/>' +
      barsOff +
      strike +
      "</svg>"
    );
  }

  // A rising level, a folded channel, a compression knee, three faders: ours,
  // drawn for this build, sized to sit in a row label.
  function glyphBoost() {
    return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20V5"/><path d="M6 11l6-6 6 6"/><path d="M5 20h14"/></svg>';
  }

  function glyphMono() {
    return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none"/></svg>';
  }

  function glyphComp() {
    return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 20h3"/><path d="M6 20c3 0 3-14 6-14"/><path d="M12 6h4"/><path d="M16 6c2 0 2 5 5 5"/></svg>';
  }

  function glyphEq() {
    return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M6 4v16"/><path d="M12 4v16"/><path d="M18 4v16"/><circle cx="6" cy="9" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="15" r="1.7" fill="currentColor" stroke="none"/><circle cx="18" cy="7" r="1.7" fill="currentColor" stroke="none"/></svg>';
  }

  // ── Accessibility ──────────────────────────────────────────────
  function fallbackAcc(elx, label, onActivate) {
    elx.setAttribute("role", "button");
    elx.setAttribute("tabindex", "0");
    if (label) elx.setAttribute("aria-label", label);
    elx.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
        e.preventDefault();
        e.stopPropagation();
        onActivate(e);
      }
    });
    elx.addEventListener("mousedown", function (e) {
      e.preventDefault();
    });
  }

  function acc(elx, label, onActivate) {
    try {
      if (hooks && typeof hooks.makeControlAccessible === "function") {
        hooks.makeControlAccessible(elx, label, onActivate);
        return;
      }
    } catch (_) {}
    fallbackAcc(elx, label, onActivate);
  }

  const KEY_ENTER = "Enter";
  const KEY_SPACE = " ";

  // ── Player button ──────────────────────────────────────────────
  function buildButton() {
    if (btn) return;
    // The stylesheet belongs to the button, not to the menu.  It used to be
    // injected by buildMenu(), which only runs after the first hover — until
    // then the unstyled div stretched to the top of YouTube's control row and
    // the shield sat visibly high, snapping into place mid-hover.  Style it
    // before it is inserted so it is centered from its first frame.
    injectCss();
    btn = el("div", "tp_audio_btn");
    btn.id = "tp_audio_btn";
    acc(btn, t("enable"), onBtnActivate);
    btn.addEventListener("click", onBtnActivate);
    btn.addEventListener("mouseenter", function () {
      clearTimeout(leaveT);
      clearTimeout(hoverT);
      hoverT = setTimeout(openMenu, 300);
    });
    btn.addEventListener("mouseleave", function () {
      clearTimeout(hoverT);
      clearTimeout(leaveT);
      leaveT = setTimeout(closeMenu, 700);
    });
    renderButton();
  }

  function onBtnActivate() {
    toggleDefender(!I().on);
  }

  // Turning ON is the one thing the entitlement seam guards; turning off is
  // always allowed.
  function toggleDefender(on) {
    clearNudge();
    if (on && !sub()) {
      subDialog();
      return;
    }
    setEff({ on: !!on });
    if (on) syncEngine();
  }

  function renderButton() {
    if (!btn) return;
    var on = I().on;
    btn.classList.toggle("on", on);
    setSvg(btn, shieldSvg(on, 24));
    var label = on ? t("disable") : t("enable");
    var done = false;
    try {
      if (hooks && typeof hooks.createTooltip === "function") done = !!hooks.createTooltip(btn, label);
    } catch (_) {}
    if (!done) btn.setAttribute("title", label);
    btn.setAttribute("aria-label", label);
  }

  // ── Tooltip system (one shared box) ────────────────────────────
  function bindTipSystem() {
    document.addEventListener(
      "mouseover",
      function (e) {
        var tgt = e.target && e.target.closest ? e.target.closest("[data-au-tip]") : null;
        if (!tgt) return;
        if (tipT) clearTimeout(tipT);
        tipT = setTimeout(function () {
          showTip(tgt);
        }, 350);
      },
      true
    );
    document.addEventListener(
      "mouseout",
      function (e) {
        var tgt = e.target && e.target.closest ? e.target.closest("[data-au-tip]") : null;
        if (!tgt) return;
        if (tipT) clearTimeout(tipT);
        hideTip();
      },
      true
    );
  }

  function ensureTip() {
    if (tip) return tip;
    tip = el("div");
    tip.id = "tp_audio_tipbox";
    document.documentElement.appendChild(tip);
    return tip;
  }

  function showTip(tgt) {
    var key = tgt.getAttribute("data-au-tip");
    if (!key) return;
    var box = ensureTip();
    box.textContent = t(key);
    box.style.display = "block";
    var r = tgt.getBoundingClientRect();
    var w = box.offsetWidth;
    var x = clamp(r.left + r.width / 2 - w / 2, 8, innerWidth - w - 8);
    var y = r.top - box.offsetHeight - 8;
    if (y < 8) y = r.bottom + 8;
    box.style.left = x + "px";
    box.style.top = y + "px";
  }

  function hideTip() {
    if (tip) tip.style.display = "none";
  }

  // ── Menu widgets ───────────────────────────────────────────────
  function switchEl(tipKey) {
    var wrap = el("label", "tp_audio_switch");
    if (tipKey) wrap.setAttribute("data-au-tip", tipKey);
    var input = document.createElement("input");
    input.type = "checkbox";
    var track = el("span", "tp_audio_track");
    var knob = el("span", "tp_audio_knob");
    wrap.appendChild(input);
    wrap.appendChild(track);
    wrap.appendChild(knob);
    return { wrap: wrap, input: input, track: track };
  }

  function iconLabel(text, tipKey, glyph) {
    var lab = el("span", "tp_audio_lab");
    if (tipKey) lab.setAttribute("data-au-tip", tipKey);
    if (glyph) {
      var ic = el("span", "tp_audio_rowicon");
      setSvg(ic, glyph);
      lab.appendChild(ic);
    }
    lab.appendChild(document.createTextNode(text));
    return lab;
  }

  function sliderRow(labelText, tipKey, min, max, step, glyph) {
    var row = el("div", "tp_audio_row");
    var lab = labelText ? iconLabel(labelText, tipKey, glyph) : null;
    var range = document.createElement("input");
    range.type = "range";
    range.min = String(min);
    range.max = String(max);
    range.step = String(step);
    var val = el("span", "tp_audio_val");
    if (lab) row.appendChild(lab);
    row.appendChild(range);
    row.appendChild(val);
    return { row: row, range: range, val: val };
  }

  /** Ends a slider's pink fill at the middle of its 16px thumb. */
  function paintRange(range) {
    var min = Number(range.min);
    var part = (Number(range.value) - min) / (Number(range.max) - min || 1);
    range.style.setProperty(
      "--tp-fill",
      "calc(8px + (100% - 16px) * " + part.toFixed(4) + ")"
    );
  }

  /** Setting .value from code fires no event, so every refresh repaints. */
  function paintRanges() {
    if (!menu) return;
    var ranges = menu.querySelectorAll(".tp_audio_row input[type=range]");
    for (var i = 0; i < ranges.length; i++) paintRange(ranges[i]);
  }

  function miniBtn(text, cls) {
    var b = el("button", "tp_audio_minibtn" + (cls ? " " + cls : ""), text);
    b.type = "button";
    return b;
  }

  // A collapsible stage: body hidden until the label is clicked, and an
  // optional switch on the head row (pass no switchTip for a plain stage, such
  // as Presets, which has nothing to turn on). Opening one changes nothing but
  // the body appearing under its own label: the head never moves. Returns the
  // pieces the render pass needs.
  function expander(labelText, tipKey, glyph, switchTip, onSwitch, onOpen, openByDefault) {
    var sec = el("div", "tp_audio_section tp_audio_expander");
    var head = el("div", "tp_audio_exphead");
    var trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "tp_audio_exptrigger";
    trigger.setAttribute("aria-expanded", "false");
    if (tipKey) trigger.setAttribute("data-au-tip", tipKey);
    if (glyph) {
      var ic = el("span", "tp_audio_expicon");
      setSvg(ic, glyph);
      trigger.appendChild(ic);
    }
    trigger.appendChild(el("span", null, labelText));
    trigger.appendChild(el("span", "tp_audio_expchev"));
    var body = el("div", "tp_audio_expbody");
    body.hidden = true;
    var id = "tp_audio_exp_" + ++expander.seq;
    body.id = id;
    trigger.setAttribute("aria-controls", id);
    var sw = switchTip ? switchEl(switchTip) : null;
    if (sw && onSwitch) {
      sw.input.addEventListener("change", function () {
        onSwitch(sw.input.checked);
      });
    }
    head.appendChild(trigger);
    if (sw) head.appendChild(sw.wrap);
    sec.appendChild(head);
    sec.appendChild(body);

    var open = !!openByDefault;
    body.hidden = !open;
    sec.classList.toggle("open", open);
    trigger.setAttribute("aria-expanded", open ? "true" : "false");
    var setOpen = function (next) {
      open = !!next;
      body.hidden = !open;
      trigger.setAttribute("aria-expanded", open ? "true" : "false");
      sec.classList.toggle("open", open);
      if (open && onOpen) onOpen();
      // Only the panel's height follows the new body: it grows from the edge it
      // already rests on. Nothing scrolls and no row is moved somewhere else —
      // a stage that jumped its own label up the menu looked like a glitch, not
      // like help.
      placeMenu();
    };
    trigger.addEventListener("click", function (e) {
      e.stopPropagation();
      e.preventDefault();
      setOpen(!open);
    });
    return {
      section: sec, head: head, trigger: trigger, body: body,
      switchEl: sw ? sw.wrap : null, switchInput: sw ? sw.input : null, setOpen: setOpen,
    };
  }
  expander.seq = 0;

  // ── Menu build ─────────────────────────────────────────────────
  function buildMenu() {
    if (menu) return;
    injectCss();
    refs = {};
    menu = el("div", "tp_audio_menu");
    menu.id = "tp_audio_menu";

    // 1. Title: our shield + name + the master switch
    var titleRow = el("div", "tp_audio_titlerow");
    var tshield = el("span", "tp_audio_tshield");
    setSvg(tshield, shieldSvg(true, 22));
    var ttext = el("span", "tp_audio_title", t("title"));
    var master = switchEl("tipMaster");
    refs.master = master.input;
    refs.masterWrap = master.wrap;
    master.input.addEventListener("change", function () {
      toggleDefender(master.input.checked);
    });
    titleRow.appendChild(tshield);
    titleRow.appendChild(ttext);
    titleRow.appendChild(master.wrap);
    menu.appendChild(titleRow);

    // 2. Meter
    var meterWrap = el("div", "tp_audio_meterwrap");
    meterWrap.setAttribute("data-au-tip", "tipMeter");
    var bar = el("div", "tp_audio_meter");
    refs.fill = el("div", "tp_audio_meterfill");
    refs.gr = el("div", "tp_audio_metergr");
    bar.appendChild(refs.fill);
    bar.appendChild(refs.gr);
    var legend = el("div", "tp_audio_legend");
    legend.appendChild(el("span", null, t("meterOutput")));
    refs.meterText = el("span", "tp_audio_loudo", "");
    legend.appendChild(refs.meterText);
    meterWrap.appendChild(bar);
    meterWrap.appendChild(legend);
    menu.appendChild(meterWrap);

    // 3. Status line (collisions, a click needed, nothing when all is well)
    refs.status = el("div", "tp_audio_status");
    menu.appendChild(refs.status);

    // 4. Boost — output gain on top of the preset
    var boostSec = el("div", "tp_audio_section plain");
    var boostRow = sliderRow(t("boost"), "tipBoost", BOOST_MIN, BOOST_MAX, 0.05, glyphBoost());
    refs.boost = boostRow.range;
    refs.boostVal = boostRow.val;
    boostRow.range.addEventListener("input", function () {
      setEff({ boost: num(boostRow.range.value, BOOST_MIN, BOOST_MAX, 1) });
      nudgeIfOff();
    });
    boostSec.appendChild(boostRow.row);
    menu.appendChild(boostSec);

    // 5. Mono
    var monoSec = el("div", "tp_audio_section tight");
    var monoRow = el("div", "tp_audio_row tight");
    monoRow.appendChild(iconLabel(t("mono"), "tipMono", glyphMono()));
    var monoSw = switchEl("tipMono");
    refs.mono = monoSw.input;
    monoSw.input.addEventListener("change", function () {
      setEff({ mono: monoSw.input.checked });
      nudgeIfOff();
    });
    monoRow.appendChild(monoSw.wrap);
    monoSec.appendChild(monoRow);
    menu.appendChild(monoSec);

    // 6. Presets — a stage you can fold away, holding the chips plus a confirm
    // row for deleting one of your own. It starts open, being what
    // most people come for; the Compressor and Equalizer below start folded.
    var pres = expander(t("presets"), "tipPresets", null, null, null, null, true);
    var presSec = pres.section;
    refs.pres = pres;
    refs.chips = el("div", "tp_audio_chips");
    pres.body.appendChild(refs.chips);
    refs.delRow = el("div", "tp_audio_delrow");
    refs.delText = el("span", "tp_audio_deltext", "");
    refs.delBtn = miniBtn(t("del"), "danger");
    refs.delCancel = miniBtn(t("cancel"));
    refs.delBtn.addEventListener("click", confirmDelete);
    refs.delCancel.addEventListener("click", function () {
      cancelDelete();
    });
    refs.delRow.appendChild(refs.delText);
    refs.delRow.appendChild(refs.delBtn);
    refs.delRow.appendChild(refs.delCancel);
    pres.body.appendChild(refs.delRow);
    menu.appendChild(presSec);

    // 7. Applies to — the same setup everywhere, or this channel's own
    var scopeSec = el("div", "tp_audio_section");
    var scopeRow = el("div", "tp_audio_row");
    scopeRow.appendChild(el("span", "tp_audio_lab", t("applies")));
    var seg = el("div", "tp_audio_seg");
    refs.segAll = el("button", "tp_audio_segbtn", t("allChannels"));
    refs.segAll.type = "button";
    refs.segAll.setAttribute("data-au-tip", "tipScopeAll");
    refs.segChan = el("button", "tp_audio_segbtn", t("thisChannel"));
    refs.segChan.type = "button";
    refs.segChan.setAttribute("data-au-tip", "tipScopeChannel");
    refs.segAll.addEventListener("click", function () {
      useChannel(false);
    });
    refs.segChan.addEventListener("click", function () {
      useChannel(true);
    });
    seg.appendChild(refs.segAll);
    seg.appendChild(refs.segChan);
    scopeRow.appendChild(seg);
    scopeSec.appendChild(scopeRow);
    refs.scopeHint = el("div", "tp_audio_hint", t("scopeHintAll"));
    scopeSec.appendChild(refs.scopeHint);
    refs.scopeSec = scopeSec;
    menu.appendChild(scopeSec);

    // 8. Compressor — Strength, then the preset's own numbers
    var comp = expander(
      t("compressor"),
      "tipComp",
      glyphComp(),
      "tipComp",
      function (on) {
        var adv = Object.assign({}, I().adv || {});
        adv.comp = !!on;
        setEff({ adv: adv });
        nudgeIfOff();
      },
      function () {
        refreshComp();
      },
      false
    );
    refs.comp = comp;
    var strRow = sliderRow(t("strength"), "tipStrength", 0, 100, 1, null);
    refs.strength = strRow.range;
    refs.strengthVal = strRow.val;
    refs.strengthRow = strRow.row;
    strRow.range.addEventListener("input", function () {
      // Moving Strength hands the section back to the preset: an Advanced
      // override is a different way of saying the same thing, and letting both
      // stand would make this slider look broken.
      setEff({ strength: num(strRow.range.value, 0, 100, 50), adv: null });
      nudgeIfOff();
    });
    comp.body.appendChild(strRow.row);
    comp.body.appendChild(el("div", "tp_audio_expcaption", t("advanced")));
    refs.adv = [];
    var advDefs = [
      { key: "thr", label: "threshold", tip: "tipThr", min: -60, max: 0, step: 1, fmt: fmtDb, get: function (c) { return c.lev.thr; }, lev: true },
      { key: "ratio", label: "ratio", tip: "tipRatio", min: 1, max: 20, step: 0.5, fmt: fmtRatio, get: function (c) { return c.lev.ratio; }, lev: true },
      { key: "att", label: "attack", tip: "tipAttack", min: 0, max: 0.2, step: 0.001, fmt: fmtMs, get: function (c) { return c.lev.att; }, lev: true },
      { key: "rel", label: "release", tip: "tipRelease", min: 0.01, max: 1, step: 0.01, fmt: fmtMs, get: function (c) { return c.lev.rel; }, lev: true },
      { key: "limThr", label: "limiterThreshold", tip: "tipLim", min: -30, max: 0, step: 1, fmt: fmtDb, get: function (c) { return c.lim.thr; }, lev: false },
    ];
    advDefs.forEach(function (def) {
      var row = el("div", "tp_audio_row");
      row.setAttribute("data-au-tip", def.tip);
      var lab = el("span", "tp_audio_lab sm", t(def.label));
      var range = document.createElement("input");
      range.type = "range";
      range.min = String(def.min);
      range.max = String(def.max);
      range.step = String(def.step);
      var val = el("span", "tp_audio_val sm");
      range.addEventListener("input", function () {
        var adv = Object.assign({}, I().adv || {});
        adv[def.key] = num(range.value, def.min, def.max, def.min);
        setEff({ adv: adv });
        nudgeIfOff();
      });
      row.appendChild(lab);
      row.appendChild(range);
      row.appendChild(val);
      comp.body.appendChild(row);
      refs.adv.push({ row: row, range: range, val: val, fmt: def.fmt, get: def.get, lev: def.lev });
    });
    var resetRow = el("div", "tp_audio_row");
    refs.reset = miniBtn(t("reset"));
    refs.reset.setAttribute("data-au-tip", "tipReset");
    refs.reset.addEventListener("click", function () {
      setEff({ adv: null });
      nudgeIfOff();
    });
    resetRow.appendChild(refs.reset);
    comp.body.appendChild(resetRow);
    // Our own two rows, kept from this build: the leveler the reference leaves
    // to the preset is switchable here, and its target is visible.
    var loudRow = el("div", "tp_audio_row");
    loudRow.appendChild(iconLabel(t("loudness"), "tipLoudness", null));
    var loudSw = switchEl("tipLoudness");
    refs.loud = loudSw.input;
    loudRow.appendChild(loudSw.wrap);
    comp.body.appendChild(loudRow);
    loudSw.input.addEventListener("change", function () {
      var agc = Object.assign({}, currentAgc(), { on: loudSw.input.checked });
      setEff({ agc: { on: agc.on, target: agc.target } });
      nudgeIfOff();
    });
    var loudTarget = sliderRow(t("loudnessTarget"), "tipLoudnessTarget", -24, -12, 0.5, null);
    refs.loudTarget = loudTarget.range;
    refs.loudTargetVal = loudTarget.val;
    refs.loudTargetRow = loudTarget.row;
    loudTarget.range.addEventListener("input", function () {
      var agc = currentAgc();
      setEff({ agc: { on: agc.on, target: num(loudTarget.range.value, -24, -12, -18) } });
      nudgeIfOff();
    });
    comp.body.appendChild(loudTarget.row);
    menu.appendChild(comp.section);

    // 9. Name and save, built here and placed last (see 12. below).
    var saveSec = el("div", "tp_audio_section");
    var saveRow = el("div", "tp_audio_row");
    saveRow.setAttribute("data-au-tip", "tipSaveHint");
    refs.saveName = document.createElement("input");
    refs.saveName.type = "text";
    refs.saveName.className = "tp_audio_text";
    refs.saveName.maxLength = 24;
    refs.saveName.placeholder = t("presetNamePh");
    refs.saveName.addEventListener("keydown", function (e) {
      e.stopPropagation();
      if (e.key === KEY_ENTER) savePreset();
    });
    refs.saveBtn = miniBtn(t("save"));
    refs.saveBtn.setAttribute("data-au-tip", "tipSave");
    refs.saveBtn.addEventListener("click", savePreset);
    saveRow.appendChild(refs.saveName);
    saveRow.appendChild(refs.saveBtn);
    saveSec.appendChild(saveRow);

    // 10. Equalizer — nine faders, one column per band
    var eq = expander(
      t("equalizer"),
      "tipEq",
      glyphEq(),
      "tipEq",
      function (on) {
        if (on && !sub()) {
          eq.switchInput.checked = false;
          subDialog();
          return;
        }
        var cur = currentEq();
        setEff({ eq: { on: !!on, bands: cur.bands } });
        nudgeIfOff();
      },
      function () {
        refreshEq();
      },
      false
    );
    refs.eq = eq;
    eq.section.classList.add("tp_audio_eqexpander");
    refs.eqRow = el("div", "tp_audio_eqrow");
    refs.eqBands = [];
    for (var bi = 0; bi < 9; bi++) {
      (function (idx) {
        var band = el("div", "tp_audio_band");
        var vEl = el("span", "tp_audio_bandval", fmtEqNum(0));
        var f = document.createElement("input");
        f.type = "range";
        f.min = "-12";
        f.max = "12";
        f.step = "1";
        f.value = "0";
        f.className = "tp_audio_bandfader";
        // Pin the size here as well as in the stylesheet: the rail has to be
        // exactly as long as the 84px track box, and an inline !important
        // survives whatever else has already claimed input[type=range] on the
        // page.  Left to the browser default the rail comes out ~129px, runs
        // straight through the frequency captions and drops the thumb on them
        // at -12.
        f.style.setProperty("width", "84px", "important");
        f.style.setProperty("height", "18px", "important");
        f.setAttribute("aria-label", BAND_LABELS[idx] + " Hz");
        f.addEventListener("input", function () {
          if (!sub()) {
            subDialog();
            return;
          }
          var cur = currentEq();
          var bands = cur.bands.slice();
          var gain = clamp(num(f.value, -12, 12, 0), -12, 12);
          bands[idx] = gain;
          setEff({ eq: { on: true, bands: bands } });
          nudgeIfOff();
        });
        f.addEventListener("click", function (e) {
          e.stopPropagation();
        });
        band.appendChild(vEl);
        var trackWrap = el("div", "tp_audio_bandtrack");
        trackWrap.appendChild(f);
        band.appendChild(trackWrap);
        band.appendChild(el("span", "tp_audio_bandfreq", BAND_LABELS[idx]));
        refs.eqRow.appendChild(band);
        refs.eqBands.push({ slider: f, val: vEl, band: band });
      })(bi);
    }
    eq.body.appendChild(refs.eqRow);
    menu.appendChild(eq.section);

    // 11. Closing note, then 12: the name box and Save, as the last row of the
    // menu. That is where you end up once the sound is settled — and with the
    // panel growing upwards from the player button, the Equalizer opening above
    // it cannot land on top of it.
    menu.appendChild(el("div", "tp_audio_note", t("note")));
    menu.appendChild(saveSec);

    // Capture phase: a slider's own handler may stop the event.
    menu.addEventListener("input", paintRanges, true);
    menu.addEventListener("mouseenter", function () {
      clearTimeout(leaveT);
      clearTimeout(hoverT);
    });
    menu.addEventListener("mouseleave", function () {
      clearTimeout(hoverT);
      clearTimeout(leaveT);
      leaveT = setTimeout(closeMenu, 700);
    });

    getMenuHost().appendChild(menu);
  }

  function getMenuHost() {
    // Inside fullscreen the menu must live inside the fullscreen element to
    // render above the player (the top layer only holds that subtree).
    var fs = document.fullscreenElement;
    if (fs && btn && fs.contains(btn)) return fs;
    return document.documentElement;
  }

  // ── Scope ──────────────────────────────────────────────────────
  function useChannel(on) {
    if (!channelName()) return;
    if (on && !sub()) {
      subDialog();
      return;
    }
    var o = O();
    if (!on) {
      if (o && o.use !== false) {
        o.use = false;
        persist();
        renderAll();
        syncEngine();
      }
      return;
    }
    var cur = I();
    S.perChannel[channelKey()] = {
      on: cur.on,
      preset: cur.preset,
      boost: cur.boost,
      strength: cur.strength,
      mono: cur.mono,
      eq: cur.eq,
      agc: cur.agc,
      adv: cur.adv,
      use: true,
      ts: Date.now(),
    };
    trimChannels();
    persist();
    renderAll();
    syncEngine();
  }

  // ── Presets: pick, save, delete ────────────────────────────────
  function selectPreset(id) {
    var d = resolvePreset(id);
    var own = !!(S.customs && S.customs[id]);
    var patch = { preset: id, adv: null, eq: null, agc: null };
    // A preset arrives with its own Boost and strength: the Boost preset is
    // the one that brings extra level, and everything else starts neutral.
    patch.boost = own
      ? clamp(num(d.boost, BOOST_MIN, BOOST_MAX, 1), BOOST_MIN, BOOST_MAX)
      : clamp(num(d.defaultBoost, BOOST_MIN, BOOST_MAX, 1), BOOST_MIN, BOOST_MAX);
    patch.strength = own ? num(d.strength, 0, 100, 50) : 50;
    setEff(patch);
    nudgeIfOff();
  }

  function savePreset() {
    if (!sub()) {
      subDialog();
      return;
    }
    if (!refs || !refs.saveName) return;
    var name = String(refs.saveName.value || "").trim().slice(0, 24);
    if (!name || PRESETS[name]) return;
    if (!S.customs[name] && Object.keys(S.customs).length >= MAX_CUSTOMS) return;
    S.customs[name] = bakeCustom(name);
    trimCustoms();
    refs.saveName.value = "";
    cancelDelete();
    setEff({ preset: name, adv: null, eq: null, agc: null, strength: 50 });
    // Show the chip that was just added, even if the list was folded away.
    if (refs && refs.pres) refs.pres.setOpen(true);
    toast(t("presetSaved"));
  }

  function askDelete(name) {
    if (!refs || !refs.delRow) return;
    pendingDelete = name;
    refs.delText.textContent = t("deleteConfirm", { name: name });
    refs.delRow.classList.add("show");
  }

  function cancelDelete() {
    pendingDelete = null;
    if (refs && refs.delRow) refs.delRow.classList.remove("show");
  }

  function confirmDelete() {
    var name = pendingDelete;
    cancelDelete();
    if (!name || !S.customs[name]) return;
    delete S.customs[name];
    trimCustoms();
    var patch = null;
    if (I().preset === name) patch = { preset: "leveler", adv: null, eq: null, agc: null, strength: 50, boost: 1 };
    Object.keys(S.perChannel).forEach(function (k) {
      if (S.perChannel[k].preset === name) S.perChannel[k].preset = "leveler";
    });
    if (patch) setEff(patch);
    else {
      persist();
      renderAll();
      syncEngine();
    }
  }

  function chipEl(id, custom) {
    var eff = I();
    var chip = el("button", "tp_audio_chip" + (eff.preset === id ? " sel" : "") + (custom ? " own" : ""));
    chip.type = "button";
    chip.textContent = presetLabel(id);
    var tip = custom ? "tipSave" : presetTip(id);
    if (tip) chip.setAttribute("data-au-tip", tip);
    chip.addEventListener("click", function (e) {
      e.stopPropagation();
      e.preventDefault();
      cancelDelete();
      if (custom && !sub()) {
        subDialog();
        return;
      }
      selectPreset(id);
    });
    if (custom) {
      var x = el("span", "tp_audio_chipx", "×");
      x.setAttribute("aria-hidden", "true");
      x.addEventListener("click", function (e) {
        // The × only opens the confirm row; Delete is a second, deliberate click.
        e.stopPropagation();
        e.preventDefault();
        askDelete(id);
      });
      chip.appendChild(x);
    }
    return chip;
  }

  function refreshChips() {
    if (!refs || !refs.chips) return;
    var cont = refs.chips;
    cont.textContent = "";
    PRESET_ORDER.forEach(function (id) {
      cont.appendChild(chipEl(id, false));
    });
    Object.keys(S.customs || {}).forEach(function (name) {
      cont.appendChild(chipEl(name, true));
    });
  }

  // ── Rendering ──────────────────────────────────────────────────
  function updateMeterUI() {
    if (!refs || !refs.fill || !menuOpen()) return;
    var on = I().on;
    var pct = 0;
    var grPct = 0;
    if (on && meter && meter.rms > 0) {
      var db = 20 * Math.log10(meter.rms);
      pct = clamp(((db + 60) / 60) * 100, 0, 100);
    }
    // The overlay is scaled to 40 dB of reduction so the first few dB — the
    // ones you can hear — stay visible, and reaches a quarter of the bar.
    if (on && meter && meter.gr < 0) {
      grPct = 0.25 * clamp(-meter.gr / 40, 0, 1) * 100;
    }
    refs.fill.style.width = pct + "%";
    refs.gr.style.width = grPct + "%";
    var txt = "";
    if (on && meter && meter.lufs > -80) txt = "\u2248 " + Math.round(meter.lufs) + " LUFS";
    if (on && meter && meter.gr < -0.5) {
      txt += (txt ? " \u00b7 " : "") + t("limiting") + " " + Math.round(-meter.gr) + " dB";
    }
    refs.meterText.textContent = txt;
  }

  function updateStatus() {
    if (!refs || !refs.status) return;
    var msg = "";
    var warn = false;
    if (eng && eng.err === "collision") {
      msg = t("statusCollision");
      warn = true;
    } else if (eng && eng.err === "taint") {
      msg = t("statusTaint");
      warn = true;
    } else if (I().on && eng && eng.ctxState === "suspended") {
      msg = t("statusClick");
    }
    refs.status.textContent = msg;
    refs.status.classList.toggle("warn", warn);
  }

  function refreshComp() {
    if (!refs || !refs.comp) return;
    var eff = I();
    var c = computeComp(eff);
    var on = compOn(eff);
    refs.comp.switchInput.checked = on;
    refs.strength.disabled = !on;
    refs.strengthRow.classList.toggle("disabled", !on);
    refs.strength.value = String(eff.strength);
    refs.strengthVal.textContent = fmtPct(eff.strength);
    refs.adv.forEach(function (row) {
      var off = !on || (row.lev && !c.lev.on);
      row.range.disabled = off;
      row.row.classList.toggle("disabled", off);
      var v = row.get(c);
      row.range.value = String(v);
      row.val.textContent = row.fmt(v);
    });
    var agc = currentAgc(eff);
    refs.loud.checked = agc.on;
    refs.loudTarget.disabled = !agc.on;
    refs.loudTargetRow.classList.toggle("disabled", !agc.on);
    refs.loudTarget.value = String(agc.target);
    refs.loudTargetVal.textContent = agc.target.toFixed(1) + " LUFS";
    paintRanges();
  }

  function refreshEq() {
    if (!refs || !refs.eqBands) return;
    var eq = currentEq();
    refs.eq.switchInput.checked = eq.on;
    for (var i = 0; i < 9; i++) {
      var v = eq.bands[i] || 0;
      var b = refs.eqBands[i];
      b.slider.value = String(v);
      // Keep the bands live even in bypass: the first adjustment turns the EQ
      // on (see the input handler), so disabling them here made the feature
      // impossible to wake up except by reaching the switch first.
      b.slider.disabled = false;
      b.val.textContent = fmtEqNum(v);
      b.band.classList.toggle("moved", v !== 0);
      b.band.classList.toggle("cut", v < 0);
    }
    refs.eqRow.classList.toggle("bypassed", !eq.on);
  }

  function refreshScope() {
    if (!refs || !refs.scopeSec) return;
    var name = channelName();
    refs.scopeSec.style.display = name ? "" : "none";
    var h = H();
    refs.segAll.classList.toggle("sel", h === "all");
    refs.segChan.classList.toggle("sel", h === "channel");
    var o = O();
    refs.scopeHint.textContent =
      h === "channel" && name
        ? t("scopeHintChannel", { name: name })
        : o && o.use === false
          ? t("scopeHintDormant")
          : t("scopeHintAll");
  }

  function renderAll() {
    renderButton();
    if (!menu || !refs) return;
    var eff = I();
    refs.master.checked = eff.on;
    refs.boost.value = String(eff.boost);
    refs.boostVal.textContent = fmtBoost(eff.boost);
    refs.mono.checked = eff.mono;
    updateMeterUI();
    updateStatus();
    refreshChips();
    refreshScope();
    refreshComp();
    refreshEq();
    paintRanges();
  }

  // ── Menu open/close, placement, nudge ──────────────────────────
  // The menu stands on the player button: its bottom edge sits just above it
  // and its top rises into the space that is free. So a stage opening makes the
  // panel taller, never somewhere else — the edge it rests on does not move,
  // and the rows inside stay in the order they are read in. Only a panel with
  // more content than the window has room for pins its top and scrolls.
  function placeMenu() {
    if (!menu || !btn || !menuOpen()) return;
    var r = btn.getBoundingClientRect();
    var mw = menu.offsetWidth || 280;
    menu.style.maxHeight = "";
    var mh = menu.offsetHeight || 200;
    var y = r.top - mh - 10;
    if (y < 8) y = Math.min(r.bottom + 10, innerHeight - mh - 8);
    if (y < 8) y = 8;
    var x = clamp(r.left + r.width / 2 - mw / 2, 8, innerWidth - mw - 8);
    menu.style.maxHeight = Math.max(120, innerHeight - y - 8) + "px";
    menu.style.left = x + "px";
    menu.style.top = y + "px";
  }

  function openMenu() {
    if (!menu) buildMenu();
    if (!menu) return;
    var host = getMenuHost();
    if (menu.parentNode !== host) host.appendChild(menu);
    menu.style.display = "block";
    renderAll();
    placeMenu();
    send({ cmd: "ping" });
    syncEngine();
  }

  function closeMenu() {
    if (!menu) return;
    menu.style.display = "none";
    hideTip();
    clearNudge();
    send({ cmd: "meter", on: false });
  }

  function clearNudge() {
    if (hintT) clearTimeout(hintT);
    hintT = 0;
    if (refs && refs.masterWrap) {
      refs.masterWrap.classList.remove("tp_audio_nudge");
      refs.masterWrap.classList.remove("tp_audio_nudge_ring");
    }
    var hint = document.getElementById("tp_audio_nudgehint");
    if (hint) hint.style.display = "none";
  }

  // Tweaking the menu while the Defender is off shakes the master switch,
  // once at a time: the settings are being changed but nothing is listening.
  function nudgeIfOff() {
    if (I().on) return;
    var now = Date.now();
    if (now - nudgeLast < NUDGE_MS - 500) return;
    nudgeLast = now;
    clearNudge();
    var reduced = false;
    try {
      reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch (_) {}
    var track = refs && refs.masterWrap;
    if (track && !reduced) {
      track.classList.remove("tp_audio_nudge");
      void track.offsetWidth;
      track.classList.add("tp_audio_nudge");
      setTimeout(function () {
        if (refs && refs.masterWrap) refs.masterWrap.classList.remove("tp_audio_nudge");
      }, 660);
    }
    if (track) track.classList.add("tp_audio_nudge_ring");
    setTimeout(function () {
      if (refs && refs.masterWrap) refs.masterWrap.classList.remove("tp_audio_nudge_ring");
    }, 3000);
    var hint = document.getElementById("tp_audio_nudgehint");
    if (!hint) {
      hint = el("div");
      hint.id = "tp_audio_nudgehint";
      hint.textContent = t("nudge");
      document.documentElement.appendChild(hint);
    }
    hint.textContent = t("nudge");
    var r = track ? track.getBoundingClientRect() : null;
    if (r) {
      hint.style.display = "block";
      hint.style.left = clamp(r.left + r.width / 2 - 90, 8, innerWidth - 190) + "px";
      hint.style.top = Math.max(8, r.top - 34) + "px";
    }
    hintT = setTimeout(function () {
      hintT = 0;
      hint.style.display = "none";
      if (refs && refs.masterWrap) refs.masterWrap.classList.remove("tp_audio_nudge_ring");
    }, 3000);
  }

  function onOutside(e) {
    if (!menuOpen()) return;
    if (menu.contains(e.target) || (btn && btn.contains(e.target))) return;
    closeMenu();
  }

  function onKey(e) {
    if (e.key !== "Escape") return;
    if (pendingDelete) {
      cancelDelete();
      return;
    }
    if (menuOpen()) closeMenu();
  }

  function onFullscreenChange() {
    if (!menuOpen()) return;
    var host = getMenuHost();
    if (menu.parentNode !== host) host.appendChild(menu);
    placeMenu();
  }

  function subDialog() {
    try {
      if (hooks && typeof hooks.showSubDialog === "function") hooks.showSubDialog();
    } catch (_) {}
  }

  function toast(msg) {
    try {
      if (hooks && typeof hooks.subToast === "function") hooks.subToast(msg);
    } catch (_) {}
  }

  // ── Core bindings ──────────────────────────────────────────────
  function bindCore() {
    window.addEventListener(EVT, onEngineEvt);
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    window.addEventListener("resize", function () {
      if (menuOpen()) placeMenu();
    });
    window.addEventListener(
      "scroll",
      function () {
        if (menuOpen()) placeMenu();
      },
      true
    );
    bindTipSystem();
    try {
      chrome.storage.onChanged.addListener(function (changes, areaName) {
        if (areaName !== "local") return;
        if (changes[SETTINGS_KEY] && changes[SETTINGS_KEY].newValue) {
          var incoming = changes[SETTINGS_KEY].newValue;
          if (JSON.stringify(incoming) !== lastWritten) {
            S = normalize(incoming);
            renderButton();
            renderAll();
            syncEngine();
          }
        }
      });
    } catch (_) {}
  }

  // ── Player button placement ────────────────────────────────────
  function appendPlayerButton() {
    if (!inited) return;
    if (pollT) clearInterval(pollT);
    var tries = 0;
    pollT = setInterval(function () {
      tries++;
      if (tries > 100) {
        clearInterval(pollT);
        pollT = 0;
        return;
      }
      if (btn && btn.isConnected) {
        clearInterval(pollT);
        pollT = 0;
        return;
      }
      var c = null;
      var v = null;
      try {
        c = hooks.getAppendContainer ? hooks.getAppendContainer() : null;
      } catch (_) {}
      try {
        v = hooks.getVolumeAnchor ? hooks.getVolumeAnchor() : null;
      } catch (_) {}
      if (!c || !v) return;
      if (!btn) buildButton();
      try {
        var before = hooks.getInsertBefore ? hooks.getInsertBefore() : null;
        if (before && before.parentNode === c) c.insertBefore(btn, before);
        else if (v.parentNode === c) v.parentNode.insertBefore(btn, v.nextSibling);
        else c.appendChild(btn);
      } catch (_) {}
      if (btn.isConnected) {
        clearInterval(pollT);
        pollT = 0;
      }
    }, 400);
  }

  function onGenerationTeardown(keepDom) {
    if (pollT) {
      clearInterval(pollT);
      pollT = 0;
    }
    clearTimeout(hoverT);
    clearTimeout(leaveT);
    if (menuOpen()) closeMenu();
    if (!keepDom) {
      if (btn) {
        btn.remove();
        btn = null;
      }
      if (menu) {
        menu.remove();
        menu = null;
        refs = null;
      }
      if (tip) {
        tip.remove();
        tip = null;
      }
      var nh = document.getElementById("tp_audio_nudgehint");
      if (nh) nh.remove();
    }
    if (inited) {
      renderButton();
      syncEngine();
    }
  }

  function onSubStateChanged() {
    if (!inited) return;
    renderButton();
    renderAll();
    syncEngine();
  }

  function initFunc(platform_, i18n_, hooks_) {
    if (inited) return;
    platform = platform_ || "";
    i18n = i18n_ || null;
    hooks = hooks_ || {};
    inited = true;
    bindCore();
    load().then(function () {
      pingUntil();
      renderButton();
      syncEngine();
    });
  }

  YTSP.Audio = {
    initFunc: initFunc,
    appendPlayerButton: appendPlayerButton,
    onGenerationTeardown: onGenerationTeardown,
    onSubStateChanged: onSubStateChanged,
    // Internal, for tests/debug only.
    _internals: {
      PRESETS: PRESETS,
      PRESET_ORDER: PRESET_ORDER,
      computeComp: computeComp,
      computeCompFrom: computeCompFrom,
      resolvePreset: resolvePreset,
      compOn: compOn,
      currentEq: currentEq,
      currentAgc: currentAgc,
      payload: payload,
      payloadFor: payloadFor,
      normalize: normalize,
      defaults: defaults,
      fmtBoost: fmtBoost,
      fmtEqNum: fmtEqNum,
      fmtDb: fmtDb,
      fmtMs: fmtMs,
      fmtRatio: fmtRatio,
      fmtPct: fmtPct,
      strengthNudge: function (strength, adv, preset) {
        return computeComp({ preset: preset || "leveler", strength: strength, adv: adv || null });
      },
    },
  };

  // ── Self-boot ──────────────────────────────────────────────────
  function audioHostHooks() {
    var h = {};
    h.embed = false;
    h.getAppendContainer = function () {
      return document.querySelector(".ytp-left-controls");
    };
    h.getVolumeAnchor = function () {
      return document.querySelector(".ytp-volume-area, .ytp-volume-container, .ytp-mute-button");
    };
    h.getInsertBefore = function () {
      return null;
    };
    h.getChannelName = function () {
      try {
        if (YTSP && typeof YTSP.getChannelId === "function") {
          var id = YTSP.getChannelId();
          if (id) return id;
        }
      } catch (_) {}
      var a = document.querySelector("ytd-channel-name a, #channel-name a, ytd-video-owner-renderer a");
      if (a && a.textContent) return a.textContent.trim();
      return "";
    };
    h.createTooltip = function (elx, text) {
      elx.setAttribute("title", text);
      return true;
    };
    h.makeControlAccessible = function (elx, label, onActivate) {
      elx.setAttribute("role", "button");
      elx.setAttribute("tabindex", "0");
      if (label) elx.setAttribute("aria-label", label);
      elx.addEventListener("keydown", function (e) {
        if (e.key === KEY_ENTER || e.key === KEY_SPACE || e.key === "Spacebar") {
          e.preventDefault();
          e.stopPropagation();
          onActivate(e);
        }
      });
      elx.addEventListener("mousedown", function (e) {
        e.preventDefault();
      });
    };
    h.subToast = function (msg) {
      var tEl = el("div");
      tEl.textContent = msg;
      tEl.setAttribute(
        "style",
        "position:fixed;left:50%;bottom:72px;transform:translateX(-50%);z-index:2147483600;background:#0c0e12;color:#e8eaed;border:1px solid #2b3038;border-radius:8px;padding:8px 14px;font:12px Roboto,Arial,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.5)"
      );
      document.documentElement.appendChild(tEl);
      setTimeout(function () {
        tEl.remove();
      }, 2600);
    };
    // No premium system in this extension — everything is unlocked.
    // Swap this hook for a real entitlement check to enable the gate.
    h.isSubscriber = function () {
      return true;
    };
    h.showSubDialog = function () {
      if (document.getElementById("tp_sub_dialog")) return;
      var ov = el("div");
      ov.id = "tp_sub_dialog";
      ov.setAttribute(
        "style",
        "position:fixed;inset:0;z-index:2147483640;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;"
      );
      var card = el("div");
      card.setAttribute(
        "style",
        "width:280px;background:#111318;color:#e8eaed;border:1px solid #2b3038;border-radius:10px;padding:16px;font:12px/1.5 Roboto,Arial,sans-serif;"
      );
      var head = el("div", null, "Audio Defender");
      head.setAttribute("style", "font-weight:700;font-size:13px;margin-bottom:6px;");
      var body = el("div", null, "This feature is part of Audio Defender.");
      body.setAttribute("style", "color:#cfd6df;margin-bottom:12px;");
      var close = el("button", null, "OK");
      close.setAttribute(
        "style",
        "display:block;width:100%;padding:6px;border:1px solid #2b3038;border-radius:6px;background:#2a1a24;color:#fff;cursor:pointer;font:12px Roboto,Arial,sans-serif;"
      );
      close.addEventListener("click", function () {
        ov.remove();
      });
      card.appendChild(head);
      card.appendChild(body);
      card.appendChild(close);
      ov.appendChild(card);
      ov.addEventListener("click", function (e) {
        if (e.target === ov) ov.remove();
      });
      document.documentElement.appendChild(ov);
    };
    h.sendBG = function (msg) {
      try {
        chrome.runtime.sendMessage(msg, function () {
          void chrome.runtime.lastError;
        });
      } catch (_) {}
    };
    return h;
  }

  function boot() {
    if (YTSP.Audio.__booted) return;
    YTSP.Audio.__booted = true;
    YTSP.Audio.initFunc("youtube", null, audioHostHooks());
    YTSP.Audio.appendPlayerButton();
    // SPA navigation: re-arm injection + re-apply per-channel state.
    document.addEventListener("yt-navigate-finish", function () {
      YTSP.Audio.onGenerationTeardown(true);
      YTSP.Audio.appendPlayerButton();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
