// Pure chunk geometry core (08 section 3.1): plain-array buckets out, no
// materials/textures/renderer — safe in the build worker. Ported from the
// old main-thread chunkBuilder.buildChunk; the main thread factory wraps
// these arrays into meshes with shared materials.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { BuildingData, ChunkData, SurfaceKind } from '../map-data/osm';
import { CELL_SIZE } from '../map-data/osm';
import type { GroundPoint } from '../geo';
import { hash01 } from './hash';
import type { InfillBuilding } from './infill';

type V3 = THREE.Vector3;

/** Ground point -> scene-local. `anchor` is the frame anchor ground point
 *  (the origin), so local coords are true-metre offsets from the anchor. */
function toLocal(w: GroundPoint, anchor: GroundPoint): V3 {
  return new THREE.Vector3(w.x - anchor.x, 0, -(w.y - anchor.y));
}

export interface GeoArrays {
  pos: Float32Array;
  norm: Float32Array;
  uv: Float32Array;
  col: Float32Array | null;
  idx: Uint32Array;
  /** Road bucket only: OSM road id per vertex, so the car can seat on the
   *  road the snap selected instead of a deck directly above it. Kept as a
   *  CPU-side Float64 (OSM ids can exceed 2^32 and 2^24), not a GPU attribute. */
  rid?: Float64Array;
}

export interface ChunkGeometry {
  ground: GeoArrays & { centreX: number; centreZ: number; paved?: boolean };
  buckets: { name: 'road' | 'marking' | 'walk' | 'curb' | 'roof' | 'storefront' | 'lot'; arrays: GeoArrays }[];
  /** Landcover / water / plaza surfaces, one merged mesh per kind. */
  surfaces: { kind: SurfaceKind; arrays: GeoArrays }[];
  facades: { variant: number; arrays: GeoArrays }[];
  roofProps: GeoArrays | null;
  instanced: {
    kind: 'tree' | 'lamp' | 'signal' | 'parked';
    matrices: Float32Array;
    count: number;
    /** Per-instance RGB tint (trees, parked cars). */
    colors?: Float32Array;
  }[];
}

// ---------------------------------------------------------------- geometry accumulator
class Acc {
  pos: number[] = [];
  norm: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  idx: number[] = [];
  rid: number[] = [];
  private vtx = 0;

  tri(a: V3, b: V3, c: V3, uvs: [number, number][], color?: [number, number, number], roadId?: number) {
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
      this.rid.push(roadId ?? -1);
    }
    this.idx.push(this.vtx, this.vtx + 1, this.vtx + 2);
    this.vtx += 3;
  }

  quad(a: V3, b: V3, c: V3, d: V3, uvs: [[number, number], [number, number], [number, number], [number, number]], color?: [number, number, number], roadId?: number) {
    this.tri(a, b, c, [uvs[0], uvs[1], uvs[2]], color, roadId);
    this.tri(a, c, d, [uvs[0], uvs[2], uvs[3]], color, roadId);
  }

  /** Flat (upward-facing) triangle with world-locked UVs; ignores winding. */
  triUp(a: V3, b: V3, c: V3, color?: [number, number, number]) {
    for (const p of [a, b, c]) {
      this.pos.push(p.x, p.y, p.z);
      this.norm.push(0, 1, 0);
      this.uv.push(p.x / 4, -p.z / 4);
      if (color) this.col.push(color[0], color[1], color[2]);
      this.rid.push(-1);
    }
    this.idx.push(this.vtx, this.vtx + 1, this.vtx + 2);
    this.vtx += 3;
  }

  quadUp(a: V3, b: V3, c: V3, d: V3, color?: [number, number, number]) {
    this.triUp(a, b, c, color);
    this.triUp(a, c, d, color);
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

  get empty(): boolean {
    return this.idx.length === 0;
  }

  toArrays(hasColor = false): GeoArrays {
    return {
      pos: Float32Array.from(this.pos),
      norm: Float32Array.from(this.norm),
      uv: Float32Array.from(this.uv),
      col: hasColor ? Float32Array.from(this.col) : null,
      idx: Uint32Array.from(this.idx),
      rid: this.rid.length ? Float64Array.from(this.rid) : undefined,
    };
  }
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

/**
 * A sampled road segment has exactly one visual owner: the cell containing its
 * midpoint. Every cell still retains the complete RoadData for physics, but a
 * neighbour never redraws this segment. Tangents are evaluated on the full
 * curve, so the shared endpoint has identical position and frame on both sides.
 */
export function roadSegmentOwnedByCell(
  cellX: number,
  cellY: number,
  anchor: GroundPoint,
  a: { x: number; z: number },
  b: { x: number; z: number },
): boolean {
  const wx = anchor.x + (a.x + b.x) / 2;
  const wy = anchor.y - (a.z + b.z) / 2;
  return Math.floor(wx / CELL_SIZE) === cellX && Math.floor(wy / CELL_SIZE) === cellY;
}

/** OSM building:colour (hex or CSS name) -> vertex tint multiplier. */
function colourTint(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const text = raw.trim();
  if (!text || text.length > 24) return null;
  try {
    const c = new THREE.Color();
    c.setStyle(text);
    if (!Number.isFinite(c.r)) return null;
    return [
      clamp01(c.r * 1.35),
      clamp01(c.g * 1.35),
      clamp01(c.b * 1.35),
    ];
  } catch {
    return null;
  }
}

function clamp01(v: number): number {
  return Math.max(0.22, Math.min(1, v));
}

// ---------------------------------------------------------------- chunk geometry
export function buildChunkGeometry(
  data: ChunkData,
  anchor: GroundPoint,
  treeDensity: number,
  heightAt: ((w: GroundPoint) => number | null) | undefined,
  facadeVariantCount: number,
): ChunkGeometry {
  const buckets: ChunkGeometry['buckets'] = [];
  const facades: ChunkGeometry['facades'] = [];
  const instanced: ChunkGeometry['instanced'] = [];
  let ground: ChunkGeometry['ground'] | null = null;
  const heightOf = (w: GroundPoint): number => (heightAt ? (heightAt(w) ?? 0) : 0);
  // y is an OFFSET above the terrain height at w (0 = on the ground).
  const L = (w: GroundPoint, y = 0): V3 => {
    const v = toLocal(w, anchor);
    v.y = heightOf(w) + y;
    return v;
  };

  // ---- ground patch (world-locked grass UVs)
  {
    const groundSize = CELL_SIZE;
    const geo = new THREE.PlaneGeometry(groundSize, groundSize, 30, 30);
    geo.rotateX(-Math.PI / 2);
    const posAttr = geo.getAttribute('position');
    const uvAttr = geo.getAttribute('uv');
    const normAttr = geo.getAttribute('normal');
    const centreW = { x: (data.cellX + 0.5) * CELL_SIZE, y: (data.cellY + 0.5) * CELL_SIZE };
    for (let i = 0; i < posAttr.count; i++) {
      const wx = posAttr.getX(i) + anchor.x;
      const wy = anchor.y - posAttr.getZ(i);
      uvAttr.setXY(i, wx / 18, wy / 18);
      // Terrain height at this vertex (world = cell centre + local offset).
      const vw = { x: centreW.x + posAttr.getX(i), y: centreW.y - posAttr.getZ(i) };
      posAttr.setY(i, heightOf(vw) - 0.15);
    }
    const centre = L(centreW);
    ground = {
      pos: Float32Array.from(posAttr.array as Float32Array),
      norm: Float32Array.from(normAttr.array as Float32Array),
      uv: Float32Array.from(uvAttr.array as Float32Array),
      col: null,
      idx: Uint32Array.from(geo.getIndex()?.array as Uint32Array),
      paved: data.buildings.length >= 25,
      centreX: centre.x,
      centreZ: centre.z,
    };
  }

  // ---- landcover / water / plaza surfaces (drawn over the base terrain)
  const surfaceAccs = new Map<SurfaceKind, Acc>();
  const urbanCell = data.buildings.length >= 25;
  for (const s of data.surfaces ?? []) {
    if (s.ring.length < 3) continue;
    const kind = s.kind;
    // Skip postage-stamp lawns in dense blocks: a 30 m garden in the middle of
    // a built-up street reads as a glitch, not a park.
    if ((kind === 'park' || kind === 'grass' || kind === 'wood' || kind === 'farmland') && s.ring.length > 2) {
      let a = 0;
      for (let i = 0, j = s.ring.length - 1; i < s.ring.length; j = i++) {
        a += s.ring[j].x * s.ring[i].y - s.ring[i].x * s.ring[j].y;
      }
      const area = Math.abs(a) / 2;
      if (area < (urbanCell ? 8000 : 120)) continue;
    }
    const yOff = kind === 'water' ? -0.55 : (kind === 'park' || kind === 'wood' || kind === 'farmland') ? 0.03 : 0.012;
    const pts = s.ring.map((p) => L(p, yOff));
    const acc = (() => {
      let a = surfaceAccs.get(kind);
      if (!a) { a = new Acc(); surfaceAccs.set(kind, a); }
      return a;
    })();
    const contour = pts.map((p) => new THREE.Vector2(p.x, p.z));
    let faces: number[][] = [];
    try { faces = THREE.ShapeUtils.triangulateShape(contour, []); } catch { faces = []; }
    if (!faces.length) continue;
    const tint = kind === 'water' ? 1 : 0.9 + hash01(s.id * 1.7) * 0.16;
    const col: [number, number, number] = [tint, tint, tint];
    const reversed = THREE.ShapeUtils.area(contour) < 0;
    for (const face of faces) {
      const tri = face.map((vi) => pts[vi]) as [V3, V3, V3];
      if (reversed) {
        acc.triUp(tri[0], tri[2], tri[1], col);
      } else {
        acc.triUp(tri[0], tri[1], tri[2], col);
      }
    }
  }

  // ---- urban ground fill: pavement around buildings so city blocks are not grass
  const lotAcc = new Acc();
  {
    const step = 4;
    const n = Math.ceil(CELL_SIZE / step);
    const x0 = data.cellX * CELL_SIZE;
    const y0 = data.cellY * CELL_SIZE;
    const paved = new Uint8Array(n * n);
    const blocked = new Uint8Array(n * n); // park/water: never pave
    const roadMask = new Uint8Array(n * n); // asphalt/sidewalk corridor
    const idx = (ix: number, iy: number) => iy * n + ix;
    // building footprints + 8 m of surrounding yard
    for (const b of data.buildings) {
      const pad = 12;
      const bx0 = Math.max(0, Math.floor((b.minX - pad - x0) / step));
      const bx1 = Math.min(n - 1, Math.floor((b.maxX + pad - x0) / step));
      const by0 = Math.max(0, Math.floor((b.minY - pad - y0) / step));
      const by1 = Math.min(n - 1, Math.floor((b.maxY + pad - y0) / step));
      for (let iy = by0; iy <= by1; iy++) {
        for (let ix = bx0; ix <= bx1; ix++) {
          const px = x0 + (ix + 0.5) * step;
          const py = y0 + (iy + 0.5) * step;
          if (pointInPoly(px, py, b.polygon)) { paved[idx(ix, iy)] = 1; continue; }
          // within pad of any edge?
          let near = false;
          for (let k = 0, j = b.polygon.length - 1; k < b.polygon.length; j = k++) {
            if (distPtSeg2(px, py, b.polygon[j].x, b.polygon[j].y, b.polygon[k].x, b.polygon[k].y) <= pad) { near = true; break; }
          }
          if (near) paved[idx(ix, iy)] = 1;
        }
      }
    }
    // never pave parks / woods / water / farmland / sand
    for (const s of data.surfaces ?? []) {
      if (!(s.kind === 'park' || s.kind === 'wood' || s.kind === 'water' || s.kind === 'farmland' || s.kind === 'sand')) continue;
      if (s.ring.length < 3) continue;
      // In a dense block, water and big woods stay; small gardens are paved
      // over (they read as random green squares between buildings).
      if (urbanCell && s.kind !== 'water' && s.kind !== 'wood') continue;
      if (s.kind !== 'water' && s.kind !== 'sand') {
        let a = 0;
        for (let i = 0, j = s.ring.length - 1; i < s.ring.length; j = i++) {
          a += s.ring[j].x * s.ring[i].y - s.ring[i].x * s.ring[j].y;
        }
        const area = Math.abs(a) / 2;
        if (area < (urbanCell ? 20000 : 120)) continue;
      }
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of s.ring) {
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      }
      const bx0 = Math.max(0, Math.floor((minX - x0) / step));
      const bx1 = Math.min(n - 1, Math.floor((maxX - x0) / step));
      const by0 = Math.max(0, Math.floor((minY - y0) / step));
      const by1 = Math.min(n - 1, Math.floor((maxY - y0) / step));
      for (let iy = by0; iy <= by1; iy++) {
        for (let ix = bx0; ix <= bx1; ix++) {
          const px = x0 + (ix + 0.5) * step;
          const py = y0 + (iy + 0.5) * step;
          if (pointInPoly(px, py, s.ring)) blocked[idx(ix, iy)] = 1;
        }
      }
    }
    // road corridor stays asphalt/sidewalk: clear a band along each road
    for (const road of data.roads) {
      const samples = (road.sampledPts ?? road.pts).map((p) => L(p));
      const clearR = road.widthM / 2 + 2.2;
      for (let i = 0; i < samples.length - 1; i++) {
        const a = samples[i], b = samples[i + 1];
        const pad = clearR;
        const bx0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - pad - x0) / step));
        const bx1 = Math.min(n - 1, Math.floor((Math.max(a.x, b.x) + pad - x0) / step));
        const by0 = Math.max(0, Math.floor((Math.min(a.z, b.z) - pad - y0) / step));
        const by1 = Math.min(n - 1, Math.floor((Math.max(a.z, b.z) + pad - y0) / step));
        for (let iy = by0; iy <= by1; iy++) {
          for (let ix = bx0; ix <= bx1; ix++) {
            const px = x0 + (ix + 0.5) * step;
            const pz = y0 + (iy + 0.5) * step;
            if (distPtSeg2(px, pz, a.x, a.z, b.x, b.z) < clearR) { paved[idx(ix, iy)] = 0; roadMask[idx(ix, iy)] = 1; }
          }
        }
      }
    }
    for (let i = 0; i < paved.length; i++) if (blocked[i]) paved[i] = 0;
    // Dense city block: pave everything not park/water/road, so block interiors
    // read as courtyards and paving instead of meadow.
    if (data.buildings.length >= 10) {
      for (let i = 0; i < paved.length; i++) {
        if (!blocked[i] && !roadMask[i]) paved[i] = 1;
      }
    }
    // greedy horizontal runs -> quads
    for (let iy = 0; iy < n; iy++) {
      let ix = 0;
      while (ix < n) {
        if (!paved[idx(ix, iy)]) { ix++; continue; }
        let end = ix;
        while (end + 1 < n && paved[idx(end + 1, iy)]) end++;
        // Keep runs short (<= 20 m): the terrain mesh is sampled every 10 m, so
        // a long flat quad would dip under the ground on a slope and vanish.
        const maxCells = 5;
        for (let s = ix; s <= end; s += maxCells) {
          const e = Math.min(end, s + maxCells - 1);
          const xa = x0 + s * step, xb = x0 + (e + 1) * step;
          const ya = y0 + iy * step, yb = y0 + (iy + 1) * step;
          const w0 = { x: xa, y: ya }, w1 = { x: xb, y: ya }, w2 = { x: xb, y: yb }, w3 = { x: xa, y: yb };
          const tint = 0.9 + hash01(Math.round(xa * 3.1 + ya * 7.7)) * 0.12;
          const col: [number, number, number] = [tint, tint * 0.995, tint * 0.985];
          lotAcc.quadUp(L(w0, 0.05), L(w3, 0.05), L(w2, 0.05), L(w1, 0.05), col);
        }
        ix = end + 1;
      }
    }
  }

  // ---- roads
  const roadAcc = new Acc();
  const markAcc = new Acc();
  const walkAcc = new Acc();
  const curbAcc = new Acc();
  // Shared assembly samples (A3) when present; curvePoints fallback otherwise.
  const roadCurves = data.roads.map((r) => ({
    road: r,
    samples: r.sampledPts && r.sampledPts.length >= 2
      ? r.sampledPts.map((p) => L(p))
      : curvePoints(r.pts.map((p) => L(p))),
  }));

  // Junction points: road endpoints landing near another road. The expanded
  // assembly repeats the same junction in many cells, so dedupe by 3D point
  // and draw the patch only in its owning cell. Different-height bridge
  // junctions deliberately survive the dedupe.
  const junctionMap = new Map<string, { p: V3; radius: number }>();
  for (const { road, samples } of roadCurves) {
    for (const end of [samples[0], samples[samples.length - 1]]) {
      for (const other of roadCurves) {
        // Other sampled parts of the same OSM way (including a repeated MVT
        // feature) are the same road, not a junction with itself.
        if (other.road.id === road.id && other.road.bridge === road.bridge) continue;
        for (let i = 0; i < other.samples.length - 1; i++) {
          const a = other.samples[i], b = other.samples[i + 1];
          if (distPtSeg2(end.x, end.z, a.x, a.z, b.x, b.z) < 3) {
            const key = `${end.x.toFixed(2)},${end.y.toFixed(2)},${end.z.toFixed(2)}`;
            const radius = Math.max(road.widthM, other.road.widthM) / 2 + 2;
            const prior = junctionMap.get(key);
            if (prior) prior.radius = Math.max(prior.radius, radius);
            else junctionMap.set(key, { p: end.clone(), radius });
            break;
          }
        }
      }
    }
  }
  const allJunctionPts = [...junctionMap.values()];
  const junctionPts = allJunctionPts.filter((j) => {
    const wx = anchor.x + j.p.x, wy = anchor.y - j.p.z;
    return Math.floor(wx / CELL_SIZE) === data.cellX && Math.floor(wy / CELL_SIZE) === data.cellY;
  });
  const nearJunction = (p: V3) => allJunctionPts.some((j) => Math.hypot(p.x - j.p.x, p.z - j.p.z) < j.radius + 3);

  // Overlapping source MVTs can repeat the same OSM part inside ONE cell.
  // Claim by signed road id + exact segment endpoints so genuine different
  // roads/parts and bridge/lower-road pairs survive, but identical ribbons
  // cannot be emitted twice.
  const claimedRoadSegments = new Set<string>();
  for (const { road, samples } of roadCurves) {
    const ownedSegments = samples.map((a, i) => {
      if (i + 1 >= samples.length) return false;
      const b = samples[i + 1];
      if (!roadSegmentOwnedByCell(data.cellX, data.cellY, anchor, a, b)) return false;
      const signedId = road.bridge ? -road.id : road.id;
      const key = `${signedId}:${a.x.toFixed(4)},${a.z.toFixed(4)}:${b.x.toFixed(4)},${b.z.toFixed(4)}`;
      if (claimedRoadSegments.has(key)) return false;
      claimedRoadSegments.add(key);
      return true;
    });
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
      roadId?: number,
    ) => {
      for (let i = 0; i < samples.length - 1; i++) {
        if (!ownedSegments[i]) continue;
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
        ], undefined, roadId);
      }
    };

    // asphalt ribbon; negative id marks a bridge/above-grade ribbon
    strip(roadAcc, 0.02, -half, road.widthM, 6, 0, road.bridge ? -road.id : road.id);
    // edge lines
    strip(markAcc, 0.035, -half + 0.18, 0.12, 6);
    strip(markAcc, 0.035, half - 0.3, 0.12, 6);
    // Lane paint: centre line (two-way) + one dashed divider per internal lane.
    const lanes = Math.max(1, Math.min(8, road.lanes || 2));
    const dividers: number[] = [];
    if (!road.oneway && lanes >= 2) dividers.push(0);
    if (lanes >= 3) {
      for (let li = 1; li < lanes; li++) {
        const off = -half + (road.widthM * li) / lanes;
        if (Math.abs(off) < 0.35) continue; // centre already drawn
        dividers.push(off);
      }
    }
    {
      for (const off of dividers) {
        const w = Math.abs(off) < 0.01 ? 0.075 : 0.06;
        for (let i = 0; i < samples.length - 1; i++) {
          if (!ownedSegments[i]) continue;
          const segLen = cum[i + 1] - cum[i];
          if (segLen === 0) continue;
          const dashStart = Math.floor(cum[i] / 8) * 8;
          if (cum[i] < dashStart + 4 && cum[i + 1] > dashStart && !nearJunction(samples[i])) {
            const f0 = frameAt(samples, i);
            const f1 = frameAt(samples, i + 1);
            const a = new THREE.Vector3(f0.p.x + f0.nx * (off - w), f0.p.y + 0.04, f0.p.z + f0.nz * (off - w));
            const b = new THREE.Vector3(f0.p.x + f0.nx * (off + w), f0.p.y + 0.04, f0.p.z + f0.nz * (off + w));
            const c = new THREE.Vector3(f1.p.x + f1.nx * (off + w), f1.p.y + 0.04, f1.p.z + f1.nz * (off + w));
            const d = new THREE.Vector3(f1.p.x + f1.nx * (off - w), f1.p.y + 0.04, f1.p.z + f1.nz * (off - w));
            markAcc.quad(a, b, c, d, [[0, 0], [1, 0], [1, 1], [0, 1]]);
          }
        }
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

  // ---- zebra crossings on each approach to an owned junction
  for (const { road, samples } of roadCurves) {
    if (road.roadClass === 'motorway' || road.roadClass === 'trunk') continue;
    for (const endIdx of [0, samples.length - 1]) {
      const segIdx = endIdx === 0 ? 0 : samples.length - 2;
      if (segIdx < 0 || !roadSegmentOwnedByCell(data.cellX, data.cellY, anchor, samples[segIdx], samples[segIdx + 1] ?? samples[segIdx])) continue;
      const end = samples[endIdx];
      for (const j of junctionPts) {
        if (Math.hypot(end.x - j.p.x, end.z - j.p.z) > 3.5) continue;
        const near = samples[endIdx === 0 ? Math.min(1, samples.length - 1) : Math.max(0, samples.length - 2)];
        let dx = end.x - near.x, dz = end.z - near.z;
        const l = Math.hypot(dx, dz);
        if (l < 0.01) continue;
        dx /= l; dz /= l;
        const nx = -dz, nz = dx;
        const half = road.widthM / 2;
        const dist = j.radius + 1.4;
        const cxw = j.p.x + dx * dist, czw = j.p.z + dz * dist;
        const barW = 0.5, gap = 0.42, along = 0.85;
        let off = -half + 0.45;
        while (off + barW <= half - 0.45) {
          const px = anchor.x + cxw + nx * off;
          const py = anchor.y - (czw + nz * off);
          const py2 = anchor.y - (czw + nz * (off + barW));
          const y = (heightOf({ x: px, y: py }) + heightOf({ x: px, y: py2 })) / 2 + 0.045;
          const a = new THREE.Vector3(cxw + nx * off - dx * along, y, czw + nz * off - dz * along);
          const b = new THREE.Vector3(cxw + nx * (off + barW) - dx * along, y, czw + nz * (off + barW) - dz * along);
          const c = new THREE.Vector3(cxw + nx * (off + barW) + dx * along, y, czw + nz * (off + barW) + dz * along);
          const d = new THREE.Vector3(cxw + nx * off + dx * along, y, czw + nz * off + dz * along);
          markAcc.quad(a, b, c, d, [[0, 0], [1, 0], [1, 1], [0, 1]]);
          off += barW + gap;
        }
        break;
      }
    }
  }

  const pushBucket = (name: 'road' | 'marking' | 'walk' | 'curb' | 'roof' | 'storefront' | 'lot', acc: Acc) => {
    if (!acc.empty) buckets.push({ name, arrays: acc.toArrays(name === 'lot' || name === 'storefront') });
  };
  pushBucket('road', roadAcc);
  pushBucket('marking', markAcc);
  pushBucket('walk', walkAcc);
  pushBucket('curb', curbAcc);

  // ---- buildings (mapped OSM prisms, shrunk once at assembly + infill cached on the cell)
  const roofAcc = new Acc();
  const storefrontAcc = new Acc();
  const facadeAccs = Array.from({ length: Math.max(1, facadeVariantCount) }, () => new Acc());
  const roofPropGeos: THREE.BufferGeometry[] = [];
  const allBuildings: { b: BuildingData | InfillBuilding; isInfill: boolean }[] = [
    ...data.buildings.map((b) => ({ b: b as BuildingData | InfillBuilding, isInfill: false })),
    ...(data.infill ?? []).map((b) => ({ b: b as BuildingData | InfillBuilding, isInfill: true })),
  ];
  for (const { b, isInfill } of allBuildings) {
    const h = b.heightM;
    // Warm Maghreb palette for infill (sand/white), existing OSM variety elsewise.
    const variant = isInfill
      ? (4 + Math.floor(hash01(b.id) * 2)) % facadeAccs.length
      : Math.floor(hash01(b.id) * facadeAccs.length) % facadeAccs.length;
    const acc = facadeAccs[variant];
    const tintBase = isInfill ? 1.0 + hash01(b.id * 3.7) * 0.22 : 0.82 + hash01(b.id * 3.7) * 0.3;
    const warm = isInfill ? 1.02 + hash01(b.id * 9.1) * 0.06 : 0.96 + hash01(b.id * 9.1) * 0.08;
    const paletteTint: [number, number, number] = [tintBase * warm, tintBase, tintBase * (2 - warm)];
    const tint: [number, number, number] = colourTint((b as BuildingData).colour) ?? paletteTint;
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
        // ground floor: glass storefront band (separate material, lit at night)
        storefrontAcc.quad(mkBot(a), mkBot(c), mk(c, bandH), mk(a, bandH),
          [[u0, 0], [u1, 0], [u1, bandH / 6], [u0, bandH / 6]],
          [Math.min(1, tintC[0] * 1.05), Math.min(1, tintC[1] * 1.02), Math.min(1, tintC[2] * 0.98)]);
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
  let roofProps: GeoArrays | null = null;
  if (roofPropGeos.length) {
    const merged = mergeGeometries(roofPropGeos);
    if (merged) {
      roofProps = {
        pos: Float32Array.from(merged.getAttribute('position').array as Float32Array),
        norm: Float32Array.from(merged.getAttribute('normal').array as Float32Array),
        uv: Float32Array.from(merged.getAttribute('uv').array as Float32Array),
        col: null,
        idx: Uint32Array.from(merged.getIndex()?.array as Uint32Array),
      };
    }
  }
  facadeAccs.forEach((acc, i) => {
    if (!acc.empty) facades.push({ variant: i, arrays: acc.toArrays(true) });
  });
  pushBucket('roof', roofAcc);

  // ---- street trees (OSM nodes + procedural boulevards), lamps, signals, parked cars
  const byKind = (kind: string) => data.points.filter((p) => p.kind === kind);
  const localGround = (x: number, z: number): number => heightOf({ x: anchor.x + x, y: anchor.y - z });
  const nearBuildingBox = (x: number, z: number, pad: number): boolean => {
    for (const b of data.buildings) {
      const wx = anchor.x + x, wy = anchor.y - z;
      if (wx > b.minX - pad && wx < b.maxX + pad && wy > b.minY - pad && wy < b.maxY + pad) return true;
    }
    return false;
  };

  const treeItems: { pos: V3; yaw: number; scale: number; tint: [number, number, number] }[] = [];
  for (const t of byKind('tree')) {
    if (hash01(t.id) >= treeDensity) continue;
    const lp = L(t.world);
    treeItems.push({
      pos: new THREE.Vector3(lp.x, lp.y - 0.1, lp.z),
      yaw: hash01(t.id * 7.1) * Math.PI * 2,
      scale: 0.75 + hash01(t.id * 1.3) * 0.7,
      tint: [0.55 + hash01(t.id * 3.1) * 0.28, 0.78 + hash01(t.id * 4.3) * 0.18, 0.42 + hash01(t.id * 5.7) * 0.22],
    });
  }
  // Boulevard trees: every ~15 m along both sides of ordinary streets, so a
  // street reads as a street even where OSM has no tree nodes.
  if (treeDensity > 0.2) {
    const stepIdx = 4; // ~16 m at the 4 m road sampling
    for (const { road, samples } of roadCurves) {
      if (road.roadClass === 'motorway' || road.roadClass === 'trunk' || road.roadClass === 'service') continue;
      const half = road.widthM / 2;
      for (let i = 2; i < samples.length - 2; i += stepIdx) {
        if (!roadSegmentOwnedByCell(data.cellX, data.cellY, anchor, samples[i], samples[i + 1])) continue;
        const f = frameAt(samples, i);
        if (nearJunction(f.p)) continue;
        for (const side of [-1, 1]) {
          const seed = Math.abs(Math.sin(f.p.x * 12.1 + f.p.z * 7.3 + side * 3.1));
          if (seed > 0.82) continue;
          const off = side * (half + 2.6);
          const x = f.p.x + f.nx * off;
          const z = f.p.z + f.nz * off;
          if (nearBuildingBox(x, z, 1.2)) continue;
          const y = localGround(x, z);
          treeItems.push({
            pos: new THREE.Vector3(x, y - 0.1, z),
            yaw: seed * Math.PI * 2,
            scale: 0.7 + seed * 0.4,
            tint: [0.52 + seed * 0.3, 0.75 + seed * 0.2, 0.4 + seed * 0.26],
          });
        }
        if (treeItems.length > 260) break;
      }
      if (treeItems.length > 260) break;
    }
  }
  if (treeItems.length) {
    const matrices = new Float32Array(treeItems.length * 16);
    const colors = new Float32Array(treeItems.length * 3);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    treeItems.forEach((t, i) => {
      q.setFromAxisAngle(up, t.yaw);
      m.compose(t.pos, q, new THREE.Vector3(t.scale, t.scale, t.scale));
      m.toArray(matrices, i * 16);
      colors[i * 3] = t.tint[0];
      colors[i * 3 + 1] = t.tint[1];
      colors[i * 3 + 2] = t.tint[2];
    });
    instanced.push({ kind: 'tree', matrices, count: treeItems.length, colors });
  }

  const lamps = byKind('lamp');
  {
    // Procedural street lighting: OSM rarely maps lamps, so place them along
    // the kerb every ~28 m so night streets have light pools.
    const lampItems: { pos: V3; yaw: number }[] = lamps.map((t) => {
      const lp = L(t.world);
      return { pos: new THREE.Vector3(lp.x, lp.y - 0.05, lp.z), yaw: hash01(t.id * 3.3) * Math.PI * 2 };
    });
    for (const { road, samples } of roadCurves) {
      if (road.roadClass === 'motorway' || road.roadClass === 'trunk') continue;
      const half = road.widthM / 2;
      const stepIdx = 7; // ~28 m
      for (let i = 3; i < samples.length - 3; i += stepIdx) {
        if (!roadSegmentOwnedByCell(data.cellX, data.cellY, anchor, samples[i], samples[i + 1])) continue;
        const f = frameAt(samples, i);
        if (nearJunction(f.p)) continue;
        const side = i % 2 === 0 ? 1 : -1;
        const off = side * (half + 1.15);
        const x = f.p.x + f.nx * off;
        const z = f.p.z + f.nz * off;
        if (nearBuildingBox(x, z, 0.7)) continue;
        const y = localGround(x, z);
        lampItems.push({
          pos: new THREE.Vector3(x, y - 0.05, z),
          yaw: Math.atan2(side * f.nz, -side * f.nx),
        });
        if (lampItems.length > 26) break;
      }
      if (lampItems.length > 26) break;
    }
    if (lampItems.length) {
      const matrices = new Float32Array(lampItems.length * 16);
      const m = new THREE.Matrix4();
      const up = new THREE.Vector3(0, 1, 0);
      lampItems.forEach((l, i) => {
        const q = new THREE.Quaternion().setFromAxisAngle(up, l.yaw);
        m.compose(l.pos, q, new THREE.Vector3(1, 1, 1));
        m.toArray(matrices, i * 16);
      });
      instanced.push({ kind: 'lamp', matrices, count: lampItems.length });
    }
  }
  const signals = byKind('signal');
  if (signals.length) {
    const matrices = new Float32Array(signals.length * 16);
    const m = new THREE.Matrix4();
    const up = new THREE.Vector3(0, 1, 0);
    signals.forEach((t, i) => {
      const lp = L(t.world);
      const q = new THREE.Quaternion().setFromAxisAngle(up, hash01(t.id) * Math.PI * 2);
      m.compose(new THREE.Vector3(lp.x, lp.y - 0.05, lp.z), q, new THREE.Vector3(1, 1, 1));
      m.toArray(matrices, i * 16);
    });
    instanced.push({ kind: 'signal', matrices, count: signals.length });
  }

  // Parked cars along the kerb: static, instanced, tinted per car.
  {
    const parked: { pos: V3; yaw: number; tint: [number, number, number] }[] = [];
    const palette: [number, number, number][] = [
      [0.72, 0.74, 0.78], [0.16, 0.2, 0.25], [0.55, 0.12, 0.14],
      [0.12, 0.28, 0.45], [0.9, 0.9, 0.88], [0.3, 0.42, 0.3],
      [0.75, 0.55, 0.2], [0.35, 0.3, 0.5], [0.28, 0.3, 0.32],
    ];
    for (const { road, samples } of roadCurves) {
      if (road.roadClass === 'motorway' || road.roadClass === 'trunk') continue;
      const half = road.widthM / 2;
      const stepIdx = 3; // ~12 m
      for (let i = 2; i < samples.length - 3; i += stepIdx) {
        if (!roadSegmentOwnedByCell(data.cellX, data.cellY, anchor, samples[i], samples[i + 1])) continue;
        const f = frameAt(samples, i);
        if (nearJunction(f.p)) continue;
        const seed = hash01(f.p.x * 7.7 + f.p.z * 13.3);
        if (seed > 0.3) continue; // ~30% of kerb slots occupied
        const side = road.oneway ? 1 : (seed < 0.15 ? -1 : 1);
        const off = side * (half - 1.15);
        const x = f.p.x + f.nx * off;
        const z = f.p.z + f.nz * off;
        if (nearBuildingBox(x, z, 0.6)) continue;
        const y = localGround(x, z);
        const yaw = Math.atan2(side > 0 ? f.tx : -f.tx, side > 0 ? f.tz : -f.tz);
        const col = palette[Math.floor(seed * 1000) % palette.length];
        parked.push({ pos: new THREE.Vector3(x, y, z), yaw, tint: col });
        if (parked.length >= 26) break;
      }
      if (parked.length >= 26) break;
    }
    if (parked.length) {
      const matrices = new Float32Array(parked.length * 16);
      const colors = new Float32Array(parked.length * 3);
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion();
      const up = new THREE.Vector3(0, 1, 0);
      parked.forEach((p, i) => {
        q.setFromAxisAngle(up, p.yaw);
        m.compose(p.pos, q, new THREE.Vector3(1, 1, 1));
        m.toArray(matrices, i * 16);
        colors[i * 3] = p.tint[0];
        colors[i * 3 + 1] = p.tint[1];
        colors[i * 3 + 2] = p.tint[2];
      });
      instanced.push({ kind: 'parked', matrices, count: parked.length, colors });
    }
  }

  // ---- surface + lot buckets
  const surfacesOut: ChunkGeometry['surfaces'] = [];
  for (const [kind, acc] of surfaceAccs) {
    if (!acc.empty) surfacesOut.push({ kind, arrays: acc.toArrays(true) });
  }
  pushBucket('lot', lotAcc);
  pushBucket('storefront', storefrontAcc);

  if (!ground) throw new Error('ground patch missing');
  return { ground, buckets, surfaces: surfacesOut, facades, roofProps, instanced };
}

/** Instanced geometry definitions shared by worker matrices + main factory. */
export function makeInstancedGeometry(
  kind: 'tree-trunk' | 'tree-canopy' | 'lamp' | 'lamp-glow' | 'lamp-pool' | 'signal' | 'car-body' | 'car-glass' | 'car-wheels',
): THREE.BufferGeometry {
  if (kind === 'tree-trunk') {
    const g = new THREE.CylinderGeometry(0.09, 0.16, 2.2, 5);
    g.translate(0, 1.1, 0);
    return g;
  }
  if (kind === 'tree-canopy') {
    // Three overlapping blobs read as a real crown instead of a lollipop.
    const parts: THREE.BufferGeometry[] = [];
    const blob = (r: number, detail: number, x: number, y: number, z: number) => {
      const g = new THREE.IcosahedronGeometry(r, detail);
      g.translate(x, y, z);
      parts.push(g);
    };
    blob(1.75, 1, 0, 3.1, 0);
    blob(1.25, 0, 1.05, 2.7, 0.45);
    blob(1.15, 0, -0.9, 2.9, -0.55);
    blob(0.95, 0, 0.2, 3.9, 0.35);
    return mergeGeometries(parts)!;
  }
  if (kind === 'lamp') {
    const pole = new THREE.CylinderGeometry(0.05, 0.08, 5.2, 6);
    pole.translate(0, 2.6, 0);
    const arm = new THREE.BoxGeometry(1.4, 0.07, 0.07);
    arm.translate(0.65, 5.1, 0);
    const head = new THREE.BoxGeometry(0.55, 0.12, 0.22);
    head.translate(1.2, 5.02, 0);
    return mergeGeometries([pole, arm, head])!;
  }
  if (kind === 'lamp-glow') {
    const g = new THREE.SphereGeometry(0.55, 8, 6);
    g.translate(1.2, 4.95, 0);
    return g;
  }
  if (kind === 'lamp-pool') {
    const g = new THREE.PlaneGeometry(13, 13);
    g.rotateX(-Math.PI / 2);
    g.translate(1.2, 0.07, 0);
    return g;
  }
  if (kind === 'signal') {
    const pole = new THREE.CylinderGeometry(0.05, 0.07, 3.4, 6);
    pole.translate(0, 1.7, 0);
    const box = new THREE.BoxGeometry(0.32, 0.9, 0.22);
    box.translate(0, 3.1, 0);
    return mergeGeometries([pole, box])!;
  }
  if (kind === 'car-body') {
    const lower = new THREE.BoxGeometry(1.78, 0.56, 4.35);
    lower.translate(0, 0.42, 0);
    const bonnet = new THREE.BoxGeometry(1.68, 0.26, 1.5);
    bonnet.translate(0, 0.78, 1.32);
    const boot = new THREE.BoxGeometry(1.68, 0.24, 1.25);
    boot.translate(0, 0.78, -1.45);
    return mergeGeometries([lower, bonnet, boot])!;
  }
  if (kind === 'car-glass') {
    const cabin = new THREE.BoxGeometry(1.58, 0.52, 2.15);
    cabin.translate(0, 1.02, -0.15);
    return cabin;
  }
  const wheel = () => {
    const g = new THREE.CylinderGeometry(0.31, 0.31, 0.22, 8);
    g.rotateZ(Math.PI / 2);
    return g;
  };
  const ws = [
    [0.82, 1.35], [-0.82, 1.35], [0.82, -1.35], [-0.82, -1.35],
  ].map(([x, z]) => {
    const g = wheel();
    g.translate(x, 0.31, z);
    return g;
  });
  return mergeGeometries(ws)!;
}




