import { MAX_SYNC_BATCH } from "./inventory";
import type { SyncResult } from "@/server/modules/distributions";

/**
 * Checkouts this device has not been able to send. One localStorage key each, so two tabs never overwrite each other.
 * Holds ids, quantities, household size and ZIP. Never a name.
 */

const PREFIX = "offline-checkout:";
/** Fired in this tab when the queue changes; other tabs get the browser's own "storage" event. */
export const QUEUE_EVENT = "offline-checkouts";
/** Must match public/sw.js. */
export const COUNTER_CACHE = "counter-v1";

export type QueuedCheckout = {
  userId: string;
  orgId: string;
  body: {
    clientRef: string; siteId: string; eventId: string | null; occurredAt: string;
    household: { size: number | null; zip: string | null };
    lines: { itemId: string; units: number }[];
  };
  /** Sent at least once, so the server may have it even though no answer came back. */
  tried?: boolean;
  /** The server's reason for never accepting it. */
  refused?: string;
};
type Store = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;

/** Storage can be damaged or edited. An entry the counter can't use is left where it is and ignored. */
function isEntry(text: string | null): text is string {
  try {
    const q = JSON.parse(text ?? "null") as Partial<QueuedCheckout> | null;
    const b = q?.body;
    return typeof q?.userId === "string" && typeof q.orgId === "string" && typeof b?.clientRef === "string" && typeof b.siteId === "string"
      && typeof b.occurredAt === "string" && !Number.isNaN(Date.parse(b.occurredAt)) && Array.isArray(b.lines)
      && b.lines.every((l) => typeof l?.itemId === "string" && Number.isInteger(l.units));
  } catch {
    return false;
  }
}

/** One tab at a time, so a checkout is never both sent and taken back. */
function exclusive<T>(fn: () => T): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks ? locks.request(QUEUE_EVENT, async () => fn()) as Promise<T> : Promise.resolve(fn());
}

/** The usable queue as one string: changes exactly when the queue does. */
export function queueSnapshot(store: Store): string {
  const found: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    const text = key?.startsWith(PREFIX) ? store.getItem(key) : null;
    if (isEntry(text)) found.push(text);
  }
  return `[${found.sort().join(",")}]`;
}

/** Oldest first. */
export function readQueue(store: Store): QueuedCheckout[] {
  return parseQueue(queueSnapshot(store));
}

export function parseQueue(snapshot: string): QueuedCheckout[] {
  try {
    return (JSON.parse(snapshot) as QueuedCheckout[])
      .sort((a, b) => a.body.occurredAt.localeCompare(b.body.occurredAt));
  } catch {
    return [];
  }
}

const changed = () => { if (typeof window !== "undefined") window.dispatchEvent(new Event(QUEUE_EVENT)); };

/** False when the device refuses to keep it (storage full or blocked): the caller must not treat it as saved. */
export function saveQueued(store: Store, entry: QueuedCheckout): boolean {
  const key = PREFIX + entry.body.clientRef;
  try {
    const text = JSON.stringify(entry);
    store.setItem(key, text);
    if (store.getItem(key) !== text) return false;
  } catch {
    return false;
  }
  changed();
  return true;
}

export function dropQueued(store: Store, clientRef: string): void {
  store.removeItem(PREFIX + clientRef);
  changed();
}

/** Takes back a checkout that was certainly never sent. False when it is too late to be sure. */
export function takeBack(store: Store, clientRef: string): Promise<boolean> {
  return exclusive(() => {
    const entry = readQueue(store).find((q) => q.body.clientRef === clientRef);
    if (!entry || entry.tried) return false;
    dropQueued(store, clientRef);
    return true;
  });
}

export type Post = (orgId: string, body: { userId: string; checkouts: QueuedCheckout["body"][] }) =>
  Promise<{ ok: true; data: { results: SyncResult[] } } | { ok: false; status: number; message: string }>;

type Sent = { recorded: number; held: number; refused: number; failed?: { status: number; message: string } };

/** No connection, signed out or too many requests: the next organization would get the same answer. */
const STOPS_ALL = [0, 401, 429];

/** Sends this person's checkouts, oldest first. Anything without a clear answer stays in the queue. */
export async function sendQueue(store: Store, userId: string, post: Post): Promise<Sent> {
  const done: Sent = { recorded: 0, held: 0, refused: 0 };
  const mine = readQueue(store).filter((q) => q.userId === userId && !q.refused);
  for (const orgId of new Set(mine.map((q) => q.orgId))) {
    const all = mine.filter((q) => q.orgId === orgId);
    for (let i = 0; i < all.length; i += MAX_SYNC_BATCH) {
      const { left, batch } = await exclusive(() => {
        // Re-read each one: it may have been taken back, or sent by another tab, since the list was made.
        const now = new Set(readQueue(store).map((q) => q.body.clientRef));
        const left = all.slice(i, i + MAX_SYNC_BATCH).filter((q) => now.has(q.body.clientRef));
        // Unless the device notes that it was sent, Undo could later delete a checkout the server has.
        return { left, batch: left.filter((q) => q.tried || saveQueued(store, { ...q, tried: true })) };
      });
      if (batch.length < left.length) done.failed ??= { status: 400, message: "This device's storage is full. Free some space on it." };
      if (!batch.length) continue;
      const r = await post(orgId, { userId, checkouts: batch.map((q) => q.body) });
      if (!r.ok) {
        const failed = { status: r.status, message: r.message };
        if (STOPS_ALL.includes(r.status)) return { ...done, failed };
        done.failed ??= failed;
        break;
      }
      for (const q of batch) {
        const a = r.data.results.find((x) => x.clientRef === q.body.clientRef);
        if (a?.status === "RECORDED" || a?.status === "ALREADY_RECORDED") { done.recorded++; dropQueued(store, q.body.clientRef); }
        else if (a?.status === "HELD") { done.held++; dropQueued(store, q.body.clientRef); }
        else if (a?.status === "REFUSED") { done.refused++; saveQueued(store, { ...q, tried: true, refused: a.message ?? "The server refused it." }); }
      }
    }
  }
  return done;
}
