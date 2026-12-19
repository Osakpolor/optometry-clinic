import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendWhatsAppMessage, sendVisitThankYou, formatNigerianPhone } from '@/lib/whatsapp'
import { generateClaudeReply } from '@/lib/claude-whatsapp'
import { getPhoneVariants, normalizePhone } from '@/lib/phone-utils'
import { getSettings } from '@/lib/settings'
import { firstName } from '@/lib/names'
import { toWhatsAppBold } from '@/lib/whatsapp-format'
import {
  isShortAcknowledgement,
  looksAutomated,
  isRealQuestion,
  isAboutVisiting,
  claimsHandoffToStaff,
} from '@/lib/iris-message-filters'
import {
  holidayClosureActive,
  channelInviteLine,
  lagosDateISO,
  HOLIDAY_CLOSURE_NOTICE,
  HOLIDAY_NOTICE_TEMPLATE,
  holidayAckReply,
} from '@/lib/channel-invite'

// Marketing opt-out detection. Button titles are controlled values, so a
// substring match is safe there (and survives renaming "Stop promotions" →
// "Cancel promotions"). For TYPED messages we match only unambiguous unsubscribe
// commands and deliberately EXCLUDE a bare "cancel": patients type "cancel my
// appointment", which must reach Iris's cancellation flow, not silently
// unsubscribe them from marketing.
function isOptOutRequest(text: string, isButtonTap: boolean): boolean {
  const t = text.toLowerCase()
  if (isButtonTap) {
    return t.includes('stop') || t.includes('unsubscribe') || t.includes('cancel')
  }
  const normalized = t.replace(/[^a-z\s]/g, '').trim()
  return /^(stop|unsubscribe)\b/.test(normalized)
}

// Map a Meta delivery-status receipt to our broadcast_recipients status.
function mapDeliveryStatus(s: any): { status: string; error?: string } | null {
  switch (s?.status) {
    case 'sent':      return { status: 'sent' }
    case 'delivered': return { status: 'delivered' }
    case 'read':      return { status: 'read' }
    case 'failed': {
      const err = Array.isArray(s.errors) ? s.errors[0] : undefined
      const reason = err?.error_data?.details || err?.message || err?.title || 'Delivery failed'
      // 131049 = per-user marketing cap: an expected drop, not a hard failure.
      if (err?.code === 131049) return { status: 'capped', error: reason }
      return { status: 'failed', error: reason }
    }
    default: return null
  }
}

// Progression rank — only ever UPGRADE, never downgrade. 'read' must not be
// clobbered by a late 'delivered', and an existing delivered/failed/capped is
// not rewritten by an equal-rank receipt.
const STATUS_RANK: Record<string, number> = {
  queued: 0, skipped: 0, sent: 1, failed: 2, capped: 2, delivered: 2, read: 3,
}

// Log EVERY incoming delivery-status receipt (broadcast or not — reminders,
// Iris, templates, all of them). Diagnostic only: no database writes, and this
// never alters routing. One line per receipt, prefixed WA_STATUS, so failures
// (e.g. 131049 marketing cap, 24h-window drops) are greppable in Vercel logs.
function logIncomingStatuses(statuses: any[]): void {
  for (const s of statuses) {
    const base =
      `WA_STATUS id=${s?.id} recipient_id=${s?.recipient_id} ` +
      `status=${s?.status} timestamp=${s?.timestamp}`
    const errors = Array.isArray(s?.errors) ? s.errors : []
    if (errors.length === 0) {
      console.log(base)
      continue
    }
    for (const err of errors) {
      console.log(
        `${base} error_code=${err?.code} error_title=${err?.title} ` +
        `error_details=${err?.error_data?.details}`
      )
    }
  }
}

// Apply Meta delivery-status receipts to broadcast_recipients, then roll the
// fresh counts up to each affected broadcast. Receipts for non-broadcast sends
// (reminders, Iris) simply match no row and are ignored.
async function applyBroadcastStatuses(statuses: any[]): Promise<void> {
  const admin = createAdminClient()
  const affected = new Set<string>()

  for (const s of statuses) {
    const waId = s?.id
    if (!waId) continue
    const mapped = mapDeliveryStatus(s)
    if (!mapped) continue

    const { data: rows } = await admin
      .from('broadcast_recipients')
      .select('id, status, broadcast_id')
      .eq('wa_message_id', waId)
      .limit(1)
    const rec = rows?.[0]
    if (!rec) continue // not one of our broadcast messages

    const curRank = STATUS_RANK[rec.status] ?? 0
    const newRank = STATUS_RANK[mapped.status] ?? 0
    if (newRank <= curRank) continue // never downgrade or rewrite same rank

    const update: Record<string, any> = {
      status: mapped.status,
      updated_at: new Date().toISOString(),
    }
    if (mapped.error !== undefined) update.error = mapped.error
    await admin.from('broadcast_recipients').update(update).eq('id', rec.id)
    affected.add(rec.broadcast_id)
  }

  // Recompute exact-status counts for each affected broadcast (same head-count
  // shape the drain uses; we do NOT touch broadcast.status or total_count here).
  for (const broadcastId of affected) {
    const countStatus = async (status: string) => {
      const { count } = await admin
        .from('broadcast_recipients')
        .select('id', { count: 'exact', head: true })
        .eq('broadcast_id', broadcastId)
        .eq('status', status)
      return count ?? 0
    }
    const [sent, delivered, read, failed, capped] = await Promise.all([
      countStatus('sent'),
      countStatus('delivered'),
      countStatus('read'),
      countStatus('failed'),
      countStatus('capped'),
    ])
    await admin
      .from('broadcasts')
      .update({
        sent_count: sent,
        delivered_count: delivered,
        read_count: read,
        failed_count: failed,
        capped_count: capped,
      })
      .eq('id', broadcastId)
  }
}

// Forward-only progression for message_log, mirroring the broadcast ranks.
// accepted < sent < delivered < read. 'failed' is terminal and may only be
// entered from a not-yet-delivered state — a message already delivered/read
// has demonstrably reached the handset, so a stray late failure never
// downgrades it.
const MSG_LOG_RANK: Record<string, number> = {
  accepted: 0, sent: 1, delivered: 2, read: 3,
}

// Apply Meta delivery-status receipts to message_log (the NON-broadcast sends:
// thank-yous, reminders, Iris replies, summaries, bookings). A given
// wa_message_id lives in exactly one of message_log / broadcast_recipients, so
// this and applyBroadcastStatuses never touch the same row. Receipts that match
// neither table simply fall through.
async function applyMessageLogStatuses(statuses: any[]): Promise<void> {
  const admin = createAdminClient()

  for (const s of statuses) {
    const waId = s?.id
    const incoming = s?.status // 'sent' | 'delivered' | 'read' | 'failed'
    if (!waId || !incoming) continue
    if (!['sent', 'delivered', 'read', 'failed'].includes(incoming)) continue

    const { data: rows } = await admin
      .from('message_log')
      .select('id, status, kind, template_name, patient_id, visit_id')
      .eq('wa_message_id', waId)
      .limit(1)
    const rec = rows?.[0]
    if (!rec) continue // not a tracked non-broadcast send
    if (rec.status === 'failed') continue // terminal

    const update: Record<string, any> = { status_updated_at: new Date().toISOString() }
    let failureCode: number | null = null

    if (incoming === 'failed') {
      // Don't fail a message that already reached the handset.
      if ((MSG_LOG_RANK[rec.status] ?? 0) >= MSG_LOG_RANK.delivered) continue
      const err = Array.isArray(s.errors) ? s.errors[0] : undefined
      failureCode = err?.code ?? null
      update.status = 'failed'
      update.error_code = err?.code ?? null
      update.error_title = err?.title ?? null
      update.error_details = err?.error_data?.details ?? null
    } else {
      // Forward-only among accepted → sent → delivered → read.
      if ((MSG_LOG_RANK[incoming] ?? 0) <= (MSG_LOG_RANK[rec.status] ?? 0)) continue
      update.status = incoming
    }

    await admin.from('message_log').update(update).eq('id', rec.id)

    // Review template (v5, MARKETING) was ACCEPTED, then capped at delivery
    // (131049). Rebuild a utility (v4) thank-you so the patient still gets their
    // next-appointment message. The v5 row is now terminal-failed, so a repeat
    // 131049 receipt bails at the `rec.status === 'failed'` guard above — this
    // fires at most once per message.
    if (
      failureCode === 131049 &&
      rec.kind === 'thankyou' &&
      rec.template_name === 'olu_visit_thankyou_v5'
    ) {
      try {
        await reviewCapFallback(admin, rec)
      } catch (e) {
        console.error('review-cap v4 fallback failed:', e)
      }
    }
  }
}

// After a v5 thank-you is capped (131049) post-acceptance, send the utility v4
// thank-you instead, and — in once/interval modes — clear the patient's
// "last asked" stamp so they're asked again next cycle.
//
// Safety:
//   • needs patient_id + visit_id to rebuild (older rows without them are
//     skipped — nothing to resend from);
//   • idempotent: if a v4 thank-you was already logged for this visit, do
//     nothing (guards against races / duplicate receipts);
//   • the v4 send goes through sendVisitThankYou, so it respects the messaging
//     controls (automated_sends_enabled + test mode) exactly like a normal send;
//   • bypasses the once-per-date dedup by calling the sender directly, not the
//     sendVisitWhatsApp action.
async function reviewCapFallback(
  admin: ReturnType<typeof createAdminClient>,
  rec: { id: string; patient_id: string | null; visit_id: string | null }
): Promise<void> {
  if (!rec.patient_id || !rec.visit_id) {
    console.warn(`131049 fallback skipped (missing patient_id/visit_id) for message_log ${rec.id}`)
    return
  }

  // Idempotency: already rebuilt a v4 thank-you for this visit? Then stop.
  const { data: existing } = await admin
    .from('message_log')
    .select('id')
    .eq('visit_id', rec.visit_id)
    .eq('kind', 'thankyou')
    .eq('template_name', 'olu_visit_thankyou_v4')
    .limit(1)
  if (existing && existing.length > 0) return

  const { data: patient } = await admin
    .from('patients')
    .select('full_name, first_name, phone')
    .eq('id', rec.patient_id)
    .single()
  const { data: visit } = await admin
    .from('visit_records')
    .select('follow_up_date')
    .eq('id', rec.visit_id)
    .single()
  if (!patient?.phone) {
    console.warn(`131049 fallback: no phone for patient ${rec.patient_id}`)
    return
  }

  // Send utility v4 (no review link). Respects messaging controls internally.
  await sendVisitThankYou({
    patientName: patient.full_name,
    patientFirstName: patient.first_name,
    patientPhone: patient.phone,
    followUpDate: visit?.follow_up_date ?? null,
    withReviewLink: false,
    patientId: rec.patient_id,
    visitId: rec.visit_id,
  })

  // In once/interval modes, clear "last asked" so the capped patient is asked
  // again next cycle. In 'always' mode there's nothing to clear (the stamp is
  // only informational there). Cleared regardless of the v4 send outcome — the
  // review ask didn't land, so it shouldn't count as asked.
  const settings = await getSettings()
  if (settings.review_link_mode === 'once' || settings.review_link_mode === 'interval') {
    await admin
      .from('patients')
      .update({ review_request_sent_at: null })
      .eq('id', rec.patient_id)
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const mode      = searchParams.get('hub.mode')
  const token     = searchParams.get('hub.verify_token')
  const challenge = searchParams.get('hub.challenge')

  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return new NextResponse(challenge, { status: 200 })
  }
  return new NextResponse('Forbidden', { status: 403 })
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json()

    const entry    = body?.entry?.[0]
    const changes  = entry?.changes?.[0]
    const value    = changes?.value
    const messages = value?.messages
    const statuses = value?.statuses

    // ── Delivery-status receipts (sent/delivered/read/failed) ──────────────
    // Meta posts these in value.statuses[], SEPARATELY from value.messages. A
    // status payload carries no inbound message to reply to, so apply it to the
    // matching broadcast_recipients row(s) and return — before the messages
    // guard below, which would otherwise drop status-only payloads.
    if (Array.isArray(statuses) && statuses.length > 0) {
      // Log all receipts first (diagnostic), independent of broadcast matching.
      logIncomingStatuses(statuses)
      try {
        await applyBroadcastStatuses(statuses)
      } catch (e) {
        console.error('broadcast delivery-status update failed:', e)
      }
      // Update message_log for non-broadcast sends. Independent try/catch so a
      // failure here can't suppress the broadcast update above, or vice versa.
      try {
        await applyMessageLogStatuses(statuses)
      } catch (e) {
        console.error('message_log delivery-status update failed:', e)
      }
      return NextResponse.json({ status: 'ok' })
    }

    if (!messages || messages.length === 0) {
      return NextResponse.json({ status: 'ok' })
    }

    const message     = messages[0]
    const fromNumber  = message.from
    const messageType = message.type

    // Normalize inbound text from either a typed message OR a tapped template
    // quick-reply button. Quick-reply taps arrive as type:'button' with
    // message.button.text = the button title (NOT type:'text'), so the old
    // `type !== 'text'` guard silently dropped them — including opt-out. (Brief §12.)
    const messageText =
      messageType === 'text'
        ? message.text?.body
        : messageType === 'button'
          ? message.button?.text
          : undefined

    // Any other inbound type (image, audio, etc.) is still ignored, as before.
    if (!messageText) {
      return NextResponse.json({ status: 'ok' })
    }

    const isButtonTap = messageType === 'button'
    console.log(`📱 ${isButtonTap ? 'Button tap' : 'Message'} from ${fromNumber}: ${messageText}`)

    // Use admin client for webhook — cookie client won't work here (no session)
    const supabase = createAdminClient()
    const receivedAt = new Date().toISOString()
    const phoneVariants = getPhoneVariants(fromNumber)
    const phoneOrClause = phoneVariants.map(p => `phone.eq.${p}`).join(',')

    // ── Save incoming message (so button taps show in the thread too) ─────────
    await supabase.from('whatsapp_conversations').insert({
      phone_number: fromNumber,
      role: 'user',
      message: messageText,
    })

    // ── MARKETING OPT-OUT (compliance) ───────────────────────
    // A tapped "Stop promotions" button — or a typed stop/unsubscribe — opts the
    // patient out of MARKETING only (appointment reminders still send). Handled
    // up front, before the debounce + Iris: an opt-out needs an immediate,
    // deterministic reply, never an AI-generated one. The tap/typed message opens
    // a 24h window, so the free-form confirmation below is deliverable.
    if (isOptOutRequest(messageText, isButtonTap)) {
      await supabase
        .from('patients')
        .update({ marketing_opted_out: true, marketing_opted_out_at: receivedAt })
        .or(phoneOrClause)
        .is('deleted_at', null)

      const optOutReply =
        `You've been unsubscribed from Olu Eye Clinic promotional messages. ` +
        `You'll still receive appointment reminders, and you can reply here anytime. - OluEyeClnc`
      // Send first so we capture Meta's message id, then store the thread line
      // tagged with it (so its delivery status shows in the inbox).
      const optOutSend = await sendWhatsAppMessage(fromNumber, optOutReply, { kind: 'other' })
      await supabase.from('whatsapp_conversations').insert({
        phone_number: fromNumber,
        role: 'assistant',
        message: optOutReply,
        wa_message_id: optOutSend.waMessageId ?? null,
      })
      console.log(`🚫 Marketing opt-out recorded for ${fromNumber}`)
      return NextResponse.json({ status: 'ok' })
    }

    // ── Ignore automated greetings / away messages / sales broadcasts ────────
    // Still logged above; we simply never reply to a WhatsApp Business auto-reply
    // or an obvious promo broadcast. Checked before the debounce so we don't even
    // wait on them. (The patterns don't match normal patient messages.)
    if (looksAutomated(messageText)) {
      console.log(`🤖 Automated/promo message from ${fromNumber} — logged, no reply.`)
      return NextResponse.json({ status: 'ok' })
    }

    // ── Record message arrival time ──────────────────────────
    await supabase
      .from('whatsapp_pending_replies')
      .upsert({
        phone_number: fromNumber,
        last_message_at: receivedAt,
      }, { onConflict: 'phone_number' })

    // ── Wait 6 seconds for more messages ────────────────────
    await new Promise(resolve => setTimeout(resolve, 6000))

    // ── Check if newer message arrived during wait ───────────
    const { data: pending } = await supabase
      .from('whatsapp_pending_replies')
      .select('last_message_at')
      .eq('phone_number', fromNumber)
      .single()

    if (pending && pending.last_message_at > receivedAt) {
      console.log(`⏭️ Skipping — newer message exists for ${fromNumber}`)
      return NextResponse.json({ status: 'ok' })
    }

    // ── Load patient or lead ─────────────────────────────────
    // (phoneVariants / phoneOrClause computed above, before the opt-out check.)
    const { data: patientMatches } = await supabase
      .from('patients')
      .select('id, full_name, phone, date_of_birth')
      .or(phoneOrClause)
      .is('deleted_at', null)
      .limit(1)

    const patient = patientMatches?.[0] ?? null

    // Only look up leads if NOT a known patient
    let lead = null
    if (!patient) {
      const { data: leadMatches } = await supabase
        .from('leads')
        .select('id, full_name, phone, service_interest, status, preferred_date, preferred_time')
        .or(phoneOrClause)
        .order('created_at', { ascending: false })
        .limit(1)

      lead = leadMatches?.[0] ?? null
    }

    // ── Holiday reply tuning: shared per-phone state, read once ─────────────
    const clinicToday = lagosDateISO()
    const phoneCanon = normalizePhone(fromNumber)

    let inviteLastSent: string | null = null
    let ackAlreadySent = false
    if (phoneCanon) {
      const { data: inviteRow } = await supabase
        .from('channel_invites')
        .select('last_sent_at, ack_reply_sent_at')
        .eq('phone_canon', phoneCanon)
        .maybeSingle()
      inviteLastSent = (inviteRow?.last_sent_at as string | null) ?? null
      ackAlreadySent = !!inviteRow?.ack_reply_sent_at
    }

    // Did this sender receive the holiday closure notice in the last 48h? (A
    // sent/delivered/read broadcast of the holiday template to this number.)
    let receivedHolidayNotice48h = false
    {
      const cutoff48 = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
      const { data: noticeRows } = await supabase
        .from('broadcast_recipients')
        .select('id, broadcasts!inner(template_name)')
        .in('phone', phoneVariants)
        .eq('broadcasts.template_name', HOLIDAY_NOTICE_TEMPLATE)
        .in('status', ['sent', 'delivered', 'read'])
        .gte('sent_at', cutoff48)
        .limit(1)
      receivedHolidayNotice48h = (noticeRows?.length ?? 0) > 0
    }

    // ── (1) One-time holiday acknowledgement — skip Claude entirely ─────────
    // Recent notice recipient + a short "ok / thanks / amen / emoji" reply → one
    // fixed festive line (with the channel invite), once per sender. A second
    // acknowledgement gets no reply at all.
    if (receivedHolidayNotice48h && isShortAcknowledgement(messageText)) {
      if (ackAlreadySent) {
        console.log(`🙏 Second acknowledgement from ${fromNumber} — no reply.`)
        return NextResponse.json({ status: 'ok' })
      }
      const greeting = firstName(patient?.full_name ?? lead?.full_name ?? '')
      const ackReply = toWhatsAppBold(holidayAckReply(greeting))
      const ackSend = await sendWhatsAppMessage(fromNumber, ackReply, {
        kind: 'iris',
        patientId: patient?.id ?? null,
      })
      await supabase.from('whatsapp_conversations').insert({
        phone_number: fromNumber,
        role: 'assistant',
        message: ackReply,
        wa_message_id: ackSend.waMessageId ?? null,
      })
      if (phoneCanon) {
        // The ack carries the channel link, so it also counts as today's invite.
        await supabase.from('channel_invites').upsert(
          {
            phone_canon: phoneCanon,
            ack_reply_sent_at: receivedAt,
            last_sent_at: receivedAt,
            updated_at: receivedAt,
          },
          { onConflict: 'phone_canon' },
        )
      }
      console.log(`🎄 Holiday acknowledgement reply sent to ${fromNumber}`)
      return NextResponse.json({ status: 'ok' })
    }

    // ── (2b) Loop guard ─────────────────────────────────────────────────────
    // No more than 2 Iris replies to the same number within 10 minutes unless a
    // real question comes in between. (Auto/promo messages are already dropped
    // before the debounce.)
    if (!isRealQuestion(messageText)) {
      const since10 = new Date(Date.now() - 10 * 60 * 1000).toISOString()
      const { count: recentReplies } = await supabase
        .from('whatsapp_conversations')
        .select('id', { count: 'exact', head: true })
        .eq('phone_number', fromNumber)
        .eq('role', 'assistant')
        .gte('created_at', since10)
      if ((recentReplies ?? 0) >= 2) {
        console.log(`🔁 Loop guard: ${recentReplies} replies to ${fromNumber} in 10m, no question — skipping.`)
        return NextResponse.json({ status: 'ok' })
      }
    }

    let recentVisit = null
    let allVisits: any[] = []
    let upcomingAppointments: { appointment_date: string; service_type: string | null; status: string }[] = []
    let pendingRebook: { requested_date: string | null; requested_time: string | null; status: string } | null = null

    if (patient) {
      // Visit history
      const { data: visits } = await supabase
        .from('visit_records')
        .select('visit_date, diagnosis, medications, follow_up_date, refraction, notes')
        .eq('patient_id', patient.id)
        .order('visit_date', { ascending: false })
        .limit(3)

      allVisits = visits ?? []
      recentVisit = allVisits[0] ?? null

      // Upcoming appointments — so Iris knows what's booked
      const todayIso = new Date().toISOString()
      const { data: appts } = await supabase
        .from('appointments')
        .select('appointment_date, service_type, status')
        .eq('patient_id', patient.id)
        .gte('appointment_date', todayIso)
        .not('status', 'in', '("cancelled","completed")')
        .order('appointment_date', { ascending: true })
        .limit(3)

      upcomingAppointments = appts ?? []

      // Most recent rebook request (pending or approved) — so Iris knows
      // not to create a duplicate and can answer status questions correctly
      const { data: rebookRows } = await supabase
        .from('rebook_requests')
        .select('requested_date, requested_time, status')
        .eq('patient_id', patient.id)
        .in('status', ['pending', 'approved'])
        .order('created_at', { ascending: false })
        .limit(1)

      pendingRebook = rebookRows?.[0] ?? null
    }

    // ── Load conversation history ────────────────────────────
    const { data: history } = await supabase
      .from('whatsapp_conversations')
      .select('role, message, created_at')
      .eq('phone_number', fromNumber)
      .gte('created_at', new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString())
      .order('created_at', { ascending: true })
      .limit(20)

    // ── Generate Claude reply ────────────────────────────────
    const { reply, booking, rebook, appointment_cancelled, needs_staff } = await generateClaudeReply({
      fromNumber,
      messageText,
      patient: patient ?? null,
      lead: lead ?? null,
      recentVisit,
      allVisits,
      conversationHistory: history ?? [],
      upcomingAppointments,
      pendingRebook,
    })

    // ── Holiday closure notice + WhatsApp-channel invite (code-driven) ──────
    // On a known patient's FIRST reply each clinic day (Lagos), while the closure
    // window is active, append a one-line closure notice AND the channel invite —
    // Iris has already answered their actual question above. Later replies the
    // same day get neither (Iris still handles closure/booking/channel questions
    // on request, via the prompt). After the window the closure line stops and
    // the invite falls back to once per channel_invite_interval_days. This reply
    // path is free-form and inside the 24h window; templates, reminders and
    // thank-yous use other senders and are untouched.
    // Tracked by CANONICAL phone (not patient id), so unknown numbers and leads
    // are covered too. clinicToday / phoneCanon / inviteLastSent were read once
    // above; reuse them here. (5) Every outgoing Iris reply is WhatsApp-bolded.
    let replyToSend = toWhatsAppBold(reply)
    let stampInvite = false

    if (phoneCanon) {
      const lastSent = inviteLastSent
      // "First reply of the day" proxy: the last invite/notice we appended was on
      // an earlier Lagos day (during the window we stamp on every first-of-day).
      const isFirstReplyToday = (lastSent ? lagosDateISO(lastSent) : null) !== clinicToday
      const inClosureWindow = holidayClosureActive(clinicToday)

      // (3) Closure line only if they did NOT get the notice in the last 48h, OR
      // they're asking about visiting / booking / opening times.
      const appendClosure =
        inClosureWindow &&
        isFirstReplyToday &&
        (!receivedHolidayNotice48h || isAboutVisiting(messageText))

      let appendInvite: boolean
      if (inClosureWindow) {
        appendInvite = isFirstReplyToday // daily: once on the first reply of each day
      } else if (!lastSent) {
        appendInvite = true // never invited → invite now
      } else {
        const { channel_invite_interval_days } = await getSettings()
        const intervalMs = channel_invite_interval_days * 24 * 60 * 60 * 1000
        appendInvite = Date.now() - new Date(lastSent).getTime() >= intervalMs
      }

      const extras: string[] = []
      if (appendClosure) extras.push(HOLIDAY_CLOSURE_NOTICE.sentence)
      if (appendInvite) extras.push(channelInviteLine())
      if (extras.length > 0) replyToSend = `${replyToSend}\n\n${extras.join('\n\n')}`
      stampInvite = appendInvite
    }

    // ── Send to WhatsApp first, so we capture Meta's message id ──
    // The returned wa_message_id ties this outgoing line to its delivery-status
    // receipts (sent/delivered/read/failed) in message_log. kind:'iris' marks
    // it as an AI reply; patientId links it when the sender is a known patient.
    const irisSend = await sendWhatsAppMessage(fromNumber, replyToSend, {
      kind: 'iris',
      patientId: patient?.id ?? null,
    })

    // ── Save exactly what we sent (closure notice / invite included) ──
    await supabase.from('whatsapp_conversations').insert({
      phone_number: fromNumber,
      role: 'assistant',
      message: replyToSend,
      wa_message_id: irisSend.waMessageId ?? null,
    })

    // ── Record the invite date by canonical phone (updated each time it's
    //    appended). Both the "first reply of the day" check and the post-window
    //    interval work off this. Done after the send so a thrown send doesn't
    //    mark it prematurely.
    if (stampInvite && phoneCanon) {
      await supabase
        .from('channel_invites')
        .upsert(
          { phone_canon: phoneCanon, last_sent_at: receivedAt, updated_at: receivedAt },
          { onConflict: 'phone_canon' },
        )
    }

    // ── Flag the conversation for staff ─────────────────────────────────────
    // Set when Iris explicitly raised it ([NEEDS_STAFF]) OR when her visible
    // reply claims a handoff — so she can never promise "I've passed this on"
    // without the flag actually being set. Updates only the needs_staff columns
    // (onConflict keeps any human-takeover state on the row). The phone key
    // matches the thread key used by the Conversations list.
    if (needs_staff || claimsHandoffToStaff(reply)) {
      const controlPhone = formatNigerianPhone(fromNumber) ?? fromNumber
      await supabase.from('conversation_controls').upsert(
        {
          phone_number: controlPhone,
          needs_staff: true,
          needs_staff_reason:
            needs_staff?.reason ?? 'Iris told the patient their message was passed on',
          needs_staff_at: receivedAt,
          updated_at: receivedAt,
        },
        { onConflict: 'phone_number' },
      )
      console.log(`📌 Needs-staff flag set for ${fromNumber}`)
    }

    // ── Route: REBOOK from known patient ────────────────────
    // Patients can reschedule as many times as they like.
    // If an existing PENDING rebook exists → update it with the new date.
    // If an existing APPROVED rebook exists → insert a new pending request
    // (the patient is changing a date that was already confirmed).
    // If no existing rebook → insert fresh.
    if (patient && rebook && rebook.requested_date) {
      if (pendingRebook && pendingRebook.status === 'pending') {
        // Update the existing pending request in place
        await supabase
          .from('rebook_requests')
          .update({
            requested_date: rebook.requested_date,
            requested_time: rebook.requested_time ?? null,
            service:        rebook.service ?? null,
            notes:          rebook.notes ?? null,
          })
          .eq('patient_id', patient.id)
          .eq('status', 'pending')

        console.log(`🔄 Rebook request UPDATED for ${patient.full_name} → ${rebook.requested_date}`)
      } else {
        // Either no existing rebook, or the existing one is approved — insert new
        await supabase.from('rebook_requests').insert({
          patient_id:     patient.id,
          phone_number:   fromNumber,
          patient_name:   patient.full_name,
          requested_date: rebook.requested_date,
          requested_time: rebook.requested_time ?? null,
          service:        rebook.service ?? null,
          notes:          rebook.notes ?? null,
          status:         'pending',
        })

        console.log(`🔄 Rebook request saved for ${patient.full_name} on ${rebook.requested_date}`)
      }
    }

    // ── Route: NEW LEAD from unknown/non-patient ─────────────
    if (!patient && booking && booking.name && booking.date) {
      const { data: existingLead } = await supabase
        .from('leads')
        .select('id')
        .or(phoneOrClause)
        .order('created_at', { ascending: false })
        .limit(1)
        .single()

      if (existingLead) {
        await supabase
          .from('leads')
          .update({
            full_name:        booking.name,
            service_interest: booking.service ?? 'Eye exam',
            preferred_date:   booking.date,
            preferred_time:   booking.time,
            status:           'new',
          })
          .eq('id', existingLead.id)
      } else {
        await supabase.from('leads').insert({
          full_name:        booking.name,
          phone:            booking.phone ?? fromNumber,
          service_interest: booking.service ?? 'Eye exam',
          preferred_date:   booking.date,
          preferred_time:   booking.time,
          status:           'new',
        })
      }

      console.log(`✅ New lead booking saved for ${booking.name} on ${booking.date}`)
    }

    // ── Handle patient cancellation via WhatsApp ─────────────
    if (appointment_cancelled) {
      if (patient) {
        const today = new Date().toISOString().split('T')[0]
        const { data: upcomingAppts } = await supabase
          .from('appointments')
          .select('id, appointment_date')
          .eq('patient_id', patient.id)
          .gte('appointment_date', today)
          .not('status', 'in', '("cancelled","completed")')
          .order('appointment_date', { ascending: true })
          .limit(1)

        if (upcomingAppts && upcomingAppts.length > 0) {
          await supabase
            .from('appointments')
            .update({
              status:               'cancelled',
              cancelled_by_patient: true,
              cancellation_reason:  appointment_cancelled.reason ?? 'Patient cancelled via WhatsApp',
              cancelled_at:         new Date().toISOString(),
            })
            .eq('id', upcomingAppts[0].id)

          console.log(`❌ Appointment ${upcomingAppts[0].id} cancelled by patient ${patient.full_name} via WhatsApp`)
        }
      }
    }

    return NextResponse.json({ status: 'ok' })

  } catch (error) {
    console.error('Webhook error:', error)
    return NextResponse.json({ status: 'ok' })
  }
}