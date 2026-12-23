/** One row and its place in the sheet, counted from 1 with blank rows included. */
export type SheetRow = { row: number; cells: string[] };

/** RFC 4180 CSV: quoted fields, doubled quotes, line breaks inside quotes, CRLF, a byte-order mark. Blank lines are dropped. */
export function parseCsv(input: string): SheetRow[] {
  const text = input.replace(/^\uFEFF/, "");
  const firstLine = text.slice(0, text.search(/[\r\n]|$/));
  // Spreadsheets in some regions save with semicolons or tabs.
  const sep = [",", ";", "\t"].reduce((best, c) => (firstLine.split(c).length > firstLine.split(best).length ? c : best), ",");
  const rows: SheetRow[] = [];
  let at = 0;
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    at++;
    if (row.some((c) => c.trim() !== "")) rows.push({ row: at, cells: row });
    row = [];
    cell = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; endRow(); }
    else cell += ch;
  }
  if (quoted) throw new Error("A quoted value is never closed");
  endRow();
  return rows;
}

/**
 * CSV for a spreadsheet: byte-order mark, CRLF, every text cell quoted. Text a spreadsheet would run as a formula gets a
 * leading apostrophe. Numbers are ours, never typed by a user, so a negative one stays a number.
 */
export function toCsv(rows: (string | number)[][]): string {
  const cell = (v: string | number) => {
    if (typeof v === "number") return String(v);
    return `"${(/^\s*[=+\-@]|^[\t\r\n]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;
  };
  return `\uFEFF${rows.map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;
}
