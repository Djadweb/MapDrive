import './style.css';
// Step 1b bundle guard (08 task 8): MapLibre is imported lazily, only when
// the map picker first opens — it must not sit in the eager boot chunk.
// The worker URL is a plain asset string (no JS cost beyond the URL).
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
type MapLibreModule = typeof import('maplibre-gl');
let maplibregl: MapLibreModule | null = null;
import { CARS, PAINT_COLORS, PRESET_CITIES, STYLE_URL, DEFAULT_POSITION, resolveGoogleMapsApiKey, type CarDef, type RenderMode } from './config';
import { GeoFrame, normalizeHeading, normalizeLng, type GroundPoint } from './geo';
import { Input } from './input';
import { EngineAudio } from './audio';
import { searchPlaces, type Place } from './search';
import { VehiclePhysics } from './vehicle/physics';
import { CarModel } from './vehicle/CarModel';
import { CameraController, CAM_MODES } from './camera/CameraController';
import { WorldRenderer, webGlAvailable } from './world/WorldRenderer';
import type { StreamStatus } from './world/WorldRenderer';
import { Minimap } from './ui/Minimap';
import { OsmStore } from './map-data/osm';
import { loadQuality, saveQuality, qualitySettings, type QualityLevel } from './settings';

// Build-time debug-surface flag: true on the dev server and on QA builds
// (`vite build --mode qa`), false in the release build (`vite build`).
// Vite replaces import.meta.env.* with literals at transform time, so the
// release minifier folds this to `false` and compiles every guarded branch
// out entirely - the release bundle carries no runtime switch and no spoof.
const DEBUG_SURFACE = import.meta.env.DEV || import.meta.env.MODE === 'qa';

// ---------------------------------------------------------------- state
const params = new URLSearchParams(location.search);

function parseHash(): { lng: number; lat: number; zoom: number } | null {
  const m = location.hash.replace('#', '').split(',');
  if (m.length < 2) return null;
  const lat = parseFloat(m[0]);
  const lng = parseFloat(m[1]);
  const zoom = m[2] ? parseFloat(m[2]) : 17;
  if (Number.isNaN(lat) || Number.isNaN(lng)) return null;
  return { lng, lat, zoom };
}

function initialPosition() {
  const pLat = params.get('lat');
  const pLng = params.get('lng');
  if (pLat && pLng) {
    return {
      lng: parseFloat(pLng),
      lat: parseFloat(pLat),
      zoom: parseFloat(params.get('zoom') ?? '17'),
      heading: parseFloat(params.get('heading') ?? '0'),
    };
  }
  const hash = parseHash();
  if (hash) return { ...hash, heading: 0 };
  try {
    const saved = JSON.parse(localStorage.getItem('md_pos') ?? 'null') as {
      lng: number; lat: number; zoom: number; heading: number;
    } | null;
    if (saved && typeof saved.lng === 'number') return saved;
  } catch { /* ignore */ }
  return { ...DEFAULT_POSITION, heading: 0 };
}

const startPos = initialPosition();
// One true-metre ground frame per boot/travel (08 section 2.3). Persistence
// and URL hashes stay lng/lat, so old saves keep working unchanged.
let frameEpoch = 1;
let frame = new GeoFrame(startPos.lng, startPos.lat, frameEpoch);

// Road lock (07 §4.4, Game Designer spec handoff 35): assist is OFF for new
// players; saved value wins; pre-change saves migrate once; ?roadlock= is a
// session-only test override that is never written back.
const ROADLOCK_KEY = 'md_roadlock';
const ROADLOCK_VER_KEY = 'md_roadlock_v'; // '2' = post-change rule
const ROADLOCK_EXPLAINED_KEY = 'md_roadlock_explained';
const roadLockOverrideActive = params.has('roadlock');

function resolveRoadLock(): boolean {
  if (localStorage.getItem(ROADLOCK_VER_KEY) !== '2') {
    // Pre-change saves wrote '1' for both the old default and a real choice,
    // so intent cannot be proven: migrate once to OFF (07 §4.4). Cost stated
    // in handoff 38: a player who had deliberately enabled the assist is
    // migrated to OFF once, and can re-enable it with one tap.
    localStorage.setItem(ROADLOCK_KEY, '0');
    localStorage.setItem(ROADLOCK_VER_KEY, '2');
  }
  const param = params.get('roadlock');
  if (param === '1') return true;
  if (param === '0') return false;
  return localStorage.getItem(ROADLOCK_KEY) === '1'; // absent => OFF
}

const physics = new VehiclePhysics(
  frame.anchorGround,
  normalizeHeading(startPos.heading),
  resolveRoadLock(),
);
/** WD-05 explainer state: persisted once per save profile (handoff 35 §3). */
let roadLockExplained = localStorage.getItem(ROADLOCK_EXPLAINED_KEY) === '1';
const demo = params.get('demo') === '1';
let carId = params.get('car') ?? localStorage.getItem('md_car') ?? CARS[0].id;
// Unknown ids resolve to the default car (carDefById fallback) — normalise
// the stored id too so STATE and persisted md_car carry the resolved def id
// instead of raw junk (QA handoff 34 condition (b), handoff 35).
carId = carDefById(carId).id;

// Completed trips for car unlocks (07 §4.1: Sport at 3, Supercar at 10).
// On the record: this build has no trip loop yet (vertical-slice scope),
// so nothing increments md_trips today and it stays 0 — Sport/Supercar
// therefore read as locked in the garage until trips can be earned.
// The counter, persistence and lock checks are in place for that loop.
let trips = 0;
try { trips = Math.max(0, parseInt(localStorage.getItem('md_trips') ?? '0', 10) || 0); } catch { /* keep 0 */ }
function carUnlocked(car: CarDef) { return trips >= car.unlockTrips; }
// Boot-lock gating (QA handoff 32 ruling 2, P3): on a non-debug boot, a
// locked car selected via ?car= or persisted md_car falls back to the
// Executive Sedan (always unlocked) BEFORE handling/model load, so
// physics, model and STATE carId all agree. The debug exemption exists
// only in debug-surface builds (dev / `vite build --mode qa`); the
// release build has __DEBUG_SURFACE__ = false, so `?debug=1` is never
// honoured and the trip lock always applies (QA handoff 34 R1). The
// debug setCar bridge is likewise compiled out of release builds.
const debugBoot = DEBUG_SURFACE && params.get('debug') === '1';
if (!debugBoot && !carUnlocked(carDefById(carId))) {
  carId = CARS[0].id;
}
physics.setHandling(carDefById(carId).handling);
let paint: string | null = (params.get('paint') ?? localStorage.getItem('md_paint') ?? '') || null;

/** GAME (procedural OSM Three.js city) vs PHOTO (Google 3D Tiles visuals). */
const photoKey = resolveGoogleMapsApiKey(params);
// E1 (08 task 8): strip a transient ?googleKey= from the address bar right
// after reading it, so the key never lingers in history/screenshares.
if (params.has('googleKey')) {
  params.delete('googleKey');
  try {
    const u = new URL(location.href);
    u.searchParams.delete('googleKey');
    history.replaceState(null, '', `${u.pathname}${u.search}${u.hash}`);
  } catch { /* file:// etc */ }
}
function initialRenderMode(): RenderMode {
  const m = params.get('mode');
  if (m === 'photo' || m === 'game') return m;
  if (params.get('photo') === '1') return 'photo';
  const saved = localStorage.getItem('md_renderMode');
  return saved === 'photo' ? 'photo' : 'game';
}
let renderMode: RenderMode = initialRenderMode();
const photoWantedAtBoot = renderMode === 'photo' && !photoKey;
if (renderMode === 'photo' && !photoKey) renderMode = 'game';

function carDefById(id: string): CarDef {
  return CARS.find((c) => c.id === id) ?? CARS[0];
}
function currentLngLat() {
  return frame.lngLatFromGround(physics.world);
}

// ---------------------------------------------------------------- dom refs
const $ = (id: string) => document.getElementById(id)!;
const gameEl = $('game');
const loadingEl = $('loading');
const loadText = $('loadText');
const speedValue = $('speedValue');
const gearValue = $('gearValue');
const surfaceValue = $('surfaceValue');
const fpsValue = $('fpsValue');
const placeChip = $('placeChip');
const toastEl = $('toast');

let toastTimer = 0;
function toast(msg: string, ms = 3200) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toastEl.hidden = true; }, ms);
}

// ---------------------------------------------------------------- world + car
let quality = qualitySettings(
  ((): QualityLevel => {
    const qp = params.get('quality');
    if (qp === 'high' || qp === 'medium' || qp === 'low') return qp;
    return loadQuality();
  })(),
);
const camController = new CameraController(1);
{
  const savedCam = localStorage.getItem('md_cam');
  if (savedCam && (CAM_MODES as string[]).includes(savedCam)) camController.mode = savedCam as typeof camController.mode;
  const camParam = params.get('cam');
  if (camParam && (CAM_MODES as string[]).includes(camParam)) camController.mode = camParam as typeof camController.mode;
}
// QA-02 (step 1b pull-forward): feature-detect WebGL BEFORE creating the
// renderer; show the loading-card error state instead of a black screen.
if (!webGlAvailable()) {
  loadingEl.classList.add('error');
  loadText.textContent = 'WebGL is not available in this browser — MapDrive needs WebGL to draw the 3D world.';
  throw new Error('WebGL unavailable: MapDrive needs WebGL to draw the 3D world.');
}
const world = new WorldRenderer(gameEl, quality, camController.camera, frame);
const store = world.store;
const carModel = new CarModel();
world.add(carModel.group);
carModel.group.rotation.order = 'YXZ';
/** Car render height at the car's own DEM sample, smoothed. The terrainY in
 * WorldRenderer is a 20th-percentile ring average for stable ground planes, so
 * on slopes it sits up to ~1 m below the road under the car; using it for the
 * car buried the body in the asphalt. */
let carVisualY: number | null = null;
let roadProbeTimer = 0;
let roadProbeY: number | null = null;
/** Smoothed grade from the same drawn road/terrain surface used by seating.
 * Shared by physics gravity and the car's visual pitch; raw rooftop DEM is
 * never used for either (handoff 52). Recomputed at 10 Hz, not per substep. */
let roadGradeSlope: number | null = null;
let roadGradeTimer = 0;
/** True after a boot snap or travelTo: the next road probe must seed the
 *  visual height from the drawn road at the snapped point (topmost), not from
 *  the stale DEM/ground carVisualY. Otherwise a deck 18 m above that reference
 *  falls outside the 3.5 m band and the car seats on the lower road (QA
 *  handoff 43 section 9). Cleared once a road height is found. */
let roadBandSnapInit = true;
/** Wall-clock mark of the last boot/travel snap; the seed waits for the
 *  snapped road's mesh (or for the stream to finish) before falling back. */
let roadBandSnapAt = 0;
/** Road id/bridge flag from the last boot/travel snap; a non-bridge snap
 *  seeds from the topmost non-bridge surface so a deck overhead is ignored. */
let snappedRoadId = -1;
let snappedRoadIsBridge = false;
{
  const hourParam = parseFloat(params.get('hour') ?? '');
  if (Number.isFinite(hourParam)) world.localHourOverride = ((hourParam % 24) + 24) % 24;
}

// ---------------------------------------------------------------- GAME/PHOTO mode
const photoBtn = $('btnPhotoMode') as HTMLButtonElement;
const photoAttributionEl = $('photoAttribution');

function syncPhotoButton() {
  const isPhoto = renderMode === 'photo';
  photoBtn.classList.toggle('on', isPhoto);
  photoBtn.setAttribute('aria-pressed', String(isPhoto));
  photoBtn.title = isPhoto
    ? 'Photo mode on — real Google 3D Tiles (click for GAME mode)'
    : 'Photo mode — real Google 3D Tiles (needs a Google Maps API key)';
  photoAttributionEl.hidden = !isPhoto;
}

async function setRenderMode(mode: RenderMode, opts: { announce?: boolean } = {}): Promise<boolean> {
  const announce = opts.announce ?? true;
  if (mode === 'photo' && !photoKey) {
    toast('📷 Photo mode needs a Google Maps API key — set VITE_GOOGLE_MAPS_API_KEY in .env.local (see Help ❓). Staying in GAME mode.');
    return false;
  }
  if (mode === renderMode && world.mode === mode) {
    syncPhotoButton();
    return true;
  }
  renderMode = mode;
  localStorage.setItem('md_renderMode', mode);
  syncPhotoButton();
  if (mode === 'photo') {
    photoAttributionEl.textContent = 'Imagery © Google — loading photo tiles…';
    if (announce) toast('📷 Photo mode — streaming real Google 3D Tiles…');
  }
  const ok = await world.setMode(mode, photoKey);
  if (!ok && mode === 'photo') {
    renderMode = 'game';
    localStorage.setItem('md_renderMode', 'game');
    syncPhotoButton();
    if (announce) toast('📷 Photo mode unavailable here — GAME mode.');
    return false;
  }
  if (announce && mode === 'game') toast('🎮 GAME mode — procedural Three.js city.');
  persist(true);
  return true;
}

world.onPhotoReady = () => {
  if (renderMode === 'photo') toast('📷 Photo mode ready — real streets, same driving.');
};
world.onPhotoError = (msg) => {
  if (renderMode !== 'photo') return;
  renderMode = 'game';
  localStorage.setItem('md_renderMode', 'game');
  void world.setMode('game');
  syncPhotoButton();
  toast(msg);
};
world.onPhotoAttribution = (text) => {
  if (renderMode === 'photo') photoAttributionEl.textContent = text || 'Imagery © Google';
};
photoBtn.addEventListener('click', () => {
  void setRenderMode(renderMode === 'photo' ? 'game' : 'photo');
});
syncPhotoButton();
if (renderMode === 'photo') void setRenderMode('photo', { announce: false });
if (photoWantedAtBoot) {
  window.setTimeout(() => {
    toast('📷 Photo mode needs a Google Maps API key — set VITE_GOOGLE_MAPS_API_KEY in .env.local (see Help ❓). Driving in GAME mode.');
  }, 800);
}
const minimap = new Minimap($('minimap') as HTMLCanvasElement, store);
const input = new Input();
const audio = new EngineAudio();

let loadingDone = false;
let lastReady = 0;
let lastProgress = performance.now();
/** After a teleport, suppress the "still loading — retrying" stream banner
 *  for a few seconds so the player isn't greeted with an error message the
 *  moment they arrive in a new city while background cells finish streaming. */
let travelGraceUntil = 0;
function finishLoading() {
  if (loadingDone) return;
  loadingDone = true;
  loadingEl.classList.add('done');
  window.setTimeout(() => loadingEl.remove(), 600);
}
function showLoadError(message: string) {
  if (loadingDone) return;
  loadingEl.classList.add('error');
  loadText.textContent = message;
  ($('btnLoadRetry') as HTMLButtonElement).hidden = false;
}
// Replaces the old blind 15 s removal (08 section 3.6): if the centre cell
// still is not ready, surface the error + Retry instead of dropping the card.
window.setTimeout(() => {
  if (!loadingDone) {
    const s = world.streamStatus();
    const allDone = s.desired > 0 && s.ready + s.failed.length >= s.desired;
    if (allDone) return;
    // Stall detector: only surface the error if nothing has loaded for 10 s.
    // On a slow-but-progressing ring show a neutral message instead of a
    // premature error that the boot fallback then replaces (handoff 51 §3).
    const stalled = performance.now() - lastProgress > 10000;
    if (stalled) {
      showLoadError('Map data is taking a long time to load — check your connection, then retry.');
    } else {
      loadText.textContent = 'Still loading the world…';
    }
  }
}, 15000);

const streamBanner = $('streamStatus');
const streamText = $('streamText');
world.onStreamStatus = (s: StreamStatus) => {
  if (s.ready > lastReady) {
    lastReady = s.ready;
    lastProgress = performance.now();
  }
  if (s.failed.length) {
    streamText.textContent = `Map data incomplete (${s.failed[0].reason})`;
    streamBanner.hidden = false;
  } else if (s.retrying && loadingDone && performance.now() > travelGraceUntil) {
    // Only surface the retry banner when the ring is actually stalled
    // (no cells becoming ready for 10 s). A slow-but-progressing ring
    // just shows a neutral loading line instead of an error.
    const stalled = performance.now() - lastProgress > 10000;
    if (stalled) {
      streamText.textContent = 'Some streets are still loading — retrying…';
      streamBanner.hidden = false;
    } else {
      streamText.textContent = 'Streets loading…';
      streamBanner.hidden = false;
    }
  } else {
    streamBanner.hidden = true;
  }
  if (!loadingDone) {
    const allDone = s.desired > 0 && s.ready + s.failed.length >= s.desired;
    if (allDone) {
      // Roads and buildings for the whole ring are ready (or failed): the
      // world is complete before the game opens, so no mid-drive pop-in.
      finishLoading();
    } else {
      const c = OsmStore.cellOf(physics.world);
      const centreKey = `${c.cx},${c.cy}`;
      if (s.failed.some((f) => f.cellKey === centreKey)) {
        showLoadError('Could not load map data for this starting area — check your connection, then retry.');
      }
    }
  }
};
$('btnStreamRetry').addEventListener('click', () => world.retryFailed());
$('btnLoadRetry').addEventListener('click', () => {
  loadingEl.classList.remove('error');
  ($('btnLoadRetry') as HTMLButtonElement).hidden = true;
  loadText.textContent = 'Loading the world…';
  world.retryFailed();
});
window.addEventListener('online', () => world.retryFailed());

function snapNow(alignHeading: boolean) {
  const { lng, lat } = currentLngLat();
  const s = store.snapToRoad(lng, lat, physics.headingDeg);
  if (!s) return false;
  physics.world = { ...s.ground };
  snappedRoadId = s.roadId;
  snappedRoadIsBridge = s.bridge;
  // A boot/travel is a new vertical reference frame. Do not let the previous
  // city's seat or grade vote on the new road while its mesh streams in.
  carVisualY = null;
  roadProbeY = null;
  roadGradeSlope = null;
  roadGradeTimer = 0;
  physics.roadGrade = null;
  if (alignHeading || !params.get('heading')) physics.headingDeg = s.headingDeg;
  return true;
}

/** Debug: true when the boot snap found a road. */
let bootSnapped = false;
/** Debug: ground point right after the boot snap (null until it runs). */
let bootSnapGround: GroundPoint | null = null;
/** Debug: capsule clear at the boot snap point. */
let bootClear: boolean | null = null;
/** Physics stays frozen until the boot snap has placed the car on a road. */
let booted = false;

/**
 * Boot-only spawn guard: if the snapped heading points into a wall within
 * 12 m and the opposite way is clear, face the opposite way. Uses the same
 * body radius as physics, so it agrees with where the car can actually go.
 */
function ensureSpawnHeading() {
  const clear = (headingDeg: number) =>
    [4, 8, 12].every((d) => {
      const rad = (headingDeg * Math.PI) / 180;
      const fx = Math.sin(rad), fy = Math.cos(rad);
      const p = { x: physics.world.x + fx * d, y: physics.world.y + fy * d };
      return store.bodyBuildingRectDepth(p, fx, fy, 2.35, 0.98) === 0;
    });
  if (clear(physics.headingDeg)) return;
  const back = normalizeHeading(physics.headingDeg + 180);
  if (clear(back)) physics.headingDeg = back;
}

// Boot: fetch the centre chunk and load the car in parallel, snap to a road,
// then backfill neighbouring chunks in the background.
void (async () => {
  loadText.textContent = 'Loading the world…';
  const carReady = carModel.load(carDefById(carId)).then(() => {
    if (paint) carModel.setPaint(paint);
  });
  const areaReady = world.ensureArea(physics.world, 0); // centre cell first
  await Promise.allSettled([carReady, areaReady]);
  // Load the full ring and wait for the BUILDS before snapping. The
  // body-clearance test in snapToRoad must see every building that will
  // collide a second later: snapping against the first few cells let a wall
  // from a later cell arrive and eject the car off the road (reproduced at
  // the default Paris spawn). ensureArea only queues the work, so poll the
  // stream status. Capped so a slow network still reaches the game.
  void world.ensureArea(physics.world, quality.chunkRadiusCells);
  for (let attempt = 0; attempt < 80; attempt++) {
    const info = world.streamInfo();
    if (info.desired > 0 && info.ready + info.failed.length >= info.desired) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (booted) return; // a teleport beat the boot placement; never overwrite it
  // The road index can still be empty here: ensureArea resolves when the cell
  // is queued, while the worker build lands later. A snap before that returns
  // null and leaves the car at the raw anchor, off-road and at rooftop DEM
  // height. Wait for roads, then snap; retry until it takes.
  let snapped = false;
  for (let attempt = 0; attempt < 60 && !snapped; attempt++) {
    if (store.allRoadSegments().length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }
    snapped = snapNow(false);
    if (!snapped) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  bootSnapped = snapped;
  bootSnapGround = snapped ? { ...physics.world } : null;
  if (snapped) {
    const rad = (physics.headingDeg * Math.PI) / 180;
    const fx = Math.sin(rad), fy = Math.cos(rad);
    bootClear = store.bodyBuildingRectDepth(physics.world, fx, fy, 2.35, 0.98) === 0;
    roadBandSnapInit = true;
    roadBandSnapAt = performance.now();
  }
  physics.onRoad = store.isNearRoad(physics.world);
  // A new player should not be born nose-first into a façade. If the way
  // ahead is blocked and the way back is clear, face the other way.
  // Teleports are unaffected (they align explicitly).
  ensureSpawnHeading();
  camController.snapTo(world.localPos(physics.world), physics.headingDeg, physics.speedMs, store, frame);
  booted = true;
  const s = world.streamStatus();
  const allDone = s.desired > 0 && s.ready + s.failed.length >= s.desired;
  if (allDone) finishLoading();
})();

// ---------------------------------------------------------------- persistence + place name
let lastSaved = 0;
function persist(force = false) {
  const now = performance.now();
  if (!force && now - lastSaved < 1000) return;
  lastSaved = now;
  const { lng, lat } = currentLngLat();
  localStorage.setItem('md_pos', JSON.stringify({ lng, lat, zoom: 21, heading: physics.headingDeg }));
  localStorage.setItem('md_car', carId);
  localStorage.setItem('md_trips', String(trips));
  localStorage.setItem('md_paint', paint ?? '');
  localStorage.setItem('md_cam', camController.mode);
  localStorage.setItem('md_renderMode', renderMode);
  // A ?roadlock= test override is session-only: never write it back, or one
  // test boot would silently re-default the tester's profile (handoff 35 §2).
  if (!roadLockOverrideActive) localStorage.setItem('md_roadlock', physics.roadLock ? '1' : '0');
  try {
    history.replaceState(null, '', `#${lat.toFixed(5)},${lng.toFixed(5)},21`);
  } catch { /* file:// etc */ }
}

let geoCenter: GroundPoint | null = null;
let lastRoadName = '';
let lastPlaceName = '';
async function updatePlaceName(force = false) {
  const roadName = store.nearestRoadName(physics.world);
  const placeName = store.nearestPlace(physics.world, 900, 'place')?.place.name ?? '';
  if ((roadName && roadName !== lastRoadName) || (placeName && placeName !== lastPlaceName)) {
    lastRoadName = roadName;
    lastPlaceName = placeName;
    const parts = [roadName ? `🛣️ ${roadName}` : '', placeName ? `📍 ${placeName}` : ''].filter(Boolean);
    if (parts.length) placeChip.textContent = parts.join(' · ');
    return;
  }
  if (!force && geoCenter) {
    const dx = physics.world.x - geoCenter.x;
    const dy = physics.world.y - geoCenter.y;
    if (dx * dx + dy * dy < 600 * 600) return;
  }
  geoCenter = { ...physics.world };
  const { lng, lat } = currentLngLat();
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=12&accept-language=en&lat=${lat}&lon=${lng}`);
    if (!res.ok) throw new Error();
    const d = (await res.json()) as { address?: Record<string, string> };
    const a = d.address ?? {};
    const city = a.city ?? a.town ?? a.village ?? a.municipality ?? a.county;
    const district = a.suburb ?? a.neighbourhood ?? a.city_district ?? a.quarter;
    const label = [...new Set([district, city, a.country].filter(Boolean))].join(', ');
    if (label && !roadName) placeChip.textContent = `📍 ${label}`;
  } catch { /* keep previous label */ }
}

// ---------------------------------------------------------------- travel
async function travelTo(lng: number, lat: number, headingDeg?: number, label?: string) {
  toast(label ? `Driving in ${label}` : 'Travelling…');
  // New frame for the destination; epoch bump discards any stale async work.
  frameEpoch += 1;
  frame = new GeoFrame(normalizeLng(lng), lat, frameEpoch);
  physics.world = { ...frame.anchorGround };
  if (headingDeg !== undefined) physics.headingDeg = normalizeHeading(headingDeg);
  physics.speedMs = 0;
  world.rebase(frame);
  geoCenter = null;
  await world.ensureArea(physics.world, quality.chunkRadiusCells);
  // rebase() cleared the store; wait for the full ring before snapping, or
  // snapToRoad returns null and the car stays at the raw anchor, off-road.
  // Waiting for every cell (ready or failed) keeps the stream banner from
  // showing "still loading — retrying" right after you teleport to a new city.
  for (let attempt = 0; attempt < 100; attempt++) {
    const info = world.streamInfo();
    if (store.allRoadSegments().length > 0 && info.desired > 0 && info.ready + info.failed.length >= info.desired) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  snapNow(true);
  roadBandSnapInit = true; // seed the band from the road at the new point
  roadBandSnapAt = performance.now();
  booted = true; // a travel supersedes the boot placement
  camController.snapTo(world.localPos(physics.world), physics.headingDeg, physics.speedMs, store, frame);
  persist(true);
  void updatePlaceName(true);
  if (label) toast(`Driving in ${label}`);
  // Don't flash the "still loading — retrying" banner while background cells
  // finish streaming after the teleport.
  travelGraceUntil = performance.now() + 5000;
}

function presetTravel(p: { name: string; lng: number; lat: number }) {
  void travelTo(p.lng, p.lat, physics.headingDeg, p.name.replace(/^\S+\s/, ''));
}

{
  const wrap = $('presets');
  for (const p of PRESET_CITIES) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.textContent = p.name;
    b.setAttribute('aria-label', `Drive to ${p.name}`);
    b.addEventListener('click', () => presetTravel(p));
    wrap.appendChild(b);
  }
}

// ---------------------------------------------------------------- map picker
let pickerMap: InstanceType<MapLibreModule['Map']> | null = null;
let pickerMarker: InstanceType<MapLibreModule['Marker']> | null = null;
let pickerSel: { lng: number; lat: number } | null = null;

async function setPickerSelection(lng: number, lat: number) {
  pickerSel = { lng, lat };
  if (!pickerMap || !maplibregl) return;
  if (!pickerMarker) {
    pickerMarker = new maplibregl.Marker({ color: '#3fa9f5' }).setLngLat([lng, lat]).addTo(pickerMap);
  } else {
    pickerMarker.setLngLat([lng, lat]);
  }
  const btn = $('btnDriveHere') as HTMLButtonElement;
  btn.disabled = false;
  const label = $('pickerLabel');
  label.textContent = '📍 Finding place…';
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&accept-language=en&lat=${lat}&lon=${lng}`);
    if (res.ok) {
      const d = (await res.json()) as { display_name?: string };
      const name = d.display_name?.split(', ').slice(0, 3).join(', ');
      if (name && pickerSel && pickerSel.lng === lng && pickerSel.lat === lat) {
        label.textContent = `📍 ${name}`;
        return;
      }
    }
  } catch { /* fall through to coords */ }
  if (pickerSel && pickerSel.lng === lng && pickerSel.lat === lat) {
    label.textContent = `📍 ${lat.toFixed(4)}, ${lng.toFixed(4)}`;
  }
}

async function openMapPicker() {
  openModal('mapModal');
  const ll = currentLngLat();
  if (!pickerMap) {
    // Lazy load (08 task 8): MapLibre JS+CSS (~0.8 MB) only on first open.
    if (!maplibregl) {
      const [gl] = await Promise.all([
        import('maplibre-gl'),
        import('maplibre-gl/dist/maplibre-gl.css'),
      ]);
      gl.setWorkerUrl(workerUrl);
      maplibregl = gl;
    }
    pickerMap = new maplibregl.Map({
      container: 'pickerMap',
      style: STYLE_URL,
      center: [ll.lng, ll.lat],
      zoom: 13,
      attributionControl: { compact: true },
    });
    pickerMap.on('click', (e) => {
      void setPickerSelection(e.lngLat.lng, e.lngLat.lat);
    });
  } else {
    pickerMap.setCenter([ll.lng, ll.lat]);
  }
  window.setTimeout(() => pickerMap?.resize(), 60);
}

$('btnMapPicker').addEventListener('click', openMapPicker);
$('minimapWrap').addEventListener('click', openMapPicker);
$('btnDriveHere').addEventListener('click', () => {
  if (!pickerSel) return;
  const label = $('pickerLabel').textContent?.replace(/^📍\s*/, '') || undefined;
  closeModals();
  void travelTo(pickerSel.lng, pickerSel.lat, physics.headingDeg, label);
});

// ---------------------------------------------------------------- search UI
const searchInput = $('searchInput') as HTMLInputElement;
const searchResults = $('searchResults') as HTMLUListElement;
const searchStatus = $('searchStatus') as HTMLDivElement;
const clearBtn = $('searchClear') as HTMLButtonElement;

let abortCtl: AbortController | null = null;
let searchTimer = 0;
let activeResult = -1;
let currentResults: Place[] = [];

function renderResults() {
  searchResults.innerHTML = '';
  currentResults.forEach((r, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    if (i === activeResult) li.classList.add('active');
    const name = document.createElement('span');
    name.className = 'r-name';
    name.textContent = r.name;
    const sub = document.createElement('span');
    sub.className = 'r-sub';
    sub.textContent = r.sub;
    li.dataset.idx = String(i);
    li.append(name, sub);
    li.addEventListener('mouseenter', () => {
      // Hover must NOT re-render: replacing the row under the pointer breaks
      // the pending click/tap (element detached mid-gesture).
      if (activeResult === i) return;
      activeResult = i;
      searchResults.querySelectorAll('li').forEach((el) => el.classList.toggle('active', el === li));
    });
    searchResults.appendChild(li);
  });
}

// Delegate clicks so they survive list re-renders.
searchResults.addEventListener('click', (e) => {
  const li = (e.target as HTMLElement).closest('li[data-idx]');
  if (!li) return;
  const r = currentResults[Number((li as HTMLElement).dataset.idx)];
  if (r) selectPlace(r);
});

function selectPlace(r: Place) {
  searchResults.innerHTML = '';
  currentResults = [];
  activeResult = -1;
  searchInput.value = '';
  clearBtn.hidden = true;
  searchStatus.hidden = true;
  void travelTo(r.lng, r.lat, physics.headingDeg, r.name);
}

async function runSearch(q: string) {
  abortCtl?.abort();
  abortCtl = new AbortController();
  searchStatus.hidden = false;
  searchStatus.textContent = 'Searching…';
  try {
    const results = await searchPlaces(q, abortCtl.signal);
    if (abortCtl.signal.aborted) return;
    currentResults = results;
    activeResult = results.length ? 0 : -1;
    searchStatus.hidden = results.length > 0;
    if (!results.length) searchStatus.textContent = 'No places found — try a city name.';
    renderResults();
  } catch {
    if (abortCtl.signal.aborted) return;
    searchStatus.textContent = 'Search is unreachable right now — use a preset city below.';
  }
}

searchInput.addEventListener('input', () => {
  clearBtn.hidden = searchInput.value.length === 0;
  window.clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  if (q.length < 2) {
    abortCtl?.abort();
    currentResults = [];
    renderResults();
    searchStatus.hidden = true;
    return;
  }
  searchTimer = window.setTimeout(() => void runSearch(q), 300);
});
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { activeResult = Math.min(currentResults.length - 1, activeResult + 1); renderResults(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { activeResult = Math.max(0, activeResult - 1); renderResults(); e.preventDefault(); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    if (currentResults[activeResult]) selectPlace(currentResults[activeResult]);
  } else if (e.key === 'Escape') {
    searchResults.innerHTML = '';
    currentResults = [];
    searchInput.blur();
  }
});
clearBtn.addEventListener('click', () => {
  searchInput.value = '';
  clearBtn.hidden = true;
  currentResults = [];
  renderResults();
  searchStatus.hidden = true;
  searchInput.focus();
});
$('searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (currentResults[activeResult]) selectPlace(currentResults[activeResult]);
});

// ---------------------------------------------------------------- toolbar + modals
function setMutedIcon() {
  const btn = $('btnSound');
  btn.textContent = audio.muted ? '🔇' : '🔊';
  btn.classList.toggle('off', audio.muted);
}
setMutedIcon();
$('btnSound').addEventListener('click', () => {
  audio.ensure();
  audio.setMuted(!audio.muted);
  setMutedIcon();
  toast(audio.muted ? 'Sound off' : 'Sound on');
});

function setRoadLock(v: boolean, announce = false, persist = true) {
  physics.roadLock = v;
  if (persist) {
    localStorage.setItem('md_roadlock', v ? '1' : '0');
    // Mark the post-change rule on every real toggle, so a player who touches
    // the setting after migration is never re-migrated (handoff 35 §2).
    localStorage.setItem('md_roadlock_v', '2');
  }
  const b = $('btnRoadLock');
  b.classList.toggle('off', !v);
  b.setAttribute('aria-pressed', String(v));
  if (announce) toast(v ? 'Road lock on — the car stays on roads' : 'Road lock off — free driving anywhere');
}
$('btnRoadLock').addEventListener('click', () => setRoadLock(!physics.roadLock, true));
// Init: do not persist the resolved value when a session-only URL override is
// active (params.get('roadlock') !== null).
setRoadLock(physics.roadLock, false, !roadLockOverrideActive);

$('btnLocate').addEventListener('click', () => {
  if (!navigator.geolocation) { toast('Geolocation is not available in this browser.'); return; }
  toast('Finding your location…');
  navigator.geolocation.getCurrentPosition(
    (pos) => void travelTo(pos.coords.longitude, pos.coords.latitude, physics.headingDeg, 'your location'),
    () => toast('Location permission denied — use search or a preset city.'),
    { timeout: 8000 },
  );
});

const CAM_LABELS: Record<string, string> = { chase: 'GTA driving camera', top: 'Top-down map camera', low: 'Low street camera' };
function cycleCamera() {
  const mode = camController.cycle();
  camController.snapTo(world.localPos(physics.world), physics.headingDeg, physics.speedMs, store, frame);
  persist(true);
  toast(CAM_LABELS[mode]);
}
$('btnCamera').addEventListener('click', cycleCamera);

function openModal(id: string) { $(id).hidden = false; }
function closeModals() {
  for (const id of ['garageModal', 'helpModal', 'creditsModal', 'mapModal']) $(id).hidden = true;
}
$('btnGarage').addEventListener('click', () => { buildGarage(); openModal('garageModal'); });
$('btnHelp').addEventListener('click', () => openModal('helpModal'));
$('btnCredits').addEventListener('click', () => openModal('creditsModal'));
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeModals));
for (const id of ['garageModal', 'helpModal', 'creditsModal', 'mapModal']) {
  $(id).addEventListener('click', (e) => { if (e.target === $(id)) closeModals(); });
}

function buildGarage() {
  const list = $('carList');
  list.innerHTML = '';
  for (const car of CARS) {
    const unlocked = carUnlocked(car);
    const card = document.createElement('button');
    card.className = 'car-card' + (car.id === carId ? ' selected' : '') + (unlocked ? '' : ' locked');
    const img = document.createElement('img');
    img.src = `${import.meta.env.BASE_URL}${car.preview}`;
    img.alt = car.name;
    img.loading = 'lazy';
    const name = document.createElement('div');
    name.className = 'car-name';
    name.textContent = car.name;
    const desc = document.createElement('div');
    desc.className = 'car-desc';
    desc.textContent = car.desc;
    // Handling in plain words from the same CarDef stats physics uses
    // (07 §4.1): top speed derives from the top-speed multiplier,
    // grip wording is the car's steering-feel text. No invented stats.
    const stats = document.createElement('div');
    stats.className = 'car-stats';
    const topKmh = Math.round(car.handling.topSpeedMps * 3.6);
    stats.textContent = `Top speed about ${topKmh} km/h · Acceleration: ${car.accelWord} · Grip: ${car.steeringFeel}`;
    card.append(img, name, desc, stats);
    if (!unlocked) {
      const lock = document.createElement('div');
      lock.className = 'car-lock';
      lock.textContent = `Locked — complete ${car.unlockTrips} trips to unlock`;
      card.appendChild(lock);
    }
    const credit = document.createElement('div');
    credit.className = 'car-credit';
    credit.textContent = car.credit;
    card.appendChild(credit);
    card.addEventListener('click', () => {
      if (!carUnlocked(car)) {
        toast(`Locked — complete ${car.unlockTrips} trips to unlock the ${car.name}`);
        return;
      }
      carId = car.id;
      physics.setHandling(car.handling);
      persist(true);
      void carModel.load(car).then(() => {
        if (paint) carModel.setPaint(paint);
        buildGarage();
      });
      toast(`${car.name} — ready to drive`);
    });
    list.appendChild(card);
  }

  const row = $('paintRow');
  row.innerHTML = '';
  for (const p of PAINT_COLORS) {
    const b = document.createElement('button');
    b.className = 'swatch' + (p.hex === null ? ' original' : '') + ((p.hex ?? null) === paint ? ' selected' : '');
    if (p.hex) b.style.background = p.hex;
    b.title = p.name;
    b.setAttribute('aria-label', `Paint: ${p.name}`);
    b.addEventListener('click', () => {
      paint = p.hex;
      carModel.setPaint(p.hex);
      persist(true);
      buildGarage();
    });
    row.appendChild(b);
  }
  const label = document.createElement('span');
  label.className = 'paint-label';
  label.textContent = '“Original” = the factory colour from the model.';
  row.appendChild(label);
}

// quality select (help modal)
{
  const sel = $('qualitySel') as HTMLSelectElement | null;
  if (sel) {
    sel.value = quality.level;
    sel.addEventListener('change', () => {
      const level = sel.value as QualityLevel;
      quality = qualitySettings(level);
      saveQuality(level);
      world.applyQuality(quality);
      toast(`Graphics quality: ${level}`);
    });
  }
}

// keyboard UI shortcuts
window.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if (e.key === 'Escape') { closeModals(); return; }
  if (typing) return;
  if (e.key === 'c' || e.key === 'C') cycleCamera();
  if (e.key === 'p' || e.key === 'P') void setRenderMode(renderMode === 'photo' ? 'game' : 'photo');
  if (e.key === 'h' || e.key === 'H') openModal('helpModal');
});

// touch controls
input.bindHold($('tcLeft'), (d) => { input.state.left = d; });
input.bindHold($('tcRight'), (d) => { input.state.right = d; });
input.bindHold($('tcGas'), (d) => { input.state.accelerate = d; });
input.bindHold($('tcBrake'), (d) => { input.state.brake = d; });
input.bindHold($('tcHand'), (d) => { input.state.handbrake = d; });
input.onFirstInput = () => audio.ensure();
input.attach();

// The camera always follows the car; wheel only adjusts chase distance.
world.domElement.addEventListener('wheel', (e) => {
  camController.distBias = Math.max(-3, Math.min(16, camController.distBias + (e.deltaY > 0 ? 1.2 : -1.2)));
}, { passive: true });

// ---------------------------------------------------------------- HUD
let hudTimer = 0;
let fps = 0;
let fpsFrames = 0;
let fpsLast = performance.now();
function updateHud() {
  const kmh = Math.round(Math.abs(physics.speedMs) * 3.6);
  speedValue.textContent = String(kmh);
  gearValue.textContent = physics.speedMs > 0.5 ? 'D' : physics.speedMs < -0.5 ? 'R' : 'N';
  const off = !physics.onRoad;
  surfaceValue.textContent = off ? 'off-road' : 'road';
  surfaceValue.classList.toggle('offroad', off);
  fpsValue.textContent = `${Math.round(fps)} FPS`;
}

function nearestRoadHeight(ys: number[], referenceY: number): number {
  return ys.reduce((a, b) => (Math.abs(b - referenceY) < Math.abs(a - referenceY) ? b : a), ys[0]);
}

/** Road-consistent height for the 10 Hz grade sampler. Uses the nearest drawn
 * surface to the current seat, never the highest ribbon and never raw DSM. */
function roadOrTerrainHeight(w: GroundPoint, referenceY: number | null): number | null {
  if (world.mode === 'game') {
    const local = world.localPos(w);
    const fromY = (referenceY ?? world.groundY) + 80;
    const ys = world.roadHeightsAt(local.x, local.z, fromY);
    if (ys.length) return nearestRoadHeight(ys, referenceY ?? ys[0]);
  }
  return world.terrainHeightAt(w);
}

function updateRoadGrade(dt: number) {
  roadGradeTimer += dt;
  if (roadGradeTimer < 0.1 && roadGradeSlope !== null) {
    physics.roadGrade = roadGradeSlope;
    return;
  }
  const elapsed = Math.max(0.001, roadGradeTimer);
  roadGradeTimer = 0;
  const rad = (physics.headingDeg * Math.PI) / 180;
  const fx = Math.sin(rad), fy = Math.cos(rad);
  const ref = carVisualY ?? roadProbeY ?? world.terrainHeightAt(physics.world);
  const here = roadProbeY ?? roadOrTerrainHeight(physics.world, ref);
  const ahead = roadOrTerrainHeight({ x: physics.world.x + fx * 4, y: physics.world.y + fy * 4 }, here ?? ref);
  const behind = roadOrTerrainHeight({ x: physics.world.x - fx * 4, y: physics.world.y - fy * 4 }, here ?? ref);
  if (ahead !== null && behind !== null) {
    // A junction must not become an impulse. Real hills (including the >20%
    // Rue Monge fixture) remain well inside this sanity bound.
    const raw = Math.max(-0.5, Math.min(0.5, (ahead - behind) / 8));
    const alpha = 1 - Math.exp(-elapsed * 5);
    roadGradeSlope = roadGradeSlope === null ? raw : roadGradeSlope + (raw - roadGradeSlope) * alpha;
  }
  physics.roadGrade = roadGradeSlope;
}

// ---------------------------------------------------------------- main loop
let lastTime = performance.now();
let accumulator = 0;
const STEP = 1 / 120;
let minimapTimer = 0;
let persistTimer = 0;

function mainLoop(now: number) {
  requestAnimationFrame(mainLoop);
  fpsFrames++;
  if (now - fpsLast >= 500) {
    fps = (fpsFrames * 1000) / (now - fpsLast);
    fpsFrames = 0;
    fpsLast = now;
  }
  let dt = (now - lastTime) / 1000;
  lastTime = now;
  if (dt > 0.1) dt = 0.1;
  if (document.hidden) return;

  updateRoadGrade(dt);
  accumulator += dt;
  let iter = 0;
  while (accumulator >= STEP && iter < 20) {
    if (booted) physics.step(STEP, input.state, store, demo, undefined);
    // WD-05 explainer (07 §4.4, handoff 35 §3): once per save profile, only
    // on a real road-lock revert, never on boot/settings/toggle or buildings.
    if (physics.roadLockBlockedThisStep && !roadLockExplained) {
      toast('Road lock is on, so the car stays on roads. Turn it off any time to drive anywhere.');
      roadLockExplained = true;
      localStorage.setItem(ROADLOCK_EXPLAINED_KEY, '1');
    }
    accumulator -= STEP;
    iter++;
  }
  if (iter >= 20) accumulator = 0;

  const carLocal = world.localPos(physics.world);
  // Sit on the road mesh actually drawn from the world-locked worker lattice.
  // Probed at 10 Hz: nearest surface to the current seat, then bounded vertical
  // motion. Boot/travel seeding is the only immediate placement path.
  roadProbeTimer += dt;
  if (roadProbeTimer >= 0.1 || roadProbeY === null) {
    const ys = world.mode === 'game' ? world.roadHeightsAt(carLocal.x, carLocal.z, carLocal.y + 60) : [];
    // Prefer the highest drawn surface within 3.5 m of the car, not simply
    // the nearest: stacked ribbons at a junction can sit ~1 m apart, and the
    // visible road is the top one. A bridge deck 4.5 m overhead stays out of
    // the band, so a car under it keeps the road below. Outside the band fall
    // back to the nearest surface (odd geometry).
    let pick: number | null = null;
    if (ys.length) {
      if (roadBandSnapInit) {
        // A boot snap or travelTo lands on a road, but carVisualY can still
        // hold the DEM/ground height from before the snap. Seed from the road
        // the snap selected (road-id-tagged mesh) and seat there immediately:
        // a deck 18 m above the old reference would otherwise fall outside the
        // 3.5 m band and the car would sit on the lower road (QA handoff 43
        // section 9). Filtering by road id keeps a snap onto a lower road under
        // a bridge on that lower road. Wait briefly for that road's chunk to
        // build instead of seeding from a lower road that happens to be ready.
        const info = world.streamInfo();
        const allReady = info.desired > 0 && info.ready + info.failed.length >= info.desired;
        if (allReady || performance.now() - roadBandSnapAt > 20000) {
          const dem = world.heightAtGame(physics.world);
          const top = ys.reduce((a, b) => Math.max(a, b), ys[0]);
          // Prefer the exact road selected by snapToRoad. Bridge ribbons carry
          // a negative visual id, so use the same signed identity. This avoids
          // seeding a lower road onto an overhead deck merely because it is
          // high, and keeps a lower-road snap under that deck (handoff 52).
          const signedRoadId = snappedRoadIsBridge ? -snappedRoadId : snappedRoadId;
          const exact = snappedRoadId >= 0
            ? world.roadHeightsForRoadAt(carLocal.x, carLocal.z, carLocal.y + 80, signedRoadId)
            : [];
          if (exact.length) {
            pick = nearestRoadHeight(exact, dem ?? exact[0]);
          } else {
            // Fallback for a mesh that has not uploaded yet: a surface >10 m
            // above terrain is a deck; otherwise choose the terrain-nearest.
            const deckHigh = snappedRoadIsBridge || (dem !== null && top - dem > 10);
            pick = deckHigh || dem === null
              ? top
              : nearestRoadHeight(ys, dem);
          }
          carVisualY = pick + 0.03;
          roadBandSnapInit = false;
        }
      } else {
        const ref = carVisualY ?? world.terrainHeightAt(physics.world) ?? ys[0];
        // Follow the nearest appropriate drawn surface to the CURRENT seat.
        // Duplicate segments are gone, so there is no reason to prefer a
        // higher ribbon; a bridge deck overhead is never the nearest surface
        // while the car is correctly driving on the lower road (handoff 52).
        pick = nearestRoadHeight(ys, ref);
      }
    }
    roadProbeY = pick;
    roadProbeTimer = 0;
  }
  const roadY = roadProbeY;
  // No drawn road under the car (off-road, or the chunk is still building):
  // use the street-level terrain sampler, NOT the raw DEM. The DEM is a DSM
  // that includes rooftops; at the default Paris spawn the raw value is the
  // Louvre roof, ~9 m above the street, and the car floated up into façades.
  const carElev =
    roadY === null
      ? (world.terrainHeightAt(physics.world) ?? world.heightAtGame(physics.world))
      : roadY + 0.03;
  if (carElev !== null) {
    if (carVisualY === null) {
      carVisualY = carElev; // explicit boot/travel initialization only
    } else {
      // Bounded vertical motion, including enough rise rate for a genuine
      // climb at the current speed. Never snap upward to a new candidate;
      // world-locked geometry and nearest-surface selection remove the need
      // for the old instant-up/slow-down asymmetry.
      const frameDt = Math.max(dt, 0.001);
      const gradeRate = Math.abs(physics.speedMs) * Math.min(0.5, Math.abs(roadGradeSlope ?? 0));
      const riseRate = 12 + gradeRate;
      const fallRate = 18 + gradeRate * 2;
      const blend = 1 - Math.exp(-frameDt * 14);
      const wanted = (carElev - carVisualY) * blend;
      const step = Math.max(-fallRate * frameDt, Math.min(riseRate * frameDt, wanted));
      carVisualY += step;
    }
    carLocal.y = carVisualY;
  } else if (carVisualY !== null) {
    carLocal.y = carVisualY;
  }
  carModel.group.position.copy(carLocal);
  carModel.group.rotation.y = Math.PI - (physics.headingDeg * Math.PI) / 180;
  // Road-consistent pitch: the same smoothed grade used by physics, never a
  // separate raw-rooftop DEM slope that could make the body buck on the spot.
  {
    const targetPitch = world.mode === 'game' && roadGradeSlope !== null ? -Math.atan(roadGradeSlope) : 0;
    const kp = Math.min(1, Math.max(dt, 0.001) * 6);
    carModel.group.rotation.x += (targetPitch - carModel.group.rotation.x) * kp;
  }
  carModel.setHeadlights(world.nightFactor);
  carModel.updateVisual(dt, physics.speedMs, physics.steerVis);

  world.update(physics.world, carLocal, physics.headingDeg, dt);
  camController.update(dt, carLocal, physics.headingDeg, physics.speedMs, store, frame);
  world.render();

  audio.update(
    physics.speedMs,
    input.state.accelerate ? 1 : 0,
    input.state.handbrake && Math.abs(physics.speedMs) > 5,
  );

  hudTimer += dt;
  if (hudTimer > 0.1) {
    hudTimer = 0;
    updateHud();
  }
  minimapTimer += dt;
  if (minimapTimer > 0.1) {
    minimapTimer = 0;
    minimap.draw(physics.world, physics.headingDeg, fps);
  }
  persistTimer += dt;
  if (persistTimer > 1) {
    persistTimer = 0;
    persist();
    void updatePlaceName();
  }
}

window.addEventListener('resize', () => world.resize());
document.addEventListener('visibilitychange', () => {
  lastTime = performance.now();
  accumulator = 0;
  if (document.hidden) persist(true);
});
window.addEventListener('beforeunload', () => persist(true));

// ---------------------------------------------------------------- debug bridge (screenshots/tests)
interface MapDriveDebug {
  teleport: (lng: number, lat: number, headingDeg?: number) => Promise<void>;
  setCar: (id: string) => void;
  setZoomBias: (v: number) => void;
  setRoadLock: (v: boolean) => void;
  setRenderMode: (mode: RenderMode) => Promise<boolean>;
  state: () => Record<string, unknown>;
  map: unknown;
}
// Whole bridge lives behind the build-time flag: in the release build the
// statement below is compiled out, so window.__mapDrive never exists and no
// setCar/teleport/state harness surface ships (QA handoff 34 R1, handoff 35).
if (DEBUG_SURFACE) (window as unknown as { __mapDrive: MapDriveDebug }).__mapDrive = {
  teleport: async (lng, lat, headingDeg = 0) => {
    await travelTo(lng, lat, headingDeg);
  },
  setCar: (id: string) => {
    // Debug/test harness surface (window.__mapDrive, used by the CG
    // probes): switches car including its handling profile WITHOUT the
    // garage trip lock. The player-facing garage click path enforces
    // carUnlocked(); this bridge is not reachable from normal play.
    const def = carDefById(id);
    carId = def.id;
    physics.setHandling(def.handling);
    void carModel.load(def).then(() => { if (paint) carModel.setPaint(paint); });
  },
  setZoomBias: (v: number) => { camController.distBias = v; },
  setRoadLock: (v: boolean) => setRoadLock(v),
  setRenderMode: (mode: RenderMode) => setRenderMode(mode),
  state: () => ({
    // `world` kept for back-compat with existing probes; it is now the
    // anchor-local ground point (true metres). Prefer `ground` + `frame`.
    world: physics.world,
    ground: physics.world,
    frame: { epoch: frame.epoch, anchorLng: frame.anchorLng, anchorLat: frame.anchorLat },
    headingDeg: physics.headingDeg,
    speedMs: physics.speedMs,
    steerVis: physics.steerVis,
    onRoad: physics.onRoad,
    roadLock: physics.roadLock,
    roadLockExplained,
    camMode: camController.mode,
    carId,
    trips,
    carUnlocked: carUnlocked(carDefById(carId)),
    handling: { ...carDefById(carId).handling },
    paint,
    renderMode,
    photoStatus: world.photoStatus,
    photoGroundY: Math.round(world.photoGroundY * 100) / 100,
    groundY: Math.round(world.groundY * 100) / 100,
    elevationAtCar: (() => { const h = world.heightAtGame(physics.world); return h === null ? null : Math.round(h * 10) / 10; })(),
    carY: Math.round(carModel.group.position.y * 100) / 100,
    carVisualY: carVisualY === null ? null : Math.round(carVisualY * 100) / 100,
    roadProbeY: roadProbeY === null ? null : Math.round(roadProbeY * 100) / 100,
    roadHitY: (() => { const p = carModel.group.position; const h = world.roadHeightAt(p.x, p.z, p.y + 60); return h === null ? null : Math.round(h * 100) / 100; })(),
    roadLayers: (() => { const p = carModel.group.position; return world.roadHeightsAt(p.x, p.z, p.y + 60).length; })(),
    roadSegs: store.allRoadSegments().length,
    buildings: store.allBuildings().length,
    nearestRoadM: (() => { const n = store.nearestRoad(physics.world); return n ? Math.round(n.dist * 10) / 10 : null; })(),
    bootSnapped,
    bootSnapGround,
    bootClear,
    snappedRoadId,
    snappedRoadIsBridge,
    ejectCount: physics.ejectCount,
    roadSpreadY: (() => {
      const p = carModel.group.position;
      const ys = world.roadHeightsAt(p.x, p.z, p.y + 60);
      if (!ys.length) return null;
      return Math.round((Math.max(...ys) - Math.min(...ys)) * 100) / 100;
    })(),
    roadMeshes: world.lastRoadMeshCount,
    camY: Math.round(camController.camera.position.y * 100) / 100,
    nightFactor: Math.round(world.nightFactor * 100) / 100,
    trafficCount: world.traffic?.agentCount ?? 0,
    hasGoogleKey: !!photoKey,
    demo,
    fps: Math.round(fps),
    lngLat: currentLngLat(),
    kmh: Math.round(Math.abs(physics.speedMs) * 3.6),
    odomM: Math.round(physics.odometerM * 100) / 100,
    stream: world.streamInfo(),
  }),
  map: null,
};

updateHud();
void updatePlaceName(true);
if (params.get('garage') === '1') {
  buildGarage();
  openModal('garageModal');
}
requestAnimationFrame(mainLoop);
