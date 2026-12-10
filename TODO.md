# MapDrive — TODO

Status: `[x]` done · `[ ]` pending · `[~]` in progress
The plan lives in [BUILD-PLAN.md](BUILD-PLAN.md). Tick items as we go; never delete them.

## Continuous habits (after every block)
- [ ] `pnpm run build` still exits 0
- [ ] Ticked this list and noted the time next to finished items
- [ ] Committed with a message naming the block (e.g. `H2: driving core`)
- [ ] Took one screenshot of the running build at native resolution
- [ ] No new dependency added without a line in the README noting why

## Prep (before the clock starts)
- [x] Decide the game concept: drive a car over the real world map, go anywhere
- [x] Choose the tech stack (Vite + TypeScript, MapLibre, Three.js, Photon/Nominatim search)
- [x] Package manager: pnpm (installed 12.28.0), not npm
- [x] Source 3 realistic cars (Executive Sedan, Sport Sedan, Mid-Engine Supercar), GLB
- [x] Download cars to `assets/candidates/realistic/` and verify content (wheels, steering wheel, Paint material)
- [x] Record licences (CC BY 4.0, credit lines embedded in each file)
- [x] Write the 6-hour / 4-hour build plan
- [x] Move the 3 chosen GLBs into `public/models/` once the app exists
- [x] Add a credits entry for each car

---

## H0 — Setup (0:00–0:30)

### Project scaffold
- [x] `pnpm create vite . --template vanilla-ts` (or in an app subfolder if the root must keep assets)
- [x] Confirm `package.json` scripts: `dev`, `build`, `preview`
- [x] `pnpm add maplibre-gl three`
- [x] `pnpm add -D @types/three` (matching three version)
- [x] `tsconfig.json`: strict mode on
- [x] `git init`, add `.gitignore` (node_modules, dist, .env)
- [x] First commit: `H0: vite + ts scaffold`

### Folders and files
- [x] `public/models/` with the 3 GLBs copied
- [x] `src/main.ts` entry, `src/style.css`
- [x] `src/map/` (map setup), `src/car/` (three.js + physics), `src/ui/` (HUD), `src/search/`
- [x] `README.md` stub with run instructions

### HUD shell (HTML/CSS only)
- [x] Search box + results dropdown (hidden by default)
- [x] Speedometer (big number + unit)
- [x] Buttons: car picker, colours, help, credits, sound
- [x] Preset cities row
- [x] Mobile layout check at 390×844
- [x] `#map` container fills the viewport; HUD overlays with pointer-events pass-through

### Map
- [x] MapLibre map with OpenFreeMap style (Liberty or Bright)
- [x] Start position from URL hash or default city (Paris)
- [x] Pitch ~55°, zoom 17, bearing follows camera later
- [x] OSM attribution control visible
- [x] Checkpoint: dev server runs, live map renders, console clean

---

## H1 — 3D car on the real map (0:30–1:30) [hardest first]

- [x] Implement `CarLayer implements CustomLayerInterface` (`onAdd`, `render`, `onRemove`)
- [x] Share MapLibre's WebGL context/renderer instead of creating a second canvas
- [x] GLTFLoader loads Executive Sedan from `public/models/`
- [x] Enable `renderer.outputColorSpace = SRGBColorSpace`-consistent settings
- [x] Directional light + ambient/hemisphere light tuned for the map style
- [x] Optional soft shadow blob under the car (cheap, no shadow maps yet)
- [x] Fix scale: car is metres; confirm against a road width (~3 m lane)
- [x] Fix orientation: front is +Z in the GLB; rotate so it points along travel direction
- [x] Place car at the map's start lat/lng, on the ground plane
- [x] Checkpoint: screenshot of the realistic car sitting correctly on real streets
- [x] DECISION 1:15: custom layer working? If not → sprite car layer (icon rotated by heading), note it and retry after H3

---

## H2 — Driving core (1:30–2:30)

### Input
- [x] Keyboard: W/↑ accelerate, S/↓ brake/reverse, A/← D/→ steer, Space handbrake
- [x] Keys cleared on window blur (no stuck throttle)
- [x] Input state object so touch controls can write to the same thing later

### Physics
- [x] Car state: lat, lng, heading, speed, steerAngle
- [x] Fixed-timestep loop (60 Hz accumulator) with clamped delta (max 0.1 s)
- [x] Acceleration, drag, rolling resistance, max speed, reverse speed
- [x] Steering rate depends on speed (no spinning in place)
- [x] Handbrake reduces grip / adds slide
- [x] Local Mercator metre conversion; re-anchor origin every ~5 km to avoid float jitter
- [x] Collision: none for now (drive over anything), noted in the cut list

### Camera
- [x] Chase camera behind car, bearing follows heading
- [x] Zoom out slightly with speed
- [x] Smoothing with a time-based lerp (frame-rate independent)
- [x] Optional: top-down camera toggle (C)

### Car visuals
- [x] Wheels roll: rotation.x += speed·dt / tyreRadius
- [x] Front wheels steer: rotation.y = steerAngle (rotation order YXZ as the vendor notes)
- [x] Steering wheel turns with input
- [x] Brake lights on when braking (find lamp material if cheap; else skip)

### HUD
- [x] Speedometer in km/h updated ~10×/s (not every frame)
- [x] Checkpoint: drive a real 1 km loop with no jitter; tab switch and back → no jump

---

## H3 — Go anywhere (2:30–3:30)

### Search
- [x] Search input with 300 ms debounce
- [x] Photon API call (`https://photon.komoot.io/api/?q=…&limit=5`), show name + city + country
- [x] Result click → fly to coordinates
- [x] Keyboard: ↑/↓ to highlight, Enter to select, Esc to close
- [x] Loading + error states ("couldn't reach search, try a preset city")
- [x] Nominatim fallback if Photon fails
- [x] Preset cities: Paris, Tokyo, New York, Dubai, London, Sydney, Your location

### Teleporting
- [x] Fly-to animation (easeTo ~1.5 s), then car is placed drivable at the target
- [x] Stop the car (speed 0) during travel
- [x] "Use my location" via `navigator.geolocation` (with permission error handling)

### Persistence
- [x] URL hash `#lat,lng,zoom` updated (throttled, not every frame)
- [x] `localStorage`: last position, chosen car, paint colour, sound setting
- [x] Reload restores everything
- [x] Checkpoint: Tokyo → Paris → home city, drivable within seconds in each

---

## H4 — Feel + real-world rules (3:30–4:30)

### Cars
- [x] Car picker modal with the 3 cars (name + preview icon + licence line)
- [x] Switching cars disposes the old model (memory) and loads the new one
- [x] Paint swatches: find `Paint_*` material, set colour (list per car differs: Paint_Blue, Paint_Grey, Paint_Yellow)
- [x] Chosen car + colour persisted

### Touch controls
- [x] On-screen steering left/right + accelerate/brake buttons (shown on touch devices)
- [x] Multi-touch works (steer while accelerating)
- [x] Buttons large enough (≥ 48 px), thumb-reachable
- [x] Test in mobile viewport emulation

### Audio (WebAudio, no files)
- [x] Master gain + mute toggle
- [x] Engine: oscillator(s) whose pitch follows speed, started on first user input
- [x] Skid noise under handbrake / sharp turns (optional)
- [x] Sound setting persisted

### Real-world rules
- [x] Sample `map.queryRenderedFeatures` under the car a few times per second
- [x] On road/street class → full speed; off-road (park, grass, sidewalk) → capped slow speed
- [x] Water/building blocking only if on schedule (else keep on cut list)
- [x] Checkpoint: all 3 cars selectable + recolourable, playable on a phone viewport, park slows the car

---

## H5 — Polish + feature freeze (4:30–5:15)

- [x] Pixel-ratio cap at min(devicePixelRatio, 1.5)
- [x] FPS meter (dev only, hidden behind a query param) and adaptive quality: below ~30 FPS for 5 s → lower resolution / hide 3D buildings
- [x] Resize handling: canvas + camera aspect
- [x] Pause simulation when tab hidden (`visibilitychange`)
- [x] Help overlay: controls for keyboard and touch
- [x] Credits panel: 3 car credit lines + "© OpenStreetMap contributors" + "Map data © OpenFreeMap/MapLibre"
- [x] Settings: quality, sound volume, camera mode (persisted)
- [x] Accessibility: aria-labels on buttons, visible focus states, Esc closes all modals
- [ ] Cross-browser smoke: Chrome, Edge, Firefox, Safari (if available) + mobile viewport
- [x] FEATURE FREEZE at 5:15

---

## H6 — Ship buffer (5:15–6:00)

- [x] `pnpm run build` exits 0
- [x] Serve `dist/` from a fresh temp folder (not the project) and drive it there
- [x] Browser console: zero errors in the clean-path test
- [ ] Quick Firefox + mobile-viewport pass on the built version
- [x] README: what it is, `pnpm install`, `pnpm dev`, `pnpm build`, how to deploy to any static host
- [x] Deploy notes for GitHub Pages / Netlify / Vercel (whichever the user picks)
- [x] Final demo checklist run

---

## Verify before calling it done

- [x] `pnpm run build` exits 0
- [x] `dist/` runs standalone from a clean folder
- [x] No console errors; screenshot of car on real streets at native resolution
- [ ] Full loop played: load → pick car → drive → search/fly → drive → reload from URL hash restores position
- [ ] Mobile viewport + touch usable; credits show all 3 car licences + OSM attribution
- [x] 2 minutes of driving without a dropped input or a visible hitch

---

## Day-long backlog (after the 6-hour build ships)

Ordered by value for the game; each one is its own afternoon when reached.

### World feel
- [ ] Camera collision: at GTA pitch (78°) the low camera can clip inside tall buildings in dense centres (e.g. Manhattan); raise pitch/zoom temporarily when buildings are near, or fade nearby buildings
- [ ] 3D traffic: decimated copies of the cars driving on road lanes, spawning around the player
- [ ] Day/night cycle tied to the real local time of where you drive (sun position, building lights, headlights)
- [ ] Weather overlay (clouds, rain particles, wet-road reflection tint)
- [ ] Minimap + compass in the corner
- [ ] Milestone popups: "You entered France" when crossing borders

### Gameplay
- [ ] Missions: "Drive to the Eiffel Tower" with a glowing route line (OSRM routing later)
- [ ] Delivery mode: pick up packages at real addresses, timer + score
- [ ] Photo mode: hide HUD, camera free-fly, save screenshot
- [ ] Garage: save favourite car + colours, unlock others by distance driven
- [ ] Achievements: first km, 100 km, 5 countries, ... (local, no server)

### Tech
- [ ] Decimate the hero cars with gltf-transform for traffic copies
- [ ] Draco/KTX2 compression for all models (smaller download)
- [ ] Service worker: offline shell + cached map tiles for the last area
- [ ] Gamepad support via the Gamepad API
- [ ] URL sharing: `?car=supercar&paint=red` deep links
- [ ] i18n for the HUD strings (start with English + French)
- [ ] Automated smoke test with Playwright (load, drive, search mocked, screenshot)
- [x] PHOTO mode: Google Photorealistic 3D Tiles (3DTilesRendererJS) as swappable visuals over the same OSM physics/roads, GAME fallback on no-key/bad-key/timeout (verified by `scripts/probe-photo.mjs`; transform math verified against the library Ellipsoid)
- [ ] Verify PHOTO mode live with a real domain-restricted Google key set in `.env.local` (`VITE_GOOGLE_MAPS_API_KEY`, see `.env.example`): Paris + Algiers screenshots, real-GPU FPS, ground-alignment check — awaiting user's key (never commit it)
- [x] Place names everywhere (2026-12-10): 3D floating labels for streets/places/POIs (`src/world/PlaceLabels.ts`), minimap street+place labels, HUD chip `🛣️ road · 📍 place` from OSM tile `place`/`poi` layers + district in reverse-geocode
- [x] Real terrain (2026-12-10): Terrarium DEM z14 per chunk (`src/world/elevation.ts`), roads/buildings/props on smoothed street-level height (ring-percentile to reject DSM rooftops), car terrain pitch + grade gravity in physics. Residual: dense-centre DSM lumpiness (e.g. central Tokyo)
- [x] Living traffic (2026-12-10): kinematic agents (`src/world/Traffic.ts`) on the OSM road graph — correct-side lanes (left-hand countries handled), one-way respect, junction routing/braking, stop-for-player, up to 10 nearby
- [x] Local day/night (2026-12-10): sun from real UTC + lat/lng + date, dusk tint, night headlights; `?hour=` override for tests
- [x] Car body dynamics (2026-12-10): accel/brake pitch + corner roll in `CarModel.updateVisual`
- [ ] Rapier rigid-body swap (still deferred; arcade + DEM grades for now)
- [ ] Wet roads / rain weather (after day/night)

### Multiplayer (biggest, last)
- [ ] Decide presence-only vs shared driving
- [ ] Backend (Supabase/Realtime or a tiny WebSocket server)
- [ ] Show other players as cars on the map with name tags
- [ ] Anti-cheat sanity limits (speed clamp, position sanity)

---

## Cut list (in order, if time runs short)

1. Building/water collision blocking
2. Recolour swatches
3. Engine sound
4. Road/off-road detection
5. Search bar (preset cities remain)
6. Extra cars 2–3 (Executive Sedan stays)

**Never cut:** map + 3D car, driving, camera, go-anywhere, ship buffer.
