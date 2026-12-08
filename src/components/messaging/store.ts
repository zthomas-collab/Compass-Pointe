"use client";

import type { AttachmentDto, ConversationSummary, MessageDto, OrgRef, ThreadPage } from "@/server/modules/messaging";

/**
 * One store per browser tab, shared by the chat dock, the /messages page and the header badge. It holds one
 * EventSource; every event updates this store, and components read slices of it with useSyncExternalStore.
 * Messages are sent optimistically with a client id, so a retry or the echo from the server never duplicates one.
 */

export type PendingMessage = MessageDto & { pending?: boolean; failed?: string };

export type ThreadState = {
  loaded: boolean;
  loading: boolean;
  error: string | null;
  conversation: ThreadPage["conversation"] | null;
  messages: PendingMessage[];
  hasOlder: boolean;
  readByOrg: Record<string, number>;
  myReadSeq: number;
  canPost: boolean;
  postAs: OrgRef[];
};

export type MessagingState = {
  me: { userId: string; name: string };
  connected: boolean;
  conversationsLoaded: boolean;
  conversations: ConversationSummary[];
  hasMoreConversations: boolean;
  unreadTotal: number;
  threads: Record<string, ThreadState>;
  /** Who is typing, per conversation, with when the indicator expires (ms since epoch). */
  typing: Record<string, { userId: string; name: string; until: number }[]>;
  /** Online status by organization id. */
  online: Record<string, boolean>;
  /** Chat windows open in the dock, newest last (at most MAX_WINDOWS). */
  windows: string[];
  /** Windows minimized to their title bar. */
  minimized: Record<string, boolean>;
  dockOpen: boolean;
};

export const MAX_WINDOWS = 3;
const TYPING_SEND_EVERY_MS = 3000;
const TYPING_SHOW_MS = 5000;
const READ_DEBOUNCE_MS = 500;
/** Pages of 100 a thread re-reads after a reconnect before it is reloaded from its newest page instead. */
const RESYNC_MAX_PAGES = 10;

const emptyThread = (): ThreadState => ({
  loaded: false, loading: false, error: null, conversation: null, messages: [], hasOlder: false,
  readByOrg: {}, myReadSeq: 0, canPost: false, postAs: [],
});

async function api<T>(url: string, init?: RequestInit & { json?: unknown; form?: FormData }): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: init?.json !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init?.form ?? (init?.json !== undefined ? JSON.stringify(init.json) : undefined),
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

const newId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

export class MessagingStore {
  private state: MessagingState;
  private listeners = new Set<() => void>();
  private es: EventSource | null = null;
  private started = false;
  private lastTypingSent: Record<string, number> = {};
  private readTimers: Record<string, ReturnType<typeof setTimeout>> = {};
  private typingSweep: ReturnType<typeof setInterval> | null = null;
  private search = "";

  constructor(me: { userId: string; name: string }) {
    this.state = {
      me, connected: false, conversationsLoaded: false, conversations: [], hasMoreConversations: false, unreadTotal: 0,
      threads: {}, typing: {}, online: {}, windows: [], minimized: {}, dockOpen: false,
    };
    if (typeof window !== "undefined") {
      try {
        const saved = JSON.parse(sessionStorage.getItem("cp-dock") ?? "null") as { windows?: string[]; dockOpen?: boolean } | null;
        if (saved) this.state = { ...this.state, windows: (saved.windows ?? []).slice(-MAX_WINDOWS), dockOpen: Boolean(saved.dockOpen) };
      } catch { /* ignore */ }
    }
  }

  // --- store plumbing -----------------------------------------------------

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  getSnapshot = () => this.state;

  private set(patch: Partial<MessagingState> | ((s: MessagingState) => Partial<MessagingState>)) {
    const p = typeof patch === "function" ? patch(this.state) : patch;
    this.state = { ...this.state, ...p };
    if ("windows" in p || "dockOpen" in p) {
      try { sessionStorage.setItem("cp-dock", JSON.stringify({ windows: this.state.windows, dockOpen: this.state.dockOpen })); } catch { /* ignore */ }
    }
    for (const l of this.listeners) l();
  }

  private setThread(id: string, patch: Partial<ThreadState> | ((t: ThreadState) => Partial<ThreadState>)) {
    this.set((s) => {
      const cur = s.threads[id] ?? emptyThread();
      const p = typeof patch === "function" ? patch(cur) : patch;
      return { threads: { ...s.threads, [id]: { ...cur, ...p } } };
    });
  }

  // --- lifecycle ------------------------------------------------------------

  start() {
    if (this.started || typeof window === "undefined") return;
    this.started = true;
    void this.refreshConversations();
    this.connect();
    this.typingSweep = setInterval(() => {
      const now = Date.now();
      const t = this.state.typing;
      let changed = false;
      const next: MessagingState["typing"] = {};
      for (const [c, list] of Object.entries(t)) {
        const keep = list.filter((x) => x.until > now);
        if (keep.length !== list.length) changed = true;
        if (keep.length) next[c] = keep;
      }
      if (changed) this.set({ typing: next });
    }, 1000);
  }

  stop() {
    this.es?.close();
    this.es = null;
    if (this.typingSweep) clearInterval(this.typingSweep);
    this.started = false;
  }

  private connect() {
    // The browser reconnects by itself (the server sends retry: 3000); `ready` is sent on every (re)connect.
    const es = new EventSource("/api/realtime/stream");
    this.es = es;
    es.addEventListener("ready", () => {
      const wasConnected = this.state.connected;
      this.set({ connected: true });
      if (wasConnected === false && this.state.conversationsLoaded) void this.resync();
    });
    es.addEventListener("error", () => this.set({ connected: false }));
    es.addEventListener("message", (e) => this.onMessage(JSON.parse((e as MessageEvent).data)));
    es.addEventListener("message_deleted", (e) => this.onDeleted(JSON.parse((e as MessageEvent).data)));
    es.addEventListener("read", (e) => this.onRead(JSON.parse((e as MessageEvent).data)));
    es.addEventListener("typing", (e) => this.onTyping(JSON.parse((e as MessageEvent).data)));
    es.addEventListener("presence", (e) => this.onPresence(JSON.parse((e as MessageEvent).data)));
  }

  /**
   * After a reconnect: refresh the inbox, then re-read every loaded thread from its oldest loaded message, so the
   * thread gets both the messages it missed and the deletions of messages it already shows. A thread that fell
   * too far behind is reloaded from its newest page instead.
   */
  private async resync() {
    await this.refreshConversations();
    for (const [id, t] of Object.entries(this.state.threads)) {
      if (!t.loaded) continue;
      const first = t.messages.find((m) => !m.pending)?.seq;
      let after = first ? first - 1 : 0;
      try {
        let caughtUp = false;
        for (let i = 0; i < RESYNC_MAX_PAGES; i++) {
          const page = await api<ThreadPage>(`/api/messages/conversations/${id}/messages?afterSeq=${after}&limit=100`);
          this.mergeMessages(id, page.messages);
          this.setThread(id, { readByOrg: page.readByOrg, canPost: page.canPost });
          const last = page.messages.at(-1)?.seq;
          if (!page.hasNewer || last === undefined) { caughtUp = true; break; }
          after = last;
        }
        if (!caughtUp) await this.loadThread(id, true);
      } catch { /* the conversation may be gone */ }
    }
  }

  // --- inbox ----------------------------------------------------------------

  async refreshConversations(q = this.search) {
    this.search = q;
    try {
      const r = await api<{ rows: ConversationSummary[]; hasMore: boolean }>(`/api/messages/conversations?limit=50${q ? `&q=${encodeURIComponent(q)}` : ""}`);
      if (q !== this.search) return;
      const u = await api<{ total: number }>("/api/messages/unread");
      this.set({ conversations: r.rows, hasMoreConversations: r.hasMore, conversationsLoaded: true, unreadTotal: u.total });
    } catch {
      this.set({ conversationsLoaded: true });
    }
  }

  async loadMoreConversations() {
    const last = this.state.conversations.at(-1);
    if (!last) return;
    const r = await api<{ rows: ConversationSummary[]; hasMore: boolean }>(
      `/api/messages/conversations?limit=50&before=${encodeURIComponent(last.lastActivityAt)}${this.search ? `&q=${encodeURIComponent(this.search)}` : ""}`);
    this.set((s) => ({
      conversations: [...s.conversations, ...r.rows.filter((c) => !s.conversations.some((x) => x.id === c.id))],
      hasMoreConversations: r.hasMore,
    }));
  }

  summary(id: string) {
    return this.state.conversations.find((c) => c.id === id) ?? null;
  }

  // --- threads --------------------------------------------------------------

  async loadThread(id: string, force = false) {
    const cur = this.state.threads[id];
    if (cur && (cur.loading || (cur.loaded && !force))) return;
    this.setThread(id, { loading: true, error: null });
    try {
      const page = await api<ThreadPage>(`/api/messages/conversations/${id}/messages`);
      this.setThread(id, (t) => ({
        loaded: true, loading: false, conversation: page.conversation, hasOlder: page.hasOlder,
        // Keep messages still being sent; replace the rest with the server's page.
        messages: [...page.messages, ...t.messages.filter((m) => m.pending || m.failed)],
        readByOrg: page.readByOrg, myReadSeq: page.myReadSeq, canPost: page.canPost, postAs: page.postAs,
      }));
      void this.loadPresence(id);
    } catch (err) {
      this.setThread(id, { loading: false, error: (err as Error).message });
    }
  }

  async loadOlder(id: string) {
    const t = this.state.threads[id];
    const first = t?.messages.find((m) => !m.pending);
    if (!t || !first || !t.hasOlder) return;
    const page = await api<ThreadPage>(`/api/messages/conversations/${id}/messages?beforeSeq=${first.seq}`);
    this.setThread(id, (cur) => ({
      messages: [...page.messages.filter((m) => !cur.messages.some((x) => x.id === m.id)), ...cur.messages],
      hasOlder: page.hasOlder,
    }));
  }

  private mergeMessages(id: string, incoming: MessageDto[]) {
    if (!incoming.length) return;
    this.setThread(id, (t) => {
      const byId = new Map(t.messages.map((m) => [m.id, m]));
      for (const m of incoming) byId.set(m.id, m);
      const list = [...byId.values()];
      list.sort((a, b) => (a.pending ? 1 : 0) - (b.pending ? 1 : 0) || a.seq - b.seq);
      return { messages: list };
    });
  }

  async send(id: string, body: string, asOrgId?: string, attachments: AttachmentDto[] = []) {
    const text = body.trim();
    if (!text && !attachments.length) return;
    const t = this.state.threads[id];
    const org = t?.postAs.find((o) => o.id === asOrgId) ?? t?.postAs[0];
    const clientMsgId = newId();
    const temp: PendingMessage = {
      id: `pending:${clientMsgId}`, conversationId: id, seq: Number.MAX_SAFE_INTEGER, kind: "TEXT", body: text, deleted: false,
      createdAt: new Date().toISOString(), attachments, pending: true,
      sender: { userId: this.state.me.userId, name: this.state.me.name, orgId: org?.id ?? "", orgName: org?.name ?? "" },
    };
    this.setThread(id, (cur) => ({ messages: [...cur.messages, temp] }));
    await this.deliver(id, temp, clientMsgId, asOrgId);
  }

  async retry(id: string, tempId: string) {
    const m = this.state.threads[id]?.messages.find((x) => x.id === tempId);
    if (!m) return;
    this.setThread(id, (t) => ({ messages: t.messages.map((x) => (x.id === tempId ? { ...x, failed: undefined, pending: true } : x)) }));
    await this.deliver(id, m, tempId.replace(/^pending:/, ""), m.sender.orgId || undefined);
  }

  discard(id: string, tempId: string) {
    this.setThread(id, (t) => ({ messages: t.messages.filter((x) => x.id !== tempId) }));
  }

  private async deliver(id: string, temp: PendingMessage, clientMsgId: string, asOrgId?: string) {
    try {
      const saved = await api<MessageDto>(`/api/messages/conversations/${id}/messages`, {
        method: "POST",
        json: { body: temp.body, clientMsgId, ...(asOrgId ? { asOrgId } : {}), ...(temp.attachments.length ? { attachmentIds: temp.attachments.map((a) => a.id) } : {}) },
      });
      this.setThread(id, (t) => ({ messages: t.messages.filter((x) => x.id !== temp.id) }));
      this.mergeMessages(id, [saved]);
      this.bumpConversation(saved, false);
      this.setThread(id, (t) => ({ myReadSeq: Math.max(t.myReadSeq, saved.seq) }));
    } catch (err) {
      this.setThread(id, (t) => ({
        messages: t.messages.map((x) => (x.id === temp.id ? { ...x, pending: false, failed: (err as Error).message } : x)),
      }));
    }
  }

  /** Uploads a file into a conversation; it is private to you until sent with a message. */
  async uploadAttachment(id: string, file: File): Promise<AttachmentDto> {
    const form = new FormData();
    form.append("file", file);
    return api<AttachmentDto>(`/api/messages/conversations/${id}/attachments`, { method: "POST", form });
  }

  async removeAttachment(attachmentId: string) {
    await api(`/api/messages/attachments/${attachmentId}`, { method: "DELETE" }).catch(() => undefined);
  }

  async deleteMessage(id: string, messageId: string) {
    await api(`/api/messages/items/${messageId}`, { method: "DELETE" });
    this.setThread(id, (t) => ({ messages: t.messages.map((m) => (m.id === messageId ? { ...m, deleted: true, body: null, attachments: [] } : m)) }));
  }

  /** Called while the thread is visible: marks everything up to the newest message read (debounced). */
  markSeen(id: string) {
    const t = this.state.threads[id];
    const newest = t?.messages.filter((m) => !m.pending && !m.failed).at(-1)?.seq ?? 0;
    if (!t || newest <= t.myReadSeq) return;
    clearTimeout(this.readTimers[id]);
    this.readTimers[id] = setTimeout(async () => {
      try {
        const r = await api<{ lastReadSeq: number }>(`/api/messages/conversations/${id}/read`, { method: "POST", json: { seq: newest } });
        this.setThread(id, { myReadSeq: r.lastReadSeq });
        this.set((s) => {
          const conversations = s.conversations.map((c) => (c.id === id ? { ...c, unread: 0 } : c));
          return { conversations, unreadTotal: conversations.reduce((n, c) => n + c.unread, 0) };
        });
      } catch { /* try again next time */ }
    }, READ_DEBOUNCE_MS);
  }

  /** Called on input in a composer: tells the others at most every few seconds. */
  typingNow(id: string) {
    const now = Date.now();
    if (now - (this.lastTypingSent[id] ?? 0) < TYPING_SEND_EVERY_MS) return;
    this.lastTypingSent[id] = now;
    void api(`/api/messages/conversations/${id}/typing`, { method: "POST", json: {} }).catch(() => undefined);
  }

  async loadPresence(id: string) {
    try {
      const r = await api<{ orgs: { orgId: string; online: boolean }[] }>(`/api/messages/conversations/${id}/presence`);
      this.set((s) => ({ online: { ...s.online, ...Object.fromEntries(r.orgs.map((o) => [o.orgId, o.online])) } }));
    } catch { /* ignore */ }
  }

  async startConversation(toOrgId: string, body?: string): Promise<string> {
    const r = await api<{ conversationId: string }>("/api/messages/conversations", { method: "POST", json: { toOrgId, ...(body ? { body } : {}) } });
    await this.refreshConversations();
    return r.conversationId;
  }

  async searchRecipients(q: string): Promise<OrgRef[]> {
    const r = await api<{ orgs: OrgRef[] }>(`/api/messages/recipients?q=${encodeURIComponent(q)}`);
    return r.orgs;
  }

  // --- dock windows ---------------------------------------------------------

  openWindow(id: string) {
    this.set((s) => ({
      windows: [...s.windows.filter((w) => w !== id), id].slice(-MAX_WINDOWS),
      minimized: { ...s.minimized, [id]: false },
      dockOpen: false,
    }));
    void this.loadThread(id);
  }

  closeWindow(id: string) {
    this.set((s) => ({ windows: s.windows.filter((w) => w !== id) }));
  }

  toggleMinimized(id: string) {
    this.set((s) => ({ minimized: { ...s.minimized, [id]: !s.minimized[id] } }));
  }

  setDockOpen(open: boolean) {
    this.set({ dockOpen: open });
  }

  // --- events ---------------------------------------------------------------

  private bumpConversation(m: MessageDto, countUnread: boolean) {
    const exists = this.state.conversations.some((c) => c.id === m.conversationId);
    if (!exists) {
      void this.refreshConversations();
      return;
    }
    this.set((s) => {
      const conversations = s.conversations.map((c) => c.id !== m.conversationId ? c : {
        ...c,
        lastSeq: Math.max(c.lastSeq, m.seq),
        lastActivityAt: m.createdAt,
        lastMessage: { body: m.body, deleted: m.deleted, kind: m.kind, at: m.createdAt, orgName: m.sender.orgName },
        unread: countUnread ? c.unread + 1 : c.unread,
      });
      conversations.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
      return { conversations, unreadTotal: conversations.reduce((n, c) => n + c.unread, 0) };
    });
  }

  private onMessage(e: { conversationId: string; message: MessageDto }) {
    const mine = e.message.sender.userId === this.state.me.userId;
    const t = this.state.threads[e.conversationId];
    const already = t?.messages.some((m) => m.id === e.message.id);
    if (t?.loaded) this.mergeMessages(e.conversationId, [e.message]);
    // Whoever sent it stops typing.
    this.set((s) => ({ typing: { ...s.typing, [e.conversationId]: (s.typing[e.conversationId] ?? []).filter((x) => x.userId !== e.message.sender.userId) } }));
    if (!already) this.bumpConversation(e.message, !mine && e.message.kind !== "SYSTEM");
  }

  private onDeleted(e: { conversationId: string; messageId: string }) {
    this.setThread(e.conversationId, (t) => ({ messages: t.messages.map((m) => (m.id === e.messageId ? { ...m, deleted: true, body: null, attachments: [] } : m)) }));
  }

  private onRead(e: { conversationId: string; userId: string; orgId: string; seq: number }) {
    if (this.state.threads[e.conversationId]) {
      this.setThread(e.conversationId, (t) => ({
        readByOrg: { ...t.readByOrg, [e.orgId]: Math.max(t.readByOrg[e.orgId] ?? 0, e.seq) },
        myReadSeq: e.userId === this.state.me.userId ? Math.max(t.myReadSeq, e.seq) : t.myReadSeq,
      }));
    }
    if (e.userId === this.state.me.userId) {
      // Read in another tab: clear the badge here too.
      this.set((s) => {
        const conversations = s.conversations.map((c) => (c.id === e.conversationId && e.seq >= c.lastSeq ? { ...c, unread: 0 } : c));
        return { conversations, unreadTotal: conversations.reduce((n, c) => n + c.unread, 0) };
      });
    }
  }

  private onTyping(e: { conversationId: string; userId: string; name: string }) {
    this.set((s) => {
      const list = (s.typing[e.conversationId] ?? []).filter((x) => x.userId !== e.userId);
      return { typing: { ...s.typing, [e.conversationId]: [...list, { userId: e.userId, name: e.name, until: Date.now() + TYPING_SHOW_MS }] } };
    });
  }

  private onPresence(e: { orgIds: string[] }) {
    // Re-check presence for loaded threads that involve one of these organizations.
    for (const [id, t] of Object.entries(this.state.threads)) {
      if (t.conversation?.orgs.some((o) => e.orgIds.includes(o.id))) void this.loadPresence(id);
    }
  }
}
