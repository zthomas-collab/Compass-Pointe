"use server";

import { redirect } from "next/navigation";
import { actionErrorState } from "@/server/action-state";
import { getDriver } from "@/server/db";
import { assertAuthAllowed, endViewAs, registerOrganization, resolveSession, revokeSession, signInWithPassword, startViewAs } from "@/server/modules/identity";
import { privilegedMfaRequired } from "@/server/modules/organizations";
import { rateLimit } from "@/server/rate-limit";
import {
  clearSessionCookie,
  clientKey,
  getSessionToken,
  getViewAsReturnToken,
  isPrivileged,
  postSignInPath,
  setSessionCookie,
  setViewAsReturnToken,
} from "@/server/session";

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

/** Platform administrators only: switch this browser to a synthetic citizen or nonprofit account. */
export async function viewAsAction(_prev: FormState, form: FormData): Promise<FormState> {
  const target = form.get("target");
  if (target !== "citizen" && target !== "nonprofit") return { error: "Choose Citizen or Nonprofit." };
  // Already viewing as someone: act as the administrator behind it, and close the demo session being left.
  const returnToken = await getViewAsReturnToken();
  const adminToken = returnToken ?? (await getSessionToken());
  const admin = adminToken ? await resolveSession(await getDriver(), adminToken) : null;
  if (!adminToken || !admin || admin.mfaPending) redirect("/signin");
  if (isPrivileged(admin) && !admin.mfaEnrolled && privilegedMfaRequired()) {
    return { error: "Set up multi-factor authentication on the Security page before switching views." };
  }
  let demoToken: string;
  try {
    demoToken = await startViewAs(await getDriver(), adminToken, target);
  } catch (err) {
    return toState(err);
  }
  const leaving = returnToken ? await getSessionToken() : undefined;
  if (leaving) await endViewAs(await getDriver(), adminToken, leaving);
  await setSessionCookie(demoToken); // clears the return cookie, so it is set again just below
  await setViewAsReturnToken(adminToken);
  redirect(target === "citizen" ? "/" : "/dashboard");
}

export async function stopViewAsAction(): Promise<void> {
  const returnToken = await getViewAsReturnToken();
  const demo = await getSessionToken();
  if (demo && returnToken) await endViewAs(await getDriver(), returnToken, demo);
  await setViewAsReturnToken(null);
  if (returnToken) await setSessionCookie(returnToken);
  redirect("/dashboard");
}

export async function signOutAction(): Promise<void> {
  const driver = await getDriver();
  // Viewing as a demo account: end the administrator's own session too.
  for (const token of [await getSessionToken(), await getViewAsReturnToken()]) {
    if (token) await revokeSession(driver, token);
  }
  await clearSessionCookie();
  await setViewAsReturnToken(null);
  redirect("/");
}
