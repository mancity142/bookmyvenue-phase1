import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Db } from "./db";
import { cancelPendingPayout, queuePayout } from "./payouts";
import type { Result } from "./rules";
import { commissionBps, DEFAULT_COMMISSION_BPS } from "./settings";

/**
 * Deposit slice of Phase 2.
 *
 * The marketplace takes a 25% deposit when an owner confirms a booking and refunds it
 * when the guest cancels. The platform keeps a flat commission on the booking total,
 * set by an administrator in `settings` (0% until they change it). The rules are
 * provider agnostic:
 *
 * - `demo` (the default) captures the deposit locally, so the seeded app works with
 *   no keys and no network.
 * - Any real PSP can drive the same records by sending signed webhook events; the
 *   deposit stays `authorised` until `payment.succeeded` arrives.
 *
 * Set `PAYMENTS_ENABLED=false` to turn the whole slice off and keep the Phase 1 flow.
 */
export const DEPOSIT_RATE = 0.25;
export const PAYMENT_STATUSES = ["unpaid", "authorised", "paid", "refunded"] as const;
export const PAYMENT_PROVIDERS = ["demo", "razorpay", "stripe"] as const;

export type BookingPaymentStatus = (typeof PAYMENT_STATUSES)[number];
export type PaymentRowStatus = "authorised" | "paid" | "refunded" | "failed";

export type Payment = {
  id: number;
  booking_id: number;
  provider: string;
  reference: string;
  amount: number;
  currency: string;
  status: PaymentRowStatus;
  created_at: string;
  updated_at: string;
  paid_at: string | null;
  /** Hosted gateway handle covering this deposit row (Razorpay order id or Stripe Checkout Session id). */
  provider_order_id: string | null;
  /** Hosted payment handle that settled this row (Razorpay payment id or Stripe PaymentIntent id), used to match refund webhooks. */
  provider_payment_id: string | null;
};

export type PaymentEnv = Record<string, string | undefined>;

export function paymentsEnabled(env: PaymentEnv = process.env): boolean {
  return env.PAYMENTS_ENABLED !== "false";
}

export function paymentProviderName(env: PaymentEnv = process.env): string {
  return env.PAYMENT_PROVIDER?.trim() || "demo";
}

/** Deposit in whole rupees, rounded to the nearest rupee. */
export function depositFor(total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.round(total * DEPOSIT_RATE);
}

/**
 * Commission on a booking total, in whole rupees. `bps` is the configured rate in
 * basis points (1000 = 10%), so the rounding never depends on binary floats.
 */
export function platformFeeFor(total: number, bps: number = DEFAULT_COMMISSION_BPS): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(bps) || bps <= 0) return 0;
  return Math.round((total * bps) / 10_000);
}

/** Booking total the venue owner keeps, after the platform commission. */
export function payoutFor(total: number, bps: number = DEFAULT_COMMISSION_BPS): number {
  return Math.max(0, total - platformFeeFor(total, bps));
}

export async function getPaymentByReference(
  db: Db,
  reference: string,
): Promise<Payment | null> {
  const row = await db.prepare("SELECT * FROM payments WHERE reference = ?").get<Payment>(reference);
  return row ?? null;
}

export async function getPaymentForBooking(db: Db, bookingId: number): Promise<Payment | null> {
  const row = await db.prepare("SELECT * FROM payments WHERE booking_id = ?").get<Payment>(bookingId);
  return row ?? null;
}

/**
 * Creates the deposit charge that belongs to a confirmed booking. Opening the
 * deposit twice (a retried confirmation, or a second accept) returns the
 * existing charge instead of failing the unique `booking_id` constraint.
 */
export async function authoriseDeposit(
  db: Db,
  bookingId: number,
  total: number,
  options: { provider?: string } = {},
): Promise<Payment | null> {
  const amount = depositFor(total);
  if (amount <= 0) return null;

  const existing = await getPaymentForBooking(db, bookingId);
  if (existing) {
    // `failed` is not a booking status; leave those bookings unpaid.
    const bookingStatus = existing.status === "failed" ? "unpaid" : existing.status;
    await db.prepare("UPDATE bookings SET payment_status = ? WHERE id = ?").run(bookingStatus, bookingId);
    return existing;
  }

  const provider = options.provider ?? paymentProviderName();
  const reference = `${provider}_${randomUUID()}`;

  const inserted = await db
    .prepare(
      `INSERT INTO payments (booking_id, provider, reference, amount, status)
       VALUES (?, ?, ?, ?, 'authorised')
       ON CONFLICT DO NOTHING`,
    )
    .run(bookingId, provider, reference, amount);

  if (inserted.changes === 0) {
    // Another writer opened the deposit first; never take a second one.
    const raced = await getPaymentForBooking(db, bookingId);
    if (raced) {
      const bookingStatus = raced.status === "failed" ? "unpaid" : raced.status;
      await db.prepare("UPDATE bookings SET payment_status = ? WHERE id = ?").run(bookingStatus, bookingId);
    }
    return raced;
  }

  await db.prepare("UPDATE bookings SET payment_status = 'authorised' WHERE id = ?").run(bookingId);

  return getPaymentByReference(db, reference);
}

/** Marks an authorised deposit as collected. Safe to call repeatedly (webhook retries). */
export async function capturePayment(
  db: Db,
  reference: string,
): Promise<Result<{ status: "paid"; duplicate: boolean }>> {
  const payment = await getPaymentByReference(db, reference);
  if (!payment) return { ok: false, message: "That payment was not found." };

  if (payment.status === "paid") {
    return { ok: true, value: { status: "paid", duplicate: true } };
  }
  if (payment.status === "refunded") {
    return { ok: false, message: "That payment has already been refunded." };
  }

  await db.transaction(async () => {
    await db
      .prepare(
        "UPDATE payments SET status = 'paid', paid_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
      )
      .run(payment.id);
    await db.prepare("UPDATE bookings SET payment_status = 'paid' WHERE id = ?").run(payment.booking_id);

    // The venue is owed its share as soon as the deposit is collected.
    const booking = await db
      .prepare(
        `SELECT b.total, v.owner_id FROM bookings b
         JOIN venues v ON v.id = b.venue_id
         WHERE b.id = ?`,
      )
      .get<{ total: number; owner_id: number }>(payment.booking_id);
    if (booking) {
      // The rate in force at capture is what this booking owes; a later change to the
      // setting must not rewrite a ledger row that has already been queued.
      await queuePayout(
        db,
        payment.booking_id,
        booking.owner_id,
        payoutFor(booking.total, await commissionBps(db)),
      );
    }
  });

  return { ok: true, value: { status: "paid", duplicate: false } };
}

/** Refunds the deposit for a booking, if one was taken. Cancelling again is a no-op. */
export async function refundPayment(db: Db, bookingId: number): Promise<Result<null>> {
  const payment = await getPaymentForBooking(db, bookingId);
  if (!payment || payment.status === "refunded") return { ok: true, value: null };

  await db.transaction(async () => {
    await db
      .prepare("UPDATE payments SET status = 'refunded', updated_at = datetime('now') WHERE id = ?")
      .run(payment.id);
    await db.prepare("UPDATE bookings SET payment_status = 'refunded' WHERE id = ?").run(bookingId);
    await cancelPendingPayout(db, bookingId);
  });

  return { ok: true, value: null };
}

/**
 * Called when a booking becomes `confirmed`: opens the deposit the guest now owes.
 * The charge stays `authorised` until the guest pays on the checkout page (demo)
 * or the provider's signed webhook confirms the capture.
 */
export async function openDepositOnConfirmation(
  db: Db,
  bookingId: number,
  total: number,
  options: { env?: PaymentEnv; provider?: string } = {},
): Promise<Payment | null> {
  const env = options.env ?? process.env;
  if (!paymentsEnabled(env)) return null;

  return authoriseDeposit(db, bookingId, total, {
    provider: options.provider ?? paymentProviderName(env),
  });
}

/* --------------------------------------------------------------- webhooks */

export type WebhookEvent = {
  type: "payment.succeeded" | "payment.refunded";
  reference: string;
};

export const WEBHOOK_EVENT_TYPES: WebhookEvent["type"][] = [
  "payment.succeeded",
  "payment.refunded",
];

/** HMAC-SHA256 of the raw request body, hex encoded, compared in constant time. */
export function verifyWebhookSignature(
  rawBody: string,
  signature: string | null | undefined,
  secret: string | null | undefined,
): boolean {
  if (!signature || !secret) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"));
  const received = Buffer.from(signature.trim().toLowerCase());
  if (expected.length !== received.length) return false;
  return timingSafeEqual(expected, received);
}

export function signWebhookPayload(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

/** Every processed delivery is kept, including replays, so a retry is auditable. */
async function recordPaymentEvent(
  db: Db,
  reference: string,
  type: WebhookEvent["type"],
  duplicate: boolean,
): Promise<void> {
  await db
    .prepare("INSERT INTO payment_events (reference, type, duplicate) VALUES (?, ?, ?)")
    .run(reference, type, duplicate ? 1 : 0);
}

export async function handleWebhookEvent(
  db: Db,
  event: WebhookEvent,
): Promise<Result<{ handled: boolean; duplicate: boolean }>> {
  if (event.type === "payment.succeeded") {
    const captured = await capturePayment(db, event.reference);
    if (!captured.ok) return captured;
    await recordPaymentEvent(db, event.reference, event.type, captured.value.duplicate);
    return { ok: true, value: { handled: true, duplicate: captured.value.duplicate } };
  }

  if (event.type === "payment.refunded") {
    const payment = await getPaymentByReference(db, event.reference);
    if (!payment) return { ok: false, message: "That payment was not found." };
    const alreadyRefunded = payment.status === "refunded";
    await refundPayment(db, payment.booking_id);
    await recordPaymentEvent(db, event.reference, event.type, alreadyRefunded);
    return { ok: true, value: { handled: true, duplicate: alreadyRefunded } };
  }

  return { ok: false, message: "Unknown event type." };
}
