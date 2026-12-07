import Link from "next/link";

export default function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="wrap">
        <div className="site-footer__grid">
          <div>
            <div className="brand">
              <span className="brand__mark">B</span>
              BookMy<em>Venue</em>
            </div>
            <p style={{ marginTop: "0.9rem", maxWidth: "34ch" }}>
              A free, open marketplace for community spaces — from banquet halls and lawns to cafés,
              studios and pop-up corners.
            </p>
          </div>
          <div>
            <h4>Guests</h4>
            <ul>
              <li>
                <Link href="/venues">Browse venues</Link>
              </li>
              <li>
                <Link href="/register">Create an account</Link>
              </li>
              <li>
                <Link href="/dashboard">My bookings</Link>
              </li>
            </ul>
          </div>
          <div>
            <h4>Space owners</h4>
            <ul>
              <li>
                <Link href="/register?role=owner">List your space</Link>
              </li>
              <li>
                <Link href="/owner">Owner studio</Link>
              </li>
              <li>
                <Link href="/#how-it-works">How it works</Link>
              </li>
            </ul>
          </div>
        </div>
        <div className="site-footer__base">
          <span>© {new Date().getFullYear()} BookMyVenue · Phase 1 MVP</span>
          <span>Built in the open by the BookMyVenue community.</span>
        </div>
      </div>
    </footer>
  );
}
