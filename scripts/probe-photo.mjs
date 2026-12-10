import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const BASE = 'http://127.0.0.1:5188';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 300)));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE-ERR', m.text().slice(0, 250)); });
const state = () => page.evaluate(() => window.__mapDrive?.state());

// 1) GAME boot in Paris
await page.goto(`${BASE}/?lat=48.8690&lng=2.3100&heading=115&car=executive-sedan`, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(9000);
console.log('1 game state:', JSON.stringify(await state()));
console.log('1 attribution hidden:', await page.evaluate(() => document.getElementById('photoAttribution')?.hidden));
console.log('1 photo btn aria-pressed:', await page.evaluate(() => document.getElementById('btnPhotoMode')?.getAttribute('aria-pressed')));

// 2) Click PHOTO with no key configured -> stay in GAME + explanatory toast
await page.click('#btnPhotoMode');
await page.waitForTimeout(1500);
console.log('2 after no-key click:', JSON.stringify((await state())?.renderMode), 'toast:', await page.evaluate(() => document.getElementById('toast')?.textContent));
await page.screenshot({ path: 'screenshots/photo-no-key.png' });

// 3) ?mode=photo without key -> GAME
await page.goto(`${BASE}/?lat=48.8690&lng=2.3100&mode=photo`, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(8000);
console.log('3 mode=photo no key:', JSON.stringify((await state())?.renderMode));

// 4) Fake key -> tiles fail -> automatic fallback to GAME
await page.goto(`${BASE}/?lat=48.8690&lng=2.3100&mode=photo&googleKey=INVALID_TEST_KEY_123`, { waitUntil: 'load', timeout: 60000 });
let last = null;
for (let i = 0; i < 15; i++) {
  await page.waitForTimeout(3000);
  last = await state();
  console.log(`4 poll${i}: mode=${last?.renderMode} photoStatus=${last?.photoStatus} hasGoogleKey=${last?.hasGoogleKey}`);
  if (last?.renderMode === 'game' && i >= 1) break;
  if (last?.photoStatus === 'ready') break;
}
await page.screenshot({ path: 'screenshots/photo-fake-key-fallback.png' });
console.log('4 final:', JSON.stringify(last));
console.log('4 persisted renderMode:', await page.evaluate(() => localStorage.getItem('md_renderMode')));
console.log('4 toast:', await page.evaluate(() => document.getElementById('toast')?.textContent));

// 5) GAME still drives after all that (demo mode)
await page.goto(`${BASE}/?lat=48.8678&lng=2.3150&heading=115&demo=1&car=executive-sedan&mode=game`, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(10000);
console.log('5 final state:', JSON.stringify(await state()));
await page.screenshot({ path: 'screenshots/photo-game-after.png' });
await browser.close();
