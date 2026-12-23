import type { Metadata } from "next";
import Link from "next/link";
import { LearningForm, ModerationForm } from "@/components/learning-forms";
import { LearningContent, LearningStatusBadge } from "@/components/learning-ui";
import { LEARNING_CATEGORY_LABELS, LEARNING_KIND_LABELS, LEARNING_STATUSES, LEARNING_STATUS_LABELS } from "@/lib/learning";
import { getDriver } from "@/server/db";
import { listForModeration } from "@/server/modules/learning";
import { requireUser } from "@/server/session";
import { moderateLearningAction, submitLearningAction } from "../../learn/actions";
import { gateAdminError } from "../events/gate";

export const metadata: Metadata = { title: "Learning library", robots: { index: false } };
export const dynamic = "force-dynamic";
const fmt = (d: Date) => d.toLocaleDateString("en-US", { dateStyle: "medium" });

/** Executive only: review what was submitted, publish directly, archive. */
export default async function AdminLearningPage({ searchParams }: { searchParams: Promise<{ status?: string; added?: string }> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const status = LEARNING_STATUSES.find((s) => s === sp.status) ?? "PENDING_REVIEW";
  let items;
  try {
    items = await listForModeration(await getDriver(), user.id, status);
  } catch (err) {
    return gateAdminError(err);
  }
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/admin" className="text-sm text-brand underline">← Administration</Link>
      <h1 className="mt-2 text-2xl font-bold">Learning library</h1>
      <p className="text-sm text-muted">Videos and articles on the public <Link className="underline" href="/learn">Learn page</Link>. Nothing appears there until it is approved here.</p>
      {sp.added && <p role="status" className="mt-3 rounded-md bg-ok-bg p-3 text-sm text-ok">Published. It is on the Learn page now.</p>}
      <form method="get" className="card mt-4 flex flex-wrap items-end gap-3 p-4">
        <label className="field"><span>Status</span>
          <select className="input" name="status" defaultValue={status} key={status}>
            {LEARNING_STATUSES.map((s) => <option key={s} value={s}>{LEARNING_STATUS_LABELS[s]}</option>)}
          </select></label>
        <button className="btn btn-primary" type="submit">Filter</button>
      </form>
      <ul className="mt-5 grid gap-4" aria-label="Items">
        {items.map((i) => (
          <li key={i.id} className="card p-4">
            <h2 className="break-words text-lg font-semibold">{i.title}</h2>
            <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
              <LearningStatusBadge status={i.status} />
              <span className="text-muted">{LEARNING_KIND_LABELS[i.kind]} · {LEARNING_CATEGORY_LABELS[i.category]}</span>
            </p>
            <p className="mt-1 text-xs text-muted">
              {i.orgName && `${i.orgName} · `}<span className="break-all">{i.submitterEmail}</span> · added {fmt(i.createdAt)}
              {i.lastReviewedAt && ` · reviewed ${fmt(i.lastReviewedAt)}`}
            </p>
            <p className="mt-2 text-sm">{i.description}</p>
            <details className="mt-2">
              <summary className="cursor-pointer text-sm font-semibold underline">{i.kind === "VIDEO" ? "Watch the video" : "Read the article"}</summary>
              <div className="mt-3"><LearningContent item={i} /></div>
            </details>
            {i.reviewNote && <p className="mt-2 text-sm"><strong>Last note:</strong> {i.reviewNote}</p>}
            {i.status !== "ARCHIVED" && <p className="mt-2 text-sm"><Link className="text-brand underline" href={`/dashboard/learning/${i.id}`}>Edit<span className="sr-only"> {i.title}</span></Link></p>}
            <div className="mt-3 border-t border-line pt-3"><ModerationForm action={moderateLearningAction} item={i} /></div>
          </li>
        ))}
        {items.length === 0 && <li className="text-sm text-muted">{status === "PENDING_REVIEW" ? "Nothing is waiting for review." : "Nothing here."}</li>}
      </ul>
      <section className="card mt-6 p-4" aria-labelledby="add-h">
        <h2 id="add-h" className="mb-2 text-lg font-semibold">Add a video or article</h2>
        <LearningForm action={submitLearningAction} submit="Publish now" />
      </section>
    </div>
  );
}
