import type { Result } from "./rules";
import type { PayoutAccount } from "./payouts";

/**
 * RazorpayX Payouts adapter.
 *
 * One POST to `/v1/payouts` per owner payout, authenticated with the RazorpayX
 * key pair (HTTP Basic, same keys as the Razorpay dashboard). The platform's
 * payout account number is `RAZORPAYX_ACCOUNT_NUMBER`; the owner's saved bank or
 * UPI details become the `fund_account`. `reference_id` is `bmv-payout-<id>`, so
 * a retried request for the same payout carries the same reference.
 *
 * A 2xx response carries the transfer id (`pout_…`), which becomes
 * `payouts.reference`. Any other response or a network error returns a message
 * that the sweep records in `payouts.last_error`.
 *
 * The demo payout provider stays the default when `PAYOUT_PROVIDER` is unset.
 */
export const RAZORPAYX_PROVIDER = "razorpayx";
export const RAZORPAYX_API_BASE = "https://api.razorpay.com/v1";
export const RAZORPAYX_WEBHOOK_HEADER = "x-razorpay-signature";

export type RazorpayxCredentials = {
  keyId: string;
  keySecret: string;
  accountNumber: string;
};

export function razorpayxCredentials(
  env: Record<string, string | undefined> = process.env,
): RazorpayxCredentials {
  return {
    keyId: env.RAZORPAYX_KEY_ID?.trim() ?? "",
    keySecret: env.RAZORPAYX_KEY_SECRET?.trim() ?? "",
    accountNumber: env.RAZORPAYX_ACCOUNT_NUMBER?.trim() ?? "",
  };
}

export type RazorpayxTransfer = {
  id: string;
  status: string;
  /** Amount in paise, as RazorpayX stores it. */
  amount: number;
  currency: string;
};

export type CreateRazorpayxPayoutOptions = {
  payoutId: number;
  /** Payout amount in whole rupees. */
  amount: number;
  account: PayoutAccount;
  owner: { name: string; email: string };
  credentials: RazorpayxCredentials;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

/** The fund account for one owner: a bank account or a UPI VPA, plus contact details. */
export function razorpayxFundAccount(
  account: PayoutAccount,
  owner: { name: string; email: string },
): Record<string, unknown> {
  const contact = {
    name: account.holder_name || owner.name,
    email: owner.email,
    phone: account.phone,
    type: "vendor",
  };
  if (account.method === "bank") {
    return {
      account_type: "bank_account",
      bank_account: {
        name: account.holder_name,
        ifsc: account.ifsc ?? "",
        account_number: account.account_number ?? "",
      },
      contact,
    };
  }
  return {
    account_type: "vpa",
    vpa: { address: account.upi_id ?? "" },
    contact,
  };
}

export function razorpayxPayoutBody(options: {
  payoutId: number;
  amount: number;
  account: PayoutAccount;
  owner: { name: string; email: string };
  accountNumber: string;
}): Record<string, unknown> {
  const { account } = options;
  return {
    account_number: options.accountNumber,
    amount: Math.round(options.amount * 100),
    currency: "INR",
    mode: account.method === "bank" ? "IMPS" : "UPI",
    purpose: "payout",
    queue_if_low_balance: false,
    reference_id: `bmv-payout-${options.payoutId}`,
    narration: "BookMyVenue payout",
    fund_account: razorpayxFundAccount(account, options.owner),
  };
}

export async function createRazorpayxPayout(
  options: CreateRazorpayxPayoutOptions,
): Promise<Result<RazorpayxTransfer>> {
  const { keyId, keySecret, accountNumber } = options.credentials;
  if (!keyId || !keySecret || !accountNumber) {
    return { ok: false, message: "RazorpayX payouts are not configured on this server." };
  }

  const amountPaise = Math.round(options.amount * 100);
  if (!Number.isFinite(options.amount) || amountPaise <= 0) {
    return { ok: false, message: "The payout amount is not valid." };
  }

  const doFetch = options.fetchImpl ?? fetch;
  const body = razorpayxPayoutBody({
    payoutId: options.payoutId,
    amount: options.amount,
    account: options.account,
    owner: options.owner,
    accountNumber,
  });

  try {
    const response = await doFetch(`${RAZORPAYX_API_BASE}/payouts`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });

    if (!response.ok) {
      let detail = "";
      try {
        const error = (await response.json()) as { error?: { description?: string } };
        if (typeof error.error?.description === "string") {
          detail = `: ${error.error.description.slice(0, 120)}`;
        }
      } catch {
        // The error body is not JSON; the status code is enough.
      }
      return { ok: false, message: `Payout provider returned HTTP ${response.status}${detail}` };
    }

    const payload = (await response.json()) as Partial<{
      id: string;
      status: string;
      amount: number;
      currency: string;
    }>;
    if (typeof payload.id !== "string" || !payload.id.startsWith("pout_")) {
      return { ok: false, message: "Payout provider returned an unexpected response." };
    }

    return {
      ok: true,
      value: {
        id: payload.id,
        status: typeof payload.status === "string" ? payload.status : "queued",
        amount: typeof payload.amount === "number" ? payload.amount : amountPaise,
        currency: typeof payload.currency === "string" ? payload.currency : "INR",
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `Could not reach the payout provider: ${message}` };
  }
}

/* --------------------------------------------------------------- webhooks */

export type RazorpayxPayoutWebhookEvent = {
  /** For example `payout.processed`, `payout.failed`, `payout.reversed`, `payout.rejected`. */
  type: string;
  /** Transfer id (`pout_…`) the event describes. */
  transferId: string;
  /** The `reference_id` we sent (`bmv-payout-<id>`), when RazorpayX echoes it back. */
  referenceId: string | null;
  /** Human-readable reason from `status_details.description` or `failure_reason`. */
  reason: string | null;
  status: string | null;
};

/**
 * Reads a RazorpayX payout webhook body. Returns null when the body has no event name
 * or no payout entity, so the route can acknowledge and ignore it.
 */
export function parseRazorpayxPayoutWebhook(payload: unknown): RazorpayxPayoutWebhookEvent | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as {
    event?: unknown;
    payload?: { payout?: { entity?: unknown } };
  };
  const type = typeof body.event === "string" ? body.event.trim() : "";
  const entity = body.payload?.payout?.entity;
  if (!type || !entity || typeof entity !== "object") return null;

  const record = entity as {
    id?: unknown;
    reference_id?: unknown;
    status?: unknown;
    failure_reason?: unknown;
    status_details?: { description?: unknown; reason?: unknown };
  };
  const transferId = typeof record.id === "string" ? record.id.trim() : "";
  if (!transferId) return null;

  const description =
    typeof record.status_details?.description === "string"
      ? record.status_details.description.trim()
      : "";
  const failureReason =
    typeof record.failure_reason === "string" ? record.failure_reason.trim() : "";
  const reasonCode =
    typeof record.status_details?.reason === "string" ? record.status_details.reason.trim() : "";

  return {
    type,
    transferId,
    referenceId:
      typeof record.reference_id === "string" && record.reference_id.trim()
        ? record.reference_id.trim()
        : null,
    reason: description || failureReason || reasonCode || null,
    status: typeof record.status === "string" ? record.status.trim() : null,
  };
}
