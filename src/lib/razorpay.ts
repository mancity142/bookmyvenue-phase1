import type { Db } from "./db";
import {
  handleWebhookEvent,
  verifyWebhookSignature,
  type Payment,
  type PaymentEnv,
} from "./payments";
import type { Result } from "./rules";

/**
 * Razorpay adapter on top of the provider-agnostic deposit contract.
 *
 * - Orders: a group deposit (one or more slots) is one Razorpay order for the
 *   summed deposit in paise. The order id is stored on the group's first payment
 *   row, so reopening checkout reuses the same order instead of creating a second
 *   one. The order notes also carry our deposit reference and booking group id.
 * - Webhooks: Razorpay signs the raw body with HMAC-SHA256 (webhook secret) and
 *   sends it as `X-Razorpay-Signature`. `payment.captured` settles every deposit
 *   row in the group; `refund.processed` refunds them. `refund.created` is only
 *   a request and can still fail, so it is acknowledged but does not mark the
 *   deposit refunded. Both handled events go through `handleWebhookEvent`, so
 *   the same payment_events audit, payout queue and idempotency apply as the
 *   generic provider contract.
 *
 * The demo provider stays the default when `PAYMENT_PROVIDER` is unset.
 */
export const RAZORPAY_PROVIDER = "razorpay";
export const RAZORPAY_API_BASE = "https://api.razorpay.com/v1";
export const RAZORPAY_WEBHOOK_HEADER = "x-razorpay-signature";

export type RazorpayCredentials = {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
};

export function razorpayCredentials(env: PaymentEnv = process.env): RazorpayCredentials {
  return {
    keyId: env.RAZORPAY_KEY_ID?.trim() ?? "",
    keySecret: env.RAZORPAY_KEY_SECRET?.trim() ?? "",
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET?.trim() ?? "",
  };
}

export function razorpayKeysConfigured(env: PaymentEnv = process.env): boolean {
  const { keyId, keySecret } = razorpayCredentials(env);
  return Boolean(keyId && keySecret);
}

/* ---------------------------------------------------------------- orders */

export type RazorpayOrder = {
  id: string;
  /** Amount in paise, as Razorpay stores it. */
  amount: number;
  currency: string;
  receipt: string | null;
  status: string;
};

/** Razorpay receipts cap at 40 characters; our references are `razorpay_<uuid>`. */
export function razorpayReceipt(reference: string): string {
  return reference.slice(0, 40);
}

export type CreateRazorpayOrderOptions = {
  /** Deposit amount in whole rupees. */
  amount: number;
  /** Our payment reference for the order's first deposit row. */
  reference: string;
  groupId?: string;
  env?: PaymentEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

export async function createRazorpayOrder(
  options: CreateRazorpayOrderOptions,
): Promise<Result<RazorpayOrder>> {
  const env = options.env ?? process.env;
  const { keyId, keySecret } = razorpayCredentials(env);
  if (!keyId || !keySecret) {
    return {
      ok: false,
      message:
        "Razorpay is not configured on this server. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.",
    };
  }

  const amountPaise = Math.round(options.amount * 100);
  if (!Number.isFinite(options.amount) || amountPaise <= 0) {
    return { ok: false, message: "The deposit amount is not valid." };
  }

  const doFetch = options.fetchImpl ?? fetch;
  const body = JSON.stringify({
    amount: amountPaise,
    currency: "INR",
    receipt: razorpayReceipt(options.reference),
    notes: {
      reference: options.reference,
      ...(options.groupId ? { group_id: options.groupId } : {}),
    },
  });

  try {
    const response = await doFetch(`${RAZORPAY_API_BASE}/orders`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
    });

    if (!response.ok) {
      return {
        ok: false,
        message: `Razorpay rejected the order (HTTP ${response.status}). Try again in a moment.`,
      };
    }

    const order = (await response.json()) as Partial<RazorpayOrder>;
    if (typeof order.id !== "string" || !order.id.startsWith("order_")) {
      return { ok: false, message: "Razorpay returned an unexpected order response." };
    }

    return {
      ok: true,
      value: {
        id: order.id,
        amount: typeof order.amount === "number" ? order.amount : amountPaise,
        currency: typeof order.currency === "string" ? order.currency : "INR",
        receipt: typeof order.receipt === "string" ? order.receipt : null,
        status: typeof order.status === "string" ? order.status : "created",
      },
    };
  } catch {
    return { ok: false, message: "Could not reach Razorpay. Try again in a moment." };
  }
}

/* -------------------------------------------------------------- checkout */

type GroupPayment = Pick<
  Payment,
  | "id"
  | "booking_id"
  | "provider"
  | "reference"
  | "amount"
  | "status"
  | "provider_order_id"
>;

export type RazorpayCheckoutOrder = {
  orderId: string;
  keyId: string;
  /** Summed deposit in whole rupees. */
  amount: number;
  currency: "INR";
};

/**
 * Returns the Razorpay order for a confirmed group's deposit, creating it on the
 * first call. Later calls reuse the stored order id, so refreshing the checkout
 * page or retrying the API never opens a second order.
 */
export async function ensureRazorpayOrder(
  db: Db,
  input: {
    groupId: string;
    env?: PaymentEnv;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<Result<RazorpayCheckoutOrder>> {
  const env = input.env ?? process.env;
  const payments = await db
    .prepare(
      `SELECT p.id, p.booking_id, p.provider, p.reference, p.amount, p.status, p.provider_order_id
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       WHERE b.group_id = ?
       ORDER BY p.id`,
    )
    .all<GroupPayment>(input.groupId);

  const first = payments[0];
  if (!first) return { ok: false, message: "Open the deposit checkout first." };
  if (first.provider !== RAZORPAY_PROVIDER) {
    return { ok: false, message: "This deposit is not collected by Razorpay." };
  }
  if (!payments.some((payment) => payment.status === "authorised")) {
    return { ok: false, message: "This deposit has already been paid." };
  }

  const { keyId } = razorpayCredentials(env);
  if (!keyId) {
    return {
      ok: false,
      message:
        "Razorpay is not configured on this server. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.",
    };
  }

  const amount = payments.reduce((sum, payment) => sum + payment.amount, 0);

  if (first.provider_order_id) {
    return {
      ok: true,
      value: { orderId: first.provider_order_id, keyId, amount, currency: "INR" },
    };
  }

  const created = await createRazorpayOrder({
    amount,
    reference: first.reference,
    groupId: input.groupId,
    env,
    fetchImpl: input.fetchImpl,
    timeoutMs: input.timeoutMs,
  });
  if (!created.ok) return created;

  // Two tabs can open the checkout at once; keep whichever order was stored first.
  await db
    .prepare(
      "UPDATE payments SET provider_order_id = ? WHERE id = ? AND provider_order_id IS NULL",
    )
    .run(created.value.id, first.id);
  const stored = await db
    .prepare("SELECT provider_order_id FROM payments WHERE id = ?")
    .get<{ provider_order_id: string | null }>(first.id);

  return {
    ok: true,
    value: {
      orderId: stored?.provider_order_id ?? created.value.id,
      keyId,
      amount,
      currency: "INR",
    },
  };
}

/* -------------------------------------------------------------- webhooks */

export type RazorpayPaymentEntity = {
  id?: string;
  order_id?: string | null;
  amount?: number;
  currency?: string;
  status?: string;
  notes?: unknown;
};

export type RazorpayRefundEntity = {
  id?: string;
  payment_id?: string;
  amount?: number;
  currency?: string;
  status?: string;
  notes?: unknown;
};

export type RazorpayWebhookPayload = {
  event?: string;
  payload?: {
    payment?: { entity?: RazorpayPaymentEntity };
    refund?: { entity?: RazorpayRefundEntity };
  };
};

/** Razorpay's signature is an HMAC-SHA256 hex digest of the raw body. */
export function verifyRazorpaySignature(
  rawBody: string,
  signature: string | null | undefined,
  secret: string | null | undefined,
): boolean {
  return verifyWebhookSignature(rawBody, signature, secret);
}

function notesReference(notes: unknown): string | null {
  if (!notes || typeof notes !== "object" || Array.isArray(notes)) return null;
  const value = (notes as Record<string, unknown>).reference;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

type PaymentRow = {
  id: number;
  booking_id: number;
  provider: string;
  reference: string;
  amount: number;
};

/** Every deposit row in the same booking group as the matched payment. */
async function groupRowsFor(db: Db, match: PaymentRow): Promise<PaymentRow[]> {
  const booking = await db
    .prepare("SELECT group_id FROM bookings WHERE id = ?")
    .get<{ group_id: string }>(match.booking_id);
  if (!booking) return [];
  return db
    .prepare(
      `SELECT p.id, p.booking_id, p.provider, p.reference, p.amount
       FROM payments p
       JOIN bookings b ON b.id = p.booking_id
       WHERE b.group_id = ?
       ORDER BY p.id`,
    )
    .all<PaymentRow>(booking.group_id);
}

async function findPaymentByOrder(db: Db, orderId: string): Promise<PaymentRow | undefined> {
  return db
    .prepare(
      `SELECT id, booking_id, provider, reference, amount
       FROM payments WHERE provider_order_id = ?
       ORDER BY id LIMIT 1`,
    )
    .get<PaymentRow>(orderId);
}

async function findPaymentByReference(db: Db, reference: string): Promise<PaymentRow | undefined> {
  return db
    .prepare(
      "SELECT id, booking_id, provider, reference, amount FROM payments WHERE reference = ?",
    )
    .get<PaymentRow>(reference);
}

async function findPaymentByProviderPaymentId(
  db: Db,
  providerPaymentId: string,
): Promise<PaymentRow | undefined> {
  return db
    .prepare(
      `SELECT id, booking_id, provider, reference, amount
       FROM payments WHERE provider_payment_id = ?
       ORDER BY id LIMIT 1`,
    )
    .get<PaymentRow>(providerPaymentId);
}

async function settleRazorpayPayment(
  db: Db,
  entity: RazorpayPaymentEntity,
): Promise<Result<{ handled: boolean; duplicate: boolean }>> {
  const orderId = typeof entity.order_id === "string" && entity.order_id ? entity.order_id : null;
  const reference = notesReference(entity.notes);

  let match: PaymentRow | undefined;
  if (orderId) match = await findPaymentByOrder(db, orderId);
  if (!match && reference) match = await findPaymentByReference(db, reference);
  if (!match) return { ok: false, message: "That payment was not found." };
  if (match.provider !== RAZORPAY_PROVIDER) {
    return { ok: false, message: "That payment was not opened with Razorpay." };
  }

  if (entity.status && entity.status !== "captured") {
    return { ok: false, message: "The Razorpay payment is not captured." };
  }
  if (entity.currency && entity.currency !== "INR") {
    return { ok: false, message: "The Razorpay payment is not in INR." };
  }

  const rows = await groupRowsFor(db, match);
  const expectedPaise = rows.reduce((sum, row) => sum + row.amount, 0) * 100;
  if (typeof entity.amount === "number" && entity.amount !== expectedPaise) {
    return { ok: false, message: "The amount paid does not match the deposit due." };
  }

  const providerPaymentId =
    typeof entity.id === "string" && entity.id.startsWith("pay_") ? entity.id : null;

  let duplicate = true;
  for (const row of rows) {
    if (providerPaymentId) {
      await db
        .prepare(
          "UPDATE payments SET provider_payment_id = ? WHERE id = ? AND provider_payment_id IS NULL",
        )
        .run(providerPaymentId, row.id);
    }
    const captured = await handleWebhookEvent(db, {
      type: "payment.succeeded",
      reference: row.reference,
    });
    if (!captured.ok) return captured;
    if (!captured.value.duplicate) duplicate = false;
  }

  return { ok: true, value: { handled: true, duplicate } };
}

async function refundRazorpayPayment(
  db: Db,
  entity: RazorpayRefundEntity,
): Promise<Result<{ handled: boolean; duplicate: boolean }>> {
  const providerPaymentId = typeof entity.payment_id === "string" ? entity.payment_id : "";
  const reference = notesReference(entity.notes);

  let match: PaymentRow | undefined;
  if (providerPaymentId) match = await findPaymentByProviderPaymentId(db, providerPaymentId);
  if (!match && reference) match = await findPaymentByReference(db, reference);
  if (!match) return { ok: false, message: "That payment was not found." };

  const rows = await groupRowsFor(db, match);
  let duplicate = true;
  for (const row of rows) {
    const refunded = await handleWebhookEvent(db, {
      type: "payment.refunded",
      reference: row.reference,
    });
    if (!refunded.ok) return refunded;
    if (!refunded.value.duplicate) duplicate = false;
  }

  return { ok: true, value: { handled: true, duplicate } };
}

/**
 * Applies one verified Razorpay webhook payload to the deposit records.
 * Events this app does not act on return `handled: false` so the route can
 * acknowledge them with 200 and Razorpay stops retrying.
 */
export async function applyRazorpayWebhook(
  db: Db,
  payload: RazorpayWebhookPayload,
): Promise<Result<{ handled: boolean; duplicate: boolean }>> {
  const event = typeof payload.event === "string" ? payload.event : "";
  if (!event) return { ok: false, message: "The webhook event is missing." };

  if (event === "payment.captured" || event === "order.paid") {
    const entity = payload.payload?.payment?.entity;
    if (!entity) return { ok: false, message: "The webhook has no payment entity." };
    return settleRazorpayPayment(db, entity);
  }

  // Only a processed refund is final. `refund.created` (and `refund.failed`) can
  // still fail, so they fall through to the ignored acknowledgement below and
  // never mark the deposit refunded.
  if (event === "refund.processed") {
    const entity = payload.payload?.refund?.entity;
    if (!entity) return { ok: false, message: "The webhook has no refund entity." };
    return refundRazorpayPayment(db, entity);
  }

  return { ok: true, value: { handled: false, duplicate: false } };
}
