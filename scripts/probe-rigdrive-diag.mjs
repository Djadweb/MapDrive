// Diagnose rigdrive attempt-1 wedges (handoff 24 evidence).
// Assembles production cells (mapped, then mapped+infill worker-style) for
// the Aoyama rig window and the Bois patch, and checks: launch segment
// identity, depth/inside at launch and wedge points, first-inside distance
// along the driven headings, and the candidate walk's segment chain.
// Compile first:
//   pnpm exec tsc src/map-data/cellAssembly.ts src/vehicle/physics.ts src/world/infill.ts --ignoreConfig --outDir .tmp-f1asm --module commonjs --target es2022 --skipLibCheck --esModuleInterop
//   (+ {"type":"commonjs"} package.json inside .tmp-f1asm/)
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { assembleCell, cellTileRange } = require('../.tmp-f1asm/map-data/cellAssembly.js');
const { GeoFrame } = require('../.tmp-f1asm/geo.js');
const { OsmStore } = require('../.tmp-f1asm/map-data/osm.js');
const { generateInfillBuildings } = require('../.tmp-f1asm/world/infill.js');

const tj = await (await fetch('https://tiles.openfreemap.org/planet', { headers: { 'User-Agent': 'MapDrive-rigdiag/1.0' }, signal: AbortSignal.timeout(30000) })).json();
const template = tj.tiles[0];
const cache = new Map();
async function getTile(z, tx, ty) {
  const k = `${z}/${tx}/${ty}`;
  if (cache.has(k)) return cache.has(k) ? cache.get(k) : null;
  const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
  const raw = { z, tx, ty, bytes: new Uint8Array(await (await fetch(url, { headers: { 'User-Agent': 'MapDrive-rigdiag/1.0' }, signal: AbortSignal.timeout(30000) })).arrayBuffer()) };
  cache.set(k, raw); return raw;
}
async function buildStores(frame, label) {
  const mapped = new OsmStore(frame);
  const withInfill = new OsmStore(frame);
  let infillTotal = 0;
  for (let cx = -2; cx <= 2; cx++) {
    for (let cy = -2; cy <= 2; cy++) {
      const range = cellTileRange(frame, cx, cy);
      const raws = [];
      for (let tx = range.tx0; tx <= range.tx1; tx++)
        for (let ty = range.ty0; ty <= range.ty1; ty++)
          raws.push(await getTile(range.z, tx, ty));
      const cell = assembleCell(frame, cx, cy, raws);
      mapped.ingestCell(cell);
      const infill = generateInfillBuildings(cell.roads, cell.buildings, cell.places, cx, cy, cell.parkPolys ?? [])
        .map((ib) => ({ id: ib.id, kind: ib.kind, heightM: ib.heightM, polygon: ib.polygon, minX: ib.minX, maxX: ib.maxX, minY: ib.minY, maxY: ib.maxY }));
      infillTotal += infill.length;
      withInfill.ingestCell({ ...cell, infill });
    }
  }
  console.log(`${label} mappedBuildings=${mapped.allBuildings().length} infill=${infillTotal} withInfillBuildings=${withInfill.allBuildings().length} segs=${mapped.allRoadSegments().length}`);
  return { mapped, withInfill };
}
function pip(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function containing(store, p) {
  return store.allBuildings().filter((b) => pip(p.x, p.y, b.polygon));
}
function segInfo(store, p, label) {
  const n = store.nearestRoad(p);
  if (!n) { console.log(`${label} nearestRoad=null`); return null; }
  const s = n.seg;
  console.log(`${label} dist=${n.dist.toFixed(2)}m tol=${n.tol.toFixed(2)} roadId=${s.roadId} derived=${Math.floor(s.roadId / 10)} class=${s.roadClass} name=${JSON.stringify(s.name)} segHeading=${s.headingDeg.toFixed(1)} a=(${s.ax.toFixed(1)},${s.ay.toFixed(1)}) b=(${s.bx.toFixed(1)},${s.by.toFixed(1)}) nearRoad=${store.isNearRoad(p)}`);
  return n;
}
function rayFirstInside(store, origin, headingDeg, maxM, label) {
  const rad = (headingDeg * Math.PI) / 180;
  const fx = Math.sin(rad), fy = Math.cos(rad);
  for (let d = 0; d <= maxM; d += 0.25) {
    const p = { x: origin.x + fx * d, y: origin.y + fy * d };
    if (store.buildingDepth(p) > 0) {
      const cs = containing(store, p);
      const b = cs[0];
      console.log(`${label} firstInsideAt=${d.toFixed(2)}m building=${b ? `id=${b.id} kind=${b.kind} heightM=${b.heightM} bbox=[${b.minX.toFixed(1)},${b.minY.toFixed(1)}..${b.maxX.toFixed(1)},${b.maxY.toFixed(1)}]` : '?'}`);
      return d;
    }
  }
  console.log(`${label} firstInsideAt=none <=${maxM}m`);
  return -1;
}

// ---------------- Rig / Aoyama window
{
  // Attempt-2 in-game frame anchor (wp0 boot) â€” cell partition/infill seeds
  // depend on frame offset, so the replica must use the game's exact frame.
  const frame = new GeoFrame(139.7299526, 35.6745373, 1);
  const { mapped, withInfill } = await buildStores(frame, 'rig');
  const interpBoot = { x: 0, y: 0 };
  const launchLL = { lat: 35.67452285232277, lng: 139.72987482518053 };
  const launch = frame.groundFromLngLat(launchLL.lng, launchLL.lat);
  const wedgeLL = { lat: 35.674502477970954, lng: 139.7298114762228 };
  const wedge = frame.groundFromLngLat(wedgeLL.lng, wedgeLL.lat);
  console.log(`rigInterpBootGround=${JSON.stringify(interpBoot)} launchGround=(${launch.x.toFixed(2)},${launch.y.toFixed(2)}) wedgeGround=(${wedge.x.toFixed(2)},${wedge.y.toFixed(2)})`);
  console.log(`rigLaunchOffsetFromInterp=${Math.hypot(launch.x, launch.y).toFixed(2)}m`);
  for (const [nm, store] of [['mapped', mapped], ['infill', withInfill]]) {
    console.log(`rig[${nm}] launch inside=${store.insideBuilding(launch)} depth=${store.buildingDepth(launch).toFixed(2)} wedge inside=${store.insideBuilding(wedge)} depth=${store.buildingDepth(wedge).toFixed(2)}`);
    segInfo(store, launch, `rig[${nm}] launchSeg`);
    segInfo(store, interpBoot, `rig[${nm}] interpBootSeg`);
    rayFirstInside(store, launch, 250, 30, `rig[${nm}] rayFromLaunch hdg250`);
  }
  // Attempt-2 wedge (waypoint pursuit, uncapped): point + heading 245.2
  {
    const w2LL = { lat: 35.6742397244985, lng: 139.72886988858508 };
    const w2 = frame.groundFromLngLat(w2LL.lng, w2LL.lat);
    console.log(`rigWedge2Ground=(${w2.x.toFixed(2)},${w2.y.toFixed(2)})`);
    for (const [nm, store] of [['mapped', mapped], ['infill', withInfill]]) {
      console.log(`rigWedge2[${nm}] inside=${store.insideBuilding(w2)} depth=${store.buildingDepth(w2).toFixed(2)}`);
      segInfo(store, w2, `rigWedge2[${nm}] seg`);
      rayFirstInside(store, w2, 245.2, 30, `rigWedge2[${nm}] ray hdg245.2`);
      const rad = (245.2 * Math.PI) / 180;
      const ahead = { x: w2.x + Math.sin(rad) * 2, y: w2.y + Math.cos(rad) * 2 };
      console.log(`rigWedge2[${nm}] ahead2m inside=${store.insideBuilding(ahead)} depth=${store.buildingDepth(ahead).toFixed(2)} containing=${JSON.stringify(containing(store, ahead).map((b) => ({ id: b.id, kind: b.kind, heightM: b.heightM })))}`);
    }
  }
  // Wedge2 roadlock ray: isNearRoad / nearest dist along heading 245.2 from wedge2
  {
    const w2 = frame.groundFromLngLat(139.72886988858508, 35.6742397244985);
    const rad = (245.2 * Math.PI) / 180;
    const fx = Math.sin(rad), fy = Math.cos(rad);
    let firstOff = -1;
    for (let d = 0; d <= 40; d += 0.5) {
      const p = { x: w2.x + fx * d, y: w2.y + fy * d };
      const n = mapped.nearestRoad(p);
      const near = mapped.isNearRoad(p);
      if (!near && firstOff < 0) firstOff = d;
      if (d % 2 === 0) console.log(`rigWedge2ray ${d}m nearRoad=${near} nearestDist=${n ? n.dist.toFixed(2) : 'null'} derived=${n ? Math.floor(n.seg.roadId / 10) : '-'} tol=${n ? n.tol.toFixed(1) : '-'}`);
    }
    console.log(`rigWedge2ray firstOffRoadAt=${firstOff < 0 ? 'none <=40m' : firstOff.toFixed(1) + 'm'}`);
    // Candidate seg headings sorted by along around wedge (along~205)
    const runStart2 = frame.groundFromLngLat(139.7310418, 35.6747763);
    const runEnd2 = frame.groundFromLngLat(139.7242124, 35.6727572);
    const vx2 = runEnd2.x - runStart2.x, vy2 = runEnd2.y - runStart2.y;
    const L2 = Math.hypot(vx2, vy2);
    const nearSegs = mapped.allRoadSegments()
      .filter((s) => Math.floor(s.roadId / 10) === 390852614)
      .map((s) => ({ along: ((s.ax - runStart2.x) * vx2 + (s.ay - runStart2.y) * vy2) / L2, heading: s.headingDeg, ax: s.ax, ay: s.ay }))
      .filter((s) => s.along > 180 && s.along < 260)
      .sort((a, b) => a.along - b.along);
    const seenH = new Set();
    for (const s of nearSegs) {
      const k = `${Math.round(s.along / 5)}`;
      if (seenH.has(k)) continue;
      seenH.add(k);
      console.log(`rigWalkSeg along~${s.along.toFixed(0)}m heading=${s.heading.toFixed(1)}`);
    }
  }
  // Walk-centreline clearance in infill store: depth at candidate chain
  // points (deduped seg endpoints sorted by along) + segment midpoints.
  {
    const rs = frame.groundFromLngLat(139.7310418, 35.6747763);
    const re = frame.groundFromLngLat(139.7242124, 35.6727572);
    const vx = re.x - rs.x, vy = re.y - rs.y;
    const L = Math.hypot(vx, vy);
    const seen = new Map();
    for (const s of withInfill.allRoadSegments().filter((x) => Math.floor(x.roadId / 10) === 390852614)) {
      for (const p of [{ x: s.ax, y: s.ay }, { x: s.bx, y: s.by }]) {
        const key = `${Math.round(p.x / 2)},${Math.round(p.y / 2)}`;
        if (!seen.has(key)) seen.set(key, { x: p.x, y: p.y, along: ((p.x - rs.x) * vx + (p.y - rs.y) * vy) / L });
      }
    }
    const pts = [...seen.values()].filter((p) => p.along >= 100 && p.along <= 420).sort((a, b) => a.along - b.along);
    let firstInsideAlong = -1, insideCount = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      const samples = b ? [a, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, along: (a.along + b.along) / 2 }] : [a];
      for (const p of samples) {
        if (withInfill.buildingDepth(p) > 0) {
          if (firstInsideAlong < 0) firstInsideAlong = p.along;
          insideCount++;
        }
      }
    }
    console.log(`rigWalkClearance[infill] chainPts=${pts.length} firstInsideAlong=${firstInsideAlong < 0 ? 'none' : firstInsideAlong.toFixed(1) + 'm'} insideSamples=${insideCount}`);
    // Also: clearance of walk points to nearest building polygon edge (depth==0 points only): min dist to any building edge along window
    // (cheap approx: nearestRoad-style scan skipped; report firstInside only)
  }
  // Candidate segment chain along run start->end (contiguity, mapped store)
  const runStart = frame.groundFromLngLat(139.7310418, 35.6747763);
  const runEnd = frame.groundFromLngLat(139.7242124, 35.6727572);
  const vx = runEnd.x - runStart.x, vy = runEnd.y - runStart.y;
  const L = Math.hypot(vx, vy);
  const segs = mapped.allRoadSegments().filter((s) => Math.floor(s.roadId / 10) === 390852614);
  const spans = segs.map((s) => {
    const a = ((s.ax - runStart.x) * vx + (s.ay - runStart.y) * vy) / L;
    const b = ((s.bx - runStart.x) * vx + (s.by - runStart.y) * vy) / L;
    return [Math.min(a, b), Math.max(a, b)];
  }).sort((x, y) => x[0] - y[0]);
  let maxGap = 0, gapAt = null;
  let covered = -Infinity;
  for (const [a, b] of spans) {
    if (a > covered && covered !== -Infinity && a - covered > maxGap) { maxGap = a - covered; gapAt = covered; }
    covered = Math.max(covered, b);
  }
  console.log(`rig candidate derived=390852614 segs=${segs.length} chainSpan=${spans.length ? spans[0][0].toFixed(1) + '..' + spans[spans.length - 1][1].toFixed(1) : 'none'} maxGapAlong=${maxGap.toFixed(2)}m at=${gapAt === null ? '-' : gapAt.toFixed(1) + 'm'} runLen=${L.toFixed(1)}m`);
  // Ordered walk waypoints: candidate seg endpoints deduped, sorted by along, sampled every ~25m in window 100..420
  {
    const seen = new Map();
    for (const s of segs) {
      for (const p of [{ x: s.ax, y: s.ay }, { x: s.bx, y: s.by }]) {
        const key = `${Math.round(p.x / 2)},${Math.round(p.y / 2)}`;
        if (!seen.has(key)) {
          const along = ((p.x - runStart.x) * vx + (p.y - runStart.y) * vy) / L;
          const lat = Math.abs((p.x - runStart.x) * vy - (p.y - runStart.y) * vx) / L;
          seen.set(key, { x: p.x, y: p.y, along, lat });
        }
      }
    }
    const pts = [...seen.values()].filter((p) => p.along >= 100 && p.along <= 420).sort((a, b) => a.along - b.along);
    const picked = [];
    let lastAlong = -Infinity;
    for (const p of pts) {
      if (p.along - lastAlong >= 25 || picked.length === 0) { picked.push(p); lastAlong = p.along; }
    }
    const wps = picked.map((p) => {
      const ll = frame.lngLatFromGround(p);
      return { along: Math.round(p.along), latOffChord: Math.round(p.lat * 10) / 10, lat: Math.round(ll.lat * 1e7) / 1e7, lng: Math.round(ll.lng * 1e7) / 1e7 };
    });
    console.log(`rigWalkWaypoints=${JSON.stringify(wps)}`);
  }
  // Window-start walk point: candidate segment point nearest along=110 on run line, lateral offset of chain from chord at along 110/410
  for (const along of [0, 110, 200, 300, 410, 658]) {
    const px = runStart.x + (vx / L) * along, py = runStart.y + (vy / L) * along;
    const n = mapped.nearestRoad({ x: px, y: py });
    console.log(`rig chordAlong=${along}m nearestSegDist=${n ? n.dist.toFixed(2) + 'm derived=' + Math.floor(n.seg.roadId / 10) + ' class=' + n.seg.roadClass + ' tol=' + n.tol.toFixed(1) : 'null'}`);
  }
}

// ---------------- Bois patch
{
  const frame = new GeoFrame(2.4259209, 48.8241494, 1);
  const { mapped, withInfill } = await buildStores(frame, 'bois');
  const entry = { x: 0, y: 0 };
  const patchStartLL = { lat: 48.8247683, lng: 2.4260187 };
  const patchEndLL = { lat: 48.8251869, lng: 2.4283910 };
  const patchStart = frame.groundFromLngLat(patchStartLL.lng, patchStartLL.lat);
  const patchEnd = frame.groundFromLngLat(patchEndLL.lng, patchEndLL.lat);
  const wedgeLL = { lat: 48.8243125045588, lng: 2.426302368486039 };
  const wedge = frame.groundFromLngLat(wedgeLL.lng, wedgeLL.lat);
  const patchLen = Math.hypot(patchEnd.x - patchStart.x, patchEnd.y - patchStart.y);
  const patchBearing = ((Math.atan2(patchEnd.x - patchStart.x, patchEnd.y - patchStart.y) * 180) / Math.PI + 360) % 360;
  const entryToPatchStartBearing = ((Math.atan2(patchStart.x - entry.x, patchStart.y - entry.y) * 180) / Math.PI + 360) % 360;
  console.log(`bois entryGround=${JSON.stringify(entry)} patchStart=(${patchStart.x.toFixed(1)},${patchStart.y.toFixed(1)}) patchEnd=(${patchEnd.x.toFixed(1)},${patchEnd.y.toFixed(1)}) patchLen=${patchLen.toFixed(1)}m patchBearing=${patchBearing.toFixed(1)} entryToPatchStartBearing=${entryToPatchStartBearing.toFixed(1)} wedge=(${wedge.x.toFixed(1)},${wedge.y.toFixed(1)})`);
  for (const [nm, store] of [['mapped', mapped], ['infill', withInfill]]) {
    console.log(`bois[${nm}] wedge inside=${store.insideBuilding(wedge)} depth=${store.buildingDepth(wedge).toFixed(2)} entry inside=${store.insideBuilding(entry)}`);
    segInfo(store, wedge, `bois[${nm}] wedgeSeg`);
    segInfo(store, entry, `bois[${nm}] entrySeg`);
    rayFirstInside(store, entry, 57, 60, `bois[${nm}] rayEntry hdg57 (attempt1 line)`);
    rayFirstInside(store, patchStart, patchBearing, patchLen, `bois[${nm}] rayPatchLine`);
    rayFirstInside(store, entry, entryToPatchStartBearing, 90, `bois[${nm}] rayEntryToPatchStart`);
    // clearance along patch line (nearest road dist every 10m)
    let minClear = Infinity, minAt = null;
    const vx = patchEnd.x - patchStart.x, vy = patchEnd.y - patchStart.y;
    for (let d = 0; d <= patchLen; d += 10) {
      const p = { x: patchStart.x + (vx / patchLen) * d, y: patchStart.y + (vy / patchLen) * d };
      const n = store.nearestRoad(p);
      const dist = n ? n.dist : 9999;
      if (dist < minClear) { minClear = dist; minAt = d; }
    }
    console.log(`bois[${nm}] patchLineMinNearestRoadDist=${minClear.toFixed(1)}m at along=${minAt === null ? '-' : minAt.toFixed(0) + 'm'} isNearRoadAtPatchStart=${store.isNearRoad(patchStart)}`);
  }
}
// Bois clear-line search (proposal only, NOT driven): straight lines ending
// at the frozen patch end, clear of mapped+infill footprints, >=13m from
// loaded roads, length 150-230m, starts inside frozen bbox west area.
{
  const frame = new GeoFrame(2.4259209, 48.8241494, 1);
  const { withInfill } = await buildStores(frame, 'bois-search');
  const patchEnd = frame.groundFromLngLat(2.4283910, 48.8251869);
  const found = [];
  for (let sx = -60; sx <= 120 && found.length < 6; sx += 15) {
    for (let sy = -40; sy <= 200 && found.length < 6; sy += 15) {
      const start = { x: sx, y: sy };
      const len = Math.hypot(patchEnd.x - sx, patchEnd.y - sy);
      if (len < 150 || len > 230) continue;
      if (withInfill.buildingDepth(start) > 0) continue;
      let clear = true, minClear = Infinity;
      for (let d = 0; d <= len && clear; d += 2) {
        const p = { x: sx + ((patchEnd.x - sx) / len) * d, y: sy + ((patchEnd.y - sy) / len) * d };
        if (withInfill.buildingDepth(p) > 0) clear = false;
      }
      if (!clear) continue;
      for (let d = 0; d <= len && clear; d += 10) {
        const p = { x: sx + ((patchEnd.x - sx) / len) * d, y: sy + ((patchEnd.y - sy) / len) * d };
        const n = withInfill.nearestRoad(p);
        const dist = n ? n.dist : 9999;
        if (dist < minClear) minClear = dist;
        if (dist < 13) clear = false;
      }
      if (!clear) continue;
      const ll = frame.lngLatFromGround(start);
      found.push({ startLL: `${ll.lat.toFixed(7)},${ll.lng.toFixed(7)}`, lenM: Math.round(len), minRoadClearM: Math.round(minClear * 10) / 10 });
    }
  }
  console.log(`boisClearStraightCandidates=${JSON.stringify(found)}`);
}
console.log('RIGDIAG DONE');
