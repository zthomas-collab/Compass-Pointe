-- 0027: checkouts recorded without a connection.
--
-- Additive. Design: docs/superpowers/specs/2026-12-23-relief-operations-architecture-design.md, section 2.
--  * A checkout that reaches the server more than 72 hours late waits here until an inventory manager decides.
--    Stock does not move before that.
--  * When stock ran short while a counter was offline, the checkout is recorded anyway and the missing units are
--    listed for a manager to check. The matching ledger rows are an ADJUSTMENT and the OUTBOUND_POS.
--  * Request roles can only read, filtered by row-level security. Writes go through the services.

CREATE TABLE offline_checkout_holds (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  site_id         uuid NOT NULL,
  client_ref      uuid NOT NULL,
  -- The checkout as sent: event, household size and ZIP, items and units. Never a name.
  payload         jsonb NOT NULL,
  occurred_at     timestamptz NOT NULL,
  recorded_by     uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  status          text NOT NULL DEFAULT 'WAITING' CHECK (status IN ('WAITING','ACCEPTED','DECLINED')),
  decided_by      uuid REFERENCES users(id),
  decided_at      timestamptz,
  reason          text CHECK (length(reason) BETWEEN 3 AND 500),
  distribution_id uuid,
  UNIQUE (org_id, client_ref),
  FOREIGN KEY (org_id, site_id) REFERENCES staging_sites (org_id, id),
  FOREIGN KEY (org_id, distribution_id) REFERENCES distributions (org_id, id),
  CHECK ((status = 'WAITING') = (decided_at IS NULL) AND (decided_at IS NULL) = (decided_by IS NULL)),
  CHECK ((status = 'ACCEPTED') = (distribution_id IS NOT NULL)),
  CHECK (status <> 'DECLINED' OR reason IS NOT NULL)
);
CREATE INDEX offline_checkout_holds_waiting_idx ON offline_checkout_holds (org_id, occurred_at) WHERE status = 'WAITING';

CREATE TABLE distribution_shortfalls (
  org_id          uuid NOT NULL,
  distribution_id uuid NOT NULL,
  item_id         uuid NOT NULL,
  units           integer NOT NULL CHECK (units > 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  reviewed_at     timestamptz,
  reviewed_by     uuid REFERENCES users(id),
  PRIMARY KEY (distribution_id, item_id),
  FOREIGN KEY (org_id, distribution_id) REFERENCES distributions (org_id, id),
  FOREIGN KEY (org_id, item_id) REFERENCES inventory_items (org_id, id),
  CHECK ((reviewed_at IS NULL) = (reviewed_by IS NULL))
);
CREATE INDEX distribution_shortfalls_open_idx ON distribution_shortfalls (org_id, created_at) WHERE reviewed_at IS NULL;

ALTER TABLE offline_checkout_holds  ENABLE ROW LEVEL SECURITY;
ALTER TABLE distribution_shortfalls ENABLE ROW LEVEL SECURITY;

CREATE POLICY holds_select ON offline_checkout_holds FOR SELECT TO ics_app
  USING (ics.can_use_inventory(org_id, 'MANAGER') OR ics.is_platform_admin());
CREATE POLICY shortfalls_select ON distribution_shortfalls FOR SELECT TO ics_app
  USING (ics.can_use_inventory(org_id, 'MANAGER') OR ics.is_platform_admin());

GRANT SELECT ON offline_checkout_holds, distribution_shortfalls TO ics_app;

-- Checking a resent checkout and voiding one look the ledger up by these.
CREATE INDEX inventory_tx_distribution_idx ON inventory_transactions (distribution_id) WHERE distribution_id IS NOT NULL;
CREATE INDEX inventory_tx_operation_idx ON inventory_transactions (operation_id);
