"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { OrgRef } from "@/server/modules/messaging";
import { useMessaging, useMessagingStore } from "./provider";
import { ConversationList, conversationTitle, Presence, Thread } from "./thread";

const NO_ONLINE: Record<string, boolean> = {};

/** The /messages page: searchable conversation list on the left, the open thread on the right. */
export function Inbox({ selectedId }: { selectedId: string | null }) {
  const store = useMessagingStore();
  const router = useRouter();
  const [q, setQ] = useState("");
  const [composing, setComposing] = useState(false);
  const connected = useMessaging((s) => s.connected, false);
  const first = useRef(true);

  useEffect(() => {
    if (!store) return;
    if (first.current) { first.current = false; return; }
    const t = setTimeout(() => void store.refreshConversations(q), 250);
    return () => clearTimeout(t);
  }, [store, q]);

  if (!store) {
    return <p className="card p-4 text-sm">Messages are for members of verified nonprofit and vendor organizations.</p>;
  }

  return (
    <div className="grid min-h-[32rem] gap-4 md:h-[calc(100vh-14rem)] md:grid-cols-[20rem_1fr]">
      <section className={`card flex min-h-0 flex-col ${selectedId ? "hidden md:flex" : "flex"}`} aria-labelledby="conversations-h">
        <div className="grid gap-2 border-b border-line p-3">
          <div className="flex items-center justify-between gap-2">
            <h2 id="conversations-h" className="text-xl">Conversations</h2>
            <button type="button" className="btn btn-secondary px-3 py-1 text-sm" onClick={() => setComposing((v) => !v)} aria-expanded={composing}>
              New message
            </button>
          </div>
          {composing && <NewConversation onStarted={(id) => { setComposing(false); router.push(`/messages/${id}`); }} />}
          <label className="field">
            <span className="sr-only">Search conversations</span>
            <input className="input" type="search" placeholder="Search conversations" value={q} onChange={(e) => setQ(e.target.value)} maxLength={100} />
          </label>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <ConversationList selectedId={selectedId} hrefFor={(id) => `/messages/${id}`} />
          <MoreConversations />
        </div>
        {!connected && <p className="border-t border-line p-2 text-xs text-muted" role="status">Reconnecting… new messages will appear when you&apos;re back online.</p>}
      </section>
      <section className={`card flex min-h-[28rem] flex-col ${selectedId ? "flex" : "hidden md:flex"}`} aria-label="Conversation">
        {selectedId ? (
          <>
            <ThreadHeader conversationId={selectedId} />
            <Thread key={selectedId} conversationId={selectedId} />
          </>
        ) : (
          <div className="grid flex-1 place-items-center p-6 text-center text-sm text-muted">
            <p>Choose a conversation, or start a new message to another vendor.</p>
          </div>
        )}
      </section>
    </div>
  );
}

function MoreConversations() {
  const store = useMessagingStore()!;
  const more = useMessaging((s) => s.hasMoreConversations, false);
  if (!more) return null;
  return (
    <div className="p-3 text-center">
      <button type="button" className="text-sm text-brand underline" onClick={() => void store.loadMoreConversations()}>Show older conversations</button>
    </div>
  );
}

function ThreadHeader({ conversationId }: { conversationId: string }) {
  const thread = useMessaging((s) => s.threads[conversationId], undefined);
  const summary = useMessaging((s) => s.conversations.find((c) => c.id === conversationId), undefined);
  const online = useMessaging((s) => s.online, NO_ONLINE);
  const conv = thread?.conversation;
  if (!conv) return <div className="border-b border-line p-3"><Link href="/messages" className="text-sm text-brand underline md:hidden">← Conversations</Link></div>;
  const mine = new Set(thread.postAs.map((o) => o.id).concat(summary?.myOrgIds ?? []));
  const others = conv.orgs.filter((o) => !mine.has(o.id));
  return (
    <div className="grid gap-1 border-b border-line p-3">
      <Link href="/messages" className="text-sm text-brand underline md:hidden">← Conversations</Link>
      <h2 className="text-xl">{conversationTitle({ kind: conv.kind, subject: conv.subject, otherOrgs: others })}</h2>
      <p className="flex flex-wrap items-center gap-3 text-sm">
        {conv.kind === "TRADE" && <span className="badge tone-muted">Trading Post</span>}
        {others.map((o) => (
          <span key={o.id} className="inline-flex items-center gap-1">
            <span className="text-muted">{o.name}</span> <Presence online={online[o.id]} />
          </span>
        ))}
      </p>
    </div>
  );
}

/** Find a vendor and open (or reopen) the direct conversation with them. */
function NewConversation({ onStarted }: { onStarted: (id: string) => void }) {
  const store = useMessagingStore()!;
  const [q, setQ] = useState("");
  const [results, setResults] = useState<OrgRef[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (q.trim().length < 2) return;
    const t = setTimeout(async () => {
      try { setResults(await store.searchRecipients(q.trim())); setError(null); } catch (e) { setError((e as Error).message); }
    }, 250);
    return () => clearTimeout(t);
  }, [q, store]);

  const shown = q.trim().length >= 2 ? results : null;
  return (
    <div className="grid gap-2 rounded-lg border border-line p-2">
      <label className="field">
        <span className="text-sm">To (vendor organization)</span>
        <input className="input" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type at least 2 letters" autoFocus maxLength={100} />
      </label>
      {error && <p role="alert" className="rounded-md bg-bad-bg p-2 text-sm text-bad">{error}</p>}
      {shown && shown.length === 0 && <p className="text-sm text-muted">No vendors match.</p>}
      {shown && shown.length > 0 && (
        <ul className="grid gap-1">
          {shown.map((o) => (
            <li key={o.id}>
              <button
                type="button"
                className="w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-neutral-bg"
                disabled={busy !== null}
                onClick={async () => {
                  setBusy(o.id);
                  try { onStarted(await store.startConversation(o.id)); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
                }}
              >
                {busy === o.id ? "Opening…" : o.name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
