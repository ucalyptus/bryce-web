import {
  generateTerrain, blur, sharpen, erode, invert, addNoise, quantize, normalize,
  applyBrush, sampleBilinear, toBytes16, resizeHeightmap, clamp01, TERRAIN_PRESETS,
} from './terrain.js?v=8';
import {
  OBJ, KIND_BY_TYPE, KIND_INFO, MATERIAL_PRESETS, SKY_PRESETS, materialFromPreset,
  skyFromPreset, makeDefaultScene, makeObject, terrainHeightAt, terrainHeightAtObject,
  hex, rgbToHex, rgbCss,
  DEMO_SCENES, makeDemoScene, makeSurpriseScene, TEX_MODES,
  TERRAIN_GRADIENT_PRESETS, gradientFromPreset, gradientColorAt,
} from './presets.js?v=8';
import {
  BryceRenderer, cameraBasis, objectPoint, haltonJitter, rayFromCamera, projectPointMode,
  orbitDegreesPerPixel, clampLat, regionRect,
} from './gl-renderer.js?v=8';
import {
  serializeScene, deserializeScene, encodeSceneForUrl, decodeSceneFromUrl,
  MAX_OBJECTS, MAX_LIGHTS, MAX_TEXTURES, MAX_TEXTURE_CHARS, MAX_GRADIENT_STOPS,
  MAX_CAMERA_SLOTS, MAX_TERRAINS, sanitizeSky, zipStore,
} from './scene-io.js?v=8';
import {
  createPerfState, notePassTime, adaptScale, interactionCaps,
  beginInteraction, endInteraction, isInteracting,
  calibrateFromBenchmark, sanitizePerfSettings, formatPerfMeter,
  idleRecoveryPlan, noteRecoveryOutcome,
} from './perf.js?v=8';

const $ = (id) => document.getElementById(id);
const NOLOOP = new URLSearchParams(location.search).has('norender');
const NOGL = new URLSearchParams(location.search).has('nogl');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const BUILD_LABEL = 'Batch 8'; // keep in sync with ?v= asset URLs

let scene = makeDefaultScene();
const state = {
  selected: null,
  palette: 'create',
  displayMode: 'bitmap',
  createInView: false,
  maxSamples: 32,
  quality: 24,
  previewScale: 1,
  previewAuto: true,
  perfMeter: true,
  snap: false,
  renderRegion: { on: false, x: 25, y: 25, w: 50, h: 50 }, // batch 8 overlay
  dirty: false,
  busy: false,
  job: null,
  undo: [],
  redo: [],
};

/* Perf settings persist locally (not in scene files). */
const perfSettings = (() => {
  try { return sanitizePerfSettings(JSON.parse(localStorage.getItem('bryce-web-perf') || 'null')); }
  catch { return sanitizePerfSettings(null); }
})();
state.previewAuto = perfSettings.auto;
state.previewScale = perfSettings.scale;
state.perfMeter = perfSettings.meter;
function savePerfSettings() {
  try {
    localStorage.setItem('bryce-web-perf', JSON.stringify({
      auto: state.previewAuto, scale: state.previewScale, meter: state.perfMeter,
    }));
  } catch { /* private mode */ }
}
const perf = createPerfState();
// Phones: 30 fps interaction target (batch 6) — chasing 60 on a phone
// GPU just shrinks the preview to mush; 33 ms/pass still feels direct.
try {
  if (window.matchMedia('(pointer: coarse)').matches || window.innerWidth < 700) perf.targetMs = 33.3;
} catch { /* keep 60 fps target */ }
let lastActivityAt = performance.now();

const canvas = $('gl');
const overlay = $('overlay');
let renderer = null;
let isSoftware = false;
try {
  if (NOGL) throw new Error('skipped with ?nogl');
  renderer = new BryceRenderer(canvas);
  // software rasterizers (SwiftShader, llvmpipe) need a much smaller preview
  const gl = renderer.gl;
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const rname = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  isSoftware = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(rname);
  state.maxSamples = state.quality;
  renderer.onTexturesChanged = () => touch();
} catch (err) {
  console.error(err);
  const body = $('palette-body');
  if (body) {
    body.innerHTML = `<div class="hint" style="color:#900"><b>WebGL 2 failed to start.</b><br>${esc(err.message)}</div>`;
  }
}

/* =====================================================================
   small helpers
   ===================================================================== */
function getSelected() { return scene.objects.find((o) => o.id === state.selected) || null; }
function terrainObjects() { return scene.objects.filter((o) => o.type === OBJ.terrain); }
function terrainOf(o) {
  if (!o) return null;
  if (!o.terrain || !o.terrain.data) {
    o.terrain = { size: scene.terrainMap.size, data: scene.terrainMap.data,
      bytes: scene.terrainMap.bytes, gradient: scene.terrainGradient };
  }
  return o.terrain;
}
function selectedTerrain() {
  const sel = getSelected();
  return (sel && sel.type === OBJ.terrain) ? sel : (terrainObjects()[0] || null);
}
/* Legacy scene-level mirrors follow the first terrain (old files/tools). */
function syncLegacyTerrain() {
  const first = terrainObjects()[0];
  if (!first) return;
  const map = terrainOf(first);
  scene.terrainMap = { size: map.size, data: map.data, bytes: map.bytes };
  if (map.gradient) scene.terrainGradient = map.gradient;
  syncTerrainColors();
}
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, 2200);
}
function download(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
}
function range(label, attr, name, value, min, max, step, dec = 2, suffix = '') {
  return `<label class="slider">${label}<span class="srow"><input type="range" ${attr}="${name}" min="${min}" max="${max}" step="${step}" value="${value}"><span class="val">${Number(value).toFixed(dec)}${suffix}</span></span></label>`;
}
function colorRow(label, attr, name, rgb) {
  return `<div class="color-row"><span>${label}</span><input type="color" ${attr}="${name}" value="${rgbToHex(rgb)}"></div>`;
}
function restOffset(o) {
  switch (o.kind) {
    case 'tree': return o.scale[1] * 0.95;
    case 'rock': return o.scale[1] * 0.8;
    case 'plane': return 0.04;
    case 'disc': return 0.05;
    case 'picture': return o.scale[1];
    case 'light': return 1.0;
    default: return o.scale[1];
  }
}
function dot3(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function sub3(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }

/* =====================================================================
   undo
   ===================================================================== */
const UNDO_LIMIT = 50;
function pushUndo(snapshot) {
  try {
    state.undo.push(snapshot || structuredClone(scene));
    if (state.undo.length > UNDO_LIMIT) state.undo.shift();
    state.redo.length = 0;
  } catch (e) { /* ignore */ }
}
function restoreScene(next, label) {
  scene = next;
  scene.anim.playing = false;
  if (!scene.objects.some((o) => o.id === state.selected)) state.selected = null;
  buildTimeline();
  resizeViewport();
  renderPalette();
  changed();
  toast(label);
}
function undo() {
  if (!state.undo.length) { toast('Nothing to undo'); return; }
  state.redo.push(structuredClone(scene));
  restoreScene(state.undo.pop(), 'Undo');
}
function redo() {
  if (!state.redo.length) { toast('Nothing to redo'); return; }
  state.undo.push(structuredClone(scene));
  restoreScene(state.redo.pop(), 'Redo');
}
/* Slider / color edits: capture one snapshot at gesture start, commit it
   as a single undo step when the gesture ends (change event). */
let editSnapshot = null;
function beginEditCapture(e) {
  const t = e.target;
  if (!t || (t.tagName !== 'INPUT' && t.tagName !== 'SELECT')) return;
  if (editSnapshot) return;
  try { editSnapshot = { snap: structuredClone(scene), json: serializeScene(scene) }; } catch { editSnapshot = null; }
}
function endEditCapture() {
  if (!editSnapshot) return;
  const { snap, json } = editSnapshot;
  editSnapshot = null;
  if (serializeScene(scene) !== json) pushUndo(snap);
}

/* =====================================================================
   render loop / changed state
   ===================================================================== */
let rafId = 0, sampleIdx = 0, resetFlag = true;

function touch() {
  resetFlag = true;
  if (NOLOOP) { updateStatus(); return; }
  if (!rafId && !state.busy) rafId = requestAnimationFrame(loop);
  updateStatus();
}
let autosaveTimer = 0, autosaveWarned = false;
/* QA-safety snapshot + autosave history (batch 8): batch-7 QA in the
   owner's browser altered the autosaved scene (sky reset, object
   lost) with no way back. Snapshot slot is explicit; previous
   autosave rotates at most every 10 minutes so a whole QA/testing
   session cannot overwrite the pre-session scene. */
const SNAPSHOT_KEY = 'bryce-web-snapshot';
const AUTOSAVE_PREV_KEY = 'bryce-web-autosave-prev';
function snapshotScene() {
  try {
    localStorage.setItem(SNAPSHOT_KEY, serializeScene(scene));
    localStorage.setItem(SNAPSHOT_KEY + '-at', new Date().toISOString());
    toast('Scene snapshot saved (File → Restore Snapshot)');
  } catch (e) { toast('Snapshot failed (browser storage full)'); }
}
async function restoreStoredScene(key, label) {
  let raw = null, at = '';
  try { raw = localStorage.getItem(key); at = localStorage.getItem(key + '-at') || ''; } catch (e) { /* ignore */ }
  if (!raw) { toast('No ' + label.toLowerCase() + ' saved yet'); return; }
  if (!await confirmReplace('Restoring the ' + label.toLowerCase())) return;
  try {
    loadSceneObject(deserializeScene(raw), label + ' restored' + (at ? ' (' + at.slice(0, 16).replace('T', ' ') + ')' : ''));
  } catch (err) { console.error(err); toast('Could not restore ' + label.toLowerCase()); }
}
function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    try {
      const next = serializeScene(scene);
      const prev = localStorage.getItem('bryce-web-autosave');
      const prevAt = Date.parse(localStorage.getItem(AUTOSAVE_PREV_KEY + '-at') || '') || 0;
      if (prev && prev !== next && Date.now() - prevAt > 10 * 60 * 1000) {
        localStorage.setItem(AUTOSAVE_PREV_KEY, prev);
        localStorage.setItem(AUTOSAVE_PREV_KEY + '-at', new Date().toISOString());
      }
      localStorage.setItem('bryce-web-autosave', next);
      localStorage.setItem('bryce-web-autosave-at', new Date().toISOString());
    } catch (e) {
      // quota (big embedded textures) / private mode: warn once, don't spam
      if (!autosaveWarned) {
        autosaveWarned = true;
        toast('Autosave failed (browser storage full — embedded textures are large). Save the scene file to keep it.');
      }
    }
  }, 600);
}
/* Progressive preview always refines to the Quality setting, even on
   software GL (batch-2 QA: preview stuck at 2 spp after orbiting).
   Software GL just takes one sample per frame instead of a time budget. */
function previewTarget() {
  // Interaction cap is temporary: endInteractionMode restores Quality,
  // so the preview can never stick at the cap (batch-2 regression).
  if (isInteracting(perf) && !scene.anim.playing) return interactionCaps(perf).maxSamples;
  return Math.max(1, state.quality);
}
function beginInteractionMode(source) {
  lastActivityAt = performance.now();
  if (beginInteraction(perf, source)) {
    resizeViewport(); // smaller internal canvas while dragging/scrubbing
    state.maxSamples = previewTarget();
    touch();
  }
}
function endInteractionMode(source) {
  lastActivityAt = performance.now();
  if (endInteraction(perf, source)) {
    resizeViewport(); // restore full/adaptive scale
    if (!scene.anim.playing) state.maxSamples = Math.max(1, state.quality);
    touch(); // refine to Quality from the interaction cap
    scheduleIdleRecovery(); // batch 8: probe back up once refined
  }
}
/* Idle upscale recovery (batch 8): at the spp cap no passes run, so
   adaptScale never re-judges and a shrunk preview stuck degraded
   (owner QA: 304x228 -> 270x202 forever). After refine completes,
   probe one <=1.12x step up if predicted pass time fits the idle
   budget, re-render, judge the outcome, repeat with a cooldown. */
let idleRecoveryTimer = 0;
function scheduleIdleRecovery(delay = 900) {
  clearTimeout(idleRecoveryTimer);
  idleRecoveryTimer = setTimeout(runIdleRecovery, delay);
}
function runIdleRecovery() {
  idleRecoveryTimer = 0;
  if (!state.previewAuto || isSoftware || state.busy || scene.anim.playing) return;
  if (typeof document !== 'undefined' && document.hidden) return; // resume on visibilitychange
  if (state.displayMode === 'wireframe') return;
  const ready = sampleIdx >= Math.max(1, state.maxSamples);
  if (!ready) { scheduleIdleRecovery(700); return; } // wait for refine
  harvestGpuTimes();
  if (perf.probePrevScale) {
    const before = perf.autoScale;
    noteRecoveryOutcome(perf, performance.now());
    if (perf.autoScale !== before) { // probe overshot: revert + refine
      resizeViewport(); resetFlag = true; touch(); return;
    }
  }
  const plan = idleRecoveryPlan(perf, {
    interacting: isInteracting(perf), ready: true, auto: state.previewAuto,
    hidden: typeof document !== 'undefined' && document.hidden,
    now: performance.now(),
  });
  if (!plan.step) return;
  perf.probePrevScale = perf.autoScale;
  perf.autoScale = plan.nextScale;
  perf.sinceAdjust = 0;
  resizeViewport();
  resetFlag = true;
  state.maxSamples = Math.max(1, state.quality);
  touch(); // re-render at the probed scale; loop completion reschedules
}
const interactionTimers = new Map();
function pulseInteraction(source, ms = 220) {
  // Wheel / keyboard / slider-arrow gestures have no pointerup: enter
  // interaction mode now, leave it shortly after the last event.
  // Per-source timers (batch-7 fix): one shared debounce meant a second
  // source overwrote the first source's end timer, leaving it in the
  // interacting set forever — owner QA: keyboard orbit stuck at
  // 301x226 blurry until a mouse drag-release cleared it.
  beginInteractionMode(source);
  clearTimeout(interactionTimers.get(source));
  interactionTimers.set(source, setTimeout(() => {
    interactionTimers.delete(source);
    endInteractionMode(source);
  }, ms));
}
function clearInteractionTimers() {
  for (const t of interactionTimers.values()) clearTimeout(t);
  interactionTimers.clear();
}
function changed(opts = {}) {
  lastActivityAt = performance.now();
  if (state.previewAuto) resizeViewport(); // apply any pending adaptive scale
  if (!scene.anim.playing) state.maxSamples = previewTarget();
  // Camera-only moves (orbit/pan/zoom/keyboard camera) autosave but do
  // NOT mark the scene dirty: batch-5 QA found demo loading prompting
  // "unsaved changes" after merely orbiting (batch 6 fix).
  if (!opts.cameraOnly) state.dirty = true;
  scheduleAutosave();
  touch();
}
function cameraChanged() { changed({ cameraOnly: true }); }
function renderToViewport() {
  if (!renderer) { toast('WebGL 2 is not available, cannot render'); return; }
  if (state.displayMode === 'wireframe') setDisplayMode('bitmap');
  perf.interacting.clear(); // explicit Render always runs full quality/scale
  resizeViewport();
  state.maxSamples = Math.max(1, state.quality);
  resetFlag = true;
  sampleIdx = 0;
  if (!rafId && !state.busy) rafId = requestAnimationFrame(loop);
  toast(`Rendering ${state.maxSamples} samples…`);
}
let syncSampleCounter = 0;
function harvestGpuTimes() {
  if (!renderer) return;
  const interacting = isInteracting(perf);
  for (const ms of renderer.pollPassTimes()) {
    notePassTime(perf, ms, 'gpu', { interacting });
  }
}
function loop() {
  rafId = 0;
  if (state.busy) return;
  harvestGpuTimes();
  if (typeof document !== 'undefined' && document.hidden) return; // resume on visibilitychange
  if (resetFlag) { resetFlag = false; sampleIdx = 0; }
  if (state.displayMode === 'wireframe') {
    drawOverlay();
    updateStatus();
    return;
  }
  if (!renderer) return;
  const maxS = Math.max(1, state.maxSamples);
  if (sampleIdx < maxS) {
    const t0 = performance.now();
    const budget = isInteracting(perf) ? 8 : 10;
    try {
      do {
        // True GPU timing (batch 6): timer queries harvest async in
        // harvestGpuTimes; without the extension, time an occasional
        // pass synchronously (first 4 for calibration, then 1 in 60)
        // instead of feeding the EMA CPU submit time (~0 ms, batch 5).
        syncSampleCounter++;
        const wantSync = renderer.timingSource !== 'gpu'
          && (perf.passes < 4 || syncSampleCounter % 60 === 0);
        const syncMs = renderer.previewSample(scene, sampleIdx,
          sampleIdx === 0 ? [0, 0] : haltonJitter(sampleIdx),
          isInteracting(perf) ? 0 : 1, { syncTime: wantSync });
        if (typeof syncMs === 'number') notePassTime(perf, syncMs, 'sync', { interacting: isInteracting(perf) });
        sampleIdx++;
      } while (sampleIdx < maxS && !isSoftware && performance.now() - t0 < budget);
      harvestGpuTimes();
    } catch (err) {
      console.error(err);
      return;
    }
    applyPerfAdaptation();
    drawOverlay();
    updateStatus();
    if (sampleIdx < maxS) rafId = requestAnimationFrame(loop);
    else if (renderer.gpuTimer.pendingCount > 0) rafId = requestAnimationFrame(loop);
    else if (scene.sky.cloudSpeed > 0 && !scene.anim.playing && !isInteracting(perf)
      && performance.now() - lastActivityAt < 30000) {
      // Drifting clouds re-render at preview depth, but only while the
      // tab is visible (checked above) and for 30 s after last activity:
      // no permanent idle GPU burn. Any edit/drag resumes it.
      state.maxSamples = Math.min(Math.max(1, state.quality), 8);
      resetFlag = true;
      rafId = requestAnimationFrame(loop);
    }
  } else {
    // Refined, but GPU timer results may still be landing: calibration
    // / adaptation must run here too or Auto never learns (batch 6).
    applyPerfAdaptation();
    drawOverlay();
    updateStatus();
    if (renderer.gpuTimer.pendingCount > 0) rafId = requestAnimationFrame(loop);
    else scheduleIdleRecovery(1200); // refined + idle: probe upscale (batch 8)
  }
}
/* First-load calibration + adaptive scale (auto mode only). Applying a
   new scale resizes the canvas, so do it while interacting (reset is
   already happening per move) or right after calibration; idle changes
   apply on the next changed() instead of restarting refine. */
function applyPerfAdaptation() {
  if (!state.previewAuto || isSoftware) return;
  if (!perf.benchmarked && perf.passes >= 4) {
    const before = perf.autoScale;
    calibrateFromBenchmark(perf);
    if (perf.autoScale !== before) { resizeViewport(); resetFlag = true; touch(); }
  } else if (isInteracting(perf)) {
    const before = perf.autoScale;
    adaptScale(perf, { interacting: true });
    if (perf.autoScale !== before) resizeViewport();
  } else {
    const before = perf.autoScale;
    adaptScale(perf, { interacting: false });
    // Apply idle shrinks now (batch 8): previously the new scale sat
    // pending until the next changed(), so meter/res disagreed.
    // Upscale is the recovery probe's job, not adaptScale's deadband.
    if (perf.autoScale < before) { resizeViewport(); resetFlag = true; touch(); }
  }
}

function updateStatus() {
  const left = $('status-text'), right = $('status-right'), badge = $('render-badge');
  if (!left) return;
  const sel = getSelected();
  const suffix = sel ? ` · ${sel.name} (${KIND_BY_TYPE[sel.type] || ''})` : '';
  const rendering = state.displayMode !== 'wireframe' && sampleIdx < state.maxSamples;
  const lights = scene.objects.filter((o) => o.type === OBJ.light).length;
  const capWarn = scene.objects.length >= MAX_OBJECTS ? ` · ⚠ ${MAX_OBJECTS}-object limit`
    : lights > MAX_LIGHTS ? ` · ⚠ only ${MAX_LIGHTS} lights render`
    : terrainObjects().length > MAX_TERRAINS ? ` · ⚠ only ${MAX_TERRAINS} terrains render` : '';
  const ready = rendering ? `Rendering ${sampleIdx}/${state.maxSamples}` : 'Ready';
  left.textContent = `${ready} · ${scene.objects.length} object${scene.objects.length === 1 ? '' : 's'}${suffix} · ${state.displayMode === 'bitmap' ? 'Bitmap' : state.displayMode === 'wireframe' ? 'Wireframe' : 'Wireframe/Bitmap'}${capWarn}`;
  const c = scene.camera;
  const meter = state.perfMeter ? formatPerfMeter(perf, canvas.width, canvas.height, isInteracting(perf)) : '';
  right.textContent = `${BUILD_LABEL} · lon ${c.lon.toFixed(0)}° lat ${c.lat.toFixed(0)}° dist ${c.dist.toFixed(2)} · ${sampleIdx} spp${meter ? ' · ' + meter : ''}`;
  if (rendering) { badge.hidden = false; badge.textContent = `Rendering ${sampleIdx}/${state.maxSamples} spp`; }
  else badge.hidden = true;
}

/* =====================================================================
   viewport sizing
   ===================================================================== */
function resizeViewport() {
  const vp = $('viewport'), box = $('viewbox');
  if (!vp || !box) return;
  const ar = scene.doc.width / scene.doc.height;
  const availW = Math.max(60, vp.clientWidth - 12);
  const availH = Math.max(45, vp.clientHeight - 12);
  let w = availW, h = w / ar;
  if (h > availH) { h = availH; w = h * ar; }
  box.style.width = Math.max(48, Math.floor(w)) + 'px';
  box.style.height = Math.max(36, Math.floor(h)) + 'px';
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  // Keep the preview cheap; the raytracer runs per pixel. Batch 5/6:
  // user scale is the ceiling, adaptive autoScale shrinks below it when
  // measured passes are slow, interaction mode shrinks further while
  // dragging/scrubbing and restores on release.
  const autoF = state.previewAuto && !isSoftware ? perf.autoScale : 1;
  const interF = isInteracting(perf) ? interactionCaps(perf).scaleFactor : 1;
  const factor = (isSoftware ? 0.28 : Math.min(1, 700 / Math.max(1, w)))
    * state.previewScale * autoF * interF;
  const pw = Math.max(120, Math.round(w * dpr * factor));
  const ph = Math.max(90, Math.round(h * dpr * factor));
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw; canvas.height = ph;
    overlay.width = pw; overlay.height = ph;
  }
  resetFlag = true;
}

/* =====================================================================
   overlay: grid, wireframes, selection, navigator
   ===================================================================== */
function eventPos(e) {
  const r = overlay.getBoundingClientRect();
  return {
    x: (e.clientX - r.left) * overlay.width / Math.max(1, r.width),
    y: (e.clientY - r.top) * overlay.height / Math.max(1, r.height),
  };
}
function rayFromScreen(px, py) {
  return rayFromCamera(scene.camera, px, py, overlay.width, overlay.height);
}
function rayPlane(ray, y) {
  if (Math.abs(ray.rd[1]) < 1e-5) return null;
  const t = (y - ray.ro[1]) / ray.rd[1];
  if (t <= 0) return null;
  return [ray.ro[0] + ray.rd[0] * t, y, ray.ro[2] + ray.rd[2] * t];
}
function raySphere(ro, rd, c, r) {
  const oc = sub3(ro, c);
  const b = dot3(oc, rd);
  const c2 = dot3(oc, oc) - r * r;
  const h = b * b - c2;
  if (h < 0) return null;
  const sq = Math.sqrt(h);
  const t = -b - sq;
  return t > 0.02 ? t : null;
}
function pickRadius(o) {
  switch (o.kind) {
    case 'box': case 'plane': case 'picture': return 1.18 * Math.max(o.scale[0], o.scale[1], o.scale[2]);
    case 'cylinder': case 'cone': return 1.08 * Math.max(o.scale[0], o.scale[1], o.scale[2]);
    case 'torus': return 1.02 * Math.max(o.scale[0], o.scale[1], o.scale[2]);
    case 'pyramid': case 'tree': case 'rock': return 1.05 * Math.max(o.scale[0], o.scale[1], o.scale[2]);
    case 'disc': return 1.0 * Math.max(o.scale[0], o.scale[2]);
    case 'light': return 0.3;
    default: return 1.0 * Math.max(o.scale[0], o.scale[1], o.scale[2]);
  }
}
function pickObject(px, py) {
  const ray = rayFromScreen(px, py);
  let best = null, bestT = 1e9;
  for (const o of scene.objects) {
    if (o.visible === false) continue;
    let t = null;
    if (o.type === OBJ.light) {
      t = raySphere(ray.ro, ray.rd, o.pos, 0.4);
    } else if (o.type === OBJ.water) {
      if (Math.abs(ray.rd[1]) > 1e-4) {
        const tt = (o.pos[1] - ray.ro[1]) / ray.rd[1];
        if (tt > 0.02) t = tt;
      }
    } else if (o.type === OBJ.terrain) {
      // test a few planes through the terrain's height range
      for (const frac of [0.0, 0.25, 0.5, 0.75, 1.0]) {
        if (Math.abs(ray.rd[1]) < 1e-4) continue;
        const y = o.pos[1] + frac * o.scale[1];
        const tt = (y - ray.ro[1]) / ray.rd[1];
        if (tt <= 0.02) continue;
        const p = [ray.ro[0] + ray.rd[0] * tt, y, ray.ro[2] + ray.rd[2] * tt];
        const dx = (p[0] - o.pos[0]) / o.scale[0], dz = (p[2] - o.pos[2]) / o.scale[2];
        if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1) {
          const h = terrainHeightAtObject(scene, o, p[0], p[2]);
          if (h !== null && Math.abs(p[1] - h) < 0.14 * o.scale[1]) { t = tt; break; }
        }
      }
    } else {
      t = raySphere(ray.ro, ray.rd, o.pos, pickRadius(o));
    }
    if (t !== null && t < bestT) { bestT = t; best = o; }
  }
  return best;
}

function circlePts(r, y, plane = 'xz', n = 28) {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    if (plane === 'xz') pts.push([Math.cos(a) * r, y, Math.sin(a) * r]);
    else if (plane === 'xy') pts.push([Math.cos(a) * r, y + Math.sin(a) * r, 0]);
    else pts.push([0, y + Math.sin(a) * r, Math.cos(a) * r]);
  }
  return pts;
}
function wirePolylines(o) {
  const P = [];
  const k = o.kind;
  if (k === 'sphere' || k === 'rock') {
    P.push(circlePts(1, 0, 'xz'), circlePts(1, 0, 'xy'), circlePts(1, 0, 'yz'));
  } else if (k === 'box' || k === 'plane') {
    const ey = k === 'plane' ? 0.02 : 1;
    const c = [[-1, -ey, -1], [1, -ey, -1], [1, -ey, 1], [-1, -ey, 1], [-1, ey, -1], [1, ey, -1], [1, ey, 1], [-1, ey, 1]];
    for (const [a, b] of [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]]) P.push([c[a], c[b]]);
  } else if (k === 'cylinder') {
    P.push(circlePts(1, -1, 'xz'), circlePts(1, 1, 'xz'));
    for (const a of [0, Math.PI / 2, Math.PI, Math.PI * 1.5]) P.push([[Math.cos(a), -1, Math.sin(a)], [Math.cos(a), 1, Math.sin(a)]]);
  } else if (k === 'cone') {
    P.push(circlePts(1, -1, 'xz'));
    for (const a of [0, Math.PI / 2, Math.PI, Math.PI * 1.5]) P.push([[Math.cos(a), -1, Math.sin(a)], [0, 1, 0]]);
  } else if (k === 'torus') {
    P.push(circlePts(1.07, 0, 'xz'), circlePts(0.37, 0, 'xz'));
    for (let j = 0; j < 8; j++) {
      const a = (j / 8) * Math.PI * 2, pts = [];
      for (let i = 0; i <= 16; i++) {
        const t = (i / 16) * Math.PI * 2, rr = 0.72 + 0.35 * Math.cos(t);
        pts.push([rr * Math.cos(a), 0.35 * Math.sin(t), rr * Math.sin(a)]);
      }
      P.push(pts);
    }
  } else if (k === 'pyramid') {
    const base = [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]], apex = [0, 1, 0];
    for (let i = 0; i < 4; i++) { P.push([base[i], base[(i + 1) % 4]]); P.push([base[i], apex]); }
  } else if (k === 'tree') {
    for (const a of [0, Math.PI / 2, Math.PI, Math.PI * 1.5]) P.push([[Math.cos(a) * 0.12, -1, Math.sin(a) * 0.12], [Math.cos(a) * 0.12, -0.1, Math.sin(a) * 0.12]]);
    for (const [by, br, ay] of [[-0.4, 0.62, 0.64], [0.13, 0.42, 0.97]]) {
      P.push(circlePts(br, by, 'xz'));
      for (const a of [0, Math.PI / 2, Math.PI, Math.PI * 1.5]) P.push([[Math.cos(a) * br, by, Math.sin(a) * br], [0, ay, 0]]);
    }
  } else if (k === 'disc') {
    P.push(circlePts(1, 0, 'xz'));
  } else if (k === 'picture') {
    P.push([[-1, -1, 0], [1, -1, 0], [1, 1, 0], [-1, 1, 0], [-1, -1, 0]]);
    P.push([[-1, -1, 0], [1, 1, 0]], [[1, -1, 0], [-1, 1, 0]]);
  } else if (k === 'terrain') {
    const n = 16, map = terrainOf(o);
    for (let j = 0; j <= n; j++) {
      const row = [];
      for (let i = 0; i <= n; i++) {
        const u = i / n, v = j / n;
        row.push([u * 2 - 1, sampleBilinear(map.data, map.size, map.size, u, v), v * 2 - 1]);
      }
      P.push(row);
    }
    for (let i = 0; i <= n; i++) {
      const col = [];
      for (let j = 0; j <= n; j++) {
        const u = i / n, v = j / n;
        col.push([u * 2 - 1, sampleBilinear(map.data, map.size, map.size, u, v), v * 2 - 1]);
      }
      P.push(col);
    }
  } else if (k === 'water') {
    const e = 2.2;
    P.push([[-e, 0, -e], [e, 0, -e], [e, 0, e], [-e, 0, e], [-e, 0, -e]]);
  } else if (k === 'light') {
    P.push(circlePts(0.35, 0, 'xz'), circlePts(0.35, 0, 'xy'));
    P.push([[-0.55, 0, 0], [0.55, 0, 0]], [[0, -0.55, 0], [0, 0.55, 0]], [[0, 0, -0.55], [0, 0, 0.55]]);
  }
  return P;
}
function bboxOf(o) {
  switch (o.kind) {
    case 'terrain': return [[-1, 0, -1], [1, 1, 1]];
    case 'water': return [[-2.2, -0.05, -2.2], [2.2, 0.05, 2.2]];
    case 'plane': return [[-1, -0.04, -1], [1, 0.04, 1]];
    case 'picture': return [[-1, -1, -0.04], [1, 1, 0.04]];
    case 'disc': return [[-1, -0.06, -1], [1, 0.06, 1]];
    case 'torus': return [[-1.07, -0.37, -1.07], [1.07, 0.37, 1.07]];
    case 'light': return [[-0.35, -0.35, -0.35], [0.35, 0.35, 0.35]];
    default: return [[-1, -1, -1], [1, 1, 1]];
  }
}
function drawGroundGrid(ctx, proj, W, H, sc, alpha) {
  ctx.save();
  ctx.strokeStyle = `rgba(70,70,74,${alpha})`;
  ctx.lineWidth = Math.max(0.6, 0.8 * sc);
  ctx.beginPath();
  const R = 6, step = 0.5;
  for (let i = -R; i <= R; i += step) {
    for (const [a, b] of [[[i, 0, -R], [i, 0, R]], [[-R, 0, i], [R, 0, i]]]) {
      const p1 = proj(a), p2 = proj(b);
      if (p1.w > 0.05 && p2.w > 0.05) { ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); }
    }
  }
  ctx.stroke();
  ctx.restore();
}
function drawSelectionBox(ctx, o, proj, sc) {
  const [mn, mx] = bboxOf(o);
  const corners = [];
  for (let i = 0; i < 8; i++) {
    const p = [i & 1 ? mx[0] : mn[0], i & 2 ? mx[1] : mn[1], i & 4 ? mx[2] : mn[2]];
    corners.push(proj(objectPoint(o, p)));
  }
  const edges = [[0, 1], [1, 3], [3, 2], [2, 0], [4, 5], [5, 7], [7, 6], [6, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
  const draw = (color, width) => {
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath();
    for (const [a, b] of edges) {
      const p = corners[a], q = corners[b];
      if (p.w > 0.05 && q.w > 0.05) { ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); }
    }
    ctx.stroke();
  };
  ctx.save();
  draw(state.displayMode === 'bitmap' ? 'rgba(255,255,255,.85)' : 'rgba(10,10,12,.8)', 2.2 * sc);
  draw('#141416', 1 * sc);
  for (const p of corners) {
    if (p.w <= 0.05) continue;
    const s = 3 * sc;
    ctx.fillStyle = state.displayMode === 'bitmap' ? '#fff' : '#fff';
    ctx.strokeStyle = '#111'; ctx.lineWidth = 1 * sc;
    ctx.fillRect(p.x - s, p.y - s, s * 2, s * 2);
    ctx.strokeRect(p.x - s, p.y - s, s * 2, s * 2);
  }
  ctx.restore();
}
let overlayKey = '';
function drawOverlay() {
  if (!overlay) return;
  // Overlay (grid/selection/navigator) does not depend on sample count:
  // skip the 2D redraw on refine frames where camera/selection/objects
  // are unchanged (batch 5 idle/refine cost).
  const c = scene.camera;
  const key = [state.displayMode, overlay.width, overlay.height,
    c.lon.toFixed(2), c.lat.toFixed(2), c.dist.toFixed(3), c.mode,
    c.target.map((v) => v.toFixed(3)).join(','),
    state.selected,
    state.renderRegion.on ? [state.renderRegion.x, state.renderRegion.y, state.renderRegion.w, state.renderRegion.h].join(',') : '',
    scene.objects.map((o) => o.visible === false ? '' : o.pos.map((v) => v.toFixed(2)).join(',')).join(';'),
  ].join('|');
  if (key === overlayKey) return;
  overlayKey = key;
  const ctx = overlay.getContext('2d');
  const W = overlay.width, H = overlay.height;
  if (!W || !H) return;
  const sc = W / 640;
  ctx.clearRect(0, 0, W, H);
  const mode = state.displayMode;
  if (mode === 'wireframe') { ctx.fillStyle = '#e8e6de'; ctx.fillRect(0, 0, W, H); }
  const proj = (p) => projectPointMode(scene.camera, p, W, H);
  if (mode !== 'bitmap') {
    drawGroundGrid(ctx, proj, W, H, sc, mode === 'wireframe' ? 0.9 : 0.45);
    ctx.save();
    ctx.lineWidth = 1 * sc;
    for (const o of scene.objects) {
      if (o.visible === false) continue;
      ctx.strokeStyle = mode === 'wireframe' ? 'rgba(32,32,36,.85)' : 'rgba(30,30,34,.55)';
      ctx.beginPath();
      for (const line of wirePolylines(o)) {
        let started = false;
        for (const lp of line) {
          const q = proj(objectPoint(o, lp));
          if (q.w > 0.05) {
            if (!started) { ctx.moveTo(q.x, q.y); started = true; } else ctx.lineTo(q.x, q.y);
          } else started = false;
        }
      }
      ctx.stroke();
    }
    ctx.restore();
  }
  const sel = getSelected();
  if (sel) drawSelectionBox(ctx, sel, proj, sc);
  // Render-region rectangle (batch 8): see exactly what Render to
  // Disk will crop, dimmed outside, while the region is enabled.
  if (state.renderRegion.on) {
    const r = regionRect(W, H, state.renderRegion);
    ctx.save();
    ctx.fillStyle = 'rgba(10,10,14,0.38)';
    ctx.fillRect(0, 0, W, r.y);
    ctx.fillRect(0, r.y + r.h, W, H - (r.y + r.h));
    ctx.fillRect(0, r.y, r.x, r.h);
    ctx.fillRect(r.x + r.w, r.y, W - (r.x + r.w), r.h);
    ctx.strokeStyle = '#ffd94d';
    ctx.lineWidth = Math.max(1.5, 2 * sc);
    ctx.setLineDash([8 * sc, 5 * sc]);
    ctx.strokeRect(r.x, r.y, r.w, r.h);
    ctx.setLineDash([]);
    ctx.fillStyle = '#ffd94d';
    ctx.font = `${Math.max(11, 13 * sc)}px sans-serif`;
    ctx.fillText('Render region', r.x + 6 * sc, Math.max(14 * sc, r.y - 6 * sc));
    ctx.restore();
  }
  drawNavigator();
}
function drawNavigator() {
  const nc = $('navcanvas');
  if (!nc) return;
  const ctx = nc.getContext('2d');
  const W = nc.width, H = nc.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#cfcbc0'; ctx.fillRect(0, 0, W, H);
  const R = 2.6;
  const toX = (x) => W / 2 + (x / R) * (W / 2 - 6);
  const toY = (z) => H / 2 + (z / R) * (H / 2 - 6);
  // terrain extents (all terrains)
  ctx.fillStyle = '#9a9475';
  for (const ter of terrainObjects()) {
    ctx.fillRect(toX(ter.pos[0] - ter.scale[0]), toY(ter.pos[2] - ter.scale[2]), (ter.scale[0] * 2 / R) * (W / 2 - 6), (ter.scale[2] * 2 / R) * (H / 2 - 6));
  }
  const ter = terrainObjects()[0] || null;
  const water = scene.objects.find((o) => o.type === OBJ.water);
  if (water) { ctx.fillStyle = 'rgba(80,130,160,.35)'; ctx.fillRect(4, 4, W - 8, H - 8); }
  for (const o of scene.objects) {
    if (o.type === OBJ.terrain || o === water) continue;
    const x = toX(o.pos[0]), y = toY(o.pos[2]);
    ctx.fillStyle = o.id === state.selected ? '#111' : (o.type === OBJ.light ? '#d9a52c' : '#6e3a1e');
    ctx.beginPath(); ctx.arc(x, y, o.id === state.selected ? 3 : 2, 0, Math.PI * 2); ctx.fill();
  }
  // camera
  const b = cameraBasis(scene.camera);
  const cx = toX(b.eye[0]), cy = toY(b.eye[2]);
  const ang = Math.atan2(b.fwd[2], b.fwd[0]);
  ctx.strokeStyle = '#1c1c1c'; ctx.fillStyle = 'rgba(30,30,30,.2)';
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(cx + Math.cos(ang - 0.5) * 26, cy + Math.sin(ang - 0.5) * 18);
  ctx.lineTo(cx + Math.cos(ang + 0.5) * 26, cy + Math.sin(ang + 0.5) * 18);
  ctx.closePath(); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#c93f1c'; ctx.beginPath(); ctx.arc(cx, cy, 2.5, 0, Math.PI * 2); ctx.fill();
}
function setDisplayMode(mode, announce = false) {
  state.displayMode = mode;
  canvas.classList.toggle('hidden', mode === 'wireframe');
  if (!scene.anim.playing) state.maxSamples = previewTarget();
  touch(); // display mode is not scene data: don't mark dirty/autosave
  drawOverlay();
  renderPalette();
  if (announce) toast('Display: ' + (mode === 'bitmap' ? 'Bitmap' : mode === 'wireframe' ? 'Wireframe' : 'Wireframe over Bitmap'));
}

/* =====================================================================
   selection & object actions
   ===================================================================== */
function select(id) {
  state.selected = id && scene.objects.some((o) => o.id === id) ? id : null;
  if (state.palette === 'edit' || state.palette === 'materials') renderPalette();
  drawOverlay();
  updateStatus();
}
/* ---- image textures / picture objects ---- */
function pickFile(accept, cb) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = accept;
  input.onchange = () => { const f = input.files && input.files[0]; if (f) cb(f); };
  input.click();
}
/* Decode an image file, downscale to <=512px, re-encode (PNG/WebP when it
   has alpha, else JPEG) and return a scene texture record. Size-guarded
   so .br3.json / autosave / share links stay manageable. */
async function importImageTexture(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
    const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
    if (!w0 || !h0) throw new Error('empty image');
    for (const maxDim of [512, 384, 256]) {
      const sc = Math.min(1, maxDim / Math.max(w0, h0));
      const w = Math.max(1, Math.round(w0 * sc)), h = Math.max(1, Math.round(h0 * sc));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      let hasAlpha = false;
      try {
        const px = ctx.getImageData(0, 0, w, h).data;
        for (let i = 3; i < px.length; i += 16) if (px[i] < 250) { hasAlpha = true; break; }
      } catch { /* tainted canvas: assume opaque */ }
      let src = hasAlpha ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.86);
      if (hasAlpha && src.length > MAX_TEXTURE_CHARS) {
        const webp = c.toDataURL('image/webp', 0.9);
        if (webp.startsWith('data:image/webp') && webp.length < src.length) src = webp;
      }
      if (src.length <= MAX_TEXTURE_CHARS || maxDim === 256) {
        if (src.length > MAX_TEXTURE_CHARS) throw new Error('image too large even at 256px');
        return {
          id: 'tex_' + Math.random().toString(36).slice(2, 9),
          name: (file.name || 'Texture').replace(/\.[^.]+$/, '').slice(0, 80) || 'Texture',
          src, w, h,
        };
      }
    }
    throw new Error('image too large');
  } finally {
    URL.revokeObjectURL(url);
  }
}
function addTextureToScene(tex) {
  scene.textures = scene.textures || [];
  if (scene.textures.length >= MAX_TEXTURES) {
    toast(`Texture limit reached (${MAX_TEXTURES} images). Remove one in Materials first.`);
    return false;
  }
  scene.textures.push(tex);
  return true;
}
async function createPictureFromFile(file) {
  if (scene.objects.length >= MAX_OBJECTS) {
    toast(`Object limit reached (${MAX_OBJECTS} render). Delete something first.`);
    return;
  }
  let tex;
  try { tex = await importImageTexture(file); }
  catch { toast('Could not read that image'); return; }
  pushUndo();
  if (!addTextureToScene(tex)) { state.undo.pop(); return; }
  const o = makeObject(scene, 'picture');
  o.name = uniqueName(tex.name || 'Picture');
  const aspect = tex.w / Math.max(1, tex.h);
  o.scale = [clamp(0.42 * aspect, 0.14, 1.1), 0.42, 0.42];
  o.pos = [0, terrainHeightAt(scene, 0, 0) + o.scale[1] + 0.02, 0];
  o.rot = [0, Math.round(scene.camera.lon), 0]; // face the camera
  o.mat.texId = tex.id;
  o.mat.texMix = 1;
  scene.objects.push(o);
  select(o.id);
  changed();
  renderPalette();
  toast('Picture object added — alpha channel composites over the scene');
}
function addObject(kind) {
  if (kind === 'picture') {
    pickFile('image/*', (f) => createPictureFromFile(f));
    return;
  }
  if (scene.objects.length >= MAX_OBJECTS) {
    toast(`Object limit reached (${MAX_OBJECTS} render). Delete something first.`);
    return;
  }
  if (kind === 'light' && scene.objects.filter((o) => o.type === OBJ.light).length >= MAX_LIGHTS) {
    toast(`Only ${MAX_LIGHTS} point lights render — extra lights would be ignored.`);
    return;
  }
  if (kind === 'terrain') {
    const existing = terrainObjects();
    if (existing.length >= MAX_TERRAINS) {
      select(existing[existing.length - 1].id);
      toast(`Terrain limit reached (${MAX_TERRAINS} heightmaps render). Delete one first.`);
      return;
    }
    pushUndo();
    const o = makeObject(scene, 'terrain');
    o.name = uniqueName('Terrain');
    const spots = [[0, 0], [2.0, -0.7], [-2.0, -0.8], [0.5, 2.1]];
    const [tx, tz] = spots[existing.length % spots.length];
    o.pos = [tx, 0, tz];
    if (existing.length) o.scale = [1.05, 0.36, 1.05];
    scene.objects.push(o);
    syncLegacyTerrain();
    select(o.id); changed(); renderPalette();
    toast(`Terrain ${existing.length + 1}/${MAX_TERRAINS} added — Edit Terrain edits the selected one`);
    return;
  }
  if (kind === 'water') {
    const w = scene.objects.find((o) => o.type === OBJ.water);
    if (w) { select(w.id); toast('Scene already has water'); return; }
    pushUndo();
    const o = makeObject(scene, 'water', { name: 'Water' });
    const g = terrainHeightAt(scene, 0, 0);
    o.pos = [0, g ? Math.min(0.12, g * 0.5) : 0.06, 0];
    scene.objects.push(o); select(o.id); changed(); renderPalette(); return;
  }
  pushUndo();
  const o = makeObject(scene, kind);
  o.name = uniqueName(o.name.replace(/ \d+$/, ''));
  let x = 0, z = 0;
  if (state.createInView) {
    const b = cameraBasis(scene.camera);
    x = scene.camera.target[0] + b.fwd[0] * 1.5;
    z = scene.camera.target[2] + b.fwd[2] * 1.5;
  }
  if (kind === 'light') { const g = terrainHeightAt(scene, x, z); o.pos = [x + 0.8, g + 1.2, z + 0.6]; }
  else o.pos = [x, terrainHeightAt(scene, x, z) + restOffset(o), z];
  let n = 0;
  while (n < 14 && scene.objects.some((p) => p.type === o.type && Math.hypot(p.pos[0] - o.pos[0], p.pos[2] - o.pos[2]) < 0.28)) {
    n++;
    const a = n * 1.7;
    o.pos[0] = x + Math.cos(a) * 0.35;
    o.pos[2] = z + Math.sin(a) * 0.35;
    o.pos[1] = terrainHeightAt(scene, o.pos[0], o.pos[2]) + restOffset(o);
  }
  scene.objects.push(o);
  select(o.id);
  changed();
  renderPalette();
}
function uniqueName(base) {
  const names = new Set(scene.objects.map((o) => o.name));
  if (!names.has(base)) return base;
  let n = 2;
  while (names.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}
function duplicateSelected() {
  const s = getSelected();
  if (!s) { toast('Select an object first'); return; }
  if (s.type === OBJ.water) {
    toast('Water is single-use and cannot be duplicated');
    return;
  }
  if (s.type === OBJ.terrain && terrainObjects().length >= MAX_TERRAINS) {
    toast(`Terrain limit reached (${MAX_TERRAINS} heightmaps render). Delete one first.`);
    return;
  }
  if (scene.objects.length >= MAX_OBJECTS) {
    toast(`Object limit reached (${MAX_OBJECTS} render). Delete something first.`);
    return;
  }
  if (s.type === OBJ.light && scene.objects.filter((o) => o.type === OBJ.light).length >= MAX_LIGHTS) {
    toast(`Only ${MAX_LIGHTS} point lights render — extra lights would be ignored.`);
    return;
  }
  pushUndo();
  const c = structuredClone(s);
  c.id = s.id + '_c' + Math.floor(Math.random() * 9999);
  c.name = uniqueName(s.name + ' copy');
  if (c.type === OBJ.terrain) { c.pos[0] += 1.6; c.pos[2] += 0.5; }
  else { c.pos[0] += 0.3; c.pos[2] += 0.12; }
  scene.objects.push(c);
  select(c.id);
  changed();
  renderPalette();
}
function deleteSelected() {
  const s = getSelected();
  if (!s) return;
  pushUndo();
  scene.objects = scene.objects.filter((o) => o.id !== s.id);
  delete scene.anim.tracks.objects[s.id];
  if (scene.anim.tracks.materials) delete scene.anim.tracks.materials[s.id];
  syncLegacyTerrain();
  state.selected = null;
  changed();
  renderPalette();
  buildTimeline();
}
function dropSelected() {
  const s = getSelected();
  if (!s) return;
  if (s.type === OBJ.terrain || s.type === OBJ.water) { toast('This object is already in place'); return; }
  pushUndo();
  s.pos[1] = terrainHeightAt(scene, s.pos[0], s.pos[2]) + restOffset(s);
  changed();
  renderPalette();
}
function setShaderOp(op) {
  const s = getSelected();
  if (!s) return;
  if (s.type === OBJ.light || s.type === OBJ.terrain || s.type === OBJ.water) return;
  pushUndo();
  s.op = op;
  changed();
  renderPalette();
}

/* =====================================================================
   palettes
   ===================================================================== */
const PALETTE_TITLES = { create: 'Create', edit: 'Edit', sky: 'Sky & Fog', materials: 'Materials', control: 'Control' };

let paletteScrollTop = 0;
function renderPalette() {
  const body = $('palette-body');
  if (!body) return;
  paletteScrollTop = body.scrollTop || 0;
  $('palette-title').textContent = PALETTE_TITLES[state.palette] || 'Create';
  document.querySelectorAll('#tabs .tab[data-pal]').forEach((b) => b.classList.toggle('active', b.dataset.pal === state.palette));
  document.querySelectorAll('.rail-btn').forEach((b) => b.classList.toggle('active', b.dataset.pal === state.palette));
  if (state.palette === 'create') renderCreate(body);
  else if (state.palette === 'edit') renderEdit(body);
  else if (state.palette === 'sky') renderSky(body);
  else if (state.palette === 'materials') renderMaterials(body);
  else renderControl(body);
  // Rebuilding innerHTML resets scroll; restore it so editing a slider
  // low in the palette doesn't jump (setPalette/load reset it to 0).
  body.scrollTop = paletteScrollTop;
  document.querySelectorAll('#tabs .tab[data-pal], .rail-btn[data-pal]').forEach((b) =>
    b.setAttribute('aria-selected', b.dataset.pal === state.palette ? 'true' : 'false'));
}
function paletteToTop() {
  paletteScrollTop = 0;
  const body = $('palette-body');
  if (body) body.scrollTop = 0;
}

function renderCreate(body) {
  body.innerHTML = `<div class="grid3">${Object.entries(KIND_INFO).map(([k, v]) =>
    `<button class="tile" data-kind="${k}" title="${v.label}"><span class="ic">${v.icon}</span><span>${v.label}</span></button>`).join('')}</div>
    <div class="hint">Click a tool to place an object. Picture asks for an image (alpha channel composites). You can also drop an image file onto the window.</div>
    <label class="row"><input type="checkbox" id="pref-view" ${state.createInView ? 'checked' : ''}><span>Create objects within view</span></label>
    <div class="hint">Unchecked: new objects go to the world center. Up to ${MAX_TERRAINS} terrains, each with its own heightmap and gradient; water is single-use.</div>
    <div class="section-title">Demo Scenes</div>
    <div class="grid3">${DEMO_SCENES.map((d) =>
      `<button class="tile demo" data-demo="${d.id}" title="${esc(d.hint)}"><span class="ic">⛰</span><span>${esc(d.name)}</span></button>`).join('')}</div>
    <button class="btn" id="surprise">🎲 Surprise Me</button>
    <div class="hint">Demo scenes replace the current scene (Undo brings it back). Drag to orbit — clicking an object selects it; drag the selected object to move it (Alt-drag moves any object vertically).</div>`;
  body.querySelectorAll('[data-kind]').forEach((b) => { b.onclick = () => addObject(b.dataset.kind); });
  body.querySelector('#pref-view').onchange = (e) => { state.createInView = e.target.checked; };
  body.querySelectorAll('[data-demo]').forEach((b) => { b.onclick = () => loadDemo(b.dataset.demo); });
  body.querySelector('#surprise').onclick = surpriseMe;
}

function renderEdit(body) {
  const sel = getSelected();
  let html = `<div class="section-title">Objects</div><div class="objlist">`;
  if (!scene.objects.length) html += `<div class="hint">The scene is empty.</div>`;
  for (const o of scene.objects) {
    html += `<div class="objrow ${sel && o.id === sel.id ? 'sel' : ''} ${o.visible === false ? 'hidden-obj' : ''}" data-select="${esc(o.id)}"><span class="ic">${KIND_INFO[o.kind]?.icon || '◆'}</span><span>${esc(o.name)}${o.visible === false ? ' (hidden)' : ''}</span></div>`;
  }
  html += `</div>`;
  if (sel) {
    const t = sel;
    const simple = t.type === OBJ.light || t.type === OBJ.terrain || t.type === OBJ.water;
    html += `<div class="section-title">Attributes</div>
    <div class="field"><span>Name</span><input type="text" id="ed-name" value="${esc(t.name)}"></div>
    <div class="hint">${esc(KIND_BY_TYPE[t.type] || t.kind)} · ${esc(t.id)}</div>`;
    for (const [label, key, min, max, step, dec] of [
      ['Position X', 'pos.0', -4, 4, 0.01, 2], ['Position Y', 'pos.1', -2, 3, 0.01, 2], ['Position Z', 'pos.2', -4, 4, 0.01, 2],
      ['Rotate X', 'rot.0', -180, 180, 1, 0], ['Rotate Y', 'rot.1', -180, 180, 1, 0], ['Rotate Z', 'rot.2', -180, 180, 1, 0],
      ['Scale X', 'scale.0', 0.02, 3, 0.01, 2], ['Scale Y', 'scale.1', 0.02, 3, 0.01, 2], ['Scale Z', 'scale.2', 0.02, 3, 0.01, 2],
    ]) {
      const v = getPath(t, key);
      html += range(label, 'data-field', key, v, min, max, step, dec);
    }
    if (!simple) {
      html += `<div class="row"><span style="width:56px">Boolean</span><select id="ed-op">
        <option value="0" ${t.op === 0 ? 'selected' : ''}>Union / Normal</option>
        <option value="1" ${t.op === 1 ? 'selected' : ''}>Subtract</option>
        <option value="2" ${t.op === 2 ? 'selected' : ''}>Intersect</option></select></div>`;
    }
    html += `<label class="row"><input type="checkbox" id="ed-visible" ${t.visible === false ? '' : 'checked'}><span>Visible</span></label>
    <label class="row"><input type="checkbox" id="ed-shadow" ${t.castShadow === false ? '' : 'checked'}><span>Casts shadow</span></label>
    <div class="row">
      <button class="btn small" id="ed-dup">Duplicate</button>
      <button class="btn small" id="ed-del">Delete</button>
      <button class="btn small" id="ed-drop">Drop to Ground</button>
    </div>`;
    if (t.type === OBJ.terrain) html += `<button class="btn" id="ed-terrain">Edit Terrain (Ctrl+E)</button>`;
  } else {
    html += `<div class="hint">Select an object in the viewport or from the list.</div>`;
  }
  html += `<label class="row"><input type="checkbox" id="ed-snap" ${state.snap ? 'checked' : ''}><span>Snap moves to 0.05 grid</span></label>
  <div class="hint">Arrow keys nudge the selected object (Shift = up/down). F frames it.</div>`;
  body.innerHTML = html;

  body.querySelectorAll('[data-select]').forEach((row) => { row.onclick = () => { select(row.dataset.select); }; });
  const snapBox = body.querySelector('#ed-snap');
  if (snapBox) snapBox.onchange = (e) => { state.snap = e.target.checked; };
  if (sel) {
    const t = sel;
    const nameInp = body.querySelector('#ed-name');
    if (nameInp) nameInp.onchange = (e) => { pushUndo(); t.name = e.target.value || 'Object'; touch(); };
    body.querySelectorAll('input[data-field]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const f = inp.dataset.field;
        const v = parseFloat(inp.value);
        const [a, b] = f.split('.');
        if (b === undefined) t[a] = v; else t[a][+b] = v;
        const out = inp.closest('label')?.querySelector('.val');
        if (out) out.textContent = f.startsWith('rot') ? Math.round(v) + '' : v.toFixed(2);
        changed();
      });
    });
    const op = body.querySelector('#ed-op');
    if (op) op.onchange = (e) => { pushUndo(); t.op = +e.target.value; changed(); };
    body.querySelector('#ed-visible').onchange = (e) => { pushUndo(); t.visible = e.target.checked; changed(); };
    body.querySelector('#ed-shadow').onchange = (e) => { pushUndo(); t.castShadow = e.target.checked; changed(); };
    body.querySelector('#ed-dup').onclick = duplicateSelected;
    body.querySelector('#ed-del').onclick = deleteSelected;
    body.querySelector('#ed-drop').onclick = dropSelected;
    const te = body.querySelector('#ed-terrain');
    if (te) te.onclick = openTerrainEditor;
  }
}
function getPath(o, key) { const [a, b] = key.split('.'); return b === undefined ? o[a] : o[a][+b]; }

function drawSkyThumb(c, p) {
  const ctx = c.getContext('2d');
  const W = c.width, H = c.height;
  const g = ctx.createLinearGradient(0, H, 0, 0);
  g.addColorStop(0, rgbCss(p.ground));
  g.addColorStop(0.28, rgbCss(p.horizon));
  g.addColorStop(1, rgbCss(p.zenith));
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  if (p.cloudCover > 0.2) {
    ctx.globalAlpha = 0.35 * p.cloudCover;
    ctx.fillStyle = rgbCss(p.cloudColor);
    for (let i = 0; i < 5; i++) {
      const y = H * (0.12 + i * 0.08);
      ctx.beginPath();
      ctx.ellipse((i * 37 + 14) % W, y, W * 0.32, H * 0.05, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  // sun or moon
  const isMoon = p.moonOn && p.sunEl < -5;
  const el = isMoon ? p.moonEl : p.sunEl;
  const col = isMoon ? p.moonColor : p.sunColor;
  const sx = W * (0.18 + ((p.sunAz / 360) * 0.7) % 0.7);
  const sy = H * (1 - clamp((el + 10) / 80, 0.08, 0.9));
  const rr = Math.max(2, (isMoon ? p.moonSize : p.sunSize) * 2);
  const rg = ctx.createRadialGradient(sx, sy, 0, sx, sy, rr * 3.2);
  rg.addColorStop(0, rgbCss(col, 1));
  rg.addColorStop(0.35, rgbCss(col, 0.9));
  rg.addColorStop(1, rgbCss(col, 0));
  ctx.fillStyle = rg;
  ctx.beginPath(); ctx.arc(sx, sy, rr * 3.2, 0, Math.PI * 2); ctx.fill();
}

function renderSky(body) {
  const s = scene.sky;
  body.innerHTML = `<div class="grid6">${SKY_PRESETS.map((p, i) =>
    `<button class="tile sky ${p.name === s.name ? 'active' : ''}" data-skypreset="${i}" title="${esc(p.name)}"><canvas width="72" height="50"></canvas></button>`).join('')}</div>
  <div class="hint"><b>${esc(s.name)}</b></div>
  <div class="section-title">Sun &amp; Moon</div>
  ${range('Sun Azimuth', 'data-sky', 'sunAz', s.sunAz, 0, 360, 1, 0, '°')}
  ${range('Sun Elevation', 'data-sky', 'sunEl', s.sunEl, -30, 90, 1, 0, '°')}
  ${range('Sun Size', 'data-sky', 'sunSize', s.sunSize, 0.2, 6, 0.1, 1, '°')}
  ${range('Sun Brightness', 'data-sky', 'sunIntensity', s.sunIntensity, 0, 6, 0.05, 2)}
  <label class="row"><input type="checkbox" data-skycheck="moonOn" ${s.moonOn ? 'checked' : ''}><span>Moon on</span></label>
  ${range('Moon Azimuth', 'data-sky', 'moonAz', s.moonAz, 0, 360, 1, 0, '°')}
  ${range('Moon Elevation', 'data-sky', 'moonEl', s.moonEl, -10, 90, 1, 0, '°')}
  ${range('Moon Size', 'data-sky', 'moonSize', s.moonSize, 0.3, 4, 0.1, 1, '°')}
  ${range('Moon Brightness', 'data-sky', 'moonIntensity', s.moonIntensity, 0, 4, 0.05, 2)}
  <div class="section-title">Atmosphere</div>
  ${range('Cloud Cover', 'data-sky', 'cloudCover', s.cloudCover, 0, 1, 0.01, 2)}
  ${range('Cloud Drift', 'data-sky', 'cloudSpeed', s.cloudSpeed || 0, 0, 1, 0.01, 2)}
  ${range('Upper Cloud Layer', 'data-sky', 'cloudLayer2', s.cloudLayer2 ?? s.cloudCover * 0.85, 0, 1, 0.01, 2)}
  ${range('Light Beams (god rays)', 'data-sky', 'beamStrength', s.beamStrength ?? 0.35, 0, 1, 0.01, 2)}
  ${range('Beam Density', 'data-sky', 'beamDensity', s.beamDensity ?? 0.45, 0, 1, 0.01, 2)}
  ${range('Cloud Shadows', 'data-sky', 'cloudShadow', s.cloudShadow ?? Math.min(0.55, s.cloudCover * 0.65), 0, 1, 0.01, 2)}
  ${range('Haze (sky)', 'data-sky', 'hazeDensity', s.hazeDensity, 0, 1, 0.01, 2)}
  ${range('Fog (distance)', 'data-sky', 'fogDensity', s.fogDensity ?? s.hazeDensity, 0, 1, 0.01, 2)}
  ${range('Stars', 'data-sky', 'stars', s.stars, 0, 1, 0.01, 2)}
  ${colorRow('Zenith', 'data-skycolor', 'zenith', s.zenith)}
  ${colorRow('Horizon', 'data-skycolor', 'horizon', s.horizon)}
  ${colorRow('Ground', 'data-skycolor', 'ground', s.ground)}
  ${colorRow('Haze', 'data-skycolor', 'hazeColor', s.hazeColor)}
  ${colorRow('Sun', 'data-skycolor', 'sunColor', s.sunColor)}
  ${colorRow('Clouds', 'data-skycolor', 'cloudColor', s.cloudColor)}
  ${colorRow('Moon', 'data-skycolor', 'moonColor', s.moonColor)}
  <button class="btn" id="sky-aim">Aim Sun into View</button>
  <div class="row"><button class="btn small" id="sky-export">Export Sky…</button>
  <button class="btn small" id="sky-import">Import Sky…</button></div>
  <div class="hint">Pick a preset sky, then tune the sun, clouds, haze and colors. Light Beams scatter sunlight through cloud gaps (best looking toward a low sun); Cloud Shadows project the decks onto terrain and water. Aim Sun puts the sun disc in frame for the current camera.</div>`;
  body.querySelectorAll('[data-skypreset]').forEach((b, i) => {
    b.onclick = () => {
      pushUndo();
      scene.sky = skyFromPreset(SKY_PRESETS[i].name);
      changed();
      renderPalette();
    };
  });
  body.querySelectorAll(':scope canvas').forEach((c, i) => drawSkyThumb(c, SKY_PRESETS[i]));
  body.querySelectorAll('input[data-sky]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const k = inp.dataset.sky;
      s[k] = parseFloat(inp.value);
      const out = inp.closest('label')?.querySelector('.val');
      if (out) {
        const dec = (k === 'sunAz' || k === 'sunEl' || k === 'moonEl' || k === 'moonAz') ? 0 : (k === 'sunSize' || k === 'moonSize') ? 1 : 2;
        out.textContent = s[k].toFixed(dec) + ((k === 'sunAz' || k === 'sunEl' || k === 'moonEl' || k === 'moonAz' || k === 'sunSize' || k === 'moonSize') ? '°' : '');
      }
      changed();
    });
  });
  body.querySelectorAll('input[data-skycheck]').forEach((inp) => {
    inp.addEventListener('change', () => { s[inp.dataset.skycheck] = inp.checked; changed(); });
  });
  body.querySelectorAll('input[data-skycolor]').forEach((inp) => {
    inp.addEventListener('input', () => { s[inp.dataset.skycolor] = hex(inp.value); changed(); });
  });
  body.querySelector('#sky-aim').onclick = () => {
    pushUndo();
    const b = cameraBasis(scene.camera);
    // sun direction roughly along the view axis, a little above centre
    s.sunAz = Math.round(((Math.atan2(b.fwd[0], b.fwd[2]) * 180 / Math.PI) + 360) % 360);
    s.sunEl = Math.round(Math.max(2, Math.asin(Math.max(-1, Math.min(1, b.fwd[1]))) * 180 / Math.PI + 9));
    changed();
    renderPalette();
    toast('Sun aimed into view');
  };
  body.querySelector('#sky-export').onclick = () => {
    download('bryce-sky.json', new Blob([JSON.stringify(scene.sky, null, 2)], { type: 'application/json' }));
  };
  body.querySelector('#sky-import').onclick = () => {
    pickFile('.json,application/json', async (f) => {
      try {
        const sky = JSON.parse(await f.text());
        if (!sky || typeof sky !== 'object' || !Array.isArray(sky.zenith)) throw new Error('bad sky');
        pushUndo();
        scene.sky = sanitizeSky(sky); // hostile sky files can't break the renderer
        changed();
        renderPalette();
        toast('Sky imported');
      } catch { toast('That is not a Bryce sky file'); }
    });
  };
}

function matSwatchCss(name) {
  const m = MATERIAL_PRESETS[name];
  const c = m.color;
  const hi = rgbCss(c.map((v) => Math.min(1, v * 0.45 + 0.55)));
  const mid = rgbCss(c);
  const lo = rgbCss(c.map((v) => v * 0.22));
  return `radial-gradient(circle at 34% 28%, ${hi}, ${mid} 48%, ${lo} 100%)`;
}
function updateMatPreview() {
  const p = $('mat-preview'), sel = getSelected();
  if (!p || !sel) return;
  const c = sel.mat.color;
  p.style.background = `radial-gradient(circle at 34% 28%, ${rgbCss(c.map((v) => Math.min(1, v * 0.45 + 0.55)))}, ${rgbCss(c)} 48%, ${rgbCss(c.map((v) => v * 0.15))} 100%)`;
}
let matClipboard = null;
function syncTerrainColors(grad) {
  const g = grad || scene.terrainGradient;
  if (!g || g.length < 2) return;
  scene.terrainColors = {
    low: gradientColorAt(g, 0), mid: gradientColorAt(g, 0.45), high: gradientColorAt(g, 1),
  };
}
function gradientCss(stops) {
  const parts = stops.map((st) => `${rgbCss(st.color)} ${Math.round(st.at * 100)}%`);
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}
function renderMaterials(body) {
  const sel = getSelected();
  const tc = scene.terrainColors;
  let html = `<div class="section-title">Preset Library</div><div class="grid4">${Object.keys(MATERIAL_PRESETS)
    .filter((n) => n !== 'Terrain' && n !== 'Light' && n !== 'Water')
    .map((name) => `<div class="swatch" data-matpreset="${esc(name)}" title="${esc(name)}" style="background:${matSwatchCss(name)}"></div>`).join('')}</div>`;
  if (sel) {
    html += `<div class="section-title">${esc(sel.name)}</div>`;
    if (sel.type === OBJ.terrain) {
      const grad = terrainOf(sel).gradient || [];
      html += `<div class="section-title">Elevation Gradient</div>
        <div class="grad-bar" style="background:${gradientCss(grad)}"></div>
        <div class="row"><select id="grad-preset" style="width:auto">
          <option value="">Gradient preset…</option>
          ${Object.keys(TERRAIN_GRADIENT_PRESETS).map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}
        </select>
        <button class="btn small" id="grad-add" ${grad.length >= MAX_GRADIENT_STOPS ? 'disabled' : ''}>Add Stop</button></div>`;
      grad.forEach((st, i) => {
        html += `<div class="row grad-stop">
          <input type="color" data-gradcolor="${i}" value="${rgbToHex(st.color)}">
          <input type="range" data-gradat="${i}" min="0" max="100" step="1" value="${Math.round(st.at * 100)}">
          <span class="val">${Math.round(st.at * 100)}%</span>
          <button class="btn small" data-graddel="${i}" ${grad.length <= 2 ? 'disabled' : ''} title="Remove stop">×</button>
        </div>`;
      });
      html += `<div class="hint">Colour by elevation for ${esc(sel.name)}, low (left) to high (right). Each terrain has its own gradient. Steep slopes blend to rock.</div>`;
    } else {
      html += `<div class="row"><div class="mat-preview" id="mat-preview" style="background:${matSwatchCss(sel.mat.name || 'Default')}"></div><div class="grow">
        ${colorRow('Diffuse Color', 'data-matcolor', 'color', sel.mat.color)}
        ${colorRow('Emissive Color', 'data-matcolor', 'emissive', sel.mat.emissive)}
      </div></div>`;
    }
    const m = sel.mat;
    html += `${range('Diffusion', 'data-matfield', 'diffuse', m.diffuse, 0, 1, 0.01, 2)}
      ${range('Ambience', 'data-matfield', 'ambient', m.ambient, 0, 1, 0.01, 2)}
      ${range('Specularity', 'data-matfield', 'specular', m.specular, 0, 1, 0.01, 2)}`;
    if (sel.type !== OBJ.light) html += `${range('Metallicity', 'data-matfield', 'metallic', m.metallic, 0, 1, 0.01, 2)}
      ${range('Reflection', 'data-matfield', 'reflection', m.reflection, 0, 1, 0.01, 2)}
      ${range('Reflection Blur (roughness)', 'data-matfield', 'roughness', m.roughness || 0, 0, 1, 0.01, 2)}`;
    if (sel.type !== OBJ.light) html += `${range('Transparency', 'data-matfield', 'transparency', m.transparency, 0, 1, 0.01, 2)}`;
    if (sel.type !== OBJ.light) html += `${range('Bump Height', 'data-matfield', 'bump', m.bump, 0, 1, 0.01, 2)}`;
    html += `${range('Refraction (IOR)', 'data-matfield', 'ior', m.ior, 1, 2.5, 0.01, 2)}
      ${range('Emissive Glow', 'data-matfield', 'emissiveIntensity', m.emissiveIntensity, 0, 3, 0.05, 2)}`;
    if (sel.type === OBJ.light) html += `${range('Light Intensity', 'data-matfield', 'lightIntensity', m.lightIntensity, 0, 5, 0.05, 2)}`;
    if (sel.type === OBJ.water) {
      html += `<div class="section-title">Water Depth &amp; Shore</div>
      ${colorRow('Deep Water Color', 'data-matcolor', 'deepColor', m.deepColor || [0.02, 0.13, 0.18])}
      ${range('Depth Tint', 'data-matfield', 'waterDepth', m.waterDepth || 0, 0, 1, 0.01, 2)}
      ${range('Shore Foam', 'data-matfield', 'foam', m.foam || 0, 0, 1, 0.01, 2)}
      <div class="hint">Shallow water keeps the diffuse colour; deep water absorbs toward the deep colour. Foam bands where terrain sits just under the surface.</div>`;
    }
    if (sel.type !== OBJ.light) {
      const textures = scene.textures || [];
      const curTex = textures.find((t) => t.id === m.texId) || null;
      html += `<div class="section-title">Image Texture</div>`;
      if (curTex) {
        html += `<div class="row"><img class="tex-thumb" src="${curTex.src}" alt="">
          <div class="grow"><div>${esc(curTex.name)}</div>
          <div class="hint">${curTex.w}×${curTex.h} · embedded in scene file</div></div></div>`;
      } else {
        html += `<div class="hint">No image texture. Upload one, or drop an image on the window.</div>`;
      }
      html += `<div class="row">
        <button class="btn small" id="tex-upload">${curTex ? 'Replace…' : 'Upload Image…'}</button>
        ${curTex ? '<button class="btn small" id="tex-remove">Remove</button>' : ''}
        ${textures.length > 1 ? `<select id="tex-pick" style="width:auto"><option value="">Use existing…</option>${textures.map((t) => `<option value="${esc(t.id)}" ${t.id === m.texId ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>` : ''}
      </div>
      <div class="hint">${textures.length}/${MAX_TEXTURES} textures in scene. Images are downscaled to 512px and embedded in the .br3.json.</div>`;
      if (curTex && sel.type !== OBJ.picture) {
        html += `<div class="row"><span>Mapping</span><select id="tex-mode" style="width:auto">
          ${TEX_MODES.map((md) => `<option value="${md}" ${m.texMode === md ? 'selected' : ''}>${md[0].toUpperCase() + md.slice(1)}</option>`).join('')}
        </select></div>
        ${range('Texture Repeat', 'data-texfield', 'texScale', m.texScale ?? 1, 0.1, 12, 0.1, 1, '×')}
        ${range('Texture Mix', 'data-texfield', 'texMix', m.texMix ?? 1, 0, 1, 0.01, 2)}`;
      }
      if (curTex && sel.type === OBJ.picture) {
        html += range('Texture Mix', 'data-texfield', 'texMix', m.texMix ?? 1, 0, 1, 0.01, 2);
      }
    }
    html += `<div class="row"><button class="btn small" id="mat-copy">Copy Material</button>
      <button class="btn small" id="mat-paste" ${matClipboard ? '' : 'disabled'}>Paste Material</button></div>
    <div class="hint">Presets replace the material of the selected object. Sliders edit it live. Glass refracts the scene behind it. Reflection Blur is glossy roughness (0 = mirror); blur is progressive, so higher Quality = smoother.</div>`;
  } else {
    html += `<div class="hint">Select an object to edit its material.</div>`;
  }
  body.innerHTML = html;
  body.querySelectorAll('[data-matpreset]').forEach((sw) => {
    sw.onclick = () => {
      const cur = getSelected();
      if (!cur) { toast('Select an object first'); return; }
      pushUndo();
      const nm = sw.dataset.matpreset;
      const wasTerrain = cur.type === OBJ.terrain;
      const keepTex = { texId: cur.mat.texId, texMode: cur.mat.texMode, texScale: cur.mat.texScale, texMix: cur.mat.texMix };
      cur.mat = materialFromPreset(nm);
      Object.assign(cur.mat, keepTex); // presets don't silently drop an uploaded texture
      if (wasTerrain) cur.mat.diffuse = 0.95;
      if (cur.kind === 'tree') cur.mat.color = hex('#2f5a23');
      changed();
      renderPalette();
    };
  });
  if (sel) {
    body.querySelectorAll('input[data-gradcolor]').forEach((inp) => {
      inp.addEventListener('input', () => {
        terrainOf(sel).gradient[+inp.dataset.gradcolor].color = hex(inp.value);
        syncLegacyTerrain();
        const bar = body.querySelector('.grad-bar');
        if (bar) bar.style.background = gradientCss(terrainOf(sel).gradient);
        changed();
      });
    });
    body.querySelectorAll('input[data-gradat]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const i = +inp.dataset.gradat;
        terrainOf(sel).gradient[i].at = +inp.value / 100;
        terrainOf(sel).gradient.sort((a, b) => a.at - b.at);
        syncLegacyTerrain();
        const bar = body.querySelector('.grad-bar');
        if (bar) bar.style.background = gradientCss(terrainOf(sel).gradient);
        const out = inp.closest('.grad-stop')?.querySelector('.val');
        if (out) out.textContent = inp.value + '%';
        changed();
      });
      inp.addEventListener('change', () => renderPalette());
    });
    body.querySelectorAll('[data-graddel]').forEach((b) => {
      b.onclick = () => {
        if (terrainOf(sel).gradient.length <= 2) return;
        pushUndo();
        terrainOf(sel).gradient.splice(+b.dataset.graddel, 1);
        syncLegacyTerrain();
        changed();
        renderPalette();
      };
    });
    const gradAdd = body.querySelector('#grad-add');
    if (gradAdd) gradAdd.onclick = () => {
      if (terrainOf(sel).gradient.length >= MAX_GRADIENT_STOPS) return;
      pushUndo();
      terrainOf(sel).gradient.push({ at: 0.5, color: gradientColorAt(terrainOf(sel).gradient, 0.5) });
      terrainOf(sel).gradient.sort((a, b) => a.at - b.at);
      syncLegacyTerrain();
      changed();
      renderPalette();
    };
    const gradPreset = body.querySelector('#grad-preset');
    if (gradPreset) gradPreset.onchange = (e) => {
      const g = gradientFromPreset(e.target.value);
      if (!g) return;
      pushUndo();
      terrainOf(sel).gradient = g;
      syncLegacyTerrain();
      changed();
      renderPalette();
      toast('Terrain gradient: ' + e.target.value);
    };
    const texUpload = body.querySelector('#tex-upload');
    if (texUpload) texUpload.onclick = () => pickFile('image/*', async (f) => {
      let tex;
      try { tex = await importImageTexture(f); }
      catch { toast('Could not read that image'); return; }
      pushUndo();
      if (!addTextureToScene(tex)) { state.undo.pop(); return; }
      sel.mat.texId = tex.id;
      if (sel.mat.texMix === 0) sel.mat.texMix = 1;
      changed();
      renderPalette();
      toast('Texture applied: ' + tex.name);
    });
    const texRemove = body.querySelector('#tex-remove');
    if (texRemove) texRemove.onclick = () => {
      pushUndo();
      const id = sel.mat.texId;
      sel.mat.texId = null;
      // drop the image from the scene if nothing else uses it
      if (id && !scene.objects.some((o) => o.mat.texId === id)) {
        scene.textures = (scene.textures || []).filter((t) => t.id !== id);
      }
      changed();
      renderPalette();
      toast('Texture removed');
    };
    const texPick = body.querySelector('#tex-pick');
    if (texPick) texPick.onchange = (e) => {
      if (!e.target.value) return;
      pushUndo();
      sel.mat.texId = e.target.value;
      changed();
      renderPalette();
    };
    const texMode = body.querySelector('#tex-mode');
    if (texMode) texMode.onchange = (e) => {
      pushUndo();
      sel.mat.texMode = e.target.value;
      changed();
    };
    body.querySelectorAll('input[data-texfield]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const k = inp.dataset.texfield;
        sel.mat[k] = parseFloat(inp.value);
        const out = inp.closest('label')?.querySelector('.val');
        if (out) out.textContent = k === 'texScale' ? sel.mat[k].toFixed(1) + '×' : sel.mat[k].toFixed(2);
        changed();
      });
    });
    body.querySelectorAll('input[data-matcolor]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const key = inp.dataset.matcolor;
        if (key === 'emissive') sel.mat.emissive = hex(inp.value);
        else if (key === 'deepColor') sel.mat.deepColor = hex(inp.value);
        else sel.mat.color = hex(inp.value);
        updateMatPreview();
        changed();
      });
    });
    const mc = body.querySelector('#mat-copy');
    if (mc) mc.onclick = () => { matClipboard = structuredClone(sel.mat); toast('Material copied'); renderPalette(); };
    const mp = body.querySelector('#mat-paste');
    if (mp) mp.onclick = () => {
      if (!matClipboard) return;
      pushUndo();
      sel.mat = structuredClone(matClipboard);
      changed();
      renderPalette();
      toast('Material pasted');
    };
    body.querySelectorAll('input[data-matfield]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const k = inp.dataset.matfield;
        const v = parseFloat(inp.value);
        sel.mat[k] = v;
        const out = inp.closest('label')?.querySelector('.val');
        if (out) out.textContent = v.toFixed(2);
        changed();
      });
    });
  }
}

function renderControl(body) {
  const c = scene.camera, d = scene.doc, a = scene.anim;
  body.innerHTML = `<div class="section-title">Camera</div>
  <div class="proj-row">${[['Perspective', 0], ['Panoramic', 1], ['Fisheye', 2], ['Orthographic', 3]]
    .map(([lbl, m]) => `<button class="btn small ${c.mode === m ? 'pressed' : ''}" data-projmode="${m}">${lbl}</button>`).join('')}</div>
  ${range('Field of View', 'data-cam', 'fov', c.fov, 10, 120, 1, 0, '°')}
  ${range('Roll', 'data-cam', 'roll', c.roll, -180, 180, 1, 0, '°')}
  <div class="section-title">Depth of Field</div>
  ${range('Focus Distance', 'data-cam', 'dofFocus', c.dofFocus ?? 3.5, 0.4, 12, 0.05, 2)}
  ${range('Aperture (0 = off)', 'data-cam', 'dofAperture', c.dofAperture ?? 0, 0, 1, 0.01, 2)}
  <div class="hint">Perspective only. Blur is progressive: use Best quality / more samples for a smooth result; low sample counts look grainy.</div>
  <div class="hint">Drag the viewport to orbit. Shift-drag or right-drag to pan. Wheel zooms. Click an object to select it, drag the selected object to move it (Alt-drag = vertical).</div>
  <div class="section-title">Document</div>
  <div class="row">
    <div class="field"><span>Width</span><input type="number" id="doc-w" min="64" max="4096" value="${d.width}" style="width:74px"></div>
    <div class="field"><span>Height</span><input type="number" id="doc-h" min="64" max="4096" value="${d.height}" style="width:74px"></div>
    <button class="btn small" id="doc-apply" style="align-self:flex-end">Apply</button>
  </div>
  <div class="row"><select id="doc-preset">
    <option value="">Preset size…</option>
    <option value="640x480">640 × 480 (4:3)</option>
    <option value="800x600">800 × 600 (4:3)</option>
    <option value="1024x768">1024 × 768 (4:3)</option>
    <option value="1280x720">1280 × 720 (16:9)</option>
    <option value="1600x1200">1600 × 1200 (4:3)</option>
    <option value="1920x1080">1920 × 1080 (16:9)</option>
  </select></div>
  <div class="section-title">Display</div>
  <div class="row">${[['Bitmap', 'bitmap'], ['Wireframe', 'wireframe'], ['Both', 'wireboth']]
    .map(([lbl, m]) => `<button class="btn small ${state.displayMode === m ? 'pressed' : ''}" data-displaymode="${m}">${lbl}</button>`).join('')}
    <span class="hint">Esc cycles</span></div>
  <div class="row"><span>Preview</span><select id="preview-scale" style="width:auto">
    <option value="auto" ${state.previewAuto ? 'selected' : ''}>Auto (adaptive)</option>
    <option value="0.5" ${!state.previewAuto && state.previewScale === 0.5 ? 'selected' : ''}>Fast (½ res)</option>
    <option value="1" ${!state.previewAuto && state.previewScale === 1 ? 'selected' : ''}>Normal</option>
    <option value="1.6" ${!state.previewAuto && state.previewScale === 1.6 ? 'selected' : ''}>Sharp (1.6×)</option>
  </select>
  <label class="hint"><input type="checkbox" id="perf-meter" ${state.perfMeter ? 'checked' : ''}> perf meter</label></div>
  <div class="hint">Auto measures real GPU pass time (timer queries, or an occasional sync sample where unsupported) and shrinks the internal resolution (never above Normal) so dragging stays smooth; while you drag or scrub it drops further and refines back to Quality on release, then probes resolution back up at idle when GPU headroom allows. Status bar shows GPU ms/pass + internal resolution + fps estimate.</div>
  ${range('Exposure', 'data-exposure', 'exposure', scene.exposure ?? 1.3, 0.2, 3, 0.05, 2)}
  <div class="section-title">Render</div>
  <div class="row"><span>Quality</span><select id="render-quality" style="width:auto">
    <option value="4" ${state.quality === 4 ? 'selected' : ''}>Draft (4 samples)</option>
    <option value="24" ${state.quality === 24 ? 'selected' : ''}>Good (24 samples)</option>
    <option value="96" ${state.quality === 96 ? 'selected' : ''}>Best (96 samples)</option>
  </select></div>
  <div class="row">
    <button class="btn" id="ctl-render">Render (Ctrl+R)</button>
    <button class="btn" id="ctl-disk">Render to Disk…</button>
  </div>
  <button class="btn" id="ctl-anim">Render Animation…</button>
  <div class="section-title">Animation</div>
  <div class="row"><span>FPS</span><input type="number" id="anim-fps" min="1" max="60" value="${a.fps}" style="width:58px">
    <span>Frames</span><input type="number" id="anim-frames" min="2" max="600" value="${a.frames}" style="width:70px"></div>
  <div class="row"><span>Easing</span><select id="anim-ease" style="width:auto">
    <option value="linear" ${a.ease !== 'smooth' ? 'selected' : ''}>Linear</option>
    <option value="smooth" ${a.ease === 'smooth' ? 'selected' : ''}>Smooth (ease in/out)</option>
  </select></div>
  <div class="hint">Set the frame on the timeline, place the camera / object / sky / material, then click Add Key. Keys capture camera + full sky (colours, sun, moon, clouds, haze, fog) + selected object transform and material (colour, diffusion, transparency, reflection, roughness) — terrain, water and lights included. Space plays/pauses.</div>
  <div class="hint" id="anim-key-summary">${keySummaryText()}</div>
  ${keyListHtml()}
  <div class="section-title">Camera Views</div>
  <div class="row"><button class="btn small" id="cam-slot-save" ${(scene.cameraSlots || []).length >= MAX_CAMERA_SLOTS ? 'disabled' : ''}>Save Current View</button>
  <span class="hint">${(scene.cameraSlots || []).length}/${MAX_CAMERA_SLOTS} saved</span></div>
  ${(scene.cameraSlots || []).map((sl, i) => `<div class="row"><span class="grow">${esc(sl.name)}</span>
    <button class="btn small" data-camslot="${i}">Recall</button>
    <button class="btn small" data-camslotdel="${i}" title="Delete view">×</button></div>`).join('')}`;
  body.querySelectorAll('[data-projmode]').forEach((b) => {
    b.onclick = () => { scene.camera.mode = +b.dataset.projmode; cameraChanged(); renderPalette(); };
  });
  body.querySelectorAll('[data-displaymode]').forEach((b) => {
    b.onclick = () => setDisplayMode(b.dataset.displaymode);
  });
  const slotSave = body.querySelector('#cam-slot-save');
  if (slotSave) slotSave.onclick = () => {
    scene.cameraSlots = scene.cameraSlots || [];
    if (scene.cameraSlots.length >= MAX_CAMERA_SLOTS) { toast(`Camera view limit (${MAX_CAMERA_SLOTS})`); return; }
    const name = window.prompt('Name this camera view', `View ${scene.cameraSlots.length + 1}`);
    if (name === null) return;
    pushUndo();
    scene.cameraSlots.push({ name: (name || 'View').slice(0, 40), camera: structuredClone(scene.camera) });
    changed();
    renderPalette();
    toast('Camera view saved');
  };
  body.querySelectorAll('[data-camslot]').forEach((b) => {
    b.onclick = () => {
      const sl = (scene.cameraSlots || [])[+b.dataset.camslot];
      if (!sl) return;
      pushUndo();
      scene.camera = structuredClone(sl.camera);
      cameraChanged();
      renderPalette();
      toast('Camera: ' + sl.name);
    };
  });
  body.querySelectorAll('[data-camslotdel]').forEach((b) => {
    b.onclick = () => {
      pushUndo();
      scene.cameraSlots.splice(+b.dataset.camslotdel, 1);
      changed();
      renderPalette();
    };
  });
  body.querySelectorAll('input[data-cam]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const k = inp.dataset.cam, v = parseFloat(inp.value);
      scene.camera[k] = v;
      const out = inp.closest('label')?.querySelector('.val');
      if (out) out.textContent = (k === 'fov' || k === 'roll') ? Math.round(v) + '°' : v.toFixed(2);
      cameraChanged();
    });
  });
  const applyDoc = (w, h) => {
    w = clamp(Math.round(w) || 640, 64, 4096);
    h = clamp(Math.round(h) || 480, 64, 4096);
    scene.doc.width = w; scene.doc.height = h;
    resizeViewport();
    changed();
    renderPalette();
    toast(`Document ${w} × ${h}`);
  };
  body.querySelector('#doc-apply').onclick = () => applyDoc(+body.querySelector('#doc-w').value, +body.querySelector('#doc-h').value);
  body.querySelector('#doc-preset').onchange = (e) => {
    if (!e.target.value) return;
    const [w, h] = e.target.value.split('x').map(Number);
    applyDoc(w, h);
  };
  body.querySelector('#preview-scale').onchange = (e) => {
    if (e.target.value === 'auto') {
      state.previewAuto = true;
      state.previewScale = 1; // Auto ceiling is Normal; Fast/Sharp are manual
      perf.benchmarked = false; // recalibrate at the new ceiling
      perf.passes = 0; perf.emaPassMs = 0;
    } else {
      state.previewAuto = false;
      state.previewScale = +e.target.value;
    }
    savePerfSettings();
    resizeViewport();
    changed();
  };
  body.querySelector('#perf-meter').onchange = (e) => {
    state.perfMeter = e.target.checked;
    savePerfSettings();
    updateStatus();
  };
  body.querySelectorAll('input[data-exposure]').forEach((inp) => {
    inp.addEventListener('input', () => {
      scene.exposure = parseFloat(inp.value);
      const out = inp.closest('label')?.querySelector('.val');
      if (out) out.textContent = scene.exposure.toFixed(2);
      changed();
    });
  });
  body.querySelector('#anim-ease').onchange = (e) => { scene.anim.ease = e.target.value; changed(); };
  body.querySelectorAll('[data-keyjump]').forEach((b) => {
    b.onclick = () => jumpToFrame(+b.dataset.keyjump);
  });
  body.querySelectorAll('[data-keydel]').forEach((b) => {
    b.onclick = () => {
      const [track, frame, ...rest] = b.dataset.keydel.split(':');
      deleteKeyAt(track, +frame, rest.join(':'));
    };
  });
  const q = body.querySelector('#render-quality');
  q.onchange = () => { state.quality = +q.value; };
  body.querySelector('#ctl-render').onclick = renderToViewport;
  body.querySelector('#ctl-disk').onclick = openRenderDialog;
  body.querySelector('#ctl-anim').onclick = openAnimDialog;
  body.querySelector('#anim-fps').onchange = (e) => {
    scene.anim.fps = clamp(+e.target.value || 12, 1, 60);
    buildTimeline();
    renderPalette();
  };
  body.querySelector('#anim-frames').onchange = (e) => {
    scene.anim.frames = clamp(+e.target.value || 60, 2, 600);
    scene.anim.frame = Math.min(scene.anim.frame, scene.anim.frames - 1);
    buildTimeline();
    renderPalette();
  };
}

/* =====================================================================
   terrain editor
   ===================================================================== */
function openTerrainEditor() {
  const t = selectedTerrain();
  if (!t) { toast('Create a Terrain first'); return; }
  closeDialogs();
  pushUndo();
  const map = terrainOf(t);
  const size = map.size;
  const original = {
    data: Float32Array.from(map.data),
    size: map.size,
    scale: [...t.scale], pos: [...t.pos],
  };
  let brushMode = 'raise', brushRadius = 8, brushFlow = 1, brushHard = 0, painting = false;
  let seed = 21, octaves = 5, preset = 'mountains';

  const dlg = openDialog(`<div class="dialog" style="width:660px">
    <div class="dialog-head"><span>Terrain Editor — ${esc(t.name)}</span><button class="btn small" data-close>×</button></div>
    <div class="dialog-body">
      <div class="tered">
        <div class="tered-tools">
          <div class="section-title">Elevation</div>
          <select id="ter-preset">${TERRAIN_PRESETS.map((p) => `<option value="${p}">${p[0].toUpperCase() + p.slice(1)}</option>`).join('')}</select>
          ${range('Octaves', 'data-ter', 'octaves', 5, 2, 8, 1, 0)}
          <label class="slider">Seed<span class="srow"><input type="range" id="ter-seed" min="1" max="99" step="1" value="21"><span class="val">21</span></span></label>
          <button class="btn" id="ter-generate">Generate</button>
          <div class="section-title">Filtering</div>
          <div class="row">
            <button class="btn small" data-filter="blur">Blur</button>
            <button class="btn small" data-filter="sharpen">Sharpen</button>
            <button class="btn small" data-filter="erode">Erode</button>
          </div>
          <div class="row">
            <button class="btn small" data-filter="invert">Invert</button>
            <button class="btn small" data-filter="noise">Noise</button>
            <button class="btn small" data-filter="terraces">Terraces</button>
          </div>
          <div class="section-title">Paintbrush</div>
          <select id="ter-brush"><option value="raise">Raise</option><option value="lower">Lower</option></select>
          <label class="slider">Size<span class="srow"><input type="range" id="ter-radius" min="2" max="40" step="1" value="8"><span class="val">8</span></span></label>
          <label class="slider">Flow<span class="srow"><input type="range" id="ter-flow" min="0.1" max="3" step="0.1" value="1"><span class="val">1.0</span></span></label>
          <label class="slider">Hardness<span class="srow"><input type="range" id="ter-hard" min="0" max="1" step="0.05" value="0"><span class="val">0.00</span></span></label>
          <div class="hint">Drag on the canvas to paint height.</div>
        </div>
        <div class="tered-canvas-wrap"><canvas id="tercanvas"></canvas></div>
        <div class="tered-right">
          <div class="section-title">Terrain Object</div>
          <label class="slider">Height<span class="srow"><input type="range" id="ter-height" min="0.05" max="1.5" step="0.01" value="${t.scale[1]}"><span class="val">${t.scale[1].toFixed(2)}</span></span></label>
          <label class="slider">Width<span class="srow"><input type="range" id="ter-width" min="0.5" max="3" step="0.01" value="${t.scale[0]}"><span class="val">${t.scale[0].toFixed(2)}</span></span></label>
          <div class="section-title">Resolution</div>
          <div class="row"><select id="ter-res" style="width:auto">
            ${[64, 128, 192, 256].map((n) => `<option value="${n}" ${n === size ? 'selected' : ''}>${n} × ${n}</option>`).join('')}
          </select><button class="btn small" id="ter-res-apply">Apply</button></div>
          <div class="hint">Heights are stored 16-bit. Higher resolution = finer detail, bigger scene files.</div>
          <button class="btn" id="ter-import">Import Picture…</button>
          <button class="btn" id="ter-export">Export Heightmap PNG</button>
          <div class="hint">Import any image: its brightness becomes the height map. White is high, black is low.</div>
          <button class="btn small" id="ter-reset">Revert All</button>
        </div>
      </div>
      <div class="dlg-foot">
        <button class="btn" id="ter-ok">OK</button>
        <button class="btn" id="ter-cancel">Cancel</button>
      </div>
    </div>
  </div>`);

  dlg.dataset.terrainEditor = '1';
  const cv = dlg.querySelector('#tercanvas');
  cv.width = size; cv.height = size;
  const c2 = cv.getContext('2d');
  function repaint() {
    const cur = map.size;
    if (cv.width !== cur) { cv.width = cur; cv.height = cur; }
    const img = c2.createImageData(cur, cur);
    const d = map.data;
    for (let i = 0; i < d.length; i++) {
      const v = Math.round(clamp01(d[i]) * 255);
      img.data[i * 4] = v; img.data[i * 4 + 1] = v; img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = 255;
    }
    c2.putImageData(img, 0, 0);
  }
  function commit() {
    map.bytes = toBytes16(map.data);
    syncLegacyTerrain();
    repaint();
    changed();
  }
  repaint();

  dlg.querySelector('#ter-preset').onchange = (e) => { preset = e.target.value; };
  dlg.querySelectorAll('input[data-ter]').forEach((inp) => {
    inp.addEventListener('input', () => {
      octaves = parseInt(inp.value, 10);
      const out = inp.closest('label')?.querySelector('.val');
      if (out) out.textContent = octaves;
    });
  });
  const seedInp = dlg.querySelector('#ter-seed');
  seedInp.oninput = () => { seed = parseInt(seedInp.value, 10); seedInp.parentElement.querySelector('.val').textContent = seed; };
  dlg.querySelector('#ter-generate').onclick = () => {
    const prev = preset !== 'mountains' ? preset : 'mountains';
    map.data = generateTerrain({ size: map.size, preset: prev, seed, octaves });
    commit();
    toast('Terrain generated: ' + prev);
  };
  dlg.querySelectorAll('[data-filter]').forEach((b) => {
    b.onclick = () => {
      const d = map.data;
      const f = b.dataset.filter;
      if (f === 'blur') blur(d, map.size, map.size, 2);
      else if (f === 'sharpen') sharpen(d, map.size, map.size, 0.5);
      else if (f === 'erode') { map.data = erode(d, map.size, map.size, 0.7, 5); }
      else if (f === 'invert') { invert(d); }
      else if (f === 'noise') addNoise(d, Math.floor(Math.random() * 999), 0.07);
      else if (f === 'terraces') quantize(d, 6);
      commit();
    };
  });
  dlg.querySelector('#ter-brush').onchange = (e) => { brushMode = e.target.value; };
  const rad = dlg.querySelector('#ter-radius');
  rad.oninput = () => { brushRadius = parseInt(rad.value, 10); rad.parentElement.querySelector('.val').textContent = brushRadius; };
  const flow = dlg.querySelector('#ter-flow');
  flow.oninput = () => { brushFlow = parseFloat(flow.value); flow.parentElement.querySelector('.val').textContent = brushFlow.toFixed(1); };
  const hard = dlg.querySelector('#ter-hard');
  hard.oninput = () => { brushHard = parseFloat(hard.value); hard.parentElement.querySelector('.val').textContent = brushHard.toFixed(2); };
  dlg.querySelector('#ter-res-apply').onclick = () => {
    const n = parseInt(dlg.querySelector('#ter-res').value, 10);
    if (n === map.size) { toast('Already ' + n + ' × ' + n); return; }
    map.data = resizeHeightmap(map.data, map.size, n);
    map.size = n;
    cv.width = n; cv.height = n;
    commit();
    toast('Terrain resolution ' + n + ' × ' + n);
  };
  dlg.querySelector('#ter-export').onclick = () => {
    const n = map.size;
    const c = document.createElement('canvas'); c.width = n; c.height = n;
    const cx = c.getContext('2d');
    const img = cx.createImageData(n, n);
    const d = map.data;
    for (let i = 0; i < d.length; i++) {
      const v = Math.round(clamp01(d[i]) * 255);
      img.data[i * 4] = v; img.data[i * 4 + 1] = v; img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = 255;
    }
    cx.putImageData(img, 0, 0);
    saveCanvasPng(c, 'bryce-heightmap.png');
    toast('Heightmap saved');
  };
  function paint(e) {
    const r = cv.getBoundingClientRect();
    const fx = clamp((e.clientX - r.left) / r.width, 0, 0.9999);
    const fy = clamp((e.clientY - r.top) / r.height, 0, 0.9999);
    const cur = map.size;
    const x = Math.floor(fx * cur), y = Math.floor(fy * cur);
    applyBrush(map.data, map.size, map.size, x, y, brushRadius, (brushMode === 'raise' ? 0.055 : -0.055) * brushFlow, brushHard);
    commit();
  }
  cv.addEventListener('pointerdown', (e) => { cv.setPointerCapture(e.pointerId); painting = true; paint(e); });
  cv.addEventListener('pointermove', (e) => { if (painting) paint(e); });
  cv.addEventListener('pointerup', () => { painting = false; });
  cv.addEventListener('pointercancel', () => { painting = false; });
  const hInp = dlg.querySelector('#ter-height'), wInp = dlg.querySelector('#ter-width');
  hInp.oninput = () => {
    t.scale[1] = parseFloat(hInp.value);
    hInp.parentElement.querySelector('.val').textContent = t.scale[1].toFixed(2);
    touch();
  };
  wInp.oninput = () => {
    const v = parseFloat(wInp.value);
    t.scale[0] = v; t.scale[2] = v;
    wInp.parentElement.querySelector('.val').textContent = v.toFixed(2);
    touch();
  };
  dlg.querySelector('#ter-import').onclick = () => {
    pickFile('image/*', (f) => {
      const img = new Image();
      img.onload = () => {
        const cur = map.size;
        const tmp = document.createElement('canvas'); tmp.width = cur; tmp.height = cur;
        const tx = tmp.getContext('2d');
        tx.drawImage(img, 0, 0, cur, cur);
        const px = tx.getImageData(0, 0, cur, cur).data;
        const arr = new Float32Array(cur * cur);
        for (let i = 0; i < arr.length; i++) {
          arr[i] = (px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114) / 255;
        }
        map.data = normalize(arr);
        commit();
        toast('Picture imported as terrain');
      };
      img.onerror = () => toast('Could not read that image');
      img.src = URL.createObjectURL(f);
    });
  };
  const revert = () => {
    map.data = Float32Array.from(original.data);
    map.size = original.size;
    map.bytes = toBytes16(map.data);
    syncLegacyTerrain();
    t.scale = [...original.scale];
    t.pos = [...original.pos];
    dlg.remove();
    changed();
    if (state.palette === 'edit' || state.palette === 'materials') renderPalette();
  };
  dlg.querySelector('#ter-reset').onclick = revert;
  dlg.querySelector('#ter-cancel').onclick = revert;
  dlg.querySelector('#ter-ok').onclick = () => {
    dlg.remove();
    changed();
    toast('Terrain updated');
  };
  dlg.querySelector('[data-close]').onclick = () => { dlg.remove(); changed(); };
}

/* =====================================================================
   serialization, files
   ===================================================================== */
function saveScene() {
  download('bryce-scene.br3.json', new Blob([serializeScene(scene)], { type: 'application/json' }));
  state.dirty = false;
  toast('Scene saved (.br3.json — binary .br3 is not supported)');
}
async function copyShareLink() {
  try {
    const code = await encodeSceneForUrl(scene);
    const url = location.origin + location.pathname + '#s=' + code;
    history.replaceState(null, '', '#s=' + code);
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      toast(url.length > 60000
        ? 'Share link copied, but it is ' + Math.round(url.length / 1024) + ' KB (embedded textures) — some apps may truncate it. Save the .br3.json instead.'
        : 'Share link copied (' + Math.round(url.length / 1024) + ' KB URL)');
    } else {
      toast('Share link is in the address bar');
    }
  } catch (err) {
    console.error(err);
    toast('Could not build share link');
  }
}
function loadSceneObject(loaded, label) {
  pushUndo();
  scene = loaded;
  scene.anim.playing = false;
  state.selected = null;
  state.maxSamples = previewTarget();
  if (scene.truncatedObjects) {
    toast(`Loaded, but ${scene.truncatedObjects} object(s) over the ${MAX_OBJECTS} limit were dropped`);
    delete scene.truncatedObjects;
  } else if (scene.droppedTerrains) {
    toast(`Loaded, but ${scene.droppedTerrains} terrain(s) over the ${MAX_TERRAINS} limit were dropped`);
    delete scene.droppedTerrains;
  } else toast(label || 'Scene loaded');
  buildTimeline();
  resizeViewport();
  paletteScrollTop = 0;
  renderPalette();
  paletteToTop(); // demo/load: start at top of palette, not Demo Scenes
  changed();
  state.dirty = false;
}
/* In-app replace confirm (batch 6): native window.confirm is
   suppressed in some embedded/automation browsers (demo load silently
   did nothing in batch-5 QA) and blocks the page. Accessible dialog:
   role=alertdialog, Esc cancels, Enter confirms, focus restored. */
function confirmReplace(what) {
  if (!state.dirty) return Promise.resolve(true);
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const dlg = openDialog(`<div class="dialog confirm-dialog" role="alertdialog" aria-modal="true"
      aria-labelledby="confirm-title" aria-describedby="confirm-body" style="width:380px">
      <div class="dialog-head"><span id="confirm-title">Replace current scene?</span></div>
      <div class="dialog-body">
        <div class="hint" id="confirm-body">You have unsaved changes. ${esc(what)} will replace the current scene (Undo can bring it back).</div>
        <div class="dlg-foot">
          <button class="btn" data-confirm-cancel>Cancel</button>
          <button class="btn" data-confirm-ok>Continue</button>
        </div>
      </div>
    </div>`);
    dlg.dataset.confirmDialog = '1';
    const done = (v) => {
      dlg.remove();
      if (prevFocus && prevFocus.focus) prevFocus.focus();
      resolve(v);
    };
    dlg.querySelector('[data-confirm-ok]').onclick = () => done(true);
    dlg.querySelector('[data-confirm-cancel]').onclick = () => done(false);
    dlg.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Enter') { e.preventDefault(); done(true); }
    });
    dlg.querySelector('[data-confirm-cancel]').focus();
  });
}
async function loadDemo(id) {
  if (!await confirmReplace('Opening a demo scene')) return;
  loadSceneObject(makeDemoScene(id), 'Demo: ' + (DEMO_SCENES.find((d) => d.id === id)?.name || id));
}
async function surpriseMe() {
  if (!await confirmReplace('Surprise Me')) return;
  loadSceneObject(makeSurpriseScene(), 'Surprise scene — hit it again for another');
}
async function newScene() {
  if (!await confirmReplace('New Scene')) return;
  pushUndo();
  scene = makeDefaultScene();
  state.selected = null;
  state.maxSamples = previewTarget();
  buildTimeline();
  resizeViewport();
  renderPalette();
  changed();
  state.dirty = false;
  toast('New scene');
}
function resetCamera() {
  pushUndo();
  scene.camera = { lon: -35, lat: 17, dist: 3.5, target: [0, 0.16, 0], fov: 42, roll: 0, mode: 0, dofFocus: 3.5, dofAperture: 0 };
  cameraChanged();
  toast('Camera reset');
}

/* =====================================================================
   render jobs & dialogs
   ===================================================================== */
function closeDialogs() { const l = $('modal-layer'); if (l) l.innerHTML = ''; }
function openDialog(html) {
  const layer = $('modal-layer');
  const wrap = document.createElement('div');
  wrap.innerHTML = html;
  const dlg = wrap.firstElementChild;
  layer.appendChild(dlg);
  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => { dlg.remove(); }));
  return dlg;
}

function startRenderJob({ w, h, samples, region = null, onProgress, onDone, onCancel }) {
  if (!renderer) { toast('WebGL 2 is not available, cannot render'); onCancel && onCancel(); return null; }
  state.busy = true;
  const job = { cancel: false };
  state.job = job;
  renderer.beginOffscreen(w, h, region);
  let i = 0;
  const finish = () => { state.busy = false; state.job = null; };
  const step = () => {
    if (job.cancel) { finish(); onCancel && onCancel(); touch(); return; }
    const t0 = performance.now();
    do {
      renderer.offscreenSample(scene, i, i === 0 ? [0, 0] : haltonJitter(i));
      i++;
    } while (i < samples && performance.now() - t0 < 28);
    onProgress && onProgress(i, samples);
    if (i < samples) setTimeout(step, 0);
    else {
      const img = renderer.readOffscreen();
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').putImageData(new ImageData(img.data, w, h), 0, 0);
      finish();
      onDone(c);
      touch();
    }
  };
  setTimeout(step, 30);
  return job;
}
function saveCanvasPng(cnv, name) {
  cnv.toBlob((blob) => { if (blob) download(name, blob); }, 'image/png');
}
function saveCanvasAs(cnv, format) {
  const mime = format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
  const ext = format === 'jpeg' ? 'jpg' : format;
  cnv.toBlob((blob) => {
    if (blob) download('bryce-render.' + ext, blob);
    else toast('This browser cannot save ' + format.toUpperCase());
  }, mime, 0.92);
}
function saveImage() {
  if (state.busy) { toast('A render is already running'); return; }
  const w = clamp(scene.doc.width, 64, 2048), h = clamp(scene.doc.height, 64, 2048);
  toast(`Rendering ${w}×${h} image…`);
  startRenderJob({
    w, h, samples: Math.max(24, state.quality),
    onProgress: () => {},
    onDone: (cnv) => { saveCanvasPng(cnv, 'bryce-render.png'); toast('Image saved'); },
  });
}
function openRenderDialog() {
  closeDialogs();
  const d = scene.doc;
  const dlg = openDialog(`<div class="dialog" style="width:480px">
    <div class="dialog-head"><span>Render to Disk</span><button class="btn small" data-close>×</button></div>
    <div class="dialog-body">
      <div class="row">
        <div class="field"><span>Width</span><input type="number" id="rd-w" min="64" max="4096" value="${d.width}" style="width:86px"></div>
        <div class="field"><span>Height</span><input type="number" id="rd-h" min="64" max="4096" value="${d.height}" style="width:86px"></div>
        <div class="field"><span>Format</span><select id="rd-fmt">
          <option value="png">PNG</option><option value="jpeg">JPEG</option><option value="webp">WebP</option>
        </select></div>
        <div class="field"><span>Samples</span><select id="rd-q">
          <option value="4">Draft (4)</option>
          <option value="24" ${state.quality === 24 ? 'selected' : ''}>Good (24)</option>
          <option value="96" ${state.quality === 96 ? 'selected' : ''}>Best (96)</option>
          <option value="192">Final (192)</option>
        </select></div>
      </div>
      <div class="row"><label class="hint"><input type="checkbox" id="rd-region-on" ${state.renderRegion.on ? 'checked' : ''}> Render region only (shown in viewport)</label>
        <div class="field"><span>Left %</span><input type="number" id="rd-rx" min="0" max="99" value="${state.renderRegion.x}" style="width:58px"></div>
        <div class="field"><span>Top %</span><input type="number" id="rd-ry" min="0" max="99" value="${state.renderRegion.y}" style="width:58px"></div>
        <div class="field"><span>Width %</span><input type="number" id="rd-rw" min="1" max="100" value="${state.renderRegion.w}" style="width:58px"></div>
        <div class="field"><span>Height %</span><input type="number" id="rd-rh" min="1" max="100" value="${state.renderRegion.h}" style="width:58px"></div></div>
      <div class="hint">Region renders only that rectangle of the full frame (same camera/framing, fewer pixels — a fast way to check detail or beams at high samples). The raytracer runs in this browser. Big sizes with many samples can take a while. Stop cancels the render.</div>
      <div class="row"><button class="btn" id="rd-start">Render</button><button class="btn" id="rd-stop" disabled>Stop</button><span id="rd-progress" class="hint"></span></div>
      <div id="rd-result"></div>
      <div class="dlg-foot"><button class="btn" data-close>Close</button></div>
    </div>
  </div>`);
  const pr = dlg.querySelector('#rd-progress');
  // Region overlay (batch 8): inputs drive the viewport rectangle live.
  const syncRegion = () => {
    state.renderRegion = {
      on: dlg.querySelector('#rd-region-on').checked,
      x: clamp(+dlg.querySelector('#rd-rx').value || 0, 0, 99),
      y: clamp(+dlg.querySelector('#rd-ry').value || 0, 0, 99),
      w: clamp(+dlg.querySelector('#rd-rw').value || 50, 1, 100),
      h: clamp(+dlg.querySelector('#rd-rh').value || 50, 1, 100),
    };
    overlayKey = ''; drawOverlay();
  };
  for (const id of ['#rd-region-on', '#rd-rx', '#rd-ry', '#rd-rw', '#rd-rh']) {
    dlg.querySelector(id).addEventListener('input', syncRegion);
    dlg.querySelector(id).addEventListener('change', syncRegion);
  }
  dlg.querySelector('#rd-start').onclick = () => {
    const w = clamp(Math.round(+dlg.querySelector('#rd-w').value) || d.width, 64, 4096);
    const h = clamp(Math.round(+dlg.querySelector('#rd-h').value) || d.height, 64, 4096);
    const samples = +dlg.querySelector('#rd-q').value;
    const regionOn = dlg.querySelector('#rd-region-on').checked;
    const rect = regionOn ? regionRect(w, h, {
      x: +dlg.querySelector('#rd-rx').value, y: +dlg.querySelector('#rd-ry').value,
      w: +dlg.querySelector('#rd-rw').value, h: +dlg.querySelector('#rd-rh').value,
    }) : null;
    const outW = rect ? rect.w : w, outH = rect ? rect.h : h;
    dlg.querySelector('#rd-start').disabled = true;
    dlg.querySelector('#rd-stop').disabled = false;
    dlg.querySelector('#rd-result').innerHTML = '';
    startRenderJob({
      w: outW, h: outH, samples, region: rect,
      onProgress: (i, n) => { pr.textContent = `Sample ${i} / ${n}`; },
      onDone: (cnv) => {
        pr.textContent = 'Done';
        dlg.querySelector('#rd-start').disabled = false;
        dlg.querySelector('#rd-stop').disabled = true;
        const res = dlg.querySelector('#rd-result');
        res.innerHTML = '';
        cnv.style.maxWidth = '100%';
        cnv.style.display = 'block';
        cnv.style.border = '2px solid #444';
        res.appendChild(cnv);
        const b = document.createElement('button');
        const fmt = dlg.querySelector('#rd-fmt').value;
        b.className = 'btn'; b.textContent = 'Save ' + fmt.toUpperCase(); b.style.marginTop = '6px';
        b.onclick = () => { saveCanvasAs(cnv, fmt); toast('Image saved'); };
        res.appendChild(document.createElement('br'));
        res.appendChild(b);
        res.appendChild(document.createTextNode(` ${outW}×${outH}${rect ? ` region of ${w}×${h}` : ''} · ${samples} samples`));
      },
      onCancel: () => {
        pr.textContent = 'Cancelled';
        dlg.querySelector('#rd-start').disabled = false;
        dlg.querySelector('#rd-stop').disabled = true;
      },
    });
  };
  dlg.querySelector('#rd-stop').onclick = () => { if (state.job) state.job.cancel = true; };
}

/* ---------------- animation ---------------- */
function lerpTrack(keys, f) {
  const sorted = keys.slice().sort((x, y) => x.f - y.f);
  if (f <= sorted[0].f) return sorted[0];
  if (f >= sorted[sorted.length - 1].f) return sorted[sorted.length - 1];
  let i = 0;
  while (i < sorted.length - 1 && sorted[i + 1].f < f) i++;
  const a = sorted[i], b = sorted[i + 1];
  let t = (f - a.f) / ((b.f - a.f) || 1);
  if (scene.anim.ease === 'smooth') t = t * t * (3 - 2 * t);
  const L = (x, y) => x + (y - x) * t;
  const out = { ...a };
  for (const k of Object.keys(a)) {
    if (k === 'f') continue;
    if (typeof a[k] === 'number' && typeof b[k] === 'number') out[k] = L(a[k], b[k]);
    else if (Array.isArray(a[k]) && Array.isArray(b[k])) {
      out[k] = a[k].map((v, j) => L(v, b[k][j] ?? v));
    }
  }
  return out;
}
function evalAnim(frame) {
  const a = scene.anim;
  if (!a || !a.tracks) return;
  const cam = a.tracks.camera || [];
  if (cam.length) {
    const k = lerpTrack(cam, frame), c = scene.camera;
    c.lon = k.lon; c.lat = k.lat; c.dist = k.dist; c.fov = k.fov ?? c.fov; c.target = [...k.target];
  }
  const skyKeys = a.tracks.sky || [];
  if (skyKeys.length) {
    const k = lerpTrack(skyKeys, frame), sky = scene.sky;
    for (const f of ['sunAz', 'sunEl', 'sunSize', 'sunIntensity', 'cloudCover',
      'cloudSpeed', 'cloudLayer2', 'beamStrength', 'beamDensity', 'cloudShadow',
      'hazeDensity', 'fogDensity', 'stars',
      'moonAz', 'moonEl', 'moonSize', 'moonIntensity']) {
      if (typeof k[f] === 'number') sky[f] = k[f];
    }
    // Colours (batch-4 fix): batch<=3 keys have none, so they leave the
    // live colours untouched instead of stomping them with defaults.
    for (const f of ['zenith', 'horizon', 'ground', 'hazeColor', 'sunColor', 'cloudColor', 'moonColor']) {
      if (Array.isArray(k[f])) sky[f] = [...k[f]];
    }
    // Preset label + moon toggle: exact key frame wins; between two
    // different skies the honest label is Custom.
    const sorted = skyKeys.slice().sort((x, y) => x.f - y.f);
    const exact = sorted.find((x) => x.f === Math.round(frame));
    if (exact) {
      if (exact.name) sky.name = exact.name;
      if (typeof exact.moonOn === 'boolean') sky.moonOn = exact.moonOn;
    } else if (frame > sorted[0].f && frame < sorted[sorted.length - 1].f) {
      let i = 0;
      while (i < sorted.length - 1 && sorted[i + 1].f < frame) i++;
      const ka = sorted[i], kb = sorted[i + 1];
      if (ka.name && kb.name) sky.name = ka.name === kb.name ? ka.name : 'Custom';
      if (typeof ka.moonOn === 'boolean' && typeof kb.moonOn === 'boolean') {
        sky.moonOn = (frame - ka.f) < (kb.f - frame) ? ka.moonOn : kb.moonOn;
      }
    } else {
      const edge = frame <= sorted[0].f ? sorted[0] : sorted[sorted.length - 1];
      if (edge.name) sky.name = edge.name;
      if (typeof edge.moonOn === 'boolean') sky.moonOn = edge.moonOn;
    }
  }
  const ot = a.tracks.objects || {};
  for (const id of Object.keys(ot)) {
    const o = scene.objects.find((x) => x.id === id);
    if (!o || !ot[id].length) continue;
    const k = lerpTrack(ot[id], frame);
    o.pos = [...k.pos]; o.rot = [...k.rot]; o.scale = [...k.scale];
  }
  const mt = a.tracks.materials || {};
  for (const id of Object.keys(mt)) {
    const o = scene.objects.find((x) => x.id === id);
    if (!o || !mt[id].length) continue;
    const k = lerpTrack(mt[id], frame);
    if (Array.isArray(k.color)) o.mat.color = [...k.color];
    if (Array.isArray(k.deepColor)) o.mat.deepColor = [...k.deepColor];
    for (const f of ['diffuse', 'transparency', 'reflection', 'roughness', 'waterDepth', 'foam', 'lightIntensity']) {
      if (typeof k[f] === 'number') o.mat[f] = k[f];
    }
  }
}
function upsertKey(arr, k) {
  const i = arr.findIndex((x) => x.f === k.f);
  if (i >= 0) arr[i] = k; else arr.push(k);
}
function addKey() {
  const a = scene.anim, f = Math.round(a.frame), c = scene.camera;
  a.tracks.camera = a.tracks.camera || [];
  a.tracks.objects = a.tracks.objects || {};
  a.tracks.sky = a.tracks.sky || [];
  a.tracks.materials = a.tracks.materials || {};
  upsertKey(a.tracks.camera, { f, lon: c.lon, lat: c.lat, dist: c.dist, fov: c.fov, target: [...c.target] });
  const sky = scene.sky;
  // Full sky capture (batch-4 fix): colours + preset name included, so
  // scrubbing Blue Skies -> Sunset -> back restores the blue.
  upsertKey(a.tracks.sky, {
    f, name: sky.name, moonOn: !!sky.moonOn,
    sunAz: sky.sunAz, sunEl: sky.sunEl, sunSize: sky.sunSize, sunIntensity: sky.sunIntensity,
    cloudCover: sky.cloudCover, cloudSpeed: sky.cloudSpeed || 0,
    cloudLayer2: sky.cloudLayer2 ?? sky.cloudCover * 0.85,
    beamStrength: sky.beamStrength ?? 0.35, beamDensity: sky.beamDensity ?? 0.45,
    cloudShadow: sky.cloudShadow ?? Math.min(0.55, sky.cloudCover * 0.65),
    hazeDensity: sky.hazeDensity, fogDensity: sky.fogDensity ?? sky.hazeDensity,
    stars: sky.stars, moonAz: sky.moonAz, moonEl: sky.moonEl,
    moonSize: sky.moonSize, moonIntensity: sky.moonIntensity,
    zenith: [...sky.zenith], horizon: [...sky.horizon], ground: [...sky.ground],
    hazeColor: [...sky.hazeColor], sunColor: [...sky.sunColor],
    cloudColor: [...sky.cloudColor], moonColor: [...sky.moonColor],
  });
  const sel = getSelected();
  const parts = ['camera', 'sky'];
  // Every selected object keys transform + material, terrain/water/light
  // included (batch-3 QA: Material tracks stayed 0 for a terrain).
  if (sel) {
    a.tracks.objects[sel.id] = a.tracks.objects[sel.id] || [];
    upsertKey(a.tracks.objects[sel.id], { f, pos: [...sel.pos], rot: [...sel.rot], scale: [...sel.scale] });
    parts.push(sel.name + ' transform');
    a.tracks.materials[sel.id] = a.tracks.materials[sel.id] || [];
    upsertKey(a.tracks.materials[sel.id], {
      f, color: [...sel.mat.color], diffuse: sel.mat.diffuse,
      transparency: sel.mat.transparency, reflection: sel.mat.reflection,
      roughness: sel.mat.roughness || 0, lightIntensity: sel.mat.lightIntensity ?? 1.4,
      waterDepth: sel.mat.waterDepth || 0, foam: sel.mat.foam || 0,
      deepColor: [...(sel.mat.deepColor || [0.02, 0.13, 0.18])],
    });
    parts.push(sel.name + ' material');
  }
  changed();
  refreshKeySummary();
  if (state.palette === 'control') renderPalette();
  toast(`Key added at frame ${f} (${parts.join(' + ')})`);
}
function deleteKey() {
  const a = scene.anim, f = Math.round(a.frame);
  a.tracks.camera = (a.tracks.camera || []).filter((k) => k.f !== f);
  a.tracks.sky = (a.tracks.sky || []).filter((k) => k.f !== f);
  const sel = getSelected();
  if (sel && a.tracks.objects[sel.id]) a.tracks.objects[sel.id] = a.tracks.objects[sel.id].filter((k) => k.f !== f);
  if (sel && a.tracks.materials && a.tracks.materials[sel.id]) {
    a.tracks.materials[sel.id] = a.tracks.materials[sel.id].filter((k) => k.f !== f);
  }
  changed();
  refreshKeySummary();
  if (state.palette === 'control') renderPalette();
  toast(`Key deleted at frame ${f}`);
}
/* Key summary + per-key list (batch 4): counts refresh immediately after
   Add/Del Key; chips jump to a frame, x deletes that one key. */
function keySummaryText() {
  const a = scene.anim;
  const frames = (arr) => (arr || []).map((k) => k.f).sort((x, y) => x - y).join(', ') || 'none';
  const matCount = Object.values(a.tracks.materials || {}).reduce((n, arr) => n + arr.length, 0);
  const objCount = Object.values(a.tracks.objects || {}).reduce((n, arr) => n + arr.length, 0);
  return `Camera keys: ${frames(a.tracks.camera)} · Sky keys: ${frames(a.tracks.sky)} · Object keys: ${objCount} · Material keys: ${matCount}`;
}
function refreshKeySummary() {
  const el = $('anim-key-summary');
  if (el) el.textContent = keySummaryText();
}
function keyListHtml() {
  const a = scene.anim;
  const row = (label, track, id, keys) => {
    if (!keys || !keys.length) return '';
    const chips = keys.slice().sort((x, y) => x.f - y.f).map((k) =>
      `<span class="key-chip"><button class="btn small" data-keyjump="${k.f}" title="Jump to frame ${k.f}">${k.f}</button><button class="btn small" data-keydel="${track}:${k.f}:${esc(id || '')}" title="Delete this key" aria-label="Delete ${esc(label)} key at frame ${k.f}">×</button></span>`).join(' ');
    return `<div class="row key-row"><span class="hint">${esc(label)}</span>${chips}</div>`;
  };
  let html = row('Camera', 'camera', '', a.tracks.camera) + row('Sky', 'sky', '', a.tracks.sky);
  for (const [id, keys] of Object.entries(a.tracks.objects || {})) {
    const o = scene.objects.find((x) => x.id === id);
    html += row((o ? o.name : id) + ' transform', 'objects', id, keys);
  }
  for (const [id, keys] of Object.entries(a.tracks.materials || {})) {
    const o = scene.objects.find((x) => x.id === id);
    html += row((o ? o.name : id) + ' material', 'materials', id, keys);
  }
  return html;
}
function jumpToFrame(f) {
  scene.anim.frame = clamp(Math.round(f), 0, scene.anim.frames - 1);
  scene.anim.playing = false;
  evalAnim(scene.anim.frame);
  state.maxSamples = previewTarget();
  changed();
  updateTimelineUI();
  if (['edit', 'sky', 'materials', 'control'].includes(state.palette)) renderPalette();
}
function deleteKeyAt(track, frame, id) {
  const a = scene.anim;
  if (track === 'camera' || track === 'sky') {
    a.tracks[track] = (a.tracks[track] || []).filter((k) => k.f !== frame);
  } else if (a.tracks[track] && a.tracks[track][id]) {
    a.tracks[track][id] = a.tracks[track][id].filter((k) => k.f !== frame);
    if (!a.tracks[track][id].length) delete a.tracks[track][id];
  }
  changed();
  refreshKeySummary();
  if (state.palette === 'control') renderPalette();
  toast(`Key deleted at frame ${frame}`);
}
let playTs = 0;
function animLoop(ts) {
  const a = scene.anim;
  if (!a.playing) return;
  const dt = Math.min(0.12, (ts - playTs) / 1000);
  playTs = ts;
  a.frame = (a.frame + dt * a.fps) % a.frames;
  evalAnim(Math.floor(a.frame));
  updateTimelineUI();
  state.maxSamples = 1;
  resetFlag = true;
  if (!rafId && !state.busy) rafId = requestAnimationFrame(loop);
  requestAnimationFrame(animLoop);
}
function togglePlay() {
  const a = scene.anim;
  if (a.playing) {
    a.playing = false;
    state.maxSamples = previewTarget();
    changed();
  } else {
    a.playing = true;
    if (a.frame >= a.frames - 1) a.frame = 0;
    playTs = performance.now();
    requestAnimationFrame(animLoop);
    toast('Playing animation');
  }
  updateTimelineUI();
}
function updateTimelineUI() {
  const a = scene.anim;
  const sl = $('tl-slider'), lab = $('tl-frame'), pb = $('tl-play');
  if (!sl) return;
  if (document.activeElement !== sl) sl.value = a.frame;
  if (lab) lab.textContent = `Frame ${Math.floor(a.frame)} / ${a.frames - 1}`;
  if (pb) pb.textContent = a.playing ? '❚❚' : '▶';
}

async function runAnimationRender(samples, onProgress, isCancelled) {
  if (typeof MediaRecorder === 'undefined' || !HTMLCanvasElement.prototype.captureStream) {
    throw new Error('This browser cannot record canvas video (MediaRecorder missing).');
  }
  const w = clamp(scene.doc.width, 64, 1280), h = clamp(scene.doc.height, 64, 1280);
  const c2 = document.createElement('canvas'); c2.width = w; c2.height = h;
  const ctx = c2.getContext('2d');
  const stream = c2.captureStream(0);
  const track = stream.getVideoTracks()[0];
  const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4_000_000 });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  const stopped = new Promise((res) => { rec.onstop = res; });
  rec.start();
  const savedFrame = scene.anim.frame;
  const frames = scene.anim.frames;
  for (let f = 0; f < frames; f++) {
    if (isCancelled()) break;
    evalAnim(f);
    renderer.beginOffscreen(w, h);
    for (let i = 0; i < samples; i++) renderer.offscreenSample(scene, i, i === 0 ? [0, 0] : haltonJitter(i));
    const img = renderer.readOffscreen();
    ctx.putImageData(new ImageData(img.data, w, h), 0, 0);
    track.requestFrame();
    onProgress(f + 1, frames);
    await new Promise((r) => setTimeout(r, 1000 / Math.max(1, scene.anim.fps)));
  }
  rec.stop();
  await stopped;
  evalAnim(savedFrame);
  return new Blob(chunks, { type: 'video/webm' });
}
async function runPngSequence(samples, onProgress, isCancelled) {
  if (!renderer) throw new Error('WebGL 2 is not available');
  const w = clamp(scene.doc.width, 64, 1280), h = clamp(scene.doc.height, 64, 1280);
  const savedFrame = scene.anim.frame;
  const frames = scene.anim.frames;
  const files = [];
  for (let f = 0; f < frames; f++) {
    if (isCancelled()) break;
    evalAnim(f);
    renderer.beginOffscreen(w, h);
    for (let i = 0; i < samples; i++) renderer.offscreenSample(scene, i, i === 0 ? [0, 0] : haltonJitter(i));
    const img = renderer.readOffscreen();
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').putImageData(new ImageData(img.data, w, h), 0, 0);
    const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
    if (!blob) throw new Error('PNG encode failed');
    files.push({
      name: 'bryce-frame-' + String(f).padStart(4, '0') + '.png',
      data: new Uint8Array(await blob.arrayBuffer()),
    });
    onProgress(f + 1, frames);
    await new Promise((r) => setTimeout(r, 0)); // keep UI responsive
  }
  evalAnim(savedFrame);
  if (!files.length) return null;
  return new Blob([zipStore(files)], { type: 'application/zip' });
}
function openAnimDialog() {
  closeDialogs();
  const dlg = openDialog(`<div class="dialog" style="width:520px">
    <div class="dialog-head"><span>Render Animation</span><button class="btn small" data-close>×</button></div>
    <div class="dialog-body">
      <div class="hint">Records ${scene.anim.frames} frames at ${scene.anim.fps} fps. WebM records in real time; PNG sequence is frame-accurate (one PNG per frame, zipped). Keep the tab open.</div>
      <div class="row">
        <div class="field"><span>Format</span><select id="ra-fmt">
          <option value="webm">WebM video</option><option value="pngseq">PNG sequence (.zip)</option></select></div>
        <div class="field"><span>Samples per frame</span><select id="ra-q">
          <option value="1">Fast (1)</option><option value="2" selected>Draft (2)</option><option value="4">Good (4)</option><option value="12">Best (12)</option></select></div>
        <button class="btn" id="ra-start">Render Animation</button>
        <button class="btn" id="ra-stop" disabled>Stop</button>
      </div>
      <div class="row"><span id="ra-progress" class="hint"></span></div>
      <div id="ra-result"></div>
      <div class="dlg-foot"><button class="btn" data-close>Close</button></div>
    </div>
  </div>`);
  const pr = dlg.querySelector('#ra-progress');
  let cancelled = false;
  dlg.querySelector('#ra-start').onclick = async () => {
    if (scene.anim.playing) togglePlay();
    cancelled = false;
    state.busy = true;
    dlg.querySelector('#ra-start').disabled = true;
    dlg.querySelector('#ra-stop').disabled = false;
    const samples = +dlg.querySelector('#ra-q').value;
    const fmt = dlg.querySelector('#ra-fmt').value;
    try {
      const blob = fmt === 'pngseq'
        ? await runPngSequence(samples, (i, n) => { pr.textContent = `Rendering frame ${i} / ${n}`; }, () => cancelled)
        : await runAnimationRender(samples, (i, n) => { pr.textContent = `Rendering ${i} / ${n}`; }, () => cancelled);
      pr.textContent = cancelled ? 'Cancelled' : 'Done';
      if (!cancelled && blob) {
        const url = URL.createObjectURL(blob);
        const res = dlg.querySelector('#ra-result');
        res.innerHTML = '';
        if (fmt === 'webm') {
          const vid = document.createElement('video');
          vid.controls = true; vid.src = url; vid.style.width = '100%'; vid.style.maxWidth = '420px'; vid.style.display = 'block';
          res.appendChild(vid);
        }
        const a = document.createElement('a');
        a.href = url;
        a.download = fmt === 'pngseq' ? 'bryce-frames.zip' : 'bryce-animation.webm';
        a.className = 'btn';
        a.textContent = fmt === 'pngseq' ? 'Save PNG Sequence (.zip)' : 'Save WebM';
        a.style.display = 'inline-block'; a.style.marginTop = '6px';
        res.appendChild(a);
      }
    } catch (err) {
      console.error(err);
      pr.textContent = 'Error: ' + err.message;
      toast('Animation render failed');
    }
    state.busy = false;
    dlg.querySelector('#ra-start').disabled = false;
    dlg.querySelector('#ra-stop').disabled = true;
    touch();
    if (state.palette === 'control') renderPalette();
  };
  dlg.querySelector('#ra-stop').onclick = () => { cancelled = true; };
}

function openDocDialog() {
  closeDialogs();
  const d = scene.doc;
  const dlg = openDialog(`<div class="dialog" style="width:360px">
    <div class="dialog-head"><span>Document Setup</span><button class="btn small" data-close>×</button></div>
    <div class="dialog-body">
      <div class="row">
        <div class="field"><span>Width</span><input type="number" id="dd-w" min="64" max="4096" value="${d.width}" style="width:90px"></div>
        <div class="field"><span>Height</span><input type="number" id="dd-h" min="64" max="4096" value="${d.height}" style="width:90px"></div>
      </div>
      <div class="hint">The working window keeps this aspect ratio. Render to Disk can use any size.</div>
      <div class="dlg-foot"><button class="btn" id="dd-apply">OK</button><button class="btn" data-close>Cancel</button></div>
    </div>
  </div>`);
  dlg.querySelector('#dd-apply').onclick = () => {
    scene.doc.width = clamp(Math.round(+dlg.querySelector('#dd-w').value) || 640, 64, 4096);
    scene.doc.height = clamp(Math.round(+dlg.querySelector('#dd-h').value) || 480, 64, 4096);
    dlg.remove();
    resizeViewport();
    changed();
    renderPalette();
    toast(`Document ${scene.doc.width} × ${scene.doc.height}`);
  };
}
function openShortcuts() {
  closeDialogs();
  openDialog(`<div class="dialog" style="width:420px">
    <div class="dialog-head"><span>Keyboard Shortcuts</span><button class="btn small" data-close>×</button></div>
    <div class="dialog-body" style="font-size:11px;line-height:1.6">
      <div><b>Ctrl+1…5</b> — Create / Edit / Sky &amp; Fog / Materials / Control palette</div>
      <div><b>Ctrl+R</b> — Render in the working window</div>
      <div><b>Ctrl+E</b> — Terrain Editor</div>
      <div><b>Ctrl+Z</b> — Undo</div>
      <div><b>Ctrl+S</b> — Save scene (.br3.json)</div>
      <div><b>Ctrl+D</b> — Duplicate selected object</div>
      <div><b>Ctrl+O</b> — Open scene (.br3.json)</div>
      <div><b>Ctrl+Shift+Z / Ctrl+Y</b> — Redo</div>
      <div><b>Space</b> — Play / pause animation</div>
      <div><b>F</b> — Frame selected object</div>
      <div><b>Arrow keys</b> — Nudge selected object (Shift = up/down)</div>
      <div><b>A/D · W/S · Q/E</b> — Orbit camera / zoom from keyboard (Shift = bigger step)</div>
      <div><b>?</b> — This dialog</div>
      <div><b>Pinch</b> — Zoom (touch) · <b>Two-finger drag</b> — Pan</div>
      <div>Scenes save as <b>.br3.json</b>; binary .br3 files from 1997 cannot be opened. Work autosaves in this browser.</div>
      <div><b>Esc</b> — Cycle display: Bitmap → Wireframe → Wireframe over Bitmap (also in Render menu / Control palette; Render always returns to Bitmap)</div>
      <div><b>Delete</b> — Delete selected object</div>
      <div><b>Drag</b> — Orbit camera · <b>Shift/right-drag</b> — Pan · <b>Wheel</b> — Zoom</div>
      <div><b>Drag selected object</b> — Move on ground plane · <b>Alt-drag any object</b> — Move vertically · Dragging an unselected object orbits (click selects it)</div>
      <div class="dlg-foot"><button class="btn" data-close>Close</button></div>
    </div>
  </div>`);
}
function openAbout() {
  closeDialogs();
  openDialog(`<div class="dialog" style="width:420px">
    <div class="dialog-head"><span>About Bryce 3D — Web</span><button class="btn small" data-close>×</button></div>
    <div class="dialog-body">
      <div class="hint"><b>Bryce 3D (1997)</b> by MetaCreations was a landscape generator and raytracer for Windows 95 and Macintosh. This page is an independent, browser-native recreation in the spirit of that software: terrains, sky, materials and a progressive WebGL 2 raytracer.</div>
      <div class="hint">It is not affiliated with MetaCreations or DAZ 3D. It ships no assets or code from the original product. Scenes save as JSON with the extension <b>.br3.json</b>; binary .br3 files from the 1997 software cannot be opened or saved.</div>
      <div class="hint">Everything renders locally in your browser. No data leaves this page.</div>
      <div class="hint">Build: <b>${BUILD_LABEL}</b> (asset version v=8). If the menu bar does not say ${BUILD_LABEL}, your browser is serving a cached older build.</div>
      <div class="dlg-foot"><button class="btn" data-close>Close</button></div>
    </div>
  </div>`);
}
function openRenderHelp() { openRenderDialog(); }

/* =====================================================================
   menus / tabs / rail / timeline
   ===================================================================== */
const MENUS = [
  ['File', [
    ['New Scene', '', () => newScene()],
    ['Open Scene (.br3.json)…', 'Ctrl+O', () => $('file-open').click()],
    ['Save Scene (.br3.json)', 'Ctrl+S', saveScene],
    ['Copy Share Link', '', copyShareLink],
    null,
    ...DEMO_SCENES.map((d) => ['Demo: ' + d.name, '', () => loadDemo(d.id)]),
    ['🎲 Surprise Me', '', surpriseMe],
    null,
    ['Save Image…', '', saveImage],
    ['Document Setup…', '', openDocDialog],
    null,
    ['Snapshot Scene', '', snapshotScene],
    ['Restore Snapshot', '', () => restoreStoredScene(SNAPSHOT_KEY, 'Snapshot')],
    ['Restore Previous Autosave', '', () => restoreStoredScene(AUTOSAVE_PREV_KEY, 'Previous autosave')],
    ['Clear Autosave', '', () => {
      try {
        localStorage.removeItem('bryce-web-autosave');
        localStorage.removeItem(AUTOSAVE_PREV_KEY);
      } catch (e) { /* ignore */ }
      toast('Autosave cleared (snapshot kept)');
    }],
  ]],
  ['Edit', [
    ['Undo', 'Ctrl+Z', undo],
    ['Redo', 'Ctrl+Shift+Z', redo],
    null,
    ['Reset Scene', '', () => newScene()],
    ['Reset Camera', '', resetCamera],
  ]],
  ['Objects', [
    ['Attributes…', '', () => setPalette('edit')],
    ['Edit Terrain', 'Ctrl+E', openTerrainEditor],
    ['Duplicate', 'Ctrl+D', duplicateSelected],
    ['Drop to Ground', '', dropSelected],
    ['Delete', 'Delete', deleteSelected],
  ]],
  ['Render', [
    ['Render', 'Ctrl+R', renderToViewport],
    ['Render to Disk…', '', openRenderDialog],
    ['Render Animation…', '', openAnimDialog],
    null,
    ['Display: Bitmap', '', () => setDisplayMode('bitmap', true)],
    ['Display: Wireframe', 'Esc', () => setDisplayMode('wireframe', true)],
    ['Display: Wireframe over Bitmap', '', () => setDisplayMode('wireboth', true)],
    null,
    ['Save Image…', '', saveImage],
  ]],
  ['Help', [
    ['Keyboard Shortcuts', '', openShortcuts],
    ['About Bryce 3D — Web', '', openAbout],
  ]],
];
let dropEl = null;
function closeMenu() {
  if (dropEl) { dropEl.remove(); dropEl = null; }
  document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
}
function openMenu(idx, anchor) {
  closeMenu();
  const m = MENUS[idx];
  const drop = document.createElement('div');
  drop.className = 'menu-drop';
  drop.style.left = anchor.offsetLeft + 'px';
  m[1].forEach((it) => {
    if (!it) { const sep = document.createElement('div'); sep.className = 'sep'; drop.appendChild(sep); return; }
    const row = document.createElement('div');
    row.innerHTML = `<span>${esc(it[0])}</span><span>${esc(it[1])}</span>`;
    row.onclick = (e) => { e.stopPropagation(); closeMenu(); it[2] && it[2](); };
    drop.appendChild(row);
  });
  anchor.appendChild(drop);
  anchor.classList.add('open');
  dropEl = drop;
}
function buildMenus() {
  const host = $('menus');
  host.innerHTML = '';
  MENUS.forEach((m, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'menu';
    b.textContent = m[0];
    b.setAttribute('aria-haspopup', 'menu');
    b.setAttribute('aria-expanded', 'false');
    b.onclick = (e) => { e.stopPropagation(); if (b.classList.contains('open')) { closeMenu(); } else openMenu(i, b); };
    host.appendChild(b);
  });
  document.addEventListener('click', closeMenu);
}
const TABS = [['create', 'Create'], ['edit', 'Edit'], ['sky', 'Sky & Fog'], ['materials', 'Materials'], ['control', 'Control']];
const RAIL_ICONS = {
  create: '<svg viewBox="0 0 32 32"><rect width="32" height="32" fill="none"/><polygon points="3,25 12,7 18,18 22,12 29,25" fill="#8a5a2b" stroke="#3a2410"/><rect x="3" y="25" width="26" height="3" fill="#3c7a3c"/></svg>',
  edit: '<svg viewBox="0 0 32 32"><rect x="8" y="9" width="16" height="16" fill="#c9a15b" stroke="#3a2410"/><path d="M16 3v5M16 26v4M4 17h5M24 17h4" stroke="#3a2410" stroke-width="2"/><path d="M16 6l-3 3M16 6l3 3M16 28l-3-3M16 28l3-3" stroke="#3a2410" stroke-width="2" fill="none"/></svg>',
  sky: '<svg viewBox="0 0 32 32"><circle cx="11" cy="11" r="6" fill="#e9a23a" stroke="#7a4a12"/><path d="M8 22a6 6 0 0111-2 5 5 0 016 5H8a4 4 0 010-7z" fill="#f3f3f3" stroke="#555"/></svg>',
  materials: '<svg viewBox="0 0 32 32"><defs><radialGradient id="mg" cx="35%" cy="30%" r="75%"><stop offset="0" stop-color="#fff"/><stop offset=".45" stop-color="#c8512f"/><stop offset="1" stop-color="#3a1410"/></radialGradient></defs><circle cx="16" cy="16" r="11" fill="url(#mg)" stroke="#3a2410"/></svg>',
  control: '<svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="11" fill="#d8d4c8" stroke="#3a2410"/><path d="M16 16l7-7" stroke="#3a2410" stroke-width="2.4"/><circle cx="16" cy="16" r="3" fill="#8a5a2b"/><path d="M16 5v3M16 24v3M5 16h3M24 16h3" stroke="#3a2410"/></svg>',
};
function setPalette(p) { state.palette = p; paletteScrollTop = 0; renderPalette(); paletteToTop(); }
function buildTabs() {
  const tabs = $('tabs');
  const rail = $('rail');
  tabs.innerHTML = '';
  TABS.forEach(([id, label]) => {
    const b = document.createElement('button');
    b.className = 'tab'; b.dataset.pal = id; b.textContent = label;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', id === state.palette ? 'true' : 'false');
    b.onclick = () => setPalette(id);
    tabs.appendChild(b);
  });
  const sp = document.createElement('div'); sp.className = 'tab-spacer'; tabs.appendChild(sp);
  const rb = document.createElement('button');
  rb.className = 'tab render'; rb.textContent = 'Render';
  rb.onclick = renderToViewport;
  tabs.appendChild(rb);
  rail.innerHTML = '';
  TABS.forEach(([id, label]) => {
    const b = document.createElement('button');
    b.className = 'rail-btn'; b.dataset.pal = id; b.title = label;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-selected', id === state.palette ? 'true' : 'false');
    b.innerHTML = RAIL_ICONS[id] || label[0];
    b.onclick = () => setPalette(id);
    rail.appendChild(b);
  });
  // Render lives in the rail too: on phones the rail is the only nav
  // (top tab strip hidden), so Render must not be missing there.
  const rr = document.createElement('button');
  rr.className = 'rail-btn rail-render'; rr.title = 'Render';
  rr.setAttribute('aria-label', 'Render');
  rr.innerHTML = '<svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="10" fill="#e9a23a" stroke="#7a4a12"/><polygon points="13,11 23,16 13,21" fill="#1c1c1c"/></svg>';
  rr.onclick = renderToViewport;
  rail.appendChild(rr);
}
function buildTimeline() {
  const tl = $('timeline');
  if (!tl) return;
  tl.innerHTML = `<button class="btn small" id="tl-play" aria-label="Play or pause animation">${scene.anim.playing ? '❚❚' : '▶'}</button>
    <span id="tl-frame" style="min-width:92px">Frame ${Math.floor(scene.anim.frame)} / ${scene.anim.frames - 1}</span>
    <div class="grow"><input type="range" id="tl-slider" aria-label="Animation frame" min="0" max="${scene.anim.frames - 1}" step="1" value="${Math.floor(scene.anim.frame)}"></div>
    <button class="btn small" id="tl-addkey">Add Key</button>
    <button class="btn small" id="tl-delkey">Del Key</button>
    <span class="hint">${scene.anim.fps} fps</span>`;
  tl.querySelector('#tl-play').onclick = togglePlay;
  const sl = tl.querySelector('#tl-slider');
  sl.addEventListener('pointerdown', () => beginInteractionMode('timeline'));
  sl.addEventListener('pointerup', () => endInteractionMode('timeline'));
  sl.addEventListener('pointercancel', () => endInteractionMode('timeline'));
  sl.oninput = () => {
    if (!perf.interacting.has('timeline')) pulseInteraction('timeline');
    if (scene.anim.playing) { scene.anim.playing = false; }
    scene.anim.frame = +sl.value;
    evalAnim(scene.anim.frame);
    scene.anim.playing = false;
    state.maxSamples = previewTarget();
    changed();
    updateTimelineUI();
    if (['edit', 'sky', 'materials', 'control'].includes(state.palette)) renderPalette();
  };
  tl.querySelector('#tl-addkey').onclick = addKey;
  tl.querySelector('#tl-delkey').onclick = deleteKey;
  updateTimelineUI();
}

/* =====================================================================
   viewport interaction
   ===================================================================== */
let drag = null;
const activePointers = new Map();
let pinch = null;
overlay.addEventListener('pointerdown', (e) => {
  if (state.busy) return;
  beginInteractionMode('viewport');
  overlay.setPointerCapture && overlay.setPointerCapture(e.pointerId);
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (activePointers.size === 2) {
    const [a, b] = [...activePointers.values()];
    pinch = {
      dist: Math.hypot(a.x - b.x, a.y - b.y),
      midX: (a.x + b.x) / 2, midY: (a.y + b.y) / 2,
      camDist: scene.camera.dist,
    };
    drag = null;
    return;
  }
  const pos = eventPos(e);
  const hit = pickObject(pos.x, pos.y);
  if (e.button === 0 && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
    // Dragging orbits unless it starts on the SELECTED object (or Alt is
    // held): a drag starting on an unselected object selects it and
    // orbits, so the generous pick area no longer hijacks orbiting
    // (batch-2 QA). Terrain/water always orbit; click selects them.
    const moveHit = hit && hit.type !== OBJ.terrain && hit.type !== OBJ.water
      && (state.selected === hit.id || e.altKey);
    if (moveHit) {
      if (state.selected !== hit.id) select(hit.id);
      const b = cameraBasis(scene.camera);
      const ray = rayFromScreen(pos.x, pos.y);
      const startHit = rayPlane(ray, hit.pos[1]);
      drag = {
        mode: 'obj', obj: hit, sx: e.clientX, sy: e.clientY, px: pos.x, py: pos.y,
        before: structuredClone(scene), pushed: false, moved: false,
        y0: hit.pos[1], startHit, initPos: [...hit.pos], alt: e.altKey,
      };
      return;
    }
    if (hit) select(hit.id);
    drag = { mode: 'orbit', sx: e.clientX, sy: e.clientY, moved: false, clickedEmpty: !hit,
      before: structuredClone(scene) };
    return;
  }
  drag = { mode: 'pan', sx: e.clientX, sy: e.clientY, moved: false, before: structuredClone(scene) };
});
overlay.addEventListener('pointermove', (e) => {
  if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && activePointers.size >= 2) {
    const [a, b] = [...activePointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    const midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
    if (d > 4 && pinch.dist > 4) {
      scene.camera.dist = clamp(pinch.camDist * pinch.dist / d, 0.5, 40);
    }
    const dx = midX - pinch.midX, dy = midY - pinch.midY;
    pinch.midX = midX; pinch.midY = midY;
    const basis = cameraBasis(scene.camera);
    const sc = (2 * scene.camera.dist * basis.tanFov) / Math.max(1, overlay.clientHeight);
    for (let i = 0; i < 3; i++) scene.camera.target[i] += (-basis.right[i] * dx + basis.up[i] * dy) * sc;
    state.maxSamples = previewTarget();
    touch();
    return;
  }
  if (!drag) return;
  if (drag.mode === 'orbit') {
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (Math.abs(dx) + Math.abs(dy) > 1.5) drag.moved = true;
    if (drag.moved) {
      const deg = orbitDegreesPerPixel(overlay.clientWidth);
      scene.camera.lon -= dx * deg;
      scene.camera.lat = clampLat(scene.camera.lat + dy * deg);
      drag.sx = e.clientX; drag.sy = e.clientY;
      state.maxSamples = previewTarget();
      touch();
    }
    return;
  }
  if (drag.mode === 'pan') {
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (Math.abs(dx) + Math.abs(dy) > 1.5) drag.moved = true;
    drag.sx = e.clientX; drag.sy = e.clientY;
    const b = cameraBasis(scene.camera);
    const s = (2 * scene.camera.dist * b.tanFov) / Math.max(1, overlay.clientHeight);
    for (let i = 0; i < 3; i++) scene.camera.target[i] += (-b.right[i] * dx + b.up[i] * dy) * s;
    state.maxSamples = previewTarget();
    touch();
    return;
  }
  if (drag.mode === 'obj') {
    const pos = eventPos(e);
    if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 6) drag.moved = true;
    if (!drag.moved) return;
    if (!drag.pushed) {
      state.undo.push(drag.before);
      if (state.undo.length > UNDO_LIMIT) state.undo.shift();
      drag.pushed = true;
    }
    const o = drag.obj;
    if (e.altKey || drag.alt) {
      const b = cameraBasis(scene.camera);
      const dyCss = (e.clientY - drag.sy) / Math.max(1, overlay.clientHeight);
      o.pos[1] = drag.initPos[1] - dyCss * 2 * scene.camera.dist * b.tanFov;
      o.pos[0] = drag.initPos[0]; o.pos[2] = drag.initPos[2];
    } else {
      const ray = rayFromScreen(pos.x, pos.y);
      const hp = rayPlane(ray, drag.y0);
      if (hp && drag.startHit) {
        o.pos[0] = drag.initPos[0] + (hp[0] - drag.startHit[0]);
        o.pos[2] = drag.initPos[2] + (hp[2] - drag.startHit[2]);
      }
    }
    if (state.snap) {
      o.pos = o.pos.map((v) => Math.round(v / 0.05) * 0.05);
    }
    state.maxSamples = previewTarget();
    touch();
    if (state.palette === 'edit') renderPalette();
  }
});
function endDrag(e) {
  activePointers.delete(e.pointerId);
  if (activePointers.size === 0) endInteractionMode('viewport');
  if (activePointers.size < 2) pinch = null;
  if (!drag) { if (pinch === null) cameraChanged(); return; }
  const d = drag;
  drag = null;
  if ((d.mode === 'orbit' || d.mode === 'pan') && d.moved && d.before) pushUndo(d.before);
  if (d.mode === 'orbit' && !d.moved && d.clickedEmpty) select(null);
  if (d.mode === 'obj') {
    state.maxSamples = previewTarget();
    if (d.moved) { changed(); renderPalette(); }
    // click-select only: selection is not scene data, don't dirty
  }
  if (d.mode === 'orbit' && d.moved) cameraChanged();
  if (d.mode === 'pan' && d.moved) cameraChanged();
}
overlay.addEventListener('pointerup', endDrag);
overlay.addEventListener('pointercancel', endDrag);
overlay.addEventListener('contextmenu', (e) => e.preventDefault());
overlay.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (state.busy) return;
  pulseInteraction('wheel', 180);
  scene.camera.dist = clamp(scene.camera.dist * Math.exp(e.deltaY * 0.0012), 0.5, 40);
  state.maxSamples = previewTarget();
  scheduleAutosave();
  touch();
}, { passive: false });

/* =====================================================================
   keyboard & file inputs
   ===================================================================== */
const heldCamKeys = new Set();
document.addEventListener('keyup', (e) => {
  heldCamKeys.delete(e.key.toLowerCase());
  if (heldCamKeys.size === 0) {
    clearTimeout(interactionTimers.get('keys'));
    interactionTimers.delete('keys');
    endInteractionMode('keys');
  }
});
window.addEventListener('blur', () => {
  // Never leave interaction mode stuck on focus loss (batch 7).
  heldCamKeys.clear();
  clearInteractionTimers();
  for (const src of [...perf.interacting]) endInteractionMode(src);
});
document.addEventListener('keydown', (e) => {
  if ($('modal-layer')?.querySelector('[data-confirm-dialog]')) return; // dialog owns keys
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey) {
    if (k === 'z' && e.shiftKey) { e.preventDefault(); redo(); }
    else if (k === 'z') { e.preventDefault(); undo(); }
    else if (k === 'y') { e.preventDefault(); redo(); }
    else if (k === 'o') { e.preventDefault(); $('file-open').click(); }
    else if (k === 's') { e.preventDefault(); saveScene(); }
    else if (k === 'r') { e.preventDefault(); renderToViewport(); }
    else if (k === 'e') { e.preventDefault(); openTerrainEditor(); }
    else if (k === 'd') { e.preventDefault(); duplicateSelected(); }
    else if (['1', '2', '3', '4', '5'].includes(e.key)) { e.preventDefault(); setPalette(TABS[+e.key - 1][0]); }
    return;
  }
  if (e.key === 'Escape') {
    const ter = $('modal-layer').querySelector('[data-terrain-editor]');
    if (ter) { ter.querySelector('#ter-cancel')?.click(); return; }
    const dialogs = $('modal-layer').querySelectorAll('.dialog');
    if (dialogs.length) { closeDialogs(); return; }
    if (state.displayMode === 'bitmap') setDisplayMode('wireframe', true);
    else if (state.displayMode === 'wireframe') setDisplayMode('wireboth', true);
    else setDisplayMode('bitmap', true);
    return;
  }
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); return; }
  if (e.key === ' ') { e.preventDefault(); togglePlay(); return; }
  if (k === '?') { openShortcuts(); return; }
  if (['w', 'a', 's', 'd', 'q', 'e'].includes(k) && !e.altKey) {
    // Keyboard camera: A/D orbit lon, W/S orbit lat, Q/E zoom.
    const c = scene.camera, step = e.shiftKey ? 15 : 5;
    if (k === 'a') c.lon -= step;
    else if (k === 'd') c.lon += step;
    else if (k === 'w') c.lat = clampLat(c.lat + step);
    else if (k === 's') c.lat = clampLat(c.lat - step);
    else if (k === 'q') c.dist = clamp(c.dist * 1.12, 0.5, 40);
    else if (k === 'e') c.dist = clamp(c.dist / 1.12, 0.5, 40);
    heldCamKeys.add(k);
    pulseInteraction('keys');
    state.maxSamples = previewTarget();
    cameraChanged();
    return;
  }
  const sel = getSelected();
  if (k === 'f' && sel) {
    pushUndo();
    scene.camera.target = [...sel.pos];
    scene.camera.dist = clamp(Math.max(...sel.scale) * 6, 1.2, 12);
    cameraChanged();
    toast('Framed ' + sel.name);
    return;
  }
  if (sel && e.key.startsWith('Arrow')) {
    e.preventDefault();
    pushUndo();
    const step = state.snap ? 0.05 : 0.02;
    const b = cameraBasis(scene.camera);
    const fwdXZ = [b.fwd[0], 0, b.fwd[2]];
    const fl = Math.hypot(fwdXZ[0], fwdXZ[2]) || 1;
    fwdXZ[0] /= fl; fwdXZ[2] /= fl;
    const rightXZ = [b.right[0], 0, b.right[2]];
    if (e.shiftKey) {
      if (e.key === 'ArrowUp') sel.pos[1] += step;
      if (e.key === 'ArrowDown') sel.pos[1] -= step;
    } else if (e.key === 'ArrowUp') { sel.pos[0] += fwdXZ[0] * step; sel.pos[2] += fwdXZ[2] * step; }
    else if (e.key === 'ArrowDown') { sel.pos[0] -= fwdXZ[0] * step; sel.pos[2] -= fwdXZ[2] * step; }
    else if (e.key === 'ArrowLeft') { sel.pos[0] -= rightXZ[0] * step; sel.pos[2] -= rightXZ[2] * step; }
    else if (e.key === 'ArrowRight') { sel.pos[0] += rightXZ[0] * step; sel.pos[2] += rightXZ[2] * step; }
    heldCamKeys.add(k);
    pulseInteraction('keys');
    changed();
    if (state.palette === 'edit') renderPalette();
  }
});
$('file-open').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const loaded = deserializeScene(String(reader.result));
      if (!await confirmReplace('Opening a scene')) return;
      loadSceneObject(loaded, 'Scene loaded');
    } catch (err) {
      toast(err.message || 'Could not open that file');
    }
  };
  reader.readAsText(f);
  e.target.value = '';
});

/* =====================================================================
   boot
   ===================================================================== */
async function boot() {
  let restored = null;
  if (location.hash.startsWith('#s=')) {
    try { restored = await decodeSceneFromUrl(location.hash.slice(3)); }
    catch (err) { console.error(err); toast('Share link could not be opened'); }
  }
  if (!restored) {
    try {
      const saved = localStorage.getItem('bryce-web-autosave');
      if (saved) restored = deserializeScene(saved);
    } catch (e) { /* ignore corrupt autosave */ }
  }
  if (restored) {
    scene = restored;
    if (scene.truncatedObjects) delete scene.truncatedObjects;
    setTimeout(() => toast(location.hash.startsWith('#s=') ? 'Shared scene loaded' : 'Autosaved scene restored'), 400);
  }
  const bl = $('build-label') || document.querySelector('.menu-right');
  if (bl) bl.textContent = '1997 · WebGL 2 · ' + BUILD_LABEL;
  buildMenus();
  buildTabs();
  buildTimeline();
  renderPalette();
  resizeViewport();
  // Resize is not an edit: re-render without marking the scene dirty
  // (batch-2 QA: unsaved-changes confirm on a pristine default scene).
  const onResize = () => { resizeViewport(); touch(); };
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(onResize).observe($('viewport'));
  }
  window.addEventListener('resize', onResize);
  $('palette-head').addEventListener('click', () => {
    // cycle palettes, like clicking the collapsed Bryce palette header
    const i = TABS.findIndex((t) => t[0] === state.palette);
    setPalette(TABS[(i + 1) % TABS.length][0]);
  });
  // slider/color gesture undo (palette + dialogs)
  let sliderPointer = false;
  for (const host of [$('palette-body'), $('modal-layer')]) {
    host.addEventListener('pointerdown', beginEditCapture, true);
    host.addEventListener('focusin', beginEditCapture, true);
    host.addEventListener('change', endEditCapture, true);
    // Interaction mode while scrubbing sliders / colour pickers: lower
    // internal resolution + 1-2 spp cap, refine on release (batch 5).
    host.addEventListener('pointerdown', (e) => {
      if (e.target && e.target.tagName === 'INPUT'
        && (e.target.type === 'range' || e.target.type === 'color')) {
        sliderPointer = true;
        beginInteractionMode('slider');
      }
    }, true);
    host.addEventListener('input', (e) => {
      // keyboard arrow scrubbing has no pointerup: pulse instead
      if (!sliderPointer && e.target && e.target.tagName === 'INPUT'
        && e.target.type === 'range') pulseInteraction('slider');
    }, true);
    host.addEventListener('change', () => {
      if (!sliderPointer) endInteractionMode('slider');
    }, true);
  }
  const endSlider = () => {
    if (sliderPointer) { sliderPointer = false; endInteractionMode('slider'); }
  };
  window.addEventListener('pointerup', endSlider, true);
  window.addEventListener('pointercancel', endSlider, true);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { touch(); scheduleIdleRecovery(); } // resume preview + recovery probe
  });
  // drag & drop scenes / heightmap images
  const dropHint = $('drop-hint');
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (dropHint) dropHint.hidden = false;
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget && dropHint) dropHint.hidden = true;
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    if (dropHint) dropHint.hidden = true;
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    if (/\.br3$/i.test(f.name) && !/\.br3\.json$/i.test(f.name)) {
      toast('Binary .br3 files cannot be opened — only .br3.json scenes from Bryce Web.');
      return;
    }
    if (/\.json$/i.test(f.name) || f.type === 'application/json') {
      try {
        const loaded = deserializeScene(await f.text());
        if (!await confirmReplace('Opening a scene')) return;
        loadSceneObject(loaded, 'Scene loaded: ' + f.name);
      } catch (err) { toast(err.message || 'Could not open that file'); }
      return;
    }
    if (f.type.startsWith('image/')) {
      const sel = getSelected();
      const dlg = openDialog(`<div class="dialog" style="width:380px">
        <div class="dialog-head"><span>Use Image As…</span><button class="btn small" data-close>×</button></div>
        <div class="dialog-body">
          <div class="hint">${esc(f.name)}</div>
          <button class="btn" id="drop-picture">Picture Object (alpha composites)</button>
          <button class="btn" id="drop-texture" ${sel && sel.type !== OBJ.light ? '' : 'disabled'}>Texture for ${sel ? esc(sel.name) : 'selected object'}</button>
          <button class="btn" id="drop-height">Terrain Heightmap (brightness)</button>
          <div class="dlg-foot"><button class="btn" data-close>Cancel</button></div>
        </div>
      </div>`);
      dlg.querySelector('#drop-picture').onclick = () => { dlg.remove(); createPictureFromFile(f); };
      const texBtn = dlg.querySelector('#drop-texture');
      if (texBtn) texBtn.onclick = async () => {
        dlg.remove();
        let tex;
        try { tex = await importImageTexture(f); }
        catch { toast('Could not read that image'); return; }
        pushUndo();
        if (!addTextureToScene(tex)) { state.undo.pop(); return; }
        sel.mat.texId = tex.id;
        if (sel.mat.texMix === 0) sel.mat.texMix = 1;
        changed();
        renderPalette();
        toast('Texture applied to ' + sel.name);
      };
      dlg.querySelector('#drop-height').onclick = () => {
        dlg.remove();
        const t = selectedTerrain();
        if (!t) { toast('Create a Terrain first, then drop an image to use as its heightmap'); return; }
        const img = new Image();
        img.onload = () => {
          pushUndo();
          const map = terrainOf(t);
          const n = map.size;
          const tmp = document.createElement('canvas'); tmp.width = n; tmp.height = n;
          const tx = tmp.getContext('2d');
          tx.drawImage(img, 0, 0, n, n);
          const px = tx.getImageData(0, 0, n, n).data;
          const arr = new Float32Array(n * n);
          for (let i = 0; i < arr.length; i++) {
            arr[i] = (px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114) / 255;
          }
          map.data = normalize(arr);
          map.bytes = toBytes16(map.data);
          syncLegacyTerrain();
          changed();
          toast('Image dropped as heightmap for ' + t.name);
        };
        img.onerror = () => toast('Could not read that image');
        img.src = URL.createObjectURL(f);
      };
      return;
    }
    toast('Drop a .br3.json scene or an image (picture / texture / heightmap)');
  });
  changed();
  state.dirty = false;
  if (renderer) drawOverlay();
  try {
    if (!localStorage.getItem('bryce-web-seen')) {
      localStorage.setItem('bryce-web-seen', '1');
      setTimeout(() => toast('Welcome to Bryce 3D Web — try a Demo Scene in Create, or press ? for help'), 600);
    }
  } catch (e) { /* ignore */ }
}
boot();

// expose for debugging / tests in browser console
window.bryce = {
  get scene() { return scene; }, set scene(v) { scene = v; },
  state, perf, renderer, build: BUILD_LABEL, serializeScene: () => serializeScene(scene), deserializeScene, evalAnim, addKey, deleteKey, deleteKeyAt, jumpToFrame, keySummaryText, changed, loadDemo, surpriseMe, snapshotScene, restoreStoredScene, scheduleIdleRecovery,
};
