import { notFound } from "next/navigation";
import { ITEM_CATEGORY_LABELS } from "@/lib/inventory";
import { blankShareText, count, coverText, MIN_GROUP, peopleText, rateText } from "@/lib/metrics";
import { AppError } from "@/server/errors";
import { isShort, type Cover, type Metrics, type UnitTotal, type Visits } from "@/server/modules/metrics";
import { gateAdminError } from "../events/gate";
import { EventOptions } from "./event-options";

/** The admin gate, plus 404 for a mistyped organization or disaster in the address. */
export function gateMetricsError(err: unknown): React.ReactNode {
  if (err instanceof AppError && err.code === "VALIDATION") notFound();
  return gateAdminError(err);
}

/** Labelled numbers, two across on a phone. */
export function Figures({ rows }: { rows: [label: string, value: string][] }) {
  return (
    <dl className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
      {rows.map(([label, value]) => (
        <div key={label}><dt className="text-sm text-muted">{label}</dt><dd className="font-semibold tabular-nums">{value}</dd></div>
      ))}
    </dl>
  );
}

/** One row per category and unit of measure. `stock` is false for a disaster, which has no stock of its own. */
export function UnitTotals({ totals, stock = true }: { totals: UnitTotal[]; stock?: boolean }) {
  if (totals.length === 0) return <p className="mt-2 text-sm text-muted">No supplies recorded yet.</p>;
  return (
    <ul className="mt-2 divide-y divide-line">
      {totals.map((t) => (
        <li key={`${t.category} ${t.unit}`} className="py-3">
          <p className="font-semibold break-words">{ITEM_CATEGORY_LABELS[t.category]} <span className="font-normal text-muted">({t.unit})</span></p>
          <Figures rows={[["Received", count(t.received)], ["Handed out", count(t.distributed)],
            ...(stock ? [["On hand", count(t.onHand)], ["Expired", count(t.expired)]] as [string, string][] : [])]} />
        </li>
      ))}
    </ul>
  );
}

export function VisitTotals({ visits }: { visits: Visits }) {
  const blank = blankShareText(visits);
  return (
    <>
      <Figures rows={[["Household visits", count(visits.visits)], ["People reached", peopleText(visits.people)]]} />
      <p className="mt-2 text-sm text-muted">
        One household can visit more than once. People reached adds up household sizes, and is shown from {MIN_GROUP} visits that gave one{blank ? `. ${blank}.` : "."}
      </p>
    </>
  );
}

export function CoverList({ rows, org }: { rows: Cover[]; org?: boolean }) {
  return (
    <ul className="mt-2 divide-y divide-line">
      {rows.map((c) => (
        <li key={`${c.itemId} ${c.siteId}`} className="py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 font-semibold break-words">{c.itemName}</span>
            {c.onHand === 0 ? <span className="badge tone-bad">Out of stock</span> : isShort(c) && <span className="badge tone-warn">Under 48 hours</span>}
          </div>
          <p className="text-sm text-muted break-words">{org ? `${c.orgName} · ` : ""}{c.siteName}</p>
          <Figures rows={[["On hand", `${count(c.onHand)} ${c.unit}`], ["Handed out per hour", rateText(c.perHour)], ["Cover", coverText(c.hours)]]} />
        </li>
      ))}
    </ul>
  );
}

export function EventFilter({ metrics }: { metrics: Metrics }) {
  return (
    <form method="get" className="card mt-4 flex flex-wrap items-end gap-3 p-4">
      <label className="field min-w-0 flex-1 basis-48"><span>Activity</span>
        <EventOptions events={metrics.events} name="event" value={metrics.event} /></label>
      <button className="btn btn-primary" type="submit">Filter</button>
      <p className="basis-full text-sm text-muted">Limits received, handed out and visits. On hand and cover always count all activity.</p>
    </form>
  );
}
