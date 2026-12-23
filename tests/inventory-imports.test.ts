import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCsv } from "@/lib/csv";
import type { Driver } from "@/server/db";
import { addBarcode, createItem, getItem, listInventory } from "@/server/modules/inventory";
import {
  commitImport, discardImport, editImportRow, getImport, mapImport, readDay, skipFlagged, stageFile, type ImportRow,
} from "@/server/modules/inventory-imports";
import { freshDb } from "./helpers/db";
import { grantInventory, makeOrg, makeUser, siteAt } from "./helpers/fixtures";
import { workbook, zip } from "./helpers/xlsx";

/** CSV and Excel import: parse, stage, review, commit (migration 0026). */

let db: Driver;
let org: string, site: string, manager: string, counter: string, waterId: string;
const code = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e as { code?: string }).code ?? "ERR");
const stage = (csv: string | Buffer, who = manager) => stageFile(db, who, org, { siteId: site, eventId: "", bytes: Buffer.from(csv as string) });
const detail = (id: string) => getImport(db, manager, org, id);
const edit = (id: string, r: ImportRow, over: Record<string, unknown>) => editImportRow(db, manager, org, id, { row: r.row, choice: "NEW_ITEM", ...r.data, ...over });
const stock = async () => Object.fromEntries((await listInventory(db, manager, org)).map((i) => [i.name, i.onHand]));

beforeAll(async () => {
  db = await freshDb();
  [manager, counter] = await Promise.all(["m-mgr", "m-ctr"].map((n) => makeUser(db, `${n}@example.test`)));
  org = await makeOrg(db, { name: "Import Org", members: [{ userId: manager, role: "EDITOR" }, { userId: counter, role: "VIEWER" }] });
  await grantInventory(db, org, manager, "MANAGER");
  await grantInventory(db, org, counter, "COUNTER");
  site = await siteAt(db, manager, org, "28801");
  waterId = await createItem(db, manager, org, { name: "Bottled water", sku: "WTR", category: "WATER", unit: "bottle", lowStockThreshold: "", barcode: "0111" });
  await addBarcode(db, manager, org, waterId, { barcode: "0124", label: "case", units: 24 });
});
afterAll(async () => db?.close());

it("parses quotes, line breaks, separators and byte-order marks", () => {
  expect(parseCsv('\uFEFFname,qty\r\n"Tarp, 10x12","1,200"\r\n\r\n"say ""hi""\nthere",3')).toEqual([
    { row: 1, cells: ["name", "qty"] }, { row: 2, cells: ["Tarp, 10x12", "1,200"] }, { row: 4, cells: ['say "hi"\nthere', "3"] }]);
  expect(parseCsv("a;b\n1;2")).toEqual([{ row: 1, cells: ["a", "b"] }, { row: 2, cells: ["1", "2"] }]);
  expect(() => parseCsv('a\n"open')).toThrow();
});

it("reads real dates only", () => {
  expect(["2027-02-03", "2/3/2027", "2/3/27", "2/30/2027", "2027-13-01", "Feb 3", "13/1/2027"].map(readDay))
    .toEqual(["2027-02-03", "2027-02-03", "2027-02-03", null, null, null, null]);
});

describe("import", () => {
  it("takes an Excel file through the same review", async () => {
    const text = (v: string) => `<c t="inlineStr"><is><t>${v}</t></is></c>`;
    const id = await stage(zip(workbook({
      formats: { 164: "mmm-yy" }, xfs: [0, 14, 164],
      rows: `<row>${["Item", "Qty", "Unit", "Exp Date"].map(text).join("")}</row>
        <row>${text("Baby food")}<c><v>12</v></c>${text("jar")}<c s="1"><v>73050</v></c></row>
        <row>${text("Rice")}<c><v>3</v></c>${text("bag")}<c s="2"><v>73050</v></c></row>`,
    })));
    const d = await detail(id);
    expect(d.rows.map((r) => [r.row, r.data.name, r.data.quantity, r.data.expirationDate, r.flags])).toEqual([
      [3, "Rice", "3", "2099-12", ["BAD_DATE"]], [2, "Baby food", "12", "2099-12-31", []], // what needs a person comes first
    ]);
    await discardImport(db, manager, org, id);
  });

  it("matches columns, joins rows for one item, and commits once", async () => {
    const id = await stage("Item Name,Qty,UOM,Lot #,Exp Date,Donor,UPC\nHygiene kit,\"1,000\",kit,A,12/31/2099,Red Cross,555\nHygiene kit,20,kit,B,,Red Cross,555\n,30,,,,,0111\n");
    const d = await detail(id);
    expect(d.counts).toEqual({ ready: 3, flagged: 0, skipped: 0 });
    expect(d.rows.map((r) => r.decision)).toEqual(["NEW_ITEM", "NEW_ITEM", "ADD_TO_ITEM"]);
    expect(await commitImport(db, manager, org, id)).toEqual({ added: 3, needReview: 0 });
    expect(await stock()).toEqual({ "Hygiene kit": 1020, "Bottled water": 30 });
    expect(await code(commitImport(db, manager, org, id))).toBe("CONFLICT");
    const kit = (await listInventory(db, manager, org, { q: "555" }))[0];
    expect((await getItem(db, manager, org, kit.id)).lots.map((l) => [l.lotNumber, l.onHand])).toEqual([["A", 1000], ["B", 20]]);
  });

  it("stops what would corrupt a count until a person deals with it", async () => {
    const before = await stock();
    const id = await stage([
      "name,quantity,unit,sku,barcode,expiration,category",
      "Water,12,case,WTR,,,", // counted in bottles
      "Water,3,,,0124,,", // a case barcode with no unit: 3 cases or 3 bottles?
      "Soap,ten,bar,,,,",
      "Soap,5,bar,,8.50012E+11,,",
      "Formula,5,can,,,1/1/2020,FOOD",
      "bottled WATER,5,bottle,,,,",
      "Rope,5,roll,,,13/13/2027,",
      "Rope,5,,,,,gadgets",
      "Towel,5,each,,,,",
      "Towel,5,each,,,,",
    ].join("\n"));
    const d = await detail(id);
    const flags = Object.fromEntries(d.rows.map((r) => [r.row, r.flags]));
    expect(flags).toEqual({
      2: ["UNIT_MISMATCH"], 3: ["UNIT_MISMATCH", "DUPLICATE_LINE"], 4: ["BAD_QUANTITY"], 5: ["BAD_BARCODE"], 6: ["EXPIRED"], 7: ["SIMILAR_NAME", "DUPLICATE_LINE"],
      8: ["BAD_DATE"], 9: ["MISSING_UNIT", "BAD_CATEGORY"], 10: [], 11: ["DUPLICATE_LINE"],
    });
    expect(await commitImport(db, manager, org, id)).toEqual({ added: 0, needReview: 9 });
    expect(await stock()).toEqual(before);

    const row = (n: number) => d.rows.find((r) => r.row === n)!;
    expect(await edit(id, row(2), { choice: waterId, quantity: "288", unit: "bottle" })).toEqual([]);
    expect(await edit(id, row(4), {})).toEqual(["BAD_QUANTITY"]); // accepting is not fixing
    expect(await edit(id, row(7), { choice: waterId })).toEqual([]);
    expect(await edit(id, row(11), {})).toEqual([]);
    await skipFlagged(db, manager, org, id);
    expect((await detail(id)).counts).toEqual({ ready: 4, flagged: 0, skipped: 6 });
    expect(await commitImport(db, manager, org, id)).toEqual({ added: 4, needReview: 0 });
    expect(await stock()).toEqual({ ...before, "Bottled water": before["Bottled water"] + 293, Towel: 10 });
  });

  it("checks again at commit, in case the catalog changed", async () => {
    const id = await stage("name,qty,unit\nGenerator,2,each");
    await createItem(db, manager, org, { name: "generator", sku: "", category: "OTHER", unit: "each", lowStockThreshold: "", barcode: "" });
    expect(await commitImport(db, manager, org, id)).toEqual({ added: 0, needReview: 1 });
    expect((await detail(id)).rows[0].flags).toEqual(["SIMILAR_NAME"]);
  });

  it("refuses one code with two units, and adds nothing", async () => {
    const id = await stage("name,qty,unit,sku,lot\nGloves,2,box,GLV,A\nGloves,2,pair,GLV,B");
    expect(await code(commitImport(db, manager, org, id))).toBe("CONFLICT");
    expect(await stock()).not.toHaveProperty("Gloves");
  });

  it("can match columns by hand and warns about a file added before", async () => {
    const csv = "thing,how many,measure\nCot,4,each";
    const first = await stage(csv);
    expect((await detail(first)).counts.flagged).toBe(1);
    await mapImport(db, manager, org, first, { name: "0", quantity: "1", unit: "2" });
    expect(await commitImport(db, manager, org, first)).toEqual({ added: 1, needReview: 0 });
    const second = await stage(csv);
    expect((await detail(second)).repeated).toBe(true);
    await discardImport(db, manager, org, second);
    expect(await code(commitImport(db, manager, org, second))).toBe("CONFLICT");
  });

  it("is for managers, and explains files it can't read", async () => {
    expect(await code(stage("name,qty\nA,1", counter))).toBe("FORBIDDEN");
    expect(await code(stage("PK\u0003\u0004 a workbook"))).toBe("VALIDATION");
    expect(await code(stage(Buffer.from("d0cf11e0a1b11ae1", "hex")))).toBe("VALIDATION");
    expect(await code(stage("name,qty"))).toBe("VALIDATION");
    const latin = await stage(Buffer.from("name,qty,unit\nPi\xf1ata,1,each", "latin1"));
    expect((await detail(latin)).rows[0].data.name).toBe("Piñata");
  });
});
