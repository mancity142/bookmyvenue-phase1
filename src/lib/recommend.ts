import type { Db } from "./db";
import { getDb } from "./db";
import { listVenues, type Venue } from "./queries";

/**
 * Deterministic venue recommendations for BookMyVenue.
 *
 * "Guests also liked" compares two listings on six signals: city, type, price
 * band, capacity, amenities and the features inside the venue (highlights).
 * Each signal is scored from 0 to 1 and the weighted sum is the similarity,
 * rounded to three decimals.
 *
 * "Recommended for you" averages that similarity across the venues a guest has
 * asked for (pending and confirmed requests). A multi-slot request counts more
 * than a single-slot one, so a venue the guest booked heavily weighs more.
 * When other guests with the same taste have live bookings, their picks add a
 * collaborative signal: 75% content score and 25% "guests like you booked
 * this" (only when such evidence exists).
 *
 * There are no model calls, no embedding keys and no new dependencies: the
 * same inputs always give the same ranking.
 */

export type SimilarVenue = Venue & { similarity: number };

export const SIMILAR_LIMIT = 3;
export const RECOMMEND_LIMIT = 3;

/** Share of the blended guest score that comes from other guests' bookings. */
export const COLLABORATIVE_WEIGHT = 0.25;

/** Weights add up to 1, so a venue identical on every signal scores 1.000. */
const WEIGHTS = {
  city: 0.25,
  type: 0.2,
  price: 0.15,
  capacity: 0.15,
  amenities: 0.15,
  highlights: 0.1,
};

const HIGHLIGHT_STOPWORDS = new Set([
  "and", "the", "for", "with", "your", "our", "you", "are", "from", "per",
  "into", "not", "but", "all", "can", "one", "two", "has", "have", "its",
  "this", "that", "their", "there", "when", "will", "also", "during", "every",
  "each", "plus", "guest", "guests",
]);

function normalise(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 1 for equal values, falling to 0 when one is half the other (or less).
 * Prices within the same band therefore score high; a hall at ₹5,000 and one
 * at ₹42,000 score 0.
 */
function ratioScore(a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return 0;
  const ratio = Math.min(a, b) / Math.max(a, b);
  return Math.max(0, Math.min(1, (ratio - 0.5) / 0.5));
}

function amenitySet(venue: Venue): Set<string> {
  const items = new Set<string>();
  for (const amenity of venue.amenities) {
    const clean = normalise(amenity);
    if (clean) items.add(clean);
  }
  return items;
}

/** Words from the owner-listed highlights, ignoring short words, numbers and filler. */
export function highlightTokens(venue: Venue): Set<string> {
  const tokens = new Set<string>();
  for (const line of venue.highlights) {
    for (const word of normalise(line).match(/[a-z0-9]+/g) ?? []) {
      if (word.length < 3 || /^\d+$/.test(word) || HIGHLIGHT_STOPWORDS.has(word)) continue;
      tokens.add(word);
    }
  }
  return tokens;
}

/** Shared items as a share of everything either venue lists. */
function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  if (shared === 0) return 0;
  return shared / (a.size + b.size - shared);
}

/** Shared words as a share of the shorter highlights list, so a fuller list is not punished. */
function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / Math.min(a.size, b.size);
}

/** Similarity of two listings from 0 to 1, rounded to three decimals. */
export function venueSimilarity(a: Venue, b: Venue): number {
  const city = normalise(a.city) && normalise(a.city) === normalise(b.city) ? 1 : 0;
  const type = normalise(a.type) && normalise(a.type) === normalise(b.type) ? 1 : 0;
  const price = ratioScore(a.price, b.price);
  const capacity = ratioScore(a.capacity, b.capacity);
  const amenities = jaccard(amenitySet(a), amenitySet(b));
  const highlights = overlap(highlightTokens(a), highlightTokens(b));

  const total =
    city * WEIGHTS.city +
    type * WEIGHTS.type +
    price * WEIGHTS.price +
    capacity * WEIGHTS.capacity +
    amenities * WEIGHTS.amenities +
    highlights * WEIGHTS.highlights;

  return Math.round(total * 1000) / 1000;
}

function bySimilarityThenRating(a: SimilarVenue, b: SimilarVenue): number {
  const ratingOf = (venue: Venue) => (venue.review_count > 0 ? venue.rating ?? 0 : 0);
  return (
    b.similarity - a.similarity ||
    ratingOf(b) - ratingOf(a) ||
    b.review_count - a.review_count ||
    a.id - b.id
  );
}

/**
 * Ranks approved listings that share at least one signal with `venue`.
 * The venue itself and listings without any shared signal are left out.
 */
export function rankSimilarVenues(
  venue: Venue,
  candidates: Venue[],
  limit = SIMILAR_LIMIT,
): SimilarVenue[] {
  return candidates
    .filter((candidate) => candidate.id !== venue.id && candidate.status === "approved")
    .map((candidate) => ({ ...candidate, similarity: venueSimilarity(venue, candidate) }))
    .filter((candidate) => candidate.similarity > 0)
    .sort(bySimilarityThenRating)
    .slice(0, Math.max(0, limit));
}

/** "Guests also liked" for one venue page. Pending and rejected listings have none. */
export async function similarVenues(
  venue: Venue,
  limit = SIMILAR_LIMIT,
  database?: Db,
): Promise<SimilarVenue[]> {
  if (venue.status !== "approved") return [];
  const candidates = await listVenues({ limit: 200 }, database);
  return rankSimilarVenues(venue, candidates, limit);
}

/**
 * "Recommended for you": averages the similarity to the venues the guest has a
 * pending or confirmed request for. Cancelled, declined and expired requests do
 * not count, and venues the guest already asked for are left out.
 */
export async function recommendedForGuest(
  guestId: number,
  limit = RECOMMEND_LIMIT,
  database?: Db,
): Promise<SimilarVenue[]> {
  const db = database ?? (await getDb());
  const rows = await db
    .prepare(
      `SELECT b.venue_id AS venue_id, COUNT(*) AS weight
       FROM bookings b
       JOIN venues v ON v.id = b.venue_id
       WHERE b.renter_id = ? AND b.status IN ('pending', 'confirmed') AND v.status = 'approved'
       GROUP BY b.venue_id`,
    )
    .all<{ venue_id: number; weight: number }>(guestId);
  if (rows.length === 0) return [];

  const candidates = await listVenues({ limit: 200 }, db);
  const byId = new Map(candidates.map((venue) => [venue.id, venue]));
  const booked: { venue: Venue; weight: number }[] = [];
  for (const row of rows) {
    const venue = byId.get(Number(row.venue_id));
    if (!venue) continue;
    booked.push({ venue, weight: Math.max(1, Number(row.weight) || 1) });
  }
  if (booked.length === 0) return [];

  const bookedIds = new Set(booked.map((entry) => entry.venue.id));
  const totalWeight = booked.reduce((sum, entry) => sum + entry.weight, 0);

  // Collaborative signal: other guests who share at least one booked venue
  // with this guest. A guest with more shared taste counts more.
  const otherRows = await db
    .prepare(
      `SELECT b.renter_id AS renter_id, b.venue_id AS venue_id, COUNT(*) AS weight
       FROM bookings b JOIN venues v ON v.id = b.venue_id
       WHERE b.renter_id <> ? AND b.status IN ('pending', 'confirmed') AND v.status = 'approved'
       GROUP BY b.renter_id, b.venue_id`,
    )
    .all<{ renter_id: number; venue_id: number; weight: number }>(guestId);

  const otherGuests = new Map<number, { weight: number; venues: Map<number, number> }>();
  for (const row of otherRows) {
    const renterId = Number(row.renter_id);
    const venueId = Number(row.venue_id);
    const weight = Math.max(1, Number(row.weight) || 1);
    const entry = otherGuests.get(renterId) ?? { weight: 0, venues: new Map<number, number>() };
    entry.weight += weight;
    entry.venues.set(venueId, (entry.venues.get(venueId) ?? 0) + weight);
    otherGuests.set(renterId, entry);
  }

  const peers: { overlap: number; share: Map<number, number> }[] = [];
  for (const entry of otherGuests.values()) {
    let shared = 0;
    for (const venueId of entry.venues.keys()) if (bookedIds.has(venueId)) shared += 1;
    if (shared === 0 || entry.weight === 0) continue;
    const overlap = shared / bookedIds.size;
    const share = new Map<number, number>();
    for (const [venueId, weight] of entry.venues) share.set(venueId, weight / entry.weight);
    peers.push({ overlap, share });
  }

  const collaborative = new Map<number, number>();
  for (const peer of peers) {
    for (const [venueId, share] of peer.share) {
      collaborative.set(venueId, (collaborative.get(venueId) ?? 0) + peer.overlap * share);
    }
  }

  return candidates
    .filter((venue) => !bookedIds.has(venue.id))
    .map((venue) => {
      const weighted = booked.reduce(
        (sum, entry) => sum + entry.weight * venueSimilarity(venue, entry.venue),
        0,
      );
      const content = Math.round((weighted / totalWeight) * 1000) / 1000;
      const collab = Math.min(1, Math.round((collaborative.get(venue.id) ?? 0) * 1000) / 1000);
      const similarity =
        collab > 0
          ? Math.round(
              (content * (1 - COLLABORATIVE_WEIGHT) + collab * COLLABORATIVE_WEIGHT) * 1000,
            ) / 1000
          : content;
      return { ...venue, similarity };
    })
    .filter((venue) => venue.similarity > 0)
    .sort(bySimilarityThenRating)
    .slice(0, Math.max(0, limit));
}
