// Batch 8: shore-foam + upper-cloud visibility fixes, volumetric light
// beams, cloud shadows, render region.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  foamAmount, upperCloudAlpha, beamPhase, cloudShadowFactor, regionRect,
} from '../js/gl-renderer.js';
import { serializeScene, deserializeScene, sanitizeSky } from '../js/scene-io.js';
import { makeDefaultScene, skyFromPreset, SKY_PRESETS, MATERIAL_PRESETS } from '../js/presets.js';
import {
  createPerfState, notePassTime, adaptScale, interactionCaps, formatPerfMeter,
} from '../js/perf.js';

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
  assert.match(read('package.json'), /tests\/batch7\.test\.mjs/);
});

test('foam math: shoreline band is strong, wide, and bounded', () => {
  // At the waterline with default-ish noise the band must read clearly
  // (batch 6 peaked ~0.3 under reflection; QA could not see it).
  assert.ok(foamAmount(0, 0.6, 0.5, 0.5) > 0.3);
  // Patches (high noise + lap crest) read strongly; troughs break up
  // the uniform halo owner QA saw top-down.
  assert.ok(foamAmount(0, 0.6, 0.7, 0.8) > 0.55);
  assert.ok(foamAmount(0, 0.6, 0.3, 0.1) < 0.15);
  // Still present a little way out (wider band), gone in deep water.
  assert.ok(foamAmount(0.05, 0.6, 0.7, 0.8) > 0.2);
  assert.equal(foamAmount(0.6, 0.75, 0.5, 0.5), 0);
  assert.equal(foamAmount(2, 1, 1, 1), 0);
  // Off means off; hostile inputs clamp.
  assert.equal(foamAmount(0, 0, 1, 1), 0);
  assert.ok(foamAmount(0, 99, 99, 99) <= 1);
  assert.equal(foamAmount(NaN, 0.75), 0);
  assert.ok(MATERIAL_PRESETS.Water.foam >= 0.55 && MATERIAL_PRESETS.Water.foam <= 0.65);
});

test('upper cloud deck: default cover produces visible alpha', () => {
  const blue = skyFromPreset('Blue Skies');
  assert.ok(blue.cloudLayer2 >= 0.3, `deck cover ${blue.cloudLayer2}`);
  // Mid-high fbm values must give real alpha at default cover
  // (batch 6: threshold 0.75 at cover 0.22 -> alpha 0 for field 0.7).
  assert.ok(upperCloudAlpha(0.7, blue.cloudLayer2) > 0.25);
  assert.ok(upperCloudAlpha(0.85, blue.cloudLayer2) > 0.6);
  assert.equal(upperCloudAlpha(0.3, blue.cloudLayer2), 0);
  assert.equal(upperCloudAlpha(0.9, 0), 0);
  assert.ok(upperCloudAlpha(0.9, 1) <= 0.8); // batch 8 alpha
});

test('beam phase + cloud shadow factor bounds', () => {
  assert.ok(beamPhase(1) > beamPhase(0.5));
  assert.ok(beamPhase(0.5) > beamPhase(0));
  assert.ok(beamPhase(0) > 0 && beamPhase(0) < 0.3); // faint away from sun
  assert.ok(beamPhase(99) <= 1.07); // batch 8 broader/lower phase
  assert.equal(cloudShadowFactor(0, 1), 1);
  assert.equal(cloudShadowFactor(1, 0), 1);
  assert.ok(Math.abs(cloudShadowFactor(1, 1) - 0.05) < 1e-9); // batch 8 contrast
  assert.ok(cloudShadowFactor(0.5, 0.5) > 0.7 && cloudShadowFactor(0.5, 0.5) < 0.8);
});

test('sky presets carry beams/shadow; night has no beams', () => {
  for (const p of SKY_PRESETS) {
    assert.ok(p.beamStrength >= 0 && p.beamStrength <= 1, p.name);
    assert.ok(p.beamDensity >= 0 && p.beamDensity <= 1, p.name);
    assert.ok(p.cloudShadow >= 0 && p.cloudShadow <= 0.65, p.name);
    assert.ok(p.cloudLayer2 > 0, p.name);
  }
  assert.equal(skyFromPreset('Night').beamStrength, 0);
  assert.ok(skyFromPreset('Sunset').beamStrength > skyFromPreset('Blue Skies').beamStrength);
  assert.ok(skyFromPreset('Storm').cloudShadow > skyFromPreset('Mars').cloudShadow);
});

test('sanitize: hostile beams/shadow clamp, legacy derives, round-trip', () => {
  const hostile = sanitizeSky({
    name: 'Custom', cloudCover: 0.5, beamStrength: 99, beamDensity: -3,
    cloudShadow: 'lots', cloudLayer2: Infinity,
  });
  assert.equal(hostile.beamStrength, 1);
  assert.equal(hostile.beamDensity, 0);
  assert.ok(hostile.cloudShadow >= 0 && hostile.cloudShadow <= 1);
  assert.ok(hostile.cloudLayer2 >= 0 && hostile.cloudLayer2 <= 1);
  // Legacy file (no batch-7 fields): derived from its own cover/sun.
  const legacy = sanitizeSky({ name: 'Custom', cloudCover: 0.8, sunEl: 20 });
  assert.ok(legacy.cloudLayer2 > 0.6);
  assert.ok(legacy.cloudShadow > 0.4);
  assert.ok(legacy.beamStrength > 0);
  const legacyNight = sanitizeSky({ name: 'Custom', cloudCover: 0.8, sunEl: -20 });
  assert.equal(legacyNight.beamStrength, 0);
  // Round-trip through a scene file.
  const scene = makeDefaultScene();
  scene.sky.beamStrength = 0.77; scene.sky.beamDensity = 0.31;
  scene.sky.cloudShadow = 0.44;
  const back = deserializeScene(serializeScene(scene));
  assert.equal(back.sky.beamStrength, 0.77);
  assert.equal(back.sky.beamDensity, 0.31);
  assert.equal(back.sky.cloudShadow, 0.44);
  // Hostile keyframe values clamp too.
  const raw = JSON.parse(serializeScene(scene));
  raw.anim.tracks.sky = [{ f: 0, beamStrength: 50, beamDensity: -1, cloudShadow: 9 }];
  const clean = deserializeScene(JSON.stringify(raw));
  const k = clean.anim.tracks.sky[0];
  assert.equal(k.beamStrength, 1);
  assert.equal(k.beamDensity, 0);
  assert.equal(k.cloudShadow, 1);
  // Legacy sky keys without batch-7 fields stay absent (evalAnim then
  // leaves live beams/shadow alone rather than zeroing them).
  raw.anim.tracks.sky = [{ f: 0, sunAz: 100 }, { f: 10, sunAz: 200 }];
  const legacyKeys = deserializeScene(JSON.stringify(raw)).anim.tracks.sky;
  for (const lk of legacyKeys) {
    assert.equal(lk.beamStrength, undefined);
    assert.equal(lk.cloudShadow, undefined);
    assert.equal(lk.cloudLayer2, undefined);
  }
});

test('render region rect: pixels, GL offset, hostile clamp', () => {
  const r = regionRect(640, 480, { x: 25, y: 25, w: 50, h: 50 });
  assert.deepEqual(
    { x: r.x, y: r.y, w: r.w, h: r.h, offsetX: r.offsetX, offsetY: r.offsetY },
    { x: 160, y: 120, w: 320, h: 240, offsetX: 160, offsetY: 120 });
  // Top-left region: GL offset is at the bottom of the frame.
  const tl = regionRect(640, 480, { x: 0, y: 0, w: 50, h: 50 });
  assert.equal(tl.offsetY, 240);
  // Bottom-right quadrant touches the frame edges exactly.
  const br = regionRect(640, 480, { x: 50, y: 50, w: 50, h: 50 });
  assert.equal(br.x + br.w, 640);
  assert.equal(br.offsetY, 0);
  // Hostile percentages stay inside the frame with >=1px size.
  for (const bad of [{ x: -50, y: 999, w: 0, h: -3 }, { x: NaN, y: 'x' }, {}, null]) {
    const b = regionRect(640, 480, bad || {});
    assert.ok(b.x >= 0 && b.y >= 0 && b.w >= 1 && b.h >= 1);
    assert.ok(b.x + b.w <= 640 && b.y + b.h <= 480);
    assert.ok(b.offsetY >= 0 && b.offsetY + b.h <= 480);
  }
  assert.ok(regionRect(100, 100, { x: 99, y: 99, w: 100, h: 100 }).w <= 1);
});

test('shader: beams, cloud shadows, foam fix, region; uniforms uploaded', () => {
  const r = read('js/gl-renderer.js');
  for (const frag of [
    'uniform float uBeamStrength', 'uniform float uBeamDensity',
    'uniform float uCloudShadow', 'uniform vec2 uFullRes',
    'uniform vec2 uRegionOffset',
    'float projectedCloudCoverage(vec3 p)',
    'float cloudShadowFactor(vec3 p)',
    'float volumetricBeams(vec3 ro, vec3 rd, float tmax)',
    'int steps = uQualityTier == 0 ? 5 : 12', // interaction tier reduced
    'fbm2n(uv, oct)', // octave-limited shadow noise
    'shadowRay(p + n*0.012, uSunDir, 14.0) * cloudShadowFactor(p)',
    'float width = 0.02 + uWaterParams.y*0.14', // tuned foam band
    'krw *= 1.0 - foamAmt*0.55', // foam suppresses reflection
    'float th2 = 0.70 - uCloudLayer2*0.42', // batch 8 deck separation
    'cov2 * 0.8', // batch 8 deck alpha
    'gl.uniform1f(u.uBeamStrength', 'gl.uniform1f(u.uBeamDensity',
    'gl.uniform1f(u.uCloudShadow', 'gl.uniform2f(u.uFullRes',
    'gl.uniform2f(u.uRegionOffset',
    'beginOffscreen(w, h, region = null)',
  ]) assert.ok(r.includes(frag), frag);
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
  // GLSL brace/paren balance (cheap compile proxy; no GPU in VM)
  const frag = r.match(/const TRACE_FRAG = `([\s\S]*?)`;/)[1];
  for (const [a, b] of [['{', '}'], ['(', ')'], ['[', ']']]) {
    assert.equal(frag.split(a).length, frag.split(b).length, `${a}${b} balance`);
  }
});

test('app wiring: sliders, keyframe capture/eval, region dialog', () => {
  const app = read('js/app.js');
  for (const frag of [
    "'Light Beams (god rays)', 'data-sky', 'beamStrength'",
    "'Beam Density', 'data-sky', 'beamDensity'",
    "'Cloud Shadows', 'data-sky', 'cloudShadow'",
    'beamStrength: sky.beamStrength', // keyframe capture
    "'beamStrength', 'beamDensity', 'cloudShadow'", // evalAnim fields
    'id="rd-region-on"', 'regionRect(w, h,',
    'region: rect', 'beginOffscreen(w, h, region)',
  ]) assert.ok(app.includes(frag), frag);
  // meter format untouched (batch-7 perf guard)
  assert.match(read('js/perf.js'), /ms\/pass/);
});

test('perf: owner Mac readings — no interacting scale-up, separate EMA', () => {
  // Owner batch-6 QA: idle 34 ms @755px, drag 5-10 ms fast, release
  // overshoot to 1019px/51 ms. Interaction passes must not feed the
  // full-tier EMA or grow the scale.
  const perf = createPerfState();
  for (let i = 0; i < 4; i++) notePassTime(perf, 31, 'gpu'); // first paint
  perf.autoScale = 0.72; perf.benchmarked = true; perf.sinceAdjust = 99;
  const emaBefore = perf.emaPassMs;
  for (let i = 0; i < 20; i++) notePassTime(perf, 7, 'gpu', { interacting: true });
  assert.equal(perf.emaPassMs, emaBefore); // untouched by drag passes
  assert.ok(perf.emaInteractMs > 5 && perf.emaInteractMs < 9);
  assert.equal(adaptScale(perf, { interacting: true }), 0.72); // no grow
  // Meter shows interaction ms while dragging, full ms idle.
  assert.match(formatPerfMeter(perf, 450, 338, true), /7\.0 ms\/pass \(gpu\).*fast/);
  assert.match(formatPerfMeter(perf, 755, 566, false), /31 ms\/pass \(gpu\)/);
  // Drag caps stay at the QA-proven 2 spp / 0.62 for these readings.
  assert.deepEqual(interactionCaps(perf), { maxSamples: 2, scaleFactor: 0.62 });
  // Idle scale-up is small-stepped and cooldown-gated.
  const p2 = createPerfState();
  for (let i = 0; i < 8; i++) notePassTime(p2, 4, 'gpu');
  p2.autoScale = 0.5; p2.sinceAdjust = 99;
  const up = adaptScale(p2, { interacting: false });
  assert.ok(up > 0.5 && up <= 0.5 * 1.12 + 1e-9, `small step, got ${up}`);
  assert.equal(adaptScale(p2, { interacting: false }), up); // cooldown
  // EMA smoothing: one 51 ms spike barely moves a 34 ms idle EMA.
  const p3 = createPerfState();
  for (let i = 0; i < 12; i++) notePassTime(p3, 34, 'gpu');
  const before = p3.emaPassMs;
  notePassTime(p3, 51, 'gpu');
  assert.ok(p3.emaPassMs - before < 2, `spike damped, ${before} -> ${p3.emaPassMs}`);
});

test('app wiring: per-source pulse timers, keyup/blur interaction end', () => {
  const app = read('js/app.js');
  for (const frag of [
    'const interactionTimers = new Map()',
    'clearTimeout(interactionTimers.get(source))',
    'interactionTimers.set(source, setTimeout(',
    "document.addEventListener('keyup'",
    'heldCamKeys.delete(e.key.toLowerCase())',
    "window.addEventListener('blur'",
    'clearInteractionTimers()',
    'for (const src of [...perf.interacting]) endInteractionMode(src)',
  ]) assert.ok(app.includes(frag), frag);
  assert.doesNotMatch(app, /let interactionDebounce/);
});
