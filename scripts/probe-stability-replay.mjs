// Exact Playtest baseline replay for handoff 52 (old/new controlled comparison).
// Usage: node scripts/probe-stability-replay.mjs <baseUrl> <outLogPath> <shotsDir> [all|route-name]
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, logPath, shotsDir, only = 'all'] = process.argv.slice(2);
if (!base || !logPath || !shotsDir) {
  console.error('usage: node scripts/probe-stability-replay.mjs <baseUrl> <outLogPath> <shotsDir> [all|route-name]');
  process.exit(2);
}
fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.mkdirSync(shotsDir, { recursive: true });
const lines = [];
const log = (s) => { console.log(s); lines.push(s); };
const scenarios = [
  { name: 'algiers', lat: 36.75380, lng: 3.05880, heading: 0, seconds: 29.4 },
  { name: 'algiers-stair-repeat2', lat: 36.7538518, lng: 3.0587186, heading: 0, seconds: 2.4 },
  { name: 'algiers-stair-retry', lat: 36.7538518, lng: 3.0587186, heading: 0, seconds: 14.1 },
  { name: 'dense-paris', lat: 48.8566, lng: 2.3522, heading: 0, seconds: 32.9 },
  { name: 'dense-paris-pop-retry', lat: 48.85748, lng: 2.35150, heading: 289.627, seconds: 9.1 },
  { name: 'rue-monge', lat: 48.8470, lng: 2.3505, heading: 0, seconds: 23.9 },
  { name: 'rue-monge-roadlock-retry', lat: 48.8470, lng: 2.3505, heading: 0, seconds: 30.8, roadLock: true },
];
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge,
  headless: false,
  args: ['--no-first-run', '--disable-extensions', '--window-position=0,0', '--window-size=1100,760'],
});
const context = await browser.newContext({ viewport: { width: 1024, height: 635 } });
const pageErrors = [];
for (const sc of scenarios) {
  if (only !== 'all' && only !== sc.name) continue;
  const page = await context.newPage();
  page.on('pageerror', (e) => pageErrors.push(`${sc.name}: ${String(e)}`));
  const gpu = await page.evaluate(() => {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2');
    const ext = gl?.getExtension('WEBGL_debug_renderer_info');
    return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null;
  });
  log(`HARNESS ${sc.name} headed Edge 1024x635 renderer=${gpu}`);
  await page.goto(`${base}/?demo=1&quality=medium&hour=12`, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.waitForFunction(() => {
    const s = window.__mapDrive?.state();
    return Boolean(s && s.bootSnapped && s.stream.desired > 0 && s.stream.ready + s.stream.failed.length >= s.stream.desired);
  }, null, { timeout: 240000 });
  await page.evaluate(async ({ lng, lat, heading, lock }) => {
    await window.__mapDrive.teleport(lng, lat, heading);
    window.__mapDrive.setRoadLock(lock);
  }, { lng: sc.lng, lat: sc.lat, heading: sc.heading, lock: Boolean(sc.roadLock) });
  const start = await page.evaluate(() => window.__mapDrive.state());
  log(`START ${sc.name} ${JSON.stringify({ carY: start.carVisualY, probeY: start.roadProbeY, hitY: start.roadHitY, layers: start.roadLayers, spread: start.roadSpreadY, camY: start.camY, stream: start.stream, roadLock: start.roadLock })}`);
  const rows = [];
  const t0 = Date.now();
  while (Date.now() - t0 < sc.seconds * 1000) {
    await page.waitForTimeout(100);
    const st = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (!st) break;
    const row = {
      t: Math.round((Date.now() - t0) / 100) / 10,
      lat: st.lngLat.lat, lng: st.lngLat.lng,
      odom: Math.round((st.odomM - start.odomM) * 100) / 100,
      carY: st.carVisualY, probeY: st.roadProbeY, hitY: st.roadHitY,
      layers: st.roadLayers, spread: st.roadSpreadY, meshes: st.roadMeshes,
      camY: st.camY, fps: st.fps, kmh: st.kmh, onRoad: st.onRoad,
    };
    rows.push(row);
    log(`SAMPLE ${sc.name} ${JSON.stringify(row)}`);
  }
  await page.screenshot({ path: path.join(shotsDir, `${sc.name}-end.png`), timeout: 90000 }).catch(() => {});
  let maxUp = { dy: 0 }, maxDown = { dy: 0 }, maxCamUp = { dy: 0 }, maxCamDown = { dy: 0 };
  for (let i = 1; i < rows.length; i++) {
    const dy = rows[i].carY - rows[i - 1].carY;
    if (dy > maxUp.dy) maxUp = { ...rows[i], dy, previousCarY: rows[i - 1].carY };
    if (-dy > -maxDown.dy) maxDown = { ...rows[i], dy, previousCarY: rows[i - 1].carY };
    const cd = rows[i].camY - rows[i - 1].camY;
    if (cd > maxCamUp.dy) maxCamUp = { ...rows[i], dy: cd, previousCamY: rows[i - 1].camY };
    if (-cd > -maxCamDown.dy) maxCamDown = { ...rows[i], dy: cd, previousCamY: rows[i - 1].camY };
  }
  const fpsMean = rows.length ? rows.reduce((s, r) => s + r.fps, 0) / rows.length : 0;
  const sinkValues = rows.filter((r) => r.probeY !== null && r.carY !== null).map((r) => r.probeY + 0.03 - r.carY);
  const summary = {
    samples: rows.length,
    effectiveHz: rows.length ? Math.round((rows.length / ((Date.now() - t0) / 1000)) * 100) / 100 : 0,
    distanceM: rows.length ? rows[rows.length - 1].odom : 0,
    maxUp, maxDown, maxCamUp, maxCamDown,
    maxLayers: Math.max(0, ...rows.map((r) => r.layers ?? 0)),
    maxSpreadM: Math.max(0, ...rows.map((r) => r.spread ?? 0)),
    maxSinkM: sinkValues.length ? Math.max(...sinkValues) : null,
    nullRoadHitSamples: rows.filter((r) => r.hitY === null).length,
    onRoad: `${rows.filter((r) => r.onRoad).length}/${rows.length}`,
    fps: { min: Math.min(...rows.map((r) => r.fps)), max: Math.max(...rows.map((r) => r.fps)), mean: Math.round(fpsMean * 10) / 10 },
  };
  log(`SUMMARY ${sc.name} ${JSON.stringify(summary)}`);
  await page.close();
}
log(`PAGE_ERRORS ${JSON.stringify(pageErrors)}`);
await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
