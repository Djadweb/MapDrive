import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE-ERR', m.text().slice(0, 300)); });
page.on('requestfailed', (r) => console.log('REQFAIL', r.url().slice(0, 140), r.failure()?.errorText));
page.on('response', (r) => { if (r.url().includes('photon') || r.url().includes('nominatim')) console.log('RESP', r.status(), r.url().slice(0, 140)); });
await page.goto('http://127.0.0.1:5188/?lat=48.8690&lng=2.3100&heading=115&car=executive-sedan', { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(8000);
console.log('before:', await page.evaluate(() => window.__mapDrive?.state()));
await page.fill('#searchInput', 'Tokyo');
await page.waitForTimeout(3500);
const afterType = await page.evaluate(() => ({
  results: document.querySelectorAll('#searchResults li').length,
  first: document.querySelector('#searchResults li')?.textContent ?? null,
  status: document.getElementById('searchStatus')?.textContent ?? null,
  statusHidden: document.getElementById('searchStatus')?.hidden,
  inputVal: document.getElementById('searchInput')?.value,
}));
console.log('afterType:', JSON.stringify(afterType));
const firstLi = await page.$('#searchResults li');
if (firstLi) {
  await firstLi.click();
  await page.waitForTimeout(9000);
}
console.log('afterClick:', await page.evaluate(() => window.__mapDrive?.state()));
await page.screenshot({ path: 'screenshots/search-test.png' });
await browser.close();
