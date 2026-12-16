import { sha256Hex } from "./crypto-utils.mjs"

export function createLocalMockMailer({ now = () => Date.now(), onEvent = null } = {}) {
  const messages = []

  return {
    async send(message) {
      const sentAt = now()
      const record = {
        id: `${sentAt}-${messages.length + 1}`,
        type: String(message.type ?? "unknown"),
        to: String(message.to ?? "").toLowerCase(),
        subject: String(message.subject ?? ""),
        text: String(message.text ?? ""),
        ...(message.url ? { url: String(message.url) } : {}),
        ...(message.token ? { token: String(message.token) } : {}),
        ...(message.meta ? { meta: { ...message.meta } } : {}),
        sentAt,
      }
      messages.push(record)
      if (typeof onEvent === "function") {
        onEvent({
          type: record.type,
          recipientHash: sha256Hex(record.to).slice(0, 12),
          sentAt,
        })
      }
    },

    list() {
      return [...messages]
    },

    listFor(email, type = null) {
      const normalized = String(email ?? "").toLowerCase()
      return messages.filter(
        (entry) => entry.to === normalized && (type === null || entry.type === type),
      )
    },

    latestFor(email, type = null) {
      const matched = this.listFor(email, type)
      return matched.length ? matched[matched.length - 1] : null
    },

    clear() {
      messages.length = 0
    },
  }
}
