import type { Driver } from "./db";
import { runIn } from "./db/context";
import { writeAudit } from "./modules/shared";
import { hashPassword, PASSWORD_MIN, verifyPassword } from "./password";

/**
 * Owner admin accounts.
 *
 * BUILT_IN_OWNER_ADMIN_EMAILS are always owner admins, with no configuration. OWNER_ADMIN_EMAILS
 * (comma-separated) adds more. Every listed account always holds every platform-wide role.
 * Each server start makes sure they exist and hold PLATFORM_ADMIN, SECURITY_ADMIN and ROAD_VERIFIER, so the
 * owner never needs to run `npm run admin:grant`. Signing in still needs the emailed one-time link (and the
 * authenticator code where MFA is required): the setting names who is an admin, it is not a password.
 *
 * Outside production the same accounts also join every [SYNTHETIC] demo organization as ORG_ADMIN and get a
 * responder role over the demo area, so organization and responder screens can be tested from one sign-in.
 *
 * OWNER_ADMIN_PASSWORD, when set, is the built-in owner's sign-in password: each start sets it if the account's
 * current password differs. It is a setting on the server, never in the code (the repository is public).
 *
 * To remove someone, take their email out of the setting (or, for a built-in owner, out of the list below and
 * redeploy) and revoke their roles in `role_assignments`.
 */
export const BUILT_IN_OWNER_ADMIN_EMAILS = ["zthomas@hiraethventures.com"] as const;
export const OWNER_PLATFORM_ROLES = ["PLATFORM_ADMIN", "SECURITY_ADMIN", "ROAD_VERIFIER"] as const;

const DEMO_AREA = "MULTIPOLYGON(((-83.2 35.2,-82.0 35.2,-82.0 36.0,-83.2 36.0,-83.2 35.2)))";
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

export function ownerAdminEmails(env: Record<string, string | undefined> = process.env): string[] {
  const raw = env.OWNER_ADMIN_EMAILS ?? "";
  const emails = [...BUILT_IN_OWNER_ADMIN_EMAILS, ...raw.split(",")].map((e) => e.trim().toLowerCase()).filter(Boolean);
  const bad = emails.filter((e) => !EMAIL.test(e));
  if (bad.length) console.warn(`OWNER_ADMIN_EMAILS: ignoring invalid entries: ${bad.join(", ")}`);
  return [...new Set(emails.filter((e) => EMAIL.test(e)))];
}

export async function ensureOwnerAdmins(
  driver: Driver,
  env: Record<string, string | undefined> = process.env,
): Promise<{ email: string; userId: string; granted: string[] }[]> {
  const emails = ownerAdminEmails(env);
  if (emails.length === 0) return [];
  const demo = env.NODE_ENV !== "production";
  const results: { email: string; userId: string; granted: string[] }[] = [];

  for (const email of emails) {
    const result = await runIn(driver, { kind: "system" }, async (tx) => {
      const u = await tx.query<{ id: string }>(
        `INSERT INTO users (email, display_name, email_verified_at) VALUES ($1, $2, now())
         ON CONFLICT (email) DO UPDATE SET email_verified_at = coalesce(users.email_verified_at, now())
         RETURNING id`,
        [email, email.split("@")[0]],
      );
      const userId = u[0].id;
      const granted: string[] = [];
      for (const role of OWNER_PLATFORM_ROLES) {
        const rows = await tx.query<{ id: string }>(
          `INSERT INTO role_assignments (user_id, role, reason)
           SELECT $1, $2::platform_role, 'Owner admin'
            WHERE NOT EXISTS (SELECT 1 FROM role_assignments
                               WHERE user_id = $1 AND role = $2::platform_role AND revoked_at IS NULL
                                 AND (expires_at IS NULL OR expires_at > now()))
           RETURNING id`,
          [userId, role],
        );
        if (rows.length) granted.push(role);
      }

      if (demo) {
        const r = await tx.query<{ id: string }>(
          `INSERT INTO role_assignments (user_id, role, scope_area, reason)
           SELECT $1, 'AUTHORIZED_RESPONDER', ST_GeogFromText($2), 'Owner admin demo responder (development only)'
            WHERE NOT EXISTS (SELECT 1 FROM role_assignments
                               WHERE user_id = $1 AND role = 'AUTHORIZED_RESPONDER' AND revoked_at IS NULL
                                 AND (expires_at IS NULL OR expires_at > now()))
           RETURNING id`,
          [userId, DEMO_AREA],
        );
        if (r.length) granted.push("AUTHORIZED_RESPONDER");
        const m = await tx.query<{ org_id: string }>(
          `INSERT INTO organization_memberships (org_id, user_id, role)
           SELECT o.id, $1, 'ORG_ADMIN' FROM organizations o
            WHERE o.is_synthetic
              AND NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.org_id = o.id AND m.user_id = $1)
           RETURNING org_id`,
          [userId],
        );
        if (m.length) granted.push(`ORG_ADMIN of ${m.length} demo organization(s)`);
      }

      if (granted.length) {
        await writeAudit(tx, {
          actorUserId: null,
          action: "ROLE_GRANTED",
          subjectType: "user",
          subjectId: userId,
          details: { roles: granted, reason: "Owner admin" },
        });
      }
      return { email, userId, granted };
    });
    if (result.granted.length) console.log(`Owner admin ${email}: granted ${result.granted.join(", ")}`);
    results.push(result);
  }
  await applyOwnerPassword(driver, env);
  return results;
}

/** Sets the built-in owner's password from OWNER_ADMIN_PASSWORD when it is set and differs from the stored one. */
export async function applyOwnerPassword(driver: Driver, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  const password = env.OWNER_ADMIN_PASSWORD;
  if (!password) return false;
  if (password.length < PASSWORD_MIN) {
    console.warn(`OWNER_ADMIN_PASSWORD is shorter than ${PASSWORD_MIN} characters; ignoring it.`);
    return false;
  }
  const email = BUILT_IN_OWNER_ADMIN_EMAILS[0];
  return runIn(driver, { kind: "system" }, async (tx) => {
    const rows = await tx.query<{ id: string; password_hash: string | null }>(`SELECT id, password_hash FROM users WHERE email = $1`, [email]);
    if (!rows.length || (await verifyPassword(password, rows[0].password_hash))) return false;
    await tx.query(
      `UPDATE users SET password_hash = $2, password_set_at = now(), password_failed_attempts = 0, password_locked_until = NULL
        WHERE id = $1`,
      [rows[0].id, await hashPassword(password)],
    );
    await writeAudit(tx, { actorUserId: null, action: "PASSWORD_SET", subjectType: "user", subjectId: rows[0].id,
      details: { reason: "OWNER_ADMIN_PASSWORD" } });
    console.log(`Owner admin ${email}: password set from OWNER_ADMIN_PASSWORD`);
    return true;
  });
}
