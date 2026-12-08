const LABELS: Record<string, string> = {
  pending: "Pending",
  confirmed: "Confirmed",
  declined: "Declined",
  cancelled: "Cancelled",
  expired: "Expired",
  approved: "Live",
  rejected: "Rejected",
};

export default function StatusBadge({ status }: { status: string }) {
  return <span className={`badge badge--${status}`}>{LABELS[status] ?? status}</span>;
}
