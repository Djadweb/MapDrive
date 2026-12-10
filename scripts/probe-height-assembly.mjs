// Height-cap assembly probe (14 option A, sheet 12 QA ruling 2 centroids).
// Uses the game's own production assembly path (cellAssembly.assembleCell,
// the function the build worker runs) compiled to CJS in .tmp-height/.
// Compiling (from project root):
//   pnpm exec tsc src/map-data/cellAssembly.ts --ignoreConfig --outDir .tmp-height --module commonjs --target es2022 --skipLibCheck --esModuleInterop
//   (plus a {"type":"commonjs"} package.json inside .tmp-height/)
// Run: node scripts/probe-height-assembly.mjs <logPath> [expectPass|expect120]
// Exits non-zero on any failed assertion (QT-02). With expect120 the tower
// band assertions are inverted checks for the pre-change baseline (120 cap),
// so a pre run can prove the baseline without being a false "pass".
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange, parseHeight } = require('../.tmp-height/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-height/geo.js');
const osmMod = require('../.tmp-height/map-data/osm.js');
const MAX_BUILDING_HEIGHT_M = osmMod.MAX_BUILDING_HEIGHT_M;

const [logPath, mode = 'expectPass'] = process.argv.slice(2);
if (!logPath) { console.error('usage: node scripts/probe-height-assembly.mjs <logPath> [expectPass|expect120]'); process.exit(2); }
const wantPass = mode !== 'expect120';
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const lines = [];
const failures = [];
function log(s) { console.log(s); lines.push(s); }
function check(name, cond, detail = '') {
  log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures.push(name);
}
function info(name, detail = '') { log(`INFO ${name}${detail ? ' — ' + detail : ''}`); }

// Sheet 12 frozen fixtures (QA ruling 2 corrected Mori centroid).
const TOWERS = [
  { name: 'Montparnasse', osmId: 16406633, lat: 48.842115, lng: 2.321979, band: [189, 231], expectH: 210 },
  { name: 'Mori', osmId: 153924771, lat: 35.6604557, lng: 139.7292794, band: [214, 262], expectH: 238 },
];
const MAX_ANCHORS = [
  { name: 'paris-central', lat: 48.8566, lng: 2.3522 },
  { name: 'paris-montparnasse', lat: 48.842115, lng: 2.321979 },
  { name: 'tokyo-mori', lat: 35.6604557, lng: 139.7292794 },
  { name: 'tokyo-shibuya', lat: 35.6594821, lng: 139.7005723 },
];

let template = null;
async function fetchBytes(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'MapDrive-height-cap-probe/1.0' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}
try {
  const tjRes = await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-height-cap-probe/1.0' }, signal: AbortSignal.timeout(30000) });
  const tj = await tjRes.json();
  template = tj.tiles?.[0] ?? null;
  log(`TILEJSON version=${tj.version ?? '?'} template=${template}`);
} catch (e) { log(`TILEJSON FETCH FAILED ${String(e.message ?? e)}`); }
check('TileJSON template fetched', Boolean(template));

const tileCache = new Map();
async function getTile(z, tx, ty) {
  const key = `${z}/${tx}/${ty}`;
  if (tileCache.has(key)) return tileCache.get(key);
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const bytes = await fetchBytes(url);
  const raw = { z, tx, ty, bytes };
  tileCache.set(key, raw);
  return raw;
}

/** Shoelace centroid (origin-subtracted by construction: ground pts near 0). */
function centroidOf(poly) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const cross = poly[j].x * poly[i].y - poly[i].x * poly[j].y;
    a += cross;
    cx += (poly[j].x + poly[i].x) * cross;
    cy += (poly[j].y + poly[i].y) * cross;
  }
  a *= 0.5;
  if (Math.abs(a) < 1e-9) return { x: poly.reduce((s, p) => s + p.x, 0) / poly.length, y: poly.reduce((s, p) => s + p.y, 0) / poly.length };
  return { x: cx / (6 * a), y: cy / (6 * a) };
}
function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const derivedId = (id) => Math.floor(id / 10);

/** Assemble a 3x3 cell ring around an anchor; returns all buildings. */
async function assembleRing(name, lat, lng) {
  const frame = new GeoFrame(lng, lat, 1);
  const buildings = [];
  for (let cx = -1; cx <= 1; cx++) {
    for (let cy = -1; cy <= 1; cy++) {
      const range = cellTileRange(frame, cx, cy);
      const raws = [];
      for (let tx = range.tx0; tx <= range.tx1; tx++) {
        for (let ty = range.ty0; ty <= range.ty1; ty++) {
          raws.push(await getTile(range.z, tx, ty));
        }
      }
      const cell = assembleCell(frame, cx, cy, raws);
      buildings.push(...cell.buildings);
    }
  }
  return { frame, buildings };
}

log(`MODE ${mode} MAX_BUILDING_HEIGHT_M=${MAX_BUILDING_HEIGHT_M}`);

// parseHeight clamp sites (the two Overpass/tag paths).
{
  const cap = wantPass ? 300 : 120;
  const h210 = parseHeight({ height: '210' });
  const hJunk = parseHeight({ height: '9999' });
  const hLv = parseHeight({ 'building:levels': '100' }); // 310 -> clamped
  const hLv59 = parseHeight({ 'building:levels': '59' }); // 182.9
  info('parseHeight', `height210=${h210} height9999=${hJunk} levels100=${hLv} levels59=${hLv59}`);
  check(`parseHeight: junk height clamps to ${cap}`, hJunk === cap, `got=${hJunk}`);
  check(`parseHeight: levels100 clamps to ${cap}`, hLv === cap, `got=${hLv}`);
  if (wantPass) {
    check('parseHeight: height=210 passes through', h210 === 210, `got=${h210}`);
    check('constant exported = 300', MAX_BUILDING_HEIGHT_M === 300, `got=${MAX_BUILDING_HEIGHT_M}`);
  } else {
    check('parseHeight baseline: height=210 clamps to 120', h210 === 120, `got=${h210}`);
  }
}

// Tower fixtures: match by derived OSM id; report centroid distance and
// polygon containment of the frozen centroid point (anchor = ground 0,0).
for (const t of TOWERS) {
  const { buildings } = await assembleRing(t.name, t.lat, t.lng);
  const hit = buildings.find((b) => derivedId(b.id) === t.osmId || b.id === t.osmId);
  if (!hit) {
    check(`${t.name}: matched building found`, false, `ring buildings=${buildings.length}`);
    continue;
  }
  const c = centroidOf(hit.polygon);
  const dc = Math.hypot(c.x, c.y);
  const contains = pointInRing(0, 0, hit.polygon);
  info(`${t.name} matched`, `tileId=${hit.id} derived=${derivedId(hit.id)} heightM=${hit.heightM} centroidDistM=${dc.toFixed(2)} containsCentroidPt=${contains} ringBuildings=${buildings.length}`);
  if (wantPass) {
    check(`${t.name}: heightM in band ${t.band[0]}-${t.band[1]}`, hit.heightM >= t.band[0] && hit.heightM <= t.band[1], `heightM=${hit.heightM}`);
    check(`${t.name}: frozen centroid inside matched polygon`, contains, `centroidDistM=${dc.toFixed(2)}`);
    check(`${t.name}: polygon centroid within 3m of frozen centroid`, dc <= 3, `dist=${dc.toFixed(2)}m`);
  } else {
    check(`${t.name} baseline: heightM clamped at 120`, hit.heightM === 120, `heightM=${hit.heightM}`);
    info(`${t.name} baseline centroidDistM (info only)`, `${dc.toFixed(2)} contains=${contains}`);
  }
}

// No-building-over-cap + regression sample at Paris/Tokyo anchors.
const capLimit = wantPass ? 300 : 120;
for (const a of MAX_ANCHORS) {
  const { buildings } = await assembleRing(a.name, a.lat, a.lng);
  const maxH = buildings.reduce((m, b) => Math.max(m, b.heightM), 0);
  const over = buildings.filter((b) => b.heightM > capLimit).length;
  log(`ANCHOR ${a.name} buildings=${buildings.length} maxHeightM=${maxH} overCap(${capLimit})=${over}`);
  check(`${a.name}: no building exceeds ${capLimit}m`, over === 0, `max=${maxH}`);
  const sample = [...buildings].sort((x, y) => x.id - y.id).slice(0, 10)
    .map((b) => `${b.id}:${b.heightM}`).join(',');
  log(`SAMPLE ${a.name} ${sample}`);
}

fs.writeFileSync(logPath, lines.join('\n') + '\n');
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('\nALL HEIGHT ASSEMBLY CHECKS PASS');
