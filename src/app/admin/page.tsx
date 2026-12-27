import Link from "next/link";
import {
  markPayoutPaidAction,
  moderateVenueAction,
  setCommissionAction,
} from "@/app/actions";
import StatusBadge from "@/components/StatusBadge";
import { requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { formatDate, formatPrice, slotLabel } from "@/lib/format";
import { adminLedger, ledgerTotals } from "@/lib/ledger";
import { getAdminStats, getPendingVenues, type PendingVenue } from "@/lib/queries";
import { commissionBps, formatCommissionPercent } from "@/lib/settings";
import type { PayoutStatus } from "@/lib/payouts";
import { duplicatesForVenue, findContactInfo, type DuplicateMatch } from "@/lib/trust";

export const dynamic = "force-dynamic";

export const metadata = { title: "Admin" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const LEDGER_LIMIT = 40;

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

function payoutLabel(status: PayoutStatus | null): string {
  if (status === "pending") return "Pending";
  if (status === "paid") return "Paid";
  if (status === "cancelled") return "Cancelled";
  return "—";
}

/** Possible duplicate or leaked contact details on a pending listing. */
function ListingFlags({ venue, duplicates }: { venue: PendingVenue; duplicates: DuplicateMatch[] }) {
  const contacts = findContactInfo(venue.description);
  if (duplicates.length === 0 && contacts.length === 0) return null;
  return (
    <div className="small" style={{ marginTop: "0.5rem" }}>
      {duplicates.length > 0 && (
        <div className="alert alert--error" style={{ padding: "0.5rem 0.7rem", margin: "0 0 0.4rem" }}>
          Possible duplicate of {duplicates.map((match) => match.name).join(", ")} (
          {duplicates[0].reason.toLowerCase()}). Check before approving.
        </div>
      )}
      {contacts.length > 0 && (
        <div className="alert alert--error" style={{ padding: "0.5rem 0.7rem", margin: 0 }}>
          The description contains contact details ({contacts.map((match) => match.value).join(", ")}).
          Remove them before approving so bookings stay on the platform.
        </div>
      )}
    </div>
  );
}

export default async function AdminPage({ searchParams }: Props) {
  const user = await requireUser("admin", "/admin");
  const query = await searchParams;

  const db = await getDb();
  const stats = await getAdminStats();
  const pending = await getPendingVenues();
  const totals = await ledgerTotals(db);
  const ledger = await adminLedger(db, LEDGER_LIMIT);
  const rate = await commissionBps(db);
  const duplicateByVenue = new Map<number, DuplicateMatch[]>();
  for (const venue of pending) {
    duplicateByVenue.set(venue.id, await duplicatesForVenue(db, venue, 2));
  }

  return (
    <div className="wrap section">
      <span className="eyebrow">Platform admin</span>
      <h1 style={{ marginBottom: "0.4rem" }}>Marketplace control</h1>
      <p className="muted">
        Approve listings, set the commission and settle owner payouts, {user.name.split(" ")[0]}.
      </p>

      {one(query.moderated) && <div className="alert alert--success">Listing decision saved.</div>}
      {one(query.commission) && (
        <div className="alert alert--success">
          Commission saved. Deposits captured from now on use {formatCommissionPercent(rate)}.
        </div>
      )}
      {one(query.payout) && (
        <div className="alert alert--success">Payout marked complete. The owner sees it as paid.</div>
      )}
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
          <div className="stat__label">Confirmed GMV</div>
          <div className="stat__value">{formatPrice(totals.gross)}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Deposits collected</div>
          <div className="stat__value">{formatPrice(totals.deposits)}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Commission earned</div>
          <div className="stat__value">{formatPrice(totals.commission)}</div>
        </div>
        <div className="stat">
          <div className="stat__label">Payouts pending</div>
          <div className="stat__value">{formatPrice(totals.payoutPending)}</div>
        </div>
      </div>

      <section className="panel" style={{ marginBottom: "2.5rem" }}>
        <div className="split" style={{ alignItems: "flex-start", gap: "2rem" }}>
          <div style={{ flex: "1 1 380px" }}>
            <h2 style={{ marginTop: 0 }}>Commission</h2>
            <p className="muted small">
              A flat percentage of every booking total. The venue is paid the rest of the booking
              balance. It applies to deposits captured after you save; payouts already queued keep
              the rate they were cut at.
            </p>
          </div>
          <div style={{ flex: "0 1 320px" }}>
            <form action={setCommissionAction} className="stack">
              <label className="field">
                <span>Platform commission (%)</span>
                <input
                  name="commission"
                  type="number"
                  min="0"
                  max="50"
                  step="0.01"
                  required
                  defaultValue={formatCommissionPercent(rate).replace("%", "")}
                />
              </label>
              <button type="submit" className="button button--accent">
                Save commission
              </button>
              <p className="small muted" style={{ margin: 0 }}>
                Current rate: <strong>{formatCommissionPercent(rate)}</strong> of each booking total.
              </p>
            </form>
          </div>
        </div>
      </section>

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
                      <ListingFlags venue={venue} duplicates={duplicateByVenue.get(venue.id) ?? []} />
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
          <h2 style={{ margin: 0 }}>Payments and payouts</h2>
          <span className="small muted">
            {formatPrice(totals.payoutPaid)} paid out · {formatPrice(totals.payoutPending)} pending
          </span>
        </div>
        <p className="small muted" style={{ marginTop: "-0.3rem" }}>
          Every reservation with its deposit, the commission split and the payout state. With
          `PAYOUT_PROVIDER=razorpayx`, `npm run payouts` sends due payouts to the owner's saved
          bank or UPI details and records the transfer id; a failed transfer stays pending with
          its error. Marking a payout complete records a manual bank/UPI transfer and who settled it.
        </p>

        {ledger.length === 0 ? (
          <div className="notice">No bookings yet.</div>
        ) : (
          <div className="panel panel--flush">
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Venue</th>
                    <th>Owner</th>
                    <th>Guest</th>
                    <th>Date</th>
                    <th>Total</th>
                    <th>Deposit</th>
                    <th>Commission</th>
                    <th>Payout</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {ledger.map((row) => (
                    <tr key={row.booking_id}>
                      <td>
                        <div>{row.venue_name}</div>
                        <div className="small muted">
                          <StatusBadge status={row.booking_status} />
                        </div>
                      </td>
                      <td>{row.owner_name}</td>
                      <td>
                        <div>{row.renter_name}</div>
                        <div className="small muted">{row.renter_email}</div>
                      </td>
                      <td className="nowrap">
                        <div>{formatDate(row.date)}</div>
                        <div className="small muted">{slotLabel(row.slot)}</div>
                      </td>
                      <td className="nowrap">{formatPrice(row.total)}</td>
                      <td className="nowrap">
                        {row.deposit === null ? (
                          <span className="muted">—</span>
                        ) : (
                          <>
                            {formatPrice(row.deposit)}
                            <div className="small muted">{row.payment_status}</div>
                          </>
                        )}
                      </td>
                      <td className="nowrap">
                        {row.commission === null ? (
                          <span className="muted">—</span>
                        ) : (
                          formatPrice(row.commission)
                        )}
                      </td>
                      <td className="nowrap">
                        {row.payout_id === null ? (
                          <span className="muted">—</span>
                        ) : (
                          <>
                            {formatPrice(row.payout_amount ?? 0)}
                            <div className="small muted">{payoutLabel(row.payout_status)}</div>
                            {row.payout_reference && (
                              <div className="small muted">{row.payout_reference}</div>
                            )}
                            {row.payout_status === "pending" && row.payout_last_error && (
                              <div className="small muted">{row.payout_last_error}</div>
                            )}
                          </>
                        )}
                      </td>
                      <td>
                        {row.payout_id !== null && row.payout_status === "pending" ? (
                          <form action={markPayoutPaidAction} className="row" style={{ gap: "0.4rem" }}>
                            <input type="hidden" name="payoutId" value={row.payout_id} />
                            <input
                              name="reference"
                              placeholder="UPI / NEFT ref"
                              aria-label="Transfer reference"
                              maxLength={60}
                              style={{ width: 130, padding: "0.4rem 0.5rem" }}
                            />
                            <button type="submit" className="button button--small">
                              Mark paid
                            </button>
                          </form>
                        ) : row.payout_status === "paid" ? (
                          <span className="small muted">Settled</span>
                        ) : row.payout_status === "cancelled" ? (
                          <span className="small muted">Refunded</span>
                        ) : (
                          <span className="small muted">Awaiting deposit</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        <p className="small muted">
          Showing the {LEDGER_LIMIT} most recent bookings, newest first.
        </p>
      </section>
    </div>
  );
}
