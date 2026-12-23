import Link from "next/link";
import { ActionForm } from "@/components/action-form";
import { DeclineForm } from "@/components/inventory-forms";
import { OFFLINE_HOLD_HOURS, whenText } from "@/lib/inventory";
import type { ReviewList } from "@/server/modules/distributions";
import { decideHeldAction, shortfallCheckedAction } from "./actions";

/** What offline checkouts left for a manager. Nothing is shown when there is nothing to do. */
export function NeedsReview({ orgId, review }: { orgId: string; review: ReviewList }) {
  const { held, shortfalls } = review;
  if (!held.length && !shortfalls.length) return null;
  return (
    <section className="card mt-4 p-4" aria-labelledby="review">
      <h2 id="review" className="text-xl">Needs review ({held.length + shortfalls.length})</h2>
      {held.length > 0 && (
        <>
          <h3 className="mt-3 font-semibold">Late checkouts</h3>
          <p className="text-sm text-muted">Made offline and sent more than {OFFLINE_HOLD_HOURS} hours later. Stock has not changed yet.</p>
          <ul className="divide-y divide-line">
            {held.map((h) => (
              <li key={h.id} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <time className="font-semibold" dateTime={h.at.toISOString()}>{whenText(h.at)}</time>
                  <span className="text-sm text-muted">{h.siteName} · by {h.recordedBy}</span>
                </div>
                <p className="mt-1 text-sm">{h.lines.map((l) => `${l.units} ${l.unit} ${l.name}`).join(", ")}</p>
                {(h.householdSize || h.householdZip) && (
                  <p className="text-sm text-muted">{[h.householdSize && `Household of ${h.householdSize}`, h.householdZip && `ZIP ${h.householdZip}`].filter(Boolean).join(" · ")}</p>
                )}
                <div className="mt-2"><ActionForm action={decideHeldAction.bind(null, orgId, h.id, "accept")} submit="Accept and record" /></div>
                <details><summary className="cursor-pointer py-2 text-sm font-semibold text-brand underline">Decline</summary>
                  <DeclineForm action={decideHeldAction.bind(null, orgId, h.id, "decline")} /></details>
              </li>
            ))}
          </ul>
        </>
      )}
      {shortfalls.length > 0 && (
        <>
          <h3 className="mt-3 font-semibold">Handed out more than the record had</h3>
          <p className="text-sm text-muted">Recorded offline. Check the shelf, and correct the count on the item if it is wrong.</p>
          <ul className="divide-y divide-line">
            {shortfalls.map((s) => (
              <li key={`${s.distributionId}:${s.itemId}`} className="flex flex-wrap items-center gap-2 py-3">
                <Link className="font-semibold text-brand underline" href={`/dashboard/orgs/${orgId}/inventory/${s.itemId}`}>{s.name}</Link>
                <span className="badge tone-warn">{s.units} {s.unit} short</span>
                <span className="text-sm text-muted">{s.siteName} · {whenText(s.at)} · by {s.recordedBy}</span>
                <div className="ml-auto"><ActionForm action={shortfallCheckedAction.bind(null, orgId, s.distributionId, s.itemId)} submit="Mark as checked" /></div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
