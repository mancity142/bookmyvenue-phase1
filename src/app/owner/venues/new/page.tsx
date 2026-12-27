import Link from "next/link";
import { createVenueAction } from "@/app/actions";
import PhotoQualityMeter from "@/components/PhotoQualityMeter";
import { requireUser } from "@/lib/auth";
import { AMENITIES, VENUE_TYPES } from "@/lib/db";
import { draftListingFromNote } from "@/lib/onboarding";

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
  const roughNote = one(query.note);
  const draft = draftListingFromNote(roughNote);
  const hasDraft = roughNote.length > 0;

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

      <section className="panel" style={{ marginBottom: "1.5rem" }}>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Draft from a rough note</h2>
          <span className="small muted">Auto-fills the form below</span>
        </div>
        <p className="small muted" style={{ marginTop: "-0.3rem" }}>
          Paste what you have — for example “Sunrise Banquet, banquet hall in Bengaluru, seats 250,
          AC, parking, stage, kitchen, power backup, ₹18,000 per slot”. The form below fills in the
          type, city, capacity, price, amenities and features so you can check and edit them before
          submitting.
        </p>
        <form action="/owner/venues/new" method="get" className="stack">
          <label className="field">
            <span>Rough note</span>
            <textarea
              name="note"
              rows={3}
              maxLength={1500}
              defaultValue={roughNote}
              placeholder="A garden lawn in Chennai for 300 guests, parking, outdoor seating, kitchen, fairy lights, ₹30,000 per slot"
            />
          </label>
          <div className="row">
            <button type="submit" className="button button--ghost">
              Draft my listing
            </button>
            {hasDraft && (
              <Link href="/owner/venues/new" className="button button--quiet button--small">
                Clear draft
              </Link>
            )}
          </div>
        </form>
        {hasDraft && (
          <div className="alert alert--success" style={{ marginTop: "0.9rem" }}>
            Draft ready. Found:{" "}
            {[
              draft.type || null,
              draft.city || null,
              draft.capacity ? `${draft.capacity} guests` : null,
              draft.price ? `₹${draft.price.toLocaleString("en-IN")} per slot` : null,
              draft.amenities.length ? `${draft.amenities.length} amenities` : null,
              draft.highlights.length ? `${draft.highlights.length} features` : null,
            ]
              .filter(Boolean)
              .join(" · ") || "name, tagline and description"}
            . Check every field below before you submit.
          </div>
        )}
      </section>

      <form action={createVenueAction} className="panel" encType="multipart/form-data">
        <div className="form-grid">
          <div className="form-grid form-grid--two">
            <label className="field">
              <span>Venue name</span>
              <input
                name="name"
                required
                minLength={3}
                defaultValue={hasDraft ? draft.name : ""}
                placeholder="The Reading Room Café"
              />
            </label>
            <label className="field">
              <span>Space type</span>
              <select name="type" required defaultValue={draft.type || ""}>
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
            <input
              name="tagline"
              required
              minLength={8}
              maxLength={90}
              defaultValue={hasDraft ? draft.tagline : ""}
              placeholder="A cosy café corner for meetups and readings"
            />
          </label>

          <div className="form-grid form-grid--two">
            <label className="field">
              <span>City</span>
              <input name="city" required defaultValue={hasDraft ? draft.city : ""} placeholder="Bengaluru" />
            </label>
            <label className="field">
              <span>Full address</span>
              <input name="address" required minLength={8} placeholder="4th Block, Jayanagar, Bengaluru 560011" />
            </label>
          </div>

          <div className="form-grid form-grid--two">
            <label className="field">
              <span>Capacity (guests)</span>
              <input
                name="capacity"
                type="number"
                min={1}
                max={5000}
                required
                defaultValue={hasDraft && draft.capacity ? draft.capacity : ""}
                placeholder="50"
              />
            </label>
            <label className="field">
              <span>Price per slot (₹)</span>
              <input
                name="price"
                type="number"
                min={500}
                step={500}
                required
                defaultValue={hasDraft && draft.price ? draft.price : ""}
                placeholder="5000"
              />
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
              defaultValue={hasDraft ? draft.description : ""}
              placeholder="What makes the space special? Layout, access, house rules, what is included in a slot…"
            />
          </label>

          <div className="field">
            <span>Amenities</span>
            <div className="checkbox-grid">
              {AMENITIES.map((amenity) => (
                <label className="checkbox" key={amenity}>
                  <input
                    type="checkbox"
                    name="amenities"
                    value={amenity}
                    defaultChecked={hasDraft && draft.amenities.includes(amenity)}
                  />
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
              defaultValue={hasDraft ? draft.highlights.join("\n") : ""}
              placeholder={
                "Banquet chairs and tables for 100\nFast Wi-Fi\nPower backup\nWashrooms and changing room"
              }
            />
            <small className="muted">
              One feature per line, up to 12. These appear on your venue page so guests can
              picture the space. Try seating, Wi-Fi, power backup, washrooms, parking or décor.
            </small>
          </label>

          <PhotoQualityMeter />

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
