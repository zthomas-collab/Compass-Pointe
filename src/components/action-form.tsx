"use client";

import { useActionState } from "react";
import { FormMessage, SubmitButton, type KeptState } from "./forms";

export type KeptAction = (prev: KeptState, form: FormData) => Promise<KeptState>;

/** A form for one server action: its message, its fields and its button. Typed values come back through `v` after an error. */
export function ActionForm({ action, submit, tone = "btn-secondary", confirm, children }: {
  action: KeptAction;
  submit: string;
  tone?: string;
  /** Asks this before sending, for actions that take something away. */
  confirm?: string;
  children?: (state: KeptState, v: (name: string) => string) => React.ReactNode;
}) {
  const [state, formAction] = useActionState(action, {});
  return (
    <form action={formAction} className="grid gap-4" key={JSON.stringify(state.values ?? {})}
      onSubmit={confirm ? (e) => { if (!window.confirm(confirm)) e.preventDefault(); } : undefined}>
      <FormMessage state={state} />
      {children?.(state, (name) => state.values?.[name] ?? "")}
      <div><SubmitButton className={`btn ${tone}`}>{submit}</SubmitButton></div>
    </form>
  );
}
