import { errorJson, json, loggedRoute, sessionUser } from "@/lib/api";
import { getDb } from "@/lib/db";
import { depositFor } from "@/lib/payments";
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  IDEMPOTENCY_HEADER,
  isValidIdempotencyKey,
  releaseIdempotencyKey,
  requestHash,
} from "@/lib/idempotency";
import {
  getOwnerBookings,
  getRenterBookings,
  getVenueBySlug,
  groupBookings,
} from "@/lib/queries";
import { BLOCKED_DATE_MESSAGE, createBookingGroup, isDateBlocked, validateSlotBooking } from "@/lib/rules";
import { noteContactProblem } from "@/lib/trust";
import { availabilityKey, slotLocker } from "@/lib/slots";

export const dynamic = "force-dynamic";

const ENDPOINT = "/api/bookings";

/** GET /api/bookings — the signed-in guest's requests, or an owner's received ones. */
export const GET = loggedRoute("GET /api/bookings", async (request: Request) => {
  const user = await sessionUser();
  if (!user) return errorJson("Sign in to see bookings.", 401);

  const scope = new URL(request.url).searchParams.get("scope");
  const wantsOwner = scope === "owner";

  if (wantsOwner && user.role !== "owner") {
    return errorJson("Only owners can list received bookings.", 403);
  }

  const rows = wantsOwner ? await getOwnerBookings(user.id) : await getRenterBookings(user.id);
  const groups = groupBookings(rows).map((group) => ({
    id: group.id,
    date: group.date,
    slots: group.slots,
    guests: group.guests,
    total: group.total,
    status: group.status,
    note: group.note,
    created_at: group.created_at,
    venue: {
      id: group.venue_id,
      name: group.venue_name,
      slug: group.venue_slug,
      city: group.venue_city,
      image: group.venue_image,
    },
    payment: { status: group.payment_status, deposit: group.deposit },
    ...(wantsOwner ? { renter: { name: group.renter_name, email: group.renter_email } } : {}),
  }));

  return json({ count: groups.length, groups });
});

/**
 * POST /api/bookings
 *
 * Body: { venueSlug, date: "YYYY-MM-DD", slots: ["morning", "evening"], guests, note? }
 * Header: Idempotency-Key (required).
 *
 * The key is claimed before any work, so a retried request returns the original 201
 * instead of creating a second booking. A key reused with a different body is 409.
 */
export const POST = loggedRoute("POST /api/bookings", async (request: Request) => {
  const user = await sessionUser();
  if (!user) return errorJson("Sign in to book a venue.", 401);
  if (user.role !== "renter") return errorJson("Only guest accounts can book a venue.", 403);

  const key = request.headers.get(IDEMPOTENCY_HEADER);
  if (!isValidIdempotencyKey(key)) {
    return errorJson(
      `Send an ${IDEMPOTENCY_HEADER} header: 8-128 letters, digits, '.', '_', ':' or '-'.`,
      400,
    );
  }

  let payload: Record<string, unknown>;
  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return errorJson("Body must be JSON.", 400);
  }

  const venueSlug = typeof payload.venueSlug === "string" ? payload.venueSlug.trim() : "";
  const date = typeof payload.date === "string" ? payload.date.trim() : "";
  const slots = Array.isArray(payload.slots) ? payload.slots : [];
  const guests = Number(payload.guests);
  const note = typeof payload.note === "string" ? payload.note : "";
  const noteProblem = noteContactProblem(note);
  if (noteProblem) return errorJson(noteProblem, 422);

  const hash = requestHash({ venueSlug, date, slots, guests, note });
  const db = await getDb();
  const claim = await claimIdempotencyKey(db, { key, userId: user.id, endpoint: ENDPOINT, hash });

  if (claim.state === "replay") {
    return json(JSON.parse(claim.body) as unknown, claim.statusCode, {
      "idempotent-replayed": "true",
    });
  }
  if (claim.state === "conflict" || claim.state === "in_progress") {
    return errorJson(claim.message, 409);
  }

  try {
    const venue = await getVenueBySlug(venueSlug);
    if (!venue || venue.status !== "approved") {
      await releaseIdempotencyKey(db, { key, userId: user.id });
      return errorJson("That venue is not available for booking.", 404);
    }

    const validation = validateSlotBooking(
      { date, slots: slots as string[], guests },
      venue,
    );
    if (!validation.ok) {
      await releaseIdempotencyKey(db, { key, userId: user.id });
      return errorJson(validation.message, 422);
    }

    if (await isDateBlocked(db, venue.id, validation.value.date)) {
      await releaseIdempotencyKey(db, { key, userId: user.id });
      return errorJson(BLOCKED_DATE_MESSAGE, 422);
    }

    const created = await createBookingGroup(
      db,
      {
        venueId: venue.id,
        renterId: user.id,
        date: validation.value.date,
        slots: validation.value.slots,
        guests: validation.value.guests,
        price: venue.price,
        note,
      },
      { locker: slotLocker() },
    );

    if (!created.ok) {
      await releaseIdempotencyKey(db, { key, userId: user.id });
      return errorJson(created.message, 409);
    }

    await slotLocker().forget(availabilityKey(venue.id, created.value.date));

    const response = {
      group: {
        id: created.value.groupId,
        date: created.value.date,
        slots: created.value.slots,
        guests: created.value.guests,
        total: created.value.total,
        status: "pending" as const,
      },
      bookingIds: created.value.bookingIds,
      deposit: depositFor(created.value.total),
      venue: { id: venue.id, name: venue.name, slug: venue.slug },
    };

    await completeIdempotencyKey(db, {
      key,
      userId: user.id,
      statusCode: 201,
      body: JSON.stringify(response),
    });

    return json(response, 201);
  } catch (error) {
    await releaseIdempotencyKey(db, { key, userId: user.id });
    throw error;
  }
});
