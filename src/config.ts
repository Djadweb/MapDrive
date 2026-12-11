import type { HandlingProfile } from './vehicle/physics';

/**
 * Per-car handling (07 §4.1, Route A). The multipliers vs the Executive
 * Sedan (1.00) are the contract; absolutes derive as 55 m/s × top-speed
 * multiplier. `offRoadCapSpecMps` is the 07 nominal off-road target;
 * `handling.offRoadCapMps` is the tuned cap target actually fed to
 * physics (surfaceCap decays from top speed, so the measured median
 * sits above the target — tuning per QA handoff 30, evidence in
 * handoff 31). Garage plain words come from the 07 table text only.
 */
export interface CarDef {
  id: string;
  name: string;
  desc: string;
  file: string;
  preview: string;
  paintMaterial: string;
  paintLabel: string;
  credit: string;
  topSpeedMult: number;
  accelMult: number;
  brakeMult: number;
  /** 07 steering-feel wording, shown in the garage as the Grip line. */
  steeringFeel: string;
  /** Plain accel wording for the garage, from the 07 character text. */
  accelWord: string;
  offRoadCapSpecMps: number;
  /** Completed trips needed to unlock (0 = always available). */
  unlockTrips: number;
  handling: HandlingProfile;
}

function handlingProfile(
  topSpeedMult: number,
  accelMult: number,
  brakeMult: number,
  steerRatePerSec: number,
  yawDegPerSec: number,
  speedSens: number,
  offRoadCapMps: number,
): HandlingProfile {
  return {
    topSpeedMps: 55 * topSpeedMult,
    accelMult,
    brakeMult,
    steerRatePerSec,
    yawDegPerSec,
    speedSens,
    offRoadCapMps,
  };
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
    topSpeedMult: 1.0,
    accelMult: 1.0,
    brakeMult: 1.0,
    steeringFeel: 'Calm, forgiving at speed',
    accelWord: 'Gentle and comfortable',
    offRoadCapSpecMps: 10.0,
    unlockTrips: 0,
    handling: handlingProfile(1.0, 1.0, 1.0, 7, 105, 0.5, 9.7),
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
    topSpeedMult: 1.1,
    accelMult: 1.15,
    brakeMult: 1.1,
    steeringFeel: 'Quicker turn-in, mild speed sensitivity',
    accelWord: 'Quicker off the line',
    offRoadCapSpecMps: 8.5,
    unlockTrips: 3,
    handling: handlingProfile(1.1, 1.15, 1.1, 8.5, 120, 0.6, 8.15),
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
    topSpeedMult: 1.24,
    accelMult: 1.35,
    brakeMult: 1.15,
    steeringFeel: 'Sharpest yaw, noticeable speed sensitivity',
    accelWord: 'Fastest off the line',
    offRoadCapSpecMps: 6.5,
    unlockTrips: 10,
    handling: handlingProfile(1.24, 1.35, 1.15, 10, 140, 0.7, 6.1),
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
