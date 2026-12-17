'use server'

// app/actions/broadcastCampaign.ts
//
// Minimal, campaign-specific wrappers around sendBroadcastNow for the World
// Sight Day blast. The campaign parameters (template, language, body token,
// button) live HERE on the server, not in the client — the admin page only
// chooses test-vs-all and supplies a test number / typed confirmation. That
// keeps a client from ever picking an arbitrary template or image.
//
// The header image URL comes from the env var BROADCAST_WSD_IMAGE_URL (the
// public broadcast-media PNG). It is REQUIRED — these templates have an image
// header, and sending without one is rejected by Meta (#132012).

import { getUserRole, canManageBroadcasts } from '@/lib/auth/roles'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendBroadcastNow, type SendBroadcastResult } from '@/app/actions/broadcastActions'
import {
  WSD_CAMPAIGN,
  SEND_TO_ALL_CONFIRM_PHRASE,
  wsdHeaderImageUrl,
  HOLIDAY_CLOSURE_CAMPAIGN,
  HOLIDAY_SEND_TO_ALL_CONFIRM_PHRASE,
  HOLIDAY_CLOSURE_WINDOW,
} from '@/lib/broadcast-campaign'

async function assertAdmin() {
  // sendBroadcastNow guards too; this fails fast before any work/validation.
  const role = await getUserRole()
  if (!canManageBroadcasts(role)) {
    throw new Error('Not authorized: broadcasts are admin-only.')
  }
}

/** Send the WSD template to ONE number (the admin's own, for a live test). */
export async function sendWorldSightDayTest(testPhone: string): Promise<SendBroadcastResult> {
  await assertAdmin()

  const phone = testPhone?.trim()
  if (!phone) return { ok: false, error: 'Enter a test phone number first.' }

  const headerImageUrl = wsdHeaderImageUrl()
  if (!headerImageUrl) {
    return { ok: false, error: 'Header image not configured — set BROADCAST_WSD_IMAGE_URL.' }
  }

  return sendBroadcastNow({
    ...WSD_CAMPAIGN,
    title: `${WSD_CAMPAIGN.title} (test)`,
    headerImageUrl,
    audienceFilter: { phones: [phone] },
  })
}

/** Send the WSD template to ALL eligible patients. Requires a typed confirmation. */
export async function sendWorldSightDayToAll(confirmText: string): Promise<SendBroadcastResult> {
  await assertAdmin()

  if ((confirmText ?? '').trim().toUpperCase() !== SEND_TO_ALL_CONFIRM_PHRASE) {
    return { ok: false, error: `Type "${SEND_TO_ALL_CONFIRM_PHRASE}" to confirm the send to all patients.` }
  }

  const headerImageUrl = wsdHeaderImageUrl()
  if (!headerImageUrl) {
    return { ok: false, error: 'Header image not configured — set BROADCAST_WSD_IMAGE_URL.' }
  }

  // Empty audienceFilter = all active, non-opted-out patients (the enqueue
  // applies deleted_at IS NULL + marketing_opted_out = false).
  return sendBroadcastNow({
    ...WSD_CAMPAIGN,
    headerImageUrl,
    audienceFilter: {},
  })
}

// ─────────────────────────────────────────────────────────────────────────
// Holiday closure notice (olu_holiday_closure_dec2026)
// ─────────────────────────────────────────────────────────────────────────

/**
 * Patient ids with an appointment OR a visit follow-up date inside the closure
 * window — the people who would otherwise show up to a closed clinic, so they
 * are sent FIRST (send_seq = 0). Read-only, service-role (no RLS session here).
 * Cancelled/completed appointments are excluded — nothing to warn them about.
 */
async function closureWindowPatientIds(): Promise<string[]> {
  const admin = createAdminClient()
  const { from, to } = HOLIDAY_CLOSURE_WINDOW
  // appointment_date is a timestamptz stored at noon; use an exclusive upper
  // bound of the day AFTER `to` so the whole last day is included.
  const toExclusive = '2027-01-03'

  const ids = new Set<string>()

  const { data: appts } = await admin
    .from('appointments')
    .select('patient_id')
    .gte('appointment_date', `${from}T00:00:00Z`)
    .lt('appointment_date', `${toExclusive}T00:00:00Z`)
    .not('status', 'in', '("cancelled","completed")')
  for (const a of appts ?? []) if (a.patient_id) ids.add(a.patient_id as string)

  const { data: fups } = await admin
    .from('visit_records')
    .select('patient_id')
    .not('follow_up_date', 'is', null)
    .gte('follow_up_date', from)
    .lte('follow_up_date', to)
  for (const v of fups ?? []) if (v.patient_id) ids.add(v.patient_id as string)

  return [...ids]
}

/** Send the holiday notice to ONE number (the admin's own, for a live test). */
export async function sendHolidayClosureTest(testPhone: string): Promise<SendBroadcastResult> {
  await assertAdmin()

  const phone = testPhone?.trim()
  if (!phone) return { ok: false, error: 'Enter a test phone number first.' }

  // No header image and no button for this template (static text header, no
  // quick-reply after re-review). A single test number needs no prioritisation.
  return sendBroadcastNow({
    ...HOLIDAY_CLOSURE_CAMPAIGN,
    title: `${HOLIDAY_CLOSURE_CAMPAIGN.title} (test)`,
    headerImageUrl: null,
    audienceFilter: { phones: [phone] },
  })
}

/** Send the holiday notice to ALL eligible patients, closure-window patients
 *  first. Requires the typed confirmation. */
export async function sendHolidayClosureToAll(confirmText: string): Promise<SendBroadcastResult> {
  await assertAdmin()

  if ((confirmText ?? '').trim().toUpperCase() !== HOLIDAY_SEND_TO_ALL_CONFIRM_PHRASE) {
    return {
      ok: false,
      error: `Type "${HOLIDAY_SEND_TO_ALL_CONFIRM_PHRASE}" to confirm the send to all patients.`,
    }
  }

  const priorityPatientIds = await closureWindowPatientIds()

  // Empty audienceFilter = all active, non-opted-out patients. priorityPatientIds
  // only reorders the queue (closure-window patients first) — it never widens it.
  // excludeIfAlreadyReceivedTemplate skips any number that already got this exact
  // notice (sent/delivered/read) in an earlier broadcast, test sends included, so
  // a re-run never double-messages — reported back as skippedAlreadyReceived.
  return sendBroadcastNow({
    ...HOLIDAY_CLOSURE_CAMPAIGN,
    headerImageUrl: null,
    audienceFilter: {},
    priorityPatientIds,
    excludeIfAlreadyReceivedTemplate: HOLIDAY_CLOSURE_CAMPAIGN.templateName,
  })
}
