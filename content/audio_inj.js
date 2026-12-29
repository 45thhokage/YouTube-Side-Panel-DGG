/**
 * audio_inj.js — Audio Defender page-world engine (MAIN world)
 *
 * Runs in YouTube's page context so it can build a Web Audio graph on the
 * page <video> element. Communicates with content/audio.js (isolated world)
 * via CustomEvents:
 *   tp_audio_cmd_v1  (isolated → main)  apply / bypass / meter / ping
 *   tp_audio_evt_v1  (main → isolated)  state / meter
 *
 * Graph:
 *   MediaElementSource → preGain → EQ(9 biquads) → leveler → limiter
 *   → postGain → softClip(WaveShaper) → outAnalyser → [mono fold] → destination
 *   K-weighting branch: preGain → highshelf(+4dB@1690Hz) → highpass(38Hz) → analyser
 *   The loudness leveler reads that branch and trims preGain to hold the
 *   stream at its target loudness.
 *
 * Level discipline, which is the whole point of the post gain:
 *   Boost 100% is level-neutral. The compressor pair is credited with the
 *   gain it actually provides, and postGain is Boost DIVIDED by that credit —
 *   so working the compressor harder comes out quieter, not louder, and the
 *   volume slider keeps meaning what it meant before the Defender was on.
 *   Raising Boost is the one control that adds level, and it brings its own
 *   peak protection: the limiter ceiling drops by the same amount.
 */
(function () {
  "use strict";

  if (window[Symbol.for("tp_audio_engine_v1")]) return;
  window[Symbol.for("tp_audio_engine_v1")] = true;

  var CMD = "tp_audio_cmd_v1";
  var EVT = "tp_audio_evt_v1";
  var MAX_SOURCES = 6;
  var GR_MAX = 256;

  // Loudness leveler (AGC). Each tick measures programme loudness on the
  // K-weighted branch, then nudges the input gain a fraction of the way to the
  // target, so a quiet video is lifted and a loud one is trimmed. Power is
  // averaged over a window of ticks: a single loud moment must not yank the
  // level, and the per-tick cap keeps the correction from pumping.
  var AGC_TICK = 500; // ms between corrections
  var AGC_WINDOW = 6; // ticks averaged = 3 s of programme
  var AGC_DEADBAND = 1.25; // dB — closer than this is left alone
  var AGC_GAIN = 0.5; // share of the error applied per tick
  var AGC_CUT = 1.5; // dB per tick cap while trimming a loud stream
  var AGC_LIFT = 0.5; // dB per tick cap while lifting a quiet one
  var AGC_QUIET = -50; // LUFS below which nothing is adjusted (silence)
  var AGC_GLIDE = 0.5; // setTargetAtTime time constant, seconds
  var LOUD_WINDOW = 8; // meter frames averaged for the loudness readout

  var st = {
    ctx: null,
    video: null,
    srcOf: new Map(),
    built: false,
    broken: null, // "collision" | "taint" | "noc" | "error" | null
    pre: null,
    eq: [],
    lev: null,
    lim: null,
    post: null,
    clip: null,
    ana: null,
    split: null,
    gL: null,
    gR: null,
    merge: null,
    mono: false,
    kShelf: null,
    kHP: null,
    kAna: null,
    meterT: 0,
    watchT: 0,
    lastParams: null,
    mkCache: new Map(), // makeup lookups, keyed by threshold|knee|ratio
    applySeq: 0, // guards a late measurement from a superseded apply
    agc: null, // { target, maxDb } while the leveler runs
    agcT: 0,
    agcPow: [], // recent K-weighted power readings, leveler window
    agcDb: 0, // input gain we have asked for, in dB
    loudPow: [], // recent K-weighted power readings, readout window
  };

  function post(d) {
    try {
      window.dispatchEvent(new CustomEvent(EVT, { detail: d }));
    } catch (_) {}
  }

  function clamp(v, a, b) {
    return Math.min(b, Math.max(a, v));
  }

  function noop() {}

  // ── AudioContext lifecycle ─────────────────────────────────────
  // Created lazily; resumed on the first real user gesture.
  function ensureCtx() {
    if (st.ctx) return st.ctx;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) {
      st.broken = "noc";
      return null;
    }
    try {
      st.ctx = new AC();
    } catch (_) {
      st.broken = "noc";
      return null;
    }
    window.addEventListener("pointerdown", resumeOnce, true);
    window.addEventListener("keydown", resumeOnce, true);
    return st.ctx;
  }

  function resumeOnce() {
    if (!st.ctx) return;
    if (st.ctx.state === "suspended") {
      st.ctx.resume().then(dropGesture).catch(noop);
    } else {
      dropGesture();
    }
  }

  function dropGesture() {
    if (st.ctx && st.ctx.state !== "running") return;
    window.removeEventListener("pointerdown", resumeOnce, true);
    window.removeEventListener("keydown", resumeOnce, true);
  }

  // ── Target video ───────────────────────────────────────────────
  function pickVideo() {
    var vids = document.querySelectorAll("video.html5-main-video, video");
    var best = null;
    var area = 0;
    for (var i = 0; i < vids.length; i++) {
      var v = vids[i];
      var r = v.getBoundingClientRect();
      if (r.width < 60 || r.height < 60) continue;
      var a = r.width * r.height;
      if (a > area) {
        area = a;
        best = v;
      }
    }
    return best;
  }

  function isTainted(v) {
    try {
      if (v.crossOrigin) return false;
      var s = v.currentSrc || v.src || "";
      if (!s || s.indexOf("blob:") === 0 || s.indexOf("data:") === 0) return false;
      var u = new URL(s, location.href);
      return u.origin !== location.origin;
    } catch (_) {
      return false;
    }
  }

  // ── Node graph ─────────────────────────────────────────────────
  // Soft clipper: exactly linear up to 0.5 (−6 dBFS), tanh above it, so the
  // last 6 dB of headroom round off instead of squaring. 4x oversampling keeps
  // the harmonics it adds from folding back down as aliasing.
  function softClipCurve() {
    var n = 2048;
    var c = new Float32Array(n);
    var knee = 0.5;
    for (var i = 0; i < n; i++) {
      var x = (i / (n - 1)) * 2 - 1;
      var a = x < 0 ? -x : x;
      c[i] = a <= knee ? x : (x < 0 ? -1 : 1) * (knee + 0.5 * Math.tanh((a - knee) / 0.5));
    }
    return c;
  }

  function buildDownstream(ctx) {
    st.pre = ctx.createGain();
    // Shelf at each end, peaking in between: the two ends are where a band
    // stops being a band and starts being "everything below/above".
    var types = [
      "lowshelf", "peaking", "peaking", "peaking", "peaking",
      "peaking", "peaking", "peaking", "highshelf",
    ];
    var freqs = [63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
    st.eq = [];
    var prev = st.pre;
    for (var i = 0; i < 9; i++) {
      var b = ctx.createBiquadFilter();
      b.type = types[i];
      b.frequency.value = freqs[i];
      b.Q.value = 1.41;
      b.gain.value = 0;
      prev.connect(b);
      prev = b;
      st.eq.push(b);
    }
    st.lev = ctx.createDynamicsCompressor();
    st.lim = ctx.createDynamicsCompressor();
    st.post = ctx.createGain();
    st.clip = ctx.createWaveShaper();
    st.clip.curve = softClipCurve();
    st.clip.oversample = "4x";
    st.ana = ctx.createAnalyser();
    st.ana.fftSize = 2048;
    st.split = ctx.createChannelSplitter(2);
    st.gL = ctx.createGain();
    st.gL.gain.value = 0.5;
    st.gR = ctx.createGain();
    st.gR.gain.value = 0.5;
    st.merge = ctx.createChannelMerger(2);
    prev.connect(st.lev);
    st.lev.connect(st.lim);
    st.lim.connect(st.post);
    st.post.connect(st.clip);
    st.clip.connect(st.ana);
    connectMonoPath();
    // K-weighting-ish loudness branch (parallel, analysis only)
    st.kShelf = ctx.createBiquadFilter();
    st.kShelf.type = "highshelf";
    st.kShelf.frequency.value = 1681.97;
    st.kShelf.gain.value = 4;
    st.kHP = ctx.createBiquadFilter();
    st.kHP.type = "highpass";
    st.kHP.frequency.value = 38.135;
    st.kHP.Q.value = 0.5003;
    st.kAna = ctx.createAnalyser();
    st.kAna.fftSize = 2048;
    st.pre.connect(st.kShelf);
    st.kShelf.connect(st.kHP);
    st.kHP.connect(st.kAna);
    st.built = true;
  }

  function connectMonoPath() {
    if (!st.ana || !st.ctx) return;
    try { st.ana.disconnect(); } catch (_) {}
    if (st.mono) {
      try { st.merge.disconnect(); } catch (_) {}
      st.ana.connect(st.split);
      st.split.connect(st.gL, 0);
      st.split.connect(st.gR, 1);
      try { st.gL.disconnect(); } catch (_) {}
      try { st.gR.disconnect(); } catch (_) {}
      st.gL.connect(st.merge, 0, 0);
      st.gL.connect(st.merge, 0, 1);
      st.gR.connect(st.merge, 0, 0);
      st.gR.connect(st.merge, 0, 1);
      st.merge.connect(st.ctx.destination);
    } else {
      try { st.merge.disconnect(); } catch (_) {}
      st.ana.connect(st.ctx.destination);
    }
  }

  function buildChain(v) {
    var ctx = ensureCtx();
    if (!ctx) return false;
    if (!st.built) buildDownstream(ctx);
    var s = st.srcOf.get(v);
    if (!s) {
      try {
        s = ctx.createMediaElementSource(v);
      } catch (_) {
        st.broken = "collision";
        return false;
      }
      st.srcOf.set(v, s);
      // Evict oldest sources beyond the cap (SPA video swaps).
      while (st.srcOf.size > MAX_SOURCES) {
        var oldest = st.srcOf.keys().next().value;
        if (oldest === v) break;
        var oldNode = st.srcOf.get(oldest);
        try { oldNode.disconnect(); } catch (_) {}
        st.srcOf.delete(oldest);
      }
    }
    // Only the active source feeds the chain; others stay detached.
    st.srcOf.forEach(function (node) {
      try { node.disconnect(); } catch (_) {}
    });
    try {
      s.connect(st.pre);
    } catch (_) {
      st.broken = "error";
      return false;
    }
    st.video = v;
    st.broken = null;
    return true;
  }

  // ── Loudness leveler (AGC) ─────────────────────────────────────
  // Mean square of the current K-weighted frame — the one measurement the
  // leveler and the LUFS readout agree on.
  function kPower() {
    if (!st.kAna) return -1;
    var n = st.kAna.fftSize;
    var buf = new Float32Array(n);
    try {
      st.kAna.getFloatTimeDomainData(buf);
    } catch (_) {
      return -1;
    }
    var sum = 0;
    for (var i = 0; i < n; i++) sum += buf[i] * buf[i];
    return sum / n;
  }

  // Programme loudness from a mean-square reading on the K-weighted branch.
  // The meter and the leveler both quote this, so the number on screen is the
  // number the leveler is steering by.
  function loudnessFrom(power) {
    if (!(power > 0)) return -100;
    return 10 * Math.log10(power) - 0.691;
  }

  function setPreDb(db) {
    st.agcDb = db;
    if (!st.pre || !st.ctx) return;
    try {
      st.pre.gain.setTargetAtTime(Math.pow(10, db / 20), st.ctx.currentTime, AGC_GLIDE);
    } catch (_) {}
  }

  function agcTick() {
    if (!st.agc || !st.pre || !st.ctx || st.ctx.state !== "running") return;
    if (!st.video || !st.video.isConnected) return;
    var power = kPower();
    if (power < 0) return;
    if (power > 0) {
      st.agcPow.push(power);
      while (st.agcPow.length > AGC_WINDOW) st.agcPow.shift();
    }
    if (!st.agcPow.length) return;
    var avg = 0;
    for (var i = 0; i < st.agcPow.length; i++) avg += st.agcPow[i];
    avg /= st.agcPow.length;
    if (avg <= 0) return;
    var lufs = loudnessFrom(avg);
    // Nothing playing is not a quiet stream: hold the level rather than
    // winding the gain all the way up during a pause.
    if (lufs < AGC_QUIET) return;
    var err = st.agc.target - lufs;
    if (Math.abs(err) < AGC_DEADBAND) return;
    var cur = st.agcDb;
    var want = clamp(cur + err, -st.agc.maxDb, st.agc.maxDb);
    // Half the error, but never more than the per-tick cap — and the cap is
    // tighter lifting a quiet stream than trimming a loud one, because lifting
    // is what you can hear.
    var step = want > cur ? AGC_LIFT : AGC_CUT;
    setPreDb(clamp(cur + clamp((want - cur) * AGC_GAIN, -step, step), -st.agc.maxDb, st.agc.maxDb));
  }

  function stopAgc() {
    if (st.agcT) {
      clearInterval(st.agcT);
      st.agcT = 0;
    }
    st.agcPow.length = 0;
  }

  // Arm the leveler with the params that just arrived. Unchanged params are a
  // no-op, so a re-apply never throws away the level the loop has settled on.
  function setAgc(p) {
    var next = p && p.on ? p : null;
    var was = st.agc;
    var nextOn = !!next;
    var wasOn = !!was;
    var same =
      nextOn === wasOn && (!next || (next.target === was.target && next.maxDb === was.maxDb));
    if (same) return;
    st.agc = next;
    stopAgc();
    if (!next) {
      if (st.agcDb !== 0) setPreDb(0);
      return;
    }
    setPreDb(clamp(st.agcDb, -next.maxDb, next.maxDb));
    st.agcT = setInterval(agcTick, AGC_TICK);
  }

  function setComp(c, p, t) {
    c.threshold.setTargetAtTime(p.thr, t, 0.05);
    c.knee.setTargetAtTime(p.knee, t, 0.05);
    c.ratio.setTargetAtTime(p.ratio, t, 0.05);
    c.attack.setTargetAtTime(p.att, t, 0.02);
    c.release.setTargetAtTime(p.rel, t, 0.05);
  }

  // ── Makeup lookup ──────────────────────────────────────────────
  // The gain the compressor pair is credited with is derived, never guessed:
  // a steady 1 kHz tone 20 dB under the threshold is rendered through an
  // offline DynamicsCompressor and what comes back describes the compressor
  // itself rather than whatever is playing. Cached per threshold/knee/ratio,
  // max 256 entries.
  //
  // postGain is Boost DIVIDED by that figure, which is what makes 100% Boost
  // level-neutral and a harder-working compressor quieter instead of louder:
  // digging deeper earns a larger denominator. A measurement outside [1, 64]
  // is not believed — that is a render that never settled, or a graph that
  // failed to build — and the analytic estimate stands in its place.
  function estimateMakeup(thr, ratio) {
    // Level the signal sits at at the threshold, back-converted to the factor
    // that would undo it, raised to 0.6 so the compensation stays gentler than
    // the reduction it answers.
    return Math.pow(1 / Math.pow(10, (thr + (0 - thr) / ratio) / 20), 0.6);
  }

  function mkKeyOf(p) {
    return [
      Math.round(p.thr * 2) / 2,
      Math.round(p.knee),
      Math.round(p.ratio * 10) / 10,
    ].join("|");
  }

  function makeupLookup(p, cb) {
    var key = mkKeyOf(p);
    if (st.mkCache.has(key)) {
      cb(st.mkCache.get(key));
      return;
    }
    if (st.mkCache.size >= GR_MAX) {
      st.mkCache.delete(st.mkCache.keys().next().value);
    }
    var thr = clamp(p.thr, -100, 0);
    var knee = clamp(p.knee, 0, 40);
    var ratio = clamp(p.ratio, 1, 20);
    var done = false;
    var finish = function (m) {
      if (done) return;
      done = true;
      st.mkCache.set(key, m);
      cb(m);
    };
    var fallback = function () {
      finish(estimateMakeup(thr, ratio));
    };
    try {
      var OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!OAC) {
        fallback();
        return;
      }
      var n = 32768;
      var skip = 24576; // the compressor needs time to settle before we measure
      var oc = new OAC(1, n, 44100);
      var comp = oc.createDynamicsCompressor();
      comp.threshold.value = thr;
      comp.knee.value = knee;
      comp.ratio.value = ratio;
      comp.attack.value = 0.003;
      comp.release.value = 0.05;
      var amp = Math.pow(10, clamp(thr - 20, -120, -50) / 20);
      var osc = oc.createOscillator();
      osc.frequency.value = 1000;
      var g = oc.createGain();
      g.gain.value = amp;
      osc.connect(g);
      g.connect(comp);
      comp.connect(oc.destination);
      osc.start(0);
      oc.startRendering().then(function (buf) {
        var d = buf.getChannelData(0);
        var sum = 0;
        var count = 0;
        for (var i = skip; i < n; i++) {
          sum += d[i] * d[i];
          count++;
        }
        var measured = Math.sqrt(sum / count) / (amp / Math.SQRT2);
        if (!isFinite(measured) || measured < 1 || measured > 64) fallback();
        else finish(measured);
      }).catch(fallback);
    } catch (_) {
      fallback();
    }
  }

  // ── Commands ───────────────────────────────────────────────────
  function apply(p) {
    var ctx = ensureCtx();
    if (!ctx) {
      setAgc(null);
      post(state());
      return;
    }
    var v = pickVideo();
    if (!v) {
      setAgc(null);
      post(state());
      return;
    }
    if (isTainted(v)) {
      st.broken = "taint";
      setAgc(null);
      post(state());
      return;
    }
    if (!buildChain(v)) {
      setAgc(null);
      post(state());
      return;
    }
    st.lastParams = p;
    st.mono = !!p.mono;
    connectMonoPath();
    var now = ctx.currentTime;
    var comp = p.comp !== false;
    var levOn = !!(comp && p.lev && p.lev.on);
    var flat = { on: false, thr: 0, knee: 0, ratio: 1, att: 0.003, rel: 0.25 };
    var lev = levOn ? p.lev : flat;
    setComp(st.lev, lev, now);
    // Compressor off leaves the limiter wide open (ratio 1) too, so the stream
    // passes at its natural dynamics rather than through a hard ceiling.
    var lim = comp && p.lim ? p.lim : flat;
    var boost = clamp(p.boost || 1, 0.25, 6);
    // Boost is protection-first: the harder it pushes, the lower the ceiling
    // sits, so the extra volume arrives with the spikes already caught.
    var limThr = comp && boost > 1 ? lim.thr - 20 * Math.log10(boost) : lim.thr;
    var limP = {
      thr: clamp(limThr, -100, 0),
      knee: lim.knee,
      ratio: lim.ratio,
      att: lim.att,
      rel: lim.rel,
    };
    setComp(st.lim, limP, now);
    var bands = p.eq && p.eq.bands ? p.eq.bands : [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (var i = 0; i < 9; i++) {
      st.eq[i].gain.setTargetAtTime(clamp(bands[i] || 0, -12, 12), now, 0.05);
    }
    var seq = ++st.applySeq;
    var setPost = function (factor) {
      if (!st.ctx || !st.post || seq !== st.applySeq) return;
      st.post.gain.setTargetAtTime(clamp(factor, 0.05, 8), st.ctx.currentTime, 0.05);
    };
    // Boost divided by the credited gain — see the makeup lookup above.
    makeupLookup(limP, function (limMakeup) {
      if (seq !== st.applySeq) return;
      var credited = clamp(limMakeup, 1, 64);
      if (!levOn) {
        setPost(boost / credited);
        return;
      }
      makeupLookup(lev, function (levMakeup) {
        setPost(boost / clamp(credited * clamp(levMakeup, 1, 64), 1, 64));
      });
    });
    if (ctx.state === "suspended") ctx.resume().catch(noop);
    setAgc(p.agc);
    st.broken = null;
    post(state());
  }

  function bypass() {
    st.lastParams = null;
    setAgc(null);
    if (!st.ctx) {
      post(state());
      return;
    }
    st.srcOf.forEach(function (node) {
      try { node.disconnect(); } catch (_) {}
      try { node.connect(st.ctx.destination); } catch (_) {}
    });
    post(state());
  }

  function meter(on) {
    if (st.meterT) {
      clearInterval(st.meterT);
      st.meterT = 0;
    }
    if (!on) return;
    st.loudPow.length = 0;
    st.meterT = setInterval(function () {
      var n = st.ana ? st.ana.fftSize : 2048;
      var rms = 0;
      var peak = 0;
      var grDb = 0;
      var lufs = -100;
      if (st.ana && st.ctx && st.ctx.state === "running") {
        var td = new Float32Array(n);
        st.ana.getFloatTimeDomainData(td);
        var sum = 0;
        for (var i = 0; i < n; i++) {
          var a = td[i] < 0 ? -td[i] : td[i];
          if (a > peak) peak = a;
          sum += td[i] * td[i];
        }
        rms = Math.sqrt(sum / n);
        // Both halves of the pair, so the overlay shows total gain reduction.
        grDb = (st.lev ? st.lev.reduction : 0) + (st.lim ? st.lim.reduction : 0);
        var pw = kPower();
        if (pw >= 0) {
          st.loudPow.push(pw);
          while (st.loudPow.length > LOUD_WINDOW) st.loudPow.shift();
        }
        if (st.loudPow.length) {
          var avg = 0;
          for (var j = 0; j < st.loudPow.length; j++) avg += st.loudPow[j];
          lufs = loudnessFrom(avg / st.loudPow.length);
        }
      }
      post({ type: "meter", rms: rms, peak: peak, gr: grDb, lufs: lufs });
    }, 66);
  }

  function watch() {
    if (st.watchT) return;
    st.watchT = setInterval(function () {
      if (!st.lastParams) return;
      var v = pickVideo();
      if (!v) return;
      if (v !== st.video || !st.video || !st.video.isConnected) apply(st.lastParams);
    }, 1500);
  }

  function state() {
    return {
      type: "state",
      ok: !st.broken,
      err: st.broken || null,
      hasVideo: !!st.video,
      ctxState: st.ctx ? st.ctx.state : "none",
      sampleRate: st.ctx ? st.ctx.sampleRate : 0,
      running: !!st.lastParams,
    };
  }

  window.addEventListener(CMD, function (e) {
    var d = e.detail || {};
    try {
      if (d.cmd === "apply") apply(d.params || {});
      else if (d.cmd === "bypass") bypass();
      else if (d.cmd === "meter") meter(!!d.on);
      else if (d.cmd === "ping") post(state());
    } catch (_) {
      st.broken = "error";
      post(state());
    }
  });

  watch();
  post(state());
})();
