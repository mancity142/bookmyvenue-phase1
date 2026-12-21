import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDepositCheckout, payDeposit } from "../src/lib/checkout";
import { adminLedger } from "../src/lib/ledger";
import {
  getPayoutAccount,
  payoutProviderName,
  payoutSummary,
  savePayoutAccount,
  transferDuePayouts,
  validatePayoutAccount,
  type PayoutAccountInput,
} from "../src/lib/payouts";
import { RAZORPAYX_API_BASE } from "../src/lib/razorpayx";
import { createBookingGroup, respondToBooking } from "../src/lib/rules";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";
const TODAY = "2030-01-01";

const bank: PayoutAccountInput = {
  method: "bank",
  holderName: "Maya Kapoor",
  phone: "+91 98765 43210",
  accountNumber: "50100234567890",
  ifsc: "hdfc0001234",
  upiId: "",
};

const upi: PayoutAccountInput = {
  method: "upi",
  holderName: "Maya Kapoor",
  phone: "+91 98765 43210",
  accountNumber: "",
  ifsc: "",
  upiId: "maya@okhdfcbank",
};

const razorpayxEnv = {
  PAYOUT_PROVIDER: "razorpayx",
  RAZORPAYX_KEY_ID: "rzp_test_key",
  RAZORPAYX_KEY_SECRET: "rzp_test_secret",
  RAZORPAYX_ACCOUNT_NUMBER: "2320000000000001",
};

/** A confirmed, fully paid booking whose date has passed, with one pending payout. */
async function duePayout(fixture: Fixture): Promise<number> {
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
  return row.id;
}

function fakeFetch(
  response: { status?: number; body: unknown },
  calls: { url: string; init?: RequestInit }[] = [],
): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(response.body), {
      status: response.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

function neverFetch(): typeof fetch {
  return (() => {
    throw new Error("the payout provider must not be called");
  }) as unknown as typeof fetch;
}

describe("payout details", () => {
  it("validates and normalises bank and UPI details", async () => {
    const validBank = validatePayoutAccount(bank);
    assert.equal(validBank.ok, true);
    if (validBank.ok) {
      assert.equal(validBank.value.method, "bank");
      assert.equal(validBank.value.holder_name, "Maya Kapoor");
      assert.equal(validBank.value.phone, "919876543210");
      assert.equal(validBank.value.account_number, "50100234567890");
      assert.equal(validBank.value.ifsc, "HDFC0001234");
      assert.equal(validBank.value.upi_id, null);
    }

    const validUpi = validatePayoutAccount(upi);
    assert.equal(validUpi.ok, true);
    if (validUpi.ok) {
      assert.equal(validUpi.value.method, "upi");
      assert.equal(validUpi.value.account_number, null);
      assert.equal(validUpi.value.ifsc, null);
      assert.equal(validUpi.value.upi_id, "maya@okhdfcbank");
    }

    assert.equal(validatePayoutAccount({ ...bank, method: "cash" }).ok, false);
    assert.equal(validatePayoutAccount({ ...bank, holderName: "M" }).ok, false);
    assert.equal(validatePayoutAccount({ ...bank, phone: "12345" }).ok, false);
    assert.equal(validatePayoutAccount({ ...bank, accountNumber: "123" }).ok, false);
    assert.equal(validatePayoutAccount({ ...bank, accountNumber: "1234567890123456789" }).ok, false);
    assert.equal(validatePayoutAccount({ ...bank, ifsc: "HDFC123" }).ok, false);
    assert.equal(validatePayoutAccount({ ...bank, ifsc: "" }).ok, false);
    assert.equal(validatePayoutAccount({ ...upi, upiId: "not-a-upi" }).ok, false);
    assert.equal(validatePayoutAccount({ ...upi, upiId: "" }).ok, false);
  });

  it("saves one account per owner and leaves it alone when a save is invalid", async () => {
    const fixture = await createFixture();
    try {
      assert.equal(await getPayoutAccount(fixture.db, fixture.maya), null);

      const savedBank = await savePayoutAccount(fixture.db, fixture.maya, bank);
      assert.equal(savedBank.ok, true);
      const stored = await getPayoutAccount(fixture.db, fixture.maya);
      assert.ok(stored);
      assert.equal(stored.method, "bank");
      assert.equal(stored.ifsc, "HDFC0001234");
      assert.equal(stored.phone, "919876543210");

      // Switching to UPI replaces the bank fields.
      assert.equal((await savePayoutAccount(fixture.db, fixture.maya, upi)).ok, true);
      const switched = await getPayoutAccount(fixture.db, fixture.maya);
      assert.ok(switched);
      assert.equal(switched.method, "upi");
      assert.equal(switched.upi_id, "maya@okhdfcbank");
      assert.equal(switched.account_number, null);
      assert.equal(switched.ifsc, null);

      // An invalid save keeps the saved account.
      assert.equal((await savePayoutAccount(fixture.db, fixture.maya, { ...upi, upiId: "bad" })).ok, false);
      assert.equal((await getPayoutAccount(fixture.db, fixture.maya))?.upi_id, "maya@okhdfcbank");

      // Another owner has no account.
      assert.equal(await getPayoutAccount(fixture.db, fixture.dev), null);
    } finally {
      await fixture.close();
    }
  });
});

describe("provider payout transfers", () => {
  it("sends a due payout once through RazorpayX and marks it paid for both views", async () => {
    const fixture = await createFixture();
    try {
      await savePayoutAccount(fixture.db, fixture.maya, bank);
      const payoutId = await duePayout(fixture);

      const calls: { url: string; init?: RequestInit }[] = [];
      const fake = fakeFetch(
        { body: { id: "pout_123", status: "queued", amount: 4200000, currency: "INR" } },
        calls,
      );

      const summary = await transferDuePayouts(fixture.db, {
        today: TODAY,
        env: razorpayxEnv,
        fetchImpl: fake,
      });
      assert.deepEqual(summary, { due: 1, sent: 1, failed: 0, skipped: 0 });

      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, `${RAZORPAYX_API_BASE}/payouts`);
      assert.equal(calls[0].init?.method, "POST");
      assert.deepEqual(calls[0].init?.headers, {
        authorization: `Basic ${Buffer.from("rzp_test_key:rzp_test_secret").toString("base64")}`,
        "content-type": "application/json",
        accept: "application/json",
      });
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
        account_number: "2320000000000001",
        amount: 4200000,
        currency: "INR",
        mode: "IMPS",
        purpose: "payout",
        queue_if_low_balance: false,
        reference_id: `bmv-payout-${payoutId}`,
        narration: "BookMyVenue payout",
        fund_account: {
          account_type: "bank_account",
          bank_account: {
            name: "Maya Kapoor",
            ifsc: "HDFC0001234",
            account_number: "50100234567890",
          },
          contact: {
            name: "Maya Kapoor",
            email: "maya@test.local",
            phone: "919876543210",
            type: "vendor",
          },
        },
      });

      const row = await fixture.db
        .prepare("SELECT status, reference, paid_at, last_error FROM payouts WHERE id = ?")
        .get(payoutId) as {
        status: string;
        reference: string | null;
        paid_at: string | null;
        last_error: string | null;
      };
      assert.equal(row.status, "paid");
      assert.equal(row.reference, "pout_123");
      assert.ok(row.paid_at);
      assert.equal(row.last_error, null);

      // Owner studio and admin ledger read the same paid row.
      assert.deepEqual(await payoutSummary(fixture.db, fixture.maya), { pending: 0, paid: 42000 });
      const ledgerRow = (await adminLedger(fixture.db)).find((entry) => entry.payout_id === payoutId);
      assert.ok(ledgerRow);
      assert.equal(ledgerRow.payout_status, "paid");
      assert.equal(ledgerRow.payout_reference, "pout_123");
      assert.equal(ledgerRow.payout_paid_at, row.paid_at);

      // A second run must not send the same payout again.
      const retry = await transferDuePayouts(fixture.db, {
        today: TODAY,
        env: razorpayxEnv,
        fetchImpl: neverFetch(),
      });
      assert.deepEqual(retry, { due: 0, sent: 0, failed: 0, skipped: 0 });
      const after = await fixture.db
        .prepare("SELECT reference FROM payouts WHERE id = ?")
        .get(payoutId) as { reference: string };
      assert.equal(after.reference, "pout_123");
    } finally {
      await fixture.close();
    }
  });

  it("sends a UPI payout with a VPA fund account", async () => {
    const fixture = await createFixture();
    try {
      await savePayoutAccount(fixture.db, fixture.maya, upi);
      const payoutId = await duePayout(fixture);

      const calls: { url: string; init?: RequestInit }[] = [];
      const summary = await transferDuePayouts(fixture.db, {
        today: TODAY,
        env: razorpayxEnv,
        fetchImpl: fakeFetch(
          { body: { id: "pout_upi_1", status: "queued", amount: 4200000, currency: "INR" } },
          calls,
        ),
      });
      assert.deepEqual(summary, { due: 1, sent: 1, failed: 0, skipped: 0 });

      const body = JSON.parse(String(calls[0].init?.body)) as {
        mode: string;
        fund_account: { account_type: string; vpa: { address: string } };
      };
      assert.equal(body.mode, "UPI");
      assert.equal(body.fund_account.account_type, "vpa");
      assert.equal(body.fund_account.vpa.address, "maya@okhdfcbank");

      const row = await fixture.db
        .prepare("SELECT status, reference FROM payouts WHERE id = ?")
        .get(payoutId) as { status: string; reference: string };
      assert.equal(row.status, "paid");
      assert.equal(row.reference, "pout_upi_1");
    } finally {
      await fixture.close();
    }
  });

  it("keeps a failed transfer pending, records the error and retries on the next run", async () => {
    const fixture = await createFixture();
    try {
      await savePayoutAccount(fixture.db, fixture.maya, bank);
      const payoutId = await duePayout(fixture);

      const failed = await transferDuePayouts(fixture.db, {
        today: TODAY,
        env: razorpayxEnv,
        fetchImpl: fakeFetch({
          status: 400,
          body: { error: { description: "Insufficient balance" } },
        }),
      });
      assert.deepEqual(failed, { due: 1, sent: 0, failed: 1, skipped: 0 });

      const row = await fixture.db
        .prepare("SELECT status, reference, paid_at, last_error FROM payouts WHERE id = ?")
        .get(payoutId) as {
        status: string;
        reference: string | null;
        paid_at: string | null;
        last_error: string | null;
      };
      assert.equal(row.status, "pending");
      assert.equal(row.reference, null);
      assert.equal(row.paid_at, null);
      assert.equal(row.last_error, "Payout provider returned HTTP 400: Insufficient balance");

      assert.deepEqual(await payoutSummary(fixture.db, fixture.maya), { pending: 42000, paid: 0 });
      const pendingRow = (await adminLedger(fixture.db)).find((entry) => entry.payout_id === payoutId);
      assert.equal(pendingRow?.payout_status, "pending");
      assert.equal(pendingRow?.payout_last_error, row.last_error);

      // The next run picks the pending row up again and settles it.
      const retried = await transferDuePayouts(fixture.db, {
        today: TODAY,
        env: razorpayxEnv,
        fetchImpl: fakeFetch({
          body: { id: "pout_retry", status: "queued", amount: 4200000, currency: "INR" },
        }),
      });
      assert.deepEqual(retried, { due: 1, sent: 1, failed: 0, skipped: 0 });

      const paid = await fixture.db
        .prepare("SELECT status, reference, last_error FROM payouts WHERE id = ?")
        .get(payoutId) as { status: string; reference: string; last_error: string | null };
      assert.equal(paid.status, "paid");
      assert.equal(paid.reference, "pout_retry");
      assert.equal(paid.last_error, null);
    } finally {
      await fixture.close();
    }
  });

  it("records an error and sends nothing when the owner saved no payout details", async () => {
    const fixture = await createFixture();
    try {
      const payoutId = await duePayout(fixture);

      const summary = await transferDuePayouts(fixture.db, {
        today: TODAY,
        env: razorpayxEnv,
        fetchImpl: neverFetch(),
      });
      assert.deepEqual(summary, { due: 1, sent: 0, failed: 1, skipped: 0 });

      const row = await fixture.db
        .prepare("SELECT status, last_error FROM payouts WHERE id = ?")
        .get(payoutId) as { status: string; last_error: string | null };
      assert.equal(row.status, "pending");
      assert.equal(row.last_error, "The owner has not saved payout details.");
    } finally {
      await fixture.close();
    }
  });

  it("requires the RazorpayX credentials before sending", async () => {
    const fixture = await createFixture();
    try {
      await savePayoutAccount(fixture.db, fixture.maya, bank);
      const payoutId = await duePayout(fixture);

      await assert.rejects(transferDuePayouts(fixture.db, {
          today: TODAY,
          env: { PAYOUT_PROVIDER: "razorpayx" },
          fetchImpl: neverFetch(),
        }),
        /RAZORPAYX_KEY_ID/,
      );

      const row = await fixture.db
        .prepare("SELECT status, reference, last_error FROM payouts WHERE id = ?")
        .get(payoutId) as { status: string; reference: string | null; last_error: string | null };
      assert.equal(row.status, "pending");
      assert.equal(row.reference, null);
      assert.equal(row.last_error, null);
    } finally {
      await fixture.close();
    }
  });

  it("settles locally with the demo provider and skips other providers", async () => {
    assert.equal(payoutProviderName({}), "demo");
    assert.equal(payoutProviderName({ PAYOUT_PROVIDER: "razorpayx" }), "razorpayx");

    const demoFixture = await createFixture();
    try {
      const payoutId = await duePayout(demoFixture);
      const demo = await transferDuePayouts(demoFixture.db, {
        today: TODAY,
        env: { PAYOUT_PROVIDER: "demo" },
        fetchImpl: neverFetch(),
      });
      assert.deepEqual(demo, { due: 1, sent: 1, failed: 0, skipped: 0 });
      const row = await demoFixture.db
        .prepare("SELECT status, reference FROM payouts WHERE id = ?")
        .get(payoutId) as { status: string; reference: string };
      assert.equal(row.status, "paid");
      assert.match(row.reference, /^demo_payout_/);
    } finally {
      await demoFixture.close();
    }

    const otherFixture = await createFixture();
    try {
      const payoutId = await duePayout(otherFixture);
      const other = await transferDuePayouts(otherFixture.db, {
        today: TODAY,
        env: { PAYOUT_PROVIDER: "razorpay" },
        fetchImpl: neverFetch(),
      });
      assert.deepEqual(other, { due: 1, sent: 0, failed: 0, skipped: 1 });
      const row = await otherFixture.db
        .prepare("SELECT status, reference FROM payouts WHERE id = ?")
        .get(payoutId) as { status: string; reference: string | null };
      assert.equal(row.status, "pending");
      assert.equal(row.reference, null);
    } finally {
      await otherFixture.close();
    }
  });
});
