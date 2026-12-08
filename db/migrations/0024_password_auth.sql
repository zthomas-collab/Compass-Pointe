-- 0024_password_auth.sql
-- Email + password sign-in replaces emailed sign-in links. Additive.
--  * password_hash holds a salted scrypt hash (src/server/password.ts); the password itself is never stored.
--  * Repeated wrong passwords lock the account briefly (password_failed_attempts / password_locked_until).
--  * Accounts created before this migration have no password until one is set (npm run password:set, or the
--    built-in owner's OWNER_ADMIN_PASSWORD).
-- Request roles (ics_anon / ics_app) get no access to these columns, like the rest of users.

ALTER TABLE users
  ADD COLUMN password_hash            text CHECK (password_hash IS NULL OR password_hash LIKE 'scrypt$%'),
  ADD COLUMN password_set_at          timestamptz,
  ADD COLUMN password_failed_attempts int NOT NULL DEFAULT 0,
  ADD COLUMN password_locked_until    timestamptz;
