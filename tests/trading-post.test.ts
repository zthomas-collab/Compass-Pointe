import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Driver, Tx } from "@/server/db";
import { runIn } from "@/server/db/context";
import { listMessages, unreadSummary } from "@/server/modules/messaging";
import {
  acceptProposal, browseListings, cancelTrade, completeTrade, createListing, declineProposal, getListing, listOrgListings,
  findListingPhoto, listOrgProposals, MAX_LISTING_PHOTOS, removeListingPhoto, setListingStatus, submitProposal, updateListing,
  uploadListingPhoto, withdrawProposal,
} from "@/server/modules/trading-post";
import { LocalObjectStore } from "@/server/storage";
import { freshDb } from "./helpers/db";
import { grantRole, makeOrg, makeUser } from "./helpers/fixtures";

/** Trading Post (migration 0022). */

let db: Driver;
let npA: string, npB: string, npC: string, vendor: string, pendingNp: string;
let aEd: string, aView: string, bEd: string, cEd: string, vEd: string, pEd: string, admin: string;
const sys = <T>(fn: (tx: Tx) => Promise<T>) => runIn(db, { kind: "system" }, fn);
const code = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e as { code?: string }).code ?? "ERR");
const listing = (over: Record<string, unknown> = {}) => ({
  title: "Folding tables", description: "Twelve six-foot folding tables, lightly used.", category: "EVENT_SUPPLIES",
  condition: "GOOD", quantity: 12, quantityUnit: "tables", exchangeType: "OPEN_TO_OFFERS", lookingFor: "",
  city: "Asheville", state: "nc", postalCode: "28801", pickupNotes: "Weekday mornings, loading dock.", ...over,
});
const claim = (orgId: string, over: Record<string, unknown> = {}) =>
  ({ proposerOrgId: orgId, kind: "CLAIM", message: "We can pick up Friday.", quantityRequested: 4, ...over });

beforeAll(async () => {
  db = await freshDb();
  [aEd, aView, bEd, cEd, vEd, pEd, admin] = await Promise.all(
    ["a-ed", "a-view", "b-ed", "c-ed", "v-ed", "p-ed", "admin"].map((n) => makeUser(db, `${n}@example.test`)));
  await grantRole(db, admin, "PLATFORM_ADMIN");
  npA = await makeOrg(db, { name: "Pantry A", members: [{ userId: aEd, role: "EDITOR" }, { userId: aView, role: "VIEWER" }] });
  npB = await makeOrg(db, { name: "Shelter B", members: [{ userId: bEd, role: "ORG_ADMIN" }] });
  npC = await makeOrg(db, { name: "Food Bank C", members: [{ userId: cEd, role: "EDITOR" }] });
  vendor = await makeOrg(db, { name: "Vendor", orgType: "VENDOR", members: [{ userId: vEd, role: "EDITOR" }] });
  pendingNp = await makeOrg(db, { name: "Pending NP", status: "PENDING_VERIFICATION", members: [{ userId: pEd, role: "ORG_ADMIN" }] });
});
afterAll(async () => db?.close());

describe("listings", () => {
  it("only editors of active nonprofits post", async () => {
    const id = await createListing(db, aEd, npA, listing());
    const d = await getListing(db, aEd, id);
    expect(d).toMatchObject({ status: "AVAILABLE", state: "NC", mine: true, canEdit: true, quantity: 12 });
    expect(await code(createListing(db, aView, npA, listing()))).toBe("FORBIDDEN");
    expect(await code(createListing(db, vEd, vendor, listing()))).toBe("FORBIDDEN");
    expect(await code(createListing(db, pEd, pendingNp, listing()))).toBe("FORBIDDEN");
    expect(await code(createListing(db, bEd, npA, listing()))).toBe("NOT_FOUND");
    // The database refuses too, even for trusted code that skips the check.
    expect(await code(sys(async (tx) => {
      await tx.query(`SELECT set_config('ics.actor_id', $1, true)`, [vEd]);
      await tx.query(`INSERT INTO trade_listings (org_id, title, description, category, item_condition, quantity, exchange_type, city, state, postal_code, created_by, updated_by)
                      VALUES ($1, 'Chairs', 'Twenty chairs to give', 'OTHER', 'GOOD', 20, 'FREE', 'Asheville', 'NC', '28801', $2, $2)`, [vendor, vEd]);
    }))).toBe("42501");
  });

  it("validates trade listings and clears 'looking for' on free ones", async () => {
    expect(await code(createListing(db, aEd, npA, listing({ exchangeType: "TRADE", lookingFor: "" })))).toBe("VALIDATION");
    const id = await createListing(db, aEd, npA, listing({ exchangeType: "FREE", lookingFor: "ignored" }));
    expect((await getListing(db, aEd, id)).lookingFor).toBeNull();
  });

  it("other nonprofits browse; vendors, pending orgs and the public cannot", async () => {
    const id = await createListing(db, aEd, npA, listing({ title: "Desk chairs", category: "OFFICE_EQUIPMENT" }));
    const seen = await browseListings(db, bEd, { category: "OFFICE_EQUIPMENT" });
    expect(seen.rows.map((r) => r.id)).toContain(id);
    expect(seen.rows.find((r) => r.id === id)?.mine).toBe(false);
    expect((await browseListings(db, bEd, { q: "desk" })).rows.map((r) => r.id)).toContain(id);
    expect(await code(browseListings(db, vEd))).toBe("FORBIDDEN");
    expect(await code(browseListings(db, pEd))).toBe("FORBIDDEN");
    expect(await code(getListing(db, vEd, id))).toBe("NOT_FOUND");
    // No anonymous read model: the public role has no access to the table at all.
    expect(await code(runIn(db, { kind: "anon" }, (tx) => tx.query(`SELECT 1 FROM trade_listings`)))).toBe("42501");
  });

  it("pause hides from browse, resume shows again; edits only while available or paused", async () => {
    const id = await createListing(db, aEd, npA, listing({ title: "Paused thing" }));
    await setListingStatus(db, aEd, id, { to: "PAUSED" });
    expect((await browseListings(db, bEd, { q: "Paused thing" })).rows).toEqual([]);
    expect(await code(getListing(db, bEd, id))).toBe("NOT_FOUND");
    await updateListing(db, aEd, id, listing({ title: "Paused thing v2" }));
    await setListingStatus(db, aEd, id, { to: "AVAILABLE" });
    expect((await browseListings(db, bEd, { q: "Paused thing v2" })).rows.map((r) => r.id)).toEqual([id]);
    expect(await code(setListingStatus(db, bEd, id, { to: "PAUSED" }))).toBe("NOT_FOUND");
    expect(await code(setListingStatus(db, aView, id, { to: "PAUSED" }))).toBe("NOT_FOUND");
    await setListingStatus(db, aEd, id, { to: "CLOSED" });
    expect(await code(updateListing(db, aEd, id, listing()))).toBe("CONFLICT");
    expect(await code(setListingStatus(db, aEd, id, { to: "AVAILABLE" }))).toBe("VALIDATION"); // illegal in the database (CLOSED is final)
    const history = await sys((tx) => tx.query<{ event_type: string; to_status: string | null; actor_user_id: string }>(
      `SELECT event_type, to_status, actor_user_id FROM trade_events WHERE listing_id = $1 ORDER BY created_at`, [id]));
    expect(history.map((h) => `${h.event_type}:${h.to_status ?? ""}`)).toEqual([
      "LISTING_CREATED:AVAILABLE", "LISTING_STATUS:PAUSED", "LISTING_UPDATED:", "LISTING_STATUS:AVAILABLE", "LISTING_STATUS:CLOSED"]);
    expect(new Set(history.map((h) => h.actor_user_id))).toEqual(new Set([aEd]));
  });
});

describe("trade workflow", () => {
  it("claim -> accept opens a conversation -> complete", async () => {
    const id = await createListing(db, aEd, npA, listing({ title: "Water pallets", category: "FOOD_GOODS" }));
    const pB = await submitProposal(db, bEd, id, claim(npB));
    const pC = await submitProposal(db, cEd, id, claim(npC, { quantityRequested: 2 }));

    // Each side sees only what it should.
    expect((await getListing(db, aEd, id)).proposals.map((p) => p.id).sort()).toEqual([pB, pC].sort());
    expect((await getListing(db, bEd, id)).proposals.map((p) => p.id)).toEqual([pB]);
    expect((await listOrgProposals(db, bEd, npB)).map((p) => p.id)).toContain(pB);

    expect(await code(acceptProposal(db, bEd, pB))).toBe("NOT_FOUND"); // proposer can't accept its own
    const { conversationId } = await acceptProposal(db, aEd, pB);
    const l = await getListing(db, aEd, id);
    expect(l.status).toBe("PENDING_TRADE");
    expect(l.proposals.find((p) => p.id === pB)).toMatchObject({ status: "ACCEPTED", conversationId });

    // The thread exists for both organizations, starts with a system message, and is unread for the proposer.
    const thread = await listMessages(db, bEd, conversationId);
    expect(thread.conversation.kind).toBe("TRADE");
    expect(thread.messages[0]).toMatchObject({ kind: "SYSTEM" });
    expect((await unreadSummary(db, bEd)).byConversation[conversationId]).toBe(1);
    expect(await code(listMessages(db, cEd, conversationId))).toBe("NOT_FOUND");

    // A second acceptance is refused while one trade is pending.
    expect(await code(acceptProposal(db, aEd, pC))).toBe("CONFLICT");
    // The other organization still sees the listing (it proposed on it), now pending.
    expect((await getListing(db, cEd, id)).status).toBe("PENDING_TRADE");
    // No new requests while pending; no pausing or closing either.
    expect(await code(setListingStatus(db, aEd, id, { to: "CLOSED" }))).toBe("CONFLICT");

    expect(await code(completeTrade(db, bEd, pB))).toBe("NOT_FOUND"); // only the owner confirms the handover
    await completeTrade(db, aEd, pB);
    const done = await getListing(db, aEd, id);
    expect(done.status).toBe("COMPLETED");
    expect(done.proposals.find((p) => p.id === pC)?.status).toBe("CANCELED");
    expect((await browseListings(db, cEd, { q: "Water pallets", includePending: true })).rows).toEqual([]);

    const emails = await sys((tx) => tx.query<{ kind: string }>(
      `SELECT kind FROM notification_jobs WHERE kind LIKE 'TRADE_%' ORDER BY created_at`));
    expect(emails.map((e) => e.kind)).toEqual(expect.arrayContaining(["TRADE_PROPOSAL_RECEIVED", "TRADE_PROPOSAL_ACCEPTED"]));
  });

  it("cancel by either side reopens the listing; a reason is required", async () => {
    const id = await createListing(db, aEd, npA, listing({ title: "Generator" }));
    const p = await submitProposal(db, bEd, id, claim(npB, { quantityRequested: 1 }));
    const { conversationId } = await acceptProposal(db, aEd, p);
    expect(await code(cancelTrade(db, bEd, p, ""))).toBe("VALIDATION");
    expect(await code(cancelTrade(db, cEd, p, "not mine"))).toBe("NOT_FOUND");
    await cancelTrade(db, bEd, p, "Our truck broke down");
    expect((await getListing(db, aEd, id)).status).toBe("AVAILABLE");
    const thread = await listMessages(db, aEd, conversationId);
    expect(thread.messages.at(-1)?.body).toContain("Our truck broke down");
    // The same organization can ask again later.
    await submitProposal(db, bEd, id, claim(npB, { quantityRequested: 1 }));
  });

  it("enforces one open request per organization, rules by listing type, and quantity", async () => {
    const id = await createListing(db, aEd, npA, listing({ title: "Trade only", exchangeType: "TRADE", lookingFor: "Box fans", quantity: 3 }));
    expect(await code(submitProposal(db, bEd, id, claim(npB, { quantityRequested: 1 })))).toBe("VALIDATION"); // must offer a trade
    const p = await submitProposal(db, bEd, id, { proposerOrgId: npB, kind: "TRADE", message: "Swap?", offeredInReturn: "Four box fans", quantityRequested: 2 });
    expect(await code(submitProposal(db, bEd, id, { proposerOrgId: npB, kind: "TRADE", message: "Again", offeredInReturn: "Fans", quantityRequested: 1 }))).toBe("CONFLICT");
    expect(await code(submitProposal(db, cEd, id, { proposerOrgId: npC, kind: "TRADE", message: "x", offeredInReturn: "y", quantityRequested: 9 }))).toBe("VALIDATION");
    expect(await code(submitProposal(db, aEd, id, { proposerOrgId: npA, kind: "TRADE", message: "x", offeredInReturn: "y", quantityRequested: 1 }))).toBe("VALIDATION");
    expect(await code(submitProposal(db, vEd, id, { proposerOrgId: vendor, kind: "TRADE", message: "x", offeredInReturn: "y", quantityRequested: 1 }))).toBe("FORBIDDEN");

    // Lowering the quantity below an open request is refused until it's handled.
    expect(await code(updateListing(db, aEd, id, listing({ title: "Trade only", exchangeType: "TRADE", lookingFor: "Box fans", quantity: 1 })))).toBe("CONFLICT");

    expect(await code(withdrawProposal(db, aEd, p))).toBe("NOT_FOUND"); // owner can't withdraw someone's request
    await withdrawProposal(db, bEd, p);
    expect(await code(withdrawProposal(db, bEd, p))).toBe("CONFLICT");
  });

  it("decline, and closing a listing cancels what is pending", async () => {
    const id = await createListing(db, aEd, npA, listing({ title: "Close me" }));
    const pB = await submitProposal(db, bEd, id, claim(npB));
    const pC = await submitProposal(db, cEd, id, claim(npC));
    await declineProposal(db, aEd, pB, "Already promised");
    await setListingStatus(db, aEd, id, { to: "CLOSED" });
    const props = (await getListing(db, aEd, id)).proposals;
    expect(props.find((p) => p.id === pB)?.status).toBe("DECLINED");
    expect(props.find((p) => p.id === pC)?.status).toBe("CANCELED");
    // The declining reason stays with the owner: it is in the owner's history, never on the proposer's email.
    const mail = await sys((tx) => tx.query<{ body_text: string }>(`SELECT body_text FROM notification_jobs WHERE kind = 'TRADE_PROPOSAL_DECLINED'`));
    expect(mail.every((m) => !m.body_text.includes("Already promised"))).toBe(true);
  });

  it("at most one accepted request per listing, even if two acceptances race", async () => {
    const id = await createListing(db, aEd, npA, listing({ title: "Race" }));
    const pB = await submitProposal(db, bEd, id, claim(npB));
    const pC = await submitProposal(db, cEd, id, claim(npC));
    const results = await Promise.all([code(acceptProposal(db, aEd, pB)), code(acceptProposal(db, aEd, pC))]);
    expect(results.sort()).toEqual(["CONFLICT", "OK"]);
    const accepted = await sys((tx) => tx.query(`SELECT 1 FROM trade_proposals WHERE listing_id = $1 AND status = 'ACCEPTED'`, [id]));
    expect(accepted).toHaveLength(1);
  });

  it("the owning organization's dashboard lists every status; admins can see listings", async () => {
    const mine = await listOrgListings(db, aView, npA);
    expect(new Set(mine.map((l) => l.status))).toEqual(new Set(["AVAILABLE", "CLOSED", "COMPLETED", "PENDING_TRADE"]));
    expect(await code(listOrgListings(db, bEd, npA))).toBe("NOT_FOUND");
    expect((await getListing(db, admin, mine[0].id)).id).toBe(mine[0].id);
  });
});

describe("listing photos", () => {
  it("editors add up to six re-encoded photos; only nonprofits can fetch them; removal deletes the file", async () => {
    const store = new LocalObjectStore(mkdtempSync(path.join(tmpdir(), "ics-trade-")));
    const png = (w: number) => sharp({ create: { width: w, height: 40, channels: 3, background: "#336699" } }).png().toBuffer();
    const id = await createListing(db, aEd, npA, listing());
    expect(await code(uploadListingPhoto(db, store, aEd, id, { bytes: await png(60), altText: "" }))).toBe("VALIDATION");
    expect(await code(uploadListingPhoto(db, store, aView, id, { bytes: await png(60), altText: "Tables" }))).toBe("NOT_FOUND");
    expect(await code(uploadListingPhoto(db, store, bEd, id, { bytes: await png(60), altText: "Tables" }))).toBe("NOT_FOUND");
    const ids: string[] = [];
    for (let i = 0; i < MAX_LISTING_PHOTOS; i++) ids.push(await uploadListingPhoto(db, store, aEd, id, { bytes: await png(50 + i), altText: `Table photo ${i}` }));
    expect(await code(uploadListingPhoto(db, store, aEd, id, { bytes: await png(90), altText: "One too many" }))).toBe("CONFLICT");
    const d = await getListing(db, bEd, id);
    expect(d.photos.map((p) => p.sortOrder)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(d.photos[0]).toMatchObject({ altText: "Table photo 0", width: 50, height: 40 });

    const found = await findListingPhoto(db, bEd, ids[0]);
    expect(found).not.toBeNull();
    expect((await sharp((await store.get(found!.storageKey))!).metadata()).format).toBe("webp");
    expect(await findListingPhoto(db, vEd, ids[0])).toBeNull();
    expect(await findListingPhoto(db, pEd, ids[0])).toBeNull();

    expect(await code(removeListingPhoto(db, store, bEd, ids[0]))).toBe("NOT_FOUND");
    await removeListingPhoto(db, store, aEd, ids[0]);
    expect(await store.get(found!.storageKey)).toBeNull();
    // The freed slot is reused.
    await uploadListingPhoto(db, store, aEd, id, { bytes: await png(70), altText: "Replacement" });
    expect((await getListing(db, aEd, id)).photos.find((p) => p.sortOrder === 0)?.altText).toBe("Replacement");
  });
});
