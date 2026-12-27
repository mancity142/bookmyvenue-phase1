import type { Db } from "./db";
import { getDb, SLOTS } from "./db";
import { expireStaleHolds } from "./expiry";

export type Venue = {
  id: number;
  owner_id: number;
  owner_name: string;
  slug: string;
  name: string;
  tagline: string;
  description: string;
  type: string;
  city: string;
  address: string;
  capacity: number;
  price: number;
  amenities: string[];
  /** Owner-listed features inside the venue, shown on the venue page. */
  highlights: string[];
  image: string;
  latitude: number | null;
  longitude: number | null;
  /** Weekday numbers (0 = Sunday) the venue is open for booking. */
  open_weekdays: number[];
  status: "pending" | "approved" | "rejected";
  rating: number | null;
  review_count: number;
  /** Comment and author of the newest review, for excerpt cards. */
  latest_review: string | null;
  latest_review_author: string | null;
  /** All review text joined together, used by semantic search. */
  review_text: string;
};

type VenueRow = Omit<Venue, "amenities" | "highlights" | "open_weekdays"> & {
  amenities: string;
  highlights: string;
  open_weekdays: string;
};

/** Parses a JSON text list column; bad or missing data reads as an empty list. */
function parseJsonList(value: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(value ?? "[]");
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function toVenue(row: VenueRow): Venue {
  const amenities = parseJsonList(row.amenities);
  const highlights = parseJsonList(row.highlights);

  const weekdays = new Set<number>();
  for (const part of (row.open_weekdays ?? "").split(",")) {
    if (!part.trim()) continue;
    const day = Number(part.trim());
    if (Number.isInteger(day) && day >= 0 && day <= 6) weekdays.add(day);
  }
  const open_weekdays = weekdays.size > 0 ? [...weekdays].sort((a, b) => a - b) : [0, 1, 2, 3, 4, 5, 6];

  // Embedded Postgres returns ROUND(AVG(...)) as text, so normalise it here.
  const rating = row.rating === null ? null : Number(row.rating);
  const latestReview = row.latest_review?.trim() ? row.latest_review : null;
  const latestReviewAuthor = row.latest_review_author?.trim() ? row.latest_review_author : null;

  return {
    ...row,
    rating: rating !== null && Number.isFinite(rating) ? rating : null,
    review_count: Number(row.review_count) || 0,
    latest_review: latestReview,
    latest_review_author: latestReview ? latestReviewAuthor : null,
    review_text: row.review_text ?? "",
    amenities,
    highlights,
    open_weekdays,
  };
}

const VENUE_SELECT = `
  SELECT v.*, v.price_per_slot AS price, u.name AS owner_name,
    (SELECT ROUND(AVG(r.rating), 1) FROM reviews r WHERE r.venue_id = v.id) AS rating,
    (SELECT COUNT(*) FROM reviews r WHERE r.venue_id = v.id) AS review_count,
    (SELECT r.comment FROM reviews r WHERE r.venue_id = v.id ORDER BY r.id DESC LIMIT 1)
      AS latest_review,
    (SELECT ru.name FROM reviews r JOIN users ru ON ru.id = r.user_id
      WHERE r.venue_id = v.id ORDER BY r.id DESC LIMIT 1) AS latest_review_author,
    COALESCE((SELECT STRING_AGG(r.comment, ' ') FROM reviews r WHERE r.venue_id = v.id), '')
      AS review_text
  FROM venues v
  JOIN users u ON u.id = v.owner_id
`;

export type VenueFilters = {
  q?: string;
  city?: string;
  type?: string;
  /** Minimum guests the venue must seat. */
  capacity?: number;
  /** Largest guest count the guest will consider; venues with a bigger capacity are excluded. */
  maxCapacity?: number;
  maxPrice?: number;
  amenity?: string;
  sort?: string;
  /** Candidate limit; defaults to 60 and is capped at 200. */
  limit?: number;
};

export async function listVenues(filters: VenueFilters, database?: Db): Promise<Venue[]> {
  const where = ["v.status = 'approved'"];
  const params: (string | number)[] = [];

  if (filters.q) {
    where.push("(v.name ILIKE ? OR v.tagline ILIKE ? OR v.city ILIKE ? OR v.type ILIKE ?)");
    const like = `%${filters.q}%`;
    params.push(like, like, like, like);
  }
  if (filters.city) {
    where.push("v.city = ?");
    params.push(filters.city);
  }
  if (filters.type) {
    where.push("v.type = ?");
    params.push(filters.type);
  }
  if (filters.capacity) {
    where.push("v.capacity >= ?");
    params.push(filters.capacity);
  }
  if (filters.maxCapacity) {
    where.push("v.capacity <= ?");
    params.push(filters.maxCapacity);
  }
  if (filters.maxPrice) {
    where.push("v.price_per_slot <= ?");
    params.push(filters.maxPrice);
  }
  if (filters.amenity) {
    where.push("v.amenities ILIKE ?");
    params.push(`%${filters.amenity}%`);
  }

  const order =
    filters.sort === "price-asc"
      ? "v.price_per_slot ASC"
      : filters.sort === "price-desc"
        ? "v.price_per_slot DESC"
        : filters.sort === "capacity"
          ? "v.capacity DESC"
          : "review_count DESC, v.capacity DESC";

  const limit = Math.min(Math.max(Math.floor(filters.limit ?? 60), 1), 200);
  const rows = await (database ?? (await getDb()))
    .prepare(`${VENUE_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`)
    .all<VenueRow>(...params, limit);

  return rows.map(toVenue);
}

export async function getVenueBySlug(slug: string, database?: Db): Promise<Venue | null> {
  const row = await (database ?? (await getDb()))
    .prepare(`${VENUE_SELECT} WHERE v.slug = ?`)
    .get<VenueRow>(slug);
  return row ? toVenue(row) : null;
}

export async function getVenueById(id: number): Promise<Venue | null> {
  const row = await (await getDb()).prepare(`${VENUE_SELECT} WHERE v.id = ?`).get<VenueRow>(id);
  return row ? toVenue(row) : null;
}

export async function getCities(): Promise<string[]> {
  const rows = await (await getDb())
    .prepare("SELECT DISTINCT city FROM venues WHERE status = 'approved' ORDER BY city")
    .all<{ city: string }>();
  return rows.map((row) => row.city);
}

export type Booking = {
  id: number;
  date: string;
  slot: string;
  guests: number;
  total: number;
  status: "pending" | "confirmed" | "declined" | "cancelled" | "expired";
  note: string;
  created_at: string;
  venue_id: number;
  venue_name: string;
  venue_slug: string;
  venue_image: string;
  venue_city: string;
  venue_price: number;
  renter_name?: string;
  renter_email?: string;
  /** Rows created by one request share this id; legacy rows have their own. */
  group_id: string;
  /** Guest who made the request (present on rows read for the owner side). */
  renter_id?: number;
  /** 25% deposit record, if one was opened when the booking was confirmed. */
  payment_status: "unpaid" | "authorised" | "paid" | "refunded";
  deposit: number | null;
  payment_reference: string | null;
};

/** One booking request, which may hold several slots on the same date. */
export type BookingGroup = {
  id: string;
  date: string;
  slots: string[];
  guests: number;
  total: number;
  status: Booking["status"];
  payment_status: Booking["payment_status"];
  deposit: number;
  /** Checkout handle for a deposit that is still due. */
  payment_reference: string | null;
  note: string;
  created_at: string;
  venue_id: number;
  venue_name: string;
  venue_slug: string;
  venue_image: string;
  venue_city: string;
  renter_id?: number;
  renter_name?: string;
  renter_email?: string;
  bookings: Booking[];
};

const SLOT_ORDER = new Map<string, number>(SLOTS.map((slot, index) => [slot.id, index]));

/** Folds per-slot rows back into the request the guest actually made. */
export function groupBookings(bookings: Booking[]): BookingGroup[] {
  const groups = new Map<string, Booking[]>();

  for (const booking of bookings) {
    const id = booking.group_id || `single-${booking.id}`;
    const rows = groups.get(id) ?? [];
    rows.push(booking);
    groups.set(id, rows);
  }

  return [...groups.entries()].map(([id, rows]) => {
    const ordered = [...rows].sort(
      (a, b) => (SLOT_ORDER.get(a.slot) ?? 99) - (SLOT_ORDER.get(b.slot) ?? 99),
    );
    const first = ordered[0];
    const allSame = (pick: (row: Booking) => string) => rows.every((row) => pick(row) === pick(first));

    const status = allSame((row) => row.status)
      ? first.status
      : rows.some((row) => row.status === "confirmed")
        ? "confirmed"
        : first.status;

    const deposits = rows.filter((row) => row.payment_status === "paid" || row.payment_status === "authorised");
    const paymentStatus = deposits.some((row) => row.payment_status === "authorised")
      ? "authorised"
      : deposits.some((row) => row.payment_status === "paid")
        ? "paid"
        : rows.some((row) => row.payment_status === "refunded")
          ? "refunded"
          : "unpaid";

    return {
      id,
      date: first.date,
      slots: ordered.map((row) => row.slot),
      guests: Math.max(...rows.map((row) => row.guests)),
      total: rows.reduce((sum, row) => sum + row.total, 0),
      status,
      payment_status: paymentStatus,
      deposit: rows.reduce((sum, row) => sum + (row.deposit ?? 0), 0),
      payment_reference: ordered.find((row) => row.payment_reference)?.payment_reference ?? null,
      note: first.note,
      created_at: first.created_at,
      venue_id: first.venue_id,
      venue_name: first.venue_name,
      venue_slug: first.venue_slug,
      venue_image: first.venue_image,
      venue_city: first.venue_city,
      renter_id: first.renter_id,
      renter_name: first.renter_name,
      renter_email: first.renter_email,
      bookings: ordered,
    };
  });
};

export async function getRenterBookings(userId: number, database?: Db): Promise<Booking[]> {
  const db = database ?? (await getDb());
  // Keep dashboards honest: an unanswered request past its deadline reads `expired`.
  await expireStaleHolds(db);
  return db
    .prepare(
      `SELECT b.*, v.name AS venue_name, v.slug AS venue_slug, v.image AS venue_image,
              v.city AS venue_city, v.price_per_slot AS venue_price,
              COALESCE(p.status, b.payment_status) AS payment_status,
              p.amount AS deposit, p.reference AS payment_reference
       FROM bookings b
       JOIN venues v ON v.id = b.venue_id
       LEFT JOIN payments p ON p.booking_id = b.id
       WHERE b.renter_id = ?
       ORDER BY b.date DESC, b.id DESC`,
    )
    .all<Booking>(userId);
}

export async function getOwnerVenues(ownerId: number): Promise<Venue[]> {
  const rows = await (await getDb())
    .prepare(`${VENUE_SELECT} WHERE v.owner_id = ? ORDER BY v.created_at DESC`)
    .all<VenueRow>(ownerId);
  return rows.map(toVenue);
}

export async function getOwnerBookings(ownerId: number, database?: Db): Promise<Booking[]> {
  const db = database ?? (await getDb());
  await expireStaleHolds(db);
  return db
    .prepare(
      `SELECT b.*, v.name AS venue_name, v.slug AS venue_slug, v.image AS venue_image,
              v.city AS venue_city, v.price_per_slot AS venue_price,
              u.name AS renter_name, u.email AS renter_email,
              COALESCE(p.status, b.payment_status) AS payment_status,
              p.amount AS deposit, p.reference AS payment_reference
       FROM bookings b
       JOIN venues v ON v.id = b.venue_id
       JOIN users u ON u.id = b.renter_id
       LEFT JOIN payments p ON p.booking_id = b.id
       WHERE v.owner_id = ?
       ORDER BY b.date ASC, b.id DESC`,
    )
    .all<Booking>(ownerId);
}

export async function getBookedSlots(
  venueId: number,
  fromDate: string,
  database?: Db,
): Promise<{ date: string; slot: string }[]> {
  return (await (database ?? getDb()))
    .prepare(
      `SELECT date, slot FROM bookings
       WHERE venue_id = ? AND date >= ? AND status IN ('pending', 'confirmed')`,
    )
    .all<{ date: string; slot: string }>(venueId, fromDate);
}

export type VenueBlock = {
  id: number;
  venue_id: number;
  date: string;
  reason: string;
  created_at: string;
};

/** Whole dates an owner keeps off the calendar, soonest first. */
export async function getVenueBlocks(
  venueId: number,
  fromDate?: string,
  database?: Db,
): Promise<VenueBlock[]> {
  const filter = fromDate ? " AND date >= ?" : "";
  const params: (number | string)[] = fromDate ? [venueId, fromDate] : [venueId];
  return (database ?? (await getDb()))
    .prepare(`SELECT * FROM venue_blocks WHERE venue_id = ?${filter} ORDER BY date ASC`)
    .all<VenueBlock>(...params);
}

export async function getBlockedDate(
  venueId: number,
  date: string,
  database?: Db,
): Promise<VenueBlock | null> {
  const row = await (database ?? (await getDb()))
    .prepare("SELECT * FROM venue_blocks WHERE venue_id = ? AND date = ?")
    .get<VenueBlock>(venueId, date);
  return row ?? null;
}

export async function getReviews(venueId: number) {
  return (await getDb())
    .prepare(
      `SELECT r.rating, r.comment, r.created_at, u.name AS author
       FROM reviews r JOIN users u ON u.id = r.user_id
       WHERE r.venue_id = ? ORDER BY r.id DESC`,
    )
    .all<{ rating: number; comment: string; created_at: string; author: string }>(venueId);
}

export type PendingVenue = {
  id: number;
  slug: string;
  name: string;
  type: string;
  city: string;
  description: string;
  capacity: number;
  price: number;
  image: string;
  owner_name: string;
  owner_email: string;
  created_at: string;
};

export async function getPendingVenues(): Promise<PendingVenue[]> {
  return (await getDb())
    .prepare(
      `SELECT v.id, v.slug, v.name, v.type, v.city, v.description, v.capacity,
              v.price_per_slot AS price, v.image, v.created_at,
              u.name AS owner_name, u.email AS owner_email
       FROM venues v JOIN users u ON u.id = v.owner_id
       WHERE v.status = 'pending'
       ORDER BY v.created_at ASC`,
    )
    .all<PendingVenue>();
}

export type AdminStats = {
  approved: number;
  pending: number;
  owners: number;
  renters: number;
  bookings: number;
  confirmed: number;
  gmv: number;
};

export async function getAdminStats(): Promise<AdminStats> {
  const db = await getDb();
  const one = async (sql: string, ...params: (string | number)[]) =>
    (await db.prepare(sql).get<{ n: number }>(...params))?.n ?? 0;

  return {
    approved: await one("SELECT COUNT(*) AS n FROM venues WHERE status = 'approved'"),
    pending: await one("SELECT COUNT(*) AS n FROM venues WHERE status = 'pending'"),
    owners: await one("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'"),
    renters: await one("SELECT COUNT(*) AS n FROM users WHERE role = 'renter'"),
    bookings: await one("SELECT COUNT(*) AS n FROM bookings"),
    confirmed: await one("SELECT COUNT(*) AS n FROM bookings WHERE status = 'confirmed'"),
    gmv: await one("SELECT COALESCE(SUM(total), 0) AS n FROM bookings WHERE status = 'confirmed'"),
  };
}

export async function getRecentBookings(limit = 8): Promise<Booking[]> {
  return (await getDb())
    .prepare(
      `SELECT b.*, v.name AS venue_name, v.slug AS venue_slug, v.image AS venue_image,
              v.city AS venue_city, v.price_per_slot AS venue_price, u.name AS renter_name,
              COALESCE(p.status, b.payment_status) AS payment_status,
              p.amount AS deposit, p.reference AS payment_reference
       FROM bookings b
       JOIN venues v ON v.id = b.venue_id
       JOIN users u ON u.id = b.renter_id
       LEFT JOIN payments p ON p.booking_id = b.id
       ORDER BY b.id DESC LIMIT ?`,
    )
    .all<Booking>(limit);
}
