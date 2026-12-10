import * as THREE from 'three';
import type { TilesRenderer } from '3d-tiles-renderer/three';
import type { GeoFrame, GroundPoint } from '../geo';

export type PhotoStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface PhotoCallbacks {
  onReady?: () => void;
  onError?: (message: string) => void;
  onAttribution?: (text: string) => void;
}

/**
 * Matrix mapping the tileset's ECEF coordinates (three.js frame) into the
 * game-local frame at the anchor: east = +X, north = -Z, up = +Y.
 * ENU inverse gives (east, north, up); a -90° X rotation then maps
 * north -> -Z and up -> +Y. Verified numerically against the library's
 * Ellipsoid (100 m east/north/up -> (+100,0,0) / (0,0,-100) / (0,10,0)).
 */
export function computePhotoGroupMatrix(
  ellipsoid: TilesRenderer['ellipsoid'],
  lng: number,
  lat: number,
): THREE.Matrix4 {
  const m = new THREE.Matrix4();
  ellipsoid.getEastNorthUpFrame((lat * Math.PI) / 180, (lng * Math.PI) / 180, 0, m);
  m.invert();
  const rx = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
  rx.multiply(m);
  return rx;
}

/** Best-effort relative terrain elevation (Open-Meteo / Copernicus DEM). */
async function fetchElevation(lat: number, lng: number): Promise<number | null> {
  try {
    const ctl = new AbortController();
    const timer = window.setTimeout(() => ctl.abort(), 2500);
    const res = await fetch(
      `https://api.open-meteo.com/v1/elevation?latitude=${lat.toFixed(5)}&longitude=${lng.toFixed(5)}`,
      { signal: ctl.signal },
    );
    window.clearTimeout(timer);
    if (!res.ok) return null;
    const j = (await res.json()) as { elevation?: number | number[] };
    const v = Array.isArray(j.elevation) ? j.elevation[0] : j.elevation;
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * PHOTO-mode renderer: streams Google Photorealistic 3D Tiles (3DTilesRendererJS)
 * into the shared Three.js scene. Physics/roads/collisions stay on the OSM
 * OsmStore (WorldRenderer) — this layer is visuals only.
 *
 * Ground alignment: tiles sit at WGS84 ellipsoid height, which can be tens of
 * metres above/below the flat game plane, so after the first tiles load we
 * raycast down at the car and shift the tileset so the road surface is at
 * local y=0. While driving, relative DEM elevation changes (Open-Meteo) move
 * the car's visual ground offset smoothly. Tiles are streamed in-memory only
 * (library LRU cache) — nothing is downloaded to disk or extracted.
 */
export class PhotoWorld {
  status: PhotoStatus = 'idle';
  /** Smoothed visual ground height (local Y) under the car. */
  groundOffsetY = 0;
  enabled = false;

  private tiles: TilesRenderer | null = null;
  private apiKey = '';
  /** Current ground frame; its anchor lng/lat drives the ENU matrix (1:1). */
  private frame: GeoFrame;
  private callbacks: PhotoCallbacks;

  private aligned = false;
  private aligning = false;
  private awaitLoadEnd = true;
  private alignRetries = 0;
  private lastAlignTry = 0;
  private anchorDem: number | null = null;
  private targetOffsetY = 0;
  private lastDemSample: GroundPoint | null = null;
  private demInFlight = false;

  private attributionTimer = 0;
  private lastAttribution = '';
  private rootLoaded = false;
  private readyFired = false;
  private earlyErrors = 0;
  private rootTimer: number | undefined;

  constructor(
    private scene: THREE.Scene,
    private camera: THREE.PerspectiveCamera,
    private renderer: THREE.WebGLRenderer,
    frame: GeoFrame,
    callbacks: PhotoCallbacks,
  ) {
    this.frame = frame;
    this.callbacks = callbacks;
  }

  /** Create (or reuse) the TilesRenderer and start streaming. Resolves false on failure. */
  async start(apiKey: string, frame: GeoFrame): Promise<boolean> {
    this.frame = frame;
    if (!apiKey.trim()) {
      this.status = 'error';
      this.callbacks.onError?.('PHOTO mode needs a Google Maps API key (see Help ❓).');
      return false;
    }
    if (this.tiles && this.apiKey === apiKey) {
      this.setEnabled(true);
      // Keep an existing ground alignment — re-aligning to the plain
      // ellipsoid frame would drop the raycast shift.
      if (!this.aligned) this.alignToAnchor();
      return true;
    }
    this.disposeTiles();
    this.apiKey = apiKey;
    this.status = 'loading';
    this.rootLoaded = false;
    this.readyFired = false;
    this.earlyErrors = 0;
    this.aligned = false;
    this.awaitLoadEnd = true;
    try {
      const threeMod = await import('3d-tiles-renderer/three');
      const pluginMod = await import('3d-tiles-renderer/core/plugins');
      const tiles = new threeMod.TilesRenderer();
      tiles.registerPlugin(new pluginMod.GoogleCloudAuthPlugin({ apiToken: apiKey }));
      // Google bounding volumes can miss geometry between volumes; only used
      // for our one-off ground raycasts (see alignGround).
      tiles.accelerateRaycast = false;
      tiles.setCamera(this.camera);
      tiles.setResolutionFromRenderer(this.camera, this.renderer);
      tiles.group.visible = this.enabled;
      this.scene.add(tiles.group);
      this.tiles = tiles;

      tiles.addEventListener('load-root-tileset', () => {
        this.rootLoaded = true;
        if (this.rootTimer !== undefined) window.clearTimeout(this.rootTimer);
        this.rootTimer = undefined;
        this.alignToAnchor();
        this.pollAttribution(true);
      });
      // An invalid/restricted key can stall session creation with no
      // load-error event at all — never strand the player in a loading
      // PHOTO mode with no ground. Force the GAME fallback on timeout.
      if (this.rootTimer !== undefined) window.clearTimeout(this.rootTimer);
      this.rootTimer = window.setTimeout(() => {
        if (!this.rootLoaded && this.tiles === tiles) {
          this.fail('Photo tiles timed out (check the Google API key, billing and domain restriction). Switched back to GAME mode.');
        }
      }, 15000);
      tiles.addEventListener('load-model', ({ scene }) => {
        scene.traverse((o) => {
          const mesh = o as THREE.Mesh;
          if (mesh.isMesh) mesh.receiveShadow = true;
        });
      });
      tiles.addEventListener('tiles-load-end', () => {
        this.awaitLoadEnd = false;
        if (tiles.visibleTiles.size > 0 && this.status !== 'error') {
          const wasReady = this.status === 'ready';
          this.status = 'ready';
          this.pollAttribution(true);
          if (!wasReady && !this.readyFired) {
            this.readyFired = true;
            this.callbacks.onReady?.();
          }
        }
      });
      tiles.addEventListener('load-error', ({ error }) => {
        if (this.status === 'error') return;
        console.warn('[MapDrive] photo tile load error:', error);
        if (!this.rootLoaded && this.status !== 'ready') {
          this.earlyErrors++;
          if (this.earlyErrors >= 3) {
            this.fail('Photo tiles could not load (check the Google API key, billing and domain restriction). Switched back to GAME mode.');
          }
        }
      });

      this.alignToAnchor();
      this.setEnabled(true);
      return true;
    } catch (err) {
      console.warn('[MapDrive] photo mode failed to start:', err);
      this.fail('Photo mode failed to start. Switched back to GAME mode.');
      return false;
    }
  }

  setEnabled(v: boolean) {
    this.enabled = v;
    if (this.tiles) this.tiles.group.visible = v;
    if (v && this.tiles) {
      this.tiles.setCamera(this.camera);
      this.tiles.setResolutionFromRenderer(this.camera, this.renderer);
      this.tiles.resetFailedTiles();
      if (this.status === 'error') this.status = 'loading';
      this.pollAttribution(true);
    }
  }

  setAnchor(frame: GeoFrame) {
    // Same frame (e.g. toggling GAME -> PHOTO without travelling): keep the
    // existing alignment/ground shift instead of resetting and waiting for a
    // tiles-load-end that may never fire for already-loaded tiles.
    if (frame.epoch === this.frame.epoch) return;
    this.frame = frame;
    this.aligned = false;
    this.aligning = false;
    this.alignRetries = 0;
    this.anchorDem = null;
    this.targetOffsetY = 0;
    this.groundOffsetY = 0;
    this.lastDemSample = null;
    this.awaitLoadEnd = true;
    this.alignToAnchor();
  }

  resize() {
    if (this.tiles && this.enabled) {
      this.tiles.setResolutionFromRenderer(this.camera, this.renderer);
    }
  }

  /** Per-frame tileset processing. Call after the camera has moved. */
  updateTiles() {
    if (this.enabled && this.tiles && this.status !== 'error') this.tiles.update();
  }

  /** Per-frame housekeeping: ground alignment + DEM following + attribution. */
  update(dt: number, carWorld: GroundPoint, carLocal: THREE.Vector3, headingDeg: number) {
    if (!this.enabled || !this.tiles || this.status === 'error') return;

    this.attributionTimer += dt;
    if (this.attributionTimer > 0.5) {
      this.attributionTimer = 0;
      this.pollAttribution(false);
    }

    if (this.status === 'ready' && !this.aligned && !this.awaitLoadEnd && !this.aligning) {
      const now = performance.now();
      if (now - this.lastAlignTry > 1500) {
        this.lastAlignTry = now;
        void this.alignGround(carWorld, carLocal, headingDeg);
      }
    }

    // Follow relative terrain height as the car drives away from the anchor.
    if (this.aligned && this.anchorDem !== null && !this.demInFlight) {
      const moved = this.lastDemSample
        ? Math.hypot(carWorld.x - this.lastDemSample.x, carWorld.y - this.lastDemSample.y)
        : Infinity;
      if (moved > 120) {
        this.demInFlight = true;
        void (async () => {
          const { lng, lat } = this.frame.lngLatFromGround(carWorld);
          const elev = await fetchElevation(lat, lng);
          this.demInFlight = false;
          if (elev !== null && this.anchorDem !== null && this.enabled) {
            this.targetOffsetY = THREE.MathUtils.clamp(elev - this.anchorDem, -80, 120);
            this.lastDemSample = { ...carWorld };
          }
        })();
      }
    }

    const k = 1 - Math.exp(-Math.max(dt, 0.001) * 2);
    this.groundOffsetY += (this.targetOffsetY - this.groundOffsetY) * k;
    if (Math.abs(this.targetOffsetY - this.groundOffsetY) < 0.01) this.groundOffsetY = this.targetOffsetY;
  }

  dispose() {
    this.setEnabled(false);
    this.disposeTiles();
    this.status = 'idle';
  }

  private disposeTiles() {
    if (this.rootTimer !== undefined) window.clearTimeout(this.rootTimer);
    this.rootTimer = undefined;
    if (this.tiles) {
      this.scene.remove(this.tiles.group);
      this.tiles.dispose();
      this.tiles = null;
    }
    this.rootLoaded = false;
  }

  private fail(message: string) {
    this.status = 'error';
    this.callbacks.onError?.(message);
    this.disposeTiles();
  }

  private alignToAnchor() {
    if (!this.tiles) return;
    const { lng, lat } = { lng: this.frame.anchorLng, lat: this.frame.anchorLat };
    const m = computePhotoGroupMatrix(this.tiles.ellipsoid, lng, lat);
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    m.decompose(pos, quat, scale);
    this.tiles.group.position.copy(pos);
    this.tiles.group.quaternion.copy(quat);
    this.tiles.group.scale.copy(scale);
    this.tiles.group.updateMatrixWorld(true);
  }

  private async alignGround(carWorld: GroundPoint, carLocal: THREE.Vector3, headingDeg: number) {
    if (!this.tiles || this.aligning || this.aligned) return;
    this.aligning = true;
    try {
      // Let the render loop settle matrices before raycasting.
      await new Promise((r) => window.setTimeout(r, 0));
      if (!this.tiles || !this.enabled || this.aligned) return;

      const hRad = (headingDeg * Math.PI) / 180;
      const fx = Math.sin(hRad);
      const fz = -Math.cos(hRad);
      const samples: THREE.Vector3[] = [
        new THREE.Vector3(carLocal.x, carLocal.y + 120, carLocal.z),
        new THREE.Vector3(carLocal.x + fx * 5, carLocal.y + 120, carLocal.z + fz * 5),
        new THREE.Vector3(carLocal.x - fx * 5, carLocal.y + 120, carLocal.z - fz * 5),
      ];
      const ys: number[] = [];
      // TilesRenderer.raycast exists at runtime but is missing from the
      // library's .d.ts — call it through a narrow cast.
      const raycastTiles = (
        this.tiles as TilesRenderer & {
          raycast: (rc: THREE.Raycaster, hits: THREE.Intersection[]) => void;
        }
      ).raycast.bind(this.tiles);
      for (const origin of samples) {
        const raycaster = new THREE.Raycaster(origin, new THREE.Vector3(0, -1, 0), 0, 400);
        const hits: THREE.Intersection[] = [];
        raycastTiles(raycaster, hits);
        if (hits.length) {
          hits.sort((a, b) => a.distance - b.distance);
          ys.push(hits[0].point.y);
        }
      }
      if (!ys.length) {
        this.alignRetries++;
        if (this.alignRetries >= 4) {
          this.fail('No photo ground found here (no 3D coverage?). Switched back to GAME mode.');
        }
        return;
      }
      ys.sort((a, b) => a - b);
      const medianY = ys[Math.floor(ys.length / 2)];
      if (!Number.isFinite(medianY) || Math.abs(medianY) > 300) return;

      this.tiles.group.position.y -= medianY;
      this.tiles.group.updateMatrix();
      this.tiles.group.updateMatrixWorld(true);
      this.aligned = true;
      this.groundOffsetY = 0;
      this.targetOffsetY = 0;
      this.lastDemSample = { ...carWorld };

      const { lng, lat } = this.frame.lngLatFromGround(carWorld);
      this.anchorDem = await fetchElevation(lat, lng);
    } catch (err) {
      console.warn('[MapDrive] photo ground alignment failed:', err);
    } finally {
      this.aligning = false;
    }
  }

  private pollAttribution(force: boolean) {
    if (!this.tiles) return;
    const items = this.tiles.getAttributions([]);
    const text = items
      .filter((i) => i.type === 'string' && typeof i.value === 'string' && i.value.trim())
      .map((i) => String(i.value).trim())
      .join('  ');
    if (text && (force || text !== this.lastAttribution)) {
      this.lastAttribution = text;
      this.callbacks.onAttribution?.(text);
    }
  }
}
