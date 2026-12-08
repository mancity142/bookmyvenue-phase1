import { getDb } from "../src/lib/db";
import { settleDuePayouts } from "../src/lib/payouts";
import { paymentProviderName } from "../src/lib/payments";

/**
 * One sweep for a scheduler. Payouts become due once the booking date has passed;
 * the demo provider settles them locally, while any other provider reports what
 * an operator still has to transfer through its payout API.
 */
const provider = paymentProviderName();
const sweep = settleDuePayouts(getDb(), { provider });

console.log(
  provider === "demo"
    ? `Provider: demo. Due: ${sweep.due}. Settled: ${sweep.settled}.`
    : `Provider: ${provider}. Due: ${sweep.due}. Settled locally: ${sweep.settled}. ` +
        "Transfers must be made through the provider's payout API.",
);
