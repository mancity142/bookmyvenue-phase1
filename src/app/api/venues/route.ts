import { json, loggedRoute } from "@/lib/api";
import { haversineKm, isValidCoordinates, parseCoordinateQuery, type Coordinates } from "@/lib/geo";
import { listVenues } from "@/lib/queries";

export const dynamic = "force-dynamic";

/**
 * GET /api/venues
 *
 * Filters: q, city, type, capacity (minimum guests), maxCapacity (maximum guests),
 * price (maximum per slot), amenity, sort.
 * `near=12.9716,77.5946` adds `distance_km` and sorts by proximity, which is how the
 * venue cards decide what "near me" means.
 */
export const GET = loggedRoute("GET /api/venues", async (request: Request) => {
  const params = new URL(request.url).searchParams;
  const value = (name: string) => params.get(name)?.trim() ?? "";

  const near = parseCoordinateQuery(value("near"));
  const venues = await listVenues({
    q: value("q"),
    city: value("city"),
    type: value("type"),
    capacity: Number(value("capacity")) || 0,
    maxCapacity: Number(value("maxCapacity")) || 0,
    maxPrice: Number(value("price")) || 0,
    amenity: value("amenity"),
    sort: value("sort"),
  });

  const withDistance = venues.map((venue) => {
    const point: Coordinates | null =
      venue.latitude !== null && venue.longitude !== null
        ? { latitude: venue.latitude, longitude: venue.longitude }
        : null;
    const distance =
      near && point && isValidCoordinates(point) ? haversineKm(near, point) : null;

    return {
      ...venue,
      distance_km: distance === null ? null : Math.round(distance * 10) / 10,
    };
  });

  if (near) {
    withDistance.sort((a, b) => {
      if (a.distance_km === null) return 1;
      if (b.distance_km === null) return -1;
      return a.distance_km - b.distance_km;
    });
  }

  const limit = Math.min(Math.max(Number(value("limit")) || 60, 1), 60);

  return json({ count: Math.min(withDistance.length, limit), venues: withDistance.slice(0, limit) });
});
