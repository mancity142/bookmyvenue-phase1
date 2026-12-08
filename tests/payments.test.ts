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

function book(fixture: Fixture, total = 42000) {
  const result = createBookingRequest(fixture.db, {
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

function paymentStatusOf(fixture: Fixture, bookingId: number): string {
  const row = fixture.db
    .prepare("SELECT payment_status FROM bookings WHERE id = ?")
    .get(bookingId) as { payment_status: string } | undefined;
  assert.ok(row);
  return row.payment_status;
}

describe("deposit arithmetic", () => {
  it("takes a quarter of the booking total in whole rupees", () => {
    assert.equal(depositFor(42000), 10500);
    assert.equal(depositFor(18500), 4625);
    assert.equal(depositFor(6500), 1625);
    assert.equal(depositFor(1001), 250);
    assert.equal(depositFor(500), 125);
  });

  it("treats missing or negative totals as zero", () => {
    assert.equal(depositFor(0), 0);
    assert.equal(depositFor(-500), 0);
    assert.equal(depositFor(Number.NaN), 0);
  });

  it("keeps the platform fee at zero, so the owner is paid the full total", () => {
    assert.equal(platformFeeFor(42000), 0);
    assert.equal(payoutFor(42000), 42000);
  });
});

describe("deposits on confirmation", () => {
  it("opens the deposit the guest owes when an owner accepts a request", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      const accepted = respondToBooking(fixture.db, bookingId, fixture.maya, "accept");
      assert.equal(accepted.ok, true);

      const payment = getPaymentForBooking(fixture.db, bookingId);
      assert.ok(payment, "a payment row should exist");
      assert.equal(payment.status, "authorised");
      assert.equal(payment.amount, 10500);
      assert.equal(payment.currency, "INR");
      assert.equal(payment.provider, "demo");
      assert.match(payment.reference, /^demo_[0-9a-f-]{36}$/);
      assert.equal(payment.paid_at, null);
      assert.equal(paymentStatusOf(fixture, bookingId), "authorised");
    } finally {
      fixture.close();
    }
  });

  it("leaves a declined request unpaid", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      assert.equal(respondToBooking(fixture.db, bookingId, fixture.maya, "decline").ok, true);
      assert.equal(getPaymentForBooking(fixture.db, bookingId), null);
      assert.equal(paymentStatusOf(fixture, bookingId), "unpaid");
    } finally {
      fixture.close();
    }
  });

  it("takes no deposit when payments are switched off", () => {
    const fixture = createFixture();
    const previous = process.env.PAYMENTS_ENABLED;
    process.env.PAYMENTS_ENABLED = "false";
    try {
      const bookingId = book(fixture);
      assert.equal(respondToBooking(fixture.db, bookingId, fixture.maya, "accept").ok, true);
      assert.equal(getPaymentForBooking(fixture.db, bookingId), null);
      assert.equal(paymentStatusOf(fixture, bookingId), "unpaid");
      const booking = fixture.db
        .prepare("SELECT status FROM bookings WHERE id = ?")
        .get(bookingId) as { status: string };
      assert.equal(booking.status, "confirmed");
    } finally {
      if (previous === undefined) delete process.env.PAYMENTS_ENABLED;
      else process.env.PAYMENTS_ENABLED = previous;
      fixture.close();
    }
  });

  it("refunds the deposit when a confirmed booking is cancelled", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      assert.equal(respondToBooking(fixture.db, bookingId, fixture.maya, "accept").ok, true);
      assert.equal(cancelBooking(fixture.db, bookingId, fixture.riya).ok, true);

      const payment = getPaymentForBooking(fixture.db, bookingId);
      assert.equal(payment?.status, "refunded");
      assert.equal(paymentStatusOf(fixture, bookingId), "refunded");
    } finally {
      fixture.close();
    }
  });

  it("cancels a pending request without touching payments", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      assert.equal(cancelBooking(fixture.db, bookingId, fixture.riya).ok, true);
      assert.equal(getPaymentForBooking(fixture.db, bookingId), null);
      assert.equal(paymentStatusOf(fixture, bookingId), "unpaid");
    } finally {
      fixture.close();
    }
  });

  it("opens the deposit once, even if confirmation is retried", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      const first = openDepositOnConfirmation(fixture.db, bookingId, 42000);
      const second = openDepositOnConfirmation(fixture.db, bookingId, 42000);

      assert.ok(first);
      assert.equal(second?.id, first.id);
      assert.equal(second?.reference, first.reference);

      const count = fixture.db
        .prepare("SELECT COUNT(*) AS n FROM payments WHERE booking_id = ?")
        .get(bookingId) as { n: number };
      assert.equal(count.n, 1);
      assert.equal(paymentStatusOf(fixture, bookingId), "authorised");
    } finally {
      fixture.close();
    }
  });

  it("keeps the deposit authorised for a real provider until its webhook arrives", () => {
    const fixture = createFixture();
    try {
      const payment = openDepositOnConfirmation(fixture.db, book(fixture), 42000, {
        provider: "stripe",
      });
      assert.equal(payment?.status, "authorised");
      assert.equal(payment?.amount, 10500);
      assert.match(payment?.reference ?? "", /^stripe_/);
    } finally {
      fixture.close();
    }
  });
});

describe("capturing and replaying payments", () => {
  it("settles an authorised deposit exactly once", () => {
    const fixture = createFixture();
    try {
      const payment = openDepositOnConfirmation(fixture.db, book(fixture), 42000, {
        provider: "stripe",
      });
      assert.ok(payment);

      const first = capturePayment(fixture.db, payment.reference);
      assert.equal(first.ok, true);
      if (first.ok) assert.equal(first.value.duplicate, false);

      const second = capturePayment(fixture.db, payment.reference);
      assert.equal(second.ok, true);
      if (second.ok) assert.equal(second.value.duplicate, true);
      assert.equal(getPaymentByReference(fixture.db, payment.reference)?.status, "paid");
    } finally {
      fixture.close();
    }
  });

  it("refuses to capture a refunded deposit", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      const payment = openDepositOnConfirmation(fixture.db, bookingId, 42000, {
        provider: "stripe",
      });
      assert.ok(payment);
      assert.equal(cancelBooking(fixture.db, bookingId, fixture.riya).ok, true);

      const capture = capturePayment(fixture.db, payment.reference);
      assert.equal(capture.ok, false);
      if (!capture.ok) assert.equal(capture.message, "That payment has already been refunded.");
    } finally {
      fixture.close();
    }
  });
});

describe("payment webhooks", () => {
  const SECRET = "whsec_test_value";

  it("verifies an HMAC-SHA256 body signature", () => {
    const body = JSON.stringify({ type: "payment.succeeded", reference: "demo_1" });
    const signature = signWebhookPayload(body, SECRET);
    assert.equal(verifyWebhookSignature(body, signature, SECRET), true);
    assert.equal(verifyWebhookSignature(body, signature.toUpperCase(), SECRET), true);
    assert.equal(verifyWebhookSignature(body, "deadbeef", SECRET), false);
    assert.equal(verifyWebhookSignature(`${body} `, signature, SECRET), false);
    assert.equal(verifyWebhookSignature(body, signature, ""), false);
    assert.equal(verifyWebhookSignature(body, null, SECRET), false);
  });

  it("captures an authorised deposit from payment.succeeded", () => {
    const fixture = createFixture();
    try {
      const payment = openDepositOnConfirmation(fixture.db, book(fixture), 42000, {
        provider: "stripe",
      });
      assert.ok(payment);

      const result = handleWebhookEvent(fixture.db, {
        type: "payment.succeeded",
        reference: payment.reference,
      });
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.value.handled, true);
        assert.equal(result.value.duplicate, false);
      }
      assert.equal(getPaymentForBooking(fixture.db, payment.booking_id)?.status, "paid");
    } finally {
      fixture.close();
    }
  });

  it("is idempotent when the provider retries a delivery", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      const payment = openDepositOnConfirmation(fixture.db, bookingId, 42000, {
        provider: "stripe",
      });
      assert.ok(payment);
      handleWebhookEvent(fixture.db, { type: "payment.succeeded", reference: payment.reference });

      const replay = handleWebhookEvent(fixture.db, {
        type: "payment.succeeded",
        reference: payment.reference,
      });
      assert.equal(replay.ok, true);
      if (replay.ok) assert.equal(replay.value.duplicate, true);
      assert.equal(getPaymentForBooking(fixture.db, bookingId)?.status, "paid");
    } finally {
      fixture.close();
    }
  });

  it("refunds from payment.refunded and ignores a repeat", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      assert.equal(respondToBooking(fixture.db, bookingId, fixture.maya, "accept").ok, true);
      const payment = getPaymentForBooking(fixture.db, bookingId);
      assert.ok(payment);

      const first = handleWebhookEvent(fixture.db, {
        type: "payment.refunded",
        reference: payment.reference,
      });
      assert.equal(first.ok, true);
      if (first.ok) assert.equal(first.value.duplicate, false);
      assert.equal(getPaymentForBooking(fixture.db, bookingId)?.status, "refunded");

      const second = handleWebhookEvent(fixture.db, {
        type: "payment.refunded",
        reference: payment.reference,
      });
      assert.equal(second.ok, true);
      if (second.ok) assert.equal(second.value.duplicate, true);
    } finally {
      fixture.close();
    }
  });

  it("rejects an unknown reference", () => {
    const fixture = createFixture();
    try {
      const result = handleWebhookEvent(fixture.db, {
        type: "payment.succeeded",
        reference: "demo_missing",
      });
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.message, "That payment was not found.");
    } finally {
      fixture.close();
    }
  });
});
