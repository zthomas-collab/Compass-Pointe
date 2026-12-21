import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Driver } from "@/server/db";
import { runIn } from "@/server/db/context";
import { endViewAs, resolveSession, revokeSession, setPassword, signInWithPassword, startViewAs } from "@/server/modules/identity";
import { hashToken } from "@/server/modules/shared";
import { freshDb } from "./helpers/db";
import { grantRole, makeUser } from "./helpers/fixtures";

let db: Driver;
const PW = "a long enough test password";

const signIn = async (email: string) => (await signInWithPassword(db, { email, password: PW })).sessionToken;
const sys = <T,>(sql: string, params: unknown[]) => runIn(db, { kind: "system" }, (tx) => tx.query<T>(sql, params));
const expiry = async (token: string) =>
  (await sys<{ expires_at: Date }>(`SELECT expires_at FROM sessions WHERE token_hash = $1`, [hashToken(token)]))[0].expires_at.getTime();

beforeAll(async () => {
  db = await freshDb();
  const admin = await makeUser(db, "tech@example.test");
  await makeUser(db, "plain@example.test");
  await grantRole(db, admin, "PLATFORM_ADMIN");
  await setPassword(db, "tech@example.test", PW, "test");
  await setPassword(db, "plain@example.test", PW, "test");
}, 60_000);
afterAll(() => db.close());

describe("view as", () => {
  it("opens a role-free citizen session that ends when the administrator's session does", async () => {
    const adminToken = await signIn("tech@example.test");
    const demoToken = await startViewAs(db, adminToken, "citizen");
    const viewer = await resolveSession(db, demoToken);
    expect(viewer?.email).toBe("citizen.demo@example.invalid");
    expect(viewer?.platformRoles).toEqual([]);
    expect(viewer?.countyAdmin).toBe(false);
    expect(await expiry(demoToken)).toBe(await expiry(adminToken));
  });

  it("refuses non-administrators and revoked administrator sessions", async () => {
    await expect(startViewAs(db, await signIn("plain@example.test"), "citizen")).rejects.toThrow(/platform administrators/);
    const adminToken = await signIn("tech@example.test");
    await revokeSession(db, adminToken);
    await expect(startViewAs(db, adminToken, "citizen")).rejects.toThrow(/platform administrators/);
  });

  it("refuses a demo account that has been given administrator roles", async () => {
    const [citizen] = await sys<{ id: string }>(`SELECT id FROM users WHERE email = 'citizen.demo@example.invalid'`, []);
    await grantRole(db, citizen.id, "PLATFORM_ADMIN");
    await expect(startViewAs(db, await signIn("tech@example.test"), "citizen")).rejects.toThrow(/holds administrator roles/);
    await sys(`UPDATE role_assignments SET revoked_at = now() WHERE user_id = $1`, [citizen.id]);
  });

  it("ending a view revokes the demo session and is audited", async () => {
    const adminToken = await signIn("tech@example.test");
    const demoToken = await startViewAs(db, adminToken, "citizen");
    await endViewAs(db, adminToken, demoToken);
    expect(await resolveSession(db, demoToken)).toBeNull();
    const audits = await sys<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'VIEW_AS_ENDED'`, []);
    expect(audits[0].n).toBe(1);
  });

  it("explains how to restore a missing nonprofit demo account", async () => {
    await expect(startViewAs(db, await signIn("tech@example.test"), "nonprofit")).rejects.toThrow(/db:reset/);
  });
});
