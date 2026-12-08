import type { Metadata } from "next";
import Link from "next/link";
import { getDriver } from "@/server/db";
import { AppError } from "@/server/errors";
import { browseListings, EXCHANGE_TYPES, TRADE_CATEGORIES } from "@/server/modules/trading-post";
import { requireUser } from "@/server/session";
import { Timestamp } from "@/components/status";
import { CATEGORY_LABELS, CONDITION_LABELS, EXCHANGE_LABELS, ListingStatusBadge, quantityText } from "@/components/trade-status";

export const metadata: Metadata = { title: "Trading Post", robots: { index: false } };
export const dynamic = "force-dynamic";

type Search = { q?: string; category?: string; exchangeType?: string; state?: string; includePending?: string; page?: string };

/** Nonprofits' resource exchange. Signed-in members of verified nonprofits only. */
export default async function TradingPostPage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await requireUser();
  const sp = await searchParams;
  let r;
  try {
    r = await browseListings(await getDriver(), user.id, sp);
  } catch (err) {
    if (err instanceof AppError && err.code === "FORBIDDEN") {
      return (
        <div className="mx-auto w-full max-w-4xl px-4 py-6">
          <h1 className="text-2xl font-bold">Trading Post</h1>
          <div className="card mt-4 p-4">
            <p>The Trading Post is where verified nonprofits give, trade and claim equipment, supplies, space and volunteer time.</p>
            <p className="mt-2 text-sm text-muted">Your account isn&apos;t a member of a verified nonprofit organization, so you can&apos;t see listings.</p>
            <Link className="btn btn-secondary mt-3" href="/dashboard">Back to dashboard</Link>
          </div>
        </div>
      );
    }
    if (err instanceof AppError && err.code === "VALIDATION") return <p className="mx-auto max-w-3xl px-4 py-6">Check the filter and try again.</p>;
    throw err;
  }
  const q = (over: Record<string, string>) => new URLSearchParams(Object.entries({ ...sp, ...over }).filter(([, v]) => v) as [string, string][]).toString();
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/dashboard" className="text-sm text-brand underline">← Dashboard</Link>
      <h1 className="mt-2 text-2xl font-bold">Trading Post</h1>
      <p className="mt-1 text-sm text-muted">
        Equipment, supplies, space and volunteer time other nonprofits can spare. Send a request; if they accept, you&apos;ll arrange the details in a
        message thread. To post your own, open the Trading Post for your organization from the dashboard.
      </p>
      <form method="get" className="card mt-4 flex flex-wrap items-end gap-3 p-4">
        <label className="field"><span>Search</span>
          <input className="input" type="search" name="q" defaultValue={sp.q ?? ""} maxLength={100} /></label>
        <label className="field"><span>Category</span>
          <select className="input" name="category" defaultValue={sp.category ?? ""}><option value="">Any</option>
            {TRADE_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}</select></label>
        <label className="field"><span>In return</span>
          <select className="input" name="exchangeType" defaultValue={sp.exchangeType ?? ""}><option value="">Any</option>
            {EXCHANGE_TYPES.map((c) => <option key={c} value={c}>{EXCHANGE_LABELS[c]}</option>)}</select></label>
        <label className="field"><span>State</span>
          <input className="input w-20" name="state" defaultValue={sp.state ?? ""} maxLength={2} pattern="[A-Za-z]{2}" /></label>
        <label className="flex items-center gap-2 pb-2 text-sm">
          <input type="checkbox" name="includePending" className="h-5 w-5" defaultChecked={sp.includePending === "on"} />
          <span>Include pending trades</span>
        </label>
        <button className="btn btn-primary" type="submit">Filter</button>
      </form>
      <section className="card mt-4 p-4" aria-label="Listings">
        {r.rows.length === 0 ? (
          <p className="text-sm text-muted">No listings match. Try another category, or clear the search.</p>
        ) : (
          <ul className="divide-y divide-line">
            {r.rows.map((l) => (
              <li key={l.id} className="py-3">
                <Link className="font-semibold text-brand underline" href={`/trading-post/${l.id}`}>{l.title}</Link>{" "}
                <ListingStatusBadge status={l.status} />{" "}
                <span className="badge tone-brand">{EXCHANGE_LABELS[l.exchangeType]}</span>
                {l.mine && <> <span className="badge tone-muted">Your organization</span></>}
                <div className="mt-1 text-sm">
                  {CATEGORY_LABELS[l.category]} · {CONDITION_LABELS[l.condition]} · Quantity {quantityText(l.quantity, l.quantityUnit)} · {l.city}, {l.state}
                  {l.photoCount > 0 && ` · ${l.photoCount} photo${l.photoCount === 1 ? "" : "s"}`}
                </div>
                {l.lookingFor && <div className="mt-1 text-sm text-muted">Looking for: {l.lookingFor}</div>}
                <div className="text-sm text-muted">{l.orgName}</div>
                <Timestamp value={l.createdAt} prefix="Posted" />
              </li>
            ))}
          </ul>
        )}
        <nav className="mt-3 flex justify-between text-sm" aria-label="Pages">
          {r.page > 1 ? <Link className="underline" href={`?${q({ page: String(r.page - 1) })}`}>← Newer</Link> : <span />}
          {r.hasMore && <Link className="underline" href={`?${q({ page: String(r.page + 1) })}`}>Older →</Link>}
        </nav>
      </section>
    </div>
  );
}
