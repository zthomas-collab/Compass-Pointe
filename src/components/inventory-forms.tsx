"use client";

import {
  BARCODE_LABELS, IMPORT_FIELDS, IMPORT_FIELD_LABELS, ITEM_CATEGORIES, ITEM_CATEGORY_LABELS, MAX_UNITS, readCategory, type ImportField,
} from "@/lib/inventory";
import { ActionForm, type KeptAction } from "./action-form";
import { BarcodeField } from "./barcode-scan";
import { Field, FieldError, type KeptState } from "./forms";

type Choice = { id: string; name: string };
type ItemValues = { name: string; sku: string | null; category: string; unit: string; lowStockThreshold: number };

function CategorySelect({ state, value, hint }: { state: KeptState; value: string; hint?: string }) {
  return (
    <label className="field"><span>Category</span>
      {hint && <small className="text-muted">{hint}</small>}
      <select className="input" name="category" required defaultValue={value}>
        <option value="" disabled>Choose one</option>
        {ITEM_CATEGORIES.map((c) => <option key={c} value={c}>{ITEM_CATEGORY_LABELS[c]}</option>)}
      </select>
      <FieldError state={state} name="category" /></label>
  );
}

function SiteSelect({ state, sites, value, label = "Site" }: { state: KeptState; sites: Choice[]; value: string; label?: string }) {
  return (
    <label className="field"><span>{label}</span>
      <select className="input" name="siteId" required defaultValue={value || (sites.length === 1 ? sites[0].id : "")}>
        <option value="" disabled>Choose a site</option>
        {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
      <FieldError state={state} name="siteId" /></label>
  );
}

function EventSelect({ state, events, value }: { state: KeptState; events: Choice[]; value: string }) {
  return (
    <label className="field"><span>Received for</span>
      <select className="input" name="eventId" defaultValue={value}>
        <option value="">Day-to-day (no disaster)</option>
        {events.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
      </select>
      <FieldError state={state} name="eventId" /></label>
  );
}

const whole = { type: "number", step: 1, max: MAX_UNITS, inputMode: "numeric" } as const;

/** A new item, or an existing one when `item` is given. */
export function ItemForm({ action, item }: { action: KeptAction; item?: ItemValues }) {
  return (
    <ActionForm action={action} submit={item ? "Save item" : "Add item"} tone="btn-primary">
      {(state, typed) => {
        const v = (name: keyof ItemValues | "barcode") => (state.values ? typed(name) : String((item as Record<string, unknown> | undefined)?.[name] ?? ""));
        return (
          <>
            <Field label="Name" name="name" state={state} required maxLength={200} defaultValue={v("name")} />
            <div className="grid gap-4 sm:grid-cols-2">
              <CategorySelect state={state} value={v("category")} />
              <Field label="Unit" name="unit" state={state} required maxLength={40} defaultValue={v("unit")} hint="What you count one of: bottle, kit, case." />
              <Field label="SKU (optional)" name="sku" state={state} maxLength={64} defaultValue={v("sku")} />
              <Field label="Low stock alert at (optional)" name="lowStockThreshold" state={state} {...whole} min={0} defaultValue={v("lowStockThreshold")} hint="0 turns the alert off." />
              {!item && <BarcodeField label="Barcode for one unit (optional)" name="barcode" state={state} maxLength={128} defaultValue={v("barcode")} autoComplete="off" hint="Scan it or type it." />}
            </div>
          </>
        );
      }}
    </ActionForm>
  );
}

export function BarcodeForm({ action, unit }: { action: KeptAction; unit: string }) {
  return (
    <ActionForm action={action} submit="Add barcode">
      {(state, v) => (
        <div className="grid gap-4 sm:grid-cols-3">
          <BarcodeField label="Barcode" name="barcode" state={state} required maxLength={128} autoComplete="off" defaultValue={v("barcode")} />
          <label className="field"><span>Printed on</span>
            <select className="input" name="label" defaultValue={v("label") || "case"}>
              {BARCODE_LABELS.map((l) => <option key={l} value={l}>one {l}</option>)}
            </select></label>
          <Field label={`How many (${unit}) it holds`} name="units" state={state} required {...whole} min={1} defaultValue={v("units")} />
        </div>
      )}
    </ActionForm>
  );
}

export function ReceiveForm({ action, sites, events, unit }: { action: KeptAction; sites: Choice[]; events: Choice[]; unit: string }) {
  return (
    <ActionForm action={action} submit="Receive stock" tone="btn-primary">
      {(state, v) => (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={`Quantity (${unit})`} name="quantity" state={state} required {...whole} min={1} defaultValue={v("quantity")} />
            <SiteSelect state={state} sites={sites} value={v("siteId")} />
            <Field label="Expiration date (optional)" name="expirationDate" state={state} type="date" defaultValue={v("expirationDate")} />
            <Field label="Lot number (optional)" name="lotNumber" state={state} maxLength={80} defaultValue={v("lotNumber")} />
            <Field label="Donor or source (optional)" name="donorSource" state={state} maxLength={200} defaultValue={v("donorSource")} />
            <EventSelect state={state} events={events} value={v("eventId")} />
          </div>
        </>
      )}
    </ActionForm>
  );
}

export function CountForm({ action, onHand, unit }: { action: KeptAction; onHand: number; unit: string }) {
  return (
    <ActionForm action={action} submit="Save count">
      {(state, v) => (
        <>
          <input type="hidden" name="expected" value={onHand} />
          <Field label={`Counted on the shelf (${unit})`} name="counted" state={state} required {...whole} min={0} defaultValue={v("counted")} hint={`The record says ${onHand}. The difference is logged.`} />
          <Field label="Note (optional)" name="note" state={state} maxLength={480} defaultValue={v("note")} />
        </>
      )}
    </ActionForm>
  );
}

export function WriteOffForm({ action, onHand, unit }: { action: KeptAction; onHand: number; unit: string }) {
  return (
    <ActionForm action={action} submit="Write off" tone="btn-danger">
      {(state, v) => (
        <>
          <Field label={`Quantity (${unit})`} name="quantity" state={state} required {...whole} min={1} max={onHand} defaultValue={v("quantity")} />
          <Field label="What happened" name="reason" state={state} required minLength={3} maxLength={500} defaultValue={v("reason")} hint="For example damaged, expired or missing." />
        </>
      )}
    </ActionForm>
  );
}

export function MoveForm({ action, onHand, unit, sites }: { action: KeptAction; onHand: number; unit: string; sites: Choice[] }) {
  return (
    <ActionForm action={action} submit="Move stock">
      {(state, v) => (
        <>
          <Field label={`Quantity (${unit})`} name="quantity" state={state} required {...whole} min={1} max={onHand} defaultValue={v("quantity")} />
          <SiteSelect state={state} sites={sites} value={v("siteId")} label="To site" />
        </>
      )}
    </ActionForm>
  );
}

export function VoidForm({ action }: { action: KeptAction }) {
  return (
    <ActionForm action={action} submit="Void this checkout" tone="btn-danger">
      {(state, v) => <Field label="Reason" name="reason" state={state} required minLength={3} maxLength={480} defaultValue={v("reason")} hint="The stock goes back. Both records are kept." />}
    </ActionForm>
  );
}

export function DeclineForm({ action }: { action: KeptAction }) {
  return (
    <ActionForm action={action} submit="Decline this checkout" tone="btn-danger">
      {(state, v) => <Field label="Reason" name="reason" state={state} required minLength={3} maxLength={500} defaultValue={v("reason")} hint="It will not be recorded, and stock stays as it is." />}
    </ActionForm>
  );
}

export function UploadForm({ action, sites, events }: { action: KeptAction; sites: Choice[]; events: Choice[] }) {
  return (
    <ActionForm action={action} submit="Upload and check" tone="btn-primary">
      {(state, v) => (
        <>
          <Field label="File" name="file" type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" state={state} required hint="A .csv or .xlsx file, up to 1,000 rows and 2 MB." />
          <div className="grid gap-4 sm:grid-cols-2">
            <SiteSelect state={state} sites={sites} value={v("siteId")} label="Where the stock is" />
            <EventSelect state={state} events={events} value={v("eventId")} />
          </div>
        </>
      )}
    </ActionForm>
  );
}

export function ColumnsForm({ action, headers, columns }: { action: KeptAction; headers: string[]; columns: Partial<Record<ImportField, number>> }) {
  return (
    <ActionForm action={action} submit="Use these columns" key={JSON.stringify(columns)}>
      {() => (
        <div className="grid gap-4 sm:grid-cols-2">
          {IMPORT_FIELDS.map((f) => (
            <label key={f} className="field"><span>{IMPORT_FIELD_LABELS[f]}</span>
              <select className="input" name={f} defaultValue={columns[f] ?? ""}>
                <option value="">Not in this file</option>
                {headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
              </select></label>
          ))}
        </div>
      )}
    </ActionForm>
  );
}

/** One row that needs a person: fix it, say which item it is, or skip it. */
export function ImportRowForm({ action, row, data, item, choice }: {
  action: KeptAction; row: number; data: Record<ImportField, string>; item: { id: string; name: string; unit: string } | null; choice: string;
}) {
  return (
    <ActionForm action={action} submit="Save row">
      {(state, typed) => {
        const v = (name: ImportField) => (state.values ? typed(name) : data[name]);
        const category = readCategory(v("category"));
        return (
          <>
            <input type="hidden" name="row" value={row} />
            <label className="field"><span>What to do</span>
              <select className="input" name="choice" required defaultValue={state.values ? typed("choice") : choice}>
                <option value="" disabled>Choose one</option>
                {item && <option value={item.id}>Add to {item.name} (counted in {item.unit})</option>}
                <option value="NEW_ITEM">Create a new item</option>
                <option value="SKIP">Skip this row</option>
              </select></label>
            <div className="grid gap-4 sm:grid-cols-3">
              {IMPORT_FIELDS.map((f) => f === "category"
                ? <CategorySelect key={f} state={state} value={category ?? ""} hint={category ? undefined : `The file says "${v("category")}".`} />
                : <Field key={f} label={IMPORT_FIELD_LABELS[f]} name={f} state={state} maxLength={500} defaultValue={v(f)} />)}
            </div>
          </>
        );
      }}
    </ActionForm>
  );
}
