import Link from "next/link";
import { redirect } from "next/navigation";
import { loginAction } from "@/app/actions";
import { getCurrentUser, homeFor } from "@/lib/auth";

export const dynamic = "force-dynamic";

export const metadata = { title: "Sign in" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

export default async function LoginPage({ searchParams }: Props) {
  const user = await getCurrentUser();
  if (user) redirect(homeFor(user.role));

  const query = await searchParams;
  const next = one(query.next);
  const error = one(query.error);

  return (
    <div className="auth">
      <aside className="auth__aside">
        <span className="eyebrow" style={{ color: "#f0cfa9" }}>
          Welcome back
        </span>
        <h2>Your next event is one slot away.</h2>
        <p>
          Pick up where you left off — pending requests, confirmed bookings and saved venues are
          waiting in your dashboard.
        </p>
        <div className="quote">
          “We booked a rooftop for 60 people in under ten minutes. No calls, no haggling.”
        </div>
      </aside>

      <div className="auth__form">
        <div className="auth__form-inner">
          <h1 style={{ fontSize: "2rem" }}>Sign in</h1>
          <p className="muted">Use your BookMyVenue account.</p>

          {error && <div className="alert alert--error">{error}</div>}

          <form action={loginAction} className="form-grid">
            {next && <input type="hidden" name="next" value={next} />}
            <label className="field">
              <span>Email</span>
              <input name="email" type="email" autoComplete="email" required placeholder="you@example.com" />
            </label>
            <label className="field">
              <span>Password</span>
              <input name="password" type="password" autoComplete="current-password" required placeholder="••••••••" />
            </label>
            <button type="submit" className="button button--accent button--block">
              Sign in
            </button>
          </form>

          <p className="small muted" style={{ marginTop: "1rem" }}>
            New here?{" "}
            <Link href="/register" style={{ textDecoration: "underline" }}>
              Create an account
            </Link>
            .
          </p>

          <div className="demo-accounts">
            <strong>Demo accounts</strong> (seed data, password <code>Password123!</code>)
            <ul style={{ margin: "0.4rem 0 0", paddingLeft: "1rem" }}>
              <li>
                Guest — <code>renter@bookmyvenue.com</code>
              </li>
              <li>
                Venue owner — <code>owner@bookmyvenue.com</code>
              </li>
              <li>
                Moderator — <code>admin@bookmyvenue.com</code>
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}
