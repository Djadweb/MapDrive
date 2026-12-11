// Spawn-inside escape/eject unit probe (F1 follow-up, 21-f1-fix report).
// Assembles Paris-central 5x5 with production assembly, then drives a real
// VehiclePhysics from the old boot snap point (inside building derived
// 284089, depth 4.69 m — see probe-f1-parisdiag.mjs):
//   S0 stationary spawn-inside: eject must free the car with no input.
//   S1 heading 290 (forward decreases depth): ends outside, odometer sane.
//   S2 heading 110 (forward does NOT decrease depth): eject must free it.
//   S3 approach from outside at 12 m/s: never inside at any step end.
// Usage: node scripts/probe-f1-escape.mjs <logPath>  (exits non-zero on fail)
// Compile first (from project root):
//   pnpm exec tsc src/map-data/cellAssembly.ts src/vehicle/physics.ts --ignoreConfig --outDir .tmp-f1asm --module commonjs --target es2022 --skipLibCheck --esModuleInterop
//   (+ {"type":"commonjs"} package.json inside .tmp-f1asm/)
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');
const { OsmStore } = require('../.tmp-f1asm/map-data/osm.js');
const { VehiclePhysics } = require('../.tmp-f1asm/vehicle/physics.js');
const [logPath] = process.argv.slice(2);
if (!logPath) { console.error('usage: node scripts/probe-f1-escape.mjs <logPath>'); process.exit(2); }
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
const failures = [];
function log(s) { console.log(s); lines.push(s); }
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
}
const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-F1-escape/1.0' }, signal: AbortSignal.timeout(30000) })).json();
const template = tj.tiles[0];
const cache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (cache.has(k)) return cache.get(k);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-F1-escape/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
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
const snap = { x: -1.1240365179408194, y: -45.453576709799776 };
const headingBoot = 289.98300698797397;
log(`ingestedCells=${ingested} buildings=${store.allBuildings().length} segs=${store.allRoadSegments().length}`);
log(`snap depth=${store.buildingDepth(snap).toFixed(2)}m inside=${store.insideBuilding(snap)} exit=${JSON.stringify(store.buildingExit(snap))}`);
check('precondition: snap inside footprint', store.insideBuilding(snap) === true && store.buildingDepth(snap) > 4 && store.buildingDepth(snap) < 5.5, `depth=${store.buildingDepth(snap).toFixed(2)}m`);
const exitP = store.buildingExit(snap);
check('buildingExit returns outside point', exitP !== null && store.buildingDepth(exitP) === 0,
  exitP ? `exit=(${exitP.x.toFixed(2)},${exitP.y.toFixed(2)}) distFromSnap=${Math.hypot(exitP.x - snap.x, exitP.y - snap.y).toFixed(2)}m` : 'null');

const DT = 1 / 120;
const ACCEL = { accelerate: true, brake: false, left: false, right: false, handbrake: false };
const IDLE = { accelerate: false, brake: false, left: false, right: false, handbrake: false };

function runScenario(label, start, headingDeg, input, steps, initSpeed = 0, roadLock = false) {
  const phys = new VehiclePhysics({ ...start }, headingDeg, roadLock);
  phys.speedMs = initSpeed;
  let insideSteps = 0;
  for (let i = 0; i < steps; i++) {
    phys.step(DT, input, store, false, undefined);
    if (store.buildingDepth(phys.world) > 0) insideSteps++;
  }
  const dEnd = store.buildingDepth(phys.world);
  log(`${label} endWorld=(${phys.world.x.toFixed(2)},${phys.world.y.toFixed(2)}) depth=${dEnd.toFixed(2)} speed=${phys.speedMs.toFixed(2)} odom=${phys.odometerM.toFixed(2)} insideStepEnds=${insideSteps}/${steps}`);
  return { phys, insideSteps, dEnd };
}

// S0 stationary: no input, car inside. Eject must fire on an early step.
{
  const { phys, dEnd, insideSteps } = runScenario('S0-stationary', snap, headingBoot, IDLE, 12);
  check('S0 stationary spawn-inside ejected outside', dEnd === 0 && insideSteps <= 2,
    `depthEnd=${dEnd.toFixed(2)} insideStepEnds=${insideSteps} odom=${phys.odometerM.toFixed(2)} (eject displacement must not count as driven)`);
  check('S0 eject does not count in odometer', phys.odometerM === 0, `odom=${phys.odometerM.toFixed(2)}m`);
}
// S1 forward-decreasing heading (boot heading 290).
{
  const { phys, dEnd } = runScenario('S1-heading290', snap, headingBoot, ACCEL, 240, 0, true);
  check('S1 heading290 ends outside footprint', dEnd === 0, `depthEnd=${dEnd.toFixed(2)} odom=${phys.odometerM.toFixed(2)}`);
}
// S2 reverse heading (110): forward along this ray stays deep inside
// (parisdiag ray: depth ~9.3 plateau behind snap), so driving alone
// cannot exit quickly; eject must free it.
{
  const rad = (110 * Math.PI) / 180;
  log(`S2 ray depth@+5m=${store.buildingDepth({ x: snap.x + Math.sin(rad) * 5, y: snap.y + Math.cos(rad) * 5 }).toFixed(2)} @+10m=${store.buildingDepth({ x: snap.x + Math.sin(rad) * 10, y: snap.y + Math.cos(rad) * 10 }).toFixed(2)}`);
  const { phys, dEnd } = runScenario('S2-heading110', snap, 110, ACCEL, 240, 0, false);
  check('S2 heading110 (no depth decrease) ends outside footprint', dEnd === 0, `depthEnd=${dEnd.toFixed(2)} odom=${phys.odometerM.toFixed(2)}`);
}
// S3 approach from outside at 12 m/s along reverse ray toward snap: start
// 20 m ahead of snap on boot heading (outside, depth 0), heading 110 back
// toward the building. Car must stop/slide at the face, never inside.
{
  const rad = (headingBoot * Math.PI) / 180;
  const start = { x: snap.x + Math.sin(rad) * 20, y: snap.y + Math.cos(rad) * 20 };
  check('S3 precondition: start outside', store.buildingDepth(start) === 0, `start depth=${store.buildingDepth(start).toFixed(2)}`);
  const { phys, insideSteps, dEnd } = runScenario('S3-approach', start, 110, ACCEL, 360, 12, false);
  const distAlongFromSnap = (phys.world.x - snap.x) * Math.sin(rad) + (phys.world.y - snap.y) * Math.cos(rad);
  check('S3 approach >=10 m/s never inside at any step end', insideSteps === 0, `insideStepEnds=${insideSteps}/360`);
  check('S3 stopped/slid outside face (not through)', dEnd === 0 && distAlongFromSnap > 4.7,
    `depthEnd=${dEnd.toFixed(2)} alongFromSnap=${distAlongFromSnap.toFixed(2)}m face@~4.7m speed=${phys.speedMs.toFixed(2)} odom=${phys.odometerM.toFixed(2)}`);
}
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) { console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`); process.exit(1); }
console.log('\nESCAPE CHECKS PASS');
