// Raw MVT tile fetch + byte-capped cache (08 sections 3.1/3.5). Main-thread
// only: fetches bytes, never decodes (decoding happens in the build worker).
// Failures are never cached as permanent nulls — the TileJSON template and
// each tile retry on the next ensure call (fetchWithRetry policy).

import { ByteLruCache } from './byteCache';
import { fetchWithRetry } from './fetchWithRetry';

export interface RawTile {
  z: number;
  tx: number;
  ty: number;
  bytes: Uint8Array; // raw PBF payload (0-length = legitimately empty tile)
}

export interface TileRange {
  z: number;
  tx0: number;
  tx1: number;
  ty0: number;
  ty1: number;
  n: number; // 2^z, for wrapping
}

export function tileKey(z: number, tx: number, ty: number): string {
  return `${z}/${tx}/${ty}`;
}

export function wrapTx(tx: number, n: number): number {
  return ((tx % n) + n) % n;
}

const TILEJSON_URL = 'https://tiles.openfreemap.org/planet';

export class TileService {
  private cache: ByteLruCache<RawTile>;
  private template: string | null = null;
  private templateInflight: Promise<string | null> | null = null;
  private concurrency: number;
  /** Tile keys whose last fetch failed (for StreamStatus/debug). */
  readonly failures = new Set<string>();
  tileFetches = 0;
  tileCacheHits = 0;

  constructor(cacheMiB: number, concurrency = 4) {
    this.cache = new ByteLruCache<RawTile>(cacheMiB * 1024 * 1024);
    this.concurrency = Math.max(1, concurrency);
  }

  get cacheBytes(): number {
    return this.cache.totalBytes;
  }

  get cacheTiles(): number {
    return this.cache.size;
  }

  setLimits(cacheMiB: number, concurrency: number) {
    this.cache.setCapBytes(cacheMiB * 1024 * 1024);
    this.concurrency = Math.max(1, concurrency);
  }

  /** Publish the pin set (tiles needed by currently desired cells). */
  setPins(keys: Iterable<string>) {
    this.cache.setPins(keys);
  }

  private async tileTemplate(): Promise<string | null> {
    if (this.template) return this.template;
    if (!this.templateInflight) {
      this.templateInflight = (async () => {
        try {
          const res = await fetchWithRetry(TILEJSON_URL, {}, { timeoutMs: 12000 });
          if (!res.ok) return null;
          const j = (await res.json()) as { tiles?: string[] };
          const tpl = j.tiles?.[0] ?? null;
          if (tpl) this.template = tpl; // success is cached; failure is not
          return tpl;
        } catch {
          return null;
        } finally {
          this.templateInflight = null;
        }
      })();
    }
    return this.templateInflight;
  }

  private async fetchTile(z: number, txRaw: number, ty: number): Promise<RawTile | null> {
    const n = Math.pow(2, z);
    const tx = wrapTx(txRaw, n);
    const key = tileKey(z, tx, ty);
    const hit = this.cache.get(key);
    if (hit) {
      this.tileCacheHits++;
      return hit;
    }
    const tpl = await this.tileTemplate();
    if (!tpl) {
      this.failures.add(key);
      return null;
    }
    const url = tpl
      .replace('{z}', String(z))
      .replace('{x}', String(tx))
      .replace('{y}', String(ty));
    try {
      const res = await fetchWithRetry(url, {}, { timeoutMs: 12000 });
      if (!res.ok) {
        this.failures.add(key);
        return null;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      // 200 with an empty body is a legitimately empty vector tile (cached
      // at 0 bytes); it assembles to no features in the worker.
      const tile: RawTile = { z, tx, ty, bytes };
      this.tileFetches++;
      this.failures.delete(key);
      this.cache.set(key, tile, bytes.byteLength);
      return tile;
    } catch {
      this.failures.add(key);
      return null;
    }
  }

  /**
   * Ensure every tile in range is cached (parallel, capped concurrency).
   * Returns the tiles that are available; range keys still in `failures`
   * after this call need a retry (coordinator decides via return value).
   */
  async ensureRange(range: TileRange): Promise<{ tiles: RawTile[]; missing: string[] }> {
    const jobs: { tx: number; ty: number }[] = [];
    for (let tx = range.tx0; tx <= range.tx1; tx++) {
      for (let ty = range.ty0; ty <= range.ty1; ty++) {
        jobs.push({ tx, ty });
      }
    }
    const missing: string[] = [];
    const tiles: RawTile[] = [];
    for (let i = 0; i < jobs.length; i += this.concurrency) {
      const batch = jobs.slice(i, i + this.concurrency);
      const results = await Promise.all(batch.map((j) => this.fetchTile(range.z, j.tx, j.ty)));
      results.forEach((t, k) => {
        if (t) tiles.push(t);
        else missing.push(tileKey(range.z, wrapTx(batch[k].tx, range.n), batch[k].ty));
      });
    }
    return { tiles, missing };
  }

  /** Synchronous cache lookup for a range (after ensureRange). */
  tilesForRange(range: TileRange): RawTile[] {
    const out: RawTile[] = [];
    for (let tx = range.tx0; tx <= range.tx1; tx++) {
      for (let ty = range.ty0; ty <= range.ty1; ty++) {
        const hit = this.cache.get(tileKey(range.z, wrapTx(tx, range.n), ty));
        if (hit) out.push(hit);
      }
    }
    return out;
  }

  clearFailures() {
    this.failures.clear();
  }

  /** Drop one cached payload (decode-error recovery: refetch on retry). */
  invalidate(key: string) {
    this.cache.delete(key);
    this.failures.delete(key);
  }
}
