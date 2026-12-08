import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { applySchema } from "../src/lib/db";
import {
  HOLD_HOURS,
  expireStaleHolds,
  holdExpiresAt,
  holdWindowHours,
  sqlTimestamp,
} from "../src/lib/expiry";
import { settleBookingOnConfirmation } from "../src/lib/payments";
import { groupBookings, getOwnerBookings, getRenterBookings } from "../src/lib/queries";
import {
  createBookingGroup,
  createBookingRequest,
  findSlotClash,
  respondToBooking,
} from "../src/lib/rules";
import { createFixture, type Fixture } from "./support/fixture";

const DATE = "2030-05-14";
const NOW = new Date("2030-05-01T09:00:00Z");

function book(fixture: Fixture, overrides: Partial<Parameters<typeof createBookingRequest>[1]> = {}) {
  const result = createBookingRequest(fixture.db, {
    venueId: fixture.banquet,
    renterId: fixture.riya,
    date: DATE,
    slot: "evening",
    guests: 40,
    total: 42000,
    note: "Birthday dinner",
    ...overrides,
  });
  if (!result.ok) throw new Error(`fixture booking was rejected: ${result.message}`);
  return result.value;
}

function statusOf(fixture: Fixture, id: number): string {
  const row = fixture.db.prepare("SELECT status FROM bookings WHERE id = ?").get(id) as
    | { status: string }
    | undefined;
  assert.ok(row, `booking ${id} should exist`);
  return row.status;
}

function expiryOf(fixture: Fixture, id: number): string | null {
  const row = fixture.db.prepare("SELECT expires_at FROM bookings WHERE id = ?").get(id) as
    | { expires_at: string | null }
    | undefined;
  assert.ok(row, `booking ${id} should exist`);
  return row.expires_at;
}

/** Moves a hold's deadline into the past without waiting two days. */
function ageHold(fixture: Fixture, id: number, offset = "-1 hour") {
  fixture.db
    .prepare("UPDATE bookings SET expires_at = datetime('now', ?) WHERE id = ?")
    .run(offset, id);
}

function paymentStatusOf(fixture: Fixture, id: number): string {
  const row = fixture.db.prepare("SELECT payment_status FROM bookings WHERE id = ?").get(id) as {
    payment_status: string;
  };
  return row.payment_status;
}

describe("hold windows", () => {
  it("stamps a deadline on every new pending request", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      const expiresAt = expiryOf(fixture, bookingId);
      assert.ok(expiresAt, "a pending request must carry a deadline");

      const hoursLeft = (Date.parse(`${expiresAt}Z`) - Date.now()) / 3_600_000;
      assert.ok(
        hoursLeft > HOLD_HOURS - 0.1 && hoursLeft <= HOLD_HOURS,
        `expected about ${HOLD_HOURS}h left, got ${hoursLeft}`,
      );
    } finally {
      fixture.close();
    }
  });

  it("stamps one deadline across a multi-slot request", async () => {
    const fixture = createFixture();
    try {
      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "evening"],
        guests: 30,
        price: 42000,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      const rows = fixture.db
        .prepare("SELECT expires_at FROM bookings WHERE group_id = ?")
        .all(created.value.groupId) as { expires_at: string | null }[];
      assert.equal(rows.length, 2);
      assert.ok(rows.every((row) => row.expires_at === rows[0].expires_at));
      assert.ok(rows[0].expires_at);
    } finally {
      fixture.close();
    }
  });

  it("reads the window from BOOKING_HOLD_HOURS, falling back to the default", () => {
    assert.equal(holdWindowHours({ BOOKING_HOLD_HOURS: "6" }), 6);
    assert.equal(holdWindowHours({}), HOLD_HOURS);
    assert.equal(holdWindowHours({ BOOKING_HOLD_HOURS: "0" }), HOLD_HOURS);
    assert.equal(holdWindowHours({ BOOKING_HOLD_HOURS: "not-a-number" }), HOLD_HOURS);
  });

  it("formats deadlines the way SQLite compares them", () => {
    assert.equal(sqlTimestamp(new Date("2030-05-01T09:00:00Z")), "2030-05-01 09:00:00");
    assert.equal(
      holdExpiresAt(new Date("2030-05-01T09:00:00Z"), 48),
      "2030-05-03 09:00:00",
    );
  });
});

describe("expiring stale holds", () => {
  it("releases a hold whose deadline has passed and frees the slot", () => {
    const fixture = createFixture();
    try {
      const stale = book(fixture);
      ageHold(fixture, stale);
      assert.equal(findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), stale);

      const sweep = expireStaleHolds(fixture.db);
      assert.equal(sweep.expired, 1);
      assert.equal(sweep.groups, 1);
      assert.deepEqual(sweep.bookingIds, [stale]);
      assert.equal(statusOf(fixture, stale), "expired");
      assert.equal(findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), null);

      // The slot is genuinely bookable again for someone else.
      const next = book(fixture, { renterId: fixture.arjun, slot: "evening" });
      assert.equal(statusOf(fixture, next), "pending");
    } finally {
      fixture.close();
    }
  });

  it("leaves fresh holds and confirmed bookings untouched", () => {
    const fixture = createFixture();
    try {
      const fresh = book(fixture, { slot: "morning" });
      const stale = book(fixture, { slot: "afternoon" });
      const confirmed = book(fixture, { slot: "evening" });
      assert.equal(respondToBooking(fixture.db, confirmed, fixture.maya, "accept").ok, true);
      ageHold(fixture, stale);

      const sweep = expireStaleHolds(fixture.db);
      assert.equal(sweep.expired, 1);
      assert.equal(statusOf(fixture, fresh), "pending");
      assert.equal(statusOf(fixture, stale), "expired");
      assert.equal(statusOf(fixture, confirmed), "confirmed");
    } finally {
      fixture.close();
    }
  });

  it("expires every slot of a request together", async () => {
    const fixture = createFixture();
    try {
      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: DATE,
        slots: ["morning", "afternoon", "evening"],
        guests: 30,
        price: 42000,
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;

      for (const id of created.value.bookingIds) ageHold(fixture, id);

      const sweep = expireStaleHolds(fixture.db);
      assert.equal(sweep.groups, 1);
      assert.equal(sweep.expired, 3);
      for (const id of created.value.bookingIds) {
        assert.equal(statusOf(fixture, id), "expired");
      }
      assert.equal(findSlotClash(fixture.db, fixture.banquet, DATE, "morning"), null);
      assert.equal(findSlotClash(fixture.db, fixture.banquet, DATE, "evening"), null);
    } finally {
      fixture.close();
    }
  });

  it("refunds a deposit collected against a hold that then expires", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      // A webhook can capture a deposit before the owner answers; releasing the
      // hold must give that money back.
      settleBookingOnConfirmation(fixture.db, bookingId, 42000, { provider: "demo" });
      assert.equal(paymentStatusOf(fixture, bookingId), "paid");

      ageHold(fixture, bookingId);
      const sweep = expireStaleHolds(fixture.db);

      assert.equal(sweep.refunded, 1);
      assert.equal(paymentStatusOf(fixture, bookingId), "refunded");
      const payment = fixture.db
        .prepare("SELECT status FROM payments WHERE booking_id = ?")
        .get(bookingId) as { status: string };
      assert.equal(payment.status, "refunded");
    } finally {
      fixture.close();
    }
  });

  it("is safe to run twice, refunding once", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      settleBookingOnConfirmation(fixture.db, bookingId, 42000, { provider: "demo" });
      ageHold(fixture, bookingId);

      assert.equal(expireStaleHolds(fixture.db).expired, 1);
      const again = expireStaleHolds(fixture.db);
      assert.equal(again.expired, 0);
      assert.equal(again.refunded, 0);
      assert.deepEqual(again.bookingIds, []);

      const payments = fixture.db
        .prepare("SELECT COUNT(*) AS n FROM payments WHERE booking_id = ? AND status = 'refunded'")
        .get(bookingId) as { n: number };
      assert.equal(payments.n, 1);
    } finally {
      fixture.close();
    }
  });

  it("sweeps before deciding a slot is taken", async () => {
    const fixture = createFixture();
    try {
      const stale = book(fixture);
      ageHold(fixture, stale);

      const created = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.arjun,
        date: DATE,
        slots: ["evening"],
        guests: 10,
        price: 42000,
      });

      assert.equal(created.ok, true, "a stale hold must not block a new request");
      assert.equal(statusOf(fixture, stale), "expired");
    } finally {
      fixture.close();
    }
  });

  it("refuses to answer a request that ran out of time", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      ageHold(fixture, bookingId);

      const accepted = respondToBooking(fixture.db, bookingId, fixture.maya, "accept");
      assert.equal(accepted.ok, false);
      if (!accepted.ok) {
        assert.equal(accepted.message, "Only pending requests can be answered.");
      }
      assert.equal(statusOf(fixture, bookingId), "expired");
    } finally {
      fixture.close();
    }
  });

  it("shows expired requests on both dashboards", () => {
    const fixture = createFixture();
    try {
      const bookingId = book(fixture);
      ageHold(fixture, bookingId);

      const guestGroups = groupBookings(getRenterBookings(fixture.riya, fixture.db));
      assert.equal(guestGroups.length, 1);
      assert.equal(guestGroups[0].status, "expired");

      const ownerGroups = groupBookings(getOwnerBookings(fixture.maya, fixture.db));
      assert.equal(ownerGroups.length, 1);
      assert.equal(ownerGroups[0].status, "expired");
    } finally {
      fixture.close();
    }
  });
});

describe("hold expiry migration", () => {
  /** The pre-expiry schema: no `expires_at`, no `expired` status, no group column. */
  function legacyDatabase(): Database.Database {
    const db = new Database(":memory:");
    db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('renter', 'owner', 'admin')),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE venues (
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
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'approved', 'rejected')),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE bookings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        venue_id INTEGER NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
        renter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        date TEXT NOT NULL,
        slot TEXT NOT NULL,
        guests INTEGER NOT NULL,
        total INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'confirmed', 'declined', 'cancelled')),
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE UNIQUE INDEX bookings_live_slot
        ON bookings (venue_id, date, slot)
        WHERE status IN ('pending', 'confirmed');

      CREATE TABLE payments (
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

      INSERT INTO users (name, email, password_hash, role)
        VALUES ('Maya Kapoor', 'maya@test.local', 'x', 'owner'),
               ('Riya Nair', 'riya@test.local', 'x', 'renter');
      INSERT INTO venues (owner_id, slug, name, tagline, description, type, city, address,
                          capacity, price_per_slot, image, status)
        VALUES (1, 'legacy-hall', 'Legacy Hall', 'Tagline here', 'A description for the legacy hall.',
                'Banquet hall', 'Bengaluru', '12th Main, Bengaluru', 100, 42000,
                '/venues/banquet-hall.jpg', 'approved');
      INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, status, created_at)
        VALUES (1, 2, '2030-05-14', 'morning', 10, 42000, 'pending', datetime('now', '-3 days')),
               (1, 2, '2030-05-14', 'evening', 10, 18500, 'confirmed', datetime('now', '-3 days'));
      INSERT INTO payments (booking_id, provider, reference, amount, status, paid_at)
        VALUES (2, 'demo', 'legacy_reference', 4625, 'paid', datetime('now', '-2 days'));
    `);
    return db;
  }

  it("rebuilds the table, keeps every row and allows the new status", () => {
    const db = legacyDatabase();
    try {
      applySchema(db);

      const table = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bookings'")
        .get() as { sql: string };
      assert.match(table.sql, /'expired'/);

      const rows = db
        .prepare("SELECT id, status, expires_at FROM bookings ORDER BY id")
        .all() as { id: number; status: string; expires_at: string | null }[];
      assert.equal(rows.length, 2, "no booking row may be lost in the rebuild");
      assert.deepEqual(
        rows.map((row) => row.id),
        [1, 2],
      );

      // The pending row inherits a deadline from its creation time, three days ago,
      // so it is already past its window; the confirmed row holds no deadline.
      assert.equal(rows[0].status, "pending");
      assert.ok(rows[0].expires_at);
      assert.equal(rows[1].expires_at, null);

      const created = db
        .prepare("SELECT created_at FROM bookings WHERE id = 1")
        .get() as { created_at: string };
      const expected = db
        .prepare("SELECT datetime(?, '+48 hours') AS at")
        .get(created.created_at) as { at: string };
      assert.equal(rows[0].expires_at, expected.at);

      db.prepare("UPDATE bookings SET status = 'expired' WHERE id = 1").run();
      assert.equal(
        (db.prepare("SELECT status FROM bookings WHERE id = 1").get() as { status: string }).status,
        "expired",
      );

      // Columns added by earlier migrations must survive the rebuild too.
      const columns = (
        db.prepare("PRAGMA table_info(bookings)").all() as { name: string }[]
      ).map((column) => column.name);
      assert.ok(columns.includes("payment_status"));
      assert.ok(columns.includes("group_id"));
      assert.ok(columns.includes("expires_at"));
    } finally {
      db.close();
    }
  });

  it("recreates the indexes and keeps the slot guarantee", () => {
    const db = legacyDatabase();
    try {
      applySchema(db);

      const indexes = new Set(
        (
          db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bookings'",
            )
            .all() as { name: string }[]
        ).map((row) => row.name),
      );
      for (const name of [
        "bookings_live_slot",
        "bookings_renter",
        "bookings_venue",
        "bookings_group",
        "bookings_hold_expiry",
      ]) {
        assert.ok(indexes.has(name), `index ${name} should exist after the rebuild`);
      }

      const insert = db.prepare(
        `INSERT INTO bookings (venue_id, renter_id, date, slot, guests, total, status)
         VALUES (1, 2, '2030-05-14', ?, 5, 42000, ?)`,
      );
      // One live row per venue, date and slot is still enforced after the rebuild.
      assert.throws(() => insert.run("morning", "pending"), /UNIQUE constraint failed/);
      // An expired row releases the slot.
      db.prepare("UPDATE bookings SET status = 'expired' WHERE id = 1").run();
      insert.run("morning", "pending");
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE slot = 'morning'").get() as {
          n: number;
        }).n,
        2,
      );
    } finally {
      db.close();
    }
  });

  it("keeps the payment foreign key working across the rebuild", () => {
    const db = legacyDatabase();
    try {
      applySchema(db);

      const before = db.prepare("SELECT COUNT(*) AS n FROM payments").get() as { n: number };
      assert.equal(before.n, 1);

      db.prepare("DELETE FROM bookings WHERE id = 2").run();
      const after = db.prepare("SELECT COUNT(*) AS n FROM payments").get() as { n: number };
      assert.equal(after.n, 0, "deleting a booking must still cascade to its payment");
    } finally {
      db.close();
    }
  });

  it("is a no-op on the current schema", () => {
    const db = new Database(":memory:");
    try {
      applySchema(db);
      const table = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bookings'")
        .get() as { sql: string };
      applySchema(db);
      const again = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bookings'")
        .get() as { sql: string };
      assert.equal(again.sql, table.sql);
    } finally {
      db.close();
    }
  });

  it("sweeps a legacy pending row that is already past its window", () => {
    const db = legacyDatabase();
    try {
      applySchema(db);
      const sweep = expireStaleHolds(db, { now: new Date() });
      assert.equal(sweep.expired, 1);
      assert.equal(
        (db.prepare("SELECT status FROM bookings WHERE id = 1").get() as { status: string }).status,
        "expired",
      );
    } finally {
      db.close();
    }
  });
});
