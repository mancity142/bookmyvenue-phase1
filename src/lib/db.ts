import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { hashPassword } from "./password";
import { depositFor, payoutFor } from "./payments";
import { holdWindowHours } from "./expiry";
import { backfillRequestNotifications } from "./notifications";

// Counts, sums and averages come back as JavaScript numbers, as they did with SQLite.
pg.types.setTypeParser(20, (value) => Number(value));
pg.types.setTypeParser(21, (value) => Number(value));
pg.types.setTypeParser(23, (value) => Number(value));
pg.types.setTypeParser(700, (value) => Number(value));
pg.types.setTypeParser(701, (value) => Number(value));
pg.types.setTypeParser(1700, (value) => Number(value));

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

/* ----------------------------------------------------------- database API */

export type SqlParam = string | number | boolean | null | undefined | Date | Buffer;

export type RunResult = {
  /** Rows inserted, updated or deleted. */
  changes: number;
  /** `id` of the inserted row when the statement ended with `RETURNING id`, else 0. */
  lastInsertRowid: number;
};

export type Statement = {
  get<T = Record<string, unknown>>(...params: SqlParam[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(...params: SqlParam[]): Promise<T[]>;
  run(...params: SqlParam[]): Promise<RunResult>;
};

export type Db = {
  prepare(sql: string): Statement;
  exec(sql: string): Promise<void>;
  /** Runs `fn` in one transaction (nested calls use savepoints). */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

const UTC_NOW = "to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')";

/**
 * Rewrites the small SQLite idioms this codebase uses into Postgres:
 * `?` placeholders become `$1..$n` and `datetime('now')` becomes the same UTC
 * text timestamp the rest of the code compares as strings.
 */
export function translateSql(sql: string): string {
  let out = "";
  let index = 0;
  let inQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      if (inQuote && sql[i + 1] === "'") {
        out += "''";
        i += 1;
        continue;
      }
      inQuote = !inQuote;
      out += ch;
      continue;
    }
    if (!inQuote && ch === "?") {
      index += 1;
      out += `$${index}`;
      continue;
    }
    out += ch;
  }
  return out.replace(/datetime\('now'\)/g, UTC_NOW);
}

function normaliseParams(params: SqlParam[]): unknown[] {
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (value instanceof Date) return value.toISOString();
    return value;
  });
}

type RawResult = { rows: Record<string, unknown>[]; changes: number };

interface Driver {
  query(sql: string, params: unknown[]): Promise<RawResult>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function makeDb(driver: Driver): Db {
  return {
    prepare(sql) {
      const translated = translateSql(sql);
      const returning = /\breturning\b/i.test(sql);
      return {
        async all<T>(...params: SqlParam[]) {
          const result = await driver.query(translated, normaliseParams(params));
          return result.rows as T[];
        },
        async get<T>(...params: SqlParam[]) {
          const result = await driver.query(translated, normaliseParams(params));
          return result.rows[0] as T | undefined;
        },
        async run(...params: SqlParam[]) {
          const result = await driver.query(translated, normaliseParams(params));
          return {
            changes: returning ? result.rows.length : result.changes,
            lastInsertRowid: returning ? Number(result.rows[0]?.id ?? 0) : 0,
          };
        },
      };
    },
    async exec(sql) {
      await driver.exec(translateSql(sql));
    },
    transaction<T>(fn: () => Promise<T>) {
      return driver.transaction(fn);
    },
    close() {
      return driver.close();
    },
  };
}

function usesSsl(url: string): boolean {
  if (/sslmode=(disable|prefer)/i.test(url)) return false;
  if (/sslmode=require/i.test(url)) return true;
  try {
    const host = new URL(url).hostname;
    return host !== "localhost" && host !== "127.0.0.1" && host !== "::1";
  } catch {
    return false;
  }
}

/** Postgres driver used in production and against any `DATABASE_URL` (Neon, RDS, local). */
class PgDriver implements Driver {
  private readonly pool: pg.Pool;
  private readonly clients = new AsyncLocalStorage<pg.PoolClient>();
  private savepoints = 0;

  constructor(url: string) {
    this.pool = new pg.Pool({
      connectionString: url,
      ssl: usesSsl(url) ? { rejectUnauthorized: false } : undefined,
      max: Number(process.env.DATABASE_POOL_SIZE) || 5,
    });
    // An idle client can drop (for example a Neon scale-to-zero); the pool opens a new one on the next query.
    this.pool.on("error", () => {});
  }

  async query(sql: string, params: unknown[]): Promise<RawResult> {
    const client = this.clients.getStore();
    const result = client
      ? await client.query(sql, params)
      : await this.pool.query(sql, params);
    return { rows: result.rows as Record<string, unknown>[], changes: result.rowCount ?? 0 };
  }

  async exec(sql: string): Promise<void> {
    const client = this.clients.getStore();
    await (client ?? this.pool).query(sql);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const active = this.clients.getStore();
    if (active) {
      const name = `bmv_sp_${++this.savepoints}`;
      await active.query(`SAVEPOINT ${name}`);
      try {
        const value = await fn();
        await active.query(`RELEASE SAVEPOINT ${name}`);
        return value;
      } catch (error) {
        await active.query(`ROLLBACK TO SAVEPOINT ${name}`);
        throw error;
      }
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const value = await this.clients.run(client, fn);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

type PGliteInstance = {
  query(sql: string, params?: unknown[]): Promise<{
    rows: Record<string, unknown>[];
    affectedRows?: number;
  }>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
};

/**
 * Embedded Postgres (PGlite) for local development and tests when no `DATABASE_URL`
 * is set. It speaks the same SQL as the server driver, so the two cannot drift.
 */
class PgliteDriver implements Driver {
  private depth = 0;
  private savepoints = 0;

  constructor(
    private readonly pglite: PGliteInstance,
    private readonly onClose?: () => void,
  ) {}

  async query(sql: string, params: unknown[]): Promise<RawResult> {
    const result = await this.pglite.query(sql, params);
    return { rows: result.rows ?? [], changes: result.affectedRows ?? 0 };
  }

  async exec(sql: string): Promise<void> {
    await this.pglite.exec(sql);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.depth > 0) {
      const name = `bmv_sp_${++this.savepoints}`;
      await this.pglite.query(`SAVEPOINT ${name}`);
      this.depth += 1;
      try {
        const value = await fn();
        await this.pglite.query(`RELEASE SAVEPOINT ${name}`);
        return value;
      } catch (error) {
        await this.pglite.query(`ROLLBACK TO SAVEPOINT ${name}`);
        throw error;
      } finally {
        this.depth -= 1;
      }
    }

    await this.pglite.query("BEGIN");
    this.depth += 1;
    try {
      const value = await fn();
      await this.pglite.query("COMMIT");
      return value;
    } catch (error) {
      await this.pglite.query("ROLLBACK");
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  async close(): Promise<void> {
    if (this.onClose) this.onClose();
    else await this.pglite.close();
  }
}

/* ------------------------------------------------------------------ schema */

/**
 * Creates every table and index the app needs. Safe to run on every start:
 * each statement is `IF NOT EXISTS`, so it doubles as the migration step.
 */
export async function applySchema(db: Db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('renter', 'owner', 'admin')),
      whatsapp_phone TEXT,
      -- Google's stable account id once the user signs in with Google.
      google_sub TEXT,
      -- Bumped on password change/reset and sign out everywhere to revoke old cookies.
      session_version INTEGER NOT NULL DEFAULT 0,
      -- Set when the email is confirmed (or by Google sign-in). NULL blocks password sign-in.
      email_verified_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower ON users (lower(email));
    CREATE UNIQUE INDEX IF NOT EXISTS users_google_sub
      ON users (google_sub) WHERE google_sub IS NOT NULL;

    CREATE TABLE IF NOT EXISTS venues (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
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
      -- Owner-listed features inside the venue, shown on the venue page (JSON list of text).
      highlights TEXT NOT NULL DEFAULT '[]',
      image TEXT NOT NULL,
      open_weekdays TEXT NOT NULL DEFAULT '0,1,2,3,4,5,6',
      latitude DOUBLE PRECISION,
      longitude DOUBLE PRECISION,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    ALTER TABLE venues ADD COLUMN IF NOT EXISTS highlights TEXT NOT NULL DEFAULT '[]';

    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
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

    -- One deposit per booking. reference is the provider's handle for the charge and the
    -- idempotency key for webhook deliveries.
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      booking_id INTEGER NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      reference TEXT NOT NULL UNIQUE,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      status TEXT NOT NULL DEFAULT 'authorised'
        CHECK (status IN ('authorised', 'paid', 'refunded', 'failed')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      paid_at TEXT,
      provider_order_id TEXT,
      provider_payment_id TEXT
    );

    CREATE INDEX IF NOT EXISTS payments_booking ON payments (booking_id);
    CREATE INDEX IF NOT EXISTS payments_provider_order
      ON payments (provider_order_id) WHERE provider_order_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS payments_provider_payment
      ON payments (provider_payment_id) WHERE provider_payment_id IS NOT NULL;

    -- What the platform owes each venue once a deposit is collected. One row per
    -- booking; a refund cancels the pending row.
    CREATE TABLE IF NOT EXISTS payouts (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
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

    -- Append-only audit of verified payout status webhooks, including ignored ones.
    CREATE TABLE IF NOT EXISTS payout_events (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      transfer_id TEXT NOT NULL,
      event TEXT NOT NULL,
      payout_id INTEGER,
      outcome TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS payout_events_payout ON payout_events (payout_id, id);

    -- Operator-controlled platform settings, such as the flat commission percentage.
    -- Kept as key/value text so a new setting needs no migration.
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- One-time data fixes already applied to existing rows.
    CREATE TABLE IF NOT EXISTS data_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Append-only audit of processed payment deliveries, including replays.
    CREATE TABLE IF NOT EXISTS payment_events (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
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
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('booking.requested', 'account.password_reset', 'account.email_verification')),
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

    -- Existing databases get the wider notification kinds; the seed sends booking requests.
    ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_kind_check;
    ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
      CHECK (kind IN ('booking.requested', 'account.password_reset', 'account.email_verification'));

    -- Sliding-window events for sign-in and password-reset limits. Keys look like
    -- 'login:email:a@b.c' or 'reset:ip:203.0.113.5'.
    CREATE TABLE IF NOT EXISTS throttle_events (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      identifier TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS throttle_events_identifier
      ON throttle_events (identifier, created_at);

    -- Single-use password reset tokens; only the SHA-256 hash of the token is stored.
    CREATE TABLE IF NOT EXISTS password_resets (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS password_resets_user ON password_resets (user_id, id);

    -- Single-use email verification tokens; only the SHA-256 hash of the token is stored.
    CREATE TABLE IF NOT EXISTS email_verifications (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS email_verifications_user ON email_verifications (user_id, id);

    -- Calendar blocks: an owner keeps a whole date off the calendar. Stored apart from
    -- bookings, so the live-slot unique index is not touched and a block never looks
    -- like a guest hold.
    CREATE TABLE IF NOT EXISTS venue_blocks (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      venue_id INTEGER NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (venue_id, date)
    );

    CREATE INDEX IF NOT EXISTS venue_blocks_date ON venue_blocks (venue_id, date);

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      venue_id INTEGER NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (venue_id, user_id)
    );

    -- A venue can only be held by one live booking per date + slot. This partial
    -- unique index is the double-booking guard, exactly as it was on SQLite.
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

/* -------------------------------------------------------------------- seed */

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
  /** Features inside the venue that guests see on the venue page. */
  highlights: string[];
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
    highlights: [
      "Banquet chairs and round tables for 500 guests",
      "Bridal room and green room for the couple",
      "Backup power for lights and sound",
      "Valet parking at the gate",
      "LED stage backdrop and dance floor",
    ],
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
    highlights: [
      "Lounge sofas, high tables and bar stools",
      "Festoon lights across the terrace",
      "Covered canopy for rainy evenings",
      "Bluetooth sound system",
    ],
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
    highlights: [
      "Movable tables and 40 chairs",
      "Whiteboard wall for workshops",
      "Large daylight windows",
      "Tea and coffee counter",
    ],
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
    highlights: [
      "Café tables and armchairs for 50",
      "Barista coffee service during your slot",
      "Mezzanine reading nook",
      "Bookshelf backdrop for photos",
    ],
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
    highlights: [
      "Stackable chairs and tables for 250",
      "Two green rooms for performers",
      "Ceiling fans and drinking water",
      "Backup power for the stage",
    ],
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
    highlights: [
      "Marquee with drapes for 350 guests",
      "Fairy lights through the palms",
      "Service yard for outside caterers",
      "Bridal entry walkway",
    ],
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
    highlights: [
      "Covered deck and open lawn seating",
      "Sunset-facing chairs by the water",
      "Kitchen counter for caterers",
    ],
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
    highlights: [
      "Long shared tables and ergonomic chairs",
      "Whiteboard wall for sprints",
      "Filter coffee counter",
      "Power sockets at every table",
    ],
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

async function seed(db: Db) {
  const count = await db.prepare("SELECT COUNT(*) AS n FROM users").get<{ n: number }>();
  if (!count || count.n > 0) return;

  const insertUser = db.prepare(
    "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?) RETURNING id",
  );
  const password = hashPassword("Password123!");

  const maya = (
    await insertUser.run("Maya Kapoor", "owner@bookmyvenue.com", password, "owner")
  ).lastInsertRowid;
  const dev = (
    await insertUser.run("Dev Sharma", "dev@bookmyvenue.com", password, "owner")
  ).lastInsertRowid;
  const sana = (
    await insertUser.run("Sana Iyer", "sana@bookmyvenue.com", password, "owner")
  ).lastInsertRowid;
  const renter = (
    await insertUser.run("Riya Nair", "renter@bookmyvenue.com", password, "renter")
  ).lastInsertRowid;
  await insertUser.run("Arjun Mehta", "arjun@example.com", password, "renter");
  await insertUser.run("Platform Admin", "admin@bookmyvenue.com", password, "admin");

  const owners = { maya, dev, sana } as const;

  const insertVenue = db.prepare(`
    INSERT INTO venues (owner_id, slug, name, tagline, description, type, city, address,
                        capacity, price_per_slot, amenities, highlights, image, latitude,
                        longitude, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `);

  const venueIds = new Map<string, number>();
  for (const venue of SEED_VENUES) {
    const coordinates = SEED_COORDINATES[venue.slug];
    const { lastInsertRowid } = await insertVenue.run(
      owners[venue.owner],
      venue.slug,
      venue.name,
      venue.tagline,
      venue.description,
      venue.type,
      venue.city,
      venue.address,
      venue.capacity,
      venue.price,
      JSON.stringify(venue.amenities),
      JSON.stringify(venue.highlights),
      venue.image,
      coordinates?.latitude ?? null,
      coordinates?.longitude ?? null,
      venue.status,
    );
    venueIds.set(venue.slug, lastInsertRowid);
  }

  const insertBooking = db.prepare(`
    INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, group_id, status, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `);
  const skylineBooking = (
    await insertBooking.run(
      venueIds.get("skyline-rooftop"),
      renter,
      daysFromNow(9),
      "evening",
      60,
      18500,
      randomUUID(),
      "confirmed",
      "Team offsite — vegetarian dinner for 60.",
    )
  ).lastInsertRowid;
  await insertBooking.run(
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
  await insertReview.run(venueIds.get("the-amber-banquet"), renter, 5, "Spotless hall, and the event manager handled our decor vendors without a fuss.");
  await insertReview.run(venueIds.get("skyline-rooftop"), renter, 4, "The skyline at sunset is the whole show. Sound carried well, lift access is a bit slow.");
  await insertReview.run(venueIds.get("the-reading-room-cafe"), renter, 5, "We booked the evening slot for a book club of 30. Quiet, warm, and the coffee kept coming.");

  // The seeded confirmed booking already has its 25% deposit settled, so the demo
  // dashboard and owner studio start with a realistic payment record.
  await db
    .prepare(
      `INSERT INTO payments (booking_id, provider, reference, amount, status, paid_at)
       VALUES (?, 'demo', 'demo_seed_skyline', ?, 'paid', datetime('now'))`,
    )
    .run(skylineBooking, depositFor(18500));
  await db.prepare("UPDATE bookings SET payment_status = 'paid' WHERE id = ?").run(skylineBooking);
  await db
    .prepare(
      `INSERT INTO payouts (booking_id, owner_id, amount, status, reference, paid_at)
       VALUES (?, (SELECT owner_id FROM venues WHERE id = ?), ?, 'paid', 'demo_payout_seed', datetime('now'))`,
    )
    .run(skylineBooking, venueIds.get("skyline-rooftop"), payoutFor(18500));
}

/** Fills in the demo coordinates on databases seeded before maps shipped. */
async function backfillCoordinates(db: Db) {
  const update = db.prepare(
    "UPDATE venues SET latitude = ?, longitude = ? WHERE slug = ? AND (latitude IS NULL OR longitude IS NULL)",
  );
  for (const [slug, point] of Object.entries(SEED_COORDINATES)) {
    await update.run(point.latitude, point.longitude, slug);
  }
}

/** Fills in the demo listing features inside the venue on databases seeded before they shipped. */
async function backfillHighlights(db: Db): Promise<void> {
  const claimed = await db
    .prepare(
      "INSERT INTO data_migrations (name) VALUES ('demo_highlights_backfill_v1') ON CONFLICT DO NOTHING RETURNING name",
    )
    .run();
  if (claimed.changes === 0) return;
  const update = db.prepare("UPDATE venues SET highlights = ? WHERE slug = ? AND highlights = '[]'");
  for (const venue of SEED_VENUES) {
    await update.run(JSON.stringify(venue.highlights), venue.slug);
  }
}

/**
 * Accounts that existed before email verification shipped are treated as verified
 * once, so an upgrade does not lock existing users out. The marker in
 * `data_migrations` keeps every later password sign-up unverified.
 */
async function backfillEmailVerified(db: Db): Promise<void> {
  const claimed = await db
    .prepare(
      "INSERT INTO data_migrations (name) VALUES ('email_verified_backfill_v1') ON CONFLICT DO NOTHING RETURNING name",
    )
    .run();
  if (claimed.changes === 0) return;
  await db
    .prepare("UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL")
    .run();
}

/** Legacy pending rows inherit the hold window from their creation time. */
async function backfillHoldExpiry(db: Db) {
  await db
    .prepare(
      `UPDATE bookings
       SET expires_at = to_char(created_at::timestamp + (?::int * interval '1 hour'), 'YYYY-MM-DD HH24:MI:SS')
       WHERE status = 'pending' AND expires_at IS NULL`,
    )
    .run(holdWindowHours());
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

/**
 * Tests and local runs open many throwaway databases. Booting PGlite costs a few
 * seconds, so in-memory databases share one instance and take turns: each open
 * resets the schema and holds the instance until it is closed.
 */
let sharedMemory: PGliteInstance | null = null;
let memoryQueue: Promise<void> = Promise.resolve();

async function acquireSharedMemory(): Promise<{ instance: PGliteInstance; release: () => void }> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = memoryQueue;
  memoryQueue = previous.then(() => held);
  await previous;
  if (!sharedMemory) {
    const { PGlite } = await import("@electric-sql/pglite");
    sharedMemory = new PGlite() as unknown as PGliteInstance;
  }
  await sharedMemory.exec("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  return { instance: sharedMemory, release };
}

export type OpenDbOptions = {
  /** Seeds the demo marketplace. Defaults to `demoSeedEnabled()`. */
  seedDemo?: boolean;
  /** Postgres connection string; defaults to `DATABASE_URL`, then embedded PGlite. */
  url?: string;
  /** Uses a throwaway in-memory Postgres (tests). */
  memory?: boolean;
  /** Directory for embedded PGlite; defaults to `PGLITE_PATH` or `data/pgdata`. */
  pglitePath?: string;
};

/**
 * Opens (and migrates) the database. With `DATABASE_URL` set it uses Postgres; without
 * it, an embedded Postgres (PGlite) keeps local development and tests zero-setup.
 */
export async function openDb(options: OpenDbOptions = {}): Promise<Db> {
  let driver: Driver;
  const url = options.memory ? undefined : (options.url ?? process.env.DATABASE_URL?.trim());

  if (options.memory) {
    const lease = await acquireSharedMemory();
    driver = new PgliteDriver(lease.instance, lease.release);
  } else if (url) {
    driver = new PgDriver(url);
  } else {
    const dir = options.pglitePath ?? process.env.PGLITE_PATH ?? path.join(process.cwd(), "data", "pgdata");
    fs.mkdirSync(dir, { recursive: true });
    const { PGlite } = await import("@electric-sql/pglite");
    driver = new PgliteDriver(
      new PGlite(path.join(dir, "bookmyvenue")) as unknown as PGliteInstance,
    );
  }

  const db = makeDb(driver);
  try {
    await applySchema(db);
    if (options.seedDemo ?? demoSeedEnabled()) await seed(db);
    await backfillEmailVerified(db);
    await backfillHoldExpiry(db);
    await backfillCoordinates(db);
    await backfillHighlights(db);
    // Owners get an inbox row for every request already waiting on them.
    await backfillRequestNotifications(db);
  } catch (error) {
    // Release the connection, or the shared test instance's lease, before failing.
    await db.close().catch(() => {});
    throw error;
  }
  return db;
}

declare global {
  // eslint-disable-next-line no-var
  var __bmvDb: Promise<Db> | undefined;
}

/** One database connection (or pool) per process. */
export function getDb(): Promise<Db> {
  if (!globalThis.__bmvDb) {
    globalThis.__bmvDb = openDb().catch((error) => {
      // Do not keep a failed start cached; the next call can try again.
      globalThis.__bmvDb = undefined;
      throw error;
    });
  }
  return globalThis.__bmvDb;
}
