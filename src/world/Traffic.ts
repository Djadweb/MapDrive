// Ambient traffic agents driving on the OSM road graph.
//
// Conventions (shared with main.ts / the player car):
// - World physics in ground metres (anchor-local true metres, x east, y north). headingDeg 0=north,
//   90=east; a moving object's THREE rotation.y = Math.PI - headingRad.
// - Mesh front is +Z. Right-hand traffic by default: agent offset to the
//   right of its travel direction; left-hand countries offset to the left.
//
// Agents are pooled (built once, reused). The junction graph is rebuilt only
// when OsmStore returns a new segment array reference.

import * as THREE from 'three';
import type { OsmStore, RoadSeg } from '../map-data/osm';
import type { GeoFrame, GroundPoint } from '../geo';

export interface TrafficDeps {
  store: OsmStore;
  /** Current ground frame (changes on travel; read fresh each update). */
  getFrame: () => GeoFrame;
  /** World -> game-local. Includes the PLAYER's ground height: override Y. */
  toLocal: (w: GroundPoint) => THREE.Vector3;
  /** Terrain/photo height approx for agents, in local-frame Y metres. */
  heightAt: (w: GroundPoint) => number;
  /** Add an object to the scene. */
  add: (o: THREE.Object3D) => void;
}

/**
 * Coarse heuristic: is this lng/lat in a left-hand-traffic country?
 * Bounding boxes only (UK/Ireland, Japan, Australia, NZ, India, South
 * Africa, Thailand, Malaysia). Border regions may misclassify. Default
 * (rest of world): right-hand traffic.
 */
export function isLeftHandTraffic(lng: number, lat: number): boolean {
  const inBox = (west: number, east: number, south: number, north: number): boolean =>
    lng >= west && lng <= east && lat >= south && lat <= north;
  if (inBox(-11, 2, 49, 59)) return true; // UK & Ireland
  if (inBox(129, 146, 31, 46)) return true; // Japan
  if (inBox(112, 154, -44, -10)) return true; // Australia
  if (inBox(166, 179, -48, -34)) return true; // New Zealand (west of antimeridian)
  if (inBox(-180, -172, -48, -34)) return true; // New Zealand (east of antimeridian)
  if (inBox(68, 89, 8, 35)) return true; // India
  if (inBox(16, 33, -35, -22)) return true; // South Africa
  if (inBox(98, 105, 6, 21)) return true; // Thailand
  if (inBox(100, 104, 1, 7)) return true; // Malaysia
  return false;
}

// ---------------------------------------------------------------- constants

const MAX_AGENTS = 10;
const SPAWN_INTERVAL_S = 0.8;
const SPAWN_RADIUS_M = 280;
const DESPAWN_RADIUS_M = 420;
const SPAWN_ATTEMPTS = 12;
const MIN_SPAWN_SECTOR_M = 3; // ignore degenerate segments when spawning (index segs are ~4 m samples since 1b A3)
const BUCKET_SIZE_M = 4;
const BUCKET_LINK_RADIUS_M = 3.5; // fallback junction link tolerance
const JUNCTION_SLOW_RADIUS_M = 18;
const PLAYER_STOP_DIST_M = 14;
const PLAYER_STOP_LATERAL_M = 3.5;
const ACCEL_MPS2 = 3;
const BRAKE_MPS2 = 6;
const WHEEL_RADIUS_M = 0.33;

const CAR_COLOURS = [
  0xb8bcc2, 0x39434e, 0x8c1f28, 0x1f4e79, 0xe8e8e6,
  0x2f6f4e, 0xd9a441, 0x5b4a8a, 0x703d2a, 0x243b53,
];

// ---------------------------------------------------------------- helpers

type DirSign = 1 | -1;

function clampNum(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function segLength(seg: RoadSeg): number {
  return Math.hypot(seg.bx - seg.ax, seg.by - seg.ay);
}

/** Cruise base by road class; per-agent factor (±20%) is applied on top. */
function baseSpeedForClass(roadClass: string): number {
  const cls = roadClass.toLowerCase();
  if (cls.includes('motorway') || cls.includes('trunk')) return 25;
  if (cls.includes('primary') || cls.includes('secondary')) return 13;
  if (cls.includes('service')) return 5;
  return 8.5; // residential / minor / tertiary / unclassified / link / other
}

function shuffle<T>(arr: T[]): void {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
}

// ---------------------------------------------------------------- internals

interface EndpointEntry {
  seg: RoadSeg;
  atA: boolean; // true: junction is at seg's A end (entering here => a->b)
  x: number;
  y: number;
}

interface AgentFrame {
  x: number; // world (lane-offset) position
  y: number;
  ux: number; // travel direction unit vector (world)
  uy: number;
}

interface Agent {
  active: boolean;
  seg: RoadSeg | null;
  length: number; // cached seg length
  t: number; // metres along seg from A
  dirSign: DirSign;
  speed: number; // m/s
  targetSpeed: number; // cruise for current seg (class base * factor)
  speedFactor: number; // 0.8..1.2, fixed per activation
  mesh: THREE.Group;
  wheelPivots: THREE.Group[];
}

interface Candidate {
  seg: RoadSeg;
  dirSign: DirSign;
  length: number;
  dot: number; // travel-dir dot: 1 = straight on
}

// ---------------------------------------------------------------- manager

export class TrafficManager {
  group: THREE.Group;

  private readonly deps: TrafficDeps;
  private readonly pool: Agent[] = [];
  private segsRef: RoadSeg[] | null = null;
  private readonly endpointIndex = new Map<string, EndpointEntry[]>();
  private readonly bucketIndex = new Map<string, EndpointEntry[]>();
  private enabled = true;
  private disposed = false;
  private leftHandTraffic = false;
  private spawnTimer = 0;

  constructor(deps: TrafficDeps) {
    this.deps = deps;
    this.group = new THREE.Group();
    this.group.name = 'traffic';
    this.buildPool();
    this.deps.add(this.group);
  }

  get agentCount(): number {
    let n = 0;
    for (const a of this.pool) if (a.active) n++;
    return n;
  }

  setEnabled(v: boolean): void {
    this.enabled = v;
    this.group.visible = v;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.group.parent?.remove(this.group);
    for (const a of this.pool) {
      a.active = false;
      a.seg = null;
      a.mesh.visible = false;
    }
    this.pool.length = 0;
    this.endpointIndex.clear();
    this.bucketIndex.clear();
    const geos = new Set<THREE.BufferGeometry>();
    const mats = new Set<THREE.Material>();
    this.group.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        geos.add(obj.geometry);
        const m = obj.material;
        if (Array.isArray(m)) for (const mm of m) mats.add(mm);
        else mats.add(m);
      }
    });
    for (const g of geos) g.dispose();
    for (const m of mats) m.dispose();
  }

  update(dt: number, carWorld: GroundPoint, _carHeadingDeg: number): void {
    if (this.disposed || !this.enabled || dt <= 0) return;

    const segs = this.deps.store.allRoadSegments();
    if (segs !== this.segsRef) {
      this.segsRef = segs;
      this.rebuildGraph(segs);
      this.remapAgents(segs);
    }
    if (segs.length === 0) return;

    const ll = this.deps.getFrame().lngLatFromGround(carWorld);
    this.leftHandTraffic = isLeftHandTraffic(ll.lng, ll.lat);

    this.spawnTimer -= dt;
    if (this.spawnTimer <= 0) {
      this.spawnTimer = SPAWN_INTERVAL_S;
      if (this.agentCount < MAX_AGENTS) this.trySpawn(carWorld);
    }

    for (const agent of this.pool) {
      if (agent.active) this.stepAgent(agent, dt, carWorld);
    }
  }

  // ------------------------------------------------------------ car meshes

  private buildPool(): void {
    // Shared geometries / materials (built once, reused by every agent).
    const bodyGeo = new THREE.BoxGeometry(1.78, 0.55, 4.4);
    const cabinGeo = new THREE.BoxGeometry(1.6, 0.5, 2.1);
    const wheelGeo = new THREE.CylinderGeometry(WHEEL_RADIUS_M, WHEEL_RADIUS_M, 0.24, 14);
    const lightGeo = new THREE.BoxGeometry(0.34, 0.13, 0.08);
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x14202c, metalness: 0.4, roughness: 0.18,
    });
    const wheelMat = new THREE.MeshStandardMaterial({
      color: 0x111111, metalness: 0, roughness: 0.92,
    });
    const headMat = new THREE.MeshStandardMaterial({
      color: 0xfff6d8, emissive: 0xffdf8a, emissiveIntensity: 2.2, roughness: 0.4,
    });
    const tailMat = new THREE.MeshStandardMaterial({
      color: 0x330000, emissive: 0xff2211, emissiveIntensity: 1.8, roughness: 0.4,
    });

    for (let i = 0; i < MAX_AGENTS; i++) {
      const mesh = new THREE.Group();
      mesh.name = `traffic-car-${i}`;

      const bodyMat = new THREE.MeshStandardMaterial({
        color: CAR_COLOURS[i % CAR_COLOURS.length],
        metalness: 0.6,
        roughness: 0.35,
      });
      const body = new THREE.Mesh(bodyGeo, bodyMat);
      body.position.set(0, 0.55, 0);
      body.castShadow = true;
      mesh.add(body);

      const cabin = new THREE.Mesh(cabinGeo, glassMat);
      cabin.position.set(0, 1.02, -0.15);
      cabin.castShadow = true;
      mesh.add(cabin);

      const wheelPivots: THREE.Group[] = [];
      for (const sx of [-0.82, 0.82]) {
        for (const sz of [-1.45, 1.45]) {
          const pivot = new THREE.Group();
          pivot.position.set(sx, WHEEL_RADIUS_M, sz);
          const wheel = new THREE.Mesh(wheelGeo, wheelMat);
          wheel.rotation.z = Math.PI / 2; // cylinder axis -> X (axle)
          pivot.add(wheel);
          mesh.add(pivot);
          wheelPivots.push(pivot);
        }
      }

      for (const sx of [-0.55, 0.55]) {
        const head = new THREE.Mesh(lightGeo, headMat);
        head.position.set(sx, 0.62, 2.2);
        mesh.add(head);
      }
      for (const sx of [-0.58, 0.58]) {
        const tail = new THREE.Mesh(lightGeo, tailMat);
        tail.position.set(sx, 0.66, -2.2);
        mesh.add(tail);
      }

      mesh.visible = false;
      this.group.add(mesh);
      this.pool.push({
        active: false,
        seg: null,
        length: 0,
        t: 0,
        dirSign: 1,
        speed: 0,
        targetSpeed: 0,
        speedFactor: 1,
        mesh,
        wheelPivots,
      });
    }
  }

  // ------------------------------------------------------------ graph index

  private static exactKey(x: number, y: number): string {
    return `${Math.round(x)},${Math.round(y)}`;
  }

  private static cellKey(x: number, y: number): string {
    return `${Math.floor(x / BUCKET_SIZE_M)},${Math.floor(y / BUCKET_SIZE_M)}`;
  }

  private static pushEntry(
    map: Map<string, EndpointEntry[]>,
    key: string,
    entry: EndpointEntry,
  ): void {
    const arr = map.get(key);
    if (arr) arr.push(entry);
    else map.set(key, [entry]);
  }

  private rebuildGraph(segs: RoadSeg[]): void {
    this.endpointIndex.clear();
    this.bucketIndex.clear();
    for (const seg of segs) {
      if (segLength(seg) < 1e-3) continue;
      const aEntry: EndpointEntry = { seg, atA: true, x: seg.ax, y: seg.ay };
      const bEntry: EndpointEntry = { seg, atA: false, x: seg.bx, y: seg.by };
      TrafficManager.pushEntry(
        this.endpointIndex, TrafficManager.exactKey(seg.ax, seg.ay), aEntry,
      );
      TrafficManager.pushEntry(
        this.endpointIndex, TrafficManager.exactKey(seg.bx, seg.by), bEntry,
      );
      TrafficManager.pushEntry(
        this.bucketIndex, TrafficManager.cellKey(seg.ax, seg.ay), aEntry,
      );
      TrafficManager.pushEntry(
        this.bucketIndex, TrafficManager.cellKey(seg.bx, seg.by), bEntry,
      );
    }
  }

  /** Exact rounded-endpoint matches, merged with bucket hits within ~3.5m. */
  private lookupCandidates(x: number, y: number): EndpointEntry[] {
    const out: EndpointEntry[] = [];
    const add = (e: EndpointEntry): void => {
      if (!out.some((o) => o.seg === e.seg && o.atA === e.atA)) out.push(e);
    };
    const exact = this.endpointIndex.get(TrafficManager.exactKey(x, y));
    if (exact) for (const e of exact) add(e);

    const cx = Math.floor(x / BUCKET_SIZE_M);
    const cy = Math.floor(y / BUCKET_SIZE_M);
    const r2 = BUCKET_LINK_RADIUS_M * BUCKET_LINK_RADIUS_M;
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iy = cy - 1; iy <= cy + 1; iy++) {
        const arr = this.bucketIndex.get(`${ix},${iy}`);
        if (!arr) continue;
        for (const e of arr) {
          const dx = e.x - x;
          const dy = e.y - y;
          if (dx * dx + dy * dy <= r2) add(e);
        }
      }
    }
    return out;
  }

  /**
   * The store hands back a NEW segment array when new cells load, so live
   * agents must be re-pointed at equivalent segments (matched by roadId +
   * endpoints) or despawned.
   */
  private remapAgents(segs: RoadSeg[]): void {
    const close = (a: number, b: number): boolean => Math.abs(a - b) < 0.05;
    for (const agent of this.pool) {
      if (!agent.active || !agent.seg) continue;
      const old = agent.seg;
      let matched: RoadSeg | null = null;
      let reversed = false;
      for (const s of segs) {
        if (s.roadId !== old.roadId) continue;
        if (close(s.ax, old.ax) && close(s.ay, old.ay) && close(s.bx, old.bx) && close(s.by, old.by)) {
          matched = s;
          break;
        }
        if (close(s.ax, old.bx) && close(s.ay, old.by) && close(s.bx, old.ax) && close(s.by, old.ay)) {
          matched = s;
          reversed = true;
          break;
        }
      }
      if (!matched) {
        this.deactivate(agent);
        continue;
      }
      agent.seg = matched;
      agent.length = segLength(matched);
      if (reversed) {
        agent.t = agent.length - agent.t;
        agent.dirSign = agent.dirSign === 1 ? -1 : 1;
      }
      agent.t = clampNum(agent.t, 0, agent.length);
      agent.targetSpeed = baseSpeedForClass(matched.roadClass) * agent.speedFactor;
    }
  }

  // ------------------------------------------------------------ spawning

  private frameFor(seg: RoadSeg, t: number, dirSign: DirSign, length: number): AgentFrame {
    const frac = length > 0 ? clampNum(t / length, 0, 1) : 0;
    const cx = seg.ax + (seg.bx - seg.ax) * frac;
    const cy = seg.ay + (seg.by - seg.ay) * frac;
    const ux = length > 0 ? ((seg.bx - seg.ax) / length) * dirSign : 0;
    const uy = length > 0 ? ((seg.by - seg.ay) / length) * dirSign : 1;
    // Right of travel dir in world (x east, y north) is (uy, -ux).
    const offset = clampNum(seg.tol * 0.45, 1.4, 2.6);
    const side = this.leftHandTraffic ? -1 : 1;
    return {
      x: cx + uy * side * offset,
      y: cy + -ux * side * offset,
      ux,
      uy,
    };
  }

  private agentFrame(agent: Agent): AgentFrame | null {
    if (!agent.seg || agent.length <= 0) return null;
    return this.frameFor(agent.seg, agent.t, agent.dirSign, agent.length);
  }

  private trySpawn(carWorld: GroundPoint): void {
    const segs = this.segsRef;
    if (!segs || segs.length === 0) return;
    const agent = this.pool.find((a) => !a.active);
    if (!agent) return;

    for (let attempt = 0; attempt < SPAWN_ATTEMPTS; attempt++) {
      const seg = segs[Math.floor(Math.random() * segs.length)];
      const len = segLength(seg);
      if (len < MIN_SPAWN_SECTOR_M) continue;
      const mx = (seg.ax + seg.bx) / 2 - carWorld.x;
      const my = (seg.ay + seg.by) / 2 - carWorld.y;
      if (mx * mx + my * my > SPAWN_RADIUS_M * SPAWN_RADIUS_M) continue;

      const dirSign: DirSign = seg.oneway
        ? 1
        : Math.random() < 0.5
          ? 1
          : -1;
      const t = len * (0.2 + Math.random() * 0.6);
      const frame = this.frameFor(seg, t, dirSign, len);
      const dx = frame.x - carWorld.x;
      const dy = frame.y - carWorld.y;
      if (dx * dx + dy * dy < 12 * 12) continue; // never spawn on top of the player

      agent.seg = seg;
      agent.length = len;
      agent.t = t;
      agent.dirSign = dirSign;
      agent.speedFactor = 0.8 + Math.random() * 0.4;
      agent.targetSpeed = baseSpeedForClass(seg.roadClass) * agent.speedFactor;
      agent.speed = agent.targetSpeed * 0.75;
      agent.active = true;
      agent.mesh.visible = true;
      return;
    }
  }

  private deactivate(agent: Agent): void {
    agent.active = false;
    agent.seg = null;
    agent.speed = 0;
    agent.mesh.visible = false;
  }

  // ------------------------------------------------------------ movement

  /**
   * Resolve t having overshot a segment end. Returns false => despawn.
   * Picks the straightest legal continuation at the junction.
   */
  private resolveCrossing(agent: Agent): boolean {
    const seg = agent.seg;
    if (!seg) return false;
    const len = agent.length;
    const dirSign = agent.dirSign;
    const atB = dirSign === 1;
    const jx = atB ? seg.bx : seg.ax;
    const jy = atB ? seg.by : seg.ay;
    const overshoot = atB ? agent.t - len : -agent.t;
    const ux = ((seg.bx - seg.ax) / len) * dirSign;
    const uy = ((seg.by - seg.ay) / len) * dirSign;

    const viable: Candidate[] = [];
    for (const entry of this.lookupCandidates(jx, jy)) {
      if (entry.seg === seg) continue;
      const candDir: DirSign = entry.atA ? 1 : -1;
      if (entry.seg.oneway && candDir === -1) continue; // never enter a oneway backwards
      const candLen = segLength(entry.seg);
      if (candLen < 1e-3) continue;
      const cuX = ((entry.seg.bx - entry.seg.ax) / candLen) * candDir;
      const cuY = ((entry.seg.by - entry.seg.ay) / candLen) * candDir;
      viable.push({
        seg: entry.seg,
        dirSign: candDir,
        length: candLen,
        dot: ux * cuX + uy * cuY,
      });
    }

    if (viable.length > 0) {
      shuffle(viable); // random tie-break among equally straight options
      let best = viable[0];
      for (const c of viable) if (c.dot > best.dot) best = c;
      agent.seg = best.seg;
      agent.dirSign = best.dirSign;
      agent.length = best.length;
      agent.t = best.dirSign === 1 ? overshoot : best.length - overshoot;
      agent.targetSpeed = baseSpeedForClass(best.seg.roadClass) * agent.speedFactor;
      return true;
    }

    // Dead end. U-turn unless oneway (reversing would break the one-way flow).
    if (!seg.oneway && len > 20) {
      agent.dirSign = dirSign === 1 ? -1 : 1;
      agent.t = atB ? len - overshoot : overshoot;
      agent.speed *= 0.45;
      return true;
    }
    return false;
  }

  private stepAgent(agent: Agent, dt: number, carWorld: GroundPoint): void {
    const frame = this.agentFrame(agent);
    if (!frame || !agent.seg) {
      this.deactivate(agent);
      return;
    }

    { // despawn far behind / away from the player
      const dx = frame.x - carWorld.x;
      const dy = frame.y - carWorld.y;
      if (dx * dx + dy * dy > DESPAWN_RADIUS_M * DESPAWN_RADIUS_M) {
        this.deactivate(agent);
        return;
      }
    }

    const len = agent.length;
    const distAhead = agent.dirSign === 1 ? len - agent.t : agent.t;

    // Desired speed: cruise, slowed near the junction ahead (min 3 m/s).
    let desired = agent.targetSpeed;
    if (distAhead < JUNCTION_SLOW_RADIUS_M) {
      const u = clampNum(distAhead / JUNCTION_SLOW_RADIUS_M, 0, 1);
      const smooth = u * u * (3 - 2 * u);
      desired = Math.min(
        agent.targetSpeed,
        Math.max(3, agent.targetSpeed * (0.25 + 0.75 * smooth)),
      );
    }

    // Stop for the player car sitting ahead in this lane corridor.
    const relX = carWorld.x - frame.x;
    const relY = carWorld.y - frame.y;
    const ahead = relX * frame.ux + relY * frame.uy;
    const lateral = relX * frame.uy - relY * frame.ux; // onto right vector (uy,-ux)
    if (ahead > 0 && ahead < PLAYER_STOP_DIST_M && Math.abs(lateral) < PLAYER_STOP_LATERAL_M) {
      desired = 0;
    }

    // Smooth acceleration / braking.
    if (desired > agent.speed) {
      agent.speed = Math.min(desired, agent.speed + ACCEL_MPS2 * dt);
    } else {
      agent.speed = Math.max(desired, agent.speed - BRAKE_MPS2 * dt);
    }

    // Advance, resolving segment-end crossings (usually 0 or 1 per frame).
    agent.t += agent.dirSign * agent.speed * dt;
    let guard = 0;
    while ((agent.t < 0 || agent.t > agent.length) && guard++ < 8) {
      if (!this.resolveCrossing(agent)) {
        this.deactivate(agent);
        return;
      }
    }
    if (agent.t < 0 || agent.t > agent.length) {
      agent.t = clampNum(agent.t, 0, agent.length || 0);
    }

    const moved = this.agentFrame(agent);
    if (!moved) {
      this.deactivate(agent);
      return;
    }
    {
      const dx = moved.x - carWorld.x;
      const dy = moved.y - carWorld.y;
      if (dx * dx + dy * dy > DESPAWN_RADIUS_M * DESPAWN_RADIUS_M) {
        this.deactivate(agent);
        return;
      }
    }

    const worldPos: GroundPoint = { x: moved.x, y: moved.y };
    agent.mesh.position.copy(this.deps.toLocal(worldPos));
    agent.mesh.position.y = this.deps.heightAt(worldPos);
    const headingRad = Math.atan2(moved.ux, moved.uy); // compass: 0 north, +90deg east
    agent.mesh.rotation.y = Math.PI - headingRad;

    const spin = (agent.speed * dt) / WHEEL_RADIUS_M;
    for (const pivot of agent.wheelPivots) pivot.rotation.x += spin;
  }
}
