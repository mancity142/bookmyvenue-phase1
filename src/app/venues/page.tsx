import Link from "next/link";
import VenueCard from "@/components/VenueCard";
import { AMENITIES, VENUE_TYPES } from "@/lib/db";
import { getCities, listVenues } from "@/lib/queries";
import { searchVenues } from "@/lib/search";
import { VIBES } from "@/lib/semantic";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Browse venues",
  description: "Banquet halls, rooftops, cafés, studios and community halls with transparent pricing.",
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export default async function VenuesPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;

  const filters = {
    q: one(params.q),
    city: one(params.city),
    type: one(params.type),
    capacity: Number(one(params.capacity)) || 0,
    maxCapacity: Number(one(params.maxCapacity)) || 0,
    maxPrice: Number(one(params.price)) || 0,
    amenity: one(params.amenity),
    vibe: one(params.vibe),
    sort: one(params.sort) || "recommended",
  };

  const search = filters.q || filters.vibe ? await searchVenues(filters) : null;
  const venues = search ? search.venues : await listVenues(filters);
  const cities = await getCities();
  const understood = search
    ? [
        search.intent.city,
        search.intent.type
          ? filters.type
            ? search.intent.type
            : `${search.intent.type} (preferred)`
          : null,
        search.intent.minCapacity ? `${search.intent.minCapacity}+ guests` : null,
        search.intent.maxPrice
          ? `up to ₹${search.intent.maxPrice.toLocaleString("en-IN")} per slot`
          : null,
        ...search.intent.amenities,
        ...search.intent.occasions,
        search.intent.vibe
          ? (VIBES.find((vibe) => vibe.id === search.intent.vibe)?.label ?? search.intent.vibe)
          : null,
      ].filter(Boolean)
    : [];
  const hasFilters = Boolean(
    filters.q ||
      filters.city ||
      filters.type ||
      filters.capacity ||
      filters.maxCapacity ||
      filters.maxPrice ||
      filters.amenity ||
      filters.vibe,
  );

  return (
    <div className="wrap section">
      <div className="split" style={{ marginBottom: "2rem" }}>
        <div>
          <span className="eyebrow">Browse</span>
          <h1 style={{ margin: 0, fontSize: "clamp(1.9rem, 3vw, 2.6rem)" }}>
            {filters.city ? `Venues in ${filters.city}` : "Every space on BookMyVenue"}
          </h1>
          <p className="muted" style={{ marginTop: "0.5rem" }}>
            {venues.length} {venues.length === 1 ? "space" : "spaces"} available
            {filters.capacity ? ` for ${filters.capacity}+ guests` : ""}
            {filters.maxCapacity ? ` up to ${filters.maxCapacity} guests` : ""}
            {filters.q ? ` matching “${filters.q}”` : ""}.
          </p>
          {understood.length > 0 && (
            <p className="small muted" style={{ marginTop: "0.25rem" }}>
              Understood: {understood.join(" · ")}
            </p>
          )}
        </div>
        <Link href="/venues" className="button button--ghost button--small">
          {hasFilters ? "Clear filters" : "Back to home"}
        </Link>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 260px) minmax(0, 1fr)",
          gap: "2rem",
          alignItems: "start",
        }}
        className="browse-layout"
      >
        <form className="panel" action="/venues" method="get">
          <h3 style={{ marginBottom: "1rem" }}>Filters</h3>
          <div className="stack">
            <label className="field">
              <span>Search</span>
              <input
                name="q"
                defaultValue={filters.q}
                placeholder="Wedding hall in Bangalore for 300 guests under ₹5 lakhs"
              />
            </label>

            <label className="field">
              <span>City</span>
              <select name="city" defaultValue={filters.city}>
                <option value="">Any city</option>
                {cities.map((city) => (
                  <option key={city} value={city}>
                    {city}
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span>Space type</span>
              <select name="type" defaultValue={filters.type}>
                <option value="">Any type</option>
                {VENUE_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
            </label>

            <div className="row" style={{ gap: "0.6rem" }}>
              <label className="field" style={{ flex: 1 }}>
                <span>Min guests</span>
                <input name="capacity" type="number" min={1} defaultValue={filters.capacity || ""} />
              </label>
              <label className="field" style={{ flex: 1 }}>
                <span>Max guests</span>
                <input
                  name="maxCapacity"
                  type="number"
                  min={1}
                  defaultValue={filters.maxCapacity || ""}
                />
              </label>
            </div>

            <label className="field">
              <span>Max ₹ / slot</span>
              <input name="price" type="number" min={0} step={500} defaultValue={filters.maxPrice || ""} />
            </label>

            <label className="field">
              <span>Amenity</span>
              <select name="amenity" defaultValue={filters.amenity}>
                <option value="">Any amenity</option>
                {AMENITIES.map((amenity) => (
                  <option key={amenity} value={amenity}>
                    {amenity}
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span>Vibe</span>
              <select name="vibe" defaultValue={filters.vibe}>
                <option value="">Any vibe</option>
                {VIBES.map((vibe) => (
                  <option key={vibe.id} value={vibe.id}>
                    {vibe.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span>Sort by</span>
              <select name="sort" defaultValue={filters.sort}>
                <option value="recommended">Recommended</option>
                <option value="price-asc">Price: low to high</option>
                <option value="price-desc">Price: high to low</option>
                <option value="capacity">Largest capacity</option>
              </select>
            </label>

            <button type="submit" className="button button--block">
              Apply filters
            </button>
            <Link href="/venues" className="button button--ghost button--block">
              Reset
            </Link>
          </div>
        </form>

        <div>
          {venues.length === 0 ? (
            <div className="empty">
              <h3>No venues match those filters</h3>
              <p>Try widening the price range or removing the amenity filter.</p>
              <Link href="/venues" className="button">
                Reset filters
              </Link>
            </div>
          ) : (
            <div className="grid grid--venues">
              {venues.map((venue) => (
                <VenueCard key={venue.id} venue={venue} />
              ))}
            </div>
          )}
        </div>
      </div>

      <style>{`@media (max-width: 860px) { .browse-layout { grid-template-columns: 1fr !important; } }`}</style>
    </div>
  );
}
