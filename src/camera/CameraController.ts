import * as THREE from 'three';
import { dampFactor, type GeoFrame } from '../geo';
import type { OsmStore } from '../map-data/osm';

export type CamMode = 'chase' | 'low' | 'top';
export const CAM_MODES: CamMode[] = ['chase', 'top', 'low'];

/**
 * Three.js-native chase camera: smoothed follow behind the car with
 * speed-based distance/FOV, building pull-up (raises the camera until it is
 * out of building footprints), plus top-down mode. Follow is unconditional —
 * the controller always tracks the car (no free-fly state that can strand
 * the view). Hood/cockpit come in Phase 2.
 */
export class CameraController {
  mode: CamMode = 'chase';
  camera: THREE.PerspectiveCamera;
  distBias = 0;

  private pos = new THREE.Vector3();
  private look = new THREE.Vector3();
  private initialized = false;

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(62, aspect, 0.3, 3000);
  }

  cycle(): CamMode {
    const i = CAM_MODES.indexOf(this.mode);
    this.mode = CAM_MODES[(i + 1) % CAM_MODES.length];
    return this.mode;
  }

  private desiredPosition(
    carPos: THREE.Vector3,
    headingDeg: number,
    speedMs: number,
    store: OsmStore,
    frame: GeoFrame,
  ): { pos: THREE.Vector3; fov: number } {
    const hRad = THREE.MathUtils.degToRad(headingDeg);
    const fx = Math.sin(hRad);
    const fz = -Math.cos(hRad);
    const kmh = Math.abs(speedMs) * 3.6;
    const desired = new THREE.Vector3();
    let fov = 62;
    if (this.mode === 'top') {
      desired.set(carPos.x - fx * 18, carPos.y + 85 + this.distBias * 6, carPos.z - fz * 18);
      fov = 55;
    } else if (this.mode === 'low') {
      const dist = 4.5 + this.distBias;
      desired.set(carPos.x - fx * dist, carPos.y + 1.7, carPos.z - fz * dist);
      fov = 70;
    } else {
      // Tight reference-style chase: close behind the car, low eye line, so
      // the car fills the lower frame and the road fills the rest.
      const dist = 5.2 + Math.min(kmh, 160) * 0.012 + this.distBias;
      const height = 1.95 + Math.min(kmh, 160) * 0.006;
      desired.set(carPos.x - fx * dist, carPos.y + height, carPos.z - fz * dist);
      fov = 58 + Math.min(kmh * 0.06, 12);
    }
    // Building pull-up: raise until out of building footprints.
    if (this.mode !== 'top') {
      for (let lift = 0; lift <= 24; lift += 3) {
        const cand = desired.clone();
        cand.y += lift;
        // Local (scene origin = frame anchor) -> ground, through the frame.
        const w = frame.groundFromSceneLocal(cand.x, cand.z);
        if (!store.insideBuilding(w)) {
          desired.copy(cand);
          break;
        }
      }
    }
    return { pos: desired, fov };
  }

  private lookTarget(carPos: THREE.Vector3, headingDeg: number): THREE.Vector3 {
    const t = carPos.clone();
    if (this.mode !== 'top') {
      const hRad = THREE.MathUtils.degToRad(headingDeg);
      t.x += Math.sin(hRad) * 7;
      t.z += -Math.cos(hRad) * 7;
      t.y += 1.3;
    }
    return t;
  }

  /** Instantly place the camera in the correct chase position for this heading/mode. */
  snapTo(
    carPos: THREE.Vector3,
    headingDeg: number,
    speedMs: number,
    store: OsmStore,
    frame: GeoFrame,
  ) {
    const { pos, fov } = this.desiredPosition(carPos, headingDeg, speedMs, store, frame);
    this.pos.copy(pos);
    this.look.copy(this.lookTarget(carPos, headingDeg));
    this.camera.fov = fov;
    this.camera.updateProjectionMatrix();
    this.initialized = true;
  }

  update(
    dt: number,
    carPos: THREE.Vector3,
    headingDeg: number,
    speedMs: number,
    store: OsmStore,
    frame: GeoFrame,
  ) {
    const { pos: desired, fov: fovTarget } = this.desiredPosition(carPos, headingDeg, speedMs, store, frame);

    if (!this.initialized) this.snapTo(carPos, headingDeg, speedMs, store, frame);
    const kp = 1 - Math.exp(-dt * 5);
    this.pos.lerp(desired, kp);

    const kl = 1 - Math.exp(-dt * 7);
    this.look.lerp(this.lookTarget(carPos, headingDeg), kl);

    this.camera.position.copy(this.pos);
    this.camera.lookAt(this.look);
    if (Math.abs(this.camera.fov - fovTarget) > 0.05) {
      this.camera.fov += (fovTarget - this.camera.fov) * dampFactor(dt, 0.4);
      this.camera.updateProjectionMatrix();
    }
  }
}
