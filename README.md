# MapDrive

Drive a realistic car over the **real streets of any place on Earth**, right in your browser.
Search a city, fly there, and go for a drive — Paris, Tokyo, New York, your own neighbourhood…

## Run it

Requires [pnpm](https://pnpm.io) (this project uses pnpm, not npm):

```bash
pnpm install
pnpm dev        # http://127.0.0.1:5173
```

Production build + local preview of the build:

```bash
pnpm run build
pnpm run preview
```

Deploy anywhere static: upload the contents of `dist/` to GitHub Pages, Netlify, Vercel, or any web server.

## Controls

| Action | Keys / controls |
|---|---|
| Accelerate | `W` / `↑` |
| Brake & reverse | `S` / `↓` |
| Steer | `A` `D` / `←` `→` |
| Handbrake | `Space` |
| Camera mode | `C` or 🎥 button (chase / top-down / low) |
| Help | `H` or ❓ button |
| Close panels | `Esc` |
| Photo mode | `P` or 📷 button (see below) |
| Zoom | Mouse wheel (chase distance; the camera always follows the car) |

Touch devices get on-screen steering + pedals. Search any place on Earth in the top bar, tap a preset city chip, or press 📍 to drive to your location. Your position, car, paint and settings are saved between visits (and in the URL hash, e.g. `#48.8566,2.3522,17`).

Roads are fast; parks and sidewalks slow you down. Use the 🚙 garage to switch between the three cars and repaint them.

The world is alive: streets, districts and landmarks are labelled in 3D and on
the minimap, other cars drive the real road network (correct side of the road,
one-ways respected), the ground rises and falls with real terrain (hills slow
you down, descents speed you up), and the sun follows your actual local time —
night driving gets real headlights. Test a time of day with `?hour=19.5`.

## World modes: GAME & PHOTO

One URL, one physics/road system (OpenStreetMap), two sets of visuals:

- **GAME mode** (default, free): a procedural Three.js city — real OSM roads,
  3D buildings with heights, trees, lamps — streamed in chunks. Always available.
- **PHOTO mode** (📷 button or `P`): the same OSM physics/roads/collisions, but
  the scenery is streamed live from **Google Photorealistic 3D Tiles**
  (real scanned buildings/trees/terrain) via 3DTilesRendererJS. Tiles are
  streamed in-memory only and never stored. If tiles can't load (no key, bad
  key, no coverage), the game automatically falls back to GAME mode.

Photo mode needs your own Google Maps Platform API key (billing enabled,
Map Tiles API enabled, key restricted by HTTP referer to your domain).
Copy `.env.example` to `.env.local`, set `VITE_GOOGLE_MAPS_API_KEY=...`
there (gitignored — never commit a real key), then restart/rebuild. For a
quick local test you can also pass a transient `?googleKey=YOUR_KEY&mode=photo`
URL parameter; it is never persisted. See `CREDITS.md` for attribution.

## Cars & credits

All-car models are GLB (glTF) loaded with Three.js, wheels and steering wheel animated separately:

- "Executive Sedan" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0
- "Sport Sedan" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0
- "Mid-Engine Supercar" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0

The in-game ℹ️ credits panel shows the same lines. Map data © OpenStreetMap contributors, vector tiles by [OpenFreeMap](https://openfreemap.org), rendered with [MapLibre GL JS](https://maplibre.org).

## Tech

TypeScript + Vite · standalone Three.js world (GAME mode) streaming OpenFreeMap vector tiles decoded in-browser · Three.js GLB cars · Photon/Nominatim place search · WebAudio synthesized engine sound · MapLibre GL JS only for the map picker modal · 3d-tiles-renderer + Google Photorealistic 3D Tiles in PHOTO mode (lazy-loaded chunk; no key = never downloaded). No backend needed.

Notes for developers:

- MapLibre v6 ships its worker as a separate file — `src/main.ts` registers it with `setWorkerUrl()` using Vite's `?url` import.
- Physics runs in Web-Mercator metres (`src/geo.ts`); the Three.js scene re-anchors on long-distance travel. PHOTO tiles align to the same anchor (ECEF → ENU → game frame, raycast ground alignment + relative DEM following — see `src/world/PhotoWorld.ts`).
- `scripts/screenshot.mjs` captures the game headlessly with the system Edge via playwright-core; `scripts/probe-photo.mjs` tests GAME/PHOTO switching & fallback. `window.__mapDrive` is a debug bridge (teleport/setCar/setRenderMode/state). URL params include `mode=game|photo`, `photo=1`, `googleKey=` (transient, never persisted).

## Project layout

```
index.html          HUD markup
src/
  main.ts           app: drive loop, camera, travel, modes, persistence
  world/            Three.js renderer + GAME chunk builder + PHOTO tiles layer
  map-data/         OSM store, MVT tile fetching/decoding
  vehicle/          arcade physics + GLB car model
  camera/           always-follows-you chase/top/low camera
  ui/               rotating canvas minimap
  config.ts         cars, paints, preset cities, render-mode API key
  geo.ts            Mercator metre conversions
  input.ts          keyboard + touch input
  audio.ts          WebAudio engine/skid sound
  search.ts         Photon/Nominatim place search
  settings.ts       quality presets + persistence
  style.css
public/models/      the 3 car GLBs
assets/candidates/  original downloads + preview renders
.env.example        template for the optional Google key (real key goes in .env.local)
BUILD-PLAN.md       the 6-hour build plan · TODO.md the live checklist
```
