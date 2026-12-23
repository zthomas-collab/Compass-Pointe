# Nonprofit inventory and trading

> **Superseded for inventory.** Stock, the ledger, imports and the counter were built differently: see
> [the relief operations design](superpowers/specs/2026-12-23-relief-operations-architecture-design.md) and
> [the build plan](superpowers/plans/2026-12-23-inventory-and-counter.md). Migration 0026 is what runs.

Architecture proposal for the Next.js application, PostgreSQL and local PGlite.
The examples describe future work. They do not install migrations or register routes.
Preserve the existing Crisis Compass branding, navigation, layouts and components.

## Access decisions

Use the existing session and organization verification services. Before issuing a
nonprofit dashboard session, verify active membership and manual APPROVED status
through `ics.is_active_nonprofit`. Check again on every private request, Server
Action and transactional write. Reject suspended accounts immediately. Keep
administrative sign-in separate and require MFA. Use 401 for missing sessions,
403 for denied capabilities and 404 for inaccessible object IDs.

Define NONPROFIT_OWNER as an explicit organization-scoped grant and SYSTEM_ADMIN
as an audited platform grant. Neither EDITOR nor ORG_ADMIN automatically gains
stock access. Restrict all private reads, imports and adjustments to the owning
nonprofit's owner or a system admin. Derive actor IDs from sessions. Bind each
query to the authorized organization and enforce the same predicates through
row-level security with transaction-local actor settings and non-bypass roles.

Migration 0022 already supports private listings, proposals and conversations.
Keep listings private. Its listing quantity is an advertised lot size visible
to other nonprofits. Never populate it from stock balances. For linked inventory
use a separate public catalog and keep negotiated amounts on participant-only
proposal lines. Exclude linked offers from existing broad listing serializers
until those serializers enforce this boundary. Preserve the single accepted
proposal per listing. Separate listings can reserve the same item.

## Proposed storage

~~~sql
CREATE TABLE inventory_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  item_name text NOT NULL CHECK (length(trim(item_name)) BETWEEN 1 AND 200),
  category text NOT NULL,
  description text,
  unit_of_measure text NOT NULL,
  exact_quantity integer NOT NULL CHECK (exact_quantity >= 0),
  reserved_quantity integer NOT NULL DEFAULT 0
    CHECK (reserved_quantity BETWEEN 0 AND exact_quantity),
  low_stock_threshold integer NOT NULL DEFAULT 10 CHECK (low_stock_threshold >= 0),
  condition text NOT NULL CHECK (condition IN ('NEW','LIKE_NEW','GOOD','FAIR','REFURBISHED')),
  expiration_date date,
  location_zip text NOT NULL CHECK (location_zip ~ '^[0-9]{5}$'),
  county text,
  state char(2),
  published boolean NOT NULL DEFAULT false,
  tradeable boolean NOT NULL DEFAULT false,
  archived_at timestamptz
);
CREATE INDEX inventory_owner ON inventory_items(org_id);
ALTER TABLE inventory_items ENABLE ROW LEVEL SECURITY;

CREATE TABLE resource_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  category text NOT NULL,
  item_name text NOT NULL,
  unit_of_measure text NOT NULL,
  requested_quantity integer NOT NULL CHECK (requested_quantity > 0),
  needed_by date,
  closed_at timestamptz
);

CREATE TABLE trade_reservations (
  proposal_id uuid REFERENCES trade_proposals(id),
  item_id uuid REFERENCES inventory_items(id),
  request_id uuid REFERENCES resource_requests(id),
  units integer NOT NULL CHECK (units > 0),
  status text NOT NULL CHECK (status IN ('ACTIVE','RELEASED','FULFILLED')),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (proposal_id, item_id)
);

CREATE VIEW public_inventory WITH (security_barrier = true) AS
SELECT id, item_name, category, condition, county, state,
  CASE WHEN exact_quantity = reserved_quantity THEN 'OUT_OF_STOCK'
       WHEN exact_quantity - reserved_quantity <= low_stock_threshold THEN 'LOW_STOCK'
       ELSE 'AVAILABLE' END AS availability_status
FROM inventory_items
WHERE published AND archived_at IS NULL AND ics.is_active_nonprofit(org_id)
  AND (expiration_date IS NULL OR expiration_date >= CURRENT_DATE);
~~~

Before granting access, add private RLS policies and a dedicated view owner with
only the necessary read permissions. Grant the public connection SELECT on the
view alone. Test effective privileges including inherited grants. Derive county
and state from trusted ZIP data. Review names and use controlled categories to
prevent free-text disclosure. Require approval again after public text edits.

Stage uploads in private inventory_imports (id, org_id, actor_id, digest,
mapping, status, expiry) and inventory_import_rows (import_id, row_number,
normalized_data, errors) keyed by import and row. Keep an append-only private
inventory_movements ledger with item, actor, timestamp, reason, stock and
reservation deltas, source import or proposal and unique operation ID.
Apply tenant policies to staging, requests, reservations and ledger tables.

## HTTP contracts

| Route | Access and result |
| --- | --- |
| GET /api/public/inventory and /api/public/inventory/:id | Anyone, PublicItem only |
| GET, POST /api/orgs/:orgId/inventory | Owner or system admin, PrivateItem |
| GET, PATCH, DELETE /api/orgs/:orgId/inventory/:id | Same, archive on delete |
| POST /api/orgs/:orgId/inventory/:id/adjust | Same, audited delta with reason |
| POST /api/orgs/:orgId/inventory/imports | Same, private upload ID |
| POST .../imports/:id/map, /validate, /commit | Same, mapping, validation or atomic commit |
| GET .../imports/:id/preview, /errors | Same, private rows and errors |
| POST /api/trading-post/requests | Approved nonprofit with proposal rights |
| GET /api/trading-post/matches | Approved nonprofit, PublicItem only |
| POST /api/trading-post/proposals/:id/accept, /cancel, /complete | Authorized party, proposal status only |

~~~ts
type PublicItem = {
  id: string
  item_name: string
  category: string
  condition: string
  county: string | null
  state: string | null
  availability_status: "AVAILABLE" | "LOW_STOCK" | "OUT_OF_STOCK"
}
type PrivateItem = PublicItem & {
  org_id: string
  description: string | null
  unit_of_measure: string
  exact_quantity: number
  reserved_quantity: number
  low_stock_threshold: number
  expiration_date: string | null
  location_zip: string
  published: boolean
  tradeable: boolean
}

// Route handler sketch. publicReader is the restricted query adapter.
// PublicItemSchema is a strict runtime validator matching PublicItem.
export async function GET() {
  const rows = await publicReader.query(
    "SELECT id,item_name,category,condition,county,state,availability_status " +
    "FROM public_inventory ORDER BY item_name,id LIMIT 100"
  )
  return Response.json({ items: rows.map(row => PublicItemSchema.parse(row)) })
}
~~~

Use identical public output for all sessions. Allowlist filters and sort keys.
Never serialize private data into public React props, HTML, GraphQL types,
caches, map features, analytics, logs or event streams. Use private, no-store
for owner responses. Sanitize errors and rate-limit proposals to reduce stock
inference. Availability bands disclose approximate availability by design.

## Import example

Use a bounded CSV stream and an XLSX adapter feeding the same validator.
Reject macros, formulas, external links and oversized decompressed workbooks.
Limit uploads to 10 MB, 50 columns and 10,000 data rows. Validate unique
headings and one-to-one mappings before processing. Preserve leading ZIP zeros.

~~~ts
import { parse } from "csv-parse"
import { z } from "zod"

const row = z.object({
  item_name: z.string().trim().min(1).max(200),
  category: z.string().trim().min(1).max(100),
  description: z.string().max(2000).optional(),
  unit_of_measure: z.string().trim().min(1).max(50),
  exact_quantity: z.string().regex(/^\d+$/).transform(Number)
    .pipe(z.number().int().max(2147483647)),
  condition: z.enum(["NEW","LIKE_NEW","GOOD","FAIR","REFURBISHED"]),
  expiration_date: z.union([z.literal(""), z.string().date()])
    .optional().transform(v => v || null),
  location_zip: z.string().regex(/^\d{5}$/)
})

async function* preview(input: NodeJS.ReadableStream, mapping: Record<string,string>) {
  const parser = input.pipe(parse({
    columns: true, bom: true, trim: true, info: true, max_record_size: 65536
  }))
  let count = 0
  for await (const { record, info } of parser) {
    if (++count > 10000) throw Error("Too many rows")
    const data = Object.fromEntries(Object.entries(mapping)
      .map(([field, header]) => [field, record[header]]))
    const result = row.safeParse(data)
    yield result.success
      ? { line: info.lines, data: result.data }
      : { line: info.lines, errors: result.error.issues }
  }
}
~~~

Show upload, mapping, row errors and duplicate decisions in existing dashboard
forms. Escape spreadsheet formulas in exported errors. Require confirmation,
recheck permissions, lock the import and commit once. Reject adjustments below
reserved units. Expire staged files. Public cards receive only PublicItem.
Owner tables may show on-hand, reserved and remaining units.

## Trade settlement

Match open needs privately by category, item, compatible units, region and
expiry. Exclude self-trades. Both donation and exchange proposals require
agreement on terms. Participants see agreed units only. Lock the proposal,
verify both active organizations, actor, listing ownership and terms, then
execute the following inside the acceptance transaction for each item in ID
order. Bind $1 to validated agreed units, $2 to item ID and $3 to supplier ID.

~~~sql
UPDATE inventory_items SET reserved_quantity = reserved_quantity + $1
WHERE id = $2 AND org_id = $3 AND $1 > 0 AND tradeable
  AND archived_at IS NULL AND (expiration_date IS NULL OR expiration_date >= CURRENT_DATE)
  AND exact_quantity - reserved_quantity >= $1
RETURNING id;
~~~

Require exactly one updated row or roll back. Insert ACTIVE reservations,
transition the proposal using the existing actor context and record movements
in the same transaction. At fulfillment lock the proposal and ACTIVE reservations
FOR UPDATE and bind units from those records in a new transaction.

~~~sql
UPDATE inventory_items
SET exact_quantity = exact_quantity - $1,
    reserved_quantity = reserved_quantity - $1
WHERE id = $2 AND org_id = $3 AND $1 > 0 AND reserved_quantity >= $1
RETURNING id;
~~~

Require one row per line. Mark reservations FULFILLED, complete the proposal,
append movements and queue notifications atomically. Cancellation or expiry
releases only reserved units under the same locks. Replays return prior results.
Never return remaining balances to counterparties.

## Release checks

Test denial for anonymous, pending, suspended and cross-tenant callers including
stale sessions. Assert exact allowlisted response keys and inspect rendered
payloads. Verify public database grants directly. Exercise malformed files,
duplicate commits, failed import rollback and reservation conflicts. Run parallel
acceptance, cancellation and repeated fulfillment tests on real PostgreSQL.
Verify unchanged branding and layouts on mobile and desktop.
