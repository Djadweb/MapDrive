// Main-thread mesh factory (08 section 3.1): wraps worker geometry arrays
// into BufferGeometry/Mesh/InstancedMesh with the shared materials. All
// geometry maths lives in chunkGeometry.ts (worker); no assembly here.

import * as THREE from 'three';
import { getAsphaltTexture, getFacadeTextures, getGrassTexture, getSidewalkTexture } from './textures';
import { makeInstancedGeometry, type ChunkGeometry, type GeoArrays } from './chunkGeometry';
import type { BuildCellResult } from './chunkBuildWorker';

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
  trunk: THREE.MeshStandardMaterial;
  canopy: THREE.MeshStandardMaterial;
  lampMetal: THREE.MeshStandardMaterial;
  signalBox: THREE.MeshStandardMaterial;
} | null = null;

function materials() {
  if (sharedMats) return sharedMats;
  const road = new THREE.MeshStandardMaterial({
    map: getAsphaltTexture(),
    roughness: 0.96,
    metalness: 0,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const marking = new THREE.MeshStandardMaterial({
    color: 0xe9e9e2,
    roughness: 0.7,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
  });
  const sidewalk = new THREE.MeshStandardMaterial({
    map: getSidewalkTexture(),
    roughness: 0.95,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const curb = new THREE.MeshStandardMaterial({ color: 0xb7bbbe, roughness: 0.9 });
  const grass = new THREE.MeshStandardMaterial({ map: getGrassTexture(), roughness: 1 });
  const roof = new THREE.MeshStandardMaterial({ color: 0x5a5350, roughness: 0.95 });
  const facades = getFacadeTextures().map(
    (f) => new THREE.MeshStandardMaterial({ map: f.texture, roughness: 0.9, vertexColors: true }),
  );
  const trunk = new THREE.MeshStandardMaterial({ color: 0x5d4630, roughness: 1 });
  const canopy = new THREE.MeshStandardMaterial({ color: 0x4a6b32, roughness: 1, flatShading: true });
  const lampMetal = new THREE.MeshStandardMaterial({ color: 0x3c4147, roughness: 0.6, metalness: 0.6 });
  const signalBox = new THREE.MeshStandardMaterial({ color: 0x14161a, roughness: 0.7 });
  sharedMats = { road, marking, sidewalk, curb, grass, roof, facades, trunk, canopy, lampMetal, signalBox };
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

  const groundMesh = new THREE.Mesh(geometryFromArrays(geometry.ground), mats.grass);
  groundMesh.position.set(geometry.ground.centreX, 0, geometry.ground.centreZ);
  groundMesh.receiveShadow = true;
  group.add(groundMesh);

  const bucketMats: Record<string, { mat: THREE.Material; receive: boolean }> = {
    road: { mat: mats.road, receive: true },
    marking: { mat: mats.marking, receive: false },
    walk: { mat: mats.sidewalk, receive: true },
    curb: { mat: mats.curb, receive: true },
    roof: { mat: mats.roof, receive: true },
  };
  for (const b of geometry.buckets) {
    const cfg = bucketMats[b.name];
    const mesh = new THREE.Mesh(geometryFromArrays(b.arrays), cfg.mat);
    mesh.receiveShadow = cfg.receive;
    mesh.userData.bucket = b.name; // lets the car sit on the drawn road surface
    if (b.arrays.rid) mesh.userData.roadIds = b.arrays.rid; // CPU-side road id per vertex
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
      for (let i = 0; i < inst.count; i++) {
        m.fromArray(inst.matrices, i * 16);
        mesh.setMatrixAt(i, m);
      }
      mesh.instanceMatrix.needsUpdate = true;
    };
    if (inst.kind === 'tree') {
      const trunkMesh = new THREE.InstancedMesh(makeInstancedGeometry('tree-trunk'), mats.trunk, inst.count);
      const canopyMesh = new THREE.InstancedMesh(makeInstancedGeometry('tree-canopy'), mats.canopy, inst.count);
      canopyMesh.castShadow = true;
      applyMatrices(trunkMesh);
      applyMatrices(canopyMesh);
      group.add(trunkMesh, canopyMesh);
    } else if (inst.kind === 'lamp') {
      const mesh = new THREE.InstancedMesh(makeInstancedGeometry('lamp'), mats.lampMetal, inst.count);
      applyMatrices(mesh);
      group.add(mesh);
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
