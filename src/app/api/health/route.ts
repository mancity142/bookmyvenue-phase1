import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { logError } from "@/lib/log";
import { outboxTransport } from "@/lib/notifications";
import { paymentProviderName, paymentsEnabled } from "@/lib/payments";
import { readStorageConfig } from "@/lib/storage";

export const dynamic = "force-dynamic";

/**
 * GET /api/health
 *
 * Liveness and configuration check for uptime monitors and deploy smoke tests.
 * It runs `select 1` against the database and reports which optional integrations
 * are on, by name only. No key, URL or secret is returned.
 *
 * 200 when the database answers, 503 when it does not. Never cached.
 */
export async function GET() {
  const startedAt = Date.now();
  let database: { ok: boolean; latency_ms: number } = { ok: false, latency_ms: 0 };

  try {
    const db = await getDb();
    await db.prepare("select 1 as ok").get();
    database = { ok: true, latency_ms: Date.now() - startedAt };
  } catch (error) {
    logError("GET /api/health", error);
    database = { ok: false, latency_ms: Date.now() - startedAt };
  }

  let email: string;
  try {
    email = outboxTransport().channel;
  } catch {
    // A key is set but its partner setting is missing.
    email = "misconfigured";
  }

  const body = {
    status: database.ok ? "ok" : "degraded",
    time: new Date().toISOString(),
    uptime_seconds: Math.round(process.uptime()),
    database,
    integrations: {
      database: process.env.DATABASE_URL?.trim() ? "postgres" : "pglite",
      redis_locks: process.env.REDIS_URL?.trim() ? "redis" : "memory",
      payments: paymentsEnabled() ? paymentProviderName() : "off",
      email,
      storage: readStorageConfig() ? "s3" : "off",
      google_sign_in:
        process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim()
          ? "on"
          : "off",
    },
  };

  return NextResponse.json(body, {
    status: database.ok ? 200 : 503,
    headers: { "cache-control": "no-store" },
  });
}
