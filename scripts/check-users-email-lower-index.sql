-- Post-apply check for migrations/0016_users_email_lower_unique.sql (read-only).
-- Expect exactly one row with indisvalid = true and indisready = true.
-- No row: the migration has not run. indisvalid = false: the CONCURRENTLY build
-- failed; run  DROP INDEX CONCURRENTLY IF EXISTS users_email_lower_unique_idx;
-- fix the duplicates (scripts/check-users-email-case-duplicates.sql), re-run 0016.
SELECT c.relname      AS index_name,
       i.indisvalid,
       i.indisready,
       pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relname = 'users_email_lower_unique_idx';
