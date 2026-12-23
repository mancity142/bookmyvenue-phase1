import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb } from "../src/lib/db";
import {
  findValidVerification,
  issueVerificationEmail,
  requestEmailVerification,
  verifyEmailWithToken,
  VERIFY_TOKEN_MINUTES,
} from "../src/lib/email-verification";
import { signInWithGoogle } from "../src/lib/google";
import {
  checkThrottle,
  resetEmailKey,
  RESET_EMAIL_RULE,
  verifyEmailKey,
  VERIFY_EMAIL_RULE,
} from "../src/lib/login-throttle";
import { listNotifications, pendingNotifications, unreadNotificationCount } from "../src/lib/notifications";
import { hashPassword, verifyPassword } from "../src/lib/password";
import { hashAccountToken } from "../src/lib/tokens";
import { createFixture, type Fixture } from "./support/fixture";

const T0 = new Date("2030-01-01T10:00:00Z");
const minutesLater = (date: Date, minutes: number) => new Date(date.getTime() + minutes * 60_000);

async function addUnverifiedUser(
  db: Fixture["db"],
  options: { email: string; name?: string; role?: string; password?: string },
): Promise<number> {
  const result = await db
    .prepare("INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?) RETURNING id")
    .run(
      options.name ?? "New Guest",
      options.email,
      hashPassword(options.password ?? "Password123!"),
      options.role ?? "renter",
    );
  return result.lastInsertRowid;
}

async function latestVerification(fixture: Fixture) {
  const rows = await pendingNotifications(fixture.db);
  const notice = rows.filter((row) => row.kind === "account.email_verification").at(-1);
  assert.ok(notice, "a verification notification is queued");
  const url = new URL(notice.action_url);
  assert.equal(url.pathname, "/verify-email");
  return { notice, token: url.searchParams.get("token") ?? "" };
}

describe("email verification at sign-up", () => {
  it("queues a hashed, time-limited link outside the inbox and verifies once", async () => {
    const fixture = await createFixture();
    try {
      const userId = await addUnverifiedUser(fixture.db, { email: "new.member@example.com" });
      const before = await fixture.db
        .prepare("SELECT email_verified_at FROM users WHERE id = ?")
        .get<{ email_verified_at: string | null }>(userId);
      assert.equal(before?.email_verified_at, null);

      const queued = await requestEmailVerification(fixture.db, {
        email: "NEW.Member@example.com",
        baseUrl: "http://127.0.0.1:3000/",
        ip: "203.0.113.20",
        now: T0,
      });
      assert.deepEqual(queued, { ok: true, queued: true });

      const { notice, token } = await latestVerification(fixture);
      assert.equal(notice.recipient_email, "new.member@example.com");
      assert.match(notice.action_url, /^http:\/\/127\.0\.0\.1:3000\/verify-email\?token=/);
      assert.match(notice.subject, /Verify your email/);
      assert.match(notice.body, /24 hours/);
      assert.ok(token.length >= 40);

      // Only the hash is stored, and the link is not shown in the in-app inbox.
      const stored = await fixture.db
        .prepare("SELECT token_hash FROM email_verifications WHERE user_id = ?")
        .get<{ token_hash: string }>(userId);
      assert.equal(stored?.token_hash, hashAccountToken(token));
      assert.notEqual(stored?.token_hash, token);
      assert.equal((await listNotifications(fixture.db, userId)).length, 0);
      assert.equal(await unreadNotificationCount(fixture.db, userId), 0);

      assert.ok(await findValidVerification(fixture.db, token, T0));
      assert.ok(await findValidVerification(fixture.db, token, minutesLater(T0, VERIFY_TOKEN_MINUTES - 1)));
      assert.equal(await findValidVerification(fixture.db, token, minutesLater(T0, VERIFY_TOKEN_MINUTES + 1)), null);

      // A second request invalidates the earlier link.
      const second = await requestEmailVerification(fixture.db, {
        email: "new.member@example.com",
        baseUrl: "http://127.0.0.1:3000",
        now: minutesLater(T0, 1),
      });
      assert.deepEqual(second, { ok: true, queued: true });
      const { token: newer } = await latestVerification(fixture);
      assert.notEqual(newer, token);
      assert.equal(await findValidVerification(fixture.db, token, minutesLater(T0, 2)), null);

      const verified = await verifyEmailWithToken(fixture.db, newer, minutesLater(T0, 2));
      assert.deepEqual(verified, { ok: true, value: { email: "new.member@example.com" } });
      const after = await fixture.db
        .prepare("SELECT email_verified_at FROM users WHERE id = ?")
        .get<{ email_verified_at: string | null }>(userId);
      assert.ok(after?.email_verified_at);

      // The same link cannot be used twice.
      const replay = await verifyEmailWithToken(fixture.db, newer, minutesLater(T0, 3));
      assert.equal(replay.ok, false);
      if (!replay.ok) assert.match(replay.message, /invalid or has expired/);

      // Once verified, a resend does nothing and stays quiet.
      const countBefore = (await pendingNotifications(fixture.db)).length;
      const resend = await requestEmailVerification(fixture.db, {
        email: "new.member@example.com",
        baseUrl: "http://127.0.0.1:3000",
        ip: "203.0.113.21",
        now: minutesLater(T0, 4),
      });
      assert.deepEqual(resend, { ok: true, queued: false });
      assert.equal((await pendingNotifications(fixture.db)).length, countBefore);
    } finally {
      await fixture.close();
    }
  });

  it("rejects unknown and expired tokens, and is quiet about unknown emails", async () => {
    const fixture = await createFixture();
    try {
      assert.deepEqual(
        await requestEmailVerification(fixture.db, {
          email: "nobody@example.com",
          baseUrl: "http://127.0.0.1:3000",
          now: T0,
        }),
        { ok: true, queued: false },
      );
      assert.equal((await pendingNotifications(fixture.db)).length, 0);

      const userId = await addUnverifiedUser(fixture.db, { email: "late@example.com" });
      await issueVerificationEmail(
        fixture.db,
        { id: userId, name: "Late Guest", email: "late@example.com" },
        "http://127.0.0.1:3000",
        T0,
      );
      const { token } = await latestVerification(fixture);

      const expired = await verifyEmailWithToken(
        fixture.db,
        token,
        minutesLater(T0, VERIFY_TOKEN_MINUTES + 1),
      );
      assert.equal(expired.ok, false);
      if (!expired.ok) assert.match(expired.message, /invalid or has expired/);

      const unknown = await verifyEmailWithToken(fixture.db, "not-a-token", T0);
      assert.equal(unknown.ok, false);
      assert.equal(await findValidVerification(fixture.db, "", T0), null);

      const row = await fixture.db
        .prepare("SELECT email_verified_at FROM users WHERE id = ?")
        .get<{ email_verified_at: string | null }>(userId);
      assert.equal(row?.email_verified_at, null);
    } finally {
      await fixture.close();
    }
  });

  it("limits verification link requests per email without touching reset limits", async () => {
    const fixture = await createFixture();
    try {
      const email = "bounded@example.com";
      await addUnverifiedUser(fixture.db, { email });

      for (let i = 0; i < VERIFY_EMAIL_RULE.limit; i++) {
        const result = await requestEmailVerification(fixture.db, {
          email,
          baseUrl: "http://127.0.0.1:3000",
          ip: "203.0.113.30",
          now: minutesLater(T0, i),
        });
        assert.equal(result.ok, true);
      }
      const blocked = await requestEmailVerification(fixture.db, {
        email,
        baseUrl: "http://127.0.0.1:3000",
        ip: "203.0.113.30",
        now: minutesLater(T0, 4),
      });
      assert.equal(blocked.ok, false);
      if (!blocked.ok) assert.match(blocked.message, /Too many verification requests/);

      const emailKey = verifyEmailKey(email);
      assert.equal(
        (await checkThrottle(fixture.db, [{ key: emailKey, rule: VERIFY_EMAIL_RULE }], minutesLater(T0, 20))).blocked,
        false,
      );
      assert.equal(
        (await checkThrottle(fixture.db, [{ key: resetEmailKey(email), rule: RESET_EMAIL_RULE }], T0)).blocked,
        false,
      );
    } finally {
      await fixture.close();
    }
  });
});

describe("email verification and Google account linking", () => {
  it("takes over an unverified password account and removes its password", async () => {
    const fixture = await createFixture();
    try {
      const squattedId = await addUnverifiedUser(fixture.db, {
        name: "Squatter",
        email: "squatted@test.local",
        role: "owner",
        password: "AttackerPass123!",
      });
      await issueVerificationEmail(
        fixture.db,
        { id: squattedId, name: "Squatter", email: "squatted@test.local" },
        "http://127.0.0.1:3000",
        T0,
      );
      const { token } = await latestVerification(fixture);

      const taken = await signInWithGoogle(
        fixture.db,
        { sub: "google-real-owner", email: "squatted@test.local", name: "Real Owner" },
        "renter",
      );
      assert.equal(taken.ok, true);
      if (!taken.ok) return;
      assert.deepEqual(taken.value, {
        id: squattedId,
        name: "Real Owner",
        email: "squatted@test.local",
        role: "renter",
      });

      const row = await fixture.db
        .prepare(
          "SELECT name, email_verified_at, password_hash, role, google_sub, session_version FROM users WHERE id = ?",
        )
        .get<{
          name: string;
          email_verified_at: string | null;
          password_hash: string;
          role: string;
          google_sub: string;
          session_version: number;
        }>(squattedId);
      assert.equal(row?.name, "Real Owner");
      assert.ok(row?.email_verified_at);
      assert.equal(row?.password_hash, "google-oauth");
      assert.equal(row?.role, "renter");
      assert.equal(row?.google_sub, "google-real-owner");
      assert.equal(verifyPassword("AttackerPass123!", row?.password_hash ?? ""), false);
      // The pending verification link is cancelled by the takeover.
      assert.equal(await findValidVerification(fixture.db, token, T0), null);

      // The same Google identity signs in again; a different one is refused.
      const again = await signInWithGoogle(fixture.db, {
        sub: "google-real-owner",
        email: "squatted@test.local",
        name: "Real Owner",
      });
      assert.equal(again.ok, true);
      if (again.ok) assert.equal(again.value.id, squattedId);

      const other = await signInWithGoogle(fixture.db, {
        sub: "google-other",
        email: "squatted@test.local",
        name: "Someone Else",
      });
      assert.equal(other.ok, false);
      if (!other.ok) assert.match(other.message, /different Google account/);
    } finally {
      await fixture.close();
    }
  });

  it("links a verified password account without removing its password", async () => {
    const fixture = await createFixture();
    try {
      const linked = await signInWithGoogle(fixture.db, {
        sub: "google-verified-renter",
        email: "riya@test.local",
        name: "Riya Nair",
      });
      assert.equal(linked.ok, true);
      if (linked.ok) assert.equal(linked.value.id, fixture.riya);

      const row = await fixture.db
        .prepare("SELECT password_hash, google_sub FROM users WHERE id = ?")
        .get<{ password_hash: string; google_sub: string }>(fixture.riya);
      assert.equal(row?.google_sub, "google-verified-renter");
      assert.equal(verifyPassword("Password123!", row?.password_hash ?? ""), true);
    } finally {
      await fixture.close();
    }
  });

  it("creates Google accounts already verified", async () => {
    const fixture = await createFixture();
    try {
      const created = await signInWithGoogle(fixture.db, {
        sub: "google-new-verified",
        email: "fresh.google@example.com",
        name: "Fresh Google",
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      const row = await fixture.db
        .prepare("SELECT email_verified_at FROM users WHERE id = ?")
        .get<{ email_verified_at: string | null }>(created.value.id);
      assert.ok(row?.email_verified_at);
    } finally {
      await fixture.close();
    }
  });
});

describe("existing account migration", () => {
  it("marks seeded demo accounts verified once and leaves later sign-ups unverified", async () => {
    const db = await openDb({ memory: true, seedDemo: true });
    try {
      const seeded = await db
        .prepare("SELECT email_verified_at FROM users WHERE lower(email) = 'renter@bookmyvenue.com'")
        .get<{ email_verified_at: string | null }>();
      assert.ok(seeded?.email_verified_at);

      const marker = await db
        .prepare("SELECT name FROM data_migrations WHERE name = 'email_verified_backfill_v1'")
        .get<{ name: string }>();
      assert.equal(marker?.name, "email_verified_backfill_v1");
      const settings = await db.prepare("SELECT COUNT(*) AS n FROM settings").get<{ n: number }>();
      assert.equal(settings?.n, 0);

      await db
        .prepare("INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, 'renter')")
        .run("Fresh Guest", "fresh.after@example.com", hashPassword("Password123!"));
      const fresh = await db
        .prepare("SELECT email_verified_at FROM users WHERE lower(email) = 'fresh.after@example.com'")
        .get<{ email_verified_at: string | null }>();
      assert.equal(fresh?.email_verified_at, null);
    } finally {
      await db.close();
    }
  });
});
