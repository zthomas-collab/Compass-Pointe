import type { NextRequest } from "next/server";
import { apiHandler, query } from "@/server/api";
import { getDriver } from "@/server/db";
import { getMetrics } from "@/server/modules/metrics";

export const dynamic = "force-dynamic";

/** GET /api/admin/metrics?event=&org=. The headquarters picture as JSON, for platform administrators. */
export async function GET(req: NextRequest) {
  return apiHandler(req, { rate: ["hq-metrics", 60, 60_000] }, async (user) => getMetrics(await getDriver(), user.id, query(req)));
}
