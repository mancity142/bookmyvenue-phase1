import { NextResponse } from "next/server";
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
export async function GET(request: Request) {
  const auth = checkCronAuth(request.headers);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const db = await getDb();
  try {
    const sweep = await expireStaleHolds(db);
    return NextResponse.json({ holdHours: holdWindowHours(), ...sweep });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Hold expiry failed.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export const POST = GET;
