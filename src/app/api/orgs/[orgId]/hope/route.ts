import type { NextRequest } from "next/server";
import { apiHandler, readJson } from "@/server/api";
import { getDriver } from "@/server/db";
import { askHope, clearHopeThread, getHopeThread } from "@/server/modules/hope";

export const dynamic = "force-dynamic";
// The model may call several tools before answering.
export const maxDuration = 300;

type Ctx = { params: Promise<{ orgId: string }> };

/** GET /api/orgs/:orgId/hope — the signed-in member's conversation with HOPE for this organization. */
export async function GET(req: NextRequest, ctx: Ctx) {
  const { orgId } = await ctx.params;
  return apiHandler(req, { rate: ["hope-read", 120, 60_000] }, async (user) => getHopeThread(await getDriver(), user.id, orgId));
}

/** POST /api/orgs/:orgId/hope { message } — asks HOPE; returns her reply. Each question costs model tokens, so the limit is tight. */
export async function POST(req: NextRequest, ctx: Ctx) {
  const { orgId } = await ctx.params;
  return apiHandler(req, { rate: ["hope-ask", 30, 10 * 60_000] }, async (user) =>
    askHope(await getDriver(), user.id, orgId, await readJson(req)));
}

/** DELETE /api/orgs/:orgId/hope — starts the conversation over (the saved profile stays). */
export async function DELETE(req: NextRequest, ctx: Ctx) {
  const { orgId } = await ctx.params;
  return apiHandler(req, { rate: ["hope-clear", 20, 60_000] }, async (user) => clearHopeThread(await getDriver(), user.id, orgId));
}
