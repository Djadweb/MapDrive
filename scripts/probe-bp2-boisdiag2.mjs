// Profile road clearance along the driven Bois patch line and car line.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-bp2/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-bp2/geo.js');
const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-BP2-boisdiag2/1.0' } })).json();
const template = tj.tiles[0];
const cache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (cache.has(k)) return cache.get(k);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-BP2-boisdiag2/1.0' } })).arrayBuffer()) };
  cache.set(k, raw); return raw;
}
const frame = new GeoFrame(2.4325, 48.828, 1);
const entry = frame.groundFromLngLat(2.4259209, 48.8241494);
const end = frame.groundFromLngLat(2.4283910, 48.8251869);
const pstart = frame.groundFromLngLat(2.4260187, 48.8247683);
const roads = [];
for (const [cx, cy] of [[-2, -2], [-1, -2], [-2, -1], [-1, -1], [-2, -3], [-1, -3], [0, -2], [0, -1]]) {
  const range = cellTileRange(frame, cx, cy);
  const raws = [];
  for (let tx = range.tx0; tx <= range.tx1; tx++) for (let ty = range.ty0; ty <= range.ty1; ty++) raws.push(await getTile(range.z, tx, ty));
  roads.push(...assembleCell(frame, cx, cy, raws).roads);
}
console.log('roads collected (with cell duplicates)=', roads.length);
function segDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay, L2 = vx * vx + vy * vy;
  const t = L2 ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / L2)) : 0;
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}
function clearanceProfile(label, a, b) {
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
  let out = [];
  for (let t = 0; t <= L; t += 15) {
    const p = { x: a.x + ux * t, y: a.y + uy * t };
    let best = Infinity, bestId = null;
    for (const r of roads) {
      const pts = r.sampledPts ?? r.pts;
      for (let i = 0; i < pts.length - 1; i++) {
        const d = segDist(p.x, p.y, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) - r.widthM / 2;
        if (d < best) { best = d; bestId = Math.floor(r.id / 10); }
      }
    }
    out.push(`${Math.round(t)}m:${best === Infinity ? 'INF' : best.toFixed(1)}(id${bestId})`);
  }
  console.log(label, out.join(' '));
}
clearanceProfile('PATCH-LINE clearance=', pstart, end);
clearanceProfile('CAR-LINE clearance=', entry, end);
console.log('DONE');
