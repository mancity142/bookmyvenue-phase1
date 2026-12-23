import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listNotifications } from "../src/lib/notifications";
import { getVenueBySlug } from "../src/lib/queries";
import {
  CLOSED_DAY_MESSAGE,
  FULL_DAY_SLOTS,
  FULL_DAY_SLOT,
  createBookingGroup,
  createBookingRequest,
  dateWeekday,
  formatOpenWeekdays,
  isVenueClosedOn,
  isVenueOpenOn,
  parseOpenWeekdays,
  updateVenue,
  validateOpenWeekdays,
  validateBookingRequest,
  validateSlotBooking,
  type VenueDetailsDraft,
} from "../src/lib/rules";
import { createFixture } from "./support/fixture";

const DATE = "2030-05-14";

function everyDayExcept(day: number): number[] {
  return [0, 1, 2, 3, 4, 5, 6].filter((value) => value !== day);
}

function details(overrides: Partial<VenueDetailsDraft> = {}): VenueDetailsDraft {
  return {
    name: "Test Banquet",
    tagline: "A tidy test listing",
    description: "A description long enough to satisfy the listing rules for tests.",
    type: "Banquet hall",
    city: "Bengaluru",
    address: "12th Main, Indiranagar, Bengaluru 560038",
    capacity: 100,
    price: 42000,
    amenities: ["Free parking"],
    highlights: [],
    openWeekdays: [0, 1, 2, 3, 4, 5, 6],
    ...overrides,
  };
}

describe("recurring open days", () => {
  it("parses, formats and validates weekday lists", async () => {
    assert.deepEqual(parseOpenWeekdays("1,3,5"), [1, 3, 5]);
    assert.deepEqual(parseOpenWeekdays(""), [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(parseOpenWeekdays("9,2,x,2"), [2]);
    assert.equal(formatOpenWeekdays([5, 1, 3, 1]), "1,3,5");

    assert.deepEqual(validateOpenWeekdays(["1", "2", "5"]), { ok: true, value: [1, 2, 5] });
    assert.deepEqual(validateOpenWeekdays([0, 6]), { ok: true, value: [0, 6] });
    assert.equal(validateOpenWeekdays([]).ok, false);
    assert.equal(validateOpenWeekdays([7]).ok, false);
    assert.equal(validateOpenWeekdays(["Monday"]).ok, false);
  });

  it("opens every day by default and respects the saved weekdays", async () => {
    const fixture = await createFixture();
    try {
      const venue = await getVenueBySlug("test-banquet", fixture.db);
      assert.ok(venue);
      assert.deepEqual(venue.open_weekdays, [0, 1, 2, 3, 4, 5, 6]);
      assert.equal(await isVenueClosedOn(fixture.db, venue.id, DATE), false);

      const weekday = dateWeekday(DATE);
      assert.equal(isVenueOpenOn([weekday], DATE), true);
      assert.equal(isVenueOpenOn(everyDayExcept(weekday), DATE), false);

      const result = await updateVenue(
        fixture.db,
        venue.id,
        venue.owner_id,
        details({ openWeekdays: everyDayExcept(weekday) }),
      );
      assert.equal(result.ok, true);

      const updated = await getVenueBySlug("test-banquet", fixture.db);
      assert.ok(updated);
      assert.deepEqual(updated.open_weekdays, everyDayExcept(weekday));
      assert.equal(await isVenueClosedOn(fixture.db, venue.id, DATE), true);
    } finally {
      await fixture.close();
    }
  });

  it("rejects validation on a closed weekday with a clear message", async () => {
    const fixture = await createFixture();
    try {
      const venue = await getVenueBySlug("test-banquet", fixture.db);
      assert.ok(venue);
      const closedVenue = { ...venue, openWeekdays: everyDayExcept(dateWeekday(DATE)) };

      const slots = validateSlotBooking({ date: DATE, slots: ["morning"], guests: 10 }, closedVenue);
      assert.equal(slots.ok, false);
      assert.equal(slots.ok ? "" : slots.message, CLOSED_DAY_MESSAGE);

      const fullDay = validateSlotBooking(
        { date: DATE, slots: [FULL_DAY_SLOT], guests: 10 },
        closedVenue,
      );
      assert.equal(fullDay.ok, false);
      assert.equal(fullDay.ok ? "" : fullDay.message, CLOSED_DAY_MESSAGE);

      const single = validateBookingRequest(
        { date: DATE, slot: "morning", guests: 10 },
        closedVenue,
      );
      assert.equal(single.ok, false);
      assert.equal(single.ok ? "" : single.message, CLOSED_DAY_MESSAGE);

      // A venue without saved open days is open every day.
      assert.equal(
        validateSlotBooking({ date: DATE, slots: ["morning"], guests: 10 }, { ...venue, openWeekdays: undefined })
          .ok,
        true,
      );
    } finally {
      await fixture.close();
    }
  });

  it("rejects requests on closed weekdays and holds nothing", async () => {
    const fixture = await createFixture();
    try {
      const weekday = dateWeekday(DATE);
      await updateVenue(
        fixture.db,
        fixture.banquet,
        fixture.maya,
        details({ openWeekdays: everyDayExcept(weekday) }),
      );

      const group = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "evening"],
        guests: 20,
        price: 42000,
      });
      assert.equal(group.ok, false);
      assert.equal(group.ok ? "" : group.message, CLOSED_DAY_MESSAGE);

      const single = await createBookingRequest(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slot: "afternoon",
        guests: 12,
        total: 42000,
      });
      assert.equal(single.ok, false);
      assert.equal(single.ok ? "" : single.message, CLOSED_DAY_MESSAGE);

      const held = await fixture.db.prepare("SELECT COUNT(*) AS n FROM bookings").get() as { n: number };
      assert.equal(held.n, 0);
      assert.equal((await listNotifications(fixture.db, fixture.maya)).length, 0);

      // Opening the weekday again lets the request through.
      await updateVenue(fixture.db, fixture.banquet, fixture.maya, details());
      const reopened = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "evening"],
        guests: 20,
        price: 42000,
      });
      assert.equal(reopened.ok, true);
    } finally {
      await fixture.close();
    }
  });
});

describe("full-day holds", () => {
  it("expands full-day into one group with a row for every slot", async () => {
    const fixture = await createFixture();
    try {
      const venue = await getVenueBySlug("test-banquet", fixture.db);
      assert.ok(venue);

      const validation = validateSlotBooking(
        { date: DATE, slots: [FULL_DAY_SLOT, "morning"], guests: 20 },
        venue,
      );
      assert.equal(validation.ok, true);
      if (validation.ok) assert.deepEqual(validation.value.slots, FULL_DAY_SLOTS);

      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: [FULL_DAY_SLOT],
        guests: 20,
        price: 42000,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      assert.deepEqual(created.value.slots, ["morning", "afternoon", "evening"]);
      assert.equal(created.value.total, 126000);
      assert.equal(created.value.bookingIds.length, 3);

      const rows = await fixture.db
        .prepare("SELECT slot, group_id, total FROM bookings WHERE date = ? ORDER BY slot")
        .all(DATE) as { slot: string; group_id: string; total: number }[];
      assert.equal(rows.length, 3);
      assert.equal(new Set(rows.map((row) => row.group_id)).size, 1);
      assert.deepEqual(
        rows.map((row) => row.slot),
        ["afternoon", "evening", "morning"],
      );
      assert.ok(rows.every((row) => row.total === 42000));

      const notice = (await listNotifications(fixture.db, fixture.maya))[0];
      assert.match(notice?.body ?? "", /Morning \+ Afternoon \+ Evening/);
    } finally {
      await fixture.close();
    }
  });

  it("clashes with a single-slot booking and rolls the whole day back", async () => {
    const fixture = await createFixture();
    try {
      const single = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.arjun,
        date: "2030-05-15",
        slots: ["evening"],
        guests: 10,
        price: 42000,
      });
      assert.equal(single.ok, true);

      const fullDay = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: "2030-05-15",
        slots: [FULL_DAY_SLOT],
        guests: 20,
        price: 42000,
      });
      assert.equal(fullDay.ok, false);
      assert.match(fullDay.ok ? "" : fullDay.message, /just taken/);

      const rows = await fixture.db
        .prepare("SELECT slot, renter_id FROM bookings WHERE venue_id = ? AND date = ?")
        .all(fixture.banquet, "2030-05-15") as { slot: string; renter_id: number }[];
      assert.deepEqual(rows, [{ slot: "evening", renter_id: fixture.arjun }]);
      assert.equal((await listNotifications(fixture.db, fixture.maya)).length, 1);
    } finally {
      await fixture.close();
    }
  });

  it("blocks single-slot requests for a date already held as a full day", async () => {
    const fixture = await createFixture();
    try {
      const fullDay = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: "2030-05-16",
        slots: [FULL_DAY_SLOT],
        guests: 20,
        price: 42000,
      });
      assert.equal(fullDay.ok, true);

      for (const slot of FULL_DAY_SLOTS) {
        const clash = await createBookingGroup(fixture.db, {
          venueId: fixture.banquet,
          renterId: fixture.arjun,
          date: "2030-05-16",
          slots: [slot],
          guests: 10,
          price: 42000,
        });
        assert.equal(clash.ok, false, `slot=${slot} should clash with the full-day hold`);
        assert.match(clash.ok ? "" : clash.message, /just taken/);
      }
    } finally {
      await fixture.close();
    }
  });
});
