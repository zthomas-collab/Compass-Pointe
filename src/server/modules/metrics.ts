import { z } from "zod";
import { ITEM_CATEGORIES, type ItemCategory } from "@/lib/inventory";
import { BURN_WINDOW_HOURS, MIN_GROUP } from "@/lib/metrics";
import type { Driver } from "../db";
import { runIn } from "../db/context";
import { AppError } from "../errors";
import { assertExecutive } from "./access";
import type { EventStatus } from "./events";
import { parseOrThrow } from "./identity";
import { USABLE } from "./inventory";
import { writeAudit } from "./shared";

/**
 * The headquarters picture: stock, burn rate, partners and disasters across every organization, for platform
 * administrators. Definitions: "Metric definitions" in docs/superpowers/specs/2026-12-23-relief-operations-architecture-design.md.
 *
 * One statement reads the facts, so every number in one result comes from the same moment and the parts add up to the
 * totals. It runs as the viewer: row-level security lets only platform administrators see every organization.
 */

const uuid = z.string().uuid().toLowerCase();
const blank = z.literal("").transform(() => undefined);
const filterSchema = z.object({
  /** "all", "none" for day-to-day work outside any disaster, or a disaster's id. Limits received, handed out and visits only. */
  event: z.enum(["all", "none"]).or(uuid).or(blank).optional().transform((v) => v ?? "all"),
  org: uuid.or(blank).optional(),
});

export type UnitTotal = {
  category: ItemCategory; unit: string; received: number; distributed: number;
  /** On hand can be handed out; expired cannot. Together they are the ledger's balance. */
  onHand: number; expired: number;
};
export type Visits = { visits: number; /** Sum of household sizes, where given. null: too few to show without revealing a household. */ people: number | null; /** Visits with a size. */ sized: number };
export type Cover = {
  orgId: string; orgName: string; siteId: string; siteName: string; sitePublic: boolean; itemId: string; itemName: string; category: ItemCategory; unit: string;
  onHand: number; perHour: number; /** null: nothing handed out in the window. */ hours: number | null;
};
export type Partner = Visits & { orgId: string; name: string; status: string; items: number; healthy: number; short: number; totals: UnitTotal[] };
export type EventTotal = Visits & { id: string | null; name: string; status: EventStatus | null; totals: UnitTotal[] };
export type Metrics = {
  asOf: Date;
  event: string;
  eventName: string;
  events: { id: string; name: string }[];
  org: { id: string; name: string; status: string } | null;
  totals: UnitTotal[];
  visits: Visits;
  partners: Partner[];
  /** Every active item at every site that holds it or handed it out lately, least cover first. */
  cover: Cover[];
  byEvent: EventTotal[];
};

type Facts = {
  as_of: Date;
  orgs: { id: string; name: string; status: string }[];
  items: { id: string; org_id: string; name: string; category: ItemCategory; unit: string; threshold: number; archived: boolean }[];
  sites: { id: string; name: string; public: boolean }[];
  stock: { item_id: string; site_id: string; usable: number; expired: number }[];
  flow: { item_id: string; site_id: string; event_id: string | null; received: number; distributed: number; recent: number }[];
  visits: { org_id: string; event_id: string | null; visits: number; people: number; sized: number }[];
};

/**
 * A reversal is counted with the row it reverses, so a voided checkout disappears from the day and disaster it was
 * recorded under. json carries bigint sums as numbers, exact up to 2^53.
 */
const FACTS = `
WITH flow AS (
  SELECT l.item_id, l.site_id, t.event_id,
         coalesce(sum(t.quantity + coalesce(r.quantity, 0)) FILTER (WHERE t.type = 'INBOUND'), 0) AS received,
         coalesce(-sum(t.quantity + coalesce(r.quantity, 0)) FILTER (WHERE t.type = 'OUTBOUND_POS'), 0) AS distributed,
         coalesce(-sum(t.quantity + coalesce(r.quantity, 0))
                  FILTER (WHERE t.type = 'OUTBOUND_POS' AND t.occurred_at > now() - make_interval(hours => ${BURN_WINDOW_HOURS})), 0) AS recent
    FROM inventory_transactions t JOIN inventory_lots l ON l.id = t.lot_id
    LEFT JOIN inventory_transactions r ON r.reverses_id = t.id
   WHERE t.type IN ('INBOUND', 'OUTBOUND_POS') AND ($1::uuid IS NULL OR t.org_id = $1)
   GROUP BY 1, 2, 3
), stock AS (
  SELECT l.item_id, l.site_id, coalesce(sum(l.on_hand) FILTER (WHERE ${USABLE}), 0) AS usable, coalesce(sum(l.on_hand) FILTER (WHERE NOT ${USABLE}), 0) AS expired
    FROM inventory_lots l WHERE $1::uuid IS NULL OR l.org_id = $1 GROUP BY 1, 2
), visits AS (
  SELECT org_id, event_id, count(*) AS visits, coalesce(sum(household_size), 0) AS people, count(household_size) AS sized
    FROM distributions WHERE voided_at IS NULL AND ($1::uuid IS NULL OR org_id = $1) GROUP BY 1, 2
), items AS (
  SELECT id, org_id, name, category, lower(trim(unit_of_measure)) AS unit, low_stock_threshold AS threshold, archived_at IS NOT NULL AS archived
    FROM inventory_items WHERE $1::uuid IS NULL OR org_id = $1
), sites AS (
  SELECT id, name, id IN (SELECT id FROM public_sites) AS public FROM staging_sites WHERE id IN (SELECT site_id FROM stock)
), orgs AS (
  SELECT id, display_name AS name, status::text AS status FROM organizations WHERE id = $1 OR ($1 IS NULL AND id IN (SELECT org_id FROM items))
)
SELECT now() AS as_of,
       (SELECT coalesce(json_agg(x), '[]') FROM orgs x) AS orgs, (SELECT coalesce(json_agg(x), '[]') FROM items x) AS items,
       (SELECT coalesce(json_agg(x), '[]') FROM sites x) AS sites, (SELECT coalesce(json_agg(x), '[]') FROM stock x) AS stock,
       (SELECT coalesce(json_agg(x), '[]') FROM flow x) AS flow, (SELECT coalesce(json_agg(x), '[]') FROM visits x) AS visits`;

type Amounts = Partial<Pick<UnitTotal, "received" | "distributed" | "onHand" | "expired">>;

/** Adds amounts per category and unit. The only place quantities of different items meet. */
class Units {
  private rows = new Map<string, UnitTotal>();
  add(item: { category: ItemCategory; unit: string }, a: Amounts): void {
    const key = `${item.category} ${item.unit}`;
    const row = this.rows.get(key) ?? { category: item.category, unit: item.unit, received: 0, distributed: 0, onHand: 0, expired: 0 };
    for (const k of ["received", "distributed", "onHand", "expired"] as const) row[k] += a[k] ?? 0;
    this.rows.set(key, row);
  }
  list(): UnitTotal[] {
    return [...this.rows.values()].filter((r) => r.received || r.distributed || r.onHand || r.expired)
      .sort((a, b) => ITEM_CATEGORIES.indexOf(a.category) - ITEM_CATEGORIES.indexOf(b.category) || a.unit.localeCompare(b.unit));
  }
}

// shortcut: hides one small group, not one worked out by subtracting groups; add complementary suppression if reports go beyond headquarters.
function sumVisits(rows: Facts["visits"]): Visits {
  const sum = (k: "visits" | "people" | "sized") => rows.reduce((n, v) => n + v[k], 0);
  const sized = sum("sized");
  return { visits: sum("visits"), people: sized >= MIN_GROUP ? sum("people") : null, sized };
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const list = out.get(key(r));
    if (list) list.push(r); else out.set(key(r), [r]);
  }
  return out;
}

/** Disasters that activity can be filtered by: open ones first. Their names are already public. */
export const listReportableEvents = (driver: Driver) =>
  runIn(driver, { kind: "system" }, (tx) => tx.query<{ id: string; name: string; status: EventStatus }>(
    `SELECT id, name, status::text AS status FROM events WHERE status <> 'DRAFT' ORDER BY status = 'CLOSED', starts_on DESC, name, id`));

/** The whole picture, or one partner's when `org` is given. Looking at one partner is audited. */
export async function getMetrics(driver: Driver, userId: string, raw: unknown = {}): Promise<Metrics> {
  const f = parseOrThrow(filterSchema, raw);
  await runIn(driver, { kind: "system" }, async (tx) => {
    await assertExecutive(tx, userId);
    if (!f.org) return;
    if (!(await tx.query(`SELECT 1 FROM organizations WHERE id = $1`, [f.org])).length) throw new AppError("NOT_FOUND", "Organization not found.");
    await writeAudit(tx, { actorUserId: userId, action: "METRICS_ORG_VIEWED", subjectType: "organization", subjectId: f.org, details: { event: f.event } });
  });
  // shortcut: adds up the whole ledger on each load; keep daily summaries when this is measured to be slow.
  const [d] = await runIn(driver, { kind: "viewer", userId }, (tx) => tx.query<Facts>(FACTS, [f.org ?? null]));
  // Read after the facts, so a disaster created in between is still named.
  const events = await listReportableEvents(driver);
  const chosen = events.find((e) => e.id === f.event);
  if (uuid.safeParse(f.event).success && !chosen) throw new AppError("NOT_FOUND", "Disaster not found.");
  return {
    ...build(d, f.event),
    eventName: chosen?.name ?? (f.event === "none" ? "Day-to-day" : "All activity"),
    events: events.map((e) => ({ id: e.id, name: e.name })),
    org: f.org ? d.orgs[0] : null,
    byEvent: eventTotals(d, events),
  };
}

function build(d: Facts, event: string): Pick<Metrics, "asOf" | "event" | "totals" | "visits" | "partners" | "cover"> {
  const inScope = (r: { event_id: string | null }) => event === "all" || (event === "none" ? r.event_id === null : r.event_id === event);
  const items = new Map(d.items.map((i) => [i.id, i]));
  const sites = new Map(d.sites.map((s) => [s.id, s]));
  const orgs = new Map(d.orgs.map((o) => [o.id, o]));
  const flow = d.flow.filter(inScope);
  const visits = d.visits.filter(inScope);

  const recent = new Map<string, number>();
  for (const r of d.flow) recent.set(`${r.item_id} ${r.site_id}`, (recent.get(`${r.item_id} ${r.site_id}`) ?? 0) + r.recent);
  const cover: Cover[] = d.stock.flatMap((s) => {
    const item = items.get(s.item_id)!;
    const used = recent.get(`${s.item_id} ${s.site_id}`) ?? 0;
    if (item.archived || (!s.usable && !used)) return [];
    const site = sites.get(s.site_id)!;
    const perHour = used / BURN_WINDOW_HOURS;
    return [{
      orgId: item.org_id, orgName: orgs.get(item.org_id)!.name, siteId: s.site_id, siteName: site.name, sitePublic: site.public,
      itemId: item.id, itemName: item.name, category: item.category, unit: item.unit, onHand: s.usable, perHour, hours: used > 0 ? s.usable / perHour : null,
    }];
  }).sort((a, b) => (a.hours ?? Infinity) - (b.hours ?? Infinity) || a.orgName.localeCompare(b.orgName) || a.itemName.localeCompare(b.itemName) || a.siteName.localeCompare(b.siteName));

  const flowBy = groupBy(flow, (r) => items.get(r.item_id)!.org_id);
  const stockBy = groupBy(d.stock, (r) => items.get(r.item_id)!.org_id);
  const visitsBy = groupBy(visits, (r) => r.org_id);
  const itemsBy = groupBy(d.items.filter((i) => !i.archived), (i) => i.org_id);
  const shortItems = new Set(cover.filter((c) => isShort(c)).map((c) => c.itemId));
  const usable = new Map<string, number>();
  for (const s of d.stock) usable.set(s.item_id, (usable.get(s.item_id) ?? 0) + s.usable);

  const all = new Units();
  const partners: Partner[] = d.orgs.map((o) => {
    const mine = new Units();
    for (const units of [mine, all]) {
      for (const r of flowBy.get(o.id) ?? []) units.add(items.get(r.item_id)!, { received: r.received, distributed: r.distributed });
      for (const r of stockBy.get(o.id) ?? []) units.add(items.get(r.item_id)!, { onHand: r.usable, expired: r.expired });
    }
    const active = itemsBy.get(o.id) ?? [];
    return {
      orgId: o.id, name: o.name, status: o.status, ...sumVisits(visitsBy.get(o.id) ?? []), totals: mine.list(),
      items: active.length,
      healthy: active.filter((i) => (usable.get(i.id) ?? 0) > i.threshold && !shortItems.has(i.id)).length,
      short: active.filter((i) => shortItems.has(i.id)).length,
    };
  }).sort((a, b) => b.visits - a.visits || a.name.localeCompare(b.name));
  return { asOf: new Date(d.as_of), event, totals: all.list(), visits: sumVisits(visits), partners, cover };
}

export const isShort = (c: Pick<Cover, "hours">) => c.hours !== null && c.hours < BURN_WINDOW_HOURS;

/** Each disaster with any activity, then day-to-day work. */
function eventTotals(d: Facts, events: { id: string; name: string; status: EventStatus }[]): EventTotal[] {
  const items = new Map(d.items.map((i) => [i.id, i]));
  const flow = groupBy(d.flow, (r) => r.event_id ?? "");
  const visits = groupBy(d.visits, (r) => r.event_id ?? "");
  return [...events, { id: "", name: "Day-to-day", status: null }].filter((e) => flow.has(e.id) || visits.has(e.id)).map((e) => {
    const units = new Units();
    for (const r of flow.get(e.id) ?? []) units.add(items.get(r.item_id)!, { received: r.received, distributed: r.distributed });
    return { id: e.id || null, name: e.name, status: e.status, ...sumVisits(visits.get(e.id) ?? []), totals: units.list() };
  });
}
