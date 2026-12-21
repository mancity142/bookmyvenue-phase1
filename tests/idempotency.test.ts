import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  isValidIdempotencyKey,
  releaseIdempotencyKey,
  requestHash,
  stableStringify,
} from "../src/lib/idempotency";
import { createFixture } from "./support/fixture";

const ENDPOINT = "/api/bookings";
const KEY = "3f0c1d2e-4b5a-4c6d-8e9f-10a1b2c3d4e5";

describe("idempotency keys", () => {
  it("accepts opaque keys of a sane shape and length", async () => {
    assert.equal(isValidIdempotencyKey(KEY), true);
    assert.equal(isValidIdempotencyKey("order_2026-05-14:abc"), true);
    assert.equal(isValidIdempotencyKey("short"), false);
    assert.equal(isValidIdempotencyKey("has spaces in it"), false);
    assert.equal(isValidIdempotencyKey("x".repeat(129)), false);
    assert.equal(isValidIdempotencyKey(null), false);
  });
});

describe("request hashing", () => {
  it("ignores object key order but not values", async () => {
    const a = { date: "2030-05-14", slots: ["morning", "evening"], guests: 10 };
    const b = { guests: 10, slots: ["morning", "evening"], date: "2030-05-14" };
    assert.equal(requestHash(a), requestHash(b));
    assert.notEqual(requestHash(a), requestHash({ ...a, guests: 11 }));
    assert.equal(stableStringify({ b: 2, a: 1 }), '{"a":1,"b":2}');
  });
});

describe("claiming a key", () => {
  it("claims once, replays a finished response and reopens on release", async () => {
    const fixture = await createFixture();
    try {
      const base = {
        key: KEY,
        userId: fixture.riya,
        endpoint: ENDPOINT,
        hash: requestHash({ date: "2030-05-14", slots: ["morning"] }),
      };

      assert.deepEqual(await claimIdempotencyKey(fixture.db, base), { state: "claimed" });
      assert.equal((await claimIdempotencyKey(fixture.db, base)).state, "in_progress");

      await completeIdempotencyKey(fixture.db, {
        key: KEY,
        userId: fixture.riya,
        statusCode: 201,
        body: '{"groupId":"g1"}',
      });

      assert.deepEqual(await claimIdempotencyKey(fixture.db, base), {
        state: "replay",
        statusCode: 201,
        body: '{"groupId":"g1"}',
      });

      await releaseIdempotencyKey(fixture.db, { key: "another-key-123", userId: fixture.riya });
      assert.equal((await claimIdempotencyKey(fixture.db, base)).state, "replay");
    } finally {
      await fixture.close();
    }
  });

  it("rejects the same key with a different body or endpoint", async () => {
    const fixture = await createFixture();
    try {
      const base = {
        key: KEY,
        userId: fixture.riya,
        endpoint: ENDPOINT,
        hash: requestHash({ date: "2030-05-14", slots: ["morning"] }),
      };
      assert.equal((await claimIdempotencyKey(fixture.db, base)).state, "claimed");

      const changedBody = await claimIdempotencyKey(fixture.db, {
        ...base,
        hash: requestHash({ date: "2030-05-15", slots: ["morning"] }),
      });
      assert.equal(changedBody.state, "conflict");

      const changedEndpoint = await claimIdempotencyKey(fixture.db, { ...base, endpoint: "/api/venues" });
      assert.equal(changedEndpoint.state, "conflict");
    } finally {
      await fixture.close();
    }
  });

  it("lets a failed attempt retry with the same key", async () => {
    const fixture = await createFixture();
    try {
      const base = {
        key: "retry-me-0001",
        userId: fixture.riya,
        endpoint: ENDPOINT,
        hash: requestHash({ slots: ["evening"] }),
      };
      assert.equal((await claimIdempotencyKey(fixture.db, base)).state, "claimed");
      await releaseIdempotencyKey(fixture.db, { key: base.key, userId: fixture.riya });
      assert.equal((await claimIdempotencyKey(fixture.db, base)).state, "claimed");
    } finally {
      await fixture.close();
    }
  });

  it("scopes keys to the user", async () => {
    const fixture = await createFixture();
    try {
      const base = {
        key: KEY,
        endpoint: ENDPOINT,
        hash: requestHash({ slots: ["evening"] }),
      };
      assert.equal((await claimIdempotencyKey(fixture.db, { ...base, userId: fixture.riya })).state, "claimed");
      assert.equal((await claimIdempotencyKey(fixture.db, { ...base, userId: fixture.arjun })).state, "claimed");
    } finally {
      await fixture.close();
    }
  });
});
