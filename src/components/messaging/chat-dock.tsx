"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ConversationSummary } from "@/server/modules/messaging";
import { useMessaging, useMessagingStore } from "./provider";
import { ConversationList, conversationTitle, Thread } from "./thread";

const NO_WINDOWS: string[] = [];
const NO_MIN: Record<string, boolean> = {};

/**
 * Collapsible chat dock, bottom-right (floated by the root layout) on every page except /messages (which shows the same conversations full
 * size). Up to three quick-reply windows sit beside it on wide screens; on phones the list links to the full page.
 */
export function ChatDock() {
  const store = useMessagingStore();
  const pathname = usePathname();
  const open = useMessaging((s) => s.dockOpen, false);
  const unread = useMessaging((s) => s.unreadTotal, 0);
  const windows = useMessaging((s) => s.windows, NO_WINDOWS);
  const minimized = useMessaging((s) => s.minimized, NO_MIN);
  if (!store || pathname.startsWith("/messages") || /\/counter$/.test(pathname)) return null;

  return (
    <div className="pointer-events-none absolute right-3 bottom-0 flex items-end gap-3">
      <div className="hidden items-end gap-3 md:flex">
        {windows.map((id) => (
          <DockWindow key={id} id={id} minimized={Boolean(minimized[id])} />
        ))}
      </div>
      <div className="pointer-events-auto flex flex-col items-end gap-2">
        {open && (
          <section className="card flex max-h-[min(30rem,70vh)] w-[min(20rem,calc(100vw-1.5rem))] flex-col shadow-lg" aria-labelledby="dock-h">
            <div className="flex items-center justify-between gap-2 border-b border-line p-3">
              <h2 id="dock-h" className="text-lg">Messages</h2>
              <Link href="/messages" className="text-sm text-brand underline">Open all</Link>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {/* Phones get the full page; wider screens open a quick-reply window. */}
              <div className="md:hidden"><ConversationList hrefFor={(id) => `/messages/${id}`} /></div>
              <div className="hidden md:block"><ConversationList onSelect={(id) => store.openWindow(id)} /></div>
            </div>
          </section>
        )}
        <button
          type="button"
          className="btn btn-primary shadow-lg"
          aria-expanded={open}
          onClick={() => store.setDockOpen(!open)}
        >
          <span aria-hidden="true">💬</span> Messages
          {unread > 0 && (
            <span className="ml-1 inline-flex min-w-5 items-center justify-center rounded-full bg-gold px-1.5 text-xs font-bold text-ink">
              {unread > 99 ? "99+" : unread}<span className="sr-only"> unread</span>
            </span>
          )}
        </button>
      </div>
    </div>
  );
}

function DockWindow({ id, minimized }: { id: string; minimized: boolean }) {
  const store = useMessagingStore()!;
  const summary = useMessaging((s) => s.conversations.find((c) => c.id === id), undefined as ConversationSummary | undefined);
  const thread = useMessaging((s) => s.threads[id], undefined);
  const title = summary ? conversationTitle(summary) : thread?.conversation?.subject ?? "Conversation";
  const unread = summary?.unread ?? 0;
  return (
    <section className={`card pointer-events-auto flex w-80 flex-col shadow-lg ${minimized ? "" : "h-[26rem]"}`} aria-label={`Chat: ${title}`}>
      <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
        <button type="button" className="min-w-0 flex-1 truncate text-left text-sm font-semibold" onClick={() => store.toggleMinimized(id)} aria-expanded={!minimized}>
          {title}
          {unread > 0 && <span className="ml-1 rounded-full bg-brand px-1.5 text-xs font-bold text-white">{unread}<span className="sr-only"> unread</span></span>}
        </button>
        <Link href={`/messages/${id}`} className="rounded px-1.5 py-1 text-xs text-brand underline">Open</Link>
        <button type="button" className="rounded px-2 py-1 text-sm hover:bg-neutral-bg" onClick={() => store.closeWindow(id)} aria-label={`Close chat with ${title}`}>
          <span aria-hidden="true">✕</span>
        </button>
      </div>
      {!minimized && <Thread conversationId={id} compact visible={!minimized} />}
    </section>
  );
}
