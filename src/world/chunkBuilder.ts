import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { BuildingData, ChunkData, PlaceLabel, RoadData } from '../map-data/osm';
import type { GroundPoint } from '../geo';
import { getAsphaltTexture, getFacadeTextures, getGrassTexture, getSidewalkTexture, hash01 } from './textures';
import { CELL_SIZE } from '../map-data/osm';

type V3 = THREE.Vector3;

/** Ground point -> scene-local. `anchor` is the frame anchor ground point
 *  (the origin), so local coords are true-metre offsets from the anchor. */
function toLocal(w: GroundPoint, anchor: GroundPoint): V3 {
  return new THREE.Vector3(w.x - anchor.x, 0, -(w.y - anchor.y));
}

// ---------------------------------------------------------------- geometry accumulator
class Acc {
  pos: number[] = [];
  norm: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  idx: number[] = [];
  private vtx = 0;

  tri(a: V3, b: V3, c: V3, uvs: [number, number][], color?: [number, number, number]) {
    const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
    const vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    for (const [p, uv] of [[a, uvs[0]], [b, uvs[1]], [c, uvs[2]]] as [V3, [number, number]][]) {
      this.pos.push(p.x, p.y, p.z);
      this.norm.push(nx, ny, nz);
      this.uv.push(uv[0], uv[1]);
      if (color) this.col.push(color[0], color[1], color[2]);
    }
    this.idx.push(this.vtx, this.vtx + 1, this.vtx + 2);
    this.vtx += 3;
  }

  quad(a: V3, b: V3, c: V3, d: V3, uvs: [[number, number], [number, number], [number, number], [number, number]], color?: [number, number, number]) {
    this.tri(a, b, c, [uvs[0], uvs[1], uvs[2]], color);
    this.tri(a, c, d, [uvs[0], uvs[2], uvs[3]], color);
  }

  build(hasColor = false): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.norm, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    if (hasColor) geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geo.setIndex(this.idx);
    return geo;
  }

  get empty() { return this.idx.length === 0; }
}

// ---------------------------------------------------------------- materials (shared)
let sharedMats: {
  road: THREE.MeshStandardMaterial;
  marking: THREE.MeshStandardMaterial;
  sidewalk: THREE.MeshStandardMaterial;
  curb: THREE.MeshStandardMaterial;
  grass: THREE.MeshStandardMaterial;
  roof: THREE.MeshStandardMaterial;
  facades: THREE.MeshStandardMaterial[];
  trunk: THREE.MeshStandardMaterial;
  canopy: THREE.MeshStandardMaterial;
  lampMetal: THREE.MeshStandardMaterial;
  signalBox: THREE.MeshStandardMaterial;
} | null = null;

function materials() {
  if (sharedMats) return sharedMats;
  const road = new THREE.MeshStandardMaterial({
    map: getAsphaltTexture(),
    roughness: 0.96,
    metalness: 0,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const marking = new THREE.MeshStandardMaterial({
    color: 0xe9e9e2,
    roughness: 0.7,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
  });
  const sidewalk = new THREE.MeshStandardMaterial({
    map: getSidewalkTexture(),
    roughness: 0.95,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const curb = new THREE.MeshStandardMaterial({ color: 0xb7bbbe, roughness: 0.9 });
  const grass = new THREE.MeshStandardMaterial({ map: getGrassTexture(), roughness: 1 });
  const roof = new THREE.MeshStandardMaterial({ color: 0x5a5350, roughness: 0.95 });
  const facades = getFacadeTextures().map(
    (f) => new THREE.MeshStandardMaterial({ map: f.texture, roughness: 0.9, vertexColors: true }),
  );
  const trunk = new THREE.MeshStandardMaterial({ color: 0x5d4630, roughness: 1 });
  const canopy = new THREE.MeshStandardMaterial({ color: 0x4a6b32, roughness: 1, flatShading: true });
  const lampMetal = new THREE.MeshStandardMaterial({ color: 0x3c4147, roughness: 0.6, metalness: 0.6 });
  const signalBox = new THREE.MeshStandardMaterial({ color: 0x14161a, roughness: 0.7 });
  sharedMats = { road, marking, sidewalk, curb, grass, roof, facades, trunk, canopy, lampMetal, signalBox };
  return sharedMats;
}

// ---------------------------------------------------------------- helpers
function curvePoints(pts: V3[]): V3[] {
  if (pts.length < 3) return pts;
  const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
  const len = curve.getLength();
  const n = Math.max(2, Math.round(len / 4));
  return curve.getSpacedPoints(n);
}

function frameAt(samples: V3[], i: number): { p: V3; tx: number; tz: number; nx: number; nz: number } {
  const p = samples[i];
  const q = samples[Math.min(samples.length - 1, i + 1)];
  const o = samples[Math.max(0, i - 1)];
  let tx = q.x - o.x;
  let tz = q.z - o.z;
  const l = Math.hypot(tx, tz) || 1;
  tx /= l; tz /= l;
  return { p, tx, tz, nx: -tz, nz: tx };
}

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
      for (const pp of placed) {
        if (bx >= pp.minX - 1 && bx <= pp.maxX + 1 && by >= pp.minY - 1 && by <= pp.maxY + 1) { bad = true; break; }
      }
      if (bad) continue;
      // Span overlap on the same segment/side (fronts are intervals along u).
      const lo = Math.min(...cornersUV.map((c) => c[0])), hi = Math.max(...cornersUV.map((c) => c[0]));
      if (spans.some((sp) => sp.side === side && lo < sp.hi + 1 && hi > sp.lo - 1)) continue;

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

// Shrink a building polygon toward its centroid until it clears all roads.
function shrinkAwayFromRoads(b: BuildingData, roads: RoadData[]): BuildingData {
  let poly = b.polygon;
  for (let iter = 0; iter < 6; iter++) {
    let bad = false;
    outer: for (const r of roads) {
      const half = r.widthM / 2 + 0.4;
      for (const p of poly) {
        for (let i = 0; i < r.pts.length - 1; i++) {
          if (distPtSeg2(p.x, p.y, r.pts[i].x, r.pts[i].y, r.pts[i + 1].x, r.pts[i + 1].y) <= half) { bad = true; break outer; }
        }
      }
    }
    if (!bad) break;
    const cx = poly.reduce((s, p) => s + p.x, 0) / poly.length;
    const cy = poly.reduce((s, p) => s + p.y, 0) / poly.length;
    poly = poly.map((p) => ({ x: cx + (p.x - cx) * 0.88, y: cy + (p.y - cy) * 0.88 }));
  }
  return { ...b, polygon: poly };
}

// ---------------------------------------------------------------- chunk builder
export function buildChunk(
  data: ChunkData,
  anchor: GroundPoint,
  treeDensity: number,
  heightAt?: (w: GroundPoint) => number | null,
): THREE.Group {
  const mats = materials();
  const group = new THREE.Group();
  const heightOf = (w: GroundPoint): number => (heightAt ? (heightAt(w) ?? 0) : 0);
  // y is an OFFSET above the terrain height at w (0 = on the ground).
  const L = (w: GroundPoint, y = 0): V3 => {
    const v = toLocal(w, anchor);
    v.y = heightOf(w) + y;
    return v;
  };

  // ---- ground patch (world-locked grass UVs)
  {
    const groundSize = data.groundSize ?? CELL_SIZE;
    const geo = new THREE.PlaneGeometry(groundSize, groundSize, 30, 30);
    geo.rotateX(-Math.PI / 2);
    const posAttr = geo.getAttribute('position');
    const uvAttr = geo.getAttribute('uv');
    const centreW = data.center ?? { x: (data.cellX + 0.5) * CELL_SIZE, y: (data.cellY + 0.5) * CELL_SIZE };
    for (let i = 0; i < posAttr.count; i++) {
      const wx = posAttr.getX(i) + anchor.x;
      const wy = anchor.y - posAttr.getZ(i);
      uvAttr.setXY(i, wx / 18, wy / 18);
      // Terrain height at this vertex (world = cell centre + local offset).
      const vw = { x: centreW.x + posAttr.getX(i), y: centreW.y - posAttr.getZ(i) };
      posAttr.setY(i, heightOf(vw) - 0.15);
    }
    const centre = L(centreW);
    const mesh = new THREE.Mesh(geo, mats.grass);
    mesh.position.set(centre.x, 0, centre.z);
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // ---- roads
  const roadAcc = new Acc();
  const markAcc = new Acc();
  const walkAcc = new Acc();
  const curbAcc = new Acc();
  const roadCurves = data.roads.map((r) => ({ road: r, samples: curvePoints(r.pts.map((p) => L(p))) }));

  // Junction points: road endpoints landing near another road.
  const junctionPts: { p: V3; radius: number }[] = [];
  for (const { road, samples } of roadCurves) {
    for (const end of [samples[0], samples[samples.length - 1]]) {
      for (const other of roadCurves) {
        if (other.road === road) continue;
        for (let i = 0; i < other.samples.length - 1; i++) {
          const a = other.samples[i], b = other.samples[i + 1];
          if (distPtSeg2(end.x, end.z, a.x, a.z, b.x, b.z) < 3) {
            junctionPts.push({ p: end.clone(), radius: Math.max(road.widthM, other.road.widthM) / 2 + 2 });
            break;
          }
        }
      }
    }
  }
  const nearJunction = (p: V3) => junctionPts.some((j) => Math.hypot(p.x - j.p.x, p.z - j.p.z) < j.radius + 3);

  for (const { road, samples } of roadCurves) {
    const half = road.widthM / 2;
    const isHighway = road.roadClass === 'motorway' || road.roadClass === 'trunk';
    // cumulative lengths for UV / dash placement
    const cum: number[] = [0];
    for (let i = 1; i < samples.length; i++) cum.push(cum[i - 1] + samples[i].distanceTo(samples[i - 1]));

    const strip = (
      acc: Acc,
      y: number,
      leftOff: number,
      width: number,
      vScale: number,
      uOff = 0,
    ) => {
      for (let i = 0; i < samples.length - 1; i++) {
        const f0 = frameAt(samples, i);
        const f1 = frameAt(samples, i + 1);
        const mk = (f: ReturnType<typeof frameAt>, off: number, yy: number) =>
          new THREE.Vector3(f.p.x + f.nx * off, f.p.y + yy, f.p.z + f.nz * off);
        const a = mk(f0, leftOff, y);
        const b = mk(f0, leftOff + width, y);
        const c = mk(f1, leftOff + width, y);
        const d = mk(f1, leftOff, y);
        const u0 = (leftOff + uOff) / 6;
        const u1 = (leftOff + width + uOff) / 6;
        acc.quad(a, b, c, d, [
          [u0, cum[i] / vScale],
          [u1, cum[i] / vScale],
          [u1, cum[i + 1] / vScale],
          [u0, cum[i + 1] / vScale],
        ]);
      }
    };

    // asphalt ribbon
    strip(roadAcc, 0.02, -half, road.widthM, 6);
    // edge lines
    strip(markAcc, 0.035, -half + 0.18, 0.12, 6);
    strip(markAcc, 0.035, half - 0.3, 0.12, 6);
    // centre dashes (skip near junctions)
    for (let i = 0; i < samples.length - 1; i++) {
      const segLen = cum[i + 1] - cum[i];
      if (segLen === 0) continue;
      const dashStart = Math.floor(cum[i] / 6) * 6;
      if (cum[i] < dashStart + 3 && cum[i + 1] > dashStart && !nearJunction(samples[i])) {
        const f0 = frameAt(samples, i);
        const f1 = frameAt(samples, i + 1);
        const a = new THREE.Vector3(f0.p.x - f0.nx * 0.075, f0.p.y + 0.04, f0.p.z - f0.nz * 0.075);
        const b = new THREE.Vector3(f0.p.x + f0.nx * 0.075, f0.p.y + 0.04, f0.p.z + f0.nz * 0.075);
        const c = new THREE.Vector3(f1.p.x + f1.nx * 0.075, f1.p.y + 0.04, f1.p.z + f1.nz * 0.075);
        const d = new THREE.Vector3(f1.p.x - f1.nx * 0.075, f1.p.y + 0.04, f1.p.z - f1.nz * 0.075);
        markAcc.quad(a, b, c, d, [[0, 0], [1, 0], [1, 1], [0, 1]]);
      }
    }
    // sidewalks + curbs (not on highways)
    if (!isHighway) {
      const sw = road.roadClass === 'service' ? 1.2 : 1.8;
      strip(walkAcc, 0.06, -half - sw, sw, 3);
      strip(walkAcc, 0.06, half, sw, 3);
      strip(curbAcc, 0.1, -half - 0.18, 0.18, 3);
      strip(curbAcc, 0.1, half, 0.18, 3);
    }
  }

  // junction patches (cover ribbon overlaps with one clean asphalt disc each)
  {
    const roadAcc2 = roadAcc;
    for (const j of junctionPts) {
      const seg = 14;
      const centre = new THREE.Vector3(j.p.x, j.p.y + 0.015, j.p.z);
      const rimY = (px: number, pz: number) => heightOf({ x: anchor.x + px, y: anchor.y - pz }) + 0.015;
      for (let i = 0; i < seg; i++) {
        const a1 = (i / seg) * Math.PI * 2;
        const a2 = ((i + 1) / seg) * Math.PI * 2;
        const rx1 = j.p.x + Math.cos(a1) * j.radius, rz1 = j.p.z + Math.sin(a1) * j.radius;
        const rx2 = j.p.x + Math.cos(a2) * j.radius, rz2 = j.p.z + Math.sin(a2) * j.radius;
        const p1 = new THREE.Vector3(rx1, rimY(rx1, rz1), rz1);
        const p2 = new THREE.Vector3(rx2, rimY(rx2, rz2), rz2);
        roadAcc2.tri(centre, p2, p1, [
          [j.p.x / 6, j.p.z / 6],
          [p2.x / 6, p2.z / 6],
          [p1.x / 6, p1.z / 6],
        ]);
      }
    }
  }

  const addMesh = (acc: Acc, mat: THREE.Material, receive = true) => {
    if (acc.empty) return;
    const mesh = new THREE.Mesh(acc.build(), mat);
    mesh.receiveShadow = receive;
    group.add(mesh);
  };
  addMesh(roadAcc, mats.road);
  addMesh(markAcc, mats.marking, false);
  addMesh(walkAcc, mats.sidewalk);
  addMesh(curbAcc, mats.curb);

  // ---- buildings (mapped OSM prisms + procedural infill where OSM is bare)
  const roofAcc = new Acc();
  const facadeAccs = mats.facades.map(() => new Acc());
  const roofPropGeos: THREE.BufferGeometry[] = [];
  const infill = data.center
    ? []
    : generateInfillBuildings(data.roads, data.buildings, data.places, data.cellX, data.cellY);
  const allBuildings: (BuildingData | InfillBuilding)[] = [...data.buildings, ...infill];
  for (const rawB of allBuildings) {
    const isInfill = (rawB as InfillBuilding).kind.startsWith('infill');
    const b = isInfill ? (rawB as InfillBuilding) : shrinkAwayFromRoads(rawB as BuildingData, data.roads);
    const h = b.heightM;
    // Warm Maghreb palette for infill (sand/white), existing OSM variety elsewise.
    const variant = isInfill
      ? (4 + Math.floor(hash01(b.id) * 2)) % mats.facades.length
      : Math.floor(hash01(b.id) * mats.facades.length) % mats.facades.length;
    const acc = facadeAccs[variant];
    const tintBase = isInfill ? 1.0 + hash01(b.id * 3.7) * 0.22 : 0.82 + hash01(b.id * 3.7) * 0.3;
    const warm = isInfill ? 1.02 + hash01(b.id * 9.1) * 0.06 : 0.96 + hash01(b.id * 9.1) * 0.08;
    const tint: [number, number, number] = [tintBase * warm, tintBase, tintBase * (2 - warm)];
    const shade = (f: number): [number, number, number] => [tint[0] * f, tint[1] * f, tint[2] * f];
    const ring = b.polygon.map((p) => L(p));
    const centroid = new THREE.Vector3(
      ring.reduce((s, p) => s + p.x, 0) / ring.length,
      ring.reduce((s, p) => s + p.y, 0) / ring.length,
      ring.reduce((s, p) => s + p.z, 0) / ring.length,
    );
    const insetRing = (r: V3[], by: number) =>
      r.map((p) => {
        const dx = centroid.x - p.x;
        const dz = centroid.z - p.z;
        const d = Math.hypot(dx, dz) || 1;
        const f = Math.max(0, d - by) / d;
        return new THREE.Vector3(centroid.x - dx * f, p.y, centroid.z - dz * f);
      });

    const buildPrism = (wallRing: V3[], roofRing: V3[], height: number, tintC: [number, number, number], withParapet: boolean) => {
      const bandH = Math.min(3.2, height * 0.3);
      // Flat roof datum = average terrain height of the footprint; wall
      // bottoms follow each vertex's own terrain (sunk 0.35 m) so buildings
      // sit correctly on slopes.
      const baseY = wallRing.reduce((s, p) => s + p.y, 0) / Math.max(1, wallRing.length);
      const mkBot = (p: V3) => { const v = p.clone(); v.y = p.y - 0.35; return v; };
      let distAcc = 0;
      for (let i = 0; i < wallRing.length; i++) {
        const a = wallRing[i];
        const c = wallRing[(i + 1) % wallRing.length];
        const edgeLen = Math.hypot(c.x - a.x, c.z - a.z);
        if (edgeLen < 0.1) continue;
        const mk = (p: V3, dy: number) => { const v = p.clone(); v.y = baseY + dy; return v; };
        const u0 = distAcc / 6;
        const u1 = (distAcc + edgeLen) / 6;
        // ground-floor band (darker storefront level)
        acc.quad(mkBot(a), mkBot(c), mk(c, bandH), mk(a, bandH),
          [[u0, 0], [u1, 0], [u1, bandH / 6], [u0, bandH / 6]],
          [tintC[0] * 0.55, tintC[1] * 0.55, tintC[2] * 0.55]);
        // upper floors
        if (height > bandH + 0.1) {
          acc.quad(mk(a, bandH), mk(c, bandH), mk(c, height), mk(a, height),
            [[u0, bandH / 6], [u1, bandH / 6], [u1, height / 6], [u0, height / 6]], tintC);
        }
        distAcc += edgeLen;
      }
      // parapet rim above the roof edge
      if (withParapet) {
        const parH = height + 0.45;
        for (let i = 0; i < wallRing.length; i++) {
          const a = wallRing[i];
          const c = wallRing[(i + 1) % wallRing.length];
          const edgeLen = Math.hypot(c.x - a.x, c.z - a.z);
          if (edgeLen < 0.1) continue;
          const mk = (p: V3, dy: number) => { const v = p.clone(); v.y = baseY + dy; return v; };
          acc.quad(mk(a, height), mk(c, height), mk(c, parH), mk(a, parH),
            [[0, 0], [edgeLen / 6, 0], [edgeLen / 6, 0.45 / 6], [0, 0.45 / 6]],
            [tintC[0] * 0.75, tintC[1] * 0.75, tintC[2] * 0.75]);
        }
      }
      // roof surface
      const contour2 = roofRing.map((p) => new THREE.Vector2(p.x, p.z));
      try {
        const faces = THREE.ShapeUtils.triangulateShape(contour2, []);
        for (const face of faces) {
          const tri = face.map((vi) => {
            const p = roofRing[vi].clone();
            p.y = baseY + height;
            return p;
          }) as [V3, V3, V3];
          roofAcc.tri(tri[0], tri[2], tri[1], [
            [tri[0].x / 6, tri[0].z / 6],
            [tri[2].x / 6, tri[2].z / 6],
            [tri[1].x / 6, tri[1].z / 6],
          ]);
        }
      } catch { /* degenerate footprint */ }
    };

    buildPrism(ring, insetRing(ring, 0.35), h, tint, true);
    // Infill extras: flat roof + water tank always; solar heater on some.
    if (isInfill) {
      const tankGeo = new THREE.CylinderGeometry(0.55, 0.55, 1.1, 10);
      const tx = centroid.x + (hash01(b.id * 71.3) - 0.5) * Math.max(2, (b.maxX - b.minX) * 0.3);
      const tz = centroid.z + (hash01(b.id * 83.7) - 0.5) * Math.max(2, (b.maxY - b.minY) * 0.3);
      tankGeo.translate(tx, centroid.y + h + 0.55, tz);
      roofPropGeos.push(tankGeo);
      if (hash01(b.id * 97.1) < 0.55) {
        const panelGeo = new THREE.BoxGeometry(1.9, 0.09, 1.3);
        panelGeo.rotateX(-0.5);
        panelGeo.rotateY(hash01(b.id * 13.7) * Math.PI);
        panelGeo.translate(centroid.x - (hash01(b.id * 59.3) - 0.5) * 3, centroid.y + h + 0.75, centroid.z + (hash01(b.id * 61.7) - 0.5) * 3);
        roofPropGeos.push(panelGeo);
      }
      if (hash01(b.id * 43.9) < 0.3) {
        const acGeo = new THREE.BoxGeometry(0.85, 0.65, 0.65);
        acGeo.translate(
          centroid.x + (hash01(b.id * 31.1) - 0.5) * Math.max(2, (b.maxX - b.minX) * 0.35),
          centroid.y + h + 0.33,
          centroid.z + (hash01(b.id * 37.3) - 0.5) * Math.max(2, (b.maxY - b.minY) * 0.35),
        );
        roofPropGeos.push(acGeo);
      }
    }
    // setback tier on tall buildings
    if (h > 18) {
      const tierRing = ring.map((p) => new THREE.Vector3(centroid.x + (p.x - centroid.x) * 0.62, p.y, centroid.z + (p.z - centroid.z) * 0.62));
      buildPrism(tierRing, tierRing, h * 1.32, shade(0.92), false);
    }
    // rooftop boxes (AC units / sheds) on larger footprints
    const bboxArea = (b.maxX - b.minX) * (b.maxY - b.minY);
    if (bboxArea > 120) {
      const nBoxes = 1 + Math.floor(hash01(b.id * 5.3) * 2);
      for (let k = 0; k < nBoxes; k++) {
        const bw = 2 + hash01(b.id * (11 + k)) * 3;
        const bd = 2 + hash01(b.id * (23 + k)) * 2.5;
        const bh = 1 + hash01(b.id * (37 + k)) * 1.4;
        const bg = new THREE.BoxGeometry(bw, bh, bd);
        bg.rotateY(hash01(b.id * (41 + k)) * Math.PI);
        const ox = (hash01(b.id * (53 + k)) - 0.5) * Math.max(2, (b.maxX - b.minX) * 0.4);
        const oz = (hash01(b.id * (67 + k)) - 0.5) * Math.max(2, (b.maxY - b.minY) * 0.4);
        bg.translate(centroid.x + ox, centroid.y + h + bh / 2, centroid.z + oz);
        roofPropGeos.push(bg);
      }
    }
  }
  if (roofPropGeos.length) {
    const merged = mergeGeometries(roofPropGeos);
    if (merged) {
      const mesh = new THREE.Mesh(merged, mats.roof);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
    }
  }
  facadeAccs.forEach((acc, i) => {
    if (acc.empty) return;
    const mesh = new THREE.Mesh(acc.build(true), mats.facades[i]);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  });
  addMesh(roofAcc, mats.roof);

  // ---- trees / lamps / signals (instanced)
  const byKind = (kind: string) => data.points.filter((p) => p.kind === kind);
  const trees = byKind('tree').filter((p) => hash01(p.id) < treeDensity);
  if (trees.length) {
    const trunkGeo = new THREE.CylinderGeometry(0.07, 0.13, 1.8, 5);
    trunkGeo.translate(0, 0.9, 0);
    const canopyGeo = new THREE.IcosahedronGeometry(1.6, 1);
    canopyGeo.scale(1, 1.25, 1);
    canopyGeo.translate(0, 2.9, 0);
    const trunkMesh = new THREE.InstancedMesh(trunkGeo, mats.trunk, trees.length);
    const canopyMesh = new THREE.InstancedMesh(canopyGeo, mats.canopy, trees.length);
    canopyMesh.castShadow = true;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const e = new THREE.Euler();
    trees.forEach((t, i) => {
      const lp = L(t.world);
      const s = 0.8 + hash01(t.id * 1.3) * 0.9;
      e.set(0, hash01(t.id * 7.1) * Math.PI * 2, 0);
      q.setFromEuler(e);
      m.compose(new THREE.Vector3(lp.x, lp.y - 0.1, lp.z), q, new THREE.Vector3(s, s, s));
      trunkMesh.setMatrixAt(i, m);
      canopyMesh.setMatrixAt(i, m);
    });
    group.add(trunkMesh, canopyMesh);
  }
  const lamps = byKind('lamp');
  if (lamps.length) {
    const pole = new THREE.CylinderGeometry(0.05, 0.08, 5.2, 6);
    pole.translate(0, 2.6, 0);
    const arm = new THREE.BoxGeometry(1.4, 0.07, 0.07);
    arm.translate(0.65, 5.1, 0);
    const head = new THREE.BoxGeometry(0.55, 0.12, 0.22);
    head.translate(1.2, 5.02, 0);
    const geo = mergeGeometries([pole, arm, head])!;
    const mesh = new THREE.InstancedMesh(geo, mats.lampMetal, lamps.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const e = new THREE.Euler();
    lamps.forEach((t, i) => {
      const lp = L(t.world);
      e.set(0, hash01(t.id * 3.3) * Math.PI * 2, 0);
      q.setFromEuler(e);
      m.compose(new THREE.Vector3(lp.x, lp.y - 0.05, lp.z), q, new THREE.Vector3(1, 1, 1));
      mesh.setMatrixAt(i, m);
    });
    group.add(mesh);
  }
  const signals = byKind('signal');
  if (signals.length) {
    const pole = new THREE.CylinderGeometry(0.05, 0.07, 3.4, 6);
    pole.translate(0, 1.7, 0);
    const box = new THREE.BoxGeometry(0.32, 0.9, 0.22);
    box.translate(0, 3.1, 0);
    const geo = mergeGeometries([pole, box])!;
    const mesh = new THREE.InstancedMesh(geo, mats.signalBox, signals.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    signals.forEach((t, i) => {
      const lp = L(t.world);
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), hash01(t.id) * Math.PI * 2);
      m.compose(new THREE.Vector3(lp.x, lp.y - 0.05, lp.z), q, new THREE.Vector3(1, 1, 1));
      mesh.setMatrixAt(i, m);
    });
    group.add(mesh);
  }

  return group;
}
