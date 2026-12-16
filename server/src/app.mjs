import { Hono } from "hono"
import { ADMIN_SESSION_COOKIE_NAME } from "./admin-auth.mjs"
import { createAuthService } from "./auth.mjs"
import {
  hasClientOwnerField,
  isValidUuid,
  validateCategoriesPayload,
  validateDeleteRoutinePayload,
  validateImportRequestPayload,
  validatePreferencesPayload,
  validateRoundLastReplyUpdatePayload,
  validateRoundReviewPayload,
  validateRoundSummaryUpdatePayload,
  validateRoutinePayload,
} from "./contracts.mjs"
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
  "owner",
  "ownerId",
  "owner_id",
  "userId",
  "user_id",
])

function applyPublicHeaders(c) {
  c.header("Cache-Control", "no-store")
  c.header("X-Content-Type-Options", "nosniff")
}

function applyPrivateHeaders(c) {
  c.header("Cache-Control", "private, no-store")
  c.header("X-Content-Type-Options", "nosniff")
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

function buildAdminCookie(token, { maxAgeSeconds, secure }) {
  const parts = [
    `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/api/admin",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
  ]
  if (secure) parts.push("Secure")
  return parts.join("; ")
}

function buildClearAdminCookie({ secure }) {
  const parts = [
    `${ADMIN_SESSION_COOKIE_NAME}=`,
    "Path=/api/admin",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
  ]
  if (secure) parts.push("Secure")
  return parts.join("; ")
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

function getRateLimitKey(c, suffix = "") {
  const remoteAddress = c.env?.incoming?.socket?.remoteAddress || "local"
  return suffix ? `${remoteAddress}:${suffix}` : remoteAddress
}

function checkSameOrigin(c, expectedOrigin, { requireOnCookie = false } = {}) {
  const secFetchSite = c.req.header("Sec-Fetch-Site")
  if (secFetchSite === "cross-site") {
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

function buildForwardedJsonRequest(originalRequest, payload, { expectedOrigin } = {}) {
  const headers = new Headers(originalRequest.headers)
  headers.set("content-type", "application/json")
  headers.delete("content-length")
  if (!headers.has("origin") && !headers.has("referer") && expectedOrigin) {
    headers.set("origin", expectedOrigin)
  }
  return new Request(originalRequest.url, {
    method: originalRequest.method,
    headers,
    body: JSON.stringify(payload),
  })
}

function buildForwardedRequest(originalRequest, { expectedOrigin } = {}) {
  const headers = new Headers(originalRequest.headers)
  if (
    originalRequest.method !== "GET" &&
    originalRequest.method !== "HEAD" &&
    !headers.has("origin") &&
    !headers.has("referer") &&
    expectedOrigin
  ) {
    headers.set("origin", expectedOrigin)
  }
  return new Request(originalRequest, { headers })
}

function wrapBetterAuthResponse(response, extraCookies = []) {
  const headers = new Headers(response.headers)
  headers.set("Cache-Control", "private, no-store")
  headers.set("X-Content-Type-Options", "nosniff")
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
  if (pathname === "/api/auth/sign-up/email" && method === "POST") return "signUp"
  if (pathname === "/api/auth/sign-in/email" && method === "POST") return "signIn"
  if (pathname === "/api/auth/request-password-reset" && method === "POST") return "passwordResetRequest"
  if (pathname === "/api/auth/reset-password" && method === "POST") return "passwordReset"
  if (
    (pathname === "/api/auth/send-verification-email" && method === "POST") ||
    (pathname === "/api/auth/verify-email" && method === "GET")
  ) {
    return "emailVerification"
  }
  if (
    (pathname === "/api/auth/change-email" || pathname === "/api/auth/change-password") &&
    method === "POST"
  ) {
    return "accountSecurity"
  }
  return null
}

function isAllowedBetterAuthPassthrough(pathname, method) {
  if (pathname === "/api/auth/get-session" && method === "GET") return true
  if (pathname === "/api/auth/list-sessions" && method === "GET") return true
  if (pathname === "/api/auth/request-password-reset" && method === "POST") return true
  if (pathname === "/api/auth/reset-password" && method === "POST") return true
  if (pathname.startsWith("/api/auth/reset-password/") && method === "GET") return true
  if (pathname === "/api/auth/send-verification-email" && method === "POST") return true
  return false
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
} = {}) {
  const app = new Hono()
  const store = db ? createSyncStore(db, { now }) : null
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

  const expectedOrigin = authService?.config?.appOrigin ?? null
  const secureCookies = Boolean(expectedOrigin && expectedOrigin.startsWith("https://"))

  app.get("/api/health", (c) => {
    applyPublicHeaders(c)
    return c.json({ status: "ok" }, 200)
  })

  async function resolveVerifiedAuthSession(c) {
    if (!authService) {
      return { ok: false, status: 503, error: "认证服务未配置，默认拒绝访问。" }
    }
    const resolved = await authService.resolveSession(c.req.raw.headers)
    if (resolved.headers) {
      appendResponseCookies(c, resolved.headers)
    }
    if (!resolved.session || !resolved.user) {
      return { ok: false, status: 401, error: "请先登录后再访问此接口。" }
    }
    if (resolved.user.emailVerified !== true) {
      return {
        ok: false,
        status: 403,
        code: "EMAIL_NOT_VERIFIED",
        error: "请先完成邮箱验证后再使用云端同步。",
      }
    }
    return { ok: true, session: resolved.session, user: resolved.user }
  }

  function applyRateLimit(c, ruleName, subjectSuffix = "") {
    if (!authService || !ruleName) return null
    const result = authService.rateLimiter.consume(ruleName, getRateLimitKey(c, subjectSuffix))
    if (!result.allowed) {
      applyPrivateHeaders(c)
      c.header("Retry-After", String(result.retryAfterSeconds))
      return c.json({ error: "请求过于频繁，请稍后再试。", code: "RATE_LIMITED" }, 429)
    }
    return null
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

    // Sign-up with invite-code enforcement and duplicate-nickname support
    if (pathname === "/api/auth/sign-up/email" && method === "POST") {
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)
      if (hasForbiddenAuthField(body.data)) {
        return c.json({ error: "请求包含不允许由客户端设置的字段。" }, 400)
      }

      if (authService.config.registrationMode === "closed") {
        return c.json({ error: "当前暂停新用户注册。", code: "REGISTRATION_CLOSED" }, 403)
      }

      const { inviteCode, ...forwardPayload } = body.data
      if (authService.config.registrationMode === "invite-only") {
        const preCheck = authService.invites.canUseInvite(inviteCode)
        if (!preCheck.ok) {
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
      }

      try {
        const response = await authService.signupContextStorage.run(signupCtx, () =>
          authService.auth.handler(
            buildForwardedJsonRequest(c.req.raw, forwardPayload, { expectedOrigin }),
          ),
        )
        if (signupCtx.inviteError) {
          return c.json(
            {
              error: "邀请码无效、已过期、已停用或已达到使用次数上限。",
              code: signupCtx.inviteError,
            },
            403,
          )
        }
        return wrapBetterAuthResponse(response)
      } finally {
        if (signupCtx.claimedInviteId && !signupCtx.committed) {
          authService.invites.releaseInvite(signupCtx.claimedInviteId)
        }
      }
    }

    // Sign-in with repeated-failure security alert tracking
    if (pathname === "/api/auth/sign-in/email" && method === "POST") {
      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)

      const response = await authService.auth.handler(
        buildForwardedJsonRequest(c.req.raw, body.data, { expectedOrigin }),
      )
      if (response.status === 401) {
        await authService.recordFailedLoginAttempt(body.data.email)
      } else if (response.ok) {
        authService.clearFailedLoginAttempts(body.data.email)
      }
      return wrapBetterAuthResponse(response)
    }

    // Email verification & two-step change-email completion (single-use + alerts)
    if (pathname === "/api/auth/verify-email" && method === "GET") {
      const token = c.req.query("token") ?? ""
      if (!token) {
        return c.json({ error: "缺少验证令牌。", code: "INVALID_TOKEN" }, 400)
      }
      if (authService.isTokenConsumed(token)) {
        return c.json({ error: "验证链接已使用或无效。", code: "TOKEN_ALREADY_USED" }, 400)
      }

      const jwtPayload = await authService.inspectVerificationJwt(token)
      const isChangeComplete = jwtPayload?.requestType === "change-email-verification"
      const currentSession = isChangeComplete
        ? await authService.resolveSession(c.req.raw.headers)
        : null

      const response = await authService.auth.handler(c.req.raw)
      const location = response.headers.get("location") ?? ""
      const hasRedirectError = location.includes("error=")

      if (response.status >= 200 && response.status < 400 && !hasRedirectError) {
        const expMs =
          typeof jwtPayload?.exp === "number" ? jwtPayload.exp * 1000 : now() + 30 * 60 * 1000
        const consumed = authService.consumeToken(token, {
          purpose: String(jwtPayload?.requestType ?? "verify-email"),
          expiresAt: expMs,
        })
        if (!consumed) {
          return c.json({ error: "验证链接已使用或无效。", code: "TOKEN_ALREADY_USED" }, 400)
        }

        if (isChangeComplete && jwtPayload?.userId && jwtPayload?.email && jwtPayload?.updateTo) {
          const keepSessionId =
            currentSession?.user?.id === jwtPayload.userId && currentSession?.session?.id
              ? currentSession.session.id
              : ""
          authService.revokeOtherSessions(jwtPayload.userId, keepSessionId)
          authService.adminAuth.revokeAdminSessionsForUser(jwtPayload.userId)
          authService.recordSecurityEvent(jwtPayload.userId, "email_changed")

          await authService.mailer.send({
            type: "security-alert",
            to: jwtPayload.email,
            subject: "安全提醒：账号绑定邮箱已变更",
            text: "您的账号已完成换绑邮箱，其他设备会话已自动下线。如非本人操作请立即联系管理员处理。",
            meta: { event: "email_changed_old_address" },
          })
          await authService.mailer.send({
            type: "security-alert",
            to: jwtPayload.updateTo,
            subject: "安全提醒：新邮箱绑定成功",
            text: "该邮箱已成功绑定至您的账号，其他旧设备会话已自动下线。",
            meta: { event: "email_changed_new_address" },
          })
        }
      }

      return wrapBetterAuthResponse(
        response,
        isChangeComplete ? [buildClearAdminCookie({ secure: secureCookies })] : [],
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

      const body = await readJsonObject(c, AUTH_MAX_BODY_BYTES, {
        expectedOrigin,
        requireOriginOnCookie: true,
        rejectOwnerFields: true,
      })
      if (!body.ok) return c.json({ error: body.error }, body.status)

      const { currentPassword, newEmail, callbackURL } = body.data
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
      const response = await authService.auth.handler(
        buildForwardedJsonRequest(c.req.raw, forwardPayload, { expectedOrigin }),
      )
      return wrapBetterAuthResponse(response)
    }

    // Change password with security alert
    if (pathname === "/api/auth/change-password" && method === "POST") {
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

      const response = await authService.auth.handler(
        buildForwardedJsonRequest(c.req.raw, body.data, { expectedOrigin }),
      )
      if (response.ok) {
        authService.adminAuth.revokeAdminSessionsForUser(authState.user.id)
        authService.recordSecurityEvent(authState.user.id, "password_changed")
        await authService.mailer.send({
          type: "security-alert",
          to: authState.user.email,
          subject: "安全提醒：登录密码已修改",
          text: "您的账号密码刚刚被修改。如非本人操作请立即重置密码并撤销全部会话。",
          meta: { event: "password_changed" },
        })
      }
      return wrapBetterAuthResponse(
        response,
        response.ok ? [buildClearAdminCookie({ secure: secureCookies })] : [],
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
        buildForwardedJsonRequest(c.req.raw, body.data, { expectedOrigin }),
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

      const result = authService.revokeSingleSession(authState.user.id, {
        token: body.data.token,
        sessionId: body.data.sessionId,
      })
      if (result.revoked && result.revokedSessionId === authState.session.id) {
        c.header("Set-Cookie", buildClearAdminCookie({ secure: secureCookies }), { append: true })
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
      const revokedCount = authService.revokeOtherSessions(authState.user.id, authState.session.id)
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
      authService.adminAuth.revokeAdminSessionsForUser(authState.user.id)
      const response = await authService.auth.handler(
        buildForwardedRequest(c.req.raw, { expectedOrigin }),
      )
      return wrapBetterAuthResponse(response, [buildClearAdminCookie({ secure: secureCookies })])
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
      if (current?.session?.id) {
        authService.adminAuth.revokeAdminSessionsForAuthSession(current.session.id)
      }
      const response = await authService.auth.handler(
        buildForwardedRequest(c.req.raw, { expectedOrigin }),
      )
      return wrapBetterAuthResponse(response, [buildClearAdminCookie({ secure: secureCookies })])
    }

    if (isAllowedBetterAuthPassthrough(pathname, method)) {
      const response = await authService.auth.handler(
        buildForwardedRequest(c.req.raw, { expectedOrigin }),
      )
      return wrapBetterAuthResponse(response)
    }

    applyPublicHeaders(c)
    return c.json({ error: "Not Found" }, 404)
  })

  // Batch 3 Admin MFA & short-session gate routes (no Batch 7 admin dashboard)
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
    return { ok: true, session: authState.session, user: authState.user }
  }

  app.post("/api/admin/mfa/setup", async (c) => {
    applyPrivateHeaders(c)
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
      email: adminUser.user.email,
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
    applyPrivateHeaders(c)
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
      email: adminUser.user.email,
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
    applyPrivateHeaders(c)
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
      email: adminUser.user.email,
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
    applyPrivateHeaders(c)
    if (!authService) return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)

    const adminUser = await requireConfiguredAdminUser(c)
    if (!adminUser.ok) return adminUser.response

    const adminToken = parseCookieValue(c.req.header("Cookie") ?? "", ADMIN_SESSION_COOKIE_NAME)
    const verified = authService.adminAuth.verifyAdminSession({
      userId: adminUser.user.id,
      authSessionId: adminUser.session.id,
      adminToken,
    })
    if (!verified.ok) {
      return c.json({ error: verified.error, code: verified.code }, verified.status)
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
    applyPrivateHeaders(c)
    if (!authService) return c.json({ error: "认证服务未配置，默认拒绝访问。" }, 503)

    const originCheck = checkSameOrigin(c, expectedOrigin, { requireOnCookie: true })
    if (!originCheck.ok) return c.json({ error: originCheck.error }, originCheck.status)

    const adminUser = await requireConfiguredAdminUser(c)
    if (!adminUser.ok) return adminUser.response

    const adminToken = parseCookieValue(c.req.header("Cookie") ?? "", ADMIN_SESSION_COOKIE_NAME)
    authService.adminAuth.revokeAdminSessionByToken(adminToken)
    c.header("Set-Cookie", buildClearAdminCookie({ secure: secureCookies }), { append: true })
    return c.json({ status: true }, 200)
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
      if (identity.emailVerified === false) {
        return c.json(
          { error: "请先完成邮箱验证后再使用云端同步。", code: "EMAIL_NOT_VERIFIED" },
          403,
        )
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
        { error: authState.error, ...(authState.code ? { code: authState.code } : {}) },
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
    await next()
  }

  app.use("/api/routines", requireAuthenticatedUser)
  app.use("/api/routines/import", requireAuthenticatedUser)
  app.use("/api/preferences", requireAuthenticatedUser)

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
    if (result.error) return c.json({ error: result.error }, result.status)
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
      return c.json({ count: result.count }, result.status)
    }

    if (data.roundId !== undefined && data.index !== undefined) {
      const validation = validateRoundLastReplyUpdatePayload(data)
      if (!validation.ok) return c.json({ error: validation.error }, 400)
      const result = store.updateRoundLastReply(owner, validation.value)
      if (result.error) return c.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, result.status)
      return c.json({ reviews: result.reviews }, result.status)
    }

    if (data.roundId !== undefined) {
      const validation = validateRoundSummaryUpdatePayload(data)
      if (!validation.ok) return c.json({ error: validation.error }, 400)
      const result = store.updateRoundSummary(owner, validation.value)
      if (result.error) return c.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, result.status)
      return c.json({ reviews: result.reviews }, result.status)
    }

    if (!isValidUuid(data.id)) {
      return c.json({ error: "请检查本局复盘内容。" }, 400)
    }
    const validation = validateRoundReviewPayload(data.round)
    if (!validation.ok) return c.json({ error: validation.error }, 400)

    const result = store.appendRoundReview(owner, data.id, validation.value)
    if (result.error) return c.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, result.status)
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
    return c.json(result.value, result.status)
  })

  app.notFound((c) => {
    applyPublicHeaders(c)
    return c.json({ error: "Not Found" }, 404)
  })

  app.onError((_error, c) => {
    applyPublicHeaders(c)
    return c.json({ error: "Internal Server Error" }, 500)
  })

  return app
}
