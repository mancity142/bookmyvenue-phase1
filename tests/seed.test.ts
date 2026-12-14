import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

test("a production database opens empty and only the demo flag fills it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bmv-seed-"));
  const file = path.join(dir, "bookmyvenue.db");

  const { openDb } = await import("../src/lib/db");
  const count = (db: ReturnType<typeof openDb>, table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

  const real = openDb({ seedDemo: false, path: file });
  assert.equal(count(real, "users"), 0);
  assert.equal(count(real, "venues"), 0);
  assert.equal(count(real, "bookings"), 0);
  real.close();

  const demo = openDb({ seedDemo: true, path: file });
  assert.ok(count(demo, "users") > 0);
  assert.ok(count(demo, "venues") > 0);
  demo.close();

  fs.rmSync(dir, { recursive: true, force: true });
});
