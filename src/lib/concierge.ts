import type { Db } from "./db";
import { getDb, SLOTS } from "./db";
import { getBlockedDate, getBookedSlots, type Venue } from "./queries";
import { parseVenueQuery, searchVenues } from "./search";
import { isCalendarDate } from "./rules";

/**
 * Event assistant (concierge).
 *
 * A guest describes the event in a sentence or fills the small form: guests,
 * city, budget, date and occasion. The assistant:
 *   1. asks for the missing detail that matters when the plan is too vague
 *      ("How many guests are you planning for?"),
 *   2. ranks matching venues with the plain-English search, and
 *   3. checks live availability for the chosen date (open weekday, owner
 *      block, taken slots) and returns a short list with the free slots.
 *
 * It is a guided, deterministic assistant: same input, same shortlist, no
 * model call and no key.
 */

export const CONCIERGE_LIMIT = 3;

export type ConciergeInput = {
  message?: string;
  city?: string;
  guests?: number;
  budget?: number;
  date?: string;
  type?: string;
  occasion?: string;
};

export type ConciergePick = Venue & {
  match_score: number;
  available: boolean;
  open_slots: string[];
  reasons: string[];
};

export type ConciergePlan = {
  understood: string[];
  questions: string[];
  date: string | null;
  picks: ConciergePick[];
  message: string;
};

function today(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function validFutureDate(value: string | undefined, now: Date): string | null {
  if (!value) return null;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !isCalendarDate(text)) return null;
  return text >= today(now) ? text : null;
}

function slotLabel(id: string): string {
  return SLOTS.find((slot) => slot.id === id)?.label ?? id;
}

function buildReasons(venue: Venue, input: { guests: number | null; city: string | null; budget: number | null; matchedAmenities: string[] }): string[] {
  const reasons: string[] = [];
  if (input.guests) {
    reasons.push(venue.capacity >= input.guests ? `Seats ${venue.capacity} for ${input.guests} guests` : `Seats up to ${venue.capacity} guests`);
  } else {
    reasons.push(`Seats up to ${venue.capacity} guests`);
  }
  reasons.push(`In ${venue.city}`);
  reasons.push(`₹${venue.price.toLocaleString("en-IN")} per slot`);
  if (input.matchedAmenities.length > 0) {
    reasons.push(`Has ${input.matchedAmenities.slice(0, 3).join(", ")}`);
  } else if (venue.highlights.length > 0) {
    reasons.push(`Includes ${venue.highlights[0].toLowerCase()}`);
  }
  if (venue.rating !== null && venue.review_count > 0) {
    reasons.push(`Rated ${venue.rating.toFixed(1)} from ${venue.review_count} review${venue.review_count === 1 ? "" : "s"}`);
  }
  return reasons;
}

/** Builds a shortlist with availability from a short request. */
export async function planEvent(
  input: ConciergeInput,
  database?: Db,
  now: Date = new Date(),
): Promise<ConciergePlan> {
  const db = database ?? (await getDb());
  const message = (input.message ?? "").trim();
  const intent = parseVenueQuery(message);

  const city = (input.city ?? "").trim() || intent.city;
  const guests =
    Number.isFinite(input.guests) && Number(input.guests) > 0
      ? Math.floor(Number(input.guests))
      : intent.minCapacity;
  const budget =
    Number.isFinite(input.budget) && Number(input.budget) > 0
      ? Math.floor(Number(input.budget))
      : intent.maxPrice;
  const type = (input.type ?? "").trim();
  const occasion = (input.occasion ?? "").trim();

  const rawDate = (input.date ?? "").trim();
  const date = validFutureDate(rawDate, now);

  const questions: string[] = [];
  if (rawDate && !date) {
    questions.push("Choose today or a future date in YYYY-MM-DD format so I can check availability.");
  }
  if (!guests) questions.push("How many guests are you planning for?");
  if (!city && !budget) questions.push("Which city are you looking in, or what is your budget per slot?");
  if (!message && !type && !occasion) {
    questions.push("What kind of event is it — a wedding, a party, a meeting or a workshop?");
  }
  if (guests && guests > 5000) questions.push("Our listings hold up to 5000 guests. Enter a smaller guest count.");

  const understood: string[] = [];
  if (guests) understood.push(`${guests}+ guests`);
  if (city) understood.push(city);
  if (budget) understood.push(`up to ₹${budget.toLocaleString("en-IN")} per slot`);
  if (type) understood.push(type);
  if (occasion) understood.push(occasion);
  if (date) understood.push(date);
  for (const amenity of intent.amenities.slice(0, 3)) understood.push(amenity);
  for (const vibe of intent.occasions.slice(0, 2)) understood.push(vibe);

  const tooVague = !guests || guests > 5000 || (!city && !budget && !message && !type && !occasion);
  if (tooVague) {
    return {
      understood,
      questions,
      date,
      picks: [],
      message: "Tell me a little more and I will shortlist spaces for you.",
    };
  }

  // A shortlist needs a city, budget or a described plan; guests alone is enough
  // to start when the sentence names an occasion or venue type.
  const q = message || [type, occasion, city].filter(Boolean).join(" ");
  const search = await searchVenues(
    {
      q,
      city: city ?? undefined,
      type: type || undefined,
      capacity: guests,
      maxPrice: budget ?? 0,
      sort: "recommended",
    },
    db,
  );

  const candidates = search.venues.slice(0, 12);
  const picks: ConciergePick[] = [];

  for (const venue of candidates) {
    let openSlots: string[] = [];
    let available = true;
    if (date) {
      const closed = !venue.open_weekdays.includes(new Date(`${date}T00:00:00Z`).getUTCDay());
      const blocked = Boolean(await getBlockedDate(venue.id, date, db));
      const taken = new Set(
        (await getBookedSlots(venue.id, date, db))
          .filter((row) => row.date === date)
          .map((row) => row.slot),
      );
      openSlots = closed || blocked ? [] : SLOTS.map((slot) => slot.id).filter((id) => !taken.has(id));
      available = openSlots.length > 0;
      if (!available) continue;
    }

    const matchedAmenities = intent.amenities.filter((amenity) => venue.amenities.includes(amenity));
    picks.push({
      ...venue,
      match_score: "match_score" in venue ? Number((venue as Venue & { match_score: number }).match_score) : 0,
      available,
      open_slots: openSlots,
      reasons: buildReasons(venue, { guests: guests ?? null, city: city ?? null, budget: budget ?? null, matchedAmenities }),
    });
    if (picks.length >= CONCIERGE_LIMIT) break;
  }

  let reply: string;
  if (picks.length === 0) {
    reply = date
      ? "No matching venue is free on that date. Try another date, a higher budget or fewer guests."
      : "No venue matches those details yet. Try a higher budget, fewer guests or another city.";
  } else {
    const free = date ? ` with free slots on ${date}` : "";
    reply = `Here ${picks.length === 1 ? "is 1 space" : `are ${picks.length} spaces`} that fit your plan${free}.`;
  }

  if (date && picks.length > 0) {
    // Make the free slots easy to read in the reply sentence.
    const first = picks[0];
    if (first.open_slots.length > 0) {
      reply += ` ${first.name} has ${first.open_slots.map(slotLabel).join(", ")} open.`;
    }
  }

  return { understood, questions, date, picks, message: reply };
}
