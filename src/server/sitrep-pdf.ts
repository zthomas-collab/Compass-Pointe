import path from "node:path";
import PDFDocument from "pdfkit";
import { ITEM_CATEGORY_LABELS, whenText } from "@/lib/inventory";
import { BURN_WINDOW_HOURS, blankShareText, count, coverText, MIN_GROUP, rateText, unitsText } from "@/lib/metrics";
import type { SitrepSnapshot, SitrepUnits } from "@/lib/sitrep";

// Embedded because PDF's built-in fonts print names in Vietnamese, Polish or Cyrillic as wrong characters.
// shortcut: no Chinese, Japanese, Korean or emoji shapes (they print as boxes; the CSV has them), add a Noto font when a partner needs one.
const font = (file: string) => path.join(/* turbopackIgnore: true */ process.cwd(), "node_modules", "dejavu-fonts-ttf", "ttf", file);
const REGULAR = font("DejaVuSans.ttf");
const BOLD = font("DejaVuSans-Bold.ttf");
const INK = "#1b2733";
const MUTED = "#4a5866";
const LINE = "#b8c2cc";
const HEAD = "#eef2f5";

/** Joined letters (ff, fl) go missing when some readers copy or speak the text. fontkit takes an object to turn a feature off. */
const FEATURES = { liga: false } as unknown as PDFKit.Mixins.TextOptions["features"];
const PAD = 4;

type Column = { head: string; width: number | "*"; right?: boolean };
const label = (c: string) => ITEM_CATEGORY_LABELS[c as SitrepUnits["category"]];
const units = (totals: Omit<SitrepUnits, "onHand" | "expired">[]) => unitsText(totals.map((t) => ({ ...t, units: t.distributed })), label) || "Nothing";
/** Rows are never split between pages, so a long list of units continues in further rows. */
const UNITS_PER_ROW = 12;
const unitRows = (cells: string[], totals: Parameters<typeof units>[0]) => {
  const out = totals.filter((t) => t.distributed !== 0);
  return Array.from({ length: Math.max(1, Math.ceil(out.length / UNITS_PER_ROW)) }, (_, i) =>
    [...(i ? [`${cells[0]} (continued)`, ...cells.slice(1).map(() => "")] : cells), units(out.slice(i * UNITS_PER_ROW, (i + 1) * UNITS_PER_ROW))]);
};

/** A situation report as a tagged PDF: title, language, headings and tables with header cells, for screen readers. */
export async function sitrepPdf(s: SitrepSnapshot, meta: { brand: string; signerName: string; signerTitle: string }): Promise<Buffer> {
  const title = `Situation report: ${s.scope.name}`;
  const doc = new PDFDocument({
    size: "LETTER", margin: 54, pdfVersion: "1.7", tagged: true, lang: "en-US", displayTitle: true, font: REGULAR,
    info: { Title: title, Author: meta.brand, CreationDate: new Date(s.asOf) },
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const root = doc.struct("Document");
  doc.addStructure(root);

  const text = (tag: "H1" | "H2" | "P", value: string, size: number, opts: { bold?: boolean; muted?: boolean; gap?: number } = {}) => {
    root.add(doc.struct(tag, {}, () => {
      doc.font(opts.bold ? BOLD : REGULAR).fontSize(size).fillColor(opts.muted ? MUTED : INK).text(value, doc.page.margins.left, doc.y, { features: FEATURES });
    }));
    doc.y += opts.gap ?? 4;
  };
  const heading = (value: string) => {
    // Keep a heading with the first lines of what follows.
    if (doc.y > doc.page.height - doc.page.margins.bottom - 110) doc.addPage(); else doc.y += 12;
    text("H2", value, 13, { bold: true, gap: 5 });
  };
  // Not doc.table(): pdfkit 0.21 lays each cell out again at its exact text width, and rounding there drops words.
  const table = (columns: Column[], rows: string[][]) => {
    const { left, right, top, bottom } = doc.page.margins;
    const fixed = columns.reduce((n, c) => n + (c.width === "*" ? 0 : c.width), 0);
    const widths = columns.map((c) => (c.width === "*" ? doc.page.width - left - right - fixed : c.width));
    const element = doc.struct("Table");
    root.add(element);
    const options = (i: number) => ({ width: widths[i] - 2 * PAD, align: columns[i].right ? "right" as const : "left" as const, features: FEATURES });
    const heads = columns.map((c) => c.head);
    const heightOf = (cells: string[], head: boolean) => {
      doc.font(head ? BOLD : REGULAR).fontSize(9);
      return Math.max(...cells.map((v, i) => doc.heightOfString(v, options(i)))) + 2 * PAD;
    };
    const paint = (v: string, i: number, y: number, h: number, head: boolean) => {
      const x = left + widths.slice(0, i).reduce((n, w) => n + w, 0);
      if (head) doc.rect(x, y, widths[i], h).fill(HEAD);
      doc.moveTo(x, y + h).lineTo(x + widths[i], y + h).lineWidth(0.5).strokeColor(LINE).stroke();
      doc.font(head ? BOLD : REGULAR).fontSize(9).fillColor(INK).text(v, x + PAD, y + PAD, options(i));
    };
    const row = (cells: string[], head: boolean) => {
      const h = heightOf(cells, head);
      if (!head && doc.y + h > doc.page.height - bottom) {
        doc.addPage();
        // Repeated for the eye only; the tags carry the header once.
        const headHeight = heightOf(heads, true);
        doc.markContent("Artifact", { type: "Pagination" });
        heads.forEach((v, i) => paint(v, i, top, headHeight, true));
        doc.endMarkedContent();
        doc.y = top + headHeight;
      }
      const y = doc.y;
      const tr = doc.struct("TR");
      element.add(tr);
      cells.forEach((v, i) => {
        const scope = head ? "Column" : i === 0 ? "Row" : undefined;
        const cell = { scope } as PDFKit.Mixins.StructureElementOptions; // `scope` is not in the published types yet
        tr.add(doc.struct(scope ? "TH" : "TD", cell, () => paint(v, i, y, h, head)));
      });
      tr.end();
      doc.y = y + h;
    };
    row(heads, true);
    for (const r of rows) row(r, false);
    element.end();
    doc.y += 6;
  };

  text("P", meta.brand, 10, { muted: true });
  text("H1", title, 19, { bold: true });
  text("P", `As of ${whenText(s.asOf)} Eastern time. Prepared by ${meta.signerName}, ${meta.signerTitle}.`, 10, { muted: true });

  heading("Household visits");
  const blank = blankShareText(s.visits);
  text("P", `Household visits: ${count(s.visits.visits)}`, 11, { bold: true });
  text("P", s.visits.people === null
    ? `People reached: not shown, because fewer than ${MIN_GROUP} visits gave a household size.`
    : `People reached: ${count(s.visits.people)}. This adds up household sizes; one household can visit more than once.${blank ? ` ${blank}.` : ""}`, 10);

  heading("Supplies");
  if (!s.totals.length) text("P", "No supplies recorded.", 10);
  else table([{ head: "Category and unit", width: "*" }, ...["Received", "Handed out", "On hand", "Expired"].map((head) => ({ head, width: 80, right: true }))],
    s.totals.map((t) => [`${label(t.category)} (${t.unit})`, count(t.received), count(t.distributed), count(t.onHand), count(t.expired)]));

  heading(`Under ${BURN_WINDOW_HOURS} hours of cover`);
  const short = s.cover.filter((c) => c.hours !== null && c.hours < BURN_WINDOW_HOURS);
  if (!short.length) text("P", "Nothing is running short.", 10);
  else table([{ head: "Item", width: "*" }, { head: "Organization and site", width: 165 }, { head: "On hand", width: 75, right: true }, { head: "Per hour", width: 60, right: true }, { head: "Cover", width: 75, right: true }],
    short.map((c) => [c.item, `${c.org}, ${c.site}`, `${count(c.onHand)} ${c.unit}`, rateText(c.perHour), coverText(c.hours)]));

  heading("Partners");
  if (!s.partners.length) text("P", "No organization keeps stock yet.", 10);
  else table([{ head: "Organization", width: "*" }, { head: "Household visits", width: 65, right: true }, { head: "In good supply", width: 70, right: true }, { head: "Handed out", width: 200 }],
    s.partners.flatMap((p) => unitRows([p.name, count(p.visits), `${p.healthy} of ${p.items} items`], p.totals)));

  if (s.events.length) {
    heading("Disasters");
    table([{ head: "Disaster", width: "*" }, { head: "Household visits", width: 65, right: true }, { head: "Handed out", width: 260 }],
      s.events.flatMap((e) => unitRows([e.name, count(e.visits)], e.totals)));
  }

  heading("How these numbers are counted");
  for (const line of [
    "Received and handed out are sums of the stock ledger for each unit of measure. Different units are never added together.",
    "On hand leaves out expired stock. It also reflects counts and write-offs, so it is not always received minus handed out.",
    `Per hour is what was handed out in the last ${BURN_WINDOW_HOURS} hours, divided by ${BURN_WINDOW_HOURS}, for each item at each site. Cover is on hand divided by that.`,
    "Partners are the organizations that keep stock here. The CSV lists cover for every item and site, with less rounding.",
    "In good supply means above its low stock level, with no site under 48 hours of cover.",
    "Household visits leave out voided checkouts.",
    ...(s.scope.event === "all" ? [] : ["Received, handed out and visits cover only the activity named in the title. On hand and cover count all activity."]),
  ]) text("P", line, 9, { muted: true, gap: 3 });

  root.end();
  doc.end();
  return done;
}
