import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Driver, Tx } from "../db";
import { runIn } from "../db/context";
import { AppError, fromDbError } from "../errors";
import type { ObjectStore } from "../storage";
import { parseOrThrow } from "./identity";
import { processImage } from "./images";
import { appendMessage, createTradeConversation } from "./messaging";
import { appBaseUrl, brandName, enqueueEmail, writeAudit } from "./shared";

/**
 * Trading Post (migration 0022): verified nonprofits list surplus resources and claim or trade for each other's.
 *
 * Only ORG_ADMIN and EDITOR members of an active NONPROFIT organization post, propose and decide; VIEWER members
 * and every other account type get FORBIDDEN or NOT_FOUND. Reads run as the viewer (row-level security), writes in
 * the system context after the checks below, with the actor recorded so the database logs every status change.
 * Listing and proposal state machines are enforced by triggers; the checks here give clear messages first.
 */

export const TRADE_CATEGORIES = [
  "OFFICE_EQUIPMENT", "EVENT_SUPPLIES", "FOOD_GOODS", "VOLUNTEER_HOURS", "STORAGE_SPACE",
  "BUILDING_SUPPLIES", "VEHICLES_TRANSPORT", "OTHER",
] as const;
export const TRADE_CONDITIONS = ["NEW", "LIKE_NEW", "GOOD", "FAIR", "FOR_PARTS", "NOT_APPLICABLE"] as const;
export const EXCHANGE_TYPES = ["TRADE", "FREE", "OPEN_TO_OFFERS"] as const;
export const LISTING_STATUSES = ["AVAILABLE", "PAUSED", "PENDING_TRADE", "COMPLETED", "CLOSED"] as const;
export const PROPOSAL_STATUSES = ["PENDING", "ACCEPTED", "DECLINED", "WITHDRAWN", "CANCELED", "COMPLETED"] as const;
export const LISTING_PAGE_SIZE = 24;

export type ListingStatus = (typeof LISTING_STATUSES)[number];
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

const uuid = z.string().uuid();
const listingNotFound = () => new AppError("NOT_FOUND", "Listing not found.");
const proposalNotFound = () => new AppError("NOT_FOUND", "Proposal not found.");
const optText = (max: number) =>
  z.string().trim().max(max).optional().nullable().transform((v) => (v ? v : null));

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

/** The viewer edits for this organization and it is an active nonprofit. */
export async function assertTradeEditor(tx: Tx, userId: string, orgId: string): Promise<void> {
  if (!uuid.safeParse(orgId).success) throw new AppError("NOT_FOUND", "Organization not found.");
  const r = await tx.query<{ role: string; nonprofit: boolean }>(
    `SELECT m.role::text AS role, ics.is_active_nonprofit(m.org_id) AS nonprofit
       FROM organization_memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1 AND m.user_id = $2 AND m.status = 'ACTIVE' AND u.status = 'ACTIVE'`,
    [orgId, userId],
  );
  if (!r.length) throw new AppError("NOT_FOUND", "Organization not found.");
  if (!r[0].nonprofit) throw new AppError("FORBIDDEN", "The Trading Post is for verified nonprofit organizations.");
  if (!["ORG_ADMIN", "EDITOR"].includes(r[0].role)) throw new AppError("FORBIDDEN", "Ask an editor or administrator of your organization to do this.");
}

/** Records who is acting, for the database's event log (transaction-local). */
async function setTradeActor(tx: Tx, userId: string, orgId: string, note: string | null = null): Promise<void> {
  await tx.query(
    `SELECT set_config('ics.actor_id', $1, true), set_config('ics.actor_org_id', $2, true), set_config('ics.event_note', $3, true)`,
    [userId, orgId, note ?? ""],
  );
}

async function userEmail(tx: Tx, userId: string): Promise<string | null> {
  const r = await tx.query<{ email: string }>(`SELECT email FROM users WHERE id = $1 AND status = 'ACTIVE'`, [userId]);
  return r[0]?.email ?? null;
}

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------

export const listingSchema = z
  .object({
    title: z.string().trim().min(3, "At least 3 characters").max(120),
    description: z.string().trim().min(10, "Describe it in at least 10 characters").max(4000),
    category: z.enum(TRADE_CATEGORIES),
    condition: z.enum(TRADE_CONDITIONS),
    quantity: z.coerce.number().int().min(1).max(1_000_000),
    quantityUnit: optText(40),
    exchangeType: z.enum(EXCHANGE_TYPES),
    lookingFor: optText(1000),
    city: z.string().trim().min(1, "Required").max(80),
    state: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Two-letter state"),
    postalCode: z.string().trim().regex(/^\d{5}$/, "Five-digit ZIP code"),
    pickupNotes: optText(1000),
  })
  .superRefine((v, ctx) => {
    if (v.exchangeType === "TRADE" && !v.lookingFor) {
      ctx.addIssue({ code: "custom", path: ["lookingFor"], message: "Say what you're looking for in return" });
    }
  });

const LISTING_COLUMNS = `title = $2, description = $3, category = $4, item_condition = $5, quantity = $6, quantity_unit = $7,
  exchange_type = $8, looking_for = $9, city = $10, state = $11, postal_code = $12, county_id = ics.county_for_zip($12),
  pickup_notes = $13, updated_by = $14`;
const listingParams = (l: z.infer<typeof listingSchema>) => [
  l.title, l.description, l.category, l.condition, l.quantity, l.quantityUnit, l.exchangeType,
  l.exchangeType === "FREE" ? null : l.lookingFor, l.city, l.state, l.postalCode, l.pickupNotes,
];

export async function createListing(driver: Driver, userId: string, orgId: string, raw: unknown): Promise<string> {
  const l = parseOrThrow(listingSchema, raw);
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      await assertTradeEditor(tx, userId, orgId);
      await setTradeActor(tx, userId, orgId);
      const r = await tx.query<{ id: string }>(
        `INSERT INTO trade_listings (org_id, title, description, category, item_condition, quantity, quantity_unit, exchange_type,
                                     looking_for, city, state, postal_code, county_id, pickup_notes, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, ics.county_for_zip($12), $13, $14, $14) RETURNING id`,
        [orgId, ...listingParams(l), userId],
      );
      await writeAudit(tx, { actorUserId: userId, actorOrgId: orgId, action: "TRADE_LISTING_CREATED", subjectType: "trade_listing", subjectId: r[0].id });
      return r[0].id;
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

async function lockListing(tx: Tx, listingId: string): Promise<{ id: string; org_id: string; status: ListingStatus; title: string; created_by: string; quantity: number; exchange_type: string }> {
  if (!uuid.safeParse(listingId).success) throw listingNotFound();
  const r = await tx.query<{ id: string; org_id: string; status: ListingStatus; title: string; created_by: string; quantity: number; exchange_type: string }>(
    `SELECT id, org_id, status, title, created_by, quantity, exchange_type FROM trade_listings WHERE id = $1 FOR UPDATE`, [listingId]);
  if (!r.length) throw listingNotFound();
  return r[0];
}

/** Edit a listing's details. Allowed while AVAILABLE or PAUSED. */
export async function updateListing(driver: Driver, userId: string, listingId: string, raw: unknown): Promise<void> {
  const l = parseOrThrow(listingSchema, raw);
  try {
    await runIn(driver, { kind: "system" }, async (tx) => {
      const cur = await lockListing(tx, listingId);
      await assertTradeEditor(tx, userId, cur.org_id).catch(() => { throw listingNotFound(); });
      if (!["AVAILABLE", "PAUSED"].includes(cur.status)) throw new AppError("CONFLICT", "A listing can be edited only while it is available or paused.");
      const open = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM trade_proposals WHERE listing_id = $1 AND status = 'PENDING' AND quantity_requested > $2`, [listingId, l.quantity]);
      if (open[0].n > 0) throw new AppError("CONFLICT", "Some open requests ask for more than the new quantity. Decline them first.");
      await setTradeActor(tx, userId, cur.org_id);
      await tx.query(`UPDATE trade_listings SET ${LISTING_COLUMNS} WHERE id = $1`, [listingId, ...listingParams(l), userId]);
      await writeAudit(tx, { actorUserId: userId, actorOrgId: cur.org_id, action: "TRADE_LISTING_UPDATED", subjectType: "trade_listing", subjectId: listingId });
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

const listingStatusSchema = z.object({
  to: z.enum(["AVAILABLE", "PAUSED", "CLOSED"]),
  note: optText(2000),
});

/**
 * Pause, resume or close a listing. Closing cancels its pending requests. A listing with an accepted trade must
 * have that trade completed or canceled first.
 */
export async function setListingStatus(driver: Driver, userId: string, listingId: string, raw: unknown): Promise<void> {
  const input = parseOrThrow(listingStatusSchema, raw);
  try {
    await runIn(driver, { kind: "system" }, async (tx) => {
      const cur = await lockListing(tx, listingId);
      await assertTradeEditor(tx, userId, cur.org_id).catch(() => { throw listingNotFound(); });
      if (cur.status === "PENDING_TRADE") throw new AppError("CONFLICT", "Complete or cancel the accepted trade first.");
      if (cur.status === input.to) return;
      await setTradeActor(tx, userId, cur.org_id, input.note);
      await tx.query(`UPDATE trade_listings SET status = $2, updated_by = $3 WHERE id = $1`, [listingId, input.to, userId]);
      if (input.to === "CLOSED") await cancelPending(tx, listingId, "The listing was closed.");
      await writeAudit(tx, { actorUserId: userId, actorOrgId: cur.org_id, action: `TRADE_LISTING_${input.to}`, subjectType: "trade_listing", subjectId: listingId });
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

async function cancelPending(tx: Tx, listingId: string, note: string): Promise<void> {
  await tx.query(`SELECT set_config('ics.event_note', $1, true)`, [note]);
  await tx.query(`UPDATE trade_proposals SET status = 'CANCELED' WHERE listing_id = $1 AND status = 'PENDING'`, [listingId]);
}

const browseSchema = z.object({
  q: z.string().trim().max(100).optional().transform((v) => v || undefined),
  category: z.enum(TRADE_CATEGORIES).optional().or(z.literal("").transform(() => undefined)),
  exchangeType: z.enum(EXCHANGE_TYPES).optional().or(z.literal("").transform(() => undefined)),
  countyId: uuid.optional().or(z.literal("").transform(() => undefined)),
  state: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional().or(z.literal("").transform(() => undefined)),
  includePending: z.union([z.boolean(), z.literal("on"), z.literal("true")]).optional().transform((v) => v === true || v === "on" || v === "true"),
  page: z.coerce.number().int().min(1).max(500).default(1),
});

export type ListingCard = {
  id: string; orgId: string; orgName: string; title: string; category: string; condition: string;
  quantity: number; quantityUnit: string | null; exchangeType: string; lookingFor: string | null;
  city: string; state: string; postalCode: string; status: ListingStatus; createdAt: string; mine: boolean; photoCount: number;
};

/** Browse other nonprofits' listings (and the viewer's own, flagged). Newest first. */
export async function browseListings(driver: Driver, userId: string, raw: unknown = {}): Promise<{ rows: ListingCard[]; page: number; hasMore: boolean }> {
  const f = parseOrThrow(browseSchema, raw);
  return runIn(driver, { kind: "viewer", userId }, async (tx) => {
    const ok = await tx.query<{ ok: boolean }>(`SELECT ics.viewer_in_active_nonprofit() AS ok`);
    if (!ok[0].ok) throw new AppError("FORBIDDEN", "The Trading Post is for verified nonprofit organizations.");
    const statuses = f.includePending ? ["AVAILABLE", "PENDING_TRADE"] : ["AVAILABLE"];
    const rows = await tx.query<{
      id: string; org_id: string; org_name: string | null; title: string; category: string; item_condition: string; quantity: number;
      quantity_unit: string | null; exchange_type: string; looking_for: string | null; city: string; state: string; postal_code: string;
      status: ListingStatus; created_at: Date; mine: boolean; photos: number;
    }>(
      `SELECT l.id, l.org_id, o.display_name AS org_name, l.title, l.category, l.item_condition, l.quantity, l.quantity_unit,
              l.exchange_type, l.looking_for, l.city, l.state, l.postal_code, l.status, l.created_at,
              l.org_id = ANY (ics.viewer_approved_org_ids()) AS mine,
              (SELECT count(*)::int FROM trade_listing_photos p WHERE p.listing_id = l.id) AS photos
         FROM trade_listings l LEFT JOIN organizations o ON o.id = l.org_id
        WHERE l.status = ANY ($1::text[])
          AND ($2::text IS NULL OR l.title ILIKE '%' || $2 || '%' OR l.description ILIKE '%' || $2 || '%' OR l.looking_for ILIKE '%' || $2 || '%')
          AND ($3::text IS NULL OR l.category = $3)
          AND ($4::text IS NULL OR l.exchange_type = $4)
          AND ($5::uuid IS NULL OR l.county_id = $5)
          AND ($6::text IS NULL OR l.state = $6)
        ORDER BY l.created_at DESC, l.id
        LIMIT $7 OFFSET $8`,
      [statuses, f.q ? f.q.replace(/[\\%_]/g, (c) => `\\${c}`) : null, f.category ?? null, f.exchangeType ?? null,
       f.countyId ?? null, f.state ?? null, LISTING_PAGE_SIZE + 1, (f.page - 1) * LISTING_PAGE_SIZE],
    );
    return {
      rows: rows.slice(0, LISTING_PAGE_SIZE).map((r) => ({
        id: r.id, orgId: r.org_id, orgName: r.org_name ?? "", title: r.title, category: r.category, condition: r.item_condition,
        quantity: r.quantity, quantityUnit: r.quantity_unit, exchangeType: r.exchange_type, lookingFor: r.looking_for,
        city: r.city, state: r.state, postalCode: r.postal_code, status: r.status, createdAt: r.created_at.toISOString(),
        mine: r.mine, photoCount: r.photos,
      })),
      page: f.page,
      hasMore: rows.length > LISTING_PAGE_SIZE,
    };
  });
}

/** Listings of one organization, every status, for its dashboard. */
export async function listOrgListings(driver: Driver, userId: string, orgId: string): Promise<ListingCard[]> {
  if (!uuid.safeParse(orgId).success) throw new AppError("NOT_FOUND", "Organization not found.");
  return runIn(driver, { kind: "viewer", userId }, async (tx) => {
    const member = await tx.query(`SELECT 1 WHERE ics.is_member($1)`, [orgId]);
    if (!member.length) throw new AppError("NOT_FOUND", "Organization not found.");
    const rows = await tx.query<{
      id: string; org_id: string; org_name: string | null; title: string; category: string; item_condition: string; quantity: number;
      quantity_unit: string | null; exchange_type: string; looking_for: string | null; city: string; state: string; postal_code: string;
      status: ListingStatus; created_at: Date; photos: number; open: number;
    }>(
      `SELECT l.*, l.item_condition, o.display_name AS org_name,
              (SELECT count(*)::int FROM trade_listing_photos p WHERE p.listing_id = l.id) AS photos
         FROM trade_listings l LEFT JOIN organizations o ON o.id = l.org_id
        WHERE l.org_id = $1 ORDER BY (l.status IN ('COMPLETED','CLOSED')), l.updated_at DESC`, [orgId]);
    return rows.map((r) => ({
      id: r.id, orgId: r.org_id, orgName: r.org_name ?? "", title: r.title, category: r.category, condition: r.item_condition,
      quantity: r.quantity, quantityUnit: r.quantity_unit, exchangeType: r.exchange_type, lookingFor: r.looking_for,
      city: r.city, state: r.state, postalCode: r.postal_code, status: r.status, createdAt: r.created_at.toISOString(),
      mine: true, photoCount: r.photos,
    }));
  });
}

export type ProposalView = {
  id: string; listingId: string; proposerOrgId: string; proposerOrgName: string; kind: "CLAIM" | "TRADE"; message: string;
  offeredInReturn: string | null; quantityRequested: number; status: ProposalStatus; conversationId: string | null;
  createdAt: string; statusChangedAt: string;
};
export type ListingDetail = ListingCard & {
  description: string; pickupNotes: string | null; countyId: string | null; statusChangedAt: string;
  photos: { id: string; width: number; height: number; sortOrder: number; altText: string }[];
  /** For the owning organization: every request. For anyone else: only their own organization's. */
  proposals: ProposalView[];
  canEdit: boolean;
  /** The viewer's organizations that may send a request now (empty when they cannot). */
  canProposeAs: { id: string; name: string }[];
};

export async function getListing(driver: Driver, userId: string, listingId: string): Promise<ListingDetail> {
  if (!uuid.safeParse(listingId).success) throw listingNotFound();
  return runIn(driver, { kind: "viewer", userId }, async (tx) => {
    const r = await tx.query<{
      id: string; org_id: string; org_name: string | null; title: string; description: string; category: string; item_condition: string;
      quantity: number; quantity_unit: string | null; exchange_type: string; looking_for: string | null; city: string; state: string;
      postal_code: string; county_id: string | null; pickup_notes: string | null; status: ListingStatus; created_at: Date;
      status_changed_at: Date; mine: boolean; can_edit: boolean;
    }>(
      `SELECT l.*, o.display_name AS org_name, l.org_id = ANY (ics.viewer_approved_org_ids()) AS mine,
              ics.can_edit_org(l.org_id) AND ics.is_active_nonprofit(l.org_id) AS can_edit
         FROM trade_listings l LEFT JOIN organizations o ON o.id = l.org_id WHERE l.id = $1`, [listingId]);
    if (!r.length) throw listingNotFound();
    const l = r[0];
    const photos = await tx.query<{ id: string; width: number; height: number; sort_order: number; alt_text: string }>(
      `SELECT id, width, height, sort_order, alt_text FROM trade_listing_photos WHERE listing_id = $1 ORDER BY sort_order`, [listingId]);
    const proposals = await tx.query<{
      id: string; listing_id: string; proposer_org_id: string; org_name: string | null; kind: "CLAIM" | "TRADE"; message: string;
      offered_in_return: string | null; quantity_requested: number; status: ProposalStatus; conversation_id: string | null;
      created_at: Date; status_changed_at: Date;
    }>(
      `SELECT p.*, o.display_name AS org_name FROM trade_proposals p LEFT JOIN organizations o ON o.id = p.proposer_org_id
        WHERE p.listing_id = $1 ORDER BY (p.status = 'ACCEPTED') DESC, (p.status = 'PENDING') DESC, p.created_at`, [listingId]);
    const proposeAs = l.status === "AVAILABLE"
      ? await tx.query<{ id: string; name: string }>(
          `SELECT o.id, o.display_name AS name FROM organizations o
            WHERE o.id = ANY (ics.viewer_approved_org_ids()) AND o.id <> $1 AND ics.can_edit_org(o.id) AND ics.is_active_nonprofit(o.id)
              AND NOT EXISTS (SELECT 1 FROM trade_proposals p WHERE p.listing_id = $2 AND p.proposer_org_id = o.id AND p.status IN ('PENDING','ACCEPTED'))
            ORDER BY o.display_name`, [l.org_id, listingId])
      : [];
    return {
      id: l.id, orgId: l.org_id, orgName: l.org_name ?? "", title: l.title, description: l.description, category: l.category,
      condition: l.item_condition, quantity: l.quantity, quantityUnit: l.quantity_unit, exchangeType: l.exchange_type,
      lookingFor: l.looking_for, city: l.city, state: l.state, postalCode: l.postal_code, countyId: l.county_id,
      pickupNotes: l.pickup_notes, status: l.status, createdAt: l.created_at.toISOString(), statusChangedAt: l.status_changed_at.toISOString(),
      mine: l.mine, photoCount: photos.length, canEdit: l.can_edit,
      photos: photos.map((p) => ({ id: p.id, width: p.width, height: p.height, sortOrder: p.sort_order, altText: p.alt_text })),
      proposals: proposals.map((p) => ({
        id: p.id, listingId: p.listing_id, proposerOrgId: p.proposer_org_id, proposerOrgName: p.org_name ?? "", kind: p.kind,
        message: p.message, offeredInReturn: p.offered_in_return, quantityRequested: p.quantity_requested, status: p.status,
        conversationId: p.conversation_id, createdAt: p.created_at.toISOString(), statusChangedAt: p.status_changed_at.toISOString(),
      })),
      canProposeAs: proposeAs,
    };
  });
}

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

const proposalSchema = z
  .object({
    proposerOrgId: uuid,
    kind: z.enum(["CLAIM", "TRADE"]),
    message: z.string().trim().min(1, "Add a short message").max(2000),
    offeredInReturn: optText(1000),
    quantityRequested: z.coerce.number().int().min(1).max(1_000_000),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "TRADE" && !v.offeredInReturn) {
      ctx.addIssue({ code: "custom", path: ["offeredInReturn"], message: "Say what you can offer in return" });
    }
  });

/** Request a listing (claim it, or propose a trade). One open request per organization per listing. */
export async function submitProposal(driver: Driver, userId: string, listingId: string, raw: unknown): Promise<string> {
  const p = parseOrThrow(proposalSchema, raw);
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      await assertTradeEditor(tx, userId, p.proposerOrgId);
      const l = await lockListing(tx, listingId);
      const visible = await tx.query<{ ok: boolean }>(`SELECT ics.is_active_nonprofit($1) AS ok`, [l.org_id]);
      if (!visible[0].ok) throw listingNotFound();
      if (l.org_id === p.proposerOrgId) throw new AppError("VALIDATION", "You can't request your own organization's listing.");
      if (l.status !== "AVAILABLE") throw new AppError("CONFLICT", "This listing isn't taking requests right now.");
      if (l.exchange_type === "FREE" && p.kind === "TRADE") throw new AppError("VALIDATION", "This listing is free: send a claim instead.", { kind: ["Claim"] });
      if (l.exchange_type === "TRADE" && p.kind === "CLAIM") throw new AppError("VALIDATION", "This listing is for trade: say what you can offer.", { kind: ["Trade"] });
      if (p.quantityRequested > l.quantity) {
        throw new AppError("VALIDATION", `Only ${l.quantity} available.`, { quantityRequested: [`At most ${l.quantity}`] });
      }
      await setTradeActor(tx, userId, p.proposerOrgId);
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO trade_proposals (listing_id, proposer_org_id, kind, message, offered_in_return, quantity_requested, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [listingId, p.proposerOrgId, p.kind, p.message, p.kind === "TRADE" ? p.offeredInReturn : null, p.quantityRequested, userId],
      ).catch((e) => {
        if ((e as { code?: string }).code === "23505") throw new AppError("CONFLICT", "Your organization already has an open request on this listing.");
        throw e;
      });
      await writeAudit(tx, { actorUserId: userId, actorOrgId: p.proposerOrgId, action: "TRADE_PROPOSAL_SUBMITTED", subjectType: "trade_proposal", subjectId: ins[0].id });
      const to = await userEmail(tx, l.created_by);
      if (to) {
        await enqueueEmail(tx, {
          kind: "TRADE_PROPOSAL_RECEIVED", to,
          subject: `${brandName()}: new ${p.kind === "TRADE" ? "trade offer" : "request"} for "${l.title}"`,
          body: `Another nonprofit sent a ${p.kind === "TRADE" ? "trade offer" : "request"} for your Trading Post listing "${l.title}".\n\nReview it: ${appBaseUrl()}/trading-post/${listingId}`,
        });
      }
      return ins[0].id;
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

type LockedProposal = {
  id: string; listing_id: string; proposer_org_id: string; status: ProposalStatus; created_by: string; conversation_id: string | null;
  owner_org_id: string; listing_status: ListingStatus; title: string; owner_name: string; proposer_name: string;
};

async function lockProposal(tx: Tx, proposalId: string): Promise<LockedProposal> {
  if (!uuid.safeParse(proposalId).success) throw proposalNotFound();
  // Listing first, then proposal: the same lock order as submitProposal, so concurrent actions cannot deadlock.
  const ids = await tx.query<{ listing_id: string }>(`SELECT listing_id FROM trade_proposals WHERE id = $1`, [proposalId]);
  if (!ids.length) throw proposalNotFound();
  await tx.query(`SELECT 1 FROM trade_listings WHERE id = $1 FOR UPDATE`, [ids[0].listing_id]);
  const r = await tx.query<LockedProposal>(
    `SELECT p.id, p.listing_id, p.proposer_org_id, p.status, p.created_by, p.conversation_id,
            l.org_id AS owner_org_id, l.status AS listing_status, l.title,
            ow.display_name AS owner_name, pr.display_name AS proposer_name
       FROM trade_proposals p JOIN trade_listings l ON l.id = p.listing_id
       JOIN organizations ow ON ow.id = l.org_id JOIN organizations pr ON pr.id = p.proposer_org_id
      WHERE p.id = $1 FOR UPDATE OF p`, [proposalId]);
  return r[0];
}

/** Which side the viewer edits for: the listing's owner, the proposer, or neither (NOT_FOUND). */
async function side(tx: Tx, userId: string, p: LockedProposal, allowed: ("OWNER" | "PROPOSER")[]): Promise<{ side: "OWNER" | "PROPOSER"; orgId: string }> {
  for (const s of allowed) {
    const orgId = s === "OWNER" ? p.owner_org_id : p.proposer_org_id;
    try {
      await assertTradeEditor(tx, userId, orgId);
      return { side: s, orgId };
    } catch {
      /* try the other side */
    }
  }
  throw proposalNotFound();
}

/** The proposer takes back a pending request. */
export async function withdrawProposal(driver: Driver, userId: string, proposalId: string): Promise<void> {
  try {
    await runIn(driver, { kind: "system" }, async (tx) => {
      const p = await lockProposal(tx, proposalId);
      const s = await side(tx, userId, p, ["PROPOSER"]);
      if (p.status !== "PENDING") throw new AppError("CONFLICT", "Only a pending request can be withdrawn. Cancel an accepted trade instead.");
      await setTradeActor(tx, userId, s.orgId);
      await tx.query(`UPDATE trade_proposals SET status = 'WITHDRAWN' WHERE id = $1`, [proposalId]);
      await writeAudit(tx, { actorUserId: userId, actorOrgId: s.orgId, action: "TRADE_PROPOSAL_WITHDRAWN", subjectType: "trade_proposal", subjectId: proposalId });
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

/** The listing's owner declines a pending request. The reason, if given, stays in the owner's history. */
export async function declineProposal(driver: Driver, userId: string, proposalId: string, rawNote?: unknown): Promise<void> {
  const note = parseOrThrow(optText(2000), rawNote ?? null);
  try {
    await runIn(driver, { kind: "system" }, async (tx) => {
      const p = await lockProposal(tx, proposalId);
      const s = await side(tx, userId, p, ["OWNER"]);
      if (p.status !== "PENDING") throw new AppError("CONFLICT", "Only a pending request can be declined.");
      await setTradeActor(tx, userId, s.orgId, note);
      await tx.query(`UPDATE trade_proposals SET status = 'DECLINED' WHERE id = $1`, [proposalId]);
      await writeAudit(tx, { actorUserId: userId, actorOrgId: s.orgId, action: "TRADE_PROPOSAL_DECLINED", subjectType: "trade_proposal", subjectId: proposalId });
      const to = await userEmail(tx, p.created_by);
      if (to) {
        await enqueueEmail(tx, {
          kind: "TRADE_PROPOSAL_DECLINED", to, subject: `${brandName()}: about your request for "${p.title}"`,
          body: `${p.owner_name} can't fill your request for "${p.title}" this time.\n\nMore listings: ${appBaseUrl()}/trading-post`,
        });
      }
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

/**
 * The listing's owner accepts a request: the listing becomes PENDING_TRADE and a conversation opens between the two
 * organizations to arrange the handover. Other pending requests stay pending, in case this trade falls through.
 */
export async function acceptProposal(driver: Driver, userId: string, proposalId: string): Promise<{ conversationId: string }> {
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      const p = await lockProposal(tx, proposalId);
      const s = await side(tx, userId, p, ["OWNER"]);
      if (p.status !== "PENDING") throw new AppError("CONFLICT", "Only a pending request can be accepted.");
      if (p.listing_status !== "AVAILABLE") throw new AppError("CONFLICT", "This listing already has an accepted trade, or is paused or closed.");
      const proposerOk = await tx.query<{ ok: boolean }>(`SELECT ics.is_active_nonprofit($1) AS ok`, [p.proposer_org_id]);
      if (!proposerOk[0].ok) throw new AppError("CONFLICT", "That organization can't trade right now.");
      await setTradeActor(tx, userId, s.orgId);
      const conversationId = await createTradeConversation(tx, {
        subject: `Trading Post: ${p.title}`, orgIds: [p.owner_org_id, p.proposer_org_id], createdBy: userId });
      await tx.query(`UPDATE trade_proposals SET status = 'ACCEPTED', conversation_id = $2 WHERE id = $1`, [proposalId, conversationId]);
      await tx.query(`UPDATE trade_listings SET status = 'PENDING_TRADE', updated_by = $2 WHERE id = $1`, [p.listing_id, userId]);
      await appendMessage(tx, {
        conversationId, userId, orgId: s.orgId, kind: "SYSTEM",
        body: `${p.owner_name} accepted ${p.proposer_name}'s request for "${p.title}". Use this conversation to arrange pickup or delivery.`,
      });
      await writeAudit(tx, { actorUserId: userId, actorOrgId: s.orgId, action: "TRADE_PROPOSAL_ACCEPTED", subjectType: "trade_proposal",
                             subjectId: proposalId, details: { conversationId } });
      const to = await userEmail(tx, p.created_by);
      if (to) {
        await enqueueEmail(tx, {
          kind: "TRADE_PROPOSAL_ACCEPTED", to, subject: `${brandName()}: ${p.owner_name} accepted your request for "${p.title}"`,
          body: `${p.owner_name} accepted your request for "${p.title}".\n\nArrange the handover here: ${appBaseUrl()}/messages/${conversationId}`,
        });
      }
      return { conversationId };
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

/** The listing's owner confirms the handover happened. Remaining pending requests are canceled. */
export async function completeTrade(driver: Driver, userId: string, proposalId: string): Promise<void> {
  try {
    await runIn(driver, { kind: "system" }, async (tx) => {
      const p = await lockProposal(tx, proposalId);
      const s = await side(tx, userId, p, ["OWNER"]);
      if (p.status !== "ACCEPTED") throw new AppError("CONFLICT", "Only an accepted trade can be completed.");
      await setTradeActor(tx, userId, s.orgId);
      await tx.query(`UPDATE trade_proposals SET status = 'COMPLETED' WHERE id = $1`, [proposalId]);
      await tx.query(`UPDATE trade_listings SET status = 'COMPLETED', updated_by = $2 WHERE id = $1`, [p.listing_id, userId]);
      await cancelPending(tx, p.listing_id, "The listing was traded to another organization.");
      await appendMessage(tx, { conversationId: p.conversation_id!, userId, orgId: s.orgId, kind: "SYSTEM",
                                body: `${p.owner_name} marked this trade as completed. Thank you both.` });
      await writeAudit(tx, { actorUserId: userId, actorOrgId: s.orgId, action: "TRADE_COMPLETED", subjectType: "trade_proposal", subjectId: proposalId });
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

/** Either side calls off an accepted trade (a reason is required). The listing becomes available again. */
export async function cancelTrade(driver: Driver, userId: string, proposalId: string, rawNote: unknown): Promise<void> {
  const note = parseOrThrow(z.string().trim().min(2, "Add a short reason").max(2000), rawNote);
  try {
    await runIn(driver, { kind: "system" }, async (tx) => {
      const p = await lockProposal(tx, proposalId);
      const s = await side(tx, userId, p, ["OWNER", "PROPOSER"]);
      if (p.status !== "ACCEPTED") throw new AppError("CONFLICT", "Only an accepted trade can be canceled.");
      await setTradeActor(tx, userId, s.orgId, note);
      await tx.query(`UPDATE trade_proposals SET status = 'CANCELED' WHERE id = $1`, [proposalId]);
      await tx.query(`UPDATE trade_listings SET status = 'AVAILABLE', updated_by = $2 WHERE id = $1`, [p.listing_id, userId]);
      const who = s.side === "OWNER" ? p.owner_name : p.proposer_name;
      await appendMessage(tx, { conversationId: p.conversation_id!, userId, orgId: s.orgId, kind: "SYSTEM",
                                body: `${who} canceled this trade: ${note}` });
      await writeAudit(tx, { actorUserId: userId, actorOrgId: s.orgId, action: "TRADE_CANCELED", subjectType: "trade_proposal", subjectId: proposalId });
    });
  } catch (err) {
    throw fromDbError(err);
  }
}

/** Requests an organization has sent, newest first. */
export async function listOrgProposals(driver: Driver, userId: string, orgId: string): Promise<(ProposalView & { listingTitle: string; ownerOrgName: string })[]> {
  if (!uuid.safeParse(orgId).success) throw new AppError("NOT_FOUND", "Organization not found.");
  return runIn(driver, { kind: "viewer", userId }, async (tx) => {
    const member = await tx.query(`SELECT 1 WHERE ics.is_member($1)`, [orgId]);
    if (!member.length) throw new AppError("NOT_FOUND", "Organization not found.");
    const rows = await tx.query<{
      id: string; listing_id: string; proposer_org_id: string; org_name: string | null; kind: "CLAIM" | "TRADE"; message: string;
      offered_in_return: string | null; quantity_requested: number; status: ProposalStatus; conversation_id: string | null;
      created_at: Date; status_changed_at: Date; title: string | null; owner_name: string | null;
    }>(
      `SELECT p.*, po.display_name AS org_name, l.title, lo.display_name AS owner_name
         FROM trade_proposals p
         LEFT JOIN organizations po ON po.id = p.proposer_org_id
         LEFT JOIN trade_listings l ON l.id = p.listing_id
         LEFT JOIN organizations lo ON lo.id = l.org_id
        WHERE p.proposer_org_id = $1 ORDER BY p.created_at DESC LIMIT 200`, [orgId]);
    return rows.map((p) => ({
      id: p.id, listingId: p.listing_id, proposerOrgId: p.proposer_org_id, proposerOrgName: p.org_name ?? "", kind: p.kind,
      message: p.message, offeredInReturn: p.offered_in_return, quantityRequested: p.quantity_requested, status: p.status,
      conversationId: p.conversation_id, createdAt: p.created_at.toISOString(), statusChangedAt: p.status_changed_at.toISOString(),
      listingTitle: p.title ?? "Listing no longer available", ownerOrgName: p.owner_name ?? "",
    }));
  });
}

// ---------------------------------------------------------------------------
// Photos (up to six per listing). Re-encoded to WebP with metadata (including GPS) removed, as for site photos.
// ---------------------------------------------------------------------------

export const MAX_LISTING_PHOTOS = 6;
const altSchema = z.string().trim().min(3, "Describe the photo for people using screen readers").max(300);

export async function uploadListingPhoto(
  driver: Driver, store: ObjectStore, userId: string, listingId: string, file: { bytes: Buffer; altText: unknown },
): Promise<string> {
  const alt = altSchema.safeParse(file.altText);
  if (!alt.success) throw new AppError("VALIDATION", "Add a short description of the photo.", { altText: [alt.error.issues[0].message] });
  // Authorize before the expensive work.
  await runIn(driver, { kind: "system" }, async (tx) => {
    const l = await lockListing(tx, listingId);
    await assertTradeEditor(tx, userId, l.org_id).catch(() => { throw listingNotFound(); });
    if (!["AVAILABLE", "PAUSED"].includes(l.status)) throw new AppError("CONFLICT", "Photos can be changed only while the listing is available or paused.");
  });
  const img = await processImage(file.bytes);
  const key = `trade-photos/${randomUUID()}.webp`;
  await store.put(key, img.bytes, "image/webp");
  try {
    return await runIn(driver, { kind: "system" }, async (tx) => {
      const l = await lockListing(tx, listingId);
      const used = await tx.query<{ sort_order: number }>(`SELECT sort_order FROM trade_listing_photos WHERE listing_id = $1`, [listingId]);
      if (used.length >= MAX_LISTING_PHOTOS) throw new AppError("CONFLICT", `A listing can have up to ${MAX_LISTING_PHOTOS} photos. Remove one first.`);
      const slot = [0, 1, 2, 3, 4, 5].find((n) => !used.some((u) => u.sort_order === n))!;
      const r = await tx.query<{ id: string }>(
        `INSERT INTO trade_listing_photos (listing_id, storage_key, width, height, sort_order, alt_text, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [listingId, key, img.width, img.height, slot, alt.data, userId]);
      await writeAudit(tx, { actorUserId: userId, actorOrgId: l.org_id, action: "TRADE_PHOTO_ADDED", subjectType: "trade_listing", subjectId: listingId });
      return r[0].id;
    });
  } catch (err) {
    await store.delete(key).catch(() => undefined);
    throw fromDbError(err);
  }
}

export async function removeListingPhoto(driver: Driver, store: ObjectStore, userId: string, photoId: string): Promise<{ listingId: string }> {
  if (!uuid.safeParse(photoId).success) throw new AppError("NOT_FOUND", "Photo not found.");
  const r = await runIn(driver, { kind: "system" }, async (tx) => {
    const p = await tx.query<{ listing_id: string; storage_key: string }>(`SELECT listing_id, storage_key FROM trade_listing_photos WHERE id = $1`, [photoId]);
    if (!p.length) throw new AppError("NOT_FOUND", "Photo not found.");
    const l = await lockListing(tx, p[0].listing_id);
    await assertTradeEditor(tx, userId, l.org_id).catch(() => { throw new AppError("NOT_FOUND", "Photo not found."); });
    await tx.query(`DELETE FROM trade_listing_photos WHERE id = $1`, [photoId]);
    await writeAudit(tx, { actorUserId: userId, actorOrgId: l.org_id, action: "TRADE_PHOTO_REMOVED", subjectType: "trade_listing", subjectId: l.id });
    return { listingId: l.id, key: p[0].storage_key };
  });
  await store.delete(r.key).catch(() => undefined);
  return { listingId: r.listingId };
}

/** A photo's storage key, only if the viewer may see its listing (row-level security decides). */
export async function findListingPhoto(driver: Driver, userId: string, photoId: string): Promise<{ id: string; storageKey: string } | null> {
  if (!uuid.safeParse(photoId).success) return null;
  const r = await runIn(driver, { kind: "viewer", userId }, (tx) =>
    tx.query<{ id: string; storage_key: string }>(`SELECT id, storage_key FROM trade_listing_photos WHERE id = $1`, [photoId]));
  return r.length ? { id: r[0].id, storageKey: r[0].storage_key } : null;
}
