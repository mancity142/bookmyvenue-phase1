import Link from "next/link";
import { createVenueAction } from "@/app/actions";
import { requireUser } from "@/lib/auth";
import { AMENITIES, VENUE_TYPES } from "@/lib/db";

export const dynamic = "force-dynamic";

export const metadata = { title: "Add a venue" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export default async function NewVenuePage({ searchParams }: Props) {
  await requireUser("owner", "/owner/venues/new");
  const query = await searchParams;
  const error = one(query.error);

  return (
    <div className="wrap section" style={{ maxWidth: "860px" }}>
      <div className="row small muted" style={{ marginBottom: "1rem", gap: "0.4rem" }}>
        <Link href="/owner">Owner studio</Link>
        <span>/</span>
        <span>Add a venue</span>
      </div>

      <h1>List your space</h1>
      <p className="lede">
        Tell guests what the space is like, what it costs per slot and how many people it holds.
        Every new listing is reviewed by a moderator before it appears in search.
      </p>

      {error && <div className="alert alert--error">{error}</div>}

      <form action={createVenueAction} className="panel" encType="multipart/form-data">
        <div className="form-grid">
          <div className="form-grid form-grid--two">
            <label className="field">
              <span>Venue name</span>
              <input name="name" required minLength={3} placeholder="The Reading Room Café" />
            </label>
            <label className="field">
              <span>Space type</span>
              <select name="type" required defaultValue="">
                <option value="" disabled>
                  Choose a type
                </option>
                {VENUE_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="field">
            <span>Tagline</span>
            <input name="tagline" required minLength={8} maxLength={90} placeholder="A cosy café corner for meetups and readings" />
          </label>

          <div className="form-grid form-grid--two">
            <label className="field">
              <span>City</span>
              <input name="city" required placeholder="Bengaluru" />
            </label>
            <label className="field">
              <span>Full address</span>
              <input name="address" required minLength={8} placeholder="4th Block, Jayanagar, Bengaluru 560011" />
            </label>
          </div>

          <div className="form-grid form-grid--two">
            <label className="field">
              <span>Capacity (guests)</span>
              <input name="capacity" type="number" min={1} max={5000} required placeholder="50" />
            </label>
            <label className="field">
              <span>Price per slot (₹)</span>
              <input name="price" type="number" min={500} step={500} required placeholder="5000" />
            </label>
          </div>

          <label className="field">
            <span>Description</span>
            <textarea
              name="description"
              required
              minLength={40}
              maxLength={2000}
              rows={6}
              placeholder="What makes the space special? Layout, access, house rules, what is included in a slot…"
            />
          </label>

          <div className="field">
            <span>Amenities</span>
            <div className="checkbox-grid">
              {AMENITIES.map((amenity) => (
                <label className="checkbox" key={amenity}>
                  <input type="checkbox" name="amenities" value={amenity} />
                  {amenity}
                </label>
              ))}
            </div>
          </div>

          <label className="field">
            <span>Features inside the venue</span>
            <textarea
              name="highlights"
              rows={4}
              maxLength={1000}
              placeholder={
                "Banquet chairs and tables for 100\nFast Wi-Fi\nPower backup\nWashrooms and changing room"
              }
            />
            <small className="muted">
              One feature per line, up to 12. These appear on your venue page so guests can
              picture the space. Try seating, Wi-Fi, power backup, washrooms, parking or décor.
            </small>
          </label>

          <label className="field">
            <span>Cover photo (JPG / PNG / WebP, up to 4 MB)</span>
            <input name="photo" type="file" accept="image/jpeg,image/png,image/webp" />
            <small className="muted">No photo? We will use a gallery image that matches your space type.</small>
          </label>

          <div className="row" style={{ justifyContent: "flex-end" }}>
            <Link href="/owner" className="button button--ghost">
              Cancel
            </Link>
            <button type="submit" className="button button--accent">
              Submit for review
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
