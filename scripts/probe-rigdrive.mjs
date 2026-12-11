// BP-2 Part 1+2 drives after F1 acceptance (handoff 20 ruling 2/3, handoff 23):
//  Part 1: R-Flat-01 rig drive on frozen candidate derived 390852614 window
//          @110m (110-410m of the 658m run), BP-2 must-record protocol.
//  Part 2: Bois patch re-drive, report-19 entry/protocol, ruling-3 rule.
// Usage: node scripts/probe-rigdrive.mjs <baseUrl> <shotsDir> <logPath>
// Asserting: exits non-zero if any criterion fails; all phases still run and
// logs/screenshots are saved first. Grades are computed from SAMPLES (first /
// mid / last moving sample), never from the post-brake end state (report 19
// Aoyama artefact). No tuning: keyboard W + bang-bang A/D pure pursuit as in
// probe-bp2.mjs. QT-01: headless Edge/SwiftShader only, no real-hardware
// claim.
// Attempt 2 changes (handoff 24, after attempt-1 wedges in
// rigdrive-attempt1-console.txt; flagged for QA, asserts unchanged):
//  - Wedge abort: >10 consecutive polls with odometer unchanged and kmh==0
//    under held W stops the phase immediately (stop=wedge, full STATE dump +
//    wedge screenshot). Attempt 1 burned 20 min/phase polling a stopped car.
//  - maxWallMs 300000 per phase (was 1200000).
//  - Rig route: single-target pursuit to the chord window-end point is
//    replaced by waypoint pursuit along the actual candidate walk points
//    (diag: walk bows up to 13.4 m off the chord; attempt-1 launch heading
//    250 vs segment 257.2 hit infill-block -100900024 at 6.25 m). Boot point
//    is the walk point at along~102 m, heading along the walk. Waypoints
//    from scripts/probe-rigdrive-diag.mjs (rigWalkWaypoints, this session).
//  - Rig speed cap: attempt 2 ran uncapped (maxKmh 130 logged) which QA
//    accepted only with a condition (handoff 26): next drive cap <=60 km/h.
//    Attempt 3 (this commit) caps at 60 km/h. Wall estimate from attempt-2
//    samples (103.8m by tS=62s wall uncapped, game ~5s -> ratio ~12x):
//    300m at ~15 m/s avg game speed ~= 20s game ~= 240s wall < 300s cap.
//    All pass assertions unchanged. Bois keeps its 22 km/h cap.
//  - Brake: 's' only while kmh>8 (released immediately below that, then drag
//    to stop) so the car cannot reverse-creep and pollute odometer totals;
//    RESULT now reports sample-based odomDelta as primary (attempt-1 RESULT
//    odomDelta=26.6m vs last sample odomD=6.3m was brake-reverse artefact).
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, shotsDir, logPath] = process.argv.slice(2);
const phaseFilter = process.argv[5] ?? null; // optional 'rig' = rig phase only (attempt-4 rerun)
if (!base || !shotsDir || !logPath) {
  console.error('usage: node scripts/probe-rigdrive.mjs <baseUrl> <shotsDir> <logPath>');
  process.exit(2);
}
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
function localXY(ll, origin) {
  return {
    x: toRad(ll.lng - origin.lng) * 6378137 * Math.cos(toRad(origin.lat)),
    y: toRad(ll.lat - origin.lat) * 6378137,
  };
}
function llFromLocal(xy, origin) {
  return {
    lat: origin.lat + (xy.y / 6378137) * (180 / Math.PI),
    lng: origin.lng + (xy.x / (6378137 * Math.cos(toRad(origin.lat)))) * (180 / Math.PI),
  };
}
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
function angErr(desired, current) {
  return ((desired - current + 540) % 360) - 180;
}
function projAlong(pLL, aLL, bLL) {
  const p = localXY(pLL, aLL), b = localXY(bLL, aLL);
  const L = Math.hypot(b.x, b.y);
  return { along: (p.x * b.x + p.y * b.y) / L, lateral: (p.x * b.y - p.y * b.x) / L, len: L };
}
// Point at `along` metres from aLL toward bLL (straight interpolation).
function pointAlong(aLL, bLL, along) {
  const b = localXY(bLL, aLL);
  const L = Math.hypot(b.x, b.y);
  const f = along / L;
  return llFromLocal({ x: b.x * f, y: b.y * f }, aLL);
}

const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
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
  } catch { /* state log shows actuals */ }
  const st = await page.evaluate(() => window.__mapDrive.state());
  log(`STATE ${label} ${JSON.stringify(st)}`);
  return st;
}
async function releaseAll() {
  for (const k of ['w', 'a', 'd', 's']) { try { await page.keyboard.up(k); } catch { /* not held */ } }
}

async function drivePhase(cfg) {
  const boot = { lat: cfg.bootLat, lng: cfg.bootLng };
  const target = { lat: cfg.targetLat, lng: cfg.targetLng };
  const runLen = haversineM(boot, target);
  log(`PHASE ${cfg.name} boot=${cfg.bootLat},${cfg.bootLng} heading=${cfg.heading} target=${cfg.targetLat},${cfg.targetLng} straightLen=${runLen.toFixed(1)}m roadLockCfg=${cfg.roadLock}`);
  await page.goto(`${base}/?lat=${cfg.bootLat}&lng=${cfg.bootLng}&heading=${cfg.heading}&quality=medium&hour=12`, { waitUntil: 'load', timeout: 120000 });
  const st0 = await waitReady(`${cfg.name}-boot`);
  if (cfg.roadLock !== null) {
    await page.evaluate((v) => window.__mapDrive.setRoadLock(v), cfg.roadLock);
    const stR = await page.evaluate(() => window.__mapDrive.state());
    log(`STATE ${cfg.name}-roadlock-set roadLock=${stR.roadLock}`);
    check(`${cfg.name}: roadLock verified as cfg`, stR.roadLock === cfg.roadLock, `roadLock=${stR.roadLock}`);
  }
  const startLL = { lat: st0.lngLat.lat, lng: st0.lngLat.lng };
  await shot(path.join(shotsDir, `${cfg.shotPrefix}-start.png`));
  const samples = [];
  let midShot = false, patchShot = false;
  const waypoints = cfg.waypoints ?? [target];
  let wpIdx = 0;
  let zeroStreak = 0;
  let prevOdomD = null;
  await page.keyboard.down('w');
  const t0 = Date.now();
  let last = st0;
  let stopReason = 'timeout';
  while (Date.now() - t0 < cfg.maxWallMs) {
    await page.waitForTimeout(1000);
    const st = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (!st) { log(`WARN state() null during ${cfg.name}`); break; }
    last = st;
    const ll = { lat: st.lngLat.lat, lng: st.lngLat.lng };
    const pr = projAlong(ll, boot, target);
    const distT = haversineM(ll, target);
    const patchPr = cfg.patch ? projAlong(ll, cfg.patch.startLL, cfg.patch.endLL) : null;
    const sample = {
      tS: Math.round((Date.now() - t0) / 1000), odomD: Math.round((st.odomM - st0.odomM) * 10) / 10,
      lat: ll.lat, lng: ll.lng, heading: Math.round(st.headingDeg * 10) / 10,
      kmh: st.kmh, onRoad: st.onRoad, elev: st.elevationAtCar,
      proj: Math.round(pr.along), lateral: Math.round(pr.lateral * 10) / 10, distTarget: Math.round(distT),
      patchAlong: patchPr ? Math.round(patchPr.along * 10) / 10 : null,
      patchLateral: patchPr ? Math.round(Math.abs(patchPr.lateral) * 10) / 10 : null,
    };
    samples.push(sample);
    log(`SAMPLE ${cfg.name} ${JSON.stringify(sample)}`);
    // Wedge abort: odometer unchanged and kmh==0 for >10 consecutive polls
    // while W is held -> car is legitimately blocked (building/infill face);
    // stop the phase now, dump full state + wedge screenshot, do not burn
    // the full wall cap polling a stopped car (attempt-1 failure mode).
    if (prevOdomD !== null && Math.abs(sample.odomD - prevOdomD) < 0.05 && st.kmh === 0) zeroStreak++;
    else zeroStreak = 0;
    prevOdomD = sample.odomD;
    if (zeroStreak > 10) {
      stopReason = `wedge (odom unchanged ${sample.odomD}m, kmh=0 for ${zeroStreak} polls)`;
      log(`STOP ${cfg.name} ${stopReason}`);
      log(`STATE ${cfg.name}-wedge ${JSON.stringify(st)}`);
      await releaseAll();
      await shot(path.join(shotsDir, `${cfg.shotPrefix}-wedge.png`));
      break;
    }
    // Waypoint pursuit (rig): steer to current waypoint, advance within
    // cfg.wpAdvanceM (default 15m); deadband cfg.deadbandDeg (default 5deg).
    // cfg.lookaheadM (attempt 5): instead steer at the point cfg.lookaheadM
    // metres ahead of the car's closest point on the waypoint polyline
    // (smooths bang-bang corrections; assertions unchanged).
    while (wpIdx < waypoints.length - 1 && haversineM(ll, waypoints[wpIdx]) < (cfg.wpAdvanceM ?? 15)) wpIdx++;
    let curTarget = waypoints[wpIdx];
    if (cfg.lookaheadM && waypoints.length > 1) {
      let bestS = 0, bestD = Infinity, acc = 0;
      for (let i = 0; i + 1 < waypoints.length; i++) {
        const a = waypoints[i], b = waypoints[i + 1];
        const segLen = haversineM(a, b);
        const pr = projAlong(ll, a, b);
        const alongClamped = Math.max(0, Math.min(segLen, pr.along));
        const cp = pointAlong(a, b, alongClamped);
        const d = haversineM(ll, cp);
        if (d < bestD) { bestD = d; bestS = acc + alongClamped; }
        acc += segLen;
      }
      let sLeft = bestS + cfg.lookaheadM;
      for (let i = 0; i + 1 < waypoints.length; i++) {
        const segLen = haversineM(waypoints[i], waypoints[i + 1]);
        if (sLeft <= segLen) { curTarget = pointAlong(waypoints[i], waypoints[i + 1], sLeft); break; }
        sLeft -= segLen;
        if (i + 2 === waypoints.length) curTarget = waypoints[waypoints.length - 1];
      }
    }
    const desired = bearingDeg(ll, curTarget);
    const err = angErr(desired, st.headingDeg);
    const deadband = cfg.deadbandDeg ?? 5;
    await page.keyboard.up('a'); await page.keyboard.up('d');
    if (err > deadband) await page.keyboard.down('d');
    else if (err < -deadband) await page.keyboard.down('a');
    if (cfg.speedCapKmh !== null && cfg.speedCapKmh !== undefined) {
      if (st.kmh >= cfg.speedCapKmh) await page.keyboard.up('w');
      else await page.keyboard.down('w');
    }
    if (!midShot && pr.along >= runLen * 0.5) { midShot = true; await shot(path.join(shotsDir, `${cfg.shotPrefix}-mid.png`)); }
    if (cfg.patch && !patchShot && patchPr && patchPr.along >= 0 && patchPr.along <= patchPr.len) {
      patchShot = true;
      log(`PATCH-ENTER ${cfg.name} at t=${sample.tS}s along=${sample.patchAlong}m onRoad=${st.onRoad} elev=${st.elevationAtCar}`);
      await shot(path.join(shotsDir, `${cfg.shotPrefix}-patchstart.png`));
    }
    if (distT < 6 || pr.along >= runLen - 3) { stopReason = `target zone distTarget=${distT.toFixed(1)} proj=${pr.along.toFixed(1)}`; log(`STOP ${cfg.name} ${stopReason}`); break; }
    if (sample.odomD >= runLen + 60) { stopReason = `odometer limit ${sample.odomD}`; log(`STOP ${cfg.name} ${stopReason}`); break; }
  }
  const lastMoving = samples[samples.length - 1] ?? null;
  const wedged = stopReason.startsWith('wedge');
  await releaseAll();
  if (!wedged) {
    // Brake only while clearly moving forward (kmh>8), release immediately
    // below that so 's' can never reverse-creep the car and pollute odometer
    // totals (attempt-1 RESULT artefact); then let drag settle it to 0.
    // Grades below use samples, never this post-brake state.
    let stB = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (stB && stB.kmh > 8) {
      await page.keyboard.down('s');
      const tb = Date.now();
      while (Date.now() - tb < 30000) {
        await page.waitForTimeout(250);
        stB = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
        if (stB) last = stB;
        if (!stB || stB.kmh <= 8) break;
      }
      await page.keyboard.up('s');
    }
    const tw = Date.now();
    while (Date.now() - tw < 30000) {
      await page.waitForTimeout(500);
      const st = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
      if (st) last = st;
      if (st && st.kmh === 0) break;
    }
  }
  await releaseAll();
  await page.waitForTimeout(1500);
  const endSt = await page.evaluate(() => window.__mapDrive.state()).catch(() => last);
  log(`STATE ${cfg.name}-end ${JSON.stringify(endSt)}`);
  await shot(path.join(shotsDir, `${cfg.shotPrefix}-end.png`));
  const endLL = { lat: endSt.lngLat.lat, lng: endSt.lngLat.lng };
  const firstSample = samples[0] ?? null;
  const straightFirstLast = firstSample && lastMoving ? haversineM({ lat: firstSample.lat, lng: firstSample.lng }, { lat: lastMoving.lat, lng: lastMoving.lng }) : 0;
  log(`RESULT ${cfg.name} samples=${samples.length} stop=${stopReason} wallS=${Math.round((Date.now() - t0) / 1000)} odomDeltaSamples=${lastMoving ? lastMoving.odomD : 0}m straightFirstLastSample=${straightFirstLast.toFixed(1)}m endStOdomDelta=${(endSt.odomM - st0.odomM).toFixed(1)}m straightStartEnd=${haversineM(startLL, endLL).toFixed(1)}m startElev=${st0.elevationAtCar} firstSampleElev=${firstSample?.elev} lastSampleElev=${lastMoving?.elev} endElev=${endSt.elevationAtCar} startLL=${startLL.lat.toFixed(7)},${startLL.lng.toFixed(7)} lastSampleLL=${lastMoving ? lastMoving.lat.toFixed(7) + ',' + lastMoving.lng.toFixed(7) : '-'} endLL=${endLL.lat.toFixed(7)},${endLL.lng.toFixed(7)}`);
  return { samples, st0, endSt, startLL, endLL, runLen, lastMoving };
}

function sparseTurns(samples) {
  // Sparse points >=10m apart (haversine between successive sample positions),
  // then direction change at each interior sparse point.
  const pts = [];
  for (const s of samples) {
    const ll = { lat: s.lat, lng: s.lng };
    if (!pts.length || haversineM(pts[pts.length - 1], ll) >= 10) pts.push(ll);
  }
  let maxTurn = 0;
  const turns = [];
  for (let i = 1; i + 1 < pts.length; i++) {
    const b1 = bearingDeg(pts[i - 1], pts[i]);
    const b2 = bearingDeg(pts[i], pts[i + 1]);
    const t = Math.abs(angErr(b2, b1));
    turns.push(Math.round(t * 10) / 10);
    if (t > maxTurn) maxTurn = t;
  }
  return { sparsePts: pts.length, maxTurn, turns };
}

function gradeFromSamples(label, first, mid, last) {
  const d1 = haversineM({ lat: first.lat, lng: first.lng }, { lat: mid.lat, lng: mid.lng });
  const d2 = haversineM({ lat: mid.lat, lng: mid.lng }, { lat: last.lat, lng: last.lng });
  const dT = haversineM({ lat: first.lat, lng: first.lng }, { lat: last.lat, lng: last.lng });
  const g1 = d1 > 0 ? ((mid.elev - first.elev) / d1) * 100 : 0;
  const g2 = d2 > 0 ? ((last.elev - mid.elev) / d2) * 100 : 0;
  const gT = dT > 0 ? ((last.elev - first.elev) / dT) * 100 : 0;
  log(`GRADE ${label} firstElev=${first.elev} midElev=${mid.elev} lastElev=${last.elev} gFirstMid=${g1.toFixed(2)}% gMidLast=${g2.toFixed(2)}% gTotal=${gT.toFixed(2)}% dists=${d1.toFixed(1)}/${d2.toFixed(1)}/${dT.toFixed(1)}m`);
  return { g1, g2, gT, d1, d2, dT };
}

// ---------------- Part 1: R-Flat-01 rig drive, frozen window @110m
// Attempt-2 route (flagged in header): boot at the walk point near along
// 102 m (attempt-1 chord-interp boot sat 9.65 m off the centreline and the
// 250deg chord heading hit infill-block -100900024 at 6.25 m; diag evidence
// in rigdrive-diag.log). Waypoints = candidate walk points every ~28 m
// (probe-rigdrive-diag.mjs rigWalkWaypoints).
const RIG_WAYPOINTS = [
  { lat: 35.6745373, lng: 139.7299526 }, { lat: 35.6744780, lng: 139.7296517 },
  { lat: 35.6744061, lng: 139.7293548 }, { lat: 35.6743114, lng: 139.7290681 },
  { lat: 35.6742068, lng: 139.7287863 }, { lat: 35.6741017, lng: 139.7285048 },
  { lat: 35.6739977, lng: 139.7282225 }, { lat: 35.6738960, lng: 139.7279390 },
  { lat: 35.6737985, lng: 139.7276537 }, { lat: 35.6737049, lng: 139.7273661 },
  { lat: 35.6736138, lng: 139.7270772 }, { lat: 35.6735243, lng: 139.7267876 },
];
const rigBoot = RIG_WAYPOINTS[0];
const rigFinal = RIG_WAYPOINTS[RIG_WAYPOINTS.length - 1];
const rigHeading = Math.round(bearingDeg(rigBoot, RIG_WAYPOINTS[1]));
log(`RIG frozen window derived=390852614 boot(walk@102)=${rigBoot.lat.toFixed(7)},${rigBoot.lng.toFixed(7)} target(walk@409)=${rigFinal.lat.toFixed(7)},${rigFinal.lng.toFixed(7)} heading=${rigHeading} waypoints=${RIG_WAYPOINTS.length}`);
const rig = await drivePhase({
  name: 'rig', bootLat: rigBoot.lat, bootLng: rigBoot.lng, heading: rigHeading,
  targetLat: rigFinal.lat, targetLng: rigFinal.lng, roadLock: null, speedCapKmh: 60,
  maxWallMs: 300000, shotPrefix: 'rigdrive', waypoints: RIG_WAYPOINTS,
  // Attempt-4 steering refinement (flagged for QA, assertions unchanged):
  // tighter deadband/advance so the DRIVEN path tracks the walk straightness
  // (attempt-3 driven maxTurn 6.9deg was pursuit weaving at deadband 5deg).
  // Attempt-4 result: WORSE (22.0deg, bang-bang chatter at deadband 2deg) —
  // superseded by attempt-5 lookahead pursuit below (deadband back to 5deg).
  deadbandDeg: 5, wpAdvanceM: 15, lookaheadM: 25,
});
{
  const { samples, st0 } = rig;
  const first = samples[0], last = samples[samples.length - 1];
  const falseIdx = samples.map((s, i) => (s.onRoad ? -1 : i)).filter((i) => i >= 0);
  check('rig: onRoad=true throughout driven samples (live flag post-F1)', samples.length >= 30 && falseIdx.length === 0,
    `samples=${samples.length} falseCount=${falseIdx.length}` + (falseIdx.length ? ` falseIdx=${falseIdx.join(',')} firstFalse=${JSON.stringify(samples[falseIdx[0]])} allFalse=${JSON.stringify(falseIdx.map((i) => samples[i]))}` : ''));
  check('rig: launch state recorded (boot state)', true,
    `lngLat=${st0.lngLat.lng.toFixed(7)},${st0.lngLat.lat.toFixed(7)} heading=${st0.headingDeg.toFixed(1)} onRoad=${st0.onRoad} roadLock=${st0.roadLock} elev=${st0.elevationAtCar}`);
  const halfProj = (first.proj + last.proj) / 2;
  const mid = samples.reduce((best, s) => (Math.abs(s.proj - halfProj) < Math.abs(best.proj - halfProj) ? s : best), first);
  const g = gradeFromSamples('rig', first, mid, last);
  check('rig: sample-based grade total <1% over driven window', Math.abs(g.gT) < 1,
    `gTotal=${g.gT.toFixed(2)}% over ${g.dT.toFixed(1)}m (halves ${g.g1.toFixed(2)}% / ${g.g2.toFixed(2)}% recorded)`);
  check('rig: driven straight length >=295m (300m window minus stop zone)', g.dT >= 295,
    `drivenStraight=${g.dT.toFixed(1)}m odomFirstToLastSample=${(last.odomD - first.odomD).toFixed(1)}m`);
  const st = sparseTurns(samples);
  log(`INFO rig straightness sparsePts=${st.sparsePts} maxTurn=${st.maxTurn.toFixed(1)}deg turns=${JSON.stringify(st.turns)}`);
  check('rig: driven straightness max direction change <=3deg (sparse >=10m)', st.maxTurn <= 3,
    `maxTurn=${st.maxTurn.toFixed(1)}deg sparsePts=${st.sparsePts}`);
  log(`INFO rig maxLateralFromBootTargetLine=${Math.max(...samples.map((s) => Math.abs(s.lateral))).toFixed(1)}m`);
}

// ---------------- Part 2: Bois patch re-drive (ruling 3 exact rule)
if (phaseFilter !== 'rig') {
const PATCH_START = { lat: 48.8247683, lng: 2.4260187 };
const PATCH_END = { lat: 48.8251869, lng: 2.4283910 };
const bois = await drivePhase({
  name: 'bois', bootLat: 48.8241494, bootLng: 2.4259209, heading: 57,
  targetLat: PATCH_END.lat, targetLng: PATCH_END.lng, roadLock: false, speedCapKmh: 22,
  maxWallMs: 300000, shotPrefix: 'boisdrive',
  patch: { startLL: PATCH_START, endLL: PATCH_END },
});
{
  const ps = bois.samples.filter((s) => s.patchAlong !== null && s.patchAlong >= 0 && s.patchAlong <= 180);
  const first = ps[0], lastP = ps[ps.length - 1];
  const trueIdx = ps.map((s, i) => (s.onRoad ? i : -1)).filter((i) => i >= 0);
  check('bois (ruling3-2): onRoad=false in 100% of patch-segment samples', ps.length >= 10 && trueIdx.length === 0,
    `patchSamples=${ps.length} trueCount=${trueIdx.length}` + (trueIdx.length ? ` trueIdx=${trueIdx.join(',')} allTrue=${JSON.stringify(trueIdx.map((i) => ps[i]))}` : ''));
  if (ps.length) {
    const drivenOnPatch = lastP.patchAlong - first.patchAlong;
    check('bois (ruling3-1): >=150m driven on patch segment (projection)', drivenOnPatch >= 150,
      `patchAlong ${first.patchAlong}..${lastP.patchAlong}m driven=${drivenOnPatch.toFixed(1)}m`);
    const midP = ps.reduce((best, s) => (Math.abs(s.patchAlong - (first.patchAlong + lastP.patchAlong) / 2) < Math.abs(best.patchAlong - (first.patchAlong + lastP.patchAlong) / 2) ? s : best), first);
    const g = gradeFromSamples('bois-patch', first, midP, lastP);
    check('bois (ruling3-3): sample-based grade total <2%', Math.abs(g.gT) < 2,
      `gTotal=${g.gT.toFixed(2)}% (halves ${g.g1.toFixed(2)}% / ${g.g2.toFixed(2)}% recorded)`);
    log(`INFO bois maxLateralFromPatchLine=${Math.max(...ps.map((s) => s.patchLateral)).toFixed(1)}m firstInSeg=${JSON.stringify(first)} lastInSeg=${JSON.stringify(lastP)} (ruling3-4 clearance re-profile in analyse script)`);
  }
}
}

await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nRIGDRIVE CHECKS PASS');
