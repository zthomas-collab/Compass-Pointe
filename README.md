# Crisis Compass

**Disaster-recovery resource logistics, nonprofit coordination, and community assistance platform by Hiraeth Ventures.**  
*(Formerly HopeGrid · Repository: `ICS-LAS`)*

Crisis Compass is a mobile-first web platform and live map that shows where disaster-recovery resources are staged, whether they are currently available, who operates them, how to reach them, and when that information was last confirmed—while keeping sensitive operational sites restricted to authorized personnel.

> **What Crisis Compass is not:** Crisis Compass is **not** a CRM, case-management system, emergency-dispatch tool, or payment processor. The map tracks **resources** (and, in upcoming phases, road conditions)—never individual people or requests for help. In-kind donations are coordinated directly between givers and organizations with no money handled on the platform.

---

## Core Capabilities

### 1. Public Resource Map & Directory
- **Live MapLibre Map:** Clustering, text search, category filters, "near me" geolocation, list view, and an accessible full map key (axe: 0 violations).
- **Freshness & Trust Indicators:** Color-coded markers with icons and status text driven by admin-confirmed service types (supplies, water, food, shelter, healthcare, FEMA/disaster case management, etc.). Automatically flags stale data as **"Unconfirmed"** after each category's freshness interval.
- **Public Contacts (`/contacts`):** Opt-in directory ("Black Book") of verified organizations searchable by name, description, service type, and ZIP code + radius—no sign-in required.
- **Organization Profiles (`/orgs/<id>`):** Public pages featuring logos, websites, social links, counties served, accepted in-kind donations, and admin-approved external "Give money" links.
- **Media Safety:** Supports one photo per staging location, automatically re-encoded with GPS/EXIF metadata stripped, restricted to the same visibility scope as the site itself.

### 2. Disaster Events & Project Coordination
- **Disaster Events (`/events`, `/events/<slug>`):** Executives define disaster areas by county (optionally narrowed to specific ZIP codes) and manage their lifecycle: `DRAFT` → `ACTIVE` → `RECOVERY` → `CLOSED`. Drafts are hidden at the database level; closed events remain public as archives.
- **Need-Based Projects (`/volunteer/projects`):** Approved organizations post local projects with volunteer roles, shifts (in Eastern Time), slot counts, and urgency levels. County Administrators or Executives review and approve submissions before publication; editing a published project automatically returns it for review. Exact site addresses remain private.
- **Dynamic Event–Project Links:** Organizations attach projects to matching disaster events. Links are re-validated on every read so projects that move out of the area, pause, return to review, or belong to a suspended org drop off immediately. Administrators can detach misaligned projects without override.

### 3. Volunteer & Donate Hub (`/volunteer`)
- **Unified Entry Point:** One front door featuring ZIP search, urgent open shifts, section sub-navigation, and breadcrumbs.
- **Account-Free Volunteer Sign-Up:** Volunteers claim open role slots with no account required. Spots are held for 24 hours and confirmed or canceled via explicit actions on an emailed private link. Database-level locking prevents overbooking under concurrent traffic. Confirmed volunteers unlock exact addresses and instructions; owning organizations, County Administrators, and Executives access the roster and mark attendance.
- **In-Kind Giving (`/volunteer/donate`):** Guided chooser for donating supplies, equipment, space, or skills directly to organizations working an event. Organizations manage incoming offers (accept, schedule, complete, decline) from `/dashboard/orgs/<id>/offers`, triggering email notifications to givers. County Administrators can return offers to central triage.

### 4. Security, Roles & Visibility Enforcement
- **Multi-Layer Enforcement:** Four visibility levels enforced directly in **PostgreSQL** (roles, Row-Level Security, public read-model views, and triggers) as well as in application services.
- **Role Scoping:** Platform Executives, County Administrators (scoped strictly to assigned counties), Organization Editors, and a new `VENDOR` account type (for backend messaging/trading).
- **Auditability:** Append-only history and audit logs for staging sites, resources, availability updates, and administrative actions.

---

## Project Status

> **⚠️ Not Production-Ready:** Authentication currently uses a development adapter, email delivery is queued locally at `/dev/outbox` (no outbound email leaves the machine yet), and the basemap relies on a free no-SLA provider. See *Assumptions & Risks* for details.

### Completed
| Area | Summary |
| :--- | :--- |
| **Foundation (Phase 1)** | Configurable branding (`src/config/brand.ts`, `BRAND_*` env vars), County Administrator role, org profiles with admin hide/approve workflow (`/orgs/<id>`). |
| **Original Vertical Slice** | Email/password auth adapter, SOP-001 verification, SOP-012 suspension/reinstatement, staging site & resource CRUD, RLS visibility, MapLibre map, photo EXIF stripping, `/contacts` directory. |
| **Events (Stage 1)** | County/ZIP-scoped disaster events with `DRAFT → ACTIVE → RECOVERY → CLOSED` workflow at `/admin/events`. |
| **Projects (Stage 2)** | Org-managed volunteer projects and shifts with admin approval at `/admin/projects` and public ZIP/radius search. |
| **Volunteer Sign-Up (Stage 3)** | Account-free sign-ups, 24-hour holds, concurrency-safe slot counts, confirmation/cancel flow, org attendance rosters. |
| **Event–Project Links (Stage 4)** | Area-validated links between projects and events; live Needs list on event pages; admin detach override. |
| **Volunteer & Donate Hub** | Unified `/volunteer` hub, guided in-kind chooser (`/volunteer/donate`), permanent redirects from `/projects` → `/volunteer/projects`. |
| **Give to Organizations** | Direct in-kind offers with `/dashboard/orgs/<id>/offers` workflow, admin-approved external donation links, event *Who's helping* section (*Migration 0017*). |

### In Progress & Planned
- 🚧 **Trading Post & Messaging (Backend Done, UI Pending):** Verified nonprofits can list, claim, and trade surplus resources with DB-enforced state machines. Includes org-to-org, vendor-to-vendor, and trade messaging with unread counts, read receipts, typing indicators, and presence via Server-Sent Events + PostgreSQL `LISTEN/NOTIFY` (*Migrations 0020–0022*).
- ⏳ **Stage 5 — Event–Project Suggestions:** Geographic auto-proposals confirmed by a human reviewer.
- ⏳ **Stage 6 — Goods Needs & Pledges:** Structured goods requests with public pledging.
- ⏳ **Platform Hardening:** Road condition reports, restricted (authorized-only) contacts, operational dashboards, background notification worker, and managed auth/MFA (see Milestones / M4 email provider).

---

## Testing & Verification

The repository includes **343 automated tests** running against real **PostgreSQL 18 + PostGIS 3.6 (PGlite)**, plus an additional real-PostgreSQL concurrency test that executes when `DATABASE_URL` is configured (verifying zero overbooking on simultaneous volunteer sign-ups).

---

## Key Routes

| Route | Purpose |
| :--- | :--- |
| `/` | Public live resource map and list view |
| `/events`, `/events/<slug>` | Active, recovery, and archived disaster events with local help & Needs |
| `/volunteer` | Unified volunteer & in-kind donate hub |
| `/volunteer/projects` | Searchable list of open volunteer projects & shifts *(redirects from `/projects`)* |
| `/volunteer/donate` | Guided in-kind donation chooser |
| `/contacts` | Public directory of opt-in verified organizations |
| `/orgs/<id>` | Public organization profile and external giving links |
| `/dashboard/orgs/<id>/projects` | Organization project and roster management |
| `/dashboard/orgs/<id>/offers` | Incoming in-kind offer management |
| `/admin/events`, `/admin/projects`, `/admin/profiles` | Executive & County Administrator moderation workflows |
| `/dev/outbox` | Local email queue (development only) |

---

## Documentation Index

- **Upgrade Plan:** `09-crisis-compass-upgrade-plan`
- **Gap Analysis & Remaining Work:** `docs/10-gap-analysis.md`
- **Design Docs:** Events & Projects · Volunteer Hub · Give to Organizations · Trading Post & Messaging
- **Operations & Risk:** SOP-001 (Verification) · SOP-012 (Suspension/Reinstatement) · Milestones · Assumptions & Risks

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
