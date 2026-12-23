import { NextResponse, type NextRequest } from "next/server";
import { getDriver } from "@/server/db";
import { AppError, httpStatus } from "@/server/errors";
import { readDocument } from "@/server/modules/sitreps";
import { rateLimit } from "@/server/rate-limit";
import { getCurrentUser } from "@/server/session";
import { getObjectStore } from "@/server/storage";

export const dynamic = "force-dynamic";

/** GET /api/documents/:id[?format=csv]. A situation report as PDF, or its numbers as CSV. Always downloaded, never cached, audited. */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  const refuse = (status: number, headers: Record<string, string> = {}) => new NextResponse(null, { status, headers: { "Cache-Control": "no-store", ...headers } });
  if (!user) return refuse(401);
  // A link on another site must not put a download in this administrator's audit trail.
  if (req.headers.get("sec-fetch-site") === "cross-site") return refuse(403);
  const rl = rateLimit(`document:${user.id}`, 60, 60_000);
  if (!rl.ok) return refuse(429, { "Retry-After": String(rl.retryAfterSec) });
  try {
    const f = await readDocument(await getDriver(), getObjectStore(), user.id, id, req.nextUrl.searchParams.get("format") === "csv" ? "csv" : "pdf");
    return new NextResponse(new Uint8Array(f.bytes), {
      headers: {
        "Content-Type": f.contentType,
        "Content-Length": String(f.bytes.length),
        "Content-Disposition": `attachment; filename="${f.name}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    if (err instanceof AppError) return refuse(httpStatus(err));
    throw err;
  }
}
