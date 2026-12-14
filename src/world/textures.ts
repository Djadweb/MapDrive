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
    { texture: facadeTexture('#b9a58e', '#a89474', '#4a5c6c', false) }, //rendered beige
    { texture: facadeTexture('#8f4f3d', '#7c4234', '#44535e', false) }, // brick
    { texture: facadeTexture('#7e8894', '#6d7780', '#3d5568', true) }, // concrete/glass grey
    { texture: facadeTexture('#5f7484', '#50636f', '#365066', true) }, // blue glass
    // Algerian/Maghreb infill variants: warm render + white limewash
    { texture: facadeTexture('#c8a887', '#b08d63', '#55687a', false) }, // warm sand render
    { texture: facadeTexture('#d9d4c7', '#c2baa9', '#5b6673', false) }, // white-washed
  ];
  return facades;
}

let lotTex: THREE.CanvasTexture | null = null;
export function getLotTexture(): THREE.CanvasTexture {
  if (lotTex) return lotTex;
  lotTex = makeTexture(256, (g, s) => {
    g.fillStyle = '#a3a09a';
    g.fillRect(0, 0, s, s);
    noiseSpeckle(g, s, ['#9a978f', '#adaaa2', '#918e86', '#a6a39a'], 2400, 2.0);
    // paving joints, 1 m apart at the 4 m UV repeat
    g.strokeStyle = 'rgba(58,56,52,0.35)';
    g.lineWidth = 1.5;
    for (let i = 0; i <= 8; i++) {
      const p = (i * s) / 8;
      g.beginPath(); g.moveTo(p, 0); g.lineTo(p, s); g.stroke();
      g.beginPath(); g.moveTo(0, p); g.lineTo(s, p); g.stroke();
    }
  });
  return lotTex;
}

let waterTex: THREE.CanvasTexture | null = null;
export function getWaterTexture(): THREE.CanvasTexture {
  if (waterTex) return waterTex;
  waterTex = makeTexture(256, (g, s) => {
    g.fillStyle = '#2f5f6e';
    g.fillRect(0, 0, s, s);
    for (let i = 0; i < 260; i++) {
      const y = Math.random() * s;
      const w = 10 + Math.random() * 42;
      g.strokeStyle = `rgba(${170 + Math.random() * 50},${210 + Math.random() * 30},${225},${0.05 + Math.random() * 0.12})`;
      g.lineWidth = 0.8 + Math.random() * 1.6;
      g.beginPath();
      g.moveTo(Math.random() * s, y);
      g.bezierCurveTo(s * 0.3, y + 2, s * 0.7, y - 2, Math.random() * s + w, y);
      g.stroke();
    }
  });
  return waterTex;
}

let gravelTex: THREE.CanvasTexture | null = null;
export function getGravelTexture(): THREE.CanvasTexture {
  if (gravelTex) return gravelTex;
  gravelTex = makeTexture(256, (g, s) => {
    g.fillStyle = '#7b7468';
    g.fillRect(0, 0, s, s);
    noiseSpeckle(g, s, ['#6b655b', '#8a8377', '#5f5a52', '#948d80'], 3600, 1.8);
  });
  return gravelTex;
}

let sandTex: THREE.CanvasTexture | null = null;
export function getSandTexture(): THREE.CanvasTexture {
  if (sandTex) return sandTex;
  sandTex = makeTexture(256, (g, s) => {
    g.fillStyle = '#c6b79a';
    g.fillRect(0, 0, s, s);
    noiseSpeckle(g, s, ['#bdae91', '#d0c1a4', '#b3a488'], 2400, 1.6);
  });
  return sandTex;
}

let storefrontTex: THREE.CanvasTexture | null = null;
export function getStorefrontTexture(): THREE.CanvasTexture {
  if (storefrontTex) return storefrontTex;
  storefrontTex = makeTexture(256, (g, s) => {
    g.fillStyle = '#20262c';
    g.fillRect(0, 0, s, s);
    // 2 wide shop bays per tile (3 m of wall each): large glass, slim mullions,
    // a muted fascia and a hint of interior light.
    const bays = 2;
    const bw = s / bays;
    for (let b = 0; b < bays; b++) {
      const x = b * bw;
      g.fillStyle = '#12181d';
      g.fillRect(x + 5, 22, bw - 10, s - 30);
      const grd = g.createLinearGradient(x, 22, x + bw, s - 8);
      grd.addColorStop(0, 'rgba(150,180,200,0.35)');
      grd.addColorStop(0.45, 'rgba(70,95,110,0.30)');
      grd.addColorStop(1, 'rgba(30,45,55,0.45)');
      g.fillStyle = grd;
      g.fillRect(x + 9, 26, bw - 18, s - 42);
      // interior warm glow and a few silhouettes
      g.fillStyle = 'rgba(255,214,160,0.16)';
      g.fillRect(x + 12, s * 0.42, bw - 24, s * 0.34);
      g.fillStyle = 'rgba(20,22,25,0.55)';
      for (let k = 0; k < 3; k++) {
        g.fillRect(x + 18 + k * (bw - 36) / 2.4, s * 0.55, 6, s * 0.22);
      }
      g.strokeStyle = '#0c1013';
      g.lineWidth = 3;
      g.strokeRect(x + 5, 22, bw - 10, s - 30);
      // fascia: near-black sign band with a small muted accent
      g.fillStyle = '#1a1e22';
      g.fillRect(x + 2, 3, bw - 4, 16);
      g.fillStyle = ['#6e6a62', '#5d6a74', '#6b625c'][b % 3];
      g.fillRect(x + 12, 8, bw * 0.42, 6);
    }
  });
  return storefrontTex;
}

let storefrontGlow: THREE.CanvasTexture | null = null;
export function getStorefrontGlowTexture(): THREE.CanvasTexture {
  if (storefrontGlow) return storefrontGlow;
  storefrontGlow = makeTexture(256, (g, s) => {
    g.fillStyle = '#000';
    g.fillRect(0, 0, s, s);
    const bays = 4;
    const bw = s / bays;
    for (let b = 0; b < bays; b++) {
      const x = b * bw;
      const warm = b % 2 === 0;
      g.fillStyle = warm ? 'rgba(255,214,150,0.95)' : 'rgba(210,230,255,0.85)';
      g.fillRect(x + 10, 34, bw - 20, s - 52);
      g.fillStyle = 'rgba(255,255,255,0.55)';
      g.fillRect(x + 16, 40, bw - 34, 10);
    }
  });
  return storefrontGlow;
}

let facadeGlow: THREE.CanvasTexture | null = null;
export function getFacadeGlowTexture(): THREE.CanvasTexture {
  if (facadeGlow) return facadeGlow;
  facadeGlow = makeTexture(256, (g, s) => {
    g.fillStyle = '#000';
    g.fillRect(0, 0, s, s);
    const cols = 4, rows = 2;
    const cw = s / cols, rh = s / rows;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        if (Math.random() > 0.62) continue;
        const wx = x * cw + cw * 0.22;
        const wy = y * rh + rh * 0.2;
        const warm = Math.random() < 0.75;
        g.fillStyle = warm ? `rgba(255,${196 + Math.random() * 40},${120 + Math.random() * 60},0.9)` : 'rgba(200,225,255,0.75)';
        g.fillRect(wx, wy, cw * 0.56, rh * 0.58);
      }
    }
  });
  return facadeGlow;
}

let skyTex: THREE.CanvasTexture | null = null;
export function getSkyTexture(): THREE.CanvasTexture {
  if (skyTex) return skyTex;
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 512;
  const g = c.getContext('2d')!;
  // v=0 top of the sphere -> deep blue; horizon pale and slightly warm.
  const grad = g.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0, '#1f4f8f');
  grad.addColorStop(0.4, '#4a86c4');
  grad.addColorStop(0.6, '#9dc0dd');
  grad.addColorStop(0.72, '#cfdfe9');
  grad.addColorStop(1, '#b9c9d2');
  g.fillStyle = grad;
  g.fillRect(0, 0, 1024, 512);
  // Soft cumulus: a band of overlapping puffs around the upper sky.
  const puff = (x: number, y: number, r: number, alpha: number) => {
    const rg = g.createRadialGradient(x, y, 0, x, y, r);
    rg.addColorStop(0, `rgba(255,255,255,${alpha})`);
    rg.addColorStop(0.55, `rgba(252,250,246,${alpha * 0.75})`);
    rg.addColorStop(1, 'rgba(250,250,250,0)');
    g.fillStyle = rg;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  };
  for (let i = 0; i < 26; i++) {
    const cx = Math.random() * 1024;
    const cy = 90 + Math.random() * 190;
    const s = 70 + Math.random() * 90;
    const count = 3 + Math.floor(Math.random() * 5);
    for (let k = 0; k < count; k++) {
      puff(cx + (Math.random() - 0.5) * s * 1.6, cy + (Math.random() - 0.5) * s * 0.5, s * (0.5 + Math.random() * 0.6), 0.05 + Math.random() * 0.07);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 4;
  skyTex = tex;
  return tex;
}

let glowTex: THREE.CanvasTexture | null = null;
export function getGlowTexture(): THREE.CanvasTexture {
  if (glowTex) return glowTex;
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const rg = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  rg.addColorStop(0, 'rgba(255,226,170,1)');
  rg.addColorStop(0.35, 'rgba(255,206,140,0.55)');
  rg.addColorStop(0.7, 'rgba(255,190,120,0.14)');
  rg.addColorStop(1, 'rgba(255,180,110,0)');
  g.fillStyle = rg;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  glowTex = tex;
  return tex;
}

export { hash01 } from './hash';
