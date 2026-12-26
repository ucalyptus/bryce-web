// Scene data: object types, sky presets, material presets, default scene.
import { generateTerrain, sampleBilinear, toBytes16, mulberry32 } from './terrain.js?v=8';

export function hex(h) {
  const s = h.replace('#', '');
  return [parseInt(s.slice(0, 2), 16) / 255, parseInt(s.slice(2, 4), 16) / 255, parseInt(s.slice(4, 6), 16) / 255];
}
export function rgbToHex(c) {
  const t = (v) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
  return '#' + t(c[0]) + t(c[1]) + t(c[2]);
}
export function rgbCss(c, a = 1) {
  return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${a})`;
}

export const OBJ = {
  sphere: 0, box: 1, cylinder: 2, cone: 3, torus: 4, pyramid: 5,
  rock: 6, tree: 7, plane: 8, disc: 9, light: 10, terrain: 11, water: 12,
  picture: 13,
};
export const KIND_BY_TYPE = Object.fromEntries(Object.entries(OBJ).map(([k, v]) => [v, k]));

export const KIND_INFO = {
  sphere: { label: 'Sphere', icon: '●', scale: [0.32, 0.32, 0.32], mat: 'Plastic Red' },
  box: { label: 'Cube', icon: '■', scale: [0.3, 0.3, 0.3], mat: 'Wood' },
  cylinder: { label: 'Cylinder', icon: '▮', scale: [0.28, 0.32, 0.28], mat: 'Metal' },
  cone: { label: 'Cone', icon: '▲', scale: [0.3, 0.32, 0.3], mat: 'Plastic Orange' },
  torus: { label: 'Torus', icon: '◎', scale: [0.3, 0.3, 0.3], mat: 'Gold' },
  pyramid: { label: 'Pyramid', icon: '◭', scale: [0.3, 0.32, 0.3], mat: 'Sand' },
  plane: { label: 'Plane', icon: '▬', scale: [1.2, 0.06, 1.2], mat: 'Sand' },
  disc: { label: 'Disc', icon: '◉', scale: [0.5, 0.06, 0.5], mat: 'Chrome' },
  rock: { label: 'Rock', icon: '⬟', scale: [0.25, 0.25, 0.25], mat: 'Rock' },
  tree: { label: 'Tree', icon: '♠', scale: [0.42, 0.42, 0.42], mat: 'Tree' },
  light: { label: 'Light', icon: '☀', scale: [0.12, 0.12, 0.12], mat: 'Light' },
  terrain: { label: 'Terrain', icon: '⛰', scale: [1.3, 0.42, 1.3], mat: 'Terrain' },
  water: { label: 'Water', icon: '≈', scale: [1, 1, 1], mat: 'Water' },
  picture: { label: 'Picture', icon: '🖼', scale: [0.55, 0.42, 0.42], mat: 'Picture' },
};

const MBASE = {
  diffuse: 0.85, ambient: 0.25, specular: 0.2, metallic: 0, reflection: 0.05,
  transparency: 0, ior: 1.5, bump: 0, emissive: [0, 0, 0], emissiveIntensity: 0,
  lightIntensity: 1.4, color: hex('#bfbfbf'), roughness: 0, // glossy reflection blur (batch 4); 0 = mirror
  waterDepth: 0, foam: 0, deepColor: hex('#06222e'), // water depth tint + shore foam (batch 6)
  texId: null, texMode: 'box', texScale: 1, texMix: 1,
};

export const TEX_MODES = ['planar', 'box', 'spherical', 'cylindrical'];

export const MATERIAL_PRESETS = {
  'Default': { ...MBASE },
  'Plastic Red': { ...MBASE, color: hex('#c0392b'), specular: 0.55, reflection: 0.06 },
  'Plastic Blue': { ...MBASE, color: hex('#2f6fb5'), specular: 0.55, reflection: 0.06 },
  'Plastic Orange': { ...MBASE, color: hex('#d98032'), specular: 0.5, reflection: 0.05 },
  'Metal': { ...MBASE, color: hex('#9aa0a6'), diffuse: 0.55, ambient: 0.12, specular: 0.65, metallic: 0.85, reflection: 0.35, roughness: 0.28 },
  'Chrome': { ...MBASE, color: hex('#d8dde4'), diffuse: 0.35, ambient: 0.1, specular: 0.85, metallic: 1, reflection: 0.85, roughness: 0.04 },
  'Gold': { ...MBASE, color: hex('#e8b33a'), diffuse: 0.45, ambient: 0.14, specular: 0.75, metallic: 1, reflection: 0.6, roughness: 0.16 },
  'Glass': { ...MBASE, color: hex('#cfe6ee'), diffuse: 0.3, ambient: 0.1, specular: 0.8, reflection: 0.3, transparency: 0.82, ior: 1.5, roughness: 0.03 },
  'Water': { ...MBASE, color: hex('#2a6a7a'), diffuse: 0.5, ambient: 0.2, specular: 0.6, reflection: 0.6, transparency: 0.3, ior: 1.33, bump: 0.1, roughness: 0.08, waterDepth: 0.65, foam: 0.6, deepColor: hex('#06222e') },
  'Rock': { ...MBASE, color: hex('#7d7568'), diffuse: 0.88, ambient: 0.26, specular: 0.08, bump: 0.55 },
  'Grass': { ...MBASE, color: hex('#4a7a2e'), diffuse: 0.9, ambient: 0.3, specular: 0.05, bump: 0.25 },
  'Wood': { ...MBASE, color: hex('#7a4a28'), diffuse: 0.85, ambient: 0.22, specular: 0.1, bump: 0.4 },
  'Snow': { ...MBASE, color: hex('#eef1f5'), diffuse: 0.85, ambient: 0.42, specular: 0.22, bump: 0.12 },
  'Sand': { ...MBASE, color: hex('#c7b183'), diffuse: 0.9, ambient: 0.3, specular: 0.05, bump: 0.3 },
  'Lava': { ...MBASE, color: hex('#c93d0e'), diffuse: 0.8, ambient: 0.3, specular: 0.25, emissive: hex('#ff5a10'), emissiveIntensity: 1.1, bump: 0.45 },
  'Matte Black': { ...MBASE, color: hex('#1c1c1f'), diffuse: 0.95, ambient: 0.15, specular: 0.02, reflection: 0 },
  'Tree': { ...MBASE, color: hex('#2f5a23'), diffuse: 0.9, ambient: 0.28, specular: 0.06, bump: 0.3 },
  'Terrain': { ...MBASE, color: hex('#5c4c3a'), diffuse: 0.95, ambient: 0.34, specular: 0.08, bump: 0.12 },
  'Light': { ...MBASE, color: hex('#fff2d8'), diffuse: 0.2, ambient: 0.1, specular: 0, emissive: hex('#fff2d8'), emissiveIntensity: 1.6, lightIntensity: 1.5 },
  'Picture': { ...MBASE, color: hex('#ffffff'), diffuse: 0.9, ambient: 0.55, specular: 0.05, reflection: 0 },
};

export function materialFromPreset(name, overrides = {}) {
  const p = MATERIAL_PRESETS[name] || MATERIAL_PRESETS.Default;
  const m = structuredClone(p);
  m.name = name;
  Object.assign(m, overrides);
  return m;
}

export const SKY_PRESETS = [
  {
    name: 'Blue Skies', zenith: hex('#2b5fa6'), horizon: hex('#bcd6ea'), ground: hex('#59634c'),
    hazeColor: hex('#c2d4e2'), hazeDensity: 0.16, sunColor: hex('#fff6dd'), sunAz: 135, sunEl: 38,
    sunSize: 1.3, sunIntensity: 3.0, cloudCover: 0.4, cloudColor: hex('#ffffff'),
    stars: 0, moonOn: false, moonAz: 300, moonEl: 25, moonSize: 1.1, moonColor: hex('#c8d4ff'), moonIntensity: 0.9,
  },
  {
    name: 'Sunrise', zenith: hex('#26355e'), horizon: hex('#ffa561'), ground: hex('#4a3c38'),
    hazeColor: hex('#ffb37a'), hazeDensity: 0.3, sunColor: hex('#ffcf8a'), sunAz: 118, sunEl: 6,
    sunSize: 2.0, sunIntensity: 3.2, cloudCover: 0.42, cloudColor: hex('#ffd9c2'),
    stars: 0.06, moonOn: false, moonAz: 300, moonEl: 25, moonSize: 1.1, moonColor: hex('#c8d4ff'), moonIntensity: 0.6,
  },
  {
    name: 'Sunset', zenith: hex('#241a45'), horizon: hex('#ff7a3c'), ground: hex('#3a2a2a'),
    hazeColor: hex('#ff8b55'), hazeDensity: 0.28, sunColor: hex('#ff9a55'), sunAz: 152, sunEl: 3,
    sunSize: 2.2, sunIntensity: 3.4, cloudCover: 0.5, cloudColor: hex('#ffb08a'),
    stars: 0.15, moonOn: false, moonAz: 300, moonEl: 25, moonSize: 1.1, moonColor: hex('#c8d4ff'), moonIntensity: 0.6,
  },
  {
    name: 'Psychedelic Sunset', zenith: hex('#5a1a7e'), horizon: hex('#ff4e93'), ground: hex('#28143a'),
    hazeColor: hex('#ff5e9e'), hazeDensity: 0.3, sunColor: hex('#ffc4e6'), sunAz: 158, sunEl: 2,
    sunSize: 2.6, sunIntensity: 3.2, cloudCover: 0.48, cloudColor: hex('#ff8cc6'),
    stars: 0.2, moonOn: false, moonAz: 300, moonEl: 25, moonSize: 1.1, moonColor: hex('#c8d4ff'), moonIntensity: 0.6,
  },
  {
    name: 'Golden Hour', zenith: hex('#3b5c94'), horizon: hex('#ffd08a'), ground: hex('#5a4a33'),
    hazeColor: hex('#ffd9a6'), hazeDensity: 0.24, sunColor: hex('#ffd88c'), sunAz: 142, sunEl: 13,
    sunSize: 1.8, sunIntensity: 3.0, cloudCover: 0.3, cloudColor: hex('#ffe8cc'),
    stars: 0, moonOn: false, moonAz: 300, moonEl: 25, moonSize: 1.1, moonColor: hex('#c8d4ff'), moonIntensity: 0.6,
  },
  {
    name: 'Overcast', zenith: hex('#8a939c'), horizon: hex('#cdd2d6'), ground: hex('#4e5254'),
    hazeColor: hex('#c0c5c9'), hazeDensity: 0.42, sunColor: hex('#e6e8ea'), sunAz: 135, sunEl: 32,
    sunSize: 0.5, sunIntensity: 1.2, cloudCover: 0.92, cloudColor: hex('#e8ebee'),
    stars: 0, moonOn: false, moonAz: 300, moonEl: 25, moonSize: 1.1, moonColor: hex('#c8d4ff'), moonIntensity: 0.5,
  },
  {
    name: 'Storm', zenith: hex('#2a2e36'), horizon: hex('#6f767e'), ground: hex('#22262a'),
    hazeColor: hex('#555c64'), hazeDensity: 0.5, sunColor: hex('#98a2ad'), sunAz: 135, sunEl: 16,
    sunSize: 0.6, sunIntensity: 1.0, cloudCover: 0.97, cloudColor: hex('#565d68'),
    stars: 0, moonOn: false, moonAz: 300, moonEl: 25, moonSize: 1.1, moonColor: hex('#c8d4ff'), moonIntensity: 0.5,
  },
  {
    name: 'Night', zenith: hex('#070b18'), horizon: hex('#121a30'), ground: hex('#05070c'),
    hazeColor: hex('#101828'), hazeDensity: 0.12, sunColor: hex('#9aa6c8'), sunAz: 150, sunEl: -18,
    sunSize: 0.8, sunIntensity: 0.3, cloudCover: 0.22, cloudColor: hex('#1c2436'),
    stars: 1.0, moonOn: true, moonAz: 135, moonEl: 34, moonSize: 1.3, moonColor: hex('#c9d5ff'), moonIntensity: 1.4,
  },
  {
    name: 'Moonlit', zenith: hex('#0e1730'), horizon: hex('#2a3a5e'), ground: hex('#0a0f1c'),
    hazeColor: hex('#22304e'), hazeDensity: 0.18, sunColor: hex('#aab6dc'), sunAz: 148, sunEl: -14,
    sunSize: 0.8, sunIntensity: 0.35, cloudCover: 0.28, cloudColor: hex('#3a4a6e'),
    stars: 1.0, moonOn: true, moonAz: 135, moonEl: 30, moonSize: 1.6, moonColor: hex('#d6e0ff'), moonIntensity: 2.0,
  },
  {
    name: 'Alien', zenith: hex('#163f3b'), horizon: hex('#9fdc9e'), ground: hex('#1d3324'),
    hazeColor: hex('#8fd0a4'), hazeDensity: 0.24, sunColor: hex('#fff0a2'), sunAz: 124, sunEl: 26,
    sunSize: 2.4, sunIntensity: 2.6, cloudCover: 0.48, cloudColor: hex('#d2f5c9'),
    stars: 0.35, moonOn: true, moonAz: 250, moonEl: 40, moonSize: 1.0, moonColor: hex('#b6ffd9'), moonIntensity: 0.8,
  },
  {
    name: 'Mars', zenith: hex('#75482f'), horizon: hex('#dda173'), ground: hex('#4f2e1d'),
    hazeColor: hex('#d99e70'), hazeDensity: 0.45, sunColor: hex('#f4cf9e'), sunAz: 146, sunEl: 20,
    sunSize: 1.5, sunIntensity: 2.5, cloudCover: 0.16, cloudColor: hex('#e7bd92'),
    stars: 0.05, moonOn: false, moonAz: 300, moonEl: 25, moonSize: 1.1, moonColor: hex('#c8d4ff'), moonIntensity: 0.6,
  },
  {
    name: 'Misty Morning', zenith: hex('#8fa4bd'), horizon: hex('#e9e9e2'), ground: hex('#6a715f'),
    hazeColor: hex('#e6e7e1'), hazeDensity: 0.58, sunColor: hex('#fff0d2'), sunAz: 126, sunEl: 9,
    sunSize: 2.0, sunIntensity: 2.0, cloudCover: 0.34, cloudColor: hex('#f6f4ee'),
    stars: 0, moonOn: false, moonAz: 300, moonEl: 25, moonSize: 1.1, moonColor: hex('#c8d4ff'), moonIntensity: 0.6,
  },
];

for (const p of SKY_PRESETS) {
  if (p.fogDensity === undefined) p.fogDensity = p.hazeDensity;
  if (p.cloudSpeed === undefined) p.cloudSpeed = 0;
  // Upper cloud deck (batch 6, strengthened batch 7 after QA could not
  // see it): a distinct finer deck at 85% of main cover. The shader
  // threshold/alpha also changed; either alone was too faint.
  if (p.cloudLayer2 === undefined) p.cloudLayer2 = Math.round(p.cloudCover * 1.0 * 100) / 100; // batch 8: deck separation
  // God rays + cloud shadows (batch 7). Beams read best at low sun /
  // in haze; night skies get none. Cloud shadow tracks cover so the
  // ground pattern matches the sky the user sees.
  if (p.beamStrength === undefined) {
    p.beamStrength = { 'Blue Skies': 0.35, 'Sunrise': 0.6, 'Sunset': 0.6,
      'Psychedelic Sunset': 0.6, 'Golden Hour': 0.55, 'Overcast': 0.12,
      'Storm': 0.08, 'Night': 0, 'Moonlit': 0, 'Alien': 0.4,
      'Mars': 0.25, 'Misty Morning': 0.5 }[p.name] ?? 0.3;
  }
  if (p.beamDensity === undefined) p.beamDensity = 0.45;
  if (p.cloudShadow === undefined) {
    p.cloudShadow = Math.round(Math.min(0.65, p.cloudCover * 0.85) * 100) / 100; // batch 8 contrast
  }
}

export function skyFromPreset(name) {
  const p = SKY_PRESETS.find((s) => s.name === name) || SKY_PRESETS[0];
  return structuredClone(p);
}

/* Terrain elevation colour gradient: sorted stops [{at:0..1, color:[r,g,b]}].
   terrainColors {low,mid,high} is kept in sync for older scene files. */
export function makeGradient(low, mid, high) {
  return [
    { at: 0, color: [...low] },
    { at: 0.38, color: [...mid] },
    { at: 0.78, color: [...high] },
    { at: 1, color: [...high] },
  ];
}
export function gradientColorAt(stops, h) {
  const t = Math.max(0, Math.min(1, h));
  if (!stops || !stops.length) return [0.5, 0.5, 0.5];
  if (t <= stops[0].at) return [...stops[0].color];
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i].at) {
      const a = stops[i - 1], b = stops[i];
      const span = Math.max(1e-6, b.at - a.at);
      let f = (t - a.at) / span;
      f = f * f * (3 - 2 * f); // smoothstep, mirrors the shader
      return [0, 1, 2].map((k) => a.color[k] + (b.color[k] - a.color[k]) * f);
    }
  }
  return [...stops[stops.length - 1].color];
}
export const TERRAIN_GRADIENT_PRESETS = {
  'Alpine': [[0, '#94895a'], [0.3, '#5b7a3a'], [0.55, '#5b4b38'], [0.8, '#9a948c'], [1, '#eef0f4']],
  'Desert': [[0, '#c7a06a'], [0.4, '#a05a34'], [0.7, '#7c4023'], [1, '#e0c098']],
  'Alien': [[0, '#1d3324'], [0.35, '#3f7a4a'], [0.65, '#9fdc9e'], [1, '#eaffea']],
  'Volcanic': [[0, '#1c1a1c'], [0.45, '#4a3430'], [0.75, '#c93d0e'], [1, '#ffb03a']],
  'Psychedelic': [[0, '#4a2a5e'], [0.4, '#b03a7e'], [0.7, '#ff7ab0'], [1, '#ffe0f0']],
  'Arctic': [[0, '#7a8a9a'], [0.4, '#b8c8d8'], [0.75, '#e8f0f8'], [1, '#ffffff']],
};
export function gradientFromPreset(name) {
  const p = TERRAIN_GRADIENT_PRESETS[name];
  return p ? p.map(([at, c]) => ({ at, color: hex(c) })) : null;
}

/* Multiple terrains (batch 3): every terrain object carries its own
   heightmap + elevation gradient in o.terrain {size,data,bytes,gradient}.
   scene.terrainMap / scene.terrainGradient remain as legacy mirrors of
   the FIRST terrain so older scene files and code paths keep working. */
export function makeTerrainData({ size = 128, preset = 'hills', seed = 7, octaves = 5, gradient = null } = {}) {
  const data = generateTerrain({ size, preset, seed, octaves });
  return {
    size, data, bytes: toBytes16(data),
    gradient: gradient ? structuredClone(gradient)
      : makeGradient(hex('#94895a'), hex('#5b4b38'), hex('#eef0f4')),
  };
}
export function terrainDataOf(scene, t) {
  if (t && t.terrain && t.terrain.data) return t.terrain;
  if (scene && scene.terrainMap) {
    return { ...scene.terrainMap, gradient: scene.terrainGradient };
  }
  return null;
}
export function terrainHeightAtObject(scene, t, x, z) {
  if (!t || !t.scale[0] || !t.scale[2]) return null;
  const map = terrainDataOf(scene, t);
  if (!map || !map.data) return null;
  // terrain rotation is usually 0; approximate for rotated objects
  const dx = (x - t.pos[0]) / t.scale[0];
  const dz = (z - t.pos[2]) / t.scale[2];
  if (dx < -1 || dx > 1 || dz < -1 || dz > 1) return null;
  const h = sampleBilinear(map.data, map.size, map.size, dx * 0.5 + 0.5, dz * 0.5 + 0.5);
  return t.pos[1] + h * t.scale[1];
}
export function terrainHeightAt(scene, x, z) {
  // Highest terrain surface at (x,z) across all terrains; 0 if none.
  let best = null;
  for (const t of scene.objects) {
    if (t.type !== OBJ.terrain) continue;
    const h = terrainHeightAtObject(scene, t, x, z);
    if (h !== null && (best === null || h > best)) best = h;
  }
  return best === null ? 0 : best;
}

let idSeq = 1;
export function newId(prefix) { return prefix + (idSeq++) + '_' + Math.floor(Math.random() * 46656).toString(36); }

export function makeObject(scene, kind, opts = {}) {
  const info = KIND_INFO[kind];
  const type = OBJ[kind];
  const scale = Array.isArray(info.scale) ? [...info.scale] : [info.scale, info.scale, info.scale];
  const mat = materialFromPreset(info.mat);
  const o = {
    id: newId(kind), kind, type, name: kind[0].toUpperCase() + kind.slice(1) + ' ' + scene.objects.length,
    pos: [0, 0, 0], rot: [0, 0, 0], scale, op: 0, mat, visible: true,
    castShadow: kind !== 'picture', // alpha cutout would cast a rectangle
  };
  if (opts.pos) o.pos = [...opts.pos];
  if (opts.name) o.name = opts.name;
  if (kind === 'terrain') {
    if (opts.terrain) o.terrain = opts.terrain;
    else if (scene.terrainMap && !scene.objects.some((p) => p.type === OBJ.terrain)) {
      // first terrain shares the legacy scene map/gradient objects
      o.terrain = { size: scene.terrainMap.size, data: scene.terrainMap.data,
        bytes: scene.terrainMap.bytes, gradient: scene.terrainGradient };
    } else {
      const n = scene.objects.filter((p) => p.type === OBJ.terrain).length;
      o.terrain = makeTerrainData({ preset: ['hills', 'mountains', 'dunes', 'canyon'][n % 4], seed: 31 + n * 17 });
    }
  }
  return o;
}

export function makeDefaultScene() {
  const size = 128;
  const data = generateTerrain({ size, preset: 'island', seed: 11, octaves: 5 });
  const scene = {
    version: 1,
    doc: { width: 640, height: 480 },
    camera: { lon: -35, lat: 17, dist: 3.5, target: [0, 0.16, 0], fov: 42, roll: 0, mode: 0, dofFocus: 3.5, dofAperture: 0 },
    sky: skyFromPreset('Blue Skies'),
    terrainColors: { low: hex('#94895a'), mid: hex('#5b4b38'), high: hex('#eef0f4') },
    terrainGradient: makeGradient(hex('#94895a'), hex('#5b4b38'), hex('#eef0f4')),
    terrainMap: { size, data, bytes: toBytes16(data) },
    exposure: 1.3,
    textures: [],
    cameraSlots: [],
    objects: [],
    anim: { fps: 12, frames: 60, frame: 0, playing: false, tracks: { camera: [], objects: {}, sky: [], materials: {} } },
  };
  idSeq = 1;
  // terrain
  const ter = makeObject(scene, 'terrain', { name: 'Island Terrain', pos: [0, 0, 0] });
  scene.objects.push(ter);
  // water
  const water = makeObject(scene, 'water', { name: 'Water', pos: [0, 0.055, 0] });
  scene.objects.push(water);
  // tree
  const treeGround = terrainHeightAt(scene, -0.35, 0.05);
  const tree = makeObject(scene, 'tree', { name: 'Tree', pos: [-0.35, treeGround + 0.37, 0.05] });
  tree.scale = [0.42, 0.42, 0.42];
  tree.rot = [0, 25, 0];
  scene.objects.push(tree);
  // rocks
  for (const [x, z, s, ry] of [[0.42, -0.12, 0.2, 40], [0.08, 0.4, 0.13, 110]]) {
    const g = terrainHeightAt(scene, x, z);
    const rock = makeObject(scene, 'rock', { pos: [x, g + s * 0.8, z] });
    rock.scale = [s, s * 0.9, s];
    rock.rot = [0, ry, 0];
    scene.objects.push(rock);
  }
  // a small gold sphere as accent
  const g2 = terrainHeightAt(scene, 0.15, -0.38);
  const orb = makeObject(scene, 'sphere', { name: 'Sphere', pos: [0.15, g2 + 0.14, -0.38] });
  orb.scale = [0.14, 0.14, 0.14];
  scene.objects.push(orb);
  // light
  const light = makeObject(scene, 'light', { name: 'Light', pos: [-1.2, 1.1, 1.0] });
  light.mat.color = hex('#ffe3b0');
  scene.objects.push(light);
  return scene;
}

/* =====================================================================
   demo / sample scenes — instant classic-Bryce compositions
   ===================================================================== */
function baseScene({ sky = 'Blue Skies', preset = 'island', seed = 11, size = 128,
  terrainScale = [1.3, 0.42, 1.3], terrainY = 0, waterY = null,
  camera = { lon: -35, lat: 17, dist: 3.5, target: [0, 0.16, 0], fov: 42, roll: 0, mode: 0, dofFocus: 3.5, dofAperture: 0 },
  terrainColors = { low: hex('#94895a'), mid: hex('#5b4b38'), high: hex('#eef0f4') } } = {}) {
  const data = generateTerrain({ size, preset, seed, octaves: 5 });
  const scene = {
    version: 1,
    doc: { width: 640, height: 480 },
    camera: { dofFocus: 3.5, dofAperture: 0, ...structuredClone(camera) },
    sky: skyFromPreset(sky),
    terrainColors: structuredClone(terrainColors),
    terrainGradient: makeGradient(terrainColors.low, terrainColors.mid, terrainColors.high),
    terrainMap: { size, data, bytes: toBytes16(data) },
    exposure: 1.3,
    textures: [],
    cameraSlots: [],
    objects: [],
    anim: { fps: 12, frames: 60, frame: 0, playing: false, tracks: { camera: [], objects: {}, sky: [], materials: {} } },
  };
  const ter = makeObject(scene, 'terrain', { name: 'Terrain', pos: [0, terrainY, 0] });
  ter.scale = [...terrainScale];
  scene.objects.push(ter);
  if (waterY !== null) {
    scene.objects.push(makeObject(scene, 'water', { name: 'Water', pos: [0, waterY, 0] }));
  }
  return scene;
}

function addObj(scene, kind, name, pos, scale, rot = [0, 0, 0], matName = null, matOver = null) {
  const o = makeObject(scene, kind, { name, pos });
  if (scale) o.scale = [...scale];
  o.rot = [...rot];
  if (matName) o.mat = materialFromPreset(matName);
  if (matOver) Object.assign(o.mat, matOver);
  scene.objects.push(o);
  return o;
}
function groundY(scene, x, z, lift = 0) { return terrainHeightAt(scene, x, z) + lift; }

export const DEMO_SCENES = [
  { id: 'island', name: 'Island (Default)', hint: 'The starter island' },
  { id: 'chrome-torus', name: 'Chrome Torus Ocean', hint: 'The classic Bryce cover shot' },
  { id: 'sunset-island', name: 'Fractal Island Sunset', hint: 'Golden peaks, calm water' },
  { id: 'alien-canyon', name: 'Alien Canyon', hint: 'Green sky, chrome orb' },
  { id: 'mars-dunes', name: 'Mars Dunes', hint: 'Glass sphere in the desert' },
  { id: 'psychedelic', name: 'Psychedelic Plateau', hint: 'Pink sky, gold torus' },
];

export function makeDemoScene(id) {
  idSeq = 1;
  switch (id) {
    case 'chrome-torus': {
      const s = baseScene({ sky: 'Blue Skies', preset: 'island', seed: 4,
        terrainScale: [1.7, 0.22, 1.7], terrainY: -0.24, waterY: 0,
        camera: { lon: -16, lat: 9, dist: 4.1, target: [0, 0.18, 0], fov: 40, roll: 0, mode: 0 } });
      addObj(s, 'torus', 'Chrome Torus', [0.05, 0.16, -0.25], [0.62, 0.62, 0.62], [64, 0, 16], 'Chrome');
      addObj(s, 'disc', 'Chrome Disc', [-0.85, 0.03, 0.25], [0.34, 0.05, 0.34], [8, 0, -6], 'Chrome');
      addObj(s, 'sphere', 'Gold Sphere', [0.95, 0.12, 0.35], [0.13, 0.13, 0.13], [0, 0, 0], 'Gold');
      addObj(s, 'light', 'Light', [-1.4, 1.3, 1.2]);
      return s;
    }
    case 'sunset-island': {
      const s = baseScene({ sky: 'Sunset', preset: 'island', seed: 42,
        terrainScale: [1.35, 0.58, 1.35], waterY: 0.07,
        camera: { lon: -42, lat: 13, dist: 3.8, target: [0, 0.2, 0], fov: 42, roll: 0, mode: 0 } });
      addObj(s, 'tree', 'Tree', [-0.4, groundY(s, -0.4, 0.1, 0.36), 0.1], [0.4, 0.4, 0.4], [0, 30, 0]);
      addObj(s, 'tree', 'Tree 2', [0.45, groundY(s, 0.45, -0.3, 0.3), -0.3], [0.33, 0.33, 0.33], [0, 120, 0]);
      addObj(s, 'rock', 'Rock', [0.1, groundY(s, 0.1, 0.45, 0.1), 0.45], [0.16, 0.14, 0.16], [0, 70, 0]);
      addObj(s, 'sphere', 'Gold Orb', [0.02, groundY(s, 0.02, -0.05, 0.55), -0.05], [0.12, 0.12, 0.12], [0, 0, 0], 'Gold');
      addObj(s, 'light', 'Light', [1.2, 0.9, 1.0]);
      return s;
    }
    case 'alien-canyon': {
      const s = baseScene({ sky: 'Alien', preset: 'canyon', seed: 7,
        terrainScale: [1.55, 0.72, 1.55],
        camera: { lon: -28, lat: 10, dist: 4.0, target: [0, 0.3, 0], fov: 44, roll: 0, mode: 0 },
        terrainColors: { low: hex('#3f5a3a'), mid: hex('#6b5a3e'), high: hex('#cfe8c0') } });
      addObj(s, 'sphere', 'Chrome Orb', [0, groundY(s, 0, -0.1, 0.62), -0.1], [0.3, 0.3, 0.3], [0, 0, 0], 'Chrome');
      addObj(s, 'torus', 'Gold Ring', [0.75, groundY(s, 0.75, 0.35, 0.3), 0.35], [0.3, 0.3, 0.3], [70, 20, 0], 'Gold');
      addObj(s, 'rock', 'Rock', [-0.7, groundY(s, -0.7, 0.4, 0.16), 0.4], [0.22, 0.2, 0.22], [0, 40, 0]);
      addObj(s, 'light', 'Light', [-1.3, 1.4, 0.8]);
      return s;
    }
    case 'mars-dunes': {
      const s = baseScene({ sky: 'Mars', preset: 'dunes', seed: 5,
        terrainScale: [1.6, 0.4, 1.6],
        camera: { lon: -30, lat: 12, dist: 3.9, target: [0, 0.18, 0], fov: 42, roll: 0, mode: 0 },
        terrainColors: { low: hex('#a05a34'), mid: hex('#7c4023'), high: hex('#e0a878') } });
      addObj(s, 'sphere', 'Glass Sphere', [0.15, groundY(s, 0.15, -0.15, 0.34), -0.15], [0.34, 0.34, 0.34], [0, 0, 0], 'Glass');
      addObj(s, 'pyramid', 'Pyramid', [-0.75, groundY(s, -0.75, 0.25, 0.26), 0.25], [0.34, 0.3, 0.34], [0, 24, 0], 'Sand');
      addObj(s, 'rock', 'Rock', [0.8, groundY(s, 0.8, 0.4, 0.13), 0.4], [0.18, 0.16, 0.18], [0, 90, 0]);
      addObj(s, 'light', 'Light', [1.3, 1.2, 1.1]);
      return s;
    }
    case 'psychedelic': {
      const s = baseScene({ sky: 'Psychedelic Sunset', preset: 'plateau', seed: 19,
        terrainScale: [1.45, 0.5, 1.45], waterY: 0.05,
        camera: { lon: -24, lat: 11, dist: 4.0, target: [0, 0.24, 0], fov: 42, roll: 0, mode: 0 },
        terrainColors: { low: hex('#4a2a5e'), mid: hex('#7a3a6e'), high: hex('#ffb0d8') } });
      addObj(s, 'torus', 'Gold Torus', [0, groundY(s, 0, -0.2, 0.55), -0.2], [0.42, 0.42, 0.42], [72, 0, 10], 'Gold');
      addObj(s, 'sphere', 'Chrome Sphere', [-0.8, groundY(s, -0.8, 0.35, 0.18), 0.35], [0.18, 0.18, 0.18], [0, 0, 0], 'Chrome');
      addObj(s, 'sphere', 'Glass Sphere', [0.85, groundY(s, 0.85, 0.3, 0.22), 0.3], [0.22, 0.22, 0.22], [0, 0, 0], 'Glass');
      addObj(s, 'light', 'Light', [-1.2, 1.1, 1.0]);
      return s;
    }
    default:
      return makeDefaultScene();
  }
}

// "Surprise me": a demo composition re-seeded with a random sky/terrain.
export function makeSurpriseScene(seed = Math.floor(Math.random() * 1e9)) {
  const rand = mulberry32(seed);
  const ids = DEMO_SCENES.map((d) => d.id).filter((i) => i !== 'island');
  const s = makeDemoScene(ids[Math.floor(rand() * ids.length)]);
  const size = s.terrainMap.size;
  const presets = ['mountains', 'island', 'canyon', 'dunes', 'hills', 'plateau'];
  const data = generateTerrain({ size, preset: presets[Math.floor(rand() * presets.length)],
    seed: 1 + Math.floor(rand() * 999), octaves: 5 });
  s.terrainMap = { size, data, bytes: toBytes16(data) };
  const ter0 = s.objects.find((o) => o.type === OBJ.terrain);
  if (ter0) ter0.terrain = { ...s.terrainMap, gradient: s.terrainGradient };
  s.sky = skyFromPreset(SKY_PRESETS[Math.floor(rand() * SKY_PRESETS.length)].name);
  s.camera.lon = -55 + rand() * 70;
  s.camera.lat = 7 + rand() * 16;
  return s;
}
