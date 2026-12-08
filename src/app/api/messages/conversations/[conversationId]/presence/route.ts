import type { NextRequest } from "next/server";
import { apiHandler } from "@/server/api";
import { getDriver } from "@/server/db";
import { conversationPresence } from "@/server/modules/messaging";

export const dynamic = "force-dynamic";

/** GET — online status of each participating organization. */
export async function GET(req: NextRequest, ctx: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await ctx.params;
  return apiHandler(req, { rate: ["msg-presence", 120, 60_000] }, async (user) =>
    ({ orgs: await conversationPresence(await getDriver(), user.id, conversationId) }));
}
