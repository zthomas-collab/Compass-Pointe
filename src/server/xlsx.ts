import path from "node:path";
import { inflateRawSync } from "node:zlib";
import type { SheetRow } from "@/lib/csv";
import { AppError } from "./errors";

/**
 * Reads the first visible sheet of an Excel workbook (.xlsx) as text, the way parseCsv reads a CSV.
 *
 * Dates come out as YYYY-MM-DD; a cell formatted without its day or year comes out incomplete, so the import flags it
 * instead of guessing. Formulas give the value Excel last saved. Only what a stock list needs is read, with hard limits,
 * because the file comes from outside.
 */

const MAX_PART_BYTES = 30 * 1024 * 1024;
const MAX_COLUMNS = 100;
/** Far above what an import accepts, so its own message about too many rows is the one people see. */
const MAX_ROWS = 20_000;
/** The last row Excel has. */
const MAX_SHEET_ROW = 1_048_576;
/** Longer than any field an import takes, so a cut value is still flagged as too long. */
const MAX_CELL = 500;

const unreadable = (message: string) => new AppError("VALIDATION", message, { file: ["Can't be read"] });
const DAMAGED = "This Excel file is damaged or isn't a workbook. Open it in Excel, save it again, then upload it.";

export const isZip = (b: Buffer) => b.length > 3 && b.readUInt32LE(0) === 0x04034b50;
/** The container of old .xls files and of password-protected workbooks. */
export const isOldOffice = (b: Buffer) => b.length > 7 && b.readUInt32BE(0) === 0xd0cf11e0;

export function readXlsx(bytes: Buffer): SheetRow[] {
  try {
    return readWorkbook(unzip(bytes));
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw unreadable(DAMAGED);
  }
}

// --- Zip -------------------------------------------------------------------

type Part = (name: string) => string | null;

function unzip(b: Buffer): Part {
  let end = b.length - 22;
  while (end >= 0 && b.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw unreadable(DAMAGED);
  const entries = new Map<string, { at: number; size: number; deflated: boolean }>();
  let at = b.readUInt32LE(end + 16);
  for (let n = b.readUInt16LE(end + 10); n > 0; n--) {
    if (b.readUInt32LE(at) !== 0x02014b50) throw unreadable(DAMAGED);
    const [flags, method] = [b.readUInt16LE(at + 8), b.readUInt16LE(at + 10)];
    if (flags & 1) throw unreadable("This file has a password. Save a copy without one, then upload it.");
    const nameEnd = at + 46 + b.readUInt16LE(at + 28);
    entries.set(b.toString("utf8", at + 46, nameEnd).toLowerCase(), { at: b.readUInt32LE(at + 42), size: b.readUInt32LE(at + 20), deflated: method === 8 });
    at = nameEnd + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
  }
  return (name) => {
    const e = entries.get(name.toLowerCase());
    if (!e) return null;
    const start = e.at + 30 + b.readUInt16LE(e.at + 26) + b.readUInt16LE(e.at + 28);
    const data = b.subarray(start, start + e.size);
    return (e.deflated ? inflateRawSync(data, { maxOutputLength: MAX_PART_BYTES }) : data).toString("utf8");
  };
}

// --- XML -------------------------------------------------------------------

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const unescape = (s: string) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{2,4}));/gi, (all, hex, dec, name) => {
  if (name) return ENTITIES[name] ?? all;
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return code <= 0x10ffff ? String.fromCodePoint(code) : all;
});

/** Walks tags and text in one pass. Names come without their namespace prefix; `attr` reads an attribute of the open tag. */
function walk(xml: string, on: { open?: (name: string, attr: (name: string) => string | undefined) => void; close?: (name: string) => void; text?: (text: string) => void }): void {
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) return;
    if (lt > i) on.text?.(unescape(xml.slice(i, lt)));
    const until = (close: string) => {
      const to = xml.indexOf(close, lt);
      i = to < 0 ? xml.length : to + close.length;
      return to < 0 ? xml.length : to;
    };
    if (xml.startsWith("<!--", lt)) { until("-->"); continue; }
    if (xml.startsWith("<![CDATA[", lt)) { on.text?.(xml.slice(lt + 9, until("]]>"))); continue; }
    let to = lt + 1;
    for (let quote = ""; to < xml.length; to++) {
      const c = xml[to];
      if (quote) { if (c === quote) quote = ""; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
    }
    i = to + 1;
    const tag = xml.slice(lt + 1, to);
    const name = /^\/?(?:[\w.-]+:)?([\w.-]+)/.exec(tag)?.[1];
    if (!name) continue;
    if (tag[0] === "/") { on.close?.(name); continue; }
    on.open?.(name, (a) => {
      const m = new RegExp(`\\s(?:[\\w.-]+:)?${a}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
      return m ? unescape(m[1] ?? m[2]) : undefined;
    });
    if (tag.endsWith("/")) on.close?.(name);
  }
}

// --- Workbook --------------------------------------------------------------

type Rel = { id: string; type: string; target: string };

function readRels(part: Part, of: string): Rel[] {
  const dir = path.posix.dirname(of);
  const rels: Rel[] = [];
  walk(part(path.posix.join(dir, "_rels", `${path.posix.basename(of)}.rels`)) ?? "", {
    open(name, attr) {
      if (name !== "Relationship") return;
      const target = attr("Target") ?? "";
      rels.push({ id: attr("Id") ?? "", type: (attr("Type") ?? "").split("/").at(-1)!, target: target.startsWith("/") ? target.slice(1) : path.posix.join(dir, target) });
    },
  });
  return rels;
}

function readWorkbook(part: Part): SheetRow[] {
  const main = readRels(part, "").find((r) => r.type === "officeDocument")?.target ?? "xl/workbook.xml";
  const workbook = part(main);
  if (!workbook) throw unreadable(DAMAGED);
  let sheetId: string | undefined;
  let from1904 = false;
  walk(workbook, {
    open(name, attr) {
      if (name === "workbookPr") from1904 = ["1", "true"].includes(attr("date1904") ?? "");
      if (name === "sheet" && !sheetId && !["hidden", "veryHidden"].includes(attr("state") ?? "")) sheetId = attr("id");
    },
  });
  const rels = readRels(part, main);
  const sheet = part(rels.find((r) => r.id === sheetId && r.type === "worksheet")?.target ?? "");
  if (!sheet) throw unreadable("The first sheet in this file has no table. Move your stock list to the first sheet, then upload it again.");
  const partOf = (type: string) => part(rels.find((r) => r.type === type)?.target ?? "") ?? "";
  return readSheet(sheet, readStrings(partOf("sharedStrings")), readFormats(partOf("styles")), from1904);
}

/** Excel writes control characters as _x000D_. */
const cellText = (s: string) => s.slice(0, MAX_CELL).replace(/_x([0-9A-F]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

function readStrings(xml: string): string[] {
  const strings: string[] = [];
  let text = "";
  let inText = false;
  let phonetic = false; // pronunciation hints, not part of the value
  walk(xml, {
    open(name) { if (name === "si") text = ""; else if (name === "rPh") phonetic = true; else if (name === "t") inText = !phonetic; },
    text(t) { if (inText) text += t; },
    close(name) { if (name === "t") inText = false; else if (name === "rPh") phonetic = false; else if (name === "si") strings.push(cellText(text)); },
  });
  return strings;
}

type Format = { kind: "plain" } | { kind: "date"; day: boolean; year: boolean } | { kind: "digits"; width: number };
const BUILT_IN: Record<string, string> = { 14: "m/d/yyyy", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 22: "m/d/yyyy h:mm" };

function readFormat(code: string): Format {
  // Quoted text, escaped characters, colors and spacing are decoration; what follows ";" is for negative numbers.
  const c = code.replace(/"[^"]*"|\\.|\[[^\]]*\]|[_*]./g, "").split(";")[0].toLowerCase();
  if (/^0{2,}$/.test(c)) return { kind: "digits", width: c.length };
  if (/[dy]/.test(c) || (/m/.test(c) && !/[hs]/.test(c))) return { kind: "date", day: c.includes("d"), year: c.includes("y") };
  return { kind: "plain" };
}

/** The number format of each cell style. */
function readFormats(xml: string): Format[] {
  const codes: Record<string, string> = { ...BUILT_IN };
  const formats: Format[] = [];
  let inCells = false;
  walk(xml, {
    open(name, attr) {
      if (name === "numFmt") codes[attr("numFmtId") ?? ""] = attr("formatCode") ?? "";
      else if (name === "cellXfs") inCells = true;
      else if (name === "xf" && inCells) formats.push(readFormat(codes[attr("numFmtId") ?? ""] ?? ""));
    },
    close(name) { if (name === "cellXfs") inCells = false; },
  });
  return formats;
}

function numberText(raw: string, format: Format, from1904: boolean): string {
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) return raw;
  if (format.kind === "date" && n >= 1 && n < 2_958_466) {
    // Excel counts from 1900 and believes that February had 29 days; older Mac files count from 1904.
    const days = Math.floor(n) + (from1904 ? 1462 : n < 60 ? 1 : 0);
    const [y, m, d] = new Date(Date.UTC(1899, 11, 30) + days * 86_400_000).toISOString().slice(0, 10).split("-");
    return [format.year && y, m, format.day && d].filter(Boolean).join("-");
  }
  // Excel keeps 15 digits, so a longer number has already lost its end: leave it in a form the import flags.
  if (Math.abs(n) >= 1e15) return n.toExponential();
  const text = String(Number(n.toPrecision(15)));
  return format.kind === "digits" && /^\d+$/.test(text) ? text.padStart(format.width, "0") : text;
}

function columnOf(ref: string | undefined): number | null {
  const letters = /^[A-Z]{1,3}/i.exec(ref ?? "")?.[0].toUpperCase();
  return letters ? [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 : null;
}

function readSheet(xml: string, strings: string[], formats: Format[], from1904: boolean): SheetRow[] {
  const rows: SheetRow[] = [];
  let row: string[] = [];
  let at = 0;
  let column = -1;
  let type = "n";
  let format: Format = { kind: "plain" };
  let value = "";
  let reading = false;
  let phonetic = false;
  walk(xml, {
    open(name, attr) {
      if (name === "row") {
        row = [];
        column = -1;
        // The row's own number, because Excel leaves blank rows out. Never backwards, so each number is used once.
        at = Math.max(at + 1, Math.min(Number(attr("r")) || 0, MAX_SHEET_ROW));
      }
      else if (name === "c") {
        column = columnOf(attr("r")) ?? column + 1;
        type = attr("t") ?? "n";
        format = formats[Number(attr("s") ?? 0)] ?? { kind: "plain" };
        value = "";
      } else if (name === "rPh") phonetic = true;
      else if (name === "v" || name === "t") reading = !phonetic;
    },
    text(t) { if (reading) value += t; },
    close(name) {
      if (name === "v" || name === "t") reading = false;
      else if (name === "rPh") phonetic = false;
      else if (name === "c" && column < MAX_COLUMNS && value !== "") {
        row[column] = type === "s" ? strings[Number(value)] ?? ""
          : type === "b" ? (value === "1" ? "TRUE" : "FALSE")
          : type === "d" ? value.slice(0, 10)
          : type === "n" ? numberText(value, format, from1904)
          : cellText(value); // inline text, a formula's text, or an error such as #N/A
      } else if (name === "row" && rows.length < MAX_ROWS && row.some((c) => c?.trim())) rows.push({ row: at, cells: Array.from(row, (c) => c ?? "") });
    },
  });
  return rows;
}
