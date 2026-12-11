// Diagnose Paris-anchor wedge: is the snapped car inside a footprint?
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');
const { OsmStore } = require('../.tmp-f1asm/map-data/osm.js');
const { generateInfillBuildings } = require('../.tmp-f1asm/world/infill.js');
const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-F1-parisdiag/1.0' }, signal: AbortSignal.timeout(30000) })).json();
const template = tj.tiles[0];
const cache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (cache.has(k)) return cache.get(k);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-F1-parisdiag/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
  cache.set(k, raw); return raw;
}
const frame = new GeoFrame(2.3522, 48.8566, 1);
const store = new OsmStore(frame);
let allBuildings = [];
const retainedCells = [];
for (let cx = -2; cx <= 2; cx++) {
  for (let cy = -2; cy <= 2; cy++) {
    const range = cellTileRange(frame, cx, cy);
    const raws = [];
    for (let tx = range.tx0; tx <= range.tx1; tx++)
      for (let ty = range.ty0; ty <= range.ty1; ty++)
        raws.push(await getTile(range.z, tx, ty));
    const cell = assembleCell(frame, cx, cy, raws);
    store.ingestCell(cell);
    retainedCells.push({ cx, cy, cell });
    allBuildings.push(...cell.buildings);
  }
}
const snap = { x: -1.1240365179408194, y: -45.453576709799776 };
const heading = 289.98300698797397;
const rad = (heading * Math.PI) / 180;
const fx = Math.sin(rad), fy = Math.cos(rad);
console.log(`buildings(all cells, dupes)=${allBuildings.length} storeBuildings=${store.allBuildings().length} storeSegs=${store.allRoadSegments().length}`);
console.log(`snap insideBuilding=${store.insideBuilding(snap)} isNearRoad=${store.isNearRoad(snap)} nearestRoadName=${store.nearestRoadName(snap)}`);
for (const d of [-10, -5, -2, -1, 0, 1, 2, 3, 5, 8, 12, 20, 40]) {
  const p = { x: snap.x + fx * d, y: snap.y + fy * d };
  console.log(`ahead ${d}m inside=${store.insideBuilding(p)} nearRoad=${store.isNearRoad(p)}`);
}
// which building contains snap (or nearest polygon dist)
function distPtSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay, L2 = vx * vx + vy * vy;
  const t = L2 ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / L2)) : 0;
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}
function pip(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
let best = null;
for (const b of store.allBuildings()) {
  let dmin = Infinity;
  for (let i = 0, j = b.polygon.length - 1; i < b.polygon.length; j = i++)
    dmin = Math.min(dmin, distPtSeg(snap.x, snap.y, b.polygon[j].x, b.polygon[j].y, b.polygon[i].x, b.polygon[i].y));
  const inside = pip(snap.x, snap.y, b.polygon);
  if (!best || dmin < best.dmin) best = { b, dmin, inside };
}
console.log(`nearest building tileId=${best.b.id} derived=${Math.floor(best.b.id / 10)} heightM=${best.b.heightM} distToPolygon=${best.dmin.toFixed(2)}m snapInsideIt=${best.inside} bbox=[${best.b.minX.toFixed(1)},${best.b.minY.toFixed(1)}..${best.b.maxX.toFixed(1)},${best.b.maxY.toFixed(1)}]`);
// Fine ray along boot heading (forward + reverse): depth/inside/nearRoad.
for (let d = -20; d <= 120; d += 1) {
  const p = { x: snap.x + fx * d, y: snap.y + fy * d };
  console.log(`ray ${d}m inside=${store.insideBuilding(p)} depth=${store.buildingDepth(p).toFixed(2)} nearRoad=${store.isNearRoad(p)}`);
}
// Nearest road segment at snap + at 8.8m ahead (mini-wedge point).
function segInfo(p, label) {
  const n = store.nearestRoad(p);
  if (!n) { console.log(`${label} nearestRoad=null`); return; }
  const s = n.seg;
  const len = Math.hypot(s.bx - s.ax, s.by - s.ay);
  console.log(`${label} dist=${n.dist.toFixed(2)}m tol=${n.tol} roadId=${s.roadId} derived=${Math.floor(s.roadId / 10)} class=${s.roadClass} name=${JSON.stringify(s.name)} segLen=${len.toFixed(1)}m a=(${s.ax.toFixed(1)},${s.ay.toFixed(1)}) b=(${s.bx.toFixed(1)},${s.by.toFixed(1)}) segHeading=${s.headingDeg.toFixed(1)}`);
}
segInfo(snap, 'snapSeg');
segInfo({ x: snap.x + fx * 8.8, y: snap.y + fy * 8.8 }, 'wedge8.8Seg');
segInfo({ x: snap.x + fx * 12, y: snap.y + fy * 12 }, 'ahead12Seg');
// Exit ray: from buildingExit(snap) along boot heading (pack run 2 wedge:
// eject to exit point, then W-only with roadlock OFF stopped 3.51 m later).
const exitP = store.buildingExit(snap);
console.log(`exitP=${JSON.stringify(exitP)}`);
if (exitP) {
  for (let d = 0; d <= 30; d += 0.5) {
    const p = { x: exitP.x + fx * d, y: exitP.y + fy * d };
    console.log(`exitray ${d.toFixed(1)}m inside=${store.insideBuilding(p)} depth=${store.buildingDepth(p).toFixed(2)} nearRoad=${store.isNearRoad(p)}`);
  }
  segInfo({ x: exitP.x + fx * 3.51, y: exitP.y + fy * 3.51 }, 'pack2WedgeSeg');
  // nearest building (edge distance) to pack2 wedge point
  const wp = { x: exitP.x + fx * 3.51, y: exitP.y + fy * 3.51 };
  let bb = null;
  for (const b of store.allBuildings()) {
    let dmin = Infinity;
    for (let i = 0, j = b.polygon.length - 1; i < b.polygon.length; j = i++)
      dmin = Math.min(dmin, distPtSeg(wp.x, wp.y, b.polygon[j].x, b.polygon[j].y, b.polygon[i].x, b.polygon[i].y));
    if (!bb || dmin < bb.dmin) bb = { b, dmin, inside: pip(wp.x, wp.y, b.polygon) };
  }
  console.log(`pack2wedge nearestBuilding tileId=${bb.b.id} derived=${Math.floor(bb.b.id / 10)} heightM=${bb.b.heightM} distToPolygon=${bb.dmin.toFixed(2)}m insideIt=${bb.inside} bbox=[${bb.b.minX.toFixed(1)},${bb.b.minY.toFixed(1)}..${bb.b.maxX.toFixed(1)},${bb.b.maxY.toFixed(1)}]`);
}
// Infill replica (worker path): second store with generateInfillBuildings
// per cell ingested like chunkBuildWorker does. The mapped-only replica
// above misses infill footprints that in-game collision sees.
{
  const store2 = new OsmStore(frame);
  let infillTotal = 0;
  for (const { cx, cy, cell } of retainedCells) {
    const infill = generateInfillBuildings(cell.roads, cell.buildings, cell.places, cx, cy, cell.parkPolys ?? [])
      .map((ib) => ({ id: ib.id, kind: ib.kind, heightM: ib.heightM, polygon: ib.polygon, minX: ib.minX, maxX: ib.maxX, minY: ib.minY, maxY: ib.maxY }));
    infillTotal += infill.length;
    store2.ingestCell({ ...cell, infill });
  }
  console.log(`infillReplica buildings=${store2.allBuildings().length} (infill=${infillTotal})`);
  if (exitP) {
    for (let d = 0; d <= 12; d += 0.5) {
      const p = { x: exitP.x + fx * d, y: exitP.y + fy * d };
      console.log(`exitrayInfill ${d.toFixed(1)}m inside=${store2.insideBuilding(p)} depth=${store2.buildingDepth(p).toFixed(2)} nearRoad=${store2.isNearRoad(p)}`);
    }
    const wp = { x: exitP.x + fx * 3.51, y: exitP.y + fy * 3.51 };
    for (const b of store2.allBuildings()) {
      if (pip(wp.x, wp.y, b.polygon)) {
        console.log(`pack2wedge insideInfillReplica building id=${b.id} kind=${b.kind} heightM=${b.heightM} bbox=[${b.minX.toFixed(1)},${b.minY.toFixed(1)}..${b.maxX.toFixed(1)},${b.maxY.toFixed(1)}]`);
      }
    }
    // first exitray distance (0.1m steps) where store2 depth > 0
    let firstInside = -1;
    for (let d = 0; d <= 12; d += 0.1) {
      const p = { x: exitP.x + fx * d, y: exitP.y + fy * d };
      if (store2.buildingDepth(p) > 0) { firstInside = d; break; }
    }
    console.log(`exitrayInfill firstInsideAt=${firstInside >= 0 ? firstInside.toFixed(1) + 'm' : 'none <=12m'}`);
  }
}
console.log('PARISDIAG DONE');
