import type { Metadata } from "next";
import Link from "next/link";
import { Counter } from "@/components/counter";
import { getCatalog } from "@/server/modules/distributions";
import { loadAccess, loadChoices, NoAccess, NoSites } from "../inventory/access";

export const metadata: Metadata = { title: "Counter", robots: { index: false } };
export const dynamic = "force-dynamic";

const DAY_TO_DAY = "none";

/** The hand-out counter. The site and the disaster are chosen first, because every checkout is recorded against them. */
export default async function CounterPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<{ site?: string; event?: string }> }) {
  const [{ orgId }, sp] = await Promise.all([params, searchParams]);
  const { user, db, org, level } = await loadAccess(orgId);
  if (!level) return <NoAccess orgId={orgId} isAdmin={org.role === "ORG_ADMIN"} level={level} />;
  const { sites, events } = await loadChoices(orgId, user.id);
  const site = sites.find((s) => s.id === sp.site);
  const event = events.find((e) => e.id === sp.event);
  const base = `/dashboard/orgs/${orgId}`;

  if (!site || !(event || sp.event === DAY_TO_DAY)) {
    return (
      <div className="mx-auto w-full max-w-xl px-4 py-6">
        <Link href="/dashboard" className="text-sm text-brand underline">← Dashboard</Link>
        <h1 className="mist-feature mt-3 text-3xl font-bold">Start the counter</h1>
        <p className="mt-1 text-sm text-muted">Every checkout is recorded for this place and reason.</p>
        <div className="card mt-4 p-4">
          {sites.length === 0 ? <NoSites orgId={orgId} /> : (
            <form method="get" className="grid gap-4">
              <label className="field"><span>Where are you?</span>
                <select className="input" name="site" required defaultValue={site?.id ?? (sites.length === 1 ? sites[0].id : "")}>
                  <option value="" disabled>Choose a site</option>
                  {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select></label>
              <label className="field"><span>What is this for?</span>
                <select className="input" name="event" required defaultValue="">
                  <option value="" disabled>Choose one</option>
                  {events.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                  <option value={DAY_TO_DAY}>Day-to-day (no disaster)</option>
                </select></label>
              <div><button className="btn btn-primary" type="submit">Start</button></div>
            </form>
          )}
        </div>
      </div>
    );
  }
  const { items } = await getCatalog(db, user.id, orgId, site.id);
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-4">
      <div className="mist-feature flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <h1 className="text-2xl font-bold">{site.name}</h1>
        <span className="font-semibold">{event?.name ?? "Day-to-day"}</span>
        <nav className="ml-auto flex gap-4 text-sm" aria-label="Counter">
          <Link className="py-2 text-white underline underline-offset-4" href={`${base}/counter`}>Change</Link>
          <Link className="py-2 text-white underline underline-offset-4" href={`${base}/distributions`}>Checkouts</Link>
          <Link className="py-2 text-white underline underline-offset-4" href="/dashboard">Dashboard</Link>
        </nav>
      </div>
      <Counter key={`${site.id}:${event?.id ?? ""}`} userId={user.id} orgId={orgId} siteId={site.id} eventId={event?.id ?? null} initialItems={items} canAddStock={level === "MANAGER"} />
    </div>
  );
}
