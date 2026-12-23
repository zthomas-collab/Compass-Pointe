import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn(async () => ({ bytes: Buffer.from("x"), contentType: "application/pdf", name: "r.pdf" })));
vi.mock("@/server/session", () => ({ getCurrentUser: async () => ({ id: "u" }) }));
vi.mock("@/server/db", () => ({ getDriver: async () => ({}) }));
vi.mock("@/server/storage", () => ({ getObjectStore: () => ({}) }));
vi.mock("@/server/modules/sitreps", () => ({ readDocument: read }));

import { GET } from "@/app/api/documents/[id]/route";

it("a link on another site cannot start an audited download", async () => {
  const get = (site?: string) => GET(new NextRequest("http://localhost/api/documents/1", { headers: site ? { "sec-fetch-site": site } : {} }), { params: Promise.resolve({ id: "1" }) });
  expect((await get("cross-site")).status).toBe(403);
  expect(read).not.toHaveBeenCalled();
  for (const site of ["same-origin", "none", undefined]) expect((await get(site)).status).toBe(200);
});
