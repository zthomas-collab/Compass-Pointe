import type { Metadata } from "next";
import Link from "next/link";
import { gateAdminError } from "@/app/admin/events/gate";
import { ApplicationRows } from "@/components/assistance-ui";
import { getDriver } from "@/server/db";
import { AppError } from "@/server/errors";
import { PROVIDER_STATUSES, STATUS_LABELS, listOrgReferrals } from "@/server/modules/assistance";
import { requireUser } from "@/server/session";

export const metadata: Metadata = { title: "Referred requests", robots: { index: false } };
export const dynamic = "force-dynamic";

type Search = { status?: string; page?: string; returned?: string };

/** Requests a county referred to this organization, with the applicant's consent. Its active members only. */
export default async function OrgReferralsPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<Search> }) {
  const user = await requireUser();
  const [{ orgId }, sp] = await Promise.all([params, searchParams]);
  let r;
  try {
    r = await listOrgReferrals(await getDriver(), user.id, orgId, sp);
  } catch (err) {
    if (err instanceof AppError && err.code === "VALIDATION") return <p className="mx-auto max-w-3xl px-4 py-6">Check the filter and try again.</p>;
    return gateAdminError(err);
  }
  const page = (n: number) => `?${new URLSearchParams({ ...(sp.status ? { status: sp.status } : {}), page: String(n) })}`;
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/dashboard" className="text-sm text-brand underline">← Dashboard</Link>
      <h1 className="mt-2 text-3xl">Referred requests</h1>
      <p className="mt-1 text-sm text-muted">
        These people agreed that their county may share their request with your organization. Open one to accept it, mark it completed or return it to the
        county. Each time someone opens a request it is recorded. Use the details only to give the help that was asked for.
      </p>
      {sp.returned && <p role="status" className="mt-3 rounded-md bg-ok-bg p-3 text-sm text-ok">Returned to the county. Its administrators were told.</p>}
      <form method="get" className="card mt-4 flex flex-wrap items-end gap-3 p-4">
        <label className="field"><span>Status</span>
          <select className="input" name="status" defaultValue={sp.status ?? ""}><option value="">Any</option>
            {PROVIDER_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABELS[s]}</option>)}</select></label>
        <button className="btn btn-primary" type="submit">Filter</button>
      </form>
      <section className="card mt-4 p-4" aria-label="Referred requests">
        {r.rows.length === 0 ? <p className="text-sm text-muted">No requests here.</p> : <ApplicationRows rows={r.rows} basePath="/admin/applications" />}
        <nav className="mt-3 flex justify-between text-sm" aria-label="Pages">
          {r.page > 1 ? <Link className="underline" href={page(r.page - 1)}>← Newer</Link> : <span />}
          {r.hasMore && <Link className="underline" href={page(r.page + 1)}>Older →</Link>}
        </nav>
      </section>
    </div>
  );
}
