import type { NextRequest } from "next/server";
import { apiHandler, readUpload } from "@/server/api";
import { getDriver } from "@/server/db";
import { uploadMessageAttachment } from "@/server/modules/messaging";
import { getScanner } from "@/server/scanner";
import { getObjectStore } from "@/server/storage";

export const dynamic = "force-dynamic";

/**
 * POST multipart { file } — uploads a PDF or image into the conversation. It stays private to the uploader until
 * they send a message with { attachmentIds: [id] }; unsent uploads are deleted after a day.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await ctx.params;
  return apiHandler(req, { rate: ["msg-upload", 30, 600_000] }, async (user) =>
    uploadMessageAttachment(await getDriver(), getObjectStore(), getScanner(), user.id, conversationId, await readUpload(req)));
}
