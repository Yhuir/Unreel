\set ON_ERROR_STOP on
BEGIN;
SELECT 'CREATE ROLE unreel_ro'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'unreel_ro') \gexec
ALTER ROLE unreel_ro LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
\getenv ro_password UNREEL_RO_PASSWORD
SELECT format('ALTER ROLE unreel_ro PASSWORD %L', :'ro_password') \gexec

REVOKE CREATE ON SCHEMA public FROM PUBLIC, unreel_ro;
GRANT USAGE ON SCHEMA public TO unreel_ro;
REVOKE ALL ON public.users, public.credit_logs FROM PUBLIC, unreel_ro;
REVOKE SELECT (password_hash) ON public.users FROM PUBLIC, unreel_ro;

-- Exclude password_hash even when the operator uses an administrator account in Directus.
GRANT SELECT (id, email, credits, status, plan, subscription_status, subscription_renews_at, external_customer_id, created_at)
  ON public.users TO unreel_ro;
GRANT SELECT ON public.credit_logs TO unreel_ro;
COMMIT;
