import Link from "next/link";
import { redirect } from "next/navigation";
import { resendVerificationAction, verifyEmailAction } from "@/app/actions";
import { getCurrentUser, homeFor } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { findValidVerification } from "@/lib/email-verification";

export const dynamic = "force-dynamic";

export const metadata = { title: "Verify your email" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export default async function VerifyEmailPage({ searchParams }: Props) {
  const user = await getCurrentUser();
  if (user) redirect(homeFor(user.role));

  const query = await searchParams;
  const token = one(query.token);
  const sent = one(query.sent) !== "";
  const resent = one(query.resent) !== "";
  const email = one(query.email);
  const error = one(query.error);
  const pending = token ? await findValidVerification(await getDb(), token) : null;

  return (
    <div className="auth">
      <aside className="auth__aside">
        <span className="eyebrow" style={{ color: "#f0cfa9" }}>
          One quick step
        </span>
        <h2>Confirm your email address.</h2>
        <p>
          We send a one-time link to the address you signed up with. Open it once to finish
          creating your account.
        </p>
        <div className="quote">
          “One click, and my account was ready to use.”
        </div>
      </aside>

      <div className="auth__form">
        <div className="auth__form-inner">
          <h1 style={{ fontSize: "2rem" }}>Verify your email</h1>

          {resent && (
            <div className="alert alert--success">
              If that email has an unverified account, a new verification link is on its way.
            </div>
          )}
          {sent && !resent && (
            <div className="alert alert--success">
              Account created. Open the verification link we sent to your email address to sign
              in. The link works once and expires in 24 hours.
            </div>
          )}
          {error && <div className="alert alert--error">{error}</div>}

          {token && pending ? (
            <>
              <p className="muted">Confirm this email address to sign in to your account.</p>
              <form action={verifyEmailAction} className="form-grid">
                <input type="hidden" name="token" value={token} />
                <button type="submit" className="button button--accent button--block">
                  Verify email address
                </button>
              </form>
            </>
          ) : (
            <>
              {token && !pending && !error && (
                <div className="alert alert--error">
                  This verification link is invalid or has expired. Request a new one below.
                </div>
              )}
              {!token && !sent && !resent && (
                <p className="muted">
                  Enter your email address and we will send a new verification link.
                </p>
              )}
              <form action={resendVerificationAction} className="form-grid">
                <label className="field">
                  <span>Email</span>
                  <input
                    name="email"
                    type="email"
                    autoComplete="email"
                    required
                    maxLength={254}
                    defaultValue={email}
                    placeholder="you@example.com"
                  />
                </label>
                <button type="submit" className="button button--accent button--block">
                  Send verification link
                </button>
              </form>
            </>
          )}

          <p className="small muted" style={{ marginTop: "1rem" }}>
            Already verified?{" "}
            <Link href="/login" style={{ textDecoration: "underline" }}>
              Sign in
            </Link>
            .
          </p>
        </div>
      </div>
    </div>
  );
}
