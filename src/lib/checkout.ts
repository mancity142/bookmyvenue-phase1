import type { Db } from "./db";
import {
  authoriseDeposit,
  getPaymentByReference,
  handleWebhookEvent,
  paymentProviderName,
  type Payment,
  type PaymentEnv,
} from "./payments";
import type { Result } from "./rules";

/**
 * Guest -> venue deposit checkout.
 *
 * An owner accepting a request only opens the deposit: each slot in the request
 * gets an `authorised` payment row. This module turns that into a checkout the
 * guest can actually pay:
 *
 * - `demo` (the default) renders the local `/checkout/<reference>` page, which
 *   settles the group through the same `payment.succeeded` handler the webhook
 *   route uses.
 * - `razorpay` also stays on the local page, which opens a Razorpay order for the
 *   summed deposit; Razorpay's signed webhook confirms the capture.
 * - `stripe` stays on the local page too: the page links to a Stripe Checkout
 *   Session created for the summed deposit; Stripe's signed webhook confirms it.
 * - Any other provider gets `PAYMENT_CHECKOUT_URL` (with `{reference}` and
 *   `{amount}` placeholders) and confirms the deposit by calling
 *   `POST /api/payments/webhook` with an HMAC-signed body.
 *
 * The group's first deposit reference is the checkout handle, and the amount on
 * the page is the sum of every slot's deposit, so a multi-slot request is paid
 * as one deposit.
 */
export const CHECKOUT_PATH = "/checkout";

export type CheckoutStatus = "open" | "paid" | "refunded";

export type CheckoutSession = {
  groupId: string;
  reference: string;
  amount: number;
  currency: "INR";
  provider: string;
  status: CheckoutStatus;
  /** Where the guest pays. `null` when no provider checkout is configured. */
  url: string | null;
  /** Razorpay order covering the summed deposit, once it has been created. */
  orderId: string | null;
  /** Razorpay public key id for the checkout script; never the key secret. */
  keyId: string | null;
  /** Stripe Checkout Session id covering the summed deposit, once it has been created. */
  sessionId: string | null;
};

export type CheckoutView = CheckoutSession & {
  renterId: number;
  renterName: string;
  date: string;
  slots: string[];
  guests: number;
  total: number;
  bookingStatus: string;
  venue: { id: number; name: string; slug: string; city: string; image: string };
};

type GroupRow = {
  id: number;
  group_id: string;
  renter_id: number;
  date: string;
  slot: string;
  guests: number;
  total: number;
  status: string;
  venue_id: number;
  venue_name: string;
  venue_slug: string;
  venue_image: string;
  venue_city: string;
  owner_id: number;
  renter_name: string;
};

const GROUP_SELECT = `
  SELECT b.id, b.group_id, b.renter_id, b.date, b.slot, b.guests, b.total, b.status,
         v.id AS venue_id, v.name AS venue_name, v.slug AS venue_slug,
         v.image AS venue_image, v.city AS venue_city, v.owner_id,
         u.name AS renter_name
  FROM bookings b
  JOIN venues v ON v.id = b.venue_id
  JOIN users u ON u.id = b.renter_id
`;

async function groupRows(db: Db, groupId: string): Promise<GroupRow[]> {
  return db
    .prepare(`${GROUP_SELECT} WHERE b.group_id = ? ORDER BY b.id`)
    .all<GroupRow>(groupId);
}

async function groupPayments(db: Db, groupId: string): Promise<Payment[]> {
  return db
    .prepare(
      `SELECT p.* FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       WHERE b.group_id = ?
       ORDER BY p.id`,
    )
    .all<Payment>(groupId);
}

/**
 * Hosted checkout URL for a deposit. The demo provider points at the local
 * checkout page; other providers use `PAYMENT_CHECKOUT_URL`, and anything that is
 * not an http(s) URL is ignored rather than rendered as a dead button.
 */
export function checkoutUrlFor(
  reference: string,
  amount: number,
  env: PaymentEnv = process.env,
): string | null {
  const provider = paymentProviderName(env);
  if (provider === "demo" || provider === "razorpay" || provider === "stripe") {
    return `${CHECKOUT_PATH}/${encodeURIComponent(reference)}`;
  }

  const template = env.PAYMENT_CHECKOUT_URL?.trim();
  if (!template) return null;

  const url = template
    .replaceAll("{reference}", encodeURIComponent(reference))
    .replaceAll("{amount}", String(amount));

  return /^https?:\/\//i.test(url) ? url : null;
}

function aggregateStatus(payments: Payment[]): CheckoutStatus {
  if (payments.length > 0 && payments.every((payment) => payment.status === "paid")) {
    return "paid";
  }
  if (payments.length > 0 && payments.every((payment) => payment.status === "refunded")) {
    return "refunded";
  }
  return "open";
}

/**
 * Opens (or reopens) the deposit checkout for a confirmed request. Safe to call
 * repeatedly: the existing payment rows are reused, so the reference the guest
 * already has keeps working.
 */
export async function createDepositCheckout(
  db: Db,
  input: { groupId: string; renterId: number; env?: PaymentEnv },
): Promise<Result<CheckoutSession>> {
  const env = input.env ?? process.env;
  const rows = await groupRows(db, input.groupId);

  if (rows.length === 0 || rows.some((row) => row.renter_id !== input.renterId)) {
    return { ok: false, message: "That booking was not found." };
  }
  if (rows.some((row) => row.status !== "confirmed")) {
    return { ok: false, message: "The venue owner has not confirmed this request yet." };
  }

  const provider = paymentProviderName(env);
  for (const row of rows) {
    await authoriseDeposit(db, row.id, row.total, { provider });
  }

  const payments = await groupPayments(db, input.groupId);
  const amount = payments.reduce((sum, payment) => sum + payment.amount, 0);
  const first = payments[0];
  if (!first || amount <= 0) {
    return { ok: false, message: "There is no deposit due for this booking." };
  }

  const url = checkoutUrlFor(first.reference, amount, {
    ...env,
    PAYMENT_PROVIDER: first.provider,
  });

  // Existing rows decide the provider; the env only configures newly opened ones.
  return {
    ok: true,
    value: {
      groupId: input.groupId,
      reference: first.reference,
      amount,
      currency: "INR",
      provider: first.provider,
      status: aggregateStatus(payments),
      url,
      orderId: first.provider === "razorpay" ? (first.provider_order_id ?? null) : null,
      keyId:
        first.provider === "razorpay" ? (env.RAZORPAY_KEY_ID?.trim() || null) : null,
      sessionId: first.provider === "stripe" ? (first.provider_order_id ?? null) : null,
    },
  };
}

export async function getCheckoutView(
  db: Db,
  reference: string,
  env: PaymentEnv = process.env,
): Promise<CheckoutView | null> {
  const payment = await getPaymentByReference(db, reference);
  if (!payment) return null;

  const booking = await db
    .prepare("SELECT group_id FROM bookings WHERE id = ?")
    .get<{ group_id: string }>(payment.booking_id);
  if (!booking) return null;

  const rows = await groupRows(db, booking.group_id);
  const first = rows[0];
  if (!first) return null;

  const payments = await groupPayments(db, booking.group_id);
  const amount = payments.reduce((sum, row) => sum + row.amount, 0);

  return {
    groupId: booking.group_id,
    reference,
    amount,
    currency: "INR",
    provider: payment.provider,
    status: aggregateStatus(payments),
    url: checkoutUrlFor(reference, amount, { ...env, PAYMENT_PROVIDER: payment.provider }),
    orderId: payment.provider === "razorpay" ? (payment.provider_order_id ?? null) : null,
    keyId:
      payment.provider === "razorpay" ? (env.RAZORPAY_KEY_ID?.trim() || null) : null,
    sessionId: payment.provider === "stripe" ? (payment.provider_order_id ?? null) : null,
    renterId: first.renter_id,
    renterName: first.renter_name,
    date: first.date,
    slots: rows.map((row) => row.slot),
    guests: Math.max(...rows.map((row) => row.guests)),
    total: rows.reduce((sum, row) => sum + row.total, 0),
    bookingStatus: first.status,
    venue: {
      id: first.venue_id,
      name: first.venue_name,
      slug: first.venue_slug,
      city: first.venue_city,
      image: first.venue_image,
    },
  };
}

/**
 * Settles a demo checkout. Every deposit in the request is captured through
 * `handleWebhookEvent`, so the local payment follows exactly the same path as a
 * signed provider delivery (idempotent, audited, queues the owner payout).
 */
export async function payDeposit(
  db: Db,
  reference: string,
  renterId: number,
): Promise<Result<{ paid: number; duplicate: boolean; amount: number }>> {
  const payment = await getPaymentByReference(db, reference);
  if (!payment) return { ok: false, message: "That payment was not found." };

  const booking = await db
    .prepare("SELECT group_id FROM bookings WHERE id = ?")
    .get<{ group_id: string }>(payment.booking_id);
  if (!booking) return { ok: false, message: "That payment was not found." };

  const rows = await groupRows(db, booking.group_id);
  if (rows.length === 0 || rows[0].renter_id !== renterId) {
    return { ok: false, message: "That payment was not found." };
  }
  if (rows.some((row) => row.status !== "confirmed")) {
    return { ok: false, message: "Only a confirmed booking can take a deposit." };
  }
  if (payment.provider !== "demo") {
    return {
      ok: false,
      message: `This deposit is collected by ${payment.provider}. Continue on the provider's checkout page.`,
    };
  }

  const payments = await groupPayments(db, booking.group_id);
  if (payments.every((row) => row.status === "refunded")) {
    return { ok: false, message: "That deposit has already been refunded." };
  }

  let paid = 0;
  let duplicate = true;
  for (const row of payments) {
    if (row.status !== "authorised") continue;
    const result = await handleWebhookEvent(db, {
      type: "payment.succeeded",
      reference: row.reference,
    });
    if (!result.ok) return { ok: false, message: result.message };
    duplicate = result.value.duplicate;
    if (!result.value.duplicate) paid += 1;
  }

  return {
    ok: true,
    value: {
      paid,
      duplicate: paid === 0,
      amount: payments.reduce((sum, row) => sum + row.amount, 0),
    },
  };
}
