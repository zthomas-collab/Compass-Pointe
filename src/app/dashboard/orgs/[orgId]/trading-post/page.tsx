import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDriver } from "@/server/db";
import { AppError } from "@/server/errors";
import { listMyOrganizations } from "@/server/modules/organizations";
import { listOrgListings, listOrgProposals } from "@/server/modules/trading-post";
import { requireUser } from "@/server/session";
import { Timestamp } from "@/components/status";
import { EXCHANGE_LABELS, ListingStatusBadge, ProposalStatusBadge, quantityText } from "@/components/trade-status";

export const metadata: Metadata = { title: "Your Trading Post", robots: { index: false } };
export const dynamic = "force-dynamic";

/** One organization's listings and the requests it has sent. */
export default async function OrgTradingPostPage({ params }: { params: Promise<{ orgId: string }> }) {
  const user = await requireUser();
  const { orgId } = await params;
  const db = await getDriver();
  const org = (await listMyOrganizations(db, user.id)).find((o) => o.id === orgId && o.membershipStatus === "ACTIVE");
  if (!org) notFound();
  let listings, requests;
  try {
    [listings, requests] = await Promise.all([listOrgListings(db, user.id, orgId), listOrgProposals(db, user.id, orgId)]);
  } catch (err) {
    if (err instanceof AppError && err.code === "NOT_FOUND") notFound();
    throw err;
  }
  const canPost = org.orgType === "NONPROFIT" && org.status === "APPROVED" && !org.publicationSuspended && (org.role === "ORG_ADMIN" || org.role === "EDITOR");
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/dashboard" className="text-sm text-brand underline">← Dashboard</Link>
      <h1 className="mt-2 text-2xl font-bold">Trading Post: {org.displayName}</h1>
      <p className="mt-1 text-sm text-muted">What your organization offers other nonprofits, and what you&apos;ve asked them for.</p>
      <div className="mt-4 flex flex-wrap gap-2">
        {canPost && <Link className="btn btn-primary" href={`/dashboard/orgs/${orgId}/trading-post/new`}>New listing</Link>}
        <Link className="btn btn-secondary" href="/trading-post">Browse listings</Link>
      </div>
      <section className="card mt-4 p-4" aria-labelledby="listings">
        <h2 id="listings" className="text-xl">Your listings ({listings.length})</h2>
        {listings.length === 0 ? (
          <p className="mt-2 text-sm text-muted">Nothing listed yet. Post spare equipment, supplies, space or volunteer time for other nonprofits.</p>
        ) : (
          <ul className="mt-2 divide-y divide-line">
            {listings.map((l) => (
              <li key={l.id} className="py-3">
                <Link className="font-semibold text-brand underline" href={`/trading-post/${l.id}`}>{l.title}</Link>{" "}
                <ListingStatusBadge status={l.status} />{" "}
                <span className="badge tone-brand">{EXCHANGE_LABELS[l.exchangeType]}</span>
                <div className="mt-1 text-sm">Quantity {quantityText(l.quantity, l.quantityUnit)} · {l.city}, {l.state} · {l.photoCount} photo{l.photoCount === 1 ? "" : "s"}</div>
                <Timestamp value={l.createdAt} prefix="Posted" />
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="card mt-4 p-4" aria-labelledby="sent">
        <h2 id="sent" className="text-xl">Requests you&apos;ve sent ({requests.length})</h2>
        {requests.length === 0 ? (
          <p className="mt-2 text-sm text-muted">No requests yet. <Link className="text-brand underline" href="/trading-post">Browse listings</Link> to find something.</p>
        ) : (
          <ul className="mt-2 divide-y divide-line">
            {requests.map((p) => (
              <li key={p.id} className="py-3">
                <Link className="font-semibold text-brand underline" href={`/trading-post/${p.listingId}`}>{p.listingTitle}</Link>{" "}
                <ProposalStatusBadge status={p.status} />
                <div className="mt-1 text-sm">{p.kind === "CLAIM" ? "Claim" : "Trade"} · {p.quantityRequested} requested · from {p.ownerOrgName}</div>
                {p.conversationId && <Link className="text-sm text-brand underline" href={`/messages/${p.conversationId}`}>Open message thread</Link>}
                <div><Timestamp value={p.createdAt} prefix="Sent" /></div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
