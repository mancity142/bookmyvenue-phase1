import Link from "next/link";
import VenueCard from "@/components/VenueCard";
import { getCities, listVenues } from "@/lib/queries";
import { VENUE_TYPES } from "@/lib/db";

export default async function HomePage() {
  const venues = await listVenues({ sort: "recommended" });
  const cities = await getCities();
  const featured = venues.slice(0, 3);

  return (
    <>
      <section className="hero">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="hero__image" src="/venues/garden-lawn.jpg" alt="" aria-hidden />
        <div className="wrap hero__inner">
          <span className="eyebrow" style={{ color: "#f0cfa9" }}>
            Free and open · Phase 1 MVP
          </span>
          <h1>
            The right space for the occasion, <em>without the phone calls.</em>
          </h1>
          <p>
            Compare banquet halls, rooftops, cafés and community halls side by side. Real prices,
            live availability, and a booking that takes minutes instead of a week of calls.
          </p>
          <div className="hero__meta">
            <div>
              <strong>{venues.length}</strong>
              live venues
            </div>
            <div>
              <strong>{cities.length}</strong>
              cities
            </div>
            <div>
              <strong>0%</strong>
              platform fee
            </div>
          </div>
        </div>
      </section>

      <div className="wrap">
        <form className="search-card" action="/venues" method="get" role="search">
          <label className="field">
            <span>What are you planning?</span>
            <input
              name="q"
              placeholder="Wedding hall in Bangalore for 300 guests under ₹5 lakhs"
            />
          </label>
          <label className="field">
            <span>City</span>
            <select name="city" defaultValue="">
              <option value="">Any city</option>
              {cities.map((city) => (
                <option key={city} value={city}>
                  {city}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Guests</span>
            <input name="capacity" type="number" min={1} placeholder="Any" inputMode="numeric" />
          </label>
          <button type="submit" className="button button--accent">
            Search venues
          </button>
        </form>
        <div className="wrap">
          <p className="small muted" style={{ margin: "0.9rem 0 0" }}>
            Not sure where to start?{" "}
            <Link href="/assistant" style={{ textDecoration: "underline" }}>
              Ask the event assistant
            </Link>{" "}
            for a shortlist with free slots.
          </p>
        </div>
      </div>

      <section className="section">
        <div className="wrap">
          <div className="split" style={{ marginBottom: "1.75rem" }}>
            <div>
              <span className="eyebrow">Handpicked</span>
              <h2 style={{ margin: 0 }}>Spaces guests keep coming back to</h2>
            </div>
            <Link href="/venues" className="button button--ghost button--small">
              Browse all venues →
            </Link>
          </div>

          <div className="grid grid--venues">
            {featured.map((venue) => (
              <VenueCard key={venue.id} venue={venue} />
            ))}
          </div>
        </div>
      </section>

      <section className="section section--sand" id="how-it-works">
        <div className="wrap">
          <span className="eyebrow">How it works</span>
          <h2 style={{ maxWidth: "24ch" }}>From browsing to booked in three steps</h2>

          <div className="feature-grid" style={{ marginTop: "2rem" }}>
            <div className="feature">
              <div className="feature__num">01 — Discover</div>
              <h3>Search what fits</h3>
              <p>
                Filter by city, space type, capacity, price and amenities. Every listing shows what
                it costs per slot, before you talk to anyone.
              </p>
            </div>
            <div className="feature">
              <div className="feature__num">02 — Check</div>
              <h3>See real availability</h3>
              <p>
                Morning, afternoon and evening slots are held in the system the moment you request
                them, so no two events get double-booked.
              </p>
            </div>
            <div className="feature">
              <div className="feature__num">03 — Book</div>
              <h3>Request and confirm</h3>
              <p>
                Send a request with your guest count. The owner accepts or declines from their
                dashboard — no middlemen, no platform fee.
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="section">
        <div className="wrap grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
          <div>
            <span className="eyebrow">For guests</span>
            <h2>No hidden costs, no surprises</h2>
            <p className="lede">
              The price on the listing is the price you pay. Amenities, capacity and address are
              stated up front, and reviews come from people who actually booked the space.
            </p>
            <ul className="muted">
              <li>Transparent per-slot pricing</li>
              <li>Confirmed slots block double bookings</li>
              <li>Reviews from real guests</li>
            </ul>
          </div>
          <div>
            <span className="eyebrow">For space owners</span>
            <h2>Fill the calendar, keep control</h2>
            <p className="lede">
              A café with a quiet mezzanine, an art studio on Sundays, a community hall between
              programmes — list it, approve the requests you want, and get discovered by people
              nearby.
            </p>
            <ul className="muted">
              <li>Publish a listing in minutes</li>
              <li>Approve every booking yourself</li>
              <li>Community moderation keeps quality high</li>
            </ul>
          </div>
        </div>
      </section>

      <section className="section section--tight">
        <div className="wrap">
          <div className="cta">
            <div>
              <h2>Have a space that sits empty?</h2>
              <p>List it for free and start taking booking requests this week.</p>
            </div>
            <Link href="/register?role=owner" className="button button--accent">
              List your venue
            </Link>
          </div>
        </div>
      </section>

      <section className="section section--tight">
        <div className="wrap">
          <div className="notice">
            Looking for a specific kind of space? We cover{" "}
            {VENUE_TYPES.slice(0, -1).join(", ").toLowerCase()} and more across{" "}
            {cities.join(", ")}.
          </div>
        </div>
      </section>
    </>
  );
}
