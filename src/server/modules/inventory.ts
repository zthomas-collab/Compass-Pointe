import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BARCODE_LABELS, ITEM_CATEGORIES, MAX_UNITS, type InventoryLevel, type ItemCategory } from "@/lib/inventory";
import type { Driver, Tx } from "../db";
import { runIn } from "../db/context";
import { AppError, fromDbError } from "../errors";
import { parseOrThrow } from "./identity";
import { writeAudit } from "./shared";

/**
 * Inventory (migration 0026). Stock lives in lots (item + site + lot number + expiry + donor) and changes only by
 * adding rows to inventory_transactions, whose trigger moves the lot's balance.
 *
 * Reads run as the viewer (row-level security). Writes run in the system context after assertInventory, which asks the
 * same database function the policies use, so there is one rule for who may do what.
 */

const uuid = z.string().uuid();
const optText = (max: number) => z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));
export const units = (min: number) =>
  z.coerce.number({ error: "Enter a whole number" }).int("Enter a whole number").min(min, `At least ${min}`).max(MAX_UNITS, "That is too many");
const optionalId = uuid.optional().nullable().or(z.literal("").transform(() => null)).transform((v) => v ?? null);

/** Expiry is a calendar day where the platform serves (North and South Carolina), not in UTC. */
export const TODAY = `(now() AT TIME ZONE 'America/New_York')::date`;
export const USABLE = `(l.expiration_date IS NULL OR l.expiration_date >= ${TODAY})`;

/** A real calendar day as YYYY-MM-DD (2026-02-30 is not one). */
export const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
const optionalDay = z.string().trim().refine((v) => v === "" || isDay(v), "Enter a real date").optional().transform((v) => v || null);

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

/** The viewer's stock access in this organization. NOT_FOUND for people outside it, null for members without a grant. */
export async function inventoryLevel(driver: Driver, userId: string, orgId: string): Promise<InventoryLevel | null> {
  return runIn(driver, { kind: "system" }, (tx) => readLevel(tx, userId, orgId));
}

async function readLevel(tx: Tx, userId: string, orgId: string): Promise<InventoryLevel | null> {
  if (!uuid.safeParse(orgId).success) throw new AppError("NOT_FOUND", "Organization not found.");
  await tx.query(`SELECT set_config('ics.viewer_id', $1, true)`, [userId]);
  const r = await tx.query<{ member: boolean; manager: boolean; counter: boolean }>(
    `SELECT ics.is_member($1) AS member, ics.can_use_inventory($1, 'MANAGER') AS manager, ics.can_use_inventory($1, 'COUNTER') AS counter`, [orgId]);
  if (!r[0].member) throw new AppError("NOT_FOUND", "Organization not found.");
  return r[0].manager ? "MANAGER" : r[0].counter ? "COUNTER" : null;
}

export async function assertInventory(tx: Tx, userId: string, orgId: string, level: InventoryLevel): Promise<InventoryLevel> {
  const has = await readLevel(tx, userId, orgId);
  if (!has) throw new AppError("FORBIDDEN", "You don't have stock access. Ask an administrator of your organization to turn it on.");
  if (level === "MANAGER" && has !== "MANAGER") throw new AppError("FORBIDDEN", "Only an inventory manager can do this.");
  return has;
}

/** Checks access, then reads as the viewer. */
export async function readInventory<T>(driver: Driver, userId: string, orgId: string, level: InventoryLevel, fn: (tx: Tx) => Promise<T>): Promise<T> {
  await runIn(driver, { kind: "system" }, (tx) => assertInventory(tx, userId, orgId, level));
  return runIn(driver, { kind: "viewer", userId }, fn);
}

export async function writeInventory<T>(driver: Driver, userId: string, orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      await assertInventory(tx, userId, orgId, "MANAGER");
      return fn(tx);
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

export async function assertSite(tx: Tx, orgId: string, siteId: string): Promise<void> {
  const r = await tx.query(`SELECT 1 FROM staging_sites WHERE id = $1 AND org_id = $2 AND status = 'ACTIVE'`, [siteId, orgId]);
  if (!r.length) throw new AppError("VALIDATION", "Choose one of your active sites.", { siteId: ["Choose one of your active sites"] });
}

export async function assertOpenEvent(tx: Tx, eventId: string | null): Promise<void> {
  if (!eventId) return;
  const r = await tx.query(`SELECT 1 FROM events WHERE id = $1 AND status IN ('ACTIVE','RECOVERY')`, [eventId]);
  if (!r.length) throw new AppError("VALIDATION", "That disaster is closed. Choose another, or day-to-day.", { eventId: ["Choose an open disaster"] });
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export type LedgerEntry = {
  orgId: string; lotId: string; type: "INBOUND" | "OUTBOUND_POS" | "TRANSFER" | "SHRINKAGE" | "ADJUSTMENT"; quantity: number;
  operationId: string; actorId: string; eventId?: string | null; distributionId?: string; importId?: string; reversesId?: string; reason?: string | null;
  /** When it happened, if that is not now (a checkout made offline). */
  occurredAt?: Date | null;
};

/** The only place stock changes. Callers posting to several lots go in lot id order, so two actions cannot deadlock. */
export async function postLedger(tx: Tx, e: LedgerEntry): Promise<void> {
  await tx.query(
    `INSERT INTO inventory_transactions (org_id, lot_id, type, quantity, event_id, distribution_id, import_id, operation_id, reverses_id, reason, actor_user_id, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, coalesce($12::timestamptz, now()))`,
    [e.orgId, e.lotId, e.type, e.quantity, e.eventId ?? null, e.distributionId ?? null, e.importId ?? null, e.operationId,
      e.reversesId ?? null, e.reason ?? null, e.actorId, e.occurredAt ?? null]);
}

export type LotKey = { itemId: string; siteId: string; lotNumber: string | null; expirationDate: string | null; donorSource: string | null };

export async function findOrCreateLot(tx: Tx, orgId: string, k: LotKey): Promise<string> {
  const params = [orgId, k.itemId, k.siteId, k.lotNumber, k.expirationDate, k.donorSource];
  await tx.query(
    `INSERT INTO inventory_lots (org_id, item_id, site_id, lot_number, expiration_date, donor_source) VALUES ($1, $2, $3, $4, $5::date, $6)
     ON CONFLICT (item_id, site_id, lot_number, expiration_date, donor_source) DO NOTHING`, params);
  const r = await tx.query<{ id: string }>(
    `SELECT id FROM inventory_lots WHERE org_id = $1 AND item_id = $2 AND site_id = $3 AND lot_number IS NOT DISTINCT FROM $4
        AND expiration_date IS NOT DISTINCT FROM $5::date AND donor_source IS NOT DISTINCT FROM $6`, params);
  return r[0].id;
}

async function lockItem(tx: Tx, orgId: string, itemId: string): Promise<{ archived: boolean }> {
  const r = uuid.safeParse(itemId).success
    ? await tx.query<{ archived: boolean }>(`SELECT archived_at IS NOT NULL AS archived FROM inventory_items WHERE id = $1 AND org_id = $2 FOR UPDATE`, [itemId, orgId])
    : [];
  if (!r.length) throw new AppError("NOT_FOUND", "Item not found.");
  return r[0];
}

type LockedLot = { id: string; item_id: string; site_id: string; lot_number: string | null; expires: string | null; donor_source: string | null; on_hand: number };
async function lockLots(tx: Tx, orgId: string, ids: string[]): Promise<LockedLot[]> {
  return tx.query<LockedLot>(
    `SELECT id, item_id, site_id, lot_number, to_char(expiration_date, 'YYYY-MM-DD') AS expires, donor_source, on_hand
       FROM inventory_lots WHERE org_id = $1 AND id = ANY ($2::uuid[]) ORDER BY id FOR UPDATE`, [orgId, ids]);
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

/** The same as barcodeKey in src/lib/inventory.ts. */
const barcodeKeySql = (v: string) => `regexp_replace(lower(${v}), '^([0-9]{12})$', '0\\1')`;
const barcodeText = z.string().trim().min(1, "Scan or type the barcode").max(128);
const itemFields = {
  name: z.string().trim().min(1, "Required").max(200),
  sku: optText(64),
  category: z.enum(ITEM_CATEGORIES, { error: "Choose a category" }),
  unit: z.string().trim().min(1, "Required").max(40),
  lowStockThreshold: z.preprocess((v) => (v === "" || v == null ? 0 : v), units(0)),
};
const itemSchema = z.object({ ...itemFields, barcode: optText(128) });
export type NewItem = { name: string; sku: string | null; category: ItemCategory; unit: string; lowStockThreshold: number; barcode: string | null };

async function assertFree(tx: Tx, orgId: string, field: "sku" | "barcode", value: string | null, exceptItem: string | null = null): Promise<void> {
  if (!value) return;
  const r = field === "sku"
    ? await tx.query<{ name: string }>(`SELECT name FROM inventory_items WHERE org_id = $1 AND lower(sku) = lower($2) AND id IS DISTINCT FROM $3::uuid`, [orgId, value, exceptItem])
    : await tx.query<{ name: string }>(
      `SELECT i.name FROM inventory_barcodes b JOIN inventory_items i ON i.id = b.item_id WHERE b.org_id = $1 AND ${barcodeKeySql("b.barcode")} = ${barcodeKeySql("$2::text")} LIMIT 1`, [orgId, value]);
  if (r.length) {
    const label = field === "sku" ? "SKU" : "barcode";
    throw new AppError("CONFLICT", `That ${label} already belongs to ${r[0].name}.`, { [field]: [`Already used by ${r[0].name}`] });
  }
}

export async function insertItem(tx: Tx, userId: string, orgId: string, i: NewItem): Promise<string> {
  await assertFree(tx, orgId, "sku", i.sku);
  await assertFree(tx, orgId, "barcode", i.barcode);
  const r = await tx.query<{ id: string }>(
    `INSERT INTO inventory_items (org_id, sku, name, category, unit_of_measure, low_stock_threshold, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [orgId, i.sku, i.name, i.category, i.unit, i.lowStockThreshold, userId]);
  if (i.barcode) {
    await tx.query(`INSERT INTO inventory_barcodes (org_id, barcode, item_id) VALUES ($1, $2, $3)`, [orgId, i.barcode, r[0].id]);
  }
  await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action: "INVENTORY_ITEM_CREATED", subjectType: "inventory_item", subjectId: r[0].id });
  return r[0].id;
}

export async function createItem(driver: Driver, userId: string, orgId: string, raw: unknown): Promise<string> {
  const i = parseOrThrow(itemSchema, raw);
  return writeInventory(driver, userId, orgId, (tx) => insertItem(tx, userId, orgId, i));
}

export async function updateItem(driver: Driver, userId: string, orgId: string, itemId: string, raw: unknown): Promise<void> {
  const i = parseOrThrow(z.object(itemFields), raw);
  await writeInventory(driver, userId, orgId, async (tx) => {
    await lockItem(tx, orgId, itemId);
    await assertFree(tx, orgId, "sku", i.sku, itemId);
    // The ledger counts in this unit, so renaming it later would change what past rows mean.
    const used = await tx.query(
      `SELECT 1 FROM inventory_items i WHERE i.id = $1 AND i.unit_of_measure <> $2
          AND EXISTS (SELECT 1 FROM inventory_lots l JOIN inventory_transactions t ON t.lot_id = l.id WHERE l.item_id = i.id)`, [itemId, i.unit]);
    if (used.length) throw new AppError("CONFLICT", "The unit can't change once stock is recorded. Create a new item instead.", { unit: ["Already used in stock records"] });
    await tx.query(
      `UPDATE inventory_items SET name = $3, sku = $4, category = $5, unit_of_measure = $6, low_stock_threshold = $7 WHERE id = $1 AND org_id = $2`,
      [itemId, orgId, i.name, i.sku, i.category, i.unit, i.lowStockThreshold]);
    await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action: "INVENTORY_ITEM_UPDATED", subjectType: "inventory_item", subjectId: itemId });
  });
}

export async function setItemArchived(driver: Driver, userId: string, orgId: string, itemId: string, archived: boolean): Promise<void> {
  await writeInventory(driver, userId, orgId, async (tx) => {
    await lockItem(tx, orgId, itemId);
    if (archived && (await tx.query(`SELECT 1 FROM inventory_lots WHERE item_id = $1 AND on_hand > 0 LIMIT 1`, [itemId])).length) {
      throw new AppError("CONFLICT", "This item still has stock. Hand it out, move it or write it off first.");
    }
    await tx.query(`UPDATE inventory_items SET archived_at = CASE WHEN $2 THEN now() END WHERE id = $1`, [itemId, archived]);
    await writeAudit(tx, {
      actorUserId: userId, actorOrgId: orgId, action: archived ? "INVENTORY_ITEM_ARCHIVED" : "INVENTORY_ITEM_RESTORED", subjectType: "inventory_item", subjectId: itemId,
    });
  });
}

export async function addBarcode(driver: Driver, userId: string, orgId: string, itemId: string, raw: unknown): Promise<void> {
  const b = parseOrThrow(z.object({ barcode: barcodeText, label: z.enum(BARCODE_LABELS), units: units(1) }), raw);
  await writeInventory(driver, userId, orgId, async (tx) => {
    await lockItem(tx, orgId, itemId);
    await assertFree(tx, orgId, "barcode", b.barcode);
    await tx.query(`INSERT INTO inventory_barcodes (org_id, barcode, item_id, label, units) VALUES ($1, $2, $3, $4, $5)`, [orgId, b.barcode, itemId, b.label, b.units]);
    await writeAudit(tx, {
      actorUserId: userId, actorOrgId: orgId, action: "INVENTORY_BARCODE_ADDED", subjectType: "inventory_item", subjectId: itemId, details: b,
    });
  });
}

export async function removeBarcode(driver: Driver, userId: string, orgId: string, itemId: string, barcode: unknown): Promise<void> {
  const code = parseOrThrow(barcodeText, barcode);
  await writeInventory(driver, userId, orgId, async (tx) => {
    await lockItem(tx, orgId, itemId);
    await tx.query(`DELETE FROM inventory_barcodes WHERE org_id = $1 AND item_id = $2 AND barcode = $3`, [orgId, itemId, code]);
    await writeAudit(tx, {
      actorUserId: userId, actorOrgId: orgId, action: "INVENTORY_BARCODE_REMOVED", subjectType: "inventory_item", subjectId: itemId, details: { barcode: code },
    });
  });
}

// ---------------------------------------------------------------------------
// Stock
// ---------------------------------------------------------------------------

const receiveSchema = z.object({
  siteId: uuid, eventId: optionalId, quantity: units(1), lotNumber: optText(80), expirationDate: optionalDay, donorSource: optText(200),
});

export async function receiveStock(driver: Driver, userId: string, orgId: string, itemId: string, raw: unknown): Promise<void> {
  const r = parseOrThrow(receiveSchema, raw);
  await writeInventory(driver, userId, orgId, async (tx) => {
    if ((await lockItem(tx, orgId, itemId)).archived) throw new AppError("CONFLICT", "This item is archived. Restore it first.");
    await assertSite(tx, orgId, r.siteId);
    await assertOpenEvent(tx, r.eventId);
    const lotId = await findOrCreateLot(tx, orgId, { itemId, ...r });
    const operationId = randomUUID();
    await postLedger(tx, { orgId, lotId, type: "INBOUND", quantity: r.quantity, operationId, actorId: userId, eventId: r.eventId });
    await writeAudit(tx, {
      actorUserId: userId, actorOrgId: orgId, action: "INVENTORY_RECEIVED", subjectType: "inventory_item", subjectId: itemId, details: { operationId, quantity: r.quantity },
    });
  });
}

async function changeLot(
  driver: Driver, userId: string, orgId: string, lotId: string, action: string, fn: (tx: Tx, lot: LockedLot, operationId: string) => Promise<void>,
): Promise<void> {
  if (!uuid.safeParse(lotId).success) throw new AppError("NOT_FOUND", "Stock not found.");
  await writeInventory(driver, userId, orgId, async (tx) => {
    const [lot] = await lockLots(tx, orgId, [lotId]);
    if (!lot) throw new AppError("NOT_FOUND", "Stock not found.");
    const operationId = randomUUID();
    await fn(tx, lot, operationId);
    await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action, subjectType: "inventory_lot", subjectId: lotId, details: { operationId } });
  });
}

/** Sets a lot to what was physically counted. `expected` is the balance the person was looking at. */
export async function countLot(driver: Driver, userId: string, orgId: string, lotId: string, raw: unknown): Promise<void> {
  const c = parseOrThrow(z.object({ counted: units(0), expected: units(0), note: optText(480) }), raw);
  await changeLot(driver, userId, orgId, lotId, "INVENTORY_COUNTED", async (tx, lot, operationId) => {
    if (lot.on_hand !== c.expected) {
      throw new AppError("CONFLICT", `Stock changed while you were counting: the record now says ${lot.on_hand}. Check the shelf and count again.`);
    }
    if (c.counted === lot.on_hand) return;
    await postLedger(tx, {
      orgId, lotId, type: "ADJUSTMENT", quantity: c.counted - lot.on_hand, operationId, actorId: userId, reason: `Physical count${c.note ? `: ${c.note}` : ""}`,
    });
  });
}

const notEnough = (onHand: number) =>
  new AppError("CONFLICT", `Only ${onHand} on hand.`, { quantity: [`Only ${onHand} on hand`] });

export async function writeOffLot(driver: Driver, userId: string, orgId: string, lotId: string, raw: unknown): Promise<void> {
  const w = parseOrThrow(z.object({ quantity: units(1), reason: z.string().trim().min(3, "Say what happened").max(500) }), raw);
  await changeLot(driver, userId, orgId, lotId, "INVENTORY_WRITTEN_OFF", async (tx, lot, operationId) => {
    if (w.quantity > lot.on_hand) throw notEnough(lot.on_hand);
    await postLedger(tx, { orgId, lotId, type: "SHRINKAGE", quantity: -w.quantity, operationId, actorId: userId, reason: w.reason });
  });
}

/** Moves stock to another of the organization's sites, keeping its lot number, expiry and donor. */
export async function transferLot(driver: Driver, userId: string, orgId: string, lotId: string, raw: unknown): Promise<void> {
  const t = parseOrThrow(z.object({ quantity: units(1), siteId: uuid }), raw);
  if (!uuid.safeParse(lotId).success) throw new AppError("NOT_FOUND", "Stock not found.");
  await writeInventory(driver, userId, orgId, async (tx) => {
    await assertSite(tx, orgId, t.siteId);
    const k = (await tx.query<LockedLot>(
      `SELECT id, item_id, site_id, lot_number, to_char(expiration_date, 'YYYY-MM-DD') AS expires, donor_source, on_hand
         FROM inventory_lots WHERE org_id = $1 AND id = $2`, [orgId, lotId]))[0];
    if (!k) throw new AppError("NOT_FOUND", "Stock not found.");
    if (k.site_id === t.siteId) throw new AppError("VALIDATION", "Choose a different site.", { siteId: ["Choose a different site"] });
    const target = await findOrCreateLot(tx, orgId, { itemId: k.item_id, siteId: t.siteId, lotNumber: k.lot_number, expirationDate: k.expires, donorSource: k.donor_source });
    const locked = await lockLots(tx, orgId, [lotId, target]); // both, in id order, before either changes
    const onHand = locked.find((l) => l.id === lotId)!.on_hand;
    if (t.quantity > onHand) throw notEnough(onHand);
    const operationId = randomUUID();
    await postLedger(tx, { orgId, lotId, type: "TRANSFER", quantity: -t.quantity, operationId, actorId: userId });
    await postLedger(tx, { orgId, lotId: target, type: "TRANSFER", quantity: t.quantity, operationId, actorId: userId });
    await writeAudit(tx, {
      actorUserId: userId, actorOrgId: orgId, action: "INVENTORY_TRANSFERRED", subjectType: "inventory_lot", subjectId: lotId, details: { operationId, to: target, quantity: t.quantity },
    });
  });
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export type ItemSummary = {
  id: string; name: string; sku: string | null; category: ItemCategory; unit: string; lowStockThreshold: number;
  /** Units that can be handed out, all sites. Expired stock is counted separately. */
  onHand: number; expired: number; expiringSoon: number; low: boolean; archived: boolean;
};

const listSchema = z.object({
  q: z.string().trim().max(200).default(""),
  category: z.enum(ITEM_CATEGORIES).optional().or(z.literal("").transform(() => undefined)),
  show: z.enum(["low", "expiring", "archived"]).optional().or(z.literal("").transform(() => undefined)),
});

export async function listInventory(driver: Driver, userId: string, orgId: string, raw: unknown = {}): Promise<ItemSummary[]> {
  const f = parseOrThrow(listSchema, raw);
  // shortcut: the whole catalog in one page; add paging when an organization passes about 1,000 items.
  const rows = await readInventory(driver, userId, orgId, "COUNTER", (tx) => tx.query<{
    id: string; name: string; sku: string | null; category: ItemCategory; unit_of_measure: string; low_stock_threshold: number;
    usable: number; expired: number; soon: number; archived: boolean;
  }>(
    `SELECT i.id, i.name, i.sku, i.category, i.unit_of_measure, i.low_stock_threshold, i.archived_at IS NOT NULL AS archived,
            coalesce(sum(l.on_hand) FILTER (WHERE ${USABLE}), 0)::int AS usable,
            coalesce(sum(l.on_hand) FILTER (WHERE NOT ${USABLE}), 0)::int AS expired,
            coalesce(sum(l.on_hand) FILTER (WHERE l.expiration_date BETWEEN ${TODAY} AND ${TODAY} + 30), 0)::int AS soon
       FROM inventory_items i LEFT JOIN inventory_lots l ON l.item_id = i.id
      WHERE i.org_id = $1 AND (i.archived_at IS NOT NULL) = $2 AND ($3::text IS NULL OR i.category = $3)
        AND ($4 = '' OR position(lower($4) IN lower(i.name)) > 0 OR lower(i.sku) = lower($4)
             OR EXISTS (SELECT 1 FROM inventory_barcodes b WHERE b.item_id = i.id AND ${barcodeKeySql("b.barcode")} = ${barcodeKeySql("$4::text")}))
      GROUP BY i.id ORDER BY lower(i.name), i.id`,
    [orgId, f.show === "archived", f.category ?? null, f.q]));
  return rows.map((r) => ({
    id: r.id, name: r.name, sku: r.sku, category: r.category, unit: r.unit_of_measure, lowStockThreshold: r.low_stock_threshold,
    onHand: r.usable, expired: r.expired, expiringSoon: r.soon, archived: r.archived,
    low: r.low_stock_threshold > 0 && r.usable <= r.low_stock_threshold,
  })).filter((r) => (f.show === "low" ? r.low : f.show === "expiring" ? r.expiringSoon + r.expired > 0 : true));
}

export type LotDetail = {
  id: string; siteId: string; siteName: string; lotNumber: string | null; expirationDate: string | null; donorSource: string | null; onHand: number; expired: boolean;
};
export type LedgerRow = { id: string; type: LedgerEntry["type"]; quantity: number; siteName: string; reason: string | null; reversal: boolean; actorName: string; at: Date };
export type ItemDetail = {
  id: string; name: string; sku: string | null; category: ItemCategory; unit: string; lowStockThreshold: number; archived: boolean;
  barcodes: { barcode: string; label: string; units: number }[]; lots: LotDetail[]; history: LedgerRow[];
};

/** One item with its lots and latest 50 ledger rows. Managers only. */
export async function getItem(driver: Driver, userId: string, orgId: string, itemId: string): Promise<ItemDetail> {
  if (!uuid.safeParse(itemId).success) throw new AppError("NOT_FOUND", "Item not found.");
  const d = await readInventory(driver, userId, orgId, "MANAGER", async (tx) => {
    const items = await tx.query<{ id: string; name: string; sku: string | null; category: ItemCategory; unit_of_measure: string; low_stock_threshold: number; archived: boolean }>(
      `SELECT id, name, sku, category, unit_of_measure, low_stock_threshold, archived_at IS NOT NULL AS archived FROM inventory_items WHERE id = $1 AND org_id = $2`, [itemId, orgId]);
    if (!items.length) throw new AppError("NOT_FOUND", "Item not found.");
    const barcodes = await tx.query<{ barcode: string; label: string; units: number }>(
      `SELECT barcode, label, units FROM inventory_barcodes WHERE org_id = $1 AND item_id = $2 ORDER BY units, barcode`, [orgId, itemId]);
    const lots = await tx.query<{ id: string; site_id: string; site_name: string; lot_number: string | null; expires: string | null; donor_source: string | null; on_hand: number; expired: boolean }>(
      `SELECT l.id, l.site_id, s.name AS site_name, l.lot_number, to_char(l.expiration_date, 'YYYY-MM-DD') AS expires, l.donor_source, l.on_hand, NOT ${USABLE} AS expired
         FROM inventory_lots l JOIN staging_sites s ON s.id = l.site_id
        WHERE l.item_id = $1 AND l.on_hand > 0 ORDER BY s.name, l.expiration_date NULLS LAST, l.id`, [itemId]);
    const history = await tx.query<{ id: string; type: LedgerEntry["type"]; quantity: number; site_name: string; reason: string | null; reversal: boolean; actor_user_id: string; recorded_at: Date }>(
      `SELECT t.id, t.type, t.quantity, s.name AS site_name, t.reason, t.reverses_id IS NOT NULL AS reversal, t.actor_user_id, t.recorded_at
         FROM inventory_transactions t JOIN inventory_lots l ON l.id = t.lot_id JOIN staging_sites s ON s.id = l.site_id
        WHERE l.item_id = $1 ORDER BY t.seq DESC LIMIT 50`, [itemId]);
    return { item: items[0], barcodes, lots, history };
  });
  const names = await userNames(driver, d.history.map((h) => h.actor_user_id));
  return {
    id: d.item.id, name: d.item.name, sku: d.item.sku, category: d.item.category, unit: d.item.unit_of_measure,
    lowStockThreshold: d.item.low_stock_threshold, archived: d.item.archived, barcodes: d.barcodes,
    lots: d.lots.map((l) => ({
      id: l.id, siteId: l.site_id, siteName: l.site_name, lotNumber: l.lot_number, expirationDate: l.expires, donorSource: l.donor_source, onHand: l.on_hand, expired: l.expired,
    })),
    history: d.history.map((h) => ({
      id: h.id, type: h.type, quantity: h.quantity, siteName: h.site_name, reason: h.reason, reversal: h.reversal,
      actorName: names.get(h.actor_user_id) ?? "Someone", at: h.recorded_at,
    })),
  };
}

/** Display names of people who acted on records the caller has already been allowed to read. */
export async function userNames(driver: Driver, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await runIn(driver, { kind: "system" }, (tx) =>
    tx.query<{ id: string; display_name: string }>(`SELECT id, display_name FROM users WHERE id = ANY ($1::uuid[])`, [[...new Set(ids)]]));
  return new Map(rows.map((r) => [r.id, r.display_name]));
}
