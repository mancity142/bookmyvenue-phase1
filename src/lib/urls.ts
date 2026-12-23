/**
 * Public base URL for links in emails and provider return paths. `APP_URL` wins
 * when it is an http(s) link; otherwise the request's host and forwarded
 * protocol are used.
 */
export function siteBaseUrl(
  headers: Headers,
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env.APP_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) return configured.replace(/\/+$/, "");

  const rawHost = (headers.get("x-forwarded-host") ?? headers.get("host") ?? "127.0.0.1:3000")
    .split(",")[0]
    .trim();
  const host = rawHost || "127.0.0.1:3000";
  const proto = headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return `${proto === "https" ? "https" : "http"}://${host}`;
}
