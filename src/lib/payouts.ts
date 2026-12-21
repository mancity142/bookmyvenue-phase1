import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  createRazorpayxPayout,
  razorpayxCredentials,
  RAZORPAYX_PROVIDER,
} from "./razorpayx";

/**
 * Owner payouts.
 *
 * The marketplace collects a 25% deposit from the guest. The venue is owed the
 * booking total minus the platform commission (`payoutFor`), so every captured
 * deposit queues one payout row. The row stays `pending` until an administrator
 * marks the bank/UPI transfer complete on the admin ledger (or, in the demo, the
 * sweep in `npm run payouts` settles it for past events). A real provider settles
 * through its transfer API; the ledger already holds the amount and the owner.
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
  /** Administrator who marked a manual bank/UPI transfer complete. */
  paid_by: number | null;
  /** Reason the last provider transfer attempt failed; the row stays pending. */
  last_error: string | null;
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

export type PayoutSettlement = { reference: string; duplicate: boolean };

/**
 * Marks one payout complete after an operator has sent the money by bank or UPI.
 *
 * A reference is required only in the sense that it is recorded: an administrator
 * can paste the UTR or leave it blank, in which case a `manual_…` reference is
 * generated so every paid row is still traceable. Marking the same payout twice is
 * a no-op that reports the first settlement, so a double-submitted form is safe.
 */
export function settlePayout(
  db: Database.Database,
  payoutId: number,
  options: { reference?: string; paidBy?: number } = {},
): { ok: true; value: PayoutSettlement } | { ok: false; message: string } {
  const row = db
    .prepare("SELECT id, status, reference FROM payouts WHERE id = ?")
    .get(payoutId) as { id: number; status: PayoutStatus; reference: string | null } | undefined;

  if (!row) return { ok: false, message: "That payout was not found." };
  if (row.status === "paid") {
    return { ok: true, value: { reference: row.reference ?? "", duplicate: true } };
  }
  if (row.status === "cancelled") {
    return { ok: false, message: "That payout was cancelled by a refund, so nothing is owed." };
  }

  const typed = options.reference?.trim().slice(0, 60) ?? "";
  const reference = typed || `manual_${randomUUID()}`;

  try {
    const updated = db
      .prepare(
        `UPDATE payouts SET status = 'paid', reference = ?, paid_at = datetime('now'), paid_by = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(reference, options.paidBy ?? null, payoutId);

    if (updated.changes === 0) {
      // Another administrator settled it between the read and the write.
      const latest = db
        .prepare("SELECT status, reference FROM payouts WHERE id = ?")
        .get(payoutId) as { status: PayoutStatus; reference: string | null } | undefined;
      if (latest?.status === "paid") {
        return { ok: true, value: { reference: latest.reference ?? reference, duplicate: true } };
      }
      return { ok: false, message: "That payout could not be settled. Reload the page and try again." };
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
      return { ok: false, message: "That transfer reference is already recorded on another payout." };
    }
    throw error;
  }

  return { ok: true, value: { reference, duplicate: false } };
}

/* ------------------------------------------------------- payout accounts */

export type PayoutAccount = {
  user_id: number;
  method: "bank" | "upi";
  holder_name: string;
  /** Digits only, with country code, e.g. `919876543210`. */
  phone: string;
  account_number: string | null;
  ifsc: string | null;
  upi_id: string | null;
  updated_at: string;
};

export type PayoutAccountInput = {
  method: string;
  holderName: string;
  phone: string;
  accountNumber: string;
  ifsc: string;
  upiId: string;
};

export type ValidPayoutAccount = Omit<PayoutAccount, "user_id" | "updated_at">;

export type PayoutResult<T> = { ok: true; value: T } | { ok: false; message: string };

const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const UPI_PATTERN = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/;

/** Server-side check for the owner's bank or UPI payout details. */
export function validatePayoutAccount(input: PayoutAccountInput): PayoutResult<ValidPayoutAccount> {
  const method = input.method.trim().toLowerCase();
  if (method !== "bank" && method !== "upi") {
    return { ok: false, message: "Choose bank account or UPI." };
  }

  const holderName = input.holderName.trim();
  if (holderName.length < 2) {
    return { ok: false, message: "Enter the account holder's name." };
  }

  const phone = input.phone.trim().replace(/[\s().-]/g, "").replace(/^\+/, "");
  if (!/^\d{10,15}$/.test(phone)) {
    return { ok: false, message: "Enter a phone number with country code, e.g. +91 98765 43210." };
  }

  if (method === "bank") {
    const accountNumber = input.accountNumber.trim().replace(/[\s-]/g, "");
    if (!/^\d{9,18}$/.test(accountNumber)) {
      return { ok: false, message: "Enter a bank account number of 9 to 18 digits." };
    }
    const ifsc = input.ifsc.trim().toUpperCase();
    if (!IFSC_PATTERN.test(ifsc)) {
      return { ok: false, message: "Enter a valid IFSC code, e.g. HDFC0001234." };
    }
    return {
      ok: true,
      value: {
        method: "bank",
        holder_name: holderName,
        phone,
        account_number: accountNumber,
        ifsc,
        upi_id: null,
      },
    };
  }

  const upiId = input.upiId.trim();
  if (!UPI_PATTERN.test(upiId)) {
    return { ok: false, message: "Enter a valid UPI ID, e.g. name@bank." };
  }
  return {
    ok: true,
    value: {
      method: "upi",
      holder_name: holderName,
      phone,
      account_number: null,
      ifsc: null,
      upi_id: upiId,
    },
  };
}

export function getPayoutAccount(db: Database.Database, ownerId: number): PayoutAccount | null {
  const row = db
    .prepare("SELECT * FROM payout_accounts WHERE user_id = ?")
    .get(ownerId) as PayoutAccount | undefined;
  return row ?? null;
}

/** Saves one payout account per owner; an invalid value leaves the saved one alone. */
export function savePayoutAccount(
  db: Database.Database,
  ownerId: number,
  input: PayoutAccountInput,
): PayoutResult<PayoutAccount> {
  const parsed = validatePayoutAccount(input);
  if (!parsed.ok) return parsed;
  const details = parsed.value;

  db.prepare(
    `INSERT INTO payout_accounts (user_id, method, holder_name, phone, account_number, ifsc, upi_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT (user_id) DO UPDATE SET method = excluded.method,
       holder_name = excluded.holder_name, phone = excluded.phone,
       account_number = excluded.account_number, ifsc = excluded.ifsc,
       upi_id = excluded.upi_id, updated_at = datetime('now')`,
  ).run(
    ownerId,
    details.method,
    details.holder_name,
    details.phone,
    details.account_number,
    details.ifsc,
    details.upi_id,
  );

  return { ok: true, value: getPayoutAccount(db, ownerId) as PayoutAccount };
}

/* ----------------------------------------------------- provider transfers */

export type PayoutEnv = Record<string, string | undefined>;

/** The payout provider for this environment: `demo` (default) or `razorpayx`. */
export function payoutProviderName(env: PayoutEnv = process.env): string {
  return env.PAYOUT_PROVIDER?.trim() || "demo";
}

export type PayoutTransferSummary = { due: number; sent: number; failed: number; skipped: number };

type DuePayout = { id: number; owner_id: number; amount: number };

function duePayoutRows(db: Database.Database, today: string): DuePayout[] {
  return db
    .prepare(
      `SELECT p.id, p.owner_id, p.amount FROM payouts p
       JOIN bookings b ON b.id = p.booking_id
       WHERE p.status = 'pending' AND b.status = 'confirmed' AND b.date < ?
       ORDER BY p.id ASC`,
    )
    .all(today) as DuePayout[];
}

/**
 * Sends every due payout once. With the demo provider rows settle locally; with
 * `razorpayx` each payout is created through RazorpayX's Payouts API and the
 * transfer id becomes `payouts.reference`. A failed attempt keeps the row pending
 * and records `last_error`, so the next run can retry. A paid row is never picked
 * again, so a retry cannot pay twice.
 */
export async function transferDuePayouts(
  db: Database.Database,
  options: { today?: string; env?: PayoutEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<PayoutTransferSummary> {
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const env = options.env ?? process.env;
  const provider = payoutProviderName(env);
  const due = duePayoutRows(db, today);

  if (provider === "demo") {
    const sweep = settleDuePayouts(db, { today, provider: "demo" });
    return { due: sweep.due, sent: sweep.settled, failed: 0, skipped: 0 };
  }
  if (provider !== RAZORPAYX_PROVIDER) {
    return { due: due.length, sent: 0, failed: 0, skipped: due.length };
  }

  const credentials = razorpayxCredentials(env);
  if (!credentials.keyId || !credentials.keySecret || !credentials.accountNumber) {
    throw new Error(
      "Set RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET and RAZORPAYX_ACCOUNT_NUMBER to send payouts.",
    );
  }

  const recordError = db.prepare(
    "UPDATE payouts SET last_error = ? WHERE id = ? AND status = 'pending'",
  );
  const markPaid = db.prepare(
    `UPDATE payouts SET status = 'paid', reference = ?, paid_at = datetime('now'), last_error = NULL
     WHERE id = ? AND status = 'pending'`,
  );

  let sent = 0;
  let failed = 0;
  let skipped = 0;
  for (const payout of due) {
    const account = getPayoutAccount(db, payout.owner_id);
    if (!account) {
      recordError.run("The owner has not saved payout details.", payout.id);
      failed += 1;
      continue;
    }

    const owner = db
      .prepare("SELECT name, email FROM users WHERE id = ?")
      .get(payout.owner_id) as { name: string; email: string } | undefined;
    if (!owner) {
      recordError.run("The owner account was not found.", payout.id);
      failed += 1;
      continue;
    }

    const result = await createRazorpayxPayout({
      payoutId: payout.id,
      amount: payout.amount,
      account,
      owner,
      credentials,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });

    if (!result.ok) {
      recordError.run(result.message.slice(0, 300), payout.id);
      failed += 1;
      continue;
    }

    if (markPaid.run(result.value.id, payout.id).changes > 0) sent += 1;
    else skipped += 1;
  }

  return { due: due.length, sent, failed, skipped };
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
