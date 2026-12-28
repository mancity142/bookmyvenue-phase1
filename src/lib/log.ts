/**
 * One-line JSON error logs for server code.
 *
 * Each entry is a single JSON line, so it stays grouped in Vercel, Docker or any
 * log collector that reads lines. Values whose key looks like a credential are
 * replaced with `[redacted]`, so a careless field never prints a secret. Logging
 * never throws: a failure to log must not hide the original error.
 */

export type LogFields = Record<string, unknown>;

const SECRET_KEY = /pass|secret|token|cookie|authorization|signature|api[-_]?key/i;

function safeFields(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = SECRET_KEY.test(key) ? "[redacted]" : value;
  }
  return out;
}

/** Logs an unexpected server error with the route or job scope. */
export function logError(scope: string, error: unknown, fields: LogFields = {}): void {
  try {
    const entry: LogFields = {
      level: "error",
      time: new Date().toISOString(),
      scope,
      message: error instanceof Error ? error.message : String(error),
    };
    if (error instanceof Error && error.stack) entry.stack = error.stack;
    Object.assign(entry, safeFields(fields));
    console.error(JSON.stringify(entry));
  } catch {
    // Logging is best-effort.
  }
}
