# Credits

## Cars (CC BY 4.0)
- "Executive Sedan" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0
- "Sport Sedan" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0
- "Mid-Engine Supercar" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0

Models are recoloured in-game from their original paint (noted here per licence).

## Textures
- Road asphalt: Poly Haven "asphalt_01" diffuse (CC0) — `public/textures/asphalt-1k.jpg`

## Photo mode (optional, off by default)
- Real-world 3D imagery streamed from Google Photorealistic 3D Tiles via the
  Google Maps Platform "Map Tiles API", rendered with 3DTilesRendererJS
  (`3d-tiles-renderer`, Apache-2.0). Imagery © Google and its data providers;
  the live Google attribution line is displayed on screen in Photo mode.
  Tiles are streamed in memory only — never downloaded to disk, stored, or
  extracted. Requires a domain-restricted API key configured locally
  (`VITE_GOOGLE_MAPS_API_KEY`, see `.env.example`); never committed.
- Relative ground elevation while driving in Photo mode: Open-Meteo elevation
  API (Copernicus DEM data).
- Terrain elevation (GAME mode hills/grades): Terrarium elevation tiles
  (Mapzen/AWS `elevation-tiles-prod`, SRTM-derived DEM), sampled in-browser.

## Map data
- World geometry (roads, buildings, trees, lamps) derived from OpenStreetMap data
  © OpenStreetMap contributors, served as OpenFreeMap vector tiles
  (https://tiles.openfreemap.org/planet) and decoded in-browser
  (`src/map-data/mvt.ts`). ODbL attribution shown in-game.
- Place search: Photon (Komoot) with Nominatim fallback; reverse geocoding via Nominatim.

## Libraries
- three (MIT), vite (MIT), typescript (Apache-2.0), playwright-core (Apache-2.0, dev/tests),
  maplibre-gl (BSD-3-Clause, map picker only), 3d-tiles-renderer (Apache-2.0, Photo mode)
