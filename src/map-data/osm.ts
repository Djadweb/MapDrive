// OSM cell data types + the slim in-memory store (08 sections 3.4/3.5).
// Fetching lives in tileService.ts, assembly/infill in the build worker
// (cellAssembly.ts); this module only holds assembled cells in the current
// GeoFrame and publishes the incrementally-built road/building/place index
// that physics, traffic, minimap and labels consume. The legacy Overpass
// fetchArea path is deleted (zero callers; 08 section 3.4).

import { clamp, normalizeHeading, type GeoFrame, type GroundPoint } from '../geo';

// ---------------------------------------------------------------- types
export interface RoadData {
  id: number;
  name: string;
  roadClass: string;
  widthM: number;
  lanes: number;
  oneway: boolean;
  /** OSM bridge or positive layer: this ribbon is above grade. */
  bridge?: boolean;
  nodeIds: number[];
  /** Ground metres (anchor-local true metres) */
  pts: GroundPoint[];
  /** Catmull-Rom samples (~4 m) shared by renderer + road index (08 A3). */
  sampledPts?: GroundPoint[];
}

export interface BuildingData {
  id: number;
  kind: string;
  heightM: number;
  /** outer ring, ground metres */
  polygon: GroundPoint[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  /** OSM building:colour (hex or CSS colour name), when the tile carries one. */
  colour?: string | null;
}

/** Ground surface class drawn on top of the base terrain. */
export type SurfaceKind =
  | 'grass'
  | 'wood'
  | 'park'
  | 'sand'
  | 'rock'
  | 'farmland'
  | 'pavement'
  | 'parking'
  | 'railway'
  | 'water';

/** A landcover / landuse / water / ped-area polygon (ground metres). */
export interface GroundPoly {
  id: number;
  kind: SurfaceKind;
  ring: GroundPoint[];
}

export type PointKind = 'tree' | 'lamp' | 'signal';

export interface PointFeature {
  kind: PointKind;
  id: number;
  /** Ground point (field name kept from the pre-1b contract, 08 section 3.4) */
  world: GroundPoint;
}

export interface ChunkData {
  cellX: number;
  cellY: number;
  roads: RoadData[];
  buildings: BuildingData[];
  /** Infill buildings generated once per cell by the worker (08 B4). */
  infill: BuildingData[];
  /**
   * Park/wood landcover polygons (ground metres) decoded at assembly.
   * Worker-only input to infill generation (07 test 3 subset: no infill
   * inside park/wood); stripped from the posted payload by the worker.
   */
  parkPolys?: GroundPoint[][];
  points: PointFeature[];
  places: PlaceLabel[];
  /** Ground surfaces (parks, water, plazas, parking…) drawn over the base terrain. */
  surfaces?: GroundPoly[];
  /** GeoFrame epoch this cell was assembled in; stale epochs are discarded. */
  frameEpoch: number;
}

export interface RoadSeg {
  ax: number; ay: number; bx: number; by: number;
  tol: number;
  headingDeg: number;
  name: string;
  roadClass: string;
  /** From the parent road (traffic/one-way logic). */
  oneway: boolean;
  roadId: number;
  /** Parent road is a bridge/positive layer (above grade). */
  bridge: boolean;
}

/** A named place (city/suburb/…) or POI point extracted from the vector tiles. */
export interface PlaceLabel {
  id: number;
  name: string;
  kind: 'place' | 'poi';
  /** place: city/town/suburb/… · poi: hospital/school/… */
  cls: string;
  world: GroundPoint;
}

// ---------------------------------------------------------------- constants
export const CELL_SIZE = 300; // true metres (ground frame, 08 section 2.4)
export const FETCH_MARGIN = 130; // metres beyond the cell included in assembly
/** Data-sanity cap for junk height tags; tallest slice-city towers are ~240 m. */
export const MAX_BUILDING_HEIGHT_M = 300;

export const CLASS_WIDTH: Record<string, number> = {
  motorway: 13,
  trunk: 12,
  primary: 10,
  secondary: 9,
  tertiary: 8,
  minor: 7,
  residential: 7,
  unclassified: 6.5,
  service: 5.5,
  link: 6,
};

export function roadWidthFromTags(tags: Record<string, string>): number {
  const w = parseFloat(tags.width ?? '');
  if (Number.isFinite(w) && w > 0) return clamp(w, 3, 40);
  const lanesRaw =
    parseInt(tags.lanes ?? '', 10) ||
    (parseInt(tags['lanes:forward'] ?? '', 10) || 0) + (parseInt(tags['lanes:backward'] ?? '', 10) || 0);
  if (lanesRaw > 0) return clamp(lanesRaw * 3.2 + 1.5, 4, 40);
  return CLASS_WIDTH[tags.highway ?? ''] ?? 7;
}

function distPtSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy;
  if (len2 === 0) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * vx + (py - ay) * vy) / len2, 0, 1);
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}

function pointInRing(x: number, y: number, ring: GroundPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y;
    const xj = ring[j].x, yj = ring[j].y;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** True when segments a-b and c-d intersect (including collinear contact). */
function segmentsIntersect(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
  const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    Math.sign((qx - px) * (ry - py) - (qy - py) * (rx - px));
  const o1 = orient(ax, ay, bx, by, cx, cy);
  const o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay);
  const o4 = orient(cx, cy, dx, dy, bx, by);
  if (o1 !== o2 && o3 !== o4) return true;
  const onSeg = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    Math.min(px, qx) - 1e-9 <= rx && rx <= Math.max(px, qx) + 1e-9 &&
    Math.min(py, qy) - 1e-9 <= ry && ry <= Math.max(py, qy) + 1e-9;
  if (o1 === 0 && onSeg(ax, ay, bx, by, cx, cy)) return true;
  if (o2 === 0 && onSeg(ax, ay, bx, by, dx, dy)) return true;
  if (o3 === 0 && onSeg(cx, cy, dx, dy, ax, ay)) return true;
  if (o4 === 0 && onSeg(cx, cy, dx, dy, bx, by)) return true;
  return false;
}

/** Exact overlap of an oriented rectangle vs a simple polygon. Returns 0 when
 *  disjoint; otherwise the smaller projection overlap on the rectangle's two
 *  axes (a positive depth used for blocking and spawn-escape monotonicity). */
function rectPolygonDepth(at: GroundPoint, fx: number, fy: number, halfLen: number, halfWidth: number, poly: GroundPoint[]): number {
  const rx = -fy, ry = fx; // right-hand axis; symmetric half width
  const corners: GroundPoint[] = [
    { x: at.x + fx * halfLen + rx * halfWidth, y: at.y + fy * halfLen + ry * halfWidth },
    { x: at.x + fx * halfLen - rx * halfWidth, y: at.y + fy * halfLen - ry * halfWidth },
    { x: at.x - fx * halfLen - rx * halfWidth, y: at.y - fy * halfLen - ry * halfWidth },
    { x: at.x - fx * halfLen + rx * halfWidth, y: at.y - fy * halfLen + ry * halfWidth },
  ];
  let overlap = false;
  for (const c of corners) {
    if (pointInRing(c.x, c.y, poly)) { overlap = true; break; }
  }
  if (!overlap) {
    for (const p of poly) {
      const u = (p.x - at.x) * fx + (p.y - at.y) * fy;
      const v = (p.x - at.x) * rx + (p.y - at.y) * ry;
      if (Math.abs(u) <= halfLen && Math.abs(v) <= halfWidth) { overlap = true; break; }
    }
  }
  if (!overlap) {
    for (let i = 0; i < 4 && !overlap; i++) {
      const a = corners[i], b = corners[(i + 1) % 4];
      for (let j = 0, k = poly.length - 1; j < poly.length; k = j++) {
        if (segmentsIntersect(a.x, a.y, b.x, b.y, poly[k].x, poly[k].y, poly[j].x, poly[j].y)) {
          overlap = true;
          break;
        }
      }
    }
  }
  if (!overlap) return 0;
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const p of poly) {
    const u = (p.x - at.x) * fx + (p.y - at.y) * fy;
    const v = (p.x - at.x) * rx + (p.y - at.y) * ry;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const overlapU = Math.min(halfLen, maxU) - Math.max(-halfLen, minU);
  const overlapV = Math.min(halfWidth, maxV) - Math.max(-halfWidth, minV);
  return Math.min(overlapU, overlapV);
}

// ---------------------------------------------------------------- store
interface CellContribution {
  segs: RoadSeg[];
  buildings: BuildingData[];
  places: PlaceLabel[];
}

export class OsmStore {
  private cells = new Map<string, ChunkData>();
  private contributions = new Map<string, CellContribution>();
  private segCache: RoadSeg[] = [];
  private segDirty = true;
  private buildingList: BuildingData[] = [];
  private placeList: PlaceLabel[] = [];
  /** Current anchor-local ground frame. Replaced (with a cell clear) on travel. */
  frame: GeoFrame;

  constructor(frame: GeoFrame) {
    this.frame = frame;
  }

  /**
   * Switch to a new frame (travel/teleport). Assembled cells and the index
   * are in old-frame ground coordinates, so they are discarded; the raw
   * tile byte cache (TileService) and DEM pixels are global-keyed and kept
   * by their owners (08 section 2.3 rule 3).
   */
  setFrame(frame: GeoFrame) {
    this.frame = frame;
    this.cells.clear();
    this.contributions.clear();
    this.segCache = [];
    this.buildingList = [];
    this.placeList = [];
    this.segDirty = true;
  }

  static cellKey(cx: number, cy: number): string {
    return `${cx},${cy}`;
  }

  static cellOf(w: GroundPoint): { cx: number; cy: number } {
    return { cx: Math.floor(w.x / CELL_SIZE), cy: Math.floor(w.y / CELL_SIZE) };
  }

  getCell(cx: number, cy: number): ChunkData | undefined {
    return this.cells.get(OsmStore.cellKey(cx, cy));
  }

  hasCell(cx: number, cy: number): boolean {
    return this.cells.has(OsmStore.cellKey(cx, cy));
  }

  cellCount(): number {
    return this.cells.size;
  }

  /**
   * Ingest one assembled cell (worker result, current epoch only). Builds
   * this cell's index contribution once — infill arrives pre-generated on
   * the cell and is never regenerated here (08 section 3.4).
   */
  ingestCell(data: ChunkData): boolean {
    if (data.frameEpoch !== this.frame.epoch) return false;
    const key = OsmStore.cellKey(data.cellX, data.cellY);
    this.cells.set(key, data);
    const segs: RoadSeg[] = [];
    for (const r of data.roads) {
      const tol = r.widthM / 2 + 1.2;
      const pts = r.sampledPts && r.sampledPts.length >= 2 ? r.sampledPts : r.pts;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        segs.push({
          ax: a.x, ay: a.y, bx: b.x, by: b.y, tol,
          headingDeg: normalizeHeading((Math.atan2(b.x - a.x, b.y - a.y) * 180) / Math.PI),
          name: r.name,
          roadClass: r.roadClass,
          oneway: r.oneway,
          roadId: r.id,
          bridge: r.bridge === true,
        });
      }
    }
    this.contributions.set(key, {
      segs,
      buildings: [...data.buildings, ...(data.infill ?? [])],
      places: data.places ?? [],
    });
    this.segDirty = true;
    return true;
  }

  removeCell(key: string): boolean {
    const had = this.cells.delete(key);
    if (this.contributions.delete(key)) this.segDirty = true;
    return had;
  }

  private publishIndex() {
    const segs: RoadSeg[] = [];
    const blds: BuildingData[] = [];
    const places: PlaceLabel[] = [];
    const placeKeys = new Set<string>();
    for (const contrib of this.contributions.values()) {
      segs.push(...contrib.segs);
      blds.push(...contrib.buildings);
      for (const p of contrib.places) {
        const key = `${p.name}|${Math.round(p.world.x / 100)}|${Math.round(p.world.y / 100)}`;
        if (placeKeys.has(key)) continue;
        placeKeys.add(key);
        places.push(p);
      }
    }
    this.segCache = segs;
    this.buildingList = blds;
    this.placeList = places;
    this.segDirty = false;
  }

  private ensureIndex() {
    if (this.segDirty) this.publishIndex();
  }

  /** All named places/POIs currently loaded (deduped across tile borders). */
  allPlaces(): PlaceLabel[] {
    this.ensureIndex();
    return this.placeList;
  }

  /** Places within radius metres of a point, nearest first. */
  placesNear(w: GroundPoint, radius: number): { place: PlaceLabel; dist: number }[] {
    this.ensureIndex();
    return this.placeList
      .map((place) => ({ place, dist: Math.hypot(place.world.x - w.x, place.world.y - w.y) }))
      .filter((r) => r.dist <= radius)
      .sort((a, b) => a.dist - b.dist);
  }

  /** Nearest place (optionally restricted to place-kind), or null. */
  nearestPlace(w: GroundPoint, maxDist: number, kind?: PlaceLabel['kind']): { place: PlaceLabel; dist: number } | null {
    const near = this.placesNear(w, maxDist);
    const hit = kind ? near.find((r) => r.place.kind === kind) : near[0];
    return hit ?? null;
  }

  /** All buildings currently loaded (for chunk disposal decisions / minimap). */
  allBuildings(): BuildingData[] {
    this.ensureIndex();
    return this.buildingList;
  }

  allRoadSegments(): RoadSeg[] {
    this.ensureIndex();
    return this.segCache;
  }

  /** Nearest road segment info, or null when no road data is loaded yet. */
  nearestRoad(w: GroundPoint): { dist: number; tol: number; seg: RoadSeg } | null {
    this.ensureIndex();
    let best: { dist: number; tol: number; seg: RoadSeg } | null = null;
    for (const s of this.segCache) {
      const mx = (s.ax + s.bx) / 2 - w.x;
      const my = (s.ay + s.by) / 2 - w.y;
      if (mx * mx + my * my > 400 * 400) continue;
      const d = distPtSeg(w.x, w.y, s.ax, s.ay, s.bx, s.by);
      if (!best || d < best.dist) best = { dist: d, tol: s.tol, seg: s };
      if (d <= s.tol && best.dist <= s.tol) break;
    }
    return best;
  }

  isNearRoad(w: GroundPoint): boolean {
    this.ensureIndex();
    if (this.segCache.length === 0) return true; // fail open while loading
    for (const s of this.segCache) {
      const mx = (s.ax + s.bx) / 2 - w.x;
      const my = (s.ay + s.by) / 2 - w.y;
      if (mx * mx + my * my > 400 * 400) continue;
      if (
        distPtSeg(w.x, w.y, s.ax, s.ay, s.bx, s.by) <= s.tol
        || Math.hypot(w.x - s.ax, w.y - s.ay) <= 10
        || Math.hypot(w.x - s.bx, w.y - s.by) <= 10
      ) return true;
    }
    return false;
  }

  insideBuilding(w: GroundPoint): boolean {
    this.ensureIndex();
    for (const b of this.buildingList) {
      if (w.x < b.minX || w.x > b.maxX || w.y < b.minY || w.y > b.maxY) continue;
      if (pointInRing(w.x, w.y, b.polygon)) return true;
    }
    return false;
  }

  /** Penetration depth (m) inside a building footprint: 0 when outside,
   *  else the min distance to the containing polygon's edges. Used by the
   *  F1 escape rule for cars snap-spawned inside a footprint (snap runs
   *  before neighbouring cells load, so the check there cannot see it). */
  buildingDepth(w: GroundPoint): number {
    this.ensureIndex();
    let best = Infinity;
    for (const b of this.buildingList) {
      if (w.x < b.minX || w.x > b.maxX || w.y < b.minY || w.y > b.maxY) continue;
      if (!pointInRing(w.x, w.y, b.polygon)) continue;
      for (let i = 0, j = b.polygon.length - 1; i < b.polygon.length; j = i++) {
        const d = distPtSeg(w.x, w.y, b.polygon[j].x, b.polygon[j].y, b.polygon[i].x, b.polygon[i].y);
        if (d < best) best = d;
      }
    }
    return best === Infinity ? 0 : best;
  }

  /**
   * Penetration depth (m) of a vehicle body against building footprints.
   * `points` approximates the body (a capsule: samples along the centreline),
   * `radius` its half width. 0 when every sample clears every footprint by at
   * least `radius`; otherwise the worst overlap, with points inside a
   * footprint counted as radius + distance-to-nearest-edge. Used by physics so
   * the whole car is kept out of walls, not just its centre point.
   */
  bodyBuildingDepth(points: GroundPoint[], radius: number): number {
    this.ensureIndex();
    let worst = 0;
    for (const b of this.buildingList) {
      let near = false;
      for (const p of points) {
        if (p.x >= b.minX - radius && p.x <= b.maxX + radius && p.y >= b.minY - radius && p.y <= b.maxY + radius) {
          near = true;
          break;
        }
      }
      if (!near) continue;
      for (const p of points) {
        if (p.x < b.minX - radius || p.x > b.maxX + radius || p.y < b.minY - radius || p.y > b.maxY + radius) continue;
        let edge = Infinity;
        for (let i = 0, j = b.polygon.length - 1; i < b.polygon.length; j = i++) {
          const d = distPtSeg(p.x, p.y, b.polygon[j].x, b.polygon[j].y, b.polygon[i].x, b.polygon[i].y);
          if (d < edge) edge = d;
        }
        if (!Number.isFinite(edge)) continue;
        const inside = pointInRing(p.x, p.y, b.polygon);
        const depth = inside ? radius + edge : Math.max(0, radius - edge);
        if (depth > worst) worst = depth;
      }
    }
    return worst;
  }

  /** Penetration depth (m) of the oriented car rectangle against building
   *  footprints: centre `at`, forward unit (fx, fy), half length/width.
   *  Zero when the rectangle is disjoint from every footprint; otherwise a
   *  positive overlap depth (min projection overlap on the rectangle axes).
   *  Exact for simple polygons (corner-in-poly, vertex-in-rect and edge
   *  crossings), so the whole 4.7 x 1.96 m body is kept out, not just the
   *  five centreline samples of the old capsule (QA handoff 43 findings 1-2). */
  bodyBuildingRectDepth(at: GroundPoint, fx: number, fy: number, halfLen: number, halfWidth: number): number {
    this.ensureIndex();
    const reach = Math.hypot(halfLen, halfWidth);
    let worst = 0;
    for (const b of this.buildingList) {
      if (at.x < b.minX - reach || at.x > b.maxX + reach || at.y < b.minY - reach || at.y > b.maxY + reach) continue;
      const depth = rectPolygonDepth(at, fx, fy, halfLen, halfWidth, b.polygon);
      if (depth > worst) worst = depth;
    }
    return worst;
  }

  /** Nearest clear centre for an oriented body that overlaps a footprint:
   *  radial search in 15 degree steps, nearest radius first. Used only by the
   *  spawn-inside rescue, where the car may start with its centre outside a
   *  polygon but a bumper/corner inside (the old point exit cannot see that). */
  bodyRectExit(at: GroundPoint, fx: number, fy: number, halfLen: number, halfWidth: number): GroundPoint | null {
    this.ensureIndex();
    if (this.bodyBuildingRectDepth(at, fx, fy, halfLen, halfWidth) === 0) return { ...at };
    const reach = Math.hypot(halfLen, halfWidth);
    for (let r = 0.2; r <= reach + 2; r += 0.1) {
      for (let a = 0; a < 360; a += 15) {
        const rad = (a * Math.PI) / 180;
        const cand = { x: at.x + Math.cos(rad) * r, y: at.y + Math.sin(rad) * r };
        if (this.bodyBuildingRectDepth(cand, fx, fy, halfLen, halfWidth) === 0) return cand;
      }
    }
    return null;
  }

  /** Nearest point outside every footprint for a point inside one (closest
   *  point on a containing polygon's edges, nudged 0.6 m outward), or null
   *  when `w` is not inside any building. Used by the physics spawn-inside
   *  rescue: a boot snap can land inside a footprint whose cell had not
   *  loaded at snap time, and heading-based escape cannot free the car
   *  when the snap heading does not decrease penetration depth. */
  buildingExit(w: GroundPoint, padding = 0.6): GroundPoint | null {
    this.ensureIndex();
    let bestD = Infinity;
    let bcx = 0, bcy = 0, bax = 0, bay = 0, bbx = 0, bby = 0;
    for (const b of this.buildingList) {
      if (w.x < b.minX || w.x > b.maxX || w.y < b.minY || w.y > b.maxY) continue;
      if (!pointInRing(w.x, w.y, b.polygon)) continue;
      for (let i = 0, j = b.polygon.length - 1; i < b.polygon.length; j = i++) {
        const ax = b.polygon[j].x, ay = b.polygon[j].y;
        const bx = b.polygon[i].x, by = b.polygon[i].y;
        const vx = bx - ax, vy = by - ay;
        const len2 = vx * vx + vy * vy;
        const t = len2 === 0 ? 0 : clamp(((w.x - ax) * vx + (w.y - ay) * vy) / len2, 0, 1);
        const cx = ax + vx * t, cy = ay + vy * t;
        const d = Math.hypot(w.x - cx, w.y - cy);
        if (d < bestD) { bestD = d; bcx = cx; bcy = cy; bax = ax; bay = ay; bbx = bx; bby = by; }
      }
    }
    if (bestD === Infinity) return null;
    const ex = bbx - bax, ey = bby - bay;
    const len = Math.hypot(ex, ey);
    if (len === 0) return null;
    const nx = -ey / len, ny = ex / len;
    for (const s of [1, -1]) {
      const cand: GroundPoint = { x: bcx + nx * s * padding, y: bcy + ny * s * padding };
      if (this.buildingDepth(cand) === 0) return cand;
    }
    return null;
  }

  nearestRoadName(w: GroundPoint): string {
    const n = this.nearestRoad(w);
    return n?.seg.name ?? '';
  }

  /** Snap a lng/lat onto the nearest suitable road centreline (loaded data only).
   *  Major roads get a distance bonus so a nearby service track/sidewalk
   *  segment doesn't win over the actual boulevard. */
  snapToRoad(lng: number, lat: number, desiredHeadingDeg: number) {
    this.ensureIndex();
    const target = this.frame.groundFromLngLat(lng, lat);
    const bonusFor = (cls: string) =>
      cls === 'motorway' || cls === 'trunk' ? 25
        : cls === 'primary' || cls === 'secondary' ? 15
          : cls === 'tertiary' || cls === 'minor' || cls === 'residential' ? 5
            : 0;
    let bestScore = Infinity;
    let bestPoint: GroundPoint | null = null;
    let bestHeading = 0;
    let bestDist = Infinity;
    let bestRoadId = -1;
    let bestBridge = false;
    // Candidates kept for the clearance pass: score, projection and heading.
    // The first clear one wins, so a point whose road runs too close to a wall
    // (the whole 1.96 m car body would overlap) is skipped instead of spawning
    // the car half-inside a façade.
    const cands: { score: number; d: number; point: GroundPoint; heading: number; roadId: number; bridge: boolean }[] = [];
    for (const s of this.segCache) {
      const mx = (s.ax + s.bx) / 2 - target.x;
      const my = (s.ay + s.by) / 2 - target.y;
      if (mx * mx + my * my > 500 * 500) continue;
      const vx = s.bx - s.ax;
      const vy = s.by - s.ay;
      const len2 = vx * vx + vy * vy;
      if (!len2) continue;
      const t = clamp(((target.x - s.ax) * vx + (target.y - s.ay) * vy) / len2, 0, 1);
      const px = s.ax + vx * t;
      const py = s.ay + vy * t;
      const d = Math.hypot(target.x - px, target.y - py);
      const score = d - bonusFor(s.roadClass);
      // F1: never snap-spawn inside a building footprint (a long polygon
      // edge can cross a bending centreline; with collision live the car
      // would start wedged inside the building). Only tested for a point
      // that would otherwise become the new best.
      if (score < bestScore && this.insideBuilding({ x: px, y: py })) continue;
      const candHeading = normalizeHeading((Math.atan2(vx, vy) * 180) / Math.PI);
      cands.push({ score, d, point: { x: px, y: py }, heading: candHeading, roadId: s.roadId, bridge: s.bridge });
      if (score < bestScore) {
        bestScore = score;
        bestDist = d;
        bestPoint = { x: px, y: py };
        bestHeading = candHeading;
        bestRoadId = s.roadId;
        bestBridge = s.bridge;
      }
    }
    if (!bestPoint || bestDist > 500) return null;
    // Whole-body clearance: the nearest candidate whose road point leaves at
    // least half a car width to every footprint. Falls back to the best point
    // when every candidate is tight (better a tight spawn than none).
    cands.sort((a, b) => a.score - b.score);
    const clear = cands.find((c) => {
      const rad = (c.heading * Math.PI) / 180;
      const fx = Math.sin(rad), fy = Math.cos(rad);
      return this.bodyBuildingRectDepth(c.point, fx, fy, 2.35, 0.98) === 0;
    });
    if (clear) {
      bestPoint = clear.point;
      bestHeading = clear.heading;
      bestDist = clear.d;
      bestRoadId = clear.roadId;
      bestBridge = clear.bridge;
    }
    const angDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
    const headingDeg = angDiff(bestHeading, desiredHeadingDeg) <= angDiff(normalizeHeading(bestHeading + 180), desiredHeadingDeg)
      ? bestHeading
      : normalizeHeading(bestHeading + 180);
    const ll = this.frame.lngLatFromGround(bestPoint);
    return { lng: ll.lng, lat: ll.lat, headingDeg, dist: bestDist, ground: bestPoint, roadId: bestRoadId, bridge: bestBridge };
  }

  evictOutside(keepCx: number, keepCy: number, radiusCells: number): string[] {
    const evicted: string[] = [];
    for (const [key, chunk] of this.cells) {
      if (Math.abs(chunk.cellX - keepCx) > radiusCells + 1 || Math.abs(chunk.cellY - keepCy) > radiusCells + 1) {
        this.cells.delete(key);
        this.contributions.delete(key);
        evicted.push(key);
      }
    }
    if (evicted.length) this.segDirty = true;
    return evicted;
  }
}
