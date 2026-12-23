import type { Metadata } from "next";
import Link from "next/link";
import { UploadForm } from "@/components/inventory-forms";
import { IMPORT_FIELDS, IMPORT_FIELD_LABELS, whenText } from "@/lib/inventory";
import { listStagedImports } from "@/server/modules/inventory-imports";
import { loadAccess, loadChoices, NoAccess, NoSites } from "../access";
import { uploadImportAction } from "../actions";

export const metadata: Metadata = { title: "Import stock", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function ImportPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const { user, db, org, level } = await loadAccess(orgId);
  if (level !== "MANAGER") return <NoAccess orgId={orgId} isAdmin={org.role === "ORG_ADMIN"} level={level} />;
  const [{ sites, events }, staged] = await Promise.all([loadChoices(orgId, user.id), listStagedImports(db, user.id, orgId)]);
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <Link href={`/dashboard/orgs/${orgId}/inventory`} className="text-sm text-brand underline">← Inventory</Link>
      <h1 className="mt-2 text-2xl font-bold">Import stock from a spreadsheet</h1>
      <p className="mt-1 text-sm text-muted">Upload a file, check what we found, then add it. Nothing changes until you confirm.</p>
      <section className="card mt-4 p-4" aria-labelledby="upload">
        <h2 id="upload" className="mb-3 text-xl">Upload a CSV or Excel file</h2>
        {sites.length ? <UploadForm action={uploadImportAction.bind(null, orgId)} sites={sites} events={events} /> : <NoSites orgId={orgId} />}
        <p className="mt-4 text-sm text-muted">The first row must be headings. In Excel, only the first sheet is read. We look for: {IMPORT_FIELDS.map((f) => IMPORT_FIELD_LABELS[f].toLowerCase()).join(", ")}. New items need at least a name, quantity and unit.</p>
      </section>
      {staged.length > 0 && (
        <section className="card mt-4 p-4" aria-labelledby="unfinished">
          <h2 id="unfinished" className="text-xl">Not added yet ({staged.length})</h2>
          <ul className="mt-2 divide-y divide-line">
            {staged.map((s) => (
              <li key={s.id} className="py-3">
                <Link className="font-semibold text-brand underline" href={`/dashboard/orgs/${orgId}/inventory/import/${s.id}`}>{s.rows} rows for {s.siteName}</Link>
                <div className="text-xs text-muted">Uploaded {whenText(s.createdAt)}</div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
