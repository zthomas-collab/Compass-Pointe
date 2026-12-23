/** Client-safe headquarters metric constants and wording: shared by the pages, the CSV and the PDF. */
export const BURN_WINDOW_HOURS = 48;
/** People reached is shown only as a total over at least this many visits. */
export const MIN_GROUP = 10;

export const peopleText = (people: number | null) => (people === null ? "Not shown" : count(people));
export const count = (n: number) => n.toLocaleString("en-US");

/** 0.02 -> "0.02", 2.5 -> "2.5", 1200 -> "1,200". */
export const rateText = (perHour: number) =>
  perHour > 0 && perHour < 0.01 ? "under 0.01" : perHour.toLocaleString("en-US", { maximumFractionDigits: perHour < 1 ? 2 : 1 });

/** Whole hours, rounded down so cover is never overstated. */
export const coverText = (hours: number | null) =>
  hours === null ? "No recent use" : hours > 0 && hours < 1 ? "Under 1 hour" : `${count(Math.floor(hours))} ${Math.floor(hours) === 1 ? "hour" : "hours"}`;

/** "120 bottle water, 30 case food": unlike units side by side, never added. */
export const unitsText = (rows: { category: string; unit: string; units: number }[], label: (category: string) => string) =>
  rows.filter((r) => r.units !== 0).map((r) => `${count(r.units)} ${r.unit} ${label(r.category).toLowerCase()}`).join(", ");

/** "Household size left blank for 12% of visits", or nothing when every visit has one. */
export const blankShareText = (v: { visits: number; sized: number }) => {
  if (!v.visits || v.sized === v.visits) return "";
  const share = ((v.visits - v.sized) / v.visits) * 100;
  return `Household size left blank for ${share < 1 ? "under 1" : Math.round(share)}% of visits`;
};
