import type { Db } from "./db";
import { cosineSimilarity, embedText, normaliseText } from "./semantic";

/**
 * Trust and safety checks.
 *
 * - Contact details in a booking note: phone numbers, email addresses, links
 *   and UPI-style handles are refused so guests and owners keep bookings and
 *   payments on the platform.
 * - Cancellation / no-show risk: a 0–100 score from lead time, account age,
 *   guest history, deposit state and booking value, with plain reasons so an
 *   owner can decide whether to ask for a stricter policy or a reminder.
 * - Duplicate listings: the same name, almost the same name in the same city,
 *   or a near-identical description is flagged for moderators before approval.
 */

export const CONTACT_INFO_MESSAGE =
  "Remove phone numbers, email addresses or links from the note. Keep messages and payments on BookMyVenue.";

export type ContactMatch = { type: "phone" | "email" | "link"; value: string };

const EMAIL_PATTERN = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g;
const LINK_PATTERN = /\b(?:https?:\/\/|www\.)[^\s,;]+/gi;
const DOMAIN_PATTERN = /\b[a-z0-9-]+\.(?:com|in|net|org|io|co|app|xyz)(?:\b|\/)/gi;
const PHONE_PATTERN = /(?<!\d)(?:\+?91[\s.-]?)?[6-9]\d{2}[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/g;

/** Finds phone numbers, email addresses, links and UPI-style handles in free text. */
export function findContactInfo(text: string): ContactMatch[] {
  const value = (text ?? "").trim();
  if (!value) return [];
  const matches: ContactMatch[] = [];
  const seen = new Set<string>();
  const add = (type: ContactMatch["type"], raw: string) => {
    const clean = raw.trim().replace(/[.)]+$/, "");
    const key = `${type}:${clean.toLowerCase()}`;
    if (!clean || seen.has(key)) return;
    seen.add(key);
    matches.push({ type, value: clean });
  };

  for (const match of value.matchAll(EMAIL_PATTERN)) add("email", match[0]);
  const emailSpans = [...value.matchAll(EMAIL_PATTERN)].map((match) => match[0]);

  for (const match of value.matchAll(LINK_PATTERN)) {
    const raw = match[0];
    if (emailSpans.some((email) => raw.includes(email))) continue;
    add("link", raw);
  }
  for (const match of value.matchAll(DOMAIN_PATTERN)) {
    const raw = match[0];
    if (emailSpans.some((email) => email.includes(raw.replace(/\/$/, "")))) continue;
    add("link", raw);
  }
  for (const match of value.matchAll(PHONE_PATTERN)) add("phone", match[0]);

  return matches;
}

/** Message to show when a booking note contains contact details, else null. */
export function noteContactProblem(note: string | null | undefined): string | null {
  return findContactInfo(note ?? "").length > 0 ? CONTACT_INFO_MESSAGE : null;
}

/* ------------------------------------------------------------------- risk */

export type RiskBand = "low" | "medium" | "high";

export type GuestHistory = {
  priorLive: number;
  priorCancelled: number;
  priorExpired: number;
  accountAgeDays: number | null;
};

export type BookingRiskInput = {
  createdAt: string;
  date: string;
  total: number;
  status: string;
  paymentStatus?: string;
  now?: Date;
  guest?: GuestHistory;
};

export type RiskAssessment = {
  score: number;
  band: RiskBand;
  reasons: string[];
};

function parseUtc(value: string | null | undefined): Date | null {
  if (!value) return null;
  const text = value.trim().replace(" ", "T");
  const date = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * Risk score for one booking or request. Higher means more likely to cancel
 * or not show. Fixed factors, clamped to 0–100; 60+ is high, 30+ is medium.
 */
export function bookingRisk(input: BookingRiskInput): RiskAssessment {
  const now = input.now ?? new Date();
  let score = 0;
  const reasons: string[] = [];

  const created = parseUtc(input.createdAt);
  const eventDate = parseUtc(`${input.date}T00:00:00Z`);
  if (eventDate) {
    const daysToEvent = Math.round((eventDate.getTime() - now.getTime()) / 86400000);
    if (daysToEvent >= 0 && daysToEvent < 3) {
      score += 15;
      reasons.push("Event is within 3 days");
    }
    if (created) {
      const lead = Math.round((eventDate.getTime() - created.getTime()) / 86400000);
      if (lead > 45) {
        score += 10;
        reasons.push("Booked more than 45 days ahead");
      }
    }
  }

  const guest = input.guest;
  if (guest) {
    if (guest.accountAgeDays !== null && guest.accountAgeDays < 7) {
      score += 15;
      reasons.push("New guest account");
    } else if (guest.accountAgeDays !== null && guest.accountAgeDays < 30) {
      score += 8;
      reasons.push("Account is less than 30 days old");
    }
    const cancelled = guest.priorCancelled + guest.priorExpired;
    if (cancelled > 0) {
      score += Math.min(36, cancelled * 12);
      reasons.push(`Guest has ${cancelled} cancelled or expired request${cancelled === 1 ? "" : "s"}`);
    }
    if (guest.priorLive > 0) {
      score -= Math.min(15, guest.priorLive * 5);
      reasons.push(`Guest has ${guest.priorLive} earlier booking${guest.priorLive === 1 ? "" : "s"}`);
    } else if (cancelled === 0) {
      score += 10;
      reasons.push("No booking history on this account");
    }
  }

  if (input.status === "confirmed") {
    if (input.paymentStatus === "paid") {
      score -= 10;
      reasons.push("Deposit paid");
    } else if (input.paymentStatus === "unpaid" || input.paymentStatus === "authorised") {
      score += 15;
      reasons.push("Deposit not collected yet");
    }
  }

  if (input.total >= 100000) {
    score += 10;
    reasons.push("High-value booking");
  }

  const finalScore = clampScore(score);
  const band: RiskBand = finalScore >= 60 ? "high" : finalScore >= 30 ? "medium" : "low";
  return { score: finalScore, band, reasons };
}

/** Counts a guest's other bookings and account age for the risk score. */
export async function guestHistory(
  db: Db,
  renterId: number,
  excludeGroupId: string,
  now: Date = new Date(),
): Promise<GuestHistory> {
  const row = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status IN ('pending', 'confirmed') THEN 1 ELSE 0 END), 0) AS prior_live,
         COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) AS prior_cancelled,
         COALESCE(SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END), 0) AS prior_expired
       FROM bookings
       WHERE renter_id = ? AND group_id <> ?`,
    )
    .get<{ prior_live: number; prior_cancelled: number; prior_expired: number }>(renterId, excludeGroupId);

  const account = await db
    .prepare("SELECT created_at FROM users WHERE id = ?")
    .get<{ created_at: string }>(renterId);
  const created = parseUtc(account?.created_at);
  const accountAgeDays = created ? Math.max(0, Math.floor((now.getTime() - created.getTime()) / 86400000)) : null;

  return {
    priorLive: Number(row?.prior_live ?? 0),
    priorCancelled: Number(row?.prior_cancelled ?? 0),
    priorExpired: Number(row?.prior_expired ?? 0),
    accountAgeDays,
  };
}

export type RiskBooking = {
  groupId: string;
  renterId: number;
  createdAt: string;
  date: string;
  total: number;
  status: string;
  paymentStatus: string;
};

/** Risk score for a booking group, including the guest's history. */
export async function assessBookingRisk(
  db: Db,
  booking: RiskBooking,
  now: Date = new Date(),
): Promise<RiskAssessment> {
  const guest = await guestHistory(db, booking.renterId, booking.groupId, now);
  return bookingRisk({
    createdAt: booking.createdAt,
    date: booking.date,
    total: booking.total,
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    guest,
    now,
  });
}

/* ------------------------------------------------------------- duplicates */

const NAME_STOPWORDS = new Set(["the", "and", "of", "a", "an", "for", "at", "in"]);

function nameTokens(name: string): Set<string> {
  return new Set(
    normaliseText(name)
      .match(/[a-z0-9]+/g)
      ?.filter((token) => token.length > 1 && !NAME_STOPWORDS.has(token)) ?? [],
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / (a.size + b.size - shared);
}

export type VenueSummary = {
  id: number;
  name: string;
  city: string;
  description: string;
  status?: string;
};

export type DuplicateMatch = {
  id: number;
  name: string;
  city: string;
  status: string;
  score: number;
  reason: string;
};

/** Other listings that look like the same venue, strongest match first. */
export function likelyDuplicates(
  target: VenueSummary,
  others: VenueSummary[],
  limit = 3,
): DuplicateMatch[] {
  const targetName = normaliseText(target.name);
  const targetTokens = nameTokens(target.name);
  const targetDescription = embedText(target.description ?? "");
  const matches: DuplicateMatch[] = [];

  for (const other of others) {
    if (other.id === target.id) continue;
    const otherName = normaliseText(other.name);
    const sameCity = normaliseText(other.city) === normaliseText(target.city);
    const nameScore = jaccard(targetTokens, nameTokens(other.name));
    const descriptionScore = cosineSimilarity(targetDescription, embedText(other.description ?? ""));

    let score = 0;
    let reason = "";
    if (targetName && targetName === otherName) {
      score = 1;
      reason = "Same name";
    } else if (sameCity && nameScore >= 0.8) {
      score = Math.round(nameScore * 100) / 100;
      reason = "Nearly the same name in the same city";
    } else if (descriptionScore >= 0.9) {
      score = Math.round(descriptionScore * 100) / 100;
      reason = "Very similar description";
    }
    if (score > 0) {
      matches.push({
        id: other.id,
        name: other.name,
        city: other.city,
        status: other.status ?? "approved",
        score,
        reason,
      });
    }
  }

  return matches.sort((a, b) => b.score - a.score || a.id - b.id).slice(0, Math.max(0, limit));
}

/** Finds possible duplicates for a venue among every listing in the database. */
export async function duplicatesForVenue(
  db: Db,
  venue: VenueSummary,
  limit = 3,
): Promise<DuplicateMatch[]> {
  const others = await db
    .prepare("SELECT id, name, city, description, status FROM venues WHERE id <> ?")
    .all<VenueSummary>(venue.id);
  return likelyDuplicates(venue, others, limit);
}
