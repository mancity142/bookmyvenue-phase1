import Link from "next/link";
import { respondToBookingAction } from "@/app/actions";
import StatusBadge from "@/components/StatusBadge";
import { requireUser } from "@/lib/auth";
import { formatDate, formatPrice, slotLabel } from "@/lib/format";
import { getOwnerBookings, getOwnerVenues } from "@/lib/queries";

export const dynamic = "force-dynamic";

export const metadata = { title: "Owner studio" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export default async function OwnerPage({ searchParams }: Props) {
  const user = await requireUser("owner", "/owner");
  const query = await searchParams;

  const venues = getOwnerVenues(user.id);
  const bookings = getOwnerBookings(user.id);
  const requests = bookings.filter((booking) => booking.status === "pending");
  const confirmed = bookings.filter((booking) => booking.status === "confirmed");
  const revenue = confirmed.reduce((total, booking) => total + booking.total, 0);
  const deposits = confirmed.reduce(
    (total, booking) => total + (booking.payment_status === "paid" ? booking.deposit ?? 0 : 0),
    0,
  );
  const live = venues.filter((venue) => venue.status === "approved").length;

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
      </div>

      <section style={{ marginBottom: "2.5rem" }}>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Booking requests</h2>
          <span className="small muted">{requests.length} pending</span>
        </div>

        {requests.length === 0 ? (
          <div className="notice">No pending requests. New guest requests will show up here.</div>
        ) : (
          <div className="grid">
            {requests.map((booking) => (
              <div className="panel" key={booking.id}>
                <div className="split" style={{ alignItems: "flex-start" }}>
                  <div>
                    <div className="row" style={{ gap: "0.65rem" }}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img className="thumb" src={booking.venue_image} alt="" />
                      <div>
                        <strong>{booking.venue_name}</strong>
                        <div className="small muted">
                          {formatDate(booking.date)} · {slotLabel(booking.slot)}
                        </div>
                      </div>
                    </div>
                    <p className="small" style={{ margin: "0.9rem 0 0.25rem" }}>
                      <strong>{booking.renter_name}</strong> ({booking.renter_email}) · {booking.guests} guests
                      · <strong>{formatPrice(booking.total)}</strong>
                    </p>
                    {booking.note && <p className="small muted" style={{ margin: 0 }}>“{booking.note}”</p>}
                  </div>
                  <div className="row" style={{ gap: "0.5rem" }}>
                    <form action={respondToBookingAction}>
                      <input type="hidden" name="bookingId" value={booking.id} />
                      <input type="hidden" name="decision" value="accept" />
                      <button type="submit" className="button button--small">
                        Accept
                      </button>
                    </form>
                    <form action={respondToBookingAction}>
                      <input type="hidden" name="bookingId" value={booking.id} />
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
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <span className="price">
                      {formatPrice(venue.price)} <small>/ slot</small>
                    </span>
                    <Link href={`/venues/${venue.slug}`} className="button button--ghost button--small">
                      View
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
                    <th>Slot</th>
                    <th>Guests</th>
                    <th>Payout</th>
                    <th>Deposit</th>
                  </tr>
                </thead>
                <tbody>
                  {confirmed.map((booking) => (
                    <tr key={booking.id}>
                      <td>{booking.venue_name}</td>
                      <td>{booking.renter_name}</td>
                      <td className="nowrap">{formatDate(booking.date)}</td>
                      <td className="nowrap small">{slotLabel(booking.slot)}</td>
                      <td>{booking.guests}</td>
                      <td className="nowrap">{formatPrice(booking.total)}</td>
                      <td className="nowrap small">
                        {booking.payment_status === "paid" && booking.deposit
                          ? `${formatPrice(booking.deposit)} received`
                          : booking.payment_status === "refunded"
                            ? "Refunded"
                            : booking.payment_status === "authorised" && booking.deposit
                              ? `${formatPrice(booking.deposit)} pending`
                              : "—"}
                      </td>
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
