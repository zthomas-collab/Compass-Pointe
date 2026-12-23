import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { toCsv } from "@/lib/csv";
import { sitrepRows, type SitrepSnapshot } from "@/lib/sitrep";
import type { Driver, Tx } from "../db";
import { runIn } from "../db/context";
import { AppError, fromDbError } from "../errors";
import { sitrepPdf } from "../sitrep-pdf";
import type { ObjectStore } from "../storage";
import { assertExecutive } from "./access";
import { parseOrThrow } from "./identity";
import { getMetrics, type Metrics } from "./metrics";
import { brandName, newToken, writeAudit } from "./shared";

/**
 * Situation reports: the headquarters numbers at one moment, frozen in `issued_documents`, as a stored PDF and a CSV
 * written from the same frozen numbers. Platform administrators only; creating and downloading are audited.
 */

const createSchema = z.object({
  /** Chosen by the form, so sending it twice makes one report. */
  id: z.string().uuid().toLowerCase(),
  event: z.enum(["all", "none"]).or(z.string().uuid().toLowerCase()),
  signerTitle: z.string().trim().min(1, "Enter your title").max(120),
});

/** What leaves the platform. Restricted sites are never named, and people reached is withheld for small groups. */
function snapshotOf(m: Metrics): SitrepSnapshot {
  return {
    asOf: m.asOf.toISOString(),
    scope: { event: m.event, name: m.eventName },
    visits: m.visits,
    totals: m.totals,
    cover: m.cover.map((c) => ({
      org: c.orgName, site: c.sitePublic ? c.siteName : "A site that isn't public", item: c.itemName, category: c.category, unit: c.unit,
      onHand: c.onHand, perHour: c.perHour, hours: c.hours,
    })),
    partners: m.partners.map((p) => ({ name: p.name, visits: p.visits, items: p.items, healthy: p.healthy, short: p.short, totals: p.totals })),
    events: m.event === "all"
      ? m.byEvent.map((e) => ({ name: e.name, visits: e.visits, totals: e.totals.map(({ category, unit, received, distributed }) => ({ category, unit, received, distributed })) }))
      : [],
  };
}

/** True when this exact request already made its report; CONFLICT when the id belongs to a different one. */
async function alreadyMade(tx: Tx, userId: string, f: z.output<typeof createSchema>): Promise<boolean> {
  const [d] = await tx.query<{ same: boolean }>(
    `SELECT kind = 'SITREP' AND signer_user_id = $2 AND signer_title = $3 AND snapshot->'scope'->>'event' = $4 AS same FROM issued_documents WHERE id = $1`,
    [f.id, userId, f.signerTitle, f.event]);
  if (d && !d.same) throw new AppError("CONFLICT", "This form was already used for another report. Reload the page and try again.");
  return Boolean(d);
}

/** Removes a PDF no report uses. A commit whose answer was lost may still have kept it, so the database is asked first. */
async function discard(driver: Driver, store: ObjectStore, key: string): Promise<void> {
  try {
    const used = await runIn(driver, { kind: "system" }, (tx) => tx.query(`SELECT 1 FROM issued_documents WHERE storage_key = $1`, [key]));
    if (!used.length) await store.delete(key);
  } catch (err) {
    console.error(JSON.stringify({ level: "error", action: "sitreps.discard", key, message: (err as Error).message }));
  }
}

/** Returns the report's id. Sending the same form again, even at the same moment, returns the first report. */
export async function createSitrep(driver: Driver, store: ObjectStore, userId: string, raw: unknown): Promise<string> {
  const f = parseOrThrow(createSchema, raw);
  const signer = await runIn(driver, { kind: "system" }, async (tx) => {
    await assertExecutive(tx, userId);
    if (await alreadyMade(tx, userId, f)) return null;
    return (await tx.query<{ name: string }>(`SELECT display_name AS name FROM users WHERE id = $1`, [userId]))[0].name;
  });
  if (signer === null) return f.id;

  const snapshot = snapshotOf(await getMetrics(driver, userId, { event: f.event }));
  const pdf = await sitrepPdf(snapshot, { brand: brandName(), signerName: signer, signerTitle: f.signerTitle });
  const key = `sitreps/${randomUUID()}.pdf`;
  await store.put(key, pdf, "application/pdf");
  let saved = false;
  try {
    saved = await runIn(driver, { kind: "system" }, async (tx) => {
      const rows = await tx.query(
        `INSERT INTO issued_documents (id, kind, event_id, verify_code, storage_key, sha256, snapshot, signer_user_id, signer_name, signer_title)
         VALUES ($1, 'SITREP', $2, $3, $4, $5, $6::jsonb, $7, $8, $9) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [f.id, ["all", "none"].includes(f.event) ? null : f.event, newToken(), key, createHash("sha256").update(pdf).digest("hex"),
          JSON.stringify(snapshot), userId, signer, f.signerTitle]);
      if (!rows.length) return !(await alreadyMade(tx, userId, f));
      await writeAudit(tx, { actorUserId: userId, action: "SITREP_CREATED", subjectType: "issued_document", subjectId: f.id, details: { event: f.event } });
      return true;
    });
  } catch (err) {
    throw fromDbError(err);
  } finally {
    if (!saved) await discard(driver, store, key);
  }
  return f.id;
}

export type SitrepListing = { id: string; scope: string; asOf: string; signerName: string; signerTitle: string };

/** The latest 50. */
export async function listSitreps(driver: Driver, userId: string): Promise<SitrepListing[]> {
  await runIn(driver, { kind: "system" }, (tx) => assertExecutive(tx, userId));
  return runIn(driver, { kind: "viewer", userId }, (tx) => tx.query<SitrepListing>(
    `SELECT id, snapshot->'scope'->>'name' AS scope, snapshot->>'asOf' AS "asOf", signer_name AS "signerName", signer_title AS "signerTitle"
       FROM issued_documents WHERE kind = 'SITREP' ORDER BY issued_at DESC, id LIMIT 50`));
}

export async function readDocument(driver: Driver, store: ObjectStore, userId: string, id: string, format: "pdf" | "csv"):
  Promise<{ bytes: Buffer; contentType: string; name: string }> {
  if (!z.string().uuid().safeParse(id).success) throw new AppError("NOT_FOUND", "Document not found.");
  await runIn(driver, { kind: "system" }, (tx) => assertExecutive(tx, userId));
  const [d] = await runIn(driver, { kind: "viewer", userId }, (tx) => tx.query<{
    storage_key: string; sha256: string; snapshot: SitrepSnapshot; signer_name: string; signer_title: string;
  }>(`SELECT storage_key, sha256, snapshot, signer_name, signer_title FROM issued_documents WHERE id = $1 AND kind = 'SITREP'`, [id]));
  if (!d) throw new AppError("NOT_FOUND", "Document not found.");
  const rows = format === "csv" ? sitrepRows(d.snapshot, { name: d.signer_name, title: d.signer_title }) : null;
  const bytes = rows ? Buffer.from(toCsv(rows), "utf8") : await store.get(d.storage_key);
  if (!bytes) throw new AppError("NOT_FOUND", "Document not found.");
  if (!rows && createHash("sha256").update(bytes).digest("hex") !== d.sha256) throw new Error("A stored situation report does not match its record.");
  await runIn(driver, { kind: "system" }, (tx) => writeAudit(tx, {
    actorUserId: userId, action: "SITREP_DOWNLOADED", subjectType: "issued_document", subjectId: id,
    details: { format, event: d.snapshot.scope.event, ...(rows ? { rows: rows.length - 1 } : {}) },
  }));
  return { bytes, contentType: rows ? "text/csv; charset=utf-8" : "application/pdf", name: `situation-report-${d.snapshot.asOf.slice(0, 16).replace(/[:T]/g, "-")}.${format}` };
}
