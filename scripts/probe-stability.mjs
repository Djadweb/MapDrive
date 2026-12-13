// Deterministic road-stability gates (handoff 52).
// Prereq: compile production modules to .tmp-stability (see handoff 53).
// Usage: node scripts/probe-stability.mjs <outLogPath>
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const require = createRequire(import.meta.url);
const { GeoFrame } = require('../.tmp-stability/geo.js');
const { buildHeightGridSampler, demTileRange, WORLD_HEIGHT_GRID_STEP_M } = require('../.tmp-stability/world/demSample.js');
const { buildChunkGeometry, roadSegmentOwnedByCell } = require('../.tmp-stability/world/chunkGeometry.js');
const { sampleRoadPoints } = require('../.tmp-stability/map-data/cellAssembly.js');
const { VehiclePhysics } = require('../.tmp-stability/vehicle/physics.js');

const [outLogPath] = process.argv.slice(2);
if (!outLogPath) { console.error('usage: node scripts/probe-stability.mjs <outLogPath>'); process.exit(2); }
fs.mkdirSync(path.dirname(outLogPath), { recursive: true });
const lines = [];
const failures = [];
const log = (s) => { console.log(s); lines.push(s); };
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`);
  if (!cond) failures.push(name);
}

const CELL = 300;
const frame = new GeoFrame(3.05880, 36.75380, 1);
const anchor = frame.anchorGround;
const Z = 14;
const tileCache = new Map();
const analyticHeight = (w) => 60 + 0.035 * w.x + 0.02 * w.y + 2 * Math.sin(w.x / 45) + 1.5 * Math.cos(w.y / 55);
function encodeTerrarium(h) {
  let v = h + 32768;
  let r = Math.floor(v / 256);
  let g = Math.floor(v - r * 256);
  let b = Math.round((v - Math.floor(v)) * 256);
  if (b === 256) { b = 0; g++; }
  if (g === 256) { g = 0; r++; }
  return [r, g, b];
}
function makeTile(tx, ty) {
  const key = `${tx}/${ty}`;
  if (tileCache.has(key)) return tileCache.get(key);
  const width = 256, height = 256, n = 2 ** Z;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * ((ty + (y + 0.5) / height) / n)))) * 180 / Math.PI;
    for (let x = 0; x < width; x++) {
      const lng = ((tx + (x + 0.5) / width) / n) * 360 - 180;
      const w = frame.groundFromLngLat(lng, lat);
      const [r, g, b] = encodeTerrarium(analyticHeight(w));
      const i = (y * width + x) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    }
  }
  const tile = { tx, ty, data, width, height };
  tileCache.set(key, tile);
  return tile;
}
function tilesFor(bounds) {
  const range = demTileRange(frame, bounds, Z);
  const tiles = [];
  for (let tx = range.txStart; tx <= range.txEnd; tx++) {
    for (let ty = range.tyStart; ty <= range.tyEnd; ty++) tiles.push(makeTile(tx, ty));
  }
  return tiles;
}
function samplerFor(cx, cy) {
  const geometryBounds = {
    x0: cx * CELL - 32, x1: (cx + 1) * CELL + 32,
    y0: cy * CELL - 32, y1: (cy + 1) * CELL + 32,
  };
  // Production snapshot margin: global-node rounding plus 30 m smoothing.
  const snapshotBounds = {
    x0: cx * CELL - 80, x1: (cx + 1) * CELL + 80,
    y0: cy * CELL - 80, y1: (cy + 1) * CELL + 80,
  };
  return buildHeightGridSampler(tilesFor(snapshotBounds), frame, Z, geometryBounds);
}

log(`DETERMINISTIC stability probe step=${WORLD_HEIGHT_GRID_STEP_M}m anchor=${frame.anchorLng},${frame.anchorLat}`);
const buildT0 = performance.now();
const samplers = new Map();
for (const [cx, cy] of [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1]]) samplers.set(`${cx},${cy}`, samplerFor(cx, cy));
const samplerBuildMs = performance.now() - buildT0;
let maxEdgeDelta = 0;
let edgeCases = 0;
function comparePair(aKey, bKey, points) {
  const a = samplers.get(aKey), b = samplers.get(bKey);
  for (const p of points) {
    const ha = a(p), hb = b(p);
    if (ha === null || hb === null) throw new Error(`null height at ${p.x},${p.y}`);
    const d = Math.abs(ha - hb);
    maxEdgeDelta = Math.max(maxEdgeDelta, d);
    edgeCases++;
  }
}
const ys = Array.from({ length: 91 }, (_, i) => i * 3.7 - 15);
comparePair('0,0', '1,0', ys.map((y) => ({ x: 300, y })));
comparePair('0,0', '1,0', ys.map((y) => ({ x: 299.999, y })));
comparePair('0,0', '1,0', ys.map((y) => ({ x: 300.001, y })));
comparePair('0,0', '-1,0', ys.map((y) => ({ x: 0, y })));
comparePair('0,0', '0,1', ys.map((x) => ({ x, y: 300 })));
comparePair('0,0', '0,-1', ys.map((x) => ({ x, y: 0 })));
check('S1 adjacent-cell identical-point height delta = 0 (<=1e-9 m)', maxEdgeDelta <= 1e-9,
  `cases=${edgeCases} maxDelta=${maxEdgeDelta.toExponential(3)}m samplerBuild5=${samplerBuildMs.toFixed(1)}ms`);

// Synthetic crossing roads, including a deliberately repeated source part and
// a separate bridge/lower-road pair. All cells keep the FULL RoadData.
function road(id, pts, bridge = false) {
  return { id, name: `r${id}`, roadClass: 'secondary', widthM: 9, lanes: 2, oneway: false, bridge, nodeIds: [], pts, sampledPts: sampleRoadPoints(pts) };
}
const horizontal = road(42, [{ x: -20, y: 150 }, { x: 320, y: 150 }]);
const horizontalDuplicate = road(42, [{ x: -20, y: 150 }, { x: 320, y: 150 }]);
const vertical = road(43, [{ x: 150, y: -20 }, { x: 150, y: 320 }]);
const lower = road(44, [{ x: -20, y: 170 }, { x: 320, y: 170 }]);
const deck = road(45, [{ x: -20, y: 174 }, { x: 320, y: 174 }], true);
const stub = road(46, [{ x: 150, y: 150 }, { x: 150, y: 190 }]);
const roads = [horizontal, horizontalDuplicate, vertical, lower, deck, stub];
function dataFor(cx, cy) {
  return { cellX: cx, cellY: cy, roads, buildings: [], infill: [], points: [], places: [], frameEpoch: 1 };
}
function roadTriangles(geometry) {
  const bucket = geometry.buckets.find((b) => b.name === 'road');
  if (!bucket) return [];
  const { pos, idx, rid } = bucket.arrays;
  const out = [];
  for (let i = 0; i < idx.length; i += 3) {
    const ids = [idx[i], idx[i + 1], idx[i + 2]];
    const points = ids.map((v) => [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]]);
    const key = `${rid[ids[0]]}:` + points.map((p) => p.map((n) => n.toFixed(4)).join(',')).join(':');
    out.push({ key, signedId: rid[ids[0]], points });
  }
  return out;
}
const geoA = buildChunkGeometry(dataFor(0, 0), anchor, 0, samplers.get('0,0'), 1);
const geoB = buildChunkGeometry(dataFor(1, 0), anchor, 0, samplers.get('1,0'), 1);
const triA = roadTriangles(geoA), triB = roadTriangles(geoB);
const seen = new Set();
let duplicateTriangles = 0;
for (const t of [...triA, ...triB]) {
  if (seen.has(t.key)) duplicateTriangles++;
  else seen.add(t.key);
}
check('S2 same road segment is never emitted twice within/across cells', duplicateTriangles === 0,
  `cell0Tris=${triA.length} cell1Tris=${triB.length} duplicateTris=${duplicateTriangles}`);

let unownedSegments = 0;
let multiOwnedSegments = 0;
for (const r of roads) {
  const samples = r.sampledPts.map((p) => ({ x: p.x - anchor.x, z: -(p.y - anchor.y) }));
  for (let i = 0; i < samples.length - 1; i++) {
    let owners = 0;
    for (let cx = -2; cx <= 2; cx++) {
      for (let cy = -2; cy <= 2; cy++) {
        if (roadSegmentOwnedByCell(cx, cy, anchor, samples[i], samples[i + 1])) owners++;
      }
    }
    if (owners === 0) unownedSegments++;
    if (owners > 1) multiOwnedSegments++;
  }
}
check('S3 every sampled visual segment has exactly one owning cell', unownedSegments === 0 && multiOwnedSegments === 0,
  `unowned=${unownedSegments} multiOwned=${multiOwnedSegments}`);

const allTris = [...triA, ...triB];
const bridgeTris = allTris.filter((t) => t.signedId === -45).length;
const lowerTris = allTris.filter((t) => t.signedId === 44).length;
check('S4 real bridge and lower-road geometry both survive ownership', bridgeTris > 0 && lowerTris > 0,
  `bridgeTris=${bridgeTris} lowerRoadTris=${lowerTris}`);
const junctionTris = allTris.filter((t) => t.signedId === -1).length;
const junctionCentres = [...new Set(allTris.filter((t) => t.signedId === -1).map((t) => {
  const x = t.points.reduce((s, p) => s + p[0], 0) / 3;
  const z = t.points.reduce((s, p) => s + p[2], 0) / 3;
  return `${x.toFixed(1)},${z.toFixed(1)}`;
}))];
log(`JUNCTION_DEBUG centres=${JSON.stringify(junctionCentres)} tris=${junctionTris}`);
check('S5 identical junction patches are emitted once in their owning cells', junctionTris === 28,
  `junctionTris=${junctionTris} expected=28 (two distinct junctions)`);

// Physics consumes a supplied smooth grade, not a raw height callback.
{
  const store = {
    isNearRoad: () => true,
    bodyBuildingRectDepth: () => 0,
    bodyRectExit: () => null,
  };
  const p = new VehiclePhysics({ x: 0, y: 0 }, 0, false);
  p.speedMs = 10;
  p.roadGrade = 0.1;
  const before = p.speedMs;
  for (let i = 0; i < 120; i++) {
    p.step(1 / 120, { accelerate: false, brake: false, handbrake: false, left: false, right: false }, store, false,
      () => { throw new Error('raw height sampler called despite supplied roadGrade'); });
  }
  const gradeDecel = 9.81 * 0.1 * 0.75;
  const drag = before * 0.35; // coast drag is also present; report actual, assert grade sign and bound.
  const actual = before - p.speedMs;
  check('S6 physics uses supplied smooth road grade without raw height sampling', actual > gradeDecel && actual < gradeDecel + drag + 0.05,
    `speedBefore=${before.toFixed(4)} speedAfter=${p.speedMs.toFixed(4)} decel=${actual.toFixed(4)}m/s`);
}

fs.writeFileSync(outLogPath, lines.join('\n') + '\n');
if (failures.length) {
  console.error(`${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('ALL DETERMINISTIC STABILITY CHECKS PASS');
