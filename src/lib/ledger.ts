import type { Db } from "./db";
import type { PayoutStatus } from "./payouts";

/**
 * The administrator's master ledger.
 *
 * One row per booking slot: who booked which venue and owner, the booking total,
 * the deposit the platform collected, the commission split and the payout state.
 * Money is never recomputed for display — the payout amount is the row that
 * `queuePayout` wrote at capture time — so the ledger cannot disagree with what
 * the owner studio shows.
 */

export type LedgerRow = {
  booking_id: number;
  group_id: string;
  date: string;
  slot: string;
  booking_status: string;
  payment_status: string;
  total: number;
  deposit: number | null;
  provider: string | null;
  payment_reference: string | null;
  venue_name: string;
  owner_id: number;
  owner_name: string;
  renter_name: string;
  renter_email: string;
  payout_id: number | null;
  payout_amount: number | null;
  payout_status: PayoutStatus | null;
  payout_reference: string | null;
  payout_paid_at: string | null;
  /** Reason the last provider transfer failed, while the payout is still pending. */
  payout_last_error: string | null;
  /** Commission kept on this booking; `null` until a deposit is captured. */
  commission: number | null;
};

const LEDGER_SELECT = `
  SELECT b.id AS booking_id, b.group_id, b.date, b.slot,
         b.status AS booking_status, b.payment_status, b.total,
         p.amount AS deposit, p.provider, p.reference AS payment_reference,
         v.name AS venue_name, v.owner_id,
         o.name AS owner_name, r.name AS renter_name, r.email AS renter_email,
         po.id AS payout_id, po.amount AS payout_amount, po.status AS payout_status,
         po.reference AS payout_reference, po.paid_at AS payout_paid_at,
         po.last_error AS payout_last_error
  FROM bookings b
  JOIN venues v ON v.id = b.venue_id
  JOIN users o ON o.id = v.owner_id
  JOIN users r ON r.id = b.renter_id
  LEFT JOIN payments p ON p.booking_id = b.id
  LEFT JOIN payouts po ON po.booking_id = b.id
  ORDER BY b.date DESC, b.id DESC
  LIMIT ?
`;

type LedgerSqlRow = Omit<LedgerRow, "commission">;

export async function adminLedger(
  db: Db,
  limit = 60,
): Promise<LedgerRow[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 60, 1), 200);
  const rows = await db.prepare(LEDGER_SELECT).all<LedgerSqlRow>(safeLimit);

  return rows.map((row) => ({
    ...row,
    // A payout cancelled by a refund was never earned, so the row shows no split.
    commission:
      row.payout_amount === null || row.payout_status === "cancelled"
        ? null
        : row.total - row.payout_amount,
  }));
}

export type LedgerTotals = {
  /** Booking totals that already have a payout row. */
  gross: number;
  deposits: number;
  commission: number;
  payoutPending: number;
  payoutPaid: number;
};

export async function ledgerTotals(db: Db): Promise<LedgerTotals> {
  const row = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN po.status IN ('pending', 'paid') THEN b.total END), 0) AS gross,
         COALESCE(SUM(CASE WHEN po.status IN ('pending', 'paid') THEN po.amount END), 0) AS owed,
         COALESCE(SUM(CASE WHEN po.status = 'pending' THEN po.amount END), 0) AS pending,
         COALESCE(SUM(CASE WHEN po.status = 'paid' THEN po.amount END), 0) AS paid,
         COALESCE(SUM(CASE WHEN p.status = 'paid' THEN p.amount END), 0) AS deposits
       FROM bookings b
       LEFT JOIN payouts po ON po.booking_id = b.id
       LEFT JOIN payments p ON p.booking_id = b.id`,
    )
    .get<{ gross: number; owed: number; pending: number; paid: number; deposits: number }>();
  if (!row) return { gross: 0, deposits: 0, commission: 0, payoutPending: 0, payoutPaid: 0 };

  return {
    gross: row.gross,
    deposits: row.deposits,
    commission: Math.max(0, row.gross - row.owed),
    payoutPending: row.pending,
    payoutPaid: row.paid,
  };
}
