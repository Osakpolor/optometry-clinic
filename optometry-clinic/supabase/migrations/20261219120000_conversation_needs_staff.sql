-- =====================================================================
-- "Needs staff" flag on conversation_controls — additive
-- Olu Eye Clinic EMR  ·  branch fix/iris-events-and-handoff  ·  2026-12-19
--
-- WHY THIS EXISTS
--   Iris must have a REAL way to flag a conversation for a human (complaints,
--   feedback, anything she can't handle) — and she must not tell a patient she
--   has "passed this on" unless a flag was actually set. This adds that flag to
--   the existing per-phone conversation_controls row, so it sits alongside the
--   staff-takeover state and shows in the Conversations list.
--
-- HOW
--   needs_staff        — boolean, default false. Iris (the webhook) sets it true.
--   needs_staff_reason — short text, why it was flagged (complaint/feedback/…).
--   needs_staff_at     — when it was raised. Staff clear the flag from the inbox
--                        ("Mark handled"), which sets needs_staff = false.
--
-- NON-NEGOTIABLES HONOURED (see CLAUDE.md):
--   * Additive only — three columns on an existing table; nothing dropped.
--   * Idempotent: safe to run twice (add column if not exists).
--   * No RLS change: conversation_controls is already written via the
--     service-role client (webhook + admin-gated actions).
--
-- ONE DATABASE: preview and production share this Supabase project — run ONCE
-- (Supabase SQL editor) before the code that reads/writes it goes live.
-- =====================================================================

alter table conversation_controls
  add column if not exists needs_staff boolean not null default false;

alter table conversation_controls
  add column if not exists needs_staff_reason text;

alter table conversation_controls
  add column if not exists needs_staff_at timestamptz;

comment on column conversation_controls.needs_staff is
  'Iris raised this conversation for a human (complaint / feedback / cannot handle). Shown in the Conversations list; cleared by staff via "Mark handled".';

-- =====================================================================
-- End of migration.
-- =====================================================================
