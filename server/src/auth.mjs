import { drizzleAdapter } from "@better-auth/drizzle-adapter"
import { betterAuth, APIError } from "better-auth"
import { verifyJWT, verifyPassword } from "better-auth/crypto"
import { and, desc, eq, gt, lte, ne } from "drizzle-orm"
import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import { createAdminAuth } from "./admin-auth.mjs"
import { deriveSubkey, hmacSha256Hex, sha256Hex } from "./crypto-utils.mjs"
import {
  account,
  consumedTokens,
  schema,
  securityEvents,
  session as sessionTable,
  user as userTable,
} from "./db/schema.mjs"
import { createInviteStore } from "./invites.mjs"
import { createLocalMockMailer } from "./mailer.mjs"
import { createRateLimiter } from "./rate-limit.mjs"

const SESSION_TOKEN_DIGEST_PREFIX = "sha256:"
const FAILED_LOGIN_ALERT_THRESHOLD = 3

function isSessionDigest(value) {
  return typeof value === "string" && value.startsWith(SESSION_TOKEN_DIGEST_PREFIX)
}

function createSessionTokenHasher(secret) {
  const key = deriveSubkey(secret, "session-token-hmac")
  return (value) => {
    if (typeof value !== "string" || !value) return value
    if (isSessionDigest(value)) return value
    return `${SESSION_TOKEN_DIGEST_PREFIX}${hmacSha256Hex(key, value)}`
  }
}

function transformSessionWhere(where, toStoredToken) {
  if (!Array.isArray(where)) return { where, rawTokenQuery: null, rawTokenMap: null }

  let rawTokenQuery = null
  let rawTokenMap = null

  const nextWhere = where.map((clause) => {
    if (!clause || clause.field !== "token") return clause
    if (clause.operator === "in" && Array.isArray(clause.value)) {
      rawTokenMap = new Map()
      const hashedValues = clause.value.map((item) => {
        const stored = toStoredToken(item)
        if (typeof item === "string" && !isSessionDigest(item)) {
          rawTokenMap.set(stored, item)
        }
        return stored
      })
      return { ...clause, value: hashedValues }
    }
    if (typeof clause.value === "string") {
      if (!isSessionDigest(clause.value)) {
        rawTokenQuery = clause.value
      }
      return { ...clause, value: toStoredToken(clause.value) }
    }
    return clause
  })

  return { where: nextWhere, rawTokenQuery, rawTokenMap }
}

function wrapAdapterWithHashedSessionTokens(baseAdapterFactory, toStoredToken) {
  return (options) => {
    const adapter = baseAdapterFactory(options)

    const origCreate = adapter.create.bind(adapter)
    const origFindOne = adapter.findOne.bind(adapter)
    const origFindMany = adapter.findMany.bind(adapter)
    const origUpdate = adapter.update.bind(adapter)
    const origUpdateMany = adapter.updateMany.bind(adapter)
    const origDelete = adapter.delete.bind(adapter)
    const origDeleteMany = adapter.deleteMany.bind(adapter)
    const origCount = adapter.count.bind(adapter)
    const origConsumeOne = adapter.consumeOne ? adapter.consumeOne.bind(adapter) : null

    adapter.create = async (args) => {
      if (args.model !== "session" || !args.data || typeof args.data.token !== "string") {
        return origCreate(args)
      }
      const rawToken = args.data.token
      const storedToken = toStoredToken(rawToken)
      const created = await origCreate({
        ...args,
        data: { ...args.data, token: storedToken },
      })
      if (created && typeof created === "object" && !isSessionDigest(rawToken)) {
        return { ...created, token: rawToken }
      }
      return created
    }

    adapter.findOne = async (args) => {
      if (args.model !== "session") return origFindOne(args)
      const { where, rawTokenQuery } = transformSessionWhere(args.where, toStoredToken)
      const found = await origFindOne({ ...args, where })
      if (found && typeof found === "object" && rawTokenQuery) {
        return { ...found, token: rawTokenQuery }
      }
      return found
    }

    adapter.findMany = async (args) => {
      if (args.model !== "session") return origFindMany(args)
      const { where, rawTokenQuery, rawTokenMap } = transformSessionWhere(args.where, toStoredToken)
      const rows = await origFindMany({ ...args, where })
      if (!Array.isArray(rows)) return rows
      if (rawTokenQuery) {
        return rows.map((row) => (row && typeof row === "object" ? { ...row, token: rawTokenQuery } : row))
      }
      if (rawTokenMap && rawTokenMap.size > 0) {
        return rows.map((row) => {
          if (row && typeof row === "object" && rawTokenMap.has(row.token)) {
            return { ...row, token: rawTokenMap.get(row.token) }
          }
          return row
        })
      }
      return rows
    }

    adapter.update = async (args) => {
      if (args.model !== "session") return origUpdate(args)
      const { where, rawTokenQuery } = transformSessionWhere(args.where, toStoredToken)
      const nextUpdate =
        args.update && typeof args.update.token === "string"
          ? { ...args.update, token: toStoredToken(args.update.token) }
          : args.update
      const updated = await origUpdate({ ...args, where, update: nextUpdate })
      if (
        updated &&
        typeof updated === "object" &&
        rawTokenQuery &&
        !(args.update && typeof args.update.token === "string")
      ) {
        return { ...updated, token: rawTokenQuery }
      }
      return updated
    }

    adapter.updateMany = async (args) => {
      if (args.model !== "session") return origUpdateMany(args)
      const { where } = transformSessionWhere(args.where, toStoredToken)
      const nextUpdate =
        args.update && typeof args.update.token === "string"
          ? { ...args.update, token: toStoredToken(args.update.token) }
          : args.update
      return origUpdateMany({ ...args, where, update: nextUpdate })
    }

    adapter.delete = async (args) => {
      if (args.model !== "session") return origDelete(args)
      const { where } = transformSessionWhere(args.where, toStoredToken)
      return origDelete({ ...args, where })
    }

    adapter.deleteMany = async (args) => {
      if (args.model !== "session") return origDeleteMany(args)
      const { where } = transformSessionWhere(args.where, toStoredToken)
      return origDeleteMany({ ...args, where })
    }

    adapter.count = async (args) => {
      if (args.model !== "session") return origCount(args)
      const { where } = transformSessionWhere(args.where, toStoredToken)
      return origCount({ ...args, where })
    }

    if (origConsumeOne) {
      adapter.consumeOne = async (args) => {
        if (args.model !== "session") return origConsumeOne(args)
        const { where, rawTokenQuery } = transformSessionWhere(args.where, toStoredToken)
        const consumed = await origConsumeOne({ ...args, where })
        if (consumed && typeof consumed === "object" && rawTokenQuery) {
          return { ...consumed, token: rawTokenQuery }
        }
        return consumed
      }
    }

    return adapter
  }
}

export function createAuthService({
  db,
  authConfig,
  mailer = null,
  rateLimits = {},
  now = () => Date.now(),
  onLog = null,
}) {
  if (!db) {
    throw new Error("Database instance is required to initialize auth service.")
  }
  if (!authConfig || !authConfig.enabled || !authConfig.secret || !authConfig.appOrigin) {
    throw new Error("Valid enabled authConfig is required to initialize auth service.")
  }

  const effectiveMailer = mailer ?? createLocalMockMailer({ now })
  const invites = createInviteStore(db, { secret: authConfig.secret, now })
  const rateLimiter = createRateLimiter({ now, rules: rateLimits })
  const toStoredSessionToken = createSessionTokenHasher(authConfig.secret)
  const auditKey = deriveSubkey(authConfig.secret, "security-audit-hmac")
  const signupContextStorage = new AsyncLocalStorage()
  const failedLoginCounts = new Map()

  function hashAuditValue(value) {
    const normalized = String(value ?? "").trim()
    if (!normalized) return ""
    return hmacSha256Hex(auditKey, normalized).slice(0, 32)
  }

  function emitSafeLog(level, event, details = {}) {
    if (typeof onLog !== "function") return
    onLog({
      level,
      event,
      timestamp: now(),
      ...details,
    })
  }

  function recordSecurityEvent(userId, eventType, { ip = "", userAgent = "" } = {}) {
    if (!userId) return
    const createdAt = now()
    db.insert(securityEvents)
      .values({
        id: randomUUID(),
        userId,
        eventType,
        ipHash: hashAuditValue(ip),
        uaHash: hashAuditValue(userAgent),
        createdAt,
      })
      .run()
  }

  const adminAuth = createAdminAuth(db, {
    secret: authConfig.secret,
    adminUserIds: authConfig.adminUserIds,
    adminSessionTtlSeconds: authConfig.adminSessionTtlSeconds,
    now,
    mailer: effectiveMailer,
    recordSecurityEvent,
  })

  const baseDrizzleAdapter = drizzleAdapter(db, {
    provider: "sqlite",
    schema,
    transaction: false,
  })

  const auth = betterAuth({
    appName: "TT-Tactics",
    baseURL: authConfig.appOrigin,
    basePath: "/api/auth",
    secret: authConfig.secret,
    trustedOrigins: [authConfig.appOrigin],
    database: wrapAdapterWithHashedSessionTokens(baseDrizzleAdapter, toStoredSessionToken),
    telemetry: { enabled: false },
    logger: {
      disabled: false,
      level: "error",
      log(level, message) {
        // Never forward raw Better Auth args (which may include emails or tokens) to logs.
        emitSafeLog(level, "better_auth", { code: String(message ?? "").slice(0, 80) })
      },
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      autoSignIn: false,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      resetPasswordTokenExpiresIn: authConfig.passwordResetTtlSeconds,
      revokeSessionsOnPasswordReset: true,
      async sendResetPassword({ user, url, token }) {
        await effectiveMailer.send({
          type: "reset-password",
          to: user.email,
          subject: "重置密码链接（短时单次有效）",
          text: "请点击重置链接设置新密码，成功后将自动下线所有已登录设备。",
          url,
          token,
        })
      },
      async onPasswordReset({ user }) {
        adminAuth.revokeAdminSessionsForUser(user.id)
        recordSecurityEvent(user.id, "password_reset")
        await effectiveMailer.send({
          type: "security-alert",
          to: user.email,
          subject: "安全提醒：密码已重置",
          text: "您的账号密码已完成重置，全部设备会话已被撤销。如非本人操作请立即检查账号安全。",
          meta: { event: "password_reset" },
        })
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
      expiresIn: authConfig.emailVerificationTtlSeconds,
      async sendVerificationEmail({ user, url, token }) {
        const payload = await verifyJWT(token, authConfig.secret)
        const isChangeEmail = payload?.requestType === "change-email-verification"
        await effectiveMailer.send({
          type: isChangeEmail ? "change-email-verify" : "verify-email",
          to: user.email,
          subject: isChangeEmail ? "确认绑定新邮箱" : "验证您的邮箱以启用云端同步",
          text: isChangeEmail
            ? "请通过验证链接确认将新邮箱绑定至您的账号。"
            : "请完成邮箱验证以解锁云端套路与复盘同步功能。",
          url,
          token,
        })
      },
    },
    user: {
      changeEmail: {
        enabled: true,
        updateEmailWithoutVerification: false,
        async sendChangeEmailConfirmation({ user, newEmail, url, token }) {
          await effectiveMailer.send({
            type: "change-email-confirm",
            to: user.email,
            subject: "安全确认：正在申请换绑邮箱",
            text: "您的账号正在申请更换绑定邮箱，如确认是本人操作请继续确认；如非本人操作请立即修改密码。",
            url,
            token,
            meta: { newEmail },
          })
        },
      },
    },
    session: {
      expiresIn: authConfig.sessionExpiresInSeconds,
      updateAge: authConfig.sessionUpdateAgeSeconds,
      freshAge: 0,
    },
    verification: {
      storeIdentifier: "hashed",
    },
    advanced: {
      useSecureCookies: authConfig.appOrigin.startsWith("https://"),
      disableCSRFCheck: false,
      disableOriginCheck: false,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async () => {
            if (authConfig.registrationMode === "closed") {
              const ctx = signupContextStorage.getStore()
              if (ctx) ctx.inviteError = "REGISTRATION_CLOSED"
              throw new APIError("UNPROCESSABLE_ENTITY", {
                code: "REGISTRATION_CLOSED",
                message: "当前暂停新用户注册。",
              })
            }

            if (authConfig.registrationMode === "invite-only") {
              const ctx = signupContextStorage.getStore()
              const claimed = invites.claimInvite(ctx?.inviteCode)
              if (!claimed.ok) {
                if (ctx) ctx.inviteError = claimed.reason
                throw new APIError("UNPROCESSABLE_ENTITY", {
                  code: claimed.reason,
                  message: "邀请码无效、已过期、已停用或已达到使用次数上限。",
                })
              }
              if (ctx) {
                ctx.claimedInviteId = claimed.inviteId
              }
            }
          },
          after: async (createdUser) => {
            const ctx = signupContextStorage.getStore()
            if (ctx?.claimedInviteId) {
              invites.recordRedemption(ctx.claimedInviteId, createdUser.id)
              ctx.committed = true
            }
            recordSecurityEvent(createdUser.id, "account_created")
          },
        },
      },
      session: {
        create: {
          after: async (createdSession) => {
            const ip = createdSession.ipAddress ?? ""
            const userAgent = createdSession.userAgent ?? ""
            const ipHash = hashAuditValue(ip)
            const uaHash = hashAuditValue(userAgent)

            const priorLogins = db
              .select({
                ipHash: securityEvents.ipHash,
                uaHash: securityEvents.uaHash,
              })
              .from(securityEvents)
              .where(
                and(
                  eq(securityEvents.userId, createdSession.userId),
                  eq(securityEvents.eventType, "login"),
                ),
              )
              .all()

            recordSecurityEvent(createdSession.userId, "login", { ip, userAgent })

            if (priorLogins.length > 0) {
              const knownDevice = priorLogins.some(
                (entry) => entry.ipHash === ipHash && entry.uaHash === uaHash,
              )
              if (!knownDevice) {
                const accountOwner = db
                  .select({ email: userTable.email })
                  .from(userTable)
                  .where(eq(userTable.id, createdSession.userId))
                  .get()
                if (accountOwner?.email) {
                  await effectiveMailer.send({
                    type: "security-alert",
                    to: accountOwner.email,
                    subject: "安全提醒：检测到新设备登录",
                    text: "您的账号刚刚在新的设备或浏览器环境完成登录。如非本人操作请立即修改密码并撤销全部设备会话。",
                    meta: { event: "new_device_login" },
                  })
                }
              }
            }
          },
        },
      },
    },
  })

  function isTokenConsumed(rawToken) {
    if (typeof rawToken !== "string" || !rawToken) return false
    const tokenHash = sha256Hex(rawToken)
    const row = db
      .select({ tokenHash: consumedTokens.tokenHash })
      .from(consumedTokens)
      .where(eq(consumedTokens.tokenHash, tokenHash))
      .get()
    return Boolean(row)
  }

  function consumeToken(rawToken, { purpose, expiresAt }) {
    if (typeof rawToken !== "string" || !rawToken) return false
    const currentTime = now()
    const tokenHash = sha256Hex(rawToken)
    const resolvedExpiresAt = Number.isFinite(expiresAt)
      ? Math.trunc(expiresAt)
      : currentTime + authConfig.emailVerificationTtlSeconds * 1000

    return db.transaction(
      (tx) => {
        tx.delete(consumedTokens).where(lte(consumedTokens.expiresAt, currentTime)).run()
        const inserted = tx
          .insert(consumedTokens)
          .values({
            tokenHash,
            purpose,
            expiresAt: resolvedExpiresAt,
            consumedAt: currentTime,
          })
          .onConflictDoNothing()
          .returning({ tokenHash: consumedTokens.tokenHash })
          .get()
        return Boolean(inserted)
      },
      { behavior: "immediate" },
    )
  }

  async function verifyUserPassword(userId, plainPassword) {
    if (typeof plainPassword !== "string" || !plainPassword) return false
    const credential = db
      .select({ password: account.password })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
      .get()
    if (!credential?.password) return false
    return verifyPassword({ hash: credential.password, password: plainPassword })
  }

  async function inspectVerificationJwt(rawToken) {
    if (typeof rawToken !== "string" || !rawToken) return null
    return verifyJWT(rawToken, authConfig.secret)
  }

  async function recordFailedLoginAttempt(email) {
    const normalized = String(email ?? "").trim().toLowerCase()
    if (!normalized) return
    const key = hashAuditValue(normalized)
    const count = (failedLoginCounts.get(key) ?? 0) + 1
    failedLoginCounts.set(key, count)

    if (count >= FAILED_LOGIN_ALERT_THRESHOLD && count % FAILED_LOGIN_ALERT_THRESHOLD === 0) {
      const existing = db
        .select({ id: userTable.id, email: userTable.email, emailVerified: userTable.emailVerified })
        .from(userTable)
        .where(eq(userTable.email, normalized))
        .get()
      if (existing && existing.emailVerified) {
        recordSecurityEvent(existing.id, "failed_login_burst")
        await effectiveMailer.send({
          type: "security-alert",
          to: existing.email,
          subject: "安全提醒：检测到多次登录失败尝试",
          text: "您的账号近期连续出现多次密码错误或异常登录尝试。如非本人操作请及时检查密码安全。",
          meta: { event: "failed_login_burst", attempts: count },
        })
      }
    }
  }

  function clearFailedLoginAttempts(email) {
    const normalized = String(email ?? "").trim().toLowerCase()
    if (!normalized) return
    failedLoginCounts.delete(hashAuditValue(normalized))
  }

  async function resolveSession(headers) {
    const result = await auth.api.getSession({
      headers,
      returnHeaders: true,
    })
    return {
      session: result?.response?.session ?? null,
      user: result?.response?.user ?? null,
      headers: result?.headers ?? null,
    }
  }

  function listUserSessions(userId, currentSessionId = null) {
    const currentDate = new Date(now())
    const rows = db
      .select({
        id: sessionTable.id,
        token: sessionTable.token,
        createdAt: sessionTable.createdAt,
        updatedAt: sessionTable.updatedAt,
        expiresAt: sessionTable.expiresAt,
        userAgent: sessionTable.userAgent,
      })
      .from(sessionTable)
      .where(and(eq(sessionTable.userId, userId), gt(sessionTable.expiresAt, currentDate)))
      .orderBy(desc(sessionTable.updatedAt))
      .all()

    return rows.map((row) => ({
      id: row.id,
      token: row.token,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      expiresAt: row.expiresAt,
      userAgent: row.userAgent ?? "",
      isCurrent: currentSessionId !== null && row.id === currentSessionId,
    }))
  }

  function revokeSingleSession(userId, { token, sessionId }) {
    const condition =
      typeof sessionId === "string" && sessionId.trim()
        ? and(eq(sessionTable.userId, userId), eq(sessionTable.id, sessionId.trim()))
        : typeof token === "string" && token.trim()
          ? and(eq(sessionTable.userId, userId), eq(sessionTable.token, toStoredSessionToken(token.trim())))
          : null

    if (!condition) return { revoked: false, revokedSessionId: null }

    const deleted = db
      .delete(sessionTable)
      .where(condition)
      .returning({ id: sessionTable.id })
      .get()
    if (!deleted) return { revoked: false, revokedSessionId: null }

    adminAuth.revokeAdminSessionsForAuthSession(deleted.id)
    return { revoked: true, revokedSessionId: deleted.id }
  }

  function revokeOtherSessions(userId, currentSessionId) {
    const removed = db
      .delete(sessionTable)
      .where(and(eq(sessionTable.userId, userId), ne(sessionTable.id, currentSessionId)))
      .returning({ id: sessionTable.id })
      .all()
    for (const row of removed) {
      adminAuth.revokeAdminSessionsForAuthSession(row.id)
    }
    return removed.length
  }

  function revokeAllSessions(userId) {
    const removed = db
      .delete(sessionTable)
      .where(eq(sessionTable.userId, userId))
      .returning({ id: sessionTable.id })
      .all()
    adminAuth.revokeAdminSessionsForUser(userId)
    return removed.length
  }

  return {
    auth,
    config: authConfig,
    invites,
    mailer: effectiveMailer,
    rateLimiter,
    adminAuth,
    signupContextStorage,
    toStoredSessionToken,
    isTokenConsumed,
    consumeToken,
    verifyUserPassword,
    inspectVerificationJwt,
    recordSecurityEvent,
    recordFailedLoginAttempt,
    clearFailedLoginAttempts,
    resolveSession,
    listUserSessions,
    revokeSingleSession,
    revokeOtherSessions,
    revokeAllSessions,
  }
}
