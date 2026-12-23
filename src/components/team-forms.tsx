"use client";

import { useActionState } from "react";
import { INVENTORY_LEVELS, INVENTORY_LEVEL_LABELS, MEMBER_ROLES, MEMBER_ROLE_LABELS, type InventoryLevel } from "@/lib/inventory";
import { ActionForm, type KeptAction } from "./action-form";
import { Field, FieldError, FormMessage, NewPasswordFields, SubmitButton } from "./forms";

function LevelOptions() {
  return (
    <>
      <option value="">No stock access</option>
      {INVENTORY_LEVELS.map((l) => <option key={l} value={l}>{INVENTORY_LEVEL_LABELS[l]}</option>)}
    </>
  );
}

export function InviteForm({ action }: { action: KeptAction }) {
  return (
    <ActionForm action={action} submit="Send invitation" tone="btn-primary">
      {(state, v) => (
        <>
          <Field label="Email" name="email" type="email" state={state} required maxLength={254} autoComplete="off" defaultValue={v("email")} />
          <label className="field"><span>Role</span>
            <select className="input" name="role" defaultValue={v("role") || "VIEWER"}>
              {[...MEMBER_ROLES].reverse().map((r) => <option key={r} value={r}>{MEMBER_ROLE_LABELS[r]}</option>)}
            </select>
            <FieldError state={state} name="role" /></label>
          <label className="field"><span>Stock access</span>
            <select className="input" name="inventoryLevel" defaultValue={v("inventoryLevel")}><LevelOptions /></select>
            <FieldError state={state} name="inventoryLevel" /></label>
        </>
      )}
    </ActionForm>
  );
}

export function StockAccessForm({ action, level, name }: { action: KeptAction; level: InventoryLevel | null; name: string }) {
  const [state, formAction] = useActionState(action, {});
  return (
    // Keyed so the saved level becomes the starting value.
    <form action={formAction} key={level ?? "none"} className="grid gap-2">
      <div className="flex flex-wrap items-end gap-2">
        <label className="field min-w-0 flex-1"><span>Stock access</span>
          <select className="input" name="inventoryLevel" aria-label={`Stock access for ${name}`} defaultValue={level ?? ""}><LevelOptions /></select></label>
        <SubmitButton className="btn btn-secondary">Save</SubmitButton>
      </div>
      <FormMessage state={state} />
    </form>
  );
}

export function JoinNewAccountForm({ action, email }: { action: KeptAction; email: string }) {
  return (
    <ActionForm action={action} submit="Create account and join" tone="btn-primary">
      {(state, v) => (
        <>
          <Field label="Email" name="email" type="email" state={state} readOnly value={email} autoComplete="username" />
          <Field label="Your name" name="displayName" state={state} required minLength={2} maxLength={120} autoComplete="name" defaultValue={v("displayName")} />
          <NewPasswordFields state={state} />
        </>
      )}
    </ActionForm>
  );
}

export function JoinSignInForm({ action, email }: { action: KeptAction; email: string }) {
  return (
    <ActionForm action={action} submit="Sign in" tone="btn-primary">
      {(state) => (
        <>
          <Field label="Email" name="email" type="email" state={state} readOnly value={email} autoComplete="username" />
          <Field label="Password" name="password" type="password" state={state} required autoComplete="current-password" />
        </>
      )}
    </ActionForm>
  );
}
