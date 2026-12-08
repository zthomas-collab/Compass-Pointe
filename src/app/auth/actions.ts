"use server";

import { redirect } from "next/navigation";
import { actionErrorState } from "@/server/action-state";
import { getDriver } from "@/server/db";
import { assertAuthAllowed, registerOrganization, resolveSession, revokeSession, signInWithPassword } from "@/server/modules/identity";
import { rateLimit } from "@/server/rate-limit";
import { clearSessionCookie, clientKey, getSessionToken, postSignInPath, setSessionCookie } from "@/server/session";

export type { FormState } from "@/server/action-state";
import type { FormState } from "@/server/action-state";

const toState = (err: unknown): FormState => actionErrorState(err, "auth");

/** Form state that also hands back what was typed (never passwords), so a form keeps its values after an error. */
export type AuthFormState = FormState & { values?: Record<string, string> };

export async function keptValues(form: FormData): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of form.entries()) {
    if (typeof v !== "string" || k === "password" || k === "passwordConfirm" || k.startsWith("$")) continue;
    out[k] = k in out ? `${out[k]},${v}` : v;
  }
  return out;
}

async function limited(bucket: string, limit: number): Promise<FormState | null> {
  const rl = rateLimit(`${bucket}:${await clientKey()}`, limit, 15 * 60_000);
  return rl.ok ? null : { error: "Too many attempts. Please wait and try again." };
}

async function landingFor(sessionToken: string): Promise<string> {
  const user = await resolveSession(await getDriver(), sessionToken);
  return user ? postSignInPath(user) : "/dashboard";
}

/** Registers an organization and signs the registrant in. The organization then waits for administrator approval. */
export async function registerAction(_prev: AuthFormState, form: FormData): Promise<AuthFormState> {
  assertAuthAllowed();
  const blocked = await limited("register", 5);
  if (blocked) return blocked;
  let target = "/dashboard";
  try {
    const { sessionToken } = await registerOrganization(await getDriver(), {
      ...Object.fromEntries(form.entries()),
      additionalServiceTypes: form.getAll("additionalServiceTypes"),
    });
    await setSessionCookie(sessionToken);
    target = await landingFor(sessionToken);
  } catch (err) {
    return { ...toState(err), values: await keptValues(form) };
  }
  redirect(target);
}

export async function signInAction(_prev: AuthFormState, form: FormData): Promise<AuthFormState> {
  assertAuthAllowed();
  const blocked = await limited("signin", 10);
  if (blocked) return blocked;
  let target = "/dashboard";
  try {
    const { sessionToken } = await signInWithPassword(await getDriver(), {
      email: form.get("email") ?? "",
      password: form.get("password") ?? "",
    });
    await setSessionCookie(sessionToken);
    target = await landingFor(sessionToken);
  } catch (err) {
    return { ...toState(err), values: await keptValues(form) };
  }
  redirect(target);
}

export async function signOutAction(): Promise<void> {
  const token = await getSessionToken();
  if (token) await revokeSession(await getDriver(), token);
  await clearSessionCookie();
  redirect("/");
}
