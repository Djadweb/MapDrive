import { clamp, normalizeHeading, type WorldPoint } from '../geo';
import type { OsmStore } from '../map-data/osm';
import type { InputState } from '../input';

const TOP_SPEED = 55; // m/s ≈ 198 km/h
const TOP_REVERSE = -14;

/**
 * Arcade vehicle model ported from the MapLibre-era physics.
 * Phase 2 swaps the integrator for Rapier behind this same interface:
 * step(dt, input) moves `world`/`headingDeg`/`speedMs`, with collision and
 * road-lock enforced against OsmStore data via enforceMovement().
 */
export class VehiclePhysics {
  world: WorldPoint;
  headingDeg: number;
  speedMs = 0;
  steerVis = 0;
  onRoad = true;
  surfaceCap = TOP_SPEED;
  roadLock: boolean;

  constructor(world: WorldPoint, headingDeg: number, roadLock = true) {
    this.world = world;
    this.headingDeg = normalizeHeading(headingDeg);
    this.roadLock = roadLock;
  }

  step(
    dt: number,
    input: InputState,
    store: OsmStore,
    demo: boolean,
    heightAt?: (w: WorldPoint) => number | null,
  ) {
    const prev: WorldPoint = { ...this.world };
    const steerTarget = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    this.steerVis += clamp(steerTarget - this.steerVis, -dt * 7, dt * 7);

    const accelerate = demo ? this.speedMs < 26 : input.accelerate;
    const brake = demo ? false : input.brake;
    const handbrake = demo ? false : input.handbrake;

    if (accelerate) {
      const taper = 1 - clamp(this.speedMs / TOP_SPEED, 0, 1) * 0.78;
      this.speedMs += 10.5 * taper * dt;
    }
    if (brake) {
      if (this.speedMs > 0.4) {
        this.speedMs -= 16 * dt;
      } else {
        const taper = 1 - clamp(Math.abs(this.speedMs / TOP_REVERSE), 0, 1) * 0.7;
        this.speedMs -= 8 * taper * dt;
      }
    }
    if (!accelerate && !brake) {
      this.speedMs -= this.speedMs * 0.35 * dt;
      if (Math.abs(this.speedMs) < 0.5) this.speedMs = 0;
    }
    if (handbrake) {
      const decel = 13 * dt;
      this.speedMs = Math.abs(this.speedMs) <= decel ? 0 : this.speedMs - Math.sign(this.speedMs) * decel;
    }

    // Gravity along the road grade (arcade-scaled): sample DEM height a few
    // metres ahead/behind along the heading. Only acts when moving or when
    // the driver is applying throttle/brake, so a parked car stays parked.
    if (heightAt && (accelerate || brake || demo || Math.abs(this.speedMs) > 1)) {
      const hRad0 = (this.headingDeg * Math.PI) / 180;
      const fx = Math.sin(hRad0), fy = Math.cos(hRad0);
      const hAhead = heightAt({ x: this.world.x + fx * 4, y: this.world.y + fy * 4 });
      const hBehind = heightAt({ x: this.world.x - fx * 4, y: this.world.y - fy * 4 });
      const hHere = heightAt(this.world);
      if (hAhead !== null && hBehind !== null && hHere !== null) {
        const grade = (hAhead - hBehind) / 8; // rise per metre along heading
        this.speedMs -= 9.81 * grade * dt * 0.75;
      }
    }

    const capTarget = this.onRoad ? TOP_SPEED : 9;
    this.surfaceCap += (capTarget - this.surfaceCap) * Math.min(1, dt * 1.5);
    if (this.speedMs > this.surfaceCap) {
      this.speedMs = Math.max(this.surfaceCap, this.speedMs - 9 * dt * (this.onRoad ? 0 : 2.2));
    }
    this.speedMs = clamp(this.speedMs, TOP_REVERSE, TOP_SPEED);

    const absSpeed = Math.abs(this.speedMs);
    const speedFactor = clamp(absSpeed / 5, 0, 1) * (1 - 0.5 * clamp(absSpeed / TOP_SPEED, 0, 1));
    const dirSign = this.speedMs >= 0 ? 1 : -1;
    const yawDegPerSec = this.steerVis * 105 * speedFactor * dirSign * (handbrake ? 1.55 : 1);
    this.headingDeg = normalizeHeading(this.headingDeg + yawDegPerSec * dt);

    const hRad = (this.headingDeg * Math.PI) / 180;
    this.world.x += Math.sin(hRad) * this.speedMs * dt;
    this.world.y += Math.cos(hRad) * this.speedMs * dt;
    const WORLD_W = 2 * Math.PI * 6378137;
    if (this.world.x > WORLD_W / 2) this.world.x -= WORLD_W;
    if (this.world.x < -WORLD_W / 2) this.world.x += WORLD_W;
    this.world.y = clamp(this.world.y, -12000000, 12000000);

    this.enforceMovement(prev, store);
  }

  private check(w: WorldPoint, store: OsmStore): { blocked: boolean; onRoad: boolean } {
    return { blocked: store.insideBuilding(w), onRoad: store.isNearRoad(w) };
  }

  private enforceMovement(prev: WorldPoint, store: OsmStore) {
    const cand = this.world;
    const dx = cand.x - prev.x;
    const dy = cand.y - prev.y;
    if (dx * dx + dy * dy < 0.16) return;
    const res = this.check(cand, store);
    this.onRoad = res.onRoad;
    const isBlocked = (r: { blocked: boolean; onRoad: boolean }) =>
      r.blocked || (this.roadLock && !r.onRoad);
    if (!isBlocked(res)) return;
    const slideX: WorldPoint = { x: cand.x, y: prev.y };
    const rx = this.check(slideX, store);
    if (!isBlocked(rx)) { this.world = slideX; this.onRoad = rx.onRoad; return; }
    const slideY: WorldPoint = { x: prev.x, y: cand.y };
    const ry = this.check(slideY, store);
    if (!isBlocked(ry)) { this.world = slideY; this.onRoad = ry.onRoad; return; }
    this.world = { ...prev };
    this.speedMs = 0;
  }
}
