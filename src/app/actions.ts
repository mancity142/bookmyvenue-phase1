"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { authenticate, createSession, destroySession, getCurrentUser, homeFor, type Role } from "@/lib/auth";
import { payDeposit } from "@/lib/checkout";
import { getDb, WEEKDAYS } from "@/lib/db";
import { hashPassword } from "@/lib/password";
import { getVenueById } from "@/lib/queries";
import {
  blockVenueDate,
  cancelBooking,
  createBookingGroup,
  emailTaken,
  respondToBooking,
  safeNextPath,
  unblockVenueDate,
  updateVenue,
  validateRegistration,
  validateSlotBooking,
  validateVenueDetails,
} from "@/lib/rules";
import { cityCentre, geocodeVenueAddress } from "@/lib/geo";
import { markAllNotificationsRead, setWhatsappPhone } from "@/lib/notifications";
import { savePayoutAccount, settlePayout } from "@/lib/payouts";
import { parseCommissionPercent, setCommissionBps } from "@/lib/settings";
import { availabilityKey, slotLocker } from "@/lib/slots";
import { uploadVenuePhoto } from "@/lib/storage";

function text(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function fail(path: string, message: string): never {
  const separator = path.includes("?") ? "&" : "?";
  redirect(`${path}${separator}error=${encodeURIComponent(message)}`);
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "venue";
}

export async function registerAction(form: FormData) {
  const name = text(form, "name");
  const email = text(form, "email").toLowerCase();
  const password = text(form, "password");
  const role = text(form, "role") === "owner" ? "owner" : "renter";

  const validation = validateRegistration({ name, email, password });
  if (!validation.ok) fail("/register", validation.message);

  const db = await getDb();
  if (await emailTaken(db, email)) {
    fail("/register", "An account with that email already exists. Try signing in.");
  }

  let userId = 0;
  try {
    const result = await db
      .prepare(
        "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?) RETURNING id",
      )
      .run(name, email, hashPassword(password), role);
    userId = result.lastInsertRowid;
  } catch (error) {
    // Two signups for the same address can pass the pre-check together; the unique
    // index is the real guard, and it should not surface as a 500.
    if (
      (error as { code?: string }).code === "23505" ||
      (error instanceof Error &&
        error.message.includes("duplicate key value violates unique constraint"))
    ) {
      fail("/register", "An account with that email already exists. Try signing in.");
    }
    throw error;
  }

  await createSession(userId);
  redirect(homeFor(role as Role));
}

export async function loginAction(form: FormData) {
  const email = text(form, "email");
  const password = text(form, "password");
  const next = text(form, "next");

  const user = await authenticate(email, password);
  if (!user) fail(`/login${next ? `?next=${encodeURIComponent(next)}` : ""}`, "Email or password is incorrect.");

  await createSession(user.id);
  redirect(safeNextPath(next, homeFor(user.role)));
}

export async function logoutAction() {
  await destroySession();
  redirect("/");
}

export async function createBookingAction(form: FormData) {
  const user = await getCurrentUser();
  const slug = text(form, "slug");
  if (!user) redirect(`/login?next=${encodeURIComponent(`/venues/${slug}`)}`);
  if (user.role !== "renter") fail(`/venues/${slug}`, "Sign in with a guest account to book a venue.");

  const venue = await getVenueById(Number(text(form, "venueId")));
  if (!venue || venue.status !== "approved") fail("/venues", "That venue is not available for booking.");

  const date = text(form, "date");
  const slots = form.getAll("slots").filter((value): value is string => typeof value === "string");
  const guests = Number(text(form, "guests"));

  const validation = validateSlotBooking({ date, slots, guests }, venue);
  if (!validation.ok) fail(`/venues/${slug}`, validation.message);

  const db = await getDb();
  const created = await createBookingGroup(
    db,
    {
      venueId: venue.id,
      renterId: user.id,
      date: validation.value.date,
      slots: validation.value.slots,
      guests: validation.value.guests,
      price: venue.price,
      note: text(form, "note"),
    },
    { locker: slotLocker() },
  );
  if (!created.ok) fail(`/venues/${slug}?date=${date}`, created.message);

  await slotLocker().forget(availabilityKey(venue.id, created.value.date));
  revalidatePath("/dashboard");
  revalidatePath("/owner");
  redirect("/dashboard?booked=1");
}

export async function cancelBookingAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const bookingId = Number(text(form, "bookingId"));
  const result = await cancelBooking(await getDb(), bookingId, user.id);
  if (!result.ok) fail("/dashboard", result.message);

  revalidatePath("/dashboard");
  revalidatePath("/owner");
  redirect("/dashboard?cancelled=1");
}

export async function markNotificationsReadAction() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  await markAllNotificationsRead(await getDb(), user.id);
  revalidatePath("/owner");
  redirect(user.role === "owner" ? "/owner" : homeFor(user.role));
}

/** Saves the owner's WhatsApp number for outbox alerts; an empty value clears it. */
export async function saveWhatsappPhoneAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner") redirect("/login?next=/owner");

  const saved = await setWhatsappPhone(await getDb(), user.id, text(form, "whatsappPhone"));
  if (!saved.ok) fail("/owner", saved.message);

  revalidatePath("/owner");
  redirect("/owner?whatsapp=1");
}

export async function payDepositAction(form: FormData) {
  const user = await getCurrentUser();
  const reference = text(form, "reference");
  if (!user) redirect(`/login?next=${encodeURIComponent(`/checkout/${reference}`)}`);
  if (user.role !== "renter") fail("/dashboard", "Only guest accounts can pay a deposit.");

  const result = await payDeposit(await getDb(), reference, user.id);
  if (!result.ok) fail(`/checkout/${reference}`, result.message);

  revalidatePath("/dashboard");
  revalidatePath("/owner");
  redirect(`/checkout/${reference}?paid=1`);
}

export async function respondToBookingAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner") redirect("/login");

  const bookingId = Number(text(form, "bookingId"));
  const decision = text(form, "decision") === "accept" ? "accept" : "decline";

  const result = await respondToBooking(await getDb(), bookingId, user.id, decision);
  if (!result.ok) fail("/owner", result.message);

  revalidatePath("/owner");
  revalidatePath("/dashboard");
  redirect("/owner?answered=1");
}

const FALLBACK_IMAGES: Record<string, string> = {
  "Banquet hall": "/venues/banquet-hall.jpg",
  Rooftop: "/venues/rooftop-terrace.jpg",
  "Creative studio": "/venues/art-studio.jpg",
  Auditorium: "/venues/community-hall.jpg",
  "Community hall": "/venues/community-hall.jpg",
  "Outdoor lawn": "/venues/garden-lawn.jpg",
};

async function saveUpload(file: File | null, failPath: string): Promise<string | null> {
  if (!file || file.size === 0) return null;

  const uploaded = await uploadVenuePhoto(file);
  if (uploaded && !uploaded.ok) {
    fail(failPath, uploaded.message);
  }
  return uploaded?.url ?? null;
}

export async function createVenueAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner") redirect("/login?next=/owner/venues/new");

  const validation = validateVenueDetails({
    name: text(form, "name"),
    tagline: text(form, "tagline"),
    description: text(form, "description"),
    type: text(form, "type"),
    city: text(form, "city"),
    address: text(form, "address"),
    capacity: Number(text(form, "capacity")),
    price: Number(text(form, "price")),
    amenities: form.getAll("amenities"),
    // New listings open every day; the edit page changes the open days.
    openWeekdays: WEEKDAYS.map((day) => day.id),
  });
  if (!validation.ok) fail("/owner/venues/new", validation.message);
  const details = validation.value;

  const uploaded = await saveUpload(form.get("photo") as File | null, "/owner/venues/new");
  const image = uploaded ?? FALLBACK_IMAGES[details.type] ?? "/venues/community-hall.jpg";

  // Best-effort geocoding; a listing never fails because the map service is down.
  const point = (await geocodeVenueAddress({ address: details.address, city: details.city })) ??
    cityCentre(details.city);

  const db = await getDb();
  let slug = slugify(details.name);
  const taken = db.prepare("SELECT 1 FROM venues WHERE slug = ?");
  let suffix = 2;
  const base = slug;
  while (await taken.get(slug)) {
    slug = `${base}-${suffix++}`;
  }

  await db
    .prepare(
      `INSERT INTO venues (owner_id, slug, name, tagline, description, type, city, address,
                        capacity, price_per_slot, amenities, image, latitude, longitude, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    )
    .run(
    user.id,
    slug,
    details.name,
    details.tagline,
    details.description,
    details.type,
    details.city,
    details.address,
    details.capacity,
    details.price,
    JSON.stringify(details.amenities),
    image,
    point?.latitude ?? null,
    point?.longitude ?? null,
  );

  revalidatePath("/owner");
  revalidatePath("/admin");
  redirect("/owner?submitted=1");
}

/** Saves an owner's changes to their own listing. Only the owning owner can edit it. */
export async function updateVenueAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner") redirect("/login?next=/owner");

  const venueId = Number(text(form, "venueId"));
  const existing = await getVenueById(venueId);
  if (!existing || existing.owner_id !== user.id) {
    fail("/owner", "That venue was not found.");
  }
  const path = `/owner/venues/${venueId}/edit`;

  const city = text(form, "city");
  const address = text(form, "address");
  const moved = city !== existing.city || address !== existing.address;
  // Best-effort geocoding, as on create; an unchanged address keeps its point.
  const point = moved
    ? (await geocodeVenueAddress({ address, city })) ?? cityCentre(city)
    : existing.latitude !== null && existing.longitude !== null
      ? { latitude: existing.latitude, longitude: existing.longitude }
      : null;

  const uploaded = await saveUpload(form.get("photo") as File | null, path);
  const result = await updateVenue(await getDb(), venueId, user.id, {
    name: text(form, "name"),
    tagline: text(form, "tagline"),
    description: text(form, "description"),
    type: text(form, "type"),
    city,
    address,
    capacity: Number(text(form, "capacity")),
    price: Number(text(form, "price")),
    amenities: form.getAll("amenities"),
    openWeekdays: form.getAll("openWeekdays"),
    image: uploaded,
    latitude: point?.latitude ?? null,
    longitude: point?.longitude ?? null,
  });
  if (!result.ok) fail(path, result.message);

  revalidatePath("/owner");
  revalidatePath("/venues");
  revalidatePath(`/venues/${result.value.slug}`);
  redirect(`${path}?saved=1`);
}

/** Blocks one whole date on an owner's own calendar. */
export async function blockVenueDateAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner") redirect("/login?next=/owner");

  const venueId = Number(text(form, "venueId"));
  const existing = await getVenueById(venueId);
  if (!existing || existing.owner_id !== user.id) {
    fail("/owner", "That venue was not found.");
  }
  const path = `/owner/venues/${venueId}/edit`;
  const date = text(form, "date");
  const result = await blockVenueDate(await getDb(), venueId, user.id, {
    date,
    reason: text(form, "reason"),
  });
  if (!result.ok) fail(path, result.message);

  await slotLocker().forget(availabilityKey(venueId, date));
  revalidatePath("/owner");
  revalidatePath(path);
  redirect(`${path}?blocked=1#calendar`);
}

/** Removes a calendar block, so guests can book the date again. */
export async function unblockVenueDateAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner") redirect("/login?next=/owner");

  const venueId = Number(text(form, "venueId"));
  const existing = await getVenueById(venueId);
  if (!existing || existing.owner_id !== user.id) {
    fail("/owner", "That venue was not found.");
  }
  const path = `/owner/venues/${venueId}/edit`;
  const date = text(form, "date");
  const result = await unblockVenueDate(await getDb(), venueId, user.id, date);
  if (!result.ok) fail(path, result.message);

  await slotLocker().forget(availabilityKey(venueId, date));
  revalidatePath("/owner");
  revalidatePath(path);
  redirect(`${path}?unblocked=1#calendar`);
}

export async function moderateVenueAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "admin") redirect("/login?next=/admin");

  const venueId = Number(text(form, "venueId"));
  const decision = text(form, "decision");
  if (decision !== "approve" && decision !== "reject") fail("/admin", "Unknown decision.");

  const updated = await (await getDb())
    .prepare("UPDATE venues SET status = ? WHERE id = ?")
    .run(decision === "approve" ? "approved" : "rejected", venueId);
  if (updated.changes === 0) fail("/admin", "That listing was not found.");

  revalidatePath("/admin");
  revalidatePath("/venues");
  redirect("/admin?moderated=1");
}

/**
 * Saves the flat commission percentage an administrator typed. The rate applies to
 * deposits captured from now on; payouts already queued keep the rate they were cut
 * at, so the ledger stays stable.
 */
export async function setCommissionAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "admin") redirect("/login?next=/admin");

  const parsed = parseCommissionPercent(text(form, "commission"));
  if (!parsed.ok) fail("/admin", parsed.message);

  const saved = await setCommissionBps(await getDb(), parsed.bps);
  if (!saved.ok) fail("/admin", saved.message);

  revalidatePath("/admin");
  redirect("/admin?commission=1");
}

/** Saves the owner's bank or UPI payout details; only the signed-in owner can set their own. */
export async function savePayoutAccountAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner") redirect("/login?next=/owner");

  const saved = await savePayoutAccount(await getDb(), user.id, {
    method: text(form, "method"),
    holderName: text(form, "holderName"),
    phone: text(form, "phone"),
    accountNumber: text(form, "accountNumber"),
    ifsc: text(form, "ifsc"),
    upiId: text(form, "upiId"),
  });
  if (!saved.ok) fail("/owner", saved.message);

  revalidatePath("/owner");
  redirect("/owner?payoutDetails=1");
}

/** Records that an operator has sent an owner's payout by bank or UPI. */
export async function markPayoutPaidAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "admin") redirect("/login?next=/admin");

  const payoutId = Number(text(form, "payoutId"));
  if (!Number.isInteger(payoutId) || payoutId < 1) fail("/admin", "That payout was not found.");

  const result = await settlePayout(await getDb(), payoutId, {
    reference: text(form, "reference"),
    paidBy: user.id,
  });
  if (!result.ok) fail("/admin", result.message);

  revalidatePath("/admin");
  revalidatePath("/owner");
  redirect("/admin?payout=1");
}

export async function reviewAction(form: FormData) {
  const user = await getCurrentUser();
  const slug = text(form, "slug");
  if (!user) redirect(`/login?next=${encodeURIComponent(`/venues/${slug}`)}`);

  if (user.role !== "renter") {
    fail(`/venues/${slug}`, "Only guest accounts can review a venue.");
  }

  const venueId = Number(text(form, "venueId"));
  const rating = Number(text(form, "rating"));
  const comment = text(form, "comment");

  const venue = await getVenueById(venueId);
  if (!venue) fail("/venues", "That venue no longer exists.");
  if (venue.status !== "approved") {
    fail(`/venues/${slug}`, "This listing is not open for reviews yet.");
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) fail(`/venues/${slug}`, "Choose a rating from 1 to 5 stars.");
  if (comment.length < 10) fail(`/venues/${slug}`, "Write at least 10 characters about your experience.");

  await (await getDb())
    .prepare(
      `INSERT INTO reviews (venue_id, user_id, rating, comment)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (venue_id, user_id)
       DO UPDATE SET rating = excluded.rating, comment = excluded.comment`,
    )
    .run(venueId, user.id, rating, comment.slice(0, 600));

  revalidatePath(`/venues/${slug}`);
  redirect(`/venues/${slug}?reviewed=1`);
}
