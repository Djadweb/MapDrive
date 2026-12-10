// DEM elevation sampling from free Terrarium tiles (Mapzen/AWS).
//
// Tiles: https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png
// Pure sampling math lives in demSample.ts (worker-safe). This module owns
// DOM image decoding, the byte-capped pixel cache, and retrying fetches
// (08 sections 3.1/3.5). Pixel tiles are global-keyed (z/x/y) and survive
// GeoFrame changes; ground points convert through the current frame.

import { clamp, type GeoFrame, type GroundPoint } from '../geo';
import { ByteLruCache } from '../map-data/byteCache';
import { fetchWithRetry } from '../map-data/fetchWithRetry';
import {
  demTileRange,
  groundToTileFraction,
  sampleBilinear,
  type DemTilePixels,
  type GroundBounds,
} from './demSample';

export { terrariumElevation, sampleBilinear, lngLatToTileFraction, groundToTileFraction } from './demSample';

const TILE_URL_TEMPLATE =
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const DEFAULT_ZOOM = 14;
const DEFAULT_CACHE_MIB = 16;
const CELL_SIZE = 300; // true metres, mirrors CELL_SIZE in ../map-data/osm
const CELL_MARGIN = 160; // metres beyond the cell fetched by ensureCell
const MAX_ZOOM = 22;

interface TileData {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

/** Wrap a tile column into [0, n) (antimeridian-safe). */
function wrapTileX(x: number, n: number): number {
  return ((x % n) + n) % n;
}

/** Rasterise onto a canvas (OffscreenCanvas preferred) and read the pixels. */
function drawToTileData(source: CanvasImageSource, width: number, height: number): TileData | null {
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
  private readonly tiles = new ByteLruCache<TileData>(DEFAULT_CACHE_MIB * 1024 * 1024);
  private readonly pending = new Map<string, Promise<TileData | null>>();
  private frame: GeoFrame | null = null;

  constructor(zoom = DEFAULT_ZOOM, frame?: GeoFrame, cacheMiB = DEFAULT_CACHE_MIB) {
    this.zoom = Number.isFinite(zoom) ? clamp(Math.floor(zoom), 0, MAX_ZOOM) : DEFAULT_ZOOM;
    this.frame = frame ?? null;
    this.tiles.setCapBytes(Math.max(1, cacheMiB) * 1024 * 1024);
  }

  setFrame(frame: GeoFrame) {
    this.frame = frame;
  }

  setCacheMiB(miB: number) {
    this.tiles.setCapBytes(Math.max(1, miB) * 1024 * 1024);
  }

  get cacheBytes(): number {
    return this.tiles.totalBytes;
  }

  private requireFrame(): GeoFrame {
    if (!this.frame) throw new Error('ElevationSampler used before setFrame()');
    return this.frame;
  }

  /**
   * Fetch & cache all tiles covering the 300 m cell (cx,cy) expanded by
   * ~160 m margin. Resolves true if at least one covering tile is available.
   */
  async ensureCell(cx: number, cy: number): Promise<boolean> {
    const bounds: GroundBounds = {
      x0: cx * CELL_SIZE - CELL_MARGIN,
      x1: (cx + 1) * CELL_SIZE + CELL_MARGIN,
      y0: cy * CELL_SIZE - CELL_MARGIN,
      y1: (cy + 1) * CELL_SIZE + CELL_MARGIN,
    };
    const frame = this.requireFrame();
    const { txStart, txEnd, tyStart, tyEnd, n } = demTileRange(frame, bounds, this.zoom);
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
   * Pixel-tile copies covering `bounds` for a worker build job, plus whether
   * coverage is complete (every needed tile present). Copies are plain
   * structured-clone payloads — cache buffers are never transferred/detached.
   */
  snapshotForBounds(bounds: GroundBounds): { tiles: DemTilePixels[]; complete: boolean } {
    if (!this.frame) return { tiles: [], complete: false };
    const { txStart, txEnd, tyStart, tyEnd, n } = demTileRange(this.frame, bounds, this.zoom);
    const tiles: DemTilePixels[] = [];
    let complete = true;
    for (let tx = txStart; tx <= txEnd; tx++) {
      const wrappedX = wrapTileX(tx, n);
      for (let ty = tyStart; ty <= tyEnd; ty++) {
        const hit = this.tiles.get(tileKey(this.zoom, wrappedX, ty));
        if (!hit) {
          complete = false;
          continue;
        }
        tiles.push({ tx: wrappedX, ty, data: hit.data, width: hit.width, height: hit.height });
      }
    }
    return { tiles, complete };
  }

  /** Bilinear elevation in metres at w, or null if the needed tile isn't loaded. */
  heightAt(w: GroundPoint): number | null {
    if (!this.frame) return null;
    const { fx, fy } = groundToTileFraction(this.frame, w, this.zoom);
    const n = Math.pow(2, this.zoom);
    const txRaw = Math.floor(fx);
    const tyRaw = Math.floor(fy);
    const tx = wrapTileX(txRaw, n);
    const ty = clamp(tyRaw, 0, n - 1);
    const tile = this.tiles.get(tileKey(this.zoom, tx, ty));
    if (!tile) return null;
    const px = (fx - txRaw) * tile.width - 0.5;
    const py = (fy - tyRaw) * tile.height - 0.5;
    return sampleBilinear(tile.data, tile.width, tile.height, px, py);
  }

  has(w: GroundPoint): boolean {
    return this.heightAt(w) !== null;
  }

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

  private fetchTile(tx: number, ty: number): Promise<TileData | null> {
    const key = tileKey(this.zoom, tx, ty);
    const hit = this.tiles.get(key);
    if (hit) return Promise.resolve(hit);
    const inflight = this.pending.get(key);
    if (inflight) return inflight;
    const p = this.loadTile(tx, ty)
      .then((tile) => {
        this.pending.delete(key);
        if (tile) this.tiles.set(key, tile, tile.data.byteLength);
        return tile;
      })
      .catch(() => {
        this.pending.delete(key);
        return null;
      });
    this.pending.set(key, p);
    return p;
  }

  private async loadTile(tx: number, ty: number): Promise<TileData | null> {
    try {
      const url = TILE_URL_TEMPLATE.replace('{z}', String(this.zoom))
        .replace('{x}', String(tx))
        .replace('{y}', String(ty));
      const res = await fetchWithRetry(url, {}, { timeoutMs: 10000 });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (blob.size === 0) return null;
      return await decodeTerrariumTile(blob);
    } catch {
      return null;
    }
  }
}
