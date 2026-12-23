import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import {
  blockVenueDateAction,
  unblockVenueDateAction,
  updateVenueAction,
} from "@/app/actions";
import { requireUser } from "@/lib/auth";
import { AMENITIES, VENUE_TYPES, WEEKDAYS } from "@/lib/db";
import { formatDate } from "@/lib/format";
import { getVenueBlocks, getVenueById } from "@/lib/queries";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Edit venue" };

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export default async function EditVenuePage({ params, searchParams }: Props) {
  const user = await requireUser("owner", "/owner");
  const { id } = await params;
  const venue = await getVenueById(Number(id));
  if (!venue || venue.owner_id !== user.id) notFound();

  const query = await searchParams;
  const error = one(query.error);
  const today = new Date().toISOString().slice(0, 10);
  const blocks = await getVenueBlocks(venue.id, today);

  return (
    <div className="wrap section" style={{ maxWidth: "860px" }}>
      <div className="row small muted" style={{ marginBottom: "1rem", gap: "0.4rem" }}>
        <Link href="/owner">Owner studio</Link>
        <span>/</span>
        <span>Edit {venue.name}</span>
      </div>

      <h1>Edit {venue.name}</h1>
      <p className="lede">
        Change the details guests see, swap the cover photo or keep dates off your calendar.
      </p>

      {one(query.saved) && <div className="alert alert--success">Changes saved.</div>}
      {one(query.blocked) && (
        <div className="alert alert--success">Date blocked. Guests cannot book it.</div>
      )}
      {one(query.unblocked) && (
        <div className="alert alert--success">Block removed. Guests can book the date again.</div>
      )}
      {error && <div className="alert alert--error">{error}</div>}

      <form action={updateVenueAction} className="panel" encType="multipart/form-data">
        <input type="hidden" name="venueId" value={venue.id} />
        <div className="form-grid">
          <div className="form-grid form-grid--two">
            <label className="field">
              <span>Venue name</span>
              <input name="name" required minLength={3} defaultValue={venue.name} />
            </label>
            <label className="field">
              <span>Space type</span>
              <select name="type" required defaultValue={venue.type}>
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
              defaultValue={venue.tagline}
            />
          </label>

          <div className="form-grid form-grid--two">
            <label className="field">
              <span>City</span>
              <input name="city" required defaultValue={venue.city} />
            </label>
            <label className="field">
              <span>Full address</span>
              <input name="address" required minLength={8} defaultValue={venue.address} />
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
                defaultValue={venue.capacity}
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
                defaultValue={venue.price}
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
              defaultValue={venue.description}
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
                    defaultChecked={venue.amenities.includes(amenity)}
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
              defaultValue={venue.highlights.join("\n")}
              placeholder={
                "Banquet chairs and tables for 100\nFast Wi-Fi\nPower backup\nWashrooms and changing room"
              }
            />
            <small className="muted">
              One feature per line, up to 12. These appear on your venue page so guests can
              picture the space. Try seating, Wi-Fi, power backup, washrooms, parking or décor.
            </small>
          </label>

          <div className="field">
            <span>Open days</span>
            <div className="checkbox-grid">
              {WEEKDAYS.map((day) => (
                <label className="checkbox" key={day.id}>
                  <input
                    type="checkbox"
                    name="openWeekdays"
                    value={day.id}
                    defaultChecked={venue.open_weekdays.includes(day.id)}
                  />
                  {day.label}
                </label>
              ))}
            </div>
            <small className="muted">
              Guests can only book on these weekdays. Choose at least one day.
            </small>
          </div>

          <label className="field">
            <span>New cover photo (optional, JPG / PNG / WebP, up to 4 MB)</span>
            <input name="photo" type="file" accept="image/jpeg,image/png,image/webp" />
            <small className="muted">Leave this empty to keep the current cover photo.</small>
          </label>

          <div className="row" style={{ justifyContent: "flex-end" }}>
            <Link href="/owner" className="button button--ghost">
              Cancel
            </Link>
            <button type="submit" className="button button--accent">
              Save changes
            </button>
          </div>
        </div>
      </form>

      <section id="calendar" className="panel" style={{ marginTop: "2rem" }}>
        <div className="panel__head">
          <h2 style={{ margin: 0 }}>Block dates</h2>
          <span className="small muted">{blocks.length} blocked</span>
        </div>
        <p className="small muted">
          A blocked date is closed for every slot. New requests for it are rejected. Requests
          already held keep their slots until you decline or the guest cancels.
        </p>

        <form action={blockVenueDateAction} className="form-grid" style={{ marginBottom: "1.25rem" }}>
          <input type="hidden" name="venueId" value={venue.id} />
          <div className="form-grid form-grid--two">
            <label className="field">
              <span>Date</span>
              <input type="date" name="date" required min={today} />
            </label>
            <label className="field">
              <span>Reason (optional)</span>
              <input name="reason" maxLength={160} placeholder="Private event, maintenance…" />
            </label>
          </div>
          <div className="row">
            <button type="submit" className="button button--accent">
              Block date
            </button>
          </div>
        </form>

        {blocks.length === 0 ? (
          <div className="notice">No blocked dates. Your whole calendar is open.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Reason</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {blocks.map((block) => (
                  <tr key={block.id}>
                    <td className="nowrap">{formatDate(block.date)}</td>
                    <td>{block.reason || "—"}</td>
                    <td className="nowrap">
                      <form action={unblockVenueDateAction}>
                        <input type="hidden" name="venueId" value={venue.id} />
                        <input type="hidden" name="date" value={block.date} />
                        <button type="submit" className="button button--ghost button--small">
                          Remove
                        </button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
