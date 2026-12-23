import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCsv, toCsv } from "@/lib/csv";
import type { SitrepSnapshot } from "@/lib/sitrep";
import { createDriver, type Driver, type Tx } from "@/server/db";
import { runIn } from "@/server/db/context";
import { migrate } from "@/server/db/migrate";
import { checkout } from "@/server/modules/distributions";
import { createItem, receiveStock } from "@/server/modules/inventory";
import { getMetrics } from "@/server/modules/metrics";
import { createSitrep, listSitreps, readDocument } from "@/server/modules/sitreps";
import { sitrepPdf } from "@/server/sitrep-pdf";
import { LocalObjectStore } from "@/server/storage";
import { freshDb } from "./helpers/db";
import { grantInventory, grantRole, makeOrg, makeUser, siteAt } from "./helpers/fixtures";

/** Situation reports: frozen numbers, safe exports, one report per form, headquarters only. */

const code = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e as { code?: string }).code ?? "ERR");
const FORMULA = `=HYPERLINK("http://evil.example","Water")`;

async function world(db: Driver) {
  const tag = randomUUID().slice(0, 8);
  const [hq, manager] = await Promise.all([makeUser(db, `s-hq-${tag}@example.test`), makeUser(db, `s-m-${tag}@example.test`)]);
  await grantRole(db, hq, "PLATFORM_ADMIN");
  const org = await makeOrg(db, { name: `Reports ${tag}`, members: [{ userId: manager, role: "ORG_ADMIN" }] });
  await grantInventory(db, org, manager, "MANAGER");
  const [open, hidden] = [await siteAt(db, manager, org, "28801"), await siteAt(db, manager, org, "28806")];
  await runIn(db, { kind: "system" }, (tx) => tx.query(`UPDATE staging_sites SET visibility = 'PRIVATE_ORGANIZATION', name = 'Secret shelter' WHERE id = $1`, [hidden]));
  const item = await createItem(db, manager, org, { name: FORMULA, sku: "", category: "WATER", unit: "bottle", lowStockThreshold: "", barcode: "" });
  for (const siteId of [open, hidden]) await receiveStock(db, manager, org, item, { siteId, quantity: 100 });
  const handOut = (siteId: string, units: number, size: number | null) => checkout(db, manager, org, {
    clientRef: randomUUID(), siteId, eventId: null, household: { size, zip: null }, lines: [{ itemId: item, units }],
  });
  await handOut(open, 60, 4);
  await handOut(hidden, 70, 3);
  const dir = mkdtempSync(path.join(tmpdir(), "ics-sitreps-"));
  const files = () => { try { return readdirSync(path.join(dir, "sitreps")); } catch { return []; } };
  return { hq, manager, org, open, handOut, store: new LocalObjectStore(dir), files };
}

let db: Driver;
let w: Awaited<ReturnType<typeof world>>;
const form = (over: Record<string, unknown> = {}) => ({ id: randomUUID(), event: "all", signerTitle: "Director", ...over });
const sys = <T>(sql: string, params: unknown[] = []) => runIn(db, { kind: "system" }, (tx) => tx.query<T>(sql, params));
const csvOf = async (id: string) => (await readDocument(db, w.store, w.hq, id, "csv")).bytes.toString("utf8");
const value = (csv: string, section: string, measure: string) => parseCsv(csv).find((r) => r.cells[0] === section && r.cells[7] === measure)?.cells[8];

beforeAll(async () => {
  db = await freshDb();
  w = await world(db);
});
afterAll(async () => db?.close());

describe("toCsv", () => {
  it("turns formulas into text and leaves numbers alone", () => {
    const risky = ["=1+1", "+1", "-1", "@SUM(A1)", "\t=1", "\r=1", "\n=1", "  =1"];
    const cells = parseCsv(toCsv([risky]))[0].cells;
    expect(cells).toEqual(risky.map((r) => `'${r}`));
    expect(toCsv([["a \"b\", c", -5, 1.5]])).toBe(`\uFEFF"a ""b"", c",-5,1.5\r\n`);
  });
});

describe("a report", () => {
  it("equals the dashboard when created and keeps those numbers afterwards", async () => {
    const before = await getMetrics(db, w.hq);
    const id = await createSitrep(db, w.store, w.hq, form());
    const first = await csvOf(id);
    const pdf = (await readDocument(db, w.store, w.hq, id, "pdf")).bytes;
    expect(value(first, "Supplies", "Handed out")).toBe(String(before.totals[0].distributed));
    expect(value(first, "Supplies", "On hand")).toBe(String(before.totals[0].onHand));
    expect(value(first, "Report", "Household visits")).toBe(String(before.visits.visits));
    await w.handOut(w.open, 5, null);
    expect((await getMetrics(db, w.hq)).totals[0].distributed).toBe(before.totals[0].distributed + 5);
    expect(await csvOf(id)).toBe(first);
    expect((await readDocument(db, w.store, w.hq, id, "pdf")).bytes.equals(pdf)).toBe(true);
  });

  it("says household visits, never households served, and exports no formula, restricted site or small group", async () => {
    const csv = await csvOf(await createSitrep(db, w.store, w.hq, form()));
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.example"",""Water"")"`);
    expect(csv).not.toContain("Secret shelter");
    expect(csv).toContain("A site that isn't public");
    expect(csv).not.toMatch(/households served/i);
    expect(value(csv, "Report", "People reached")).toBe("Not shown: too few visits");
    const snapshots = JSON.stringify(await sys(`SELECT snapshot FROM issued_documents`));
    expect(snapshots).not.toContain("Secret shelter");
    for (let i = 0; i < 10; i++) await w.handOut(w.open, 1, 2);
    expect(value(await csvOf(await createSitrep(db, w.store, w.hq, form())), "Report", "People reached")).toBe("27");
  });

  it("stops naming a public site once its organization is withdrawn from publication", async () => {
    const name = (await sys<{ name: string }>(`SELECT name FROM staging_sites WHERE id = $1`, [w.open]))[0].name;
    expect(await csvOf(await createSitrep(db, w.store, w.hq, form()))).toContain(name);
    for (const [off, on] of [["publication_suspended = true", "publication_suspended = false"], ["status = 'SUSPENDED'", "status = 'APPROVED'"]]) {
      await sys(`UPDATE organizations SET ${off} WHERE id = $1`, [w.org]);
      expect(await csvOf(await createSitrep(db, w.store, w.hq, form()))).not.toContain(name);
      await sys(`UPDATE organizations SET ${on} WHERE id = $1`, [w.org]);
    }
  });

  it("is made once when the form is sent again, one after another or at the same moment", async () => {
    const f = form();
    const before = w.files().length;
    const ids = await Promise.all(Array.from({ length: 4 }, () => createSitrep(db, w.store, w.hq, f)));
    ids.push(await createSitrep(db, w.store, w.hq, f));
    expect(new Set(ids)).toEqual(new Set([f.id]));
    expect(w.files()).toHaveLength(before + 1);
    expect(await sys(`SELECT 1 FROM audit_logs WHERE action = 'SITREP_CREATED' AND subject_id = $1`, [f.id])).toHaveLength(1);
    expect(await code(createSitrep(db, w.store, w.hq, { ...f, signerTitle: "Someone else" }))).toBe("CONFLICT");
    expect(await code(createSitrep(db, w.store, w.hq, form({ signerTitle: " " })))).toBe("VALIDATION");
    expect(await code(createSitrep(db, w.store, w.hq, form({ event: randomUUID() })))).toBe("NOT_FOUND");
  });

  it("keeps its PDF when the answer to the commit is lost, and removes it when nothing was saved", async () => {
    // Fails after the insert's transaction has committed, or before it starts.
    const failing = (when: "after" | "before"): Driver => ({
      ...db,
      transaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
        let insert = false;
        const out = await db.transaction(async (tx) => fn({ ...tx, query: (async (sql: string, params?: unknown[]) => {
          if (sql.includes("INSERT INTO issued_documents")) { insert = true; if (when === "before") throw new Error("connection lost"); }
          return tx.query(sql, params);
        }) as typeof tx.query }));
        if (insert) throw new Error("connection lost");
        return out;
      },
    });
    const before = w.files().length;
    const f = form();
    expect(await code(createSitrep(failing("before"), w.store, w.hq, f))).not.toBe("OK");
    expect(w.files()).toHaveLength(before);
    expect(await code(createSitrep(failing("after"), w.store, w.hq, f))).not.toBe("OK");
    expect(await createSitrep(db, w.store, w.hq, f)).toBe(f.id);
    expect((await readDocument(db, w.store, w.hq, f.id, "pdf")).bytes.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("is refused if the stored file was changed", async () => {
    const id = await createSitrep(db, w.store, w.hq, form());
    await sys(`UPDATE issued_documents SET sha256 = repeat('0', 64) WHERE id = $1`, [id]);
    await expect(readDocument(db, w.store, w.hq, id, "pdf")).rejects.toThrow(/does not match/);
  });

  it("belongs to headquarters, on the server and in the database, and downloads are audited", async () => {
    const id = await createSitrep(db, w.store, w.hq, form());
    expect(await code(createSitrep(db, w.store, w.manager, form()))).toBe("FORBIDDEN");
    expect(await code(listSitreps(db, w.manager))).toBe("FORBIDDEN");
    expect(await code(readDocument(db, w.store, w.manager, id, "csv"))).toBe("FORBIDDEN");
    expect(await code(readDocument(db, w.store, w.hq, randomUUID(), "pdf"))).toBe("NOT_FOUND");
    const seen = (userId: string) => runIn(db, { kind: "viewer", userId }, (tx) => tx.query(`SELECT 1 FROM issued_documents`));
    expect(await seen(w.manager)).toHaveLength(0);
    expect((await seen(w.hq)).length).toBeGreaterThan(0);
    const other = await makeUser(db, "s-hq2@example.test");
    await grantRole(db, other, "PLATFORM_ADMIN");
    const theirs = await createSitrep(db, w.store, other, form());
    expect((await listSitreps(db, w.hq)).map((r) => r.id)).toContain(theirs);
    expect(await code(runIn(db, { kind: "viewer", userId: w.hq }, (tx) => tx.query(`DELETE FROM issued_documents`)))).toBe("42501");
    await readDocument(db, w.store, w.hq, id, "pdf");
    await readDocument(db, w.store, w.hq, id, "csv");
    const log = await sys<{ details: { format: string; event: string; rows?: number } }>(
      `SELECT details FROM audit_logs WHERE action = 'SITREP_DOWNLOADED' AND subject_id = $1 ORDER BY details->>'format'`, [id]);
    expect(log.map((l) => l.details.format)).toEqual(["csv", "pdf"]);
    expect(log[0].details).toMatchObject({ event: "all", rows: expect.any(Number) });
  });
});

describe("the PDF", () => {
  it("is tagged for screen readers, across pages", async () => {
    const totals = [{ category: "WATER" as const, unit: "bottle", received: 10, distributed: 4, onHand: 6, expired: 0 }];
    const s: SitrepSnapshot = {
      asOf: "2026-12-23T15:00:00.000Z", scope: { event: "all", name: "All activity" }, visits: { visits: 20, people: 50, sized: 18 }, totals,
      cover: Array.from({ length: 80 }, (_, i) => ({ org: "Đà Nẵng Łódź Відбудова", site: `Site ${i}`, item: `Item ${i}`, category: "WATER", unit: "bottle", onHand: 6, perHour: 1, hours: 6 })),
      partners: [{ name: "Partner", visits: 20, items: 1, healthy: 0, short: 1, totals }], events: [{ name: "Day-to-day", visits: 20, totals }],
    };
    const pdf = (await sitrepPdf(s, { brand: "Crisis Compass", signerName: "A. Signer", signerTitle: "Director" })).toString("latin1");
    expect(pdf.match(/\/Type \/Page\b(?!s)/g)!.length).toBeGreaterThan(2);
    for (const part of ["/MarkInfo", "/Marked true", "/StructTreeRoot", "/Lang (en-US)", "/DisplayDocTitle true", "/S /H1", "/S /H2", "/S /Table", "/S /TH", "/Scope /Column", "/Scope /Row"])
      expect(pdf, part).toContain(part);
    expect(pdf).toContain("DejaVuSans"); // embedded, so names outside Western Europe print
  });
});

describe("a partner with more units than fit on a page", () => {
  it("continues in further rows, each short enough for one page", async () => {
    const report = (n: number) => sitrepPdf({
      asOf: "2026-12-23T15:00:00.000Z", scope: { event: "none", name: "Day-to-day" }, visits: { visits: 0, people: null, sized: 0 }, totals: [], cover: [], events: [],
      partners: [{ name: "Partner", visits: 1, items: n, healthy: 0, short: 0,
        totals: Array.from({ length: n }, (_, i) => ({ category: "WATER" as const, unit: `${"w".repeat(36)}${i}`, received: 1, distributed: 1, onHand: 0, expired: 0 })) }],
    }, { brand: "Crisis Compass", signerName: "A", signerTitle: "B" });
    const rows = async (n: number) => (await report(n)).toString("latin1").match(/\/S \/TR\b/g)!.length;
    expect(await rows(12)).toBe(2); // header and one row
    expect(await rows(200)).toBe(18); // header and 17 rows
  });
});

// DATABASE_URL=postgres://... npx vitest run tests/sitreps.test.ts   (an empty, throwaway PostGIS database)
describe.skipIf(!process.env.DATABASE_URL)("a double click on real PostgreSQL", () => {
  it("makes one report and leaves one file", async () => {
    const pg = await createDriver({ databaseUrl: process.env.DATABASE_URL });
    try {
      await migrate(pg);
      const r = await world(pg);
      const f = form();
      const ids = await Promise.all(Array.from({ length: 6 }, () => createSitrep(pg, r.store, r.hq, f)));
      expect(new Set(ids)).toEqual(new Set([f.id]));
      expect(r.files()).toHaveLength(1);
      expect((await readDocument(pg, r.store, r.hq, f.id, "pdf")).bytes.subarray(0, 5).toString()).toBe("%PDF-");
    } finally {
      await pg.close();
    }
  });
});
