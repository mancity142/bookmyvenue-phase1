import Link from "next/link";
import { cancelBookingAction } from "@/app/actions";
import StatusBadge from "@/components/StatusBadge";
import VenueCard from "@/components/VenueCard";
import { requireUser } from "@/lib/auth";
import { formatDate, formatPrice, slotLabel } from "@/lib/format";
import { getRenterBookings, groupBookings, type BookingGroup } from "@/lib/queries";
import { recommendedForGuest } from "@/lib/recommend";

export const dynamic = "force-dynamic";

export const metadata = { title: "My bookings" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

function depositLabel(group: BookingGroup): string {
  if (!group.deposit) return "—";
  if (group.payment_status === "paid") return `Deposit paid ${formatPrice(group.deposit)}`;
  if (group.payment_status === "authorised") return `Deposit due ${formatPrice(group.deposit)}`;
  if (group.payment_status === "refunded") return `Deposit refunded ${formatPrice(group.deposit)}`;
  return "—";
}

/** "Morning · 9:00 – 13:00 + Evening · 19:00 – 23:00" */
function slotsLabel(group: BookingGroup): string {
  return group.slots.map(slotLabel).join(" + ");
}

export default async function DashboardPage({ searchParams }: Props) {
  const user = await requireUser("renter", "/dashboard");
  const query = await searchParams;
  const groups = groupBookings(await getRenterBookings(user.id));
  const recommended = await recommendedForGuest(user.id);

  const upcoming = groups.filter((group) => group.status === "pending" || group.status === "confirmed");
  const spent = groups
    .filter((group) => group.status === "confirmed")
    .reduce((total, group) => total + group.total, 0);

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
          <div className="stat__value">{groups.length}</div>
        </div>
      </div>

      {groups.length === 0 ? (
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
                  <th>Slots</th>
                  <th>Guests</th>
                  <th>Total</th>
                  <th>Deposit</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {groups.map((group) => (
                  <tr key={group.id}>
                    <td>
                      <div className="row" style={{ gap: "0.65rem", flexWrap: "nowrap" }}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img className="thumb" src={group.venue_image} alt="" />
                        <div>
                          <Link href={`/venues/${group.venue_slug}`} style={{ fontWeight: 600 }}>
                            {group.venue_name}
                          </Link>
                          <div className="small muted">{group.venue_city}</div>
                        </div>
                      </div>
                    </td>
                    <td className="nowrap">{formatDate(group.date)}</td>
                    <td className="small">{slotsLabel(group)}</td>
                    <td>{group.guests}</td>
                    <td className="nowrap">{formatPrice(group.total)}</td>
                    <td className="nowrap small">
                      {depositLabel(group)}
                      {group.payment_status === "authorised" && group.payment_reference && (
                        <Link
                          href={`/checkout/${group.payment_reference}`}
                          className="button button--small"
                          style={{ marginLeft: "0.5rem" }}
                        >
                          Pay deposit
                        </Link>
                      )}
                    </td>
                    <td>
                      <StatusBadge status={group.status} />
                    </td>
                    <td>
                      {(group.status === "pending" || group.status === "confirmed") && (
                        <form action={cancelBookingAction}>
                          <input type="hidden" name="bookingId" value={group.bookings[0].id} />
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

      {recommended.length > 0 && (
        <section style={{ marginTop: "2.25rem" }}>
          <div className="split" style={{ marginBottom: "1rem" }}>
            <div>
              <span className="eyebrow">For you</span>
              <h2 style={{ margin: 0 }}>Recommended for you</h2>
              <p className="small muted" style={{ margin: "0.4rem 0 0" }}>
                Similar to the spaces you have requested — same city, type, price range and
                facilities.
              </p>
            </div>
            <Link href="/venues" className="button button--ghost button--small">
              Browse all venues →
            </Link>
          </div>
          <div className="grid grid--venues">
            {recommended.map((venue) => (
              <VenueCard key={venue.id} venue={venue} />
            ))}
          </div>
        </section>
      )}

      {groups.some((group) => group.note) && (
        <div className="panel" style={{ marginTop: "1.5rem" }}>
          <h3>Notes you sent</h3>
          <ul className="small muted" style={{ margin: 0 }}>
            {groups
              .filter((group) => group.note)
              .map((group) => (
                <li key={group.id}>
                  <strong>{group.venue_name}:</strong> {group.note}
                </li>
              ))}
          </ul>
        </div>
      )}
    </div>
  );
}
