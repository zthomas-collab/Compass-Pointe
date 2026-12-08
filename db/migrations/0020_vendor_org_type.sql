-- 0020: vendor accounts.
--
-- Adds VENDOR to org_type. A vendor registers and is approved like any other organization; its account class
-- (ics.org_account_class, migration 0021) decides which features it gets (vendor-to-vendor messaging).
-- Kept in its own migration: a new enum value cannot be used in the transaction that adds it.
-- Reversal: enum values cannot be dropped; leave it unused.

ALTER TYPE org_type ADD VALUE IF NOT EXISTS 'VENDOR';
