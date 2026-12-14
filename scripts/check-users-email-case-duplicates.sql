-- Pre-check for migrations/0016_users_email_lower_unique.sql (read-only).
-- Lists every group of users whose emails differ only by case, using exactly
-- the index's key (lower(email)) and filter (email IS NOT NULL AND email <> '').
-- The migration's unique index fails while any group exists; resolve each
-- group by hand (merge, rename or deactivate the extra accounts) first.
SELECT lower(email)                             AS email_key,
       count(*)                                 AS accounts,
       array_agg(id ORDER BY created_at)        AS user_ids,
       array_agg(email ORDER BY created_at)     AS stored_emails,
       array_agg(role::text ORDER BY created_at) AS roles,
       array_agg(is_active ORDER BY created_at) AS active
FROM users
WHERE email IS NOT NULL AND email <> ''
GROUP BY lower(email)
HAVING count(*) > 1
ORDER BY accounts DESC, email_key;
