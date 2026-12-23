import type { Metadata } from "next";
import Link from "next/link";
import { RuleForm, RuleToggle } from "@/components/routing-forms";
import { getDriver } from "@/server/db";
import { listAssistanceCategories, listProviderOrgs, listRoutingRules } from "@/server/modules/assistance";
import { listManageableCounties } from "@/server/modules/counties";
import { requireUser } from "@/server/session";
import { gateAdminError } from "../events/gate";
import { createRuleAction, toggleRuleAction } from "./actions";

export const metadata: Metadata = { title: "Routing rules", robots: { index: false } };
export const dynamic = "force-dynamic";

/** Which organization is suggested for new assistance requests. County administrators see only their counties. */
export default async function RoutingPage() {
  const user = await requireUser();
  const db = await getDriver();
  let orgs;
  try {
    orgs = await listProviderOrgs(db, user.id);
  } catch (err) {
    return gateAdminError(err);
  }
  const [rules, counties, categories] = await Promise.all([listRoutingRules(db, user.id), listManageableCounties(db, user.id), listAssistanceCategories(db)]);
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6">
      <Link href="/admin" className="text-sm text-brand underline">← Administration</Link>
      <h1 className="mt-2 text-2xl font-bold">Routing rules</h1>
      <p className="text-sm text-muted">
        A rule suggests an organization for each new assistance request. The closest match is used: ZIP code first, then type of help, then the whole
        county. A rule never shares anything. An administrator makes each referral, and only if the person agreed.
      </p>
      <section className="mt-6" aria-labelledby="rules-h">
        <h2 id="rules-h" className="text-lg font-semibold">Current rules</h2>
        <ul className="mt-2 divide-y divide-line">
          {rules.map((r) => {
            const covers = `${r.countyName} County, ${r.zip ? `ZIP ${r.zip}` : "all ZIP codes"}, ${r.categoryLabel ?? "any type of help"}`;
            return (
              <li key={r.id} className="grid gap-2 py-3 sm:grid-cols-[1fr_auto] sm:items-center">
                <div>
                  <p className="font-medium">{covers} {!r.active && <span className="badge tone-muted">Off</span>}</p>
                  <p className="text-sm text-muted">Suggests {r.handlerOrgName} · priority {r.priority}</p>
                  {r.note && <p className="text-sm">{r.note}</p>}
                </div>
                <RuleToggle action={toggleRuleAction.bind(null, r.id, !r.active)} active={r.active} rule={covers} />
              </li>
            );
          })}
          {rules.length === 0 && <li className="py-3 text-sm text-muted">No rules yet. An administrator chooses the organization for each request.</li>}
        </ul>
      </section>
      <section className="card mt-6 p-4" aria-labelledby="add-h">
        <h2 id="add-h" className="mb-2 text-lg font-semibold">New rule</h2>
        <RuleForm action={createRuleAction} counties={counties.map((c) => ({ id: c.id, name: `${c.name}, ${c.state}` }))}
          categories={categories.map((c) => ({ id: c.code, name: c.label }))} orgs={orgs} />
      </section>
    </div>
  );
}
