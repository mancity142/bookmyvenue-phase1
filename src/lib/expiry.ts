import type Database from "better-sqlite3";
import { refundPayment } from "./payments";

/**
 * Hold expiry.
 *
 * A pending request reserves a venue + date + slot through the partial unique index
 * (`bookings_live_slot`), which is exactly what makes double booking impossible. The
 * flip side is that a request nobody answers would reserve that slot forever. Every
 * pending row therefore carries an `expires_at` deadline; once it passes, this module
 * releases the hold, refunds any deposit that was collected against it, and moves the
 * row to `expired`, which the unique index ignores.
 *
 * The sweep runs from the booking and answering paths (so a slot is never blocked by
 * a stale hold) and from `npm run expire-holds` for a scheduler.
 */

/** Default hold window: two days for an owner to answer a request. */
export const HOLD_HOURS = 48;

/** Rows released per sweep, so one run cannot lock the database for long. */
export const SWEEP_GROUP_LIMIT = 500;

export function holdWindowHours(env: Record<string, string | undefined> = process.env): number {
  const configured = Number(env.BOOKING_HOLD_HOURS);
  return Number.isFinite(configured) && configured > 0 ? configured : HOLD_HOURS;
}

/** SQLite's `datetime()` format in UTC, so string comparisons stay chronological. */
export function sqlTimestamp(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

/** The deadline for a request created at `now`. */
export function holdExpiresAt(now: Date = new Date(), hours = HOLD_HOURS): string {
  return sqlTimestamp(new Date(now.getTime() + hours * 60 * 60 * 1000));
}

export type HoldSweep = {
  /** Booking groups whose live rows were released. */
  groups: number;
  /** Individual rows moved to `expired`. */
  expired: number;
  /** Deposits refunded because their hold expired. */
  refunded: number;
  /** Ids moved out of `pending`, oldest deadline first. */
  bookingIds: number[];
};

/**
 * Releases every pending hold whose deadline has passed.
 *
 * Whole groups are expired together, matching how a request is accepted or cancelled,
 * and each row is claimed with `WHERE status = 'pending'` so two concurrent sweeps can
 * never release or refund the same row twice. Safe to call on every booking attempt:
 * the lookup is covered by the `bookings_hold_expiry` partial index.
 */
export function expireStaleHolds(
  db: Database.Database,
  options: { now?: Date; limit?: number } = {},
): HoldSweep {
  const deadline = sqlTimestamp(options.now ?? new Date());
  const sweep: HoldSweep = { groups: 0, expired: 0, refunded: 0, bookingIds: [] };

  const groups = db
    .prepare(
      `SELECT DISTINCT group_id FROM bookings
       WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?
       ORDER BY expires_at
       LIMIT ?`,
    )
    .all(deadline, options.limit ?? SWEEP_GROUP_LIMIT) as { group_id: string }[];

  if (groups.length === 0) return sweep;

  const staleRows = db.prepare(
    `SELECT id FROM bookings
     WHERE group_id = ? AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
  );
  const claim = db.prepare("UPDATE bookings SET status = 'expired' WHERE id = ? AND status = 'pending'");

  db.transaction(() => {
    for (const group of groups) {
      let released = 0;
      for (const row of staleRows.all(group.group_id, deadline) as { id: number }[]) {
        // A concurrent sweep may have claimed this row between the select and here.
        if (claim.run(row.id).changes === 0) continue;
        if (refundDeposit(db, row.id)) sweep.refunded += 1;
        sweep.bookingIds.push(row.id);
        released += 1;
      }
      if (released > 0) sweep.groups += 1;
      sweep.expired += released;
    }
  })();

  return sweep;
}

/** Refunds the deposit on an expired hold, if one was ever collected. */
function refundDeposit(db: Database.Database, bookingId: number): boolean {
  const collected = db
    .prepare("SELECT 1 FROM payments WHERE booking_id = ? AND status <> 'refunded'")
    .get(bookingId);
  if (!collected) return false;
  refundPayment(db, bookingId);
  return true;
}
