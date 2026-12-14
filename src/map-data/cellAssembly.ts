// Worker-side cell assembly (08 sections 3.1/3.2): decode raw MVT tiles,
// convert features to ground points in the job's GeoFrame, shrink mapped
// buildings away from roads ONCE (A4), and sample each road's Catmull-Rom
// polyline once for shared renderer/index use (A3). Runs in the build
// worker; also used by BP-3 verification patterns. No DOM, no fetching.

import * as THREE from 'three';
import { clamp, unwrapLngNear, type GeoFrame, type GroundPoint } from '../geo';
import { decodeMvt } from './mvt';
import {
  CELL_SIZE,
  CLASS_WIDTH,
  FETCH_MARGIN,
  MAX_BUILDING_HEIGHT_M,
  OsmStore,
  type BuildingData,
  type ChunkData,
  type GroundPoly,
  type PlaceLabel,
  type PointFeature,
  type RoadData,
  type SurfaceKind,
} from './osm';
import type { RawTile, TileRange } from './tileService';

const Z = 14;

/** z14 tile range covering a cell's expanded ground bounds (frame corners). */
export function cellTileRange(frame: GeoFrame, cx: number, cy: number): TileRange {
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
  const n = Math.pow(2, Z);
  const txOf = (lng: number) => Math.floor(((lng + 180) / 360) * n);
  const tyOf = (lat: number) => {
    const r = (lat * Math.PI) / 180;
    return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  };
  return {
    z: Z,
    tx0: txOf(minLng),
    tx1: txOf(maxLng),
    ty0: tyOf(maxLat),
    ty1: tyOf(minLat),
    n,
  };
}

export function parseHeight(tags: Record<string, string>): number {
  const h = parseFloat(tags.height ?? '');
  if (Number.isFinite(h) && h > 0) return clamp(h, 2.5, MAX_BUILDING_HEIGHT_M);
  const levels = parseInt(tags['building:levels'] ?? '', 10);
  if (Number.isFinite(levels) && levels > 0) return clamp(levels * 3.1, 3, MAX_BUILDING_HEIGHT_M);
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

function ringArea(ring: GroundPoint[]): number {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j].x * ring[i].y - ring[i].x * ring[j].y;
  }
  return Math.abs(a) / 2;
}

function ringCentroid(ring: GroundPoint[]): { x: number; y: number } {
  let x = 0, y = 0;
  for (const p of ring) { x += p.x; y += p.y; }
  return { x: x / ring.length, y: y / ring.length };
}

/** Shortbread / OpenMapTiles landuse class -> surface class we can draw. */
const LANDUSE_KIND: Record<string, SurfaceKind> = {
  grass: 'grass',
  meadow: 'grass',
  garden: 'park',
  park: 'park',
  cemetery: 'grass',
  forest: 'wood',
  wood: 'wood',
  farmland: 'farmland',
  orchard: 'farmland',
  allotments: 'farmland',
  pitch: 'grass',
  track: 'railway',
  playground: 'pavement',
  school: 'pavement',
  university: 'pavement',
  college: 'pavement',
  kindergarten: 'pavement',
  hospital: 'pavement',
  library: 'pavement',
  commercial: 'pavement',
  retail: 'pavement',
  residential: 'pavement',
  industrial: 'pavement',
  railway: 'railway',
  parking: 'parking',
  construction: 'pavement',
  brownfield: 'sand',
  greenfield: 'grass',
  sand: 'sand',
  rock: 'rock',
  beach: 'sand',
  water: 'water',
  stadium: 'grass',
  sports_centre: 'grass',
  prison: 'pavement',
};

function surfaceKind(raw: string): SurfaceKind | null {
  return LANDUSE_KIND[raw.toLowerCase()] ?? null;
}

/** Shrink a building polygon toward its centroid until it clears all roads. */
export function shrinkAwayFromRoads(b: BuildingData, roads: RoadData[]): BuildingData {
  let poly = b.polygon;
  for (let iter = 0; iter < 6; iter++) {
    let bad = false;
    outer: for (const r of roads) {
      const half = r.widthM / 2 + 0.4;
      for (const p of poly) {
        for (let i = 0; i < r.pts.length - 1; i++) {
          if (distPtSeg(p.x, p.y, r.pts[i].x, r.pts[i].y, r.pts[i + 1].x, r.pts[i + 1].y) <= half) { bad = true; break outer; }
        }
      }
    }
    if (!bad) break;
    const cx = poly.reduce((s, p) => s + p.x, 0) / poly.length;
    const cy = poly.reduce((s, p) => s + p.y, 0) / poly.length;
    poly = poly.map((p) => ({ x: cx + (p.x - cx) * 0.88, y: cy + (p.y - cy) * 0.88 }));
  }
  if (poly === b.polygon) return b;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of poly) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  return { ...b, polygon: poly, minX, maxX, minY, maxY };
}

/** Catmull-Rom samples (~4 m spacing) of a road centreline, ground points.
 * Two-point ways are subdivided too: visual segment ownership must never assign
 * a hundreds-of-metres straight segment to just one cell. */
export function sampleRoadPoints(pts: GroundPoint[]): GroundPoint[] {
  if (pts.length < 2) return pts;
  if (pts.length === 2) {
    const len = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    const n = Math.max(1, Math.round(len / 4));
    return Array.from({ length: n + 1 }, (_, i) => {
      const t = i / n;
      return { x: pts[0].x + (pts[1].x - pts[0].x) * t, y: pts[0].y + (pts[1].y - pts[0].y) * t };
    });
  }
  const curve = new THREE.CatmullRomCurve3(
    pts.map((p) => new THREE.Vector3(p.x, p.y, 0)),
    false,
    'centripetal',
  );
  const len = curve.getLength();
  const n = Math.max(2, Math.round(len / 4));
  return curve.getSpacedPoints(n).map((p) => ({ x: p.x, y: p.y }));
}

/**
 * Assemble one cell from raw tiles in `frame`. Pure and synchronous — the
 * worker calls this per job; empties/missing tiles simply contribute no
 * features (fetch completeness is the coordinator's job, 08 section 3.2).
 */
export function assembleCell(
  frame: GeoFrame,
  cx: number,
  cy: number,
  tiles: RawTile[],
  detailTiles: RawTile[] = [],
): ChunkData {
  const x0 = cx * CELL_SIZE - FETCH_MARGIN;
  const x1 = (cx + 1) * CELL_SIZE + FETCH_MARGIN;
  const y0 = cy * CELL_SIZE - FETCH_MARGIN;
  const y1 = (cy + 1) * CELL_SIZE + FETCH_MARGIN;
  const inExpanded = (w: GroundPoint) => w.x >= x0 && w.x <= x1 && w.y >= y0 && w.y <= y1;

  const roads: RoadData[] = [];
  const buildings: BuildingData[] = [];
  const points: PointFeature[] = [];
  const places: PlaceLabel[] = [];
  const parkPolys: GroundPoint[][] = [];
  const surfaces: GroundPoly[] = [];
  /** Every OMT footprint with a real height, used as height hints for the
   *  full-detail (Shortbread) footprints that carry no height tag. */
  const heightHints: { x: number; y: number; h: number; ring: GroundPoint[] }[] = [];
  let detailBuildings: BuildingData[] | null = null;
  let detailSurfaces: GroundPoly[] = [];

  const ownedHere = (w: GroundPoint): boolean => {
    const c = OsmStore.cellOf(w);
    return c.cx === cx && c.cy === cy;
  };
  const pushSurface = (list: GroundPoly[], id: number, kind: SurfaceKind | null, ring: GroundPoint[]) => {
    if (!kind || ring.length < 3) return;
    if (ringArea(ring) < 10) return;
    const c = ringCentroid(ring);
    if (!ownedHere(c)) return;
    list.push({ id, kind, ring });
  };
  for (const raw of tiles) {
    if (!raw.bytes.length) continue;
    const tile = decodeMvt(raw.bytes);
    const convFor = (layerName: string) => (lx: number, ly: number): GroundPoint => {
      const extent = tile.layerExtents.get(layerName) ?? tile.extent;
      const lng = ((raw.tx + lx / extent) / tileN(raw.z)) * 360 - 180;
      const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * ((raw.ty + ly / extent) / tileN(raw.z)))));
      return frame.groundFromLngLat(lng, (latRad * 180) / Math.PI);
    };

    const transp = tile.layers.get('transportation');
    if (transp) {
      const conv = convFor('transportation');
      for (const f of transp) {
        if (f.type !== 2) continue;
        const cls = String(f.props.class ?? '');
        if (!CLASS_WIDTH[cls]) continue;
        const widthM = CLASS_WIDTH[cls];
        for (const part of f.parts) {
          if (part.length < 2) continue;
          const pts = part.map(([lx, ly]) => conv(lx, ly));
          if (!pts.some(inExpanded)) continue;
          const layer = parseFloat(String(f.props.layer ?? '0'));
          const bridgeFlag = f.props.bridge === true || /^(yes|true|1)$/i.test(String(f.props.bridge ?? ''))
            || (Number.isFinite(layer) && layer > 0);
          roads.push({
            id: f.id,
            name: String(f.props.name ?? ''),
            roadClass: cls,
            widthM,
            lanes: clamp(Math.max(2, Math.round(widthM / 3.2)), 2, 8),
            oneway: f.props.oneway === 1 || f.props.oneway === '1' || f.props.oneway === true,
            bridge: bridgeFlag,
            nodeIds: [],
            pts,
          });
        }
      }
    }

    const bLayer = tile.layers.get('building');
    if (bLayer) {
      const conv = convFor('building');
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
        const rh = parseFloat(String(f.props.render_height ?? ''));
        const lv = parseInt(String(f.props['building:levels'] ?? ''), 10);
        const heightM = Number.isFinite(rh) && rh > 0
          ? clamp(rh, 2.5, MAX_BUILDING_HEIGHT_M)
          : Number.isFinite(lv) && lv > 0
            ? clamp(lv * 3.1, 3, MAX_BUILDING_HEIGHT_M)
            : parseHeight({ building: String(f.props.building ?? f.props.class ?? '') });
        heightHints.push({ x: cxx, y: cyy, h: heightM, ring: pts });
        const ccell = OsmStore.cellOf({ x: cxx, y: cyy });
        if (ccell.cx !== cx || ccell.cy !== cy) continue;
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const p of pts) {
          minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
          minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
        }
        const colour = typeof f.props.colour === 'string' ? f.props.colour : null;
        buildings.push({
          id: f.id,
          kind: String(f.props.building ?? f.props.class ?? '').toLowerCase(),
          heightM,
          polygon: pts,
          minX, maxX, minY, maxY,
          colour,
        });
      }
    }

    for (const [layerName, kind] of [['place', 'place'], ['poi', 'poi']] as const) {
      const layer = tile.layers.get(layerName);
      if (!layer) continue;
      const conv = convFor(layerName);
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
      const conv = convFor('landcover');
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
          // Carry the park/wood polygon itself to the worker's infill
          // generator (exclusion test 3 subset); only polys touching this
          // cell's expanded bounds can affect candidates generated here.
          if (maxX >= x0 && minX <= x1 && maxY >= y0 && minY <= y1) parkPolys.push(wpts);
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

    // Landuse / water fallbacks (used when the full-detail tiles are missing).
    const lu = tile.layers.get('landuse');
    if (lu) {
      const conv = convFor('landuse');
      for (const f of lu) {
        if (f.type !== 3) continue;
        const kind = surfaceKind(String(f.props.class ?? ''));
        for (const poly of f.parts) pushSurface(surfaces, f.id, kind, poly.map(([lx, ly]) => conv(lx, ly)));
      }
    }
    const wl = tile.layers.get('water');
    if (wl) {
      const conv = convFor('water');
      for (const f of wl) {
        if (f.type !== 3) continue;
        const cls = String(f.props.class ?? '');
        if (cls === 'swimming_pool') continue;
        for (const poly of f.parts) pushSurface(surfaces, f.id, 'water', poly.map(([lx, ly]) => conv(lx, ly)));
      }
    }
  }

  // Full-detail tiles: complete building footprints + rich land surfaces. They
  // carry no heights, so each footprint borrows the height of the OpenMapTiles
  // building that covers it (else the nearest one, else a footprint-size
  // default scaled by the surrounding settlement).
  if (detailTiles.length) {
    const nearHints = (x: number, y: number): number | null => {
      let best: number | null = null;
      let bestD = Infinity;
      for (const h of heightHints) {
        if (x < h.x - 90 || x > h.x + 90 || y < h.y - 90 || y > h.y + 90) continue;
        const d = Math.hypot(x - h.x, y - h.y);
        if (d < bestD) { bestD = d; best = h.h; }
      }
      return best;
    };
    const exactHint = (x: number, y: number): number | null => {
      for (const h of heightHints) {
        if (x < h.x - 80 || x > h.x + 80 || y < h.y - 80 || y > h.y + 80) continue;
        if (pointInRing(x, y, h.ring)) return h.h;
      }
      return null;
    };
    const placeWeight = (x: number, y: number): number => {
      let w = 0.35;
      for (const p of places) {
        if (p.kind !== 'place') continue;
        const cls = p.cls.toLowerCase();
        const base = cls === 'city' ? 1 : cls === 'town' || cls === 'borough' ? 0.85
          : cls === 'suburb' || cls === 'quarter' || cls === 'neighbourhood' ? 0.7
            : cls === 'village' ? 0.55 : cls === 'hamlet' ? 0.4 : 0.3;
        const d = Math.hypot(x - p.world.x, y - p.world.y);
        const v = base * Math.exp(-(d * d) / (2 * 900 * 900));
        if (v > w) w = v;
      }
      return w;
    };

    const detail: BuildingData[] = [];
    const surf: GroundPoly[] = [];
    for (const raw of detailTiles) {
      if (!raw.bytes.length) continue;
      const tile = decodeMvt(raw.bytes);
      const convFor = (layerName: string) => (lx: number, ly: number): GroundPoint => {
        const extent = tile.layerExtents.get(layerName) ?? tile.extent;
        const lng = ((raw.tx + lx / extent) / tileN(raw.z)) * 360 - 180;
        const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * ((raw.ty + ly / extent) / tileN(raw.z)))));
        return frame.groundFromLngLat(lng, (latRad * 180) / Math.PI);
      };

      const bl = tile.layers.get('buildings');
      if (bl) {
        const conv = convFor('buildings');
        for (const f of bl) {
          for (const part of f.parts) {
            if (part.length < 3) continue;
            let pts = part.map(([lx, ly]) => conv(lx, ly));
            if (pts.length > 1 && pts[0].x === pts[pts.length - 1].x && pts[0].y === pts[pts.length - 1].y) {
              pts = pts.slice(0, -1);
            }
            if (pts.length < 3) continue;
            const area = ringArea(pts);
            if (area < 12) continue; // sheds/garages: noise at street level
            const c = ringCentroid(pts);
            if (!ownedHere(c)) continue;
            const hint = exactHint(c.x, c.y) ?? nearHints(c.x, c.y);
            const w = placeWeight(c.x, c.y);
            const base = 4.2 + w * 9.5;
            const sizeFactor = 0.72 + Math.min(1.35, Math.sqrt(area) / 26);
            let heightM = hint ?? clamp(base * sizeFactor, 3, 42);
            if (hint === null && area > 1600) heightM = Math.max(heightM, 9 + w * 12);
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const p of pts) {
              minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
              minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
            }
            detail.push({
              id: Math.round(c.x * 10) * 1000003 + Math.round(c.y * 10),
              kind: 'detail',
              heightM: clamp(heightM, 3, MAX_BUILDING_HEIGHT_M),
              polygon: pts,
              minX, maxX, minY, maxY,
              colour: null,
            });
            if (detail.length >= 900) break;
          }
          if (detail.length >= 900) break;
        }
      }

      const addLayer = (name: string, kindOf: (props: Record<string, unknown>) => SurfaceKind | null) => {
        const layer = tile.layers.get(name);
        if (!layer) return;
        const conv = convFor(name);
        for (const f of layer) {
          if (f.type !== 3) continue;
          const kind = kindOf(f.props);
          if (!kind) continue;
          for (const poly of f.parts) pushSurface(surf, f.id, kind, poly.map(([lx, ly]) => conv(lx, ly)));
        }
      };
      addLayer('land', (p) => surfaceKind(String(p.kind ?? '')));
      addLayer('sites', (p) => surfaceKind(String(p.kind ?? '')));
      addLayer('water_polygons', () => 'water');
      addLayer('street_polygons', () => 'pavement');
      // Buildings drawn from the full-detail layer; OMT footprints only fall
      // back when a detail tile failed to arrive.
      detailBuildings = detail;
      detailSurfaces = surf;
    }
  }

  // Shrink mapped buildings away from roads ONCE at assembly (A4) and sample
  // road polylines once for index + renderer (A3).
  const shrunk = (detailBuildings ?? buildings).map((b) => shrinkAwayFromRoads(b, roads));
  for (const r of roads) {
    r.sampledPts = sampleRoadPoints(r.pts);
  }

  return {
    cellX: cx,
    cellY: cy,
    roads,
    buildings: shrunk,
    infill: [],
    parkPolys,
    points,
    places,
    surfaces: detailBuildings ? detailSurfaces : surfaces,
    frameEpoch: frame.epoch,
  };
}

function tileN(z: number): number {
  return Math.pow(2, z);
}
