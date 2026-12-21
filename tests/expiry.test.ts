import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applySchema } from "../src/lib/db";
import {
  HOLD_HOURS,
  expireStaleHolds,
  holdExpiresAt,
  holdWindowHours,
  sqlTimestamp,
} from "../src/lib/expiry";
import { openDepositOnConfirmation } from "../src/lib/payments";
import { groupBookings, getOwnerBookings, getRenterBookings } from "../src/lib/queries";
import {
  createBookingGroup,
  createBookingRequest,
  findSlotClash,
  respondToBooking,
} from "../src/lib/rules";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";
const NOW = new Date("2030-05-01T09:00:00Z");

async function book(fixture: Fixture, overrides: Partial<Parameters<typeof createBookingRequest>[1]> = {}) {
  const result = await createBookingRequest(fixture.db, {
    venueId: fixture.banquet,
    renterId: fixture.riya,
    date: DATE,
    slot: "evening",
    guests: 40,
    total: 42000,
    note: "Birthday dinner",
    ...overrides,
  });
  if (!result.ok) throw new Error(`fixture booking was rejected: ${result.message}`);
  return result.value;
}

async function statusOf(fixture: Fixture, id: number): Promise<string> {
  const row = await fixture.db.prepare("SELECT status FROM bookings WHERE id = ?").get(id) as
    | { status: string }
    | undefined;
  assert.ok(row, `booking ${id} should exist`);
  return row.status;
}

async function expiryOf(fixture: Fixture, id: number): Promise<string | null> {
  const row = await fixture.db.prepare("SELECT expires_at FROM bookings WHERE id = ?").get(id) as
    | { expires_at: string | null }
    | undefined;
  assert.ok(row, `booking ${id} should exist`);
  return row.expires_at;
}

/** Moves a hold's deadline into the past without waiting two days. */
async function ageHold(fixture: Fixture, id: number, offset = "-1 hour") {
  await fixture.db
    .prepare(
      "UPDATE bookings SET expires_at = to_char((now() at time zone 'utc') + ?::interval, 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?",
    )
    .run(offset, id);
}

async function paymentStatusOf(fixture: Fixture, id: number): Promise<string> {
  const row = await fixture.db.prepare("SELECT payment_status FROM bookings WHERE id = ?").get(id) as {
    payment_status: string;
  };
  return row.payment_status;
}

describe("hold windows", () => {
  it("stamps a deadline on every new pending request", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      const expiresAt = await expiryOf(fixture, bookingId);
      assert.ok(expiresAt, "a pending request must carry a deadline");

      const hoursLeft = (Date.parse(`${expiresAt}Z`) - Date.now()) / 3_600_000;
      assert.ok(
        hoursLeft > HOLD_HOURS - 0.1 && hoursLeft <= HOLD_HOURS,
        `expected about ${HOLD_HOURS}h left, got ${hoursLeft}`,
      );
    } finally {
      await fixture.close();
    }
  });

  it("stamps one deadline across a multi-slot request", async () => {
    const fixture = await createFixture();
    try {
      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "evening"],
        guests: 30,
        price: 42000,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      const rows = await fixture.db
        .prepare("SELECT expires_at FROM bookings WHERE group_id = ?")
        .all(created.value.groupId) as { expires_at: string | null }[];
      assert.equal(rows.length, 2);
      assert.ok(rows.every((row) => row.expires_at === rows[0].expires_at));
      assert.ok(rows[0].expires_at);
    } finally {
      await fixture.close();
    }
  });

  it("reads the window from BOOKING_HOLD_HOURS, falling back to the default", async () => {
    assert.equal(holdWindowHours({ BOOKING_HOLD_HOURS: "6" }), 6);
    assert.equal(holdWindowHours({}), HOLD_HOURS);
    assert.equal(holdWindowHours({ BOOKING_HOLD_HOURS: "0" }), HOLD_HOURS);
    assert.equal(holdWindowHours({ BOOKING_HOLD_HOURS: "not-a-number" }), HOLD_HOURS);
  });

  it("formats deadlines the way Postgres compares them", async () => {
    assert.equal(sqlTimestamp(new Date("2030-05-01T09:00:00Z")), "2030-05-01 09:00:00");
    assert.equal(
      holdExpiresAt(new Date("2030-05-01T09:00:00Z"), 48),
      "2030-05-03 09:00:00",
    );
  });
});

describe("expiring stale holds", () => {
  it("releases a hold whose deadline has passed and frees the slot", async () => {
    const fixture = await createFixture();
    try {
      const stale = await book(fixture);
      await ageHold(fixture, stale);
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), stale);

      const sweep = await expireStaleHolds(fixture.db);
      assert.equal(sweep.expired, 1);
      assert.equal(sweep.groups, 1);
      assert.deepEqual(sweep.bookingIds, [stale]);
      assert.equal(await statusOf(fixture, stale), "expired");
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), null);

      // The slot is genuinely bookable again for someone else.
      const next = await book(fixture, { renterId: fixture.arjun, slot: "evening" });
      assert.equal(await statusOf(fixture, next), "pending");
    } finally {
      await fixture.close();
    }
  });

  it("leaves fresh holds and confirmed bookings untouched", async () => {
    const fixture = await createFixture();
    try {
      const fresh = await book(fixture, { slot: "morning" });
      const stale = await book(fixture, { slot: "afternoon" });
      const confirmed = await book(fixture, { slot: "evening" });
      assert.equal((await respondToBooking(fixture.db, confirmed, fixture.maya, "accept")).ok, true);
      await ageHold(fixture, stale);

      const sweep = await expireStaleHolds(fixture.db);
      assert.equal(sweep.expired, 1);
      assert.equal(await statusOf(fixture, fresh), "pending");
      assert.equal(await statusOf(fixture, stale), "expired");
      assert.equal(await statusOf(fixture, confirmed), "confirmed");
    } finally {
      await fixture.close();
    }
  });

  it("expires every slot of a request together", async () => {
    const fixture = await createFixture();
    try {
      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "afternoon", "evening"],
        guests: 30,
        price: 42000,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      for (const id of created.value.bookingIds) await ageHold(fixture, id);

      const sweep = await expireStaleHolds(fixture.db);
      assert.equal(sweep.groups, 1);
      assert.equal(sweep.expired, 3);
      for (const id of created.value.bookingIds) {
        assert.equal(await statusOf(fixture, id), "expired");
      }
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "morning"), null);
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), null);
    } finally {
      await fixture.close();
    }
  });

  it("refunds a deposit collected against a hold that then expires", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      // A webhook can capture a deposit before the owner answers; releasing the
      // hold must give that money back.
      await openDepositOnConfirmation(fixture.db, bookingId, 42000, { provider: "demo" });
      assert.equal(await paymentStatusOf(fixture, bookingId), "authorised");

      await ageHold(fixture, bookingId);
      const sweep = await expireStaleHolds(fixture.db);

      assert.equal(sweep.refunded, 1);
      assert.equal(await paymentStatusOf(fixture, bookingId), "refunded");
      const payment = await fixture.db
        .prepare("SELECT status FROM payments WHERE booking_id = ?")
        .get(bookingId) as { status: string };
      assert.equal(payment.status, "refunded");
    } finally {
      await fixture.close();
    }
  });

  it("is safe to run twice, refunding once", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      await openDepositOnConfirmation(fixture.db, bookingId, 42000, { provider: "demo" });
      await ageHold(fixture, bookingId);

      assert.equal((await expireStaleHolds(fixture.db)).expired, 1);
      const again = await expireStaleHolds(fixture.db);
      assert.equal(again.expired, 0);
      assert.equal(again.refunded, 0);
      assert.deepEqual(again.bookingIds, []);

      const payments = await fixture.db
        .prepare("SELECT COUNT(*) AS n FROM payments WHERE booking_id = ? AND status = 'refunded'")
        .get(bookingId) as { n: number };
      assert.equal(payments.n, 1);
    } finally {
      await fixture.close();
    }
  });

  it("sweeps before deciding a slot is taken", async () => {
    const fixture = await createFixture();
    try {
      const stale = await book(fixture);
      await ageHold(fixture, stale);

      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.arjun,
        date: DATE,
        slots: ["evening"],
        guests: 10,
        price: 42000,
      });

      assert.equal(created.ok, true, "a stale hold must not block a new request");
      assert.equal(await statusOf(fixture, stale), "expired");
    } finally {
      await fixture.close();
    }
  });

  it("refuses to answer a request that ran out of time", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      await ageHold(fixture, bookingId);

      const accepted = await respondToBooking(fixture.db, bookingId, fixture.maya, "accept");
      assert.equal(accepted.ok, false);
      if (!accepted.ok) {
        assert.equal(accepted.message, "Only pending requests can be answered.");
      }
      assert.equal(await statusOf(fixture, bookingId), "expired");
    } finally {
      await fixture.close();
    }
  });

  it("shows expired requests on both dashboards", async () => {
    const fixture = await createFixture();
    try {
      const bookingId = await book(fixture);
      await ageHold(fixture, bookingId);

      const guestGroups = groupBookings(await getRenterBookings(fixture.riya, fixture.db));
      assert.equal(guestGroups.length, 1);
      assert.equal(guestGroups[0].status, "expired");

      const ownerGroups = groupBookings(await getOwnerBookings(fixture.maya, fixture.db));
      assert.equal(ownerGroups.length, 1);
      assert.equal(ownerGroups[0].status, "expired");
    } finally {
      await fixture.close();
    }
  });
});

describe("schema and double-booking guard", () => {
  it("applies the schema twice without losing rows and creates the live-slot index", async () => {
    const fixture = await createFixture();
    try {
      await applySchema(fixture.db);
      await applySchema(fixture.db);
      const indexes = await fixture.db
        .prepare("SELECT indexname AS name FROM pg_indexes WHERE tablename = 'bookings'")
        .all<{ name: string }>();
      const names = indexes.map((row) => row.name);
      for (const name of [
        "bookings_live_slot",
        "bookings_renter",
        "bookings_venue",
        "bookings_group",
        "bookings_hold_expiry",
      ]) {
        assert.ok(names.includes(name), `index ${name} should exist`);
      }
      const venues = await fixture.db
        .prepare("SELECT COUNT(*) AS n FROM venues")
        .get<{ n: number }>();
      assert.equal(venues?.n, 3);
    } finally {
      await fixture.close();
    }
  });

  it("refuses a second live booking for the same slot and allows one after expiry", async () => {
    const fixture = await createFixture();
    try {
      const firstId = await book(fixture);

      const insert = fixture.db.prepare(
        `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status)
         VALUES (?, ?, ?, 'evening', 5, 42000, 'dup', 'pending')
         ON CONFLICT DO NOTHING RETURNING id`,
      );
      const second = await insert.run(fixture.banquet, fixture.riya, DATE);
      assert.equal(second.changes, 0, "a live slot cannot be double-booked");

      // A raw insert for the same live slot raises a unique violation.
      await assert.rejects(
        fixture.db
          .prepare(
            `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status)
             VALUES (?, ?, ?, 'evening', 5, 42000, 'dup2', 'confirmed')`,
          )
          .run(fixture.banquet, fixture.arjun, DATE),
        /duplicate key value violates unique constraint|bookings_live_slot/,
      );

      // An expired row releases the slot.
      await fixture.db.prepare("UPDATE bookings SET status = 'expired' WHERE id = ?").run(firstId);
      const after = await insert.run(fixture.banquet, fixture.riya, DATE);
      assert.equal(after.changes, 1);
    } finally {
      await fixture.close();
    }
  });

  it("cascades a booking delete to its payment", async () => {
    const fixture = await createFixture();
    try {
      const createdId = await book(fixture);
      await fixture.db
        .prepare(
          "INSERT INTO payments (booking_id, provider, reference, amount, status) VALUES (?, 'demo', 'ref_cascade', 100, 'paid')",
        )
        .run(createdId);
      await fixture.db.prepare("DELETE FROM bookings WHERE id = ?").run(createdId);
      const count = await fixture.db
        .prepare("SELECT COUNT(*) AS n FROM payments")
        .get<{ n: number }>();
      assert.equal(count?.n, 0);
    } finally {
      await fixture.close();
    }
  });
});
