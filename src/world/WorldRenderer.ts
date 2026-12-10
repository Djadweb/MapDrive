import * as THREE from 'three';
import { OsmStore, CELL_SIZE, type ChunkData } from '../map-data/osm';
import { buildChunk } from './chunkBuilder';
import { getGrassTexture } from './textures';
import { PhotoWorld } from './PhotoWorld';
import { ElevationSampler } from './elevation';
import { TrafficManager } from './Traffic';
import { PlaceLabels } from './PlaceLabels';
import type { QualitySettings } from '../settings';
import type { GeoFrame, GroundPoint } from '../geo';
import type { RenderMode } from '../config';

/**
 * Standalone Three.js world renderer. GAME mode streams OSM grid cells;
 * PHOTO mode (see PhotoWorld) swaps the visuals for Google 3D Tiles while
 * OSM streaming/physics continue unchanged. Streams OSM grid cells
 * (300 m) around the car: fetch (Overpass, 3 concurrent) → build → dispose
 * beyond range. A world-locked fallback grass plane covers any gap while
 * neighbours are still fetching. Scene origin is the current GeoFrame
 * anchor (ground 0,0; local true metres near origin); rebase on travel.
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
  private elevRequested = new Set<string>();
  private lastCarWorld: GroundPoint | null = null;
  private lastCarElev: number | null = null;
  private lastElevCellKey = '';
  private chunkGroups = new Map<string, THREE.Group>();
  private fetchQueue: { cx: number; cy: number }[] = [];
  private queuedKeys = new Set<string>();
  private activeFetches = 0;
  private pendingBuild: ChunkData[] = [];
  private quality: QualitySettings;
  private bigGround: THREE.Mesh;
  private bigGroundTex: THREE.Texture;

  constructor(
    private container: HTMLElement,
    quality: QualitySettings,
    private camera: THREE.PerspectiveCamera,
    frame: GeoFrame,
  ) {
    this.quality = quality;
    this.frame = frame;
    this.store = new OsmStore(frame);
    this.elevation.setFrame(frame);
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

  private addChunk(data: ChunkData) {
    // Stale-epoch results (assembled before a travel/rebase) never build.
    if (data.frameEpoch !== undefined && data.frameEpoch !== this.frame.epoch) return;
    const key = OsmStore.cellKey(data.cellX, data.cellY);
    if (this.chunkGroups.has(key)) return;
    const group = buildChunk(data, this.frame.anchorGround, this.quality.treeDensity, (w) => this.terrainHeightAt(w));
    group.visible = this.mode === 'game';
    this.chunkGroups.set(key, group);
    this.scene.add(group);
  }

  /**
   * Fetch DEM tiles for a cell first, then build its (terrain-following)
   * chunk. Deduped via elevRequested; if elevation already loaded (e.g.
   * mode was PHOTO during the first attempt) builds immediately.
   */
  private async buildWhenElevated(data: ChunkData): Promise<void> {
    const key = OsmStore.cellKey(data.cellX, data.cellY);
    if (this.chunkGroups.has(key)) return;
    if (this.elevation.hasCell(data.cellX, data.cellY)) {
      if (this.mode === 'game') this.addChunk(data);
      return;
    }
    if (this.elevRequested.has(key)) return;
    this.elevRequested.add(key);
    await this.elevation.ensureCell(data.cellX, data.cellY);
    if (this.mode === 'game') this.addChunk(data);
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
    this.sun.intensity = 0.32 + 2.3 * dayF;
    this.sun.color.setHSL(0.09, 0.25 * (1 - dayF) + 0.06, 0.82 - 0.12 * (1 - dayF));
    this.hemi.intensity = 0.42 + 0.33 * dayF;

    this.bgColor.lerpColors(this.nightSkyColor, this.daySkyColor, dayF);
    const duskF = Math.max(0, 1 - Math.abs(up) / 0.16) * (1 - Math.abs(dayF - 0.5) * 1.2);
    if (duskF > 0) this.bgColor.lerp(this.duskSkyColor, Math.min(0.45, duskF * 0.45));
    this.gameFog.color.copy(this.bgColor);
    this.photoFog.color.copy(this.bgColor);

    this.sunVec.set(east, Math.max(up, 0.12), -north).normalize();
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

  private pump() {
    while (this.activeFetches < 2) {
      const item = this.fetchQueue.shift();
      if (!item) return;
      this.activeFetches++;
      const key = OsmStore.cellKey(item.cx, item.cy);
      this.queuedKeys.delete(key);
      void this.store.fetchCell(item.cx, item.cy).then((data) => {
        this.activeFetches--;
        // In PHOTO mode the cell data still lands in the OsmStore (physics,
        // road-lock, minimap) but no GAME chunk mesh is built.
        if (data && this.mode === 'game') void this.buildWhenElevated(data);
        this.pump();
      });
    }
  }

  /** Fetch + build cells around a point, centre first (used on boot/travel). */
  async ensureArea(w: GroundPoint, radiusCells = 1): Promise<void> {
    const cells = this.cellsAround(w, radiusCells);
    // centre cell awaited; the rest fetch in parallel batches of 3
    const first = cells[0];
    if (first) {
      const data = await this.store.fetchCell(first.cx, first.cy);
      if (data && this.mode === 'game') await this.buildWhenElevated(data);
    }
    const rest = cells.slice(1);
    for (let i = 0; i < rest.length; i += 3) {
      const batch = rest.slice(i, i + 3);
      const results = await Promise.all(batch.map((c) => this.store.fetchCell(c.cx, c.cy)));
      await Promise.all(results.map((data) => (data && this.mode === 'game' ? this.buildWhenElevated(data) : Promise.resolve())));
    }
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
    for (const group of this.chunkGroups.values()) {
      this.scene.remove(group);
      this.disposeGroup(group);
    }
    this.chunkGroups.clear();
    this.pendingBuild = [];
    this.fetchQueue = [];
    this.queuedKeys.clear();
    this.elevRequested.clear();
    this.lastElevCellKey = '';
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

    for (const c of this.cellsAround(carWorld, r)) {
      const key = OsmStore.cellKey(c.cx, c.cy);
      if (this.chunkGroups.has(key)) continue;
      const cached = this.store.getCell(c.cx, c.cy);
      if (cached) {
        if (this.mode === 'game') void this.buildWhenElevated(cached);
        continue;
      }
      if (!this.store.hasCell(c.cx, c.cy) && !this.queuedKeys.has(key)) {
        this.queuedKeys.add(key);
        this.fetchQueue.push({ cx: c.cx, cy: c.cy });
      }
    }
    this.pump();

    for (let n = 0; n < 2; n++) {
      const next = this.pendingBuild.shift();
      if (!next) break;
      this.addChunk(next);
    }

    const evicted = this.store.evictOutside(cx, cy, r);
    for (const key of evicted) {
      const group = this.chunkGroups.get(key);
      this.elevRequested.delete(key);
      if (group) {
        this.scene.remove(group);
        this.disposeGroup(group);
        this.chunkGroups.delete(key);
      }
    }
    for (const [key, group] of this.chunkGroups) {
      const [gx, gy] = key.split(',').map(Number);
      if (Math.abs(gx - cx) > r + 1 || Math.abs(gy - cy) > r + 1) {
        this.scene.remove(group);
        this.disposeGroup(group);
        this.chunkGroups.delete(key);
        this.elevRequested.delete(key);
      }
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
