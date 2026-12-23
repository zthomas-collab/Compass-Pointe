import { ITEM_CATEGORY_LABELS, type ItemCategory } from "./inventory";

/** The numbers frozen when a situation report is created. The PDF and the CSV are both written from this and nothing else. */
export type SitrepUnits = { category: ItemCategory; unit: string; received: number; distributed: number; onHand: number; expired: number };
export type SitrepSnapshot = {
  asOf: string;
  scope: { event: string; name: string };
  /** `people` is null when too few visits gave a household size to publish a total. */
  visits: { visits: number; people: number | null; sized: number };
  totals: SitrepUnits[];
  cover: { org: string; site: string; item: string; category: ItemCategory; unit: string; onHand: number; perHour: number; hours: number | null }[];
  partners: { name: string; visits: number; items: number; healthy: number; short: number; totals: SitrepUnits[] }[];
  /** Present when the report covers all activity. */
  events: { name: string; visits: number; totals: Omit<SitrepUnits, "onHand" | "expired">[] }[];
};

const HEADER = ["Section", "Organization", "Disaster", "Site", "Item", "Category", "Unit", "Measure", "Value"];

/** One number per row, so a spreadsheet can filter and pivot. Pass the result to `toCsv`. */
export function sitrepRows(s: SitrepSnapshot, signer: { name: string; title: string }): (string | number)[][] {
  const rows: (string | number)[][] = [HEADER];
  const report = (measure: string, value: string | number) => rows.push(["Report", "", "", "", "", "", "", measure, value]);
  report("Activity covered", s.scope.name);
  report("As of (UTC)", s.asOf);
  report("Prepared by", signer.name);
  report("Title", signer.title);
  report("Household visits", s.visits.visits);
  report("Visits with a household size", s.visits.sized);
  report("People reached", s.visits.people ?? "Not shown: too few visits");
  const units = (section: string, org: string, disaster: string, totals: Omit<SitrepUnits, "onHand" | "expired">[] | SitrepUnits[]) => {
    for (const t of totals) {
      const add = (measure: string, value: number) => rows.push([section, org, disaster, "", "", ITEM_CATEGORY_LABELS[t.category], t.unit, measure, value]);
      add("Received", t.received);
      add("Handed out", t.distributed);
      if ("onHand" in t) { add("On hand", t.onHand); add("Expired", t.expired); }
    }
  };
  units("Supplies", "", "", s.totals);
  for (const c of s.cover) {
    const add = (measure: string, value: string | number) =>
      rows.push(["Cover", c.org, "", c.site, c.item, ITEM_CATEGORY_LABELS[c.category], c.unit, measure, value]);
    add("On hand", c.onHand);
    add("Handed out per hour, last 48 hours", Math.round(c.perHour * 10_000) / 10_000);
    add("Hours of cover", c.hours === null ? "No recent use" : Math.floor(c.hours * 10) / 10);
  }
  for (const p of s.partners) {
    const add = (measure: string, value: number) => rows.push(["Partner", p.name, "", "", "", "", "", measure, value]);
    add("Household visits", p.visits);
    add("Items", p.items);
    add("Items in good supply", p.healthy);
    add("Items under 48 hours of cover", p.short);
    units("Partner", p.name, "", p.totals);
  }
  for (const e of s.events) {
    rows.push(["Disaster", "", e.name, "", "", "", "", "Household visits", e.visits]);
    units("Disaster", "", e.name, e.totals);
  }
  return rows;
}
