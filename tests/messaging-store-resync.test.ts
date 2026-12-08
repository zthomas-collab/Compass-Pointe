import { afterEach, describe, expect, it, vi } from "vitest";
import { MessagingStore } from "@/components/messaging/store";
import type { MessageDto } from "@/server/modules/messaging";

/** The browser store's catch-up after its event stream reconnects. */

const CONV = "c1";
const msg = (seq: number, deleted = false): MessageDto => ({
  id: `m${seq}`, conversationId: CONV, seq, kind: "TEXT", body: deleted ? null : `hello ${seq}`, deleted,
  createdAt: new Date(2026, 0, 1, 0, 0, seq).toISOString(),
  sender: { userId: "u", name: "U", orgId: "o", orgName: "O" }, attachments: [],
});

/** A server holding messages 1..total, where `deleted` lists tombstoned seqs. Pages like listMessages. */
function fakeServer(total: number, deleted: number[] = []) {
  const urls: string[] = [];
  const all = Array.from({ length: total }, (_, i) => msg(i + 1, deleted.includes(i + 1)));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    urls.push(url);
    const u = new URL(url, "http://x");
    let body: unknown;
    if (u.pathname === "/api/messages/conversations") body = { rows: [], hasMore: false };
    else if (u.pathname === "/api/messages/unread") body = { total: 0 };
    else {
      const limit = Number(u.searchParams.get("limit") ?? 50);
      const after = u.searchParams.get("afterSeq");
      const rows = after !== null ? all.filter((m) => m.seq > Number(after)) : all.slice(-limit);
      body = {
        conversation: { id: CONV, kind: "DIRECT", subject: null, lastSeq: total, orgs: [] },
        messages: rows.slice(0, limit), hasOlder: after === null && all.length > limit,
        hasNewer: after !== null && rows.length > limit, readByOrg: {}, myReadSeq: 0, canPost: true, postAs: [],
      };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  return urls;
}

async function storeWithLoadedThread(loadedSeqs: number[]) {
  const store = new MessagingStore({ userId: "u", name: "U" });
  const s = store as unknown as { setThread: (id: string, p: object) => void; resync: () => Promise<void> };
  s.setThread(CONV, { loaded: true, messages: loadedSeqs.map((n) => msg(n)) });
  return { store, resync: () => s.resync() };
}
const thread = (store: MessagingStore) => store.getSnapshot().threads[CONV];

afterEach(() => vi.unstubAllGlobals());

describe("MessagingStore resync", () => {
  it("fetches every page it missed, not only the first 100", async () => {
    const { store, resync } = await storeWithLoadedThread([1, 2, 3]);
    const urls = fakeServer(253);
    await resync();
    expect(thread(store).messages.map((m) => m.seq)).toEqual(Array.from({ length: 253 }, (_, i) => i + 1));
    expect(urls.filter((u) => u.includes("afterSeq"))).toHaveLength(3);
  });

  it("picks up deletions of messages it already shows", async () => {
    const { store, resync } = await storeWithLoadedThread([1, 2, 3]);
    fakeServer(4, [2]);
    await resync();
    const m2 = thread(store).messages.find((m) => m.seq === 2)!;
    expect(m2.deleted).toBe(true);
    expect(m2.body).toBeNull();
    expect(thread(store).messages).toHaveLength(4);
  });

  it("reloads the newest page when the thread fell too far behind", async () => {
    const { store, resync } = await storeWithLoadedThread([1]);
    fakeServer(1500);
    await resync();
    const seqs = thread(store).messages.map((m) => m.seq);
    expect(seqs.at(-1)).toBe(1500);
    expect(thread(store).hasOlder).toBe(true);
    expect(seqs).not.toContain(1);
  });
});
