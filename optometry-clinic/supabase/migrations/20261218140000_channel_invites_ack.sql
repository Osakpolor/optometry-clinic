-- =====================================================================
-- Holiday acknowledgement stamp on channel_invites — additive
-- Olu Eye Clinic EMR  ·  branch fix/iris-holiday-replies  ·  2026-12-18
--
-- WHY THIS EXISTS
--   After the holiday broadcast, a sender who received the notice and replies
--   with a short "ok / thanks / amen / emoji" gets ONE fixed festive reply
--   (skipping Claude). It must go out at most once per sender; a second
--   acknowledgement gets no reply. This column records when that one-time reply
--   was sent, keyed (via the existing channel_invites row) by canonical phone so
--   known patients and unknown numbers alike are covered.
--
-- HOW
--   Nullable timestamptz, default NULL (= not yet acknowledged). The webhook
--   upserts it on the channel_invites row for the sender's canonical phone.
--
-- NON-NEGOTIABLES HONOURED (see CLAUDE.md):
--   * Additive only — one nullable column on an existing table.
--   * Idempotent: safe to run twice (add column if not exists).
--   * No RLS change: channel_invites already has RLS on (service-role only).
--
-- ONE DATABASE: preview and production share this Supabase project — run ONCE
-- (Supabase SQL editor) before the code that reads/writes it goes live. Requires
-- 20261218130000_channel_invites.sql to have been applied first.
-- =====================================================================

alter table channel_invites
  add column if not exists ack_reply_sent_at timestamptz;

comment on column channel_invites.ack_reply_sent_at is
  'When the one-time holiday acknowledgement auto-reply was sent to this phone. NULL = not yet sent; a second short acknowledgement gets no reply.';

-- =====================================================================
-- End of migration.
-- =====================================================================
