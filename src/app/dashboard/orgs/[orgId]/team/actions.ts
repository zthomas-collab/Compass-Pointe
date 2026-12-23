"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { keptValues } from "@/app/auth/actions";
import type { KeptState } from "@/components/forms";
import { actionErrorState } from "@/server/action-state";
import { getDriver } from "@/server/db";
import { inviteMember, removeMember, revokeInvitation, setInventoryLevel } from "@/server/modules/team";
import { rateLimit } from "@/server/rate-limit";
import { requireUser } from "@/server/session";

export async function inviteAction(orgId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  const user = await requireUser();
  const values = await keptValues(form);
  // Each invitation is an email to an address the administrator typed.
  if (!rateLimit(`team-invite:${user.id}`, 20, 60 * 60_000).ok) return { error: "You've sent many invitations. Try again in an hour.", values };
  try {
    await inviteMember(await getDriver(), user.id, orgId, Object.fromEntries(form.entries()));
  } catch (err) {
    return { ...actionErrorState(err, "team"), values };
  }
  revalidatePath(`/dashboard/orgs/${orgId}/team`);
  return { ok: true, message: `Invitation emailed to ${values.email}. The link works for 7 days.` };
}

export async function revokeInvitationAction(orgId: string, invitationId: string): Promise<KeptState> {
  const user = await requireUser();
  try {
    await revokeInvitation(await getDriver(), user.id, orgId, invitationId);
  } catch (err) {
    return actionErrorState(err, "team");
  }
  revalidatePath(`/dashboard/orgs/${orgId}/team`);
  return { ok: true, message: "Invitation cancelled." };
}

export async function stockAccessAction(orgId: string, memberId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  const user = await requireUser();
  try {
    await setInventoryLevel(await getDriver(), user.id, orgId, { memberId, inventoryLevel: form.get("inventoryLevel") ?? "" });
  } catch (err) {
    return actionErrorState(err, "team");
  }
  revalidatePath(`/dashboard/orgs/${orgId}/team`);
  return { ok: true, message: "Stock access saved." };
}

export async function removeMemberAction(orgId: string, memberId: string): Promise<KeptState> {
  const user = await requireUser();
  try {
    await removeMember(await getDriver(), user.id, orgId, memberId);
  } catch (err) {
    return actionErrorState(err, "team");
  }
  if (memberId === user.id) redirect("/dashboard");
  revalidatePath(`/dashboard/orgs/${orgId}/team`);
  return { ok: true, message: "Removed from the team." };
}
