import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { GuidanceNotice, LearningContent } from "@/components/learning-ui";
import { LEARNING_CATEGORY_LABELS } from "@/lib/learning";
import { getDriver } from "@/server/db";
import { getPublicResource } from "@/server/modules/learning";

export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const item = await getPublicResource(await getDriver(), (await params).id);
  return { title: item ? item.title : "Not found" };
}

/** One published video or article. Anything unpublished is a 404. */
export default async function LearnItemPage({ params }: Params) {
  const item = await getPublicResource(await getDriver(), (await params).id);
  if (!item) notFound();
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <Link href="/learn" className="text-sm text-brand underline">← Learn</Link>
      <h1 className="mt-2 break-words text-3xl">{item.title}</h1>
      <p className="mt-1 text-sm text-muted">
        {LEARNING_CATEGORY_LABELS[item.category]}{item.orgName && ` · From ${item.orgName}`}
        {item.lastReviewedAt && ` · Reviewed ${item.lastReviewedAt.toLocaleDateString("en-US", { dateStyle: "medium" })}`}
      </p>
      <p className="mt-3">{item.description}</p>
      <div className="mt-5"><LearningContent item={item} /></div>
      <GuidanceNotice />
    </div>
  );
}
