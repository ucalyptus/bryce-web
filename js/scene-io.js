// Scene serialization, validation, and share-link encoding. Pure, no DOM.
import { generateTerrain, toBytes16, fromBytes16, fromBytes } from './terrain.js?v=8';
import {
  OBJ, KIND_BY_TYPE, KIND_INFO, MATERIAL_PRESETS, materialFromPreset, skyFromPreset, hex,
  TEX_MODES, makeGradient, gradientColorAt,
} from './presets.js?v=8';

export const MAX_OBJECTS = 32; // renderer uniform-array limit
export const MAX_LIGHTS = 4;
export const MAX_TEXTURES = 8; // texture-array layers in the raytracer
export const MAX_TEXTURE_CHARS = 900000; // per embedded data URL (~675 KB binary)
export const MAX_GRADIENT_STOPS = 8;
export const MAX_CAMERA_SLOTS = 8;
export const MAX_TERRAINS = 4; // heightmap texture-array layers (batch 3)
export const MAX_KEYS_PER_TRACK = 600;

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
  // Per-terrain heightmaps (batch 3): pack each terrain object's own map.
  let firstTerrain = null;
  (scene.objects || []).forEach((o, i) => {
    const co = c.objects[i];
    if (!co) return;
    if (o.type === OBJ.terrain && o.terrain && o.terrain.bytes) {
      if (!firstTerrain) firstTerrain = o;
      co.terrain = {
        size: o.terrain.size,
        bits: 16,
        bytes: b64encode(o.terrain.bytes),
        gradient: structuredClone(o.terrain.gradient || scene.terrainGradient || []),
      };
    } else {
      delete co.terrain;
    }
  });
  // Legacy mirror of the first terrain, so batch<=2 builds can still
  // open the scene (they will show just that one terrain).
  const legacy = (firstTerrain && firstTerrain.terrain) || scene.terrainMap;
  c.terrainMap = {
    size: legacy.size,
    bits: 16,
    bytes: b64encode(legacy.bytes),
  };
  if (firstTerrain && firstTerrain.terrain && firstTerrain.terrain.gradient) {
    c.terrainGradient = structuredClone(firstTerrain.terrain.gradient);
  }
  return JSON.stringify(c);
}

function sanitizeMaterial(raw) {
  const base = materialFromPreset(
    raw && MATERIAL_PRESETS[raw.name] ? raw.name : 'Default',
  );
  const baseColor = [...base.color];
  const baseDeep = [...(base.deepColor || [0.02, 0.13, 0.18])]; // copy: Object.assign mutates base
  const m = Object.assign(base, raw && typeof raw === 'object' ? raw : {});
  for (const k of ['diffuse', 'ambient', 'specular', 'metallic', 'reflection', 'transparency', 'bump', 'roughness', 'waterDepth', 'foam']) {
    m[k] = clamp(num(m[k], base[k]), 0, 1);
  }
  m.ior = clamp(num(m.ior, 1.5), 1, 2.5);
  m.emissiveIntensity = clamp(num(m.emissiveIntensity, 0), 0, 4);
  m.lightIntensity = clamp(num(m.lightIntensity, 1.4), 0, 6);
  m.color = color3(m.color, baseColor);
  m.emissive = color3(m.emissive, [0, 0, 0]);
  m.deepColor = color3(m.deepColor, baseDeep);
  if (typeof m.name !== 'string') m.name = 'Default';
  m.texId = typeof m.texId === 'string' && m.texId ? m.texId.slice(0, 80) : null;
  m.texMode = TEX_MODES.includes(m.texMode) ? m.texMode : 'box';
  m.texScale = clamp(num(m.texScale, 1), 0.05, 40);
  m.texMix = clamp(num(m.texMix, 1), 0, 1);
  return m;
}

const DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/;
export function isValidTextureSrc(src) {
  return typeof src === 'string' && src.length <= MAX_TEXTURE_CHARS && DATA_URL_RE.test(src);
}
export function sanitizeTextures(raw) {
  const out = [], seen = new Set();
  if (!Array.isArray(raw)) return out;
  for (const t of raw) {
    if (out.length >= MAX_TEXTURES) break;
    if (!t || typeof t !== 'object' || !isValidTextureSrc(t.src)) continue;
    const id = typeof t.id === 'string' && t.id ? t.id.slice(0, 80) : `tex_${out.length}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: typeof t.name === 'string' && t.name ? t.name.slice(0, 80) : 'Texture',
      src: t.src,
      w: clamp(Math.round(num(t.w, 0)), 0, 8192),
      h: clamp(Math.round(num(t.h, 0)), 0, 8192),
    });
  }
  return out;
}

export function sanitizeGradient(raw, fallbackColors) {
  let stops = [];
  if (Array.isArray(raw)) {
    stops = raw
      .filter((st) => st && typeof st === 'object' && Number.isFinite(+st.at))
      .map((st) => ({ at: clamp(+st.at, 0, 1), color: color3(st.color, [0.5, 0.5, 0.5]) }))
      .sort((a, b) => a.at - b.at)
      .filter((st, i, arr) => i === 0 || st.at - arr[i - 1].at > 0.004)
      .slice(0, MAX_GRADIENT_STOPS);
  }
  if (stops.length < 2) {
    const fc = fallbackColors || {};
    stops = makeGradient(
      color3(fc.low, hex('#94895a')), color3(fc.mid, hex('#5b4b38')), color3(fc.high, hex('#eef0f4')));
  }
  return stops;
}

export function sanitizeSky(raw) {
  const rawObj = raw && typeof raw === 'object' ? raw : {};
  const sky = Object.assign(skyFromPreset(raw?.name), rawObj);
  for (const k of ['zenith', 'horizon', 'ground', 'hazeColor', 'sunColor', 'cloudColor', 'moonColor']) {
    sky[k] = color3(sky[k], skyFromPreset('Blue Skies')[k]);
  }
  sky.sunAz = num(sky.sunAz, 135);
  sky.sunEl = clamp(num(sky.sunEl, 38), -30, 90);
  sky.sunSize = clamp(num(sky.sunSize, 1.3), 0.1, 8);
  sky.sunIntensity = clamp(num(sky.sunIntensity, 3), 0, 8);
  sky.moonAz = num(sky.moonAz, 300);
  sky.moonEl = clamp(num(sky.moonEl, 25), -10, 90);
  sky.moonSize = clamp(num(sky.moonSize, 1.1), 0.1, 6);
  sky.moonIntensity = clamp(num(sky.moonIntensity, 0.9), 0, 6);
  sky.moonOn = !!sky.moonOn;
  sky.cloudCover = clamp(num(sky.cloudCover, 0.4), 0, 1);
  sky.cloudSpeed = clamp(num(sky.cloudSpeed, 0), 0, 1);
  // Batch-7 fields: absent in older files, so derive from the file's
  // own cover/sun instead of inheriting the named preset's values
  // (a customised legacy sky should not jump to preset beams/shadow).
  sky.cloudLayer2 = clamp(num(rawObj.cloudLayer2, sky.cloudCover * 0.85), 0, 1);
  sky.beamStrength = clamp(num(rawObj.beamStrength,
    sky.sunEl < -2 ? 0 : 0.35), 0, 1);
  sky.beamDensity = clamp(num(rawObj.beamDensity, 0.45), 0, 1);
  sky.cloudShadow = clamp(num(rawObj.cloudShadow,
    Math.min(0.55, sky.cloudCover * 0.65)), 0, 1);
  sky.hazeDensity = clamp(num(sky.hazeDensity, 0.16), 0, 1);
  sky.fogDensity = clamp(num(sky.fogDensity, sky.hazeDensity), 0, 1);
  sky.stars = clamp(num(sky.stars, 0), 0, 1);
  if (typeof sky.name !== 'string') sky.name = 'Custom';
  return sky;
}

export function sanitizeCamera(raw) {
  const cam = raw && typeof raw === 'object' ? raw : {};
  return {
    lon: num(cam.lon, -35),
    lat: clamp(num(cam.lat, 17), -85, 88),
    dist: clamp(num(cam.dist, 3.5), 0.5, 40),
    target: vec3(cam.target, [0, 0.16, 0]),
    fov: clamp(num(cam.fov, 42), 10, 120),
    roll: clamp(num(cam.roll, 0), -180, 180),
    mode: [0, 1, 2, 3].includes(cam.mode) ? cam.mode : 0,
    dofFocus: clamp(num(cam.dofFocus, 3.5), 0.2, 40),
    dofAperture: clamp(num(cam.dofAperture, 0), 0, 1),
  };
}
export function sanitizeCameraSlots(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_CAMERA_SLOTS)
    .filter((sl) => sl && typeof sl === 'object')
    .map((sl, i) => ({
      name: typeof sl.name === 'string' && sl.name ? sl.name.slice(0, 40) : `View ${i + 1}`,
      camera: sanitizeCamera(sl.camera),
    }));
}

/* Decode one packed heightmap record {size,bits,bytes,gradient?}.
   Returns null on anything malformed; never throws on hostile input. */
export function sanitizeTerrainData(raw, fallbackGradient) {
  if (!raw || typeof raw !== 'object' || typeof raw.bytes !== 'string') return null;
  // A 512x512 16-bit map is ~700 KB of base64; reject absurd payloads.
  if (raw.bytes.length > 1200000) return null;
  try {
    const bytes = b64decode(raw.bytes);
    const bits = raw.bits === 16 ? 16 : 8;
    const cells = bits === 16 ? Math.floor(bytes.length / 2) : bytes.length;
    const size = clamp(Math.round(num(raw.size, Math.sqrt(cells))), 8, 512);
    if (cells < size * size) return null;
    const data = bits === 16
      ? fromBytes16(bytes.subarray(0, size * size * 2))
      : fromBytes(bytes.subarray(0, size * size));
    for (let i = 0; i < data.length; i++) {
      if (!Number.isFinite(data[i])) data[i] = 0;
      data[i] = clamp(data[i], 0, 1);
    }
    return {
      size, data, bytes: toBytes16(data),
      gradient: Array.isArray(raw.gradient)
        ? sanitizeGradient(raw.gradient, null)
        : (fallbackGradient ? structuredClone(fallbackGradient) : sanitizeGradient(null, null)),
    };
  } catch { return null; }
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
  scene.camera = sanitizeCamera(o.camera);
  scene.sky = sanitizeSky(o.sky);
  scene.cameraSlots = sanitizeCameraSlots(o.cameraSlots);
  scene.textures = sanitizeTextures(o.textures);

  const tc = o.terrainColors && typeof o.terrainColors === 'object' ? o.terrainColors : {};
  scene.terrainGradient = sanitizeGradient(o.terrainGradient, tc);
  // keep legacy low/mid/high in sync with the gradient
  scene.terrainColors = {
    low: gradientColorAt(scene.terrainGradient, 0),
    mid: gradientColorAt(scene.terrainGradient, 0.45),
    high: gradientColorAt(scene.terrainGradient, 1),
  };
  scene.exposure = clamp(num(o.exposure, 1.3), 0.2, 3);

  // Legacy single heightmap (16-bit current / 8-bit old files). Batch-3
  // scenes also carry a per-terrain map on each terrain object; the
  // legacy map is the first terrain's mirror and the fallback for
  // scenes saved before multiple terrains existed.
  let terrainMap = sanitizeTerrainData(o.terrainMap, scene.terrainGradient);
  if (!terrainMap) {
    const size = 128;
    const data = generateTerrain({ size, preset: 'island', seed: 3 });
    terrainMap = { size, data, bytes: toBytes16(data), gradient: scene.terrainGradient };
  }
  scene.terrainMap = terrainMap;

  const seen = new Set();
  scene.objects = [];
  let terrains = 0, waters = 0, droppedTerrains = 0;
  o.objects.forEach((raw, i) => {
    const ob = sanitizeObject(raw, i);
    if (!ob) return;
    if (ob.type === OBJ.terrain && ++terrains > MAX_TERRAINS) { droppedTerrains++; return; }
    if (ob.type === OBJ.water && ++waters > 1) return;
    if (seen.has(ob.id)) ob.id = `${ob.id}_${i}`;
    seen.add(ob.id);
    if (ob.type === OBJ.terrain) {
      const own = sanitizeTerrainData(raw.terrain, null);
      if (own) ob.terrain = own;
      else if (terrains === 1) {
        // legacy scene: first terrain adopts the scene-level map/gradient
        ob.terrain = { size: terrainMap.size, data: terrainMap.data,
          bytes: terrainMap.bytes, gradient: scene.terrainGradient };
      } else {
        const size = 128;
        const data = generateTerrain({ size, preset: 'hills', seed: 31 + terrains * 17 });
        ob.terrain = { size, data, bytes: toBytes16(data),
          gradient: structuredClone(scene.terrainGradient) };
      }
    }
    scene.objects.push(ob);
  });
  scene.droppedTerrains = droppedTerrains;
  // Legacy mirrors follow the first surviving terrain.
  const firstTer = scene.objects.find((ob) => ob.type === OBJ.terrain);
  if (firstTer && firstTer.terrain) {
    scene.terrainMap = { size: firstTer.terrain.size, data: firstTer.terrain.data,
      bytes: firstTer.terrain.bytes };
    if (firstTer.terrain.gradient) {
      scene.terrainGradient = firstTer.terrain.gradient;
      scene.terrainColors = {
        low: gradientColorAt(scene.terrainGradient, 0),
        mid: gradientColorAt(scene.terrainGradient, 0.45),
        high: gradientColorAt(scene.terrainGradient, 1),
      };
    }
  }
  scene.truncatedObjects = Math.max(0, scene.objects.length - MAX_OBJECTS);
  scene.objects = scene.objects.slice(0, MAX_OBJECTS);
  const texIds = new Set(scene.textures.map((t) => t.id));
  for (const ob of scene.objects) {
    if (ob.mat.texId && !texIds.has(ob.mat.texId)) ob.mat.texId = null;
  }

  const a = o.anim && typeof o.anim === 'object' ? o.anim : {};
  const tracks = a.tracks && typeof a.tracks === 'object' ? a.tracks : {};
  const FIELD_CLAMPS = {
    lon: [-720, 720], lat: [-85, 88], dist: [0.5, 40], fov: [10, 120],
    sunAz: [-720, 720], sunEl: [-30, 90], cloudCover: [0, 1],
    hazeDensity: [0, 1], fogDensity: [0, 1],
    sunSize: [0.1, 8], sunIntensity: [0, 8], cloudSpeed: [0, 1], cloudLayer2: [0, 1], stars: [0, 1],
    beamStrength: [0, 1], beamDensity: [0, 1], cloudShadow: [0, 1],
    moonAz: [-720, 720], moonEl: [-10, 90], moonSize: [0.1, 6], moonIntensity: [0, 6],
    diffuse: [0, 1], transparency: [0, 1], reflection: [0, 1], roughness: [0, 1],
    waterDepth: [0, 1], foam: [0, 1],
    lightIntensity: [0, 6],
  };
  const cleanKeys = (arr, fields) => (Array.isArray(arr) ? arr : [])
    .filter((k) => k && Number.isFinite(+k.f))
    .slice(0, MAX_KEYS_PER_TRACK)
    .map((k) => {
      const out = { f: clamp(Math.round(+k.f), 0, 100000) };
      for (const f of fields) {
        // Optional fields stay absent when the source key lacks them, so
        // legacy (batch<=3) sky keys without colours don't gain fake ones
        // and evalAnim leaves the live sky colours alone for them.
        if (f === 'name') { if (typeof k[f] === 'string' && k[f]) out[f] = k[f].slice(0, 40); }
        else if (f === 'moonOn') { if (typeof k[f] === 'boolean') out[f] = k[f]; }
        // Fields added after sky keyframes existed stay absent in legacy
        // keys, so evalAnim leaves the live values alone instead of
        // stomping beams/cloud shadow to 0 (same rule as colours).
        else if (['cloudLayer2', 'beamStrength', 'beamDensity', 'cloudShadow'].includes(f)
          && k[f] === undefined) { /* absent: leave live sky alone */ }
        else if (['color', 'deepColor', 'zenith', 'horizon', 'ground', 'hazeColor', 'sunColor', 'cloudColor', 'moonColor'].includes(f)) {
          if (Array.isArray(k[f])) out[f] = color3(k[f], [0.75, 0.75, 0.75]);
        }
        else if (f === 'target' || f === 'pos' || f === 'rot' || f === 'scale') {
          out[f] = vec3(k[f], f === 'scale' ? [1, 1, 1] : [0, 0, 0])
            .map((v) => clamp(v, f === 'scale' ? 0.02 : -30, f === 'scale' ? 6 : 30));
        } else {
          const [lo, hi] = FIELD_CLAMPS[f] || [-1e6, 1e6];
          out[f] = clamp(num(k[f], 0), lo, hi);
        }
      }
      return out;
    })
    .sort((x, y) => x.f - y.f)
    .filter((k, i, arr) => i === 0 || k.f !== arr[i - 1].f);
  scene.anim = {
    fps: clamp(Math.round(num(a.fps, 12)), 1, 60),
    frames: clamp(Math.round(num(a.frames, 60)), 2, 600),
    frame: 0,
    playing: false,
    ease: a.ease === 'smooth' ? 'smooth' : 'linear',
    tracks: {
      camera: cleanKeys(tracks.camera, ['lon', 'lat', 'dist', 'fov', 'target']),
      objects: {},
      sky: cleanKeys(tracks.sky, ['name', 'moonOn', 'sunAz', 'sunEl', 'sunSize', 'sunIntensity',
        'cloudCover', 'cloudSpeed', 'cloudLayer2', 'beamStrength', 'beamDensity', 'cloudShadow',
        'hazeDensity', 'fogDensity', 'stars',
        'moonAz', 'moonEl', 'moonSize', 'moonIntensity',
        'zenith', 'horizon', 'ground', 'hazeColor', 'sunColor', 'cloudColor', 'moonColor']),
      materials: {},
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
  if (tracks.materials && typeof tracks.materials === 'object') {
    for (const [id, keys] of Object.entries(tracks.materials)) {
      if (scene.objects.some((ob) => ob.id === id)) {
        scene.anim.tracks.materials[id] =
          cleanKeys(keys, ['color', 'deepColor', 'diffuse', 'transparency', 'reflection', 'roughness', 'waterDepth', 'foam', 'lightIntensity']);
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

/* Minimal stored (uncompressed) ZIP writer for PNG-sequence export.
   Pure + tested; no dependency. files: [{name, data:Uint8Array}] */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export function zipStore(files) {
  const enc = new TextEncoder();
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const data = f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data);
    const crc = crc32(data);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(8, 0, true); // stored
    head.setUint32(14, crc, true);
    head.setUint32(18, data.length, true);
    head.setUint32(22, data.length, true);
    head.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(head.buffer), name, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cenSize = central.reduce((a, c) => a + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cenSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((a, c) => a + c.length, 0));
  let pos = 0;
  for (const c of all) { out.set(c, pos); pos += c.length; }
  return out;
}
