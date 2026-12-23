"use client";

import { useActionState } from "react";
import { ActionForm, type KeptAction } from "./action-form";
import { Field, FieldError, FormMessage, SubmitButton, type KeptState } from "./forms";

type Choice = { id: string; name: string };

export function RuleForm({ action, counties, categories, orgs }: { action: KeptAction; counties: Choice[]; categories: Choice[]; orgs: Choice[] }) {
  return (
    <ActionForm action={action} submit="Add rule" tone="btn-primary">
      {(state, v) => (
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="field"><span>County</span>
            <select className="input" name="countyId" required defaultValue={v("countyId") || (counties.length === 1 ? counties[0].id : "")}>
              <option value="" disabled>Choose a county</option>
              {counties.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <FieldError state={state} name="countyId" /></label>
          <label className="field"><span>Organization to suggest</span>
            <select className="input" name="handlerOrgId" required defaultValue={v("handlerOrgId")}>
              <option value="" disabled>Choose an organization</option>
              {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
            <FieldError state={state} name="handlerOrgId" /></label>
          <Field label="ZIP code (optional)" name="zip" state={state} inputMode="numeric" pattern="[0-9]{5}" maxLength={5} defaultValue={v("zip")}
            hint="Leave blank for the whole county." />
          <label className="field"><span>Type of help (optional)</span>
            <small className="text-muted">Leave on any type to cover every request.</small>
            <select className="input" name="categoryCode" defaultValue={v("categoryCode")}>
              <option value="">Any type</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></label>
          <Field label="Priority" name="priority" type="number" min={1} max={1000} step={1} required state={state} defaultValue={v("priority") || 100}
            hint="Between equal matches, the lowest number wins." />
          <Field label="Note (optional)" name="note" maxLength={500} state={state} defaultValue={v("note")} hint="Only administrators see it." />
        </div>
      )}
    </ActionForm>
  );
}

export function RuleToggle({ action, active, rule }: { action: () => Promise<KeptState>; active: boolean; rule: string }) {
  const [state, formAction] = useActionState(action, {});
  return (
    <form action={formAction} className="grid gap-2">
      <FormMessage state={state} />
      <SubmitButton className="btn btn-secondary">{active ? "Turn off" : "Turn on"}<span className="sr-only"> {rule}</span></SubmitButton>
    </form>
  );
}
