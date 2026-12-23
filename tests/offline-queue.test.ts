import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { barcodeKey } from "@/lib/inventory";
import { readQueue, saveQueued, sendQueue, takeBack, type Post, type QueuedCheckout } from "@/lib/offline-queue";

/** The queue of unsent checkouts on the device (localStorage). */

function storage(quota = Infinity) {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { if (m.size >= quota && !m.has(k)) throw new Error("QuotaExceededError"); m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}
const entry = (minute: number, over: Partial<QueuedCheckout> = {}): QueuedCheckout => ({
  userId: "me", orgId: "org", ...over,
  body: { clientRef: randomUUID(), siteId: "s", eventId: null, occurredAt: new Date(Date.UTC(2026, 11, 23, 9, minute)).toISOString(), household: { size: null, zip: null }, lines: [{ itemId: "i", units: 1 }] },
});
const answer = (status: "RECORDED" | "HELD" | "REFUSED" | "RETRY"): Post => async (_org, b) =>
  ({ ok: true, data: { results: b.checkouts.map((c) => ({ clientRef: c.clientRef, status, message: "No" })) } });

describe("the offline queue", () => {
  it("survives a reload, oldest first, and ignores what it can't read", () => {
    const s = storage();
    const [a, b] = [entry(1), entry(2)];
    saveQueued(s, b);
    saveQueued(s, a);
    s.setItem("something-else", "{");
    s.setItem("offline-checkout:broken", "{");
    s.setItem("offline-checkout:no-lines", JSON.stringify({ ...a, body: { ...a.body, lines: undefined } }));
    expect(readQueue(s)).toEqual([a, b]);
  });

  it("sends 120 in batches of 50 and empties itself", async () => {
    const s = storage();
    for (let i = 0; i < 120; i++) saveQueued(s, entry(i));
    const sizes: number[] = [];
    const r = await sendQueue(s, "me", (org, b) => { sizes.push(b.checkouts.length); return answer("RECORDED")(org, b); });
    expect(sizes).toEqual([50, 50, 20]);
    expect(r).toEqual({ recorded: 120, held: 0, refused: 0 });
    expect(readQueue(s)).toEqual([]);
  });

  it("keeps everything when no answer comes back, and sends the same references again", async () => {
    const s = storage();
    const e = entry(1);
    saveQueued(s, e);
    expect((await sendQueue(s, "me", async () => ({ ok: false, status: 0, message: "No connection." }))).failed?.status).toBe(0);
    expect(readQueue(s)).toEqual([{ ...e, tried: true }]);
    await sendQueue(s, "me", answer("RETRY"));
    expect(readQueue(s)).toHaveLength(1);
    const refs: string[] = [];
    await sendQueue(s, "me", (org, b) => { refs.push(...b.checkouts.map((c) => c.clientRef)); return answer("RECORDED")(org, b); });
    expect(refs).toEqual([e.body.clientRef]);
  });

  it("keeps a refused one with its reason and doesn't send it again; hands a late one to the manager", async () => {
    const s = storage();
    saveQueued(s, entry(1));
    await sendQueue(s, "me", answer("REFUSED"));
    expect(readQueue(s)[0].refused).toBe("No");
    let sent = 0;
    await sendQueue(s, "me", (org, b) => { sent++; return answer("RECORDED")(org, b); });
    expect(sent).toBe(0);
    const held = storage();
    saveQueued(held, entry(1));
    expect((await sendQueue(held, "me", answer("HELD"))).held).toBe(1);
    expect(readQueue(held)).toEqual([]);
  });

  it("never sends another person's checkouts", async () => {
    const s = storage();
    saveQueued(s, entry(1, { userId: "someone" }));
    expect(await sendQueue(s, "me", answer("RECORDED"))).toEqual({ recorded: 0, held: 0, refused: 0 });
    expect(readQueue(s)).toHaveLength(1);
  });

  it("does not send one it can't mark as sent, so Undo stays safe", async () => {
    const s = storage();
    const [a, b] = [entry(1), entry(2, { tried: true })];
    saveQueued(s, a);
    saveQueued(s, b);
    const refs: string[] = [];
    const full = { ...s, get length() { return s.length; }, setItem: () => { throw new Error("QuotaExceededError"); } };
    const r = await sendQueue(full, "me", (org, x) => { refs.push(...x.checkouts.map((c) => c.clientRef)); return answer("RECORDED")(org, x); });
    expect(refs).toEqual([b.body.clientRef]);
    expect(r).toMatchObject({ recorded: 1, failed: { status: 400 } });
    expect(readQueue(s)).toEqual([a]);
  });

  it("goes on to the next organization when one refuses access, but not when signed out", async () => {
    const s = storage();
    const [a, b] = [entry(1, { orgId: "lost" }), entry(2, { orgId: "ok" })];
    saveQueued(s, a);
    saveQueued(s, b);
    const asked: string[] = [];
    const refuse = (status: number): Post => async (org, x) => {
      asked.push(org);
      return org === "lost" ? { ok: false, status, message: "No" } : answer("RECORDED")(org, x);
    };
    expect((await sendQueue(s, "me", refuse(401))).failed?.status).toBe(401);
    expect(asked).toEqual(["lost"]);
    expect(await sendQueue(s, "me", refuse(403))).toMatchObject({ recorded: 1, failed: { status: 403 } });
    expect(readQueue(s).map((q) => q.orgId)).toEqual(["lost"]);
  });

  it("never both sends a checkout and takes it back", async () => {
    const s = storage();
    const e = entry(1);
    saveQueued(s, e);
    let sent = 0;
    const [back] = await Promise.all([takeBack(s, e.body.clientRef), sendQueue(s, "me", (org, b) => { sent += b.checkouts.length; return answer("RECORDED")(org, b); })]);
    expect([back, sent]).toEqual([true, 0]);
  });

  it("takes back only what was certainly not sent, and says when it can't save", async () => {
    const s = storage(2);
    const [a, b] = [entry(1), entry(2, { tried: true })];
    expect([saveQueued(s, a), saveQueued(s, b), saveQueued(s, entry(3))]).toEqual([true, true, false]);
    expect([await takeBack(s, a.body.clientRef), await takeBack(s, a.body.clientRef), await takeBack(s, b.body.clientRef)]).toEqual([true, false, false]);
  });
});

it("a UPC read as 12 or 13 digits is one code", () => {
  expect(barcodeKey(" 012345678905 ")).toBe("0012345678905");
  expect(barcodeKey("0012345678905")).toBe("0012345678905");
  expect(barcodeKey("012345678912")).toBe("0012345678912");
  expect(barcodeKey("ABC-1")).toBe("abc-1");
});
