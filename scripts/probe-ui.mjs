import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto('http://127.0.0.1:5188/?lat=48.8690&lng=2.3100&heading=115&hour=12', { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(9000);
const info = await page.evaluate(() => {
  const els = document.elementsFromPoint(540, 7).map((e) => e.tagName + '#' + (e.id || '') + '.' + (typeof e.className === 'string' ? e.className : ''));
  const rects = [];
  for (const id of ['toast', 'photoAttribution', 'loading', 'searchStatus', 'placeChip']) {
    const el = document.getElementById(id);
    if (el) rects.push([id, el.hidden, JSON.stringify(el.getBoundingClientRect())]);
  }
  return { els, rects };
});
console.log(JSON.stringify(info, null, 1));
await page.screenshot({ path: 'screenshots/real-paris-noon.png' });
console.log('state', JSON.stringify(await page.evaluate(() => window.__mapDrive?.state())));
await browser.close();
