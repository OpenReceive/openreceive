-- PostgREST logs in as authenticator and Supabase Auth as supabase_auth_admin,
-- as on Supabase.
alter role authenticator with password 'shop';
alter role supabase_auth_admin with password 'shop';

-- Supabase's default since 2026: a table or function made in public is granted
-- to no API role, service_role included, until a migration grants it.
-- https://supabase.com/changelog/45329
alter default privileges for role postgres in schema public
  revoke select, insert, update, delete on tables from anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke usage, select on sequences from anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke execute on functions from anon, authenticated, service_role;
