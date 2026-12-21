import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  capturePayment,
  depositFor,
  getPaymentByReference,
  getPaymentForBooking,
  handleWebhookEvent,
  payoutFor,
  platformFeeFor,
  openDepositOnConfirmation,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../src/lib/payments";
import { cancelBooking, createBookingRequest, respondToBooking } from "../src/lib/rules";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";

async function book(fixture: Fixture, total = 42000) {
  const result = await createBookingRequest(fixture.db, {
    venueId: fixture.banquet,
    renterId: fixture.riya,
    date: DATE,
    slot: "evening",
    guests: 40,
    total,
  });
  if (!result.ok) throw new Error(`fixture booking was rejected: ${result.message}`);
  return result.value;
}

async function paymentStatusOf(fixture: Fixture, bookingId: number): Promise<string> {
  const row = await fixture.db
    .prepare("SELECT payment_status FROM bookings WHERE id = ?")
    .get(bookingId) as { payment_status: string } | undefined;
  assert.ok(row);
  return row.payment_status;
}

describe("deposit arithmetic", () => {
  it("takes a quarter of the booking total in whole rupees", async () => {
    assert.equal(depositFor(42000), 10500);
    assert.equal(depositFor(18500), 4625);
    assert.equal(depositFor(6500), 1625);
    assert.equal(depositFor(1001), 250);
    assert.equal(depositFor(500), 125);
  });

  it("treats missing or negative totals as zero", async () => {
    assert.equal(depositFor(0), 0);
    assert.equal(depositFor(-500), 0);
    assert.equal(depositFor(Number.NaN), 0);
  });

  it("keeps the platform fee at zero, so the owner is paid the full total", async () => {
    assert.equal(platformFeeFor(42000), 0);
    assert.equal(payoutFor(42000), 42000);
  });
});

describe("deposits on confirmation", () => {
  it("opens the deposit the guest owes when an owner accepts a request", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      const accepted = await respondToBooking(fixture.db, bookingId, fixture.maya, "accept");
      assert.equal(accepted.ok, true);

      const payment = await getPaymentForBooking(fixture.db, bookingId);
      assert.ok(payment, "a payment row should exist");
      assert.equal(payment.status, "authorised");
      assert.equal(payment.amount, 10500);
      assert.equal(payment.currency, "INR");
      assert.equal(payment.provider, "demo");
      assert.match(payment.reference, /^demo_[0-9a-f-]{36}$/);
      assert.equal(payment.paid_at, null);
      assert.equal(await paymentStatusOf(fixture, bookingId), "authorised");
    } finally {
      await fixture.close();
    }
  });

  it("leaves a declined request unpaid", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      assert.equal((await respondToBooking(fixture.db, bookingId, fixture.maya, "decline")).ok, true);
      assert.equal(await getPaymentForBooking(fixture.db, bookingId), null);
      assert.equal(await paymentStatusOf(fixture, bookingId), "unpaid");
    } finally {
      await fixture.close();
    }
  });

  it("takes no deposit when payments are switched off", async () => {
    const fixture = await createFixture();
    const previous = process.env.PAYMENTS_ENABLED;
    process.env.PAYMENTS_ENABLED = "false";
    try {
      const bookingId = await book(fixture);
      assert.equal((await respondToBooking(fixture.db, bookingId, fixture.maya, "accept")).ok, true);
      assert.equal(await getPaymentForBooking(fixture.db, bookingId), null);
      assert.equal(await paymentStatusOf(fixture, bookingId), "unpaid");
      const booking = await fixture.db
        .prepare("SELECT status FROM bookings WHERE id = ?")
        .get(bookingId) as { status: string };
      assert.equal(booking.status, "confirmed");
    } finally {
      if (previous === undefined) delete process.env.PAYMENTS_ENABLED;
      else process.env.PAYMENTS_ENABLED = previous;
      await fixture.close();
    }
  });

  it("refunds the deposit when a confirmed booking is cancelled", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      assert.equal((await respondToBooking(fixture.db, bookingId, fixture.maya, "accept")).ok, true);
      assert.equal((await cancelBooking(fixture.db, bookingId, fixture.riya)).ok, true);

      const payment = await getPaymentForBooking(fixture.db, bookingId);
      assert.equal(payment?.status, "refunded");
      assert.equal(await paymentStatusOf(fixture, bookingId), "refunded");
    } finally {
      await fixture.close();
    }
  });

  it("cancels a pending request without touching payments", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      assert.equal((await cancelBooking(fixture.db, bookingId, fixture.riya)).ok, true);
      assert.equal(await getPaymentForBooking(fixture.db, bookingId), null);
      assert.equal(await paymentStatusOf(fixture, bookingId), "unpaid");
    } finally {
      await fixture.close();
    }
  });

  it("opens the deposit once, even if confirmation is retried", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      const first = await openDepositOnConfirmation(fixture.db, bookingId, 42000);
      const second = await openDepositOnConfirmation(fixture.db, bookingId, 42000);

      assert.ok(first);
      assert.equal(second?.id, first.id);
      assert.equal(second?.reference, first.reference);

      const count = await fixture.db
        .prepare("SELECT COUNT(*) AS n FROM payments WHERE booking_id = ?")
        .get(bookingId) as { n: number };
      assert.equal(count.n, 1);
      assert.equal(await paymentStatusOf(fixture, bookingId), "authorised");
    } finally {
      await fixture.close();
    }
  });

  it("keeps the deposit authorised for a real provider until its webhook arrives", async () => {
    const fixture = await createFixture();
    try {
      const payment = await openDepositOnConfirmation(fixture.db, await book(fixture), 42000, {
        provider: "stripe",
      });
      assert.equal(payment?.status, "authorised");
      assert.equal(payment?.amount, 10500);
      assert.match(payment?.reference ?? "", /^stripe_/);
    } finally {
      await fixture.close();
    }
  });
});

describe("capturing and replaying payments", () => {
  it("settles an authorised deposit exactly once", async () => {
    const fixture = await createFixture();
    try {
      const payment = await openDepositOnConfirmation(fixture.db, await book(fixture), 42000, {
        provider: "stripe",
      });
      assert.ok(payment);

      const first = await capturePayment(fixture.db, payment.reference);
      assert.equal(first.ok, true);
      if (first.ok) assert.equal(first.value.duplicate, false);

      const second = await capturePayment(fixture.db, payment.reference);
      assert.equal(second.ok, true);
      if (second.ok) assert.equal(second.value.duplicate, true);
      assert.equal((await getPaymentByReference(fixture.db, payment.reference))?.status, "paid");
    } finally {
      await fixture.close();
    }
  });

  it("refuses to capture a refunded deposit", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      const payment = await openDepositOnConfirmation(fixture.db, bookingId, 42000, {
        provider: "stripe",
      });
      assert.ok(payment);
      assert.equal((await cancelBooking(fixture.db, bookingId, fixture.riya)).ok, true);

      const capture = await capturePayment(fixture.db, payment.reference);
      assert.equal(capture.ok, false);
      if (!capture.ok) assert.equal(capture.message, "That payment has already been refunded.");
    } finally {
      await fixture.close();
    }
  });
});

describe("payment webhooks", () => {
  const SECRET = "whsec_test_value";

  it("verifies an HMAC-SHA256 body signature", async () => {
    const body = JSON.stringify({ type: "payment.succeeded", reference: "demo_1" });
    const signature = signWebhookPayload(body, SECRET);
    assert.equal(verifyWebhookSignature(body, signature, SECRET), true);
    assert.equal(verifyWebhookSignature(body, signature.toUpperCase(), SECRET), true);
    assert.equal(verifyWebhookSignature(body, "deadbeef", SECRET), false);
    assert.equal(verifyWebhookSignature(`${body} `, signature, SECRET), false);
    assert.equal(verifyWebhookSignature(body, signature, ""), false);
    assert.equal(verifyWebhookSignature(body, null, SECRET), false);
  });

  it("captures an authorised deposit from payment.succeeded", async () => {
    const fixture = await createFixture();
    try {
      const payment = await openDepositOnConfirmation(fixture.db, await book(fixture), 42000, {
        provider: "stripe",
      });
      assert.ok(payment);

      const result = await handleWebhookEvent(fixture.db, {
        type: "payment.succeeded",
        reference: payment.reference,
      });
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.value.handled, true);
        assert.equal(result.value.duplicate, false);
      }
      assert.equal((await getPaymentForBooking(fixture.db, payment.booking_id))?.status, "paid");
    } finally {
      await fixture.close();
    }
  });

  it("is idempotent when the provider retries a delivery", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      const payment = await openDepositOnConfirmation(fixture.db, bookingId, 42000, {
        provider: "stripe",
      });
      assert.ok(payment);
      await handleWebhookEvent(fixture.db, { type: "payment.succeeded", reference: payment.reference });

      const replay = await handleWebhookEvent(fixture.db, {
        type: "payment.succeeded",
        reference: payment.reference,
      });
      assert.equal(replay.ok, true);
      if (replay.ok) assert.equal(replay.value.duplicate, true);
      assert.equal((await getPaymentForBooking(fixture.db, bookingId))?.status, "paid");
    } finally {
      await fixture.close();
    }
  });

  it("refunds from payment.refunded and ignores a repeat", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      assert.equal((await respondToBooking(fixture.db, bookingId, fixture.maya, "accept")).ok, true);
      const payment = await getPaymentForBooking(fixture.db, bookingId);
      assert.ok(payment);

      const first = await handleWebhookEvent(fixture.db, {
        type: "payment.refunded",
        reference: payment.reference,
      });
      assert.equal(first.ok, true);
      if (first.ok) assert.equal(first.value.duplicate, false);
      assert.equal((await getPaymentForBooking(fixture.db, bookingId))?.status, "refunded");

      const second = await handleWebhookEvent(fixture.db, {
        type: "payment.refunded",
        reference: payment.reference,
      });
      assert.equal(second.ok, true);
      if (second.ok) assert.equal(second.value.duplicate, true);
    } finally {
      await fixture.close();
    }
  });

  it("rejects an unknown reference", async () => {
    const fixture = await createFixture();
    try {
      const result = await handleWebhookEvent(fixture.db, {
        type: "payment.succeeded",
        reference: "demo_missing",
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.message, "That payment was not found.");
    } finally {
      await fixture.close();
    }
  });
});
