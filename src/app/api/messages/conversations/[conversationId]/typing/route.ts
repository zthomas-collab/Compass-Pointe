import type { NextRequest } from "next/server";
import { apiHandler } from "@/server/api";
import { getDriver } from "@/server/db";
import { sendTyping } from "@/server/modules/messaging";

export const dynamic = "force-dynamic";

/** POST — "is typing" for the other participants. Browsers send at most one every 3 seconds while typing. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await ctx.params;
  return apiHandler(req, { rate: ["msg-typing", 40, 60_000] }, async (user) => {
    await sendTyping(await getDriver(), user.id, conversationId, user.displayName);
    return { ok: true };
  });
}
