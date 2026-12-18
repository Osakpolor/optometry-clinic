-- =====================================================================
-- Channel-invite tracking by canonical phone — additive (new table)
-- Olu Eye Clinic EMR  ·  branch feature/holiday-replies-channel-invite  ·  2026-12-18
--
-- WHY THIS EXISTS
--   Iris appends a one-line holiday closure notice + a WhatsApp-channel invite on
--   a sender's FIRST reply each clinic day during the closure window, and the
--   invite once per channel_invite_interval_days (app setting; default 30) after
--   it. This must cover EVERY sender — known patients, leads, and unknown numbers
--   alike — so the "last invite" state is keyed by CANONICAL phone (the bare
--   local number from normalizePhone()), not by a patient id. One physical number
--   stored in different formats (08…, 234…, +234…) collapses to one row.
--
--   Supersedes the earlier patients.channel_invite_sent_at approach (that column,
--   if it was already created, is now UNUSED and may be dropped — see the branch
--   notes; it is intentionally left untouched here to avoid a destructive change).
--
-- HOW
--   phone_canon is the primary key. The webhook upserts last_sent_at = now() each
--   time it appends the invite; it derives "first reply of the day" (stored Lagos
--   day != today) and the post-window interval from last_sent_at. PK gives the
--   only lookup index needed.
--
-- NON-NEGOTIABLES HONOURED (see CLAUDE.md):
--   * Additive only — a brand-new table; nothing else changed.
--   * Idempotent: safe to run twice (create table / policy if not exists).
--   * RLS ON with NO browser policy — only the webhook touches this, through the
--     service-role client (which bypasses RLS). Mirrors the broadcasts tables.
--
-- ONE DATABASE: preview and production share this Supabase project — run ONCE
-- (Supabase SQL editor) before the code that reads/writes it goes live.
-- =====================================================================

create table if not exists channel_invites (
  phone_canon  text primary key,                 -- normalizePhone() canonical local number
  last_sent_at timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

comment on table channel_invites is
  'Last time Iris appended the WhatsApp-channel invite to a free-form reply, keyed by canonical phone (normalizePhone) so known patients, leads and unknown numbers are all tracked. Drives "first reply of the day" during the holiday closure window and the once-per-N-days invite cadence after it.';

alter table channel_invites enable row level security;

-- =====================================================================
-- End of migration.
-- =====================================================================
