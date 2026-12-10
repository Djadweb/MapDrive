# MapDrive — Build Plan (start to finish in 6 hours, 4-hour cut version)

**Concept (one sentence):** You drive a realistic car over the real streets of any place on Earth, searching and flying to anywhere in the world.

**Cars locked in (already downloaded to `assets/candidates/realistic/`):**
Executive Sedan, Sport Sedan, Mid-Engine Supercar — GLB, separate rolling/steering wheels + steering wheel, `Paint_*` material for recolouring. Licence CC BY 4.0 (credit line per car, embedded in each file; shown on the in-game credits screen).

**Stack:** TypeScript + Vite (package manager: **pnpm**), MapLibre GL JS with OpenStreetMap vector tiles (OpenFreeMap, no API key needed for v1), Three.js for the 3D cars integrated into MapLibre as a custom layer, Photon/Nominatim for place search. No backend, no game engine, no map data to ship — the world streams.

**"Finished" means:** a stranger can open the built site, see the tilted real-world map with 3D buildings, pick one of the 3 cars, drive it with keyboard or touch, search any place on Earth and be driving there seconds later — smooth on desktop and mobile, production build tested from a clean folder, credits/attributions shown.

---

## The 6-hour plan

| Time | Block | Work | Exit checkpoint (must pass before moving on) |
|---|---|---|---|
| 0:00–0:30 | **H0 Setup** | Scaffold Vite + TypeScript app; install `maplibre-gl`, `three`; copy the 3 GLB cars into `public/models/`; HUD shell (search box, speedometer, buttons) as plain HTML/CSS; load a MapLibre/OpenFreeMap style full-screen. | Dev server runs, live map renders, console clean. |
| 0:30–1:30 | **H1 Hardest part first: 3D car on the real map** | Three.js inside MapLibre via `CustomLayerInterface` (shared WebGL context); load Executive Sedan, lights + environment; align scale/orientation (front = +Z, ground origin — expect a 180°/90° rotation fix); tilted camera pitch ~55°, zoom ~17. | Screenshot: realistic car sitting correctly on real streets. **Decision point 1:15** — if the custom layer is fighting us, fall back to a sprite/icon car layer rotated by heading (still fully drivable) and retry 3D after H3. |
| 1:30–2:30 | **H2 Driving core** | Keyboard input (WASD/arrows, handbrake); arcade physics on a fixed-timestep accumulator (speed, steering-by-speed, reverse); position stored as lat/lng but physics done in local Mercator metres around an anchor, re-anchored every few km; chase camera (bearing follow, zoom-out with speed); wheels roll + front wheels steer + steering wheel turns; speedometer. | Drive a real 1 km loop with no jitter; switch tabs and back — no jump. |
| 2:30–3:30 | **H3 Go anywhere** | Place search (Photon, debounced; Nominatim fallback; hard-coded preset cities button row so search can never block the game); animated fly-to + car teleport; position saved to URL hash (`#lat,lng,zoom`) and `localStorage` (last place, chosen car); loading/error states. | Search Tokyo → Paris → home city; car is drivable in each within seconds. |
| 3:30–4:30 | **H4 Feel + real-world rules** | Add Sport Sedan + Supercar to the picker; paint colour swatches (change `Paint_*` material colour); touch controls for mobile (on-screen pedals/steering); engine sound via WebAudio (starts on first input, no audio files); road vs off-road detection from the map's own vector layers (`queryRenderedFeatures`, sampled a few times/sec — off-road = slow). Building/water blocking only if this block finishes early. | All 3 cars selectable and recolourable; playable on a phone viewport; driving across a park visibly slows the car. |
| 4:30–5:15 | **H5 Polish + feature freeze** | Adaptive quality (cap pixel ratio ~1.5, auto-reduce if FPS drops, hide 3D buildings on weak devices); resize handling; pause when tab hidden; help overlay (controls); credits panel (3 car credits CC BY 4.0 + © OpenStreetMap contributors). **Feature freeze at 5:15 — bugs only after this.** | 60 FPS target on a normal laptop, smooth on mobile emulation; credits screen correct. |
| 5:15–6:00 | **H6 Ship buffer (protected — never spend it on features)** | Production build (`pnpm run build`); clean-path test: serve the `dist` folder from a fresh temp directory and drive it there; check browser console; quick Firefox + mobile-viewport pass; README (run + deploy to any static host: GitHub Pages / Netlify / Vercel); final demo checklist run. | The shipped folder runs standalone with zero console errors. |

## The 4-hour version (same finish line, smaller game)

- **0:00–0:30** Setup (assets/licences already prepped — that prep doesn't count against the clock).
- **0:30–1:30** H1 vertical slice; fallback decision moves up to **1:00**.
- **1:30–2:30** H2 driving core (wheels roll/steer; steering-wheel animation dropped).
- **2:30–3:15** H3 anywhere, cut down: preset-cities row + click-to-teleport only; real search bar only if ahead of schedule; URL hash kept (cheap), favourites/history dropped.
- **3:15–3:45** Minimal feel: 3-car picker kept (nearly free once H1 works), simple touch buttons; **no** engine sound, **no** road detection, **no** recolour swatches.
- **3:45–4:00** Ship buffer: build + clean-path test + README only. Tight but workable because the game is smaller.

Honest note: the 4-hour build is the *core loop*; the 6-hour build is the *same loop finished properly* (sound, road rules, mobile polish, adaptive quality). Recommend targeting 6.

## Cut list (in this order, per triage rules)

1. Building/water collision blocking → 2. Recolour swatches → 3. Engine sound → 4. Road/off-road detection → 5. Search bar (preset cities remain) → 6. Extra cars 2–3 (Executive Sedan stays). **Never cut:** map + 3D car, driving, camera, go-anywhere, ship buffer.

## Risks and mitigations

- **MapLibre + Three.js custom layer** is the one real technical risk → scheduled first (H1) with a timed fallback.
- **Tile/search providers** → OpenFreeMap needs no key; preset cities guarantee travel works even if a search API is slow or rate-limited.
- **Car orientation/scale surprises** (+Z front, right-hand wheels rotated 180°) → vendor's own three.js snippet handles wheel rotation order (`YXZ`); verify visually in H1 screenshot.
- **Performance of 100k+ triangle cars on phones** → adaptive resolution + pixel-ratio cap in H5; traffic (later) uses decimated copies, not the hero models.
- **Attribution mistakes** → credits panel and OSM attribution control are in H5 checklist, licence lines already extracted from the GLB files.

## Verify before calling it done

1. `pnpm run build` exits 0.
2. Serve `dist/` from a clean temp folder — drive it there (catches missing-asset/path bugs).
3. Browser console: no errors; screenshot of car on real streets at native resolution.
4. Play the loop: load → pick car → drive → search/fly somewhere new → drive → reload from URL hash → position restored.
5. Mobile viewport + touch controls usable; credits panel shows all 3 car licences + OpenStreetMap attribution.
