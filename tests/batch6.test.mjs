// Batch 8: true GPU timing, camera-only dirty + in-app confirm,
// water depth/foam, upper cloud layer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createPerfState, notePassTime, adaptScale, interactionCaps,
  calibrateFromBenchmark, formatPerfMeter, fpsEstimate, createGpuTimer,
} from '../js/perf.js';
import { serializeScene, deserializeScene, sanitizeSky } from '../js/scene-io.js';
import { makeDefaultScene, skyFromPreset, MATERIAL_PRESETS } from '../js/presets.js';

const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('version bump: Batch 8 label + ?v=8 assets everywhere', () => {
  const html = read('index.html');
  assert.match(html, /style\.css\?v=8/);
  assert.match(html, /js\/app\.js\?v=8/);
  assert.match(html, /Batch 8/);
  for (const f of ['js/app.js', 'js/presets.js', 'js/scene-io.js', 'js/gl-renderer.js']) {
    for (const m of read(f).matchAll(/from '(\.\/[^']+)'/g)) {
      assert.ok(m[1].endsWith('?v=8'), `${f}: ${m[1]}`);
    }
  }
  assert.match(read('js/app.js'), /BUILD_LABEL = 'Batch 8'/);
});

/* Fake WebGL2 timer-query surface. */
function fakeGl({ ext = true, disjoint = false } = {}) {
  const queries = [];
  return {
    QUERY_RESULT_AVAILABLE: 0x8867, QUERY_RESULT: 0x8866,
    _queries: queries, _disjoint: disjoint,
    getExtension(name) {
      return ext && name === 'EXT_disjoint_timer_query_webgl2'
        ? { TIME_ELAPSED_EXT: 0x88bf, GPU_DISJOINT_EXT: 0x8fbb } : null;
    },
    createQuery() { const q = { ns: 0, ready: false, deleted: false }; queries.push(q); return q; },
    beginQuery() {},
    endQuery() {},
    deleteQuery(q) { q.deleted = true; },
    getParameter(p) { return p === 0x8fbb ? this._disjoint : 0; },
    getQueryParameter(q, p) { return p === 0x8867 ? q.ready : q.ns; },
  };
}

test('gpu timer: harvests ns -> ms, pending cap, disjoint discards', () => {
  const gl = fakeGl();
  const t = createGpuTimer(gl);
  assert.equal(t.source, 'gpu');
  assert.equal(t.begin(), true); assert.equal(t.end(), true);
  assert.deepEqual(t.poll(), []); // not ready yet, no stall
  gl._queries[0].ready = true; gl._queries[0].ns = 25_000_000;
  assert.deepEqual(t.poll(), [25]);
  assert.equal(gl._queries[0].deleted, true);
  // pending cap: 4 in flight, 5th pass untimed
  for (let i = 0; i < 4; i++) { assert.equal(t.begin(), true); t.end(); }
  assert.equal(t.begin(), false);
  assert.equal(t.pendingCount, 4);
  // disjoint event invalidates everything in flight
  gl._disjoint = true;
  assert.deepEqual(t.poll(), []);
  assert.equal(t.pendingCount, 0);
  assert.ok(gl._queries.slice(1).every((q) => q.deleted));
  // invalid results skipped
  gl._disjoint = false;
  t.begin(); t.end();
  const q = gl._queries[gl._queries.length - 1];
  q.ready = true; q.ns = NaN;
  assert.deepEqual(t.poll(), []);
});

test('gpu timer: no extension -> sync source, begin/poll inert', () => {
  const t = createGpuTimer(fakeGl({ ext: false }));
  assert.equal(t.source, 'sync');
  assert.equal(t.begin(), false);
  assert.deepEqual(t.poll(), []);
  assert.equal(createGpuTimer(null).source, 'sync');
});

test('meter labels timing source + fps estimate; phone 30fps target', () => {
  const perf = createPerfState();
  for (let i = 0; i < 5; i++) notePassTime(perf, 40, 'gpu');
  assert.equal(perf.timingSource, 'gpu');
  assert.equal(Math.round(fpsEstimate(perf)), 25);
  assert.match(formatPerfMeter(perf, 1050, 788, false),
    /40 ms\/pass \(gpu\) · 1050×788 · ~25 fps/);
  const sync = createPerfState();
  notePassTime(sync, 12, 'sync');
  assert.match(formatPerfMeter(sync, 800, 600, true), /\(sync\)/);
  // phone target: 40 ms passes are near-budget, calibration shrinks less
  const phone = createPerfState(); phone.targetMs = 33.3;
  for (let i = 0; i < 4; i++) notePassTime(phone, 40, 'gpu');
  const sPhone = calibrateFromBenchmark(phone);
  const desk = createPerfState();
  for (let i = 0; i < 4; i++) notePassTime(desk, 40, 'gpu');
  const sDesk = calibrateFromBenchmark(desk);
  assert.ok(sPhone > sDesk, `phone ${sPhone} vs desk ${sDesk}`);
  assert.ok(sDesk < 0.7, `real GPU ms now shrink Auto, got ${sDesk}`);
  // interaction caps keep batch-5 numbers; slow threshold scales
  const p2 = createPerfState();
  for (let i = 0; i < 5; i++) notePassTime(p2, 20, 'gpu');
  assert.deepEqual(interactionCaps(p2), { maxSamples: 2, scaleFactor: 0.62 });
  const p3 = createPerfState(); p3.targetMs = 33.3;
  for (let i = 0; i < 5; i++) notePassTime(p3, 40, 'gpu');
  assert.equal(interactionCaps(p3).maxSamples, 2); // 40 < 33.3*1.7 on phone
  const p4 = createPerfState();
  for (let i = 0; i < 5; i++) notePassTime(p4, 40, 'gpu');
  assert.equal(interactionCaps(p4).maxSamples, 1); // desktop: very slow
  assert.ok(adaptScale(p4, { interacting: true }) <= 1);
});

test('app wiring: gpu harvest, sync fallback cadence, no submit timing', () => {
  const app = read('js/app.js');
  assert.match(app, /pollPassTimes\(\)/);
  assert.match(app, /notePassTime\(perf, ms, 'gpu', \{ interacting \}\)/);
  assert.match(app, /notePassTime\(perf, syncMs, 'sync', \{ interacting: isInteracting\(perf\) \}\)/);
  assert.match(app, /perf\.passes < 4 \|\| syncSampleCounter % 60 === 0/);
  assert.doesNotMatch(app, /notePassTime\(perf, performance\.now\(\) - p0\)/);
  assert.match(app, /perf\.targetMs = 33\.3/);
  assert.match(app, /applyPerfAdaptation\(\)/);
  const r = read('js/gl-renderer.js');
  assert.match(r, /createGpuTimer\(gl\)/);
  assert.match(r, /EXT_disjoint_timer_query_webgl2|createGpuTimer/);
  assert.match(read('js/perf.js'), /GPU_DISJOINT_EXT/);
  assert.match(r, /gl\.finish\(\)/); // sync fallback
});

test('camera-only changes do not dirty; in-app confirm replaces native', () => {
  const app = read('js/app.js');
  assert.match(app, /function cameraChanged\(\) \{ changed\(\{ cameraOnly: true \}\); \}/);
  assert.match(app, /if \(!opts\.cameraOnly\) state\.dirty = true;/);
  assert.match(app, /scheduleAutosave\(\);\n  touch\(\);\n\}\nfunction cameraChanged/); // autosave still captures camera
  for (const frag of [
    "if (d.mode === 'orbit' && d.moved) cameraChanged();",
    "if (d.mode === 'pan' && d.moved) cameraChanged();",
    'scene.camera.mode = +b.dataset.projmode; cameraChanged();',
  ]) assert.ok(app.includes(frag), frag);
  assert.ok((app.match(/cameraChanged\(\)/g) || []).length >= 8);
  assert.doesNotMatch(app, /return window\.confirm/);
  assert.match(app, /role="alertdialog" aria-modal="true"/);
  assert.match(app, /data-confirm-ok/);
  assert.match(app, /e\.key === 'Escape'[\s\S]{0,120}done\(false\)/);
  assert.match(app, /e\.key === 'Enter'[\s\S]{0,60}done\(true\)/);
  assert.match(app, /async function loadDemo/);
  assert.match(app, /if \(!await confirmReplace\('Opening a demo scene'\)\) return;/);
  assert.match(app, /if \(!state\.dirty\) return Promise\.resolve\(true\);/);
});

test('water depth/foam + cloud layer: presets, sanitize hostile, round-trip', () => {
  assert.ok(MATERIAL_PRESETS.Water.waterDepth > 0);
  assert.ok(MATERIAL_PRESETS.Water.foam > 0);
  assert.ok(skyFromPreset('Blue Skies').cloudLayer2 > 0);
  const scene = makeDefaultScene();
  const water = scene.objects.find((o) => o.type === 12);
  water.mat.waterDepth = 0.8; water.mat.foam = 0.4;
  water.mat.deepColor = [0.01, 0.2, 0.3];
  scene.sky.cloudLayer2 = 0.33;
  const back = deserializeScene(serializeScene(scene));
  const bw = back.objects.find((o) => o.type === 12);
  assert.equal(bw.mat.waterDepth, 0.8);
  assert.equal(bw.mat.foam, 0.4);
  assert.deepEqual(bw.mat.deepColor, [0.01, 0.2, 0.3]);
  assert.equal(back.sky.cloudLayer2, 0.33);
  // hostile values clamp; legacy water (no fields) gains preset defaults
  const hostile = JSON.parse(serializeScene(scene));
  const hw = hostile.objects.find((o) => o.type === 12);
  hw.mat.waterDepth = 99; hw.mat.foam = -5; hw.mat.deepColor = ['x', null, 7];
  hostile.sky.cloudLayer2 = 'lots';
  const clean = deserializeScene(JSON.stringify(hostile));
  const cw = clean.objects.find((o) => o.type === 12);
  assert.equal(cw.mat.waterDepth, 1);
  assert.equal(cw.mat.foam, 0);
  assert.ok(cw.mat.deepColor.every((v) => v >= 0 && v <= 1));
  assert.ok(clean.sky.cloudLayer2 >= 0 && clean.sky.cloudLayer2 <= 1);
  const legacy = JSON.parse(serializeScene(scene));
  const lw = legacy.objects.find((o) => o.type === 12);
  delete lw.mat.waterDepth; delete lw.mat.foam; delete lw.mat.deepColor;
  delete legacy.sky.cloudLayer2;
  const lback = deserializeScene(JSON.stringify(legacy));
  const lbw = lback.objects.find((o) => o.type === 12);
  assert.equal(lbw.mat.waterDepth, MATERIAL_PRESETS.Water.waterDepth);
  assert.ok(lback.sky.cloudLayer2 > 0);
  assert.equal(sanitizeSky({ name: 'Blue Skies', cloudLayer2: 5 }).cloudLayer2, 1);
});

test('shader: water depth/foam + cloud layer, uniforms uploaded', () => {
  const r = read('js/gl-renderer.js');
  assert.match(r, /uniform vec3 uWaterDeepCol/);
  assert.match(r, /uniform vec2 uWaterParams/);
  assert.match(r, /uniform float uCloudLayer2/);
  assert.match(r, /float waterDepthAt\(vec2 xz, float waterY\)/);
  assert.match(r, /1\.0 - exp\(-path \* uWaterParams\.x/); // absorption
  assert.match(r, /uWaterParams\.y > 0\.001/); // foam gate
  assert.match(r, /uQualityTier == 0\n\s*\? noise2\(p\.xz\*9\.0/); // interaction foam: single-octave (batch 7)
  assert.match(r, /uCloudLayer2 > 0\.001/);
  assert.match(r, /uQualityTier == 0 \? noise2\(cuv2\*1\.3\) : fbm2\(cuv2\)/); // batch-7 scale
  assert.match(r, /gl\.uniform2f\(u\.uWaterParams/);
  assert.match(r, /gl\.uniform1f\(u\.uCloudLayer2/);
  // every declared trace uniform is in the upload list (batch-5 lesson)
  const declared = new Set();
  for (const m of r.matchAll(/uniform\s+\w+\s+([^;]+);/g)) {
    for (const part of m[1].split(',')) {
      const n = part.trim().match(/^(\w+)/);
      if (n) declared.add(n[1]);
    }
  }
  const listBlock = r.match(/for \(const name of \[([\s\S]*?)\]\)/)[1];
  const listed = new Set([...listBlock.matchAll(/'(\w+)'/g)].map((m) => m[1]));
  for (const name of declared) {
    if (name === 'uExposure' || name === 'uTex') continue;
    assert.ok(listed.has(name), `uniform ${name} declared but never uploaded`);
  }
  // UI controls exist
  const app = read('js/app.js');
  assert.match(app, /Upper Cloud Layer/);
  assert.match(app, /Water Depth &amp; Shore/);
  assert.match(app, /'Shore Foam', 'data-matfield', 'foam'/);
  assert.match(app, /cloudLayer2: sky\.cloudLayer2/); // keyframe capture
});
