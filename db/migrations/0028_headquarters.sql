-- 0028: the headquarters picture and situation reports.
--
-- Design: docs/superpowers/specs/2026-12-23-relief-operations-architecture-design.md, "Metric definitions" and "Documents".
--  * issued_documents is the design's table without donation_id, which arrives with the donations table.
--  * Request roles can only read, filtered by row-level security. Writes go through the services.

CREATE TABLE issued_documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL CHECK (kind IN ('HOURS_CERTIFICATE','DONATION_RECEIPT','SITREP')),
  org_id          uuid REFERENCES organizations(id),
  event_id        uuid REFERENCES events(id),
  subject_user_id uuid REFERENCES users(id),
  verify_code     text NOT NULL UNIQUE CHECK (length(verify_code) >= 20),
  storage_key     text NOT NULL,
  sha256          text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  snapshot        jsonb NOT NULL,           -- exact facts printed
  signer_user_id  uuid NOT NULL REFERENCES users(id),
  signer_name     text NOT NULL,
  signer_title    text NOT NULL,
  issued_at       timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz,
  CHECK (kind = 'SITREP' OR org_id IS NOT NULL)
);
CREATE INDEX issued_documents_kind_idx ON issued_documents (kind, issued_at DESC);

ALTER TABLE issued_documents ENABLE ROW LEVEL SECURITY;
-- Headquarters only for now. Policies for a document's subject and organization come with the documents they receive.
CREATE POLICY issued_documents_select ON issued_documents FOR SELECT TO ics_app USING ((SELECT ics.is_platform_admin()));
GRANT SELECT ON issued_documents TO ics_app;

-- The same rules as in 0026. Written as a subquery, "is this an administrator?" is asked once per query instead of once
-- per row. Adding up 100,000 ledger rows takes 0.2 seconds this way and 17 seconds the other way.
ALTER POLICY items_select ON inventory_items
  USING ((SELECT ics.is_platform_admin()) OR ics.can_use_inventory(org_id, 'COUNTER'));
ALTER POLICY lots_select ON inventory_lots
  USING ((SELECT ics.is_platform_admin()) OR ics.can_use_inventory(org_id, 'COUNTER'));
ALTER POLICY distributions_select ON distributions
  USING ((SELECT ics.is_platform_admin()) OR ics.can_use_inventory(org_id, 'MANAGER')
         OR (recorded_by = ics.viewer_id() AND ics.can_use_inventory(org_id, 'COUNTER')));
ALTER POLICY transactions_select ON inventory_transactions
  USING ((SELECT ics.is_platform_admin()) OR ics.can_use_inventory(org_id, 'MANAGER')
         OR (distribution_id IS NOT NULL AND EXISTS (SELECT 1 FROM distributions d WHERE d.id = distribution_id)));
