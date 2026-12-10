import { chromium } from 'playwright-core';
const url = process.argv[2] ?? 'http://127.0.0.1:5173/?lat=48.8690&lng=2.3100&heading=115&car=executive-sandbox';
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message.slice(0, 300)));
await page.goto(url.replace('executive-sandbox', 'executive-sedan'), { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(9000);
const info = await page.evaluate(() => {
  const d = window.__mapDrive;
  const map = d.map;
  const style = map.getStyle();
  const out = { sources: Object.keys(style.sources), zoom: map.getZoom(), state: d.state() };
  const roadLayer = style.layers.find((l) => l.type === 'line' && l.id.startsWith('road_'));
  out.firstRoadLayer = roadLayer ? { id: roadLayer.id, source: roadLayer.source } : null;
  const tryQ = (label, fn) => {
    try {
      const feats = fn();
      const classes = {};
      for (const f of feats) { const c = String(f.properties?.class ?? f.properties?.type ?? '?'); classes[c] = (classes[c] || 0) + 1; }
      out[label] = { count: feats.length, classes: Object.entries(classes).sort((a, b) => b[1] - a[1]).slice(0, 8) };
    } catch (e) { out[label] = 'ERR ' + e.message; }
  };
  tryQ('q_openmaptiles_transp', () => map.querySourceFeatures('openmaptiles', { sourceLayer: 'transportation' }));
  tryQ('q_openmaptiles_all', () => map.querySourceFeatures('openmaptiles'));
  tryQ('q_firstRoadSource', () => map.querySourceFeatures(roadLayer.source, { sourceLayer: 'transportation' }));
  return out;
}).catch((e) => 'EVALERR ' + e.message);
console.log(JSON.stringify(info, null, 1));
await browser.close();
