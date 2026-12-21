import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Driver } from "@/server/db";
import { resolveSession, startViewAs } from "@/server/modules/identity";
import { freshDb } from "./helpers/db";
import { grantRole, makeUser } from "./helpers/fixtures";

let db: Driver;
let admin: string, plain: string;

beforeAll(async () => {
  db = await freshDb();
  admin = await makeUser(db, "tech@example.test");
  plain = await makeUser(db, "plain@example.test");
  await grantRole(db, admin, "PLATFORM_ADMIN");
}, 60_000);
afterAll(() => db.close());

describe("view as", () => {
  it("lets a platform administrator open a synthetic citizen session with no roles", async () => {
    const viewer = await resolveSession(db, await startViewAs(db, admin, "citizen"));
    expect(viewer?.email).toBe("citizen.demo@example.invalid");
    expect(viewer?.platformRoles).toEqual([]);
    expect(viewer?.countyAdmin).toBe(false);
  });

  it("refuses anyone who is not a platform administrator", async () => {
    await expect(startViewAs(db, plain, "citizen")).rejects.toThrow(/Only platform administrators/);
  });

  it("explains when the seeded nonprofit account is missing", async () => {
    await expect(startViewAs(db, admin, "nonprofit")).rejects.toThrow(/db:seed/);
  });
});
