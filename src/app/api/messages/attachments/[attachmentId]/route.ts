import { NextResponse, type NextRequest } from "next/server";
import { apiHandler } from "@/server/api";
import { getDriver } from "@/server/db";
import { findMessageAttachment, removePendingAttachment } from "@/server/modules/messaging";
import { rateLimit } from "@/server/rate-limit";
import { getCurrentUser } from "@/server/session";
import { getObjectStore } from "@/server/storage";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ attachmentId: string }> };

/**
 * GET — the file, only to people who can read its conversation now. Images are shown inline; PDFs always download
 * (never rendered by the browser from this origin). Never cached.
 */
export async function GET(_req: NextRequest, ctx: Ctx) {
  const { attachmentId } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return new NextResponse(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  const rl = rateLimit(`msg-file:${user.id}`, 600, 60_000);
  if (!rl.ok) return new NextResponse(null, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });
  const f = await findMessageAttachment(await getDriver(), user.id, attachmentId);
  if (!f) return new NextResponse(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  const bytes = await getObjectStore().get(f.storageKey);
  if (!bytes) return new NextResponse(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  const name = f.fileName.replace(/[^A-Za-z0-9._ -]/g, "_");
  const inline = f.contentType === "image/webp";
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": f.contentType,
      "Content-Length": String(bytes.length),
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${name}"`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, no-store",
      Vary: "Cookie",
    },
  });
}

/** DELETE — removes one of your own files that has not been sent yet. */
export async function DELETE(req: NextRequest, ctx: Ctx) {
  const { attachmentId } = await ctx.params;
  return apiHandler(req, { rate: ["msg-upload-del", 60, 60_000] }, async (user) => {
    await removePendingAttachment(await getDriver(), getObjectStore(), user.id, attachmentId);
    return { ok: true };
  });
}
