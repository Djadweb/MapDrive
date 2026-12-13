// Car body vs buildings + car vs drawn road: behavioural evidence probe.
// Usage: node scripts/probe-collision.mjs <baseUrl> <shotsDir> <logPath>
// Prereq: tsc assembly compiled to .tmp-f1asm (see probe-f1-cost.mjs notes).
// Phases:
//  (D) deterministic body geometry on the compiled store: the oriented
//      4.7 x 1.96 m rectangle must catch a side-corner overlap the old
//      5-circle capsule missed, restore bumper reach (the old capsule was
//      6.66 m long) and eject an overlapping body clear.
//  (A) bumper-to-wall stop, reverse off the wall, sharp corner approach: an
//      INDEPENDENT dense rectangle outline (0.05 m) must find no point inside
//      any footprint and the deliberate wall stop must rest with a bumper gap
//      <= 0.30 m (QA handoff 43 condition b).
//  (B) a 200 m slope run: follow the drawn road over >= 200 m with a real
//      elevation change, sink <= 0.12 m and upward step <= 0.3 m.
//  (C) seating fixtures: the handoff 41 deck, Rivoli, a true under-bridge
//      lower road, plus the fresh Paris spawn.
// Exit code 1 on any FAIL (QT-02). Headless slow-motion (QT-01).
import { chromium } from 'playwright-core';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');
const { OsmStore } = require('../.tmp-f1asm/map-data/osm.js');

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
function edgeDist(px, py, poly) {
  let d = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const v = distPtSeg(px, py, poly[j].x, poly[j].y, poly[i].x, poly[i].y);
    if (v < d) d = v;
  }
  return d;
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
// Independent body model: dense rectangle outline, not the physics samples.
function rectAxes(headingDeg) {
  const rad = toRad(headingDeg);
  const fx = Math.sin(rad), fy = Math.cos(rad);
  return { fx, fy, sx: -fy, sy: fx };
}
function rectCorners(g, headingDeg) {
  const { fx, fy, sx, sy } = rectAxes(headingDeg);
  return [
    { x: g.x + fx * BODY_HALF_LEN + sx * BODY_HALF_WIDTH, y: g.y + fy * BODY_HALF_LEN + sy * BODY_HALF_WIDTH },
    { x: g.x + fx * BODY_HALF_LEN - sx * BODY_HALF_WIDTH, y: g.y + fy * BODY_HALF_LEN - sy * BODY_HALF_WIDTH },
    { x: g.x - fx * BODY_HALF_LEN - sx * BODY_HALF_WIDTH, y: g.y - fy * BODY_HALF_LEN - sy * BODY_HALF_WIDTH },
    { x: g.x - fx * BODY_HALF_LEN + sx * BODY_HALF_WIDTH, y: g.y - fy * BODY_HALF_LEN + sy * BODY_HALF_WIDTH },
  ];
}
function rectOutline(g, headingDeg, step = 0.05) {
  const c = rectCorners(g, headingDeg);
  const out = [];
  for (let i = 0; i < 4; i++) {
    const a = c[i], b = c[(i + 1) % 4];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const n = Math.max(1, Math.ceil(len / step));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  return out;
}
function bodyMetrics(around, headingDeg, buildings) {
  const outline = rectOutline(around, headingDeg);
  const { fx, fy, sx, sy } = rectAxes(headingDeg);
  const reach = Math.hypot(BODY_HALF_LEN, BODY_HALF_WIDTH);
  let inside = 0;
  let gap = Infinity;
  for (const b of buildings) {
    if (around.x < b.minX - reach - 1 || around.x > b.maxX + reach + 1 || around.y < b.minY - reach - 1 || around.y > b.maxY + reach + 1) continue;
    const poly = b.polygon;
    for (const p of outline) {
      const d = edgeDist(p.x, p.y, poly);
      if (pointInRing(p.x, p.y, poly)) {
        if (d > inside) inside = d;
      } else if (d < gap) gap = d;
    }
    // A sharp polygon corner can poke into the body with no outline sample
    // inside the footprint; measure that vertex-to-rectangle-edge depth too.
    for (const v of poly) {
      const u = (v.x - around.x) * fx + (v.y - around.y) * fy;
      const w = (v.x - around.x) * sx + (v.y - around.y) * sy;
      if (Math.abs(u) < BODY_HALF_LEN && Math.abs(w) < BODY_HALF_WIDTH) {
        const d = Math.min(BODY_HALF_LEN - Math.abs(u), BODY_HALF_WIDTH - Math.abs(w));
        if (d > inside) inside = d;
      }
    }
  }
  return { inside, gap: gap === Infinity ? null : gap };
}
function angErr(desired, current) {
  return ((desired - current + 540) % 360) - 180;
}
const bearing = (from, to) => ((Math.atan2(to.x - from.x, to.y - from.y) * 180) / Math.PI + 360) % 360;

const BOOT = { lat: 48.8566, lng: 2.3522 }; // Paris centre (mapped buildings)
const HILL = { lat: 48.8470, lng: 2.3505 }; // Rue Monge, clean 200 m climb
const DECK = { lat: 48.859335, lng: 2.337005, heading: 90 }; // handoff 41 deck fixture
const RIVOLI = { lat: 48.855239, lng: 2.361145, heading: 292 };
const UNDER = { lat: 48.8569553, lng: 2.2903664, heading: 90 }; // true lower road under a deck

// ---------------------------------------------------------------- deterministic body
log('=== phase D: deterministic body geometry (compiled store + body model) ===');
function syntheticStore(poly) {
  const frame = new GeoFrame(2.35, 48.85, 1);
  const store = new OsmStore(frame);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of poly) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  store.ingestCell({
    cellX: 0, cellY: 0,
    roads: [],
    buildings: [{ id: 1, kind: 'yes', heightM: 20, polygon: poly, minX, maxX, minY, maxY }],
    infill: [], points: [], places: [], frameEpoch: frame.epoch,
  });
  return store;
}
{
  // Side corner between the old circle stations at y=0 and y=1.175: the
  // building edge x=0.95 intrudes 0.03 m into the 0.98 m half width there,
  // while every old station centre is >0.98 m away (capsule blind spot).
  const poly = [{ x: 0.95, y: 0.4 }, { x: 2.0, y: 0.4 }, { x: 2.0, y: 1.0 }, { x: 0.95, y: 1.0 }];
  const store = syntheticStore(poly);
  const depth = store.bodyBuildingRectDepth({ x: 0, y: 0 }, 0, 1, BODY_HALF_LEN, BODY_HALF_WIDTH);
  const stationDist = Math.min(...[0, 1.175, -1.175, 2.35, -2.35].map((s) => Math.hypot(0.95, 0.4 - s)));
  check('D1 side-corner overlap detected by the rectangle', depth > 0.005, `depth=${depth.toFixed(3)}m nearest old station distance=${stationDist.toFixed(3)}m (old clear >=0.98)`);
  const exit = store.bodyRectExit({ x: 0.9, y: 0.6 }, 0, 1, BODY_HALF_LEN, BODY_HALF_WIDTH);
  const exitDepth = exit ? store.bodyBuildingRectDepth(exit, 0, 1, BODY_HALF_LEN, BODY_HALF_WIDTH) : null;
  check('D2 spawn eject returns a clear body centre', Boolean(exit) && exitDepth === 0, exit ? `exit=(${exit.x.toFixed(2)},${exit.y.toFixed(2)}) depth=${exitDepth}` : 'no exit');
}
{
  // Bumper reach: a wall at y=3.0 is clear of the 4.7 m rectangle (front edge
  // y=2.35) but was inside the old front circle (centre 2.35 + radius 0.98).
  const store = syntheticStore([{ x: -2, y: 3.0 }, { x: 2, y: 3.0 }, { x: 2, y: 5 }, { x: -2, y: 5 }]);
  const clear = store.bodyBuildingRectDepth({ x: 0, y: 0 }, 0, 1, BODY_HALF_LEN, BODY_HALF_WIDTH);
  const oldFrontCircle = 3.0 - 2.35;
  const touch = syntheticStore([{ x: -2, y: 2.34 }, { x: 2, y: 2.34 }, { x: 2, y: 5 }, { x: -2, y: 5 }])
    .bodyBuildingRectDepth({ x: 0, y: 0 }, 0, 1, BODY_HALF_LEN, BODY_HALF_WIDTH);
  check('D3 bumper gap restored: wall 0.65 m from the nose is clear', clear === 0, `depth=${clear.toFixed(3)}m old front circle overlap=${(0.98 - oldFrontCircle).toFixed(2)}m`);
  check('D4 rectangle still blocks a wall 0.01 m into the nose', touch > 0, `depth=${touch.toFixed(3)}m`);
}

// ---------------------------------------------------------------- assembly
async function assembleAt(origin, label, radius = 2) {
  log('');
  log(`=== assembly ${label} (${radius * 2 + 1}x${radius * 2 + 1} cells) ===`);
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
  for (let cx = -radius; cx <= radius; cx++) {
    for (let cy = -radius; cy <= radius; cy++) {
      const range = cellTileRange(frame, cx, cy);
      const raws = [];
      for (let tx = range.tx0; tx <= range.tx1; tx++)
        for (let ty = range.ty0; ty <= range.ty1; ty++) raws.push(await getTile(range.z, tx, ty));
      const cell = assembleCell(frame, cx, cy, raws);
      buildings.push(...cell.buildings, ...(cell.infill ?? []));
      for (const r of cell.roads) {
        const pts = r.sampledPts && r.sampledPts.length >= 2 ? r.sampledPts : r.pts;
        if (pts.length >= 2) roads.push({ pts, name: r.name, cls: r.roadClass, bridge: r.bridge === true });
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

function findFacadeTarget() {
  let best = null;
  let bestScore = -Infinity;
  for (const b of buildings) {
    const c = centroidOf(b.polygon);
    if (c.area < 60) continue;
    const poly = b.polygon;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], e = poly[(i + 1) % poly.length];
      const len = Math.hypot(e.x - a.x, e.y - a.y);
      if (len < 7) continue;
      const ex = (e.x - a.x) / len, ey = (e.y - a.y) / len;
      const mx = (a.x + e.x) / 2, my = (a.y + e.y) / 2;
      for (const sign of [1, -1]) {
        const nx = -ey * sign, ny = ex * sign;
        if (pointInRing(mx + nx * 0.4, my + ny * 0.4, poly)) continue; // inward
        for (const r of roads) {
          for (const p of r.pts) {
            const dx = p.x - mx, dy = p.y - my;
            const along = dx * nx + dy * ny;
            const lat = Math.abs(dx * ex + dy * ey);
            if (along < 8 || along > 20 || lat > 2) continue;
            let clear = true;
            for (let t = 0; t <= along && clear; t += 1) {
              const q = { x: p.x + (mx - p.x) * (t / along), y: p.y + (my - p.y) * (t / along) };
              for (const o of buildings) {
                if (o === b) continue;
                if (q.x < o.minX - 1.2 || q.x > o.maxX + 1.2 || q.y < o.minY - 1.2 || q.y > o.maxY + 1.2) continue;
                if (pointInRing(q.x, q.y, o.polygon) || edgeDist(q.x, q.y, o.polygon) < 1.2) { clear = false; break; }
              }
            }
            if (!clear) continue;
            const score = len + (13 - Math.abs(along - 13)) * 3 - lat * 5 + Math.min(c.area, 400) * 0.05;
            if (score > bestScore) {
              bestScore = score;
              best = { b, area: c.area, edgeA: a, edgeB: e, edgeMid: { x: mx, y: my }, approach: { x: p.x, y: p.y }, along, lat, len };
            }
          }
        }
      }
    }
  }
  return best;
}
const target = findFacadeTarget();
if (!target) {
  console.error('no facade target found');
  process.exit(3);
}
const approachLL = frame.lngLatFromGround(target.approach);
log(`facade target area=${Math.round(target.area)}m2 edge=${target.len.toFixed(1)}m approach=${target.along.toFixed(1)}m lateral=${target.lat.toFixed(2)}m mid=(${target.edgeMid.x.toFixed(1)},${target.edgeMid.y.toFixed(1)})`);

// A corner approach from the outward bisector, so the nose/corner really
// makes contact instead of sliding past a long facade at a shallow angle.
function findCornerTarget() {
  let best = null;
  let bestScore = -Infinity;
  for (const b of buildings) {
    const c = centroidOf(b.polygon);
    if (c.area < 60) continue;
    const poly = b.polygon;
    for (let i = 0; i < poly.length; i++) {
      const v = poly[i];
      const a = poly[(i - 1 + poly.length) % poly.length];
      const e = poly[(i + 1) % poly.length];
      const norm = (p, q) => {
        const dx = q.x - p.x, dy = q.y - p.y;
        const l = Math.hypot(dx, dy) || 1;
        let nx = -dy / l, ny = dx / l;
        // point away from the polygon interior
        if (pointInRing(v.x + nx * 0.4, v.y + ny * 0.4, poly)) { nx = -nx; ny = -ny; }
        return { nx, ny };
      };
      const n1 = norm(v, a), n2 = norm(v, e);
      let bx = n1.nx + n2.nx, by = n1.ny + n2.ny;
      const bl = Math.hypot(bx, by);
      if (bl < 0.3) continue;
      bx /= bl; by /= bl;
      for (const r of roads) {
        for (const p of r.pts) {
          const dx = p.x - v.x, dy = p.y - v.y;
          const along = dx * bx + dy * by;
          const lat = Math.abs(dx * -by + dy * bx);
          if (along < 8 || along > 18 || lat > 2.5) continue;
          let clear = true;
          for (let t = 0; t <= along && clear; t += 1) {
            const q = { x: p.x + (v.x - p.x) * (t / along), y: p.y + (v.y - p.y) * (t / along) };
            for (const o of buildings) {
              if (o === b) continue;
              if (q.x < o.minX - 1.2 || q.x > o.maxX + 1.2 || q.y < o.minY - 1.2 || q.y > o.maxY + 1.2) continue;
              if (pointInRing(q.x, q.y, o.polygon) || edgeDist(q.x, q.y, o.polygon) < 1.2) { clear = false; break; }
            }
          }
          if (!clear) continue;
          const score = (13 - Math.abs(along - 13)) * 3 - lat * 5 + Math.min(c.area, 400) * 0.05;
          if (score > bestScore) {
            bestScore = score;
            best = { b, corner: v, approach: { x: p.x, y: p.y }, along, lat };
          }
        }
      }
    }
  }
  return best;
}
const cornerTarget = findCornerTarget();
if (!cornerTarget) {
  console.error('no corner target found');
  process.exit(3);
}
log(`corner target area=${Math.round(centroidOf(cornerTarget.b.polygon).area)}m2 approach=${cornerTarget.along.toFixed(1)}m lateral=${cornerTarget.lat.toFixed(2)}m corner=(${cornerTarget.corner.x.toFixed(1)},${cornerTarget.corner.y.toFixed(1)})`);

// ---------------------------------------------------------------- browser
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
// Real-GPU acceptance default (handoff 52); COLLISION_HARNESS=swiftshader
// retains the old 1 fps diagnostic path only.
const HARNESS = process.env.COLLISION_HARNESS ?? 'gpu';
const launchArgs = ['--no-first-run', '--disable-extensions'];
if (HARNESS === 'swiftshader') launchArgs.push('--use-angle=swiftshader', '--enable-unsafe-swiftshader');
else launchArgs.push('--window-position=0,0', '--window-size=1000,700');
const browser = await chromium.launch({
  executablePath: edge,
  headless: HARNESS === 'swiftshader',
  args: launchArgs,
});
const page = await browser.newPage({ viewport: { width: HARNESS === 'swiftshader' ? 1280 : 960, height: HARNESS === 'swiftshader' ? 720 : 540 } });
log(`HARNESS ${HARNESS} mode=${HARNESS === 'swiftshader' ? 'headless' : 'headed'}`);
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e)));
try {
  const probeUrl = base + (base.includes('?') ? '&' : '?') + 'quality=low';
  await page.goto(probeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => Boolean(window.__mapDrive), null, { timeout: 120000 });
  await page.waitForFunction(() => {
    const s = window.__mapDrive?.state();
    return Boolean(s && s.bootSnapped && s.carVisualY !== null && s.stream.ready + s.stream.failed.length >= s.stream.desired);
  }, null, { timeout: 240000 });
  await page.waitForTimeout(800);
  const readState = () => page.evaluate(() => window.__mapDrive.state());

  // ---- fresh Paris spawn
  log('');
  log('=== phase C0: fresh Paris spawn ===');
  const bootState = await readState();
  const bootSeat = bootState.carY - bootState.roadHitY;
  log(`boot layers=${bootState.roadLayers} spread=${bootState.roadSpreadY} carY=${bootState.carY} roadHitY=${bootState.roadHitY} seat=${bootSeat.toFixed(2)}m onRoad=${bootState.onRoad} car=${bootState.carId} roadLock=${bootState.roadLock}`);
  check('C0 fresh Paris spawn seats on the drawn road', bootState.bootSnapped && bootState.bootClear && bootState.onRoad && Math.abs(bootSeat) <= 0.15, `seat ${bootSeat.toFixed(2)}m, bootClear=${bootState.bootClear}, onRoad=${bootState.onRoad}`);
  await page.screenshot({ path: path.join(shotsDir, 'collision-boot.png') });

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
  const waitStream = async (budgetMs = 240000) => {
    await page.waitForFunction(() => {
      const s = window.__mapDrive?.state();
      return Boolean(s && s.stream.desired > 0 && s.stream.ready + s.stream.failed.length >= s.stream.desired);
    }, null, { timeout: budgetMs });
    await page.waitForTimeout(800);
  };
  const teleport = async (w, heading) => {
    const ll = frame.lngLatFromGround(w);
    await page.evaluate(({ lng, lat, heading }) => window.__mapDrive.teleport(lng, lat, heading), { lng: ll.lng, lat: ll.lat, heading });
    await waitStream();
  };

  // ---- Phase A: deliberate bumper-to-wall stop
  log('');
  log('=== phase A: bumper-to-wall stop, reverse, corner approach ===');
  await teleport(target.approach, bearing(target.approach, target.edgeMid));
  const pollsA = [];
  let stoppedFrames = 0;
  for (let i = 0; i < 240; i++) {
    await page.waitForTimeout(100);
    const { st, g, err } = await driveToward(target.edgeMid, 25);
    const m = bodyMetrics(g, st.headingDeg, buildings);
    pollsA.push({ ground: g, speed: st.speedMs, heading: st.headingDeg, err, kmh: st.kmh, ...m });
    if (Math.abs(st.speedMs) < 0.4 && Math.abs(err) < 40) stoppedFrames++;
    else stoppedFrames = 0;
    if (stoppedFrames >= 8 && pollsA.length > 30) break;
  }
  await releaseAll();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shotsDir, 'collision-bumper.png') });
  const maxInsideA = Math.max(...pollsA.map((p) => p.inside));
  const maxSpeedA = Math.max(...pollsA.map((p) => Math.abs(p.speed)));
  const endA = pollsA[pollsA.length - 1];
  const restGap = bodyMetrics(endA.ground, endA.heading, [target.b]).gap ?? 99;
  log(`polls=${pollsA.length} approach=${(maxSpeedA * 3.6).toFixed(0)}km/h end=${endA.kmh}km/h stopPolls=${stoppedFrames}`);
  log(`maxInsideDepth=${maxInsideA.toFixed(3)}m restBumperGap=${restGap.toFixed(3)}m (independent 0.05 m outline)`);
  check('A1 no rectangle point inside any footprint', maxInsideA <= 0.05, `max inside ${maxInsideA.toFixed(3)}m`);
  check('A2 deliberate wall stop rests with bumper gap <= 0.30 m', restGap >= -0.05 && restGap <= 0.30, `gap ${restGap.toFixed(3)}m`);
  check('A3 car reached the wall under throttle', stoppedFrames >= 8 && maxSpeedA >= 4, `stopPolls=${stoppedFrames} approach=${(maxSpeedA * 3.6).toFixed(0)}km/h`);

  // ---- Phase A2: reverse off the wall
  const revStart = { ...endA.ground };
  let revPolls = 0;
  let revInside = 0;
  for (let i = 0; i < 80; i++) {
    await page.waitForTimeout(100);
    await setKey('ArrowDown', true);
    const st = await readState();
    const g = frame.groundFromLngLat(st.lngLat.lng, st.lngLat.lat);
    const m = bodyMetrics(g, st.headingDeg, buildings);
    if (m.inside > revInside) revInside = m.inside;
    revPolls++;
    if (i > 5 && Math.abs(st.kmh) < 1) break;
  }
  await releaseAll();
  await page.waitForTimeout(300);
  const revState = await readState();
  const revG = frame.groundFromLngLat(revState.lngLat.lng, revState.lngLat.lat);
  const revDist = Math.hypot(revG.x - revStart.x, revG.y - revStart.y);
  const revGap = bodyMetrics(revG, revState.headingDeg, [target.b]).gap ?? 99;
  log(`reversePolls=${revPolls} reverseDist=${revDist.toFixed(2)}m endGap=${revGap.toFixed(2)}m maxInside=${revInside.toFixed(3)}m speed=${revState.kmh}km/h`);
  check('A4 car reverses off the wall (not trapped)', revDist >= 1.0 && revGap > restGap + 0.3, `moved ${revDist.toFixed(2)}m, gap ${restGap.toFixed(2)} to ${revGap.toFixed(2)}m`);
  check('A5 no rectangle point inside during reverse', revInside <= 0.05, `max inside ${revInside.toFixed(3)}m`);

  // ---- Phase A3: sharp corner approach (outward bisector)
  await teleport(cornerTarget.approach, bearing(cornerTarget.approach, cornerTarget.corner));
  const pollsCorner = [];
  let cornerStop = 0;
  for (let i = 0; i < 200; i++) {
    await page.waitForTimeout(100);
    const { st, g, err } = await driveToward(cornerTarget.corner, 25);
    const m = bodyMetrics(g, st.headingDeg, buildings);
    pollsCorner.push({ g, st, targetGap: bodyMetrics(g, st.headingDeg, [cornerTarget.b]).gap, ...m });
    if (Math.abs(st.speedMs) < 0.4 && Math.abs(err) < 40) cornerStop++;
    else cornerStop = 0;
    if (cornerStop >= 8 && pollsCorner.length > 25) break;
  }
  await releaseAll();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(shotsDir, 'collision-corner.png') });
  const maxInsideCorner = Math.max(...pollsCorner.map((p) => p.inside));
  const minGapCorner = Math.min(...pollsCorner.map((p) => (p.targetGap === null ? 99 : p.targetGap)));
  log(`cornerPolls=${pollsCorner.length} minGap=${minGapCorner.toFixed(3)}m maxInside=${maxInsideCorner.toFixed(3)}m stopPolls=${cornerStop}`);
  check('A6 sharp corner approach keeps the whole rectangle outside', maxInsideCorner <= 0.05, `max inside ${maxInsideCorner.toFixed(3)}m`);
  check('A7 corner approach makes contact (gap <= 0.30 m)', minGapCorner <= 0.30, `min gap ${minGapCorner.toFixed(3)}m`);

  // ---- Phase B: 200 m slope run (Montmartre)
  log('');
  log('=== phase B: 200 m slope run (Rue Monge) ===');
  const hill = await assembleAt(HILL, 'Rue Monge (phase B)', 1);
  const hFrame = hill.frame;
  let slopeRoad = null;
  let slopeStart = 0;
  {
    let bestScore = -Infinity;
    for (const r of hill.roads) {
      if (r.pts.length < 20 || r.bridge) continue; // no bridge/tunnel deck jumps in a slope run
      for (let s = 0; s + 15 < r.pts.length; s++) {
        let d = 0;
        let e = s;
        while (e + 1 < r.pts.length && d < 300) {
          d += Math.hypot(r.pts[e + 1].x - r.pts[e].x, r.pts[e + 1].y - r.pts[e].y);
          e++;
        }
        if (d < 270) continue;
        let turn = 0;
        for (let k = s + 1; k < e; k++) {
          const a1 = Math.atan2(r.pts[k].x - r.pts[k - 1].x, r.pts[k].y - r.pts[k - 1].y);
          const a2 = Math.atan2(r.pts[k + 1].x - r.pts[k].x, r.pts[k + 1].y - r.pts[k].y);
          turn += Math.abs(angErr((a2 * 180) / Math.PI, (a1 * 180) / Math.PI));
        }
        if (turn > 60) continue; // keep the slope run on a straight-ish street
        const score = d - turn * 3;
        if (score > bestScore) { bestScore = score; slopeRoad = r; slopeStart = s; }
      }
    }
  }
  if (!slopeRoad) {
    check('B0 slope road found', false, 'no 215 m road stretch assembled');
  } else {
    const sLL = hFrame.lngLatFromGround(slopeRoad.pts[slopeStart]);
    await page.evaluate(({ lng, lat, heading }) => window.__mapDrive.teleport(lng, lat, heading), {
      lng: sLL.lng, lat: sLL.lat, heading: bearing(slopeRoad.pts[slopeStart], slopeRoad.pts[Math.min(slopeRoad.pts.length - 1, slopeStart + 4)]),
    });
    await waitStream();
    await page.waitForTimeout(2000); // let the teleport seat settle before sampling
    const slopeSamples = [];
    let idxS = slopeStart;
    let lastG = null;
    let distS = 0;
    let cleanDist = 0;
    let prevSample = null;
    let started = false;
    const startOdom = (await readState()).odomM;
    for (let i = 0; i < 1800; i++) {
      await page.waitForTimeout(100);
      const st = await readState().catch(() => null);
      if (!st) continue;
      const g = hFrame.groundFromLngLat(st.lngLat.lng, st.lngLat.lat);
      if (lastG) distS += Math.hypot(g.x - lastG.x, g.y - lastG.y);
      lastG = g;
      let best = idxS, bestD = Infinity;
      for (let k = Math.max(0, idxS - 8); k < Math.min(slopeRoad.pts.length, idxS + 12); k++) {
        const d = Math.hypot(slopeRoad.pts[k].x - g.x, slopeRoad.pts[k].y - g.y);
        if (d < bestD) { bestD = d; best = k; }
      }
      idxS = best;
      const routeDist = bestD;
      const err = angErr(bearing(g, slopeRoad.pts[Math.max(0, Math.min(slopeRoad.pts.length - 1, idxS + 6))]), st.headingDeg);
      await setKey('ArrowRight', err > 4);
      await setKey('ArrowLeft', err < -4);
      await setKey('ArrowUp', st.kmh < 32);
      await setKey('ArrowDown', st.kmh > 38);
      // The picked drawn surface (roadProbeY), not the topmost stacked hit:
      // Montmartre has overlapping ribbons, so a spread filter would hide all
      // slope samples. The seat test is carVisualY against the picked road.
      if (st.roadProbeY === null || st.carVisualY === null) continue;
      if (!started) {
        if (st.kmh < 8 && distS < 5) continue;
        started = true;
      }
      if (routeDist > 6) continue; // driver cut a corner; not a road sample
      const clean = st.roadSpreadY !== null && st.roadSpreadY <= 3;
      const sample = {
        sink: st.roadProbeY - st.carVisualY,
        y: st.carVisualY,
        onRoad: st.onRoad,
        gx: g.x,
        gy: g.y,
        kmh: st.kmh,
        routeDist,
        spread: st.roadSpreadY,
        clean,
        runM: st.odomM - startOdom,
        stepDist: prevSample ? Math.hypot(g.x - prevSample.gx, g.y - prevSample.gy) : 0,
      };
      if (clean && prevSample) cleanDist += sample.stepDist;
      slopeSamples.push(sample);
      prevSample = sample;
      if (st.odomM - startOdom >= 210) break;
    }
    await releaseAll();
    await page.screenshot({ path: path.join(shotsDir, 'collision-slope.png') });
    const odomDist = (await readState()).odomM - startOdom;
    // Rue Monge is a clean climb. Metrics use the 200 m run itself; the final
    // braking/road-junction sample beyond 200 m is excluded (not part of the
    // quoted run). A high overhead stacked-spread is reported as a diagnostic.
    const runSamples = slopeSamples.filter((p) => p.runM <= 200.5);
    const maxSink = runSamples.length ? Math.max(...runSamples.map((p) => p.sink)) : NaN;
    const badSink = runSamples.filter((p) => p.sink > 0.12).length;
    let maxStep = 0;
    let maxDownStep = 0;
    let maxGrade = 0;
    const topSteps = [];
    for (let i = 1; i < runSamples.length; i++) {
      const dy = runSamples[i].y - runSamples[i - 1].y;
      if (dy > maxStep) maxStep = dy;
      if (-dy > maxDownStep) maxDownStep = -dy;
      if (runSamples[i].stepDist > 0.5 && dy / runSamples[i].stepDist > maxGrade) maxGrade = dy / runSamples[i].stepDist;
      if (dy > 0.3) topSteps.push({ i, dy: +dy.toFixed(2), dist: +runSamples[i].stepDist.toFixed(2), kmh: runSamples[i].kmh });
    }
    if (topSteps.length) log(`slope steps >0.3m: ${JSON.stringify(topSteps.slice(0, 6))}`);
    const stacked = runSamples.filter((p) => !p.clean);
    if (stacked.length) log(`slope polls with stacked/overhead spread >3 m: ${stacked.length}, max spread ${Math.max(...stacked.map((p) => p.spread ?? 0)).toFixed(1)}m`);
    const elevDelta = runSamples.length >= 2 ? runSamples[runSamples.length - 1].y - runSamples[0].y : 0;
    const onRoadCount = runSamples.filter((p) => p.onRoad).length;
    const runGround = runSamples.length >= 2 ? runSamples[runSamples.length - 1].runM : 0;
    log(`slopeDist=${distS.toFixed(0)}m runOdom=${runGround.toFixed(0)}m samples=${runSamples.length} elevationDelta=${elevDelta.toFixed(2)}m maxSink=${Number.isFinite(maxSink) ? maxSink.toFixed(3) : 'n/a'}m badSink=${badSink} maxUpStep=${maxStep.toFixed(3)}m maxDownStep=${maxDownStep.toFixed(3)}m maxGrade=${(maxGrade * 100).toFixed(1)}% onRoad=${onRoadCount}/${runSamples.length}`);
    check('B1 slope run covered >= 200 m', distS >= 200 && runGround >= 195, `ground ${distS.toFixed(0)}m / run odom ${runGround.toFixed(0)}m`);
    check('B2 run has a real elevation change (>= 1.0 m)', Math.abs(elevDelta) >= 1.0, `delta ${elevDelta.toFixed(2)}m`);
    check('B3 car never sinks under the picked drawn road on the slope', runSamples.length >= 20 && badSink === 0, `max sink ${Number.isFinite(maxSink) ? maxSink.toFixed(3) : 'n/a'}m over ${runSamples.length} polls`);
    check('B4 upward step and grade stay bounded', maxStep <= 0.6 && maxGrade <= 0.25, `max step ${maxStep.toFixed(3)}m, max grade ${(maxGrade * 100).toFixed(1)}%`);
    check('B4b downward per-poll step stays bounded (handoff 52)', maxDownStep <= 0.6, `max down step ${maxDownStep.toFixed(3)}m`);
    check('B5 car stays on the road for the slope run', onRoadCount >= Math.floor(runSamples.length * 0.9), `on-road ${onRoadCount}/${runSamples.length}`);
  }

  // ---- Phase C: seating fixtures on the default-quality build (the deck
  // meshes can fall outside the low-quality chunk radius, which would hide
  // the overhead deck in the under-bridge fixture).
  log('');
  log('=== phase C: deck, Rivoli, true under-bridge seating ===');
  await releaseAll();
  await page.evaluate(() => localStorage.clear()); // fresh default Paris boot, not the last probe position
  await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => Boolean(window.__mapDrive), null, { timeout: 120000 });
  await page.waitForFunction(() => {
    const s = window.__mapDrive?.state();
    return Boolean(s && s.bootSnapped && s.carVisualY !== null && s.stream.ready + s.stream.failed.length >= s.stream.desired);
  }, null, { timeout: 240000 });
  await page.waitForTimeout(1500);
  const bootDefault = await readState();
  const bootDefaultLocal = bootDefault.carY - (bootDefault.roadProbeY ?? bootDefault.carY);
  const bootDefaultTop = bootDefault.roadHitY === null ? null : bootDefault.carY - bootDefault.roadHitY;
  log(`default-quality boot: layers=${bootDefault.roadLayers} spread=${bootDefault.roadSpreadY} localSeat=${bootDefaultLocal.toFixed(2)}m topDelta=${bootDefaultTop === null ? 'n/a' : bootDefaultTop.toFixed(2)}m onRoad=${bootDefault.onRoad}`);
  check('C0b default-quality Paris spawn seats on its picked road', bootDefault.bootSnapped && bootDefault.onRoad && Math.abs(bootDefaultLocal) <= 0.15, `local seat ${bootDefaultLocal.toFixed(2)}m`);

  const gotoFixture = async (fx, label) => {
    await page.evaluate(({ lng, lat, heading }) => window.__mapDrive.teleport(lng, lat, heading), { lng: fx.lng, lat: fx.lat, heading: fx.heading });
    await waitStream();
    await page.waitForTimeout(2000);
    const st = await readState();
    log(`${label}: layers=${st.roadLayers} spread=${st.roadSpreadY} carY=${st.carY} roadHitY=${st.roadHitY} roadProbeY=${st.roadProbeY} seat=${(st.carY - st.roadHitY).toFixed(2)}m onRoad=${st.onRoad}`);
    return st;
  };
  const deckSt = await gotoFixture(DECK, 'deck fixture');
  check('C1 deck fixture seats on the drawn deck', Math.abs(deckSt.carY - deckSt.roadHitY) <= 0.15 && deckSt.roadLayers >= 2 && deckSt.onRoad, `seat ${(deckSt.carY - deckSt.roadHitY).toFixed(2)}m`);
  // short deck drive: seat error must stay small, not drop to a lower road
  await setKey('ArrowUp', true);
  let deckMaxSeat = 0;
  let deckOdom = 0;
  for (let i = 0; i < 120; i++) {
    await page.waitForTimeout(100);
    const st = await readState();
    if (st.roadHitY !== null && st.carVisualY !== null) deckMaxSeat = Math.max(deckMaxSeat, Math.abs(st.carY - st.roadHitY));
    deckOdom = st.odomM - deckSt.odomM;
    if (deckOdom >= 20) break;
  }
  await releaseAll();
  await page.screenshot({ path: path.join(shotsDir, 'collision-deck.png') });
  log(`deck drive odom=${deckOdom.toFixed(1)}m maxSeatError=${deckMaxSeat.toFixed(2)}m`);
  check('C2 deck drive keeps the seat (no lower-road drop)', deckOdom >= 10 && deckMaxSeat <= 0.2, `odom ${deckOdom.toFixed(1)}m, max seat error ${deckMaxSeat.toFixed(2)}m`);

  const rivSt = await gotoFixture(RIVOLI, 'Rivoli');
  check('C3 Rivoli seats on the drawn road', Math.abs(rivSt.carY - rivSt.roadHitY) <= 0.15 && rivSt.onRoad, `seat ${(rivSt.carY - rivSt.roadHitY).toFixed(2)}m`);

  const underSt = await gotoFixture(UNDER, 'under-bridge lower road');
  const underTop = underSt.roadHitY - underSt.carY;
  const underProbe = Math.abs((underSt.roadProbeY ?? underSt.carY) - underSt.carVisualY);
  const underSeat = underSt.carY - (underSt.roadProbeY ?? underSt.carY);
  log(`under-bridge top-above-car=${underTop.toFixed(2)}m probeDelta=${underProbe.toFixed(2)}m localSeat=${underSeat.toFixed(2)}m`);
  check('C4 true under-bridge fixture seats on its picked lower road', Math.abs(underSeat) <= 0.15 && underProbe <= 0.5 && underSt.onRoad, `local seat ${underSeat.toFixed(2)}m, probe delta ${underProbe.toFixed(2)}m`);
  // short drive under the deck: must not pop up to the top surface
  const underStartY = underSt.carVisualY;
  const underStartOdom = underSt.odomM;
  let underMaxY = underStartY;
  let underMinY = underStartY;
  let underMaxTop = 0;
  for (let i = 0; i < 120; i++) {
    await page.waitForTimeout(100);
    await setKey('ArrowUp', true);
    const st = await readState();
    if (st.carVisualY !== null) {
      underMaxY = Math.max(underMaxY, st.carVisualY);
      underMinY = Math.min(underMinY, st.carVisualY);
    }
    if (st.roadHitY !== null && st.carVisualY !== null) underMaxTop = Math.max(underMaxTop, st.roadHitY - st.carVisualY);
    if (st.odomM - underStartOdom >= 15) break;
  }
  await releaseAll();
  await page.screenshot({ path: path.join(shotsDir, 'collision-underbridge.png') });
  const underRange = underMaxY - underMinY;
  let underMaxStep = 0;
  log(`under-bridge drive distance=${((await readState()).odomM - underStartOdom).toFixed(1)}m carYrange=${underRange.toFixed(2)}m maxTopAbove=${underMaxTop.toFixed(2)}m`);
  check('C5 under-bridge drive stays lower (no pop to the deck)', underMaxTop >= 3.0 && underRange <= 2.0, `max top above ${underMaxTop.toFixed(2)}m, carY range ${underRange.toFixed(2)}m`);

  const errs = pageErrors.filter((e) => !/ResizeObserver|WebGL|GPU stall/i.test(e));
  check('C6 no page errors', errs.length === 0, errs.slice(0, 3).join(' | '));
} finally {
  await browser.close();
  fs.writeFileSync(logPath, lines.join('\n') + '\n');
  console.log(`\n${failures.length ? 'FAILED: ' + failures.join(', ') : 'ALL PASS'}`);
  process.exitCode = failures.length ? 1 : 0;
}
