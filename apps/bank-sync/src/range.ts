import { MSG } from "./errors.js";
import type { ScraperAccount } from "./serialize.js";

/**
 * The sync's date range, chosen on the local page as calendar dates (YYYY-MM-DD, local time of
 * this machine). Dates become local midnights, as the scraper library treats `startDate`.
 * The library always scrapes up to today, so the end date is applied by dropping later rows.
 */

/** Banks and card companies serve about one year back. */
export const MAX_YEARS_BACK = 1;

export interface SyncRange {
  /** Local midnight of the first day; null = per-provider default (from the cursor). */
  from: Date | null;
  /** Local midnight of the last day (inclusive). */
  to: Date;
}

export function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function addLocalDays(d: Date, days: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
}

/** YYYY-MM-DD of the local calendar day. */
export function toYmd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** YYYY-MM-DD -> local midnight, or null when not a real calendar date. */
export function parseYmd(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return toYmd(d) === s ? d : null;
}

/** Earliest day a range may start: today minus one year. */
export function earliestFrom(now: Date): Date {
  const today = startOfLocalDay(now);
  return new Date(today.getFullYear() - MAX_YEARS_BACK, today.getMonth(), today.getDate());
}

export type RangeResult = { ok: true; range: SyncRange } | { ok: false; error: string };

/** Validates the page's range. Omitted `to` = today; omitted `from` = per-provider default. */
export function resolveRange(input: { from?: string; to?: string }, now: Date): RangeResult {
  const today = startOfLocalDay(now);
  const to = input.to === undefined ? today : parseYmd(input.to);
  const from = input.from === undefined ? null : parseYmd(input.from);
  if (!to || (input.from !== undefined && !from)) return { ok: false, error: MSG.rangeInvalid };
  if (to > today) return { ok: false, error: MSG.rangeFuture };
  if (from && from > to) return { ok: false, error: MSG.rangeOrder };
  if (from && from < earliestFrom(now)) return { ok: false, error: MSG.rangeTooOld };
  return { ok: true, range: { from, to } };
}

/** Drops rows dated after the last day of the range. Rows with an unreadable date are kept (the upload drops them). */
export function keepUntil(accounts: ScraperAccount[], to: Date): ScraperAccount[] {
  const endExclusive = addLocalDays(to, 1).getTime();
  return accounts.map((a) => ({
    ...a,
    txns: (a.txns ?? []).filter((t) => {
      const ms = new Date(t.date).getTime();
      return Number.isNaN(ms) || ms < endExclusive;
    }),
  }));
}
