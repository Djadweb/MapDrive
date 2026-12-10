// BP-3 tile re-confirmation probe (sheet 12 snapshot rule, 2026-12-10 freeze).
// Prereq: compile the game's own decoder first:
//   pnpm exec tsc src/map-data/mvt.ts --ignoreConfig --outDir .tmp-bp3 --module commonjs --target es2022 --skipLibCheck; mv .tmp-bp3/mvt.js .tmp-bp3/mvt.cjs
// Run: node scripts/probe-bp3.mjs   (exits non-zero on any FAIL/MISSING freeze row)
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { decodeMvt } = require('../.tmp-bp3/mvt.cjs');

const UA = 'MapDrive-BP3-fixture-verification/1.0 (Paris/Tokyo/Algiers WD-01 fixtures)';
const R = 6371008.8;
const failures = [];
const rows = [];
function record(id, status, detail) {
  rows.push({ id, status, detail });
  console.log(`${status} ${id} — ${detail}`);
  if (status !== 'PASS') failures.push(`${id}:${status}`);
}
async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  return res.json();
}
// OpenMapTiles/OpenFreeMap encodes feature ids as osmId*10 + suffix
// (observed: building 16406633 -> 164066332, 1271711154 -> 12717111542).
function osmIdOf(tileFeatureId) {
  return Math.floor(tileFeatureId / 10);
}
function idMatches(tileFeatureId, osmId) {
  return tileFeatureId === osmId || osmIdOf(tileFeatureId) === osmId;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- OSM re-fetch
// expect: version, timestamp date-prefix (or full), tags subset. Geometry checks
// (node counts / bbox) applied where the sheet records them.
const osmChecks = [
  { kind: 'node', id: 26401696, label: 'P-WD01-A junction', version: 10, ts: '2023-03-17', lat: 48.855095, lon: 2.3616767 },
  { kind: 'way', id: 1463069984, label: 'P-WD01-A west arm', version: 6, ts: '2026-07-05' },
  { kind: 'way', id: 34678852, label: 'P-WD01-A east arm', version: 34, ts: '2026-09-11' },
  { kind: 'way', id: 4574348, label: 'P-WD01-A north arm', version: 31, ts: '2026-05-14', tags: { width: '5' } },
  { kind: 'way', id: 16406633, label: 'P-WD01-B Montparnasse', version: 72, ts: '2025-11-05', tags: { building: 'tower', height: '210', 'building:levels': '59' }, nodes: 41, bbox: [48.841824, 2.3215795, 48.8424015, 2.3223797] },
  { kind: 'way', id: 583429791, label: 'P-WD01-C Rue Saint-Honore', version: 43, ts: '2026-05-14T21:46:12Z', tags: { width: '12', highway: 'tertiary' }, nodes: 6 },
  { kind: 'node', id: 291758776, label: 'T-WD01-A Shibuya junction', version: 62, ts: '2026-10-15', lat: 35.6594821, lon: 139.7005723 },
  { kind: 'way', id: 87250185, label: 'T-WD01-A arm' },
  { kind: 'way', id: 1033129755, label: 'T-WD01-A arm' },
  { kind: 'way', id: 1134562280, label: 'T-WD01-A arm' },
  { kind: 'way', id: 1134562281, label: 'T-WD01-A arm' },
  { kind: 'way', id: 1134562282, label: 'T-WD01-A arm' },
  { kind: 'way', id: 1156909226, label: 'T-WD01-A arm' },
  { kind: 'way', id: 153924771, label: 'T-WD01-B Mori Tower', version: 11, ts: '2025-07-22', tags: { height: '238', 'building:levels': '54' }, nodes: 50, bbox: [35.6599474, 139.7287238, 35.6609573, 139.7298396] },
  { kind: 'node', id: 2233227494, label: 'A-WD01-A Algiers junction', lat: 36.766417, lon: 3.0588911 },
  { kind: 'way', id: 26015343, label: 'A-WD01-A arm' },
  { kind: 'way', id: 50979636, label: 'A-WD01-A arm' },
  { kind: 'way', id: 295263726, label: 'A-WD01-A arm' },
  { kind: 'way', id: 297192320, label: 'A-WD01-A arm' },
  { kind: 'way', id: 527848023, label: 'A-WD01-A arm' },
  { kind: 'way', id: 564986163, label: 'A-WD01-A arm' },
  { kind: 'way', id: 565774375, label: 'A-WD01-A arm' },
  { kind: 'way', id: 1271711154, label: 'A-WD01-A Maqam Echahid', version: 2, ts: '2024-04-11', tags: { height: '92' }, nodes: 54 },
  { kind: 'node', id: 7023985185, label: 'A-WD01-A monument node', lat: 36.7457113, lon: 3.0697254 },
  { kind: 'way', id: 26020392, label: 'A-WD01-A built segment', version: 45, ts: '2025-01-17', nodes: 75 },
  { kind: 'way', id: 344375994, label: 'A-WD01-A empty segment', version: 4, ts: '2025-05-31', nodes: 3 },
  { kind: 'way', id: 22901835, label: 'WD-03 Vincennes track', version: 24, ts: '2026-05-20', tags: { highway: 'track' }, nodes: 18 },
  { kind: 'way', id: 62819283, label: 'WD-03 nearest building' },
  { kind: 'relation', id: 18047835, label: 'WD-03 park relation', tags: { leisure: 'park' } },
  { kind: 'relation', id: 2014177, label: 'WD-03 checked relation' },
  { kind: 'relation', id: 2014190, label: 'WD-03 checked relation' },
  { kind: 'way', id: 366984749, label: 'R-Flat-01 Foch', version: 26, ts: '2026-02-03', nodes: 7 },
  { kind: 'way', id: 375809334, label: 'R-Flat-01 Aoyama backup', version: 12, ts: '2026-02-25', nodes: 12 },
];

const osmData = new Map(); // `${kind}/${id}` -> {element, nodes:[{lat,lon}], tags, version, timestamp}
for (const c of osmChecks) {
  const key = `${c.kind}/${c.id}`;
  try {
    let data;
    if (c.kind === 'node') data = await fetchJson(`https://api.openstreetmap.org/api/0.6/node/${c.id}.json`);
    else if (c.kind === 'relation' && (c.id === 2014177 || c.id === 2014190)) {
      data = await fetchJson(`https://api.openstreetmap.org/api/0.6/relation/${c.id}.json`);
    } else if (c.kind === 'relation') data = await fetchJson(`https://api.openstreetmap.org/api/0.6/relation/${c.id}/full.json`);
    else data = await fetchJson(`https://api.openstreetmap.org/api/0.6/way/${c.id}/full.json`);
    const els = data.elements;
    const el = els.find((e) => e.type === c.kind && e.id === c.id) ?? els[0];
    const nodeMap = new Map(els.filter((e) => e.type === 'node').map((n) => [n.id, n]));
    const nodes = (el.nodes ?? []).map((nid) => nodeMap.get(nid)).filter(Boolean);
    osmData.set(key, { el, nodes, all: els });
    const problems = [];
    if (c.version !== undefined && el.version !== c.version) problems.push(`version ${el.version} != sheet ${c.version}`);
    if (c.ts && !(el.timestamp ?? '').startsWith(c.ts.slice(0, 10))) problems.push(`timestamp ${el.timestamp} != sheet ${c.ts}`);
    for (const [k, v] of Object.entries(c.tags ?? {})) {
      if (String(el.tags?.[k] ?? '') !== v) problems.push(`tag ${k}=${el.tags?.[k]} != sheet ${v}`);
    }
    if (c.nodes !== undefined && (el.nodes?.length ?? 0) !== c.nodes) problems.push(`node count ${el.nodes?.length} != sheet ${c.nodes}`);
    if (c.lat !== undefined && (Math.abs(el.lat - c.lat) > 1e-7 || Math.abs(el.lon - c.lon) > 1e-7)) problems.push(`coords ${el.lat},${el.lon} != sheet ${c.lat},${c.lon}`);
    if (c.bbox && nodes.length) {
      const bb = [
        Math.min(...nodes.map((n) => n.lat)), Math.min(...nodes.map((n) => n.lon)),
        Math.max(...nodes.map((n) => n.lat)), Math.max(...nodes.map((n) => n.lon)),
      ];
      if (bb.some((v, i) => Math.abs(v - c.bbox[i]) > 1e-6)) problems.push(`bbox ${bb.map((v) => v.toFixed(7)).join(',')} != sheet ${c.bbox.join(',')}`);
    }
    record(`OSM ${c.label} ${c.kind} ${c.id}`, problems.length ? 'FAIL' : 'PASS',
      problems.length ? problems.join('; ') : `v${el.version} ts=${el.timestamp} nodes=${el.nodes?.length ?? '-'} tags=${JSON.stringify(el.tags ?? {}).slice(0, 220)}`);
  } catch (e) {
    record(`OSM ${c.label} ${c.kind} ${c.id}`, 'MISSING', String(e.message ?? e));
  }
  await sleep(120);
}

// ---------------------------------------------------------------- TileJSON + tiles
let tileTemplate = null;
let tilejsonInfo = {};
try {
  const tj = await fetchJson('https://tiles.openfreemap.org/planet');
  tileTemplate = tj.tiles?.[0] ?? null;
  tilejsonInfo = { name: tj.name, version: tj.version, format: tj.format, generated: tj.generated ?? tj.onet, keys: Object.keys(tj) };
} catch (e) {
  console.log('TILEJSON FETCH FAILED', String(e.message ?? e));
}
console.log('TILEJSON', JSON.stringify(tilejsonInfo), 'template=', tileTemplate);
record('TileJSON fetch', tileTemplate ? 'PASS' : 'MISSING', tileTemplate ?? 'no tiles template');

const Z = 14;
const N = Math.pow(2, Z);
function tileOf(lon, lat) {
  const tx = Math.floor(((lon + 180) / 360) * N);
  const r = (lat * Math.PI) / 180;
  const ty = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * N);
  return { tx: ((tx % N) + N) % N, ty };
}
function tileRange(bbox) { // bbox [minLat,minLon,maxLat,maxLon]
  const a = tileOf(bbox[1], bbox[2]); // (minLon, maxLat)
  const b = tileOf(bbox[3], bbox[0]); // (maxLon, minLat)
  const tx0 = Math.min(a.tx, b.tx), tx1 = Math.max(a.tx, b.tx);
  const ty0 = Math.min(a.ty, b.ty), ty1 = Math.max(a.ty, b.ty);
  return { tx0, tx1, ty0, ty1 };
}
const tileCache = new Map();
async function getTile(tx, ty) {
  const key = `${Z}/${tx}/${ty}`;
  if (tileCache.has(key)) return tileCache.get(key);
  let tile = null;
  const url = tileTemplate.replace('{z}', String(Z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  for (let attempt = 0; attempt < 3 && !tile; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) });
      if (res.ok) {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.length) tile = decodeMvt(buf);
      } else if (res.status === 204) {
        tile = { extent: 4096, layers: new Map() }; // legitimately empty vector tile
      }
    } catch (e) {
      console.log(`TILE RETRY ${key} attempt=${attempt} ${String(e.message ?? e)}`);
      await sleep(800);
    }
  }
  if (!tile) console.log(`TILE MISSING ${key} url=${url}`);
  tileCache.set(key, tile);
  return tile;
}
function conv(tx, ty, lx, ly, extent) {
  const lng = ((tx + lx / extent) / N) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * ((ty + ly / extent) / N))));
  return { lng, lat: (latRad * 180) / Math.PI };
}
function havM(a, b) { // a,b {lat,lng}
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function localXY(p, lat0) {
  return { x: (p.lng * Math.PI) / 180 * R * Math.cos((lat0 * Math.PI) / 180), y: (p.lat * Math.PI) / 180 * R };
}
function ringAreaM2(ring, lat0) {
  let a = 0;
  const raw = ring.map((p) => localXY(p, lat0));
  const pts = raw.map((p) => ({ x: p.x - raw[0].x, y: p.y - raw[0].y }));
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    a += (pts[j].x + pts[i].x) * (pts[j].y - pts[i].y);
  }
  return Math.abs(a / 2);
}
function centroidOf(ring) {
  // Sheet-12 method: shoelace polygon centroid (equirectangular local metres
  // at_ring latitude), not a vertex average.
  const lat0 = ring.reduce((s, p) => s + p.lat, 0) / ring.length;
  const raw = ring.map((p) => localXY(p, lat0));
  // Subtract an origin first: absolute lng/lat metres (~1e7) lose ~16 m of
  // shoelace precision at lng~140 in float64 (observed on Mori Tower).
  const pts = raw.map((p) => ({ x: p.x - raw[0].x, y: p.y - raw[0].y }));
  let A = 0, cx = 0, cy = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const cross = pts[j].x * pts[i].y - pts[i].x * pts[j].y;
    A += cross;
    cx += (pts[j].x + pts[i].x) * cross;
    cy += (pts[j].y + pts[i].y) * cross;
  }
  A /= 2;
  if (Math.abs(A) < 1e-9) return { lat: lat0, lng: ring[0].lng };
  cx /= 6 * A;
  cy /= 6 * A;
  return {
    lat: ring[0].lat + (((cy * 180) / Math.PI) / R),
    lng: ring[0].lng + (((cx * 180) / Math.PI) / R / Math.cos((lat0 * Math.PI) / 180)),
  };
}
function ptSegDistXY(p, a, b) {
  const vx = b.x - a.x, vy = b.y - a.y;
  const l2 = vx * vx + vy * vy || 1e-9;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / l2));
  return Math.hypot(p.x - (a.x + vx * t), p.y - (a.y + vy * t));
}
function segSegDistXY(a, b, c, d) {
  return Math.min(ptSegDistXY(a, c, d), ptSegDistXY(b, c, d), ptSegDistXY(c, a, b), ptSegDistXY(d, a, b));
}
async function featuresIn(bbox, layer) {
  const { tx0, tx1, ty0, ty1 } = tileRange(bbox);
  const out = [];
  for (let tx = tx0; tx <= tx1; tx++) {
    for (let ty = ty0; ty <= ty1; ty++) {
      const tile = await getTile(tx, ty);
      if (!tile) continue;
      for (const f of tile.layers.get(layer) ?? []) {
        const rings = f.parts.map((part) => part.map(([lx, ly]) => conv(tx, ty, lx, ly, tile.extent)));
        out.push({ ...f, tile: `${tx}/${ty}`, rings });
      }
    }
  }
  return out;
}
function bboxOfNodes(nodes) {
  return [
    Math.min(...nodes.map((n) => n.lat)), Math.min(...nodes.map((n) => n.lon)),
    Math.max(...nodes.map((n) => n.lat)), Math.max(...nodes.map((n) => n.lon)),
  ];
}

// ---------------------------------------------------------------- Tower checks
async function towerCheck(label, osmId, sheetCentroid, areaBand, osmKey) {
  const entry = osmData.get(osmKey);
  if (!entry) { record(label, 'MISSING', 'OSM entry unavailable'); return; }
  const bbox = bboxOfNodes(entry.nodes);
  const feats = await featuresIn(bbox, 'building');
  // Prefer rings whose tile id derives from the fixture OSM id (identity is
  // the fixture), then nearest centroid among those; fall back to nearest.
  let best = null;
  let bestOverall = null;
  for (const f of feats) {
    for (const ring of f.rings) {
      if (ring.length < 3) continue;
      const c = centroidOf(ring);
      const d = havM(c, sheetCentroid);
      if (!bestOverall || d < bestOverall.d) bestOverall = { d, f, ring, c };
      if (idMatches(f.id, osmId) && (!best || d < best.d)) best = { d, f, ring, c };
    }
  }
  best = best ?? bestOverall;
  if (!best) { record(label, 'MISSING', `no building feature in covering tiles ${JSON.stringify(bbox)}`); return; }
  const area = ringAreaM2(best.ring, sheetCentroid.lat);
  const idOk = idMatches(best.f.id, osmId);
  const heightProps = {
    render_height: best.f.props.render_height, height: best.f.props.height,
    'building:levels': best.f.props['building:levels'], class: best.f.props.class, building: best.f.props.building,
  };
  const inBand = area >= areaBand[0] && area <= areaBand[1];
  const centOk = best.d <= 5;
  record(label, inBand && centOk ? 'PASS' : 'FAIL',
    `tile feature id=${best.f.id} (derived osm id=${osmIdOf(best.f.id)}, match: ${idOk}) tile=${best.f.tile} centroidDist=${best.d.toFixed(2)}m area=${area.toFixed(0)}m2 band=${areaBand} props=${JSON.stringify(heightProps)}`);
}
await towerCheck('P-WD01-B Montparnasse tile', 16406633, { lat: 48.842115, lng: 2.321979 }, [1826, 2232], 'way/16406633');
await towerCheck('T-WD01-B Mori Tower tile', 153924771, { lat: 35.660442, lng: 139.729226 }, [7291, 8911], 'way/153924771');
await towerCheck('A-WD01-A Maqam tile', 1271711154, { lat: 36.745713, lng: 3.069729 }, [0, 99999], 'way/1271711154');

// ---------------------------------------------------------------- Road checks
async function roadCheck(label, osmId, osmKey, judge) {
  const entry = osmData.get(osmKey);
  if (!entry) { record(label, 'MISSING', 'OSM entry unavailable'); return; }
  const bbox = bboxOfNodes(entry.nodes);
  const feats = await featuresIn(bbox, 'transportation');
  const byId = feats.filter((f) => idMatches(f.id, osmId));
  const mid = entry.nodes[Math.floor(entry.nodes.length / 2)];
  let nearest = null;
  for (const f of feats) {
    for (const ring of f.rings) {
      for (const p of ring) {
        const d = mid ? havM({ lat: p.lat, lng: p.lng }, { lat: mid.lat, lng: mid.lon }) : 1e9;
        if (!nearest || d < nearest.d) nearest = { d, f };
      }
    }
  }
  const hit = byId[0] ?? nearest?.f;
  // Corridor distance: drivable tile features vs the frozen OSM polyline
  // (local equirect metres). Catches merged/remapped carriageways whose
  // tile id no longer equals the OSM way id.
  const lat0 = bbox[0];
  const fixXY = entry.nodes.map((n) => localXY({ lat: n.lat, lng: n.lon }, lat0));
  const DRIVABLE_EXCLUDE = new Set(['path', 'transit', 'rail', 'ferry', 'aerialway', 'pier']);
  let corridor = Infinity;
  let corridorHit = null;
  for (const f of feats) {
    if (DRIVABLE_EXCLUDE.has(String(f.props.class ?? ''))) continue;
    for (const ring of f.rings) {
      const rxy = ring.map((p) => localXY(p, lat0));
      for (let i = 0; i < rxy.length - 1; i++) {
        for (let j = 0; j < fixXY.length - 1; j++) {
          const d = segSegDistXY(rxy[i], rxy[i + 1], fixXY[j], fixXY[j + 1]);
          if (d < corridor) { corridor = d; corridorHit = f; }
        }
        if (corridor < 1) break;
      }
      if (corridor < 1) break;
    }
    if (corridor < 1) break;
  }
  // Median node distance to the corridor feature: a merely-crossing road
  // (Foch service crossing) must not count as the corridor itself.
  let corridorMedian = Infinity;
  if (corridorHit) {
    const dists = fixXY.map((p) => {
      let m = Infinity;
      for (const ring of corridorHit.rings) {
        const rxy = ring.map((q) => localXY(q, lat0));
        for (let i = 0; i < rxy.length - 1; i++) m = Math.min(m, ptSegDistXY(p, rxy[i], rxy[i + 1]));
      }
      return m;
    }).sort((a, b) => a - b);
    corridorMedian = dists[Math.floor(dists.length / 2)] ?? Infinity;
  }
  const verdict = judge({ byId: byId.length, hit, feats: feats.length, corridor, corridorHit, corridorMedian });
  record(label, verdict.ok ? 'PASS' : 'FAIL',
    `idMatches=${byId.length} corridorDrivableDist=${corridor === Infinity ? 'none' : corridor.toFixed(1) + 'm'} corridorMedianNodeDist=${corridorMedian === Infinity ? 'none' : corridorMedian.toFixed(1) + 'm'} corridorHitId=${corridorHit?.id} nearestDist=${nearest ? nearest.d.toFixed(1) + 'm' : 'none'} hitId=${hit?.id} tile=${hit?.tile} props=${JSON.stringify(hit?.props ?? {})} :: ${verdict.detail}`);
}
await roadCheck('P-WD01-C width tile', 583429791, 'way/583429791', ({ byId, hit }) => ({
  ok: byId > 0 && String(hit?.props?.width ?? '') === '12',
  detail: `judge: transportation width prop == "12" (got ${JSON.stringify(hit?.props?.width)})`,
}));
await roadCheck('R-Flat-01 Foch tile', 366984749, 'way/366984749', ({ byId, corridorMedian }) => ({ ok: byId > 0 || corridorMedian < 5, detail: 'judge: feature present by OSM id, or drivable tile feature running along frozen line (median node dist <5m)' }));
await roadCheck('R-Flat-01 Aoyama tile', 375809334, 'way/375809334', ({ byId }) => ({ ok: byId > 0, detail: 'judge: feature present by OSM id' }));
await roadCheck('A-WD01-A built segment tile', 26020392, 'way/26020392', ({ byId }) => ({ ok: byId > 0, detail: 'judge: feature present by OSM id' }));
await roadCheck('A-WD01-A empty segment tile', 344375994, 'way/344375994', ({ byId, corridorMedian }) => ({ ok: byId > 0 || corridorMedian < 5, detail: 'judge: feature present by OSM id, or drivable tile feature running along frozen line (median node dist <5m)' }));

// ---------------------------------------------------------------- Junction checks
async function junctionCheck(label, nodeId, osmKey, armIds) {
  const entry = osmData.get(osmKey);
  const node = entry?.el;
  if (!node) { record(label, 'MISSING', 'OSM node unavailable'); return; }
  const at = { lat: node.lat, lng: node.lon };
  const pad = 0.002;
  const feats = await featuresIn([node.lat - pad, node.lon - pad, node.lat + pad, node.lon + pad], 'transportation');
  let nearPts = 0;
  const armHits = new Map();
  for (const f of feats) {
    const derived = osmIdOf(f.id);
    if (armIds.includes(derived) || armIds.includes(f.id)) armHits.set(derived, (armHits.get(derived) ?? 0) + 1);
    for (const ring of f.rings) {
      if (ring.some((p) => havM(p, at) <= 5)) nearPts++;
    }
  }
  const armsFound = armIds.filter((id) => armHits.has(id));
  record(label, nearPts >= 2 && armsFound.length >= Math.ceil(armIds.length / 2) ? 'PASS' : 'FAIL',
    `node ${nodeId} at ${node.lat},${node.lon}: road parts within 5m=${nearPts}, arm ids present=${armsFound.length}/${armIds.length} [${armIds.map((id) => `${id}:${armHits.has(id) ? 'y' : 'n'}`).join(' ')}]`);
}
await junctionCheck('P-WD01-A junction tile', 26401696, 'node/26401696', [1463069984, 34678852, 4574348]);
await junctionCheck('T-WD01-A junction tile', 291758776, 'node/291758776', [87250185, 1033129755, 1134562280, 1134562281, 1134562282, 1156909226]);
await junctionCheck('A-WD01-A junction tile', 2233227494, 'node/2233227494', [26015343, 50979636, 295263726, 297192320, 527848023, 564986163, 565774375]);

// ---------------------------------------------------------------- WD-03 park check
{
  const track = osmData.get('way/22901835');
  if (!track) record('WD-03 tile', 'MISSING', 'track OSM unavailable');
  else {
    const pts = track.nodes.map((n) => ({ lat: n.lat, lng: n.lon }));
    const bbox = bboxOfNodes(track.nodes);
    const pad = 0.008;
    const searchBox = [bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad];
    const land = await featuresIn(searchBox, 'landcover');
    const parkFeats = land.filter((f) => ['park', 'forest', 'wood'].includes(String(f.props.class ?? '')) || String(f.props.subclass ?? '') === 'park' || String(f.props.class ?? '') === 'leisure_park');
    const inRing = (pt, ring) => {
      let inside = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i].lng, yi = ring[i].lat, xj = ring[j].lng, yj = ring[j].lat;
        if ((yi > pt.lat) !== (yj > pt.lat) && pt.lng < ((xj - xi) * (pt.lat - yi)) / (yj - yi) + xi) inside = !inside;
      }
      return inside;
    };
    const probes = [pts[0], pts[Math.floor(pts.length / 2)], pts[pts.length - 1]];
    const contained = probes.map((p) => parkFeats.some((f) => f.rings.some((r) => inRing(p, r))));
    // min segment-segment distance track vs building rings (local equirect metres)
    const midLat = pts[Math.floor(pts.length / 2)].lat;
    const toXY = (p) => localXY(p, midLat);
    const txy = pts.map(toXY);
    const segSeg = (a, b, c, d) => {
      const ptSeg = (p, s, e) => {
        const vx = e.x - s.x, vy = e.y - s.y;
        const l2 = vx * vx + vy * vy || 1e-9;
        const t = Math.max(0, Math.min(1, ((p.x - s.x) * vx + (p.y - s.y) * vy) / l2));
        return Math.hypot(p.x - (s.x + vx * t), p.y - (s.y + vy * t));
      };
      return Math.min(ptSeg(a, c, d), ptSeg(b, c, d), ptSeg(c, a, b), ptSeg(d, a, b));
    };
    const buildings = await featuresIn(searchBox, 'building');
    let minD = Infinity;
    for (const f of buildings) {
      for (const ring of f.rings) {
        if (ring.length < 2) continue;
        const rxy = ring.map(toXY);
        for (let i = 0; i < txy.length - 1; i++) {
          for (let j = 0; j < rxy.length - 1; j++) {
            const d = segSeg(txy[i], txy[i + 1], rxy[j], rxy[j + 1]);
            if (d < minD) minD = d;
          }
        }
        if (minD < 1) break;
      }
      if (minD < 1) break;
    }
    const ok = contained.every(Boolean) && minD >= 75 && parkFeats.length > 0;
    record('WD-03 tile', ok ? 'PASS' : 'FAIL',
      `park landcover feats=${parkFeats.length} (props ${JSON.stringify(parkFeats[0]?.props ?? {})} id=${parkFeats[0]?.id}) track contained start/mid/end=${contained.join('/')} minBuildingDist=${minD === Infinity ? 'none-in-tiles' : minD.toFixed(1) + 'm'} (sheet proper distance 153.1m, rule >=75m)`);
  }
}

console.log('\nSUMMARY', JSON.stringify({ tilejson: tilejsonInfo, tilesFetched: tileCache.size, fails: failures.length }));
if (failures.length) {
  console.error(`\n${failures.length} FAILURES: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('ALL BP-3 CHECKS PASS');
