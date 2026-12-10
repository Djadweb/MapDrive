import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = 'http://127.0.0.1:5188';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 300)));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE-ERR', m.text().slice(0, 250)); });
const state = () => page.evaluate(() => window.__mapDrive?.state());

// Tokyo noon, drive 25s — traffic should fill in, terrain smoother now
await page.goto(`${BASE}/?lat=35.6990&lng=139.7712&heading=180&demo=1&car=sport-sedan&quality=low&hour=12`, { waitUntil: 'load', timeout: 60000 });
for (let i = 0; i < 5; i++) {
  await page.waitForTimeout(6000);
  const s = await state();
  console.log(`t${i}: traffic=${s?.trafficCount} kmh=${s?.kmh} elev=${s?.elevationAtCar} ground=${s?.groundY}`);
}
await page.screenshot({ path: 'screenshots/real-tokyo-traffic.png' });

// Paris night again — orange bar gone? scene readable?
await page.goto(`${BASE}/?lat=48.8690&lng=2.3100&heading=115&demo=1&car=executive-sedan&hour=19.5`, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(12000);
console.log('night:', JSON.stringify(await state()));
await page.screenshot({ path: 'screenshots/real-paris-night2.png' });
await browser.close();
