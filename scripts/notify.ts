import { getDb } from "../src/lib/db";
import { deliverOutbox, outboxTransport, pendingNotificationCount } from "../src/lib/notifications";

/**
 * Drains the notification outbox once.
 *
 * Run it from cron, a systemd timer or any scheduler. Set `NOTIFY_WEBHOOK_URL` to
 * deliver over HTTP (an email relay, Slack, Zapier), or `RESEND_API_KEY` and
 * `NOTIFY_EMAIL_FROM` to send email through Resend, or `WHATSAPP_TOKEN` and
 * `WHATSAPP_PHONE_ID` to send a WhatsApp template message; without any of them each
 * notification is printed so local runs stay inspectable.
 */
async function main() {
  const db = await getDb();
  try {
    const { transport, channel } = outboxTransport();
    const pending = await pendingNotificationCount(db);
    const summary = await deliverOutbox(db, { transport });

    console.log(
      `Channel: ${channel}. Pending before run: ${pending}. ` +
        `Delivered: ${summary.delivered}; retried: ${summary.retried}; failed: ${summary.failed}.`,
    );
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
