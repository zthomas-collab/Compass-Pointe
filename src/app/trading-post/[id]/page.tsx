import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDriver } from "@/server/db";
import { AppError } from "@/server/errors";
import { getListing, type ProposalView } from "@/server/modules/trading-post";
import { requireUser } from "@/server/session";
import { Timestamp } from "@/components/status";
import { ListingStatusForm, ProposalDecisionForm, ProposalForm } from "@/components/trade-forms";
import {
  CATEGORY_LABELS, CONDITION_LABELS, EXCHANGE_LABELS, ListingStatusBadge, ProposalStatusBadge, quantityText,
} from "@/components/trade-status";
import { listingStatusAction, proposalDecisionAction, submitProposalAction } from "../actions";

export const metadata: Metadata = { title: "Trading Post listing", robots: { index: false } };
export const dynamic = "force-dynamic";

/** One listing. The owning organization sees every request and decides; other nonprofits request it and see their own. */
export default async function ListingPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ created?: string; saved?: string }> }) {
  const user = await requireUser();
  const [{ id }, sp] = await Promise.all([params, searchParams]);
  let l;
  try {
    l = await getListing(await getDriver(), user.id, id);
  } catch (err) {
    if (err instanceof AppError && (err.code === "NOT_FOUND" || err.code === "FORBIDDEN")) notFound();
    throw err;
  }
  const decide = proposalDecisionAction.bind(null, l.id);
  const statusAction = listingStatusAction.bind(null, l.id);
  const owner = l.canEdit;
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href={owner ? `/dashboard/orgs/${l.orgId}/trading-post` : "/trading-post"} className="text-sm text-brand underline">
        {owner ? "← Your organization's Trading Post" : "← Trading Post"}
      </Link>
      <h1 className="mt-2 text-2xl font-bold">{l.title}</h1>
      <p className="mt-1 flex flex-wrap items-center gap-2">
        <ListingStatusBadge status={l.status} />
        <span className="badge tone-brand">{EXCHANGE_LABELS[l.exchangeType]}</span>
        <span className="text-sm text-muted">{l.orgName}</span>
      </p>
      {sp.created && <p role="status" className="mt-3 rounded-md bg-ok-bg p-3 text-sm text-ok">Listing posted. Add photos so other nonprofits can see what you have.</p>}
      {sp.saved && <p role="status" className="mt-3 rounded-md bg-ok-bg p-3 text-sm text-ok">Changes saved.</p>}
      <div className="mt-5 grid gap-5 lg:grid-cols-[1fr_20rem]">
        <div className="grid content-start gap-5">
          <section className="card p-4" aria-labelledby="details">
            <h2 id="details" className="text-xl">Details</h2>
            <p className="mt-2 whitespace-pre-wrap text-sm">{l.description}</p>
            <dl className="mt-3 grid gap-1 text-sm">
              <div><dt className="inline font-semibold">Category: </dt><dd className="inline">{CATEGORY_LABELS[l.category]}</dd></div>
              <div><dt className="inline font-semibold">Condition: </dt><dd className="inline">{CONDITION_LABELS[l.condition]}</dd></div>
              <div><dt className="inline font-semibold">Quantity: </dt><dd className="inline">{quantityText(l.quantity, l.quantityUnit)}</dd></div>
              {l.lookingFor && <div><dt className="inline font-semibold">Looking for in return: </dt><dd className="inline whitespace-pre-wrap">{l.lookingFor}</dd></div>}
              <div><dt className="inline font-semibold">Pickup area: </dt><dd className="inline">{l.city}, {l.state} {l.postalCode}</dd></div>
              {l.pickupNotes && <div><dt className="inline font-semibold">Pickup or delivery rules: </dt><dd className="inline whitespace-pre-wrap">{l.pickupNotes}</dd></div>}
            </dl>
            <p className="mt-3"><Timestamp value={l.createdAt} prefix="Posted" /></p>
          </section>
          {(l.photos.length > 0 || owner) && (
            <section className="card p-4" aria-labelledby="photos">
              <h2 id="photos" className="text-xl">Photos</h2>
              {l.photos.length === 0 ? (
                <p className="mt-2 text-sm text-muted">No photos yet. <Link className="text-brand underline" href={`/trading-post/${l.id}/edit#photos`}>Add photos</Link></p>
              ) : (
                <ul className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                  {l.photos.map((p) => (
                    <li key={p.id}>
                      {/* eslint-disable-next-line @next/next/no-img-element -- private, access-checked image route */}
                      <img src={`/api/trading-post/photos/${p.id}`} alt={p.altText} width={p.width} height={p.height} className="h-auto w-full rounded-md border border-line" loading="lazy" />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          <section className="card p-4" aria-labelledby="requests">
            <h2 id="requests" className="text-xl">{owner ? "Requests" : "Your requests"}</h2>
            {l.proposals.length === 0 ? (
              <p className="mt-2 text-sm text-muted">{owner ? "No requests yet. Other nonprofits' claims and trade proposals will appear here, and you'll be emailed." : "You haven't requested this listing."}</p>
            ) : (
              <ul className="mt-2 divide-y divide-line">
                {l.proposals.map((p) => <ProposalItem key={p.id} p={p} owner={owner} orgId={l.orgId} decide={decide} />)}
              </ul>
            )}
          </section>
        </div>
        <aside className="grid content-start gap-5">
          {l.canProposeAs.length > 0 && (
            <section className="card p-4" aria-labelledby="request">
              <h2 id="request" className="text-xl">{l.exchangeType === "FREE" ? "Claim this" : "Request this"}</h2>
              <p className="mt-1 text-xs text-muted">The listing&apos;s organization is emailed. If they accept, a message thread opens for both of you.</p>
              <div className="mt-3">
                <ProposalForm action={submitProposalAction.bind(null, l.id)} orgs={l.canProposeAs} exchangeType={l.exchangeType} maxQuantity={l.quantity} />
              </div>
            </section>
          )}
          {owner && (
            <section className="card p-4" aria-labelledby="manage">
              <h2 id="manage" className="text-xl">Manage listing</h2>
              <div className="mt-3 grid gap-3">
                {(l.status === "AVAILABLE" || l.status === "PAUSED") && <Link className="btn btn-secondary" href={`/trading-post/${l.id}/edit`}>Edit listing and photos</Link>}
                {l.status === "AVAILABLE" && <ListingStatusForm action={statusAction} orgId={l.orgId} to="PAUSED" />}
                {l.status === "PAUSED" && <ListingStatusForm action={statusAction} orgId={l.orgId} to="AVAILABLE" />}
                {(l.status === "AVAILABLE" || l.status === "PAUSED") && <ListingStatusForm action={statusAction} orgId={l.orgId} to="CLOSED" />}
                {l.status === "PENDING_TRADE" && <p className="text-sm text-muted">A trade is in progress. Complete or cancel it under Requests.</p>}
                {(l.status === "COMPLETED" || l.status === "CLOSED") && <p className="text-sm text-muted">This listing is finished and can no longer be changed.</p>}
              </div>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}

function ProposalItem({ p, owner, orgId, decide }: {
  p: ProposalView; owner: boolean; orgId: string; decide: (prev: object, form: FormData) => Promise<object>;
}) {
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">{owner ? p.proposerOrgName : "Your organization"}</span>
        <ProposalStatusBadge status={p.status} />
        <span className="badge tone-muted">{p.kind === "CLAIM" ? "Claim" : "Trade"}</span>
      </div>
      <div className="mt-1 text-sm">Quantity requested: {p.quantityRequested}</div>
      <p className="mt-1 whitespace-pre-wrap text-sm">{p.message}</p>
      {p.offeredInReturn && <p className="mt-1 whitespace-pre-wrap text-sm"><span className="font-semibold">Offered in return: </span>{p.offeredInReturn}</p>}
      <Timestamp value={p.createdAt} prefix="Sent" />
      {p.conversationId && (p.status === "ACCEPTED" || p.status === "COMPLETED") && (
        <p className="mt-2"><Link className="font-semibold text-brand underline" href={`/messages/${p.conversationId}`}>Open message thread</Link></p>
      )}
      <div className="mt-3 grid max-w-sm gap-3">
        {owner && p.status === "PENDING" && <>
          <ProposalDecisionForm action={decide} proposalId={p.id} orgId={orgId} decision="accept" />
          <ProposalDecisionForm action={decide} proposalId={p.id} orgId={orgId} decision="decline" />
        </>}
        {!owner && p.status === "PENDING" && <ProposalDecisionForm action={decide} proposalId={p.id} decision="withdraw" />}
        {owner && p.status === "ACCEPTED" && <ProposalDecisionForm action={decide} proposalId={p.id} orgId={orgId} decision="complete" />}
        {p.status === "ACCEPTED" && <ProposalDecisionForm action={decide} proposalId={p.id} orgId={orgId} decision="cancel" />}
      </div>
    </li>
  );
}
