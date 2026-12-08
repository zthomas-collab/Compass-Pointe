import type { Metadata } from "next";
import { requireUser } from "@/server/session";
import { Inbox } from "@/components/messaging/inbox";

export const metadata: Metadata = { title: "Messages", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function MessagesPage() {
  await requireUser();
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-6">
      <h1 className="text-2xl font-bold">Messages</h1>
      <p className="mt-1 mb-4 text-sm text-muted">Conversations with other vendors, and Trading Post trades your organization accepted.</p>
      <Inbox selectedId={null} />
    </div>
  );
}
