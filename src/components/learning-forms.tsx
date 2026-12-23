"use client";

import { useState } from "react";
import {
  LEARNING_CATEGORIES, LEARNING_CATEGORY_LABELS, type LearningCategory, type LearningKind, type LearningStatus,
} from "@/lib/learning";
import { ActionForm, type KeptAction } from "./action-form";
import { Field, FieldError } from "./forms";

type Item = { id: string; revision: number; kind: LearningKind; title: string; description: string; category: LearningCategory; url: string; body: string | null };

/** A new item, or an existing one when `item` is given (its type cannot change). */
export function LearningForm({ action, submit, orgs = [], item }: {
  action: KeptAction; submit: string; orgs?: { id: string; name: string }[]; item?: Item;
}) {
  const [kind, setKind] = useState<LearningKind>(item?.kind ?? "VIDEO");
  return (
    <ActionForm action={action} submit={submit} tone="btn-primary">
      {(state, typed) => {
        const v = (name: "title" | "description" | "category" | "url" | "body") => (state.values ? typed(name) : item?.[name] ?? "");
        return (
          <>
            {item ? (
              <>
                <input type="hidden" name="resourceId" value={item.id} />
                <input type="hidden" name="revision" value={item.revision} />
              </>
            ) : (
              <label className="field"><span>Type</span>
                <select className="input" name="kind" value={kind} onChange={(e) => setKind(e.target.value as LearningKind)}>
                  <option value="VIDEO">Video (YouTube link)</option>
                  <option value="ARTICLE">Written article</option>
                </select></label>
            )}
            {orgs.length > 0 && (
              <label className="field"><span>Organization</span>
                <select className="input" name="orgId" defaultValue={typed("orgId") || (orgs.length === 1 ? orgs[0].id : "")}>
                  <option value="">Choose your organization</option>
                  {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
                <FieldError state={state} name="orgId" /></label>
            )}
            <Field label="Title" name="title" state={state} required minLength={5} maxLength={140} defaultValue={v("title")} />
            <label className="field"><span>Short description</span>
              <small className="text-muted">Shown in the list.</small>
              <textarea className="input min-h-20" name="description" required minLength={10} maxLength={600} defaultValue={v("description")} />
              <FieldError state={state} name="description" /></label>
            <label className="field"><span>Category</span>
              <select className="input" name="category" required defaultValue={v("category")}>
                <option value="" disabled>Choose one</option>
                {LEARNING_CATEGORIES.map((c) => <option key={c} value={c}>{LEARNING_CATEGORY_LABELS[c]}</option>)}
              </select>
              <FieldError state={state} name="category" /></label>
            {kind === "VIDEO" ? (
              <Field label="YouTube link" name="url" state={state} required type="url" maxLength={300} defaultValue={v("url")}
                hint="Copy the address of the video from your browser. Only YouTube is accepted." />
            ) : (
              <label className="field"><span>Article text</span>
                <small className="text-muted">Plain text. Leave a blank line between paragraphs. Web addresses are shown as written, not as links.</small>
                <textarea className="input min-h-56" name="body" required minLength={50} maxLength={20000} defaultValue={v("body")} />
                <FieldError state={state} name="body" /></label>
            )}
            <p className="rounded-md bg-neutral-bg p-3 text-sm">Do not include personal information about anyone.</p>
          </>
        );
      }}
    </ActionForm>
  );
}

const DECISIONS: Record<LearningStatus, [string, string][]> = {
  PENDING_REVIEW: [["publish", "Approve and publish"], ["reject", "Do not approve"]],
  PUBLISHED: [["review", "Still correct (record a review today)"], ["archive", "Archive (remove from public view)"]],
  ARCHIVED: [["publish", "Publish again"]],
  REJECTED: [],
};

export function ModerationForm({ action, item }: { action: KeptAction; item: { id: string; revision: number; status: LearningStatus } }) {
  const options = DECISIONS[item.status];
  if (options.length === 0) return <p className="text-sm text-muted">The submitter can change this item and send it back for review.</p>;
  return (
    <ActionForm action={action} submit="Record decision">
      {(state, v) => (
        <div className="grid gap-4 sm:grid-cols-2">
          <input type="hidden" name="resourceId" value={item.id} />
          <input type="hidden" name="revision" value={item.revision} />
          <label className="field"><span>Decision</span>
            <select className="input" name="decision" required defaultValue={v("decision")}>
              <option value="" disabled>Choose one</option>
              {options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <FieldError state={state} name="decision" /></label>
          <Field label={item.status === "PENDING_REVIEW" ? "Note to the submitter (required if not approving)" : "Note to the submitter (optional)"}
            name="note" state={state} maxLength={1000} defaultValue={v("note")} />
        </div>
      )}
    </ActionForm>
  );
}
