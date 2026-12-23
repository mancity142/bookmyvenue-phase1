import Link from "next/link";
import { redirect } from "next/navigation";
import { registerAction } from "@/app/actions";
import { GoogleSignInButton } from "@/components/GoogleSignInButton";
import { getCurrentUser, homeFor } from "@/lib/auth";

export const dynamic = "force-dynamic";

export const metadata = { title: "Create an account" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export default async function RegisterPage({ searchParams }: Props) {
  const user = await getCurrentUser();
  if (user) redirect(homeFor(user.role));

  const query = await searchParams;
  const role = one(query.role) === "owner" ? "owner" : "renter";
  const error = one(query.error);

  return (
    <div className="auth">
      <aside className="auth__aside">
        <span className="eyebrow" style={{ color: "#f0cfa9" }}>
          Join BookMyVenue
        </span>
        <h2>Book a space, or open yours to the community.</h2>
        <p>
          One account, two ways to use it. Guests book spaces by the slot. Owners list spaces and
          approve every request themselves.
        </p>
        <div className="quote">
          “Our café mezzanine sat empty on weekday evenings. Now it hosts book clubs twice a week.”
        </div>
      </aside>

      <div className="auth__form">
        <div className="auth__form-inner">
          <h1 style={{ fontSize: "2rem" }}>Create your account</h1>
          <p className="muted">Free for guests and space owners. No platform fee.</p>

          {error && <div className="alert alert--error">{error}</div>}

          <form action={registerAction} className="form-grid">
            <div className="field">
              <span>I want to</span>
              <div className="slot-grid">
                <label className="slot-option">
                  <input type="radio" name="role" value="renter" defaultChecked={role === "renter"} />
                  <span>Book a space</span>
                  <span className="slot-option__time">Guest</span>
                </label>
                <label className="slot-option">
                  <input type="radio" name="role" value="owner" defaultChecked={role === "owner"} />
                  <span>List my space</span>
                  <span className="slot-option__time">Owner</span>
                </label>
              </div>
            </div>

            <label className="field">
              <span>Full name</span>
              <input name="name" autoComplete="name" required minLength={2} maxLength={80} placeholder="Riya Nair" />
            </label>
            <label className="field">
              <span>Email</span>
              <input name="email" type="email" autoComplete="email" required maxLength={254} placeholder="you@example.com" />
            </label>
            <label className="field">
              <span>Password</span>
              <input
                name="password"
                type="password"
                autoComplete="new-password"
                required
                minLength={8}
                maxLength={128}
                placeholder="At least 8 characters"
              />
            </label>

            <button type="submit" className="button button--accent button--block">
              Create account
            </button>
            <p className="small muted" style={{ margin: 0 }}>
              We will send a verification link to your email address. Open it before signing in.
            </p>
          </form>

          <div className="auth__divider" role="separator">
            <span>or</span>
          </div>

          <GoogleSignInButton href={`/api/auth/google?role=${role}`} />

          <p className="small muted" style={{ marginTop: "1rem" }}>
            Already have an account?{" "}
            <Link href="/login" style={{ textDecoration: "underline" }}>
              Sign in
            </Link>
            .
          </p>
          <p className="small muted">
            New venue listings are reviewed by a moderator before they appear in search.
          </p>
        </div>
      </div>
    </div>
  );
}
