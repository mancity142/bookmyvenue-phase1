import type { Db } from "./db";
import { clearThrottle, loginEmailKey } from "./login-throttle";
import { hashPassword, OAUTH_ONLY_PASSWORD, verifyPassword } from "./password";
import { validateNewPassword, type Result } from "./rules";

/**
 * Account security reads and writes: what sign-in methods an account has, and
 * changing or adding a password. Every password change bumps `session_version`,
 * which invalidates all older session cookies.
 */

export type AccountSecurity = {
  id: number;
  name: string;
  email: string;
  role: "renter" | "owner" | "admin";
  password_hash: string;
  google_sub: string | null;
  created_at: string;
  /** True when the account has a real password, not the Google-only placeholder. */
  hasPassword: boolean;
  googleLinked: boolean;
  emailVerified: boolean;
};

export async function getAccountSecurity(db: Db, userId: number): Promise<AccountSecurity | null> {
  const row = await db
    .prepare(
      `SELECT id, name, email, role, password_hash, google_sub, created_at, email_verified_at
       FROM users WHERE id = ?`,
    )
    .get<Omit<AccountSecurity, "hasPassword" | "googleLinked" | "emailVerified"> & { email_verified_at: string | null }>(userId);
  if (!row) return null;
  const { email_verified_at, ...account } = row;
  return {
    ...account,
    hasPassword: row.password_hash !== OAUTH_ONLY_PASSWORD,
    googleLinked: Boolean(row.google_sub),
    emailVerified: Boolean(email_verified_at),
  };
}

export type PasswordChange = {
  /** Required when the account already has a password. */
  currentPassword?: string;
  newPassword: string;
};

export type PasswordChangeValue = { setFirstPassword: boolean };

/**
 * Changes the signed-in user's password. An account created through Google has
 * no password to confirm, so it can set one without the current password.
 * Other devices are signed out by bumping the session version; the caller then
 * issues a fresh session for the current device.
 */
export async function changePassword(
  db: Db,
  userId: number,
  input: PasswordChange,
): Promise<Result<PasswordChangeValue>> {
  const row = await db
    .prepare("SELECT id, email, password_hash FROM users WHERE id = ?")
    .get<{ id: number; email: string; password_hash: string }>(userId);
  if (!row) return { ok: false, message: "Account not found." };

  const valid = validateNewPassword(input.newPassword);
  if (!valid.ok) return invalid(valid.message);

  const hasPassword = row.password_hash !== OAUTH_ONLY_PASSWORD;
  if (hasPassword) {
    if (!input.currentPassword || !verifyPassword(input.currentPassword, row.password_hash)) {
      return invalid("Current password is incorrect.");
    }
    if (verifyPassword(input.newPassword, row.password_hash)) {
      return invalid("Choose a password different from your current one.");
    }
  }

  await db.transaction(async () => {
    await db
      .prepare(
        "UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?",
      )
      .run(hashPassword(input.newPassword), userId);
    // A password change also lifts any sign-in lockout on the account.
    await clearThrottle(db, [loginEmailKey(row.email)]);
  });

  return { ok: true, value: { setFirstPassword: !hasPassword } };
}

function invalid(message: string): Result<PasswordChangeValue> {
  return { ok: false, message };
}
