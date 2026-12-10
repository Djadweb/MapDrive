export interface CarDef {
  id: string;
  name: string;
  desc: string;
  file: string;
  preview: string;
  paintMaterial: string;
  paintLabel: string;
  credit: string;
}

export const CARS: CarDef[] = [
  {
    id: 'executive-sedan',
    name: 'Executive Sedan',
    desc: 'Deep blue luxury saloon, wood-trimmed dash.',
    file: 'models/executive-sedan.glb',
    preview: 'car-previews/executive-sedan.png',
    paintMaterial: 'Paint_Blue',
    paintLabel: 'Blue',
    credit: '"Executive Sedan" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0',
  },
  {
    id: 'sport-sedan',
    name: 'Sport Sedan',
    desc: 'Low grey fast saloon, red sport seats.',
    file: 'models/sport-sedan.glb',
    preview: 'car-previews/sport-sedan.png',
    paintMaterial: 'Paint_Grey',
    paintLabel: 'Grey',
    credit: '"Sport Sedan" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0',
  },
  {
    id: 'mid-engine-supercar',
    name: 'Mid-Engine Supercar',
    desc: 'Yellow winged supercar, engine under glass.',
    file: 'models/mid-engine-supercar.glb',
    preview: 'car-previews/mid-engine-supercar.png',
    paintMaterial: 'Paint_Yellow',
    paintLabel: 'Yellow',
    credit: '"Mid-Engine Supercar" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0',
  },
];

export interface PaintColor {
  name: string;
  hex: string | null; // null = original factory paint
}

export const PAINT_COLORS: PaintColor[] = [
  { name: 'Original', hex: null },
  { name: 'Red', hex: '#b91c1c' },
  { name: 'Blue', hex: '#1d4ed8' },
  { name: 'Teal', hex: '#0f766e' },
  { name: 'Black', hex: '#111827' },
  { name: 'White', hex: '#f1f5f4' },
  { name: 'Yellow', hex: '#eab308' },
  { name: 'Orange', hex: '#ea580c' },
  { name: 'Purple', hex: '#7c3aed' },
  { name: 'Pink', hex: '#db2777' },
  { name: 'Silver', hex: '#9aa5b1' },
];

export interface PresetCity {
  name: string;
  lng: number;
  lat: number;
  zoom: number;
}

export const PRESET_CITIES: PresetCity[] = [
  { name: '🇫🇷 Paris', lng: 2.3522, lat: 48.8566, zoom: 16.5 },
  { name: '🇩🇿 Algiers', lng: 3.0588, lat: 36.7538, zoom: 15.5 },
  { name: '🇯🇵 Tokyo', lng: 139.6503, lat: 35.6762, zoom: 15.5 },
  { name: '🇺🇸 New York', lng: -74.006, lat: 40.7128, zoom: 15.5 },
  { name: '🇦🇪 Dubai', lng: 55.2708, lat: 25.2048, zoom: 15 },
  { name: '🇬🇧 London', lng: -0.1278, lat: 51.5074, zoom: 15.5 },
  { name: '🇦🇺 Sydney', lng: 151.2093, lat: -33.8688, zoom: 15 },
  { name: '🇮🇹 Rome', lng: 12.4964, lat: 41.9028, zoom: 15.5 },
  { name: '🇧🇷 Rio', lng: -43.2096, lat: -22.9035, zoom: 15 },
];

/**
 * World render mode: GAME = procedural Three.js city built from OSM data
 * (free, always available); PHOTO = streamed Google Photorealistic 3D Tiles
 * visuals over the same OSM physics/roads (needs a Google Maps API key).
 */
export type RenderMode = 'game' | 'photo';

/**
 * Google Maps Platform API key for Photorealistic 3D Tiles.
 * Resolution order: transient ?googleKey= URL param (not persisted), then the
 * VITE_GOOGLE_MAPS_API_KEY build-time env var (see .env.example — put the real
 * key in .env.local, domain-restricted, never commit it). Returns '' if unset.
 */
export function resolveGoogleMapsApiKey(params: URLSearchParams): string {
  const q = params.get('googleKey')?.trim();
  if (q) return q;
  const env = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined)?.trim();
  return env ?? '';
}

export const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';

export const DEFAULT_POSITION = { lng: 2.3522, lat: 48.8566, zoom: 17 }; // Paris
