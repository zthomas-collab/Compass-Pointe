import type { NextRequest } from "next/server";
import { apiHandler, readJson } from "@/server/api";
import { getDriver } from "@/server/db";
import { markRead } from "@/server/modules/messaging";

export const dynamic = "force-dynamic";

/** POST { seq } — moves the viewer's read position forward (drives unread badges and the other side's read receipts). */
export async function POST(req: NextRequest, ctx: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await ctx.params;
  return apiHandler(req, { rate: ["msg-mark", 300, 60_000] }, async (user) =>
    markRead(await getDriver(), user.id, conversationId, (await readJson(req)).seq));
}
