import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { HopeChat } from "@/components/hope";
import { getDriver } from "@/server/db";
import { AppError } from "@/server/errors";
import { getHopeThread, hopeConfigured } from "@/server/modules/hope";
import { requireUser } from "@/server/session";

export const metadata: Metadata = { title: "HOPE — operations assistant", robots: { index: false } };
export const dynamic = "force-dynamic";

/** HOPE full size, for long work such as after-action reports. Active members of the organization only. */
export default async function HopePage({ params }: { params: Promise<{ orgId: string }> }) {
  const user = await requireUser();
  const { orgId } = await params;
  let orgName: string;
  try {
    ({ orgName } = await getHopeThread(await getDriver(), user.id, orgId));
  } catch (err) {
    if (err instanceof AppError && err.code === "NOT_FOUND") notFound();
    throw err;
  }
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-6">
      <Link href="/dashboard" className="text-sm text-brand underline">← Dashboard</Link>
      <h1 className="mt-2 text-3xl">HOPE</h1>
      <p className="mt-1 text-sm text-muted">
        Humanitarian Operations &amp; Preparedness Engine for {orgName}. HOPE can read your sites, stock, projects, offers and
        Trading Post listings, but never changes them. Your conversation is visible only to you.
      </p>
      {!hopeConfigured() && (
        <p role="alert" className="mt-3 rounded-md bg-warn-bg p-3 text-sm text-warn">
          HOPE isn&apos;t connected yet. A server administrator needs to set a Bedrock API key (AWS_BEARER_TOKEN_BEDROCK).
        </p>
      )}
      <section className="card mt-4" aria-label="Conversation with HOPE">
        <HopeChat orgId={orgId} size="page" />
      </section>
    </div>
  );
}
