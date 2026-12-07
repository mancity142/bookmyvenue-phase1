"use server";

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { authenticate, createSession, destroySession, getCurrentUser, homeFor, type Role } from "@/lib/auth";
import { AMENITIES, getDb, SLOTS, VENUE_TYPES } from "@/lib/db";
import { hashPassword } from "@/lib/password";
import { getVenueById } from "@/lib/queries";

function text(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function fail(path: string, message: string): never {
  const separator = path.includes("?") ? "&" : "?";
  redirect(`${path}${separator}error=${encodeURIComponent(message)}`);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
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

  if (name.length < 2) fail("/register", "Enter your full name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("/register", "Enter a valid email address.");
  if (password.length < 8) fail("/register", "Password must be at least 8 characters.");

  const db = getDb();
  const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
  if (existing) fail("/register", "An account with that email already exists. Try signing in.");

  const result = db
    .prepare("INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)")
    .run(name, email, hashPassword(password), role);

  await createSession(Number(result.lastInsertRowid));
  redirect(homeFor(role as Role));
}

export async function loginAction(form: FormData) {
  const email = text(form, "email");
  const password = text(form, "password");
  const next = text(form, "next");

  const user = await authenticate(email, password);
  if (!user) fail(`/login${next ? `?next=${encodeURIComponent(next)}` : ""}`, "Email or password is incorrect.");

  await createSession(user.id);
  redirect(next.startsWith("/") ? next : homeFor(user.role));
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

  const venue = getVenueById(Number(text(form, "venueId")));
  if (!venue || venue.status !== "approved") fail("/venues", "That venue is not available for booking.");

  const date = text(form, "date");
  const slot = text(form, "slot");
  const guests = Number(text(form, "guests"));

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today()) {
    fail(`/venues/${slug}`, "Choose today or a future date.");
  }
  if (!SLOTS.some((option) => option.id === slot)) {
    fail(`/venues/${slug}`, "Choose a valid time slot.");
  }
  if (!Number.isFinite(guests) || guests < 1 || guests > venue.capacity) {
    fail(`/venues/${slug}`, `Guest count must be between 1 and ${venue.capacity}.`);
  }

  const db = getDb();
  const clash = db
    .prepare(
      `SELECT id FROM bookings
       WHERE venue_id = ? AND date = ? AND slot = ? AND status IN ('pending', 'confirmed')`,
    )
    .get(venue.id, date, slot);
  if (clash) fail(`/venues/${slug}?date=${date}`, "That slot was just taken. Please pick another one.");

  try {
    db.prepare(
      `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, status, note)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
    ).run(venue.id, user.id, date, slot, guests, venue.price, text(form, "note").slice(0, 500));
  } catch {
    fail(`/venues/${slug}?date=${date}`, "That slot was just taken. Please pick another one.");
  }

  revalidatePath("/dashboard");
  revalidatePath("/owner");
  redirect("/dashboard?booked=1");
}

export async function cancelBookingAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const bookingId = Number(text(form, "bookingId"));
  const db = getDb();
  const booking = db
    .prepare("SELECT id, renter_id, status FROM bookings WHERE id = ?")
    .get(bookingId) as { id: number; renter_id: number; status: string } | undefined;

  if (!booking || booking.renter_id !== user.id) fail("/dashboard", "That booking was not found.");
  if (booking.status !== "pending" && booking.status !== "confirmed") {
    fail("/dashboard", "Only pending or confirmed bookings can be cancelled.");
  }

  db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(bookingId);
  revalidatePath("/dashboard");
  revalidatePath("/owner");
  redirect("/dashboard?cancelled=1");
}

export async function respondToBookingAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner") redirect("/login");

  const bookingId = Number(text(form, "bookingId"));
  const decision = text(form, "decision") === "accept" ? "confirmed" : "declined";

  const db = getDb();
  const row = db
    .prepare(
      `SELECT b.id, b.status FROM bookings b
       JOIN venues v ON v.id = b.venue_id
       WHERE b.id = ? AND v.owner_id = ?`,
    )
    .get(bookingId, user.id) as { id: number; status: string } | undefined;

  if (!row) fail("/owner", "That booking was not found.");
  if (row.status !== "pending") fail("/owner", "Only pending requests can be answered.");

  db.prepare("UPDATE bookings SET status = ? WHERE id = ?").run(decision, bookingId);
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

async function saveUpload(file: File | null): Promise<string | null> {
  if (!file || file.size === 0) return null;
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return null;
  if (file.size > 4 * 1024 * 1024) return null;

  const extension = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
  const name = `${randomUUID()}.${extension}`;
  const directory = path.join(process.cwd(), "public", "uploads");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, name), Buffer.from(await file.arrayBuffer()));
  return `/uploads/${name}`;
}

export async function createVenueAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner") redirect("/login?next=/owner/venues/new");

  const name = text(form, "name");
  const tagline = text(form, "tagline");
  const description = text(form, "description");
  const type = text(form, "type");
  const city = text(form, "city");
  const address = text(form, "address");
  const capacity = Number(text(form, "capacity"));
  const price = Number(text(form, "price"));

  if (name.length < 3) fail("/owner/venues/new", "Give your venue a name of at least 3 characters.");
  if (tagline.length < 8) fail("/owner/venues/new", "Add a one-line tagline (at least 8 characters).");
  if (description.length < 40) fail("/owner/venues/new", "Describe the space in at least 40 characters.");
  if (!VENUE_TYPES.includes(type as (typeof VENUE_TYPES)[number])) fail("/owner/venues/new", "Choose a venue type.");
  if (!city) fail("/owner/venues/new", "Enter the city.");
  if (address.length < 8) fail("/owner/venues/new", "Enter a full address so guests can find you.");
  if (!Number.isFinite(capacity) || capacity < 1 || capacity > 5000) fail("/owner/venues/new", "Capacity must be between 1 and 5000.");
  if (!Number.isFinite(price) || price < 500) fail("/owner/venues/new", "Price per slot must be at least ₹500.");

  const amenities = form
    .getAll("amenities")
    .filter((value): value is string => typeof value === "string")
    .filter((value) => AMENITIES.includes(value as (typeof AMENITIES)[number]));

  const uploaded = await saveUpload(form.get("photo") as File | null);
  const image = uploaded ?? FALLBACK_IMAGES[type] ?? "/venues/community-hall.jpg";

  const db = getDb();
  let slug = slugify(name);
  const taken = db.prepare("SELECT 1 FROM venues WHERE slug = ?");
  let suffix = 2;
  const base = slug;
  while (taken.get(slug)) {
    slug = `${base}-${suffix++}`;
  }

  db.prepare(
    `INSERT INTO venues (owner_id, slug, name, tagline, description, type, city, address,
                        capacity, price_per_slot, amenities, image, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
  ).run(
    user.id,
    slug,
    name,
    tagline,
    description,
    type,
    city,
    address,
    Math.round(capacity),
    Math.round(price),
    JSON.stringify(amenities),
    image,
  );

  revalidatePath("/owner");
  revalidatePath("/admin");
  redirect("/owner?submitted=1");
}

export async function moderateVenueAction(form: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "admin") redirect("/login?next=/admin");

  const venueId = Number(text(form, "venueId"));
  const decision = text(form, "decision");
  if (decision !== "approve" && decision !== "reject") fail("/admin", "Unknown decision.");

  getDb()
    .prepare("UPDATE venues SET status = ? WHERE id = ?")
    .run(decision === "approve" ? "approved" : "rejected", venueId);

  revalidatePath("/admin");
  revalidatePath("/venues");
  redirect("/admin?moderated=1");
}

export async function reviewAction(form: FormData) {
  const user = await getCurrentUser();
  const slug = text(form, "slug");
  if (!user) redirect(`/login?next=${encodeURIComponent(`/venues/${slug}`)}`);

  const venueId = Number(text(form, "venueId"));
  const rating = Number(text(form, "rating"));
  const comment = text(form, "comment");

  if (!getVenueById(venueId)) fail("/venues", "That venue no longer exists.");
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) fail(`/venues/${slug}`, "Choose a rating from 1 to 5 stars.");
  if (comment.length < 10) fail(`/venues/${slug}`, "Write at least 10 characters about your experience.");

  getDb()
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
