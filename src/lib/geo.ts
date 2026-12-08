/**
 * Location helpers for venue listings.
 *
 * Coordinates are stored on each venue (real values for the seeded listings), and
 * two things are derived from them:
 *
 * - `haversineKm` / `distanceKm` power the "near me" sorting in `/api/venues` and
 *   the distance shown on cards.
 * - `geocodeVenueAddress` fills coordinates for new listings through Nominatim
 *   (OpenStreetMap). It is best-effort: when the geocoder is unreachable or
 *   disabled the listing falls back to its city centre instead of failing.
 *
 * No API key is needed. OpenStreetMap's public geocoder asks for a descriptive
 * User-Agent and light use, so results are cached in the venue row, not re-asked
 * on every render.
 */
export type Coordinates = { latitude: number; longitude: number };

export type GeoEnv = Record<string, string | undefined>;

/** Approximate centres, used when a listing cannot be geocoded. */
export const CITY_CENTRES: Record<string, Coordinates> = {
  bengaluru: { latitude: 12.9716, longitude: 77.5946 },
  bangalore: { latitude: 12.9716, longitude: 77.5946 },
  mumbai: { latitude: 19.076, longitude: 72.8777 },
  pune: { latitude: 18.5204, longitude: 73.8567 },
  hyderabad: { latitude: 17.385, longitude: 78.4867 },
  secunderabad: { latitude: 17.4399, longitude: 78.4983 },
  chennai: { latitude: 13.0827, longitude: 80.2707 },
  udaipur: { latitude: 24.5854, longitude: 73.7125 },
  delhi: { latitude: 28.6139, longitude: 77.209 },
  "new delhi": { latitude: 28.6139, longitude: 77.209 },
  jaipur: { latitude: 26.9124, longitude: 75.7873 },
  kolkata: { latitude: 22.5726, longitude: 88.3639 },
};

export function isValidCoordinates(value: Partial<Coordinates> | null | undefined): boolean {
  if (!value) return false;
  const { latitude, longitude } = value;
  return (
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

export function cityCentre(city: string): Coordinates | null {
  const key = city.trim().toLowerCase();
  return CITY_CENTRES[key] ?? null;
}

/** Great-circle distance in kilometres. */
export function haversineKm(from: Coordinates, to: Coordinates): number {
  const earthRadiusKm = 6371;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRadians(to.latitude - from.latitude);
  const dLon = toRadians(to.longitude - from.longitude);
  const lat1 = toRadians(from.latitude);
  const lat2 = toRadians(to.latitude);

  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * earthRadiusKm * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function formatDistanceKm(km: number): string {
  if (!Number.isFinite(km) || km < 0) return "";
  if (km < 1) return `${Math.max(50, Math.round((km * 1000) / 50) * 50)} m`;
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km`;
}

/** Parses `"12.9716,77.5946"` from the `near` query parameter. */
export function parseCoordinateQuery(value: string | null | undefined): Coordinates | null {
  if (!value) return null;
  const [lat, lng] = value.split(",").map((part) => Number(part.trim()));
  const point = { latitude: lat, longitude: lng };
  return isValidCoordinates(point) ? point : null;
}

/** OpenStreetMap's embeddable map, no key required. */
export function osmEmbedUrl(point: Coordinates, zoom = 0.01): string {
  const west = (point.longitude - zoom).toFixed(5);
  const east = (point.longitude + zoom).toFixed(5);
  const south = (point.latitude - zoom / 2).toFixed(5);
  const north = (point.latitude + zoom / 2).toFixed(5);
  const marker = `${point.latitude},${point.longitude}`;
  return `https://www.openstreetmap.org/export/embed.html?bbox=${west},${south},${east},${north}&layer=mapnik&marker=${marker}`;
}

export function osmLink(point: Coordinates): string {
  return `https://www.openstreetmap.org/?mlat=${point.latitude}&mlon=${point.longitude}#map=16/${point.latitude}/${point.longitude}`;
}

export type GeocodeOptions = {
  address: string;
  city: string;
  env?: GeoEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

/**
 * Nominatim search for one line of address. Returns `null` on any failure so the
 * caller can fall back to `cityCentre`.
 */
export async function geocodeVenueAddress(options: GeocodeOptions): Promise<Coordinates | null> {
  const env = options.env ?? process.env;
  if (env.GEOCODING_ENABLED === "false") return null;

  const query = `${options.address}, ${options.city}`;
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", query);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("limit", "1");

  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(url.toString(), {
      headers: {
        "user-agent": "BookMyVenue/1.0 (venue geocoding; contact owner@bookmyvenue.com)",
        accept: "application/json",
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? 4000),
    });
    if (!response.ok) return null;

    const results = (await response.json()) as { lat?: string; lon?: string }[];
    const first = Array.isArray(results) ? results[0] : undefined;
    if (!first) return null;

    const point = { latitude: Number(first.lat), longitude: Number(first.lon) };
    return isValidCoordinates(point) ? point : null;
  } catch {
    return null;
  }
}
