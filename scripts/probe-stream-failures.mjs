// Failure-injection probe (08 section 8.4 / QA-02-adjacent stream failures).
// Usage: node scripts/probe-stream-failures.mjs <baseUrl> <shotsDir> <logPath>
// For each blocked dependency: banner/loading-error + Retry must appear,
// no page errors; then unblock + Retry (or online) must recover the world.
// Exits non-zero on any failed assertion (QT-02).
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, shotsDir, logPath] = process.argv.slice(2);
if (!base || !shotsDir || !logPath) {
  console.error('usage: node scripts/probe-stream-failures.mjs <baseUrl> <shotsDir> <logPath>');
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
  args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

async function shot(page, file) {
  try {
    await page.screenshot({ path: file, timeout: 90000 });
  } catch {
    log(`WARN screenshot timed out once, retrying ${file}`);
    try { await page.screenshot({ path: file, timeout: 90000 }); } catch (e) { log(`WARN screenshot failed ${file}: ${String(e.message ?? e)}`); }
  }
}

async function runCase(name, setupRoute, shotName) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let blocked = true;
  const pageErrors = [];
  await setupRoute(ctx, () => blocked);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  // Browser resource-load failures from the (deliberate) route blocks are
  // expected network noise, not page JS errors — exclude them.
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) pageErrors.push(m.text());
  });

  await page.goto(`${base}/?lat=48.8566&lng=2.3522&quality=medium&hour=12`, { waitUntil: 'load', timeout: 60000 });

  let surfaced = false;
  try {
    await page.waitForFunction(
      () => {
        const banner = document.getElementById('streamStatus');
        const loading = document.getElementById('loading');
        const bannerVisible = banner && !banner.hidden && (document.getElementById('streamText')?.textContent ?? '').length > 0;
        const loadError = loading?.classList.contains('error') ?? false;
        return Boolean(bannerVisible || loadError);
      },
      undefined,
      { timeout: 180000 },
    );
    surfaced = true;
  } catch { surfaced = false; }
  const errState = await page.evaluate(() => ({
    bannerText: document.getElementById('streamText')?.textContent ?? '',
    bannerHidden: document.getElementById('streamStatus')?.hidden ?? null,
    loadText: document.getElementById('loadText')?.textContent ?? '',
    loadError: document.getElementById('loading')?.classList.contains('error') ?? false,
    stream: window.__mapDrive?.state()?.stream ?? null,
  })).catch(() => ({}));
  log(`CASE ${name} surfaced=${surfaced} state=${JSON.stringify(errState)}`);
  check(`${name}: failure surfaced (banner or loading error)`, surfaced);

  const retryVisible = await page.evaluate(() => {
    const loadBtn = document.getElementById('btnLoadRetry');
    const bannerBtn = document.getElementById('btnStreamRetry');
    const banner = document.getElementById('streamStatus');
    const loadVisible = loadBtn && !loadBtn.hidden;
    const bannerVisible = bannerBtn && banner && !banner.hidden;
    return Boolean(loadVisible || bannerVisible);
  }).catch(() => false);
  check(`${name}: Retry button visible`, retryVisible);
  check(`${name}: centre not ready while blocked`, (errState.stream?.ready ?? 0) === 0 || (errState.stream?.failed?.length ?? 0) > 0,
    `ready=${errState.stream?.ready} failed=${JSON.stringify(errState.stream?.failed)}`);
  check(`${name}: no page/console errors while blocked`, pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  await shot(page, path.join(shotsDir, shotName));

  // Unblock + Retry (button if visible, else online event + retryFailed via button state).
  blocked = false;
  await page.evaluate(() => {
    const loadBtn = document.getElementById('btnLoadRetry');
    const bannerBtn = document.getElementById('btnStreamRetry');
    const banner = document.getElementById('streamStatus');
    if (loadBtn && !loadBtn.hidden) loadBtn.click();
    else if (bannerBtn && banner && !banner.hidden) bannerBtn.click();
    else window.dispatchEvent(new Event('online'));
  });
  let recovered = false;
  try {
    await page.waitForFunction(
      () => {
        const s = window.__mapDrive?.state();
        return Boolean(s && s.stream && s.stream.ready >= 1 && s.stream.failed.length === 0);
      },
      undefined,
      { timeout: 180000 },
    );
    recovered = true;
  } catch { recovered = false; }
  const finalState = await page.evaluate(() => window.__mapDrive?.state()).catch(() => null);
  log(`CASE ${name} recovered=${recovered} finalStream=${JSON.stringify(finalState?.stream ?? null)}`);
  check(`${name}: recovered after unblock + Retry`, recovered);
  check(`${name}: no page/console errors after recovery`, pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  if (recovered) await shot(page, path.join(shotsDir, shotName.replace('.png', '-recovered.png')));
  await ctx.close();
}

await runCase('tilejson-blocked', async (ctx, isBlocked) => {
  await ctx.route('https://tiles.openfreemap.org/planet', (r) => (isBlocked() ? r.abort() : r.continue()));
}, 'step1b-fail-tilejson.png');

await runCase('pbf-blocked', async (ctx, isBlocked) => {
  await ctx.route('**/*.pbf', (r) => (isBlocked() ? r.abort() : r.continue()));
}, 'step1b-fail-pbf.png');

await runCase('dem-blocked', async (ctx, isBlocked) => {
  await ctx.route('https://s3.amazonaws.com/elevation-tiles-prod/**', (r) => (isBlocked() ? r.abort() : r.continue()));
}, 'step1b-fail-dem.png');

await runCase('worker-blocked', async (ctx, isBlocked) => {
  await ctx.route('**/*chunkBuildWorker*', (r) => (isBlocked() ? r.abort() : r.continue()));
}, 'step1b-fail-worker.png');

await browser.close();
fs.writeFileSync(logPath, logLines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nALL FAILURE-INJECTION CHECKS PASS');
