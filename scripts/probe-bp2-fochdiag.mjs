// Quick tile diag for Avenue Foch corridor (BP-2 selection).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { decodeMvt } = require('../.tmp-bp2/map-data/mvt.js');
const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-BP2-diag/1.0' } })).json();
const template = tj.tiles[0];
function tileOf(lng, lat, z = 14) {
  const n = 2 ** z;
  return [Math.floor(((lng + 180) / 360) * n), Math.floor(((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * n)];
}
const pts = [
  ['foch-start', 2.2780923, 48.8719684],
  ['foch-node3', 2.283004, 48.8725089],
  ['foch-end', 2.2845692, 48.8726811],
  ['paris-central-control', 2.3522, 48.8566],
];
const seen = new Set();
for (const [name, lng, lat] of pts) {
  const [tx, ty] = tileOf(lng, lat);
  const key = `${tx}/${ty}`;
  console.log(name, 'tile', key, 'template', template.replace('{z}', '14').replace('{x}', tx).replace('{y}', ty));
  if (seen.has(key)) continue;
  seen.add(key);
  const url = template.replace('{z}', '14').replace('{x}', String(tx)).replace('{y}', String(ty));
  const buf = new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-BP2-diag/1.0' } })).arrayBuffer());
  const tile = decodeMvt(buf);
  for (const [lname, feats] of tile.layers) {
    console.log(`  layer ${lname}: ${feats.length} features`);
  }
  const transp = tile.layers.get('transportation') ?? [];
  const names = new Map();
  for (const f of transp) {
    const nm = String(f.props.name ?? '');
    if (/foch/i.test(nm)) console.log('  FOCH-NAMED', f.id, nm, f.props.class, 'parts', f.parts.length, 'ptsizes', f.parts.map((p) => p.length).join(','));
    if (nm) names.set(nm, (names.get(nm) ?? 0) + 1);
  }
  console.log('  top names:', [...names.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([n, c]) => `${n}×${c}`).join(', '));
  const bld = tile.layers.get('building') ?? [];
  console.log(`  building features=${bld.length} sample=${bld.slice(0, 3).map((f) => `${f.id}:${JSON.stringify(f.props).slice(0, 80)}`).join(' | ')}`);
}
console.log('DIAG DONE');
