"use client";

import Link from "next/link";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ConversationSummary, OrgRef } from "@/server/modules/messaging";
import { useMessaging, useMessagingStore } from "./provider";
import type { PendingMessage, ThreadState } from "./store";

const MESSAGE_MAX_CHARS = 4000;
const URL_RE = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])/g;

/** Message text with web links made clickable (http and https only). */
export function Linkified({ text }: { text: string }) {
  const parts = text.split(URL_RE);
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <a key={i} href={p} className="break-all underline" target="_blank" rel="noopener noreferrer nofollow">{p}</a>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  );
}

export function timeLabel(iso: string, withDate = false) {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString(undefined, today && !withDate ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });
}

export function conversationTitle(c: Pick<ConversationSummary, "kind" | "subject" | "otherOrgs">) {
  const names = c.otherOrgs.map((o) => o.name).join(", ") || "Conversation";
  return c.kind === "TRADE" && c.subject ? `${c.subject} · ${names}` : names;
}

/** Online or offline: a dot and a word, never color alone. */
export function Presence({ online, compact = false }: { online: boolean | undefined; compact?: boolean }) {
  if (online === undefined) return null;
  return (
    <span className={`inline-flex items-center gap-1 text-xs ${online ? "text-ok" : "text-muted"}`}>
      <span aria-hidden="true">{online ? "●" : "○"}</span>
      <span className={compact ? "sr-only" : ""}>{online ? "Online" : "Offline"}</span>
    </span>
  );
}

const EMPTY_THREAD: ThreadState | undefined = undefined;
const NO_TYPING: { userId: string; name: string; until: number }[] = [];
const NO_CONVERSATIONS: ConversationSummary[] = [];
const NO_ONLINE: Record<string, boolean> = {};

/** The messages of one conversation and its composer. Used by the /messages page and by each dock window. */
export function Thread({ conversationId, compact = false, visible = true }: { conversationId: string; compact?: boolean; visible?: boolean }) {
  const store = useMessagingStore();
  const t = useMessaging((s) => s.threads[conversationId], EMPTY_THREAD);
  const typing = useMessaging((s) => s.typing[conversationId] ?? NO_TYPING, NO_TYPING);
  const me = useMessaging((s) => s.me.userId, "");
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [loadingOlder, setLoadingOlder] = useState(false);

  useEffect(() => { void store?.loadThread(conversationId); }, [store, conversationId]);

  // Keep the newest message in view when the reader is already at the bottom.
  const count = t?.messages.length ?? 0;
  const lastId = t?.messages.at(-1)?.id;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [lastId, count, typing.length]);

  // Mark read while visible to the person.
  useEffect(() => {
    if (!store || !visible || !t?.loaded) return;
    const mark = () => { if (document.visibilityState === "visible") store.markSeen(conversationId); };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [store, conversationId, visible, t?.loaded, lastId]);

  if (!store) return null;
  if (!t || (!t.loaded && !t.error)) return <p className="p-4 text-sm text-muted" role="status">Loading messages…</p>;
  if (t.error && !t.loaded) {
    return (
      <div className="p-4 text-sm">
        <p role="alert" className="rounded-md bg-bad-bg p-3 text-bad">{t.error}</p>
        <button type="button" className="btn btn-secondary mt-3" onClick={() => void store.loadThread(conversationId, true)}>Try again</button>
      </div>
    );
  }

  const myOrgIds = new Set(t.postAs.map((o) => o.id));
  const otherOrgs = (t.conversation?.orgs ?? []).filter((o) => !myOrgIds.has(o.id));
  const mineSent = t.messages.filter((m) => m.sender.userId === me && !m.pending && !m.failed && m.kind === "TEXT");
  const lastMine = mineSent.at(-1);
  const seenBy = lastMine ? otherOrgs.filter((o) => (t.readByOrg[o.id] ?? 0) >= lastMine.seq) : [];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        className={`min-h-0 flex-1 overflow-y-auto ${compact ? "p-2" : "p-4"}`}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        aria-label="Messages"
        role="log"
        aria-live="polite"
        aria-relevant="additions"
      >
        {t.hasOlder && (
          <div className="mb-3 text-center">
            <button
              type="button"
              className="text-sm text-brand underline"
              disabled={loadingOlder}
              onClick={async () => { setLoadingOlder(true); try { await store.loadOlder(conversationId); } finally { setLoadingOlder(false); } }}
            >
              {loadingOlder ? "Loading…" : "Show earlier messages"}
            </button>
          </div>
        )}
        {t.messages.length === 0 && <p className="text-sm text-muted">No messages yet. Say hello.</p>}
        <ol className="grid gap-2">
          {t.messages.map((m, i) => (
            <MessageItem
              key={m.id}
              m={m}
              mine={m.sender.userId === me}
              showSender={i === 0 || t.messages[i - 1].sender.userId !== m.sender.userId || t.messages[i - 1].kind !== m.kind}
              onDelete={() => void store.deleteMessage(conversationId, m.id).catch(() => undefined)}
              onRetry={() => void store.retry(conversationId, m.id)}
              onDiscard={() => store.discard(conversationId, m.id)}
              receipt={m === lastMine ? (seenBy.length ? `Seen by ${seenBy.map((o) => o.name).join(", ")}` : "Sent") : null}
            />
          ))}
        </ol>
        {typing.length > 0 && (
          <p className="mt-2 text-xs text-muted" aria-live="off">
            {typing.map((x) => x.name).join(", ")} {typing.length === 1 ? "is" : "are"} typing…
          </p>
        )}
      </div>
      {t.canPost ? (
        <Composer conversationId={conversationId} postAs={t.postAs} compact={compact} />
      ) : (
        <p className="border-t border-line p-3 text-sm text-muted">You can read this conversation. Only editors and administrators can reply.</p>
      )}
    </div>
  );
}

function MessageItem({ m, mine, showSender, receipt, onDelete, onRetry, onDiscard }: {
  m: PendingMessage; mine: boolean; showSender: boolean; receipt: string | null;
  onDelete: () => void; onRetry: () => void; onDiscard: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  if (m.kind === "SYSTEM") {
    return (
      <li className="my-1 text-center text-xs text-muted">
        {m.body} · <time dateTime={m.createdAt}>{timeLabel(m.createdAt)}</time>
      </li>
    );
  }
  return (
    <li className={`flex flex-col ${mine ? "items-end" : "items-start"}`}>
      {showSender && (
        <span className="mb-0.5 text-xs text-muted">
          {mine ? "You" : m.sender.name}{m.sender.orgName ? ` · ${m.sender.orgName}` : ""}
        </span>
      )}
      <div className={`max-w-[85%] rounded-lg px-3 py-2 text-sm ${mine ? "bg-brand text-white" : "border border-line bg-surface"} ${m.pending ? "opacity-70" : ""}`}>
        {m.deleted ? (
          <em className={mine ? "text-white/80" : "text-muted"}>Message deleted</em>
        ) : (
          <p className="whitespace-pre-wrap break-words"><Linkified text={m.body ?? ""} /></p>
        )}
      </div>
      <span className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted">
        {m.pending ? "Sending…" : m.failed ? null : <time dateTime={m.createdAt}>{timeLabel(m.createdAt)}</time>}
        {receipt && <span>{receipt}</span>}
        {mine && !m.pending && !m.failed && !m.deleted && (
          confirming ? (
            <>
              <button type="button" className="text-bad underline" onClick={() => { setConfirming(false); onDelete(); }}>Delete for everyone</button>
              <button type="button" className="underline" onClick={() => setConfirming(false)}>Keep</button>
            </>
          ) : (
            <button type="button" className="underline" onClick={() => setConfirming(true)}>Delete</button>
          )
        )}
      </span>
      {m.failed && (
        <span role="alert" className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-bad">
          Not sent: {m.failed}
          <button type="button" className="underline" onClick={onRetry}>Try again</button>
          <button type="button" className="underline" onClick={onDiscard}>Discard</button>
        </span>
      )}
    </li>
  );
}

function Composer({ conversationId, postAs, compact }: { conversationId: string; postAs: OrgRef[]; compact: boolean }) {
  const store = useMessagingStore()!;
  const [text, setText] = useState("");
  const [asOrg, setAsOrg] = useState(postAs[0]?.id ?? "");
  const id = `composer-${conversationId}${compact ? "-dock" : ""}`;
  const send = () => {
    if (!text.trim()) return;
    void store.send(conversationId, text, postAs.length > 1 ? asOrg : undefined);
    setText("");
  };
  return (
    <form
      className={`grid gap-2 border-t border-line ${compact ? "p-2" : "p-3"}`}
      onSubmit={(e) => { e.preventDefault(); send(); }}
    >
      {postAs.length > 1 && (
        <label className="flex items-center gap-2 text-xs">
          <span>Send as</span>
          <select className="input py-1 text-sm" value={asOrg} onChange={(e) => setAsOrg(e.target.value)}>
            {postAs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </label>
      )}
      <label htmlFor={id} className="sr-only">Message</label>
      <div className="flex items-end gap-2">
        <textarea
          id={id}
          className={`input flex-1 resize-none ${compact ? "min-h-10" : "min-h-16"}`}
          rows={compact ? 1 : 2}
          maxLength={MESSAGE_MAX_CHARS}
          placeholder="Write a message"
          value={text}
          onChange={(e) => { setText(e.target.value); if (e.target.value) store.typingNow(conversationId); }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
          }}
        />
        <button type="submit" className="btn btn-primary" disabled={!text.trim()}>Send</button>
      </div>
      {!compact && <small className="text-xs text-muted">Enter sends; Shift+Enter starts a new line. Links you paste become clickable.</small>}
    </form>
  );
}

/** The conversations list: used by the /messages sidebar and the dock's list. */
export function ConversationList({ selectedId, onSelect, hrefFor }: {
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  hrefFor?: (id: string) => string;
}) {
  const conversations = useMessaging((s) => s.conversations, NO_CONVERSATIONS);
  const loaded = useMessaging((s) => s.conversationsLoaded, false);
  const online = useMessaging((s) => s.online, NO_ONLINE);
  if (!loaded) return <p className="p-3 text-sm text-muted" role="status">Loading conversations…</p>;
  if (conversations.length === 0) return <p className="p-3 text-sm text-muted">No conversations yet.</p>;
  return (
    <ul className="divide-y divide-line">
      {conversations.map((c) => {
        const selected = c.id === selectedId;
        const anyOnline = c.otherOrgs.some((o) => online[o.id]);
        const known = c.otherOrgs.some((o) => o.id in online);
        const inner = (
          <>
            <span className="flex min-w-0 items-center gap-2">
              <span className={`min-w-0 flex-1 truncate ${c.unread ? "font-bold" : "font-semibold"}`}>{conversationTitle(c)}</span>
              {known && <Presence online={anyOnline} compact />}
              {c.unread > 0 && (
                <span className="rounded-full bg-brand px-1.5 text-xs font-bold text-white">
                  {c.unread}<span className="sr-only"> unread</span>
                </span>
              )}
            </span>
            <span className="flex min-w-0 items-center gap-2 text-xs text-muted">
              {c.kind === "TRADE" && <span className="badge tone-muted">Trade</span>}
              <span className="min-w-0 flex-1 truncate">
                {c.lastMessage ? (c.lastMessage.deleted ? "Message deleted" : c.lastMessage.body ?? "") : "No messages yet"}
              </span>
              <time className="shrink-0" dateTime={c.lastActivityAt}>{timeLabel(c.lastActivityAt)}</time>
            </span>
          </>
        );
        const cls = `grid w-full min-w-0 gap-0.5 px-3 py-2 text-left text-sm hover:bg-neutral-bg ${selected ? "bg-neutral-bg" : ""}`;
        return (
          <li key={c.id}>
            {hrefFor ? (
              <Link href={hrefFor(c.id)} className={cls} aria-current={selected ? "page" : undefined}>{inner}</Link>
            ) : (
              <button type="button" className={cls} onClick={() => onSelect?.(c.id)}>{inner}</button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
