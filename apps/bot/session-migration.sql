BEGIN;
CREATE SCHEMA IF NOT EXISTS vadarod_chat;
REVOKE ALL ON SCHEMA vadarod_chat FROM PUBLIC;
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='vadarod_chat_runtime') THEN
   CREATE ROLE vadarod_chat_runtime NOLOGIN;
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS vadarod_chat.sessions (
 id uuid PRIMARY KEY,
 created timestamptz NOT NULL DEFAULT now(),
 expires timestamptz NOT NULL DEFAULT now()+interval '1 minute',
 data jsonb CHECK (octet_length(data::text)<=8192)
);
REVOKE ALL ON vadarod_chat.sessions FROM PUBLIC, vadarod_chat_runtime;
GRANT USAGE ON SCHEMA vadarod_chat TO vadarod_chat_runtime;
GRANT SELECT, INSERT(id), UPDATE(data,expires), DELETE ON vadarod_chat.sessions TO vadarod_chat_runtime;
COMMIT;
