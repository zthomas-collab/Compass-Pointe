import type { Metadata } from "next";
import Link from "next/link";
import { whenText } from "@/lib/inventory";
import { getDriver } from "@/server/db";
import { getMetrics, type Metrics } from "@/server/modules/metrics";
import { requireUser } from "@/server/session";
import { CoverList, EventFilter, gateMetricsError, UnitTotals, VisitTotals } from "../../parts";

export const metadata: Metadata = { title: "Partner supplies", robots: { index: false } };
export const dynamic = "force-dynamic";

/** One partner's supplies, read only. Each view is audited, so this page does not refresh itself. */
export default async function PartnerMetricsPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<{ event?: string }> }) {
  const [user, { orgId }, { event }] = await Promise.all([requireUser(), params, searchParams]);
  let m: Metrics;
  try {
    m = await getMetrics(await getDriver(), user.id, { org: orgId, event });
  } catch (err) {
    return gateMetricsError(err);
  }
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/admin/metrics" className="text-sm text-brand underline">← Headquarters picture</Link>
      <h1 className="mt-2 text-2xl font-bold break-words">{m.org!.name}</h1>
      <p className="mt-1 text-sm text-muted">Supplies and household visits as of {whenText(m.asOf)}. You can look but not change anything. Views are recorded.</p>
      <EventFilter metrics={m} />
      <section className="card mt-4 p-4" aria-labelledby="visits">
        <h2 id="visits" className="text-xl">Household visits: {m.eventName}</h2>
        <VisitTotals visits={m.visits} />
      </section>
      <section className="card mt-4 p-4" aria-labelledby="supplies">
        <h2 id="supplies" className="text-xl">Supplies: {m.eventName}</h2>
        <UnitTotals totals={m.totals} />
      </section>
      <section className="card mt-4 p-4" aria-labelledby="cover">
        <h2 id="cover" className="text-xl">Cover at each site ({m.cover.length})</h2>
        <p className="mt-1 text-sm text-muted">What is on hand divided by what went out per hour over the last 48 hours.</p>
        {m.cover.length === 0 ? <p className="mt-2 text-sm text-muted">Nothing on hand and nothing handed out lately.</p> : <CoverList rows={m.cover} />}
      </section>
    </div>
  );
}
