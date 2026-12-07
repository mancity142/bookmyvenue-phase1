import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import {
  handleWebhookEvent,
  verifyWebhookSignature,
  WEBHOOK_EVENT_TYPES,
  type WebhookEvent,
} from "@/lib/payments";

export const dynamic = "force-dynamic";

type Payload = { type?: string; reference?: string };

/**
 * PSP -> BookMyVenue payment events.
 *
 * The body is verified against `PAYMENT_WEBHOOK_SECRET` before anything is read, and
 * the handler is idempotent: replaying `payment.succeeded` for a reference that is
 * already paid returns `duplicate: true` and changes nothing.
 */
export async function POST(request: Request) {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "Payment webhooks are not configured on this server." },
      { status: 503 },
    );
  }

  const rawBody = await request.text();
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

  const result = handleWebhookEvent(getDb(), {
    type: payload.type as WebhookEvent["type"],
    reference: payload.reference,
  });

  if (!result.ok) {
    return NextResponse.json({ error: result.message }, { status: 404 });
  }

  return NextResponse.json({ received: true, duplicate: result.value.duplicate });
}
