import type { NextRequest } from "next/server";
import { apiHandler } from "@/server/api";
import { getDriver } from "@/server/db";
import { searchDirectRecipients } from "@/server/modules/messaging";

export const dynamic = "force-dynamic";

/** GET ?q= — vendors the viewer can start a direct conversation with. */
export async function GET(req: NextRequest) {
  return apiHandler(req, { rate: ["msg-recipients", 120, 60_000] }, async (user) =>
    ({ orgs: await searchDirectRecipients(await getDriver(), user.id, req.nextUrl.searchParams.get("q") ?? "") }));
}
