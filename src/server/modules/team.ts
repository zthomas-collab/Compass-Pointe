import { z } from "zod";
import { INVENTORY_LEVELS, MEMBER_ROLES, type InventoryLevel, type MemberRole } from "@/lib/inventory";
import type { Driver, Tx } from "../db";
import { runIn } from "../db/context";
import { AppError, fromDbError } from "../errors";
import { hashPassword, passwordSchema } from "../password";
import { createSession, parseOrThrow } from "./identity";
import { appBaseUrl, brandName, enqueueEmail, hashToken, newToken, writeAudit } from "./shared";

/**
 * An organization's staff (migration 0026): invitations, stock access and removal. ORG_ADMIN members of an approved
 * organization only. An invitation is sent by email and never shown on screen, so opening its link proves the address.
 */

const uuid = z.string().uuid();
const optionalLevel = z.enum(INVENTORY_LEVELS).optional().or(z.literal("").transform(() => undefined));
const badInvitation = () => new AppError("NOT_FOUND", "This invitation has expired or was already used. Ask for a new one.");

async function assertOrgAdmin(tx: Tx, userId: string, orgId: string): Promise<{ name: string }> {
  if (!uuid.safeParse(orgId).success) throw new AppError("NOT_FOUND", "Organization not found.");
  const r = await tx.query<{ role: string; name: string; active: boolean }>(
    `SELECT m.role::text AS role, o.display_name AS name, (o.status = 'APPROVED' AND NOT o.publication_suspended) AS active
       FROM organization_memberships m JOIN users u ON u.id = m.user_id JOIN organizations o ON o.id = m.org_id
      WHERE m.org_id = $1 AND m.user_id = $2 AND m.status = 'ACTIVE' AND u.status = 'ACTIVE'`,
    [orgId, userId],
  );
  if (!r.length) throw new AppError("NOT_FOUND", "Organization not found.");
  if (r[0].role !== "ORG_ADMIN") throw new AppError("FORBIDDEN", "Only an administrator of your organization can manage the team.");
  if (!r[0].active) throw new AppError("FORBIDDEN", "Your organization must be verified before you can manage the team.");
  return { name: r[0].name };
}

export type TeamMember = { userId: string; name: string; email: string; role: MemberRole; inventoryLevel: InventoryLevel | null; isMe: boolean };
export type PendingInvitation = { id: string; email: string; role: MemberRole; inventoryLevel: InventoryLevel | null; expiresAt: Date };

export async function getTeam(driver: Driver, userId: string, orgId: string): Promise<{ orgName: string; members: TeamMember[]; invitations: PendingInvitation[] }> {
  return runIn(driver, { kind: "system" }, async (tx) => {
    const { name } = await assertOrgAdmin(tx, userId, orgId);
    const members = await tx.query<{ id: string; display_name: string; email: string; role: MemberRole; level: InventoryLevel | null }>(
      `SELECT u.id, u.display_name, u.email, m.role::text AS role, g.level
         FROM organization_memberships m JOIN users u ON u.id = m.user_id
         LEFT JOIN org_inventory_grants g ON g.org_id = m.org_id AND g.user_id = m.user_id AND g.revoked_at IS NULL
        WHERE m.org_id = $1 AND m.status = 'ACTIVE' ORDER BY u.display_name, u.id`, [orgId]);
    const invitations = await tx.query<{ id: string; email: string; role: MemberRole; inventory_level: InventoryLevel | null; expires_at: Date }>(
      `SELECT id, email, role::text AS role, inventory_level, expires_at FROM org_invitations
        WHERE org_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC`, [orgId]);
    return {
      orgName: name,
      members: members.map((m) => ({ userId: m.id, name: m.display_name, email: m.email, role: m.role, inventoryLevel: m.level, isMe: m.id === userId })),
      invitations: invitations.map((i) => ({ id: i.id, email: i.email, role: i.role, inventoryLevel: i.inventory_level, expiresAt: i.expires_at })),
    };
  });
}

const inviteSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254),
  role: z.enum(MEMBER_ROLES),
  inventoryLevel: optionalLevel,
});

/** Emails an invitation. Inviting the same address again replaces the earlier link. */
export async function inviteMember(driver: Driver, userId: string, orgId: string, raw: unknown): Promise<void> {
  const input = parseOrThrow(inviteSchema, raw);
  try {
    await runIn(driver, { kind: "system" }, async (tx) => {
      const { name } = await assertOrgAdmin(tx, userId, orgId);
      const member = await tx.query(
        `SELECT 1 FROM organization_memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND u.email = $2 AND m.status = 'ACTIVE'`,
        [orgId, input.email]);
      if (member.length) throw new AppError("CONFLICT", "That person is already on your team.", { email: ["Already on your team"] });
      await tx.query(
        `UPDATE org_invitations SET revoked_at = now() WHERE org_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
        [orgId, input.email]);
      const token = newToken();
      const r = await tx.query<{ id: string }>(
        `INSERT INTO org_invitations (org_id, email, role, inventory_level, token_hash, invited_by)
         VALUES ($1, $2, $3::membership_role, $4, $5, $6) RETURNING id`,
        [orgId, input.email, input.role, input.inventoryLevel ?? null, hashToken(token), userId]);
      await enqueueEmail(tx, {
        kind: "ORG_INVITATION", to: input.email, subject: `${brandName()}: join ${name}`,
        body: `${name} invited you to join their team on ${brandName()}.\n\nAccept within 7 days:\n${appBaseUrl()}/join?token=${token}\n\n` +
          "If you weren't expecting this, ignore this email. Don't forward it: the link is only for you.",
      });
      await writeAudit(tx, {
        actorUserId: userId, actorOrgId: orgId, action: "TEAM_INVITED", subjectType: "org_invitation", subjectId: r[0].id,
        details: { role: input.role, inventoryLevel: input.inventoryLevel ?? null },
      });
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

export async function revokeInvitation(driver: Driver, userId: string, orgId: string, invitationId: unknown): Promise<void> {
  const id = parseOrThrow(uuid, invitationId);
  await runIn(driver, { kind: "system" }, async (tx) => {
    await assertOrgAdmin(tx, userId, orgId);
    const r = await tx.query(
      `UPDATE org_invitations SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id`, [id, orgId]);
    if (!r.length) throw new AppError("NOT_FOUND", "Invitation not found.");
    await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action: "TEAM_INVITATION_REVOKED", subjectType: "org_invitation", subjectId: id });
  });
}

async function writeGrant(tx: Tx, orgId: string, memberId: string, level: InventoryLevel, grantedBy: string): Promise<void> {
  await tx.query(
    `INSERT INTO org_inventory_grants (org_id, user_id, level, granted_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, user_id) DO UPDATE SET level = EXCLUDED.level, granted_by = EXCLUDED.granted_by, granted_at = now(), revoked_at = NULL`,
    [orgId, memberId, level, grantedBy]);
}

const revokeGrant = (tx: Tx, orgId: string, memberId: string) =>
  tx.query(`UPDATE org_inventory_grants SET revoked_at = now() WHERE org_id = $1 AND user_id = $2 AND revoked_at IS NULL`, [orgId, memberId]);

/** Gives, changes or (with no level) ends a member's stock access. Administrators may set their own. */
export async function setInventoryLevel(driver: Driver, userId: string, orgId: string, raw: unknown): Promise<void> {
  const input = parseOrThrow(z.object({ memberId: uuid, inventoryLevel: optionalLevel }), raw);
  await runIn(driver, { kind: "system" }, async (tx) => {
    await assertOrgAdmin(tx, userId, orgId);
    const m = await tx.query(
      `SELECT 1 FROM organization_memberships WHERE org_id = $1 AND user_id = $2 AND status = 'ACTIVE' FOR UPDATE`, [orgId, input.memberId]);
    if (!m.length) throw new AppError("NOT_FOUND", "Team member not found.");
    if (input.inventoryLevel) await writeGrant(tx, orgId, input.memberId, input.inventoryLevel, userId);
    else await revokeGrant(tx, orgId, input.memberId);
    await writeAudit(tx, {
      actorUserId: userId, actorOrgId: orgId, action: "INVENTORY_ACCESS_SET", subjectType: "user", subjectId: input.memberId,
      details: { level: input.inventoryLevel ?? null },
    });
  });
}

/** Ends a membership, its stock access and any invitations that person sent. The last administrator cannot be removed. */
export async function removeMember(driver: Driver, userId: string, orgId: string, memberId: unknown): Promise<void> {
  const id = parseOrThrow(uuid, memberId);
  await runIn(driver, { kind: "system" }, async (tx) => {
    await assertOrgAdmin(tx, userId, orgId);
    // Locks every administrator row, so two administrators cannot remove each other at the same moment.
    const admins = await tx.query<{ user_id: string }>(
      `SELECT user_id FROM organization_memberships WHERE org_id = $1 AND role = 'ORG_ADMIN' AND status = 'ACTIVE' ORDER BY id FOR UPDATE`, [orgId]);
    if (!admins.some((a) => a.user_id === userId)) throw new AppError("FORBIDDEN", "You are no longer an administrator of this organization.");
    if (admins.length === 1 && admins[0].user_id === id) {
      throw new AppError("CONFLICT", "You are the only administrator. Invite another administrator before you leave.");
    }
    const r = await tx.query(
      `UPDATE organization_memberships SET status = 'REVOKED', revoked_at = now() WHERE org_id = $1 AND user_id = $2 AND status = 'ACTIVE' RETURNING id`, [orgId, id]);
    if (!r.length) throw new AppError("NOT_FOUND", "Team member not found.");
    await revokeGrant(tx, orgId, id);
    await tx.query(
      `UPDATE org_invitations SET revoked_at = now() WHERE org_id = $1 AND invited_by = $2 AND accepted_at IS NULL AND revoked_at IS NULL`, [orgId, id]);
    await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action: "TEAM_MEMBER_REMOVED", subjectType: "user", subjectId: id });
  });
}

type InvitationRow = { id: string; org_id: string; org_name: string; email: string; role: MemberRole; inventory_level: InventoryLevel | null; invited_by: string };

async function findInvitation(tx: Tx, token: unknown, lock: "FOR UPDATE OF i" | "" = ""): Promise<InvitationRow | null> {
  if (typeof token !== "string" || !token || token.length > 200) return null;
  const r = await tx.query<InvitationRow>(
    `SELECT i.id, i.org_id, o.display_name AS org_name, i.email, i.role::text AS role, i.inventory_level, i.invited_by
       FROM org_invitations i JOIN organizations o ON o.id = i.org_id
      WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
        AND o.status = 'APPROVED' AND NOT o.publication_suspended ${lock}`, [hashToken(token)]);
  return r[0] ?? null;
}

export type Invitation = { orgName: string; email: string; role: MemberRole; inventoryLevel: InventoryLevel | null; hasAccount: boolean };

/** What the /join page shows. Null for a link that is wrong, used, revoked or expired. */
export async function getInvitation(driver: Driver, token: unknown): Promise<Invitation | null> {
  return runIn(driver, { kind: "system" }, async (tx) => {
    const i = await findInvitation(tx, token);
    if (!i) return null;
    const u = await tx.query(`SELECT 1 FROM users WHERE email = $1`, [i.email]);
    return { orgName: i.org_name, email: i.email, role: i.role, inventoryLevel: i.inventory_level, hasAccount: u.length > 0 };
  });
}

const newAccountSchema = z.object({
  displayName: z.string().trim().min(2, "Enter your name").max(120),
  password: passwordSchema,
  passwordConfirm: z.string(),
}).refine((v) => v.password === v.passwordConfirm, { path: ["passwordConfirm"], message: "The two passwords do not match" });

/**
 * Joins the organization: as the signed-in user, whose email must be the invited one, or by creating an account for
 * that email. Creating an account returns a session token. An existing account is never entered without signing in.
 */
export async function acceptInvitation(
  driver: Driver, token: unknown, as: { userId: string } | { newAccount: unknown },
): Promise<{ orgId: string; sessionToken?: string }> {
  const account = "newAccount" in as ? parseOrThrow(newAccountSchema, as.newAccount) : null;
  const passwordHash = account ? await hashPassword(account.password) : null;
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      const i = await findInvitation(tx, token, "FOR UPDATE OF i");
      if (!i) throw badInvitation();
      let userId: string;
      if ("userId" in as) {
        const u = await tx.query<{ email: string }>(`SELECT email FROM users WHERE id = $1 AND status = 'ACTIVE'`, [as.userId]);
        if (u[0]?.email !== i.email) throw new AppError("FORBIDDEN", `This invitation is for ${i.email}. Sign in with that email to accept it.`);
        userId = as.userId;
        await tx.query(`UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1`, [userId]);
      } else {
        const u = await tx.query<{ id: string }>(
          `INSERT INTO users (email, display_name, password_hash, password_set_at, email_verified_at) VALUES ($1, $2, $3, now(), now())
           ON CONFLICT (email) DO NOTHING RETURNING id`, [i.email, account!.displayName, passwordHash]);
        if (!u.length) throw new AppError("CONFLICT", "An account with this email already exists. Sign in to accept.");
        userId = u[0].id;
      }
      await tx.query(
        `INSERT INTO organization_memberships (org_id, user_id, role, status, invited_by) VALUES ($1, $2, $3::membership_role, 'ACTIVE', $4)
         ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'ACTIVE', invited_by = EXCLUDED.invited_by, revoked_at = NULL
          WHERE organization_memberships.status <> 'ACTIVE'`, [i.org_id, userId, i.role, i.invited_by]);
      if (i.inventory_level) await writeGrant(tx, i.org_id, userId, i.inventory_level, i.invited_by);
      await tx.query(`UPDATE org_invitations SET accepted_at = now() WHERE id = $1`, [i.id]);
      await writeAudit(tx, {
        actorUserId: userId, actorOrgId: i.org_id, action: "TEAM_JOINED", subjectType: "org_invitation", subjectId: i.id,
        details: { role: i.role, inventoryLevel: i.inventory_level },
      });
      return { orgId: i.org_id, sessionToken: account ? await createSession(tx, userId) : undefined };
    });
  } catch (err) {
    throw fromDbError(err);
  }
}
