# Deployment & Operations Runbook

> Status: development slice. Sections marked **UNTESTED** describe the intended procedure and must be rehearsed before production.

## Local development

```bash
npm install
npm run db:seed                 # creates .data/pglite, applies migrations, loads [SYNTHETIC] data
npm run admin:grant -- you@example.test PLATFORM_ADMIN "local bootstrap"
npm run dev                     # http://localhost:3000 ; emails appear at /dev/outbox
npm run check                   # lint + typecheck + tests (in-memory PostGIS)
npm run zips:import -- 2024_Gaz_zcta_national.txt   # optional: ZIP centroids for Contacts radius search
```
PGlite is single-process: stop `npm run dev` before running `db:*`/`admin:*` scripts. Reset local data by deleting `.data/`.

## Configuration

| Variable | Required in prod | Purpose |
|---|---|---|
| `DATABASE_URL` | ✅ | PostgreSQL 16+ / PostGIS 3.4+ connection (app login role, not owner) |
| `APP_BASE_URL` | ✅ | Absolute URL used in emailed links |
| `MIGRATE_ON_START` | — | `true` to migrate at boot (prefer a one-off migration job) |
| `DB_POOL_MAX` | — | Pool size per instance (default 10) |
| `NEXT_PUBLIC_MAP_STYLE_URL` | ✅ | Licensed basemap style URL |
| `MAP_TILE_ORIGINS` | ✅ | Space-separated origins added to CSP `img-src`/`connect-src` |
| `NEXT_PUBLIC_DEFAULT_VIEW` | — | `lng,lat,zoom` initial map view |
| `UPLOADS_DIR` | — | Local photo storage directory (dev only; production needs `S3_BUCKET`, a private bucket; situation reports, photos and documents cannot be saved without it) |
| `REQUIRE_MFA_FOR_PRIVILEGED` | — | Forced `true` in production |
| `AUTH_PROVIDER` | ✅ | Must point to the managed provider; the dev adapter refuses to run in production |

Secrets live in the platform secret manager, never in the repo (`.env*` is git-ignored).

## Database roles (production) — **UNTESTED**
```sql
-- run once as the cluster admin
CREATE ROLE ics_owner LOGIN PASSWORD '<from secret manager>';            -- runs migrations, owns tables
CREATE ROLE ics_web LOGIN PASSWORD '<from secret manager>' NOBYPASSRLS;   -- app connections
-- after migrations create ics_anon / ics_app:
GRANT ics_anon, ics_app TO ics_web;
```
`ics_web` additionally needs DML on auth/session/notification/audit tables for the `system` context — grant explicitly per table; never grant ownership or `BYPASSRLS`.

## Deploy — **UNTESTED**
1. CI: `npm ci && npm run check && npm run build`; also run tests against a PostGIS container (ADR-0004).
2. Run migrations as `ics_owner` (`DATABASE_URL=<owner url> npm run db:migrate`). Migrations are forward-only; write expand/contract migrations so the previous app version keeps working.
3. Roll out the new container image gradually; health check `/` and `/api/map/resources?w=-83&s=35&e=-82&n=36`.

## Rollback — **UNTESTED**
Roll back the container image to the previous tag. Because migrations are expand/contract, the previous image works against the new schema. Never roll back a migration that dropped data; restore instead.

## Operator access (admin accounts)
Admin access is an ordinary account with a platform role — there is no built-in or hidden account, and no password baked into the code. To grant yourself (or anyone) platform admin, run the CLI against the target database (set `DATABASE_URL` for staging/production; omit it for local PGlite):

```
npm run admin:grant -- you@example.com PLATFORM_ADMIN "owner bootstrap"
```

This creates the user if needed and grants the role (idempotent, audited as `ROLE_GRANTED`). Sign in at `/signin` with that email and its password, plus an authenticator code once MFA is required (`REQUIRE_MFA_FOR_PRIVILEGED`). An account made by this command has no password until you set one: `npm run password:set -- you@example.com "<password>"`. The built-in owner in `src/server/owner-admin.ts` is always a full admin and takes its password from `OWNER_ADMIN_PASSWORD` (a server setting, never in code). There is no emailed password reset: forgotten passwords are reset with `password:set`, and five wrong passwords lock an account for 15 minutes. Lost device, no recovery codes: `npm run mfa:reset -- you@example.com "how you verified identity"`. Roles are revocable in `role_assignments` (set `revoked_at`); never share one account.

## Wiping a non-production database (`db:reset`)
`npm run db:reset` clears all data from a **non-production** database after writing a JSON backup of every table. It exists for resetting local, test and staging environments. It is **not** reachable by signing in, and there is no secret password or hidden trigger — a destructive wipe is always an explicit, confirmed operator command.

- It **refuses outright** when `NODE_ENV=production`, or when `DATABASE_URL` points at a host that is not `localhost` and whose database name carries no non-production marker (`dev`, `test`, `staging`, `qa`, `sandbox`, `preview`, `demo`, `local`, …). There is no override flag.
- It requires the operator to type the target's name: `npm run db:reset -- RESET <database-name>` (or `RESET pglite` for local PGlite). The exact phrase is printed if you run it without one.
- It writes `backups/reset-<name>-<timestamp>.json` first (skip with `--no-backup`), then truncates every table except the reference/bookkeeping tables (`schema_migrations`, `zip_county`), so the app still runs afterward.
- Optional: `--seed` reloads synthetic demo data; `--grant=you@example.com` re-grants platform admin after the wipe.
- The `backups/` directory is git-ignored. For a real database, also take a managed/`pg_dump` backup — the JSON dump is a convenience, not your disaster-recovery backup.

## Backup & restore — **UNTESTED**
Managed PITR with ≥ 14-day retention plus a daily logical dump to a separate account. Quarterly drill: restore to a new instance, run `npm test` against it with `DATABASE_URL`, compare row counts of `staging_sites`, `resources`, `resource_update_events`, `audit_logs`, record timings (RTO/RPO targets 4 h / 15 min in SOP-014).

## Map and location checks

- Open the public map on a phone and a desktop. The default camera frames the Carolinas within the 12-degree resource query limit. A configured `NEXT_PUBLIC_DEFAULT_VIEW` or a public site link takes precedence.
- Serve over HTTPS for device location and camera access. The browser requests location only after the user asks. The resource API receives the visible bounding box, and map providers receive tile requests for that area. Site editors should verify coordinates before saving them.
- Test with location allowed and blocked. Check the nearest listing against a known test location, then try a ZIP search. Distances are straight-line miles from the map center.
- With the street provider blocked, verify the regional notice, site clusters, map key, list and search. With WebGL disabled, verify the basic state outline and list. Neither fallback provides street directions. For street detail, check that the style, tile, glyph and sprite hosts are reachable and included in `MAP_TILE_ORIGINS`.
- County outlines are simplified 2017 Census reference boundaries. To refresh the bundled GeoJSON, convert the counties object from us-atlas 3.0.1 counties-10m.json with topojson-client 3.1.0, retain FIPS prefixes 37 and 45, round coordinates to five decimals and retain the license in public/maps. City labels are approximate reference points.

## Offline counters

- Open the counter once with a connection, for the site and event the tablet will be used for. Only counters opened that way work offline.
- Checkouts wait in that browser's storage until they are sent. Clearing site data, using a private window, or losing the tablet loses them. Check that no "waiting to send" badge shows before a tablet is wiped or handed back.
- Only the person who recorded a checkout can send it, so they must sign in on that tablet again if they signed out.
- An inventory manager sees late checkouts and shortfalls under "Needs review" on the Inventory page.
- Race tests that need real PostgreSQL are skipped unless `DATABASE_URL` names an **empty throwaway** PostgreSQL + PostGIS database. Never point it at a live one.

## Volunteer data (personal data) — **needs a policy before launch**
Volunteer sign-ups store a name, email, phone and a hashed private-link token in `volunteer_commitments`, visible only to the owning organization's editors, the project's county administrators and executives. There is **no retention or anonymization job yet**: decide how long to keep sign-ups after a project ends (and how a volunteer can ask for erasure) and add the job before public launch. Confirmation emails carry the private link; the notification worker redacts the stored body after sending (kind `VOLUNTEER_CONFIRM`). Never log or audit a volunteer's name, email, phone or token.

Offers a giver sends to an organization (`contribution_offers.organization_id`) put the giver's name, email and phone in front of that organization's editors, with the giver's explicit consent. The planned retention job must cover `contribution_offers` (central and directed) as well as volunteer sign-ups. The organization is notified at its private `contact_email`; that email never contains giver details.

## Volunteer sign-up abuse (open risk)
Sign-up needs no account and holds a slot for 24 hours before the email is verified, so a determined person can hoard slots with made-up addresses. The only guards today are the in-memory per-address rate limit (6 per 15 minutes, keyed on the first `X-Forwarded-For` hop, one shared bucket if no header is set) and a hidden trap field. Before public launch: put a shared limiter (Redis or the edge/WAF) in front of `signUpAction`, make sure the proxy overwrites rather than appends `X-Forwarded-For`, and consider a bot challenge, a shorter hold, or a cap on unconfirmed holds per shift. The per-address limit is 5 active sign-ups per 24 hours and does not count cancelled or lapsed ones.

## Known production blockers
Managed auth + MFA (M1) · licensed tiles (M2) · email provider + worker (M4) · shared rate limiter · nonce-based CSP · tests on real PostGIS · load tests over HTTP · legal copy (M8). See `docs/01-assumptions-risks.md`.
