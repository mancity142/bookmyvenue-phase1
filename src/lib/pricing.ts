import type { Db } from "./db";

/**
 * Dynamic pricing guidance for venue owners.
 *
 * The suggested rate starts from the owner's listed price per slot and applies
 * fixed, explainable adjustments for the weekday, season, lead time, demand at
 * the venue and known auspicious wedding dates. The factor is clamped between
 * 0.75 and 1.30 and the result is rounded to the nearest ₹500. Nothing here
 * changes what a guest is charged; it is advice shown in the owner studio.
 */

export type PriceSuggestion = {
  date: string;
  basePrice: number;
  suggestedPrice: number;
  factor: number;
  changePercent: number;
  reasons: string[];
};

/**
 * Auspicious wedding dates for the coming season (muhurat dates). Kept as a
 * small fixed calendar so suggestions are deterministic and testable.
 */
export const AUSPICIOUS_DATES = new Set([
  "2027-01-22",
  "2027-02-07",
  "2027-02-11",
  "2027-02-18",
  "2027-03-05",
  "2027-03-17",
  "2027-04-15",
  "2027-05-13",
  "2027-11-20",
  "2027-11-26",
  "2027-12-10",
  "2027-12-17",
]);

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const MAX_FACTOR = 1.3;
const MIN_FACTOR = 0.75;
const MIN_PRICE = 500;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function parseDate(date: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null;
  return parsed;
}

export function addDays(date: string, days: number): string {
  const parsed = parseDate(date) ?? new Date();
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  const start = parseDate(from);
  const end = parseDate(to);
  if (!start || !end) return 0;
  return Math.round((end.getTime() - start.getTime()) / 86400000);
}

export function isAuspiciousDate(date: string): boolean {
  return AUSPICIOUS_DATES.has(date);
}

export type PriceFactors = {
  weekday: number;
  season: number;
  leadTime: number;
  demand: number;
  auspicious: number;
};

/** The individual adjustments behind a suggestion, before clamping. */
export function priceFactors(date: string, options: { now?: Date; demand?: number } = {}): PriceFactors {
  const parsed = parseDate(date);
  if (!parsed) return { weekday: 0, season: 0, leadTime: 0, demand: 0, auspicious: 0 };

  const weekdayNumber = parsed.getUTCDay();
  const weekday =
    weekdayNumber === 6 ? 0.15 : weekdayNumber === 5 ? 0.08 : weekdayNumber === 0 ? 0.05 : 0;

  // November to February is the wedding and event season; the monsoon (June to
  // September) is quieter for outdoor spaces.
  const month = parsed.getUTCMonth() + 1;
  const season = [11, 12, 1, 2].includes(month) ? 0.1 : [6, 7, 8, 9].includes(month) ? -0.1 : 0;

  const now = options.now ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const lead = daysBetween(today, date);
  const leadTime = lead < 0 ? 0 : lead <= 6 ? 0.1 : lead <= 20 ? 0.04 : lead > 60 ? -0.06 : 0;

  const demandCount = Math.max(0, Math.floor(options.demand ?? 0));
  const demand =
    demandCount >= 6 ? 0.12 : demandCount >= 3 ? 0.06 : demandCount >= 1 ? 0.02 : -0.1;

  const auspicious = AUSPICIOUS_DATES.has(date) ? 0.12 : 0;

  return { weekday, season, leadTime, demand, auspicious };
}

/** Suggested rate for one listing on one date. */
export function suggestPrice(
  basePrice: number,
  date: string,
  options: { now?: Date; demand?: number } = {},
): PriceSuggestion {
  const base = Number.isFinite(basePrice) && basePrice > 0 ? basePrice : MIN_PRICE;
  const parsed = parseDate(date);
  const factors = priceFactors(date, options);
  const raw = 1 + factors.weekday + factors.season + factors.leadTime + factors.demand + factors.auspicious;
  const factor = Math.round(clamp(raw, MIN_FACTOR, MAX_FACTOR) * 1000) / 1000;
  const suggestedPrice = Math.max(MIN_PRICE, Math.round((base * factor) / 500) * 500);
  const changePercent = Math.round(((suggestedPrice - base) / base) * 1000) / 10;

  const reasons: string[] = [];
  if (!parsed) {
    reasons.push("Enter a valid date");
  } else {
    if (factors.weekday !== 0) reasons.push(`${WEEKDAY_NAMES[parsed.getUTCDay()]} demand`);
    if (factors.season > 0) {
      reasons.push(`${MONTH_NAMES[parsed.getUTCMonth()]} wedding season`);
    } else if (factors.season < 0) {
      reasons.push(`${MONTH_NAMES[parsed.getUTCMonth()]} monsoon lull`);
    }
    const now = options.now ?? new Date();
    const lead = daysBetween(now.toISOString().slice(0, 10), date);
    if (factors.leadTime > 0) reasons.push(`Short notice (${lead} day${lead === 1 ? "" : "s"} away)`);
    if (factors.leadTime < 0) reasons.push("Early booking discount");
    if (factors.auspicious > 0) reasons.push("Auspicious wedding date");
    const demandCount = Math.max(0, Math.floor(options.demand ?? 0));
    if (demandCount >= 3) reasons.push(`High demand (${demandCount} live bookings nearby)`);
    else if (demandCount >= 1) {
      reasons.push(`Some demand (${demandCount} live booking${demandCount === 1 ? "" : "s"} nearby)`);
    } else reasons.push("Quiet week at this venue");
    if (raw > MAX_FACTOR) reasons.push("Capped at +30%");
    if (raw < MIN_FACTOR) reasons.push("Capped at -25%");
  }

  return { date, basePrice: base, suggestedPrice, factor, changePercent, reasons };
}

/** Live bookings at a venue in the window around a date. */
export async function demandNear(
  db: Db,
  venueId: number,
  date: string,
  windowDays = 3,
): Promise<number> {
  const from = addDays(date, -windowDays);
  const to = addDays(date, windowDays);
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM bookings
       WHERE venue_id = ? AND status IN ('pending', 'confirmed') AND date BETWEEN ? AND ?`,
    )
    .get<{ n: number }>(venueId, from, to);
  return Number(row?.n ?? 0);
}

export type ForecastVenue = {
  id: number;
  price: number;
  open_weekdays?: number[];
};

/**
 * Suggestions for the next open days of a venue, so the owner can price a
 * weekend, a festival date or a quiet weekday.
 */
export async function venuePricingForecast(
  db: Db,
  venue: ForecastVenue,
  now: Date = new Date(),
  count = 5,
): Promise<PriceSuggestion[]> {
  const openDays = venue.open_weekdays ?? [0, 1, 2, 3, 4, 5, 6];
  const today = now.toISOString().slice(0, 10);
  const suggestions: PriceSuggestion[] = [];
  for (let offset = 0; suggestions.length < count && offset < 21; offset += 1) {
    const date = addDays(today, offset);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (!openDays.includes(weekday)) continue;
    const demand = await demandNear(db, venue.id, date);
    suggestions.push(suggestPrice(venue.price, date, { now, demand }));
  }
  return suggestions;
}
