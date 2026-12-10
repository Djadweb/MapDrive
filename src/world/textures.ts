import * as THREE from 'three';

// Procedural canvas textures (grass / sidewalk / facades) + the CC0 asphalt
// photo texture. All colours are sRGB; wrap = RepeatWrapping everywhere.

function makeTexture(size: number, draw: (g: CanvasRenderingContext2D, s: number) => void): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const g = c.getContext('2d')!;
  draw(g, size);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function noiseSpeckle(g: CanvasRenderingContext2D, s: number, colors: string[], count: number, maxR: number) {
  for (let i = 0; i < count; i++) {
    g.fillStyle = colors[(Math.random() * colors.length) | 0];
    const r = 1 + Math.random() * maxR;
    g.beginPath();
    g.arc(Math.random() * s, Math.random() * s, r, 0, Math.PI * 2);
    g.fill();
  }
}

let grassTex: THREE.CanvasTexture | null = null;
export function getGrassTexture(): THREE.CanvasTexture {
  if (grassTex) return grassTex;
  grassTex = makeTexture(256, (g, s) => {
    g.fillStyle = '#687a4e';
    g.fillRect(0, 0, s, s);
    noiseSpeckle(g, s, ['#61744a', '#718355', '#677c4c', '#778c58'], 4200, 1.8);
    noiseSpeckle(g, s, ['#596e42', '#7f955f'], 900, 1.1);
  });
  return grassTex;
}

let sidewalkTex: THREE.CanvasTexture | null = null;
export function getSidewalkTexture(): THREE.CanvasTexture {
  if (sidewalkTex) return sidewalkTex;
  sidewalkTex = makeTexture(256, (g, s) => {
    g.fillStyle = '#9aa0a4';
    g.fillRect(0, 0, s, s);
    noiseSpeckle(g, s, ['#8b9196', '#a8adb2', '#93998f'], 1600, 2.4);
    g.strokeStyle = 'rgba(60,64,68,0.55)';
    g.lineWidth = 3;
    for (let i = 0; i <= 4; i++) {
      const p = (i * s) / 4;
      g.beginPath(); g.moveTo(p, 0); g.lineTo(p, s); g.stroke();
      g.beginPath(); g.moveTo(0, p); g.lineTo(s, p); g.stroke();
    }
  });
  return sidewalkTex;
}

let asphaltTex: THREE.CanvasTexture | null = null;
export function getAsphaltTexture(): THREE.CanvasTexture {
  if (asphaltTex) return asphaltTex;
  asphaltTex = makeTexture(256, () => {
    // replaced by the photo texture below once loaded
  });
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    const c = asphaltTex!.image as HTMLCanvasElement;
    const g = c.getContext('2d')!;
    g.filter = 'grayscale(0.85) brightness(0.82) contrast(1.06)';
    g.drawImage(img, 0, 0, 256, 256);
    g.filter = 'none';
    asphaltTex!.needsUpdate = true;
  };
  img.src = `${import.meta.env.BASE_URL}textures/asphalt-1k.jpg`;
  return asphaltTex;
}

export interface FacadeVariant {
  texture: THREE.CanvasTexture;
}

function facadeTexture(base: string, band: string, win: string, glassy: boolean): THREE.CanvasTexture {
  return makeTexture(256, (g, s) => {
    g.fillStyle = base;
    g.fillRect(0, 0, s, s);
    noiseSpeckle(g, s, [band], 500, 2);
    const cols = 4;
    const rows = 2;
    const cw = s / cols;
    const rh = s / rows;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const wx = x * cw + cw * 0.22;
        const wy = y * rh + rh * 0.2;
        const ww = cw * 0.56;
        const wh = rh * 0.58;
        g.fillStyle = win;
        g.fillRect(wx, wy, ww, wh);
        if (glassy) {
          g.fillStyle = 'rgba(255,255,255,0.20)';
          g.fillRect(wx, wy, ww, wh * 0.35);
        } else {
          g.fillStyle = 'rgba(255,255,255,0.08)';
          g.fillRect(wx, wy, ww, 3);
        }
        g.strokeStyle = 'rgba(30,30,34,0.6)';
        g.lineWidth = 2;
        g.strokeRect(wx, wy, ww, wh);
      }
    }
    // floor band shadow line
    g.fillStyle = 'rgba(0,0,0,0.14)';
    g.fillRect(0, rh - 3, s, 3);
    g.fillRect(0, s - 3, s, 3);
  });
}

let facades: FacadeVariant[] | null = null;
export function getFacadeTextures(): FacadeVariant[] {
  if (facades) return facades;
  facades = [
    { texture: facadeTexture('#b9a58e', '#a89474', '#2c3540', false) }, //rendered beige
    { texture: facadeTexture('#8f4f3d', '#7c4234', '#263038', false) }, // brick
    { texture: facadeTexture('#7e8894', '#6d7780', '#1d2c3a', true) }, // concrete/glass grey
    { texture: facadeTexture('#5f7484', '#50636f', '#182634', true) }, // blue glass
    // Algerian/Maghreb infill variants: warm render + white limewash
    { texture: facadeTexture('#c8a887', '#b08d63', '#31404d', false) }, // warm sand render
    { texture: facadeTexture('#d9d4c7', '#c2baa9', '#3a4653', false) }, // white-washed
  ];
  return facades;
}

export function hash01(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}
