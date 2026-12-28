import { randomBytes } from "node:crypto";

/**
 * One-line JSON error logs for server code, with optional error tracking.
 *
 * Each entry is a single JSON line, so it stays grouped in Vercel, Docker or any
 * log collector that reads lines. Values whose key looks like a credential are
 * replaced with `[redacted]`, so a careless field never prints a secret. Logging
 * never throws: a failure to log must not hide the original error.
 *
 * Error tracking: set `SENTRY_DSN` (a Sentry-compatible DSN) and every logged
 * error is also sent as a Sentry envelope event. With no DSN, nothing leaves the
 * process. No SDK is needed; the envelope is posted with `fetch`.
 */

export type LogFields = Record<string, unknown>;

export type ErrorTrackingConfig = {
  publicKey: string;
  envelopeUrl: string;
};

const SECRET_KEY = /pass|secret|token|cookie|authorization|signature|api[-_]?key|dsn/i;

function safeFields(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = SECRET_KEY.test(key) ? "[redacted]" : value;
  }
  return out;
}

/**
 * Reads `SENTRY_DSN`. Returns null when it is unset or not a usable DSN.
 *
 * DSN shape: `https://<public key>@<host>[/<path prefix>]/<project id>`.
 * The envelope endpoint is `<host>[/<path prefix>]/api/<project id>/envelope/`.
 */
export function errorTrackingConfig(
  env: Record<string, string | undefined> = process.env,
): ErrorTrackingConfig | null {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return null;
  try {
    const url = new URL(dsn);
    const segments = url.pathname.split("/").filter(Boolean);
    const projectId = segments.pop() ?? "";
    if (!url.username || !projectId) return null;
    const prefix = segments.length > 0 ? `/${segments.join("/")}` : "";
    return {
      publicKey: url.username,
      envelopeUrl: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/`,
    };
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Sends one Sentry envelope event. Best-effort: callers ignore failures. */
async function sendToErrorTracker(
  config: ErrorTrackingConfig,
  scope: string,
  error: unknown,
  fields: LogFields,
): Promise<void> {
  const eventId = randomBytes(16).toString("hex");
  const message = errorMessage(error);
  const event = {
    event_id: eventId,
    timestamp: Math.floor(Date.now() / 1000),
    platform: "javascript",
    level: "error",
    logger: "bookmyvenue",
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "development",
    ...(process.env.VERCEL_GIT_COMMIT_SHA ? { release: process.env.VERCEL_GIT_COMMIT_SHA } : {}),
    tags: { scope },
    message,
    ...(error instanceof Error ? { exception: { values: [{ type: error.name, value: message }] } } : {}),
    extra: { scope, ...fields },
  };

  const envelope =
    JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString() }) +
    "\n" +
    JSON.stringify({ type: "event" }) +
    "\n" +
    JSON.stringify(event);

  await fetch(config.envelopeUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-sentry-envelope",
      "x-sentry-auth": `Sentry sentry_version=7, sentry_client=bookmyvenue/1.0, sentry_key=${config.publicKey}`,
    },
    body: envelope,
    keepalive: true,
  });
}

/** Logs an unexpected server error with the route or job scope. */
export function logError(scope: string, error: unknown, fields: LogFields = {}): void {
  const safe = safeFields(fields);
  try {
    const entry: LogFields = {
      level: "error",
      time: new Date().toISOString(),
      scope,
      message: errorMessage(error),
    };
    if (error instanceof Error && error.stack) entry.stack = error.stack;
    Object.assign(entry, safe);
    console.error(JSON.stringify(entry));
  } catch {
    // Logging is best-effort.
  }

  const tracker = errorTrackingConfig();
  if (tracker) {
    void sendToErrorTracker(tracker, scope, error, safe).catch(() => {});
  }
}
