import { and, eq, gt, lte, ne, sql } from "drizzle-orm"
import {
  DEFAULT_MAIL_BRAND_NAME,
  DEFAULT_MAIL_MAX_RETRIES,
  DEFAULT_MAIL_TIMEOUT_MS,
  DEFAULT_RESEND_API_BASE_URL,
  DEFAULT_RESEND_DAILY_LIMIT,
  DEFAULT_RESEND_MONTHLY_LIMIT,
} from "./config.mjs"
import { deriveSubkey, hmacSha256Hex, sha256Hex } from "./crypto-utils.mjs"
import { mailDeliveryLog, mailQuotaCounters } from "./db/schema.mjs"
import { renderAuthEmail } from "./email-templates.mjs"

const DAY_PERIOD = "day"
const MONTH_PERIOD = "month"
const DEFAULT_DELIVERY_LOG_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_ALERT_DEDUP_WINDOW_MS = 60 * 1000
const DEFAULT_MIN_REQUEST_INTERVAL_MS = 550 // Conservative pacing under Resend free tier 2 req/sec
const MAX_INLINE_RETRY_AFTER_MS = 3000

export class MailDeliveryError extends Error {
  constructor(
    code,
    publicMessage,
    { httpStatus = 503, retryAfterSeconds = null, retryable = true, cause = undefined } = {},
  ) {
    super(publicMessage, cause ? { cause } : undefined)
    this.name = "MailDeliveryError"
    this.code = code
    this.publicMessage = publicMessage
    this.httpStatus = httpStatus
    this.retryAfterSeconds = retryAfterSeconds
    this.retryable = retryable
  }
}

function formatUtcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

function formatUtcMonthKey(ms) {
  return new Date(ms).toISOString().slice(0, 7)
}

function secondsUntilNextUtcDay(ms) {
  const date = new Date(ms)
  const nextMidnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)
  return Math.max(60, Math.ceil((nextMidnight - ms) / 1000))
}

function parseRetryAfterSeconds(headerValue, nowMs) {
  if (!headerValue) return null
  const trimmed = String(headerValue).trim()
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 3600) : null
  }
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs)) {
    const diff = Math.ceil((dateMs - nowMs) / 1000)
    return diff > 0 ? Math.min(diff, 3600) : null
  }
  return null
}

function defaultSleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function createResendMailer({
  db,
  secret,
  mailConfig,
  expectedOrigin = null,
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  sleep = defaultSleep,
  onEvent = null,
  minRequestIntervalMs = DEFAULT_MIN_REQUEST_INTERVAL_MS,
  maxInlineRetryAfterMs = MAX_INLINE_RETRY_AFTER_MS,
  baseRetryBackoffMs = 300,
  alertDedupWindowMs = DEFAULT_ALERT_DEDUP_WINDOW_MS,
  stalePendingWindowMs: customStalePendingWindowMs = null,
} = {}) {
  if (!db) {
    throw new Error("Database instance is required for Resend mailer persistent quota & idempotency.")
  }
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("Strong secret is required to derive mail HMAC keys.")
  }
  if (!mailConfig || mailConfig.provider !== "resend" || !mailConfig.apiKey || !mailConfig.from) {
    throw new Error("Valid Resend mailConfig (provider=resend, apiKey, from) is required.")
  }

  const mailHmacKey = deriveSubkey(secret, "resend-mail-delivery-hmac")
  const apiBaseUrl = (mailConfig.apiBaseUrl || DEFAULT_RESEND_API_BASE_URL).replace(/\/+$/, "")
  const apiEndpoint = `${apiBaseUrl}/emails`
  const dailyLimit = mailConfig.dailyLimit ?? DEFAULT_RESEND_DAILY_LIMIT
  const monthlyLimit = mailConfig.monthlyLimit ?? DEFAULT_RESEND_MONTHLY_LIMIT
  const timeoutMs = mailConfig.timeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS
  const maxRetries = mailConfig.maxRetries ?? DEFAULT_MAIL_MAX_RETRIES
  const brandName = mailConfig.brandName || DEFAULT_MAIL_BRAND_NAME
  const siteUrl = mailConfig.siteUrl || expectedOrigin || ""
  const stalePendingWindowMs =
    Number.isFinite(customStalePendingWindowMs) && customStalePendingWindowMs > 0
      ? Math.trunc(customStalePendingWindowMs)
      : timeoutMs * (maxRetries + 1) + maxRetries * maxInlineRetryAfterMs + 10_000

  let pacingChain = Promise.resolve()
  let nextAllowedAt = 0

  function emitSafeEvent(details) {
    if (typeof onEvent !== "function") return
    try {
      onEvent(details)
    } catch {
      // Never allow observability callback to crash mail flow.
    }
  }

  function hashRecipient(email) {
    return hmacSha256Hex(mailHmacKey, String(email ?? "").trim().toLowerCase()).slice(0, 24)
  }

  function buildIdempotencyKey(message, recipientHash, currentTime) {
    const type = String(message?.type ?? "unknown").trim()
    if (typeof message?.idempotencyKey === "string" && message.idempotencyKey.trim()) {
      return hmacSha256Hex(mailHmacKey, `explicit:${type}:${message.idempotencyKey.trim()}`).slice(0, 48)
    }
    if (typeof message?.token === "string" && message.token.trim()) {
      const tokenDigest = sha256Hex(message.token.trim())
      return hmacSha256Hex(mailHmacKey, `token:${type}:${recipientHash}:${tokenDigest}`).slice(0, 48)
    }
    const eventName = String(message?.meta?.event ?? "general").trim()
    const bucket = alertDedupWindowMs > 0 ? Math.floor(currentTime / alertDedupWindowMs) : currentTime
    return hmacSha256Hex(mailHmacKey, `event:${type}:${recipientHash}:${eventName}:${bucket}`).slice(0, 48)
  }

  function ensureQuotaRowTx(tx, periodType, periodKey, currentTime) {
    tx.insert(mailQuotaCounters)
      .values({
        periodType,
        periodKey,
        sentCount: 0,
        reservedCount: 0,
        updatedAt: currentTime,
      })
      .onConflictDoNothing()
      .run()
    return tx
      .select()
      .from(mailQuotaCounters)
      .where(and(eq(mailQuotaCounters.periodType, periodType), eq(mailQuotaCounters.periodKey, periodKey)))
      .get()
  }

  function reconcileStalePendingTx(tx, currentTime) {
    const staleCutoff = currentTime - stalePendingWindowMs
    const pendingEvents = []
    let reconciledCount = 0
    let orphanedReconciledCount = 0

    const staleRows = tx
      .select({
        idempotencyKey: mailDeliveryLog.idempotencyKey,
        mailType: mailDeliveryLog.mailType,
        recipientHash: mailDeliveryLog.recipientHash,
        updatedAt: mailDeliveryLog.updatedAt,
        expiresAt: mailDeliveryLog.expiresAt,
      })
      .from(mailDeliveryLog)
      .where(and(eq(mailDeliveryLog.status, "pending"), lte(mailDeliveryLog.updatedAt, staleCutoff)))
      .all()

    for (const row of staleRows) {
      const origDayKey = formatUtcDayKey(row.updatedAt)
      const origMonthKey = formatUtcMonthKey(row.updatedAt)
      const nextExpiresAt = Math.max(row.expiresAt ?? 0, currentTime + DEFAULT_DELIVERY_LOG_TTL_MS)

      const updated = tx
        .update(mailDeliveryLog)
        .set({
          status: "uncertain",
          errorCode: "MAIL_PENDING_RECONCILED",
          updatedAt: currentTime,
          expiresAt: nextExpiresAt,
        })
        .where(
          and(
            eq(mailDeliveryLog.idempotencyKey, row.idempotencyKey),
            eq(mailDeliveryLog.status, "pending"),
            eq(mailDeliveryLog.updatedAt, row.updatedAt),
          ),
        )
        .returning({ idempotencyKey: mailDeliveryLog.idempotencyKey })
        .get()

      if (!updated) continue

      for (const [periodType, periodKey] of [
        [DAY_PERIOD, origDayKey],
        [MONTH_PERIOD, origMonthKey],
      ]) {
        ensureQuotaRowTx(tx, periodType, periodKey, currentTime)
        tx.update(mailQuotaCounters)
          .set({
            reservedCount: sql`CASE WHEN ${mailQuotaCounters.reservedCount} > 0 THEN ${mailQuotaCounters.reservedCount} - 1 ELSE 0 END`,
            sentCount: sql`${mailQuotaCounters.sentCount} + 1`,
            updatedAt: currentTime,
          })
          .where(and(eq(mailQuotaCounters.periodType, periodType), eq(mailQuotaCounters.periodKey, periodKey)))
          .run()
      }

      reconciledCount += 1
      pendingEvents.push({
        type: row.mailType,
        recipientHash: row.recipientHash,
        status: "stale_pending_reconciled",
        provider: "resend",
        origDayKey,
        origMonthKey,
        reconciledAt: currentTime,
      })
    }

    // Reconcile any leftover orphaned reserved_count > actual active pending rows (e.g. from pre-fix leaks).
    // Conservatively convert the excess delta from reserved_count -> sent_count so real limits are never weakened.
    const activePendingRows = tx
      .select({ updatedAt: mailDeliveryLog.updatedAt })
      .from(mailDeliveryLog)
      .where(eq(mailDeliveryLog.status, "pending"))
      .all()

    const activeByPeriod = new Map()
    for (const row of activePendingRows) {
      const dKey = `${DAY_PERIOD}:${formatUtcDayKey(row.updatedAt)}`
      const mKey = `${MONTH_PERIOD}:${formatUtcMonthKey(row.updatedAt)}`
      activeByPeriod.set(dKey, (activeByPeriod.get(dKey) ?? 0) + 1)
      activeByPeriod.set(mKey, (activeByPeriod.get(mKey) ?? 0) + 1)
    }

    const reservedCounterRows = tx
      .select()
      .from(mailQuotaCounters)
      .where(gt(mailQuotaCounters.reservedCount, 0))
      .all()

    for (const counter of reservedCounterRows) {
      const activeCount = activeByPeriod.get(`${counter.periodType}:${counter.periodKey}`) ?? 0
      if (counter.reservedCount > activeCount) {
        const orphanDelta = counter.reservedCount - activeCount
        tx.update(mailQuotaCounters)
          .set({
            reservedCount: activeCount,
            sentCount: sql`${mailQuotaCounters.sentCount} + ${orphanDelta}`,
            updatedAt: currentTime,
          })
          .where(
            and(
              eq(mailQuotaCounters.periodType, counter.periodType),
              eq(mailQuotaCounters.periodKey, counter.periodKey),
            ),
          )
          .run()
        orphanedReconciledCount += orphanDelta
        pendingEvents.push({
          status: "orphaned_reservation_reconciled",
          provider: "resend",
          periodType: counter.periodType,
          periodKey: counter.periodKey,
          orphanDelta,
          reconciledAt: currentTime,
        })
      }
    }

    return { reconciledCount, orphanedReconciledCount, pendingEvents }
  }

  function reconcileStalePending() {
    const currentTime = now()
    const outcome = db.transaction(
      (tx) => reconcileStalePendingTx(tx, currentTime),
      { behavior: "immediate" },
    )
    for (const evt of outcome.pendingEvents) {
      emitSafeEvent(evt)
    }
    return {
      reconciledCount: outcome.reconciledCount,
      orphanedReconciledCount: outcome.orphanedReconciledCount,
      reconciledAt: currentTime,
    }
  }

  function reserveQuotaAndIdempotency({ idempotencyKey, mailType, recipientHash, currentTime }) {
    const dayKey = formatUtcDayKey(currentTime)
    const monthKey = formatUtcMonthKey(currentTime)

    const outcome = db.transaction(
      (tx) => {
        const reconciled = reconcileStalePendingTx(tx, currentTime)
        tx.delete(mailDeliveryLog)
          .where(and(lte(mailDeliveryLog.expiresAt, currentTime), ne(mailDeliveryLog.status, "pending")))
          .run()

        const existing = tx
          .select()
          .from(mailDeliveryLog)
          .where(eq(mailDeliveryLog.idempotencyKey, idempotencyKey))
          .get()

        if (existing) {
          if (existing.status === "sent") {
            return {
              action: "dedup_sent",
              providerMessageId: existing.providerMessageId,
              dayKey,
              monthKey,
              pendingEvents: reconciled.pendingEvents,
            }
          }
          if (existing.status === "pending") {
            return {
              action: "in_flight",
              providerMessageId: existing.providerMessageId,
              dayKey,
              monthKey,
              pendingEvents: reconciled.pendingEvents,
            }
          }
          if (existing.status === "uncertain") {
            return {
              action: "uncertain_previous",
              providerMessageId: existing.providerMessageId,
              dayKey,
              monthKey,
              pendingEvents: reconciled.pendingEvents,
            }
          }
        }

        const dayRow = ensureQuotaRowTx(tx, DAY_PERIOD, dayKey, currentTime)
        const monthRow = ensureQuotaRowTx(tx, MONTH_PERIOD, monthKey, currentTime)

        const dayUsed = (dayRow?.sentCount ?? 0) + (dayRow?.reservedCount ?? 0)
        const monthUsed = (monthRow?.sentCount ?? 0) + (monthRow?.reservedCount ?? 0)

        if (dayUsed >= dailyLimit) {
          return {
            action: "quota_exceeded",
            scope: DAY_PERIOD,
            dayKey,
            monthKey,
            retryAfterSeconds: secondsUntilNextUtcDay(currentTime),
            pendingEvents: reconciled.pendingEvents,
          }
        }
        if (monthUsed >= monthlyLimit) {
          return {
            action: "quota_exceeded",
            scope: MONTH_PERIOD,
            dayKey,
            monthKey,
            retryAfterSeconds: null,
            pendingEvents: reconciled.pendingEvents,
          }
        }

        tx.update(mailQuotaCounters)
          .set({
            reservedCount: sql`${mailQuotaCounters.reservedCount} + 1`,
            updatedAt: currentTime,
          })
          .where(and(eq(mailQuotaCounters.periodType, DAY_PERIOD), eq(mailQuotaCounters.periodKey, dayKey)))
          .run()

        tx.update(mailQuotaCounters)
          .set({
            reservedCount: sql`${mailQuotaCounters.reservedCount} + 1`,
            updatedAt: currentTime,
          })
          .where(and(eq(mailQuotaCounters.periodType, MONTH_PERIOD), eq(mailQuotaCounters.periodKey, monthKey)))
          .run()

        const nextAttemptBase = existing ? existing.attemptCount : 0
        tx.insert(mailDeliveryLog)
          .values({
            idempotencyKey,
            mailType,
            recipientHash,
            status: "pending",
            provider: "resend",
            providerMessageId: "",
            attemptCount: nextAttemptBase,
            httpStatus: null,
            errorCode: "",
            createdAt: currentTime,
            updatedAt: currentTime,
            expiresAt: currentTime + DEFAULT_DELIVERY_LOG_TTL_MS,
          })
          .onConflictDoUpdate({
            target: mailDeliveryLog.idempotencyKey,
            set: {
              status: "pending",
              errorCode: "",
              httpStatus: null,
              updatedAt: currentTime,
              expiresAt: currentTime + DEFAULT_DELIVERY_LOG_TTL_MS,
            },
          })
          .run()

        return {
          action: "reserved",
          dayKey,
          monthKey,
          reservedAt: currentTime,
          pendingEvents: reconciled.pendingEvents,
        }
      },
      { behavior: "immediate" },
    )

    for (const evt of outcome.pendingEvents ?? []) {
      emitSafeEvent(evt)
    }
    return outcome
  }

  function finalizeDelivery({
    idempotencyKey,
    dayKey,
    monthKey,
    reservedAt,
    status,
    consumeQuota,
    providerMessageId = "",
    attemptCount = 1,
    httpStatus = null,
    errorCode = "",
  }) {
    const currentTime = now()
    return db.transaction(
      (tx) => {
        // CAS guard: only touch quota counters if this exact pending reservation has NOT already
        // been reconciled by another worker/restart! Prevents double-decrement & double-count.
        const updated = tx
          .update(mailDeliveryLog)
          .set({
            status,
            providerMessageId: String(providerMessageId ?? "").slice(0, 128),
            attemptCount: sql`${mailDeliveryLog.attemptCount} + ${Math.max(1, attemptCount)}`,
            httpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
            errorCode: String(errorCode ?? "").slice(0, 64),
            updatedAt: currentTime,
          })
          .where(
            and(
              eq(mailDeliveryLog.idempotencyKey, idempotencyKey),
              eq(mailDeliveryLog.status, "pending"),
              eq(mailDeliveryLog.updatedAt, reservedAt),
            ),
          )
          .returning({ idempotencyKey: mailDeliveryLog.idempotencyKey })
          .get()

        if (!updated) {
          // Reservation was already reconciled to "uncertain" (quota already conservatively counted).
          // If the stalled request actually succeeded at Resend, record the final "sent" status
          // without altering quota counters again.
          if (status === "sent") {
            tx.update(mailDeliveryLog)
              .set({
                status: "sent",
                providerMessageId: String(providerMessageId ?? "").slice(0, 128),
                attemptCount: sql`${mailDeliveryLog.attemptCount} + ${Math.max(1, attemptCount)}`,
                httpStatus: Number.isInteger(httpStatus) ? httpStatus : null,
                errorCode: "",
                updatedAt: currentTime,
              })
              .where(
                and(
                  eq(mailDeliveryLog.idempotencyKey, idempotencyKey),
                  eq(mailDeliveryLog.status, "uncertain"),
                ),
              )
              .run()
          }
          return { finalized: false, alreadyReconciled: true }
        }

        for (const [periodType, periodKey] of [
          [DAY_PERIOD, dayKey],
          [MONTH_PERIOD, monthKey],
        ]) {
          tx.update(mailQuotaCounters)
            .set({
              reservedCount: sql`CASE WHEN ${mailQuotaCounters.reservedCount} > 0 THEN ${mailQuotaCounters.reservedCount} - 1 ELSE 0 END`,
              sentCount: consumeQuota ? sql`${mailQuotaCounters.sentCount} + 1` : mailQuotaCounters.sentCount,
              updatedAt: currentTime,
            })
            .where(and(eq(mailQuotaCounters.periodType, periodType), eq(mailQuotaCounters.periodKey, periodKey)))
            .run()
        }

        return { finalized: true, alreadyReconciled: false }
      },
      { behavior: "immediate" },
    )
  }

  function paceRequest() {
    if (minRequestIntervalMs <= 0) return Promise.resolve()
    const slot = pacingChain.then(async () => {
      const currentTime = now()
      const waitMs = Math.max(0, nextAllowedAt - currentTime)
      if (waitMs > 0) {
        await sleep(waitMs)
      }
      const afterWait = now()
      nextAllowedAt = Math.max(afterWait, nextAllowedAt) + minRequestIntervalMs
    })
    pacingChain = slot.catch(() => {})
    return slot
  }

  async function sendOnce({ payload, idempotencyKey }) {
    await paceRequest()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error("MAIL_TIMEOUT")), timeoutMs)
    if (typeof timer.unref === "function") timer.unref()

    try {
      const response = await fetchImpl(apiEndpoint, {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${mailConfig.apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })

      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        return {
          ok: false,
          status: response.status || 302,
          redirected: true,
          retryAfterSeconds: null,
          timedOut: false,
          uncertainNetwork: false,
        }
      }

      let responseJson = null
      try {
        responseJson = await response.json()
      } catch {
        responseJson = null
      }

      if (response.ok) {
        const providerMessageId =
          typeof responseJson?.id === "string" && responseJson.id.trim() ? responseJson.id.trim() : ""
        return { ok: true, status: response.status, providerMessageId }
      }

      const retryAfterSeconds = parseRetryAfterSeconds(response.headers?.get?.("retry-after"), now())
      return {
        ok: false,
        status: response.status,
        redirected: false,
        retryAfterSeconds,
        timedOut: false,
        uncertainNetwork: false,
      }
    } catch (error) {
      const timedOut = error?.name === "AbortError" || controller.signal.aborted
      return {
        ok: false,
        status: null,
        redirected: false,
        retryAfterSeconds: null,
        timedOut,
        uncertainNetwork: true,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  // Reconcile any stale pending reservations left behind by an earlier process crash on startup.
  reconcileStalePending()

  return {
    provider: "resend",
    reconcileStalePending,

    getQuotaStatus() {
      reconcileStalePending()
      const currentTime = now()
      const dayKey = formatUtcDayKey(currentTime)
      const monthKey = formatUtcMonthKey(currentTime)
      const dayRow = db
        .select()
        .from(mailQuotaCounters)
        .where(and(eq(mailQuotaCounters.periodType, DAY_PERIOD), eq(mailQuotaCounters.periodKey, dayKey)))
        .get()
      const monthRow = db
        .select()
        .from(mailQuotaCounters)
        .where(and(eq(mailQuotaCounters.periodType, MONTH_PERIOD), eq(mailQuotaCounters.periodKey, monthKey)))
        .get()

      const pendingRow = db
        .select({ cnt: sql`COUNT(*)` })
        .from(mailDeliveryLog)
        .where(eq(mailDeliveryLog.status, "pending"))
        .get()
      const uncertainRow = db
        .select({
          cnt: sql`COUNT(*)`,
          lastReconciledAt: sql`MAX(${mailDeliveryLog.updatedAt})`,
        })
        .from(mailDeliveryLog)
        .where(eq(mailDeliveryLog.status, "uncertain"))
        .get()

      const daySent = dayRow?.sentCount ?? 0
      const dayReserved = dayRow?.reservedCount ?? 0
      const monthSent = monthRow?.sentCount ?? 0
      const monthReserved = monthRow?.reservedCount ?? 0

      return {
        provider: "resend",
        dayKey,
        daySent,
        dayReserved,
        dayUsed: daySent + dayReserved,
        dayLimit: dailyLimit,
        monthKey,
        monthSent,
        monthReserved,
        monthUsed: monthSent + monthReserved,
        monthLimit: monthlyLimit,
        activePendingCount: Number(pendingRow?.cnt) || 0,
        uncertainCount: Number(uncertainRow?.cnt) || 0,
        lastReconciledAt: Number.isFinite(Number(uncertainRow?.lastReconciledAt))
          ? Number(uncertainRow.lastReconciledAt)
          : null,
      }
    },

    async send(message) {
      const recipient = String(message?.to ?? "").trim().toLowerCase()
      if (!recipient || !recipient.includes("@") || /[\r\n\0]/.test(recipient)) {
        throw new MailDeliveryError("MAIL_INVALID_RECIPIENT", "收件人邮箱格式无效。", {
          httpStatus: 400,
          retryable: false,
        })
      }

      const rendered = renderAuthEmail(message, {
        brandName,
        siteUrl,
        expectedOrigin,
      })

      const currentTime = now()
      const mailType = String(message?.type ?? "unknown")
      const recipientHash = hashRecipient(recipient)
      const idempotencyKey = buildIdempotencyKey(message, recipientHash, currentTime)

      const reservation = reserveQuotaAndIdempotency({
        idempotencyKey,
        mailType,
        recipientHash,
        currentTime,
      })

      if (reservation.action === "dedup_sent") {
        emitSafeEvent({
          type: mailType,
          recipientHash,
          status: "deduplicated",
          provider: "resend",
          sentAt: currentTime,
        })
        return { ok: true, deduplicated: true, id: reservation.providerMessageId || null }
      }

      if (reservation.action === "in_flight") {
        throw new MailDeliveryError("MAIL_IN_FLIGHT", "相同邮件正在发送处理中，请稍候片刻再试。", {
          httpStatus: 429,
          retryAfterSeconds: 5,
          retryable: true,
        })
      }

      if (reservation.action === "uncertain_previous") {
        emitSafeEvent({
          type: mailType,
          recipientHash,
          status: "uncertain_blocked",
          provider: "resend",
          sentAt: currentTime,
        })
        throw new MailDeliveryError(
          "MAIL_DELIVERY_UNCERTAIN",
          "上次邮件发送结果未知，为避免重复发送请先检查收件箱，或稍后重新触发新邮件。",
          {
            httpStatus: 503,
            retryable: false,
          },
        )
      }

      if (reservation.action === "quota_exceeded") {
        emitSafeEvent({
          type: mailType,
          recipientHash,
          status: "quota_exceeded",
          scope: reservation.scope,
          provider: "resend",
          sentAt: currentTime,
        })
        throw new MailDeliveryError(
          "MAIL_QUOTA_EXCEEDED",
          reservation.scope === DAY_PERIOD
            ? "今日系统邮件发送已达保守保护上限，请明日再试或联系管理员。"
            : "本月系统邮件发送已达保守保护上限，请联系管理员处理。",
          {
            httpStatus: reservation.scope === DAY_PERIOD ? 429 : 503,
            retryAfterSeconds: reservation.retryAfterSeconds,
            retryable: true,
          },
        )
      }

      const payload = {
        from: mailConfig.from,
        to: [recipient],
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        ...(mailConfig.replyTo ? { reply_to: mailConfig.replyTo } : {}),
      }

      let lastResult = null
      let attempts = 0
      let hadUncertainNetworkOutcome = false
      let finalized = false

      try {
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          attempts += 1
          const result = await sendOnce({ payload, idempotencyKey })
          lastResult = result

          if (result.ok) {
            const fin = finalizeDelivery({
              idempotencyKey,
              dayKey: reservation.dayKey,
              monthKey: reservation.monthKey,
              reservedAt: reservation.reservedAt,
              status: "sent",
              consumeQuota: true,
              providerMessageId: result.providerMessageId,
              attemptCount: attempts,
              httpStatus: result.status,
            })
            finalized = true
            emitSafeEvent({
              type: mailType,
              recipientHash,
              status: fin.alreadyReconciled ? "late_sent_after_reconcile" : "sent",
              provider: "resend",
              attempts,
              sentAt: now(),
            })
            return { ok: true, deduplicated: false, id: result.providerMessageId || null }
          }

          if (result.uncertainNetwork || result.status === null) {
            hadUncertainNetworkOutcome = true
          }

          // Never follow redirects or retry 3xx responses.
          if (result.redirected) {
            break
          }

          const isRateLimit = result.status === 429
          const isTransientHttp = result.status !== null && result.status >= 500
          const isNetworkOrTimeout = result.status === null
          const canRetry = attempt < maxRetries && (isRateLimit || isTransientHttp || isNetworkOrTimeout)

          if (!canRetry) break

          // Never truncate a long Retry-After to retry early! If Retry-After exceeds inline wait budget,
          // stop retrying immediately and surface the full Retry-After to the caller.
          if (isRateLimit && result.retryAfterSeconds !== null) {
            const requestedWaitMs = result.retryAfterSeconds * 1000
            if (requestedWaitMs > maxInlineRetryAfterMs) {
              break
            }
            await sleep(requestedWaitMs)
            continue
          }

          const backoffMs = Math.min(baseRetryBackoffMs * 2 ** attempt, maxInlineRetryAfterMs)
          await sleep(backoffMs)
        }

        // Conservative accounting: if ANY attempt had an uncertain network outcome (timeout / AbortError /
        // transport reset after sending), Resend may have already accepted the request, so we MUST count
        // it against daily/monthly quota even if a subsequent retry got 429 or 5xx.
        const status = lastResult?.status ?? null

        let errorCode = "MAIL_PROVIDER_UNAVAILABLE"
        let httpStatus = 503
        let publicMessage = "邮件服务暂时不可用，请稍后重试。"
        let retryAfterSeconds = lastResult?.retryAfterSeconds ?? null
        let retryable = true

        if (lastResult?.redirected) {
          errorCode = "MAIL_REDIRECT_BLOCKED"
          httpStatus = 503
          retryable = false
          publicMessage = "邮件发送通道响应异常，已拒绝重定向以防内容泄露。"
        } else if (status === 429) {
          errorCode = "MAIL_RATE_LIMITED"
          httpStatus = 429
          retryAfterSeconds = retryAfterSeconds ?? 10
          publicMessage = "邮件发送频率受限，请稍后重试。"
        } else if (status === 401 || status === 403) {
          errorCode = "MAIL_PROVIDER_AUTH_FAILED"
          httpStatus = 503
          retryable = false
          publicMessage = "邮件发送服务配置异常，请联系管理员处理。"
        } else if (status !== null && status >= 400 && status < 500) {
          errorCode = "MAIL_DELIVERY_FAILED"
          httpStatus = 503
          retryable = false
          publicMessage = "邮件投递请求被拒绝，请稍后重试或联系管理员。"
        } else if (lastResult?.timedOut) {
          errorCode = "MAIL_TIMEOUT"
          httpStatus = 503
          publicMessage = "邮件发送超时，请稍后检查收件箱或重试。"
        }

        const fin = finalizeDelivery({
          idempotencyKey,
          dayKey: reservation.dayKey,
          monthKey: reservation.monthKey,
          reservedAt: reservation.reservedAt,
          status: "failed",
          consumeQuota: hadUncertainNetworkOutcome,
          attemptCount: attempts,
          httpStatus: status,
          errorCode,
        })
        finalized = true

        emitSafeEvent({
          type: mailType,
          recipientHash,
          status: fin.alreadyReconciled ? "late_failed_after_reconcile" : "failed",
          provider: "resend",
          errorCode,
          httpStatus: status,
          attempts,
          sentAt: now(),
        })

        throw new MailDeliveryError(errorCode, publicMessage, {
          httpStatus,
          retryAfterSeconds,
          retryable,
        })
      } catch (error) {
        if (!finalized) {
          try {
            finalizeDelivery({
              idempotencyKey,
              dayKey: reservation.dayKey,
              monthKey: reservation.monthKey,
              reservedAt: reservation.reservedAt,
              status: "failed",
              consumeQuota: true,
              attemptCount: Math.max(1, attempts),
              httpStatus: null,
              errorCode: "MAIL_INTERNAL_ERROR",
            })
          } catch {
            // Reconciler will recover on next startup/call if DB itself failed.
          }
          finalized = true
        }
        throw error
      }
    },
  }
}
