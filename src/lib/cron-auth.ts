import { timingSafeEqual } from "node:crypto";

/**
 * Shared guard for the scheduled job endpoints under /api/cron.
 *
 * Vercel Cron sends `Authorization: Bearer <CRON_SECRET>` when `CRON_SECRET` is
 * set on the project. Any other scheduler can send the same header. Without
 * `CRON_SECRET` the endpoints refuse to run, so a public URL can never trigger
 * outbox delivery or hold expiry.
 */
export type CronAuthResult = { ok: true } | { ok: false; status: 401 | 503; error: string };

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function checkCronAuth(
  headers: Headers,
  env: Record<string, string | undefined> = process.env,
): CronAuthResult {
  const secret = env.CRON_SECRET?.trim();
  if (!secret) {
    return { ok: false, status: 503, error: "Scheduled jobs are not configured on this server." };
  }
  const header = headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  if (!token || !safeEqual(token, secret)) {
    return { ok: false, status: 401, error: "Invalid or missing cron secret." };
  }
  return { ok: true };
}
