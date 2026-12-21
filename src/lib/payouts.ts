import { randomUUID } from "node:crypto";
import type { Db } from "./db";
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
 * through its transfer API, and its signed status webhooks reopen a paid row when a
 * transfer fails or is reversed, or cancel it when the guest was already refunded.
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
export async function queuePayout(
  db: Db,
  bookingId: number,
  ownerId: number,
  amount: number,
): Promise<void> {
  if (!Number.isFinite(amount) || amount <= 0) return;
  await db
    .prepare(
      `INSERT INTO payouts (booking_id, owner_id, amount)
       VALUES (?, ?, ?)
       ON CONFLICT (booking_id) DO NOTHING`,
    )
    .run(bookingId, ownerId, Math.round(amount));
}

/** A refunded deposit takes its pending payout back out of the queue. */
export async function cancelPendingPayout(db: Db, bookingId: number): Promise<void> {
  await db
    .prepare("UPDATE payouts SET status = 'cancelled' WHERE booking_id = ? AND status = 'pending'")
    .run(bookingId);
}

export async function listPayouts(db: Db, ownerId: number): Promise<Payout[]> {
  return db
    .prepare("SELECT * FROM payouts WHERE owner_id = ? ORDER BY id DESC")
    .all<Payout>(ownerId);
}

export async function payoutSummary(
  db: Db,
  ownerId: number,
): Promise<{ pending: number; paid: number }> {
  const rows = await db
    .prepare(
      `SELECT status, COALESCE(SUM(amount), 0) AS total
       FROM payouts WHERE owner_id = ? AND status IN ('pending', 'paid')
       GROUP BY status`,
    )
    .all<{ status: PayoutStatus; total: number }>(ownerId);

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
export async function settlePayout(
  db: Db,
  payoutId: number,
  options: { reference?: string; paidBy?: number } = {},
): Promise<{ ok: true; value: PayoutSettlement } | { ok: false; message: string }> {
  const row = await db
    .prepare("SELECT id, status, reference FROM payouts WHERE id = ?")
    .get<{ id: number; status: PayoutStatus; reference: string | null }>(payoutId);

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
    const updated = await db
      .prepare(
        `UPDATE payouts SET status = 'paid', reference = ?, paid_at = datetime('now'), paid_by = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(reference, options.paidBy ?? null, payoutId);

    if (updated.changes === 0) {
      // Another administrator settled it between the read and the write.
      const latest = await db
        .prepare("SELECT status, reference FROM payouts WHERE id = ?")
        .get<{ status: PayoutStatus; reference: string | null }>(payoutId);
      if (latest?.status === "paid") {
        return { ok: true, value: { reference: latest.reference ?? reference, duplicate: true } };
      }
      return { ok: false, message: "That payout could not be settled. Reload the page and try again." };
    }
  } catch (error) {
    if (
      (error as { code?: string }).code === "23505" ||
      (error instanceof Error &&
        error.message.includes("duplicate key value violates unique constraint"))
    ) {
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

export async function getPayoutAccount(db: Db, ownerId: number): Promise<PayoutAccount | null> {
  const row = await db
    .prepare("SELECT * FROM payout_accounts WHERE user_id = ?")
    .get<PayoutAccount>(ownerId);
  return row ?? null;
}

/** Saves one payout account per owner; an invalid value leaves the saved one alone. */
export async function savePayoutAccount(
  db: Db,
  ownerId: number,
  input: PayoutAccountInput,
): Promise<PayoutResult<PayoutAccount>> {
  const parsed = validatePayoutAccount(input);
  if (!parsed.ok) return parsed;
  const details = parsed.value;

  await db.prepare(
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

  return { ok: true, value: (await getPayoutAccount(db, ownerId)) as PayoutAccount };
}

/* ----------------------------------------------------- provider transfers */

export type PayoutEnv = Record<string, string | undefined>;

/** The payout provider for this environment: `demo` (default) or `razorpayx`. */
export function payoutProviderName(env: PayoutEnv = process.env): string {
  return env.PAYOUT_PROVIDER?.trim() || "demo";
}

export type PayoutTransferSummary = { due: number; sent: number; failed: number; skipped: number };

type DuePayout = { id: number; owner_id: number; amount: number };

async function duePayoutRows(db: Db, today: string): Promise<DuePayout[]> {
  return db
    .prepare(
      `SELECT p.id, p.owner_id, p.amount FROM payouts p
       JOIN bookings b ON b.id = p.booking_id
       WHERE p.status = 'pending' AND b.status = 'confirmed' AND b.date < ?
       ORDER BY p.id ASC`,
    )
    .all<DuePayout>(today);
}

/**
 * Sends every due payout once. With the demo provider rows settle locally; with
 * `razorpayx` each payout is created through RazorpayX's Payouts API and the
 * transfer id becomes `payouts.reference`. A failed attempt keeps the row pending
 * and records `last_error`, so the next run can retry. A paid row is never picked
 * again, so a retry cannot pay twice.
 */
export async function transferDuePayouts(
  db: Db,
  options: { today?: string; env?: PayoutEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<PayoutTransferSummary> {
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const env = options.env ?? process.env;
  const provider = payoutProviderName(env);
  const due = await duePayoutRows(db, today);

  if (provider === "demo") {
    const sweep = await settleDuePayouts(db, { today, provider: "demo" });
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
    const account = await getPayoutAccount(db, payout.owner_id);
    if (!account) {
      await recordError.run("The owner has not saved payout details.", payout.id);
      failed += 1;
      continue;
    }

    const owner = await db
      .prepare("SELECT name, email FROM users WHERE id = ?")
      .get<{ name: string; email: string }>(payout.owner_id);
    if (!owner) {
      await recordError.run("The owner account was not found.", payout.id);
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
      await recordError.run(result.message.slice(0, 300), payout.id);
      failed += 1;
      continue;
    }

    if ((await markPaid.run(result.value.id, payout.id)).changes > 0) sent += 1;
    else skipped += 1;
  }

  return { due: due.length, sent, failed, skipped };
}

/* -------------------------------------------------------- payout webhooks */

export const PAYOUT_PROCESSED_EVENT = "payout.processed";
export const PAYOUT_FAILURE_EVENTS = ["payout.failed", "payout.reversed", "payout.rejected"] as const;
export const PAYOUT_HANDLED_EVENTS: readonly string[] = [
  PAYOUT_PROCESSED_EVENT,
  ...PAYOUT_FAILURE_EVENTS,
];

export type PayoutWebhookOutcome = "paid" | "reopened" | "cancelled" | "ignored";

export type PayoutWebhookResult = {
  handled: boolean;
  duplicate: boolean;
  outcome: PayoutWebhookOutcome;
  payoutId: number | null;
};

export type PayoutTransferEvent = {
  type: string;
  transferId: string;
  referenceId?: string | null;
  reason?: string | null;
};

type PayoutMatch = {
  id: number;
  status: PayoutStatus;
  reference: string | null;
  booking_status: string;
  payment_status: string;
  has_refund: number;
};

const PAYOUT_MATCH_SELECT = `
  SELECT p.id, p.status, p.reference, b.status AS booking_status, b.payment_status,
         EXISTS (
           SELECT 1 FROM payments pay WHERE pay.booking_id = p.booking_id AND pay.status = 'refunded'
         ) AS has_refund
  FROM payouts p JOIN bookings b ON b.id = p.booking_id
`;

/**
 * Finds the payout a transfer event belongs to. A paid row is matched by its stored
 * transfer id. When that write was lost, the `bmv-payout-<id>` reference still finds a
 * pending row with no reference; a row owned by a newer transfer is left alone, so a
 * late event for an old transfer cannot reopen it.
 */
async function findPayoutForTransfer(
  db: Db,
  transferId: string,
  referenceId: string | null | undefined,
): Promise<PayoutMatch | null> {
  const byReference = await db
    .prepare(`${PAYOUT_MATCH_SELECT} WHERE p.reference = ?`)
    .get<PayoutMatch>(transferId);
  if (byReference) return byReference;

  const match = /^bmv-payout-(\d+)$/.exec(referenceId ?? "");
  if (!match) return null;
  const byId = await db
    .prepare(`${PAYOUT_MATCH_SELECT} WHERE p.id = ?`)
    .get<PayoutMatch>(Number(match[1]));
  if (!byId || byId.reference !== null) return null;
  return byId;
}

function payoutFailureMessage(type: string, reason: string | null | undefined): string {
  const label =
    type === "payout.reversed"
      ? "Payout was reversed"
      : type === "payout.rejected"
        ? "Payout was rejected"
        : "Payout failed";
  const detail = (reason ?? "").trim();
  return detail ? `${label}: ${detail.slice(0, 200)}` : label;
}

/**
 * Applies one verified RazorpayX payout status event.
 *
 * - `payout.processed` keeps (or marks) the payout `paid` with the transfer id.
 * - `payout.failed`, `payout.reversed` and `payout.rejected` reopen a paid payout to
 *   `pending` with the reason in `last_error`, so the next sweep retries. If the guest
 *   deposit was already refunded (or the booking is cancelled, declined or expired),
 *   the payout is `cancelled` with the reason recorded instead: the refund is kept and
 *   the owner is not paid again for a refunded booking.
 * - Every other event, and any event for a transfer that is not ours or was replaced by
 *   a newer transfer, is acknowledged and ignored.
 *
 * The delivery is appended to `payout_events` with its outcome.
 */
export async function applyPayoutWebhook(
  db: Db,
  event: PayoutTransferEvent,
): Promise<PayoutWebhookResult> {
  const transferId = event.transferId.trim();
  const record = async (payoutId: number | null, outcome: PayoutWebhookOutcome) => {
    await db
      .prepare(
        "INSERT INTO payout_events (transfer_id, event, payout_id, outcome) VALUES (?, ?, ?, ?)",
      )
      .run(transferId, event.type, payoutId, outcome);
  };
  const ignored = (payoutId: number | null = null, duplicate = false): PayoutWebhookResult => ({
    handled: false,
    duplicate,
    outcome: "ignored",
    payoutId,
  });

  if (!transferId || !PAYOUT_HANDLED_EVENTS.includes(event.type)) return ignored();

  const match = await findPayoutForTransfer(db, transferId, event.referenceId);
  if (!match) {
    await record(null, "ignored");
    return ignored();
  }

  if (event.type === PAYOUT_PROCESSED_EVENT) {
    if (match.status === "paid") {
      await record(match.id, "paid");
      return { handled: true, duplicate: true, outcome: "paid", payoutId: match.id };
    }
    if (match.status === "pending") {
      await db
        .prepare(
          `UPDATE payouts SET status = 'paid', reference = ?, paid_at = datetime('now'), last_error = NULL
           WHERE id = ? AND status = 'pending'`,
        )
        .run(transferId, match.id);
      await record(match.id, "paid");
      return { handled: true, duplicate: false, outcome: "paid", payoutId: match.id };
    }
    await record(match.id, "ignored");
    return ignored(match.id);
  }

  // Failure, reversal or rejection of a transfer.
  const base = payoutFailureMessage(event.type, event.reason);
  if (match.status === "pending") {
    // Already owed again; keep the row pending and refresh the reason.
    await db
      .prepare("UPDATE payouts SET last_error = ? WHERE id = ? AND status = 'pending'")
      .run(base.slice(0, 300), match.id);
    await record(match.id, "ignored");
    return ignored(match.id, true);
  }
  if (match.status !== "paid") {
    await record(match.id, "ignored");
    return ignored(match.id);
  }

  const refunded =
    match.payment_status === "refunded" ||
    Boolean(match.has_refund) ||
    ["cancelled", "declined", "expired"].includes(match.booking_status);

  if (refunded) {
    await db
      .prepare(
        `UPDATE payouts SET status = 'cancelled', paid_at = NULL, reference = NULL, last_error = ?
         WHERE id = ? AND status = 'paid'`,
      )
      .run(`${base}. The guest deposit was refunded, so the payout is cancelled.`.slice(0, 300), match.id);
    await record(match.id, "cancelled");
    return { handled: true, duplicate: false, outcome: "cancelled", payoutId: match.id };
  }

  await db
    .prepare(
      `UPDATE payouts SET status = 'pending', paid_at = NULL, reference = NULL, last_error = ?
       WHERE id = ? AND status = 'paid'`,
    )
    .run(base.slice(0, 300), match.id);
  await record(match.id, "reopened");
  return { handled: true, duplicate: false, outcome: "reopened", payoutId: match.id };
}

export type PayoutSweep = { due: number; settled: number };

/**
 * Settles payouts for events that have already happened. Only the demo provider
 * is allowed to move money locally; any other provider reports what is due so an
 * operator settles it through the PSP's transfer API.
 */
export async function settleDuePayouts(
  db: Db,
  options: { today?: string; provider?: string } = {},
): Promise<PayoutSweep> {
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const provider = options.provider?.trim() || process.env.PAYMENT_PROVIDER?.trim() || "demo";

  const due = await db
    .prepare(
      `SELECT p.id FROM payouts p
       JOIN bookings b ON b.id = p.booking_id
       WHERE p.status = 'pending' AND b.status = 'confirmed' AND b.date < ?`,
    )
    .all<{ id: number }>(today);

  if (provider !== "demo") return { due: due.length, settled: 0 };

  const update = db.prepare(
    `UPDATE payouts SET status = 'paid', reference = ?, paid_at = datetime('now')
     WHERE id = ? AND status = 'pending'`,
  );

  const settled = await db.transaction(async () => {
    let count = 0;
    for (const row of due) {
      const result = await update.run(`demo_payout_${randomUUID()}`, row.id);
      if (result.changes > 0) count += 1;
    }
    return count;
  });

  return { due: due.length, settled };
}
