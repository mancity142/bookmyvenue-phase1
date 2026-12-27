import type { Db } from "./db";
import { listVenues, type Venue } from "./queries";
import { isVibe, semanticScore, vibeScore, type VibeId } from "./semantic";

/**
 * Plain-English venue search for BookMyVenue.
 *
 * A guest can describe what they need ("wedding hall in Bangalore for 300 guests
 * under ₹5 lakhs") instead of filling every filter. The query is parsed into a
 * structured intent (city, venue type, guest count, budget, amenities, occasion),
 * the candidate listings are fetched from Postgres with the hard filters, and then
 * ranked in one pass by:
 *
 * - lexical overlap with the query words,
 * - occasion/concept match (for example wedding -> Banquet hall, Outdoor lawn),
 * - a venue type named in the sentence (a boost, unless the type filter is set),
 * - requested amenities,
 * - semantic similarity to the listing text and its reviews (a local hashed
 *   vector with related-word concepts, see `semantic.ts`),
 * - a chosen vibe (garden, rooftop, cosy, elegant, …), both as a filter and a
 *   ranking signal,
 * - business signals (rating, review count, only when the venue has reviews)
 *   and capacity fit.
 *
 * There are no external AI calls and no new dependencies: the same code runs
 * against Neon and the embedded PGlite test database.
 */

export type VenueSearchIntent = {
  query: string;
  city: string | null;
  type: string | null;
  minCapacity: number | null;
  maxPrice: number | null;
  amenities: string[];
  occasions: string[];
  keywords: string[];
  /** Vibe filter chosen by the guest, if any. */
  vibe: VibeId | null;
};

export type VenueSearchInput = {
  q: string;
  city?: string;
  type?: string;
  capacity?: number;
  /** Largest capacity the guest will accept (hard filter). */
  maxCapacity?: number;
  maxPrice?: number;
  amenity?: string;
  /** Vibe id from `VIBES` (garden, rooftop, cosy, …). */
  vibe?: string;
  sort?: string;
};

export type VenueSearchResult = {
  intent: VenueSearchIntent;
  venues: (Venue & { match_score: number })[];
};

const CITY_ALIASES: Record<string, string> = {
  bangalore: "Bengaluru",
  bengaluru: "Bengaluru",
  blr: "Bengaluru",
  bombay: "Mumbai",
  mumbai: "Mumbai",
  pune: "Pune",
  secunderabad: "Hyderabad",
  hyderabad: "Hyderabad",
  madras: "Chennai",
  chennai: "Chennai",
  udaipur: "Udaipur",
  "new delhi": "Delhi",
  delhi: "Delhi",
  jaipur: "Jaipur",
  calcutta: "Kolkata",
  kolkata: "Kolkata",
};

/** Phrases that clearly name a venue type become a preferred type (a ranking boost). */
const TYPE_ALIASES: Record<string, string> = {
  "community centre": "Community hall",
  "community center": "Community hall",
  "community hall": "Community hall",
  "banquet hall": "Banquet hall",
  "meeting room": "Boardroom",
  "conference room": "Boardroom",
  "creative studio": "Creative studio",
  "outdoor lawn": "Outdoor lawn",
  "coffee shop": "Café",
  "roof top": "Rooftop",
  banquet: "Banquet hall",
  rooftop: "Rooftop",
  terrace: "Rooftop",
  boardroom: "Boardroom",
  auditorium: "Auditorium",
  studio: "Creative studio",
  loft: "Creative studio",
  lawn: "Outdoor lawn",
  garden: "Outdoor lawn",
  cafe: "Café",
  café: "Café",
};

const AMENITY_ALIASES: { phrases: string[]; amenity: string }[] = [
  { phrases: ["free parking", "parking", "car park", "valet"], amenity: "Free parking" },
  { phrases: ["air conditioning", "air-conditioned", "air conditioned", "ac"], amenity: "Air conditioning" },
  { phrases: ["stage & lighting", "stage", "lighting", "lights"], amenity: "Stage & lighting" },
  { phrases: ["sound system", "sound", "speakers", "audio"], amenity: "Sound system" },
  { phrases: ["in-house catering", "catering", "food", "buffet", "dinner", "lunch"], amenity: "In-house catering" },
  { phrases: ["wi-fi", "wifi", "wi fi", "internet"], amenity: "Wi-Fi" },
  { phrases: ["wheelchair access", "wheelchair", "accessible", "accessibility"], amenity: "Wheelchair access" },
  { phrases: ["projector & screen", "projector", "screen", "presentation"], amenity: "Projector & screen" },
  { phrases: ["kitchen access", "kitchen", "kitchenette"], amenity: "Kitchen access" },
  { phrases: ["outdoor seating", "open-air", "open air", "outdoors"], amenity: "Outdoor seating" },
];

const OCCASIONS: {
  id: string;
  triggers: string[];
  types: string[];
  terms: string[];
}[] = [
  {
    id: "wedding",
    triggers: ["wedding", "marriage", "shaadi", "shadi", "reception", "sangeet", "engagement", "nikah"],
    types: ["Banquet hall", "Outdoor lawn", "Community hall"],
    terms: ["wedding", "marriage", "reception", "sangeet", "engagement", "banquet", "reception"],
  },
  {
    id: "party",
    triggers: ["birthday", "party", "anniversary", "celebration", "get-together", "get together", "offsite"],
    types: ["Rooftop", "Banquet hall", "Outdoor lawn", "Café"],
    terms: ["birthday", "party", "anniversary", "celebration", "offsite"],
  },
  {
    id: "meeting",
    triggers: ["meeting", "conference", "seminar", "presentation", "interview", "boardroom"],
    types: ["Boardroom", "Creative studio", "Community hall", "Auditorium"],
    terms: ["meeting", "conference", "seminar", "presentation", "projector", "boardroom"],
  },
  {
    id: "workshop",
    triggers: ["workshop", "class", "classes", "training", "hackathon", "sprint", "bootcamp", "study"],
    types: ["Creative studio", "Community hall", "Café", "Boardroom"],
    terms: ["workshop", "class", "training", "hackathon", "sprint", "whiteboard", "projector", "wifi"],
  },
  {
    id: "shoot",
    triggers: ["shoot", "photo", "photoshoot", "video", "recording", "podcast"],
    types: ["Creative studio", "Café"],
    terms: ["shoot", "photo", "studio", "recording"],
  },
  {
    id: "cultural",
    triggers: ["cultural", "programme", "program", "concert", "show", "performance"],
    types: ["Auditorium", "Community hall"],
    terms: ["cultural", "programme", "concert", "show", "performance", "stage"],
  },
];

const STOPWORDS = new Set([
  "a", "an", "the", "for", "in", "at", "on", "of", "to", "with", "and", "or",
  "under", "below", "less", "than", "up", "upto", "within", "near", "need", "needs",
  "want", "wants", "looking", "find", "book", "booking", "venue", "venues", "space",
  "spaces", "place", "places", "budget", "max", "maximum", "around", "about", "rs",
  "guest", "guests", "people", "person", "persons", "pax", "seat", "seats", "attendee",
  "attendees", "delegate", "delegates", "thousand", "lakh", "lakhs", "lac", "lacs",
  "crore", "crores", "k", "my", "our", "some", "any", "good", "best", "big", "small",
]);

function normaliseText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsPhrase(haystack: string, phrase: string): boolean {
  const pattern = escapeRegExp(normaliseText(phrase)).replace(/\s+/g, "\\s+");
  return new RegExp(`(?:^|[^a-z0-9])${pattern}(?=$|[^a-z0-9])`).test(haystack);
}

const GUEST_NOUNS = "(?:guests?|people|persons?|pax|seats?|attendees?|delegates?|capacity)";
const PRICE_AMOUNT = "(\\d+(?:\\.\\d+)?)";
const PRICE_UNIT = "(lakhs?|lacs?|crores?|cr|k)";
const PRICE_WORD =
  "(?:under|below|less\\s+than|at\\s+most|no\\s+more\\s+than|max(?:imum)?(?:\\s+of)?|up\\s*to|upto|within|budget(?:\\s+of)?|around|about)";

function parseBudget(lower: string): number | null {
  // A number that counts guests is a capacity, not a price. Every pattern
  // rejects an amount that is followed by a guest noun ("under 300 guests",
  // "up to 20k people"). A price word alone does not make a price: the match
  // also needs a currency sign or a price unit (k, lakh, crore).
  const notGuests = `(?!\\s*${GUEST_NOUNS})`;
  const patterns = [
    // ₹ / Rs always marks a price, with or without a unit.
    new RegExp(`(?:₹|rs\\.?)\\s*${PRICE_AMOUNT}\\s*${PRICE_UNIT}?\\b${notGuests}`),
    // A price word marks a price when a unit follows or the amount is written
    // as currency. "under 20k" and "budget ₹20000" match; "under 300 guests" does not.
    new RegExp(`${PRICE_WORD}\\s*(?:₹|rs\\.?)?\\s*${PRICE_AMOUNT}\\s*${PRICE_UNIT}\\b${notGuests}`),
    // A price word with a plain number ("budget 20000") counts unless a guest noun follows.
    new RegExp(`${PRICE_WORD}\\s*(?:₹|rs\\.?)?\\s*${PRICE_AMOUNT}\\b${notGuests}`),
    // A bare amount with a unit is still a price ("20k", "5 lakhs", "1.5 crore").
    new RegExp(`${PRICE_AMOUNT}\\s*${PRICE_UNIT}\\b${notGuests}`),
  ];

  let match: RegExpMatchArray | null = null;
  for (const pattern of patterns) {
    match = lower.match(pattern);
    if (match) break;
  }
  if (!match) return null;

  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = (match[2] ?? "").toLowerCase();
  const multiplier = unit.startsWith("crore") || unit === "cr"
    ? 10000000
    : unit.startsWith("lakh") || unit.startsWith("lac")
      ? 100000
      : unit === "k"
        ? 1000
        : 1;
  return Math.round(amount * multiplier);
}

export function parseVenueQuery(query: string): VenueSearchIntent {
  const text = query.trim();
  const lower = ` ${normaliseText(text)} `;

  const consumed = new Set<string>();
  const consumePhrase = (phrase: string) => {
    for (const word of normaliseText(phrase).match(/[a-z0-9]+/g) ?? []) consumed.add(word);
  };

  let city: string | null = null;
  for (const alias of Object.keys(CITY_ALIASES).sort((a, b) => b.length - a.length)) {
    if (containsPhrase(lower, alias)) {
      city = CITY_ALIASES[alias];
      consumePhrase(alias);
      break;
    }
  }

  let type: string | null = null;
  for (const alias of Object.keys(TYPE_ALIASES).sort((a, b) => b.length - a.length)) {
    if (containsPhrase(lower, alias)) {
      type = TYPE_ALIASES[alias];
      consumePhrase(alias);
      break;
    }
  }

  const guestMatch = lower.match(
    /(\d[\d,]*)\s*\+?\s*(?:guests?|people|persons?|pax|seats?|attendees?|delegates?)\b/,
  );
  let minCapacity: number | null = null;
  if (guestMatch) {
    const value = Number(guestMatch[1].replace(/,/g, ""));
    if (Number.isFinite(value) && value > 0) minCapacity = Math.floor(value);
  }

  const maxPrice = parseBudget(lower);

  const amenities: string[] = [];
  for (const entry of AMENITY_ALIASES) {
    for (const phrase of [...entry.phrases].sort((a, b) => b.length - a.length)) {
      if (containsPhrase(lower, phrase)) {
        if (!amenities.includes(entry.amenity)) amenities.push(entry.amenity);
        consumePhrase(phrase);
        break;
      }
    }
  }

  const occasions: string[] = [];
  for (const occasion of OCCASIONS) {
    for (const trigger of occasion.triggers) {
      if (containsPhrase(lower, trigger)) {
        if (!occasions.includes(occasion.id)) occasions.push(occasion.id);
        consumePhrase(trigger);
        break;
      }
    }
  }

  const keywordWords = (lower.match(/[a-z0-9]+/g) ?? []).filter(
    (word) =>
      word.length > 1 &&
      !/^\d+$/.test(word) &&
      !STOPWORDS.has(word) &&
      !consumed.has(word),
  );

  return {
    query: text,
    city,
    type,
    minCapacity,
    maxPrice,
    amenities,
    occasions,
    keywords: [...new Set(keywordWords)],
    vibe: null,
  };
}

export function scoreVenue(venue: Venue, intent: VenueSearchIntent): number {
  const haystack = normaliseText(
    [
      venue.name,
      venue.tagline,
      venue.description,
      venue.type,
      venue.city,
      venue.address,
      venue.amenities.join(" "),
    ].join(" "),
  );
  const hayTokens = new Set(haystack.match(/[a-z0-9]+/g) ?? []);

  let lexical = 0;
  if (intent.keywords.length > 0) {
    const hits = intent.keywords.filter((word) => hayTokens.has(word)).length;
    lexical = hits / intent.keywords.length;
    const name = normaliseText(venue.name);
    if (intent.keywords.some((word) => name.includes(word))) {
      lexical = Math.min(1, lexical + 0.2);
    }
  }

  let concept = 0;
  for (const occasion of OCCASIONS) {
    if (!intent.occasions.includes(occasion.id)) continue;
    if (occasion.types.includes(venue.type)) concept = Math.max(concept, 0.6);
    const termHits = occasion.terms.filter((term) => haystack.includes(term)).length;
    if (termHits > 0) concept = Math.max(concept, Math.min(1, termHits * 0.25));
  }

  const amenityScore =
    intent.amenities.length > 0
      ? intent.amenities.filter((amenity) => venue.amenities.includes(amenity)).length /
        intent.amenities.length
      : 0;

  // A named venue type in the sentence is a preference, not a hard filter.
  const typeMatch = intent.type && venue.type === intent.type ? 1 : 0;

  // Rating and review count only count when the venue actually has reviews.
  const hasReviews = venue.review_count > 0;
  const ratingScore = hasReviews && venue.rating !== null ? venue.rating / 5 : 0;
  const popularity = hasReviews
    ? Math.min(1, Math.log1p(venue.review_count) / Math.log1p(10))
    : 0;

  let capacityFit = 0;
  if (intent.minCapacity) {
    capacityFit =
      venue.capacity <= intent.minCapacity * 1.5 ? 1 : 0.5;
  }

  // Semantic match against the description, amenities, highlights and reviews.
  const semantic = intent.query ? semanticScore(intent.query, venue) : 0;
  const vibe = intent.vibe && isVibe(intent.vibe) ? vibeScore(venue, intent.vibe) : 0;

  const total =
    lexical * 0.25 +
    semantic * 0.16 +
    concept * 0.2 +
    typeMatch * 0.15 +
    amenityScore * 0.08 +
    ratingScore * 0.06 +
    popularity * 0.04 +
    capacityFit * 0.03 +
    vibe * 0.03;

  return Math.round(total * 1000) / 1000;
}

export async function searchVenues(
  input: VenueSearchInput,
  database?: Db,
): Promise<VenueSearchResult> {
  const q = input.q.trim();
  const parsed = parseVenueQuery(q);
  const intent: VenueSearchIntent = { ...parsed, vibe: isVibe(input.vibe) ? input.vibe : null };

  const city = input.city || intent.city;
  // Only the explicit type filter is a hard filter. A type named in the sentence
  // is a ranking boost inside scoreVenue.
  const type = input.type || undefined;
  const minCapacity = input.capacity || intent.minCapacity;
  const maxPrice = input.maxPrice || intent.maxPrice;

  const candidates = await listVenues(
    {
      city: city ?? undefined,
      type: type ?? undefined,
      capacity: minCapacity ?? 0,
      maxCapacity: input.maxCapacity || undefined,
      maxPrice: maxPrice ?? 0,
      amenity: input.amenity || undefined,
      sort: input.sort,
      limit: 200,
    },
    database,
  );

  // A chosen vibe is a hard filter: the listing must show at least one cue.
  const candidatesInVibe = intent.vibe
    ? candidates.filter((venue) => vibeScore(venue, intent.vibe!) > 0)
    : candidates;

  const venues = candidatesInVibe.map((venue) => ({
    ...venue,
    match_score: q || intent.vibe ? scoreVenue(venue, intent) : 0,
  }));

  const ratingOf = (venue: Venue) => (venue.review_count > 0 ? venue.rating ?? 0 : 0);

  if (!q) {
    if (intent.vibe) {
      venues.sort(
        (a, b) =>
          b.match_score - a.match_score ||
          ratingOf(b) - ratingOf(a) ||
          b.review_count - a.review_count ||
          a.id - b.id,
      );
    }
    return { intent, venues };
  }

  // An explicit sort order from the filter form wins; otherwise use relevance.
  if (!input.sort || input.sort === "recommended") {
    venues.sort(
      (a, b) =>
        b.match_score - a.match_score ||
        ratingOf(b) - ratingOf(a) ||
        b.review_count - a.review_count ||
        a.id - b.id,
    );
  }

  return { intent, venues };
}
