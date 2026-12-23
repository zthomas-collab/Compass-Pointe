"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { keptValues } from "@/app/auth/actions";
import type { KeptState } from "@/components/forms";
import { actionErrorState } from "@/server/action-state";
import { getDriver } from "@/server/db";
import { editResource, moderateResource, submitResource } from "@/server/modules/learning";
import { requireUser } from "@/server/session";

const fields = (form: FormData) => Object.fromEntries(form.entries());
const failed = async (err: unknown, form: FormData): Promise<KeptState> => ({ ...actionErrorState(err, "learning"), values: await keptValues(form) });

function refresh() {
  revalidatePath("/learn", "layout");
  revalidatePath("/dashboard/learning", "layout");
  revalidatePath("/admin/learning");
}

export async function submitLearningAction(_prev: KeptState, form: FormData): Promise<KeptState> {
  const user = await requireUser();
  let status: string;
  try {
    ({ status } = await submitResource(await getDriver(), user.id, fields(form)));
  } catch (err) {
    return failed(err, form);
  }
  refresh();
  redirect(status === "PUBLISHED" ? "/admin/learning?status=PUBLISHED&added=1" : "/dashboard/learning?submitted=1");
}

export async function editLearningAction(_prev: KeptState, form: FormData): Promise<KeptState> {
  const user = await requireUser();
  try {
    const status = await editResource(await getDriver(), user.id, fields(form));
    refresh();
    return { ok: true, message: status === "PUBLISHED" ? "Saved. The change is public now." : "Saved. It is waiting for review.", values: await keptValues(form) };
  } catch (err) {
    return failed(err, form);
  }
}

export async function moderateLearningAction(_prev: KeptState, form: FormData): Promise<KeptState> {
  const user = await requireUser();
  try {
    await moderateResource(await getDriver(), user.id, fields(form));
  } catch (err) {
    return failed(err, form);
  }
  refresh();
  return { ok: true, message: "Decision recorded." };
}
