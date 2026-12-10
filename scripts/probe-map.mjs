import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 300)));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE-ERR', m.text().slice(0, 250)); });
await page.goto('http://127.0.0.1:5188/?lat=48.8690&lng=2.3100&heading=115&car=executive-sedan', { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(8000);
console.log('before:', JSON.stringify(await page.evaluate(() => window.__mapDrive?.state())));
await page.click('#btnMapPicker');
await page.waitForTimeout(4000);
await page.screenshot({ path: 'screenshots/map-picker-open.png' });
const box = await page.locator('#pickerMap').boundingBox();
console.log('picker box:', JSON.stringify(box));
if (box) {
  await page.mouse.click(box.x + box.width * 0.62, box.y + box.height * 0.42);
}
await page.waitForTimeout(3000);
console.log('label:', await page.evaluate(() => document.getElementById('pickerLabel')?.textContent));
console.log('driveBtnDisabled:', await page.evaluate(() => document.getElementById('btnDriveHere')?.disabled));
await page.screenshot({ path: 'screenshots/map-picker-selected.png' });
await page.click('#btnDriveHere');
await page.waitForTimeout(10000);
console.log('afterDriveHere:', JSON.stringify(await page.evaluate(() => window.__mapDrive?.state())));
await page.screenshot({ path: 'screenshots/map-picker-after.png' });
await browser.close();
