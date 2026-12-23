# D. Role / Permission and Data Visibility Matrix

## Roles

| Role | How obtained | Scope |
|---|---|---|
| Public visitor | none | — |
| Pending org representative | registers + confirms email | own org (read) |
| Org VIEWER / EDITOR / ORG_ADMIN | membership in an **APPROVED** org | own org |
| AUTHORIZED_RESPONDER | `role_assignments`, granted by platform admin (SOP-010) | **required** `scope_area` polygon, optional `org_id`, optional expiry |
| ROAD_VERIFIER | `role_assignments` | road reports (Phase 5) |
| PLATFORM_ADMIN (the Crisis Compass **Executive Administrator**) | `role_assignments` (CLI bootstrap, then admin grant) | platform; MFA required in production |
| County administrator | `county_admin_assignments`, granted by an executive at `/admin/counties` (reason required, optional expiry, revocable, audited) | **only the assigned counties**: profile review for organizations serving them, and their own assignment list. Expired/revoked grants carry no access; MFA required in production |
| SECURITY_ADMIN | `role_assignments` | revocations, audit (Phase 6–7) |

Verification (org status) and operational authority (responder role) are independent: an approved nonprofit does **not** see responder-only logistics unless a member also holds a scoped responder assignment.

## Trading Post and messaging (migrations 0020–0022; tested in `tests/trading-post.test.ts`, `tests/messaging.test.ts`, `tests/realtime.test.ts`)

Trading Post: only active NONPROFIT organizations; ORG_ADMIN/EDITOR act, VIEWER reads; never public. Messaging: conversations belong to organizations; members read, ORG_ADMIN/EDITOR post; direct conversations only between two active VENDOR organizations; platform administrators have no read access. Full matrices: [design](superpowers/specs/2026-12-08-trading-post-and-messaging-design.md#access-matrix).

## Team and inventory (migration 0026; tested in `tests/team.test.ts`, `tests/inventory.test.ts`, `tests/inventory-imports.test.ts`)

Stock access is a grant (`org_inventory_grants`), separate from the member's role, given by an ORG_ADMIN at `/dashboard/orgs/[orgId]/team`.

| Viewer | Team and invitations | Items and on-hand | Hand out | Checkouts | Receive, count, write off, move, import, full ledger |
|---|---|---|---|---|---|
| ORG_ADMIN of an approved organization, no grant | manage | ❌ (may grant themselves access) | ❌ | ❌ | ❌ |
| Member with COUNTER | ❌ | ✅ | ✅ | own; undo within 15 minutes | ❌ |
| Member with MANAGER | ❌ | ✅ | ✅ | all; void any time, with a reason | ✅ |
| Member without a grant | ❌ | ❌ | ❌ | ❌ | ❌ |
| Any other organization, public | ❌ | ❌ | ❌ | ❌ | ❌ |
| PLATFORM_ADMIN | ❌ | totals and cover at `/admin/metrics`; rows by database policy only | ❌ | rows by database policy only | rows by database policy only |

Balances change only through `inventory_transactions`, which nobody can edit or delete. Suspending the organization, ending the membership or revoking the grant ends access at the next request. A checkout stores household size and ZIP at most.

### Checkouts made offline (migration 0027; tested in `tests/offline-checkouts.test.ts`, `tests/offline-queue.test.ts`)

| Viewer | Send checkouts kept on a device | See what needs review | Accept or decline a checkout older than 72 hours, mark a shortfall checked |
|---|---|---|---|
| Member with COUNTER | only the ones they recorded | ❌ | ❌ |
| Member with MANAGER | only the ones they recorded | ✅ | ✅ |
| PLATFORM_ADMIN | ❌ | rows by database policy only; no screen | ❌ |
| Everyone else | ❌ | ❌ | ❌ |

A checkout is recorded under the person who made it, also when a manager accepts it later. If access ended before a device reconnected, its checkouts stay on the device and are not recorded.

The device keeps the counter page and last known stock until nobody is signed in there, and unsent checkouts until they are sent. Neither holds names of people receiving aid.

## Headquarters picture and situation reports (migration 0028; tested in `tests/metrics.test.ts`, `tests/sitreps.test.ts`)

| Viewer | `/admin/metrics`, `GET /api/admin/metrics` | One partner, `/admin/metrics/orgs/[orgId]` | Situation reports: create, list, download |
|---|---|---|---|
| PLATFORM_ADMIN with MFA | read | read; every view is audited (`METRICS_ORG_VIEWED`) | ✅; audited (`SITREP_CREATED`, `SITREP_DOWNLOADED`) |
| Everyone else, including county administrators and the organizations themselves | ❌ | ❌ | ❌ |

Headquarters changes no stock. A report leaves the platform, so it never names a site that isn't public, and it shows people reached only as one total. There and on the dashboard, people reached needs 10 or more visits that gave a household size. CSV cells that a spreadsheet would run as a formula are exported as text.

## Email confirmation (tested in `tests/email-verification.test.ts`)

Public sign-up emails a link that works once, for 3 days, and only for the signed-in account it was made for. Opening it changes nothing until the person presses the button. An unconfirmed account keeps full use of the site and sees a reminder. Staff who join by invitation are confirmed by accepting it.

## Offers sent to an organization (migration 0017; tested in `tests/giving-db.test.ts`, `tests/org-offers.test.ts`)

| Viewer | Offer and giver contact details | May act |
|---|---|---|
| Anonymous / public | ❌ | submit only |
| ORG_ADMIN or EDITOR of the receiving organization, while it is eligible (approved, publishing, approved profile, directory consent) | ✅ | accept, schedule, complete, decline (reason), cancel (reason), notes |
| VIEWER of the receiving organization | ❌ | — |
| Any other organization | ❌ | — |
| County administrator of a county the organization serves, or of the giver's county | ✅ | return to central triage (detaches the organization), cancel, notes |
| Executive (PLATFORM_ADMIN) | ✅ | same as county administrator |

A directed offer requires the giver's consent to share their details with that organization. When the organization stops being eligible, its members lose access immediately; administrators keep it. The organization's "Give money" link is public only while an administrator has approved it.

## Site and resource visibility (enforced by RLS + views; tested in `tests/visibility.test.ts`)

| Viewer ↓ / Record visibility → | PUBLIC | ORGANIZATION_NETWORK | AUTHORIZED_RESPONDERS | PRIVATE_ORGANIZATION |
|---|---|---|---|---|
| Anonymous | ✅ | ❌ | ❌ | ❌ |
| Signed in, no approved org | ✅ | ❌ | ❌ | ❌ |
| Member of pending/suspended org | ✅ | ❌ | ❌ | ❌ (own org's: ✅ read) |
| Member of another approved org | ✅ | ✅ (unless `site_access_policies` allow-list excludes them) | ❌ | ❌ |
| Authorized responder | ✅ | only if also approved-org member | ✅ **inside scope_area** (and scope org) | ❌ |
| Owning org (any active role) | ✅ | ✅ | ✅ | ✅ (incl. archived) |
| Platform admin | ✅ | ✅ | ✅ | ✅ |

Additional rules: archived sites/resources and sites of suspended or unapproved orgs are invisible to everyone except the owning org and platform admins. A resource is visible only if its site is visible **and** its own level admits the viewer; a resource may never be more visible than its site (DB trigger).

## Contacts (public Black Book) and photos

| Data | Anonymous | Signed-in (any) | Owning org | Platform admin |
|---|---|---|---|---|
| Contacts entry (name, service types, description, **public** phone/email, website) of an APPROVED, non-suspended org **that consented** | ✅ | ✅ | ✅ | ✅ |
| Same org without consent, or pending/suspended | ❌ | ❌ | ✅ (profile page) | ✅ |
| Org sign-in / contact email, registration notes | ❌ | ❌ | ❌ (not shown in UI) | ✅ (review queue) |
| Restricted contacts (`directory_contacts` non-public) | ❌ | Phase 4, by role/policy | Phase 4 | ✅ |
| Site photo | same rule as the site (public site → anyone; restricted site → authorized viewers only) | | ✅ | ✅ |

Consent is recorded (`directory_consent_at`, `directory_consent_by`) and withdrawal removes the listing immediately (tested). Only an ORG_ADMIN can change consent or public contact details; only a platform admin can set or change the account's main service type.

## Actions

| Action | Public | Pending rep | Org VIEWER | Org EDITOR | ORG_ADMIN | Responder | Platform admin |
|---|---|---|---|---|---|---|---|
| Browse public map/list/search | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Register organization | ✅ | — | — | — | — | — | — |
| Create/edit/archive own org's sites & resources | ❌ | ❌ | ❌ | ✅ | ✅ | ❌ | ✅ (moderation; edit) |
| Update availability / confirm | ❌ | ❌ | ❌ | ✅ | ✅ | ❌ | ✅ |
| View own org's change history | ❌ | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ |
| Approve / reject / suspend / reinstate orgs | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| Set / change account service type (map legend) | ❌ | request only | ❌ | ❌ | ❌ | ❌ | ✅ (required to approve) |
| Edit public profile + Contacts consent | ❌ | ✅ (ORG_ADMIN) | ❌ | ❌ | ✅ | ❌ | — |
| Upload / replace / remove site photo | ❌ | ❌ | ❌ | ✅ | ✅ | ❌ | — |
| Read / search public Contacts | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Grant platform/responder roles | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | CLI now; UI Phase 6 |
| Invite/revoke staff | ❌ | ❌ | ❌ | ❌ | Phase 4 | ❌ | ✅ |

## Learning library, referrals and routing rules

| Action | Public | Org VIEWER | Org EDITOR / ORG_ADMIN | County admin | Platform admin |
|---|---|---|---|---|---|
| Read published videos and articles | ✅ | ✅ | ✅ | ✅ | ✅ |
| Read unpublished ones and review notes | ❌ | ❌ (no screen; the database would allow own org) | own org | own | ✅ |
| Add or change one (goes to review) | ❌ | ❌ | own org | own | ✅ (published directly) |
| Approve, return, archive | ❌ | ❌ | ❌ | ❌ | ✅ |
| List and open requests referred to the org, with the person's consent | ❌ | own org | own org | own counties | ✅ |
| Accept, complete or return a referred request (a reason is required to return) | ❌ | own org | own org | own counties | ✅ |
| See and change routing rules | ❌ | ❌ | ❌ | own counties | ✅ |

An organization sees a referred request only while it is referred, in progress or completed. After it is returned, it is gone from their list. Every opening is audited. Items of a suspended organization leave the public library.

## Data classification

| Class | Examples | Handling |
|---|---|---|
| **Public** | Public site name/location/address/hours/public phone, public resources and status, org display name | May be cached (10 s) and indexed |
| **Network-restricted** | ORGANIZATION_NETWORK sites | Authenticated only; `no-store`; never in public views |
| **Operationally sensitive** | AUTHORIZED_RESPONDERS sites, restricted equipment/fuel, staging yards | Scoped responders only; never exported; never in search suggestions for others |
| **Private org** | PRIVATE_ORGANIZATION sites, history, before/after snapshots | Owning org + admins |
| **Personal (PII)** | user emails, names, org contact email, registration notes, session/token hashes, IPs | Never in public payloads; `contact_email` not granted to `ics_app`; IPs used only in memory for rate limiting; not logged |
| **Security** | session tokens, magic-link tokens | Stored only as SHA-256 hashes; httpOnly cookies |
| **Prohibited (until decided)** | individual requests for help, people needing help, beneficiary data | Not collected. No tables exist for them. The Crisis Compass brief proposes collecting assistance applications; this stays prohibited until the decision and prerequisites in [09](09-crisis-compass-upgrade-plan.md) section 3 are resolved. |
