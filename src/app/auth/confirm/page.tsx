import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { getCurrentUser } from "@/server/session";
import { confirmEmailAction } from "./actions";

export const metadata: Metadata = { title: "Confirm your email", robots: { index: false, follow: false }, referrer: "no-referrer" };
export const dynamic = "force-dynamic";

/**
 * Where the emailed confirmation link opens. Opening it changes nothing, because email scanners open links by themselves.
 * The person must be signed in: an address typed by someone else can then never be confirmed for that other person's account.
 */
export default async function ConfirmEmailPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams;
  if (typeof token !== "string") redirect("/signin"); // sign-in links from before passwords
  const user = await getCurrentUser();
  return (
    <div className="mx-auto w-full max-w-xl px-4 py-6">
      <h1 className="text-2xl font-bold">Confirm your email</h1>
      <div className="card mt-4 p-4">
        {!user ? (
          <>
            <p className="mb-3">Sign in with the account you created, then open the link from your email again. If you didn&apos;t create an account, you can ignore the email.</p>
            <Link className="btn btn-primary" href="/signin">Sign in</Link>
          </>
        ) : user.emailVerified ? (
          <p><span className="badge tone-ok">Confirmed</span> <strong className="break-words">{user.email}</strong> is confirmed. There is nothing else to do.</p>
        ) : (
          <>
            <p className="mb-3">Is <strong className="break-words">{user.email}</strong> your address?</p>
            <ActionForm action={confirmEmailAction.bind(null, token)} submit="Yes, confirm it" tone="btn-primary" />
          </>
        )}
      </div>
    </div>
  );
}
