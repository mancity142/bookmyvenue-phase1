import { errorJson, json, sessionUser } from "@/lib/api";
import { createDepositCheckout } from "@/lib/checkout";
import { getDb } from "@/lib/db";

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
export async function POST(request: Request) {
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

  const checkout = createDepositCheckout(getDb(), { groupId, renterId: user.id });
  if (!checkout.ok) {
    const status = checkout.message === "That booking was not found." ? 404 : 409;
    return errorJson(checkout.message, status);
  }

  return json({ deposit: checkout.value }, 200);
}
