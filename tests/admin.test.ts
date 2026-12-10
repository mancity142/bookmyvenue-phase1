import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adminLedger, ledgerTotals } from "../src/lib/ledger";
import { capturePayment, getPaymentForBooking, payoutFor, platformFeeFor } from "../src/lib/payments";
import { listPayouts, settlePayout } from "../src/lib/payouts";
import { cancelBooking, createBookingGroup, respondToBooking } from "../src/lib/rules";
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

async function confirmedBooking(fixture: Fixture, total = 42000, slot = "evening") {
  const created = await createBookingGroup(fixture.db, {
    venueId: fixture.banquet,
    renterId: fixture.riya,
    date: DATE,
    slots: [slot],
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

describe("manual payout settlement", () => {
  it("marks a pending payout complete with the transfer reference", async () => {
    const fixture = createFixture();
    try {
      const { payment } = await confirmedBooking(fixture);
      capturePayment(fixture.db, payment.reference);
      const payout = listPayouts(fixture.db, fixture.maya)[0];

      const settled = settlePayout(fixture.db, payout.id, {
        reference: "UPI-4402-881",
        paidBy: fixture.admin,
      });
      assert.equal(settled.ok, true);
      if (!settled.ok) return;
      assert.deepEqual(settled.value, { reference: "UPI-4402-881", duplicate: false });

      const row = fixture.db
        .prepare("SELECT status, reference, paid_at, paid_by FROM payouts WHERE id = ?")
        .get(payout.id) as {
        status: string;
        reference: string;
        paid_at: string | null;
        paid_by: number | null;
      };
      assert.equal(row.status, "paid");
      assert.equal(row.reference, "UPI-4402-881");
      assert.equal(row.paid_by, fixture.admin);
      assert.ok(row.paid_at);
    } finally {
      fixture.close();
    }
  });

  it("generates a reference when the operator leaves it blank", async () => {
    const fixture = createFixture();
    try {
      const { payment } = await confirmedBooking(fixture);
      capturePayment(fixture.db, payment.reference);
      const payout = listPayouts(fixture.db, fixture.maya)[0];

      const settled = settlePayout(fixture.db, payout.id, { paidBy: fixture.admin });
      assert.equal(settled.ok, true);
      if (settled.ok) assert.match(settled.value.reference, /^manual_[0-9a-f-]{36}$/);
    } finally {
      fixture.close();
    }
  });

  it("is safe to submit twice", async () => {
    const fixture = createFixture();
    try {
      const { payment } = await confirmedBooking(fixture);
      capturePayment(fixture.db, payment.reference);
      const payout = listPayouts(fixture.db, fixture.maya)[0];

      assert.equal(settlePayout(fixture.db, payout.id, { reference: "NEFT-77" }).ok, true);
      const again = settlePayout(fixture.db, payout.id, { reference: "NEFT-77" });
      assert.equal(again.ok, true);
      if (again.ok) assert.deepEqual(again.value, { reference: "NEFT-77", duplicate: true });
    } finally {
      fixture.close();
    }
  });

  it("refuses an unknown or refund-cancelled payout", async () => {
    const fixture = createFixture();
    try {
      assert.equal(settlePayout(fixture.db, 9999).ok, false);

      const { group, payment } = await confirmedBooking(fixture);
      capturePayment(fixture.db, payment.reference);
      assert.equal(cancelBooking(fixture.db, group.bookingIds[0], fixture.riya).ok, true);

      const payout = listPayouts(fixture.db, fixture.maya)[0];
      assert.equal(payout.status, "cancelled");
      const result = settlePayout(fixture.db, payout.id, { reference: "NEFT-78" });
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.message, /cancelled by a refund/);
    } finally {
      fixture.close();
    }
  });

  it("rejects a transfer reference that is already on another payout", async () => {
    const fixture = createFixture();
    try {
      const { payment } = await confirmedBooking(fixture);
      capturePayment(fixture.db, payment.reference);
      const payout = listPayouts(fixture.db, fixture.maya)[0];

      // A second booking, so a second payout, then reuse the first reference.
      const second = await confirmedBooking(fixture, 42000, "morning");
      capturePayment(fixture.db, second.payment.reference);
      const secondPayout = listPayouts(fixture.db, fixture.maya).find(
        (row) => row.id !== payout.id,
      );
      assert.ok(secondPayout);

      assert.equal(settlePayout(fixture.db, payout.id, { reference: "UPI-SAME" }).ok, true);
      const clash = settlePayout(fixture.db, secondPayout.id, { reference: "UPI-SAME" });
      assert.equal(clash.ok, false);
      if (!clash.ok) assert.match(clash.message, /already recorded/);
    } finally {
      fixture.close();
    }
  });
});

describe("admin ledger", () => {
  it("shows the guest, owner, deposit and commission split for a booking", async () => {
    const fixture = createFixture();
    try {
      setCommissionBps(fixture.db, 1000);
      const { payment } = await confirmedBooking(fixture);
      capturePayment(fixture.db, payment.reference);

      const rows = adminLedger(fixture.db);
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.equal(row.venue_name, "Test Banquet");
      assert.equal(row.owner_name, "Maya Kapoor");
      assert.equal(row.renter_name, "Riya Nair");
      assert.equal(row.booking_status, "confirmed");
      assert.equal(row.payment_status, "paid");
      assert.equal(row.total, 42000);
      assert.equal(row.deposit, 10500);
      assert.equal(row.payout_amount, 37800);
      assert.equal(row.payout_status, "pending");
      assert.equal(row.commission, 4200);
    } finally {
      fixture.close();
    }
  });

  it("leaves the commission empty until a deposit is captured", async () => {
    const fixture = createFixture();
    try {
      await confirmedBooking(fixture);
      const row = adminLedger(fixture.db)[0];
      assert.equal(row.deposit, 10500, "the deposit is open but not paid");
      assert.equal(row.payment_status, "authorised");
      assert.equal(row.payout_id, null);
      assert.equal(row.commission, null);
    } finally {
      fixture.close();
    }
  });

  it("totals the commission and moves a payout from pending to paid", async () => {
    const fixture = createFixture();
    try {
      setCommissionBps(fixture.db, 1000);
      const { payment } = await confirmedBooking(fixture);
      capturePayment(fixture.db, payment.reference);

      assert.deepEqual(ledgerTotals(fixture.db), {
        gross: 42000,
        deposits: 10500,
        commission: 4200,
        payoutPending: 37800,
        payoutPaid: 0,
      });

      const payout = listPayouts(fixture.db, fixture.maya)[0];
      assert.equal(settlePayout(fixture.db, payout.id, { paidBy: fixture.admin }).ok, true);

      assert.deepEqual(ledgerTotals(fixture.db), {
        gross: 42000,
        deposits: 10500,
        commission: 4200,
        payoutPending: 0,
        payoutPaid: 37800,
      });
      assert.equal(adminLedger(fixture.db)[0].payout_status, "paid");
    } finally {
      fixture.close();
    }
  });

  it("keeps a cancelled payout in the ledger without counting it as owed", async () => {
    const fixture = createFixture();
    try {
      const { group, payment } = await confirmedBooking(fixture);
      capturePayment(fixture.db, payment.reference);
      cancelBooking(fixture.db, group.bookingIds[0], fixture.riya);

      const row = adminLedger(fixture.db)[0];
      assert.equal(row.payout_status, "cancelled");
      assert.equal(row.payment_status, "refunded");
      assert.equal(row.commission, null, "a refunded booking earns no commission");
      assert.deepEqual(ledgerTotals(fixture.db), {
        gross: 0,
        deposits: 0,
        commission: 0,
        payoutPending: 0,
        payoutPaid: 0,
      });
    } finally {
      fixture.close();
    }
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
