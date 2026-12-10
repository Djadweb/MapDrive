import { chromium } from 'playwright-core';
const url = process.argv[2];
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: edge, headless: true, args: ['--no-first-run', '--disable-extensions', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(url, { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(16000);
const info = await page.evaluate(() => {
  const d = window.__mapDrive;
  const st = d.state();
  const R = 6378137;
  const toW = (lng, lat) => {
    const cl = Math.max(-85.05, Math.min(85.05, lat));
    const r = (cl * Math.PI) / 180;
    return { x: (R * lng * Math.PI) / 180, y: R * Math.log(Math.tan(Math.PI / 4 + r / 2)) };
  };
  const target = st.world;
  const feats = d.map.querySourceFeatures('openmaptiles', { sourceLayer: 'transportation' });
  let best = null;
  for (const f of feats) {
    const cls = String(f.properties?.class ?? '');
    const g = f.geometry;
    const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    for (const line of lines) {
      const pts = line.map(([lng, lat]) => toW(lng, lat));
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const vx = b.x - a.x, vy = b.y - a.y, l2 = vx * vx + vy * vy;
        if (!l2) continue;
        const t = Math.max(0, Math.min(1, ((target.x - a.x) * vx + (target.y - a.y) * vy) / l2));
        const dist = Math.hypot(target.x - (a.x + vx * t), target.y - (a.y + vy * t));
        if (!best || dist < best.dist) best = { dist: +dist.toFixed(1), cls, layer: f.layer?.id, props: f.properties };
      }
    }
  }
  const ROADW = { motorway: 12, trunk: 11, primary: 10, secondary: 9, tertiary: 8, minor: 7, residential: 7, service: 5.5, link: 5.5 };
  let bestRoad = null;
  for (const f of feats) {
    const cls = String(f.properties?.class ?? '');
    if (!ROADW[cls]) continue;
    const g = f.geometry;
    const linesR = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    for (const line of linesR) {
      const pts = line.map(([lng, lat]) => toW(lng, lat));
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const vx = b.x - a.x, vy = b.y - a.y, l2 = vx * vx + vy * vy;
        if (!l2) continue;
        const t = Math.max(0, Math.min(1, ((target.x - a.x) * vx + (target.y - a.y) * vy) / l2));
        const dist = Math.hypot(target.x - (a.x + vx * t), target.y - (a.y + vy * t));
        if (!bestRoad || dist < bestRoad.dist) bestRoad = { dist: +dist.toFixed(1), cls, tol: ROADW[cls] / 2 + 1.2, layer: f.layer?.id, subclass: f.properties?.subclass, brunnel: f.properties?.brunnel, layerProp: f.properties?.layer };
      }
    }
  }
  return { state: { lngLat: st.lngLat, headingDeg: st.headingDeg, onRoad: st.onRoad, roadLock: st.roadLock }, zoom: d.map.getZoom(), featCount: feats.length, nearest: best, nearestRoad: bestRoad, materials: d.layerDebug().materials };
}).catch((e) => 'EVALERR ' + e.message);
console.log(JSON.stringify(info, null, 1));
await browser.close();
