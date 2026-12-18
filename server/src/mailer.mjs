import { sha256Hex } from "./crypto-utils.mjs"
import { renderAuthEmail } from "./email-templates.mjs"
import { createResendMailer, MailDeliveryError } from "./resend-mailer.mjs"

export { MailDeliveryError }

export function createLocalMockMailer({
  now = () => Date.now(),
  onEvent = null,
  brandName = undefined,
  siteUrl = undefined,
  expectedOrigin = null,
} = {}) {
  const messages = []

  return {
    provider: "mock",

    async send(message) {
      const sentAt = now()
      let rendered = null
      try {
        rendered = renderAuthEmail(message, {
          ...(brandName ? { brandName } : {}),
          ...(siteUrl ? { siteUrl } : {}),
          expectedOrigin,
        })
      } catch {
        rendered = null
      }
      const record = {
        id: `${sentAt}-${messages.length + 1}`,
        type: String(message.type ?? "unknown"),
        to: String(message.to ?? "").toLowerCase(),
        subject: rendered?.subject ?? String(message.subject ?? ""),
        text: rendered?.text ?? String(message.text ?? ""),
        ...(rendered?.html ? { html: rendered.html } : {}),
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
          provider: "mock",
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

export function createConfiguredMailer({
  db,
  authConfig,
  fetchImpl = undefined,
  now = () => Date.now(),
  sleep = undefined,
  onEvent = null,
} = {}) {
  const mailConfig = authConfig?.mail ?? { provider: "mock" }
  if (mailConfig.provider === "resend") {
    return createResendMailer({
      db,
      secret: authConfig.secret,
      mailConfig,
      expectedOrigin: authConfig.appOrigin ?? null,
      ...(fetchImpl ? { fetchImpl } : {}),
      now,
      ...(sleep ? { sleep } : {}),
      onEvent,
    })
  }
  if (authConfig?.runtimeMode === "production") {
    throw new Error("Mock mailer cannot be instantiated in production mode.")
  }
  return createLocalMockMailer({
    now,
    onEvent,
    brandName: mailConfig.brandName,
    siteUrl: mailConfig.siteUrl ?? authConfig?.appOrigin ?? "",
    expectedOrigin: authConfig?.appOrigin ?? null,
  })
}
