/** Client-safe inventory and team constants (no server imports): shared by the services and the forms. */
export const INVENTORY_LEVELS = ["COUNTER", "MANAGER"] as const;
export type InventoryLevel = (typeof INVENTORY_LEVELS)[number];
export const INVENTORY_LEVEL_LABELS: Record<InventoryLevel, string> = {
  COUNTER: "Counter: see stock and hand it out",
  MANAGER: "Manager: receive, count, move and import stock too",
};

export const MEMBER_ROLES = ["ORG_ADMIN", "EDITOR", "VIEWER"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export const MEMBER_ROLE_LABELS: Record<MemberRole, string> = {
  ORG_ADMIN: "Administrator: everything, including the team",
  EDITOR: "Editor: sites, projects and offers",
  VIEWER: "Viewer: read only",
};

export const ITEM_CATEGORIES = ["WATER", "FOOD", "HYGIENE", "SHELTER", "MEDICAL", "TARPS_TOOLS", "OTHER"] as const;
export type ItemCategory = (typeof ITEM_CATEGORIES)[number];
export const ITEM_CATEGORY_LABELS: Record<ItemCategory, string> = {
  WATER: "Water", FOOD: "Food", HYGIENE: "Hygiene", SHELTER: "Shelter", MEDICAL: "Medical", TARPS_TOOLS: "Tarps & tools", OTHER: "Other",
};
/** Reads a category typed in a spreadsheet. Blank is "Other"; a word we don't use is null. */
export function readCategory(v: string): ItemCategory | null {
  if (!v) return "OTHER";
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
  return ITEM_CATEGORIES.find((c) => norm(c) === norm(v) || norm(ITEM_CATEGORY_LABELS[c]) === norm(v)) ?? null;
}

export const BARCODE_LABELS = ["unit", "case", "pallet"] as const;
/** One form for comparing barcodes: a 12-digit UPC is the same code as its 13-digit EAN. */
export const barcodeKey = (v: string) => v.trim().toLowerCase().replace(/^(\d{12})$/, "0$1");
export const MAX_UNITS = 1_000_000;
/** The most of one item a single checkout may hand out. */
export const MAX_CHECKOUT_UNITS = 10_000;
export const MAX_CHECKOUT_LINES = 50;
/** How long a counter may undo their own checkout; a manager can void any time. */
export const UNDO_MINUTES = 15;
/** Checkouts made offline: how many go in one request, and the age after which a manager must accept them. */
export const MAX_SYNC_BATCH = 50;
export const OFFLINE_HOLD_HOURS = 72;

/** "2026-12-24" -> "Dec 24, 2026", without a time zone shifting the day. */
export const dayText = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", dateStyle: "medium" });
export const whenText = (d: Date | string) =>
  new Date(d).toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" });

/** Columns an import file can fill, in the order the page lists them. */
export const IMPORT_FIELDS = [
  "name", "quantity", "unit", "category", "sku", "barcode", "expirationDate", "lotNumber", "donorSource", "lowStockThreshold",
] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];
export const IMPORT_FIELD_LABELS: Record<ImportField, string> = {
  name: "Item name", quantity: "Quantity", unit: "Unit", category: "Category", sku: "SKU", barcode: "Barcode", expirationDate: "Expiration date",
  lotNumber: "Lot number", donorSource: "Donor or source", lowStockThreshold: "Low stock alert at",
};
export const MAX_IMPORT_ROWS = 1000;

export const IMPORT_FLAG_LABELS = {
  MISSING_NAME: "No item name",
  MISSING_UNIT: "No unit, such as bottle or case",
  BAD_QUANTITY: "Quantity must be a whole number of 1 or more",
  BAD_DATE: "Can't read the date. Use 2026-12-31 or 12/31/2026",
  BAD_CATEGORY: "Category isn't one we use",
  BAD_BARCODE: "The spreadsheet shortened this barcode. Type the full number",
  BAD_THRESHOLD: "Low stock alert must be a whole number",
  TOO_LONG: "A value is too long",
  UNIT_MISMATCH: "The unit is different from the one this item is counted in. Convert the quantity",
  CODE_CONFLICT: "The SKU and barcode belong to different items",
  ARCHIVED_ITEM: "This item is archived. Restore it first, or skip this row",
  EXPIRED: "Already expired",
  DUPLICATE_LINE: "Same item and lot as an earlier row",
  SIMILAR_NAME: "You already have an item with this name. Is it the same one?",
} as const;
export type ImportFlag = keyof typeof IMPORT_FLAG_LABELS;

export const LEDGER_LABELS = {
  INBOUND: "Received", OUTBOUND_POS: "Handed out", TRANSFER: "Moved", SHRINKAGE: "Written off", ADJUSTMENT: "Adjusted",
} as const;
