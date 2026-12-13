// Pure DEM sampling (08 section 3.1): Terrarium decode, bilinear sampling,
// slippy tile fractions, and the smoothed height-grid sampler the build
// worker uses. No DOM, no three.js — safe in the worker.

import { clamp, type GeoFrame, type GroundPoint } from '../geo';

const MAX_LAT = 85.05112878; // Web-Mercator latitude limit

/** Decode one Terrarium RGB pixel to elevation in metres (can be negative). */
export function terrariumElevation(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

function elevationAt(data: Uint8ClampedArray, width: number, x: number, y: number): number {
  const i = (y * width + x) * 4;
  return terrariumElevation(data[i], data[i + 1], data[i + 2]);
}

/**
 * Bilinear elevation sample. `px`/`py` are continuous pixel coordinates where
 * integer values are pixel centres; coordinates clamp to tile edges.
 * Interpolation happens in elevation space (neighbours decoded first).
 * Returns 0 for empty/invalid input.
 */
export function sampleBilinear(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  px: number,
  py: number,
): number {
  if (
    width < 1 || height < 1 || data.length < width * height * 4 ||
    !Number.isFinite(px) || !Number.isFinite(py)
  ) {
    return 0;
  }
  const cx = clamp(px, 0, width - 1);
  const cy = clamp(py, 0, height - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const tx = cx - x0;
  const ty = cy - y0;
  const top = elevationAt(data, width, x0, y0) + (elevationAt(data, width, x1, y0) - elevationAt(data, width, x0, y0)) * tx;
  const bottom = elevationAt(data, width, x0, y1) + (elevationAt(data, width, x1, y1) - elevationAt(data, width, x0, y1)) * tx;
  return top + (bottom - top) * ty;
}

/** Fractional slippy-map tile coordinates of a lng/lat (tile-boundary math). */
export function lngLatToTileFraction(lng: number, lat: number, zoom: number): { fx: number; fy: number } {
  const n = Math.pow(2, zoom);
  const fx = ((lng + 180) / 360) * n;
  const clampedLat = clamp(lat, -MAX_LAT, MAX_LAT);
  const latRad = (clampedLat * Math.PI) / 180;
  const fy = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { fx, fy };
}

/** Fractional tile coordinates of a ground point, through its frame. */
export function groundToTileFraction(frame: GeoFrame, w: GroundPoint, zoom: number): { fx: number; fy: number } {
  const { lng, lat } = frame.lngLatFromGround(w);
  return lngLatToTileFraction(lng, lat, zoom);
}

export interface DemTilePixels {
  tx: number;
  ty: number;
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface GroundBounds {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** Tile range (inclusive, unwrapped tx may exceed n-1 at the antimeridian). */
export function demTileRange(frame: GeoFrame, bounds: GroundBounds, zoom: number) {
  const corners = [
    frame.lngLatFromGround({ x: bounds.x0, y: bounds.y0 }),
    frame.lngLatFromGround({ x: bounds.x1, y: bounds.y1 }),
  ];
  const sw = lngLatToTileFraction(corners[0].lng, corners[0].lat, zoom);
  const ne = lngLatToTileFraction(corners[1].lng, corners[1].lat, zoom);
  const n = Math.pow(2, zoom);
  let txStart = Math.floor(sw.fx);
  let txEnd = Math.floor(ne.fx);
  if (txEnd < txStart) txEnd += n; // rect crosses the antimeridian
  return {
    txStart,
    txEnd,
    tyStart: clamp(Math.floor(ne.fy), 0, n - 1),
    tyEnd: clamp(Math.floor(sw.fy), 0, n - 1),
    n,
  };
}

/**
 * Raw bilinear DEM height at a ground point from plain pixel tiles, or null
 * when the covering tile is not in the set. Edge samples clamp per tile.
 */
export function demHeightAt(
  tiles: DemTilePixels[],
  frame: GeoFrame,
  zoom: number,
  w: GroundPoint,
): number | null {
  const { fx, fy } = groundToTileFraction(frame, w, zoom);
  const n = Math.pow(2, zoom);
  const txRaw = Math.floor(fx);
  const tyRaw = Math.floor(fy);
  const tx = ((txRaw % n) + n) % n;
  const ty = clamp(tyRaw, 0, n - 1);
  const tile = tiles.find((t) => t.tx === tx && t.ty === ty);
  if (!tile) return null;
  const px = (fx - txRaw) * tile.width - 0.5;
  const py = (fy - tyRaw) * tile.height - 0.5;
  return sampleBilinear(tile.data, tile.width, tile.height, px, py);
}

/**
 * Smoothed terrain height mirroring WorldRenderer.terrainHeightAt: 24-point
 * ring (r=16/30 m) 20th-percentile (DSM rooftop rejection) averaged with the
 * centre. Used per grid node in the worker.
 */
export function smoothedDemHeightAt(
  tiles: DemTilePixels[],
  frame: GeoFrame,
  zoom: number,
  w: GroundPoint,
): number | null {
  const vals: number[] = [];
  for (const r of [16, 30]) {
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      const h = demHeightAt(tiles, frame, zoom, { x: w.x + Math.cos(a) * r, y: w.y + Math.sin(a) * r });
      if (h !== null) vals.push(h);
    }
  }
  const centre = demHeightAt(tiles, frame, zoom, w);
  if (centre === null && !vals.length) return null;
  if (!vals.length) return centre;
  vals.sort((a, b) => a - b);
  const ground = vals[Math.floor(vals.length * 0.2)];
  return centre === null ? ground : (ground + Math.min(centre, ground + 2.5)) / 2;
}

/**
 * World-locked terrain lattice. Every chunk samples the same global grid
 * nodes, independent of its own origin. 16 m divides neither the 300 m cell
 * nor its margin by design: the grid must NOT restart at cell boundaries.
 */
export const WORLD_HEIGHT_GRID_STEP_M = 16;

/**
 * Height-grid sampler for chunk geometry: smoothed heights on the global
 * ground lattice, bilinear between nodes. Adjacent cells therefore return
 * identical heights at identical ground points, including their shared edge.
 * `bounds` only selects which global nodes to cover; it never shifts them.
 */
export function buildHeightGridSampler(
  tiles: DemTilePixels[],
  frame: GeoFrame,
  zoom: number,
  bounds: GroundBounds,
  gridStepM = WORLD_HEIGHT_GRID_STEP_M,
): (w: GroundPoint) => number | null {
  const step = gridStepM;
  const x0 = Math.floor(bounds.x0 / step) * step;
  const x1 = Math.ceil(bounds.x1 / step) * step;
  const y0 = Math.floor(bounds.y0 / step) * step;
  const y1 = Math.ceil(bounds.y1 / step) * step;
  const cols = Math.round((x1 - x0) / step) + 1;
  const rows = Math.round((y1 - y0) / step) + 1;
  const values: (number | null)[] = new Array(cols * rows).fill(null);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      values[j * cols + i] = smoothedDemHeightAt(tiles, frame, zoom, {
        x: x0 + i * step,
        y: y0 + j * step,
      });
    }
  }
  return (w: GroundPoint) => {
    const fx = (w.x - x0) / step;
    const fy = (w.y - y0) / step;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const at = (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= cols || y >= rows) return null;
      return values[y * cols + x];
    };
    const v00 = at(ix, iy);
    const v10 = at(ix + 1, iy);
    const v01 = at(ix, iy + 1);
    const v11 = at(ix + 1, iy + 1);
    // A missing corner must not clamp to a different per-cell edge node and
    // create a plateau/step. Use the same global smoothed sample instead;
    // complete worker snapshots make this a rare outside-coverage fallback.
    if (v00 === null || v10 === null || v01 === null || v11 === null) {
      return smoothedDemHeightAt(tiles, frame, zoom, w);
    }
    const top = v00 + (v10 - v00) * tx;
    const bottom = v01 + (v11 - v01) * tx;
    return top + (bottom - top) * ty;
  };
}
