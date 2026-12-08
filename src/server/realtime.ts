import type { Driver, Unlisten } from "./db/driver";
import { eligibleRecipients, loadMessageForPush, REALTIME_CHANNEL } from "./modules/messaging";

/**
 * Real-time fan-out, one hub per app instance.
 *
 *   browser --SSE--> /api/realtime/stream --subscribe--> hub
 *   write path: transaction commits -> NOTIFY ics_realtime (ids only) -> every instance's hub
 *   hub: re-checks which of ITS connected users may see the event (one query per event), then pushes to them.
 *
 * PostgreSQL LISTEN/NOTIFY is the bus, so there is no new infrastructure and several instances behind a load balancer
 * stay in sync. Delivery is best-effort: a browser that was disconnected resynchronizes by refetching (unread counts,
 * messages after its last seq) when its stream reconnects. If traffic outgrows NOTIFY, swap the bus (Redis pub/sub)
 * behind this same interface.
 */

export type RealtimeEvent =
  | { type: "message"; conversationId: string; message: NonNullable<Awaited<ReturnType<typeof loadMessageForPush>>> }
  | { type: "message_deleted"; conversationId: string; messageId: string; seq: number }
  | { type: "read"; conversationId: string; userId: string; orgId: string; seq: number }
  | { type: "typing"; conversationId: string; userId: string; name: string; orgId: string | null }
  | { type: "presence"; orgIds: string[] };

export type Subscriber = { userId: string; push: (e: RealtimeEvent) => void };

type Notice = { t: string; c?: string; id?: string; seq?: number; u?: string; org?: string | null; name?: string; o?: string[]; src?: string[] };

export class RealtimeHub {
  private subs = new Map<string, Set<Subscriber>>();
  private started: Promise<Unlisten> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly driver: Driver) {}

  /** Starts listening once. Safe to call on every connection. */
  async start(): Promise<void> {
    if (!this.started) {
      this.started = this.driver.listen(REALTIME_CHANNEL, (payload) => {
        // Strictly in order, so a conversation's events never overtake each other on this instance.
        this.queue = this.queue.then(() => this.dispatch(payload)).catch(() => undefined);
      });
      this.started.catch(() => { this.started = null; });
    }
    await this.started;
  }

  /** Registers a connection. Returns whether it is the user's first live connection here, and an unsubscribe. */
  subscribe(sub: Subscriber): { first: boolean; unsubscribe: () => boolean } {
    let set = this.subs.get(sub.userId);
    const first = !set || set.size === 0;
    if (!set) this.subs.set(sub.userId, (set = new Set()));
    set.add(sub);
    return {
      first,
      /** Returns true when that was the user's last connection on this instance. */
      unsubscribe: () => {
        const s = this.subs.get(sub.userId);
        if (!s) return false;
        s.delete(sub);
        if (s.size === 0) {
          this.subs.delete(sub.userId);
          return true;
        }
        return false;
      },
    };
  }

  connectionCount(): number {
    let n = 0;
    for (const s of this.subs.values()) n += s.size;
    return n;
  }

  /** Exposed for tests. */
  async dispatch(payload: string): Promise<void> {
    let n: Notice;
    try {
      n = JSON.parse(payload) as Notice;
    } catch {
      return;
    }
    const local = [...this.subs.keys()];
    if (!local.length || !Array.isArray(n.o) || !n.o.length) return;
    const allowed = await eligibleRecipients(this.driver, n.o, local);
    if (!allowed.size) return;

    let event: RealtimeEvent | null = null;
    let except: string | undefined;
    switch (n.t) {
      case "message": {
        const m = n.id ? await loadMessageForPush(this.driver, n.id) : null;
        if (m) event = { type: "message", conversationId: m.conversationId, message: m };
        break;
      }
      case "message_deleted":
        if (n.c && n.id) event = { type: "message_deleted", conversationId: n.c, messageId: n.id, seq: Number(n.seq) };
        break;
      case "read":
        if (n.c && n.u && n.org) event = { type: "read", conversationId: n.c, userId: n.u, orgId: n.org, seq: Number(n.seq) };
        break;
      case "typing":
        if (n.c && n.u) {
          event = { type: "typing", conversationId: n.c, userId: n.u, name: n.name ?? "", orgId: n.org ?? null };
          except = n.u; // nobody sees their own typing indicator
        }
        break;
      case "presence":
        if (Array.isArray(n.src) && n.src.length) event = { type: "presence", orgIds: n.src };
        except = n.u;
        break;
    }
    if (!event) return;
    for (const userId of allowed) {
      if (userId === except) continue;
      for (const sub of this.subs.get(userId) ?? []) {
        try {
          sub.push(event);
        } catch {
          /* a closed stream is cleaned up by its own route */
        }
      }
    }
  }
}

const g = globalThis as unknown as { __icsRealtime?: RealtimeHub };

/** The process-wide hub (survives Next.js dev hot reloads). */
export function getRealtimeHub(driver: Driver): RealtimeHub {
  if (!g.__icsRealtime) g.__icsRealtime = new RealtimeHub(driver);
  return g.__icsRealtime;
}
