// Road-stability live before/after drive sampler (handoff 52).
// Usage: node scripts/probe-stability-live.mjs <baseUrl> <outLogPath> <shotsDir> [algiers|paris|all]
// Headed Edge hardware GPU. The log is evidence, not a self-approval verdict.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, logPath, shotsDir, only = 'all'] = process.argv.slice(2);
if (!base || !logPath || !shotsDir) {
  console.error('usage: node scripts/probe-stability-live.mjs <baseUrl> <outLogPath> <shotsDir> [algiers|paris|all]');
  process.exit(2);
}
fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.mkdirSync(shotsDir, { recursive: true });
const lines = [];
const log = (s) => { console.log(s); lines.push(s); };
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge,
  headless: false,
  args: ['--no-first-run', '--disable-extensions', '--window-position=0,0', '--window-size=1000,700'],
});
const context = await browser.newContext({ viewport: { width: 960, height: 540 } });
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e)));
const gpu = await page.evaluate(() => {
  const c = document.createElement('canvas');
  const gl = c.getContext('webgl2');
  const ext = gl?.getExtension('WEBGL_debug_renderer_info');
  return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null;
});
log(`HARNESS headed Edge 960x540 renderer=${gpu}`);

const scenarios = [
  // No heading parameter: boot snap aligns with the selected road. A fixed
  // heading drove the first baseline attempt off-road within a few seconds.
  { name: 'algiers', lat: 36.7538518, lng: 3.0587186, seconds: 14 },
  { name: 'paris', lat: 48.855239, lng: 2.361145, seconds: 12 },
];
for (const sc of scenarios) {
  if (only !== 'all' && only !== sc.name) continue;
  const url = `${base}/?lat=${sc.lat}&lng=${sc.lng}&quality=medium&hour=12&demo=1`;
  log(`SCENARIO ${sc.name} ${url}`);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.waitForFunction(() => {
    const s = window.__mapDrive?.state();
    return Boolean(s && s.bootSnapped && s.carVisualY !== null && s.stream.desired > 0 && s.stream.ready + s.stream.failed.length >= s.stream.desired);
  }, null, { timeout: 240000 });
  await page.waitForTimeout(2000);
  const start = await page.evaluate(() => window.__mapDrive.state());
  log(`START ${sc.name} ${JSON.stringify({ carY: start.carY, roadProbeY: start.roadProbeY, roadHitY: start.roadHitY, layers: start.roadLayers, spread: start.roadSpreadY, meshes: start.roadMeshes, fps: start.fps, stream: start.stream })}`);
  const samples = [];
  const t0 = Date.now();
  while (Date.now() - t0 < sc.seconds * 1000) {
    await page.waitForTimeout(100);
    const st = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
    if (!st) break;
    const row = {
      t: Math.round((Date.now() - t0) / 100) / 10,
      odom: Math.round((st.odomM - start.odomM) * 10) / 10,
      carY: st.carVisualY,
      probeY: st.roadProbeY,
      hitY: st.roadHitY,
      layers: st.roadLayers,
      spread: st.roadSpreadY,
      meshes: st.roadMeshes,
      fps: st.fps,
      kmh: st.kmh,
      onRoad: st.onRoad,
      stream: `${st.stream.ready}/${st.stream.desired}`,
    };
    samples.push(row);
    log(`SAMPLE ${sc.name} ${JSON.stringify(row)}`);
  }
  await page.screenshot({ path: path.join(shotsDir, `${sc.name}.png`), timeout: 90000 }).catch(() => {});
  let maxUp = 0, maxDown = 0, maxSink = -Infinity, maxFloat = -Infinity;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].carY === null || samples[i - 1].carY === null) continue;
    const d = samples[i].carY - samples[i - 1].carY;
    maxUp = Math.max(maxUp, d);
    maxDown = Math.max(maxDown, -d);
  }
  for (const s of samples) {
    if (s.carY === null || s.probeY === null) continue;
    maxSink = Math.max(maxSink, s.probeY + 0.03 - s.carY);
    maxFloat = Math.max(maxFloat, s.carY - (s.probeY + 0.03));
  }
  const fpsList = samples.map((s) => s.fps).sort((a, b) => a - b);
  const summary = {
    samples: samples.length,
    odomM: samples.length ? samples[samples.length - 1].odom : 0,
    maxUpStepM: Math.round(maxUp * 1000) / 1000,
    maxDownStepM: Math.round(maxDown * 1000) / 1000,
    maxSinkM: Number.isFinite(maxSink) ? Math.round(maxSink * 1000) / 1000 : null,
    maxFloatM: Number.isFinite(maxFloat) ? Math.round(maxFloat * 1000) / 1000 : null,
    maxLayers: Math.max(0, ...samples.map((s) => s.layers ?? 0)),
    maxSpreadM: Math.max(0, ...samples.map((s) => s.spread ?? 0)),
    maxMeshes: Math.max(0, ...samples.map((s) => s.meshes ?? 0)),
    fpsMin: fpsList[0] ?? null,
    fpsMedian: fpsList.length ? fpsList[Math.floor(fpsList.length / 2)] : null,
    fpsMax: fpsList[fpsList.length - 1] ?? null,
    onRoadSamples: samples.filter((s) => s.onRoad).length,
  };
  log(`SUMMARY ${sc.name} ${JSON.stringify(summary)}`);
}
log(`PAGE_ERRORS ${JSON.stringify(pageErrors)}`);
await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
