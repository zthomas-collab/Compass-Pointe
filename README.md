# Crisis Compass

*Crisis Compass (formerly HopeGrid; repository: ICS-LAS) is the Hiraeth Ventures resource logistics, nonprofit coordination and community assistance platform. The upgrade is delivered in phases: see [09-crisis-compass-upgrade-plan](docs/09-crisis-compass-upgrade-plan.md).*

Mobile-first map that shows **where disaster-recovery resources are staged, whether they are available, who runs them, how to reach them, and when that was last confirmed** — while keeping sensitive operational sites restricted.

Not a CRM, case-management or emergency-dispatch system. The map shows resources (and, later, road conditions) only — never people or requests for help.

## Crisis Compass upgrade

- ✅ **Phase 1 (foundation):** configurable Crisis Compass branding and theme (`src/config/brand.ts`, `BRAND_*` env vars), County Administrator role scoped to assigned counties, organization profiles with logo, website, social links and counties served, administrator approval/hide of public profiles, public profile pages at `/orgs/<id>`
- ✅ **Events (disaster areas), stage 1:** executives create events made of counties (optionally narrowed to ZIPs) and move them DRAFT → ACTIVE → RECOVERY → CLOSED at `/admin/events`; the public browses `/events` and `/events/<slug>`, where each event lists the **help** (public resource sites) inside its area. Drafts are hidden at the database level; closed events stay public as an archive. Design: [events and projects](docs/superpowers/specs/2026-11-15-events-and-projects-design.md).
- ✅ **Projects with people needs, stage 2:** approved organizations post local, need-based projects made of volunteer roles (shifts, slots, urgency) from their dashboard (`/dashboard/orgs/<id>/projects`); a county administrator or executive approves them at `/admin/projects`; the public searches `/projects` by text, ZIP + radius and county. Editing a published project sends it back for review. The exact address is private and never public. Shift times are entered and shown in Eastern Time. Volunteer sign-up, filled counts and goods needs come in later stages.
- ✅ **Volunteer sign-up, stage 3:** the public signs up for a project role with no account. The spot is held for 24 hours and an emailed private link confirms or cancels it (opening the link only shows the sign-up; confirm and cancel are explicit button presses). Slots can never be overbooked, even under simultaneous sign-ups, and public pages show real spots left. The organization sees a roster (name, email, phone) and marks attendance; only the owning org's editors, the county's administrators and executives can see it. The exact address and volunteer instructions appear only to a confirmed volunteer. Real delivery of the confirmation email needs the email provider (see M4); until then it queues at `/dev/outbox`.
- ✅ **Event–project links, stage 4:** a project's organization attaches it to an event whose area contains it (the project's county, or its ZIP when the event is narrowed to ZIPs) from the project editor; county administrators and executives can remove one that does not belong, and the organization cannot undo an administrator's removal. The event page now lists the real **Needs**: open projects with their volunteer roles and spots left, urgent ones first. A link is re-checked every time it is read, so a project that moves outside the area, goes back to review, is paused, or belongs to a suspended organization drops off immediately. Closed events show no Needs list. A project page shows which events it belongs to.
- ✅ **Volunteer & donate hub:** one front door at `/volunteer` ("How do you want to help?") with a ZIP search and the shifts needed now, a guided donate chooser at `/volunteer/donate` (pick what you are giving, then a short form with it preselected), and a section sub-navigation with breadcrumbs. The shift list and shift pages moved under it (`/volunteer/projects`), and the old `/projects` links redirect permanently with the search kept. "Donate" means in-kind (supplies, equipment, space, skills); there is no payment handling. Design: [volunteer hub](docs/superpowers/specs/2026-11-15-volunteer-hub-design.md).
- ✅ **Give to organizations:** a giver picks an organization working the disaster and sends it an in-kind offer, which that organization accepts, schedules, completes or declines from a new **Offers** tab (`/dashboard/orgs/<id>/offers`); the giver is emailed when it is accepted or declined. Organizations list the kinds of giving they accept and may publish a **"Give money" link** to their own donation page, shown only after an administrator approves it at `/admin/profiles` (any change sends it back for approval). Event pages gain a **Who's helping** section; organization and project pages gain the same actions. Administrators of the counties an organization serves can return an offer to central triage, which detaches it from the organization. The platform still handles no money. Migration `0017`. Design: [give to organizations](docs/superpowers/specs/2026-11-18-give-to-organizations-design.md).
- 🚧 **Trading Post and messaging (backend done, no UI yet):** verified nonprofits list surplus resources and claim or trade for each other's (listing and proposal state machines enforced in the database; accepting a request opens a conversation). Organization-to-organization messaging, vendor-to-vendor (new `VENDOR` account type) and for trades, with unread counts, read receipts, typing and presence over Server-Sent Events, fanned out across instances with PostgreSQL LISTEN/NOTIFY. Migrations `0020`–`0022`. Design: [Trading Post and messaging](docs/superpowers/specs/2026-12-08-trading-post-and-messaging-design.md).
- ⏳ **Next stages:** event-project **suggestions** (stage 5, geography proposes and a person confirms) and goods needs with pledges (stage 6); see the design's delivery stages in [the design doc](docs/superpowers/specs/2026-11-15-events-and-projects-design.md) and `docs/10-gap-analysis.md` for what remains.

## Status of the original vertical slice

First vertical slice (Phases 0–2 + part of 3):

- ✅ One "For organizations" page with **Sign in** and **Register** tabs; email + password sign-in; registration (signed in at once, no email step) → platform-admin verification (SOP-001) → suspension/reinstatement (SOP-012)
- ✅ Staging site and resource CRUD with four visibility levels, one-tap availability updates, corrections, append-only history and audit log
- ✅ Visibility enforced in PostgreSQL (roles, RLS, public read-model views, triggers) and in services
- ✅ Public MapLibre map with clustering, filters, text search, "near me", list view, stale-data banner, freshness ("Unconfirmed" after the category interval)
- ✅ Account service types (supplies, water, food, shelter, FEMA/disaster case management, healthcare, …) — admin-confirmed at approval — drive marker colors, short codes and a filterable **map legend**
- ✅ One photo per location (re-encoded, GPS/EXIF stripped), shown to exactly the people who can see the location
- ✅ Public **Contacts** at `/contacts` (the spec's Black Book): approved organizations that opted in, searchable by name, description, type and ZIP code with a radius filter — no sign-in
- ✅ Brand palette, status colors with icons + text, full map key (axe: 0 violations); brand now configurable (see above)
- ✅ 343 automated tests (plus one real-PostgreSQL concurrency test that runs when DATABASE_URL is set) against real PostgreSQL 18 + PostGIS 3.6 (PGlite)
- ⏳ Road reports, restricted (authorized-only) contacts, dashboards, notification worker, managed auth/MFA — see [milestones](docs/05-milestones-acceptance.md)

**Not production-ready.** Authentication is a development adapter, no email leaves the machine, and the basemap is a free no-SLA provider. See [assumptions & risks](docs/01-assumptions-risks.md).

## Quick start

```bash
npm install
npm run db:seed
OWNER_ADMIN_PASSWORD='choose-a-password' npm run dev
```
Open http://localhost:3000. Optional: load ZIP centroids for Contacts radius search with `npm run zips:import -- <Census ZCTA gazetteer .txt>`. Sign in at http://localhost:3000/signin with email and password. The built-in owner (`src/server/owner-admin.ts`) is a full admin and signs in with `OWNER_ADMIN_PASSWORD` (put it in `.env.local`); set anyone else's password with `npm run password:set -- <email> "<password>"`. Emails the app would send (approvals, volunteer confirmations) appear at http://localhost:3000/dev/outbox. All seeded records are labelled **[SYNTHETIC]**.

## Documentation

| Doc | Contents |
|---|---|
| [00-PRD](docs/00-PRD.md) | Product requirements |
| [01-assumptions-risks](docs/01-assumptions-risks.md) | Assumptions, missing inputs, top risks |
| [02-architecture](docs/02-architecture.md) | Architecture diagram, ERD, read models |
| [03-access-matrix](docs/03-access-matrix.md) | Roles, visibility matrix, data classification |
| [04-journeys-sitemap](docs/04-journeys-sitemap.md) | User journeys, sitemap |
| [05-milestones-acceptance](docs/05-milestones-acceptance.md) | Phases, acceptance evidence, measured performance |
| [06-threat-model](docs/06-threat-model.md) | Threats and controls |
| [07-systems-audit](docs/07-systems-audit.md) | Readiness audit: public help-finding and nonprofit onboarding |
| [08-brand-and-color](docs/08-brand-and-color.md) | Crisis Compass Carolinas brand, palette, calls to action, status colors, map key, contrast |
| [09-crisis-compass-upgrade-plan](docs/09-crisis-compass-upgrade-plan.md) | Crisis Compass audit, role matrix, schema plan, phases, Phase 1 deployment |
| [adr/](docs/adr/README.md) | Architecture decisions |
| [sop/SOPs](docs/sop/SOPs.md) | Administrator procedures |
| [runbook](docs/runbook.md) | Config, deploy, rollback, backup/restore |

## Layout

```
db/migrations/        SQL migrations (schema, RLS, views, SOP catalogue)
src/server/db/        drivers (pg / PGlite), migrations runner, execution contexts
src/server/modules/   identity, organizations, sites, map
src/app/              pages, server actions, /api/map/*
src/components/       map, forms, status badges
tests/                Vitest suites (real PostGIS)
scripts/              CLI (migrate, seed, admin grant) and viewport benchmark
```
