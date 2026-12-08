import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireUser } from "@/server/session";
import { Inbox } from "@/components/messaging/inbox";

export const metadata: Metadata = { title: "Messages", robots: { index: false } };
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function ConversationPage({ params }: { params: Promise<{ conversationId: string }> }) {
  await requireUser();
  const { conversationId } = await params;
  if (!UUID_RE.test(conversationId)) notFound();
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-6">
      <h1 className="sr-only">Messages</h1>
      <Inbox selectedId={conversationId} />
    </div>
  );
}
