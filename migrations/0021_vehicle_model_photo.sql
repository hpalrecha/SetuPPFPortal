-- Photo for each vehicle model (shown on the Vehicle Data Management cards). Additive; safe to re-run.
ALTER TABLE vehicle_models ADD COLUMN IF NOT EXISTS photo_url text;
