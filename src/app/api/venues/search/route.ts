import { errorJson, json, loggedRoute } from "@/lib/api";
import { searchVenues } from "@/lib/search";

export const dynamic = "force-dynamic";

/**
 * GET /api/venues/search?q=...
 *
 * Plain-English venue search. `q` may carry the city, guest count, budget,
 * venue type, occasion and amenities ("wedding hall in Bangalore for 300
 * guests under ₹5 lakhs"). Explicit query parameters override what was parsed
 * from `q`. `capacity` is the minimum guest count and `maxCapacity` the maximum.
 * `vibe` (garden, rooftop, cosy, elegant, industrial, minimal, vibrant, romantic)
 * filters to listings with that vibe. Results carry `match_score` (which includes
 * semantic similarity to the description and reviews) and the latest review
 * excerpt, and are ranked by relevance unless a `sort` is given.
 */
export const GET = loggedRoute("GET /api/venues/search", async (request: Request) => {
  const params = new URL(request.url).searchParams;
  const value = (name: string) => params.get(name)?.trim() ?? "";

  const q = value("q");
  if (!q) return errorJson("Missing q", 400);

  const { intent, venues } = await searchVenues({
    q,
    city: value("city"),
    type: value("type"),
    capacity: Number(value("capacity")) || 0,
    maxCapacity: Number(value("maxCapacity")) || 0,
    maxPrice: Number(value("price")) || 0,
    amenity: value("amenity"),
    vibe: value("vibe"),
    sort: value("sort"),
  });

  const limit = Math.min(Math.max(Number(value("limit")) || 20, 1), 60);
  return json({
    query: q,
    intent,
    count: Math.min(venues.length, limit),
    venues: venues.slice(0, limit),
  });
});
