"use client";

import { useActionState } from "react";
import type { FormState } from "@/app/auth/actions";

type Props = {
  /** Set while viewing as a demo account: who is shown, and the administrator behind it. */
  viewing: { name: string; adminEmail: string } | null;
  viewAs: (prev: FormState, form: FormData) => Promise<FormState>;
  stop: () => Promise<void>;
};

/** Platform administrators: switch between the demo citizen and nonprofit views and back. */
export function ViewAsBar({ viewing, viewAs, stop }: Props) {
  const [state, formAction, pending] = useActionState(viewAs, {});
  // 44px targets on phones and touch screens, compact with a mouse.
  const segment = "inline-flex min-h-11 items-center rounded-full px-3 font-semibold text-brand hover:bg-soft md:pointer-fine:min-h-7";
  return (
    <aside aria-label="View as" className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 pb-2 text-center text-sm sm:py-1">
      <span>
        {viewing ? (
          <>Viewing as <strong>{viewing.name}</strong> (you are {viewing.adminEmail}). What you do here is real.</>
        ) : (
          <strong>View the site as:</strong>
        )}
      </span>
      <div className="flex rounded-full border border-line bg-surface p-0.5">
        {(["citizen", "nonprofit"] as const).map((target) => (
          <form key={target} action={formAction}>
            <input type="hidden" name="target" value={target} />
            <button className={segment} disabled={pending}>
              {target === "citizen" ? "Citizen" : "Nonprofit"}
            </button>
          </form>
        ))}
        {viewing && (
          <form action={stop}>
            <button className={segment}>Back to my account</button>
          </form>
        )}
      </div>
      {state.error && <p role="alert" className="basis-full text-bad">{state.error}</p>}
    </aside>
  );
}
