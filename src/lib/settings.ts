import type Database from "better-sqlite3";

/**
 * Platform settings.
 *
 * The marketplace's commission is a single flat percentage per booking, kept as an
 * integer number of basis points so money maths never touches a float. It lives in
 * the `settings` table rather than an environment variable because an administrator
 * changes it from the admin page, with no redeploy.
 *
 * A payout is "the booking total minus the commission that was in force when the
 * deposit was captured", so changing the rate later never reopens a settled ledger
 * row; new captures use the new rate.
 */

export const COMMISSION_KEY = "commission_bps";

/** 0% by default, matching the platform-fee-free launch copy. */
export const DEFAULT_COMMISSION_BPS = 0;

/** 50% is the ceiling; a fee above that would be a pricing mistake, not a setting. */
export const MAX_COMMISSION_BPS = 5000;

export type CommissionParse = { ok: true; bps: number } | { ok: false; message: string };

/** Reads the configured commission, falling back to the default when unset. */
export function commissionBps(db: Database.Database): number {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(COMMISSION_KEY) as
    | { value: string }
    | undefined;
  if (!row) return DEFAULT_COMMISSION_BPS;

  const parsed = Number.parseInt(row.value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_COMMISSION_BPS;
  return Math.min(parsed, MAX_COMMISSION_BPS);
}

/** Stores the commission. Rejects values an operator could not have meant. */
export function setCommissionBps(db: Database.Database, bps: number): CommissionParse {
  if (!Number.isInteger(bps) || bps < 0 || bps > MAX_COMMISSION_BPS) {
    return {
      ok: false,
      message: `Commission must be a whole number between 0 and ${MAX_COMMISSION_BPS / 100}%.`,
    };
  }

  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(COMMISSION_KEY, String(bps));

  return { ok: true, bps };
}

/**
 * Parses the percentage as typed by an administrator ("7.5", "10", "0") into basis
 * points. Fractions of a percent are allowed down to 0.01%; anything else is
 * rejected with a message the form can show.
 */
export function parseCommissionPercent(input: string): CommissionParse {
  const trimmed = input.trim().replace(/%$/, "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) {
    return { ok: false, message: "Enter the commission as a percentage, for example 10 or 7.5." };
  }

  const bps = Math.round(Number.parseFloat(trimmed) * 100);
  if (bps > MAX_COMMISSION_BPS) {
    return { ok: false, message: `Commission cannot be more than ${MAX_COMMISSION_BPS / 100}%.` };
  }
  return { ok: true, bps };
}

/** "750" → "7.5%", "1000" → "10%", "0" → "0%". */
export function formatCommissionPercent(bps: number): string {
  const percent = bps / 100;
  const text = Number.isInteger(percent) ? String(percent) : percent.toFixed(2).replace(/0$/, "");
  return `${text}%`;
}
