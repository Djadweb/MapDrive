// Deterministic road-lock block-signal check (handoff 35 §1 rules; QA step 9).
// Runs the COMPILED product physics against tiny fake stores, so the exact
// edge "reverted because of road lock" versus "blocked by a building" versus
// "slid along the edge" is measured, not eyeballed.
// Prereq: pnpm exec tsc src/vehicle/physics.ts src/geo.ts --ignoreConfig
//         --outDir .tmp-rl --module commonjs --target es2022 --skipLibCheck
//         --esModuleInterop   (+ {"type":"commonjs"} in .tmp-rl/)
// Usage: node scripts/probe-roadlock-signal.mjs <outLogPath>
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { VehiclePhysics } = require('../.tmp-rl/vehicle/physics.js');

const [outLogPath] = process.argv.slice(2);
if (!outLogPath) { console.error('usage: node scripts/probe-roadlock-signal.mjs <outLogPath>'); process.exit(2); }
const lines = [];
const failures = [];
function log(s) { console.log(s); lines.push(s); }
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
  return cond;
}
const INPUT = { accelerate: true, brake: false, handbrake: false, left: false, right: false };
const DT = 1 / 120;

function run(steps, store, roadLock, start = { x: 0, y: 0 }, heading = 0) {
  const p = new VehiclePhysics(start, heading, roadLock);
  const trace = [];
  for (let i = 0; i < steps; i++) {
    p.step(DT, INPUT, store, false, null);
    trace.push({ i, x: p.world.x, y: p.world.y, v: p.speedMs, onRoad: p.onRoad, flag: p.roadLockBlockedThisStep });
  }
  return { p, trace };
}

// 1. Full revert caused by road lock (diagonal corner of the corridor).
{
  const store = {
    insideBuilding: () => false,
    isNearRoad: (w) => w.x <= 5 && w.y <= 5,
    buildingDepth: () => 0,
    buildingExit: () => null,
    bodyBuildingRectDepth: () => 0,
    bodyRectExit: () => null,
  };
  const { trace } = run(1200, store, true, { x: 4.9, y: 4.9 }, 45);
  const firstFlag = trace.find((t) => t.flag);
  const blocked = trace.some((t) => t.v === 0 && t.flag);
  check('signal: road-lock revert sets the flag on the blocking step', Boolean(firstFlag) && blocked,
    firstFlag ? `step=${firstFlag.i} v=${firstFlag.v} onRoad=${firstFlag.onRoad}` : 'no flag');
  const allFlagsOnBlock = trace.filter((t) => t.flag).every((t) => t.v === 0);
  check('signal: flag only appears with the car actually stopped (never a slide-past)', allFlagsOnBlock, '');
}

// 2. Clearing: the flag is edge-like, gone on the next step with no block.
{
  const store = {
    insideBuilding: () => false,
    isNearRoad: (w) => w.x <= 5 && w.y <= 5,
    buildingDepth: () => 0,
    buildingExit: () => null,
    bodyBuildingRectDepth: () => 0,
    bodyRectExit: () => null,
  };
  const p = new VehiclePhysics({ x: 4.9, y: 4.9 }, 45, true);
  let atBlock = false;
  for (let i = 0; i < 2000 && !atBlock; i++) {
    p.step(DT, INPUT, store, false, null);
    atBlock = p.roadLockBlockedThisStep;
  }
  p.roadLock = false; // disable the assist exactly like the toggle
  p.step(DT, INPUT, store, false, null);
  check('signal: flag clears on the next step when road lock is off', atBlock === true && p.roadLockBlockedThisStep === false,
    `atBlock=${atBlock} next=${p.roadLockBlockedThisStep}`);
}

// 3. Building block with road lock ON must never raise the flag (QA step 9).
// Two walls meeting in a corner (any point with x>2 or y>2), so both slide
// axes fail and the car really stops against the building rather than sliding.
{
  const inside = (w) => w.x > 2 || w.y > 2;
  const store = {
    insideBuilding: inside,
    isNearRoad: () => true,
    buildingDepth: (w) => (inside(w) ? 1 : 0),
    buildingExit: () => ({ x: 1.9, y: 1.9 }),
    bodyBuildingRectDepth: (at) => (inside(at) ? 1 : 0),
    bodyRectExit: () => ({ x: 1.9, y: 1.9 }),
  };
  const { trace } = run(1200, store, true, { x: 1.5, y: 1.5 }, 45);
  const stopped = trace.filter((t) => t.v === 0);
  check('signal: building block stops the car', stopped.length > 0, `stoppedSteps=${stopped.length}`);
  check('signal: building block never raises the road-lock flag', !trace.some((t) => t.flag),
    `anyFlag=${trace.some((t) => t.flag)}`);
}

// 4. Slide along the edge is not a block and raises nothing.
{
  const store = {
    insideBuilding: () => false,
    isNearRoad: (w) => w.y <= 5,
    buildingDepth: () => 0,
    buildingExit: () => null,
    bodyBuildingRectDepth: () => 0,
    bodyRectExit: () => null,
  };
  const { trace } = run(900, store, true, { x: 0, y: 4.9 }, 45);
  const last = trace[trace.length - 1];
  check('signal: sliding along the tolerance edge keeps the car moving and unflagged',
    last.v > 1 && !trace.some((t) => t.flag), `lastV=${last.v.toFixed(2)} anyFlag=${trace.some((t) => t.flag)}`);
}

// 5. Constructor default is OFF (07 §4.4).
{
  const p = new VehiclePhysics({ x: 0, y: 0 }, 0);
  check('signal: VehiclePhysics constructor default is roadLock=false', p.roadLock === false, `roadLock=${p.roadLock}`);
}

fs.mkdirSync(path.dirname(outLogPath), { recursive: true });
fs.writeFileSync(outLogPath, lines.join('\n') + '\n');
if (failures.length) { console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`); process.exit(1); }
console.log('\nROADLOCK SIGNAL CHECK COMPLETE');

