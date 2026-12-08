-- 0022: Trading Post, where nonprofits exchange surplus resources.
--
-- Additive and reversible (drop the tables, functions and triggers below).
--  * Only active (approved, publishing) NONPROFIT organizations take part. ORG_ADMIN and EDITOR members post,
--    propose and decide; VIEWER members read. Listings are never public: there is no anonymous read model.
--  * Listing:  AVAILABLE <-> PAUSED, AVAILABLE -> PENDING_TRADE (a proposal was accepted) -> COMPLETED,
--              PENDING_TRADE -> AVAILABLE (the trade fell through), AVAILABLE|PAUSED -> CLOSED. COMPLETED and CLOSED are final.
--              Content can be edited only while AVAILABLE or PAUSED.
--  * Proposal: PENDING -> ACCEPTED | DECLINED | WITHDRAWN | CANCELED, ACCEPTED -> COMPLETED | CANCELED.
--              At most one ACCEPTED proposal per listing and one open proposal per organization per listing
--              (unique indexes: safe under simultaneous clicks). Accepting opens a TRADE conversation (0021).
--  * Every status change is written to trade_events by trigger, with the actor taken from transaction settings
--    (ics.actor_id, ics.actor_org_id, ics.event_note) that trusted server code sets. A change without an actor fails.
--  * Who sees what: other nonprofits see AVAILABLE and PENDING_TRADE listings of active nonprofits; the owning
--    organization sees all of its own; an organization that proposed on a listing keeps seeing it. Proposals are seen
--    only by the two organizations involved. Platform administrators see everything (moderation).
--  * Location is city, state and ZIP (county derived). No street address: the exact pickup place is shared in the
--    trade conversation after acceptance.

CREATE FUNCTION ics.is_active_nonprofit(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT ics.org_is_active(p_org) AND ics.org_account_class(p_org) = 'NONPROFIT' $$;

-- The viewer actively belongs to at least one active nonprofit.
CREATE FUNCTION ics.viewer_in_active_nonprofit() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT EXISTS (SELECT 1 FROM unnest(ics.viewer_approved_org_ids()) AS v(org_id) WHERE ics.org_account_class(v.org_id) = 'NONPROFIT') $$;

-- ---------------------------------------------------------------------------
-- Listings
-- ---------------------------------------------------------------------------
CREATE TABLE trade_listings (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES organizations(id),
  title             text NOT NULL CHECK (length(title) BETWEEN 3 AND 120),
  description       text NOT NULL CHECK (length(description) BETWEEN 10 AND 4000),
  category          text NOT NULL CHECK (category IN
                    ('OFFICE_EQUIPMENT','EVENT_SUPPLIES','FOOD_GOODS','VOLUNTEER_HOURS','STORAGE_SPACE',
                     'BUILDING_SUPPLIES','VEHICLES_TRANSPORT','OTHER')),
  item_condition    text NOT NULL CHECK (item_condition IN ('NEW','LIKE_NEW','GOOD','FAIR','FOR_PARTS','NOT_APPLICABLE')),
  quantity          integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000000),
  quantity_unit     text CHECK (quantity_unit IS NULL OR length(quantity_unit) BETWEEN 1 AND 40),
  exchange_type     text NOT NULL CHECK (exchange_type IN ('TRADE','FREE','OPEN_TO_OFFERS')),
  looking_for       text CHECK (looking_for IS NULL OR length(looking_for) BETWEEN 1 AND 1000),
  city              text NOT NULL CHECK (length(city) BETWEEN 1 AND 80),
  state             text NOT NULL CHECK (state ~ '^[A-Z]{2}$'),
  postal_code       text NOT NULL CHECK (postal_code ~ '^[0-9]{5}$'),
  county_id         uuid REFERENCES counties(id),
  pickup_notes      text CHECK (pickup_notes IS NULL OR length(pickup_notes) <= 1000),
  status            text NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE','PAUSED','PENDING_TRADE','COMPLETED','CLOSED')),
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  is_synthetic      boolean NOT NULL DEFAULT false,
  created_by        uuid NOT NULL REFERENCES users(id),
  updated_by        uuid NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trade_listings_trade_needs_wants CHECK (exchange_type <> 'TRADE' OR looking_for IS NOT NULL)
);
CREATE INDEX trade_listings_browse_idx ON trade_listings (status, created_at DESC);
CREATE INDEX trade_listings_org_idx ON trade_listings (org_id, status, created_at DESC);
CREATE INDEX trade_listings_county_idx ON trade_listings (county_id, status) WHERE county_id IS NOT NULL;
CREATE INDEX trade_listings_zip_idx ON trade_listings (postal_code);
CREATE TRIGGER trade_listings_touch BEFORE UPDATE ON trade_listings FOR EACH ROW EXECUTE FUNCTION ics.touch_updated_at();

-- Up to six photos per listing (re-encoded to WebP, EXIF stripped, as for site photos).
CREATE TABLE trade_listing_photos (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id  uuid NOT NULL REFERENCES trade_listings(id) ON DELETE CASCADE,
  storage_key text NOT NULL UNIQUE,
  width       integer NOT NULL CHECK (width > 0),
  height      integer NOT NULL CHECK (height > 0),
  sort_order  smallint NOT NULL CHECK (sort_order BETWEEN 0 AND 5),
  alt_text    text NOT NULL CHECK (length(alt_text) BETWEEN 3 AND 300),
  created_by  uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (listing_id, sort_order)
);

-- ---------------------------------------------------------------------------
-- Proposals
-- ---------------------------------------------------------------------------
CREATE TABLE trade_proposals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id         uuid NOT NULL REFERENCES trade_listings(id),
  proposer_org_id    uuid NOT NULL REFERENCES organizations(id),
  kind               text NOT NULL CHECK (kind IN ('CLAIM','TRADE')),
  message            text NOT NULL CHECK (length(message) BETWEEN 1 AND 2000),
  offered_in_return  text CHECK (offered_in_return IS NULL OR length(offered_in_return) BETWEEN 1 AND 1000),
  quantity_requested integer NOT NULL CHECK (quantity_requested BETWEEN 1 AND 1000000),
  status             text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','DECLINED','WITHDRAWN','CANCELED','COMPLETED')),
  conversation_id    uuid UNIQUE REFERENCES conversations(id),
  created_by         uuid NOT NULL REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  status_changed_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trade_proposals_trade_offers CHECK (kind <> 'TRADE' OR offered_in_return IS NOT NULL),
  CONSTRAINT trade_proposals_thread CHECK (status NOT IN ('ACCEPTED','COMPLETED') OR conversation_id IS NOT NULL)
);
CREATE UNIQUE INDEX trade_proposals_one_open_per_org ON trade_proposals (listing_id, proposer_org_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE UNIQUE INDEX trade_proposals_one_accepted ON trade_proposals (listing_id) WHERE status = 'ACCEPTED';
CREATE INDEX trade_proposals_listing_idx ON trade_proposals (listing_id, status, created_at);
CREATE INDEX trade_proposals_proposer_idx ON trade_proposals (proposer_org_id, status, created_at DESC);
CREATE TRIGGER trade_proposals_touch BEFORE UPDATE ON trade_proposals FOR EACH ROW EXECUTE FUNCTION ics.touch_updated_at();

-- Append-only history of every status change and note.
CREATE TABLE trade_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id    uuid NOT NULL REFERENCES trade_listings(id),
  proposal_id   uuid REFERENCES trade_proposals(id),
  actor_user_id uuid REFERENCES users(id),
  actor_org_id  uuid REFERENCES organizations(id),
  event_type    text NOT NULL CHECK (event_type IN ('LISTING_CREATED','LISTING_UPDATED','LISTING_STATUS','PROPOSAL_CREATED','PROPOSAL_STATUS')),
  from_status   text,
  to_status     text,
  note          text CHECK (note IS NULL OR length(note) <= 2000),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX trade_events_listing_idx ON trade_events (listing_id, created_at);
CREATE INDEX trade_events_proposal_idx ON trade_events (proposal_id, created_at) WHERE proposal_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- State machines (enforced here, not only in code)
-- ---------------------------------------------------------------------------
CREATE FUNCTION ics.trade_actor() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('ics.actor_id', true), '')::uuid $$;
CREATE FUNCTION ics.trade_actor_org() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('ics.actor_org_id', true), '')::uuid $$;

CREATE FUNCTION ics.listing_transition_ok(p_from text, p_to text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_from, p_to) IN (('AVAILABLE','PAUSED'), ('PAUSED','AVAILABLE'), ('AVAILABLE','PENDING_TRADE'),
                            ('PENDING_TRADE','AVAILABLE'), ('PENDING_TRADE','COMPLETED'),
                            ('AVAILABLE','CLOSED'), ('PAUSED','CLOSED')) $$;

CREATE FUNCTION ics.proposal_transition_ok(p_from text, p_to text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_from, p_to) IN (('PENDING','ACCEPTED'), ('PENDING','DECLINED'), ('PENDING','WITHDRAWN'), ('PENDING','CANCELED'),
                            ('ACCEPTED','COMPLETED'), ('ACCEPTED','CANCELED')) $$;

CREATE FUNCTION ics.trade_listings_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor uuid := ics.trade_actor();
BEGIN
  IF actor IS NULL THEN RAISE EXCEPTION 'trade changes must identify the actor' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'AVAILABLE' THEN RAISE EXCEPTION 'a listing starts available' USING ERRCODE = '23514'; END IF;
    IF NOT ics.is_active_nonprofit(NEW.org_id) THEN
      RAISE EXCEPTION 'only active nonprofit organizations can post' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'listing ownership cannot change' USING ERRCODE = '42501';
  END IF;
  IF NEW.status <> OLD.status THEN
    IF NOT ics.listing_transition_ok(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'illegal listing status change % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    NEW.status_changed_at := now();
  ELSIF OLD.status NOT IN ('AVAILABLE','PAUSED') AND
        (NEW.title, NEW.description, NEW.category, NEW.item_condition, NEW.quantity, NEW.quantity_unit, NEW.exchange_type,
         NEW.looking_for, NEW.city, NEW.state, NEW.postal_code, NEW.county_id, NEW.pickup_notes)
        IS DISTINCT FROM
        (OLD.title, OLD.description, OLD.category, OLD.item_condition, OLD.quantity, OLD.quantity_unit, OLD.exchange_type,
         OLD.looking_for, OLD.city, OLD.state, OLD.postal_code, OLD.county_id, OLD.pickup_notes) THEN
    RAISE EXCEPTION 'a listing can be edited only while available or paused' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trade_listings_guard BEFORE INSERT OR UPDATE ON trade_listings FOR EACH ROW EXECUTE FUNCTION ics.trade_listings_guard();

CREATE FUNCTION ics.trade_listings_log() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO trade_events (listing_id, actor_user_id, actor_org_id, event_type, to_status)
    VALUES (NEW.id, ics.trade_actor(), ics.trade_actor_org(), 'LISTING_CREATED', NEW.status);
  ELSIF NEW.status <> OLD.status THEN
    INSERT INTO trade_events (listing_id, actor_user_id, actor_org_id, event_type, from_status, to_status, note)
    VALUES (NEW.id, ics.trade_actor(), ics.trade_actor_org(), 'LISTING_STATUS', OLD.status, NEW.status,
            nullif(current_setting('ics.event_note', true), ''));
  ELSE
    INSERT INTO trade_events (listing_id, actor_user_id, actor_org_id, event_type)
    VALUES (NEW.id, ics.trade_actor(), ics.trade_actor_org(), 'LISTING_UPDATED');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trade_listings_log AFTER INSERT OR UPDATE ON trade_listings FOR EACH ROW EXECUTE FUNCTION ics.trade_listings_log();

CREATE FUNCTION ics.trade_proposals_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor uuid := ics.trade_actor(); l trade_listings%ROWTYPE;
BEGIN
  IF actor IS NULL THEN RAISE EXCEPTION 'trade changes must identify the actor' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO l FROM trade_listings WHERE id = NEW.listing_id;
    IF NEW.status <> 'PENDING' THEN RAISE EXCEPTION 'a proposal starts pending' USING ERRCODE = '23514'; END IF;
    IF l.status <> 'AVAILABLE' THEN RAISE EXCEPTION 'this listing is not taking proposals' USING ERRCODE = '23514'; END IF;
    IF NEW.proposer_org_id = l.org_id THEN RAISE EXCEPTION 'an organization cannot claim its own listing' USING ERRCODE = '42501'; END IF;
    IF NOT ics.is_active_nonprofit(NEW.proposer_org_id) THEN
      RAISE EXCEPTION 'only active nonprofit organizations can propose' USING ERRCODE = '42501';
    END IF;
    IF NEW.quantity_requested > l.quantity THEN RAISE EXCEPTION 'more than the listing offers' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.listing_id <> OLD.listing_id OR NEW.proposer_org_id <> OLD.proposer_org_id OR NEW.kind <> OLD.kind
     OR NEW.message <> OLD.message OR NEW.offered_in_return IS DISTINCT FROM OLD.offered_in_return
     OR NEW.quantity_requested <> OLD.quantity_requested OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'a submitted proposal cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.conversation_id IS NOT NULL AND NEW.conversation_id IS DISTINCT FROM OLD.conversation_id THEN
    RAISE EXCEPTION 'the trade conversation cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF NEW.status <> OLD.status THEN
    IF NOT ics.proposal_transition_ok(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'illegal proposal status change % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    NEW.status_changed_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trade_proposals_guard BEFORE INSERT OR UPDATE ON trade_proposals FOR EACH ROW EXECUTE FUNCTION ics.trade_proposals_guard();

CREATE FUNCTION ics.trade_proposals_log() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO trade_events (listing_id, proposal_id, actor_user_id, actor_org_id, event_type, to_status)
    VALUES (NEW.listing_id, NEW.id, ics.trade_actor(), ics.trade_actor_org(), 'PROPOSAL_CREATED', NEW.status);
  ELSIF NEW.status <> OLD.status THEN
    INSERT INTO trade_events (listing_id, proposal_id, actor_user_id, actor_org_id, event_type, from_status, to_status, note)
    VALUES (NEW.listing_id, NEW.id, ics.trade_actor(), ics.trade_actor_org(), 'PROPOSAL_STATUS', OLD.status, NEW.status,
            nullif(current_setting('ics.event_note', true), ''));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trade_proposals_log AFTER INSERT OR UPDATE ON trade_proposals FOR EACH ROW EXECUTE FUNCTION ics.trade_proposals_log();

-- ---------------------------------------------------------------------------
-- Row-level security (reads). Writes go through trusted server code after a permission check.
-- ---------------------------------------------------------------------------
CREATE FUNCTION ics.viewer_proposed_on(p_listing uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT EXISTS (SELECT 1 FROM trade_proposals p WHERE p.listing_id = p_listing AND p.proposer_org_id = ANY (ics.viewer_approved_org_ids())) $$;

CREATE FUNCTION ics.can_view_trade_listing_row(p_id uuid, p_org uuid, p_status text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT ics.viewer_id() IS NOT NULL AND (
    ics.is_platform_admin()
    OR ics.is_member(p_org)
    OR (p_status IN ('AVAILABLE','PENDING_TRADE') AND ics.is_active_nonprofit(p_org) AND ics.viewer_in_active_nonprofit())
    OR ics.viewer_proposed_on(p_id)) $$;

CREATE FUNCTION ics.can_view_trade_listing(p_listing uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT coalesce((SELECT ics.can_view_trade_listing_row(l.id, l.org_id, l.status) FROM trade_listings l WHERE l.id = p_listing), false) $$;

CREATE FUNCTION ics.can_view_trade_proposal_row(p_listing uuid, p_proposer uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT ics.viewer_id() IS NOT NULL AND (
    ics.is_platform_admin()
    OR p_proposer = ANY (ics.viewer_approved_org_ids())
    OR EXISTS (SELECT 1 FROM trade_listings l WHERE l.id = p_listing AND l.org_id = ANY (ics.viewer_approved_org_ids()))) $$;

ALTER TABLE trade_listings ENABLE ROW LEVEL SECURITY;
CREATE POLICY trade_listings_select ON trade_listings FOR SELECT TO ics_app USING (ics.can_view_trade_listing_row(id, org_id, status));

ALTER TABLE trade_listing_photos ENABLE ROW LEVEL SECURITY;
CREATE POLICY trade_listing_photos_select ON trade_listing_photos FOR SELECT TO ics_app USING (ics.can_view_trade_listing(listing_id));

ALTER TABLE trade_proposals ENABLE ROW LEVEL SECURITY;
CREATE POLICY trade_proposals_select ON trade_proposals FOR SELECT TO ics_app USING (ics.can_view_trade_proposal_row(listing_id, proposer_org_id));

-- History: the owning organization sees its listing's events; a proposer sees its own proposal's events.
ALTER TABLE trade_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY trade_events_select ON trade_events FOR SELECT TO ics_app USING (
  ics.is_platform_admin()
  OR EXISTS (SELECT 1 FROM trade_listings l WHERE l.id = listing_id AND l.org_id = ANY (ics.viewer_approved_org_ids()))
  OR (proposal_id IS NOT NULL AND EXISTS (SELECT 1 FROM trade_proposals p WHERE p.id = proposal_id
                                            AND p.proposer_org_id = ANY (ics.viewer_approved_org_ids()))));

GRANT SELECT ON trade_listings, trade_listing_photos, trade_proposals, trade_events TO ics_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ics TO ics_app;
