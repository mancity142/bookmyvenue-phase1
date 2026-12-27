import test from "node:test";
import assert from "node:assert/strict";

test("demo data is off in production unless it is asked for", async () => {
  const { demoSeedEnabled } = await import("../src/lib/db");

  assert.equal(demoSeedEnabled({ NODE_ENV: "production" }), false);
  assert.equal(demoSeedEnabled({ NODE_ENV: "production", SEED_DEMO_DATA: "false" }), false);
  assert.equal(demoSeedEnabled({ NODE_ENV: "production", SEED_DEMO_DATA: "true" }), true);
  assert.equal(demoSeedEnabled({ NODE_ENV: "production", SEED_DEMO_DATA: "YES" }), true);
});

test("demo data stays on for local development and can be turned off", async () => {
  const { demoSeedEnabled } = await import("../src/lib/db");

  assert.equal(demoSeedEnabled({}), true);
  assert.equal(demoSeedEnabled({ NODE_ENV: "development" }), true);
  assert.equal(demoSeedEnabled({ NODE_ENV: "development", SEED_DEMO_DATA: "off" }), false);
});

test("demo data feeds similar venues and guest recommendations", async () => {
  const { openDb } = await import("../src/lib/db");
  const { getVenueBySlug } = await import("../src/lib/queries");
  const { recommendedForGuest, similarVenues } = await import("../src/lib/recommend");

  const demo = await openDb({ memory: true, seedDemo: true });
  try {
    const banquet = await getVenueBySlug("the-amber-banquet", demo);
    assert.ok(banquet);
    const similar = await similarVenues(banquet, 3, demo);
    assert.ok(similar.length > 0, "venue page shows guests also liked");
    assert.ok(similar.every((venue) => venue.status === "approved" && venue.id !== banquet.id));
    for (let index = 1; index < similar.length; index += 1) {
      assert.ok(similar[index - 1].similarity >= similar[index].similarity);
    }

    const renter = await demo
      .prepare("SELECT id FROM users WHERE email = 'renter@bookmyvenue.com'")
      .get<{ id: number }>();
    assert.ok(renter);
    const picks = await recommendedForGuest(Number(renter.id), 3, demo);
    assert.ok(picks.length > 0, "guest dashboard shows recommended venues");
    assert.ok(
      !picks.some((venue) => venue.slug === "skyline-rooftop" || venue.slug === "the-amber-banquet"),
      "venues the guest already booked are left out",
    );
  } finally {
    await demo.close();
  }
});

test("a database opens empty and only the demo flag fills it", async () => {
  const { openDb } = await import("../src/lib/db");
  const count = async (db: Awaited<ReturnType<typeof openDb>>, table: string) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get<{ n: number }>())?.n ?? 0;

  const real = await openDb({ memory: true, seedDemo: false });
  try {
    assert.equal(await count(real, "users"), 0);
    assert.equal(await count(real, "venues"), 0);
    assert.equal(await count(real, "bookings"), 0);
  } finally {
    await real.close();
  }

  const demo = await openDb({ memory: true, seedDemo: true });
  try {
    assert.ok((await count(demo, "users")) > 0);
    assert.ok((await count(demo, "venues")) > 0);
    assert.equal(await count(demo, "bookings"), 2);
    const notifications = await demo
      .prepare("SELECT COUNT(*) AS n FROM notifications")
      .get<{ n: number }>();
    assert.ok((notifications?.n ?? 0) > 0, "pending request queues an owner notification");
    const features = await demo
      .prepare("SELECT highlights FROM venues WHERE slug = 'the-amber-banquet'")
      .get<{ highlights: string }>();
    assert.ok(
      JSON.parse(features?.highlights ?? "[]").length > 0,
      "demo venues list the features inside the venue",
    );
  } finally {
    await demo.close();
  }
});
