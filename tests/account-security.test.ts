import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { changePassword, getAccountSecurity } from "../src/lib/account";
import { signInWithGoogle } from "../src/lib/google";
import {
  checkThrottle,
  clearThrottle,
  LOGIN_EMAIL_RULE,
  loginEmailKey,
  loginIpKey,
  LOGIN_IP_RULE,
  recordThrottleEvent,
  RESET_EMAIL_RULE,
  RESET_IP_RULE,
  resetEmailKey,
  resetIpKey,
  throttleMessage,
} from "../src/lib/login-throttle";
import { pendingNotifications, listNotifications, unreadNotificationCount } from "../src/lib/notifications";
import { verifyPassword } from "../src/lib/password";
import {
  findValidReset,
  hashResetToken,
  requestPasswordReset,
  resetPasswordWithToken,
  RESET_TOKEN_MINUTES,
} from "../src/lib/password-reset";
import { validateNewPassword, validateRegistration } from "../src/lib/rules";
import { createFixture } from "./support/fixture";

const VALID = { name: "Riya Nair", email: "riya.nair@example.com", password: "Password123!" };
const T0 = new Date("2030-01-01T10:00:00Z");
const minutesLater = (date: Date, minutes: number) => new Date(date.getTime() + minutes * 60_000);

describe("account limits", () => {
  it("caps name and email length and lowercases the email", async () => {
    assert.equal(validateRegistration(VALID).ok, true);
    const longName = validateRegistration({ ...VALID, name: "A".repeat(81) });
    assert.equal(longName.ok, false);
    if (!longName.ok) assert.equal(longName.message, "Name must be at most 80 characters.");

    assert.equal(validateRegistration({ ...VALID, name: "A".repeat(80) }).ok, true);
    const longEmail = validateRegistration({
      ...VALID,
      email: `${"a".repeat(250)}@example.com`,
    });
    assert.equal(longEmail.ok, false);
    if (!longEmail.ok) assert.equal(longEmail.message, "Enter a valid email address.");

    const normalised = validateRegistration({ ...VALID, email: "  Riya.Nair@Example.COM " });
    assert.equal(normalised.ok, true);
    if (normalised.ok) assert.equal(normalised.value.email, "riya.nair@example.com");
  });

  it("caps passwords at 8 to 128 characters and keeps them untrimmed", async () => {
    assert.equal(validateRegistration({ ...VALID, password: "short12" }).ok, false);
    assert.equal(validateRegistration({ ...VALID, password: "12345678" }).ok, true);
    assert.equal(validateRegistration({ ...VALID, password: "p".repeat(128) }).ok, true);
    const tooLong = validateRegistration({ ...VALID, password: "p".repeat(129) });
    assert.equal(tooLong.ok, false);
    if (!tooLong.ok) assert.equal(tooLong.message, "Password must be at most 128 characters.");

    const spaced = validateRegistration({ ...VALID, password: "  spaced  " });
    assert.equal(spaced.ok, true);
    if (spaced.ok) assert.equal(spaced.value.password, "  spaced  ");
    assert.equal(validateNewPassword("p".repeat(129)).ok, false);
  });
});

describe("login throttling", () => {
  it("blocks after five failures in the window and clears on request", async () => {
    const fixture = await createFixture();
    try {
      const key = loginEmailKey("Riya@Test.Local");
      const entries = [{ key, rule: LOGIN_EMAIL_RULE }];
      assert.equal((await checkThrottle(fixture.db, entries, T0)).blocked, false);

      for (let i = 0; i < LOGIN_EMAIL_RULE.limit - 1; i++) {
        await recordThrottleEvent(fixture.db, [key], T0);
      }
      assert.equal((await checkThrottle(fixture.db, entries, T0)).blocked, false);

      await recordThrottleEvent(fixture.db, [key], T0);
      const blocked = await checkThrottle(fixture.db, entries, T0);
      assert.equal(blocked.blocked, true);
      assert.equal(blocked.retryAfterMinutes, LOGIN_EMAIL_RULE.windowMinutes);
      assert.equal(throttleMessage("sign-in", 5), "Too many sign-in attempts. Try again in 5 minutes.");

      // Another email is unaffected.
      assert.equal(
        (await checkThrottle(fixture.db, [{ key: loginEmailKey("other@test.local"), rule: LOGIN_EMAIL_RULE }], T0))
          .blocked,
        false,
      );

      // Ten minutes in, five minutes of the window remain.
      const half = await checkThrottle(fixture.db, entries, minutesLater(T0, 10));
      assert.equal(half.blocked, true);
      assert.equal(half.retryAfterMinutes, 5);

      // Once the oldest failure leaves the window, sign-in is allowed again.
      assert.equal((await checkThrottle(fixture.db, entries, minutesLater(T0, 16))).blocked, false);

      await clearThrottle(fixture.db, [key]);
      assert.equal((await checkThrottle(fixture.db, entries, minutesLater(T0, 1))).blocked, false);
    } finally {
      await fixture.close();
    }
  });

  it("tracks client addresses separately with their own limit", async () => {
    const fixture = await createFixture();
    try {
      const ip = loginIpKey("203.0.113.7");
      const entries = [{ key: ip, rule: LOGIN_IP_RULE }];
      for (let i = 0; i < LOGIN_IP_RULE.limit - 1; i++) {
        await recordThrottleEvent(fixture.db, [ip], T0);
      }
      assert.equal((await checkThrottle(fixture.db, entries, T0)).blocked, false);
      await recordThrottleEvent(fixture.db, [ip], T0);
      assert.equal((await checkThrottle(fixture.db, entries, T0)).blocked, true);
      assert.match(throttleMessage("reset", 4), /Too many reset requests\. Try again in 4 minutes\./);
    } finally {
      await fixture.close();
    }
  });
});

describe("change password", () => {
  it("requires the current password and keeps this session claim fresh", async () => {
    const fixture = await createFixture();
    try {
      const before = await getAccountSecurity(fixture.db, fixture.riya);
      assert.equal(before?.hasPassword, true);
      assert.equal(before?.googleLinked, false);

      const wrong = await changePassword(fixture.db, fixture.riya, {
        currentPassword: "WrongPass1!",
        newPassword: "NewPassword456!",
      });
      assert.equal(wrong.ok, false);
      if (!wrong.ok) assert.equal(wrong.message, "Current password is incorrect.");

      const short = await changePassword(fixture.db, fixture.riya, {
        currentPassword: "Password123!",
        newPassword: "short",
      });
      assert.equal(short.ok, false);
      if (!short.ok) assert.equal(short.message, "Password must be at least 8 characters.");

      const same = await changePassword(fixture.db, fixture.riya, {
        currentPassword: "Password123!",
        newPassword: "Password123!",
      });
      assert.equal(same.ok, false);
      if (!same.ok) assert.equal(same.message, "Choose a password different from your current one.");

      const ok = await changePassword(fixture.db, fixture.riya, {
        currentPassword: "Password123!",
        newPassword: "NewPassword456!",
      });
      assert.deepEqual(ok, { ok: true, value: { setFirstPassword: false } });

      const row = await fixture.db
        .prepare("SELECT password_hash, session_version FROM users WHERE id = ?")
        .get<{ password_hash: string; session_version: number }>(fixture.riya);
      assert.equal(verifyPassword("Password123!", row?.password_hash ?? ""), false);
      assert.equal(verifyPassword("NewPassword456!", row?.password_hash ?? ""), true);
      assert.equal(row?.session_version, 1);
    } finally {
      await fixture.close();
    }
  });

  it("lets a Google-only account set its first password without a current one", async () => {
    const fixture = await createFixture();
    try {
      const created = await signInWithGoogle(fixture.db, {
        sub: "sub-passwordless",
        email: "google.only@example.com",
        name: "Google Only",
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      const userId = created.value.id;

      assert.equal((await getAccountSecurity(fixture.db, userId))?.hasPassword, false);
      const set = await changePassword(fixture.db, userId, { newPassword: "FirstPassword789!" });
      assert.deepEqual(set, { ok: true, value: { setFirstPassword: true } });

      const security = await getAccountSecurity(fixture.db, userId);
      assert.equal(security?.hasPassword, true);
      assert.equal(security?.googleLinked, true);
      const row = await fixture.db
        .prepare("SELECT password_hash FROM users WHERE id = ?")
        .get<{ password_hash: string }>(userId);
      assert.equal(verifyPassword("FirstPassword789!", row?.password_hash ?? ""), true);
    } finally {
      await fixture.close();
    }
  });

  it("lifts a sign-in lockout after a successful password change", async () => {
    const fixture = await createFixture();
    try {
      const key = loginEmailKey("maya@test.local");
      for (let i = 0; i < LOGIN_EMAIL_RULE.limit; i++) {
        await recordThrottleEvent(fixture.db, [key], T0);
      }
      assert.equal((await checkThrottle(fixture.db, [{ key, rule: LOGIN_EMAIL_RULE }], T0)).blocked, true);

      const changed = await changePassword(fixture.db, fixture.maya, {
        currentPassword: "Password123!",
        newPassword: "MayaNewPass456!",
      });
      assert.equal(changed.ok, true);
      assert.equal((await checkThrottle(fixture.db, [{ key, rule: LOGIN_EMAIL_RULE }], T0)).blocked, false);
    } finally {
      await fixture.close();
    }
  });
});

describe("password reset", () => {
  async function latestReset(fixture: Awaited<ReturnType<typeof createFixture>>) {
    const rows = await pendingNotifications(fixture.db);
    const notice = rows.filter((row) => row.kind === "account.password_reset").at(-1);
    assert.ok(notice, "a reset notification is queued");
    const token = new URL(notice.action_url).searchParams.get("token") ?? "";
    return { notice, token };
  }

  it("queues a single-use, hashed, time-limited reset link outside the inbox", async () => {
    const fixture = await createFixture();
    try {
      const first = await requestPasswordReset(fixture.db, {
        email: "RIYA@test.local",
        baseUrl: "http://127.0.0.1:3000/",
        ip: "203.0.113.9",
        now: T0,
      });
      assert.deepEqual(first, { ok: true, queued: true });

      const { notice, token } = await latestReset(fixture);
      assert.equal(notice.recipient_email, "riya@test.local");
      assert.match(notice.action_url, /^http:\/\/127\.0\.0\.1:3000\/reset-password\?token=/);
      assert.match(notice.subject, /Reset your BookMyVenue password/);
      assert.match(notice.body, /30 minutes/);
      assert.ok(token.length >= 40);

      // Only the hash is stored; the reset email is not shown in the owner inbox.
      const stored = await fixture.db
        .prepare("SELECT token_hash, expires_at FROM password_resets WHERE user_id = ?")
        .get<{ token_hash: string; expires_at: string }>(fixture.riya);
      assert.equal(stored?.token_hash, hashResetToken(token));
      assert.notEqual(stored?.token_hash, token);
      assert.equal(await listNotifications(fixture.db, fixture.riya).then((rows) => rows.length), 0);
      assert.equal(await unreadNotificationCount(fixture.db, fixture.riya), 0);

      const valid = await findValidReset(fixture.db, token, minutesLater(T0, 29));
      assert.equal(valid?.userId, fixture.riya);
      assert.equal(await findValidReset(fixture.db, token, minutesLater(T0, RESET_TOKEN_MINUTES + 1)), null);

      // A new request invalidates the earlier unused link.
      const second = await requestPasswordReset(fixture.db, {
        email: "riya@test.local",
        baseUrl: "http://127.0.0.1:3000",
        now: minutesLater(T0, 1),
      });
      assert.deepEqual(second, { ok: true, queued: true });
      const { token: newer } = await latestReset(fixture);
      assert.notEqual(newer, token);
      assert.equal(await findValidReset(fixture.db, token, minutesLater(T0, 2)), null);
      assert.ok(await findValidReset(fixture.db, newer, minutesLater(T0, 2)));
    } finally {
      await fixture.close();
    }
  });

  it("does not reveal unknown emails and returns the same success", async () => {
    const fixture = await createFixture();
    try {
      const result = await requestPasswordReset(fixture.db, {
        email: "nobody@test.local",
        baseUrl: "http://127.0.0.1:3000",
        now: T0,
      });
      assert.deepEqual(result, { ok: true, queued: false });
      assert.equal((await pendingNotifications(fixture.db)).length, 0);
    } finally {
      await fixture.close();
    }
  });

  it("resets once with a valid token, revokes sessions and rejects replays", async () => {
    const fixture = await createFixture();
    try {
      await requestPasswordReset(fixture.db, {
        email: "riya@test.local",
        baseUrl: "http://127.0.0.1:3000",
        now: T0,
      });
      const { token } = await latestReset(fixture);

      const weak = await resetPasswordWithToken(fixture.db, token, "short", minutesLater(T0, 1));
      assert.equal(weak.ok, false);
      if (!weak.ok) assert.match(weak.message, /at least 8 characters/);
      assert.ok(await findValidReset(fixture.db, token, minutesLater(T0, 1)), "a weak password does not use the token");

      const ok = await resetPasswordWithToken(fixture.db, token, "FreshPassword789!", minutesLater(T0, 2));
      assert.deepEqual(ok, { ok: true, value: { email: "riya@test.local" } });

      const row = await fixture.db
        .prepare("SELECT password_hash, session_version FROM users WHERE id = ?")
        .get<{ password_hash: string; session_version: number }>(fixture.riya);
      assert.equal(verifyPassword("Password123!", row?.password_hash ?? ""), false);
      assert.equal(verifyPassword("FreshPassword789!", row?.password_hash ?? ""), true);
      assert.equal(row?.session_version, 1);

      // The same link cannot be used twice.
      const replay = await resetPasswordWithToken(fixture.db, token, "AnotherPassword321!", minutesLater(T0, 3));
      assert.equal(replay.ok, false);
      if (!replay.ok) assert.match(replay.message, /invalid or has expired/);

      const expired = await resetPasswordWithToken(fixture.db, "not-a-token", "AnotherPassword321!", T0);
      assert.equal(expired.ok, false);
    } finally {
      await fixture.close();
    }
  });

  it("limits reset requests per email and per address", async () => {
    const fixture = await createFixture();
    try {
      for (let i = 0; i < RESET_EMAIL_RULE.limit; i++) {
        const result = await requestPasswordReset(fixture.db, {
          email: "maya@test.local",
          baseUrl: "http://127.0.0.1:3000",
          ip: "203.0.113.10",
          now: minutesLater(T0, i),
        });
        assert.equal(result.ok, true);
      }
      const blocked = await requestPasswordReset(fixture.db, {
        email: "maya@test.local",
        baseUrl: "http://127.0.0.1:3000",
        ip: "203.0.113.10",
        now: minutesLater(T0, 4),
      });
      assert.equal(blocked.ok, false);
      if (!blocked.ok) assert.match(blocked.message, /Too many reset requests/);

      // A different address from the same IP still works; the IP limit is separate.
      const other = await requestPasswordReset(fixture.db, {
        email: "nobody@test.local",
        baseUrl: "http://127.0.0.1:3000",
        ip: "203.0.113.11",
        now: minutesLater(T0, 5),
      });
      assert.equal(other.ok, true);

      const emailKey = resetEmailKey("maya@test.local");
      assert.equal(
        (await checkThrottle(fixture.db, [{ key: emailKey, rule: RESET_EMAIL_RULE }], minutesLater(T0, 20))).blocked,
        false,
      );
      const ipKey = resetIpKey("203.0.113.10");
      assert.equal(
        (await checkThrottle(fixture.db, [{ key: ipKey, rule: RESET_IP_RULE }], T0)).blocked,
        false,
      );
    } finally {
      await fixture.close();
    }
  });
});

describe("Google account linking", () => {
  it("refuses when the email is already linked to a different Google account", async () => {
    const fixture = await createFixture();
    try {
      const first = await signInWithGoogle(fixture.db, {
        sub: "google-sub-a",
        email: "maya@test.local",
        name: "Maya Kapoor",
      });
      assert.equal(first.ok, true);

      const conflict = await signInWithGoogle(fixture.db, {
        sub: "google-sub-b",
        email: "maya@test.local",
        name: "Maya Kapoor",
      });
      assert.equal(conflict.ok, false);
      if (!conflict.ok) assert.match(conflict.message, /different Google account/);

      // The original Google identity still signs in.
      const again = await signInWithGoogle(fixture.db, {
        sub: "google-sub-a",
        email: "maya@test.local",
        name: "Maya Kapoor",
      });
      assert.equal(again.ok, true);
      if (again.ok) assert.equal(again.value.id, fixture.maya);
    } finally {
      await fixture.close();
    }
  });

  it("caps a long Google display name at the account limit", async () => {
    const fixture = await createFixture();
    try {
      const created = await signInWithGoogle(fixture.db, {
        sub: "google-sub-long",
        email: "long.name@example.com",
        name: "N".repeat(120),
      });
      assert.equal(created.ok, true);
      if (created.ok) assert.equal(created.value.name.length, 80);
    } finally {
      await fixture.close();
    }
  });
});
