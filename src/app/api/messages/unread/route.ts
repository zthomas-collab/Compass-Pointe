import type { NextRequest } from "next/server";
import { apiHandler } from "@/server/api";
import { getDriver } from "@/server/db";
import { unreadSummary } from "@/server/modules/messaging";

export const dynamic = "force-dynamic";

/** GET — { total, byConversation } for the header badge and the chat dock. */
export async function GET(req: NextRequest) {
  return apiHandler(req, { rate: ["msg-unread", 240, 60_000] }, async (user) => unreadSummary(await getDriver(), user.id));
}
