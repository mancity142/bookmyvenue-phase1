import type Database from "better-sqlite3";
import { holdWindowHours, sqlTimestamp } from "./expiry";

/**
 * Notification outbox.
 *
 * A notification is written to `notifications` in the same transaction as the event
 * that caused it, so an owner can never miss a request because a delivery attempt
 * failed afterwards. The row stays `pending` until a delivery run (the owner studio's
 * inbox reads it immediately; `npm run notify` pushes it out) marks it `sent`.
 *
 * Delivery is a transport function rather than a hard dependency on an email provider:
 * `NOTIFY_WEBHOOK_URL` posts the notification to any endpoint that accepts JSON (an
 * email relay, Slack, Zapier); with `RESEND_API_KEY` and `NOTIFY_EMAIL_FROM` set it is
 * sent as an email through Resend's HTTP API; without either the flush prints to stdout.
 */

/** Attempts before a notification is parked as `failed` instead of retried. */
export const MAX_DELIVERY_ATTEMPTS = 5;

/** Newest items the owner studio shows at once. */
export const INBOX_LIMIT = 12;

/** Notifications one delivery run picks up, so a backlog is drained in batches. */
export const DELIVERY_BATCH = 100;

export type NotificationKind = "booking.requested";
export type NotificationStatus = "pending" | "sent" | "failed";

export type Notification = {
  id: number;
  user_id: number;
  kind: NotificationKind;
  /** Idempotency key for the event; one request queues one notification. */
  dedupe_key: string;
  subject: string;
  body: string;
  action_url: string;
  status: NotificationStatus;
  attempts: number;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
  read_at: string | null;
  /** Joined for delivery only; the in-app inbox does not need it. */
  recipient_email?: string | null;
  /** Also joined for delivery; the WhatsApp channel sends to this number. */
  recipient_phone?: string | null;
};

export type BookingRequestNotice = {
  ownerId: number;
  groupId: string;
  venueName: string;
  renterName: string;
  date: string;
  slots: string[];
  guests: number;
  total: number;
  /** Defaults to now; the boot backfill keeps each request's original time. */
  createdAt?: string;
};

function bookingDate(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(parsed);
}

function slotList(slots: string[]): string {
  return slots.map((slot) => slot.charAt(0).toUpperCase() + slot.slice(1)).join(" + ");
}

function rupees(value: number): string {
  return `₹${value.toLocaleString("en-IN")}`;
}

/** The copy the inbox and the delivery transport both use. */
export function bookingRequestCopy(notice: BookingRequestNotice): {
  subject: string;
  body: string;
  actionUrl: string;
} {
  const slots = slotList(notice.slots);
  return {
    subject: `New request for ${notice.venueName}`,
    body:
      `${notice.renterName} asked for ${slots} on ${bookingDate(notice.date)} — ` +
      `${notice.guests} guests, ${rupees(notice.total)}. ` +
      `The slots are held for ${holdWindowHours()} hours, so accept or decline to release or confirm them.`,
    actionUrl: "/owner",
  };
}

/**
 * Queues one owner notification for a booking request. The group id is the dedupe
 * key, so a retry, a second sweep or the boot backfill cannot queue it twice.
 */
export function notifyBookingRequest(
  db: Database.Database,
  notice: BookingRequestNotice,
): number | null {
  const { subject, body, actionUrl } = bookingRequestCopy(notice);
  const result = db
    .prepare(
      `INSERT INTO notifications (user_id, kind, dedupe_key, subject, body, action_url, created_at)
       VALUES (?, 'booking.requested', ?, ?, ?, ?, COALESCE(?, datetime('now')))
       ON CONFLICT DO NOTHING`,
    )
    .run(notice.ownerId, notice.groupId, subject, body, actionUrl, notice.createdAt ?? null);
  return result.changes === 0 ? null : Number(result.lastInsertRowid);
}

/**
 * Queues the notifications a database is missing for requests that are still pending,
 * so upgrading an existing install (and the demo seed) fills the owner inbox without
 * replaying any booking.
 */
export function backfillRequestNotifications(db: Database.Database): number {
  const rows = db
    .prepare(
      `SELECT b.group_id, v.owner_id, v.name AS venue_name, u.name AS renter_name,
              MIN(b.date) AS date, MAX(b.guests) AS guests, SUM(b.total) AS total,
              GROUP_CONCAT(b.slot, ',') AS slots, MIN(b.created_at) AS created_at
       FROM bookings b
       JOIN venues v ON v.id = b.venue_id
       JOIN users u ON u.id = b.renter_id
       WHERE b.status = 'pending'
       GROUP BY b.group_id`,
    )
    .all() as {
    group_id: string;
    owner_id: number;
    venue_name: string;
    renter_name: string;
    date: string;
    guests: number;
    total: number;
    slots: string;
    created_at: string;
  }[];

  let queued = 0;
  for (const row of rows) {
    const id = notifyBookingRequest(db, {
      ownerId: row.owner_id,
      groupId: row.group_id,
      venueName: row.venue_name,
      renterName: row.renter_name,
      date: row.date,
      slots: row.slots.split(","),
      guests: row.guests,
      total: row.total,
      createdAt: row.created_at,
    });
    if (id !== null) queued += 1;
  }
  return queued;
}

export type InboxItem = Notification;

/** The signed-in user's notifications, newest first. */
export function listNotifications(
  db: Database.Database,
  userId: number,
  options: { limit?: number; unreadOnly?: boolean } = {},
): InboxItem[] {
  return db
    .prepare(
      `SELECT * FROM notifications
       WHERE user_id = ?${options.unreadOnly ? " AND read_at IS NULL" : ""}
       ORDER BY id DESC LIMIT ?`,
    )
    .all(userId, options.limit ?? INBOX_LIMIT) as InboxItem[];
}

export function unreadNotificationCount(db: Database.Database, userId: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL")
    .get(userId) as { n: number };
  return row.n;
}

/** Marks every unread notification of one user as read; returns how many changed. */
export function markAllNotificationsRead(
  db: Database.Database,
  userId: number,
  now: Date = new Date(),
): number {
  return db
    .prepare("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL")
    .run(sqlTimestamp(now), userId).changes;
}

/** Rows waiting for delivery, oldest first, with the address to send them to. */
export function pendingNotifications(db: Database.Database, limit = DELIVERY_BATCH): Notification[] {
  return db
    .prepare(
             `SELECT n.*, u.email AS recipient_email, u.whatsapp_phone AS recipient_phone
       FROM notifications n
       JOIN users u ON u.id = n.user_id
       WHERE n.status = 'pending'
       ORDER BY n.id ASC LIMIT ?`,
    )
    .all(limit) as Notification[];
}

export function pendingNotificationCount(db: Database.Database): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM notifications WHERE status = 'pending'")
    .get() as { n: number };
  return row.n;
}

export type PhoneResult = { ok: true; value: string | null } | { ok: false; message: string };

/**
 * Normalises a WhatsApp number to E.164 (`+<country code><number>`). Spaces, dashes,
 * dots and brackets are ignored; an empty value clears the number.
 */
export function validateWhatsappPhone(input: string): PhoneResult {
  const trimmed = input.trim();
  if (!trimmed) return { ok: true, value: null };

  const digits = trimmed.replace(/[\s().-]/g, "");
  if (!/^\+?\d{10,15}$/.test(digits)) {
    return {
      ok: false,
      message: "Enter a WhatsApp number with country code, e.g. +91 98765 43210.",
    };
  }
  return { ok: true, value: `+${digits.replace(/^\+/, "")}` };
}

/** Saves the owner's WhatsApp number; an invalid value leaves the stored one alone. */
export function setWhatsappPhone(
  db: Database.Database,
  userId: number,
  input: string,
): PhoneResult {
  const parsed = validateWhatsappPhone(input);
  if (!parsed.ok) return parsed;

  db.prepare("UPDATE users SET whatsapp_phone = ? WHERE id = ?").run(parsed.value, userId);
  return parsed;
}

export function getWhatsappPhone(db: Database.Database, userId: number): string | null {
  const row = db.prepare("SELECT whatsapp_phone FROM users WHERE id = ?").get(userId) as
    | { whatsapp_phone: string | null }
    | undefined;
  return row?.whatsapp_phone ?? null;
}

export type NotificationTransport = (notification: Notification) => void | Promise<void>;

export type OutboxSummary = {
  delivered: number;
  /** Attempts that failed but still have retries left. */
  retried: number;
  /** Rows parked as `failed` after `MAX_DELIVERY_ATTEMPTS`. */
  failed: number;
};

/**
 * Sends every pending notification once. A transport error keeps the row pending and
 * records the reason; the same run never retries it, and a later run picks it up.
 */
export async function deliverOutbox(
  db: Database.Database,
  options: { transport: NotificationTransport; limit?: number; now?: Date },
): Promise<OutboxSummary> {
  const summary: OutboxSummary = { delivered: 0, retried: 0, failed: 0 };
  const sentAt = sqlTimestamp(options.now ?? new Date());

  const markSent = db.prepare(
    `UPDATE notifications
     SET status = 'sent', attempts = attempts + 1, last_error = NULL, sent_at = ?
     WHERE id = ? AND status = 'pending'`,
  );
  const recordFailure = db.prepare(
    `UPDATE notifications
     SET attempts = attempts + 1, last_error = ?, status = ?
     WHERE id = ? AND status = 'pending'`,
  );

  for (const notification of pendingNotifications(db, options.limit)) {
    try {
      await options.transport(notification);
      if (markSent.run(sentAt, notification.id).changes > 0) summary.delivered += 1;
    } catch (error) {
      const attempts = notification.attempts + 1;
      const exhausted = attempts >= MAX_DELIVERY_ATTEMPTS;
      const message = error instanceof Error ? error.message : String(error);
      recordFailure.run(message.slice(0, 300), exhausted ? "failed" : "pending", notification.id);
      if (exhausted) summary.failed += 1;
      else summary.retried += 1;
    }
  }

  return summary;
}

/** Posts one JSON body per notification; any 2xx counts as delivered. */
export function webhookTransport(
  url: string,
  fetchImpl: typeof fetch = fetch,
): NotificationTransport {
  return async (notification) => {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: notification.kind,
        id: notification.id,
        to: notification.recipient_email ?? null,
        subject: notification.subject,
        text: notification.body,
        url: notification.action_url,
      }),
    });
    if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`);
  };
}

/** Resend's send-email endpoint; one POST per notification, no SDK needed. */
export const RESEND_API_URL = "https://api.resend.com/emails";

/**
 * Sends one plain-text email per notification through Resend. A missing recipient or a
 * non-2xx response throws, so `deliverOutbox` keeps the row pending and records the reason.
 */
export function emailTransport(
  options: { apiKey: string; from: string },
  fetchImpl: typeof fetch = fetch,
): NotificationTransport {
  return async (notification) => {
    const to = notification.recipient_email?.trim();
    if (!to) throw new Error("The notification has no recipient email.");
    const response = await fetchImpl(RESEND_API_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: options.from,
        to: [to],
        subject: notification.subject,
        text: notification.body,
      }),
    });
    if (!response.ok) throw new Error(`Email provider returned HTTP ${response.status}`);
  };
}

/** Meta's WhatsApp Cloud API; one template message per notification, no SDK needed. */
export const WHATSAPP_API_BASE = "https://graph.facebook.com/v21.0";

/** The approved template must have two body parameters: the subject and the body. */
export const WHATSAPP_TEMPLATE_NAME = "booking_request";
export const WHATSAPP_TEMPLATE_LANGUAGE = "en";

/**
 * Sends one WhatsApp template message per notification through the Cloud API. Meta
 * wants the number in international format without the plus, so the saved `+` is
 * dropped. A missing number or a non-2xx response throws, so `deliverOutbox` keeps
 * the row pending and records the reason.
 */
export function whatsappTransport(
  options: { token: string; phoneId: string },
  fetchImpl: typeof fetch = fetch,
): NotificationTransport {
  return async (notification) => {
    const to = notification.recipient_phone?.trim().replace(/^\+/, "");
    if (!to) throw new Error("The notification has no WhatsApp number.");

    const response = await fetchImpl(`${WHATSAPP_API_BASE}/${options.phoneId}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "template",
        template: {
          name: WHATSAPP_TEMPLATE_NAME,
          language: { code: WHATSAPP_TEMPLATE_LANGUAGE },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: notification.subject },
                { type: "text", text: notification.body },
              ],
            },
          ],
        },
      }),
    });
    if (!response.ok) throw new Error(`WhatsApp provider returned HTTP ${response.status}`);
  };
}

/** Development fallback: print what would have been sent. */
export function consoleTransport(
  write: (line: string) => void = (line) => console.log(line),
): NotificationTransport {
  return (notification) => {
    write(
      `[notify] ${notification.recipient_email ?? `user ${notification.user_id}`}: ` +
        `${notification.subject}\n${notification.body}`,
    );
  };
}

/** The transport the app and the CLI use for this environment. */
export function outboxTransport(
  env: Record<string, string | undefined> = process.env,
): { transport: NotificationTransport; channel: "webhook" | "email" | "whatsapp" | "console" } {
  const url = env.NOTIFY_WEBHOOK_URL?.trim();
  if (url) return { transport: webhookTransport(url), channel: "webhook" };

  const apiKey = env.RESEND_API_KEY?.trim();
  if (apiKey) {
    const from = env.NOTIFY_EMAIL_FROM?.trim();
    if (!from) {
      throw new Error("Set NOTIFY_EMAIL_FROM to a verified sender address when RESEND_API_KEY is set.");
    }
    return { transport: emailTransport({ apiKey, from }), channel: "email" };
  }

  const whatsappToken = env.WHATSAPP_TOKEN?.trim();
  if (whatsappToken) {
    const phoneId = env.WHATSAPP_PHONE_ID?.trim();
    if (!phoneId) {
      throw new Error(
        "Set WHATSAPP_PHONE_ID to your WhatsApp Cloud API phone number id when WHATSAPP_TOKEN is set.",
      );
    }
    return { transport: whatsappTransport({ token: whatsappToken, phoneId }), channel: "whatsapp" };
  }

  return { transport: consoleTransport(), channel: "console" };
}
