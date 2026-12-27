import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseVenueQuery, scoreVenue, searchVenues } from "../src/lib/search";
import { listVenues, type Venue } from "../src/lib/queries";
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

  it("does not read a guest count as a price", () => {
    const under = parseVenueQuery("rooftop under 300 guests");
    assert.equal(under.minCapacity, 300);
    assert.equal(under.maxPrice, null);

    const upto = parseVenueQuery("hall up to 150 people");
    assert.equal(upto.minCapacity, 150);
    assert.equal(upto.maxPrice, null);

    const unitGuests = parseVenueQuery("studio for 20k guests");
    assert.equal(unitGuests.maxPrice, null);

    const both = parseVenueQuery("banquet hall for 200 guests under 5 lakhs");
    assert.equal(both.minCapacity, 200);
    assert.equal(both.maxPrice, 500000);

    const plainBudget = parseVenueQuery("banquet hall, budget 20000");
    assert.equal(plainBudget.maxPrice, 20000);
  });
});

function venue(overrides: Partial<Venue> = {}): Venue {
  return {
    id: 1,
    owner_id: 1,
    owner_name: "Maya Kapoor",
    slug: "sample-venue",
    name: "Sample Venue",
    tagline: "A tidy test listing",
    description: "A description long enough to satisfy the listing rules for tests.",
    type: "Banquet hall",
    city: "Bengaluru",
    address: "12th Main, Indiranagar, Bengaluru 560038",
    capacity: 100,
    price: 42000,
    amenities: ["Free parking", "Air conditioning"],
    highlights: [],
    image: "/venues/banquet-hall.jpg",
    latitude: null,
    longitude: null,
    open_weekdays: [0, 1, 2, 3, 4, 5, 6],
    status: "approved",
    rating: null,
    review_count: 0,
    latest_review: null,
    latest_review_author: null,
    review_text: "",
    ...overrides,
  };
}

describe("venue relevance scoring", () => {
  it("uses rating and reviews only when the venue has reviews", () => {
    const intent = parseVenueQuery("wedding");
    const noReviews = venue();
    const ratingWithoutReviews = venue({ rating: 5, review_count: 0 });
    const withReviews = venue({ rating: 5, review_count: 4 });

    assert.equal(
      scoreVenue(ratingWithoutReviews, intent),
      scoreVenue(noReviews, intent),
    );
    assert.ok(scoreVenue(withReviews, intent) > scoreVenue(noReviews, intent));
  });

  it("boosts a venue type named in the sentence", () => {
    const intent = parseVenueQuery("rooftop");
    assert.equal(scoreVenue(venue({ type: "Rooftop" }), intent) > scoreVenue(venue(), intent), true);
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

  it("filters listings by a maximum guest count", async () => {
    const fixture = await createFixture();
    try {
      // Test Rooftop seats 40, Test Banquet seats 100, Test Pending Hall (80) is hidden.
      const small = await listVenues({ maxCapacity: 50 }, fixture.db);
      assert.deepEqual(small.map((venue) => venue.slug), ["test-rooftop"]);

      const middle = await listVenues({ capacity: 60, maxCapacity: 150 }, fixture.db);
      assert.deepEqual(middle.map((venue) => venue.slug), ["test-banquet"]);

      // Min and max can cross over: nothing seats 50 to 50 guests.
      const none = await listVenues({ capacity: 50, maxCapacity: 50 }, fixture.db);
      assert.deepEqual(none.map((venue) => venue.slug), []);

      // The explicit cap is a hard filter in plain-English search too.
      const smart = await searchVenues({ q: "party space", maxCapacity: 50 }, fixture.db);
      assert.deepEqual(smart.venues.map((venue) => venue.slug), ["test-rooftop"]);
    } finally {
      await fixture.close();
    }
  });

  it("returns the newest review excerpt and author with each venue", async () => {
    const fixture = await createFixture();
    try {
      const insert = fixture.db.prepare(
        "INSERT INTO reviews (venue_id, user_id, rating, comment) VALUES (?, ?, ?, ?)",
      );
      await insert.run(fixture.banquet, fixture.riya, 5, "Lovely hall and very helpful staff.");
      await insert.run(fixture.banquet, fixture.arjun, 4, "Great sound system and easy parking.");

      const venues = await listVenues({ city: "Bengaluru" }, fixture.db);
      const banquet = venues.find((venue) => venue.slug === "test-banquet");
      const rooftop = venues.find((venue) => venue.slug === "test-rooftop");
      assert.ok(banquet);
      assert.ok(rooftop);
      assert.equal(banquet.latest_review, "Great sound system and easy parking.");
      assert.equal(banquet.latest_review_author, "Arjun Mehta");
      assert.equal(banquet.review_count, 2);
      assert.equal(banquet.rating, 4.5);
      assert.equal(rooftop.latest_review, null);
      assert.equal(rooftop.latest_review_author, null);

      const searched = await searchVenues({ q: "banquet hall" }, fixture.db);
      const found = searched.venues.find((venue) => venue.slug === "test-banquet");
      assert.equal(found?.latest_review, "Great sound system and easy parking.");
      assert.equal(found?.latest_review_author, "Arjun Mehta");
    } finally {
      await fixture.close();
    }
  });

  it("treats a type named in the sentence as a boost, not a filter", async () => {
    const fixture = await createFixture();
    try {
      await fixture.db
        .prepare("UPDATE venues SET type = 'Rooftop' WHERE slug = 'test-rooftop'")
        .run();

      // The sentence says rooftop, but other matching venues stay in the results.
      const boosted = await searchVenues({ q: "rooftop for 40 people" }, fixture.db);
      assert.deepEqual(
        boosted.venues.map((venue) => venue.slug),
        ["test-rooftop", "test-banquet"],
      );
      assert.ok(boosted.venues[0].match_score > boosted.venues[1].match_score);

      // An explicit type filter from the form is still a hard filter.
      const picked = await searchVenues(
        { q: "rooftop for 40 people", type: "Banquet hall" },
        fixture.db,
      );
      assert.deepEqual(picked.venues.map((venue) => venue.slug), ["test-banquet"]);
    } finally {
      await fixture.close();
    }
  });
});
