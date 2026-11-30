-- One-time, browser-bound Staff OAuth requests. No Google tokens are persisted.
CREATE TABLE staff_google_login_challenges (
  state_hash CHAR(64) PRIMARY KEY,
  browser_hash CHAR(64) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX staff_google_login_expiry_idx ON staff_google_login_challenges(expires_at);
ALTER TABLE staff_google_login_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON staff_google_login_challenges FROM PUBLIC;
CREATE POLICY dart_staff_google_runtime ON staff_google_login_challenges TO PUBLIC
  USING (current_user='dart_app_runtime') WITH CHECK (current_user='dart_app_runtime');
DO $$
DECLARE target_role TEXT;
BEGIN
  FOREACH target_role IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=target_role) THEN
      EXECUTE format('REVOKE ALL ON staff_google_login_challenges FROM %I',target_role);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dart_app_runtime') THEN
    GRANT SELECT,INSERT,UPDATE,DELETE ON staff_google_login_challenges TO dart_app_runtime;
  END IF;
END $$;
