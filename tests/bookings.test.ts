import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cancelBooking,
  createBookingRequest,
  findSlotClash,
  respondToBooking,
  validateBookingRequest,
} from "../src/lib/rules";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";
const NOW = new Date("2030-05-01T09:00:00Z");

function book(fixture: Fixture, overrides: Partial<Parameters<typeof createBookingRequest>[1]> = {}) {
  return createBookingRequest(fixture.db, {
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

function statusOf(fixture: Fixture, id: number): string {
  const row = fixture.db.prepare("SELECT status FROM bookings WHERE id = ?").get(id) as
    | { status: string }
    | undefined;
  assert.ok(row, `booking ${id} should exist`);
  return row.status;
}

describe("booking requests", () => {
  it("holds the slot for a valid request", () => {
    const fixture = createFixture();
    try {
      const result = book(fixture);
      assert.equal(result.ok, true);
      if (!result.ok) return;

      assert.equal(statusOf(fixture, result.value), "pending");
      const row = fixture.db
        .prepare("SELECT venue_id, renter_id, guests, total, note FROM bookings WHERE id = ?")
        .get(result.value) as { venue_id: number; renter_id: number; guests: number; total: number; note: string };
      assert.equal(row.venue_id, fixture.banquet);
      assert.equal(row.renter_id, fixture.riya);
      assert.equal(row.guests, 40);
      assert.equal(row.total, 42000);
      assert.equal(row.note, "Birthday dinner");
      assert.equal(findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), result.value);
    } finally {
      fixture.close();
    }
  });

  it("rejects a second live request for the same venue, date and slot", () => {
    const fixture = createFixture();
    try {
      assert.equal(book(fixture).ok, true);

      const duplicate = book(fixture, { renterId: fixture.arjun });
      assert.equal(duplicate.ok, false);
      if (!duplicate.ok) {
        assert.equal(duplicate.message, "That slot was just taken. Please pick another one.");
      }

      const count = fixture.db.prepare("SELECT COUNT(*) AS n FROM bookings").get() as { n: number };
      assert.equal(count.n, 1);
    } finally {
      fixture.close();
    }
  });

  it("keeps the partial unique index as the last line of defence", () => {
    const fixture = createFixture();
    try {
      assert.equal(book(fixture).ok, true);
      const insert = fixture.db.prepare(
        `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, status)
         VALUES (?, ?, ?, ?, ?, ?, 'confirmed')`,
      );
      assert.throws(
        () => insert.run(fixture.banquet, fixture.arjun, DATE, "evening", 10, 42000),
        /UNIQUE constraint failed/,
      );
    } finally {
      fixture.close();
    }
  });

  it("frees the slot again when the guest cancels", () => {
    const fixture = createFixture();
    try {
      const first = book(fixture);
      assert.equal(first.ok, true);
      if (!first.ok) return;

      assert.equal(cancelBooking(fixture.db, first.value, fixture.riya).ok, true);
      assert.equal(statusOf(fixture, first.value), "cancelled");
      assert.equal(findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), null);
      assert.equal(book(fixture, { renterId: fixture.arjun }).ok, true);
    } finally {
      fixture.close();
    }
  });

  it("only lets the guest who booked cancel", () => {
    const fixture = createFixture();
    try {
      const booking = book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      const other = cancelBooking(fixture.db, booking.value, fixture.arjun);
      assert.equal(other.ok, false);
      if (!other.ok) assert.equal(other.message, "That booking was not found.");
      assert.equal(statusOf(fixture, booking.value), "pending");
    } finally {
      fixture.close();
    }
  });

  it("still lets a guest cancel a confirmed booking", () => {
    const fixture = createFixture();
    try {
      const booking = book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      assert.equal(respondToBooking(fixture.db, booking.value, fixture.maya, "accept").ok, true);
      assert.equal(cancelBooking(fixture.db, booking.value, fixture.riya).ok, true);
      assert.equal(statusOf(fixture, booking.value), "cancelled");
      assert.equal(findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), null);
    } finally {
      fixture.close();
    }
  });

  it("refuses to cancel a request that was already declined", () => {
    const fixture = createFixture();
    try {
      const booking = book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      assert.equal(respondToBooking(fixture.db, booking.value, fixture.maya, "decline").ok, true);
      const cancel = cancelBooking(fixture.db, booking.value, fixture.riya);
      assert.equal(cancel.ok, false);
      if (!cancel.ok) {
        assert.equal(cancel.message, "Only pending or confirmed bookings can be cancelled.");
      }
    } finally {
      fixture.close();
    }
  });
});

describe("booking request validation", () => {
  const venue = { id: 1, capacity: 100, price: 42000, status: "approved" };

  it("rejects a date in the past", () => {
    const result = validateBookingRequest(
      { date: "2030-04-30", slot: "evening", guests: 10 },
      venue,
      NOW,
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.message, "Choose today or a future date.");
  });

  it("accepts today and future dates", () => {
    assert.equal(
      validateBookingRequest({ date: "2030-05-01", slot: "morning", guests: 1 }, venue, NOW).ok,
      true,
    );
    assert.equal(
      validateBookingRequest({ date: "2030-12-31", slot: "afternoon", guests: 100 }, venue, NOW).ok,
      true,
    );
  });

  it("rejects malformed dates", () => {
    const result = validateBookingRequest({ date: "14/05/2030", slot: "evening", guests: 10 }, venue, NOW);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.message, "Choose today or a future date.");
  });

  it("rejects days that do not exist on the calendar", () => {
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

  it("rejects a slot that is not one of the three blocks", () => {
    const result = validateBookingRequest({ date: DATE, slot: "midnight", guests: 10 }, venue, NOW);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.message, "Choose a valid time slot.");
  });

  it("keeps the guest count between 1 and the venue capacity", () => {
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

describe("answering booking requests", () => {
  it("accepts a request as the venue owner", () => {
    const fixture = createFixture();
    try {
      const booking = book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      const accepted = respondToBooking(fixture.db, booking.value, fixture.maya, "accept");
      assert.equal(accepted.ok, true);
      assert.equal(statusOf(fixture, booking.value), "confirmed");
    } finally {
      fixture.close();
    }
  });

  it("declines a request as the venue owner", () => {
    const fixture = createFixture();
    try {
      const booking = book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      assert.equal(respondToBooking(fixture.db, booking.value, fixture.maya, "decline").ok, true);
      assert.equal(statusOf(fixture, booking.value), "declined");
      assert.equal(findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), null);
    } finally {
      fixture.close();
    }
  });

  it("refuses an owner who does not own the venue", () => {
    const fixture = createFixture();
    try {
      const booking = book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      const other = respondToBooking(fixture.db, booking.value, fixture.dev, "accept");
      assert.equal(other.ok, false);
      if (!other.ok) assert.equal(other.message, "That booking was not found.");
      assert.equal(statusOf(fixture, booking.value), "pending");
    } finally {
      fixture.close();
    }
  });

  it("refuses a guest answering their own request", () => {
    const fixture = createFixture();
    try {
      const booking = book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      const self = respondToBooking(fixture.db, booking.value, fixture.riya, "accept");
      assert.equal(self.ok, false);
      if (!self.ok) assert.equal(self.message, "That booking was not found.");
      assert.equal(statusOf(fixture, booking.value), "pending");
    } finally {
      fixture.close();
    }
  });

  it("answers a request only once", () => {
    const fixture = createFixture();
    try {
      const booking = book(fixture);
      assert.equal(booking.ok, true);
      if (!booking.ok) return;

      assert.equal(respondToBooking(fixture.db, booking.value, fixture.maya, "accept").ok, true);
      const again = respondToBooking(fixture.db, booking.value, fixture.maya, "decline");
      assert.equal(again.ok, false);
      if (!again.ok) assert.equal(again.message, "Only pending requests can be answered.");
      assert.equal(statusOf(fixture, booking.value), "confirmed");
    } finally {
      fixture.close();
    }
  });
});
