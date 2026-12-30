\set ON_ERROR_STOP on
\getenv directus_password DIRECTUS_DB_PASSWORD
\getenv ro_password UNREEL_RO_PASSWORD
\getenv ledger_host LEDGER_HOST
\getenv ledger_port LEDGER_PORT
\getenv ledger_db LEDGER_DATABASE

BEGIN;
CREATE EXTENSION IF NOT EXISTS postgres_fdw;
CREATE SCHEMA IF NOT EXISTS ledger_fdw;
REVOKE ALL ON SCHEMA ledger_fdw FROM PUBLIC;
SELECT 'CREATE ROLE directus_app'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'directus_app') \gexec
ALTER ROLE directus_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
SELECT format('ALTER ROLE directus_app PASSWORD %L', :'directus_password') \gexec
GRANT USAGE, CREATE ON SCHEMA public TO directus_app;

CREATE SERVER IF NOT EXISTS unreel_ledger FOREIGN DATA WRAPPER postgres_fdw
  OPTIONS (host :'ledger_host', port :'ledger_port', dbname :'ledger_db', updatable 'false', truncatable 'false');
REVOKE ALL ON FOREIGN SERVER unreel_ledger FROM PUBLIC, directus_app;
CREATE USER MAPPING IF NOT EXISTS FOR directus_app SERVER unreel_ledger
  OPTIONS (user 'unreel_ro', password :'ro_password');
ALTER USER MAPPING FOR directus_app SERVER unreel_ledger OPTIONS (SET password :'ro_password');

-- Directus introspects ordinary tables with a primary key. These empty parents expose
-- the foreign children via ordinary SELECT, while the remote tables supply every row.
CREATE TABLE IF NOT EXISTS public.users (
  id uuid PRIMARY KEY,
  email text,
  credits integer,
  status text,
  plan text,
  subscription_status text,
  subscription_renews_at timestamptz,
  external_customer_id text,
  created_at timestamptz
);
CREATE TABLE IF NOT EXISTS public.credit_logs (
  id uuid PRIMARY KEY,
  user_id uuid REFERENCES public.users (id),
  idempotency_key text,
  type text,
  delta integer,
  balance_after integer,
  tier text,
  note text,
  created_at timestamptz
);
CREATE FOREIGN TABLE IF NOT EXISTS ledger_fdw.users () INHERITS (public.users)
  SERVER unreel_ledger OPTIONS (schema_name 'public', table_name 'users');
CREATE FOREIGN TABLE IF NOT EXISTS ledger_fdw.credit_logs () INHERITS (public.credit_logs)
  SERVER unreel_ledger OPTIONS (schema_name 'public', table_name 'credit_logs');

REVOKE ALL ON public.users, public.credit_logs FROM PUBLIC, directus_app;
GRANT SELECT ON public.users, public.credit_logs TO directus_app;
COMMIT;
