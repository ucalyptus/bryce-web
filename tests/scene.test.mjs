import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateTerrain, normalize, blur, invert, quantize, applyBrush,
  sampleBilinear, toBytes, fromBytes, fbm, valueNoise,
} from '../js/terrain.js';
import { cameraBasis, projectPoint, objectPoint } from '../js/gl-renderer.js';

test('terrain generation is deterministic and in range', () => {
  const a = generateTerrain({ size: 48, preset: 'island', seed: 7, octaves: 4 });
  const b = generateTerrain({ size: 48, preset: 'island', seed: 7, octaves: 4 });
  assert.equal(a.length, 48 * 48);
  assert.deepEqual(Array.from(a), Array.from(b));
  for (const v of a) assert.ok(v >= 0 && v <= 1, 'value ' + v);
  assert.ok(Math.max(...a) > 0.9, 'normalized to 1');
  assert.ok(Math.min(...a) < 0.1, 'normalized to 0');
});

test('all terrain presets stay in 0..1', () => {
  for (const preset of ['mountains', 'island', 'canyon', 'dunes', 'hills', 'plateau']) {
    const t = generateTerrain({ size: 32, preset, seed: 3, octaves: 4 });
    for (const v of t) assert.ok(Number.isFinite(v) && v >= 0 && v <= 1, preset);
  }
});

test('filters behave', () => {
  const arr = new Float32Array([0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1]);
  const inv = invert(Float32Array.from(arr));
  assert.deepEqual(Array.from(inv), [1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0]);
  const q = quantize(new Float32Array([0.1, 0.4, 0.9]), 4);
  assert.deepEqual(Array.from(q), [0, 0.5, 1]);
  const spike = new Float32Array(81); spike[40] = 1;
  const b = blur(Float32Array.from(spike), 9, 9, 1);
  assert.ok(b[40] < 1, 'blur lowers the spike');
  assert.ok(b[39] > 0, 'blur spreads to neighbours');
  const n = normalize(new Float32Array([5, 10, 15]));
  assert.deepEqual(Array.from(n), [0, 0.5, 1]);
});

test('brush raises its centre and leaves far cells alone', () => {
  const size = 32;
  const arr = new Float32Array(size * size);
  applyBrush(arr, size, size, 16, 16, 6, 0.5);
  assert.ok(Math.abs(arr[16 * size + 16] - 0.5) < 1e-6);
  assert.equal(arr[0], 0);
  assert.equal(arr[size * size - 1], 0);
});

test('bilinear sampling and byte roundtrip', () => {
  const arr = new Float32Array([0, 1, 0, 1]); // 2x2
  assert.equal(sampleBilinear(arr, 2, 2, 0, 0), 0);
  assert.equal(sampleBilinear(arr, 2, 2, 1, 0), 1);
  assert.ok(Math.abs(sampleBilinear(arr, 2, 2, 0.5, 0.5) - 0.5) < 1e-6);
  const bytes = toBytes(new Float32Array([0, 0.5, 1]));
  assert.deepEqual(Array.from(bytes), [0, 128, 255]);
  assert.ok(Math.abs(fromBytes(bytes)[1] - 128 / 255) < 1e-6);
});

test('noise is bounded', () => {
  for (let i = 0; i < 50; i++) {
    const v = fbm(i * 0.37, i * 0.19, { octaves: 5, seed: 2 });
    assert.ok(v >= 0 && v <= 1);
    const n = valueNoise(i * 0.1, i * 0.2, 3);
    assert.ok(n >= 0 && n <= 1);
  }
});

test('camera basis and projection', () => {
  const cam = { lon: 0, lat: 0, dist: 5, target: [0, 0, 0], fov: 60, roll: 0 };
  const b = cameraBasis(cam);
  assert.deepEqual(b.eye.map((v) => Math.round(v * 1000) / 1000), [0, 0, 5]);
  const p = projectPoint(b, [0, 0, 0], 400, 400, 1);
  assert.ok(Math.abs(p.x - 200) < 1e-6 && Math.abs(p.y - 200) < 1e-6);
  const left = projectPoint(b, [-1, 0, 0], 400, 400, 1);
  const right = projectPoint(b, [1, 0, 0], 400, 400, 1);
  assert.ok(left.x < 200 && right.x > 200);
  // behind camera
  assert.ok(projectPoint(b, [0, 0, 10], 400, 400, 1).w <= 0.02);
});

test('objectPoint applies scale, rotation, position', () => {
  const o = { pos: [1, 2, 3], rot: [0, 90, 0], scale: [2, 2, 2] };
  const p = objectPoint(o, [1, 0, 0]);
  // Ry(90) maps +x to -z; scale 2 then pos [1,2,3] gives [1,2,1]
  assert.ok(Math.abs(p[0] - 1) < 1e-6);
  assert.ok(Math.abs(p[1] - 2) < 1e-6);
  assert.ok(Math.abs(p[2] - 1) < 1e-6);
});
