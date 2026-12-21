import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkoutUrlFor,
  createDepositCheckout,
  getCheckoutView,
  payDeposit,
} from "../src/lib/checkout";
import { openDepositOnConfirmation } from "../src/lib/payments";
import {
  cancelPendingPayout,
  listPayouts,
  payoutSummary,
  settleDuePayouts,
} from "../src/lib/payouts";
import { cancelBooking, createBookingGroup, respondToBooking } from "../src/lib/rules";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";

async function confirmed(fixture: Fixture, slots: string[] = ["evening"]) {
  const created = await createBookingGroup(fixture.db, {
    venueId: fixture.banquet,
    renterId: fixture.riya,
    date: DATE,
    slots,
    guests: 40,
    price: 42000,
  });
  if (!created.ok) throw new Error(`fixture booking was rejected: ${created.message}`);

  const accepted = await respondToBooking(
    fixture.db,
    created.value.bookingIds[0],
    fixture.maya,
    "accept",
  );
  if (!accepted.ok) throw new Error(`fixture accept was rejected: ${accepted.message}`);
  return created.value;
}

describe("checkout urls", () => {
  it("points the demo provider at the local checkout page", async () => {
    assert.equal(
      checkoutUrlFor("demo_1", 10500, {
        PAYMENT_PROVIDER: "demo",
        PAYMENT_CHECKOUT_URL: "https://pay.example/{reference}",
      }),
      "/checkout/demo_1",
    );
  });

  it("fills the configured provider template", async () => {
    assert.equal(
      checkoutUrlFor("pi_1", 10500, {
        PAYMENT_PROVIDER: "payu",
        PAYMENT_CHECKOUT_URL: "https://pay.example/{reference}?amount={amount}",
      }),
      "https://pay.example/pi_1?amount=10500",
    );
  });

  it("ignores a missing or non-http checkout link", async () => {
    assert.equal(checkoutUrlFor("pi_1", 100, { PAYMENT_PROVIDER: "payu" }), null);
    assert.equal(
      checkoutUrlFor("pi_1", 100, {
        PAYMENT_PROVIDER: "payu",
        PAYMENT_CHECKOUT_URL: "javascript:alert(1)",
      }),
      null,
    );
  });

  it("keeps a Razorpay deposit on the local checkout page for the in-page checkout", async () => {
    assert.equal(
      checkoutUrlFor("razorpay_1", 10500, {
        PAYMENT_PROVIDER: "razorpay",
        PAYMENT_CHECKOUT_URL: "https://pay.example/{reference}",
      }),
      "/checkout/razorpay_1",
    );
  });

  it("keeps a Stripe deposit on the local checkout page before the hosted redirect", async () => {
    assert.equal(
      checkoutUrlFor("stripe_1", 10500, {
        PAYMENT_PROVIDER: "stripe",
        PAYMENT_CHECKOUT_URL: "https://pay.example/{reference}",
      }),
      "/checkout/stripe_1",
    );
  });
});

describe("deposit checkout", () => {
  it("refuses a request the owner has not confirmed", async () => {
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

      const result = await createDepositCheckout(fixture.db, {
        groupId: created.value.groupId,
        renterId: fixture.riya,
      });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.message, "The venue owner has not confirmed this request yet.");
      }
    } finally {
      await fixture.close();
    }
  });

  it("opens one deposit per slot and totals them on one checkout", async () => {
    const fixture = await createFixture();
    try {
      const group = await confirmed(fixture, ["morning", "evening"]);

      const result = await createDepositCheckout(fixture.db, {
        groupId: group.groupId,
        renterId: fixture.riya,
      });
      assert.equal(result.ok, true);
      if (!result.ok) return;

      assert.equal(result.value.amount, 21000);
      assert.equal(result.value.status, "open");
      assert.equal(result.value.provider, "demo");
      assert.equal(result.value.url, `/checkout/${result.value.reference}`);

      const again = await createDepositCheckout(fixture.db, {
        groupId: group.groupId,
        renterId: fixture.riya,
      });
      assert.equal(again.ok, true);
      if (again.ok) assert.equal(again.value.reference, result.value.reference);

      const rows = await fixture.db
        .prepare("SELECT COUNT(*) AS n FROM payments")
        .get() as { n: number };
      assert.equal(rows.n, 2);
    } finally {
      await fixture.close();
    }
  });

  it("is only available to the guest who made the request", async () => {
    const fixture = await createFixture();
    try {
      const group = await confirmed(fixture);
      const result = await createDepositCheckout(fixture.db, {
        groupId: group.groupId,
        renterId: fixture.arjun,
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.message, "That booking was not found.");
    } finally {
      await fixture.close();
    }
  });

  it("leaves a real provider's deposit authorised until its webhook lands", async () => {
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
        .prepare("UPDATE bookings SET status = 'confirmed' WHERE id = ?")
        .run(created.value.bookingIds[0]);
      await openDepositOnConfirmation(fixture.db, created.value.bookingIds[0], 42000, {
        provider: "razorpay",
      });

      const result = await createDepositCheckout(fixture.db, {
        groupId: created.value.groupId,
        renterId: fixture.riya,
        env: {
          PAYMENT_PROVIDER: "razorpay",
          PAYMENT_CHECKOUT_URL: "https://pay.example/{reference}",
        },
      });
      assert.equal(result.ok, true);
      if (!result.ok) return;

      assert.equal(result.value.provider, "razorpay");
      assert.equal(result.value.status, "open");
      assert.match(result.value.url ?? "", /^\/checkout\/razorpay_/);

      const paid = await payDeposit(fixture.db, result.value.reference, fixture.riya);
      assert.equal(paid.ok, false);
      if (!paid.ok) assert.match(paid.message, /razorpay/);
    } finally {
      await fixture.close();
    }
  });
});

describe("paying a demo deposit", () => {
  it("captures the deposit, records the event and queues the payout once", async () => {
    const fixture = await createFixture();
    try {
      const group = await confirmed(fixture);
      const checkout = await createDepositCheckout(fixture.db, {
        groupId: group.groupId,
        renterId: fixture.riya,
      });
      assert.equal(checkout.ok, true);
      if (!checkout.ok) return;

      const first = await payDeposit(fixture.db, checkout.value.reference, fixture.riya);
      assert.equal(first.ok, true);
      if (!first.ok) return;
      assert.equal(first.value.paid, 1);
      assert.equal(first.value.duplicate, false);
      assert.equal(first.value.amount, 10500);

      const view = await getCheckoutView(fixture.db, checkout.value.reference);
      assert.equal(view?.status, "paid");

      const second = await payDeposit(fixture.db, checkout.value.reference, fixture.riya);
      assert.equal(second.ok, true);
      if (second.ok) {
        assert.equal(second.value.paid, 0);
        assert.equal(second.value.duplicate, true);
      }

      const payouts = await listPayouts(fixture.db, fixture.maya);
      assert.equal(payouts.length, 1);
      assert.equal(payouts[0].amount, 42000);
      assert.equal(payouts[0].status, "pending");
      assert.deepEqual(await payoutSummary(fixture.db, fixture.maya), {
        pending: 42000,
        paid: 0,
      });

      const events = await fixture.db
        .prepare("SELECT type, duplicate FROM payment_events ORDER BY id")
        .all() as { type: string; duplicate: number }[];
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "payment.succeeded");
      assert.equal(events[0].duplicate, 0);
    } finally {
      await fixture.close();
    }
  });

  it("settles a due payout and leaves the seed-style ledger consistent", async () => {
    const fixture = await createFixture();
    try {
      const group = await confirmed(fixture);
      const checkout = await createDepositCheckout(fixture.db, {
        groupId: group.groupId,
        renterId: fixture.riya,
      });
      assert.equal(checkout.ok, true);
      if (!checkout.ok) return;
      assert.equal((await payDeposit(fixture.db, checkout.value.reference, fixture.riya)).ok, true);

      await fixture.db
        .prepare("UPDATE bookings SET date = '2020-01-01' WHERE group_id = ?")
        .run(group.groupId);

      const sweep = await settleDuePayouts(fixture.db, { today: "2030-01-01", provider: "demo" });
      assert.deepEqual(sweep, { due: 1, settled: 1 });

      const payouts = await listPayouts(fixture.db, fixture.maya);
      assert.equal(payouts[0].status, "paid");
      assert.match(payouts[0].reference ?? "", /^demo_payout_/);
      assert.ok(payouts[0].paid_at);
      assert.deepEqual(await payoutSummary(fixture.db, fixture.maya), { pending: 0, paid: 42000 });

      assert.deepEqual(await settleDuePayouts(fixture.db, { today: "2030-01-01", provider: "demo" }), {
        due: 0,
        settled: 0,
      });
    } finally {
      await fixture.close();
    }
  });

  it("does not settle a payout for another provider", async () => {
    const fixture = await createFixture();
    try {
      const group = await confirmed(fixture);
      const checkout = await createDepositCheckout(fixture.db, {
        groupId: group.groupId,
        renterId: fixture.riya,
      });
      assert.equal(checkout.ok, true);
      if (!checkout.ok) return;
      assert.equal((await payDeposit(fixture.db, checkout.value.reference, fixture.riya)).ok, true);
      await fixture.db
        .prepare("UPDATE bookings SET date = '2020-01-01' WHERE group_id = ?")
        .run(group.groupId);

      const sweep = await settleDuePayouts(fixture.db, { today: "2030-01-01", provider: "razorpay" });
      assert.deepEqual(sweep, { due: 1, settled: 0 });
      assert.equal((await listPayouts(fixture.db, fixture.maya))[0].status, "pending");
    } finally {
      await fixture.close();
    }
  });

  it("cancels the pending payout when a paid booking is cancelled", async () => {
    const fixture = await createFixture();
    try {
      const group = await confirmed(fixture);
      const checkout = await createDepositCheckout(fixture.db, {
        groupId: group.groupId,
        renterId: fixture.riya,
      });
      assert.equal(checkout.ok, true);
      if (!checkout.ok) return;
      assert.equal((await payDeposit(fixture.db, checkout.value.reference, fixture.riya)).ok, true);

      assert.equal((await cancelBooking(fixture.db, group.bookingIds[0], fixture.riya)).ok, true);
      assert.equal((await listPayouts(fixture.db, fixture.maya))[0].status, "cancelled");
      assert.deepEqual(await payoutSummary(fixture.db, fixture.maya), { pending: 0, paid: 0 });
    } finally {
      await fixture.close();
    }
  });

  it("takes a payout back out only while it is still pending", async () => {
    const fixture = await createFixture();
    try {
      const booking = await fixture.db
        .prepare(
          `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status)
           VALUES (?, ?, '2020-01-01', 'morning', 10, 42000, 'payout-test', 'confirmed')
           RETURNING id`,
        )
        .get<{ id: number }>(fixture.banquet, fixture.riya);
      const bookingId = booking!.id;

      await queuePayoutForTest(fixture, bookingId, 42000);
      await settleDuePayouts(fixture.db, { today: "2030-01-01", provider: "demo" });
      await cancelPendingPayout(fixture.db, bookingId);
      assert.equal((await listPayouts(fixture.db, fixture.maya))[0].status, "paid");
    } finally {
      await fixture.close();
    }
  });
});

async function queuePayoutForTest(fixture: Fixture, bookingId: number, amount: number) {
  await fixture.db
    .prepare("INSERT INTO payouts (booking_id, owner_id, amount) VALUES (?, ?, ?)")
    .run(bookingId, fixture.maya, amount);
}
