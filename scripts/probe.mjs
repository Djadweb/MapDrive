// Probe: load the game, report car-layer internals + NDC candidates for the car point.
// node scripts/probe.mjs <url>
import { chromium } from 'playwright-core';

const url = process.argv[2] ?? 'http://127.0.0.1:4174/';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 300)));
await page.goto(url, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(9000);
const info = await page.evaluate(() => {
  const d = window.__mapDrive;
  if (!d) return 'no bridge';
  const layer = d.layerDebug();
  const st = d.state();
  const map = d.map;
  const pt = map.project([st.lngLat.lng, st.lngLat.lat]);
  const cw = map.getCanvas().clientWidth;
  const ch = map.getCanvas().clientHeight;
  const expected = { x: (pt.x / cw) * 2 - 1, y: 1 - (pt.y / ch) * 2 };
  const apply = (m, v) => {
    if (!m) return null;
    const [x, y, z] = v;
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cw2 = m[3] * x + m[7] * y + m[11] * z + m[15];
    return { x: +(cx / cw2).toFixed(3), y: +(cy / cw2).toFixed(3), w: +cw2.toExponential(2) };
  };
  const merc = layer.carMatrix;
  const tm = layer.lastTileMercator;
  const tile = tm && merc ? [(merc[0] - tm[0]) / tm[2], (merc[1] - tm[1]) / tm[3], merc[2] / tm[2]] : null;
  const worldSize = map.transform?.worldSize ?? 512 * Math.pow(2, map.getZoom());
  const worldPx = merc ? [merc[0] * worldSize, merc[1] * worldSize, merc[2] * worldSize] : null;
  return {
    expected,
    screenPt: { x: Math.round(pt.x), y: Math.round(pt.y) },
    merc,
    tileMercatorCoords: tm,
    worldSize,
    candidates: {
      'main*merc': apply(layer.lastMain, merc),
      'mvp*merc': apply(layer.lastMvp, merc),
      'main*tile': apply(layer.lastMain, tile),
      'mvp*tile': apply(layer.lastMvp, tile),
      'main*worldPx': apply(layer.lastMain, worldPx),
      'mvp*worldPx': apply(layer.lastMvp, worldPx),
    },
    triangles: layer.triangles,
    calls: layer.renderCalls,
    worldSizeM: layer.worldSizeM,
    paintInfo: layer.paintInfo,
    meshCount: layer.meshCount,
  };
}).catch((e) => 'EVALERR ' + e.message);
console.log('INFO', JSON.stringify(info, null, 1));
await browser.close();
