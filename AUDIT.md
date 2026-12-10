# MapDrive — Step 0 Audit (no code changes)

Date: 2026-12-09 · Scope: whole codebase as-is · Status: **awaiting your OK on renderer direction before Phase 1**

## 1. Current stack

| Layer | Implementation |
|---|---|
| App shell | Vite 8 + TypeScript 7 (strict), `pnpm` (12.28.0), single page `index.html` + `src/main.ts` (~1150 lines, everything wired in one module) |
| Map | MapLibre GL JS **6.21** (`maplibregl.setWorkerUrl()` workaround for v6 worker split), style = OpenFreeMap **Liberty** (OpenMapTiles vector tiles, source maxzoom 14), plus a runtime-added **Esri World Imagery** raster source (`maxzoom: 19`) inserted under the vector layers |
| 3D cars | Three.js **0.187** as a MapLibre **custom layer** — GLB cars rendered into the map's own WebGL canvas; RoomEnvironment PMREM for reflections, ACES tone mapping |
| Car assets | 3 realistic GLBs (vinish.dev, CC BY 4.0) in `public/models/`, ~100–140k triangles each, separate wheel/steering nodes, `Paint_*` materials; Poly Haven `asphalt_01` CC0 texture in `public/textures/` used as road line-pattern |
| Data APIs | Photon (Komoot) place search → Nominatim fallback; Nominatim reverse geocode for the place chip; Esri tiles; OpenFreeMap tiles. No backend, no keys |
| Physics | Hand-written arcade model in `main.ts` (`stepPhysics`, 120 Hz fixed-step accumulator): longitudinal accel/brake/reverse with taper, speed-sensitive yaw, handbrake decel + extra yaw. **No physics library, no weight transfer, no body roll/pitch** |
| Collision / road lock | Custom geometric checks in `main.ts`: building/water footprint point-in-polygon via rendered-feature queries, road proximity via cached OSM centreline segments (`querySourceFeatures`, rebuilt ≤ every 2 s / 150 m), axis-separated wall sliding, speed zeroed on full block |
| Camera | MapLibre's own camera driven every frame via `jumpTo` (centre = car + lookahead, bearing smoothed to heading, pitch/zoom by mode: GTA chase 70°/z21.3, low 78°/z21.7, top 0°/z19.6) |
| Input | Keyboard (WASD/arrows/space) + `bindHold` touch buttons → shared `InputState`. No gamepad |
| Audio | WebAudio synth engine (2 oscillators + lowpass, pitch from speed) + filtered-noise skid. No files, no RPM model |
| HUD | DOM/CSS: search bar, emoji toolbar, preset-city chips, speedometer, place chip, garage/help/credits modals, touch pedals. No minimap (the main map *is* the map), no street name, no FPS meter |
| Quality/perf | No quality settings. Pixel ratio = whatever MapLibre sets. Adaptive nothing. Buildings ghosted (opacity 0.38) in driving modes. Dev-only: `?demo=1` auto-drive, `window.__mapDrive` debug bridge, `scripts/probe*.mjs` + `screenshot.mjs` (playwright-core + system Edge) |

Files: `src/main.ts` (map, physics, camera, collision, travel, HUD wiring),
`src/carLayer.ts` (Three custom layer), `src/config.ts`, `src/geo.ts` (Mercator metres),
`src/input.ts`, `src/audio.ts`, `src/search.ts`, `src/style.css`, `index.html`.

## 2. How the world currently works

- **Map/ground:** Liberty vector layers on the bottom, Esri satellite raster inserted above the
  background but under everything else; `ne2_shaded` and `road_area_pattern` hidden.
- **Roads:** Liberty `road_*`/`bridge_*` line layers repainted as asphalt (Poly Haven texture
  `line-pattern`, widths from a zoom-interpolate expression based on assumed metres per class),
  centre-dash clone layers on top, casings hidden, shaders hidden.
- **Buildings:** Liberty `building-3d` fill-extrusions, colour from `render_colour`, opacity
  0.96 in top view / 0.38 (ghost) in driving views. Heights are whatever OpenMapTiles computed
  from OSM `height`/`building:levels` — we never touch them.
- **Car:** GLB in a Three.js scene living inside MapLibre's canvas. Transform hacks that already
  cost us three fixes: (a) Mercator frame is mirrored vs Three.js → model mirror-X + DoubleSide
  materials or exterior faces get culled; (b) float32 vertex quantization at zoom 20+ →
  Mercator translation folded into the projection matrix in JS float64, camera parked at the car;
  (c) wheels roll/steer from physics state, steering wheel node approximated.
- **Camera:** MapLibre camera only. `jumpTo` every frame with smoothed bearing/pitch/zoom;
  user drag breaks follow (`Follow car` button resumes). No collision, no lag spring beyond
  exponential damping, FOV fixed by MapLibre.
- **Travel:** search/preset/geolocation → `flyTo`, then snap car to nearest road segment
  (excluding transit/paths) and align heading. Position/car/paint/camera/road-lock persist in
  `localStorage` + URL hash.

## 3. Root causes of the reported defects

### Huge brown walls around the road
- Chase camera sits ~10–20 m above ground, tens of metres behind the car (pitch 70–78° at
  zoom 21+). Nearest building extrusions — often 15–40 m tall from tile-computed
  `render_height` (OSM `height`/`building:levels` frequently missing → schema estimates) —
  fill the frame edges. One flat `render_colour` per building, lit flat by MapLibre → slabs.
- Ghost opacity (0.38) makes them look like translucent grey-brown walls rather than buildings.
- No facade/roof distinction, no windows: shape + flat colour only.

### Blurry stretched ground
- Satellite source is capped at **z19 native tiles** but driving zoom is **20.4–21.3** →
  2–4× overzoom magnification. At pitch 70–78° the ground is also heavily foreshortened,
  stretching texels along the view direction. (Attempting z22 requests earlier produced grey
  “Map data not available” tiles — Esri simply has no tiles there in most areas.)
- Vector ground under it is z14-native geometry overzoomed.

### Kinked flat road
- Roads are MapLibre **line layers over z14 tile centrelines**: nodes every ~20–50 m,
  simplified per tile, clipped at tile borders. At zoom 21 each segment is hundreds of pixels —
  every node angle is visible as a kink; miter joins spike; the asphalt pattern repeats per
  segment with visible discontinuities at joins.
- Intersections are just overlapping ribbons in draw order — no junction geometry, no curbs,
  no sidewalks; lane dashes are a centreline clone, not lanes.

### Floating-looking car
- Only grounding is a radial-gradient **blob shadow plane** (single fake shadow, no directional
  shadow, no contact darkening at wheels, no AO). The blob extends beyond the body silhouette
  and sits ~3 cm above the road ribbon — reads as a grey mat under a hovering car.
- No body roll/pitch/suspension, wheels don't load/unload; car is perfectly rigid on a flat
  plane, which sells the float at close zoom.

### Zoom buttons overlapping the location chip
- `new maplibregl.NavigationControl` is added at `'bottom-left'` (`main.ts:130`) and
  `#placeChip` is CSS-positioned `left: .7rem; bottom: .9rem` — same corner, same pixels.
  The attribution sits bottom-right next to the speedometer (minor).

### (Also found) Camera inside buildings
- MapLibre camera has no collision; at street-level pitch it passes through extrusions behind
  the car (Manhattan/Algiers screenshots). Ghost opacity mitigates blindness, not geometry.

## 4. Renderer decision: keep MapLibre custom layer, or move the 3D world to Three.js?

**Recommendation: move the 3D world to a standalone Three.js renderer (GAME mode), keep
MapLibre only as the minimap + OSM tile-data source during the transition.**

Why the current path is capped (evidence from this codebase, not theory):
- Three separate hacks were needed just to make one car render correctly in MapLibre's frame
  (winding mirror + DoubleSide, float32 projection folding, worker registration). Every future
  feature (shadows, fog, headlights, traffic, camera collision) fights the same constraints.
- Buildings/roads/labels are whatever the *style* draws: heights, colours, extrusions and
  kinks are not ours to fix from a custom layer. Phase 1 (correct heights, splines, curbs,
  sidewalks, no POI) is essentially impossible inside the style system.
- Camera is MapLibre's: no follow-lag spring, no FOV-by-speed, no hood/cockpit cameras, no
  collision pull-in — all Phase 2 requirements.
- No shadow maps, no instancing control, no LOD/chunk streaming, no per-building materials.

What Three.js world buys us:
- Own camera (lag/spring, FOV, hood/cockpit, collision raycast), shadows, fog, sky/sun,
  day/night, headlights — all standard.
- Chunked world-building from OSM: road splines with real widths/lanes/markings/curbs/
  sidewalks/intersections, buildings as instanced meshes with procedural facade textures and
  height = `height` tag else `building:levels × 3.1 m` clamped, sensible fallback by type;
  trees/lamps/signals instanced from OSM nodes. LOD + quality tiers for the FPS targets.
- Physics (Rapier) and traffic sync to the same scene graph; PHOTO mode later becomes a
  content swap (3DTilesRendererJS + Google tiles) under the same camera/physics — which is
  exactly your Phase 5 architecture.
- MapLibre remains for the rotating minimap (or a 2D-canvas minimap drawn from cached road
  chunks — cheaper than a second GL context; decide in Phase 4) and for search/fly-to.

Costs/risks to accept:
- Chunk data source: v1 can reuse the already-loaded MapLibre vector tiles via
  `querySourceFeatures` (roads/buildings/trees/lamps as geometry, no new API, attribution
  unchanged); if tile coverage proves insufficient at driving zoom, move to Overpass fetch
  per chunk (rate limits: public instance etiquette/cache, or self-host later). Decision
  point inside Phase 1, reported at the gate.
- One-time rewrite of the car layer into a scene module; car assets/physics state carry over.
  MapLibre main view goes away in GAME mode (minimap only) — the URL/product stays one.

If you prefer staying with MapLibre: Phase 1 becomes cosmetic only (pitch/zoom rebalance,
building opacity/height-layer tweaks, satellite caps) — faster, but splines, facades, traffic,
cockpit cam and PHOTO mode remain blocked by the style system. I don't recommend it.

## 5. Proposed module split (for approval)

```
src/
  map-data/      OSM chunk fetch/cache, road graph, building heights, POI/street names
  world/         Three.js GAME renderer (chunks, roads, buildings, props, LOD, instancing)
                 + PHOTO renderer stub (3DTilesRendererJS, feature-flagged, off without key)
  vehicle/       physics (Rapier in Phase 2; current custom model until then), wheels/body FX
  camera/        chase lag/FOV, hood, cockpit, top; collision pull-in
  environment/   sky, sun, fog, day cycle, headlights, rain (Phase 3)
  traffic/       AI cars on road graph, signals (Phase 3)
  audio/         RPM/tyre/wind/crash (extends current WebAudio synth)
  ui/            HUD, minimap, menus/settings (replaces emoji toolbar + preset column)
  settings/      quality tiers, persisted preferences
  main.ts        boot + wiring only
```
Existing `geo.ts` (Mercator metres), `input.ts`, `search.ts`, car GLBs and the debug-bridge
test harness carry over. `CREDITS.md` to be created in Phase 1 (cars CC BY 4.0, Poly Haven
asphalt CC0, OSM ODbL, Esri attribution while satellite is used).

## 6. What Phase 1 would then do (your spec, mapped)

- Building heights from OSM `height`/`building:levels` with clamped fallbacks; extrusion
  footprints shrunk/offset so they never cover the road ribbon.
- Ground: satellite capped at native zoom (not used under the car at z20+); near-car ground
  from tiled asphalt/sidewalk/grass materials in the Three.js chunk builder.
- Roads as smooth splines (Catmull-Rom through OSM nodes) with per-class widths/lane counts
  from `width`/`lanes` tags, markings, curbs, sidewalks, junction patches — no tile seams.
- POI icons/labels removed from the driving view; street names only in HUD/minimap.

**Awaiting your OK** on: (A) move 3D world to Three.js as proposed [recommended], or
(B) stay on MapLibre renderer and polish within it. No code changes until you decide.
