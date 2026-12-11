// Mini drive at the Paris step1b anchor (W only, like probe-step1b) after
// the snap-outside-building change: does the car move, and how far?
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const [base, shotsDir, logPath] = process.argv.slice(2);
fs.mkdirSync(shotsDir, { recursive: true });
fs.mkdirSync(logPath.split('/').slice(0, -1).join('/'), { recursive: true });
const lines = [];
function log(s) { console.log(s); lines.push(s); }
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
await page.goto(`${base}/?lat=48.8566&lng=2.3522&quality=medium&hour=12`, { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => { const el = document.getElementById('loading'); return window.__mapDrive && (!el || el.classList.contains('done')); }, undefined, { timeout: 180000 });
try {
  await page.waitForFunction(() => { const s = window.__mapDrive?.state(); return Boolean(s && s.stream && s.stream.ready >= Math.floor(s.stream.desired * 0.8)); }, undefined, { timeout: 180000 });
} catch { /* logged */ }
const st0 = await page.evaluate(() => window.__mapDrive.state());
log(`BOOT ${JSON.stringify(st0)}`);
await page.screenshot({ path: `${shotsDir}/f1-parismini-start.png`, timeout: 90000 });
await page.keyboard.down('w');
const t0 = Date.now();
let last = st0;
while (Date.now() - t0 < 150000) {
  await page.waitForTimeout(2000);
  const st = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
  if (!st) break;
  last = st;
  log(`SAMPLE t=${Math.round((Date.now() - t0) / 1000)}s odomD=${(st.odomM - st0.odomM).toFixed(1)} kmh=${st.kmh} onRoad=${st.onRoad} heading=${st.headingDeg.toFixed(1)} lngLat=${st.lngLat.lng.toFixed(7)},${st.lngLat.lat.toFixed(7)}`);
  if (st.odomM - st0.odomM >= 100) break;
}
await page.keyboard.up('w');
await page.screenshot({ path: `${shotsDir}/f1-parismini-end.png`, timeout: 90000 }).catch(() => {});
log(`END odomDelta=${(last.odomM - st0.odomM).toFixed(1)}m`);
await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
console.log('MINI DONE');
