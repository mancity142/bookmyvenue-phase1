import { NextResponse } from "next/server";
import { loggedRoute } from "@/lib/api";
import { logError } from "@/lib/log";
import { getDb } from "@/lib/db";
import { checkCronAuth } from "@/lib/cron-auth";
import {
  deliverOutbox,
  outboxTransport,
  pendingNotificationCount,
} from "@/lib/notifications";

export const dynamic = "force-dynamic";

/**
 * Drains the notification outbox once, for a scheduler (Vercel Cron or any
 * external cron). Same work as `npm run notify`; delivery uses RESEND_API_KEY +
 * NOTIFY_EMAIL_FROM, NOTIFY_WEBHOOK_URL, or WhatsApp. When no real transport is
 * configured, the run leaves the outbox pending instead of draining it through the
 * console fallback, so no notification is marked sent without being sent.
 *
 * Auth: `Authorization: Bearer <CRON_SECRET>`.
 */
export const GET = loggedRoute("GET /api/cron/notify", async (request: Request) => {
  const auth = checkCronAuth(request.headers);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const db = await getDb();
  try {
    const { transport, channel } = outboxTransport();
    const pending = await pendingNotificationCount(db);
    if (channel === "console") {
      return NextResponse.json({
        channel,
        pending,
        delivered: 0,
        retried: 0,
        failed: 0,
        skipped: true,
        reason: "No notification transport is configured. Set RESEND_API_KEY and NOTIFY_EMAIL_FROM.",
      });
    }
    const summary = await deliverOutbox(db, { transport });
    return NextResponse.json({ channel, pending, ...summary });
  } catch (error) {
    logError("GET /api/cron/notify", error);
    return NextResponse.json({ error: "Notification delivery failed." }, { status: 500 });
  }
});

export const POST = GET;
