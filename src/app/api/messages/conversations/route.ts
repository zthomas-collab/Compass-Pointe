import type { NextRequest } from "next/server";
import { apiHandler, query, readJson } from "@/server/api";
import { getDriver } from "@/server/db";
import { listConversations, startDirectConversation } from "@/server/modules/messaging";

export const dynamic = "force-dynamic";

/** GET /api/messages/conversations?q=&before=&limit= — the inbox, most recent activity first, with unread counts. */
export async function GET(req: NextRequest) {
  return apiHandler(req, { rate: ["msg-list", 240, 60_000] }, async (user) =>
    listConversations(await getDriver(), user.id, query(req)));
}

/** POST /api/messages/conversations { toOrgId, fromOrgId?, body? } — opens (or returns) the direct conversation with a vendor. */
export async function POST(req: NextRequest) {
  return apiHandler(req, { rate: ["msg-start", 30, 3_600_000] }, async (user) =>
    startDirectConversation(await getDriver(), user.id, await readJson(req)));
}
