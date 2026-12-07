import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listVenues, getVenueBySlug } from "../src/lib/queries";
import { canViewVenue } from "../src/lib/rules";
import { createFixture } from "./support/fixture";

describe("listing visibility", () => {
  it("lists only approved venues in search", () => {
    const fixture = createFixture();
    try {
      const venues = listVenues({}, fixture.db);
      const slugs = venues.map((venue) => venue.slug);
      assert.deepEqual(slugs.sort(), ["test-banquet", "test-rooftop"]);
      assert.ok(!slugs.includes("test-pending-hall"));
    } finally {
      fixture.close();
    }
  });

  it("hides a listing that was rejected", () => {
    const fixture = createFixture();
    try {
      fixture.db
        .prepare("UPDATE venues SET status = 'rejected' WHERE id = ?")
        .run(fixture.rooftop);
      const slugs = listVenues({}, fixture.db).map((venue) => venue.slug);
      assert.deepEqual(slugs, ["test-banquet"]);
    } finally {
      fixture.close();
    }
  });

  it("404s a pending listing for guests, other owners and signed-out visitors", () => {
    const fixture = createFixture();
    try {
      const pending = getVenueBySlug("test-pending-hall", fixture.db);
      assert.ok(pending);

      assert.equal(canViewVenue(pending, null), false);
      assert.equal(canViewVenue(pending, { id: fixture.riya, role: "renter" }), false);
      assert.equal(canViewVenue(pending, { id: fixture.maya, role: "owner" }), false);
    } finally {
      fixture.close();
    }
  });

  it("lets the owning venue and moderators preview a pending listing", () => {
    const fixture = createFixture();
    try {
      const pending = getVenueBySlug("test-pending-hall", fixture.db);
      assert.ok(pending);

      assert.equal(canViewVenue(pending, { id: fixture.dev, role: "owner" }), true);
      assert.equal(canViewVenue(pending, { id: fixture.admin, role: "admin" }), true);
    } finally {
      fixture.close();
    }
  });

  it("keeps approved listings public", () => {
    const fixture = createFixture();
    try {
      const approved = getVenueBySlug("test-banquet", fixture.db);
      assert.ok(approved);
      assert.equal(canViewVenue(approved, null), true);
    } finally {
      fixture.close();
    }
  });
});
