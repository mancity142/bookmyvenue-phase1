import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, it } from "node:test";
import { verifyPassword } from "../src/lib/password";
import {
  clearGoogleJwksCache,
  completeGoogleSignIn,
  createGoogleState,
  decodeGoogleState,
  encodeGoogleState,
  googleAuthUrl,
  googleConfig,
  googleRedirectUri,
  signInWithGoogle,
  verifyGoogleClaims,
  verifyGoogleIdToken,
  type Jwk,
} from "../src/lib/google";
import { createFixture } from "./support/fixture";

const NOW = 1_800_000_000;

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: "jwk" }) as { kty: string; n: string; e: string };
const JWKS: Jwk[] = [{ kid: "test-key", alg: "RS256", ...publicJwk }];

function makeIdToken(claims: Record<string, unknown>, kid = "test-key"): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function validClaims(overrides: Record<string, unknown> = {}) {
  return {
    iss: "https://accounts.google.com",
    aud: "test-client-id",
    sub: "google-sub-123",
    email: "New.Guest@Example.com",
    email_verified: true,
    name: "New Guest",
    exp: NOW + 3600,
    ...overrides,
  };
}

describe("Google OAuth setup", () => {
  it("is off until both client values are set", async () => {
    assert.equal(googleConfig({}), null);
    assert.equal(googleConfig({ GOOGLE_CLIENT_ID: "id" }), null);
    assert.equal(googleConfig({ GOOGLE_CLIENT_SECRET: "secret" }), null);
    assert.deepEqual(googleConfig({ GOOGLE_CLIENT_ID: " id ", GOOGLE_CLIENT_SECRET: " secret " }), {
      clientId: "id",
      clientSecret: "secret",
    });
  });

  it("sends the browser to Google with the callback and state", async () => {
    const url = new URL(
      googleAuthUrl({
        clientId: "client-1",
        redirectUri: "http://127.0.0.1:3000/api/auth/google/callback",
        state: "state-1",
      }),
    );
    assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(url.searchParams.get("client_id"), "client-1");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("state"), "state-1");
    assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:3000/api/auth/google/callback");
    assert.match(url.searchParams.get("scope") ?? "", /email/);
  });

  it("builds the callback from proxy headers unless GOOGLE_REDIRECT_URI is set", async () => {
    const request = new Request("http://internal:3000/api/auth/google", {
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "bookmyvenue.example" },
    });
    assert.equal(
      googleRedirectUri(request, {}),
      "https://bookmyvenue.example/api/auth/google/callback",
    );
    assert.equal(
      googleRedirectUri(request, { GOOGLE_REDIRECT_URI: "https://fixed.example/cb" }),
      "https://fixed.example/cb",
    );
  });

  it("round-trips the state cookie and rejects rubbish", async () => {
    const state = createGoogleState();
    const encoded = encodeGoogleState({ state, next: "/dashboard", role: "owner" });
    assert.deepEqual(decodeGoogleState(encoded), { state, next: "/dashboard", role: "owner" });
    assert.equal(decodeGoogleState(undefined), null);
    assert.equal(decodeGoogleState("not-json"), null);
    assert.equal(decodeGoogleState(Buffer.from("{}").toString("base64url")), null);
    const odd = decodeGoogleState(Buffer.from(JSON.stringify({ state, role: "admin" })).toString("base64url"));
    assert.deepEqual(odd, { state, next: "", role: "renter" });
  });
});

describe("Google ID token checks", () => {
  it("accepts a valid signed token and normalises the profile", async () => {
    const result = verifyGoogleIdToken(makeIdToken(validClaims()), {
      clientId: "test-client-id",
      jwks: JWKS,
      nowSeconds: NOW,
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.value, {
        sub: "google-sub-123",
        email: "new.guest@example.com",
        name: "New Guest",
      });
    }
  });

  it("rejects a token signed with another key or a different payload", async () => {
    const token = makeIdToken(validClaims());
    const [header, payload, signature] = token.split(".");
    const tampered = `${header}.${Buffer.from(JSON.stringify(validClaims({ sub: "evil" }))).toString("base64url")}.${signature}`;
    assert.equal(
      verifyGoogleIdToken(tampered, { clientId: "test-client-id", jwks: JWKS, nowSeconds: NOW }).ok,
      false,
    );
    assert.equal(
      verifyGoogleIdToken(`${header}.${payload}.`, { clientId: "test-client-id", jwks: JWKS, nowSeconds: NOW }).ok,
      false,
    );
    assert.equal(
      verifyGoogleIdToken(makeIdToken(validClaims(), "other-key"), {
        clientId: "test-client-id",
        jwks: JWKS,
        nowSeconds: NOW,
      }).ok,
      false,
    );
    assert.equal(
      verifyGoogleIdToken("not.a.jwt", { clientId: "test-client-id", jwks: JWKS, nowSeconds: NOW }).ok,
      false,
    );
  });

  it("checks issuer, audience, expiry and a verified email", async () => {
    const check = (overrides: Record<string, unknown>) =>
      verifyGoogleClaims(validClaims(overrides), "test-client-id", NOW);
    assert.equal(check({}).ok, true);
    assert.equal(check({ iss: "accounts.google.com" }).ok, true);
    assert.equal(check({ iss: "https://evil.example" }).ok, false);
    assert.equal(check({ aud: "another-app" }).ok, false);
    assert.equal(check({ aud: ["another-app", "test-client-id"] }).ok, true);
    assert.equal(check({ exp: NOW - 1 }).ok, false);
    assert.equal(check({ sub: "" }).ok, false);
    assert.equal(check({ email: "" }).ok, false);
    assert.equal(check({ email_verified: false }).ok, false);
    assert.equal(check({ name: "" }).ok, true);
  });

  it("exchanges the code and verifies the token returned by Google", async () => {
    const idToken = makeIdToken(validClaims());
    let sentBody = "";
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(String(input), "https://oauth2.googleapis.com/token");
      sentBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ id_token: idToken }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const result = await completeGoogleSignIn({
      code: "one-time-code",
      config: { clientId: "test-client-id", clientSecret: "secret" },
      redirectUri: "http://127.0.0.1:3000/api/auth/google/callback",
      fetchImpl,
      jwks: JWKS,
    });
    assert.equal(result.ok, true);
    assert.match(sentBody, /code=one-time-code/);
    assert.match(sentBody, /client_secret=secret/);
    assert.match(sentBody, /grant_type=authorization_code/);

    const failed = await completeGoogleSignIn({
      code: "bad-code",
      config: { clientId: "test-client-id", clientSecret: "secret" },
      redirectUri: "http://127.0.0.1:3000/api/auth/google/callback",
      fetchImpl: (async () => new Response("{}", { status: 400 })) as typeof fetch,
      jwks: JWKS,
    });
    assert.equal(failed.ok, false);
  });
});

describe("Google key rotation", () => {
  it("refetches Google's keys once when a token names a new key id", async () => {
    clearGoogleJwksCache();
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rotatedJwk: Jwk = {
      kid: "rotated-key",
      alg: "RS256",
      ...(pair.publicKey.export({ format: "jwk" }) as { kty: string; n: string; e: string }),
    };
    const header = Buffer.from(
      JSON.stringify({ alg: "RS256", typ: "JWT", kid: "rotated-key" }),
    ).toString("base64url");
    const payload = Buffer.from(JSON.stringify(validClaims())).toString("base64url");
    const idToken = `${header}.${payload}.${sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), pair.privateKey).toString("base64url")}`;
    let keyRequests = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input) === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ id_token: idToken }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      keyRequests += 1;
      const keys = keyRequests === 1 ? JWKS : [rotatedJwk];
      return new Response(JSON.stringify({ keys }), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "max-age=3600" },
      });
    }) as typeof fetch;
    try {
      const result = await completeGoogleSignIn({
        code: "one-time-code",
        config: { clientId: "test-client-id", clientSecret: "secret" },
        redirectUri: "http://127.0.0.1:3000/api/auth/google/callback",
        fetchImpl,
      });
      assert.equal(result.ok, true);
      assert.equal(keyRequests, 2);
    } finally {
      clearGoogleJwksCache();
    }
  });
});

describe("Google accounts", () => {
  it("creates a new guest account without a usable password", async () => {
    const fixture = await createFixture();
    try {
      const created = await signInWithGoogle(fixture.db, {
        sub: "sub-new",
        email: "new.guest@example.com",
        name: "New Guest",
      });
      assert.equal(created.ok, true);
      if (!created.ok) return;
      const user = created.value;
      assert.equal(user.role, "renter");
      assert.equal(user.email, "new.guest@example.com");

      const row = await fixture.db
        .prepare("SELECT google_sub, password_hash FROM users WHERE id = ?")
        .get<{ google_sub: string; password_hash: string }>(user.id);
      assert.equal(row?.google_sub, "sub-new");
      assert.equal(row?.password_hash, "google-oauth");
      // The placeholder is not a scrypt hash, so no password can match it.
      assert.equal(verifyPassword("google-oauth", row?.password_hash ?? ""), false);
      assert.equal(verifyPassword("Password123!", row?.password_hash ?? ""), false);
    } finally {
      await fixture.close();
    }
  });

  it("links a matching email account and keeps its role and password", async () => {
    const fixture = await createFixture();
    try {
      const linked = await signInWithGoogle(fixture.db, {
        sub: "sub-maya",
        email: "MAYA@test.local",
        name: "Maya From Google",
      });
      assert.equal(linked.ok, true);
      if (!linked.ok) return;
      const user = linked.value;
      assert.equal(user.id, fixture.maya);
      assert.equal(user.role, "owner");
      assert.equal(user.name, "Maya Kapoor");

      const row = await fixture.db
        .prepare("SELECT google_sub, password_hash FROM users WHERE id = ?")
        .get<{ google_sub: string; password_hash: string }>(fixture.maya);
      assert.equal(row?.google_sub, "sub-maya");
      assert.equal(verifyPassword("Password123!", row?.password_hash ?? ""), true);

      const again = await signInWithGoogle(fixture.db, {
        sub: "sub-maya",
        email: "other.address@example.com",
        name: "Maya From Google",
      });
      assert.equal(again.ok, true);
      if (again.ok) assert.equal(again.value.id, fixture.maya);
    } finally {
      await fixture.close();
    }
  });

  it("creates an owner account only when asked", async () => {
    const fixture = await createFixture();
    try {
      const owner = await signInWithGoogle(
        fixture.db,
        { sub: "sub-owner", email: "new.owner@example.com", name: "New Owner" },
        "owner",
      );
      assert.equal(owner.ok, true);
      if (owner.ok) assert.equal(owner.value.role, "owner");
    } finally {
      await fixture.close();
    }
  });
});
