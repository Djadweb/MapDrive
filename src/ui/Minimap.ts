import type { OsmStore } from '../map-data/osm';
import type { GroundPoint } from '../geo';

/**
 * Rotating 2D-canvas minimap drawn from the OSM chunk data already loaded
 * for physics/world-building (no second GL context, no POI icons — roads,
 * building footprints, car arrow). Heading-up orientation.
 */
export class Minimap {
  private ctx: CanvasRenderingContext2D;
  private store: OsmStore;

  constructor(
    private canvas: HTMLCanvasElement,
    store: OsmStore,
  ) {
    this.store = store;
    const g = canvas.getContext('2d');
    if (!g) throw new Error('minimap 2d context unavailable');
    this.ctx = g;
  }

  draw(car: GroundPoint, headingDeg: number, fps: number) {
    const g = this.ctx;
    const W = this.canvas.width;
    const H = this.canvas.height;
    const RANGE = 240; // metres across
    const scale = W / RANGE;

    g.save();
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(13,17,24,0.92)';
    g.fillRect(0, 0, W, H);

    g.translate(W / 2, H / 2);
    g.rotate((-headingDeg * Math.PI) / 180);

    const toX = (wx: number) => (wx - car.x) * scale;
    const toY = (wy: number) => -(wy - car.y) * scale;

    // buildings (faint footprints)
    g.fillStyle = 'rgba(190,180,165,0.35)';
    for (const b of this.store.allBuildings()) {
      const cx = (b.minX + b.maxX) / 2 - car.x;
      const cy = (b.minY + b.maxY) / 2 - car.y;
      if (Math.abs(cx) > RANGE * 0.75 || Math.abs(cy) > RANGE * 0.75) continue;
      g.beginPath();
      b.polygon.forEach((p, i) => {
        const x = toX(p.x);
        const y = toY(p.y);
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      });
      g.closePath();
      g.fill();
    }

    // roads (casing + surface)
    const segs = this.store.allRoadSegments();
    g.lineCap = 'round';
    for (const pass of [0, 1]) {
      g.strokeStyle = pass === 0 ? 'rgba(70,76,84,0.9)' : 'rgba(205,212,220,0.85)';
      for (const s of segs) {
        const mx = (s.ax + s.bx) / 2 - car.x;
        const my = (s.ay + s.by) / 2 - car.y;
        if (Math.abs(mx) > RANGE * 0.8 || Math.abs(my) > RANGE * 0.8) continue;
        const widthM = Math.max(2, (s.tol - 1.2) * 2);
        g.lineWidth = Math.max(1, widthM * scale * (pass === 0 ? 1.18 : 1));
        g.beginPath();
        g.moveTo(toX(s.ax), toY(s.ay));
        g.lineTo(toX(s.bx), toY(s.by));
        g.stroke();
      }
    }

    // Street names along the nearest named roads (rotated with the map).
    {
      const byName = new Map<string, { seg: (typeof segs)[number]; dist: number }>();
      for (const s of segs) {
        const name = s.name?.trim();
        if (!name) continue;
        const mx = (s.ax + s.bx) / 2 - car.x;
        const my = (s.ay + s.by) / 2 - car.y;
        const d = Math.hypot(mx, my);
        if (d > RANGE * 0.55) continue;
        const prev = byName.get(name.toLowerCase());
        if (!prev || d < prev.dist) byName.set(name.toLowerCase(), { seg: s, dist: d });
      }
      const labels = [...byName.values()].sort((a, b) => a.dist - b.dist).slice(0, 4);
      g.font = '600 10px system-ui, sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      for (const { seg } of labels) {
        const x1 = toX(seg.ax), y1 = toY(seg.ay), x2 = toX(seg.bx), y2 = toY(seg.by);
        const ang = Math.atan2(y2 - y1, x2 - x1);
        const flip = ang > Math.PI / 2 || ang < -Math.PI / 2;
        g.save();
        g.translate((x1 + x2) / 2, (y1 + y2) / 2);
        g.rotate(flip ? ang + Math.PI : ang);
        g.lineWidth = 3;
        g.strokeStyle = 'rgba(13,17,24,0.85)';
        g.fillStyle = 'rgba(226,236,246,0.95)';
        const txt = seg.name.trim();
        g.strokeText(txt, 0, 0);
        g.fillText(txt, 0, 0);
        g.restore();
      }
    }

    // Place / POI names (kept screen-upright by counter-rotating heading).
    {
      const near = this.store.placesNear(car, RANGE);
      const placeHit = near.find((r) => r.place.kind === 'place');
      const poiHit = near.find((r) => r.place.kind === 'poi' && r.dist < 150);
      const hits = [placeHit, poiHit].filter(Boolean) as { place: (typeof near)[number]['place'] }[];
      g.font = '700 10px system-ui, sans-serif';
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      for (const { place } of hits) {
        g.save();
        g.translate(toX(place.world.x), toY(place.world.y));
        g.rotate((headingDeg * Math.PI) / 180);
        g.fillStyle = place.kind === 'place' ? '#7cc0ff' : '#ffc46b';
        g.lineWidth = 3;
        g.strokeStyle = 'rgba(13,17,24,0.85)';
        g.strokeText(place.name, 7, 0);
        g.fillText(place.name, 7, 0);
        g.restore();
      }
    }

    g.restore();

    // car arrow (always pointing up in rotated frame)
    g.save();
    g.translate(W / 2, H / 2);
    g.fillStyle = '#3fa9f5';
    g.strokeStyle = 'rgba(255,255,255,0.9)';
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(0, -9);
    g.lineTo(6, 7);
    g.lineTo(0, 3);
    g.lineTo(-6, 7);
    g.closePath();
    g.fill();
    g.stroke();
    g.restore();

    g.fillStyle = 'rgba(230,238,246,0.85)';
    g.font = '11px system-ui, sans-serif';
    g.fillText(`${Math.round(fps)} FPS`, 8, H - 8);
    g.fillStyle = 'rgba(159,176,195,0.7)';
    g.font = '9px system-ui, sans-serif';
    g.fillText('© OpenStreetMap contributors', 8, 14);
  }
}
