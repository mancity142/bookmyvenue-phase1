import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { AMENITIES, SLOTS, VENUE_TYPES } from "./db";
import { expireStaleHolds, holdExpiresAt, holdWindowHours } from "./expiry";
import { notifyBookingRequest } from "./notifications";
import { openDepositOnConfirmation, refundPayment } from "./payments";
import { slotLockKeys, type SlotLock, type SlotLocker } from "./slots";

/**
 * Business rules live here rather than inside the server actions so they can be
 * exercised directly by the test suite (see `tests/`). The actions keep the
 * redirects and the UI messages; the rules keep the decisions.
 */
export type Result<T> = { ok: true; value: T } | { ok: false; message: string };

function invalid<T>(message: string): Result<T> {
  return { ok: false, message };
}

/**
 * Only same-site relative paths are safe to redirect to after signing in.
 * `//evil.example` and `/\evil.example` both leave the site even though they
 * start with a slash.
 */
export function safeNextPath(value: string | null | undefined, fallback: string): string {
  if (!value || !value.startsWith("/")) return fallback;
  if (value.startsWith("//") || value.startsWith("/\\")) return fallback;
  return value;
}

export function todayDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function isKnownSlot(slot: string): boolean {
  return SLOTS.some((option) => option.id === slot);
}

/* ---------------------------------------------------------------- accounts */

export type RegistrationDraft = { name: string; email: string; password: string };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateRegistration(draft: RegistrationDraft): Result<RegistrationDraft> {
  if (draft.name.length < 2) return invalid("Enter your full name.");
  if (!EMAIL_PATTERN.test(draft.email)) return invalid("Enter a valid email address.");
  if (draft.password.length < 8) return invalid("Password must be at least 8 characters.");
  return { ok: true, value: draft };
}

export function emailTaken(db: Database.Database, email: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM users WHERE email = ?").get(email.trim().toLowerCase()),
  );
}

/* ---------------------------------------------------------------- bookings */

export type BookableVenue = {
  id: number;
  capacity: number;
  price: number;
  status: string;
  /** Weekday numbers the venue is open; omitted means open every day. */
  openWeekdays?: number[];
};

/** Pseudo-slot a guest can request to hold the whole day as one group. */
export const FULL_DAY_SLOT = "full-day";

/** The three slots a full-day request holds, so the unique index guards every one. */
export const FULL_DAY_SLOTS: string[] = SLOTS.map((slot) => slot.id);

export const CLOSED_DAY_MESSAGE =
  "That venue is closed on this weekday. Pick another date.";

export type BookingDraft = { date: string; slot: string; guests: number };

/** A YYYY-MM-DD string for a day that actually exists (rejects 2030-02-31). */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** JavaScript weekday number for a YYYY-MM-DD date (0 = Sunday, 6 = Saturday). */
export function dateWeekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

/** Parses the stored comma-separated weekday numbers, all seven when empty. */
export function parseOpenWeekdays(value: string | null | undefined): number[] {
  const days = new Set<number>();
  for (const part of (value ?? "").split(",")) {
    if (!part.trim()) continue;
    const day = Number(part.trim());
    if (Number.isInteger(day) && day >= 0 && day <= 6) days.add(day);
  }
  return days.size > 0 ? [...days].sort((a, b) => a - b) : [0, 1, 2, 3, 4, 5, 6];
}

/** Stores the open days as a stable, sorted list of weekday numbers. */
export function formatOpenWeekdays(days: number[]): string {
  return [...new Set(days)].sort((a, b) => a - b).join(",");
}

export function validateOpenWeekdays(values: unknown[]): Result<number[]> {
  const days: number[] = [];
  for (const value of values) {
    const day = typeof value === "string" ? Number(value) : value;
    if (typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6) {
      return invalid("Choose open days from Monday to Sunday.");
    }
    if (!days.includes(day)) days.push(day);
  }
  if (days.length === 0) return invalid("Choose at least one weekday the venue is open.");
  return { ok: true, value: days.sort((a, b) => a - b) };
}

/** True when the venue opens on this date's weekday. */
export function isVenueOpenOn(openWeekdays: string | number[], date: string): boolean {
  const days = Array.isArray(openWeekdays) ? openWeekdays : parseOpenWeekdays(openWeekdays);
  return days.includes(dateWeekday(date));
}

/** True when the venue's saved open days leave this date's weekday closed. */
export function isVenueClosedOn(db: Database.Database, venueId: number, date: string): boolean {
  const row = db.prepare("SELECT open_weekdays FROM venues WHERE id = ?").get(venueId) as
    | { open_weekdays: string }
    | undefined;
  return Boolean(row && !isVenueOpenOn(row.open_weekdays, date));
}

export function validateBookingRequest(
  draft: BookingDraft,
  venue: BookableVenue,
  now: Date = new Date(),
): Result<BookingDraft> {
  if (!isCalendarDate(draft.date) || draft.date < todayDate(now)) {
    return invalid("Choose today or a future date.");
  }
  if (venue.openWeekdays && !venue.openWeekdays.includes(dateWeekday(draft.date))) {
    return invalid(CLOSED_DAY_MESSAGE);
  }
  if (!isKnownSlot(draft.slot)) return invalid("Choose a valid time slot.");
  if (!Number.isFinite(draft.guests) || draft.guests < 1 || draft.guests > venue.capacity) {
    return invalid(`Guest count must be between 1 and ${venue.capacity}.`);
  }
  return { ok: true, value: draft };
}

export function findSlotClash(
  db: Database.Database,
  venueId: number,
  date: string,
  slot: string,
): number | null {
  const row = db
    .prepare(
      `SELECT id FROM bookings
       WHERE venue_id = ? AND date = ? AND slot = ? AND status IN ('pending', 'confirmed')`,
    )
    .get(venueId, date, slot) as { id: number } | undefined;
  return row ? row.id : null;
}

export type NewBooking = {
  venueId: number;
  renterId: number;
  date: string;
  slot: string;
  guests: number;
  total: number;
  note?: string;
};

/**
 * Holds a slot. The pre-check gives a friendly message; the partial unique index
 * (`bookings_live_slot`) is the real guarantee, and `ON CONFLICT DO NOTHING`
 * keeps the insert atomic when two requests land at the same moment.
 */
export function createBookingRequest(
  db: Database.Database,
  booking: NewBooking,
): Result<number> {
  // A stale hold must not block the slot this request is asking for.
  expireStaleHolds(db);

  if (isVenueClosedOn(db, booking.venueId, booking.date)) {
    return invalid(CLOSED_DAY_MESSAGE);
  }

  if (isDateBlocked(db, booking.venueId, booking.date)) {
    return invalid(BLOCKED_DATE_MESSAGE);
  }

  if (findSlotClash(db, booking.venueId, booking.date, booking.slot)) {
    return invalid("That slot was just taken. Please pick another one.");
  }

  const result = db
    .prepare(
      `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status, note, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(
      booking.venueId,
      booking.renterId,
      booking.date,
      booking.slot,
      booking.guests,
      booking.total,
      randomUUID(),
      (booking.note ?? "").slice(0, 500),
      holdExpiresAt(new Date(), holdWindowHours()),
    );

  if (result.changes === 0) {
    return invalid("That slot was just taken. Please pick another one.");
  }
  return { ok: true, value: Number(result.lastInsertRowid) };
}

/* ---------------------------------------------------- multi-slot requests */

export type SlotBookingDraft = { date: string; slots: string[]; guests: number };

/**
 * Expands `full-day` into all three slots, so a full-day hold is one group with one
 * row per slot and the existing partial unique index guards every slot.
 */
function normaliseSlots(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  if (value.includes(FULL_DAY_SLOT)) return [...FULL_DAY_SLOTS];
  const slots = [...new Set(value.filter((slot): slot is string => typeof slot === "string"))];
  return slots.length > 0 ? slots : null;
}

export function validateSlotBooking(
  draft: SlotBookingDraft,
  venue: BookableVenue,
  now: Date = new Date(),
): Result<SlotBookingDraft> {
  if (!isCalendarDate(draft.date) || draft.date < todayDate(now)) {
    return invalid("Choose today or a future date.");
  }
  if (venue.openWeekdays && !venue.openWeekdays.includes(dateWeekday(draft.date))) {
    return invalid(CLOSED_DAY_MESSAGE);
  }

  const slots = normaliseSlots(draft.slots);
  if (!slots) return invalid("Choose at least one time slot.");
  if (slots.length > SLOTS.length) {
    return invalid("A single request can cover at most three slots.");
  }
  if (slots.some((slot) => !isKnownSlot(slot))) return invalid("Choose a valid time slot.");

  if (!Number.isFinite(draft.guests) || draft.guests < 1 || draft.guests > venue.capacity) {
    return invalid(`Guest count must be between 1 and ${venue.capacity}.`);
  }

  return { ok: true, value: { date: draft.date, slots, guests: draft.guests } };
}

export type BookingGroupInput = {
  venueId: number;
  renterId: number;
  date: string;
  slots: string[];
  guests: number;
  /** Price of one slot; each row in the group is priced per slot. */
  price: number;
  note?: string;
};

export type CreatedBookingGroup = {
  groupId: string;
  bookingIds: number[];
  date: string;
  slots: string[];
  guests: number;
  total: number;
};

class SlotTakenError extends Error {}

/**
 * Holds one or more slots for a guest in a single transaction.
 *
 * The optional Redis locker serialises competing requests before they reach SQLite;
 * the partial unique index on `bookings` remains the final guarantee, so a lost lock
 * still cannot double-book. Rows are all-or-nothing: if any slot was taken between
 * the pre-check and the insert, the transaction rolls back and nothing is held.
 */
export async function createBookingGroup(
  db: Database.Database,
  input: BookingGroupInput,
  options: { locker?: SlotLocker; ttlMs?: number } = {},
): Promise<Result<CreatedBookingGroup>> {
  const slots = normaliseSlots(input.slots);
  if (!slots) return invalid("Choose at least one time slot.");

  // Free holds that ran out before deciding whether these slots are still taken.
  expireStaleHolds(db);

  if (isVenueClosedOn(db, input.venueId, input.date)) {
    return invalid(CLOSED_DAY_MESSAGE);
  }

  if (isDateBlocked(db, input.venueId, input.date)) {
    return invalid(BLOCKED_DATE_MESSAGE);
  }

  for (const slot of slots) {
    if (findSlotClash(db, input.venueId, input.date, slot)) {
      return invalid("That slot was just taken. Please pick another one.");
    }
  }

  let lock: SlotLock | null = null;
  if (options.locker) {
    lock = await options.locker.acquire(
      slotLockKeys(input.venueId, input.date, slots),
      options.ttlMs,
    );
    if (!lock) {
      return invalid("Those slots are being booked right now. Please try again in a moment.");
    }
  }

  // Who should hear about this request: the venue's owner.
  const owner = db
    .prepare(
      `SELECT v.owner_id, v.name AS venue_name, u.name AS renter_name
       FROM venues v JOIN users u ON u.id = ?
       WHERE v.id = ?`,
    )
    .get(input.renterId, input.venueId) as
    | { owner_id: number; venue_name: string; renter_name: string }
    | undefined;

  try {
    const groupId = randomUUID();
    const expiresAt = holdExpiresAt(new Date(), holdWindowHours());
    const insert = db.prepare(
      `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status, note, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
       ON CONFLICT DO NOTHING`,
    );

    let bookingIds: number[] = [];
    try {
      bookingIds = db.transaction(() => {
        const ids: number[] = [];
        for (const slot of slots) {
          const result = insert.run(
            input.venueId,
            input.renterId,
            input.date,
            slot,
            input.guests,
            input.price,
            groupId,
            (input.note ?? "").slice(0, 500),
            expiresAt,
          );
          if (result.changes === 0) throw new SlotTakenError();
          ids.push(Number(result.lastInsertRowid));
        }
        // Queue the owner's notification in the same transaction as the hold: either
        // the request and its outbox row both exist, or neither does.
        if (owner) {
          notifyBookingRequest(db, {
            ownerId: owner.owner_id,
            groupId,
            venueName: owner.venue_name,
            renterName: owner.renter_name,
            date: input.date,
            slots,
            guests: input.guests,
            total: input.price * slots.length,
          });
        }
        return ids;
      })();
    } catch (error) {
      if (error instanceof SlotTakenError) {
        return invalid("That slot was just taken. Please pick another one.");
      }
      throw error;
    }

    return {
      ok: true,
      value: {
        groupId,
        bookingIds,
        date: input.date,
        slots,
        guests: input.guests,
        total: input.price * slots.length,
      },
    };
  } finally {
    if (lock && options.locker) await options.locker.release(lock);
  }
}

/**
 * Cancels every live row in the booking group, so a multi-slot request is released
 * as one unit, and refunds each deposit that was taken.
 */
export function cancelBooking(
  db: Database.Database,
  bookingId: number,
  renterId: number,
): Result<null> {
  const booking = db
    .prepare("SELECT id, group_id, renter_id FROM bookings WHERE id = ?")
    .get(bookingId) as { id: number; group_id: string; renter_id: number } | undefined;

  if (!booking || booking.renter_id !== renterId) return invalid("That booking was not found.");

  const group = db
    .prepare("SELECT id, status FROM bookings WHERE group_id = ? AND renter_id = ?")
    .all(booking.group_id, renterId) as { id: number; status: string }[];
  const live = group.filter((row) => row.status === "pending" || row.status === "confirmed");
  if (live.length === 0) {
    return invalid("Only pending or confirmed bookings can be cancelled.");
  }

  db.transaction(() => {
    for (const row of live) {
      db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(row.id);
      refundPayment(db, row.id);
    }
  })();
  return { ok: true, value: null };
}

/**
 * Answers a whole multi-slot request: the owner accepts or declines the group, and
 * every slot in it is settled together.
 */
export function respondToBooking(
  db: Database.Database,
  bookingId: number,
  ownerId: number,
  decision: "accept" | "decline",
): Result<"confirmed" | "declined"> {
  const status = decision === "accept" ? "confirmed" : "declined";

  // An unanswered request that ran out of time is not answerable any more.
  expireStaleHolds(db);

  const row = db
    .prepare(
      `SELECT b.id, b.group_id, b.total FROM bookings b
       JOIN venues v ON v.id = b.venue_id
       WHERE b.id = ? AND v.owner_id = ?`,
    )
    .get(bookingId, ownerId) as { id: number; group_id: string; total: number } | undefined;

  if (!row) return invalid("That booking was not found.");

  const pending = db
    .prepare("SELECT id, total FROM bookings WHERE group_id = ? AND status = 'pending'")
    .all(row.group_id) as { id: number; total: number }[];
  if (pending.length === 0) return invalid("Only pending requests can be answered.");

  db.transaction(() => {
    for (const slot of pending) {
      db.prepare("UPDATE bookings SET status = ? WHERE id = ?").run(status, slot.id);
      // Accepting a request opens each slot's deposit; the guest then pays it.
      if (status === "confirmed") openDepositOnConfirmation(db, slot.id, slot.total);
    }
  })();

  return { ok: true, value: status };
}

/* ---------------------------------------------------------------- listings */

export const BLOCKED_DATE_MESSAGE =
  "That date is blocked by the venue owner. Pick another date.";

/** True when the owner keeps this whole date off the calendar. */
export function isDateBlocked(db: Database.Database, venueId: number, date: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM venue_blocks WHERE venue_id = ? AND date = ?").get(venueId, date),
  );
}

function ownsVenue(db: Database.Database, venueId: number, ownerId: number): boolean {
  const row = db.prepare("SELECT owner_id FROM venues WHERE id = ?").get(venueId) as
    | { owner_id: number }
    | undefined;
  return Boolean(row && row.owner_id === ownerId);
}

/** Blocks one whole date for a venue. Blocking the same date again updates the reason. */
export function blockVenueDate(
  db: Database.Database,
  venueId: number,
  ownerId: number,
  input: { date: string; reason?: string },
  now: Date = new Date(),
): Result<{ date: string }> {
  if (!ownsVenue(db, venueId, ownerId)) return invalid("That venue was not found.");
  if (!isCalendarDate(input.date) || input.date < todayDate(now)) {
    return invalid("Choose today or a future date to block.");
  }

  const reason = (input.reason ?? "").trim().slice(0, 160);
  db.prepare(
    `INSERT INTO venue_blocks (venue_id, date, reason) VALUES (?, ?, ?)
     ON CONFLICT (venue_id, date) DO UPDATE SET reason = excluded.reason`,
  ).run(venueId, input.date, reason);
  return { ok: true, value: { date: input.date } };
}

/** Removes a block, so guests can book the date again. */
export function unblockVenueDate(
  db: Database.Database,
  venueId: number,
  ownerId: number,
  date: string,
): Result<null> {
  if (!ownsVenue(db, venueId, ownerId)) return invalid("That venue was not found.");
  if (!isCalendarDate(date)) return invalid("Choose a valid date.");

  const removed = db
    .prepare("DELETE FROM venue_blocks WHERE venue_id = ? AND date = ?")
    .run(venueId, date);
  if (removed.changes === 0) return invalid("That date is not blocked.");
  return { ok: true, value: null };
}

export type VenueDetailsDraft = {
  name: string;
  tagline: string;
  description: string;
  type: string;
  city: string;
  address: string;
  capacity: number;
  price: number;
  amenities: unknown[];
  /** Weekday numbers (0 = Sunday) the venue is open for booking. */
  openWeekdays: unknown[];
};

export type VenueDetails = Omit<VenueDetailsDraft, "amenities" | "openWeekdays"> & {
  amenities: string[];
  openWeekdays: number[];
};

/** The listing fields a new or edited venue must satisfy. */
export function validateVenueDetails(draft: VenueDetailsDraft): Result<VenueDetails> {
  if (draft.name.length < 3) return invalid("Give your venue a name of at least 3 characters.");
  if (draft.tagline.length < 8) return invalid("Add a one-line tagline (at least 8 characters).");
  if (draft.description.length < 40) {
    return invalid("Describe the space in at least 40 characters.");
  }
  if (!VENUE_TYPES.includes(draft.type as (typeof VENUE_TYPES)[number])) {
    return invalid("Choose a venue type.");
  }
  if (!draft.city) return invalid("Enter the city.");
  if (draft.address.length < 8) return invalid("Enter a full address so guests can find you.");
  if (!Number.isFinite(draft.capacity) || draft.capacity < 1 || draft.capacity > 5000) {
    return invalid("Capacity must be between 1 and 5000.");
  }
  if (!Number.isFinite(draft.price) || draft.price < 500) {
    return invalid("Price per slot must be at least ₹500.");
  }

  const weekdays = validateOpenWeekdays(draft.openWeekdays);
  if (!weekdays.ok) return invalid(weekdays.message);

  const amenities = draft.amenities
    .filter((value): value is string => typeof value === "string")
    .filter((value) => AMENITIES.includes(value as (typeof AMENITIES)[number]));

  return {
    ok: true,
    value: {
      ...draft,
      capacity: Math.round(draft.capacity),
      price: Math.round(draft.price),
      amenities,
      openWeekdays: weekdays.value,
    },
  };
}

export type VenueUpdate = VenueDetailsDraft & {
  /** A new cover photo URL; null or omitted keeps the current one. */
  image?: string | null;
  latitude?: number | null;
  longitude?: number | null;
};

/**
 * Updates a listing for the owner who owns it. The slug never changes, so shared
 * links keep working, and the moderation status stays as it is.
 */
export function updateVenue(
  db: Database.Database,
  venueId: number,
  ownerId: number,
  draft: VenueUpdate,
): Result<{ slug: string }> {
  const venue = db
    .prepare("SELECT id, owner_id, slug FROM venues WHERE id = ?")
    .get(venueId) as { id: number; owner_id: number; slug: string } | undefined;
  if (!venue || venue.owner_id !== ownerId) return invalid("That venue was not found.");

  const valid = validateVenueDetails(draft);
  if (!valid.ok) return invalid(valid.message);
  const details = valid.value;

  db.prepare(
    `UPDATE venues SET name = ?, tagline = ?, description = ?, type = ?, city = ?, address = ?,
                       capacity = ?, price_per_slot = ?, amenities = ?, image = COALESCE(?, image),
                       latitude = ?, longitude = ?, open_weekdays = ?
     WHERE id = ? AND owner_id = ?`,
  ).run(
    details.name,
    details.tagline,
    details.description,
    details.type,
    details.city,
    details.address,
    details.capacity,
    details.price,
    JSON.stringify(details.amenities),
    draft.image ?? null,
    draft.latitude ?? null,
    draft.longitude ?? null,
    formatOpenWeekdays(details.openWeekdays),
    venueId,
    ownerId,
  );

  return { ok: true, value: { slug: venue.slug } };
}

export type VenueViewer = { id: number; role: string } | null;

/** Approved listings are public; anything else is owner/admin only. */
export function canViewVenue(
  venue: { owner_id: number; status: string },
  viewer: VenueViewer,
): boolean {
  if (venue.status === "approved") return true;
  if (!viewer) return false;
  return viewer.role === "admin" || (viewer.role === "owner" && viewer.id === venue.owner_id);
}
