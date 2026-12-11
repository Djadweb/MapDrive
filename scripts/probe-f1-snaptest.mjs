// Snap-guard unit test (F1): with ALL neighbouring cells loaded, snapToRoad
// at the Paris step1b anchor must not return a point inside a footprint.
// (Boot-time snap in-game runs with only the centre cell loaded, so the
// Paris building in the adjacent cell is covered by the escape rule
// instead — see probe-f1-parisdiag.mjs / probe-f1-parismini.mjs.)
// Usage: node scripts/probe-f1-snaptest.mjs <logPath>  (exits non-zero on fail)
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');
const { OsmStore } = require('../.tmp-f1asm/map-data/osm.js');
const [logPath] = process.argv.slice(2);
if (!logPath) { console.error('usage: node scripts/probe-f1-snaptest.mjs <logPath>'); process.exit(2); }
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
const failures = [];
function log(s) { console.log(s); lines.push(s); }
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
}
const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-F1-snaptest/1.0' }, signal: AbortSignal.timeout(30000) })).json();
const template = tj.tiles[0];
const cache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (cache.has(k)) return cache.get(k);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-F1-snaptest/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
  cache.set(k, raw); return raw;
}
const frame = new GeoFrame(2.3522, 48.8566, 1);
const store = new OsmStore(frame);
let ingested = 0;
for (let cx = -2; cx <= 2; cx++) {
  for (let cy = -2; cy <= 2; cy++) {
    const range = cellTileRange(frame, cx, cy);
    const raws = [];
    for (let tx = range.tx0; tx <= range.tx1; tx++)
      for (let ty = range.ty0; ty <= range.ty1; ty++)
        raws.push(await getTile(range.z, tx, ty));
    if (store.ingestCell(assembleCell(frame, cx, cy, raws))) ingested++;
  }
}
log(`ingestedCells=${ingested} buildings=${store.allBuildings().length} segs=${store.allRoadSegments().length}`);
// The pre-guard snap point from the in-game boot (centre-cell-only store):
const oldSnap = { x: -1.1240365179408194, y: -45.453576709799776 };
log(`oldSnap insideBuilding=${store.insideBuilding(oldSnap)} depth=${store.buildingDepth(oldSnap).toFixed(2)}m`);
check('precondition: old boot snap point is inside a footprint (all cells loaded)', store.insideBuilding(oldSnap) === true, `depth=${store.buildingDepth(oldSnap).toFixed(2)}m`);
const snap = store.snapToRoad(2.3522, 48.8566, 0);
log(`snapToRoad result=${JSON.stringify(snap)}`);
check('snapToRoad returns a point', snap !== null);
if (snap) {
  check('snapToRoad point is NOT inside any building', store.insideBuilding(snap.ground) === false,
    `ground=${JSON.stringify(snap.ground)} dist=${snap.dist.toFixed(1)}m heading=${snap.headingDeg.toFixed(1)}`);
  check('snapToRoad point differs from the wedged boot point', Math.hypot(snap.ground.x - oldSnap.x, snap.ground.y - oldSnap.y) > 1,
    `delta=${Math.hypot(snap.ground.x - oldSnap.x, snap.ground.y - oldSnap.y).toFixed(1)}m`);
}
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) { console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`); process.exit(1); }
console.log('\nSNAP GUARD CHECKS PASS');
