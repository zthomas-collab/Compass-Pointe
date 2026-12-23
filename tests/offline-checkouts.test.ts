import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDriver, type Driver } from "@/server/db";
import { runIn, type DbContext } from "@/server/db/context";
import { migrate } from "@/server/db/migrate";
import {
  checkout, decideHeld, listDistributions, listReview, markShortfallChecked, syncCheckouts, voidDistribution,
} from "@/server/modules/distributions";
import { createItem, receiveStock, setItemArchived } from "@/server/modules/inventory";
import { freshDb } from "./helpers/db";
import { grantInventory, grantRole, makeOrg, makeUser, siteAt } from "./helpers/fixtures";

/** Checkouts a device kept while it had no connection (migration 0027). */

let db: Driver;
let orgA: string, orgB: string, siteA: string, siteB: string;
let manager: string, counter: string, counter2: string, member: string, other: string, hq: string;
const code = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e as { code?: string }).code ?? "ERR");
const as = <T>(ctx: DbContext, sql: string, params: unknown[] = []) => runIn(db, ctx, (tx) => tx.query<T>(sql, params));
const sys = <T>(sql: string, params: unknown[] = []) => as<T>({ kind: "system" }, sql, params);
const item = () => ({ name: `Item ${randomUUID()}`, sku: "", category: "WATER", unit: "bottle", lowStockThreshold: "", barcode: "" });
const onHand = async (id: string) => (await sys<{ n: number }>(`SELECT coalesce(sum(on_hand), 0)::int AS n FROM inventory_lots WHERE item_id = $1`, [id]))[0].n;
const ledger = async (id: string) => (await sys<{ n: number }>(
  `SELECT coalesce(sum(t.quantity), 0)::int AS n FROM inventory_transactions t JOIN inventory_lots l ON l.id = t.lot_id WHERE l.item_id = $1`, [id]))[0].n;
async function stocked(quantity: number, over: Record<string, unknown> = {}) {
  const id = await createItem(db, manager, orgA, item());
  if (quantity) await receiveStock(db, manager, orgA, id, { siteId: siteA, quantity, ...over });
  return id;
}
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const made = (lines: [string, number][], over: Record<string, unknown> = {}) => ({
  clientRef: randomUUID(), siteId: siteA, eventId: null, household: { size: 3, zip: "28801" }, occurredAt: hoursAgo(2),
  lines: lines.map(([itemId, units]) => ({ itemId, units })), ...over,
});
const send = async (checkouts: unknown[], userId = counter) => (await syncCheckouts(db, userId, orgA, { userId, checkouts })).results;
const statuses = async (checkouts: unknown[]) => (await send(checkouts)).map((r) => r.status);
const saved = async (ref: string) => (await sys<{ id: string; offline: boolean; occurred_at: Date }>(`SELECT id, offline, occurred_at FROM distributions WHERE client_ref = $1`, [ref]))[0];

beforeAll(async () => {
  db = await freshDb();
  [manager, counter, counter2, member, other, hq] = await Promise.all(["o-mgr", "o-ctr", "o-ctr2", "o-mem", "o-oth", "o-hq"].map((n) => makeUser(db, `${n}@example.test`)));
  await grantRole(db, hq, "PLATFORM_ADMIN");
  const role = "VIEWER" as const;
  orgA = await makeOrg(db, { name: "Offline A", members: [manager, counter, counter2, member].map((userId) => ({ userId, role })) });
  orgB = await makeOrg(db, { name: "Offline B", members: [{ userId: other, role: "ORG_ADMIN" }] });
  await grantInventory(db, orgA, manager, "MANAGER");
  await grantInventory(db, orgA, counter, "COUNTER");
  await grantInventory(db, orgA, counter2, "COUNTER");
  await grantInventory(db, orgB, other, "MANAGER");
  siteA = await siteAt(db, manager, orgA, "28801");
  siteB = await siteAt(db, other, orgB, "28801");
});
afterAll(async () => db?.close());

describe("sending a queue", () => {
  it("records 20 checkouts once each, even when the first answer never arrived", async () => {
    const id = await stocked(50);
    const queue = Array.from({ length: 20 }, () => made([[id, 2]]));
    expect(await statuses(queue)).toEqual(queue.map(() => "RECORDED"));
    expect(await statuses(queue)).toEqual(queue.map(() => "ALREADY_RECORDED"));
    expect(await onHand(id)).toBe(10);
    const row = await saved(queue[0].clientRef);
    expect(row.offline).toBe(true);
    expect(new Date(row.occurred_at).toISOString()).toBe(queue[0].occurredAt);
    const when = await sys<{ occurred_at: Date }>(`SELECT occurred_at FROM inventory_transactions WHERE distribution_id = $1`, [row.id]);
    expect(new Date(when[0].occurred_at).toISOString()).toBe(queue[0].occurredAt);
  });

  it("recognizes a checkout that was recorded online but looked unsent", async () => {
    const id = await stocked(5);
    const { occurredAt, ...c } = made([[id, 2]]);
    expect((await checkout(db, counter, orgA, c)).status).toBe("RECORDED");
    expect(await statuses([{ ...c, occurredAt }])).toEqual(["ALREADY_RECORDED"]);
    expect(await onHand(id)).toBe(3);
  });

  it("answers each one, so a bad entry does not hold back the rest", async () => {
    const id = await stocked(5);
    const good = [made([[id, 1]]), made([[id, 1]])];
    const r = await send([good[0], { junk: true }, made([[randomUUID(), 1]]), made([[id, 1]], { siteId: siteB }), made([[id, 1]], { name: "A person" }), good[1]]);
    expect(r.map((x) => x.status)).toEqual(["RECORDED", "REFUSED", "REFUSED", "REFUSED", "REFUSED", "RECORDED"]);
    expect(r[2].message).toMatch(/isn't in your inventory/);
    expect(await onHand(id)).toBe(3);
  });

  it("accepts what closed or was archived in the meantime, and a device clock that runs ahead", async () => {
    const id = await stocked(1);
    await checkout(db, counter, orgA, { clientRef: randomUUID(), siteId: siteA, eventId: null, household: { size: null, zip: null }, lines: [{ itemId: id, units: 1 }] });
    await setItemArchived(db, manager, orgA, id, true);
    const ahead = made([[id, 1]], { occurredAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(await statuses([ahead])).toEqual(["RECORDED"]);
    expect(new Date((await saved(ahead.clientRef)).occurred_at).getTime()).toBeLessThanOrEqual(Date.now());
  });
});

it("refuses a different checkout under a used reference, and a disaster that was never open", async () => {
  const id = await stocked(9);
  const [now, late] = [made([[id, 1]]), made([[id, 1]], { occurredAt: hoursAgo(90) })];
  expect(await statuses([now, late])).toEqual(["RECORDED", "HELD"]);
  const household = { size: 4, zip: "28801" };
  expect(await statuses([{ ...now, household }, { ...late, household }])).toEqual(["REFUSED", "REFUSED"]);
  expect((await send([late], counter2))[0].status).toBe("REFUSED");
  const event = async (status: string) => (await sys<{ id: string }>(
    `INSERT INTO events (name, slug, hazard_type, status, starts_on, closed_on) VALUES ('Storm', $1, 'FLOOD', $2, '2026-01-01', CASE WHEN $2 = 'CLOSED' THEN date '2026-02-01' END) RETURNING id`,
    [`storm-${randomUUID()}`, status]))[0].id;
  const [draft, closed] = [await event("DRAFT"), await event("CLOSED")];
  expect(await statuses([
    made([[id, 1]], { eventId: draft }), made([[id, 1]], { eventId: randomUUID(), occurredAt: hoursAgo(90) }), made([[id, 1]], { eventId: closed }),
  ])).toEqual(["REFUSED", "REFUSED", "RECORDED"]);
  const [h] = (await listReview(db, manager, orgA)).held;
  await decideHeld(db, manager, orgA, h.id, "decline", "Test only");
});

describe("stock that ran short", () => {
  it("is recorded in full, listed for a manager, and leaves a balance the ledger agrees with", async () => {
    const [id, none] = [await stocked(3), await stocked(0)];
    const c = made([[id, 5], [none, 2]]);
    expect(await statuses([c])).toEqual(["RECORDED"]);
    expect([await onHand(id), await ledger(id), await onHand(none), await ledger(none)]).toEqual([0, 0, 0, 0]);
    const { id: distributionId } = await saved(c.clientRef);
    const handedOut = await sys<{ item_id: string; n: number }>(
      `SELECT l.item_id, -sum(t.quantity)::int AS n FROM inventory_transactions t JOIN inventory_lots l ON l.id = t.lot_id WHERE t.distribution_id = $1 GROUP BY 1`, [distributionId]);
    expect(new Map(handedOut.map((h) => [h.item_id, h.n]))).toEqual(new Map([[id, 5], [none, 2]]));
    const mine = (await listReview(db, manager, orgA)).shortfalls.filter((s) => s.distributionId === distributionId);
    expect(new Map(mine.map((s) => [s.itemId, s.units]))).toEqual(new Map([[id, 2], [none, 2]]));
    await markShortfallChecked(db, manager, orgA, distributionId, id);
    expect(await code(markShortfallChecked(db, manager, orgA, distributionId, id))).toBe("NOT_FOUND");
    expect((await listReview(db, manager, orgA)).shortfalls.filter((s) => s.distributionId === distributionId)).toHaveLength(1);
  });

  it("does not turn into stock when the checkout is voided", async () => {
    const id = await stocked(3);
    const c = made([[id, 5]]);
    await send([c]);
    const { id: distributionId } = await saved(c.clientRef);
    await voidDistribution(db, manager, orgA, distributionId, "Entered twice");
    expect([await onHand(id), await ledger(id)]).toEqual([3, 3]);
    expect((await listReview(db, manager, orgA)).shortfalls.some((s) => s.distributionId === distributionId)).toBe(false);
    expect(await statuses([c])).toEqual(["ALREADY_RECORDED"]);
  });
});

describe("more than 72 hours late", () => {
  it("waits for a manager, who accepts it once under the person who made it", async () => {
    const id = await stocked(5);
    const c = made([[id, 2]], { occurredAt: hoursAgo(73) });
    expect(await statuses([c])).toEqual(["HELD"]);
    expect(await statuses([c])).toEqual(["HELD"]);
    expect(await onHand(id)).toBe(5);
    const held = (await listReview(db, manager, orgA)).held;
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ householdSize: 3, householdZip: "28801", lines: [{ units: 2 }] });
    expect(await code(decideHeld(db, counter, orgA, held[0].id, "accept"))).toBe("FORBIDDEN");
    expect(await code(decideHeld(db, other, orgB, held[0].id, "accept"))).toBe("NOT_FOUND");
    await decideHeld(db, manager, orgA, held[0].id, "accept");
    expect(await code(decideHeld(db, manager, orgA, held[0].id, "accept"))).toBe("CONFLICT");
    expect(await onHand(id)).toBe(3);
    // Listed by when it happened, so a late one is further down.
    const rows = (await Promise.all([1, 2].map((page) => listDistributions(db, counter, orgA, { page })))).flatMap((p) => p.rows);
    expect(rows.find((r) => r.at.toISOString() === c.occurredAt)?.sentAt).toBeTruthy();
    expect(await statuses([c])).toEqual(["ALREADY_RECORDED"]);
  });

  it("can be declined with a reason, and stays declined", async () => {
    const id = await stocked(5);
    const c = made([[id, 2]], { occurredAt: hoursAgo(100) });
    await send([c]);
    const [h] = (await listReview(db, manager, orgA)).held;
    expect(await code(decideHeld(db, manager, orgA, h.id, "decline", ""))).toBe("VALIDATION");
    await decideHeld(db, manager, orgA, h.id, "decline", "Counted by hand already");
    expect(await statuses([c, { ...c, occurredAt: hoursAgo(1) }])).toEqual(["HELD", "HELD"]);
    expect((await listReview(db, manager, orgA)).held).toHaveLength(0);
    expect(await onHand(id)).toBe(5);
  });

  it("still counts one that did reach the server in time", async () => {
    const id = await stocked(5);
    const c = made([[id, 1]]);
    await send([c]);
    expect(await statuses([{ ...c, occurredAt: hoursAgo(80) }])).toEqual(["ALREADY_RECORDED"]);
  });
});

describe("who may", () => {
  it("send: only the person who recorded them, with stock access, in their own organization", async () => {
    const id = await stocked(5);
    const c = made([[id, 1]]);
    expect(await code(syncCheckouts(db, counter2, orgA, { userId: counter, checkouts: [c] }))).toBe("FORBIDDEN");
    expect(await code(syncCheckouts(db, member, orgA, { userId: member, checkouts: [c] }))).toBe("FORBIDDEN");
    expect(await code(syncCheckouts(db, other, orgA, { userId: other, checkouts: [c] }))).toBe("NOT_FOUND");
    expect(await onHand(id)).toBe(5);
    await send([c]);
    expect((await send([c], counter2))[0].status).toBe("REFUSED");
  });

  it("review: managers of that organization, in the service and in the database", async () => {
    await send([made([[await stocked(0), 1]]), made([[await stocked(1), 1]], { occurredAt: hoursAgo(90) })]);
    expect(await code(listReview(db, counter, orgA))).toBe("FORBIDDEN");
    expect(await code(listReview(db, other, orgA))).toBe("NOT_FOUND");
    for (const table of ["offline_checkout_holds", "distribution_shortfalls"]) {
      const seen = async (userId: string) => (await as<{ n: number }>({ kind: "viewer", userId }, `SELECT count(*)::int AS n FROM ${table}`))[0].n;
      expect(await seen(manager)).toBeGreaterThan(0);
      expect(await seen(hq)).toBeGreaterThan(0);
      expect([await seen(counter), await seen(member), await seen(other)]).toEqual([0, 0, 0]);
      expect(await code(as({ kind: "viewer", userId: manager }, `DELETE FROM ${table}`))).toBe("42501");
      expect(await code(as({ kind: "anon" }, `SELECT 1 FROM ${table}`))).toBe("42501");
    }
  });
});

// PGlite runs one transaction at a time, so racing devices need a real server:
//   DATABASE_URL=postgres://... npx vitest run tests/offline-checkouts.test.ts   (an empty, throwaway PostGIS database)
describe.skipIf(!process.env.DATABASE_URL)("devices reconnecting together on real PostgreSQL", () => {
  it("records each checkout once and keeps the ledger right", async () => {
    const pg = await createDriver({ databaseUrl: process.env.DATABASE_URL });
    try {
      await migrate(pg);
      const u = await makeUser(pg, `race-offline-${Date.now()}@example.test`);
      const org = await makeOrg(pg, { name: `Race Offline ${Date.now()}`, members: [{ userId: u, role: "ORG_ADMIN" }] });
      await grantInventory(pg, org, u, "MANAGER");
      const site = await siteAt(pg, u, org, "28801");
      const [a, b, none] = [await createItem(pg, u, org, item()), await createItem(pg, u, org, item()), await createItem(pg, u, org, item())];
      for (const id of [a, b]) await receiveStock(pg, u, org, id, { siteId: site, quantity: 15 });
      const queues = Array.from({ length: 4 }, (_, q) => Array.from({ length: 10 }, (_, i) =>
        made((q + i) % 2 ? [[a, 1], [none, 1], [b, 1]] : [[b, 1], [a, 1], [none, 1]], { siteId: site })));
      const push = (checkouts: unknown[]) => syncCheckouts(pg, u, org, { userId: u, checkouts });
      const answers = (await Promise.all([...queues, ...queues].map(push))).flatMap((r) => r.results);
      expect(answers.filter((r) => r.status === "RECORDED")).toHaveLength(40);
      expect(answers.filter((r) => r.status === "ALREADY_RECORDED")).toHaveLength(40);
      const totals = await runIn(pg, { kind: "system" }, (tx) => tx.query<{ item_id: string; out: number; held: number; missing: number }>(
        `SELECT l.item_id, -coalesce(sum(t.quantity) FILTER (WHERE t.type = 'OUTBOUND_POS'), 0)::int AS out, sum(t.quantity)::int AS held,
                (SELECT coalesce(sum(units), 0)::int FROM distribution_shortfalls f WHERE f.item_id = l.item_id) AS missing
           FROM inventory_transactions t JOIN inventory_lots l ON l.id = t.lot_id WHERE l.org_id = $1 GROUP BY l.item_id`, [org]));
      const of = (id: string) => totals.find((t) => t.item_id === id);
      expect(of(a)).toMatchObject({ out: 40, held: 0, missing: 25 });
      expect(of(b)).toMatchObject({ out: 40, held: 0, missing: 25 });
      expect(of(none)).toMatchObject({ out: 40, held: 0, missing: 40 });
    } finally {
      await pg.close();
    }
  });
});
