import test from 'node:test';
import assert from 'node:assert/strict';
import {
  toBytes16, fromBytes16, resizeHeightmap, applyBrush, generateTerrain,
} from '../js/terrain.js';
import {
  DEMO_SCENES, makeDemoScene, makeSurpriseScene, makeDefaultScene,
  SKY_PRESETS, MATERIAL_PRESETS, OBJ,
} from '../js/presets.js';
import {
  serializeScene, deserializeScene, sanitizeScene,
  encodeSceneForUrl, decodeSceneFromUrl, MAX_OBJECTS,
} from '../js/scene-io.js';
import { rayFromCamera, projectPointMode } from '../js/gl-renderer.js';

test('16-bit height packing round-trips with fine precision', () => {
  const arr = new Float32Array([0, 0.001, 0.5, 0.501, 1]);
  const back = fromBytes16(toBytes16(arr));
  for (let i = 0; i < arr.length; i++) {
    assert.ok(Math.abs(back[i] - arr[i]) < 1 / 65535, `${back[i]} vs ${arr[i]}`);
  }
  // neighbouring 8-bit steps stay distinct at 16-bit
  assert.notEqual(back[2], back[3]);
});

test('terrain resize resamples and preserves corners', () => {
  const src = generateTerrain({ size: 32, preset: 'island', seed: 2 });
  const up = resizeHeightmap(src, 32, 64);
  assert.equal(up.length, 64 * 64);
  assert.ok(Math.abs(up[0] - src[0]) < 1e-6);
  const down = resizeHeightmap(up, 64, 16);
  assert.equal(down.length, 256);
  for (const v of down) assert.ok(v >= 0 && v <= 1);
  assert.deepEqual(Array.from(resizeHeightmap(src, 32, 32)), Array.from(src));
});

test('brush hardness shapes the falloff', () => {
  const soft = new Float32Array(32 * 32);
  const hard = new Float32Array(32 * 32);
  applyBrush(soft, 32, 32, 16, 16, 8, 0.5, 0);
  applyBrush(hard, 32, 32, 16, 16, 8, 0.5, 1);
  assert.ok(Math.abs(soft[16 * 32 + 16] - 0.5) < 1e-6);
  assert.ok(Math.abs(hard[16 * 32 + 16] - 0.5) < 1e-6);
  // halfway out, the hard brush raises more than the soft one
  assert.ok(hard[16 * 32 + 20] > soft[16 * 32 + 20]);
});

test('every demo scene is valid, capped, and has one terrain', () => {
  for (const d of DEMO_SCENES) {
    const s = makeDemoScene(d.id);
    assert.ok(s.objects.length >= 4 && s.objects.length <= MAX_OBJECTS, d.id);
    assert.equal(s.objects.filter((o) => o.type === OBJ.terrain).length, 1, d.id);
    assert.ok(s.objects.filter((o) => o.type === OBJ.water).length <= 1, d.id);
    assert.ok(s.objects.filter((o) => o.type === OBJ.light).length <= 4, d.id);
    for (const o of s.objects) {
      assert.ok(o.pos.every(Number.isFinite), `${d.id} ${o.name} pos`);
      assert.ok(o.scale.every((v) => v > 0), `${d.id} ${o.name} scale`);
      assert.equal(o.visible, true);
    }
    assert.equal(s.terrainMap.bytes.length, s.terrainMap.size ** 2 * 2, d.id);
    // demo scenes survive a save/load round-trip
    const back = deserializeScene(serializeScene(s));
    assert.equal(back.objects.length, s.objects.length, d.id);
  }
});

test('surprise scene is seeded and valid', () => {
  const a = makeSurpriseScene(1234);
  const b = makeSurpriseScene(1234);
  assert.equal(a.sky.name, b.sky.name);
  assert.equal(a.objects.length, b.objects.length);
  assert.ok(a.objects.length <= MAX_OBJECTS);
});

test('serialize/deserialize round-trip keeps 16-bit terrain', () => {
  const s = makeDefaultScene();
  const json = serializeScene(s);
  const parsed = JSON.parse(json);
  assert.equal(parsed.terrainMap.bits, 16);
  const back = deserializeScene(json);
  assert.equal(back.objects.length, s.objects.length);
  assert.equal(back.terrainMap.size, s.terrainMap.size);
  let maxErr = 0;
  for (let i = 0; i < s.terrainMap.data.length; i++) {
    maxErr = Math.max(maxErr, Math.abs(back.terrainMap.data[i] - s.terrainMap.data[i]));
  }
  assert.ok(maxErr < 1 / 65535, 'maxErr ' + maxErr);
  assert.equal(back.sky.fogDensity, s.sky.fogDensity);
});

test('legacy 8-bit scene files still load', () => {
  const s = makeDefaultScene();
  const legacy = JSON.parse(serializeScene(s));
  const size = 16;
  const bytes = new Uint8Array(size * size).fill(128);
  legacy.terrainMap = { size, bytes: Buffer.from(bytes).toString('base64') }; // no bits field
  for (const o of legacy.objects) delete o.terrain; // pre-batch-3 files have no per-terrain map
  const back = deserializeScene(JSON.stringify(legacy));
  assert.equal(back.terrainMap.size, size);
  assert.ok(Math.abs(back.terrainMap.data[0] - 128 / 255) < 1e-6);
  assert.equal(back.terrainMap.bytes.length, size * size * 2); // upgraded to 16-bit
});

test('sanitize survives hostile / broken scene files', () => {
  const junk = {
    objects: [
      { kind: 'sphere', pos: [0, 'x', null], scale: [0, -1, 99], mat: { color: [2, -1, 'a'], diffuse: 9 } },
      { kind: 'terrain' }, { kind: 'terrain' }, // batch 3: second terrain kept (cap 4)
      { kind: 'water' }, { kind: 'water' },
      { nope: true }, null, 'string',
      ...Array.from({ length: 40 }, () => ({ kind: 'box' })),
    ],
    camera: { lon: 'east', dist: 9999, mode: 7 },
    sky: { name: 'Sunset', sunEl: 500 },
    doc: { width: 99999, height: -3 },
    anim: { fps: 0, frames: 1, tracks: { camera: [{ f: 'x' }, { f: 3, lon: 1 }], objects: { ghost: [{ f: 1 }] } } },
  };
  const s = sanitizeScene(junk);
  assert.ok(s.objects.length <= MAX_OBJECTS);
  assert.ok(s.truncatedObjects > 0);
  assert.equal(s.objects.filter((o) => o.type === OBJ.terrain).length, 2); // batch 3 multi-terrain
  assert.equal(s.objects.filter((o) => o.type === OBJ.water).length, 1);
  for (const o of s.objects) {
    assert.ok(o.pos.every(Number.isFinite));
    assert.ok(o.scale.every((v) => v >= 0.02 && v <= 6));
    assert.ok(o.mat.color.every((c) => c >= 0 && c <= 1));
  }
  assert.equal(s.camera.mode, 0);
  assert.ok(s.camera.dist <= 40);
  assert.equal(s.sky.sunEl, 90);
  assert.equal(s.doc.width, 4096);
  assert.equal(s.anim.tracks.camera.length, 1);
  assert.throws(() => deserializeScene('not json'), /\.br3\.json/);
  assert.throws(() => sanitizeScene({}), /\.br3\.json/);
});

test('share link encode/decode round-trips', async () => {
  const s = makeDemoScene('chrome-torus');
  const code = await encodeSceneForUrl(s);
  assert.ok(code.startsWith('gz.') || code.startsWith('raw.'));
  assert.ok(!/[+/=]/.test(code.slice(3)), 'base64url safe');
  const back = await decodeSceneFromUrl(code);
  assert.equal(back.objects.length, s.objects.length);
  assert.equal(back.objects[2].name, 'Chrome Torus');
  await assert.rejects(() => decodeSceneFromUrl('bogus'), /Bad share link/);
});

test('picking rays invert projection in every camera mode', () => {
  for (const mode of [0, 1, 2, 3]) {
    const cam = { lon: -35, lat: 17, dist: 3.5, target: [0, 0.16, 0], fov: 42, roll: 0, mode };
    for (const p of [[0, 0.2, 0], [0.4, 0.5, -0.3], [-0.6, 0.1, 0.4]]) {
      const s = projectPointMode(cam, p, 640, 480);
      const r = rayFromCamera(cam, s.x, s.y, 640, 480);
      const t = (p[0] - r.ro[0]) * r.rd[0] + (p[1] - r.ro[1]) * r.rd[1] + (p[2] - r.ro[2]) * r.rd[2];
      const q = r.ro.map((v, i) => v + r.rd[i] * t);
      const err = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
      assert.ok(err < 1e-3, `mode ${mode} err ${err}`);
    }
  }
});

test('sky presets have fog/cloud fields and varied sun azimuth', () => {
  assert.equal(SKY_PRESETS.length, 12);
  const az = new Set(SKY_PRESETS.map((p) => p.sunAz));
  assert.ok(az.size > 4, 'sun azimuth no longer fixed at 135');
  for (const p of SKY_PRESETS) {
    assert.ok(Number.isFinite(p.fogDensity), p.name);
    assert.ok(Number.isFinite(p.cloudSpeed), p.name);
  }
  assert.equal(Object.keys(MATERIAL_PRESETS).length, 20); // + Picture (batch 2)
});
