import type { Metadata } from "next";
import Link from "next/link";
import { gateAdminError } from "@/app/admin/events/gate";
import { LearningForm } from "@/components/learning-forms";
import { LearningStatusBadge } from "@/components/learning-ui";
import { getDriver } from "@/server/db";
import { getEditable } from "@/server/modules/learning";
import { requireUser } from "@/server/session";
import { editLearningAction } from "../../../learn/actions";

export const metadata: Metadata = { title: "Edit learning material", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function EditLearningPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;
  let item;
  try {
    item = await getEditable(await getDriver(), user.id, id);
  } catch (err) {
    return gateAdminError(err);
  }
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      {item.staysPublic
        ? <Link href={`/admin/learning?status=${item.status}`} className="text-sm text-brand underline">← Learning library</Link>
        : <Link href="/dashboard/learning" className="text-sm text-brand underline">← Learning materials</Link>}
      <h1 className="mt-2 break-words text-2xl font-bold">{item.title}</h1>
      <p className="mt-1"><LearningStatusBadge status={item.status} /></p>
      {item.status === "REJECTED" && item.reviewNote && <p className="mt-3 rounded-md bg-bad-bg p-3 text-sm text-bad"><strong>Reviewer:</strong> {item.reviewNote}</p>}
      {item.status === "PUBLISHED" && !item.staysPublic && (
        <p className="mt-3 rounded-md bg-warn-bg p-3 text-sm text-warn">This item is public. Saving a change hides it until it is approved again.</p>
      )}
      {item.status === "ARCHIVED"
        ? <p className="mt-4 text-sm text-muted">This item is archived and cannot be edited.</p>
        : <div className="card mt-5 p-4"><LearningForm action={editLearningAction} submit="Save changes" item={item} /></div>}
    </div>
  );
}
