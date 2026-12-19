// lib/iris-message-filters.ts
//
// Pure, dependency-free classifiers for the holiday reply tuning in the WhatsApp
// webhook. Kept here (not inline) so each rule is small, readable and testable.
// They are intentionally conservative: when in doubt they let a message through
// to Iris rather than suppress a real patient.

// Words that signal a genuine request/question (used to (a) exclude real
// questions from the "acknowledgement" shortcut and (b) let a real question
// break the loop guard).
const REQUEST_WORDS =
  /\b(when|where|what|why|which|who|how|can|could|would|should|book|booking|appointment|appointments|reschedule|rebook|cancel|slot|available|availability|time|times|open|opening|opens|hours|price|cost|fee|address|location|direction|directions|visit|come|bring|scan|test|exam|glasses|lens|contact|eye|pain|blurry|blurred|vision|see|doctor|optician|refund|result|results|prescription|help)\b/i

export function isRealQuestion(text: string): boolean {
  if (!text) return false
  if (text.includes('?')) return true
  return REQUEST_WORDS.test(text)
}

// Is the message about visiting / booking / opening times? Drives whether the
// closure line is still worth appending even to someone who got the notice.
const VISIT_WORDS =
  /\b(visit|come|coming|book|booking|appointment|appointments|reschedule|rebook|open|opening|opens|hours|time|times|slot|available|availability|closed|holiday)\b/i

export function isAboutVisiting(text: string): boolean {
  if (!text) return false
  return VISIT_WORDS.test(text)
}

// Short acknowledgement: "ok / okay / thanks / thank you / noted / amen /
// received / God bless", emoji-only, up to ~6 words. A real question is never an
// acknowledgement.
const ACK_WORDS =
  /\b(ok|okay|okk|k|kk|thanks|thank|thankyou|thx|ty|noted|note|amen|received|receive|roger|alright|allright|great|nice|cool|fine|good|sure|yes|yeah|yep|yup|welcome|bless|god|merry|happy|christmas|xmas|regards|cheers)\b/i

export function isShortAcknowledgement(text: string): boolean {
  const t = (text ?? '').trim()
  if (!t) return false
  // Emoji / punctuation only (no latin letters or digits) → treat as an ack.
  if (!/[a-z0-9]/i.test(t)) return true
  // A real question/request is never a bare acknowledgement.
  if (isRealQuestion(t)) return false
  const normalized = t
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const words = normalized ? normalized.split(' ') : []
  if (words.length === 0) return true // letters stripped away → emoji/punct only
  if (words.length > 6) return false
  return ACK_WORDS.test(normalized)
}

// WhatsApp Business auto-greetings / away messages / obvious sales broadcasts.
// Matched conservatively: these exact phrases don't appear in normal patient
// messages, so a real enquiry is never silently dropped.
const AUTO_PATTERNS: RegExp[] = [
  /thank(s| you) for contacting/i,
  /please let us know how we can help/i,
  /how (can|may) we help you/i,
  /we are currently (away|unavailable|closed|out)/i,
  /currently away/i,
  /away (message|from (the )?(office|phone))/i,
  /out of (the )?office/i,
  /will (get|be) back to you/i,
  /get back to you (as soon as|shortly|soon|within)/i,
  /this is an automated/i,
  /automated (reply|response|message)/i,
  /do not reply to this (message|number)/i,
]

const SALES_PATTERNS: RegExp[] = [
  /\b(limited[- ]time offer|special offer|promo code|discount code|% ?off\b|buy now|order now|shop now|sale ends|best price|wholesale|dm to order|click the link below)\b/i,
]

export function looksAutomated(text: string): boolean {
  if (!text) return false
  return AUTO_PATTERNS.some((r) => r.test(text)) || SALES_PATTERNS.some((r) => r.test(text))
}

// Does Iris's OWN reply claim she handed the matter to a human? Used as an
// integrity safeguard: if she makes this promise, the conversation is flagged
// "needs staff" so the claim is actually true — she can never promise a handoff
// that didn't happen.
const HANDOFF_CLAIM_PATTERNS: RegExp[] = [
  /passed (it|this|that|them)?\s*(on|along)/i,
  /pass(ing|ed)?\s+(it|this|that)?\s*(on|along)?\s*to (the )?(team|staff|doctor|optometrist|management)/i,
  /forward(ed|ing)?\s+.{0,24}\bto (the )?(team|staff|doctor|management)/i,
  /flag(ged|ging)?\s+.{0,24}\bfor (the )?(team|staff|doctor)/i,
  /(notified|told|informed|alerted|let)\s+(the )?(team|staff|doctor|management)\s*(know)?/i,
  /(the )?(team|staff|doctor|management|someone|a member of (the )?team)\s+will\s+(get back to you|be in touch|reach out|follow up|look into|contact you)/i,
  /\bescalat(e|ed|ing)\b/i,
]

export function claimsHandoffToStaff(text: string): boolean {
  if (!text) return false
  return HANDOFF_CLAIM_PATTERNS.some((r) => r.test(text))
}
