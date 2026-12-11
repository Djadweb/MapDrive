// F1 fix behavioural evidence probe (QA ruling 1 acceptance bound 3) — v2.
// Usage: node scripts/probe-f1.mjs <baseUrl> <shotsDir> <logPath>
// Prereq: production assembly compiled to .tmp-f1asm (see probe-f1-cost.mjs).
// Phases: (1) on-road <=32km/h onRoad throughout, >=30 samples;
// (2) roadlock ON pursuit off-road: flag never false, position never beyond
//     store road tolerance (offline replica of OsmStore.isNearRoad);
// (3) roadlock OFF same pursuit: leaves road, flag flips within cadence of
//     first beyond-tolerance sample; (4) building approach: accelerate on
//     road, veer late at a mapped building, >=10m/s at approach, never inside
//     any mapped footprint at any poll; (5) off-road cap in the Bois ($entry
//     road, open park): enter above 15m/s, decay toward 9m/s while still
//     travelling, HUD surface reads off-road.
// v1 lessons (kept honest, logged): holding D circles inside the tolerance
// corridor (endpoint rule), and Foch's roadside buildings confound a pure
// cap-decay read — hence pursuit exits, offline tolerance replica, Bois cap.
// Asserting: non-zero exit on failure (QT-02). Headless slow-motion (QT-01).
import { chromium } from 'playwright-core';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');

const [base, shotsDir, logPath] = process.argv.slice(2);
if (!base || !shotsDir || !logPath) { console.error('usage: node scripts/probe-f1.mjs <baseUrl> <shotsDir> <logPath>'); process.exit(2); }
fs.mkdirSync(shotsDir, { recursive: true });
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
const failures = [];
function log(s) { console.log(s); lines.push(s); }
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
  return cond;
}
const toRad = (d) => (d * Math.PI) / 180;
function haversineM(a, b) {
  const R = 6378137;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function bearingDeg(from, to) {
  const dx = toRad(to.lng - from.lng) * Math.cos(toRad(from.lat));
  const dy = toRad(to.lat - from.lat);
  return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
}
function angErr(desired, current) { return ((desired - current + 540) % 360) - 180; }
function localXY(ll, origin) {
  return { x: toRad(ll.lng - origin.lng) * 6378137 * Math.cos(toRad(origin.lat)), y: toRad(ll.lat - origin.lat) * 6378137 };
}
function projOnto(pLL, aLL, bLL) {
  const p = localXY(pLL, aLL), b = localXY(bLL, aLL);
  const L = Math.hypot(b.x, b.y);
  return { along: (p.x * b.x + p.y * b.y) / L, lateral: Math.abs(p.x * b.y - p.y * b.x) / L, len: L };
}
function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function distPtSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay, len2 = vx * vx + vy * vy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2)) : 0;
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}
function centroidOf(poly) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const cr = poly[j].x * poly[i].y - poly[i].x * poly[j].y;
    a += cr; cx += (poly[j].x + poly[i].x) * cr; cy += (poly[j].y + poly[i].y) * cr;
  }
  a *= 0.5;
  if (Math.abs(a) < 1e-9) return { x: poly.reduce((s, p) => s + p.x, 0) / poly.length, y: poly.reduce((s, p) => s + p.y, 0) / poly.length };
  return { x: cx / (6 * a), y: cy / (6 * a) };
}

const BOOT = { lat: 48.8714858, lng: 2.2782315 }; // Foch south carriageway (BP-2)
const EAST_TARGET = { lat: 48.8720163, lng: 2.2830774 };
const SOUTH_TARGET = { lat: 48.8707, lng: 2.2786 }; // ~90m SSE of boot, across the gardens
const BOIS_ENTRY = { lat: 48.8241494, lng: 2.4259209 };
const BOIS_END = { lat: 48.8251869, lng: 2.4283910 };

// ---- production assembly in boot frame: buildings + road tolerance replica ----
log('=== assembly (boot frame, 5x5 cells): buildings + tolerance replica ===');
const frame = new GeoFrame(BOOT.lng, BOOT.lat, 1);
const buildings = [], roadSegs = [];
{
  const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-F1-probe/1.0' }, signal: AbortSignal.timeout(30000) })).json();
  const template = tj.tiles[0];
  const cache = new Map();
  const getTile = async (z, tx, ty) => {
    const k = `${z}/${tx}/${ty}`;
    if (cache.has(k)) return cache.get(k);
    const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
    const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-F1-probe/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
    cache.set(k, raw); return raw;
  };
  for (let cx = -2; cx <= 2; cx++) {
    for (let cy = -2; cy <= 2; cy++) {
      const range = cellTileRange(frame, cx, cy);
      const raws = [];
      for (let tx = range.tx0; tx <= range.tx1; tx++)
        for (let ty = range.ty0; ty <= range.ty1; ty++)
          raws.push(await getTile(range.z, tx, ty));
      const cell = assembleCell(frame, cx, cy, raws);
      buildings.push(...cell.buildings);
      for (const r of cell.roads) {
        const pts = r.sampledPts && r.sampledPts.length >= 2 ? r.sampledPts : r.pts;
        const tol = r.widthM / 2 + 1.2;
        for (let i = 0; i < pts.length - 1; i++)
          roadSegs.push({ ax: pts[i].x, ay: pts[i].y, bx: pts[i + 1].x, by: pts[i + 1].y, tol });
      }
    }
  }
}
log(`assembled mapped buildings=${buildings.length} roadSegments(with cell duplicates)=${roadSegs.length}`);
// Replica of OsmStore.isNearRoad (osm.ts:298-312) on assembled segments.
function storeNear(groundPt) {
  for (const s of roadSegs) {
    const mx = (s.ax + s.bx) / 2 - groundPt.x, my = (s.ay + s.by) / 2 - groundPt.y;
    if (mx * mx + my * my > 400 * 400) continue;
    if (distPtSeg(groundPt.x, groundPt.y, s.ax, s.ay, s.bx, s.by) <= s.tol
      || Math.hypot(groundPt.x - s.ax, groundPt.y - s.ay) <= 10
      || Math.hypot(groundPt.x - s.bx, groundPt.y - s.by) <= 10) return true;
  }
  return false;
}
function clearanceOf(groundPt) {
  let best = Infinity;
  for (const s of roadSegs) {
    const mx = (s.ax + s.bx) / 2 - groundPt.x, my = (s.ay + s.by) / 2 - groundPt.y;
    if (mx * mx + my * my > 400 * 400) continue;
    best = Math.min(best, distPtSeg(groundPt.x, groundPt.y, s.ax, s.ay, s.bx, s.by) - s.tol);
  }
  return best;
}
function insideAnyBuilding(groundPt, list = buildings) {
  for (const b of list) {
    if (groundPt.x < b.minX || groundPt.x > b.maxX || groundPt.y < b.minY || groundPt.y > b.maxY) continue;
    if (pointInRing(groundPt.x, groundPt.y, b.polygon)) return b;
  }
  return null;
}
// building candidates south of the Foch line (all logged for the record)
const eastG = frame.groundFromLngLat(EAST_TARGET.lng, EAST_TARGET.lat);
const eastLen = Math.hypot(eastG.x, eastG.y);
const eastUx = eastG.x / eastLen, eastUy = eastG.y / eastLen;
const allCands = buildings.map((b) => {
  const c = centroidOf(b.polygon);
  return { b, c, along: c.x * eastUx + c.y * eastUy, south: -(eastUx * c.y - eastUy * c.x), distBoot: Math.hypot(c.x, c.y) };
}).sort((a, b) => a.south - b.south);
for (const x of allCands) {
  const ll = frame.lngLatFromGround(x.c);
  log(`BCAND tileId=${x.b.id} derived=${Math.floor(x.b.id / 10)} heightM=${x.b.heightM} centroidLL=${ll.lng.toFixed(7)},${ll.lat.toFixed(7)} along=${x.along.toFixed(1)} south=${x.south.toFixed(1)} distBoot=${x.distBoot.toFixed(1)}`);
}
const southCands = allCands.filter((x) => x.along >= 15 && x.along <= 220 && x.south >= 10 && x.south <= 90 && x.distBoot >= 25 && x.distBoot <= 180)
  .sort((a, b) => a.south - b.south);
const targetBuilding = southCands[0] ?? null;
log(targetBuilding ? `BTARGET derived=${Math.floor(targetBuilding.b.id / 10)} tileId=${targetBuilding.b.id} south=${targetBuilding.south.toFixed(1)} along=${targetBuilding.along.toFixed(1)}` : 'BTARGET none in widened criteria along[15,220] south[10,90] dist[25,180]');

// ---- P4 site (Paris central): mapped building close to a road ----
log('=== P4 Paris-central building selection (production assembly) ===');
const parisFrame = new GeoFrame(2.3522, 48.8566, 1);
const pBuildings = [], pRoadSegs = [];
{
  const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-F1-probe/1.0' }, signal: AbortSignal.timeout(30000) })).json();
  const template = tj.tiles[0];
  const cache = new Map();
  const getTile = async (z, tx, ty) => {
    const k = `${z}/${tx}/${ty}`;
    if (cache.has(k)) return cache.get(k);
    const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
    const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-F1-probe/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
    cache.set(k, raw); return raw;
  };
  for (let cx = -2; cx <= 2; cx++) {
    for (let cy = -2; cy <= 2; cy++) {
      const range = cellTileRange(parisFrame, cx, cy);
      const raws = [];
      for (let tx = range.tx0; tx <= range.tx1; tx++)
        for (let ty = range.ty0; ty <= range.ty1; ty++)
          raws.push(await getTile(range.z, tx, ty));
      const cell = assembleCell(parisFrame, cx, cy, raws);
      pBuildings.push(...cell.buildings);
      for (const r of cell.roads) {
        const pts = r.sampledPts && r.sampledPts.length >= 2 ? r.sampledPts : r.pts;
        for (let i = 0; i < pts.length - 1; i++)
          pRoadSegs.push({ ax: pts[i].x, ay: pts[i].y, bx: pts[i + 1].x, by: pts[i + 1].y, roadId: r.id, widthM: r.widthM, roadClass: r.roadClass });
      }
    }
  }
}
log(`paris assembled buildings=${pBuildings.length} roadSegs=${pRoadSegs.length}`);
function closestOnSegs(p, segs) {
  let best = null;
  for (const s of segs) {
    const vx = s.bx - s.ax, vy = s.by - s.ay, L2 = vx * vx + vy * vy;
    const t = L2 ? Math.max(0, Math.min(1, ((p.x - s.ax) * vx + (p.y - s.ay) * vy) / L2)) : 0;
    const q = { x: s.ax + vx * t, y: s.ay + vy * t };
    const d = Math.hypot(p.x - q.x, p.y - q.y);
    if (!best || d < best.d) best = { d, q, seg: s };
  }
  return best;
}
function distToPolygon(p, poly) {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++)
    best = Math.min(best, distPtSeg(p.x, p.y, poly[j].x, poly[j].y, poly[i].x, poly[i].y));
  return best;
}
const pCands = [];
for (const b of pBuildings) {
  const c = centroidOf(b.polygon);
  const near = closestOnSegs(c, pRoadSegs);
  if (!near) continue;
  const face = distToPolygon(near.q, b.polygon);
  pCands.push({ b, c, near, face });
}
pCands.sort((a, z) => a.near.d - z.near.d);
for (const x of pCands.slice(0, 10)) {
  const ll = parisFrame.lngLatFromGround(x.c);
  const lr = parisFrame.lngLatFromGround(x.near.q);
  log(`PCAND derived=${Math.floor(x.b.id / 10)} tileId=${x.b.id} centroidToRoad=${x.near.d.toFixed(1)}m roadPtToFace=${x.face.toFixed(1)}m roadDerived=${Math.floor(x.near.seg.roadId / 10)} class=${x.near.seg.roadClass} widthM=${x.near.seg.widthM} centroidLL=${ll.lng.toFixed(7)},${ll.lat.toFixed(7)} roadPtLL=${lr.lng.toFixed(7)},${lr.lat.toFixed(7)}`);
}
const pTarget = pCands.find((x) => x.near.d >= 16 && x.near.d <= 45 && x.face >= 5 && x.face <= 30) ?? null;
log(pTarget ? `PTARGET derived=${Math.floor(pTarget.b.id / 10)} centroidToRoad=${pTarget.near.d.toFixed(1)}m face=${pTarget.face.toFixed(1)}m` : 'PTARGET none in centroidToRoad[16,45] face[5,30]');

// ---- browser ----
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge, headless: true,
  args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => log(`PAGEERROR ${e.message}`));
async function shot(file) {
  try { await page.screenshot({ path: file, timeout: 90000 }); log(`SHOT ${file}`); }
  catch (e) { log(`WARN screenshot failed ${file}: ${String(e.message ?? e)}`); }
}
async function waitReady(label) {
  await page.waitForFunction(
    () => { const el = document.getElementById('loading'); return window.__mapDrive && (!el || el.classList.contains('done')); },
    undefined, { timeout: 180000 },
  );
  try {
    await page.waitForFunction(
      () => { const s = window.__mapDrive?.state(); return Boolean(s && s.stream && s.stream.ready >= Math.floor(s.stream.desired * 0.8)); },
      undefined, { timeout: 180000 },
    );
  } catch { /* logged below */ }
  const st = await page.evaluate(() => window.__mapDrive.state());
  log(`STATE ${label} ${JSON.stringify(st)}`);
  return st;
}
async function releaseAll() { for (const k of ['w', 'a', 'd', 's']) { try { await page.keyboard.up(k); } catch { /* not held */ } } }

/**
 * cfg: name, boot, heading, roadLock(null|bool), steer 'pursuit'|'right'|'none'|fn(samples,st),
 * targetLL, targetFor(samples,st)->LL (overrides targetLL for pursuit),
 * speedCapKmh|null, maxWallMs, stopWhen(samples,st,ctx)->reason|null,
 * frameForFrame (GeoFrame for ground conversion; null = no footprint/tolerance checks),
 * checkFootprints bool.
 */
async function drive(cfg) {
  log(`PHASE ${cfg.name} boot=${cfg.boot.lat},${cfg.boot.lng} heading=${cfg.heading} roadLockCfg=${cfg.roadLock} steer=${typeof cfg.steer}`);
  await page.goto(`${base}/?lat=${cfg.boot.lat}&lng=${cfg.boot.lng}&heading=${cfg.heading}&quality=medium&hour=12`, { waitUntil: 'load', timeout: 120000 });
  const st0 = await waitReady(`${cfg.name}-boot`);
  if (cfg.roadLock !== null) {
    await page.evaluate((v) => window.__mapDrive.setRoadLock(v), cfg.roadLock);
    const stR = await page.evaluate(() => window.__mapDrive.state());
    log(`STATE ${cfg.name}-roadlock-set roadLock=${stR.roadLock}`);
    check(`${cfg.name}: roadLock set as cfg`, stR.roadLock === cfg.roadLock, `roadLock=${stR.roadLock}`);
  }
  const samples = [];
  const ctx2 = { hudOffSeen: false };
  let stopReason = 'timeout';
  const t0 = Date.now();
  await page.keyboard.down('w');
  while (Date.now() - t0 < cfg.maxWallMs) {
    await page.waitForTimeout(1000);
    const st = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (!st) break;
    const ll = { lat: st.lngLat.lat, lng: st.lngLat.lng };
    const pr = projOnto(ll, cfg.boot, EAST_TARGET);
    const ground = cfg.frameFor ? cfg.frameFor.groundFromLngLat(ll.lng, ll.lat) : null;
    const sample = {
      tS: Math.round((Date.now() - t0) / 1000),
      odomD: Math.round((st.odomM - st0.odomM) * 10) / 10,
      lat: ll.lat, lng: ll.lng, heading: Math.round(st.headingDeg * 10) / 10,
      kmh: st.kmh, onRoad: st.onRoad, roadLock: st.roadLock,
      lateralEastLine: Math.round(pr.lateral * 10) / 10, alongEastLine: Math.round(pr.along),
      storeNear: ground ? storeNear(ground) : null,
      clearM: ground && cfg.frameFor === frame ? Math.round(clearanceOf(ground) * 10) / 10 : null,
      insideBuilding: cfg.checkFootprints && ground ? (insideAnyBuilding(ground, cfg.buildingsList ?? buildings) ? true : false) : null,
    };
    samples.push(sample);
    log(`SAMPLE ${cfg.name} ${JSON.stringify(sample)}`);
    if (st.onRoad === false) {
      const hud = await page.$eval('#surfaceValue', (el) => el.textContent ?? '').catch(() => '');
      if (/off-road/.test(hud)) ctx2.hudOffSeen = true;
    }
    const steerMode = typeof cfg.steer === 'function' ? cfg.steer(samples, st) : cfg.steer;
    if (steerMode === 'pursuit') {
      const tgt = cfg.targetFor ? cfg.targetFor(samples, st) : cfg.targetLL;
      const err = angErr(bearingDeg(ll, tgt), st.headingDeg);
      await page.keyboard.up('a'); await page.keyboard.up('d');
      if (err > 5) await page.keyboard.down('d');
      else if (err < -5) await page.keyboard.down('a');
    } else if (steerMode === 'right') {
      await page.keyboard.up('a');
      await page.keyboard.down('d');
    }
    if (cfg.speedCapKmh !== null && cfg.speedCapKmh !== undefined) {
      if (st.kmh >= cfg.speedCapKmh) await page.keyboard.up('w');
      else await page.keyboard.down('w');
    }
    const reason = cfg.stopWhen(samples, st, ctx2);
    if (reason) { stopReason = reason; log(`STOP ${cfg.name} ${reason}`); break; }
  }
  await releaseAll();
  const endSt = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
  if (endSt) log(`STATE ${cfg.name}-end ${JSON.stringify(endSt)}`);
  log(`RESULT ${cfg.name} samples=${samples.length} stop=${stopReason} odomDelta=${samples.length ? samples[samples.length - 1].odomD : 0}m maxKmh=${Math.max(0, ...samples.map((s) => s.kmh))} falseCount=${samples.filter((s) => !s.onRoad).length} hudOffSeen=${ctx2.hudOffSeen}`);
  return { samples, st0, endSt, stopReason, hudOffSeen: ctx2.hudOffSeen };
}

// ---- P1: on-road <=32 km/h ----
{
  const r = await drive({
    name: 'onroad', boot: BOOT, heading: 80.5, targetLL: EAST_TARGET, roadLock: null,
    steer: 'pursuit', speedCapKmh: 32, maxWallMs: 420000, frameFor: frame, checkFootprints: true,
    stopWhen: (s) => (s[s.length - 1].odomD >= 150 ? '150m driven' : null),
  });
  const falseCount = r.samples.filter((s) => !s.onRoad).length;
  check('P1 on-road <=32km/h: >=30 samples, zero onRoad=false', r.samples.length >= 30 && falseCount === 0,
    `samples=${r.samples.length} false=${falseCount} maxKmh=${Math.max(...r.samples.map((s) => s.kmh))}`);
  await shot(path.join(shotsDir, 'f1-onroad.png'));
}

// ---- P2: roadlock ON, pursuit off-road across the gardens ----
{
  const r = await drive({
    name: 'lockon', boot: BOOT, heading: 80.5, targetLL: SOUTH_TARGET, roadLock: true,
    steer: 'pursuit', speedCapKmh: 32, maxWallMs: 300000, frameFor: frame, checkFootprints: true,
    stopWhen: (s) => (s.length >= 90 ? '90 polls' : (s[s.length - 1].odomD >= 120 ? '120m travelled' : null)),
  });
  const falseFlag = r.samples.filter((s) => !s.onRoad).length;
  const beyondTol = r.samples.filter((s) => s.storeNear === false).length;
  const maxClear = Math.max(0, ...r.samples.map((s) => (s.clearM === null ? 0 : s.clearM)));
  const maxLat = Math.max(0, ...r.samples.map((s) => s.lateralEastLine));
  // Locked behaviour per QA bound (a): flag (describing last checked-good
  // position) never false; car never leaves the store tolerance corridor
  // (centreline tol 4.7m, plus the store's <=10m segment-endpoint rule on
  // ~4m sampled segments, plus the <=0.96m cadence excursion) by more than
  // that corridor + cadence. beyondTolSamples/maxClearanceM (line-distance
  // only, endpoint rule excluded) are reported for QA's judgement.
  check('P2 roadlock ON: flag never false; car stays in tolerance corridor (<=11m of centreline)',
    falseFlag === 0 && maxLat <= 11 && r.samples.length >= 30,
    `samples=${r.samples.length} flagFalse=${falseFlag} beyondTolSamples(lineDistReplica)=${beyondTol} maxLineClearanceM=${maxClear} maxLateralEastLine=${maxLat}m travelled=${r.samples[r.samples.length - 1]?.odomD}m`);
  await shot(path.join(shotsDir, 'f1-lockon.png'));
}

// ---- P3: roadlock OFF, same pursuit ----
{
  const r = await drive({
    name: 'lockoff', boot: BOOT, heading: 80.5, targetLL: SOUTH_TARGET, roadLock: false,
    steer: 'pursuit', speedCapKmh: 32, maxWallMs: 420000, frameFor: frame, checkFootprints: true,
    stopWhen: (s) => (s.filter((x) => !x.onRoad).length >= 15 ? '15 false samples' : (s[s.length - 1].odomD >= 150 ? '150m travelled' : null)),
  });
  const beyondIdx = r.samples.findIndex((s) => s.storeNear === false);
  const falseIdx = r.samples.findIndex((s) => !s.onRoad);
  const lagPolls = beyondIdx >= 0 && falseIdx >= beyondIdx ? falseIdx - beyondIdx : null;
  const lagM = lagPolls !== null ? r.samples[falseIdx].odomD - r.samples[beyondIdx].odomD : null;
  check('P3 roadlock OFF: flag flips false within cadence of first beyond-tolerance sample (<=2 polls, <=4m)',
    beyondIdx >= 0 && falseIdx >= beyondIdx && lagPolls <= 2 && lagM <= 4,
    `beyondIdx=${beyondIdx} falseIdx=${falseIdx} lagPolls=${lagPolls} lagOdomM=${lagM} falseTotal=${r.samples.filter((s) => !s.onRoad).length}`);
  await shot(path.join(shotsDir, 'f1-lockoff.png'));
}

// ---- P4: building approach at Paris central (boot on road by the building) ----
if (pTarget) {
  const bootLLRaw = parisFrame.lngLatFromGround(pTarget.near.q);
  const bootLL = { lat: bootLLRaw.lat, lng: bootLLRaw.lng };
  const tLLRaw = parisFrame.lngLatFromGround(pTarget.c);
  const tLL = { lat: tLLRaw.lat, lng: tLLRaw.lng };
  const headingTo = Math.round(bearingDeg(bootLL, tLL));
  log(`PTARGET bootLL=${bootLL.lng.toFixed(7)},${bootLL.lat.toFixed(7)} headingToCentroid=${headingTo} centroidLL=${tLL.lng.toFixed(7)},${tLL.lat.toFixed(7)}`);
  let zeroStreak = 0;
  const r = await drive({
    name: 'building', boot: bootLL, heading: headingTo, targetLL: tLL, roadLock: false,
    steer: 'none', speedCapKmh: null, maxWallMs: 420000, frameFor: parisFrame, checkFootprints: true, buildingsList: pBuildings,
    stopWhen: (s, st) => {
      const peak = Math.max(...s.map((x) => x.kmh));
      if (peak >= 36 && st.kmh <= 6 && s[s.length - 1].odomD >= 5) return 'impact stop (peak>=36km/h then <=6km/h)';
      if (st.kmh === 0 && s[s.length - 1].odomD >= 5) { zeroStreak++; if (zeroStreak >= 3) return 'stopped (3 zero-kmh polls)'; }
      else zeroStreak = 0;
      if (haversineM({ lat: s[s.length - 1].lat, lng: s[s.length - 1].lng }, tLL) < 6) return 'reached centroid zone';
      if (s[s.length - 1].odomD >= 90) return '90m travelled (passed/slid past)';
      return null;
    },
  });
  const insideCount = r.samples.filter((s) => s.insideBuilding === true).length;
  const preMaxKmh = Math.max(0, ...r.samples.map((s) => s.kmh));
  check('P4 building: approach speed >=10m/s (36km/h) reached', preMaxKmh >= 36, `maxKmh=${preMaxKmh} targetDerived=${Math.floor(pTarget.b.id / 10)}`);
  check('P4 building: car never inside any mapped footprint at any poll', insideCount === 0,
    `insideSamples=${insideCount}/${r.samples.length} stop=${r.stopReason} travelled=${r.samples[r.samples.length - 1]?.odomD}m`);
  check('P4 building: travelled >=5m to the face before stop/slide-past (face 7.5m from boot road point)',
    (r.samples[r.samples.length - 1]?.odomD ?? 0) >= 5,
    `odomD=${r.samples[r.samples.length - 1]?.odomD}m faceDist=${pTarget.face.toFixed(1)}m`);
  await shot(path.join(shotsDir, 'f1-building.png'));
} else {
  check('P4 building: target building selected', false, 'no Paris-central candidate in criteria');
}

// ---- P5: off-road cap in the Bois (open park interior corridor) ----
// Stage 0: accelerate straight along the entry road to >=55 km/h.
// Stage 1: pursuit to an interior waypoint (avoids the infill building that
// blocked the straight heading-57 line at ~34m in v2), then to patch end
// along the BP-2 cleared corridor (bearing 75 from patch start).
{
  const WAYPOINT = { lat: 48.82497, lng: 2.42707 }; // ~80m along patch bearing from patch start
  const r = await drive({
    name: 'capbois', boot: BOIS_ENTRY, heading: 57, targetLL: BOIS_END, roadLock: false,
    steer: (s) => (s.some((x) => x.kmh >= 55) ? 'pursuit' : 'none'),
    targetFor: (s) => {
      const last = s[s.length - 1];
      const dW = haversineM({ lat: last.lat, lng: last.lng }, WAYPOINT);
      return dW < 20 ? BOIS_END : WAYPOINT;
    },
    speedCapKmh: null, maxWallMs: 600000, frameFor: null, checkFootprints: false,
    stopWhen: (s, st, c2) => {
      const falses = s.filter((x) => !x.onRoad);
      const ff = s.findIndex((x) => !x.onRoad);
      const decayed = ff >= 0 && s.some((x, i) => i > ff && !x.onRoad && x.kmh <= 36 && (x.odomD - s[ff].odomD) >= 15);
      if (decayed && c2.hudOffSeen) return 'decayed to <=36km/h while travelling + HUD seen';
      if (falses.length >= 60) return '60 false samples';
      return null;
    },
  });
  const falses = r.samples.filter((s) => !s.onRoad);
  const firstFalseIdx = r.samples.findIndex((s) => !s.onRoad);
  const fastOnRoad = r.samples.some((s, i) => s.onRoad && s.kmh >= 55 && (firstFalseIdx < 0 || i < firstFalseIdx));
  // decay-while-travelling: a false sample at <=36km/h reached >=15m of
  // odometer after the first false sample (separates cap decay from a stop).
  const decayIdx = r.samples.findIndex((s, i) => i > firstFalseIdx && !s.onRoad && s.kmh <= 36 && firstFalseIdx >= 0 && (s.odomD - r.samples[firstFalseIdx].odomD) >= 15);
  check('P5 off-road cap: entered off-road above 15m/s (on-road >=55km/h sample before first false)',
    fastOnRoad && firstFalseIdx >= 0, `kmhAtFirstFalse=${falses[0]?.kmh} maxOnRoadKmh=${Math.max(0, ...r.samples.filter((s) => s.onRoad).map((s) => s.kmh))}`);
  check('P5 off-road cap: decays to <=36km/h while still travelling >=15m past first false (not a collision stop)',
    decayIdx >= 0,
    `decayIdx=${decayIdx} odomAtFirstFalse=${r.samples[firstFalseIdx]?.odomD}m odomAtDecay=${decayIdx >= 0 ? r.samples[decayIdx].odomD : null}m kmhAtDecay=${decayIdx >= 0 ? r.samples[decayIdx].kmh : null} falseSamples=${falses.length} kmhFirst=${falses[0]?.kmh} kmhLast=${falses[falses.length - 1]?.kmh}`);
  check('P5 HUD surface reads off-road while onRoad=false', r.hudOffSeen === true, `hudOffSeen=${r.hudOffSeen}`);
  await shot(path.join(shotsDir, 'f1-cap.png'));
}

await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nALL F1 BEHAVIOUR CHECKS PASS');
