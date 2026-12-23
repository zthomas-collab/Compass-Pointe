import type { Metadata } from "next";
import Link from "next/link";
import { VoidForm } from "@/components/inventory-forms";
import { UNDO_MINUTES, whenText } from "@/lib/inventory";
import { AppError } from "@/server/errors";
import { listDistributions } from "@/server/modules/distributions";
import { loadAccess, NoAccess } from "../inventory/access";
import { voidDistributionAction } from "../inventory/actions";

export const metadata: Metadata = { title: "Checkouts", robots: { index: false } };
export const dynamic = "force-dynamic";

/** What was handed out. Managers see every checkout; a counter sees their own. */
export default async function DistributionsPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<{ page?: string }> }) {
  const [{ orgId }, sp] = await Promise.all([params, searchParams]);
  const { user, db, org, level } = await loadAccess(orgId);
  if (!level) return <NoAccess orgId={orgId} isAdmin={org.role === "ORG_ADMIN"} level={level} />;
  let r;
  try {
    r = await listDistributions(db, user.id, orgId, sp);
  } catch (err) {
    if (err instanceof AppError && err.code === "VALIDATION") return <p className="mx-auto max-w-4xl px-4 py-6">That page doesn&apos;t exist.</p>;
    throw err;
  }
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href={`/dashboard/orgs/${orgId}/inventory`} className="text-sm text-brand underline">← Inventory</Link>
      <h1 className="mt-2 text-2xl font-bold">Checkouts: {org.displayName}</h1>
      <p className="mt-1 text-sm text-muted">
        {r.level === "MANAGER" ? "Everything handed out at your counters." : `What you handed out. You can undo a checkout for ${UNDO_MINUTES} minutes; after that, ask an inventory manager.`}
      </p>
      <section className="card mt-4 p-4" aria-label="Checkouts">
        {r.rows.length === 0 ? (
          <p className="text-sm text-muted">Nothing handed out yet. <Link className="text-brand underline" href={`/dashboard/orgs/${orgId}/counter`}>Open the counter</Link> to start.</p>
        ) : (
          <ul className="divide-y divide-line">
            {r.rows.map((d) => (
              <li key={d.id} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <time className="font-semibold" dateTime={d.at.toISOString()}>{whenText(d.at)}</time>
                  {d.voided && <span className="badge tone-bad">Voided</span>}
                  {d.sentAt && <span className="badge tone-muted">Offline, sent {whenText(d.sentAt)}</span>}
                  <span className="text-sm text-muted">{d.siteName} · {d.eventName ?? "Day-to-day"} · by {d.recordedBy}</span>
                </div>
                <p className={`mt-1 text-sm ${d.voided ? "line-through" : ""}`}>{d.lines.map((l) => `${l.units} ${l.unit} ${l.name}`).join(", ")}</p>
                {(d.householdSize || d.householdZip) && (
                  <p className="text-sm text-muted">{[d.householdSize && `Household of ${d.householdSize}`, d.householdZip && `ZIP ${d.householdZip}`].filter(Boolean).join(" · ")}</p>
                )}
                {d.canVoid && (
                  <details><summary className="cursor-pointer py-2 text-sm font-semibold text-brand underline">Void</summary>
                    <VoidForm action={voidDistributionAction.bind(null, orgId, d.id)} /></details>
                )}
              </li>
            ))}
          </ul>
        )}
        <nav className="mt-3 flex justify-between text-sm" aria-label="Pages">
          {r.page > 1 ? <Link className="underline" href={`?page=${r.page - 1}`}>← Newer</Link> : <span />}
          {r.hasMore && <Link className="underline" href={`?page=${r.page + 1}`}>Older →</Link>}
        </nav>
      </section>
    </div>
  );
}
