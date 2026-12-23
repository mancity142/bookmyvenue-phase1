import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listNotifications } from "../src/lib/notifications";
import { getBlockedDate, getVenueBlocks, getVenueBySlug } from "../src/lib/queries";
import {
  BLOCKED_DATE_MESSAGE,
  blockVenueDate,
  createBookingGroup,
  createBookingRequest,
  isDateBlocked,
  unblockVenueDate,
  updateVenue,
  validateVenueDetails,
  type VenueDetailsDraft,
} from "../src/lib/rules";
import { createFixture } from "./support/fixture";

const DATE = "2030-05-14";

function details(overrides: Partial<VenueDetailsDraft> = {}): VenueDetailsDraft {
  return {
    name: "The Amber Banquet",
    tagline: "A bigger and brighter hall",
    description: "A description long enough to satisfy the listing rules for tests.",
    type: "Banquet hall",
    city: "Mysuru",
    address: "12th Main, Indiranagar, Bengaluru 560038",
    capacity: 150,
    price: 45000,
    amenities: ["Free parking"],
    highlights: [],
    openWeekdays: [0, 1, 2, 3, 4, 5, 6],
    ...overrides,
  };
}

describe("calendar blocks", () => {
  it("lets the owning owner block a date and remove the block again", async () => {
    const fixture = await createFixture();
    try {
      const blocked = await blockVenueDate(fixture.db, fixture.banquet, fixture.maya, {
        date: DATE,
        reason: "  Private event  ",
      });
      assert.deepEqual(blocked, { ok: true, value: { date: DATE } });
      assert.equal(await isDateBlocked(fixture.db, fixture.banquet, DATE), true);
      assert.equal(await isDateBlocked(fixture.db, fixture.banquet, "2030-05-15"), false);

      const block = await getBlockedDate(fixture.banquet, DATE, fixture.db);
      assert.ok(block);
      assert.equal(block.reason, "Private event");

      // Blocking the same date again updates the reason and keeps one row.
      assert.equal(
        (await blockVenueDate(fixture.db, fixture.banquet, fixture.maya, { date: DATE, reason: "Maintenance" }))
          .ok,
        true,
      );
      assert.equal((await getBlockedDate(fixture.banquet, DATE, fixture.db))?.reason, "Maintenance");
      await blockVenueDate(fixture.db, fixture.banquet, fixture.maya, { date: "2030-06-01" });
      assert.equal((await getVenueBlocks(fixture.banquet, undefined, fixture.db)).length, 2);
      assert.deepEqual(
        (await getVenueBlocks(fixture.banquet, "2030-05-20", fixture.db)).map((row) => row.date),
        ["2030-06-01"],
      );

      // Another venue's calendar is untouched.
      assert.equal(await isDateBlocked(fixture.db, fixture.rooftop, DATE), false);
      assert.equal((await getVenueBlocks(fixture.rooftop, undefined, fixture.db)).length, 0);

      assert.deepEqual(await unblockVenueDate(fixture.db, fixture.banquet, fixture.maya, DATE), {
        ok: true,
        value: null,
      });
      assert.equal(await isDateBlocked(fixture.db, fixture.banquet, DATE), false);
      assert.equal(await getBlockedDate(fixture.banquet, DATE, fixture.db), null);

      const again = await unblockVenueDate(fixture.db, fixture.banquet, fixture.maya, DATE);
      assert.equal(again.ok, false);
      assert.match(again.ok ? "" : again.message, /not blocked/);
    } finally {
      await fixture.close();
    }
  });

  it("rejects bad dates and owners who do not own the venue", async () => {
    const fixture = await createFixture();
    try {
      const impossible = await blockVenueDate(fixture.db, fixture.banquet, fixture.maya, {
        date: "2030-02-31",
      });
      assert.equal(impossible.ok, false);
      assert.match(impossible.ok ? "" : impossible.message, /today or a future date/);

      const past = await blockVenueDate(
        fixture.db,
        fixture.banquet,
        fixture.maya,
        { date: "2030-04-30" },
        new Date("2030-05-01T00:00:00Z"),
      );
      assert.equal(past.ok, false);
      assert.equal(await isDateBlocked(fixture.db, fixture.banquet, "2030-04-30"), false);

      const other = await blockVenueDate(fixture.db, fixture.banquet, fixture.dev, { date: DATE });
      assert.equal(other.ok, false);
      assert.equal(other.ok ? "" : other.message, "That venue was not found.");
      assert.equal(await isDateBlocked(fixture.db, fixture.banquet, DATE), false);

      await blockVenueDate(fixture.db, fixture.banquet, fixture.maya, { date: DATE });
      const foreignUnblock = await unblockVenueDate(fixture.db, fixture.banquet, fixture.dev, DATE);
      assert.equal(foreignUnblock.ok, false);
      assert.equal(foreignUnblock.ok ? "" : foreignUnblock.message, "That venue was not found.");
      assert.equal(await isDateBlocked(fixture.db, fixture.banquet, DATE), true);

      const badUnblock = await unblockVenueDate(fixture.db, fixture.banquet, fixture.maya, "14-05-2030");
      assert.equal(badUnblock.ok, false);
    } finally {
      await fixture.close();
    }
  });
});

describe("bookings on blocked dates", () => {
  it("rejects a multi-slot request on a blocked date and holds nothing", async () => {
    const fixture = await createFixture();
    try {
      await blockVenueDate(fixture.db, fixture.banquet, fixture.maya, { date: DATE });

      const group = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "evening"],
        guests: 20,
        price: 42000,
      });
      assert.equal(group.ok, false);
      assert.equal(group.ok ? "" : group.message, BLOCKED_DATE_MESSAGE);

      const single = await createBookingRequest(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slot: "afternoon",
        guests: 12,
        total: 42000,
      });
      assert.equal(single.ok, false);
      assert.equal(single.ok ? "" : single.message, BLOCKED_DATE_MESSAGE);

      const held = await fixture.db.prepare("SELECT COUNT(*) AS n FROM bookings").get() as { n: number };
      assert.equal(held.n, 0);
      assert.equal((await listNotifications(fixture.db, fixture.maya)).length, 0);

      // Removing the block frees the date again.
      await unblockVenueDate(fixture.db, fixture.banquet, fixture.maya, DATE);
      const freed = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "evening"],
        guests: 20,
        price: 42000,
      });
      assert.equal(freed.ok, true);
      assert.equal((await listNotifications(fixture.db, fixture.maya)).length, 1);
    } finally {
      await fixture.close();
    }
  });

  it("blocks only the venue whose owner added the block", async () => {
    const fixture = await createFixture();
    try {
      await blockVenueDate(fixture.db, fixture.banquet, fixture.maya, { date: DATE });

      const elsewhere = await createBookingGroup(fixture.db, {
        venueId: fixture.rooftop,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning"],
        guests: 10,
        price: 18500,
      });
      assert.equal(elsewhere.ok, true);
    } finally {
      await fixture.close();
    }
  });
});

describe("editing a venue", () => {
  it("lets the owning owner update details and keeps the slug and status", async () => {
    const fixture = await createFixture();
    try {
      const venue = await getVenueBySlug("test-banquet", fixture.db);
      assert.ok(venue);

      const result = await updateVenue(fixture.db, venue.id, fixture.maya, {
        ...details({ amenities: ["Free parking", "Spa"], openWeekdays: [1, 2, 3, 4, 5] }),
        image: null,
        latitude: 12.3,
        longitude: 76.6,
      });
      assert.deepEqual(result, { ok: true, value: { slug: "test-banquet" } });

      const updated = await getVenueBySlug("test-banquet", fixture.db);
      assert.ok(updated);
      assert.equal(updated.id, venue.id);
      assert.equal(updated.name, "The Amber Banquet");
      assert.equal(updated.tagline, "A bigger and brighter hall");
      assert.equal(updated.price, 45000);
      assert.equal(updated.capacity, 150);
      assert.equal(updated.city, "Mysuru");
      assert.deepEqual(updated.open_weekdays, [1, 2, 3, 4, 5]);
      assert.equal(updated.latitude, 12.3);
      assert.equal(updated.longitude, 76.6);
      // Unknown amenities are dropped, like on create.
      assert.deepEqual(updated.amenities, ["Free parking"]);
      // No new photo keeps the current cover image.
      assert.equal(updated.image, "/venues/banquet-hall.jpg");
      // The listing stays approved.
      assert.equal(updated.status, "approved");

      const replaced = await updateVenue(fixture.db, venue.id, fixture.maya, {
        ...details(),
        image: "https://cdn.test/amber.jpg",
      });
      assert.equal(replaced.ok, true);
      assert.equal((await getVenueBySlug("test-banquet", fixture.db))?.image, "https://cdn.test/amber.jpg");
    } finally {
      await fixture.close();
    }
  });

  it("rejects invalid edits and owners who do not own the venue", async () => {
    const fixture = await createFixture();
    try {
      const capacity = await updateVenue(fixture.db, fixture.banquet, fixture.maya, {
        ...details(),
        capacity: 0,
      });
      assert.equal(capacity.ok, false);
      assert.match(capacity.ok ? "" : capacity.message, /Capacity must be/);

      const price = await updateVenue(fixture.db, fixture.banquet, fixture.maya, {
        ...details(),
        price: 100,
      });
      assert.equal(price.ok, false);
      assert.match(price.ok ? "" : price.message, /at least ₹500/);

      const notOwner = await updateVenue(fixture.db, fixture.banquet, fixture.dev, details());
      assert.equal(notOwner.ok, false);
      assert.equal(notOwner.ok ? "" : notOwner.message, "That venue was not found.");

      const unchanged = await getVenueBySlug("test-banquet", fixture.db);
      assert.equal(unchanged?.name, "Test Banquet");
      assert.equal(unchanged?.city, "Bengaluru");
    } finally {
      await fixture.close();
    }
  });

  it("saves the features inside the venue and cleans up the list", async () => {
    const fixture = await createFixture();
    try {
      const result = await updateVenue(fixture.db, fixture.banquet, fixture.maya, details({
        highlights: [
          "  Banquet chairs and tables for 100 ",
          "Fast   Wi-Fi",
          "fast wi-fi",
          "",
          "Power backup",
        ],
      }));
      assert.equal(result.ok, true);

      const updated = await getVenueBySlug("test-banquet", fixture.db);
      assert.deepEqual(updated?.highlights, [
        "Banquet chairs and tables for 100",
        "Fast Wi-Fi",
        "Power backup",
      ]);

      // A venue with no listed features reads back as an empty list.
      const rooftop = await getVenueBySlug("test-rooftop", fixture.db);
      assert.deepEqual(rooftop?.highlights, []);

      // Out-of-range entries and too many features are rejected and nothing is saved.
      const tooShort = validateVenueDetails(details({ highlights: ["x"] }));
      assert.equal(tooShort.ok, false);
      assert.match(tooShort.ok ? "" : tooShort.message, /2 to 80 characters/);
      const tooLong = validateVenueDetails(details({ highlights: ["x".repeat(81)] }));
      assert.equal(tooLong.ok, false);
      const tooMany = validateVenueDetails(
        details({ highlights: Array.from({ length: 13 }, (_, index) => `Feature ${index + 1}`) }),
      );
      assert.equal(tooMany.ok, false);
      assert.match(tooMany.ok ? "" : tooMany.message, /at most 12/);

      const stillSaved = await getVenueBySlug("test-banquet", fixture.db);
      assert.equal(stillSaved?.highlights.length, 3);
    } finally {
      await fixture.close();
    }
  });

  it("validates listing details the same way for create and edit", async () => {
    assert.equal(validateVenueDetails(details()).ok, true);

    const badType = validateVenueDetails(details({ type: "Castle" }));
    assert.equal(badType.ok, false);
    assert.match(badType.ok ? "" : badType.message, /venue type/);

    const shortDescription = validateVenueDetails(details({ description: "Too short" }));
    assert.equal(shortDescription.ok, false);

    const missingCity = validateVenueDetails(details({ city: "" }));
    assert.equal(missingCity.ok, false);
    assert.match(missingCity.ok ? "" : missingCity.message, /city/);
  });
});
