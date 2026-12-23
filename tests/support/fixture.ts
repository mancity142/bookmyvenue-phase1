import { openDb, type Db } from "../../src/lib/db";
import { hashPassword } from "../../src/lib/password";

/**
 * A disposable in-memory Postgres (PGlite) database with a small hand-built fixture.
 * The demo seed in `src/lib/db.ts` is intentionally not used here, so tests stay
 * independent of the marketplace data shipped with the app.
 */
export type Fixture = {
  db: Db;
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
  close: () => Promise<void>;
};

export async function createFixture(): Promise<Fixture> {
  const db = await openDb({ memory: true, seedDemo: false });

  // Fixture accounts stand for established, verified members.
  const insertUser = db.prepare(
    "INSERT INTO users (name, email, password_hash, role, email_verified_at) VALUES (?, ?, ?, ?, datetime('now')) RETURNING id",
  );
  const password = hashPassword("Password123!");
  const maya = (
    await insertUser.run("Maya Kapoor", "maya@test.local", password, "owner")
  ).lastInsertRowid;
  const dev = (
    await insertUser.run("Dev Sharma", "dev@test.local", password, "owner")
  ).lastInsertRowid;
  const riya = (
    await insertUser.run("Riya Nair", "riya@test.local", password, "renter")
  ).lastInsertRowid;
  const arjun = (
    await insertUser.run("Arjun Mehta", "arjun@test.local", password, "renter")
  ).lastInsertRowid;
  const admin = (
    await insertUser.run("Platform Admin", "admin@test.local", password, "admin")
  ).lastInsertRowid;

  const insertVenue = db.prepare(`
    INSERT INTO venues (owner_id, slug, name, tagline, description, type, city, address,
                        capacity, price_per_slot, amenities, image, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `);
  const venue = async (
    owner: number,
    slug: string,
    name: string,
    capacity: number,
    price: number,
    status: string,
  ) =>
    (
      await insertVenue.run(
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
      )
    ).lastInsertRowid;

  const banquet = await venue(maya, "test-banquet", "Test Banquet", 100, 42000, "approved");
  const rooftop = await venue(maya, "test-rooftop", "Test Rooftop", 40, 18500, "approved");
  const pendingHall = await venue(dev, "test-pending-hall", "Test Pending Hall", 80, 9000, "pending");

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
