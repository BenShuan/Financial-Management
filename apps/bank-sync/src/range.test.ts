import { describe, expect, it } from "vitest";
import { MSG } from "./errors.js";
import { keepUntil, parseYmd, resolveRange, toYmd } from "./range.js";

const NOW = new Date(2024, 5, 1, 13, 0); // local 2024-06-01 13:00

describe("parseYmd", () => {
  it("parses real calendar dates to local midnight and rejects the rest", () => {
    const d = parseYmd("2024-02-29")!;
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([2024, 1, 29, 0]);
    expect(parseYmd("2023-02-29")).toBeNull();
    expect(parseYmd("2024-13-01")).toBeNull();
    expect(parseYmd("1.6.2024")).toBeNull();
  });
});

describe("resolveRange", () => {
  it("defaults to the suggested start up to today", () => {
    const r = resolveRange({}, NOW);
    expect(r.ok && r.range.from).toBeNull();
    expect(r.ok && toYmd(r.range.to)).toBe("2024-06-01");
  });

  it("accepts a range within the last year", () => {
    const r = resolveRange({ from: "2023-06-01", to: "2024-01-31" }, NOW);
    expect(r.ok).toBe(true);
    expect(r.ok && toYmd(r.range.from!)).toBe("2023-06-01");
  });

  it("rejects bad dates, reversed order, the future and more than a year back", () => {
    expect(resolveRange({ from: "2024-02-30" }, NOW)).toEqual({ ok: false, error: MSG.rangeInvalid });
    expect(resolveRange({ from: "2024-05-02", to: "2024-05-01" }, NOW)).toEqual({ ok: false, error: MSG.rangeOrder });
    expect(resolveRange({ to: "2024-06-02" }, NOW)).toEqual({ ok: false, error: MSG.rangeFuture });
    expect(resolveRange({ from: "2023-05-31" }, NOW)).toEqual({ ok: false, error: MSG.rangeTooOld });
  });
});

describe("keepUntil", () => {
  it("keeps rows up to the end of the last day and rows with unreadable dates", () => {
    const at = (y: number, m: number, d: number, h = 0) => new Date(y, m - 1, d, h).toISOString();
    const [acc] = keepUntil(
      [
        {
          accountNumber: "1",
          txns: [
            { date: at(2024, 5, 1), chargedAmount: 1 },
            { date: at(2024, 5, 1, 23), chargedAmount: 2 },
            { date: at(2024, 5, 2), chargedAmount: 3 },
            { date: "garbage", chargedAmount: 4 },
          ],
        },
      ],
      parseYmd("2024-05-01")!,
    );
    expect(acc?.txns.map((t) => t.chargedAmount)).toEqual([1, 2, 4]);
  });
});
