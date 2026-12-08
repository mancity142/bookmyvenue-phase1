import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

/**
 * Owner payouts.
 *
 * The marketplace collects a 25% deposit from the guest. The venue is owed the
 * booking total minus the platform fee (`payoutFor`), so every captured deposit
 * queues one payout row. The row is `pending` until the booking date has passed
 * and the sweep in `npm run payouts` settles it; for the demo provider the sweep
 * marks it `paid` locally, and a real provider settles it through its transfer
 * API (the ledger already holds the amount and the owner).
 *
 * Transactions are recorded here rather than recomputed on every page load so
 * the owner studio and the admin view read one source of truth.
 */
export const PAYOUT_STATUSES = ["pending", "paid", "cancelled"] as const;

export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

export type Payout = {
  id: number;
  booking_id: number;
  owner_id: number;
  amount: number;
  status: PayoutStatus;
  reference: string | null;
  created_at: string;
  paid_at: string | null;
};

/** Queues the venue's share exactly once per booking. */
export function queuePayout(
  db: Database.Database,
  bookingId: number,
  ownerId: number,
  amount: number,
): void {
  if (!Number.isFinite(amount) || amount <= 0) return;
  db.prepare(
    `INSERT INTO payouts (booking_id, owner_id, amount)
     VALUES (?, ?, ?)
     ON CONFLICT (booking_id) DO NOTHING`,
  ).run(bookingId, ownerId, Math.round(amount));
}

/** A refunded deposit takes its pending payout back out of the queue. */
export function cancelPendingPayout(db: Database.Database, bookingId: number): void {
  db.prepare(
    "UPDATE payouts SET status = 'cancelled' WHERE booking_id = ? AND status = 'pending'",
  ).run(bookingId);
}

export function listPayouts(db: Database.Database, ownerId: number): Payout[] {
  return db
    .prepare("SELECT * FROM payouts WHERE owner_id = ? ORDER BY id DESC")
    .all(ownerId) as Payout[];
}

export function payoutSummary(
  db: Database.Database,
  ownerId: number,
): { pending: number; paid: number } {
  const rows = db
    .prepare(
      `SELECT status, COALESCE(SUM(amount), 0) AS total
       FROM payouts WHERE owner_id = ? AND status IN ('pending', 'paid')
       GROUP BY status`,
    )
    .all(ownerId) as { status: PayoutStatus; total: number }[];

  const totals = { pending: 0, paid: 0 };
  for (const row of rows) {
    if (row.status === "pending") totals.pending = row.total;
    if (row.status === "paid") totals.paid = row.total;
  }
  return totals;
}

export type PayoutSweep = { due: number; settled: number };

/**
 * Settles payouts for events that have already happened. Only the demo provider
 * is allowed to move money locally; any other provider reports what is due so an
 * operator settles it through the PSP's transfer API.
 */
export function settleDuePayouts(
  db: Database.Database,
  options: { today?: string; provider?: string } = {},
): PayoutSweep {
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const provider = options.provider?.trim() || process.env.PAYMENT_PROVIDER?.trim() || "demo";

  const due = db
    .prepare(
      `SELECT p.id FROM payouts p
       JOIN bookings b ON b.id = p.booking_id
       WHERE p.status = 'pending' AND b.status = 'confirmed' AND b.date < ?`,
    )
    .all(today) as { id: number }[];

  if (provider !== "demo") return { due: due.length, settled: 0 };

  const update = db.prepare(
    `UPDATE payouts SET status = 'paid', reference = ?, paid_at = datetime('now')
     WHERE id = ? AND status = 'pending'`,
  );

  const settled = db.transaction(
    () =>
      due.filter((row) => update.run(`demo_payout_${randomUUID()}`, row.id).changes > 0).length,
  )();

  return { due: due.length, settled };
}
