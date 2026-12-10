// DEM elevation sampling from free Terrarium elevation tiles (Mapzen/AWS).
//
// Tiles: https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png
// (256x256 PNGs, standard slippy-map addressing). Terrarium encoding packs a
// signed height in metres into RGB: elevation = R*256 + G + B/256 - 32768
// (can be negative, e.g. below sea level / Death Valley).
//
// Pure geo + DOM canvas APIs only — no three.js.

import { clamp, type GeoFrame, type GroundPoint } from '../geo';

const TILE_URL_TEMPLATE =
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const DEFAULT_ZOOM = 14; // ~2.4 km tile at the equator, ~9.5 m/px
const MAX_CACHED_TILES = 40;
const CELL_SIZE = 300; // true metres, mirrors CELL_SIZE in ../map-data/osm
const CELL_MARGIN = 160; // metres beyond the cell fetched by ensureCell
const MAX_LAT = 85.05112878; // Web-Mercator latitude limit
const MAX_ZOOM = 22;

interface TileData {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Decode one Terrarium RGB pixel to elevation in metres (can be negative). */
export function terrariumElevation(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

/**
 * Fractional slippy-map tile coordinates of a lng/lat at `zoom`:
 * fx = (lng+180)/360 * 2^z, fy from the Mercator latitude formula.
 * Range is ~[0, 2^z]; fx may equal 2^z at lng = 180 (callers wrap tile x).
 * This is tile-boundary math (Mercator), kept inside elevation/osm/geo.
 */
export function lngLatToTileFraction(
  lng: number,
  lat: number,
  zoom: number,
): { fx: number; fy: number } {
  const n = Math.pow(2, zoom);
  const fx = ((lng + 180) / 360) * n;
  const clampedLat = clamp(lat, -MAX_LAT, MAX_LAT);
  const latRad = (clampedLat * Math.PI) / 180;
  const fy =
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { fx, fy };
}

/** Fractional tile coordinates of a ground point, through its frame. */
export function groundToTileFraction(
  frame: GeoFrame,
  w: GroundPoint,
  zoom: number,
): { fx: number; fy: number } {
  const { lng, lat } = frame.lngLatFromGround(w);
  return lngLatToTileFraction(lng, lat, zoom);
}

function elevationAt(
  data: Uint8ClampedArray,
  width: number,
  x: number,
  y: number,
): number {
  const i = (y * width + x) * 4;
  return terrariumElevation(data[i], data[i + 1], data[i + 2]);
}

/**
 * Bilinear elevation sample. `px`/`py` are continuous pixel coordinates where
 * integer values are pixel centres; coordinates clamp to the tile edges.
 * Interpolation happens in elevation space (each neighbour is decoded to
 * metres first), not by blending raw R/G/B (which would corrupt the packing).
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
    width < 1 ||
    height < 1 ||
    data.length < width * height * 4 ||
    !Number.isFinite(px) ||
    !Number.isFinite(py)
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
  const top =
    elevationAt(data, width, x0, y0) +
    (elevationAt(data, width, x1, y0) - elevationAt(data, width, x0, y0)) * tx;
  const bottom =
    elevationAt(data, width, x0, y1) +
    (elevationAt(data, width, x1, y1) - elevationAt(data, width, x0, y1)) * tx;
  return top + (bottom - top) * ty;
}

function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

/** Wrap a tile column into [0, n) (antimeridian-safe). */
function wrapTileX(x: number, n: number): number {
  return ((x % n) + n) % n;
}

/** Rasterise onto a canvas (OffscreenCanvas preferred) and read the pixels. */
function drawToTileData(
  source: CanvasImageSource,
  width: number,
  height: number,
): TileData | null {
  if (width < 1 || height < 1) return null;
  try {
    let data: Uint8ClampedArray;
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(source, 0, 0);
      data = ctx.getImageData(0, 0, width, height).data;
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(source, 0, 0);
      data = ctx.getImageData(0, 0, width, height).data;
    }
    return { data, width, height };
  } catch {
    return null;
  }
}

/** Decode a tile PNG blob to raw pixels. Never throws. */
async function decodeTerrariumTile(blob: Blob): Promise<TileData | null> {
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(blob);
      return drawToTileData(bitmap, bitmap.width, bitmap.height);
    } catch {
      // fall through to the <img> path
    } finally {
      bitmap?.close();
    }
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('tile image decode failed'));
      img.src = objectUrl;
    });
    return drawToTileData(img, img.naturalWidth, img.naturalHeight);
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export class ElevationSampler {
  readonly zoom: number;
  private readonly tiles = new Map<string, TileData>();
  private readonly pending = new Map<string, Promise<TileData | null>>();
  /** Current ground frame; ground points are converted through it. Tiles are
   *  keyed by z/x/y and survive a frame change (global-keyed, 08 2.3 rule 3). */
  private frame: GeoFrame | null = null;

  constructor(zoom = DEFAULT_ZOOM, frame?: GeoFrame) {
    this.zoom = Number.isFinite(zoom)
      ? clamp(Math.floor(zoom), 0, MAX_ZOOM)
      : DEFAULT_ZOOM;
    this.frame = frame ?? null;
  }

  setFrame(frame: GeoFrame) {
    this.frame = frame;
  }

  private requireFrame(): GeoFrame {
    if (!this.frame) throw new Error('ElevationSampler used before setFrame()');
    return this.frame;
  }

  /**
   * Fetch & cache all tiles covering the 300m cell (cx,cy) expanded by ~160m
   * margin (typically 1–4 tiles at z14). Resolves true if at least one tile
   * covering the area is available afterwards.
   */
  async ensureCell(cx: number, cy: number): Promise<boolean> {
    const x0 = cx * CELL_SIZE - CELL_MARGIN;
    const x1 = (cx + 1) * CELL_SIZE + CELL_MARGIN;
    const y0 = cy * CELL_SIZE - CELL_MARGIN;
    const y1 = (cy + 1) * CELL_SIZE + CELL_MARGIN;
    // SW/NE corners suffice locally: lng grows with ground x and lat with
    // ground y, aside from the antimeridian wrap handled below.
    const frame = this.requireFrame();
    const sw = groundToTileFraction(frame, { x: x0, y: y0 }, this.zoom);
    const ne = groundToTileFraction(frame, { x: x1, y: y1 }, this.zoom);
    const n = Math.pow(2, this.zoom);
    let txStart = Math.floor(sw.fx);
    let txEnd = Math.floor(ne.fx);
    if (txEnd < txStart) txEnd += n; // rect crosses the antimeridian
    const tyStart = clamp(Math.floor(ne.fy), 0, n - 1);
    const tyEnd = clamp(Math.floor(sw.fy), 0, n - 1);
    const jobs: Promise<TileData | null>[] = [];
    for (let tx = txStart; tx <= txEnd; tx++) {
      const wrappedX = wrapTileX(tx, n);
      for (let ty = tyStart; ty <= tyEnd; ty++) {
        jobs.push(this.fetchTile(wrappedX, ty));
      }
    }
    const results = await Promise.all(jobs);
    return results.some((tile) => tile !== null);
  }

  /** Fetch the tile containing w (no-op if loaded/in-flight). */
  async ensureWorld(w: GroundPoint): Promise<boolean> {
    const { fx, fy } = groundToTileFraction(this.requireFrame(), w, this.zoom);
    const n = Math.pow(2, this.zoom);
    const tx = wrapTileX(Math.floor(fx), n);
    const ty = clamp(Math.floor(fy), 0, n - 1);
    const tile = await this.fetchTile(tx, ty);
    return tile !== null;
  }

  /**
   * Bilinear elevation in metres at w, or null if the needed tile isn't
   * loaded. Along tile edges the sample clamps to the edge pixels rather
   * than blending with the neighbouring tile (acceptable for v1; the 160m
   * margin in ensureCell keeps cell interiors away from most edges).
   */
  heightAt(w: GroundPoint): number | null {
    if (!this.frame) return null; // no frame yet: degrade to "no grade", never crash
    const { fx, fy } = groundToTileFraction(this.frame, w, this.zoom);
    const n = Math.pow(2, this.zoom);
    const txRaw = Math.floor(fx);
    const tyRaw = Math.floor(fy);
    const tx = wrapTileX(txRaw, n);
    const ty = clamp(tyRaw, 0, n - 1);
    const tile = this.tiles.get(tileKey(this.zoom, tx, ty));
    if (!tile) return null;
    // Pixel centres: fraction f within a tile maps to px = f*size - 0.5, so
    // integer px/py land exactly on pixel centres (sampler clamps edges).
    const px = (fx - txRaw) * tile.width - 0.5;
    const py = (fy - tyRaw) * tile.height - 0.5;
    return sampleBilinear(tile.data, tile.width, tile.height, px, py);
  }

  /** True if heightAt(w) would return a number. */
  has(w: GroundPoint): boolean {
    return this.heightAt(w) !== null;
  }

  /** True when tiles covering cell centre area are loaded (heightAt at centre). */
  hasCell(cx: number, cy: number): boolean {
    return this.has({
      x: (cx + 0.5) * CELL_SIZE,
      y: (cy + 0.5) * CELL_SIZE,
    });
  }

  /** Number of cached tiles (debug). */
  get tileCount(): number {
    return this.tiles.size;
  }

  /** Cached, in-flight, or fresh fetch of one tile. Never rejects. */
  private fetchTile(tx: number, ty: number): Promise<TileData | null> {
    const key = tileKey(this.zoom, tx, ty);
    const hit = this.tiles.get(key);
    if (hit) {
      // Refresh recency so actively used tiles survive eviction.
      this.tiles.delete(key);
      this.tiles.set(key, hit);
      return Promise.resolve(hit);
    }
    const inflight = this.pending.get(key);
    if (inflight) return inflight;
    const p = this.loadTile(tx, ty)
      .then((tile) => {
        this.pending.delete(key);
        if (tile) this.insertTile(key, tile);
        return tile;
      })
      .catch(() => {
        this.pending.delete(key);
        return null;
      });
    this.pending.set(key, p);
    return p;
  }

  private insertTile(key: string, tile: TileData): void {
    this.tiles.delete(key);
    this.tiles.set(key, tile);
    while (this.tiles.size > MAX_CACHED_TILES) {
      const oldest = this.tiles.keys().next().value;
      if (oldest === undefined) break;
      this.tiles.delete(oldest);
    }
  }

  private async loadTile(tx: number, ty: number): Promise<TileData | null> {
    try {
      const url = TILE_URL_TEMPLATE.replace('{z}', String(this.zoom))
        .replace('{x}', String(tx))
        .replace('{y}', String(ty));
      const res = await fetch(url);
      if (!res.ok) return null;
      const blob = await res.blob();
      if (blob.size === 0) return null;
      return await decodeTerrariumTile(blob);
    } catch {
      return null;
    }
  }
}
