import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import type { ScraperAccount, ScraperTxn } from "./serialize.js";
import { toSignedMoney } from "./serialize.js";

/**
 * Local Excel export of each sync run: one workbook, a sheet for bank accounts and a sheet for
 * credit cards, in the column layout of the Israeli bank/card statements. Display only: amounts
 * are written as they were scraped (via integer agorot, never float formatting) and nothing here
 * feeds the ledger. Pending rows are left out, as the server skips them too.
 */

const TIME_ZONE = "Asia/Jerusalem";

export const BANK_SHEET = "חשבון בנק";
export const CARD_SHEET = "כרטיסי אשראי";
export const BANK_HEADERS = ["תאריך ערך", "זכות", "חובה", "תאור", "אסמכתא"] as const;
export const CARD_HEADERS = ["תאריך רכישה", "שם בית עסק", "סכום עסקה", "סכום לחיוב", "מספר שובר", "פרוט"] as const;

export interface BankExportRow {
  /** YYYY-MM-DD in Israel time. */
  valueDate: string;
  /** Unsigned decimal string, set when money came in. */
  credit: string | null;
  /** Unsigned decimal string, set when money went out. */
  debit: string | null;
  description: string;
  reference: string;
}

export interface CardExportRow {
  /** Card number as the provider returned it (usually the last 4 digits); shown as a row above the card's rows. */
  card: string;
  /** YYYY-MM-DD in Israel time. */
  purchaseDate: string;
  merchant: string;
  /** Decimal string in the original currency; a purchase is positive, a refund negative. */
  originalAmount: string | null;
  /** Decimal string charged in the card's currency; a purchase is positive, a refund negative. */
  chargedAmount: string;
  voucher: string;
  details: string;
}

export interface ExportRows {
  bank: BankExportRow[];
  card: CardExportRow[];
}

const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

/** ISO timestamp -> YYYY-MM-DD as the day falls in Israel (scrapers give Israeli midnight in UTC). */
export function israelDay(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return dayFormat.format(d);
}

function money(n: unknown): string | null {
  if (typeof n !== "number") return null;
  try {
    return toSignedMoney(n);
  } catch {
    return null;
  }
}

const unsigned = (s: string): string => (s.startsWith("-") ? s.slice(1) : s);
const negate = (s: string): string => (s.startsWith("-") ? s.slice(1) : /^0(\.0+)?$/.test(s) ? s : `-${s}`);
const text = (v: unknown): string => (v === undefined || v === null ? "" : String(v).trim());

function isPending(t: ScraperTxn): boolean {
  return t.status === "pending";
}

export function toBankRow(t: ScraperTxn): BankExportRow | null {
  if (isPending(t)) return null;
  const valueDate = israelDay(t.processedDate) ?? israelDay(t.date);
  const amount = money(t.chargedAmount);
  if (!valueDate || amount === null) return null;
  const isOut = amount.startsWith("-");
  return {
    valueDate,
    credit: isOut ? null : amount,
    debit: isOut ? unsigned(amount) : null,
    description: text(t.description),
    reference: text(t.identifier),
  };
}

export function toCardRow(t: ScraperTxn, card = ""): CardExportRow | null {
  if (isPending(t)) return null;
  const purchaseDate = israelDay(t.date);
  const charged = money(t.chargedAmount);
  if (!purchaseDate || charged === null) return null;
  const original = money(t.originalAmount);
  const details: string[] = [];
  const inst = t.installments;
  if (inst && inst.total > 1) details.push(`תשלום ${inst.number} מתוך ${inst.total}`);
  const currency = text(t.originalCurrency);
  if (currency && !["ILS", "₪", "NIS"].includes(currency.toUpperCase())) details.push(`מטבע מקור: ${currency}`);
  const memo = text(t.memo);
  if (memo) details.push(memo);
  return {
    card,
    purchaseDate,
    merchant: text(t.description),
    // Scrapers report a purchase as a negative amount; statements show it as a positive charge.
    originalAmount: original === null ? null : negate(original),
    chargedAmount: negate(charged),
    voucher: text(t.identifier),
    details: details.join(" · "),
  };
}

/** Adds one provider's accounts to the export; `kind` picks the sheet. */
export function collectRows(rows: ExportRows, kind: "bank" | "card", accounts: ScraperAccount[]): void {
  for (const a of accounts) {
    for (const t of a.txns ?? []) {
      if (kind === "bank") {
        const r = toBankRow(t);
        if (r) rows.bank.push(r);
      } else {
        const r = toCardRow(t, String(a.accountNumber).trim());
        if (r) rows.card.push(r);
      }
    }
  }
}

// ---------------------------------------------------------------- xlsx writer (no dependency)

type Cell = { kind: "text"; value: string } | { kind: "label"; value: string } | { kind: "money"; value: string } | { kind: "date"; value: string } | null;

const STYLE = { header: 1, date: 2, money: 3 } as const;

function xml(s: string): string {
  return s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** YYYY-MM-DD -> Excel serial day number (1900 date system). */
function excelSerial(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y!, m! - 1, d!) / 86_400_000 + 25_569;
}

function cellXml(ref: string, cell: Cell): string {
  if (!cell) return "";
  if (cell.kind === "date") return `<c r="${ref}" s="${STYLE.date}"><v>${excelSerial(cell.value)}</v></c>`;
  if (cell.kind === "label") return `<c r="${ref}" t="inlineStr" s="${STYLE.header}"><is><t xml:space="preserve">${xml(cell.value)}</t></is></c>`;
  if (cell.kind === "money") return `<c r="${ref}" s="${STYLE.money}"><v>${cell.value}</v></c>`;
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(cell.value)}</t></is></c>`;
}

function sheetXml(headers: readonly string[], widths: readonly number[], rows: Cell[][]): string {
  const col = (i: number) => String.fromCharCode(65 + i);
  const head = `<row r="1">${headers
    .map((h, i) => `<c r="${col(i)}1" t="inlineStr" s="${STYLE.header}"><is><t>${xml(h)}</t></is></c>`)
    .join("")}</row>`;
  const body = rows
    .map((cells, r) => `<row r="${r + 2}">${cells.map((c, i) => cellXml(`${col(i)}${r + 2}`, c)).join("")}</row>`)
    .join("");
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetViews><sheetView rightToLeft="1" workbookViewId="0">` +
    `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<cols>${cols}</cols><sheetData>${head}${body}</sheetData></worksheet>`
  );
}

const byDate = <T>(key: (r: T) => string) => (a: T, b: T) => key(a).localeCompare(key(b));

function bankCells(rows: BankExportRow[]): Cell[][] {
  return [...rows].sort(byDate((r) => r.valueDate)).map((r) => [
    { kind: "date", value: r.valueDate },
    r.credit === null ? null : { kind: "money", value: r.credit },
    r.debit === null ? null : { kind: "money", value: r.debit },
    { kind: "text", value: r.description },
    r.reference ? { kind: "text", value: r.reference } : null,
  ]);
}

/** Rows grouped per card (first-seen order), each group under a bold "כרטיס <number>" row. */
function cardCells(rows: CardExportRow[]): Cell[][] {
  const groups = new Map<string, CardExportRow[]>();
  for (const r of rows) {
    const g = groups.get(r.card);
    if (g) g.push(r);
    else groups.set(r.card, [r]);
  }
  return [...groups].flatMap(([card, group]) => [
    [{ kind: "label", value: card ? `כרטיס ${card}` : "כרטיס" }] as Cell[],
    ...group.sort(byDate((r) => r.purchaseDate)).map((r): Cell[] => [
      { kind: "date", value: r.purchaseDate },
      { kind: "text", value: r.merchant },
      r.originalAmount === null ? null : { kind: "money", value: r.originalAmount },
      { kind: "money", value: r.chargedAmount },
      r.voucher ? { kind: "text", value: r.voucher } : null,
      r.details ? { kind: "text", value: r.details } : null,
    ]),
  ]);
}

const CONTENT_TYPES =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
  `<Default Extension="xml" ContentType="application/xml"/>` +
  `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
  `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
  `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
  `<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
  `</Types>`;

const ROOT_RELS =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
  `</Relationships>`;

const WORKBOOK =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
  `<bookViews><workbookView/></bookViews><sheets>` +
  `<sheet name="${BANK_SHEET}" sheetId="1" r:id="rId1"/>` +
  `<sheet name="${CARD_SHEET}" sheetId="2" r:id="rId2"/>` +
  `</sheets></workbook>`;

const WORKBOOK_RELS =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>` +
  `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
  `</Relationships>`;

const STYLES =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  `<numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts>` +
  `<fonts count="2"><font><sz val="11"/><name val="Arial"/></font><font><b/><sz val="11"/><name val="Arial"/></font></fonts>` +
  `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
  `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="4">` +
  `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
  `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
  `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

/** Minimal ZIP (deflate, no data descriptors, no ZIP64): enough for a small workbook. */
export function zip(files: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, "utf8");
    const packed = deflateRawSync(f.data);
    const crc = crc32(f.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date: 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, packed);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4); // version made by
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(0, 12);
    dir.writeUInt16LE(0x21, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(packed.length, 20);
    dir.writeUInt32LE(f.data.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);
    offset += local.length + name.length + packed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuf, end]);
}

export function buildWorkbook(rows: ExportRows): Buffer {
  const file = (name: string, content: string) => ({ name, data: Buffer.from(content, "utf8") });
  return zip([
    file("[Content_Types].xml", CONTENT_TYPES),
    file("_rels/.rels", ROOT_RELS),
    file("xl/workbook.xml", WORKBOOK),
    file("xl/_rels/workbook.xml.rels", WORKBOOK_RELS),
    file("xl/styles.xml", STYLES),
    file("xl/worksheets/sheet1.xml", sheetXml(BANK_HEADERS, [13, 13, 13, 40, 16], bankCells(rows.bank))),
    file("xl/worksheets/sheet2.xml", sheetXml(CARD_HEADERS, [13, 32, 13, 13, 16, 36], cardCells(rows.card))),
  ]);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** bank-sync-YYYY-MM-DD_HHmm.xlsx in local time. */
export function exportFileName(now: Date): string {
  return `bank-sync-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}.xlsx`;
}

/** Port so tests can run without touching the user's folders. Returns the written file path. */
export type WriteExportFn = (rows: ExportRows, now: Date) => Promise<string>;

export function createExportWriter(dir: string): WriteExportFn {
  return async (rows, now) => {
    await mkdir(dir, { recursive: true });
    const path = join(dir, exportFileName(now));
    const tmp = `${path}.tmp`;
    await writeFile(tmp, buildWorkbook(rows));
    await rename(tmp, path);
    return path;
  };
}
