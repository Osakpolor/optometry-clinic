// lib/channel-invite.ts
//
// Single source of truth for Iris's holiday proactive extras: the WhatsApp
// CHANNEL invite and the holiday CLOSURE notice. Everything configurable lives
// here so it can be reused (e.g. the prompt's {{channel_invite_url}}) and changed
// in ONE place. Env vars override the defaults without a code change:
//   CHANNEL_INVITE_URL   — the channel link
//   HOLIDAY_CLOSURE_FROM — first day the closure line + daily invite apply (YYYY-MM-DD, clinic-local)
//   HOLIDAY_CLOSURE_TO   — last  day they apply, inclusive (YYYY-MM-DD, clinic-local)
//
// Cadence (decided per reply in the webhook):
//   • Within [from, to]: on a patient's FIRST reply each clinic day, append the
//     closure sentence AND the channel invite. Later replies that day: neither.
//   • After `to`: no closure sentence; the invite falls back to once per
//     channel_invite_interval_days (an app setting; default 30).
//
// Plain module (no 'use server', no DB) so the webhook and prompt loader share
// the same constants cheaply.

export const CHANNEL_INVITE = {
  url:
    process.env.CHANNEL_INVITE_URL?.trim() ||
    'https://whatsapp.com/channel/0029VbDpz0Y5Ejy4stoTK510',
} as const

// The broadcast template name of the holiday closure notice. Used to detect
// whether a sender received it recently (drives the acknowledgement shortcut and
// the closure-line gating). Env-overridable so it is not hard-coded in two files.
export const HOLIDAY_NOTICE_TEMPLATE =
  process.env.HOLIDAY_NOTICE_TEMPLATE?.trim() || 'olu_holiday_closure_dec2026'

// The holiday closure notice window + the exact one-line sentence Iris appends.
export const HOLIDAY_CLOSURE_NOTICE = {
  from: process.env.HOLIDAY_CLOSURE_FROM?.trim() || '2026-12-18',
  to: process.env.HOLIDAY_CLOSURE_TO?.trim() || '2027-01-03',
  sentence:
    'A quick note: Olu Eye Clinic is closed Monday 21 December 2026 – Saturday 2 January 2027 and reopens Monday 4 January 2027.',
} as const

// Is the closure notice active on the given clinic-local date (YYYY-MM-DD)?
// String comparison is correct for zero-padded ISO dates.
export function holidayClosureActive(clinicDateISO: string): boolean {
  return clinicDateISO >= HOLIDAY_CLOSURE_NOTICE.from && clinicDateISO <= HOLIDAY_CLOSURE_NOTICE.to
}

// The two-line channel invite appended to Iris's reply. Kept here so the wording
// lives with the link.
export function channelInviteLine(): string {
  return (
    'Follow our WhatsApp channel for clinic updates and eye-health tips:\n' +
    CHANNEL_INVITE.url
  )
}

// Fixed acknowledgement reply (sent instead of calling Claude when a recent
// holiday-notice recipient sends a short "ok/thanks/amen" message). Plain, warm
// tone — NO festive/seasonal greeting — matching the clinic's own notice. It
// carries the channel invite, so it also counts as that day's invite.
export function holidayAckReply(greetingName: string): string {
  const hello = greetingName ? `Thank you, ${greetingName}!` : 'Thank you!'
  return (
    `${hello} We look forward to seeing you in the coming year. God bless you. 😊 ` +
    channelInviteLine()
  )
}

// Clinic-local (Lagos, WAT = UTC+1) calendar date (YYYY-MM-DD) of an instant.
// Defaults to now; pass a stored timestamp to get the day it fell on.
export function lagosDateISO(instant: Date | string = new Date()): string {
  const ms = (typeof instant === 'string' ? new Date(instant) : instant).getTime()
  return new Date(ms + 60 * 60 * 1000).toISOString().slice(0, 10)
}
