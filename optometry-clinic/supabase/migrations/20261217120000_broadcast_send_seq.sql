-- =====================================================================
-- Broadcast recipient send-ordering (priority) — additive
-- Olu Eye Clinic EMR  ·  branch feature/holiday-closure-notice  ·  2026-12-17
--
-- WHY THIS EXISTS
--   The drain (app/api/broadcasts/drain) pulls queued recipients `order by id`.
--   `id` is a random UUID, so send order is effectively random. The holiday
--   closure notice must reach patients who have an appointment or a visit
--   follow-up during the closure (21 Dec–2 Jan) FIRST — they are the ones who
--   would otherwise arrive at a closed clinic. This adds one ordering key so the
--   enqueue can rank those recipients ahead of everyone else, and the drain can
--   honour it.
--
-- HOW
--   send_seq: lower = sent earlier. The enqueue sets 0 for the priority group
--   and 1 for everyone else (any integer scheme works; the drain only orders by
--   it). Existing rows and any enqueue that does not set it default to 0, so
--   behaviour is unchanged for every current broadcast.
--
-- NON-NEGOTIABLES HONOURED (see CLAUDE.md + the broadcasts migrations):
--   * Additive only — one nullable-safe column with a default; nothing dropped,
--     no existing row rewritten.
--   * Fully idempotent: safe to run twice (add column if not exists / create
--     index if not exists).
--   * No RLS change: broadcast_recipients already enables RLS with an admin-only
--     read policy; all writes go through the service-role client.
--
-- ONE DATABASE: preview and production share this single Supabase project, so
-- run this ONCE (Supabase SQL editor). The code that orders by send_seq is
-- merged only after this has been applied.
-- =====================================================================

alter table broadcast_recipients
  add column if not exists send_seq int not null default 0;

-- The drain selects queued rows per broadcast and now orders by (send_seq, id);
-- this index matches that access path so ordering stays cheap at ~2,000 rows.
create index if not exists broadcast_recipients_broadcast_seq_idx
  on broadcast_recipients (broadcast_id, send_seq, id);

-- =====================================================================
-- End of migration.
-- =====================================================================
