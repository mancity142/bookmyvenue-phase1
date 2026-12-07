import Database from "better-sqlite3";
import { applySchema } from "../../src/lib/db";
import { hashPassword } from "../../src/lib/password";

/**
 * A disposable in-memory database with a small hand-built fixture. The demo seed
 * in `src/lib/db.ts` is intentionally not used here, so tests stay independent of
 * the marketplace data shipped with the app.
 */
export type Fixture = {
  db: Database.Database;
  /** owners */
  maya: number;
  dev: number;
  /** guests */
  riya: number;
  arjun: number;
  /** moderator */
  admin: number;
  /** venues */
  banquet: number;
  rooftop: number;
  pendingHall: number;
  close: () => void;
};

export function createFixture(): Fixture {
  const db = new Database(":memory:");
  applySchema(db);

  const insertUser = db.prepare(
    "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)",
  );
  const password = hashPassword("Password123!");
  const maya = Number(insertUser.run("Maya Kapoor", "maya@test.local", password, "owner").lastInsertRowid);
  const dev = Number(insertUser.run("Dev Sharma", "dev@test.local", password, "owner").lastInsertRowid);
  const riya = Number(insertUser.run("Riya Nair", "riya@test.local", password, "renter").lastInsertRowid);
  const arjun = Number(insertUser.run("Arjun Mehta", "arjun@test.local", password, "renter").lastInsertRowid);
  const admin = Number(insertUser.run("Platform Admin", "admin@test.local", password, "admin").lastInsertRowid);

  const insertVenue = db.prepare(`
    INSERT INTO venues (owner_id, slug, name, tagline, description, type, city, address,
                        capacity, price_per_slot, amenities, image, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const venue = (owner: number, slug: string, name: string, capacity: number, price: number, status: string) =>
    Number(
      insertVenue.run(
        owner,
        slug,
        name,
        "A tidy test listing",
        "A description long enough to satisfy the listing rules for tests.",
        "Banquet hall",
        "Bengaluru",
        "12th Main, Indiranagar, Bengaluru 560038",
        capacity,
        price,
        JSON.stringify(["Free parking", "Air conditioning"]),
        "/venues/banquet-hall.jpg",
        status,
      ).lastInsertRowid,
    );

  const banquet = venue(maya, "test-banquet", "Test Banquet", 100, 42000, "approved");
  const rooftop = venue(maya, "test-rooftop", "Test Rooftop", 40, 18500, "approved");
  const pendingHall = venue(dev, "test-pending-hall", "Test Pending Hall", 80, 9000, "pending");

  return {
    db,
    maya,
    dev,
    riya,
    arjun,
    admin,
    banquet,
    rooftop,
    pendingHall,
    close: () => db.close(),
  };
}
