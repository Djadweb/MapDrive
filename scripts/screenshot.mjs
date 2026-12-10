// Screenshot helper: node scripts/screenshot.mjs <url> <out.png> [waitMs]
// Uses the system Microsoft Edge via playwright-core (no browser download).
import { chromium } from 'playwright-core';

const [url, out, waitMsArg, evalArg] = process.argv.slice(2);
if (!url || !out) {
  console.error('usage: node scripts/screenshot.mjs <url> <out.png> [waitMs]');
  process.exit(2);
}
const waitMs = Number(waitMsArg ?? 3000);
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: [
    '--no-first-run',
    '--disable-extensions',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
  ],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

await page.goto(url, { waitUntil: 'load', timeout: 60000 });
try {
  await page.waitForFunction(
    () => {
      const el = document.getElementById('loading');
      return window.__mapDrive && (!el || el.classList.contains('done'));
    },
    { timeout: 60000 },
  );
} catch {
  console.error('WARN: loading did not finish in time');
}
if (evalArg) await page.evaluate(evalArg).catch((e) => console.error('EVALERR', e.message));
await page.waitForTimeout(waitMs);
const state = await page.evaluate(() => (window.__mapDrive ? window.__mapDrive.state() : null)).catch(() => null);
console.log('STATE', JSON.stringify(state));
console.log('ERRORS', JSON.stringify(errors.slice(0, 12)));
await page.screenshot({ path: out });
console.log('SHOT', out);
await browser.close();
