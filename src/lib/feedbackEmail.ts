export const presetReplyEmails = ['marselee@nonghyup.com', 'ggumdole@nonghyup.com'] as const
export const defaultReplyEmail = presetReplyEmails[0]
export const customReplyOption = '__custom__'

const replyEmailStorageKey = 'wangung-feedback-reply-email'

export function isPresetReplyEmail(value: string): boolean {
  return (presetReplyEmails as readonly string[]).includes(value)
}

export function readSavedReplyEmail(): string {
  try {
    const saved = localStorage.getItem(replyEmailStorageKey)?.trim()
    return saved || defaultReplyEmail
  } catch {
    return defaultReplyEmail
  }
}

export function saveReplyEmail(value: string): void {
  try {
    const trimmed = value.trim()
    if (trimmed) localStorage.setItem(replyEmailStorageKey, trimmed)
  } catch {}
}
