// QA-02 probe (step 1b pull-forward): WebGL-absent guard.
// Usage: node scripts/probe-webgl.mjs <baseUrl> <shotsDir> <logPath>
// Launches Chromium with WebGL disabled; asserts the loading-card error
// state appears and no WebGL canvas is created. Exits non-zero on failure.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, shotsDir, logPath] = process.argv.slice(2);
if (!base || !shotsDir || !logPath) {
  console.error('usage: node scripts/probe-webgl.mjs <baseUrl> <shotsDir> <logPath>');
  process.exit(2);
}
fs.mkdirSync(shotsDir, { recursive: true });
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const logLines = [];
function log(s) { console.log(s); logLines.push(s); }
const failures = [];
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
}

const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge,
  headless: true,
  args: ['--no-first-run', '--disable-extensions', '--disable-webgl', '--disable-webgl2', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

await page.goto(`${base}/?lat=48.8566&lng=2.3522&quality=medium&hour=12`, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(5000);

const state = await page.evaluate(() => ({
  loadText: document.getElementById('loadText')?.textContent ?? '',
  loadingError: document.getElementById('loading')?.classList.contains('error') ?? false,
  loadingDone: document.getElementById('loading')?.classList.contains('done') ?? false,
  loadingPresent: !!document.getElementById('loading'),
  canvasesInGame: document.querySelectorAll('#game canvas').length,
  hasDebug: !!(window).__mapDrive,
})).catch((e) => ({ error: String(e) }));
log(`WEBGL STATE ${JSON.stringify(state)} pageErrors=${JSON.stringify(pageErrors)}`);

check('QA-02: loading card WebGL error text', /WebGL is not available/i.test(state.loadText ?? ''), state.loadText);
check('QA-02: loading card error class', state.loadingError === true);
check('QA-02: loading not marked done', state.loadingDone === false && state.loadingPresent === true);
check('QA-02: no WebGL canvas created in #game', state.canvasesInGame === 0, `canvases=${state.canvasesInGame}`);

await page.screenshot({ path: path.join(shotsDir, 'step1b-webgl-error.png') });
await browser.close();
fs.writeFileSync(logPath, logLines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nQA-02 WEBGL GUARD PASS');
