import type { NextRequest } from "next/server";
import { getDriver } from "@/server/db";
import { resolveSession } from "@/server/modules/identity";
import { announcePresence, clearPresence, touchPresence } from "@/server/modules/messaging";
import { rateLimit } from "@/server/rate-limit";
import { getRealtimeHub, type RealtimeEvent } from "@/server/realtime";
import { getCurrentUser, getSessionToken } from "@/server/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Heartbeat: keeps proxies from closing an idle stream, refreshes presence, and re-checks the session. */
const HEARTBEAT_MS = 25_000;
/** Streams end after this long and the browser reconnects (EventSource does it automatically), re-authenticating. */
const MAX_LIFETIME_MS = 5 * 60_000;

/**
 * GET /api/realtime/stream — Server-Sent Events for the signed-in user: new and deleted messages, read receipts,
 * typing and presence, for the conversations of the organizations they belong to.
 *
 * One stream per browser tab. Sending stays on ordinary POSTs; SSE only carries server -> browser events, which works
 * through every proxy and needs no WebSocket server. A browser that reconnects (the "ready" event) refetches unread
 * counts and the messages after its last seq, since events sent while it was away are not replayed.
 */
export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return new Response(null, { status: 401 });
  const rl = rateLimit(`rt-connect:${user.id}`, 30, 60_000);
  if (!rl.ok) return new Response(null, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });

  const token = await getSessionToken();
  const driver = await getDriver();
  const hub = getRealtimeHub(driver);
  await hub.start();

  const enc = new TextEncoder();
  let cleanup: () => void = () => undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const write = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          cleanup();
        }
      };
      const { first, unsubscribe } = hub.subscribe({
        userId: user.id,
        push: (e: RealtimeEvent) => write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`),
      });

      const heartbeat = setInterval(async () => {
        write(": ping\n\n");
        const still = await resolveSession(driver, token).catch(() => null);
        if (!still || still.id !== user.id || still.mfaPending) return cleanup();
        await touchPresence(driver, user.id).catch(() => undefined);
      }, HEARTBEAT_MS);
      const lifetime = setTimeout(() => cleanup(), MAX_LIFETIME_MS);

      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        clearTimeout(lifetime);
        const last = unsubscribe();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
        if (last) void clearPresence(driver, user.id).then(() => announcePresence(driver, user.id)).catch(() => undefined);
      };
      req.signal.addEventListener("abort", () => cleanup());

      write(`retry: 3000\nevent: ready\ndata: ${JSON.stringify({ userId: user.id })}\n\n`);
      void touchPresence(driver, user.id)
        .then(() => (first ? announcePresence(driver, user.id) : undefined))
        .catch(() => undefined);
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
