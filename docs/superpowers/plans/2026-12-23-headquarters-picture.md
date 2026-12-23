# Headquarters Picture (Phase 4) Implementation Plan

> **For agentic workers:** built natively in one session, without a second approval round, at the owner's request. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Platform administrators see stock, burn rate, partners and event totals across every organization, and can issue a situation report as PDF and CSV. Every dashboard total equals the ledger, proven by a test.

**Architecture:** One read-only SQL statement, run as the viewer under row-level security, returns facts per item, site and event. `src/server/modules/metrics.ts` adds them up, so all totals on a page come from the same moment. A situation report freezes those numbers in `issued_documents` and stores its PDF privately; the CSV is written from the same frozen numbers.

**Tech stack:** Next.js 16, React 19, PostgreSQL/PGlite, Zod 4, Vitest. New: `pdfkit` (the design's choice; writes tagged PDF, including tables with header cells) and `dejavu-fonts-ttf` (font files only). PDF's built-in fonts cover Western European letters only and are not embedded, so names in Vietnamese, Polish or Cyrillic would print as wrong characters.

**Spec:** [2026-12-23-relief-operations-architecture-design.md](../specs/2026-12-23-relief-operations-architecture-design.md): Roles, Metric definitions, Routes, Export safety, Documents.

## Global constraints

- `PLATFORM_ADMIN` with MFA only. Headquarters reads every organization and changes no stock.
- Received and distributed are ledger sums per category and unit of measure. Unlike units are never added.
- Burn rate = units distributed in the last 48 hours / 48, per item and site. Hours of cover = on hand / burn rate, "No recent use" when nothing went out.
- "Household visits", never "households served". Voided checkouts are excluded.
- Opening one partner, creating a report and downloading one are each audited.
- Exports name only public sites (`docs/03-access-matrix.md`: restricted sites are never exported). People reached is shown, on screen and in reports, only from 10 or more visits with a size.
- Volunteer hours and gift values are Phase 5: absent, not zero.

## Where the design left a choice

| Question | Built | Why |
|---|---|---|
| `issued_documents` belongs to the design's hours-and-gifts migration, and points to `donations` | Created now without `donation_id`; Phase 5 adds that column | Situation reports need the table; `donations` does not exist yet |
| Does "on hand" include expired stock? | No. Expired is its own column; the two add up to the ledger | The counter and Inventory page already work this way, and expired stock is not cover |
| A void made today of last week's checkout | Removed from the day it was handed out, not from today | Otherwise the burn rate would drop for goods that were never going out today |
| Does the event filter change burn rate and cover? | No, only received, handed out and visits | Stock belongs to an organization, not a disaster; a filtered burn rate would promise too much cover |
| "Inventory health" with several sites | Item is above its alert level and no site is under 48 hours | One full warehouse should not hide an empty counter |
| `Case` and `case` | One unit | Units are typed by hand. `case` and `cases` stay apart: nothing guesses |
| Where does the CSV download live? | `GET /api/documents/:id?format=csv` | The design has one route per document |
| Which partners are compared | Organizations that keep stock here | One without items has nothing to compare |
| Verification code | Stored, not printed | `/verify` is Phase 5 |

## Review focus

1. A voided checkout, an offline shortfall and a voided shortfall: distributed, visits and on hand all still equal the ledger.
2. An organization's item named `=HYPERLINK(...)` reaches the CSV as text.
3. A double click on "Create report" makes one report.
4. Links to a partner page are not prefetched, so the audit log shows only real visits; the 30-second refresh does not run there.
5. Checkouts landing while the dashboard loads: totals and partner rows still agree with each other.

## Tasks

### 1. Migration `db/migrations/0028_headquarters.sql`
- [x] `issued_documents` with a headquarters-only read policy; inventory read policies ask for the administrator role once per query instead of once per row (same rule; 0.2 s instead of 17 s over 100,000 ledger rows).

### 2. `src/server/modules/metrics.ts`, `src/lib/metrics.ts`, `tests/metrics.test.ts`
- `getMetrics(db, userId, { event?: "all" | "none" | uuid, org?: uuid }): Promise<Metrics>`
- [x] Tests: totals equal the raw ledger; units kept apart; burn, cover and "no recent use"; voids; event filter; only administrators, MFA; row-level security; drill-in audited; consistent under simultaneous checkouts on real PostgreSQL.

### 3. Pages and route: `/admin/metrics`, `/admin/metrics/orgs/[orgId]`, `GET /api/admin/metrics?event=&org=`
- [x] Refresh every 30 seconds on the main page while it is visible, with a switch to stop it.

### 4. Situation reports: `src/lib/csv.ts` (`toCsv`), `src/server/sitrep-pdf.ts`, `src/server/modules/sitreps.ts`, `/admin/sitreps`, `GET /api/documents/[id]`, `tests/sitreps.test.ts`
- `createSitrep(db, store, userId, { id, event, signerTitle })`, `listSitreps(db, userId)`, `readDocument(db, store, userId, id, "pdf" | "csv")`
- [x] Tests: numbers frozen; retry and simultaneous retry make one; formula injection; restricted sites unnamed; tagged PDF; other users refused; audits.

### 5. Verify
- [x] Types, lint on touched files, full tests, race tests on real PostgreSQL, production build, browser walkthrough on a throwaway database; access matrix and runbook updated.

UI: the checklist in [2026-12-23-inventory-and-counter.md](2026-12-23-inventory-and-counter.md) applies; the nearest pages are Inventory (filter, lists, badges) and Admin → Events (frame, back link, access gate). No page uses a table, so comparisons are lists with labelled values, which also fit 375 px.
