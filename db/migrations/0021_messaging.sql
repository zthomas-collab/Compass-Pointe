-- 0021: real-time messaging between organizations.
--
-- Additive and reversible (drop the tables, functions and triggers below).
--  * Conversations are between ORGANIZATIONS, not individuals: every active member of a participating organization
--    sees the thread, so coordination survives staff changes and nobody's personal inbox becomes the system of record.
--    ORG_ADMIN and EDITOR members may post; VIEWER members read only.
--  * Two kinds. DIRECT: one per pair of organizations (vendor-to-vendor; the class rule lives in the service and in
--    ics.can_open_direct). TRADE: created when a Trading Post proposal is accepted (migration 0022).
--  * Messages are ordered by a per-conversation sequence number (conversations.last_seq is bumped under a row lock),
--    so ordering, unread counts and read receipts never depend on clock skew between app instances.
--  * Nobody outside the participating organizations reads a conversation through the request roles, platform
--    administrators included. Moderation, when it exists, is an audited system path.
--  * Writes go through trusted server code (system context) after an explicit permission check; request roles get
--    SELECT only, filtered by row-level security. No DELETE grant: a sender "deletes" by tombstoning (body cleared).
--  * After commit, inserts notify channel 'ics_realtime' with ids only (NOTIFY payloads are capped at 8000 bytes);
--    each app instance re-checks membership before pushing anything to a browser.

-- ---------------------------------------------------------------------------
-- Account class: which product features an organization gets.
-- One place to widen (for example, count COMMUNITY_ORGANIZATION as a nonprofit).
-- ---------------------------------------------------------------------------
CREATE FUNCTION ics.org_account_class(p_org uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT CASE o.org_type::text WHEN 'NONPROFIT' THEN 'NONPROFIT' WHEN 'VENDOR' THEN 'VENDOR' END
    FROM organizations o WHERE o.id = p_org $$;

CREATE FUNCTION ics.org_is_active(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT EXISTS (SELECT 1 FROM organizations o WHERE o.id = p_org AND o.status = 'APPROVED' AND NOT o.publication_suspended) $$;

-- Two active vendors may open a direct conversation.
CREATE FUNCTION ics.can_open_direct(p_a uuid, p_b uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT p_a <> p_b AND ics.org_is_active(p_a) AND ics.org_is_active(p_b)
     AND ics.org_account_class(p_a) = 'VENDOR' AND ics.org_account_class(p_b) = 'VENDOR' $$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
CREATE TABLE conversations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL CHECK (kind IN ('DIRECT','TRADE')),
  subject         text CHECK (subject IS NULL OR length(subject) BETWEEN 1 AND 200),
  -- DIRECT only: the pair, stored in a fixed order so the pair is unique.
  direct_org_a    uuid REFERENCES organizations(id),
  direct_org_b    uuid REFERENCES organizations(id),
  last_seq        bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  last_message_at timestamptz,
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversations_direct_pair CHECK ((kind = 'DIRECT') = (direct_org_a IS NOT NULL AND direct_org_b IS NOT NULL)),
  CONSTRAINT conversations_direct_order CHECK (direct_org_a IS NULL OR direct_org_a < direct_org_b)
);
CREATE UNIQUE INDEX conversations_direct_pair_uq ON conversations (direct_org_a, direct_org_b) WHERE kind = 'DIRECT';
CREATE INDEX conversations_recent_idx ON conversations (last_message_at DESC NULLS LAST);
CREATE TRIGGER conversations_touch BEFORE UPDATE ON conversations FOR EACH ROW EXECUTE FUNCTION ics.touch_updated_at();

CREATE TABLE conversation_participants (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  org_id          uuid NOT NULL REFERENCES organizations(id),
  joined_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, org_id)
);
CREATE INDEX conversation_participants_org_idx ON conversation_participants (org_id, conversation_id);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq             bigint NOT NULL CHECK (seq > 0),
  sender_user_id  uuid NOT NULL REFERENCES users(id),
  sender_org_id   uuid NOT NULL REFERENCES organizations(id),
  kind            text NOT NULL DEFAULT 'TEXT' CHECK (kind IN ('TEXT','SYSTEM')),
  body            text CHECK (body IS NULL OR length(body) BETWEEN 1 AND 4000),
  -- Idempotency key from the sending browser: a retried send never posts twice.
  client_msg_id   uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  UNIQUE (conversation_id, seq),
  CONSTRAINT messages_body_or_deleted CHECK ((deleted_at IS NULL) = (body IS NOT NULL))
);
CREATE UNIQUE INDEX messages_client_uq ON messages (sender_user_id, client_msg_id) WHERE client_msg_id IS NOT NULL;
CREATE INDEX messages_sender_idx ON messages (sender_user_id, created_at DESC);
-- Inbox search over message text ('simple' config: no language stemming, works for names and part numbers).
CREATE INDEX messages_body_fts ON messages USING gin (to_tsvector('simple', coalesce(body, '')));

-- Files on a message. Bytes live in the private object store; served only to readers of the conversation.
-- (The upload route arrives with the messaging UI; images are re-encoded, PDFs malware-scanned, as elsewhere.)
CREATE TABLE message_attachments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id   uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  storage_key  text NOT NULL UNIQUE,
  content_type text NOT NULL CHECK (content_type IN ('image/webp','application/pdf')),
  byte_size    integer NOT NULL CHECK (byte_size BETWEEN 1 AND 10485760),
  file_name    text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 200),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX message_attachments_message_idx ON message_attachments (message_id);

-- Per-user read position. Unread = messages after last_read_seq not sent by the user.
CREATE TABLE conversation_reads (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id          uuid NOT NULL REFERENCES organizations(id),
  last_read_seq   bigint NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, user_id)
);

-- Last heartbeat of a live real-time connection. Written by the server only; read through the service.
CREATE TABLE user_presence (
  user_id      uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------
-- Conversations the viewer can read: those of the approved, publishing organizations they actively belong to.
CREATE FUNCTION ics.viewer_conversation_ids() RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT coalesce(array_agg(DISTINCT p.conversation_id), '{}') FROM conversation_participants p
   WHERE p.org_id = ANY (ics.viewer_approved_org_ids()) $$;

CREATE FUNCTION ics.can_read_conversation(p_conv uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT EXISTS (SELECT 1 FROM conversation_participants p
                  WHERE p.conversation_id = p_conv AND p.org_id = ANY (ics.viewer_approved_org_ids())) $$;

-- (SELECT fn()) makes the array an InitPlan: computed once per query, not once per row.
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
CREATE POLICY conversations_select ON conversations FOR SELECT TO ics_app
  USING (id = ANY ((SELECT ics.viewer_conversation_ids())::uuid[]));

ALTER TABLE conversation_participants ENABLE ROW LEVEL SECURITY;
CREATE POLICY conversation_participants_select ON conversation_participants FOR SELECT TO ics_app
  USING (conversation_id = ANY ((SELECT ics.viewer_conversation_ids())::uuid[]));

ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY messages_select ON messages FOR SELECT TO ics_app
  USING (conversation_id = ANY ((SELECT ics.viewer_conversation_ids())::uuid[]));

ALTER TABLE message_attachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY message_attachments_select ON message_attachments FOR SELECT TO ics_app
  USING (EXISTS (SELECT 1 FROM messages m WHERE m.id = message_id AND m.conversation_id = ANY ((SELECT ics.viewer_conversation_ids())::uuid[])));

-- Read positions are visible to the other side (read receipts).
ALTER TABLE conversation_reads ENABLE ROW LEVEL SECURITY;
CREATE POLICY conversation_reads_select ON conversation_reads FOR SELECT TO ics_app
  USING (conversation_id = ANY ((SELECT ics.viewer_conversation_ids())::uuid[]));

ALTER TABLE user_presence ENABLE ROW LEVEL SECURITY; -- no policy, no grant: service only

GRANT SELECT ON conversations, conversation_participants, messages, message_attachments, conversation_reads TO ics_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ics TO ics_app;

-- ---------------------------------------------------------------------------
-- Real-time notifications (delivered on commit; rolled-back work never notifies)
-- ---------------------------------------------------------------------------
CREATE FUNCTION ics.conversation_org_ids(p_conv uuid) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, ics AS $$
  SELECT coalesce(array_agg(org_id), '{}') FROM conversation_participants WHERE conversation_id = p_conv $$;

CREATE FUNCTION ics.notify_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at THEN RETURN NEW; END IF;
  PERFORM pg_notify('ics_realtime', json_build_object(
    't', CASE WHEN TG_OP = 'INSERT' THEN 'message' ELSE 'message_deleted' END,
    'c', NEW.conversation_id, 'id', NEW.id, 'seq', NEW.seq, 'o', ics.conversation_org_ids(NEW.conversation_id))::text);
  RETURN NEW;
END $$;
CREATE TRIGGER messages_notify AFTER INSERT OR UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION ics.notify_message();

CREATE FUNCTION ics.notify_read() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.last_read_seq = OLD.last_read_seq THEN RETURN NEW; END IF;
  PERFORM pg_notify('ics_realtime', json_build_object(
    't', 'read', 'c', NEW.conversation_id, 'u', NEW.user_id, 'org', NEW.org_id, 'seq', NEW.last_read_seq,
    'o', ics.conversation_org_ids(NEW.conversation_id))::text);
  RETURN NEW;
END $$;
CREATE TRIGGER conversation_reads_notify AFTER INSERT OR UPDATE ON conversation_reads FOR EACH ROW EXECUTE FUNCTION ics.notify_read();

-- A message's sender must belong to a participating organization, and sequence numbers come from the conversation.
CREATE FUNCTION ics.messages_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM conversation_participants WHERE conversation_id = NEW.conversation_id AND org_id = NEW.sender_org_id) THEN
      RAISE EXCEPTION 'sender organization is not in this conversation' USING ERRCODE = '42501';
    END IF;
    IF NEW.seq <> (SELECT last_seq FROM conversations WHERE id = NEW.conversation_id) THEN
      RAISE EXCEPTION 'message sequence out of order' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- Messages are append-only. The one change: the sender's tombstone, which clears the body and keeps the slot.
  IF NEW.id <> OLD.id OR NEW.conversation_id <> OLD.conversation_id OR NEW.seq <> OLD.seq OR NEW.sender_user_id <> OLD.sender_user_id
     OR NEW.sender_org_id <> OLD.sender_org_id OR NEW.kind <> OLD.kind OR NEW.created_at <> OLD.created_at
     OR (OLD.deleted_at IS NOT NULL) OR (NEW.deleted_at IS NULL AND NEW.body IS DISTINCT FROM OLD.body) THEN
    RAISE EXCEPTION 'messages cannot be edited' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER messages_guard BEFORE INSERT OR UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION ics.messages_guard();
