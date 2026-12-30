// Captures the README / portfolio screenshots from a local production build.
// Runs the app on a throwaway PGlite database with the demo seed, drives the
// booking loop through the browser, and writes PNGs to docs/screenshots/.
// It never touches the Neon database, real email, payments or error tracking.
//
// Usage: npm run screenshots  (resets the e2e database, builds, then runs this)
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { chromium } from "@playwright/test";

const PORT = Number(process.env.SCREENSHOT_PORT ?? 3199);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = "docs/screenshots";
const PASSWORD = "Password123!";
const VENUE_NAME = "The Amber Banquet";
const VENUE_SLUG = "the-amber-banquet";
const OWNER_EMAIL = "owner@bookmyvenue.com";
const GUEST_EMAIL = "renter@bookmyvenue.com";
const ADMIN_EMAIL = "admin@bookmyvenue.com";
const NOTE = "Annual offsite — need projector and lunch";
const PAYOUT_REFERENCE = "NEFT-2026-0087";
const BOOKING_DATE = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

const env = {
  ...process.env,
  DATABASE_URL: "",
  PGLITE_PATH: "data/e2e-pgdata",
  SEED_DEMO_DATA: "true",
  APP_URL: BASE,
  SESSION_SECRET: "screenshots-secret-not-for-production",
  PAYMENTS_ENABLED: "true",
  PAYMENT_PROVIDER: "demo",
  PAYOUT_PROVIDER: "demo",
  REDIS_URL: "",
  NOTIFY_WEBHOOK_URL: "",
  RESEND_API_KEY: "",
  WHATSAPP_TOKEN: "",
  S3_BUCKET: "",
  S3_ACCESS_KEY_ID: "",
  S3_SECRET_ACCESS_KEY: "",
  RAZORPAY_KEY_ID: "",
  RAZORPAY_KEY_SECRET: "",
  RAZORPAY_WEBHOOK_SECRET: "",
  STRIPE_SECRET_KEY: "",
  STRIPE_WEBHOOK_SECRET: "",
  GOOGLE_CLIENT_ID: "",
  GOOGLE_CLIENT_SECRET: "",
  SENTRY_DSN: "",
  CRON_SECRET: "",
};

async function waitForHealth() {
  for (let i = 0; i < 120; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      // server not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Server did not become healthy in time");
}

async function signIn(page, email) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
}

async function settle(page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
}

mkdirSync(OUT, { recursive: true });

const server = spawn("npm", ["run", "start", "--", "-p", String(PORT)], {
  env,
  shell: true,
  stdio: "ignore",
});

let browser;
try {
  await waitForHealth();

  browser = await chromium.launch();
  const viewport = { width: 1440, height: 960 };
  const guestContext = await browser.newContext({ baseURL: BASE, viewport, deviceScaleFactor: 1 });
  const ownerContext = await browser.newContext({ baseURL: BASE, viewport, deviceScaleFactor: 1 });
  const adminContext = await browser.newContext({ baseURL: BASE, viewport, deviceScaleFactor: 1 });
  const guest = await guestContext.newPage();
  const owner = await ownerContext.newPage();
  const admin = await adminContext.newPage();

  // 1. Search results: plain-English query as a guest.
  await signIn(guest, GUEST_EMAIL);
  await guest.goto("/venues");
  await guest.locator('input[name="q"]').fill("banquet hall in Bengaluru for 300 guests");
  await guest.getByRole("button", { name: "Apply filters" }).click();
  await guest.waitForURL(/\/venues\?.*q=/);
  await guest.getByRole("link", { name: VENUE_NAME }).first().waitFor();
  await settle(guest);
  await guest.screenshot({ path: `${OUT}/search-results.png` });
  console.log("wrote search-results.png");

  // 2. Slot grid and booking form on the venue page.
  await guest.goto(`/venues/${VENUE_SLUG}?date=${BOOKING_DATE}`);
  await settle(guest);
  await guest.locator(".booking-panel").screenshot({ path: `${OUT}/slot-grid.png` });
  console.log("wrote slot-grid.png");

  // 3. Booking loop: request, accept, commission, deposit, payout.
  const form = guest.locator("form", {
    has: guest.getByRole("button", { name: "Request these slots" }),
  });
  await form.locator('input[name="date"]').fill(BOOKING_DATE);
  await form.locator('input[name="slots"][value="evening"]').uncheck();
  await form.locator('input[name="slots"][value="morning"]').check();
  await form.locator('input[name="guests"]').fill("120");
  await form.locator('textarea[name="note"]').fill(NOTE);
  await form.getByRole("button", { name: "Request these slots" }).click();
  await guest.waitForURL(/\/dashboard\?booked=1/);

  await signIn(owner, OWNER_EMAIL);
  const requestCard = owner.locator(".panel", { hasText: NOTE });
  await requestCard.waitFor();
  await requestCard.getByRole("button", { name: "Accept" }).click();
  await owner.waitForURL(/\/owner\?answered=1/);

  await signIn(admin, ADMIN_EMAIL);
  await admin.locator('input[name="commission"]').fill("10");
  await admin.getByRole("button", { name: "Save commission" }).click();
  await admin.waitForURL(/\/admin\?commission=1/);

  await guest.goto("/dashboard");
  const guestRow = guest
    .locator("tr", { hasText: VENUE_NAME })
    .filter({ hasText: "Deposit due" });
  await guestRow.getByRole("link", { name: "Pay deposit" }).click();
  await guest.waitForURL(/\/checkout\/.+/);
  await guest.getByRole("button", { name: /\(demo\)$/ }).click();
  await guest.waitForURL(/\?paid=1/);

  await admin.goto("/admin");
  const payoutRow = admin
    .locator("tr", { hasText: VENUE_NAME })
    .filter({ has: admin.getByLabel("Transfer reference") });
  await payoutRow.getByLabel("Transfer reference").fill(PAYOUT_REFERENCE);
  await payoutRow.getByRole("button", { name: "Mark paid" }).click();
  await admin.waitForURL(/\/admin\?payout=1/);

  // 4. Admin payment ledger after the payout is settled.
  const ledgerSection = admin.locator("section", {
    has: admin.getByRole("heading", { name: "Payments and payouts" }),
  });
  await settle(admin);
  await ledgerSection.scrollIntoViewIfNeeded();
  await ledgerSection.screenshot({ path: `${OUT}/admin-ledger.png` });
  console.log("wrote admin-ledger.png");

  // 5. Owner studio showing the deposit received and the payout paid.
  await owner.goto("/owner");
  const confirmedSection = owner.locator("section", {
    has: owner.getByRole("heading", { name: "Confirmed bookings" }),
  });
  await confirmedSection.getByText("₹10,500 received").waitFor();
  await settle(owner);
  await confirmedSection.scrollIntoViewIfNeeded();
  await confirmedSection.screenshot({ path: `${OUT}/owner-studio.png` });
  console.log("wrote owner-studio.png");

  await guestContext.close();
  await ownerContext.close();
  await adminContext.close();

  // 6. /api/health output, shown as it comes from the running server.
  const health = await fetch(`${BASE}/api/health`);
  const body = await health.text();
  const pretty = JSON.stringify(JSON.parse(body), null, 2);
  const healthContext = await browser.newContext({
    viewport: { width: 1100, height: 460 },
    deviceScaleFactor: 1,
  });
  const healthPage = await healthContext.newPage();
  await healthPage.setContent(`
    <body style="margin:0;padding:28px 32px;background:#0f1720;color:#d7e2ee;font:15px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace">
      <div style="color:#8fa3b8">$ curl -s ${BASE}/api/health</div>
      <pre style="margin:14px 0 0;white-space:pre-wrap">${pretty.replace(/</g, "&lt;")}</pre>
    </body>
  `);
  await healthPage.screenshot({ path: `${OUT}/health.png`, fullPage: true });
  await healthContext.close();
  console.log("wrote health.png");
} finally {
  if (browser) await browser.close();
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    server.kill("SIGTERM");
  }
}
