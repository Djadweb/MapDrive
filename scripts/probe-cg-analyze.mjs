// Analyse CG protocol traces (probe-cg.mjs output):
//  CG-01: per-car medians of measured launch times (warmups excluded),
//         ratio bands per 07 4.1 (Sport <=0.95x Sedan, Supercar <=0.90x
//         Sport, Supercar <=0.85x Sedan).
//  CG-02: per-car medians of final-1s cap; bands Sedan [9.5,10.5],
//         Sport [8.0,9.0], Supercar [6.0,7.0] m/s. Per-run ruling-3 measures
//         over in-segment trace samples: onRoad=false %, sample grade
//         (first/mid/last in-segment elevations), clearance re-profile
//         (nearest loaded-road distance per 5th in-segment sample).
// Usage: node scripts/probe-cg-analyze.mjs <protocolLogPath> <outLogPath>
//        (traces JSON read from <protocolLogPath>.traces.json)
// Exits non-zero if any CG band fails (honest FAIL recording).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');
const { OsmStore } = require('../.tmp-f1asm/map-data/osm.js');
const [logPath, outLogPath] = process.argv.slice(2);
if (!logPath || !outLogPath) { console.error('usage: node scripts/probe-cg-analyze.mjs <protocolLogPath> <outLogPath>'); process.exit(2); }
const lines = [];
const failures = [];
function log(s) { console.log(s); lines.push(s); }
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
  return cond;
}
function median(arr) {
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}
const toRad = (d) => (d * Math.PI) / 180;
function localXY(ll, origin) {
  return { x: toRad(ll.lng - origin.lng) * 6378137 * Math.cos(toRad(origin.lat)), y: toRad(ll.lat - origin.lat) * 6378137 };
}
function haversineM(a, b) {
  const R = 6378137;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const traces = JSON.parse(fs.readFileSync(logPath + '.traces.json', 'utf8'));

// --- CG-01 medians + bands
const CARKEYS = ['sedan', 'sport', 'super'];
const launchMed = {};
for (const key of CARKEYS) {
  const runs = traces.launches.filter((r) => r.car === key && r.kind === 'measured');
  const warm = traces.launches.filter((r) => r.car === key && r.kind === 'warmup');
  launchMed[key] = median(runs.map((r) => r.launchTime));
  log(`CG01 ${key} warmup=${warm.map((r) => r.launchTime?.toFixed(3)).join(',')} measured=${runs.map((r) => r.launchTime?.toFixed(3)).join(',')} median=${launchMed[key]?.toFixed(3)}s distAt25=${runs[0].rec ? '' : ''}`);
  // launch-zone elevation delta from traces (first rec -> crossing rec approx via max-v rec index search)
  for (const r of runs) {
    const rec = r.rec;
    const ci = rec.findIndex((x) => x.v >= 25);
    if (ci > 0) log(`CG01 ${key} run elevLaunch=${rec[0].elev}m elevAt25=${rec[ci].elev}m delta=${(rec[ci].elev - rec[0].elev).toFixed(1)}m over odom=${(rec[ci].odom - rec[0].odom).toFixed(1)}m`);
  }
}
const rSportSedan = launchMed.sport / launchMed.sedan;
const rSuperSport = launchMed.super / launchMed.sport;
const rSuperSedan = launchMed.super / launchMed.sedan;
check('CG-01 band: Sport median <= 0.95 x Sedan median', rSportSedan <= 0.95, `sport=${launchMed.sport.toFixed(3)}s sedan=${launchMed.sedan.toFixed(3)}s ratio=${rSportSedan.toFixed(4)}`);
check('CG-01 band: Supercar median <= 0.90 x Sport median', rSuperSport <= 0.90, `super=${launchMed.super.toFixed(3)}s sport=${launchMed.sport.toFixed(3)}s ratio=${rSuperSport.toFixed(4)}`);
check('CG-01 band: Supercar median <= 0.85 x Sedan median', rSuperSedan <= 0.85, `super=${launchMed.super.toFixed(3)}s sedan=${launchMed.sedan.toFixed(3)}s ratio=${rSuperSedan.toFixed(4)}`);

// --- CG-02 medians + bands
const capMed = {};
for (const key of CARKEYS) {
  const runs = traces.cg02.filter((r) => r.car === key);
  capMed[key] = median(runs.map((r) => r.capMedian));
  log(`CG02 ${key} runs=${runs.map((r) => r.capMedian?.toFixed(3)).join(',')} median=${capMed[key]?.toFixed(3)} m/s vRef=${runs.map((r) => r.vRef?.toFixed(2)).join(',')}`);
}
check('CG-02 band: Sedan cap in [9.5, 10.5] m/s', capMed.sedan >= 9.5 && capMed.sedan <= 10.5, `sedan=${capMed.sedan.toFixed(3)}`);
check('CG-02 band: Sport cap in [8.0, 9.0] m/s', capMed.sport >= 8.0 && capMed.sport <= 9.0, `sport=${capMed.sport.toFixed(3)}`);
check('CG-02 band: Supercar cap in [6.0, 7.0] m/s', capMed.super >= 6.0 && capMed.super <= 7.0, `super=${capMed.super.toFixed(3)}`);

// --- CG-02 per-run ruling-3 measures (in-segment samples from traces)
const PATCH_START = { lat: 48.8247683, lng: 2.4260187 };
const PATCH_END = { lat: 48.8251869, lng: 2.4283910 };
function patchAlong(ll) {
  const p = localXY(ll, PATCH_START), b = localXY(PATCH_END, PATCH_START);
  const L = Math.hypot(b.x, b.y);
  return { along: (p.x * b.x + p.y * b.y) / L, lateral: Math.abs(p.x * b.y - p.y * b.x) / L, len: L };
}
// Assemble Bois mapped store for clearance re-profile (entry frame).
const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-cganalyze/1.0' }, signal: AbortSignal.timeout(30000) })).json();
const template = tj.tiles[0];
const cache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (cache.has(k)) return cache.get(k);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-cganalyze/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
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
let globalMinClear = Infinity;
for (const run of traces.cg02) {
  const inSeg = run.rec.filter((r) => {
    const pa = patchAlong({ lat: r.lat, lng: r.lng }).along;
    return pa >= 0 && pa <= 180;
  }).map((r) => ({ ...r, pa: patchAlong({ lat: r.lat, lng: r.lng }).along }));
  const trueCount = inSeg.filter((r) => r.onRoad).length;
  let g = { gT: NaN, g1: NaN, g2: NaN };
  if (inSeg.length >= 3) {
    const first = inSeg[0], last = inSeg[inSeg.length - 1];
    const mid = inSeg.reduce((best, x) => (Math.abs(x.pa - (first.pa + last.pa) / 2) < Math.abs(best.pa - (first.pa + last.pa) / 2) ? x : best), first);
    const d1 = haversineM({ lat: first.lat, lng: first.lng }, { lat: mid.lat, lng: mid.lng });
    const d2 = haversineM({ lat: mid.lat, lng: mid.lng }, { lat: last.lat, lng: last.lng });
    const dT = haversineM({ lat: first.lat, lng: first.lng }, { lat: last.lat, lng: last.lng });
    g = {
      g1: d1 > 0 ? ((mid.elev - first.elev) / d1) * 100 : 0,
      g2: d2 > 0 ? ((last.elev - mid.elev) / d2) * 100 : 0,
      gT: dT > 0 ? ((last.elev - first.elev) / dT) * 100 : 0,
    };
    var lastAlong = last.pa;
  }
  // Clearance: nearest-road dist per 5th in-segment sample (mapped assembly).
  let minClear = Infinity;
  for (let i = 0; i < inSeg.length; i += 5) {
    const n = store.nearestRoad(frame.groundFromLngLat(inSeg[i].lng, inSeg[i].lat));
    const d = n ? n.dist : 9999;
    if (d < minClear) minClear = d;
  }
  if (minClear < globalMinClear) globalMinClear = minClear;
  // Entry-tail split: dense 30Hz trace includes samples where patch
  // projection >=0 while still on the entry road (onRoad=true). Report the
  // true-tail extent and clearance over false-only samples separately.
  const trueSet = inSeg.filter((r) => r.onRoad);
  const falseSet = inSeg.filter((r) => !r.onRoad);
  let minClearFalse = Infinity;
  for (let i = 0; i < falseSet.length; i += 5) {
    const n = store.nearestRoad(frame.groundFromLngLat(falseSet[i].lng, falseSet[i].lat));
    const d = n ? n.dist : 9999;
    if (d < minClearFalse) minClearFalse = d;
  }
  if (minClearFalse < globalMinClear) { /* global over false-only reported below */ }
  log(`CG02MEAS ${run.car}-${run.idx} inSegSamples=${inSeg.length} onRoadTrue=${trueCount} patchAlongRange=${inSeg.length ? inSeg[0].pa.toFixed(1) + '..' + inSeg[inSeg.length - 1].pa.toFixed(1) : '-'}m gradeTotal=${g.gT.toFixed(2)}% halves=${g.g1.toFixed(2)}%/${g.g2.toFixed(2)}% clearanceMin(5th-sample)=${minClear === Infinity ? 'n/a' : minClear.toFixed(1) + 'm'}`);
  log(`CG02TAIL ${run.car}-${run.idx} trueTail n=${trueSet.length} patchAlongMax=${trueSet.length ? Math.max(...trueSet.map((r) => r.pa)).toFixed(1) : '-'}m firstFalse patchAlong=${falseSet.length ? falseSet[0].pa.toFixed(1) : '-'}m clearanceMinFalseOnly=${minClearFalse === Infinity ? 'n/a' : minClearFalse.toFixed(1) + 'm'} falseCount=${falseSet.length}`);
}
log(`CG02MEAS globalMinClearanceAcrossRuns=${globalMinClear === Infinity ? 'n/a' : globalMinClear.toFixed(1) + 'm'}`);

fs.mkdirSync(path.dirname(outLogPath), { recursive: true });
fs.writeFileSync(outLogPath, lines.join('\n') + '\n');
if (failures.length) { console.error(`\n${failures.length} BAND FAILURES: ${failures.join('; ')}`); process.exit(1); }
console.log('\nCG BANDS PASS');
