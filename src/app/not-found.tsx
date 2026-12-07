import Link from "next/link";

export default function NotFound() {
  return (
    <div className="wrap section" style={{ textAlign: "center", maxWidth: "560px" }}>
      <span className="eyebrow">404</span>
      <h1>This space is not on the map</h1>
      <p className="lede" style={{ marginInline: "auto" }}>
        The page or venue you were looking for may have been removed, renamed or never approved.
      </p>
      <div className="row" style={{ justifyContent: "center", marginTop: "1.5rem" }}>
        <Link href="/venues" className="button">
          Browse venues
        </Link>
        <Link href="/" className="button button--ghost">
          Go home
        </Link>
      </div>
    </div>
  );
}
