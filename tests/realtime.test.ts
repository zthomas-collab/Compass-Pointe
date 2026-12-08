import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Driver, Tx } from "@/server/db";
import { runIn } from "@/server/db/context";
import { announcePresence, deleteMessage, markRead, sendMessage, sendTyping, startDirectConversation } from "@/server/modules/messaging";
import { RealtimeHub, type RealtimeEvent } from "@/server/realtime";
import { freshDb } from "./helpers/db";
import { makeOrg, makeUser } from "./helpers/fixtures";

/** Real-time fan-out over LISTEN/NOTIFY: who receives which events. */

let db: Driver;
let hub: RealtimeHub;
let aEd: string, bEd: string, cEd: string, vB: string, conv: string;
const inbox = new Map<string, RealtimeEvent[]>();
const sys = <T>(fn: (tx: Tx) => Promise<T>) => runIn(db, { kind: "system" }, fn);

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for event");
    await new Promise((r) => setTimeout(r, 20));
  }
}
const events = (u: string, type: string) => (inbox.get(u) ?? []).filter((e) => e.type === type);

beforeAll(async () => {
  db = await freshDb();
  [aEd, bEd, cEd] = await Promise.all(["a", "b", "c"].map((n) => makeUser(db, `${n}@example.test`)));
  await makeOrg(db, { name: "Vendor A", orgType: "VENDOR", members: [{ userId: aEd, role: "EDITOR" }] });
  vB = await makeOrg(db, { name: "Vendor B", orgType: "VENDOR", members: [{ userId: bEd, role: "EDITOR" }] });
  await makeOrg(db, { name: "Vendor C", orgType: "VENDOR", members: [{ userId: cEd, role: "EDITOR" }] });
  conv = (await startDirectConversation(db, aEd, { toOrgId: vB })).conversationId;
  hub = new RealtimeHub(db);
  await hub.start();
  for (const u of [aEd, bEd, cEd]) {
    inbox.set(u, []);
    hub.subscribe({ userId: u, push: (e) => inbox.get(u)!.push(e) });
  }
});
afterAll(async () => db?.close());

describe("realtime hub", () => {
  it("delivers a committed message to both organizations' members and nobody else", async () => {
    const m = await sendMessage(db, aEd, conv, { body: "Truck arrives at 9." });
    await until(() => events(bEd, "message").length > 0 && events(aEd, "message").length > 0);
    const got = events(bEd, "message")[0];
    expect(got).toMatchObject({ type: "message", conversationId: conv, message: { id: m.id, body: "Truck arrives at 9.", seq: m.seq } });
    await new Promise((r) => setTimeout(r, 100));
    expect(events(cEd, "message")).toEqual([]);
  });

  it("a rolled-back write notifies nobody", async () => {
    const before = events(bEd, "message").length;
    await sys(async (tx) => {
      await tx.query(`SELECT pg_notify('ics_realtime', '{"t":"noise"}')`);
      throw new Error("rollback");
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    expect(events(bEd, "message").length).toBe(before);
  });

  it("read receipts, deletions and typing reach the other side; typing is not echoed to the typist", async () => {
    const m = await sendMessage(db, bEd, conv, { body: "Thanks!" });
    await markRead(db, aEd, conv, m.seq);
    await until(() => events(bEd, "read").some((e) => e.type === "read" && e.userId === aEd && e.seq === m.seq));

    await deleteMessage(db, bEd, m.id);
    await until(() => events(aEd, "message_deleted").some((e) => e.type === "message_deleted" && e.messageId === m.id));

    await sendTyping(db, aEd, conv, "Alex");
    await until(() => events(bEd, "typing").length > 0);
    expect(events(bEd, "typing")[0]).toMatchObject({ conversationId: conv, userId: aEd, name: "Alex" });
    await new Promise((r) => setTimeout(r, 100));
    expect(events(aEd, "typing")).toEqual([]);
    expect(events(cEd, "typing")).toEqual([]);
  });

  it("presence goes to organizations that share a conversation, not to strangers", async () => {
    await announcePresence(db, aEd);
    await until(() => events(bEd, "presence").length > 0);
    expect(events(bEd, "presence")[0]).toMatchObject({ orgIds: expect.any(Array) });
    await new Promise((r) => setTimeout(r, 100));
    expect(events(cEd, "presence")).toEqual([]);
  });

  it("a member removed mid-connection stops receiving immediately", async () => {
    await sys((tx) => tx.query(`UPDATE organization_memberships SET status = 'REVOKED' WHERE user_id = $1`, [bEd]));
    const before = events(bEd, "message").length;
    const aBefore = events(aEd, "message").length;
    await sendMessage(db, aEd, conv, { body: "Are you still there?" });
    await until(() => events(aEd, "message").length > aBefore);
    await new Promise((r) => setTimeout(r, 100));
    expect(events(bEd, "message").length).toBe(before);
  });
});
