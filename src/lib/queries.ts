import type Database from "better-sqlite3";
import { getDb } from "./db";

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
  image: string;
  status: "pending" | "approved" | "rejected";
  rating: number | null;
  review_count: number;
};

type VenueRow = Omit<Venue, "amenities"> & { amenities: string };

function toVenue(row: VenueRow): Venue {
  let amenities: string[] = [];
  try {
    const parsed = JSON.parse(row.amenities);
    if (Array.isArray(parsed)) amenities = parsed.map(String);
  } catch {
    amenities = [];
  }
  return { ...row, amenities };
}

const VENUE_SELECT = `
  SELECT v.*, v.price_per_slot AS price, u.name AS owner_name,
    (SELECT ROUND(AVG(r.rating), 1) FROM reviews r WHERE r.venue_id = v.id) AS rating,
    (SELECT COUNT(*) FROM reviews r WHERE r.venue_id = v.id) AS review_count
  FROM venues v
  JOIN users u ON u.id = v.owner_id
`;

export type VenueFilters = {
  q?: string;
  city?: string;
  type?: string;
  capacity?: number;
  maxPrice?: number;
  amenity?: string;
  sort?: string;
};

export function listVenues(filters: VenueFilters, database?: Database.Database): Venue[] {
  const where = ["v.status = 'approved'"];
  const params: (string | number)[] = [];

  if (filters.q) {
    where.push("(v.name LIKE ? OR v.tagline LIKE ? OR v.city LIKE ? OR v.type LIKE ?)");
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
  if (filters.maxPrice) {
    where.push("v.price_per_slot <= ?");
    params.push(filters.maxPrice);
  }
  if (filters.amenity) {
    where.push("v.amenities LIKE ?");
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

  const rows = (database ?? getDb())
    .prepare(`${VENUE_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT 60`)
    .all(...params) as VenueRow[];

  return rows.map(toVenue);
}

export function getVenueBySlug(slug: string, database?: Database.Database): Venue | null {
  const row = (database ?? getDb())
    .prepare(`${VENUE_SELECT} WHERE v.slug = ?`)
    .get(slug) as VenueRow | undefined;
  return row ? toVenue(row) : null;
}

export function getVenueById(id: number): Venue | null {
  const row = getDb().prepare(`${VENUE_SELECT} WHERE v.id = ?`).get(id) as VenueRow | undefined;
  return row ? toVenue(row) : null;
}

export function getCities(): string[] {
  const rows = getDb()
    .prepare("SELECT DISTINCT city FROM venues WHERE status = 'approved' ORDER BY city")
    .all() as { city: string }[];
  return rows.map((row) => row.city);
}

export type Booking = {
  id: number;
  date: string;
  slot: string;
  guests: number;
  total: number;
  status: "pending" | "confirmed" | "declined" | "cancelled";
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
  /** 25% deposit record, if one was opened when the booking was confirmed. */
  payment_status: "unpaid" | "authorised" | "paid" | "refunded";
  deposit: number | null;
  payment_reference: string | null;
};

export function getRenterBookings(userId: number): Booking[] {
  return getDb()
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
    .all(userId) as Booking[];
}

export function getOwnerVenues(ownerId: number): Venue[] {
  const rows = getDb()
    .prepare(`${VENUE_SELECT} WHERE v.owner_id = ? ORDER BY v.created_at DESC`)
    .all(ownerId) as VenueRow[];
  return rows.map(toVenue);
}

export function getOwnerBookings(ownerId: number): Booking[] {
  return getDb()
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
    .all(ownerId) as Booking[];
}

export function getBookedSlots(venueId: number, fromDate: string) {
  return getDb()
    .prepare(
      `SELECT date, slot FROM bookings
       WHERE venue_id = ? AND date >= ? AND status IN ('pending', 'confirmed')`,
    )
    .all(venueId, fromDate) as { date: string; slot: string }[];
}

export function getReviews(venueId: number) {
  return getDb()
    .prepare(
      `SELECT r.rating, r.comment, r.created_at, u.name AS author
       FROM reviews r JOIN users u ON u.id = r.user_id
       WHERE r.venue_id = ? ORDER BY r.id DESC`,
    )
    .all(venueId) as { rating: number; comment: string; created_at: string; author: string }[];
}

export type PendingVenue = {
  id: number;
  slug: string;
  name: string;
  type: string;
  city: string;
  capacity: number;
  price: number;
  image: string;
  owner_name: string;
  owner_email: string;
  created_at: string;
};

export function getPendingVenues(): PendingVenue[] {
  return getDb()
    .prepare(
      `SELECT v.id, v.slug, v.name, v.type, v.city, v.capacity,
              v.price_per_slot AS price, v.image, v.created_at,
              u.name AS owner_name, u.email AS owner_email
       FROM venues v JOIN users u ON u.id = v.owner_id
       WHERE v.status = 'pending'
       ORDER BY v.created_at ASC`,
    )
    .all() as PendingVenue[];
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

export function getAdminStats(): AdminStats {
  const one = (sql: string, ...params: (string | number)[]) =>
    (getDb().prepare(sql).get(...params) as { n: number }).n;

  return {
    approved: one("SELECT COUNT(*) AS n FROM venues WHERE status = 'approved'"),
    pending: one("SELECT COUNT(*) AS n FROM venues WHERE status = 'pending'"),
    owners: one("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'"),
    renters: one("SELECT COUNT(*) AS n FROM users WHERE role = 'renter'"),
    bookings: one("SELECT COUNT(*) AS n FROM bookings"),
    confirmed: one("SELECT COUNT(*) AS n FROM bookings WHERE status = 'confirmed'"),
    gmv: one("SELECT COALESCE(SUM(total), 0) AS n FROM bookings WHERE status = 'confirmed'"),
  };
}

export function getRecentBookings(limit = 8): Booking[] {
  return getDb()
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
    .all(limit) as Booking[];
}
