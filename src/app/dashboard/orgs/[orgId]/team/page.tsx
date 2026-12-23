import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { InviteForm, StockAccessForm } from "@/components/team-forms";
import { INVENTORY_LEVEL_LABELS, MEMBER_ROLE_LABELS, whenText } from "@/lib/inventory";
import { getDriver } from "@/server/db";
import { AppError } from "@/server/errors";
import { getTeam } from "@/server/modules/team";
import { requireUser } from "@/server/session";
import { inviteAction, removeMemberAction, revokeInvitationAction, stockAccessAction } from "./actions";

export const metadata: Metadata = { title: "Team", robots: { index: false } };
export const dynamic = "force-dynamic";

const short = (label: string) => label.split(":")[0];

/** Staff of one organization: who is in, what they may do with stock, and invitations. Administrators only. */
export default async function TeamPage({ params }: { params: Promise<{ orgId: string }> }) {
  const user = await requireUser();
  const { orgId } = await params;
  let team;
  try {
    team = await getTeam(await getDriver(), user.id, orgId);
  } catch (err) {
    if (err instanceof AppError && err.code === "NOT_FOUND") notFound();
    if (err instanceof AppError && err.code === "FORBIDDEN") return <p className="mx-auto max-w-4xl px-4 py-6">{err.message}</p>;
    throw err;
  }
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/dashboard" className="text-sm text-brand underline">← Dashboard</Link>
      <h1 className="mt-2 text-2xl font-bold">Team: {team.orgName}</h1>
      <p className="mt-1 text-sm text-muted">Being on the team doesn&apos;t show anyone your stock. Give stock access to the people who count it or hand it out.</p>
      <section className="card mt-4 p-4" aria-labelledby="members">
        <h2 id="members" className="text-xl">Members ({team.members.length})</h2>
        <ul className="mt-2 divide-y divide-line">
          {team.members.map((m) => (
            <li key={m.userId} className="grid gap-3 py-3">
              <div>
                <span className="font-semibold">{m.name}{m.isMe && " (you)"}</span>{" "}
                <span className="badge tone-muted">{short(MEMBER_ROLE_LABELS[m.role])}</span>
                <div className="text-sm break-words text-muted">{m.email}</div>
              </div>
              <StockAccessForm action={stockAccessAction.bind(null, orgId, m.userId)} level={m.inventoryLevel} name={m.name} />
              <ActionForm action={removeMemberAction.bind(null, orgId, m.userId)} submit={m.isMe ? "Leave this organization" : `Remove ${m.name}`} tone="btn-danger"
                confirm={m.isMe ? `Leave ${team.orgName}? You'll need a new invitation to come back.` : `Remove ${m.name} from ${team.orgName}? Their access ends now.`} />
            </li>
          ))}
        </ul>
      </section>
      <section className="card mt-4 p-4" aria-labelledby="invite">
        <h2 id="invite" className="mb-3 text-xl">Invite someone</h2>
        <InviteForm action={inviteAction.bind(null, orgId)} />
      </section>
      {team.invitations.length > 0 && (
        <section className="card mt-4 p-4" aria-labelledby="pending">
          <h2 id="pending" className="text-xl">Waiting for an answer ({team.invitations.length})</h2>
          <ul className="mt-2 divide-y divide-line">
            {team.invitations.map((i) => (
              <li key={i.id} className="grid gap-2 py-3">
                <div>
                  <span className="font-semibold break-words">{i.email}</span>{" "}
                  <span className="badge tone-muted">{short(MEMBER_ROLE_LABELS[i.role])}</span>{" "}
                  {i.inventoryLevel && <span className="badge tone-brand">Stock: {short(INVENTORY_LEVEL_LABELS[i.inventoryLevel])}</span>}
                  <div className="text-xs text-muted">Expires {whenText(i.expiresAt)}</div>
                </div>
                <ActionForm action={revokeInvitationAction.bind(null, orgId, i.id)} submit="Cancel invitation" />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
