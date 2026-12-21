import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyRazorpayWebhook,
  createRazorpayOrder,
  ensureRazorpayOrder,
  razorpayReceipt,
  verifyRazorpaySignature,
} from "../src/lib/razorpay";
import { openDepositOnConfirmation, signWebhookPayload } from "../src/lib/payments";
import { createDepositCheckout, payDeposit } from "../src/lib/checkout";
import { listPayouts, payoutSummary } from "../src/lib/payouts";
import { createBookingGroup } from "../src/lib/rules";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";
const ENV = {
  PAYMENT_PROVIDER: "razorpay",
  RAZORPAY_KEY_ID: "rzp_test_key",
  RAZORPAY_KEY_SECRET: "rzp_test_secret",
  RAZORPAY_WEBHOOK_SECRET: "rzp_test_webhook",
};

type FetchCall = { url: string; init: RequestInit };

function stubFetch(responseBody: unknown, status = 200) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(responseBody), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function razorpayGroup(fixture: Fixture, slots: string[] = ["evening"]) {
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
    await openDepositOnConfirmation(fixture.db, bookingId, 42000, { provider: "razorpay" });
  }

  return created.value;
}

describe("razorpay order creation", () => {
  it("posts the summed deposit in paise with basic auth and our reference in the notes", async () => {
    const { calls, fetchImpl } = stubFetch({
      id: "order_RB58MiP5SPFYyM",
      amount: 1050000,
      currency: "INR",
      receipt: "razorpay_abc",
      status: "created",
    });

    const result = await createRazorpayOrder({
      amount: 10500,
      reference: "razorpay_abc",
      groupId: "group-1",
      env: ENV,
      fetchImpl,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.id, "order_RB58MiP5SPFYyM");
    assert.equal(result.value.amount, 1050000);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.razorpay.com/v1/orders");
    assert.equal(calls[0].init.method, "POST");

    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(
      headers.authorization,
      `Basic ${Buffer.from("rzp_test_key:rzp_test_secret").toString("base64")}`,
    );

    const body = JSON.parse(String(calls[0].init.body)) as {
      amount: number;
      currency: string;
      receipt: string;
      notes: { reference: string; group_id: string };
    };
    assert.equal(body.amount, 1050000);
    assert.equal(body.currency, "INR");
    assert.equal(body.receipt, "razorpay_abc");
    assert.deepEqual(body.notes, { reference: "razorpay_abc", group_id: "group-1" });
  });

  it("keeps the receipt within Razorpay's 40-character limit", async () => {
    const reference = "razorpay_12345678-1234-1234-1234-123456789012";
    assert.ok(reference.length > 40);
    assert.equal(razorpayReceipt(reference).length, 40);
    assert.equal(razorpayReceipt("short_ref"), "short_ref");
  });

  it("refuses to call Razorpay when the keys are missing", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response("{}");
    }) as typeof fetch;

    const result = await createRazorpayOrder({
      amount: 10500,
      reference: "razorpay_abc",
      env: { PAYMENT_PROVIDER: "razorpay" },
      fetchImpl,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.message, /RAZORPAY_KEY_ID/);
    assert.equal(called, false);
  });

  it("reports a rejected order without throwing", async () => {
    const { fetchImpl } = stubFetch({ error: { description: "bad request" } }, 400);
    const result = await createRazorpayOrder({
      amount: 10500,
      reference: "razorpay_abc",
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
    const result = await createRazorpayOrder({
      amount: 10500,
      reference: "razorpay_abc",
      env: ENV,
      fetchImpl,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.message, /Could not reach Razorpay/);
  });
});

describe("razorpay webhook signatures", () => {
  const body = JSON.stringify({ event: "payment.captured", payload: {} });

  it("accepts the HMAC-SHA256 hex digest of the raw body", async () => {
    const signature = signWebhookPayload(body, ENV.RAZORPAY_WEBHOOK_SECRET);
    assert.equal(verifyRazorpaySignature(body, signature, ENV.RAZORPAY_WEBHOOK_SECRET), true);
    assert.equal(
      verifyRazorpaySignature(body, signature.toUpperCase(), ENV.RAZORPAY_WEBHOOK_SECRET),
      true,
    );
  });

  it("rejects a missing, malformed or wrong-secret signature", async () => {
    const signature = signWebhookPayload(body, ENV.RAZORPAY_WEBHOOK_SECRET);
    assert.equal(verifyRazorpaySignature(body, null, ENV.RAZORPAY_WEBHOOK_SECRET), false);
    assert.equal(verifyRazorpaySignature(body, "deadbeef", ENV.RAZORPAY_WEBHOOK_SECRET), false);
    assert.equal(verifyRazorpaySignature(body, signature, "other_secret"), false);
    assert.equal(verifyRazorpaySignature(body, signature, ""), false);
    assert.equal(verifyRazorpaySignature(`${body} `, signature, ENV.RAZORPAY_WEBHOOK_SECRET), false);
  });
});

describe("razorpay checkout orders", () => {
  it("creates the order once and reuses it on the next call", async () => {
    const fixture = await createFixture();
    try {
      const group = await razorpayGroup(fixture, ["morning", "evening"]);
      const { calls, fetchImpl } = stubFetch({
        id: "order_ABC123",
        amount: 2100000,
        currency: "INR",
        status: "created",
      });

      const first = await ensureRazorpayOrder(fixture.db, {
        groupId: group.groupId,
        env: ENV,
        fetchImpl,
      });
      assert.equal(first.ok, true);
      if (!first.ok) return;
      assert.equal(first.value.orderId, "order_ABC123");
      assert.equal(first.value.keyId, "rzp_test_key");
      assert.equal(first.value.amount, 21000);
      assert.equal(calls.length, 1);

      const orderBody = JSON.parse(String(calls[0].init.body)) as { amount: number };
      assert.equal(orderBody.amount, 2100000);

      const second = await ensureRazorpayOrder(fixture.db, {
        groupId: group.groupId,
        env: ENV,
        fetchImpl,
      });
      assert.equal(second.ok, true);
      if (second.ok) assert.equal(second.value.orderId, "order_ABC123");
      assert.equal(calls.length, 1);
    } finally {
      await fixture.close();
    }
  });

  it("exposes the stored order id and public key on the group checkout", async () => {
    const fixture = await createFixture();
    try {
      const group = await razorpayGroup(fixture);
      const { fetchImpl } = stubFetch({ id: "order_GROUP1", currency: "INR" });
      const order = await ensureRazorpayOrder(fixture.db, {
        groupId: group.groupId,
        env: ENV,
        fetchImpl,
      });
      assert.equal(order.ok, true);

      const checkout = await createDepositCheckout(fixture.db, {
        groupId: group.groupId,
        renterId: fixture.riya,
        env: ENV,
      });
      assert.equal(checkout.ok, true);
      if (!checkout.ok) return;
      assert.equal(checkout.value.provider, "razorpay");
      assert.equal(checkout.value.orderId, "order_GROUP1");
      assert.equal(checkout.value.keyId, "rzp_test_key");
      assert.equal(checkout.value.url, `/checkout/${checkout.value.reference}`);
    } finally {
      await fixture.close();
    }
  });

  it("refuses a group that is not on the razorpay provider", async () => {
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

      const result = await ensureRazorpayOrder(fixture.db, {
        groupId: created.value.groupId,
        env: ENV,
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.message, "This deposit is not collected by Razorpay.");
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
      assert.equal(checkout.value.orderId, null);
      assert.equal(checkout.value.keyId, null);
      assert.equal(checkout.value.url, `/checkout/${checkout.value.reference}`);

      const paid = await payDeposit(fixture.db, checkout.value.reference, fixture.riya);
      assert.equal(paid.ok, true);
    } finally {
      await fixture.close();
    }
  });
});

describe("razorpay webhook handling", () => {
  async function groupWithOrder(fixture: Fixture, slots: string[] = ["evening"]) {
    const group = await razorpayGroup(fixture, slots);
    const { fetchImpl } = stubFetch({ id: "order_ABC123", currency: "INR" });
    const order = await ensureRazorpayOrder(fixture.db, {
      groupId: group.groupId,
      env: ENV,
      fetchImpl,
    });
    if (!order.ok) throw new Error(order.message);
    return group;
  }

  it("captures every deposit row in the group on payment.captured and is idempotent", async () => {
    const fixture = await createFixture();
    try {
      const group = await groupWithOrder(fixture, ["morning", "evening"]);
      const payload = {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_ABC123",
              order_id: "order_ABC123",
              amount: 2100000,
              currency: "INR",
              status: "captured",
              notes: { reference: "unused" },
            },
          },
        },
      };

      const first = await applyRazorpayWebhook(fixture.db, payload);
      assert.equal(first.ok, true);
      if (first.ok) {
        assert.equal(first.value.handled, true);
        assert.equal(first.value.duplicate, false);
      }

      const rows = await fixture.db
        .prepare(
          `SELECT p.reference, p.status, p.provider_payment_id
           FROM payments p JOIN bookings b ON b.id = p.booking_id
           WHERE b.group_id = ? ORDER BY p.id`,
        )
        .all(group.groupId) as {
        reference: string;
        status: string;
        provider_payment_id: string | null;
      }[];
      assert.equal(rows.length, 2);
      assert.deepEqual(
        rows.map((row) => row.status),
        ["paid", "paid"],
      );
      assert.deepEqual(
        rows.map((row) => row.provider_payment_id),
        ["pay_ABC123", "pay_ABC123"],
      );

      const payouts = await listPayouts(fixture.db, fixture.maya);
      assert.equal(payouts.length, 2);
      assert.ok(payouts.every((payout) => payout.status === "pending"));
      assert.deepEqual(await payoutSummary(fixture.db, fixture.maya), { pending: 84000, paid: 0 });

      const replay = await applyRazorpayWebhook(fixture.db, payload);
      assert.equal(replay.ok, true);
      if (replay.ok) {
        assert.equal(replay.value.duplicate, true);
      }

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

  it("matches the order when notes are absent", async () => {
    const fixture = await createFixture();
    try {
      const group = await groupWithOrder(fixture);
      const result = await applyRazorpayWebhook(fixture.db, {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_NO_NOTES",
              order_id: "order_ABC123",
              amount: 1050000,
              currency: "INR",
              status: "captured",
            },
          },
        },
      });
      assert.equal(result.ok, true);

      const paid = await fixture.db
        .prepare(
          `SELECT p.status FROM payments p JOIN bookings b ON b.id = p.booking_id
           WHERE b.group_id = ?`,
        )
        .all(group.groupId) as { status: string }[];
      assert.deepEqual(
        paid.map((row) => row.status),
        ["paid"],
      );
    } finally {
      await fixture.close();
    }
  });

  it("rejects a payment whose amount does not match the deposit due", async () => {
    const fixture = await createFixture();
    try {
      await groupWithOrder(fixture);
      const result = await applyRazorpayWebhook(fixture.db, {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_SHORT",
              order_id: "order_ABC123",
              amount: 100,
              currency: "INR",
              status: "captured",
            },
          },
        },
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.message, /does not match the deposit due/);

      const paid = await fixture.db
        .prepare("SELECT COUNT(*) AS n FROM payments WHERE status = 'paid'")
        .get() as { n: number };
      assert.equal(paid.n, 0);
    } finally {
      await fixture.close();
    }
  });

  it("rejects an unknown order", async () => {
    const fixture = await createFixture();
    try {
      const result = await applyRazorpayWebhook(fixture.db, {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_UNKNOWN",
              order_id: "order_missing",
              amount: 1050000,
              currency: "INR",
              status: "captured",
            },
          },
        },
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.message, "That payment was not found.");
    } finally {
      await fixture.close();
    }
  });

  it("refunds the group on refund.processed and cancels the pending payout", async () => {
    const fixture = await createFixture();
    try {
      const group = await groupWithOrder(fixture, ["morning", "evening"]);
      assert.equal(
        (await applyRazorpayWebhook(fixture.db, {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_REFUNDME",
                order_id: "order_ABC123",
                amount: 2100000,
                currency: "INR",
                status: "captured",
              },
            },
          },
        })).ok,
        true,
      );

      const refund = {
        event: "refund.processed",
        payload: {
          refund: {
            entity: {
              id: "rfnd_ABC123",
              payment_id: "pay_REFUNDME",
              amount: 2100000,
              currency: "INR",
              status: "processed",
            },
          },
        },
      };

      const first = await applyRazorpayWebhook(fixture.db, refund);
      assert.equal(first.ok, true);
      if (first.ok) {
        assert.equal(first.value.handled, true);
        assert.equal(first.value.duplicate, false);
      }

      const rows = await fixture.db
        .prepare(
          `SELECT p.status FROM payments p JOIN bookings b ON b.id = p.booking_id
           WHERE b.group_id = ?`,
        )
        .all(group.groupId) as { status: string }[];
      assert.deepEqual(
        rows.map((row) => row.status),
        ["refunded", "refunded"],
      );
      assert.ok((await listPayouts(fixture.db, fixture.maya)).every((p) => p.status === "cancelled"));

      const replay = await applyRazorpayWebhook(fixture.db, refund);
      assert.equal(replay.ok, true);
      if (replay.ok) assert.equal(replay.value.duplicate, true);
    } finally {
      await fixture.close();
    }
  });

  it("does not mark a deposit refunded on refund.created", async () => {
    const fixture = await createFixture();
    try {
      const group = await groupWithOrder(fixture);
      assert.equal(
        (await applyRazorpayWebhook(fixture.db, {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_PENDING_REFUND",
                order_id: "order_ABC123",
                amount: 1050000,
                currency: "INR",
                status: "captured",
              },
            },
          },
        })).ok,
        true,
      );

      const created = await applyRazorpayWebhook(fixture.db, {
        event: "refund.created",
        payload: {
          refund: {
            entity: {
              id: "rfnd_MAY_FAIL",
              payment_id: "pay_PENDING_REFUND",
              amount: 1050000,
              currency: "INR",
              status: "created",
            },
          },
        },
      });
      assert.equal(created.ok, true);
      if (created.ok) {
        assert.equal(created.value.handled, false);
        assert.equal(created.value.duplicate, false);
      }

      // The deposit and its payout stay as they were: the refund is not final yet.
      const rows = await fixture.db
        .prepare(
          `SELECT p.status FROM payments p JOIN bookings b ON b.id = p.booking_id
           WHERE b.group_id = ?`,
        )
        .all(group.groupId) as { status: string }[];
      assert.deepEqual(
        rows.map((row) => row.status),
        ["paid"],
      );
      assert.ok((await listPayouts(fixture.db, fixture.maya)).every((payout) => payout.status === "pending"));

      // A refund that later fails also leaves the deposit paid.
      const failed = await applyRazorpayWebhook(fixture.db, {
        event: "refund.failed",
        payload: {
          refund: {
            entity: {
              id: "rfnd_MAY_FAIL",
              payment_id: "pay_PENDING_REFUND",
              status: "failed",
            },
          },
        },
      });
      assert.equal(failed.ok, true);
      if (failed.ok) assert.equal(failed.value.handled, false);

      // Only refund.processed marks the deposit refunded and cancels the payout.
      const processed = await applyRazorpayWebhook(fixture.db, {
        event: "refund.processed",
        payload: {
          refund: {
            entity: {
              id: "rfnd_MAY_FAIL",
              payment_id: "pay_PENDING_REFUND",
              amount: 1050000,
              currency: "INR",
              status: "processed",
            },
          },
        },
      });
      assert.equal(processed.ok, true);
      if (processed.ok) {
        assert.equal(processed.value.handled, true);
        assert.equal(processed.value.duplicate, false);
      }

      const refundedRows = await fixture.db
        .prepare(
          `SELECT p.status FROM payments p JOIN bookings b ON b.id = p.booking_id
           WHERE b.group_id = ?`,
        )
        .all(group.groupId) as { status: string }[];
      assert.deepEqual(
        refundedRows.map((row) => row.status),
        ["refunded"],
      );
      assert.ok(
        (await listPayouts(fixture.db, fixture.maya)).every((payout) => payout.status === "cancelled"),
      );
    } finally {
      await fixture.close();
    }
  });

  it("acknowledges events this app does not handle", async () => {
    const fixture = await createFixture();
    try {
      const result = await applyRazorpayWebhook(fixture.db, {
        event: "payment.failed",
        payload: {},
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
