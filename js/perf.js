// Performance adaptation (batch 5, true GPU timing batch 6): pure
// logic, unit-tested with fake timings / fake GL. The preview
// raytracer costs ~pixels, so pass time scales with scale^2; the
// adaptive controller uses that to pick an internal resolution scale
// that keeps interaction passes near a frame budget, with hysteresis
// + clamped steps so it cannot oscillate.
//
// Batch-5 QA lesson: CPU submit time around previewSample read
// 0.0-0.6 ms/pass because GPU work is async, so Auto calibration never
// shrank. Pass times fed here must be real GPU times: timer queries
// (EXT_disjoint_timer_query_webgl2) where available, else an
// occasional gl.finish() sync sample. The meter labels the source.

export const PERF_DEFAULTS = Object.freeze({
  auto: true,          // adaptive preview scale on by default
  scale: 1,            // user ceiling/base: 0.5 Fast, 1 Normal, 1.6 Sharp
  meter: true,         // pass-ms / resolution readout in the status bar
});

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* Hostile/corrupt persisted settings -> safe values. */
export function sanitizePerfSettings(raw) {
  const out = { ...PERF_DEFAULTS };
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.auto === 'boolean') out.auto = raw.auto;
  if (typeof raw.meter === 'boolean') out.meter = raw.meter;
  const s = Number(raw.scale);
  if (Number.isFinite(s)) out.scale = [0.5, 1, 1.6].includes(s) ? s : clamp(s, 0.25, 2);
  return out;
}

export function createPerfState() {
  return {
    emaPassMs: 0,        // EMA of one full-tier preview pass (GPU time)
    emaInteractMs: 0,    // EMA of interaction-tier passes (cheaper: not
                         // comparable, kept separate batch 7)
    lastPassMs: 0,
    passes: 0,
    sppRate: 0,          // EMA samples/sec while refining
    autoScale: 1,        // adaptive multiplier, 0.25..1 of user ceiling
    sinceAdjust: 99,     // passes since last scale change (cooldown)
    interacting: new Set(),
    benchmarked: false,
    timingSource: null,  // 'gpu' (timer query) | 'sync' (finish sample)
    targetMs: 16.7,      // interaction frame budget; phones get 33.3
    recentFullMs: [],    // last few full-tier pass times (probe outcome)
    recoveryBlockedUntil: 0, // timestamp; a failed probe backs off
    probePrevScale: 0,   // autoScale before an in-flight recovery probe
  };
}

export function notePassTime(perf, ms, source, opts = {}) {
  if (!Number.isFinite(ms) || ms < 0) return perf.emaPassMs;
  const capped = Math.min(ms, 1000); // tab-switch hiccups must not poison EMA
  perf.lastPassMs = capped;
  if (source === 'gpu' || source === 'sync') perf.timingSource = source;
  if (capped > 0) {
    const rate = 1000 / capped;
    // Owner QA batch 6: meter swung 8.3-51 ms idle. Heavier smoothing
    // (alpha 0.18 -> 0.08, spp/s 0.2 -> 0.08) after calibration.
    perf.sppRate = perf.sppRate === 0 ? rate : perf.sppRate * 0.92 + rate * 0.08;
  }
  if (opts.interacting) {
    // Interaction passes run at reduced res + cheaper shader tier:
    // feeding them into the full-tier EMA made Auto scale UP while
    // dragging, then overshoot on release (owner: 1019px, 51 ms).
    perf.sinceAdjust++; // cooldown counts interaction passes too
    const a = perf.emaInteractMs === 0 ? 1 : 0.12;
    perf.emaInteractMs = perf.emaInteractMs * (1 - a) + capped * a;
    return perf.emaInteractMs;
  }
  perf.passes++;
  perf.sinceAdjust++;
  perf.recentFullMs.push(capped);
  if (perf.recentFullMs.length > 6) perf.recentFullMs.shift();
  // First samples weigh more so first-load calibration converges fast.
  const alpha = perf.passes <= 4 ? 0.5 : 0.08;
  perf.emaPassMs = perf.emaPassMs === 0 ? capped
    : perf.emaPassMs * (1 - alpha) + capped * alpha;
  return perf.emaPassMs;
}

/* Decide a new autoScale from measured pass time.
   targetMs: interaction frame budget for one pass.
   Returns the (possibly unchanged) scale. Hysteresis: inside
   [0.75x, 1.3x] of target we hold; steps clamp to 0.65x..1.35x and a
   cooldown of several passes separates changes. Scale only ever
   shrinks below the user ceiling (<=1), never above it. */
export function adaptScale(perf, { targetMs = perf.targetMs || 16.7, interacting = false } = {}) {
  if (!perf.emaPassMs || perf.passes < 3) return perf.autoScale;
  if (perf.sinceAdjust < 12) return perf.autoScale; // longer cooldown (batch 7)
  // While interacting, judge by interaction-tier passes (owner drag:
  // 5-10 ms = healthy); the full-tier EMA (31 ms) would shrink the
  // scale mid-drag for no reason. Idle judges full-tier passes.
  const refMs = interacting
    ? (perf.emaInteractMs || perf.emaPassMs * 0.38)
    : perf.emaPassMs;
  const ratio = refMs / targetMs;
  // Idle refinement may run slower passes (it is progressive): owner
  // Mac idles ~34 ms at 755px and refines in ~0.35 s, which is fine;
  // only shrink idle when passes are truly heavy. Scale UP only from
  // idle full-tier readings, in small steps — never while interacting
  // (cheap interaction passes caused release overshoot, batch-6 QA).
  const hi = interacting ? 1.3 : 2.6;
  const lo = 0.55;
  let next = perf.autoScale;
  if (ratio > hi) {
    next = perf.autoScale * clamp(Math.sqrt(1 / ratio), 0.7, 0.92);
  } else if (!interacting && ratio < lo && perf.autoScale < 1) {
    next = perf.autoScale * clamp(Math.sqrt(lo / Math.max(ratio, 0.05)), 1.04, 1.12);
  }
  next = clamp(next, 0.25, 1);
  // Ignore sub-6% wiggles: resizing the canvas costs a realloc + reset
  // and made the idle resolution swing 301-1050px in owner QA.
  if (Math.abs(next - perf.autoScale) / perf.autoScale < 0.06) return perf.autoScale;
  perf.autoScale = next;
  perf.sinceAdjust = 0;
  return perf.autoScale;
}

/* Idle upscale recovery (batch 8 bug fix). Batch-7 owner QA: after
   keyboard orbit / drags the internal resolution stuck at 304x228,
   then 270x202, forever. Root cause: adaptScale only scales up when
   ema < 0.55x target (~9 ms), but at the degraded scale passes were
   20 ms (ratio 1.2, inside the hold deadband), and at the spp cap no
   new passes run at all, so nothing ever re-judged. The preview was
   stable-degraded.
   Fix: when Ready at idle, probe upward in <=1.12x steps whenever the
   PREDICTED pass time at the next scale (cost ~ scale^2) fits the
   idle budget (2.6x target, same threshold adaptScale uses to shrink
   idle). Each probe re-renders and measures; noteRecoveryOutcome
   reverts + backs off if real passes overshoot. Owner numbers:
   20 ms at 304px -> steps predict 25/31/39 ms, stopping near the
   original 434px instead of sticking at 304. */
export function idleBudgetMs(perf) {
  return (perf.targetMs || 16.7) * 2.6;
}
export function idleRecoveryPlan(perf, {
  interacting = false, hidden = false, ready = true, auto = true, now = 0,
} = {}) {
  const hold = (reason) => ({ step: false, reason, nextScale: perf.autoScale, predictedMs: 0 });
  if (!auto) return hold('manual');
  if (interacting) return hold('interacting');
  if (hidden) return hold('hidden');
  if (!ready) return hold('refining');
  if (perf.autoScale >= 0.999) return hold('ceiling');
  if (!perf.emaPassMs || perf.passes < 3) return hold('no-data');
  if (now && perf.recoveryBlockedUntil > now) return hold('backoff');
  const stepF = Math.min(1.12, 1 / perf.autoScale);
  const nextScale = clamp(perf.autoScale * stepF, 0.25, 1);
  if (nextScale - perf.autoScale < 0.01) return hold('ceiling');
  const predictedMs = perf.emaPassMs * stepF * stepF;
  if (predictedMs > idleBudgetMs(perf)) return hold('no-headroom');
  return { step: true, reason: 'probe', nextScale, predictedMs };
}
/* Judge a finished probe from the median of recent full-tier passes
   (EMA alpha 0.08 is too slow to reflect the new scale). Overshoot
   beyond 1.25x idle budget reverts to the pre-probe scale and backs
   off for a minute; anything else keeps the step. Returns the scale
   the app should apply (unchanged when keeping). */
export function noteRecoveryOutcome(perf, now = 0) {
  const prev = perf.probePrevScale;
  perf.probePrevScale = 0;
  if (!prev) return perf.autoScale;
  const recent = perf.recentFullMs.slice(-4).sort((a, b) => a - b);
  if (!recent.length) return perf.autoScale;
  const median = recent[Math.floor(recent.length / 2)];
  if (median > idleBudgetMs(perf) * 1.25) {
    perf.autoScale = clamp(prev, 0.25, 1);
    perf.recoveryBlockedUntil = (now || 0) + 60000;
    perf.sinceAdjust = 0;
  }
  return perf.autoScale;
}

/* Interaction-mode caps: while dragging/scrubbing we trade samples and
   pixels for frame rate; on release the app restores full scale and
   refines to Quality (never stuck at the interaction cap). */
export function interactionCaps(perf) {
  // Keep batch-5 QA-proven 0.62 scale / 2 spp; drop to 0.5 / 1 spp only
  // when a pass is well over the frame budget (28 ms at 60 fps target,
  // ~57 ms at the 30 fps phone target).
  const refMs = perf.emaInteractMs || perf.emaPassMs;
  const slow = refMs > (perf.targetMs || 16.7) * 1.7;
  return {
    maxSamples: slow ? 1 : 2,
    scaleFactor: slow ? 0.5 : 0.62,
  };
}

export function beginInteraction(perf, source) {
  const was = perf.interacting.size > 0;
  perf.interacting.add(String(source || 'drag'));
  return !was; // true if this started interaction mode
}
export function endInteraction(perf, source) {
  perf.interacting.delete(String(source || 'drag'));
  return perf.interacting.size === 0; // true if interaction mode ended
}
export function isInteracting(perf) { return perf.interacting.size > 0; }

/* First-load calibration: from the first few measured passes at the
   current scale, jump straight to the scale predicted for the target
   instead of stepping down over many gestures. One-shot. */
export function calibrateFromBenchmark(perf, targetMs = perf.targetMs || 16.7) {
  if (perf.benchmarked || !perf.emaPassMs) return perf.autoScale;
  perf.benchmarked = true;
  const ratio = perf.emaPassMs / targetMs;
  if (ratio <= 1.3) return perf.autoScale;
  perf.autoScale = clamp(Math.sqrt(1 / ratio), 0.25, 1);
  perf.sinceAdjust = 0;
  return perf.autoScale;
}

/* Estimated interaction frame rate from GPU pass time: one pass per
   frame while dragging (capped at display-ish 120). */
export function fpsEstimate(perf, interacting = false) {
  const ms = interacting && perf.emaInteractMs ? perf.emaInteractMs : perf.emaPassMs;
  if (!ms) return 0;
  return Math.min(120, 1000 / ms);
}

export function formatPerfMeter(perf, w, h, interacting) {
  const ema = interacting && perf.emaInteractMs ? perf.emaInteractMs : perf.emaPassMs;
  if (!ema) return '';
  const ms = ema < 10 ? ema.toFixed(1) : Math.round(ema);
  const src = perf.timingSource ? ` (${perf.timingSource})` : '';
  const fps = fpsEstimate(perf, interacting);
  const fpsTxt = fps ? ` · ~${fps >= 10 ? Math.round(fps) : fps.toFixed(1)} fps` : '';
  const rate = perf.sppRate ? ` · ${perf.sppRate >= 10 ? Math.round(perf.sppRate) : perf.sppRate.toFixed(1)} spp/s` : '';
  return `${ms} ms/pass${src} · ${w}×${h}${fpsTxt}${rate}${interacting ? ' · fast' : ''}`;
}

/* GPU pass timer (batch 6). Wraps EXT_disjoint_timer_query_webgl2:
   begin/end around a preview pass, poll() harvests finished queries
   without stalling. Guards: disjoint events invalidate everything in
   flight; at most MAX_PENDING queries queue (extra passes untimed);
   results are nanoseconds. Without the extension source='sync' and
   the caller occasionally times a pass with gl.finish() instead.
   gl is injected so unit tests can fake it. */
export function createGpuTimer(gl) {
  const ext = gl && typeof gl.getExtension === 'function'
    ? gl.getExtension('EXT_disjoint_timer_query_webgl2') : null;
  const MAX_PENDING = 4;
  const pending = [];
  let active = null;
  return {
    source: ext ? 'gpu' : 'sync',
    get pendingCount() { return pending.length; },
    begin() {
      if (!ext || active || pending.length >= MAX_PENDING) return false;
      try {
        active = gl.createQuery();
        gl.beginQuery(ext.TIME_ELAPSED_EXT, active);
        return true;
      } catch { active = null; return false; }
    },
    end() {
      if (!ext || !active) return false;
      try {
        gl.endQuery(ext.TIME_ELAPSED_EXT);
        pending.push(active);
      } catch { /* query lost; drop it */ }
      active = null;
      return true;
    },
    /* Returns array of finished pass times in ms (oldest first). */
    poll() {
      if (!ext || !pending.length) return [];
      try {
        if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
          // Clock disjoint (power/context event): every in-flight
          // result is garbage. Discard, never feed the EMA.
          for (const q of pending) gl.deleteQuery(q);
          pending.length = 0;
          return [];
        }
      } catch { return []; }
      const out = [];
      while (pending.length) {
        const q = pending[0];
        let ready = false;
        try { ready = !!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE); }
        catch { ready = true; }
        if (!ready) break;
        pending.shift();
        try {
          const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
          if (Number.isFinite(ns) && ns >= 0) out.push(ns / 1e6);
        } catch { /* invalid result: skip */ }
        try { gl.deleteQuery(q); } catch { /* ignore */ }
      }
      return out;
    },
  };
}
