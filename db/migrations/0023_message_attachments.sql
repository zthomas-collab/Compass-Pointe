-- Message attachments: upload first, then attach to the message being sent.
--
-- A file is uploaded into a conversation by a person who may post there and is held "pending" (message_id NULL),
-- visible to nobody else. Sending a message attaches the sender's own pending files from the same conversation,
-- once; after that the row never changes. Pending files left unattached are purged by the service after a day.
-- Readers see an attachment only through its message (the existing row-level policy joins on message_id).

-- An attachment-only message has an empty body.
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_body_check;
ALTER TABLE messages ADD CONSTRAINT messages_body_len CHECK (body IS NULL OR length(body) <= 4000);

ALTER TABLE message_attachments
  ALTER COLUMN message_id DROP NOT NULL,
  ADD COLUMN conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  ADD COLUMN uploaded_by uuid NOT NULL REFERENCES users(id),
  ADD COLUMN sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  -- CLEAN after a malware scan; NOT_SCANNED only in development (production refuses uploads without a scanner).
  ADD COLUMN scan_status text NOT NULL CHECK (scan_status IN ('CLEAN','NOT_SCANNED'));

CREATE INDEX message_attachments_pending_idx ON message_attachments (uploaded_by, created_at) WHERE message_id IS NULL;

CREATE FUNCTION ics.message_attachments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.message_id IS NOT NULL THEN
      RAISE EXCEPTION 'attachments are uploaded first, then attached' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.message_id IS NOT NULL OR NEW.message_id IS NULL
     OR NEW.id <> OLD.id OR NEW.conversation_id <> OLD.conversation_id OR NEW.uploaded_by <> OLD.uploaded_by
     OR NEW.storage_key <> OLD.storage_key OR NEW.content_type <> OLD.content_type OR NEW.byte_size <> OLD.byte_size
     OR NEW.file_name <> OLD.file_name OR NEW.sha256 <> OLD.sha256 OR NEW.scan_status <> OLD.scan_status
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'attachments cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = NEW.message_id AND m.conversation_id = NEW.conversation_id
                    AND m.sender_user_id = NEW.uploaded_by AND m.kind = 'TEXT' AND m.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'attachment does not belong to this message' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER message_attachments_guard BEFORE INSERT OR UPDATE ON message_attachments
  FOR EACH ROW EXECUTE FUNCTION ics.message_attachments_guard();
