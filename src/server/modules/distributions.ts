import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_CHECKOUT_LINES, MAX_CHECKOUT_UNITS, MAX_SYNC_BATCH, OFFLINE_HOLD_HOURS, UNDO_MINUTES, type InventoryLevel, type ItemCategory } from "@/lib/inventory";
import type { Driver, Tx } from "../db";
import { runIn } from "../db/context";
import { AppError, fromDbError } from "../errors";
import { parseOrThrow } from "./identity";
import {
  assertInventory, assertOpenEvent, assertSite, findOrCreateLot, inventoryLevel, postLedger, readInventory, USABLE, userNames, writeInventory,
} from "./inventory";
import { writeAudit } from "./shared";

/**
 * The counter (migrations 0026, 0027): what can be handed out at a site, checkouts, ones made offline, and voids. A checkout records household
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

type Cart = z.infer<typeof checkoutSchema>;

function wantedUnits(c: Cart): Map<string, number> {
  const wanted = new Map<string, number>();
  for (const l of c.lines) wanted.set(l.itemId, (wanted.get(l.itemId) ?? 0) + l.units);
  return wanted;
}

/** The checkout already recorded under this reference, if any. A different checkout or person under it is a conflict. */
async function findRecorded(tx: Tx, userId: string, orgId: string, c: Cart): Promise<string | null> {
  const before = await tx.query<{ id: string; mine: boolean; item_id: string; units: number }>(
    `SELECT d.id, d.recorded_by = $3 AND d.site_id = $4 AND d.event_id IS NOT DISTINCT FROM $5::uuid
              AND d.household_size IS NOT DISTINCT FROM $6::smallint AND d.household_zip IS NOT DISTINCT FROM $7::text AS mine, l.item_id, -sum(t.quantity)::int AS units
       FROM distributions d JOIN inventory_transactions t ON t.distribution_id = d.id JOIN inventory_lots l ON l.id = t.lot_id
      WHERE d.org_id = $1 AND d.client_ref = $2 GROUP BY d.id, l.item_id`,
    [orgId, c.clientRef, userId, c.siteId, c.eventId, c.household.size, c.household.zip]);
  if (!before.length) return null;
  const wanted = wantedUnits(c);
  if (!before[0].mine || before.length !== wanted.size || before.some((b) => wanted.get(b.item_id) !== b.units)) {
    throw new AppError("CONFLICT", "This checkout was already recorded with different details. Check recent distributions before trying again.");
  }
  return before[0].id;
}

/**
 * Records one checkout, taking the earliest expiry first.
 *
 * Online (offlineAt null) it hands out every line or nothing. A checkout made offline has already left the counter, so it
 * is always recorded: a closed disaster, site or item is accepted, expiry is judged on the day it happened, and missing
 * stock is added back as an adjustment and listed for a manager.
 */
async function record(tx: Tx, userId: string, orgId: string, c: Cart, offlineAt: Date | null): Promise<{ status: "RECORDED" | "ALREADY_RECORDED"; distributionId: string }> {
  const wanted = wantedUnits(c);
  const created = await tx.query<{ id: string }>(
    `INSERT INTO distributions (org_id, site_id, event_id, client_ref, household_size, household_zip, recorded_by, occurred_at, offline)
     SELECT $1, s.id, $3::uuid, $4::uuid, $5::smallint, $6::text, $7::uuid, coalesce($8::timestamptz, now()), $8::timestamptz IS NOT NULL
       FROM staging_sites s WHERE s.id = $2 AND s.org_id = $1
     ON CONFLICT (org_id, client_ref) DO NOTHING RETURNING id`,
    [orgId, c.siteId, c.eventId, c.clientRef, c.household.size, c.household.zip, userId, offlineAt]);
  if (!created.length) {
    const before = await findRecorded(tx, userId, orgId, c);
    if (before) return { status: "ALREADY_RECORDED", distributionId: before };
    throw new AppError("VALIDATION", "Choose one of your active sites.", { siteId: ["Choose one of your active sites"] });
  }
  if (!offlineAt) {
    await assertSite(tx, orgId, c.siteId);
    await assertOpenEvent(tx, c.eventId);
  }
  const distributionId = created[0].id;
  // One fixed lock order, so two counters can wait for each other but never deadlock.
  const lots = await tx.query<{ id: string; item_id: string; on_hand: number; expires: string | null }>(
    `SELECT l.id, l.item_id, l.on_hand, to_char(l.expiration_date, 'YYYY-MM-DD') AS expires
       FROM inventory_lots l JOIN inventory_items i ON i.id = l.item_id
      WHERE l.org_id = $1 AND l.site_id = $2 AND l.item_id = ANY ($3::uuid[])
        AND ($4::timestamptz IS NOT NULL OR (l.on_hand > 0 AND i.archived_at IS NULL))
        AND (l.expiration_date IS NULL OR l.expiration_date >= (coalesce($4::timestamptz, now()) AT TIME ZONE 'America/New_York')::date)
      ORDER BY l.id FOR UPDATE OF l`, [orgId, c.siteId, [...wanted.keys()], offlineAt]);
  const take: { lotId: string; units: number; missing: number }[] = [];
  const short: Short["lines"] = [];
  for (const [itemId, requested] of [...wanted].sort(([a], [b]) => a.localeCompare(b))) {
    const mine = lots.filter((l) => l.item_id === itemId)
      .sort((a, b) => (a.expires ?? "9999").localeCompare(b.expires ?? "9999") || a.id.localeCompare(b.id));
    let left = requested;
    for (const l of mine) {
      const n = Math.min(left, l.on_hand);
      if (n > 0) take.push({ lotId: l.id, units: n, missing: 0 });
      left -= n;
    }
    if (left > 0) {
      short.push({ itemId, requested, available: requested - left });
      if (offlineAt) {
        const lotId = mine.at(-1)?.id
          ?? await findOrCreateLot(tx, orgId, { itemId, siteId: c.siteId, lotNumber: null, expirationDate: null, donorSource: null });
        const same = take.find((t) => t.lotId === lotId);
        if (same) { same.units += left; same.missing = left; } else take.push({ lotId, units: left, missing: left });
      }
    }
  }
  if (short.length && !offlineAt) throw new Short(short);
  const operationId = randomUUID();
  const entry = { orgId, operationId, actorId: userId, eventId: c.eventId, occurredAt: offlineAt };
  for (const t of take) {
    if (t.missing) await postLedger(tx, { ...entry, lotId: t.lotId, type: "ADJUSTMENT", quantity: t.missing, reason: "Offline shortfall" });
    await postLedger(tx, { ...entry, lotId: t.lotId, type: "OUTBOUND_POS", quantity: -t.units, distributionId });
  }
  for (const s of short) {
    await tx.query(`INSERT INTO distribution_shortfalls (org_id, distribution_id, item_id, units) VALUES ($1, $2, $3, $4)`,
      [orgId, distributionId, s.itemId, s.requested - s.available]);
  }
  await writeAudit(tx, {
    actorUserId: userId, actorOrgId: orgId, action: "DISTRIBUTION_RECORDED", subjectType: "distribution", subjectId: distributionId,
    details: offlineAt ? { offline: true, occurredAt: offlineAt.toISOString(), shortItems: short.length } : {},
  });
  return { status: "RECORDED", distributionId };
}

/** Hands out every line or nothing, taking the earliest expiry first. */
export async function checkout(driver: Driver, userId: string, orgId: string, raw: unknown): Promise<CheckoutResult> {
  const c = parseOrThrow(checkoutSchema, raw);
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      await assertInventory(tx, userId, orgId, "COUNTER");
      return record(tx, userId, orgId, c, null);
    });
  } catch (err) {
    if (err instanceof Short) return { status: "SHORT", lines: err.lines };
    throw fromDbError(err);
  }
}

// ---------------------------------------------------------------------------
// Checkouts made offline
// ---------------------------------------------------------------------------

const offlineSchema = checkoutSchema.extend({ occurredAt: z.iso.datetime() });
const holdPayload = checkoutSchema.pick({ eventId: true, household: true, lines: true });

export type SyncResult = {
  clientRef: string | null;
  /** RETRY: not recorded, but worth sending again. REFUSED: it never will be, and message says why. */
  status: "RECORDED" | "ALREADY_RECORDED" | "HELD" | "REFUSED" | "RETRY";
  message?: string;
};

/**
 * Records checkouts a device kept while it had no connection. Each is its own transaction with its own answer, in the order
 * sent, so one bad entry cannot hold back the others. Safe to send again: clientRef makes each one count once.
 */
export async function syncCheckouts(driver: Driver, userId: string, orgId: string, raw: unknown): Promise<{ results: SyncResult[] }> {
  const b = parseOrThrow(z.object({ userId: uuid, checkouts: z.array(z.unknown()).min(1).max(MAX_SYNC_BATCH) }).strict(), raw);
  if (b.userId !== userId) throw new AppError("FORBIDDEN", "These checkouts were recorded by someone else. They have to sign in to send them.");
  await runIn(driver, { kind: "system" }, (tx) => assertInventory(tx, userId, orgId, "COUNTER"));
  const results: SyncResult[] = [];
  for (const one of b.checkouts) {
    const ref = (one as { clientRef?: unknown } | null)?.clientRef;
    results.push({ clientRef: typeof ref === "string" ? ref : null, ...(await syncOne(driver, userId, orgId, one)) });
  }
  return { results };
}

async function syncOne(driver: Driver, userId: string, orgId: string, raw: unknown): Promise<Omit<SyncResult, "clientRef">> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { occurredAt, ...c } = parseOrThrow(offlineSchema, raw);
      const at = new Date(Math.min(Date.parse(occurredAt), Date.now())); // a device clock that runs ahead
      return await runIn(driver, { kind: "system" }, async (tx) => {
        await assertInventory(tx, userId, orgId, "COUNTER");
        if (await findRecorded(tx, userId, orgId, c)) return { status: "ALREADY_RECORDED" as const };
        const payload = JSON.stringify(holdPayload.parse({ eventId: c.eventId, household: c.household, lines: c.lines }));
        // Once a manager has it, that decision stands, whatever time a later copy claims.
        const before = (await tx.query<{ payload: unknown; same: boolean }>(
          `SELECT payload, recorded_by = $3 AND site_id = $4 AS same FROM offline_checkout_holds WHERE org_id = $1 AND client_ref = $2`,
          [orgId, c.clientRef, userId, c.siteId]))[0];
        if (before) {
          if (before.same && JSON.stringify(holdPayload.parse(before.payload)) === payload) return { status: "HELD" as const };
          throw new AppError("CONFLICT", "A different checkout was already sent under this reference.");
        }
        // It may have closed since, but it must have been open once.
        if (c.eventId && !(await tx.query(`SELECT 1 FROM events WHERE id = $1 AND status <> 'DRAFT'`, [c.eventId])).length) {
          throw new AppError("VALIDATION", "The disaster in this checkout was never open.");
        }
        const items = [...wantedUnits(c).keys()];
        const known = await tx.query(`SELECT 1 FROM inventory_items WHERE org_id = $1 AND id = ANY ($2::uuid[])`, [orgId, items]);
        if (known.length !== items.length) throw new AppError("VALIDATION", "An item in this checkout isn't in your inventory.");
        if (Date.now() - at.getTime() <= OFFLINE_HOLD_HOURS * 3_600_000) return { status: (await record(tx, userId, orgId, c, at)).status };
        const held = await tx.query<{ id: string }>(
          `INSERT INTO offline_checkout_holds (org_id, site_id, client_ref, payload, occurred_at, recorded_by) VALUES ($1, $2, $3, $4::jsonb, $5, $6)
           ON CONFLICT (org_id, client_ref) DO NOTHING RETURNING id`,
          [orgId, c.siteId, c.clientRef, payload, at, userId]);
        if (held.length) {
          await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action: "OFFLINE_CHECKOUT_HELD", subjectType: "offline_checkout", subjectId: held[0].id });
        }
        return { status: "HELD" as const };
      });
    } catch (err) {
      const pg = err instanceof AppError ? "" : (err as { code?: string })?.code ?? "";
      if (err instanceof AppError || /^2[23]/.test(pg)) return { status: "REFUSED", message: fromDbError(err).message };
      if ((pg === "40P01" || pg === "40001") && attempt < 3) continue;
      console.error("offline checkout not recorded", { code: pg, name: (err as Error)?.name });
      return { status: "RETRY" };
    }
  }
}

export type ReviewList = {
  held: { id: string; at: Date; siteName: string; householdSize: number | null; householdZip: string | null; recordedBy: string; lines: { name: string; unit: string; units: number }[] }[];
  shortfalls: { distributionId: string; itemId: string; name: string; unit: string; units: number; siteName: string; at: Date; recordedBy: string }[];
};

/** What offline checkouts left for a manager: ones that arrived too late, and stock that ran short. */
export async function listReview(driver: Driver, userId: string, orgId: string): Promise<ReviewList> {
  const r = await readInventory(driver, userId, orgId, "MANAGER", async (tx) => ({
    held: await tx.query<{ id: string; occurred_at: Date; site_name: string; household_size: number | null; household_zip: string | null; recorded_by: string; lines: { name: string; unit: string; units: number }[] }>(
      `SELECT h.id, h.occurred_at, s.name AS site_name, (h.payload->'household'->>'size')::int AS household_size, h.payload->'household'->>'zip' AS household_zip, h.recorded_by,
              (SELECT jsonb_agg(jsonb_build_object('name', i.name, 'unit', i.unit_of_measure, 'units', x.units) ORDER BY i.name)
                 FROM jsonb_to_recordset(h.payload->'lines') AS x("itemId" uuid, units int) JOIN inventory_items i ON i.id = x."itemId") AS lines
         FROM offline_checkout_holds h JOIN staging_sites s ON s.id = h.site_id
        WHERE h.org_id = $1 AND h.status = 'WAITING' ORDER BY h.occurred_at, h.id LIMIT 100`, [orgId]),
    shortfalls: await tx.query<{ distribution_id: string; item_id: string; name: string; unit: string; units: number; site_name: string; occurred_at: Date; recorded_by: string }>(
      `SELECT f.distribution_id, f.item_id, i.name, i.unit_of_measure AS unit, f.units, s.name AS site_name, d.occurred_at, d.recorded_by
         FROM distribution_shortfalls f JOIN distributions d ON d.id = f.distribution_id JOIN inventory_items i ON i.id = f.item_id JOIN staging_sites s ON s.id = d.site_id
        WHERE f.org_id = $1 AND f.reviewed_at IS NULL AND d.voided_at IS NULL ORDER BY d.occurred_at, f.distribution_id, i.name LIMIT 100`, [orgId]),
  }));
  const names = await userNames(driver, [...r.held, ...r.shortfalls].map((x) => x.recorded_by));
  const by = (id: string) => names.get(id) ?? "Someone";
  return {
    held: r.held.map((h) => ({ id: h.id, at: h.occurred_at, siteName: h.site_name, householdSize: h.household_size, householdZip: h.household_zip, recordedBy: by(h.recorded_by), lines: h.lines ?? [] })),
    shortfalls: r.shortfalls.map((f) => ({
      distributionId: f.distribution_id, itemId: f.item_id, name: f.name, unit: f.unit, units: f.units, siteName: f.site_name, at: f.occurred_at, recordedBy: by(f.recorded_by),
    })),
  };
}

/** Records a checkout that arrived too late, under the person who made it, or declines it with a reason. Once. */
export async function decideHeld(driver: Driver, userId: string, orgId: string, holdId: unknown, decision: "accept" | "decline", reason: unknown = null): Promise<void> {
  const id = parseOrThrow(uuid, holdId);
  const why = decision === "decline" ? parseOrThrow(z.object({ reason: z.string().trim().min(3, "Say why").max(500) }), { reason }).reason : null;
  await writeInventory(driver, userId, orgId, async (tx) => {
    const h = (await tx.query<{ site_id: string; client_ref: string; payload: unknown; occurred_at: Date; recorded_by: string; status: string }>(
      `SELECT site_id, client_ref, payload, occurred_at, recorded_by, status FROM offline_checkout_holds WHERE id = $1 AND org_id = $2 FOR UPDATE`, [id, orgId]))[0];
    if (!h) throw new AppError("NOT_FOUND", "Checkout not found.");
    if (h.status !== "WAITING") throw new AppError("CONFLICT", "Someone already decided this checkout.");
    const distributionId = decision === "accept"
      ? (await record(tx, h.recorded_by, orgId, { ...holdPayload.parse(h.payload), clientRef: h.client_ref, siteId: h.site_id }, new Date(h.occurred_at))).distributionId
      : null;
    await tx.query(
      `UPDATE offline_checkout_holds SET status = $2, decided_by = $3, decided_at = now(), reason = $4, distribution_id = $5 WHERE id = $1`,
      [id, distributionId ? "ACCEPTED" : "DECLINED", userId, why, distributionId]);
    await writeAudit(tx, {
      actorUserId: userId, actorOrgId: orgId, action: distributionId ? "OFFLINE_CHECKOUT_ACCEPTED" : "OFFLINE_CHECKOUT_DECLINED",
      subjectType: "offline_checkout", subjectId: id, details: distributionId ? { distributionId } : { reason: why },
    });
  });
}

/** A manager looked at the shelf. Any correction is a separate physical count. */
export async function markShortfallChecked(driver: Driver, userId: string, orgId: string, distributionId: unknown, itemId: unknown): Promise<void> {
  const [d, i] = [parseOrThrow(uuid, distributionId), parseOrThrow(uuid, itemId)];
  await writeInventory(driver, userId, orgId, async (tx) => {
    const done = await tx.query(
      `UPDATE distribution_shortfalls SET reviewed_at = now(), reviewed_by = $4 WHERE org_id = $1 AND distribution_id = $2 AND item_id = $3 AND reviewed_at IS NULL RETURNING 1`,
      [orgId, d, i, userId]);
    if (!done.length) throw new AppError("NOT_FOUND", "That shortfall was already checked.");
    await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action: "SHORTFALL_CHECKED", subjectType: "distribution", subjectId: d, details: { itemId: i } });
  });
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
      // The checkout's rows and, if stock ran short offline, the adjustment written with them. The checkout goes back first,
      // so no balance passes below zero.
      const rows = await tx.query<{ id: string; lot_id: string; quantity: number; event_id: string | null }>(
        `SELECT id, lot_id, quantity, event_id FROM inventory_transactions
          WHERE org_id = $2 AND operation_id IN (SELECT operation_id FROM inventory_transactions WHERE distribution_id = $1)
          ORDER BY quantity > 0, lot_id`, [id, orgId]);
      await tx.query(`SELECT 1 FROM inventory_lots WHERE id = ANY ($1::uuid[]) ORDER BY id FOR UPDATE`, [rows.map((r) => r.lot_id)]);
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
  id: string; at: Date; /** Set when it was made offline: when it reached the server. */ sentAt: Date | null; siteName: string; eventName: string | null; householdSize: number | null; householdZip: string | null; recordedBy: string;
  voided: boolean; canVoid: boolean; lines: { name: string; unit: string; units: number }[];
};

/** Checkouts, newest first: all of them for managers, a counter's own otherwise. */
export async function listDistributions(
  driver: Driver, userId: string, orgId: string, raw: unknown = {},
): Promise<{ level: InventoryLevel; rows: DistributionRow[]; page: number; hasMore: boolean }> {
  const { page } = parseOrThrow(z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1) }), raw);
  const level = await inventoryLevel(driver, userId, orgId);
  const rows = await readInventory(driver, userId, orgId, "COUNTER", (tx) => tx.query<{
    id: string; occurred_at: Date; sent_at: Date | null; site_name: string; event_id: string | null; household_size: number | null; household_zip: string | null;
    recorded_by: string; voided: boolean; fresh: boolean; lines: { name: string; unit: string; units: number }[];
  }>(
    `SELECT d.id, d.occurred_at, CASE WHEN d.offline THEN d.recorded_at END AS sent_at, s.name AS site_name, d.household_size, d.household_zip, d.recorded_by, d.voided_at IS NOT NULL AS voided,
            d.event_id, d.recorded_at > now() - make_interval(mins => $4) AS fresh,
            (SELECT jsonb_agg(jsonb_build_object('name', x.name, 'unit', x.unit, 'units', x.units) ORDER BY x.name)
               FROM (SELECT i.name, i.unit_of_measure AS unit, -sum(t.quantity)::int AS units
                       FROM inventory_transactions t JOIN inventory_lots l ON l.id = t.lot_id JOIN inventory_items i ON i.id = l.item_id
                      WHERE t.distribution_id = d.id GROUP BY i.id) x) AS lines
       FROM distributions d JOIN staging_sites s ON s.id = d.site_id
      WHERE d.org_id = $1 ORDER BY d.occurred_at DESC, d.id LIMIT $2 OFFSET $3`,
    [orgId, DISTRIBUTION_PAGE_SIZE + 1, (page - 1) * DISTRIBUTION_PAGE_SIZE, UNDO_MINUTES]));
  const shown = rows.slice(0, DISTRIBUTION_PAGE_SIZE);
  const names = await userNames(driver, shown.map((r) => r.recorded_by));
  const events = await runIn(driver, { kind: "system" }, (tx) =>
    tx.query<{ id: string; name: string }>(`SELECT id, name FROM events WHERE id = ANY ($1::uuid[])`, [shown.flatMap((r) => r.event_id ?? [])]));
  return {
    level: level!, page, hasMore: rows.length > DISTRIBUTION_PAGE_SIZE,
    rows: shown.map((r) => ({
      id: r.id, at: r.occurred_at, sentAt: r.sent_at, siteName: r.site_name, eventName: events.find((e) => e.id === r.event_id)?.name ?? null,
      householdSize: r.household_size, householdZip: r.household_zip, recordedBy: names.get(r.recorded_by) ?? "Someone",
      voided: r.voided, canVoid: !r.voided && (level === "MANAGER" || r.fresh), lines: r.lines ?? [],
    })),
  };
}
