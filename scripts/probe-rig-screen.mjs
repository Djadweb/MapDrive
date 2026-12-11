// BP-2 Part 2 rig grade screen (QA ruling 2, path (i)) — selection-side only.
// Pool: drivable carriageways from production assembly (assembleCell) over
// live OpenFreeMap tiles in Paris/Tokyo/Algiers anchor 3x3 blocks plus the
// Foch and Aoyama fixture blocks (so 5096930 / 375809334 enter on equal
// terms over their full spans). Straightness screen: sparse >=10m points,
// max direction change <=3deg, run >=350m. Grade screen: DEM heights every
// 10m via the game's own demHeightAt (Terrarium z14, bilinear — the same
// math as ElevationSampler.heightAt behind elevationAtCar), sliding 300m
// windows stepped 10m, pass = |net grade| <1% AND no interior crossing by
// another drivable road. Per candidate: lowest-grade crossing-free window
// (tie-break longest run). Full candidate table is logged; exit non-zero
// only on probe malfunction or DEM validation failure (QT-02). No driving.
// Compile prereq:
//   pnpm exec tsc src/map-data/cellAssembly.ts src/world/demSample.ts --ignoreConfig --outDir .tmp-rigscreen --module commonjs --target es2022 --skipLibCheck --esModuleInterop
//   (+ {"type":"commonjs"} package.json inside .tmp-rigscreen/)
// Run: node scripts/probe-rig-screen.mjs <logPath>
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-rigscreen/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-rigscreen/geo.js');
const { demHeightAt, demTileRange } = require('../.tmp-rigscreen/world/demSample.js');

const [logPath] = process.argv.slice(2);
if (!logPath) { console.error('usage: node scripts/probe-rig-screen.mjs <logPath>'); process.exit(2); }
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
const failures = [];
function log(s) { console.log(s); lines.push(s); }
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
}

// ---------------- minimal PNG decoder (Terrarium z14, 8-bit RGB/RGBA) ----------------
function decodePng(buf) {
  let width = 0, height = 0, colorType = -1;
  const idat = [];
  for (let off = 8; off + 8 <= buf.length;) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!bpp || !width) throw new Error(`unsupported PNG colorType=${colorType} ${width}x${height}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = new Uint8ClampedArray(width * height * 4);
  let prev = new Uint8Array(stride);
  let p = 0;
  const paeth = (a, b, c) => {
    const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + stride); p += stride;
    const recon = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? recon[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 255;
      else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 255;
      recon[i] = v;
    }
    for (let x = 0; x < width; x++) {
      const si = x * bpp, di = (y * width + x) * 4;
      out[di] = recon[si];
      out[di + 1] = bpp >= 2 ? recon[si + 1] : recon[si];
      out[di + 2] = bpp >= 3 ? recon[si + 2] : recon[si];
      out[di + 3] = bpp === 4 ? recon[si + 3] : 255;
    }
    prev = recon;
  }
  return { data: out, width, height };
}

// ---------------- shared helpers ----------------
const derived = (id) => Math.floor(id / 10);
const bearingOf = (a, b) => ((Math.atan2(b.x - a.x, b.y - a.y) * 180) / Math.PI + 360) % 360;
const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
function distPtSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay, len2 = vx * vx + vy * vy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2)) : 0;
  return { d: Math.hypot(px - (ax + vx * t), py - (ay + vy * t)), t, qx: ax + vx * t, qy: ay + vy * t };
}
const segInt = (a, b, c, d) => {
  const o = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0;
};
function polyLen(pts) { let L = 0; for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y); return L; }
// Interpolate points every ~step metres along polyline (exact step spacing).
function resample(pts, step) {
  if (pts.length < 2) return pts.slice();
  const out = [pts[0]];
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    let a = pts[i - 1], b = pts[i];
    let segLen = Math.hypot(b.x - a.x, b.y - a.y);
    let consumed = 0;
    while (acc + (segLen - consumed) >= step) {
      const need = step - acc;
      consumed += need;
      const t = segLen ? consumed / segLen : 0;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      acc = 0;
    }
    acc += segLen - consumed;
  }
  const last = pts[pts.length - 1];
  if (Math.hypot(last.x - out[out.length - 1].x, last.y - out[out.length - 1].y) > 1) out.push(last);
  return out;
}

// ---------------- tiles (vector) ----------------
const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-rig-screen/1.0' }, signal: AbortSignal.timeout(30000) })).json();
const template = tj.tiles[0];
log(`TILEJSON version=${tj.version} template=${template}`);
const tileCache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (tileCache.has(k)) return tileCache.get(k);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-rig-screen/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
  tileCache.set(k, raw); return raw;
}
async function assembleBlock(frame, cells) {
  const roads = [];
  for (const [cx, cy] of cells) {
    const range = cellTileRange(frame, cx, cy);
    const raws = [];
    for (let tx = range.tx0; tx <= range.tx1; tx++)
      for (let ty = range.ty0; ty <= range.ty1; ty++)
        raws.push(await getTile(range.z, tx, ty));
    roads.push(...assembleCell(frame, cx, cy, raws).roads);
  }
  return roads;
}

// ---------------- DEM ----------------
const demCache = new Map();
async function getDemTile(tx, ty, z = 14) {
  const k = `${z}/${tx}/${ty}`;
  if (demCache.has(k)) return demCache.get(k);
  const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${tx}/${ty}.png`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  let tile = null;
  if (res.ok) {
    const buf = Buffer.from(await res.arrayBuffer());
    try { const dec = decodePng(buf); tile = { tx, ty, data: dec.data, width: dec.width, height: dec.height }; }
    catch (e) { log(`DEM decode failed ${k}: ${String(e.message ?? e)}`); }
  }
  demCache.set(k, tile);
  return tile;
}
async function loadDemForBounds(frame, bounds) {
  const { txStart, txEnd, tyStart, tyEnd, n } = demTileRange(frame, bounds, 14);
  const tiles = [];
  for (let tx = txStart; tx <= txEnd; tx++) {
    for (let ty = tyStart; ty <= tyEnd; ty++) {
      const t = await getDemTile(((tx % n) + n) % n, ty);
      if (t) tiles.push(t);
    }
  }
  return tiles;
}

// ---------------- polyline reconstruction per carriageway ----------------
function orderedWalks(parts) {
  // nodes keyed by 0.5m rounding; edges from consecutive sampled points
  const nodes = new Map();
  const keyOf = (p) => `${Math.round(p.x * 2)},${Math.round(p.y * 2)}`;
  const ptOf = new Map();
  const adj = new Map();
  const addEdge = (pa, pb) => {
    const ka = keyOf(pa), kb = keyOf(pb);
    if (ka === kb) return;
    if (!ptOf.has(ka)) ptOf.set(ka, { x: pa.x, y: pa.y });
    if (!ptOf.has(kb)) ptOf.set(kb, { x: pb.x, y: pb.y });
    if (!adj.has(ka)) adj.set(ka, new Set());
    if (!adj.has(kb)) adj.set(kb, new Set());
    adj.get(ka).add(kb); adj.get(kb).add(ka);
  };
  for (const part of parts) {
    const pts = part.sampledPts && part.sampledPts.length >= 2 ? part.sampledPts : part.pts;
    for (let i = 1; i < pts.length; i++) addEdge(pts[i - 1], pts[i]);
  }
  const usedEdge = new Set();
  const ekey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const walks = [];
  const endpoints = [...adj.entries()].filter(([, nb]) => nb.size <= 1).map(([k]) => k);
  const starts = endpoints.length ? endpoints : [...adj.keys()];
  const visitedNode = new Set();
  for (const s of starts) {
    // walk from s if it still has an unused edge
    let cur = s;
    const path = [cur];
    visitedNode.add(cur);
    for (;;) {
      const nbs = [...(adj.get(cur) ?? [])].filter((nb) => !usedEdge.has(ekey(cur, nb)));
      if (!nbs.length) break;
      let next = nbs[0];
      if (path.length >= 2 && nbs.length > 1) {
        const pPrev = ptOf.get(path[path.length - 2]), pCur = ptOf.get(cur);
        const inB = bearingOf(pPrev, pCur);
        let bestScore = Infinity;
        for (const nb of nbs) {
          const sc = angDiff(inB, bearingOf(pCur, ptOf.get(nb)));
          if (sc < bestScore) { bestScore = sc; next = nb; }
        }
      }
      usedEdge.add(ekey(cur, next));
      path.push(next);
      visitedNode.add(next);
      cur = next;
      if (path.length > 100000) break;
    }
    if (path.length >= 3) walks.push(path.map((k) => ptOf.get(k)));
  }
  // leftover edges (cycles / disconnected starts): walk remaining components
  for (const k of adj.keys()) {
    if (visitedNode.has(k)) continue;
    let cur = k;
    const path = [cur];
    visitedNode.add(cur);
    for (;;) {
      const nbs = [...(adj.get(cur) ?? [])].filter((nb) => !usedEdge.has(ekey(cur, nb)) && !visitedNode.has(nb));
      if (!nbs.length) break;
      usedEdge.add(ekey(cur, nbs[0]));
      path.push(nbs[0]); visitedNode.add(nbs[0]); cur = nbs[0];
    }
    if (path.length >= 3) walks.push(path.map((kk) => ptOf.get(kk)));
  }
  return walks;
}

// Maximal straight run (sparse >=10m, every interior turn <=3deg) in a walk.
function maximalStraightRun(walk) {
  const sparse = resample(walk, 10);
  if (sparse.length < 3) return null;
  const bearings = [];
  for (let i = 1; i < sparse.length; i++) bearings.push(bearingOf(sparse[i - 1], sparse[i]));
  const turns = new Array(sparse.length).fill(0);
  for (let i = 1; i < sparse.length - 1; i++) turns[i] = angDiff(bearings[i - 1], bearings[i]);
  // two-pointer: window [lo..hi] sparse indices, all interior turns <=3
  let best = null;
  let lo = 0;
  for (let hi = 0; hi < sparse.length; hi++) {
    while (lo < hi) {
      let bad = false;
      for (let i = lo + 1; i < hi; i++) if (turns[i] > 3) { bad = true; break; }
      if (!bad) break;
      lo++;
    }
    const len = polyLen(sparse.slice(lo, hi + 1));
    if (!best || len > best.len) {
      let maxTurn = 0;
      for (let i = lo + 1; i < hi; i++) maxTurn = Math.max(maxTurn, turns[i]);
      best = { lo, hi, len, maxTurn, pts: sparse.slice(lo, hi + 1) };
    }
  }
  return best;
}

// ---------------- blocks ----------------
const BLOCKS = [
  { name: 'paris-central', anchor: { lat: 48.8566, lng: 2.3522 }, cells: [[-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1]] },
  { name: 'foch', anchor: { lat: 48.8719684, lng: 2.2780923 }, cells: [[-1, -1], [0, -1], [1, -1], [2, -1], [-1, 0], [0, 0], [1, 0], [2, 0], [-1, 1], [0, 1], [1, 1], [2, 1]] },
  { name: 'tokyo-shibuya', anchor: { lat: 35.6594821, lng: 139.7005723 }, cells: [[-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1]] },
  { name: 'aoyama', anchor: { lat: 35.6660078, lng: 139.7131879 }, cells: [[-1, 0], [0, 0], [1, 0], [2, 0], [-1, 1], [0, 1], [1, 1], [2, 1], [-1, 2], [0, 2], [1, 2], [2, 2]] },
  { name: 'algiers', anchor: { lat: 36.766417, lng: 3.0588911 }, cells: [[-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1]] },
];

const allCandidates = [];
for (const block of BLOCKS) {
  const frame = new GeoFrame(block.anchor.lng, block.anchor.lat, 1);
  const t0 = Date.now();
  const roads = await assembleBlock(frame, block.cells);
  // dedupe identical parts repeated across cells
  const seenPart = new Set();
  const uniq = [];
  for (const r of roads) {
    const pts = r.sampledPts && r.sampledPts.length >= 2 ? r.sampledPts : r.pts;
    if (!pts.length) continue;
    const k = `${r.id}|${pts.length}|${Math.round(pts[0].x * 2)},${Math.round(pts[0].y * 2)}|${Math.round(pts[pts.length - 1].x * 2)},${Math.round(pts[pts.length - 1].y * 2)}`;
    if (seenPart.has(k)) continue;
    seenPart.add(k); uniq.push(r);
  }
  log(`BLOCK ${block.name} roads(parts)=${roads.length} deduped=${uniq.length} assembleMs=${Date.now() - t0}`);
  // group by derived id
  const groups = new Map();
  for (const r of uniq) {
    const id = derived(r.id);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(r);
  }
  // DEM tiles for block bounds
  const xs = block.cells.map(([cx]) => cx), ys = block.cells.map(([, cy]) => cy);
  const bounds = { x0: Math.min(...xs) * 300 - 500, x1: (Math.max(...xs) + 1) * 300 + 500, y0: Math.min(...ys) * 300 - 500, y1: (Math.max(...ys) + 1) * 300 + 500 };
  const demTiles = await loadDemForBounds(frame, bounds);
  log(`BLOCK ${block.name} demTiles=${demTiles.length} groups=${groups.size}`);
  block._demTiles = demTiles;
  block._frame = frame;
  block._uniqRoads = uniq;

  // crossing segment spatial grid (50m buckets) for this block
  const segGrid = new Map();
  const segList = [];
  for (const r of uniq) {
    const pts = r.sampledPts && r.sampledPts.length >= 2 ? r.sampledPts : r.pts;
    const did = derived(r.id);
    for (let i = 0; i < pts.length - 1; i++) {
      const s = { ax: pts[i].x, ay: pts[i].y, bx: pts[i + 1].x, by: pts[i + 1].y, did };
      segList.push(s);
      const gx0 = Math.floor(Math.min(s.ax, s.bx) / 50), gx1 = Math.floor(Math.max(s.ax, s.bx) / 50);
      const gy0 = Math.floor(Math.min(s.ay, s.by) / 50), gy1 = Math.floor(Math.max(s.ay, s.by) / 50);
      for (let gx = gx0; gx <= gx1; gx++) for (let gy = gy0; gy <= gy1; gy++) {
        const k = `${gx},${gy}`;
        if (!segGrid.has(k)) segGrid.set(k, []);
        segGrid.get(k).push(s);
      }
    }
  }
  function crossingsOnRun(runPts, ownDerived, runStartAlong = 0) {
    // returns along-distances (from run start) of crossings by other roads
    const hits = new Set();
    let acc = 0;
    for (let i = 0; i < runPts.length - 1; i++) {
      const a = runPts[i], b = runPts[i + 1];
      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      const candSegs = new Set();
      const gx0 = Math.floor(Math.min(a.x, b.x) / 50) - 1, gx1 = Math.floor(Math.max(a.x, b.x) / 50) + 1;
      const gy0 = Math.floor(Math.min(a.y, b.y) / 50) - 1, gy1 = Math.floor(Math.max(a.y, b.y) / 50) + 1;
      for (let gx = gx0; gx <= gx1; gx++) for (let gy = gy0; gy <= gy1; gy++)
        for (const s of (segGrid.get(`${gx},${gy}`) ?? [])) candSegs.add(s);
      for (const s of candSegs) {
        if (s.did === ownDerived) continue;
        const c = { x: s.ax, y: s.ay }, d = { x: s.bx, y: s.by };
        if (segInt(a, b, c, d)) hits.add(Math.round(acc));
        else {
          // endpoint touching the run interior within 2m (T-junction at a part split)
          for (const p of [c, d]) {
            const { d: dd, t } = distPtSeg(p.x, p.y, a.x, a.y, b.x, b.y);
            if (dd <= 2 && t > 0.02 && t < 0.98) hits.add(Math.round(acc + t * segLen));
          }
        }
      }
      acc += segLen;
    }
    return [...hits].sort((x, y) => x - y);
  }

  for (const [did, parts] of groups) {
    const walks = orderedWalks(parts);
    let bestRun = null;
    for (const w of walks) {
      const run = maximalStraightRun(w);
      if (run && (!bestRun || run.len > bestRun.len)) bestRun = run;
    }
    if (!bestRun || bestRun.len < 350) continue;
    const classes = [...new Set(parts.map((p) => p.roadClass))];
    const widths = [...new Set(parts.map((p) => p.widthM))];
    // DEM heights every 10m along the run (run pts are ~10m sparse already;
    // resample exactly 10m for window math)
    const pts10 = resample(bestRun.pts, 10);
    const heights = pts10.map((p) => demHeightAt(demTiles, frame, 14, p));
    const missing = heights.filter((h) => h === null).length;
    const crossings = crossingsOnRun(bestRun.pts, did);
    const llA = frame.lngLatFromGround(bestRun.pts[0]);
    const llB = frame.lngLatFromGround(bestRun.pts[bestRun.pts.length - 1]);
    // sliding 300m windows over pts10 (30 steps of 10m), stepped 1pt/10m
    let bestWin = null; // lowest |grade| crossing-free
    let bestWinAny = null; // lowest |grade| regardless of crossings (diagnostic)
    for (let k = 0; k + 30 < pts10.length + 1 && k + 30 <= pts10.length - 1; k++) {
      const h0 = heights[k], h1 = heights[k + 30];
      if (h0 === null || h1 === null) continue;
      const grade = ((h1 - h0) / 300) * 100;
      const wStart = k * 10, wEnd = wStart + 300;
      const interiorCross = crossings.filter((c) => c > wStart + 1 && c < wEnd - 1);
      const rec = { startAlong: wStart, gradeAbs: Math.abs(grade), grade, h0, h1, crossings: interiorCross };
      if (!bestWinAny || rec.gradeAbs < bestWinAny.gradeAbs) bestWinAny = rec;
      if (interiorCross.length === 0 && (!bestWin || rec.gradeAbs < bestWin.gradeAbs)) bestWin = rec;
    }
    const cand = {
      block: block.name, derived: did, classes, widths,
      runLen: Math.round(bestRun.len), maxTurn: Math.round(bestRun.maxTurn * 10) / 10,
      startLL: llA, endLL: llB, missingHeights: missing, crossingsAll: crossings,
      bestWindow: bestWin, bestWindowAnyCrossing: bestWinAny,
      pass: !!bestWin && bestWin.gradeAbs < 1,
    };
    allCandidates.push(cand);
  }
}

// dedupe candidates across blocks by derived id (keep longest run)
const byDerived = new Map();
for (const c of allCandidates) {
  const ex = byDerived.get(c.derived);
  if (!ex || c.runLen > ex.runLen) byDerived.set(c.derived, c);
}
const table = [...byDerived.values()].sort((a, b) => (a.bestWindow?.gradeAbs ?? 999) - (b.bestWindow?.gradeAbs ?? 999));
log('=== CANDIDATE TABLE (straightness+length survivors, deduped by derived id) ===');
for (const c of table) {
  const bw = c.bestWindow;
  const bwa = c.bestWindowAnyCrossing;
  log(`CAND block=${c.block} derived=${c.derived} class=${c.classes.join('/')} widthM=${c.widths.join('/')} runLen=${c.runLen}m maxTurn=${c.maxTurn}deg start=${c.startLL.lng.toFixed(7)},${c.startLL.lat.toFixed(7)} end=${c.endLL.lng.toFixed(7)},${c.endLL.lat.toFixed(7)} crossingsAll=[${c.crossingsAll.join(',')}] missingHeights=${c.missingHeights} bestWindow=${bw ? `startAlong=${bw.startAlong}m grade=${bw.grade.toFixed(2)}% h${bw.h0.toFixed(1)}->${bw.h1.toFixed(1)}` : 'NONE'} bestAnyCrossing=${bwa ? `startAlong=${bwa.startAlong}m grade=${bwa.grade.toFixed(2)}% crossings=${bwa.crossings.length}` : 'NONE'} verdict=${c.pass ? 'PASS' : 'FAIL'}`);
}
const passing = table.filter((c) => c.pass);
log(`SURVIVORS total=${table.length} passing=${passing.length}`);
if (passing.length) {
  const nominee = passing[0];
  log(`NOMINEE derived=${nominee.derived} block=${nominee.block} class=${nominee.classes.join('/')} runLen=${nominee.runLen}m bestGrade=${nominee.bestWindow.grade.toFixed(3)}% windowStartAlong=${nominee.bestWindow.startAlong}m (NOT driven in this task)`);
} else {
  log('ZERO PASS — no candidate passes grade+crossing screen; stop at table for QA path-(ii) ruling');
}

// ---------------- validation: known BP-2 elevation points ----------------
log('=== DEM validation vs BP-2 in-game elevationAtCar ===');
async function validate(label, blockName, ll, expected) {
  const block = BLOCKS.find((b) => b.name === blockName);
  const g = block._frame.groundFromLngLat(ll.lng, ll.lat);
  const h = demHeightAt(block._demTiles, block._frame, 14, g);
  check(`DEM ${label}`, h !== null && Math.abs(h - expected) < 1.0, `demHeight=${h} expected=${expected}`);
}
await validate('foch-south-start (BP2 boot 50.2)', 'foch', { lat: 48.8714858, lng: 2.2782315 }, 50.2);
await validate('foch-end-state (BP2 end 55.3)', 'foch', { lat: 48.8719942, lng: 2.2828511 }, 55.3);
await validate('aoyama-start (BP2 boot 42.2)', 'aoyama', { lat: 35.6660331, lng: 139.7132138 }, 42.2);
check('pool contains Foch derived 5096930 survivor', table.some((c) => c.derived === 5096930));
check('pool contains Aoyama derived 375809334 survivor', table.some((c) => c.derived === 375809334));

fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nRIG SCREEN DONE (exit 0 = probe valid; pass/fail per candidate in table)');
