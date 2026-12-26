// Performance adaptation (batch 5): pure logic, unit-tested with fake
// timings. The preview raytracer costs ~pixels, so pass time scales with
// scale^2; the adaptive controller uses that to pick an internal
// resolution scale that keeps interaction passes near a frame budget,
// with hysteresis + clamped steps so it cannot oscillate.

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
    emaPassMs: 0,        // EMA of one previewSample pass (submit time)
    lastPassMs: 0,
    passes: 0,
    sppRate: 0,          // EMA samples/sec while refining
    autoScale: 1,        // adaptive multiplier, 0.25..1 of user ceiling
    sinceAdjust: 99,     // passes since last scale change (cooldown)
    interacting: new Set(),
    benchmarked: false,
  };
}

export function notePassTime(perf, ms) {
  if (!Number.isFinite(ms) || ms < 0) return perf.emaPassMs;
  const capped = Math.min(ms, 1000); // tab-switch hiccups must not poison EMA
  perf.lastPassMs = capped;
  perf.passes++;
  perf.sinceAdjust++;
  // First samples weigh more so first-load calibration converges fast.
  const alpha = perf.passes <= 4 ? 0.5 : 0.18;
  perf.emaPassMs = perf.emaPassMs === 0 ? capped
    : perf.emaPassMs * (1 - alpha) + capped * alpha;
  if (capped > 0) {
    const rate = 1000 / capped;
    perf.sppRate = perf.sppRate === 0 ? rate : perf.sppRate * 0.8 + rate * 0.2;
  }
  return perf.emaPassMs;
}

/* Decide a new autoScale from measured pass time.
   targetMs: interaction frame budget for one pass.
   Returns the (possibly unchanged) scale. Hysteresis: inside
   [0.75x, 1.3x] of target we hold; steps clamp to 0.65x..1.35x and a
   cooldown of several passes separates changes. Scale only ever
   shrinks below the user ceiling (<=1), never above it. */
export function adaptScale(perf, { targetMs = 16.7, interacting = false } = {}) {
  if (!perf.emaPassMs || perf.passes < 3) return perf.autoScale;
  if (perf.sinceAdjust < 6) return perf.autoScale;
  const ratio = perf.emaPassMs / targetMs;
  // Idle refinement may run slower passes (it is progressive), but a
  // very slow pass still hurts slider feedback between gestures.
  const hi = interacting ? 1.3 : 2.6;
  const lo = interacting ? 0.45 : 0.3;
  let next = perf.autoScale;
  if (ratio > hi) {
    next = perf.autoScale * clamp(Math.sqrt(1 / ratio), 0.65, 0.92);
  } else if (ratio < lo && perf.autoScale < 1) {
    next = perf.autoScale * clamp(Math.sqrt(lo / Math.max(ratio, 0.05)), 1.05, 1.35);
  }
  next = clamp(next, 0.25, 1);
  // Ignore sub-4% wiggles: resizing the canvas costs a realloc + reset.
  if (Math.abs(next - perf.autoScale) / perf.autoScale < 0.04) return perf.autoScale;
  perf.autoScale = next;
  perf.sinceAdjust = 0;
  return perf.autoScale;
}

/* Interaction-mode caps: while dragging/scrubbing we trade samples and
   pixels for frame rate; on release the app restores full scale and
   refines to Quality (never stuck at the interaction cap). */
export function interactionCaps(perf) {
  const slow = perf.emaPassMs > 28;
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
export function calibrateFromBenchmark(perf, targetMs = 16.7) {
  if (perf.benchmarked || !perf.emaPassMs) return perf.autoScale;
  perf.benchmarked = true;
  const ratio = perf.emaPassMs / targetMs;
  if (ratio <= 1.3) return perf.autoScale;
  perf.autoScale = clamp(Math.sqrt(1 / ratio), 0.25, 1);
  perf.sinceAdjust = 0;
  return perf.autoScale;
}

export function formatPerfMeter(perf, w, h, interacting) {
  if (!perf.emaPassMs) return '';
  const ms = perf.emaPassMs < 10 ? perf.emaPassMs.toFixed(1) : Math.round(perf.emaPassMs);
  const rate = perf.sppRate ? ` · ${perf.sppRate >= 10 ? Math.round(perf.sppRate) : perf.sppRate.toFixed(1)} spp/s` : '';
  return `${ms} ms/pass · ${w}×${h}${rate}${interacting ? ' · fast' : ''}`;
}
