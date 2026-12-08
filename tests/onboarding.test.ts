import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Driver } from "@/server/db";
import { runIn } from "@/server/db/context";
import {
  registerOrganization,
  resolveSession,
  revokeAllSessions,
  revokeSession,
  setPassword,
  signInWithPassword,
} from "@/server/modules/identity";
import { decideOrganization, grantPlatformRole, listMyOrganizations, listOrganizationsForReview } from "@/server/modules/organizations";
import { createSite } from "@/server/modules/sites";
import { queryMap } from "@/server/modules/map";
import { freshDb } from "./helpers/db";
import { ASHEVILLE_BBOX, site } from "./helpers/fixtures";

/** End-to-end at the service layer: registration (with password, signed in at once) → verification → publication. */
let db: Driver;
let adminId: string;
const PASSWORD = "correct horse battery";

const registration = {
  displayName: "[TEST] Mountain Relief",
  legalName: "[TEST] Mountain Relief Inc.",
  orgType: "NONPROFIT",
  contactName: "Test Rep",
  email: "rep@example.test",
  website: "https://example.test",
  registrationNotes: "501(c)(3) determination letter available; state registration 12345.",
  primaryServiceType: "FOOD",
  additionalServiceTypes: ["WATER"],
  directoryConsent: "on",
  publicPhone: "(555) 010-0199",
  password: PASSWORD,
  passwordConfirm: PASSWORD,
};

beforeAll(async () => {
  db = await freshDb();
  adminId = await grantPlatformRole(db, { email: "admin@example.test", role: "PLATFORM_ADMIN", reason: "test bootstrap" });
});
afterAll(async () => db?.close());

describe("organization onboarding (SOP-001)", () => {
  let orgId: string;
  let repId: string;
  let session: string;

  it("rejects invalid registration input", async () => {
    await expect(registerOrganization(db, { ...registration, email: "not-an-email" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(registerOrganization(db, { ...registration, website: "javascript:alert(1)" })).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("requires a password of at least 10 characters, typed the same twice", async () => {
    await expect(registerOrganization(db, { ...registration, password: "short", passwordConfirm: "short" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(registerOrganization(db, { ...registration, passwordConfirm: "something else entirely" })).rejects.toMatchObject({
      code: "VALIDATION", fieldErrors: { passwordConfirm: expect.any(Array) },
    });
  });

  it("registers the org ready for review, signs the registrant in and opens SOP-001, with no email step", async () => {
    const r = await registerOrganization(db, registration);
    orgId = r.orgId;
    session = r.sessionToken;
    repId = r.userId;
    expect((await resolveSession(db, session))?.email).toBe(registration.email);
    const mine = await listMyOrganizations(db, repId);
    expect(mine).toMatchObject([{ id: orgId, status: "PENDING_VERIFICATION", role: "ORG_ADMIN", membershipStatus: "ACTIVE" }]);
    const sop = await runIn(db, { kind: "system" }, (tx) =>
      tx.query<{ status: string }>("SELECT status FROM sop_executions WHERE subject_id = $1 AND sop_code = 'SOP-001'", [orgId]),
    );
    expect(sop).toEqual([{ status: "OPEN" }]);
    const emails = await runIn(db, { kind: "system" }, (tx) =>
      tx.query(`SELECT 1 FROM notification_jobs WHERE recipient_email = $1`, [registration.email]),
    );
    expect(emails).toHaveLength(0);
    const stored = await runIn(db, { kind: "system" }, (tx) =>
      tx.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [repId]),
    );
    expect(stored[0].password_hash).toMatch(/^scrypt\$/);
    expect(stored[0].password_hash).not.toContain(PASSWORD);
  });

  it("a pending org cannot publish and its rep is not an admin", async () => {
    await expect(createSite(db, repId, orgId, site())).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(listOrganizationsForReview(db, repId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(decideOrganization(db, repId, { orgId, decision: "APPROVED", evidenceSummary: "self-approval attempt", primaryServiceType: "FOOD" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a platform admin approves with recorded evidence; SOP-001 completes", async () => {
    const queue = await listOrganizationsForReview(db, adminId);
    expect(queue.map((o) => o.id)).toContain(orgId);
    await expect(decideOrganization(db, adminId, { orgId, decision: "APPROVED", evidenceSummary: "" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(decideOrganization(db, adminId, { orgId, decision: "APPROVED", evidenceSummary: "No type chosen" })).rejects.toMatchObject({ code: "VALIDATION" });
    await decideOrganization(db, adminId, { orgId, decision: "APPROVED", evidenceSummary: "Verified IRS determination letter and state registry.", primaryServiceType: "FOOD" });
    await expect(decideOrganization(db, adminId, { orgId, decision: "APPROVED", evidenceSummary: "double approve", primaryServiceType: "FOOD" })).rejects.toMatchObject({ code: "CONFLICT" });
    const rows = await runIn(db, { kind: "system" }, (tx) =>
      tx.query<{ status: string; v: number; sop: string }>(
        `SELECT o.status::text, (SELECT count(*)::int FROM organization_verifications WHERE org_id = o.id) AS v,
                (SELECT status FROM sop_executions WHERE subject_id = o.id) AS sop FROM organizations o WHERE id = $1`,
        [orgId],
      ),
    );
    expect(rows[0]).toEqual({ status: "APPROVED", v: 1, sop: "COMPLETED" });
  });

  it("the approved org publishes a site that anonymous visitors can find (criteria 1, 2)", async () => {
    await createSite(db, repId, orgId, site({ name: "[TEST] Relief Hub" }));
    const r = await queryMap(db, null, ASHEVILLE_BBOX);
    expect(r.sites.map((s) => s.name)).toEqual(["[TEST] Relief Hub"]);
    expect(r.sites[0].orgName).toBe(registration.displayName);
  });

  it("suspension unpublishes immediately; reinstatement restores", async () => {
    await decideOrganization(db, adminId, { orgId, decision: "SUSPENDED", evidenceSummary: "Complaint under review (SOP-011)." });
    expect((await queryMap(db, null, ASHEVILLE_BBOX)).sites).toHaveLength(0);
    await decideOrganization(db, adminId, { orgId, decision: "REINSTATED", evidenceSummary: "Complaint resolved." });
    expect((await queryMap(db, null, ASHEVILLE_BBOX)).sites).toHaveLength(1);
  });

  it("sessions resolve, sign-in with the password works, and revocation is immediate", async () => {
    expect((await resolveSession(db, session))?.id).toBe(repId);
    await revokeSession(db, session);
    expect(await resolveSession(db, session)).toBeNull();
    const s2 = (await signInWithPassword(db, { email: " REP@example.test ", password: PASSWORD })).sessionToken;
    expect((await resolveSession(db, s2))?.email).toBe(registration.email);
    await revokeAllSessions(db, repId, adminId);
    expect(await resolveSession(db, s2)).toBeNull();
  });

  it("a wrong password, an unknown email and an account without a password all get the same answer", async () => {
    const msg = async (p: Promise<unknown>) => p.then(() => "signed in", (e: { code: string; message: string }) => `${e.code}: ${e.message}`);
    const wrong = await msg(signInWithPassword(db, { email: registration.email, password: "not the password" }));
    const unknown = await msg(signInWithPassword(db, { email: "nobody@example.test", password: PASSWORD }));
    const noPassword = await msg(signInWithPassword(db, { email: "admin@example.test", password: PASSWORD }));
    expect(wrong).toMatch(/^VALIDATION: /);
    expect(unknown).toBe(wrong);
    expect(noPassword).toBe(wrong);
  });

  it("locks the account after 5 wrong passwords, even for the right one; setting a password clears it", async () => {
    await runIn(db, { kind: "system" }, (tx) => tx.query(`UPDATE users SET password_failed_attempts = 0 WHERE id = $1`, [repId]));
    for (let i = 0; i < 5; i++) {
      await expect(signInWithPassword(db, { email: registration.email, password: `wrong-${i}` })).rejects.toMatchObject({ code: "VALIDATION" });
    }
    await expect(signInWithPassword(db, { email: registration.email, password: PASSWORD })).rejects.toMatchObject({
      message: expect.stringContaining("locked"),
    });
    await setPassword(db, registration.email, "a brand new password", "test reset");
    await expect(signInWithPassword(db, { email: registration.email, password: PASSWORD })).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await signInWithPassword(db, { email: registration.email, password: "a brand new password" })).userId).toBe(repId);
  });

  it("a disabled account cannot sign in", async () => {
    await runIn(db, { kind: "system" }, (tx) => tx.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [repId]));
    await expect(signInWithPassword(db, { email: registration.email, password: "a brand new password" })).rejects.toMatchObject({ code: "VALIDATION" });
    await runIn(db, { kind: "system" }, (tx) => tx.query(`UPDATE users SET status = 'ACTIVE' WHERE id = $1`, [repId]));
  });

  it("garbage or oversized session tokens resolve to no user", async () => {
    expect(await resolveSession(db, "nope")).toBeNull();
    expect(await resolveSession(db, "x".repeat(500))).toBeNull();
    expect(await resolveSession(db, undefined)).toBeNull();
  });
});

describe("registering again with the same email (no account takeover)", () => {
  const app = { ...registration, displayName: "[TEST] Second Relief", legalName: "[TEST] Second Relief Inc.", email: "second@example.test" };

  it("re-submitting the same application does not create a duplicate organization", async () => {
    const a = await registerOrganization(db, app);
    const b = await registerOrganization(db, { ...app, displayName: "[test] second relief" });
    expect(b.orgId).toBe(a.orgId);
    const n = (await runIn(db, { kind: "system" }, (tx) =>
      tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM organizations WHERE lower(display_name) = '[test] second relief'`),
    ))[0].n;
    expect(n).toBe(1);
  });

  it("the same person, with their password, can register a different organization", async () => {
    const other = await registerOrganization(db, { ...app, displayName: "[TEST] Third Org", legalName: "[TEST] Third Org Inc." });
    expect(other.orgId).toBeTruthy();
  });

  it("someone else using that email with a different password is refused, and the account is unchanged", async () => {
    await expect(registerOrganization(db, {
      ...app, displayName: "[TEST] Hijack Org", legalName: "[TEST] Hijack Org Inc.", password: "attacker password 123", passwordConfirm: "attacker password 123",
    })).rejects.toMatchObject({ code: "VALIDATION", fieldErrors: { email: expect.any(Array) } });
    expect((await signInWithPassword(db, { email: app.email, password: PASSWORD })).userId).toBeTruthy();
  });

  it("an existing account with no password (such as an administrator) cannot be claimed by registering", async () => {
    await expect(registerOrganization(db, {
      ...app, email: "admin@example.test", displayName: "[TEST] Claim Org", legalName: "[TEST] Claim Org Inc.",
    })).rejects.toMatchObject({ code: "VALIDATION" });
    const pw = await runIn(db, { kind: "system" }, (tx) =>
      tx.query<{ password_hash: string | null }>(`SELECT password_hash FROM users WHERE email = 'admin@example.test'`),
    );
    expect(pw[0].password_hash).toBeNull();
  });
});
