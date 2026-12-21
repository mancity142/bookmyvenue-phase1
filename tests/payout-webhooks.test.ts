import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDepositCheckout, payDeposit } from "../src/lib/checkout";
import { adminLedger } from "../src/lib/ledger";
import {
  applyPayoutWebhook,
  payoutSummary,
  savePayoutAccount,
  settlePayout,
  transferDuePayouts,
  type PayoutAccountInput,
} from "../src/lib/payouts";
import { parseRazorpayxPayoutWebhook } from "../src/lib/razorpayx";
import { cancelBooking, createBookingGroup, respondToBooking } from "../src/lib/rules";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";
const TODAY = "2030-01-01";

const bank: PayoutAccountInput = {
  method: "bank",
  holderName: "Maya Kapoor",
  phone: "+91 98765 43210",
  accountNumber: "50100234567890",
  ifsc: "HDFC0001234",
  upiId: "",
};

const razorpayxEnv = {
  PAYOUT_PROVIDER: "razorpayx",
  RAZORPAYX_KEY_ID: "rzp_test_key",
  RAZORPAYX_KEY_SECRET: "rzp_test_secret",
  RAZORPAYX_ACCOUNT_NUMBER: "2320000000000001",
};

type DuePayout = { payoutId: number; bookingId: number; groupId: string };

/** A confirmed, fully paid booking whose date has passed, with one pending payout. */
async function duePayout(fixture: Fixture): Promise<DuePayout> {
  const created = await createBookingGroup(fixture.db, {
    venueId: fixture.banquet,
    renterId: fixture.riya,
    date: DATE,
    slots: ["evening"],
    guests: 40,
    price: 42000,
  });
  if (!created.ok) throw new Error(created.message);

  const accepted = await respondToBooking(
    fixture.db,
    created.value.bookingIds[0],
    fixture.maya,
    "accept",
  );
  if (!accepted.ok) throw new Error(accepted.message);

  const checkout = await createDepositCheckout(fixture.db, {
    groupId: created.value.groupId,
    renterId: fixture.riya,
  });
  if (!checkout.ok) throw new Error(checkout.message);
  const paid = await payDeposit(fixture.db, checkout.value.reference, fixture.riya);
  if (!paid.ok) throw new Error(paid.message);

  await fixture.db
    .prepare("UPDATE bookings SET date = '2020-01-01' WHERE group_id = ?")
    .run(created.value.groupId);

  const row = await fixture.db
    .prepare("SELECT id FROM payouts WHERE owner_id = ?")
    .get(fixture.maya) as { id: number };
  return { payoutId: row.id, bookingId: created.value.bookingIds[0], groupId: created.value.groupId };
}

function successFetch(transferId: string): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({ id: transferId, status: "queued", amount: 4200000, currency: "INR" }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
}

function neverFetch(): typeof fetch {
  return (() => {
    throw new Error("the payout provider must not be called");
  }) as unknown as typeof fetch;
}

async function sendOnce(fixture: Fixture, transferId: string): Promise<void> {
  await savePayoutAccount(fixture.db, fixture.maya, bank);
  const summary = await transferDuePayouts(fixture.db, {
    today: TODAY,
    env: razorpayxEnv,
    fetchImpl: successFetch(transferId),
  });
  assert.deepEqual(summary, { due: 1, sent: 1, failed: 0, skipped: 0 });
}

async function payoutRow(fixture: Fixture, payoutId: number) {
  return await fixture.db
    .prepare(
      "SELECT status, reference, paid_at, last_error FROM payouts WHERE id = ?",
    )
    .get(payoutId) as {
    status: string;
    reference: string | null;
    paid_at: string | null;
    last_error: string | null;
  };
}

describe("RazorpayX payout webhooks", () => {
  it("parses payout events and reads the reason from status details", async () => {
    const reversed = parseRazorpayxPayoutWebhook({
      event: "payout.reversed",
      payload: {
        payout: {
          entity: {
            id: "pout_1",
            reference_id: "bmv-payout-7",
            status: "reversed",
            status_details: {
              description: "Beneficiary bank systems are offline",
              reason: "beneficiary_bank_offline",
            },
          },
        },
      },
    });
    assert.deepEqual(reversed, {
      type: "payout.reversed",
      transferId: "pout_1",
      referenceId: "bmv-payout-7",
      reason: "Beneficiary bank systems are offline",
      status: "reversed",
    });

    const failed = parseRazorpayxPayoutWebhook({
      event: "payout.failed",
      payload: { payout: { entity: { id: "pout_2", failure_reason: "Account closed" } } },
    });
    assert.equal(failed?.reason, "Account closed");
    assert.equal(failed?.referenceId, null);

    assert.equal(parseRazorpayxPayoutWebhook({ event: "payout.processed" }), null);
    assert.equal(parseRazorpayxPayoutWebhook({ payload: { payout: { entity: {} } } }), null);
    assert.equal(parseRazorpayxPayoutWebhook(null), null);
  });

  it("reopens a failed payout so the next sweep retries, and ignores a late replay of the old transfer", async () => {
    const fixture = await createFixture();
    try {
      const { payoutId } = await duePayout(fixture);
      await sendOnce(fixture, "pout_A");
      const paid = await payoutRow(fixture, payoutId);
      assert.equal(paid.status, "paid");
      assert.equal(paid.reference, "pout_A");

      const result = await applyPayoutWebhook(fixture.db, {
        type: "payout.failed",
        transferId: "pout_A",
        referenceId: `bmv-payout-${payoutId}`,
        reason: "Beneficiary account is closed",
      });
      assert.deepEqual(result, {
        handled: true,
        duplicate: false,
        outcome: "reopened",
        payoutId,
      });

      const reopened = await payoutRow(fixture, payoutId);
      assert.equal(reopened.status, "pending");
      assert.equal(reopened.reference, null);
      assert.equal(reopened.paid_at, null);
      assert.equal(reopened.last_error, "Payout failed: Beneficiary account is closed");

      // The owner studio and admin ledger both show pending again.
      assert.deepEqual(await payoutSummary(fixture.db, fixture.maya), { pending: 42000, paid: 0 });
      const ledgerRow = (await adminLedger(fixture.db)).find((entry) => entry.payout_id === payoutId);
      assert.equal(ledgerRow?.payout_status, "pending");
      assert.equal(ledgerRow?.payout_last_error, reopened.last_error);

      const audit = await fixture.db
        .prepare("SELECT transfer_id, event, payout_id, outcome FROM payout_events ORDER BY id")
        .all() as { transfer_id: string; event: string; payout_id: number | null; outcome: string }[];
      assert.deepEqual(audit, [
        { transfer_id: "pout_A", event: "payout.failed", payout_id: payoutId, outcome: "reopened" },
      ]);

      // A repeated failure event keeps the row pending and records the same reason.
      const replay = await applyPayoutWebhook(fixture.db, {
        type: "payout.failed",
        transferId: "pout_A",
        referenceId: `bmv-payout-${payoutId}`,
        reason: "Beneficiary account is closed",
      });
      assert.equal(replay.handled, false);
      assert.equal(replay.duplicate, true);
      assert.equal((await payoutRow(fixture, payoutId)).status, "pending");

      // The next sweep sends a new transfer and marks the row paid once.
      const retry = await transferDuePayouts(fixture.db, {
        today: TODAY,
        env: razorpayxEnv,
        fetchImpl: successFetch("pout_B"),
      });
      assert.deepEqual(retry, { due: 1, sent: 1, failed: 0, skipped: 0 });
      const paidAgain = await payoutRow(fixture, payoutId);
      assert.equal(paidAgain.status, "paid");
      assert.equal(paidAgain.reference, "pout_B");
      assert.equal(paidAgain.last_error, null);

      // A late failure event for the old transfer must not reopen the new one.
      const stale = await applyPayoutWebhook(fixture.db, {
        type: "payout.failed",
        transferId: "pout_A",
        referenceId: `bmv-payout-${payoutId}`,
        reason: "Beneficiary account is closed",
      });
      assert.equal(stale.handled, false);
      assert.equal(stale.outcome, "ignored");
      const afterStale = await payoutRow(fixture, payoutId);
      assert.equal(afterStale.status, "paid");
      assert.equal(afterStale.reference, "pout_B");
    } finally {
      await fixture.close();
    }
  });

  it("reopens on payout.reversed and payout.rejected with the provider reason", async () => {
    const fixture = await createFixture();
    try {
      const { payoutId } = await duePayout(fixture);
      await sendOnce(fixture, "pout_rev");

      const reversed = await applyPayoutWebhook(fixture.db, {
        type: "payout.reversed",
        transferId: "pout_rev",
        referenceId: `bmv-payout-${payoutId}`,
        reason: "Beneficiary bank systems are offline",
      });
      assert.equal(reversed.outcome, "reopened");
      assert.equal((await payoutRow(fixture, payoutId)).status, "pending");
      assert.equal(
        (await payoutRow(fixture, payoutId)).last_error,
        "Payout was reversed: Beneficiary bank systems are offline",
      );
    } finally {
      await fixture.close();
    }

    const rejectedFixture = await createFixture();
    try {
      const { payoutId } = await duePayout(rejectedFixture);
      await sendOnce(rejectedFixture, "pout_rej");

      const rejected = await applyPayoutWebhook(rejectedFixture.db, {
        type: "payout.rejected",
        transferId: "pout_rej",
        referenceId: `bmv-payout-${payoutId}`,
        reason: "Payout rejected by beneficiary bank",
      });
      assert.equal(rejected.outcome, "reopened");
      const row = await payoutRow(rejectedFixture, payoutId);
      assert.equal(row.status, "pending");
      assert.equal(row.last_error, "Payout was rejected: Payout rejected by beneficiary bank");
    } finally {
      await rejectedFixture.close();
    }
  });

  it("cancels a reversed payout when the guest deposit was already refunded", async () => {
    const fixture = await createFixture();
    try {
      const { payoutId, bookingId } = await duePayout(fixture);
      await sendOnce(fixture, "pout_A");

      // The guest cancels and gets the deposit back; the paid payout stays paid for now.
      assert.equal((await cancelBooking(fixture.db, bookingId, fixture.riya)).ok, true);
      assert.equal((await payoutRow(fixture, payoutId)).status, "paid");

      const result = await applyPayoutWebhook(fixture.db, {
        type: "payout.reversed",
        transferId: "pout_A",
        referenceId: `bmv-payout-${payoutId}`,
        reason: "Beneficiary bank declined the credit",
      });
      assert.deepEqual(result, {
        handled: true,
        duplicate: false,
        outcome: "cancelled",
        payoutId,
      });

      const row = await payoutRow(fixture, payoutId);
      assert.equal(row.status, "cancelled");
      assert.equal(row.reference, null);
      assert.equal(row.paid_at, null);
      assert.equal(
        row.last_error,
        "Payout was reversed: Beneficiary bank declined the credit. The guest deposit was refunded, so the payout is cancelled.",
      );
      assert.deepEqual(await payoutSummary(fixture.db, fixture.maya), { pending: 0, paid: 0 });
      const ledgerRow = (await adminLedger(fixture.db)).find((entry) => entry.payout_id === payoutId);
      assert.equal(ledgerRow?.payout_status, "cancelled");

      // The sweep must not pay the owner for a refunded booking.
      const sweep = await transferDuePayouts(fixture.db, {
        today: TODAY,
        env: razorpayxEnv,
        fetchImpl: neverFetch(),
      });
      assert.deepEqual(sweep, { due: 0, sent: 0, failed: 0, skipped: 0 });
      assert.equal((await payoutRow(fixture, payoutId)).status, "cancelled");
    } finally {
      await fixture.close();
    }
  });

  it("cancels a reopened payout when the guest cancels before the retry", async () => {
    const fixture = await createFixture();
    try {
      const { payoutId, bookingId } = await duePayout(fixture);
      await sendOnce(fixture, "pout_A");

      assert.equal(
        (await applyPayoutWebhook(fixture.db, {
          type: "payout.failed",
          transferId: "pout_A",
          reason: "Bank outage",
        })).outcome,
        "reopened",
      );
      assert.equal((await payoutRow(fixture, payoutId)).status, "pending");

      assert.equal((await cancelBooking(fixture.db, bookingId, fixture.riya)).ok, true);
      assert.equal((await payoutRow(fixture, payoutId)).status, "cancelled");

      const sweep = await transferDuePayouts(fixture.db, {
        today: TODAY,
        env: razorpayxEnv,
        fetchImpl: neverFetch(),
      });
      assert.deepEqual(sweep, { due: 0, sent: 0, failed: 0, skipped: 0 });
    } finally {
      await fixture.close();
    }
  });

  it("marks a pending payout paid on payout.processed and treats a repeat as a duplicate", async () => {
    const fixture = await createFixture();
    try {
      const { payoutId } = await duePayout(fixture);
      // The sweep never ran; the webhook still finds the pending row through reference_id.
      const first = await applyPayoutWebhook(fixture.db, {
        type: "payout.processed",
        transferId: "pout_web",
        referenceId: `bmv-payout-${payoutId}`,
      });
      assert.deepEqual(first, {
        handled: true,
        duplicate: false,
        outcome: "paid",
        payoutId,
      });
      const row = await payoutRow(fixture, payoutId);
      assert.equal(row.status, "paid");
      assert.equal(row.reference, "pout_web");
      assert.ok(row.paid_at);
      assert.equal(row.last_error, null);

      const repeat = await applyPayoutWebhook(fixture.db, {
        type: "payout.processed",
        transferId: "pout_web",
        referenceId: `bmv-payout-${payoutId}`,
      });
      assert.deepEqual(repeat, {
        handled: true,
        duplicate: true,
        outcome: "paid",
        payoutId,
      });
    } finally {
      await fixture.close();
    }
  });

  it("keeps a pending row pending on a failure event and ignores unknown or intermediate events", async () => {
    const fixture = await createFixture();
    try {
      const { payoutId } = await duePayout(fixture);

      const pendingFailure = await applyPayoutWebhook(fixture.db, {
        type: "payout.failed",
        transferId: "pout_never",
        referenceId: `bmv-payout-${payoutId}`,
        reason: "Bank outage",
      });
      assert.equal(pendingFailure.handled, false);
      assert.equal(pendingFailure.duplicate, true);
      const row = await payoutRow(fixture, payoutId);
      assert.equal(row.status, "pending");
      assert.equal(row.reference, null);
      assert.equal(row.last_error, "Payout failed: Bank outage");

      const unknown = await applyPayoutWebhook(fixture.db, {
        type: "payout.reversed",
        transferId: "pout_someone_else",
      });
      assert.equal(unknown.handled, false);
      assert.equal(unknown.outcome, "ignored");

      const intermediate = await applyPayoutWebhook(fixture.db, {
        type: "payout.initiated",
        transferId: "pout_never",
        referenceId: `bmv-payout-${payoutId}`,
      });
      assert.equal(intermediate.handled, false);
      assert.equal(intermediate.outcome, "ignored");

      const audit = await fixture.db
        .prepare("SELECT transfer_id, payout_id, outcome FROM payout_events ORDER BY id")
        .all() as { transfer_id: string; payout_id: number | null; outcome: string }[];
      assert.deepEqual(audit, [
        { transfer_id: "pout_never", payout_id: payoutId, outcome: "ignored" },
        { transfer_id: "pout_someone_else", payout_id: null, outcome: "ignored" },
      ]);
    } finally {
      await fixture.close();
    }
  });

  it("leaves a manually settled payout alone when a provider event cites an old transfer", async () => {
    const fixture = await createFixture();
    try {
      const { payoutId } = await duePayout(fixture);
      const manual = await settlePayout(fixture.db, payoutId, { reference: "NEFT-77" });
      assert.equal(manual.ok, true);

      const result = await applyPayoutWebhook(fixture.db, {
        type: "payout.reversed",
        transferId: "pout_old",
        referenceId: `bmv-payout-${payoutId}`,
        reason: "Beneficiary bank declined the credit",
      });
      assert.equal(result.handled, false);
      assert.equal(result.outcome, "ignored");

      const row = await payoutRow(fixture, payoutId);
      assert.equal(row.status, "paid");
      assert.equal(row.reference, "NEFT-77");
    } finally {
      await fixture.close();
    }
  });
});
