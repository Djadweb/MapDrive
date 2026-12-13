// Pure chunk geometry core (08 section 3.1): plain-array buckets out, no
// materials/textures/renderer — safe in the build worker. Ported from the
// old main-thread chunkBuilder.buildChunk; the main thread factory wraps
// these arrays into meshes with shared materials.

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { BuildingData, ChunkData } from '../map-data/osm';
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
  ground: GeoArrays & { centreX: number; centreZ: number };
  buckets: { name: 'road' | 'marking' | 'walk' | 'curb' | 'roof'; arrays: GeoArrays }[];
  facades: { variant: number; arrays: GeoArrays }[];
  roofProps: GeoArrays | null;
  instanced: { kind: 'tree' | 'lamp' | 'signal'; matrices: Float32Array; count: number }[];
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
      centreX: centre.x,
      centreZ: centre.z,
    };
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
    // centre dashes (skip near junctions)
    for (let i = 0; i < samples.length - 1; i++) {
      if (!ownedSegments[i]) continue;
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

  const pushBucket = (name: 'road' | 'marking' | 'walk' | 'curb' | 'roof', acc: Acc) => {
    if (!acc.empty) buckets.push({ name, arrays: acc.toArrays() });
  };
  pushBucket('road', roadAcc);
  pushBucket('marking', markAcc);
  pushBucket('walk', walkAcc);
  pushBucket('curb', curbAcc);

  // ---- buildings (mapped OSM prisms, shrunk once at assembly + infill cached on the cell)
  const roofAcc = new Acc();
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

  // ---- trees / lamps / signals (instanced)
  const byKind = (kind: string) => data.points.filter((p) => p.kind === kind);
  const trees = byKind('tree').filter((p) => hash01(p.id) < treeDensity);
  const collectMatrices = (
    list: typeof trees,
    place: (t: (typeof trees)[number]) => { pos: V3; quat: THREE.Quaternion; scale: number },
  ): Float32Array => {
    const out = new Float32Array(list.length * 16);
    const m = new THREE.Matrix4();
    list.forEach((t, i) => {
      const { pos, quat, scale } = place(t);
      m.compose(pos, quat, new THREE.Vector3(scale, scale, scale));
      m.toArray(out, i * 16);
    });
    return out;
  };
  if (trees.length) {
    const matrices = collectMatrices(trees, (t) => {
      const lp = L(t.world);
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, hash01(t.id * 7.1) * Math.PI * 2, 0));
      return { pos: new THREE.Vector3(lp.x, lp.y - 0.1, lp.z), quat: q, scale: 0.8 + hash01(t.id * 1.3) * 0.9 };
    });
    instanced.push({ kind: 'tree', matrices, count: trees.length });
  }
  const lamps = byKind('lamp');
  if (lamps.length) {
    const matrices = collectMatrices(lamps, (t) => {
      const lp = L(t.world);
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, hash01(t.id * 3.3) * Math.PI * 2, 0));
      return { pos: new THREE.Vector3(lp.x, lp.y - 0.05, lp.z), quat: q, scale: 1 };
    });
    instanced.push({ kind: 'lamp', matrices, count: lamps.length });
  }
  const signals = byKind('signal');
  if (signals.length) {
    const matrices = collectMatrices(signals, (t) => {
      const lp = L(t.world);
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), hash01(t.id) * Math.PI * 2);
      return { pos: new THREE.Vector3(lp.x, lp.y - 0.05, lp.z), quat: q, scale: 1 };
    });
    instanced.push({ kind: 'signal', matrices, count: signals.length });
  }

  if (!ground) throw new Error('ground patch missing');
  return { ground, buckets, facades, roofProps, instanced };
}

/** Instanced geometry definitions shared by worker matrices + main factory. */
export function makeInstancedGeometry(kind: 'tree-trunk' | 'tree-canopy' | 'lamp' | 'signal'): THREE.BufferGeometry {
  if (kind === 'tree-trunk') {
    const g = new THREE.CylinderGeometry(0.07, 0.13, 1.8, 5);
    g.translate(0, 0.9, 0);
    return g;
  }
  if (kind === 'tree-canopy') {
    const g = new THREE.IcosahedronGeometry(1.6, 1);
    g.scale(1, 1.25, 1);
    g.translate(0, 2.9, 0);
    return g;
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
  const pole = new THREE.CylinderGeometry(0.05, 0.07, 3.4, 6);
  pole.translate(0, 1.7, 0);
  const box = new THREE.BoxGeometry(0.32, 0.9, 0.22);
  box.translate(0, 3.1, 0);
  return mergeGeometries([pole, box])!;
}

