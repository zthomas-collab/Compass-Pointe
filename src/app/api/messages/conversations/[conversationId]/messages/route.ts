import type { NextRequest } from "next/server";
import { apiHandler, query, readJson } from "@/server/api";
import { getDriver } from "@/server/db";
import { listMessages, sendMessage } from "@/server/modules/messaging";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ conversationId: string }> };

/** GET ...?beforeSeq=&afterSeq=&limit= — a page of messages (oldest first), read receipts, and what the viewer may do. */
export async function GET(req: NextRequest, ctx: Ctx) {
  const { conversationId } = await ctx.params;
  return apiHandler(req, { rate: ["msg-read", 600, 60_000] }, async (user) =>
    listMessages(await getDriver(), user.id, conversationId, query(req)));
}

/** POST { body, clientMsgId?, asOrgId? } — sends a message. Retrying with the same clientMsgId never duplicates it. */
export async function POST(req: NextRequest, ctx: Ctx) {
  const { conversationId } = await ctx.params;
  return apiHandler(req, { rate: ["msg-send", 60, 60_000] }, async (user) =>
    sendMessage(await getDriver(), user.id, conversationId, await readJson(req)));
}
