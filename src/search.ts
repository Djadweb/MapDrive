export interface Place {
  name: string;
  sub: string;
  lng: number;
  lat: number;
}

interface PhotonFeature {
  geometry: { coordinates: [number, number] };
  properties: Record<string, string | number | undefined>;
}

async function photonSearch(q: string, signal: AbortSignal): Promise<Place[]> {
  const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lang=en&limit=6`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Photon HTTP ${res.status}`);
  const data = (await res.json()) as { features: PhotonFeature[] };
  return data.features.map((f) => {
    const p = f.properties;
    const name = String(p.name ?? p.street ?? 'Place');
    const parts = [p.city ?? p.district, p.state, p.country].filter(Boolean) as string[];
    const sub = parts.length ? parts.join(', ') : String(p.type ?? '');
    return { name, sub, lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] };
  });
}

async function nominatimSearch(q: string, signal: AbortSignal): Promise<Place[]> {
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&accept-language=en&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
  const data = (await res.json()) as Array<{ display_name: string; lon: string; lat: string }>;
  return data.map((d) => {
    const parts = d.display_name.split(', ');
    return {
      name: parts[0] ?? d.display_name,
      sub: parts.slice(1).join(', '),
      lng: parseFloat(d.lon),
      lat: parseFloat(d.lat),
    };
  });
}

export async function searchPlaces(query: string, signal: AbortSignal): Promise<Place[]> {
  try {
    return await photonSearch(query, signal);
  } catch {
    return nominatimSearch(query, signal);
  }
}
