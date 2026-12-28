import assert from "node:assert/strict";
import test from "node:test";
import { errorTrackingConfig, logError } from "../src/lib/log";

function captureConsole(run: () => void): string[] {
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: unknown) => lines.push(String(line));
  try {
    run();
  } finally {
    console.error = original;
  }
  return lines;
}

test("logError writes one JSON line and redacts credential-like fields", () => {
  const lines = captureConsole(() =>
    logError("POST /api/test", new Error("boom"), {
      userId: "u_1",
      apiKey: "sk-should-not-print",
      sessionToken: "tok-should-not-print",
      secret: "shh",
      note: "plain",
    }),
  );
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]) as Record<string, unknown>;
  assert.equal(entry.level, "error");
  assert.equal(entry.scope, "POST /api/test");
  assert.equal(entry.message, "boom");
  assert.equal(entry.userId, "u_1");
  assert.equal(entry.note, "plain");
  assert.equal(entry.apiKey, "[redacted]");
  assert.equal(entry.sessionToken, "[redacted]");
  assert.equal(entry.secret, "[redacted]");
  assert.ok(!lines[0].includes("should-not-print"));
});

test("errorTrackingConfig is off without SENTRY_DSN and ignores invalid values", () => {
  assert.equal(errorTrackingConfig({}), null);
  assert.equal(errorTrackingConfig({ SENTRY_DSN: "" }), null);
  assert.equal(errorTrackingConfig({ SENTRY_DSN: "not a url" }), null);
  assert.equal(errorTrackingConfig({ SENTRY_DSN: "https://example.com/1" }), null);
  assert.equal(errorTrackingConfig({ SENTRY_DSN: "https://key@example.com/" }), null);
});

test("errorTrackingConfig derives the envelope endpoint from a Sentry DSN", () => {
  assert.deepEqual(errorTrackingConfig({ SENTRY_DSN: "https://abc123@o1.ingest.sentry.io/456" }), {
    publicKey: "abc123",
    envelopeUrl: "https://o1.ingest.sentry.io/api/456/envelope/",
  });
  assert.deepEqual(errorTrackingConfig({ SENTRY_DSN: "http://key@sentry.local:9000/sub/7" }), {
    publicKey: "key",
    envelopeUrl: "http://sentry.local:9000/sub/api/7/envelope/",
  });
});

test("logError sends a Sentry envelope only when SENTRY_DSN is set", async () => {
  const originalFetch = globalThis.fetch;
  const originalDsn = process.env.SENTRY_DSN;
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(null, { status: 200 });
  }) as typeof fetch;

  try {
    delete process.env.SENTRY_DSN;
    captureConsole(() => logError("scope/off", new Error("off")));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, 0);

    process.env.SENTRY_DSN = "https://publickey@o1.ingest.sentry.io/123";
    captureConsole(() => logError("scope/on", new Error("on"), { apiKey: "sk-hidden", userId: "u_2" }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://o1.ingest.sentry.io/api/123/envelope/");
    const headers = calls[0].init?.headers as Record<string, string>;
    assert.match(headers["x-sentry-auth"], /sentry_key=publickey/);
    const body = String(calls[0].init?.body);
    const [, item, eventText] = body.split("\n");
    assert.equal(JSON.parse(item).type, "event");
    const event = JSON.parse(eventText) as {
      message: string;
      tags: { scope: string };
      extra: Record<string, string>;
    };
    assert.equal(event.message, "on");
    assert.equal(event.tags.scope, "scope/on");
    assert.equal(event.extra.apiKey, "[redacted]");
    assert.equal(event.extra.userId, "u_2");
    assert.ok(!body.includes("sk-hidden"));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = originalDsn;
  }
});
