import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDriver, type Driver } from "@/server/db";
import { runIn, type DbContext } from "@/server/db/context";
import { migrate } from "@/server/db/migrate";
import { checkout, getCatalog, listDistributions, voidDistribution } from "@/server/modules/distributions";
import {
  addBarcode, countLot, createItem, getItem, inventoryLevel, listInventory, receiveStock, setItemArchived, transferLot, updateItem, writeOffLot,
} from "@/server/modules/inventory";
import { freshDb } from "./helpers/db";
import { grantInventory, grantRole, makeOrg, makeUser, siteAt } from "./helpers/fixtures";

/** Stock, the ledger, checkouts and voids (migration 0026). */

let db: Driver;
let orgA: string, orgB: string, siteA: string, siteA2: string, siteB: string;
let manager: string, counter: string, counter2: string, member: string, other: string, hq: string;
const code = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e as { code?: string }).code ?? "ERR");
const as = <T>(ctx: DbContext, sql: string, params: unknown[] = []) => runIn(db, ctx, (tx) => tx.query<T>(sql, params));
const sys = <T>(sql: string, params: unknown[] = []) => as<T>({ kind: "system" }, sql, params);
const item = (over: Record<string, unknown> = {}) => ({ name: `Item ${randomUUID()}`, sku: "", category: "WATER", unit: "bottle", lowStockThreshold: "", barcode: "", ...over });
const onHand = async (itemId: string) => (await sys<{ n: number }>(`SELECT coalesce(sum(on_hand), 0)::int AS n FROM inventory_lots WHERE item_id = $1`, [itemId]))[0].n;
async function stocked(quantity: number, over: Record<string, unknown> = {}, itemOver: Record<string, unknown> = {}) {
  const id = await createItem(db, manager, orgA, item(itemOver));
  await receiveStock(db, manager, orgA, id, { siteId: siteA, quantity, ...over });
  return id;
}
const cart = (lines: [string, number][], over: Record<string, unknown> = {}) => ({
  clientRef: randomUUID(), siteId: siteA, eventId: null, household: { size: null, zip: null }, lines: lines.map(([itemId, units]) => ({ itemId, units })), ...over,
});

beforeAll(async () => {
  db = await freshDb();
  [manager, counter, counter2, member, other, hq] = await Promise.all(["i-mgr", "i-ctr", "i-ctr2", "i-mem", "i-oth", "i-hq"].map((n) => makeUser(db, `${n}@example.test`)));
  await grantRole(db, hq, "PLATFORM_ADMIN");
  const role = "VIEWER" as const;
  orgA = await makeOrg(db, { name: "Stock A", members: [manager, counter, counter2, member].map((userId) => ({ userId, role })) });
  orgB = await makeOrg(db, { name: "Stock B", members: [{ userId: other, role: "ORG_ADMIN" }] });
  await grantInventory(db, orgA, manager, "MANAGER");
  await grantInventory(db, orgA, counter, "COUNTER");
  await grantInventory(db, orgA, counter2, "COUNTER");
  await grantInventory(db, orgB, other, "MANAGER");
  siteA = await siteAt(db, manager, orgA, "28801");
  siteA2 = await siteAt(db, manager, orgA, "28806");
  siteB = await siteAt(db, other, orgB, "28801");
});
afterAll(async () => db?.close());

describe("who may see and change stock", () => {
  it("needs a grant, not just membership, and stays inside the organization", async () => {
    const id = await stocked(5);
    expect(await inventoryLevel(db, member, orgA)).toBeNull();
    expect(await code(listInventory(db, member, orgA))).toBe("FORBIDDEN");
    expect(await code(listInventory(db, other, orgA))).toBe("NOT_FOUND");
    expect(await code(getItem(db, other, orgB, id))).toBe("NOT_FOUND");
    expect(await code(getItem(db, counter, orgA, id))).toBe("FORBIDDEN");
    expect(await code(createItem(db, counter, orgA, item()))).toBe("FORBIDDEN");
    expect(await code(receiveStock(db, other, orgB, id, { siteId: siteB, quantity: 1 }))).toBe("NOT_FOUND");
    expect(await code(receiveStock(db, manager, orgA, id, { siteId: siteB, quantity: 1 }))).toBe("VALIDATION");
  });

  it("row-level security agrees, and no request role can write", async () => {
    const id = await stocked(5);
    const seen = async (userId: string, table: string) =>
      (await as<{ n: number }>({ kind: "viewer", userId }, `SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgA]))[0].n;
    expect(await seen(member, "inventory_items")).toBe(0);
    expect(await seen(other, "inventory_lots")).toBe(0);
    expect(await seen(counter, "inventory_items")).toBeGreaterThan(0);
    expect(await seen(counter, "inventory_transactions")).toBe(0);
    expect(await seen(hq, "inventory_transactions")).toBeGreaterThan(0);
    expect(await code(as({ kind: "viewer", userId: manager }, `UPDATE inventory_items SET name = 'x' WHERE id = $1`, [id]))).toBe("42501");
    expect(await code(as({ kind: "viewer", userId: manager }, `SELECT * FROM org_invitations`))).toBe("42501");
    expect(await code(as({ kind: "anon" }, `SELECT * FROM inventory_items`))).toBe("42501");
  });

  it("ends as soon as the grant does", async () => {
    await sys(`UPDATE org_inventory_grants SET revoked_at = now() WHERE user_id = $1`, [counter2]);
    expect(await code(getCatalog(db, counter2, orgA, siteA))).toBe("FORBIDDEN");
    await sys(`UPDATE org_inventory_grants SET revoked_at = NULL WHERE user_id = $1`, [counter2]);
  });
});

describe("the ledger", () => {
  it("is the only way to change a balance, and is never edited", async () => {
    const id = await stocked(5);
    expect(await code(sys(`UPDATE inventory_lots SET on_hand = 99 WHERE item_id = $1`, [id]))).toBe("42501");
    expect(await code(sys(`UPDATE inventory_transactions SET quantity = 99`))).toBe("42501");
    expect(await code(sys(`DELETE FROM inventory_transactions`))).toBe("42501");
    expect(await onHand(id)).toBe(5);
  });

  it("receives, counts, writes off and moves stock", async () => {
    const id = await stocked(10, { lotNumber: "L1", expirationDate: "2099-01-31", donorSource: "Costco" });
    await receiveStock(db, manager, orgA, id, { siteId: siteA, quantity: 5, lotNumber: "L1", expirationDate: "2099-01-31", donorSource: "Costco" });
    const lot = (await getItem(db, manager, orgA, id)).lots;
    expect(lot).toMatchObject([{ onHand: 15, expirationDate: "2099-01-31", donorSource: "Costco" }]); // same lot, one row
    await countLot(db, manager, orgA, lot[0].id, { counted: 12, expected: 15 });
    expect(await code(countLot(db, manager, orgA, lot[0].id, { counted: 9, expected: 15 }))).toBe("CONFLICT"); // moved meanwhile
    await writeOffLot(db, manager, orgA, lot[0].id, { quantity: 2, reason: "Water damage" });
    expect(await code(writeOffLot(db, manager, orgA, lot[0].id, { quantity: 11, reason: "Water damage" }))).toBe("CONFLICT");
    await transferLot(db, manager, orgA, lot[0].id, { quantity: 4, siteId: siteA2 });
    expect(await code(transferLot(db, manager, orgA, lot[0].id, { quantity: 1, siteId: siteB }))).toBe("VALIDATION");
    expect(await code(transferLot(db, manager, orgA, lot[0].id, { quantity: 1, siteId: siteA }))).toBe("VALIDATION");
    const d = await getItem(db, manager, orgA, id);
    expect(d.lots.map((l) => [l.siteId, l.onHand, l.lotNumber]).sort()).toEqual([[siteA, 6, "L1"], [siteA2, 4, "L1"]].sort());
    expect(d.history.map((h) => h.quantity).reduce((a, b) => a + b)).toBe(await onHand(id));
    expect(d.history.filter((h) => h.type === "TRANSFER").map((h) => h.quantity).sort()).toEqual([-4, 4]);
  });

  it("protects codes, units and items with stock", async () => {
    const id = await stocked(5, {}, { sku: "WTR-1", barcode: "012345" });
    expect(await code(createItem(db, manager, orgA, item({ sku: "wtr-1" })))).toBe("CONFLICT");
    expect(await code(createItem(db, manager, orgA, item({ barcode: "012345" })))).toBe("CONFLICT");
    // A 12-digit UPC is the same code as its 13-digit EAN.
    await createItem(db, manager, orgA, item({ barcode: "036000291452" }));
    expect(await code(createItem(db, manager, orgA, item({ barcode: "0036000291452" })))).toBe("CONFLICT");
    expect(await code(createItem(db, manager, orgA, item({ barcode: "036000291469" })))).toBe("OK");
    expect(await code(createItem(db, other, orgB, item({ sku: "WTR-1", barcode: "012345" })))).toBe("OK"); // another organization's codes are its own
    expect(await code(updateItem(db, manager, orgA, id, item({ unit: "case" })))).toBe("CONFLICT");
    expect(await code(setItemArchived(db, manager, orgA, id, true))).toBe("CONFLICT");
  });

  it("flags low and expired stock", async () => {
    const id = await stocked(3, { expirationDate: "2020-01-01" }, { name: "Old formula", lowStockThreshold: "5" });
    await receiveStock(db, manager, orgA, id, { siteId: siteA, quantity: 4 });
    expect((await listInventory(db, counter, orgA, { q: "old form" }))[0]).toMatchObject({ onHand: 4, expired: 3, low: true });
    expect((await listInventory(db, counter, orgA, { show: "low" })).map((i) => i.id)).toContain(id);
  });
});

describe("checkout", () => {
  it("takes the earliest expiry first and never expired stock", async () => {
    const id = await stocked(5);
    await receiveStock(db, manager, orgA, id, { siteId: siteA, quantity: 5, expirationDate: "2099-06-01" });
    await receiveStock(db, manager, orgA, id, { siteId: siteA, quantity: 5, expirationDate: "2098-06-01" });
    await receiveStock(db, manager, orgA, id, { siteId: siteA, quantity: 5, expirationDate: "2020-06-01" });
    expect((await getCatalog(db, counter, orgA, siteA)).items.find((i) => i.id === id)?.onHand).toBe(15);
    expect(await checkout(db, counter, orgA, cart([[id, 7]]))).toMatchObject({ status: "RECORDED" });
    const left = Object.fromEntries((await getItem(db, manager, orgA, id)).lots.map((l) => [l.expirationDate, l.onHand]));
    expect(left).toEqual({ "2020-06-01": 5, "2099-06-01": 3, null: 5 });
  });

  it("hands out everything or nothing, and says what is left", async () => {
    const plenty = await stocked(10);
    const scarce = await stocked(1);
    expect(await checkout(db, counter, orgA, cart([[plenty, 2], [scarce, 1], [scarce, 1]]))).toEqual({
      status: "SHORT", lines: [{ itemId: scarce, requested: 2, available: 1 }],
    });
    expect([await onHand(plenty), await onHand(scarce)]).toEqual([10, 1]);
    expect(await sys(`SELECT 1 FROM distributions d WHERE NOT EXISTS (SELECT 1 FROM inventory_transactions t WHERE t.distribution_id = d.id)`)).toEqual([]);
  });

  it("records a retry once, and refuses a changed cart under the same reference", async () => {
    const id = await stocked(10);
    const c = cart([[id, 2]], { household: { size: 4, zip: "28801" } });
    const first = await checkout(db, counter, orgA, c);
    expect(await checkout(db, counter, orgA, c)).toEqual({ ...first, status: "ALREADY_RECORDED" });
    expect(await code(checkout(db, counter, orgA, { ...c, lines: [{ itemId: id, units: 3 }] }))).toBe("CONFLICT");
    expect(await code(checkout(db, counter2, orgA, c))).toBe("CONFLICT");
    expect(await onHand(id)).toBe(8);
  });

  it("refuses other organizations' items and sites, closed disasters and extra household details", async () => {
    const id = await stocked(5);
    const theirs = await createItem(db, other, orgB, item());
    await receiveStock(db, other, orgB, theirs, { siteId: siteB, quantity: 5 });
    expect(await checkout(db, counter, orgA, cart([[theirs, 1]]))).toMatchObject({ status: "SHORT" });
    expect(await code(checkout(db, counter, orgA, cart([[id, 1]], { siteId: siteB })))).toBe("VALIDATION");
    expect(await code(checkout(db, member, orgA, cart([[id, 1]])))).toBe("FORBIDDEN");
    expect(await code(checkout(db, counter, orgA, cart([[id, 1]], { household: { size: 1, zip: null, name: "Pat" } })))).toBe("VALIDATION");
    const closed = await sys<{ id: string }>(
      `INSERT INTO events (name, slug, hazard_type, status, starts_on, closed_on) VALUES ('Old storm', 'old-storm', 'FLOOD', 'CLOSED', '2020-01-01', '2020-02-01') RETURNING id`);
    expect(await code(checkout(db, counter, orgA, cart([[id, 1]], { eventId: closed[0].id })))).toBe("VALIDATION");
  });
});

describe("voids", () => {
  const record = async (id: string, who = counter) => ((await checkout(db, who, orgA, cart([[id, 2]]))) as { distributionId: string }).distributionId;

  it("puts stock back once", async () => {
    const id = await stocked(5);
    const d = await record(id);
    expect(await code(voidDistribution(db, counter2, orgA, d, "Not mine"))).toBe("NOT_FOUND");
    await voidDistribution(db, counter, orgA, d, "Wrong item");
    expect(await onHand(id)).toBe(5);
    expect(await code(voidDistribution(db, manager, orgA, d, "Wrong item"))).toBe("CONFLICT");
    const mine = await listDistributions(db, counter, orgA);
    expect(mine.rows.find((r) => r.id === d)).toMatchObject({ voided: true, canVoid: false, lines: [{ units: 2 }] });
    expect((await listDistributions(db, counter2, orgA)).rows.some((r) => r.id === d)).toBe(false);
  });

  it("after 15 minutes needs a manager", async () => {
    const id = await stocked(5);
    const d = await record(id);
    await sys(`UPDATE distributions SET recorded_at = now() - interval '16 minutes' WHERE id = $1`, [d]);
    expect(await code(voidDistribution(db, counter, orgA, d, "Too late"))).toBe("FORBIDDEN");
    expect(await code(voidDistribution(db, manager, orgA, d, "Miscounted"))).toBe("OK");
  });
});

it("a case barcode adds a case", async () => {
  const id = await stocked(48);
  await addBarcode(db, manager, orgA, id, { barcode: "CASE-24", label: "case", units: "24" });
  expect((await getCatalog(db, counter, orgA, siteA)).items.find((i) => i.id === id)?.barcodes).toEqual([{ barcode: "CASE-24", units: 24 }]);
});

// PGlite runs one transaction at a time, so only a real server can prove the row locks. See tests/volunteers.test.ts.
describe.skipIf(!process.env.DATABASE_URL)("two counters on real PostgreSQL", () => {
  it("never hands out the last unit twice, and never deadlocks", async () => {
    const pg = await createDriver({ databaseUrl: process.env.DATABASE_URL });
    try {
      await migrate(pg);
      const u = await makeUser(pg, `race-stock-${Date.now()}@example.test`);
      const org = await makeOrg(pg, { name: `Race Stock ${Date.now()}`, members: [{ userId: u, role: "ORG_ADMIN" }] });
      await grantInventory(pg, org, u, "MANAGER");
      const site = await siteAt(pg, u, org, "28801");
      const [a, b] = [await createItem(pg, u, org, item()), await createItem(pg, u, org, item())];
      for (const id of [a, b]) await receiveStock(pg, u, org, id, { siteId: site, quantity: 5 });
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
        checkout(pg, u, org, cart(i % 2 ? [[a, 1], [b, 1]] : [[b, 1], [a, 1]], { siteId: site }))));
      expect(results.filter((r) => r.status === "RECORDED")).toHaveLength(5);
      expect(results.filter((r) => r.status === "SHORT")).toHaveLength(7);
      const same = cart([[a, 1]], { siteId: site });
      await receiveStock(pg, u, org, a, { siteId: site, quantity: 5 });
      const retries = await Promise.all(Array.from({ length: 6 }, () => checkout(pg, u, org, same)));
      expect(retries.filter((r) => r.status === "RECORDED")).toHaveLength(1);
      expect(retries.filter((r) => r.status === "ALREADY_RECORDED")).toHaveLength(5);
    } finally {
      await pg.close();
    }
  });
});
