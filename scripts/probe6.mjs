import { chromium } from 'playwright-core';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('console', (m) => console.log('PAGE', m.type(), m.text().slice(0, 300)));
await page.goto('http://127.0.0.1:5173/?lat=48.8690&lng=2.3100&heading=115&car=executive-sedan', { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(4000);
const info = await page.evaluate(async () => {
  const out = {};
  try {
    const res = await fetch('https://tiles.openfreemap.org/planet/20261122_124456_pt/14/8297/5635.pbf');
    const buf = new Uint8Array(await res.arrayBuffer());
    out.tile = { status: res.status, bytes: buf.length, hex80: [...buf.slice(0, 80)].map((b) => b.toString(16).padStart(2, '0')).join(' ') };
    const m = await import('/src/map-data/mvt.ts');
    const tile = m.decodeMvt(buf);
    const summary = {};
    for (const [name, feats] of tile.layers) {
      const types = {};
      for (const f of feats) types[f.type] = (types[f.type] || 0) + 1;
      summary[name] = { count: feats.length, types, sample: feats[0] ? { id: feats[0].id, type: feats[0].type, props: feats[0].props, parts: feats[0].parts?.length, firstPart: feats[0].parts?.[0]?.slice(0, 3) } : null };
    }
    out.layers = summary;
  } catch (e) {
    out.error = e.stack || e.message;
  }
  return out;
}).catch((e) => 'EVALERR ' + e.message);
console.log(JSON.stringify(info, null, 1).slice(0, 4000));
await browser.close();
