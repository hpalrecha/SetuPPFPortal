-- Case-insensitive unique email for users (security review N3/R2, Director ERP login).
-- users.email is already UNIQUE, but case-sensitively: "MD@x.in" and "md@x.in"
-- could be two accounts, which lets anyone block the Director ERP login (it
-- matches emails case-insensitively and refuses on more than one row).
--
-- NOT APPLIED AUTOMATICALLY. Before running this:
--   1. Run scripts/check-users-email-case-duplicates.sql. It must return NO rows.
--      If it lists any, an admin merges / renames / deactivates the extra
--      accounts by hand first, otherwise this CREATE UNIQUE INDEX fails.
--   2. Run this file.
--   3. After it runs, check the index is VALID:
--        scripts/check-users-email-lower-index.sql   (must return indisvalid = true)
--      If the CONCURRENTLY build failed (a duplicate, or a row inserted between
--      the pre-check and the build), Postgres leaves an INVALID index with this
--      name, and re-running this file would then SKIP it (IF NOT EXISTS) while
--      enforcing nothing. In that case:
--        DROP INDEX CONCURRENTLY IF EXISTS users_email_lower_unique_idx;
--      fix the duplicates (step 1), then run this file again and re-check.
--   4. Optionally lower-case stored emails (commented UPDATE at the end), only
--      once step 3 shows a valid index.
-- Idempotent. Blank emails are excluded (legacy rows may hold '').
-- CONCURRENTLY avoids locking users during the build; it cannot run inside a
-- transaction block, so run this file on its own (e.g. psql -f).

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS users_email_lower_unique_idx
  ON users (lower(email))
  WHERE email IS NOT NULL AND email <> '';

-- Optional normalisation (run separately, only AFTER the index is valid; the
-- app's email lookups are case-insensitive, so lower-casing stored emails does
-- not break sign-in):
-- UPDATE users SET email = lower(trim(email)) WHERE email IS NOT NULL AND email <> lower(trim(email));
