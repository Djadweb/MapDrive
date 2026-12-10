// Diagnose which loaded road the BP-2 Bois drive actually followed.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-bp2/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-bp2/geo.js');
const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-BP2-boisdiag/1.0' } })).json();
const template = tj.tiles[0];
const cache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (cache.has(k)) return cache.get(k);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-BP2-boisdiag/1.0' } })).arrayBuffer()) };
  cache.set(k, raw); return raw;
}
const frame = new GeoFrame(2.4325, 48.828, 1);
const entry = frame.groundFromLngLat(2.4259209, 48.8241494);
const end = frame.groundFromLngLat(2.4283910, 48.8251869);
const pstart = frame.groundFromLngLat(2.4260187, 48.8247683);
console.log('frameB entry', entry, 'patchStart', pstart, 'end', end);
const distLine = (p, a, b) => {
  const vx = b.x - a.x, vy = b.y - a.y, L = Math.hypot(vx, vy);
  return Math.abs((p.x - a.x) * vy - (p.y - a.y) * vx) / L;
};
for (const [cx, cy] of [[-2, -2], [-1, -2], [-2, -1], [-1, -1]]) {
  const range = cellTileRange(frame, cx, cy);
  const raws = [];
  for (let tx = range.tx0; tx <= range.tx1; tx++) for (let ty = range.ty0; ty <= range.ty1; ty++) raws.push(await getTile(range.z, tx, ty));
  const cell = assembleCell(frame, cx, cy, raws);
  console.log(`cell ${cx},${cy} tiles=${raws.map((r) => `${r.tx}/${r.ty}`).join(',')} roads=${cell.roads.length} buildings=${cell.buildings.length}`);
  for (const r of cell.roads) {
    const pts = r.sampledPts ?? r.pts;
    const nearCar = pts.filter((p) => distLine(p, entry, end) <= 12).length;
    const nearPatch = pts.filter((p) => distLine(p, pstart, end) <= 12).length;
    if (nearCar >= 3 || nearPatch >= 3) {
      console.log(`  ROAD tileId=${r.id} derived=${Math.floor(r.id / 10)} class=${r.roadClass} width=${r.widthM} name=${r.name || '-'} pts=${pts.length} nearCarLine=${nearCar} nearPatchLine=${nearPatch} firstPt=${JSON.stringify(pts[0])} lastPt=${JSON.stringify(pts[pts.length - 1])}`);
    }
  }
}
console.log('BOISDIAG DONE');
