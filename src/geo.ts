// Geography helpers (step 1a: one true-metre system).
//
// Three explicit coordinate types, never mixed:
// - MercatorPoint: global Web-Mercator projection metres. Tile math only,
//   confined to geo/tile-boundary modules (osm tile ranges, elevation tiles).
// - GroundPoint: east/north offset from the current GeoFrame anchor, in
//   REAL metres. Everything gameplay-facing (physics, rendering, collision,
//   camera, minimap, traffic, labels, elevation sampling) uses this.
// - GeoFrame: anchor lng/lat + spherical tangent (ENU) basis + epoch, created
//   at boot and on travel/teleport. All lng/lat <-> ground conversion goes
//   through the frame, so the antimeridian needs no special case downstream.

const R = 6378137; // Earth sphere radius shared with the old Mercator code

export interface MercatorPoint {
  x: number; // projection metres east from lng 0
  y: number; // projection metres north (Mercator)
}

export interface GroundPoint {
  x: number; // true metres east of the anchor
  y: number; // true metres north of the anchor
}

/** Tile-boundary only: lng/lat -> Web-Mercator projection metres. */
export function lngLatToMercator(lng: number, lat: number): MercatorPoint {
  const clamped = Math.max(-85.05, Math.min(85.05, lat));
  const clRad = (clamped * Math.PI) / 180;
  return {
    x: (R * lng * Math.PI) / 180,
    y: R * Math.log(Math.tan(Math.PI / 4 + clRad / 2)),
  };
}

/** Tile-boundary only: Web-Mercator projection metres -> lng/lat. */
export function mercatorToLngLat(p: MercatorPoint): { lng: number; lat: number } {
  const lng = normalizeLng((p.x / R) * (180 / Math.PI));
  const lat = (2 * Math.atan(Math.exp(p.y / R)) - Math.PI / 2) * (180 / Math.PI);
  return { lng, lat };
}

/** Shift lng by whole turns so it sits nearest refLng (antimeridian-safe). */
export function unwrapLngNear(lng: number, refLng: number): number {
  return lng + 360 * Math.round((refLng - lng) / 360);
}

/**
 * Anchor-local spherical tangent frame (08 section 2.2). Anchor point A on the
 * sphere (radius R); east basis (-sin lon0, cos lon0, 0); north = up x east.
 * Forward/inverse use the tangent-plane coordinates normalised back to the
 * sphere; error is second-order (centimetres inside the streamed area).
 */
export class GeoFrame {
  /** Ground coordinates of the anchor itself: always the origin. */
  readonly anchorGround: GroundPoint = { x: 0, y: 0 };

  readonly anchorLng: number;
  readonly anchorLat: number;
  readonly epoch: number;

  constructor(anchorLng: number, anchorLat: number, epoch: number) {
    this.anchorLng = anchorLng;
    this.anchorLat = anchorLat;
    this.epoch = epoch;
    const lat0 = (anchorLat * Math.PI) / 180;
    const lng0 = (anchorLng * Math.PI) / 180;
    const cosLat = Math.cos(lat0);
    // Anchor point A on the sphere.
    this.ax = R * cosLat * Math.cos(lng0);
    this.ay = R * cosLat * Math.sin(lng0);
    this.az = R * Math.sin(lat0);
    // East basis.
    this.ex = -Math.sin(lng0);
    this.ey = Math.cos(lng0);
    this.ez = 0;
    // North basis = up x east, up = A / R.
    const ux = cosLat * Math.cos(lng0);
    const uy = cosLat * Math.sin(lng0);
    const uz = Math.sin(lat0);
    this.nx = uy * this.ez - uz * this.ey;
    this.ny = uz * this.ex - ux * this.ez;
    this.nz = ux * this.ey - uy * this.ex;
  }

  private ax: number;
  private ay: number;
  private az: number;
  private ex: number;
  private ey: number;
  private ez: number;
  private nx: number;
  private ny: number;
  private nz: number;

  /** lng/lat -> true-metre ground offset from the anchor. */
  groundFromLngLat(lng: number, lat: number): GroundPoint {
    const latRad = (lat * Math.PI) / 180;
    const lngRad = (lng * Math.PI) / 180;
    const cosLat = Math.cos(latRad);
    const px = R * cosLat * Math.cos(lngRad) - this.ax;
    const py = R * cosLat * Math.sin(lngRad) - this.ay;
    const pz = R * Math.sin(latRad) - this.az;
    return {
      x: px * this.ex + py * this.ey + pz * this.ez,
      y: px * this.nx + py * this.ny + pz * this.nz,
    };
  }

  /** True-metre ground offset -> lng/lat (lng normalised to [-180, 180]). */
  lngLatFromGround(p: GroundPoint): { lng: number; lat: number } {
    const qx = this.ax + this.ex * p.x + this.nx * p.y;
    const qy = this.ay + this.ey * p.x + this.ny * p.y;
    const qz = this.az + this.ez * p.x + this.nz * p.y;
    const len = Math.hypot(qx, qy, qz) || 1;
    // q is on the tangent plane, not yet on the sphere; normalising its
    // direction back to the sphere gives the lng/lat.
    const lat = (Math.asin(Math.max(-1, Math.min(1, qz / len))) * 180) / Math.PI;
    return { lng: normalizeLng((Math.atan2(qy, qx) * 180) / Math.PI), lat };
  }

  /** Tile-boundary helper: ground -> Mercator projection metres. */
  mercatorFromGround(p: GroundPoint): MercatorPoint {
    const { lng, lat } = this.lngLatFromGround(p);
    return lngLatToMercator(unwrapLngNear(lng, this.anchorLng), lat);
  }

  /** Tile-boundary helper: Mercator projection metres -> ground. */
  groundFromMercator(p: MercatorPoint): GroundPoint {
    const { lng, lat } = mercatorToLngLat(p);
    return this.groundFromLngLat(lng, lat);
  }

  /**
   * Scene-local (Three.js, origin at this anchor) ground offset for a point:
   * x east, y north, both true metres. Inverse of groundFromSceneLocal.
   */
  sceneLocalFromGround(p: GroundPoint): { x: number; z: number } {
    return { x: p.x - this.anchorGround.x, z: -(p.y - this.anchorGround.y) };
  }

  /** Inverse of sceneLocalFromGround: local XZ -> ground offset. */
  groundFromSceneLocal(x: number, z: number): GroundPoint {
    return { x: this.anchorGround.x + x, y: this.anchorGround.y - z };
  }
}

export function normalizeLng(lng: number): number {
  let l = lng;
  while (l > 180) l -= 360;
  while (l < -180) l += 360;
  return l;
}

export function normalizeHeading(deg: number): number {
  let d = deg % 360;
  if (d < 0) d += 360;
  return d;
}

/** Shortest-path interpolation between two compass headings (degrees). */
export function lerpHeading(a: number, b: number, t: number): number {
  let diff = ((b - a + 540) % 360) - 180;
  return normalizeHeading(a + diff * t);
}

/** Frame-rate independent exponential smoothing factor for a half-life in seconds. */
export function dampFactor(dt: number, halfLife = 0.12): number {
  return 1 - Math.exp(-dt / Math.max(halfLife, 0.001));
}

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
