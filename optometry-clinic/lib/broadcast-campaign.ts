// lib/broadcast-campaign.ts
// World Sight Day campaign config — the single source of truth shared by the
// server action (app/actions/broadcastCampaign.ts) and the admin page. Kept in a
// plain module (NOT a 'use server' file) so it can export constants and a sync
// helper, which a 'use server' module cannot.

export const WSD_CAMPAIGN = {
  title: 'World Sight Day — free eye test',
  templateName: 'wsd_free_eye_test_oct10_v3',
  language: 'en',
  bodyParams: ['{{first_name}}'],
  buttonUrl: null as string | null,
}

// Typed exactly (case-insensitive) to unlock the send-to-all button.
export const SEND_TO_ALL_CONFIRM_PHRASE = 'SEND TO ALL'

// Public broadcast-media banner. Required: these templates have an image header,
// and sending without one is rejected by Meta (#132012). Env overridable so a
// different bucket/file can be swapped without a code change.
const WSD_DEFAULT_IMAGE_URL =
  'https://sjasscoqswyjqgbbveow.supabase.co/storage/v1/object/public/broadcast-media/wsd-banner.png'

export function wsdHeaderImageUrl(): string {
  return process.env.BROADCAST_WSD_IMAGE_URL?.trim() || WSD_DEFAULT_IMAGE_URL
}

// ─────────────────────────────────────────────────────────────────────────
// Holiday closure notice (Dec 2026) — second campaign, same shared pipeline.
//
// Template `olu_holiday_closure_dec2026` has a STATIC text header and NO buttons
// (the "Stop promotions" quick-reply was removed and the template re-reviewed),
// so — unlike WSD — there is NO image header and NO button. sendBroadcastTemplate
// only adds a header component when headerImageUrl is set and a button component
// when buttonUrl is set, so with both null it sends exactly: body {{1}} = greeting
// name. No sender change was needed either way: a quick-reply button is static and
// never carried a component. Recipients can still opt out by TYPING stop/
// unsubscribe, which the webhook (isOptOutRequest) handles.
// ─────────────────────────────────────────────────────────────────────────
export const HOLIDAY_CLOSURE_CAMPAIGN = {
  title: 'Holiday closure — Dec 2026',
  templateName: 'olu_holiday_closure_dec2026',
  language: 'en',
  bodyParams: ['{{first_name}}'], // the drain resolves {{first_name}} per recipient
  buttonUrl: null as string | null, // no buttons on this template → no button component
  // No headerImageUrl: the text header is static, so none is sent.
}

// Typed exactly (case-insensitive) to unlock the holiday send-to-all button.
// Deliberately different from the WSD phrase so muscle memory can't fire the
// wrong blast.
export const HOLIDAY_SEND_TO_ALL_CONFIRM_PHRASE = 'SEND HOLIDAY NOTICE'

// The closure window. Patients with an appointment or a visit follow-up whose
// date falls in [from, to] are prioritised (sent first). Inclusive both ends.
export const HOLIDAY_CLOSURE_WINDOW = { from: '2026-12-21', to: '2027-01-02' } as const
