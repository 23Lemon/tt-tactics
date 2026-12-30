import { drizzleAdapter } from "@better-auth/drizzle-adapter"
import { betterAuth, APIError } from "better-auth"
import { signJWT, verifyJWT, verifyPassword } from "better-auth/crypto"
import { and, desc, eq, gt, lte, ne } from "drizzle-orm"
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  validateRequiredEmail,
  validateUsername,
} from "../../lib/auth/username.mjs"
import { createAccountDeletionService } from "./account-deletion.mjs"
import { createAdminAuth } from "./admin-auth.mjs"
import { DEFAULT_DELETION_GRACE_SECONDS } from "./config.mjs"
import { deriveSubkey, hmacSha256Hex, sha256Hex } from "./crypto-utils.mjs"
import {
  account,
  accountControls,
  adminSessions,
  consumedTokens,
  schema,
  securityEvents,
  session as sessionTable,
  siteSettings,
  user as userTable,
  verification as verificationTable,
} from "./db/schema.mjs"
import { createInviteStore } from "./invites.mjs"
import { createConfiguredMailer, MailDeliveryError } from "./mailer.mjs"
import { createRateLimiter } from "./rate-limit.mjs"
import { createUsernameAuthPlugin } from "./username-auth-plugin.mjs"
import {
  REVOCATION_KIND,
  RevocationLedgerError,
  deriveSiblingLedgerPath,
  mustRequireExistingRevocationLedger,
  openRevocationLedger,
  syncMainDbLedgerStateTx,
  verifyAndReplayRevocationLedger,
} from "./revocation-ledger.mjs"

const SESSION_TOKEN_DIGEST_PREFIX = "sha256:"
export const FAILED_LOGIN_ALERT_THRESHOLD = 3
export const DEFAULT_FAILED_LOGIN_WINDOW_MS = 30 * 60 * 1000
const FAILED_LOGIN_PRUNE_INTERVAL_MS = 60 * 1000
const VALID_REGISTRATION_MODES = new Set(["open", "invite-only", "closed"])

export class AuthStorageError extends Error {
  constructor(code = "AUTH_STORAGE_UNAVAILABLE", message = "认证状态存储暂不可用，已安全拒绝请求。", { cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = "AuthStorageError"
    this.code = code
  }
}

function isSessionDigest(value) {
  return typeof value === "string" && value.startsWith(SESSION_TOKEN_DIGEST_PREFIX)
}

export function hashBetterAuthVerificationIdentifier(identifier) {
  return createHash("sha256").update(String(identifier), "utf8").digest("base64url")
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
      if (args.model !== "session") {
        if (args.model !== "user") return origUpdate(args)
        try {
          return await origUpdate(args)
        } catch (error) {
          const code = String(error?.code ?? error?.cause?.code ?? "")
          const message = String(error?.message ?? error?.cause?.message ?? "")
          const isEmailUniqueConflict =
            (code.includes("SQLITE_CONSTRAINT_UNIQUE") || message.includes("UNIQUE constraint failed")) &&
            (message.includes("user.email") || message.includes("email"))
          if (isEmailUniqueConflict) {
            throw new APIError("CONFLICT", {
              code: "EMAIL_CHANGE_CONFLICT",
              message: "无法完成邮箱换绑，该新邮箱当前暂不可用。原绑定邮箱保持不变，请使用其他邮箱重新发起换绑。",
            })
          }
          throw error
        }
      }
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

function resolveMainDbFilePath(db) {
  const clientName = db?.$client?.name
  if (typeof clientName === "string" && clientName.trim() && clientName.trim() !== ":memory:") {
    return path.resolve(clientName.trim())
  }
  return null
}

export function createAuthService({
  db,
  authConfig,
  mailer = null,
  mailFetch = undefined,
  mailSleep = undefined,
  rateLimits = {},
  failedLoginWindowMs = DEFAULT_FAILED_LOGIN_WINDOW_MS,
  now = () => Date.now(),
  onLog = null,
  revocationLedger = null,
  revocationLedgerPath = null,
  requireExistingRevocationLedger = false,
  skipInitialReplay = false,
}) {
  if (!db) {
    throw new Error("Database instance is required to initialize auth service.")
  }
  if (!authConfig || !authConfig.enabled || !authConfig.secret || !authConfig.appOrigin) {
    throw new Error("Valid enabled authConfig is required to initialize auth service.")
  }

  const mainDbPath = resolveMainDbFilePath(db)
  let ownedLedger = null
  let ledger = revocationLedger

  if (!ledger) {
    const resolvedLedgerPath =
      revocationLedgerPath ??
      authConfig.revocationLedgerPath ??
      (mainDbPath ? deriveSiblingLedgerPath(mainDbPath) : null)

    if (!resolvedLedgerPath) {
      throw new RevocationLedgerError("INVALID_LEDGER_PATH", "无法确定独立持久撤销记录文件路径。")
    }

    // Fail closed if production steady-state requires existing ledger, OR if main DB already has
    // a ledger sync binding or any existing user/session/business data while the ledger file is missing!
    const mustExist = mustRequireExistingRevocationLedger(db, authConfig, {
      forceRequireExisting: Boolean(requireExistingRevocationLedger),
    })

    if (mustExist && !fs.existsSync(resolvedLedgerPath)) {
      throw new RevocationLedgerError(
        "LEDGER_MISSING",
        "未找到独立持久撤销记录文件（生产强制校验或主库已存在数据，禁止静默重建），拒绝开放访问。",
      )
    }

    ownedLedger = openRevocationLedger({
      ledgerPath: resolvedLedgerPath,
      dbPath: mainDbPath,
      secret: authConfig.secret,
      requireExisting: mustExist,
      now,
    })
    ledger = ownedLedger
  }

  let replayState = null
  try {
    if (!skipInitialReplay) {
      replayState = verifyAndReplayRevocationLedger({ db, ledger, now })
    }
  } catch (error) {
    ownedLedger?.close()
    throw error
  }

  if (mailer && authConfig.runtimeMode === "production" && mailer.provider === "mock") {
    ownedLedger?.close()
    throw new Error("Mock mailer cannot be used in production runtime mode.")
  }

  const mailErrorStorage = new AsyncLocalStorage()
  const effectiveMailer =
    mailer ??
    createConfiguredMailer({
      db,
      authConfig,
      fetchImpl: mailFetch,
      now,
      sleep: mailSleep,
      onEvent: (event) => emitSafeLog("info", "mail_delivery", event),
    })

  function buildAuthCallbackUrl(rawUrl, defaultCallbackPath, fallbackPathname, token) {
    const origin = authConfig.appOrigin
    let callbackURL = `${origin}${defaultCallbackPath}`
    if (typeof rawUrl === "string" && rawUrl.trim()) {
      try {
        const parsed = new URL(rawUrl, origin)
        const existingCb = parsed.searchParams.get("callbackURL")
        if (existingCb) {
          const parsedCb = new URL(existingCb, origin)
          const isBareRoot = parsedCb.pathname === "/" && !parsedCb.search && !parsedCb.hash
          const isInternalAuthAction = parsedCb.pathname === "/" && parsedCb.searchParams.has("authAction")
          if (
            !isBareRoot &&
            !isInternalAuthAction &&
            parsedCb.origin === origin &&
            (parsedCb.protocol === "https:" || parsedCb.protocol === "http:")
          ) {
            callbackURL = parsedCb.toString()
          }
        }
      } catch {
        // Keep safe default same-origin callbackURL.
      }
    }
    const target = new URL(fallbackPathname, origin)
    if (token) target.searchParams.set("token", token)
    target.searchParams.set("callbackURL", callbackURL)
    return target.toString()
  }

  function buildResetPasswordActionUrl(token) {
    // Use URL fragment (#resetToken=...) so the browser NEVER transmits the reset token
    // in HTTP request URIs, reverse-proxy access/error logs, or Referer headers.
    const target = new URL("/", authConfig.appOrigin)
    target.hash = `resetToken=${encodeURIComponent(String(token ?? ""))}`
    return target.toString()
  }

  async function sendTransactionalMail(message) {
    try {
      return await effectiveMailer.send(message)
    } catch (error) {
      if (error instanceof MailDeliveryError) {
        const mailCtx = mailErrorStorage.getStore()
        if (mailCtx) mailCtx.error = error
      }
      throw error
    }
  }

  async function sendSecurityAlertSafe(message) {
    try {
      await effectiveMailer.send(message)
      return { ok: true }
    } catch (error) {
      emitSafeLog("warn", "security_alert_mail_failed", {
        event: String(message?.meta?.event ?? "unknown").slice(0, 64),
        code: error instanceof MailDeliveryError ? error.code : "MAIL_ALERT_FAILED",
      })
      return { ok: false, code: error instanceof MailDeliveryError ? error.code : "MAIL_ALERT_FAILED" }
    }
  }

  const invites = createInviteStore(db, { secret: authConfig.secret, now })
  const rateLimiter = createRateLimiter({
    now,
    rules: {
      ...(authConfig.rateLimits ?? {}),
      ...(rateLimits ?? {}),
    },
  })
  const toStoredSessionToken = createSessionTokenHasher(authConfig.secret)
  const auditKey = deriveSubkey(authConfig.secret, "security-audit-hmac")
  const signupContextStorage = new AsyncLocalStorage()
  const signInContextStorage = new AsyncLocalStorage()
  const effectiveFailedLoginWindowMs =
    Number.isSafeInteger(failedLoginWindowMs) && failedLoginWindowMs > 0
      ? failedLoginWindowMs
      : DEFAULT_FAILED_LOGIN_WINDOW_MS
  const failedLoginWindows = new Map()
  let lastFailedLoginPruneAt = now()

  function pruneExpiredFailedLogins(currentTime = now(), { force = false } = {}) {
    if (!force && currentTime - lastFailedLoginPruneAt < FAILED_LOGIN_PRUNE_INTERVAL_MS && failedLoginWindows.size < 256) {
      return
    }
    lastFailedLoginPruneAt = currentTime
    for (const [key, entry] of failedLoginWindows.entries()) {
      const timestamps = entry.timestamps.filter((ts) => currentTime - ts < effectiveFailedLoginWindowMs)
      const unalerted = entry.unalerted.filter((ts) => currentTime - ts < effectiveFailedLoginWindowMs)
      if (timestamps.length === 0) {
        failedLoginWindows.delete(key)
      } else if (timestamps.length !== entry.timestamps.length || unalerted.length !== entry.unalerted.length) {
        failedLoginWindows.set(key, { timestamps, unalerted })
      }
    }
  }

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
    mailer: { send: sendSecurityAlertSafe },
    recordSecurityEvent,
    ledger,
  })

  const accountDeletion = createAccountDeletionService({
    db,
    ledger,
    mailer: { send: sendSecurityAlertSafe },
    recordSecurityEvent,
    gracePeriodMs: (authConfig.accountDeletionGraceSeconds ?? DEFAULT_DELETION_GRACE_SECONDS) * 1000,
    now,
  })

  function getRegistrationMode() {
    let row
    try {
      row = db
        .select({ value: siteSettings.value })
        .from(siteSettings)
        .where(eq(siteSettings.key, "registration_mode"))
        .get()
    } catch (error) {
      throw new AuthStorageError("AUTH_STORAGE_UNAVAILABLE", "注册策略存储读取失败，已安全拒绝注册。", {
        cause: error,
      })
    }
    if (!row) {
      return authConfig.registrationMode
    }
    if (!VALID_REGISTRATION_MODES.has(row.value)) {
      throw new AuthStorageError("AUTH_STORAGE_UNAVAILABLE", "注册策略配置异常，已安全拒绝注册。")
    }
    return row.value
  }

  function isAccountDisabled(userId) {
    if (!userId) return false
    const ledgerState = ledger.getLatestAccountControlState(userId)
    if (ledgerState.state === "disabled") return true
    if (ledgerState.state === "enabled" || ledgerState.state === "deleted") return false
    let row
    try {
      row = db
        .select({ disabledAt: accountControls.disabledAt })
        .from(accountControls)
        .where(eq(accountControls.userId, userId))
        .get()
    } catch (error) {
      throw new AuthStorageError("AUTH_STORAGE_UNAVAILABLE", "账号状态存储读取失败，已安全拒绝访问。", {
        cause: error,
      })
    }
    return Boolean(row && row.disabledAt !== null)
  }

  async function sendBindVerificationEmail({ user, pendingEmail, callbackURL }) {
    const normalizedEmail = String(pendingEmail ?? "").trim().toLowerCase()
    const token = await signJWT(
      {
        email: normalizedEmail,
        userId: user.id,
        requestType: "bind-email-verification",
      },
      authConfig.secret,
      authConfig.emailVerificationTtlSeconds,
    )
    const rawCbUrl = callbackURL
      ? `${authConfig.appOrigin}/api/auth/verify-email?callbackURL=${encodeURIComponent(callbackURL)}`
      : ""
    const actionUrl = buildAuthCallbackUrl(
      rawCbUrl,
      "/?authAction=verify-email&status=success",
      "/api/auth/verify-email",
      token,
    )
    await sendTransactionalMail({
      type: "verify-email",
      to: normalizedEmail,
      subject: "验证您的邮箱以启用邮件找回与安全提醒",
      text: "请点击验证链接完成邮箱验证。验证后可用于邮件自助找回密码并接收重要安全提醒。",
      url: actionUrl,
      token,
      meta: { ttlSeconds: authConfig.emailVerificationTtlSeconds },
    })
    return { token, url: actionUrl }
  }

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
      requireEmailVerification: false,
      autoSignIn: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      resetPasswordTokenExpiresIn: authConfig.passwordResetTtlSeconds,
      revokeSessionsOnPasswordReset: true,
      async sendResetPassword({ user, url, token }) {
        const actionUrl = buildResetPasswordActionUrl(token)
        await sendTransactionalMail({
          type: "reset-password",
          to: user.email,
          subject: "重置密码链接（短时单次有效）",
          text: "请点击重置链接设置新密码，成功后将自动下线所有已登录设备。",
          url: actionUrl,
          token,
          meta: {
            ttlSeconds: authConfig.passwordResetTtlSeconds,
            rawAuthUrlPresent: Boolean(url),
          },
        })
      },
      async onPasswordReset({ user }) {
        // Admin sessions & ledger entries are already recorded before/during reset-password;
        // ensure any residual admin_sessions rows in main DB are cleared cleanly.
        adminAuth.revokeAdminSessionsForUser(user.id, { recordInLedger: false })
        recordSecurityEvent(user.id, "password_reset")
        if (user?.email) {
          await sendSecurityAlertSafe({
            type: "security-alert",
            to: user.email,
            subject: "安全提醒：密码已重置",
            text: "您的账号密码已完成重置，全部设备会话已被撤销。如非本人操作请立即检查账号安全。",
            meta: { event: "password_reset" },
          })
        }
      },
    },
    emailVerification: {
      sendOnSignUp: false,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
      expiresIn: authConfig.emailVerificationTtlSeconds,
      async sendVerificationEmail({ user, url, token }) {
        if (!user?.email) return
        const payload = await verifyJWT(token, authConfig.secret)
        const isChangeEmail = payload?.requestType === "change-email-verification"
        const actionUrl = buildAuthCallbackUrl(
          url,
          isChangeEmail
            ? "/?authAction=change-email&status=success"
            : "/?authAction=verify-email&status=success",
          "/api/auth/verify-email",
          token,
        )
        await sendTransactionalMail({
          type: isChangeEmail ? "change-email-verify" : "verify-email",
          to: user.email,
          subject: isChangeEmail ? "确认绑定新邮箱" : "验证您的邮箱以启用邮件找回与安全提醒",
          text: isChangeEmail
            ? "请通过验证链接确认将新邮箱绑定至您的账号。"
            : "请完成邮箱验证以启用邮件找回密码与安全提醒功能。",
          url: actionUrl,
          token,
          meta: { ttlSeconds: authConfig.emailVerificationTtlSeconds },
        })
      },
    },
    user: {
      additionalFields: {
        username: {
          type: "string",
          required: false,
          input: false,
        },
        usernameNormalized: {
          type: "string",
          required: false,
          input: false,
          returned: false,
        },
        pendingEmail: {
          type: "string",
          required: false,
          input: false,
        },
      },
      changeEmail: {
        enabled: true,
        updateEmailWithoutVerification: false,
        async sendChangeEmailConfirmation({ user, newEmail, url, token }) {
          const actionUrl = buildAuthCallbackUrl(
            url,
            "/?authAction=change-email-confirmed&status=pending-new-email",
            "/api/auth/verify-email",
            token,
          )
          await sendTransactionalMail({
            type: "change-email-confirm",
            to: user.email,
            subject: "安全确认：正在申请换绑邮箱",
            text: "您的账号正在申请更换绑定邮箱，如确认是本人操作请继续确认；如非本人操作请立即修改密码。",
            url: actionUrl,
            token,
            meta: { newEmail, ttlSeconds: authConfig.emailVerificationTtlSeconds },
          })
        },
      },
    },
    plugins: [
      createUsernameAuthPlugin({
        db,
        onSendBindVerification: sendBindVerificationEmail,
        onResolveUserForSignIn: async ({ user: foundUser, classified }) => {
          const ctx = signInContextStorage.getStore()
          if (ctx && typeof ctx.checkAccountRateLimit === "function") {
            const rl = ctx.checkAccountRateLimit(foundUser ? `uid:${foundUser.id}` : `ident:${classified.normalized}`)
            if (rl && !rl.ok) return rl
          }
          if (!foundUser) return { ok: true }
          return checkAccountAllowedByUser(foundUser)
        },
        onFailedLogin: async (userId) => {
          await recordFailedLoginAttemptByUserId(userId)
        },
        onSucceededLogin: (userId) => {
          clearFailedLoginAttemptsByUserId(userId)
          const ctx = signInContextStorage.getStore()
          if (ctx) ctx.authenticatedUserId = userId
        },
      }),
    ],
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
            let registrationMode
            try {
              registrationMode = getRegistrationMode()
            } catch (error) {
              const ctx = signupContextStorage.getStore()
              if (ctx) ctx.storageError = error
              throw new APIError("SERVICE_UNAVAILABLE", {
                code: "AUTH_STORAGE_UNAVAILABLE",
                message: "注册策略存储读取失败，已安全拒绝注册。",
              })
            }
            if (registrationMode === "closed") {
              const ctx = signupContextStorage.getStore()
              if (ctx) ctx.inviteError = "REGISTRATION_CLOSED"
              throw new APIError("UNPROCESSABLE_ENTITY", {
                code: "REGISTRATION_CLOSED",
                message: "当前暂停新用户注册。",
              })
            }

            if (registrationMode === "invite-only") {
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
                  .select({ email: userTable.email, emailVerified: userTable.emailVerified })
                  .from(userTable)
                  .where(eq(userTable.id, createdSession.userId))
                  .get()
                if (accountOwner?.email && accountOwner.emailVerified) {
                  await sendSecurityAlertSafe({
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
    if (ledger.isTokenConsumed(rawToken)) return true
    const tokenHash = sha256Hex(rawToken)
    const row = db
      .select({ tokenHash: consumedTokens.tokenHash })
      .from(consumedTokens)
      .where(eq(consumedTokens.tokenHash, tokenHash))
      .get()
    return Boolean(row)
  }

  function consumeToken(rawToken, { userId = "", purpose, expiresAt, verificationIdentifier = "" }) {
    if (typeof rawToken !== "string" || !rawToken) return false
    const currentTime = now()
    const tokenHash = sha256Hex(rawToken)
    const resolvedExpiresAt = Number.isFinite(expiresAt)
      ? Math.trunc(expiresAt)
      : currentTime + authConfig.emailVerificationTtlSeconds * 1000

    if (isTokenConsumed(rawToken)) return false

    // Write to independent revocation ledger FIRST (fail-closed if ledger fails!).
    const ledgerHead = ledger.recordTokenConsumed({
      userId,
      rawToken,
      verificationIdentifier,
      expiresAt: resolvedExpiresAt,
      effectiveAt: currentTime,
    })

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
        syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
        return Boolean(inserted)
      },
      { behavior: "immediate" },
    )
  }

  function getUserCredentialHash(userId) {
    const credential = db
      .select({ password: account.password })
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
      .get()
    return credential?.password ?? null
  }

  function getSessionStoredToken(sessionId) {
    if (!sessionId) return ""
    const row = db
      .select({ token: sessionTable.token })
      .from(sessionTable)
      .where(eq(sessionTable.id, sessionId))
      .get()
    return row?.token ?? ""
  }

  async function verifyUserPassword(userId, plainPassword) {
    if (typeof plainPassword !== "string" || !plainPassword) return false
    if (ledger.isAccountDeleted(userId)) return false
    const credentialHash = getUserCredentialHash(userId)
    if (!credentialHash) return false
    if (ledger.isPasswordHashRevoked(userId, credentialHash)) return false
    return verifyPassword({ hash: credentialHash, password: plainPassword })
  }

  async function inspectVerificationJwt(rawToken) {
    if (typeof rawToken !== "string" || !rawToken) return null
    return verifyJWT(rawToken, authConfig.secret)
  }

  async function checkAccountAllowedByUser(existing) {
    if (!existing) return { ok: true, user: null }

    const expired = await accountDeletion.enforceIfExpired(existing.id)
    if (expired.expired || ledger.isAccountDeleted(existing.id)) {
      return {
        ok: false,
        status: 401,
        code: "ACCOUNT_DELETED",
        error: "该账号已注销并彻底清理，无法登录。",
      }
    }
    if (isAccountDisabled(existing.id)) {
      return {
        ok: false,
        status: 403,
        code: "ACCOUNT_DISABLED",
        error: "该账号已被管理员停用，暂时无法登录。",
      }
    }
    if (existing.email && ledger.isEmailRevoked(existing.id, existing.email)) {
      return {
        ok: false,
        status: 401,
        code: "EMAIL_REVOKED",
        error: "该邮箱凭据已失效，请使用当前绑定邮箱。",
      }
    }
    const credHash = getUserCredentialHash(existing.id)
    if (!credHash || ledger.isPasswordHashRevoked(existing.id, credHash)) {
      return {
        ok: false,
        status: 401,
        code: "CREDENTIAL_REVOKED",
        error: "旧密码凭据已撤销，请先通过重置密码设置新密码。",
      }
    }
    return { ok: true, user: existing }
  }

  async function checkAccountAllowedByEmail(email) {
    const normalized = String(email ?? "").trim().toLowerCase()
    if (!normalized) return { ok: true, user: null }
    const existing = db
      .select({
        id: userTable.id,
        email: userTable.email,
        emailVerified: userTable.emailVerified,
      })
      .from(userTable)
      .where(eq(userTable.email, normalized))
      .get()
    return checkAccountAllowedByUser(existing)
  }

  async function checkUserAllowedByEmailForReset(email) {
    const normalized = String(email ?? "").trim().toLowerCase()
    if (!normalized) return { blocked: true, reason: "INVALID_EMAIL" }
    const existing = db
      .select({ id: userTable.id, email: userTable.email, emailVerified: userTable.emailVerified })
      .from(userTable)
      .where(eq(userTable.email, normalized))
      .get()
    if (!existing) return { blocked: true, reason: "NOT_FOUND" }
    if (!existing.emailVerified) {
      return { blocked: true, reason: "EMAIL_NOT_VERIFIED" }
    }
    const expired = await accountDeletion.enforceIfExpired(existing.id)
    if (expired.expired || ledger.isAccountDeleted(existing.id)) {
      return { blocked: true, reason: "ACCOUNT_DELETED" }
    }
    if (isAccountDisabled(existing.id)) {
      return { blocked: true, reason: "ACCOUNT_DISABLED" }
    }
    if (existing.email && ledger.isEmailRevoked(existing.id, existing.email)) {
      return { blocked: true, reason: "EMAIL_REVOKED" }
    }
    return { blocked: false, user: existing }
  }

  function setUsernameOnce({ userId, rawUsername }) {
    const check = validateUsername(rawUsername)
    if (!check.ok) {
      return { ok: false, status: 400, code: check.code, error: check.error }
    }
    const currentTime = new Date(now())
    try {
      const result = db.transaction(
        (tx) => {
          const existingUser = tx
            .select({
              id: userTable.id,
              username: userTable.username,
              name: userTable.name,
              email: userTable.email,
              pendingEmail: userTable.pendingEmail,
              emailVerified: userTable.emailVerified,
            })
            .from(userTable)
            .where(eq(userTable.id, userId))
            .get()
          if (!existingUser) {
            return { ok: false, status: 404, code: "USER_NOT_FOUND", error: "账号不存在。" }
          }
          if (existingUser.username) {
            return {
              ok: false,
              status: 409,
              code: "USERNAME_IMMUTABLE",
              error: "用户名设置后不可修改。",
            }
          }
          const taken = tx
            .select({ id: userTable.id })
            .from(userTable)
            .where(eq(userTable.usernameNormalized, check.normalized))
            .get()
          if (taken) {
            return {
              ok: false,
              status: 409,
              code: "USERNAME_TAKEN",
              error: "该用户名已被使用，请换一个用户名。",
            }
          }
          tx.update(userTable)
            .set({
              username: check.username,
              usernameNormalized: check.normalized,
              updatedAt: currentTime,
            })
            .where(eq(userTable.id, userId))
            .run()
          return {
            ok: true,
            user: {
              ...existingUser,
              username: check.username,
            },
          }
        },
        { behavior: "immediate" },
      )
      if (result.ok) {
        recordSecurityEvent(userId, "username_set")
      }
      return result
    } catch (error) {
      const msg = String(error?.message ?? "")
      if (msg.includes("UNIQUE constraint failed") && msg.includes("username_normalized")) {
        return {
          ok: false,
          status: 409,
          code: "USERNAME_TAKEN",
          error: "该用户名已被使用，请换一个用户名。",
        }
      }
      throw error
    }
  }

  async function bindPendingEmail({ userId, email, callbackURL }) {
    const check = validateRequiredEmail(email)
    if (!check.ok) {
      return { ok: false, status: 400, code: check.code, error: check.error }
    }
    const normalizedEmail = check.email

    const existingUser = db
      .select({
        id: userTable.id,
        name: userTable.name,
        username: userTable.username,
        email: userTable.email,
        pendingEmail: userTable.pendingEmail,
        emailVerified: userTable.emailVerified,
      })
      .from(userTable)
      .where(eq(userTable.id, userId))
      .get()
    if (!existingUser) {
      return { ok: false, status: 404, code: "USER_NOT_FOUND", error: "账号不存在。" }
    }
    if (existingUser.email && existingUser.emailVerified) {
      return {
        ok: false,
        status: 409,
        code: "EMAIL_ALREADY_VERIFIED",
        error: "当前账号已绑定验证邮箱，如需更换请使用换绑邮箱流程。",
      }
    }

    const existingEmailOwner = db
      .select({ id: userTable.id })
      .from(userTable)
      .where(and(eq(userTable.email, normalizedEmail), ne(userTable.id, userId)))
      .get()
    if (existingEmailOwner) {
      return {
        ok: false,
        status: 409,
        code: "EMAIL_ALREADY_IN_USE",
        error: "该邮箱已被现有账号使用，请直接用原账号登录或更换其他邮箱。",
      }
    }

    db.update(userTable)
      .set({ pendingEmail: normalizedEmail, updatedAt: new Date(now()) })
      .where(eq(userTable.id, userId))
      .run()

    recordSecurityEvent(userId, "bind_email_requested")
    try {
      await sendBindVerificationEmail({
        user: existingUser,
        pendingEmail: normalizedEmail,
        callbackURL,
      })
    } catch (error) {
      const isMailErr = error instanceof MailDeliveryError
      return {
        ok: false,
        status: isMailErr ? error.httpStatus : 503,
        code: isMailErr ? error.code : "MAIL_DELIVERY_FAILED",
        error: isMailErr ? error.publicMessage : "验证邮件发送失败，请稍后重试。",
        retryAfterSeconds: isMailErr ? error.retryAfterSeconds : null,
        pendingEmailSaved: true,
        pendingEmail: normalizedEmail,
      }
    }

    return { ok: true, pendingEmail: normalizedEmail }
  }

  function completeBindEmailVerification({ userId, email, rawToken, expiresAt }) {
    const normalizedEmail = String(email ?? "").trim().toLowerCase()
    if (!userId || !normalizedEmail) {
      return { ok: false, status: 400, code: "INVALID_TOKEN", error: "验证链接无效。" }
    }

    const targetUser = db
      .select({
        id: userTable.id,
        name: userTable.name,
        username: userTable.username,
        email: userTable.email,
        pendingEmail: userTable.pendingEmail,
        emailVerified: userTable.emailVerified,
      })
      .from(userTable)
      .where(eq(userTable.id, userId))
      .get()
    if (!targetUser) {
      return { ok: false, status: 400, code: "INVALID_TOKEN", error: "验证链接无效或账号不存在。" }
    }

    // Already verified: invalidate stale verification links and NEVER issue a new session!
    if (targetUser.emailVerified) {
      return {
        ok: false,
        status: 400,
        code: "TOKEN_ALREADY_USED",
        error: "该邮箱已完成验证，此旧验证链接已失效。",
      }
    }

    if (targetUser.pendingEmail !== normalizedEmail) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_TOKEN",
        error: "该验证链接已失效（待验证邮箱已变更或已被取消）。",
      }
    }

    const otherEmailOwner = db
      .select({ id: userTable.id })
      .from(userTable)
      .where(and(eq(userTable.email, normalizedEmail), ne(userTable.id, userId)))
      .get()
    if (otherEmailOwner) {
      return {
        ok: false,
        status: 409,
        code: "EMAIL_ALREADY_IN_USE",
        error: "该邮箱已被现有账号使用，请直接用原账号登录或更换其他邮箱。",
      }
    }

    // Record token consumption in independent revocation ledger FIRST (fail-closed)
    const consumed = consumeToken(rawToken, {
      userId,
      purpose: "bind-email-verification",
      expiresAt,
    })
    if (!consumed) {
      return { ok: false, status: 400, code: "TOKEN_ALREADY_USED", error: "验证链接已使用或无效。" }
    }

    const updatedAt = new Date(now())
    try {
      db.transaction(
        (tx) => {
          const raceOwner = tx
            .select({ id: userTable.id })
            .from(userTable)
            .where(and(eq(userTable.email, normalizedEmail), ne(userTable.id, userId)))
            .get()
          if (raceOwner) {
            // Never clear or overwrite another account's existing user.email (verified or legacy unverified).
            throw Object.assign(new Error("EMAIL_ALREADY_IN_USE"), { code: "EMAIL_ALREADY_IN_USE" })
          }
          tx.update(userTable)
            .set({
              email: normalizedEmail,
              emailVerified: true,
              pendingEmail: null,
              updatedAt,
            })
            .where(eq(userTable.id, userId))
            .run()
          // Clear ONLY matching unverified pending_email on other accounts (never touch user.email or other pending addresses)
          tx.update(userTable)
            .set({ pendingEmail: null, updatedAt })
            .where(and(eq(userTable.pendingEmail, normalizedEmail), ne(userTable.id, userId)))
            .run()
        },
        { behavior: "immediate" },
      )
    } catch (error) {
      if (
        error?.code === "EMAIL_ALREADY_IN_USE" ||
        String(error?.message ?? "").includes("UNIQUE constraint failed")
      ) {
        return {
          ok: false,
          status: 409,
          code: "EMAIL_ALREADY_IN_USE",
          error: "该邮箱已被现有账号使用，请直接用原账号登录或更换其他邮箱。",
        }
      }
      throw error
    }

    recordSecurityEvent(userId, "email_verified")
    return {
      ok: true,
      user: {
        ...targetUser,
        email: normalizedEmail,
        emailVerified: true,
        pendingEmail: null,
      },
      alreadyVerified: false,
    }
  }

  function isUserEmailAlreadyVerified(userId) {
    if (!userId) return false
    const row = db
      .select({ emailVerified: userTable.emailVerified })
      .from(userTable)
      .where(eq(userTable.id, userId))
      .get()
    return Boolean(row && row.emailVerified)
  }

  async function establishSessionForVerifiedUser(userId, requestHeaders) {
    const result = await auth.api.establishVerifiedSession({
      body: { userId },
      headers: requestHeaders,
      returnHeaders: true,
    })
    return {
      headers: result?.headers ?? null,
      user: result?.response?.user ?? null,
      session: result?.response?.session ?? null,
    }
  }

  function recordPasswordChangeInLedger({
    userId,
    revokeOtherSessions: shouldRevokeOthers = false,
    currentSessionId = "",
  }) {
    const currentTime = now()
    const wallCutoffMs = Date.now()
    const oldPasswordHash = getUserCredentialHash(userId)
    const keepStoredSessionToken = currentSessionId ? getSessionStoredToken(currentSessionId) : ""
    const revokedSessions = shouldRevokeOthers
      ? db
          .select({ token: sessionTable.token })
          .from(sessionTable)
          .where(
            currentSessionId
              ? and(eq(sessionTable.userId, userId), ne(sessionTable.id, currentSessionId))
              : eq(sessionTable.userId, userId),
          )
          .all()
          .map((row) => row.token)
      : []
    const revokedAdminHashes = adminAuth.listAdminSessionTokenHashesForUser(userId)

    const ledgerHead = ledger.recordPasswordRevoked({
      userId,
      oldPasswordHash,
      revokedSessionTokens: revokedSessions,
      revokedAdminTokenHashes: revokedAdminHashes,
      revokeOtherSessions: shouldRevokeOthers,
      keepStoredSessionToken,
      effectiveAt: currentTime,
      wallCutoffMs,
    })

    db.transaction(
      (tx) => {
        syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
      },
      { behavior: "immediate" },
    )
    return ledgerHead
  }

  async function preparePasswordResetRevocation(rawToken) {
    if (typeof rawToken !== "string" || !rawToken.trim()) {
      return { ok: false, status: 400, code: "INVALID_TOKEN", error: "缺少密码重置令牌。" }
    }
    const token = rawToken.trim()
    if (isTokenConsumed(token)) {
      return { ok: false, status: 400, code: "TOKEN_ALREADY_USED", error: "密码重置链接已使用或无效。" }
    }

    const verificationIdentifier = hashBetterAuthVerificationIdentifier(`reset-password:${token}`)
    const verificationRow = db
      .select({
        id: verificationTable.id,
        value: verificationTable.value,
        expiresAt: verificationTable.expiresAt,
      })
      .from(verificationTable)
      .where(eq(verificationTable.identifier, verificationIdentifier))
      .get()

    if (!verificationRow) {
      return { ok: false, status: 400, code: "INVALID_TOKEN", error: "密码重置链接无效或已过期。" }
    }

    const expiresMs =
      verificationRow.expiresAt instanceof Date
        ? verificationRow.expiresAt.getTime()
        : Number(verificationRow.expiresAt)
    if (expiresMs <= Date.now()) {
      return { ok: false, status: 400, code: "TOKEN_EXPIRED", error: "密码重置链接已过期。" }
    }

    const targetUserId = verificationRow.value
    const expired = await accountDeletion.enforceIfExpired(targetUserId)
    if (expired.expired || ledger.isAccountDeleted(targetUserId)) {
      return { ok: false, status: 400, code: "ACCOUNT_DELETED", error: "该账号已注销，无法重置密码。" }
    }
    if (isAccountDisabled(targetUserId)) {
      return { ok: false, status: 403, code: "ACCOUNT_DISABLED", error: "该账号已被管理员停用，无法重置密码。" }
    }

    const targetUser = db
      .select({ id: userTable.id, email: userTable.email })
      .from(userTable)
      .where(eq(userTable.id, targetUserId))
      .get()
    if (!targetUser) {
      return { ok: false, status: 400, code: "INVALID_TOKEN", error: "密码重置链接无效或已过期。" }
    }

    const currentTime = now()
    const wallCutoffMs = Date.now()
    const oldPasswordHash = getUserCredentialHash(targetUserId)
    const activeSessions = db
      .select({ token: sessionTable.token })
      .from(sessionTable)
      .where(eq(sessionTable.userId, targetUserId))
      .all()
      .map((row) => row.token)
    const activeAdminHashes = adminAuth.listAdminSessionTokenHashesForUser(targetUserId)

    // Write ALL reset revocations to the independent ledger FIRST (atomic, fail-closed).
    const entries = [
      {
        kind: REVOCATION_KIND.TOKEN_CONSUMED,
        subjectHash: ledger.hashSubject(targetUserId),
        credentialHash: ledger.hashCredential(token),
        effectiveAt: currentTime,
        expiresAt: expiresMs,
      },
      {
        kind: REVOCATION_KIND.VERIFICATION_REVOKED,
        subjectHash: ledger.hashSubject(targetUserId),
        credentialHash: ledger.hashCredential(verificationIdentifier),
        effectiveAt: currentTime,
        expiresAt: expiresMs,
      },
      {
        kind: REVOCATION_KIND.USER_SESSIONS_REVOKED_BEFORE,
        subjectHash: ledger.hashSubject(targetUserId),
        credentialHash: "",
        effectiveAt: wallCutoffMs,
      },
      {
        kind: REVOCATION_KIND.ADMIN_SESSIONS_REVOKED_BEFORE,
        subjectHash: ledger.hashSubject(targetUserId),
        credentialHash: "",
        effectiveAt: currentTime,
      },
    ]
    if (oldPasswordHash) {
      entries.push({
        kind: REVOCATION_KIND.PASSWORD_REVOKED,
        subjectHash: ledger.hashSubject(targetUserId),
        credentialHash: ledger.hashCredential(oldPasswordHash),
        effectiveAt: currentTime,
      })
    }
    for (const sessToken of activeSessions) {
      entries.push({
        kind: REVOCATION_KIND.SESSION_REVOKED,
        subjectHash: ledger.hashSubject(targetUserId),
        credentialHash: ledger.hashCredential(sessToken),
        effectiveAt: currentTime,
      })
    }
    for (const adminHash of activeAdminHashes) {
      entries.push({
        kind: REVOCATION_KIND.ADMIN_SESSION_REVOKED,
        subjectHash: ledger.hashSubject(targetUserId),
        credentialHash: ledger.hashCredential(adminHash),
        effectiveAt: currentTime,
      })
    }

    const ledgerHead = ledger.appendEntries(entries)
    db.transaction(
      (tx) => {
        tx.insert(consumedTokens)
          .values({
            tokenHash: sha256Hex(token),
            purpose: "reset-password",
            expiresAt: expiresMs,
            consumedAt: currentTime,
          })
          .onConflictDoNothing()
          .run()
        syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
      },
      { behavior: "immediate" },
    )

    return { ok: true, userId: targetUserId, ledgerHead }
  }

  function recordEmailChangeCompletion({ userId, oldEmail, newEmail = "", keepSessionId = "" }) {
    const currentTime = now()
    const wallCutoffMs = Date.now()
    const normalizedNewEmail = String(newEmail ?? "").trim().toLowerCase()
    const keepStoredSessionToken = keepSessionId ? getSessionStoredToken(keepSessionId) : ""
    const otherSessions = db
      .select({ id: sessionTable.id, token: sessionTable.token })
      .from(sessionTable)
      .where(
        keepSessionId
          ? and(eq(sessionTable.userId, userId), ne(sessionTable.id, keepSessionId))
          : eq(sessionTable.userId, userId),
      )
      .all()
    const adminHashes = adminAuth.listAdminSessionTokenHashesForUser(userId)

    const ledgerHead = ledger.recordEmailRevoked({
      userId,
      oldEmail,
      revokedSessionTokens: otherSessions.map((row) => row.token),
      revokedAdminTokenHashes: adminHashes,
      keepStoredSessionToken,
      effectiveAt: currentTime,
      wallCutoffMs,
    })

    db.transaction(
      (tx) => {
        if (keepSessionId) {
          tx.delete(sessionTable)
            .where(and(eq(sessionTable.userId, userId), ne(sessionTable.id, keepSessionId)))
            .run()
        } else {
          tx.delete(sessionTable).where(eq(sessionTable.userId, userId)).run()
        }
        tx.delete(adminSessions).where(eq(adminSessions.userId, userId)).run()
        if (normalizedNewEmail) {
          const updatedAt = new Date(currentTime)
          tx.update(userTable)
            .set({ pendingEmail: null, updatedAt })
            .where(eq(userTable.id, userId))
            .run()
          tx.update(userTable)
            .set({ pendingEmail: null, updatedAt })
            .where(and(eq(userTable.pendingEmail, normalizedNewEmail), ne(userTable.id, userId)))
            .run()
        }
        syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
      },
      { behavior: "immediate" },
    )

    return otherSessions.length
  }

  function recordSignOutInLedger(userId, sessionId) {
    if (!userId || !sessionId) return null
    const storedToken = getSessionStoredToken(sessionId)
    const adminHashes = adminAuth.listAdminSessionTokenHashesForAuthSession(sessionId)
    const currentTime = now()
    const ledgerHead = ledger.recordSessionsRevoked({
      userId,
      revokedSessionTokens: storedToken ? [storedToken] : [],
      revokedAdminTokenHashes: adminHashes,
      effectiveAt: currentTime,
    })
    db.transaction(
      (tx) => {
        tx.delete(adminSessions).where(eq(adminSessions.authSessionId, sessionId)).run()
        syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
      },
      { behavior: "immediate" },
    )
    return ledgerHead
  }

  async function recordFailedLoginAttemptByUserId(userId) {
    if (!userId) return
    const currentTime = now()
    pruneExpiredFailedLogins(currentTime)
    const key = hashAuditValue(`uid:${userId}`)
    const existingEntry = failedLoginWindows.get(key)
    const timestamps = (existingEntry?.timestamps ?? []).filter(
      (ts) => currentTime - ts < effectiveFailedLoginWindowMs,
    )
    const unalerted = (existingEntry?.unalerted ?? []).filter(
      (ts) => currentTime - ts < effectiveFailedLoginWindowMs,
    )
    timestamps.push(currentTime)
    unalerted.push(currentTime)
    if (timestamps.length > 120) timestamps.splice(0, timestamps.length - 120)

    const shouldAlert = unalerted.length >= FAILED_LOGIN_ALERT_THRESHOLD
    failedLoginWindows.set(key, {
      timestamps,
      unalerted: shouldAlert ? [] : unalerted,
    })

    if (shouldAlert) {
      const count = timestamps.length
      const existing = db
        .select({ id: userTable.id, email: userTable.email, emailVerified: userTable.emailVerified })
        .from(userTable)
        .where(eq(userTable.id, userId))
        .get()
      if (existing && existing.email && existing.emailVerified && !ledger.isAccountDeleted(existing.id)) {
        recordSecurityEvent(existing.id, "failed_login_burst")
        await sendSecurityAlertSafe({
          type: "security-alert",
          to: existing.email,
          subject: "安全提醒：检测到多次登录失败尝试",
          text: "您的账号近期连续出现多次密码错误或异常登录尝试。如非本人操作请及时检查密码安全。",
          meta: { event: "failed_login_burst", attempts: count, windowMs: effectiveFailedLoginWindowMs },
        })
      }
    }
  }

  function clearFailedLoginAttemptsByUserId(userId) {
    if (!userId) return
    pruneExpiredFailedLogins(now())
    failedLoginWindows.delete(hashAuditValue(`uid:${userId}`))
  }

  async function recordFailedLoginAttempt(email) {
    const normalized = String(email ?? "").trim().toLowerCase()
    if (!normalized) return
    const existing = db
      .select({ id: userTable.id })
      .from(userTable)
      .where(eq(userTable.email, normalized))
      .get()
    if (existing?.id) {
      await recordFailedLoginAttemptByUserId(existing.id)
    }
  }

  function clearFailedLoginAttempts(email) {
    const normalized = String(email ?? "").trim().toLowerCase()
    if (!normalized) return
    const existing = db
      .select({ id: userTable.id })
      .from(userTable)
      .where(eq(userTable.email, normalized))
      .get()
    if (existing?.id) {
      clearFailedLoginAttemptsByUserId(existing.id)
    }
  }

  function extractRawSessionTokenFromHeaders(headers) {
    const cookieHeader =
      typeof headers?.get === "function" ? headers.get("cookie") ?? "" : String(headers?.cookie ?? "")
    if (!cookieHeader) return ""
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=")
      if (idx === -1) continue
      const name = part.slice(0, idx).trim()
      if (name !== "better-auth.session_token" && name !== "__Secure-better-auth.session_token") continue
      const rawVal = part.slice(idx + 1).trim()
      let decoded = rawVal
      try {
        decoded = decodeURIComponent(rawVal)
      } catch { /* use raw */ }
      const dotIdx = decoded.indexOf(".")
      return dotIdx === -1 ? decoded : decoded.slice(0, dotIdx)
    }
    return ""
  }

  async function resolveSession(headers, { expectedAccountId = "" } = {}) {
    const expected = typeof expectedAccountId === "string" ? expectedAccountId.trim() : ""
    const result = await auth.api.getSession({
      headers,
      returnHeaders: true,
    })
    const sess = result?.response?.session ?? null
    const usr = result?.response?.user ?? null
    if (!sess || !usr) {
      const rawCookieToken = extractRawSessionTokenFromHeaders(headers)
      const storedCookieToken = rawCookieToken ? toStoredSessionToken(rawCookieToken) : ""
      const deletedViaCookie = storedCookieToken
        ? ledger.isSessionFromDeletedAccount(storedCookieToken)
        : false
      const deletedAccountMatchesExpected = Boolean(
        deletedViaCookie &&
          expected &&
          ledger.isSessionFromDeletedExpectedAccount(storedCookieToken, expected),
      )
      return {
        session: null,
        user: null,
        headers: result?.headers ?? null,
        accountDeleted: deletedViaCookie,
        accountDisabled: false,
        deletedAccountMatchesExpected,
        deletedAccountId: deletedAccountMatchesExpected ? expected : null,
      }
    }

    // Enforce 7-day deletion boundary immediately even before periodic cleanup fires.
    const expiredCheck = await accountDeletion.enforceIfExpired(usr.id)
    if (expiredCheck.expired || ledger.isAccountDeleted(usr.id)) {
      const deletedAccountMatchesExpected = Boolean(expected && expected === usr.id)
      return {
        session: null,
        user: null,
        headers: null,
        accountDeleted: true,
        accountDisabled: false,
        deletedAccountMatchesExpected,
        deletedAccountId: deletedAccountMatchesExpected ? expected : null,
      }
    }

    if (isAccountDisabled(usr.id)) {
      return {
        session: null,
        user: null,
        headers: null,
        accountDeleted: false,
        accountDisabled: true,
        deletedAccountMatchesExpected: false,
        deletedAccountId: null,
      }
    }

    if (usr.email && ledger.isEmailRevoked(usr.id, usr.email)) {
      return {
        session: null,
        user: null,
        headers: null,
        accountDeleted: false,
        accountDisabled: false,
        deletedAccountMatchesExpected: false,
        deletedAccountId: null,
      }
    }

    const storedToken = getSessionStoredToken(sess.id) || (sess.token ? toStoredSessionToken(sess.token) : "")
    const createdAtMs =
      sess.createdAt instanceof Date
        ? sess.createdAt.getTime()
        : Number.isFinite(Date.parse(String(sess.createdAt ?? "")))
          ? Date.parse(String(sess.createdAt))
          : null

    if (ledger.isSessionRevoked(usr.id, storedToken, createdAtMs)) {
      return {
        session: null,
        user: null,
        headers: null,
        accountDeleted: false,
        accountDisabled: false,
        deletedAccountMatchesExpected: false,
        deletedAccountId: null,
      }
    }

    return {
      session: sess,
      user: usr,
      headers: result?.headers ?? null,
      accountDeleted: false,
      accountDisabled: false,
      deletedAccountMatchesExpected: false,
      deletedAccountId: null,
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

    const target = db
      .select({ id: sessionTable.id, token: sessionTable.token })
      .from(sessionTable)
      .where(condition)
      .get()
    if (!target) return { revoked: false, revokedSessionId: null }

    const currentTime = now()
    const adminHashes = adminAuth.listAdminSessionTokenHashesForAuthSession(target.id)
    const ledgerHead = ledger.recordSessionsRevoked({
      userId,
      revokedSessionTokens: [target.token],
      revokedAdminTokenHashes: adminHashes,
      effectiveAt: currentTime,
    })

    const deleted = db.transaction(
      (tx) => {
        tx.delete(adminSessions).where(eq(adminSessions.authSessionId, target.id)).run()
        const removed = tx
          .delete(sessionTable)
          .where(and(eq(sessionTable.userId, userId), eq(sessionTable.id, target.id)))
          .returning({ id: sessionTable.id })
          .get()
        syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
        return removed
      },
      { behavior: "immediate" },
    )

    if (!deleted) return { revoked: false, revokedSessionId: null }
    return { revoked: true, revokedSessionId: deleted.id }
  }

  function revokeOtherSessions(userId, currentSessionId) {
    const currentTime = now()
    const wallCutoffMs = Date.now()
    const keepStoredSessionToken = currentSessionId ? getSessionStoredToken(currentSessionId) : ""
    const others = db
      .select({ id: sessionTable.id, token: sessionTable.token })
      .from(sessionTable)
      .where(
        currentSessionId
          ? and(eq(sessionTable.userId, userId), ne(sessionTable.id, currentSessionId))
          : eq(sessionTable.userId, userId),
      )
      .all()

    const adminHashes = []
    for (const row of others) {
      adminHashes.push(...adminAuth.listAdminSessionTokenHashesForAuthSession(row.id))
    }

    const ledgerHead = ledger.recordSessionsRevoked({
      userId,
      revokedSessionTokens: others.map((row) => row.token),
      revokedAdminTokenHashes: adminHashes,
      includeWatermark: true,
      keepStoredSessionToken,
      effectiveAt: currentTime,
      wallCutoffMs,
    })

    return db.transaction(
      (tx) => {
        for (const row of others) {
          tx.delete(adminSessions).where(eq(adminSessions.authSessionId, row.id)).run()
        }
        const removed = tx
          .delete(sessionTable)
          .where(
            currentSessionId
              ? and(eq(sessionTable.userId, userId), ne(sessionTable.id, currentSessionId))
              : eq(sessionTable.userId, userId),
          )
          .returning({ id: sessionTable.id })
          .all()
        syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
        return removed.length
      },
      { behavior: "immediate" },
    )
  }

  function revokeAllSessions(userId) {
    const currentTime = now()
    const wallCutoffMs = Date.now()
    const allRows = db
      .select({ id: sessionTable.id, token: sessionTable.token })
      .from(sessionTable)
      .where(eq(sessionTable.userId, userId))
      .all()
    const adminHashes = adminAuth.listAdminSessionTokenHashesForUser(userId)

    const ledgerHead = ledger.recordSessionsRevoked({
      userId,
      revokedSessionTokens: allRows.map((row) => row.token),
      revokedAdminTokenHashes: adminHashes,
      includeWatermark: true,
      revokeAdminWatermark: true,
      effectiveAt: currentTime,
      wallCutoffMs,
    })

    return db.transaction(
      (tx) => {
        tx.delete(adminSessions).where(eq(adminSessions.userId, userId)).run()
        const removed = tx
          .delete(sessionTable)
          .where(eq(sessionTable.userId, userId))
          .returning({ id: sessionTable.id })
          .all()
        syncMainDbLedgerStateTx(tx, ledgerHead, currentTime)
        return removed.length
      },
      { behavior: "immediate" },
    )
  }

  return {
    auth,
    config: authConfig,
    invites,
    mailer: effectiveMailer,
    rateLimiter,
    adminAuth,
    ledger,
    accountDeletion,
    replayState,
    signupContextStorage,
    signInContextStorage,
    mailErrorStorage,
    sendSecurityAlertSafe,
    sendBindVerificationEmail,
    setUsernameOnce,
    bindPendingEmail,
    completeBindEmailVerification,
    isUserEmailAlreadyVerified,
    establishSessionForVerifiedUser,
    toStoredSessionToken,
    getRegistrationMode,
    isAccountDisabled,
    isTokenConsumed,
    consumeToken,
    getUserCredentialHash,
    getSessionStoredToken,
    verifyUserPassword,
    inspectVerificationJwt,
    checkAccountAllowedByUser,
    checkAccountAllowedByEmail,
    checkUserAllowedByEmailForReset,
    recordPasswordChangeInLedger,
    preparePasswordResetRevocation,
    recordEmailChangeCompletion,
    recordSignOutInLedger,
    recordSecurityEvent,
    recordFailedLoginAttempt,
    recordFailedLoginAttemptByUserId,
    clearFailedLoginAttempts,
    clearFailedLoginAttemptsByUserId,
    pruneExpiredFailedLogins: (force = true) => pruneExpiredFailedLogins(now(), { force }),
    getFailedLoginWindowStats: () => ({
      trackedUsers: failedLoginWindows.size,
      windowMs: effectiveFailedLoginWindowMs,
      threshold: FAILED_LOGIN_ALERT_THRESHOLD,
    }),
    resolveSession,
    listUserSessions,
    revokeSingleSession,
    revokeOtherSessions,
    revokeAllSessions,
    replayRevocationLedger() {
      replayState = verifyAndReplayRevocationLedger({ db, ledger, now })
      return replayState
    },
    close() {
      ownedLedger?.close()
    },
  }
}
