import { getDb } from "../src/lib/db";
import { payoutProviderName, transferDuePayouts } from "../src/lib/payouts";

/**
 * One sweep for a scheduler. Payouts become due once the booking date has passed.
 * With `PAYOUT_PROVIDER=demo` (the default) they settle locally; with
 * `PAYOUT_PROVIDER=razorpayx` each due payout is sent through the RazorpayX Payouts
 * API and a failed transfer stays pending with its error recorded.
 */
async function main() {
  const provider = payoutProviderName();
  const db = await getDb();
  try {
    const summary = await transferDuePayouts(db, {});

    console.log(
      `Provider: ${provider}. Due: ${summary.due}. Sent: ${summary.sent}. ` +
        `Failed: ${summary.failed}. Skipped: ${summary.skipped}.`,
    );
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
