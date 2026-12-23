import { randomUUID } from "node:crypto";
import type { Metadata } from "next";
import Link from "next/link";
import { whenText } from "@/lib/inventory";
import { getDriver } from "@/server/db";
import { listReportableEvents } from "@/server/modules/metrics";
import { listSitreps, type SitrepListing } from "@/server/modules/sitreps";
import { requireUser } from "@/server/session";
import { gateAdminError } from "../events/gate";
import { SitrepForm } from "./form";

export const metadata: Metadata = { title: "Situation reports", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function SitrepsPage({ searchParams }: { searchParams: Promise<{ created?: string }> }) {
  const [user, { created }] = await Promise.all([requireUser(), searchParams]);
  const db = await getDriver();
  let reports: SitrepListing[];
  try {
    reports = await listSitreps(db, user.id);
  } catch (err) {
    return gateAdminError(err);
  }
  const events = await listReportableEvents(db);
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/admin" className="text-sm text-brand underline">← Administration</Link>
      <h1 className="mt-2 text-2xl font-bold">Situation reports</h1>
      <p className="mt-1 text-sm text-muted">
        A report keeps the <Link className="underline" href="/admin/metrics">headquarters numbers</Link> as they are when you create it. The PDF is a summary; the CSV lists cover for every item and site, from the same numbers.
      </p>
      {created && reports.some((r) => r.id === created) && (
        <p role="status" className="mt-3 rounded-md bg-ok-bg p-3 text-sm text-ok">Report created. Download it below.</p>
      )}
      <section className="card mt-4 p-4" aria-labelledby="new">
        <h2 id="new" className="mb-2 text-xl">New report</h2>
        <SitrepForm key={created} id={randomUUID()} events={events} />
      </section>
      <section className="card mt-4 p-4" aria-labelledby="reports">
        <h2 id="reports" className="text-xl">Latest reports</h2>
        {reports.length === 0 ? <p className="mt-2 text-sm text-muted">No reports yet.</p> : (
          <ul className="mt-2 divide-y divide-line">
            {reports.map((r) => {
              const when = whenText(r.asOf);
              return (
                <li key={r.id} className="flex flex-wrap items-center gap-2 py-3">
                  <div className="min-w-0 flex-1 basis-60">
                    <p className="font-semibold break-words">{r.scope}</p>
                    <p className="text-sm text-muted break-words">As of {when} · {r.signerName}, {r.signerTitle}</p>
                  </div>
                  <a className="btn btn-secondary" href={`/api/documents/${r.id}`} aria-label={`PDF: ${r.scope}, ${when}`}>PDF</a>
                  <a className="btn btn-secondary" href={`/api/documents/${r.id}?format=csv`} aria-label={`CSV: ${r.scope}, ${when}`}>CSV</a>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
