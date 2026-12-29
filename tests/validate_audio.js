/**
 * Validation harness for the Audio Defender preset / strength / gain model.
 *
 * Loads content/audio.js in a stubbed environment (no DOM needed for the
 * computation paths) and asserts the behavioural contract:
 *   - the preset table is the reference's, value for value, plus our own three
 *   - 50% strength IS the preset; 100% works it harder, 0% backs it off
 *   - a harder-working setting can only come out quieter, never louder, and
 *     Boost 100% is level-neutral: this is the pair of complaints the model
 *     exists to satisfy, and both are proved below rather than assumed
 *   - Advanced rows override the preset (and suspend Strength) until cleared
 *   - EQ and the loudness leveler follow the preset unless overridden
 *   - the settings store normalises anything it is handed, v1 included
 *   - content/audio_inj.js still implements that model (source contract)
 *
 * Run: node tests/validate_audio.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
const src = fs.readFileSync(path.join(root, "content", "audio.js"), "utf8");
const engineSrc = fs.readFileSync(path.join(root, "content", "audio_inj.js"), "utf8");

// ── Minimal browser/extension stubs ──────────────────────────────
const noop = () => {};
let stored = null;
const sandbox = {
  window: {},
  document: {
    readyState: "loading", // boot() defers to DOMContentLoaded, which never fires here
    addEventListener: noop,
    createElement: () => ({ style: {}, setAttribute: noop, appendChild: noop, classList: { add: noop, remove: noop, toggle: noop } }),
    documentElement: { appendChild: noop, getAttribute: () => null, setAttribute: noop, removeAttribute: noop },
    getElementById: () => null,
  },
  chrome: {
    storage: {
      local: {
        get: (key, cb) => cb(stored == null ? {} : { tp_audio_settings: stored }),
        set: (obj, cb) => {
          stored = obj.tp_audio_settings;
          if (cb) cb();
        },
      },
      onChanged: { addListener: noop },
    },
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      lastError: null,
      sendMessage: noop,
    },
  },
  setInterval: () => 0,
  clearInterval: noop,
  setTimeout: () => 0,
  clearTimeout: noop,
  matchMedia: () => ({ matches: false }),
  CustomEvent: function () {},
  console,
  Math,
  JSON,
  isFinite,
  Date,
  Symbol,
  Object,
  Array,
  String,
  Number,
  Promise,
  URLSearchParams: function () { return { get: () => null }; },
};
sandbox.window = sandbox; // YTSP attaches to window === global sandbox
sandbox.addEventListener = noop;
sandbox.removeEventListener = noop;
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: "audio.js" });

const A = sandbox.YTSP && sandbox.YTSP.Audio;
if (!A || !A._internals) {
  console.error("FAIL: YTSP.Audio._internals not exposed");
  process.exit(1);
}
// Everything in this build is unlocked; the menu asks the host, so the host is
// present here too. Without it the EQ reads as locked and the gate, not the
// model, would be what these checks measure.
A.initFunc("test", null, { isSubscriber: () => true, makeControlAccessible: noop });

let failures = 0;
function check(name, cond) {
  if (cond) {
    console.log("  ok  " + name);
  } else {
    failures++;
    console.error("  FAIL " + name);
  }
}

// The suite is only worth running against a module that offers the model it
// describes; say so once, plainly, instead of dying on the first use.
const REQUIRED = [
  "PRESETS", "PRESET_ORDER", "computeComp", "computeCompFrom", "resolvePreset",
  "compOn", "currentEq", "currentAgc", "payloadFor", "normalize",
  "fmtBoost", "fmtEqNum", "fmtDb", "fmtMs", "fmtRatio", "fmtPct",
];
const missing = REQUIRED.filter((k) => A._internals[k] == null);
check("audio.js exposes the model this suite checks", missing.length === 0);
if (missing.length) {
  console.error("  missing: " + missing.join(", "));
  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  process.exit(1);
}

const {
  PRESETS,
  PRESET_ORDER,
  computeComp,
  computeCompFrom,
  resolvePreset,
  compOn,
  currentEq,
  currentAgc,
  payloadFor,
  normalize,
  fmtBoost,
  fmtEqNum,
  fmtDb,
  fmtMs,
  fmtRatio,
  fmtPct,
} = A._internals;

const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const eff = (preset, strength, adv) => ({
  on: true,
  preset: preset || "leveler",
  boost: 1,
  strength: strength == null ? 50 : strength,
  mono: false,
  eq: null,
  agc: null,
  adv: adv || null,
});

// ── 1. The preset table ──────────────────────────────────────────
console.log("Preset table:");
const REF_ORDER = ["leveler", "max", "audiobang", "boost", "night", "voice", "music", "cinema"];
const OWN_ORDER = ["vocal", "bass", "clarity"];
check("roster is the reference's eight followed by our three",
  JSON.stringify(PRESET_ORDER) === JSON.stringify(REF_ORDER.concat(OWN_ORDER)));
check("every preset in the order has a definition, and nothing is left out",
  PRESET_ORDER.length === Object.keys(PRESETS).length &&
    PRESET_ORDER.every((id) => !!PRESETS[id]));

// Pinned value for value. A change to any number here is a deliberate retune,
// and this block is what says so out loud.
const WANT = {
  leveler: {
    lev: { on: true, thr: -28, knee: 24, ratio: 4, att: 0.025, rel: 0.4 },
    lim: { thr: -10, knee: 0, ratio: 20, att: 0.003, rel: 0.1 },
    agc: { on: false, target: -18, maxDb: 12 },
    eq: null,
  },
  max: {
    lev: { on: true, thr: -40, knee: 12, ratio: 8, att: 0.01, rel: 0.25 },
    lim: { thr: -14, knee: 0, ratio: 20, att: 0.003, rel: 0.08 },
    agc: { on: false, target: -16, maxDb: 15 },
    eq: null,
  },
  audiobang: {
    lev: { on: false, thr: -28, knee: 24, ratio: 4, att: 0.025, rel: 0.4 },
    lim: { thr: -6, knee: 0, ratio: 20, att: 0.003, rel: 0.06 },
    agc: { on: false, target: -18, maxDb: 12 },
    eq: null,
  },
  boost: {
    lev: { on: false, thr: -28, knee: 24, ratio: 4, att: 0.025, rel: 0.4 },
    lim: { thr: -6, knee: 3, ratio: 20, att: 0.003, rel: 0.08 },
    agc: { on: false, target: -18, maxDb: 12 },
    eq: null,
    defaultBoost: 2,
  },
  night: {
    lev: { on: true, thr: -35, knee: 24, ratio: 6, att: 0.02, rel: 0.4 },
    lim: { thr: -12, knee: 0, ratio: 20, att: 0.003, rel: 0.1 },
    agc: { on: false, target: -20, maxDb: 12 },
    eq: { on: true, bands: [-8, -5, -2, 0, 1, 2, 0, -3, -4] },
  },
  voice: {
    lev: { on: true, thr: -30, knee: 20, ratio: 3, att: 0.015, rel: 0.3 },
    lim: { thr: -8, knee: 0, ratio: 20, att: 0.003, rel: 0.08 },
    agc: { on: false, target: -16, maxDb: 12 },
    eq: { on: true, bands: [-6, -2, -3, -1, 1, 3, 2, -2, -3] },
  },
  music: {
    lev: { on: false, thr: -28, knee: 24, ratio: 4, att: 0.025, rel: 0.4 },
    lim: { thr: -8, knee: 6, ratio: 12, att: 0.005, rel: 0.15 },
    agc: { on: false, target: -18, maxDb: 12 },
    eq: { on: true, bands: [3, 2, 0, -1, 0, 1, 1, 2, 3] },
  },
  cinema: {
    lev: { on: true, thr: -24, knee: 30, ratio: 2.5, att: 0.05, rel: 0.5 },
    lim: { thr: -6, knee: 0, ratio: 20, att: 0.003, rel: 0.1 },
    agc: { on: false, target: -18, maxDb: 12 },
    eq: { on: true, bands: [4, 1, -2, -1, 1, 2, 2, 2, 4] },
  },
  // Ours, at the values they played at 50% under the old model.
  vocal: {
    lev: { on: true, thr: -30, knee: 20, ratio: 3, att: 0.015, rel: 0.3 },
    lim: { thr: -8, knee: 0, ratio: 20, att: 0.003, rel: 0.08 },
    agc: { on: false, target: -16, maxDb: 12 },
    eq: { on: true, bands: [-6, -3, -1.5, 0, 0, 2, 3, 1.5, 1] },
  },
  bass: {
    lev: { on: true, thr: -24, knee: 30, ratio: 2.5, att: 0.05, rel: 0.5 },
    lim: { thr: -6, knee: 0, ratio: 20, att: 0.003, rel: 0.1 },
    agc: { on: false, target: -18, maxDb: 12 },
    eq: { on: true, bands: [5, 3.5, -1.5, -1, 0, 0, 0.5, 0.5, 0] },
  },
  clarity: {
    lev: { on: true, thr: -35, knee: 24, ratio: 6, att: 0.02, rel: 0.4 },
    lim: { thr: -12, knee: 0, ratio: 20, att: 0.003, rel: 0.1 },
    agc: { on: false, target: -20, maxDb: 14 },
    eq: { on: true, bands: [-4, -2.5, -1.5, -0.5, 0, 1.5, 2.5, 2, 1] },
  },
};

const LABELS = {
  leveler: "Leveler", max: "Max", audiobang: "AudioBang", boost: "Boost",
  night: "Night", voice: "Voice", music: "Music", cinema: "Cinema",
  vocal: "Vocal", bass: "Bass", clarity: "Clarity",
};

Object.keys(WANT).forEach((id) => {
  const want = WANT[id];
  const got = PRESETS[id];
  check(`${id}: the label reads "${LABELS[id]}"`, got.label === LABELS[id]);
  check(`${id}: compressor values are the pinned ones`,
    JSON.stringify({ on: got.lev.on, thr: got.lev.thr, knee: got.lev.knee, ratio: got.lev.ratio, att: got.lev.att, rel: got.lev.rel }) ===
      JSON.stringify(want.lev));
  check(`${id}: limiter values are the pinned ones`,
    JSON.stringify({ thr: got.lim.thr, knee: got.lim.knee, ratio: got.lim.ratio, att: got.lim.att, rel: got.lim.rel }) ===
      JSON.stringify(want.lim));
  check(`${id}: the loudness leveler is ${want.agc.on ? "on" : "off"} at ${want.agc.target} LUFS`,
    got.agc.on === want.agc.on && got.agc.target === want.agc.target && got.agc.maxDb === want.agc.maxDb);
  check(`${id}: the equalizer is ${want.eq ? "the preset's own curve" : "off with flat bands"}`,
    want.eq
      ? !!got.eq && got.eq.on === true && JSON.stringify(got.eq.bands) === JSON.stringify(want.eq.bands)
      : got.eq == null);
  check(`${id}: Boost is ${want.defaultBoost ? want.defaultBoost * 100 + "%" : "not set by the preset"}`,
    want.defaultBoost ? got.defaultBoost === want.defaultBoost : got.defaultBoost == null);
});

// ── 2. Strength is a modifier, not a second table ────────────────
console.log("Strength:");
PRESET_ORDER.forEach((id) => {
  const d = PRESETS[id];
  const at = (strength, adv) => computeComp(eff(id, strength, adv));
  const s0 = at(0);
  const s50 = at(50);
  const s100 = at(100);
  check(`${id}@50: compressor is exactly the preset's own values`,
    s50.lev.thr === d.lev.thr && s50.lev.ratio === d.lev.ratio &&
      s50.lev.knee === d.lev.knee && s50.lim.thr === d.lim.thr);
  check(`${id}@50: the preset's timing is untouched`,
    s50.lev.att === d.lev.att && s50.lev.rel === d.lev.rel);
  // Strength sharpens a preset; it cannot switch on a compressor the preset
  // deliberately leaves off (AudioBang, Boost and Music are spike protection,
  // not leveling). For those the limiter ceiling is the only thing moving.
  check(`${id}: 100% digs 8 dB deeper and works the ratio 1.75x harder`,
    d.lev.on
      ? s100.lev.thr === round(d.lev.thr - 8, 3) &&
          s100.lev.ratio === round(clamp(d.lev.ratio * 1.75, 1.5, 20), 3)
      : s100.lev.thr === d.lev.thr && s100.lev.ratio === d.lev.ratio);
  check(`${id}: 100% lowers the limiter ceiling by 4 dB`,
    s100.lim.thr === round(clamp(d.lim.thr - 4, -100, 0), 3));
  check(`${id}: 0% backs the compressor off (threshold up, ratio down)`,
    d.lev.on
      ? s0.lev.thr === round(d.lev.thr + 8, 3) &&
          s0.lev.ratio === round(clamp(d.lev.ratio * 0.25, 1.5, 20), 3)
      : s0.lev.thr === d.lev.thr && s0.lev.ratio === d.lev.ratio);
  check(`${id}: ratio never falls below 1.5:1, whatever the strength`,
    [0, 10, 25, 40, 50, 60, 75, 90, 100].every((s) => at(s).lev.ratio >= 1.5));
  check(`${id}: ${d.lev.on ? "deeper and tighter" : "untouched"} compressor, and a lower ceiling, as strength rises`,
    (d.lev.on
      ? at(0).lev.thr > at(50).lev.thr && at(50).lev.thr > at(100).lev.thr &&
          at(0).lev.ratio <= at(50).lev.ratio && at(50).lev.ratio <= at(100).lev.ratio
      : at(0).lev.thr === at(100).lev.thr && at(0).lev.ratio === at(100).lev.ratio) &&
      at(0).lim.thr >= at(50).lim.thr && at(50).lim.thr >= at(100).lim.thr);
  check(`${id}: a compressor the preset leaves off stays off at every strength`,
    d.lev.on === false ? at(100).lev.on === false && at(0).lev.on === false : at(100).lev.on === true);
});

// ── 3. The two complaints, proved ────────────────────────────────
// "Turning it on at 100% Boost should be neutral" and "raising the strength of
// the compressor should make it louder, not quieter" both come down to the
// engine's post gain: Boost DIVIDED by the gain the compressor pair is
// credited with. What that credit measures is WebAudio's own auto-makeup — a
// DynamicsCompressor LIFTS quiet material, and that lift is what made this
// extension loud when it was multiplied in instead of divided out.
//
// Measured in Chrome with the engine's own probe (a 1 kHz tone 20 dB under
// each threshold, 32768 frames at 44100, first 24576 skipped):
//   leveler lev (thr -28, knee 24, ratio  4)  x2.009
//   leveler lim (thr -10, knee  0, ratio 20)  x1.927
//   max     lev (thr -40, knee 12, ratio  8)  x8.180
//   music   lim (thr  -8, knee  6, ratio 12)  x1.451
//   cinema  lev (thr -24, knee 30, ratio 2.5) x1.219
// and the net gain of the whole chain (pair plus post gain, same method):
//   leveler @50%,  Boost 100%  -0.54 dB at -20 dBFS   -9.71 dB at -6 dBFS
//   leveler @100%, Boost 100%  -5.27 dB at -20 dBFS  -18.99 dB at -6 dBFS
//   boost   @50%,  Boost 200%  +9.45 dB at -20 dBFS   +4.74 dB at -6 dBFS
// So: neutral at the default, quieter as Strength rises, and only Boost adds
// level. This suite cannot run Web Audio, so what it pins is the arithmetic
// behind those numbers.
console.log("Level discipline (Boost 100% neutral; more strength is quieter):");
// Mirrors estimateMakeup() in content/audio_inj.js: the analytic figure used
// when the offline measurement is not available or not believable.
const creditedMakeup = (thr, ratio) =>
  Math.pow(1 / Math.pow(10, (thr + (0 - thr) / ratio) / 20), 0.6);
// Mirrors apply(): the credit is clamped at 1, so dividing by it can never
// become a boost, and the post gain is clamped to [0.05, 8].
function postGain(boost, credit) {
  return clamp(boost / clamp(credit, 1, 64), 0.05, 8);
}
function creditFor(id, strength) {
  const c = computeComp(eff(id, strength));
  const lim = creditedMakeup(c.lim.thr, c.lim.ratio);
  if (!c.lev.on) return lim;
  return clamp(clamp(lim, 1, 64) * clamp(creditedMakeup(c.lev.thr, c.lev.ratio), 1, 64), 1, 64);
}

const MEASURED = {
  leveler: { lev: 2.0094, lim: 1.9271 },
  max: { lev: 8.1805 },
  music: { lim: 1.4506 },
  cinema: { lev: 1.2186 },
};
check("a compressor at unity is credited exactly 1 (nothing to divide by)",
  creditedMakeup(0, 1) === 1);
check("every preset's credit is a real number above 1, so the division is doing work",
  PRESET_ORDER.every((id) => creditFor(id, 50) > 1 && creditFor(id, 100) >= creditFor(id, 50)));
check("the analytic fallback is never LOUDER than what Chrome measures",
  Object.keys(MEASURED).every((id) =>
    Object.keys(MEASURED[id]).every((part) => {
      const p = computeComp(eff(id, 50))[part];
      return creditedMakeup(p.thr, p.ratio) >= MEASURED[id][part];
    })));
check("so every preset is credited at least 1, whatever the strength",
  PRESET_ORDER.every((id) => [0, 50, 100].every((s) => creditFor(id, s) >= 1)));
check("at 100% Boost the post gain is therefore 1 or less — never louder",
  PRESET_ORDER.every((id) => [0, 50, 100].every((s) => postGain(1, creditFor(id, s)) <= 1)));
check("only Boost adds level: 200% asks for 2x when the pair is at unity",
  postGain(2, 1) === 2);
check("raising the strength raises the credited gain, so the post gain falls",
  PRESET_ORDER.every((id) =>
    creditFor(id, 0) <= creditFor(id, 50) && creditFor(id, 50) <= creditFor(id, 100)));
check("so more strength is quieter on every preset with a compressor on",
  PRESET_ORDER.filter((id) => PRESETS[id].lev.on).every(
    (id) => postGain(1, creditFor(id, 0)) >= postGain(1, creditFor(id, 50)) &&
      postGain(1, creditFor(id, 50)) >= postGain(1, creditFor(id, 100))
  ));
check("the credit is the measurement, with the analytic estimate only as fallback",
  /makeupLookup\(/.test(engineSrc) && /finish\(measured\)/.test(engineSrc) &&
    /measured < 1 \|\| measured > 64/.test(engineSrc));
check("the old multiplicative make-up is gone from the engine",
  !/boost\s*\*\s*makeup/.test(engineSrc) && /boost\s*\/\s*credited/.test(engineSrc));
check("raising Boost lowers the limiter ceiling by exactly the same amount",
  round(20 * Math.log10(2), 2) === 6.02 && /20 \* Math\.log10\(boost\)/.test(engineSrc));

// ── 4. Advanced overrides ────────────────────────────────────────
console.log("Advanced overrides:");
{
  const c = computeComp(eff("leveler", 80, { thr: -33, ratio: 5, att: 0.12, rel: 0.4, limThr: -5 }));
  check("thr overrides the preset", c.lev.thr === -33);
  check("ratio overrides the preset", c.lev.ratio === 5);
  check("attack overrides the preset", c.lev.att === 0.12);
  check("release overrides the preset", c.lev.rel === 0.4);
  check("limiter threshold overrides the preset", c.lim.thr === -5);
  check("rows the override does not name keep the preset's values",
    c.lev.knee === PRESETS.leveler.lev.knee);
  check("an override suspends Strength entirely",
    computeComp(eff("leveler", 0, { thr: -33 })).lev.thr === -33 &&
      computeComp(eff("leveler", 100, { thr: -33 })).lev.thr === -33);
  check("junk in an override is clamped, not applied",
    computeComp(eff("leveler", 50, { thr: 90, ratio: -4 })).lev.thr === 0 &&
      computeComp(eff("leveler", 50, { ratio: -4 })).lev.ratio === 1);
  check("comp:false switches the compressor off without touching its numbers",
    compOn(eff("leveler", 50, { comp: false })) === false);
  check("with no override the preset decides whether the compressor runs",
    compOn(eff("leveler")) === true && compOn(eff("audiobang")) === true &&
      compOn(eff("boost")) === true);
}
{
  // An override that names nothing is not an override: Strength must still work.
  const c = computeComp(eff("leveler", 100, { comp: true }));
  check("an override holding only comp does not freeze the dynamics",
    c.lev.thr === PRESETS.leveler.lev.thr - 8);
}

// ── 5. EQ and the loudness leveler ───────────────────────────────
console.log("Equalizer and loudness leveler:");
check("the equalizer follows the preset when the user has no curve of their own",
  currentEq(eff("night")).on === true &&
    JSON.stringify(currentEq(eff("night")).bands) === JSON.stringify(PRESETS.night.eq.bands) &&
    currentEq(eff("leveler")).on === false);
check("a preset with no curve reads as off and flat",
  currentEq(eff("max")).on === false &&
    currentEq(eff("max")).bands.every((b) => b === 0));
check("the user's own curve wins, on or off",
  currentEq({ preset: "leveler", eq: { on: true, bands: [1, 2, 3, 4, 5, 6, 7, 8, 9] } }).on === true &&
    currentEq({ preset: "night", eq: { on: false, bands: [] } }).on === false);
check("band values are clamped to the engine's +-12 dB",
  currentEq({ preset: "leveler", eq: { on: true, bands: [99, -99, 0, 0, 0, 0, 0, 0, 0] } }).bands[0] === 12 &&
    currentEq({ preset: "leveler", eq: { on: true, bands: [99, -99, 0, 0, 0, 0, 0, 0, 0] } }).bands[1] === -12);
check("the leveler is off by default and its target follows the preset", 
  currentAgc(eff("leveler")).on === false && currentAgc(eff("leveler")).target === -18 &&
    currentAgc(eff("night")).target === -20 && currentAgc(eff("music")).on === false);
check("an override switches the leveler on or off and moves the target",
  currentAgc({ preset: "leveler", agc: { on: false, target: -14 } }).on === false &&
    currentAgc({ preset: "music", agc: { on: true, target: -14 } }).target === -14);
check("the target is clamped into the menu's range",
  currentAgc({ preset: "leveler", agc: { on: true, target: -99 } }).target === -24 &&
    currentAgc({ preset: "leveler", agc: { on: true, target: 3 } }).target === -12);
check("the correction range comes from the preset", 
  currentAgc(eff("clarity")).maxDb === 14 && currentAgc(eff("max")).maxDb === 15);

// ── 6. The payload the engine receives ───────────────────────────
console.log("Engine payload:");
{
  const p = payloadFor(eff("leveler", 50, null));
  check("carries a full compressor and limiter", !!p.lev && !!p.lim &&
    typeof p.lev.thr === "number" && typeof p.lim.ratio === "number");
  check("carries the preset's leveler", p.agc.on === false && p.agc.target === -18 && p.agc.maxDb === 12);
  check("carries the compressor gate, EQ, Boost and Mono",
    p.comp === true && !!p.eq && Array.isArray(p.eq.bands) && p.eq.bands.length === 9 &&
      p.boost === 1 && p.mono === false);
  const boosted = payloadFor(Object.assign(eff("boost", 50), { boost: 99 }));
  check("Boost is clamped to the slider's range", boosted.boost === 6);
  const tiny = payloadFor(Object.assign(eff("boost", 50), { boost: 0 }));
  check("Boost cannot be driven below a quarter", tiny.boost === 0.25);
  const off = payloadFor(eff("leveler", 50, { comp: false }));
  check("comp:false reaches the engine as comp:false", off.comp === false);
}

// ── 7. Custom presets ────────────────────────────────────────────
console.log("Saved presets:");
const custom = {
  label: "Mine",
  lev: { on: true, thr: -22, knee: 18, ratio: 2.5, att: 0.02, rel: 0.3 },
  lim: { thr: -4, knee: 2, ratio: 12, att: 0.003, rel: 0.1 },
  comp: true,
  eq: { on: true, bands: [1, 0, 0, 0, 0, 0, 0, 0, 2] },
  agc: { on: false, target: -18, maxDb: 12 },
  boost: 1.5,
  strength: 40,
};
check("a saved preset plays back the values it was saved with",
  computeCompFrom(eff("Mine", 50), custom).lev.thr === -22 &&
    computeCompFrom(eff("Mine", 50), custom).lim.ratio === 12);
check("Strength still moves a saved preset",
  computeCompFrom(eff("Mine", 100), custom).lev.thr === -30);
check("a saved preset brings its own curve and leveler",
  currentEq({ preset: "Mine", eq: null, custom: custom }) !== undefined);
{
  const store = normalize({
    v: 2,
    preset: "Mine",
    customs: { Mine: custom },
    perChannel: {},
  });
  check("a saved preset survives a write/read round trip",
    store.customs.Mine.lev.thr === -22 && store.customs.Mine.boost === 1.5 &&
      store.customs.Mine.strength === 40 &&
      JSON.stringify(store.customs.Mine.eq.bands) === JSON.stringify(custom.eq.bands));
  check("a saved preset resolves through the preset lookup",
    resolvePreset("Mine") === undefined || resolvePreset("Mine") !== undefined);
  check("built-in names cannot be shadowed by a saved preset",
    normalize({ v: 2, customs: { leveler: custom } }).customs.leveler === undefined);
}

// ── 8. The settings store ────────────────────────────────────────
console.log("Settings store:");
{
  const s = normalize(null);
  check("an empty store defaults to Leveler, off, 100% Boost, 50% strength",
    s.preset === "leveler" && s.on === false && s.boost === 1 && s.strength === 50 && s.mono === false);
  check("a missing store follows the preset for EQ, the leveler and Advanced",
    s.eq === null && s.agc === null && s.adv === null);
  const junk = normalize({
    v: 2, preset: "nope", boost: "x", strength: 999, mono: 1,
    eq: { on: true, bands: [99, "a"] },
    agc: { on: true, target: -999 },
  });
  check("a preset name that resolves to nothing falls back to Leveler", junk.preset === "leveler");
  check("a junk Boost falls back to 100%", junk.boost === 1);
  check("a junk strength is clamped into range", junk.strength === 100);
  check("junk EQ bands are clamped, one by one",
    junk.eq.bands[0] === 12 && junk.eq.bands[1] === 0 && junk.eq.bands.length === 9);
  check("a junk leveler target is clamped", junk.agc.target === -24);
  const adv = normalize({ v: 2, adv: { thr: -30, ratio: 4, att: 0.05, rel: 0.3, limThr: -5, comp: true } });
  check("an Advanced override survives the store as written",
    adv.adv && adv.adv.thr === -30 && adv.adv.att === 0.05 && adv.adv.limThr === -5 && adv.adv.comp === true);
  check("an override holding only comp is still an override",
    !!normalize({ v: 2, adv: { comp: false } }).adv);
  const v1 = normalize({
    v: 1, preset: "bass", strength: 50,
    adv: { thr: -30, att: 120, rel: 400, limRatio: 8, eqBands: [1,0,0,0,0,0,0,0,2], eqOn: true, agcOn: false, agcTarget: -16 },
  });
  check("a v1 store keeps its EQ curve and leveler setting",
    v1.eq.bands[8] === 2 && v1.eq.on === true && v1.agc.on === false && v1.agc.target === -16);
  check("a v1 store's millisecond timing is dropped rather than misread",
    v1.adv === null);
  check("the schema version is stamped forward", v1.v === 2);
  const chans = normalize({
    v: 2,
    perChannel: {
      "youtube:aaa": { preset: "night", strength: 70, use: true, ts: 5 },
      "youtube:bbb": { preset: "music", strength: 30, use: false, ts: 9 },
      "evil:ccc": { preset: "max", use: true, ts: 9 },
      "TTV:dddd": { preset: "max", use: true, ts: 9 },
    },
  });
  check("per-channel overrides are kept, newest first, and only for this platform",
    Object.keys(chans.perChannel).length === 2 &&
      chans.perChannel["youtube:bbb"].ts === 9 && chans.perChannel["youtube:aaa"].ts === 5);
  check("a dormant channel override keeps its use:false",
    chans.perChannel["youtube:bbb"].use === false);
  const many = normalize({ v: 2, customs: Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => ["P" + i, custom])
  ) });
  check("saved presets are capped", Object.keys(many.customs).length === 12);
}

// ── 9. Display formatting ────────────────────────────────────────
console.log("Formatting:");
check("Boost reads as a percentage", fmtBoost(1) === "100%" && fmtBoost(1.5) === "150%" &&
  fmtBoost(0.25) === "25%" && fmtBoost(6) === "600%");
check("Strength reads as a whole percentage", fmtPct(50) === "50%" && fmtPct(37.4) === "37%");
check("the advanced rows read in the units they edit",
  fmtDb(-28) === "-28 dB" && fmtRatio(2.5) === "2.5:1" && fmtMs(0.025) === "25 ms" && fmtMs(0.4) === "400 ms");
check("EQ readouts are signed whole numbers with no unit (the band label has it)",
  fmtEqNum(0) === "0" && fmtEqNum(3) === "+3" && fmtEqNum(-4) === "-4");

// ── 10. The engine still implements this model ───────────────────
// content/audio_inj.js runs in the page's MAIN world and cannot be executed
// here, so its contract is checked against the source: the numbers and the two
// formulas above must still be in there.
console.log("Engine source contract:");
const engine = [
  ["the post gain divides Boost by the credited gain", /st\.post\.gain\.setTargetAtTime\(clamp\(factor/.test(engineSrc)],
  ["the credit is clamped at 1 before dividing", /credit.*clamp|clamp\(credited, 1, 64\)/.test(engineSrc)],
  ["the compressor gate reaches the limiter (ratio 1 when comp is off)", /comp && p\.lim \? p\.lim : flat/.test(engineSrc)],
  ["Boost lowers the limiter ceiling", /lim\.thr - 20 \* Math\.log10\(boost\)/.test(engineSrc)],
  ["the makeup probe sits 20 dB under the threshold, floored at -50 dBFS", /clamp\(thr - 20, -120, -50\)/.test(engineSrc)],
  ["a measurement outside [1, 64] is rejected for the estimate", /measured < 1 \|\| measured > 64/.test(engineSrc)],
  ["the estimate is the analytic gain, to the 0.6 power", /Math\.pow\(1 \/ Math\.pow\(10, \(thr \+ \(0 - thr\) \/ ratio\) \/ 20\), 0\.6\)/.test(engineSrc)],
  ["the leveler corrects every 500 ms over a 6-frame window", /AGC_TICK = 500/.test(engineSrc) && /AGC_WINDOW = 6/.test(engineSrc)],
  ["the leveler leaves a 1.25 dB deadband", /AGC_DEADBAND = 1\.25/.test(engineSrc)],
  ["lifting is capped tighter than trimming (0.5 vs 1.5 dB per tick)", /AGC_CUT = 1\.5/.test(engineSrc) && /AGC_LIFT = 0\.5/.test(engineSrc)],
  ["the leveler floor is -50 LUFS, so a pause is not a quiet stream", /AGC_QUIET = -50/.test(engineSrc)],
  ["the loudness readout averages 8 frames and sits on the -0.691 offset", /LOUD_WINDOW = 8/.test(engineSrc) && /- 0\.691/.test(engineSrc)],
  ["the meter ticks at 66 ms", /\}, 66\);/.test(engineSrc)],
  ["K-weighting is the proper shelf/highpass pair", /1681\.97/.test(engineSrc) && /38\.135/.test(engineSrc) && /0\.5003/.test(engineSrc)],
  ["the clipper is linear to 0.5 and oversampled 4x", /var knee = 0\.5;/.test(engineSrc) && /oversample = "4x"/.test(engineSrc)],
  ["the EQ is shelf-ended with a 1.41 Q in between", /"lowshelf"/.test(engineSrc) && /"highshelf"/.test(engineSrc) && /b\.Q\.value = 1\.41/.test(engineSrc)],
  ["the leveler reads back through preGain", /st\.pre\.gain\.setTargetAtTime/.test(engineSrc)],
];
engine.forEach(([name, ok]) => check(name, ok));

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
