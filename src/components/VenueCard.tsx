import Link from "next/link";
import { formatPrice } from "@/lib/format";
import type { Venue } from "@/lib/queries";

type Props = {
  venue: Pick<
    Venue,
    | "slug"
    | "name"
    | "tagline"
    | "type"
    | "city"
    | "capacity"
    | "price"
    | "image"
    | "rating"
    | "review_count"
    | "latest_review"
    | "latest_review_author"
  >;
};

/** Short, single-line-safe excerpt of a review for the card. */
export function reviewExcerpt(text: string, max = 130): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

export default function VenueCard({ venue }: Props) {
  return (
    <Link href={`/venues/${venue.slug}`} className="venue-card">
      <div className="venue-card__media">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={venue.image} alt={venue.name} loading="lazy" />
        <span className="venue-card__tag">{venue.type}</span>
      </div>
      <div className="venue-card__body">
        <div className="venue-card__title">{venue.name}</div>
        <div className="venue-card__meta">
          <span>{venue.city}</span>
          <span>·</span>
          <span>Up to {venue.capacity} guests</span>
        </div>
        <p className="small muted" style={{ margin: 0 }}>
          {venue.tagline}
        </p>
        {venue.latest_review && (
          <div className="venue-card__review">
            <span className="venue-card__review-quote">“{reviewExcerpt(venue.latest_review)}”</span>
            <span className="venue-card__review-author">
              — {venue.latest_review_author ?? "Guest"}
            </span>
          </div>
        )}
        <div className="venue-card__foot">
          <div className="price">
            {formatPrice(venue.price)} <small>/ slot</small>
          </div>
          {venue.rating ? (
            <span className="rating">
              <span>★</span>
              {venue.rating.toFixed(1)}
              <span className="muted" style={{ fontWeight: 500 }}>
                ({venue.review_count})
              </span>
            </span>
          ) : (
            <span className="small muted">New listing</span>
          )}
        </div>
      </div>
    </Link>
  );
}
