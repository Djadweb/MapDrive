import { chromium } from 'playwright-core';
const url = process.argv[2];
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(url, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(8000);
const info = await page.evaluate(() => {
  const map = window.__mapDrive.map;
  const counts = {};
  for (const sl of ['transportation', 'landuse', 'landcover', 'aeroway']) {
    try {
      const feats = map.querySourceFeatures('openmaptiles', { sourceLayer: sl });
      const byClass = {};
      for (const f of feats) {
        const c = String(f.properties?.class ?? f.properties?.subclass ?? '?');
        byClass[c] = (byClass[c] || 0) + 1;
      }
      const park = feats.filter((f) => String(f.properties?.class ?? '').includes('park') || String(f.properties?.subclass ?? '').includes('park'));
      counts[sl] = { total: feats.length, classes: Object.entries(byClass).sort((a, b) => b[1] - a[1]).slice(0, 10), parkingFeatures: park.length, parkingSample: park[0] ? { props: park[0].properties, geom: park[0].geometry.type } : null };
    } catch (e) { counts[sl] = 'ERR ' + e.message; }
  }
  return counts;
}).catch((e) => 'EVALERR ' + e.message);
console.log(JSON.stringify(info, null, 1));
await browser.close();
