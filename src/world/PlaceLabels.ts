import * as THREE from 'three';
import type { GroundPoint } from '../geo';
import type { OsmStore, PlaceLabel, RoadSeg } from '../map-data/osm';

/**
 * Floating text sprites for nearby streets, places and POIs.
 *
 * Selection is recomputed at most every ~0.4 s (via the `dt` passed to
 * {@link update}) and sprites are only rebuilt when the car has moved more
 * than 25 m since the last rebuild or the underlying data changed.
 */
export interface PlaceLabelDeps {
  store: OsmStore;
  toLocal: (w: GroundPoint) => THREE.Vector3;
  heightAt: (w: GroundPoint) => number;
  add: (o: THREE.Object3D) => void;
}

type LabelKind = 'street' | 'place' | 'poi';

interface LabelStyle {
  /** Sprite height in world metres. */
  spriteHeight: number;
  /** Height of the label centre above the ground point, in metres. */
  aboveGround: number;
  /** Widest allowed sprite in world metres (Infinity = unbounded). */
  maxWidth: number;
  bg: string;
  border: string;
  fg: string;
  fontSize: number;
  fontWeight: number;
  padX: number;
}

const STYLES: Record<LabelKind, LabelStyle> = {
  street: {
    spriteHeight: 1.8,
    aboveGround: 5.5,
    maxWidth: 15,
    bg: 'rgba(12, 16, 22, 0.86)',
    border: 'rgba(255, 255, 255, 0.22)',
    fg: '#ffffff',
    fontSize: 104,
    fontWeight: 700,
    padX: 44,
  },
  place: {
    spriteHeight: 4.2,
    aboveGround: 18,
    maxWidth: 80,
    bg: 'rgba(17, 64, 128, 0.90)',
    border: 'rgba(147, 197, 253, 0.85)',
    fg: '#ffffff',
    fontSize: 120,
    fontWeight: 800,
    padX: 56,
  },
  poi: {
    spriteHeight: 1.55,
    aboveGround: 11,
    maxWidth: 14,
    bg: 'rgba(28, 32, 38, 0.82)',
    border: 'rgba(255, 255, 255, 0.3)',
    fg: '#f3f2ee',
    fontSize: 104,
    fontWeight: 600,
    padX: 44,
  },
};

const CHECK_INTERVAL_S = 0.4;
const REBUILD_MOVE_M = 25;
const ROAD_RADIUS_M = 170;
const PLACE_RADIUS_M = 400;
const POI_RADIUS_M = 130;
const MAX_ROADS = 3;
const MAX_PLACES = 2;
const MAX_POIS = 1;
const MAX_LABELS = 7;
const MAX_NAME_CHARS = 34;

/** Obvious street-furniture POI classes that are never worth labelling. */
const POI_SKIP_CLS = new Set([
  'bench',
  'waste_basket',
  'trash_can',
  'recycling_bin',
  'vending_machine',
  'street_lamp',
  'lamp_post',
  'bicycle_parking',
  'post_box',
]);

interface SelectedLabel {
  kind: LabelKind;
  name: string;
  point: GroundPoint;
  dist: number;
}

interface RoadCandidate {
  name: string;
  point: GroundPoint;
  dist: number;
}

function displayName(name: string): string {
  const t = name.trim();
  return t.length > MAX_NAME_CHARS ? `${t.slice(0, MAX_NAME_CHARS - 1).trimEnd()}…` : t;
}

/** Closest point on segment (a, b) to `p`, with the clamped parameter. */
function closestOnSegment(
  p: GroundPoint,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): { x: number; y: number; distSq: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  let t = 0;
  if (lenSq > 0) {
    t = ((p.x - ax) * dx + (p.y - ay) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
  }
  const cx = ax + dx * t;
  const cy = ay + dy * t;
  const ex = p.x - cx;
  const ey = p.y - cy;
  return { x: cx, y: cy, distSq: ex * ex + ey * ey };
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export class PlaceLabels {
  readonly group = new THREE.Group();

  private readonly deps: PlaceLabelDeps;
  private enabled = true;
  private disposed = false;
  /** Seconds since the last selection check; starts at +Infinity to force a first check. */
  private sinceCheck = Number.POSITIVE_INFINITY;
  private lastPoint: GroundPoint | null = null;
  private lastSegs: RoadSeg[] | null = null;
  private lastSegCount = -1;
  private lastSignature: string | null = null;

  constructor(deps: PlaceLabelDeps) {
    this.deps = deps;
    this.group.name = 'PlaceLabels';
    deps.add(this.group);
  }

  /**
   * Advance throttling and rebuild labels if needed.
   * @param dt seconds since the previous call (used for the ~0.4 s check throttle)
   * @param carWorld car position in ground (true, anchor-local) metres
   */
  update(dt: number, carWorld: GroundPoint): void {
    if (this.disposed || !this.enabled) return;
    const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
    this.sinceCheck += step;
    if (this.sinceCheck < CHECK_INTERVAL_S) return;
    this.sinceCheck = 0;
    this.maybeRebuild(carWorld);
  }

  setEnabled(v: boolean): void {
    if (this.disposed) return;
    this.enabled = v;
    this.group.visible = v;
    if (v) {
      // Re-check on the next update so re-enabling after a teleport refreshes.
      this.sinceCheck = Math.max(this.sinceCheck, CHECK_INTERVAL_S);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearSprites();
    this.group.removeFromParent();
  }

  private maybeRebuild(carWorld: GroundPoint): void {
    const segs = this.deps.store.allRoadSegments();
    const dataChanged = segs !== this.lastSegs || segs.length !== this.lastSegCount;
    const movedFar =
      this.lastPoint === null ||
      Math.hypot(carWorld.x - this.lastPoint.x, carWorld.y - this.lastPoint.y) > REBUILD_MOVE_M;
    if (!dataChanged && !movedFar) return;

    const selection = this.select(carWorld, segs);
    const signature = selection
      .map((l) => `${l.kind}:${l.name}@${Math.round(l.point.x)},${Math.round(l.point.y)}`)
      .join('|');

    this.lastSegs = segs;
    this.lastSegCount = segs.length;
    this.lastPoint = { x: carWorld.x, y: carWorld.y };

    // Same labels at the same spots: keep the existing sprites/textures.
    if (signature === this.lastSignature) return;
    this.lastSignature = signature;
    this.rebuild(selection);
  }

  private select(carWorld: GroundPoint, segs: RoadSeg[]): SelectedLabel[] {
    const roads = this.selectRoads(carWorld, segs);

    // One nearest-first query covers both place (<=400 m) and POI (<=130 m).
    const places: SelectedLabel[] = [];
    const pois: SelectedLabel[] = [];
    const seenPlace = new Set<string>();
    const seenPoi = new Set<string>();
    for (const hit of this.deps.store.placesNear(carWorld, PLACE_RADIUS_M)) {
      const place: PlaceLabel = hit.place;
      const name = place.name.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (place.kind === 'place') {
        if (places.length >= MAX_PLACES || seenPlace.has(key)) continue;
        seenPlace.add(key);
        places.push({ kind: 'place', name, point: place.world, dist: hit.dist });
      } else if (place.kind === 'poi') {
        if (pois.length >= MAX_POIS || seenPoi.has(key)) continue;
        if (hit.dist > POI_RADIUS_M) continue;
        if (POI_SKIP_CLS.has(place.cls.trim().toLowerCase())) continue;
        seenPoi.add(key);
        pois.push({ kind: 'poi', name, point: place.world, dist: hit.dist });
      }
    }

    const out: SelectedLabel[] = [];
    const seen = new Set<string>();
    for (const label of [...roads, ...places, ...pois]) {
      const key = `${label.kind}:${label.name.trim().toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(label);
      if (out.length >= MAX_LABELS) break;
    }
    return out;
  }

  private selectRoads(carWorld: GroundPoint, segs: RoadSeg[]): SelectedLabel[] {
    const radiusSq = ROAD_RADIUS_M * ROAD_RADIUS_M;
    const byName = new Map<string, RoadCandidate>();
    for (const seg of segs) {
      const name = seg.name.trim();
      if (!name) continue;
      const mx = (seg.ax + seg.bx) / 2 - carWorld.x;
      const my = (seg.ay + seg.by) / 2 - carWorld.y;
      if (mx * mx + my * my > radiusSq) continue;
      const closest = closestOnSegment(carWorld, seg.ax, seg.ay, seg.bx, seg.by);
      const dist = Math.sqrt(closest.distSq);
      const key = name.toLowerCase();
      const prev = byName.get(key);
      if (!prev || dist < prev.dist - 1e-9) {
        byName.set(key, { name, point: { x: closest.x, y: closest.y }, dist });
      }
    }
    return [...byName.values()]
      .sort((a, b) => a.dist - b.dist || a.name.localeCompare(b.name))
      .slice(0, MAX_ROADS)
      .map((c) => ({ kind: 'street' as const, name: c.name, point: c.point, dist: c.dist }));
  }

  private rebuild(selection: SelectedLabel[]): void {
    this.clearSprites();
    for (const label of selection) {
      const sprite = this.makeSprite(label);
      if (sprite) this.group.add(sprite);
    }
  }

  private makeSprite(label: SelectedLabel): THREE.Sprite | null {
    const style = STYLES[label.kind];
    const text = displayName(label.name);
    const font = `${style.fontWeight} ${style.fontSize}px system-ui, -apple-system, "Segoe UI", sans-serif`;

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    // Size the canvas tightly to the measured text (NPOT is fine in WebGL2),
    // then draw: resizing a canvas resets its context state, so set font again.
    ctx.font = font;
    const textW = ctx.measureText(text).width;
    canvas.width = Math.max(2, Math.ceil(textW + style.padX * 2));
    canvas.height = style.fontSize + 72;

    ctx.font = font;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const inset = 3;
    roundedRectPath(
      ctx,
      inset,
      inset,
      canvas.width - inset * 2,
      canvas.height - inset * 2,
      (canvas.height - inset * 2) / 2,
    );
    ctx.fillStyle = style.bg;
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = style.border;
    ctx.stroke();
    ctx.fillStyle = style.fg;
    ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 2);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;

    const material = new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      opacity: 0.95,
    });
    const sprite = new THREE.Sprite(material);
    sprite.name = `label:${label.kind}:${text}`;
    sprite.renderOrder = 10;

    // Match the canvas aspect exactly so text never stretches; if that would
    // exceed the style's max width, shrink both axes proportionally.
    const aspect = canvas.width / canvas.height;
    let scaleY = style.spriteHeight;
    let scaleX = scaleY * aspect;
    if (scaleX > style.maxWidth) {
      scaleX = style.maxWidth;
      scaleY = scaleX / aspect;
    }
    sprite.scale.set(scaleX, scaleY, 1);

    // toLocal includes the player's ground height in Y — reset it per label.
    const local = this.deps.toLocal(label.point);
    sprite.position.set(local.x, this.deps.heightAt(label.point) + style.aboveGround, local.z);
    return sprite;
  }

  private clearSprites(): void {
    for (const child of [...this.group.children]) {
      if (child instanceof THREE.Sprite) {
        const material = child.material as THREE.SpriteMaterial;
        material.map?.dispose();
        material.dispose();
        // NOTE: sprite geometry is shared by three.js internally — never dispose it.
      }
      this.group.remove(child);
    }
  }
}
