import { errorJson, json, loggedRoute, sessionUser } from "@/lib/api";
import { createDepositCheckout } from "@/lib/checkout";
import { getDb } from "@/lib/db";
import { ensureRazorpayOrder } from "@/lib/razorpay";
import { ensureStripeSession, siteBaseUrl } from "@/lib/stripe";

export const dynamic = "force-dynamic";

type Payload = { groupId?: unknown };

/**
 * POST /api/payments/checkout
 *
 * Body: { groupId }
 *
 * Opens the deposit checkout for a confirmed request and returns the reference,
 * the amount due and where the guest pays. The call is idempotent: calling it
 * again returns the same reference, so a refresh or a retried fetch never opens a
 * second deposit.
 */
export const POST = loggedRoute("POST /api/payments/checkout", async (request: Request) => {
  const user = await sessionUser();
  if (!user) return errorJson("Sign in to pay a deposit.", 401);
  if (user.role !== "renter") return errorJson("Only guest accounts can pay a deposit.", 403);

  let payload: Payload;
  try {
    payload = (await request.json()) as Payload;
  } catch {
    return errorJson("Body must be JSON.", 400);
  }

  const groupId = typeof payload.groupId === "string" ? payload.groupId.trim() : "";
  if (!groupId) return errorJson("groupId is required.", 400);

  const db = await getDb();
  const checkout = await createDepositCheckout(db, { groupId, renterId: user.id });
  if (!checkout.ok) {
    const status = checkout.message === "That booking was not found." ? 404 : 409;
    return errorJson(checkout.message, status);
  }

  let deposit = checkout.value;
  if (deposit.provider === "razorpay" && deposit.status === "open") {
    const order = await ensureRazorpayOrder(db, { groupId: deposit.groupId });
    if (!order.ok) return errorJson(order.message, 502);
    deposit = { ...deposit, orderId: order.value.orderId, keyId: order.value.keyId };
  }
  if (deposit.provider === "stripe" && deposit.status === "open") {
    const session = await ensureStripeSession(db, {
      groupId: deposit.groupId,
      baseUrl: siteBaseUrl(request.headers),
    });
    if (!session.ok) return errorJson(session.message, 502);
    deposit = {
      ...deposit,
      sessionId: session.value.sessionId,
      url: session.value.url,
    };
  }

  return json({ deposit }, 200);
});
