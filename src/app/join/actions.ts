"use server";

import { redirect } from "next/navigation";
import { keptValues } from "@/app/auth/actions";
import type { KeptState } from "@/components/forms";
import { actionErrorState } from "@/server/action-state";
import { getDriver } from "@/server/db";
import { assertAuthAllowed, resolveSession, signInWithPassword } from "@/server/modules/identity";
import { acceptInvitation } from "@/server/modules/team";
import { rateLimit } from "@/server/rate-limit";
import { clientKey, requireUser, setSessionCookie } from "@/server/session";

const tooMany = { error: "Too many attempts. Please wait and try again." };

export async function joinAction(token: string): Promise<KeptState> {
  const user = await requireUser();
  try {
    await acceptInvitation(await getDriver(), token, { userId: user.id });
  } catch (err) {
    return actionErrorState(err, "join");
  }
  redirect("/dashboard");
}

export async function joinNewAccountAction(token: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  assertAuthAllowed();
  if (!rateLimit(`register:${await clientKey()}`, 5, 15 * 60_000).ok) return { ...tooMany, values: await keptValues(form) };
  try {
    const { sessionToken } = await acceptInvitation(await getDriver(), token, { newAccount: Object.fromEntries(form.entries()) });
    await setSessionCookie(sessionToken!);
  } catch (err) {
    return { ...actionErrorState(err, "join"), values: await keptValues(form) };
  }
  redirect("/dashboard");
}

/** Signs in and comes back to the invitation. With a second factor, the person opens the emailed link again afterwards. */
export async function joinSignInAction(token: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  assertAuthAllowed();
  if (!rateLimit(`signin:${await clientKey()}`, 10, 15 * 60_000).ok) return tooMany;
  let mfaPending = false;
  try {
    const db = await getDriver();
    const { sessionToken } = await signInWithPassword(db, { email: form.get("email") ?? "", password: form.get("password") ?? "" });
    await setSessionCookie(sessionToken);
    mfaPending = Boolean((await resolveSession(db, sessionToken))?.mfaPending);
  } catch (err) {
    return actionErrorState(err, "join");
  }
  redirect(mfaPending ? "/auth/mfa" : `/join?token=${encodeURIComponent(token)}`);
}
