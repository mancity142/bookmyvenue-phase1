import { createHash, randomBytes } from "node:crypto";

/** Generates a random one-time token and the SHA-256 hash that is stored in the database. */
export function newAccountToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashAccountToken(token) };
}

/** SHA-256 hex digest of an account token (reset or email verification). */
export function hashAccountToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
