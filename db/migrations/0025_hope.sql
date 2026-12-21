-- 0025: HOPE, the organization's AI operations assistant.
--
-- Additive and reversible (drop both tables).
--  * hope_profiles: one Operating Guidelines Profile per organization, saved only after a staff member confirms it.
--  * hope_messages: each member's own conversation with HOPE inside one organization.
-- Read and written only by the connection (system) role after the service checks active membership; row-level
-- security is on with no policies, so no request role can read either table.

CREATE TABLE hope_profiles (
  org_id       uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  profile      text NOT NULL CHECK (length(profile) BETWEEN 1 AND 8000),
  confirmed_by uuid NOT NULL REFERENCES users(id),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER hope_profiles_touch BEFORE UPDATE ON hope_profiles FOR EACH ROW EXECUTE FUNCTION ics.touch_updated_at();
ALTER TABLE hope_profiles ENABLE ROW LEVEL SECURITY;

CREATE TABLE hope_messages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('user','assistant')),
  content    text NOT NULL CHECK (length(content) BETWEEN 1 AND 20000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hope_messages_thread_idx ON hope_messages (org_id, user_id, created_at DESC);
ALTER TABLE hope_messages ENABLE ROW LEVEL SECURITY;
