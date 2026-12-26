// Batch 2: picture objects, image textures, terrain gradient, camera
// slots, PNG-sequence zip, and the live-QA fixes' pure logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OBJ, KIND_INFO, makeDefaultScene, makeDemoScene, makeObject,
  gradientColorAt, gradientFromPreset, TERRAIN_GRADIENT_PRESETS, hex,
} from '../js/presets.js';
import {
  serializeScene, deserializeScene, sanitizeScene, sanitizeTextures,
  sanitizeGradient, sanitizeSky, sanitizeCameraSlots, isValidTextureSrc,
  encodeSceneForUrl, decodeSceneFromUrl, zipStore, crc32,
  MAX_TEXTURES, MAX_CAMERA_SLOTS,
} from '../js/scene-io.js';
import { textureUV, orbitDegreesPerPixel, clampLat } from '../js/gl-renderer.js';

// 1x1 transparent PNG
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';

test('picture kind exists and defaults to no shadow (alpha rectangle)', () => {
  assert.equal(OBJ.picture, 13);
  assert.ok(KIND_INFO.picture);
  const s = makeDefaultScene();
  const pic = makeObject(s, 'picture');
  assert.equal(pic.type, 13);
  assert.equal(pic.castShadow, false);
  assert.equal(pic.mat.texId, null);
});

test('texture src validation rejects hostile / oversized data URLs', () => {
  assert.ok(isValidTextureSrc(PNG_1PX));
  assert.ok(!isValidTextureSrc('data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='));
  assert.ok(!isValidTextureSrc('https://evil.example/x.png'));
  assert.ok(!isValidTextureSrc('data:image/png;base64,!!!notbase64!!!'));
  assert.ok(!isValidTextureSrc('data:image/png;base64,' + 'A'.repeat(950000)));
  assert.ok(!isValidTextureSrc(null));
  assert.ok(!isValidTextureSrc(42));
});

test('sanitizeTextures caps, dedupes, drops invalid', () => {
  const raw = [
    { id: 'a', name: 'A', src: PNG_1PX, w: 10, h: 10 },
    { id: 'a', name: 'dup', src: PNG_1PX },
    { id: 'bad', src: 'data:text/html;base64,AAAA' },
    null, 'junk', { src: PNG_1PX },
    ...Array.from({ length: 12 }, (_, i) => ({ id: 't' + i, src: PNG_1PX })),
  ];
  const out = sanitizeTextures(raw);
  assert.equal(out.length, MAX_TEXTURES);
  assert.equal(new Set(out.map((t) => t.id)).size, out.length);
  assert.ok(out.every((t) => isValidTextureSrc(t.src)));
  assert.deepEqual(sanitizeTextures('nope'), []);
});

test('scene round-trip keeps picture + texture + gradient + camera slots', async () => {
  const s = makeDefaultScene();
  s.textures = [{ id: 'tex1', name: 'Leaf', src: PNG_1PX, w: 64, h: 32 }];
  const pic = makeObject(s, 'picture', { name: 'Leaf Card' });
  pic.mat.texId = 'tex1';
  s.objects.push(pic);
  const orb = s.objects.find((o) => o.kind === 'sphere');
  orb.mat.texId = 'tex1'; orb.mat.texMode = 'spherical'; orb.mat.texScale = 3; orb.mat.texMix = 0.7;
  s.terrainGradient = gradientFromPreset('Volcanic');
  s.cameraSlots = [{ name: 'Hero', camera: { ...s.camera, lon: 40 } }];
  const back = deserializeScene(serializeScene(s));
  const pic2 = back.objects.find((o) => o.kind === 'picture');
  assert.ok(pic2, 'picture survives');
  assert.equal(pic2.mat.texId, 'tex1');
  assert.equal(back.textures.length, 1);
  assert.equal(back.textures[0].src, PNG_1PX);
  const orb2 = back.objects.find((o) => o.kind === 'sphere');
  assert.equal(orb2.mat.texMode, 'spherical');
  assert.equal(orb2.mat.texScale, 3);
  assert.equal(back.terrainGradient.length, 4);
  assert.equal(back.cameraSlots[0].name, 'Hero');
  assert.equal(back.cameraSlots[0].camera.lon, 40);
  // share link round-trip with an embedded texture
  const code = await encodeSceneForUrl(s);
  const shared = await decodeSceneFromUrl(code);
  assert.equal(shared.textures.length, 1);
  assert.ok(shared.objects.some((o) => o.kind === 'picture'));
});

test('hostile scene: dangling texId cleared, tex fields clamped', () => {
  const s = sanitizeScene({
    objects: [
      { kind: 'sphere', mat: { texId: 'ghost', texMode: 'evil', texScale: 1e9, texMix: -5 } },
      { kind: 'picture', mat: { texId: 42 } },
    ],
    textures: [{ id: 'x', src: 'javascript:alert(1)' }],
  });
  assert.equal(s.textures.length, 0);
  assert.equal(s.objects[0].mat.texId, null);
  assert.equal(s.objects[0].mat.texMode, 'box');
  assert.ok(s.objects[0].mat.texScale <= 40);
  assert.equal(s.objects[0].mat.texMix, 0);
  assert.equal(s.objects[1].mat.texId, null);
});

test('gradient sanitize: sorts, clamps, caps, derives from legacy colors', () => {
  const g = sanitizeGradient([
    { at: 1.4, color: [2, 0, 0] }, { at: -1, color: [0, 0, 0] },
    { at: 0.5, color: 'red' }, { at: 0.501, color: [0, 1, 0] },
    ...Array.from({ length: 10 }, (_, i) => ({ at: i / 10, color: [0, 0, 1] })),
  ], null);
  assert.ok(g.length <= 8 && g.length >= 2);
  assert.ok(g.every((st, i) => i === 0 || st.at > g[i - 1].at));
  assert.ok(g.every((st) => st.at >= 0 && st.at <= 1));
  assert.ok(g.every((st) => st.color.every((c) => c >= 0 && c <= 1)));
  const legacy = sanitizeGradient(undefined, { low: hex('#000000'), mid: hex('#808080'), high: hex('#ffffff') });
  assert.equal(legacy.length, 4);
  assert.deepEqual(gradientColorAt(legacy, 0), [0, 0, 0]);
  assert.deepEqual(gradientColorAt(legacy, 1), [1, 1, 1]);
  const mid = gradientColorAt(legacy, 0.45);
  assert.ok(mid[0] > 0.3 && mid[0] < 0.75);
  for (const name of Object.keys(TERRAIN_GRADIENT_PRESETS)) {
    const p = gradientFromPreset(name);
    assert.ok(p.length >= 2 && p[0].at === 0 && p[p.length - 1].at === 1, name);
  }
});

test('camera slots sanitize caps and clamps', () => {
  const slots = sanitizeCameraSlots([
    { name: 'A', camera: { lon: 10, lat: 500, dist: 999, mode: 9 } },
    ...Array.from({ length: 12 }, (_, i) => ({ name: 'V' + i, camera: {} })),
    null, 'junk',
  ]);
  assert.equal(slots.length, MAX_CAMERA_SLOTS);
  assert.ok(slots[0].camera.lat <= 88);
  assert.ok(slots[0].camera.dist <= 40);
  assert.equal(slots[0].camera.mode, 0);
  assert.deepEqual(sanitizeCameraSlots(undefined), []);
});

test('hostile sky import is sanitized', () => {
  const sky = sanitizeSky({
    name: 42, zenith: 'red', sunEl: 9999, cloudCover: -3, moonOn: 'yes',
    horizon: [5, -1, 0.5], stars: 'lots',
  });
  assert.equal(typeof sky.name, 'string');
  assert.ok(sky.zenith.every((c) => c >= 0 && c <= 1));
  assert.ok(sky.sunEl <= 90 && sky.cloudCover >= 0 && sky.stars <= 1);
  assert.equal(sky.moonOn, true);
});

test('textureUV modes map unit space sensibly', () => {
  assert.deepEqual(textureUV('picture', [-1, -1, 0], [0, 0, 1]), [0, 0]);
  assert.deepEqual(textureUV('picture', [1, 1, 0], [0, 0, 1]), [1, 1]);
  assert.deepEqual(textureUV('picture', [1, 1, 0], [0, 0, -1]), [0, 1]); // back un-mirror
  assert.deepEqual(textureUV('planar', [0, 0, 0]), [0.5, 0.5]);
  assert.deepEqual(textureUV('planar', [1, 0, 1], [0, 1, 0], 2), [2, 2]);
  const sph = textureUV('spherical', [0, 1, 0]);
  assert.ok(Math.abs(sph[1]) < 1e-9, 'top pole v=0');
  const cyl = textureUV('cylindrical', [1, -1, 0]);
  assert.deepEqual(cyl, [0.5, 0]);
  assert.deepEqual(textureUV('box', [0.2, 0.4, 0.6], [0, 1, 0]), [0.6, 0.8]);
  assert.deepEqual(textureUV('box', [0.2, 0.4, 0.6], [1, 0, 0]), [0.8, 0.7]);
});

test('orbit tuning: bounded sensitivity, lat never flips under scene', () => {
  assert.ok(orbitDegreesPerPixel(1920) >= 0.12 && orbitDegreesPerPixel(1920) <= 0.35);
  assert.ok(orbitDegreesPerPixel(360) <= 0.35);
  // a 400px drag on a desktop viewport turns < 100 degrees now (was 140)
  assert.ok(400 * orbitDegreesPerPixel(1400) < 100);
  assert.equal(clampLat(-85), -55);
  assert.equal(clampLat(88), 85);
  assert.equal(clampLat(17), 17);
});

test('zipStore produces a valid stored zip (PNG sequence)', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  const zip = zipStore([
    { name: 'bryce-frame-0000.png', data: new Uint8Array([137, 80, 78, 71]) },
    { name: 'bryce-frame-0001.png', data: new Uint8Array([1, 2, 3]) },
  ]);
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(dv.getUint32(0, true), 0x04034b50, 'local header');
  // end-of-central-directory is the last 22 bytes
  assert.equal(dv.getUint32(zip.length - 22, true), 0x06054b50);
  assert.equal(dv.getUint16(zip.length - 22 + 10, true), 2, 'entry count');
  const text = new TextDecoder('latin1').decode(zip);
  assert.ok(text.includes('bryce-frame-0000.png') && text.includes('bryce-frame-0001.png'));
});

test('demo scenes carry batch-2 fields and still round-trip', () => {
  for (const id of ['island', 'chrome-torus', 'sunset-island', 'alien-canyon', 'mars-dunes', 'psychedelic']) {
    const s = makeDemoScene(id);
    assert.deepEqual(s.textures, [], id);
    assert.deepEqual(s.cameraSlots, [], id);
    assert.ok(s.terrainGradient.length >= 2, id);
    const back = deserializeScene(serializeScene(s));
    assert.equal(back.objects.length, s.objects.length, id);
    assert.ok(back.terrainGradient.length >= 2, id);
  }
});
