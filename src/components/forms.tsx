"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import type { FormState } from "@/app/auth/actions";

/** State from an action that hands back what was typed (never passwords) after an error. */
export type KeptState = FormState & { values?: Record<string, string> };
type KeptAction = (prev: KeptState, form: FormData) => Promise<KeptState>;

export function FieldError({ state, name }: { state: FormState; name: string }) {
  const errs = state.fieldErrors?.[name];
  if (!errs?.length) return null;
  return (
    <span id={`${name}-error`} className="text-sm text-bad">
      {errs.join(", ")}
    </span>
  );
}

export function FormMessage({ state }: { state: FormState }) {
  if (state.error) return <p role="alert" className="rounded-md bg-bad-bg p-3 text-sm text-bad">{state.error}</p>;
  if (state.message) return <p role="status" className="rounded-md bg-ok-bg p-3 text-sm text-ok">{state.message}</p>;
  return null;
}

export function SubmitButton({ children, className = "btn btn-primary" }: { children: React.ReactNode; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending} aria-busy={pending}>
      {pending ? "Working…" : children}
    </button>
  );
}

export function Field(props: { label: string; name: string; state: FormState; hint?: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  const { label, name, state, hint, ...rest } = props;
  const invalid = Boolean(state.fieldErrors?.[name]?.length);
  return (
    <label className="field">
      <span>{label}</span>
      {hint && <small className="text-muted">{hint}</small>}
      <input className="input" name={name} aria-invalid={invalid} aria-describedby={invalid ? `${name}-error` : undefined} {...rest} />
      <FieldError state={state} name={name} />
    </label>
  );
}

export function SignInForm({ action, emailLabel = "Email" }: { action: KeptAction; emailLabel?: string }) {
  const [state, formAction] = useActionState(action, {});
  return (
    <form action={formAction} className="grid gap-4" key={JSON.stringify(state.values ?? {})}>
      <FormMessage state={state} />
      <Field label={emailLabel} name="email" type="email" state={state} required autoComplete="email" defaultValue={state.values?.email} />
      <Field label="Password" name="password" type="password" state={state} required autoComplete="current-password" />
      <SubmitButton>Sign in</SubmitButton>
    </form>
  );
}

/** A new password and its confirmation, for registration and sign-up forms. */
export function NewPasswordFields({ state }: { state: FormState }) {
  return (
    <>
      <Field label="Password" name="password" type="password" state={state} required minLength={10} maxLength={200}
        autoComplete="new-password" hint="At least 10 characters." />
      <Field label="Confirm password" name="passwordConfirm" type="password" state={state} required minLength={10} maxLength={200}
        autoComplete="new-password" />
    </>
  );
}
