import { errorJson, json, loggedRoute } from "@/lib/api";
import { SLOTS } from "@/lib/db";
import { dateWeekday, isCalendarDate } from "@/lib/rules";
import { getBlockedDate, getBookedSlots, getVenueBySlug } from "@/lib/queries";
import {
  AVAILABILITY_TTL_SECONDS,
  availabilityKey,
  slotLocker,
} from "@/lib/slots";

export const dynamic = "force-dynamic";

/**
 * GET /api/venues/[slug]/availability?date=YYYY-MM-DD
 *
 * Slot states for one day. Reads are cached for a few seconds because the venue page
 * and the booking form ask for the same grid; writes forget the key.
 */
export const GET = loggedRoute(
  "GET /api/venues/[slug]/availability",
  async (request: Request, context: { params: Promise<{ slug: string }> }) => {
  const { slug } = await context.params;
  const venue = await getVenueBySlug(slug);
  if (!venue || venue.status !== "approved") return errorJson("Venue not found.", 404);

  const url = new URL(request.url);
  const requested = url.searchParams.get("date")?.trim() ?? "";
  const date = requested || new Date().toISOString().slice(0, 10);
  if (!isCalendarDate(date)) return errorJson("date must be YYYY-MM-DD.", 400);

  const payload = await slotLocker().cached(
    availabilityKey(venue.id, date),
    AVAILABILITY_TTL_SECONDS,
    async () => {
      const taken = new Set(
        (await getBookedSlots(venue.id, date))
          .filter((row) => row.date === date)
          .map((row) => row.slot),
      );
      const closed = !venue.open_weekdays.includes(dateWeekday(date));
      const blocked = Boolean(await getBlockedDate(venue.id, date));

      return {
        venue: {
          id: venue.id,
          slug: venue.slug,
          name: venue.name,
          city: venue.city,
          latitude: venue.latitude,
          longitude: venue.longitude,
        },
        date,
        closed,
        blocked,
        slots: SLOTS.map((slot) => ({
          id: slot.id,
          label: slot.label,
          time: slot.time,
          price: venue.price,
          available: !closed && !blocked && !taken.has(slot.id),
        })),
      };
    },
  );

  return json(payload);
});
