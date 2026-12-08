import { NextResponse, type NextRequest } from "next/server";
import { getDriver } from "@/server/db";
import { findListingPhoto } from "@/server/modules/trading-post";
import { rateLimit } from "@/server/rate-limit";
import { getCurrentUser } from "@/server/session";
import { getObjectStore } from "@/server/storage";

export const dynamic = "force-dynamic";

/** GET /api/trading-post/photos/:photoId — a listing photo, only to people who may see the listing. Never cached publicly. */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ photoId: string }> }) {
  const { photoId } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return new NextResponse(null, { status: 404 });
  const rl = rateLimit(`trade-img:${user.id}`, 600, 60_000);
  if (!rl.ok) return new NextResponse(null, { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } });

  const photo = await findListingPhoto(await getDriver(), user.id, photoId);
  if (!photo) return new NextResponse(null, { status: 404 });
  const bytes = await getObjectStore().get(photo.storageKey);
  if (!bytes) return new NextResponse(null, { status: 404 });

  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "image/webp",
      "Content-Length": String(bytes.length),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-store",
      Vary: "Cookie",
      ETag: `"${photo.id}"`,
    },
  });
}
