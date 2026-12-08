import type { NextRequest } from "next/server";
import { apiHandler } from "@/server/api";
import { getDriver } from "@/server/db";
import { deleteMessage } from "@/server/modules/messaging";

export const dynamic = "force-dynamic";

/** DELETE — the sender removes their message's text (the slot stays as "Message deleted"). */
export async function DELETE(req: NextRequest, ctx: { params: Promise<{ messageId: string }> }) {
  const { messageId } = await ctx.params;
  return apiHandler(req, { rate: ["msg-delete", 30, 60_000] }, async (user) => {
    await deleteMessage(await getDriver(), user.id, messageId);
    return { ok: true };
  });
}
