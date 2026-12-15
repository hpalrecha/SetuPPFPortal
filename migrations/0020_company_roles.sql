-- Company roles NSM / ASM / ACCOUNTS and INSTALLER_PARTNER (same access as DETAILING_PARTNER).
-- Additive; safe to re-run. ALTER TYPE ... ADD VALUE must run outside a transaction block.
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'NSM';
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'ASM';
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'ACCOUNTS';
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'INSTALLER_PARTNER';
-- ASM: dealership ids the Area Sales Manager covers.
ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_dealership_ids jsonb;
