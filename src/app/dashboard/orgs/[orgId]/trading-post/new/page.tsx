import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDriver } from "@/server/db";
import { listMyOrganizations } from "@/server/modules/organizations";
import { requireUser } from "@/server/session";
import { ListingForm } from "@/components/trade-forms";
import { createListingAction } from "@/app/trading-post/actions";

export const metadata: Metadata = { title: "New Trading Post listing", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function NewListingPage({ params }: { params: Promise<{ orgId: string }> }) {
  const user = await requireUser();
  const { orgId } = await params;
  const org = (await listMyOrganizations(await getDriver(), user.id)).find((o) => o.id === orgId && o.membershipStatus === "ACTIVE");
  if (!org) notFound();
  const canPost = org.orgType === "NONPROFIT" && org.status === "APPROVED" && !org.publicationSuspended && (org.role === "ORG_ADMIN" || org.role === "EDITOR");
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <Link href={`/dashboard/orgs/${orgId}/trading-post`} className="text-sm text-brand underline">← {org.displayName}&apos;s Trading Post</Link>
      <h1 className="mt-2 text-2xl font-bold">New listing</h1>
      <p className="mt-1 text-sm text-muted">Only signed-in members of verified nonprofits see listings. You can add photos once it&apos;s posted.</p>
      <div className="card mt-4 p-4">
        {canPost ? (
          <ListingForm action={createListingAction.bind(null, orgId)} submit="Post listing" />
        ) : (
          <p className="text-sm">Only editors and administrators of a verified nonprofit can post to the Trading Post.</p>
        )}
      </div>
    </div>
  );
}
