import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { ColumnsForm, ImportRowForm } from "@/components/inventory-forms";
import { IMPORT_FLAG_LABELS } from "@/lib/inventory";
import { AppError } from "@/server/errors";
import { getImport, IMPORT_ROWS_SHOWN } from "@/server/modules/inventory-imports";
import { loadAccess, NoAccess } from "../../access";
import { editImportRowAction, importCommandAction, mapImportAction } from "../../actions";

export const metadata: Metadata = { title: "Check your import", robots: { index: false } };
export const dynamic = "force-dynamic";

const rowsText = (n: number) => `${n.toLocaleString("en-US")} row${n === 1 ? "" : "s"}`;

/** Review of one uploaded file: rows that need a person first, then what will be added. */
export default async function ImportReviewPage({ params }: { params: Promise<{ orgId: string; importId: string }> }) {
  const { orgId, importId } = await params;
  const { user, db, org, level } = await loadAccess(orgId);
  if (level !== "MANAGER") return <NoAccess orgId={orgId} isAdmin={org.role === "ORG_ADMIN"} level={level} />;
  let d;
  try {
    d = await getImport(db, user.id, orgId, importId);
  } catch (err) {
    if (err instanceof AppError && err.code === "NOT_FOUND") notFound();
    throw err;
  }
  const base = `/dashboard/orgs/${orgId}/inventory`;
  const flagged = d.rows.filter((r) => r.flags.length);
  const rest = d.rows.filter((r) => !r.flags.length);
  const command = (cmd: "commit" | "skipFlagged" | "discard") => importCommandAction.bind(null, orgId, importId, cmd);
  if (d.status !== "STAGED" || d.expired) {
    return (
      <div className="mx-auto w-full max-w-4xl px-4 py-6">
        <h1 className="text-2xl font-bold">{d.status === "COMMITTED" ? "Added to your stock" : d.status === "DISCARDED" ? "Import discarded" : "This import has expired"}</h1>
        <p className="mt-2">{d.status === "COMMITTED" ? `${rowsText(d.counts.ready)} added at ${d.siteName}. ${rowsText(d.counts.skipped)} skipped.` : "Your stock wasn't changed."}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Link className="btn btn-primary" href={base}>See inventory</Link>
          <Link className="btn btn-secondary" href={`${base}/import`}>Import another file</Link>
        </div>
      </div>
    );
  }
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href={`${base}/import`} className="text-sm text-brand underline">← Import</Link>
      <h1 className="mt-2 text-2xl font-bold">Check your import</h1>
      <p className="mt-1 text-sm text-muted">For {d.siteName}. Nothing has been added yet.</p>
      {d.repeated && <p role="alert" className="mt-3 rounded-md bg-warn-bg p-3 text-sm text-warn">This same file was already added to your stock. Adding it again counts everything twice.</p>}
      <section className="card mt-4 grid gap-4 p-4" aria-labelledby="summary">
        <h2 id="summary" className="text-xl">{rowsText(d.counts.ready)} ready, {d.counts.flagged} to check, {d.counts.skipped} skipped</h2>
        {d.counts.flagged > 0 ? (
          <>
            <p className="text-sm">Fix or skip the rows below, then you can add everything.</p>
            <ActionForm action={command("skipFlagged")} submit={`Skip all ${d.counts.flagged} rows to check`} confirm={`Skip ${rowsText(d.counts.flagged)}? They won't be added to your stock.`} />
          </>
        ) : d.counts.ready > 0 && <ActionForm action={command("commit")} submit={`Add ${rowsText(d.counts.ready)} to stock`} tone="btn-primary" />}
        <ActionForm action={command("discard")} submit="Discard this import" tone="btn-danger" confirm="Discard this import? You can upload the file again." />
      </section>
      <section className="card mt-4 p-4">
        <details open={d.columns.name === undefined || d.columns.quantity === undefined}>
          <summary className="cursor-pointer font-semibold">Which column is which</summary>
          <p className="mt-2 mb-3 text-sm text-muted">Changing this checks every row again and replaces any rows you already fixed.</p>
          <ColumnsForm action={mapImportAction.bind(null, orgId, importId)} headers={d.headers} columns={d.columns} />
        </details>
      </section>
      {flagged.length > 0 && (
        <section className="card mt-4 p-4" aria-labelledby="check">
          <h2 id="check" className="text-xl">Rows to check ({d.counts.flagged})</h2>
          {d.counts.flagged > IMPORT_ROWS_SHOWN && <p className="mt-1 text-sm text-muted">Showing the first {IMPORT_ROWS_SHOWN}. More appear as you finish these.</p>}
          <ul className="mt-2 divide-y divide-line">
            {flagged.map((r) => (
              <li key={r.row} className="grid gap-3 py-4">
                <div>
                  <h3 className="font-semibold">Row {r.row}: {r.data.name || r.item?.name || "no name"}</h3>
                  <ul className="mt-1 list-disc pl-5 text-sm text-bad">{r.flags.map((f) => <li key={f}>{IMPORT_FLAG_LABELS[f]}</li>)}</ul>
                  {r.canAccept && <p className="mt-1 text-sm text-muted">If this is right, save the row as it is.</p>}
                </div>
                <ImportRowForm key={JSON.stringify([r.data, r.flags])} action={editImportRowAction.bind(null, orgId, importId)} row={r.row} data={r.data} item={r.item}
                  choice={r.decision === "ADD_TO_ITEM" ? r.item!.id : r.decision ?? ""} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {rest.length > 0 && (
        <section className="card mt-4 p-4" aria-labelledby="ready">
          <h2 id="ready" className="text-xl">Ready or skipped ({d.counts.ready + d.counts.skipped})</h2>
          {d.counts.ready + d.counts.skipped > IMPORT_ROWS_SHOWN && <p className="mt-1 text-sm text-muted">Showing the first {IMPORT_ROWS_SHOWN}.</p>}
          <ul className="mt-2 divide-y divide-line">
            {rest.map((r) => (
              <li key={r.row} className="flex flex-wrap items-center gap-2 py-3">
                <span className="text-sm text-muted">Row {r.row}</span>
                <span className="font-semibold">{r.item?.name ?? r.data.name}</span>
                {r.decision === "SKIP" ? <span className="badge tone-muted">Skipped</span> : <span className="badge tone-ok">{r.decision === "NEW_ITEM" ? "New item" : "Add to existing item"}</span>}
                <span className="text-sm text-muted">{[r.data.expirationDate && `expires ${r.data.expirationDate}`, r.data.lotNumber && `lot ${r.data.lotNumber}`].filter(Boolean).join(" · ")}</span>
                <span className="ml-auto tabular-nums">{r.data.quantity} {r.item?.unit ?? r.data.unit}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
