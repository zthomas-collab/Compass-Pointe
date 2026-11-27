# Crisis Compass: GoHighLevel Integration Audit

**Audit date:** 2026-11-26  
**Repository:** [zthomas-collab/Compass-Pointe](https://github.com/zthomas-collab/Compass-Pointe)  
**Audited revision:** `ca82a2f94bece25686129d81688c9d39361f2fa9` (default branch at audit time)  
**Scope:** Read-only inspection of source, schema migrations, configuration examples, and product documentation. No application code was changed.

## Executive Diagnosis

Crisis Compass is a full-stack Next.js application, not a static site or WordPress plugin: production needs a persistent Node.js server, PostgreSQL with PostGIS, email delivery, and private object storage (plus malware scanning for assistance documents). GoHighLevel can host its marketing pages and receive CRM/webhook data, but neither its standard site builder nor its WordPress hosting is a drop-in runtime for this app.

The main integration risk is treating the five user-named “registrations” as equivalent public forms. Organization registration, volunteer sign-up, in-kind offers, and a gated individual assistance application exist; **there is no public event RSVP/registration flow**. Individual assistance contains sensitive personal and narrative data and must never be forwarded wholesale to middleware or GHL.

### Red-team pre-mortem

If the integration failed catastrophically within a year, the likely cause would be a shortcut that moves the app into GHL as though it were a static website, then either loses server-side behavior or exposes applicant data through a broad webhook. A second likely failure is operational: submissions are committed to PostgreSQL while the SMTP notification worker is not running, creating a queue of undelivered confirmations even though the UI reports success. An iframe rollout can also fail silently because the current response policy explicitly prohibits framing.

## 1. Technology Stack and Hosting

| Area | Current implementation | Production requirement / status |
|---|---|---|
| Frontend | Next.js 16.4.6, React 19.2, TypeScript, Tailwind CSS 4, MapLibre GL | Node-rendered app. Pages include server-rendered/dynamic routes and server actions. |
| Backend | Next.js App Router server components, server actions, and route handlers, running on Node.js | Node.js **>=20.19** per `package.json`; persistent server/process compatible with Next.js. No separate Python service is configured. |
| Database | PostgreSQL with PostGIS; `pg` driver in production. PGlite + PGlite PostGIS is the local fallback/test adapter. | Production `DATABASE_URL` is required; migration comments target PostgreSQL 16+ and PostGIS 3.4+. Migrations are SQL files under `db/migrations`. |
| Authentication | First-party custom magic-link/session implementation in `src/server/modules/identity.ts`; database-backed sessions and hashed one-time tokens. Staff MFA is implemented with TOTP support. | No external auth vendor is configured. Production gates expect `AUTH_PROVIDER=magic-link-mfa`, SMTP, and `MFA_ENCRYPTION_KEY`; this is a configured design marker, not evidence of a managed identity provider. |
| Email | Nodemailer over SMTP; a development transport queues but does not deliver. | SMTP URL and authenticated sender are needed. A separate notification worker must run (`npm run notifications:send -- --watch`, or an equivalent scheduled/always-on process). |
| Files | AWS SDK S3-compatible storage for documents/logos; Sharp image processing; ClamAV daemon integration for document scans. | Private S3-compatible bucket, credentials/region/endpoint, and ClamAV service are production dependencies for document upload. |
| Map | MapLibre GL; example config uses OpenFreeMap tiles with no SLA. | Select a licensed/production basemap and configure allowed origins; the app loads map tiles client-side. |
| Deployment artifacts | No Dockerfile, Compose file, static-export config, Vercel config, or Netlify config was found in the audited tree. | Deployment target must support the Next.js Node server, environment secrets, persistent external Postgres, outbound SMTP, S3, and the notification worker. |

### Hosting decision for `app.crisiscompasscarolinas.org`

- **GoHighLevel standard site builder:** appropriate for marketing pages and supported embeds/custom styling. It does not run this repository’s Next.js server actions, Node route handlers, PostgreSQL connection, SQL migrations, or background email worker. A static export is not a fit for the current app.
- **GoHighLevel WordPress hosting:** provides a WordPress site/domain path; it is not a Node.js process host for this Next.js application. WordPress could link to or iframe a separately hosted app, subject to iframe policy changes below.
- **Recommended topology:** keep the existing site builder/WordPress site on the marketing domain if desired, and deploy Crisis Compass to a Node-compatible host on `app.crisiscompasscarolinas.org` with managed PostgreSQL/PostGIS and private S3-compatible storage. Point the app subdomain’s DNS to that service. Link to the app from GHL or embed only the dedicated read-only map route after adding a narrowly scoped framing exception.
- **Static hosting:** not viable for the complete app. There is a public read API, but the map page itself and the rest of the app call server-side Next.js/database functions.

Official HighLevel documentation describes the Website Builder as page composition, custom tracking/CSS, responsive controls, and publish workflow; its WordPress documentation describes connecting domains and SSL for WordPress sites. Those are site publishing/WordPress capabilities, not a Node.js runtime contract: [HighLevel Websites Overview](https://help.gohighlevel.com/support/solutions/articles/155000001633), [HighLevel WordPress domain setup](https://help.gohighlevel.com/support/solutions/articles/155000002547-how-to-add-domains-in-the-wordpress-dashboard).

## 2. Forms and Data Schema

Fields below distinguish human-entered form fields from database-generated/system fields. “Current” reflects the audited source revision, not a proposed CRM schema.

### 2.1 Organization registration

**Flow:** `/signin?tab=register` (the old `/register` route redirects here). Registration is email-confirmed and then reviewed by a platform administrator.

**Human-entered form fields:**

- `displayName` — organization display name
- `legalName` — legal name
- `orgType` — one of `NONPROFIT`, `RESPONSE_ORGANIZATION`, `GOVERNMENT_AGENCY`, `SERVICE_PROVIDER`, `CONTRACTOR`, `COMMUNITY_ORGANIZATION`
- `contactName` — registrant’s name
- `email` — work email; sign-in/platform contact
- `website` — optional
- `primaryServiceType` — one service type
- `additionalServiceTypes[]` — zero or more additional types
- `publicPhone` — optional
- `publicEmail` — optional public address
- `publicPostalCode` — optional 5-digit office ZIP
- `description` — optional public description
- `registrationNotes` — verification evidence/notes (required)
- `directoryConsent` — optional consent to public Contacts listing

**Not collected in this registration form:** counties served, logo, social URLs, donation URL, and accepted offer types; those are handled later in organization profile flows.

**Persistence:** `organizations` stores legal/display name, type, website, public contact fields, private `contact_email`, registration notes, status and timestamps. `contactName` becomes the associated user’s `display_name`; `email` becomes that user’s email and the organization’s private contact email. Requested/additional service types and public directory opt-in are stored separately. The form’s “main service type” is requested; the approved primary map type is administrator-confirmed.

### 2.2 Volunteer sign-up

**Flow:** public, no account, per-project-role form at `/volunteer/projects/[id]`. Email confirmation holds the slot for 24 hours. Consent to share contact details with the organization is required.

**Human-entered fields:**

- `name` → `volunteer_name`
- `email`
- `phone` (optional)
- `consentShare` (required checkbox; stored as `consent_share=true`)

**Context/system fields:** `needId` is bound by the page/action and stored as `need_id`; the hidden `website` bot trap is not stored. The table also stores `id`, `status` (`PENDING_EMAIL`, `CONFIRMED`, `CANCELLED`, `ATTENDED`, `NO_SHOW`), hashed confirmation `token_hash`, `hold_expires_at`, `created_at`, `confirmed_at`, `cancelled_at`, `attendance_marked_by`, and `attendance_marked_at`. The email is normalized to lowercase. No public read model exposes the volunteer identity.

### 2.3 Supply/donation offers

**Flow:** public `/volunteer/donate`; may be central triage or directed to an eligible organization. “Donate” means in-kind; the platform does not process payments.

**Human-entered fields:**

- `contributorName` (required)
- `organizationName` (optional)
- `email` (required)
- `phone` (optional)
- `zip` (required, 5 digits)
- `countyId` (optional)
- `contributionType` (required)
- `quantity` (optional)
- `unit` (optional)
- `description` (required)
- `availableFrom` (optional)
- `availableUntil` (optional)
- `deliveryNotes` (optional)
- `preferredProject` (optional)
- `consentContact` (required)
- `consentShare` (optional for central triage; required if directed to an organization)
- `organizationId` (hidden/contextual when the giver selected an organization)

The hidden `website` honeypot is not persisted. Database/system fields include `id`, generated `reference` (`OFR-YYYY-NNNNNN`), `status`, assignment, timestamps, synthetic-data marker, and (for directed offers) `organization_id`. The status and review history are separately audited.

### 2.4 Event “registration”

**No public event registration/RSVP form exists** in the audited tree. Public routes browse events and event pages. `/admin/events` is an executive-only **disaster event authoring** flow, whose form fields are:

- `name`
- `slug` (optional while draft; generated from name if blank)
- `hazardType`
- `startsOn`
- `countyIds[]` (one or more)
- `zips` (optional, comma/space separated; narrows the disaster area)
- `summary` (optional)

Admin status actions move among `DRAFT`, `ACTIVE`, `RECOVERY`, and `CLOSED`; closure date is system-managed. The event row also has generated `id`, `created_by`, `created_at`, `updated_at`. If “Event Registration” means attendee registration, that is a future feature and there are no attendee fields or table to map today.

### 2.5 Individual Help Requests / Assistance applications

**Flow:** `/assistance/new` is gated by `ASSISTANCE_ENABLED`/readiness and requires a signed-in, email-verified account. This is not an anonymous intake form.

**Account/signup fields for a resident:**

- `displayName` — stored on the `users` account
- `email` — stored on the `users` account
- `acceptTerms` — privacy/safety notice consent; account flow field, not an application column

**Application fields:**

- `categoryCode`
- `countyId`
- `zip`
- `summary`
- `situation` — free text, up to 4,000 characters
- `householdSize` (optional)
- `contactPhone` (optional)
- `preferredContact` — `EMAIL` or `PHONE`
- `consentShareProviders` — explicit optional consent

**Persistence:** `assistance_applications` stores `applicant_user_id` (join to the account name/email), `county_id`, `zip`, `category_code`, `summary`, `situation`, `household_size`, `contact_phone`, `preferred_contact`, `consent_share_providers`, `consent_recorded_at`, `status`, `closure_reason`, referral/routing IDs, synthetic marker, and timestamps. Supplemental flows collect applicant replies (`message`), and upload documents (file bytes in private object storage; DB metadata includes application ID, uploader, storage key, type, size, checksum, display name, scan state and timestamps). These are highly sensitive and should not be exposed to middleware by default.

**Privacy controls observed:** no anonymous public view/grant for application rows; RLS scopes access to applicant, county staff, and a referred provider when consented; audit/event records are append-only; the readiness gate checks auth/MFA, SMTP, private storage, scanning and feature switch for production. The feature must be treated as active in code even where README text or older documentation says assistance is “not collected” or prohibited—the migration, routes, forms, and service are present. That inconsistency should be resolved operationally before public launch.

## 3. Taxonomy and Enums

### Counties

Counties are table data, not an enum: `counties(id, name, state, fips, active, ...)`; active counties are loaded dynamically into form selectors. The bundled `db/data/zip_county_nc_sc.csv` contains **146 distinct county/FIPS pairs: 100 NC and 46 SC**, with ZIP-to-county mappings and land-share weights. Thus the bundled reference dataset covers all 146 North Carolina and South Carolina counties. This does not prove every county is currently active in a deployed database: counties are platform records and may be deactivated; the app’s live selector is driven by active DB rows. ZIPs can map to multiple counties; matching uses the county with greatest land share.

### Disaster events

Events are named records, not a closed event-name enum. The event hazard taxonomy in `src/lib/events.ts` and the database check constraint has seven codes:

| Stored code | Label / meaning |
|---|---|
| `HURRICANE` | Hurricane |
| `FLOOD` | Flood |
| `WILDFIRE` | Wildfire |
| `TORNADO` | Tornado |
| `WINTER_STORM` | Winter storm |
| `EARTHQUAKE` | Earthquake |
| `OTHER` | Other |

Event area is represented by `event_counties` plus optional `event_zips`; status is `DRAFT`, `ACTIVE`, `RECOVERY`, or `CLOSED`.

### Resource and capability categories

There are multiple, distinct taxonomies—do not collapse them into one GHL field without a mapping:

1. **Organization/resource service types** (`service_types`; primary type drives map legend, organizations may select additional types): `SUPPLIES`, `WATER`, `FOOD`, `SHELTER`, `DISASTER_CASE_MANAGEMENT`, `HEALTHCARE`, `DEBRIS_CLEANUP`, `HOUSING`, `TRANSPORTATION`, `FINANCIAL_ASSISTANCE`, `LEGAL_TITLE`, `CONTRACTORS_EQUIPMENT`, `UTILITIES`, `VOLUNTEER`, `OTHER`.
2. **In-kind offer types**: `VOLUNTEER_LABOR`, `PROFESSIONAL_SKILLS`, `EQUIPMENT`, `TRANSPORTATION`, `DRINKING_WATER`, `FOOD`, `BUILDING_SUPPLIES`, `CLEANING_SUPPLIES`, `STORAGE_SPACE`, `OTHER`.
3. **Individual assistance request categories**: `HOUSING`, `FOOD_WATER`, `UTILITIES`, `CLEANUP_REPAIR`, `MEDICAL`, `FINANCIAL`, `TRANSPORTATION`, `OTHER`.
4. **Map resource categories** are separately stored in the foundational resource schema and describe site-level resources; they are not the organization’s primary capability or a donation offer. Preserve the source code and source taxonomy in any integration payload.

## 4. Email Configuration

### Current behavior

Email is queued transactionally in `notification_jobs`; form submission does not send SMTP inline. The worker claims jobs, retries failures with exponential backoff (maximum five attempts), and redacts credential-bearing bodies after delivery/dead-lettering. Development transport sends nothing; messages are visible at `/dev/outbox`.

Observed notification triggers include organization email confirmation/sign-in/admin status decisions; volunteer confirmation and follow-up; central/organization offer notices and contributor receipts; and assistance status/info notifications. The exact recipient depends on the flow and, for central offers, a setting in the database. The README warns that production email is not ready until the provider/worker are configured.

### Sender and where `contact@crisiscompasscarolinas.org` belongs

- No real sender address is committed. Example configuration uses `EMAIL_FROM="Crisis Compass <no-reply@your-domain.example>"`. The sender is configured as **`EMAIL_FROM`**, with SMTP connection in **`SMTP_URL`** and `EMAIL_TRANSPORT=smtp`.
- If the intended visible sender is `contact@crisiscompasscarolinas.org`, set `EMAIL_FROM="Crisis Compass <contact@crisiscompasscarolinas.org>"` in the production secret/environment store **after** configuring the chosen SMTP provider and domain authentication (SPF, DKIM, DMARC). No code currently adds a separate Reply-To header.
- `contact@...` should not automatically replace the central offer notification recipient. Central offer intake uses the `platform_settings` key `offers_notification_email`, managed through admin settings; configure that separately if this mailbox should receive central offer alerts.
- Run the worker continuously or on a short schedule. Without it, accepted submissions can be stored while delivery remains queued.

## 5. Integration Gap Analysis and Spec

### Current baseline

- **Outbound JSON webhooks:** none found. No webhook route/configuration, event outbox, dispatcher, or HMAC signing implementation was found. Form actions call server modules directly.
- **Organization approval notification:** approval exists as an administrative workflow and changes organization status; it is not currently emitted as a webhook.
- **Inbound GoHighLevel webhook:** no GHL route or inbound webhook endpoint exists. Existing `src/app/api` routes cover map data/search, assistance documents, logos, and site images.
- **Public map:** map and map-resource API are anonymous/public read paths, but there is no dedicated `/embed` route. The current Next config sets both CSP `frame-ancestors 'none'` and `X-Frame-Options: DENY` on every route. Therefore an iframe is explicitly blocked.
- **Individual Help Requests PII stripping:** no outbound webhook exists today, so there is no existing sanitizer. The underlying assistance record contains name/email via the user link, county/ZIP, phone, household size, sensitive narrative, category, consent and potentially documents/replies. Sending the raw row or serialized form would violate least-privilege expectations.

### Recommended outbound contract

Create a **server-side, allowlisted event publisher** called only after a successful database transaction. Prefer an outbox row inserted in the same transaction as the business event, then a retrying dispatcher. This avoids “DB commit succeeded but webhook was lost” and avoids sending a message for a transaction that later rolls back.

Suggested event envelope:

```json
{
  "event_id": "uuid",
  "event_type": "organization.approved",
  "occurred_at": "ISO-8601 UTC",
  "schema_version": 1,
  "source": "crisis-compass",
  "record_id": "opaque UUID",
  "data": {}
}
```

- Deliver **form-specific** events after successful persisted submissions: `organization.registered`, `volunteer.signed_up`, `offer.submitted`, and `assistance.submitted` only if explicitly approved for external processing. There is no event attendee form to emit.
- Deliver `organization.approved` only after the organization approval transaction commits. Include organization ID, display name, type, verified primary/additional capability codes, public website, public contact fields, counties served, approval time, and status. Exclude legal/contact emails, registration notes, user identities, and private fields unless each has a documented business purpose and consent.
- Include stable `event_id` and require receiver idempotency; record attempt count, HTTP status, next retry, and dead-letter state. Use bounded timeouts and exponential retry. Protect against duplicate and out-of-order delivery.
- Sign requests using a secret HMAC (for example `X-CC-Signature: sha256=...`) over the raw request body; include timestamp and reject stale/replayed signatures at middleware. Store the secret in a secret manager. Do not expose it to browser code.
- Keep payload schemas versioned, log IDs/status only (not payload PII), and define retention/deletion rules. Make webhook delivery observable and replayable by an authorized operator.

### Individual assistance: strict de-identification policy

**Default recommendation: do not send application-level assistance submissions to GHL.** If an approved workflow requires an external signal, send a minimal event with only a random event identifier, broad category code if acceptable, state/county code only if necessary, and non-identifying status/time. Do not include `applicant_user_id`, name, email, phone, ZIP, street/address, `summary`, `situation`, household size, preferred contact, free-text notes, document names/URLs/bytes, token/session values, or exact location. A county code plus a rare category/time may still re-identify someone in a small community; suppress/generalize low-volume combinations and do not assume “PII removed” means anonymous.

Implement sanitization as a separate schema constructor with a positive allowlist before enqueue/serialization; fail closed if unexpected keys exist. Add a test that seeds canary strings in every sensitive field and verifies none occur in emitted body, logs, retry records, or dead-letter payload. Keep any identifier-to-person mapping inside Crisis Compass. Provider sharing already has separate explicit applicant consent, but that consent is not consent to share with GHL or general middleware.

### Inbound GHL status webhook

Implement a dedicated Node route (for example `POST /api/webhooks/ghl/status`) with:

1. HMAC signature and timestamp verification against the raw body; secret rotation support; HTTPS only.
2. Strict JSON schema with only the approved external record ID, status, event timestamp, and correlation/idempotency key. Reject unknown status values/extra properties.
3. A server-side mapping table from GHL contact/opportunity IDs to Crisis Compass record type + opaque ID. Never accept an arbitrary table name or target ID and update by guess.
4. Allowed transition rules and field ownership. GHL must not directly approve organizations, override application privacy/status rules, or mutate non-GHL-owned fields. Recheck the actor/event authorization and current state inside a transaction.
5. Idempotency receipt storage, replay protection, audit event, rate limits, payload size cap, and generic responses that disclose no record existence. Persist minimal metadata only.
6. Explicit policy for each record type. Do **not** permit assistance status changes through GHL until a privacy/data-processing basis, roles, and approved state transitions are signed off.

### Public embeddable map

Add a dedicated read-only path (for example `/embed/map`) with minimal chrome and only the existing anonymous public map read model/API. Do not include sign-in controls, private overlays, assistance requests, or staff data.

- Replace global framing denial for this route with an allowlist of the exact GHL origin(s) in CSP `frame-ancestors`; remove/override `X-Frame-Options: DENY` only on this route. Keep all other routes denied.
- Confirm same-origin API/CORS behavior, CSP tile origins, map attribution, mobile sizing, keyboard access, and a non-iframe fallback link.
- The current map API is bounded by viewport size/maximum result count and serves public resources; preserve those caps. No authentication is required for this route today.
- Document caching/freshness and ensure no private data reaches its server component or API response.

### Integration fields/mapping guidance

Use source codes as stable external values and labels only for display. Keep a source-to-GHL mapping table for organization types, service types, offer types, assistance categories, counties/FIPS, and statuses. Do not map event authoring to an attendee-registration form without adding that feature intentionally. Make the middleware the only holder of webhook secrets; the browser should never call GHL APIs with a private key.

## 6. Strategic Options and Risk Ranking

Ranked by risk-adjusted outcome for this integration:

1. **Separate Node app host + GHL as marketing/CRM layer (recommended):** lowest architecture risk; preserves Next.js, Postgres/PostGIS, worker, and privacy controls. Build explicit signed webhooks and a route-specific embed policy.
2. **Keep app host separate and link out from GHL (no iframe initially):** lowest implementation complexity and iframe/CSP risk; sacrifices seamless embedded map appearance but preserves all app functions.
3. **Rebuild intake and map in GHL/WordPress:** highest migration, security, and functional risk. Would require reimplementing server-side access controls, PostGIS queries, workflow state machines, account/MFA flows, and private document storage. Do not use as a hosting shortcut for the existing codebase.

## 7. Actionable Next Steps and Information Gaps

Before implementation, decide/provide:

1. Which GHL objects and fields should receive each allowed outbound event; whether central offers should go to a GHL pipeline or only selected offer types.
2. The middleware URL, authentication/signature convention, expected acknowledgement response, retry/idempotency requirements, retention, and alert destination.
3. Whether “Event Registration” means attendee RSVP, event volunteer signup (currently project-role-based), or admin creation of disaster events.
4. Whether any assistance signal is truly required externally. If yes, obtain explicit privacy/legal approval for the exact allowlisted fields, purpose, retention, and access roles. The safest default is no assistance webhook.
5. Production Node host, Postgres/PostGIS provider, S3-compatible storage, ClamAV deployment, SMTP provider, worker process, DNS ownership, and basemap license.
6. Whether `contact@crisiscompasscarolinas.org` is the visible sender, reply address, central offers recipient, or all three. These are separate settings/semantics; the current mailer sets sender only.
7. Exact GHL origin(s) that may iframe the map; allow only those origins on the embed route.
8. Confirm the current production DB has all 146 NC/SC county rows active. The repository CSV covers all 146, but active runtime rows are database state.

### Source files reviewed

- [`package.json`](https://github.com/zthomas-collab/Compass-Pointe/blob/main/package.json), [`.env.example`](https://github.com/zthomas-collab/Compass-Pointe/blob/main/.env.example), [`next.config.ts`](https://github.com/zthomas-collab/Compass-Pointe/blob/main/next.config.ts), [`README.md`](https://github.com/zthomas-collab/Compass-Pointe/blob/main/README.md)
- [Organization registration UI](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/components/service-forms.tsx), [registration schema](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/server/modules/identity.ts)
- [Volunteer form](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/components/signup-forms.tsx), [volunteer schema/service](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/server/modules/volunteers.ts), [migration 0015](https://github.com/zthomas-collab/Compass-Pointe/blob/main/db/migrations/0015_volunteer_signup.sql)
- [Offer form](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/components/offer-forms.tsx), [offer service](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/server/modules/offers.ts), [migration 0012](https://github.com/zthomas-collab/Compass-Pointe/blob/main/db/migrations/0012_contribution_offers.sql)
- [Event form](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/components/event-forms.tsx), [event schema](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/server/modules/events.ts), [migration 0013](https://github.com/zthomas-collab/Compass-Pointe/blob/main/db/migrations/0013_events.sql)
- [Assistance forms](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/components/assistance-forms.tsx), [assistance service](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/server/modules/assistance.ts), [migration 0010](https://github.com/zthomas-collab/Compass-Pointe/blob/main/db/migrations/0010_assistance.sql)
- [Email transport](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/server/email.ts), [notification worker](https://github.com/zthomas-collab/Compass-Pointe/blob/main/src/server/modules/notifications.ts), [county ZIP dataset](https://github.com/zthomas-collab/Compass-Pointe/blob/main/db/data/zip_county_nc_sc.csv)

## Source verification notes

The assistance migration, routes, service, and form establish that Individual Assistance is implemented. The README’s “not collected” statement is stale relative to this audited revision; production readiness is still gated and the feature may be disabled. Treat those as two different facts: the code path exists, but it is not necessarily enabled in a deployed environment.
