import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('response', (r) => { if (r.url().includes('openfreemap') || r.url().includes('overpass')) console.log('RESP', r.status(), r.url().slice(0, 110)); });
page.on('requestfailed', (r) => console.log('REQFAIL', r.url().slice(0, 110), r.failure()?.errorText));
page.on('console', (m) => { if (m.type() === 'error' || m.text().includes('MapDrive')) console.log('CONSOLE', m.type(), m.text().slice(0, 250)); });
await page.goto('http://127.0.0.1:5173/?lat=48.8690&lng=2.3100&heading=115&car=executive-sedan', { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(8000);
const info = await page.evaluate(async () => {
  const out = {};
  try {
    const res = await fetch('https://tiles.openfreemap.org/planet/14/8298/5649.pbf');
    const buf = new Uint8Array(await res.arrayBuffer());
    out.fetch = { status: res.status, bytes: buf.length, head: [...buf.slice(0, 16)] };
  } catch (e) { out.fetch = 'ERR ' + e.message; }
  out.state = window.__mapDrive?.state();
  return out;
}).catch((e) => 'EVALERR ' + e.message);
console.log(JSON.stringify(info, null, 1));
await browser.close();
