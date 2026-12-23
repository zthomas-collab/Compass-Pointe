import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { parseCsv, type SheetRow } from "@/lib/csv";
import {
  barcodeKey, IMPORT_FIELDS, MAX_IMPORT_ROWS, MAX_UNITS, readCategory, type ImportField, type ImportFlag,
} from "@/lib/inventory";
import type { Driver, Tx } from "../db";
import { runIn } from "../db/context";
import { AppError, fromDbError } from "../errors";
import { isOldOffice, isZip, readXlsx } from "../xlsx";
import { parseOrThrow } from "./identity";
import { assertInventory, assertOpenEvent, assertSite, findOrCreateLot, insertItem, isDay, postLedger, readInventory, TODAY } from "./inventory";
import { writeAudit } from "./shared";

/**
 * Importing stock from a CSV or Excel file (migration 0026): stage the file, match its columns, review what needs a person, commit.
 * Nothing changes stock until the commit, which adds every row or none, once. Inventory managers only.
 */

export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const uuid = z.string().uuid();
type Data = Record<ImportField, string>;
type Decision = "NEW_ITEM" | "ADD_TO_ITEM" | "SKIP";
type Known = { id: string; name: string; sku: string | null; unit: string; archived: boolean };
type Context = { today: string; byId: Map<string, Known>; bySku: Map<string, Known>; byName: Map<string, Known>; byBarcode: Map<string, Known & { perScan: number }> };
/** Warnings a person may accept; every other flag must be fixed or the row skipped. */
const ACCEPTABLE: ImportFlag[] = ["EXPIRED", "DUPLICATE_LINE", "SIMILAR_NAME"];

const HEADERS: Record<ImportField, string[]> = {
  name: ["name", "item", "itemname", "product", "productname", "description", "itemdescription"],
  quantity: ["quantity", "qty", "quantityonhand", "onhand", "count", "amount", "units"],
  unit: ["unit", "uom", "unitofmeasure", "unittype", "measure"],
  category: ["category", "type", "itemcategory"],
  sku: ["sku", "itemnumber", "itemno", "partnumber", "itemid", "productcode"],
  barcode: ["barcode", "upc", "ean", "gtin", "skubarcode"],
  expirationDate: ["expirationdate", "expiration", "expires", "expiry", "expirydate", "expdate", "bestby", "useby"],
  lotNumber: ["lotnumber", "lot", "lotno", "batch", "batchnumber"],
  donorSource: ["donorsource", "donor", "source", "donatedby", "vendor", "supplier"],
  lowStockThreshold: ["lowstockthreshold", "lowstock", "reorderpoint", "reorderlevel", "minimum", "min"],
};

function guessColumns(headers: string[]): Partial<Record<ImportField, number>> {
  const norm = headers.map((h) => h.toLowerCase().replace(/[^a-z]/g, ""));
  const out: Partial<Record<ImportField, number>> = {};
  const used = new Set<number>();
  for (const f of IMPORT_FIELDS) {
    const i = HEADERS[f].map((h) => norm.findIndex((n, at) => n === h && !used.has(at))).find((at) => at >= 0);
    if (i !== undefined) { out[f] = i; used.add(i); }
  }
  return out;
}

const wholeNumber = (v: string): number | null => (/^\d{1,3}(,\d{3})+$|^\d+$/.test(v) ? Number(v.replaceAll(",", "")) : null);

/** YYYY-MM-DD or the American M/D/YYYY that spreadsheets write. Anything else is null, never a guess. */
export function readDay(v: string): string | null {
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(v);
  const day = us ? `${us[3].length === 2 ? "20" : ""}${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}` : v;
  return isDay(day) ? day : null;
}

type Checked = { flags: ImportFlag[]; decision: Decision | null; itemId: string | null };
type Choice = { decision: "NEW_ITEM" } | { decision: "ADD_TO_ITEM"; itemId: string };

/** Judges one row. `choice` is what a person decided after looking at it; without one, warnings are raised too. */
function check(d: Data, ctx: Context, choice: Choice | null): Checked {
  const flags: ImportFlag[] = [];
  const byBarcode = d.barcode ? ctx.byBarcode.get(barcodeKey(d.barcode)) : undefined;
  const bySku = d.sku ? ctx.bySku.get(d.sku.toLowerCase()) : undefined;
  const byCode = byBarcode ?? bySku;
  const chosen = choice?.decision === "ADD_TO_ITEM" ? ctx.byId.get(choice.itemId) : undefined;
  if ((byBarcode && bySku && byBarcode.id !== bySku.id) || (byCode && chosen && byCode.id !== chosen.id)) flags.push("CODE_CONFLICT");
  const item = byCode ?? chosen;
  if (!item && !d.name) flags.push("MISSING_NAME");
  if (!item && !d.unit) flags.push("MISSING_UNIT");
  const quantity = wholeNumber(d.quantity);
  if (quantity === null || quantity < 1 || quantity > MAX_UNITS) flags.push("BAD_QUANTITY");
  if (d.expirationDate && !readDay(d.expirationDate)) flags.push("BAD_DATE");
  if (!readCategory(d.category)) flags.push("BAD_CATEGORY");
  if (/^\d(\.\d+)?E\+?\d+$/i.test(d.barcode)) flags.push("BAD_BARCODE");
  const threshold = d.lowStockThreshold ? wholeNumber(d.lowStockThreshold) : 0;
  if (threshold === null || threshold > MAX_UNITS) flags.push("BAD_THRESHOLD");
  if (d.name.length > 200 || d.unit.length > 40 || d.sku.length > 64 || d.barcode.length > 128 || d.lotNumber.length > 80 || d.donorSource.length > 200) flags.push("TOO_LONG");
  // A blank unit means the item's own, except behind a case barcode, where the number could mean cases.
  if (item && (d.unit ? d.unit.toLowerCase() !== item.unit.toLowerCase() : (byBarcode?.perScan ?? 1) > 1)) flags.push("UNIT_MISMATCH");
  if (item?.archived) flags.push("ARCHIVED_ITEM");
  const similar = item ? undefined : ctx.byName.get(d.name.toLowerCase());
  if (!choice) {
    const day = readDay(d.expirationDate);
    if (day && day < ctx.today) flags.push("EXPIRED");
    if (similar) flags.push("SIMILAR_NAME");
  }
  return { flags, decision: item ? "ADD_TO_ITEM" : similar && !choice ? null : "NEW_ITEM", itemId: item?.id ?? similar?.id ?? null };
}

async function loadContext(tx: Tx, orgId: string): Promise<Context> {
  const items = await tx.query<Known>(
    `SELECT id, name, sku, unit_of_measure AS unit, archived_at IS NOT NULL AS archived FROM inventory_items WHERE org_id = $1`, [orgId]);
  const codes = await tx.query<{ barcode: string; item_id: string; units: number }>(`SELECT barcode, item_id, units FROM inventory_barcodes WHERE org_id = $1`, [orgId]);
  const today = (await tx.query<{ d: string }>(`SELECT to_char(${TODAY}, 'YYYY-MM-DD') AS d`))[0].d;
  const byId = new Map(items.map((i) => [i.id, i]));
  return {
    today, byId,
    bySku: new Map(items.flatMap((i) => (i.sku ? [[i.sku.toLowerCase(), i] as const] : []))),
    byName: new Map(items.filter((i) => !i.archived).map((i) => [i.name.toLowerCase(), i])),
    byBarcode: new Map(codes.map((c) => [barcodeKey(c.barcode), { ...byId.get(c.item_id)!, perScan: c.units }])),
  };
}

const lineKey = (d: Data, itemId: string | null) => JSON.stringify(
  [itemId ?? (d.sku.toLowerCase() || barcodeKey(d.barcode) || `${d.name.toLowerCase()}|${d.unit.toLowerCase()}`), d.lotNumber, readDay(d.expirationDate), d.donorSource]);

type StoredRow = Checked & { row_number: number; raw: string[]; data: Data; reviewed: boolean };

function checkAll(raws: { row_number: number; raw: string[] }[], columns: Partial<Record<ImportField, number>>, ctx: Context): StoredRow[] {
  const seen = new Set<string>();
  return raws.map(({ row_number, raw }) => {
    const data = Object.fromEntries(IMPORT_FIELDS.map((f) => [f, (columns[f] === undefined ? "" : raw[columns[f]] ?? "").trim()])) as Data;
    const c = check(data, ctx, null);
    const key = lineKey(data, c.itemId);
    if (seen.has(key)) c.flags.push("DUPLICATE_LINE");
    seen.add(key);
    return { row_number, raw, data, ...c, reviewed: false };
  });
}

async function saveRows(tx: Tx, importId: string, rows: StoredRow[]): Promise<void> {
  await tx.query(
    `INSERT INTO inventory_import_rows (import_id, row_number, raw, data, flags, decision, item_id, reviewed)
     SELECT $1, x.row_number, x.raw, x.data, ARRAY(SELECT jsonb_array_elements_text(x.flags)), x.decision, x."itemId", x.reviewed
       FROM jsonb_to_recordset($2::jsonb) AS x(row_number int, raw jsonb, data jsonb, flags jsonb, decision text, "itemId" uuid, reviewed boolean)
     ON CONFLICT (import_id, row_number) DO UPDATE SET data = EXCLUDED.data, flags = EXCLUDED.flags, decision = EXCLUDED.decision,
       item_id = EXCLUDED.item_id, reviewed = EXCLUDED.reviewed`, [importId, JSON.stringify(rows)]);
}

function decode(bytes: Buffer): string {
  if (isOldOffice(bytes)) {
    throw new AppError("VALIDATION", "This is an older Excel file or it has a password. Save it as an Excel Workbook (.xlsx) without a password, then upload it.", { file: ["Save it as .xlsx first"] });
  }
  if (bytes.includes(0)) throw new AppError("VALIDATION", "That isn't a CSV or Excel file.", { file: ["Choose a .csv or .xlsx file"] });
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes); // Excel's plain "CSV" on Windows
  }
}

async function manage<T>(driver: Driver, userId: string, orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      await assertInventory(tx, userId, orgId, "MANAGER");
      return fn(tx);
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

type Stored = { id: string; site_id: string; event_id: string | null; mapping: { headers: string[]; columns: Partial<Record<ImportField, number>> } };

async function lockStaged(tx: Tx, orgId: string, importId: string): Promise<Stored> {
  const r = uuid.safeParse(importId).success
    ? await tx.query<Stored & { status: string; expired: boolean }>(
      `SELECT id, site_id, event_id, mapping, status, expires_at <= now() AS expired FROM inventory_imports WHERE id = $1 AND org_id = $2 FOR UPDATE`, [importId, orgId])
    : [];
  if (!r.length) throw new AppError("NOT_FOUND", "Import not found.");
  if (r[0].status === "COMMITTED") throw new AppError("CONFLICT", "This import was already added to stock.");
  if (r[0].status !== "STAGED" || r[0].expired) throw new AppError("CONFLICT", "This import was discarded or has expired. Upload the file again.");
  return r[0];
}

export async function stageFile(driver: Driver, userId: string, orgId: string, input: { siteId: unknown; eventId: unknown; bytes: Buffer }): Promise<string> {
  const t = parseOrThrow(z.object({ siteId: uuid, eventId: uuid.nullable() }), { siteId: input.siteId, eventId: input.eventId || null });
  if (input.bytes.length > MAX_IMPORT_BYTES) throw new AppError("VALIDATION", "Files must be 2 MB or smaller.", { file: ["Too large"] });
  const excel = isZip(input.bytes);
  let table: SheetRow[];
  try {
    table = excel ? readXlsx(input.bytes) : parseCsv(decode(input.bytes));
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError("VALIDATION", "The file has a quotation mark that is never closed.", { file: ["Can't be read"] });
  }
  if (table.length < 2) throw new AppError("VALIDATION", "The file needs a heading row and at least one item.", { file: ["No items found"] });
  if (table.length - 1 > MAX_IMPORT_ROWS) {
    throw new AppError("VALIDATION", `Import up to ${MAX_IMPORT_ROWS} rows at a time. This file has ${table.length - 1}.`, { file: ["Too many rows"] });
  }
  const headers = table[0].cells.map((h, i) => h.trim() || `Column ${i + 1}`);
  const columns = guessColumns(headers);
  return manage(driver, userId, orgId, async (tx) => {
    await assertSite(tx, orgId, t.siteId);
    await assertOpenEvent(tx, t.eventId);
    const r = await tx.query<{ id: string }>(
      `INSERT INTO inventory_imports (org_id, site_id, event_id, source, file_sha256, mapping, created_by) VALUES ($1, $2, $3, $7, $4, $5::jsonb, $6) RETURNING id`,
      [orgId, t.siteId, t.eventId, createHash("sha256").update(input.bytes).digest("hex"), JSON.stringify({ headers, columns }), userId, excel ? "XLSX" : "CSV"]);
    // Row numbers match what the person sees in the spreadsheet, blank rows counted.
    await saveRows(tx, r[0].id, checkAll(table.slice(1).map((r) => ({ row_number: r.row, raw: r.cells })), columns, await loadContext(tx, orgId)));
    return r[0].id;
  });
}

/** Matches the columns again and re-checks every row. Edits made to single rows are replaced. */
export async function mapImport(driver: Driver, userId: string, orgId: string, importId: string, raw: Record<string, unknown>): Promise<void> {
  await manage(driver, userId, orgId, async (tx) => {
    const imp = await lockStaged(tx, orgId, importId);
    const col = z.coerce.number().int().min(0).max(imp.mapping.headers.length - 1);
    const columns: Partial<Record<ImportField, number>> = {};
    for (const f of IMPORT_FIELDS) if (raw[f] !== undefined && raw[f] !== "") columns[f] = parseOrThrow(col, raw[f]);
    await tx.query(`UPDATE inventory_imports SET mapping = $2::jsonb WHERE id = $1`, [importId, JSON.stringify({ headers: imp.mapping.headers, columns })]);
    const rows = await tx.query<{ row_number: number; raw: string[] }>(`SELECT row_number, raw FROM inventory_import_rows WHERE import_id = $1 ORDER BY row_number`, [importId]);
    await saveRows(tx, importId, checkAll(rows, columns, await loadContext(tx, orgId)));
  });
}

const cell = z.string().trim().max(500).default("");
const rowSchema = z.object({
  row: z.coerce.number().int(),
  choice: z.union([z.literal("NEW_ITEM"), z.literal("SKIP"), uuid], { error: "Choose what to do" }),
  ...(Object.fromEntries(IMPORT_FIELDS.map((f) => [f, cell])) as Record<ImportField, typeof cell>),
});

/** Saves a person's edits and decision for one row. Returns the problems that are left. */
export async function editImportRow(driver: Driver, userId: string, orgId: string, importId: string, raw: unknown): Promise<ImportFlag[]> {
  const { row, choice, ...data } = parseOrThrow(rowSchema, raw);
  return manage(driver, userId, orgId, async (tx) => {
    await lockStaged(tx, orgId, importId);
    const r = await tx.query<{ raw: string[] }>(`SELECT raw FROM inventory_import_rows WHERE import_id = $1 AND row_number = $2`, [importId, row]);
    if (!r.length) throw new AppError("NOT_FOUND", "Row not found.");
    const ctx = await loadContext(tx, orgId);
    if (choice !== "NEW_ITEM" && choice !== "SKIP" && !ctx.byId.has(choice)) throw new AppError("VALIDATION", "Choose one of your items.");
    const c: Checked = choice === "SKIP" ? { flags: [], decision: "SKIP", itemId: null }
      : check(data, ctx, choice === "NEW_ITEM" ? { decision: "NEW_ITEM" } : { decision: "ADD_TO_ITEM", itemId: choice });
    await saveRows(tx, importId, [{ row_number: row, raw: r[0].raw, data, ...c, reviewed: true }]);
    return c.flags;
  });
}

/** Skips every row that still has a problem. */
export async function skipFlagged(driver: Driver, userId: string, orgId: string, importId: string): Promise<void> {
  await manage(driver, userId, orgId, async (tx) => {
    await lockStaged(tx, orgId, importId);
    await tx.query(
      `UPDATE inventory_import_rows SET flags = '{}', decision = 'SKIP', item_id = NULL, reviewed = true WHERE import_id = $1 AND cardinality(flags) > 0`, [importId]);
  });
}

export async function discardImport(driver: Driver, userId: string, orgId: string, importId: string): Promise<void> {
  await manage(driver, userId, orgId, async (tx) => {
    await lockStaged(tx, orgId, importId);
    await tx.query(`UPDATE inventory_imports SET status = 'DISCARDED' WHERE id = $1`, [importId]);
  });
}

/**
 * Adds every row that is not skipped, or nothing. The catalog may have changed since the file was staged, so rows are
 * judged again first; if any now needs a person, they are flagged and nothing is added.
 */
export async function commitImport(driver: Driver, userId: string, orgId: string, importId: string): Promise<{ added: number; needReview: number }> {
  return manage(driver, userId, orgId, async (tx) => {
    const imp = await lockStaged(tx, orgId, importId);
    await assertSite(tx, orgId, imp.site_id);
    await assertOpenEvent(tx, imp.event_id);
    const ctx = await loadContext(tx, orgId);
    const rows = (await tx.query<{ row_number: number; raw: string[]; data: Data; flags: ImportFlag[]; decision: Decision | null; item_id: string | null; reviewed: boolean }>(
      `SELECT row_number, raw, data, flags, decision, item_id, reviewed FROM inventory_import_rows WHERE import_id = $1 ORDER BY row_number`, [importId]))
      .filter((r) => r.decision !== "SKIP");
    const again: StoredRow[] = rows.map((r) => {
      const choice: Choice | null = !r.reviewed || !r.decision ? null
        : r.decision === "ADD_TO_ITEM" ? { decision: "ADD_TO_ITEM", itemId: r.item_id! } : { decision: "NEW_ITEM" };
      const c = check(r.data, ctx, choice);
      // Kept from staging: only the whole file shows a repeated line.
      if (r.flags.includes("DUPLICATE_LINE")) c.flags.push("DUPLICATE_LINE");
      return { row_number: r.row_number, raw: r.raw, data: r.data, ...c, reviewed: r.reviewed };
    });
    const flagged = again.filter((r) => r.flags.length);
    if (flagged.length) {
      await saveRows(tx, importId, flagged);
      return { added: 0, needReview: flagged.length };
    }
    if (!again.length) throw new AppError("VALIDATION", "Every row is skipped, so there is nothing to add.");

    // Rows for the same new item share it. A code used with two different units would mix counts, so it stops the import.
    const made = new Map<string, { id: string; unit: string; row: number }>();
    const receipts: { lotId: string; quantity: number }[] = [];
    for (const r of again) {
      const d = r.data;
      let itemId = r.itemId;
      if (r.decision === "NEW_ITEM") {
        const keys = [d.sku && `sku:${d.sku.toLowerCase()}`, d.barcode && `code:${barcodeKey(d.barcode)}`, `name:${d.name.toLowerCase()}|${d.unit.toLowerCase()}`].filter(Boolean);
        const earlier = keys.map((k) => made.get(k)).find(Boolean);
        if (earlier && earlier.unit !== d.unit.toLowerCase()) {
          throw new AppError("CONFLICT", `Rows ${earlier.row} and ${r.row_number} use the same code with different units. Change or skip one of them.`);
        }
        itemId = earlier?.id ?? await insertItem(tx, userId, orgId, {
          name: d.name, sku: d.sku || null, barcode: d.barcode || null, category: readCategory(d.category)!, unit: d.unit, lowStockThreshold: wholeNumber(d.lowStockThreshold) ?? 0,
        });
        for (const k of keys) if (!made.has(k)) made.set(k, { id: itemId, unit: d.unit.toLowerCase(), row: r.row_number });
      }
      receipts.push({
        lotId: await findOrCreateLot(tx, orgId, {
          itemId: itemId!, siteId: imp.site_id, lotNumber: d.lotNumber || null, expirationDate: readDay(d.expirationDate), donorSource: d.donorSource || null,
        }),
        quantity: wholeNumber(d.quantity)!,
      });
    }
    const operationId = randomUUID();
    for (const r of receipts.sort((a, b) => a.lotId.localeCompare(b.lotId))) {
      await postLedger(tx, { orgId, lotId: r.lotId, type: "INBOUND", quantity: r.quantity, operationId, actorId: userId, eventId: imp.event_id, importId });
    }
    await tx.query(`UPDATE inventory_imports SET status = 'COMMITTED', committed_by = $2, committed_at = now() WHERE id = $1`, [importId, userId]);
    await writeAudit(tx, {
      actorUserId: userId, actorOrgId: orgId, action: "INVENTORY_IMPORTED", subjectType: "inventory_import", subjectId: importId, details: { operationId, rows: receipts.length },
    });
    return { added: receipts.length, needReview: 0 };
  });
}

export type ImportRow = { row: number; data: Data; flags: ImportFlag[]; canAccept: boolean; decision: Decision | null; item: { id: string; name: string; unit: string } | null };
export type ImportDetail = {
  id: string; siteName: string; status: "STAGED" | "COMMITTED" | "DISCARDED"; expired: boolean; headers: string[]; columns: Partial<Record<ImportField, number>>;
  /** The same file was already added to stock. */
  repeated: boolean;
  counts: { ready: number; flagged: number; skipped: number }; rows: ImportRow[];
};
export const IMPORT_ROWS_SHOWN = 50;

/** The review page: rows that need a person first, then the rest, IMPORT_ROWS_SHOWN of each at most. */
export async function getImport(driver: Driver, userId: string, orgId: string, importId: string): Promise<ImportDetail> {
  if (!uuid.safeParse(importId).success) throw new AppError("NOT_FOUND", "Import not found.");
  return readInventory(driver, userId, orgId, "MANAGER", async (tx) => {
    const r = await tx.query<{ site_name: string; status: ImportDetail["status"]; expired: boolean; mapping: Stored["mapping"]; repeated: boolean }>(
      `SELECT s.name AS site_name, i.status, i.expires_at <= now() AS expired, i.mapping,
              EXISTS (SELECT 1 FROM inventory_imports o WHERE o.org_id = i.org_id AND o.id <> i.id AND o.file_sha256 = i.file_sha256 AND o.status = 'COMMITTED') AS repeated
         FROM inventory_imports i JOIN staging_sites s ON s.id = i.site_id WHERE i.id = $1 AND i.org_id = $2`, [importId, orgId]);
    if (!r.length) throw new AppError("NOT_FOUND", "Import not found.");
    const counts = (await tx.query<ImportDetail["counts"]>(
      `SELECT count(*) FILTER (WHERE cardinality(flags) > 0)::int AS flagged,
              count(*) FILTER (WHERE cardinality(flags) = 0 AND decision = 'SKIP')::int AS skipped,
              count(*) FILTER (WHERE cardinality(flags) = 0 AND decision <> 'SKIP')::int AS ready
         FROM inventory_import_rows WHERE import_id = $1`, [importId]))[0];
    const rows = await tx.query<{ row_number: number; data: Data; flags: ImportFlag[]; decision: Decision | null; item_id: string | null; name: string | null; unit: string | null }>(
      `SELECT * FROM (
         SELECT r.row_number, r.data, r.flags, r.decision, r.item_id, i.name, i.unit_of_measure AS unit, cardinality(r.flags) > 0 AS flagged,
                row_number() OVER (PARTITION BY cardinality(r.flags) > 0 ORDER BY r.row_number) AS n
           FROM inventory_import_rows r LEFT JOIN inventory_items i ON i.id = r.item_id WHERE r.import_id = $1) x
        WHERE n <= $2 ORDER BY flagged DESC, row_number`, [importId, IMPORT_ROWS_SHOWN]);
    return {
      id: importId, siteName: r[0].site_name, status: r[0].status, expired: r[0].expired, headers: r[0].mapping.headers, columns: r[0].mapping.columns, repeated: r[0].repeated, counts,
      rows: rows.map((x) => ({
        row: x.row_number, data: x.data, flags: x.flags, canAccept: x.flags.every((f) => ACCEPTABLE.includes(f)), decision: x.decision,
        item: x.item_id ? { id: x.item_id, name: x.name!, unit: x.unit! } : null,
      })),
    };
  });
}

/** Files uploaded but neither added nor discarded, so a person can come back to one. */
export async function listStagedImports(driver: Driver, userId: string, orgId: string): Promise<{ id: string; siteName: string; rows: number; createdAt: Date }[]> {
  const rows = await readInventory(driver, userId, orgId, "MANAGER", (tx) => tx.query<{ id: string; site_name: string; rows: number; created_at: Date }>(
    `SELECT i.id, s.name AS site_name, i.created_at, (SELECT count(*)::int FROM inventory_import_rows r WHERE r.import_id = i.id) AS rows
       FROM inventory_imports i JOIN staging_sites s ON s.id = i.site_id
      WHERE i.org_id = $1 AND i.status = 'STAGED' AND i.expires_at > now() ORDER BY i.created_at DESC LIMIT 20`, [orgId]));
  return rows.map((r) => ({ id: r.id, siteName: r.site_name, rows: r.rows, createdAt: r.created_at }));
}
