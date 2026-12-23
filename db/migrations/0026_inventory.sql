-- 0026: staff invitations, inventory, the stock ledger, distributions and import staging.
--
-- Additive. Design: docs/superpowers/specs/2026-12-23-relief-operations-architecture-design.md
--  * Stock access is an explicit grant (org_inventory_grants); membership alone shows nothing.
--  * inventory_transactions is append-only and is the only way to change a lot's on_hand (triggers below).
--  * Request roles can only read, filtered by row-level security. Writes go through the services, which check the
--    grant inside the same transaction.

-- Emailed invitations. Only the hash of the link's token is stored. No request role can read this table.
CREATE TABLE org_invitations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email           text NOT NULL CHECK (email = lower(email) AND position('@' in email) > 1),
  role            membership_role NOT NULL,
  inventory_level text CHECK (inventory_level IN ('COUNTER','MANAGER')),
  token_hash      text NOT NULL UNIQUE,
  invited_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '7 days',
  accepted_at     timestamptz,
  revoked_at      timestamptz
);
CREATE UNIQUE INDEX org_invitations_pending_uq ON org_invitations (org_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
ALTER TABLE org_invitations ENABLE ROW LEVEL SECURITY;

-- Lets child tables prove that a site belongs to the same organization.
ALTER TABLE staging_sites ADD CONSTRAINT staging_sites_org_id_uq UNIQUE (org_id, id);

CREATE TABLE org_inventory_grants (
  org_id     uuid NOT NULL,
  user_id    uuid NOT NULL,
  level      text NOT NULL CHECK (level IN ('COUNTER','MANAGER')),
  granted_by uuid NOT NULL REFERENCES users(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (org_id, user_id),
  FOREIGN KEY (org_id, user_id) REFERENCES organization_memberships (org_id, user_id) ON DELETE CASCADE
);

CREATE TABLE inventory_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id              uuid NOT NULL REFERENCES organizations(id),
  sku                 text CHECK (length(sku) BETWEEN 1 AND 64),
  name                text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  category            text NOT NULL CHECK (category IN
                      ('WATER','FOOD','HYGIENE','SHELTER','MEDICAL','TARPS_TOOLS','OTHER')),
  -- The smallest unit handed out. Cases and pallets are barcodes with a multiplier.
  unit_of_measure     text NOT NULL CHECK (length(unit_of_measure) BETWEEN 1 AND 40),
  low_stock_threshold integer NOT NULL DEFAULT 0 CHECK (low_stock_threshold >= 0),
  -- Internal estimate for reports. Never printed on a donor receipt.
  est_unit_cents      integer CHECK (est_unit_cents >= 0),
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  archived_at         timestamptz,
  UNIQUE (org_id, id)
);
CREATE UNIQUE INDEX inventory_items_sku_uq ON inventory_items (org_id, lower(sku)) WHERE sku IS NOT NULL;
CREATE TRIGGER inventory_items_touch BEFORE UPDATE ON inventory_items
  FOR EACH ROW EXECUTE FUNCTION ics.touch_updated_at();

CREATE TABLE inventory_barcodes (
  org_id  uuid NOT NULL,
  barcode text NOT NULL CHECK (length(barcode) BETWEEN 1 AND 128),
  item_id uuid NOT NULL,
  label   text NOT NULL DEFAULT 'unit' CHECK (label IN ('unit','case','pallet')),
  units   integer NOT NULL DEFAULT 1 CHECK (units > 0),
  PRIMARY KEY (org_id, barcode),
  FOREIGN KEY (org_id, item_id) REFERENCES inventory_items (org_id, id)
);

CREATE TABLE inventory_lots (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  item_id         uuid NOT NULL,
  site_id         uuid NOT NULL,
  lot_number      text CHECK (length(lot_number) <= 80),
  expiration_date date,
  donor_source    text CHECK (length(donor_source) <= 200),
  on_hand         integer NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE NULLS NOT DISTINCT (item_id, site_id, lot_number, expiration_date, donor_source),
  FOREIGN KEY (org_id, item_id) REFERENCES inventory_items (org_id, id),
  FOREIGN KEY (org_id, site_id) REFERENCES staging_sites (org_id, id)
);
CREATE INDEX inventory_lots_site_idx ON inventory_lots (site_id, item_id);

CREATE TABLE distributions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  site_id        uuid NOT NULL,
  event_id       uuid REFERENCES events(id),
  -- Made on the device, so a resent offline checkout is recorded once.
  client_ref     uuid NOT NULL,
  household_size smallint CHECK (household_size BETWEEN 1 AND 30),
  household_zip  text CHECK (household_zip ~ '^[0-9]{5}$'),
  recorded_by    uuid NOT NULL REFERENCES users(id),
  offline        boolean NOT NULL DEFAULT false,
  occurred_at    timestamptz NOT NULL,
  recorded_at    timestamptz NOT NULL DEFAULT now(),
  -- Set with the reversing ledger rows, so a counter (who cannot read those) still sees the checkout was voided.
  voided_at      timestamptz,
  voided_by      uuid REFERENCES users(id),
  CHECK ((voided_at IS NULL) = (voided_by IS NULL)),
  UNIQUE (org_id, id),
  UNIQUE (org_id, client_ref),
  FOREIGN KEY (org_id, site_id) REFERENCES staging_sites (org_id, id)
);
CREATE INDEX distributions_event_idx ON distributions (event_id, occurred_at);

CREATE TABLE inventory_imports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL,
  site_id      uuid NOT NULL,
  event_id     uuid REFERENCES events(id),
  source       text NOT NULL CHECK (source IN ('CSV','XLSX','PHOTO')),
  storage_key  text,              -- photo only
  file_sha256  text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  mapping      jsonb NOT NULL DEFAULT '{}'::jsonb,
  extraction   jsonb,             -- photo only: model, document type, warnings
  status       text NOT NULL DEFAULT 'STAGED' CHECK (status IN ('STAGED','COMMITTED','DISCARDED')),
  created_by   uuid NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL DEFAULT now() + interval '7 days',
  committed_by uuid REFERENCES users(id),
  committed_at timestamptz,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, site_id) REFERENCES staging_sites (org_id, id),
  CHECK ((status = 'COMMITTED') = (committed_at IS NOT NULL))
);

CREATE TABLE inventory_import_rows (
  import_id  uuid NOT NULL REFERENCES inventory_imports(id) ON DELETE CASCADE,
  row_number integer NOT NULL,
  raw        jsonb NOT NULL,                  -- what the file or photo said
  data       jsonb NOT NULL,                  -- what will be saved, after edits
  flags      text[] NOT NULL DEFAULT '{}',    -- a commit is refused while any flag is unresolved
  decision   text CHECK (decision IN ('NEW_ITEM','ADD_TO_ITEM','SKIP')),
  item_id    uuid REFERENCES inventory_items(id),
  reviewed   boolean NOT NULL DEFAULT false,  -- a person looked at this row and saved it
  PRIMARY KEY (import_id, row_number)
);

CREATE TABLE inventory_transactions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq             bigint GENERATED ALWAYS AS IDENTITY,
  org_id          uuid NOT NULL,
  lot_id          uuid NOT NULL,
  type            text NOT NULL CHECK (type IN ('INBOUND','OUTBOUND_POS','TRANSFER','SHRINKAGE','ADJUSTMENT')),
  quantity        integer NOT NULL CHECK (quantity <> 0),   -- signed, in the item's unit
  event_id        uuid REFERENCES events(id),
  distribution_id uuid,
  import_id       uuid,
  operation_id    uuid NOT NULL,   -- groups the rows written by one action
  reverses_id     uuid UNIQUE REFERENCES inventory_transactions(id),
  reason          text CHECK (length(reason) BETWEEN 3 AND 500),
  actor_user_id   uuid NOT NULL REFERENCES users(id),
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, lot_id) REFERENCES inventory_lots (org_id, id),
  FOREIGN KEY (org_id, distribution_id) REFERENCES distributions (org_id, id),
  FOREIGN KEY (org_id, import_id) REFERENCES inventory_imports (org_id, id),
  CHECK (type <> 'INBOUND' OR quantity > 0),
  CHECK (type NOT IN ('OUTBOUND_POS','SHRINKAGE') OR quantity < 0),
  CHECK (type NOT IN ('SHRINKAGE','ADJUSTMENT') OR reason IS NOT NULL),
  CHECK ((type = 'OUTBOUND_POS') = (distribution_id IS NOT NULL)),
  CHECK (reverses_id IS NULL OR type = 'ADJUSTMENT')
);
CREATE INDEX inventory_tx_lot_idx ON inventory_transactions (lot_id, seq);
CREATE INDEX inventory_tx_org_idx ON inventory_transactions (org_id, occurred_at DESC);
CREATE INDEX inventory_tx_event_idx ON inventory_transactions (event_id, type, occurred_at);
CREATE TRIGGER inventory_tx_append_only BEFORE UPDATE OR DELETE ON inventory_transactions
  FOR EACH ROW EXECUTE FUNCTION ics.reject_mutation();

-- The ledger is the only way to change a balance.
CREATE FUNCTION ics.inventory_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE inventory_lots SET on_hand = on_hand + NEW.quantity WHERE id = NEW.lot_id;
  RETURN NEW;
END $$;
CREATE TRIGGER inventory_tx_apply AFTER INSERT ON inventory_transactions
  FOR EACH ROW EXECUTE FUNCTION ics.inventory_apply();

CREATE FUNCTION ics.inventory_lots_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.on_hand <> 0 THEN
      RAISE EXCEPTION 'a lot starts empty; record an INBOUND transaction' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.on_hand <> OLD.on_hand AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'stock changes only through inventory_transactions' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inventory_lots_guard BEFORE INSERT OR UPDATE ON inventory_lots
  FOR EACH ROW EXECUTE FUNCTION ics.inventory_lots_guard();

CREATE FUNCTION ics.can_use_inventory(p_org uuid, p_level text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT EXISTS (SELECT 1 FROM org_inventory_grants g
                  WHERE g.org_id = p_org AND g.user_id = ics.viewer_id() AND g.revoked_at IS NULL
                    AND (g.level = 'MANAGER' OR p_level = 'COUNTER')
                    AND p_org = ANY (ics.viewer_approved_org_ids())) $$;

ALTER TABLE org_inventory_grants   ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_items        ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_barcodes     ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_lots         ENABLE ROW LEVEL SECURITY;
ALTER TABLE distributions          ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_imports      ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_import_rows  ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_transactions ENABLE ROW LEVEL SECURITY;

CREATE POLICY grants_select ON org_inventory_grants FOR SELECT TO ics_app
  USING (user_id = ics.viewer_id() OR ics.can_use_inventory(org_id, 'MANAGER') OR ics.is_platform_admin());
CREATE POLICY items_select ON inventory_items FOR SELECT TO ics_app
  USING (ics.can_use_inventory(org_id, 'COUNTER') OR ics.is_platform_admin());
CREATE POLICY barcodes_select ON inventory_barcodes FOR SELECT TO ics_app
  USING (ics.can_use_inventory(org_id, 'COUNTER') OR ics.is_platform_admin());
CREATE POLICY lots_select ON inventory_lots FOR SELECT TO ics_app
  USING (ics.can_use_inventory(org_id, 'COUNTER') OR ics.is_platform_admin());
CREATE POLICY distributions_select ON distributions FOR SELECT TO ics_app
  USING (ics.can_use_inventory(org_id, 'MANAGER') OR ics.is_platform_admin()
         OR (recorded_by = ics.viewer_id() AND ics.can_use_inventory(org_id, 'COUNTER')));
CREATE POLICY imports_select ON inventory_imports FOR SELECT TO ics_app
  USING (ics.can_use_inventory(org_id, 'MANAGER'));
CREATE POLICY import_rows_select ON inventory_import_rows FOR SELECT TO ics_app
  USING (EXISTS (SELECT 1 FROM inventory_imports i WHERE i.id = import_id));
-- A counter sees the ledger rows of checkouts they recorded (the subquery is filtered by distributions_select).
CREATE POLICY transactions_select ON inventory_transactions FOR SELECT TO ics_app
  USING (ics.can_use_inventory(org_id, 'MANAGER') OR ics.is_platform_admin()
         OR (distribution_id IS NOT NULL AND EXISTS (SELECT 1 FROM distributions d WHERE d.id = distribution_id)));

GRANT SELECT ON org_inventory_grants, inventory_items, inventory_barcodes, inventory_lots, distributions,
                inventory_imports, inventory_import_rows, inventory_transactions TO ics_app;
