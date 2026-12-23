import Link from "next/link";
import { notFound } from "next/navigation";
import type { InventoryLevel } from "@/lib/inventory";
import { getDriver } from "@/server/db";
import { AppError } from "@/server/errors";
import { listPublicEvents } from "@/server/modules/events";
import { inventoryLevel } from "@/server/modules/inventory";
import { listMyOrganizations } from "@/server/modules/organizations";
import { listOrgSites } from "@/server/modules/sites";
import { requireUser } from "@/server/session";

/** The viewer, their organization and stock access; 404 for people outside it. */
export async function loadAccess(orgId: string) {
  const user = await requireUser();
  const db = await getDriver();
  let level: InventoryLevel | null;
  try {
    level = await inventoryLevel(db, user.id, orgId);
  } catch (err) {
    if (err instanceof AppError && err.code === "NOT_FOUND") notFound();
    throw err;
  }
  const org = (await listMyOrganizations(db, user.id)).find((o) => o.id === orgId);
  if (!org) notFound();
  return { user, db, org, level };
}

/** Where stock can be and what it can be for: active sites and open disasters. */
export async function loadChoices(orgId: string, userId: string) {
  const db = await getDriver();
  const [sites, events] = await Promise.all([listOrgSites(db, userId, orgId), listPublicEvents(db)]);
  return {
    sites: sites.filter((s) => s.status === "ACTIVE").map((s) => ({ id: s.id, name: s.name })),
    events: events.filter((e) => e.status === "ACTIVE" || e.status === "RECOVERY").map((e) => ({ id: e.id, name: e.name })),
  };
}

/** Shown to a member who lacks the stock access a page needs. */
export function NoAccess({ orgId, isAdmin, level }: { orgId: string; isAdmin: boolean; level: InventoryLevel | null }) {
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/dashboard" className="text-sm text-brand underline">← Dashboard</Link>
      <h1 className="mt-2 text-2xl font-bold">{level ? "This page is for inventory managers" : "You don't have stock access"}</h1>
      {isAdmin ? (
        <p className="mt-2">As an administrator you can give yourself access on the <Link className="text-brand underline" href={`/dashboard/orgs/${orgId}/team`}>Team page</Link>.</p>
      ) : (
        <p className="mt-2">Ask an administrator of your organization to change your stock access.</p>
      )}
    </div>
  );
}

export function NoSites({ orgId }: { orgId: string }) {
  return (
    <p className="mt-2 text-sm text-muted">
      Stock belongs to a site, and you have no active sites yet. An editor can <Link className="text-brand underline" href={`/dashboard/orgs/${orgId}/sites/new`}>add a site</Link>.
    </p>
  );
}
