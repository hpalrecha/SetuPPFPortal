-- Photo / logo for OEMs, dealerships and showrooms (shown on their cards). Additive; safe to re-run.
ALTER TABLE oems ADD COLUMN IF NOT EXISTS photo_url text;
ALTER TABLE dealerships ADD COLUMN IF NOT EXISTS photo_url text;
ALTER TABLE showrooms ADD COLUMN IF NOT EXISTS photo_url text;
