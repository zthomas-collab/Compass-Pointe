import type { Metadata } from "next";
import Link from "next/link";
import { ItemForm } from "@/components/inventory-forms";
import { loadAccess, NoAccess } from "../access";
import { createItemAction } from "../actions";

export const metadata: Metadata = { title: "New item", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function NewItemPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const { org, level } = await loadAccess(orgId);
  if (level !== "MANAGER") return <NoAccess orgId={orgId} isAdmin={org.role === "ORG_ADMIN"} level={level} />;
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <Link href={`/dashboard/orgs/${orgId}/inventory`} className="text-sm text-brand underline">← Inventory</Link>
      <h1 className="mt-2 text-2xl font-bold">New item</h1>
      <p className="mt-1 text-sm text-muted">Describe the item first. You add the quantity on the next page.</p>
      <div className="card mt-4 p-4"><ItemForm action={createItemAction.bind(null, orgId)} /></div>
    </div>
  );
}
