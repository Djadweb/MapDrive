// BP-2 R-Flat-01 rig verification probe (sheet 12 QA ruling 3 must-record list).
// Usage: node scripts/probe-bp2.mjs <baseUrl> <shotsDir> <logPath>
// Drives (keyboard W + bang-bang A/D pure-pursuit to the run target):
//  1. Avenue Foch south carriageway (derived tile id 5096930, selected by
//     probe-bp2-select.mjs: parallel to the frozen OSM run, offset ~55m south)
//  2. Aoyama-dori backup (derived 375809334) ONLY if Foch fails grade/onRoad
//  3. Bois off-road patch (selected by probe-bp2-select.mjs), road-lock OFF
// Asserting: exits non-zero if any recorded criterion fails (QT-02); all
// phases still run and logs/screenshots are saved before exit. Conditions:
// headless Edge/SwiftShader — game time runs slow-motion vs wall clock;
// no real-hardware claim (QT-01). No handling/physics tuning: the car is
// driven as-is; failures are recorded, not driven around.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, shotsDir, logPath] = process.argv.slice(2);
if (!base || !shotsDir || !logPath) {
  console.error('usage: node scripts/probe-bp2.mjs <baseUrl> <shotsDir> <logPath>');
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

// --- small geo helpers (equirect local metres, probe-side only) ---
const toRad = (d) => (d * Math.PI) / 180;
function localXY(ll, origin) {
  return {
    x: toRad(ll.lng - origin.lng) * 6378137 * Math.cos(toRad(origin.lat)),
    y: toRad(ll.lat - origin.lat) * 6378137,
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
  let d = ((desired - current + 540) % 360) - 180;
  return d;
}
function projAlong(pLL, aLL, bLL) {
  const p = localXY(pLL, aLL), b = localXY(bLL, aLL);
  const L = Math.hypot(b.x, b.y);
  return { along: (p.x * b.x + p.y * b.y) / L, lateral: Math.abs(p.x * b.y - p.y * b.x) / L, len: L };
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

/**
 * Drive from boot point toward target point. cfg: bootLat/Lng, heading,
 * targetLat/Lng, roadLock (null = leave default), speedCapKmh, maxWallMs,
 * patch (optional {startLL,endLL} for off-road segment classification),
 * shotPrefix, onPatchEnter callback name.
 */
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
  }
  const startLL = { lat: st0.lngLat.lat, lng: st0.lngLat.lng };
  await shot(path.join(shotsDir, `${cfg.shotPrefix}-start.png`));
  const samples = [];
  let midShot = false, patchShot = false;
  await page.keyboard.down('w');
  const t0 = Date.now();
  let last = st0;
  while (Date.now() - t0 < cfg.maxWallMs) {
    await page.waitForTimeout(1000);
    const st = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (!st) { log(`WARN state() null during ${cfg.name}`); break; }
    last = st;
    const ll = { lat: st.lngLat.lat, lng: st.lngLat.lng };
    const pr = projAlong(ll, boot, target);
    const distT = haversineM(ll, target);
    const odomD = st.odomM - st0.odomM;
    const patchPr = cfg.patch ? projAlong(ll, cfg.patch.startLL, cfg.patch.endLL) : null;
    const sample = {
      tS: Math.round((Date.now() - t0) / 1000), odomD: Math.round(odomD * 10) / 10,
      lat: ll.lat, lng: ll.lng, heading: Math.round(st.headingDeg * 10) / 10,
      kmh: st.kmh, onRoad: st.onRoad, elev: st.elevationAtCar, proj: Math.round(pr.along), lateral: Math.round(pr.lateral * 10) / 10,
      distTarget: Math.round(distT), patchAlong: patchPr ? Math.round(patchPr.along) : null,
    };
    samples.push(sample);
    if (samples.length === 1 || samples.length % 10 === 0)
      log(`SAMPLE ${cfg.name} ${JSON.stringify(sample)}`);
    // steering: pure pursuit to target, bang-bang with 5deg deadband
    const desired = bearingDeg(ll, target);
    const err = angErr(desired, st.headingDeg);
    await page.keyboard.up('a'); await page.keyboard.up('d');
    if (err > 5) await page.keyboard.down('d');
    else if (err < -5) await page.keyboard.down('a');
    // speed cap
    if (st.kmh >= cfg.speedCapKmh) await page.keyboard.up('w');
    else await page.keyboard.down('w');
    // mid screenshot
    if (!midShot && pr.along >= runLen * 0.5) { midShot = true; await shot(path.join(shotsDir, `${cfg.shotPrefix}-mid.png`)); }
    if (cfg.patch && !patchShot && patchPr && patchPr.along >= 0 && patchPr.along <= patchPr.len) {
      patchShot = true;
      log(`PATCH-ENTER ${cfg.name} at t=${sample.tS}s along=${sample.patchAlong}m onRoad=${st.onRoad} elev=${st.elevationAtCar}`);
      await shot(path.join(shotsDir, `${cfg.shotPrefix}-patchstart.png`));
    }
    if (pr.along >= runLen - 10 || distT < 20) { log(`STOP ${cfg.name} reached target zone proj=${pr.along.toFixed(1)} distTarget=${distT.toFixed(1)}`); break; }
    if (odomD >= runLen + 60) { log(`STOP ${cfg.name} odometer limit odomD=${odomD.toFixed(1)}`); break; }
  }
  await releaseAll();
  // brake to stop
  await page.keyboard.down('s');
  const tb = Date.now();
  while (Date.now() - tb < 60000) {
    await page.waitForTimeout(1000);
    const st = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (st && st.kmh === 0) { last = st; break; }
    if (st) last = st;
  }
  await page.keyboard.up('s');
  await page.waitForTimeout(2000);
  const endSt = await page.evaluate(() => window.__mapDrive.state()).catch(() => last);
  log(`STATE ${cfg.name}-end ${JSON.stringify(endSt)}`);
  await shot(path.join(shotsDir, `${cfg.shotPrefix}-end.png`));
  const endLL = { lat: endSt.lngLat.lat, lng: endSt.lngLat.lng };
  log(`RESULT ${cfg.name} samples=${samples.length} wallS=${Math.round((Date.now() - t0) / 1000)} odomDelta=${(endSt.odomM - st0.odomM).toFixed(1)}m straightStartEnd=${haversineM(startLL, endLL).toFixed(1)}m startElev=${st0.elevationAtCar} endElev=${endSt.elevationAtCar} startLL=${startLL.lat.toFixed(7)},${startLL.lng.toFixed(7)} endLL=${endLL.lat.toFixed(7)},${endLL.lng.toFixed(7)}`);
  return { samples, st0, endSt, startLL, endLL, runLen };
}

function analyseRoadRun(label, res) {
  const { samples, st0, endSt, startLL, endLL } = res;
  const falseSamples = samples.filter((s) => !s.onRoad);
  check(`${label}: onRoad true throughout (all samples)`, falseSamples.length === 0 && samples.length >= 20,
    `samples=${samples.length} falseCount=${falseSamples.length}` + (falseSamples.length ? ` firstFalse=${JSON.stringify(falseSamples[0])}` : ''));
  check(`${label}: launch state onRoad`, st0.onRoad === true, `onRoad=${st0.onRoad} heading=${st0.headingDeg.toFixed(1)}`);
  // grade: start (boot state) -> mid sample (proj closest to half) -> end state
  const mid = samples.reduce((best, s) => (Math.abs(s.proj - res.runLen / 2) < Math.abs(best.proj - res.runLen / 2) ? s : best), samples[0]);
  const midLL = { lat: mid.lat, lng: mid.lng };
  const d1 = haversineM(startLL, midLL), d2 = haversineM(midLL, endLL), dTot = haversineM(startLL, endLL);
  const g1 = ((mid.elev - st0.elevationAtCar) / d1) * 100;
  const g2 = ((endSt.elevationAtCar - mid.elev) / d2) * 100;
  const gT = ((endSt.elevationAtCar - st0.elevationAtCar) / dTot) * 100;
  log(`GRADE ${label} startElev=${st0.elevationAtCar} midElev=${mid.elev} (proj=${mid.proj}m) endElev=${endSt.elevationAtCar} gStartMid=${g1.toFixed(2)}% gMidEnd=${g2.toFixed(2)}% gTotal=${gT.toFixed(2)}% dists=${d1.toFixed(0)}/${d2.toFixed(0)}/${dTot.toFixed(0)}m`);
  const ok = check(`${label}: grade <1% (start/mid/end + total)`, Math.abs(g1) < 1 && Math.abs(g2) < 1 && Math.abs(gT) < 1,
    `g1=${g1.toFixed(2)}% g2=${g2.toFixed(2)}% gT=${gT.toFixed(2)}%`);
  // max |grade| between consecutive samples >=15m apart in proj (info)
  let maxSeg = 0;
  for (let i = 1; i < samples.length; i++) {
    const dp = samples[i].proj - samples[i - 1].proj;
    if (dp >= 15 && samples[i].elev !== null && samples[i - 1].elev !== null)
      maxSeg = Math.max(maxSeg, Math.abs(((samples[i].elev - samples[i - 1].elev) / dp) * 100));
  }
  log(`INFO ${label} maxSegGrade(>=15m proj steps)=${maxSeg.toFixed(2)}% endMismatchOdomVsStraight=${(endSt.odomM - st0.odomM).toFixed(1 - 0)}m odom driven vs straight ${dTot.toFixed(1)}m`);
  const odomD = endSt.odomM - st0.odomM;
  check(`${label}: driven distance >=90% of straight run`, odomD >= res.runLen * 0.9, `odom=${odomD.toFixed(1)}m straight=${res.runLen.toFixed(1)}m`);
  return ok && falseSamples.length === 0;
}

// ---------------- Phase 1: Avenue Foch (south carriageway, derived 5096930)
const foch = await drivePhase({
  name: 'foch', bootLat: 48.8714858, bootLng: 2.2782315, heading: 80.5,
  targetLat: 48.8720163, targetLng: 2.2830774, roadLock: null, speedCapKmh: 32,
  maxWallMs: 900000, shotPrefix: 'bp2-foch',
});
const fochPass = analyseRoadRun('foch', foch);
log(`FOCH criterion pass (grade+onRoad)=${fochPass}`);

// ---------------- Phase 2: Aoyama backup only if Foch failed
if (!fochPass) {
  log('FOCH FAILED grade/onRoad — running Aoyama identical protocol');
  const ao = await drivePhase({
    name: 'aoyama', bootLat: 35.6660331, bootLng: 139.7132138, heading: 34.8,
    targetLat: 35.6691207, targetLng: 139.7158525, roadLock: null, speedCapKmh: 32,
    maxWallMs: 900000, shotPrefix: 'bp2-aoyama',
  });
  const aoPass = analyseRoadRun('aoyama', ao);
  log(`AOYAMA criterion pass (grade+onRoad)=${aoPass} — rig candidate flips to Aoyama only if Foch failed AND Aoyama passed`);
} else {
  log('FOCH passed grade/onRoad — Aoyama backup not run (protocol: backup only on Foch failure)');
}

// ---------------- Phase 3: Bois off-road patch
const PATCH_START = { lat: 48.8247683, lng: 2.4260187 };
const PATCH_END = { lat: 48.8251869, lng: 2.4283910 };
const bois = await drivePhase({
  name: 'bois', bootLat: 48.8241494, bootLng: 2.4259209, heading: 57,
  targetLat: PATCH_END.lat, targetLng: PATCH_END.lng, roadLock: false, speedCapKmh: 22,
  maxWallMs: 900000, shotPrefix: 'bp2-bois',
  patch: { startLL: PATCH_START, endLL: PATCH_END },
});
{
  const ps = bois.samples.filter((s) => s.patchAlong !== null && s.patchAlong >= 0 && s.patchAlong <= 180);
  const trueSamples = ps.filter((s) => s.onRoad);
  check('bois patch: onRoad=false throughout patch segment', ps.length >= 10 && trueSamples.length === 0,
    `patchSamples=${ps.length} trueCount=${trueSamples.length}` + (trueSamples.length ? ` firstTrue=${JSON.stringify(trueSamples[0])}` : ''));
  if (ps.length) {
    const first = ps[0], lastP = ps[ps.length - 1];
    const midP = ps.reduce((best, s) => (Math.abs(s.patchAlong - 90) < Math.abs(best.patchAlong - 90) ? s : best), ps[0]);
    const d1 = Math.max(1, midP.patchAlong - first.patchAlong), d2 = Math.max(1, lastP.patchAlong - midP.patchAlong), dT = Math.max(1, lastP.patchAlong - first.patchAlong);
    const g1 = ((midP.elev - first.elev) / d1) * 100, g2 = ((lastP.elev - midP.elev) / d2) * 100, gT = ((lastP.elev - first.elev) / dT) * 100;
    log(`GRADE bois-patch firstElev=${first.elev}@${first.patchAlong}m midElev=${midP.elev}@${midP.patchAlong}m lastElev=${lastP.elev}@${lastP.patchAlong}m g1=${g1.toFixed(2)}% g2=${g2.toFixed(2)}% gT=${gT.toFixed(2)}% maxLateralFromPatchLine=${Math.max(...ps.map((s) => s.lateral)).toFixed(1)}m`);
    check('bois patch: grade <2% (first/mid/last + total)', Math.abs(g1) < 2 && Math.abs(g2) < 2 && Math.abs(gT) < 2,
      `g1=${g1.toFixed(2)}% g2=${g2.toFixed(2)}% gT=${gT.toFixed(2)}%`);
    log(`PATCHSEG first=${first.lat.toFixed(7)},${first.lng.toFixed(7)} last=${lastP.lat.toFixed(7)},${lastP.lng.toFixed(7)} patchAlongRange=${first.patchAlong}..${lastP.patchAlong}m`);
  }
}

await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nALL BP2 CHECKS PASS');
