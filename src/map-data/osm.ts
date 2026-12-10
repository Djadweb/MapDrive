import { clamp, normalizeHeading, unwrapLngNear, type GeoFrame, type GroundPoint } from '../geo';
import { decodeMvt, type MvtTile } from './mvt';
import { generateInfillBuildings } from '../world/chunkBuilder';

// ---------------------------------------------------------------- types
export interface RoadData {
  id: number;
  name: string;
  roadClass: string;
  widthM: number;
  lanes: number;
  oneway: boolean;
  nodeIds: number[];
  /** Ground metres (anchor-local true metres) */
  pts: GroundPoint[];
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
}

export type PointKind = 'tree' | 'lamp' | 'signal';

export interface PointFeature {
  kind: PointKind;
  id: number;
  world: GroundPoint;
}

export interface ChunkData {
  cellX: number;
  cellY: number;
  roads: RoadData[];
  buildings: BuildingData[];
  points: PointFeature[];
  places: PlaceLabel[];
  /** Area centre (for the single-area streaming mode), ground metres */
  center?: GroundPoint;
  /** GeoFrame epoch this cell was assembled in; stale epochs are discarded */
  frameEpoch?: number;
  /** Ground patch size in metres (defaults to CELL_SIZE) */
  groundSize?: number;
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
const FETCH_MARGIN = 130; // metres beyond the cell when querying Overpass

const CLASS_WIDTH: Record<string, number> = {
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

function parseHeight(tags: Record<string, string>): number {
  const h = parseFloat(tags.height ?? '');
  if (Number.isFinite(h) && h > 0) return clamp(h, 2.5, 120);
  const levels = parseInt(tags['building:levels'] ?? '', 10);
  if (Number.isFinite(levels) && levels > 0) return clamp(levels * 3.1, 3, 120);
  const kind = (tags.building ?? '').toLowerCase();
  if (kind.includes('house') || kind === 'detached' || kind === 'bungalow') return 6;
  if (kind.includes('apartment') || kind.includes('residential') || kind === 'dormitory') return 12;
  if (kind.includes('commercial') || kind.includes('retail') || kind.includes('office') || kind.includes('hotel')) return 15;
  if (kind.includes('industrial') || kind.includes('warehouse')) return 7;
  if (kind.includes('school') || kind.includes('university') || kind.includes('hospital')) return 11;
  if (kind.includes('church') || kind.includes('cathedral') || kind.includes('mosque')) return 14;
  return 9;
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

// ---------------------------------------------------------------- Overpass fetch
interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  tags?: Record<string, string>;
}

const OVERPASS_URLS = [
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://api.openstreetmap.fr/overpass/api/interpreter',
];

async function fetchOverpass(bbox: { s: number; w: number; n: number; e: number }): Promise<OverpassElement[]> {
  const b = `(${bbox.s},${bbox.w},${bbox.n},${bbox.e})`;
  const q = `[out:json][timeout:30];(
    way["highway"]${b};
    way["building"]${b};
    node["natural"="tree"]${b};
    node["highway"~"^(street_lamp|traffic_signals)$"]${b};
  );out body;>;out skel qt;`;
  let lastError: unknown = null;
  for (const url of OVERPASS_URLS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(q)}`,
      });
      if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
      const data = (await res.json()) as { elements: OverpassElement[] };
      return data.elements;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError ?? new Error('Overpass unavailable');
}

// ---------------------------------------------------------------- store
export class OsmStore {
  private cells = new Map<string, ChunkData>();
  private pending = new Map<string, Promise<ChunkData | null>>();
  private segCache: RoadSeg[] = [];
  private segDirty = true;
  private buildingList: BuildingData[] = [];
  private placeList: PlaceLabel[] = [];
  areaData: ChunkData | null = null;
  areaCenter: GroundPoint | null = null;
  /** Current anchor-local ground frame. Replaced (with a cell clear) on travel. */
  frame: GeoFrame;

  constructor(frame: GeoFrame) {
    this.frame = frame;
  }

  /**
   * Switch to a new frame (travel/teleport). Assembled cells and the index
   * are in old-frame ground coordinates, so they are discarded; the decoded
   * tile cache is keyed by tile x/y/z and is kept (08 section 2.3 rule 3).
   */
  setFrame(frame: GeoFrame) {
    this.frame = frame;
    this.cells.clear();
    this.pending.clear();
    this.areaData = null;
    this.areaCenter = null;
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
    return this.cells.has(OsmStore.cellKey(cx, cy)) || this.pending.has(OsmStore.cellKey(cx, cy));
  }

  /** Fetch (or await) one cell's data. Resolves null on failure (caller may retry later). */
  async fetchCell(cx: number, cy: number): Promise<ChunkData | null> {
    const key = OsmStore.cellKey(cx, cy);
    const existing = this.cells.get(key);
    if (existing) return existing;
    const inflight = this.pending.get(key);
    if (inflight) return inflight;
    const epoch = this.frame.epoch;
    const p = this.fetchCellFresh(cx, cy)
      .then((data) => {
        this.pending.delete(key);
        // A travel/rebase mid-fetch makes the result stale: discard it.
        if (data && this.frame.epoch === epoch) {
          this.cells.set(key, data);
          this.segDirty = true;
          this.rebuildIndex();
          return data;
        }
        return null;
      })
      .catch(() => {
        this.pending.delete(key);
        return null;
      });
    this.pending.set(key, p);
    return p;
  }

  private tileCache = new Map<string, Promise<MvtTile | null>>();
  private tileTemplatePromise: Promise<string | null> | null = null;

  private async tileTemplate(): Promise<string | null> {
    if (!this.tileTemplatePromise) {
      this.tileTemplatePromise = (async () => {
        try {
          const res = await fetch('https://tiles.openfreemap.org/planet');
          if (!res.ok) return null;
          const j = (await res.json()) as { tiles?: string[] };
          return j.tiles?.[0] ?? null;
        } catch {
          return null;
        }
      })();
    }
    return this.tileTemplatePromise;
  }

  private async getTile(z: number, x: number, y: number): Promise<MvtTile | null> {
    const key = z + '/' + x + '/' + y;
    const hit = this.tileCache.get(key);
    if (hit) return hit;
    const p = (async (): Promise<MvtTile | null> => {
      try {
        const tpl = await this.tileTemplate();
        const url = tpl
          ? tpl.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y))
          : 'https://tiles.openfreemap.org/planet/' + z + '/' + x + '/' + y + '.pbf';
        const res = await fetch(url);
        if (!res.ok) return null;
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.length === 0) return null;
        return decodeMvt(buf);
      } catch {
        return null;
      }
    })();
    this.tileCache.set(key, p);
    if (this.tileCache.size > 64) {
      const first = this.tileCache.keys().next().value;
      if (first && first !== key) this.tileCache.delete(first);
    }
    return p;
  }

  private async fetchCellFresh(cx: number, cy: number): Promise<ChunkData | null> {
    const frame = this.frame;
    // Cell bounds are ground (true) metres; the tile range is derived from
    // the four corners converted through the frame, with longitudes
    // unwrapped near the anchor so antimeridian ranges stay ordered.
    const x0 = cx * CELL_SIZE - FETCH_MARGIN;
    const x1 = (cx + 1) * CELL_SIZE + FETCH_MARGIN;
    const y0 = cy * CELL_SIZE - FETCH_MARGIN;
    const y1 = (cy + 1) * CELL_SIZE + FETCH_MARGIN;
    const corners = [
      frame.lngLatFromGround({ x: x0, y: y0 }),
      frame.lngLatFromGround({ x: x1, y: y0 }),
      frame.lngLatFromGround({ x: x0, y: y1 }),
      frame.lngLatFromGround({ x: x1, y: y1 }),
    ].map((c) => ({ lng: unwrapLngNear(c.lng, frame.anchorLng), lat: c.lat }));
    const minLng = Math.min(...corners.map((c) => c.lng));
    const maxLng = Math.max(...corners.map((c) => c.lng));
    const minLat = Math.min(...corners.map((c) => c.lat));
    const maxLat = Math.max(...corners.map((c) => c.lat));
    const z = 14;
    const n = Math.pow(2, z);
    const txOf = (lng: number) => Math.floor(((lng + 180) / 360) * n);
    const tyOf = (lat: number) => {
      const r = (lat * Math.PI) / 180;
      return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
    };
    const tx0 = txOf(minLng);
    const tx1 = txOf(maxLng);
    const ty0 = tyOf(maxLat);
    const ty1 = tyOf(minLat);

    const roads: RoadData[] = [];
    const buildings: BuildingData[] = [];
    const points: PointFeature[] = [];
    const places: PlaceLabel[] = [];
    const inExpanded = (w: GroundPoint) => w.x >= x0 && w.x <= x1 && w.y >= y0 && w.y <= y1;

    for (let txU = tx0; txU <= tx1; txU++) {
      // Tile x wraps at the antimeridian; the unwrapped column drives the
      // range, the wrapped column addresses the tile. Ground conversion is
      // basis-relative, so wrapped longitudes need no special case.
      const tx = ((txU % n) + n) % n;
      for (let ty = ty0; ty <= ty1; ty++) {
        const tile = await this.getTile(z, tx, ty);
        if (!tile) continue;
        const conv = (lx: number, ly: number): GroundPoint => {
          const lng = ((tx + lx / tile.extent) / n) * 360 - 180;
          const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * ((ty + ly / tile.extent) / n))));
          return frame.groundFromLngLat(lng, (latRad * 180) / Math.PI);
        };

        const transp = tile.layers.get('transportation');
        if (transp) {
          for (const f of transp) {
            if (f.type !== 2) continue;
            const cls = String(f.props.class ?? '');
            if (!CLASS_WIDTH[cls]) continue;
            const widthM = CLASS_WIDTH[cls];
            for (const part of f.parts) {
              if (part.length < 2) continue;
              const pts = part.map(([lx, ly]) => conv(lx, ly));
              if (!pts.some(inExpanded)) continue;
              roads.push({
                id: f.id,
                name: String(f.props.name ?? ''),
                roadClass: cls,
                widthM,
                lanes: 2,
                oneway: f.props.oneway === 1 || f.props.oneway === '1' || f.props.oneway === true,
                nodeIds: [],
                pts,
              });
            }
          }
        }

        const bLayer = tile.layers.get('building');
        if (bLayer) {
          for (const f of bLayer) {
            if (f.type !== 3) continue;
            const outer = f.parts[0];
            if (!outer || outer.length < 3) continue;
            let pts = outer.map(([lx, ly]) => conv(lx, ly));
            if (pts.length > 1 && pts[0].x === pts[pts.length - 1].x && pts[0].y === pts[pts.length - 1].y) {
              pts = pts.slice(0, -1);
            }
            if (pts.length < 3) continue;
            const cxx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
            const cyy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
            const ccell = OsmStore.cellOf({ x: cxx, y: cyy });
            if (ccell.cx !== cx || ccell.cy !== cy) continue;
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const p of pts) {
              minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
              minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
            }
            const rh = parseFloat(String(f.props.render_height ?? ''));
            const lv = parseInt(String(f.props['building:levels'] ?? ''), 10);
            const heightM = Number.isFinite(rh) && rh > 0
              ? clamp(rh, 2.5, 120)
              : Number.isFinite(lv) && lv > 0
                ? clamp(lv * 3.1, 3, 120)
                : parseHeight({ building: String(f.props.building ?? f.props.class ?? '') });
            buildings.push({
              id: f.id,
              kind: String(f.props.building ?? f.props.class ?? '').toLowerCase(),
              heightM,
              polygon: pts,
              minX, maxX, minY, maxY,
            });
          }
        }

        // Named places + POIs (labels/gameplace name)
        for (const [layerName, kind] of [['place', 'place'], ['poi', 'poi']] as const) {
          const layer = tile.layers.get(layerName);
          if (!layer) continue;
          for (const f of layer) {
            const name = String(f.props.name ?? '').trim();
            if (!name) continue;
            const pt = f.parts[0]?.[0];
            if (!pt) continue;
            const w = conv(pt[0], pt[1]);
            const cell = OsmStore.cellOf(w);
            if (cell.cx !== cx || cell.cy !== cy) continue;
            const cls = String(f.props.class ?? f.props.subclass ?? f.props.type ?? kind);
            places.push({ id: f.id, name, kind, cls, world: w });
          }
        }

        const lc = tile.layers.get('landcover');
        if (lc) {
          for (const f of lc) {
            if (f.type !== 3) continue;
            const sub = String(f.props.subclass ?? '');
            const cls2 = String(f.props.class ?? '');
            if (!(sub === 'wood' || cls2 === 'wood' || sub === 'park')) continue;
            for (const poly of f.parts) {
              if (poly.length < 3) continue;
              const wpts = poly.map(([lx, ly]) => conv(lx, ly));
              let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
              for (const p of wpts) {
                minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
                minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
              }
              for (let gx = Math.floor(minX / 22) * 22 + 11; gx <= maxX; gx += 22) {
                for (let gy = Math.floor(minY / 22) * 22 + 11; gy <= maxY; gy += 22) {
                  if (!pointInRing(gx, gy, wpts)) continue;
                  const jx = gx + (Math.abs(Math.sin(gx * 12.9898 + gy * 78.233) * 43758.5453) % 1 - 0.5) * 10;
                  const jy = gy + (Math.abs(Math.sin(gx * 26.651 + gy * 11.135) * 28001.8384) % 1 - 0.5) * 10;
                  const cell = OsmStore.cellOf({ x: jx, y: jy });
                  if (cell.cx !== cx || cell.cy !== cy) continue;
                  const id = Math.round(jx / 16) * 1000003 + Math.round(jy / 16);
                  points.push({ kind: 'tree', id, world: { x: jx, y: jy } });
                }
              }
            }
          }
        }
      }
    }
    return { cellX: cx, cellY: cy, roads, buildings, points, places, frameEpoch: frame.epoch };
  }

  private rebuildIndex() {
    const segs: RoadSeg[] = [];
    const blds: BuildingData[] = [];
    const places: PlaceLabel[] = [];
    const placeKeys = new Set<string>();
    for (const chunk of this.cells.values()) {
      blds.push(...chunk.buildings);
      // Procedural infill (same deterministic generator chunkBuilder renders):
      // collision + minimap must match the meshes. Skipped for the legacy
      // single-area Overpass mode (data.center set).
      if (!chunk.center) {
        for (const ib of generateInfillBuildings(chunk.roads, chunk.buildings, chunk.places, chunk.cellX, chunk.cellY)) {
          blds.push({
            id: ib.id,
            kind: ib.kind,
            heightM: ib.heightM,
            polygon: ib.polygon,
            minX: ib.minX, maxX: ib.maxX, minY: ib.minY, maxY: ib.maxY,
          });
        }
      }
      for (const p of chunk.places ?? []) {
        const key = `${p.name}|${Math.round(p.world.x / 100)}|${Math.round(p.world.y / 100)}`;
        if (placeKeys.has(key)) continue;
        placeKeys.add(key);
        places.push(p);
      }
      for (const r of chunk.roads) {
        const tol = r.widthM / 2 + 1.2;
        for (let i = 0; i < r.pts.length - 1; i++) {
          const a = r.pts[i], b = r.pts[i + 1];
          segs.push({
            ax: a.x, ay: a.y, bx: b.x, by: b.y, tol,
            headingDeg: normalizeHeading((Math.atan2(b.x - a.x, b.y - a.y) * 180) / Math.PI),
            name: r.name,
            roadClass: r.roadClass,
            oneway: r.oneway,
            roadId: r.id,
          });
        }
      }
    }
    this.segCache = segs;
    this.buildingList = blds;
    this.placeList = places;
    this.segDirty = false;
  }

  private ensureIndex() {
    if (this.segDirty) this.rebuildIndex();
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
      // quick reject by segment midpoint distance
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
      if (score < bestScore) {
        bestScore = score;
        bestDist = d;
        bestPoint = { x: px, y: py };
        bestHeading = normalizeHeading((Math.atan2(vx, vy) * 180) / Math.PI);
      }
    }
    if (!bestPoint || bestDist > 500) return null;
    const angDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
    const headingDeg = angDiff(bestHeading, desiredHeadingDeg) <= angDiff(normalizeHeading(bestHeading + 180), desiredHeadingDeg)
      ? bestHeading
      : normalizeHeading(bestHeading + 180);
    const ll = this.frame.lngLatFromGround(bestPoint);
    return { lng: ll.lng, lat: ll.lat, headingDeg, dist: bestDist, ground: bestPoint };
  }

  /**
   * Fetch one big area (single Overpass query) around a centre point and make
   * it the active dataset. Returns cached data when the centre is close.
   */
  async fetchArea(center: GroundPoint, radiusM = 650): Promise<ChunkData | null> {
    if (this.areaData && this.areaCenter) {
      const d = Math.hypot(center.x - this.areaCenter.x, center.y - this.areaCenter.y);
      if (d < 250) return this.areaData;
    }
    const half = radiusM + FETCH_MARGIN;
    const sw = this.frame.lngLatFromGround({ x: center.x - half, y: center.y - half });
    const ne = this.frame.lngLatFromGround({ x: center.x + half, y: center.y + half });
    let elements: OverpassElement[];
    try {
      elements = await fetchOverpass({ s: sw.lat, w: sw.lng, n: ne.lat, e: ne.lng });
    } catch {
      return null;
    }
    const nodes = new Map<number, { lng: number; lat: number; tags?: Record<string, string> }>();
    for (const el of elements) {
      if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
        nodes.set(el.id, { lng: el.lon, lat: el.lat, tags: el.tags });
      }
    }
    const roads: RoadData[] = [];
    const buildings: BuildingData[] = [];
    const points: PointFeature[] = [];
    for (const el of elements) {
      if (el.type === 'node') {
        const tags = el.tags ?? {};
        const n = nodes.get(el.id);
        if (!n) continue;
        const world = this.frame.groundFromLngLat(n.lng, n.lat);
        if (tags.natural === 'tree') points.push({ kind: 'tree', id: el.id, world });
        else if (tags.highway === 'street_lamp') points.push({ kind: 'lamp', id: el.id, world });
        else if (tags.highway === 'traffic_signals') points.push({ kind: 'signal', id: el.id, world });
        continue;
      }
      if (el.type !== 'way' || !el.nodes) continue;
      const tags = el.tags ?? {};
      const pts: GroundPoint[] = [];
      let missing = false;
      for (const nid of el.nodes) {
        const n = nodes.get(nid);
        if (!n) { missing = true; break; }
        pts.push(this.frame.groundFromLngLat(n.lng, n.lat));
      }
      if (missing || pts.length < 2) continue;
      if (tags.highway) {
        const cls = tags.highway;
        if (['path', 'footway', 'pedestrian', 'steps', 'cycleway', 'bridleway', 'construction'].includes(cls)) continue;
        roads.push({
          id: el.id,
          name: tags.name ?? '',
          roadClass: cls,
          widthM: roadWidthFromTags(tags),
          lanes: parseInt(tags.lanes ?? '', 10) || 2,
          oneway: tags.oneway === 'yes' || tags.oneway === 'true' || tags.oneway === '1',
          nodeIds: el.nodes,
          pts,
        });
      } else if (tags.building) {
        const ring = pts[0] && pts[pts.length - 1] && pts[0].x === pts[pts.length - 1].x && pts[0].y === pts[pts.length - 1].y
          ? pts.slice(0, -1)
          : pts;
        if (ring.length < 3) continue;
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const p of ring) {
          minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
          minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
        }
        buildings.push({
          id: el.id,
          kind: (tags.building ?? '').toLowerCase(),
          heightM: parseHeight(tags),
          polygon: ring,
          minX, maxX, minY, maxY,
        });
      }
    }
    const data: ChunkData = {
      cellX: 0,
      cellY: 0,
      roads,
      buildings,
      points,
      places: [],
      center: { ...center },
      frameEpoch: this.frame.epoch,
      groundSize: (radiusM + FETCH_MARGIN) * 2,
    };
    this.areaData = data;
    this.areaCenter = { ...center };
    this.cells.clear();
    this.cells.set('area', data);
    this.segDirty = true;
    this.rebuildIndex();
    return data;
  }

  evictOutside(keepCx: number, keepCy: number, radiusCells: number): string[] {
    const evicted: string[] = [];
    for (const [key, chunk] of this.cells) {
      if (Math.abs(chunk.cellX - keepCx) > radiusCells + 1 || Math.abs(chunk.cellY - keepCy) > radiusCells + 1) {
        this.cells.delete(key);
        evicted.push(key);
      }
    }
    if (evicted.length) this.segDirty = true;
    return evicted;
  }
}
