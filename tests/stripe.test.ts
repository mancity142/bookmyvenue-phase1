import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import {
  applyStripeWebhook,
  createStripeCheckoutSession,
  ensureStripeSession,
  siteBaseUrl,
  verifyStripeSignature,
} from "../src/lib/stripe";
import { openDepositOnConfirmation } from "../src/lib/payments";
import { createDepositCheckout, getCheckoutView, payDeposit } from "../src/lib/checkout";
import { listPayouts, payoutSummary } from "../src/lib/payouts";
import { createBookingGroup } from "../src/lib/rules";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";
const ENV = {
  PAYMENT_PROVIDER: "stripe",
  STRIPE_SECRET_KEY: "sk_test_key",
  STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
};
const BASE_URL = "https://bookmyvenue.test";
const SESSION_ID = "cs_test_ABC123";
const SESSION_URL = "https://checkout.stripe.com/c/pay/cs_test_ABC123";

type FetchCall = { url: string; init: RequestInit };

function stubFetch(handler: (call: FetchCall) => { status?: number; body: unknown }) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    const reply = handler(call);
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function sessionBody(overrides: Record<string, unknown> = {}) {
  return {
    id: SESSION_ID,
    object: "checkout.session",
    url: SESSION_URL,
    status: "open",
    amount_total: 1050000,
    currency: "inr",
    payment_status: "unpaid",
    ...overrides,
  };
}

async function stripeGroup(fixture: Fixture, slots: string[] = ["evening"]) {
  const created = await createBookingGroup(fixture.db, {
    venueId: fixture.banquet,
    renterId: fixture.riya,
    date: DATE,
    slots,
    guests: 40,
    price: 42000,
  });
  if (!created.ok) throw new Error(`fixture booking was rejected: ${created.message}`);

  await fixture.db
    .prepare("UPDATE bookings SET status = 'confirmed' WHERE group_id = ?")
    .run(created.value.groupId);
  for (const bookingId of created.value.bookingIds) {
    await openDepositOnConfirmation(fixture.db, bookingId, 42000, { provider: "stripe" });
  }

  return created.value;
}

async function groupPayments(fixture: Fixture, groupId: string) {
  return await fixture.db
    .prepare(
      `SELECT p.reference, p.status, p.provider_payment_id, p.provider_order_id
       FROM payments p JOIN bookings b ON b.id = p.booking_id
       WHERE b.group_id = ? ORDER BY p.id`,
    )
    .all(groupId) as {
    reference: string;
    status: string;
    provider_payment_id: string | null;
    provider_order_id: string | null;
  }[];
}

describe("stripe checkout sessions", () => {
  it("posts the summed deposit in paise as a form with bearer auth", async () => {
    const { calls, fetchImpl } = stubFetch(() => ({ body: sessionBody() }));

    const result = await createStripeCheckoutSession({
      amount: 10500,
      reference: "stripe_abc",
      groupId: "group-1",
      successUrl: `${BASE_URL}/checkout/stripe_abc`,
      cancelUrl: `${BASE_URL}/checkout/stripe_abc`,
      env: ENV,
      fetchImpl,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.id, SESSION_ID);
    assert.equal(result.value.url, SESSION_URL);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.stripe.com/v1/checkout/sessions");
    assert.equal(calls[0].init.method, "POST");

    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(headers.authorization, "Bearer sk_test_key");
    assert.equal(headers["content-type"], "application/x-www-form-urlencoded");

    const form = new URLSearchParams(String(calls[0].init.body));
    assert.equal(form.get("mode"), "payment");
    assert.equal(form.get("success_url"), `${BASE_URL}/checkout/stripe_abc`);
    assert.equal(form.get("cancel_url"), `${BASE_URL}/checkout/stripe_abc`);
    assert.equal(form.get("client_reference_id"), "stripe_abc");
    assert.equal(form.get("line_items[0][quantity]"), "1");
    assert.equal(form.get("line_items[0][price_data][currency]"), "inr");
    assert.equal(form.get("line_items[0][price_data][unit_amount]"), "1050000");
    assert.equal(form.get("metadata[reference]"), "stripe_abc");
    assert.equal(form.get("metadata[group_id]"), "group-1");
    assert.equal(form.get("payment_intent_data[metadata][reference]"), "stripe_abc");
    assert.equal(form.get("payment_intent_data[metadata][group_id]"), "group-1");
  });

  it("refuses to call Stripe when the secret key is missing", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response("{}");
    }) as typeof fetch;

    const result = await createStripeCheckoutSession({
      amount: 10500,
      reference: "stripe_abc",
      successUrl: `${BASE_URL}/checkout/stripe_abc`,
      cancelUrl: `${BASE_URL}/checkout/stripe_abc`,
      env: { PAYMENT_PROVIDER: "stripe" },
      fetchImpl,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.message, /STRIPE_SECRET_KEY/);
    assert.equal(called, false);
  });

  it("reports a rejected session without throwing", async () => {
    const { fetchImpl } = stubFetch(() => ({ status: 400, body: { error: { message: "bad" } } }));
    const result = await createStripeCheckoutSession({
      amount: 10500,
      reference: "stripe_abc",
      successUrl: `${BASE_URL}/checkout/stripe_abc`,
      cancelUrl: `${BASE_URL}/checkout/stripe_abc`,
      env: ENV,
      fetchImpl,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.message, /HTTP 400/);
  });

  it("reports a network failure without throwing", async () => {
    const fetchImpl = (async () => {
      throw new Error("socket hang up");
    }) as typeof fetch;
    const result = await createStripeCheckoutSession({
      amount: 10500,
      reference: "stripe_abc",
      successUrl: `${BASE_URL}/checkout/stripe_abc`,
      cancelUrl: `${BASE_URL}/checkout/stripe_abc`,
      env: ENV,
      fetchImpl,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.message, /Could not reach Stripe/);
  });

  it("rejects a response without a hosted checkout url", async () => {
    const { fetchImpl } = stubFetch(() => ({
      body: { id: "cs_test_bad", url: "javascript:alert(1)" },
    }));
    const result = await createStripeCheckoutSession({
      amount: 10500,
      reference: "stripe_abc",
      successUrl: `${BASE_URL}/checkout/stripe_abc`,
      cancelUrl: `${BASE_URL}/checkout/stripe_abc`,
      env: ENV,
      fetchImpl,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.message, /unexpected checkout response/);
  });

  it("builds return links from APP_URL or the request headers", async () => {
    const headers = new Headers({ host: "127.0.0.1:3000" });
    assert.equal(siteBaseUrl(headers, {}), "http://127.0.0.1:3000");
    assert.equal(siteBaseUrl(headers, { APP_URL: "https://bmv.example/" }), "https://bmv.example");
    assert.equal(
      siteBaseUrl(
        new Headers({ host: "internal:3000", "x-forwarded-host": "bmv.example", "x-forwarded-proto": "https" }),
        {},
      ),
      "https://bmv.example",
    );
    assert.equal(siteBaseUrl(headers, { APP_URL: "javascript:alert(1)" }), "http://127.0.0.1:3000");
  });
});

describe("stripe checkout sessions per group", () => {
  it("creates the session once and reuses it on the next open", async () => {
    const fixture = await createFixture();
    try {
      const group = await stripeGroup(fixture, ["morning", "evening"]);
      const { calls, fetchImpl } = stubFetch((call) => ({
        body: sessionBody({ amount_total: 2100000 }),
      }));

      const first = await ensureStripeSession(fixture.db, {
        groupId: group.groupId,
        baseUrl: BASE_URL,
        env: ENV,
        fetchImpl,
      });
      assert.equal(first.ok, true);
      if (!first.ok) return;
      assert.equal(first.value.sessionId, SESSION_ID);
      assert.equal(first.value.url, SESSION_URL);
      assert.equal(first.value.amount, 21000);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].init.method, "POST");

      const postBody = new URLSearchParams(String(calls[0].init.body));
      assert.equal(postBody.get("line_items[0][price_data][unit_amount]"), "2100000");
      const reference = (await groupPayments(fixture, group.groupId))[0].reference;
      assert.equal(postBody.get("success_url"), `${BASE_URL}/checkout/${reference}`);

      const second = await ensureStripeSession(fixture.db, {
        groupId: group.groupId,
        baseUrl: BASE_URL,
        env: ENV,
        fetchImpl,
      });
      assert.equal(second.ok, true);
      if (second.ok) {
        assert.equal(second.value.sessionId, SESSION_ID);
        assert.equal(second.value.url, SESSION_URL);
      }
      assert.equal(calls.length, 2);
      assert.equal(calls[1].init.method, "GET");
      assert.equal(calls[1].url, `https://api.stripe.com/v1/checkout/sessions/${SESSION_ID}`);
      assert.equal(calls.filter((call) => call.init.method === "POST").length, 1);
    } finally {
      await fixture.close();
    }
  });

  it("opens a fresh session when the stored one has expired", async () => {
    const fixture = await createFixture();
    try {
      const group = await stripeGroup(fixture);
      let created = 0;
      const { calls, fetchImpl } = stubFetch((call) => {
        if (call.init.method === "POST") {
          created += 1;
          return {
            body: sessionBody({
              id: created === 1 ? "cs_test_OLD" : "cs_test_NEW",
              url: created === 1 ? "https://checkout.stripe.com/old" : "https://checkout.stripe.com/new",
            }),
          };
        }
        return {
          body: sessionBody({ id: "cs_test_OLD", url: "https://checkout.stripe.com/old", status: "expired" }),
        };
      });

      const first = await ensureStripeSession(fixture.db, {
        groupId: group.groupId,
        baseUrl: BASE_URL,
        env: ENV,
        fetchImpl,
      });
      assert.equal(first.ok, true);
      if (first.ok) assert.equal(first.value.sessionId, "cs_test_OLD");

      const second = await ensureStripeSession(fixture.db, {
        groupId: group.groupId,
        baseUrl: BASE_URL,
        env: ENV,
        fetchImpl,
      });
      assert.equal(second.ok, true);
      if (!second.ok) return;
      assert.equal(second.value.sessionId, "cs_test_NEW");
      assert.equal(second.value.url, "https://checkout.stripe.com/new");
      assert.equal(calls.filter((call) => call.init.method === "POST").length, 2);

      const stored = (await groupPayments(fixture, group.groupId))[0];
      assert.equal(stored.provider_order_id, "cs_test_NEW");
    } finally {
      await fixture.close();
    }
  });

  it("refuses to open a new session on a completed checkout", async () => {
    const fixture = await createFixture();
    try {
      const group = await stripeGroup(fixture);
      const { fetchImpl } = stubFetch((call) =>
        call.init.method === "POST"
          ? { body: sessionBody() }
          : { body: sessionBody({ status: "complete" }) },
      );

      const first = await ensureStripeSession(fixture.db, {
        groupId: group.groupId,
        baseUrl: BASE_URL,
        env: ENV,
        fetchImpl,
      });
      assert.equal(first.ok, true);

      const second = await ensureStripeSession(fixture.db, {
        groupId: group.groupId,
        baseUrl: BASE_URL,
        env: ENV,
        fetchImpl,
      });
      assert.equal(second.ok, false);
      if (!second.ok) assert.match(second.message, /already completed this checkout/);
    } finally {
      await fixture.close();
    }
  });

  it("exposes the session id on the group checkout and keeps the local page", async () => {
    const fixture = await createFixture();
    try {
      const group = await stripeGroup(fixture);
      const { fetchImpl } = stubFetch(() => ({ body: sessionBody() }));
      const session = await ensureStripeSession(fixture.db, {
        groupId: group.groupId,
        baseUrl: BASE_URL,
        env: ENV,
        fetchImpl,
      });
      assert.equal(session.ok, true);

      const checkout = await createDepositCheckout(fixture.db, {
        groupId: group.groupId,
        renterId: fixture.riya,
        env: ENV,
      });
      assert.equal(checkout.ok, true);
      if (!checkout.ok) return;
      assert.equal(checkout.value.provider, "stripe");
      assert.equal(checkout.value.status, "open");
      assert.equal(checkout.value.sessionId, SESSION_ID);
      assert.match(checkout.value.url ?? "", /^\/checkout\/stripe_/);
      assert.equal(checkout.value.orderId, null);
      assert.equal(checkout.value.keyId, null);

      const view = await getCheckoutView(fixture.db, checkout.value.reference, ENV);
      assert.equal(view?.sessionId, SESSION_ID);

      const paid = await payDeposit(fixture.db, checkout.value.reference, fixture.riya);
      assert.equal(paid.ok, false);
      if (!paid.ok) assert.match(paid.message, /stripe/);
    } finally {
      await fixture.close();
    }
  });

  it("refuses a group that is not on the stripe provider", async () => {
    const fixture = await createFixture();
    try {
      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["evening"],
        guests: 40,
        price: 42000,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      await fixture.db
        .prepare("UPDATE bookings SET status = 'confirmed' WHERE group_id = ?")
        .run(created.value.groupId);
      await createDepositCheckout(fixture.db, {
        groupId: created.value.groupId,
        renterId: fixture.riya,
      });

      const result = await ensureStripeSession(fixture.db, {
        groupId: created.value.groupId,
        baseUrl: BASE_URL,
        env: ENV,
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.message, "This deposit is not collected by Stripe.");
    } finally {
      await fixture.close();
    }
  });

  it("keeps the demo provider working as the default fallback", async () => {
    const fixture = await createFixture();
    try {
      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["evening"],
        guests: 40,
        price: 42000,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      await fixture.db
        .prepare("UPDATE bookings SET status = 'confirmed' WHERE group_id = ?")
        .run(created.value.groupId);

      const checkout = await createDepositCheckout(fixture.db, {
        groupId: created.value.groupId,
        renterId: fixture.riya,
        env: {},
      });
      assert.equal(checkout.ok, true);
      if (!checkout.ok) return;
      assert.equal(checkout.value.provider, "demo");
      assert.equal(checkout.value.sessionId, null);
      assert.equal(checkout.value.url, `/checkout/${checkout.value.reference}`);

      const paid = await payDeposit(fixture.db, checkout.value.reference, fixture.riya);
      assert.equal(paid.ok, true);
    } finally {
      await fixture.close();
    }
  });
});

describe("stripe webhook signatures", () => {
  const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", data: {} });
  const NOW = 1_700_000_000_000;

  function sign(timestamp: number, secret = ENV.STRIPE_WEBHOOK_SECRET): string {
    const digest = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    return `t=${timestamp},v1=${digest}`;
  }

  it("accepts the HMAC-SHA256 of timestamp.body within the tolerance", async () => {
    const header = sign(NOW / 1000);
    assert.equal(verifyStripeSignature(body, header, ENV.STRIPE_WEBHOOK_SECRET, { now: NOW }), true);
    const [timestampPart, signaturePart] = header.split(",");
    assert.equal(
      verifyStripeSignature(
        body,
        `${timestampPart},${signaturePart.split("=")[0]}=${signaturePart.split("=")[1].toUpperCase()}`,
        ENV.STRIPE_WEBHOOK_SECRET,
        { now: NOW },
      ),
      true,
    );
  });

  it("accepts when any one of several v1 signatures matches", async () => {
    const valid = sign(NOW / 1000).split(",")[1];
    const header = `t=${NOW / 1000},v1=deadbeef,${valid}`;
    assert.equal(verifyStripeSignature(body, header, ENV.STRIPE_WEBHOOK_SECRET, { now: NOW }), true);
  });

  it("rejects a missing, malformed or wrong-secret signature", async () => {
    const header = sign(NOW / 1000);
    assert.equal(verifyStripeSignature(body, null, ENV.STRIPE_WEBHOOK_SECRET, { now: NOW }), false);
    assert.equal(verifyStripeSignature(body, "deadbeef", ENV.STRIPE_WEBHOOK_SECRET, { now: NOW }), false);
    assert.equal(
      verifyStripeSignature(body, `v1=${header.split("v1=")[1]}`, ENV.STRIPE_WEBHOOK_SECRET, { now: NOW }),
      false,
    );
    assert.equal(verifyStripeSignature(body, header, "other_secret", { now: NOW }), false);
    assert.equal(verifyStripeSignature(body, header, "", { now: NOW }), false);
    assert.equal(
      verifyStripeSignature(body, `t=notanumber,v1=${header.split("v1=")[1]}`, ENV.STRIPE_WEBHOOK_SECRET, {
        now: NOW,
      }),
      false,
    );
  });

  it("rejects a tampered body and a timestamp outside the tolerance", async () => {
    const header = sign(NOW / 1000);
    assert.equal(
      verifyStripeSignature(`${body} `, header, ENV.STRIPE_WEBHOOK_SECRET, { now: NOW }),
      false,
    );
    assert.equal(
      verifyStripeSignature(body, header, ENV.STRIPE_WEBHOOK_SECRET, { now: NOW + 301_000 }),
      false,
    );
    assert.equal(
      verifyStripeSignature(body, header, ENV.STRIPE_WEBHOOK_SECRET, { now: NOW - 301_000 }),
      false,
    );
    assert.equal(
      verifyStripeSignature(body, header, ENV.STRIPE_WEBHOOK_SECRET, { now: NOW + 299_000, toleranceSeconds: 300 }),
      true,
    );
  });
});

describe("stripe webhook handling", () => {
  async function groupWithSession(fixture: Fixture, slots: string[] = ["evening"]) {
    const group = await stripeGroup(fixture, slots);
    const { fetchImpl } = stubFetch(() => ({ body: sessionBody() }));
    const session = await ensureStripeSession(fixture.db, {
      groupId: group.groupId,
      baseUrl: BASE_URL,
      env: ENV,
      fetchImpl,
    });
    if (!session.ok) throw new Error(session.message);
    return group;
  }

  function paidSession(overrides: Record<string, unknown> = {}) {
    return {
      id: "evt_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: SESSION_ID,
          object: "checkout.session",
          amount_total: 1050000,
          currency: "inr",
          payment_status: "paid",
          payment_intent: "pi_ABC123",
          client_reference_id: "unused",
          ...overrides,
        },
      },
    };
  }

  it("captures every deposit row on checkout.session.completed and is idempotent", async () => {
    const fixture = await createFixture();
    try {
      const group = await groupWithSession(fixture, ["morning", "evening"]);
      const payload = paidSession({ amount_total: 2100000 });

      const first = await applyStripeWebhook(fixture.db, payload);
      assert.equal(first.ok, true);
      if (first.ok) {
        assert.equal(first.value.handled, true);
        assert.equal(first.value.duplicate, false);
      }

      const rows = await groupPayments(fixture, group.groupId);
      assert.equal(rows.length, 2);
      assert.deepEqual(
        rows.map((row) => row.status),
        ["paid", "paid"],
      );
      assert.deepEqual(
        rows.map((row) => row.provider_payment_id),
        ["pi_ABC123", "pi_ABC123"],
      );

      const payouts = await listPayouts(fixture.db, fixture.maya);
      assert.equal(payouts.length, 2);
      assert.ok(payouts.every((payout) => payout.status === "pending"));
      assert.deepEqual(await payoutSummary(fixture.db, fixture.maya), { pending: 84000, paid: 0 });

      const replay = await applyStripeWebhook(fixture.db, payload);
      assert.equal(replay.ok, true);
      if (replay.ok) assert.equal(replay.value.duplicate, true);

      const events = await fixture.db
        .prepare("SELECT type, duplicate FROM payment_events ORDER BY id")
        .all() as { type: string; duplicate: number }[];
      assert.equal(events.length, 4);
      assert.equal(events[0].type, "payment.succeeded");
      assert.equal(events[0].duplicate, 0);
      assert.equal(events[2].duplicate, 1);
    } finally {
      await fixture.close();
    }
  });

  it("matches the group by our reference when the session id is not stored", async () => {
    const fixture = await createFixture();
    try {
      const group = await stripeGroup(fixture);
      const reference = (await groupPayments(fixture, group.groupId))[0].reference;

      const result = await applyStripeWebhook(fixture.db, {
        id: "evt_2",
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_test_OTHER",
            amount_total: 1050000,
            currency: "inr",
            payment_status: "paid",
            payment_intent: { id: "pi_OTHER_TAB" },
            client_reference_id: reference,
          },
        },
      });
      assert.equal(result.ok, true);
      if (result.ok) assert.equal(result.value.handled, true);

      const rows = await groupPayments(fixture, group.groupId);
      assert.equal(rows[0].status, "paid");
      assert.equal(rows[0].provider_payment_id, "pi_OTHER_TAB");
    } finally {
      await fixture.close();
    }
  });

  it("ignores a completed session that is not paid yet", async () => {
    const fixture = await createFixture();
    try {
      const group = await groupWithSession(fixture);
      const result = await applyStripeWebhook(
        fixture.db,
        paidSession({ payment_status: "unpaid", payment_intent: null }),
      );
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.value.handled, false);
        assert.equal(result.value.duplicate, false);
      }
      assert.equal((await groupPayments(fixture, group.groupId))[0].status, "authorised");
    } finally {
      await fixture.close();
    }
  });

  it("rejects a payment whose amount does not match the deposit due", async () => {
    const fixture = await createFixture();
    try {
      const group = await groupWithSession(fixture);
      const result = await applyStripeWebhook(fixture.db, paidSession({ amount_total: 100 }));
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.message, /does not match the deposit due/);
      assert.equal((await groupPayments(fixture, group.groupId))[0].status, "authorised");
    } finally {
      await fixture.close();
    }
  });

  it("rejects a payment that is not in INR", async () => {
    const fixture = await createFixture();
    try {
      await groupWithSession(fixture);
      const result = await applyStripeWebhook(fixture.db, paidSession({ currency: "usd" }));
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.message, /not in INR/);
    } finally {
      await fixture.close();
    }
  });

  it("rejects a session spent on another provider's deposit", async () => {
    const fixture = await createFixture();
    try {
      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["evening"],
        guests: 40,
        price: 42000,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      await fixture.db
        .prepare("UPDATE bookings SET status = 'confirmed' WHERE group_id = ?")
        .run(created.value.groupId);
      const checkout = await createDepositCheckout(fixture.db, {
        groupId: created.value.groupId,
        renterId: fixture.riya,
      });
      assert.equal(checkout.ok, true);
      if (!checkout.ok) return;

      const result = await applyStripeWebhook(
        fixture.db,
        paidSession({ id: "cs_test_MISSING", client_reference_id: checkout.value.reference }),
      );
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.message, "That payment was not opened with Stripe.");
    } finally {
      await fixture.close();
    }
  });

  it("rejects an unknown session or reference", async () => {
    const fixture = await createFixture();
    try {
      const result = await applyStripeWebhook(
        fixture.db,
        paidSession({ id: "cs_test_MISSING", client_reference_id: "stripe_missing" }),
      );
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.message, "That payment was not found.");
    } finally {
      await fixture.close();
    }
  });

  it("refunds the group on charge.refunded and cancels the pending payout", async () => {
    const fixture = await createFixture();
    try {
      const group = await groupWithSession(fixture, ["morning", "evening"]);
      assert.equal(
        (await applyStripeWebhook(fixture.db, paidSession({ amount_total: 2100000, payment_intent: "pi_REFUNDME" }))).ok,
        true,
      );

      const refund = {
        id: "evt_refund",
        type: "charge.refunded",
        data: {
          object: {
            id: "ch_ABC123",
            object: "charge",
            payment_intent: "pi_REFUNDME",
            amount: 2100000,
            amount_refunded: 2100000,
            currency: "inr",
            refunded: true,
          },
        },
      };

      const first = await applyStripeWebhook(fixture.db, refund);
      assert.equal(first.ok, true);
      if (first.ok) {
        assert.equal(first.value.handled, true);
        assert.equal(first.value.duplicate, false);
      }

      assert.deepEqual(
        (await groupPayments(fixture, group.groupId)).map((row) => row.status),
        ["refunded", "refunded"],
      );
      assert.ok((await listPayouts(fixture.db, fixture.maya)).every((payout) => payout.status === "cancelled"));

      const replay = await applyStripeWebhook(fixture.db, refund);
      assert.equal(replay.ok, true);
      if (replay.ok) assert.equal(replay.value.duplicate, true);
    } finally {
      await fixture.close();
    }
  });

  it("refunds a partial charge by metadata reference when the payment intent is absent", async () => {
    const fixture = await createFixture();
    try {
      const group = await groupWithSession(fixture);
      const reference = (await groupPayments(fixture, group.groupId))[0].reference;
      assert.equal(
        (await applyStripeWebhook(fixture.db, paidSession({ payment_intent: "pi_META" }))).ok,
        true,
      );

      const result = await applyStripeWebhook(fixture.db, {
        id: "evt_partial",
        type: "charge.refunded",
        data: {
          object: {
            id: "ch_PARTIAL",
            object: "charge",
            amount: 1050000,
            amount_refunded: 100,
            currency: "inr",
            refunded: false,
            metadata: { reference },
          },
        },
      });
      assert.equal(result.ok, true);
      if (result.ok) assert.equal(result.value.handled, true);
      assert.equal((await groupPayments(fixture, group.groupId))[0].status, "refunded");
      assert.ok((await listPayouts(fixture.db, fixture.maya)).every((payout) => payout.status === "cancelled"));
    } finally {
      await fixture.close();
    }
  });

  it("does not refund when the charge is not refunded", async () => {
    const fixture = await createFixture();
    try {
      await groupWithSession(fixture);
      assert.equal(
        (await applyStripeWebhook(fixture.db, paidSession({ payment_intent: "pi_NO_REFUND" }))).ok,
        true,
      );
      const result = await applyStripeWebhook(fixture.db, {
        id: "evt_no_refund",
        type: "charge.refunded",
        data: {
          object: {
            id: "ch_NO_REFUND",
            payment_intent: "pi_NO_REFUND",
            amount: 1050000,
            amount_refunded: 0,
            currency: "inr",
            refunded: false,
          },
        },
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.message, /not refunded/);
    } finally {
      await fixture.close();
    }
  });

  it("acknowledges events this app does not handle", async () => {
    const fixture = await createFixture();
    try {
      const result = await applyStripeWebhook(fixture.db, {
        id: "evt_other",
        type: "payment_intent.created",
        data: { object: {} },
      });
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.value.handled, false);
        assert.equal(result.value.duplicate, false);
      }
    } finally {
      await fixture.close();
    }
  });
});
