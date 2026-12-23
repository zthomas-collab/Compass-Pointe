import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { BarcodeForm, CountForm, ItemForm, MoveForm, ReceiveForm, WriteOffForm } from "@/components/inventory-forms";
import { dayText, ITEM_CATEGORY_LABELS, LEDGER_LABELS, whenText } from "@/lib/inventory";
import { AppError } from "@/server/errors";
import { getItem } from "@/server/modules/inventory";
import { loadAccess, loadChoices, NoAccess, NoSites } from "../access";
import { addBarcodeAction, archiveItemAction, lotAction, receiveStockAction, removeBarcodeAction, updateItemAction } from "../actions";

export const metadata: Metadata = { title: "Inventory item", robots: { index: false } };
export const dynamic = "force-dynamic";

const summary = "cursor-pointer py-2 font-semibold text-brand underline";

/** One item for managers: receive, count, write off and move its stock, and see its latest history. */
export default async function ItemPage({ params, searchParams }: { params: Promise<{ orgId: string; itemId: string }>; searchParams: Promise<{ created?: string }> }) {
  const [{ orgId, itemId }, { created }] = await Promise.all([params, searchParams]);
  const { user, db, org, level } = await loadAccess(orgId);
  if (level !== "MANAGER") return <NoAccess orgId={orgId} isAdmin={org.role === "ORG_ADMIN"} level={level} />;
  let item;
  try {
    item = await getItem(db, user.id, orgId, itemId);
  } catch (err) {
    if (err instanceof AppError && err.code === "NOT_FOUND") notFound();
    throw err;
  }
  const { sites, events } = await loadChoices(orgId, user.id);
  const usable = item.lots.filter((l) => !l.expired).reduce((n, l) => n + l.onHand, 0);
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href={`/dashboard/orgs/${orgId}/inventory`} className="text-sm text-brand underline">← Inventory</Link>
      {created && item.history.length === 0 && <p role="status" className="mt-3 rounded-md bg-ok-bg p-3 text-sm text-ok">Item added. Now receive its first stock below.</p>}
      <h1 className="mt-2 text-2xl font-bold">{item.name}</h1>
      <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted">
        <span className="text-base font-semibold text-ink">{usable.toLocaleString("en-US")} {item.unit} on hand</span>
        <span className="badge tone-muted">{ITEM_CATEGORY_LABELS[item.category]}</span>
        {usable <= item.lowStockThreshold && item.lowStockThreshold > 0 && <span className="badge tone-warn">Low stock</span>}
        {item.archived && <span className="badge tone-muted">Archived</span>}
      </p>

      {!item.archived && (
        <section className="card mt-4 p-4" aria-labelledby="receive">
          <h2 id="receive" className="mb-3 text-xl">Receive stock</h2>
          {sites.length ? <ReceiveForm action={receiveStockAction.bind(null, orgId, itemId)} sites={sites} events={events} unit={item.unit} /> : <NoSites orgId={orgId} />}
        </section>
      )}

      <section className="card mt-4 p-4" aria-labelledby="stock">
        <h2 id="stock" className="text-xl">Stock by site and lot</h2>
        {item.lots.length === 0 ? <p className="mt-2 text-sm text-muted">None on hand.</p> : (
          <ul className="mt-2 divide-y divide-line">
            {item.lots.map((l) => (
              <li key={l.id} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">{l.siteName}</span>
                  {l.expired && <span className="badge tone-bad">Expired: not handed out</span>}
                  <span className="ml-auto font-semibold tabular-nums">{l.onHand.toLocaleString("en-US")} <span className="text-sm font-normal text-muted">{item.unit}</span></span>
                </div>
                <p className="text-sm text-muted">
                  {[l.expirationDate ? `Expires ${dayText(l.expirationDate)}` : "No expiration date", l.lotNumber && `Lot ${l.lotNumber}`, l.donorSource && `From ${l.donorSource}`].filter(Boolean).join(" · ")}
                </p>
                <details><summary className={summary}>Count, write off or move</summary>
                  <div className="mt-2 grid items-start gap-6 sm:grid-cols-3">
                    <CountForm action={lotAction.bind(null, orgId, itemId, l.id, "count")} onHand={l.onHand} unit={item.unit} />
                    <WriteOffForm action={lotAction.bind(null, orgId, itemId, l.id, "writeOff")} onHand={l.onHand} unit={item.unit} />
                    {sites.some((s) => s.id !== l.siteId)
                      ? <MoveForm action={lotAction.bind(null, orgId, itemId, l.id, "move")} onHand={l.onHand} unit={item.unit} sites={sites.filter((s) => s.id !== l.siteId)} />
                      : <p className="text-sm text-muted">Add a second site to move stock between sites.</p>}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card mt-4 p-4" aria-labelledby="barcodes">
        <h2 id="barcodes" className="text-xl">Barcodes ({item.barcodes.length})</h2>
        <ul className="mt-2 divide-y divide-line">
          {item.barcodes.map((b) => (
            <li key={b.barcode} className="flex flex-wrap items-center gap-3 py-3">
              <span className="font-mono break-all">{b.barcode}</span>
              <span className="text-sm text-muted">one {b.label} = {b.units} {item.unit}</span>
              <span className="ml-auto"><ActionForm action={removeBarcodeAction.bind(null, orgId, itemId, b.barcode)} submit="Remove" confirm={`Remove barcode ${b.barcode}?`} /></span>
            </li>
          ))}
        </ul>
        <div className="mt-3"><BarcodeForm action={addBarcodeAction.bind(null, orgId, itemId)} unit={item.unit} /></div>
      </section>

      <section className="card mt-4 p-4" aria-labelledby="details">
        <h2 id="details" className="mb-3 text-xl">Item details</h2>
        <ItemForm action={updateItemAction.bind(null, orgId, itemId)} item={item} />
        <div className="mt-6 border-t border-line pt-4">
          <ActionForm key={String(item.archived)} action={archiveItemAction.bind(null, orgId, itemId, !item.archived)} submit={item.archived ? "Restore item" : "Archive item"} />
        </div>
      </section>

      <section className="card mt-4 p-4" aria-labelledby="history">
        <h2 id="history" className="text-xl">History</h2>
        <p className="mt-1 text-sm text-muted">The latest 50 changes. Records can&apos;t be edited or deleted.</p>
        {item.history.length === 0 ? <p className="mt-2 text-sm text-muted">Nothing recorded yet.</p> : (
          <ul className="mt-2 divide-y divide-line">
            {item.history.map((h) => (
              <li key={h.id} className="flex flex-wrap items-baseline gap-x-3 py-3">
                <span className="font-semibold tabular-nums">{h.quantity > 0 ? "+" : "−"}{Math.abs(h.quantity).toLocaleString("en-US")}</span>
                <span>{h.reversal ? "Put back" : LEDGER_LABELS[h.type]} · {h.siteName}</span>
                {h.reason && <span className="text-sm break-words text-muted">{h.reason}</span>}
                <span className="ml-auto text-xs text-muted">{h.actorName} · <time dateTime={h.at.toISOString()}>{whenText(h.at)}</time></span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
