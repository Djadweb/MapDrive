// Release-mode debug-surface evidence (QA handoff 34 R1, Studio Manager
// option (a), handoff 35). Runs against a PRODUCTION build (`vite build`)
// served statically. Asserts the whole debug surface is absent and the
// car lock cannot be lifted by URL:
//  A. ?car=mid-engine-supercar&debug=1 at trips=0  -> Executive Sedan boot
//     (garage selected card + persisted md_car), window.__mapDrive absent.
//  B. persisted md_car=supercar, trips=0, plain boot -> Executive Sedan.
//  C. junk ?car=not-a-real-car -> normalised to executive-sedan (STATE id
//     and persisted md_car), no junk string persisted.
//  D. bridge absent/fails safely: `__mapDrive` not in window; calling
//     window.__mapDrive.setCar throws a normal TypeError, nothing else.
// Bridge/handling STATE reads are impossible by design in release; the
// boot carId evidence is DOM + localStorage, and handling follows the
// unchanged post-fallback setHandling(carDefById(carId)) line.
// Usage: node scripts/probe-release.mjs <baseUrl> <shotsDir> <logPath>
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, shotsDir, logPath] = process.argv.slice(2);
if (!base || !shotsDir || !logPath) {
  console.error('usage: node scripts/probe-release.mjs <baseUrl> <shotsDir> <logPath>');
  process.exit(2);
}
fs.mkdirSync(shotsDir, { recursive: true });
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
const failures = [];
function log(s) { console.log(s); lines.push(s); }
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
  return cond;
}
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge, headless: true,
  args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const BOOT = 'lat=35.6745373&lng=139.7299526&heading=256&quality=medium&hour=12&garage=1';

async function bootCase(label, url, preset) {
  const c = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  if (preset) await c.addInitScript(preset);
  const p = await c.newPage();
  p.on('pageerror', (e) => log(`PAGEERROR ${label} ${e.message}`));
  await p.goto(url, { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(
    () => { const el = document.getElementById('loading'); return (!el || el.classList.contains('done')) && document.querySelectorAll('.car-card').length > 0; },
    undefined, { timeout: 180000 },
  );
  await p.waitForTimeout(1600); // one persist tick writes md_car
  // Headless runs at ~1 fps, so the 1 s persist timer can miss; trigger the
  // page's own beforeunload persist handler deterministically instead.
  await p.evaluate(() => { window.dispatchEvent(new Event('beforeunload')); });
  await p.waitForTimeout(200);
  const r = await p.evaluate(() => ({
    bridgeType: typeof window.__mapDrive,
    inWindow: '__mapDrive' in window,
    selected: [...document.querySelectorAll('.car-card')].findIndex((el) => el.classList.contains('selected')),
    selectedText: (document.querySelector('.car-card.selected')?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60),
    lockedCards: [...document.querySelectorAll('.car-card')].map((el) => el.classList.contains('locked')),
    mdCar: localStorage.getItem('md_car'),
    mdTrips: localStorage.getItem('md_trips'),
  }));
  log(`RELEASE ${label} ${JSON.stringify(r)}`);
  try { await p.screenshot({ path: path.join(shotsDir, `${label}.png`), timeout: 90000 }); log(`SHOT ${label}.png`); }
  catch (e) { log(`WARN screenshot failed ${label}: ${String(e.message ?? e)}`); }
  // Bridge absence must be safe: a guarded call is a no-op, an unguarded one
  // is an ordinary TypeError (no crash, no state change).
  const safe = await p.evaluate(() => {
    let threw = '';
    try { window.__mapDrive.setCar('mid-engine-supercar'); } catch (e) { threw = e.constructor.name; }
    return { threw, stillAbsent: typeof window.__mapDrive === 'undefined' };
  });
  log(`SAFE ${label} ${JSON.stringify(safe)}`);
  await c.close();
  return { ...r, ...safe };
}

const a = await bootCase('releaseA-debug1-supercar', `${base}/?${BOOT}&car=mid-engine-supercar&debug=1`);
check('A: window.__mapDrive absent in release', a.bridgeType === 'undefined' && a.inWindow === false, `typeof=${a.bridgeType} inWindow=${a.inWindow}`);
check('A: ?debug=1 does not lift the car lock (boot car = Executive Sedan)', a.selected === 0 && /Executive Sedan/.test(a.selectedText), `selected=${a.selected} "${a.selectedText}"`);
check('A: locked cards still shown (Sport/Supercar)', a.lockedCards[1] === true && a.lockedCards[2] === true, JSON.stringify(a.lockedCards));
check('A: persisted md_car is executive-sedan', a.mdCar === 'executive-sedan', `md_car=${a.mdCar}`);
check('A: bridge call fails safely (TypeError, still absent)', a.threw === 'TypeError' && a.stillAbsent === true, JSON.stringify(a));

const b = await bootCase('releaseB-mdcar-supercar', `${base}/?${BOOT}`, () => { try { localStorage.setItem('md_car', 'mid-engine-supercar'); localStorage.setItem('md_trips', '0'); } catch { /* storage unavailable */ } });
check('B: persisted md_car=supercar at trips=0 falls back to Executive Sedan', b.selected === 0 && /Executive Sedan/.test(b.selectedText) && b.mdCar === 'executive-sedan', `selected=${b.selected} md_car=${b.mdCar}`);

const c3 = await bootCase('releaseC-junk-car', `${base}/?${BOOT}&car=not-a-real-car`);
check('C: junk ?car= id normalised to executive-sedan', c3.selected === 0 && /Executive Sedan/.test(c3.selectedText) && c3.mdCar === 'executive-sedan', `selected=${c3.selected} md_car=${c3.mdCar}`);

await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nRELEASE DEBUG-SURFACE CHECK COMPLETE');
