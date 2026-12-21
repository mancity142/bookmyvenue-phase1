import { createHmac, timingSafeEqual } from "node:crypto";
import type { Db } from "./db";
import {
  handleWebhookEvent,
  type Payment,
  type PaymentEnv,
} from "./payments";
import type { Result } from "./rules";

/**
 * Stripe adapter on top of the provider-agnostic deposit contract.
 *
 * - Checkout: a group deposit (one or more slots) is one Stripe Checkout
 *   Session for the summed deposit in paise (INR). The session id is stored on
 *   the group's first payment row, so reopening checkout reuses an open session
 *   instead of creating a second one; an expired session is replaced. The
 *   session and its PaymentIntent carry our deposit reference and booking group
 *   id in their metadata.
 * - Webhooks: Stripe signs `<timestamp>.<raw body>` with HMAC-SHA256 (webhook
 *   secret) and sends `Stripe-Signature: t=<timestamp>,v1=<hex>`. A paid
 *   `checkout.session.completed` settles every deposit row in the group;
 *   `charge.refunded` refunds them. Both go through `handleWebhookEvent`, so the
 *   same payment_events audit, payout queue and idempotency apply as the generic
 *   provider contract.
 *
 * The demo provider stays the default when `PAYMENT_PROVIDER` is unset.
 */
export const STRIPE_PROVIDER = "stripe";
export const STRIPE_API_BASE = "https://api.stripe.com/v1";
export const STRIPE_WEBHOOK_HEADER = "stripe-signature";
/** Stripe's default tolerance for the `t=` timestamp, in seconds. */
export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

export type StripeCredentials = {
  secretKey: string;
  webhookSecret: string;
};

export function stripeCredentials(env: PaymentEnv = process.env): StripeCredentials {
  return {
    secretKey: env.STRIPE_SECRET_KEY?.trim() ?? "",
    webhookSecret: env.STRIPE_WEBHOOK_SECRET?.trim() ?? "",
  };
}

export function stripeKeysConfigured(env: PaymentEnv = process.env): boolean {
  return Boolean(stripeCredentials(env).secretKey);
}

/**
 * Public base URL for Stripe's return links. `APP_URL` wins when it is an
 * http(s) link; otherwise the request's host and forwarded protocol are used.
 */
export function siteBaseUrl(headers: Headers, env: PaymentEnv = process.env): string {
  const configured = env.APP_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) return configured.replace(/\/+$/, "");

  const rawHost = (headers.get("x-forwarded-host") ?? headers.get("host") ?? "127.0.0.1:3000")
    .split(",")[0]
    .trim();
  const host = rawHost || "127.0.0.1:3000";
  const proto = headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return `${proto === "https" ? "https" : "http"}://${host}`;
}

/* ------------------------------------------------------------- sessions */

export type StripeCheckoutSession = {
  id: string;
  url: string;
  /** Stripe session status: `open`, `complete` or `expired`. */
  status: string;
  /** Amount in paise, as Stripe stores it. */
  amountTotal: number | null;
  currency: string | null;
  paymentStatus: string | null;
};

function parseStripeSession(raw: unknown): StripeCheckoutSession | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const session = raw as Record<string, unknown>;
  const id = typeof session.id === "string" ? session.id : "";
  const url = typeof session.url === "string" ? session.url : "";
  if (!id.startsWith("cs_") || !/^https?:\/\//i.test(url)) return null;
  return {
    id,
    url,
    status: typeof session.status === "string" ? session.status : "open",
    amountTotal: typeof session.amount_total === "number" ? session.amount_total : null,
    currency: typeof session.currency === "string" ? session.currency : null,
    paymentStatus: typeof session.payment_status === "string" ? session.payment_status : null,
  };
}

export type CreateStripeSessionOptions = {
  /** Deposit amount in whole rupees. */
  amount: number;
  /** Our payment reference for the order's first deposit row. */
  reference: string;
  groupId?: string;
  successUrl: string;
  cancelUrl: string;
  env?: PaymentEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

function stripeAuthHeaders(secretKey: string): Record<string, string> {
  return {
    authorization: `Bearer ${secretKey}`,
    accept: "application/json",
  };
}

export async function createStripeCheckoutSession(
  options: CreateStripeSessionOptions,
): Promise<Result<StripeCheckoutSession>> {
  const env = options.env ?? process.env;
  const { secretKey } = stripeCredentials(env);
  if (!secretKey) {
    return {
      ok: false,
      message:
        "Stripe is not configured on this server. Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET.",
    };
  }

  const amountPaise = Math.round(options.amount * 100);
  if (!Number.isFinite(options.amount) || amountPaise <= 0) {
    return { ok: false, message: "The deposit amount is not valid." };
  }

  const params = new URLSearchParams();
  params.set("mode", "payment");
  params.set("success_url", options.successUrl);
  params.set("cancel_url", options.cancelUrl);
  params.set("client_reference_id", options.reference.slice(0, 200));
  params.set("line_items[0][quantity]", "1");
  params.set("line_items[0][price_data][currency]", "inr");
  params.set("line_items[0][price_data][unit_amount]", String(amountPaise));
  params.set("line_items[0][price_data][product_data][name]", "BookMyVenue booking deposit");
  params.set("metadata[reference]", options.reference);
  params.set("payment_intent_data[metadata][reference]", options.reference);
  if (options.groupId) {
    params.set("metadata[group_id]", options.groupId);
    params.set("payment_intent_data[metadata][group_id]", options.groupId);
  }

  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`${STRIPE_API_BASE}/checkout/sessions`, {
      method: "POST",
      headers: {
        ...stripeAuthHeaders(secretKey),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
    });

    if (!response.ok) {
      return {
        ok: false,
        message: `Stripe rejected the checkout request (HTTP ${response.status}). Try again in a moment.`,
      };
    }

    const parsed = parseStripeSession(await response.json());
    if (!parsed) {
      return { ok: false, message: "Stripe returned an unexpected checkout response." };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, message: "Could not reach Stripe. Try again in a moment." };
  }
}

export async function retrieveStripeCheckoutSession(options: {
  sessionId: string;
  env?: PaymentEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<Result<StripeCheckoutSession>> {
  const env = options.env ?? process.env;
  const { secretKey } = stripeCredentials(env);
  if (!secretKey) {
    return {
      ok: false,
      message:
        "Stripe is not configured on this server. Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET.",
    };
  }

  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(
      `${STRIPE_API_BASE}/checkout/sessions/${encodeURIComponent(options.sessionId)}`,
      {
        method: "GET",
        headers: stripeAuthHeaders(secretKey),
        signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
      },
    );

    if (!response.ok) {
      return {
        ok: false,
        message: `Stripe rejected the checkout request (HTTP ${response.status}). Try again in a moment.`,
      };
    }

    const parsed = parseStripeSession(await response.json());
    if (!parsed) {
      return { ok: false, message: "Stripe returned an unexpected checkout response." };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, message: "Could not reach Stripe. Try again in a moment." };
  }
}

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

export type StripeCheckoutOrder = {
  sessionId: string;
  /** Stripe's hosted checkout page for the session. */
  url: string;
  /** Summed deposit in whole rupees. */
  amount: number;
  currency: "INR";
};

/**
 * Returns the Stripe Checkout Session for a confirmed group's deposit, creating
 * it on the first call. Later calls reuse an open session, so refreshing the
 * checkout page or retrying the API never opens a second session. An expired
 * session is replaced with a new one.
 */
export async function ensureStripeSession(
  db: Db,
  input: {
    groupId: string;
    baseUrl: string;
    env?: PaymentEnv;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<Result<StripeCheckoutOrder>> {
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
  if (first.provider !== STRIPE_PROVIDER) {
    return { ok: false, message: "This deposit is not collected by Stripe." };
  }
  if (!payments.some((payment) => payment.status === "authorised")) {
    return { ok: false, message: "This deposit has already been paid." };
  }

  const { secretKey } = stripeCredentials(env);
  if (!secretKey) {
    return {
      ok: false,
      message:
        "Stripe is not configured on this server. Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET.",
    };
  }

  const amount = payments.reduce((sum, payment) => sum + payment.amount, 0);
  const baseUrl = input.baseUrl.replace(/\/+$/, "");
  const returnUrl = `${baseUrl}/checkout/${encodeURIComponent(first.reference)}`;

  const previousSessionId = first.provider_order_id ?? null;
  if (previousSessionId) {
    const existing = await retrieveStripeCheckoutSession({
      sessionId: previousSessionId,
      env,
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
    });
    if (!existing.ok) return existing;
    if (existing.value.status === "open") {
      return {
        ok: true,
        value: {
          sessionId: existing.value.id,
          url: existing.value.url,
          amount,
          currency: "INR",
        },
      };
    }
    if (existing.value.status === "complete") {
      return {
        ok: false,
        message:
          "Stripe has already completed this checkout. The deposit is confirmed when its webhook arrives.",
      };
    }
    if (existing.value.status !== "expired") {
      return { ok: false, message: "Stripe returned an unexpected checkout session." };
    }
    // Expired: fall through and open a fresh session.
  }

  const created = await createStripeCheckoutSession({
    amount,
    reference: first.reference,
    groupId: input.groupId,
    successUrl: returnUrl,
    cancelUrl: returnUrl,
    env,
    fetchImpl: input.fetchImpl,
    timeoutMs: input.timeoutMs,
  });
  if (!created.ok) return created;

  // Two tabs can open the checkout at once; keep whichever session was stored first.
  if (previousSessionId) {
    await db
      .prepare(
        "UPDATE payments SET provider_order_id = ? WHERE id = ? AND provider_order_id = ?",
      )
      .run(created.value.id, first.id, previousSessionId);
  } else {
    await db
      .prepare(
        "UPDATE payments SET provider_order_id = ? WHERE id = ? AND provider_order_id IS NULL",
      )
      .run(created.value.id, first.id);
  }
  const stored = await db
    .prepare("SELECT provider_order_id FROM payments WHERE id = ?")
    .get<{ provider_order_id: string | null }>(first.id);
  const storedId = stored?.provider_order_id ?? created.value.id;

  if (storedId !== created.value.id) {
    const other = await retrieveStripeCheckoutSession({
      sessionId: storedId,
      env,
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
    });
    if (other.ok && other.value.status === "open") {
      return {
        ok: true,
        value: {
          sessionId: other.value.id,
          url: other.value.url,
          amount,
          currency: "INR",
        },
      };
    }
  }

  return {
    ok: true,
    value: {
      sessionId: created.value.id,
      url: created.value.url,
      amount,
      currency: "INR",
    },
  };
}

/* -------------------------------------------------------------- webhooks */

export type StripeCheckoutSessionEntity = {
  id?: string;
  object?: string;
  amount_total?: number | null;
  currency?: string | null;
  payment_status?: string | null;
  status?: string | null;
  payment_intent?: string | { id?: string } | null;
  client_reference_id?: string | null;
  metadata?: unknown;
};

export type StripeChargeEntity = {
  id?: string;
  object?: string;
  amount?: number;
  amount_refunded?: number;
  currency?: string;
  refunded?: boolean;
  payment_intent?: string | { id?: string } | null;
  metadata?: unknown;
};

export type StripeWebhookPayload = {
  id?: string;
  type?: string;
  data?: { object?: unknown };
};

type StripeSignatureParts = { timestamp: number; signatures: string[] };

export function parseStripeSignatureHeader(
  header: string | null | undefined,
): StripeSignatureParts | null {
  if (!header) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key || !value) continue;
    if (key === "t" && timestamp === null && /^\d+$/.test(value)) {
      timestamp = Number(value);
    } else if (key === "v1") {
      signatures.push(value.toLowerCase());
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/**
 * Stripe signs `<timestamp>.<raw body>` with HMAC-SHA256 and sends
 * `t=<timestamp>,v1=<hex>[,v1=<hex>…]`. A signature is accepted when one v1
 * digest matches and the timestamp is within the tolerance window.
 */
export function verifyStripeSignature(
  rawBody: string,
  header: string | null | undefined,
  secret: string | null | undefined,
  options: { toleranceSeconds?: number; now?: number } = {},
): boolean {
  if (!secret) return false;
  const parts = parseStripeSignatureHeader(header);
  if (!parts) return false;

  const tolerance = options.toleranceSeconds ?? STRIPE_SIGNATURE_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - parts.timestamp) > tolerance) return false;

  const expected = Buffer.from(
    createHmac("sha256", secret).update(`${parts.timestamp}.${rawBody}`).digest("hex"),
  );
  return parts.signatures.some((signature) => {
    const received = Buffer.from(signature);
    return received.length === expected.length && timingSafeEqual(received, expected);
  });
}

function metadataReference(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>).reference;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function paymentIntentId(value: unknown): string | null {
  if (typeof value === "string" && value.startsWith("pi_")) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const id = (value as Record<string, unknown>).id;
    if (typeof id === "string" && id.startsWith("pi_")) return id;
  }
  return null;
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

async function settleStripeSession(
  db: Db,
  entity: StripeCheckoutSessionEntity,
): Promise<Result<{ handled: boolean; duplicate: boolean }>> {
  const sessionId =
    typeof entity.id === "string" && entity.id.startsWith("cs_") ? entity.id : null;
  const reference =
    (typeof entity.client_reference_id === "string" && entity.client_reference_id.trim()
      ? entity.client_reference_id.trim()
      : null) ?? metadataReference(entity.metadata);

  let match: PaymentRow | undefined;
  if (sessionId) match = await findPaymentByOrder(db, sessionId);
  if (!match && reference) match = await findPaymentByReference(db, reference);
  if (!match) return { ok: false, message: "That payment was not found." };
  if (match.provider !== STRIPE_PROVIDER) {
    return { ok: false, message: "That payment was not opened with Stripe." };
  }

  if (entity.currency && entity.currency.toLowerCase() !== "inr") {
    return { ok: false, message: "The Stripe payment is not in INR." };
  }

  const rows = await groupRowsFor(db, match);
  const expectedPaise = rows.reduce((sum, row) => sum + row.amount, 0) * 100;
  if (typeof entity.amount_total === "number" && entity.amount_total !== expectedPaise) {
    return { ok: false, message: "The amount paid does not match the deposit due." };
  }

  const intentId = paymentIntentId(entity.payment_intent);

  let duplicate = true;
  for (const row of rows) {
    if (intentId) {
      await db
        .prepare(
          "UPDATE payments SET provider_payment_id = ? WHERE id = ? AND provider_payment_id IS NULL",
        )
        .run(intentId, row.id);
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

async function refundStripeCharge(
  db: Db,
  entity: StripeChargeEntity,
): Promise<Result<{ handled: boolean; duplicate: boolean }>> {
  const intentId = paymentIntentId(entity.payment_intent);
  const reference = metadataReference(entity.metadata);

  let match: PaymentRow | undefined;
  if (intentId) match = await findPaymentByProviderPaymentId(db, intentId);
  if (!match && reference) match = await findPaymentByReference(db, reference);
  if (!match) return { ok: false, message: "That payment was not found." };
  if (match.provider !== STRIPE_PROVIDER) {
    return { ok: false, message: "That payment was not opened with Stripe." };
  }

  if (entity.currency && entity.currency.toLowerCase() !== "inr") {
    return { ok: false, message: "The Stripe refund is not in INR." };
  }

  // Partial refunds are not modelled: any refund of the charge refunds the
  // whole deposit row, the same rule the Razorpay adapter uses.
  const refunded =
    entity.refunded === true ||
    (typeof entity.amount_refunded === "number" && entity.amount_refunded > 0);
  if (!refunded) {
    return { ok: false, message: "The Stripe charge is not refunded." };
  }

  const rows = await groupRowsFor(db, match);
  let duplicate = true;
  for (const row of rows) {
    const result = await handleWebhookEvent(db, {
      type: "payment.refunded",
      reference: row.reference,
    });
    if (!result.ok) return result;
    if (!result.value.duplicate) duplicate = false;
  }

  return { ok: true, value: { handled: true, duplicate } };
}

/**
 * Applies one verified Stripe webhook payload to the deposit records.
 * Events this app does not act on return `handled: false` so the route can
 * acknowledge them with 200 and Stripe stops retrying.
 */
export async function applyStripeWebhook(
  db: Db,
  payload: StripeWebhookPayload,
): Promise<Result<{ handled: boolean; duplicate: boolean }>> {
  const event = typeof payload.type === "string" ? payload.type : "";
  if (!event) return { ok: false, message: "The webhook event is missing." };

  const entity = payload.data?.object;

  if (
    event === "checkout.session.completed" ||
    event === "checkout.session.async_payment_succeeded"
  ) {
    if (!entity || typeof entity !== "object" || Array.isArray(entity)) {
      return { ok: false, message: "The webhook has no checkout session." };
    }
    const session = entity as StripeCheckoutSessionEntity;
    // An async payment method can complete the session before the money moves;
    // `async_payment_succeeded` (or the later paid session) settles it instead.
    if (session.payment_status !== "paid") {
      return { ok: true, value: { handled: false, duplicate: false } };
    }
    return settleStripeSession(db, session);
  }

  if (event === "charge.refunded") {
    if (!entity || typeof entity !== "object" || Array.isArray(entity)) {
      return { ok: false, message: "The webhook has no charge." };
    }
    return refundStripeCharge(db, entity as StripeChargeEntity);
  }

  return { ok: true, value: { handled: false, duplicate: false } };
}
