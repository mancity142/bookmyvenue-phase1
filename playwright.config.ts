import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests run against a production build on a local port, with an
 * embedded throwaway Postgres (PGlite) seeded with the demo accounts. The
 * environment below is passed to the server and wins over `.env.local`, so a
 * local run never touches the Neon database or sends real email or payments.
 */
const PORT = Number(process.env.E2E_PORT ?? 3100);
const baseURL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npm run start -- -p ${PORT}`,
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      DATABASE_URL: "",
      PGLITE_PATH: "data/e2e-pgdata",
      SEED_DEMO_DATA: "true",
      APP_URL: baseURL,
      SESSION_SECRET: "e2e-session-secret-not-for-production",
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
    },
  },
});
