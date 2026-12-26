// Batch 8: adaptive upscale recovery, beam fan rework, cloud
// shadow/deck contrast, QA snapshot + autosave history, region overlay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createPerfState, notePassTime, adaptScale, idleRecoveryPlan,
  noteRecoveryOutcome, idleBudgetMs, beginInteraction, endInteraction,
} from '../js/perf.js';
import {
  beamPhase, beamGap, beamSoftClamp, cloudShadowFactor, upperCloudAlpha,
} from '../js/gl-renderer.js';
import { skyFromPreset } from '../js/presets.js';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('version bump: Batch 8 label + ?v=8 assets everywhere', () => {
  const html = read('index.html');
  assert.match(html, /style\.css\?v=8/);
  assert.match(html, /js\/app\.js\?v=8/);
  assert.match(html, /Batch 8/);
  for (const f of ['js/app.js', 'js/gl-renderer.js']) {
    for (const m of read(f).matchAll(/from '(\.[^']+)'/g)) {
      assert.ok(m[1].endsWith('?v=8'), `${f}: ${m[1]}`);
    }
  }
  assert.match(read('js/app.js'), /BUILD_LABEL = 'Batch 8'/);
});

/* Owner QA sequence: drag/keyboard shrank autoScale, passes at the
   degraded scale read 20 ms (ratio 1.2 — adaptScale deadband, no
   upscale ever), spp cap reached, resolution stuck 304x228. Recovery
   probes must step back up while predicted ms fits idle budget. */
test('recovery: stuck-degraded preview probes back up at idle', () => {
  const perf = createPerfState();
  perf.autoScale = 0.42; // ~304px of a 724px ceiling, owner QA
  for (let i = 0; i < 6; i++) notePassTime(perf, 20, 'gpu');
  // adaptScale alone never recovers (the bug, pinned):
  perf.sinceAdjust = 99;
  assert.equal(adaptScale(perf, { interacting: false }), 0.42);
  // Recovery probes step up, re-measuring at each scale (cost ~s^2).
  let steps = 0;
  while (steps < 12) {
    const plan = idleRecoveryPlan(perf, { ready: true, now: 1000 });
    if (!plan.step) break;
    assert.ok(plan.nextScale <= perf.autoScale * 1.12 + 1e-9);
    assert.ok(plan.predictedMs <= idleBudgetMs(perf));
    perf.probePrevScale = perf.autoScale;
    perf.autoScale = plan.nextScale;
    const ms = 20 * Math.pow(perf.autoScale / 0.42, 2);
    for (let i = 0; i < 4; i++) notePassTime(perf, ms, 'gpu');
    const before = perf.autoScale;
    const after = noteRecoveryOutcome(perf, 1000);
    // Kept while measured ms fits; EMA lag may allow one step too
    // far, which must revert exactly one step and back off.
    assert.ok(after === before || after < before);
    if (after < before) { steps++; break; }
    steps++;
  }
  assert.ok(steps >= 3, `recovered in ${steps} steps`);
  assert.ok(perf.autoScale > 0.58, `scale ${perf.autoScale} (was 0.42 stuck)`);
  // Stops before predicted ms exceeds idle budget: no overshoot loop.
  const plan = idleRecoveryPlan(perf, { ready: true, now: 1000 });
  assert.ok(!plan.step || plan.predictedMs <= idleBudgetMs(perf));
});

test('recovery: slow readings stop probing; overshoot reverts + backs off', () => {
  const perf = createPerfState();
  perf.autoScale = 0.42;
  for (let i = 0; i < 6; i++) notePassTime(perf, 98, 'gpu'); // owner idle heavy scene
  assert.equal(idleRecoveryPlan(perf, { ready: true, now: 0 }).step, false);
  // Probe that measures far worse than predicted reverts.
  const p2 = createPerfState();
  p2.autoScale = 0.5;
  for (let i = 0; i < 6; i++) notePassTime(p2, 18, 'gpu');
  const plan = idleRecoveryPlan(p2, { ready: true, now: 5000 });
  assert.equal(plan.step, true);
  p2.probePrevScale = p2.autoScale;
  p2.autoScale = plan.nextScale;
  for (let i = 0; i < 4; i++) notePassTime(p2, 90, 'gpu'); // scene got heavy
  assert.equal(noteRecoveryOutcome(p2, 5000), 0.5); // reverted
  assert.equal(idleRecoveryPlan(p2, { ready: true, now: 6000 }).reason, 'backoff');
  assert.notEqual(idleRecoveryPlan(p2, { ready: true, now: 70000 }).reason, 'backoff');
});

test('recovery: never probes while interacting/hidden/refining/manual/ceiling', () => {
  const perf = createPerfState();
  perf.autoScale = 0.5;
  for (let i = 0; i < 6; i++) notePassTime(perf, 15, 'gpu');
  assert.equal(idleRecoveryPlan(perf, { interacting: true }).step, false);
  assert.equal(idleRecoveryPlan(perf, { hidden: true }).step, false);
  assert.equal(idleRecoveryPlan(perf, { ready: false }).step, false);
  assert.equal(idleRecoveryPlan(perf, { auto: false }).step, false);
  perf.autoScale = 1;
  assert.equal(idleRecoveryPlan(perf, { ready: true }).reason, 'ceiling');
  // Interaction EMA does not poison recovery judgement.
  const p2 = createPerfState();
  p2.autoScale = 0.5;
  for (let i = 0; i < 6; i++) notePassTime(p2, 15, 'gpu');
  beginInteraction(p2, 'drag');
  for (let i = 0; i < 6; i++) notePassTime(p2, 6, 'gpu', { interacting: true });
  endInteraction(p2, 'drag');
  assert.equal(idleRecoveryPlan(p2, { ready: true }).step, true);
});

test('beams: broader phase, contrast gap, soft clamp (no pillar)', () => {
  // Phase ratio centre vs 45deg off-sun much smaller than batch 7
  // (0.16+pow6*1.5 gave ~2.9x; saturated column). Now < 2.2x.
  assert.ok(beamPhase(1) / beamPhase(Math.SQRT1_2) < 2.2);
  assert.ok(beamPhase(1) > beamPhase(0.5) && beamPhase(0.5) > beamPhase(0));
  assert.ok(beamPhase(0) >= 0.2); // ambient shafts away from sun
  // Gap contrast: clear gap transmits >> covered deck.
  assert.ok(beamGap(0) > 0.9);
  assert.ok(beamGap(1) < 0.1);
  assert.ok(beamGap(0.2) / beamGap(0.8) > 4);
  // Soft clamp: monotonic, bounded, no hard clip plateau at 1.2.
  assert.ok(beamSoftClamp(0) === 0);
  assert.ok(beamSoftClamp(2) > beamSoftClamp(1));
  assert.ok(beamSoftClamp(100) < 1.2);
  assert.ok(beamSoftClamp(100) > beamSoftClamp(10));
});

test('cloud shadows + upper deck contrast defaults', () => {
  const sunset = skyFromPreset('Sunset');
  assert.ok(sunset.cloudShadow >= 0.4, `sunset shadow ${sunset.cloudShadow}`);
  // Full coverage at sunset strength darkens materially (batch 7: 30%).
  assert.ok(cloudShadowFactor(1, sunset.cloudShadow) < 0.62);
  assert.equal(cloudShadowFactor(0, 1), 1);
  const blue = skyFromPreset('Blue Skies');
  assert.ok(blue.cloudLayer2 >= blue.cloudCover * 0.95);
  assert.ok(upperCloudAlpha(0.65, blue.cloudLayer2) > 0.3);
  assert.ok(upperCloudAlpha(0.85, blue.cloudLayer2) > 0.65);
});

test('shader: beam rework + coverage thresholds; uniforms uploaded', () => {
  const r = read('js/gl-renderer.js');
  for (const frag of [
    'pow(sunDot, 3.0) * 0.85', // broader phase
    'pow(1.0 - projectedCloudCoverage(p), 1.6)', // contrast gap
    'exp(-t * 0.09)', // distance falloff
    'elevGate', // low-sun gate
    'raw / (1.0 + raw * 0.85)', // soft clamp, no pillar clip
    'float th = 0.73 - uCloudCover*0.46', // denser projected coverage
    'pow(projectedCloudCoverage(p), 0.8) * 0.95', // shadow contrast
    'float th2 = 0.70 - uCloudLayer2*0.42', // deck separation
    'cov2 * 0.8 * clamp(y*3.5', // deck alpha/horizon
  ]) assert.ok(r.includes(frag), frag);
  assert.ok(!r.includes('pow(max(dot(rd, uSunDir), 0.0), 6.0) * 1.5'));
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
  const frag = r.match(/const TRACE_FRAG = `([\s\S]*?)`;/)[1];
  for (const [a, b] of [['{', '}'], ['(', ')'], ['[', ']']]) {
    assert.equal(frag.split(a).length, frag.split(b).length, `${a}${b} balance`);
  }
});

test('app wiring: recovery probe, snapshot/history, region overlay', () => {
  const app = read('js/app.js');
  for (const frag of [
    'idleRecoveryPlan(perf,', 'noteRecoveryOutcome(perf, performance.now())',
    'scheduleIdleRecovery(); // batch 8: probe back up once refined',
    'else scheduleIdleRecovery(1200)',
    "const SNAPSHOT_KEY = 'bryce-web-snapshot'",
    "const AUTOSAVE_PREV_KEY = 'bryce-web-autosave-prev'",
    '10 * 60 * 1000', // prev-autosave rotation window
    "['Snapshot Scene', '', snapshotScene]",
    "['Restore Snapshot', '', () => restoreStoredScene(SNAPSHOT_KEY, 'Snapshot')]",
    "['Restore Previous Autosave'",
    'state.renderRegion', 'Render region', 'syncRegion',
    "dlg.querySelector(id).addEventListener('input', syncRegion)",
  ]) assert.ok(app.includes(frag), frag);
});
