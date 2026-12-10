import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { capturePayment, getPaymentForBooking, payoutFor, platformFeeFor } from "../src/lib/payments";
import { listPayouts } from "../src/lib/payouts";
import { createBookingGroup, respondToBooking } from "../src/lib/rules";
import {
  commissionBps,
  DEFAULT_COMMISSION_BPS,
  formatCommissionPercent,
  MAX_COMMISSION_BPS,
  parseCommissionPercent,
  setCommissionBps,
} from "../src/lib/settings";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";

async function confirmedBooking(fixture: Fixture, total = 42000) {
  const created = await createBookingGroup(fixture.db, {
    venueId: fixture.banquet,
    renterId: fixture.riya,
    date: DATE,
    slots: ["evening"],
    guests: 40,
    price: total,
  });
  if (!created.ok) throw new Error(`fixture booking was rejected: ${created.message}`);

  const accepted = respondToBooking(fixture.db, created.value.bookingIds[0], fixture.maya, "accept");
  if (!accepted.ok) throw new Error(`fixture accept was rejected: ${accepted.message}`);

  const payment = getPaymentForBooking(fixture.db, created.value.bookingIds[0]);
  if (!payment) throw new Error("fixture deposit was not opened");
  return { group: created.value, payment };
}

describe("commission setting", () => {
  it("starts at zero until an administrator sets it", () => {
    const fixture = createFixture();
    try {
      const row = fixture.db.prepare("SELECT COUNT(*) AS n FROM settings").get() as { n: number };
      assert.equal(row.n, 0);
      assert.equal(commissionBps(fixture.db), DEFAULT_COMMISSION_BPS);
      assert.equal(DEFAULT_COMMISSION_BPS, 0);
    } finally {
      fixture.close();
    }
  });

  it("stores basis points and reads them back", () => {
    const fixture = createFixture();
    try {
      assert.deepEqual(setCommissionBps(fixture.db, 1000), { ok: true, bps: 1000 });
      assert.equal(commissionBps(fixture.db), 1000);

      setCommissionBps(fixture.db, 750);
      assert.equal(commissionBps(fixture.db), 750);

      const rows = fixture.db.prepare("SELECT COUNT(*) AS n FROM settings").get() as { n: number };
      assert.equal(rows.n, 1, "updating replaces the row instead of adding one");
    } finally {
      fixture.close();
    }
  });

  it("refuses a negative or oversized commission", () => {
    const fixture = createFixture();
    try {
      assert.equal(setCommissionBps(fixture.db, -100).ok, false);
      assert.equal(setCommissionBps(fixture.db, MAX_COMMISSION_BPS + 1).ok, false);
      assert.equal(setCommissionBps(fixture.db, 10.5).ok, false);
      assert.equal(commissionBps(fixture.db), 0);
    } finally {
      fixture.close();
    }
  });

  it("parses the percentage an administrator types", () => {
    assert.deepEqual(parseCommissionPercent("10"), { ok: true, bps: 1000 });
    assert.deepEqual(parseCommissionPercent(" 7.5 "), { ok: true, bps: 750 });
    assert.deepEqual(parseCommissionPercent("12%"), { ok: true, bps: 1200 });
    assert.deepEqual(parseCommissionPercent("0"), { ok: true, bps: 0 });
    assert.equal(parseCommissionPercent("").ok, false);
    assert.equal(parseCommissionPercent("ten").ok, false);
    assert.equal(parseCommissionPercent("-5").ok, false);
    assert.equal(parseCommissionPercent("50.01").ok, false);
    assert.equal(parseCommissionPercent("10.555").ok, false);
  });

  it("formats a stored rate for display", () => {
    assert.equal(formatCommissionPercent(0), "0%");
    assert.equal(formatCommissionPercent(1000), "10%");
    assert.equal(formatCommissionPercent(750), "7.5%");
    assert.equal(formatCommissionPercent(125), "1.25%");
  });
});

describe("commission maths", () => {
  it("takes the fee in whole rupees and leaves the owner the rest", () => {
    assert.equal(platformFeeFor(42000, 1000), 4200);
    assert.equal(payoutFor(42000, 1000), 37800);
    assert.equal(platformFeeFor(18500, 750), 1388);
    assert.equal(payoutFor(18500, 750), 17112);
  });

  it("keeps the full total at the default rate", () => {
    assert.equal(platformFeeFor(42000), 0);
    assert.equal(payoutFor(42000), 42000);
  });

  it("treats a missing rate or total as no fee", () => {
    assert.equal(platformFeeFor(0, 1000), 0);
    assert.equal(platformFeeFor(-500, 1000), 0);
    assert.equal(platformFeeFor(42000, 0), 0);
    assert.equal(platformFeeFor(42000, -10), 0);
  });
});

describe("commission on the payout ledger", () => {
  it("queues the net payout at the rate in force when the deposit is captured", async () => {
    const fixture = createFixture();
    try {
      const { payment } = await confirmedBooking(fixture);
      assert.equal(payment.amount, 10500, "the guest still pays a 25% deposit");

      setCommissionBps(fixture.db, 1000);
      const captured = capturePayment(fixture.db, payment.reference);
      assert.equal(captured.ok, true);

      const payouts = listPayouts(fixture.db, fixture.maya);
      assert.equal(payouts.length, 1);
      assert.equal(payouts[0].amount, 37800);
    } finally {
      fixture.close();
    }
  });

  it("does not rewrite a queued payout when the rate changes later", async () => {
    const fixture = createFixture();
    try {
      const { payment } = await confirmedBooking(fixture);
      setCommissionBps(fixture.db, 1000);
      capturePayment(fixture.db, payment.reference);

      setCommissionBps(fixture.db, 2500);
      assert.equal(listPayouts(fixture.db, fixture.maya)[0].amount, 37800);
    } finally {
      fixture.close();
    }
  });
});
