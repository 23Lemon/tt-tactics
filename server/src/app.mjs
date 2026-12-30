import { Hono } from "hono"
import { isIP } from "node:net"
import { performance } from "node:perf_hooks"
import { ADMIN_SESSION_COOKIE_NAME } from "./admin-auth.mjs"
import { createAdminService } from "./admin-service.mjs"
import { AuthStorageError, createAuthService } from "./auth.mjs"
import { sha256Hex } from "./crypto-utils.mjs"
import {
  hasClientOwnerField,
  isValidUuid,
  validateAccountDeletionCancelPayload,
  validateAccountDeletionRequestPayload,
  validateCategoriesPayload,
  validateDeleteRoutinePayload,
  validateImportRequestPayload,
  validatePermanentDeleteRoutinePayload,
  validatePreferencesPayload,
  validateRestoreRoutinePayload,
  validateRoundLastReplyUpdatePayload,
  validateRoundReviewPayload,
  validateRoundSummaryUpdatePayload,
  validateRoutinePayload,
} from "./contracts.mjs"
import { MailDeliveryError } from "./mailer.mjs"
import { createMetricsCollector, sanitizeBackupMessage } from "./metrics.mjs"
import { RevocationLedgerError } from "./revocation-ledger.mjs"
import { createSyncStore } from "./sync-store.mjs"

const DEFAULT_MAX_BODY_BYTES = 64_000
const AUTH_MAX_BODY_BYTES = 16_000
const PATCH_MAX_BODY_BYTES = 128_000
const IMPORT_MAX_BODY_BYTES = 16_000_000
const FORBIDDEN_AUTH_INPUT_FIELDS = new Set([
  "id",
  "role",
  "roles",
  "isAdmin",
  "is_admin",
  "admin",
  "emailVerified",
  "email_verified",
  "usernameNormalized",
  "username_normalized",
  "pendingEmail",
  "pending_email",
  "owner",
  "ownerId",
  "owner_id",
  "userId",
  "user_id",
])

function applyPublicHeaders(c) {
  c.header("Cache-Control", "no-store")
  c.header("X-Content-Type-Options", "nosniff")
  c.header("X-Frame-Options", "DENY")
  c.header("Referrer-Policy", "no-referrer")
}

function applyPrivateHeaders(c) {
  c.header("Cache-Control", "private, no-store")
  c.header("X-Content-Type-Options", "nosniff")
  c.header("X-Frame-Options", "DENY")
  c.header("Referrer-Policy", "no-referrer")
  c.header("Cross-Origin-Resource-Policy", "same-origin")
  c.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
}

function applyAdminHeaders(c) {
  c.header("Cache-Control", "private, no-store, no-cache, must-revalidate")
  c.header("Pragma", "no-cache")
  c.header("Expires", "0")
  c.header("X-Content-Type-Options", "nosniff")
  c.header("X-Frame-Options", "DENY")
  c.header("Referrer-Policy", "no-referrer")
  c.header("X-Robots-Tag", "noindex, nofollow, noarchive")
  c.header("Cross-Origin-Resource-Policy", "same-origin")
  c.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
}

const SECURE_ADMIN_SESSION_COOKIE_NAME = `__Secure-${ADMIN_SESSION_COOKIE_NAME}`
const LOOPBACK_SOCKET_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"])
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])
const STRIPPED_PROXY_HEADERS = [
  "x-forwarded-host",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
  "forwarded",
  "cf-connecting-ip",
  "true-client-ip",
  "x-original-url",
  "x-rewrite-url",
]

function getAdminCookieName(secure) {
  return secure ? SECURE_ADMIN_SESSION_COOKIE_NAME : ADMIN_SESSION_COOKIE_NAME
}

function parseCookieValue(cookieHeader, targetName) {
  if (typeof cookieHeader !== "string" || !cookieHeader) return ""
  const pairs = cookieHeader.split(";")
  for (const part of pairs) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    const name = part.slice(0, idx).trim()
    if (name !== targetName) continue
    const rawValue = part.slice(idx + 1).trim()
    try {
      return decodeURIComponent(rawValue)
    } catch {
      return rawValue
    }
  }
  return ""
}

function readAdminCookieValue(cookieHeader, { secure }) {
  return parseCookieValue(cookieHeader, getAdminCookieName(secure))
}

function buildAdminCookie(token, { maxAgeSeconds, secure }) {
  const parts = [
    `${getAdminCookieName(secure)}=${encodeURIComponent(token)}`,
    "Path=/api/admin",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
  ]
  if (secure) parts.push("Secure")
  return parts.join("; ")
}

function buildClearAdminCookies({ secure }) {
  const makeClear = (cookieName, withSecure) => {
    const parts = [
      `${cookieName}=`,
      "Path=/api/admin",
      "HttpOnly",
      "SameSite=Strict",
      "Max-Age=0",
    ]
    if (withSecure) parts.push("Secure")
    return parts.join("; ")
  }
  if (secure) {
    return [
      makeClear(SECURE_ADMIN_SESSION_COOKIE_NAME, true),
      makeClear(ADMIN_SESSION_COOKIE_NAME, true),
    ]
  }
  return [makeClear(ADMIN_SESSION_COOKIE_NAME, false)]
}

function appendClearAdminCookies(c, { secure }) {
  for (const cookie of buildClearAdminCookies({ secure })) {
    c.header("Set-Cookie", cookie, { append: true })
  }
}

function getSetCookieHeaders(headers) {
  if (!headers) return []
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie()
  }
  const single = headers.get("set-cookie")
  return single ? [single] : []
}

function appendResponseCookies(c, sourceHeaders) {
  for (const cookie of getSetCookieHeaders(sourceHeaders)) {
    c.header("Set-Cookie", cookie, { append: true })
  }
}

function isLoopbackSocketAddress(addr) {
  if (typeof addr !== "string" || !addr.trim()) return false
  return LOOPBACK_SOCKET_ADDRS.has(addr.trim().toLowerCase())
}

function normalizeValidIp(raw) {
  if (typeof raw !== "string") return null
  let candidate = raw.trim()
  if (!candidate || candidate.length > 64 || /[\s\r\n\0]/.test(candidate)) return null
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1)
  }
  if (candidate.toLowerCase().startsWith("::ffff:")) {
    const v4 = candidate.slice(7)
    if (isIP(v4) === 4) return v4
  }
  return isIP(candidate) !== 0 ? candidate : null
}

function resolveClientIp(c, { trustProxy = "none" } = {}) {
  const rawSocketRemote = c.env?.incoming?.socket?.remoteAddress
  const socketIp = normalizeValidIp(rawSocketRemote) ?? (typeof rawSocketRemote === "string" && rawSocketRemote.trim() ? rawSocketRemote.trim() : "")

  if (trustProxy === "loopback" && isLoopbackSocketAddress(rawSocketRemote)) {
    const realIp = normalizeValidIp(c.req.header("X-Real-IP") ?? "")
    if (realIp) return realIp

    const xff = c.req.header("X-Forwarded-For")
    if (typeof xff === "string" && xff.trim()) {
      const parts = xff.split(",").map((part) => normalizeValidIp(part)).filter(Boolean)
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (!isLoopbackSocketAddress(parts[i])) return parts[i]
      }
      if (parts.length > 0) return parts[parts.length - 1]
    }
  }

  return socketIp || "local"
}

function normalizeHostValue(rawHost, expectedProtocol = "http:") {
  if (typeof rawHost !== "string") return null
  const trimmed = rawHost.trim().toLowerCase()
  if (!trimmed || trimmed.length > 255 || /[\s,@/\\?#\r\n\0]/.test(trimmed)) {
    return null
  }
  try {
    const parsed = new URL(`${expectedProtocol}//${trimmed}`)
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return null
    }
    return parsed.host.toLowerCase()
  } catch {
    return null
  }
}

function isLoopbackHostHeader(rawHost) {
  const normalized = normalizeHostValue(rawHost, "http:")
  if (!normalized) return false
  try {
    const parsed = new URL(`http://${normalized}`)
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

function validateSameOriginRedirect(rawTarget, expectedOrigin) {
  if (rawTarget === undefined || rawTarget === null || rawTarget === "") {
    return { ok: true, value: undefined }
  }
  if (typeof rawTarget !== "string") {
    return { ok: false, status: 400, code: "INVALID_REDIRECT_URL", error: "回调地址格式无效。" }
  }
  const trimmed = rawTarget.trim()
  if (!trimmed || trimmed.length > 512 || /[\r\n\0\\]/.test(trimmed)) {
    return { ok: false, status: 400, code: "INVALID_REDIRECT_URL", error: "回调地址格式无效。" }
  }
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) {
      return { ok: false, status: 400, code: "INVALID_REDIRECT_URL", error: "拒绝不安全的外部跳转地址。" }
    }
    return { ok: true, value: trimmed }
  }
  if (!expectedOrigin) {
    return { ok: false, status: 400, code: "INVALID_REDIRECT_URL", error: "拒绝外部跳转地址。" }
  }
  try {
    const parsed = new URL(trimmed)
    const expected = new URL(expectedOrigin)
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      return { ok: false, status: 400, code: "INVALID_REDIRECT_URL", error: "拒绝不安全的跳转地址。" }
    }
    if (parsed.origin !== expected.origin) {
      return { ok: false, status: 400, code: "INVALID_REDIRECT_URL", error: "仅允许同源回调地址。" }
    }
    return { ok: true, value: parsed.toString() }
  } catch {
    return { ok: false, status: 400, code: "INVALID_REDIRECT_URL", error: "回调地址格式无效。" }
  }
}

function checkSameOrigin(c, expectedOrigin, { requireOnCookie = false, allowSameSite = false } = {}) {
  const secFetchSite = c.req.header("Sec-Fetch-Site")
  if (secFetchSite === "cross-site" || (!allowSameSite && secFetchSite === "same-site")) {
    return { ok: false, status: 403, error: "拒绝跨站请求。" }
  }

  let targetOrigin = expectedOrigin
  if (!targetOrigin) {
    try {
      targetOrigin = new URL(c.req.url).origin
    } catch {
      return { ok: false, status: 403, error: "拒绝跨站请求。" }
    }
  }

  const origin = c.req.header("Origin")
  if (origin !== undefined) {
    if (!origin || origin === "null" || origin !== targetOrigin) {
      return { ok: false, status: 403, error: "拒绝跨站请求。" }
    }
    return { ok: true }
  }

  const referer = c.req.header("Referer")
  if (referer !== undefined) {
    try {
      if (new URL(referer).origin !== targetOrigin) {
        return { ok: false, status: 403, error: "拒绝跨站请求。" }
      }
      return { ok: true }
    } catch {
      return { ok: false, status: 403, error: "拒绝跨站请求。" }
    }
  }

  if (requireOnCookie && c.req.header("Cookie")) {
    return { ok: false, status: 403, error: "缺少同源校验头，拒绝请求。" }
  }

  return { ok: true }
}

function hasForbiddenAuthField(obj) {
  if (!obj || typeof obj !== "object") return false
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_AUTH_INPUT_FIELDS.has(key)) return true
  }
  return false
}

async function readLimitedUtf8Body(request, maxBytes) {
  const contentLength = request.headers.get("Content-Length")
  if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
    if (Number(contentLength.trim()) > maxBytes) {
      return { ok: false, status: 413, error: "请求体过大。" }
    }
  }

  if (!request.body) {
    return { ok: true, text: "" }
  }

  const reader = request.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const parts = []
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!(value instanceof Uint8Array)) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        return { ok: false, status: 413, error: "请求体过大。" }
      }
      const chunkText = decoder.decode(value, { stream: true })
      if (chunkText) parts.push(chunkText)
    }
    const tail = decoder.decode()
    if (tail) parts.push(tail)
    return { ok: true, text: parts.join("") }
  } catch (error) {
    await reader.cancel().catch(() => {})
    if (error instanceof TypeError) {
      return { ok: false, status: 400, error: "请求体必须是有效的 UTF-8 编码。" }
    }
    throw error
  } finally {
    reader.releaseLock()
  }
}

async function readJsonObject(
  c,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
  { expectedOrigin = null, requireOriginOnCookie = false, rejectOwnerFields = true } = {},
) {
  const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: requireOriginOnCookie })
  if (!originCheck.ok) {
    return originCheck
  }

  const contentType = c.req.header("Content-Type") ?? ""
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return { ok: false, status: 400, error: "请求体必须为 JSON。" }
  }

  const body = await readLimitedUtf8Body(c.req.raw, maxBytes)
  if (!body.ok) {
    return body
  }

  let parsed
  try {
    parsed = JSON.parse(body.text)
  } catch {
    return { ok: false, status: 400, error: "JSON 格式有误。" }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "请求体必须是 JSON 对象。" }
  }

  if (rejectOwnerFields && hasClientOwnerField(parsed)) {
    return { ok: false, status: 400, error: "不允许由客户端指定账号归属。" }
  }

  return { ok: true, data: parsed }
}

function sanitizeForwardedHeaders(originalHeaders, { expectedOrigin, clientIp = null, ensureOrigin = false } = {}) {
  const headers = new Headers(originalHeaders)
  for (const headerName of STRIPPED_PROXY_HEADERS) {
    headers.delete(headerName)
  }
  if (clientIp && clientIp !== "local" && isIP(clientIp) !== 0) {
    headers.set("x-forwarded-for", clientIp)
  }
  if (expectedOrigin) {
    const expectedParsed = new URL(expectedOrigin)
    headers.set("x-forwarded-proto", expectedParsed.protocol.replace(":", ""))
    headers.set("host", expectedParsed.host)
  }
  if (ensureOrigin && !headers.has("origin") && !headers.has("referer") && expectedOrigin) {
    headers.set("origin", expectedOrigin)
  }
  return headers
}

function buildCanonicalForwardedUrl(rawUrl, expectedOrigin) {
  if (!expectedOrigin) return rawUrl
  try {
    const parsed = new URL(rawUrl)
    const target = new URL(`${parsed.pathname}${parsed.search}`, expectedOrigin)
    return target.toString()
  } catch {
    return rawUrl
  }
}

function buildForwardedJsonRequest(originalRequest, payload, { expectedOrigin, clientIp = null } = {}) {
  const headers = sanitizeForwardedHeaders(originalRequest.headers, {
    expectedOrigin,
    clientIp,
    ensureOrigin: true,
  })
  headers.set("content-type", "application/json")
  headers.delete("content-length")
  return new Request(buildCanonicalForwardedUrl(originalRequest.url, expectedOrigin), {
    method: originalRequest.method,
    headers,
    body: JSON.stringify(payload),
  })
}

function buildForwardedRequest(originalRequest, { expectedOrigin, clientIp = null } = {}) {
  const headers = sanitizeForwardedHeaders(originalRequest.headers, {
    expectedOrigin,
    clientIp,
    ensureOrigin: originalRequest.method !== "GET" && originalRequest.method !== "HEAD",
  })
  const canonicalUrl = buildCanonicalForwardedUrl(originalRequest.url, expectedOrigin)
  if (canonicalUrl !== originalRequest.url) {
    return new Request(canonicalUrl, {
      method: originalRequest.method,
      headers,
      ...(originalRequest.method !== "GET" && originalRequest.method !== "HEAD"
        ? { body: originalRequest.body, duplex: "half" }
        : {}),
    })
  }
  return new Request(originalRequest, { headers })
}

function wrapBetterAuthResponse(response, extraCookies = []) {
  const headers = new Headers(response.headers)
  headers.set("Cache-Control", "private, no-store")
  headers.set("X-Content-Type-Options", "nosniff")
  headers.set("X-Frame-Options", "DENY")
  headers.set("Referrer-Policy", "no-referrer")
  headers.set("Cross-Origin-Resource-Policy", "same-origin")
  headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
  for (const cookie of extraCookies) {
    headers.append("Set-Cookie", cookie)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function resolveAuthRateLimitRule(pathname, method) {
  if ((pathname === "/api/auth/sign-up/email" || pathname === "/api/auth/sign-up/username") && method === "POST") {
    return "signUp"
  }
  if ((pathname === "/api/auth/sign-in/email" || pathname === "/api/auth/sign-in/identifier") && method === "POST") {
    return "signIn"
  }
  if (pathname === "/api/auth/request-password-reset" && method === "POST") return "passwordResetRequest"
  if (pathname === "/api/auth/reset-password" && method === "POST") return "passwordReset"
  if (
    ((pathname === "/api/auth/send-verification-email" || pathname === "/api/auth/bind-email") && method === "POST") ||
    (pathname === "/api/auth/verify-email" && method === "GET")
  ) {
    return "emailVerification"
  }
  if (
    (pathname === "/api/auth/change-email" ||
      pathname === "/api/auth/change-password" ||
      pathname === "/api/auth/set-username") &&
    method === "POST"
  ) {
    return "accountSecurity"
  }
  return null
}

function isAllowedBetterAuthPassthrough(pathname, method) {
  if (pathname === "/api/auth/list-sessions" && method === "GET") return true
  if (pathname.startsWith("/api/auth/reset-password/") && method === "GET") return true
  return false
}

function formatRetryAfterWait(retryAfterSeconds) {
  const secs = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 1))
  if (secs < 60) return `${secs} 秒`
  if (secs < 3600) {
    const mins = Math.floor(secs / 60)
    const rem = secs % 60
    return rem === 0 ? `${mins} 分钟` : `${mins} 分 ${rem} 秒`
  }
  const hours = Math.floor(secs / 3600)
  const remMins = Math.ceil((secs % 3600) / 60)
  return remMins === 0 ? `${hours} 小时` : `${hours} 小时 ${remMins} 分钟`
}

function checkExpectedAccountHeader(c, actualUserId) {
  const expectedAccount = c.req.header("X-TT-Expected-Account")?.trim()
  if (expectedAccount && actualUserId && expectedAccount !== actualUserId) {
    return c.json(
      {
        error: "当前登录账号已切换，已阻止跨账号操作，请刷新后重试。",
        code: "ACCOUNT_MISMATCH",
      },
      409,
    )
  }
  return null
}

function ledgerUnavailableResponse(c) {
  applyPrivateHeaders(c)
  return c.json(
    {
      error: "独立撤销记录不可用，为保障凭据安全已拒绝本次操作。",
      code: "REVOCATION_LEDGER_UNAVAILABLE",
    },
    503,
  )
}

export function createApp({
  db = null,
  getAuthenticatedUser = null,
  auth = null,
  authConfig = null,
  mailer = null,
  rateLimits = {},
  now = () => Date.now(),
  onAuthLog = null,
  trashRetentionMs = undefined,
  backupStatusPath = null,
  backupDir = null,
  metrics = null,
} = {}) {
  const app = new Hono()
  const resolvedTrashRetentionMs =
    trashRetentionMs ??
    (auth?.config?.trashRetentionSeconds
      ? auth.config.trashRetentionSeconds * 1000
      : authConfig?.trashRetentionSeconds
        ? authConfig.trashRetentionSeconds * 1000
        : undefined)
  const store = db ? createSyncStore(db, { now, trashRetentionMs: resolvedTrashRetentionMs }) : null
  const authService =
    auth ??
    (db && authConfig?.enabled
      ? createAuthService({
          db,
          authConfig,
          mailer,
          rateLimits,
          now,
          onLog: onAuthLog,
        })
      : null)

  const metricsCollector = metrics ?? createMetricsCollector({ now })
  const adminService =
    db && authService
      ? createAdminService({
          db,
          authService,
          metrics: metricsCollector,
          backupStatusPath,
          backupDir,
          now,
        })
      : null

  const expectedOrigin = authService?.config?.appOrigin ?? null
  const expectedOriginUrl = expectedOrigin ? new URL(expectedOrigin) : null
  const expectedHost = expectedOriginUrl ? expectedOriginUrl.host.toLowerCase() : null
  const expectedProtocol = expectedOriginUrl ? expectedOriginUrl.protocol : "http:"
  const secureCookies = Boolean(expectedOrigin && expectedOrigin.startsWith("https://"))
  const trustProxy = authService?.config?.trustProxy ?? authConfig?.trustProxy ?? "none"
  const strictHostCheck = Boolean(authService?.config?.strictHostCheck ?? authConfig?.strictHostCheck ?? false)

  function getClientIp(c) {
    return resolveClientIp(c, { trustProxy })
  }

  function getRateLimitKey(c, suffix = "") {
    const clientIp = getClientIp(c)
    return suffix ? `${clientIp}:${suffix}` : clientIp
  }

  function buildMailErrorResponse(c, error, { isAdminRoute = false } = {}) {
    if (isAdminRoute) applyAdminHeaders(c)
    else applyPrivateHeaders(c)
    if (Number.isInteger(error.retryAfterSeconds) && error.retryAfterSeconds > 0) {
      c.header("Retry-After", String(error.retryAfterSeconds))
    }
    return c.json(
      {
        error: error.publicMessage || "邮件服务暂时不可用，请稍后重试。",
        code: error.code || "MAIL_DELIVERY_FAILED",
      },
      error.httpStatus || 503,
    )
  }

  async function runAuthHandlerWithMailGuard(c, handlerFn) {
    const mailCtx = { error: null }
    try {
      const response = await authService.mailErrorStorage.run(mailCtx, handlerFn)
      if (mailCtx.error instanceof MailDeliveryError) {
        return { mailError: mailCtx.error, response }
      }
      return { mailError: null, response }
    } catch (error) {
      if (error instanceof MailDeliveryError) {
        return { mailError: error, response: null }
      }
      if (mailCtx.error instanceof MailDeliveryError) {
        return { mailError: mailCtx.error, response: null }
      }
      throw error
    }
  }

  function emitSafeServerErrorLog(pathname, error) {
    if (typeof onAuthLog !== "function") return
    try {
      onAuthLog({
        level: "error",
        event: "unhandled_api_error",
        pathname: String(pathname || "").slice(0, 120),
        errorName: String(error?.name || "Error").slice(0, 64),
        summary: sanitizeBackupMessage(error?.message) || "internal_error",
        timestamp: now(),
      })
    } catch {
      // Never allow logging hook to throw.
    }
  }

  function safeRecordActiveUser(userId) {
    if (!adminService || !userId) return
    try {
      adminService.recordActiveUser(userId)
    } catch { /* Non-fatal analytics hook. */ }
  }

  function safeRecordFeatureUsage(featureKey) {
    if (!adminService || !featureKey) return
    try {
      adminService.recordFeatureUsage(featureKey)
    } catch { /* Non-fatal analytics hook. */ }
  }

  // Host header hygiene, cross-site probe protection & in-process HTTP performance metrics.
  app.use("/api/*", async (c, next) => {
    const pathname = new URL(c.req.url).pathname
    const isHealthRoute = pathname === "/api/health"
    const isAdminRoute = pathname === "/api/admin" || pathname.startsWith("/api/admin/")
    const rawHost = c.req.header("Host")

    if (rawHost !== undefined) {
      const normalizedHost = normalizeHostValue(rawHost, isHealthRoute ? "http:" : expectedProtocol)
      if (!normalizedHost) {
        if (isAdminRoute) applyAdminHeaders(c)
        else applyPublicHeaders(c)
        return c.json({ error: "无效的 Host 请求头。", code: "INVALID_HOST" }, 400)
      }
      if (!isHealthRoute && strictHostCheck && expectedHost && normalizedHost !== expectedHost) {
        if (isAdminRoute) applyAdminHeaders(c)
        else applyPrivateHeaders(c)
        return c.json({ error: "拒绝不可信的 Host 请求头。", code: "INVALID_HOST" }, 400)
      }
      if (isHealthRoute && strictHostCheck && expectedHost) {
        const normalizedHealthHost = normalizeHostValue(rawHost, expectedProtocol)
        if (!isLoopbackHostHeader(rawHost) && normalizedHealthHost !== expectedHost) {
          applyPublicHeaders(c)
          return c.json({ error: "拒绝不可信的 Host 请求头。", code: "INVALID_HOST" }, 400)
        }
      }
    } else if (!isHealthRoute && strictHostCheck && expectedHost) {
      if (isAdminRoute) applyAdminHeaders(c)
      else applyPrivateHeaders(c)
      return c.json({ error: "缺少 Host 请求头。", code: "INVALID_HOST" }, 400)
    }

    if (!isHealthRoute && strictHostCheck && expectedHost) {
      const rawFwdHost = c.req.header("X-Forwarded-Host")
      if (rawFwdHost !== undefined) {
        const normalizedFwdHost = normalizeHostValue(rawFwdHost, expectedProtocol)
        if (!normalizedFwdHost || normalizedFwdHost !== expectedHost) {
          if (isAdminRoute) applyAdminHeaders(c)
          else applyPrivateHeaders(c)
          return c.json({ error: "拒绝不可信的代理 Host 请求头。", code: "INVALID_HOST" }, 400)
        }
      }
    }

    // Reject cross-site fetches against private API endpoints while staying compatible with
    // browser same-origin GETs, health checks, and external email verification/reset link clicks.
    const isExternalEmailLinkRoute =
      c.req.method === "GET" &&
      (pathname === "/api/auth/verify-email" || pathname.startsWith("/api/auth/reset-password/"))
    if (!isHealthRoute && !isExternalEmailLinkRoute && expectedOrigin) {
      const secFetchSite = c.req.header("Sec-Fetch-Site")
      if (secFetchSite === "cross-site") {
        if (isAdminRoute) applyAdminHeaders(c)
        else applyPrivateHeaders(c)
        return c.json({ error: "拒绝跨站请求。" }, 403)
      }
    }

    const shouldTrack =
      !isHealthRoute &&
      !isAdminRoute
    const started = shouldTrack ? performance.now() : 0
    await next()
    if (shouldTrack) {
      metricsCollector.record({
        status: c.res?.status ?? 500,
        durationMs: performance.now() - started,
        pathname,
      })
    }
  })

  app.get("/api/health", (c) => {
    applyPublicHeaders(c)
    return c.json({ status: "ok" }, 200)
  })

  async function resolveVerifiedAuthSession(c) {
    if (!authService) {
      return { ok: false, status: 503, error: "认证服务未配置，默认拒绝访问。" }
    }
    const expectedAccountId = c.req.header("X-TT-Expected-Account")?.trim() ?? ""
    const resolved = await authService.resolveSession(c.req.raw.headers, { expectedAccountId })
    if (resolved.headers) {
      appendResponseCookies(c, resolved.headers)
    }
    if (resolved.accountDeleted) {
      return {
        ok: false,
        status: 401,
        code: "ACCOUNT_DELETED",
        error: "该账号已注销并彻底清理，无法继续访问。",
        deletedAccountMatchesExpected: Boolean(resolved.deletedAccountMatchesExpected),
        deletedAccountId: resolved.deletedAccountMatchesExpected ? resolved.deletedAccountId : null,
      }
    }
    if (resolved.accountDisabled) {
      appendClearAdminCookies(c, { secure: secureCookies })
      return {
        ok: false,
        status: 401,
        code: "ACCOUNT_DISABLED",
        error: "该账号已被管理员停用，当前会话已失效。",
      }
    }
    if (!resolved.session || !resolved.user) {
      return { ok: false, status: 401, error: "请先登录后再访问此接口。" }
    }
    return { ok: true, session: resolved.session, user: resolved.user }
  }

  function applyRateLimit(c, ruleName, subjectSuffix = "") {
    if (!authService || !ruleName) return null
    if (ruleName === "signUp") {
      return applySignUpRateLimit(c)
    }
    const result = authService.rateLimiter.consume(ruleName, getRateLimitKey(c, subjectSuffix))
    if (!result.allowed) {
      applyPrivateHeaders(c)
      c.header("Retry-After", String(result.retryAfterSeconds))
      return c.json(
        {
          error: `请求过于频繁，请在 ${formatRetryAfterWait(result.retryAfterSeconds)} 后再试。`,
          code: "RATE_LIMITED",
          retryAfterSeconds: result.retryAfterSeconds,
        },
        429,
      )
    }
    return null
  }

  function applySignUpRateLimit(c) {
    if (!authService) return null
    const ipKey = getRateLimitKey(c)
    const ipCheck = authService.rateLimiter.check("signUp", ipKey)
    const globalCheck = authService.rateLimiter.check("signUpGlobal", "global")
    if (!ipCheck.allowed || !globalCheck.allowed) {
      const retryAfterSeconds = Math.max(
        ipCheck.allowed ? 0 : ipCheck.retryAfterSeconds,
        globalCheck.allowed ? 0 : globalCheck.retryAfterSeconds,
      )
      const waitText = formatRetryAfterWait(retryAfterSeconds)
      applyPrivateHeaders(c)
      c.header("Retry-After", String(retryAfterSeconds))
      if (!ipCheck.allowed) {
        return c.json(
          {
            error: `当前网络注册尝试过于频繁，请在 ${waitText} 后再试。`,
            code: "RATE_LIMITED",
            retryAfterSeconds,
          },
          429,
        )
      }
      return c.json(
        {
          error: `当前站点注册请求较多，已触发全站保护，请在 ${waitText} 后再试。`,
          code: "SIGNUP_GLOBAL_RATE_LIMITED",
          retryAfterSeconds,
        },
        429,
      )
    }
    authService.rateLimiter.consume("signUp", ipKey)
    authService.rateLimiter.consume("signUpGlobal", "global")
    return null
  }

  function applyEmailRateLimit(c, ruleName, rawEmail) {
    if (!authService || !ruleName || typeof rawEmail !== "string") return null
    const normalized = rawEmail.trim().toLowerCase()
    if (!normalized) return null
    const emailHash = sha256Hex(normalized).slice(0, 16)
    const result = authService.rateLimiter.consume(ruleName, `acct:${emailHash}`)
    if (!result.allowed) {
      applyPrivateHeaders(c)
      c.header("Retry-After", String(result.retryAfterSeconds))
      return c.json(
        {
          error: `请求过于频繁，请在 ${formatRetryAfterWait(result.retryAfterSeconds)} 后再试。`,
          code: "RATE_LIMITED",
          retryAfterSeconds: result.retryAfterSeconds,
        },
        429,
      )
    }
    return null
  }

  function checkAccountScopedRateLimit(ruleName, accountKey) {
    if (!authService || !ruleName || typeof accountKey !== "string" || !accountKey) return { ok: true }
    const keyHash = sha256Hex(accountKey).slice(0, 16)
    const result = authService.rateLimiter.consume(ruleName, `acct-scope:${keyHash}`)
    if (!result.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: `请求过于频繁，请在 ${formatRetryAfterWait(result.retryAfterSeconds)} 后再试。`,
        retryAfterSeconds: result.retryAfterSeconds,
      }
    }
    return { ok: true }
  }

  function checkInviteGuessRateLimit(c) {
    if (!authService) return null
    const ipKey = getRateLimitKey(c)
    const checks = [
      authService.rateLimiter.check("inviteInvalidIp", ipKey),
      authService.rateLimiter.check("inviteInvalidIpDaily", ipKey),
      authService.rateLimiter.check("inviteInvalidGlobal", "global"),
    ]
    const blocked = checks.filter((entry) => !entry.allowed)
    if (blocked.length === 0) return null
    const retryAfterSeconds = Math.max(...blocked.map((entry) => entry.retryAfterSeconds))
    applyPrivateHeaders(c)
    c.header("Retry-After", String(retryAfterSeconds))
    return c.json(
      {
        error: `邀请码校验失败次数过多，请在 ${formatRetryAfterWait(retryAfterSeconds)} 后再试。`,
        code: "INVITE_RATE_LIMITED",
        retryAfterSeconds,
      },
      429,
    )
  }

  function recordInviteGuessFailure(c, reason) {
    if (!authService || !reason || reason === "MISSING_INVITE") return
    const ipKey = getRateLimitKey(c)
    if (reason === "INVALID_INVITE" || reason === "INVITE_DISABLED" || reason === "INVITE_EXPIRED") {
      authService.rateLimiter.consume("inviteInvalidIp", ipKey)
      authService.rateLimiter.consume("inviteInvalidIpDaily", ipKey)
      authService.rateLimiter.consume("inviteInvalidGlobal", "global")
      return
    }
    if (reason === "INVITE_EXHAUSTED") {
      authService.rateLimiter.consume("inviteInvalidIpDaily", ipKey)
      authService.rateLimiter.consume("inviteInvalidGlobal", "global")
    }
  }

  // Auth routes
  app.all("/api/auth/*", async (c) => {
    applyPrivateHeaders(c)
    if (!authService) {
      return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)
    }

    const pathname = new URL(c.req.url).pathname
    const method = c.req.method

    if (method !== "GET" && method !== "HEAD") {
      const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: true })
      if (!originCheck.ok) {
        return c.json({ error: originCheck.error }, originCheck.status)
      }
    }

    const rateRule = resolveAuthRateLimitRule(pathname, method)
    const rateLimited = applyRateLimit(c, rateRule)
    if (rateLimited) return rateLimited

    // Public minimal registration policy read (strictly no-store, fail-closed on storage error)
    if (pathname === "/api/auth/registration-policy" && method === "GET") {
      c.header("Cache-Control", "no-store, no-cache, must-revalidate")
      c.header("Pragma", "no-cache")
      c.header("Expires", "0")
      try {
        const mode = authService.getRegistrationMode()
        return c.json({ mode }, 200)
      } catch (error) {
        if (error instanceof AuthStorageError) {
          return c.json(
            {
              error: "暂时无法确认注册状态，已暂停新用户注册，请稍后重试。",
              code: error.code || "AUTH_STORAGE_UNAVAILABLE",
            },
            503,
          )
        }
        throw error
      }
    }

    // Sign-up with username + optional email, invite-code enforcement & auto-login
    if (pathname === "/api/auth/sign-up/username" && method === "POST") {
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)
      if (hasForbiddenAuthField(body.data)) {
        return c.json({ error: "请求包含不允许由客户端设置的字段。" }, 400)
      }

      const registrationMode = authService.getRegistrationMode()
      if (registrationMode === "closed") {
        return c.json({ error: "当前暂停新用户注册。", code: "REGISTRATION_CLOSED" }, 403)
      }

      const { inviteCode, ...forwardPayload } = body.data
      if (typeof forwardPayload.email === "string" && forwardPayload.email.trim()) {
        const targetEmailLimited = applyEmailRateLimit(c, "emailVerification", forwardPayload.email)
        if (targetEmailLimited) return targetEmailLimited
      }
      if (forwardPayload.callbackURL !== undefined) {
        const cbCheck = validateSameOriginRedirect(forwardPayload.callbackURL, expectedOrigin)
        if (!cbCheck.ok) {
          return c.json({ error: cbCheck.error, code: cbCheck.code }, cbCheck.status)
        }
        forwardPayload.callbackURL = cbCheck.value
      }
      if (registrationMode === "invite-only") {
        const inviteLimited = checkInviteGuessRateLimit(c)
        if (inviteLimited) return inviteLimited

        const preCheck = authService.invites.canUseInvite(inviteCode)
        if (!preCheck.ok) {
          recordInviteGuessFailure(c, preCheck.reason)
          return c.json(
            {
              error: "邀请码无效、已过期、已停用或已达到使用次数上限。",
              code: preCheck.reason,
            },
            403,
          )
        }
      }

      const signupCtx = {
        inviteCode: typeof inviteCode === "string" ? inviteCode : "",
        claimedInviteId: null,
        committed: false,
        inviteError: null,
        storageError: null,
      }

      try {
        const { response, mailError } = await runAuthHandlerWithMailGuard(c, () =>
          authService.signupContextStorage.run(signupCtx, () =>
            authService.auth.handler(
              buildForwardedJsonRequest(c.req.raw, forwardPayload, {
                expectedOrigin,
                clientIp: getClientIp(c),
              }),
            ),
          ),
        )
        if (signupCtx.storageError) {
          return c.json(
            {
              error: signupCtx.storageError.message || "注册策略存储暂不可用，已安全拒绝注册。",
              code: "AUTH_STORAGE_UNAVAILABLE",
            },
            503,
          )
        }
        if (signupCtx.inviteError === "REGISTRATION_CLOSED") {
          return c.json(
            {
              error: "当前暂停新用户注册。",
              code: "REGISTRATION_CLOSED",
            },
            403,
          )
        }
        if (signupCtx.inviteError) {
          recordInviteGuessFailure(c, signupCtx.inviteError)
          return c.json(
            {
              error: "邀请码无效、已过期、已停用或已达到使用次数上限。",
              code: signupCtx.inviteError,
            },
            403,
          )
        }
        if (mailError && (!response || response.status >= 500)) {
          return buildMailErrorResponse(c, mailError)
        }
        return wrapBetterAuthResponse(response)
      } finally {
        if (signupCtx.claimedInviteId && !signupCtx.committed) {
          authService.invites.releaseInvite(signupCtx.claimedInviteId)
        }
      }
    }

    // Legacy direct email-only sign-up is closed; all new registrations must use /api/auth/sign-up/username.
    if (pathname === "/api/auth/sign-up/email" && method === "POST") {
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)
      return c.json(
        {
          error: "已关闭仅用邮箱直接注册，请填写必填用户名注册新账号（邮箱为选填，验证通过后生效）。",
          code: "EMAIL_SIGNUP_DISABLED",
        },
        400,
      )
    }

    // Get session with live independent revocation ledger & 7-day deletion boundary enforcement
    if (pathname === "/api/auth/get-session" && method === "GET") {
      const expectedAccountId = c.req.header("X-TT-Expected-Account")?.trim() ?? ""
      const resolved = await authService.resolveSession(c.req.raw.headers, { expectedAccountId })
      if (resolved.headers) {
        appendResponseCookies(c, resolved.headers)
      }
      if (resolved.accountDeleted) {
        appendClearAdminCookies(c, { secure: secureCookies })
        return c.json(
          {
            session: null,
            user: null,
            accountDeleted: true,
            deletedAccountMatchesExpected: Boolean(resolved.deletedAccountMatchesExpected),
            deletedAccountId: resolved.deletedAccountMatchesExpected ? resolved.deletedAccountId : null,
          },
          200,
        )
      }
      if (resolved.accountDisabled) {
        appendClearAdminCookies(c, { secure: secureCookies })
        return c.json({ session: null, user: null, accountDisabled: true }, 200)
      }
      if (!resolved.session || !resolved.user) {
        return c.json(null, 200)
      }
      const deletionStatus = await authService.accountDeletion.getDeletionStatus(resolved.user.id)
      if (deletionStatus.status === "purged") {
        const matched = Boolean(expectedAccountId && expectedAccountId === resolved.user.id)
        appendClearAdminCookies(c, { secure: secureCookies })
        return c.json(
          {
            session: null,
            user: null,
            accountDeleted: true,
            deletedAccountMatchesExpected: matched,
            deletedAccountId: matched ? expectedAccountId : null,
          },
          200,
        )
      }
      return c.json(
        {
          session: resolved.session,
          user: resolved.user,
          accountDeletion: deletionStatus.status === "pending" ? deletionStatus : null,
        },
        200,
      )
    }

    // Sign-in with username OR email + password (alias-proof per-account rate limiting)
    if (pathname === "/api/auth/sign-in/identifier" && method === "POST") {
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)
      if (hasForbiddenAuthField(body.data)) {
        return c.json({ error: "请求包含不允许由客户端设置的字段。" }, 400)
      }

      const signInCtx = {
        retryAfterSeconds: null,
        authenticatedUserId: null,
        checkAccountRateLimit: (accountKey) => {
          const check = checkAccountScopedRateLimit("signIn", accountKey)
          if (!check.ok) {
            signInCtx.retryAfterSeconds = check.retryAfterSeconds
          }
          return check
        },
      }

      const response = await authService.signInContextStorage.run(signInCtx, () =>
        authService.auth.handler(
          buildForwardedJsonRequest(c.req.raw, body.data, {
            expectedOrigin,
            clientIp: getClientIp(c),
          }),
        ),
      )
      if (response.status === 429 && signInCtx.retryAfterSeconds) {
        const wrapped = wrapBetterAuthResponse(response)
        wrapped.headers.set("Retry-After", String(signInCtx.retryAfterSeconds))
        return wrapped
      }
      if (response.ok && signInCtx.authenticatedUserId) {
        safeRecordActiveUser(signInCtx.authenticatedUserId)
      }
      return wrapBetterAuthResponse(response)
    }

    // Sign-in with ledger / deletion check & repeated-failure security alert tracking
    if (pathname === "/api/auth/sign-in/email" && method === "POST") {
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)

      const allowed = await authService.checkAccountAllowedByEmail(body.data.email)
      if (!allowed.ok) {
        return c.json({ error: allowed.error, code: allowed.code }, allowed.status)
      }

      const acctKey = allowed.user?.id
        ? `uid:${allowed.user.id}`
        : `ident:${String(body.data.email ?? "").trim().toLowerCase()}`
      const scopedLimit = checkAccountScopedRateLimit("signIn", acctKey)
      if (!scopedLimit.ok) {
        c.header("Retry-After", String(scopedLimit.retryAfterSeconds))
        return c.json({ error: scopedLimit.error, code: scopedLimit.code }, 429)
      }

      const response = await authService.auth.handler(
        buildForwardedJsonRequest(c.req.raw, body.data, {
          expectedOrigin,
          clientIp: getClientIp(c),
        }),
      )
      if (response.status === 401) {
        await authService.recordFailedLoginAttempt(body.data.email)
      } else if (response.ok) {
        authService.clearFailedLoginAttempts(body.data.email)
        if (allowed.user?.id) {
          safeRecordActiveUser(allowed.user.id)
        }
      }
      return wrapBetterAuthResponse(response)
    }

    // Set fixed username once for legacy email-only accounts
    if (pathname === "/api/auth/set-username" && method === "POST") {
      const authState = await resolveVerifiedAuthSession(c)
      if (!authState.ok) {
        return c.json(
          { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
          authState.status,
        )
      }
      const mismatch = checkExpectedAccountHeader(c, authState.user.id)
      if (mismatch) return mismatch
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)
      if (hasForbiddenAuthField(body.data)) {
        return c.json({ error: "请求包含不允许由客户端设置的字段。" }, 400)
      }

      const result = authService.setUsernameOnce({
        userId: authState.user.id,
        rawUsername: body.data.username,
      })
      if (!result.ok) {
        return c.json({ error: result.error, code: result.code }, result.status)
      }
      return c.json({ status: true, user: result.user }, 200)
    }

    // Bind or update pending email for accounts without a verified email
    if (pathname === "/api/auth/bind-email" && method === "POST") {
      const authState = await resolveVerifiedAuthSession(c)
      if (!authState.ok) {
        return c.json(
          { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
          authState.status,
        )
      }
      const mismatch = checkExpectedAccountHeader(c, authState.user.id)
      if (mismatch) return mismatch
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)
      if (hasForbiddenAuthField(body.data)) {
        return c.json({ error: "请求包含不允许由客户端设置的字段。" }, 400)
      }
      if (body.data.callbackURL !== undefined) {
        const cbCheck = validateSameOriginRedirect(body.data.callbackURL, expectedOrigin)
        if (!cbCheck.ok) {
          return c.json({ error: cbCheck.error, code: cbCheck.code }, cbCheck.status)
        }
      }

      const { currentPassword } = body.data
      if (typeof currentPassword !== "string" || !currentPassword) {
        return c.json({ error: "绑定邮箱前须验证当前登录密码。", code: "CURRENT_PASSWORD_REQUIRED" }, 400)
      }

      const scopedLimit = checkAccountScopedRateLimit("emailVerification", `uid:${authState.user.id}`)
      if (!scopedLimit.ok) {
        c.header("Retry-After", String(scopedLimit.retryAfterSeconds))
        return c.json(
          {
            error: scopedLimit.error,
            code: scopedLimit.code,
            retryAfterSeconds: scopedLimit.retryAfterSeconds,
          },
          429,
        )
      }
      const targetEmailLimited = applyEmailRateLimit(c, "emailVerification", body.data.email)
      if (targetEmailLimited) return targetEmailLimited

      const validPassword = await authService.verifyUserPassword(authState.user.id, currentPassword)
      if (!validPassword) {
        authService.recordSecurityEvent(authState.user.id, "bind_email_password_failed")
        return c.json({ error: "当前密码错误，无法发起绑定邮箱。", code: "INVALID_PASSWORD" }, 401)
      }

      const { response: result, mailError } = await runAuthHandlerWithMailGuard(c, () =>
        authService.bindPendingEmail({
          userId: authState.user.id,
          email: body.data.email,
          callbackURL: body.data.callbackURL,
        }),
      )
      if (result && !result.ok && result.pendingEmailSaved) {
        if (Number.isInteger(result.retryAfterSeconds) && result.retryAfterSeconds > 0) {
          c.header("Retry-After", String(result.retryAfterSeconds))
        }
        return c.json(
          {
            error: `待验证邮箱 ${result.pendingEmail} 已保存，但验证邮件发送失败（${result.error}）。您可以稍后点击「重新发送验证邮件」或更换待验证邮箱。`,
            code: result.code,
            pendingEmailSaved: true,
            pendingEmail: result.pendingEmail,
            ...(Number.isInteger(result.retryAfterSeconds) && result.retryAfterSeconds > 0
              ? { retryAfterSeconds: result.retryAfterSeconds }
              : {}),
          },
          result.status || 503,
        )
      }
      if (mailError) return buildMailErrorResponse(c, mailError)
      if (!result.ok) {
        return c.json({ error: result.error, code: result.code }, result.status)
      }
      return c.json({ status: true, pendingEmail: result.pendingEmail }, 200)
    }

    // Request password reset / resend verification: block tombstoned or expired-deletion accounts silently
    if (
      (pathname === "/api/auth/request-password-reset" ||
        pathname === "/api/auth/send-verification-email") &&
      method === "POST"
    ) {
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)

      const redirectField =
        pathname === "/api/auth/request-password-reset" ? body.data.redirectTo : body.data.callbackURL
      const redirectCheck = validateSameOriginRedirect(redirectField, expectedOrigin)
      if (!redirectCheck.ok) {
        return c.json({ error: redirectCheck.error, code: redirectCheck.code }, redirectCheck.status)
      }

      if (pathname === "/api/auth/send-verification-email") {
        const current = await authService.resolveSession(c.req.raw.headers)
        if (current?.user) {
          const mismatch = checkExpectedAccountHeader(c, current.user.id)
          if (mismatch) return mismatch
        }
        if (current?.user && !current.user.emailVerified && current.user.pendingEmail) {
          const scopedLimit = checkAccountScopedRateLimit("emailVerification", `uid:${current.user.id}`)
          if (!scopedLimit.ok) {
            c.header("Retry-After", String(scopedLimit.retryAfterSeconds))
            return c.json(
              {
                error: scopedLimit.error,
                code: scopedLimit.code,
                retryAfterSeconds: scopedLimit.retryAfterSeconds,
              },
              429,
            )
          }
          const targetEmailLimited = applyEmailRateLimit(c, "emailVerification", current.user.pendingEmail)
          if (targetEmailLimited) return targetEmailLimited
          const { mailError } = await runAuthHandlerWithMailGuard(c, () =>
            authService.sendBindVerificationEmail({
              user: current.user,
              pendingEmail: current.user.pendingEmail,
              callbackURL: redirectCheck.value,
            }),
          )
          if (mailError) return buildMailErrorResponse(c, mailError)
          return c.json({ status: true, pendingEmail: current.user.pendingEmail }, 200)
        }
      }

      const emailLimited = applyEmailRateLimit(
        c,
        pathname === "/api/auth/request-password-reset" ? "passwordResetRequest" : "emailVerification",
        body.data.email,
      )
      if (emailLimited) return emailLimited

      if (pathname === "/api/auth/request-password-reset") {
        const check = await authService.checkUserAllowedByEmailForReset(body.data.email)
        if (check.blocked) {
          return c.json({ status: true }, 200)
        }
      } else {
        const check = await authService.checkAccountAllowedByEmail(body.data.email)
        if (!check.ok) {
          return c.json({ status: true }, 200)
        }
      }

      const { response, mailError } = await runAuthHandlerWithMailGuard(c, () =>
        authService.auth.handler(
          buildForwardedJsonRequest(c.req.raw, body.data, {
            expectedOrigin,
            clientIp: getClientIp(c),
          }),
        ),
      )
      if (mailError) return buildMailErrorResponse(c, mailError)
      return wrapBetterAuthResponse(response)
    }

    // Password reset: record consumed token + old password + session revocations in ledger FIRST
    if (pathname === "/api/auth/reset-password" && method === "POST") {
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)

      const rawToken = typeof body.data.token === "string" ? body.data.token.trim() : (c.req.query("token") ?? "").trim()
      const newPassword = typeof body.data.newPassword === "string" ? body.data.newPassword : ""
      if (!rawToken) {
        return c.json({ error: "缺少密码重置令牌。", code: "INVALID_TOKEN" }, 400)
      }
      if (newPassword.length < 8 || newPassword.length > 128) {
        return c.json({ error: "新密码长度须为 8 至 128 个字符。", code: "INVALID_PASSWORD" }, 400)
      }

      let prepared
      try {
        prepared = await authService.preparePasswordResetRevocation(rawToken)
      } catch (error) {
        if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
        throw error
      }
      if (!prepared.ok) {
        return c.json({ error: prepared.error, code: prepared.code }, prepared.status)
      }

      const response = await authService.auth.handler(
        buildForwardedJsonRequest(
          c.req.raw,
          { ...body.data, token: rawToken, newPassword },
          { expectedOrigin, clientIp: getClientIp(c) },
        ),
      )
      return wrapBetterAuthResponse(response, buildClearAdminCookies({ secure: secureCookies }))
    }

    // Email verification & two-step change-email completion (single-use + ledger + alerts)
    if (pathname === "/api/auth/verify-email" && method === "GET") {
      const rawCallbackUrl = c.req.query("callbackURL")
      if (rawCallbackUrl !== undefined) {
        const cbCheck = validateSameOriginRedirect(rawCallbackUrl, expectedOrigin)
        if (!cbCheck.ok) {
          return c.json({ error: cbCheck.error, code: cbCheck.code }, cbCheck.status)
        }
      }
      const isBrowserNav = Boolean(
        rawCallbackUrl &&
          expectedOrigin &&
          (c.req.header("Accept") ?? "").toLowerCase().includes("text/html"),
      )
      const respondVerifyError = (status, code, errorMessage, { action = "verify-email" } = {}) => {
        if (isBrowserNav) {
          const redirectTarget = new URL("/", expectedOrigin)
          redirectTarget.searchParams.set("authAction", action)
          redirectTarget.searchParams.set("status", "error")
          redirectTarget.searchParams.set("code", code)
          applyPrivateHeaders(c)
          return c.redirect(redirectTarget.toString(), 302)
        }
        return c.json({ error: errorMessage, code }, status)
      }

      const token = c.req.query("token") ?? ""
      if (!token) {
        return respondVerifyError(400, "INVALID_TOKEN", "缺少验证令牌。")
      }
      if (authService.isTokenConsumed(token)) {
        return respondVerifyError(400, "TOKEN_ALREADY_USED", "验证链接已使用或无效。")
      }

      const jwtPayload = await authService.inspectVerificationJwt(token)
      if (jwtPayload?.userId) {
        const expired = await authService.accountDeletion.enforceIfExpired(jwtPayload.userId)
        if (expired.expired || authService.ledger.isAccountDeleted(jwtPayload.userId)) {
          return respondVerifyError(400, "ACCOUNT_DELETED", "该账号已注销，验证链接已失效。")
        }
        if (authService.isAccountDisabled(jwtPayload.userId)) {
          return respondVerifyError(403, "ACCOUNT_DISABLED", "该账号已被管理员停用，验证链接不可用。")
        }
      }
      // Fail closed before mutating Main DB if independent revocation ledger is closed/corrupted.
      try {
        authService.ledger.getHead()
      } catch (error) {
        if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
        throw error
      }

      const isBindVerification = jwtPayload?.requestType === "bind-email-verification"
      const isChangeComplete = jwtPayload?.requestType === "change-email-verification"
      const isChangeConfirm = jwtPayload?.requestType === "change-email-confirmation"
      const currentSession = await authService.resolveSession(c.req.raw.headers)

      async function buildVerifySuccessResponse({ verifiedUserId, baseResponse = null, baseUser = null }) {
        let sessionStatus = "active"
        let extraCookies = []

        if (!currentSession?.user?.id) {
          // Cross-device or logged-out browser: establish a valid regular session for the verified user.
          // Never issue an admin TOTP session; clear any stale admin cookie.
          const established = await authService.establishSessionForVerifiedUser(
            verifiedUserId,
            c.req.raw.headers,
          )
          if (established.headers) {
            extraCookies = [
              ...getSetCookieHeaders(established.headers),
              ...buildClearAdminCookies({ secure: secureCookies }),
            ]
          }
          sessionStatus = "established"
        } else if (currentSession.user.id === verifiedUserId) {
          sessionStatus = "active"
        } else {
          // Different account is currently signed in in this browser:
          // complete verification safely WITHOUT overwriting the active browser session!
          sessionStatus = "different-account"
        }

        if (rawCallbackUrl && expectedOrigin) {
          const target = new URL(rawCallbackUrl, expectedOrigin)
          target.searchParams.set("authAction", "verify-email")
          target.searchParams.set("status", "success")
          target.searchParams.set("session", sessionStatus)
          applyPrivateHeaders(c)
          for (const cookie of extraCookies) {
            c.header("Set-Cookie", cookie, { append: true })
          }
          return c.redirect(target.toString(), 302)
        }

        if (baseResponse) {
          return wrapBetterAuthResponse(baseResponse, extraCookies)
        }
        applyPrivateHeaders(c)
        for (const cookie of extraCookies) {
          c.header("Set-Cookie", cookie, { append: true })
        }
        return c.json({ status: true, sessionStatus, user: baseUser }, 200)
      }

      if (isBindVerification) {
        const expMs =
          typeof jwtPayload?.exp === "number" ? jwtPayload.exp * 1000 : now() + 30 * 60 * 1000
        let completed
        try {
          completed = authService.completeBindEmailVerification({
            userId: String(jwtPayload?.userId ?? ""),
            email: String(jwtPayload?.email ?? ""),
            rawToken: token,
            expiresAt: expMs,
          })
        } catch (error) {
          if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
          throw error
        }
        if (!completed.ok) {
          return respondVerifyError(completed.status, completed.code, completed.error)
        }
        return buildVerifySuccessResponse({
          verifiedUserId: completed.user.id,
          baseUser: completed.user,
        })
      }

      if (!isBindVerification && !isChangeComplete && !isChangeConfirm && jwtPayload?.userId) {
        // Legacy verify-email: if the account's email is already verified, reject stale verification links
        // and NEVER establish a new session!
        if (authService.isUserEmailAlreadyVerified(String(jwtPayload.userId))) {
          return respondVerifyError(400, "TOKEN_ALREADY_USED", "该邮箱已完成验证，此旧验证链接已失效。")
        }
      }

      const { response, mailError } = await runAuthHandlerWithMailGuard(c, () =>
        authService.auth.handler(
          buildForwardedRequest(c.req.raw, { expectedOrigin, clientIp: getClientIp(c) }),
        ),
      )
      if (mailError) {
        if (isBrowserNav) {
          return respondVerifyError(mailError.httpStatus, mailError.code, mailError.publicMessage)
        }
        return buildMailErrorResponse(c, mailError)
      }
      const location = response.headers.get("location") ?? ""
      const hasRedirectError = location.includes("error=")

      if (isChangeComplete && response.status === 409) {
        return respondVerifyError(
          409,
          "EMAIL_CHANGE_CONFLICT",
          "无法完成邮箱换绑，该新邮箱当前暂不可用。原绑定邮箱保持不变，请使用其他邮箱重新发起换绑。",
          { action: "change-email" },
        )
      }

      if (response.status >= 200 && response.status < 400 && !hasRedirectError) {
        const expMs =
          typeof jwtPayload?.exp === "number" ? jwtPayload.exp * 1000 : now() + 30 * 60 * 1000
        let consumed
        try {
          consumed = authService.consumeToken(token, {
            userId: String(jwtPayload?.userId ?? ""),
            purpose: String(jwtPayload?.requestType ?? "verify-email"),
            expiresAt: expMs,
          })
        } catch (error) {
          if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
          throw error
        }
        if (!consumed) {
          return respondVerifyError(400, "TOKEN_ALREADY_USED", "验证链接已使用或无效。", {
            action: isChangeComplete || isChangeConfirm ? "change-email" : "verify-email",
          })
        }

        if (isChangeComplete && jwtPayload?.userId && jwtPayload?.email && jwtPayload?.updateTo) {
          const keepSessionId =
            currentSession?.user?.id === jwtPayload.userId && currentSession?.session?.id
              ? currentSession.session.id
              : ""
          try {
            authService.recordEmailChangeCompletion({
              userId: jwtPayload.userId,
              oldEmail: jwtPayload.email,
              newEmail: jwtPayload.updateTo,
              keepSessionId,
            })
          } catch (error) {
            if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
            throw error
          }
          authService.recordSecurityEvent(jwtPayload.userId, "email_changed")

          await authService.sendSecurityAlertSafe({
            type: "security-alert",
            to: jwtPayload.email,
            subject: "安全提醒：账号绑定邮箱已变更",
            text: "您的账号已完成换绑邮箱，其他设备会话已自动下线。如非本人操作请立即联系管理员处理。",
            meta: { event: "email_changed_old_address" },
          })
          await authService.sendSecurityAlertSafe({
            type: "security-alert",
            to: jwtPayload.updateTo,
            subject: "安全提醒：新邮箱绑定成功",
            text: "该邮箱已成功绑定至您的账号，其他旧设备会话已自动下线。",
            meta: { event: "email_changed_new_address" },
          })
        } else if (!isChangeConfirm && jwtPayload?.userId) {
          // Legacy email verification: establish session safely in the opening browser
          return buildVerifySuccessResponse({
            verifiedUserId: String(jwtPayload.userId),
            baseResponse: response,
          })
        }
      } else if (isBrowserNav && (hasRedirectError || response.status >= 400)) {
        return respondVerifyError(400, "INVALID_TOKEN", "验证链接无效或已过期。", {
          action: isChangeComplete || isChangeConfirm ? "change-email" : "verify-email",
        })
      }

      return wrapBetterAuthResponse(
        response,
        isChangeComplete ? buildClearAdminCookies({ secure: secureCookies }) : [],
      )
    }

    // Change email with mandatory current-password verification
    if (pathname === "/api/auth/change-email" && method === "POST") {
      const authState = await resolveVerifiedAuthSession(c)
      if (!authState.ok) {
        return c.json(
          { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
          authState.status,
        )
      }
      const mismatch = checkExpectedAccountHeader(c, authState.user.id)
      if (mismatch) return mismatch

      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)

      if (!authState.user.email || !authState.user.emailVerified) {
        return c.json(
          { error: "当前账号尚未绑定已验证邮箱，请先在设置中绑定并验证邮箱。", code: "EMAIL_NOT_BOUND" },
          400,
        )
      }

      const { currentPassword, newEmail, callbackURL } = body.data
      const targetEmailLimited = applyEmailRateLimit(c, "emailVerification", newEmail)
      if (targetEmailLimited) return targetEmailLimited
      const oldEmailLimited = applyEmailRateLimit(c, "emailVerification", authState.user.email)
      if (oldEmailLimited) return oldEmailLimited
      if (callbackURL !== undefined) {
        const cbCheck = validateSameOriginRedirect(callbackURL, expectedOrigin)
        if (!cbCheck.ok) {
          return c.json({ error: cbCheck.error, code: cbCheck.code }, cbCheck.status)
        }
      }
      if (typeof currentPassword !== "string" || !currentPassword) {
        return c.json({ error: "换绑邮箱前须验证当前密码。", code: "CURRENT_PASSWORD_REQUIRED" }, 400)
      }

      const validPassword = await authService.verifyUserPassword(authState.user.id, currentPassword)
      if (!validPassword) {
        authService.recordSecurityEvent(authState.user.id, "change_email_password_failed")
        return c.json({ error: "当前密码错误，无法发起换绑邮箱。", code: "INVALID_PASSWORD" }, 401)
      }

      authService.recordSecurityEvent(authState.user.id, "change_email_requested")
      const forwardPayload = {
        newEmail,
        ...(callbackURL !== undefined ? { callbackURL } : {}),
      }
      const { response, mailError } = await runAuthHandlerWithMailGuard(c, () =>
        authService.auth.handler(
          buildForwardedJsonRequest(c.req.raw, forwardPayload, {
            expectedOrigin,
            clientIp: getClientIp(c),
          }),
        ),
      )
      if (mailError) return buildMailErrorResponse(c, mailError)
      return wrapBetterAuthResponse(response)
    }

    // Change password with ledger-first old-password revocation & security alert
    if (pathname === "/api/auth/change-password" && method === "POST") {
      const authState = await resolveVerifiedAuthSession(c)
      if (!authState.ok) {
        return c.json(
          { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
          authState.status,
        )
      }
      const mismatch = checkExpectedAccountHeader(c, authState.user.id)
      if (mismatch) return mismatch

      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)

      const { currentPassword, newPassword, revokeOtherSessions } = body.data
      if (typeof currentPassword !== "string" || !currentPassword) {
        return c.json({ error: "修改密码前须验证当前密码。", code: "CURRENT_PASSWORD_REQUIRED" }, 400)
      }
      if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 128) {
        return c.json({ error: "新密码长度须为 8 至 128 个字符。", code: "INVALID_PASSWORD" }, 400)
      }
      const validPassword = await authService.verifyUserPassword(authState.user.id, currentPassword)
      if (!validPassword) {
        authService.recordSecurityEvent(authState.user.id, "change_password_failed")
        return c.json({ error: "当前密码错误。", code: "INVALID_PASSWORD" }, 401)
      }

      try {
        authService.recordPasswordChangeInLedger({
          userId: authState.user.id,
          revokeOtherSessions: Boolean(revokeOtherSessions),
          currentSessionId: authState.session.id,
        })
      } catch (error) {
        if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
        throw error
      }

      const response = await authService.auth.handler(
        buildForwardedJsonRequest(c.req.raw, body.data, {
          expectedOrigin,
          clientIp: getClientIp(c),
        }),
      )
      if (response.ok) {
        authService.adminAuth.revokeAdminSessionsForUser(authState.user.id, { recordInLedger: false })
        authService.recordSecurityEvent(authState.user.id, "password_changed")
        if (authState.user.email && authState.user.emailVerified) {
          await authService.sendSecurityAlertSafe({
            type: "security-alert",
            to: authState.user.email,
            subject: "安全提醒：登录密码已修改",
            text: "您的账号密码刚刚被修改。如非本人操作请立即重置密码并撤销全部会话。",
            meta: { event: "password_changed" },
          })
        }
      }
      return wrapBetterAuthResponse(
        response,
        response.ok ? buildClearAdminCookies({ secure: secureCookies }) : [],
      )
    }

    // Update profile (strictly reject privilege-escalation fields)
    if (pathname === "/api/auth/update-user" && method === "POST") {
      const authState = await resolveVerifiedAuthSession(c)
      if (!authState.ok) {
        return c.json(
          { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
          authState.status,
        )
      }
      const mismatch = checkExpectedAccountHeader(c, authState.user.id)
      if (mismatch) return mismatch

      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)
      if (hasForbiddenAuthField(body.data)) {
        return c.json({ error: "不允许修改受保护的权限或验证字段。", code: "FORBIDDEN_FIELD" }, 403)
      }

      const response = await authService.auth.handler(
        buildForwardedJsonRequest(c.req.raw, body.data, {
          expectedOrigin,
          clientIp: getClientIp(c),
        }),
      )
      return wrapBetterAuthResponse(response)
    }

    // Multi-device session listing (never leaks raw cookie tokens)
    if (pathname === "/api/auth/sessions" && method === "GET") {
      const authState = await resolveVerifiedAuthSession(c)
      if (!authState.ok) {
        return c.json(
          { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
          authState.status,
        )
      }
      const sessions = authService.listUserSessions(authState.user.id, authState.session.id)
      return c.json({ sessions }, 200)
    }

    // Single-device revocation (by sessionId or opaque token digest)
    if (pathname === "/api/auth/revoke-session" && method === "POST") {
      const authState = await resolveVerifiedAuthSession(c)
      if (!authState.ok) {
        return c.json(
          { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
          authState.status,
        )
      }
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)

      let result
      try {
        result = authService.revokeSingleSession(authState.user.id, {
          token: body.data.token,
          sessionId: body.data.sessionId,
        })
      } catch (error) {
        if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
        throw error
      }
      if (result.revoked && result.revokedSessionId === authState.session.id) {
        appendClearAdminCookies(c, { secure: secureCookies })
      }
      return c.json({ status: result.revoked }, 200)
    }

    // Revoke all other devices (compare by session.id so hashed DB tokens work cleanly)
    if (pathname === "/api/auth/revoke-other-sessions" && method === "POST") {
      const authState = await resolveVerifiedAuthSession(c)
      if (!authState.ok) {
        return c.json(
          { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
          authState.status,
        )
      }
      let revokedCount
      try {
        revokedCount = authService.revokeOtherSessions(authState.user.id, authState.session.id)
      } catch (error) {
        if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
        throw error
      }
      return c.json({ status: true, revokedCount }, 200)
    }

    // Revoke all devices
    if (pathname === "/api/auth/revoke-sessions" && method === "POST") {
      const authState = await resolveVerifiedAuthSession(c)
      if (!authState.ok) {
        return c.json(
          { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
          authState.status,
        )
      }
      let revokedCount
      try {
        revokedCount = authService.revokeAllSessions(authState.user.id)
      } catch (error) {
        if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
        throw error
      }
      appendClearAdminCookies(c, { secure: secureCookies })
      return c.json({ status: true, revokedCount }, 200)
    }

    // Sign out current device and revoke bound short admin session.
    // When X-TT-Expected-Account is supplied (e.g. deferred offline logout or cross-tab logout),
    // refuse with 409 ACCOUNT_MISMATCH if a different account is currently signed in!
    if (pathname === "/api/auth/sign-out" && method === "POST") {
      const current = await authService.resolveSession(c.req.raw.headers)
      const expectedAccount = c.req.header("X-TT-Expected-Account")?.trim()
      if (expectedAccount && current?.user?.id && current.user.id !== expectedAccount) {
        return c.json(
          {
            error: "当前登录账号已切换，已阻止注销新账号会话。",
            code: "ACCOUNT_MISMATCH",
          },
          409,
        )
      }
      if (current?.session?.id && current?.user?.id) {
        try {
          authService.recordSignOutInLedger(current.user.id, current.session.id)
        } catch (error) {
          if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
          throw error
        }
      }
      const response = await authService.auth.handler(
        buildForwardedRequest(c.req.raw, { expectedOrigin, clientIp: getClientIp(c) }),
      )
      return wrapBetterAuthResponse(response, buildClearAdminCookies({ secure: secureCookies }))
    }

    // Legacy Better Auth reset-password GET link compatibility -> redirect cleanly to standalone web reset modal.
    if (pathname.startsWith("/api/auth/reset-password/") && method === "GET") {
      const rawCallback = c.req.query("callbackURL")
      if (rawCallback !== undefined) {
        const cbCheck = validateSameOriginRedirect(rawCallback, expectedOrigin)
        if (!cbCheck.ok) {
          applyPrivateHeaders(c)
          return c.json({ error: cbCheck.error, code: cbCheck.code }, cbCheck.status)
        }
      }
      let rawResetToken = ""
      try {
        rawResetToken = decodeURIComponent(pathname.slice("/api/auth/reset-password/".length)).trim()
      } catch {
        applyPrivateHeaders(c)
        return c.json({ error: "密码重置链接无效或编码格式错误，请重新申请重置密码。", code: "INVALID_TOKEN" }, 400)
      }
      if (
        !rawResetToken ||
        rawResetToken.includes("/") ||
        rawResetToken.length > 512 ||
        /[\u0000-\u001f\u007f]/.test(rawResetToken)
      ) {
        applyPrivateHeaders(c)
        return c.json({ error: "密码重置链接无效，请重新申请重置密码。", code: "INVALID_TOKEN" }, 400)
      }
      if (!rawCallback && expectedOrigin) {
        const redirectTarget = new URL("/", expectedOrigin)
        redirectTarget.hash = `resetToken=${encodeURIComponent(rawResetToken)}`
        applyPrivateHeaders(c)
        return c.redirect(redirectTarget.toString(), 302)
      }
      const response = await authService.auth.handler(
        buildForwardedRequest(c.req.raw, { expectedOrigin, clientIp: getClientIp(c) }),
      )
      return wrapBetterAuthResponse(response)
    }

    if (isAllowedBetterAuthPassthrough(pathname, method)) {
      const response = await authService.auth.handler(
        buildForwardedRequest(c.req.raw, { expectedOrigin, clientIp: getClientIp(c) }),
      )
      return wrapBetterAuthResponse(response)
    }

    applyPublicHeaders(c)
    return c.json({ error: "Not Found" }, 404)
  })

  // Batch 3 & Batch 7 Admin MFA, short-session gate & private admin API routes
  async function requireConfiguredAdminUser(c) {
    const authState = await resolveVerifiedAuthSession(c)
    if (!authState.ok) {
      return {
        ok: false,
        response: c.json(
          { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
          authState.status,
        ),
      }
    }
    if (!authService.adminAuth.isConfiguredAdmin(authState.user.id)) {
      return {
        ok: false,
        response: c.json({ error: "当前账号无管理员权限。", code: "ADMIN_FORBIDDEN" }, 403),
      }
    }
    const expectedAccount = c.req.header("X-TT-Expected-Account")?.trim()
    if (expectedAccount && expectedAccount !== authState.user.id) {
      return {
        ok: false,
        response: c.json(
          {
            error: "当前登录账号已切换，已阻止跨账号管理操作，请刷新后重试。",
            code: "ACCOUNT_MISMATCH",
          },
          409,
        ),
      }
    }
    return { ok: true, session: authState.session, user: authState.user }
  }

  async function requireVerifiedAdminSession(c) {
    applyAdminHeaders(c)
    if (!authService || !adminService) {
      return { ok: false, response: c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503) }
    }
    const isMutating = c.req.method !== "GET" && c.req.method !== "HEAD"
    const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: isMutating })
    if (!originCheck.ok) {
      return { ok: false, response: c.json({ error: originCheck.error }, originCheck.status) }
    }
    const adminUser = await requireConfiguredAdminUser(c)
    if (!adminUser.ok) return adminUser

    const adminToken = readAdminCookieValue(c.req.header("Cookie") ?? "", { secure: secureCookies })
    const verified = authService.adminAuth.verifyAdminSession({
      userId: adminUser.user.id,
      authSessionId: adminUser.session.id,
      adminToken,
    })
    if (!verified.ok) {
      return {
        ok: false,
        response: c.json(
          {
            error: verified.error,
            code: verified.code,
            mfaEnabled: authService.adminAuth.getMfaStatus(adminUser.user.id).enabled,
          },
          verified.status,
        ),
      }
    }
    return {
      ok: true,
      user: adminUser.user,
      session: adminUser.session,
      adminSession: verified.session,
    }
  }

  app.post("/api/admin/mfa/setup", async (c) => {
    applyAdminHeaders(c)
    if (!authService) return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)

    const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: true })
    if (!originCheck.ok) return c.json({ error: originCheck.error }, originCheck.status)

    const rateLimited = applyRateLimit(c, "adminMfa")
    if (rateLimited) return rateLimited

    const adminUser = await requireConfiguredAdminUser(c)
    if (!adminUser.ok) return adminUser.response

    const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
      expectedOrigin,
      requireOriginOnCookie: true,
      rejectOwnerFields: true,
    })
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const { currentPassword } = body.data
    if (typeof currentPassword !== "string" || !currentPassword) {
      return c.json({ error: "初始化管理员 TOTP 须验证当前密码。" }, 400)
    }
    const validPassword = await authService.verifyUserPassword(adminUser.user.id, currentPassword)
    if (!validPassword) {
      return c.json({ error: "当前密码错误。", code: "INVALID_PASSWORD" }, 401)
    }

    const result = authService.adminAuth.setupTotp({
      userId: adminUser.user.id,
      email: adminUser.user.email && adminUser.user.emailVerified
        ? adminUser.user.email
        : (adminUser.user.username || adminUser.user.id),
    })
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, result.status)
    }
    return c.json(
      {
        otpauthUri: result.otpauthUri,
        recoveryCodes: result.recoveryCodes,
      },
      200,
    )
  })

  app.post("/api/admin/mfa/confirm", async (c) => {
    applyAdminHeaders(c)
    if (!authService) return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)

    const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: true })
    if (!originCheck.ok) return c.json({ error: originCheck.error }, originCheck.status)

    const rateLimited = applyRateLimit(c, "adminMfa")
    if (rateLimited) return rateLimited

    const adminUser = await requireConfiguredAdminUser(c)
    if (!adminUser.ok) return adminUser.response

    const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
      expectedOrigin,
      requireOriginOnCookie: true,
      rejectOwnerFields: true,
    })
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const result = authService.adminAuth.confirmTotp({
      userId: adminUser.user.id,
      email: adminUser.user.email && adminUser.user.emailVerified
        ? adminUser.user.email
        : (adminUser.user.username || adminUser.user.id),
      authSessionId: adminUser.session.id,
      totpCode: body.data.totpCode,
    })
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, result.status)
    }

    c.header(
      "Set-Cookie",
      buildAdminCookie(result.adminSession.token, {
        maxAgeSeconds: authService.adminAuth.adminSessionTtlSeconds,
        secure: secureCookies,
      }),
      { append: true },
    )
    return c.json(
      {
        enabled: true,
        expiresAt: result.adminSession.expiresAt,
      },
      200,
    )
  })

  app.post("/api/admin/session/verify", async (c) => {
    applyAdminHeaders(c)
    if (!authService) return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)

    const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: true })
    if (!originCheck.ok) return c.json({ error: originCheck.error }, originCheck.status)

    const rateLimited = applyRateLimit(c, "adminMfa")
    if (rateLimited) return rateLimited

    const adminUser = await requireConfiguredAdminUser(c)
    if (!adminUser.ok) return adminUser.response

    const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
      expectedOrigin,
      requireOriginOnCookie: true,
      rejectOwnerFields: true,
    })
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const result = await authService.adminAuth.verifyAdminElevation({
      userId: adminUser.user.id,
      email: adminUser.user.email && adminUser.user.emailVerified
        ? adminUser.user.email
        : (adminUser.user.username || adminUser.user.id),
      authSessionId: adminUser.session.id,
      totpCode: body.data.totpCode,
      recoveryCode: body.data.recoveryCode,
    })
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, result.status)
    }

    c.header(
      "Set-Cookie",
      buildAdminCookie(result.adminSession.token, {
        maxAgeSeconds: authService.adminAuth.adminSessionTtlSeconds,
        secure: secureCookies,
      }),
      { append: true },
    )
    return c.json(
      {
        authenticated: true,
        expiresAt: result.adminSession.expiresAt,
        usedRecoveryCode: result.usedRecoveryCode,
      },
      200,
    )
  })

  app.get("/api/admin/session", async (c) => {
    applyAdminHeaders(c)
    if (!authService) return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)

    const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: false })
    if (!originCheck.ok) return c.json({ error: originCheck.error }, originCheck.status)

    const adminUser = await requireConfiguredAdminUser(c)
    if (!adminUser.ok) return adminUser.response

    const adminToken = readAdminCookieValue(c.req.header("Cookie") ?? "", { secure: secureCookies })
    const verified = authService.adminAuth.verifyAdminSession({
      userId: adminUser.user.id,
      authSessionId: adminUser.session.id,
      adminToken,
    })
    if (!verified.ok) {
      return c.json(
        {
          error: verified.error,
          code: verified.code,
          mfaEnabled: authService.adminAuth.getMfaStatus(adminUser.user.id).enabled,
        },
        verified.status,
      )
    }

    return c.json(
      {
        authenticated: true,
        admin: true,
        userId: adminUser.user.id,
        expiresAt: verified.session.expiresAt,
      },
      200,
    )
  })

  app.post("/api/admin/session/logout", async (c) => {
    applyAdminHeaders(c)
    if (!authService) return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)

    const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: true })
    if (!originCheck.ok) return c.json({ error: originCheck.error }, originCheck.status)

    const adminUser = await requireConfiguredAdminUser(c)
    if (!adminUser.ok) return adminUser.response

    const adminToken = readAdminCookieValue(c.req.header("Cookie") ?? "", { secure: secureCookies })
    try {
      authService.adminAuth.revokeAdminSessionByToken(adminToken, { userId: adminUser.user.id })
    } catch (error) {
      if (error instanceof RevocationLedgerError) return ledgerUnavailableResponse(c)
      throw error
    }
    appendClearAdminCookies(c, { secure: secureCookies })
    return c.json({ status: true }, 200)
  })

  // Batch 7 Private Admin Panel APIs (strictly gated: configured admin + active parent session + valid TOTP short session)
  app.get("/api/admin/overview", async (c) => {
    const gate = await requireVerifiedAdminSession(c)
    if (!gate.ok) return gate.response
    return c.json(adminService.getOverview(), 200)
  })

  app.get("/api/admin/users", async (c) => {
    const gate = await requireVerifiedAdminSession(c)
    if (!gate.ok) return gate.response
    const q = c.req.query("q") ?? ""
    const status = c.req.query("status") ?? "all"
    const emailStatus = c.req.query("emailStatus") ?? "all"
    const rawLimit = Number(c.req.query("limit") ?? "50")
    const rawOffset = Number(c.req.query("offset") ?? "0")
    const result = adminService.listUsers({
      q,
      status,
      emailStatus,
      limit: Number.isSafeInteger(rawLimit) ? rawLimit : 50,
      offset: Number.isSafeInteger(rawOffset) ? rawOffset : 0,
    })
    return c.json(result, 200)
  })

  app.post("/api/admin/users/:userId/disable", async (c) => {
    const gate = await requireVerifiedAdminSession(c)
    if (!gate.ok) return gate.response
    const rateLimited = applyRateLimit(c, "adminAction", gate.user.id)
    if (rateLimited) return rateLimited

    let reason = ""
    const contentType = c.req.header("Content-Type") ?? ""
    if (contentType.toLowerCase().startsWith("application/json")) {
      const body = await readJsonObject(c, 4_096, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)
      if (body.data.reason !== undefined && typeof body.data.reason !== "string") {
        return c.json({ error: "停用原因必须是字符串。" }, 400)
      }
      reason = body.data.reason ?? ""
    }

    const result = await adminService.disableUser({
      targetUserId: c.req.param("userId"),
      adminUserId: gate.user.id,
      reason,
    })
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, result.status)
    }
    return c.json(
      {
        user: result.user,
        revokedSessions: result.revokedSessions,
        revokedAdminSessions: result.revokedAdminSessions,
        notification: result.notification,
      },
      result.status,
    )
  })

  app.post("/api/admin/users/:userId/enable", async (c) => {
    const gate = await requireVerifiedAdminSession(c)
    if (!gate.ok) return gate.response
    const rateLimited = applyRateLimit(c, "adminAction", gate.user.id)
    if (rateLimited) return rateLimited

    const result = await adminService.enableUser({
      targetUserId: c.req.param("userId"),
      adminUserId: gate.user.id,
    })
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, result.status)
    }
    return c.json({ user: result.user, notification: result.notification }, result.status)
  })

  app.get("/api/admin/invites", async (c) => {
    const gate = await requireVerifiedAdminSession(c)
    if (!gate.ok) return gate.response
    const status = c.req.query("status") ?? "all"
    const rawLimit = Number(c.req.query("limit") ?? "50")
    const rawOffset = Number(c.req.query("offset") ?? "0")
    const result = adminService.listInvites({
      status,
      limit: Number.isSafeInteger(rawLimit) ? rawLimit : 50,
      offset: Number.isSafeInteger(rawOffset) ? rawOffset : 0,
    })
    return c.json(result, 200)
  })

  app.post("/api/admin/invites", async (c) => {
    const gate = await requireVerifiedAdminSession(c)
    if (!gate.ok) return gate.response
    const rateLimited = applyRateLimit(c, "adminAction", gate.user.id)
    if (rateLimited) return rateLimited

    const body = await readJsonObject(c, 8_192, {
      expectedOrigin,
      requireOriginOnCookie: true,
      rejectOwnerFields: true,
    })
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const result = adminService.createInvite({
      adminUserId: gate.user.id,
      label: body.data.label,
      maxUses: body.data.maxUses ?? 1,
      expiresInHours: body.data.expiresInHours ?? 168,
      expiresAt: body.data.expiresAt,
      code: body.data.code,
    })
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, result.status)
    }
    return c.json({ invite: result.invite }, result.status)
  })

  app.post("/api/admin/invites/:inviteId/disable", async (c) => {
    const gate = await requireVerifiedAdminSession(c)
    if (!gate.ok) return gate.response
    const rateLimited = applyRateLimit(c, "adminAction", gate.user.id)
    if (rateLimited) return rateLimited

    const result = adminService.disableInvite({
      inviteId: c.req.param("inviteId"),
      adminUserId: gate.user.id,
    })
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, result.status)
    }
    return c.json({ invite: result.invite }, result.status)
  })

  app.get("/api/admin/settings", async (c) => {
    const gate = await requireVerifiedAdminSession(c)
    if (!gate.ok) return gate.response
    return c.json({ registration: adminService.getRegistrationSetting() }, 200)
  })

  app.put("/api/admin/settings/registration", async (c) => {
    const gate = await requireVerifiedAdminSession(c)
    if (!gate.ok) return gate.response
    const rateLimited = applyRateLimit(c, "adminAction", gate.user.id)
    if (rateLimited) return rateLimited

    const body = await readJsonObject(c, 4_096, {
      expectedOrigin,
      requireOriginOnCookie: true,
      rejectOwnerFields: true,
    })
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const result = adminService.setRegistrationMode({
      mode: body.data.mode,
      adminUserId: gate.user.id,
    })
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, result.status)
    }
    return c.json({ registration: result.registration }, result.status)
  })

  // Business routes authentication middleware
  async function requireAuthenticatedUser(c, next) {
    applyPrivateHeaders(c)

    if (typeof getAuthenticatedUser === "function") {
      const identity = await getAuthenticatedUser(c)
      if (
        !identity ||
        typeof identity !== "object" ||
        typeof identity.userId !== "string" ||
        !identity.userId.trim()
      ) {
        return c.json({ error: "请先登录后再访问此接口。" }, 401)
      }
      if (!store) {
        return c.json({ error: "Internal Server Error" }, 500)
      }
      const resolvedOwner = identity.userId.trim()
      const expectedAccount = c.req.header("X-TT-Expected-Account")?.trim()
      if (expectedAccount && expectedAccount !== resolvedOwner) {
        return c.json(
          {
            error: "当前登录账号已切换，已阻止跨账号访问，请刷新后重试。",
            code: "ACCOUNT_MISMATCH",
          },
          409,
        )
      }
      c.set("owner", resolvedOwner)
      await next()
      return
    }

    if (!authService) {
      return c.json({ error: "认证服务尚未启用，当前禁止访问业务接口。" }, 401)
    }

    const authState = await resolveVerifiedAuthSession(c)
    if (!authState.ok) {
      return c.json(
        {
          error: authState.error,
          ...(authState.code ? { code: authState.code } : {}),
          ...(authState.code === "ACCOUNT_DELETED"
            ? {
                deletedAccountMatchesExpected: Boolean(authState.deletedAccountMatchesExpected),
                deletedAccountId: authState.deletedAccountMatchesExpected ? authState.deletedAccountId : null,
              }
            : {}),
        },
        authState.status,
      )
    }
    if (!store) {
      return c.json({ error: "Internal Server Error" }, 500)
    }

    const expectedAccount = c.req.header("X-TT-Expected-Account")?.trim()
    if (expectedAccount && expectedAccount !== authState.user.id) {
      return c.json(
        {
          error: "当前登录账号已切换，已阻止跨账号访问，请刷新后重试。",
          code: "ACCOUNT_MISMATCH",
        },
        409,
      )
    }

    c.set("owner", authState.user.id)
    c.set("authUser", authState.user)
    c.set("authSession", authState.session)
    safeRecordActiveUser(authState.user.id)
    await next()
  }

  app.use("/api/routines", requireAuthenticatedUser)
  app.use("/api/routines/import", requireAuthenticatedUser)
  app.use("/api/routines/trash", requireAuthenticatedUser)
  app.use("/api/routines/trash/restore", requireAuthenticatedUser)
  app.use("/api/routines/trash/empty", requireAuthenticatedUser)
  app.use("/api/preferences", requireAuthenticatedUser)
  app.use("/api/account/export", requireAuthenticatedUser)
  app.use("/api/account/deletion", requireAuthenticatedUser)
  app.use("/api/account/deletion/request", requireAuthenticatedUser)
  app.use("/api/account/deletion/cancel", requireAuthenticatedUser)

  const businessBodyOptions = {
    expectedOrigin,
    requireOriginOnCookie: Boolean(authService),
    rejectOwnerFields: true,
  }

  app.get("/api/routines", (c) => {
    const owner = c.get("owner")
    const items = store.listRoutines(owner)
    return c.json({ items }, 200)
  })

  app.post("/api/routines", async (c) => {
    const body = await readJsonObject(c, DEFAULT_MAX_BODY_BYTES, businessBodyOptions)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validateRoutinePayload(body.data, { requireId: true, requireRevision: false })
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const owner = c.get("owner")
    const result = store.createRoutine(owner, validation.value)
    if (result.error) {
      return c.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, result.status)
    }
    safeRecordFeatureUsage("routine_create")
    return c.json({ item: result.item }, result.status)
  })

  app.put("/api/routines", async (c) => {
    const body = await readJsonObject(c, DEFAULT_MAX_BODY_BYTES, businessBodyOptions)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validateRoutinePayload(body.data, { requireId: true, requireRevision: true })
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const owner = c.get("owner")
    const result = store.updateRoutine(owner, validation.value, validation.provided)
    if (result.error) return c.json({ error: result.error }, result.status)
    safeRecordFeatureUsage("routine_update")
    return c.json({ item: result.item }, result.status)
  })

  app.patch("/api/routines", async (c) => {
    const body = await readJsonObject(c, PATCH_MAX_BODY_BYTES, businessBodyOptions)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const owner = c.get("owner")
    const data = body.data

    if (data.action === "categories") {
      const validation = validateCategoriesPayload(data)
      if (!validation.ok) return c.json({ error: validation.error }, 400)
      const result = store.setRoutineCategories(owner, validation.value)
      if (result.error) return c.json({ error: result.error }, result.status)
      safeRecordFeatureUsage("routine_batch_category")
      return c.json({ count: result.count }, result.status)
    }

    if (data.roundId !== undefined && data.index !== undefined) {
      const validation = validateRoundLastReplyUpdatePayload(data)
      if (!validation.ok) return c.json({ error: validation.error }, 400)
      const result = store.updateRoundLastReply(owner, validation.value)
      if (result.error) return c.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, result.status)
      safeRecordFeatureUsage("review_update")
      return c.json({ reviews: result.reviews }, result.status)
    }

    if (data.roundId !== undefined) {
      const validation = validateRoundSummaryUpdatePayload(data)
      if (!validation.ok) return c.json({ error: validation.error }, 400)
      const result = store.updateRoundSummary(owner, validation.value)
      if (result.error) return c.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, result.status)
      safeRecordFeatureUsage("review_update")
      return c.json({ reviews: result.reviews }, result.status)
    }

    if (!isValidUuid(data.id)) {
      return c.json({ error: "请检查本局复盘内容。" }, 400)
    }
    const validation = validateRoundReviewPayload(data.round)
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const result = store.appendRoundReview(owner, data.id, validation.value)
    if (result.error) return c.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, result.status)
    safeRecordFeatureUsage("review_append")
    return c.json({ reviews: result.reviews }, result.status)
  })

  app.delete("/api/routines", async (c) => {
    const body = await readJsonObject(c, 16_000, businessBodyOptions)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validateDeleteRoutinePayload(body.data)
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const owner = c.get("owner")
    const result = store.deleteRoutine(owner, validation.value)
    if (result.error) return c.json({ error: result.error }, result.status)
    safeRecordFeatureUsage("routine_trash")
    return c.json({ id: result.id }, result.status)
  })

  app.post("/api/routines/import", async (c) => {
    const body = await readJsonObject(c, IMPORT_MAX_BODY_BYTES, businessBodyOptions)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validateImportRequestPayload(body.data)
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const owner = c.get("owner")
    const verifyLive = c.req.query("verifyLive") === "1"
    const result = store.importRoutineLibrary(owner, validation.value, { verifyLive })
    if (result.error) return c.json({ error: result.error }, result.status)
    if (!result.alreadyImported) {
      safeRecordFeatureUsage("routine_import")
    }
    if (verifyLive) {
      return c.json(
        {
          count: result.count,
          alreadyImported: result.alreadyImported,
          intact: result.intact,
          liveVerifiedCount: result.liveVerifiedCount,
          missingCount: result.missingCount,
          modifiedCount: result.modifiedCount,
        },
        result.status,
      )
    }
    return c.json({ count: result.count }, result.status)
  })

  app.get("/api/preferences", (c) => {
    const owner = c.get("owner")
    return c.json(store.getPreferences(owner), 200)
  })

  app.put("/api/preferences", async (c) => {
    const body = await readJsonObject(c, 16_000, businessBodyOptions)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validatePreferencesPayload(body.data, { requireRevision: true })
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const owner = c.get("owner")
    const result = store.updatePreferences(owner, validation.value)
    if (result.error) {
      return c.json(
        {
          error: result.error,
          ...(result.current ? { current: result.current } : {}),
        },
        result.status,
      )
    }
    safeRecordFeatureUsage("preferences_update")
    return c.json(result.value, result.status)
  })

  // Batch 6: 30-day routine trash routes
  app.get("/api/routines/trash", (c) => {
    const owner = c.get("owner")
    const items = store.listTrashedRoutines(owner)
    return c.json({ items, retentionMs: store.trashRetentionMs }, 200)
  })

  app.post("/api/routines/trash/restore", async (c) => {
    const body = await readJsonObject(c, 16_000, businessBodyOptions)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validateRestoreRoutinePayload(body.data)
    if (!validation.ok) return c.json({ error: validation.error, code: validation.code }, 400)

    const owner = c.get("owner")
    const result = store.restoreTrashedRoutine(owner, validation.value)
    if (result.error) {
      return c.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, result.status)
    }
    safeRecordFeatureUsage("routine_restore")
    return c.json({ item: result.item }, result.status)
  })

  app.delete("/api/routines/trash", async (c) => {
    const body = await readJsonObject(c, 16_000, businessBodyOptions)
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validatePermanentDeleteRoutinePayload(body.data)
    if (!validation.ok) return c.json({ error: validation.error, code: validation.code }, 400)

    const owner = c.get("owner")
    const result = store.permanentlyDeleteTrashedRoutine(owner, validation.value)
    if (result.error) {
      return c.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, result.status)
    }
    return c.json({ id: result.id, permanentlyDeleted: true }, result.status)
  })

  app.post("/api/routines/trash/empty", async (c) => {
    const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: Boolean(authService) })
    if (!originCheck.ok) return c.json({ error: originCheck.error }, originCheck.status)

    const owner = c.get("owner")
    const result = store.emptyTrash(owner)
    return c.json({ purgedCount: result.purgedCount }, result.status)
  })

  // Batch 6: Full account JSON export & 7-day grace-period account deletion routes
  app.get("/api/account/export", async (c) => {
    if (!authService) {
      return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)
    }
    const authUser = c.get("authUser")
    if (!authUser) {
      return c.json({ error: "请使用真实已验证账号访问账号导出接口。" }, 403)
    }
    const statusCheck = await authService.accountDeletion.getDeletionStatus(authUser.id)
    if (statusCheck.status === "purged") {
      const expectedAccount = c.req.header("X-TT-Expected-Account")?.trim() ?? ""
      const matched = Boolean(expectedAccount && expectedAccount === authUser.id)
      return c.json(
        {
          error: "该账号已注销并彻底清理。",
          code: "ACCOUNT_DELETED",
          deletedAccountMatchesExpected: matched,
          deletedAccountId: matched ? authUser.id : null,
        },
        401,
      )
    }

    const exported = authService.accountDeletion.buildFullAccountExport({
      user: authUser,
      store,
    })
    safeRecordFeatureUsage("account_export")
    return c.json(exported, 200)
  })

  app.get("/api/account/deletion", async (c) => {
    if (!authService) {
      return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)
    }
    const authUser = c.get("authUser")
    if (!authUser) {
      return c.json({ error: "请使用真实已验证账号查询注销状态。" }, 403)
    }
    const deletion = await authService.accountDeletion.getDeletionStatus(authUser.id)
    if (deletion.status === "purged") {
      const expectedAccount = c.req.header("X-TT-Expected-Account")?.trim() ?? ""
      const matched = Boolean(expectedAccount && expectedAccount === authUser.id)
      return c.json(
        {
          error: "该账号已注销并彻底清理。",
          code: "ACCOUNT_DELETED",
          deletedAccountMatchesExpected: matched,
          deletedAccountId: matched ? authUser.id : null,
        },
        401,
      )
    }
    return c.json({ deletion }, 200)
  })

  app.post("/api/account/deletion/request", async (c) => {
    if (!authService) {
      return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)
    }
    const rateLimited = applyRateLimit(c, "accountSecurity")
    if (rateLimited) return rateLimited

    const authUser = c.get("authUser")
    const authSession = c.get("authSession")
    if (!authUser || !authSession) {
      return c.json({ error: "请先登录后再发起注销申请。" }, 401)
    }

    const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
      expectedOrigin,
      requireOriginOnCookie: true,
      rejectOwnerFields: true,
    })
    if (!body.ok) return c.json({ error: body.error }, body.status)

    const validation = validateAccountDeletionRequestPayload(body.data)
    if (!validation.ok) return c.json({ error: validation.error, code: validation.code }, 400)

    const hasVerifiedEmail = Boolean(authUser.email && authUser.emailVerified)
    const expectedConfirm = hasVerifiedEmail
      ? String(authUser.email).trim().toLowerCase()
      : String(authUser.username ?? authUser.email ?? "").trim().toLowerCase()
    if (!expectedConfirm || validation.value.confirmIdentifier !== expectedConfirm) {
      return c.json(
        {
          error: hasVerifiedEmail
            ? "输入的确认邮箱与当前账号邮箱不一致。"
            : "输入的确认用户名与当前账号用户名不一致。",
          code: "CONFIRM_EMAIL_MISMATCH",
        },
        400,
      )
    }

    const validPassword = await authService.verifyUserPassword(authUser.id, validation.value.currentPassword)
    if (!validPassword) {
      authService.recordSecurityEvent(authUser.id, "account_deletion_password_failed")
      return c.json({ error: "当前密码错误，身份重验失败。", code: "INVALID_PASSWORD" }, 401)
    }

    // If configured admin has TOTP enabled, also require TOTP/recovery code for deletion re-auth.
    const adminMfaStatus = authService.adminAuth.getMfaStatus(authUser.id)
    if (adminMfaStatus.isAdmin && adminMfaStatus.enabled) {
      const elevated = await authService.adminAuth.verifyAdminElevation({
        userId: authUser.id,
        email: authUser.email && authUser.emailVerified
          ? authUser.email
          : (authUser.username || authUser.id),
        authSessionId: authSession.id,
        totpCode: validation.value.totpCode,
        recoveryCode: validation.value.recoveryCode,
      })
      if (!elevated.ok) {
        return c.json({ error: elevated.error, code: elevated.code }, elevated.status)
      }
    }

    const currentSessionStoredToken = authService.getSessionStoredToken(authSession.id)
    const result = await authService.accountDeletion.requestDeletion({
      user: authUser,
      currentSessionId: authSession.id,
      currentSessionStoredToken,
      reason: validation.value.reason,
    })
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, result.status)
    }

    appendClearAdminCookies(c, { secure: secureCookies })
    return c.json(
      {
        deletion: result.deletion,
        alreadyPending: result.alreadyPending,
      },
      result.status,
    )
  })

  app.post("/api/account/deletion/cancel", async (c) => {
    if (!authService) {
      return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)
    }
    const rateLimited = applyRateLimit(c, "accountSecurity")
    if (rateLimited) return rateLimited

    const authUser = c.get("authUser")
    if (!authUser) {
      return c.json({ error: "请先登录后再撤销注销。" }, 401)
    }

    const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: true })
    if (!originCheck.ok) return c.json({ error: originCheck.error }, originCheck.status)

    const contentType = c.req.header("Content-Type") ?? ""
    if (contentType.toLowerCase().startsWith("application/json")) {
      const body = await readJsonObject(c, 4_096, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)
      const validation = validateAccountDeletionCancelPayload(body.data)
      if (!validation.ok) return c.json({ error: validation.error, code: validation.code }, 400)
    }

    const result = await authService.accountDeletion.cancelDeletion({ user: authUser })
    if (!result.ok) {
      return c.json({ error: result.error, code: result.code }, result.status)
    }
    return c.json({ deletion: result.deletion }, result.status)
  })

  app.runMaintenance = async () => {
    const trash = store ? store.cleanupExpiredTrash() : { purgedCount: 0, checkedAt: now() }
    const deletions = authService
      ? await authService.accountDeletion.cleanupExpiredDeletions()
      : { purgedCount: 0, failedCount: 0, checkedAt: now() }
    const mailReconciliation =
      typeof authService?.mailer?.reconcileStalePending === "function"
        ? authService.mailer.reconcileStalePending()
        : { reconciledCount: 0, orphanedReconciledCount: 0 }
    return { trash, deletions, mailReconciliation }
  }

  app.notFound((c) => {
    const pathname = new URL(c.req.url).pathname
    if (pathname === "/api/admin" || pathname.startsWith("/api/admin/")) {
      applyAdminHeaders(c)
    } else {
      applyPublicHeaders(c)
    }
    return c.json({ error: "Not Found" }, 404)
  })

  app.onError((error, c) => {
    const pathname = new URL(c.req.url).pathname
    const isAdminRoute = pathname === "/api/admin" || pathname.startsWith("/api/admin/")
    if (error instanceof RevocationLedgerError) {
      if (isAdminRoute) {
        applyAdminHeaders(c)
        return c.json(
          {
            error: "独立撤销记录不可用，为保障凭据安全已拒绝本次操作。",
            code: "REVOCATION_LEDGER_UNAVAILABLE",
          },
          503,
        )
      }
      return ledgerUnavailableResponse(c)
    }
    if (error instanceof AuthStorageError) {
      if (isAdminRoute) applyAdminHeaders(c)
      else applyPrivateHeaders(c)
      return c.json(
        {
          error: error.message || "认证状态存储暂不可用，已安全拒绝请求。",
          code: error.code || "AUTH_STORAGE_UNAVAILABLE",
        },
        503,
      )
    }
    if (error instanceof MailDeliveryError) {
      return buildMailErrorResponse(c, error, { isAdminRoute })
    }
    emitSafeServerErrorLog(pathname, error)
    if (isAdminRoute) applyAdminHeaders(c)
    else applyPublicHeaders(c)
    return c.json({ error: "Internal Server Error" }, 500)
  })

  return app
}
