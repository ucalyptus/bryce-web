// Batch 5: performance first — adaptive preview, interaction mode,
// perf meter, shader hot-path wins, idle-cost pauses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createPerfState, notePassTime, adaptScale, interactionCaps,
  beginInteraction, endInteraction, isInteracting,
  calibrateFromBenchmark, sanitizePerfSettings, formatPerfMeter,
} from '../js/perf.js';

const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('version bump: Batch 8 label + ?v=8 assets everywhere', () => {
  const html = read('index.html');
  assert.match(html, /style\.css\?v=8/);
  assert.match(html, /js\/app\.js\?v=8/);
  assert.match(html, /Batch 8/);
  for (const f of ['js/app.js', 'js/presets.js', 'js/scene-io.js']) {
    for (const m of read(f).matchAll(/from '(\.\/[^']+)'/g)) {
      assert.ok(m[1].endsWith('?v=8'), `${f}: ${m[1]}`);
    }
  }
  assert.match(read('js/app.js'), /BUILD_LABEL = 'Batch 8'/);
  assert.match(read('js/app.js'), /from '\.\/perf\.js\?v=8'/);
});

test('adaptive scale shrinks under slow passes, clamps, no oscillation', () => {
  const perf = createPerfState();
  for (let i = 0; i < 8; i++) notePassTime(perf, 66); // 4x over 16.7ms budget
  const s1 = adaptScale(perf, { interacting: true });
  assert.ok(s1 < 1 && s1 >= 0.65, `first step clamped, got ${s1}`);
  // cooldown: immediate re-adapt is a no-op
  assert.equal(adaptScale(perf, { interacting: true }), s1);
  // keep feeding slow passes at the smaller scale: scale keeps dropping
  // toward the floor but never below 0.25
  for (let round = 0; round < 20; round++) {
    // interaction-tier passes (batch 7: separate EMA, judged on those)
    for (let i = 0; i < 8; i++) notePassTime(perf, 66 * perf.autoScale * perf.autoScale, 'gpu', { interacting: true });
    adaptScale(perf, { interacting: true });
    assert.ok(perf.autoScale >= 0.25 && perf.autoScale <= 1);
  }
  assert.ok(perf.autoScale < 0.75, `converged down, got ${perf.autoScale}`);
  // fast passes grow back toward (never above) the ceiling — idle
  // only since batch 7 (scale-up while interacting overshot on release)
  for (let round = 0; round < 30; round++) {
    for (let i = 0; i < 8; i++) notePassTime(perf, 2);
    adaptScale(perf, { interacting: false });
    assert.ok(perf.autoScale <= 1);
  }
  assert.ok(perf.autoScale > 0.9, `recovered, got ${perf.autoScale}`);
  // inside hysteresis band: hold
  const p2 = createPerfState();
  for (let i = 0; i < 8; i++) notePassTime(p2, 18);
  assert.equal(adaptScale(p2, { interacting: true }), 1);
  // idle tolerates slower passes than interaction
  const p3 = createPerfState();
  for (let i = 0; i < 8; i++) notePassTime(p3, 30);
  assert.equal(adaptScale(p3, { interacting: false }), 1);
  assert.ok(adaptScale(p3, { interacting: true }) <= 1); // judged on interaction EMA now
});

test('first-load calibration jumps once, then never again', () => {
  const perf = createPerfState();
  for (let i = 0; i < 4; i++) notePassTime(perf, 67); // ~4x budget
  const s = calibrateFromBenchmark(perf);
  assert.ok(Math.abs(s - 0.5) < 0.06, `sqrt(1/4)=0.5, got ${s}`);
  assert.equal(calibrateFromBenchmark(perf), s);
  const fast = createPerfState();
  for (let i = 0; i < 4; i++) notePassTime(fast, 8);
  assert.equal(calibrateFromBenchmark(fast), 1);
});

test('interaction mode state transitions + caps', () => {
  const perf = createPerfState();
  assert.equal(isInteracting(perf), false);
  assert.equal(beginInteraction(perf, 'viewport'), true);
  assert.equal(beginInteraction(perf, 'slider'), false); // already in mode
  assert.equal(endInteraction(perf, 'viewport'), false); // slider still held
  assert.equal(isInteracting(perf), true);
  assert.equal(endInteraction(perf, 'slider'), true); // mode ends
  assert.equal(endInteraction(perf, 'slider'), true); // idempotent
  const caps = interactionCaps(perf);
  assert.ok(caps.maxSamples >= 1 && caps.maxSamples <= 2);
  assert.ok(caps.scaleFactor > 0.3 && caps.scaleFactor < 1);
  for (let i = 0; i < 6; i++) notePassTime(perf, 60);
  assert.equal(interactionCaps(perf).maxSamples, 1); // very slow -> 1 spp
});

test('perf settings sanitize hostile input', () => {
  assert.deepEqual(sanitizePerfSettings(null), { auto: true, scale: 1, meter: true });
  assert.deepEqual(sanitizePerfSettings('x'), { auto: true, scale: 1, meter: true });
  assert.equal(sanitizePerfSettings({ auto: 'yes' }).auto, true);
  assert.equal(sanitizePerfSettings({ auto: false }).auto, false);
  assert.equal(sanitizePerfSettings({ scale: 999 }).scale, 2);
  assert.equal(sanitizePerfSettings({ scale: NaN }).scale, 1);
  assert.equal(sanitizePerfSettings({ scale: 0.5 }).scale, 0.5);
  assert.equal(sanitizePerfSettings({ meter: 0 }).meter, true);
});

test('perf meter format', () => {
  const perf = createPerfState();
  assert.equal(formatPerfMeter(perf, 800, 600, false), '');
  for (let i = 0; i < 5; i++) notePassTime(perf, 20);
  const txt = formatPerfMeter(perf, 672, 504, true);
  assert.match(txt, /20 ms\/pass · 672×504 · ~50 fps · 50 spp\/s · fast/); // batch 6: fps estimate
});

test('app wiring: interaction sources, release refines, meter, idle pauses', () => {
  const app = read('js/app.js');
  for (const src of ['viewport', 'slider', 'timeline', 'wheel', 'keys']) {
    assert.ok(app.includes(`'${src}'`), `interaction source ${src}`);
  }
  assert.match(app, /pointercancel.*endSlider|endSlider.*pointercancel/s);
  assert.match(app, /endInteractionMode\(source\)[\s\S]{0,300}state\.maxSamples = Math\.max\(1, state\.quality\)/);
  assert.match(app, /previewTarget\(\) \{[\s\S]{0,300}interactionCaps\(perf\)\.maxSamples/);
  assert.match(app, /Auto \(adaptive\)/);
  assert.match(app, /perf-meter/);
  assert.match(app, /formatPerfMeter\(perf, canvas\.width, canvas\.height/);
  assert.match(app, /document\.hidden/);
  assert.match(app, /visibilitychange/);
  assert.match(app, /lastActivityAt < 30000/); // cloud drift idle pause
  assert.match(app, /notePassTime\(perf/);
  assert.match(app, /calibrateFromBenchmark\(perf\)/);
  assert.match(app, /sanitizePerfSettings\(JSON\.parse\(localStorage\.getItem\('bryce-web-perf'\)/);
  // explicit Render bypasses interaction caps
  assert.match(app, /perf\.interacting\.clear\(\)/);
});

test('renderer: tier plumbing, uObjRough uploaded, hot-path guards', () => {
  const r = read('js/gl-renderer.js');
  assert.match(r, /uniform int uQualityTier/);
  assert.match(r, /'uObjRough', 'uQualityTier', 'uNumTer'/); // batch-4 bug: roughness never uploaded
  assert.match(r, /previewSample\(scene, sampleIndex, jitter = \[0, 0\], tier = 1, opts = \{\}\)/); // batch 6: syncTime opt
  assert.match(r, /_drawSample\(scene, this\._off, sampleIndex, jitter\)/); // final = tier 1
  assert.match(r, /int maxBounce = uQualityTier == 0 \? 2 : 4/);
  assert.match(r, /length\(p - uObjPos\[i\]\) - length\(uObjScale\[i\]\) \* 1\.3/);
  assert.match(r, /gSkyAmbTop = skyColor\(vec3\(0\.0, 1\.0, 0\.0\)\)/);
  assert.match(r, /uNumTer > 0/);
  assert.match(r, /this\._pack = \{/); // reused packing buffers
  // every declared trace uniform is in the upload list (or display prog)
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
    if (name === 'uExposure' || name === 'uTex') continue; // display program
    assert.ok(listed.has(name), `uniform ${name} declared but never uploaded`);
  }
});
