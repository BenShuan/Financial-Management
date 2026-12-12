import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  BANK_SHEET,
  CARD_SHEET,
  buildWorkbook,
  collectRows,
  createExportWriter,
  exportFileName,
  israelDay,
  toBankRow,
  toCardRow,
  type ExportRows,
} from "./export.js";

/** Reads back the entries of a zip written by `zip()` (deflate, sizes in the local headers). */
function unzip(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let o = 0;
  while (buf.readUInt32LE(o) === 0x04034b50) {
    const size = buf.readUInt32LE(o + 18);
    const nameLen = buf.readUInt16LE(o + 26);
    const extra = buf.readUInt16LE(o + 28);
    const name = buf.subarray(o + 30, o + 30 + nameLen).toString("utf8");
    const start = o + 30 + nameLen + extra;
    out.set(name, inflateRawSync(buf.subarray(start, start + size)).toString("utf8"));
    o = start + size;
  }
  return out;
}

describe("israelDay", () => {
  it("turns Israeli midnight in UTC into the Israeli calendar day", () => {
    expect(israelDay("2024-05-01T21:00:00.000Z")).toBe("2024-05-02");
    expect(israelDay("not a date")).toBeNull();
    expect(israelDay(undefined)).toBeNull();
  });
});

describe("toBankRow", () => {
  it("puts income in זכות and expenses in חובה, using the value date", () => {
    expect(
      toBankRow({ date: "2024-05-01T21:00:00.000Z", processedDate: "2024-05-03T21:00:00.000Z", chargedAmount: -45.9, description: " קפה ", identifier: 7 }),
    ).toEqual({ valueDate: "2024-05-04", credit: null, debit: "45.90", description: "קפה", reference: "7" });
    expect(toBankRow({ date: "2024-05-01T21:00:00.000Z", chargedAmount: 1200, description: "משכורת" })).toEqual({
      valueDate: "2024-05-02",
      credit: "1200.00",
      debit: null,
      description: "משכורת",
      reference: "",
    });
  });

  it("skips pending and unusable rows", () => {
    expect(toBankRow({ date: "2024-05-01T21:00:00.000Z", chargedAmount: -1, status: "pending" })).toBeNull();
    expect(toBankRow({ date: "bad", chargedAmount: -1 })).toBeNull();
    expect(toBankRow({ date: "2024-05-01T21:00:00.000Z", chargedAmount: Number.NaN })).toBeNull();
  });
});

describe("toCardRow", () => {
  it("shows purchases as positive charges with installments and foreign currency in פרוט", () => {
    expect(
      toCardRow({
        date: "2024-05-01T21:00:00.000Z",
        chargedAmount: -100,
        originalAmount: -27.5,
        originalCurrency: "USD",
        description: "AMAZON",
        identifier: "123",
        installments: { number: 2, total: 6 },
        memo: "הוראת קבע",
      }),
    ).toEqual({
      card: "",
      purchaseDate: "2024-05-02",
      merchant: "AMAZON",
      originalAmount: "27.50",
      chargedAmount: "100.00",
      voucher: "123",
      details: "תשלום 2 מתוך 6 · מטבע מקור: USD · הוראת קבע",
    });
  });

  it("shows a refund as negative and leaves ILS out of פרוט", () => {
    const r = toCardRow({ date: "2024-05-01T21:00:00.000Z", chargedAmount: 50, originalAmount: 50, originalCurrency: "ILS", description: "זיכוי" });
    expect(r).toMatchObject({ chargedAmount: "-50.00", originalAmount: "-50.00", details: "" });
  });
});

describe("collectRows", () => {
  it("sends bank providers to the bank sheet and cards to the card sheet", () => {
    const rows: ExportRows = { bank: [], card: [] };
    const accounts = [{ accountNumber: "1", txns: [{ date: "2024-05-01T21:00:00.000Z", chargedAmount: -1 }] }];
    collectRows(rows, "bank", accounts);
    collectRows(rows, "card", accounts);
    collectRows(rows, "card", accounts);
    expect(rows.bank).toHaveLength(1);
    expect(rows.card).toHaveLength(2);
    expect(rows.card[0]?.card).toBe("1");
  });
});

describe("buildWorkbook", () => {
  const rows: ExportRows = {
    bank: [
      { valueDate: "2024-05-03", credit: null, debit: "45.90", description: "קפה & <מאפה>", reference: "7" },
      { valueDate: "2024-05-01", credit: "1200.00", debit: null, description: "משכורת", reference: "" },
    ],
    card: [
      { card: "1234", purchaseDate: "2024-05-04", merchant: "רמי לוי", originalAmount: null, chargedAmount: "10.00", voucher: "", details: "" },
      { card: "9876", purchaseDate: "2024-05-01", merchant: "פז", originalAmount: null, chargedAmount: "200.00", voucher: "", details: "" },
      { card: "1234", purchaseDate: "2024-05-02", merchant: "שופרסל", originalAmount: null, chargedAmount: "99.90", voucher: "55", details: "" },
    ],
  };

  it("writes a workbook with an RTL bank sheet and card sheet", () => {
    const files = unzip(buildWorkbook(rows));
    expect([...files.keys()]).toContain("[Content_Types].xml");
    const workbook = files.get("xl/workbook.xml")!;
    expect(workbook).toContain(`name="${BANK_SHEET}"`);
    expect(workbook).toContain(`name="${CARD_SHEET}"`);

    const bank = files.get("xl/worksheets/sheet1.xml")!;
    expect(bank).toContain('rightToLeft="1"');
    for (const h of ["תאריך ערך", "זכות", "חובה", "תאור", "אסמכתא"]) expect(bank).toContain(`<t>${h}</t>`);
    expect(bank).toContain("קפה &amp; &lt;מאפה&gt;");
    // Sorted by date: the 2024-05-01 salary (Excel day 45413) is row 2, in column B (זכות).
    expect(bank).toContain('<c r="A2" s="2"><v>45413</v></c><c r="B2" s="3"><v>1200.00</v></c>');
    expect(bank).toContain('<c r="C3" s="3"><v>45.90</v></c>');

    const card = files.get("xl/worksheets/sheet2.xml")!;
    for (const h of ["תאריך רכישה", "שם בית עסק", "סכום עסקה", "סכום לחיוב", "מספר שובר", "פרוט"]) expect(card).toContain(`<t>${h}</t>`);
    // Each card gets its own label row (column A only, no merge) above its rows, sorted by date.
    expect(card).not.toContain("mergeCell");
    expect(card).toContain('<row r="2"><c r="A2" t="inlineStr" s="1"><is><t xml:space="preserve">כרטיס 1234</t></is></c></row>');
    expect(card).toContain('<c r="D3" s="3"><v>99.90</v></c>');
    expect(card).toContain('<c r="D4" s="3"><v>10.00</v></c>');
    expect(card).toContain('<row r="5"><c r="A5" t="inlineStr" s="1"><is><t xml:space="preserve">כרטיס 9876</t></is></c></row>');
    expect(card).toContain('<c r="D6" s="3"><v>200.00</v></c>');
  });

  it("is written to the export folder under a timestamped name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fm-export-"));
    try {
      const now = new Date(2024, 5, 1, 9, 5);
      const path = await createExportWriter(join(dir, "out"))(rows, now);
      expect(path).toBe(join(dir, "out", exportFileName(now)));
      expect(exportFileName(now)).toBe("bank-sync-2024-06-01_0905.xlsx");
      expect(unzip(await readFile(path)).size).toBe(7);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
