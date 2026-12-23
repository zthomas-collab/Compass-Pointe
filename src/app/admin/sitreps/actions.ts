"use server";

import { redirect } from "next/navigation";
import type { KeptState } from "@/components/forms";
import { actionErrorState } from "@/server/action-state";
import { getDriver } from "@/server/db";
import { createSitrep } from "@/server/modules/sitreps";
import { requireUser } from "@/server/session";
import { getObjectStore, type ObjectStore } from "@/server/storage";

export async function createSitrepAction(_prev: KeptState, form: FormData): Promise<KeptState> {
  const user = await requireUser();
  const fields = Object.fromEntries(["id", "event", "signerTitle"].map((k) => [k, String(form.get(k) ?? "")]));
  let store: ObjectStore;
  try {
    store = getObjectStore();
  } catch {
    return { error: "Reports can't be saved yet: file storage isn't set up on this server.", values: fields };
  }
  let id: string;
  try {
    id = await createSitrep(await getDriver(), store, user.id, fields);
  } catch (err) {
    return { ...actionErrorState(err, "sitreps"), values: fields };
  }
  redirect(`/admin/sitreps?created=${id}`);
}
