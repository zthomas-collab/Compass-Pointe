# Crisis Compass

**Real-time disaster-recovery resource logistics, nonprofit coordination, and community assistance.**  
*By Hiraeth Ventures (formerly HopeGrid · Repository: `ICS-LAS`)*

---

## What It Does

Crisis Compass is a **mobile-first web platform and live map** that connects disaster-affected communities, verified nonprofits, and volunteers around one shared, trustworthy source of truth.

It tracks **resources, not people**: showing where aid is staged, whether it is currently open and available, who operates it, how to reach them, and **when that status was last confirmed**—while keeping sensitive operational sites restricted to authorized personnel.

> **What Crisis Compass is *not*:** It is not a CRM, case-management tool, emergency-dispatch system, or payment processor. No individual requests for help are mapped, and no money is handled on the platform.

---

## The Problem It Solves

After a disaster, communities rarely lack willingness to help—they lack **reliable, current, and safe coordination**:

* **Stale, scattered information:** Supplies, water, food, shelter, and healthcare locations are buried across spreadsheets and social media posts. Survivors waste critical time traveling to closed or empty sites.
* **Privacy & operational risks:** Posting exact staging addresses, volunteer locations, or unstripped site photos publicly can endanger both responders and residents.
* **Volunteer & donation chaos:** Nonprofits struggle to fill shifts without overbooking, keep local projects aligned with shifting disaster boundaries, or triage incoming in-kind donations without duplicating effort.

---

## Key Features

### 1. Live Public Resource Map & Directory (`/`)
* **Interactive MapLibre Map:** Clustering, text search, category filters, "near me" geolocation, list view, and an accessible full map key (`axe`: 0 violations).
* **Freshness & Trust Indicators:** Color-coded markers driven by admin-confirmed service types (water, food, supplies, shelter, healthcare, FEMA/disaster case management). Entries automatically flip to **"Unconfirmed"** once their category's freshness interval expires.
* **Opt-In Organization Directory (`/contacts`):** Public "Black Book" of verified organizations searchable by name, service type, and ZIP code + radius—no sign-in required.
* **Organization Profiles (`/orgs/<id>`):** Public pages with logos, service areas, accepted in-kind donations, and admin-approved external giving links.
* **Built-In Media Safety:** One photo per staging location, automatically re-encoded with **GPS/EXIF metadata stripped**, inheriting the visibility rules of its site.

### 2. Disaster Events & Need-Based Projects (`/events`, `/volunteer/projects`)
* **County/ZIP-Scoped Disaster Events:** Executives define disaster zones and manage their lifecycle: `DRAFT → ACTIVE → RECOVERY → CLOSED`. Drafts are hidden at the database level; closed events remain public archives.
* **Moderated Volunteer Projects:** Approved organizations post local projects with roles, shifts (Eastern Time), slot counts, and urgency levels. County Administrators or Executives approve submissions before publication—editing a published project automatically returns it to review. Exact site addresses stay private.
* **Dynamic Event–Project Links:** Links between projects and disaster events are re-validated on every read. If a project pauses, moves out of the disaster area, returns to review, or belongs to a suspended org, it drops off the event page immediately.

### 3. Frictionless Volunteer & Donate Hub (`/volunteer`)
* **Account-Free Volunteer Sign-Up:** Volunteers claim open shift slots with zero account friction. Spots are held for 24 hours and confirmed via a private emailed link. **Database-level locking prevents overbooking** under concurrent traffic, unlocking exact addresses and instructions only after confirmation.
* **Roster & Attendance Management:** Owning organizations, County Administrators, and Executives can view confirmed rosters and mark attendance.
* **Direct In-Kind Giving (`/volunteer/donate`):** Guided chooser for donating supplies, equipment, space, or skills directly to organizations working an event. Orgs triage incoming offers (`accept`, `schedule`, `complete`, `decline`) at `/dashboard/orgs/<id>/offers`, triggering status emails to donors.

### 4. Security, Roles & Visibility Enforcement
* **Database-Level Isolation:** Four visibility levels enforced directly inside **PostgreSQL** (roles, Row-Level Security, read-model views, and triggers) in addition to application-layer checks.
* **Scoped Roles:** Platform Executives, County Administrators (restricted to assigned counties), Organization Editors, and Vendor accounts.
* **Full Auditability:** Append-only history and audit logs tracking staging sites, resources, availability changes, and administrative actions.

---

## Project Status

> ⚠️ **Not Production-Ready:** Currently running with a development auth adapter, local email queue (`/dev/outbox`), and a free no-SLA basemap provider.

### Built & Verified
* Configurable branding, County Admin scoping, and public org profiles.
* End-to-end live MapLibre map, EXIF stripping, RLS visibility, and `/contacts` directory.
* Full Disaster Events (`DRAFT → CLOSED`), moderated Projects, concurrency-safe Volunteer Sign-Up, dynamic Event–Project links, and In-Kind Offers workflow.
* **343 automated tests** running against real PostgreSQL 18 + PostGIS 3.6 (PGlite), plus a live PostgreSQL concurrency test verifying zero double-booking on simultaneous sign-ups.

### In Progress & Planned
* 🚧 **Trading Post & Real-Time Messaging** *(Backend complete, UI pending)*: Surplus resource trading between verified nonprofits with DB-enforced state machines and real-time messaging (SSE + PostgreSQL `LISTEN/NOTIFY`).
* ⏳ **Geographic Auto-Suggestions:** Automatic proposals for linking projects to matching disaster events (human-reviewed).
* ⏳ **Goods Needs & Pledges:** Structured supply requests with public pledging.
* ⏳ **Platform Hardening:** Road condition reporting, restricted authorized-only contacts, background notification worker, and managed auth/MFA.

---

## Key Routes

| Route | Purpose |
| :--- | :--- |
| `/` | Public live resource map & list view |
| `/events`, `/events/<slug>` | Active, recovery, and archived disaster events with linked needs |
| `/volunteer` | Unified volunteer & in-kind donate hub |
| `/volunteer/projects` | Searchable list of open volunteer projects & shifts |
| `/volunteer/donate` | Guided in-kind donation chooser |
| `/contacts` | Opt-in public directory of verified organizations |
| `/learn` | Reviewed videos and articles for the public |
| `/orgs/<id>` | Public organization profile & approved external giving links |
| `/dashboard/orgs/<id>/projects` | Org project & volunteer roster management |
| `/dashboard/orgs/<id>/offers` | Incoming in-kind offer triage dashboard |
| `/dashboard/orgs/<id>/referrals` | Assistance requests a county referred to the organization |
| `/dashboard/learning`, `/admin/learning` | Submit, and review and publish, learning materials |
| `/admin/routing` | Which organization is suggested for new assistance requests |
| `/admin/events`, `/admin/projects`, `/admin/profiles` | Executive & County Administrator moderation workflows |
| `/dev/outbox` | Local email queue (development only) |

---

## Documentation

* **Planning:** [Upgrade Plan](09-crisis-compass-upgrade-plan) · [Gap Analysis](docs/10-gap-analysis.md)
* **Design Docs:** Events & Projects · Volunteer Hub · Give to Organizations · Trading Post & Messaging
* **Operations & Risk:** SOP-001 (Verification) · SOP-012 (Suspension/Reinstatement) · Milestones · Assumptions & Risks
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
