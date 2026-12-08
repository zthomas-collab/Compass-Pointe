import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Driver } from "@/server/db";
import { runIn } from "@/server/db/context";
import { BUILT_IN_OWNER_ADMIN_EMAILS, ensureOwnerAdmins, ownerAdminEmails } from "@/server/owner-admin";
import { freshDb } from "./helpers/db";
import { makeOrg } from "./helpers/fixtures";

let db: Driver;
beforeAll(async () => {
  db = await freshDb();
});
afterAll(async () => {
  await db.close();
});

const roles = (userId: string) =>
  runIn(db, { kind: "system" }, (tx) =>
    tx.query<{ role: string }>(`SELECT role::text FROM role_assignments WHERE user_id = $1 AND revoked_at IS NULL ORDER BY role`, [userId]),
  ).then((r) => r.map((x) => x.role));

describe("ownerAdminEmails", () => {
  it("parses, lowercases, de-duplicates and drops invalid entries", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(ownerAdminEmails({ OWNER_ADMIN_EMAILS: " Owner@Example.test, owner@example.test,not-an-email,,b@example.test" })).toEqual([
      ...BUILT_IN_OWNER_ADMIN_EMAILS,
      "owner@example.test",
      "b@example.test",
    ]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
  it("always includes the built-in owner, even when the setting is unset", () => {
    expect(BUILT_IN_OWNER_ADMIN_EMAILS).toContain("zthomas@hiraethventures.com");
    expect(ownerAdminEmails({})).toEqual([...BUILT_IN_OWNER_ADMIN_EMAILS]);
  });
  it("does not list the built-in owner twice when the setting repeats it", () => {
    expect(ownerAdminEmails({ OWNER_ADMIN_EMAILS: "ZThomas@HiraethVentures.com" })).toEqual([...BUILT_IN_OWNER_ADMIN_EMAILS]);
  });
});

describe("ensureOwnerAdmins", () => {
  it("makes the built-in owner a full admin with no setting at all", async () => {
    const results = await ensureOwnerAdmins(db, { NODE_ENV: "production" });
    const owner = results.find((r) => r.email === "zthomas@hiraethventures.com");
    expect(owner).toBeDefined();
    expect(await roles(owner!.userId)).toEqual(["PLATFORM_ADMIN", "ROAD_VERIFIER", "SECURITY_ADMIN"]);
  });

  it("in production grants exactly the platform-wide roles, idempotently and audited once", async () => {
    const env = { NODE_ENV: "production", OWNER_ADMIN_EMAILS: "prod.owner@example.test" };
    const first = (await ensureOwnerAdmins(db, env)).find((r) => r.email === "prod.owner@example.test")!;
    expect(first.granted.sort()).toEqual(["PLATFORM_ADMIN", "ROAD_VERIFIER", "SECURITY_ADMIN"]);
    expect(await roles(first.userId)).toEqual(["PLATFORM_ADMIN", "SECURITY_ADMIN", "ROAD_VERIFIER"].sort());

    const second = (await ensureOwnerAdmins(db, env)).find((r) => r.email === "prod.owner@example.test")!;
    expect(second.granted).toEqual([]);
    expect(second.userId).toBe(first.userId);
    const audits = await runIn(db, { kind: "system" }, (tx) =>
      tx.query(`SELECT 1 FROM audit_logs WHERE subject_id = $1 AND action = 'ROLE_GRANTED'`, [first.userId]),
    );
    expect(audits).toHaveLength(1);
    const orgs = await runIn(db, { kind: "system" }, (tx) =>
      tx.query(`SELECT 1 FROM organization_memberships WHERE user_id = $1`, [first.userId]),
    );
    expect(orgs).toHaveLength(0);
  });

  it("restores a role that was revoked while the email is still configured", async () => {
    const env = { NODE_ENV: "production", OWNER_ADMIN_EMAILS: "restore@example.test" };
    const r = (await ensureOwnerAdmins(db, env)).find((x) => x.email === "restore@example.test")!;
    await runIn(db, { kind: "system" }, (tx) =>
      tx.query(`UPDATE role_assignments SET revoked_at = now() WHERE user_id = $1 AND role = 'SECURITY_ADMIN'`, [r.userId]),
    );
    const again = (await ensureOwnerAdmins(db, env)).find((x) => x.email === "restore@example.test")!;
    expect(again.granted).toEqual(["SECURITY_ADMIN"]);
  });

  it("outside production also joins synthetic demo orgs and gets a demo responder role, but not real orgs", async () => {
    const demoOrg = await makeOrg(db, { name: "Demo org" }); // fixtures are is_synthetic
    const realOrg = await runIn(db, { kind: "system" }, (tx) =>
      tx.query<{ id: string }>(
        `INSERT INTO organizations (legal_name, display_name, org_type, status, contact_email)
         VALUES ('Real Org', 'Real Org', 'NONPROFIT', 'PENDING_VERIFICATION', 'real@example.test') RETURNING id`,
      ),
    ).then((r) => r[0].id);

    const dev = (await ensureOwnerAdmins(db, { NODE_ENV: "development", OWNER_ADMIN_EMAILS: "dev.owner@example.test" })).find((x) => x.email === "dev.owner@example.test")!;
    expect(await roles(dev.userId)).toEqual(["AUTHORIZED_RESPONDER", "PLATFORM_ADMIN", "ROAD_VERIFIER", "SECURITY_ADMIN"]);
    const memberships = await runIn(db, { kind: "system" }, (tx) =>
      tx.query<{ org_id: string; role: string }>(`SELECT org_id, role::text FROM organization_memberships WHERE user_id = $1`, [dev.userId]),
    );
    expect(memberships.map((m) => m.org_id)).toContain(demoOrg);
    expect(memberships.map((m) => m.org_id)).not.toContain(realOrg);
    expect(new Set(memberships.map((m) => m.role))).toEqual(new Set(["ORG_ADMIN"]));

    const again = (await ensureOwnerAdmins(db, { NODE_ENV: "development", OWNER_ADMIN_EMAILS: "dev.owner@example.test" })).find((x) => x.email === "dev.owner@example.test")!;
    expect(again.granted).toEqual([]);
  });
});

describe("OWNER_ADMIN_PASSWORD", () => {
  it("sets the built-in owner's password, then leaves it alone until the setting changes", async () => {
    const { signInWithPassword } = await import("@/server/modules/identity");
    const { applyOwnerPassword } = await import("@/server/owner-admin");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await ensureOwnerAdmins(db, { NODE_ENV: "production", OWNER_ADMIN_PASSWORD: "owner password one" });
    expect((await signInWithPassword(db, { email: "zthomas@hiraethventures.com", password: "owner password one" })).userId).toBeTruthy();
    expect(await applyOwnerPassword(db, { OWNER_ADMIN_PASSWORD: "owner password one" })).toBe(false);
    expect(await applyOwnerPassword(db, { OWNER_ADMIN_PASSWORD: "owner password two" })).toBe(true);
    await expect(signInWithPassword(db, { email: "zthomas@hiraethventures.com", password: "owner password one" })).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await signInWithPassword(db, { email: "zthomas@hiraethventures.com", password: "owner password two" })).userId).toBeTruthy();
    log.mockRestore();
  });

  it("ignores a password that is too short, and does nothing when unset", async () => {
    const { applyOwnerPassword } = await import("@/server/owner-admin");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await applyOwnerPassword(db, { OWNER_ADMIN_PASSWORD: "short" })).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(await applyOwnerPassword(db, {})).toBe(false);
    warn.mockRestore();
  });
});
