import { clamp, normalizeHeading, type GroundPoint } from '../geo';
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
  world: GroundPoint;
  headingDeg: number;
  speedMs = 0;
  /** Substep-aligned ground distance (m), accumulated post-collision per
   *  physics step. QA P2(a): drive probes compare this against haversine. */
  odometerM = 0;
  steerVis = 0;
  onRoad = true;
  surfaceCap = TOP_SPEED;
  roadLock: boolean;
  /** Travelled distance / elapsed time since the last enforceMovement check
   *  (F1 fix: checks run every <=0.5 m travelled or <=0.1 s, whichever first,
   *  so tested intervals stay <=1.0 m at any speed incl. top-speed substeps). */
  private moveCheckDistM = 0;
  private moveCheckTimeS = 0;
  /** Last position that passed a check (not blocked); slide/revert targets
   *  are anchored here so throttled checks cannot creep past a tolerance
   *  edge one unchecked interval at a time. Null until the first good check. */
  private lastGoodPos: GroundPoint | null = null;
  /** World at the end of the previous step; a >2 m jump means an external
   *  teleport/snap replaced `world` (new GeoFrame), so check state resets. */
  private lastStepWorld: GroundPoint | null = null;
  /** Set by the spawn-inside eject in enforceMovement; step() must not count
   *  the eject displacement as driven distance in the odometer. */
  private ejectedThisStep = false;

  constructor(world: GroundPoint, headingDeg: number, roadLock = true) {
    this.world = world;
    this.headingDeg = normalizeHeading(headingDeg);
    this.roadLock = roadLock;
  }

  step(
    dt: number,
    input: InputState,
    store: OsmStore,
    demo: boolean,
    heightAt?: (w: GroundPoint) => number | null,
  ) {
    if (this.lastStepWorld && Math.hypot(this.world.x - this.lastStepWorld.x, this.world.y - this.lastStepWorld.y) > 2) {
      this.lastGoodPos = null;
      this.moveCheckDistM = 0;
      this.moveCheckTimeS = 0;
    }
    this.ejectedThisStep = false;
    const prev: GroundPoint = { ...this.world };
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
    // Ground coordinates are anchor-local true metres: no Mercator world
    // wrap/clamp (08 section 4). Travel/teleport resets the frame instead.

    this.enforceMovement(prev, store, dt);
    const travelled = Math.hypot(this.world.x - prev.x, this.world.y - prev.y);
    if (!this.ejectedThisStep && travelled < 50) this.odometerM += travelled;
    this.lastStepWorld = { ...this.world };
  }

  private check(w: GroundPoint, store: OsmStore): { blocked: boolean; onRoad: boolean } {
    return { blocked: store.insideBuilding(w), onRoad: store.isNearRoad(w) };
  }

  private enforceMovement(prev: GroundPoint, store: OsmStore, dt: number) {
    const cand = this.world;
    // Building safety every substep (cheap bbox scan in buildingDepth):
    // a candidate inside a footprint slides along the face from the
    // previous substep position (outside by induction) or reverts to it,
    // so penetration past a face is at most one substep of travel. The
    // road scan below stays throttled. Escape rule: a car that starts the
    // substep already inside (snap-spawned before its cell loaded) may
    // keep moving while its penetration depth strictly decreases.
    const candDepth = store.buildingDepth(cand);
    let escaping = false;
    if (candDepth > 0) {
      const prevDepth = store.buildingDepth(prev);
      escaping = prevDepth > 0 && candDepth < prevDepth;
      if (!escaping) {
        const slideX: GroundPoint = { x: cand.x, y: prev.y };
        if (store.buildingDepth(slideX) === 0) { this.world = slideX; return; }
        const slideY: GroundPoint = { x: prev.x, y: cand.y };
        if (store.buildingDepth(slideY) === 0) { this.world = slideY; return; }
        // Spawn-inside rescue: the car started this substep already inside
        // a footprint (boot snap ran before the cell containing the
        // building loaded, so the snap guard could not see it). When the
        // snap heading does not decrease depth, escape-by-driving is
        // impossible and reverting to prev would trap the car inside
        // forever (speed reset every substep). Eject to the nearest
        // outside point instead. Only fires when prev was already inside,
        // so approach-from-outside collision (never inside) is unchanged.
        if (prevDepth > 0) {
          const exit = store.buildingExit(prev);
          if (exit) {
            this.world = exit;
            this.speedMs = 0;
            this.ejectedThisStep = true;
            this.lastGoodPos = null;
            this.moveCheckDistM = 0;
            this.moveCheckTimeS = 0;
            return;
          }
        }
        this.world = { ...prev };
        this.speedMs = 0;
        return;
      }
    }
    const dx = cand.x - prev.x;
    const dy = cand.y - prev.y;
    // F1: accumulate travelled distance/time and test the candidate at
    // travelled intervals <=1.0 m (0.5 m trigger + <=0.46 m max substep at
    // 55 m/s), refreshing onRoad within 1.0 m travelled or 0.1 s elapsed.
    this.moveCheckDistM += Math.hypot(dx, dy);
    this.moveCheckTimeS += dt;
    if (this.moveCheckDistM < 0.5 && this.moveCheckTimeS < 0.1) return;
    this.moveCheckDistM = 0;
    this.moveCheckTimeS = 0;
    const res = this.check(cand, store);
    this.onRoad = res.onRoad;
    const isBlocked = (r: { blocked: boolean; onRoad: boolean }) =>
      r.blocked || (this.roadLock && !r.onRoad);
    // Escaping a spawn-inside footprint (see above): the building component
    // does not block while depth strictly decreases; lastGoodPos is only
    // updated by a fully unblocked check, so slides stay anchored outside.
    if (escaping && !(this.roadLock && !res.onRoad)) return;
    if (!isBlocked(res)) { this.lastGoodPos = { ...cand }; return; }
    // Anchor slides/revert at the last position that passed a check, so a
    // blocked candidate cannot ratchet past an edge between throttled checks.
    const base = this.lastGoodPos ?? prev;
    const slideX: GroundPoint = { x: cand.x, y: base.y };
    const rx = this.check(slideX, store);
    if (!isBlocked(rx)) { this.world = slideX; this.onRoad = rx.onRoad; this.lastGoodPos = { ...slideX }; return; }
    const slideY: GroundPoint = { x: base.x, y: cand.y };
    const ry = this.check(slideY, store);
    if (!isBlocked(ry)) { this.world = slideY; this.onRoad = ry.onRoad; this.lastGoodPos = { ...slideY }; return; }
    this.world = { ...base };
    // F1: the flag must describe the final (reverted) position, not the
    // blocked candidate tested above.
    this.onRoad = this.check(base, store).onRoad;
    this.speedMs = 0;
  }
}
