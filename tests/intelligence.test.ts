import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { planEvent } from "../src/lib/concierge";
import { draftListingFromNote } from "../src/lib/onboarding";
import { scorePhoto } from "../src/lib/photo-score";
import { demandNear, suggestPrice, venuePricingForecast } from "../src/lib/pricing";
import type { Venue } from "../src/lib/queries";
import { recommendedForGuest } from "../src/lib/recommend";
import { createBookingGroup } from "../src/lib/rules";
import { searchVenues } from "../src/lib/search";
import {
  cosineSimilarity,
  embedText,
  semanticScore,
  vibeScore,
  vibeTags,
} from "../src/lib/semantic";
import { reviewAspects } from "../src/lib/sentiment";
import {
  CONTACT_INFO_MESSAGE,
  assessBookingRisk,
  bookingRisk,
  duplicatesForVenue,
  findContactInfo,
  likelyDuplicates,
  noteContactProblem,
} from "../src/lib/trust";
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

async function addVenue(
  fixture: Fixture,
  input: {
    slug: string;
    name?: string;
    type?: string;
    city?: string;
    capacity?: number;
    price?: number;
    amenities?: string[];
    description?: string;
  },
): Promise<number> {
  const result = await fixture.db
    .prepare(
      `INSERT INTO venues (owner_id, slug, name, tagline, description, type, city, address,
                           capacity, price_per_slot, amenities, image, status)
       VALUES (?, ?, ?, 'A tidy test listing', ?, ?, ?, '12th Main, Indiranagar', ?, ?, ?, '/venues/banquet-hall.jpg', 'approved')
       RETURNING id`,
    )
    .run(
      fixture.maya,
      input.slug,
      input.name ?? input.slug,
      input.description ?? "A description long enough to satisfy the listing rules for tests.",
      input.type ?? "Banquet hall",
      input.city ?? "Bengaluru",
      input.capacity ?? 100,
      input.price ?? 42000,
      JSON.stringify(input.amenities ?? ["Free parking", "Air conditioning"]),
    );
  return Number(result.lastInsertRowid);
}

describe("semantic search and vibe matching", () => {
  const garden = venue({
    name: "Palm Grove Lawns",
    type: "Outdoor lawn",
    description: "Two acres of garden lawn with fairy lights and outdoor seating for weddings.",
    highlights: ["Fairy lights through the palms"],
    amenities: ["Outdoor seating", "Free parking"],
  });
  const studio = venue({
    name: "Studio Nine",
    type: "Creative studio",
    city: "Pune",
    description:
      "Daylight creative studio with a whiteboard, projector and fast Wi-Fi for workshops and photo shoots.",
    highlights: ["Whiteboard wall"],
    amenities: ["Wi-Fi", "Projector & screen"],
  });

  it("embeds text deterministically and scores related text higher", () => {
    assert.deepEqual(embedText("garden lawn wedding"), embedText("garden lawn wedding"));
    assert.ok(cosineSimilarity(embedText("garden lawn"), embedText("garden lawn")) > 0.999);
    assert.ok(
      semanticScore("garden wedding with parking", garden) >
        semanticScore("garden wedding with parking", studio),
    );
    assert.ok(
      semanticScore("workshop with projector and wifi", studio) >
        semanticScore("workshop with projector and wifi", garden),
    );
    assert.equal(semanticScore("", garden), 0);
  });

  it("matches words in guest reviews as well as listing text", () => {
    const base = venue({ name: "Plain Hall", description: "A plain indoor hall with chairs." });
    const reviewed = venue({
      ...base,
      review_text: "The garden lawn outside was beautiful for our outdoor wedding.",
    });
    assert.ok(semanticScore("outdoor garden wedding", reviewed) > semanticScore("outdoor garden wedding", base));
  });

  it("derives vibes from the listing and its reviews", () => {
    assert.ok(vibeScore(garden, "garden") >= 0.66);
    assert.ok(vibeTags(garden).some((tag) => tag.id === "garden"));
    assert.ok(vibeTags(studio).some((tag) => tag.id === "industrial"));
    assert.equal(
      vibeTags(
        venue({ type: "Boardroom", description: "Plain room.", highlights: [], amenities: [], review_text: "" }),
      ).length,
      0,
    );
  });

  it("filters listings by vibe and ranks by semantic match", async () => {
    const fixture = await createFixture();
    try {
      await fixture.db
        .prepare(
          "UPDATE venues SET type = 'Rooftop', tagline = 'Open-air rooftop terrace with a city skyline view', description = 'Open-air rooftop terrace in Bengaluru with a city skyline view and string lights for parties.' WHERE id = ?",
        )
        .run(fixture.rooftop);
      const rooftop = await searchVenues({ q: "", vibe: "rooftop" }, fixture.db);
      assert.ok(rooftop.venues.some((item) => item.slug === "test-rooftop"));
      assert.ok(!rooftop.venues.some((item) => item.slug === "test-banquet"));

      const insertReview = fixture.db.prepare(
        "INSERT INTO reviews (venue_id, user_id, rating, comment) VALUES (?, ?, ?, ?)",
      );
      await insertReview.run(fixture.banquet, fixture.riya, 5, "Lovely garden lawn for our outdoor wedding.");
      await insertReview.run(fixture.rooftop, fixture.arjun, 4, "Fast wifi and a projector for workshops.");
      const ranked = await searchVenues({ q: "outdoor garden wedding" }, fixture.db);
      assert.equal(ranked.venues[0].slug, "test-banquet");
    } finally {
      await fixture.close();
    }
  });
});

describe("dynamic pricing engine", () => {
  it("raises the rate for a busy Saturday with short notice and no demand", () => {
    const suggestion = suggestPrice(10000, "2027-03-06", {
      now: new Date("2027-03-01T00:00:00Z"),
      demand: 0,
    });
    assert.equal(suggestion.factor, 1.15);
    assert.equal(suggestion.suggestedPrice, 11500);
    assert.equal(suggestion.changePercent, 15);
    assert.ok(suggestion.reasons.includes("Saturday demand"));
    assert.ok(suggestion.reasons.some((reason) => reason.startsWith("Short notice")));
    assert.ok(suggestion.reasons.includes("Quiet week at this venue"));
  });

  it("caps a wedding-season auspicious date at +30% and a quiet monsoon Monday at -25%", () => {
    const high = suggestPrice(10000, "2027-12-10", {
      now: new Date("2027-12-01T00:00:00Z"),
      demand: 8,
    });
    assert.equal(high.factor, 1.3);
    assert.equal(high.suggestedPrice, 13000);
    assert.ok(high.reasons.includes("Auspicious wedding date"));
    assert.ok(high.reasons.includes("Capped at +30%"));

    const low = suggestPrice(10000, "2027-07-05", {
      now: new Date("2027-05-01T00:00:00Z"),
      demand: 0,
    });
    assert.equal(low.factor, 0.75);
    assert.equal(low.suggestedPrice, 7500);
    assert.ok(low.reasons.includes("Capped at -25%"));
  });

  it("rounds to ₹500, keeps the base price as a floor for low prices and is deterministic", () => {
    const first = suggestPrice(2600, "2027-12-10", {
      now: new Date("2027-12-09T00:00:00Z"),
      demand: 4,
    });
    const second = suggestPrice(2600, "2027-12-10", {
      now: new Date("2027-12-09T00:00:00Z"),
      demand: 4,
    });
    assert.deepEqual(first, second);
    assert.equal(first.suggestedPrice % 500, 0);
    assert.ok(first.suggestedPrice >= 500);
    assert.equal(suggestPrice(0, "2027-03-06").basePrice, 500);
  });

  it("builds a forecast from live demand near each open day", async () => {
    const fixture = await createFixture();
    try {
      const now = new Date("2027-03-01T00:00:00Z");
      await fixture.db
        .prepare(
          `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status)
           VALUES (?, ?, '2027-03-02', 'morning', 10, 42000, ?, 'confirmed')`,
        )
        .run(fixture.banquet, fixture.riya, randomUUID());

      assert.equal(await demandNear(fixture.db, fixture.banquet, "2027-03-02"), 1);
      assert.equal(await demandNear(fixture.db, fixture.banquet, "2027-03-20"), 0);

      const forecast = await venuePricingForecast(
        fixture.db,
        { id: fixture.banquet, price: 42000, open_weekdays: [0, 1, 2, 3, 4, 5, 6] },
        now,
        2,
      );
      assert.equal(forecast.length, 2);
      assert.equal(forecast[0].date, "2027-03-01");
      assert.equal(forecast[0].suggestedPrice % 500, 0);
      assert.ok(forecast[1].reasons.some((reason) => reason.startsWith("Some demand")));
    } finally {
      await fixture.close();
    }
  });
});

describe("automated listing onboarding", () => {
  it("drafts a listing from a rough owner note", () => {
    const draft = draftListingFromNote(
      "Sunrise Banquet\nBanquet hall in Bengaluru with AC, parking, stage, kitchen and power backup. Seats 250 guests. ₹18,000 per slot.",
    );
    assert.equal(draft.name, "Sunrise Banquet");
    assert.equal(draft.type, "Banquet hall");
    assert.equal(draft.city, "Bengaluru");
    assert.equal(draft.capacity, 250);
    assert.equal(draft.price, 18000);
    assert.ok(draft.amenities.includes("Free parking"));
    assert.ok(draft.amenities.includes("Air conditioning"));
    assert.ok(draft.amenities.includes("Stage & lighting"));
    assert.ok(draft.amenities.includes("Kitchen access"));
    assert.ok(draft.highlights.includes("Power backup"));
    assert.ok(draft.tagline.length >= 8 && draft.tagline.length <= 90);
    assert.ok(draft.description.length >= 40);
  });

  it("reads k-prices, lawn cues and valet from a one-line note", () => {
    const draft = draftListingFromNote(
      "Garden lawn in Chennai for 300 guests, outdoor seating, wifi, projector, valet, ₹30k per slot",
    );
    assert.equal(draft.type, "Outdoor lawn");
    assert.equal(draft.city, "Chennai");
    assert.equal(draft.capacity, 300);
    assert.equal(draft.price, 30000);
    assert.equal(draft.name, "Outdoor lawn in Chennai");
    assert.ok(draft.name.length <= 60);
    assert.ok(draft.amenities.includes("Outdoor seating"));
    assert.ok(draft.amenities.includes("Wi-Fi"));
    assert.ok(draft.amenities.includes("Projector & screen"));
    assert.ok(draft.amenities.includes("Free parking"));
    assert.ok(draft.highlights.includes("Valet parking"));
  });

  it("still produces usable defaults from an empty or very short note", () => {
    const empty = draftListingFromNote("");
    assert.equal(empty.type, "");
    assert.equal(empty.city, "");
    assert.equal(empty.capacity, null);
    assert.equal(empty.price, null);
    assert.ok(empty.name.length >= 3);
    assert.ok(empty.description.length >= 40);

    const short = draftListingFromNote("Hall in Pune, 100 guests");
    assert.equal(short.type, "");
    assert.equal(short.city, "Pune");
    assert.equal(short.capacity, 100);
    assert.ok(short.description.length >= 40);
    assert.ok(short.description.length <= 2000);
  });
});

describe("review sentiment and aspect extraction", () => {
  it("scores each aspect from its mentions", () => {
    const aspects = reviewAspects([
      { rating: 5, comment: "The catering food was excellent and the coffee was fresh." },
      { rating: 5, comment: "Staff were helpful and polite." },
      { rating: 2, comment: "The hall was dirty and the washroom was bad." },
      { rating: 4, comment: "Sound was good but parking was difficult." },
    ]);
    const byAspect = new Map(aspects.map((aspect) => [aspect.aspect, aspect]));
    assert.equal(byAspect.get("catering")?.score, 5);
    assert.equal(byAspect.get("staff")?.score, 5);
    assert.equal(byAspect.get("acoustics")?.score, 5);
    assert.equal(byAspect.get("cleanliness")?.score, 1);
    assert.equal(byAspect.get("parking")?.score, 1);
    for (const aspect of aspects) assert.equal(aspect.mentions, 1);
    assert.deepEqual(
      aspects.map((aspect) => aspect.label),
      ["Acoustics", "Catering", "Cleanliness", "Parking", "Staff"],
    );
  });

  it("handles negation, neutral mentions and empty reviews", () => {
    const negative = reviewAspects([{ comment: "The sound was not good." }]);
    assert.equal(negative[0].aspect, "acoustics");
    assert.equal(negative[0].score, 1);

    const neutral = reviewAspects([{ comment: "Parking available at the gate." }]);
    assert.equal(neutral[0].aspect, "parking");
    assert.equal(neutral[0].score, 3);

    assert.deepEqual(reviewAspects([]), []);
    assert.deepEqual(reviewAspects([{ comment: "   " }]), []);
  });
});

describe("trust and safety", () => {
  it("finds phone numbers, emails and links but not prices or dates", () => {
    const found = findContactInfo(
      "Call 98765 43210 or +91-9876543210, mail riya@example.com, see www.example.com/venue",
    );
    assert.ok(found.some((match) => match.type === "phone"));
    assert.ok(found.some((match) => match.type === "email" && match.value === "riya@example.com"));
    assert.ok(found.some((match) => match.type === "link"));
    assert.deepEqual(findContactInfo("₹42,000 for 200 guests on 2027-05-14. Evening slot please."), []);
    assert.equal(noteContactProblem(""), null);
    assert.equal(noteContactProblem("Reach me at 9876543210"), CONTACT_INFO_MESSAGE);
  });

  it("refuses a booking note that carries contact details", async () => {
    const fixture = await createFixture();
    try {
      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: "2030-05-14",
        slots: ["morning"],
        guests: 10,
        price: 42000,
        note: "Call me on 9876543210 to discuss",
      });
      assert.equal(created.ok, false);
      if (!created.ok) assert.equal(created.message, CONTACT_INFO_MESSAGE);
      const count = await fixture.db
        .prepare("SELECT COUNT(*) AS n FROM bookings")
        .get<{ n: number }>();
      assert.equal(Number(count?.n ?? 0), 0);
    } finally {
      await fixture.close();
    }
  });

  it("scores cancellation risk from lead time, history, deposit and value", () => {
    const risky = bookingRisk({
      createdAt: "2027-01-01 00:00:00",
      date: "2027-03-04",
      total: 150000,
      status: "confirmed",
      paymentStatus: "unpaid",
      now: new Date("2027-03-02T00:00:00Z"),
      guest: { priorLive: 0, priorCancelled: 0, priorExpired: 0, accountAgeDays: 2 },
    });
    assert.equal(risky.score, 75);
    assert.equal(risky.band, "high");
    assert.ok(risky.reasons.includes("Event is within 3 days"));
    assert.ok(risky.reasons.includes("Deposit not collected yet"));
    assert.ok(risky.reasons.includes("High-value booking"));

    const reliable = bookingRisk({
      createdAt: "2027-02-20 00:00:00",
      date: "2027-03-10",
      total: 42000,
      status: "confirmed",
      paymentStatus: "paid",
      now: new Date("2027-03-02T00:00:00Z"),
      guest: { priorLive: 3, priorCancelled: 0, priorExpired: 0, accountAgeDays: 400 },
    });
    assert.equal(reliable.score, 0);
    assert.equal(reliable.band, "low");
    assert.ok(reliable.reasons.includes("Deposit paid"));

    const medium = bookingRisk({
      createdAt: "2027-02-20 00:00:00",
      date: "2027-03-10",
      total: 120000,
      status: "pending",
      paymentStatus: "unpaid",
      now: new Date("2027-03-02T00:00:00Z"),
      guest: { priorLive: 0, priorCancelled: 1, priorExpired: 0, accountAgeDays: 20 },
    });
    assert.equal(medium.score, 30);
    assert.equal(medium.band, "medium");
    assert.ok(medium.reasons.some((reason) => reason.includes("cancelled")));
  });

  it("assesses risk for a real booking with the guest's history", async () => {
    const fixture = await createFixture();
    try {
      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: "2030-05-14",
        slots: ["morning"],
        guests: 10,
        price: 42000,
        note: "Birthday dinner",
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      const row = await fixture.db
        .prepare("SELECT created_at FROM bookings WHERE id = ?")
        .get<{ created_at: string }>(created.value.bookingIds[0]);
      assert.ok(row);
      const risk = await assessBookingRisk(fixture.db, {
        groupId: created.value.groupId,
        renterId: fixture.riya,
        createdAt: row.created_at,
        date: "2030-05-14",
        total: 42000,
        status: "pending",
        paymentStatus: "unpaid",
      });
      assert.equal(risk.band, "medium");
      assert.ok(risk.reasons.includes("No booking history on this account"));
      assert.ok(risk.reasons.some((reason) => reason.includes("days ahead")));
    } finally {
      await fixture.close();
    }
  });

  it("flags duplicate names, near names in one city and near-identical descriptions", () => {
    const target = {
      id: 10,
      name: "Palm Grove Lawns",
      city: "Chennai",
      description: "Two acres of lawn with a marquee, fairy lights and space for 350 guests.",
    };
    const matches = likelyDuplicates(target, [
      { id: 11, name: "Palm Grove Lawns", city: "Mumbai", description: "Fast Wi-Fi loft for hackathons.", status: "approved" },
      { id: 12, name: "The Palm Grove Lawns", city: "Chennai", description: "A rooftop bar with city views.", status: "pending" },
      { id: 13, name: "Sunrise Community Hall", city: "Hyderabad", description: target.description, status: "approved" },
      { id: 14, name: "Studio Nine", city: "Pune", description: "A daylight creative studio for workshops with a whiteboard.", status: "approved" },
    ]);
    const byId = new Map(matches.map((match) => [match.id, match]));
    assert.equal(byId.get(11)?.reason, "Same name");
    assert.equal(byId.get(12)?.reason, "Nearly the same name in the same city");
    assert.equal(byId.get(13)?.reason, "Very similar description");
    assert.equal(byId.has(14), false);
    assert.equal(byId.has(10), false);
    assert.equal(likelyDuplicates(target, [target]).length, 0);
  });

  it("finds duplicate listings from the database", async () => {
    const fixture = await createFixture();
    try {
      const duplicates = await duplicatesForVenue(fixture.db, {
        id: 999,
        name: "Test Banquet",
        city: "Bengaluru",
        description: "A description long enough to satisfy the listing rules for tests.",
      });
      assert.ok(duplicates.some((match) => match.id === fixture.banquet && match.reason === "Same name"));
    } finally {
      await fixture.close();
    }
  });
});

describe("cover photo scoring", () => {
  function uniform(width: number, height: number, value: number): Float32Array {
    return new Float32Array(width * height).fill(value);
  }
  function checker(width: number, height: number): Float32Array {
    const pixels = new Float32Array(width * height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        pixels[y * width + x] = (x + y) % 2 === 0 ? 0 : 255;
      }
    }
    return pixels;
  }

  it("gives a flat, small photo a low score with advice", () => {
    const result = scorePhoto({ width: 100, height: 80, pixels: uniform(100, 80, 128) });
    assert.ok(result.score < 40);
    assert.equal(result.breakdown.sharpness, 0);
    assert.equal(result.breakdown.contrast, 0);
    assert.ok(result.advice.some((line) => line.includes("larger photo")));
    assert.ok(result.advice.some((line) => line.includes("sharp")));
  });

  it("rewards a sharp, high-contrast, high-resolution photo and is deterministic", () => {
    const small = scorePhoto({ width: 100, height: 80, pixels: checker(100, 80) });
    const large = scorePhoto({ width: 1500, height: 1000, pixels: checker(100, 80), sampleWidth: 100, sampleHeight: 80 });
    assert.equal(small.breakdown.sharpness, 100);
    assert.equal(small.breakdown.contrast, 100);
    assert.equal(small.breakdown.resolution, 1);
    assert.equal(large.breakdown.resolution, 100);
    assert.ok(large.score > small.score);
    assert.deepEqual(
      scorePhoto({ width: 100, height: 80, pixels: checker(100, 80) }),
      small,
    );
  });
});

describe("event assistant", () => {
  it("asks for missing details before shortlisting", async () => {
    const fixture = await createFixture();
    try {
      const vague = await planEvent({ message: "wedding" }, fixture.db);
      assert.equal(vague.picks.length, 0);
      assert.ok(vague.questions.includes("How many guests are you planning for?"));
      assert.ok(vague.questions.some((question) => question.includes("Which city")));
      assert.ok(vague.message.includes("Tell me a little more"));
    } finally {
      await fixture.close();
    }
  });

  it("shortlists venues by relevance and applies the budget", async () => {
    const fixture = await createFixture();
    try {
      const picks = await planEvent({ message: "birthday party", guests: 30 }, fixture.db);
      assert.equal(picks.picks.length, 2);
      assert.equal(picks.picks[0].slug, "test-rooftop");
      assert.ok(picks.picks[0].reasons.includes("In Bengaluru"));
      assert.ok(picks.picks[0].reasons.some((reason) => reason.startsWith("₹")));

      const budget = await planEvent(
        { message: "birthday party", guests: 30, budget: 20000 },
        fixture.db,
      );
      assert.deepEqual(budget.picks.map((pick) => pick.slug), ["test-rooftop"]);
      assert.equal(budget.understood.includes("up to ₹20,000 per slot"), true);
    } finally {
      await fixture.close();
    }
  });

  it("checks live availability for the date and notes free slots", async () => {
    const fixture = await createFixture();
    try {
      const date = "2030-05-14";
      await fixture.db
        .prepare("INSERT INTO venue_blocks (venue_id, date, reason) VALUES (?, ?, 'Private event')")
        .run(fixture.banquet, date);
      await fixture.db
        .prepare(
          `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status)
           VALUES (?, ?, ?, 'evening', 30, 18500, ?, 'confirmed')`,
        )
        .run(fixture.rooftop, fixture.arjun, date, randomUUID());

      const plan = await planEvent(
        { message: "birthday party", guests: 30, date },
        fixture.db,
        new Date("2027-03-01T00:00:00Z"),
      );
      assert.equal(plan.date, date);
      assert.deepEqual(plan.picks.map((pick) => pick.slug), ["test-rooftop"]);
      assert.deepEqual(plan.picks[0].open_slots, ["morning", "afternoon"]);
      assert.ok(plan.message.includes(date));
      assert.ok(plan.message.includes("Morning, Afternoon open"));
    } finally {
      await fixture.close();
    }
  });

  it("asks for a valid date instead of checking a past or malformed one", async () => {
    const fixture = await createFixture();
    try {
      const past = await planEvent(
        { message: "birthday party", guests: 30, date: "2020-01-01" },
        fixture.db,
        new Date("2027-03-01T00:00:00Z"),
      );
      assert.equal(past.date, null);
      assert.ok(past.questions.some((question) => question.includes("today or a future date")));
      assert.ok(past.picks.length > 0);
    } finally {
      await fixture.close();
    }
  });
});

describe("collaborative guest recommendations", () => {
  let counter = 0;
  async function book(fixture: Fixture, venueId: number, renterId: number, status: string) {
    counter += 1;
    const day = String(1 + (counter % 28)).padStart(2, "0");
    await fixture.db
      .prepare(
        `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status)
         VALUES (?, ?, ?, 'morning', 10, 42000, ?, ?)`,
      )
      .run(venueId, renterId, `2031-06-${day}`, randomUUID(), status);
  }

  it("adds a small boost when a guest with the same taste booked the venue", async () => {
    const fixture = await createFixture();
    try {
      await book(fixture, fixture.banquet, fixture.riya, "confirmed");
      const before = await recommendedForGuest(fixture.riya, 5, fixture.db);
      const rooftopBefore = before.find((item) => item.slug === "test-rooftop");
      assert.ok(rooftopBefore);
      assert.equal(rooftopBefore.similarity, 0.6);

      // Arjun shares the banquet but booked the rooftop twice more, so his
      // taste overlaps Riya's and the rooftop gets a collaborative lift.
      await book(fixture, fixture.banquet, fixture.arjun, "confirmed");
      await book(fixture, fixture.rooftop, fixture.arjun, "confirmed");
      await book(fixture, fixture.rooftop, fixture.arjun, "confirmed");

      const after = await recommendedForGuest(fixture.riya, 5, fixture.db);
      const rooftopAfter = after.find((item) => item.slug === "test-rooftop");
      assert.ok(rooftopAfter);
      assert.ok(rooftopAfter.similarity > rooftopBefore.similarity);
      assert.equal(rooftopAfter.similarity, 0.617);
      assert.ok(!after.some((item) => item.slug === "test-banquet"));
    } finally {
      await fixture.close();
    }
  });
});
