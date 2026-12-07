import type Database from "better-sqlite3";
import { SLOTS } from "./db";
import { refundPayment, settleBookingOnConfirmation } from "./payments";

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

export type BookableVenue = { id: number; capacity: number; price: number; status: string };

export type BookingDraft = { date: string; slot: string; guests: number };

/** A YYYY-MM-DD string for a day that actually exists (rejects 2030-02-31). */
function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function validateBookingRequest(
  draft: BookingDraft,
  venue: BookableVenue,
  now: Date = new Date(),
): Result<BookingDraft> {
  if (!isCalendarDate(draft.date) || draft.date < todayDate(now)) {
    return invalid("Choose today or a future date.");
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
  if (findSlotClash(db, booking.venueId, booking.date, booking.slot)) {
    return invalid("That slot was just taken. Please pick another one.");
  }

  const result = db
    .prepare(
      `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, status, note)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(
      booking.venueId,
      booking.renterId,
      booking.date,
      booking.slot,
      booking.guests,
      booking.total,
      (booking.note ?? "").slice(0, 500),
    );

  if (result.changes === 0) {
    return invalid("That slot was just taken. Please pick another one.");
  }
  return { ok: true, value: Number(result.lastInsertRowid) };
}

export function cancelBooking(
  db: Database.Database,
  bookingId: number,
  renterId: number,
): Result<null> {
  const booking = db
    .prepare("SELECT id, renter_id, status FROM bookings WHERE id = ?")
    .get(bookingId) as { id: number; renter_id: number; status: string } | undefined;

  if (!booking || booking.renter_id !== renterId) return invalid("That booking was not found.");
  if (booking.status !== "pending" && booking.status !== "confirmed") {
    return invalid("Only pending or confirmed bookings can be cancelled.");
  }

  db.transaction(() => {
    db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(bookingId);
    refundPayment(db, bookingId);
  })();
  return { ok: true, value: null };
}

export function respondToBooking(
  db: Database.Database,
  bookingId: number,
  ownerId: number,
  decision: "accept" | "decline",
): Result<"confirmed" | "declined"> {
  const status = decision === "accept" ? "confirmed" : "declined";

  const row = db
    .prepare(
      `SELECT b.id, b.status, b.total FROM bookings b
       JOIN venues v ON v.id = b.venue_id
       WHERE b.id = ? AND v.owner_id = ?`,
    )
    .get(bookingId, ownerId) as { id: number; status: string; total: number } | undefined;

  if (!row) return invalid("That booking was not found.");
  if (row.status !== "pending") return invalid("Only pending requests can be answered.");

  db.transaction(() => {
    db.prepare("UPDATE bookings SET status = ? WHERE id = ?").run(status, bookingId);
    // Accepting a request is the point where the deposit is collected.
    if (status === "confirmed") settleBookingOnConfirmation(db, bookingId, row.total);
  })();

  return { ok: true, value: status };
}

/* ---------------------------------------------------------------- listings */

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
