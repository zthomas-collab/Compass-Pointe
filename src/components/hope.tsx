"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

type Msg = { role: "user" | "assistant"; content: string; createdAt?: string };
type Org = { id: string; name: string };

async function call(orgId: string, method: "GET" | "POST" | "DELETE", body?: unknown) {
  const res = await fetch(`/api/orgs/${orgId}/hope`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message ?? "Something went wrong.");
  return json;
}

/** A member's conversation with HOPE for one organization. */
export function HopeChat({ orgId, size }: { orgId: string; size: "dock" | "page" }) {
  const [messages, setMessages] = useState<Msg[] | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    call(orgId, "GET").then((r) => live && setMessages(r.messages), (e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [orgId]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages, busy]);

  async function send(text: string) {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(null);
    setMessages((m) => [...(m ?? []), { role: "user", content: text.trim() }]);
    setDraft("");
    try {
      const r = await call(orgId, "POST", { message: text });
      setMessages((m) => [...(m ?? []), r.reply]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function startOver() {
    if (!confirm("Start a new conversation with HOPE? This clears your chat history. Your organization's saved profile stays.")) return;
    try {
      await call(orgId, "DELETE");
      setMessages([]);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const height = size === "dock" ? "h-[min(22rem,calc(100vh-28rem))] min-h-32" : "min-h-[50vh] max-h-[65vh]";
  return (
    <div className="flex min-h-0 flex-col">
      <div className={`${height} overflow-y-auto p-3`} aria-live="polite" aria-busy={busy}>
        {messages === null && !error && <p className="text-sm text-muted">Loading…</p>}
        {messages?.length === 0 && (
          <div className="grid gap-2 text-sm">
            <p>Hi, I&apos;m <strong>HOPE</strong>, your operations assistant. I can look up your sites, stock, projects and offers, and help with supply runs, volunteer checklists and FEMA documentation.</p>
            <button type="button" className="btn btn-secondary justify-self-start" onClick={() => send("Hi HOPE, let's get started.")} disabled={busy}>
              Get started
            </button>
          </div>
        )}
        <ol className="grid gap-3">
          {messages?.map((m, i) => (
            <li key={i} className={m.role === "user" ? "ml-8 justify-self-end" : "mr-8"}>
              <span className="sr-only">{m.role === "user" ? "You:" : "HOPE:"}</span>
              <div className={`whitespace-pre-wrap rounded-lg px-3 py-2 text-sm ${m.role === "user" ? "bg-brand text-white" : "bg-neutral-bg"}`}>{m.content}</div>
            </li>
          ))}
          {busy && <li className="mr-8 text-sm text-muted">HOPE is looking into it…</li>}
        </ol>
        <div ref={end} />
      </div>
      {error && <p role="alert" className="mx-3 rounded-md bg-bad-bg p-2 text-sm text-bad">{error}</p>}
      <form className="grid gap-2 border-t border-line p-3" onSubmit={(e) => { e.preventDefault(); send(draft); }}>
        <label className="sr-only" htmlFor={`hope-${size}`}>Message HOPE</label>
        <textarea
          id={`hope-${size}`}
          className="input min-h-16"
          value={draft}
          maxLength={4000}
          placeholder="Ask HOPE… (Enter to send, Shift+Enter for a new line)"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(draft); } }}
        />
        <div className="flex items-center justify-between gap-2">
          <button type="button" className="text-sm text-muted underline" onClick={startOver} disabled={busy || !messages?.length}>Start over</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !draft.trim()}>Send</button>
        </div>
        <p className="text-xs text-muted">HOPE can make mistakes. Check official directives with your emergency manager. Life-threatening emergency? Call 911.</p>
      </form>
    </div>
  );
}

/** HOPE button and panel, bottom-left on every page (floated by the root layout), for members of at least one organization. */
export function HopeDock({ orgs }: { orgs: Org[] }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const fromPath = pathname.match(/^\/dashboard\/orgs\/([0-9a-f-]{36})/)?.[1];
  const [picked, setPicked] = useState<string | null>(null);
  const orgId = picked ?? (orgs.some((o) => o.id === fromPath) ? fromPath! : orgs[0]?.id);
  if (!orgId || /\/(hope|counter)$/.test(pathname)) return null;

  return (
    <div className="pointer-events-auto absolute bottom-0 left-3 flex flex-col items-start gap-2">
      {open && (
        <section className="card flex w-[min(24rem,calc(100vw-1.5rem))] flex-col shadow-lg" aria-labelledby="hope-dock-h">
          <div className="flex items-center justify-between gap-2 border-b border-line p-3">
            <h2 id="hope-dock-h" className="text-lg">HOPE</h2>
            <Link href={`/dashboard/orgs/${orgId}/hope`} className="text-sm text-brand underline">Full page</Link>
          </div>
          {orgs.length > 1 && (
            <label className="field border-b border-line px-3 py-2 text-sm">
              <span>Organization</span>
              <select className="input" value={orgId} onChange={(e) => setPicked(e.target.value)}>
                {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
            </label>
          )}
          {/* Keyed so switching organization starts a fresh chat view. */}
          <HopeChat key={orgId} orgId={orgId} size="dock" />
        </section>
      )}
      <button type="button" className="btn btn-primary shadow-lg" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">✦</span> HOPE
      </button>
    </div>
  );
}
