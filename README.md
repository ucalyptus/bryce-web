# Bryce 3D — Web

A browser recreation of MetaCreations Bryce 3D (1997): terrains, sky, materials and a progressive WebGL 2 raytracer. No build step. Static files only.

Live: https://bryce.ucalyptus.me

## What works

- **Create**: sphere, cube, cylinder, cone, torus, pyramid, plane, disc, rock, tree, light, terrain, water.
- **Edit**: object list, position / rotation / scale, rename, duplicate, delete, drop to ground, boolean union / subtract / intersect.
- **Terrain Editor**: six generators (mountains, island, canyon, dunes, hills, plateau), octaves, seed, paintbrush, blur, sharpen, erode, invert, noise, terraces, image import as heightmap.
- **Sky & Fog**: 12 preset skies, sun azimuth / elevation / size / brightness, moon, cloud cover, haze, stars, and sky colors.
- **Materials**: 14 presets, live diffuse / ambient / specular / metallic / reflection / transparency / IOR / bump / emissive controls, altitude colors for terrains.
- **Camera**: perspective, panoramic (equirectangular), fisheye, orthographic, field of view, roll, orbit / pan / zoom.
- **Display**: raytraced bitmap preview, wireframe, wireframe over bitmap, ground grid, object wireframes, selection box, navigator.
- **Render**: progressive raytracing with soft shadows, one reflection bounce, transparency, height fog, point lights; Render to Disk at any size; PNG download.
- **Animation**: timeline with keyframes for camera and selected object transforms, playback, WebM recording.
- **Files**: save / load `.br3.json`, document size, undo, save image.

## Not included

This is an independent recreation. It contains no code or assets from the original product, and it does not read binary `.br3` files. Missing from the 1997 feature set: true refraction through scene geometry, picture objects, lattices, metaballs, Boolean group hierarchies, depth of field, motion paths, and `.br3` compatibility.

## Run

```bash
python3 -m http.server 8899
# open http://127.0.0.1:8899/
```

Needs a browser with WebGL 2. On software rasterizers the preview drops to low resolution automatically.

## Test

```bash
node --test tests/
```

## Controls

- Drag: orbit camera. Shift-drag or right-drag: pan. Wheel: zoom.
- Drag object: move on ground plane. Alt-drag: vertical.
- Ctrl+1…5: switch palettes. Ctrl+R: render. Ctrl+E: terrain editor. Ctrl+Z: undo. Ctrl+S: save. Ctrl+D: duplicate. Esc: cycle display modes. Delete: delete selected.
