-- WhatsApp consent / opt-out per phone for the notification engine. Additive; safe to re-run.
CREATE TABLE IF NOT EXISTS notify_contact_prefs (
  phone text PRIMARY KEY,
  status text NOT NULL,
  consent_sent_at timestamp,
  replied_at timestamp,
  reply text,
  updated_at timestamp NOT NULL DEFAULT now()
);
