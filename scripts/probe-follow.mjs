import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto('http://127.0.0.1:5188/?lat=48.8678&lng=2.3150&heading=115&demo=1&car=executive-sedan', { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(12000);
await page.screenshot({ path: 'screenshots/follow-before-drag.png' });
// Drag wildly on the canvas — follow must survive this.
await page.mouse.move(640, 400);
await page.mouse.down();
await page.mouse.move(900, 300, { steps: 12 });
await page.mouse.move(300, 550, { steps: 12 });
await page.mouse.up();
await page.waitForTimeout(2500);
await page.screenshot({ path: 'screenshots/follow-after-drag.png' });
console.log(JSON.stringify(await page.evaluate(() => window.__mapDrive?.state())));
console.log('followBtn exists:', await page.evaluate(() => !!document.getElementById('btnFollow')));
await browser.close();
