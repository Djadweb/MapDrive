import * as THREE from 'three';
import { OsmStore, CELL_SIZE, type ChunkData } from '../map-data/osm';
import { cellTileRange } from '../map-data/cellAssembly';
import { TileService, tileKey as tileCacheKey, wrapTx } from '../map-data/tileService';
import { buildChunkFromGeometry, facadeVariantCount, setWorldNight } from './chunkBuilder';
import { ChunkBuilderClient } from './chunkBuilderClient';
import type { BuildCellResult } from './chunkBuildWorker';
import { getGrassTexture, getSkyTexture } from './textures';
import { PhotoWorld } from './PhotoWorld';
import { ElevationSampler } from './elevation';
import { TrafficManager } from './Traffic';
import { PlaceLabels } from './PlaceLabels';
import type { QualitySettings } from '../settings';
import type { GeoFrame, GroundPoint } from '../geo';
import type { RenderMode } from '../config';

/** QA-02 (step 1b pull-forward): WebGL feature-detect before renderer creation. */
export function webGlAvailable(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const ctx = (canvas.getContext('webgl2') ?? canvas.getContext('webgl')) as WebGLRenderingContext | null;
    if (!ctx) return false;
    const lose = ctx.getExtension('WEBGL_lose_context');
    lose?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export interface StreamStatus {
  centreReady: boolean;
  ready: number;
  desired: number;
  failed: { cellKey: string; reason: string }[];
  retrying: boolean;
}

type CellStreamState = 'queued' | 'fetching' | 'building' | 'ready' | 'failed' | 'elevation-failed';

interface CellStream {
  key: string;
  cx: number;
  cy: number;
  state: CellStreamState;
  priority: number;
  generation: number;
  attempts: number;
  nextRetryAt: number;
  reason: string;
  jobId: number | null;
  result: BuildCellResult | null;
  waiters: (() => void)[];
}

/**
 * Standalone Three.js world renderer. GAME mode streams OSM grid cells;
 * PHOTO mode (see PhotoWorld) swaps the visuals for Google 3D Tiles while
 * OSM streaming/physics continue unchanged. Streams OSM grid cells
 * (300 true m) around the car via the step-1b coordinator: TileService
 * (byte-capped raw tiles) + DEM check → build worker → budgeted upload →
 * dispose beyond range. A world-locked fallback grass plane covers any gap
 * while neighbours are still fetching. Scene origin is the current
 * GeoFrame anchor (ground 0,0); rebase on travel.
 */
export class WorldRenderer {
  readonly store: OsmStore;
  readonly elevation = new ElevationSampler();
  /** Current anchor-local ground frame (replaced on travel/teleport). */
  frame: GeoFrame;
  /** 'game' = procedural OSM city meshes; 'photo' = Google 3D Tiles visuals. */
  mode: RenderMode = 'game';
  photo: PhotoWorld | null = null;
  traffic: TrafficManager | null = null;
  labels: PlaceLabels | null = null;
  onPhotoReady: (() => void) | null = null;
  onPhotoError: ((message: string) => void) | null = null;
  onPhotoAttribution: ((text: string) => void) | null = null;
  /** Stream failure/recovery publication for the status banner (08 3.6). */
  onStreamStatus: ((s: StreamStatus) => void) | null = null;
  readonly tileService: TileService;
  private readonly chunkClient: ChunkBuilderClient;
  private cellStreams = new Map<string, CellStream>();
  private uploadQueue: BuildCellResult[] = [];
  private activeStreamJobs = 0;
  private lastStreamJson = '';
  private lastCarCellKey = '';
  /** Optional local-solar-time override (0..24) for demos/tests (?hour=). */
  localHourOverride: number | null = null;
  /** 0 = full day, 1 = full night (for headlights etc.). */
  nightFactor = 0;
  private gameFog: THREE.Fog;
  private photoFog = new THREE.Fog(0xc7dbe9, 500, 2800);
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private sun: THREE.DirectionalLight;
  private hemi: THREE.HemisphereLight;
  private bgColor = new THREE.Color(0x8fb8dd);
  private daySkyColor = new THREE.Color(0x8fb8dd);
  private nightSkyColor = new THREE.Color(0x0a1424);
  private duskSkyColor = new THREE.Color(0xd9905f);
  private sunVec = new THREE.Vector3(0.45, 0.85, 0.3);
  private terrainY = 0;
  private terrainInit = false;
  private lastCarWorld: GroundPoint | null = null;
  private lastCarElev: number | null = null;
  private lastElevCellKey = '';
  private chunkGroups = new Map<string, THREE.Group>();
  private roadTargets: THREE.Object3D[] = [];
  private roadTargetsDirty = true;
  private quality: QualitySettings;
  private bigGround: THREE.Mesh;
  private bigGroundTex: THREE.Texture;
  private sky: THREE.Mesh;
  private skyMat: THREE.MeshBasicMaterial;
  private lastNightApplied = -1;

  constructor(
    private container: HTMLElement,
    quality: QualitySettings,
    private camera: THREE.PerspectiveCamera,
    frame: GeoFrame,
  ) {
    if (!webGlAvailable()) {
      const loadText = document.getElementById('loadText');
      if (loadText) loadText.textContent = 'WebGL is not available in this browser — MapDrive needs WebGL to draw the 3D world.';
      document.getElementById('loading')?.classList.add('error');
      throw new Error('WebGL unavailable: MapDrive needs WebGL to draw the 3D world.');
    }
    this.quality = quality;
    this.frame = frame;
    this.store = new OsmStore(frame);
    this.elevation.setFrame(frame);
    this.elevation.setCacheMiB(quality.demCacheMiB);
    this.tileService = new TileService(quality.tileCacheMiB, quality.fetchConcurrency);
    this.chunkClient = new ChunkBuilderClient(
      (r) => this.onCellBuilt(r),
      (e) => this.onCellBuildError(e),
    );
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = quality.shadows;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.container.appendChild(this.renderer.domElement);
    this.scene.background = this.bgColor;
    // B7-lite (08 2.4): fog far ~1.5x streamed coverage in true metres, so
    // the chunk-grid edge stays hidden at the new 300 m true cell size.
    this.gameFog = new THREE.Fog(0xc7dbe9, 260, WorldRenderer.fogFarFor(quality));
    this.scene.fog = this.gameFog;

    this.hemi = new THREE.HemisphereLight(0xbfd9ff, 0x8a7f66, 0.75);
    this.scene.add(this.hemi);

    this.sun = new THREE.DirectionalLight(0xfff2dd, 2.6);
    this.sun.castShadow = quality.shadows;
    // DirectionalLightShadow lazily builds a CameraHelper when the shadow
    // map renders; it must never reach the scene graph (giant orange frustum).
    let shadowHelperBlocked = false;
    Object.defineProperty(this.sun.shadow, 'cameraHelper', {
      configurable: true,
      enumerable: true,
      get() {
        if (!shadowHelperBlocked) {
          shadowHelperBlocked = true;
          Object.defineProperty(this, 'cameraHelper', {
            configurable: true,
            enumerable: true,
            get() { return undefined; },
          });
        }
        return undefined;
      },
    });
    this.sun.shadow.mapSize.set(Math.max(1, quality.shadowMapSize), Math.max(1, quality.shadowMapSize));
    const ext = quality.level === 'high' ? 115 : 85;
    Object.assign(this.sun.shadow.camera, { left: -ext, right: ext, top: ext, bottom: -ext, near: 10, far: 340 });
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.06;
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);

    // Fallback ground (world-locked grass) so no sky ever shows at the edges.
    this.bigGroundTex = getGrassTexture().clone();
    this.bigGroundTex.needsUpdate = true;
    this.bigGroundTex.repeat.set(224, 224);
    this.bigGroundTex.anisotropy = 8;
    const bigGeo = new THREE.PlaneGeometry(4032, 4032);
    bigGeo.rotateX(-Math.PI / 2);
    this.bigGround = new THREE.Mesh(
      bigGeo,
      new THREE.MeshStandardMaterial({ map: this.bigGroundTex, roughness: 1 }),
    );
    this.bigGround.position.y = -0.08;
    this.bigGround.receiveShadow = true;
    this.scene.add(this.bigGround);

    // Sky dome with painted clouds. Tinted by time of day; follows the camera
    // so it behaves like an infinite sky.
    this.skyMat = new THREE.MeshBasicMaterial({
      map: getSkyTexture(),
      side: THREE.BackSide,
      fog: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(2400, 32, 16), this.skyMat);
    this.sky.renderOrder = -10;
    this.sky.frustumCulled = false;
    this.scene.add(this.sky);

        this.applyPixelRatio();
    this.resize();
  }

  private applyPixelRatio() {
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.quality.pixelRatioCap));
  }

  resize() {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.photo?.resize();
  }

  get photoStatus(): string {
    return this.photo?.status ?? 'idle';
  }

  /** Visual ground height under the car in PHOTO mode (0 in GAME mode). */
  get photoGroundY(): number {
    return this.mode === 'photo' ? (this.photo?.groundOffsetY ?? 0) : 0;
  }

  /** Ground height applied to the player car/camera in the current mode. */
  get groundY(): number {
    return this.mode === 'photo' ? this.photoGroundY : this.terrainY;
  }

  /** Raw DEM terrain height at a world point, or null if not loaded. */
  heightAtGame(w: GroundPoint): number | null {
    return this.elevation.heightAt(w);
  }

  /**
   * Smoothed terrain height for mesh building: the Terrarium DEM is a DSM
   * (includes rooftops/trees ~9.5 m/px), so sample a small cross and take
   * the median (rejects single rooftop spikes) then average with the centre.
   * GAME chunks use this so roads/buildings don't ride roof bumps.
   */
  terrainHeightAt(w: GroundPoint): number | null {
    // Broad 24-point ring (r = 16m and 30m) + centre. The DEM is a DSM, so in
    // dense areas most taps hit roofs; the 20th percentile approximates the
    // street-level ground better than a median. Away from buildings the
    // percentile tracks real terrain blur only slightly low — acceptable.
    const vals: number[] = [];
    const taps: [number, number][] = [];
    for (const r of [16, 30]) {
      for (let k = 0; k < 12; k++) {
        const a = (k / 12) * Math.PI * 2;
        taps.push([Math.cos(a) * r, Math.sin(a) * r]);
      }
    }
    for (const [dx, dy] of taps) {
      const h = this.elevation.heightAt({ x: w.x + dx, y: w.y + dy });
      if (h !== null) vals.push(h);
    }
    const centre = this.elevation.heightAt(w);
    if (centre === null && !vals.length) return null;
    if (!vals.length) return centre;
    vals.sort((a, b) => a - b);
    const ground = vals[Math.floor(vals.length * 0.2)];
    return centre === null ? ground : (ground + Math.min(centre, ground + 2.5)) / 2;
  }

  /**
   * Approximate visual ground height for traffic agents / labels.
   * GAME: DEM height (fallback: player's smoothed terrain height).
   * PHOTO: player's photo ground offset + DEM height relative to the car.
   */
  agentHeightAt(w: GroundPoint): number {
    const h = this.terrainHeightAt(w);
    if (this.mode === 'game') return h ?? this.terrainY;
    if (h !== null && this.lastCarElev !== null) return this.photoGroundY + (h - this.lastCarElev);
    return this.photoGroundY;
  }

  /**
   * Switch GAME <-> PHOTO visuals. OSM data streaming/physics run in both
   * modes; in PHOTO mode built chunk meshes are hidden (not built) and the
   * Google tiles layer takes over. Resolves false if PHOTO cannot start
   * (no key / load failure) — caller should stay/return to GAME mode.
   */
  async setMode(mode: RenderMode, apiKey = ''): Promise<boolean> {
    const applyGameVisuals = () => {
      this.mode = 'game';
      this.bigGround.visible = true;
      for (const group of this.chunkGroups.values()) group.visible = true;
      this.scene.fog = this.gameFog;
      this.photo?.setEnabled(false);
      // Cells streamed during PHOTO mode (store-only) upload now, budgeted.
      for (const cs of this.cellStreams.values()) {
        if (cs.state === 'ready' && cs.result && !this.chunkGroups.has(cs.key)
          && !this.uploadQueue.some((q) => q.cellKey === cs.key)) {
          this.uploadQueue.push(cs.result);
        }
      }
    };
    if (mode === 'game') {
      applyGameVisuals();
      return true;
    }
    if (!apiKey.trim()) {
      applyGameVisuals();
      return false;
    }
    this.mode = 'photo';
    this.bigGround.visible = false;
    for (const group of this.chunkGroups.values()) group.visible = false;
    this.scene.fog = this.photoFog;
    if (!this.photo) {
      this.photo = new PhotoWorld(this.scene, this.camera, this.renderer, this.frame, {
        onReady: () => this.onPhotoReady?.(),
        onError: (msg) => this.onPhotoError?.(msg),
        onAttribution: (text) => this.onPhotoAttribution?.(text),
      });
    }
    const ok = await this.photo.start(apiKey, this.frame);
    if (!ok || this.mode !== 'photo') {
      if (this.mode === 'photo') applyGameVisuals();
      return false;
    }
    this.photo.setEnabled(true);
    this.photo.setAnchor(this.frame);
    return true;
  }

  get domElement(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  add(obj: THREE.Object3D) {
    this.scene.add(obj);
  }

  /** Anchor ground point of the current frame (always the origin). */
  get anchorGround(): GroundPoint {
    return this.frame.anchorGround;
  }

  localPos(w: GroundPoint): THREE.Vector3 {
    const s = this.frame.sceneLocalFromGround(w);
    return new THREE.Vector3(s.x, this.groundY, s.z);
  }

  private roadTargetList(): THREE.Object3D[] {
    if (this.roadTargetsDirty) {
      this.roadTargets = [];
      for (const g of this.chunkGroups.values()) {
        g.traverse((o) => {
          if ((o as THREE.Mesh).isMesh && o.userData.bucket === 'road') this.roadTargets.push(o);
        });
      }
      this.roadTargetsDirty = false;
    }
    return this.roadTargets;
  }

  /** Heights of the DRAWN road surfaces under a point (game mode), nearest
   * first. The chunk mesh is built from a smoothed worker DEM grid, which can
   * differ from the runtime DEM by metres on banks and under elevated decks;
   * visual placement must follow the mesh, not the sampler. */
  roadHeightsAt(x: number, z: number, fromY: number): number[] {
    const targets = this.roadTargetList();
    this.lastRoadMeshCount = targets.length;
    if (!targets.length) return [];
    const rc = new THREE.Raycaster(new THREE.Vector3(x, fromY, z), new THREE.Vector3(0, -1, 0));
    return rc.intersectObjects(targets, false).map((h) => h.point.y);
  }

  /** Drawn heights of the road with `roadId` under a point. Used after a
   *  snap/travel to seed the band from the road that was actually selected:
   *  a bridge deck directly above the snapped lower road is ignored, while a
   *  snap onto the deck itself returns the deck height. */
  roadHeightsForRoadAt(x: number, z: number, fromY: number, roadId: number): number[] {
    const targets = this.roadTargetList();
    if (!targets.length) return [];
    const rc = new THREE.Raycaster(new THREE.Vector3(x, fromY, z), new THREE.Vector3(0, -1, 0));
    const out: number[] = [];
    for (const h of rc.intersectObjects(targets, false)) {
      const rids = (h.object as THREE.Mesh).userData.roadIds as ArrayLike<number> | undefined;
      const f = h.face;
      if (!rids || !f) continue;
      if (rids[f.a] === roadId || rids[f.b] === roadId || rids[f.c] === roadId) out.push(h.point.y);
    }
    return out;
  }

  /** Drawn heights of non-bridge (at/below grade) roads under a point. If a
   *  bridge deck is directly overhead, this returns the lower road the snap
   *  selected, not the deck; a snap onto the deck itself uses the unfiltered
   *  list instead. */
  roadHeightsNonBridgeAt(x: number, z: number, fromY: number): number[] {
    const targets = this.roadTargetList();
    if (!targets.length) return [];
    const rc = new THREE.Raycaster(new THREE.Vector3(x, fromY, z), new THREE.Vector3(0, -1, 0));
    const out: number[] = [];
    for (const h of rc.intersectObjects(targets, false)) {
      const rids = (h.object as THREE.Mesh).userData.roadIds as ArrayLike<number> | undefined;
      const f = h.face;
      if (!rids || !f) continue;
      if (rids[f.a] > 0 || rids[f.b] > 0 || rids[f.c] > 0) out.push(h.point.y);
    }
    return out;
  }

  /** Highest drawn road surface under a point (debug and simple callers). */
  roadHeightAt(x: number, z: number, fromY: number): number | null {
    const ys = this.roadHeightsAt(x, z, fromY);
    return ys.length ? ys[0] : null;
  }
  /** Debug: road meshes found by the last road probe. */
  lastRoadMeshCount = 0;

  worldFromLocal(v: THREE.Vector3): GroundPoint {
    return this.frame.groundFromSceneLocal(v.x, v.z);
  }

  /** B7-lite fog distance: ~1.5x the true-metre streamed coverage. */
  private static fogFarFor(q: QualitySettings): number {
    return Math.round(1.5 * (q.chunkRadiusCells + 0.5) * CELL_SIZE);
  }

  applyQuality(q: QualitySettings) {
    this.quality = q;
    this.gameFog.far = WorldRenderer.fogFarFor(q);
    this.tileService.setLimits(q.tileCacheMiB, q.fetchConcurrency);
    this.elevation.setCacheMiB(q.demCacheMiB);
        this.applyPixelRatio();
    this.renderer.shadowMap.enabled = q.shadows;
    this.sun.castShadow = q.shadows;
    if (this.sun.shadow.map) {
      this.sun.shadow.map.dispose();
      this.sun.shadow.map = null;
    }
    this.sun.shadow.mapSize.set(Math.max(1, q.shadowMapSize), Math.max(1, q.shadowMapSize));
    const ext = q.level === 'high' ? 115 : 85;
    Object.assign(this.sun.shadow.camera, { left: -ext, right: ext, top: ext, bottom: -ext, near: 10, far: 340 });
    this.sun.shadow.camera.updateProjectionMatrix();
    this.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) {
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) if (m) m.needsUpdate = true;
      }
    });
    this.resize();
  }

  private disposeGroup(group: THREE.Group) {
    group.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if ((mesh as THREE.InstancedMesh).isInstancedMesh) (mesh as THREE.InstancedMesh).dispose();
      if (mesh.isMesh) mesh.geometry?.dispose();
    });
  }

  // ------------------------------------------------------------ stream coordinator (08 3.2/3.6)
  private uploadNow(result: BuildCellResult) {
    const key = result.cellKey;
    if (this.chunkGroups.has(key)) return;
    const group = buildChunkFromGeometry(result.geometry);
    group.visible = this.mode === 'game';
    this.chunkGroups.set(key, group);
    this.roadTargetsDirty = true;
    this.scene.add(group);
  }

  private resolveWaiters(cs: CellStream) {
    const waiters = cs.waiters;
    cs.waiters = [];
    for (const w of waiters) w();
  }

  private failCell(cs: CellStream, reason: string) {
    cs.state = reason === 'elevation' ? 'elevation-failed' : 'failed';
    cs.reason = reason;
    cs.attempts++;
    cs.jobId = null;
    const backoff = Math.min(15000, 800 * Math.pow(2, Math.min(4, cs.attempts - 1)));
    cs.nextRetryAt = performance.now() + backoff;
    this.resolveWaiters(cs);
    this.publishStream();
  }

  private pumpStream() {
    const limit = Math.max(1, this.quality.fetchConcurrency);
    if (this.activeStreamJobs >= limit) return;
    const queued = [...this.cellStreams.values()]
      .filter((cs) => cs.state === 'queued')
      .sort((a, b) => a.priority - b.priority);
    for (const cs of queued) {
      if (this.activeStreamJobs >= limit) break;
      if (cs.state !== 'queued') continue;
      this.activeStreamJobs++;
      void this.runCellJob(cs).finally(() => {
        this.activeStreamJobs = Math.max(0, this.activeStreamJobs - 1);
        this.pumpStream();
      });
    }
  }

  private updatePins() {
    const pins = new Set<string>();
    for (const cs of this.cellStreams.values()) {
      if (cs.state === 'failed' || cs.state === 'elevation-failed') continue;
      const range = cellTileRange(this.frame, cs.cx, cs.cy);
      for (let tx = range.tx0; tx <= range.tx1; tx++) {
        for (let ty = range.ty0; ty <= range.ty1; ty++) {
          pins.add(tileCacheKey(range.z, wrapTx(tx, range.n), ty));
        }
      }
    }
    this.tileService.setPins(pins);
  }

  private async runCellJob(cs: CellStream) {
    const generation = cs.generation;
    const epoch = this.frame.epoch;
    const alive = () => this.cellStreams.get(cs.key) === cs && cs.generation === generation && this.frame.epoch === epoch;
    cs.state = 'fetching';
    this.updatePins();
    const range = cellTileRange(this.frame, cs.cx, cs.cy);
    const [baseFetch] = await Promise.all([
      this.tileService.ensureRange(range),
      this.tileService.ensureDetailRange(range),
    ]);
    const { missing } = baseFetch;
    if (!alive()) return;
    if (missing.length) {
      this.failCell(cs, 'tile-data');
      return;
    }
    const elevOk = await this.elevation.ensureCell(cs.cx, cs.cy);
    if (!alive()) return;
    if (!elevOk) {
      this.failCell(cs, 'elevation');
      return;
    }
    // The visual grid covers cell +/-32 m, then rounds OUT to global 16 m
    // nodes (up to another 16 m), and every node samples a 30 m smoothing
    // ring. Include all of it: +/-80 m. Two neighbouring jobs must see the
    // same taps for a shared node or the lattice alone cannot remove seams.
    const bounds = {
      x0: cs.cx * CELL_SIZE - 80,
      x1: (cs.cx + 1) * CELL_SIZE + 80,
      y0: cs.cy * CELL_SIZE - 80,
      y1: (cs.cy + 1) * CELL_SIZE + 80,
    };
    const snap = this.elevation.snapshotForBounds(bounds);
    if (!snap.complete) {
      // No flat chunk is ever built on missing elevation (08 A5).
      this.failCell(cs, 'elevation');
      return;
    }
    if (!alive()) return;
    cs.state = 'building';
    cs.jobId = this.chunkClient.build({
      epoch,
      generation,
      cellKey: cs.key,
      cellX: cs.cx,
      cellY: cs.cy,
      frame: { anchorLng: this.frame.anchorLng, anchorLat: this.frame.anchorLat, epoch },
      tiles: this.tileService.tilesForRange(range),
      detailTiles: this.tileService.detailTilesForRange(range),
      demTiles: snap.tiles,
      demZoom: this.elevation.zoom,
      treeDensity: this.quality.treeDensity,
      facadeCount: facadeVariantCount(),
    });
    this.publishStream();
  }

  private onCellBuilt(result: BuildCellResult) {
    const cs = this.cellStreams.get(result.cellKey);
    if (!cs || cs.generation !== result.generation || result.epoch !== this.frame.epoch) return;
    if (!this.store.ingestCell(result.cellData)) return;
    cs.state = 'ready';
    cs.result = result;
    cs.jobId = null;
    cs.reason = '';
    if (this.mode === 'game') this.uploadQueue.push(result);
    this.resolveWaiters(cs);
    this.publishStream();
  }

  private onCellBuildError(err: { id: number; cellKey: string; kind: string; message: string }) {
    const cs = this.cellStreams.get(err.cellKey);
    if (!cs) return;
    cs.jobId = null;
    if (err.kind === 'decode') {
      // Corrupt/undecodable tile bytes: drop the cell's tiles so the retry
      // actually refetches instead of re-decoding the same payload.
      const range = cellTileRange(this.frame, cs.cx, cs.cy);
      for (let tx = range.tx0; tx <= range.tx1; tx++) {
        for (let ty = range.ty0; ty <= range.ty1; ty++) {
          this.tileService.invalidate(tileCacheKey(range.z, wrapTx(tx, range.n), ty));
        }
      }
      this.failCell(cs, 'tile-data');
      return;
    }
    if (err.kind === 'build' && cs.attempts < 2) {
      cs.attempts++;
      cs.state = 'queued';
      this.pumpStream();
      return;
    }
    this.failCell(cs, err.kind === 'worker' ? 'worker' : 'build');
  }

  /** Desired-cell scheduling around a point (centre-first by priority). */
  private scheduleDesired(w: GroundPoint, radiusCells: number) {
    for (const c of this.cellsAround(w, radiusCells)) {
      const key = OsmStore.cellKey(c.cx, c.cy);
      const existing = this.cellStreams.get(key);
      if (existing) {
        existing.priority = Math.min(existing.priority, c.d);
        continue;
      }
      this.cellStreams.set(key, {
        key, cx: c.cx, cy: c.cy, state: 'queued', priority: c.d,
        generation: 0, attempts: 0, nextRetryAt: 0, reason: '', jobId: null, result: null, waiters: [],
      });
    }
    this.updatePins();
    this.pumpStream();
    this.publishStream();
  }

  /** Manual/auto retry: reset failed cel
ls and reschedule (Retry button + online event). */
  retryFailed() {
    this.tileService.clearFailures();
    for (const cs of this.cellStreams.values()) {
      if (cs.state === 'failed' || cs.state === 'elevation-failed') {
        cs.state = 'queued';
        cs.attempts = 0;
        cs.nextRetryAt = 0;
        cs.generation++;
      }
    }
    this.updatePins();
    this.pumpStream();
    this.publishStream();
  }

  streamStatus(): StreamStatus {
    let ready = 0;
    const failed: { cellKey: string; reason: string }[] = [];
    let retrying = false;
    for (const cs of this.cellStreams.values()) {
      if (cs.state === 'ready') ready++;
      if (cs.state === 'failed' || cs.state === 'elevation-failed') failed.push({ cellKey: cs.key, reason: cs.reason || cs.state });
      if (cs.state === 'fetching' || cs.state === 'building') retrying = true;
    }
    const centreKey = this.lastCarCellKey;
    const centre = centreKey ? this.cellStreams.get(centreKey) : undefined;
    return {
      centreReady: !!centre && centre.state === 'ready',
      ready,
      desired: this.cellStreams.size,
      failed,
      retrying,
    };
  }

  /** Debug/probe snapshot (08 section 3.6 stream fields). */
  streamInfo() {
    const s = this.streamStatus();
    return {
      ready: s.ready,
      desired: s.desired,
      failed: s.failed.map((f) => f.cellKey),
      tileCacheBytes: this.tileService.cacheBytes,
      demCacheBytes: this.elevation.cacheBytes,
      worker: this.chunkClient.stats(),
    };
  }

  private publishStream() {
    const s = this.streamStatus();
    const json = JSON.stringify(s);
    if (json === this.lastStreamJson) return;
    this.lastStreamJson = json;
    this.onStreamStatus?.(s);
  }

  private ensureAgents() {
    if (!this.traffic) {
      this.traffic = new TrafficManager({
        store: this.store,
        getFrame: () => this.frame,
        toLocal: (w) => this.localPos(w),
        heightAt: (w) => this.agentHeightAt(w),
        add: (o) => this.scene.add(o),
      });
      this.scene.add(this.traffic.group);
    }
    if (!this.labels) {
      this.labels = new PlaceLabels({
        store: this.store,
        toLocal: (w) => this.localPos(w),
        heightAt: (w) => this.agentHeightAt(w),
        add: (o) => this.scene.add(o),
      });
      this.scene.add(this.labels.group);
    }
  }

  /** Local-solar-time sky: sun direction/intensity, background + fog colours. */
  private updateSky(carWorld: GroundPoint, carLocal: THREE.Vector3) {
    const { lng, lat } = this.frame.lngLatFromGround(carWorld);
    const now = new Date();
    const utcH = now.getUTCHours() + now.getUTCMinutes() / 60 + now.getUTCSeconds() / 3600;
    const localH = this.localHourOverride ?? (((utcH + lng / 15) % 24) + 24) % 24;
    const yearStart = Date.UTC(now.getUTCFullYear(), 0, 0);
    const doy = Math.floor((now.getTime() - yearStart) / 86400000);
    const decl = (-23.44 * Math.PI) / 180 * Math.cos(((2 * Math.PI) / 365) * (doy + 10));
    const hourAngle = ((localH - 12) * 15 * Math.PI) / 180;
    const phi = (lat * Math.PI) / 180;
    const sinDecl = Math.sin(decl), cosDecl = Math.cos(decl);
    const sinPhi = Math.sin(phi), cosPhi = Math.cos(phi);
    const sinH = Math.sin(hourAngle), cosH = Math.cos(hourAngle);
    // Sun direction in ENU: east / north / up components.
    const east = -cosDecl * sinH;
    const north = sinDecl * cosPhi - cosDecl * cosH * sinPhi;
    const up = sinDecl * sinPhi + cosDecl * cosH * cosPhi;

    const dayF = THREE.MathUtils.smoothstep(up, -0.03, 0.22);
    this.nightFactor = 1 - dayF;
    if (Math.abs(this.nightFactor - this.lastNightApplied) > 0.01) {
      this.lastNightApplied = this.nightFactor;
      setWorldNight(this.nightFactor);
    }
    // Game sun: keep the real azimuth, but lift the winter sun to a pleasant
    // 30-45° during the day so streets are lit instead of permanently shaded.
    const gameUp = dayF > 0.05 ? Math.max(up, 0.55 + 0.25 * dayF) : up;
    this.sun.intensity = 0.18 + 2.7 * dayF;
    this.sun.color.setHSL(0.09, 0.22 * (1 - dayF) + 0.05, 0.86 - 0.1 * (1 - dayF));
    this.hemi.intensity = 0.42 + 1.05 * dayF;
    this.hemi.color.setHSL(0.58, 0.35, 0.62 + 0.1 * dayF);
    this.hemi.groundColor.setHSL(0.09, 0.06, 0.28 + 0.18 * dayF);

    this.bgColor.lerpColors(this.nightSkyColor, this.daySkyColor, dayF);
    const duskF = Math.max(0, 1 - Math.abs(up) / 0.16) * (1 - Math.abs(dayF - 0.5) * 1.2);
    if (duskF > 0) this.bgColor.lerp(this.duskSkyColor, Math.min(0.45, duskF * 0.45));
    this.gameFog.color.copy(this.bgColor);
    this.photoFog.color.copy(this.bgColor);

    this.sky.position.copy(carLocal);
    this.sky.rotation.y = (performance.now() / 1000) * 0.0022;
    const tint = new THREE.Color(
      0.24 + 0.76 * dayF,
      0.28 + 0.72 * dayF,
      0.42 + 0.58 * dayF,
    );
    if (duskF > 0) tint.lerp(new THREE.Color(1.0, 0.8, 0.66), Math.min(0.55, duskF * 0.55));
    this.skyMat.color.copy(tint);

    this.sunVec.set(east, Math.max(gameUp, 0.12), -north).normalize();
    this.sun.position.copy(carLocal).addScaledVector(this.sunVec, 150);
    this.sun.target.position.copy(carLocal);
    // Belt-and-braces: catch the shadow camera helper if the renderer adds
    // it through a path the defineProperty guard above didn't cover.
    for (const child of [...this.scene.children]) {
      if (child instanceof THREE.CameraHelper) {
        this.scene.remove(child);
      }
    }
  }

  private cellsAround(w: GroundPoint, radius: number): { cx: number; cy: number; d: number }[] {
    const { cx, cy } = OsmStore.cellOf(w);
    const out: { cx: number; cy: number; d: number }[] = [];
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        out.push({ cx: cx + dx, cy: cy + dy, d: dx * dx + dy * dy });
      }
    }
    return out.sort((a, b) => a.d - b.d);
  }

  /**
   * Schedule cells around a point and await the CENTRE cell (boot/travel).
   * Neighbours stream in the background via the coordinator. Resolves on
   * centre ready OR failed (failure surfaces via StreamStatus, 08 3.6).
   */
  async ensureArea(w: GroundPoint, radiusCells = 1): Promise<void> {
    this.scheduleDesired(w, radiusCells);
    const { cx, cy } = OsmStore.cellOf(w);
    const key = OsmStore.cellKey(cx, cy);
    this.lastCarCellKey = key;
    const cs = this.cellStreams.get(key);
    if (!cs) return;
    if (cs.state !== 'ready' && cs.state !== 'failed' && cs.state !== 'elevation-failed') {
      await new Promise<void>((resolve) => cs.waiters.push(resolve));
    }
    // Centre upload immediately (boot path bypasses the per-frame budget).
    if (cs.state === 'ready' && cs.result && this.mode === 'game') {
      this.uploadQueue = this.uploadQueue.filter((r) => r.cellKey !== key);
      this.uploadNow(cs.result);
    }
    this.publishStream();
  }

  /**
   * Rebase onto a new GeoFrame (travel/teleport). Old-frame cells, meshes and
   * pending builds are discarded (their ground coordinates are meaningless in
   * the new frame); the tile-byte and DEM caches are global-keyed and kept.
   */
  rebase(frame: GeoFrame) {
    this.frame = frame;
    this.store.setFrame(frame);
    this.elevation.setFrame(frame);
    this.chunkClient.reset();
    for (const cs of this.cellStreams.values()) this.resolveWaiters(cs);
    this.cellStreams.clear();
    this.uploadQueue = [];
    this.tileService.setPins([]);
    this.tileService.clearFailures();
    this.lastStreamJson = '';
    for (const group of this.chunkGroups.values()) {
      this.scene.remove(group);
      this.disposeGroup(group);
    }
    this.chunkGroups.clear();
    this.roadTargetsDirty = true;
    this.lastElevCellKey = '';
    this.lastCarCellKey = '';
    this.lastCarWorld = null;
    const h = this.elevation.heightAt(frame.anchorGround);
    if (h !== null) {
      this.terrainY = h;
      this.terrainInit = true;
    } else {
      this.terrainInit = false;
    }
    this.photo?.setAnchor(frame);
  }

  update(carWorld: GroundPoint, carLocal: THREE.Vector3, headingDeg = 0, dt = 0.016) {
    const { cx, cy } = OsmStore.cellOf(carWorld);
    const r = this.quality.chunkRadiusCells;

    this.lastCarCellKey = OsmStore.cellKey(cx, cy);
    this.scheduleDesired(carWorld, r);

    // Auto-retry due failed cells (manual Retry resets attempts, 08 3.6).
    const now = performance.now();
    for (const cs of this.cellStreams.values()) {
      if ((cs.state === 'failed' || cs.state === 'elevation-failed') && cs.attempts < 5 && now >= cs.nextRetryAt) {
        cs.state = 'queued';
        cs.generation++;
      }
    }
    this.pumpStream();

    // Budgeted uploads: ≤2 groups/frame desktop, ≤1 on low (08 §5).
    const budget = this.quality.level === 'low' ? 1 : 2;
    for (let n = 0; n < budget; n++) {
      const next = this.uploadQueue.shift();
      if (!next) break;
      const cs = this.cellStreams.get(next.cellKey);
      if (cs && cs.state === 'ready' && cs.generation === next.generation) this.uploadNow(next);
    }

    // Unload beyond radius+1: cancel work, dispose meshes, drop index cells.
    let unloaded = false;
    for (const [key, cs] of [...this.cellStreams]) {
      if (Math.abs(cs.cx - cx) > r + 1 || Math.abs(cs.cy - cy) > r + 1) {
        if (cs.jobId !== null) this.chunkClient.cancel([cs.jobId]);
        cs.generation++;
        this.resolveWaiters(cs);
        this.cellStreams.delete(key);
        this.store.removeCell(key);
        const group = this.chunkGroups.get(key);
        if (group) {
          this.scene.remove(group);
          this.disposeGroup(group);
          this.chunkGroups.delete(key);
          this.roadTargetsDirty = true;
        }
        unloaded = true;
      }
    }
    if (unloaded) {
      this.updatePins();
      this.publishStream();
    }

    // Terrain height under the car (GAME): smooth toward DEM height; also
    // keep DEM tiles for the current cell coming in both modes (traffic,
    // labels and grade physics use relative heights in PHOTO mode).
    this.lastCarWorld = { ...carWorld };
    const carCellKey = `${cx},${cy}`;
    if (carCellKey !== this.lastElevCellKey) {
      this.lastElevCellKey = carCellKey;
      void this.elevation.ensureCell(cx, cy);
    }
    const carElev = this.terrainHeightAt(carWorld);
    this.lastCarElev = carElev;
    if (this.mode === 'game' && carElev !== null) {
      if (!this.terrainInit) {
        this.terrainY = carElev;
        this.terrainInit = true;
      } else {
        const k = 1 - Math.exp(-Math.max(dt, 0.001) * 5);
        this.terrainY += (carElev - this.terrainY) * k;
      }
    }

    // Fallback ground follows the car on a 90 m snap grid (multiple of the
    // 18 m texture tile, so the pattern never swims), offset kept in [0,1).
    const snapX = Math.round(carLocal.x / 90) * 90;
    const snapZ = Math.round(carLocal.z / 90) * 90;
    this.bigGround.position.set(snapX, this.groundY - 0.35, snapZ);
    // Ground coords of the fallback plane centre (scene origin = anchor).
    const wx = this.frame.anchorGround.x + snapX;
    const wy = this.frame.anchorGround.y - snapZ;
    const frac = (v: number) => ((v % 1) + 1) % 1;
    this.bigGroundTex.offset.set(frac(wx / 18), frac(wy / 18));

    this.updateSky(carWorld, carLocal);

    if (this.mode === 'photo') this.photo?.update(dt, carWorld, carLocal, headingDeg);

    this.ensureAgents();
    this.traffic?.update(dt, carWorld, headingDeg);
    this.labels?.update(dt, carWorld);
  }

  render() {
    if (this.mode === 'photo' && this.photo) {
      this.camera.updateMatrixWorld();
      this.photo.updateTiles();
    }
    this.renderer.render(this.scene, this.camera);
  }
}

export { CELL_SIZE };

