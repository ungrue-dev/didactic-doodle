BEGIN;
CREATE SCHEMA IF NOT EXISTS vadarod_private;
REVOKE ALL ON SCHEMA vadarod_private FROM PUBLIC;
DO $migration$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname='vadarod_bank_runtime') THEN
    CREATE ROLE vadarod_bank_runtime NOLOGIN;
  END IF;
  IF to_regclass('public.vadarod_demo_sessions') IS NOT NULL THEN
    ALTER TABLE public.vadarod_demo_sessions SET SCHEMA vadarod_private;
  END IF;
END
$migration$;
CREATE TABLE IF NOT EXISTS vadarod_private.vadarod_demo_sessions (
  id uuid PRIMARY KEY,
  token text UNIQUE NOT NULL,
  proposal text UNIQUE NOT NULL,
  expires bigint NOT NULL,
  state jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS vadarod_demo_session_expiry ON vadarod_private.vadarod_demo_sessions(expires);
REVOKE ALL ON TABLE vadarod_private.vadarod_demo_sessions FROM PUBLIC, vadarod_bank_runtime;
GRANT USAGE ON SCHEMA vadarod_private TO vadarod_bank_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE(state) ON vadarod_private.vadarod_demo_sessions TO vadarod_bank_runtime;
COMMIT;
