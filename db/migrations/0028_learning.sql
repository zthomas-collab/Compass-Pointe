-- 0028: learning library (/learn): YouTube videos and plain-text articles, reviewed before publication.
--
-- Additive and reversible: DROP VIEW public_learning_resources; DROP TABLE learning_resources; DROP FUNCTION ics.learning_guard.
--  * Only the 11-character YouTube id is stored, never a pasted link or markup. The player address is built in code.
--  * Articles are plain text, rendered as escaped text.
--  * Request roles only read. Anonymous visitors read public_learning_resources, which has no review note or submitter.

CREATE TABLE learning_resources (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title            text NOT NULL CHECK (length(title) BETWEEN 5 AND 140),
  description      text NOT NULL CHECK (length(description) BETWEEN 10 AND 600),
  category         text NOT NULL CHECK (category IN
                   ('PREPAREDNESS','VOLUNTEER_ONBOARDING','RESOURCE_REQUESTS','APPLICATION_WALKTHROUGH','RECOVERY','SAFETY','OTHER')),
  kind             text NOT NULL CHECK (kind IN ('VIDEO','ARTICLE')),
  youtube_id       text CHECK (youtube_id ~ '^[A-Za-z0-9_-]{11}$'),
  body             text CHECK (length(body) BETWEEN 50 AND 20000),
  org_id           uuid REFERENCES organizations(id),
  submitted_by     uuid NOT NULL REFERENCES users(id),
  status           text NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (status IN ('PENDING_REVIEW','PUBLISHED','REJECTED','ARCHIVED')),
  revision         integer NOT NULL DEFAULT 1,  -- grows with every edit, so a decision applies only to what was read
  review_note      text CHECK (length(review_note) <= 1000),
  reviewed_by      uuid REFERENCES users(id),
  last_reviewed_at timestamptz,
  published_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'VIDEO') = (youtube_id IS NOT NULL) AND (kind = 'ARTICLE') = (body IS NOT NULL)),
  CHECK ((status = 'PUBLISHED') = (published_at IS NOT NULL)),
  CHECK (status <> 'REJECTED' OR review_note IS NOT NULL)
);
CREATE INDEX learning_status_idx ON learning_resources (status, created_at);
CREATE INDEX learning_org_idx ON learning_resources (org_id) WHERE org_id IS NOT NULL;
CREATE INDEX learning_submitter_idx ON learning_resources (submitted_by);
CREATE TRIGGER learning_touch BEFORE UPDATE ON learning_resources FOR EACH ROW EXECUTE FUNCTION ics.touch_updated_at();

CREATE FUNCTION ics.learning_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.kind, NEW.submitted_by, NEW.org_id, NEW.created_at) IS DISTINCT FROM (OLD.kind, OLD.submitted_by, OLD.org_id, OLD.created_at) THEN
    RAISE EXCEPTION 'kind, organization and submitter cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF NEW.status <> OLD.status AND (OLD.status, NEW.status) NOT IN (
    ('PENDING_REVIEW','PUBLISHED'), ('PENDING_REVIEW','REJECTED'), ('REJECTED','PENDING_REVIEW'),
    ('PUBLISHED','ARCHIVED'), ('PUBLISHED','PENDING_REVIEW'), ('ARCHIVED','PUBLISHED')
  ) THEN
    RAISE EXCEPTION 'illegal status change % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER learning_guard_trg BEFORE UPDATE ON learning_resources FOR EACH ROW EXECUTE FUNCTION ics.learning_guard();

-- Executives read everything; members read their organization's items; an item without one belongs to who submitted it.
ALTER TABLE learning_resources ENABLE ROW LEVEL SECURITY;
CREATE POLICY learning_select ON learning_resources FOR SELECT TO ics_app USING (
  ics.is_platform_admin()
  OR (org_id IS NULL AND submitted_by = ics.viewer_id())
  OR org_id = ANY (ics.viewer_approved_org_ids()));
GRANT SELECT ON learning_resources TO ics_app;

-- Published items only, and none from a suspended organization. The name appears only if the organization is listed in Contacts.
CREATE VIEW public_learning_resources AS
SELECT l.id, l.title, l.description, l.category, l.kind, l.youtube_id, l.body, l.published_at, l.last_reviewed_at,
       CASE WHEN o.profile_status = 'APPROVED' AND o.directory_consent_at IS NOT NULL THEN o.display_name END AS org_name
  FROM learning_resources l LEFT JOIN organizations o ON o.id = l.org_id
 WHERE l.status = 'PUBLISHED' AND (l.org_id IS NULL OR (o.status = 'APPROVED' AND NOT o.publication_suspended));
GRANT SELECT ON public_learning_resources TO ics_anon, ics_app;
