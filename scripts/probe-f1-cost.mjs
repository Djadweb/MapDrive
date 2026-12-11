// F1 physics-step cost probe (QA ruling 1 bound 2).
// Assembles the Tokyo Shibuya 3x3 block with the production assembly into a
// real OsmStore, then times (a) the enforceMovement check call
// (isNearRoad + insideBuilding) and (b) VehiclePhysics.step at fixed dt,
// >=1000 reps each, pre-fix vs post-fix with the identical probe.
// Compile first (from project root):
//   pnpm exec tsc src/map-data/cellAssembly.ts src/vehicle/physics.ts --ignoreConfig --outDir .tmp-f1asm --module commonjs --target es2022 --skipLibCheck --esModuleInterop
//   (+ {"type":"commonjs"} package.json inside .tmp-f1asm/)
// Run: node scripts/probe-f1-cost.mjs <label:pre|post> <logPath>
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');
const { OsmStore } = require('../.tmp-f1asm/map-data/osm.js');
const { VehiclePhysics } = require('../.tmp-f1asm/vehicle/physics.js');

const [label, logPath] = process.argv.slice(2);
if (!label || !logPath) { console.error('usage: node scripts/probe-f1-cost.mjs <pre|post> <logPath>'); process.exit(2); }
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
function log(s) { console.log(s); lines.push(s); }
function stats(arr) {
  const a = [...arr].sort((x, y) => x - y);
  const sum = a.reduce((s, x) => s + x, 0);
  return { p50: a[Math.floor(a.length / 2)], p95: a[Math.floor(a.length * 0.95)], max: a[a.length - 1], mean: sum / a.length };
}
function fmt(s) { return `p50=${s.p50.toFixed(4)}ms p95=${s.p95.toFixed(4)}ms mean=${s.mean.toFixed(4)}ms max=${s.max.toFixed(4)}ms`; }

const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-F1-cost/1.0' }, signal: AbortSignal.timeout(30000) })).json();
const template = tj.tiles[0];
const cache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (cache.has(k)) return cache.get(k);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-F1-cost/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
  cache.set(k, raw); return raw;
}
const frame = new GeoFrame(139.7005723, 35.6594821, 1); // Shibuya Scramble anchor
const store = new OsmStore(frame);
let ingested = 0;
for (let cx = -1; cx <= 1; cx++) {
  for (let cy = -1; cy <= 1; cy++) {
    const range = cellTileRange(frame, cx, cy);
    const raws = [];
    for (let tx = range.tx0; tx <= range.tx1; tx++)
      for (let ty = range.ty0; ty <= range.ty1; ty++)
        raws.push(await getTile(range.z, tx, ty));
    if (store.ingestCell(assembleCell(frame, cx, cy, raws))) ingested++;
  }
}
const segs = store.allRoadSegments();
const blds = store.allBuildings();
log(`LABEL ${label} denseCell=tokyo-shibuya-3x3 ingestedCells=${ingested} roadSegments=${segs.length} buildings=${blds.length}`);

// scenario points
const longest = segs.reduce((best, s) => {
  const L = Math.hypot(s.bx - s.ax, s.by - s.ay);
  return L > (best?.L ?? -1) ? { s, L } : best;
}, null);
const onRoadPt = { x: (longest.s.ax + longest.s.bx) / 2, y: (longest.s.ay + longest.s.by) / 2 };
const segHeading = ((Math.atan2(longest.s.bx - longest.s.ax, longest.s.by - longest.s.ay) * 180) / Math.PI + 360) % 360;
// off-road worst case: grid-search a point with isNearRoad=false and many segment midpoints within 400m
let offPt = null, offCount = -1;
for (let gx = -450; gx <= 450; gx += 25) {
  for (let gy = -450; gy <= 450; gy += 25) {
    const p = { x: gx, y: gy };
    if (store.isNearRoad(p)) continue;
    let c = 0;
    for (const s of segs) { const mx = (s.ax + s.bx) / 2 - p.x, my = (s.ay + s.by) / 2 - p.y; if (mx * mx + my * my <= 400 * 400) c++; }
    if (c > offCount) { offCount = c; offPt = p; }
  }
}
log(`SCENARIO onRoadPt=${JSON.stringify(onRoadPt)} segId=${longest.s.roadId} segHeading=${segHeading.toFixed(1)} offRoadPt=${JSON.stringify(offPt)} segsWithin400mOfOffPt=${offCount}`);

// (a) raw check cost: isNearRoad + insideBuilding, 1000 reps each scenario
for (const [name, p] of [['onroad', onRoadPt], ['offroad-worst', offPt]]) {
  store.isNearRoad(p); store.insideBuilding(p); // warm index
  const times = [];
  for (let i = 0; i < 1000; i++) {
    const t0 = performance.now();
    store.isNearRoad(p);
    store.insideBuilding(p);
    times.push(performance.now() - t0);
  }
  log(`CHECKCOST ${label} ${name} n=1000 ${fmt(stats(times))}`);
}

// (a2) building-only substep check cost (runs every substep post-fix)
for (const [name, p] of [['onroad', onRoadPt], ['offroad-worst', offPt]]) {
  const times = [];
  for (let i = 0; i < 1000; i++) {
    const t0 = performance.now();
    store.insideBuilding(p);
    times.push(performance.now() - t0);
  }
  log(`INSIDEONLY ${label} ${name} n=1000 ${fmt(stats(times))}`);
}

// (b) physics.step cost at 8 m/s on-road, reset each rep, 1000 reps
{
  const phys = new VehiclePhysics({ ...onRoadPt }, segHeading, true);
  const input = { accelerate: true, brake: false, left: false, right: false, handbrake: false };
  const times = [];
  for (let i = 0; i < 1000; i++) {
    phys.world = { ...onRoadPt }; phys.speedMs = 8; phys.headingDeg = segHeading;
    const t0 = performance.now();
    phys.step(1 / 120, input, store, false, undefined);
    times.push(performance.now() - t0);
  }
  log(`STEPCOST ${label} at8ms n=1000 ${fmt(stats(times))}`);
}

// (c) 20-step frame block (main loop iteration cap) at 54 m/s from onRoadPt, 100 blocks, reset per block
{
  const phys = new VehiclePhysics({ ...onRoadPt }, segHeading, true);
  const input = { accelerate: false, brake: false, left: false, right: false, handbrake: false };
  const times = [];
  for (let i = 0; i < 100; i++) {
    phys.world = { ...onRoadPt }; phys.speedMs = 54; phys.headingDeg = segHeading; phys.surfaceCap = 55;
    const t0 = performance.now();
    for (let k = 0; k < 20; k++) phys.step(1 / 120, input, store, false, undefined);
    times.push(performance.now() - t0);
  }
  log(`BLOCK20 ${label} at54ms n=100 ${fmt(stats(times))} (acceptance bound: <5ms total)`);
}
// (d) 20-step block off-road worst point at 9 m/s
{
  const phys = new VehiclePhysics({ ...offPt }, 0, false);
  const input = { accelerate: true, brake: false, left: false, right: false, handbrake: false };
  const times = [];
  for (let i = 0; i < 100; i++) {
    phys.world = { ...offPt }; phys.speedMs = 9; phys.headingDeg = 0;
    const t0 = performance.now();
    for (let k = 0; k < 20; k++) phys.step(1 / 120, input, store, false, undefined);
    times.push(performance.now() - t0);
  }
  log(`BLOCK20 ${label} offroad9ms n=100 ${fmt(stats(times))} (acceptance bound: <5ms total)`);
}

fs.writeFileSync(logPath, lines.join('\n') + '\n');
log('COST DONE');
