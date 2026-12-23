import { z } from "zod";
import type { Driver, Tx } from "../db";
import { runIn } from "../db/context";
import { AppError, fromDbError } from "../errors";
import { ORG_TYPES } from "@/lib/domain";
import { dummyHash, hashPassword, passwordSchema, verifyPassword } from "../password";
import { appBaseUrl, brandName, enqueueEmail, hashToken, newToken, writeAudit } from "./shared";

/**
 * Identity module: email + password sign-in and server-side sessions.
 * Passwords are stored only as salted scrypt hashes (src/server/password.ts). Staff with privileged roles also use an
 * authenticator-app code (MFA), which production always requires.
 */

export const SESSION_TTL_HOURS = 12;
const MAX_FAILED_SIGN_INS = 5;
const LOCKOUT_MIN = 15;
const BAD_CREDENTIALS = "That email and password do not match. Check them and try again.";

/**
 * In production, sign-in is allowed only when staff MFA can work (MFA_ENCRYPTION_KEY set), because every
 * administrator must use an authenticator code there.
 */
export function assertAuthAllowed(): void {
  if (process.env.NODE_ENV !== "production") return;
  if (!process.env.MFA_ENCRYPTION_KEY) {
    throw new Error("Sign-in is disabled in production until MFA_ENCRYPTION_KEY is configured.");
  }
}

const serviceTypeCode = z.string().regex(/^[A-Z_]{2,40}$/, "Choose a service type");
export const serviceTypeList = z.preprocess(
  (v) => (v === undefined || v === "" ? [] : Array.isArray(v) ? v : [v]),
  z.array(serviceTypeCode).max(15),
);
export const checkbox = z.preprocess((v) => v === true || v === "on" || v === "true", z.boolean());

export const registrationSchema = z.object({
  displayName: z.string().trim().min(2).max(120),
  legalName: z.string().trim().min(2).max(200),
  orgType: z.enum(ORG_TYPES),
  contactName: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().email().max(254),
  website: z
    .string()
    .trim()
    .max(300)
    .regex(/^https?:\/\//, "Must start with http:// or https://")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  publicPhone: z.string().trim().max(40).optional(),
  description: z.string().trim().max(2000).optional(),
  registrationNotes: z.string().trim().min(10, "Tell us how we can verify your organization").max(2000),
  publicEmail: z
    .string()
    .trim()
    .toLowerCase()
    .email()
    .max(254)
    .optional()
    .or(z.literal("").transform(() => undefined)),
  publicPostalCode: z
    .string()
    .trim()
    .regex(/^[0-9]{5}$/, "Use a 5-digit ZIP code")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  primaryServiceType: serviceTypeCode,
  additionalServiceTypes: serviceTypeList,
  directoryConsent: checkbox,
  password: passwordSchema,
  passwordConfirm: z.string(),
}).refine((v) => v.password === v.passwordConfirm, { path: ["passwordConfirm"], message: "The two passwords do not match" });

export type RegistrationInput = z.infer<typeof registrationSchema>;

export function parseOrThrow<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new AppError("VALIDATION", "Please correct the highlighted fields.", z.flattenError(r.error).fieldErrors as Record<string, string[]>);
  }
  return r.data;
}

/**
 * Finds the account for a registration, or creates it with the given password.
 * An existing account is used only when the password is its own, so registering can never take over someone's account.
 */
async function accountForRegistration(tx: Tx, email: string, displayName: string, password: string): Promise<string> {
  const existing = await tx.query<{ id: string; password_hash: string | null; status: string }>(
    `SELECT id, password_hash, status FROM users WHERE email = $1`, [email]);
  if (existing.length) {
    const u = existing[0];
    if (u.status !== "ACTIVE" || !(await verifyPassword(password, u.password_hash))) {
      throw new AppError("VALIDATION", "An account with this email already exists. Enter its password, or sign in first.", {
        email: ["An account with this email already exists"],
      });
    }
    return u.id;
  }
  const rows = await tx.query<{ id: string }>(
    `INSERT INTO users (email, display_name, password_hash, password_set_at) VALUES ($1, $2, $3, now()) RETURNING id`,
    [email, displayName, await hashPassword(password)],
  );
  return rows[0].id;
}

/**
 * Module C: organization registration. Creates the organization ready for administrator review (PENDING_VERIFICATION),
 * makes the registrant its ORG_ADMIN, opens SOP-001 and signs them in. No email confirmation step.
 */
export async function registerOrganization(driver: Driver, raw: unknown): Promise<{ orgId: string; sessionToken: string; userId: string }> {
  const input = parseOrThrow(registrationSchema, raw);
  try {
    return await registerTx(driver, input);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw fromDbError(err);
  }
}

async function registerTx(driver: Driver, input: RegistrationInput): Promise<{ orgId: string; sessionToken: string; userId: string }> {
  return runIn(driver, { kind: "system" }, async (tx) => {
    const userId = await accountForRegistration(tx, input.email, input.contactName, input.password);
    // Duplicate guard: the same person re-submitting the same organization name while an
    // application is still open does not create a second organization.
    const existing = await tx.query<{ id: string; status: string }>(
      `SELECT o.id, o.status::text AS status FROM organizations o
         JOIN organization_memberships m ON m.org_id = o.id AND m.user_id = $1
        WHERE o.status IN ('PENDING_EMAIL','PENDING_VERIFICATION') AND lower(o.display_name) = lower($2)
        ORDER BY o.created_at DESC LIMIT 1`,
      [userId, input.displayName],
    );
    if (existing.length) {
      await writeAudit(tx, {
        actorUserId: userId, actorOrgId: existing[0].id, action: "ORG_REGISTRATION_DUPLICATE",
        subjectType: "organization", subjectId: existing[0].id, details: { status: existing[0].status },
      });
      return { orgId: existing[0].id, sessionToken: await createSession(tx, userId), userId };
    }
    const org = await tx.query<{ id: string }>(
      `INSERT INTO organizations (legal_name, display_name, org_type, contact_email, website, public_phone,
                                  description, registration_notes, created_by, public_email, requested_service_type,
                                  directory_consent_at, directory_consent_by, public_postal_code, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, CASE WHEN $12 THEN now() END, CASE WHEN $12 THEN $9::uuid END, $13,
               'PENDING_VERIFICATION')
       RETURNING id`,
      [
        input.legalName,
        input.displayName,
        input.orgType,
        input.email,
        input.website ?? null,
        input.publicPhone || null,
        input.description || null,
        input.registrationNotes,
        userId,
        input.publicEmail ?? null,
        input.primaryServiceType,
        input.directoryConsent,
        input.publicPostalCode ?? null,
      ],
    );
    const orgId = org[0].id;
    const offered = Array.from(new Set([input.primaryServiceType, ...input.additionalServiceTypes]));
    await tx.query(
      `INSERT INTO organization_service_types (org_id, service_type) SELECT $1, unnest($2::text[])`,
      [orgId, offered],
    );
    await tx.query(
      `INSERT INTO organization_memberships (org_id, user_id, role, status) VALUES ($1, $2, 'ORG_ADMIN', 'ACTIVE')`,
      [orgId, userId],
    );
    await tx.query(
      `INSERT INTO sop_executions (sop_code, subject_type, subject_id, initiated_by, due_at)
       VALUES ('SOP-001', 'organization', $1, $2, now() + interval '48 hours')`,
      [orgId, userId],
    );
    await writeAudit(tx, {
      actorUserId: userId,
      actorOrgId: orgId,
      action: "ORG_REGISTERED",
      subjectType: "organization",
      subjectId: orgId,
      details: { orgType: input.orgType },
    });
    return { orgId, sessionToken: await createSession(tx, userId), userId };
  });
}

export async function createSession(tx: Tx, userId: string, expiresAt?: Date): Promise<string> {
  const token = newToken();
  await tx.query(
    // A user with MFA enrolled gets a session that cannot be used until the second factor is verified.
    `INSERT INTO sessions (user_id, token_hash, expires_at, mfa_verified_at)
     SELECT $1, $2, coalesce($4::timestamptz, now() + make_interval(hours => $3)),
            CASE WHEN u.mfa_secret_enc IS NULL THEN now() END FROM users u WHERE u.id = $1`,
    [userId, hashToken(token), SESSION_TTL_HOURS, expiresAt ?? null],
  );
  return token;
}

const signInSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254),
  password: z.string().min(1, "Enter your password").max(1000),
});

/**
 * Email + password sign-in. Unknown emails, wrong passwords and accounts without a password all get the same answer
 * and take about the same time. After MAX_FAILED_SIGN_INS wrong passwords the account is locked for LOCKOUT_MIN minutes.
 */
export async function signInWithPassword(driver: Driver, raw: unknown): Promise<{ sessionToken: string; userId: string }> {
  const input = parseOrThrow(signInSchema, raw);
  // Failures are returned, not thrown, inside the transaction: a throw would roll back the failed-attempt count.
  const result = await runIn(driver, { kind: "system" }, async (tx): Promise<{ sessionToken: string; userId: string } | { error: string }> => {
    const rows = await tx.query<{ id: string; password_hash: string | null; locked: boolean }>(
      `SELECT id, password_hash, coalesce(password_locked_until > now(), false) AS locked
         FROM users WHERE email = $1 AND status = 'ACTIVE'`,
      [input.email],
    );
    const u = rows[0];
    if (!u) {
      await verifyPassword(input.password, await dummyHash());
      return { error: BAD_CREDENTIALS };
    }
    if (u.locked) return { error: `Too many wrong passwords. This account is locked for up to ${LOCKOUT_MIN} minutes.` };
    if (!(await verifyPassword(input.password, u.password_hash ?? (await dummyHash())))) {
      await tx.query(
        `UPDATE users SET password_failed_attempts = password_failed_attempts + 1,
                          password_locked_until = CASE WHEN password_failed_attempts + 1 >= $2
                                                       THEN now() + make_interval(mins => $3) END
          WHERE id = $1`,
        [u.id, MAX_FAILED_SIGN_INS, LOCKOUT_MIN],
      );
      return { error: BAD_CREDENTIALS };
    }
    await tx.query(`UPDATE users SET password_failed_attempts = 0, password_locked_until = NULL WHERE id = $1`, [u.id]);
    await writeAudit(tx, { actorUserId: u.id, action: "SIGNED_IN", subjectType: "user", subjectId: u.id });
    return { sessionToken: await createSession(tx, u.id), userId: u.id };
  });
  if ("error" in result) throw new AppError("VALIDATION", result.error);
  return result;
}

/** Sets (or replaces) an account's password and clears any lockout. Used by the CLI and the built-in owner setup. */
export async function setPassword(driver: Driver, rawEmail: unknown, rawPassword: unknown, reason: string): Promise<string> {
  const email = parseOrThrow(z.string().trim().toLowerCase().email().max(254), rawEmail);
  const password = parseOrThrow(passwordSchema, rawPassword);
  const hash = await hashPassword(password);
  return runIn(driver, { kind: "system" }, async (tx) => {
    const rows = await tx.query<{ id: string }>(
      `UPDATE users SET password_hash = $2, password_set_at = now(), password_failed_attempts = 0, password_locked_until = NULL
        WHERE email = $1 RETURNING id`,
      [email, hash],
    );
    if (!rows.length) throw new AppError("NOT_FOUND", `No account for ${email}.`);
    await writeAudit(tx, { actorUserId: null, action: "PASSWORD_SET", subjectType: "user", subjectId: rows[0].id, details: { reason } });
    return rows[0].id;
  });
}

export const publicRegistrationSchema = z.object({
  displayName: z.string().trim().min(2, "Enter your name").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254),
  password: passwordSchema,
  passwordConfirm: z.string(),
  acceptTerms: checkbox.refine((v) => v === true, "Please accept the privacy notice to continue"),
}).refine((v) => v.password === v.passwordConfirm, { path: ["passwordConfirm"], message: "The two passwords do not match" });

/** Public account sign-up (residents and volunteers): creates the account with its password and signs in. */
export async function registerPublicAccount(driver: Driver, raw: unknown): Promise<{ sessionToken: string; userId: string }> {
  const input = parseOrThrow(publicRegistrationSchema, raw);
  return runIn(driver, { kind: "system" }, async (tx) => {
    const existing = await tx.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [input.email]);
    if (existing.length) {
      throw new AppError("VALIDATION", "An account with this email already exists. Sign in instead.", {
        email: ["An account with this email already exists"],
      });
    }
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO users (email, display_name, password_hash, password_set_at) VALUES ($1, $2, $3, now()) RETURNING id`,
      [input.email, input.displayName, await hashPassword(input.password)],
    );
    const userId = rows[0].id;
    await writeAudit(tx, { actorUserId: userId, action: "PUBLIC_ACCOUNT_REGISTERED", subjectType: "user", subjectId: userId });
    await queueConfirmation(tx, userId, input.email);
    return { sessionToken: await createSession(tx, userId), userId };
  });
}

const CONFIRM_DAYS = 3;

/** Emails a link that proves the address. Earlier links stop working. */
async function queueConfirmation(tx: Tx, userId: string, email: string): Promise<void> {
  const token = newToken();
  await tx.query(`UPDATE auth_tokens SET consumed_at = now() WHERE user_id = $1 AND purpose = 'EMAIL_CONFIRM' AND consumed_at IS NULL`, [userId]);
  await tx.query(
    `INSERT INTO auth_tokens (user_id, purpose, token_hash, expires_at) VALUES ($1, 'EMAIL_CONFIRM', $2, now() + make_interval(days => $3))`,
    [userId, hashToken(token), CONFIRM_DAYS]);
  await enqueueEmail(tx, {
    kind: "EMAIL_CONFIRM", to: email, subject: `Confirm your email for ${brandName()}`,
    body: `Someone created a ${brandName()} account with this address. If it was you, open this link and press the button to confirm it:\n\n${appBaseUrl()}/auth/confirm?token=${token}\n\nThe link works for ${CONFIRM_DAYS} days. If it wasn't you, ignore this email.`,
  });
}

export async function sendEmailConfirmation(driver: Driver, userId: string): Promise<void> {
  await runIn(driver, { kind: "system" }, async (tx) => {
    const u = await tx.query<{ email: string; verified: boolean }>(
      `SELECT email, email_verified_at IS NOT NULL AS verified FROM users WHERE id = $1 AND status = 'ACTIVE' FOR UPDATE`, [userId]);
    if (!u.length) throw new AppError("NOT_FOUND", "Account not found.");
    if (u[0].verified) throw new AppError("CONFLICT", "Your email is already confirmed.");
    await queueConfirmation(tx, userId, u[0].email);
  });
}

/** Confirms the signed-in person's address with the token from their email. */
export async function confirmEmail(driver: Driver, userId: string, token: string): Promise<void> {
  await runIn(driver, { kind: "system" }, async (tx) => {
    const u = await tx.query<{ verified: boolean }>(`SELECT email_verified_at IS NOT NULL AS verified FROM users WHERE id = $1 AND status = 'ACTIVE' FOR UPDATE`, [userId]);
    if (u[0]?.verified) return;
    const used = await tx.query(
      `UPDATE auth_tokens SET consumed_at = now()
        WHERE token_hash = $1 AND user_id = $2 AND purpose = 'EMAIL_CONFIRM' AND consumed_at IS NULL AND expires_at > now() RETURNING 1`, [hashToken(token), userId]);
    if (!used.length) {
      throw new AppError("VALIDATION", "This link doesn't work for your account. It may be old, or a newer one was sent. You can get a new link on the Security page.");
    }
    await tx.query(`UPDATE users SET email_verified_at = now() WHERE id = $1`, [userId]);
    await writeAudit(tx, { actorUserId: userId, action: "EMAIL_CONFIRMED", subjectType: "user", subjectId: userId });
  });
}

/**
 * "View as": a platform administrator opens a session as one of the synthetic demo accounts, to see the site the way a
 * member of the public or a nonprofit does. Only synthetic accounts can be entered, and every switch is audited.
 */
export const VIEW_AS_ACCOUNTS = {
  citizen: { email: "citizen.demo@example.invalid", name: "[SYNTHETIC] Demo Citizen" },
  nonprofit: { email: "pantry.editor@example.invalid", name: "[SYNTHETIC] Pantry Editor" },
} as const;
export type ViewAs = keyof typeof VIEW_AS_ACCOUNTS;

/** The platform administrator behind a live, second-factor-complete session, or null. Read inside the caller's transaction. */
async function viewAsAdminSession(tx: Tx, adminSessionToken: string): Promise<{ userId: string; expiresAt: Date } | null> {
  const rows = await tx.query<{ user_id: string; expires_at: Date }>(
    `SELECT s.user_id, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND s.mfa_verified_at IS NOT NULL
        AND u.status = 'ACTIVE'
        AND EXISTS (SELECT 1 FROM role_assignments r WHERE r.user_id = u.id AND r.role = 'PLATFORM_ADMIN'
                     AND r.revoked_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > now()))`,
    [hashToken(adminSessionToken)],
  );
  return rows.length ? { userId: rows[0].user_id, expiresAt: rows[0].expires_at } : null;
}

/**
 * Opens a demo session for a platform administrator, identified by their own session token, so a session revoked or
 * expired meanwhile (a sign-out racing the switch) cannot start one. The demo session ends when the administrator's does.
 */
export async function startViewAs(driver: Driver, adminSessionToken: string, target: ViewAs): Promise<string> {
  const account = VIEW_AS_ACCOUNTS[target];
  return runIn(driver, { kind: "system" }, async (tx) => {
    const admin = await viewAsAdminSession(tx, adminSessionToken);
    if (!admin) throw new AppError("FORBIDDEN", "Only signed-in platform administrators can switch views.");
    // The demo citizen has no organization, so it is created on first use. The nonprofit account comes from the seed.
    if (target === "citizen") {
      await tx.query(
        `INSERT INTO users (email, display_name, email_verified_at, is_synthetic) VALUES ($1, $2, now(), true)
         ON CONFLICT (email) DO NOTHING`,
        [account.email, account.name],
      );
    }
    const u = await tx.query<{ id: string; privileged: boolean }>(
      `SELECT u.id,
              EXISTS (SELECT 1 FROM role_assignments r WHERE r.user_id = u.id AND r.revoked_at IS NULL
                         AND (r.expires_at IS NULL OR r.expires_at > now()))
           OR EXISTS (SELECT 1 FROM county_admin_assignments c WHERE c.user_id = u.id AND c.revoked_at IS NULL
                         AND (c.expires_at IS NULL OR c.expires_at > now())) AS privileged
         FROM users u WHERE u.email = $1 AND u.is_synthetic AND u.status = 'ACTIVE'`,
      [account.email],
    );
    if (!u.length) {
      throw new AppError("VALIDATION", "The demo nonprofit account is missing. Reset the local database with `npm run db:reset`, then `npm run db:seed`.");
    }
    // A preview must show what an ordinary member sees, never inherited administrator access.
    if (u[0].privileged) throw new AppError("FORBIDDEN", `The demo ${target} account holds administrator roles. Revoke them first.`);
    await writeAudit(tx, { actorUserId: admin.userId, action: "VIEW_AS_STARTED", subjectType: "user", subjectId: u[0].id, details: { target } });
    return createSession(tx, u[0].id, admin.expiresAt);
  });
}

/** Ends a demo session and records the return to the administrator's own account. */
export async function endViewAs(driver: Driver, adminSessionToken: string, demoSessionToken: string): Promise<void> {
  await runIn(driver, { kind: "system" }, async (tx) => {
    const demo = await tx.query<{ user_id: string }>(
      `UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING user_id`,
      [hashToken(demoSessionToken)],
    );
    const admin = await viewAsAdminSession(tx, adminSessionToken);
    if (admin && demo.length) {
      await writeAudit(tx, { actorUserId: admin.userId, action: "VIEW_AS_ENDED", subjectType: "user", subjectId: demo[0].user_id });
    }
  });
}

export type SessionUser = {
  id: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
  mfaEnrolled: boolean;
  platformRoles: string[];
  /** True when the user holds at least one active county administrator assignment. */
  countyAdmin: boolean;
  /** Enrolled in MFA but this session has not completed the second step. Treated as signed out except for the MFA page. */
  mfaPending: boolean;
};

export async function resolveSession(driver: Driver, sessionToken: string | undefined): Promise<SessionUser | null> {
  if (!sessionToken || sessionToken.length > 200) return null;
  return runIn(driver, { kind: "system" }, async (tx) => {
    const rows = await tx.query<{ id: string; email: string; display_name: string; email_verified: boolean; mfa_enrolled_at: Date | null; mfa_verified_at: Date | null }>(
      `UPDATE sessions s SET last_seen_at = now()
         FROM users u
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
          AND u.id = s.user_id AND u.status = 'ACTIVE'
       RETURNING u.id, u.email, u.display_name, u.email_verified_at IS NOT NULL AS email_verified, u.mfa_enrolled_at, s.mfa_verified_at`,
      [hashToken(sessionToken)],
    );
    if (!rows.length) return null;
    const roles = await tx.query<{ role: string }>(
      `SELECT DISTINCT role::text FROM role_assignments
        WHERE user_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
      [rows[0].id],
    );
    const counties = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM county_admin_assignments
        WHERE user_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
      [rows[0].id],
    );
    return {
      id: rows[0].id,
      email: rows[0].email,
      displayName: rows[0].display_name,
      emailVerified: rows[0].email_verified,
      mfaEnrolled: rows[0].mfa_enrolled_at !== null,
      platformRoles: roles.map((r) => r.role),
      countyAdmin: (counties[0]?.n ?? 0) > 0,
      mfaPending: rows[0].mfa_enrolled_at !== null && rows[0].mfa_verified_at === null,
    };
  });
}

export async function revokeSession(driver: Driver, sessionToken: string): Promise<void> {
  await runIn(driver, { kind: "system" }, (tx) =>
    tx.query(`UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [hashToken(sessionToken)]),
  );
}

/** SOP-013: revoke all sessions for a user. */
export async function revokeAllSessions(driver: Driver, userId: string, actorUserId: string): Promise<void> {
  await runIn(driver, { kind: "system" }, async (tx) => {
    await tx.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
    await writeAudit(tx, { actorUserId, action: "SESSIONS_REVOKED", subjectType: "user", subjectId: userId });
  });
}
