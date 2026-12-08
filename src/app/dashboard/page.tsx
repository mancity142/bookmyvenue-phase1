import Link from "next/link";
import { cancelBookingAction } from "@/app/actions";
import StatusBadge from "@/components/StatusBadge";
import { requireUser } from "@/lib/auth";
import { formatDate, formatPrice, slotLabel } from "@/lib/format";
import { getRenterBookings, type Booking } from "@/lib/queries";

export const dynamic = "force-dynamic";

export const metadata = { title: "My bookings" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

function depositLabel(booking: Booking): string {
  if (!booking.deposit) return "—";
  if (booking.payment_status === "paid") return `Deposit paid ${formatPrice(booking.deposit)}`;
  if (booking.payment_status === "authorised") return `Deposit due ${formatPrice(booking.deposit)}`;
  if (booking.payment_status === "refunded") return `Deposit refunded ${formatPrice(booking.deposit)}`;
  return "—";
}

export default async function DashboardPage({ searchParams }: Props) {
  const user = await requireUser(undefined, "/dashboard");
  const query = await searchParams;
  const bookings = getRenterBookings(user.id);

  const upcoming = bookings.filter((booking) => booking.status === "pending" || booking.status === "confirmed");
  const spent = bookings
    .filter((booking) => booking.status === "confirmed")
    .reduce((total, booking) => total + booking.total, 0);

  return (
    <div className="wrap section">
      <span className="eyebrow">Guest dashboard</span>
      <h1 style={{ marginBottom: "0.4rem" }}>Hello, {user.name.split(" ")[0]}</h1>
      <p className="muted">Everything you have requested, and where each booking stands.</p>

      {one(query.booked) && (
        <div className="alert alert--success">
          Request sent. The venue owner will confirm shortly — you can track it below.
        </div>
      )}
      {one(query.cancelled) && <div className="alert alert--success">Booking cancelled.</div>}
      {one(query.error) && <div className="alert alert--error">{one(query.error)}</div>}

      <div className="stats" style={{ margin: "1.75rem 0 2.25rem" }}>
        <div className="stat">
          <div className="stat__label">Upcoming</div>
          <div className="stat__value">{upcoming.length}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Confirmed spend</div>
          <div className="stat__value">{formatPrice(spent)}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Total requests</div>
          <div className="stat__value">{bookings.length}</div>
        </div>
      </div>

      {bookings.length === 0 ? (
        <div className="empty">
          <h3>No bookings yet</h3>
          <p>Find a space that fits your guest count and send your first request.</p>
          <Link href="/venues" className="button">
            Browse venues
          </Link>
        </div>
      ) : (
        <div className="panel panel--flush">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Venue</th>
                  <th>Date</th>
                  <th>Slot</th>
                  <th>Guests</th>
                  <th>Total</th>
                  <th>Deposit</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {bookings.map((booking) => (
                  <tr key={booking.id}>
                    <td>
                      <div className="row" style={{ gap: "0.65rem", flexWrap: "nowrap" }}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img className="thumb" src={booking.venue_image} alt="" />
                        <div>
                          <Link href={`/venues/${booking.venue_slug}`} style={{ fontWeight: 600 }}>
                            {booking.venue_name}
                          </Link>
                          <div className="small muted">{booking.venue_city}</div>
                        </div>
                      </div>
                    </td>
                    <td className="nowrap">{formatDate(booking.date)}</td>
                    <td className="nowrap small">{slotLabel(booking.slot)}</td>
                    <td>{booking.guests}</td>
                    <td className="nowrap">{formatPrice(booking.total)}</td>
                    <td className="nowrap small">{depositLabel(booking)}</td>
                    <td>
                      <StatusBadge status={booking.status} />
                    </td>
                    <td>
                      {(booking.status === "pending" || booking.status === "confirmed") && (
                        <form action={cancelBookingAction}>
                          <input type="hidden" name="bookingId" value={booking.id} />
                          <button type="submit" className="button button--danger button--small">
                            Cancel
                          </button>
                        </form>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {bookings.some((booking) => booking.note) && (
        <div className="panel" style={{ marginTop: "1.5rem" }}>
          <h3>Notes you sent</h3>
          <ul className="small muted" style={{ margin: 0 }}>
            {bookings
              .filter((booking) => booking.note)
              .map((booking) => (
                <li key={booking.id}>
                  <strong>{booking.venue_name}:</strong> {booking.note}
                </li>
              ))}
          </ul>
        </div>
      )}
    </div>
  );
}
