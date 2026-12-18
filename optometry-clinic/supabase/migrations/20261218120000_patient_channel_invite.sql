-- =====================================================================
-- Patient WhatsApp-channel invite stamp — additive
-- Olu Eye Clinic EMR  ·  branch feature/holiday-replies-channel-invite  ·  2026-12-18
--
-- WHY THIS EXISTS
--   Iris appends a one-line invite to the clinic's WhatsApp channel on a
--   patient's first reply of the day during the holiday closure window, and once
--   per channel_invite_interval_days (an app setting; default 30) after it. This
--   column records the LAST time the invite was appended for a patient — it is
--   updated on every append, not set-once. The webhook derives both "first reply
--   of the day" (the stored day != today, Lagos) and the post-window interval
--   from it. Mirrors the review_request_sent_at stamp.
--
-- HOW
--   Nullable timestamptz, default NULL. The webhook sets it to now() each time it
--   appends the invite; it is read per-patient by id, so no index is needed.
--   Legacy rows are NULL = never invited (correct — they get invited next time).
--
-- NON-NEGOTIABLES HONOURED (see CLAUDE.md):
--   * Additive only — one nullable column; nothing dropped or rewritten.
--   * Idempotent: safe to run twice (add column if not exists).
--   * No RLS change: patients already has its policies; the webhook writes via
--     the service-role client.
--
-- ONE DATABASE: preview and production share this Supabase project — run ONCE
-- (Supabase SQL editor) before the code that reads/writes it goes live.
-- =====================================================================

alter table patients
  add column if not exists channel_invite_sent_at timestamptz;

comment on column patients.channel_invite_sent_at is
  'Last time Iris appended the WhatsApp-channel invite to a free-form reply (updated each append). Drives "first reply of the day" during the holiday window and the once-per-N-days cadence after it. NULL = never invited.';

-- =====================================================================
-- End of migration.
-- =====================================================================
