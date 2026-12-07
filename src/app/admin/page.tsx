import Link from "next/link";
import { moderateVenueAction } from "@/app/actions";
import StatusBadge from "@/components/StatusBadge";
import { requireUser } from "@/lib/auth";
import { formatDate, formatPrice, slotLabel } from "@/lib/format";
import { getAdminStats, getPendingVenues, getRecentBookings } from "@/lib/queries";

export const dynamic = "force-dynamic";

export const metadata = { title: "Moderation" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export default async function AdminPage({ searchParams }: Props) {
  const user = await requireUser("admin", "/admin");
  const query = await searchParams;

  const stats = getAdminStats();
  const pending = getPendingVenues();
  const recent = getRecentBookings(8);

  return (
    <div className="wrap section">
      <span className="eyebrow">Platform moderation</span>
      <h1 style={{ marginBottom: "0.4rem" }}>Keep the marketplace trustworthy</h1>
      <p className="muted">Review new listings and keep an eye on platform activity, {user.name.split(" ")[0]}.</p>

      {one(query.moderated) && <div className="alert alert--success">Listing decision saved.</div>}
      {one(query.error) && <div className="alert alert--error">{one(query.error)}</div>}

      <div className="stats" style={{ margin: "1.75rem 0 2.25rem" }}>
        <div className="stat">
          <div className="stat__label">Live venues</div>
          <div className="stat__value">{stats.approved}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Pending review</div>
          <div className="stat__value">{stats.pending}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Owners / guests</div>
          <div className="stat__value">
            {stats.owners} <small>/ {stats.renters}</small>
          </div>
        </div>
        <div className="stat">
          <div className="stat__label">Bookings confirmed</div>
          <div className="stat__value">
            {stats.confirmed} <small>of {stats.bookings}</small>
          </div>
        </div>
        <div className="stat">
          <div className="stat__label">Confirmed GMV</div>
          <div className="stat__value">{formatPrice(stats.gmv)}</div>
        </div>
      </div>

      <section style={{ marginBottom: "2.5rem" }}>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Listings awaiting review</h2>
          <span className="small muted">{pending.length} in queue</span>
        </div>

        {pending.length === 0 ? (
          <div className="notice">Nothing in the queue. All listings have been reviewed.</div>
        ) : (
          <div className="grid">
            {pending.map((venue) => (
              <div className="panel" key={venue.id}>
                <div className="split" style={{ alignItems: "flex-start" }}>
                  <div className="row" style={{ gap: "0.9rem", alignItems: "flex-start" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={venue.image}
                      alt=""
                      style={{ width: 132, height: 92, objectFit: "cover", borderRadius: 10, border: "1px solid var(--line)" }}
                    />
                    <div>
                      <strong>{venue.name}</strong>
                      <div className="small muted">
                        {venue.type} · {venue.city} · up to {venue.capacity} guests · {formatPrice(venue.price)}/slot
                      </div>
                      <div className="small muted">
                        Owner: {venue.owner_name} ({venue.owner_email}) · submitted {formatDate(venue.created_at.slice(0, 10))}
                      </div>
                      <Link href={`/venues/${venue.slug}`} className="small" style={{ textDecoration: "underline" }}>
                        Inspect listing
                      </Link>
                    </div>
                  </div>
                  <div className="row" style={{ gap: "0.5rem" }}>
                    <form action={moderateVenueAction}>
                      <input type="hidden" name="venueId" value={venue.id} />
                      <input type="hidden" name="decision" value="approve" />
                      <button type="submit" className="button button--small">
                        Approve
                      </button>
                    </form>
                    <form action={moderateVenueAction}>
                      <input type="hidden" name="venueId" value={venue.id} />
                      <input type="hidden" name="decision" value="reject" />
                      <button type="submit" className="button button--danger button--small">
                        Reject
                      </button>
                    </form>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Recent bookings</h2>
          <Link href="/venues" className="button button--ghost button--small">
            View marketplace
          </Link>
        </div>

        {recent.length === 0 ? (
          <div className="notice">No bookings yet.</div>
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
                    <th>Total</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {recent.map((booking) => (
                    <tr key={booking.id}>
                      <td>{booking.venue_name}</td>
                      <td>{booking.renter_name}</td>
                      <td className="nowrap">{formatDate(booking.date)}</td>
                      <td className="nowrap small">{slotLabel(booking.slot)}</td>
                      <td className="nowrap">{formatPrice(booking.total)}</td>
                      <td>
                        <StatusBadge status={booking.status} />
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
