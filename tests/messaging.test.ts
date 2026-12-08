import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import type { Scanner } from "@/server/scanner";
import { LocalObjectStore } from "@/server/storage";
import type { Driver, Tx } from "@/server/db";
import { runIn } from "@/server/db/context";
import {
  conversationPresence, deleteMessage, eligibleRecipients, findMessageAttachment, listConversations, listMessages, loadMessageForPush,
  markRead, MAX_ATTACHMENTS_PER_MESSAGE, purgeStaleAttachments, removePendingAttachment, searchDirectRecipients, sendMessage,
  startDirectConversation, touchPresence, unreadSummary, uploadMessageAttachment,
} from "@/server/modules/messaging";
import { freshDb } from "./helpers/db";
import { grantRole, makeOrg, makeUser } from "./helpers/fixtures";

/** Messaging between organizations (migration 0021). */

let db: Driver;
let vA: string, vB: string, vC: string, vSusp: string, np: string;
let aEd: string, aView: string, bEd: string, bEd2: string, cEd: string, npEd: string, admin: string, susEd: string, outsider: string;
const sys = <T>(fn: (tx: Tx) => Promise<T>) => runIn(db, { kind: "system" }, fn);
const code = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e as { code?: string }).code ?? "ERR");

beforeAll(async () => {
  db = await freshDb();
  [aEd, aView, bEd, bEd2, cEd, npEd, admin, susEd, outsider] = await Promise.all(
    ["a-ed", "a-view", "b-ed", "b-ed2", "c-ed", "np-ed", "admin", "sus-ed", "outsider"].map((n) => makeUser(db, `${n}@example.test`)));
  await grantRole(db, admin, "PLATFORM_ADMIN");
  vA = await makeOrg(db, { name: "Vendor A", orgType: "VENDOR", members: [{ userId: aEd, role: "EDITOR" }, { userId: aView, role: "VIEWER" }] });
  vB = await makeOrg(db, { name: "Vendor B", orgType: "VENDOR", members: [{ userId: bEd, role: "ORG_ADMIN" }, { userId: bEd2, role: "EDITOR" }] });
  vC = await makeOrg(db, { name: "Vendor C", orgType: "VENDOR", members: [{ userId: cEd, role: "EDITOR" }] });
  vSusp = await makeOrg(db, { name: "Suspended Vendor", orgType: "VENDOR", suspended: true, members: [{ userId: susEd, role: "EDITOR" }] });
  np = await makeOrg(db, { name: "Nonprofit", members: [{ userId: npEd, role: "EDITOR" }] });
});
afterAll(async () => db?.close());

describe("direct conversations", () => {
  it("only two active vendors can open one, and the pair is unique", async () => {
    const first = await startDirectConversation(db, aEd, { toOrgId: vB, body: "Hello from A" });
    expect(first.created).toBe(true);
    const again = await startDirectConversation(db, bEd, { toOrgId: vA });
    expect(again).toEqual({ conversationId: first.conversationId, created: false });

    expect(await code(startDirectConversation(db, npEd, { toOrgId: vA }))).toBe("FORBIDDEN"); // nonprofit is not a vendor
    expect(await code(startDirectConversation(db, aEd, { toOrgId: np }))).toBe("NOT_FOUND"); // target not a vendor
    expect(await code(startDirectConversation(db, aEd, { toOrgId: vSusp }))).toBe("NOT_FOUND"); // suspended
    expect(await code(startDirectConversation(db, aEd, { toOrgId: vA }))).toBe("NOT_FOUND"); // itself
    expect(await code(startDirectConversation(db, aView, { toOrgId: vC }))).toBe("FORBIDDEN"); // viewers can't start
    expect(await code(startDirectConversation(db, susEd, { toOrgId: vA }))).toBe("FORBIDDEN"); // suspended sender
  });

  it("simultaneous starts create one conversation", async () => {
    const r = await Promise.all([startDirectConversation(db, aEd, { toOrgId: vC }), startDirectConversation(db, cEd, { toOrgId: vA })]);
    expect(r[0].conversationId).toBe(r[1].conversationId);
    const n = await sys((tx) => tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM conversations WHERE kind = 'DIRECT' AND $1 IN (direct_org_a, direct_org_b) AND $2 IN (direct_org_a, direct_org_b)`, [vA, vC]));
    expect(n[0].n).toBe(1);
  });

  it("recipient search lists other active vendors only, and only for vendors", async () => {
    const names = (await searchDirectRecipients(db, aEd, "")).map((o) => o.id);
    expect(names).toEqual(expect.arrayContaining([vB, vC]));
    expect(names).not.toContain(vA);
    expect(names).not.toContain(vSusp);
    expect(names).not.toContain(np);
    expect(await code(searchDirectRecipients(db, npEd, ""))).toBe("FORBIDDEN");
  });
});

describe("sending and reading", () => {
  let conv: string;
  beforeAll(async () => {
    conv = (await startDirectConversation(db, aEd, { toOrgId: vB })).conversationId;
  });

  it("messages get consecutive sequence numbers and retries do not duplicate", async () => {
    const clientMsgId = randomUUID();
    const m1 = await sendMessage(db, bEd, conv, { body: "Do you have pallets?", clientMsgId });
    const retry = await sendMessage(db, bEd, conv, { body: "Do you have pallets?", clientMsgId });
    expect(retry.id).toBe(m1.id);
    const m2 = await sendMessage(db, aEd, conv, { body: "Yes, 40 of them." });
    expect(m2.seq).toBe(m1.seq + 1);
    expect(m1.sender).toMatchObject({ orgId: vB, userId: bEd, name: "[TEST] b-ed@example.test" });
  });

  it("concurrent sends never collide", async () => {
    const before = (await listMessages(db, aEd, conv)).conversation.lastSeq;
    const sent = await Promise.all(Array.from({ length: 8 }, (_, i) => sendMessage(db, i % 2 ? aEd : bEd, conv, { body: `burst ${i}` })));
    expect(sent.map((m) => m.seq).sort((x, y) => x - y)).toEqual(Array.from({ length: 8 }, (_, i) => before + i + 1));
  });

  it("viewers read but cannot send; outsiders and other organizations see nothing", async () => {
    const page = await listMessages(db, aView, conv);
    expect(page.messages.length).toBeGreaterThan(0);
    expect(page.canPost).toBe(false);
    expect(await code(sendMessage(db, aView, conv, { body: "hi" }))).toBe("FORBIDDEN");
    for (const u of [cEd, npEd, outsider, admin]) {
      expect(await code(listMessages(db, u, conv))).toBe("NOT_FOUND");
      expect(await code(sendMessage(db, u, conv, { body: "hi" }))).toBe("NOT_FOUND");
    }
    // Row-level security, directly: another vendor's member reads no rows.
    const rows = await runIn(db, { kind: "viewer", userId: cEd }, (tx) =>
      tx.query(`SELECT 1 FROM messages WHERE conversation_id = $1`, [conv]));
    expect(rows).toEqual([]);
  });

  it("unread counts exclude the reader's own messages and clear on read; receipts show per organization", async () => {
    const before = await unreadSummary(db, aEd);
    const m = await sendMessage(db, bEd, conv, { body: "Can you deliver Tuesday?" });
    const after = await unreadSummary(db, aEd);
    expect(after.byConversation[conv]).toBe((before.byConversation[conv] ?? 0) + 1);
    expect((await unreadSummary(db, bEd)).byConversation[conv]).toBeUndefined(); // sender read it by sending

    // Colleague in the same org has their own read position.
    expect((await unreadSummary(db, bEd2)).byConversation[conv]).toBeGreaterThan(0);

    await markRead(db, aEd, conv, m.seq);
    expect((await unreadSummary(db, aEd)).byConversation[conv]).toBeUndefined();
    const page = await listMessages(db, bEd, conv);
    expect(page.readByOrg[vA]).toBe(m.seq);

    // Read positions never move backward and are capped at the newest message.
    expect((await markRead(db, aEd, conv, 1)).lastReadSeq).toBe(m.seq);
    expect((await markRead(db, aEd, conv, 999_999)).lastReadSeq).toBe(page.conversation.lastSeq);
  });

  it("the inbox lists conversations with the other side, last message and unread; search matches names and text", async () => {
    const inbox = await listConversations(db, aEd);
    const row = inbox.rows.find((r) => r.id === conv)!;
    expect(row.otherOrgs.map((o) => o.id)).toEqual([vB]);
    expect(row.myOrgIds).toEqual([vA]);
    expect(row.canPost).toBe(true);
    expect(row.lastMessage?.body).toBeTruthy();
    expect((await listConversations(db, aEd, { q: "Vendor B" })).rows.map((r) => r.id)).toContain(conv);
    expect((await listConversations(db, aEd, { q: "pallets" })).rows.map((r) => r.id)).toContain(conv);
    expect((await listConversations(db, aEd, { q: "no-such-thing-xyz" })).rows).toEqual([]);
    expect((await listConversations(db, npEd)).rows).toEqual([]);
  });

  it("paging: newest page first, then older; afterSeq returns what arrived since", async () => {
    const latest = await listMessages(db, aEd, conv, { limit: 3 });
    expect(latest.messages).toHaveLength(3);
    expect(latest.hasOlder).toBe(true);
    const seqs = latest.messages.map((m) => m.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const older = await listMessages(db, aEd, conv, { beforeSeq: seqs[0], limit: 3 });
    expect(Math.max(...older.messages.map((m) => m.seq))).toBe(seqs[0] - 1);
    const m = await sendMessage(db, bEd, conv, { body: "new one" });
    const since = await listMessages(db, aEd, conv, { afterSeq: seqs[2] });
    expect(since.messages.map((x) => x.id)).toEqual([m.id]);
  });

  it("senders delete their own text only; messages cannot be edited", async () => {
    const m = await sendMessage(db, aEd, conv, { body: "oops, wrong thread" });
    expect(await code(deleteMessage(db, bEd, m.id))).toBe("NOT_FOUND");
    await deleteMessage(db, aEd, m.id);
    const page = await listMessages(db, bEd, conv);
    expect(page.messages.find((x) => x.id === m.id)).toMatchObject({ deleted: true, body: null });
    expect(await code(deleteMessage(db, aEd, m.id))).toBe("NOT_FOUND");
    const other = page.messages.find((x) => !x.deleted)!;
    expect(await code(sys((tx) => tx.query(`UPDATE messages SET body = 'edited' WHERE id = $1`, [other.id])))).toBe("42501");
  });

  it("removing a member or suspending the organization cuts access immediately", async () => {
    const extra = await makeUser(db, "b-temp@example.test");
    await sys((tx) => tx.query(`INSERT INTO organization_memberships (org_id, user_id, role) VALUES ($1, $2, 'EDITOR')`, [vB, extra]));
    expect((await listMessages(db, extra, conv)).messages.length).toBeGreaterThan(0);
    expect(await eligibleRecipients(db, [vA, vB], [extra])).toEqual(new Set([extra]));
    await sys((tx) => tx.query(`UPDATE organization_memberships SET status = 'REVOKED' WHERE user_id = $1`, [extra]));
    expect(await code(listMessages(db, extra, conv))).toBe("NOT_FOUND");
    expect(await eligibleRecipients(db, [vA, vB], [extra])).toEqual(new Set());

    await sys((tx) => tx.query(`UPDATE organizations SET publication_suspended = true WHERE id = $1`, [vB]));
    try {
      expect(await code(listMessages(db, bEd, conv))).toBe("NOT_FOUND");
      expect((await listMessages(db, aEd, conv)).conversation.orgs.map((o) => o.id)).toContain(vB);
    } finally {
      await sys((tx) => tx.query(`UPDATE organizations SET publication_suspended = false WHERE id = $1`, [vB]));
    }
  });

  it("presence is per organization and only for participants", async () => {
    await touchPresence(db, bEd2);
    const p = await conversationPresence(db, aEd, conv);
    expect(p.find((x) => x.orgId === vB)?.online).toBe(true);
    expect(await code(conversationPresence(db, cEd, conv))).toBe("NOT_FOUND");
  });

  it("someone in both organizations must say which one they write for", async () => {
    const both = await makeUser(db, "both@example.test");
    await sys((tx) => tx.query(
      `INSERT INTO organization_memberships (org_id, user_id, role) VALUES ($1, $3, 'EDITOR'), ($2, $3, 'EDITOR')`, [vA, vB, both]));
    expect(await code(sendMessage(db, both, conv, { body: "hi" }))).toBe("VALIDATION");
    const m = await sendMessage(db, both, conv, { body: "hi", asOrgId: vA });
    expect(m.sender.orgId).toBe(vA);
    expect(await code(sendMessage(db, both, conv, { body: "hi", asOrgId: vC }))).toBe("FORBIDDEN");
  });
});

describe("attachments", () => {
  const scanner: Scanner = { name: "fake", effective: true, scan: async (b) => (b.includes(Buffer.from("EICAR")) ? { status: "INFECTED", detail: "Eicar-Test" } : { status: "CLEAN" }) };
  const pdf = (extra = "") => Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n${extra}\n%%EOF`);
  const png = () => sharp({ create: { width: 40, height: 30, channels: 3, background: "#336699" } }).png().toBuffer();
  let store: LocalObjectStore;
  let conv: string;
  beforeAll(async () => {
    store = new LocalObjectStore(mkdtempSync(path.join(tmpdir(), "ics-msgfiles-")));
    conv = (await startDirectConversation(db, bEd, { toOrgId: vC })).conversationId;
  });

  it("uploads stay private until sent, then reach every reader of the conversation", async () => {
    const img = await uploadMessageAttachment(db, store, scanner, bEd, conv, { bytes: await png(), name: "../../photo of pallet.png" });
    expect(img).toMatchObject({ contentType: "image/webp", fileName: "photo of pallet.webp" });
    const doc = await uploadMessageAttachment(db, store, scanner, bEd, conv, { bytes: pdf(), name: "quote.pdf" });
    expect(await findMessageAttachment(db, bEd, img.id)).toBeNull(); // pending: nobody, not even the uploader, can fetch it
    expect(await findMessageAttachment(db, cEd, img.id)).toBeNull();

    // Someone else can't send another person's upload, and it can't move to another conversation.
    expect(await code(sendMessage(db, bEd2, conv, { attachmentIds: [img.id] }))).toBe("VALIDATION");
    const other = (await startDirectConversation(db, bEd, { toOrgId: vA })).conversationId;
    expect(await code(sendMessage(db, bEd, other, { attachmentIds: [img.id] }))).toBe("VALIDATION");

    const m = await sendMessage(db, bEd, conv, { body: "", attachmentIds: [img.id, doc.id] }); // attachment-only message
    expect(m.body).toBe("");
    expect(m.attachments.map((a) => a.id).sort()).toEqual([img.id, doc.id].sort());
    expect((await loadMessageForPush(db, m.id))!.attachments).toHaveLength(2);
    expect(await findMessageAttachment(db, cEd, img.id)).toMatchObject({ contentType: "image/webp" });
    expect(await findMessageAttachment(db, aEd, img.id)).toBeNull(); // not in this conversation
    expect(await findMessageAttachment(db, outsider, doc.id)).toBeNull();
    // Already attached: can't be attached again or removed as "pending".
    expect(await code(sendMessage(db, bEd, conv, { body: "again", attachmentIds: [img.id] }))).toBe("VALIDATION");
    expect(await code(removePendingAttachment(db, store, bEd, img.id))).toBe("NOT_FOUND");
    // The database refuses to move or rewrite an attached file even for trusted code.
    expect(await code(sys((tx) => tx.query(`UPDATE message_attachments SET file_name = 'x.pdf' WHERE id = $1`, [doc.id])))).toBe("42501");
  });

  it("refuses unsafe or unsupported files, infected files and empty messages", async () => {
    expect(await code(uploadMessageAttachment(db, store, scanner, bEd, conv, { bytes: Buffer.from("hello"), name: "a.txt" }))).toBe("VALIDATION");
    expect(await code(uploadMessageAttachment(db, store, scanner, bEd, conv, { bytes: pdf("/JavaScript (app.alert(1))"), name: "x.pdf" }))).toBe("VALIDATION");
    expect(await code(uploadMessageAttachment(db, store, scanner, bEd, conv, { bytes: pdf("EICAR"), name: "v.pdf" }))).toBe("VALIDATION");
    expect(await code(uploadMessageAttachment(db, store, scanner, aView, conv, { bytes: pdf(), name: "a.pdf" }))).toBe("NOT_FOUND");
    expect(await code(uploadMessageAttachment(db, store, scanner, outsider, conv, { bytes: pdf(), name: "a.pdf" }))).toBe("NOT_FOUND");
    expect(await code(sendMessage(db, bEd, conv, { body: "  " }))).toBe("VALIDATION");
    const ids = [];
    for (let i = 0; i <= MAX_ATTACHMENTS_PER_MESSAGE; i++) ids.push((await uploadMessageAttachment(db, store, scanner, cEd, conv, { bytes: pdf(String(i)), name: `${i}.pdf` })).id);
    expect(await code(sendMessage(db, cEd, conv, { body: "too many", attachmentIds: ids }))).toBe("VALIDATION");
    for (const id of ids) await removePendingAttachment(db, store, cEd, id);
  });

  it("deleting a message removes its files; stale uploads are purged", async () => {
    const f = await uploadMessageAttachment(db, store, scanner, cEd, conv, { bytes: pdf("del"), name: "del.pdf" });
    const key = (await sys((tx) => tx.query<{ storage_key: string }>(`SELECT storage_key FROM message_attachments WHERE id = $1`, [f.id])))[0].storage_key;
    const m = await sendMessage(db, cEd, conv, { body: "with file", attachmentIds: [f.id] });
    await deleteMessage(db, cEd, m.id, store);
    expect(await store.get(key)).toBeNull();
    expect(await findMessageAttachment(db, bEd, f.id)).toBeNull();

    const stale = await uploadMessageAttachment(db, store, scanner, cEd, conv, { bytes: pdf("old"), name: "old.pdf" });
    const staleKey = (await sys((tx) => tx.query<{ storage_key: string }>(`SELECT storage_key FROM message_attachments WHERE id = $1`, [stale.id])))[0].storage_key;
    await sys((tx) => tx.query(`ALTER TABLE message_attachments DISABLE TRIGGER message_attachments_guard`));
    await sys((tx) => tx.query(`UPDATE message_attachments SET created_at = now() - interval '25 hours' WHERE id = $1`, [stale.id]));
    await sys((tx) => tx.query(`ALTER TABLE message_attachments ENABLE TRIGGER message_attachments_guard`));
    expect(await code(sendMessage(db, cEd, conv, { body: "late", attachmentIds: [stale.id] }))).toBe("VALIDATION");
    expect(await purgeStaleAttachments(db, store)).toBeGreaterThanOrEqual(1);
    expect(await store.get(staleKey)).toBeNull();
  });
});
