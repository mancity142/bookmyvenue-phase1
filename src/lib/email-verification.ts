import type { Db } from "./db";
import { sqlTimestamp } from "./expiry";
import {
  checkThrottle,
  recordThrottleEvent,
  throttleMessage,
  verifyEmailKey,
  verifyIpKey,
  VERIFY_EMAIL_RULE,
  VERIFY_IP_RULE,
  type ThrottleEntry,
} from "./login-throttle";
import { notifyEmailVerification } from "./notifications";
import type { Result } from "./rules";
import { hashAccountToken, newAccountToken } from "./tokens";

/**
 * Email verification at sign-up.
 *
 * A password sign-up starts unverified and cannot sign in until the link is
 * opened. The raw token exists only in the link sent by the notification outbox;
 * the database stores its SHA-256 hash. Tokens last 24 hours, work once, and a
 * new request invalidates older unused tokens for the same account.
 *
 * Accounts that existed before email verification shipped are marked verified
 * once on boot (see `backfillEmailVerified` in `db.ts`). Google sign-in proves
 * the email address, so it never leaves an unverified password on the account.
 */

export const VERIFY_TOKEN_MINUTES = 24 * 60;
const MAX_TOKEN_LENGTH = 200;
const INVALID_LINK_MESSAGE =
  "That verification link is invalid or has expired. Request a new one.";

export type VerificationOutcome =
  | { ok: true; queued: boolean }
  | { ok: false; message: string };

type VerificationUser = { id: number; name: string; email: string };

/** Queues a fresh verification link and cancels older unused ones for the account. */
export async function issueVerificationEmail(
  db: Db,
  user: VerificationUser,
  baseUrl: string,
  now: Date = new Date(),
): Promise<void> {
  const { token, hash } = newAccountToken();
  const stamp = sqlTimestamp(now);
  const expiresAt = sqlTimestamp(new Date(now.getTime() + VERIFY_TOKEN_MINUTES * 60_000));
  const base = baseUrl.replace(/\/+$/, "");

  await db.transaction(async () => {
    await db
      .prepare("UPDATE email_verifications SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
      .run(stamp, user.id);
    await db
      .prepare("INSERT INTO email_verifications (user_id, token_hash, expires_at) VALUES (?, ?, ?)")
      .run(user.id, hash, expiresAt);
    await notifyEmailVerification(db, {
      userId: user.id,
      name: user.name,
      verifyUrl: `${base}/verify-email?token=${encodeURIComponent(token)}`,
      expiresHours: VERIFY_TOKEN_MINUTES / 60,
      dedupeKey: hash,
    });
  });
}

/**
 * Resends a verification link. The reply is the same whether or not the email
 * has an unverified account, so the form does not reveal registered addresses.
 * Requests are limited per email and per client address.
 */
export async function requestEmailVerification(
  db: Db,
  input: { email: string; baseUrl: string; ip?: string | null; now?: Date },
): Promise<VerificationOutcome> {
  const now = input.now ?? new Date();
  const email = input.email.trim().toLowerCase();

  const entries: ThrottleEntry[] = [{ key: verifyEmailKey(email), rule: VERIFY_EMAIL_RULE }];
  if (input.ip) entries.push({ key: verifyIpKey(input.ip), rule: VERIFY_IP_RULE });
  const status = await checkThrottle(db, entries, now);
  if (status.blocked) return { ok: false, message: throttleMessage("verify", status.retryAfterMinutes) };
  await recordThrottleEvent(
    db,
    entries.map((entry) => entry.key),
    now,
  );

  const user = await db
    .prepare(
      `SELECT id, name, email FROM users
       WHERE lower(email) = lower(?) AND email_verified_at IS NULL`,
    )
    .get<VerificationUser>(email);
  if (!user) return { ok: true, queued: false };

  await issueVerificationEmail(db, user, input.baseUrl, now);
  return { ok: true, queued: true };
}

export type VerificationRecord = { id: number; userId: number; email: string };

/** Returns the unused, unexpired verification row for a token, or null. */
export async function findValidVerification(
  db: Db,
  token: string,
  now: Date = new Date(),
): Promise<VerificationRecord | null> {
  if (!token || token.length > MAX_TOKEN_LENGTH) return null;
  const row = await db
    .prepare(
      `SELECT v.id, v.user_id, v.expires_at, v.used_at, u.email
       FROM email_verifications v
       JOIN users u ON u.id = v.user_id
       WHERE v.token_hash = ?`,
    )
    .get<{ id: number; user_id: number; expires_at: string; used_at: string | null; email: string }>(
      hashAccountToken(token),
    );
  if (!row || row.used_at || row.expires_at <= sqlTimestamp(now)) return null;
  return { id: row.id, userId: row.user_id, email: row.email };
}

/** Marks the email verified once and consumes the token and any siblings. */
export async function verifyEmailWithToken(
  db: Db,
  token: string,
  now: Date = new Date(),
): Promise<Result<{ email: string }>> {
  const record = await findValidVerification(db, token, now);
  if (!record) return { ok: false, message: INVALID_LINK_MESSAGE };

  const stamp = sqlTimestamp(now);
  const claimed = await db.transaction(async () => {
    // Claim the token first so two parallel submissions cannot both use it.
    const claim = await db
      .prepare("UPDATE email_verifications SET used_at = ? WHERE id = ? AND used_at IS NULL")
      .run(stamp, record.id);
    if (claim.changes === 0) return false;
    await db
      .prepare(
        "UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?",
      )
      .run(stamp, record.userId);
    await db
      .prepare("UPDATE email_verifications SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
      .run(stamp, record.userId);
    return true;
  });

  if (!claimed) return { ok: false, message: INVALID_LINK_MESSAGE };
  return { ok: true, value: { email: record.email } };
}
