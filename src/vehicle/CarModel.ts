import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { CarDef } from '../config';

interface WheelRef {
  node: THREE.Object3D;
  baseY: number;
  isFront: boolean;
  sign: number;
  radius: number;
}

/**
 * Standalone Three.js car: loads a GLB into `group` (metres, front +Z, Y-up —
 * native three.js axes, no mirroring tricks needed), animates wheels and
 * steering wheel, handles paint recolouring. Real shadows come from the
 * world renderer (castShadow on every mesh).
 */
export class CarModel {
  group = new THREE.Group();
  private root: THREE.Object3D | null = null;
  private wheels: WheelRef[] = [];
  private steeringWheel: THREE.Object3D | null = null;
  private paintMats: THREE.MeshStandardMaterial[] = [];
  private originalPaint = new Map<THREE.MeshStandardMaterial, { color: THREE.Color; roughness: number; metalness: number }>();
  private loader = new GLTFLoader();
  private roll = 0;
  private loadSeq = 0;
  private prevSpeed = 0;
  private bodyPitch = 0;
  private bodyRoll = 0;
  private headlights: THREE.SpotLight[] = [];

  private disposeObject(root: THREE.Object3D) {
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) {
        mesh.geometry?.dispose();
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) {
          if (!m) continue;
          const std = m as THREE.MeshStandardMaterial;
          std.map?.dispose();
          std.normalMap?.dispose();
          std.roughnessMap?.dispose();
          std.metalnessMap?.dispose();
          m.dispose();
        }
      }
    });
  }

  private disposeCar() {
    if (this.root) {
      this.group.remove(this.root);
      this.disposeObject(this.root);
      this.root = null;
    }
    this.wheels = [];
    this.steeringWheel = null;
    this.paintMats = [];
    this.originalPaint.clear();
    this.roll = 0;
    this.prevSpeed = 0;
    this.bodyPitch = 0;
    this.bodyRoll = 0;
  }

  /** Two headlight spotlights attached to the (persistent) group; re-added after each model load (load() clears the group). */
  private ensureHeadlights() {
    if (this.headlights.length === 0) {
      for (const sx of [-0.62, 0.62]) {
        const spot = new THREE.SpotLight(0xfff2cf, 0, 65, 0.46, 0.55, 1.1);
        spot.position.set(sx, 0.72, 1.9);
        spot.target.position.set(sx * 1.5, -0.3, 17);
        this.group.add(spot.target);
        this.headlights.push(spot);
      }
    }
    for (const spot of this.headlights) {
      this.group.add(spot);
    }
  }

  /** 0 = off, 1 = full beam (driven by night factor). */
  setHeadlights(v: number) {
    const intensity = v <= 0.01 ? 0 : 60 + THREE.MathUtils.clamp(v, 0, 1) * 80;
    for (const spot of this.headlights) spot.intensity = intensity;
  }

  async load(def: CarDef): Promise<void> {
    const seq = ++this.loadSeq;
    this.disposeCar();
    const url = `${import.meta.env.BASE_URL}${def.file}`;
    const gltf = await this.loader.loadAsync(url);
    if (seq !== this.loadSeq) return;
    const root = gltf.scene;
    this.root = root;
    this.group.clear();
    this.group.add(root);
    // Normalise the model to the road: GLB origins vary (the sedans sit with
    // their wheel centres at y=0, so the body sank ~0.35 m into the asphalt).
    // Put the lowest point on y=0 so the group position is the tyre contact.
    // Measure with the group at y=0: Box3 works in world space, and on a car
    // switch the group already sits at the car's road height.
    const savedY = this.group.position.y;
    this.group.position.y = 0;
    this.group.updateMatrixWorld(true);
    const bounds = new THREE.Box3().setFromObject(root);
    this.group.position.y = savedY;
    if (Number.isFinite(bounds.min.y)) root.position.y -= bounds.min.y;
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) {
        mesh.castShadow = true;
        mesh.receiveShadow = false;
      }
    });

    const names = ['Wheel_FL', 'Wheel_FR', 'Wheel_RL', 'Wheel_RR'];
    const signs = [1, -1, 1, -1];
    names.forEach((n, i) => {
      const node = root.getObjectByName(n);
      if (!node) return;
      node.rotation.order = 'YXZ';
      const box = new THREE.Box3().setFromObject(node);
      const size = box.getSize(new THREE.Vector3());
      const radius = Math.max(0.15, size.y / 2 || 0.34);
      this.wheels.push({ node, baseY: node.rotation.y, isFront: i < 2, sign: signs[i], radius });
    });
    this.steeringWheel = root.getObjectByName('Steering_Wheel') ?? null;

    const paintSet = new Set<THREE.MeshStandardMaterial>();
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const std = m as THREE.MeshStandardMaterial;
        if (std && std.name === def.paintMaterial) paintSet.add(std);
      }
    });
    this.paintMats = [...paintSet];
    for (const m of this.paintMats) {
      this.originalPaint.set(m, { color: m.color.clone(), roughness: m.roughness, metalness: m.metalness });
      this.brightenPaint(m, true);
    }
    this.ensureHeadlights();
    console.info(`[MapDrive] loaded ${def.name}`, {
      size: new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3()).toArray().map((v) => +v.toFixed(2)),
      wheels: this.wheels.length,
      paintMats: this.paintMats.length,
    });
  }

  private brightenPaint(m: THREE.MeshStandardMaterial, factory: boolean) {
    if (factory) {
      const c = m.color;
      c.r = Math.min(1, c.r * 2.1);
      c.g = Math.min(1, c.g * 2.0);
      c.b = Math.min(1, c.b * 1.8);
    }
    m.metalness = 0.18;
    m.roughness = 0.42;
    m.envMapIntensity = 0.35;
    const phys = m as THREE.MeshPhysicalMaterial;
    if ('clearcoat' in phys) phys.clearcoat = 0.35;
  }

  setPaint(hex: string | null) {
    for (const m of this.paintMats) {
      const orig = this.originalPaint.get(m);
      if (hex === null) {
        if (orig) {
          m.color.copy(orig.color);
          this.brightenPaint(m, true);
        }
      } else {
        m.color.set(hex);
        this.brightenPaint(m, false);
      }
    }
  }

  updateVisual(dt: number, speedMs: number, steer: number) {
    // Body dynamics: pitch under accel/braking, roll in corners (root-local,
    // on top of the group's heading/terrain pitch).
    if (this.root) {
      const accel = dt > 0 ? (speedMs - this.prevSpeed) / dt : 0;
      this.prevSpeed = speedMs;
      const pitchT = THREE.MathUtils.clamp(-accel * 0.0055, -0.055, 0.055);
      const rollT = THREE.MathUtils.clamp(
        steer * Math.min(Math.abs(speedMs) / 25, 1) * 0.05 * (speedMs < 0 ? -1 : 1),
        -0.06, 0.06,
      );
      const kp = Math.min(1, Math.max(dt, 0.001) * 7);
      this.bodyPitch += (pitchT - this.bodyPitch) * kp;
      this.bodyRoll += (rollT - this.bodyRoll) * kp;
      this.root.rotation.x = this.bodyPitch;
      this.root.rotation.z = this.bodyRoll;
    }
    if (this.wheels.length) {
      const avgRadius = this.wheels.reduce((a, w) => a + w.radius, 0) / this.wheels.length;
      this.roll += (speedMs * dt) / Math.max(0.1, avgRadius);
      for (const w of this.wheels) {
        w.node.rotation.set(w.sign * this.roll, w.baseY + (w.isFront ? steer * 0.42 : 0), 0);
      }
    }
    if (this.steeringWheel) {
      this.steeringWheel.rotation.z = THREE.MathUtils.clamp(-steer * 1.8, -2.2, 2.2);
    }
  }
}
