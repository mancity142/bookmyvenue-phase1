import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import {
  createGoogleState,
  encodeGoogleState,
  googleAuthUrl,
  googleConfig,
  googleRedirectUri,
  requestOrigin,
  GOOGLE_STATE_COOKIE,
} from "@/lib/google";
import { loggedRoute } from "@/lib/api";
import { safeNextPath } from "@/lib/rules";

export const dynamic = "force-dynamic";

/** GET /api/auth/google — sends the browser to Google's consent screen. */
export const GET = loggedRoute("GET /api/auth/google", async (request: Request) => {
  const url = new URL(request.url);
  const origin = requestOrigin(request);
  const config = googleConfig();
  if (!config) {
    return NextResponse.redirect(
      new URL(`/login?error=${encodeURIComponent("Google sign-in is not set up yet.")}`, origin),
    );
  }

  const state = createGoogleState();
  const next = safeNextPath(url.searchParams.get("next"), "");
  const role = url.searchParams.get("role") === "owner" ? "owner" : "renter";

  const store = await cookies();
  store.set(GOOGLE_STATE_COOKIE, encodeGoogleState({ state, next, role }), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 600,
  });

  return NextResponse.redirect(
    googleAuthUrl({ clientId: config.clientId, redirectUri: googleRedirectUri(request), state }),
  );
});
