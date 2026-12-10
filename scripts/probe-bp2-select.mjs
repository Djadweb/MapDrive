// BP-2 offline selection analysis v2 (R-Flat-01 + Bois off-road patch).
// Uses the game's production assembly (cellAssembly.assembleCell, compiled
// to .tmp-bp2/) over live OpenFreeMap z14 tiles. This selects WHICH in-game
// carriageway / patch to drive; all pass/fail evidence comes from the
// in-game browser probe (probe-bp2.mjs). Run:
//   node scripts/probe-bp2-select.mjs <logPath>
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-bp2/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-bp2/geo.js');

const [logPath] = process.argv.slice(2);
if (!logPath) { console.error('usage: node scripts/probe-bp2-select.mjs <logPath>'); process.exit(2); }
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
function log(s) { console.log(s); lines.push(s); }

let template = null;
{
  const res = await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-BP2-selection/1.0' }, signal: AbortSignal.timeout(30000) });
  const tj = await res.json();
  template = tj.tiles?.[0];
  log(`TILEJSON version=${tj.version} template=${template}`);
}
const tileCache = new Map();
async function getTile(z, tx, ty) {
  const key = `${z}/${tx}/${ty}`;
  if (tileCache.has(key)) return tileCache.get(key);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const res = await fetch(url, { headers: { 'User-Agent': 'MapDrive-BP2-selection/1.0' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  const raw = { z, tx, ty, bytes: new Uint8Array(await res.arrayBuffer()) };
  tileCache.set(key, raw);
  return raw;
}
async function assembleArea(frame, cxList, cyList) {
  const roads = [], buildings = [], points = [];
  for (const cx of cxList) {
    for (const cy of cyList) {
      const range = cellTileRange(frame, cx, cy);
      const raws = [];
      for (let tx = range.tx0; tx <= range.tx1; tx++)
        for (let ty = range.ty0; ty <= range.ty1; ty++)
          raws.push(await getTile(range.z, tx, ty));
      const cell = assembleCell(frame, cx, cy, raws);
      roads.push(...cell.roads); buildings.push(...cell.buildings); points.push(...cell.points);
    }
  }
  return { roads, buildings, points };
}
const derived = (id) => Math.floor(id / 10);
const bearingOf = (a, b) => ((Math.atan2(b.x - a.x, b.y - a.y) * 180) / Math.PI + 360) % 360;
function distPtSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay, len2 = vx * vx + vy * vy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2)) : 0;
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}
function polyLen(pts) { let L = 0; for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y); return L; }
function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const segInt = (a, b, c, d) => {
  const o = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0;
};
const ptsOf = (r) => (r.sampledPts && r.sampledPts.length >= 2 ? r.sampledPts : r.pts);

async function analyseCorridor(label, startLL, endLL, cxList, cyList, maxOffset) {
  log(`=== ${label} corridor (anchor=start ${startLL.lat},${startLL.lng}) ===`);
  const frame = new GeoFrame(startLL.lng, startLL.lat, 1);
  const endG = frame.groundFromLngLat(endLL.lng, endLL.lat);
  const runLen = Math.hypot(endG.x, endG.y);
  log(`frozen run ground delta=(${endG.x.toFixed(1)},${endG.y.toFixed(1)}) len=${runLen.toFixed(1)}m bearing=${bearingOf({ x: 0, y: 0 }, endG).toFixed(1)}deg maxOffset=${maxOffset}m`);
  const area = await assembleArea(frame, cxList, cyList);
  log(`assembled roads=${area.roads.length} buildings=${area.buildings.length}`);
  const proj = (p) => {
    const t = (p.x * endG.x + p.y * endG.y) / (runLen * runLen);
    return { along: t * runLen, d: Math.hypot(p.x - t * endG.x, p.y - t * endG.y) };
  };
  const groups = new Map();
  for (const r of area.roads) {
    const pts = ptsOf(r);
    const near = pts.filter((p) => { const pr = proj(p); return pr.d <= maxOffset && pr.along >= -60 && pr.along <= runLen + 90; });
    if (near.length < 4) continue;
    const id = derived(r.id);
    if (!groups.has(id)) groups.set(id, { derivedId: id, tileIds: new Set(), classes: new Set(), widths: new Set(), names: new Set(), parts: [], nearPts: [] });
    const g = groups.get(id);
    g.tileIds.add(r.id); g.classes.add(r.roadClass); g.widths.add(r.widthM); if (r.name) g.names.add(r.name);
    g.parts.push(r); g.nearPts.push(...near);
  }
  const ranked = [...groups.values()].map((g) => {
    let minA = Infinity, maxA = -Infinity, dSum = 0;
    for (const p of g.nearPts) { const pr = proj(p); minA = Math.min(minA, pr.along); maxA = Math.max(maxA, pr.along); dSum += pr.d; }
    return { g, span: maxA - minA, minA, maxA, meanD: dSum / g.nearPts.length, partLen: g.parts.reduce((s, r) => s + polyLen(ptsOf(r)), 0) };
  }).sort((a, b) => b.span - a.span || b.g.nearPts.length - a.g.nearPts.length);
  for (const r of ranked.slice(0, 10)) {
    log(`CAND derived=${r.g.derivedId} tileIds=${[...r.g.tileIds].join(',')} class=${[...r.g.classes].join(',')} widthM=${[...r.g.widths].join(',')} name=${[...r.g.names].join('|') || '-'} parts=${r.g.parts.length} nearPts=${r.g.nearPts.length} spanM=${r.span.toFixed(0)} along=[${r.minA.toFixed(0)},${r.maxA.toFixed(0)}] meanOffset=${r.meanD.toFixed(1)}m partLenSum=${r.partLen.toFixed(0)}m`);
  }
  // Detail top 3
  for (const [idx, r] of ranked.slice(0, 3).entries()) {
    const all = r.g.nearPts.slice().sort((a, b) => proj(a).along - proj(b).along);
    const sparse = [];
    for (const p of all) if (!sparse.length || Math.hypot(p.x - sparse[sparse.length - 1].x, p.y - sparse[sparse.length - 1].y) >= 10) sparse.push(p);
    let maxTurn = 0; const turns = [];
    for (let i = 1; i < sparse.length - 1; i++) {
      const b1 = bearingOf(sparse[i - 1], sparse[i]), b2 = bearingOf(sparse[i], sparse[i + 1]);
      const d = Math.abs(((b2 - b1 + 540) % 360) - 180); turns.push(d); maxTurn = Math.max(maxTurn, d);
    }
    const gaps = [];
    for (let i = 1; i < sparse.length; i++) { const d = Math.hypot(sparse[i].x - sparse[i - 1].x, sparse[i].y - sparse[i - 1].y); if (d > 40) gaps.push(`${d.toFixed(0)}m@${proj(sparse[i - 1]).along.toFixed(0)}`); }
    const crossAt = new Set();
    for (const road of area.roads) {
      if (derived(road.id) === r.g.derivedId) continue;
      const rp = ptsOf(road);
      for (let i = 0; i < rp.length - 1; i++) for (let j = 0; j < sparse.length - 1; j++)
        if (segInt(rp[i], rp[i + 1], sparse[j], sparse[j + 1])) crossAt.add(Math.round(proj(sparse[j]).along));
    }
    const ll = (p) => { const q = frame.lngLatFromGround(p); return `${q.lng.toFixed(7)},${q.lat.toFixed(7)}`; };
    const covStart = sparse.reduce((best, p) => (Math.abs(proj(p).along) < Math.abs(proj(best).along) ? p : best), sparse[0]);
    const covEnd = sparse.reduce((best, p) => (Math.abs(proj(p).along - runLen) < Math.abs(proj(best).along - runLen) ? p : best), sparse[sparse.length - 1]);
    log(`TOP${idx} derived=${r.g.derivedId} sparse=${sparse.length} maxTurnDeg=${maxTurn.toFixed(1)} meanTurnDeg=${(turns.reduce((s, x) => s + x, 0) / Math.max(1, turns.length)).toFixed(1)} gaps>40m=${gaps.join(', ') || 'none'} crossingsAtAlong=${[...crossAt].sort((a, b) => a - b).join(', ') || 'none'}`);
    log(`TOP${idx} endpoints along0=${ll(covStart)} (along=${proj(covStart).along.toFixed(1)} off=${proj(covStart).d.toFixed(1)}m) alongEnd=${ll(covEnd)} (along=${proj(covEnd).along.toFixed(1)} off=${proj(covEnd).d.toFixed(1)}m) spanBearing=${bearingOf(covStart, covEnd).toFixed(1)}`);
  }
  return { frame, ranked };
}

await analyseCorridor('FOCH', { lat: 48.8719684, lng: 2.2780923 }, { lat: 48.8725089, lng: 2.283004 }, [0, 1, 2], [-1, 0, 1], 150);
await analyseCorridor('AOYAMA backup', { lat: 35.6660078, lng: 139.7131879 }, { lat: 35.6691491, lng: 139.7158782 }, [-1, 0, 1, 2], [0, 1, 2], 80);

// ================================================================ BOIS (optimised)
log('=== BOIS off-road selection (bbox 2.426,48.822,2.439,48.834) ===');
const BOIS_BBOX = [2.426, 48.822, 2.439, 48.834];
const frameB = new GeoFrame(2.4325, 48.828, 1);
const bois = await assembleArea(frameB, [-2, -1, 0, 1], [-3, -2, -1, 0, 1, 2]);
log(`assembled roads=${bois.roads.length} buildings=${bois.buildings.length} trees=${bois.points.filter((p) => p.kind === 'tree').length}`);
const treePts = bois.points.filter((p) => p.kind === 'tree').map((p) => p.world)
  .filter((w) => { const ll = frameB.lngLatFromGround(w); return ll.lng >= BOIS_BBOX[0] && ll.lat >= BOIS_BBOX[1] && ll.lng <= BOIS_BBOX[2] && ll.lat <= BOIS_BBOX[3]; });
log(`tree points inside bbox=${treePts.length}`);
// tree bucket index 50m
const treeBuckets = new Map();
for (const t of treePts) {
  const k = `${Math.floor(t.x / 50)},${Math.floor(t.y / 50)}`;
  if (!treeBuckets.has(k)) treeBuckets.set(k, []);
  treeBuckets.get(k).push(t);
}
function nearestTree(p) {
  let m = Infinity;
  const bx = Math.floor(p.x / 50), by = Math.floor(p.y / 50);
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
    const arr = treeBuckets.get(`${bx + i},${by + j}`) ?? [];
    for (const t of arr) { const d = Math.hypot(p.x - t.x, p.y - t.y); if (d < m) m = d; }
  }
  return m; // >38 means no tree within threshold in neighbouring buckets
}
// flat road segments with bbox
const roadSegs = [];
for (const r of bois.roads) {
  const pts = ptsOf(r);
  for (let i = 0; i < pts.length - 1; i++) {
    roadSegs.push({ ax: pts[i].x, ay: pts[i].y, bx: pts[i + 1].x, by: pts[i + 1].y, half: r.widthM / 2, r,
      minX: Math.min(pts[i].x, pts[i + 1].x), maxX: Math.max(pts[i].x, pts[i + 1].x), minY: Math.min(pts[i].y, pts[i + 1].y), maxY: Math.max(pts[i].y, pts[i + 1].y) });
  }
}
function minRoadClear(p) {
  let best = Infinity, bestR = null;
  for (const s of roadSegs) {
    if (p.x < s.minX - 60 || p.x > s.maxX + 60 || p.y < s.minY - 60 || p.y > s.maxY + 60) continue;
    const clear = distPtSeg(p.x, p.y, s.ax, s.ay, s.bx, s.by) - s.half;
    if (clear < best) { best = clear; bestR = s.r; }
  }
  return { clear: best, road: bestR };
}
function minBldDist(p) {
  let best = Infinity;
  for (const b of bois.buildings) {
    if (p.x < b.minX - 30 || p.x > b.maxX + 30 || p.y < b.minY - 30 || p.y > b.maxY + 30) continue;
    if (pointInRing(p.x, p.y, b.polygon)) return -1;
    for (let i = 0, j = b.polygon.length - 1; i < b.polygon.length; j = i++)
      best = Math.min(best, distPtSeg(p.x, p.y, b.polygon[j].x, b.polygon[j].y, b.polygon[i].x, b.polygon[i].y));
  }
  return best;
}
// seed starts: first tree point per 30m grid bucket
const seedMap = new Map();
for (const t of treePts) {
  const k = `${Math.floor(t.x / 30)},${Math.floor(t.y / 30)}`;
  if (!seedMap.has(k)) seedMap.set(k, t);
}
log(`seed starts (30m grid)=${seedMap.size}`);
let bestCand = null, tried = 0;
for (const s of seedMap.values()) {
  for (let deg = 0; deg < 360; deg += 15) {
    tried++;
    const rad = (deg * Math.PI) / 180;
    const dir = { x: Math.sin(rad), y: Math.cos(rad) };
    let ok = true, minRC = Infinity, minBD = Infinity, maxTree = 0;
    for (let t = 0; t <= 180; t += 15) {
      const p = { x: s.x + dir.x * t, y: s.y + dir.y * t };
      const ll = frameB.lngLatFromGround(p);
      if (!(ll.lng >= BOIS_BBOX[0] && ll.lat >= BOIS_BBOX[1] && ll.lng <= BOIS_BBOX[2] && ll.lat <= BOIS_BBOX[3])) { ok = false; break; }
      const nt = nearestTree(p); maxTree = Math.max(maxTree, nt);
      if (nt > 38) { ok = false; break; }
      const rc = minRoadClear(p).clear; if (rc < minRC) minRC = rc;
      if (minRC < 4) { ok = false; break; }
      const bd = minBldDist(p); if (bd < minBD) minBD = bd;
      if (minBD < 8) { ok = false; break; }
    }
    if (!ok) continue;
    const score = Math.min(minRC, minBD);
    if (!bestCand || score > bestCand.score) bestCand = { start: s, end: { x: s.x + dir.x * 180, y: s.y + dir.y * 180 }, bearing: deg, minRC, minBD, maxTree, score };
  }
}
log(`tried candidates=${tried}`);
if (bestCand) {
  const ls = frameB.lngLatFromGround(bestCand.start), le = frameB.lngLatFromGround(bestCand.end);
  log(`PATCH start lnglat=${ls.lng.toFixed(7)},${ls.lat.toFixed(7)} end=${le.lng.toFixed(7)},${le.lat.toFixed(7)} bearing=${bestCand.bearing} length=180m minRoadClear=${bestCand.minRC.toFixed(1)}m minBldDist=${bestCand.minBD.toFixed(1)}m maxNearestTree=${bestCand.maxTree.toFixed(1)}m score=${bestCand.score.toFixed(1)}`);
  let bestPt = null, bestD = Infinity;
  for (const r of bois.roads) for (const p of ptsOf(r)) { const d = Math.hypot(p.x - bestCand.start.x, p.y - bestCand.start.y); if (d < bestD) { bestD = d; bestPt = { p, r }; } }
  const llE = frameB.lngLatFromGround(bestPt.p);
  log(`PATCH entry road point lnglat=${llE.lng.toFixed(7)},${llE.lat.toFixed(7)} distToPatchStart=${bestD.toFixed(1)}m road derived=${derived(bestPt.r.id)} tileId=${bestPt.r.id} class=${bestPt.r.roadClass} widthM=${bestPt.r.widthM} name=${bestPt.r.name || '-'}`);
} else {
  log('PATCH none found with constraints (roadClear>=4m bldDist>=8m tree<=38m len180)');
}

fs.writeFileSync(logPath, lines.join('\n') + '\n');
log('SELECT DONE');
