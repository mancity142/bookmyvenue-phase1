import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseVenueQuery, searchVenues } from "../src/lib/search";
import { createFixture } from "./support/fixture";

describe("venue query understanding", () => {
  it("parses city, guests, budget and occasion from plain English", () => {
    const intent = parseVenueQuery("Wedding hall in Bangalore for 300 guests under ₹5 lakhs");
    assert.equal(intent.city, "Bengaluru");
    assert.equal(intent.minCapacity, 300);
    assert.equal(intent.maxPrice, 500000);
    assert.ok(intent.occasions.includes("wedding"));
  });

  it("parses a named venue type, amenities and k-prices", () => {
    const intent = parseVenueQuery("Rooftop for 40 people under 20k with parking and wifi");
    assert.equal(intent.type, "Rooftop");
    assert.equal(intent.minCapacity, 40);
    assert.equal(intent.maxPrice, 20000);
    assert.deepEqual(intent.amenities.slice().sort(), ["Free parking", "Wi-Fi"]);
  });

  it("handles city aliases, keywords and missing details", () => {
    assert.equal(parseVenueQuery("banquet hall in Bombay").city, "Mumbai");
    const plain = parseVenueQuery("workshop");
    assert.equal(plain.city, null);
    assert.equal(plain.maxPrice, null);
    assert.ok(plain.occasions.includes("workshop"));
    assert.deepEqual(plain.keywords, []);
  });
});

describe("smart venue search", () => {
  it("filters by parsed guests, budget and city, then ranks by relevance", async () => {
    const fixture = await createFixture();
    try {
      const wedding = await searchVenues(
        { q: "wedding hall in Bangalore for 80 guests" },
        fixture.db,
      );
      assert.deepEqual(wedding.venues.map((venue) => venue.slug), ["test-banquet"]);
      assert.ok(wedding.venues[0].match_score > 0);

      const tooMany = await searchVenues({ q: "wedding hall for 300 guests" }, fixture.db);
      assert.equal(tooMany.venues.length, 0);

      const cheap = await searchVenues(
        { q: "banquet hall for 20 people under 20000" },
        fixture.db,
      );
      assert.deepEqual(cheap.venues.map((venue) => venue.slug), ["test-rooftop"]);
    } finally {
      await fixture.close();
    }
  });

  it("merges explicit filters with the query and hides pending venues", async () => {
    const fixture = await createFixture();
    try {
      const filtered = await searchVenues(
        { q: "party space", city: "Bengaluru", maxPrice: 30000 },
        fixture.db,
      );
      assert.deepEqual(filtered.venues.map((venue) => venue.slug), ["test-rooftop"]);

      const all = await searchVenues({ q: "banquet hall for 80 guests" }, fixture.db);
      assert.ok(!all.venues.some((venue) => venue.slug === "test-pending-hall"));
    } finally {
      await fixture.close();
    }
  });
});
