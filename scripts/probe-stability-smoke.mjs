// Boot/camera/road-lock/search/preset smoke for handoff 52.
// Usage: node scripts/probe-stability-smoke.mjs <baseUrl> <outLogPath> <shotsDir>
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, logPath, shotsDir] = process.argv.slice(2);
if (!base || !logPath || !shotsDir) { console.error('usage: node scripts/probe-stability-smoke.mjs <baseUrl> <outLogPath> <shotsDir>'); process.exit(2); }
fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.mkdirSync(shotsDir, { recursive: true });
const lines = [];
const failures = [];
const log = (s) => { console.log(s); lines.push(s); };
function check(name, cond, detail = '') { log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`); if (!cond) failures.push(name); }
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: false, args: ['--no-first-run', '--disable-extensions', '--window-position=0,0', '--window-size=1000,700'] });
const context = await browser.newContext({ viewport: { width: 960, height: 540 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
const state = () => page.evaluate(() => window.__mapDrive.state());
async function waitReady() {
  await page.waitForFunction(() => {
    const s = window.__mapDrive?.state();
    return Boolean(s && s.bootSnapped && s.carVisualY !== null && s.stream.desired > 0 && s.stream.ready + s.stream.failed.length >= s.stream.desired);
  }, null, { timeout: 240000 });
  await page.waitForTimeout(1200);
}
async function waitTravel(lat, lng) {
  await page.waitForFunction(({ lat, lng }) => {
    const s = window.__mapDrive?.state();
    return Boolean(s && s.bootSnapped && s.carVisualY !== null && Math.abs(s.lngLat.lat - lat) < 0.03 && Math.abs(s.lngLat.lng - lng) < 0.03 && s.stream.desired > 0 && s.stream.ready + s.stream.failed.length >= s.stream.desired);
  }, { lat, lng }, { timeout: 240000 });
  await page.waitForTimeout(1200);
}
await page.goto(`${base}/?quality=medium&hour=12`, { waitUntil: 'domcontentloaded', timeout: 120000 });
await waitReady();
const boot = await state();
check('SMOKE boot seats clear on a road', boot.bootSnapped && boot.bootClear && boot.onRoad && Math.abs(boot.carY - boot.roadHitY) <= 0.2,
  `carY=${boot.carY} roadHitY=${boot.roadHitY} layers=${boot.roadLayers} spread=${boot.roadSpreadY}`);
await page.screenshot({ path: path.join(shotsDir, 'boot.png') });
const modes = [];
for (let i = 0; i < 3; i++) {
  await page.keyboard.press('c');
  await page.waitForTimeout(250);
  const s = await state();
  modes.push(s.camMode);
  check(`SMOKE camera mode ${i + 1} responds`, Number.isFinite(s.camY), `mode=${s.camMode} camY=${s.camY}`);
  await page.screenshot({ path: path.join(shotsDir, `camera-${s.camMode}.png`) });
}
check('SMOKE camera cycle covers distinct modes', new Set(modes).size === 3, modes.join(','));
await page.keyboard.press('c');
await page.click('#btnRoadLock');
let s = await state();
check('SMOKE road lock toggles on', s.roadLock === true, `roadLock=${s.roadLock}`);
await page.click('#btnRoadLock');
s = await state();
check('SMOKE road lock toggles off', s.roadLock === false, `roadLock=${s.roadLock}`);

await page.fill('#searchInput', 'Algiers');
await page.waitForFunction(() => document.querySelectorAll('#searchResults li').length > 0, null, { timeout: 45000 });
await page.locator('#searchResults li').first().click();
await waitTravel(36.7538, 3.0588);
s = await state();
check('SMOKE player search travel seats in Algiers', s.onRoad && Math.abs(s.carY - s.roadHitY) <= 0.25,
  `lat=${s.lngLat.lat} lng=${s.lngLat.lng} carY=${s.carY} roadHitY=${s.roadHitY} layers=${s.roadLayers} spread=${s.roadSpreadY}`);
await page.screenshot({ path: path.join(shotsDir, 'search-algiers.png') });

await page.getByRole('button', { name: 'Drive to 🇯🇵 Tokyo' }).click();
await waitTravel(35.6762, 139.6503);
s = await state();
check('SMOKE preset travel seats in Tokyo', s.onRoad && Math.abs(s.carY - s.roadHitY) <= 0.25,
  `lat=${s.lngLat.lat} lng=${s.lngLat.lng} carY=${s.carY} roadHitY=${s.roadHitY} layers=${s.roadLayers} spread=${s.roadSpreadY}`);
await page.screenshot({ path: path.join(shotsDir, 'preset-tokyo.png') });
check('SMOKE no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) { console.error(`${failures.length} FAILURES: ${failures.join('; ')}`); process.exit(1); }
console.log('ALL STABILITY SMOKE CHECKS PASS');
