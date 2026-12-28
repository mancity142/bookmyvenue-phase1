import { NextResponse } from "next/server";
import { getCurrentUser, type SessionUser } from "./auth";
import { logError } from "./log";

/** JSON responses are per-user data, so they are never cached by a proxy. */
export function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(data, {
    status,
    headers: { "cache-control": "no-store", ...headers },
  });
}

export function errorJson(message: string, status: number) {
  return json({ error: message }, status);
}

export async function sessionUser(): Promise<SessionUser | null> {
  return getCurrentUser();
}

/**
 * Wraps a route handler so an unexpected error is logged as one JSON line and the
 * caller gets a generic 500 instead of an internal message or stack.
 */
export function loggedRoute<Args extends unknown[]>(
  scope: string,
  handler: (...args: Args) => Promise<Response> | Response,
): (...args: Args) => Promise<Response> {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (error) {
      logError(scope, error);
      return errorJson("Something went wrong on our side. Try again.", 500);
    }
  };
}
