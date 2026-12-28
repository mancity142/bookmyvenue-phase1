import { NextResponse } from "next/server";
import { loggedRoute } from "@/lib/api";
import { getDb } from "@/lib/db";
import { verifyWebhookSignature } from "@/lib/payments";
import { applyPayoutWebhook } from "@/lib/payouts";
import { parseRazorpayxPayoutWebhook, RAZORPAYX_WEBHOOK_HEADER } from "@/lib/razorpayx";

export const dynamic = "force-dynamic";

/**
 * RazorpayX -> BookMyVenue payout status updates.
 *
 * `X-Razorpay-Signature` is checked against the HMAC-SHA256 of the raw body with
 * `RAZORPAYX_WEBHOOK_SECRET` before anything is read. A missing secret returns `503`;
 * a bad signature returns `401`.
 *
 * - `payout.processed` keeps (or marks) the payout paid with the transfer id.
 * - `payout.failed`, `payout.reversed` and `payout.rejected` reopen a paid payout to
 *   pending with the reason in `last_error`, so the next `npm run payouts` retries. When
 *   the guest deposit was already refunded, the payout is cancelled instead so the
 *   refund is kept and the owner is not paid for a refunded booking.
 * - Intermediate events (`payout.initiated`, `payout.queued`, `payout.updated`, ...) are
 *   acknowledged and ignored.
 */
export const POST = loggedRoute("POST /api/payouts/webhook", async (request: Request) => {
  const rawBody = await request.text();

  const secret = process.env.RAZORPAYX_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "RazorpayX payout webhooks are not configured on this server." },
      { status: 503 },
    );
  }

  if (
    !verifyWebhookSignature(rawBody, request.headers.get(RAZORPAYX_WEBHOOK_HEADER), secret)
  ) {
    return NextResponse.json({ error: "Invalid signature." }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  }

  const event = parseRazorpayxPayoutWebhook(payload);
  if (!event) return NextResponse.json({ received: true, ignored: true });

  const result = await applyPayoutWebhook(await getDb(), event);
  if (!result.handled) return NextResponse.json({ received: true, ignored: true });
  return NextResponse.json({
    received: true,
    duplicate: result.duplicate,
    outcome: result.outcome,
  });
});
