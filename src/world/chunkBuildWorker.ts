// Build worker entry (08 section 3.3): decode MVT → assemble cell → infill
// once → DEM grid → chunk geometry arrays. One job at a time; cancellation
// is by job id set (a running job finishes, main discards by generation).
// Cache buffers arriving here are structured-clone copies — never detached.

import { GeoFrame } from '../geo';
import { assembleCell } from '../map-data/cellAssembly';
import type { RawTile } from '../map-data/tileService';
import { generateInfillBuildings } from './infill';
import { buildChunkGeometry, type ChunkGeometry } from './chunkGeometry';
import { buildHeightGridSampler, type DemTilePixels } from './demSample';
import type { ChunkData } from '../map-data/osm';

export interface BuildCellJob {
  id: number;
  epoch: number;
  generation: number;
  cellKey: string;
  cellX: number;
  cellY: number;
  frame: { anchorLng: number; anchorLat: number; epoch: number };
  tiles: RawTile[];
  /** Full-detail building/land tiles (best effort; may be empty). */
  detailTiles: RawTile[];
  demTiles: DemTilePixels[];
  demZoom: number;
  treeDensity: number;
  facadeCount: number;
}

export interface BuildCellResult {
  type: 'result';
  id: number;
  epoch: number;
  generation: number;
  cellKey: string;
  cellData: ChunkData;
  geometry: ChunkGeometry;
  stats: { decodeMs: number; buildMs: number; vertices: number };
}

export interface BuildCellError {
  type: 'error';
  id: number;
  cellKey: string;
  kind: 'decode' | 'build' | 'worker';
  message: string;
}

type WorkerMessage =
  | { type: 'buildCell'; job: BuildCellJob }
  | { type: 'cancel'; ids: number[] };

const cancelled = new Set<number>();
const DEM_MARGIN = 32; // metres beyond the cell covered by the height grid
const CELL = 300;

function collectTransferables(geometry: ChunkGeometry): Transferable[] {
  const out: Transferable[] = [];
  const push = (a: GeoArraysLike) => { out.push(a.buffer as ArrayBuffer); };
  const pushArrays = (g: { pos: Float32Array; norm: Float32Array; uv: Float32Array; col: Float32Array | null; idx: Uint32Array }) => {
    push(g.pos); push(g.norm); push(g.uv); if (g.col) push(g.col); push(g.idx);
  };
  pushArrays(geometry.ground);
  for (const b of geometry.buckets) pushArrays(b.arrays);
  for (const s of geometry.surfaces) pushArrays(s.arrays);
  for (const f of geometry.facades) pushArrays(f.arrays);
  if (geometry.roofProps) pushArrays(geometry.roofProps);
  for (const inst of geometry.instanced) out.push(inst.matrices.buffer as ArrayBuffer);
  return out;
}

type GeoArraysLike = { buffer: ArrayBufferLike };

self.onmessage = (e: MessageEvent<WorkerMessage>) => {
  const msg = e.data;
  if (msg.type === 'cancel') {
    for (const id of msg.ids) cancelled.add(id);
    return;
  }
  const job = msg.job;
  if (cancelled.has(job.id)) {
    cancelled.delete(job.id);
    return;
  }
  const t0 = performance.now();
  let cellData: ChunkData;
  try {
    const frame = new GeoFrame(job.frame.anchorLng, job.frame.anchorLat, job.frame.epoch);
    cellData = assembleCell(frame, job.cellX, job.cellY, job.tiles, job.detailTiles);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    (self as unknown as Worker).postMessage({ type: 'error', id: job.id, cellKey: job.cellKey, kind: 'decode', message } satisfies BuildCellError);
    return;
  }
  const t1 = performance.now();
  try {
    const infill = generateInfillBuildings(cellData.roads, cellData.buildings, cellData.places, job.cellX, job.cellY, cellData.parkPolys ?? [])
      .map((ib) => ({
        id: ib.id, kind: ib.kind, heightM: ib.heightM, polygon: ib.polygon,
        minX: ib.minX, maxX: ib.maxX, minY: ib.minY, maxY: ib.maxY,
      }));
    cellData = { ...cellData, infill };
    // parkPolys are a worker-only generator input; don't post them to the
    // main thread with every cell payload.
    delete cellData.parkPolys;
    const frame = new GeoFrame(job.frame.anchorLng, job.frame.anchorLat, job.frame.epoch);
    const bounds = {
      x0: job.cellX * CELL - DEM_MARGIN,
      x1: (job.cellX + 1) * CELL + DEM_MARGIN,
      y0: job.cellY * CELL - DEM_MARGIN,
      y1: (job.cellY + 1) * CELL + DEM_MARGIN,
    };
    const heightAt = buildHeightGridSampler(job.demTiles, frame, job.demZoom, bounds);
    const geometry = buildChunkGeometry(cellData, frame.anchorGround, job.treeDensity, heightAt, job.facadeCount);
    let vertices = 0;
    for (const b of geometry.buckets) vertices += b.arrays.idx.length;
    for (const f of geometry.facades) vertices += f.arrays.idx.length;
    const result: BuildCellResult = {
      type: 'result',
      id: job.id,
      epoch: job.epoch,
      generation: job.generation,
      cellKey: job.cellKey,
      cellData,
      geometry,
      stats: { decodeMs: t1 - t0, buildMs: performance.now() - t1, vertices },
    };
    (self as unknown as Worker).postMessage(result, collectTransferables(geometry));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    (self as unknown as Worker).postMessage({ type: 'error', id: job.id, cellKey: job.cellKey, kind: 'build', message } satisfies BuildCellError);
  }
};
