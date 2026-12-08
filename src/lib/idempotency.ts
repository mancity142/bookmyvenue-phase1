import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

/**
 * Exactly-once booking creation.
 *
 * A client that retries `POST /api/bookings` (network timeout, double tap) sends the
 * same `Idempotency-Key`. The key is claimed before any work happens, the response is
 * stored when the booking completes, and a retry gets that stored response back
 * instead of a second booking. Reusing a key with a different body is a conflict.
 *
 * Keys are scoped to the user, so one guest can never read another's response.
 */
export const IDEMPOTENCY_HEADER = "idempotency-key";
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

export function isValidIdempotencyKey(value: string | null | undefined): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value);
}

/** Object keys are sorted at every level, so equal bodies hash equally. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);

  return `{${entries.join(",")}}`;
}

export function requestHash(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export type IdempotencyClaim =
  | { state: "claimed" }
  | { state: "replay"; statusCode: number; body: string }
  | { state: "conflict"; message: string }
  | { state: "in_progress"; message: string };

type KeyRow = {
  endpoint: string;
  request_hash: string;
  status: "processing" | "completed";
  status_code: number;
  response: string | null;
};

export function claimIdempotencyKey(
  db: Database.Database,
  input: { key: string; userId: number; endpoint: string; hash: string },
): IdempotencyClaim {
  const inserted = db
    .prepare(
      `INSERT INTO idempotency_keys (key, user_id, endpoint, request_hash, status)
       VALUES (?, ?, ?, ?, 'processing')
       ON CONFLICT DO NOTHING`,
    )
    .run(input.key, input.userId, input.endpoint, input.hash);

  if (inserted.changes === 1) return { state: "claimed" };

  const row = db
    .prepare(
      "SELECT endpoint, request_hash, status, status_code, response FROM idempotency_keys WHERE key = ? AND user_id = ?",
    )
    .get(input.key, input.userId) as KeyRow | undefined;

  if (!row) return { state: "in_progress", message: "That request is still being processed." };
  if (row.endpoint !== input.endpoint || row.request_hash !== input.hash) {
    return {
      state: "conflict",
      message: "That Idempotency-Key was already used for a different request.",
    };
  }
  if (row.status === "completed" && row.response !== null) {
    return { state: "replay", statusCode: row.status_code, body: row.response };
  }
  return {
    state: "in_progress",
    message: "That request is already in progress. Retry with the same key in a moment.",
  };
}

export function completeIdempotencyKey(
  db: Database.Database,
  input: { key: string; userId: number; statusCode: number; body: string },
): void {
  db.prepare(
    `UPDATE idempotency_keys
     SET status = 'completed', status_code = ?, response = ?
     WHERE key = ? AND user_id = ?`,
  ).run(input.statusCode, input.body, input.key, input.userId);
}

/** Lets a client retry a key after a validation or booking failure. */
export function releaseIdempotencyKey(
  db: Database.Database,
  input: { key: string; userId: number },
): void {
  db.prepare(
    "DELETE FROM idempotency_keys WHERE key = ? AND user_id = ? AND status = 'processing'",
  ).run(input.key, input.userId);
}
