"use server";

import { revalidatePath } from "next/cache";
import type { KeptState } from "@/components/forms";
import { actionErrorState } from "@/server/action-state";
import { getDriver } from "@/server/db";
import { confirmEmail, sendEmailConfirmation } from "@/server/modules/identity";
import { rateLimit } from "@/server/rate-limit";
import { requireUser } from "@/server/session";

async function run(name: string, fn: (userId: string) => Promise<string>): Promise<KeptState> {
  const user = await requireUser();
  if (!rateLimit(`${name}:${user.id}`, 5, 15 * 60_000).ok) return { error: "Too many attempts. Please wait 15 minutes and try again." };
  try {
    const message = await fn(user.id);
    revalidatePath("/", "layout");
    return { ok: true, message };
  } catch (err) {
    return actionErrorState(err, "email-confirm");
  }
}

export async function confirmEmailAction(token: string): Promise<KeptState> {
  return run("email-confirm", async (userId) => {
    await confirmEmail(await getDriver(), userId, token);
    return "Your email is confirmed.";
  });
}

export async function resendConfirmationAction(): Promise<KeptState> {
  return run("email-resend", async (userId) => {
    await sendEmailConfirmation(await getDriver(), userId);
    return "Sent. Open the newest email from us and press the button on the page it links to.";
  });
}
