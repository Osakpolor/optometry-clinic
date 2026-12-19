'use server'

// app/actions/getConversations.ts
// Threads + per-thread reply context for the inbox, with per-role visibility.
// getConversationMessages parallelises its reads so opening a thread is fast.

import { createClient } from '@/lib/supabase/server'
import { createClient as createAdmin } from '@supabase/supabase-js'
import { getCurrentStaff, resolveAccess, type RoleAccess } from '@/lib/conversationAccess'
import { toTitleCase } from '@/lib/names'

function admin() {
  return createAdmin(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

const WINDOW_MS = 24 * 60 * 60 * 1000

function phoneCore(phone: string): string {
  const digits = (phone ?? '').replace(/\D/g, '')
  return digits.slice(-10)
}

export type ConversationThread = {
  phoneNumber: string
  displayName: string
  kind: 'patient' | 'lead' | 'unknown'
  patientId: string | null
  lastMessageAt: string
  messageCount: number
  lastMessagePreview: string
  lastMessageRole: string
  humanControlled: boolean
  hasUnread: boolean
  needsStaff: boolean
  needsStaffReason: string | null
}

export async function getConversationThreads(): Promise<{
  threads?: ConversationThread[]
  access?: RoleAccess
  error?: string
}> {
  const staff = await getCurrentStaff()
  const access = await resolveAccess(staff?.role)
  if (access.view === 'none') return { threads: [], access }

  const supabase = await createClient()

  const { data: rows, error } = await supabase
    .from('whatsapp_conversations')
    .select('phone_number, role, message, created_at')
    .order('created_at', { ascending: false })
    .limit(3000)

  if (error) return { error: error.message, access }
  if (!rows || rows.length === 0) return { threads: [], access }

  const byPhone = new Map<string, typeof rows>()
  for (const r of rows) {
    const arr = byPhone.get(r.phone_number) ?? []
    arr.push(r)
    byPhone.set(r.phone_number, arr)
  }

  const [{ data: patients }, { data: leads }, { data: controls }, reads] = await Promise.all([
    supabase.from('patients').select('id, full_name, phone, phone2').is('deleted_at', null),
    supabase.from('leads').select('full_name, phone'),
    admin().from('conversation_controls').select('phone_number, human_controlled, needs_staff, needs_staff_reason'),
    staff
      ? admin().from('conversation_reads').select('phone_number, last_read_at').eq('staff_id', staff.id)
      : Promise.resolve({ data: [] as any[] }),
  ])

  const patientByCore = new Map<string, { id: string; name: string }>()
  for (const p of patients ?? []) {
    if (p.phone) patientByCore.set(phoneCore(p.phone), { id: p.id, name: p.full_name })
    if ((p as any).phone2) patientByCore.set(phoneCore((p as any).phone2), { id: p.id, name: p.full_name })
  }
  const leadByCore = new Map<string, string>()
  for (const l of leads ?? []) if (l.phone) leadByCore.set(phoneCore(l.phone), l.full_name)

  const controlByPhone = new Map<
    string,
    { human: boolean; needsStaff: boolean; needsStaffReason: string | null }
  >()
  for (const c of controls ?? [])
    controlByPhone.set(c.phone_number, {
      human: !!c.human_controlled,
      needsStaff: !!(c as any).needs_staff,
      needsStaffReason: ((c as any).needs_staff_reason as string | null) ?? null,
    })

  const readByPhone = new Map<string, string>()
  for (const r of (reads as any).data ?? []) readByPhone.set(r.phone_number, r.last_read_at)

  const threads: ConversationThread[] = []
  for (const [phone, msgs] of byPhone.entries()) {
    const core = phoneCore(phone)
    const patient = patientByCore.get(core)
    const leadName = leadByCore.get(core)
    const last = msgs[0]
    const lastInbound = msgs.find(m => m.role === 'user')
    const readAt = readByPhone.get(phone)
    const hasUnread = !!lastInbound && (!readAt || new Date(lastInbound.created_at) > new Date(readAt))
    const control = controlByPhone.get(phone)

    threads.push({
      phoneNumber: phone,
      // Title-case the name for display; leave a bare phone number untouched.
      displayName: patient?.name ? toTitleCase(patient.name) : leadName ? toTitleCase(leadName) : phone,
      kind: patient ? 'patient' : leadName ? 'lead' : 'unknown',
      patientId: patient?.id ?? null,
      lastMessageAt: last.created_at,
      messageCount: msgs.length,
      lastMessagePreview: last.message?.slice(0, 80) ?? '',
      lastMessageRole: last.role,
      humanControlled: control?.human ?? false,
      hasUnread,
      needsStaff: control?.needsStaff ?? false,
      needsStaffReason: control?.needsStaffReason ?? null,
    })
  }

  threads.sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt))
  return { threads, access }
}

export type ThreadContext = {
  messages?: any[]
  windowOpen: boolean
  humanControlled: boolean
  controlledBy: string | null
  canReply: boolean
  needsStaff?: boolean
  needsStaffReason?: string | null
  restricted?: boolean
  error?: string
}

export async function getConversationMessages(phoneNumber: string): Promise<ThreadContext> {
  const staff = await getCurrentStaff()
  const access = await resolveAccess(staff?.role)

  if (access.view !== 'full') {
    return { windowOpen: false, humanControlled: false, controlledBy: null, canReply: false, restricted: true }
  }

  const supabase = await createClient()

  // Parallelise the three reads — this is the main open-thread speedup.
  const [msgsRes, pendingRes, controlRes] = await Promise.all([
    supabase
      .from('whatsapp_conversations')
      .select('id, role, message, created_at, wa_message_id')
      .eq('phone_number', phoneNumber)
      .order('created_at', { ascending: true })
      .limit(500),
    supabase
      .from('whatsapp_pending_replies')
      .select('last_message_at')
      .eq('phone_number', phoneNumber)
      .maybeSingle(),
    admin()
      .from('conversation_controls')
      .select('human_controlled, controlled_by, needs_staff, needs_staff_reason')
      .eq('phone_number', phoneNumber)
      .maybeSingle(),
  ])

  if (msgsRes.error) {
    return { windowOpen: false, humanControlled: false, controlledBy: null, canReply: access.can_reply, error: msgsRes.error.message }
  }

  const data = msgsRes.data ?? []

  // Attach delivery status to each outgoing line, by joining message_log on
  // wa_message_id. Read via the service-role client so receptionists/doctors
  // (who have no admin RLS read on message_log) still see the status. Older
  // lines with no wa_message_id, and inbound patient messages, get nothing.
  const waIds = data.map(m => m.wa_message_id).filter(Boolean) as string[]
  const statusByWaId = new Map<string, { status: string; error: string | null }>()
  if (waIds.length > 0) {
    const { data: logs } = await admin()
      .from('message_log')
      .select('wa_message_id, status, error_title, error_details, error_code')
      .in('wa_message_id', waIds)
    for (const l of logs ?? []) {
      const error =
        l.error_title ||
        l.error_details ||
        (l.error_code != null ? `Error ${l.error_code}` : null)
      statusByWaId.set(l.wa_message_id as string, { status: l.status as string, error })
    }
  }
  const messages = data.map(m => {
    const log = m.wa_message_id ? statusByWaId.get(m.wa_message_id) : null
    return {
      ...m,
      delivery_status: log?.status ?? null,
      delivery_error: log?.error ?? null,
    }
  })

  let lastInbound = pendingRes.data?.last_message_at ?? null
  if (!lastInbound) {
    const lastUser = data.filter(m => m.role === 'user').slice(-1)[0]
    lastInbound = lastUser?.created_at ?? null
  }
  const windowOpen = lastInbound != null && Date.now() - new Date(lastInbound).getTime() < WINDOW_MS

  return {
    messages,
    windowOpen,
    humanControlled: controlRes.data?.human_controlled ?? false,
    controlledBy: controlRes.data?.controlled_by ?? null,
    canReply: access.can_reply,
    needsStaff: !!(controlRes.data as any)?.needs_staff,
    needsStaffReason: ((controlRes.data as any)?.needs_staff_reason as string | null) ?? null,
  }
}
