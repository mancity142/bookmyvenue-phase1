import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { createSession, homeFor } from "@/lib/auth";
import { logError } from "@/lib/log";
import { getDb } from "@/lib/db";
import {
  completeGoogleSignIn,
  decodeGoogleState,
  googleConfig,
  googleRedirectUri,
  requestOrigin,
  signInWithGoogle,
  GOOGLE_STATE_COOKIE,
} from "@/lib/google";
import { safeNextPath } from "@/lib/rules";

export const dynamic = "force-dynamic";

/** GET /api/auth/google/callback — Google sends the browser back here with a code. */
export async function GET(request: Request) {
  try {
    return await handleCallback(request);
  } catch (error) {
    logError("GET /api/auth/google/callback", error);
    const origin = requestOrigin(request);
    return NextResponse.redirect(
      new URL(`/login?error=${encodeURIComponent("Google sign-in failed. Try again.")}`, origin),
    );
  }
}

async function handleCallback(request: Request) {
  const url = new URL(request.url);
  const origin = requestOrigin(request);
  const fail = (message: string) =>
    NextResponse.redirect(new URL(`/login?error=${encodeURIComponent(message)}`, origin));

  const config = googleConfig();
  if (!config) return fail("Google sign-in is not set up yet.");

  const store = await cookies();
  const saved = decodeGoogleState(store.get(GOOGLE_STATE_COOKIE)?.value);
  store.delete(GOOGLE_STATE_COOKIE);

  const state = url.searchParams.get("state") ?? "";
  if (!saved || !state || saved.state !== state) {
    return fail("Google sign-in session expired. Try again.");
  }

  const code = url.searchParams.get("code") ?? "";
  if (!code) return fail("Google sign-in was cancelled.");

  const profile = await completeGoogleSignIn({
    code,
    config,
    redirectUri: googleRedirectUri(request),
  });
  if (!profile.ok) return fail(profile.message);

  const signedIn = await signInWithGoogle(await getDb(), profile.value, saved.role);
  if (!signedIn.ok) return fail(signedIn.message);

  const user = signedIn.value;
  await createSession(user.id);
  return NextResponse.redirect(new URL(safeNextPath(saved.next, homeFor(user.role)), origin));
}
