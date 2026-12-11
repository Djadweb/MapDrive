// Step 1b evidence probe (08 sections 8.3-8.5 + QA judgement 15 P2 hygiene).
// Usage: node scripts/probe-step1b.mjs <baseUrl> <shotsDir> <logPath>
// Exits non-zero on any failed assertion (QT-02). First-attempt drive pass
// required (substep odometer, no discard-retry). Per-anchor error counting
// (no mid-run clearing). Logs are saved to <logPath> for the evidence pack.
// Conditions: headless Edge/SwiftShader only — fps numbers are NOT evidence.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, shotsDir, logPath] = process.argv.slice(2);
if (!base || !shotsDir || !logPath) {
  console.error('usage: node scripts/probe-step1b.mjs <baseUrl> <shotsDir> <logPath>');
  process.exit(2);
}
fs.mkdirSync(shotsDir, { recursive: true });
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const logLines = [];
function log(s) {
  console.log(s);
  logLines.push(s);
}
const failures = [];
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
}
function haversineM(a, b) {
  const R = 6378137;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
let phaseErrors = [];
let phaseName = 'boot';
page.on('console', (m) => {
  if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) phaseErrors.push(`[${phaseName}] ${m.text()}`);
});
page.on('pageerror', (e) => phaseErrors.push(`[${phaseName}] PAGEERROR: ${e.message}`));
const errorCounts = {};
function snapshotErrors(label) {
  errorCounts[label] = phaseErrors.length;
  log(`ERRORS ${label}: ${phaseErrors.length} ${phaseErrors.slice(0, 3).join(' | ')}`);
  phaseErrors = [];
}

// Longtask spot-check counter (reported, not asserted: SwiftShader frame
// cost is not streaming-attributable evidence — see report 16).
await page.addInitScript(() => {
  window.__longtasks = 0;
  try {
    const po = new PerformanceObserver((list) => { window.__longtasks += list.getEntries().length; });
    po.observe({ entryTypes: ['longtask'] });
  } catch { /* unsupported */ }
});

async function shot(p, file) {
  try {
    await p.screenshot({ path: file, timeout: 90000 });
  } catch {
    log(`WARN screenshot timed out once, retrying ${file}`);
    try { await p.screenshot({ path: file, timeout: 90000 }); } catch (e) { log(`WARN screenshot failed ${file}: ${String(e.message ?? e)}`); }
  }
}

async function loadAnchor(name, lat, lng, heading) {
  phaseName = name;
  const headingParam = heading !== undefined ? `&heading=${heading}` : '';
  await page.goto(`${base}/?lat=${lat}&lng=${lng}${headingParam}&quality=medium&hour=12`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(
    () => {
      const el = document.getElementById('loading');
      return window.__mapDrive && (!el || el.classList.contains('done'));
    },
    undefined,
    { timeout: 90000 },
  );
  await page.waitForTimeout(10000);
  // Wait until the worker queue drains to >=80% ready (serial build queue at
  // headless fps takes >10 s wall-clock for a full 34-cell ring).
  try {
    await page.waitForFunction(
      () => {
        const s = window.__mapDrive?.state();
        return Boolean(s && s.stream && s.stream.ready >= Math.floor(s.stream.desired * 0.8));
      },
      undefined,
      { timeout: 120000 },
    );
  } catch { /* assert below reports the actual numbers */ }
  const st = await page.evaluate(() => window.__mapDrive.state());
  log(`STATE ${name} ${JSON.stringify(st)}`);
  check(`${name}: frame anchor matches URL`, Math.abs(st.frame.anchorLng - lng) < 1e-4 && Math.abs(st.frame.anchorLat - lat) < 1e-4,
    `epoch=${st.frame.epoch}`);
  const d = haversineM({ lat, lng }, st.lngLat);
  check(`${name}: snap distance <100m (tight band)`, d < 100, `exact=${d.toFixed(1)}m onRoad=${st.onRoad}`);
  check(`${name}: stream failed empty`, Array.isArray(st.stream.failed) && st.stream.failed.length === 0,
    JSON.stringify(st.stream));
  check(`${name}: stream ready >= desired*0.8`, st.stream.ready >= Math.floor(st.stream.desired * 0.8),
    `ready=${st.stream.ready}/${st.stream.desired}`);
  check(`${name}: worker available`, st.stream.worker.available === true, JSON.stringify(st.stream.worker));
  check(`${name}: tile cache <= cap+pins`, st.stream.tileCacheBytes <= 34 * 1024 * 1024, `${st.stream.tileCacheBytes}B`);
  check(`${name}: dem cache <= cap+pins`, st.stream.demCacheBytes <= 13.5 * 1024 * 1024, `${st.stream.demCacheBytes}B`);
  check(`${name}: HUD speed DOM numeric`, await page.$eval('#speedValue', (el) => /^\d+$/.test(el.textContent ?? '')).catch(() => false));
  check(`${name}: minimap canvas present`, await page.$eval('#minimap', (el) => !!el).catch(() => false));
  await shot(page, path.join(shotsDir, `step1b-${name}.png`));
  snapshotErrors(name);
  return st;
}

phaseName = 'paris-boot';
const paris = await loadAnchor('paris', 48.8566, 2.3522);

// Drive smoke: FIRST attempt only, substep odometer (QA P2a). Hold W until
// odometer advances >=100 m or 240 s wall-clock (headless game time is slow).
// F1 follow-up route change (report 21): the drive boots at the Foch south
// carriageway straight (probe-f1 P1 route: 48.8714858,2.2782315 heading
// 80.5) instead of continuing from the Paris anchor snap. Reason, measured
// in probe-f1-parisdiag: the Paris snap lands inside a mapped building at
// the endpoint of a 23 m service segment; past the eject point an infill
// house face sits ~3.6 m ahead and road tolerance ends ~5 m ahead, so no
// straight 100 m route exists from that spawn now that collision works
// (pre-F1 it ghosted through). Paris boot/anchor checks above are
// unchanged; all drive asserts below are unchanged. Roadlock stays at the
// session default (ON); roadlock ON/OFF behaviour is covered by probe-f1
// P2/P3. QT-06 blur/hidden blocks below run on the Foch page.
phaseName = 'paris-drive';
{
  await loadAnchor('foch-drive', 48.8714858, 2.2782315, 80.5);
  phaseName = 'paris-drive';
  const before = await page.evaluate(() => window.__mapDrive.state());
  let maxTrafficDuringDrive = before.trafficCount;
  await page.keyboard.down('w');
  const t0 = Date.now();
  let travelled = 0;
  while (Date.now() - t0 < 240000) {
    await page.waitForTimeout(1000);
    const s = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (!s) break;
    maxTrafficDuringDrive = Math.max(maxTrafficDuringDrive, s.trafficCount);
    travelled = s.odomM - before.odomM;
    if (travelled >= 100) break;
  }
  await page.keyboard.up('w');
  await page.waitForTimeout(500);
  const after = await page.evaluate(() => window.__mapDrive.state());
  travelled = after.odomM - before.odomM;
  const hav = haversineM(before.lngLat, after.lngLat);
  const ground = Math.hypot(after.ground.x - before.ground.x, after.ground.y - before.ground.y);
  const havErr = travelled > 0 ? (Math.abs(hav - travelled) / travelled) * 100 : 999;
  const groundErr = travelled > 0 ? (Math.abs(ground - travelled) / travelled) * 100 : 999;
  log(`DRIVE attempt1: odomDelta=${travelled.toFixed(2)}m haversine=${hav.toFixed(2)}m (${havErr.toFixed(2)}%) ground=${ground.toFixed(2)}m (${groundErr.toFixed(2)}%) wallS=${((Date.now() - t0) / 1000).toFixed(0)} onRoad=${after.onRoad} streamFailed=${JSON.stringify(after.stream.failed)}`);
  check('drive: travelled >=100m (first attempt)', travelled >= 100, `odomDelta=${travelled.toFixed(2)}m`);
  check('drive: haversine vs odometer within 2% (first attempt)', travelled >= 100 && havErr <= 2, `err=${havErr.toFixed(2)}%`);
  check('drive: ground vs odometer within 2% (first attempt)', travelled >= 100 && groundErr <= 2, `err=${groundErr.toFixed(2)}%`);
  snapshotErrors('paris-drive');
  // Traffic floor raised (QA P2c): >=3 agents observed during load+drive window.
  let maxTraffic = Math.max(paris.trafficCount, maxTrafficDuringDrive);
  const t1 = Date.now();
  while (Date.now() - t1 < 90000 && maxTraffic < 3) {
    await page.waitForTimeout(2000);
    const s = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (s) maxTraffic = Math.max(maxTraffic, s.trafficCount);
  }
  check('regression: traffic floor >=3', maxTraffic >= 3, `maxTraffic=${maxTraffic}`);
  snapshotErrors('paris-traffic');
}

// QT-06: blur clears keys.
phaseName = 'qt06-blur';
{
  await page.keyboard.down('w');
  let s1 = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    s1 = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (s1 && s1.kmh >= 8) break;
    await page.waitForTimeout(1000);
  }
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.waitForTimeout(4000);
  const s2 = await page.evaluate(() => window.__mapDrive.state());
  await page.keyboard.up('w');
  check('QT-06 blur-clears-keys: decelerating after blur', !!s1 && s2.kmh < s1.kmh, `kmh ${s1?.kmh} -> ${s2.kmh} (key still held)`);
  snapshotErrors('qt06-blur');
}

// QT-06: hidden-tab pause (emulated visibility override, labelled as such).
phaseName = 'qt06-hidden';
{
  await page.keyboard.down('w');
  await page.waitForTimeout(3000);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(1000);
  const o1 = await page.evaluate(() => window.__mapDrive.state().odomM);
  await page.waitForTimeout(4000);
  const o2 = await page.evaluate(() => window.__mapDrive.state().odomM);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.keyboard.up('w');
  check('QT-06 hidden-tab pause (emulated): odometer frozen while hidden', Math.abs(o2 - o1) < 2, `delta=${(o2 - o1).toFixed(2)}m over 4s`);
  snapshotErrors('qt06-hidden');
}

// QT-06: geolocation-denied toast (stubbed geolocation error callback).
phaseName = 'qt06-geoloc';
{
  await page.evaluate(() => {
    navigator.geolocation.getCurrentPosition = (_ok, err) => err({ code: 1, message: 'denied' });
  });
  await page.click('#btnLocate');
  await page.waitForTimeout(800);
  const toast = await page.$eval('#toast', (el) => el.textContent ?? '');
  check('QT-06 geolocation-denied toast text', /permission denied/i.test(toast), `toast=${JSON.stringify(toast)}`);
  snapshotErrors('qt06-geoloc');
}

// Photo fallback + toast text (QA P3 wording: assert the actual text).
phaseName = 'photo-fallback';
{
  const ok = await page.evaluate(async () => window.__mapDrive.setRenderMode('photo'));
  const toast = await page.$eval('#toast', (el) => el.textContent ?? '');
  const st = await page.evaluate(() => window.__mapDrive.state());
  check('photo without key stays GAME + toast text', ok === false && st.renderMode === 'game' && /Google Maps API key/.test(toast),
    `ret=${ok} toast=${JSON.stringify(toast.slice(0, 80))}`);
  snapshotErrors('photo-fallback');
}

// Teleport epoch + stream recovery.
phaseName = 'teleport';
{
  const before = await page.evaluate(() => window.__mapDrive.state());
  await page.evaluate(async () => { await window.__mapDrive.teleport(151.2093, -33.8688, 90); });
  await page.waitForTimeout(12000);
  const after = await page.evaluate(() => window.__mapDrive.state());
  log(`STATE after-teleport ${JSON.stringify(after)}`);
  check('teleport: epoch incremented by 1', after.frame.epoch === before.frame.epoch + 1, `${before.frame.epoch} -> ${after.frame.epoch}`);
  const d = haversineM({ lat: -33.8688, lng: 151.2093 }, after.lngLat);
  check('teleport: snap <100m at Sydney', d < 100, `exact=${d.toFixed(1)}m`);
  check('teleport: stream failed empty after recovery', after.stream.failed.length === 0, JSON.stringify(after.stream.failed));
  await shot(page, path.join(shotsDir, 'step1b-after-teleport-sydney.png'));
  snapshotErrors('teleport');
}

await loadAnchor('sydney', -33.8688, 151.2093);
await loadAnchor('quito', -0.1807, -78.4678);

// QT-06: offline search message (Nominatim routed to abort in a fresh context).
phaseName = 'qt06-offline-search';
{
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  // searchPlaces tries Photon first, then Nominatim (search.ts) — block both.
  await ctx2.route('**photon.komoot.io**', (r) => r.abort());
  await ctx2.route('**nominatim.openstreetmap.org**', (r) => r.abort());
  const p2 = await ctx2.newPage();
  p2.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) phaseErrors.push(`[offline-search] ${m.text()}`); });
  p2.on('pageerror', (e) => phaseErrors.push(`[offline-search] PAGEERROR: ${e.message}`));
  await p2.goto(`${base}/?quality=medium&hour=12`, { waitUntil: 'load', timeout: 60000 });
  await p2.waitForFunction(() => window.__mapDrive, undefined, { timeout: 60000 });
  await p2.fill('#searchInput', 'Paris');
  try {
    await p2.waitForFunction(
      () => /unreachable/i.test(document.getElementById('searchStatus')?.textContent ?? ''),
      undefined,
      { timeout: 60000 },
    );
  } catch { /* assert below reports actual status */ }
  const status = await p2.$eval('#searchStatus', (el) => `${el.hidden ? 'hidden:' : ''}${el.textContent ?? ''}`).catch(() => '');
  check('QT-06 offline-search message', /unreachable/i.test(status), `searchStatus=${JSON.stringify(status)}`);
  snapshotErrors('qt06-offline-search');
  await ctx2.close();
}

// Old-save fixture (QT-05, kept from 1a) with console counting in its context.
phaseName = 'old-save';
{
  const ctx3 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx3.addInitScript(() => {
    try { localStorage.setItem('md_pos', JSON.stringify({ lng: 151.2093, lat: -33.8688, zoom: 21, heading: 0 })); } catch { /* ignore */ }
  });
  const p3 = await ctx3.newPage();
  p3.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) phaseErrors.push(`[old-save] ${m.text()}`); });
  p3.on('pageerror', (e) => phaseErrors.push(`[old-save] PAGEERROR: ${e.message}`));
  await p3.goto(`${base}/?hour=12`, { waitUntil: 'load', timeout: 60000 });
  await p3.waitForFunction(
    () => { const el = document.getElementById('loading'); return window.__mapDrive && (!el || el.classList.contains('done')); },
    undefined, { timeout: 90000 },
  );
  await p3.waitForTimeout(4000);
  const st = await p3.evaluate(() => window.__mapDrive.state());
  const d = haversineM({ lat: -33.8688, lng: 151.2093 }, st.lngLat);
  check('old-save fixture: boots at saved Sydney <100m', d < 100, `exact=${d.toFixed(1)}m epoch=${st.frame.epoch}`);
  snapshotErrors('old-save');
  await ctx3.close();
}

// Longtask spot count (reported only — SwiftShader attribution limits, QT-03).
{
  const n = await page.evaluate(() => window.__longtasks ?? -1).catch(() => -1);
  log(`LONGTASKS observed=${n} (headless SwiftShader; not attributed to streaming, not a budget claim)`);
}

// Short demo soak (labelled partial: wall-clock, emulation only).
phaseName = 'soak';
{
  await page.goto(`${base}/?lat=48.8566&lng=2.3522&quality=medium&hour=12&demo=1`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(
    () => { const el = document.getElementById('loading'); return window.__mapDrive && (!el || el.classList.contains('done')); },
    undefined, { timeout: 90000 },
  );
  const heap0 = await page.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize : null).catch(() => null);
  await page.waitForTimeout(60000);
  const st = await page.evaluate(() => window.__mapDrive.state());
  const heap1 = await page.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize : null).catch(() => null);
  log(`SOAK demo60s heap0=${heap0} heap1=${heap1} odomM=${st.odomM} streamReady=${st.stream.ready}/${st.stream.desired} failed=${JSON.stringify(st.stream.failed)}`);
  check('soak: demo driving, no stream failures', st.stream.failed.length === 0 && st.odomM > 0, `odom=${st.odomM}m`);
  snapshotErrors('soak');
}

const totalErrors = Object.values(errorCounts).reduce((a, b) => a + b, 0);
check('console/page errors across all phases', totalErrors === 0, JSON.stringify(errorCounts));

await browser.close();
fs.writeFileSync(logPath, logLines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nALL STEP1B BROWSER CHECKS PASS');
