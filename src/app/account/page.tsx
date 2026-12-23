import { changePasswordAction, logoutEverywhereAction } from "@/app/actions";
import { getAccountSecurity } from "@/lib/account";
import { requireUser } from "@/lib/auth";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";

export const metadata = { title: "Account settings" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function one(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

const ROLE_LABEL: Record<string, string> = {
  renter: "Guest",
  owner: "Venue owner",
  admin: "Moderator",
};

export default async function AccountPage({ searchParams }: Props) {
  const user = await requireUser(undefined, "/account");
  const query = await searchParams;
  const error = one(query.error);
  const security = await getAccountSecurity(await getDb(), user.id);
  const hasPassword = security?.hasPassword ?? false;
  const googleLinked = security?.googleLinked ?? false;
  const methods = [hasPassword ? "password" : "", googleLinked ? "Google" : ""].filter(Boolean);
  if (methods.length === 0) methods.push("password");

  return (
    <div className="wrap section" style={{ maxWidth: "720px" }}>
      <span className="eyebrow">Your account</span>
      <h1 style={{ marginBottom: "0.4rem" }}>Account settings</h1>
      <p className="muted">Manage how you sign in to BookMyVenue.</p>

      {one(query.password) && (
        <div className="alert alert--success">
          Password updated. Your other devices have been signed out.
        </div>
      )}
      {error && <div className="alert alert--error">{error}</div>}

      <div className="panel" style={{ marginTop: "1.5rem" }}>
        <h3 style={{ marginTop: 0 }}>Profile</h3>
        <p style={{ margin: "0.25rem 0" }}>
          <strong>{user.name}</strong>
        </p>
        <p className="small muted" style={{ margin: "0.25rem 0" }}>
          {user.email} {security?.emailVerified ? "\u00b7 Email verified" : ""}
        </p>
        <p className="small muted" style={{ margin: "0.25rem 0" }}>
          Role: {ROLE_LABEL[user.role] ?? user.role} · Sign-in: {methods.join(" and ")}
        </p>
      </div>

      <form action={changePasswordAction} className="panel form-grid" style={{ marginTop: "1.25rem" }}>
        <h3 style={{ margin: 0 }}>{hasPassword ? "Change password" : "Set a password"}</h3>
        <p className="small muted" style={{ margin: 0 }}>
          {hasPassword
            ? "Enter your current password, then choose a new one of 8 to 128 characters."
            : "You sign in with Google. Set a password to also sign in with your email address."}
        </p>

        {hasPassword && (
          <label className="field">
            <span>Current password</span>
            <input
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              required
              maxLength={128}
            />
          </label>
        )}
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
        <button type="submit" className="button button--accent">
          {hasPassword ? "Update password" : "Set password"}
        </button>
      </form>

      <form action={logoutEverywhereAction} className="panel" style={{ marginTop: "1.25rem" }}>
        <h3 style={{ marginTop: 0 }}>Sign out everywhere</h3>
        <p className="small muted">
          This signs you out on this browser and on every other device.
        </p>
        <button type="submit" className="button button--danger">
          Sign out everywhere
        </button>
      </form>
    </div>
  );
}
