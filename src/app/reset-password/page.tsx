import Link from "next/link";
import { resetPasswordAction } from "@/app/actions";
import { getDb } from "@/lib/db";
import { findValidReset } from "@/lib/password-reset";

export const dynamic = "force-dynamic";

export const metadata = { title: "Choose a new password" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export default async function ResetPasswordPage({ searchParams }: Props) {
  const query = await searchParams;
  const token = one(query.token);
  const error = one(query.error);
  const reset = await findValidReset(await getDb(), token);

  return (
    <div className="auth">
      <aside className="auth__aside">
        <span className="eyebrow" style={{ color: "#f0cfa9" }}>
          Reset password
        </span>
        <h2>Choose a new password.</h2>
        <p>
          After this, every older session is signed out. Sign in again with your new password.
        </p>
        <div className="quote">
          “One link, one use, and all my other devices were signed out.”
        </div>
      </aside>

      <div className="auth__form">
        <div className="auth__form-inner">
          <h1 style={{ fontSize: "2rem" }}>Choose a new password</h1>
          <p className="muted">Use 8 to 128 characters you have not used here before.</p>

          {error && <div className="alert alert--error">{error}</div>}

          {reset ? (
            <form action={resetPasswordAction} className="form-grid">
              <input type="hidden" name="token" value={token} />
              <label className="field">
                <span>New password</span>
                <input
                  name="newPassword"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={8}
                  maxLength={128}
                  placeholder="At least 8 characters"
                />
              </label>
              <label className="field">
                <span>Confirm new password</span>
                <input
                  name="confirmPassword"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={8}
                  maxLength={128}
                />
              </label>
              <button type="submit" className="button button--accent button--block">
                Update password
              </button>
            </form>
          ) : (
            <>
              {!error && (
                <div className="alert alert--error">
                  This reset link is invalid or has expired. Request a new one.
                </div>
              )}
              <Link href="/forgot-password" className="button button--accent button--block">
                Request a new link
              </Link>
            </>
          )}

          <p className="small muted" style={{ marginTop: "1rem" }}>
            <Link href="/login" style={{ textDecoration: "underline" }}>
              Back to sign in
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
