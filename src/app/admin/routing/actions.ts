"use server";

import { revalidatePath } from "next/cache";
import { keptValues } from "@/app/auth/actions";
import type { KeptState } from "@/components/forms";
import { actionErrorState } from "@/server/action-state";
import { getDriver } from "@/server/db";
import { createRoutingRule, setRoutingRuleActive } from "@/server/modules/assistance";
import { requireUser } from "@/server/session";

export async function createRuleAction(_prev: KeptState, form: FormData): Promise<KeptState> {
  const user = await requireUser();
  try {
    await createRoutingRule(await getDriver(), user.id, Object.fromEntries(form.entries()));
  } catch (err) {
    return { ...actionErrorState(err, "routing"), values: await keptValues(form) };
  }
  revalidatePath("/admin/routing");
  return { ok: true, message: "Rule added." };
}

/** Bound as (ruleId, active). */
export async function toggleRuleAction(ruleId: string, active: boolean): Promise<KeptState> {
  const user = await requireUser();
  try {
    await setRoutingRuleActive(await getDriver(), user.id, ruleId, active);
  } catch (err) {
    return actionErrorState(err, "routing");
  }
  revalidatePath("/admin/routing");
  return {};
}
