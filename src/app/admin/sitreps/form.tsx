"use client";

import { ActionForm } from "@/components/action-form";
import { Field } from "@/components/forms";
import { EventOptions } from "../metrics/event-options";
import { createSitrepAction } from "./actions";

/** `id` makes a double click or a retry produce one report. */
export function SitrepForm({ id, events }: { id: string; events: { id: string; name: string }[] }) {
  return (
    <ActionForm action={createSitrepAction} submit="Create report" tone="btn-primary">
      {(state, v) => (
        <>
          <input type="hidden" name="id" value={id} />
          <label className="field"><span>Activity to report</span><EventOptions events={events} name="event" value={v("event") || "all"} /></label>
          <Field label="Your title" name="signerTitle" state={state} required maxLength={120} hint="Printed next to your name." defaultValue={v("signerTitle")} />
        </>
      )}
    </ActionForm>
  );
}
