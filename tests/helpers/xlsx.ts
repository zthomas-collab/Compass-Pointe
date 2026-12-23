import { crc32, deflateRawSync } from "node:zlib";

/** Builds a zip from text parts, compressed like Excel does. */
export function zip(parts: Record<string, string>, flags = 0): Buffer {
  const files: Buffer[] = [];
  const index: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(parts)) {
    const raw = Buffer.from(text);
    const data = deflateRawSync(raw);
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0); h.writeUInt16LE(flags, 2); h.writeUInt16LE(8, 4);
    h.writeUInt32LE(crc32(raw), 10); h.writeUInt32LE(data.length, 14); h.writeUInt32LE(raw.length, 18); h.writeUInt16LE(Buffer.byteLength(name), 22);
    const file = Buffer.concat([Buffer.from("PK\u0003\u0004"), h, Buffer.from(name), data]);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(at, 10);
    index.push(Buffer.concat([Buffer.from("PK\u0001\u0002"), Buffer.from([20, 0]), h, rest.subarray(0, 14), Buffer.from(name)]));
    files.push(file);
    at += file.length;
  }
  const dir = Buffer.concat(index);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(index.length, 4); end.writeUInt16LE(index.length, 6); end.writeUInt32LE(dir.length, 8); end.writeUInt32LE(at, 12);
  return Buffer.concat([...files, dir, Buffer.from("PK\u0005\u0006"), end]);
}

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** A small workbook. `rows` is the XML inside sheetData; `strings` the XML inside sst; `xfs` number format ids by style. */
export function workbook(o: { rows: string; strings?: string; formats?: Record<number, string>; xfs?: number[]; date1904?: boolean; hiddenFirst?: boolean }): Record<string, string> {
  return {
    "[Content_Types].xml": "<Types/>",
    "_rels/.rels": `<Relationships><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="${REL}"><workbookPr${o.date1904 ? ' date1904="1"' : ""}/><sheets>${o.hiddenFirst ? '<sheet name="Lists" sheetId="9" state="hidden" r:id="rId9"/>' : ""}<sheet name="Stock" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId9" Type="${REL}/worksheet" Target="worksheets/hidden.xml"/><Relationship Id="rId1" Type="${REL}/worksheet" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId3" Type="${REL}/styles" Target="styles.xml"/></Relationships>`,
    "xl/worksheets/hidden.xml": `<worksheet><sheetData><row><c><v>999</v></c></row></sheetData></worksheet>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${o.rows}</sheetData></worksheet>`,
    "xl/sharedStrings.xml": `<sst>${o.strings ?? ""}</sst>`,
    "xl/styles.xml": `<styleSheet><numFmts>${Object.entries(o.formats ?? {}).map(([id, c]) => `<numFmt numFmtId="${id}" formatCode="${c.replaceAll('"', "&quot;")}"/>`).join("")}</numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>${(o.xfs ?? [0]).map((f) => `<xf numFmtId="${f}"/>`).join("")}</cellXfs></styleSheet>`,
  };
}
