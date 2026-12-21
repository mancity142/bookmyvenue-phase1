import { getDb } from "../src/lib/db";
import { expireStaleHolds, holdWindowHours } from "../src/lib/expiry";

/**
 * One sweep for a scheduler (cron, a platform timer, a CI smoke job). The booking and
 * answering paths already sweep lazily; this makes expired requests visible to the
 * dashboards even when nobody is booking.
 */
async function main() {
  const db = await getDb();
  try {
    const sweep = await expireStaleHolds(db);
    console.log(
      `Hold window: ${holdWindowHours()}h. Released ${sweep.expired} row(s) across ` +
        `${sweep.groups} request(s); refunded ${sweep.refunded} deposit(s).`,
    );
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
