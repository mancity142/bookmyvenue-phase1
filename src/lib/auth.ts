import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createHmac, timingSafeEqual } from "node:crypto";
import { cache } from "react";
import { getDb } from "./db";
import { PASSWORD_MAX_LENGTH, verifyPassword } from "./password";

const COOKIE_NAME = "bmv_session";
const SESSION_DAYS = 30;
/**
 * Real deployments must set their own `SESSION_SECRET`. The development default is
 * only for local runs, so a production server never signs cookies with a known key.
 */
function sessionSecret(): string {
  const secret = process.env.SESSION_SECRET?.trim();
  if (secret) return secret;
  if (process.env.NODE_ENV === "production") {
    throw new Error("SESSION_SECRET must be set in production.");
  }
  return "bookmyvenue-dev-secret";
}

export type Role = "renter" | "owner" | "admin";

export type SessionUser = {
  id: number;
  name: string;
  email: string;
  role: Role;
};

function sign(payload: string): string {
  return createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
}

export async function createSession(userId: number) {
  const row = await (await getDb())
    .prepare("SELECT session_version FROM users WHERE id = ?")
    .get<{ session_version: number }>(userId);
  const payload = Buffer.from(
    JSON.stringify({
      uid: userId,
      exp: Date.now() + SESSION_DAYS * 86_400_000,
      // Bumped by password changes and "sign out everywhere" to revoke old cookies.
      sv: row?.session_version ?? 0,
    }),
  ).toString("base64url");

  const store = await cookies();
  store.set(COOKIE_NAME, `${payload}.${sign(payload)}`, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_DAYS * 86_400,
  });
}

export async function destroySession() {
  const store = await cookies();
  store.delete(COOKIE_NAME);
}

export const getCurrentUser = cache(async (): Promise<SessionUser | null> => {
  const store = await cookies();
  const raw = store.get(COOKIE_NAME)?.value;
  if (!raw) return null;

  const [payload, signature] = raw.split(".");
  if (!payload || !signature) return null;

  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  let parsed: { uid?: number; exp?: number; sv?: number };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString());
  } catch {
    return null;
  }
  if (!parsed.uid || !parsed.exp || parsed.exp < Date.now()) return null;

  const user = await (await getDb())
    .prepare("SELECT id, name, email, role, session_version FROM users WHERE id = ?")
    .get<SessionUser & { session_version: number }>(parsed.uid);
  if (!user) return null;
  // Cookies issued before a password change or "sign out everywhere" carry an older version.
  if ((parsed.sv ?? 0) !== user.session_version) return null;

  return { id: user.id, name: user.name, email: user.email, role: user.role };
});

/** Invalidates every existing session cookie for one user by bumping the stored version. */
export async function revokeSessions(userId: number) {
  await (await getDb())
    .prepare("UPDATE users SET session_version = session_version + 1 WHERE id = ?")
    .run(userId);
}

export async function requireUser(role?: Role, returnTo = "/dashboard"): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(returnTo)}`);
  if (role && user.role !== role) {
    redirect(homeFor(user.role));
  }
  return user;
}

export function homeFor(role: Role): string {
  if (role === "admin") return "/admin";
  if (role === "owner") return "/owner";
  return "/venues";
}

export async function authenticate(email: string, password: string): Promise<SessionUser | null> {
  if (password.length > PASSWORD_MAX_LENGTH) return null;
  const row = await (await getDb())
    .prepare("SELECT id, name, email, role, password_hash FROM users WHERE lower(email) = lower(?)")
    .get<SessionUser & { password_hash: string }>(email.trim());

  if (!row || !verifyPassword(password, row.password_hash)) return null;
  return { id: row.id, name: row.name, email: row.email, role: row.role };
}
