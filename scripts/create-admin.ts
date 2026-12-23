import { openDb } from "../src/lib/db";
import { hashPassword } from "../src/lib/password";

/**
 * Creates the first administrator on a real database, or resets an existing
 * account's password and gives it the admin role. The demo seed is never used
 * here, so this is safe to run on the production database.
 *
 *   ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-password' npm run create-admin
 */
const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD ?? "";
const name = process.env.ADMIN_NAME?.trim() || "Platform admin";

if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error("Set ADMIN_EMAIL to the administrator's email address.");
  process.exit(1);
}

if (password.length < 8) {
  console.error("Set ADMIN_PASSWORD to at least 8 characters.");
  process.exit(1);
}

async function main() {
  const db = await openDb({ seedDemo: false });
  try {
    const existing = await db
      .prepare("SELECT id FROM users WHERE lower(email) = lower(?)")
      .get<{ id: number }>(email);

    if (existing) {
      await db
        .prepare(
          "UPDATE users SET role = 'admin', password_hash = ?, email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?",
        )
        .run(hashPassword(password), existing.id);
      console.log(`Updated ${email}: admin role and a new password.`);
    } else {
      await db
        .prepare(
          "INSERT INTO users (name, email, password_hash, role, email_verified_at) VALUES (?, ?, ?, 'admin', datetime('now'))",
        )
        .run(name, email, hashPassword(password));
      console.log(`Created admin ${email}.`);
    }
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
