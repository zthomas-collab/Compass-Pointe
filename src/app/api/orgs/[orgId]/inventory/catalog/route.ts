import type { NextRequest } from "next/server";
import { apiHandler } from "@/server/api";
import { getDriver } from "@/server/db";
import { getCatalog } from "@/server/modules/distributions";

export const dynamic = "force-dynamic";

/** GET ?siteId= — what one site can hand out now, for the counter. */
export async function GET(req: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await ctx.params;
  return apiHandler(req, { rate: ["inv-catalog", 120, 60_000] }, async (user) =>
    getCatalog(await getDriver(), user.id, orgId, req.nextUrl.searchParams.get("siteId")));
}
