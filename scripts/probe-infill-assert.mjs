// Route-C acceptance replica asserts (handoff 26 ruling 1):
//  (a) rig frame (attempt-2 boot frame): zero infill polygons within
//      half+2m of derived 390852614 centreline along window 110-410m, and
//      walk centreline depth==0 throughout the window (infill store).
//  (b) Bois frame (entry boot): zero infill centres inside park/wood polys
//      in the frozen bbox; patch line clear of infill (+mapped) buildings
//      for its full 180m.
//  (c) Paris frame 5x5: corridor assert over the whole store (every infill
//      polygon >= half+2m from every drivable segment, exact seg-poly dist).
// Distance method (same as generator corridorClear): segPolyDist = 0 if the
// segment touches/intersects the polygon or an endpoint lies inside, else
// min(polygon-vertex-to-segment, segment-endpoint-to-polygon-edge).
// Usage: node scripts/probe-infill-assert.mjs <logPath> (exit 1 on violation)
// Compile first:
//   pnpm exec tsc src/map-data/cellAssembly.ts src/vehicle/physics.ts src/world/infill.ts --ignoreConfig --outDir .tmp-f1asm --module commonjs --target es2022 --skipLibCheck --esModuleInterop
//   (+ {"type":"commonjs"} package.json inside .tmp-f1asm/)
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');
const { OsmStore } = require('../.tmp-f1asm/map-data/osm.js');
const { generateInfillBuildings } = require('../.tmp-f1asm/world/infill.js');
const [logPath] = process.argv.slice(2);
if (!logPath) { console.error('usage: node scripts/probe-infill-assert.mjs <logPath>'); process.exit(2); }
const lines = [];
const failures = [];
function log(s) { console.log(s); lines.push(s); }
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
  return cond;
}
function distPtSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const L2 = vx * vx + vy * vy;
  if (!L2) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / L2));
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}
function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function segSegIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const d1x = bx - ax, d1y = by - ay, d2x = dx - cx, d2y = dy - cy;
  const denom = d1x * d2y - d1y * d2x;
  if (Math.abs(denom) < 1e-12) return false;
  const t = ((cx - ax) * d2y - (cy - ay) * d2x) / denom;
  const u = ((cx - ax) * d1y - (cy - ay) * d1x) / denom;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}
function segPolyDist(ax, ay, bx, by, poly) {
  if (pointInPoly(ax, ay, poly) || pointInPoly(bx, by, poly)) return 0;
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const ex1 = poly[j], ex2 = poly[i];
    if (segSegIntersect(ax, ay, bx, by, ex1.x, ex1.y, ex2.x, ex2.y)) return 0;
    best = Math.min(best, distPtSeg(ex2.x, ex2.y, ax, ay, bx, by));
    best = Math.min(best, distPtSeg(ax, ay, ex1.x, ex1.y, ex2.x, ex2.y));
    best = Math.min(best, distPtSeg(bx, by, ex1.x, ex1.y, ex2.x, ex2.y));
  }
  return best;
}

const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-infill-assert/1.0' }, signal: AbortSignal.timeout(30000) })).json();
const template = tj.tiles[0];
const cache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (cache.has(k)) return cache.get(k);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-infill-assert/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
  cache.set(k, raw); return raw;
}
async function buildInfillStore(frame, label) {
  const store = new OsmStore(frame);
  const parkPolys = [];
  let infillTotal = 0, mappedTotal = 0;
  for (let cx = -2; cx <= 2; cx++) {
    for (let cy = -2; cy <= 2; cy++) {
      const range = cellTileRange(frame, cx, cy);
      const raws = [];
      for (let tx = range.tx0; tx <= range.tx1; tx++)
        for (let ty = range.ty0; ty <= range.ty1; ty++)
          raws.push(await getTile(range.z, tx, ty));
      const cell = assembleCell(frame, cx, cy, raws);
      mappedTotal += cell.buildings.length;
      for (const p of cell.parkPolys ?? []) parkPolys.push(p);
      const infill = generateInfillBuildings(cell.roads, cell.buildings, cell.places, cx, cy, cell.parkPolys ?? [])
        .map((ib) => ({ id: ib.id, kind: ib.kind, heightM: ib.heightM, polygon: ib.polygon, minX: ib.minX, maxX: ib.maxX, minY: ib.minY, maxY: ib.maxY }));
      infillTotal += infill.length;
      store.ingestCell({ ...cell, infill, parkPolys: undefined });
    }
  }
  log(`${label} store buildings=${store.allBuildings().length} (mapped=${mappedTotal} infill=${infillTotal}) segs=${store.allRoadSegments().length} parkPolys=${parkPolys.length}`);
  return { store, parkPolys, infillTotal, mappedTotal };
}
function buildingCentre(b) {
  const n = b.polygon.length;
  return { x: b.polygon.reduce((s, p) => s + p.x, 0) / n, y: b.polygon.reduce((s, p) => s + p.y, 0) / n };
}

// ---------------- (a) rig frame
{
  const frame = new GeoFrame(139.7299526, 35.6745373, 1);
  const { store } = await buildInfillStore(frame, 'rig-assert');
  const runStart = frame.groundFromLngLat(139.7310418, 35.6747763);
  const runEnd = frame.groundFromLngLat(139.7242124, 35.6727572);
  const vx = runEnd.x - runStart.x, vy = runEnd.y - runStart.y;
  const L = Math.hypot(vx, vy);
  const alongOf = (p) => ((p.x - runStart.x) * vx + (p.y - runStart.y) * vy) / L;
  const candSegs = store.allRoadSegments().filter((s) => Math.floor(s.roadId / 10) === 390852614);
  const winSegs = candSegs.filter((s) => {
    const m = alongOf({ x: (s.ax + s.bx) / 2, y: (s.ay + s.by) / 2 });
    return m >= 100 && m <= 420;
  });
  const infill = store.allBuildings().filter((b) => b.id < 0);
  let violations = 0, minDist = Infinity, worst = null;
  for (const b of infill) {
    const c = buildingCentre(b);
    const radius = Math.max(...b.polygon.map((p) => Math.hypot(p.x - c.x, p.y - c.y)));
    for (const s of winSegs) {
      const half = s.tol - 1.2;
      if (distPtSeg(c.x, c.y, s.ax, s.ay, s.bx, s.by) > half + 2 + radius) continue;
      const d = segPolyDist(s.ax, s.ay, s.bx, s.by, b.polygon);
      if (d < minDist) { minDist = d; worst = { bId: b.id, dist: d, thresh: half + 2 }; }
      if (d < half + 2) violations++;
    }
  }
  check('(a) rig: zero infill polygons within half+2m of 390852614 centreline (window)', violations === 0,
    `winSegs=${winSegs.length} infill=${infill.length} violations=${violations} minDist=${minDist === Infinity ? 'n/a' : minDist.toFixed(2) + 'm'} worst=${JSON.stringify(worst)}`);
  // Walk centreline depth through window (chain points + midpoints)
  const seen = new Map();
  for (const s of candSegs) {
    for (const p of [{ x: s.ax, y: s.ay }, { x: s.bx, y: s.by }]) {
      const key = `${Math.round(p.x / 2)},${Math.round(p.y / 2)}`;
      if (!seen.has(key)) seen.set(key, { x: p.x, y: p.y, along: alongOf(p) });
    }
  }
  const pts = [...seen.values()].filter((p) => p.along >= 110 && p.along <= 410).sort((x, y) => x.along - y.along);
  let inside = 0;
  for (let i = 0; i < pts.length; i++) {
    if (store.buildingDepth(pts[i]) > 0) inside++;
    const b2 = pts[i + 1];
    if (b2 && store.buildingDepth({ x: (pts[i].x + b2.x) / 2, y: (pts[i].y + b2.y) / 2 }) > 0) inside++;
  }
  check('(a) rig: walk centreline depth==0 throughout window (drivable)', inside === 0,
    `chainPtsInWindow=${pts.length} insideSamples=${inside}`);
}

// ---------------- (b) Bois frame
{
  const frame = new GeoFrame(2.4259209, 48.8241494, 1);
  const { store, parkPolys } = await buildInfillStore(frame, 'bois-assert');
  const corners = [
    frame.groundFromLngLat(2.426, 48.822), frame.groundFromLngLat(2.439, 48.822),
    frame.groundFromLngLat(2.426, 48.834), frame.groundFromLngLat(2.439, 48.834),
  ];
  const bb = {
    minX: Math.min(...corners.map((c) => c.x)), maxX: Math.max(...corners.map((c) => c.x)),
    minY: Math.min(...corners.map((c) => c.y)), maxY: Math.max(...corners.map((c) => c.y)),
  };
  const infill = store.allBuildings().filter((b) => b.id < 0);
  let centreViolations = 0;
  const parkBoxes = parkPolys.map((poly) => {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of poly) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
    return { poly, minX, maxX, minY, maxY };
  });
  for (const b of infill) {
    const c = buildingCentre(b);
    if (c.x < bb.minX || c.x > bb.maxX || c.y < bb.minY || c.y > bb.maxY) continue;
    for (const pb of parkBoxes) {
      if (c.x < pb.minX || c.x > pb.maxX || c.y < pb.minY || c.y > pb.maxY) continue;
      if (pointInPoly(c.x, c.y, pb.poly)) { centreViolations++; break; }
    }
  }
  check('(b) bois: zero infill centres inside park/wood polys in frozen bbox', centreViolations === 0,
    `infill=${infill.length} parkPolys=${parkPolys.length} centreViolations=${centreViolations}`);
  const patchStart = frame.groundFromLngLat(2.4260187, 48.8247683);
  const patchEnd = frame.groundFromLngLat(2.4283910, 48.8251869);
  const plen = Math.hypot(patchEnd.x - patchStart.x, patchEnd.y - patchStart.y);
  let firstInside = -1;
  for (let d = 0; d <= plen; d += 1) {
    const p = { x: patchStart.x + ((patchEnd.x - patchStart.x) / plen) * d, y: patchStart.y + ((patchEnd.y - patchStart.y) / plen) * d };
    if (store.buildingDepth(p) > 0) { firstInside = d; break; }
  }
  check('(b) bois: patch line clear of all buildings (mapped+infill) for full 180m', firstInside < 0,
    `patchLen=${plen.toFixed(1)}m firstInsideAt=${firstInside < 0 ? 'none' : firstInside + 'm'}`);
}

// ---------------- (c) Paris 5x5 corridor over whole store
{
  const frame = new GeoFrame(2.3522, 48.8566, 1);
  const { store, infillTotal } = await buildInfillStore(frame, 'paris-assert');
  const segs = store.allRoadSegments().map((s) => ({
    ax: s.ax, ay: s.ay, bx: s.bx, by: s.by, thresh: (s.tol - 1.2) + 2,
    mx: (s.ax + s.bx) / 2, my: (s.ay + s.by) / 2, halfLen: Math.hypot(s.bx - s.ax, s.by - s.ay) / 2,
  }));
  const infill = store.allBuildings().filter((b) => b.id < 0);
  let violations = 0, minMargin = Infinity, worst = null;
  for (const b of infill) {
    const c = buildingCentre(b);
    const radius = Math.max(...b.polygon.map((p) => Math.hypot(p.x - c.x, p.y - c.y)));
    for (const s of segs) {
      const centreDist = Math.hypot(s.mx - c.x, s.my - c.y);
      if (centreDist > s.halfLen + s.thresh + radius) continue;
      if (distPtSeg(c.x, c.y, s.ax, s.ay, s.bx, s.by) > s.thresh + radius) continue;
      const d = segPolyDist(s.ax, s.ay, s.bx, s.by, b.polygon);
      const margin = d - s.thresh;
      if (margin < minMargin) { minMargin = margin; worst = { bId: b.id, dist: +d.toFixed(2), thresh: +s.thresh.toFixed(2) }; }
      if (d < s.thresh) violations++;
    }
  }
  check('(c) paris: corridor assert over 5x5 store (every infill polygon >= half+2m from every drivable segment)', violations === 0,
    `infill=${infill.length} segs=${segs.length} violations=${violations} minMargin=${minMargin === Infinity ? 'n/a' : minMargin.toFixed(2) + 'm'} worst=${JSON.stringify(worst)}`);
}

fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) { console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`); process.exit(1); }
console.log('\nINFILL ASSERTS PASS');
