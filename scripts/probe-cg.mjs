// Per-car CG-01/CG-02 protocol runs on the FROZEN lines (07 section 4.1,
// QA handoff 28). Probe-only; assertions = protocol completion (band
// verdicts are computed in probe-cg-analyze.mjs).
//  CG-01: stationary at frozen rig launch line, full throttle, NO steering,
//         until 25.00 m/s or 10 s game time. Speed trace sampled in-page at
//         ~30 Hz (setInterval 33 ms) recording exact speedMs; game time is
//         replicated in-page by accumulating min(frameDt, 0.1s) per rAF —
//         the same clamp the main loop applies (main.ts:751-756), so trace
//         timestamps are game seconds (dead accumulator carry <1 step).
//         1 warm-up per car (discarded, logged), then measured rotation
//         Sedan,Sport,Supercar,Supercar,Sedan,Sport,Sport,Supercar,Sedan.
//         Conditions per 07: chase camera (default), road lock OFF (set via
//         debug bridge + verified in STATE), trafficCount recorded per run
//         (no player-traffic collision exists in physics; agents cannot
//         affect the trace), quality=medium, epoch logged per run.
//  CG-02: entry leg (frozen Bois entry boot point, heading 57) speed-held
//         at ~5 m/s, then from patch-segment entry (projection >=0) full
//         throttle held for 5 s game time with ruling-3 pursuit steering to
//         patch end; cap = median speedMs over final 1 s of that window.
//         3 runs per car (07 specifies no warm-up for CG-02), median taken
//         in analyse. Entry-leg speed holding (bang-bang around 5 m/s) is
//         the rolling-start establishment method — flagged for QA.
// Usage: node scripts/probe-cg.mjs <baseUrl> <shotsDir> <logPath>
// QT-01: headless Edge/SwiftShader only. Wedge abort + 300 s wall caps kept.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, shotsDir, logPath] = process.argv.slice(2);
if (!base || !shotsDir || !logPath) {
  console.error('usage: node scripts/probe-cg.mjs <baseUrl> <shotsDir> <logPath>');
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
  return { x: toRad(ll.lng - origin.lng) * 6378137 * Math.cos(toRad(origin.lat)), y: toRad(ll.lat - origin.lat) * 6378137 };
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
function angErr(desired, current) { return ((desired - current + 540) % 360) - 180; }
function projAlong(pLL, aLL, bLL) {
  const p = localXY(pLL, aLL), b = localXY(bLL, aLL);
  const L = Math.hypot(b.x, b.y);
  return { along: (p.x * b.x + p.y * b.y) / L, lateral: (p.x * b.y - p.y * b.x) / L, len: L };
}
function median(arr) {
  const a = [...arr].sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : NaN;
}

const CARS = [
  { key: 'sedan', id: 'executive-sedan', name: 'Executive Sedan' },
  { key: 'sport', id: 'sport-sedan', name: 'Sport Sedan' },
  { key: 'super', id: 'mid-engine-supercar', name: 'Mid-Engine Supercar' },
];
const RIG_LAUNCH = { lat: 35.6745373, lng: 139.7299526, heading: 256 };
const BOIS_ENTRY = { lat: 48.8241494, lng: 2.4259209, heading: 57 };
const PATCH_START = { lat: 48.8247683, lng: 2.4260187 };
const PATCH_END = { lat: 48.8251869, lng: 2.4283910 };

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
  } catch { /* state log shows actuals */ }
  const st = await page.evaluate(() => window.__mapDrive.state());
  log(`STATE ${label} ${JSON.stringify(st)}`);
  return st;
}
async function releaseAll() {
  for (const k of ['w', 'a', 'd', 's']) { try { await page.keyboard.up(k); } catch { /* not held */ } }
}
async function cgReset() {
  await page.evaluate(() => {
    if (window.__cgTimer) clearInterval(window.__cgTimer);
    const gen = (window.__cgGen ?? 0) + 1;
    window.__cgGen = gen;
    window.__cg = { rec: [], gameT: 0, lastRaf: null, gen };
    const tick = (now) => {
      const cg = window.__cg;
      if (!cg || cg.gen !== gen) return;
      if (cg.lastRaf !== null) { let dt = (now - cg.lastRaf) / 1000; if (dt > 0.1) dt = 0.1; cg.gameT += dt; }
      cg.lastRaf = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    window.__cgTimer = setInterval(() => {
      const s = window.__mapDrive.state();
      window.__cg.rec.push({ g: window.__cg.gameT, v: s.speedMs, odom: s.odomM, onRoad: s.onRoad, hdg: s.headingDeg, lng: s.lngLat.lng, lat: s.lngLat.lat, elev: s.elevationAtCar });
    }, 33);
    return true;
  });
}
async function cgStopTrace() {
  return page.evaluate(() => {
    if (window.__cgTimer) clearInterval(window.__cgTimer);
    return window.__cg ? window.__cg.rec : [];
  });
}
async function setCarAndVerify(car) {
  const cur = await page.evaluate(() => window.__mapDrive.state().carId);
  if (cur !== car.id) {
    await page.evaluate((id) => window.__mapDrive.setCar(id), car.id);
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      const id2 = await page.evaluate(() => window.__mapDrive.state().carId).catch(() => null);
      if (id2 === car.id) break;
      await page.waitForTimeout(500);
    }
    await page.waitForTimeout(2000); // model load (visual only; physics shared)
  }
  const st = await page.evaluate(() => window.__mapDrive.state());
  check(`car selected: ${car.key}`, st.carId === car.id, `carId=${st.carId}`);
  return st;
}
function interpCrossing(rec, targetV) {
  for (let i = 1; i < rec.length; i++) {
    if (rec[i - 1].v < targetV && rec[i].v >= targetV) {
      const f = (targetV - rec[i - 1].v) / Math.max(1e-9, rec[i].v - rec[i - 1].v);
      return {
        g: rec[i - 1].g + f * (rec[i].g - rec[i - 1].g),
        odom: rec[i - 1].odom + f * (rec[i].odom - rec[i - 1].odom),
        elev: rec[i - 1].elev + f * (rec[i].elev - rec[i - 1].elev),
        idx: i,
      };
    }
  }
  return null;
}

// ================= CG-01 launches (rig launch line) =================
log('SECTION CG-01 launch protocol (07 4.1): stationary, full throttle, no steering, to 25.00 m/s or 10 s game');
await page.goto(`${base}/?lat=${RIG_LAUNCH.lat}&lng=${RIG_LAUNCH.lng}&heading=${RIG_LAUNCH.heading}&car=${CARS[0].id}&quality=medium&hour=12`, { waitUntil: 'load', timeout: 120000 });
await waitReady('cg01-boot');
await page.evaluate(() => window.__mapDrive.setRoadLock(false));
{
  const st = await page.evaluate(() => window.__mapDrive.state());
  check('cg01 conditions: roadLock OFF (07)', st.roadLock === false, `roadLock=${st.roadLock} camMode=${st.camMode}`);
}
await shot(path.join(shotsDir, 'cg01-launchline.png'));

async function launchRun(car, kind, idx) {
  const label = `cg01-${car.key}-${kind}${idx}`;
  await setCarAndVerify(car);
  await page.evaluate(async (ll) => { await window.__mapDrive.teleport(ll.lng, ll.lat, ll.heading); }, RIG_LAUNCH);
  await page.waitForTimeout(1200);
  const stL = await page.evaluate(() => window.__mapDrive.state());
  log(`STATE ${label}-launch carId=${stL.carId} lngLat=${stL.lngLat.lng.toFixed(7)},${stL.lngLat.lat.toFixed(7)} heading=${stL.headingDeg.toFixed(1)} speedMs=${stL.speedMs} onRoad=${stL.onRoad} roadLock=${stL.roadLock} elev=${stL.elevationAtCar} epoch=${stL.frame.epoch} traffic=${stL.trafficCount} odom=${stL.odomM}`);
  check(`${label}: stationary at launch`, stL.speedMs === 0 && stL.roadLock === false, `speedMs=${stL.speedMs} roadLock=${stL.roadLock}`);
  await cgReset();
  await page.waitForTimeout(150);
  await page.keyboard.down('w');
  const t0 = Date.now();
  let stopWhy = 'timeout-wall';
  while (Date.now() - t0 < 300000) {
    const s = await page.evaluate(() => ({ v: window.__mapDrive.state().speedMs, g: window.__cg ? window.__cg.gameT : 0 })).catch(() => null);
    if (!s) break;
    if (s.v >= 25) { stopWhy = 'reached-25'; break; }
    if (s.g > 10.5) { stopWhy = 'game-10s-elapsed'; break; }
    await page.waitForTimeout(400);
  }
  await page.keyboard.up('w');
  await releaseAll();
  const rec = await cgStopTrace();
  const cross = interpCrossing(rec, 25.0);
  const g0 = rec.length ? rec[0].g : 0;
  const launchTime = cross ? cross.g - g0 : null;
  const distAt25 = cross ? cross.odom - (rec[0]?.odom ?? 0) : null;
  const hdgMin = rec.length ? Math.min(...rec.map((r) => r.hdg)) : NaN;
  const hdgMax = rec.length ? Math.max(...rec.map((r) => r.hdg)) : NaN;
  log(`LAUNCH ${label} kind=${kind} car=${car.key} stop=${stopWhy} wallS=${Math.round((Date.now() - t0) / 1000)} launchTimeGameS=${launchTime === null ? 'null' : launchTime.toFixed(3)} distAt25m=${distAt25 === null ? 'null' : distAt25.toFixed(1)} elevAtCross=${cross ? cross.elev.toFixed(1) : 'null'} samples=${rec.length} hdgRange=${hdgMin.toFixed(1)}..${hdgMax.toFixed(1)} crossIdx=${cross ? cross.idx : -1}`);
  check(`${label}: trace reaches 25 m/s (protocol completion)`, cross !== null, `launchTime=${launchTime}`);
  return { car, kind, idx, launchTime, distAt25, rec, stL };
}
const launchResults = [];
for (const car of CARS) launchResults.push(await launchRun(car, 'warmup', 0));
const ROTATION = ['sedan', 'sport', 'super', 'super', 'sedan', 'sport', 'sport', 'super', 'sedan'];
let measuredIdx = 0;
for (const key of ROTATION) {
  const car = CARS.find((c) => c.key === key);
  measuredIdx++;
  launchResults.push(await launchRun(car, 'measured', measuredIdx));
}
await shot(path.join(shotsDir, 'cg01-after-launches.png'));

// ================= CG-02 off-road caps (Bois patch) =================
log('SECTION CG-02 off-road protocol (07 4.1): rolling start ~5 m/s at patch entry, full throttle 5 s game, cap=median final 1 s');
await page.goto(`${base}/?lat=${BOIS_ENTRY.lat}&lng=${BOIS_ENTRY.lng}&heading=${BOIS_ENTRY.heading}&quality=medium&hour=12`, { waitUntil: 'load', timeout: 120000 });
await waitReady('cg02-boot');
await page.evaluate(() => window.__mapDrive.setRoadLock(false));
{
  const st = await page.evaluate(() => window.__mapDrive.state());
  check('cg02 conditions: roadLock OFF (07)', st.roadLock === false, `roadLock=${st.roadLock}`);
}
await shot(path.join(shotsDir, 'cg02-entry.png'));

async function cg02Run(car, idx) {
  const label = `cg02-${car.key}-${idx}`;
  await setCarAndVerify(car);
  await page.evaluate(async (ll) => { await window.__mapDrive.teleport(ll.lng, ll.lat, ll.heading); }, BOIS_ENTRY);
  await page.waitForTimeout(1200);
  const st0 = await page.evaluate(() => window.__mapDrive.state());
  log(`STATE ${label}-start carId=${st0.carId} lngLat=${st0.lngLat.lng.toFixed(7)},${st0.lngLat.lat.toFixed(7)} heading=${st0.headingDeg.toFixed(1)} speedMs=${st0.speedMs} onRoad=${st0.onRoad} roadLock=${st0.roadLock} epoch=${st0.frame.epoch} traffic=${st0.trafficCount}`);
  await cgReset();
  // Entry leg: hold ~5 m/s (bang-bang W) until patchAlong >= 0.
  const t0 = Date.now();
  let tRef = null, vRef = null, stopWhy = 'timeout-wall';
  let zeroStreak = 0, prevOdom = null;
  await page.keyboard.down('w');
  while (Date.now() - t0 < 300000) {
    const st = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (!st) break;
    const ll = { lat: st.lngLat.lat, lng: st.lngLat.lng };
    const pa = projAlong(ll, PATCH_START, PATCH_END).along;
    if (tRef === null) {
      if (st.speedMs >= 5.4) await page.keyboard.up('w');
      else if (st.speedMs < 4.8) await page.keyboard.down('w');
      if (pa >= 0) {
        const g = await page.evaluate(() => window.__cg.gameT).catch(() => null);
        tRef = g; vRef = st.speedMs;
        await page.keyboard.down('w'); // full throttle from here, held
        log(`CG02REF ${label} patchAlong=${pa.toFixed(1)}m gameT=${tRef?.toFixed(2)} speedAtRef=${vRef?.toFixed(2)} onRoad=${st.onRoad}`);
      }
    } else {
      // Pursuit steering to patch end (ruling-3 line), W held full.
      const err = angErr(bearingDeg(ll, PATCH_END), st.headingDeg);
      await page.keyboard.up('a'); await page.keyboard.up('d');
      if (err > 5) await page.keyboard.down('d');
      else if (err < -5) await page.keyboard.down('a');
      const g = await page.evaluate(() => window.__cg.gameT).catch(() => null);
      if (g !== null && g >= tRef + 5) { stopWhy = 'window-complete'; break; }
    }
    // Wedge abort (entry leg or window)
    if (prevOdom !== null && Math.abs(st.odomM - prevOdom) < 0.05 && st.kmh === 0) zeroStreak++; else zeroStreak = 0;
    prevOdom = st.odomM;
    if (zeroStreak > 10) { stopWhy = `wedge (odom=${st.odomM})`; log(`STOP ${label} ${stopWhy}`); break; }
    await page.waitForTimeout(300);
  }
  await releaseAll();
  const rec = await cgStopTrace();
  let capMedian = null, capN = 0;
  if (tRef !== null) {
    const win = rec.filter((r) => r.g >= tRef + 4 && r.g <= tRef + 5);
    capN = win.length;
    if (win.length) capMedian = median(win.map((r) => r.v));
  }
  log(`CG02RESULT ${label} car=${car.key} idx=${idx} stop=${stopWhy} wallS=${Math.round((Date.now() - t0) / 1000)} tRef=${tRef === null ? 'null' : tRef.toFixed(2)} vRef=${vRef === null ? 'null' : vRef.toFixed(2)} capMedianFinal1s=${capMedian === null ? 'null' : capMedian.toFixed(3)} capSamples=${capN} traceSamples=${rec.length}`);
  check(`${label}: cap window measured (final-1s samples present)`, capMedian !== null && capN >= 5, `cap=${capMedian} n=${capN}`);
  await shot(path.join(shotsDir, `${label}-end.png`));
  return { car, idx, tRef, vRef, capMedian, rec };
}
const cg02Results = [];
for (const car of CARS) {
  for (let i = 1; i <= 3; i++) cg02Results.push(await cg02Run(car, i));
}

await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
// Raw traces are large; write them alongside the log for the analyse script.
fs.writeFileSync(logPath + '.traces.json', JSON.stringify({
  launches: launchResults.map((r) => ({ car: r.car.key, kind: r.kind, idx: r.idx, launchTime: r.launchTime, rec: r.rec })),
  cg02: cg02Results.map((r) => ({ car: r.car.key, idx: r.idx, tRef: r.tRef, vRef: r.vRef, capMedian: r.capMedian, rec: r.rec })),
}) + '\n');
log(`TRACES written to ${logPath}.traces.json`);
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nCG PROTOCOL RUNS COMPLETE');
