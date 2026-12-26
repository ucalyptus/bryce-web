# Bryce 3D — Web

A browser recreation of MetaCreations Bryce 3D (1997): terrains, sky, materials and a progressive WebGL 2 raytracer. No build step. Static files only.

Live: https://bryce.ucalyptus.me

> **Scene files:** scenes save/load as **`.br3.json`** (JSON). Binary `.br3` files from the 1997 software cannot be opened or saved.

## What works

- **Demo scenes**: Island, Chrome Torus Ocean, Fractal Island Sunset, Alien Canyon, Mars Dunes, Psychedelic Plateau — plus 🎲 Surprise Me (re-seeded composition). In the Create palette and File menu.
- **Create**: sphere, cube, cylinder, cone, torus, pyramid, plane, disc, rock, tree, light, terrain, water, **picture object** (upload an image; its alpha channel composites over the scene). Renderer limits are enforced with warnings: **32 objects / 4 point lights / 8 image textures / 4 terrains** max. Each terrain has its own heightmap and elevation gradient; the Terrain Editor and gradient editor act on the selected terrain.
- **Edit**: object list, position / rotation / scale, rename, duplicate, delete, drop to ground, boolean union / subtract / intersect, visible + casts-shadow toggles, snap-to-grid, arrow-key nudge, F to frame. Undo/redo (50 steps) covers structural edits, slider/color gestures, and camera drags.
- **Terrain Editor**: six generators (mountains, island, canyon, dunes, hills, plateau), octaves, seed, paintbrush with flow + hardness, blur, sharpen, erode, invert, noise, terraces, image import as heightmap, heightmap PNG export, **resolution choice (64–256)** and **16-bit heights** (no 8-bit banding; legacy 8-bit scene files still load).
- **Sky & Fog**: 12 preset skies (varied sun azimuths), sun/moon azimuth + elevation + size + brightness + colors, Aim Sun into View, cloud cover + drift + **upper cloud layer**, **volumetric light beams (god rays through cloud gaps; strength + density)**, **cloud shadows** projected onto terrain/water, separate haze (sky) and fog (distance), stars, sky colors, sky export/import as JSON. Beams/cloud shadows use fewer steps/octaves while dragging and full quality on release/final render.
- **Materials**: 20 presets (16 in the library grid + Terrain/Water/Light/Picture), live diffuse / ambient / specular / metallic / reflection / **reflection blur (glossy roughness, 0 = mirror; progressive, higher Quality = smoother)** / transparency / IOR / bump / emissive controls, copy/paste material. **Image textures**: upload (downscaled to 512px, embedded in the scene file), planar / box (triplanar) / spherical / cylindrical mapping, repeat + mix controls, alpha cutout compositing. Terrain colour is an **elevation gradient editor** (up to 8 stops, presets). Glass refracts the scene behind it and casts a translucent shadow. **Water** has depth tint (shallow colour absorbing to a deep colour) and animated shore foam banding where terrain sits just under the surface (Materials palette with Water selected).
- **Camera**: perspective, panoramic (equirectangular), fisheye, orthographic — picking and wireframe overlay match the projection in every mode. FOV, roll, orbit / pan / zoom, pinch zoom + two-finger pan on touch, **saved camera views** (up to 8, in Control), **depth of field** (focus distance + aperture, perspective only; progressive, so use higher sample counts for smooth blur). Dragging orbits; click an object to select it, drag the selected object to move it, Alt-drag moves any object vertically. Preview progressively refines to the Quality setting after every move.
- **Display**: raytraced bitmap preview (**Auto adaptive resolution by default**: measures real GPU pass time (timer queries where available, occasional sync sample otherwise), calibrates on first load, shrinks internal resolution below Normal when passes are slow (30 fps target on phones), drops further + caps samples while dragging/scrubbing, refines back to Quality on release, and probes resolution back up at idle when GPU headroom allows; Fast/Normal/Sharp manual overrides), **perf meter** in the status bar (GPU ms/pass with timing source, internal resolution, fps estimate, spp/s; toggle in Control), wireframe, wireframe over bitmap (Esc cycles, also in Render menu + Control palette; Render always returns to Bitmap), ground grid, object wireframes, selection box, navigator, exposure control.
- **Render**: progressive raytracing with soft shadows (sun, moon, and point lights), **two reflection bounces**, real refraction through transparent objects, height fog; Render honours the Quality setting; Render to Disk at any size as PNG/JPEG/WebP, with an optional **render region** (percentage rectangle of the full frame, same framing, fewer pixels; rectangle shown live in the viewport while enabled).
- **Animation**: timeline keyframes capture camera, **full sky** (colours, preset name, sun/moon, clouds, haze, fog, stars), selected object transform and **material** (colour, diffusion, transparency, reflection, roughness) — terrain, water and lights included; per-key list in Control (click a frame to jump, × deletes that key); linear or smooth easing, playback (Space), WebM recording, **frame-accurate PNG sequence export** (zipped).
- **Files**: save / load `.br3.json` (embedded textures included), **autosave** in the browser (restored on reload; previous autosave kept for 10-minute rotation, File → Restore Previous Autosave; **Snapshot Scene / Restore Snapshot** slot for QA-safe checkpoints; warns once if storage quota is exceeded), **share links** (scene gzipped into the URL hash; warns when embedded textures make the URL very long), drag-and-drop scenes or images (picture object / texture / heightmap choice), unsaved-changes warning before replacing a scene (in-app dialog; camera-only moves don't trigger it), document size, save image.
- **Mobile**: portrait layout, stage on top, palette below, bottom icon bar (palettes + Render), touch orbit/pinch/pan.
- **Accessibility**: focusable viewport with keyboard camera (A/D/W/S orbit, Q/E zoom), ARIA tabs/menus/status, visible focus outlines.

## Not included

This is an independent recreation. It contains no code or assets from the original product, and it does not read binary `.br3` files. Missing from the 1997 feature set: lattices, metaballs, Boolean group hierarchies, motion paths, Deep Texture Editor, and `.br3` compatibility.

## Run

```bash
python3 -m http.server 8899
# open http://127.0.0.1:8899/
```

Needs a browser with WebGL 2. On software rasterizers the preview drops to low resolution automatically. If interaction still feels slow, Control → Preview shows the measured ms/pass; Fast (½ res) is the manual override.

## Test

```bash
npm test
# or: node --test tests/scene.test.mjs tests/batch1.test.mjs tests/batch2.test.mjs tests/batch3.test.mjs tests/batch4.test.mjs tests/batch5.test.mjs tests/batch6.test.mjs tests/batch7.test.mjs
```

## Controls

- Drag: orbit camera (terrain/water don't block orbiting). Shift-drag or right-drag: pan. Wheel / pinch: zoom. Two-finger drag: pan.
- Drag selected object: move on ground plane. Alt-drag any object: vertical. Dragging an unselected object orbits (click selects it).
- A/D/W/S: orbit camera. Q/E: zoom. Ctrl+1…5: switch palettes. Ctrl+R: render. Ctrl+E: terrain editor. Ctrl+Z / Ctrl+Shift+Z: undo / redo. Ctrl+S: save scene. Ctrl+O: open scene. Ctrl+D: duplicate. Space: play/pause. F: frame selected. Arrow keys: nudge selected (Shift = up/down). Esc: cycle display modes. Delete: delete selected. ?: shortcuts dialog.

## Deployment / caching

The menu bar shows the build label (currently **Batch 8**); if it does not, the browser is serving a cached older build. `index.html` references versioned assets (`style.css?v=8`, `js/app.js?v=8`, and `?v=8` module imports — bump the version each deploy), and `_headers` (Cloudflare Pages) sets `no-cache` for HTML and `max-age=0, must-revalidate` for JS/CSS so deploys reach phones without a hard refresh.
