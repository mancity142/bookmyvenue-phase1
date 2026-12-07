import Link from "next/link";
import { logoutAction } from "@/app/actions";
import { getCurrentUser } from "@/lib/auth";
import { initials } from "@/lib/format";

export default async function SiteHeader() {
  const user = await getCurrentUser();

  return (
    <header className="site-header">
      <div className="wrap site-header__inner">
        <Link href="/" className="brand">
          <span className="brand__mark">B</span>
          BookMy<em>Venue</em>
        </Link>

        <nav className="nav">
          <Link href="/venues">Browse venues</Link>
          <Link href="/#how-it-works">How it works</Link>
          {user?.role === "owner" && <Link href="/owner">Owner studio</Link>}
          {user?.role === "renter" && <Link href="/dashboard">My bookings</Link>}
          {user?.role === "admin" && <Link href="/admin">Moderation</Link>}
        </nav>

        <div className="site-header__actions">
          {user ? (
            <>
              <Link
                href={user.role === "owner" ? "/owner" : user.role === "admin" ? "/admin" : "/dashboard"}
                className="user-chip"
              >
                <span className="avatar">{initials(user.name)}</span>
                {user.name.split(" ")[0]}
              </Link>
              <form action={logoutAction}>
                <button type="submit" className="button button--quiet button--small">
                  Sign out
                </button>
              </form>
            </>
          ) : (
            <>
              <Link href="/login" className="button button--ghost button--small">
                Sign in
              </Link>
              <Link href="/register" className="button button--accent button--small">
                Get started
              </Link>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
