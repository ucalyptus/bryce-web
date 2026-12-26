// Batch 5: sky-colour keyframe fix, key list UX, glossy reflections,
// accessibility, iPhone-QA mobile fixes (unified nav, toast, targets).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  OBJ, makeDefaultScene, skyFromPreset, gradientFromPreset,
  materialFromPreset, MATERIAL_PRESETS,
} from '../js/presets.js';
import { serializeScene, deserializeScene, sanitizeScene } from '../js/scene-io.js';
import { glossCone } from '../js/gl-renderer.js';

const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('version bump: Batch 5 label + ?v=5 assets everywhere', () => {
  const html = read('index.html');
  assert.match(html, /style\.css\?v=5/);
  assert.match(html, /js\/app\.js\?v=5/);
  assert.match(html, /Batch 5/);
  for (const f of ['js/app.js', 'js/presets.js', 'js/scene-io.js']) {
    for (const m of read(f).matchAll(/from '(\.\/[^']+)'/g)) {
      assert.ok(m[1].endsWith('?v=5'), `${f}: ${m[1]}`);
    }
  }
  assert.match(read('js/app.js'), /BUILD_LABEL = 'Batch 5'/);
});

test('sky keyframes capture colours + preset name, round-trip', () => {
  const s = makeDefaultScene();
  const blue = skyFromPreset('Blue Skies');
  const sunset = skyFromPreset('Sunset');
  const key = (f, sky) => ({
    f, name: sky.name, moonOn: sky.moonOn,
    sunAz: sky.sunAz, sunEl: sky.sunEl, sunSize: sky.sunSize,
    sunIntensity: sky.sunIntensity, cloudCover: sky.cloudCover,
    cloudSpeed: sky.cloudSpeed, hazeDensity: sky.hazeDensity,
    fogDensity: sky.fogDensity, stars: sky.stars,
    moonAz: sky.moonAz, moonEl: sky.moonEl, moonSize: sky.moonSize,
    moonIntensity: sky.moonIntensity,
    zenith: [...sky.zenith], horizon: [...sky.horizon], ground: [...sky.ground],
    hazeColor: [...sky.hazeColor], sunColor: [...sky.sunColor],
    cloudColor: [...sky.cloudColor], moonColor: [...sky.moonColor],
  });
  s.anim.tracks.sky = [key(0, blue), key(32, sunset)];
  const back = deserializeScene(serializeScene(s));
  const [k0, k1] = back.anim.tracks.sky;
  assert.equal(k0.name, 'Blue Skies');
  assert.equal(k1.name, 'Sunset');
  assert.deepEqual(k0.zenith, blue.zenith);
  assert.deepEqual(k1.horizon, sunset.horizon);
  assert.deepEqual(k1.sunColor, sunset.sunColor);
  assert.equal(k1.stars, sunset.stars);
  // app captures + restores colours (the batch-3 bug)
  const app = read('js/app.js');
  assert.match(app, /zenith: \[\.\.\.sky\.zenith\]/);
  assert.match(app, /'zenith', 'horizon', 'ground', 'hazeColor', 'sunColor', 'cloudColor', 'moonColor'/);
  assert.match(app, /sky\.name = ka\.name === kb\.name \? ka\.name : 'Custom'/);
});

test('legacy sky keys without colours stay colourless (no fake defaults)', () => {
  const s = makeDefaultScene();
  s.anim.tracks.sky = [
    { f: 0, sunAz: 100, sunEl: 10, cloudCover: 0.2, hazeDensity: 0.1, fogDensity: 0.1 },
    { f: 30, sunAz: 200, sunEl: 40, cloudCover: 0.8, hazeDensity: 0.4, fogDensity: 0.5 },
  ];
  const back = deserializeScene(serializeScene(s));
  for (const k of back.anim.tracks.sky) {
    assert.equal(k.zenith, undefined);
    assert.equal(k.name, undefined);
    assert.equal(k.moonOn, undefined);
  }
  assert.equal(back.anim.tracks.sky[1].sunAz, 200);
});

test('hostile sky/material keys clamped, name/moonOn type-checked', () => {
  const s = sanitizeScene({
    objects: [{ kind: 'terrain', id: 'ter' }, { kind: 'water', id: 'wat' }, { kind: 'sphere', id: 'orb' }],
    anim: {
      tracks: {
        sky: [{
          f: 0, name: 'x'.repeat(200), moonOn: 'yes',
          zenith: [9, -1, 'a'], horizon: 'red', sunColor: [0.5, 0.5, 0.5],
          sunSize: 999, stars: 7, moonIntensity: -3, cloudSpeed: 4,
        }],
        materials: {
          ter: [{ f: 0, color: [1, 0, 0], diffuse: 0.9, transparency: 0, reflection: 0.1, roughness: 5, lightIntensity: 99 }],
          wat: [{ f: 4, roughness: -2 }],
        },
      },
    },
  });
  const k = s.anim.tracks.sky[0];
  assert.equal(k.name.length, 40);
  assert.equal(k.moonOn, undefined); // non-boolean dropped
  assert.deepEqual(k.zenith, [1, 0, 0.75]);
  assert.equal(k.horizon, undefined); // non-array dropped, not defaulted
  assert.deepEqual(k.sunColor, [0.5, 0.5, 0.5]);
  assert.equal(k.sunSize, 8);
  assert.equal(k.stars, 1);
  assert.equal(k.moonIntensity, 0);
  assert.equal(k.cloudSpeed, 1);
  // terrain/water material tracks survive sanitizing
  assert.equal(s.anim.tracks.materials.ter[0].roughness, 1);
  assert.equal(s.anim.tracks.materials.ter[0].lightIntensity, 6);
  assert.equal(s.anim.tracks.materials.wat[0].roughness, 0);
});

test('glossy reflections: roughness presets, sanitize, cone, shader', () => {
  assert.equal(materialFromPreset('Chrome').roughness, 0.04);
  assert.ok(materialFromPreset('Gold').roughness > materialFromPreset('Chrome').roughness);
  assert.ok(materialFromPreset('Metal').roughness > materialFromPreset('Gold').roughness);
  assert.equal(materialFromPreset('Default').roughness, 0); // mirror default, old scenes unchanged
  for (const [name, m] of Object.entries(MATERIAL_PRESETS)) {
    assert.ok(m.roughness >= 0 && m.roughness <= 1, name);
  }
  assert.equal(glossCone(0), 0);
  assert.ok(Math.abs(glossCone(1) - 0.45) < 1e-9);
  assert.ok(glossCone(0.5) < glossCone(1) / 3); // quadratic falloff
  assert.equal(glossCone('x'), 0);
  assert.equal(glossCone(9), glossCone(1));
  const s = sanitizeScene({ objects: [{ kind: 'sphere', id: 'o', mat: { roughness: 42 } }] });
  assert.equal(s.objects[0].mat.roughness, 1);
  const legacy = sanitizeScene({ objects: [{ kind: 'sphere', id: 'o', mat: {} }] });
  assert.equal(legacy.objects[0].mat.roughness, 0);
  const shader = read('js/gl-renderer.js');
  assert.match(shader, /uniform float uObjRough\[MAXOBJ\]/);
  assert.match(shader, /glossyReflect\(rd, n, uObjRough\[obj\]/);
  assert.match(shader, /uniform1fv\(u\.uObjRough, rough\)/);
  assert.match(read('js/app.js'), /Reflection Blur \(roughness\)/);
});

test('Desert gradient preset does not touch the sky (QA anomaly)', () => {
  const before = skyFromPreset('Blue Skies');
  const g = gradientFromPreset('Desert');
  assert.equal(g.length, 4);
  assert.deepEqual(skyFromPreset('Blue Skies'), before);
  // handler only writes the selected terrain gradient
  const app = read('js/app.js');
  const handler = app.slice(app.indexOf("gradPreset.onchange"), app.indexOf("gradPreset.onchange") + 400);
  assert.match(handler, /terrainOf\(sel\)\.gradient = g/);
  assert.doesNotMatch(handler, /scene\.sky/);
});

test('key list UX: summary refresh, jump/delete per key, all-object keying', () => {
  const app = read('js/app.js');
  assert.match(app, /id="anim-key-summary"/);
  assert.match(app, /function refreshKeySummary\(\)/);
  assert.match(app, /data-keyjump/);
  assert.match(app, /data-keydel/);
  assert.match(app, /function deleteKeyAt\(track, frame, id\)/);
  assert.match(app, /function jumpToFrame\(f\)/);
  // terrain/water/light no longer excluded from transform+material keys
  assert.doesNotMatch(app, /sel\.type !== OBJ\.light && sel\.type !== OBJ\.terrain/);
  assert.match(app, /roughness: sel\.mat\.roughness \|\| 0/);
});

test('mobile: unified rail nav incl Render, toast clear, big targets, scroll', () => {
  const css = read('style.css');
  const b4 = css.slice(css.indexOf('batch 4: mobile unification'));
  assert.match(b4, /#tabs \{ display: none; \}/); // no duplicated/clipped strip
  assert.match(b4, /#toast \{\s+top: calc\(48px/); // below menu bar, off tiles
  assert.match(b4, /#toast \{ pointer-events: none/);
  assert.match(b4, /\.menu \{ padding: 12px 7px; min-height: 44px; \}/);
  assert.match(b4, /#tl-play \{ min-width: 48px; min-height: 44px/);
  assert.match(b4, /-webkit-overflow-scrolling: touch/);
  assert.match(b4, /overscroll-behavior: contain/);
  assert.match(b4, /touch-action: pan-y/);
  const app = read('js/app.js');
  assert.match(app, /rail-render/); // Render in bottom bar
  assert.match(app, /paletteToTop\(\)/); // scroll to top on load/switch
  assert.match(app, /body\.scrollTop = paletteScrollTop/); // preserve on edit
});

test('accessibility: focusable canvas, aria tabs/menus, keyboard camera', () => {
  const html = read('index.html');
  assert.match(html, /<canvas id="gl" tabindex="0" role="img"/);
  assert.match(html, /A D W S orbit, Q E zoom/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /aria-live="polite"/);
  const app = read('js/app.js');
  assert.match(app, /aria-haspopup', 'menu'/);
  assert.match(app, /aria-selected/);
  assert.match(app, /aria-label="Play or pause animation"/);
  assert.match(app, /\['w', 'a', 's', 'd', 'q', 'e'\]/);
  assert.match(read('style.css'), /:focus-visible/);
});
