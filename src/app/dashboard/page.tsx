import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getDriver } from "@/server/db";
import { inventoryLevel } from "@/server/modules/inventory";
import { listMyOrganizations } from "@/server/modules/organizations";
import { listOrgSites } from "@/server/modules/sites";
import { requireUser } from "@/server/session";
import { ORG_TYPE_LABELS, type OrgType } from "@/lib/domain";
import { SyntheticBadge, Timestamp, VisibilityBadge } from "@/components/status";
import { ServiceBadge } from "@/components/service-forms";
import { listServiceTypes } from "@/server/modules/directory";

export const metadata: Metadata = { title: "Organization dashboard", robots: { index: false } };
export const dynamic = "force-dynamic";

const STATUS_TEXT: Record<string, string> = {
  PENDING_EMAIL: "Waiting for email confirmation.",
  PENDING_VERIFICATION: "Submitted for verification. A platform administrator will review your organization (target 48 hours).",
  APPROVED: "Verified. Editors can publish and update sites immediately.",
  REJECTED: "Verification was not approved. Contact the platform team if you believe this is an error.",
  SUSPENDED: "Suspended. Listings are unpublished and editing is disabled.",
};

export default async function DashboardPage() {
  const user = await requireUser();
  const db = await getDriver();
  const [orgs, serviceTypes] = await Promise.all([listMyOrganizations(db, user.id), listServiceTypes(db)]);
  if (orgs.length === 0 && !user.countyAdmin && user.platformRoles.length === 0) redirect("/assistance");
  const sitesByOrg = await Promise.all(orgs.map((o) => (o.status === "APPROVED" ? listOrgSites(db, user.id, o.id) : Promise.resolve([]))));
  const stockByOrg = await Promise.all(orgs.map((o) =>
    (o.status === "APPROVED" && !o.publicationSuspended && o.membershipStatus === "ACTIVE" ? inventoryLevel(db, user.id, o.id) : null)));

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
      {/* font-sans! because the site-wide serif h1/h2 rule is unlayered and beats plain utilities. */}
      <h1 className="font-sans! text-2xl">Dashboard</h1>
      <p className="mt-1 text-sm break-words text-muted">Signed in as {user.displayName} ({user.email})</p>
      {user.platformRoles.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          <span id="platform-roles" className="text-muted">Platform roles:</span>
          <ul aria-labelledby="platform-roles" className="flex flex-wrap gap-2">
            {user.platformRoles.map((r) => (
              <li key={r} className="badge tone-brand capitalize">{r.replaceAll("_", " ").toLowerCase()}</li>
            ))}
          </ul>
        </div>
      )}
      <section className="card mt-6 p-5" aria-labelledby="nonprofit-contacts">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <h2 id="nonprofit-contacts" className="font-sans! text-xl">Nonprofit contacts</h2>
          <Link className="py-1 text-sm text-brand underline" href="/contacts?orgType=NONPROFIT">Browse all nonprofits</Link>
        </div>
        <p className="mt-1 text-sm text-muted">Find verified nonprofits to reach out to, with their public phone, email and website.</p>
        <form action="/contacts" method="get" role="search" aria-labelledby="nonprofit-contacts" className="mt-4 grid gap-3 sm:grid-cols-[1.4fr_1fr_auto] sm:items-end">
          <input type="hidden" name="orgType" value="NONPROFIT" />
          <label className="field">
            <span>Name, description or service</span>
            <input name="q" className="input" maxLength={80} placeholder="e.g. clinic, case management" />
          </label>
          <label className="field">
            <span>Service type</span>
            <select name="service" className="input">
              <option value="">All types</option>
              {serviceTypes.map((t) => <option key={t.code} value={t.code}>{t.label}</option>)}
            </select>
          </label>
          <button className="btn btn-primary" type="submit">Search</button>
        </form>
      </section>
      {orgs.length === 0 && (
        <div className="card mt-6 p-5">
          <p>You are not a member of any organization.</p>
          <Link className="btn btn-primary mt-3" href="/signin?tab=register">Register an organization</Link>
        </div>
      )}
      {orgs.map((o, i) => {
        const canEdit = o.status === "APPROVED" && !o.publicationSuspended && (o.role === "ORG_ADMIN" || o.role === "EDITOR");
        const sites = sitesByOrg[i];
        const showSupplies = !o.publicationSuspended && o.membershipStatus === "ACTIVE" && (stockByOrg[i] || o.role === "ORG_ADMIN");
        const serviceType = serviceTypes.find((t) => t.code === o.primaryServiceType);
        return (
          <section key={o.id} className="mt-6 grid gap-6" aria-labelledby={`org-${o.id}`}>
            <div className="card p-5">
              <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                {/* The basis lets the badges wrap inside this group, so the profile link stays on the right. */}
                <div className="flex min-w-0 flex-1 basis-80 flex-wrap items-center gap-2">
                  <h2 id={`org-${o.id}`} className="mr-1 min-w-0 font-sans! text-xl break-words">{o.displayName}</h2>
                  <span className="badge tone-muted">{ORG_TYPE_LABELS[o.orgType as OrgType] ?? o.orgType}</span>
                  <span className={`badge ${o.status === "APPROVED" ? "tone-ok" : o.status === "PENDING_VERIFICATION" ? "tone-warn" : "tone-bad"}`}>{o.status.replace("_", " ")}</span>
                  <span className="badge tone-muted">Your role: {o.role.replace("_", " ")}</span>
                  <SyntheticBadge show={o.isSynthetic} />
                  {serviceType && <ServiceBadge type={serviceType} />}
                </div>
                {o.role === "ORG_ADMIN" && o.membershipStatus === "ACTIVE" && (
                  <Link className="py-1 text-sm text-brand underline" href={`/dashboard/orgs/${o.id}/profile`}>Organization profile &amp; public contact listing</Link>
                )}
              </div>
              <p className="mt-2 text-sm text-muted">{STATUS_TEXT[o.status]}</p>
            </div>
            {o.status === "APPROVED" && (
              <div className={`grid grid-cols-1 items-start gap-6 ${showSupplies ? "md:grid-cols-2" : ""}`}>
                {showSupplies && (
                  <div className="card p-5">
                    <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
                      <h3 className="font-semibold">Supplies and team</h3>
                      {stockByOrg[i] && <Link className="btn btn-primary" href={`/dashboard/orgs/${o.id}/counter`}>Counter</Link>}
                    </div>
                    <div className="mt-4 flex flex-wrap gap-2">
                      {o.role === "ORG_ADMIN" && <Link className="btn btn-secondary" href={`/dashboard/orgs/${o.id}/team`}>Team</Link>}
                      <Link className="btn btn-secondary" href={`/dashboard/orgs/${o.id}/inventory`}>Inventory</Link>
                    </div>
                  </div>
                )}
                <div className="card min-w-0 p-5">
                  <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
                    <h3 className="font-semibold">Staging sites ({sites.length})</h3>
                    {/* With no sites yet, the empty state below holds the one primary button. */}
                    {canEdit && <Link className={`btn ${sites.length ? "btn-primary" : "btn-secondary"}`} href={`/dashboard/orgs/${o.id}/sites/new`}>New site</Link>}
                  </div>
                  <div className="mt-4 flex flex-wrap gap-2">
                    {o.membershipStatus === "ACTIVE" && <Link className="btn btn-secondary" href={`/dashboard/orgs/${o.id}/hope`}>HOPE</Link>}
                    <Link className="btn btn-secondary" href={`/dashboard/orgs/${o.id}/projects`}>Projects</Link>
                    {canEdit && <Link className="btn btn-secondary" href={`/dashboard/orgs/${o.id}/offers`}>Offers</Link>}
                    {!o.publicationSuspended && o.membershipStatus === "ACTIVE" && <Link className="btn btn-secondary" href={`/dashboard/orgs/${o.id}/referrals`}>Referrals</Link>}
                    {canEdit && o.membershipStatus === "ACTIVE" && <Link className="btn btn-secondary" href="/dashboard/learning">Learning</Link>}
                    {o.orgType === "NONPROFIT" && !o.publicationSuspended && <Link className="btn btn-secondary" href={`/dashboard/orgs/${o.id}/trading-post`}>Trading Post</Link>}
                  </div>
                  {sites.length === 0 ? (
                    <div className="mt-5 flex flex-col items-center gap-1 rounded-lg border border-dashed border-line bg-bg px-4 py-8 text-center">
                      <p className="font-semibold">No sites yet.</p>
                      <p className="text-sm text-muted">Staging sites show people where to find your supplies and when you&apos;re open.</p>
                      {canEdit && (
                        <Link className="btn btn-primary mt-3" href={`/dashboard/orgs/${o.id}/sites/new`}>
                          <span aria-hidden="true">+</span> Create your first staging site
                        </Link>
                      )}
                    </div>
                  ) : (
                    <ul className="mt-3 divide-y divide-line">
                      {sites.map((s) => (
                        <li key={s.id} className="flex flex-wrap items-center gap-2 py-3">
                          <Link href={`/dashboard/sites/${s.id}`} className="font-medium text-brand underline">{s.name}</Link>
                          <VisibilityBadge visibility={s.visibility} />
                          {s.status === "ARCHIVED" && <span className="badge tone-muted">Archived</span>}
                          <SyntheticBadge show={s.isSynthetic} />
                          <span className="text-sm text-muted">{[s.city, s.state].filter(Boolean).join(", ")} · {s.resourceCount} resources</span>
                          <span className="ml-auto"><Timestamp value={s.lastConfirmedAt} prefix="Confirmed" /></span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
