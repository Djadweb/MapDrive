// Minimal Mapbox Vector Tile (MVT) decoder — enough for OpenMapTiles layers
// (transportation / building / landcover) without pulling in a heavy dep.

export interface MvtFeature {
  id: number;
  type: number; // 1 point, 2 linestring, 3 polygon
  props: Record<string, unknown>;
  /** Rings/parts in tile-local extent coordinates (y down). */
  parts: [number, number][][];
}

export interface MvtTile {
  extent: number;
  /** Per-layer extent (08 A6): layers may differ; `extent` is the last-seen fallback. */
  layerExtents: Map<string, number>;
  layers: Map<string, MvtFeature[]>;
}

class Reader {
  pos = 0;
  constructor(private buf: Uint8Array) {}

  varint(): number {
    let v = 0;
    let shift = 0;
    let b: number;
    do {
      b = this.buf[this.pos++];
      v |= (b & 0x7f) << shift;
      shift += 7;
    } while (b & 0x80);
    return v >>> 0;
  }

  varintBig(): bigint {
    let v = 0n;
    let shift = 0n;
    let b: number;
    do {
      b = this.buf[this.pos++];
      v |= BigInt(b & 0x7f) << shift;
      shift += 7n;
    } while (b & 0x80);
    return v;
  }

  bytes(): Uint8Array {
    const len = this.varint();
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  skip(wire: number) {
    if (wire === 0) this.varint();
    else if (wire === 2) this.bytes();
    else if (wire === 5) this.pos += 4;
    else if (wire === 1) this.pos += 8;
    else throw new Error(`bad wire type ${wire}`);
  }

  float32(): number {
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4).getFloat32(0, true);
    this.pos += 4;
    return v;
  }

  float64(): number {
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8).getFloat64(0, true);
    this.pos += 8;
    return v;
  }
}

type Value = string | number | boolean;

function readValue(buf: Uint8Array): Value {
  const r = new Reader(buf);
  let val: Value = '';
  while (r.pos < buf.length) {
    const tag = r.varint();
    const field = tag >> 3;
    const wire = tag & 7;
    if (field === 1) val = new TextDecoder().decode(r.bytes());
    else if (field === 2) val = r.float32();
    else if (field === 3) val = r.float64();
    else if (field === 4) val = Number(r.varintBig());
    else if (field === 5) val = Number(r.varintBig());
    else if (field === 6) {
      const n = r.varint();
      val = (n >>> 1) ^ -(n & 1);
    } else if (field === 7) val = r.varint() !== 0;
    else r.skip(wire);
  }
  return val;
}

function decodeGeometry(packed: Uint8Array): [number, number][][] {
  const r = new Reader(packed);
  const parts: [number, number][][] = [];
  let part: [number, number][] = [];
  let x = 0;
  let y = 0;
  const zigzag = (n: number) => (n >>> 1) ^ -(n & 1);
  while (r.pos < packed.length) {
    const cmd = r.varint();
    const id = cmd & 7;
    const count = cmd >> 3;
    if (id === 1) {
      // MoveTo — first point starts a new part; extras are standalone points.
      for (let i = 0; i < count; i++) {
        x += zigzag(r.varint());
        y += zigzag(r.varint());
        if (i === 0) {
          part = [[x, y]];
          parts.push(part);
        } else {
          parts.push([[x, y]]);
        }
      }
    } else if (id === 2) {
      for (let i = 0; i < count; i++) {
        x += zigzag(r.varint());
        y += zigzag(r.varint());
        part.push([x, y]);
      }
    } else if (id === 7) {
      // ClosePath — ring is implicitly closed.
      part = [];
    } else {
      throw new Error(`bad geometry command ${id}`);
    }
  }
  return parts.filter((p) => p.length > 0);
}

function readFeature(buf: Uint8Array, keys: string[], values: Value[]): MvtFeature {
  const r = new Reader(buf);
  let tags: number[] = [];
  let type = 0;
  let id = 0;
  let parts: [number, number][][] = [];
  while (r.pos < buf.length) {
    const tag = r.varint();
    const field = tag >> 3;
    const wire = tag & 7;
    // Field order as emitted by the tile producer (verified against live tiles):
    // 1=id (varint), 2=tags (packed), 3=type (varint enum), 4=geometry (packed).
    if (field === 1) id = Number(r.varintBig());
    else if (field === 2 && wire === 2) {
      const packed = r.bytes();
      const pr = new Reader(packed);
      tags = [];
      while (pr.pos < packed.length) tags.push(pr.varint());
    } else if (field === 3) type = r.varint();
    else if (field === 4 && wire === 2) parts = decodeGeometry(r.bytes());
    else {
      r.skip(wire);
    }
  }
  const props: Record<string, unknown> = {};
  for (let i = 0; i + 1 < tags.length; i += 2) {
    const k = keys[tags[i]];
    const v = values[tags[i + 1]];
    if (k !== undefined && v !== undefined) props[k] = v;
  }
  return { id, type, props, parts };
}

function readLayer(buf: Uint8Array): { name: string; extent: number; features: MvtFeature[] } {
  const r = new Reader(buf);
  let name = '';
  let extent = 4096;
  const keys: string[] = [];
  const values: Value[] = [];
  const featureBufs: Uint8Array[] = [];
  while (r.pos < buf.length) {
    const tag = r.varint();
    const field = tag >> 3;
    const wire = tag & 7;
    if (field === 15) r.varint();
    else if (field === 1 && wire === 2) name = new TextDecoder().decode(r.bytes());
    else if (field === 2 && wire === 2) featureBufs.push(r.bytes());
    else if (field === 3 && wire === 2) keys.push(new TextDecoder().decode(r.bytes()));
    else if (field === 4 && wire === 2) values.push(readValue(r.bytes()));
    else if (field === 5) extent = r.varint();
    else r.skip(wire);
  }
  return { name, extent, features: featureBufs.map((b) => readFeature(b, keys, values)) };
}

export function decodeMvt(buf: Uint8Array): MvtTile {
  const r = new Reader(buf);
  const layers = new Map<string, MvtFeature[]>();
  const layerExtents = new Map<string, number>();
  let extent = 4096;
  while (r.pos < buf.length) {
    const tag = r.varint();
    const field = tag >> 3;
    const wire = tag & 7;
    if (field === 3 && wire === 2) {
      const layer = readLayer(r.bytes());
      layers.set(layer.name, layer.features);
      layerExtents.set(layer.name, layer.extent);
      extent = layer.extent;
    } else r.skip(wire);
  }
  return { extent, layerExtents, layers };
}
