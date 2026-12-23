import type { NextRequest } from "next/server";
import { apiHandler, readJson } from "@/server/api";
import { getDriver } from "@/server/db";
import { checkout } from "@/server/modules/distributions";

export const dynamic = "force-dynamic";

/** POST — records a counter checkout. Safe to send again with the same clientRef. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await ctx.params;
  return apiHandler(req, { rate: ["inv-checkout", 60, 60_000] }, async (user) =>
    checkout(await getDriver(), user.id, orgId, await readJson(req)));
}
