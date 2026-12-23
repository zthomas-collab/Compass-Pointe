import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_CHECKOUT_LINES, MAX_CHECKOUT_UNITS, UNDO_MINUTES, type InventoryLevel, type ItemCategory } from "@/lib/inventory";
import type { Driver } from "../db";
import { runIn } from "../db/context";
import { AppError, fromDbError } from "../errors";
import { parseOrThrow } from "./identity";
import { assertInventory, assertOpenEvent, assertSite, inventoryLevel, postLedger, readInventory, TODAY, USABLE, userNames } from "./inventory";
import { writeAudit } from "./shared";

/**
 * The counter (migration 0026): what can be handed out at a site, checkouts and voids. A checkout records household
 * size and ZIP at most, never who the household is.
 */

const uuid = z.string().uuid();

export type CatalogItem = {
  id: string; name: string; sku: string | null; category: ItemCategory; unit: string; onHand: number; low: boolean;
  barcodes: { barcode: string; units: number }[];
};

/** Active items with what one site can hand out now. Expired stock is left out. */
export async function getCatalog(driver: Driver, userId: string, orgId: string, siteId: unknown): Promise<{ items: CatalogItem[] }> {
  const site = parseOrThrow(uuid, siteId);
  return readInventory(driver, userId, orgId, "COUNTER", async (tx) => {
    const items = await tx.query<{ id: string; name: string; sku: string | null; category: ItemCategory; unit_of_measure: string; here: number; low: boolean; barcodes: { barcode: string; units: number }[] }>(
      `SELECT i.id, i.name, i.sku, i.category, i.unit_of_measure,
              coalesce(sum(l.on_hand) FILTER (WHERE l.site_id = $2), 0)::int AS here,
              i.low_stock_threshold > 0 AND coalesce(sum(l.on_hand), 0) <= i.low_stock_threshold AS low,
              coalesce((SELECT jsonb_agg(jsonb_build_object('barcode', b.barcode, 'units', b.units)) FROM inventory_barcodes b WHERE b.item_id = i.id), '[]'::jsonb) AS barcodes
         FROM inventory_items i LEFT JOIN inventory_lots l ON l.item_id = i.id AND ${USABLE}
        WHERE i.org_id = $1 AND i.archived_at IS NULL
        GROUP BY i.id ORDER BY lower(i.name), i.id`, [orgId, site]);
    return {
      items: items.map((i) => ({
        id: i.id, name: i.name, sku: i.sku, category: i.category, unit: i.unit_of_measure, onHand: i.here, low: i.low, barcodes: i.barcodes,
      })),
    };
  });
}

const checkoutSchema = z.object({
  /** Made on the device once per household, so a retry after a lost connection is recorded once. */
  clientRef: uuid,
  siteId: uuid,
  eventId: uuid.nullable(),
  household: z.object({
    size: z.number().int().min(1).max(30, "At most 30").nullable(),
    zip: z.string().regex(/^\d{5}$/, "Use a 5-digit ZIP code").nullable(),
  }).strict(),
  lines: z.array(z.object({ itemId: uuid, units: z.number().int().min(1).max(MAX_CHECKOUT_UNITS) }).strict()).min(1, "Add at least one item").max(MAX_CHECKOUT_LINES),
}).strict();

export type CheckoutResult =
  | { status: "RECORDED" | "ALREADY_RECORDED"; distributionId: string }
  | { status: "SHORT"; lines: { itemId: string; requested: number; available: number }[] };

/** Thrown to roll the transaction back when stock runs short; never leaves this module. */
class Short extends Error {
  constructor(readonly lines: { itemId: string; requested: number; available: number }[]) { super("short"); }
}

/** Hands out every line or nothing, taking the earliest expiry first. */
export async function checkout(driver: Driver, userId: string, orgId: string, raw: unknown): Promise<CheckoutResult> {
  const c = parseOrThrow(checkoutSchema, raw);
  const wanted = new Map<string, number>();
  for (const l of c.lines) wanted.set(l.itemId, (wanted.get(l.itemId) ?? 0) + l.units);
  try {
    return await runIn(driver, { kind: "system" }, async (tx): Promise<CheckoutResult> => {
      await assertInventory(tx, userId, orgId, "COUNTER");
      const created = await tx.query<{ id: string }>(
        `INSERT INTO distributions (org_id, site_id, event_id, client_ref, household_size, household_zip, recorded_by, occurred_at)
         SELECT $1, s.id, $3::uuid, $4::uuid, $5::smallint, $6::text, $7::uuid, now() FROM staging_sites s WHERE s.id = $2 AND s.org_id = $1
         ON CONFLICT (org_id, client_ref) DO NOTHING RETURNING id`,
        [orgId, c.siteId, c.eventId, c.clientRef, c.household.size, c.household.zip, userId]);
      if (!created.length) {
        const before = await tx.query<{ id: string; item_id: string; units: number }>(
          `SELECT d.id, l.item_id, -sum(t.quantity)::int AS units
             FROM distributions d JOIN inventory_transactions t ON t.distribution_id = d.id JOIN inventory_lots l ON l.id = t.lot_id
            WHERE d.org_id = $1 AND d.client_ref = $2 AND d.recorded_by = $3 AND d.site_id = $4 GROUP BY d.id, l.item_id`,
          [orgId, c.clientRef, userId, c.siteId]);
        if (!before.length) await assertSite(tx, orgId, c.siteId);
        if (before.length !== wanted.size || before.some((b) => wanted.get(b.item_id) !== b.units)) {
          throw new AppError("CONFLICT", "This checkout was already recorded with different items. Check recent distributions before trying again.");
        }
        return { status: "ALREADY_RECORDED", distributionId: before[0].id };
      }
      await assertSite(tx, orgId, c.siteId);
      await assertOpenEvent(tx, c.eventId);
      const distributionId = created[0].id;
      // One fixed lock order, so two counters can wait for each other but never deadlock.
      const lots = await tx.query<{ id: string; item_id: string; on_hand: number; expires: string | null }>(
        `SELECT l.id, l.item_id, l.on_hand, to_char(l.expiration_date, 'YYYY-MM-DD') AS expires
           FROM inventory_lots l JOIN inventory_items i ON i.id = l.item_id AND i.archived_at IS NULL
          WHERE l.org_id = $1 AND l.site_id = $2 AND l.item_id = ANY ($3::uuid[]) AND l.on_hand > 0
            AND (l.expiration_date IS NULL OR l.expiration_date >= ${TODAY})
          ORDER BY l.id FOR UPDATE OF l`, [orgId, c.siteId, [...wanted.keys()]]);
      const take: { lotId: string; units: number }[] = [];
      const short: Short["lines"] = [];
      for (const [itemId, requested] of wanted) {
        const mine = lots.filter((l) => l.item_id === itemId)
          .sort((a, b) => (a.expires ?? "9999").localeCompare(b.expires ?? "9999") || a.id.localeCompare(b.id));
        let left = requested;
        for (const l of mine) {
          const n = Math.min(left, l.on_hand);
          if (n > 0) take.push({ lotId: l.id, units: n });
          left -= n;
        }
        if (left > 0) short.push({ itemId, requested, available: requested - left });
      }
      if (short.length) throw new Short(short);
      const operationId = randomUUID();
      for (const t of take) {
        await postLedger(tx, { orgId, lotId: t.lotId, type: "OUTBOUND_POS", quantity: -t.units, operationId, actorId: userId, eventId: c.eventId, distributionId });
      }
      await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action: "DISTRIBUTION_RECORDED", subjectType: "distribution", subjectId: distributionId });
      return { status: "RECORDED", distributionId };
    });
  } catch (err) {
    if (err instanceof Short) return { status: "SHORT", lines: err.lines };
    throw fromDbError(err);
  }
}

/** Puts a checkout's stock back, once. Managers any time; the counter who recorded it within UNDO_MINUTES. */
export async function voidDistribution(driver: Driver, userId: string, orgId: string, distributionId: unknown, reason: unknown): Promise<void> {
  const id = parseOrThrow(uuid, distributionId);
  const why = parseOrThrow(z.string().trim().min(3, "Say why").max(480), reason);
  try {
    await runIn(driver, { kind: "system" }, async (tx) => {
      const level = await assertInventory(tx, userId, orgId, "COUNTER");
      const d = await tx.query<{ recorded_by: string; voided: boolean; fresh: boolean }>(
        `SELECT recorded_by, voided_at IS NOT NULL AS voided, recorded_at > now() - make_interval(mins => $3) AS fresh
           FROM distributions WHERE id = $1 AND org_id = $2 FOR UPDATE`, [id, orgId, UNDO_MINUTES]);
      if (!d.length || (level !== "MANAGER" && d[0].recorded_by !== userId)) throw new AppError("NOT_FOUND", "Checkout not found.");
      if (d[0].voided) throw new AppError("CONFLICT", "This checkout was already voided.");
      if (level !== "MANAGER" && !d[0].fresh) throw new AppError("FORBIDDEN", `You can undo a checkout for ${UNDO_MINUTES} minutes. Ask an inventory manager to void it.`);
      const rows = await tx.query<{ id: string; lot_id: string; quantity: number; event_id: string | null }>(
        `SELECT id, lot_id, quantity, event_id FROM inventory_transactions WHERE distribution_id = $1 ORDER BY lot_id`, [id]);
      const operationId = randomUUID();
      for (const r of rows) {
        await postLedger(tx, {
          orgId, lotId: r.lot_id, type: "ADJUSTMENT", quantity: -r.quantity, operationId, actorId: userId, eventId: r.event_id, reversesId: r.id, reason: `Checkout voided: ${why}`,
        });
      }
      await tx.query(`UPDATE distributions SET voided_at = now(), voided_by = $2 WHERE id = $1`, [id, userId]);
      await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action: "DISTRIBUTION_VOIDED", subjectType: "distribution", subjectId: id, details: { operationId, reason: why } });
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

export const DISTRIBUTION_PAGE_SIZE = 25;
export type DistributionRow = {
  id: string; at: Date; siteName: string; eventName: string | null; householdSize: number | null; householdZip: string | null; recordedBy: string;
  voided: boolean; canVoid: boolean; lines: { name: string; unit: string; units: number }[];
};

/** Checkouts, newest first: all of them for managers, a counter's own otherwise. */
export async function listDistributions(
  driver: Driver, userId: string, orgId: string, raw: unknown = {},
): Promise<{ level: InventoryLevel; rows: DistributionRow[]; page: number; hasMore: boolean }> {
  const { page } = parseOrThrow(z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1) }), raw);
  const level = await inventoryLevel(driver, userId, orgId);
  const rows = await readInventory(driver, userId, orgId, "COUNTER", (tx) => tx.query<{
    id: string; recorded_at: Date; site_name: string; event_id: string | null; household_size: number | null; household_zip: string | null;
    recorded_by: string; voided: boolean; fresh: boolean; lines: { name: string; unit: string; units: number }[];
  }>(
    `SELECT d.id, d.recorded_at, s.name AS site_name, d.household_size, d.household_zip, d.recorded_by, d.voided_at IS NOT NULL AS voided,
            d.event_id, d.recorded_at > now() - make_interval(mins => $4) AS fresh,
            (SELECT jsonb_agg(jsonb_build_object('name', x.name, 'unit', x.unit, 'units', x.units) ORDER BY x.name)
               FROM (SELECT i.name, i.unit_of_measure AS unit, -sum(t.quantity)::int AS units
                       FROM inventory_transactions t JOIN inventory_lots l ON l.id = t.lot_id JOIN inventory_items i ON i.id = l.item_id
                      WHERE t.distribution_id = d.id GROUP BY i.id) x) AS lines
       FROM distributions d JOIN staging_sites s ON s.id = d.site_id
      WHERE d.org_id = $1 ORDER BY d.recorded_at DESC, d.id LIMIT $2 OFFSET $3`,
    [orgId, DISTRIBUTION_PAGE_SIZE + 1, (page - 1) * DISTRIBUTION_PAGE_SIZE, UNDO_MINUTES]));
  const shown = rows.slice(0, DISTRIBUTION_PAGE_SIZE);
  const names = await userNames(driver, shown.map((r) => r.recorded_by));
  const events = await runIn(driver, { kind: "system" }, (tx) =>
    tx.query<{ id: string; name: string }>(`SELECT id, name FROM events WHERE id = ANY ($1::uuid[])`, [shown.flatMap((r) => r.event_id ?? [])]));
  return {
    level: level!, page, hasMore: rows.length > DISTRIBUTION_PAGE_SIZE,
    rows: shown.map((r) => ({
      id: r.id, at: r.recorded_at, siteName: r.site_name, eventName: events.find((e) => e.id === r.event_id)?.name ?? null,
      householdSize: r.household_size, householdZip: r.household_zip, recordedBy: names.get(r.recorded_by) ?? "Someone",
      voided: r.voided, canVoid: !r.voided && (level === "MANAGER" || r.fresh), lines: r.lines ?? [],
    })),
  };
}
