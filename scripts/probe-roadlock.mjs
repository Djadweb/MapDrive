// Road-lock default-off + WD-05 explainer evidence (Game Designer spec
// handoff 35, Studio Manager task handoff 38).
// QA table coverage:
//  1 fresh profile OFF, aria-pressed false, off class, no explainer, off-road not blocked (QA)
//  2 pre-change save (md_roadlock=1, no md_roadlock_v) migrates once to OFF
//  3 toggle ON, steer off the road until blocked: exactly one explainer with
//    the exact copy, md_roadlock_explained=1
//  4 reload, block again: no second explainer, assist still blocks
//  5 toggle ON/OFF repeatedly: no explainer replay
//  6 SKIPPED: this build has no progress-reset control (no settings reset UI);
//    reported, not faked
//  7 ?roadlock=1 session-only ON, md_roadlock not rewritten, next plain boot OFF
//  8 ?roadlock=0 starts OFF
//  9 building block never fires the explainer (deterministic signal check in
//    the compiled-physics probe; browser runs cannot stage a clean building hit)
// Usage: node scripts/probe-roadlock.mjs <baseUrl> <shotsDir> <logPath> <qa|release>
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const [base, shotsDir, logPath, modeArg] = process.argv.slice(2);
const mode = modeArg === 'release' ? 'release' : 'qa';
if (!base || !shotsDir || !logPath) {
  console.error('usage: node scripts/probe-roadlock.mjs <baseUrl> <shotsDir> <logPath> <qa|release>');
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
const EXPLAINER = 'Road lock is on, so the car stays on roads. Turn it off any time to drive anywhere.';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge, headless: true,
  args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

// Bois entry: the frozen off-road approach (road bends away from heading 57).
const BOIS = { lat: 48.8241494, lng: 2.4259209, heading: 57 };
const baseQuery = `lat=${BOIS.lat}&lng=${BOIS.lng}&heading=${BOIS.heading}&quality=medium&hour=12`;
const BOOT = `${base}/?${baseQuery}`;

async function open(preset, url = BOOT) {
  const c = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  if (preset) await c.addInitScript(preset);
  const p = await c.newPage();
  p.on('pageerror', (e) => log(`PAGEERROR ${e.message}`));
  await p.goto(url, { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(
    () => { const el = document.getElementById('loading'); return window.__mapDrive ? (!el || el.classList.contains('done')) : (!el || el.classList.contains('done')); },
    undefined, { timeout: 180000 },
  );
  return { c, p };
}
async function read(p) {
  return p.evaluate(() => {
    const b = document.getElementById('btnRoadLock');
    const t = document.getElementById('toast');
    const s = window.__mapDrive ? window.__mapDrive.state() : null;
    return {
      bridge: typeof window.__mapDrive,
      roadLock: s ? s.roadLock : (b?.getAttribute('aria-pressed') === 'true'),
      explained: s ? s.roadLockExplained : null,
      speedMs: s ? s.speedMs : null,
      onRoad: s ? s.onRoad : null,
      aria: b?.getAttribute('aria-pressed'),
      offClass: b?.classList.contains('off'),
      toast: t && !t.hidden ? t.textContent : '',
      md_roadlock: localStorage.getItem('md_roadlock'),
      md_roadlock_v: localStorage.getItem('md_roadlock_v'),
      md_roadlock_explained: localStorage.getItem('md_roadlock_explained'),
      odomM: s ? s.odomM : null,
    };
  });
}
async function shot(p, name) {
  try { await p.screenshot({ path: path.join(shotsDir, `${name}.png`), timeout: 90000 }); log(`SHOT ${name}.png`); }
  catch (e) { log(`WARN screenshot failed ${name}: ${String(e.message ?? e)}`); }
}
async function waitBoot(p) { await p.waitForTimeout(1200); return read(p); }

// Drive forward (W held) until the explainer fires or the car visibly stalls
// (roadLock block repeats every substep, so speed oscillates above 0 between
// polls; odometer stalling while W is held is the real "blocked" evidence).
async function driveUntilBlocked(p, maxWallMs = 150000) {
  const t0 = Date.now();
  await p.keyboard.down('w');
  let odomRef = null, odomT = 0, r = null;
  while (Date.now() - t0 < maxWallMs) {
    r = await read(p);
    if (r.toast === EXPLAINER) {
      await p.waitForTimeout(2500);
      const r2 = await read(p);
      await p.keyboard.up('w');
      return { ...r2, toast: r.toast, why: 'explainer', odomDelta: r2.odomM - r.odomM };
    }
    if (r.speedMs !== null && r.speedMs < 2 && r.onRoad === true) {
      if (odomRef === null) { odomRef = r.odomM; odomT = Date.now(); }
      else if (Date.now() - odomT > 3000 && Math.abs(r.odomM - odomRef) < 0.3) {
        await p.keyboard.up('w');
        return { ...r, why: 'stalled', odomDelta: r.odomM - odomRef };
      }
    } else odomRef = null;
    await p.waitForTimeout(400);
  }
  await p.keyboard.up('w');
  return { ...(await read(p)), why: 'timeout', odomDelta: null };
}
// Same, but returns when the car is off-road and moving (proves not blocked).
async function driveOffRoad(p, maxWallMs = 90000) {
  const t0 = Date.now();
  await p.keyboard.down('w');
  let r = null;
  while (Date.now() - t0 < maxWallMs) {
    r = await read(p);
    if (r.onRoad === false && r.speedMs > 1) break;
    if (r.speedMs === 0 && r.onRoad === false) break;
    await p.waitForTimeout(400);
  }
  await p.keyboard.up('w');
  return r;
}

log(`MODE ${mode} base=${base}`);

// ---- Step 1: fresh profile
{
  const { c, p } = await open();
  const r = await waitBoot(p);
  check('1: fresh profile starts road lock OFF', r.roadLock === false, `roadLock=${r.roadLock}`);
  check('1: aria-pressed=false and off class', r.aria === 'false' && r.offClass === true, `aria=${r.aria} off=${r.offClass}`);
  check('1: migration wrote md_roadlock=0 and md_roadlock_v=2', r.md_roadlock === '0' && r.md_roadlock_v === '2', `md_roadlock=${r.md_roadlock} v=${r.md_roadlock_v}`);
  check('1: no explainer on boot', r.toast !== EXPLAINER && r.md_roadlock_explained === null, `toast="${r.toast}" explainedKey=${r.md_roadlock_explained}`);
  if (mode === 'qa') {
    const d = await driveOffRoad(p);
    check('1: driving off the road is not blocked', d && d.onRoad === false && d.speedMs > 1, `onRoad=${d?.onRoad} speed=${d?.speedMs?.toFixed?.(2)}`);
  }
  await shot(p, 'rl1-fresh-off');
  await c.close();
}

// ---- Step 2: pre-change save migrates once
{
  const { c, p } = await open(() => {
    try {
      // Run once per tab: sessionStorage survives reload, so step 4's reload
      // sees the persisted post-step-3 storage instead of a fresh preset.
      if (!sessionStorage.getItem('__rl_preset')) {
        localStorage.clear();
        localStorage.setItem('md_roadlock', '1');
        sessionStorage.setItem('__rl_preset', '1');
      }
    } catch { /* storage */ }
  });
  const r = await waitBoot(p);
  check('2: old save md_roadlock=1 (no version) boots OFF', r.roadLock === false, `roadLock=${r.roadLock}`);
  check('2: migration wrote md_roadlock=0 and md_roadlock_v=2', r.md_roadlock === '0' && r.md_roadlock_v === '2', `md_roadlock=${r.md_roadlock} v=${r.md_roadlock_v}`);
  check('2: no explainer toast on migration boot', r.toast !== EXPLAINER && r.md_roadlock_explained === null, `toast="${r.toast}"`);

  // ---- Step 3 on the same save: toggle ON, drive until blocked
  await p.click('#btnRoadLock');
  await p.waitForTimeout(600);
  const on = await read(p);
  check('3: toggle ON sets state/aria/storage', on.roadLock === true && on.aria === 'true' && on.md_roadlock === '1' && on.md_roadlock_v === '2', `roadLock=${on.roadLock} aria=${on.aria} md_roadlock=${on.md_roadlock} v=${on.md_roadlock_v}`);
  if (mode === 'qa') {
    const b = await driveUntilBlocked(p);
    log(`STEP3 drive why=${b.why} speedMs=${b.speedMs} onRoad=${b.onRoad} odomDelta=${b.odomDelta} toast="${b.toast}"`);
    check('3: assist blocks the car off-road with road lock ON', b.why === 'explainer' && b.odomDelta !== null && b.odomDelta < 0.5,
      `why=${b.why} odomDelta=${b.odomDelta} speed=${b.speedMs}`);
    check('3: exactly one explainer with the exact copy', b.toast === EXPLAINER, `toast="${b.toast}"`);
    check('3: md_roadlock_explained persisted =1', b.md_roadlock_explained === '1', `key=${b.md_roadlock_explained}`);
    await shot(p, 'rl3-explainer');

    // ---- Step 4: reload, block again, no second explainer
    await p.reload({ waitUntil: 'load', timeout: 120000 });
    const r4 = await waitBoot(p);
    check('4: reload keeps road lock ON (saved), explainer state present', r4.roadLock === true && r4.md_roadlock_explained === '1', `roadLock=${r4.roadLock} key=${r4.md_roadlock_explained}`);
    const b4 = await (async () => {
      // With the assist ON after reload the car must not get off the road at
      // all (block or edge slide both count); measure samples, not one poll.
      await p.keyboard.down('w');
      const samples = [];
      const t0 = Date.now();
      while (Date.now() - t0 < 12000) {
        samples.push(await read(p));
        await p.waitForTimeout(500);
      }
      await p.keyboard.up('w');
      const o0 = samples[0]?.odomM ?? 0;
      return {
        samples,
        offRoad: samples.filter((s) => s.onRoad === false).length,
        odomDelta: (samples[samples.length - 1]?.odomM ?? o0) - o0,
        explained: samples.some((s) => s.toast === EXPLAINER),
        lastToast: samples[samples.length - 1]?.toast ?? '',
      };
    })();
    log(`STEP4 samples=${b4.samples.length} offRoad=${b4.offRoad} odomDelta=${b4.odomDelta?.toFixed?.(1)} toast="${b4.lastToast}"`);
    check('4: assist still blocks after reload (car never leaves the road)', b4.offRoad === 0, `offRoadSamples=${b4.offRoad} odomDelta=${b4.odomDelta?.toFixed?.(1)}`);
    check('4: no second explainer toast', !b4.explained, `lastToast="${b4.lastToast}"`);
    await shot(p, 'rl4-reload-block');

    // ---- Step 5: toggle ON/OFF repeatedly, no explainer replay
    let sawExplainer = false;
    const toasts = [];
    for (let i = 0; i < 3; i++) {
      await p.click('#btnRoadLock');
      await p.waitForTimeout(500);
      const t1 = (await read(p)).toast;
      toasts.push(t1);
      if (t1 === EXPLAINER) sawExplainer = true;
      await p.click('#btnRoadLock');
      await p.waitForTimeout(500);
      const t2 = (await read(p)).toast;
      toasts.push(t2);
      if (t2 === EXPLAINER) sawExplainer = true;
    }
    check('5: toggle cycles never replay the explainer', !sawExplainer, `toasts=${JSON.stringify(toasts.slice(0, 3))}...`);
    check('5: each toggle keeps its own toast', toasts.some((t) => /Road lock (on|off)/.test(t)), JSON.stringify(toasts.slice(-2)));
  } else {
    log('SKIP 3-5 drives in release mode (no debug bridge for speed/onRoad); covered on the QA build');
  }
  await c.close();
}

// ---- Step 7: ?roadlock=1 session-only
{
  const { c, p } = await open(undefined, `${BOOT}&roadlock=1`);
  const r7 = await waitBoot(p);
  await p.waitForTimeout(2600); // let persist() ticks run (must not write the override)
  const r7b = await read(p);
  check('7: ?roadlock=1 boots ON for the session', r7.roadLock === true && r7.aria === 'true', `roadLock=${r7.roadLock} aria=${r7.aria}`);
  check('7: override never written to md_roadlock', r7b.md_roadlock === '0', `md_roadlock=${r7b.md_roadlock}`);
  await shot(p, 'rl7-override-on');
  await p.goto(BOOT, { waitUntil: 'load', timeout: 120000 });
  const r7c = await waitBoot(p);
  check('7: next plain boot returns to saved value (OFF)', r7c.roadLock === false, `roadLock=${r7c.roadLock}`);
  await c.close();
}

// ---- Step 8: ?roadlock=0
{
  const { c, p } = await open(undefined, `${BOOT}&roadlock=0`);
  const r8 = await waitBoot(p);
  check('8: ?roadlock=0 boots OFF', r8.roadLock === false && r8.aria === 'false', `roadLock=${r8.roadLock} aria=${r8.aria}`);
  await c.close();
}

log(`SKIP 6: this build has no progress-reset control (no settings reset UI), so the reset-clears-explainer path cannot be exercised; flagged in handoff 38 for the settings work.`);
log(`SKIP 9 here: building-block signal checked deterministically in scripts/probe-roadlock-signal.mjs (browser staging of a clean building hit is not reliable).`);

await browser.close();
fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nROADLOCK PROBE COMPLETE');
