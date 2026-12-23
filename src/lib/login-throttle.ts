import type { Db } from "./db";
import { sqlTimestamp } from "./expiry";

/**
 * Sliding-window limits for account actions, stored in `throttle_events`.
 *
 * Failed password sign-ins count against the account's email and the client
 * address separately. Password reset requests share the same storage under a
 * `reset:` prefix so a mailbox cannot be flooded with reset links. Everything
 * lives in Postgres, so the limits hold across serverless instances without
 * needing Redis.
 */

export type ThrottleRule = { limit: number; windowMinutes: number };
export type ThrottleEntry = { key: string; rule: ThrottleRule };

/** Failed sign-ins allowed per account in the window. */
export const LOGIN_EMAIL_RULE: ThrottleRule = { limit: 5, windowMinutes: 15 };
/** Failed sign-ins allowed per client address in the window (stops email spraying). */
export const LOGIN_IP_RULE: ThrottleRule = { limit: 20, windowMinutes: 15 };
/** Reset requests allowed per email address in the window. */
export const RESET_EMAIL_RULE: ThrottleRule = { limit: 3, windowMinutes: 15 };
/** Reset requests allowed per client address in the window. */
export const RESET_IP_RULE: ThrottleRule = { limit: 10, windowMinutes: 60 };
/** Verification link requests allowed per email address in the window. */
export const VERIFY_EMAIL_RULE: ThrottleRule = { limit: 3, windowMinutes: 15 };
/** Verification link requests allowed per client address in the window. */
export const VERIFY_IP_RULE: ThrottleRule = { limit: 10, windowMinutes: 60 };

/** Events are kept this long so long windows still work; older rows are pruned. */
const RETENTION_HOURS = 24;

export function loginEmailKey(email: string): string {
  return `login:email:${email.trim().toLowerCase()}`;
}

export function loginIpKey(ip: string): string {
  return `login:ip:${ip.trim()}`;
}

export function resetEmailKey(email: string): string {
  return `reset:email:${email.trim().toLowerCase()}`;
}

export function resetIpKey(ip: string): string {
  return `reset:ip:${ip.trim()}`;
}

export function verifyEmailKey(email: string): string {
  return `verify:email:${email.trim().toLowerCase()}`;
}

export function verifyIpKey(ip: string): string {
  return `verify:ip:${ip.trim()}`;
}

/** First address in x-forwarded-for (set by Vercel and most proxies), else x-real-ip. */
export function clientIp(headers: Headers): string | null {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  return headers.get("x-real-ip")?.trim() || null;
}

export type ThrottleCheck = { blocked: boolean; retryAfterMinutes: number };

/**
 * True when any entry has reached its limit inside its window. The wait time is
 * the moment the oldest counted event leaves the window.
 */
export async function checkThrottle(
  db: Db,
  entries: ThrottleEntry[],
  now: Date = new Date(),
): Promise<ThrottleCheck> {
  let retryAfterMinutes = 0;

  for (const { key, rule } of entries) {
    const cutoff = sqlTimestamp(new Date(now.getTime() - rule.windowMinutes * 60_000));
    const rows = await db
      .prepare(
        `SELECT created_at FROM throttle_events
         WHERE identifier = ? AND created_at > ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all<{ created_at: string }>(key, cutoff);
    if (rows.length < rule.limit) continue;

    // With N events in the window, N - limit + 1 more must leave before the key unblocks.
    const releaseAt = rows[rows.length - rule.limit].created_at;
    const releaseMs = Date.parse(`${releaseAt.replace(" ", "T")}Z`);
    const waitMs = Number.isFinite(releaseMs)
      ? releaseMs + rule.windowMinutes * 60_000 - now.getTime()
      : rule.windowMinutes * 60_000;
    retryAfterMinutes = Math.max(retryAfterMinutes, Math.max(1, Math.ceil(waitMs / 60_000)));
  }

  return retryAfterMinutes > 0
    ? { blocked: true, retryAfterMinutes }
    : { blocked: false, retryAfterMinutes: 0 };
}

/** Records one attempt for each key and prunes rows older than the retention time. */
export async function recordThrottleEvent(
  db: Db,
  keys: string[],
  now: Date = new Date(),
): Promise<void> {
  const stamp = sqlTimestamp(now);
  const cutoff = sqlTimestamp(new Date(now.getTime() - RETENTION_HOURS * 3_600_000));
  for (const key of keys) {
    await db
      .prepare("INSERT INTO throttle_events (identifier, created_at) VALUES (?, ?)")
      .run(key, stamp);
    await db
      .prepare("DELETE FROM throttle_events WHERE identifier = ? AND created_at <= ?")
      .run(key, cutoff);
  }
}

/** Forgets recorded attempts, for example after a successful sign-in or password change. */
export async function clearThrottle(db: Db, keys: string[]): Promise<void> {
  for (const key of keys) {
    await db.prepare("DELETE FROM throttle_events WHERE identifier = ?").run(key);
  }
}

export function throttleMessage(action: "sign-in" | "reset" | "verify", minutes: number): string {
  const unit = minutes === 1 ? "minute" : "minutes";
  if (action === "reset") return `Too many reset requests. Try again in ${minutes} ${unit}.`;
  if (action === "verify") return `Too many verification requests. Try again in ${minutes} ${unit}.`;
  return `Too many sign-in attempts. Try again in ${minutes} ${unit}.`;
}
