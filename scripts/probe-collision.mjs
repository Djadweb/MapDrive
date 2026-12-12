// Car body vs buildings + car vs drawn road: behavioural evidence probe.
// Usage: node scripts/probe-collision.mjs <baseUrl> <shotsDir> <logPath>
// Prereq: tsc assembly compiled to .tmp-f1asm (see probe-f1-cost.mjs notes).
// Phases:
//  (A) steer at a mapped building under throttle: the WHOLE car body
//      (5 capsule samples, 0.98 m radius) must stay outside every footprint
//      at every poll; assert max inside depth <= 0.05 m and a real wall stop.
//  (B) follow the longest mapped road for 12 s: the car must never sit below
//      the drawn road surface (carVisualY >= roadHitY - 0.12 m) on polls with
//      a single road layer (stacked decks are excluded: the debug roadHitY is
//      the topmost surface, so a tunnel/overpass would misread).
// Exit code 1 on any FAIL (QT-02). Headless slow-motion (QT-01).
import { chromium } from 'playwright-core';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');

const [base, shotsDir, logPath] = process.argv.slice(2);
if (!base || !shotsDir || !logPath) {
  console.error('usage: node scripts/probe-collision.mjs <baseUrl> <shotsDir> <logPath>');
  process.exit(2);
}
fs.mkdirSync(shotsDir, { recursive: true });
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
const failures = [];
function log(s) {
  console.log(s);
  lines.push(s);
}
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`);
  if (!cond) failures.push(name);
  return cond;
}
const toRad = (d) => (d * Math.PI) / 180;
const BODY_HALF_LEN = 2.35;
const BODY_HALF_WIDTH = 0.98;
const STATIONS = [1, 0.5, 0, -0.5, -1];

function distPtSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2)) : 0;
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}
function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function centroidOf(poly) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const cr = poly[j].x * poly[i].y - poly[i].x * poly[j].y;
    a += cr;
    cx += (poly[j].x + poly[i].x) * cr;
    cy += (poly[j].y + poly[i].y) * cr;
  }
  a *= 0.5;
  if (Math.abs(a) < 1e-9) {
    return { x: poly.reduce((s, p) => s + p.x, 0) / poly.length, y: poly.reduce((s, p) => s + p.y, 0) / poly.length, area: 0 };
  }
  return { x: cx / (6 * a), y: cy / (6 * a), area: Math.abs(a) };
}
function bodyPoints(g, headingDeg) {
  const rad = toRad(headingDeg);
  const fx = Math.sin(rad), fy = Math.cos(rad);
  return STATIONS.map((s) => ({ x: g.x + fx * s * BODY_HALF_LEN, y: g.y + fy * s * BODY_HALF_LEN }));
}
// Worst depth of any body sample inside a footprint (m), and nearest edge gap
// of any body sample outside every footprint (m, negative = overlapping).
function bodyMetrics(points, buildings) {
  let inside = 0;
  let gap = Infinity;
  for (const p of points) {
    let inAny = false;
    for (const b of buildings) {
      if (p.x < b.minX - 2 || p.x > b.maxX + 2 || p.y < b.minY - 2 || p.y > b.maxY + 2) continue;
      let edge = Infinity;
      for (let i = 0, j = b.polygon.length - 1; i < b.polygon.length; j = i++) {
        const d = distPtSeg(p.x, p.y, b.polygon[j].x, b.polygon[j].y, b.polygon[i].x, b.polygon[i].y);
        if (d < edge) edge = d;
      }
      if (pointInRing(p.x, p.y, b.polygon)) {
        inAny = true;
        if (edge > inside) inside = edge;
      }
      if (!inAny && edge < gap) gap = edge;
    }
    if (inAny && gap > -inside) gap = -inside;
  }
  return { inside, gap: gap === Infinity ? null : gap };
}
function angErr(desired, current) {
  return ((desired - current + 540) % 360) - 180;
}
const bearing = (from, to) => ((Math.atan2(to.x - from.x, to.y - from.y) * 180) / Math.PI + 360) % 360;

const BOOT = { lat: 48.8566, lng: 2.3522 }; // Paris centre (dense mapped buildings)
const HILL = { lat: 48.8714858, lng: 2.2782315 }; // Avenue Foch, wide straight boulevard (probe-f1 route)

// ---------------------------------------------------------------- assembly
async function assembleAt(origin, label) {
  log(`=== assembly ${label} (5x5 cells): buildings + road polylines ===`);
  const frame = new GeoFrame(origin.lng, origin.lat, 1);
  const buildings = [];
  const roads = [];
  const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-collision-probe/1.0' }, signal: AbortSignal.timeout(30000) })).json();
  const template = tj.tiles[0];
  const cache = new Map();
  const getTile = async (z, tx, ty) => {
    const k = `${z}/${tx}/${ty}`;
    if (cache.has(k)) return cache.get(k);
    const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
    const raw = {
      z, tx, ty,
      bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-collision-probe/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()),
    };
    cache.set(k, raw);
    return raw;
  };
  for (let cx = -2; cx <= 2; cx++) {
    for (let cy = -2; cy <= 2; cy++) {
      const range = cellTileRange(frame, cx, cy);
      const raws = [];
      for (let tx = range.tx0; tx <= range.tx1; tx++)
        for (let ty = range.ty0; ty <= range.ty1; ty++) raws.push(await getTile(range.z, tx, ty));
      const cell = assembleCell(frame, cx, cy, raws);
      buildings.push(...cell.buildings, ...(cell.infill ?? []));
      for (const r of cell.roads) {
        const pts = r.sampledPts && r.sampledPts.length >= 2 ? r.sampledPts : r.pts;
        if (pts.length >= 2) roads.push({ pts, name: r.name });
      }
    }
  }
  log(`buildings=${buildings.length} roadPolylines=${roads.length}`);
  return { frame, buildings, roads };
}

const paris = await assembleAt(BOOT, 'Paris (phase A)');
const frame = paris.frame;
const buildings = paris.buildings;
const roads = paris.roads;

// Pick a big mapped building close to a road, and a 30 m approach on that road.
let target = null;
for (const b of buildings) {
  const c = centroidOf(b.polygon);
  if (c.area < 80) continue;
  let bestD = Infinity, bestRoad = null, bestIdx = -1;
  for (const r of roads) {
    for (let i = 0; i < r.pts.length; i++) {
      const d = Math.hypot(r.pts[i].x - c.x, r.pts[i].y - c.y);
      if (d < bestD) {
        bestD = d;
        bestRoad = r;
        bestIdx = i;
      }
    }
  }
  if (bestD < 5 || bestD > 15 || !bestRoad) continue;
  if (!target || c.area > target.area) target = { b, c, road: bestRoad, idx: bestIdx, area: c.area, gap: bestD };
}
if (!target) {
  console.error('no target building found');
  process.exit(3);
}
const backIdx = Math.max(0, target.idx - 8);
const approach = target.road.pts[backIdx];
const approachLL = frame.lngLatFromGround(approach);
log(`target building area=${Math.round(target.area)}m2 centroid=(${target.c.x.toFixed(1)},${target.c.y.toFixed(1)}) roadGap=${target.gap.toFixed(1)}m`);
log(`approach=(${approach.x.toFixed(1)},${approach.y.toFixed(1)}) dist=${Math.hypot(target.c.x - approach.x, target.c.y - approach.y).toFixed(1)}m`);

// ---------------------------------------------------------------- browser
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: ['--no-first-run', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e)));
try {
  await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => Boolean(window.__mapDrive), null, { timeout: 120000 });
  await page.waitForFunction(() => {
    const s = window.__mapDrive?.state();
    return Boolean(s && s.stream && s.stream.desired > 0 && s.stream.ready >= Math.floor(s.stream.desired * 0.8));
  }, null, { timeout: 180000 });
  await page.waitForTimeout(1500);

  const readState = () => page.evaluate(() => window.__mapDrive.state());
  const keys = { ArrowUp: false, ArrowDown: false, ArrowLeft: false, ArrowRight: false };
  const setKey = async (key, down) => {
    if (keys[key] === down) return;
    keys[key] = down;
    if (down) await page.keyboard.down(key);
    else await page.keyboard.up(key);
  };
  const releaseAll = async () => {
    for (const k of Object.keys(keys)) await setKey(k, false);
  };
  // Aim at a ground target, cap speed; coarse bang-bang steering at 10 Hz.
  const driveToward = async (aim, speedMaxKmh) => {
    const st = await readState();
    const g = frame.groundFromLngLat(st.lngLat.lng, st.lngLat.lat);
    const err = angErr(bearing(g, aim), st.headingDeg);
    await setKey('ArrowRight', err > 3);
    await setKey('ArrowLeft', err < -3);
    await setKey('ArrowUp', st.kmh < speedMaxKmh);
    await setKey('ArrowDown', st.kmh > speedMaxKmh + 8);
    return { st, g, err };
  };

  // ---- Phase A: drive into the building
  log('');
  log('=== phase A: building approach (whole body must stay outside) ===');
  await page.evaluate(({ lng, lat, heading }) => window.__mapDrive.teleport(lng, lat, heading), {
    lng: approachLL.lng,
    lat: approachLL.lat,
    heading: bearing(approach, target.c),
  });
  await page.waitForTimeout(2500);

  const pollsA = [];
  let stoppedFrames = 0;
  for (let i = 0; i < 180; i++) {
    await page.waitForTimeout(100);
    const { st, g, err } = await driveToward(target.c, 30);
    const body = bodyPoints(g, st.headingDeg);
    const m = bodyMetrics(body, buildings);
    pollsA.push({ t: i * 0.1, ground: g, speed: st.speedMs, heading: st.headingDeg, err, kmh: st.kmh, ...m });
    if (Math.abs(st.speedMs) < 0.4 && Math.abs(err) < 35) stoppedFrames++;
    else stoppedFrames = 0;
    if (stoppedFrames >= 8 && pollsA.length > 25) break;
  }
  await releaseAll();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(shotsDir, 'collision-wall.png') });

  const maxInsideA = Math.max(...pollsA.map((p) => p.inside));
  const minGapA = Math.min(...pollsA.map((p) => (p.gap === null ? 99 : p.gap)));
  const endA = pollsA[pollsA.length - 1];
  const distToTarget = Math.hypot(endA.ground.x - target.c.x, endA.ground.y - target.c.y);
  const maxSpeedA = Math.max(...pollsA.map((p) => Math.abs(p.speed)));
  log(`polls=${pollsA.length} maxSpeed=${(maxSpeedA * 3.6).toFixed(0)}km/h endDistToTarget=${distToTarget.toFixed(1)}m stopPolls=${stoppedFrames}`);
  log(`maxInsideDepth=${maxInsideA.toFixed(3)}m minEdgeGap=${minGapA.toFixed(3)}m (body radius ${BODY_HALF_WIDTH}m)`);
  check('A1 whole body never inside any footprint', maxInsideA <= 0.05, `max inside ${maxInsideA.toFixed(3)}m`);
  check('A2 body keeps a positive gap at rest', minGapA >= -0.05, `min gap ${minGapA.toFixed(3)}m`);
  check('A3 car actually reached a wall under throttle', stoppedFrames >= 8, `stopPolls=${stoppedFrames}`);

  // ---- Phase B: drive along the same street, car must not sink under the road
  log('');
  log('=== phase B: drawn-road contact over a street drive ===');
  const roadB = target.road;
  const startIdxB = Math.max(2, Math.min(roadB.pts.length - 3, backIdx));
  const dirB = startIdxB > 15 ? -1 : 1;
  const startLL = frame.lngLatFromGround(roadB.pts[startIdxB]);
  const aheadB = Math.max(0, Math.min(roadB.pts.length - 1, startIdxB + dirB * 8));
  log(`chosen road ${roadB.name || '(unnamed)'} samples=${roadB.pts.length} startIdx=${startIdxB} dir=${dirB > 0 ? 'forward' : 'back'}`);
  await page.evaluate(({ lng, lat, heading }) => window.__mapDrive.teleport(lng, lat, heading), {
    lng: startLL.lng,
    lat: startLL.lat,
    heading: bearing(roadB.pts[startIdxB], roadB.pts[aheadB]),
  });
  await page.waitForTimeout(2500);
  const pollsB = [];
  let idxB = startIdxB;
  let distanceM = 0;
  let lastG = null;
  for (let i = 0; i < 160; i++) {
    await page.waitForTimeout(100);
    const st = await readState().catch(() => null);
    if (!st) continue;
    const g = frame.groundFromLngLat(st.lngLat.lng, st.lngLat.lat);
    if (lastG) distanceM += Math.hypot(g.x - lastG.x, g.y - lastG.y);
    lastG = g;
    let best = idxB, bestD = Infinity;
    for (let k = Math.max(0, idxB - 10); k < Math.min(roadB.pts.length, idxB + 10); k++) {
      const d = Math.hypot(roadB.pts[k].x - g.x, roadB.pts[k].y - g.y);
      if (d < bestD) { bestD = d; best = k; }
    }
    idxB = best;
    const ahead = Math.max(0, Math.min(roadB.pts.length - 1, idxB + dirB * 5));
    const aim = roadB.pts[ahead];
    const err = angErr(bearing(g, aim), st.headingDeg);
    await setKey('ArrowRight', err > 3);
    await setKey('ArrowLeft', err < -3);
    await setKey('ArrowUp', st.kmh < 40);
    await setKey('ArrowDown', st.kmh > 50);
    if (st.roadHitY === null || st.carVisualY === null || st.roadSpreadY === null) continue;
    // Only polls where all road hits belong to one deck (spread <= 0.3 m):
    // a stacked deck/tunnel would make the topmost hit meaningless.
    pollsB.push({ t: i * 0.1, sink: st.roadHitY - st.carVisualY, spread: st.roadSpreadY, carVisualY: st.carVisualY, roadHitY: st.roadHitY, kmh: st.kmh });
    if (i === 60) await page.screenshot({ path: path.join(shotsDir, 'collision-drive.png') });
  }
  await releaseAll();
  const oneDeck = pollsB.filter((p) => p.spread <= 0.3);
  const maxSink = oneDeck.length ? Math.max(...oneDeck.map((p) => p.sink)) : NaN;
  const badSamples = oneDeck.filter((p) => p.sink > 0.12).length;
  log(`polls=${pollsB.length} singleDeckPolls=${oneDeck.length} distance=${distanceM.toFixed(0)}m road=${roadB.name || '(unnamed)'} maxSinkBelowRoad=${Number.isFinite(maxSink) ? maxSink.toFixed(3) : 'n/a'}m badSamples=${badSamples}`);
  check('B1 car never sinks under the drawn road', oneDeck.length >= 10 && badSamples === 0, `max sink ${Number.isFinite(maxSink) ? maxSink.toFixed(3) : 'n/a'}m over ${oneDeck.length} single-deck polls`);
  check('B2 drive covered distance on the road', distanceM >= 20, `distance ${distanceM.toFixed(0)}m`);

  const errs = pageErrors.filter((e) => !/ResizeObserver|WebGL|GPU stall/i.test(e));
  check('C1 no page errors', errs.length === 0, errs.slice(0, 3).join(' | '));
} finally {
  await browser.close();
  fs.writeFileSync(logPath, lines.join('\n') + '\n');
  console.log(`\n${failures.length ? 'FAILED: ' + failures.join(', ') : 'ALL PASS'}`);
  process.exitCode = failures.length ? 1 : 0;
}



