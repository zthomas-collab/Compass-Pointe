"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ITEM_CATEGORY_LABELS, MAX_CHECKOUT_LINES, MAX_CHECKOUT_UNITS } from "@/lib/inventory";
import type { CatalogItem, CheckoutResult } from "@/server/modules/distributions";

type Cart = Record<string, number>;
type Notice = { tone: "ok" | "warn" | "bad"; text: string; signIn?: boolean };
type Reply<T> = { ok: true; data: T } | { ok: false; status: number; message: string };

const TONES = { ok: "bg-ok-bg text-ok", warn: "bg-warn-bg text-warn", bad: "bg-bad-bg text-bad" };

/** status 0 means no answer came back, so the server may or may not have done it. */
async function call<T>(url: string, body?: unknown): Promise<Reply<T>> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(20_000),
      ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const json = await res.json();
    return res.ok ? { ok: true, data: json as T } : { ok: false, status: res.status, message: json?.error?.message ?? "Something went wrong." };
  } catch {
    return { ok: false, status: 0, message: "No connection." };
  }
}

/** Search or scan, build a cart, hand it out. The server decides what is really in stock. */
export function Counter({ orgId, siteId, eventId, initialItems, canAddStock }: {
  orgId: string; siteId: string; eventId: string | null; initialItems: CatalogItem[]; canAddStock: boolean;
}) {
  const [items, setItems] = useState(initialItems);
  const [cart, setCart] = useState<Cart>({});
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [size, setSize] = useState("");
  const [zip, setZip] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  /** A checkout was sent and no answer came back. The cart stays locked until the same checkout gets one. */
  const [unsure, setUnsure] = useState(false);
  const [last, setLast] = useState<{ id: string; units: number } | null>(null);
  const [short, setShort] = useState<Cart | null>(null);
  const clientRef = useRef<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const locked = busy || unsure;
  const api = `/api/orgs/${orgId}`;

  useEffect(() => {
    if (!unsure) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsure]);

  const byId = new Map(items.map((i) => [i.id, i]));
  const lines = Object.entries(cart).filter(([id]) => byId.has(id));
  const total = lines.reduce((n, [, u]) => n + u, 0);
  const text = q.trim().toLowerCase();
  const visible = items.filter((i) => (!category || i.category === category)
    && (!text || i.name.toLowerCase().includes(text) || i.sku?.toLowerCase() === text || i.barcodes.some((b) => b.barcode.toLowerCase() === text)));
  const categories = [...new Set(items.map((i) => i.category))];

  function setUnits(item: CatalogItem, units: number) {
    const max = Math.min(item.onHand, MAX_CHECKOUT_UNITS);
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
    if (item.onHand === 0) setNotice({ tone: "warn", text: `${item.name} is out of stock here.` });
    else if (units > max) setNotice({ tone: "warn", text: `Only ${max} ${item.unit} of ${item.name} here.` });
    else setNotice(n > 0 ? { tone: "ok", text: `${item.name}: ${n} in the cart.` } : null);
  }

  /** Enter in the search box. Scanners type the code and press Enter. */
  function enterCode(e: React.FormEvent) {
    e.preventDefault();
    if (locked || !text) return;
    let item: CatalogItem | undefined;
    let add = 1;
    for (const i of items) {
      const b = i.barcodes.find((x) => x.barcode.toLowerCase() === text);
      if (b) { item = i; add = b.units; break; }
    }
    item ??= items.find((i) => i.sku?.toLowerCase() === text) ?? (visible.length === 1 ? visible[0] : undefined);
    if (!item) return setNotice({ tone: "bad", text: visible.length ? "More than one item matches. Tap the right one." : `Nothing matches "${q.trim()}".` });
    setUnits(item, (cart[item.id] ?? 0) + add);
    setQ("");
  }

  async function refresh() {
    const r = await call<{ items: CatalogItem[] }>(`${api}/inventory/catalog?siteId=${siteId}`);
    if (r.ok) setItems(r.data.items);
  }

  async function handOut(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !total) return;
    clientRef.current ??= crypto.randomUUID();
    setBusy(true);
    setNotice(null);
    const r = await call<CheckoutResult>(`${api}/distributions`, {
      clientRef: clientRef.current, siteId, eventId,
      household: { size: size ? Number(size) : null, zip: zip || null },
      lines: lines.map(([itemId, units]) => ({ itemId, units })),
    });
    setBusy(false);
    if (!r.ok) {
      if (r.status === 0 || r.status >= 500) {
        setUnsure(true);
        setNotice({ tone: "bad", text: "No answer from the server, so we can't tell if this was recorded. Try again: it won't be counted twice." });
      } else if (r.status === 401) setNotice({ tone: "bad", text: "You're signed out. Sign in on another tab, then try again here.", signIn: true });
      else if (r.status === 429) setNotice({ tone: "warn", text: r.message });
      else {
        // A clear no: nothing was recorded, so the next try is a new checkout.
        clientRef.current = null;
        setUnsure(false);
        setNotice({ tone: "bad", text: r.message });
      }
      return;
    }
    clientRef.current = null;
    setUnsure(false);
    if (r.data.status === "SHORT") {
      setShort(Object.fromEntries(r.data.lines.map((l) => [l.itemId, l.available])));
      setNotice({
        tone: "warn",
        text: `Nothing was handed out: stock changed. ${r.data.lines.map((l) => `${byId.get(l.itemId)?.name ?? "An item"}: ${l.available} left, ${l.requested} asked for`).join("; ")}.`,
      });
    } else {
      setLast({ id: r.data.distributionId, units: total });
      setNotice({ tone: "ok", text: `Recorded: ${total} handed out.` });
      setCart({});
      setSize("");
      setZip("");
      setShort(null);
      // Ready for the next scan at a desk; on a phone this would open the keyboard.
      if (window.matchMedia("(pointer: fine)").matches) search.current?.focus();
    }
    await refresh();
  }

  async function undo() {
    if (!last || busy) return;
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

  if (items.length === 0) {
    return (
      <p className="card mt-4 p-4">
        No items yet. {canAddStock ? <Link className="text-brand underline" href={`/dashboard/orgs/${orgId}/inventory`}>Add your stock</Link> : "Ask an inventory manager to add your stock."}
      </p>
    );
  }

  return (
    <div className="mt-3 grid gap-4 lg:grid-cols-[1fr_22rem] lg:items-start">
      {/* Always present, so a message never pushes the items down under someone's finger. */}
      <div className={`sticky top-2 z-20 flex min-h-14 flex-wrap items-center gap-3 rounded-md px-3 py-1 text-sm shadow-sm lg:col-span-2 ${notice ? TONES[notice.tone] : "bg-neutral-bg"}`}>
        <p role="status" className="min-w-0 flex-1 basis-48">{notice?.text ?? "Tap an item or scan it to start."}</p>
        {notice?.signIn && <a className="btn btn-secondary" href="/signin" target="_blank" rel="noopener">Sign in</a>}
        {last && <button type="button" className="btn btn-secondary" onClick={undo} disabled={busy}>Undo</button>}
        {short && <button type="button" className="btn btn-secondary" onClick={useWhatsLeft}>Use what&apos;s left</button>}
      </div>
      <section aria-label="Items">
        <form onSubmit={enterCode} className="flex flex-wrap items-end gap-3">
          <label className="field min-w-0 flex-1 basis-56"><span>Scan or search</span>
            <input ref={search} className="input" type="search" value={q} onChange={(e) => setQ(e.target.value)} disabled={locked} autoComplete="off" enterKeyHint="done" autoFocus /></label>
          <label className="field"><span>Category</span>
            <select className="input" value={category} onChange={(e) => setCategory(e.target.value)}>
              <option value="">All</option>
              {categories.map((c) => <option key={c} value={c}>{ITEM_CATEGORY_LABELS[c]}</option>)}
            </select></label>
        </form>
        <ul className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {visible.map((i) => (
            <li key={i.id}>
              <button type="button" disabled={locked || i.onHand === 0} onClick={() => setUnits(i, (cart[i.id] ?? 0) + 1)}
                className={`flex h-full min-h-20 w-full cursor-pointer flex-col items-start gap-1 rounded-lg border p-3 text-left hover:bg-soft disabled:cursor-not-allowed disabled:opacity-60 ${cart[i.id] ? "border-brand bg-soft" : "border-line bg-surface"}`}>
                <span className="font-semibold break-words">{i.name}</span>
                <span className="text-sm text-muted">{i.onHand.toLocaleString("en-US")} {i.unit}</span>
                <span className="mt-auto flex flex-wrap gap-1">
                  {i.onHand === 0 ? <span className="badge tone-bad">Out of stock</span> : i.low && <span className="badge tone-warn">Low stock</span>}
                  {cart[i.id] > 0 && <span className="badge tone-brand">{cart[i.id]} in cart</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {visible.length === 0 && <p className="mt-3 text-sm text-muted">Nothing matches.</p>}
        {total > 0 && (
          <div className="sticky bottom-4 z-10 mt-4 grid lg:hidden"><a href="#cart" className="btn btn-primary text-lg">Review cart ({total})</a></div>
        )}
      </section>

      <form onSubmit={handOut} id="cart" className="card grid scroll-mt-24 gap-4 p-4 lg:sticky lg:top-24" aria-labelledby="cart-title">
        <h2 id="cart-title" className="text-xl">Cart ({total})</h2>
        {lines.length === 0 ? <p className="text-sm text-muted">Nothing in the cart.</p> : (
          <ul className="divide-y divide-line">
            {lines.map(([id, n]) => {
              const i = byId.get(id)!;
              return (
                <li key={id} className="grid gap-2 py-3">
                  <span className="font-semibold break-words">{i.name} <span className="text-sm font-normal text-muted">{i.unit}</span></span>
                  <span className="flex items-center gap-2">
                    <button type="button" className="btn btn-secondary min-w-12" disabled={locked} onClick={() => setUnits(i, n - 1)} aria-label={`One less ${i.name}`}>−</button>
                    <input className="input text-center tabular-nums" inputMode="numeric" disabled={locked} value={n} aria-label={`Quantity of ${i.name}`}
                      onFocus={(e) => e.target.select()} onChange={(e) => { const v = Number(e.target.value); if (Number.isInteger(v) && v > 0) setUnits(i, v); }} />
                    <button type="button" className="btn btn-secondary min-w-12" disabled={locked || n >= i.onHand} onClick={() => setUnits(i, n + 1)} aria-label={`One more ${i.name}`}>+</button>
                    <button type="button" className="ml-auto min-h-11 cursor-pointer px-2 text-sm text-brand underline" disabled={locked} onClick={() => setUnits(i, 0)} aria-label={`Remove ${i.name}`}>Remove</button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        <fieldset className="grid grid-cols-2 gap-3" disabled={locked}>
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
