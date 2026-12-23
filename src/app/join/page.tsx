import type { Metadata } from "next";
import { ActionForm } from "@/components/action-form";
import { SignOutForm } from "@/components/sign-out";
import { JoinNewAccountForm, JoinSignInForm } from "@/components/team-forms";
import { INVENTORY_LEVEL_LABELS, MEMBER_ROLE_LABELS } from "@/lib/inventory";
import { getDriver } from "@/server/db";
import { getInvitation } from "@/server/modules/team";
import { getCurrentUser } from "@/server/session";
import { signOutAction } from "../auth/actions";
import { joinAction, joinNewAccountAction, joinSignInAction } from "./actions";

export const metadata: Metadata = { title: "Join a team", robots: { index: false }, referrer: "no-referrer" };
export const dynamic = "force-dynamic";

/** Where an emailed staff invitation opens. */
export default async function JoinPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token = "" } = await searchParams;
  const [invitation, user] = await Promise.all([getInvitation(await getDriver(), token), getCurrentUser()]);
  return (
    <div className="mx-auto w-full max-w-xl px-4 py-6">
      {!invitation ? (
        <>
          <h1 className="text-2xl font-bold">This invitation doesn&apos;t work any more</h1>
          <p className="mt-2 text-muted">It was already used, was cancelled, or is more than 7 days old. Ask the person who invited you to send a new one.</p>
        </>
      ) : (
        <>
          <h1 className="text-2xl font-bold">Join {invitation.orgName}</h1>
          <p className="mt-2 text-muted">You&apos;re invited with these permissions:</p>
          <ul className="mt-1 list-disc pl-5 text-sm">
            <li>{MEMBER_ROLE_LABELS[invitation.role]}</li>
            <li>{invitation.inventoryLevel ? INVENTORY_LEVEL_LABELS[invitation.inventoryLevel] : "No stock access"}</li>
          </ul>
          <div className="card mt-4 p-4">
            {user && user.email !== invitation.email ? (
              <>
                <p className="mb-3">This invitation is for <strong className="break-words">{invitation.email}</strong>. You&apos;re signed in as {user.email}. Sign out, then open the link from your email again.</p>
                <SignOutForm action={signOutAction} userId={user.id} className="btn btn-primary">Sign out</SignOutForm>
              </>
            ) : user ? (
              <ActionForm action={joinAction.bind(null, token)} submit={`Join as ${user.displayName}`} tone="btn-primary" />
            ) : invitation.hasAccount ? (
              <>
                <p className="mb-3 text-sm text-muted">You already have an account. Sign in to accept. If you use a sign-in code, open the link from your email again afterwards.</p>
                <JoinSignInForm action={joinSignInAction.bind(null, token)} email={invitation.email} />
              </>
            ) : (
              <JoinNewAccountForm action={joinNewAccountAction.bind(null, token)} email={invitation.email} />
            )}
          </div>
        </>
      )}
    </div>
  );
}
