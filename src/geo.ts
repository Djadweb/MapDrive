// Geography helpers: physics happens in Web-Mercator metres (world x/y),
// the map/car layer work in lng/lat. Never do physics directly in degrees.

const R = 6378137; // Earth radius used by Web Mercator

export interface WorldPoint {
  x: number; // metres east from lng 0
  y: number; // metres north (Mercator)
}

export function lngLatToWorld(lng: number, lat: number): WorldPoint {
  const clamped = Math.max(-85.05, Math.min(85.05, lat));
  const clRad = (clamped * Math.PI) / 180;
  return {
    x: (R * lng * Math.PI) / 180,
    y: R * Math.log(Math.tan(Math.PI / 4 + clRad / 2)),
  };
}

export function worldToLngLat(p: WorldPoint): { lng: number; lat: number } {
  const lng = normalizeLng((p.x / R) * (180 / Math.PI));
  const lat = (2 * Math.atan(Math.exp(p.y / R)) - Math.PI / 2) * (180 / Math.PI);
  return { lng, lat };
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
