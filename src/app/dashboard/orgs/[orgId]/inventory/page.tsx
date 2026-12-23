import type { Metadata } from "next";
import Link from "next/link";
import { ITEM_CATEGORIES, ITEM_CATEGORY_LABELS } from "@/lib/inventory";
import { AppError } from "@/server/errors";
import { listReview } from "@/server/modules/distributions";
import { listInventory } from "@/server/modules/inventory";
import { loadAccess, NoAccess } from "./access";
import { NeedsReview } from "./review";

export const metadata: Metadata = { title: "Inventory", robots: { index: false } };
export const dynamic = "force-dynamic";

type Search = { q?: string; category?: string; show?: string };

/** An organization's stock across its sites. Counters look; managers can open and change items. */
export default async function InventoryPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<Search> }) {
  const [{ orgId }, sp] = await Promise.all([params, searchParams]);
  const { user, db, org, level } = await loadAccess(orgId);
  if (!level) return <NoAccess orgId={orgId} isAdmin={org.role === "ORG_ADMIN"} level={level} />;
  let items;
  try {
    items = await listInventory(db, user.id, orgId, sp);
  } catch (err) {
    if (err instanceof AppError && err.code === "VALIDATION") return <p className="mx-auto max-w-4xl px-4 py-6">Check the filter and try again.</p>;
    throw err;
  }
  const manager = level === "MANAGER";
  const review = manager ? await listReview(db, user.id, orgId) : null;
  const base = `/dashboard/orgs/${orgId}`;
  const filtered = Boolean(sp.q || sp.category || sp.show);
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/dashboard" className="text-sm text-brand underline">← Dashboard</Link>
      <h1 className="mt-2 text-2xl font-bold">Inventory: {org.displayName}</h1>
      <p className="mt-1 text-sm text-muted">Totals for all your sites. Expired stock is left out and shown separately.</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Link className="btn btn-primary" href={`${base}/counter`}>Open the counter</Link>
        {manager && <Link className="btn btn-secondary" href={`${base}/inventory/new`}>New item</Link>}
        {manager && <Link className="btn btn-secondary" href={`${base}/inventory/import`}>Import a file</Link>}
        <Link className="btn btn-secondary" href={`${base}/distributions`}>Checkouts</Link>
      </div>
      {review && <NeedsReview orgId={orgId} review={review} />}
      <form method="get" className="card mt-4 flex flex-wrap items-end gap-3 p-4">
        <label className="field min-w-0 flex-1 basis-48"><span>Name, SKU or barcode</span><input className="input" name="q" maxLength={200} defaultValue={sp.q ?? ""} /></label>
        <label className="field"><span>Category</span>
          <select className="input" name="category" defaultValue={sp.category ?? ""}><option value="">Any</option>
            {ITEM_CATEGORIES.map((c) => <option key={c} value={c}>{ITEM_CATEGORY_LABELS[c]}</option>)}</select></label>
        <label className="field"><span>Show</span>
          <select className="input" name="show" defaultValue={sp.show ?? ""}>
            <option value="">All items</option><option value="low">Low stock</option><option value="expiring">Expiring within 30 days or expired</option><option value="archived">Archived</option>
          </select></label>
        <button className="btn btn-primary" type="submit">Filter</button>
      </form>
      <section className="card mt-4 p-4" aria-labelledby="items">
        <h2 id="items" className="text-xl">Items ({items.length})</h2>
        {items.length === 0 ? (
          <p className="mt-2 text-sm text-muted">
            {filtered ? "Nothing matches. Clear the filter to see everything." : manager ? "No items yet. Import a file, or add your first item." : "No items yet. An inventory manager can add them."}
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-line">
            {items.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-2 py-3">
                {manager ? <Link className="font-semibold text-brand underline" href={`${base}/inventory/${i.id}`}>{i.name}</Link> : <span className="font-semibold">{i.name}</span>}
                <span className="badge tone-muted">{ITEM_CATEGORY_LABELS[i.category]}</span>
                {i.onHand === 0 ? <span className="badge tone-bad">Out of stock</span> : i.low && <span className="badge tone-warn">Low stock</span>}
                {i.expiringSoon > 0 && <span className="badge tone-warn">{i.expiringSoon} expiring within 30 days</span>}
                {i.expired > 0 && <span className="badge tone-bad">{i.expired} expired</span>}
                {i.sku && <span className="text-sm text-muted">SKU {i.sku}</span>}
                <span className="ml-auto font-semibold tabular-nums">{i.onHand.toLocaleString("en-US")} <span className="text-sm font-normal text-muted">{i.unit}</span></span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
