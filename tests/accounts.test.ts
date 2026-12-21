import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emailTaken, safeNextPath, validateRegistration } from "../src/lib/rules";
import { hashPassword, verifyPassword } from "../src/lib/password";
import { createFixture } from "./support/fixture";

const VALID = { name: "Riya Nair", email: "riya.nair@example.com", password: "Password123!" };

describe("registration validation", () => {
  it("accepts a complete signup", async () => {
    assert.equal(validateRegistration(VALID).ok, true);
  });

  it("requires a real name", async () => {
    const result = validateRegistration({ ...VALID, name: "A" });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.message, "Enter your full name.");
  });

  it("requires a valid email address", async () => {
    for (const email of ["", "riya", "riya@", "riya@example", "riya @example.com"]) {
      const result = validateRegistration({ ...VALID, email });
      assert.equal(result.ok, false, `email=${JSON.stringify(email)} should be rejected`);
      if (!result.ok) assert.equal(result.message, "Enter a valid email address.");
    }
  });

  it("requires at least 8 characters of password", async () => {
    const result = validateRegistration({ ...VALID, password: "short" });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.message, "Password must be at least 8 characters.");
  });
});

describe("post-sign-in redirects", () => {
  it("only follows same-site relative paths", async () => {
    assert.equal(safeNextPath("/venues/the-amber-banquet", "/dashboard"), "/venues/the-amber-banquet");
    assert.equal(safeNextPath("/dashboard?booked=1", "/dashboard"), "/dashboard?booked=1");
  });

  it("falls back instead of leaving the site", async () => {
    for (const next of ["", null, undefined, "https://evil.example", "//evil.example", "/\\evil.example"]) {
      assert.equal(safeNextPath(next, "/dashboard"), "/dashboard", `next=${JSON.stringify(next)}`);
    }
  });
});

describe("duplicate accounts", () => {
  it("spots an existing email regardless of case or padding", async () => {
    const fixture = await createFixture();
    try {
      assert.equal(await emailTaken(fixture.db, "riya@test.local"), true);
      assert.equal(await emailTaken(fixture.db, "  RIYA@Test.Local "), true);
      assert.equal(await emailTaken(fixture.db, "nobody@test.local"), false);
    } finally {
      await fixture.close();
    }
  });

  it("relies on the unique index as the final guard", async () => {
    const fixture = await createFixture();
    try {
      const insert = await fixture.db.prepare(
        "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'renter')",
      );
      await assert.rejects(
        insert.run("Impostor", "RIYA@test.local", hashPassword("Password123!")),
        /duplicate key|UNIQUE constraint failed/,
      );
    } finally {
      await fixture.close();
    }
  });
});

describe("passwords", () => {
  it("verifies the stored scrypt hash and nothing else", async () => {
    const stored = hashPassword("Password123!");
    assert.equal(verifyPassword("Password123!", stored), true);
    assert.equal(verifyPassword("password123!", stored), false);
    assert.equal(verifyPassword("Password123!", "not-a-hash"), false);
  });
});
