// Batch 5: cache-busting/version label, mobile CSS, multiple terrains,
// sky/material animation keyframes, depth of field, QA cosmetics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  OBJ, makeDefaultScene, makeDemoScene, makeObject, terrainHeightAt,
  terrainHeightAtObject, gradientFromPreset,
} from '../js/presets.js';
import {
  serializeScene, deserializeScene, sanitizeScene, sanitizeCamera,
  sanitizeTerrainData, MAX_TERRAINS, MAX_KEYS_PER_TRACK,
} from '../js/scene-io.js';
import { dofSettings, MAX_TERRAINS as RENDER_MAX_TERRAINS } from '../js/gl-renderer.js';

const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('cache-busting: every asset URL versioned, _headers revalidates', () => {
  const html = read('index.html');
  assert.match(html, /style\.css\?v=5/);
  assert.match(html, /js\/app\.js\?v=5/);
  assert.match(html, /Batch 5/); // visible build label
  assert.match(html, /name="viewport" content="width=device-width/);
  for (const f of ['js/app.js', 'js/presets.js', 'js/scene-io.js']) {
    const src = read(f);
    const imports = [...src.matchAll(/from '(\.\/[^']+)'/g)].map((m) => m[1]);
    assert.ok(imports.length > 0, f);
    for (const spec of imports) assert.ok(spec.endsWith('?v=5'), `${f}: ${spec}`);
  }
  const headers = read('_headers');
  // Cloudflare Pages syntax: path line, then indented header lines.
  for (const block of headers.split(/\n(?=\/)/)) {
    const lines = block.split('\n').filter((l) => l && !l.startsWith('#'));
    if (!lines.length) continue;
    assert.ok(lines[0].startsWith('/'), lines[0]);
    for (const l of lines.slice(1)) assert.match(l, /^ {2}[\w-]+: /);
  }
  assert.match(headers, /\/index\.html\n {2}Cache-Control: no-cache/);
  assert.match(headers, /\/js\/\*\n {2}Cache-Control: public, max-age=0, must-revalidate/);
  assert.match(headers, /\/style\.css\n {2}Cache-Control: public, max-age=0, must-revalidate/);
});

test('mobile CSS: stage top / palette below at <=700px, 40px targets', () => {
  const css = read('style.css');
  const mobile = css.slice(css.indexOf('batch 3: projection grid'));
  assert.match(mobile, /#work \{ flex-direction: column/);
  assert.match(mobile, /#stage \{ order: 1/);
  assert.match(mobile, /#palette \{ order: 2/);
  assert.match(mobile, /#rail \{ order: 3/);
  assert.match(mobile, /#tabs \{ overflow-x: auto/);
  assert.match(mobile, /\.tab \{[^}]*min-height: 40px/);
  assert.match(mobile, /\.btn, \.btn\.small \{ min-height: 40px/);
  assert.match(mobile, /\.rail-btn \{[^}]*min-height: 44px/);
  assert.match(mobile, /\.menu-right \{ display: block/); // build label visible
  assert.match(mobile, /\.menu-drop \{[^}]*left: 4px !important/);
  assert.match(css, /#palette-body \{ overflow-x: hidden; padding-bottom: 22px; \}/);
  assert.match(css, /\.proj-row \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  // no fixed pixel width in the mobile block wider than a 360px phone,
  // except max-width caps / min() expressions
  for (const m of mobile.matchAll(/(?<!max-)(?<!min-)width: (\d+)px/g)) {
    assert.ok(+m[1] <= 360, `mobile fixed width ${m[1]}px`);
  }
});

test('multiple terrains: own maps/gradients, round-trip, legacy mirror', () => {
  const s = makeDefaultScene();
  const t2 = makeObject(s, 'terrain', { name: 'Second', pos: [2, 0, -0.7] });
  s.objects.push(t2);
  assert.ok(t2.terrain.data.length === t2.terrain.size ** 2);
  assert.notEqual(t2.terrain.data, s.terrainMap.data);
  t2.terrain.gradient = gradientFromPreset('Volcanic');
  const first = s.objects.find((o) => o.type === OBJ.terrain);
  const h1 = terrainHeightAtObject(s, first, 0, 0);
  const h2 = terrainHeightAtObject(s, t2, 2, -0.7);
  assert.ok(h1 !== null && h2 !== null);
  assert.equal(terrainHeightAtObject(s, t2, 99, 99), null);
  assert.ok(terrainHeightAt(s, 2, -0.7) >= h2 - 1e-9);
  const json = serializeScene(s);
  const parsed = JSON.parse(json);
  const terrains = parsed.objects.filter((o) => o.kind === 'terrain');
  assert.equal(terrains.length, 2);
  assert.ok(terrains.every((o) => typeof o.terrain.bytes === 'string' && o.terrain.bits === 16));
  assert.ok(parsed.terrainMap.bytes); // legacy mirror for older builds
  const back = deserializeScene(json);
  const backTerrains = back.objects.filter((o) => o.type === OBJ.terrain);
  assert.equal(backTerrains.length, 2);
  assert.equal(backTerrains[1].terrain.gradient.length, 4); // Volcanic stops
  let maxErr = 0;
  for (let i = 0; i < t2.terrain.data.length; i++) {
    maxErr = Math.max(maxErr, Math.abs(backTerrains[1].terrain.data[i] - t2.terrain.data[i]));
  }
  assert.ok(maxErr < 1 / 65535, 'second terrain heights round-trip');
});

test('legacy single-terrain scene loads and adopts scene map', () => {
  const s = makeDemoScene('island');
  const legacy = JSON.parse(serializeScene(s));
  for (const o of legacy.objects) delete o.terrain; // pre-batch-3 shape
  delete legacy.anim.tracks.sky; delete legacy.anim.tracks.materials;
  const back = deserializeScene(JSON.stringify(legacy));
  const ter = back.objects.find((o) => o.type === OBJ.terrain);
  assert.ok(ter.terrain.data.length === ter.terrain.size ** 2);
  assert.deepEqual(back.anim.tracks.sky, []);
  assert.deepEqual(back.anim.tracks.materials, {});
});

test('hostile scene: terrain cap, bad maps, sky/material tracks clamped', () => {
  assert.equal(MAX_TERRAINS, RENDER_MAX_TERRAINS);
  const s = sanitizeScene({
    objects: [
      ...Array.from({ length: 7 }, (_, i) => ({
        kind: 'terrain', id: 'ter' + i,
        terrain: i === 1 ? { size: 9999, bytes: '!!!not-base64!!!' }
          : i === 2 ? { size: 4, bytes: Buffer.alloc(8).toString('base64') } : undefined,
      })),
      { kind: 'sphere', id: 'orb' },
    ],
    anim: {
      tracks: {
        sky: [
          { f: 0, sunAz: 99999, sunEl: 500, cloudCover: 7, hazeDensity: -2, fogDensity: 'x' },
          { f: 0, sunAz: 10 }, // duplicate frame dropped
          ...Array.from({ length: MAX_KEYS_PER_TRACK + 50 }, (_, i) => ({ f: i + 1, sunAz: i })),
          { f: 'nope' }, null,
        ],
        materials: {
          orb: [{ f: 5, color: [9, -1, 'a'], diffuse: 4, transparency: -1, reflection: 2 }],
          ghost: [{ f: 1, diffuse: 0.5 }],
        },
      },
    },
  });
  assert.equal(s.objects.filter((o) => o.type === OBJ.terrain).length, MAX_TERRAINS);
  assert.equal(s.droppedTerrains, 3);
  for (const o of s.objects.filter((x) => x.type === OBJ.terrain)) {
    assert.ok(o.terrain.data.length === o.terrain.size ** 2);
    assert.ok(o.terrain.gradient.length >= 2);
  }
  assert.ok(s.anim.tracks.sky.length <= MAX_KEYS_PER_TRACK);
  const k0 = s.anim.tracks.sky[0];
  assert.ok(k0.sunAz <= 720 && k0.sunEl <= 90 && k0.cloudCover <= 1 && k0.hazeDensity >= 0);
  assert.equal(new Set(s.anim.tracks.sky.map((k) => k.f)).size, s.anim.tracks.sky.length);
  const mk = s.anim.tracks.materials.orb[0];
  assert.deepEqual(mk.color, [1, 0, 0.75]);
  assert.equal(mk.diffuse, 1); assert.equal(mk.transparency, 0); assert.equal(mk.reflection, 1);
  assert.equal(s.anim.tracks.materials.ghost, undefined);
  assert.equal(sanitizeTerrainData({ bytes: 'A'.repeat(2000000) }), null);
  assert.equal(sanitizeTerrainData(null), null);
});

test('sky/material keyframes round-trip through serialize', () => {
  const s = makeDefaultScene();
  const orb = s.objects.find((o) => o.kind === 'sphere');
  s.anim.tracks.sky = [
    { f: 0, sunAz: 100, sunEl: 10, cloudCover: 0.2, hazeDensity: 0.1, fogDensity: 0.1 },
    { f: 30, sunAz: 200, sunEl: 40, cloudCover: 0.8, hazeDensity: 0.4, fogDensity: 0.5 },
  ];
  s.anim.tracks.materials = {
    [orb.id]: [
      { f: 0, color: [1, 0, 0], diffuse: 0.9, transparency: 0, reflection: 0.1 },
      { f: 30, color: [0, 0, 1], diffuse: 0.4, transparency: 0.8, reflection: 0.6 },
    ],
  };
  const back = deserializeScene(serializeScene(s));
  assert.equal(back.anim.tracks.sky.length, 2);
  assert.equal(back.anim.tracks.sky[1].sunAz, 200);
  assert.equal(back.anim.tracks.materials[orb.id][1].transparency, 0.8);
});

test('depth of field settings sanitize and clamp', () => {
  assert.deepEqual(dofSettings({}), { focus: 3.5, aperture: 0, lensRadius: 0 });
  const d = dofSettings({ dofFocus: 999, dofAperture: 5 });
  assert.equal(d.focus, 40); assert.equal(d.aperture, 1);
  assert.ok(Math.abs(d.lensRadius - 0.14) < 1e-9);
  const cam = sanitizeCamera({ dofFocus: 'far', dofAperture: -3 });
  assert.equal(cam.dofFocus, 3.5); assert.equal(cam.dofAperture, 0);
  const s = makeDefaultScene();
  s.camera.dofAperture = 0.6; s.camera.dofFocus = 2.25;
  const back = deserializeScene(serializeScene(s));
  assert.equal(back.camera.dofAperture, 0.6);
  assert.equal(back.camera.dofFocus, 2.25);
  const shader = read('js/gl-renderer.js');
  assert.match(shader, /uDofAperture/);
  assert.match(shader, /sampler2DArray uTerrainMaps/);
  assert.match(shader, /uObjTerLayer/);
});

test('grab fix: unselected drag orbits, selected/Alt moves, 6px threshold', () => {
  const app = read('js/app.js');
  assert.match(app, /state\.selected === hit\.id \|\| e\.altKey/);
  assert.match(app, /Math\.hypot\(e\.clientX - drag\.sx, e\.clientY - drag\.sy\) > 6/);
  assert.match(app, /class="proj-row"/); // Panoramic no longer truncates
});
