import type { Venue } from "./queries";

/**
 * Local, deterministic text matching for BookMyVenue.
 *
 * A query and a listing are each turned into a small hashed bag-of-words vector.
 * Related words share a concept dimension ("lawn", "garden" and "outdoor" all
 * add the garden concept), so a guest can describe what they want in their own
 * words and still match the listing text and its reviews. Cosine similarity of
 * the two vectors is the semantic score. No model, no API key, no dependency,
 * and the same text always gives the same vector.
 */

export const SEMANTIC_DIMENSIONS = 64;

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "for", "with", "without", "in", "on", "at", "of", "to",
  "from", "by", "is", "are", "was", "were", "be", "been", "it", "its", "this", "that",
  "these", "those", "you", "your", "our", "we", "they", "their", "as", "but", "not", "no",
  "can", "will", "would", "should", "could", "have", "has", "had", "do", "does", "did",
  "very", "too", "also", "just", "more", "most", "some", "any", "all", "one", "two",
  "venue", "venues", "space", "spaces", "place", "places", "book", "booking", "need",
  "want", "looking", "find", "guest", "guests", "people", "person", "pax", "seat", "seats",
  "under", "below", "less", "than", "up", "upto", "within", "near", "around", "about",
  "budget", "max", "maximum", "rs", "inr", "lakh", "lakhs", "lac", "lacs", "crore",
  "crores", "thousand", "per", "each", "every", "slot", "slots",
]);

/**
 * Words that mean the same idea for venue discovery. When any word in a group
 * appears, the group's concept dimension is added to the vector. One group can
 * hold several distinct cues (garden also covers a rooftop terrace and a lawn).
 */
export const CONCEPT_GROUPS: Record<string, string[]> = {
  garden: ["garden", "lawn", "outdoor", "grass", "palm", "fairy", "marquee", "terrace", "rooftop", "openair"],
  affordable: ["affordable", "cheap", "budget", "value", "economical", "inexpensive", "lowcost", "no-frills"],
  luxury: ["luxury", "premium", "elegant", "chandelier", "upscale", "posh"],
  wedding: ["wedding", "marriage", "reception", "sangeet", "engagement", "nikah", "bridal", "banquet", "shaadi"],
  party: ["party", "birthday", "anniversary", "celebration", "offsite", "get-together", "gettogether"],
  meeting: ["meeting", "conference", "seminar", "presentation", "boardroom", "interview"],
  workshop: ["workshop", "class", "training", "hackathon", "sprint", "bootcamp", "study"],
  shoot: ["shoot", "photo", "photoshoot", "video", "recording", "podcast", "studio"],
  food: ["catering", "food", "cafe", "café", "coffee", "barista", "kitchen", "buffet", "dinner", "lunch", "caterers"],
  tech: ["wifi", "wi-fi", "projector", "screen", "whiteboard", "sound", "audio", "speaker", "speakers"],
  accessible: ["wheelchair", "accessible", "accessibility", "lift", "ramp"],
  parking: ["parking", "valet", "carpark"],
  stage: ["stage", "lighting", "lights", "led", "backdrop", "dancefloor"],
};

const WORD_TO_CONCEPTS = new Map<string, string[]>();
for (const [concept, words] of Object.entries(CONCEPT_GROUPS)) {
  for (const word of words) {
    const key = word.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const list = WORD_TO_CONCEPTS.get(key) ?? [];
    list.push(concept);
    WORD_TO_CONCEPTS.set(key, list);
  }
}

function bucket(token: string): number {
  let hash = 2166136261;
  for (let index = 0; index < token.length; index += 1) {
    hash ^= token.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % SEMANTIC_DIMENSIONS;
}

export function normaliseText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function textTokens(value: string): string[] {
  return (normaliseText(value).match(/[a-z0-9]+/g) ?? []).filter(
    (token) => token.length >= 3 && !/^\d+$/.test(token) && !STOPWORDS.has(token),
  );
}

/**
 * Hashed vector of a text: its own words plus one dimension for each concept
 * its words belong to. Values are counts, then scaled so the vector has length 1.
 */
export function embedText(value: string): number[] {
  const vector = new Array<number>(SEMANTIC_DIMENSIONS).fill(0);
  for (const token of textTokens(value)) {
    vector[bucket(token)] += 1;
    const concepts = WORD_TO_CONCEPTS.get(token) ?? WORD_TO_CONCEPTS.get(token.replace(/s$/, "")) ?? [];
    for (const concept of concepts) {
      vector[bucket(`concept:${concept}`)] += 1.5;
    }
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm === 0) return vector;
  return vector.map((value) => value / norm);
}

/** Cosine similarity of two vectors from the same embedding space, 0 to 1. */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  if (normA === 0 || normB === 0) return 0;
  return Math.max(0, Math.min(1, dot / Math.sqrt(normA * normB)));
}

/** All the words a guest can search on for one listing, including its reviews. */
export function venueSearchText(venue: Venue): string {
  return [
    venue.name,
    venue.tagline,
    venue.description,
    venue.type,
    venue.city,
    venue.address,
    venue.amenities.join(" "),
    venue.highlights.join(" "),
    venue.review_text ?? "",
  ].join(" ");
}

/** Semantic similarity between a plain-English query and one listing. */
export function semanticScore(query: string, venue: Venue): number {
  if (!query.trim()) return 0;
  const score = cosineSimilarity(embedText(query), embedText(venueSearchText(venue)));
  return Math.round(score * 1000) / 1000;
}

/* ------------------------------------------------------------------- vibes */

export type VibeId =
  | "garden"
  | "rooftop"
  | "cosy"
  | "elegant"
  | "industrial"
  | "minimal"
  | "vibrant"
  | "romantic";

export const VIBES: { id: VibeId; label: string; keywords: string[] }[] = [
  {
    id: "garden",
    label: "Garden & open air",
    keywords: ["garden", "lawn", "outdoor", "grass", "palm", "fairy", "marquee", "open-air", "open air"],
  },
  {
    id: "rooftop",
    label: "Rooftop & skyline",
    keywords: ["rooftop", "terrace", "skyline", "sunset", "roof top", "city view"],
  },
  {
    id: "cosy",
    label: "Cosy & casual",
    keywords: ["cosy", "cozy", "quiet", "warm", "café", "cafe", "barista", "bookshelf", "mezzanine", "reading"],
  },
  {
    id: "elegant",
    label: "Elegant & formal",
    keywords: ["elegant", "chandelier", "bridal", "luxury", "banquet", "drapes", "backdrop"],
  },
  {
    id: "industrial",
    label: "Industrial & creative",
    keywords: ["industrial", "loft", "makers", "hackathon", "whiteboard", "studio", "shared tables"],
  },
  {
    id: "minimal",
    label: "Minimal & no-frills",
    keywords: ["no-frills", "minimal", "simple", "clean", "daylight", "windows", "community"],
  },
  {
    id: "vibrant",
    label: "Vibrant & celebratory",
    keywords: ["festoon", "dance floor", "dj", "bar", "lounge", "party", "celebration", "lights"],
  },
  {
    id: "romantic",
    label: "Romantic",
    keywords: ["romantic", "couple", "bridal", "fairy lights", "sunset", "wedding", "drapes"],
  },
];

export function isVibe(value: string | null | undefined): value is VibeId {
  return VIBES.some((vibe) => vibe.id === value);
}

export function vibeLabel(id: VibeId): string {
  return VIBES.find((vibe) => vibe.id === id)?.label ?? id;
}

/** Strength of one vibe for a listing, 0 to 1: three matching cues fill it. */
export function vibeScore(venue: Venue, id: VibeId): number {
  const vibe = VIBES.find((entry) => entry.id === id);
  if (!vibe) return 0;
  const haystack = normaliseText(venueSearchText(venue));
  let hits = 0;
  for (const keyword of vibe.keywords) {
    if (haystack.includes(keyword)) hits += 1;
  }
  return Math.round(Math.min(1, hits / 3) * 100) / 100;
}

/** The vibes a listing shows, strongest first. */
export function vibeTags(venue: Venue, limit = 4): { id: VibeId; label: string; score: number }[] {
  return VIBES.map((vibe) => ({ id: vibe.id, label: vibe.label, score: vibeScore(venue, vibe.id) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
    .slice(0, Math.max(0, limit));
}
