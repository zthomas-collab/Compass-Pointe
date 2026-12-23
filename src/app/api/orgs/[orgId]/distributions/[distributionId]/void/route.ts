import type { NextRequest } from "next/server";
import { apiHandler, readJson } from "@/server/api";
import { getDriver } from "@/server/db";
import { voidDistribution } from "@/server/modules/distributions";

export const dynamic = "force-dynamic";

/** POST { reason } — puts a checkout's stock back. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ orgId: string; distributionId: string }> }) {
  const { orgId, distributionId } = await ctx.params;
  return apiHandler(req, { rate: ["inv-void", 30, 60_000] }, async (user) =>
    voidDistribution(await getDriver(), user.id, orgId, distributionId, (await readJson(req)).reason));
}
