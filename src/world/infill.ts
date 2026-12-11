// Procedural infill buildings (extracted from chunkBuilder.ts for the build
// worker, 08 section 3.1). Pure + deterministic: same seeded output per cell
// in the worker as the old main-thread generator; generated ONCE per cell
// at assembly and cached on ChunkData (fixes the old regenerate-on-every-
// fetch behaviour).

import type { GroundPoint } from '../geo';
import { CELL_SIZE, type BuildingData, type PlaceLabel, type RoadData } from '../map-data/osm';

function distPtSeg2(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const vx = bx - ax, vz = bz - az;
  const l2 = vx * vx + vz * vz;
  if (!l2) return Math.hypot(px - ax, pz - az);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / l2));
  return Math.hypot(px - (ax + vx * t), pz - (az + vz * t));
}

function pointInPoly(x: number, y: number, poly: GroundPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function segSegIntersect(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
  const d1x = bx - ax, d1y = by - ay, d2x = dx - cx, d2y = dy - cy;
  const denom = d1x * d2y - d1y * d2x;
  if (Math.abs(denom) < 1e-12) return false; // parallel: collinear overlap is caught by endpoint-to-edge distances (=0)
  const t = ((cx - ax) * d2y - (cy - ay) * d2x) / denom;
  const u = ((cx - ax) * d1y - (cy - ay) * d1x) / denom;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

/** Exact distance between a segment and a polygon: 0 when they touch/intersect
 *  or an endpoint lies inside; else min vertex-to-segment / endpoint-to-edge. */
function segPolyDist(ax: number, ay: number, bx: number, by: number, poly: GroundPoint[]): number {
  if (pointInPoly(ax, ay, poly) || pointInPoly(bx, by, poly)) return 0;
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const ex1 = poly[j], ex2 = poly[i];
    if (segSegIntersect(ax, ay, bx, by, ex1.x, ex1.y, ex2.x, ex2.y)) return 0;
    best = Math.min(best, distPtSeg2(ex2.x, ex2.y, ax, ay, bx, by));
    best = Math.min(best, distPtSeg2(ax, ay, ex1.x, ex1.y, ex2.x, ex2.y));
    best = Math.min(best, distPtSeg2(bx, by, ex1.x, ex1.y, ex2.x, ex2.y));
  }
  return best;
}

/** True when polygons overlap: centre/vertex containment either way, or any edge crossing. */
function polysOverlap(a: GroundPoint[], b: GroundPoint[], acx: number, acy: number): boolean {
  if (pointInPoly(acx, acy, b)) return true;
  for (const p of a) if (pointInPoly(p.x, p.y, b)) return true;
  for (const p of b) if (pointInPoly(p.x, p.y, a)) return true;
  for (let i = 0, j = a.length - 1; i < a.length; j = i++) {
    for (let k = 0, l = b.length - 1; k < b.length; l = k++) {
      if (segSegIntersect(a[j].x, a[j].y, a[i].x, a[i].y, b[l].x, b[l].y, b[k].x, b[k].y)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- procedural infill
// Dense-city OSM coverage is good, but whole regions (e.g. much of Algeria's
// wilayas) have roads with almost no mapped buildings. We generate seeded,
// realistic-looking blocks along those roads so the world is built up
// everywhere you can drive. Deterministic per cell: chunkBuilder renders
// exactly the footprints OsmStore registers for collision/minimap.
export interface InfillBuilding {
  polygon: GroundPoint[]; // ground (true) metres, anchor-local
  heightM: number;
  kind: 'infill-block' | 'infill-house' | 'infill-villa';
  id: number;
  minX: number; maxX: number; minY: number; maxY: number;
}

const SETTLEMENT_CLASSES = new Set([
  'city', 'town', 'village', 'suburb', 'neighbourhood', 'quarter',
  'city_block', 'borough', 'district', 'hamlet', 'locality', 'isolated_dwelling',
]);

function settlementWeight(cls: string): number {
  switch (cls.toLowerCase()) {
    case 'city': return 1;
    case 'town': return 0.9;
    case 'borough': case 'district': return 0.85;
    case 'suburb': case 'neighbourhood': case 'quarter': case 'city_block': return 0.75;
    case 'village': return 0.6;
    case 'hamlet': return 0.35;
    default: return 0.25; // locality / isolated_dwelling / unknown place kind
  }
}

/** Seeded unit value in [0,1) from integer cell coords + salt (stable across reloads/anchors). */
function hashUnit(ix: number, iy: number, salt: number): number {
  let h = (ix * 374761393 + iy * 668265263 + salt * 974711) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function rng01(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) | 0;
    return (s >>> 0) / 4294967296;
  };
}

/**
 * Generate infill buildings for one 300 m cell from its roads, existing
 * buildings and nearby place labels. Pure + deterministic (no Date/Math.random).
 */
export function generateInfillBuildings(
  roads: RoadData[],
  existing: BuildingData[],
  places: PlaceLabel[],
  cellX: number,
  cellY: number,
  parkPolys: GroundPoint[][] = [],
): InfillBuilding[] {
  const out: InfillBuilding[] = [];
  if (!roads.length) return out;

  // --- urban intensity from nearest settlement place (city centre = densest)
  const cx = (cellX + 0.5) * CELL_SIZE;
  const cy = (cellY + 0.5) * CELL_SIZE;
  interface PlaceW { x: number; y: number; w: number }
  const settlements: PlaceW[] = [];
  for (const p of places) {
    if (p.kind !== 'place') continue;
    if (!SETTLEMENT_CLASSES.has(p.cls.toLowerCase())) continue;
    settlements.push({ x: p.world.x, y: p.world.y, w: settlementWeight(p.cls) });
  }
  let intensity = 0;
  for (const s of settlements) {
    const d = Math.hypot(cx - s.x, cy - s.y);
    const v = s.w * Math.exp(-(d * d) / (2 * 850 * 850));
    if (v > intensity) intensity = v;
  }
  // Rural fringe: even with no settlement tag nearby, roads in populated
  // countryside (e.g. Blida plain villages) should still line with houses.
  intensity = Math.max(intensity, 0.35);

  // --- candidate frontage segments (local metres)
  type Seg = { ax: number; ay: number; bx: number; by: number; half: number; cls: string; len: number };
  const segs: Seg[] = [];
  for (const r of roads) {
    const cls = r.roadClass;
    if (cls === 'motorway' || cls === 'trunk' || cls === 'motorway_link' || cls === 'trunk_link') continue;
    for (let i = 0; i < r.pts.length - 1; i++) {
      const a = r.pts[i], b = r.pts[i + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 3) continue;
      segs.push({ ax: a.x, ay: a.y, bx: b.x, by: b.y, half: r.widthM / 2, cls, len });
    }
  }
  if (!segs.length) return out;

  // --- Route C corridor/park guards (handoff 26): a SEPARATE all-roads list
  // including motorway/trunk/links (frontage generation above unchanged).
  // Candidates in both passes are rejected when their POLYGON (exact
  // segment-to-polygon distance, segPolyDist) comes within half-width+2.0 m
  // of any drivable centreline, or when they overlap park/wood landcover.
  const allSegs: Seg[] = [];
  for (const r of roads) {
    const pts = r.sampledPts ?? r.pts;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 3) continue;
      allSegs.push({ ax: a.x, ay: a.y, bx: b.x, by: b.y, half: r.widthM / 2, cls: r.roadClass, len });
    }
  }
  const parkBoxes = parkPolys.map((poly) => {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of poly) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    return { poly, minX, maxX, minY, maxY };
  });
  const hitsPark = (poly: GroundPoint[], cx0: number, cy0: number, minX: number, maxX: number, minY: number, maxY: number): boolean => {
    for (const pb of parkBoxes) {
      if (maxX < pb.minX || minX > pb.maxX || maxY < pb.minY || minY > pb.maxY) continue;
      if (polysOverlap(poly, pb.poly, cx0, cy0)) return true;
    }
    return false;
  };
  const corridorClear = (poly: GroundPoint[], cx0: number, cy0: number, radius: number): boolean => {
    for (const s of allSegs) {
      // Centre-distance prefilter: only segments that could be within
      // half+2 of some polygon point need the exact test.
      if (distPtSeg2(cx0, cy0, s.ax, s.ay, s.bx, s.by) > s.half + 2 + radius) continue;
      if (segPolyDist(s.ax, s.ay, s.bx, s.by, poly) < s.half + 2) return false;
    }
    return true;
  };

  const distToRoad = (x: number, y: number): number => {
    let best = Infinity;
    for (const s of segs) {
      const d = distPtSeg2(x, y, s.ax, s.ay, s.bx, s.by);
      if (d < best) best = d;
    }
    return best;
  };
  const distToSeg = (x: number, y: number, s: Seg): number => distPtSeg2(x, y, s.ax, s.ay, s.bx, s.by);

  // Seed from the cell corner so neighbouring cells produce a coherent field.
  const seedX = cellX * CELL_SIZE;
  const seedY = cellY * CELL_SIZE;
  const rng = rng01(((cellX * 1000003) ^ (cellY * 9176) ^ 0x9e3779b9) | 0);

  // Per-segment accepted spans, so side buildings don't overlap each other.
  const usedSpans = new Map<number, { lo: number; hi: number; side: number }[]>();
  const placed: { minX: number; maxX: number; minY: number; maxY: number; poly: GroundPoint[] }[] = [];

  for (let si = 0; si < segs.length; si++) {
    const s = segs[si];
    const ux = (s.bx - s.ax) / s.len;
    const uy = (s.by - s.ay) / s.len;
    const nx = -uy, ny = ux; // left normal (world x east, y north)
    const spans: { lo: number; hi: number; side: number }[] = [];
    usedSpans.set(si, spans);
    // Skip highway-adjacent segments: frontage on a motorway slip reads wrong.
    if (s.cls === 'primary' || s.cls === 'secondary') {
      // still allowed, but set back deeper (handled below via classFactor)
    }
    let pos = 4 + rng() * 6;
    let guard = 0;
    while (pos < s.len - 4 && guard++ < 40) {
      const t = pos / s.len;
      const px = s.ax + ux * pos;
      const py = s.ay + uy * pos;
      // Only emit buildings whose centre lies in this cell (no cross-cell dupes).
      if (px < seedX || px >= seedX + CELL_SIZE || py < seedY || py >= seedY + CELL_SIZE) { pos += 14; continue; }

      const classFactor =
        s.cls === 'primary' ? 1.15 : s.cls === 'secondary' || s.cls === 'tertiary' ? 1 : s.cls === 'service' ? 0.55 : 0.85;
      const placeP = Math.min(1, (0.25 + intensity * 0.75) * classFactor);
      if (rng() > placeP) { pos += 10 + rng() * 14; continue; }

      const side = rng() < 0.5 ? 1 : -1;
      const u = hashUnit(cellX, cellY, si * 131 + Math.round(pos));
      // Archetype: dense core -> R+3/R+4 blocks; fringe -> low houses/villas.
      let kind: InfillBuilding['kind'];
      let floors: number;
      if (intensity > 0.55 && u < 0.72) { kind = 'infill-block'; floors = 3 + Math.floor(rng() * 3); }
      else if (intensity > 0.3 && u < 0.4) { kind = 'infill-block'; floors = 2 + Math.floor(rng() * 2); }
      else if (u < 0.55) { kind = 'infill-house'; floors = rng() < 0.75 ? 1 : 2; }
      else { kind = 'infill-villa'; floors = 1 + (rng() < 0.3 ? 1 : 0); }

      const front = kind === 'infill-block' ? 14 + rng() * 10 : kind === 'infill-house' ? 8 + rng() * 5 : 11 + rng() * 6;
      pos += front + 1.5 + rng() * 4; // advance regardless of acceptance below

      const depth = kind === 'infill-block' ? 10 + rng() * 4 : kind === 'infill-house' ? 7 + rng() * 3 : 9 + rng() * 4;
      const setback = kind === 'infill-block' ? 1.2 + rng() * 1.2 : 4 + rng() * 5;
      const off = side * (s.half + setback + depth / 2);

      // Corners in road frame (u along road, v across), slightly jittered.
      const jit = () => (rng() - 0.5) * 0.8;
      const cornersUV: [number, number][] = [
        [pos - front - 1.5, off - depth / 2],
        [pos - 1.5, off - depth / 2],
        [pos - 1.5, off + depth / 2],
        [pos - front - 1.5, off + depth / 2],
      ];
      const poly: GroundPoint[] = cornersUV.map(([uu, vv]) => ({
        x: s.ax + ux * (uu + jit()) + nx * (vv + jit()),
        y: s.ay + uy * (uu + jit()) + ny * (vv + jit()),
      }));
      const bx = poly.reduce((a, p) => a + p.x, 0) / 4;
      const by = poly.reduce((a, p) => a + p.y, 0) / 4;

      // Reject: overlapping a mapped building, or centre not clearly off-road.
      let bad = false;
      for (const eb of existing) {
        if (bx >= eb.minX - 3 && bx <= eb.maxX + 3 && by >= eb.minY - 3 && by <= eb.maxY + 3) { bad = true; break; }
        if (pointInPoly(bx, by, eb.polygon)) { bad = true; break; }
      }
      if (bad) continue;
      if (distToRoad(bx, by) < 4.5) continue;
      // Route C: exclude park/wood landcover (centre inside, or polygon overlap).
      {
        let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity;
        for (const p of poly) {
          if (p.x < pMinX) pMinX = p.x;
          if (p.x > pMaxX) pMaxX = p.x;
          if (p.y < pMinY) pMinY = p.y;
          if (p.y > pMaxY) pMaxY = p.y;
        }
        if (hitsPark(poly, bx, by, pMinX, pMaxX, pMinY, pMaxY)) continue;
      }
      for (const pp of placed) {
        if (bx >= pp.minX - 1 && bx <= pp.maxX + 1 && by >= pp.minY - 1 && by <= pp.maxY + 1) { bad = true; break; }
      }
      if (bad) continue;
      // Span overlap on the same segment/side (fronts are intervals along u).
      const lo = Math.min(...cornersUV.map((c) => c[0])), hi = Math.max(...cornersUV.map((c) => c[0]));
      if (spans.some((sp) => sp.side === side && lo < sp.hi + 1 && hi > sp.lo - 1)) continue;
      // Route C corridor: exact polygon-to-centreline clearance >= half+2m
      // against EVERY drivable road (incl. motorway/trunk/links and its own).
      {
        const radius = Math.max(...poly.map((p) => Math.hypot(p.x - bx, p.y - by)));
        if (!corridorClear(poly, bx, by, radius)) continue;
      }

      const heightM = Math.max(3, floors * 3.1 + (rng() < 0.25 ? 0.6 : 0));
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of poly) {
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      }
      placed.push({ minX, maxX, minY, maxY, poly });
      spans.push({ lo, hi, side });
      out.push({
        polygon: poly,
        heightM,
        kind,
        id: -((cellX + 1000) * 100000 + (cellY + 1000) * 1000 + out.length + 1),
        minX, maxX, minY, maxY,
      });
      if (out.length >= 260) break;
    }
    if (out.length >= 260) break;
  }

  // --- Pass 2: block-interior fill. Frontage alone leaves the middle of every
  // block green. In sparsely-mapped cells (few OSM buildings), tile the rest
  // of the cell with a jittered grid of perimeter blocks/houses aligned to
  // the dominant nearby road direction, skipping roads and mapped buildings.
  // Dense mapped cities (Paris…) skip this entirely — they already have
  // thousands of real footprints and must not be doubled.
  const mappedArea = existing.reduce(
    (a, eb) => a + Math.max(0, eb.maxX - eb.minX) * Math.max(0, eb.maxY - eb.minY),
    0,
  );
  const coverage = mappedArea / (CELL_SIZE * CELL_SIZE);
  if (coverage < 0.06 && intensity >= 0.35) {
    // Dominant road direction (length-weighted, unsigned → axial average).
    let ax = 0, ay = 0;
    for (const s of segs) {
      const dx = (s.bx - s.ax) / s.len, dy = (s.by - s.ay) / s.len;
      ax += s.len * Math.cos(2 * Math.atan2(dy, dx));
      ay += s.len * Math.sin(2 * Math.atan2(dy, dx));
    }
    const theta = 0.5 * Math.atan2(ay, ax);
    const cosT = Math.cos(theta), sinT = Math.sin(theta);
    const cell = 14; // grid pitch (m): building ~10-13m + alley/gap
    const margin = 6;
    for (let gy = seedY + margin; gy < seedY + CELL_SIZE - margin && out.length < 260; gy += cell) {
      for (let gx = seedX + margin; gx < seedX + CELL_SIZE - margin && out.length < 260; gx += cell) {
        const u = hashUnit(Math.round(gx / cell), Math.round(gy / cell), 777);
        const keepP = intensity > 0.6 ? 0.92 : intensity > 0.45 ? 0.8 : 0.66;
        if (u > keepP) continue;
        const jx = gx + (rng() - 0.5) * 4;
        const jy = gy + (rng() - 0.5) * 4;
        // Skip if any corner is on/near a road (roads cut through blocks).
        let nearRoad = false;
        for (const s of segs) {
          if (distToSeg(jx, jy, s) < s.half + 5) { nearRoad = true; break; }
        }
        if (nearRoad) continue;
        // Skip if inside/overlapping a mapped building.
        let hitMapped = false;
        for (const eb of existing) {
          if (jx > eb.minX - 7 && jx < eb.maxX + 7 && jy > eb.minY - 7 && jy < eb.maxY + 7) { hitMapped = true; break; }
        }
        if (hitMapped) continue;
        // Skip if a frontage building already sits here (bbox overlap +2m).
        let hitPlaced = false;
        for (const pp of placed) {
          if (jx > pp.minX - 2 && jx < pp.maxX + 2 && jy > pp.minY - 2 && jy < pp.maxY + 2) { hitPlaced = true; break; }
        }
        if (hitPlaced) continue;

        const kind: InfillBuilding['kind'] =
          intensity > 0.55 && u < 0.7 ? 'infill-block'
            : intensity > 0.45 && u < 0.35 ? 'infill-block'
              : u < 0.6 ? 'infill-house' : 'infill-villa';
        const floors = kind === 'infill-block'
          ? (intensity > 0.55 ? 3 + Math.floor(rng() * 3) : 2 + Math.floor(rng() * 2))
          : kind === 'infill-house' ? (rng() < 0.7 ? 1 : 2)
            : 1 + (rng() < 0.3 ? 1 : 0);
        const w = kind === 'infill-block' ? 10 + rng() * 4 : kind === 'infill-house' ? 7.5 + rng() * 3.5 : 9 + rng() * 4;
        const d = kind === 'infill-block' ? 9 + rng() * 4 : kind === 'infill-house' ? 6.5 + rng() * 3 : 8 + rng() * 4;
        const hw = w / 2, hd = d / 2;
        const cornersUV2: [number, number][] = [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]];
        const poly: GroundPoint[] = cornersUV2.map(([uu, vv]) => ({
          x: jx + uu * cosT - vv * sinT,
          y: jy + uu * sinT + vv * cosT,
        }));
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const p of poly) {
          minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
          minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
        }
        // Route C (pass 2): no infill inside park/wood landcover, and the
        // polygon must clear every drivable centreline by half+2m (exact
        // segment-to-polygon distance, all-roads list incl. trunk/motorway).
        if (hitsPark(poly, jx, jy, minX, maxX, minY, maxY)) continue;
        {
          const radius = Math.max(...poly.map((p) => Math.hypot(p.x - jx, p.y - jy)));
          if (!corridorClear(poly, jx, jy, radius)) continue;
        }
        placed.push({ minX, maxX, minY, maxY, poly });
        out.push({
          polygon: poly,
          heightM: Math.max(3, floors * 3.1 + (rng() < 0.25 ? 0.6 : 0)),
          kind,
          id: -((cellX + 1000) * 100000 + (cellY + 1000) * 1000 + out.length + 1),
          minX, maxX, minY, maxY,
        });
      }
    }
  }
  return out;
}
