-- =====================================================================
-- Patient WhatsApp-channel invite stamp — additive
-- Olu Eye Clinic EMR  ·  branch feature/holiday-replies-channel-invite  ·  2026-12-18
--
-- WHY THIS EXISTS
--   During the holiday reply period, when Iris sends a free-form reply to a
--   patient who has not yet been invited, she appends a one-line invite to the
--   clinic's WhatsApp channel. It must go out AT MOST ONCE per patient, ever.
--   This column records when that invite was first appended; a non-null value
--   means "already invited — never append again". Mirrors the existing
--   review_request_sent_at stamp.
--
-- HOW
--   Nullable timestamptz, default NULL. The webhook sets it to now() the first
--   time it appends the invite for a patient; it is read per-patient by id, so
--   no index is needed. Legacy rows are NULL = not yet invited (correct).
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
  'When Iris first appended the WhatsApp-channel invite to a free-form reply. NULL = not yet invited; set once, never re-invite.';

-- =====================================================================
-- End of migration.
-- =====================================================================
