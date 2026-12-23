import Link from "next/link";
import { redirect } from "next/navigation";
import { requestPasswordResetAction } from "@/app/actions";
import { getCurrentUser, homeFor } from "@/lib/auth";

export const dynamic = "force-dynamic";

export const metadata = { title: "Forgot password" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export default async function ForgotPasswordPage({ searchParams }: Props) {
  const user = await getCurrentUser();
  if (user) redirect(homeFor(user.role));

  const query = await searchParams;
  const sent = one(query.sent) !== "";
  const error = one(query.error);

  return (
    <div className="auth">
      <aside className="auth__aside">
        <span className="eyebrow" style={{ color: "#f0cfa9" }}>
          Password help
        </span>
        <h2>Forgot your password?</h2>
        <p>
          Enter the email address on your account. We will send a one-time link to choose a new
          password.
        </p>
        <div className="quote">
          “The link worked once and expired quickly. Simple and safe.”
        </div>
      </aside>

      <div className="auth__form">
        <div className="auth__form-inner">
          <h1 style={{ fontSize: "2rem" }}>Forgot password</h1>
          <p className="muted">We will send a reset link to your email address.</p>

          {sent && (
            <div className="alert alert--success">
              If that email has an account, a reset link is on its way. The link works once and
              expires in 30 minutes.
            </div>
          )}
          {error && <div className="alert alert--error">{error}</div>}

          {!sent && (
            <form action={requestPasswordResetAction} className="form-grid">
              <label className="field">
                <span>Email</span>
                <input
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  maxLength={254}
                  placeholder="you@example.com"
                />
              </label>
              <button type="submit" className="button button--accent button--block">
                Send reset link
              </button>
            </form>
          )}

          <p className="small muted" style={{ marginTop: "1rem" }}>
            Remembered it?{" "}
            <Link href="/login" style={{ textDecoration: "underline" }}>
              Back to sign in
            </Link>
            .
          </p>
        </div>
      </div>
    </div>
  );
}
