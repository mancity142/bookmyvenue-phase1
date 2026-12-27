import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { listVenues, type Venue } from "../src/lib/queries";
import {
  highlightTokens,
  rankSimilarVenues,
  recommendedForGuest,
  similarVenues,
  venueSimilarity,
} from "../src/lib/recommend";
import { createFixture, type Fixture } from "./support/fixture";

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
    highlights: ["Chairs and round tables", "Wi-Fi at the desk", "Backup power"],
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

type TestVenue = {
  slug: string;
  name?: string;
  type?: string;
  city?: string;
  capacity?: number;
  price?: number;
  amenities?: string[];
  highlights?: string[];
  status?: string;
};

async function addVenue(fixture: Fixture, input: TestVenue): Promise<number> {
  const result = await fixture.db
    .prepare(
      `INSERT INTO venues (owner_id, slug, name, tagline, description, type, city, address,
                           capacity, price_per_slot, amenities, highlights, image, status)
       VALUES (?, ?, ?, 'A tidy test listing',
               'A description long enough to satisfy the listing rules for tests.',
               ?, ?, '12th Main, Indiranagar', ?, ?, ?, ?, '/venues/banquet-hall.jpg', ?)
       RETURNING id`,
    )
    .run(
      fixture.maya,
      input.slug,
      input.name ?? input.slug,
      input.type ?? "Banquet hall",
      input.city ?? "Bengaluru",
      input.capacity ?? 100,
      input.price ?? 42000,
      JSON.stringify(input.amenities ?? ["Free parking", "Air conditioning"]),
      JSON.stringify(input.highlights ?? []),
      input.status ?? "approved",
    );
  return Number(result.lastInsertRowid);
}

let bookingCounter = 0;

async function addBooking(
  fixture: Fixture,
  venueId: number,
  renterId: number,
  status: string,
): Promise<void> {
  bookingCounter += 1;
  const day = String(1 + (bookingCounter % 28)).padStart(2, "0");
  await fixture.db
    .prepare(
      `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status)
       VALUES (?, ?, ?, 'morning', 10, 42000, ?, ?)`,
    )
    .run(venueId, renterId, `2030-05-${day}`, randomUUID(), status);
}

describe("venue similarity", () => {
  it("scores an identical listing 1 and drops one signal at a time", () => {
    const base = venue();
    assert.equal(venueSimilarity(base, venue()), 1);
    assert.equal(venueSimilarity(base, venue({ city: "Mumbai" })), 0.75);
    assert.equal(venueSimilarity(base, venue({ type: "Rooftop" })), 0.8);
    assert.equal(venueSimilarity(base, venue({ price: 84000 })), 0.85);
    assert.equal(venueSimilarity(base, venue({ capacity: 200 })), 0.85);
    assert.equal(venueSimilarity(base, venue({ amenities: ["Outdoor seating"] })), 0.85);
    assert.equal(venueSimilarity(base, venue({ highlights: ["Outdoor marquee lawn"] })), 0.9);
  });

  it("scores the same way whichever listing is the anchor", () => {
    const a = venue();
    const b = venue({ city: "Mumbai", type: "Rooftop", price: 18500, capacity: 120 });
    assert.equal(venueSimilarity(a, b), venueSimilarity(b, a));
    assert.equal(venueSimilarity(a, b), venueSimilarity(a, b));
  });

  it("matches highlights by shared words, not exact lines", () => {
    const base = venue();
    const tokens = highlightTokens(base);
    assert.ok(tokens.has("chairs"));
    assert.ok(tokens.has("tables"));
    assert.ok(tokens.has("backup"));
    assert.ok(!tokens.has("and"));
    assert.ok(!tokens.has("the"));
    assert.equal(highlightTokens(venue({ highlights: ["Chairs for 500 guests"] })).has("500"), false);
    assert.equal(highlightTokens(venue({ highlights: ["Chairs for 500 guests"] })).has("guests"), false);

    const reworded = venue({
      highlights: ["Round tables for 300 guests", "Backup power for lights"],
    });
    const unrelated = venue({ highlights: ["Outdoor marquee lawn"] });
    assert.ok(venueSimilarity(base, reworded) > venueSimilarity(base, unrelated));
    assert.ok(venueSimilarity(base, reworded) > 0.9);
  });
});

describe("similar venues", () => {
  it("ranks the closest approved venues first and skips the venue itself", async () => {
    const fixture = await createFixture();
    try {
      await addVenue(fixture, { slug: "close-hall" });
      await addVenue(fixture, {
        slug: "far-studio",
        type: "Creative studio",
        city: "Pune",
        capacity: 20,
        price: 3000,
        amenities: ["Wi-Fi"],
        highlights: ["Standing desks"],
      });

      const anchor = venue({
        id: fixture.banquet,
        amenities: ["Free parking", "Air conditioning"],
        highlights: [],
      });

      const ranked = await similarVenues(anchor, 3, fixture.db);
      assert.deepEqual(ranked.map((item) => item.slug), ["close-hall", "test-rooftop"]);
      assert.equal(ranked[0].similarity, 0.9);
      assert.equal(ranked[1].similarity, 0.6);

      // Pending listings never show as recommendations.
      assert.ok(!ranked.some((item) => item.slug === "test-pending-hall"));

      // A limit caps the row and a pending venue has no "Guests also liked".
      assert.deepEqual(
        (await similarVenues(anchor, 1, fixture.db)).map((item) => item.slug),
        ["close-hall"],
      );
      const pending = venue({ id: fixture.pendingHall, status: "pending" });
      assert.deepEqual(await similarVenues(pending, 3, fixture.db), []);
    } finally {
      await fixture.close();
    }
  });

  it("gives the same order whatever order the candidates arrive in", () => {
    const anchor = venue({ id: 1 });
    const near = venue({ id: 2, slug: "near", name: "Near" });
    const far = venue({
      id: 3,
      slug: "far",
      name: "Far",
      city: "Mumbai",
      type: "Rooftop",
      price: 18500,
      capacity: 120,
      amenities: ["Outdoor seating"],
      highlights: ["Lounge sofas"],
    });

    const forward = rankSimilarVenues(anchor, [near, far]).map((item) => item.slug);
    const backward = rankSimilarVenues(anchor, [far, near]).map((item) => item.slug);
    assert.deepEqual(forward, ["near", "far"]);
    assert.deepEqual(backward, forward);
  });

  it("breaks ties by rating, then review count, then id", () => {
    const anchor = venue({ id: 1 });
    const older = venue({ id: 2, slug: "older", name: "Older" });
    const newer = venue({ id: 3, slug: "newer", name: "Newer" });

    assert.deepEqual(
      rankSimilarVenues(anchor, [newer, older]).map((item) => item.slug),
      ["older", "newer"],
    );

    const rated = venue({ id: 3, slug: "rated", rating: 4.5, review_count: 2 });
    assert.deepEqual(
      rankSimilarVenues(anchor, [older, rated]).map((item) => item.slug),
      ["rated", "older"],
    );

    // A rating with no reviews is not a signal, so the lower id keeps the place.
    const ratingOnly = venue({ id: 3, slug: "no-reviews", rating: 5, review_count: 0 });
    assert.deepEqual(
      rankSimilarVenues(anchor, [ratingOnly, older]).map((item) => item.slug),
      ["older", "no-reviews"],
    );
  });
});

describe("recommended for guests", () => {
  const studio = {
    type: "Creative studio",
    city: "Pune",
    capacity: 40,
    price: 6500,
    amenities: ["Wi-Fi", "Projector & screen"],
    highlights: ["Whiteboard wall for workshops", "Movable tables and 40 chairs"],
  };

  it("recommends venues similar to a guest's booking and leaves out the booked one", async () => {
    const fixture = await createFixture();
    try {
      const bookedId = await addVenue(fixture, { slug: "anchor-studio", ...studio });
      await addVenue(fixture, { slug: "best-match", ...studio });
      await addVenue(fixture, {
        slug: "same-city",
        city: "Pune",
        type: "Banquet hall",
        capacity: 200,
        price: 42000,
        amenities: ["Free parking"],
        highlights: ["Outdoor marquee lawn"],
      });
      await addVenue(fixture, {
        slug: "unrelated",
        city: "Hyderabad",
        type: "Outdoor lawn",
        capacity: 350,
        price: 36000,
        amenities: ["Stage & lighting"],
        highlights: ["Marquee drapes"],
      });

      assert.deepEqual(await recommendedForGuest(fixture.riya, 2, fixture.db), []);

      await addBooking(fixture, bookedId, fixture.riya, "confirmed");

      const picks = await recommendedForGuest(fixture.riya, 2, fixture.db);
      assert.deepEqual(picks.map((item) => item.slug), ["best-match", "same-city"]);
      assert.equal(picks[0].similarity, 1);
      assert.equal(picks[1].similarity, 0.25);
      assert.ok(!picks.some((item) => item.slug === "anchor-studio"));
      assert.ok(!picks.some((item) => item.slug === "unrelated"));
      assert.ok(!picks.some((item) => item.slug === "test-pending-hall"));

      // Deterministic: the same guest gets the same order and scores every time.
      const again = await recommendedForGuest(fixture.riya, 2, fixture.db);
      assert.deepEqual(
        again.map((item) => [item.slug, item.similarity]),
        picks.map((item) => [item.slug, item.similarity]),
      );
    } finally {
      await fixture.close();
    }
  });

  it("needs a standing request and keeps each guest's taste separate", async () => {
    const fixture = await createFixture();
    try {
      const bookedId = await addVenue(fixture, { slug: "anchor-studio", ...studio });
      await addVenue(fixture, { slug: "close-match", ...studio });

      // Cancelled, declined and expired requests express no standing interest.
      await addBooking(fixture, bookedId, fixture.riya, "cancelled");
      await addBooking(fixture, bookedId, fixture.riya, "declined");
      await addBooking(fixture, bookedId, fixture.riya, "expired");
      assert.deepEqual(await recommendedForGuest(fixture.riya, 3, fixture.db), []);

      await addBooking(fixture, bookedId, fixture.riya, "pending");
      const picks = await recommendedForGuest(fixture.riya, 3, fixture.db);
      assert.ok(picks.some((item) => item.slug === "close-match"));
      assert.ok(!picks.some((item) => item.slug === "anchor-studio"));

      // Another guest is not affected by Riya's booking.
      assert.deepEqual(await recommendedForGuest(fixture.arjun, 3, fixture.db), []);
    } finally {
      await fixture.close();
    }
  });

  it("averages similarity across every venue the guest asked for", async () => {
    const fixture = await createFixture();
    try {
      const studioId = await addVenue(fixture, {
        slug: "anchor-studio",
        type: "Creative studio",
        city: "Pune",
        capacity: 40,
        price: 6500,
        amenities: ["Wi-Fi", "Projector & screen"],
        highlights: ["Whiteboard wall"],
      });
      const hallId = await addVenue(fixture, {
        slug: "booking-hall",
        type: "Community hall",
        city: "Hyderabad",
        capacity: 250,
        price: 12000,
        amenities: ["Free parking", "Stage & lighting"],
        highlights: ["Stackable chairs"],
      });
      const candidateId = await addVenue(fixture, {
        slug: "candidate",
        type: "Creative studio",
        city: "Pune",
        capacity: 45,
        price: 7000,
        amenities: ["Wi-Fi", "Projector & screen"],
        highlights: ["Whiteboard wall"],
      });

      await addBooking(fixture, studioId, fixture.riya, "confirmed");
      await addBooking(fixture, hallId, fixture.riya, "pending");

      const picks = await recommendedForGuest(fixture.riya, 20, fixture.db);
      const candidate = picks.find((item) => item.slug === "candidate");
      assert.ok(candidate);
      assert.ok(!picks.some((item) => item.slug === "anchor-studio" || item.slug === "booking-hall"));

      const all = await listVenues({ limit: 200 }, fixture.db);
      const byId = new Map(all.map((item) => [item.id, item]));
      const studioVenue = byId.get(studioId);
      const hallVenue = byId.get(hallId);
      const candidateVenue = byId.get(candidateId);
      assert.ok(studioVenue && hallVenue && candidateVenue);
      const expected =
        Math.round(
          ((venueSimilarity(candidateVenue, studioVenue) +
            venueSimilarity(candidateVenue, hallVenue)) /
            2) *
            1000,
        ) / 1000;
      assert.equal(candidate.similarity, expected);

      // The list stays sorted by score, with higher-rated venues first on a tie.
      for (let index = 1; index < picks.length; index += 1) {
        assert.ok(picks[index - 1].similarity >= picks[index].similarity);
      }
    } finally {
      await fixture.close();
    }
  });
});
