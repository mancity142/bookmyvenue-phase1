import Link from "next/link";
import {
  markNotificationsReadAction,
  respondToBookingAction,
  savePayoutAccountAction,
  saveWhatsappPhoneAction,
} from "@/app/actions";
import StatusBadge from "@/components/StatusBadge";
import { requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatDate, formatPrice, formatShortDate, slotLabel } from "@/lib/format";
import { getWhatsappPhone, listNotifications, unreadNotificationCount } from "@/lib/notifications";
import { getPayoutAccount, listPayouts, payoutSummary, type Payout } from "@/lib/payouts";
import { venuePricingForecast } from "@/lib/pricing";
import { assessBookingRisk, type RiskAssessment } from "@/lib/trust";
import {
  getOwnerBookings,
  getOwnerVenues,
  groupBookings,
  type BookingGroup,
} from "@/lib/queries";

export const dynamic = "force-dynamic";

export const metadata = { title: "Owner studio" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

function slotsLabel(group: BookingGroup): string {
  return group.slots.map(slotLabel).join(" + ");
}

/** Short excerpt of the newest guest review, shown on the owner's venue card. */
function reviewExcerpt(text: string, max = 120): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function payoutForGroup(group: BookingGroup, payouts: Map<number, Payout>) {
  const rows = group.bookings
    .map((booking) => payouts.get(booking.id))
    .filter((payout): payout is Payout => Boolean(payout));
  const amount = rows.reduce((total, payout) => total + payout.amount, 0);
  const status = rows.some((payout) => payout.status === "pending")
    ? "Pending"
    : rows.some((payout) => payout.status === "paid")
      ? "Paid out"
      : "—";
  return { amount, status };
}

function depositLabel(group: BookingGroup): string {
  if (group.payment_status === "paid" && group.deposit) {
    return `${formatPrice(group.deposit)} received`;
  }
  if (group.payment_status === "refunded") return "Refunded";
  if (group.payment_status === "authorised" && group.deposit) {
    return `${formatPrice(group.deposit)} pending`;
  }
  return "—";
}

/** Risk note shown beside a request so the owner can decide how to answer. */
function RiskNote({ risk }: { risk: RiskAssessment | undefined }) {
  if (!risk || risk.band === "low") return null;
  return (
    <div className="row" style={{ gap: "0.4rem", marginTop: "0.45rem", flexWrap: "wrap" }}>
      <span className={`badge ${risk.band === "high" ? "badge--cancelled" : "badge--pending"}`}>
        {risk.band === "high" ? "High risk" : "Medium risk"}
      </span>
      <span className="small muted">
        Risk {risk.score}/100 · {risk.reasons.slice(0, 2).join(" · ")}
      </span>
    </div>
  );
}

export default async function OwnerPage({ searchParams }: Props) {
  const user = await requireUser("owner", "/owner");
  const query = await searchParams;

  const venues = await getOwnerVenues(user.id);
  const groups = groupBookings(await getOwnerBookings(user.id));
  const requests = groups.filter((group) => group.status === "pending");
  const confirmed = groups.filter((group) => group.status === "confirmed");
  const revenue = confirmed.reduce((total, group) => total + group.total, 0);
  const deposits = confirmed.reduce(
    (total, group) => total + (group.payment_status === "paid" ? group.deposit : 0),
    0,
  );
  const live = venues.filter((venue) => venue.status === "approved").length;
  const db = await getDb();
  const notices = await listNotifications(db, user.id);
  const unread = await unreadNotificationCount(db, user.id);
  const whatsappPhone = await getWhatsappPhone(db, user.id);
  const payouts = await listPayouts(db, user.id);
  const payoutTotals = await payoutSummary(db, user.id);
  const payoutAccount = await getPayoutAccount(db, user.id);
  const payoutsByBooking = new Map(payouts.map((payout) => [payout.booking_id, payout]));

  const now = new Date();
  const pricing = await Promise.all(
    venues.map(async (venue) => ({ venue, forecast: await venuePricingForecast(db, venue, now, 3) })),
  );
  const risks = new Map<string, RiskAssessment>();
  for (const group of requests) {
    if (!group.renter_id) continue;
    risks.set(
      group.id,
      await assessBookingRisk(
        db,
        {
          groupId: group.id,
          renterId: group.renter_id,
          createdAt: group.created_at,
          date: group.date,
          total: group.total,
          status: group.status,
          paymentStatus: group.payment_status,
        },
        now,
      ),
    );
  }

  return (
    <div className="wrap section">
      <div className="split">
        <div>
          <span className="eyebrow">Owner studio</span>
          <h1 style={{ marginBottom: "0.4rem" }}>{user.name.split(" ")[0]}&apos;s spaces</h1>
          <p className="muted" style={{ margin: 0 }}>
            Publish listings, answer requests and keep an eye on your calendar.
          </p>
        </div>
        <Link href="/owner/venues/new" className="button button--accent">
          + Add a venue
        </Link>
      </div>

      {one(query.submitted) && (
        <div className="alert alert--success" style={{ marginTop: "1.5rem" }}>
          Listing submitted. A moderator will review it before it goes live.
        </div>
      )}
      {one(query.answered) && (
        <div className="alert alert--success" style={{ marginTop: "1.5rem" }}>
          Response saved — the guest can see the updated status.
        </div>
      )}
      {one(query.whatsapp) && (
        <div className="alert alert--success" style={{ marginTop: "1.5rem" }}>
          WhatsApp number saved.
        </div>
      )}
      {one(query.payoutDetails) && (
        <div className="alert alert--success" style={{ marginTop: "1.5rem" }}>
          Payout details saved.
        </div>
      )}
      {one(query.error) && (
        <div className="alert alert--error" style={{ marginTop: "1.5rem" }}>
          {one(query.error)}
        </div>
      )}

      <div className="stats" style={{ margin: "1.75rem 0 2.25rem" }}>
        <div className="stat">
          <div className="stat__label">Live listings</div>
          <div className="stat__value">
            {live} <small>of {venues.length}</small>
          </div>
        </div>
        <div className="stat">
          <div className="stat__label">Awaiting your reply</div>
          <div className="stat__value">{requests.length}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Confirmed bookings</div>
          <div className="stat__value">{confirmed.length}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Confirmed revenue</div>
          <div className="stat__value">{formatPrice(revenue)}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Deposits collected</div>
          <div className="stat__value">{formatPrice(deposits)}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Payout pending</div>
          <div className="stat__value">{formatPrice(payoutTotals.pending)}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Paid out</div>
          <div className="stat__value">{formatPrice(payoutTotals.paid)}</div>
        </div>
      </div>

      <section style={{ marginBottom: "2.5rem" }}>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Notifications</h2>
          <span className="small muted">
            {unread === 0 ? "All read" : `${unread} unread`}
          </span>
        </div>

        <form action={saveWhatsappPhoneAction} className="panel" style={{ marginBottom: "1rem" }}>
          <div
            className="row"
            style={{ gap: "0.75rem", alignItems: "flex-end", flexWrap: "wrap" }}
          >
            <label className="field" style={{ margin: 0, flex: "1 1 16rem" }}>
              <span>WhatsApp number for alerts (with country code)</span>
              <input
                name="whatsappPhone"
                type="tel"
                defaultValue={whatsappPhone ?? ""}
                placeholder="+91 98765 43210"
              />
            </label>
            <button type="submit" className="button button--ghost button--small">
              Save number
            </button>
          </div>
        </form>

        {notices.length === 0 ? (
          <div className="notice">
            Nothing yet. A guest request for one of your spaces shows up here.
          </div>
        ) : (
          <div className="panel panel--flush">
            <ul className="inbox">
              {notices.map((notice) => (
                <li
                  key={notice.id}
                  className={
                    notice.read_at ? "inbox__item" : "inbox__item inbox__item--unread"
                  }
                >
                  <div className="row" style={{ justifyContent: "space-between", gap: "0.75rem" }}>
                    <strong className="small">{notice.subject}</strong>
                    <span className="small muted nowrap">
                      {formatShortDate(notice.created_at.slice(0, 10))}
                    </span>
                  </div>
                  <p className="small muted" style={{ margin: "0.25rem 0 0" }}>
                    {notice.body}
                  </p>
                </li>
              ))}
            </ul>
            {unread > 0 && (
              <form action={markNotificationsReadAction} className="inbox__foot">
                <button type="submit" className="button button--ghost button--small">
                  Mark all as read
                </button>
              </form>
            )}
          </div>
        )}
      </section>

      <section style={{ marginBottom: "2.5rem" }}>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Smart pricing</h2>
          <span className="small muted">Next open days · guidance only</span>
        </div>
        <p className="small muted" style={{ marginTop: "-0.3rem" }}>
          Suggested rates from weekday, season, lead time, local demand and auspicious wedding
          dates. Bookings still use your listed price; raise or lower it on the edit page when a
          suggestion looks right.
        </p>
        {pricing.every((entry) => entry.forecast.length === 0) ? (
          <div className="notice">Add a venue and open days to see pricing suggestions.</div>
        ) : (
          <div className="grid">
            {pricing
              .filter((entry) => entry.forecast.length > 0)
              .map(({ venue, forecast }) => (
                <div className="panel" key={venue.id}>
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: "0.6rem" }}>
                    <strong>{venue.name}</strong>
                    <span className="small muted">
                      Listed at {formatPrice(venue.price)} / slot
                    </span>
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Suggested</th>
                          <th>Change</th>
                          <th>Why</th>
                        </tr>
                      </thead>
                      <tbody>
                        {forecast.map((suggestion) => (
                          <tr key={suggestion.date}>
                            <td className="nowrap">{formatShortDate(suggestion.date)}</td>
                            <td className="nowrap">{formatPrice(suggestion.suggestedPrice)}</td>
                            <td className="nowrap">
                              {suggestion.changePercent > 0 ? "+" : ""}
                              {suggestion.changePercent}%
                            </td>
                            <td className="small muted">
                              {suggestion.reasons.slice(0, 2).join(" · ") || "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ))}
          </div>
        )}
      </section>

      <section style={{ marginBottom: "2.5rem" }}>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Payout details</h2>
          <span className="small muted">
            {payoutAccount
              ? payoutAccount.method === "bank"
                ? `Bank account ending ${payoutAccount.account_number?.slice(-4) ?? ""}`
                : `UPI · ${payoutAccount.upi_id ?? ""}`
              : "Not saved yet"}
          </span>
        </div>
        <p className="small muted" style={{ marginTop: "-0.3rem" }}>
          Where the platform sends your payout. Bank and UPI details are validated on the server;
          a payout with no saved details stays pending.
        </p>
        <form action={savePayoutAccountAction} className="panel">
          <div className="form-grid">
            <div className="form-grid form-grid--two">
              <label className="field">
                <span>Payout method</span>
                <select name="method" defaultValue={payoutAccount?.method ?? "bank"}>
                  <option value="bank">Bank account</option>
                  <option value="upi">UPI ID</option>
                </select>
              </label>
              <label className="field">
                <span>Account holder name</span>
                <input
                  name="holderName"
                  required
                  minLength={2}
                  defaultValue={payoutAccount?.holder_name ?? ""}
                />
              </label>
            </div>
            <div className="form-grid form-grid--two">
              <label className="field">
                <span>Phone with country code</span>
                <input
                  name="phone"
                  required
                  placeholder="+91 98765 43210"
                  defaultValue={payoutAccount?.phone ? `+${payoutAccount.phone}` : ""}
                />
              </label>
              <label className="field">
                <span>UPI ID (for UPI payouts)</span>
                <input
                  name="upiId"
                  placeholder="name@bank"
                  defaultValue={payoutAccount?.upi_id ?? ""}
                />
              </label>
            </div>
            <div className="form-grid form-grid--two">
              <label className="field">
                <span>Bank account number (for bank payouts)</span>
                <input
                  name="accountNumber"
                  inputMode="numeric"
                  placeholder="50100234567890"
                  defaultValue={payoutAccount?.account_number ?? ""}
                />
              </label>
              <label className="field">
                <span>IFSC code (for bank payouts)</span>
                <input
                  name="ifsc"
                  placeholder="HDFC0001234"
                  defaultValue={payoutAccount?.ifsc ?? ""}
                />
              </label>
            </div>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="submit" className="button button--accent button--small">
                Save payout details
              </button>
            </div>
          </div>
        </form>
      </section>

      <section style={{ marginBottom: "2.5rem" }}>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Booking requests</h2>
          <span className="small muted">{requests.length} pending</span>
        </div>

        {requests.length === 0 ? (
          <div className="notice">No pending requests. New guest requests will show up here.</div>
        ) : (
          <div className="grid">
            {requests.map((group) => (
              <div className="panel" key={group.id}>
                <div className="split" style={{ alignItems: "flex-start" }}>
                  <div>
                    <div className="row" style={{ gap: "0.65rem" }}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img className="thumb" src={group.venue_image} alt="" />
                      <div>
                        <strong>{group.venue_name}</strong>
                        <div className="small muted">
                          {formatDate(group.date)} · {slotsLabel(group)}
                        </div>
                      </div>
                    </div>
                    <p className="small" style={{ margin: "0.9rem 0 0.25rem" }}>
                      <strong>{group.renter_name}</strong> ({group.renter_email}) · {group.guests}{" "}
                      guests · <strong>{formatPrice(group.total)}</strong>
                      <span className="muted"> · {group.slots.length} slot{group.slots.length === 1 ? "" : "s"}</span>
                    </p>
                    {group.note && <p className="small muted" style={{ margin: 0 }}>“{group.note}”</p>}
                    <RiskNote risk={risks.get(group.id)} />
                  </div>
                  <div className="row" style={{ gap: "0.5rem" }}>
                    <form action={respondToBookingAction}>
                      <input type="hidden" name="bookingId" value={group.bookings[0].id} />
                      <input type="hidden" name="decision" value="accept" />
                      <button type="submit" className="button button--small">
                        Accept
                      </button>
                    </form>
                    <form action={respondToBookingAction}>
                      <input type="hidden" name="bookingId" value={group.bookings[0].id} />
                      <input type="hidden" name="decision" value="decline" />
                      <button type="submit" className="button button--danger button--small">
                        Decline
                      </button>
                    </form>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section style={{ marginBottom: "2.5rem" }}>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Your venues</h2>
          <Link href="/owner/venues/new" className="button button--ghost button--small">
            Add another
          </Link>
        </div>

        {venues.length === 0 ? (
          <div className="empty">
            <h3>You have not listed a space yet</h3>
            <p>Add your first venue — it takes about two minutes and goes live after moderation.</p>
            <Link href="/owner/venues/new" className="button">
              Add a venue
            </Link>
          </div>
        ) : (
          <div className="grid grid--venues">
            {venues.map((venue) => (
              <article className="panel panel--flush" key={venue.id}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={venue.image} alt="" style={{ width: "100%", aspectRatio: "16/9", objectFit: "cover" }} />
                <div style={{ padding: "1rem 1.1rem 1.2rem" }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <strong>{venue.name}</strong>
                    <StatusBadge status={venue.status} />
                  </div>
                  <div className="small muted" style={{ margin: "0.2rem 0 0.7rem" }}>
                    {venue.city} · up to {venue.capacity} guests
                  </div>
                  {venue.review_count > 0 && (
                    <div className="small muted" style={{ margin: "-0.4rem 0 0.7rem" }}>
                      <span className="rating">
                        <span>★</span>
                        {venue.rating !== null ? venue.rating.toFixed(1) : "—"} ({venue.review_count}{" "}
                        {venue.review_count === 1 ? "review" : "reviews"})
                      </span>
                      {venue.latest_review && (
                        <div style={{ marginTop: "0.3rem" }}>
                          “{reviewExcerpt(venue.latest_review)}” — {venue.latest_review_author ?? "Guest"}
                        </div>
                      )}
                    </div>
                  )}
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <span className="price">
                      {formatPrice(venue.price)} <small>/ slot</small>
                    </span>
                    <Link href={`/venues/${venue.slug}`} className="button button--ghost button--small">
                      View
                    </Link>
                  </div>
                  <div className="row" style={{ gap: "0.5rem", marginTop: "0.7rem" }}>
                    <Link
                      href={`/owner/venues/${venue.id}/edit`}
                      className="button button--ghost button--small"
                    >
                      Edit
                    </Link>
                    <Link
                      href={`/owner/venues/${venue.id}/edit#calendar`}
                      className="button button--ghost button--small"
                    >
                      Block dates
                    </Link>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Confirmed bookings</h2>
        </div>
        {confirmed.length === 0 ? (
          <div className="notice">Nothing confirmed yet.</div>
        ) : (
          <div className="panel panel--flush">
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Venue</th>
                    <th>Guest</th>
                    <th>Date</th>
                    <th>Slots</th>
                    <th>Guests</th>
                    <th>Payout</th>
                    <th>Deposit</th>
                  </tr>
                </thead>
                <tbody>
                  {confirmed.map((group) => (
                    <tr key={group.id}>
                      <td>{group.venue_name}</td>
                      <td>{group.renter_name}</td>
                      <td className="nowrap">{formatDate(group.date)}</td>
                      <td className="small">{slotsLabel(group)}</td>
                      <td>{group.guests}</td>
                      <td className="nowrap">
                        {formatPrice(payoutForGroup(group, payoutsByBooking).amount)}
                        <div className="small muted">
                          {payoutForGroup(group, payoutsByBooking).status}
                        </div>
                      </td>
                      <td className="nowrap small">{depositLabel(group)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
