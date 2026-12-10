// Height-cap screenshot probe (14 section 3 step 4).
// Usage: node scripts/probe-height-shots.mjs <baseUrl> <shotsDir> <prefix> <logPath>
// Boots at each tower centroid (hour=12, quality=medium), pulls the chase
// camera back via the debug zoom bias, screenshots, then teleports to the
// centroid point itself and screenshots again. Headless Edge/SwiftShader:
// visual evidence only, no fps/perf claims (QT-01).
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, shotsDir, prefix, logPath] = process.argv.slice(2);
if (!base || !shotsDir || !prefix || !logPath) {
  console.error('usage: node scripts/probe-height-shots.mjs <baseUrl> <shotsDir> <prefix> <logPath>');
  process.exit(2);
}
fs.mkdirSync(shotsDir, { recursive: true });
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
function log(s) { console.log(s); lines.push(s); }

// Shot anchors sit ~285-300 m from each tower centroid, looking at it:
// centroid-anchored shots put the (pulled-back) camera inside neighbouring
// buildings (pre-run finding), so the car frames the tower from down the road.
const TOWERS = [
  { name: 'paris-montparnasse', lat: 48.842115, lng: 2.321979, shotLat: 48.840215, shotLng: 2.324579, heading: 315 },
  { name: 'tokyo-mori', lat: 35.6604557, lng: 139.7292794, shotLat: 35.6604557, shotLng: 139.732599, heading: 270 },
];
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
page.on('pageerror', (e) => log(`PAGEERROR ${e.message}`));

async function shot(file) {
  try { await page.screenshot({ path: file, timeout: 90000 }); }
  catch (e) {
    log(`WARN screenshot retry ${file}: ${String(e.message ?? e)}`);
    try { await page.screenshot({ path: file, timeout: 90000 }); } catch (e2) { log(`WARN screenshot failed ${file}`); }
  }
}
async function waitStream(label) {
  try {
    await page.waitForFunction(
      () => { const s = window.__mapDrive?.state(); return Boolean(s && s.stream && s.stream.ready >= Math.floor(s.stream.desired * 0.8)); },
      undefined, { timeout: 120000 },
    );
  } catch { /* state log below reports actual numbers */ }
  const st = await page.evaluate(() => window.__mapDrive.state());
  log(`STATE ${label} ${JSON.stringify(st)}`);
  return st;
}

for (const t of TOWERS) {
  await page.goto(`${base}/?lat=${t.shotLat}&lng=${t.shotLng}&heading=${t.heading}&quality=medium&hour=12`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(
    () => { const el = document.getElementById('loading'); return window.__mapDrive && (!el || el.classList.contains('done')); },
    undefined, { timeout: 90000 },
  );
  const st = await waitStream(`${prefix}-${t.name}-boot`);
  const d = haversineM({ lat: t.lat, lng: t.lng }, st.lngLat);
  log(`SNAP ${t.name} distToCentroid=${d.toFixed(1)}m onRoad=${st.onRoad} heading=${st.headingDeg}`);
  await page.evaluate(() => window.__mapDrive.setZoomBias(0));
  await page.waitForTimeout(15000);
  const file1 = path.join(shotsDir, `${prefix}-${t.name}.png`);
  await shot(file1);
  log(`SHOT ${file1}`);
  // Teleport onto the centroid point (car snaps to nearest road again).
  await page.evaluate(async ([lng, lat]) => { await window.__mapDrive.teleport(lng, lat, 0); }, [t.lng, t.lat]);
  await page.waitForTimeout(12000);
  const st2 = await page.evaluate(() => window.__mapDrive.state()).catch(() => null);
  if (st2) {
    const d2 = haversineM({ lat: t.lat, lng: t.lng }, st2.lngLat);
    log(`STATE ${prefix}-${t.name}-teleport ${JSON.stringify(st2)} snap=${d2.toFixed(1)}m`);
  }
  await page.evaluate(() => window.__mapDrive.setZoomBias(0));
  await page.waitForTimeout(8000);
  const file2 = path.join(shotsDir, `${prefix}-${t.name}-teleport.png`);
  await shot(file2);
  log(`SHOT ${file2}`);
}

await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
console.log('HEIGHT SHOTS DONE');
