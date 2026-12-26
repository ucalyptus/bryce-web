// Height-map generators and filters. Pure functions, no DOM.
// Height values live in 0..1; the renderer maps them to terrain height.

function hash(x, y, seed) {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

export function valueNoise(x, y, seed = 0) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash(xi, yi, seed), b = hash(xi + 1, yi, seed);
  const c = hash(xi, yi + 1, seed), d = hash(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

export function fbm(x, y, { octaves = 5, seed = 1, gain = 0.5, lacunarity = 2, ridge = false } = {}) {
  let amp = 0.5, freq = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    let n = valueNoise(x * freq, y * freq, seed + i * 101);
    if (ridge) n = 1 - Math.abs(2 * n - 1);
    sum += n * amp;
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return sum / norm;
}

export function normalize(arr) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < arr.length; i++) { if (arr[i] < lo) lo = arr[i]; if (arr[i] > hi) hi = arr[i]; }
  const span = hi - lo || 1;
  for (let i = 0; i < arr.length; i++) arr[i] = (arr[i] - lo) / span;
  return arr;
}

export const TERRAIN_PRESETS = ['mountains', 'island', 'canyon', 'dunes', 'hills', 'plateau'];

export function generateTerrain({ size = 128, preset = 'mountains', seed = 1, octaves = 5 } = {}) {
  const out = new Float32Array(size * size);
  const rand = mulberry32(seed);
  const ox = rand() * 50, oy = rand() * 50;
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const u = i / (size - 1), v = j / (size - 1);
      const x = u * 3 + ox, y = v * 3 + oy;
      let h = 0;
      if (preset === 'mountains') {
        const a = fbm(x, y, { octaves, seed, ridge: true });
        const b = fbm(x * 0.5, y * 0.5, { octaves: 3, seed: seed + 7 });
        h = a * 0.75 + b * 0.35;
      } else if (preset === 'island') {
        const dx = u - 0.5, dy = v - 0.5;
        const d = Math.sqrt(dx * dx + dy * dy) / 0.52;
        const fall = 1 - smooth(0.25, 0.95, d);
        h = fbm(x * 0.8, y * 0.8, { octaves, seed, ridge: true }) * fall;
        h += 0.08 * fall;
      } else if (preset === 'canyon') {
        const base = fbm(x, y, { octaves, seed });
        const t = base * 6;
        const fl = Math.floor(t), fr = t - fl;
        h = (fl + smooth(0.3, 0.7, fr)) / 6;
      } else if (preset === 'dunes') {
        const warp = fbm(x * 0.7, y * 0.7, { octaves: 3, seed });
        h = 0.5 + 0.5 * Math.sin(x * 2.2 + warp * 3.5 + Math.sin(y * 1.3) * 1.2);
        h *= 0.65 + 0.35 * fbm(x * 0.5, y * 0.5, { octaves: 2, seed: seed + 3 });
      } else if (preset === 'hills') {
        h = fbm(x * 0.6, y * 0.6, { octaves, seed, gain: 0.45 });
      } else if (preset === 'plateau') {
        h = smooth(0.35, 0.62, fbm(x * 0.7, y * 0.7, { octaves: 4, seed })) * 0.7
          + fbm(x * 1.5, y * 1.5, { octaves: 3, seed: seed + 2 }) * 0.3;
      }
      out[j * size + i] = h;
    }
  }
  return normalize(out);
}

function smooth(a, b, x) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function blur(arr, w, h, passes = 1) {
  const tmp = new Float32Array(arr.length);
  for (let p = 0; p < passes; p++) {
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        let s = 0, n = 0;
        for (let dj = -1; dj <= 1; dj++) {
          const jj = Math.min(h - 1, Math.max(0, j + dj));
          for (let di = -1; di <= 1; di++) {
            const ii = Math.min(w - 1, Math.max(0, i + di));
            s += arr[jj * w + ii]; n++;
          }
        }
        tmp[j * w + i] = s / n;
      }
    }
    arr.set(tmp);
  }
  return arr;
}

export function sharpen(arr, w, h, amount = 0.5) {
  const src = Float32Array.from(arr);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      let s = 0, n = 0;
      for (let dj = -1; dj <= 1; dj++) {
        const jj = Math.min(h - 1, Math.max(0, j + dj));
        for (let di = -1; di <= 1; di++) {
          const ii = Math.min(w - 1, Math.max(0, i + di));
          s += src[jj * w + ii]; n++;
        }
      }
      const k = j * w + i;
      arr[k] = clamp01(src[k] + (src[k] - s / n) * amount * 4);
    }
  }
  return arr;
}

// Cheap thermal erosion: peaks slump into lower neighbours.
export function erode(arr, w, h, strength = 0.5, passes = 4) {
  for (let p = 0; p < passes; p++) {
    const src = Float32Array.from(arr);
    for (let j = 1; j < h - 1; j++) {
      for (let i = 1; i < w - 1; i++) {
        const k = j * w + i;
        let low = src[k], high = src[k];
        for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const v = src[(j + dj) * w + (i + di)];
          if (v < low) low = v;
          if (v > high) high = v;
        }
        if (src[k] - low > 0.02) arr[k] = src[k] - (src[k] - low) * 0.25 * strength;
        if (high - src[k] > 0.02) arr[k] = arr[k] + (high - src[k]) * 0.08 * strength;
      }
    }
  }
  return normalize(arr);
}

export function invert(arr) {
  for (let i = 0; i < arr.length; i++) arr[i] = 1 - arr[i];
  return arr;
}

export function quantize(arr, steps = 6) {
  for (let i = 0; i < arr.length; i++) arr[i] = Math.round(arr[i] * steps) / steps;
  return arr;
}

export function addNoise(arr, seed = 1, amount = 0.08) {
  for (let i = 0; i < arr.length; i++) {
    arr[i] = clamp01(arr[i] + (hash(i, i * 7 + 13, seed) - 0.5) * amount);
  }
  return arr;
}

export function applyBrush(arr, w, h, cx, cy, radius, delta, hardness = 0) {
  const r2 = radius * radius;
  const x0 = Math.max(0, Math.floor(cx - radius)), x1 = Math.min(w - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius)), y1 = Math.min(h - 1, Math.ceil(cy + radius));
  for (let j = y0; j <= y1; j++) {
    for (let i = x0; i <= x1; i++) {
      const dx = i - cx, dy = j - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) continue;
      const fall = 1 - Math.sqrt(d2) / radius;
      const shaped = Math.pow(fall, 2 - clamp01(hardness) * 1.6);
      arr[j * w + i] = clamp01(arr[j * w + i] + delta * shaped);
    }
  }
  return arr;
}

export function sampleBilinear(arr, w, h, u, v) {
  const x = Math.min(w - 1, Math.max(0, u * (w - 1)));
  const y = Math.min(h - 1, Math.max(0, v * (h - 1)));
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
  const fx = x - x0, fy = y - y0;
  const a = arr[y0 * w + x0], b = arr[y0 * w + x1];
  const c = arr[y1 * w + x0], d = arr[y1 * w + x1];
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

export function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

export function toBytes(arr) {
  const out = new Uint8Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = Math.max(0, Math.min(255, Math.round(arr[i] * 255)));
  return out;
}

export function fromBytes(bytes) {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes[i] / 255;
  return out;
}

// 16-bit height packing: two bytes per cell (high, low) for RG8 texture upload.
// Kills the 8-bit banding on smooth slopes while staying a plain byte array.
export function toBytes16(arr) {
  const out = new Uint8Array(arr.length * 2);
  for (let i = 0; i < arr.length; i++) {
    const v = Math.max(0, Math.min(65535, Math.round(arr[i] * 65535)));
    out[i * 2] = v >> 8;
    out[i * 2 + 1] = v & 255;
  }
  return out;
}

export function fromBytes16(bytes) {
  const out = new Float32Array(Math.floor(bytes.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = ((bytes[i * 2] << 8) | bytes[i * 2 + 1]) / 65535;
  return out;
}

// Bilinear resample a square heightmap to a new resolution.
export function resizeHeightmap(arr, size, newSize) {
  if (newSize === size) return Float32Array.from(arr);
  const out = new Float32Array(newSize * newSize);
  for (let j = 0; j < newSize; j++) {
    for (let i = 0; i < newSize; i++) {
      out[j * newSize + i] = sampleBilinear(arr, size, size, i / (newSize - 1), j / (newSize - 1));
    }
  }
  return out;
}
