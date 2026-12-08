"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { actionErrorState } from "@/server/action-state";
import { getDriver } from "@/server/db";
import { MAX_UPLOAD_BYTES } from "@/server/modules/images";
import {
  acceptProposal, cancelTrade, completeTrade, createListing, declineProposal, removeListingPhoto, setListingStatus,
  submitProposal, updateListing, uploadListingPhoto, withdrawProposal,
} from "@/server/modules/trading-post";
import { requireUser } from "@/server/session";
import { getObjectStore } from "@/server/storage";
import type { FormState } from "@/app/auth/actions";

/** Form state that also hands back what was typed, so a long form keeps its values after a validation error. */
export type ListingFormState = FormState & { values?: Record<string, string> };

const toState = (err: unknown): FormState => actionErrorState(err, "trading-post");
const text = (form: FormData, name: string) => String(form.get(name) ?? "");
const values = (form: FormData) =>
  Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === "string")) as Record<string, string>;

function refresh(listingId: string, orgId?: string) {
  revalidatePath(`/trading-post/${listingId}`);
  revalidatePath("/trading-post");
  if (orgId) revalidatePath(`/dashboard/orgs/${orgId}/trading-post`);
}

export async function createListingAction(orgId: string, _prev: ListingFormState, form: FormData): Promise<ListingFormState> {
  const user = await requireUser();
  let id: string;
  try {
    id = await createListing(await getDriver(), user.id, orgId, values(form));
  } catch (err) {
    return { ...toState(err), values: values(form) };
  }
  revalidatePath(`/dashboard/orgs/${orgId}/trading-post`);
  redirect(`/trading-post/${id}?created=1`);
}

export async function updateListingAction(listingId: string, _prev: ListingFormState, form: FormData): Promise<ListingFormState> {
  const user = await requireUser();
  try {
    await updateListing(await getDriver(), user.id, listingId, values(form));
  } catch (err) {
    return { ...toState(err), values: values(form) };
  }
  refresh(listingId, text(form, "orgId") || undefined);
  redirect(`/trading-post/${listingId}?saved=1`);
}

export async function listingStatusAction(listingId: string, _prev: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser();
  try {
    await setListingStatus(await getDriver(), user.id, listingId, { to: text(form, "to"), note: text(form, "note") || null });
  } catch (err) {
    return toState(err);
  }
  refresh(listingId, text(form, "orgId") || undefined);
  const to = text(form, "to");
  return { ok: true, message: to === "PAUSED" ? "Listing paused. Other nonprofits can't see it until you resume it." : to === "CLOSED" ? "Listing closed." : "Listing is available again." };
}

export async function submitProposalAction(listingId: string, _prev: ListingFormState, form: FormData): Promise<ListingFormState> {
  const user = await requireUser();
  try {
    await submitProposal(await getDriver(), user.id, listingId, values(form));
  } catch (err) {
    return { ...toState(err), values: values(form) };
  }
  refresh(listingId, text(form, "proposerOrgId"));
  return { ok: true, message: "Request sent. The listing's organization is emailed, and you'll get a message thread if they accept." };
}

/** One action for the decisions on a request: withdraw, decline, accept, complete, cancel. */
export async function proposalDecisionAction(listingId: string, _prev: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser();
  const db = await getDriver();
  const proposalId = text(form, "proposalId");
  const decision = text(form, "decision");
  let conversationId: string | null = null;
  try {
    switch (decision) {
      case "withdraw": await withdrawProposal(db, user.id, proposalId); break;
      case "decline": await declineProposal(db, user.id, proposalId, text(form, "note") || null); break;
      case "accept": conversationId = (await acceptProposal(db, user.id, proposalId)).conversationId; break;
      case "complete": await completeTrade(db, user.id, proposalId); break;
      case "cancel": await cancelTrade(db, user.id, proposalId, text(form, "note")); break;
      default: return { error: "Choose an action." };
    }
  } catch (err) {
    return toState(err);
  }
  refresh(listingId, text(form, "orgId") || undefined);
  if (conversationId) redirect(`/messages/${conversationId}`);
  const done: Record<string, string> = {
    withdraw: "Request withdrawn.",
    decline: "Request declined. The other organization is emailed.",
    complete: "Trade marked completed.",
    cancel: "Trade canceled. The listing is available again.",
  };
  return { ok: true, message: done[decision] };
}

export async function uploadListingPhotoAction(listingId: string, _prev: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser();
  const file = form.get("photo");
  if (!(file instanceof File) || file.size === 0) return { error: "Choose a photo to upload.", fieldErrors: { photo: ["Choose a photo"] } };
  if (file.size > MAX_UPLOAD_BYTES) return { error: "That photo is larger than 5 MB.", fieldErrors: { photo: ["At most 5 MB"] } };
  try {
    await uploadListingPhoto(await getDriver(), getObjectStore(), user.id, listingId, {
      bytes: Buffer.from(await file.arrayBuffer()), altText: text(form, "altText"),
    });
  } catch (err) {
    return toState(err);
  }
  refresh(listingId);
  revalidatePath(`/trading-post/${listingId}/edit`);
  return { ok: true, message: "Photo added. Location data and other details in the file were removed." };
}

export async function removeListingPhotoAction(listingId: string, _prev: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser();
  try {
    await removeListingPhoto(await getDriver(), getObjectStore(), user.id, text(form, "photoId"));
  } catch (err) {
    return toState(err);
  }
  refresh(listingId);
  revalidatePath(`/trading-post/${listingId}/edit`);
  return { ok: true, message: "Photo removed." };
}
