import { NextResponse } from "next/server";
import { getCurrentUser, type SessionUser } from "./auth";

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
