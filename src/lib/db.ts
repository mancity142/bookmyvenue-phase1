import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hashPassword } from "./password";
import { depositFor, payoutFor } from "./payments";
import { backfillRequestNotifications } from "./notifications";

const DATA_DIR = path.join(process.cwd(), "data");
const DB_PATH = process.env.DATABASE_PATH ?? path.join(DATA_DIR, "bookmyvenue.db");

export const SLOTS = [
  { id: "morning", label: "Morning", time: "9:00 – 13:00" },
  { id: "afternoon", label: "Afternoon", time: "14:00 – 18:00" },
  { id: "evening", label: "Evening", time: "19:00 – 23:00" },
] as const;

/** Weekdays in display order (Monday first). Ids match JavaScript's UTC day number. */
export const WEEKDAYS = [
  { id: 1, label: "Monday" },
  { id: 2, label: "Tuesday" },
  { id: 3, label: "Wednesday" },
  { id: 4, label: "Thursday" },
  { id: 5, label: "Friday" },
  { id: 6, label: "Saturday" },
  { id: 0, label: "Sunday" },
] as const;

/** Every venue is open all week until its owner sets other open days. */
export const DEFAULT_OPEN_WEEKDAYS = "0,1,2,3,4,5,6";

export const VENUE_TYPES = [
  "Banquet hall",
  "Rooftop",
  "Café",
  "Creative studio",
  "Community hall",
  "Outdoor lawn",
  "Auditorium",
  "Boardroom",
] as const;

export const AMENITIES = [
  "Free parking",
  "Air conditioning",
  "Stage & lighting",
  "Sound system",
  "In-house catering",
  "Wi-Fi",
  "Wheelchair access",
  "Projector & screen",
  "Kitchen access",
  "Outdoor seating",
] as const;

declare global {
  // eslint-disable-next-line no-var
  var __bmvDb: Database.Database | undefined;
}

export function applySchema(db: Database.Database) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('renter', 'owner', 'admin')),
      whatsapp_phone TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS venues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      tagline TEXT NOT NULL,
      description TEXT NOT NULL,
      type TEXT NOT NULL,
      city TEXT NOT NULL,
      address TEXT NOT NULL,
      capacity INTEGER NOT NULL,
      price_per_slot INTEGER NOT NULL,
      amenities TEXT NOT NULL DEFAULT '[]',
      image TEXT NOT NULL,
      open_weekdays TEXT NOT NULL DEFAULT '0,1,2,3,4,5,6',
      latitude REAL,
      longitude REAL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    ${bookingsTableSql()}

    -- One deposit per booking. reference is the provider's handle for the charge and the
    -- idempotency key for webhook deliveries.
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      reference TEXT NOT NULL UNIQUE,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      status TEXT NOT NULL DEFAULT 'authorised'
        CHECK (status IN ('authorised', 'paid', 'refunded', 'failed')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      paid_at TEXT
    );

    CREATE INDEX IF NOT EXISTS payments_booking ON payments (booking_id);

    -- What the platform owes each venue once a deposit is collected. One row per
    -- booking; a refund cancels the pending row.
    CREATE TABLE IF NOT EXISTS payouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      amount INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'paid', 'cancelled')),
      reference TEXT UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      paid_at TEXT,
      -- Set when an administrator marks a manual transfer complete.
      paid_by INTEGER REFERENCES users(id),
      -- Reason the last provider transfer failed; the row stays pending.
      last_error TEXT
    );

    CREATE INDEX IF NOT EXISTS payouts_owner ON payouts (owner_id, status);

    -- Where the platform sends an owner's payout: one saved bank or UPI account per owner.
    -- account_number and ifsc are set for bank accounts, upi_id for UPI.
    CREATE TABLE IF NOT EXISTS payout_accounts (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      method TEXT NOT NULL CHECK (method IN ('bank', 'upi')),
      holder_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      account_number TEXT,
      ifsc TEXT,
      upi_id TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Operator-controlled platform settings, such as the flat commission percentage.
    -- Kept as key/value text so a new setting needs no migration.
    -- Append-only audit of verified payout status webhooks, including ignored ones.
    CREATE TABLE IF NOT EXISTS payout_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      transfer_id TEXT NOT NULL,
      event TEXT NOT NULL,
      payout_id INTEGER,
      outcome TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS payout_events_payout ON payout_events (payout_id, id);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Append-only audit of processed payment deliveries, including replays.
    CREATE TABLE IF NOT EXISTS payment_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reference TEXT NOT NULL,
      type TEXT NOT NULL,
      duplicate INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS payment_events_reference
      ON payment_events (reference, id);

    -- Exactly-once booking API: the caller's Idempotency-Key and a hash of the body
    -- decide between a replay and a conflicting reuse of the same key.
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'processing'
        CHECK (status IN ('processing', 'completed')),
      status_code INTEGER NOT NULL DEFAULT 201,
      response TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (key, user_id)
    );

    -- Notification outbox: a row is written with the event it describes and stays
    -- pending until a delivery run marks it sent. (user_id, kind, dedupe_key) makes
    -- queueing the same event twice a no-op.
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('booking.requested')),
      dedupe_key TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      action_url TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sent', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      sent_at TEXT,
      read_at TEXT,
      UNIQUE (user_id, kind, dedupe_key)
    );

    CREATE INDEX IF NOT EXISTS notifications_inbox ON notifications (user_id, id);
    CREATE INDEX IF NOT EXISTS notifications_unread
      ON notifications (user_id) WHERE read_at IS NULL;
    CREATE INDEX IF NOT EXISTS notifications_outbox ON notifications (status, id);

    -- Calendar blocks: an owner keeps a whole date off the calendar. Stored apart from
    -- bookings, so the live-slot unique index is not touched and a block never looks
    -- like a guest hold.
    CREATE TABLE IF NOT EXISTS venue_blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      venue_id INTEGER NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (venue_id, date)
    );

    CREATE INDEX IF NOT EXISTS venue_blocks_date ON venue_blocks (venue_id, date);

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      venue_id INTEGER NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (venue_id, user_id)
    );
  `);

  // Databases created before payments shipped still need the booking column.
  ensureColumn(
    db,
    "bookings",
    "payment_status",
    "TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'authorised', 'paid', 'refunded'))",
  );

  // Multi-slot bookings group their rows; older rows become single-row groups.
  ensureColumn(db, "bookings", "group_id", "TEXT NOT NULL DEFAULT ''");
  db.exec("UPDATE bookings SET group_id = 'legacy-' || id WHERE group_id = ''");

  // Hold expiry adds a status value, which SQLite only accepts by rebuilding the
  // table. The rebuild carries the payment_status and group_id columns added above.
  migrateBookingSchema(db);
  backfillHoldExpiry(db);
  createBookingIndexes(db);

  // Location data is optional so existing listings keep working without it.
  ensureColumn(db, "venues", "latitude", "REAL");
  ensureColumn(db, "venues", "longitude", "REAL");
  // Recurring availability: comma-separated weekday numbers, all seven by default.
  ensureColumn(db, "venues", "open_weekdays", "TEXT NOT NULL DEFAULT '0,1,2,3,4,5,6'");

  // Payouts settled by hand record which administrator sent the money.
  ensureColumn(db, "payouts", "paid_by", "INTEGER REFERENCES users(id)");
  ensureColumn(db, "payouts", "last_error", "TEXT");

  // Owners can save a WhatsApp number for outbox alerts.
  ensureColumn(db, "users", "whatsapp_phone", "TEXT");

  // Hosted gateway handles (for example a Razorpay order id and payment id) so a
  // signed webhook can be matched back to the deposit rows it settles.
  ensureColumn(db, "payments", "provider_order_id", "TEXT");
  ensureColumn(db, "payments", "provider_payment_id", "TEXT");
  db.exec(`
    CREATE INDEX IF NOT EXISTS payments_provider_order
      ON payments (provider_order_id) WHERE provider_order_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS payments_provider_payment
      ON payments (provider_payment_id) WHERE provider_payment_id IS NOT NULL;
  `);
}

/**
 * The current `bookings` definition. The hold-expiry migration rebuilds the table
 * from this same text, so a fresh database and a migrated one cannot drift apart.
 */
function bookingsTableSql(name = "bookings"): string {
  return `
    CREATE TABLE IF NOT EXISTS ${name} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      venue_id INTEGER NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
      renter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      slot TEXT NOT NULL,
      guests INTEGER NOT NULL,
      total INTEGER NOT NULL,
      -- Rows created by one request (one or more slots on the same date) share a group.
      group_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'confirmed', 'declined', 'cancelled', 'expired')),
      payment_status TEXT NOT NULL DEFAULT 'unpaid'
        CHECK (payment_status IN ('unpaid', 'authorised', 'paid', 'refunded')),
      note TEXT NOT NULL DEFAULT '',
      -- A pending request holds its slot only until this UTC timestamp.
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `;
}

/** Columns copied by the rebuild; `expires_at` is added separately with a default. */
const BOOKING_COLUMNS = [
  "id",
  "venue_id",
  "renter_id",
  "date",
  "slot",
  "guests",
  "total",
  "group_id",
  "status",
  "payment_status",
  "note",
  "created_at",
] as const;

function createBookingIndexes(db: Database.Database) {
  db.exec(`
    -- A venue can only be held by one live booking per date + slot.
    CREATE UNIQUE INDEX IF NOT EXISTS bookings_live_slot
      ON bookings (venue_id, date, slot)
      WHERE status IN ('pending', 'confirmed');

    CREATE INDEX IF NOT EXISTS bookings_renter ON bookings (renter_id);
    CREATE INDEX IF NOT EXISTS bookings_venue ON bookings (venue_id);
    CREATE INDEX IF NOT EXISTS bookings_group ON bookings (group_id);

    -- The sweeper only scans live holds, in deadline order.
    CREATE INDEX IF NOT EXISTS bookings_hold_expiry
      ON bookings (expires_at)
      WHERE status = 'pending';
  `);
}

/**
 * Adds the `expired` status to databases created before hold expiry shipped.
 * SQLite cannot edit a CHECK constraint in place, so the table is rebuilt inside a
 * single transaction: same ids, same rows, same references from `payments`.
 */
function migrateBookingSchema(db: Database.Database) {
  const current = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bookings'")
    .get() as { sql: string } | undefined;
  if (!current || current.sql.includes("'expired'")) return;

  const present = new Set(
    (db.prepare("PRAGMA table_info(bookings)").all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  const carried = BOOKING_COLUMNS.filter((column) => present.has(column));
  const expiresAt = present.has("expires_at")
    ? "expires_at"
    : "CASE WHEN status = 'pending' THEN datetime(created_at, '+48 hours') ELSE NULL END";

  // Foreign keys are enforced on this connection, so they must be off while the
  // referencing table is dropped and the rebuilt one takes its name.
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      db.exec(bookingsTableSql("bookings_new").replace("IF NOT EXISTS ", ""));
      db.exec(
        `INSERT INTO bookings_new (${carried.join(", ")}, expires_at)
         SELECT ${carried.join(", ")}, ${expiresAt} FROM bookings`,
      );
      db.exec("DROP TABLE bookings");
      db.exec("ALTER TABLE bookings_new RENAME TO bookings");
    })();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

/** Legacy pending rows inherit the default hold window from their creation time. */
function backfillHoldExpiry(db: Database.Database) {
  db.exec(
    "UPDATE bookings SET expires_at = datetime(created_at, '+48 hours') WHERE status = 'pending' AND expires_at IS NULL",
  );
}

function ensureColumn(db: Database.Database, table: string, column: string, definition: string) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (columns.some((entry) => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

type SeedVenue = {
  owner: "maya" | "dev" | "sana";
  name: string;
  slug: string;
  tagline: string;
  description: string;
  type: string;
  city: string;
  address: string;
  capacity: number;
  price: number;
  amenities: string[];
  image: string;
  status: "approved" | "pending";
};

const SEED_VENUES: SeedVenue[] = [
  {
    owner: "maya",
    name: "The Amber Banquet",
    slug: "the-amber-banquet",
    tagline: "Chandelier-lit banquets for weddings and receptions",
    description:
      "A 500-guest banquet hall with a raised stage, pre-function lawn and in-house catering kitchen. The Amber has hosted weddings, sangeets and company annual days for a decade. Our team handles setup, valet parking and a dedicated event manager for every booking.",
    type: "Banquet hall",
    city: "Bengaluru",
    address: "12th Main, Indiranagar, Bengaluru 560038",
    capacity: 500,
    price: 42000,
    amenities: ["Free parking", "Air conditioning", "Stage & lighting", "Sound system", "In-house catering", "Wheelchair access"],
    image: "/venues/banquet-hall.jpg",
    status: "approved",
  },
  {
    owner: "maya",
    name: "Skyline Rooftop",
    slug: "skyline-rooftop",
    tagline: "Open-air terrace with a city skyline backdrop",
    description:
      "A 120-guest rooftop terrace in Lower Parel with string lighting, lounge seating and a covered bar area. Perfect for birthday parties, product launches and team offsites. Rain cover available on request.",
    type: "Rooftop",
    city: "Mumbai",
    address: "Senapati Bapat Marg, Lower Parel, Mumbai 400013",
    capacity: 120,
    price: 18500,
    amenities: ["Outdoor seating", "Sound system", "Wi-Fi", "Kitchen access"],
    image: "/venues/rooftop-terrace.jpg",
    status: "approved",
  },
  {
    owner: "dev",
    name: "Studio Nine",
    slug: "studio-nine",
    tagline: "Daylight studio for workshops, shoots and small meets",
    description:
      "A quiet 40-person creative studio in Koregaon Park with north-facing windows, movable tables and a small kitchenette. Popular with art workshops, book clubs and photo shoots. Furniture can be rearranged freely.",
    type: "Creative studio",
    city: "Pune",
    address: "Lane 7, Koregaon Park, Pune 411001",
    capacity: 40,
    price: 6500,
    amenities: ["Wi-Fi", "Projector & screen", "Kitchen access", "Air conditioning"],
    image: "/venues/art-studio.jpg",
    status: "approved",
  },
  {
    owner: "dev",
    name: "The Reading Room Café",
    slug: "the-reading-room-cafe",
    tagline: "A cosy café corner for meetups and readings",
    description:
      "Book the mezzanine of an independent café in Jayanagar for your next meetup. Seats 50, includes a projector, and our baristas stay on for coffee service. Evening slots come with the full café to yourselves.",
    type: "Café",
    city: "Bengaluru",
    address: "4th Block, Jayanagar, Bengaluru 560011",
    capacity: 50,
    price: 5000,
    amenities: ["Wi-Fi", "In-house catering", "Projector & screen", "Air conditioning"],
    image: "/venues/cafe-lounge.jpg",
    status: "approved",
  },
  {
    owner: "sana",
    name: "Sunrise Community Hall",
    slug: "sunrise-community-hall",
    tagline: "Affordable, accessible hall for community events",
    description:
      "A no-frills 250-seat hall in Secunderabad run by a neighbourhood trust. Wheelchair accessible, with a stage, basic sound and a large kitchen. Ideal for cultural programmes, classes and society meetings.",
    type: "Community hall",
    city: "Hyderabad",
    address: "MG Road, Secunderabad, Hyderabad 500003",
    capacity: 250,
    price: 12000,
    amenities: ["Free parking", "Stage & lighting", "Sound system", "Wheelchair access", "Kitchen access"],
    image: "/venues/community-hall.jpg",
    status: "approved",
  },
  {
    owner: "sana",
    name: "Palm Grove Lawns",
    slug: "palm-grove-lawns",
    tagline: "Garden lawns under fairy lights",
    description:
      "Two acres of lawn in ECR with a permanent marquee, fairy lights through the palms and space for 350 guests. Caterers can use the service yard, and the venue is available for both daytime and evening functions.",
    type: "Outdoor lawn",
    city: "Chennai",
    address: "East Coast Road, Injambakkam, Chennai 600115",
    capacity: 350,
    price: 36000,
    amenities: ["Free parking", "Outdoor seating", "Stage & lighting", "Kitchen access"],
    image: "/venues/garden-lawn.jpg",
    status: "approved",
  },
  {
    owner: "sana",
    name: "Lakeside Pavilion",
    slug: "lakeside-pavilion",
    tagline: "A quiet lawn pavilion beside the lake",
    description:
      "A new 200-guest pavilion on the edge of Lake Pichola, with a covered deck and an open lawn. Currently awaiting platform approval — our team is finishing the photo shoot and safety checklist.",
    type: "Outdoor lawn",
    city: "Udaipur",
    address: "Rang Sagar Road, Udaipur 313001",
    capacity: 200,
    price: 24000,
    amenities: ["Outdoor seating", "Free parking", "Kitchen access"],
    image: "/venues/garden-lawn.jpg",
    status: "pending",
  },
  {
    owner: "dev",
    name: "The Makers' Loft",
    slug: "the-makers-loft",
    tagline: "Industrial loft for hackathons and team sprints",
    description:
      "A 60-person loft in HSR Layout with long shared tables, fast Wi-Fi, a whiteboard wall and unlimited filter coffee. Built for hackathons, design sprints and study groups.",
    type: "Creative studio",
    city: "Bengaluru",
    address: "27th Main, HSR Layout, Bengaluru 560102",
    capacity: 60,
    price: 8500,
    amenities: ["Wi-Fi", "Projector & screen", "Air conditioning", "Kitchen access"],
    image: "/venues/art-studio.jpg",
    status: "pending",
  },
];

/**
 * Real coordinates for the demo listings, so maps and distance search work on a
 * fresh database without calling a geocoder.
 */
const SEED_COORDINATES: Record<string, { latitude: number; longitude: number }> = {
  "the-amber-banquet": { latitude: 12.9719, longitude: 77.6412 },
  "skyline-rooftop": { latitude: 18.9986, longitude: 72.8258 },
  "studio-nine": { latitude: 18.5362, longitude: 73.894 },
  "the-reading-room-cafe": { latitude: 12.925, longitude: 77.5938 },
  "sunrise-community-hall": { latitude: 17.4399, longitude: 78.4983 },
  "palm-grove-lawns": { latitude: 12.9165, longitude: 80.253 },
  "lakeside-pavilion": { latitude: 24.572, longitude: 73.679 },
  "the-makers-loft": { latitude: 12.9121, longitude: 77.6446 },
};

function daysFromNow(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function seed(db: Database.Database) {
  const count = db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
  if (count.n > 0) return;

  const insertUser = db.prepare(
    "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)",
  );
  const password = hashPassword("Password123!");

  const maya = insertUser.run("Maya Kapoor", "owner@bookmyvenue.com", password, "owner").lastInsertRowid;
  const dev = insertUser.run("Dev Sharma", "dev@bookmyvenue.com", password, "owner").lastInsertRowid;
  const sana = insertUser.run("Sana Iyer", "sana@bookmyvenue.com", password, "owner").lastInsertRowid;
  const renter = insertUser.run("Riya Nair", "renter@bookmyvenue.com", password, "renter").lastInsertRowid;
  insertUser.run("Arjun Mehta", "arjun@example.com", password, "renter");
  insertUser.run("Platform Admin", "admin@bookmyvenue.com", password, "admin");

  const owners = { maya, dev, sana } as const;

  const insertVenue = db.prepare(`
    INSERT INTO venues (owner_id, slug, name, tagline, description, type, city, address,
                        capacity, price_per_slot, amenities, image, latitude, longitude, status)
    VALUES (@owner_id, @slug, @name, @tagline, @description, @type, @city, @address,
            @capacity, @price, @amenities, @image, @latitude, @longitude, @status)
  `);

  const venueIds = new Map<string, number>();
  for (const venue of SEED_VENUES) {
    const coordinates = SEED_COORDINATES[venue.slug];
    const { lastInsertRowid } = insertVenue.run({
      owner_id: owners[venue.owner],
      slug: venue.slug,
      name: venue.name,
      tagline: venue.tagline,
      description: venue.description,
      type: venue.type,
      city: venue.city,
      address: venue.address,
      capacity: venue.capacity,
      price: venue.price,
      amenities: JSON.stringify(venue.amenities),
      image: venue.image,
      latitude: coordinates?.latitude ?? null,
      longitude: coordinates?.longitude ?? null,
      status: venue.status,
    });
    venueIds.set(venue.slug, Number(lastInsertRowid));
  }

  const insertBooking = db.prepare(`
    INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const skylineBooking = Number(
    insertBooking.run(
      venueIds.get("skyline-rooftop"),
      renter,
      daysFromNow(9),
      "evening",
      60,
      18500,
      randomUUID(),
      "confirmed",
      "Team offsite — vegetarian dinner for 60.",
    ).lastInsertRowid,
  );
  insertBooking.run(
    venueIds.get("the-amber-banquet"),
    renter,
    daysFromNow(21),
    "afternoon",
    220,
    42000,
    randomUUID(),
    "pending",
    "Engagement ceremony, need 30 mins early access for decorators.",
  );

  const insertReview = db.prepare(
    "INSERT INTO reviews (venue_id, user_id, rating, comment) VALUES (?, ?, ?, ?)",
  );
  insertReview.run(venueIds.get("the-amber-banquet"), renter, 5, "Spotless hall, and the event manager handled our decor vendors without a fuss.");
  insertReview.run(venueIds.get("skyline-rooftop"), renter, 4, "The skyline at sunset is the whole show. Sound carried well, lift access is a bit slow.");
  insertReview.run(venueIds.get("the-reading-room-cafe"), renter, 5, "We booked the evening slot for a book club of 30. Quiet, warm, and the coffee kept coming.");

  // The seeded confirmed booking already has its 25% deposit settled, so the demo
  // dashboard and owner studio start with a realistic payment record.
  db.prepare(
    `INSERT INTO payments (booking_id, provider, reference, amount, status, paid_at)
     VALUES (?, 'demo', 'demo_seed_skyline', ?, 'paid', datetime('now'))`,
  ).run(skylineBooking, depositFor(18500));
  db.prepare("UPDATE bookings SET payment_status = 'paid' WHERE id = ?").run(skylineBooking);
  db.prepare(
    `INSERT INTO payouts (booking_id, owner_id, amount, status, reference, paid_at)
     VALUES (?, (SELECT owner_id FROM venues WHERE id = ?), ?, 'paid', 'demo_payout_seed', datetime('now'))`,
  ).run(skylineBooking, venueIds.get("skyline-rooftop"), payoutFor(18500));
}

/** Fills in the demo coordinates on databases seeded before maps shipped. */
function backfillCoordinates(db: Database.Database) {
  const update = db.prepare(
    "UPDATE venues SET latitude = ?, longitude = ? WHERE slug = ? AND (latitude IS NULL OR longitude IS NULL)",
  );
  for (const [slug, point] of Object.entries(SEED_COORDINATES)) {
    update.run(point.latitude, point.longitude, slug);
  }
}

/**
 * The demo marketplace (users, venues, bookings, reviews) is for local development.
 * A production database starts empty, so the only rows in it are real listings,
 * real guests and real payments. Set `SEED_DEMO_DATA=true` to seed anyway.
 */
export function demoSeedEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const flag = env.SEED_DEMO_DATA?.trim().toLowerCase();
  if (flag === "true" || flag === "1" || flag === "yes") return true;
  if (flag) return false;
  return env.NODE_ENV !== "production";
}

/** Opens (and migrates) the database. The demo seed only runs when asked for. */
export function openDb(options: { seedDemo?: boolean; path?: string } = {}): Database.Database {
  const file = options.path ?? DB_PATH;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  applySchema(db);
  if (options.seedDemo ?? demoSeedEnabled()) seed(db);
  backfillHoldExpiry(db);
  backfillCoordinates(db);
  // Owners get an inbox row for every request already waiting on them.
  backfillRequestNotifications(db);
  return db;
}

export function getDb(): Database.Database {
  if (globalThis.__bmvDb) return globalThis.__bmvDb;
  globalThis.__bmvDb = openDb();
  return globalThis.__bmvDb;
}
