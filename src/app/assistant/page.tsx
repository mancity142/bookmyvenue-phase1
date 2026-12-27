import Link from "next/link";
import VenueCard from "@/components/VenueCard";
import { planEvent } from "@/lib/concierge";
import { VENUE_TYPES } from "@/lib/db";
import { formatShortDate } from "@/lib/format";
import { slotLabel } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Event assistant",
  description: "Describe your event and get a shortlist of spaces with free slots.",
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

const OCCASIONS = ["wedding", "party", "meeting", "workshop", "shoot", "cultural"];

export default async function AssistantPage({ searchParams }: Props) {
  const params = await searchParams;
  const today = new Date().toISOString().slice(0, 10);

  const input = {
    message: one(params.message),
    city: one(params.city),
    guests: Number(one(params.guests)) || undefined,
    budget: Number(one(params.budget)) || undefined,
    date: one(params.date),
    type: one(params.type),
    occasion: one(params.occasion),
  };

  const plan = await planEvent(input);

  return (
    <div className="wrap section" style={{ maxWidth: "980px" }}>
      <span className="eyebrow">Event assistant</span>
      <h1 style={{ marginBottom: "0.4rem" }}>Tell me about your event</h1>
      <p className="lede">
        Say what you are planning in your own words, or fill the details. The assistant asks for
        anything missing, ranks the spaces that fit and checks which slots are free on your date.
      </p>

      <form action="/assistant" method="get" className="panel">
        <div className="form-grid">
          <label className="field">
            <span>What are you planning?</span>
            <textarea
              name="message"
              rows={2}
              maxLength={300}
              defaultValue={input.message}
              placeholder="Affordable outdoor garden venue in Kochi for 200 guests with parking"
            />
          </label>
          <div className="form-grid form-grid--two">
            <label className="field">
              <span>City</span>
              <input name="city" defaultValue={input.city} placeholder="Bengaluru" />
            </label>
            <label className="field">
              <span>Occasion</span>
              <select name="occasion" defaultValue={input.occasion}>
                <option value="">Any occasion</option>
                {OCCASIONS.map((occasion) => (
                  <option key={occasion} value={occasion}>
                    {occasion[0].toUpperCase() + occasion.slice(1)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="form-grid form-grid--two">
            <label className="field">
              <span>Guests</span>
              <input
                name="guests"
                type="number"
                min={1}
                max={5000}
                inputMode="numeric"
                defaultValue={input.guests ?? ""}
                placeholder="200"
              />
            </label>
            <label className="field">
              <span>Budget per slot (₹)</span>
              <input
                name="budget"
                type="number"
                min={500}
                step={500}
                inputMode="numeric"
                defaultValue={input.budget ?? ""}
                placeholder="40000"
              />
            </label>
          </div>
          <div className="form-grid form-grid--two">
            <label className="field">
              <span>Date (checks live availability)</span>
              <input name="date" type="date" min={today} defaultValue={input.date} />
            </label>
            <label className="field">
              <span>Space type</span>
              <select name="type" defaultValue={input.type}>
                <option value="">Any type</option>
                {VENUE_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <Link href="/assistant" className="button button--ghost">
              Start over
            </Link>
            <button type="submit" className="button button--accent">
              Plan my event
            </button>
          </div>
        </div>
      </form>

      {plan.understood.length > 0 && (
        <p className="small muted" style={{ marginTop: "1rem" }}>
          Understood: {plan.understood.join(" · ")}
        </p>
      )}

      <div className="panel" style={{ marginTop: "1.25rem" }}>
        <strong className="small">Assistant</strong>
        <p style={{ margin: "0.4rem 0 0" }}>{plan.message}</p>
        {plan.questions.length > 0 && (
          <ul className="small muted" style={{ margin: "0.5rem 0 0" }}>
            {plan.questions.map((question) => (
              <li key={question}>{question}</li>
            ))}
          </ul>
        )}
      </div>

      {plan.picks.length > 0 && (
        <section style={{ marginTop: "2rem" }}>
          <div className="split" style={{ marginBottom: "1rem" }}>
            <div>
              <span className="eyebrow">Shortlist</span>
              <h2 style={{ margin: 0 }}>
                {plan.date ? `Free on ${formatShortDate(plan.date)}` : "Best matches for your plan"}
              </h2>
            </div>
            <Link href="/venues" className="button button--ghost button--small">
              Browse all venues →
            </Link>
          </div>
          <div className="grid grid--venues">
            {plan.picks.map((pick) => (
              <div key={pick.id} className="stack" style={{ gap: "0.6rem" }}>
                <VenueCard venue={pick} />
                <div className="panel" style={{ padding: "0.85rem 0.95rem" }}>
                  {plan.date && (
                    <div className="small" style={{ marginBottom: "0.45rem" }}>
                      <strong>Free slots:</strong>{" "}
                      {pick.open_slots.length > 0
                        ? pick.open_slots.map(slotLabel).join(", ")
                        : "Ask the owner"}
                    </div>
                  )}
                  <div className="chips" style={{ gap: "0.35rem" }}>
                    {pick.reasons.map((reason) => (
                      <span key={reason} className="chip">
                        {reason}
                      </span>
                    ))}
                  </div>
                  <div className="row" style={{ marginTop: "0.6rem" }}>
                    <Link
                      href={`/venues/${pick.slug}${plan.date ? `?date=${plan.date}` : ""}`}
                      className="button button--small"
                    >
                      View and request
                    </Link>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
