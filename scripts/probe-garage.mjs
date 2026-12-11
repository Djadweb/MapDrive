// Garage + unlock check for Route A per-car handling (07 §4.1, handoff 31).
// New evidence probe — probe-cg.mjs / probe-cg-analyze.mjs stay UNCHANGED.
// Verifies: (1) garage handling words come from CarDef stats (top speed
// derived from the multiplier, grip = steering-feel text);
// (2) locked cars (trips < unlockTrips) cannot be selected from the
// garage and show their unlock condition; (3) with md_trips preset the
// gate opens; (4) the debug-bridge setCar (test harness surface, not
// player UI) switches car + handling profile regardless of lock —
// flagged for QA: the frozen CG probes depend on this surface.
// Usage: node scripts/probe-garage.mjs <baseUrl> <shotsDir> <logPath>
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, shotsDir, logPath] = process.argv.slice(2);
if (!base || !shotsDir || !logPath) {
  console.error('usage: node scripts/probe-garage.mjs <baseUrl> <shotsDir> <logPath>');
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
  const st = await page.evaluate(() => window.__mapDrive.state());
  log(`STATE ${label} carId=${st.carId} trips=${st.trips} carUnlocked=${st.carUnlocked} handling=${JSON.stringify(st.handling)}`);
  return st;
}
async function cardTexts() {
  return page.evaluate(() => [...document.querySelectorAll('.car-card')].map((el) => ({
    cls: el.className, text: el.textContent.replace(/\s+/g, ' ').trim(),
  })));
}

// --- Phase 1: fresh profile, trips=0 — Sport/Supercar locked in garage
await page.goto(`${base}/?lat=35.6745373&lng=139.7299526&heading=256&car=executive-sedan&quality=medium&hour=12&garage=1`, { waitUntil: 'load', timeout: 120000 });
let st = await waitReady('garage-boot-trips0');
check('trips starts 0 (no trip loop in build)', st.trips === 0, `trips=${st.trips}`);
check('sedan unlocked at 0 trips', st.carUnlocked === true);
check('sedan handling top 55 (mult 1.00)', st.handling?.topSpeedMps === 55, JSON.stringify(st.handling));
await page.waitForTimeout(800);
let cards = await cardTexts();
for (const c of cards) log(`CARD ${c.cls} :: ${c.text}`);
check('3 garage cards', cards.length === 3, `n=${cards.length}`);
check('sedan card: 198 km/h + gentle + calm grip', /198 km\/h/.test(cards[0]?.text ?? '') && /Gentle and comfortable/.test(cards[0]?.text ?? '') && /Calm, forgiving at speed/.test(cards[0]?.text ?? ''), cards[0]?.text);
check('sport card: 218 km/h (55x1.10) + quicker + lock text 3 trips', /218 km\/h/.test(cards[1]?.text ?? '') && /Quicker off the line/.test(cards[1]?.text ?? '') && /Locked/.test(cards[1]?.text ?? '') && /complete 3 trips/.test(cards[1]?.text ?? ''), cards[1]?.text);
check('supercar card: 246 km/h (55x1.24) + fastest + lock text 10 trips', /246 km\/h/.test(cards[2]?.text ?? '') && /Fastest off the line/.test(cards[2]?.text ?? '') && /Locked/.test(cards[2]?.text ?? '') && /complete 10 trips/.test(cards[2]?.text ?? ''), cards[2]?.text);
check('sport+super cards have locked class', /\blocked\b/.test(cards[1]?.cls ?? '') && /\blocked\b/.test(cards[2]?.cls ?? ''));
await shot(path.join(shotsDir, 'garage-locked.png'));

// Clicking a locked card must NOT change the car (07: locked cannot be selected)
await page.click('.car-card.locked >> nth=0');
await page.waitForTimeout(600);
st = await page.evaluate(() => window.__mapDrive.state());
check('click locked sport: car unchanged', st.carId === 'executive-sedan', `carId=${st.carId}`);
await page.click('.car-card.locked >> nth=1');
await page.waitForTimeout(600);
st = await page.evaluate(() => window.__mapDrive.state());
check('click locked supercar: car unchanged', st.carId === 'executive-sedan', `carId=${st.carId}`);

// --- Phase 2: debug bridge setCar bypasses the lock (test-harness surface)
await page.evaluate(() => window.__mapDrive.setCar('sport-sedan'));
await page.waitForTimeout(1500);
st = await page.evaluate(() => window.__mapDrive.state());
check('debug setCar sport: carId + handling applied', st.carId === 'sport-sedan' && Math.abs((st.handling?.topSpeedMps ?? -1) - 60.5) < 1e-6 && st.handling?.accelMult === 1.15, `carId=${st.carId} handling=${JSON.stringify(st.handling)}`);
await page.evaluate(() => window.__mapDrive.setCar('executive-sedan'));
await page.waitForTimeout(1500);

// --- Phase 3: trips preset opens the gate (mechanism check; no trip
// earning exists in the build, so this writes md_trips directly).
// Preset via addInitScript: a plain evaluate-set is clobbered by the old
// page's beforeunload persist() (writes its in-memory trips=0) during
// the goto reload — attempt 1 of this probe showed exactly that.
await ctx.addInitScript(() => { try { localStorage.setItem('md_trips', '3'); } catch { /* storage unavailable */ } });
await page.goto(`${base}/?lat=35.6745373&lng=139.7299526&heading=256&car=executive-sedan&quality=medium&hour=12&garage=1`, { waitUntil: 'load', timeout: 120000 });
st = await waitReady('garage-trips3');
check('trips=3 read at boot', st.trips === 3, `trips=${st.trips}`);
await page.waitForTimeout(800);
cards = await cardTexts();
for (const c of cards) log(`CARD3 ${c.cls} :: ${c.text}`);
check('sport unlocked at 3 trips (no locked class / lock text)', !/\blocked\b/.test(cards[1]?.cls ?? '') && !/Locked/.test(cards[1]?.text ?? ''), cards[1]?.text);
check('supercar still locked at 3 trips', /\blocked\b/.test(cards[2]?.cls ?? '') && /complete 10 trips/.test(cards[2]?.text ?? ''), cards[2]?.text);
await shot(path.join(shotsDir, 'garage-trips3.png'));
await page.click('.car-card >> nth=1'); // Sport Sedan card
await page.waitForTimeout(2500);
st = await page.evaluate(() => window.__mapDrive.state());
check('click unlocked sport: car switched + handling', st.carId === 'sport-sedan' && Math.abs((st.handling?.topSpeedMps ?? -1) - 60.5) < 1e-6, `carId=${st.carId} handling=${JSON.stringify(st.handling)}`);
await page.evaluate(() => localStorage.setItem('md_trips', '0'));

await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nGARAGE CHECK COMPLETE');
