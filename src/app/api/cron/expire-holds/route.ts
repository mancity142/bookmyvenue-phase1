import { NextResponse } from "next/server";
import { loggedRoute } from "@/lib/api";
import { logError } from "@/lib/log";
import { getDb } from "@/lib/db";
import { checkCronAuth } from "@/lib/cron-auth";
import { expireStaleHolds, holdWindowHours } from "@/lib/expiry";

export const dynamic = "force-dynamic";

/**
 * Releases pending booking requests that passed the hold window, for a
 * scheduler (Vercel Cron or any external cron). Same work as
 * `npm run expire-holds`.
 *
 * Auth: `Authorization: Bearer <CRON_SECRET>`.
 */
export const GET = loggedRoute("GET /api/cron/expire-holds", async (request: Request) => {
  const auth = checkCronAuth(request.headers);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const db = await getDb();
  try {
    const sweep = await expireStaleHolds(db);
    return NextResponse.json({ holdHours: holdWindowHours(), ...sweep });
  } catch (error) {
    logError("GET /api/cron/expire-holds", error);
    return NextResponse.json({ error: "Hold expiry failed." }, { status: 500 });
  }
});

export const POST = GET;
