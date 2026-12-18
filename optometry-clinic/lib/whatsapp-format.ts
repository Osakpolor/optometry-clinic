// lib/whatsapp-format.ts
//
// WhatsApp renders bold with *single asterisks*; Claude tends to emit Markdown
// **double asterisks** (and sometimes __underscores__). Convert so emphasis
// renders correctly in WhatsApp instead of showing literal asterisks. Single *
// and _ are left untouched.

export function toWhatsAppBold(text: string): string {
  if (!text) return text
  return text
    .replace(/\*\*([\s\S]+?)\*\*/g, '*$1*') // **bold** → *bold*
    .replace(/__([\s\S]+?)__/g, '*$1*') //     __bold__ → *bold*
}
