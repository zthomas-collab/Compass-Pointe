import type { Metadata } from "next";
import Link from "next/link";
import { gateAdminError } from "@/app/admin/events/gate";
import { LearningForm } from "@/components/learning-forms";
import { LearningStatusBadge } from "@/components/learning-ui";
import { LEARNING_CATEGORY_LABELS, LEARNING_KIND_LABELS } from "@/lib/learning";
import { getDriver } from "@/server/db";
import { listMine } from "@/server/modules/learning";
import { listMyOrganizations } from "@/server/modules/organizations";
import { requireUser } from "@/server/session";
import { submitLearningAction } from "../../learn/actions";

export const metadata: Metadata = { title: "Learning materials", robots: { index: false } };
export const dynamic = "force-dynamic";

/** Editors of organizations and county administrators add videos and articles here; an executive reviews them. */
export default async function MyLearningPage({ searchParams }: { searchParams: Promise<{ submitted?: string }> }) {
  const user = await requireUser();
  const { submitted } = await searchParams;
  const db = await getDriver();
  let items;
  try {
    items = await listMine(db, user.id);
  } catch (err) {
    return gateAdminError(err);
  }
  const orgs = (await listMyOrganizations(db, user.id))
    .filter((o) => o.status === "APPROVED" && !o.publicationSuspended && o.membershipStatus === "ACTIVE" && (o.role === "ORG_ADMIN" || o.role === "EDITOR"))
    .map((o) => ({ id: o.id, name: o.displayName }));
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <Link href="/dashboard" className="text-sm text-brand underline">← Dashboard</Link>
      <h1 className="mt-2 text-2xl font-bold">Learning materials</h1>
      <p className="mt-1 text-sm text-muted">
        Share a YouTube video or a written guide with the public on the <Link className="underline" href="/learn">Learn page</Link>. An administrator
        reviews each one first. The decision appears here.
      </p>
      {submitted && <p role="status" className="mt-3 rounded-md bg-ok-bg p-3 text-sm text-ok">Thank you. Your item is waiting for review.</p>}
      <section className="card mt-5 p-4" aria-labelledby="mine-h">
        <h2 id="mine-h" className="text-lg font-semibold">Your submissions</h2>
        <ul className="mt-2 divide-y divide-line">
          {items.map((i) => (
            <li key={i.id} className="py-3">
              <Link className="font-medium text-brand underline" href={`/dashboard/learning/${i.id}`}>{i.title}</Link> <LearningStatusBadge status={i.status} />
              <p className="text-xs text-muted">{LEARNING_KIND_LABELS[i.kind]} · {LEARNING_CATEGORY_LABELS[i.category]}{i.orgName && ` · ${i.orgName}`}</p>
              {i.reviewNote && i.status !== "PENDING_REVIEW" && <p className="mt-1 text-sm"><strong>Reviewer:</strong> {i.reviewNote}</p>}
            </li>
          ))}
          {items.length === 0 && <li className="py-3 text-sm text-muted">Nothing submitted yet.</li>}
        </ul>
      </section>
      <section className="card mt-5 p-4" aria-labelledby="add-h">
        <h2 id="add-h" className="mb-2 text-lg font-semibold">Add a video or article</h2>
        <LearningForm action={submitLearningAction} submit="Submit for review" orgs={orgs} />
      </section>
    </div>
  );
}
