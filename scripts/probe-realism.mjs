import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = 'http://127.0.0.1:5188';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 300)));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE-ERR', m.text().slice(0, 250)); });
const state = () => page.evaluate(() => window.__mapDrive?.state());

// 1) Paris day: elevation, traffic, labels, place chip (hour=12 local noon)
await page.goto(`${BASE}/?lat=48.8690&lng=2.3100&heading=115&demo=1&car=executive-sedan&hour=12`, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(14000);
console.log('1 paris:', JSON.stringify(await state()));
console.log('1 placeChip:', await page.evaluate(() => document.getElementById('placeChip')?.textContent));
await page.screenshot({ path: 'screenshots/real-paris-day.png' });

// 2) Paris night via ?hour=19.5 (local solar) — headlights should light the road
await page.goto(`${BASE}/?lat=48.8690&lng=2.3100&heading=115&demo=1&car=executive-sedan&hour=19.5`, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(12000);
console.log('2 night:', JSON.stringify(await state()));
await page.screenshot({ path: 'screenshots/real-paris-night.png' });

// 3) Algiers: elevation + driving
await page.goto(`${BASE}/?lat=36.7538&lng=3.0588&heading=40&demo=1&car=sport-sedan&hour=13`, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(12000);
console.log('3 algiers:', JSON.stringify(await state()));
await page.screenshot({ path: 'screenshots/real-algiers.png' });

// 4) Tokyo (left-hand traffic): agents present?
await page.goto(`${BASE}/?lat=35.6990&lng=139.7712&heading=180&demo=1&car=sport-sedan&quality=low&hour=12`, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(12000);
console.log('4 tokyo:', JSON.stringify(await state()));
await page.screenshot({ path: 'screenshots/real-tokyo.png' });

await browser.close();
