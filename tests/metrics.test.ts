import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDriver, type Driver } from "@/server/db";
import { runIn } from "@/server/db/context";
import { migrate } from "@/server/db/migrate";
import { checkout, syncCheckouts, voidDistribution } from "@/server/modules/distributions";
import { countLot, createItem, getItem, receiveStock, transferLot, writeOffLot } from "@/server/modules/inventory";
import { getMetrics, type Metrics } from "@/server/modules/metrics";
import { freshDb } from "./helpers/db";
import { grantInventory, grantRole, makeOrg, makeUser, siteAt } from "./helpers/fixtures";

/** Headquarters metrics (migration 0028): every total equals the ledger, and only headquarters sees them. */

const code = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e as { code?: string }).code ?? "ERR");
const sysOn = <T>(db: Driver, sql: string, params: unknown[] = []) => runIn(db, { kind: "system" }, (tx) => tx.query<T>(sql, params));
const newItem = (over: Record<string, unknown>) => ({ name: `Item ${randomUUID()}`, sku: "", category: "WATER", unit: "bottle", lowStockThreshold: "", barcode: "", ...over });
const cart = (siteId: string, lines: [string, number][], over: Record<string, unknown> = {}) => ({
  clientRef: randomUUID(), siteId, eventId: null, household: { size: null, zip: null }, lines: lines.map(([itemId, units]) => ({ itemId, units })), ...over,
});
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

async function handOut(db: Driver, user: string, org: string, c: ReturnType<typeof cart>): Promise<string> {
  const r = await checkout(db, user, org, c);
  if (r.status !== "RECORDED") throw new Error(r.status);
  return r.distributionId;
}
/** A checkout made offline, up to 72 hours ago. */
async function handedOutEarlier(db: Driver, user: string, org: string, hours: number, c: ReturnType<typeof cart>): Promise<string> {
  const r = await syncCheckouts(db, user, org, { userId: user, checkouts: [{ ...c, occurredAt: hoursAgo(hours) }] });
  expect(r.results[0].status).toBe("RECORDED");
  return (await sysOn<{ id: string }>(db, `SELECT id FROM distributions WHERE client_ref = $1`, [c.clientRef]))[0].id;
}

let db: Driver;
let hq: string, a: string, b: string, orgA: string, orgB: string, siteA: string, siteA2: string, siteB: string, eventId: string;
let water: string, food: string, waterCase: string, waterB: string, idle: string;
const sys = <T>(sql: string, params: unknown[] = []) => sysOn<T>(db, sql, params);
const cell = (m: Pick<Metrics, "totals">, category: string, unit: string) => m.totals.find((t) => t.category === category && t.unit === unit);

/** The ledger added up from raw rows, sharing no code with the service: per category and unit, reversals with what they reverse. */
async function ledger(where = "true"): Promise<Record<string, { received: number; distributed: number; balance: number }>> {
  const rows = await sys<{ id: string; type: string; quantity: number; reverses_id: string | null; category: string; unit: string }>(
    `SELECT t.id, t.type, t.quantity, t.reverses_id, i.category, i.unit_of_measure AS unit
       FROM inventory_transactions t JOIN inventory_lots l ON l.id = t.lot_id JOIN inventory_items i ON i.id = l.item_id WHERE ${where}`);
  const typeOf = new Map(rows.map((r) => [r.id, r.type]));
  const out: Record<string, { received: number; distributed: number; balance: number }> = {};
  for (const r of rows) {
    const t = (out[`${r.category} ${r.unit.trim().toLowerCase()}`] ??= { received: 0, distributed: 0, balance: 0 });
    const type = r.reverses_id ? typeOf.get(r.reverses_id) : r.type;
    t.balance += r.quantity;
    if (type === "INBOUND") t.received += r.quantity;
    if (type === "OUTBOUND_POS") t.distributed -= r.quantity;
  }
  return out;
}
const asLedger = (totals: Metrics["totals"]) =>
  Object.fromEntries(totals.map((t) => [`${t.category} ${t.unit}`, { received: t.received, distributed: t.distributed, balance: t.onHand + t.expired }]));

beforeAll(async () => {
  db = await freshDb();
  [hq, a, b] = await Promise.all(["m-hq", "m-a", "m-b"].map((n) => makeUser(db, `${n}@example.test`)));
  await grantRole(db, hq, "PLATFORM_ADMIN");
  orgA = await makeOrg(db, { name: "Metrics A", members: [{ userId: a, role: "ORG_ADMIN" }] });
  orgB = await makeOrg(db, { name: "Metrics B", members: [{ userId: b, role: "ORG_ADMIN" }] });
  await grantInventory(db, orgA, a, "MANAGER");
  await grantInventory(db, orgB, b, "MANAGER");
  [siteA, siteA2, siteB] = [await siteAt(db, a, orgA, "28801"), await siteAt(db, a, orgA, "28806"), await siteAt(db, b, orgB, "28801")];
  eventId = (await sys<{ id: string }>(
    `INSERT INTO events (name, slug, hazard_type, status, starts_on) VALUES ('[TEST] Flood', 'test-flood-metrics', 'FLOOD', 'ACTIVE', current_date) RETURNING id`))[0].id;

  water = await createItem(db, a, orgA, newItem({ name: "Water", lowStockThreshold: "10" }));
  food = await createItem(db, a, orgA, newItem({ name: "Rice", category: "FOOD", unit: "bag" }));
  waterCase = await createItem(db, a, orgA, newItem({ name: "Water, case", unit: "case" }));
  idle = await createItem(db, a, orgA, newItem({ name: "Tarps", category: "SHELTER", unit: "each" }));
  waterB = await createItem(db, b, orgB, newItem({ name: "Agua", unit: " Bottle " })); // the same unit, typed differently

  // Every kind of ledger row.
  await receiveStock(db, a, orgA, water, { siteId: siteA, quantity: 200, eventId });
  await receiveStock(db, a, orgA, water, { siteId: siteA, quantity: 7, expirationDate: "2020-01-01" });
  await receiveStock(db, a, orgA, food, { siteId: siteA, quantity: 40 });
  await receiveStock(db, a, orgA, waterCase, { siteId: siteA, quantity: 9 });
  await receiveStock(db, a, orgA, idle, { siteId: siteA, quantity: 5 });
  await receiveStock(db, b, orgB, waterB, { siteId: siteB, quantity: 1000 });
  const lot = (await getItem(db, a, orgA, water)).lots.find((l) => !l.expired)!;
  await transferLot(db, a, orgA, lot.id, { quantity: 20, siteId: siteA2 });
  await countLot(db, a, orgA, lot.id, { counted: 175, expected: 180 });
  await writeOffLot(db, a, orgA, lot.id, { quantity: 5, reason: "Water damage" });

  await handOut(db, a, orgA, cart(siteA, [[water, 48], [food, 4]], { eventId, household: { size: 4, zip: "28801" } }));
  await handOut(db, a, orgA, cart(siteA, [[water, 48]], { household: { size: null, zip: null } }));
  await handOut(db, b, orgB, cart(siteB, [[waterB, 10]], { eventId, household: { size: 2, zip: null } }));
  // Voided: gone from handed out, visits and people.
  await voidDistribution(db, a, orgA, await handOut(db, a, orgA, cart(siteA, [[water, 30]], { eventId, household: { size: 9, zip: null } })), "Wrong item");
  // Outside the 48-hour window, and one of those voided now: neither may touch today's burn rate.
  await handedOutEarlier(db, a, orgA, 60, cart(siteA, [[water, 6]]));
  await voidDistribution(db, a, orgA, await handedOutEarlier(db, a, orgA, 60, cart(siteA, [[water, 3]])), "Counted twice");
  // Stock ran short while offline: 12 cases left the counter, 9 were on record. A second one is voided with its shortfall.
  await handedOutEarlier(db, a, orgA, 1, cart(siteA, [[waterCase, 12]]));
  await voidDistribution(db, a, orgA, await handedOutEarlier(db, a, orgA, 1, cart(siteA, [[waterCase, 2]])), "Never happened");
});
afterAll(async () => db?.close());

describe("totals", () => {
  it("equal the ledger, for everyone, for each partner and for each disaster", async () => {
    const m = await getMetrics(db, hq);
    expect(asLedger(m.totals)).toEqual(await ledger());
    for (const p of m.partners) expect(asLedger(p.totals)).toEqual(await ledger(`t.org_id = '${p.orgId}'`));
    for (const e of m.byEvent) {
      const expected = await ledger(`t.event_id IS NOT DISTINCT FROM ${e.id ? `'${e.id}'` : "NULL"}`);
      for (const t of e.totals) {
        const l = expected[`${t.category} ${t.unit}`];
        expect([t.received, t.distributed]).toEqual([l.received, l.distributed]);
      }
      const drawn = (rows: { received: number; distributed: number }[]) => rows.filter((r) => r.received || r.distributed).length;
      expect(drawn(e.totals)).toBe(drawn(Object.values(expected)));
    }
    const org = await getMetrics(db, hq, { org: orgA });
    expect(org.partners).toHaveLength(1);
    expect(asLedger(org.totals)).toEqual(await ledger(`t.org_id = '${orgA}'`));
  });

  it("are the numbers a person would work out by hand, with unlike units apart", async () => {
    const m = await getMetrics(db, hq);
    expect(cell(m, "WATER", "bottle")).toEqual({ category: "WATER", unit: "bottle", received: 1207, distributed: 112, onHand: 1078, expired: 7 });
    expect(cell(m, "WATER", "case")).toMatchObject({ received: 9, distributed: 12, onHand: 0 });
    expect(cell(m, "FOOD", "bag")).toMatchObject({ received: 40, distributed: 4, onHand: 36 });
    expect(m.visits).toEqual({ visits: 5, people: null, sized: 2 });
    expect(m.partners.reduce((n, p) => n + p.visits, 0)).toBe(5);
    expect(m.byEvent.reduce((n, e) => n + e.visits, 0)).toBe(5);
  });

  it("narrow received, handed out and visits to a disaster, but never stock or cover", async () => {
    const [all, flood, daily] = await Promise.all(["all", eventId, "none"].map((event) => getMetrics(db, hq, { event })));
    expect(cell(flood, "WATER", "bottle")).toMatchObject({ received: 200, distributed: 58, onHand: 1078 });
    expect(cell(daily, "WATER", "bottle")).toMatchObject({ received: 1007, distributed: 54, onHand: 1078 });
    expect([flood.visits.visits, daily.visits.visits]).toEqual([2, 3]);
    expect([flood.eventName, daily.eventName]).toEqual(["[TEST] Flood", "Day-to-day"]);
    expect((await getMetrics(db, hq, { event: eventId.toUpperCase() })).totals).toEqual(flood.totals);
    expect(flood.cover).toEqual(all.cover);
    expect(await code(getMetrics(db, hq, { event: randomUUID() }))).toBe("NOT_FOUND");
    expect(await code(getMetrics(db, hq, { event: "x' OR 1=1" }))).toBe("VALIDATION");
  });
});

describe("people reached", () => {
  it("needs 10 visits with a household size, in every total that shows it", async () => {
    const own = await freshDb();
    try {
      const [admin, m] = [await makeUser(own, "p-hq@example.test"), await makeUser(own, "p-m@example.test")];
      await grantRole(own, admin, "PLATFORM_ADMIN");
      const org = await makeOrg(own, { name: "People", members: [{ userId: m, role: "ORG_ADMIN" }] });
      await grantInventory(own, org, m, "MANAGER");
      const s = await siteAt(own, m, org, "28801");
      const item = await createItem(own, m, org, newItem({}));
      await receiveStock(own, m, org, item, { siteId: s, quantity: 50 });
      const shown = async () => { const r = await getMetrics(own, admin); return [r.visits.people, r.partners[0].people, r.byEvent[0].people]; };
      for (let i = 0; i < 9; i++) await handOut(own, m, org, cart(s, [[item, 1]], { household: { size: 3, zip: null } }));
      await handOut(own, m, org, cart(s, [[item, 1]]));
      expect(await shown()).toEqual([null, null, null]);
      await handOut(own, m, org, cart(s, [[item, 1]], { household: { size: 4, zip: null } }));
      expect(await shown()).toEqual([31, 31, 31]);
    } finally {
      await own.close();
    }
  });
});

describe("burn rate and cover", () => {
  it("use the last 48 hours, per item and site", async () => {
    const m = await getMetrics(db, hq);
    const at = (itemId: string, siteId: string) => m.cover.find((c) => c.itemId === itemId && c.siteId === siteId);
    // 96 in the window (the 6 from 60 hours ago and both voided checkouts are out); 170 - 96 - 6 = 68 left at the first site.
    expect(at(water, siteA)).toMatchObject({ onHand: 68, perHour: 2, hours: 34 });
    expect(at(water, siteA2)).toMatchObject({ onHand: 20, perHour: 0, hours: null });
    expect(at(waterCase, siteA)).toMatchObject({ onHand: 0, perHour: 0.25, hours: 0 });
    expect(at(idle, siteA)).toMatchObject({ hours: null });
    expect(m.cover.map((c) => c.hours ?? Infinity)).toEqual([...m.cover.map((c) => c.hours ?? Infinity)].sort((x, y) => x - y));
  });

  it("counts an item as healthy only above its alert level and with 48 hours of cover at every site", async () => {
    const p = (await getMetrics(db, hq)).partners.find((x) => x.orgId === orgA)!;
    expect(p).toMatchObject({ items: 4, healthy: 2, short: 2 }); // rice and tarps; water and cases run out
  });
});

describe("who may look", () => {
  it("is headquarters only, and MFA counts", async () => {
    expect(await code(getMetrics(db, a))).toBe("FORBIDDEN");
    expect(await code(getMetrics(db, a, { org: orgA }))).toBe("FORBIDDEN");
    const before = process.env.REQUIRE_MFA_FOR_PRIVILEGED;
    process.env.REQUIRE_MFA_FOR_PRIVILEGED = "true";
    try {
      expect(await code(getMetrics(db, hq))).toBe("FORBIDDEN");
    } finally {
      if (before === undefined) delete process.env.REQUIRE_MFA_FOR_PRIVILEGED; else process.env.REQUIRE_MFA_FOR_PRIVILEGED = before;
    }
  });

  it("holds in the database: a manager reads only their own organization, a stranger nothing", async () => {
    const stranger = await makeUser(db, "m-none@example.test");
    for (const table of ["inventory_items", "inventory_lots", "distributions", "inventory_transactions"]) {
      const orgsSeen = async (userId: string) => (await runIn(db, { kind: "viewer", userId }, (tx) =>
        tx.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`))).map((r) => r.org_id).sort();
      expect(await orgsSeen(a)).toEqual([orgA]);
      expect(await orgsSeen(b)).toEqual([orgB]);
      expect(await orgsSeen(stranger)).toEqual([]);
      expect(await orgsSeen(hq)).toEqual([orgA, orgB].sort());
    }
    // Headquarters reads, and cannot write even in the database.
    expect(await code(runIn(db, { kind: "viewer", userId: hq }, (tx) => tx.query(`UPDATE inventory_items SET name = 'x'`)))).toBe("42501");
  });

  it("audits each look at one partner, and not the overview", async () => {
    const views = async () => sys<{ subject_id: string; actor_user_id: string }>(`SELECT subject_id, actor_user_id FROM audit_logs WHERE action = 'METRICS_ORG_VIEWED'`);
    const before = (await views()).length;
    await getMetrics(db, hq);
    await getMetrics(db, hq, { org: orgB });
    const after = await views();
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toEqual({ subject_id: orgB, actor_user_id: hq });
    expect(await code(getMetrics(db, hq, { org: randomUUID() }))).toBe("NOT_FOUND");
  });
});

// DATABASE_URL=postgres://... npx vitest run tests/metrics.test.ts   (an empty, throwaway PostGIS database)
describe.skipIf(!process.env.DATABASE_URL)("while counters are busy, on real PostgreSQL", () => {
  it("every reading agrees with itself, and the last one with the ledger", async () => {
    const pg = await createDriver({ databaseUrl: process.env.DATABASE_URL });
    try {
      await migrate(pg);
      const tag = randomUUID().slice(0, 8);
      const [admin, m] = await Promise.all([makeUser(pg, `r-hq-${tag}@example.test`), makeUser(pg, `r-m-${tag}@example.test`)]);
      await grantRole(pg, admin, "PLATFORM_ADMIN");
      const org = await makeOrg(pg, { name: `Race ${tag}`, members: [{ userId: m, role: "ORG_ADMIN" }] });
      await grantInventory(pg, org, m, "MANAGER");
      const s = await siteAt(pg, m, org, "28801");
      const it1 = await createItem(pg, m, org, newItem({}));
      await receiveStock(pg, m, org, it1, { siteId: s, quantity: 500 });
      const busy = Promise.all(Array.from({ length: 40 }, () => handOut(pg, m, org, cart(s, [[it1, 3]]))));
      const readings: Metrics[] = [];
      for (let i = 0; i < 15; i++) readings.push(await getMetrics(pg, admin, { org }));
      await busy;
      for (const r of readings) {
        expect(r.totals[0].received - r.totals[0].distributed).toBe(r.totals[0].onHand);
        expect(r.totals[0].distributed).toBe(r.visits.visits * 3);
      }
      expect((await getMetrics(pg, admin, { org })).totals[0]).toMatchObject({ received: 500, distributed: 120, onHand: 380 });
    } finally {
      await pg.close();
    }
  });
});
