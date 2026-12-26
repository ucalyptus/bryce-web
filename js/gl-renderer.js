// WebGL2 progressive ray tracer for the Bryce-style scene.
// One fullscreen pass accumulates one sample per call.
import { createGpuTimer } from './perf.js?v=8';

export const OBJ = {
  sphere: 0, box: 1, cylinder: 2, cone: 3, torus: 4, pyramid: 5,
  rock: 6, tree: 7, plane: 8, disc: 9, light: 10, terrain: 11, water: 12,
  picture: 13,
};

export const MAX_OBJECTS = 32;
export const MAX_LIGHTS = 4;
export const MAX_TEXTURES = 8;
export const TEX_SIZE = 512;
export const TEX_MODE_ID = { planar: 0, box: 1, spherical: 2, cylindrical: 3, picture: 4 };
export const MAX_GRADIENT_STOPS = 8;
export const MAX_TERRAINS = 4;
export const TER_LAYER_SIZE = 256; // heightmap texture-array layer edge
/* Depth of field (batch 3): aperture 0 = pinhole (off). Lens radius in
   world units; the shader jitters the ray origin on this disc and
   re-aims at the focal point, so progressive samples converge to a
   sharp focal plane with blurred foreground/background. */
export function dofSettings(cam) {
  const aperture = Math.max(0, Math.min(1, Number(cam?.dofAperture) || 0));
  const focus = Math.max(0.2, Math.min(40, Number(cam?.dofFocus) || 3.5));
  return { focus, aperture, lensRadius: aperture * 0.14 };
}

/* Orbit tuning (batch-2 QA: one drag flipped lon -140deg / lat to clamp).
   A full-width drag should turn roughly 240deg, bounded for tiny/huge
   viewports; latitude never goes far under the scene. */
export function orbitDegreesPerPixel(viewportWidthPx) {
  const w = Math.max(200, viewportWidthPx || 800);
  return Math.max(0.12, Math.min(0.35, 240 / w));
}
export function clampLat(lat) { return Math.max(-55, Math.min(85, lat)); }

/* Glossy reflections (batch 4): material roughness 0 = mirror, 1 = fully
   blurred. The shader jitters each reflection ray inside a cone of this
   half-angle (radians); progressive samples converge to the blur, so
   higher Quality = smoother gloss (same contract as DOF). */
export function glossCone(roughness) {
  const r = Math.max(0, Math.min(1, Number(roughness) || 0));
  return r * r * 0.45; // quadratic: small roughness stays near-mirror
}

/* Batch-7 atmosphere/water mirrors of the shader math, so the formulas
   that QA found too faint are unit-testable without a GPU. Keep the
   constants in sync with TRACE_FRAG. */
const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
function smoothstepJS(a, b, x) {
  const t = Math.max(0, Math.min(1, (x - a) / ((b - a) || 1e-6)));
  return t * t * (3 - 2 * t);
}
/* Shore foam amount at a bed depth (world units under the surface).
   Batch 6 used a 0.056-wide band at the default 0.55 with breakup
   averaging ~0.35, so foam peaked near 0.3 under a sky reflection and
   QA could not distinguish it on software GL — but owner Mac QA then
   found it clearly visible on a real GPU (patchy band, halo top-down),
   so batch 7 tunes rather than maximises: moderately wider band,
   patchier breakup + animated lap stripes to break the halo, and the
   shader suppresses reflection where foam sits. */
export function foamAmount(depth, amount, noise = 0.5, lap = 0.5) {
  const a = clamp01(amount);
  if (a <= 0 || !(depth > -0.06)) return 0;
  const width = 0.02 + a * 0.14;
  const band = 1 - smoothstepJS(0, width, Math.abs(depth + 0.01));
  const pattern = Math.min(1, smoothstepJS(0.28, 0.72, noise) * 0.65 + clamp01(lap) * 0.35);
  return Math.min(1, band * pattern * Math.min(1, a * 1.15));
}
/* Upper cloud deck alpha for a noise field value. Batch 6 threshold
   (0.86 - cover*0.5, alpha 0.55) put the default deck (cover 0.22,
   threshold 0.75) beyond almost all of the fbm field: invisible. */
export function upperCloudAlpha(field, cover) {
  if (clamp01(cover) <= 0.001) return 0; // shader gate: uCloudLayer2 > 0.001
  // Batch 8: owner QA still saw no distinct deck at batch-7 values
  // (th 0.78-cover*0.48, alpha 0.72). Lower threshold + alpha 0.8 +
  // darker shaded colour in shader so the deck separates from sky.
  const th = 0.70 - clamp01(cover) * 0.42;
  return smoothstepJS(th, th + 0.14, field) * 0.8;
}
/* Forward-scattering phase for god rays (batch 8 rework). Batch 7
   used 0.16 + pow(dot,6)*1.5 with a hard clamp at 1.2: owner QA saw
   a single saturated vertical pillar through frame centre, not
   fanned shafts. Broader phase (pow3), lower peak, and the shader
   soft-clamps the total, so brightness falls off gradually with
   angle and cloud-gap modulation can carve separate shafts. */
export function beamPhase(sunDot) {
  const d = Math.max(0, Math.min(1, Number(sunDot) || 0));
  return 0.22 + Math.pow(d, 3) * 0.85;
}
/* Shaft visibility from cloud coverage along the sun direction:
   gaps transmit, decks block. Batch 7 gap = 1-cov*0.88 with sparse
   coverage meant near-uniform transmission (the pillar). Contrast
   curve makes gaps/decks differ enough to fan. */
export function beamGap(coverage) {
  const cov = clamp01(coverage);
  return Math.pow(1 - cov, 1.6) * 0.92 + 0.04;
}
/* Soft clamp for total beam contribution: saturates smoothly
   instead of clipping to a white column. */
export function beamSoftClamp(x) {
  const v = Math.max(0, Number(x) || 0);
  return v / (1 + v * 0.85);
}
export function cloudShadowFactor(coverage, strength) {
  // Batch 8: batch-7 max darkening at Sunset (strength 0.38) was
  // 30% at full coverage and coverage was sparse — pattern invisible.
  return 1 - Math.pow(clamp01(coverage), 0.8) * clamp01(strength) * 0.95;
}
/* Render-region rectangle (percentages of the full frame, top-left
   origin as users see it) -> pixel rect + GL fragcoord offset
   (bottom-left origin). Hostile percentages clamp inside the frame. */
export function regionRect(fullW, fullH, region = {}) {
  const W = Math.max(1, Math.round(Number(fullW) || 1));
  const H = Math.max(1, Math.round(Number(fullH) || 1));
  const pct = (v, d) => Math.max(0, Math.min(100, Number.isFinite(+v) ? +v : d));
  const xPct = Math.min(99, pct(region.x, 25));
  const yPct = Math.min(99, pct(region.y, 25));
  const wPct = Math.max(1, Math.min(100 - xPct, pct(region.w, 50)));
  const hPct = Math.max(1, Math.min(100 - yPct, pct(region.h, 50)));
  const x = Math.min(W - 1, Math.floor(W * xPct / 100));
  const y = Math.min(H - 1, Math.floor(H * yPct / 100));
  const w = Math.max(1, Math.min(W - x, Math.round(W * wPct / 100)));
  const h = Math.max(1, Math.min(H - y, Math.round(H * hPct / 100)));
  return { x, y, w, h, fullW: W, fullH: H, offsetX: x, offsetY: H - (y + h) };
}

/* JS mirror of the shader's texture UV mapping (unit local space), so the
   mapping modes are unit-testable without a GPU. ln = local normal. */
export function textureUV(mode, lp, ln = [0, 1, 0], scale = 1) {
  let uv;
  if (mode === 'picture') {
    uv = [lp[0] * 0.5 + 0.5, lp[1] * 0.5 + 0.5];
    if (ln[2] < 0) uv[0] = 1 - uv[0]; // back face: un-mirror
    return uv; // picture framing ignores repeat scale
  } else if (mode === 'spherical') {
    const l = Math.hypot(lp[0], lp[1], lp[2]) || 1;
    const d = [lp[0] / l, lp[1] / l, lp[2] / l];
    uv = [Math.atan2(d[2], d[0]) / (Math.PI * 2) + 0.5,
      Math.acos(Math.max(-1, Math.min(1, d[1]))) / Math.PI];
  } else if (mode === 'cylindrical') {
    uv = [Math.atan2(lp[2], lp[0]) / (Math.PI * 2) + 0.5, lp[1] * 0.5 + 0.5];
  } else if (mode === 'box') {
    const a = [Math.abs(ln[0]), Math.abs(ln[1]), Math.abs(ln[2])];
    if (a[0] >= a[1] && a[0] >= a[2]) uv = [lp[2] * 0.5 + 0.5, lp[1] * 0.5 + 0.5];
    else if (a[1] >= a[2]) uv = [lp[0] * 0.5 + 0.5, lp[2] * 0.5 + 0.5];
    else uv = [lp[0] * 0.5 + 0.5, lp[1] * 0.5 + 0.5];
  } else { // planar (top-down XZ)
    uv = [lp[0] * 0.5 + 0.5, lp[2] * 0.5 + 0.5];
  }
  return [uv[0] * scale, uv[1] * scale];
}
const MAXOBJ = MAX_OBJECTS, MAXLIGHT = MAX_LIGHTS;

const VERT = `#version 300 es
in vec2 aPos;
void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }
`;

const TRACE_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;

out vec4 outColor;

uniform vec2 uRes;
uniform vec2 uFullRes; // full frame size when rendering a region (batch 7)
uniform vec2 uRegionOffset; // fragcoord offset of the region, GL origin
uniform vec2 uJitter;
uniform int uSample;
uniform sampler2D uPrev;

uniform vec3 uCamPos, uCamRight, uCamUp, uCamFwd;
uniform float uTanFov, uAspect, uOrthoSize;
uniform int uProjMode;
uniform float uDofFocus, uDofAperture;
uniform int uQualityTier; // 1 = full/final, 0 = interaction (batch 5)

uniform vec3 uSkyZenith, uSkyHorizon, uSkyGround;
uniform vec3 uSunDir, uSunColor, uHazeColor, uCloudColor;
uniform vec3 uMoonDir, uMoonColor;
uniform float uSunSize, uMoonSize, uHazeDensity, uFogDensity, uCloudCover, uCloudSpeed, uStars, uTime;
uniform float uCloudLayer2; // upper cloud layer cover 0..1 (batch 6)
uniform float uBeamStrength; // god-ray strength 0..1 (batch 7)
uniform float uBeamDensity; // god-ray mist density 0..1
uniform float uCloudShadow; // cloud shadow strength 0..1

const int MAXOBJ = ${MAXOBJ};
const int MAXLIGHT = ${MAXLIGHT};
uniform int uNumObj, uNumLight;
uniform int uObjType[MAXOBJ];
uniform int uObjOp[MAXOBJ];
uniform vec3 uObjPos[MAXOBJ];
uniform mat3 uObjInvRot[MAXOBJ];
uniform mat3 uObjRot[MAXOBJ];
uniform vec3 uObjScale[MAXOBJ];
uniform vec3 uObjCol[MAXOBJ];
uniform vec4 uObjMat1[MAXOBJ]; // diffuse, ambient, specular, metallic
uniform vec4 uObjMat2[MAXOBJ]; // reflection, transparency, ior, bump
uniform vec3 uObjEmis[MAXOBJ];
uniform int uObjFlags[MAXOBJ]; // bit0: casts shadow
uniform vec4 uObjTex[MAXOBJ]; // layer (-1 none), mode, repeat scale, mix
uniform float uObjRough[MAXOBJ]; // glossy reflection roughness 0..1 (batch 4)
uniform sampler2DArray uTexArray;

uniform vec3 uLightPos[MAXLIGHT];
uniform vec3 uLightCol[MAXLIGHT];

uniform int uWaterIdx;
uniform vec3 uWaterDeepCol; // deep-water colour (batch 6)
uniform vec2 uWaterParams; // x: depth tint strength, y: shore foam amount
uniform int uNumTer;
uniform int uObjTerLayer[MAXOBJ]; // heightmap layer per object, -1 = none
const int MAXTER = ${MAX_TERRAINS};
const int MAXGRAD = ${MAX_GRADIENT_STOPS};
uniform sampler2DArray uTerrainMaps;
uniform int uTerSizeArr[MAXTER];
uniform int uTerGradNArr[MAXTER];
uniform float uTerGradAt[MAXTER*MAXGRAD];
uniform vec3 uTerGradCol[MAXTER*MAXGRAD];
uniform vec3 uTerSlopeCol[MAXTER];

// ---------- noise ----------
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*0.1031); p3 += dot(p3, p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
float hash13(vec3 p3){ p3 = fract(p3*0.1031); p3 += dot(p3, p3.zyx+31.32); return fract((p3.x+p3.y)*p3.z); }
float noise2(vec2 p){
  vec2 i = floor(p), f = fract(p); vec2 u = f*f*(3.0-2.0*f);
  float a = hash12(i), b = hash12(i+vec2(1,0)), c = hash12(i+vec2(0,1)), d = hash12(i+vec2(1,1));
  return mix(mix(a,b,u.x), mix(c,d,u.x), u.y);
}
float fbm2(vec2 p){
  float s = 0.0, a = 0.5;
  for(int i=0;i<5;i++){ s += a*noise2(p); p = p*2.03 + vec2(17.1, 3.7); a *= 0.5; }
  return s;
}
/* Octave-limited fbm, renormalised to fbm2's range so coverage
   thresholds stay put. Cloud shadows/beams use 3+2 octaves at full
   tier and a single octave while interacting (perf guard, batch 7). */
float fbm2n(vec2 p, int octaves){
  float s = 0.0, a = 0.5, norm = 0.0;
  for(int i=0;i<5;i++){
    if(i >= octaves) break;
    s += a*noise2(p); norm += a; p = p*2.03 + vec2(17.1, 3.7); a *= 0.5;
  }
  return s / max(norm, 0.001) * 0.96875;
}
/* Cloud coverage overhead of a world point, projected along the sun
   direction onto a cloud plane at y=3. Drives cloud shadows (darken
   sun light) and god rays (shafts live in the gaps). Pattern scales
   echo the sky decks; exact registration with the sky image is not
   claimed. */
float projectedCloudCoverage(vec3 p){
  if(uCloudCover <= 0.001 && uCloudLayer2 <= 0.001) return 0.0;
  if(uSunDir.y < 0.03) return 0.0;
  float t = (3.0 - p.y) / uSunDir.y;
  if(t < 0.0) return 0.0;
  vec3 q = p + uSunDir * t;
  int oct = uQualityTier == 0 ? 1 : 3;
  float cov = 0.0;
  if(uCloudCover > 0.001){
    vec2 uv = q.xz*0.85 + vec2(4.2, 1.3)
      + vec2(uTime*uCloudSpeed*0.03, uTime*uCloudSpeed*0.011);
    float th = 0.73 - uCloudCover*0.46;
    cov = smoothstep(th, th + 0.18, fbm2n(uv, oct));
  }
  if(uCloudLayer2 > 0.001){
    vec2 uv2 = q.xz*1.55 + vec2(9.7, 5.2)
      + vec2(-uTime*uCloudSpeed*0.017, uTime*uCloudSpeed*0.006);
    float th2 = 0.70 - uCloudLayer2*0.42;
    float cov2 = smoothstep(th2, th2 + 0.14, fbm2n(uv2, uQualityTier == 0 ? 1 : 2)) * 0.9;
    cov = 1.0 - (1.0 - cov) * (1.0 - cov2);
  }
  return clamp(cov, 0.0, 1.0);
}
float cloudShadowFactor(vec3 p){
  if(uCloudShadow <= 0.001) return 1.0;
  return 1.0 - uCloudShadow * pow(projectedCloudCoverage(p), 0.8) * 0.95;
}
float noise3(vec3 p){
  vec3 i = floor(p), f = fract(p); vec3 u = f*f*(3.0-2.0*f);
  float n000 = hash13(i), n100 = hash13(i+vec3(1,0,0)), n010 = hash13(i+vec3(0,1,0)), n110 = hash13(i+vec3(1,1,0));
  float n001 = hash13(i+vec3(0,0,1)), n101 = hash13(i+vec3(1,0,1)), n011 = hash13(i+vec3(0,1,1)), n111 = hash13(i+vec3(1,1,1));
  return mix(mix(mix(n000,n100,u.x), mix(n010,n110,u.x), u.y), mix(mix(n001,n101,u.x), mix(n011,n111,u.x), u.y), u.z);
}
float fbm3(vec3 p){
  float s = 0.0, a = 0.5;
  for(int i=0;i<4;i++){ s += a*noise3(p); p = p*2.02 + vec3(11.3, 5.1, 7.7); a *= 0.5; }
  return s;
}

// ---------- SDF primitives (unit size) ----------
float sdSphere(vec3 p){ return length(p) - 1.0; }
float sdBox(vec3 p, vec3 b){
  vec3 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}
float sdCylinder(vec3 p, float r, float h){
  vec2 d = vec2(length(p.xz) - r, abs(p.y) - h);
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
float sdCappedCone(vec3 p, float h, float r1, float r2){
  vec2 q = vec2(length(p.xz), p.y);
  vec2 k1 = vec2(r2, h);
  vec2 k2 = vec2(r2 - r1, 2.0*h);
  vec2 ca = vec2(q.x - min(q.x, (q.y < 0.0) ? r1 : r2), abs(q.y) - h);
  vec2 cb = q - k1 + k2*clamp(dot(k1-q, k2)/dot(k2,k2), 0.0, 1.0);
  float s = (cb.x < 0.0 && ca.y < 0.0) ? -1.0 : 1.0;
  return s*sqrt(min(dot(ca,ca), dot(cb,cb)));
}
float sdTorus(vec3 p){
  vec2 q = vec2(length(p.xz) - 0.72, p.y);
  return length(q) - 0.35;
}
float sdPyramid(vec3 p, float h){
  float m2 = h*h + 0.25;
  p.xz = abs(p.xz);
  p.xz = (p.z > p.x) ? p.zx : p.xz;
  p.xz -= 0.5;
  vec3 q = vec3(p.z, h*p.y - 0.5*p.x, h*p.x + 0.5*p.y);
  float s = max(-q.x, 0.0);
  float t = clamp((q.y - 0.5*p.z)/(m2 + 0.25), 0.0, 1.0);
  float a = m2*(q.x+s)*(q.x+s) + q.y*q.y;
  float b = m2*(q.x + 0.5*t)*(q.x + 0.5*t) + (q.y - m2*t)*(q.y - m2*t);
  float d2 = min(q.y, -q.x*m2 - q.y*0.5) > 0.0 ? 0.0 : min(a, b);
  return sqrt((d2 + q.z*q.z)/m2) * sign(q.z);
}

float objDist(int i, vec3 p){
  int t = uObjType[i];
  if(t == 0) return sdSphere(p);
  if(t == 1) return sdBox(p, vec3(1.0));
  if(t == 2) return sdCylinder(p, 1.0, 1.0);
  if(t == 3) return sdCappedCone(p, 1.0, 1.0, 0.0);
  if(t == 4) return sdTorus(p);
  if(t == 5) return sdPyramid(p, 1.0) * 0.9;
  if(t == 6){
    float s = 1.0 + 0.26*(fbm3(p*2.2 + float(i)*7.31) - 0.5)*2.0;
    return length(p) - s;
  }
  if(t == 7){
    float trunk = sdCylinder(p - vec3(0.0, -0.55, 0.0), 0.12, 0.45);
    float f1 = sdCappedCone(p - vec3(0.0, 0.12, 0.0), 0.52, 0.62, 0.0);
    float f2 = sdCappedCone(p - vec3(0.0, 0.55, 0.0), 0.42, 0.42, 0.0);
    return min(trunk, min(f1, f2));
  }
  if(t == 8) return sdBox(p, vec3(1.0, 0.02, 1.0));
  if(t == 9) return sdCylinder(p, 1.0, 0.02);
  if(t == 13) return sdBox(p, vec3(1.0, 1.0, 0.02)); // picture: vertical card facing +Z
  return 1e9;
}

float mapSDF(vec3 p, out int hitObj, bool forShadow){
  float d = 1e9;
  hitObj = -1;
  for(int i = 0; i < uNumObj; i++){
    int t = uObjType[i];
    if(t == 10 || t == 11 || t == 12) continue; // light/terrain/water handled separately
    if(forShadow && (uObjFlags[i] & 1) == 0) continue;
    // Bounding-sphere early-out (batch 5): every unit shape fits in
    // length(scale)*1.3, so if even that bound is farther than the
    // current best union distance, objDist cannot change the result.
    // Skips the rock fbm3 / tree cones for most steps. Boolean ops
    // (subtract/intersect) always evaluate: they need the true value.
    if(uObjOp[i] == 0 && d < 1e8){
      float bound = length(p - uObjPos[i]) - length(uObjScale[i]) * 1.3;
      if(bound > d) continue;
    }
    vec3 q = uObjInvRot[i] * (p - uObjPos[i]);
    q /= uObjScale[i];
    float di = objDist(i, q) * min(min(uObjScale[i].x, uObjScale[i].y), uObjScale[i].z);
    int op = uObjOp[i];
    if(op == 0){
      if(di < d){ d = di; hitObj = i; }
    } else if(op == 1){
      d = max(d, -di);
    } else {
      d = max(d, di);
    }
  }
  return d;
}

vec3 calcNormalSDF(vec3 p){
  int dummy;
  const float e = 0.0015;
  vec2 k = vec2(1.0, -1.0);
  return normalize(
    k.xyy * mapSDF(p + k.xyy*e, dummy, false) +
    k.yyx * mapSDF(p + k.yyx*e, dummy, false) +
    k.yxy * mapSDF(p + k.yxy*e, dummy, false) +
    k.xxx * mapSDF(p + k.xxx*e, dummy, false));
}

// ---------- terrain ----------
float terTexel(int layer, int size, ivec2 ij){
  ij = clamp(ij, ivec2(0), ivec2(size - 1));
  vec2 rg = texelFetch(uTerrainMaps, ivec3(ij, layer), 0).rg;
  return (floor(rg.r*255.0 + 0.5)*256.0 + floor(rg.g*255.0 + 0.5)) / 65535.0;
}
float terHeightLocal(int layer, vec2 xz){
  if(layer < 0) return -1.0;
  int size = uTerSizeArr[layer];
  vec2 uv = xz*0.5 + 0.5;
  if(uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return -1.0;
  vec2 px = uv * float(size - 1);
  ivec2 i0 = ivec2(floor(px));
  vec2 f = px - vec2(i0);
  float a = terTexel(layer, size, i0), b = terTexel(layer, size, i0 + ivec2(1, 0));
  float c = terTexel(layer, size, i0 + ivec2(0, 1)), d = terTexel(layer, size, i0 + ivec2(1, 1));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

bool traceTerrain(vec3 ro, vec3 rd, float tmax, int obj, out float tHit){
  tHit = 1e9;
  int layer = uObjTerLayer[obj];
  if(layer < 0) return false;
  mat3 invR = uObjInvRot[obj];
  vec3 sc = uObjScale[obj];
  vec3 lro = invR * (ro - uObjPos[obj]) / sc;
  vec3 lrd = invR * rd / sc;
  if(abs(lrd.y) < 1e-6 && abs(lrd.x) < 1e-6 && abs(lrd.z) < 1e-6) return false;
  vec3 inv = 1.0 / lrd;
  vec3 t0 = (vec3(-1.0, 0.0, -1.0) - lro) * inv;
  vec3 t1 = (vec3(1.0, 1.02, 1.0) - lro) * inv;
  vec3 tsm = min(t0, t1), tbg = max(t0, t1);
  float tn = max(max(tsm.x, tsm.y), max(tsm.z, 0.0));
  float tf = min(min(tbg.x, tbg.y), min(tbg.z, tmax));
  if(tn > tf) return false;
  float t = tn;
  int maxSteps = uQualityTier == 0 ? 48 : 96;
  for(int i = 0; i < 96; i++){
    if(i >= maxSteps) break;
    vec3 p = lro + lrd*t;
    float h = terHeightLocal(layer, p.xz);
    if(h < 0.0) { t += 0.01; if(t > tf) break; continue; }
    float dy = p.y - h;
    if(dy < 0.0015){ tHit = t; return true; }
    t += max(dy*0.45, 0.0035);
    if(t > tf) break;
  }
  return false;
}

vec3 terNormalLocal(int layer, vec2 xz){
  float e = 0.006;
  float hx1 = terHeightLocal(layer, xz + vec2(e, 0.0));
  float hx0 = terHeightLocal(layer, xz - vec2(e, 0.0));
  float hz1 = terHeightLocal(layer, xz + vec2(0.0, e));
  float hz0 = terHeightLocal(layer, xz - vec2(0.0, e));
  if(hx1 < 0.0) hx1 = hx0;
  if(hx0 < 0.0) hx0 = hx1;
  if(hz1 < 0.0) hz1 = hz0;
  if(hz0 < 0.0) hz0 = hz1;
  vec3 n = vec3(hx0 - hx1, 2.0*e, hz0 - hz1);
  return normalize(n);
}

// ---------- sky ----------
vec3 skyColor(vec3 rd){
  float y = rd.y;
  vec3 col = mix(uSkyHorizon, uSkyZenith, pow(clamp(y, 0.0, 1.0), 0.45));
  if(y < 0.0) col = mix(uSkyHorizon, uSkyGround, clamp(-y*4.0, 0.0, 1.0));
  float hz = exp(-abs(y)*7.0);
  col = mix(col, uHazeColor, clamp(uHazeDensity*1.3, 0.0, 1.0)*hz*0.85);
  float sd = max(dot(rd, uSunDir), 0.0);
  col += uSunColor * pow(sd, 90.0) * 0.45;
  col += uSunColor * pow(sd, 12.0) * 0.12;
  float sunAng = acos(clamp(sd, -1.0, 1.0));
  col += uSunColor * smoothstep(uSunSize, uSunSize*0.55, sunAng) * 5.0;
  float md = max(dot(rd, uMoonDir), 0.0);
  float moonAng = acos(clamp(md, -1.0, 1.0));
  col += uMoonColor * smoothstep(uMoonSize, uMoonSize*0.7, moonAng) * 2.2;
  col += uMoonColor * pow(md, 50.0) * 0.12;
  if(uStars > 0.001 && y > -0.05){
    vec3 cell = floor(rd*180.0);
    float h = hash13(cell);
    float s = step(0.9968, h) * (0.35 + 0.65*hash13(cell + 7.1));
    col += vec3(s) * uStars * 2.6 * clamp(y*4.0 + 0.4, 0.0, 1.0);
  }
  if(uCloudCover > 0.001 && y > 0.0){
    vec2 cuv = rd.xz/(y + 0.16)*1.7 + vec2(4.2, 1.3) + vec2(uTime*uCloudSpeed*0.03, uTime*uCloudSpeed*0.011);
    float c = fbm2(cuv);
    float th = 0.80 - uCloudCover*0.46;
    float cov = smoothstep(th, th + 0.22, c);
    vec3 ccol = mix(uCloudColor*0.5, uCloudColor*1.1, smoothstep(0.35, 0.9, c));
    ccol += uSunColor * pow(sd, 6.0) * 0.4;
    col = mix(col, ccol, cov * 0.88 * clamp(y*6.0, 0.0, 1.0));
  }
  if(uCloudLayer2 > 0.001 && y > 0.0){
    // Upper layer (batch 6, chosen over volumetric beams: one extra
    // fbm in skyColor, no ray marching): higher, finer, drifts the
    // other way, tinted toward zenith so it reads as a separate deck.
    // Interaction tier uses single-octave noise instead of fbm2.
    // Batch 7 visibility fix: batch-6 threshold (0.86-cover*0.5) sat
    // beyond almost all of the fbm field at default cover, alpha was
    // 0.55, and the colour was mostly zenith — QA saw no deck at all.
    // Lower threshold, larger features, shaded cloud colour, 0.72 alpha.
    vec2 cuv2 = rd.xz/(y + 0.28)*1.9 + vec2(9.7, 5.2)
      + vec2(-uTime*uCloudSpeed*0.017, uTime*uCloudSpeed*0.006);
    float c2 = uQualityTier == 0 ? noise2(cuv2*1.3) : fbm2(cuv2);
    float th2 = 0.70 - uCloudLayer2*0.42;
    float cov2 = smoothstep(th2, th2 + 0.14, c2);
    vec3 ccol2 = mix(uCloudColor*0.52, uCloudColor*1.05, smoothstep(0.3, 0.9, c2));
    ccol2 = mix(ccol2, uSkyZenith, 0.10);
    ccol2 += uSunColor * pow(sd, 8.0) * 0.3;
    col = mix(col, ccol2, cov2 * 0.8 * clamp(y*3.5, 0.0, 1.0));
  }
  return col;
}

/* Water depth under a surface point (batch 6): highest terrain surface
   below the water plane at this xz, across all terrains (rotation
   ignored, terrains are near-axis-aligned in practice). Returns a
   large depth where no terrain is underneath (open water). */
float terrainBedAt(vec2 xz){
  float bed = -1e5;
  for(int i = 0; i < uNumObj && uNumTer > 0; i++){
    if(uObjType[i] != 11) continue;
    int layer = uObjTerLayer[i];
    if(layer < 0) continue;
    vec3 sc = uObjScale[i];
    vec2 lxz = (xz - uObjPos[i].xz) / max(sc.xz, vec2(0.001));
    if(abs(lxz.x) > 1.0 || abs(lxz.y) > 1.0) continue;
    float h = terHeightLocal(layer, lxz);
    if(h < 0.0) continue;
    bed = max(bed, uObjPos[i].y + h * sc.y);
  }
  return bed;
}
float waterDepthAt(vec2 xz, float waterY){
  float bed = terrainBedAt(xz);
  if(bed < -1e4) return 2.0;
  return waterY - bed;
}

// ---------- scene hit ----------
void sceneHit(vec3 ro, vec3 rd, out float tOut, out int objOut, out int kindOut){
  tOut = 1e9; objOut = -1; kindOut = 0;
  float t = 0.04;
  int oid = -1;
  int maxSteps = uQualityTier == 0 ? 64 : 96;
  for(int i = 0; i < 96; i++){
    if(i >= maxSteps) break;
    vec3 p = ro + rd*t;
    int id;
    float d = mapSDF(p, id, false);
    if(d < 0.0009*t + 0.0005){
      if(id >= 0){ oid = id; tOut = t; }
      break;
    }
    t += d;
    if(t > 32.0) break;
  }
  if(oid >= 0){ objOut = oid; kindOut = 1; }
  for(int i = 0; i < uNumObj && uNumTer > 0; i++){
    if(uObjType[i] != 11) continue;
    float tt;
    if(traceTerrain(ro, rd, tOut, i, tt) && tt < tOut){ tOut = tt; objOut = i; kindOut = 2; }
  }
  if(uWaterIdx >= 0){
    float y = uObjPos[uWaterIdx].y;
    if(abs(rd.y) > 1e-5){
      float tw = (y - ro.y)/rd.y;
      if(tw > 0.002 && tw < tOut){ tOut = tw; objOut = uWaterIdx; kindOut = 3; }
    }
  }
}

float shadowRay(vec3 p, vec3 l, float maxd){
  float res = 1.0, t = 0.03;
  int maxSteps = uQualityTier == 0 ? 12 : 20;
  for(int i = 0; i < 20; i++){
    if(i >= maxSteps) break;
    vec3 q = p + l*t;
    int id;
    float d = mapSDF(q, id, true);
    for(int ti = 0; ti < uNumObj && uNumTer > 0; ti++){
      if(uObjType[ti] != 11) continue;
      mat3 invR = uObjInvRot[ti];
      vec3 sc = uObjScale[ti];
      vec3 lq = invR * (q - uObjPos[ti]) / sc;
      if(lq.x > -1.0 && lq.x < 1.0 && lq.z > -1.0 && lq.z < 1.0){
        float h = terHeightLocal(uObjTerLayer[ti], lq.xz);
        if(h >= 0.0){
          float dy = lq.y - h;
          if(dy < 0.0) return 0.0;
          d = min(d, dy * 0.55 * min(sc.y, min(sc.x, sc.z)));
        }
      }
    }
    if(d < 0.0008){
      if(id >= 0 && uObjMat2[id].y > 0.03){
        res *= 1.0 - uObjMat2[id].y*0.82;
        t += 0.06;
        if(t > maxd) break;
        continue;
      }
      return 0.0;
    }
    res = min(res, 9.0*d/t);
    t += clamp(d, 0.025, 0.4);
    if(t > maxd) break;
  }
  return clamp(res, 0.0, 1.0);
}

vec3 fogMix(vec3 col, vec3 rd, float t){
  float f = 1.0 - exp(-t * (0.012 + uFogDensity*0.16));
  f = clamp(f, 0.0, 0.9);
  vec3 horizontal = normalize(vec3(rd.x, 0.03, rd.z));
  return mix(col, skyColor(horizontal), f);
}

vec3 gradientColor(int layer, float h){
  if(layer < 0 || uTerGradNArr[layer] <= 0) return vec3(0.5);
  int base = layer * MAXGRAD;
  vec3 c = uTerGradCol[base];
  for(int i = 1; i < MAXGRAD; i++){
    if(i >= uTerGradNArr[layer]) break;
    float a0 = uTerGradAt[base + i - 1], a1 = uTerGradAt[base + i];
    float f = smoothstep(a0, max(a1, a0 + 0.0001), h);
    c = mix(c, uTerGradCol[base + i], f);
  }
  return c;
}
vec3 terrainAlbedo(int layer, vec3 lp, vec3 ln){
  float h = clamp(lp.y, 0.0, 1.0);
  vec3 c = gradientColor(layer, h);
  float slope = 1.0 - clamp(ln.y, 0.0, 1.0);
  if(layer >= 0) c = mix(c, uTerSlopeCol[layer], smoothstep(0.32, 0.72, slope));
  float v = 0.82 + 0.36*fbm2(lp.xz*17.0);
  return c * v;
}

/* Image texture for an object. lp = unit local position, ln = local
   normal, lod from hit distance (textureLod: no derivative surprises
   inside branches). Returns linear RGB + alpha. */
vec4 sampleObjectTexture(int obj, vec3 lp, vec3 ln, float lod){
  vec4 tx = uObjTex[obj];
  if(tx.x < -0.5) return vec4(1.0, 1.0, 1.0, 1.0);
  int mode = int(tx.y + 0.5);
  float sc = tx.z;
  vec2 uv;
  if(mode == 4){ // picture card
    uv = vec2(lp.x*0.5 + 0.5, lp.y*0.5 + 0.5);
    if(ln.z < 0.0) uv.x = 1.0 - uv.x;
    return textureLod(uTexArray, vec3(uv, tx.x), lod);
  }
  if(mode == 1){ // box / triplanar blend
    vec3 w = pow(abs(ln), vec3(4.0));
    w /= max(w.x + w.y + w.z, 0.0001);
    vec4 cx = textureLod(uTexArray, vec3((lp.zy*0.5 + 0.5)*sc, tx.x), lod);
    vec4 cy = textureLod(uTexArray, vec3((lp.xz*0.5 + 0.5)*sc, tx.x), lod);
    vec4 cz = textureLod(uTexArray, vec3((lp.xy*0.5 + 0.5)*sc, tx.x), lod);
    return cx*w.x + cy*w.y + cz*w.z;
  }
  if(mode == 2){ // spherical
    vec3 d = normalize(lp + vec3(0.0001));
    uv = vec2(atan(d.z, d.x)/6.2831853 + 0.5, acos(clamp(d.y, -1.0, 1.0))/3.14159265);
  } else if(mode == 3){ // cylindrical
    uv = vec2(atan(lp.z, lp.x)/6.2831853 + 0.5, lp.y*0.5 + 0.5);
  } else { // planar top-down
    uv = lp.xz*0.5 + 0.5;
  }
  return textureLod(uTexArray, vec3(uv*sc, tx.x), lod);
}

// Reflection ray jittered inside a roughness cone (batch 4). Per-pixel +
// per-sample + per-bounce hash, so progressive accumulation converges to
// a glossy blur; roughness 0 returns the exact mirror ray.
vec3 glossyReflect(vec3 rd, vec3 n, float rough, float seed){
  vec3 r = reflect(rd, n);
  float cone = rough*rough*0.45;
  if(cone < 0.0005) return r;
  vec3 t = normalize(abs(n.y) < 0.9 ? cross(n, vec3(0.0, 1.0, 0.0)) : cross(n, vec3(1.0, 0.0, 0.0)));
  vec3 b = cross(n, t);
  float ang = hash12(gl_FragCoord.xy + vec2(float(uSample)*13.7 + seed*7.1, seed*3.3)) * 6.2831853;
  float rad = sqrt(hash12(gl_FragCoord.yx + vec2(seed*5.9, float(uSample)*9.2))) * cone;
  vec3 d = normalize(r + (t*cos(ang) + b*sin(ang)) * tan(rad));
  return dot(d, n) > 0.02 ? d : r;
}

// Ambient sky is view-independent: main() fills these once per pixel
// instead of lightSurface re-running skyColor (cloud fbm) per bounce.
vec3 gSkyAmbTop;
vec3 gSkyAmbBottom;
vec3 lightSurface(vec3 p, vec3 n, vec3 rd, vec3 albedo, vec4 m1, vec4 m2, vec3 emis, float rough){
  float diff = m1.x, amb = m1.y, spec = m1.z, metal = m1.w;
  vec3 col = emis;
  float ndl = max(dot(n, uSunDir), 0.0);
  if(ndl > 0.0 && dot(uSunColor, uSunColor) > 1e-6){
    float sh = shadowRay(p + n*0.012, uSunDir, 14.0) * cloudShadowFactor(p);
    col += albedo * uSunColor * ndl * sh * diff * (1.0 - metal*0.45);
    vec3 hv = normalize(uSunDir - rd);
    col += uSunColor * pow(max(dot(n, hv), 0.0), mix(10.0, 220.0, spec) * mix(1.0, 0.06, rough)) * spec * sh * (0.25 + metal);
  }
  float ndm = max(dot(n, uMoonDir), 0.0);
  if(ndm > 0.0 && uMoonSize > 0.0001 && dot(uMoonColor, uMoonColor) > 1e-6){
    float shm = shadowRay(p + n*0.012, uMoonDir, 14.0);
    col += albedo * uMoonColor * ndm * shm * diff * 0.7;
  }
  for(int i = 0; i < uNumLight; i++){
    vec3 L = uLightPos[i] - p;
    float dl = length(L);
    L /= max(dl, 0.001);
    float att = 1.0/(1.0 + dl*dl*0.9);
    float nl = max(dot(n, L), 0.0);
    if(nl > 0.0){
      float shl = shadowRay(p + n*0.012, L, dl);
      col += albedo * uLightCol[i] * nl * att * diff * shl;
      vec3 hv = normalize(L - rd);
      col += uLightCol[i] * pow(max(dot(n, hv), 0.0), 70.0 * mix(1.0, 0.06, rough)) * spec * att * shl;
    }
  }
  vec3 ambc = mix(gSkyAmbBottom, gSkyAmbTop, n.y*0.5 + 0.5);
  col += albedo * ambc * (0.12 + amb*0.75);
  return col;
}

/* Volumetric light beams / god rays (batch 7, reworked batch 8).
   Batch-7 owner QA: a single saturated vertical pillar through frame
   centre, not fanned shafts. Causes: phase pow(dot,6) too peaked,
   gap = 1-cov*0.88 almost flat because projected coverage was
   sparse, march integral clamped hard at 1.2, no distance falloff.
   Batch 8: broader pow3 phase, contrast gap curve pow(1-cov,1.6),
   denser projected coverage, exponential distance falloff, sun-
   elevation gate (beams are a low-sun effect), soft clamp. JS
   mirrors: beamPhase / beamGap / beamSoftClamp. 12 steps full tier,
   5 interacting; terrain occlusion only (object shadow rays per
   step would blow the interaction budget). */
float volumetricBeams(vec3 ro, vec3 rd, float tmax){
  if(uBeamStrength <= 0.001 || uSunDir.y < -0.02) return 0.0;
  float tEnd = min(tmax, 14.0);
  if(tEnd <= 0.15) return 0.0;
  int steps = uQualityTier == 0 ? 5 : 12;
  float dt = (tEnd - 0.1) / float(steps);
  float jitter = hash12(gl_FragCoord.xy + vec2(float(uSample)*7.31, 3.17));
  float sunDot = max(dot(rd, uSunDir), 0.0);
  float phase = 0.22 + pow(sunDot, 3.0) * 0.85;
  float elevGate = clamp(1.25 - uSunDir.y * 1.7, 0.12, 1.0);
  float mist = 0.3 + 0.7 * clamp(uHazeDensity + uFogDensity*0.5, 0.0, 1.0);
  float shaft = mix(0.3, 1.0, clamp(uCloudCover + uCloudLayer2, 0.0, 1.0));
  float sum = 0.0;
  for(int i = 0; i < 12; i++){
    if(i >= steps) break;
    float t = 0.1 + (float(i) + jitter) * dt;
    vec3 p = ro + rd * t;
    float bed = terrainBedAt(p.xz);
    if(bed > -1e4 && p.y < bed + 0.02) continue;
    float heightFade = exp(-max(p.y, 0.0) * (1.35 - uBeamDensity*0.9));
    float distFade = exp(-t * 0.09);
    float gap = pow(1.0 - projectedCloudCoverage(p), 1.6) * 0.92 + 0.04;
    sum += heightFade * distFade * mist * gap * shaft * dt;
  }
  float densityF = 0.35 + 0.65 * uBeamDensity;
  float raw = uBeamStrength * densityF * phase * elevGate * sum * 0.22;
  return raw / (1.0 + raw * 0.85);
}

// Primary ray + up to two reflection bounces, or refraction through
// transparent objects (enter, march to exit face, refract out, keep tracing).
vec3 tracePath(vec3 ro, vec3 rd0){
  vec3 accum = vec3(0.0);
  vec3 throughput = vec3(1.0);
  float primaryT = -1.0;
  vec3 rd = rd0;
  vec3 primaryRo = ro;
  int maxBounce = uQualityTier == 0 ? 2 : 4;
  for(int bounce = 0; bounce < 4; bounce++){
    if(bounce >= maxBounce) break;
    float t; int obj, kind;
    sceneHit(ro, rd, t, obj, kind);
    if(kind == 0){
      accum += throughput * skyColor(rd);
      break;
    }
    if(bounce == 0) primaryT = t;
    vec3 p = ro + rd*t;
    if(kind == 3){
      vec2 xz = p.xz;
      float e = 0.03;
      float h0 = fbm2(xz*1.6), hx = fbm2((xz + vec2(e, 0.0))*1.6), hz = fbm2((xz + vec2(0.0, e))*1.6);
      vec3 n = normalize(vec3(-(hx - h0)/e*0.11, 1.0, -(hz - h0)/e*0.11));
      float fres = 0.04 + 0.96*pow(1.0 - clamp(dot(-rd, n), 0.0, 1.0), 5.0);
      vec3 wcol = uObjCol[obj];
      if(uObjTex[obj].x > -0.5){
        vec4 wt = sampleObjectTexture(obj, vec3(p.x*0.22, 0.0, p.z*0.22), vec3(0.0, 1.0, 0.0), 1.0);
        wcol = mix(wcol, wt.rgb, uObjTex[obj].w);
      }
      // Depth tint + shore foam (batch 6): shallow water keeps the
      // material colour, deep water absorbs toward uWaterDeepCol
      // (Beer-Lambert-ish, longer path at grazing angles); foam bands
      // where the bed is just under the surface, broken up by noise
      // (smooth band only on the interaction tier).
      float depth = waterDepthAt(p.xz, p.y);
      float path = clamp(depth / max(abs(rd.y), 0.18), 0.0, 3.0);
      float absorb = 1.0 - exp(-path * uWaterParams.x * 2.6);
      vec3 bodyCol = mix(wcol, uWaterDeepCol, absorb);
      float csh = cloudShadowFactor(p);
      vec3 wc = bodyCol * (0.18 + 0.32*max(dot(n, uSunDir), 0.0) * csh);
      vec3 hv = normalize(uSunDir - rd);
      wc += uSunColor * pow(max(dot(n, hv), 0.0), 520.0) * 0.55 * csh;
      // Shore foam (batch 7 tuning; see foamAmount JS mirror): owner
      // Mac QA found batch-6 foam clearly visible on a real GPU, so
      // this widens modestly, breaks the top-down halo with patchier
      // breakup + animated lap stripes, and suppresses reflection
      // where foam sits. Do not maximise — it was already reading.
      float foamAmt = 0.0;
      if(uWaterParams.y > 0.001 && depth > -0.06){
        float width = 0.02 + uWaterParams.y*0.14;
        float band = 1.0 - smoothstep(0.0, width, abs(depth + 0.01));
        float bfield = uQualityTier == 0
          ? noise2(p.xz*9.0 + vec2(uTime*0.05, -uTime*0.03))
          : fbm2(p.xz*9.0 + vec2(uTime*0.05, -uTime*0.03));
        float lap = 0.5 + 0.5*sin(depth*85.0 - uTime*2.2 + bfield*7.0);
        float pattern = clamp(smoothstep(0.28, 0.72, bfield)*0.65 + lap*0.35, 0.0, 1.0);
        foamAmt = clamp(band * pattern * clamp(uWaterParams.y*1.15, 0.0, 1.0), 0.0, 1.0);
        vec3 foamCol = mix(vec3(0.85), uCloudColor, 0.3)
          * (0.5 + 0.55*max(dot(n, uSunDir), 0.0) * csh);
        wc = mix(wc, foamCol, foamAmt);
      }
      float krw = clamp(fres*0.85 + 0.15*uObjMat2[obj].x, 0.0, 1.0);
      krw *= 1.0 - foamAmt*0.55;
      accum += throughput * wc * (1.0 - krw);
      if(bounce + 1 < maxBounce){
        rd = glossyReflect(rd, n, uObjRough[obj], float(bounce) + 11.0);
        ro = p + vec3(0.0, 0.02, 0.0);
        throughput *= krw;
        continue;
      }
      break;
    }
    vec3 n, albedo;
    vec4 m1, m2;
    vec3 emis = vec3(0.0);
    float texAlpha = 1.0;
    float texLod = clamp(log2(max(t, 0.25)*1.6), 0.0, 6.0);
    if(kind == 2){
      vec3 lp = uObjInvRot[obj] * (p - uObjPos[obj]) / uObjScale[obj];
      int layer = uObjTerLayer[obj];
      vec3 ln = terNormalLocal(layer, lp.xz);
      n = normalize(uObjRot[obj] * (ln / uObjScale[obj]));
      albedo = terrainAlbedo(layer, lp, ln);
      if(uObjTex[obj].x > -0.5){
        vec4 tt = sampleObjectTexture(obj, lp, ln, texLod);
        albedo = mix(albedo, tt.rgb, uObjTex[obj].w);
      }
      m1 = uObjMat1[obj]; m2 = uObjMat2[obj];
    } else {
      vec3 lp = uObjInvRot[obj] * (p - uObjPos[obj]) / uObjScale[obj];
      n = calcNormalSDF(p);
      albedo = uObjCol[obj];
      if(uObjType[obj] == 7 && lp.y < -0.05) albedo = mix(albedo, vec3(0.32, 0.2, 0.1), 0.85);
      if(uObjTex[obj].x > -0.5){
        vec3 ln = normalize(uObjInvRot[obj] * n);
        vec4 tt = sampleObjectTexture(obj, lp, ln, texLod);
        albedo = mix(albedo, tt.rgb, uObjTex[obj].w);
        texAlpha = mix(1.0, tt.a, uObjTex[obj].w);
      }
      m1 = uObjMat1[obj]; m2 = uObjMat2[obj]; emis = uObjEmis[obj];
      float bump = m2.w;
      if(bump > 0.001){
        vec3 bp = p*4.0; float e = 0.02; float b0 = fbm3(bp);
        vec3 g = vec3(fbm3(bp + vec3(e,0,0)) - b0, fbm3(bp + vec3(0,e,0)) - b0, fbm3(bp + vec3(0,0,e)) - b0)/e;
        n = normalize(n - g*bump*0.4);
      }
    }
    vec3 direct = lightSurface(p, n, rd, albedo, m1, m2, emis, uObjRough[obj]);
    float trans = max(m2.y, 1.0 - texAlpha);
    if(texAlpha < 0.999 && m2.y < 0.02 && bounce + 1 < maxBounce){
      // alpha cutout (picture object / leaf texture): composite over
      // whatever is behind, no refraction bend, no tint wash.
      if(texAlpha > 0.001) accum += throughput * direct * texAlpha;
      throughput *= 1.0 - texAlpha;
      if(dot(throughput, throughput) < 0.0001) break;
      ro = p + rd*0.012;
      continue;
    }
    if(trans > 0.002 && bounce + 1 < maxBounce){
      float ior = max(m2.z, 1.001);
      vec3 tdir = refract(rd, n, 1.0/ior);
      if(dot(tdir, tdir) < 0.0001) tdir = rd;
      // march inside the object until the SDF says we have exited
      vec3 ip = p + tdir*0.01;
      float travelled = 0.01;
      bool exited = false;
      for(int k = 0; k < 48; k++){
        int dummyId;
        float dd = mapSDF(ip, dummyId, false);
        if(dd > 0.0015){ exited = true; break; }
        float step = clamp(-dd, 0.008, 0.09);
        ip += tdir*step;
        travelled += step;
        if(travelled > 3.0) break;
      }
      if(exited){
        vec3 en = calcNormalSDF(ip);
        vec3 odir = refract(tdir, -en, ior);
        if(dot(odir, odir) < 0.0001) odir = tdir;
        accum += throughput * direct * (1.0 - trans);
        throughput *= trans * mix(vec3(1.0), albedo*1.6, 0.55);
        ro = ip + odir*0.012;
        rd = odir;
        continue;
      }
      vec3 tc = skyColor(tdir) * albedo * 1.2 + albedo*0.12;
      direct = mix(direct, tc, trans);
    }
    accum += throughput * direct;
    float kr = clamp(m2.x + pow(1.0 - clamp(dot(-rd, n), 0.0, 1.0), 5.0)*0.25*(0.4 + m1.w), 0.0, 1.0);
    if(bounce + 1 < maxBounce && kr > 0.01){
      vec3 rdNew = glossyReflect(rd, n, uObjRough[obj], float(bounce));
      ro = p + n*0.015;
      rd = rdNew;
      throughput *= kr * mix(vec3(1.0), albedo, m1.w);
      continue;
    }
    break;
  }
  if(primaryT >= 0.0) accum = fogMix(accum, rd0, primaryT);
  accum += uSunColor * volumetricBeams(primaryRo, rd0, primaryT >= 0.0 ? primaryT : 14.0);
  return accum;
}

// ---------- main ----------
void main(){
  vec2 frag = gl_FragCoord.xy + uRegionOffset + uJitter;
  vec2 uv = (frag - 0.5*uFullRes)/uFullRes.y;
  vec3 ro = uCamPos, rd;
  if(uProjMode == 0){
    rd = normalize(uCamFwd + uCamRight*uv.x*2.0*uTanFov + uCamUp*uv.y*2.0*uTanFov);
    if(uDofAperture > 0.001){
      // thin-lens DOF: jitter origin on the lens disc (per pixel+sample,
      // so progressive accumulation converges), re-aim at focal plane.
      float ang = hash12(gl_FragCoord.xy + vec2(float(uSample)*17.13, float(uSample)*9.71)) * 6.2831853;
      float rad = sqrt(hash12(gl_FragCoord.yx + vec2(float(uSample)*3.71, 1.37))) * uDofAperture * 0.14;
      vec2 lens = vec2(cos(ang), sin(ang)) * rad;
      vec3 focal = ro + rd * uDofFocus;
      ro += uCamRight*lens.x + uCamUp*lens.y;
      rd = normalize(focal - ro);
    }
  } else if(uProjMode == 1){
    float yaw = atan(uCamFwd.x, uCamFwd.z);
    float pitch = asin(clamp(uCamFwd.y, -1.0, 1.0));
    float lon = yaw + (frag.x/uFullRes.x - 0.5)*6.2831853;
    float lat = pitch + (frag.y/uFullRes.y - 0.5)*3.14159265;
    rd = normalize(vec3(cos(lat)*sin(lon), sin(lat), cos(lat)*cos(lon)));
  } else if(uProjMode == 2){
    float theta = length(uv)*2.0*uTanFov;
    float phi = atan(uv.y, uv.x);
    rd = normalize(uCamFwd*cos(theta) + (uCamRight*cos(phi) + uCamUp*sin(phi))*sin(theta));
  } else {
    ro = uCamPos + uCamRight*(uv.x*2.0*uOrthoSize) + uCamUp*(uv.y*2.0*uOrthoSize);
    rd = normalize(uCamFwd);
  }
  gSkyAmbTop = skyColor(vec3(0.0, 1.0, 0.0));
  gSkyAmbBottom = skyColor(vec3(0.0, -1.0, 0.0));
  vec3 col = clamp(tracePath(ro, rd), 0.0, 20.0);
  if(uSample == 0){
    outColor = vec4(col, 1.0);
  } else {
    vec4 prev = texture(uPrev, gl_FragCoord.xy/uRes);
    outColor = mix(prev, vec4(col, 1.0), 1.0/float(uSample + 1));
  }
}
`;

const DISPLAY_FRAG = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uTex;
uniform float uExposure;
void main(){
  vec2 uv = gl_FragCoord.xy / vec2(textureSize(uTex, 0));
  vec3 c = texture(uTex, uv).rgb * uExposure;
  c = c / (1.0 + c);
  c = pow(c, vec3(1.0/2.2));
  outColor = vec4(c, 1.0);
}
`;

function lin(c) { return [Math.pow(c[0], 2.2), Math.pow(c[1], 2.2), Math.pow(c[2], 2.2)]; }
function dirFromAngles(azDeg, elDeg) {
  const az = azDeg * Math.PI / 180, el = elDeg * Math.PI / 180;
  return [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)];
}
function norm(v) { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

function eulerRowMajor(rx, ry, rz) {
  const x = rx * Math.PI / 180, y = ry * Math.PI / 180, z = rz * Math.PI / 180;
  const cx = Math.cos(x), sx = Math.sin(x);
  const cy = Math.cos(y), sy = Math.sin(y);
  const cz = Math.cos(z), sz = Math.sin(z);
  // R = Ry * Rx * Rz
  const Rx = [1, 0, 0, 0, cx, -sx, 0, sx, cx];
  const Ry = [cy, 0, sy, 0, 1, 0, -sy, 0, cy];
  const Rz = [cz, -sz, 0, sz, cz, 0, 0, 0, 1];
  return mul3(Ry, mul3(Rx, Rz));
}
function mul3(a, b) {
  const o = new Array(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    o[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  }
  return o;
}
function transpose3(a) { return [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]]; }
function toColMajor(m) {
  const o = new Float32Array(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[j * 3 + i] = m[i * 3 + j];
  return o;
}
function apply3(m, v) { return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]]; }

export function objectPoint(o, p) {
  const R = eulerRowMajor(o.rot[0], o.rot[1], o.rot[2]);
  const q = apply3(R, [p[0] * o.scale[0], p[1] * o.scale[1], p[2] * o.scale[2]]);
  return [q[0] + o.pos[0], q[1] + o.pos[1], q[2] + o.pos[2]];
}

export function cameraBasis(cam) {
  const lon = cam.lon * Math.PI / 180, lat = cam.lat * Math.PI / 180;
  const t = cam.target;
  const dir = [Math.cos(lat) * Math.sin(lon), Math.sin(lat), Math.cos(lat) * Math.cos(lon)];
  const eye = [t[0] + dir[0] * cam.dist, t[1] + dir[1] * cam.dist, t[2] + dir[2] * cam.dist];
  const fwd = norm([t[0] - eye[0], t[1] - eye[1], t[2] - eye[2]]);
  let right = norm(cross(fwd, [0, 1, 0]));
  let up = cross(right, fwd);
  if (cam.roll) {
    const r = cam.roll * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
    const nr = [right[0] * c + up[0] * s, right[1] * c + up[1] * s, right[2] * c + up[2] * s];
    const nu = [up[0] * c - right[0] * s, up[1] * c - right[1] * s, up[2] * c - right[2] * s];
    right = nr; up = nu;
  }
  return { eye, fwd, right, up, tanFov: Math.tan(cam.fov * Math.PI / 360) };
}

// returns {x,y,w} in pixels for a world point; w<=0 means behind camera
export function projectPoint(basis, p, W, H, aspect) {
  const d = [p[0] - basis.eye[0], p[1] - basis.eye[1], p[2] - basis.eye[2]];
  const z = dot(d, basis.fwd);
  const x = dot(d, basis.right), y = dot(d, basis.up);
  if (z <= 0.02) return { x: 0, y: 0, w: z };
  const nx = x / (z * basis.tanFov * aspect);
  const ny = y / (z * basis.tanFov);
  return { x: (nx * 0.5 + 0.5) * W, y: (0.5 - ny * 0.5) * H, w: z };
}

export class BryceRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    this.gl = gl;
    this.gpuTimer = createGpuTimer(gl); // batch 6: true GPU pass timing
    this.floatOk = !!gl.getExtension('EXT_color_buffer_float');
    this.quad = this._makeQuad();
    this.trace = this._makeProgram(VERT, TRACE_FRAG, 'trace');
    this.disp = this._makeProgram(VERT, DISPLAY_FRAG, 'display');
    this.uniforms = {};
    for (const name of [
      'uRes', 'uFullRes', 'uRegionOffset', 'uJitter', 'uSample', 'uPrev', 'uCamPos', 'uCamRight', 'uCamUp', 'uCamFwd',
      'uTanFov', 'uAspect', 'uOrthoSize', 'uProjMode', 'uDofFocus', 'uDofAperture',
      'uSkyZenith', 'uSkyHorizon', 'uSkyGround', 'uSunDir', 'uSunColor', 'uHazeColor', 'uCloudColor',
      'uMoonDir', 'uMoonColor', 'uSunSize', 'uMoonSize', 'uHazeDensity', 'uFogDensity', 'uCloudCover', 'uCloudSpeed', 'uStars', 'uTime', 'uCloudLayer2',
      'uWaterDeepCol', 'uWaterParams', 'uBeamStrength', 'uBeamDensity', 'uCloudShadow',
      'uNumObj', 'uNumLight', 'uObjType', 'uObjOp', 'uObjPos', 'uObjInvRot', 'uObjRot', 'uObjScale',
      'uObjCol', 'uObjMat1', 'uObjMat2', 'uObjEmis', 'uObjFlags', 'uObjTex', 'uTexArray',
      'uLightPos', 'uLightCol', 'uObjRough', 'uQualityTier', 'uNumTer',
      'uWaterIdx', 'uObjTerLayer', 'uTerrainMaps',
      'uTerSizeArr', 'uTerGradNArr', 'uTerGradAt', 'uTerGradCol', 'uTerSlopeCol',
    ]) {
      this.uniforms[name] = gl.getUniformLocation(this.trace, name) || gl.getUniformLocation(this.trace, name + '[0]');
    }
    this.dispU = {
      uTex: gl.getUniformLocation(this.disp, 'uTex'),
      uExposure: gl.getUniformLocation(this.disp, 'uExposure'),
    };
    // heightmap texture array: MAX_TERRAINS layers, RG8 16-bit heights
    this.terTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.terTex);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RG8, TER_LAYER_SIZE, TER_LAYER_SIZE,
      MAX_TERRAINS, 0, gl.RG, gl.UNSIGNED_BYTE,
      new Uint8Array(TER_LAYER_SIZE * TER_LAYER_SIZE * MAX_TERRAINS * 2));
    // image texture array: MAX_TEXTURES layers of TEX_SIZE^2, sRGB+alpha
    this.texArray = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texArray);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
    {
      const fill = new Uint8Array(TEX_SIZE * TEX_SIZE * MAX_TEXTURES * 4);
      for (let i = 0; i < fill.length; i += 4) {
        fill[i] = 128; fill[i + 1] = 128; fill[i + 2] = 128; fill[i + 3] = 255;
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.SRGB8_ALPHA8, TEX_SIZE, TEX_SIZE,
        MAX_TEXTURES, 0, gl.RGBA, gl.UNSIGNED_BYTE, fill);
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    }
    this._texLayers = new Array(MAX_TEXTURES).fill(null); // {key} per layer
    this.onTexturesChanged = null; // app sets this to re-render after decode
    this._terLayers = new Array(MAX_TERRAINS).fill(null); // {bytes,size} per layer
    this._preview = null;
    this._off = null;
    this._read = null;
    // Reused per-pass packing buffers (batch 5): _setScene runs every
    // sample; allocating ~20 typed arrays per pass was GC churn on the
    // interaction path. Uniform uploads copy the data, so reuse is safe.
    this._pack = {
      types: new Int32Array(MAXOBJ), ops: new Int32Array(MAXOBJ),
      flags: new Int32Array(MAXOBJ), terLayer: new Int32Array(MAXOBJ),
      pos: new Float32Array(MAXOBJ * 3), scale: new Float32Array(MAXOBJ * 3),
      invRot: new Float32Array(MAXOBJ * 9), rot: new Float32Array(MAXOBJ * 9),
      col: new Float32Array(MAXOBJ * 3), emis: new Float32Array(MAXOBJ * 3),
      m1: new Float32Array(MAXOBJ * 4), m2: new Float32Array(MAXOBJ * 4),
      otex: new Float32Array(MAXOBJ * 4), rough: new Float32Array(MAXOBJ),
      lpos: new Float32Array(MAXLIGHT * 3), lcol: new Float32Array(MAXLIGHT * 3),
      terSizes: new Int32Array(MAX_TERRAINS), gradNs: new Int32Array(MAX_TERRAINS),
      gradAt: new Float32Array(MAX_TERRAINS * MAX_GRADIENT_STOPS),
      gradCol: new Float32Array(MAX_TERRAINS * MAX_GRADIENT_STOPS * 3),
      slopeCol: new Float32Array(MAX_TERRAINS * 3),
    };
  }

  _makeQuad() {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return vao;
  }

  _compile(type, src, label) {
    const gl = this.gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      console.error(label + ' shader error:', log);
      throw new Error(label + ' shader: ' + log);
    }
    return sh;
  }

  _makeProgram(vs, fs, label) {
    const gl = this.gl;
    const p = gl.createProgram();
    gl.attachShader(p, this._compile(gl.VERTEX_SHADER, vs, label + ' vs'));
    gl.attachShader(p, this._compile(gl.FRAGMENT_SHADER, fs, label + ' fs'));
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(label + ' link: ' + gl.getProgramInfoLog(p));
    }
    return p;
  }

  _target(w, h) {
    const gl = this.gl;
    const mk = () => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      const internal = this.floatOk ? gl.RGBA16F : gl.RGBA8;
      const type = this.floatOk ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
      gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, gl.RGBA, type, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE && this.floatOk) {
        // Float render targets are not usable here (seen on iOS Safari):
        // fall back to 8-bit accumulation instead of rendering blank.
        this.floatOk = false;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      }
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.warn('incomplete framebuffer');
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { tex, fbo, w, h };
    };
    return { a: mk(), b: mk(), w, h };
  }

  _freeTarget(t) {
    if (!t) return;
    const gl = this.gl;
    for (const k of ['a', 'b']) { gl.deleteTexture(t[k].tex); gl.deleteFramebuffer(t[k].fbo); }
  }

  ensurePreview(w, h) {
    if (this._preview && this._preview.w === w && this._preview.h === h) return;
    this._freeTarget(this._preview);
    this._preview = this._target(w, h);
    this._preview.cur = 0;
  }

  beginOffscreen(w, h, region = null) {
    this._freeTarget(this._off);
    this._off = this._target(w, h);
    this._off.cur = 0;
    this._off.region = region; // {fullW,fullH,offsetX,offsetY} or null
  }

  /* Visible terrains in scene order, capped at the layer count. This
     ordering is the contract _setScene uses for uObjTerLayer. */
  _visibleTerrains(scene) {
    return (scene.objects || [])
      .filter((o) => o.visible !== false && o.type === OBJ.terrain)
      .slice(0, MAX_TERRAINS);
  }
  _terrainMapOf(scene, o) {
    if (o.terrain && o.terrain.bytes) return o.terrain;
    return scene.terrainMap || null; // legacy scenes
  }
  _syncTerrainLayers(scene) {
    const gl = this.gl;
    const terrains = this._visibleTerrains(scene);
    terrains.forEach((o, layer) => {
      const map = this._terrainMapOf(scene, o);
      if (!map || !map.bytes) return;
      const prev = this._terLayers[layer];
      if (prev && prev.bytes === map.bytes && prev.size === map.size) return;
      const size = Math.min(map.size, TER_LAYER_SIZE);
      const padded = new Uint8Array(TER_LAYER_SIZE * TER_LAYER_SIZE * 2);
      if (map.size <= TER_LAYER_SIZE) {
        for (let y = 0; y < map.size; y++) {
          padded.set(map.bytes.subarray(y * map.size * 2, (y + 1) * map.size * 2),
            y * TER_LAYER_SIZE * 2);
        }
      } else {
        // oversized hostile/legacy map: nearest-neighbour downsample
        for (let y = 0; y < TER_LAYER_SIZE; y++) {
          const sy = Math.floor(y * map.size / TER_LAYER_SIZE);
          for (let x = 0; x < TER_LAYER_SIZE; x++) {
            const sx = Math.floor(x * map.size / TER_LAYER_SIZE);
            const si = (sy * map.size + sx) * 2, di = (y * TER_LAYER_SIZE + x) * 2;
            padded[di] = map.bytes[si]; padded[di + 1] = map.bytes[si + 1];
          }
        }
      }
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.terTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer,
        TER_LAYER_SIZE, TER_LAYER_SIZE, 1, gl.RG, gl.UNSIGNED_BYTE, padded);
      this._terLayers[layer] = { bytes: map.bytes, size };
    });
  }

  /* Decode scene.textures (data URLs) into texture-array layers, by index.
     Async: until an image loads its layer stays neutral grey; onload
     notifies the app so the preview re-renders with the real image. */
  _syncTextures(scene) {
    const gl = this.gl;
    const list = (scene.textures || []).slice(0, MAX_TEXTURES);
    list.forEach((tex, layer) => {
      const key = tex.id + ':' + tex.src.length + ':' + tex.src.slice(-24);
      if (this._texLayers[layer]?.key === key) return;
      this._texLayers[layer] = { key, loading: true };
      const img = new Image();
      img.onload = () => {
        try {
          const c = document.createElement('canvas');
          c.width = TEX_SIZE; c.height = TEX_SIZE;
          const ctx = c.getContext('2d');
          ctx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
          ctx.drawImage(img, 0, 0, TEX_SIZE, TEX_SIZE);
          gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texArray);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
          gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, TEX_SIZE, TEX_SIZE, 1,
            gl.RGBA, gl.UNSIGNED_BYTE, c);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
          if (this._texLayers[layer]) this._texLayers[layer].loading = false;
          if (this.onTexturesChanged) this.onTexturesChanged();
        } catch (err) { console.error('texture upload failed', err); }
      };
      img.onerror = () => console.error('texture decode failed', tex.name);
      img.src = tex.src;
    });
  }

  _setScene(scene, target, sampleIndex, jitter, tier = 1) {
    const gl = this.gl, u = this.uniforms, p = this.trace;
    gl.useProgram(p);
    const cam = scene.camera;
    const b = cameraBasis(cam);
    const w = target.w, h = target.h;
    const aspect = w / h;
    gl.uniform2f(u.uRes, w, h);
    gl.uniform2f(u.uFullRes, target.region?.fullW || w, target.region?.fullH || h);
    gl.uniform2f(u.uRegionOffset, target.region?.offsetX || 0, target.region?.offsetY || 0);
    gl.uniform2f(u.uJitter, jitter[0], jitter[1]);
    gl.uniform1i(u.uSample, sampleIndex);
    gl.uniform3f(u.uCamPos, b.eye[0], b.eye[1], b.eye[2]);
    gl.uniform3f(u.uCamRight, b.right[0], b.right[1], b.right[2]);
    gl.uniform3f(u.uCamUp, b.up[0], b.up[1], b.up[2]);
    gl.uniform3f(u.uCamFwd, b.fwd[0], b.fwd[1], b.fwd[2]);
    gl.uniform1f(u.uTanFov, b.tanFov);
    gl.uniform1f(u.uAspect, aspect);
    gl.uniform1f(u.uOrthoSize, b.tanFov * cam.dist);
    gl.uniform1i(u.uProjMode, cam.mode | 0);
    gl.uniform1i(u.uQualityTier, tier ? 1 : 0);
    const dof = dofSettings(cam);
    gl.uniform1f(u.uDofFocus, dof.focus);
    gl.uniform1f(u.uDofAperture, dof.aperture);

    const sky = scene.sky;
    const zen = lin(sky.zenith), hor = lin(sky.horizon), gnd = lin(sky.ground);
    const sunDir = dirFromAngles(sky.sunAz, sky.sunEl);
    const sunFade = Math.min(1, Math.max(0, (sky.sunEl + 6) / 10));
    const sunCol = lin(sky.sunColor).map((c) => c * sky.sunIntensity * sunFade);
    const moonDir = dirFromAngles(sky.moonAz, sky.moonEl);
    const moonCol = lin(sky.moonColor).map((c) => c * (sky.moonOn ? sky.moonIntensity : 0));
    const haze = lin(sky.hazeColor), cloud = lin(sky.cloudColor);
    gl.uniform3fv(u.uSkyZenith, zen);
    gl.uniform3fv(u.uSkyHorizon, hor);
    gl.uniform3fv(u.uSkyGround, gnd);
    gl.uniform3fv(u.uSunDir, sunDir);
    gl.uniform3fv(u.uSunColor, sunCol);
    gl.uniform3fv(u.uMoonDir, moonDir);
    gl.uniform3fv(u.uMoonColor, moonCol);
    gl.uniform3fv(u.uHazeColor, haze);
    gl.uniform3fv(u.uCloudColor, cloud);
    gl.uniform1f(u.uSunSize, sky.sunSize * Math.PI / 180);
    gl.uniform1f(u.uMoonSize, sky.moonOn ? sky.moonSize * Math.PI / 180 : 0.0);
    gl.uniform1f(u.uHazeDensity, sky.hazeDensity);
    gl.uniform1f(u.uFogDensity, sky.fogDensity ?? sky.hazeDensity);
    gl.uniform1f(u.uCloudCover, sky.cloudCover);
    gl.uniform1f(u.uCloudLayer2, Math.max(0, Math.min(1, Number(sky.cloudLayer2) || 0)));
    gl.uniform1f(u.uBeamStrength, Math.max(0, Math.min(1, Number(sky.beamStrength) || 0)));
    gl.uniform1f(u.uBeamDensity, Math.max(0, Math.min(1, Number(sky.beamDensity) || 0)));
    gl.uniform1f(u.uCloudShadow, Math.max(0, Math.min(1, Number(sky.cloudShadow) || 0)));
    gl.uniform1f(u.uCloudSpeed, sky.cloudSpeed || 0);
    gl.uniform1f(u.uTime, (typeof performance !== 'undefined' ? performance.now() : 0) / 1000);
    gl.uniform1f(u.uStars, sky.stars);

    // objects (invisible ones are not packed at all)
    const visible = scene.objects.filter((o) => o.visible !== false);
    const n = Math.min(visible.length, MAXOBJ);
    const pk = this._pack;
    const { types, ops, flags, pos, scale, invRot, rot, col, emis, m1, m2, otex, rough } = pk;
    types.fill(0); ops.fill(0); flags.fill(0); rough.fill(0);
    const texIndex = new Map((scene.textures || []).slice(0, MAX_TEXTURES).map((t, i) => [t.id, i]));
    const { lpos, lcol, terLayer } = pk;
    terLayer.fill(-1);
    let waterIdx = -1, nl = 0, terCount = 0;
    for (let i = 0; i < n; i++) {
      const o = visible[i];
      types[i] = o.type;
      ops[i] = o.op || 0;
      flags[i] = o.castShadow === false ? 0 : 1;
      const P = o.pos, S = o.scale;
      pos.set(P, i * 3);
      scale.set(S, i * 3);
      const R = eulerRowMajor(o.rot[0], o.rot[1], o.rot[2]);
      rot.set(toColMajor(R), i * 9);
      invRot.set(toColMajor(transpose3(R)), i * 9);
      const mat = o.mat;
      const c = lin(mat.color), e = lin(mat.emissive || [0, 0, 0]);
      col.set(c, i * 3);
      emis.set(e.map((v) => v * (mat.emissiveIntensity || 0)), i * 3);
      m1.set([mat.diffuse, mat.ambient, mat.specular, mat.metallic], i * 4);
      m2.set([mat.reflection, mat.transparency, mat.ior, mat.bump], i * 4);
      const layer = mat.texId && texIndex.has(mat.texId) ? texIndex.get(mat.texId) : -1;
      const mode = o.type === OBJ.picture ? TEX_MODE_ID.picture : (TEX_MODE_ID[mat.texMode] ?? 1);
      otex.set([layer, mode, mat.texScale ?? 1, mat.texMix ?? 1], i * 4);
      rough[i] = Math.max(0, Math.min(1, Number(mat.roughness) || 0));
      if (o.type === OBJ.terrain && terCount < MAX_TERRAINS) terLayer[i] = terCount++;
      if (o.type === OBJ.water) waterIdx = i;
      if (o.type === OBJ.light && nl < MAXLIGHT) {
        lpos.set(P, nl * 3);
        const lc = lin(mat.color).map((v) => v * (mat.lightIntensity || 1));
        lcol.set(lc, nl * 3);
        nl++;
      }
    }
    gl.uniform1i(u.uNumObj, n);
    gl.uniform1i(u.uNumLight, nl);
    gl.uniform1iv(u.uObjType, types);
    gl.uniform1iv(u.uObjOp, ops);
    gl.uniform1iv(u.uObjFlags, flags);
    gl.uniform3fv(u.uObjPos, pos);
    gl.uniform3fv(u.uObjScale, scale);
    gl.uniformMatrix3fv(u.uObjInvRot, false, invRot);
    gl.uniformMatrix3fv(u.uObjRot, false, rot);
    gl.uniform3fv(u.uObjCol, col);
    gl.uniform4fv(u.uObjMat1, m1);
    gl.uniform4fv(u.uObjMat2, m2);
    gl.uniform3fv(u.uObjEmis, emis);
    gl.uniform4fv(u.uObjTex, otex);
    gl.uniform1fv(u.uObjRough, rough);
    gl.uniform3fv(u.uLightPos, lpos);
    gl.uniform3fv(u.uLightCol, lcol);
    gl.uniform1iv(u.uObjTerLayer, terLayer);
    gl.uniform1i(u.uWaterIdx, waterIdx);
    {
      const wm = waterIdx >= 0 ? visible[waterIdx].mat : null;
      const deep = lin(wm?.deepColor || [0.02, 0.13, 0.18]);
      gl.uniform3fv(u.uWaterDeepCol, deep);
      gl.uniform2f(u.uWaterParams,
        Math.max(0, Math.min(1, Number(wm?.waterDepth) || 0)),
        Math.max(0, Math.min(1, Number(wm?.foam) || 0)));
    }
    gl.uniform1i(u.uNumTer, terCount);
    const { terSizes, gradNs, gradAt, gradCol, slopeCol } = pk;
    terSizes.fill(1); gradNs.fill(0);
    this._visibleTerrains(scene).forEach((o, layer) => {
      const map = this._terrainMapOf(scene, o);
      terSizes[layer] = map ? Math.min(map.size, TER_LAYER_SIZE) : 1;
      const rawGrad = (o.terrain && o.terrain.gradient) || scene.terrainGradient;
      const grad = (rawGrad && rawGrad.length >= 2)
        ? rawGrad.slice(0, MAX_GRADIENT_STOPS)
        : [{ at: 0, color: scene.terrainColors.low },
           { at: 0.45, color: scene.terrainColors.mid },
           { at: 1, color: scene.terrainColors.high }];
      gradNs[layer] = grad.length;
      grad.forEach((st, i) => {
        gradAt[layer * MAX_GRADIENT_STOPS + i] = st.at;
        gradCol.set(lin(st.color), (layer * MAX_GRADIENT_STOPS + i) * 3);
      });
      const mid = grad[Math.floor(grad.length / 2)]?.color || scene.terrainColors.mid;
      const midCol = lin(mid);
      slopeCol.set(midCol.map((v, i) => v * 0.35 + [0.20, 0.17, 0.15][i] * 0.65), layer * 3);
    });
    gl.uniform1iv(u.uTerSizeArr, terSizes);
    gl.uniform1iv(u.uTerGradNArr, gradNs);
    gl.uniform1fv(u.uTerGradAt, gradAt);
    gl.uniform3fv(u.uTerGradCol, gradCol);
    gl.uniform3fv(u.uTerSlopeCol, slopeCol);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.terTex);
    gl.uniform1i(u.uTerrainMaps, 0);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texArray);
    gl.uniform1i(u.uTexArray, 2);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(this.quad);
  }

  _drawSample(scene, target, sampleIndex, jitter, tier = 1) {
    const gl = this.gl;
    this._exposure = scene.exposure ?? 1.3;
    const prevIdx = sampleIndex === 0 ? 0 : (target.cur % 2);
    const outIdx = sampleIndex === 0 ? 0 : ((target.cur + 1) % 2);
    const prev = target[outIdx === 0 ? 'b' : 'a'];
    const out = target[outIdx === 0 ? 'a' : 'b'];
    this._setScene(scene, target, sampleIndex, jitter, tier);
    // uPrev must never point at the texture we are about to draw into:
    // WebGL rejects the draw as a feedback loop even when the branch is skipped.
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, prev.tex);
    gl.uniform1i(this.uniforms.uPrev, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
    gl.viewport(0, 0, target.w, target.h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    target.cur = outIdx;
    return out;
  }

  _present(tex, w, h) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.readFbo || null);
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.disp);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(this.dispU.uTex, 0);
    gl.uniform1f(this.dispU.uExposure, this._exposure ?? 1.3);
    gl.bindVertexArray(this.quad);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /* Finished GPU pass times (ms) since last poll; [] when the timer
     extension is unavailable (caller falls back to sync samples). */
  pollPassTimes() { return this.gpuTimer.poll(); }
  get timingSource() { return this.gpuTimer.source; }

  previewSample(scene, sampleIndex, jitter = [0, 0], tier = 1, opts = {}) {
    const gl = this.gl;
    const w = this.canvas.width, h = this.canvas.height;
    this.ensurePreview(w, h);
    this._syncTerrainLayers(scene);
    this._syncTextures(scene);
    const t = this._preview;
    // Sync fallback (no timer extension): drain the queue, then time
    // this one pass with finish(). Caller asks rarely (first passes +
    // every ~60) so the stall never lands on the drag path per-frame.
    const syncTime = !!opts.syncTime && this.gpuTimer.source !== 'gpu';
    let t0 = 0;
    if (syncTime) { gl.finish(); t0 = performance.now(); }
    else this.gpuTimer.begin();
    const out = this._drawSample(scene, t, sampleIndex, jitter, tier);
    this._present(out.tex, w, h);
    if (syncTime) {
      gl.finish();
      gl.bindVertexArray(null);
      return performance.now() - t0;
    }
    this.gpuTimer.end();
    gl.bindVertexArray(null);
    return null;
  }

  offscreenSample(scene, sampleIndex, jitter = [0, 0]) {
    const gl = this.gl;
    if (!this._off) throw new Error('beginOffscreen first');
    this._syncTerrainLayers(scene);
    this._syncTextures(scene);
    this._drawSample(scene, this._off, sampleIndex, jitter);
    gl.bindVertexArray(null);
  }

  readOffscreen() {
    const gl = this.gl;
    const t = this._off;
    if (!this._read || this._read.w !== t.w || this._read.h !== t.h) {
      if (this._read) { gl.deleteTexture(this._read.tex); gl.deleteFramebuffer(this._read.fbo); }
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, t.w, t.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      this._read = { tex, fbo, w: t.w, h: t.h };
    }
    const cur = t[t.cur === 0 ? 'a' : 'b'];
    this.readFbo = this._read.fbo;
    this._present(cur.tex, t.w, t.h);
    this.readFbo = null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this._read.fbo);
    const raw = new Uint8Array(t.w * t.h * 4);
    gl.readPixels(0, 0, t.w, t.h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const flipped = new Uint8ClampedArray(t.w * t.h * 4);
    const row = t.w * 4;
    for (let y = 0; y < t.h; y++) {
      flipped.set(raw.subarray((t.h - 1 - y) * row, (t.h - y) * row), y * row);
    }
    return { width: t.w, height: t.h, data: flipped };
  }

  renderNow(scene, outCanvas, w, h, samples, jitterFn) {
    // synchronous helper used by tests / small previews
    this.beginOffscreen(w, h);
    for (let i = 0; i < samples; i++) this.offscreenSample(scene, i, jitterFn ? jitterFn(i) : haltonJitter(i));
    const img = this.readOffscreen();
    outCanvas.width = w; outCanvas.height = h;
    const ctx = outCanvas.getContext('2d');
    ctx.putImageData(new ImageData(img.data, w, h), 0, 0);
    return outCanvas;
  }
}

export function haltonJitter(i) {
  function h(index, base) {
    let f = 1, r = 0, n = index + 1;
    while (n > 0) { f /= base; r += f * (n % base); n = Math.floor(n / base); }
    return r;
  }
  // rotate a per-pixel offset by sample; simple low-discrepancy jitter
  return [h(i, 2) - 0.5, h(i, 3) - 0.5];
}

/* Picking rays + overlay projection for every camera mode. These mirror
   the fragment shader's ray generation exactly, so panoramic / fisheye /
   orthographic picking lines up with what is on screen. */
export function rayFromCamera(cam, px, py, W, H) {
  const b = cameraBasis(cam);
  const mode = cam.mode | 0;
  if (mode === 1) { // panoramic (equirectangular)
    const yaw = Math.atan2(b.fwd[0], b.fwd[2]);
    const pitch = Math.asin(Math.max(-1, Math.min(1, b.fwd[1])));
    const lon = yaw + (px / W - 0.5) * Math.PI * 2;
    const lat = pitch + ((H - py) / H - 0.5) * Math.PI;
    const rd = norm([Math.cos(lat) * Math.sin(lon), Math.sin(lat), Math.cos(lat) * Math.cos(lon)]);
    return { ro: b.eye, rd };
  }
  const uvx = (px - W / 2) / H;
  const uvy = (H / 2 - py) / H;
  if (mode === 2) { // fisheye
    const theta = Math.hypot(uvx, uvy) * 2 * b.tanFov;
    const phi = Math.atan2(uvy, uvx);
    const rd = norm([0, 1, 2].map((i) =>
      b.fwd[i] * Math.cos(theta) +
      (b.right[i] * Math.cos(phi) + b.up[i] * Math.sin(phi)) * Math.sin(theta)));
    return { ro: b.eye, rd };
  }
  if (mode === 3) { // orthographic
    const ortho = b.tanFov * cam.dist;
    const ro = [0, 1, 2].map((i) => b.eye[i] + b.right[i] * uvx * 2 * ortho + b.up[i] * uvy * 2 * ortho);
    return { ro, rd: norm(b.fwd) };
  }
  const rd = norm([0, 1, 2].map((i) =>
    b.fwd[i] + b.right[i] * uvx * 2 * b.tanFov + b.up[i] * uvy * 2 * b.tanFov));
  return { ro: b.eye, rd };
}

export function projectPointMode(cam, p, W, H) {
  const b = cameraBasis(cam);
  const mode = cam.mode | 0;
  const d = [p[0] - b.eye[0], p[1] - b.eye[1], p[2] - b.eye[2]];
  const dist = Math.hypot(d[0], d[1], d[2]);
  if (mode === 1) {
    const yaw = Math.atan2(b.fwd[0], b.fwd[2]);
    const pitch = Math.asin(Math.max(-1, Math.min(1, b.fwd[1])));
    let lon = Math.atan2(d[0], d[2]) - yaw;
    while (lon > Math.PI) lon -= Math.PI * 2;
    while (lon < -Math.PI) lon += Math.PI * 2;
    const lat = Math.asin(Math.max(-1, Math.min(1, d[1] / (dist || 1)))) - pitch;
    return { x: (lon / (Math.PI * 2) + 0.5) * W, y: H - (lat / Math.PI + 0.5) * H, w: dist };
  }
  const z = dot(d, b.fwd), x = dot(d, b.right), y = dot(d, b.up);
  if (mode === 2) {
    if (dist < 1e-6) return { x: 0, y: 0, w: 0 };
    const theta = Math.acos(Math.max(-1, Math.min(1, z / dist)));
    const r = (theta / (2 * b.tanFov)) * H;
    const phi = Math.atan2(y, x);
    return { x: W / 2 + Math.cos(phi) * r, y: H / 2 - Math.sin(phi) * r, w: z };
  }
  if (mode === 3) {
    const ortho = b.tanFov * cam.dist;
    return { x: W / 2 + (x / (2 * ortho)) * H, y: H / 2 - (y / (2 * ortho)) * H, w: z };
  }
  return projectPoint(b, p, W, H, W / H);
}
