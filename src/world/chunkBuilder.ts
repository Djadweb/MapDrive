// Main-thread mesh factory (08 section 3.1): wraps worker geometry arrays
// into BufferGeometry/Mesh/InstancedMesh with the shared materials. All
// geometry maths lives in chunkGeometry.ts (worker); no assembly here.

import * as THREE from 'three';
import {
  getAsphaltTexture,
  getFacadeGlowTexture,
  getFacadeTextures,
  getGrassTexture,
  getGravelTexture,
  getLotTexture,
  getSandTexture,
  getSidewalkTexture,
  getStorefrontGlowTexture,
  getStorefrontTexture,
  getWaterTexture,
  getGlowTexture,
} from './textures';
import { makeInstancedGeometry, type ChunkGeometry, type GeoArrays } from './chunkGeometry';
import type { BuildCellResult } from './chunkBuildWorker';
import type { SurfaceKind } from '../map-data/osm';

export { generateInfillBuildings, type InfillBuilding } from './infill';
export { hash01 } from './textures';

// ---------------------------------------------------------------- materials (shared)
let sharedMats: {
  road: THREE.MeshStandardMaterial;
  marking: THREE.MeshStandardMaterial;
  sidewalk: THREE.MeshStandardMaterial;
  curb: THREE.MeshStandardMaterial;
  grass: THREE.MeshStandardMaterial;
  roof: THREE.MeshStandardMaterial;
  facades: THREE.MeshStandardMaterial[];
  storefront: THREE.MeshStandardMaterial;
  lot: THREE.MeshStandardMaterial;
  lotGround: THREE.MeshStandardMaterial;
  surfaces: Record<SurfaceKind, THREE.MeshStandardMaterial>;
  trunk: THREE.MeshStandardMaterial;
  canopy: THREE.MeshStandardMaterial;
  lampMetal: THREE.MeshStandardMaterial;
  signalBox: THREE.MeshStandardMaterial;
  carBody: THREE.MeshStandardMaterial;
  carGlass: THREE.MeshStandardMaterial;
  carWheel: THREE.MeshStandardMaterial;
  lampGlow: THREE.MeshBasicMaterial;
  lampPool: THREE.MeshBasicMaterial;
} | null = null;

/** 0 = day, 1 = night: lights up shop windows and apartment windows. */
export let worldNight = 0;

export function setWorldNight(night: number) {
  worldNight = Math.max(0, Math.min(1, night));
  if (!sharedMats) return;
  for (const f of sharedMats.facades) f.emissiveIntensity = worldNight * 0.95;
  sharedMats.storefront.emissiveIntensity = 0.15 + worldNight * 1.5;
  sharedMats.lampGlow.opacity = worldNight * 0.85;
  sharedMats.lampPool.opacity = worldNight * 0.55;
}

function materials() {
  if (sharedMats) return sharedMats;
  const road = new THREE.MeshStandardMaterial({
    map: getAsphaltTexture(),
    roughness: 0.9,
    metalness: 0.02,
    color: 0xdadada,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const marking = new THREE.MeshStandardMaterial({
    color: 0xe8e6dc,
    roughness: 0.65,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
  });
  const sidewalk = new THREE.MeshStandardMaterial({
    map: getSidewalkTexture(),
    roughness: 0.93,
    color: 0xd7d4cc,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const curb = new THREE.MeshStandardMaterial({ color: 0xb9bcbd, roughness: 0.9 });
  const grass = new THREE.MeshStandardMaterial({ map: getGrassTexture(), roughness: 1, color: 0xc2c7ae });
  const roof = new THREE.MeshStandardMaterial({ color: 0x6b6460, roughness: 0.95 });
  const glow = getFacadeGlowTexture();
  const facades = getFacadeTextures().map(
    (f) => new THREE.MeshStandardMaterial({
      map: f.texture,
      roughness: 0.86,
      vertexColors: true,
      emissiveMap: glow,
      emissive: new THREE.Color(0xffc98a),
      emissiveIntensity: 0,
    }),
  );
  const storefront = new THREE.MeshStandardMaterial({
    map: getStorefrontTexture(),
    roughness: 0.35,
    metalness: 0.15,
    vertexColors: true,
    emissiveMap: getStorefrontGlowTexture(),
    emissive: new THREE.Color(0xffd7a0),
    emissiveIntensity: 0.15,
  });
  const lot = new THREE.MeshStandardMaterial({
    map: getLotTexture(),
    roughness: 0.94,
    vertexColors: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const lotGround = new THREE.MeshStandardMaterial({
    map: getLotTexture(),
    roughness: 0.94,
    side: THREE.DoubleSide,
  });
  const surf = (map: THREE.Texture, opts: Partial<THREE.MeshStandardMaterialParameters> = {}) =>
    new THREE.MeshStandardMaterial({ map, roughness: 1, vertexColors: true, side: THREE.DoubleSide, ...opts });
  const surfaces: Record<SurfaceKind, THREE.MeshStandardMaterial> = {
    grass: surf(getGrassTexture(), { color: 0xc3cdb0 }),
    park: surf(getGrassTexture(), { color: 0xb6c6a2 }),
    wood: surf(getGrassTexture(), { color: 0x9aab88 }),
    farmland: surf(getGrassTexture(), { color: 0xcfc09a }),
    pavement: surf(getSidewalkTexture(), { color: 0xcac7bf }),
    parking: surf(getGravelTexture(), { color: 0xb5b0a6 }),
    railway: surf(getGravelTexture(), { color: 0xa8a29a }),
    sand: surf(getSandTexture()),
    rock: surf(getGravelTexture(), { color: 0x9b968f }),
    water: surf(getWaterTexture(), { roughness: 0.18, metalness: 0.1, color: 0x9fc3cc }),
  };
  const trunk = new THREE.MeshStandardMaterial({ color: 0x5d4630, roughness: 1 });
  const canopy = new THREE.MeshStandardMaterial({ color: 0x6f8f57, roughness: 0.95, flatShading: true });
  const lampMetal = new THREE.MeshStandardMaterial({ color: 0x3c4147, roughness: 0.6, metalness: 0.6 });
  const signalBox = new THREE.MeshStandardMaterial({ color: 0x14161a, roughness: 0.7 });
  const carBody = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.45, metalness: 0.35 });
  const carGlass = new THREE.MeshStandardMaterial({ color: 0x1a2229, roughness: 0.25, metalness: 0.4 });
  const carWheel = new THREE.MeshStandardMaterial({ color: 0x14161a, roughness: 0.9 });
  const lampGlow = new THREE.MeshBasicMaterial({
    color: 0xffdca8,
    map: getGlowTexture(),
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
  const lampPool = new THREE.MeshBasicMaterial({
    color: 0xffcf96,
    map: getGlowTexture(),
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
    side: THREE.DoubleSide,
  });
  sharedMats = {
    road, marking, sidewalk, curb, grass, roof, facades, storefront, lot, lotGround, surfaces,
    trunk, canopy, lampMetal, signalBox, carBody, carGlass, carWheel, lampGlow, lampPool,
  };
  return sharedMats;
}

/** Facade variant count the worker must target (= shared material count). */
export function facadeVariantCount(): number {
  return materials().facades.length;
}

function geometryFromArrays(a: GeoArrays): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(a.pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(a.norm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(a.uv, 2));
  if (a.col) geo.setAttribute('color', new THREE.BufferAttribute(a.col, 3));
  geo.setIndex(new THREE.BufferAttribute(a.idx, 1));
  return geo;
}

/** Wrap one worker result into a scene group (shared materials, no disposal of materials). */
export function buildChunkFromGeometry(geometry: ChunkGeometry): THREE.Group {
  const mats = materials();
  const group = new THREE.Group();

  const groundMesh = new THREE.Mesh(
    geometryFromArrays(geometry.ground),
    geometry.ground.paved ? mats.lotGround : mats.grass,
  );
  groundMesh.position.set(geometry.ground.centreX, 0, geometry.ground.centreZ);
  groundMesh.receiveShadow = true;
  group.add(groundMesh);

  const bucketMats: Record<string, { mat: THREE.Material; receive: boolean }> = {
    road: { mat: mats.road, receive: true },
    marking: { mat: mats.marking, receive: false },
    walk: { mat: mats.sidewalk, receive: true },
    curb: { mat: mats.curb, receive: true },
    roof: { mat: mats.roof, receive: true },
    lot: { mat: mats.lot, receive: true },
    storefront: { mat: mats.storefront, receive: true },
  };
  for (const b of geometry.buckets) {
    const cfg = bucketMats[b.name];
    if (!cfg) continue;
    const mesh = new THREE.Mesh(geometryFromArrays(b.arrays), cfg.mat);
    mesh.receiveShadow = cfg.receive;
    mesh.castShadow = b.name === 'storefront';
    mesh.userData.bucket = b.name; // lets the car sit on the drawn road surface
    if (b.arrays.rid) mesh.userData.roadIds = b.arrays.rid; // CPU-side road id per vertex
    group.add(mesh);
  }

  for (const s of geometry.surfaces) {
    const mat = mats.surfaces[s.kind] ?? mats.surfaces.grass;
    const mesh = new THREE.Mesh(geometryFromArrays(s.arrays), mat);
    mesh.receiveShadow = true;
    mesh.userData.bucket = 'surface';
    group.add(mesh);
  }

  for (const f of geometry.facades) {
    const mat = mats.facades[f.variant % mats.facades.length];
    const mesh = new THREE.Mesh(geometryFromArrays(f.arrays), mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  if (geometry.roofProps) {
    const mesh = new THREE.Mesh(geometryFromArrays(geometry.roofProps), mats.roof);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  for (const inst of geometry.instanced) {
    const applyMatrices = (mesh: THREE.InstancedMesh) => {
      const m = new THREE.Matrix4();
      const c = new THREE.Color();
      for (let i = 0; i < inst.count; i++) {
        m.fromArray(inst.matrices, i * 16);
        mesh.setMatrixAt(i, m);
        if (inst.colors) {
          c.setRGB(inst.colors[i * 3], inst.colors[i * 3 + 1], inst.colors[i * 3 + 2]);
          mesh.setColorAt(i, c);
        }
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    };
    if (inst.kind === 'tree') {
      const trunkMesh = new THREE.InstancedMesh(makeInstancedGeometry('tree-trunk'), mats.trunk, inst.count);
      const canopyMesh = new THREE.InstancedMesh(makeInstancedGeometry('tree-canopy'), mats.canopy, inst.count);
      canopyMesh.castShadow = true;
      trunkMesh.castShadow = true;
      applyMatrices(trunkMesh);
      applyMatrices(canopyMesh);
      group.add(trunkMesh, canopyMesh);
    } else if (inst.kind === 'lamp') {
      const mesh = new THREE.InstancedMesh(makeInstancedGeometry('lamp'), mats.lampMetal, inst.count);
      mesh.castShadow = true;
      applyMatrices(mesh);
      const glow = new THREE.InstancedMesh(makeInstancedGeometry('lamp-glow'), mats.lampGlow, inst.count);
      const pool = new THREE.InstancedMesh(makeInstancedGeometry('lamp-pool'), mats.lampPool, inst.count);
      glow.frustumCulled = false;
      pool.frustumCulled = false;
      glow.renderOrder = 5;
      pool.renderOrder = 4;
      applyMatrices(glow);
      applyMatrices(pool);
      group.add(mesh, glow, pool);
    } else if (inst.kind === 'parked') {
      const body = new THREE.InstancedMesh(makeInstancedGeometry('car-body'), mats.carBody, inst.count);
      const glass = new THREE.InstancedMesh(makeInstancedGeometry('car-glass'), mats.carGlass, inst.count);
      const wheels = new THREE.InstancedMesh(makeInstancedGeometry('car-wheels'), mats.carWheel, inst.count);
      body.castShadow = true;
      body.receiveShadow = true;
      applyMatrices(body);
      applyMatrices(glass);
      applyMatrices(wheels);
      group.add(body, glass, wheels);
    } else {
      const mesh = new THREE.InstancedMesh(makeInstancedGeometry('signal'), mats.signalBox, inst.count);
      applyMatrices(mesh);
      group.add(mesh);
    }
  }

  return group;
}

/** Convenience: build directly from a worker result envelope. */
export function buildChunkFromResult(result: BuildCellResult): THREE.Group {
  return buildChunkFromGeometry(result.geometry);
}

