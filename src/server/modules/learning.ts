import { z } from "zod";
import { parseYouTubeId, youTubeWatchUrl } from "@/lib/youtube";
import { LEARNING_CATEGORIES, LEARNING_STATUSES, type LearningCategory, type LearningKind, type LearningStatus } from "@/lib/learning";
import type { Driver, Tx } from "../db";
import { runIn } from "../db/context";
import { AppError, fromDbError } from "../errors";
import { loadAccess } from "./access";
import { parseOrThrow } from "./identity";
import { assertPlatformAdmin } from "./organizations";
import { writeAudit } from "./shared";
import { likePattern } from "./sql";

/**
 * The learning library: YouTube videos and plain-text articles. Executives publish directly; county administrators and
 * editors of approved organizations submit for an executive's review. The public reads published items through a view.
 */
const PENDING_LIMIT = 10;
const uuid = z.string().uuid();
const notFound = () => new AppError("NOT_FOUND", "Item not found.");
const STALE = "This item changed since you opened it. Reload the page and look at it again.";

const contentFields = {
  title: z.string().trim().min(5, "Give it a title of at least 5 characters").max(140),
  description: z.string().trim().min(10, "Add a short description of at least 10 characters").max(600),
  category: z.enum(LEARNING_CATEGORIES, { message: "Choose a category" }),
  url: z.string().trim().max(300).optional(),
  // Browsers post line breaks as CRLF and count each as one character.
  body: z.string().transform((s) => s.replace(/\r\n/g, "\n").trim()).pipe(z.string().max(20000)).optional(),
};
export const resourceSchema = z.object({
  ...contentFields,
  kind: z.enum(["VIDEO", "ARTICLE"]),
  orgId: uuid.optional().or(z.literal("").transform(() => undefined)),
});
export const editSchema = z.object({ ...contentFields, resourceId: uuid, revision: z.coerce.number().int().min(1) });
export const moderationSchema = z.object({
  resourceId: uuid,
  revision: z.coerce.number().int().min(1),
  decision: z.enum(["publish", "reject", "archive", "review"], { message: "Choose a decision" }),
  note: z.string().trim().max(1000).optional().transform((v) => (v ? v : null)),
});

/** What is stored for each kind: a video id or an article, never both. */
function content(kind: LearningKind, i: { url?: string; body?: string }): { youtubeId: string | null; body: string | null } {
  if (kind === "VIDEO") {
    const youtubeId = parseYouTubeId(i.url ?? "");
    if (!youtubeId) throw new AppError("VALIDATION", "Paste a YouTube link (youtube.com or youtu.be). Other video sites are not accepted.", { url: ["Not a YouTube link"] });
    return { youtubeId, body: null };
  }
  if (!i.body || i.body.length < 50) throw new AppError("VALIDATION", "Write at least a few sentences (50 characters).", { body: ["Too short"] });
  return { youtubeId: null, body: i.body };
}

type Author = { executive: boolean; countyAdmin: boolean; orgIds: string[] };

/** Who may add items, and for which organizations: those where the person is an editor or administrator today. */
async function loadAuthor(tx: Tx, userId: string): Promise<Author> {
  const a = await loadAccess(tx, userId);
  const orgs = await tx.query<{ org_id: string }>(
    `SELECT org_id FROM organization_memberships WHERE user_id = $1 AND org_id = ANY ($2::uuid[]) AND status = 'ACTIVE' AND role IN ('ORG_ADMIN','EDITOR')`,
    [userId, a.orgIds]);
  return { executive: a.executive, countyAdmin: a.countyIds.length > 0, orgIds: orgs.map((o) => o.org_id) };
}
async function assertAuthor(tx: Tx, userId: string): Promise<Author> {
  const who = await loadAuthor(tx, userId);
  if (!who.executive && !who.countyAdmin && who.orgIds.length === 0) {
    throw new AppError("FORBIDDEN", "Only administrators and editors of approved organizations can add learning materials.");
  }
  return who;
}
function canEdit(who: Author, userId: string, item: { org_id: string | null; submitted_by: string }): boolean {
  if (who.executive) return true;
  return item.org_id ? who.orgIds.includes(item.org_id) : who.countyAdmin && item.submitted_by === userId;
}

export async function submitResource(driver: Driver, userId: string, raw: unknown): Promise<{ id: string; status: LearningStatus }> {
  const input = parseOrThrow(resourceSchema, raw);
  const c = content(input.kind, input);
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      const who = await assertAuthor(tx, userId);
      if (input.orgId && !who.orgIds.includes(input.orgId)) throw new AppError("FORBIDDEN", "You cannot add materials for that organization.");
      if (!input.orgId && !who.executive && !who.countyAdmin) throw new AppError("VALIDATION", "Choose your organization.", { orgId: ["Required"] });
      // One submission at a time per person, so the limit holds and a repeated send finds the first one.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`learning:${userId}`]);
      const same = await tx.query<{ id: string; status: LearningStatus }>(
        `SELECT id, status FROM learning_resources
          WHERE submitted_by = $1 AND status IN ('PENDING_REVIEW','PUBLISHED') AND org_id IS NOT DISTINCT FROM $2::uuid AND title = $3 AND description = $4
            AND category = $5 AND youtube_id IS NOT DISTINCT FROM $6 AND body IS NOT DISTINCT FROM $7 LIMIT 1`,
        [userId, input.orgId ?? null, input.title, input.description, input.category, c.youtubeId, c.body]);
      if (same.length) return same[0];
      if (!who.executive) {
        const pending = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM learning_resources WHERE submitted_by = $1 AND status = 'PENDING_REVIEW'`, [userId]);
        if (pending[0].n >= PENDING_LIMIT) throw new AppError("RATE_LIMITED", `You have ${PENDING_LIMIT} items waiting for review. Please wait for a decision before adding more.`);
      }
      const status: LearningStatus = who.executive ? "PUBLISHED" : "PENDING_REVIEW";
      const r = await tx.query<{ id: string }>(
        `INSERT INTO learning_resources (title, description, category, kind, youtube_id, body, org_id, submitted_by, status, published_at, last_reviewed_at, reviewed_by)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, d.at, d.at, CASE WHEN d.at IS NOT NULL THEN $8::uuid END
           FROM (SELECT CASE WHEN $9 = 'PUBLISHED' THEN now() END AS at) d RETURNING id`,
        [input.title, input.description, input.category, input.kind, c.youtubeId, c.body, input.orgId ?? null, userId, status]);
      await writeAudit(tx, { actorUserId: userId, actorOrgId: input.orgId, action: who.executive ? "LEARNING_PUBLISHED" : "LEARNING_SUBMITTED",
        subjectType: "learning_resource", subjectId: r[0].id, details: { kind: input.kind } });
      return { id: r[0].id, status };
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

const DECISIONS: Record<z.infer<typeof moderationSchema>["decision"], { from: LearningStatus[]; to: LearningStatus }> = {
  publish: { from: ["PENDING_REVIEW", "ARCHIVED"], to: "PUBLISHED" },
  reject: { from: ["PENDING_REVIEW"], to: "REJECTED" },
  archive: { from: ["PUBLISHED"], to: "ARCHIVED" },
  review: { from: ["PUBLISHED"], to: "PUBLISHED" },
};

/** Executive only. A decision applies to the revision the reviewer read; not approving needs a reason the submitter can read. */
export async function moderateResource(driver: Driver, userId: string, raw: unknown): Promise<void> {
  const i = parseOrThrow(moderationSchema, raw);
  if (i.decision === "reject" && (!i.note || i.note.length < 5)) throw new AppError("VALIDATION", "Tell the submitter why this was not approved.", { note: ["Required"] });
  try {
    await runIn(driver, { kind: "system" }, async (tx) => {
      await assertPlatformAdmin(tx, userId);
      const cur = await tx.query<{ status: LearningStatus; revision: number }>(`SELECT status, revision FROM learning_resources WHERE id = $1 FOR UPDATE`, [i.resourceId]);
      if (!cur.length) throw notFound();
      const move = DECISIONS[i.decision];
      if (cur[0].revision !== i.revision || !move.from.includes(cur[0].status)) throw new AppError("CONFLICT", STALE);
      await tx.query(
        `UPDATE learning_resources SET status = $2, published_at = CASE WHEN $2 = 'PUBLISHED' THEN coalesce(published_at, now()) END,
                reviewed_by = $3, last_reviewed_at = now(), review_note = $4, revision = revision + 1 WHERE id = $1`,
        [i.resourceId, move.to, userId, i.note]);
      await writeAudit(tx, { actorUserId: userId, action: `LEARNING_${i.decision.toUpperCase()}`, subjectType: "learning_resource", subjectId: i.resourceId });
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

/** An executive's edit of a published item stays published. Every other edit goes (back) to review. */
export async function editResource(driver: Driver, userId: string, raw: unknown): Promise<LearningStatus> {
  const i = parseOrThrow(editSchema, raw);
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      const cur = await tx.query<{ kind: LearningKind; status: LearningStatus; revision: number; submitted_by: string; org_id: string | null }>(
        `SELECT kind, status, revision, submitted_by, org_id FROM learning_resources WHERE id = $1 FOR UPDATE`, [i.resourceId]);
      const who = await loadAuthor(tx, userId); // after the wait for the lock, so a membership that ended meanwhile counts
      if (!cur.length || !canEdit(who, userId, cur[0])) throw notFound();
      if (cur[0].status === "ARCHIVED") throw new AppError("CONFLICT", "Archived items cannot be edited.");
      if (cur[0].revision !== i.revision) throw new AppError("CONFLICT", STALE);
      const c = content(cur[0].kind, i);
      const status: LearningStatus = who.executive && cur[0].status === "PUBLISHED" ? "PUBLISHED" : "PENDING_REVIEW";
      await tx.query(
        `UPDATE learning_resources SET title = $2, description = $3, category = $4, youtube_id = $5, body = $6, status = $7,
                published_at = CASE WHEN $7 = 'PUBLISHED' THEN published_at END, revision = revision + 1 WHERE id = $1`,
        [i.resourceId, i.title, i.description, i.category, c.youtubeId, c.body, status]);
      await writeAudit(tx, { actorUserId: userId, actorOrgId: cur[0].org_id, action: "LEARNING_EDITED", subjectType: "learning_resource", subjectId: i.resourceId, details: { status } });
      return status;
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

// --------------------------- reads ---------------------------
export type LearningRow = {
  id: string; title: string; description: string; category: LearningCategory; kind: LearningKind; youtubeId: string | null; body: string | null;
  status: LearningStatus; revision: number; reviewNote: string | null; orgName: string | null; lastReviewedAt: Date | null; createdAt: Date;
};
const toRow = (r: Record<string, unknown>): LearningRow => ({
  id: r.id as string, title: r.title as string, description: r.description as string, category: r.category as LearningCategory, kind: r.kind as LearningKind,
  youtubeId: r.youtube_id as string | null, body: r.body as string | null, status: r.status as LearningStatus, revision: r.revision as number,
  reviewNote: r.review_note as string | null, orgName: r.org_name as string | null, lastReviewedAt: r.last_reviewed_at as Date | null, createdAt: r.created_at as Date,
});
// shortcut: lists stop at 200 items, add paging when the library gets near that.
const LIST_LIMIT = 200;

/** The executive's list for one status, the longest waiting first. */
export async function listForModeration(driver: Driver, userId: string, status: unknown = "PENDING_REVIEW"): Promise<(LearningRow & { submitterEmail: string })[]> {
  const st = parseOrThrow(z.enum(LEARNING_STATUSES), status);
  return runIn(driver, { kind: "system" }, async (tx) => {
    await assertPlatformAdmin(tx, userId);
    const r = await tx.query<Record<string, unknown>>(
      `SELECT l.*, o.display_name AS org_name, u.email AS submitter_email FROM learning_resources l
         LEFT JOIN organizations o ON o.id = l.org_id JOIN users u ON u.id = l.submitted_by
        WHERE l.status = $1 ORDER BY l.created_at LIMIT ${LIST_LIMIT}`, [st]);
    return r.map((x) => ({ ...toRow(x), submitterEmail: x.submitter_email as string }));
  });
}

/** What the signed-in person or their organizations submitted. Row-level security does the scoping. */
export async function listMine(driver: Driver, userId: string): Promise<LearningRow[]> {
  await runIn(driver, { kind: "system" }, (tx) => assertAuthor(tx, userId));
  return runIn(driver, { kind: "viewer", userId }, async (tx) => {
    const r = await tx.query<Record<string, unknown>>(
      `SELECT l.*, o.display_name AS org_name FROM learning_resources l LEFT JOIN organizations o ON o.id = l.org_id
        WHERE l.submitted_by = ics.viewer_id() OR l.org_id = ANY (ics.viewer_approved_org_ids())
        ORDER BY l.created_at DESC LIMIT ${LIST_LIMIT}`);
    return r.map(toRow);
  });
}

/** One item to edit, for those who may. `staysPublic` says whether saving keeps a published item public. */
export async function getEditable(driver: Driver, userId: string, id: string): Promise<LearningRow & { url: string; staysPublic: boolean }> {
  if (!uuid.safeParse(id).success) throw notFound();
  return runIn(driver, { kind: "system" }, async (tx) => {
    const who = await loadAuthor(tx, userId);
    const r = await tx.query<Record<string, unknown> & { org_id: string | null; submitted_by: string }>(
      `SELECT l.*, o.display_name AS org_name FROM learning_resources l LEFT JOIN organizations o ON o.id = l.org_id WHERE l.id = $1`, [id]);
    if (!r.length || !canEdit(who, userId, r[0])) throw notFound();
    const row = toRow(r[0]);
    return { ...row, url: row.youtubeId ? youTubeWatchUrl(row.youtubeId) : "", staysPublic: who.executive };
  });
}

// --------------------------- public ---------------------------
export type PublicLearning = {
  id: string; title: string; description: string; category: LearningCategory; kind: LearningKind; orgName: string | null; lastReviewedAt: Date | null;
};
const toPublic = (r: Record<string, unknown>): PublicLearning => ({
  id: r.id as string, title: r.title as string, description: r.description as string, category: r.category as LearningCategory,
  kind: r.kind as LearningKind, orgName: r.org_name as string | null, lastReviewedAt: r.last_reviewed_at as Date | null,
});

/** Published items, newest first. An unknown category is ignored. */
export async function listPublicResources(driver: Driver, filter: { category?: string; q?: string } = {}): Promise<PublicLearning[]> {
  const category = LEARNING_CATEGORIES.find((c) => c === filter.category) ?? null;
  const q = String(filter.q ?? "").trim().slice(0, 80);
  const r = await runIn(driver, { kind: "anon" }, (tx) => tx.query<Record<string, unknown>>(
    `SELECT id, title, description, category, kind, org_name, last_reviewed_at FROM public_learning_resources
      WHERE ($1::text IS NULL OR category = $1) AND (title ILIKE $2 OR description ILIKE $2)
      ORDER BY published_at DESC LIMIT ${LIST_LIMIT}`, [category, likePattern(q)]));
  return r.map(toPublic);
}

export async function getPublicResource(driver: Driver, id: string): Promise<(PublicLearning & { youtubeId: string | null; body: string | null }) | null> {
  if (!uuid.safeParse(id).success) return null;
  const r = await runIn(driver, { kind: "anon" }, (tx) => tx.query<Record<string, unknown>>(`SELECT * FROM public_learning_resources WHERE id = $1`, [id]));
  return r.length ? { ...toPublic(r[0]), youtubeId: r[0].youtube_id as string | null, body: r[0].body as string | null } : null;
}
