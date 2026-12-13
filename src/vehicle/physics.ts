import { clamp, normalizeHeading, type GroundPoint } from '../geo';
import type { OsmStore } from '../map-data/osm';
import type { InputState } from '../input';

const TOP_REVERSE = -14;

/** Car body used for building collision: an oriented rectangle, tested
 *  exactly against footprint polygons (SAT-style corner/vertex/edge overlap,
 *  QA handoff 43 findings 1-2). 4.7 x 1.96 m, the envelope of all three cars.
 *  Replaces the five-circle capsule, which was 6.66 m long (1 m bumper
 *  standoff) and under-covered the sides between stations by 0.196 m. */
const BODY_HALF_LEN = 2.35;
const BODY_HALF_WIDTH = 0.98;

/**
 * Per-car handling profile fed into this physics (07 §4.1, Route A,
 * QA handoff 30). Absolutes are derived in config.ts from the contract
 * multipliers vs the Executive Sedan (top speed 55 m/s × multiplier);
 * `offRoadCapMps` is the tuned surface-cap target (measured-median
 * tuning in handoff 31 — the 07 nominal targets are 10.0/8.5/6.5 m/s).
 * The Sedan profile below is exactly the pre-Route-A shared behaviour
 * (top 55, accel ×1.00 on base 10.5, brake 16, steer 7/s, yaw 105°/s,
 * speed sensitivity 0.5) except the off-road cap target, tuned from the
 * old shared 9 m/s so the measured Sedan median lands in its band.
 */
export interface HandlingProfile {
  topSpeedMps: number;
  accelMult: number;
  brakeMult: number;
  steerRatePerSec: number;
  yawDegPerSec: number;
  speedSens: number;
  offRoadCapMps: number;
}

export const SEDAN_HANDLING: HandlingProfile = {
  topSpeedMps: 55,
  accelMult: 1,
  brakeMult: 1,
  steerRatePerSec: 7,
  yawDegPerSec: 105,
  speedSens: 0.5,
  offRoadCapMps: 9.7,
};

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
  /** Smoothed road-consistent grade supplied by the renderer at 10 Hz. When
   * set, this replaces direct height sampling so raw DSM rooftops cannot kick
   * the speed. Null until the first valid sample / in offline probes. */
  roadGrade: number | null = null;
  surfaceCap = SEDAN_HANDLING.topSpeedMps;
  /** Active per-car handling (07 §4.1). Set from CarDef via setHandling()
   *  at boot and on every car change; defaults to the Sedan profile so
   *  the pre-Route-A behaviour is preserved when never set. */
  handling: HandlingProfile = { ...SEDAN_HANDLING };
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
  /** True when this step's final position was reverted specifically because
   *  road lock blocked leaving the road (never for building blocks). Cleared
   *  at the top of every step, so it is an edge-like one-step signal for the
   *  WD-05 explainer (07 §4.4, handoff 35). */
  roadLockBlockedThisStep = false;
  /** Debug: spawn-inside ejections performed (should stay 0 at boot). */
  ejectCount = 0;

  constructor(world: GroundPoint, headingDeg: number, roadLock = false) {
    this.world = world;
    this.headingDeg = normalizeHeading(headingDeg);
    this.roadLock = roadLock;
  }

  /** Switch the active car profile. Resets surfaceCap to the new car's
   *  top speed so off-road decay starts from a defined value (car
   *  changes happen stationary / between runs in practice). */
  setHandling(profile: HandlingProfile) {
    this.handling = { ...profile };
    this.surfaceCap = profile.topSpeedMps;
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
    this.roadLockBlockedThisStep = false;
    const prev: GroundPoint = { ...this.world };
    const steerTarget = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const h = this.handling;
    this.steerVis += clamp(steerTarget - this.steerVis, -dt * h.steerRatePerSec, dt * h.steerRatePerSec);

    // Throttle is surface-gated: off-road at or above the off-road cap the car
    // coasts/brakes but cannot add speed. Without this, surfaceCap eases from
    // topSpeed down to offRoadCap while throttle keeps adding speed, so a car
    // leaving the road at 92 km/h peaked at 101 km/h before the cap caught it
    // (QA handoff 47). On-road behaviour is identical (onRoad true).
    const wantAccelerate = demo ? this.speedMs < 26 : input.accelerate;
    const accelerate = wantAccelerate && (this.onRoad || this.speedMs < h.offRoadCapMps);
    const brake = demo ? false : input.brake;
    const handbrake = demo ? false : input.handbrake;

    if (accelerate) {
      const taper = 1 - clamp(this.speedMs / h.topSpeedMps, 0, 1) * 0.78;
      this.speedMs += 10.5 * h.accelMult * taper * dt;
    }
    if (brake) {
      if (this.speedMs > 0.4) {
        this.speedMs -= 16 * h.brakeMult * dt;
      } else {
        const taper = 1 - clamp(Math.abs(this.speedMs / TOP_REVERSE), 0, 1) * 0.7;
        this.speedMs -= 8 * h.brakeMult * taper * dt;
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

    // Gravity along a smooth road-consistent grade. The renderer supplies
    // roadGrade at 10 Hz from the same drawn surface used for seating; the
    // heightAt path is only an offline/test fallback, never the live raw DSM.
    if (accelerate || brake || demo || Math.abs(this.speedMs) > 1) {
      let grade = this.roadGrade;
      if (grade === null && heightAt) {
        const hRad0 = (this.headingDeg * Math.PI) / 180;
        const fx = Math.sin(hRad0), fy = Math.cos(hRad0);
        const hAhead = heightAt({ x: this.world.x + fx * 4, y: this.world.y + fy * 4 });
        const hBehind = heightAt({ x: this.world.x - fx * 4, y: this.world.y - fy * 4 });
        const hHere = heightAt(this.world);
        if (hAhead !== null && hBehind !== null && hHere !== null) grade = (hAhead - hBehind) / 8;
      }
      if (grade !== null) this.speedMs -= 9.81 * grade * dt * 0.75;
    }

    const capTarget = this.onRoad ? h.topSpeedMps : h.offRoadCapMps;
    this.surfaceCap += (capTarget - this.surfaceCap) * Math.min(1, dt * 1.5);
    if (this.speedMs > this.surfaceCap) {
      this.speedMs = Math.max(this.surfaceCap, this.speedMs - 9 * dt * (this.onRoad ? 0 : 2.2));
    }
    this.speedMs = clamp(this.speedMs, TOP_REVERSE, h.topSpeedMps);

    const absSpeed = Math.abs(this.speedMs);
    const speedFactor = clamp(absSpeed / 5, 0, 1) * (1 - h.speedSens * clamp(absSpeed / h.topSpeedMps, 0, 1));
    const dirSign = this.speedMs >= 0 ? 1 : -1;
    const yawDegPerSec = this.steerVis * h.yawDegPerSec * speedFactor * dirSign * (handbrake ? 1.55 : 1);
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
    return { blocked: this.bodyDepth(w, store) > 0, onRoad: store.isNearRoad(w) };
  }

  /** Worst penetration of the oriented car rectangle into any footprint (m). */
  private bodyDepth(at: GroundPoint, store: OsmStore): number {
    const rad = (this.headingDeg * Math.PI) / 180;
    return store.bodyBuildingRectDepth(at, Math.sin(rad), Math.cos(rad), BODY_HALF_LEN, BODY_HALF_WIDTH);
  }

  private enforceMovement(prev: GroundPoint, store: OsmStore, dt: number) {
    const cand = this.world;
    // Whole-body building safety every substep: the capsule test above keeps
    // the bumpers and sides out of walls, where the old centre-point test let
    // the nose sink ~2 m into a façade before the centre reached it. A
    // blocked candidate slides along the face from the previous substep
    // position (outside by induction) or reverts to it, so penetration is at
    // most one substep of travel. Escape rule: a car that starts the substep
    // already overlapping (snap-spawned before its cell loaded) may keep
    // moving while its penetration depth strictly decreases.
    const candDepth = this.bodyDepth(cand, store);
    let escaping = false;
    if (candDepth > 0) {
      const prevDepth = this.bodyDepth(prev, store);
      escaping = prevDepth > 0 && candDepth < prevDepth;
      if (!escaping) {
        const slideX: GroundPoint = { x: cand.x, y: prev.y };
        if (this.bodyDepth(slideX, store) === 0) { this.world = slideX; return; }
        const slideY: GroundPoint = { x: prev.x, y: cand.y };
        if (this.bodyDepth(slideY, store) === 0) { this.world = slideY; return; }
        // Spawn-inside rescue: the car started this substep already
        // overlapping a footprint (boot snap ran before the cell containing
        // the building loaded, so the snap guard could not see it). When the
        // snap heading does not decrease depth, escape-by-driving is
        // impossible and reverting to prev would trap the car inside
        // forever (speed reset every substep). Eject far enough out that the
        // whole body clears the wall. Only fires when prev was already
        // overlapping, so approach-from-outside collision is unchanged.
        if (prevDepth > 0) {
          const rad = (this.headingDeg * Math.PI) / 180;
          const exit = store.bodyRectExit(prev, Math.sin(rad), Math.cos(rad), BODY_HALF_LEN, BODY_HALF_WIDTH);
          if (exit) {
            this.world = exit;
            this.speedMs = 0;
            this.ejectedThisStep = true;
            this.ejectCount++;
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
    // Only the road-lock cause raises the explainer signal: a building block
    // (res.blocked) and a slide along the edge never do (handoff 35 §1).
    this.roadLockBlockedThisStep = this.roadLock && !res.blocked && !res.onRoad;
  }
}
