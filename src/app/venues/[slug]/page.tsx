import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { createBookingAction, reviewAction } from "@/app/actions";
import VenueCard from "@/components/VenueCard";
import { getCurrentUser } from "@/lib/auth";
import { SLOTS, WEEKDAYS } from "@/lib/db";
import { formatDate, formatPrice, formatShortDate, initials, slotTime } from "@/lib/format";
import { getBookedSlots, getReviews, getVenueBlocks, getVenueBySlug } from "@/lib/queries";
import { similarVenues } from "@/lib/recommend";
import { vibeTags } from "@/lib/semantic";
import { reviewAspects } from "@/lib/sentiment";
import { FULL_DAY_SLOT, canViewVenue, dateWeekday } from "@/lib/rules";
import { osmEmbedUrl, osmLink } from "@/lib/geo";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const venue = await getVenueBySlug(slug);
  if (!venue) return { title: "Venue not found" };
  return { title: venue.name, description: venue.tagline };
}

function nextDays(count: number): string[] {
  const days: string[] = [];
  const cursor = new Date();
  for (let i = 0; i < count; i += 1) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setDate(cursor.getDate() + 1);
  }
  return days;
}

export default async function VenueDetailPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const query = await searchParams;
  const venue = await getVenueBySlug(slug);
  const user = await getCurrentUser();
  if (!venue || !canViewVenue(venue, user)) notFound();

  const isOwner = user?.role === "owner" && user.id === venue.owner_id;
  const isAdmin = user?.role === "admin";

  const today = new Date().toISOString().slice(0, 10);
  const booked = await getBookedSlots(venue.id, today);
  const taken = new Set(booked.map((row) => `${row.date}|${row.slot}`));
  const blockedDates = new Set((await getVenueBlocks(venue.id, today)).map((block) => block.date));
  const reviews = await getReviews(venue.id);
  const aspects = reviewAspects(reviews);
  const vibes = vibeTags(venue);
  const similar = await similarVenues(venue);
  const days = nextDays(7).filter((day) => venue.open_weekdays.includes(dateWeekday(day)));
  const closedDays = WEEKDAYS.filter((day) => !venue.open_weekdays.includes(day.id)).map(
    (day) => day.label,
  );
  const error = one(query.error);
  const reviewed = one(query.reviewed);
  const stars = venue.rating ? Math.max(0, Math.min(5, Math.round(venue.rating))) : 0;
  const mapPoint =
    venue.latitude !== null && venue.longitude !== null
      ? { latitude: venue.latitude, longitude: venue.longitude }
      : null;

  return (
    <div className="wrap section">
      <div className="row small muted" style={{ marginBottom: "1.25rem", gap: "0.4rem" }}>
        <Link href="/venues">Venues</Link>
        <span>/</span>
        <Link href={`/venues?city=${encodeURIComponent(venue.city)}`}>{venue.city}</Link>
        <span>/</span>
        <span>{venue.name}</span>
      </div>

      {error && <div className="alert alert--error">{error}</div>}
      {reviewed && <div className="alert alert--success">Thanks — your review is live.</div>}
      {venue.status !== "approved" && (
        <div className="alert alert--error">
          This listing is <strong>{venue.status}</strong> and is only visible to you and platform
          moderators. It will appear in search once approved.
        </div>
      )}

      <div className="split" style={{ alignItems: "flex-start", marginBottom: "1.5rem" }}>
        <div>
          <span className="eyebrow">{venue.type}</span>
          <h1 style={{ margin: "0 0 0.4rem" }}>{venue.name}</h1>
          <p className="muted" style={{ margin: 0 }}>
            {venue.tagline}
          </p>
          <div className="row small muted" style={{ marginTop: "0.6rem", gap: "0.75rem" }}>
            <span>
              {venue.city} · {venue.address}
            </span>
            {venue.rating && (
              <span className="rating">
                <span>★</span> {venue.rating.toFixed(1)} ({venue.review_count} reviews)
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="detail">
        <div className="stack" style={{ gap: "1.75rem" }}>
          <div className="detail__hero">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={venue.image} alt={`${venue.name} in ${venue.city}`} />
          </div>

          <div className="facts">
            <div>
              <div className="fact__label">Capacity</div>
              <div className="fact__value">Up to {venue.capacity} guests</div>
            </div>
            <div>
              <div className="fact__label">Price</div>
              <div className="fact__value">{formatPrice(venue.price)} / slot</div>
            </div>
            <div>
              <div className="fact__label">Slots</div>
              <div className="fact__value">3 per day</div>
            </div>
            <div>
              <div className="fact__label">Hosted by</div>
              <div className="fact__value">{venue.owner_name}</div>
            </div>
          </div>

          <section>
            <h2 style={{ fontSize: "1.5rem" }}>About this space</h2>
            <p style={{ whiteSpace: "pre-line", color: "#41453f" }}>{venue.description}</p>
          </section>

          {vibes.length > 0 && (
            <section>
              <h2 style={{ fontSize: "1.5rem" }}>The vibe</h2>
              <p className="small muted" style={{ marginTop: "-0.4rem" }}>
                Matched from the listing, its features and guest reviews.
              </p>
              <div className="chips">
                {vibes.map((vibe) => (
                  <span key={vibe.id} className="chip">
                    {vibe.label}
                  </span>
                ))}
              </div>
            </section>
          )}

          {(venue.highlights.length > 0 || isOwner) && (
            <section>
              <h2 style={{ fontSize: "1.5rem" }}>Inside the venue</h2>
              {venue.highlights.length > 0 ? (
                <>
                  <p className="small muted" style={{ marginTop: "-0.4rem" }}>
                    What the host has set up for your event.
                  </p>
                  <ul className="highlights">
                    {venue.highlights.map((item) => (
                      <li key={item} className="highlight">
                        <span className="highlight__icon" aria-hidden="true">
                          ✓
                        </span>
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <div className="notice">
                  You have not listed the features inside yet. Add chairs, Wi-Fi, power backup
                  and more so guests can picture the space.{" "}
                  <Link href={`/owner/venues/${venue.id}/edit`} style={{ textDecoration: "underline" }}>
                    Edit your listing
                  </Link>
                  .
                </div>
              )}
            </section>
          )}

          {mapPoint && (
            <section>
              <h2 style={{ fontSize: "1.5rem" }}>Location</h2>
              <div className="map-embed">
                <iframe
                  src={osmEmbedUrl(mapPoint)}
                  title={`Map showing ${venue.name}`}
                  loading="lazy"
                />
              </div>
              <p className="small muted" style={{ marginTop: "0.6rem" }}>
                {venue.address} ·{" "}
                <a
                  href={osmLink(mapPoint)}
                  target="_blank"
                  rel="noreferrer"
                  style={{ textDecoration: "underline" }}
                >
                  Open in OpenStreetMap
                </a>
              </p>
            </section>
          )}

          <section>
            <h2 style={{ fontSize: "1.5rem" }}>Amenities</h2>
            <div className="chips">
              {venue.amenities.length > 0 ? (
                venue.amenities.map((amenity) => (
                  <span key={amenity} className="chip">
                    {amenity}
                  </span>
                ))
              ) : (
                <span className="muted small">Owner has not listed amenities yet.</span>
              )}
            </div>
          </section>

          <section>
            <h2 style={{ fontSize: "1.5rem" }}>Availability</h2>
            <p className="small muted" style={{ marginTop: "-0.4rem" }}>
              Upcoming open days. A slot is held as soon as a request is sent.
              {closedDays.length > 0 && ` Closed on ${closedDays.join(", ")}.`}
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    {SLOTS.map((slot) => (
                      <th key={slot.id}>
                        {slot.label}
                        <br />
                        <span style={{ fontWeight: 500, textTransform: "none", letterSpacing: 0 }}>
                          {slot.time}
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {days.map((day) => (
                    <tr key={day}>
                      <td className="nowrap">{formatShortDate(day)}</td>
                      {SLOTS.map((slot) => {
                        const blocked = blockedDates.has(day);
                        const isTaken = blocked || taken.has(`${day}|${slot.id}`);
                        return (
                          <td key={slot.id}>
                            <span className={`badge ${isTaken ? "badge--cancelled" : "badge--confirmed"}`}>
                              {blocked ? "Blocked" : isTaken ? "Booked" : "Open"}
                            </span>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <div className="panel__head">
              <h2 style={{ fontSize: "1.5rem", margin: 0 }}>
                Reviews {venue.rating ? `· ${venue.rating.toFixed(1)} ★` : ""}
              </h2>
              <span className="small muted">{venue.review_count} total</span>
            </div>

            {aspects.length > 0 && (
              <div className="chips" style={{ marginBottom: "1rem" }}>
                {aspects.map((aspect) => (
                  <span key={aspect.aspect} className="chip">
                    {aspect.label}: {aspect.score.toFixed(1)}/5 · {aspect.mentions} mention
                    {aspect.mentions === 1 ? "" : "s"}
                  </span>
                ))}
              </div>
            )}

            {venue.rating !== null && reviews.length > 0 && (
              <div className="review-summary">
                <span className="review-summary__value">{venue.rating.toFixed(1)}</span>
                <div>
                  <div className="review-summary__stars" aria-hidden="true">
                    {"★".repeat(stars)}
                    {"☆".repeat(5 - stars)}
                  </div>
                  <div className="small muted">
                    Based on {venue.review_count} guest review{venue.review_count === 1 ? "" : "s"}
                  </div>
                </div>
              </div>
            )}

            {reviews.length === 0 ? (
              <p className="muted small">No reviews yet. Be the first to book and share your experience.</p>
            ) : (
              reviews.map((review, index) => (
                <div className="review" key={index}>
                  <div className="review__head">
                    <span className="avatar">{initials(review.author)}</span>
                    <span className="review__author">{review.author}</span>
                    <span className="rating">
                      <span>★</span>
                      {review.rating}
                    </span>
                  </div>
                  <p>{review.comment}</p>
                </div>
              ))
            )}

            {user?.role === "renter" ? (
              <form action={reviewAction} className="panel" style={{ marginTop: "1.25rem" }}>
                <input type="hidden" name="venueId" value={venue.id} />
                <input type="hidden" name="slug" value={venue.slug} />
                <h3 style={{ marginTop: 0 }}>Leave a review</h3>
                <div className="form-grid">
                  <label className="field">
                    <span>Rating</span>
                    <select name="rating" defaultValue="5">
                      {[5, 4, 3, 2, 1].map((value) => (
                        <option key={value} value={value}>
                          {value} star{value > 1 ? "s" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Your experience</span>
                    <textarea
                      name="comment"
                      required
                      minLength={10}
                      maxLength={600}
                      placeholder="What worked well? What should future guests know?"
                    />
                  </label>
                  <button type="submit" className="button button--ghost">
                    Post review
                  </button>
                </div>
              </form>
            ) : (
              <p className="small muted">
                {user ? (
                  "Reviews come from guest accounts, so owners and moderators cannot rate a listing."
                ) : (
                  <>
                    <Link href={`/login?next=/venues/${venue.slug}`} style={{ textDecoration: "underline" }}>
                      Sign in
                    </Link>{" "}
                    to leave a review.
                  </>
                )}
              </p>
            )}
          </section>

          {similar.length > 0 && (
            <section>
              <h2 style={{ fontSize: "1.5rem" }}>Guests also liked</h2>
              <p className="small muted" style={{ marginTop: "-0.4rem" }}>
                Other spaces with a similar city, type, price range, capacity and facilities.
              </p>
              <div className="grid grid--venues">
                {similar.map((item) => (
                  <VenueCard key={item.id} venue={item} />
                ))}
              </div>
            </section>
          )}
        </div>

        <aside className="booking-panel">
          <div className="row" style={{ justifyContent: "space-between", alignItems: "baseline" }}>
            <div className="price" style={{ fontSize: "1.6rem" }}>
              {formatPrice(venue.price)} <small>/ slot</small>
            </div>
            <span className="small muted">GST included</span>
          </div>

          {isOwner ? (
            <div className="notice" style={{ marginTop: "1rem" }}>
              This is your listing. Booking requests from guests appear in your{" "}
              <Link href="/owner" style={{ textDecoration: "underline" }}>
                owner studio
              </Link>
              .
            </div>
          ) : user ? (
            user.role === "renter" ? (
              <form action={createBookingAction} className="stack" style={{ marginTop: "1rem" }}>
                <input type="hidden" name="venueId" value={venue.id} />
                <input type="hidden" name="slug" value={venue.slug} />
                <label className="field">
                  <span>Date</span>
                  <input type="date" name="date" required min={today} defaultValue={one(query.date) || today} />
                </label>

                <div className="field">
                  <span>Slots (choose one or more)</span>
                  <div className="slot-grid">
                    {SLOTS.map((slot) => (
                      <label className="slot-option" key={slot.id}>
                        <input
                          type="checkbox"
                          name="slots"
                          value={slot.id}
                          defaultChecked={slot.id === "evening"}
                        />
                        <span>{slot.label}</span>
                        <span className="slot-option__time">{slotTime(slot.id)}</span>
                      </label>
                    ))}
                    <label className="slot-option">
                      <input type="checkbox" name="slots" value={FULL_DAY_SLOT} />
                      <span>Full day</span>
                      <span className="slot-option__time">All three slots</span>
                    </label>
                  </div>
                  <small className="muted">
                    {formatPrice(venue.price)} per slot, billed per slot. A full day holds all
                    three slots for {formatPrice(venue.price * 3)}.
                  </small>
                </div>

                <label className="field">
                  <span>Guests</span>
                  <input name="guests" type="number" min={1} max={venue.capacity} defaultValue={Math.min(20, venue.capacity)} required />
                </label>

                <label className="field">
                  <span>Note to the owner (optional)</span>
                  <textarea name="note" rows={3} maxLength={500} placeholder="Event type, setup needs, timings…" />
                </label>

                <button type="submit" className="button button--accent button--block">
                  Request these slots
                </button>
                <p className="small muted" style={{ margin: 0 }}>
                  No payment now. The owner reviews the request and confirms availability; a 25%
                  deposit is collected once they accept.
                </p>
              </form>
            ) : (
              <div className="notice" style={{ marginTop: "1rem" }}>
                You are signed in as an {user.role}. Only guest accounts can request bookings.{" "}
                <Link href="/register" style={{ textDecoration: "underline" }}>
                  Create a guest account
                </Link>
                .
              </div>
            )
          ) : (
            <div className="stack" style={{ marginTop: "1rem" }}>
              <p className="small muted" style={{ margin: 0 }}>
                Sign in as a guest to see the booking form and request this slot.
              </p>
              <Link href={`/login?next=/venues/${venue.slug}`} className="button button--accent button--block">
                Sign in to book
              </Link>
              <Link href="/register" className="button button--ghost button--block">
                Create an account
              </Link>
            </div>
          )}

          <hr className="divider" />
          <div className="stack small muted" style={{ gap: "0.45rem" }}>
            <span>📅 {formatDate(today)} onwards</span>
            <span>🕘 Slots: 9am–1pm, 2pm–6pm, 7pm–11pm</span>
            <span>📍 {venue.address}</span>
          </div>
        </aside>
      </div>
    </div>
  );
}
