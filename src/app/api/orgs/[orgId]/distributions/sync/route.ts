import type { NextRequest } from "next/server";
import { apiHandler, readJson } from "@/server/api";
import { getDriver } from "@/server/db";
import { syncCheckouts } from "@/server/modules/distributions";

export const dynamic = "force-dynamic";

/** Fifty checkouts of fifty lines fit well inside this. */
const MAX_BYTES = 512 * 1024;

/** POST — records checkouts made offline, one answer each. Safe to send again with the same clientRefs. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await ctx.params;
  return apiHandler(req, { rate: ["inv-sync", 30, 60_000] }, async (user) =>
    syncCheckouts(await getDriver(), user.id, orgId, await readJson(req, MAX_BYTES)));
}
