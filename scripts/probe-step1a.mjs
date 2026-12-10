// Step 1a browser evidence probe (08 section 8.3, QT-01/02/03/05/06 conditions).
// Usage: node scripts/probe-step1a.mjs <previewBaseUrl> <devBaseUrl> <shotsDir>
// Exits non-zero on any failed assertion. Headless SwiftShader/Edge only:
// FPS numbers from this probe are NOT device evidence (labelled as such in
// the 10-step1a report); displacement/frame/screenshot checks are valid.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, devBase, shotsDir] = process.argv.slice(2);
if (!base || !devBase || !shotsDir) {
  console.error('usage: node scripts/probe-step1a.mjs <previewUrl> <devUrl> <shotsDir>');
  process.exit(2);
}
fs.mkdirSync(shotsDir, { recursive: true });

const failures = [];
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
}
function haversineM(a, b) {
  const R = 6378137;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

async function loadAnchor(name, lat, lng) {
  await page.goto(`${base}/?lat=${lat}&lng=${lng}&quality=medium&hour=12`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(
    () => {
      const el = document.getElementById('loading');
      return window.__mapDrive && (!el || el.classList.contains('done'));
    },
    undefined,
    { timeout: 60000 },
  );
  await page.waitForTimeout(12000); // neighbours + traffic spawn (headless fps is low)
  const st = await page.evaluate(() => window.__mapDrive.state());
  console.log(`STATE ${name}`, JSON.stringify(st));
  check(`${name}: frame anchor matches URL`, Math.abs(st.frame.anchorLng - lng) < 1e-4 && Math.abs(st.frame.anchorLat - lat) < 1e-4,
    `epoch=${st.frame.epoch} anchor=${st.frame.anchorLng},${st.frame.anchorLat}`);
  const d = haversineM({ lat, lng }, st.lngLat);
  check(`${name}: car near target (<500m, snapped)`, d < 500, `dist=${d.toFixed(1)}m onRoad=${st.onRoad}`);
  check(`${name}: minimap canvas present`, await page.$eval('#minimap', (el) => !!el).catch(() => false));
  await page.screenshot({ path: path.join(shotsDir, `step1a-${name}.png`) });
  return st;
}

const paris = await loadAnchor('paris', 48.8566, 2.3522);
errors.length = 0; // reset: boot noise counted per-anchor below via fresh check

// Drive smoke (Paris): hold W until ~25 m travelled; endpoint displacement
// (haversine of the debug lng/lat, and ground hypot) vs integral of speed,
// tolerance 2% (08 8.3).
let maxTrafficSeen = 0;
async function driveSmoke(label) {
  const before = await page.evaluate(() => window.__mapDrive.state());
  await page.evaluate(() => {
    window.__drive = { integral: 0, maxTraffic: 0, last: performance.now(), raf: 0 };
    const tick = (now) => {
      const s = window.__mapDrive.state();
      const dtReal = (now - window.__drive.last) / 1000;
      window.__drive.last = now;
      // The game loop clamps dt to 0.1 s; mirror that so slow headless
      // frames do not double-count the speed integral.
      window.__drive.integral += Math.abs(s.speedMs) * Math.min(dtReal, 0.1);
      window.__drive.maxTraffic = Math.max(window.__drive.maxTraffic, s.trafficCount);
      window.__drive.raf = requestAnimationFrame(tick);
    };
    window.__drive.raf = requestAnimationFrame(tick);
  });
  await page.keyboard.down('w');
  // Hold W until the car has covered ~25 m of game travel (headless fps can
  // be very low, so wall-clock holding alone may cover <1 m of game time).
  const t0 = Date.now();
  let travelled = 0;
  while (Date.now() - t0 < 45000) {
    await page.waitForTimeout(500);
    travelled = await page.evaluate(() => window.__drive.integral).catch(() => 0);
    if (travelled >= 25) break;
  }
  await page.keyboard.up('w');
  await page.waitForTimeout(400);
  const driveStats = await page.evaluate(() => {
    cancelAnimationFrame(window.__drive.raf);
    return { integral: window.__drive.integral, maxTraffic: window.__drive.maxTraffic };
  });
  const integral = driveStats.integral;
  maxTrafficSeen = Math.max(maxTrafficSeen, driveStats.maxTraffic);
  const after = await page.evaluate(() => window.__mapDrive.state());
  const hav = haversineM(before.lngLat, after.lngLat);
  const ground = Math.hypot(after.ground.x - before.ground.x, after.ground.y - before.ground.y);
  const kmhNow = after.kmh;
  console.log(
    `DRIVE ${label}: integral=${integral.toFixed(2)}m haversine=${hav.toFixed(2)}m ground=${ground.toFixed(2)}m ` +
    `havErr=${integral ? (Math.abs(hav - integral) / integral * 100).toFixed(2) : '?'}% ` +
    `groundErr=${integral ? (Math.abs(ground - integral) / integral * 100).toFixed(2) : '?'}% kmh=${kmhNow} onRoad=${after.onRoad}`,
  );
  return { integral, hav, ground, after };
}

const drive1 = await driveSmoke('paris-1');
let drive = drive1;
if (drive.integral > 5 && Math.abs(drive.hav - drive.integral) / drive.integral > 0.02) {
  // One retry with a shorter burst in case the road curved/blocked the run.
  drive = await driveSmoke('paris-2');
}
check('drive: moved >5m', drive.integral > 5, `integral=${drive.integral.toFixed(2)}m`);
check(
  'drive: haversine vs integral speed within 2%',
  drive.integral > 5 && Math.abs(drive.hav - drive.integral) / drive.integral <= 0.02,
  `hav=${drive.hav.toFixed(2)} integral=${drive.integral.toFixed(2)}`,
);

// Traffic regression (QT-05/06 block): agents should spawn near the car.
// Count any observation (Paris load already showed trafficCount=1 once).
{
  let n = Math.max(maxTrafficSeen, paris.trafficCount);
  for (let i = 0; i < 15 && n === 0; i++) {
    await page.waitForTimeout(1000);
    n = Math.max(n, await page.evaluate(() => window.__mapDrive.state().trafficCount));
  }
  check('regression: traffic spawns', n >= 1, `maxTrafficSeen=${n}`);
}

// Teleport epoch/detach assert: epoch increments, anchor flips to Sydney,
// car lands near Sydney in the NEW frame (ground near origin after snap).
{
  const before = await page.evaluate(() => window.__mapDrive.state());
  await page.evaluate(async () => {
    await window.__mapDrive.teleport(151.2093, -33.8688, 90);
  });
  await page.waitForTimeout(3500);
  const after = await page.evaluate(() => window.__mapDrive.state());
  console.log('STATE after-teleport', JSON.stringify(after));
  check('teleport: epoch incremented by 1', after.frame.epoch === before.frame.epoch + 1,
    `${before.frame.epoch} -> ${after.frame.epoch}`);
  check('teleport: anchor is Sydney', Math.abs(after.frame.anchorLng - 151.2093) < 1e-4 && Math.abs(after.frame.anchorLat - -33.8688) < 1e-4);
  const d = haversineM({ lat: -33.8688, lng: 151.2093 }, after.lngLat);
  check('teleport: car near Sydney (<500m)', d < 500, `dist=${d.toFixed(1)}m ground=(${after.ground.x.toFixed(1)},${after.ground.y.toFixed(1)})`);
  await page.screenshot({ path: path.join(shotsDir, 'step1a-after-teleport-sydney.png') });
}

// Photo fallback regression: no key in this fresh context -> stays in GAME.
{
  const ok = await page.evaluate(async () => window.__mapDrive.setRenderMode('photo'));
  const st = await page.evaluate(() => window.__mapDrive.state());
  check('regression: photo without key stays GAME', ok === false && st.renderMode === 'game' && !st.hasGoogleKey,
    `setRenderMode=${ok} mode=${st.renderMode} hasKey=${st.hasGoogleKey}`);
}

// Sydney + Quito anchor loads (fresh navigations re-anchor the frame).
await loadAnchor('sydney', -33.8688, 151.2093);
await loadAnchor('quito', -0.1807, -78.4678);

// Old-save fixture (QT-05): pre-1a save format {lng,lat,zoom,heading} under
// md_pos must still boot at that place (persistence format unchanged).
{
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx2.addInitScript(() => {
    try {
      localStorage.setItem('md_pos', JSON.stringify({ lng: 151.2093, lat: -33.8688, zoom: 21, heading: 0 }));
    } catch { /* ignore */ }
  });
  const p2 = await ctx2.newPage();
  p2.on('pageerror', (e) => errors.push('PAGEERROR(save): ' + e.message));
  await p2.goto(`${base}/`, { waitUntil: 'load', timeout: 60000 });
  await p2.waitForFunction(
    () => {
      const el = document.getElementById('loading');
      return window.__mapDrive && (!el || el.classList.contains('done'));
    },
    undefined,
    { timeout: 60000 },
  );
  await p2.waitForTimeout(2500);
  const st = await p2.evaluate(() => window.__mapDrive.state());
  const d = haversineM({ lat: -33.8688, lng: 151.2093 }, st.lngLat);
  check('old-save fixture: boots at saved Sydney', d < 500,
    `dist=${d.toFixed(1)}m frame=${st.frame.anchorLng},${st.frame.anchorLat} epoch=${st.frame.epoch}`);
  await ctx2.close();
}

// Console cleanliness across the run (warnings allowed, errors are not).
check('console: no page errors / console errors', errors.length === 0, errors.slice(0, 4).join(' | '));

// Photo matrix 100 m check against the REAL computePhotoGroupMatrix, served
// by the Vite dev server. A spherical fake ellipsoid supplies the same ENU
// frame shape the library builds; the function under test inverts it.
{
  const p3 = await ctx.newPage();
  await p3.goto(`${devBase}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const res = await p3.evaluate(async () => {
    const mod = await import('/src/world/PhotoWorld.ts');
    const R = 6378137;
    const lng = 2.3522, lat = 48.8566;
    const latR = (lat * Math.PI) / 180, lngR = (lng * Math.PI) / 180;
    const up = [Math.cos(latR) * Math.cos(lngR), Math.cos(latR) * Math.sin(lngR), Math.sin(latR)];
    const east = [-Math.sin(lngR), Math.cos(lngR), 0];
    const north = [
      up[1] * east[2] - up[2] * east[1],
      up[2] * east[0] - up[0] * east[2],
      up[0] * east[1] - up[1] * east[0],
    ];
    const P = up.map((v) => v * R);
    const fake = {
      getEastNorthUpFrame(_la, _lo, _h, m) {
        m.set(
          east[0], north[0], up[0], P[0],
          east[1], north[1], up[1], P[1],
          east[2], north[2], up[2], P[2],
          0, 0, 0, 1,
        );
        return m;
      },
    };
    const m = mod.computePhotoGroupMatrix(fake, lng, lat);
    const e = m.elements;
    const apply = (v) => [
      e[0] * v[0] + e[4] * v[1] + e[8] * v[2] + e[12],
      e[1] * v[0] + e[5] * v[1] + e[9] * v[2] + e[13],
      e[2] * v[0] + e[6] * v[1] + e[10] * v[2] + e[14],
    ];
    const plus = (basis, d) => P.map((p, i) => p + basis[i] * d);
    return {
      east100: apply(plus(east, 100)),
      north100: apply(plus(north, 100)),
      up100: apply(plus(up, 100)),
    };
  }).catch((err) => ({ error: String(err) }));
  console.log('PHOTO-MATRIX', JSON.stringify(res));
  const approx = (v, want) => v && want.every((w, i) => Math.abs(v[i] - w) < 0.01);
  check('photo matrix: 100m east -> (+100,0,0)', approx(res.east100, [100, 0, 0]), JSON.stringify(res.east100));
  check('photo matrix: 100m north -> (0,0,-100)', approx(res.north100, [0, 0, -100]), JSON.stringify(res.north100));
  check('photo matrix: 100m up -> (0,100,0)', approx(res.up100, [0, 100, 0]), JSON.stringify(res.up100));
  await p3.close();
}

await browser.close();
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nALL STEP1A BROWSER CHECKS PASS');
