import { AMENITIES } from "./db";
import { normaliseText } from "./semantic";

/**
 * Automated listing onboarding.
 *
 * An owner often has a rough note ("banquet hall in Bengaluru, seats 300, AC,
 * parking, stage, ₹25,000 per slot…") before a polished listing. This parser
 * extracts the structured fields from that note so the add-venue form opens
 * pre-filled: name, type, city, capacity, price, amenities, features inside
 * the venue, tagline and a drafted description. Deterministic, no model.
 */

export type ListingDraft = {
  name: string;
  tagline: string;
  description: string;
  type: string;
  city: string;
  capacity: number | null;
  price: number | null;
  amenities: string[];
  highlights: string[];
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
  "new delhi": "Delhi",
  delhi: "Delhi",
  jaipur: "Jaipur",
  udaipur: "Udaipur",
  calcutta: "Kolkata",
  kolkata: "Kolkata",
};

const TYPE_HINTS: { type: string; words: string[] }[] = [
  { type: "Boardroom", words: ["boardroom", "board room", "meeting room", "conference room"] },
  { type: "Banquet hall", words: ["banquet", "wedding hall", "marriage hall", "reception hall", "shaadi"] },
  { type: "Community hall", words: ["community hall", "community centre", "community center", "society hall", "town hall"] },
  { type: "Auditorium", words: ["auditorium", "theatre", "theater", "amphitheatre"] },
  { type: "Rooftop", words: ["rooftop", "roof top", "terrace", "skyline"] },
  { type: "Café", words: ["cafe", "café", "coffee shop", "coffee house"] },
  { type: "Outdoor lawn", words: ["lawn", "garden", "outdoor space", "grounds", "farm"] },
  { type: "Creative studio", words: ["studio", "loft", "creative space", "workshop space"] },
];

const AMENITY_HINTS: { amenity: (typeof AMENITIES)[number]; words: string[] }[] = [
  { amenity: "Free parking", words: ["free parking", "parking", "car park", "valet"] },
  { amenity: "Air conditioning", words: ["air conditioning", "air-conditioned", "air conditioned", "ac hall", "ac room", "ac", "aircon"] },
  { amenity: "Stage & lighting", words: ["stage", "stage lighting", "lighting"] },
  { amenity: "Sound system", words: ["sound system", "sound", "speakers", "audio"] },
  { amenity: "In-house catering", words: ["in-house catering", "in house catering", "catering", "buffet", "food service"] },
  { amenity: "Wi-Fi", words: ["wi-fi", "wifi", "wi fi", "internet", "broadband"] },
  { amenity: "Wheelchair access", words: ["wheelchair", "accessible", "accessibility", "ramp"] },
  { amenity: "Projector & screen", words: ["projector", "screen", "led wall", "presentation"] },
  { amenity: "Kitchen access", words: ["kitchen", "kitchenette", "pantry"] },
  { amenity: "Outdoor seating", words: ["outdoor seating", "open-air", "open air", "outdoor", "lawn seating", "garden seating"] },
];

const HIGHLIGHT_HINTS: { label: string; words: string[] }[] = [
  { label: "Power backup", words: ["power backup", "backup power", "generator", "inverter", "ups"] },
  { label: "Bridal room", words: ["bridal room", "bridal suite"] },
  { label: "Green room", words: ["green room", "green rooms"] },
  { label: "Dance floor", words: ["dance floor"] },
  { label: "Washrooms", words: ["washroom", "washrooms", "restroom", "toilet"] },
  { label: "Changing room", words: ["changing room"] },
  { label: "Valet parking", words: ["valet"] },
  { label: "Whiteboard", words: ["whiteboard"] },
  { label: "Coffee counter", words: ["coffee counter", "coffee service", "barista", "filter coffee"] },
  { label: "Fairy lights", words: ["fairy lights"] },
  { label: "Marquee and drapes", words: ["marquee", "drapes"] },
  { label: "Chairs and tables", words: ["chairs", "tables", "seating"] },
  { label: "Lift access", words: ["lift", "elevator"] },
  { label: "Mezzanine", words: ["mezzanine"] },
];

function hasWord(haystack: string, phrase: string): boolean {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`).test(haystack);
}

function parseNumber(text: string): number | null {
  const value = Number(text.replace(/,/g, ""));
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function detectCapacity(text: string): number | null {
  const patterns = [
    /(\d[\d,]*)\s*(?:guests?|people|persons?|pax|attendees?|delegates?|seats?)\b/i,
    /(?:seats?|capacity(?:\s+of)?|holds?|up\s+to|for\s+up\s+to)\s*(\d[\d,]*)\b/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const value = parseNumber(match[1]);
    if (value !== null && value <= 5000) return value;
  }
  return null;
}

function detectPrice(text: string): number | null {
  const patterns: { pattern: RegExp; multiplier: (unit: string) => number }[] = [
    { pattern: /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)\s*(k|thousand)?/i, multiplier: (unit) => (/^k|thousand/i.test(unit) ? 1000 : 1) },
    { pattern: /([\d,]+(?:\.\d+)?)\s*(k|thousand)?\s*(?:per|\/)\s*slot/i, multiplier: (unit) => (/^k|thousand/i.test(unit) ? 1000 : 1) },
    { pattern: /(?:price(?:d)?(?:\s+at)?|rate(?:\s+of)?|charges?|costs?)\s*(?:₹|rs\.?)?\s*([\d,]+(?:\.\d+)?)\s*(k|thousand)?/i, multiplier: (unit) => (/^k|thousand/i.test(unit) ? 1000 : 1) },
  ];
  for (const { pattern, multiplier } of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const amount = Number(match[1].replace(/,/g, ""));
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const value = Math.round(amount * multiplier(match[2] ?? ""));
    if (value >= 500 && value <= 10_000_000) return value;
  }
  return null;
}

function detectType(lower: string): string {
  for (const hint of TYPE_HINTS) {
    if (hint.words.some((word) => hasWord(lower, word))) return hint.type;
  }
  return "";
}

function detectCity(lower: string): string {
  for (const alias of Object.keys(CITY_ALIASES).sort((a, b) => b.length - a.length)) {
    if (hasWord(lower, alias)) return CITY_ALIASES[alias];
  }
  return "";
}

function detectAmenities(lower: string): string[] {
  const found: string[] = [];
  for (const hint of AMENITY_HINTS) {
    if (hint.words.some((word) => hasWord(lower, word))) found.push(hint.amenity);
  }
  return found;
}

function detectHighlights(lower: string): string[] {
  const found: string[] = [];
  for (const hint of HIGHLIGHT_HINTS) {
    if (hint.words.some((word) => hasWord(lower, word))) {
      if (!found.includes(hint.label)) found.push(hint.label);
    }
  }
  return found.slice(0, 12);
}

function cleanLines(note: string): string[] {
  return note
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s\-*•]+/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function draftName(lines: string[], type: string, city: string): string {
  const first = lines[0] ?? "";
  if (first.length >= 3 && first.length <= 60 && !/[.!?]$/.test(first)) return first;
  if (type && city) return `${type} in ${city}`;
  if (type) return type;
  if (first.length >= 3) return `${first.slice(0, 57).trim()}…`;
  return "New venue listing";
}

function draftTagline(lines: string[], type: string, city: string, capacity: number | null): string {
  const second = lines[1] ?? "";
  if (second.length >= 8 && second.length <= 90 && second !== lines[0]) return second;
  const bits = [type || "Event venue", city ? `in ${city}` : "", capacity ? `for up to ${capacity} guests` : ""]
    .filter(Boolean)
    .join(" ");
  const tagline = bits.length >= 8 ? bits : `${bits} for events`.trim();
  return tagline.slice(0, 90);
}

function draftDescription(note: string, type: string, capacity: number | null, amenities: string[], highlights: string[]): string {
  const clean = note.replace(/\s+/g, " ").trim();
  let description = clean;
  if (capacity && !new RegExp(`\\b${capacity}\\b`).test(description)) {
    description += ` The space holds up to ${capacity} guests.`;
  }
  if (amenities.length > 0) {
    const missing = amenities.filter((amenity) => !normaliseText(description).includes(normaliseText(amenity)));
    if (missing.length > 0) description += ` Amenities include ${missing.join(", ")}.`;
  }
  if (highlights.length > 0) {
    description += ` Inside the venue: ${highlights.slice(0, 4).join(", ")}.`;
  }
  if (description.length < 40) {
    const fallback = `${type ? `${type} ` : "Event venue "}listed on BookMyVenue. Tell the owner about your event, guest count and setup needs when you send a request.`;
    description = description ? `${description} ${fallback}` : fallback;
  }
  return description.slice(0, 2000).trim();
}

/** Turns a rough owner note into pre-filled listing fields. */
export function draftListingFromNote(note: string): ListingDraft {
  const text = (note ?? "").replace(/\r\n/g, "\n").trim();
  const lines = cleanLines(text);
  const lower = ` ${normaliseText(text)} `;

  const type = detectType(lower);
  const city = detectCity(lower);
  const capacity = detectCapacity(text);
  const price = detectPrice(text);
  const amenitySet = detectAmenities(lower);
  const amenities = AMENITIES.filter((amenity) => amenitySet.includes(amenity));
  // A lawn or garden listing usually has outdoor seating even if the note omits it.
  if (type === "Outdoor lawn" && !amenities.includes("Outdoor seating")) {
    amenities.push("Outdoor seating");
  }
  const highlights = detectHighlights(lower);

  return {
    name: draftName(lines, type, city),
    tagline: draftTagline(lines, type, city, capacity),
    description: draftDescription(text, type, capacity, amenities, highlights),
    type,
    city,
    capacity,
    price,
    amenities,
    highlights,
  };
}
