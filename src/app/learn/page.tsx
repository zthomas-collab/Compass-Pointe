import type { Metadata } from "next";
import Link from "next/link";
import { GuidanceNotice } from "@/components/learning-ui";
import { getBrand } from "@/config/brand";
import { LEARNING_CATEGORIES, LEARNING_CATEGORY_LABELS, LEARNING_KIND_LABELS } from "@/lib/learning";
import { getDriver } from "@/server/db";
import { listPublicResources } from "@/server/modules/learning";

export const metadata: Metadata = { title: "Learn" };
export const dynamic = "force-dynamic";

/** Public library of videos and articles. No sign-in. */
export default async function LearnPage({ searchParams }: { searchParams: Promise<{ category?: string; q?: string }> }) {
  const sp = await searchParams;
  const items = await listPublicResources(await getDriver(), sp);
  const filtering = Boolean(sp.q || sp.category);
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <h1 className="text-3xl">Learn</h1>
      <p className="mt-1 text-sm text-muted">Preparedness, recovery and how-to guides from {getBrand().name} and approved organizations. Each one is reviewed before it appears here.</p>
      <form method="get" className="card mt-4 grid gap-3 p-4 sm:grid-cols-[1fr_16rem_auto] sm:items-end">
        <label className="field"><span>Search</span>
          <input className="input" name="q" defaultValue={sp.q ?? ""} maxLength={80} /></label>
        <label className="field"><span>Category</span>
          <select className="input" name="category" defaultValue={sp.category ?? ""}>
            <option value="">All categories</option>
            {LEARNING_CATEGORIES.map((c) => <option key={c} value={c}>{LEARNING_CATEGORY_LABELS[c]}</option>)}
          </select></label>
        <div className="flex gap-2">
          <button className="btn btn-primary" type="submit">Search</button>
          {filtering && <Link className="btn btn-secondary" href="/learn">Clear</Link>}
        </div>
      </form>
      <ul className="mt-5 grid gap-3" aria-label="Videos and articles">
        {items.map((i) => (
          <li key={i.id} className="card p-4">
            <Link className="text-lg font-semibold text-brand underline" href={`/learn/${i.id}`}>{i.title}</Link>
            <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
              <span className="badge tone-brand">{LEARNING_KIND_LABELS[i.kind]}</span>
              <span className="text-muted">{LEARNING_CATEGORY_LABELS[i.category]}{i.orgName && ` · From ${i.orgName}`}</span>
            </p>
            <p className="mt-2 text-sm">{i.description}</p>
          </li>
        ))}
        {items.length === 0 && <li className="text-sm text-muted">{filtering ? "Nothing matches your search." : "Nothing has been published yet."}</li>}
      </ul>
      <GuidanceNotice />
    </div>
  );
}
