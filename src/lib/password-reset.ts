import { createHash, randomBytes } from "node:crypto";
import type { Db } from "./db";
import { sqlTimestamp } from "./expiry";
import {
  checkThrottle,
  clearThrottle,
  loginEmailKey,
  recordThrottleEvent,
  resetEmailKey,
  resetIpKey,
  RESET_EMAIL_RULE,
  RESET_IP_RULE,
  throttleMessage,
  type ThrottleEntry,
} from "./login-throttle";
import { notifyPasswordReset } from "./notifications";
import { hashPassword } from "./password";
import { validateNewPassword, type Result } from "./rules";

/**
 * Password reset by email link.
 *
 * The raw token exists only in the link sent by the notification outbox; the
 * database stores its SHA-256 hash. Tokens last 30 minutes, work once, and a
 * new request invalidates older unused tokens for the same account. A reset
 * bumps `session_version`, so every old session stops working at once.
 */

export const RESET_TOKEN_MINUTES = 30;
const MAX_TOKEN_LENGTH = 200;

export function hashResetToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export type ResetRequestOutcome =
  | { ok: true; queued: boolean }
  | { ok: false; message: string };

/**
 * Starts a password reset. The caller's message is the same whether or not the
 * email has an account, so the form does not reveal registered addresses.
 * Requests are limited per email and per client address.
 */
export async function requestPasswordReset(
  db: Db,
  input: { email: string; baseUrl: string; ip?: string | null; now?: Date },
): Promise<ResetRequestOutcome> {
  const now = input.now ?? new Date();
  const email = input.email.trim().toLowerCase();

  const entries: ThrottleEntry[] = [{ key: resetEmailKey(email), rule: RESET_EMAIL_RULE }];
  if (input.ip) entries.push({ key: resetIpKey(input.ip), rule: RESET_IP_RULE });
  const status = await checkThrottle(db, entries, now);
  if (status.blocked) return { ok: false, message: throttleMessage("reset", status.retryAfterMinutes) };
  await recordThrottleEvent(
    db,
    entries.map((entry) => entry.key),
    now,
  );

  const user = await db
    .prepare("SELECT id, name, email FROM users WHERE lower(email) = lower(?)")
    .get<{ id: number; name: string; email: string }>(email);
  if (!user) return { ok: true, queued: false };

  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashResetToken(token);
  const expiresAt = sqlTimestamp(new Date(now.getTime() + RESET_TOKEN_MINUTES * 60_000));
  const baseUrl = input.baseUrl.replace(/\/+$/, "");

  await db.transaction(async () => {
    await db
      .prepare("UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
      .run(sqlTimestamp(now), user.id);
    await db
      .prepare("INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, ?)")
      .run(user.id, tokenHash, expiresAt);
    await notifyPasswordReset(db, {
      userId: user.id,
      name: user.name,
      resetUrl: `${baseUrl}/reset-password?token=${encodeURIComponent(token)}`,
      expiresMinutes: RESET_TOKEN_MINUTES,
      dedupeKey: tokenHash,
    });
  });

  return { ok: true, queued: true };
}

export type PasswordResetRecord = { id: number; userId: number; email: string };

/** Returns the unused, unexpired reset row for a token, or null. */
export async function findValidReset(
  db: Db,
  token: string,
  now: Date = new Date(),
): Promise<PasswordResetRecord | null> {
  if (!token || token.length > MAX_TOKEN_LENGTH) return null;
  const row = await db
    .prepare(
      `SELECT r.id, r.user_id, r.expires_at, r.used_at, u.email
       FROM password_resets r
       JOIN users u ON u.id = r.user_id
       WHERE r.token_hash = ?`,
    )
    .get<{ id: number; user_id: number; expires_at: string; used_at: string | null; email: string }>(
      hashResetToken(token),
    );
  if (!row || row.used_at || row.expires_at <= sqlTimestamp(now)) return null;
  return { id: row.id, userId: row.user_id, email: row.email };
}

/** Sets a new password from a valid reset token and revokes every old session. */
export async function resetPasswordWithToken(
  db: Db,
  token: string,
  newPassword: string,
  now: Date = new Date(),
): Promise<Result<{ email: string }>> {
  const valid = validateNewPassword(newPassword);
  if (!valid.ok) return { ok: false, message: valid.message };

  const record = await findValidReset(db, token, now);
  if (!record) return { ok: false, message: invalidLinkMessage() };

  const stamp = sqlTimestamp(now);
  const passwordHash = hashPassword(newPassword);
  const consumed = await db.transaction(async () => {
    // Claim the token first so two parallel submissions cannot both use it.
    const claim = await db
      .prepare("UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL")
      .run(stamp, record.id);
    if (claim.changes === 0) return false;
    await db
      .prepare("UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?")
      .run(passwordHash, record.userId);
    await db
      .prepare("UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
      .run(stamp, record.userId);
    await clearThrottle(db, [loginEmailKey(record.email)]);
    return true;
  });

  if (!consumed) return { ok: false, message: invalidLinkMessage() };
  return { ok: true, value: { email: record.email } };
}

export function invalidLinkMessage(): string {
  return "That reset link is invalid or has expired. Request a new one.";
}
