"use client";

import { useActionState, useState } from "react";
import type { FormState } from "@/app/auth/actions";
import type { ListingFormState } from "@/app/trading-post/actions";
import { Field, FieldError, FormMessage, SubmitButton } from "./forms";
import { CATEGORY_LABELS, CONDITION_LABELS, EXCHANGE_LABELS } from "./trade-status";

type Action = (prev: FormState, form: FormData) => Promise<FormState>;
type ListingAction = (prev: ListingFormState, form: FormData) => Promise<ListingFormState>;

export type ListingDefaults = {
  orgId?: string;
  title?: string; description?: string; category?: string; condition?: string; quantity?: number; quantityUnit?: string | null;
  exchangeType?: string; lookingFor?: string | null; city?: string; state?: string; postalCode?: string; pickupNotes?: string | null;
};

/** Create or edit a listing. After a validation error the form is rebuilt with what was typed. */
export function ListingForm({ action, defaults = {}, submit }: { action: ListingAction; defaults?: ListingDefaults; submit: string }) {
  const [state, formAction] = useActionState(action, {});
  const v = (name: keyof ListingDefaults) => state.values?.[name] ?? (defaults[name] == null ? "" : String(defaults[name]));
  const [exchange, setExchange] = useState(v("exchangeType") || "TRADE");
  return (
    <form action={formAction} className="grid gap-4" key={JSON.stringify(state.values ?? {})}>
      <FormMessage state={state} />
      {defaults.orgId && <input type="hidden" name="orgId" value={defaults.orgId} />}
      <Field label="Title" name="title" state={state} required minLength={3} maxLength={120} defaultValue={v("title")} hint="For example: 40 folding chairs, or a cargo van for a weekend." />
      <label className="field">
        <span>Description</span>
        <textarea className="input min-h-28" name="description" required minLength={10} maxLength={4000} defaultValue={v("description")} aria-invalid={Boolean(state.fieldErrors?.description)} />
        <FieldError state={state} name="description" />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="field">
          <span>Category</span>
          <select className="input" name="category" required defaultValue={v("category")}>
            <option value="" disabled>Choose one</option>
            {Object.entries(CATEGORY_LABELS).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </select>
          <FieldError state={state} name="category" />
        </label>
        <label className="field">
          <span>Condition</span>
          <select className="input" name="condition" required defaultValue={v("condition")}>
            <option value="" disabled>Choose one</option>
            {Object.entries(CONDITION_LABELS).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
          </select>
          <FieldError state={state} name="condition" />
        </label>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Quantity" name="quantity" state={state} type="number" min="1" step="1" required defaultValue={v("quantity") || "1"} />
        <Field label="Unit (optional)" name="quantityUnit" state={state} maxLength={40} defaultValue={v("quantityUnit")} hint="chairs, pallets, hours, square feet…" />
      </div>
      <fieldset className="grid gap-4 rounded-lg border border-line p-3">
        <legend className="px-1 text-sm font-semibold">What do you want in return?</legend>
        <div className="flex flex-wrap gap-4">
          {Object.entries(EXCHANGE_LABELS).map(([code, label]) => (
            <label key={code} className="flex items-center gap-2 text-sm">
              <input type="radio" name="exchangeType" value={code} className="h-5 w-5" checked={exchange === code} onChange={() => setExchange(code)} />
              <span>{label}</span>
            </label>
          ))}
        </div>
        <FieldError state={state} name="exchangeType" />
        {exchange !== "FREE" && (
          <label className="field">
            <span>{exchange === "TRADE" ? "Looking for in return" : "What you'd welcome (optional)"}</span>
            <textarea className="input min-h-20" name="lookingFor" maxLength={1000} required={exchange === "TRADE"} defaultValue={v("lookingFor")} aria-invalid={Boolean(state.fieldErrors?.lookingFor)} />
            <FieldError state={state} name="lookingFor" />
          </label>
        )}
      </fieldset>
      <fieldset className="grid gap-4 rounded-lg border border-line p-3">
        <legend className="px-1 text-sm font-semibold">Pickup</legend>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="City" name="city" state={state} required maxLength={80} defaultValue={v("city")} autoComplete="address-level2" />
          <Field label="State" name="state" state={state} required maxLength={2} pattern="[A-Za-z]{2}" defaultValue={v("state")} autoComplete="address-level1" />
          <Field label="ZIP code" name="postalCode" state={state} required inputMode="numeric" pattern="[0-9]{5}" maxLength={5} defaultValue={v("postalCode")} autoComplete="postal-code" />
        </div>
        <label className="field">
          <span>Pickup or delivery rules (optional)</span>
          <small className="text-muted">Shown only to signed-in nonprofits. Don&apos;t put a street address here; share it in messages once you accept.</small>
          <textarea className="input min-h-20" name="pickupNotes" maxLength={1000} defaultValue={v("pickupNotes")} />
          <FieldError state={state} name="pickupNotes" />
        </label>
      </fieldset>
      <SubmitButton>{submit}</SubmitButton>
    </form>
  );
}

/** Request a listing: a claim for free items, a trade otherwise. */
export function ProposalForm({
  action, orgs, exchangeType, maxQuantity,
}: {
  action: ListingAction;
  orgs: { id: string; name: string }[];
  exchangeType: string;
  maxQuantity: number;
}) {
  const [state, formAction] = useActionState(action, {});
  const fixedKind = exchangeType === "FREE" ? "CLAIM" : exchangeType === "TRADE" ? "TRADE" : null;
  const [kind, setKind] = useState(state.values?.kind ?? fixedKind ?? "TRADE");
  const v = (name: string, d = "") => state.values?.[name] ?? d;
  if (state.ok) return <FormMessage state={state} />;
  return (
    <form action={formAction} className="grid gap-4" key={JSON.stringify(state.values ?? {})}>
      <FormMessage state={state} />
      {orgs.length > 1 ? (
        <label className="field">
          <span>Request for</span>
          <select className="input" name="proposerOrgId" required defaultValue={v("proposerOrgId", orgs[0].id)}>
            {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          <FieldError state={state} name="proposerOrgId" />
        </label>
      ) : (
        <input type="hidden" name="proposerOrgId" value={orgs[0].id} />
      )}
      {fixedKind ? (
        <input type="hidden" name="kind" value={fixedKind} />
      ) : (
        <fieldset className="grid gap-2">
          <legend className="text-sm font-semibold">How would you like it?</legend>
          {(["CLAIM", "TRADE"] as const).map((k) => (
            <label key={k} className="flex items-center gap-2 text-sm">
              <input type="radio" name="kind" value={k} className="h-5 w-5" checked={kind === k} onChange={() => setKind(k)} />
              <span>{k === "CLAIM" ? "Ask for it" : "Offer something in return"}</span>
            </label>
          ))}
        </fieldset>
      )}
      <Field label="How many?" name="quantityRequested" state={state} type="number" min="1" max={maxQuantity} step="1" required defaultValue={v("quantityRequested", "1")} />
      <label className="field">
        <span>Message</span>
        <textarea className="input min-h-20" name="message" required maxLength={2000} defaultValue={v("message")} aria-invalid={Boolean(state.fieldErrors?.message)} />
        <FieldError state={state} name="message" />
      </label>
      {(fixedKind ?? kind) === "TRADE" && (
        <label className="field">
          <span>What you can offer in return</span>
          <textarea className="input min-h-20" name="offeredInReturn" required maxLength={1000} defaultValue={v("offeredInReturn")} aria-invalid={Boolean(state.fieldErrors?.offeredInReturn)} />
          <FieldError state={state} name="offeredInReturn" />
        </label>
      )}
      <div><SubmitButton>{(fixedKind ?? kind) === "TRADE" ? "Send trade proposal" : "Send claim"}</SubmitButton></div>
    </form>
  );
}

function Mini({ action, submit, tone = "btn-secondary", children }: { action: Action; submit: string; tone?: string; children?: React.ReactNode }) {
  const [state, formAction] = useActionState(action, {});
  return (
    <form action={formAction} className="grid gap-3">
      <FormMessage state={state} />
      {children}
      <div><SubmitButton className={`btn ${tone}`}>{submit}</SubmitButton></div>
    </form>
  );
}

/** A decision on one request. `decision` is withdraw | decline | accept | complete | cancel. */
export function ProposalDecisionForm({
  action, proposalId, orgId, decision,
}: {
  action: Action; proposalId: string; orgId?: string; decision: "withdraw" | "decline" | "accept" | "complete" | "cancel";
}) {
  const labels = {
    withdraw: { submit: "Withdraw request", tone: "btn-secondary" },
    decline: { submit: "Decline", tone: "btn-secondary" },
    accept: { submit: "Accept and open a message thread", tone: "btn-primary" },
    complete: { submit: "Mark trade completed", tone: "btn-primary" },
    cancel: { submit: "Cancel trade", tone: "btn-danger" },
  }[decision];
  return (
    <Mini action={action} submit={labels.submit} tone={labels.tone}>
      <input type="hidden" name="proposalId" value={proposalId} />
      <input type="hidden" name="decision" value={decision} />
      {orgId && <input type="hidden" name="orgId" value={orgId} />}
      {decision === "decline" && (
        <label className="field">
          <span>Note to them (optional)</span>
          <textarea className="input min-h-20" name="note" maxLength={2000} />
        </label>
      )}
      {decision === "cancel" && (
        <label className="field">
          <span>Why are you canceling?</span>
          <textarea className="input min-h-20" name="note" required minLength={2} maxLength={2000} />
        </label>
      )}
    </Mini>
  );
}

/** Pause, resume or close a listing. */
export function ListingStatusForm({ action, orgId, to }: { action: Action; orgId: string; to: "AVAILABLE" | "PAUSED" | "CLOSED" }) {
  const labels = {
    AVAILABLE: { submit: "Make available again", tone: "btn-primary" },
    PAUSED: { submit: "Pause listing", tone: "btn-secondary" },
    CLOSED: { submit: "Close listing", tone: "btn-danger" },
  }[to];
  return (
    <Mini action={action} submit={labels.submit} tone={labels.tone}>
      <input type="hidden" name="to" value={to} />
      <input type="hidden" name="orgId" value={orgId} />
      {to === "CLOSED" && <p className="text-sm text-muted">Closing turns down any requests still waiting. You can&apos;t reopen a closed listing.</p>}
    </Mini>
  );
}

export function ListingPhotoUploadForm({ action, remaining }: { action: Action; remaining: number }) {
  const [state, formAction] = useActionState(action, {});
  if (remaining <= 0) return <p className="text-sm text-muted">This listing has the most photos allowed. Remove one to add another.</p>;
  return (
    <form action={formAction} className="grid gap-3" key={state.ok ? state.message : "photo"}>
      <FormMessage state={state} />
      <label className="field">
        <span>Photo</span>
        <small className="text-muted">JPEG, PNG or WebP, up to 5 MB. {remaining} more allowed.</small>
        <input className="input" type="file" name="photo" accept="image/jpeg,image/png,image/webp" required />
        <FieldError state={state} name="photo" />
      </label>
      <Field label="Describe the photo" name="altText" state={state} required minLength={3} maxLength={300} hint="For people using screen readers. For example: stack of grey folding chairs." />
      <div><SubmitButton className="btn btn-secondary">Upload photo</SubmitButton></div>
    </form>
  );
}

export function RemovePhotoForm({ action, photoId }: { action: Action; photoId: string }) {
  return (
    <Mini action={action} submit="Remove photo" tone="btn-secondary">
      <input type="hidden" name="photoId" value={photoId} />
    </Mini>
  );
}
