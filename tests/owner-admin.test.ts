import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Driver } from "@/server/db";
import { runIn } from "@/server/db/context";
import { ensureOwnerAdmins, ownerAdminEmails } from "@/server/owner-admin";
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
      "owner@example.test",
      "b@example.test",
    ]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
  it("is empty when unset", () => {
    expect(ownerAdminEmails({})).toEqual([]);
  });
});

describe("ensureOwnerAdmins", () => {
  it("does nothing when the setting is empty", async () => {
    expect(await ensureOwnerAdmins(db, {})).toEqual([]);
  });

  it("in production grants exactly the platform-wide roles, idempotently and audited once", async () => {
    const env = { NODE_ENV: "production", OWNER_ADMIN_EMAILS: "prod.owner@example.test" };
    const [first] = await ensureOwnerAdmins(db, env);
    expect(first.granted.sort()).toEqual(["PLATFORM_ADMIN", "ROAD_VERIFIER", "SECURITY_ADMIN"]);
    expect(await roles(first.userId)).toEqual(["PLATFORM_ADMIN", "SECURITY_ADMIN", "ROAD_VERIFIER"].sort());

    const [second] = await ensureOwnerAdmins(db, env);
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
    const [r] = await ensureOwnerAdmins(db, env);
    await runIn(db, { kind: "system" }, (tx) =>
      tx.query(`UPDATE role_assignments SET revoked_at = now() WHERE user_id = $1 AND role = 'SECURITY_ADMIN'`, [r.userId]),
    );
    const [again] = await ensureOwnerAdmins(db, env);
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

    const [dev] = await ensureOwnerAdmins(db, { NODE_ENV: "development", OWNER_ADMIN_EMAILS: "dev.owner@example.test" });
    expect(await roles(dev.userId)).toEqual(["AUTHORIZED_RESPONDER", "PLATFORM_ADMIN", "ROAD_VERIFIER", "SECURITY_ADMIN"]);
    const memberships = await runIn(db, { kind: "system" }, (tx) =>
      tx.query<{ org_id: string; role: string }>(`SELECT org_id, role::text FROM organization_memberships WHERE user_id = $1`, [dev.userId]),
    );
    expect(memberships.map((m) => m.org_id)).toContain(demoOrg);
    expect(memberships.map((m) => m.org_id)).not.toContain(realOrg);
    expect(new Set(memberships.map((m) => m.role))).toEqual(new Set(["ORG_ADMIN"]));

    const [again] = await ensureOwnerAdmins(db, { NODE_ENV: "development", OWNER_ADMIN_EMAILS: "dev.owner@example.test" });
    expect(again.granted).toEqual([]);
  });
});
