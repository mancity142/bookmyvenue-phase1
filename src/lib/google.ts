import { createPublicKey, randomBytes, verify } from "node:crypto";
import type { Db } from "./db";
import { clearThrottle, loginEmailKey } from "./login-throttle";
import { OAUTH_ONLY_PASSWORD } from "./password";

export const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
export const GOOGLE_STATE_COOKIE = "bmv_google_state";

const GOOGLE_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const NAME_MAX_LENGTH = 80;
const EMAIL_MAX_LENGTH = 254;

export type GoogleConfig = { clientId: string; clientSecret: string };
export type GoogleProfile = { sub: string; email: string; name: string };
export type GoogleAccount = { id: number; name: string; email: string; role: "renter" | "owner" | "admin" };
export type GoogleOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; message: string; reason?: "unknown_key" };

function invalid<T>(message: string, reason?: "unknown_key"): GoogleOutcome<T> {
  return { ok: false, message, reason };
}

/** Google sign-in is on only when both OAuth credentials are set. */
export function googleConfig(env: Record<string, string | undefined> = process.env): GoogleConfig | null {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/** Public origin of the request, honouring the proxy headers Vercel and similar hosts set. */
export function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  const proto =
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || url.protocol.replace(/:$/, "");
  const host =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    request.headers.get("host")?.trim() ||
    url.host;
  return `${proto}://${host}`;
}

/** Callback URL registered in the Google Cloud console. */
export function googleRedirectUri(request: Request, env: Record<string, string | undefined> = process.env): string {
  const configured = env.GOOGLE_REDIRECT_URI?.trim();
  if (configured) return configured;
  return `${requestOrigin(request)}/api/auth/google/callback`;
}

export function googleAuthUrl(options: { clientId: string; redirectUri: string; state: string }): string {
  const params = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state: options.state,
    access_type: "online",
    prompt: "select_account",
  });
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

export function createGoogleState(): string {
  return randomBytes(24).toString("base64url");
}

/** What the short-lived state cookie carries across the Google redirect. */
export type GoogleState = { state: string; next: string; role: "renter" | "owner" };

export function encodeGoogleState(payload: GoogleState): string {
  return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

export function decodeGoogleState(raw: string | undefined): GoogleState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString()) as Partial<GoogleState>;
    if (typeof parsed.state !== "string" || !parsed.state) return null;
    return {
      state: parsed.state,
      next: typeof parsed.next === "string" ? parsed.next : "",
      role: parsed.role === "owner" ? "owner" : "renter",
    };
  } catch {
    return null;
  }
}

export type Jwk = { kid?: string; kty?: string; alg?: string; n?: string; e?: string };

function decodeJwtSegment<T>(segment: string): T | null {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString()) as T;
  } catch {
    return null;
  }
}

/**
 * Checks the claims Google puts in an ID token: the issuer, the app the token was
 * issued for, the expiry, and a verified email address.
 */
export function verifyGoogleClaims(
  payload: Record<string, unknown>,
  clientId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): GoogleOutcome<GoogleProfile> {
  const issuer = payload.iss;
  if (typeof issuer !== "string" || !GOOGLE_ISSUERS.has(issuer)) {
    return invalid("Google sign-in token has the wrong issuer.");
  }

  const audience = payload.aud;
  const audiences = Array.isArray(audience) ? audience : [audience];
  if (!audiences.includes(clientId)) {
    return invalid("Google sign-in token is for another app.");
  }

  const expiry = payload.exp;
  if (typeof expiry !== "number" || expiry <= nowSeconds) {
    return invalid("Google sign-in token has expired.");
  }

  const sub = typeof payload.sub === "string" ? payload.sub : "";
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!sub || !email || email.length > EMAIL_MAX_LENGTH) {
    return invalid("Google did not share an email address.");
  }

  const verified = payload.email_verified === true || payload.email_verified === "true";
  if (!verified) return invalid("Your Google email address is not verified.");

  const name =
    (typeof payload.name === "string" && payload.name.trim()) || email.split("@")[0] || "Guest";
  return { ok: true, value: { sub, email, name } };
}

/** Verifies the RS256 signature against Google's published keys, then the claims. */
export function verifyGoogleIdToken(
  idToken: string,
  options: { clientId: string; jwks: Jwk[]; nowSeconds?: number },
): GoogleOutcome<GoogleProfile> {
  const parts = idToken.split(".");
  if (parts.length !== 3) return invalid("Google sign-in returned an invalid token.");
  const [headerPart, payloadPart, signaturePart] = parts;

  const header = decodeJwtSegment<{ alg?: string; kid?: string }>(headerPart);
  const payload = decodeJwtSegment<Record<string, unknown>>(payloadPart);
  if (!header || !payload) return invalid("Google sign-in returned an invalid token.");

  if (header.alg !== "RS256") return invalid("Google sign-in returned an invalid token.");

  const jwk = options.jwks.find((key) => key.kid === header.kid && key.kty === "RSA" && key.n && key.e);
  if (!jwk) return invalid("Google sign-in returned an invalid token.", "unknown_key");

  let verified = false;
  try {
    const key = createPublicKey({ key: { kty: "RSA", n: jwk.n as string, e: jwk.e as string }, format: "jwk" });
    verified = verify(
      "RSA-SHA256",
      Buffer.from(`${headerPart}.${payloadPart}`),
      key,
      Buffer.from(signaturePart, "base64url"),
    );
  } catch {
    verified = false;
  }
  if (!verified) return invalid("Google sign-in returned an unverified token.");

  return verifyGoogleClaims(payload, options.clientId, options.nowSeconds);
}

type JwksCache = { keys: Jwk[]; expiresAt: number };
let jwksCache: JwksCache | null = null;

function maxAgeSeconds(response: Response): number {
  const match = /max-age=(\d+)/i.exec(response.headers.get("cache-control") ?? "");
  return match ? Number(match[1]) : 3600;
}

/** Google's signing keys, cached in memory until their Cache-Control max-age ends. */
export async function fetchGoogleJwks(
  fetchImpl: typeof fetch = fetch,
  options: { force?: boolean } = {},
): Promise<Jwk[]> {
  const now = Date.now();
  if (!options.force && jwksCache && jwksCache.expiresAt > now) return jwksCache.keys;

  const response = await fetchImpl(GOOGLE_JWKS_URL);
  if (!response.ok) throw new Error(`Google key request failed (${response.status}).`);
  const body = (await response.json()) as { keys?: Jwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  if (keys.length === 0) throw new Error("Google returned no signing keys.");

  jwksCache = { keys, expiresAt: now + Math.max(60, maxAgeSeconds(response)) * 1000 };
  return keys;
}

export function clearGoogleJwksCache() {
  jwksCache = null;
}

async function exchangeGoogleCode(options: {
  code: string;
  config: GoogleConfig;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): Promise<GoogleOutcome<string>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: options.code,
      client_id: options.config.clientId,
      client_secret: options.config.clientSecret,
      redirect_uri: options.redirectUri,
      grant_type: "authorization_code",
    }),
  });
  if (!response.ok) return invalid("Google sign-in failed. Try again.");

  const body = (await response.json()) as { id_token?: string };
  if (typeof body.id_token !== "string" || !body.id_token) {
    return invalid("Google did not return an identity token.");
  }
  return { ok: true, value: body.id_token };
}

/** Trades the one-time code for a token and returns the verified Google profile. */
export async function completeGoogleSignIn(options: {
  code: string;
  config: GoogleConfig;
  redirectUri: string;
  fetchImpl?: typeof fetch;
  jwks?: Jwk[];
}): Promise<GoogleOutcome<GoogleProfile>> {
  try {
    const exchanged = await exchangeGoogleCode(options);
    if (!exchanged.ok) return exchanged;

    let jwks = options.jwks ?? (await fetchGoogleJwks(options.fetchImpl));
    let result = verifyGoogleIdToken(exchanged.value, { clientId: options.config.clientId, jwks });
    // Google rotated its keys since the cache was filled: refetch once and retry.
    if (!result.ok && result.reason === "unknown_key" && !options.jwks) {
      clearGoogleJwksCache();
      jwks = await fetchGoogleJwks(options.fetchImpl, { force: true });
      result = verifyGoogleIdToken(exchanged.value, { clientId: options.config.clientId, jwks });
    }
    return result;
  } catch {
    return invalid("Google sign-in failed. Try again.");
  }
}

function isDuplicate(error: unknown): boolean {
  return (
    (error as { code?: string }).code === "23505" ||
    (error instanceof Error &&
      (error.message.includes("duplicate key value violates unique constraint") ||
        error.message.includes("UNIQUE constraint failed")))
  );
}

type StoredGoogleAccount = GoogleAccount & {
  google_sub: string | null;
  email_verified_at: string | null;
};

/**
 * An unverified password sign-up never proved ownership of its email address.
 * When Google proves it instead, the verified identity takes over the account:
 * the unverified password is removed, the role is reset to the requested one,
 * and pending verification and reset links are cancelled. The squatter's
 * password can no longer sign in.
 */
async function takeOverUnverifiedAccount(
  db: Db,
  existing: GoogleAccount,
  profile: GoogleProfile,
  requestedRole: "renter" | "owner",
): Promise<GoogleAccount> {
  const role = requestedRole === "owner" ? "owner" : "renter";
  const name = profile.name.trim().slice(0, NAME_MAX_LENGTH) || existing.name;
  await db.transaction(async () => {
    await db
      .prepare(
        `UPDATE users
         SET name = ?, password_hash = ?, role = ?, google_sub = ?,
             email_verified_at = datetime('now'), session_version = session_version + 1
         WHERE id = ?`,
      )
      .run(name, OAUTH_ONLY_PASSWORD, role, profile.sub, existing.id);
    await db
      .prepare("UPDATE email_verifications SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL")
      .run(existing.id);
    await db
      .prepare("UPDATE password_resets SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL")
      .run(existing.id);
  });
  await clearThrottle(db, [loginEmailKey(existing.email)]);
  return { id: existing.id, name, email: existing.email, role };
}

/**
 * Finds the account for a verified Google profile.
 *
 * - An account already linked to this Google id signs in.
 * - A verified account with the same email is linked and keeps its role and password.
 * - An unverified password account with the same email is taken over and its
 *   unverified password, role and pending links are removed.
 * - Otherwise a new verified account is created with no usable password.
 */
export async function signInWithGoogle(
  db: Db,
  profile: GoogleProfile,
  requestedRole: "renter" | "owner" = "renter",
): Promise<GoogleOutcome<GoogleAccount>> {
  const email = profile.email.trim().toLowerCase();
  if (!email || email.length > EMAIL_MAX_LENGTH) {
    return invalid("Google sign-in returned an invalid email address.");
  }

  const bySub = await db
    .prepare("SELECT id, name, email, role, email_verified_at FROM users WHERE google_sub = ?")
    .get<GoogleAccount & { email_verified_at: string | null }>(profile.sub);
  if (bySub) {
    if (!bySub.email_verified_at) {
      await db
        .prepare("UPDATE users SET email_verified_at = datetime('now') WHERE id = ? AND email_verified_at IS NULL")
        .run(bySub.id);
    }
    return {
      ok: true,
      value: { id: bySub.id, name: bySub.name, email: bySub.email, role: bySub.role },
    };
  }

  const byEmail = await db
    .prepare(
      "SELECT id, name, email, role, google_sub, email_verified_at FROM users WHERE lower(email) = lower(?)",
    )
    .get<StoredGoogleAccount>(email);
  if (byEmail) {
    if (!byEmail.email_verified_at) {
      return {
        ok: true,
        value: await takeOverUnverifiedAccount(db, byEmail, profile, requestedRole),
      };
    }
    if (byEmail.google_sub && byEmail.google_sub !== profile.sub) {
      return invalid("That email is already linked to a different Google account.");
    }
    if (!byEmail.google_sub) {
      await db.prepare("UPDATE users SET google_sub = ? WHERE id = ?").run(profile.sub, byEmail.id);
    }
    return {
      ok: true,
      value: { id: byEmail.id, name: byEmail.name, email: byEmail.email, role: byEmail.role },
    };
  }

  const role = requestedRole === "owner" ? "owner" : "renter";
  const name = profile.name.trim().slice(0, NAME_MAX_LENGTH) || "Guest";
  try {
    const created = await db
      .prepare(
        `INSERT INTO users (name, email, password_hash, role, google_sub, email_verified_at)
         VALUES (?, ?, ?, ?, ?, datetime('now')) RETURNING id`,
      )
      .run(name, email, OAUTH_ONLY_PASSWORD, role, profile.sub);
    return { ok: true, value: { id: created.lastInsertRowid, name, email, role } };
  } catch (error) {
    if (!isDuplicate(error)) throw error;
    // A parallel callback created the account first; use the row it wrote.
    const linked = await db
      .prepare("SELECT id, name, email, role FROM users WHERE google_sub = ?")
      .get<GoogleAccount>(profile.sub);
    if (linked) return { ok: true, value: linked };
    const raced = await db
      .prepare(
        "SELECT id, name, email, role, google_sub, email_verified_at FROM users WHERE lower(email) = lower(?)",
      )
      .get<StoredGoogleAccount>(email);
    if (raced) {
      if (!raced.email_verified_at) {
        return {
          ok: true,
          value: await takeOverUnverifiedAccount(db, raced, profile, requestedRole),
        };
      }
      if (raced.google_sub && raced.google_sub !== profile.sub) {
        return invalid("That email is already linked to a different Google account.");
      }
      if (!raced.google_sub) {
        await db.prepare("UPDATE users SET google_sub = ? WHERE id = ?").run(profile.sub, raced.id);
      }
      return {
        ok: true,
        value: { id: raced.id, name: raced.name, email: raced.email, role: raced.role },
      };
    }
    throw error;
  }
}
