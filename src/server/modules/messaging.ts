import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Driver, Tx } from "../db";
import { runIn } from "../db/context";
import { prepareDocument, scanDocument } from "../documents";
import { AppError, fromDbError } from "../errors";
import type { Scanner } from "../scanner";
import type { ObjectStore } from "../storage";
import { parseOrThrow } from "./identity";
import { writeAudit } from "./shared";

/**
 * Messaging between organizations (migration 0021).
 *
 * A conversation belongs to organizations, not people: every active member of a participating, approved and
 * publishing organization reads it; ORG_ADMIN and EDITOR members post. DIRECT conversations join two vendors
 * (one per pair); TRADE conversations are opened by the Trading Post when a proposal is accepted.
 *
 * Reads run as the viewer (row-level security filters them). Writes run in the system context after the explicit
 * checks below, because they also bump the conversation's sequence number. Anyone without access gets NOT_FOUND,
 * so the existence of a conversation is never revealed.
 */

export const MESSAGE_MAX_CHARS = 4000;
export const MESSAGE_PAGE_SIZE = 50;
export const CONVERSATION_PAGE_SIZE = 30;
/** A member counts as online while a live connection has sent a heartbeat this recently. */
export const PRESENCE_WINDOW_SECONDS = 75;
/** Files on one message, and unsent uploads one person may hold at a time. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_PENDING_ATTACHMENTS = 10;
/** Unsent uploads older than this are deleted. */
export const PENDING_ATTACHMENT_TTL_HOURS = 24;

const uuid = z.string().uuid();
const notFound = () => new AppError("NOT_FOUND", "Conversation not found.");
const POSTING_ROLES = new Set(["ORG_ADMIN", "EDITOR"]);

export type OrgRef = { id: string; name: string };
export type MessageDto = {
  id: string;
  conversationId: string;
  seq: number;
  kind: "TEXT" | "SYSTEM";
  body: string | null;
  deleted: boolean;
  createdAt: string;
  sender: { userId: string; name: string; orgId: string; orgName: string };
  attachments: { id: string; fileName: string; contentType: string; byteSize: number }[];
};
export type ConversationSummary = {
  id: string;
  kind: "DIRECT" | "TRADE";
  subject: string | null;
  /** The organizations on the other side (the viewer's own are left out). */
  otherOrgs: OrgRef[];
  myOrgIds: string[];
  lastSeq: number;
  lastMessage: { body: string | null; deleted: boolean; kind: string; at: string; orgName: string } | null;
  lastActivityAt: string;
  unread: number;
  canPost: boolean;
};

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

type Seat = { orgId: string; role: string };

/** The viewer's seats in a conversation: participating organizations they actively belong to (active orgs only). */
async function seats(tx: Tx, userId: string, conversationId: string): Promise<Seat[]> {
  if (!uuid.safeParse(conversationId).success) throw notFound();
  return tx.query<Seat>(
    `SELECT p.org_id AS "orgId", m.role::text AS role
       FROM conversation_participants p
       JOIN organization_memberships m ON m.org_id = p.org_id AND m.user_id = $2 AND m.status = 'ACTIVE'
       JOIN users u ON u.id = m.user_id AND u.status = 'ACTIVE'
      WHERE p.conversation_id = $1 AND ics.org_is_active(p.org_id)
      ORDER BY p.joined_at, p.org_id`,
    [conversationId, userId],
  );
}

async function requireSeat(tx: Tx, userId: string, conversationId: string): Promise<Seat[]> {
  const s = await seats(tx, userId, conversationId);
  if (!s.length) throw notFound();
  return s;
}

/** The organization a post is made as. A person in two participating organizations must say which. */
async function postingSeat(tx: Tx, userId: string, conversationId: string, asOrgId?: string | null): Promise<Seat> {
  const all = await requireSeat(tx, userId, conversationId);
  const can = all.filter((s) => POSTING_ROLES.has(s.role));
  if (!can.length) throw new AppError("FORBIDDEN", "Your role in this organization can read messages but not send them.");
  if (asOrgId) {
    const chosen = can.find((s) => s.orgId === asOrgId);
    if (!chosen) throw new AppError("FORBIDDEN", "You cannot post for that organization here.");
    return chosen;
  }
  if (can.length > 1) {
    throw new AppError("VALIDATION", "Choose which organization you are writing for.", { asOrgId: ["Required"] });
  }
  return can[0];
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const listSchema = z.object({
  q: z.string().trim().max(100).optional().transform((v) => v || undefined),
  /** Cursor: lastActivityAt of the last conversation on the previous page. */
  before: z.string().datetime({ offset: true }).optional().or(z.literal("").transform(() => undefined)),
  limit: z.coerce.number().int().min(1).max(100).default(CONVERSATION_PAGE_SIZE),
});

export async function listConversations(
  driver: Driver, userId: string, raw: unknown = {},
): Promise<{ rows: ConversationSummary[]; hasMore: boolean }> {
  const f = parseOrThrow(listSchema, raw);
  return runIn(driver, { kind: "viewer", userId }, async (tx) => {
    const mine = await tx.query<{ org_id: string; role: string }>(
      `SELECT m.org_id, m.role::text AS role FROM organization_memberships m
        WHERE m.user_id = $1 AND m.status = 'ACTIVE' AND m.org_id = ANY (ics.viewer_approved_org_ids())`,
      [userId],
    );
    const myOrgs = new Set(mine.map((m) => m.org_id));
    const postOrgs = new Set(mine.filter((m) => POSTING_ROLES.has(m.role)).map((m) => m.org_id));
    const rows = await tx.query<{
      id: string; kind: "DIRECT" | "TRADE"; subject: string | null; last_seq: string; activity: Date;
      orgs: { id: string; name: string | null }[]; lm_body: string | null; lm_deleted: Date | null; lm_kind: string | null;
      lm_at: Date | null; lm_org: string | null; unread: number;
    }>(
      `SELECT c.id, c.kind, c.subject, c.last_seq, coalesce(c.last_message_at, c.created_at) AS activity,
              (SELECT json_agg(json_build_object('id', p.org_id, 'name', o.display_name) ORDER BY o.display_name)
                 FROM conversation_participants p LEFT JOIN organizations o ON o.id = p.org_id
                WHERE p.conversation_id = c.id) AS orgs,
              lm.body AS lm_body, lm.deleted_at AS lm_deleted, lm.kind AS lm_kind, lm.created_at AS lm_at, lmo.display_name AS lm_org,
              (SELECT count(*)::int FROM messages m
                WHERE m.conversation_id = c.id AND m.seq > coalesce(r.last_read_seq, 0) AND m.sender_user_id <> $1) AS unread
         FROM conversations c
         LEFT JOIN conversation_reads r ON r.conversation_id = c.id AND r.user_id = $1
         LEFT JOIN messages lm ON lm.conversation_id = c.id AND lm.seq = c.last_seq
         LEFT JOIN organizations lmo ON lmo.id = lm.sender_org_id
        WHERE ($2::timestamptz IS NULL OR coalesce(c.last_message_at, c.created_at) < $2)
          AND ($3::text IS NULL
               OR c.subject ILIKE '%' || $3 || '%'
               OR EXISTS (SELECT 1 FROM conversation_participants p JOIN organizations o ON o.id = p.org_id
                           WHERE p.conversation_id = c.id AND NOT (p.org_id = ANY ($4::uuid[])) AND o.display_name ILIKE '%' || $3 || '%')
               OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.deleted_at IS NULL
                             AND to_tsvector('simple', coalesce(m.body, '')) @@ plainto_tsquery('simple', $6)))
        ORDER BY activity DESC, c.id
        LIMIT $5`,
      [userId, f.before ?? null, f.q ? escapeLike(f.q) : null, [...myOrgs], f.limit + 1, f.q ?? null],
    );
    const out = rows.slice(0, f.limit).map<ConversationSummary>((r) => {
      const orgs = (r.orgs ?? []).map((o) => ({ id: o.id, name: o.name ?? "Unavailable organization" }));
      return {
        id: r.id,
        kind: r.kind,
        subject: r.subject,
        otherOrgs: orgs.filter((o) => !myOrgs.has(o.id)),
        myOrgIds: orgs.filter((o) => myOrgs.has(o.id)).map((o) => o.id),
        lastSeq: Number(r.last_seq),
        lastMessage: r.lm_at
          ? { body: r.lm_deleted ? null : r.lm_body, deleted: !!r.lm_deleted, kind: r.lm_kind ?? "TEXT", at: r.lm_at.toISOString(), orgName: r.lm_org ?? "" }
          : null,
        lastActivityAt: r.activity.toISOString(),
        unread: r.unread,
        canPost: orgs.some((o) => postOrgs.has(o.id)),
      };
    });
    return { rows: out, hasMore: rows.length > f.limit };
  });
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Unread totals for the badge in the header and the chat dock. */
export async function unreadSummary(driver: Driver, userId: string): Promise<{ total: number; byConversation: Record<string, number> }> {
  return runIn(driver, { kind: "viewer", userId }, async (tx) => {
    const rows = await tx.query<{ id: string; n: number }>(
      `SELECT c.id, (SELECT count(*)::int FROM messages m
                      WHERE m.conversation_id = c.id AND m.seq > coalesce(r.last_read_seq, 0) AND m.sender_user_id <> $1) AS n
         FROM conversations c LEFT JOIN conversation_reads r ON r.conversation_id = c.id AND r.user_id = $1
        WHERE c.last_seq > coalesce(r.last_read_seq, 0)`,
      [userId],
    );
    const byConversation = Object.fromEntries(rows.filter((r) => r.n > 0).map((r) => [r.id, r.n]));
    return { total: rows.reduce((a, r) => a + r.n, 0), byConversation };
  });
}

const messagesSchema = z.object({
  beforeSeq: z.coerce.number().int().min(1).optional(),
  afterSeq: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(MESSAGE_PAGE_SIZE),
});

export type ThreadPage = {
  conversation: { id: string; kind: "DIRECT" | "TRADE"; subject: string | null; orgs: OrgRef[]; lastSeq: number };
  messages: MessageDto[];
  /** Older messages exist before this page (default and beforeSeq pages). */
  hasOlder: boolean;
  /** More messages exist after this page (afterSeq pages: fetch again from the last seq). */
  hasNewer: boolean;
  /** Highest sequence number each participating organization has read (read receipts). */
  readByOrg: Record<string, number>;
  myReadSeq: number;
  canPost: boolean;
  /** Organizations the viewer can post as (more than one only when they belong to several participants). */
  postAs: OrgRef[];
};

/** A page of messages, oldest first. Default: the newest page. afterSeq fetches what arrived since (reconnects). */
export async function listMessages(driver: Driver, userId: string, conversationId: string, raw: unknown = {}): Promise<ThreadPage> {
  const f = parseOrThrow(messagesSchema, raw);
  const mySeats = await runIn(driver, { kind: "system" }, (tx) => requireSeat(tx, userId, conversationId));
  const page = await runIn(driver, { kind: "viewer", userId }, async (tx) => {
    const c = await tx.query<{ id: string; kind: "DIRECT" | "TRADE"; subject: string | null; last_seq: string }>(
      `SELECT id, kind, subject, last_seq FROM conversations WHERE id = $1`, [conversationId]);
    if (!c.length) throw notFound();
    const orgs = await tx.query<{ id: string; name: string | null }>(
      `SELECT p.org_id AS id, o.display_name AS name FROM conversation_participants p LEFT JOIN organizations o ON o.id = p.org_id
        WHERE p.conversation_id = $1 ORDER BY o.display_name`, [conversationId]);
    const rows = await tx.query<RawMessage>(
      f.afterSeq !== undefined
        ? `${MESSAGE_SELECT} WHERE m.conversation_id = $1 AND m.seq > $2 ORDER BY m.seq ASC LIMIT $3`
        : `${MESSAGE_SELECT} WHERE m.conversation_id = $1 AND ($2::bigint IS NULL OR m.seq < $2) ORDER BY m.seq DESC LIMIT $3`,
      [conversationId, f.afterSeq ?? f.beforeSeq ?? null, f.limit + 1],
    );
    const reads = await tx.query<{ org_id: string; seq: string; mine: boolean }>(
      `SELECT org_id, max(last_read_seq) AS seq, bool_or(user_id = $2) AS mine FROM conversation_reads
        WHERE conversation_id = $1 GROUP BY org_id`, [conversationId, userId]);
    const myRead = await tx.query<{ seq: string }>(
      `SELECT last_read_seq AS seq FROM conversation_reads WHERE conversation_id = $1 AND user_id = $2`, [conversationId, userId]);
    const hasMore = rows.length > f.limit;
    const kept = rows.slice(0, f.limit);
    if (f.afterSeq === undefined) kept.reverse();
    return {
      conversation: { id: c[0].id, kind: c[0].kind, subject: c[0].subject, lastSeq: Number(c[0].last_seq),
                      orgs: orgs.map((o) => ({ id: o.id, name: o.name ?? "Unavailable organization" })) },
      rows: kept,
      hasOlder: f.afterSeq === undefined ? hasMore : false,
      hasNewer: f.afterSeq !== undefined ? hasMore : false,
      readByOrg: Object.fromEntries(reads.map((r) => [r.org_id, Number(r.seq)])),
      myReadSeq: myRead.length ? Number(myRead[0].seq) : 0,
    };
  });
  const messages = await hydrate(driver, page.rows);
  const postAs = mySeats.filter((s) => POSTING_ROLES.has(s.role)).map((s) => s.orgId);
  return {
    conversation: page.conversation,
    messages,
    hasOlder: page.hasOlder,
    hasNewer: page.hasNewer,
    readByOrg: page.readByOrg,
    myReadSeq: page.myReadSeq,
    canPost: postAs.length > 0,
    postAs: page.conversation.orgs.filter((o) => postAs.includes(o.id)),
  };
}

type RawMessage = {
  id: string; conversation_id: string; seq: string; kind: "TEXT" | "SYSTEM"; body: string | null; deleted_at: Date | null;
  created_at: Date; sender_user_id: string; sender_org_id: string; org_name: string | null;
};
const MESSAGE_SELECT = `SELECT m.id, m.conversation_id, m.seq, m.kind, m.body, m.deleted_at, m.created_at,
                               m.sender_user_id, m.sender_org_id, o.display_name AS org_name
                          FROM messages m LEFT JOIN organizations o ON o.id = m.sender_org_id`;

/**
 * Adds sender names and attachments. Sender names come from the users table, which request roles cannot read;
 * only the senders of messages the caller already holds are looked up.
 */
async function hydrate(driver: Driver, rows: RawMessage[]): Promise<MessageDto[]> {
  if (!rows.length) return [];
  const extra = await runIn(driver, { kind: "system" }, async (tx) => {
    const names = await tx.query<{ id: string; display_name: string }>(
      `SELECT id, display_name FROM users WHERE id = ANY ($1::uuid[])`, [[...new Set(rows.map((r) => r.sender_user_id))]]);
    const files = await tx.query<{ id: string; message_id: string; file_name: string; content_type: string; byte_size: number }>(
      `SELECT id, message_id, file_name, content_type, byte_size FROM message_attachments
        WHERE message_id = ANY ($1::uuid[]) ORDER BY created_at`, [rows.filter((r) => !r.deleted_at).map((r) => r.id)]);
    return { names: new Map(names.map((n) => [n.id, n.display_name])), files };
  });
  return rows.map((r) => ({
    id: r.id,
    conversationId: r.conversation_id,
    seq: Number(r.seq),
    kind: r.kind,
    body: r.deleted_at ? null : r.body,
    deleted: !!r.deleted_at,
    createdAt: r.created_at.toISOString(),
    sender: { userId: r.sender_user_id, name: extra.names.get(r.sender_user_id) ?? "Former member", orgId: r.sender_org_id, orgName: r.org_name ?? "" },
    attachments: extra.files.filter((a) => a.message_id === r.id)
      .map((a) => ({ id: a.id, fileName: a.file_name, contentType: a.content_type, byteSize: a.byte_size })),
  }));
}

/** One message for real-time delivery. Only call after the recipients' access was checked (see realtime hub). */
export async function loadMessageForPush(driver: Driver, messageId: string): Promise<MessageDto | null> {
  const rows = await runIn(driver, { kind: "system" }, (tx) => tx.query<RawMessage>(`${MESSAGE_SELECT} WHERE m.id = $1`, [messageId]));
  return rows.length ? (await hydrate(driver, rows))[0] : null;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

const sendSchema = z
  .object({
    body: z.string().trim().max(MESSAGE_MAX_CHARS, `Keep it under ${MESSAGE_MAX_CHARS} characters`).default(""),
    clientMsgId: uuid.optional(),
    asOrgId: uuid.optional(),
    attachmentIds: z.array(uuid).max(MAX_ATTACHMENTS_PER_MESSAGE, `Attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files`).default([])
      .transform((ids) => [...new Set(ids)]),
  })
  .superRefine((v, ctx) => {
    if (!v.body && !v.attachmentIds.length) ctx.addIssue({ code: "custom", path: ["body"], message: "Write a message" });
  });

/** Appends a message (as the next sequence number) and marks it read for its sender. Retries with the same clientMsgId return the original. */
export async function sendMessage(driver: Driver, userId: string, conversationId: string, raw: unknown): Promise<MessageDto> {
  const input = parseOrThrow(sendSchema, raw);
  let id: string;
  try {
    id = await runIn(driver, { kind: "system" }, async (tx) => {
      if (input.clientMsgId) {
        const dup = await tx.query<{ id: string; conversation_id: string }>(
          `SELECT id, conversation_id FROM messages WHERE sender_user_id = $1 AND client_msg_id = $2`, [userId, input.clientMsgId]);
        if (dup.length) {
          if (dup[0].conversation_id !== conversationId) throw new AppError("CONFLICT", "That message id was already used.");
          return dup[0].id;
        }
      }
      const seat = await postingSeat(tx, userId, conversationId, input.asOrgId);
      const id = await appendMessage(tx, { conversationId, userId, orgId: seat.orgId, kind: "TEXT", body: input.body, clientMsgId: input.clientMsgId ?? null });
      if (input.attachmentIds.length) {
        // Same transaction as the insert, so the real-time push (sent on commit) already carries the files.
        const done = await tx.query(
          `UPDATE message_attachments SET message_id = $1
            WHERE id = ANY ($2::uuid[]) AND conversation_id = $3 AND uploaded_by = $4 AND message_id IS NULL
              AND created_at > now() - make_interval(hours => $5)
          RETURNING id`, [id, input.attachmentIds, conversationId, userId, PENDING_ATTACHMENT_TTL_HOURS]);
        if (done.length !== input.attachmentIds.length) {
          throw new AppError("VALIDATION", "An attached file is no longer available. Remove it and attach it again.", { attachmentIds: ["Expired"] });
        }
      }
      return id;
    });
  } catch (err) {
    throw fromDbError(err);
  }
  const m = await loadMessageForPush(driver, id);
  if (!m) throw notFound();
  return m;
}

/**
 * Appends a message inside the caller's transaction. Used by sendMessage and by other modules for SYSTEM messages
 * (the Trading Post's "proposal accepted"). The caller has already checked permission.
 */
export async function appendMessage(
  tx: Tx,
  m: { conversationId: string; userId: string; orgId: string; kind: "TEXT" | "SYSTEM"; body: string; clientMsgId?: string | null },
): Promise<string> {
  const c = await tx.query<{ last_seq: string }>(
    `UPDATE conversations SET last_seq = last_seq + 1, last_message_at = now() WHERE id = $1 RETURNING last_seq`, [m.conversationId]);
  if (!c.length) throw notFound();
  const seq = c[0].last_seq;
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO messages (conversation_id, seq, sender_user_id, sender_org_id, kind, body, client_msg_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [m.conversationId, seq, m.userId, m.orgId, m.kind, m.body, m.clientMsgId ?? null],
  );
  await upsertRead(tx, m.conversationId, m.userId, m.orgId, Number(seq));
  return ins[0].id;
}

async function upsertRead(tx: Tx, conversationId: string, userId: string, orgId: string, seq: number): Promise<number> {
  const r = await tx.query<{ last_read_seq: string }>(
    `INSERT INTO conversation_reads (conversation_id, user_id, org_id, last_read_seq) VALUES ($1, $2, $3, $4)
     ON CONFLICT (conversation_id, user_id)
     DO UPDATE SET last_read_seq = GREATEST(conversation_reads.last_read_seq, EXCLUDED.last_read_seq), updated_at = now()
     RETURNING last_read_seq`,
    [conversationId, userId, orgId, seq],
  );
  return Number(r[0].last_read_seq);
}

/** Moves the viewer's read position forward (never back) up to seq, capped at the newest message. Any member, any role. */
export async function markRead(driver: Driver, userId: string, conversationId: string, rawSeq: unknown): Promise<{ lastReadSeq: number }> {
  const seq = parseOrThrow(z.coerce.number().int().min(0), rawSeq);
  return runIn(driver, { kind: "system" }, async (tx) => {
    const [seat] = await requireSeat(tx, userId, conversationId);
    const c = await tx.query<{ last_seq: string }>(`SELECT last_seq FROM conversations WHERE id = $1`, [conversationId]);
    return { lastReadSeq: await upsertRead(tx, conversationId, userId, seat.orgId, Math.min(seq, Number(c[0].last_seq))) };
  });
}

/** The sender clears their own message's text and removes its files. The slot stays, shown as "Message deleted". */
export async function deleteMessage(driver: Driver, userId: string, messageId: unknown, store?: ObjectStore): Promise<void> {
  const id = parseOrThrow(uuid, messageId);
  let keys: string[] = [];
  try {
    await runIn(driver, { kind: "system" }, async (tx) => {
      const m = await tx.query<{ conversation_id: string; sender_org_id: string }>(
        `SELECT conversation_id, sender_org_id FROM messages
          WHERE id = $1 AND sender_user_id = $2 AND kind = 'TEXT' AND deleted_at IS NULL FOR UPDATE`, [id, userId]);
      if (!m.length) throw new AppError("NOT_FOUND", "Message not found.");
      await requireSeat(tx, userId, m[0].conversation_id);
      await tx.query(`UPDATE messages SET body = NULL, deleted_at = now() WHERE id = $1`, [id]);
      const files = await tx.query<{ storage_key: string }>(`DELETE FROM message_attachments WHERE message_id = $1 RETURNING storage_key`, [id]);
      await writeAudit(tx, { actorUserId: userId, actorOrgId: m[0].sender_org_id, action: "MESSAGE_DELETED", subjectType: "message", subjectId: id,
        details: files.length ? { attachmentsRemoved: files.length } : undefined });
      keys = files.map((f) => f.storage_key);
    });
  } catch (err) {
    throw fromDbError(err);
  }
  // Bytes go after the commit; a failure here leaves an unreferenced object, never a dangling row.
  if (store) for (const k of keys) await store.delete(k).catch(() => undefined);
}

const directSchema = z.object({
  toOrgId: uuid,
  fromOrgId: uuid.optional(),
  body: z.string().trim().min(1).max(MESSAGE_MAX_CHARS).optional(),
});

/**
 * Opens (or returns) the one direct conversation between the viewer's vendor organization and another vendor.
 * Safe under simultaneous clicks: the pair is unique in the database.
 */
export async function startDirectConversation(
  driver: Driver, userId: string, raw: unknown,
): Promise<{ conversationId: string; created: boolean }> {
  const input = parseOrThrow(directSchema, raw);
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      const mine = await tx.query<{ org_id: string }>(
        `SELECT m.org_id FROM organization_memberships m JOIN users u ON u.id = m.user_id
          WHERE m.user_id = $1 AND m.status = 'ACTIVE' AND u.status = 'ACTIVE' AND m.role IN ('ORG_ADMIN','EDITOR')
            AND ics.org_is_active(m.org_id) AND ics.org_account_class(m.org_id) = 'VENDOR'
          ORDER BY m.created_at`, [userId]);
      if (!mine.length) throw new AppError("FORBIDDEN", "Direct messages are for verified vendor accounts.");
      let from = mine[0].org_id;
      if (input.fromOrgId) {
        if (!mine.some((m) => m.org_id === input.fromOrgId)) throw new AppError("FORBIDDEN", "You cannot write for that organization.");
        from = input.fromOrgId;
      } else if (mine.length > 1) {
        throw new AppError("VALIDATION", "Choose which organization you are writing for.", { fromOrgId: ["Required"] });
      }
      const ok = await tx.query<{ ok: boolean }>(`SELECT ics.can_open_direct($1, $2) AS ok`, [from, input.toOrgId]);
      if (!ok[0].ok) throw new AppError("NOT_FOUND", "That organization can't receive direct messages.");
      const [a, b] = from < input.toOrgId ? [from, input.toOrgId] : [input.toOrgId, from];
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO conversations (kind, direct_org_a, direct_org_b, created_by) VALUES ('DIRECT', $1, $2, $3)
         ON CONFLICT (direct_org_a, direct_org_b) WHERE kind = 'DIRECT' DO NOTHING RETURNING id`, [a, b, userId]);
      let conversationId: string;
      const created = ins.length > 0;
      if (created) {
        conversationId = ins[0].id;
        await tx.query(`INSERT INTO conversation_participants (conversation_id, org_id) VALUES ($1, $2), ($1, $3)`, [conversationId, a, b]);
        await writeAudit(tx, { actorUserId: userId, actorOrgId: from, action: "CONVERSATION_STARTED", subjectType: "conversation",
                               subjectId: conversationId, details: { kind: "DIRECT", withOrgId: input.toOrgId } });
      } else {
        const ex = await tx.query<{ id: string }>(
          `SELECT id FROM conversations WHERE kind = 'DIRECT' AND direct_org_a = $1 AND direct_org_b = $2`, [a, b]);
        conversationId = ex[0].id;
      }
      if (input.body) await appendMessage(tx, { conversationId, userId, orgId: from, kind: "TEXT", body: input.body });
      return { conversationId, created };
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

/**
 * Opens a conversation for a Trading Post trade inside the caller's transaction. The caller has checked permission.
 */
export async function createTradeConversation(tx: Tx, c: { subject: string; orgIds: [string, string]; createdBy: string }): Promise<string> {
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO conversations (kind, subject, created_by) VALUES ('TRADE', $1, $2) RETURNING id`, [c.subject.slice(0, 200), c.createdBy]);
  await tx.query(`INSERT INTO conversation_participants (conversation_id, org_id) VALUES ($1, $2), ($1, $3)`, [ins[0].id, c.orgIds[0], c.orgIds[1]]);
  return ins[0].id;
}

/** Vendors the viewer can start a direct conversation with. */
export async function searchDirectRecipients(driver: Driver, userId: string, rawQ: unknown): Promise<OrgRef[]> {
  const q = parseOrThrow(z.string().trim().max(100).default(""), rawQ ?? "");
  return runIn(driver, { kind: "system" }, async (tx) => {
    const mine = await tx.query<{ org_id: string }>(
      `SELECT m.org_id FROM organization_memberships m
        WHERE m.user_id = $1 AND m.status = 'ACTIVE' AND m.role IN ('ORG_ADMIN','EDITOR')
          AND ics.org_is_active(m.org_id) AND ics.org_account_class(m.org_id) = 'VENDOR'`, [userId]);
    if (!mine.length) throw new AppError("FORBIDDEN", "Direct messages are for verified vendor accounts.");
    return tx.query<OrgRef>(
      `SELECT o.id, o.display_name AS name FROM organizations o
        WHERE o.org_type::text = 'VENDOR' AND o.status = 'APPROVED' AND NOT o.publication_suspended
          AND NOT (o.id = ANY ($1::uuid[])) AND ($2 = '' OR o.display_name ILIKE '%' || $2 || '%')
        ORDER BY o.display_name LIMIT 20`,
      [mine.map((m) => m.org_id), escapeLike(q)],
    );
  });
}

// ---------------------------------------------------------------------------
// Ephemeral signals: typing and presence
// ---------------------------------------------------------------------------

export const REALTIME_CHANNEL = "ics_realtime";

/** Broadcasts "is typing" to the other participants. Nothing is stored. */
export async function sendTyping(driver: Driver, userId: string, conversationId: string, displayName: string): Promise<void> {
  await runIn(driver, { kind: "system" }, async (tx) => {
    const seat = await postingSeat(tx, userId, conversationId).catch((e) => {
      if (e instanceof AppError && e.code === "VALIDATION") return null; // several seats: typing is still shown, attributed to the person
      throw e;
    });
    await tx.query(
      `SELECT pg_notify($1, json_build_object('t', 'typing', 'c', $2::uuid, 'u', $3::uuid, 'name', $4::text, 'org', $5::uuid,
                                              'o', ics.conversation_org_ids($2::uuid))::text)`,
      [REALTIME_CHANNEL, conversationId, userId, displayName.slice(0, 120), seat?.orgId ?? null],
    );
  });
}

/** Records a live connection's heartbeat. */
export async function touchPresence(driver: Driver, userId: string): Promise<void> {
  await runIn(driver, { kind: "system" }, (tx) =>
    tx.query(`INSERT INTO user_presence (user_id, last_seen_at) VALUES ($1, now())
              ON CONFLICT (user_id) DO UPDATE SET last_seen_at = now()`, [userId]));
}

/**
 * Marks the user offline when their last connection on this instance closes. A connection they still hold on another
 * instance puts them back online at its next heartbeat (within 25 seconds).
 */
export async function clearPresence(driver: Driver, userId: string): Promise<void> {
  await runIn(driver, { kind: "system" }, (tx) =>
    tx.query(`UPDATE user_presence SET last_seen_at = now() - interval '1 hour' WHERE user_id = $1`, [userId]));
}

/**
 * Tells other instances and browsers that someone in these organizations connected or disconnected, so open
 * conversations can refresh their presence dots.
 */
export async function announcePresence(driver: Driver, userId: string): Promise<void> {
  // 'src': the user's organizations (whose dot changes). 'o': organizations that share a conversation with them (who
  // should hear about it). Capped to keep the NOTIFY payload under its 8000-byte limit; beyond that, browsers rely on
  // their periodic presence refresh.
  await runIn(driver, { kind: "system" }, (tx) =>
    tx.query(
      `WITH mine AS (SELECT m.org_id FROM organization_memberships m
                      WHERE m.user_id = $2 AND m.status = 'ACTIVE' AND ics.org_is_active(m.org_id)),
            peers AS (SELECT DISTINCT p2.org_id FROM conversation_participants p1
                        JOIN conversation_participants p2 ON p2.conversation_id = p1.conversation_id
                       WHERE p1.org_id IN (SELECT org_id FROM mine) AND p2.org_id NOT IN (SELECT org_id FROM mine)
                       LIMIT 150)
       SELECT pg_notify($1, json_build_object('t', 'presence', 'u', $2::uuid,
                'src', (SELECT coalesce(array_agg(org_id), '{}') FROM mine),
                'o', (SELECT coalesce(array_agg(org_id), '{}') FROM peers))::text)`,
      [REALTIME_CHANNEL, userId],
    ));
}

/**
 * Presence by organization: an organization is online while any of its active members has a live connection.
 * Shown per organization, not per person, because conversations are between organizations.
 */
export async function conversationPresence(
  driver: Driver, userId: string, conversationId: string,
): Promise<{ orgId: string; online: boolean; lastSeenAt: string | null }[]> {
  return runIn(driver, { kind: "system" }, async (tx) => {
    await requireSeat(tx, userId, conversationId);
    const rows = await tx.query<{ org_id: string; last_seen: Date | null }>(
      `SELECT p.org_id, max(up.last_seen_at) AS last_seen
         FROM conversation_participants p
         LEFT JOIN organization_memberships m ON m.org_id = p.org_id AND m.status = 'ACTIVE' AND m.user_id <> $2
         LEFT JOIN users u ON u.id = m.user_id AND u.status = 'ACTIVE'
         LEFT JOIN user_presence up ON up.user_id = u.id
        WHERE p.conversation_id = $1
        GROUP BY p.org_id`,
      [conversationId, userId],
    );
    const cutoff = Date.now() - PRESENCE_WINDOW_SECONDS * 1000;
    return rows.map((r) => ({ orgId: r.org_id, online: !!r.last_seen && r.last_seen.getTime() >= cutoff, lastSeenAt: r.last_seen?.toISOString() ?? null }));
  });
}

/**
 * Of the given users, those who may receive events for a conversation among these organizations right now:
 * active users with an active membership in one of them, while that organization is active. The real-time hub
 * calls this for every event, so a removed member stops receiving immediately.
 */
export async function eligibleRecipients(driver: Driver, orgIds: string[], userIds: string[]): Promise<Set<string>> {
  if (!orgIds.length || !userIds.length) return new Set();
  const rows = await runIn(driver, { kind: "system" }, (tx) =>
    tx.query<{ user_id: string }>(
      `SELECT DISTINCT m.user_id FROM organization_memberships m JOIN users u ON u.id = m.user_id
        WHERE m.org_id = ANY ($1::uuid[]) AND m.user_id = ANY ($2::uuid[]) AND m.status = 'ACTIVE' AND u.status = 'ACTIVE'
          AND ics.org_is_active(m.org_id)`,
      [orgIds, userIds],
    ));
  return new Set(rows.map((r) => r.user_id));
}

/** Whether to show messaging to this person: they actively belong to an active nonprofit or vendor organization. */
export async function canUseMessaging(driver: Driver, userId: string): Promise<boolean> {
  const r = await runIn(driver, { kind: "viewer", userId }, (tx) =>
    tx.query<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM unnest(ics.viewer_approved_org_ids()) AS v(org_id)
                       WHERE ics.org_is_active(v.org_id) AND ics.org_account_class(v.org_id) IS NOT NULL) AS ok`));
  return r[0].ok;
}

// ---------------------------------------------------------------------------
// Attachments (migration 0023): PDF, JPEG, PNG or WebP. Images are re-encoded to WebP (metadata removed), PDFs
// with active content are refused, and everything is malware-scanned, as for assistance documents.
// ---------------------------------------------------------------------------

export type AttachmentDto = MessageDto["attachments"][number];

/** Uploads a file into a conversation, held for the uploader until they send a message with it. */
export async function uploadMessageAttachment(
  driver: Driver, store: ObjectStore, scanner: Scanner, userId: string, conversationId: string, file: { bytes: Buffer; name: string },
): Promise<AttachmentDto> {
  // Authorize and check limits before the expensive work; clear this person's expired uploads first.
  const stale = await runIn(driver, { kind: "system" }, async (tx) => {
    await postingSeat(tx, userId, conversationId).catch((e) => {
      if (e instanceof AppError && e.code === "VALIDATION") return null; // several seats: chosen when sending
      throw e;
    });
    const old = await tx.query<{ storage_key: string }>(
      `DELETE FROM message_attachments WHERE uploaded_by = $1 AND message_id IS NULL
          AND created_at <= now() - make_interval(hours => $2) RETURNING storage_key`, [userId, PENDING_ATTACHMENT_TTL_HOURS]);
    const n = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM message_attachments WHERE uploaded_by = $1 AND message_id IS NULL`, [userId]);
    if (n[0].n >= MAX_PENDING_ATTACHMENTS) {
      throw new AppError("CONFLICT", "You have too many files waiting to be sent. Send or remove some first.");
    }
    return old.map((o) => o.storage_key);
  });
  for (const k of stale) await store.delete(k).catch(() => undefined);

  const doc = await prepareDocument(file.bytes, file.name);
  const scan = await scanDocument(scanner, doc.bytes);
  if (scan.status === "INFECTED") {
    await runIn(driver, { kind: "system" }, (tx) =>
      writeAudit(tx, { actorUserId: userId, action: "MESSAGE_ATTACHMENT_REJECTED_INFECTED", subjectType: "conversation", subjectId: conversationId, details: { sha256: doc.sha256 } }));
    throw new AppError("VALIDATION", "That file was blocked by our security scan and was not saved.", { file: ["Blocked"] });
  }
  if (scan.status === "FAILED") throw new AppError("VALIDATION", "We could not safely check that file right now. Please try again later.", { file: ["Could not be scanned"] });

  const key = `message-files/${randomUUID()}.${doc.ext}`;
  await store.put(key, doc.bytes, doc.contentType);
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      const r = await tx.query<{ id: string }>(
        `INSERT INTO message_attachments (conversation_id, uploaded_by, storage_key, content_type, byte_size, file_name, sha256, scan_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [conversationId, userId, key, doc.contentType, doc.bytes.length, doc.displayName, doc.sha256, scan.status]);
      return { id: r[0].id, fileName: doc.displayName, contentType: doc.contentType, byteSize: doc.bytes.length };
    });
  } catch (err) {
    await store.delete(key).catch(() => undefined);
    throw fromDbError(err);
  }
}

/** Removes one of the uploader's own unsent files. */
export async function removePendingAttachment(driver: Driver, store: ObjectStore, userId: string, attachmentId: unknown): Promise<void> {
  const id = parseOrThrow(uuid, attachmentId);
  const r = await runIn(driver, { kind: "system" }, (tx) =>
    tx.query<{ storage_key: string }>(
      `DELETE FROM message_attachments WHERE id = $1 AND uploaded_by = $2 AND message_id IS NULL RETURNING storage_key`, [id, userId]));
  if (!r.length) throw new AppError("NOT_FOUND", "File not found.");
  await store.delete(r[0].storage_key).catch(() => undefined);
}

/** An attachment's bytes location, only for someone who can read its conversation now (row-level security decides). */
export async function findMessageAttachment(
  driver: Driver, userId: string, attachmentId: string,
): Promise<{ id: string; storageKey: string; contentType: string; fileName: string } | null> {
  if (!uuid.safeParse(attachmentId).success) return null;
  const r = await runIn(driver, { kind: "viewer", userId }, (tx) =>
    tx.query<{ id: string; storage_key: string; content_type: string; file_name: string }>(
      `SELECT a.id, a.storage_key, a.content_type, a.file_name FROM message_attachments a
         JOIN messages m ON m.id = a.message_id
        WHERE a.id = $1 AND m.deleted_at IS NULL AND a.scan_status IN ('CLEAN','NOT_SCANNED')`, [attachmentId]));
  return r.length ? { id: r[0].id, storageKey: r[0].storage_key, contentType: r[0].content_type, fileName: r[0].file_name } : null;
}

/** Deletes everyone's unsent uploads past their time limit. For a periodic job; uploads also clear the uploader's own. */
export async function purgeStaleAttachments(driver: Driver, store: ObjectStore, limit = 500): Promise<number> {
  const r = await runIn(driver, { kind: "system" }, (tx) =>
    tx.query<{ storage_key: string }>(
      `DELETE FROM message_attachments WHERE id IN (
         SELECT id FROM message_attachments WHERE message_id IS NULL AND created_at <= now() - make_interval(hours => $1) LIMIT $2)
       RETURNING storage_key`, [PENDING_ATTACHMENT_TTL_HOURS, limit]));
  for (const x of r) await store.delete(x.storage_key).catch(() => undefined);
  return r.length;
}
