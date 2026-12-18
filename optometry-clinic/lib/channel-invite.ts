// lib/channel-invite.ts
//
// Single source of truth for the WhatsApp CHANNEL invite that Iris appends to
// her free-form replies during the holiday period. Everything configurable
// about the invite — the link and the active date window — lives here, so it
// can be reused (e.g. the prompt's {{channel_invite_url}}) and changed in ONE
// place. Env vars override the defaults without a code change:
//   CHANNEL_INVITE_URL   — the channel link
//   CHANNEL_INVITE_FROM  — first active day,  YYYY-MM-DD (clinic-local)
//   CHANNEL_INVITE_TO    — last  active day,  YYYY-MM-DD (clinic-local), inclusive
//
// Deliberately a plain module (no 'use server', no DB): the webhook, the prompt
// loader and any future caller all read the same constants cheaply.

export const CHANNEL_INVITE = {
  url:
    process.env.CHANNEL_INVITE_URL?.trim() ||
    'https://whatsapp.com/channel/0029VbDpz0Y5Ejy4stoTK510',
  // Active window [from, to], inclusive, as clinic-local YYYY-MM-DD dates.
  // Default: 18 Dec 2026 → 4 Jan 2027 (the holiday reply period).
  from: process.env.CHANNEL_INVITE_FROM?.trim() || '2026-12-18',
  to: process.env.CHANNEL_INVITE_TO?.trim() || '2027-01-04',
} as const

// The exact two-line invite appended to Iris's reply. Kept here so the wording
// lives with the link.
export function channelInviteLine(): string {
  return (
    'Follow our WhatsApp channel for clinic updates and eye-health tips:\n' +
    CHANNEL_INVITE.url
  )
}

// Is the invite active on the given clinic-local date (YYYY-MM-DD)? String
// comparison is correct for zero-padded ISO dates and needs no Date parsing.
export function channelInviteActive(clinicDateISO: string): boolean {
  return clinicDateISO >= CHANNEL_INVITE.from && clinicDateISO <= CHANNEL_INVITE.to
}
