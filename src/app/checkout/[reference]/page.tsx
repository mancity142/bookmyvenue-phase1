import Link from "next/link";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { payDepositAction } from "@/app/actions";
import RazorpayCheckoutButton from "@/components/RazorpayCheckoutButton";
import { requireUser } from "@/lib/auth";
import { CHECKOUT_PATH, getCheckoutView } from "@/lib/checkout";
import { getDb } from "@/lib/db";
import { formatDate, formatPrice, slotLabel } from "@/lib/format";
import { ensureRazorpayOrder, type RazorpayCheckoutOrder } from "@/lib/razorpay";
import { ensureStripeSession, siteBaseUrl, type StripeCheckoutOrder } from "@/lib/stripe";

export const dynamic = "force-dynamic";

export const metadata = { title: "Deposit checkout" };

type Props = {
  params: Promise<{ reference: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

/**
 * The guest's deposit page. It shows what the request costs, what the 25% deposit
 * is, and (for the demo provider) settles it through the same handler the signed
 * webhook route uses. A real provider links out to its hosted checkout instead.
 */
export default async function CheckoutPage({ params, searchParams }: Props) {
  const { reference } = await params;
  const query = await searchParams;
  const user = await requireUser(undefined, `${CHECKOUT_PATH}/${reference}`);

  const db = await getDb();
  const view = await getCheckoutView(db, reference);
  if (!view) notFound();
  if (view.renterId !== user.id) redirect("/dashboard");
  if (user.role !== "renter") redirect("/owner");

  const paid = one(query.paid) !== "";
  const error = one(query.error);

  // A Razorpay deposit needs one gateway order; reopening the page reuses it.
  let razorpay: RazorpayCheckoutOrder | null = null;
  let razorpayError = "";
  if (view.status === "open" && view.provider === "razorpay") {
    const order = await ensureRazorpayOrder(db, { groupId: view.groupId });
    if (order.ok) razorpay = order.value;
    else razorpayError = order.message;
  }

  // A Stripe deposit needs one Checkout Session; reopening the page reuses an open one.
  let stripe: StripeCheckoutOrder | null = null;
  let stripeError = "";
  if (view.status === "open" && view.provider === "stripe") {
    const requestHeaders = await headers();
    const session = await ensureStripeSession(db, {
      groupId: view.groupId,
      baseUrl: siteBaseUrl(requestHeaders),
    });
    if (session.ok) stripe = session.value;
    else stripeError = session.message;
  }

  return (
    <div className="wrap section">
      <span className="eyebrow">Deposit checkout</span>
      <h1 style={{ marginBottom: "0.4rem" }}>Confirm your deposit</h1>
      <p className="muted">
        The remaining balance is settled with the venue. This page only collects the 25% deposit
        that holds your slots.
      </p>

      {paid && (
        <div className="alert alert--success">Deposit received. The venue has been notified.</div>
      )}
      {error && <div className="alert alert--error">{error}</div>}

      <div className="split" style={{ alignItems: "flex-start", gap: "2rem", marginTop: "2rem" }}>
        <div className="panel" style={{ flex: "1 1 420px" }}>
          <div className="row" style={{ gap: "0.9rem" }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="thumb" src={view.venue.image} alt="" />
            <div>
              <Link href={`/venues/${view.venue.slug}`} style={{ fontWeight: 600 }}>
                {view.venue.name}
              </Link>
              <div className="small muted">{view.venue.city}</div>
            </div>
          </div>

          <hr className="divider" />

          <dl className="small" style={{ display: "grid", gap: "0.55rem", margin: 0 }}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <dt className="muted">Date</dt>
              <dd style={{ margin: 0 }}>{formatDate(view.date)}</dd>
            </div>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <dt className="muted">Slots</dt>
              <dd style={{ margin: 0 }}>{view.slots.map(slotLabel).join(" + ")}</dd>
            </div>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <dt className="muted">Guests</dt>
              <dd style={{ margin: 0 }}>{view.guests}</dd>
            </div>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <dt className="muted">Booking total</dt>
              <dd style={{ margin: 0 }}>{formatPrice(view.total)}</dd>
            </div>
          </dl>
        </div>

        <div className="panel" style={{ flex: "1 1 300px" }}>
          <div className="stat__label">Deposit due</div>
          <div className="stat__value" style={{ marginBottom: "1rem" }}>
            {formatPrice(view.amount)}
          </div>

          {view.status === "paid" ? (
            <>
              <div className="notice">This deposit is already paid.</div>
              <Link
                href="/dashboard"
                className="button button--block"
                style={{ marginTop: "1rem" }}
              >
                Back to my bookings
              </Link>
            </>
          ) : view.status === "refunded" ? (
            <div className="notice">This deposit has been refunded.</div>
          ) : view.provider === "demo" ? (
            <>
              <form action={payDepositAction}>
                <input type="hidden" name="reference" value={view.reference} />
                <button type="submit" className="button button--accent button--block">
                  Pay {formatPrice(view.amount)} (demo)
                </button>
              </form>
              <p className="small muted" style={{ margin: "0.9rem 0 0" }}>
                Demo provider: no card is charged. The payment is recorded as a signed
                <code> payment.succeeded </code>delivery, exactly as a real provider would send it.
              </p>
            </>
          ) : view.provider === "razorpay" ? (
            razorpay ? (
              <>
                <RazorpayCheckoutButton
                  keyId={razorpay.keyId}
                  orderId={razorpay.orderId}
                  amount={razorpay.amount}
                  name="BookMyVenue"
                  description={`Deposit for ${view.venue.name}`}
                  reference={view.reference}
                />
                <p className="small muted" style={{ margin: "0.9rem 0 0" }}>
                  You will pay {formatPrice(view.amount)} on Razorpay&apos;s secure checkout.
                  The deposit is confirmed here as soon as Razorpay&apos;s signed webhook arrives.
                </p>
              </>
            ) : (
              <div className="notice">
                {razorpayError || "Razorpay checkout is not available right now."}
              </div>
            )
          ) : view.provider === "stripe" ? (
            stripe ? (
              <>
                <a href={stripe.url} className="button button--accent button--block">
                  Pay {formatPrice(view.amount)} with Stripe
                </a>
                <p className="small muted" style={{ margin: "0.9rem 0 0" }}>
                  You will pay {formatPrice(view.amount)} on Stripe&apos;s secure checkout.
                  The deposit is confirmed here as soon as Stripe&apos;s signed webhook arrives.
                </p>
              </>
            ) : (
              <div className="notice">
                {stripeError || "Stripe checkout is not available right now."}
              </div>
            )
          ) : view.url ? (
            <>
              <a href={view.url} className="button button--accent button--block">
                Continue to payment
              </a>
              <p className="small muted" style={{ margin: "0.9rem 0 0" }}>
                You will pay {formatPrice(view.amount)} with {view.provider}. The deposit is
                confirmed here as soon as the provider&apos;s signed webhook arrives.
              </p>
            </>
          ) : (
            <div className="notice">
              Online checkout is not configured for this server. Set{" "}
              <code>PAYMENT_CHECKOUT_URL</code> to the provider&apos;s hosted checkout link.
            </div>
          )}

          <p className="small muted" style={{ margin: "1.1rem 0 0" }}>
            Reference <code>{view.reference}</code>
          </p>
        </div>
      </div>
    </div>
  );
}
