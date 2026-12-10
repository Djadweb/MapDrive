import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = 'http://127.0.0.1:5188';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 300)));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE-ERR', m.text().slice(0, 250)); });
const state = () => page.evaluate(() => window.__mapDrive?.state());

const spots = [
  ['benimered', 'http://127.0.0.1:5188/?lat=36.5219&lng=2.8806&heading=90&demo=1&car=executive-sedan&hour=12'],
  ['blida', 'http://127.0.0.1:5188/?lat=36.4700&lng=2.8319&heading=90&demo=1&car=executive-sedan&hour=12'],
];
for (const [name, url] of spots) {
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  await page.waitForTimeout(12000);
  console.log(name, JSON.stringify(await state()));
  console.log(name, 'chip:', await page.evaluate(() => document.getElementById('placeChip')?.textContent));
  await page.screenshot({ path: `screenshots/blida-${name}.png` });
}
await browser.close();
