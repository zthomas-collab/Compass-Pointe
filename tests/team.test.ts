import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Driver } from "@/server/db";
import { runIn } from "@/server/db/context";
import { resolveSession } from "@/server/modules/identity";
import { listMyOrganizations } from "@/server/modules/organizations";
import { acceptInvitation, getInvitation, getTeam, inviteMember, removeMember, revokeInvitation, setInventoryLevel } from "@/server/modules/team";
import { freshDb } from "./helpers/db";
import { makeOrg, makeUser } from "./helpers/fixtures";

/** Staff invitations and stock access (migration 0026). */

let db: Driver;
let org: string, admin: string, editor: string, outsider: string;
const code = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e as { code?: string }).code ?? "ERR");
const sys = <T>(sql: string, params: unknown[] = []) => runIn(db, { kind: "system" }, (tx) => tx.query<T>(sql, params));
const account = { displayName: "Casey Counter", password: "correct horse battery", passwordConfirm: "correct horse battery" };
async function emailedToken(to: string): Promise<string> {
  const r = await sys<{ body_text: string }>(`SELECT body_text FROM notification_jobs WHERE recipient_email = $1 ORDER BY created_at DESC, id LIMIT 1`, [to]);
  return /token=(\S+)/.exec(r[0].body_text)![1];
}
async function invite(email: string, over: Record<string, unknown> = {}) {
  await inviteMember(db, admin, org, { email, role: "VIEWER", inventoryLevel: "", ...over });
  return emailedToken(email);
}

beforeAll(async () => {
  db = await freshDb();
  [admin, editor, outsider] = await Promise.all(["t-admin", "t-editor", "t-out"].map((n) => makeUser(db, `${n}@example.test`)));
  org = await makeOrg(db, { name: "Team Org", members: [{ userId: admin, role: "ORG_ADMIN" }, { userId: editor, role: "EDITOR" }] });
});
afterAll(async () => db?.close());

describe("invitations", () => {
  it("creates an account, joins with stock access, and works once", async () => {
    const token = await invite("new@example.test", { inventoryLevel: "COUNTER" });
    expect(await getInvitation(db, token)).toMatchObject({ email: "new@example.test", hasAccount: false, inventoryLevel: "COUNTER" });
    const r = await acceptInvitation(db, token, { newAccount: account });
    const user = await resolveSession(db, r.sessionToken);
    expect(user?.email).toBe("new@example.test");
    expect((await listMyOrganizations(db, user!.id)).map((o) => o.id)).toEqual([org]);
    expect((await getTeam(db, admin, org)).members.find((m) => m.userId === user!.id)).toMatchObject({ role: "VIEWER", inventoryLevel: "COUNTER" });
    expect(await getInvitation(db, token)).toBeNull();
    expect(await code(acceptInvitation(db, token, { newAccount: account }))).toBe("NOT_FOUND");
    expect(await code(invite("new@example.test"))).toBe("CONFLICT");
  });

  it("is only for the invited email, and never enters an existing account without sign-in", async () => {
    const invited = await makeUser(db, "existing@example.test");
    const token = await invite("existing@example.test");
    expect(await code(acceptInvitation(db, token, { userId: outsider }))).toBe("FORBIDDEN");
    expect(await code(acceptInvitation(db, token, { newAccount: account }))).toBe("CONFLICT");
    expect(await listMyOrganizations(db, outsider)).toEqual([]);
    expect(await acceptInvitation(db, token, { userId: invited })).toEqual({ orgId: org, sessionToken: undefined });
  });

  it("stops working when replaced, revoked or expired", async () => {
    const first = await invite("later@example.test");
    const second = await invite("later@example.test");
    expect(await getInvitation(db, first)).toBeNull();
    const pending = (await getTeam(db, admin, org)).invitations.find((i) => i.email === "later@example.test")!;
    await revokeInvitation(db, admin, org, pending.id);
    expect(await code(acceptInvitation(db, second, { newAccount: account }))).toBe("NOT_FOUND");
    const third = await invite("later@example.test");
    await sys(`UPDATE org_invitations SET expires_at = now() - interval '1 minute' WHERE accepted_at IS NULL AND revoked_at IS NULL`);
    expect(await getInvitation(db, third)).toBeNull();
  });

  it("only administrators manage the team", async () => {
    const input = { email: "x@example.test", role: "ORG_ADMIN", inventoryLevel: "" };
    expect(await code(inviteMember(db, editor, org, input))).toBe("FORBIDDEN");
    expect(await code(inviteMember(db, outsider, org, input))).toBe("NOT_FOUND");
    expect(await code(setInventoryLevel(db, editor, org, { memberId: editor, inventoryLevel: "MANAGER" }))).toBe("FORBIDDEN");
    expect(await code(getTeam(db, editor, org))).toBe("FORBIDDEN");
  });
});

describe("removal", () => {
  it("ends membership, stock access and that person's invitations; the last administrator stays", async () => {
    expect(await code(removeMember(db, admin, org, admin))).toBe("CONFLICT");
    const second = await makeUser(db, "second@example.test");
    await acceptInvitation(db, await invite("second@example.test", { role: "ORG_ADMIN", inventoryLevel: "MANAGER" }), { userId: second });
    await inviteMember(db, second, org, { email: "friend@example.test", role: "ORG_ADMIN", inventoryLevel: "" });
    const friend = await emailedToken("friend@example.test");
    await removeMember(db, admin, org, second);
    expect(await getInvitation(db, friend)).toBeNull();
    expect(await sys(`SELECT 1 FROM org_inventory_grants WHERE user_id = $1 AND revoked_at IS NULL`, [second])).toEqual([]);
    expect(await code(getTeam(db, second, org))).toBe("NOT_FOUND");
    // Coming back needs a new invitation, and does not bring old stock access with it.
    await acceptInvitation(db, await invite("second@example.test"), { userId: second });
    expect((await getTeam(db, admin, org)).members.find((m) => m.userId === second)).toMatchObject({ role: "VIEWER", inventoryLevel: null });
  });
});
