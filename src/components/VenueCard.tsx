import Link from "next/link";
import { formatPrice } from "@/lib/format";
import type { Venue } from "@/lib/queries";

type Props = {
  venue: Pick<
    Venue,
    "slug" | "name" | "tagline" | "type" | "city" | "capacity" | "price" | "image" | "rating" | "review_count"
  >;
};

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
