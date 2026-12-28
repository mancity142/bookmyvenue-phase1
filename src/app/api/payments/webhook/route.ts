import { NextResponse } from "next/server";
import { loggedRoute } from "@/lib/api";
import { getDb } from "@/lib/db";
import {
  handleWebhookEvent,
  verifyWebhookSignature,
  WEBHOOK_EVENT_TYPES,
  type WebhookEvent,
} from "@/lib/payments";
import {
  applyRazorpayWebhook,
  RAZORPAY_WEBHOOK_HEADER,
  verifyRazorpaySignature,
  type RazorpayWebhookPayload,
} from "@/lib/razorpay";
import {
  applyStripeWebhook,
  STRIPE_WEBHOOK_HEADER,
  verifyStripeSignature,
  type StripeWebhookPayload,
} from "@/lib/stripe";

export const dynamic = "force-dynamic";

type Payload = { type?: string; reference?: string };

/**
 * PSP -> BookMyVenue payment events.
 *
 * Two signed contracts share the route:
 *
 * - Razorpay (`X-Razorpay-Signature`, HMAC-SHA256 of the raw body with
 *   `RAZORPAY_WEBHOOK_SECRET`): `payment.captured` settles the deposit and
 *   `refund.processed` refunds it. The body is translated to the same internal
 *   events, so the audit trail and payout rules are shared.
 * - Stripe (`Stripe-Signature`, HMAC-SHA256 of `<timestamp>.<raw body>` with
 *   `STRIPE_WEBHOOK_SECRET`): a paid `checkout.session.completed` settles the
 *   deposit and `charge.refunded` refunds it, through the same internal events.
 * - Any other provider (`X-Payment-Signature`, HMAC-SHA256 with
 *   `PAYMENT_WEBHOOK_SECRET`): `{ type, reference }` events.
 *
 * Both are idempotent: replaying an event that is already applied returns
 * `duplicate: true` and changes nothing.
 */
export const POST = loggedRoute("POST /api/payments/webhook", async (request: Request) => {
  const rawBody = await request.text();

  const razorpaySignature = request.headers.get(RAZORPAY_WEBHOOK_HEADER);
  if (razorpaySignature !== null || request.headers.get("x-razorpay-event-id") !== null) {
    const razorpaySecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!razorpaySecret) {
      return NextResponse.json(
        { error: "Razorpay webhooks are not configured on this server." },
        { status: 503 },
      );
    }
    if (!verifyRazorpaySignature(rawBody, razorpaySignature, razorpaySecret)) {
      return NextResponse.json({ error: "Invalid signature." }, { status: 401 });
    }

    let razorpayPayload: RazorpayWebhookPayload;
    try {
      razorpayPayload = JSON.parse(rawBody) as RazorpayWebhookPayload;
    } catch {
      return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
    }

    const result = await applyRazorpayWebhook(await getDb(), razorpayPayload);
    if (!result.ok) {
      const status = result.message === "That payment was not found." ? 404 : 400;
      return NextResponse.json({ error: result.message }, { status });
    }
    if (!result.value.handled) {
      return NextResponse.json({ received: true, ignored: true });
    }
    return NextResponse.json({ received: true, duplicate: result.value.duplicate });
  }

  const stripeSignature = request.headers.get(STRIPE_WEBHOOK_HEADER);
  if (stripeSignature !== null) {
    const stripeSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!stripeSecret) {
      return NextResponse.json(
        { error: "Stripe webhooks are not configured on this server." },
        { status: 503 },
      );
    }
    if (!verifyStripeSignature(rawBody, stripeSignature, stripeSecret)) {
      return NextResponse.json({ error: "Invalid signature." }, { status: 401 });
    }

    let stripePayload: StripeWebhookPayload;
    try {
      stripePayload = JSON.parse(rawBody) as StripeWebhookPayload;
    } catch {
      return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
    }

    const result = await applyStripeWebhook(await getDb(), stripePayload);
    if (!result.ok) {
      const status = result.message === "That payment was not found." ? 404 : 400;
      return NextResponse.json({ error: result.message }, { status });
    }
    if (!result.value.handled) {
      return NextResponse.json({ received: true, ignored: true });
    }
    return NextResponse.json({ received: true, duplicate: result.value.duplicate });
  }

  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "Payment webhooks are not configured on this server." },
      { status: 503 },
    );
  }

  if (!verifyWebhookSignature(rawBody, request.headers.get("x-payment-signature"), secret)) {
    return NextResponse.json({ error: "Invalid signature." }, { status: 401 });
  }

  let payload: Payload;
  try {
    payload = JSON.parse(rawBody) as Payload;
  } catch {
    return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  }

  if (!payload.type || !payload.reference) {
    return NextResponse.json({ error: "type and reference are required." }, { status: 400 });
  }
  if (!WEBHOOK_EVENT_TYPES.includes(payload.type as WebhookEvent["type"])) {
    return NextResponse.json({ error: `Unknown event type: ${payload.type}` }, { status: 400 });
  }

  const result = await handleWebhookEvent(await getDb(), {
    type: payload.type as WebhookEvent["type"],
    reference: payload.reference,
  });

  if (!result.ok) {
    return NextResponse.json({ error: result.message }, { status: 404 });
  }

  return NextResponse.json({ received: true, duplicate: result.value.duplicate });
});
