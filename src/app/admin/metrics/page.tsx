import type { Metadata } from "next";
import Link from "next/link";
import { ITEM_CATEGORY_LABELS, whenText, type ItemCategory } from "@/lib/inventory";
import { count, peopleText, unitsText } from "@/lib/metrics";
import { getDriver } from "@/server/db";
import { getMetrics, isShort, type Metrics, type UnitTotal } from "@/server/modules/metrics";
import { requireUser } from "@/server/session";
import { AutoRefresh } from "./auto-refresh";
import { CoverList, EventFilter, Figures, gateMetricsError, UnitTotals, VisitTotals } from "./parts";

export const metadata: Metadata = { title: "Headquarters picture", robots: { index: false } };
export const dynamic = "force-dynamic";

const MAX_SHORT = 50;
const units = (totals: UnitTotal[], key: "distributed" | "onHand") =>
  unitsText(totals.map((t) => ({ ...t, units: t[key] })), (c) => ITEM_CATEGORY_LABELS[c as ItemCategory]) || "Nothing";

/** Every organization's stock, burn rate and visits, for platform administrators. */
export default async function MetricsPage({ searchParams }: { searchParams: Promise<{ event?: string }> }) {
  const [user, { event }] = await Promise.all([requireUser(), searchParams]);
  let m: Metrics;
  try {
    m = await getMetrics(await getDriver(), user.id, { event });
  } catch (err) {
    return gateMetricsError(err);
  }
  const short = m.cover.filter(isShort);
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/admin" className="text-sm text-brand underline">← Administration</Link>
      <h1 className="mt-2 text-2xl font-bold">Headquarters picture</h1>
      <p className="mt-1 text-sm text-muted">Every organization&apos;s supplies and household visits, added up from the stock ledger. As of {whenText(m.asOf)}.</p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <Link className="btn btn-secondary" href="/admin/sitreps">Situation reports</Link>
        <AutoRefresh />
      </div>
      <EventFilter metrics={m} />

      <section className="card mt-4 p-4" aria-labelledby="visits">
        <h2 id="visits" className="text-xl">Household visits: {m.eventName}</h2>
        <VisitTotals visits={m.visits} />
      </section>

      <section className="card mt-4 p-4" aria-labelledby="short">
        <h2 id="short" className="text-xl">Under 48 hours of cover ({count(short.length)})</h2>
        <p className="mt-1 text-sm text-muted">Cover is what is on hand divided by what went out per hour over the last 48 hours, at each site.</p>
        {short.length === 0 ? <p className="mt-2 text-sm">Nothing is running short.</p> : <CoverList rows={short.slice(0, MAX_SHORT)} org />}
        {short.length > MAX_SHORT && <p className="mt-2 text-sm text-muted">Showing the {MAX_SHORT} shortest of {count(short.length)}. Open a partner below to see all of theirs.</p>}
      </section>

      <section className="card mt-4 p-4" aria-labelledby="supplies">
        <h2 id="supplies" className="text-xl">Supplies: {m.eventName}</h2>
        <p className="mt-1 text-sm text-muted">On hand also reflects counts and write-offs, so it is not always received minus handed out.</p>
        <UnitTotals totals={m.totals} />
      </section>

      <section className="card mt-4 p-4" aria-labelledby="partners">
        <h2 id="partners" className="text-xl">Partners ({m.partners.length})</h2>
        <p className="mt-1 text-sm text-muted">Organizations that keep stock here. In good supply: above its low stock level, with no site under 48 hours of cover.</p>
        {m.partners.length === 0 ? <p className="mt-2 text-sm text-muted">No organization keeps stock here yet.</p> : (
          <ul className="mt-2 divide-y divide-line">
            {m.partners.map((p) => (
              <li key={p.orgId} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  {/* Each visit is audited, so the page must not be loaded ahead of a click. */}
                  <Link prefetch={false} className="min-w-0 font-semibold text-brand underline break-words"
                    href={`/admin/metrics/orgs/${p.orgId}${m.event === "all" ? "" : `?event=${m.event}`}`}>{p.name}</Link>
                  {p.status !== "APPROVED" && <span className="badge tone-muted">Not active</span>}
                  {p.short > 0 && <span className="badge tone-warn">{p.short} under 48 hours</span>}
                </div>
                <Figures rows={[["Household visits", count(p.visits)], ["Items in good supply", `${p.healthy} of ${p.items}`]]} />
                <p className="mt-1 text-sm break-words"><span className="text-muted">Handed out:</span> {units(p.totals, "distributed")}</p>
                <p className="text-sm break-words"><span className="text-muted">On hand:</span> {units(p.totals, "onHand")}</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      {m.event === "all" && (
        <section className="card mt-4 p-4" aria-labelledby="events">
          <h2 id="events" className="text-xl">Disasters</h2>
          {m.byEvent.length === 0 ? <p className="mt-2 text-sm text-muted">No activity recorded yet.</p> : (
            <ul className="mt-2 divide-y divide-line">
              {m.byEvent.map((e) => (
                <li key={e.id ?? "none"} className="py-3">
                  <h3 className="font-semibold break-words">{e.name} {e.status === "CLOSED" && <span className="badge tone-muted">Closed</span>}</h3>
                  <Figures rows={[["Household visits", count(e.visits)], ["People reached", peopleText(e.people)]]} />
                  <UnitTotals totals={e.totals} stock={false} />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
