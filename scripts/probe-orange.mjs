import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto('http://127.0.0.1:5188/?lat=48.8690&lng=2.3100&heading=115&demo=1&car=executive-sedan&hour=19.5', { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(11000);
async function sample(label) {
  const px = await page.evaluate(() => {
    const c = document.querySelector('#game canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    return null; // placeholder
  });
  console.log(label, 'state:', JSON.stringify(await page.evaluate(() => window.__mapDrive?.state())));
  await page.screenshot({ path: `screenshots/orange-${label}.png` });
}
await sample('base');
// try forcing headlights off via zoom bias? use evaluate to find spotlights? scene not exposed; just capture crop region via clip
await page.screenshot({ path: 'screenshots/orange-crop.png', clip: { x: 350, y: 0, width: 480, height: 40 } });
await browser.close();
