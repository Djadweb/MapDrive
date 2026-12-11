// F1 P2 condition (handoff 23): BLOCK20-equivalent physics-step cost on an
// INFILL-LOADED Paris store â€” the probe-f1-parisdiag 5x5 Paris replica
// (production assembly + worker-style generateInfillBuildings per cell),
// exact list sizes printed. Same metrics/scenarios as probe-f1-cost.mjs
// (Tokyo mapped-only) plus DEPTHONLY (store.buildingDepth, the actual
// per-substep call in final physics). Bound (handoff 23): BLOCK20 p50/p95
// under 5 ms; single-sample max reported, not hidden. Evidence run only:
// if p95 exceeds the bound, file the numbers â€” no optimisation in this task.
// Compile first:
//   pnpm exec tsc src/map-data/cellAssembly.ts src/vehicle/physics.ts src/world/infill.ts --ignoreConfig --outDir .tmp-f1asm --module commonjs --target es2022 --skipLibCheck --esModuleInterop
//   (+ {"type":"commonjs"} package.json inside .tmp-f1asm/)
// Run: node scripts/probe-f1-cost-infill.mjs <logPath>
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');
const { OsmStore } = require('../.tmp-f1asm/map-data/osm.js');
const { VehiclePhysics } = require('../.tmp-f1asm/vehicle/physics.js');
const { generateInfillBuildings } = require('../.tmp-f1asm/world/infill.js');
const [logPath] = process.argv.slice(2);
if (!logPath) { console.error('usage: node scripts/probe-f1-cost-infill.mjs <logPath>'); process.exit(2); }
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
function log(s) { console.log(s); lines.push(s); }
function stats(arr) {
  const a = [...arr].sort((x, y) => x - y);
  const sum = a.reduce((s, x) => s + x, 0);
  return { p50: a[Math.floor(a.length / 2)], p95: a[Math.floor(a.length * 0.95)], max: a[a.length - 1], mean: sum / a.length };
}
function fmt(s) { return `p50=${s.p50.toFixed(4)}ms p95=${s.p95.toFixed(4)}ms mean=${s.mean.toFixed(4)}ms max=${s.max.toFixed(4)}ms`; }

const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-F1-cost-infill/1.0' }, signal: AbortSignal.timeout(30000) })).json();
const template = tj.tiles[0];
const cache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (cache.has(k)) return cache.get(k);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-F1-cost-infill/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
  cache.set(k, raw); return raw;
}
const frame = new GeoFrame(2.3522, 48.8566, 1); // Paris anchor (parisdiag replica frame)
const store = new OsmStore(frame);
let ingested = 0, infillTotal = 0, mappedTotal = 0;
for (let cx = -2; cx <= 2; cx++) {
  for (let cy = -2; cy <= 2; cy++) {
    const range = cellTileRange(frame, cx, cy);
    const raws = [];
    for (let tx = range.tx0; tx <= range.tx1; tx++)
      for (let ty = range.ty0; ty <= range.ty1; ty++)
        raws.push(await getTile(range.z, tx, ty));
    const cell = assembleCell(frame, cx, cy, raws);
    mappedTotal += cell.buildings.length;
    const infill = generateInfillBuildings(cell.roads, cell.buildings, cell.places, cx, cy, cell.parkPolys ?? [])
      .map((ib) => ({ id: ib.id, kind: ib.kind, heightM: ib.heightM, polygon: ib.polygon, minX: ib.minX, maxX: ib.maxX, minY: ib.minY, maxY: ib.maxY }));
    infillTotal += infill.length;
    if (store.ingestCell({ ...cell, infill })) ingested++;
  }
}
const segs = store.allRoadSegments();
const blds = store.allBuildings();
log(`LABEL infill-paris-5x5 ingestedCells=${ingested} roadSegments=${segs.length} buildings=${blds.length} (mapped=${mappedTotal} infill=${infillTotal})`);

const longest = segs.reduce((best, s) => {
  const L = Math.hypot(s.bx - s.ax, s.by - s.ay);
  return L > (best?.L ?? -1) ? { s, L } : best;
}, null);
const onRoadPt = { x: (longest.s.ax + longest.s.bx) / 2, y: (longest.s.ay + longest.s.by) / 2 };
const segHeading = ((Math.atan2(longest.s.bx - longest.s.ax, longest.s.by - longest.s.ay) * 180) / Math.PI + 360) % 360;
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

for (const [name, p] of [['onroad', onRoadPt], ['offroad-worst', offPt]]) {
  store.isNearRoad(p); store.insideBuilding(p); store.buildingDepth(p);
  const times = [];
  for (let i = 0; i < 1000; i++) {
    const t0 = performance.now();
    store.isNearRoad(p);
    store.insideBuilding(p);
    times.push(performance.now() - t0);
  }
  log(`CHECKCOST infill ${name} n=1000 ${fmt(stats(times))}`);
}
for (const [name, p] of [['onroad', onRoadPt], ['offroad-worst', offPt]]) {
  const times = [];
  for (let i = 0; i < 1000; i++) {
    const t0 = performance.now();
    store.insideBuilding(p);
    times.push(performance.now() - t0);
  }
  log(`INSIDEONLY infill ${name} n=1000 ${fmt(stats(times))}`);
}
for (const [name, p] of [['onroad', onRoadPt], ['offroad-worst', offPt]]) {
  const times = [];
  for (let i = 0; i < 1000; i++) {
    const t0 = performance.now();
    store.buildingDepth(p);
    times.push(performance.now() - t0);
  }
  log(`DEPTHONLY infill ${name} n=1000 ${fmt(stats(times))}`);
}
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
  log(`STEPCOST infill at8ms n=1000 ${fmt(stats(times))}`);
}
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
  log(`BLOCK20 infill at54ms n=100 ${fmt(stats(times))} (bound: p50/p95 <5ms)`);
}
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
  log(`BLOCK20 infill offroad9ms n=100 ${fmt(stats(times))} (bound: p50/p95 <5ms)`);
}
fs.writeFileSync(logPath, lines.join('\n') + '\n');
log('COST-INFILL DONE');
