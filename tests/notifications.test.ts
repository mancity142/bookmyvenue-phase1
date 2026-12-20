import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  backfillRequestNotifications,
  deliverOutbox,
  emailTransport,
  listNotifications,
  markAllNotificationsRead,
  MAX_DELIVERY_ATTEMPTS,
  notifyBookingRequest,
  outboxTransport,
  pendingNotificationCount,
  pendingNotifications,
  RESEND_API_URL,
  unreadNotificationCount,
  type BookingRequestNotice,
} from "../src/lib/notifications";
import { createBookingGroup, createBookingRequest } from "../src/lib/rules";
import { createFixture, type Fixture } from "./support/fixture";

async function request(
  fixture: Fixture,
  slots: string[] = ["morning"],
  venueId: number = fixture.banquet,
  date = "2030-05-14",
) {
  const result = await createBookingGroup(fixture.db, {
    venueId,
    renterId: fixture.riya,
    date,
    slots,
    guests: 20,
    price: 42000,
    note: "Need 30 minutes early access for decorators.",
  });
  if (!result.ok) throw new Error(`request failed: ${result.message}`);
  return result.value;
}

function notice(overrides: Partial<BookingRequestNotice> = {}): BookingRequestNotice {
  return {
    ownerId: 0,
    groupId: "group-1",
    venueName: "Test Banquet",
    renterName: "Riya Nair",
    date: "2030-05-14",
    slots: ["morning"],
    guests: 20,
    total: 42000,
    ...overrides,
  };
}

describe("owner notifications for booking requests", () => {
  it("queues one notification per request, whatever the slot count", async () => {
    const fixture = createFixture();
    try {
      const single = await request(fixture);
      const inbox = listNotifications(fixture.db, fixture.maya);
      assert.equal(inbox.length, 1);

      const [queued] = inbox;
      assert.equal(queued.kind, "booking.requested");
      assert.equal(queued.dedupe_key, single.groupId);
      assert.equal(queued.status, "pending");
      assert.equal(queued.attempts, 0);
      assert.match(queued.subject, /New request for Test Banquet/);
      assert.match(queued.body, /Riya Nair/);
      assert.match(queued.body, /Morning/);
      assert.match(queued.body, /20 guests/);
      assert.match(queued.body, /₹42,000/);

      const multi = await request(fixture, ["morning", "evening"], fixture.banquet, "2030-05-15");
      const twoRows = listNotifications(fixture.db, fixture.maya);
      assert.equal(twoRows.length, 2);
      assert.equal(twoRows[0].dedupe_key, multi.groupId);
      assert.match(twoRows[0].body, /Morning \+ Evening/);
    } finally {
      fixture.close();
    }
  });

  it("sends the notification to the owner, not to the guest or another owner", async () => {
    const fixture = createFixture();
    try {
      await request(fixture);
      assert.equal(listNotifications(fixture.db, fixture.maya).length, 1);
      assert.equal(listNotifications(fixture.db, fixture.riya).length, 0);
      assert.equal(listNotifications(fixture.db, fixture.dev).length, 0);
      assert.equal(unreadNotificationCount(fixture.db, fixture.riya), 0);
    } finally {
      fixture.close();
    }
  });

  it("never queues a second row for the same request", () => {
    const fixture = createFixture();
    try {
      const first = notifyBookingRequest(fixture.db, notice({ ownerId: fixture.maya }));
      assert.notEqual(first, null);
      const again = notifyBookingRequest(fixture.db, notice({ ownerId: fixture.maya }));
      assert.equal(again, null);
      assert.equal(listNotifications(fixture.db, fixture.maya).length, 1);
      assert.equal(pendingNotificationCount(fixture.db), 1);
    } finally {
      fixture.close();
    }
  });

  it("queues nothing when the request loses the slot", async () => {
    const fixture = createFixture();
    try {
      await request(fixture);
      const clash = await createBookingGroup(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.arjun,
        date: "2030-05-14",
        slots: ["morning"],
        guests: 10,
        price: 42000,
      });
      assert.equal(clash.ok, false);
      assert.equal(listNotifications(fixture.db, fixture.maya).length, 1);
    } finally {
      fixture.close();
    }
  });

  it("keeps unread state per user and marks it read once", async () => {
    const fixture = createFixture();
    try {
      await request(fixture);
      await request(fixture, ["evening"], fixture.pendingHall);
      assert.equal(unreadNotificationCount(fixture.db, fixture.maya), 1);
      assert.equal(unreadNotificationCount(fixture.db, fixture.dev), 1);

      assert.equal(markAllNotificationsRead(fixture.db, fixture.maya), 1);
      assert.equal(unreadNotificationCount(fixture.db, fixture.maya), 0);
      assert.equal(unreadNotificationCount(fixture.db, fixture.dev), 1);
      assert.equal(listNotifications(fixture.db, fixture.maya, { unreadOnly: true }).length, 0);
      assert.equal(listNotifications(fixture.db, fixture.maya).length, 1);
      assert.equal(markAllNotificationsRead(fixture.db, fixture.maya), 0);
    } finally {
      fixture.close();
    }
  });

  it("delivers each pending row once and records when it went out", async () => {
    const fixture = createFixture();
    try {
      await request(fixture);
      const delivered: string[] = [];
      const first = await deliverOutbox(fixture.db, {
        transport: (queued) => {
          delivered.push(`${queued.recipient_email}: ${queued.subject}`);
        },
      });

      assert.deepEqual(first, { delivered: 1, retried: 0, failed: 0 });
      assert.deepEqual(delivered, ["maya@test.local: New request for Test Banquet"]);

      const [sent] = listNotifications(fixture.db, fixture.maya);
      assert.equal(sent.status, "sent");
      assert.equal(sent.attempts, 1);
      assert.ok(sent.sent_at);
      assert.equal(pendingNotifications(fixture.db).length, 0);

      const second = await deliverOutbox(fixture.db, {
        transport: () => assert.fail("nothing should be delivered twice"),
      });
      assert.deepEqual(second, { delivered: 0, retried: 0, failed: 0 });
    } finally {
      fixture.close();
    }
  });

  it("keeps a failed delivery queued, then parks it after the attempt limit", async () => {
    const fixture = createFixture();
    try {
      await request(fixture);
      const failing = () => {
        throw new Error("relay down");
      };

      const first = await deliverOutbox(fixture.db, { transport: failing });
      assert.deepEqual(first, { delivered: 0, retried: 1, failed: 0 });

      let row = listNotifications(fixture.db, fixture.maya)[0];
      assert.equal(row.status, "pending");
      assert.equal(row.attempts, 1);
      assert.equal(row.last_error, "relay down");

      for (let attempt = 2; attempt < MAX_DELIVERY_ATTEMPTS; attempt += 1) {
        await deliverOutbox(fixture.db, { transport: failing });
      }
      const last = await deliverOutbox(fixture.db, { transport: failing });
      assert.deepEqual(last, { delivered: 0, retried: 0, failed: 1 });

      row = listNotifications(fixture.db, fixture.maya)[0];
      assert.equal(row.status, "failed");
      assert.equal(row.attempts, MAX_DELIVERY_ATTEMPTS);

      const after = await deliverOutbox(fixture.db, {
        transport: () => assert.fail("failed rows are not retried"),
      });
      assert.deepEqual(after, { delivered: 0, retried: 0, failed: 0 });
      assert.equal(pendingNotificationCount(fixture.db), 0);
    } finally {
      fixture.close();
    }
  });

  it("backfills requests that were queued before the outbox existed", () => {
    const fixture = createFixture();
    try {
      const booking = createBookingRequest(fixture.db, {
        venueId: fixture.banquet,
        renterId: fixture.riya,
        date: "2030-06-01",
        slot: "afternoon",
        guests: 12,
        total: 42000,
      });
      assert.equal(booking.ok, true);
      assert.equal(listNotifications(fixture.db, fixture.maya).length, 0);

      assert.equal(backfillRequestNotifications(fixture.db), 1);
      assert.equal(backfillRequestNotifications(fixture.db), 0);
      assert.equal(listNotifications(fixture.db, fixture.maya).length, 1);
      assert.match(listNotifications(fixture.db, fixture.maya)[0].body, /Afternoon/);
    } finally {
      fixture.close();
    }
  });

  it("sends a pending notification as an email through Resend", async () => {
    const fixture = createFixture();
    try {
      await request(fixture);
      const [queued] = pendingNotifications(fixture.db);
      const calls: { url: string; init?: RequestInit }[] = [];
      const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ id: "email_123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      const summary = await deliverOutbox(fixture.db, {
        transport: emailTransport(
          { apiKey: "re_test_key", from: "BookMyVenue <notify@bookmyvenue.com>" },
          fakeFetch,
        ),
      });
      assert.deepEqual(summary, { delivered: 1, retried: 0, failed: 0 });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, RESEND_API_URL);
      assert.equal(calls[0].init?.method, "POST");
      assert.deepEqual(calls[0].init?.headers, {
        authorization: "Bearer re_test_key",
        "content-type": "application/json",
      });
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
        from: "BookMyVenue <notify@bookmyvenue.com>",
        to: ["maya@test.local"],
        subject: queued.subject,
        text: queued.body,
      });
      assert.equal(listNotifications(fixture.db, fixture.maya)[0].status, "sent");
    } finally {
      fixture.close();
    }
  });

  it("keeps a row pending when the email provider rejects it or has no recipient", async () => {
    const fixture = createFixture();
    try {
      await request(fixture);
      const rejecting = (async () =>
        new Response(JSON.stringify({ name: "validation_error", message: "bad from" }), {
          status: 422,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;

      const first = await deliverOutbox(fixture.db, {
        transport: emailTransport({ apiKey: "re_test_key", from: "notify@bookmyvenue.com" }, rejecting),
      });
      assert.deepEqual(first, { delivered: 0, retried: 1, failed: 0 });
      const [row] = pendingNotifications(fixture.db);
      assert.equal(row.status, "pending");
      assert.equal(row.last_error, "Email provider returned HTTP 422");

      const noRecipient = emailTransport(
        { apiKey: "re_test_key", from: "notify@bookmyvenue.com" },
        (() => {
          throw new Error("the provider must not be called without a recipient");
        }) as unknown as typeof fetch,
      );
      await assert.rejects(async () => {
        await noRecipient({ ...row, recipient_email: null });
      }, /no recipient email/);
    } finally {
      fixture.close();
    }
  });

  it("picks the outbox channel: webhook, then Resend email, then console", () => {
    assert.equal(outboxTransport({}).channel, "console");
    assert.equal(outboxTransport({ NOTIFY_WEBHOOK_URL: "https://relay.test/hook" }).channel, "webhook");
    assert.equal(
      outboxTransport({
        NOTIFY_WEBHOOK_URL: "https://relay.test/hook",
        RESEND_API_KEY: "re_test_key",
        NOTIFY_EMAIL_FROM: "notify@bookmyvenue.com",
      }).channel,
      "webhook",
    );
    assert.equal(
      outboxTransport({ RESEND_API_KEY: "re_test_key", NOTIFY_EMAIL_FROM: "notify@bookmyvenue.com" })
        .channel,
      "email",
    );
    assert.throws(
      () => outboxTransport({ RESEND_API_KEY: "re_test_key" }),
      /NOTIFY_EMAIL_FROM/,
    );
  });
});
