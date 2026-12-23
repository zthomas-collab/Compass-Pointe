"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { keptValues } from "@/app/auth/actions";
import type { KeptState } from "@/components/forms";
import { actionErrorState } from "@/server/action-state";
import { getDriver, type Driver } from "@/server/db";
import { decideHeld, markShortfallChecked, voidDistribution } from "@/server/modules/distributions";
import {
  addBarcode, countLot, createItem, receiveStock, removeBarcode, setItemArchived, transferLot, updateItem, writeOffLot,
} from "@/server/modules/inventory";
import { commitImport, discardImport, editImportRow, mapImport, MAX_IMPORT_BYTES, skipFlagged, stageFile } from "@/server/modules/inventory-imports";
import { requireUser } from "@/server/session";

const fields = (form: FormData) => Object.fromEntries(form.entries());

/** Runs one change as the signed-in user. The page is refreshed either way: a refused change often means it was out of date. */
async function run(form: FormData, path: string, fn: (db: Driver, userId: string) => Promise<KeptState | string>): Promise<KeptState> {
  const user = await requireUser();
  let state: KeptState;
  try {
    const r = await fn(await getDriver(), user.id);
    state = typeof r === "string" ? { ok: true, message: r } : r;
  } catch (err) {
    state = { ...actionErrorState(err, "inventory"), values: await keptValues(form) };
  }
  revalidatePath(path);
  return state;
}
const itemPath = (orgId: string, itemId: string) => `/dashboard/orgs/${orgId}/inventory/${itemId}`;
const importPath = (orgId: string, importId: string) => `/dashboard/orgs/${orgId}/inventory/import/${importId}`;

export async function createItemAction(orgId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  let id = "";
  const state = await run(form, `/dashboard/orgs/${orgId}/inventory`, async (db, userId) => {
    id = await createItem(db, userId, orgId, fields(form));
    return "Item added.";
  });
  if (!id) return state;
  redirect(`${itemPath(orgId, id)}?created=1`);
}

export async function updateItemAction(orgId: string, itemId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, itemPath(orgId, itemId), async (db, userId) => {
    await updateItem(db, userId, orgId, itemId, fields(form));
    return "Item saved.";
  });
}

export async function archiveItemAction(orgId: string, itemId: string, archived: boolean, _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, itemPath(orgId, itemId), async (db, userId) => {
    await setItemArchived(db, userId, orgId, itemId, archived);
    return archived ? "Item archived. Its history is kept." : "Item restored.";
  });
}

export async function addBarcodeAction(orgId: string, itemId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, itemPath(orgId, itemId), async (db, userId) => {
    await addBarcode(db, userId, orgId, itemId, fields(form));
    return "Barcode added.";
  });
}

export async function removeBarcodeAction(orgId: string, itemId: string, barcode: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, itemPath(orgId, itemId), async (db, userId) => {
    await removeBarcode(db, userId, orgId, itemId, barcode);
    return "Barcode removed.";
  });
}

export async function receiveStockAction(orgId: string, itemId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, itemPath(orgId, itemId), async (db, userId) => {
    await receiveStock(db, userId, orgId, itemId, fields(form));
    return "Stock received.";
  });
}

export async function lotAction(orgId: string, itemId: string, lotId: string, kind: "count" | "writeOff" | "move", _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, itemPath(orgId, itemId), async (db, userId) => {
    if (kind === "count") await countLot(db, userId, orgId, lotId, fields(form));
    else if (kind === "writeOff") await writeOffLot(db, userId, orgId, lotId, fields(form));
    else if (kind === "move") await transferLot(db, userId, orgId, lotId, fields(form));
    else return { error: "Unknown command." };
    return { count: "Count saved.", writeOff: "Written off.", move: "Stock moved." }[kind];
  });
}

export async function voidDistributionAction(orgId: string, distributionId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, `/dashboard/orgs/${orgId}/distributions`, async (db, userId) => {
    await voidDistribution(db, userId, orgId, distributionId, form.get("reason"));
    return "Voided. The stock is back.";
  });
}

export async function decideHeldAction(orgId: string, holdId: string, decision: "accept" | "decline", _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, `/dashboard/orgs/${orgId}/inventory`, async (db, userId) => {
    if (decision !== "accept" && decision !== "decline") return { error: "Unknown command." };
    await decideHeld(db, userId, orgId, holdId, decision, form.get("reason"));
    return decision === "accept" ? "Recorded." : "Declined.";
  });
}

export async function shortfallCheckedAction(orgId: string, distributionId: string, itemId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, `/dashboard/orgs/${orgId}/inventory`, async (db, userId) => {
    await markShortfallChecked(db, userId, orgId, distributionId, itemId);
    return "Checked.";
  });
}

export async function uploadImportAction(orgId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  let id = "";
  const state = await run(form, `/dashboard/orgs/${orgId}/inventory/import`, async (db, userId) => {
    const file = form.get("file");
    if (!(file instanceof File) || !file.size) return { error: "Choose a CSV or Excel file.", fieldErrors: { file: ["Choose a file"] }, values: await keptValues(form) };
    if (file.size > MAX_IMPORT_BYTES) return { error: "Files must be 2 MB or smaller.", fieldErrors: { file: ["Too large"] }, values: await keptValues(form) };
    id = await stageFile(db, userId, orgId, { siteId: form.get("siteId"), eventId: form.get("eventId"), bytes: Buffer.from(await file.arrayBuffer()) });
    return "Uploaded.";
  });
  if (!id) return state;
  redirect(importPath(orgId, id));
}

export async function mapImportAction(orgId: string, importId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, importPath(orgId, importId), async (db, userId) => {
    await mapImport(db, userId, orgId, importId, fields(form));
    return "Columns matched. Every row was checked again.";
  });
}

export async function editImportRowAction(orgId: string, importId: string, _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, importPath(orgId, importId), async (db, userId) => {
    const left = await editImportRow(db, userId, orgId, importId, fields(form));
    return left.length ? { error: "Saved, but this row still needs fixing." } : "Row saved.";
  });
}

export async function importCommandAction(orgId: string, importId: string, cmd: "commit" | "skipFlagged" | "discard", _prev: KeptState, form: FormData): Promise<KeptState> {
  return run(form, importPath(orgId, importId), async (db, userId) => {
    if (cmd === "commit") {
      const r = await commitImport(db, userId, orgId, importId);
      return r.needReview ? { error: `Nothing was added yet: ${r.needReview} row(s) need your attention.` } : `Added ${r.added} row(s) to stock.`;
    }
    if (cmd === "skipFlagged") { await skipFlagged(db, userId, orgId, importId); return "Skipped."; }
    if (cmd === "discard") { await discardImport(db, userId, orgId, importId); return "Import discarded. Your stock is unchanged."; }
    return { error: "Unknown command." };
  });
}
