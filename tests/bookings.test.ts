import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cancelBooking,
  createBookingGroup,
  createBookingRequest,
  findSlotClash,
  respondToBooking,
  validateBookingRequest,
  validateSlotBooking,
} from "../src/lib/rules";
import { groupBookings, getRenterBookings, getOwnerBookings } from "../src/lib/queries";
import { MemoryCacheClient, createSlotLocker } from "../src/lib/slots";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";
const NOW = new Date("2030-05-01T09:00:00Z");

async function book(fixture: Fixture, overrides: Partial<Parameters<typeof createBookingRequest>[1]> = {}) {
  return await createBookingRequest(fixture.db, {
    venueId: fixture.banquet,
    renterId: fixture.riya,
    date: DATE,
    slot: "evening",
    guests: 40,
    total: 42000,
    note: "Birthday dinner",
    ...overrides,
  });
}

async function statusOf(fixture: Fixture, id: number): Promise<string> {
  const row = await fixture.db.prepare("SELECT status FROM bookings WHERE id = ?").get(id) as
    | { status: string }
    | undefined;
  assert.ok(row, `booking ${id} should exist`);
  return row.status;
}

describe("booking requests", () => {
  it("holds the slot for a valid request", async () => {
    const fixture = await createFixture();
    try {
      const result = await book(fixture);
      assert.equal(result.ok, true);
      if (!result.ok) return;

      assert.equal(await statusOf(fixture, result.value), "pending");
      const row = await fixture.db
        .prepare("SELECT venue_id, renter_id, guests, total, note FROM bookings WHERE id = ?")
        .get(result.value) as { venue_id: number; renter_id: number; guests: number; total: number; note: string };
      assert.equal(row.venue_id, fixture.banquet);
      assert.equal(row.renter_id, fixture.riya);
      assert.equal(row.guests, 40);
      assert.equal(row.total, 42000);
      assert.equal(row.note, "Birthday dinner");
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), result.value);
    } finally {
      await fixture.close();
    }
  });

  it("rejects a second live request for the same venue, date and slot", async () => {
    const fixture = await createFixture();
    try {
      assert.equal((await book(fixture)).ok, true);

      const duplicate = await book(fixture, { renterId: fixture.arjun });
      assert.equal(duplicate.ok, false);
      if (!duplicate.ok) {
        assert.equal(duplicate.message, "That slot was just taken. Please pick another one.");
      }

      const count = await fixture.db.prepare("SELECT COUNT(*) AS n FROM bookings").get() as { n: number };
      assert.equal(count.n, 1);
    } finally {
      await fixture.close();
    }
  });

  it("keeps the partial unique index as the last line of defence", async () => {
    const fixture = await createFixture();
    try {
      assert.equal((await book(fixture)).ok, true);
      const insert = await fixture.db.prepare(
        `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, status)
         VALUES (?, ?, ?, ?, ?, ?, 'confirmed')`,
      );
      await assert.rejects(
        insert.run(fixture.banquet, fixture.arjun, DATE, "evening", 10, 42000),
        /duplicate key|UNIQUE constraint failed/,
      );
    } finally {
      await fixture.close();
    }
  });

  it("frees the slot again when the guest cancels", async () => {
    const fixture = await createFixture();
    try {
      const first = await book(fixture);
      assert.equal(first.ok, true);
      if (!first.ok) return;

      assert.equal((await cancelBooking(fixture.db, first.value, fixture.riya)).ok, true);
      assert.equal(await statusOf(fixture, first.value), "cancelled");
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), null);
      assert.equal((await book(fixture, { renterId: fixture.arjun })).ok, true);
    } finally {
      await fixture.close();
    }
  });

  it("only lets the guest who booked cancel", async () => {
    const fixture = await createFixture();
    try {
      const booking = await book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      const other = await cancelBooking(fixture.db, booking.value, fixture.arjun);
      assert.equal(other.ok, false);
      if (!other.ok) assert.equal(other.message, "That booking was not found.");
      assert.equal(await statusOf(fixture, booking.value), "pending");
    } finally {
      await fixture.close();
    }
  });

  it("still lets a guest cancel a confirmed booking", async () => {
    const fixture = await createFixture();
    try {
      const booking = await book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      assert.equal((await respondToBooking(fixture.db, booking.value, fixture.maya, "accept")).ok, true);
      assert.equal((await cancelBooking(fixture.db, booking.value, fixture.riya)).ok, true);
      assert.equal(await statusOf(fixture, booking.value), "cancelled");
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), null);
    } finally {
      await fixture.close();
    }
  });

  it("refuses to cancel a request that was already declined", async () => {
    const fixture = await createFixture();
    try {
      const booking = await book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      assert.equal((await respondToBooking(fixture.db, booking.value, fixture.maya, "decline")).ok, true);
      const cancel = await cancelBooking(fixture.db, booking.value, fixture.riya);
      assert.equal(cancel.ok, false);
      if (!cancel.ok) {
        assert.equal(cancel.message, "Only pending or confirmed bookings can be cancelled.");
      }
    } finally {
      await fixture.close();
    }
  });
});

describe("booking request validation", () => {
  const venue = { id: 1, capacity: 100, price: 42000, status: "approved" };

  it("rejects a date in the past", async () => {
    const result = validateBookingRequest(
      { date: "2030-04-30", slot: "evening", guests: 10 },
      venue,
      NOW,
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.message, "Choose today or a future date.");
  });

  it("accepts today and future dates", async () => {
    assert.equal(
      validateBookingRequest({ date: "2030-05-01", slot: "morning", guests: 1 }, venue, NOW).ok,
      true,
    );
    assert.equal(
      validateBookingRequest({ date: "2030-12-31", slot: "afternoon", guests: 100 }, venue, NOW).ok,
      true,
    );
  });

  it("rejects malformed dates", async () => {
    const result = validateBookingRequest({ date: "14/05/2030", slot: "evening", guests: 10 }, venue, NOW);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.message, "Choose today or a future date.");
  });

  it("rejects days that do not exist on the calendar", async () => {
    for (const date of ["2030-02-31", "2030-04-31", "2030-13-01"]) {
      const result = validateBookingRequest({ date, slot: "evening", guests: 10 }, venue, NOW);
      assert.equal(result.ok, false, `date=${date} should be rejected`);
      if (!result.ok) assert.equal(result.message, "Choose today or a future date.");
    }
    assert.equal(
      validateBookingRequest({ date: "2030-06-30", slot: "evening", guests: 10 }, venue, NOW).ok,
      true,
    );
  });

  it("rejects a slot that is not one of the three blocks", async () => {
    const result = validateBookingRequest({ date: DATE, slot: "midnight", guests: 10 }, venue, NOW);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.message, "Choose a valid time slot.");
  });

  it("keeps the guest count between 1 and the venue capacity", async () => {
    for (const guests of [0, -3, 101]) {
      const result = validateBookingRequest({ date: DATE, slot: "evening", guests }, venue, NOW);
      assert.equal(result.ok, false, `guests=${guests} should be rejected`);
      if (!result.ok) {
        assert.equal(result.message, "Guest count must be between 1 and 100.");
      }
    }
    assert.equal(validateBookingRequest({ date: DATE, slot: "evening", guests: 100 }, venue, NOW).ok, true);
  });
});

describe("multi-slot booking", () => {
  const venue = { id: 1, capacity: 100, price: 42000, status: "approved" };

  it("accepts one to three distinct slots on a single date", async () => {
    const result = validateSlotBooking(
      { date: DATE, slots: ["morning", "evening", "morning"], guests: 10 },
      venue,
      NOW,
    );
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.value.slots, ["morning", "evening"]);

    assert.equal(validateSlotBooking({ date: DATE, slots: [], guests: 10 }, venue, NOW).ok, false);
    assert.equal(
      validateSlotBooking({ date: DATE, slots: ["midnight"], guests: 10 }, venue, NOW).ok,
      false,
    );
  });

  it("creates one row per slot with a shared group and per-slot pricing", async () => {
    const fixture = await createFixture();
    try {
      const result = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "evening"],
        guests: 40,
        price: 42000,
        note: "Wedding",
      });

      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.value.bookingIds.length, 2);
      assert.equal(result.value.total, 84000);

      const rows = await fixture.db
        .prepare("SELECT slot, total, group_id, status FROM bookings ORDER BY slot")
        .all() as { slot: string; total: number; group_id: string; status: string }[];
      assert.equal(rows.length, 2);
      assert.equal(rows[0].group_id, result.value.groupId);
      assert.equal(rows[1].group_id, result.value.groupId);
      assert.ok(rows.every((row) => row.total === 42000 && row.status === "pending"));
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "morning"), result.value.bookingIds[0]);
    } finally {
      await fixture.close();
    }
  });

  it("holds nothing when one of the requested slots is already taken", async () => {
    const fixture = await createFixture();
    try {
      assert.equal((await book(fixture)).ok, true);

      const result = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "evening"],
        guests: 20,
        price: 42000,
      });
      assert.equal(result.ok, false);
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "morning"), null);
      assert.equal(
        (await fixture.db.prepare("SELECT COUNT(*) AS n FROM bookings").get() as { n: number }).n,
        1,
      );
    } finally {
      await fixture.close();
    }
  });

  it("uses and releases the slot lock around the transaction", async () => {
    const fixture = await createFixture();
    const client = new MemoryCacheClient();
    const locker = createSlotLocker({ client });
    try {
      const input = {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "afternoon"],
        guests: 30,
        price: 42000,
      };

      const result = await createBookingGroup(fixture.db, input, { locker });
      assert.equal(result.ok, true, "locker must not leave its own locks behind");

      const retry = await createBookingGroup(fixture.db, { ...input, renterId: fixture.arjun }, { locker });
      assert.equal(retry.ok, false);

      const free = await locker.acquire([
        `lock:${fixture.banquet}:${DATE}:morning`,
        `lock:${fixture.banquet}:${DATE}:afternoon`,
      ]);
      assert.ok(free, "the failed attempt must not leave the slots locked");
      await locker.release(free);
    } finally {
      await fixture.close();
    }
  });

  it("refuses when another request holds the slot lock", async () => {
    const fixture = await createFixture();
    const locker = createSlotLocker({ client: new MemoryCacheClient() });
    const held = await locker.acquire([`lock:${fixture.banquet}:${DATE}:evening`]);
    assert.ok(held);
    try {
      const result = await createBookingGroup(
        fixture.db,
        {
          venueId: fixture.banquet,
          renterId: fixture.riya,
          date: DATE,
          slots: ["evening"],
          guests: 10,
          price: 42000,
        },
        { locker },
      );
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.message, /being booked right now/);
    } finally {
      await locker.release(held);
      await fixture.close();
    }
  });

  it("cancels and refunds every slot in the group", async () => {
    const fixture = await createFixture();
    try {
      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "afternoon"],
        guests: 30,
        price: 42000,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      assert.equal((await respondToBooking(fixture.db, created.value.bookingIds[0], fixture.maya, "accept")).ok, true);
      assert.equal((await cancelBooking(fixture.db, created.value.bookingIds[0], fixture.riya)).ok, true);

      const rows = await fixture.db
        .prepare("SELECT status, payment_status FROM bookings WHERE group_id = ?")
        .all(created.value.groupId) as { status: string; payment_status: string }[];
      assert.equal(rows.length, 2);
      assert.ok(rows.every((row) => row.status === "cancelled" && row.payment_status === "refunded"));
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "morning"), null);
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "afternoon"), null);
    } finally {
      await fixture.close();
    }
  });

  it("answers the whole group once", async () => {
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

      assert.equal((await respondToBooking(fixture.db, created.value.bookingIds[0], fixture.maya, "accept")).ok, true);
      const rows = await fixture.db
        .prepare("SELECT status FROM bookings WHERE group_id = ?")
        .all(created.value.groupId) as { status: string }[];
      assert.ok(rows.every((row) => row.status === "confirmed"));

      const again = await respondToBooking(fixture.db, created.value.bookingIds[0], fixture.maya, "decline");
      assert.equal(again.ok, false);
    } finally {
      await fixture.close();
    }
  });

  it("groups dashboard rows back into one request", async () => {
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
      assert.equal((await respondToBooking(fixture.db, created.value.bookingIds[0], fixture.maya, "accept")).ok, true);

      const groups = groupBookings(await getRenterBookings(fixture.riya, fixture.db));
      assert.equal(groups.length, 1);
      assert.equal(groups[0].id, created.value.groupId);
      assert.deepEqual(groups[0].slots, ["morning", "evening"]);
      assert.equal(groups[0].total, 84000);
      assert.equal(groups[0].status, "confirmed");
      assert.equal(groups[0].payment_status, "authorised");
      assert.equal(groups[0].deposit, 21000);

      const ownerGroups = groupBookings(await getOwnerBookings(fixture.maya, fixture.db));
      assert.equal(ownerGroups[0].renter_name, "Riya Nair");
    } finally {
      await fixture.close();
    }
  });
});

describe("answering booking requests", () => {
  it("accepts a request as the venue owner", async () => {
    const fixture = await createFixture();
    try {
      const booking = await book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      const accepted = await respondToBooking(fixture.db, booking.value, fixture.maya, "accept");
      assert.equal(accepted.ok, true);
      assert.equal(await statusOf(fixture, booking.value), "confirmed");
    } finally {
      await fixture.close();
    }
  });

  it("declines a request as the venue owner", async () => {
    const fixture = await createFixture();
    try {
      const booking = await book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      assert.equal((await respondToBooking(fixture.db, booking.value, fixture.maya, "decline")).ok, true);
      assert.equal(await statusOf(fixture, booking.value), "declined");
      assert.equal(await findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), null);
    } finally {
      await fixture.close();
    }
  });

  it("refuses an owner who does not own the venue", async () => {
    const fixture = await createFixture();
    try {
      const booking = await book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      const other = await respondToBooking(fixture.db, booking.value, fixture.dev, "accept");
      assert.equal(other.ok, false);
      if (!other.ok) assert.equal(other.message, "That booking was not found.");
      assert.equal(await statusOf(fixture, booking.value), "pending");
    } finally {
      await fixture.close();
    }
  });

  it("refuses a guest answering their own request", async () => {
    const fixture = await createFixture();
    try {
      const booking = await book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      const self = await respondToBooking(fixture.db, booking.value, fixture.riya, "accept");
      assert.equal(self.ok, false);
      if (!self.ok) assert.equal(self.message, "That booking was not found.");
      assert.equal(await statusOf(fixture, booking.value), "pending");
    } finally {
      await fixture.close();
    }
  });

  it("answers a request only once", async () => {
    const fixture = await createFixture();
    try {
      const booking = await book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      assert.equal((await respondToBooking(fixture.db, booking.value, fixture.maya, "accept")).ok, true);
      const again = await respondToBooking(fixture.db, booking.value, fixture.maya, "decline");
      assert.equal(again.ok, false);
      if (!again.ok) assert.equal(again.message, "Only pending requests can be answered.");
      assert.equal(await statusOf(fixture, booking.value), "confirmed");
    } finally {
      await fixture.close();
    }
  });
});
