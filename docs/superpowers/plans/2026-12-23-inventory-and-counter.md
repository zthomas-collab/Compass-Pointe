# Inventory and Counter Implementation Plan

> **For agentic workers:** built natively in one session. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A nonprofit can invite staff, stock its sites, import a CSV and hand out supplies at a counter, with every change in a permanent ledger.

**Architecture:** Migration 0026 adds the tables; a trigger makes the ledger the only way to change a balance. Services in `src/server/modules` check the stock grant inside each transaction. Forms use server actions; only the counter uses JSON routes.

**Tech stack:** Next.js 16, React 19, PostgreSQL/PGlite, Zod 4, Vitest. No new dependency.

**Spec:** [2026-12-23-relief-operations-architecture-design.md](../specs/2026-12-23-relief-operations-architecture-design.md), phases 0 and 1.

## Global constraints

- Stock needs a grant: `COUNTER` (see on-hand, distribute) or `MANAGER` (everything). Membership alone shows nothing.
- Only an `ORG_ADMIN` invites staff or changes grants.
- Quantities are whole numbers in the item's own unit. Nothing converts units silently.
- Ledger rows are never edited or deleted. A void writes opposite rows.
- "Today" for expiry is the date in `America/New_York`, like the rest of the app.
- Nothing that identifies a recipient is stored: household size and ZIP only, both optional.
- Every write is audited. Emails go through `notification_jobs`.

## Changes from the design

| Design | Built | Why |
|---|---|---|
| `409` when stock is short | `200` with `status: "SHORT"` and what is left | `apiHandler` errors carry no per-line data |
| `occurredAt`, `offline` and `/sync` accepted | Not accepted yet | Offline is phase 2; the server's clock is right online |
| JSON routes for items, lots, imports | Server actions | They are ordinary forms |
| Counter sees none of the ledger | Sees rows of their own checkouts | Needed to show and undo their own work |
| Email verification for public accounts | Not in this module | Only volunteer hours depend on it |

## Review focus

1. A phone loses signal mid-checkout and the person retries: recorded once, and a changed cart is refused rather than silently dropped.
2. A CSV says `case` where the item is counted in `bottle`: flagged, never added as-is.
3. Excel turned a barcode into `8.5E+11`: flagged, not saved.
4. An invitation is opened by someone signed in with a different email: refused, nothing changes.
5. A manager is removed while signed in: the next action is refused.

## Tasks

### 1. Migration `db/migrations/0026_inventory.sql`
- [x] Spec section 1 SQL, plus `org_invitations` (email, role, inventory level, token hash, 7-day expiry; one pending per email and organization).
- [x] Test: ledger cannot be edited; balance cannot be edited directly; cross-organization lot refused; RLS by grant level.

### 2. Team: `src/server/modules/team.ts`, `tests/team.test.ts`
- `getTeam(db, userId, orgId)`, `inviteMember`, `revokeInvitation`, `setInventoryLevel`, `removeMember`
- `getInvitation(db, token)`, `acceptInvitation(db, token, { userId } | { displayName, password, passwordConfirm })`
- [x] Tests: only `ORG_ADMIN`; accept once; expired, revoked, wrong account; last administrator cannot be removed; removal ends stock access.

### 3. Stock: `src/lib/inventory.ts`, `src/server/modules/inventory.ts`, `tests/inventory.test.ts`
- `assertInventory(tx, userId, orgId, level)`, `inventoryLevel`, `listInventory`, `getItem`, `createItem`, `updateItem`, `setItemArchived`, `addBarcode`, `removeBarcode`, `receiveStock`, `countLot`, `writeOffLot`, `transferLot`
- [x] Tests: receive, count, write-off, transfer sums to zero, archived item refused, other tenant refused.

### 4. Checkout: `src/server/modules/distributions.ts`, `tests/inventory.test.ts`
- `getCatalog`, `checkout`, `voidDistribution`, `listDistributions`
- Routes: `GET .../inventory/catalog`, `POST .../distributions`, `POST .../distributions/[id]/void`
- [x] Tests: earliest expiry first, short rolls back, resend, changed resend, void once, 15-minute rule, race on real PostgreSQL (skipped without `DATABASE_URL`).

### 5. CSV import: `src/lib/csv.ts`, `src/server/modules/inventory-imports.ts`, `tests/inventory-imports.test.ts`
- `parseCsv(text)`, `stageCsv`, `getImport`, `mapImport`, `editImportRow`, `skipFlagged`, `commitImport`, `discardImport`
- [x] Tests: quoting, BOM, date forms, every flag, commit refused while flagged, commit once.

### 6. Pages
- [x] `/dashboard/orgs/[orgId]/team`, `/inventory`, `/inventory/new`, `/inventory/[itemId]`, `/inventory/import`, `/inventory/import/[importId]`, `/distributions`, `/counter`, and `/join`; links on the dashboard card.

UI checklist, from the Trading Post and Offers pages (nearest in kind):

| Position | How it is written |
|---|---|
| Holder | `mx-auto w-full max-w-4xl px-4 py-6`; forms `max-w-3xl` |
| Back link, title, lead | `← Dashboard` link, `h1`, `mt-1 text-sm text-muted` |
| Region | `section.card mt-4 p-4`, `h2.text-xl` |
| List | `ul.divide-y.divide-line`, `li.py-3` |
| Form | `useActionState`, `Field`, `FieldError`, `FormMessage`, `SubmitButton`; typed values kept after an error |
| Status | `badge` with `tone-*`, always with words |
| Empty state | `text-sm text-muted`, says what to do next |
| No access | `notFound()` for other organizations; a sentence for members without a grant |

### 7. Verify
- [x] Types, lint on touched files, whole test suite, production build, browser run on a throwaway database.
- [x] Update `docs/03-access-matrix.md` and mark `docs/11` as superseded where it is.

Not run: the two-counters race on real PostgreSQL (`tests/inventory.test.ts`, needs `DATABASE_URL`).
