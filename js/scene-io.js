// Scene serialization, validation, and share-link encoding. Pure, no DOM.
import { generateTerrain, toBytes16, fromBytes16, fromBytes } from './terrain.js';
import {
  OBJ, KIND_BY_TYPE, KIND_INFO, MATERIAL_PRESETS, materialFromPreset, skyFromPreset, hex,
} from './presets.js';

export const MAX_OBJECTS = 32; // renderer uniform-array limit
export const MAX_LIGHTS = 4;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const num = (v, fallback) => (Number.isFinite(+v) ? +v : fallback);
function vec3(v, fallback) {
  if (!Array.isArray(v)) return [...fallback];
  return [num(v[0], fallback[0]), num(v[1], fallback[1]), num(v[2], fallback[2])];
}
function color3(v, fallback) {
  return vec3(v, fallback).map((c) => clamp(c, 0, 1));
}

export function b64encode(bytes) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}
export function b64decode(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function b64urlEncode(bytes) {
  return b64encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function b64urlDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  return b64decode(s + '='.repeat((4 - (s.length % 4)) % 4));
}

export function serializeScene(scene) {
  const c = structuredClone(scene);
  c.anim.playing = false;
  delete c.terrainMap.data;
  c.terrainMap = {
    size: scene.terrainMap.size,
    bits: 16,
    bytes: b64encode(scene.terrainMap.bytes),
  };
  return JSON.stringify(c);
}

function sanitizeMaterial(raw) {
  const base = materialFromPreset(
    raw && MATERIAL_PRESETS[raw.name] ? raw.name : 'Default',
  );
  const baseColor = [...base.color];
  const m = Object.assign(base, raw && typeof raw === 'object' ? raw : {});
  for (const k of ['diffuse', 'ambient', 'specular', 'metallic', 'reflection', 'transparency', 'bump']) {
    m[k] = clamp(num(m[k], base[k]), 0, 1);
  }
  m.ior = clamp(num(m.ior, 1.5), 1, 2.5);
  m.emissiveIntensity = clamp(num(m.emissiveIntensity, 0), 0, 4);
  m.lightIntensity = clamp(num(m.lightIntensity, 1.4), 0, 6);
  m.color = color3(m.color, baseColor);
  m.emissive = color3(m.emissive, [0, 0, 0]);
  if (typeof m.name !== 'string') m.name = 'Default';
  return m;
}

function sanitizeObject(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  let kind = typeof raw.kind === 'string' && KIND_INFO[raw.kind] ? raw.kind : null;
  let type = Number.isInteger(raw.type) ? raw.type : null;
  if (!kind && type !== null && KIND_BY_TYPE[type]) kind = KIND_BY_TYPE[type];
  if (!kind) return null;
  type = OBJ[kind];
  const info = KIND_INFO[kind];
  const scale = vec3(raw.scale, info.scale).map((v) => clamp(Math.abs(v) || 0.02, 0.02, 6));
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `${kind}_loaded_${i}`,
    kind,
    type,
    name: typeof raw.name === 'string' && raw.name ? raw.name.slice(0, 80) : info.label,
    pos: vec3(raw.pos, [0, 0, 0]).map((v) => clamp(v, -30, 30)),
    rot: vec3(raw.rot, [0, 0, 0]),
    scale,
    op: [0, 1, 2].includes(raw.op) ? raw.op : 0,
    visible: raw.visible !== false,
    castShadow: raw.castShadow !== false,
    mat: sanitizeMaterial(raw.mat),
  };
}

export function sanitizeScene(o) {
  if (!o || typeof o !== 'object' || !Array.isArray(o.objects)) {
    throw new Error('Scene file is missing required fields. Only .br3.json scenes from Bryce Web can be opened; binary .br3 files from the 1997 software are not supported.');
  }
  const scene = {};
  scene.version = 1;
  scene.doc = {
    width: clamp(Math.round(num(o.doc?.width, 640)), 64, 4096),
    height: clamp(Math.round(num(o.doc?.height, 480)), 64, 4096),
  };
  const cam = o.camera && typeof o.camera === 'object' ? o.camera : {};
  scene.camera = {
    lon: num(cam.lon, -35),
    lat: clamp(num(cam.lat, 17), -85, 88),
    dist: clamp(num(cam.dist, 3.5), 0.5, 40),
    target: vec3(cam.target, [0, 0.16, 0]),
    fov: clamp(num(cam.fov, 42), 10, 120),
    roll: clamp(num(cam.roll, 0), -180, 180),
    mode: [0, 1, 2, 3].includes(cam.mode) ? cam.mode : 0,
  };
  scene.sky = Object.assign(skyFromPreset(o.sky?.name), o.sky && typeof o.sky === 'object' ? o.sky : {});
  for (const k of ['zenith', 'horizon', 'ground', 'hazeColor', 'sunColor', 'cloudColor', 'moonColor']) {
    scene.sky[k] = color3(scene.sky[k], skyFromPreset('Blue Skies')[k]);
  }
  scene.sky.sunAz = num(scene.sky.sunAz, 135);
  scene.sky.sunEl = clamp(num(scene.sky.sunEl, 38), -30, 90);
  scene.sky.sunSize = clamp(num(scene.sky.sunSize, 1.3), 0.1, 8);
  scene.sky.sunIntensity = clamp(num(scene.sky.sunIntensity, 3), 0, 8);
  scene.sky.moonAz = num(scene.sky.moonAz, 300);
  scene.sky.moonEl = clamp(num(scene.sky.moonEl, 25), -10, 90);
  scene.sky.moonSize = clamp(num(scene.sky.moonSize, 1.1), 0.1, 6);
  scene.sky.moonIntensity = clamp(num(scene.sky.moonIntensity, 0.9), 0, 6);
  scene.sky.moonOn = !!scene.sky.moonOn;
  scene.sky.cloudCover = clamp(num(scene.sky.cloudCover, 0.4), 0, 1);
  scene.sky.cloudSpeed = clamp(num(scene.sky.cloudSpeed, 0), 0, 1);
  scene.sky.hazeDensity = clamp(num(scene.sky.hazeDensity, 0.16), 0, 1);
  scene.sky.fogDensity = clamp(num(scene.sky.fogDensity, scene.sky.hazeDensity), 0, 1);
  scene.sky.stars = clamp(num(scene.sky.stars, 0), 0, 1);
  if (typeof scene.sky.name !== 'string') scene.sky.name = 'Custom';

  const tc = o.terrainColors && typeof o.terrainColors === 'object' ? o.terrainColors : {};
  scene.terrainColors = {
    low: color3(tc.low, hex('#94895a')),
    mid: color3(tc.mid, hex('#5b4b38')),
    high: color3(tc.high, hex('#eef0f4')),
  };
  scene.exposure = clamp(num(o.exposure, 1.3), 0.2, 3);

  // terrain: 16-bit (current) or 8-bit (legacy) packed heights
  let terrainMap = null;
  if (o.terrainMap && typeof o.terrainMap.bytes === 'string') {
    try {
      const bytes = b64decode(o.terrainMap.bytes);
      const bits = o.terrainMap.bits === 16 ? 16 : 8;
      const cells = bits === 16 ? Math.floor(bytes.length / 2) : bytes.length;
      const size = clamp(Math.round(num(o.terrainMap.size, Math.sqrt(cells))), 8, 512);
      if (cells >= size * size) {
        const data = bits === 16
          ? fromBytes16(bytes.subarray(0, size * size * 2))
          : fromBytes(bytes.subarray(0, size * size));
        terrainMap = { size, data, bytes: toBytes16(data) };
      }
    } catch { terrainMap = null; }
  }
  if (!terrainMap) {
    const size = 128;
    const data = generateTerrain({ size, preset: 'island', seed: 3 });
    terrainMap = { size, data, bytes: toBytes16(data) };
  }
  scene.terrainMap = terrainMap;

  const seen = new Set();
  scene.objects = [];
  let terrains = 0, waters = 0;
  o.objects.forEach((raw, i) => {
    const ob = sanitizeObject(raw, i);
    if (!ob) return;
    if (ob.type === OBJ.terrain && ++terrains > 1) return; // one heightmap
    if (ob.type === OBJ.water && ++waters > 1) return;
    if (seen.has(ob.id)) ob.id = `${ob.id}_${i}`;
    seen.add(ob.id);
    scene.objects.push(ob);
  });
  scene.truncatedObjects = Math.max(0, scene.objects.length - MAX_OBJECTS);
  scene.objects = scene.objects.slice(0, MAX_OBJECTS);

  const a = o.anim && typeof o.anim === 'object' ? o.anim : {};
  const tracks = a.tracks && typeof a.tracks === 'object' ? a.tracks : {};
  const cleanKeys = (arr, fields) => (Array.isArray(arr) ? arr : [])
    .filter((k) => k && Number.isFinite(+k.f))
    .map((k) => {
      const out = { f: Math.max(0, Math.round(+k.f)) };
      for (const f of fields) {
        if (f === 'target' || f === 'pos' || f === 'rot' || f === 'scale') out[f] = vec3(k[f], [0, 0, 0]);
        else out[f] = num(k[f], 0);
      }
      return out;
    });
  scene.anim = {
    fps: clamp(Math.round(num(a.fps, 12)), 1, 60),
    frames: clamp(Math.round(num(a.frames, 60)), 2, 600),
    frame: 0,
    playing: false,
    ease: a.ease === 'smooth' ? 'smooth' : 'linear',
    tracks: {
      camera: cleanKeys(tracks.camera, ['lon', 'lat', 'dist', 'fov', 'target']),
      objects: {},
    },
  };
  scene.anim.frame = clamp(Math.round(num(a.frame, 0)), 0, scene.anim.frames - 1);
  if (tracks.objects && typeof tracks.objects === 'object') {
    for (const [id, keys] of Object.entries(tracks.objects)) {
      if (scene.objects.some((ob) => ob.id === id)) {
        scene.anim.tracks.objects[id] = cleanKeys(keys, ['pos', 'rot', 'scale']);
      }
    }
  }
  return scene;
}

export function deserializeScene(text) {
  let o;
  try { o = JSON.parse(text); } catch {
    throw new Error('This is not a Bryce Web scene file. Only .br3.json works; binary .br3 scenes from the 1997 software cannot be opened.');
  }
  return sanitizeScene(o);
}

/* Share links: gzip + base64url in the URL hash. ~15 KB for a default
   scene (mostly the heightmap) — long, but it round-trips anywhere. */
export async function encodeSceneForUrl(scene) {
  const json = serializeScene(scene);
  if (typeof CompressionStream !== 'undefined') {
    const buf = await new Response(
      new Blob([json]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer();
    return 'gz.' + b64urlEncode(new Uint8Array(buf));
  }
  return 'raw.' + b64urlEncode(new TextEncoder().encode(json));
}

export async function decodeSceneFromUrl(str) {
  const dot = str.indexOf('.');
  if (dot < 0) throw new Error('Bad share link.');
  const kind = str.slice(0, dot);
  const bytes = b64urlDecode(str.slice(dot + 1));
  let json;
  if (kind === 'gz') {
    if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot open compressed share links.');
    json = await new Response(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).text();
  } else if (kind === 'raw') {
    json = new TextDecoder().decode(bytes);
  } else {
    throw new Error('Bad share link.');
  }
  return deserializeScene(json);
}
