"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { barcodeKey, ITEM_CATEGORY_LABELS, MAX_CHECKOUT_LINES, MAX_CHECKOUT_UNITS, OFFLINE_HOLD_HOURS, whenText } from "@/lib/inventory";
import { dropQueued, parseQueue, QUEUE_EVENT, queueSnapshot, readQueue, saveQueued, sendQueue, takeBack, type QueuedCheckout } from "@/lib/offline-queue";
import type { CatalogItem, CheckoutResult, SyncResult } from "@/server/modules/distributions";
import { BarcodeScan } from "./barcode-scan";

type Cart = Record<string, number>;
type Notice = { tone: "ok" | "warn" | "bad"; text: string; signIn?: boolean };
type Reply<T> = { ok: true; data: T; copy: boolean } | { ok: false; status: number; message: string };

const TONES = { ok: "bg-ok-bg text-ok", warn: "bg-warn-bg text-warn", bad: "bg-bad-bg text-bad" };

/** status 0 means no answer came back, so the server may or may not have done it. `copy` is what public/sw.js kept, not a live answer. */
async function call<T>(url: string, body?: unknown): Promise<Reply<T>> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(20_000),
      ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const json = await res.json();
    return res.ok ? { ok: true, data: json as T, copy: res.headers.has("X-Offline-Copy") } : { ok: false, status: res.status, message: json?.error?.message ?? "Something went wrong." };
  } catch {
    return { ok: false, status: 0, message: "No connection." };
  }
}

const noAnswer = (r: { status: number }) => r.status === 0 || r.status >= 500;
const checkouts = (n: number) => `${n} ${n === 1 ? "checkout" : "checkouts"}`;

function watchQueue(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(QUEUE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(QUEUE_EVENT, onChange);
  };
}
const readSnapshot = () => { try { return queueSnapshot(localStorage); } catch { return "[]"; } };

/** Asks public/sw.js to keep this page for use without a connection. In development the page is always live. */
async function keepPage() {
  if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
  try {
    await navigator.serviceWorker.register("/sw.js", { scope: "/dashboard/" });
    const { active } = await navigator.serviceWorker.ready;
    active?.postMessage({ type: "keep", url: location.href, assets: performance.getEntriesByType("resource").map((e) => e.name) });
    await navigator.storage?.persist?.();
  } catch {
    // Without it the counter still queues checkouts; it just can't be reopened offline.
  }
}

/**
 * Search or scan, build a cart, hand it out. The server decides what is really in stock.
 *
 * Without a connection, checkouts wait on this device and are sent when it is back. Stock shown is then the last known
 * count less what is waiting, so it may be exceeded: the server records the difference for a manager.
 */
export function Counter({ userId, orgId, siteId, eventId, initialItems, canAddStock }: {
  userId: string; orgId: string; siteId: string; eventId: string | null; initialItems: CatalogItem[]; canAddStock: boolean;
}) {
  const [catalog, setCatalog] = useState(initialItems);
  const [offline, setOffline] = useState(false);
  const snapshot = useSyncExternalStore(watchQueue, readSnapshot, () => "[]");
  const [cart, setCart] = useState<Cart>({});
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [size, setSize] = useState("");
  const [zip, setZip] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  /** A checkout was sent and no answer came back. The cart stays locked until the same checkout gets one. */
  const [unsure, setUnsure] = useState(false);
  /** The checkout that Undo takes back: a recorded one by id, or one still waiting on this device by its reference. */
  const [last, setLast] = useState<{ id?: string; ref?: string; units: number } | null>(null);
  const [short, setShort] = useState<Cart | null>(null);
  const pending = useRef<{ ref: string; at: string } | null>(null);
  const syncing = useRef(false);
  const catalogVersion = useRef(0);
  const search = useRef<HTMLInputElement>(null);
  const locked = busy || unsure;
  // Keep handheld keyboard scanners ready without opening a phone keyboard on entry.
  useEffect(() => {
    if (window.matchMedia("(pointer: fine)").matches) search.current?.focus({ preventScroll: true });
  }, []);
  const api = `/api/orgs/${orgId}`;

  useEffect(() => {
    if (!unsure) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsure]);

  const queue = useMemo(() => parseQueue(snapshot), [snapshot]);
  const mine = queue.filter((c) => c.userId === userId);
  const waiting = mine.filter((c) => !c.refused);
  const refused = mine.filter((c) => c.refused);
  const items = useMemo(() => {
    const gone = new Map<string, number>();
    // Refused ones too: those goods have left, though the server's count doesn't know it.
    for (const c of queue) if (c.body.siteId === siteId) for (const l of c.body.lines) gone.set(l.itemId, (gone.get(l.itemId) ?? 0) + l.units);
    return gone.size ? catalog.map((i) => ({ ...i, onHand: Math.max(0, i.onHand - (gone.get(i.id) ?? 0)) })) : catalog;
  }, [catalog, queue, siteId]);
  const canUndo = last && (last.id || waiting.some((c) => c.body.clientRef === last.ref && !c.tried));

  /** Loads the stock. False when the server did not answer. */
  async function refresh(): Promise<Reply<unknown>> {
    const version = ++catalogVersion.current;
    const r = await call<{ items: CatalogItem[] }>(`${api}/inventory/catalog?siteId=${siteId}`);
    // A late catalog response must not override a newer refresh or an offline event.
    if (version !== catalogVersion.current) return { ok: false, status: 0, message: "Refresh superseded." };
    if (r.ok) setCatalog(r.data.items);
    const live = r.ok ? !r.copy : !noAnswer(r);
    setOffline(!live);
    return live ? r : { ok: false, status: 0, message: "No connection." };
  }

  /** Checks the connection with a harmless read, then sends what is waiting. */
  async function sync() {
    if (syncing.current) return;
    syncing.current = true;
    try {
      const r = await refresh();
      if (!r.ok) {
        if (r.status === 401) setNotice({ tone: "bad", text: "You're signed out. Sign in on another tab to send what is waiting.", signIn: true });
        return;
      }
      if (!readQueue(localStorage).some((c) => c.userId === userId && !c.refused)) return;
      const sent = await sendQueue(localStorage, userId, (org, body) => call<{ results: SyncResult[] }>(`/api/orgs/${org}/distributions/sync`, body));
      if (sent.failed) {
        if (noAnswer(sent.failed)) setOffline(true);
        else setNotice({ tone: "bad", text: `Not sent yet: ${sent.failed.message}`, signIn: sent.failed.status === 401 });
      } else if (sent.recorded + sent.held + sent.refused > 0) {
        setNotice({
          tone: sent.held + sent.refused ? "warn" : "ok",
          text: [
            sent.recorded && `Sent ${checkouts(sent.recorded)}.`,
            sent.held && `${checkouts(sent.held)} older than ${OFFLINE_HOLD_HOURS} hours: an inventory manager has to accept ${sent.held === 1 ? "it" : "them"}.`,
            sent.refused && `${checkouts(sent.refused)} could not be recorded. See below.`,
          ].filter(Boolean).join(" "),
        });
        void keepPage();
      }
      await refresh();
    } catch {
      // Storage is blocked: nothing can be waiting.
    } finally {
      syncing.current = false;
    }
  }
  const syncNow = useRef(sync);
  useEffect(() => { syncNow.current = sync; });
  useEffect(() => {
    void keepPage();
    const first = setTimeout(() => void syncNow.current(), 0);
    const on = () => void syncNow.current();
    const off = () => {
      catalogVersion.current++;
      setOffline(true);
    };
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { clearTimeout(first); window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);
  const retry = offline || waiting.length > 0;
  useEffect(() => {
    if (!retry) return;
    const timer = setInterval(() => void syncNow.current(), 15_000);
    return () => clearInterval(timer);
  }, [retry]);

  const byId = new Map(items.map((i) => [i.id, i]));
  const lines = Object.entries(cart).filter(([id]) => byId.has(id));
  const total = lines.reduce((n, [, u]) => n + u, 0);
  const text = q.trim().toLowerCase();
  const visible = items.filter((i) => (!category || i.category === category)
    && (!text || i.name.toLowerCase().includes(text) || i.sku?.toLowerCase() === text || i.barcodes.some((b) => barcodeKey(b.barcode) === barcodeKey(text))));
  const categories = [...new Set(items.map((i) => i.category))];

  function setUnits(item: CatalogItem, units: number) {
    // Offline the count is only the last known one, and the goods are in front of the person.
    const max = offline ? MAX_CHECKOUT_UNITS : Math.min(item.onHand, MAX_CHECKOUT_UNITS);
    const n = Math.max(0, Math.min(units, max));
    if (n > 0 && !(item.id in cart) && lines.length >= MAX_CHECKOUT_LINES) {
      return setNotice({ tone: "warn", text: `A checkout holds ${MAX_CHECKOUT_LINES} different items. Hand these out first.` });
    }
    setShort(null);
    setLast(null);
    setCart((c) => {
      const next = { ...c };
      if (n > 0) next[item.id] = n;
      else delete next[item.id];
      return next;
    });
    if (offline && n > item.onHand) setNotice({ tone: "warn", text: `${item.name}: ${n} in the cart, more than the last count of ${item.onHand}. A manager will be asked to check.` });
    else if (item.onHand === 0) setNotice({ tone: "warn", text: `${item.name} is out of stock here.` });
    else if (units > max) setNotice({ tone: "warn", text: `Only ${max} ${item.unit} of ${item.name} here.` });
    else setNotice(n > 0 ? { tone: "ok", text: `${item.name}: ${n} in the cart.` } : null);
  }

  /** Enter in the search box (handheld scanners type the code and press Enter), or a code from the camera. */
  function enterCode(typed: string) {
    const text = typed.trim().toLowerCase();
    if (locked || !text) return;
    let item: CatalogItem | undefined;
    let add = 1;
    for (const i of items) {
      const b = i.barcodes.find((x) => barcodeKey(x.barcode) === barcodeKey(text));
      if (b) { item = i; add = b.units; break; }
    }
    item ??= items.find((i) => i.sku?.toLowerCase() === text) ?? (typed === q && visible.length === 1 ? visible[0] : undefined);
    if (!item) return setNotice({ tone: "bad", text: typed === q && visible.length ? "More than one item matches. Tap the right one." : `Nothing matches "${typed.trim()}".` });
    setUnits(item, (cart[item.id] ?? 0) + add);
    setQ("");
  }

  function emptyCart() {
    pending.current = null;
    setUnsure(false);
    setCart({});
    setSize("");
    setZip("");
    setShort(null);
    // Ready for the next scan at a desk; on a phone this would open the keyboard.
    if (window.matchMedia("(pointer: fine)").matches) search.current?.focus();
  }

  /** Keeps a checkout on this device until it can be sent. False when the device can't. */
  function keepForLater(entry: QueuedCheckout): boolean {
    let saved = false;
    try { saved = saveQueued(localStorage, entry); } catch { /* storage is blocked */ }
    if (!saved) return false;
    setLast({ ref: entry.body.clientRef, units: total });
    setNotice({ tone: "ok", text: `Saved on this device: ${total} handed out. It is sent when the connection is back.` });
    emptyCart();
    return true;
  }

  async function handOut(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !total) return;
    pending.current ??= { ref: crypto.randomUUID(), at: new Date().toISOString() };
    const body = {
      clientRef: pending.current.ref, siteId, eventId,
      household: { size: size ? Number(size) : null, zip: zip || null },
      lines: lines.map(([itemId, units]) => ({ itemId, units })),
    };
    const entry = { userId, orgId, body: { ...body, occurredAt: pending.current.at } };
    // `unsure` means an earlier try may have reached the server, so it must not look unsent.
    if (offline && keepForLater({ ...entry, tried: unsure })) return;
    setBusy(true);
    setNotice(null);
    const r = await call<CheckoutResult>(`${api}/distributions`, body);
    setBusy(false);
    if (!r.ok) {
      if (noAnswer(r)) {
        setOffline(true);
        if (keepForLater({ ...entry, tried: true })) return;
        setUnsure(true);
        setNotice({ tone: "bad", text: "No answer from the server, so we can't tell if this was recorded. Try again: it won't be counted twice." });
      } else if (r.status === 401) setNotice({ tone: "bad", text: "You're signed out. Sign in on another tab, then try again here.", signIn: true });
      else if (r.status === 429) setNotice({ tone: "warn", text: r.message });
      else {
        // A clear no: nothing was recorded, so the next try is a new checkout.
        pending.current = null;
        setUnsure(false);
        setNotice({ tone: "bad", text: r.message });
      }
      return;
    }
    if (r.data.status === "SHORT") {
      pending.current = null;
      setUnsure(false);
      setShort(Object.fromEntries(r.data.lines.map((l) => [l.itemId, l.available])));
      setNotice({
        tone: "warn",
        text: `Nothing was handed out: stock changed. ${r.data.lines.map((l) => `${byId.get(l.itemId)?.name ?? "An item"}: ${l.available} left, ${l.requested} asked for`).join("; ")}.`,
      });
    } else {
      setLast({ id: r.data.distributionId, units: total });
      setNotice({ tone: "ok", text: `Recorded: ${total} handed out.` });
      emptyCart();
    }
    await refresh();
  }

  async function undo() {
    if (!last || busy) return;
    if (last.ref) {
      setLast(null);
      const back = await takeBack(localStorage, last.ref);
      return setNotice(back ? { tone: "ok", text: `Undone: ${last.units} put back.` } : { tone: "warn", text: "This checkout was just sent. Undo it on the Checkouts page." });
    }
    setBusy(true);
    const r = await call(`${api}/distributions/${last.id}/void`, { reason: "Undone at the counter" });
    setBusy(false);
    if (!r.ok) return setNotice({ tone: "bad", text: r.status === 0 ? "No connection. Try Undo again, or check the Checkouts page." : r.message });
    setLast(null);
    setNotice({ tone: "ok", text: `Undone: ${last.units} put back.` });
    await refresh();
  }

  function useWhatsLeft() {
    setCart((c) => Object.fromEntries(Object.entries(c).map(([id, n]) => [id, short && id in short ? short[id] : n]).filter(([, n]) => Number(n) > 0)));
    setShort(null);
    setNotice(null);
  }

  if (items.length === 0 && !queue.length && !notice && !offline) {
    return (
      <p className="card mt-4 p-4">
        No items yet. {canAddStock ? <Link className="text-brand underline" href={`/dashboard/orgs/${orgId}/inventory`}>Add your stock</Link> : "Ask an inventory manager to add your stock."}
      </p>
    );
  }

  return (
    <div className="counter mt-3 grid gap-4 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
      {/* Always present, so a message never pushes the items down under someone's finger. */}
      <div className={`sticky top-2 z-20 flex min-h-14 flex-wrap items-center gap-3 rounded-md px-3 py-1 text-sm shadow-sm lg:col-span-2 ${notice ? TONES[notice.tone] : "bg-neutral-bg"}`}>
        <span className="flex flex-wrap gap-1">
          {offline ? <span className="badge tone-warn">Offline</span> : <span className="badge tone-ok">Online</span>}
          {waiting.length > 0 && <span className="badge tone-warn">{waiting.length} waiting to send</span>}
        </span>
        <p role="status" className="min-w-0 flex-1 basis-48">{notice?.text ?? "Tap an item or scan it to start."}</p>
        {notice?.signIn && <a className="btn btn-secondary" href="/signin" target="_blank" rel="noopener">Sign in</a>}
        {canUndo && <button type="button" className="btn btn-secondary" onClick={undo} disabled={busy}>Undo</button>}
        {short && <button type="button" className="btn btn-secondary" onClick={useWhatsLeft}>Use what&apos;s left</button>}
      </div>
      {refused.length > 0 && (
        <section className="card p-4 lg:col-span-2" aria-labelledby="refused">
          <h2 id="refused" className="text-xl">Not recorded ({refused.length})</h2>
          <p className="mt-1 text-sm text-muted">Tell an inventory manager what was handed out, then remove it here.</p>
          <ul className="divide-y divide-line">
            {refused.map((c) => (
              <li key={c.body.clientRef} className="flex flex-wrap items-center gap-2 py-3 text-sm">
                <div className="min-w-0 flex-1 basis-48">
                  <strong>{whenText(c.body.occurredAt)}</strong>: {c.body.lines.map((l) => `${l.units} ${byId.get(l.itemId)?.name ?? "of an unknown item"}`).join(", ")}
                  <p className="text-bad">{c.refused}</p>
                </div>
                <button type="button" className="btn btn-danger" onClick={() => { if (window.confirm("Remove this checkout from the device? It was not recorded, so the count here goes back up until a manager corrects it.")) dropQueued(localStorage, c.body.clientRef); }}>Remove</button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {queue.length > mine.length && (
        <p className="rounded-md bg-warn-bg p-3 text-sm text-warn lg:col-span-2">
          {checkouts(queue.length - mine.length)} made by someone else on this device {queue.length - mine.length === 1 ? "is" : "are"} waiting. They can only be sent after that person signs in here.
        </p>
      )}
      <section aria-label="Items" className="min-w-0">
        <form onSubmit={(e) => { e.preventDefault(); enterCode(q); }} className="card flex flex-wrap items-end gap-3 p-4">
          <label className="field min-w-0 flex-1 basis-56"><span>Scan or search</span>
            <input ref={search} className="input" type="search" placeholder="Name, SKU or barcode" value={q} onChange={(e) => setQ(e.target.value)} disabled={locked} autoComplete="off" enterKeyHint="done" /></label>
          <BarcodeScan disabled={locked} onCode={enterCode} />
          <label className="field min-w-0"><span>Category</span>
            <select className="input" value={category} onChange={(e) => setCategory(e.target.value)}>
              <option value="">All</option>
              {categories.map((c) => <option key={c} value={c}>{ITEM_CATEGORY_LABELS[c]}</option>)}
            </select></label>
        </form>
        <ul className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {visible.map((i) => (
            <li key={i.id}>
              <button type="button" disabled={locked || (i.onHand === 0 && !offline)} onClick={() => setUnits(i, (cart[i.id] ?? 0) + 1)}
                data-selected={Boolean(cart[i.id])}
                aria-label={`Add ${i.name}, ${i.onHand} ${i.unit} ${offline ? "at last count" : "available"}, ${cart[i.id] ?? 0} in cart`}
                className={`stock-tile flex h-full min-h-28 w-full cursor-pointer flex-col items-start gap-1 rounded-lg border p-3 text-left hover:bg-soft disabled:cursor-not-allowed disabled:opacity-60 ${cart[i.id] ? "border-brand bg-soft" : "border-line bg-surface"}`}>
                <span className="font-semibold break-words">{i.name}</span>
                <span className="text-sm text-muted">{i.onHand.toLocaleString("en-US")} {i.unit}{offline && " at last count"}</span>
                <span className="mt-auto flex flex-wrap gap-1">
                  {i.onHand === 0 ? <span className="badge tone-bad">Out of stock</span> : i.low && <span className="badge tone-warn">Low stock</span>}
                  {cart[i.id] > 0 && <span className="badge tone-brand">{cart[i.id]} in cart</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {visible.length === 0 && <p className="mt-3 text-sm text-muted">{items.length ? "No matching items. Try a different name or category." : "No items in the current catalog."}</p>}
        {total > 0 && (
          <div className="sticky bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-10 mt-4 grid lg:hidden"><a href="#cart" className="btn btn-primary text-lg">Review cart ({total})</a></div>
        )}
      </section>

      <form onSubmit={handOut} id="cart" className="card grid min-w-0 scroll-mt-24 gap-4 p-4 lg:sticky lg:top-24" aria-labelledby="cart-title">
        <h2 id="cart-title" className="text-xl">Cart ({total})</h2>
        {lines.length === 0 ? <p className="text-sm text-muted">Nothing in the cart.</p> : (
          <ul className="divide-y divide-line">
            {lines.map(([id, n]) => {
              const i = byId.get(id)!;
              return (
                <li key={id} className="grid gap-2 py-3">
                  <span className="font-semibold break-words">{i.name} <span className="text-sm font-normal text-muted">{i.unit}</span></span>
                  <span className="flex flex-wrap items-center gap-2">
                    <button type="button" className="btn btn-secondary min-w-12" disabled={locked} onClick={() => setUnits(i, n - 1)} aria-label={`One less ${i.name}`}>−</button>
                    <input className="input min-w-0 text-center tabular-nums" inputMode="numeric" disabled={locked} value={n} aria-label={`Quantity of ${i.name}`}
                      onFocus={(e) => e.target.select()} onChange={(e) => { const v = Number(e.target.value); if (Number.isInteger(v) && v > 0) setUnits(i, v); }} />
                    <button type="button" className="btn btn-secondary min-w-12" disabled={locked || (n >= i.onHand && !offline)} onClick={() => setUnits(i, n + 1)} aria-label={`One more ${i.name}`}>+</button>
                    <button type="button" className="ml-auto min-h-11 cursor-pointer px-2 text-sm text-brand underline" disabled={locked} onClick={() => setUnits(i, 0)} aria-label={`Remove ${i.name}`}>Remove</button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        <fieldset className="grid min-w-0 grid-cols-2 gap-3" disabled={locked}>
          <legend className="mb-1 text-sm text-muted">Household (optional). Don&apos;t record names.</legend>
          <label className="field"><span>People</span>
            <input className="input" type="number" min={1} max={30} step={1} inputMode="numeric" value={size} onChange={(e) => setSize(e.target.value)} autoComplete="off" /></label>
          <label className="field"><span>ZIP code</span>
            <input className="input" inputMode="numeric" pattern="[0-9]{5}" maxLength={5} title="5 digits" value={zip} onChange={(e) => setZip(e.target.value)} autoComplete="off" /></label>
        </fieldset>
        <button type="submit" className={`btn ${unsure ? "btn-attention" : "btn-primary"} text-lg`} disabled={busy || total === 0} aria-busy={busy}>
          {busy ? "Working…" : unsure ? "Try again" : total ? `Hand out ${total}` : "Hand out"}
        </button>
      </form>
    </div>
  );
}
