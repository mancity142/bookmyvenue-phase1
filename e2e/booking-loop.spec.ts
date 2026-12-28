import { expect, test, type Page } from "@playwright/test";

/**
 * The main booking loop, driven through the browser:
 *
 *   guest searches -> requests two slots -> an overlapping request is rejected
 *   -> owner accepts -> admin sets the commission -> guest pays the demo deposit
 *   -> admin marks the payout paid -> owner sees it settled.
 *
 * Uses the demo accounts from the seed on the throwaway e2e database.
 */

const PASSWORD = "Password123!";
const VENUE_NAME = "The Amber Banquet";
const VENUE_SLUG = "the-amber-banquet";
const OWNER_EMAIL = "owner@bookmyvenue.com";
const GUEST_EMAIL = "renter@bookmyvenue.com";
const ADMIN_EMAIL = "admin@bookmyvenue.com";
const NOTE = "E2E booking loop";
const PAYOUT_REFERENCE = "E2E-NEFT-0001";

// Book well ahead so the date never collides with seeded bookings or hold windows.
const BOOKING_DATE = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

async function signIn(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).not.toHaveURL(/\/login/);
}

function bookingForm(page: Page) {
  return page.locator("form", { has: page.getByRole("button", { name: "Request these slots" }) });
}

async function requestMorningSlot(page: Page) {
  const form = bookingForm(page);
  await form.locator('input[name="date"]').fill(BOOKING_DATE);
  await form.locator('input[name="slots"][value="evening"]').uncheck();
  await form.locator('input[name="slots"][value="morning"]').check();
  await form.locator('input[name="guests"]').fill("120");
  await form.locator('textarea[name="note"]').fill(NOTE);
  await form.getByRole("button", { name: "Request these slots" }).click();
}

test("guest books, overlap is rejected, owner accepts, guest pays, admin settles payout", async ({
  browser,
}) => {
  const guestContext = await browser.newContext();
  const ownerContext = await browser.newContext();
  const adminContext = await browser.newContext();
  const guest = await guestContext.newPage();
  const owner = await ownerContext.newPage();
  const admin = await adminContext.newPage();

  // 1. Guest searches for the venue in plain English and opens it.
  await signIn(guest, GUEST_EMAIL);
  await guest.goto("/venues");
  await guest.locator('input[name="q"]').fill("banquet hall in Bengaluru for 300 guests");
  await guest.getByRole("button", { name: "Apply filters" }).click();
  await expect(guest).toHaveURL(/\/venues\?.*q=/);
  const result = guest.getByRole("link", { name: VENUE_NAME }).first();
  await expect(result).toBeVisible();
  await result.click();
  await expect(guest).toHaveURL(new RegExp(`/venues/${VENUE_SLUG}`));

  // 2. Guest requests the morning slot.
  await requestMorningSlot(guest);
  await expect(guest).toHaveURL(/\/dashboard\?booked=1/);
  await expect(guest.getByText(VENUE_NAME).first()).toBeVisible();

  // 3. An overlapping request for the same date and slot is rejected.
  await guest.goto(`/venues/${VENUE_SLUG}?date=${BOOKING_DATE}`);
  await requestMorningSlot(guest);
  await expect(guest.locator(".alert--error")).toContainText(
    "That slot was just taken. Please pick another one.",
  );

  // 4. Owner sees the request and accepts it.
  await signIn(owner, OWNER_EMAIL);
  const requestCard = owner.locator(".panel", { hasText: NOTE });
  await expect(requestCard).toBeVisible();
  await expect(requestCard).toContainText(VENUE_NAME);
  await requestCard.getByRole("button", { name: "Accept" }).click();
  await expect(owner).toHaveURL(/\/owner\?answered=1/);

  // 5. Admin sets a 10% commission before the deposit is captured.
  await signIn(admin, ADMIN_EMAIL);
  await admin.locator('input[name="commission"]').fill("10");
  await admin.getByRole("button", { name: "Save commission" }).click();
  await expect(admin).toHaveURL(/\/admin\?commission=1/);

  // 6. Guest pays the demo deposit.
  await guest.goto("/dashboard");
  // The seed already has a confirmed booking at this venue, so pick the new row by its pay link.
  const guestRow = guest
    .locator("tr", { hasText: VENUE_NAME })
    .filter({ hasText: "Deposit due" });
  await expect(guestRow).toHaveCount(1);
  await guestRow.getByRole("link", { name: "Pay deposit" }).click();
  await expect(guest).toHaveURL(/\/checkout\/.+/);
  await guest.getByRole("button", { name: /\(demo\)$/ }).click();
  await expect(guest).toHaveURL(/\?paid=1/);
  await expect(guest.getByText("Deposit received. The venue has been notified.")).toBeVisible();

  // 7. Admin sees the queued payout and marks it paid.
  await admin.goto("/admin");
  // Only the row with a queued payout has the transfer reference form.
  const payoutRow = admin
    .locator("tr", { hasText: VENUE_NAME })
    .filter({ has: admin.getByLabel("Transfer reference") });
  await expect(payoutRow).toHaveCount(1);
  await expect(payoutRow).toContainText("Pending");
  await payoutRow.getByLabel("Transfer reference").fill(PAYOUT_REFERENCE);
  await payoutRow.getByRole("button", { name: "Mark paid" }).click();
  await expect(admin).toHaveURL(/\/admin\?payout=1/);
  const settledRow = admin.locator("tr", { hasText: PAYOUT_REFERENCE });
  await expect(settledRow).toHaveCount(1);
  await expect(settledRow).toContainText("Paid");

  // 8. Owner studio shows the deposit received and the payout paid.
  await owner.goto("/owner");
  // The new row is the one with our deposit: 25% of ₹42,000 for one slot.
  const confirmedRow = owner
    .locator("tr", { hasText: VENUE_NAME })
    .filter({ hasText: "₹10,500 received" });
  await expect(confirmedRow).toHaveCount(1);
  await expect(confirmedRow).toContainText("Paid out");

  await guestContext.close();
  await ownerContext.close();
  await adminContext.close();
});
