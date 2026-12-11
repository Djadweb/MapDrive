// Analyse rigdrive.log samples (attempt 2, probe-rigdrive.mjs):
//  - independent recompute of rig grade/straightness/onRoad counts
//  - Bois: in-segment samples, max lateral from recorded patch line, and
//    ruling-3(4) clearance re-profile (nearest loaded-road distance per
//    in-segment sample, production assembly) — required because the driven
//    line does not match the recorded patch line within 2 m.
// Usage: node scripts/probe-rigdrive-analyze.mjs <driveLogPath> <outLogPath>
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');
const { OsmStore } = require('../.tmp-f1asm/map-data/osm.js');
const [driveLogPath, outLogPath] = process.argv.slice(2);
if (!driveLogPath || !outLogPath) { console.error('usage: node scripts/probe-rigdrive-analyze.mjs <driveLogPath> <outLogPath>'); process.exit(2); }
const lines = [];
function log(s) { console.log(s); lines.push(s); }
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

const text = fs.readFileSync(driveLogPath, 'utf8');
function samplesOf(name) {
  return text.split('\n').filter((l) => l.startsWith(`SAMPLE ${name} `)).map((l) => JSON.parse(l.slice(`SAMPLE ${name} `.length)));
}
function gradeStats(first, mid, last) {
  const d1 = haversineM(first, mid), d2 = haversineM(mid, last), dT = haversineM(first, last);
  return {
    g1: d1 > 0 ? ((mid.elev - first.elev) / d1) * 100 : 0,
    g2: d2 > 0 ? ((last.elev - mid.elev) / d2) * 100 : 0,
    gT: dT > 0 ? ((last.elev - first.elev) / dT) * 100 : 0,
    d1, d2, dT,
  };
}

// --- Rig recompute
{
  const s = samplesOf('rig');
  const first = s[0], last = s[s.length - 1];
  const halfProj = (first.proj + last.proj) / 2;
  const mid = s.reduce((best, x) => (Math.abs(x.proj - halfProj) < Math.abs(best.proj - halfProj) ? x : best), first);
  const g = gradeStats(first, mid, last);
  const falseList = s.filter((x) => !x.onRoad);
  const pts = [];
  for (const x of s) {
    const ll = { lat: x.lat, lng: x.lng };
    if (!pts.length || haversineM(pts[pts.length - 1], ll) >= 10) pts.push(ll);
  }
  let maxTurn = 0;
  for (let i = 1; i + 1 < pts.length; i++) {
    const t = Math.abs(angErr(bearingDeg(pts[i], pts[i + 1]), bearingDeg(pts[i - 1], pts[i])));
    if (t > maxTurn) maxTurn = t;
  }
  log(`ANALYSE rig samples=${s.length} falseOnRoad=${falseList.length} firstElev=${first.elev} midElev=${mid.elev} lastElev=${last.elev} gTotal=${g.gT.toFixed(2)}% gHalves=${g.g1.toFixed(2)}%/${g.g2.toFixed(2)}% drivenStraight=${g.dT.toFixed(1)}m sparsePts=${pts.length} maxTurn=${maxTurn.toFixed(1)}deg maxKmH=${Math.max(...s.map((x) => x.kmh))}`);
}

// --- Bois: lateral vs patch line + clearance re-profile (production assembly)
{
  const s = samplesOf('bois');
  const ps = s.filter((x) => x.patchAlong !== null && x.patchAlong >= 0 && x.patchAlong <= 180);
  const PATCH_START = { lat: 48.8247683, lng: 2.4260187 };
  const PATCH_END = { lat: 48.8251869, lng: 2.4283910 };
  const bVec = localXY(PATCH_END, PATCH_START);
  const bLen = Math.hypot(bVec.x, bVec.y);
  let maxLat = 0;
  for (const x of ps) {
    const p = localXY({ lat: x.lat, lng: x.lng }, PATCH_START);
    const lat = Math.abs(p.x * bVec.y - p.y * bVec.x) / bLen;
    if (lat > maxLat) maxLat = lat;
  }
  log(`ANALYSE bois inSegSamples=${ps.length} maxLateralFromPatchLine=${maxLat.toFixed(1)}m (ruling3-4 reuse threshold 2m: ${maxLat <= 2 ? 'MATCHES' : 'DOES NOT MATCH -> re-profile below'})`);
  // Assemble Bois mapped store in entry_boot frame (same frame as diag).
  const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-riganalyse/1.0' }, signal: AbortSignal.timeout(30000) })).json();
  const template = tj.tiles[0];
  const cache = new Map();
  async function getTile(z, tx, ty) {
    const k = `${z}/${tx}/${ty}`;
    if (cache.has(k)) return cache.get(k);
    const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
    const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-riganalyse/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
    cache.set(k, raw); return raw;
  }
  const frame = new GeoFrame(2.4259209, 48.8241494, 1);
  const store = new OsmStore(frame);
  for (let cx = -2; cx <= 2; cx++) {
    for (let cy = -2; cy <= 2; cy++) {
      const range = cellTileRange(frame, cx, cy);
      const raws = [];
      for (let tx = range.tx0; tx <= range.tx1; tx++)
        for (let ty = range.ty0; ty <= range.ty1; ty++)
          raws.push(await getTile(range.z, tx, ty));
      store.ingestCell(assembleCell(frame, cx, cy, raws));
    }
  }
  let minClear = Infinity, minSample = null;
  const clears = [];
  for (const x of ps) {
    const g = frame.groundFromLngLat(x.lng, x.lat);
    const n = store.nearestRoad(g);
    const d = n ? n.dist : 9999;
    clears.push(d);
    if (d < minClear) { minClear = d; minSample = x; }
  }
  clears.sort((a, b) => a - b);
  log(`ANALYSE bois clearanceReprofile(nearestRoad dist per in-seg sample, mapped assembly): min=${minClear.toFixed(1)}m median=${clears[Math.floor(clears.length / 2)]?.toFixed(1)}m max=${clears[clears.length - 1]?.toFixed(1)}m n=${clears.length} atMinSample=${JSON.stringify(minSample)}`);
  log(`ANALYSE bois ruling3-4: >=13m clearance over driven in-seg samples = ${minClear >= 13 ? 'PASS (re-profiled)' : 'FAIL (re-profiled min <13m)'}`);
}
fs.mkdirSync(path.dirname(outLogPath), { recursive: true });
fs.writeFileSync(outLogPath, lines.join('\n') + '\n');
console.log('ANALYSE DONE');
