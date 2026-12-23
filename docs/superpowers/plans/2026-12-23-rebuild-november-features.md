# Rebuild the November Features Implementation Plan

> **For agentic workers:** built natively in one session, without a second approval round, at the owner's request. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Bring three features that exist only on the old branch `crisis-compass-assistance-ui` (tip `9ada5f0`) onto today's code: the learning library, the nonprofit referral screens and routing-rule administration. Then the old branch can go.

**Architecture:** Learning items live in one table that request roles only read through row-level security; the public reads a view. Referrals and routing rules already have a tested server side (migration `0010`, `assistance.ts`); they get screens, and a provider that hands a request back must say why.

**Tech stack:** Next.js 16, React 19, PostgreSQL/PGlite, Zod 4, Vitest. No new dependency.

**Not included:** the event task board. The owner chose on 2026-12-23 to keep the decision in [the events design](../specs/2026-11-15-events-and-projects-design.md) not to build it. The old dashboards and commitments pages are also left out; the Headquarters picture (Phase 4) covers those numbers.

## Global constraints

- Migration `0028_learning.sql`; merged migrations are not edited. Later phases take the next free numbers.
- Only YouTube video. The database keeps the 11-character id, never a link or markup; articles are plain text.
- Nothing is public before an executive administrator publishes it. Items of a suspended organization are not public.
- Email about a request never says who the person is or what happened to them.
- Works at 375 px and with a keyboard.

## Changed from the old branch, and why

- Only editors and administrators of an organization add or change its items, and only while they belong to it. Before, a person who had left could still edit, and so unpublish, an item.
- An item carries a revision. A review decision or an edit made on an older revision is refused, so nobody publishes text they have not read.
- An executive's fix to a rejected item returns it to the queue instead of leaving it stuck.
- Referrals are listed per organization, at `/dashboard/orgs/<id>/referrals`, like offers.
- A county administrator can choose the provider when referring. Before, a referral needed a matching rule.
- A routing rule's ZIP must be in its county, or it would never match.

## Tasks

- [x] **1. Learning library, database and server.** `db/migrations/0028_learning.sql`, `src/lib/youtube.ts`, `src/server/modules/learning.ts`, `tests/learning.test.ts`.
- [x] **2. Learning screens.** `/learn`, `/learn/<id>`, `/dashboard/learning`, `/dashboard/learning/<id>`, `/admin/learning`; `frame-src https://www.youtube-nocookie.com` in `next.config.ts`; links in the menu, dashboard and administration page.
- [x] **3. Referrals.** `listOrgReferrals`, the reason and county email on return in `transitionApplication`, `/dashboard/orgs/<id>/referrals`, the provider's form and the county's provider choice on the request page; `tests/referrals.test.ts`.
- [x] **4. Routing rules.** `listProviderOrgs`, the ZIP check, `/admin/routing`.
- [x] **5. Docs and checks.** Access matrix, sitemap, gap analysis, README; typecheck, lint, full tests, production build, browser walkthrough on a throwaway database.
