import { describe, expect, it } from "vitest";
import { readXlsx } from "@/server/xlsx";
import { workbook, zip } from "./helpers/xlsx";

/** Reading an Excel workbook as rows of text. */

const read = (o: Parameters<typeof workbook>[0]) => readXlsx(zip(workbook(o))).map((r) => r.cells);
const problem = (b: Buffer) => { try { readXlsx(b); return "OK"; } catch (e) { return (e as Error).message; } };

describe("readXlsx", () => {
  it("reads shared, rich and inline text, booleans, errors and saved formula results, keeping empty cells in place", () => {
    expect(read({
      strings: `<si><t>Water &amp; ice</t></si><si><r><t>Hygiene </t></r><r><rPr/><t xml:space="preserve">kit</t></r><rPh sb="0" eb="1"><t>x</t></rPh></si>`,
      rows: `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"/>
        <row r="3"><c r="A3" t="inlineStr"><is><t>Tarp &lt;10x12&gt;</t></is></c><c r="B3" t="b"><v>1</v></c><c r="C3" t="e"><v>#N/A</v></c><c r="D3" t="str"><f>A1&amp;"x"</f><v>made</v></c><c r="E3"><f>1+1</f><v>2</v></c><c r="F3"><f>1</f></c></row>`,
    })).toEqual([["Water & ice", "", "Hygiene kit"], ["Tarp <10x12>", "TRUE", "#N/A", "made", "2"]]);
  });

  it("reads files whose tags carry a prefix and whose cells have no address", () => {
    const parts = workbook({ rows: "" });
    parts["xl/worksheets/sheet1.xml"] = `<x:worksheet xmlns:x="y"><!-- <x:row> --><x:sheetData><x:row><x:c><x:v>1</x:v></x:c><x:c t="inlineStr"><x:is><x:t><![CDATA[a<b]]></x:t></x:is></x:c></x:row></x:sheetData></x:worksheet>`;
    expect(readXlsx(zip(parts))).toEqual([{ row: 1, cells: ["1", "a<b"] }]);
  });

  it("keeps each row's place in the sheet when rows above it are blank or left out", () => {
    const rows = `<row r="2"><c><v>1</v></c></row><row r="3"/><row><c><v>2</v></c></row><row r="9"><c><v>3</v></c></row><row r="1"><c><v>4</v></c></row>`;
    expect(readXlsx(zip(workbook({ rows }))).map((r) => r.row)).toEqual([2, 4, 9, 10]);
  });

  it("turns dates into days, and leaves incomplete ones incomplete", () => {
    const o = {
      formats: { 164: 'yyyy"-"mm;@', 165: "[$-409]mmmm d, yyyy", 166: "[Red]0.00", 167: "mmm-yy" }, xfs: [0, 14, 164, 165, 166, 167, 16],
      rows: `<row>${[1, 2, 3, 4, 5, 6, 0].map((s) => `<c s="${s}"><v>46387</v></c>`).join("")}<c s="1"><v>1</v></c><c s="1"><v>46387.75</v></c><c t="d"><v>2026-12-31T00:00:00</v></c></row>`,
    };
    expect(read(o)[0]).toEqual(["2026-12-31", "2026-12", "2026-12-31", "46387", "2026-12", "12-31", "46387", "1900-01-01", "2026-12-31", "2026-12-31"]);
    expect(read({ date1904: true, xfs: [14], rows: `<row><c><v>44925</v></c></row>` })).toEqual([["2026-12-31"]]);
  });

  it("keeps barcodes: padded formats keep their zeros, and numbers Excel shortened are recognizable", () => {
    expect(read({
      formats: { 164: "000000000000" }, xfs: [0, 164],
      rows: `<row><c s="1"><v>12345678905</v></c><c><v>1.2345678905E10</v></c><c><v>123456789012345680</v></c><c><v>0.30000000000000004</v></c></row>`,
    })).toEqual([["012345678905", "12345678905", "1.2345678901234568e+17", "0.3"]]);
  });

  it("reads the first sheet a person can see", () => {
    expect(read({ hiddenFirst: true, rows: "<row><c><v>5</v></c></row>" })).toEqual([["5"]]);
  });

  it("refuses files it can't read, and stays small", () => {
    expect(problem(Buffer.from("PK\u0003\u0004 a workbook"))).toMatch(/damaged/);
    const good = zip(workbook({ rows: "<row><c><v>5</v></c></row>" }));
    expect(problem(good.subarray(0, good.length - 60))).toMatch(/damaged/);
    expect(problem(zip({ "word/document.xml": "<w/>" }))).toMatch(/damaged/);
    expect(problem(zip(workbook({ rows: "" }), 1))).toMatch(/password/);
    expect(problem(zip(workbook({ rows: " ".repeat(31 * 1024 * 1024) })))).toMatch(/damaged/);
    expect(read({ rows: `<row><c r="A1"><v>1</v></c><c r="XFD1"><v>2</v></c><c r="B1" t="str"><v>${"x".repeat(9000)}</v></c></row>` })[0].map((c) => c.length)).toEqual([1, 500]);
    const started = Date.now();
    problem(zip(workbook({ rows: "<!--".repeat(500_000) })));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
