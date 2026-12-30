import { serve } from "@hono/node-server"
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { createApp } from "./app.mjs"
import { createAuthService } from "./auth.mjs"
import { resolveAuthConfig, resolveServerConfig, tightenProcessUmask } from "./config.mjs"
import { openDatabase } from "./db/client.mjs"
import {
  RevocationLedgerError,
  deriveSiblingLedgerPath,
  mustRequireExistingRevocationLedger,
  openRevocationLedger,
  verifyAndReplayRevocationLedger,
} from "./revocation-ledger.mjs"

export function startServer(options = {}) {
  tightenProcessUmask()
  const env = {
    NODE_ENV: options.nodeEnv ?? process.env.NODE_ENV,
    APP_RUNTIME_MODE: options.runtimeMode ?? process.env.APP_RUNTIME_MODE,
    ENABLE_PRODUCTION_RUNTIME:
      options.enableProductionRuntime !== undefined
        ? String(Boolean(options.enableProductionRuntime))
        : process.env.ENABLE_PRODUCTION_RUNTIME,
    TRUST_PROXY: options.trustProxy ?? process.env.TRUST_PROXY,
    HOST: options.host ?? process.env.HOST,
    PORT: options.port !== undefined ? String(options.port) : process.env.PORT,
    DB_PATH: options.dbPath ?? process.env.DB_PATH,
    DB_BUSY_TIMEOUT_MS:
      options.busyTimeoutMs !== undefined
        ? String(options.busyTimeoutMs)
        : process.env.DB_BUSY_TIMEOUT_MS,
    REVOCATION_LEDGER_PATH: options.revocationLedgerPath ?? process.env.REVOCATION_LEDGER_PATH,
    REVOCATION_LEDGER_REQUIRE_EXISTING:
      options.requireExistingRevocationLedger !== undefined
        ? String(Boolean(options.requireExistingRevocationLedger))
        : process.env.REVOCATION_LEDGER_REQUIRE_EXISTING,
    REVOCATION_LEDGER_ALLOW_BOOTSTRAP:
      options.allowRevocationLedgerBootstrap !== undefined
        ? String(Boolean(options.allowRevocationLedgerBootstrap))
        : process.env.REVOCATION_LEDGER_ALLOW_BOOTSTRAP,
    TRASH_RETENTION_SECONDS:
      options.trashRetentionSeconds !== undefined
        ? String(options.trashRetentionSeconds)
        : process.env.TRASH_RETENTION_SECONDS,
    ACCOUNT_DELETION_GRACE_SECONDS:
      options.accountDeletionGraceSeconds !== undefined
        ? String(options.accountDeletionGraceSeconds)
        : process.env.ACCOUNT_DELETION_GRACE_SECONDS,
    CLEANUP_INTERVAL_MS:
      options.cleanupIntervalMs !== undefined
        ? String(options.cleanupIntervalMs)
        : process.env.CLEANUP_INTERVAL_MS,
    AUTH_SECRET: options.authSecret ?? process.env.AUTH_SECRET,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    APP_ORIGIN: options.appOrigin ?? process.env.APP_ORIGIN,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    AUTH_REGISTRATION_MODE: options.registrationMode ?? process.env.AUTH_REGISTRATION_MODE,
    ADMIN_USER_IDS:
      options.adminUserIds !== undefined
        ? Array.from(options.adminUserIds).join(",")
        : process.env.ADMIN_USER_IDS,
    SESSION_EXPIRES_IN_SECONDS:
      options.sessionExpiresInSeconds !== undefined
        ? String(options.sessionExpiresInSeconds)
        : process.env.SESSION_EXPIRES_IN_SECONDS,
    SESSION_UPDATE_AGE_SECONDS:
      options.sessionUpdateAgeSeconds !== undefined
        ? String(options.sessionUpdateAgeSeconds)
        : process.env.SESSION_UPDATE_AGE_SECONDS,
    PASSWORD_RESET_TTL_SECONDS:
      options.passwordResetTtlSeconds !== undefined
        ? String(options.passwordResetTtlSeconds)
        : process.env.PASSWORD_RESET_TTL_SECONDS,
    EMAIL_VERIFICATION_TTL_SECONDS:
      options.emailVerificationTtlSeconds !== undefined
        ? String(options.emailVerificationTtlSeconds)
        : process.env.EMAIL_VERIFICATION_TTL_SECONDS,
    ADMIN_SESSION_TTL_SECONDS:
      options.adminSessionTtlSeconds !== undefined
        ? String(options.adminSessionTtlSeconds)
        : process.env.ADMIN_SESSION_TTL_SECONDS,
    MAIL_PROVIDER: options.mailProvider ?? process.env.MAIL_PROVIDER,
    MAIL_BRAND_NAME: options.mailBrandName ?? process.env.MAIL_BRAND_NAME,
    MAIL_SITE_URL: options.mailSiteUrl ?? process.env.MAIL_SITE_URL,
    MAIL_FROM: options.mailFrom ?? process.env.MAIL_FROM,
    MAIL_REPLY_TO: options.mailReplyTo ?? process.env.MAIL_REPLY_TO,
    RESEND_API_KEY: options.resendApiKey ?? process.env.RESEND_API_KEY,
    RESEND_API_BASE_URL: options.resendApiBaseUrl ?? process.env.RESEND_API_BASE_URL,
    MAIL_DAILY_LIMIT:
      options.mailDailyLimit !== undefined ? String(options.mailDailyLimit) : process.env.MAIL_DAILY_LIMIT,
    MAIL_MONTHLY_LIMIT:
      options.mailMonthlyLimit !== undefined ? String(options.mailMonthlyLimit) : process.env.MAIL_MONTHLY_LIMIT,
    MAIL_TIMEOUT_MS:
      options.mailTimeoutMs !== undefined ? String(options.mailTimeoutMs) : process.env.MAIL_TIMEOUT_MS,
    MAIL_MAX_RETRIES:
      options.mailMaxRetries !== undefined ? String(options.mailMaxRetries) : process.env.MAIL_MAX_RETRIES,
    RATE_LIMIT_SIGNUP_IP_WINDOW_SECONDS:
      options.signUpRateLimitIpWindowSeconds !== undefined
        ? String(options.signUpRateLimitIpWindowSeconds)
        : process.env.RATE_LIMIT_SIGNUP_IP_WINDOW_SECONDS,
    RATE_LIMIT_SIGNUP_IP_MAX:
      options.signUpRateLimitIpMax !== undefined
        ? String(options.signUpRateLimitIpMax)
        : process.env.RATE_LIMIT_SIGNUP_IP_MAX,
    RATE_LIMIT_SIGNUP_GLOBAL_WINDOW_SECONDS:
      options.signUpRateLimitGlobalWindowSeconds !== undefined
        ? String(options.signUpRateLimitGlobalWindowSeconds)
        : process.env.RATE_LIMIT_SIGNUP_GLOBAL_WINDOW_SECONDS,
    RATE_LIMIT_SIGNUP_GLOBAL_MAX:
      options.signUpRateLimitGlobalMax !== undefined
        ? String(options.signUpRateLimitGlobalMax)
        : process.env.RATE_LIMIT_SIGNUP_GLOBAL_MAX,
    BACKUP_STATUS_PATH: options.backupStatusPath ?? process.env.BACKUP_STATUS_PATH,
    BACKUP_DIR: options.backupDir ?? process.env.BACKUP_DIR,
  }
  const {
    host,
    port,
    dbPath,
    busyTimeoutMs,
    revocationLedgerPath,
    trashRetentionSeconds,
    cleanupIntervalMs,
    backupStatusPath,
    backupDir,
  } = resolveServerConfig(env)
  const initialAuthConfig = options.authConfig ?? resolveAuthConfig(env, { host, port, dbPath })
  const nowFn = options.now ?? (() => Date.now())

  let ownedDatabase = null
  const db =
    options.db ??
    (() => {
      ownedDatabase = openDatabase({ dbPath, busyTimeoutMs })
      return ownedDatabase.db
    })()

  // Fail-closed pre-bind gate: when auth is enabled, verify & replay the independent
  // revocation ledger BEFORE binding any socket or opening service access!
  let ownedLedger = null
  let preVerifiedLedger = options.revocationLedger ?? null
  let initialReplayState = null

  if (!options.auth && !options.app && initialAuthConfig?.enabled) {
    try {
      if (!preVerifiedLedger) {
        const effectiveDbPath =
          ownedDatabase?.dbPath ??
          (typeof db?.$client?.name === "string" && db.$client.name && db.$client.name !== ":memory:"
            ? db.$client.name
            : dbPath)
        const ledgerTarget =
          initialAuthConfig.revocationLedgerPath ??
          (options.db && !options.dbPath && !process.env.DB_PATH && !process.env.REVOCATION_LEDGER_PATH
            ? deriveSiblingLedgerPath(effectiveDbPath)
            : revocationLedgerPath)
        const mustExist = mustRequireExistingRevocationLedger(db, initialAuthConfig)
        if (mustExist && !fs.existsSync(ledgerTarget)) {
          throw new RevocationLedgerError(
            "LEDGER_MISSING",
            "未找到独立持久撤销记录文件（生产强制校验或主库已存在数据，禁止静默重建），拒绝开放访问。",
          )
        }
        ownedLedger = openRevocationLedger({
          ledgerPath: ledgerTarget,
          dbPath: effectiveDbPath,
          secret: initialAuthConfig.secret,
          busyTimeoutMs,
          requireExisting: mustExist,
          now: nowFn,
        })
        preVerifiedLedger = ownedLedger
      }
      initialReplayState = verifyAndReplayRevocationLedger({
        db,
        ledger: preVerifiedLedger,
        now: nowFn,
      })
    } catch (error) {
      ownedLedger?.close()
      ownedDatabase?.close()
      return Promise.reject(error)
    }
  }

  let activeApp = options.app ?? null
  let activeAuthService = options.auth ?? null
  let cleanupTimer = null

  const stopResources = () => {
    if (cleanupTimer !== null) {
      clearInterval(cleanupTimer)
      cleanupTimer = null
    }
    if (!options.auth) {
      activeAuthService?.close?.()
    }
    ownedLedger?.close()
    ownedDatabase?.close()
  }

  return new Promise((resolve, reject) => {
    const server = serve(
      {
        fetch: (request, serverEnv) => {
          if (!activeApp) {
            return new Response(JSON.stringify({ error: "Service Initializing" }), {
              status: 503,
              headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
            })
          }
          return activeApp.fetch(request, serverEnv)
        },
        hostname: host,
        port,
      },
      async (info) => {
        try {
          if (!activeApp) {
            let finalAuthConfig = initialAuthConfig
            if (
              initialAuthConfig?.enabled &&
              !options.appOrigin &&
              !process.env.APP_ORIGIN &&
              !process.env.BETTER_AUTH_URL &&
              port === 0
            ) {
              finalAuthConfig = {
                ...initialAuthConfig,
                appOrigin: formatListenUrl(host, info.port),
              }
            }

            if (!activeAuthService && finalAuthConfig?.enabled) {
              activeAuthService = createAuthService({
                db,
                authConfig: finalAuthConfig,
                mailer: options.mailer,
                mailFetch: options.mailFetch,
                mailSleep: options.mailSleep,
                rateLimits: options.rateLimits,
                now: nowFn,
                onLog: options.onAuthLog,
                revocationLedger: preVerifiedLedger,
                skipInitialReplay: Boolean(initialReplayState),
              })
            }

            const builtApp = createApp({
              db,
              auth: activeAuthService,
              getAuthenticatedUser: options.getAuthenticatedUser,
              now: nowFn,
              onAuthLog: options.onAuthLog,
              trashRetentionMs: trashRetentionSeconds * 1000,
              backupStatusPath,
              backupDir,
            })

            // Run initial expired trash & expired deletion maintenance BEFORE opening traffic.
            await builtApp.runMaintenance()
            activeApp = builtApp

            if (cleanupIntervalMs > 0) {
              cleanupTimer = setInterval(() => {
                void activeApp?.runMaintenance?.().catch(() => {})
              }, cleanupIntervalMs)
              if (typeof cleanupTimer.unref === "function") {
                cleanupTimer.unref()
              }
            }
          }

          const close = () =>
            new Promise((done, fail) => {
              server.close((error) => {
                stopResources()
                if (error) fail(error)
                else done()
              })
            })

          resolve({
            server,
            host: info.address,
            port: info.port,
            origin: formatListenUrl(host, info.port),
            dbPath: ownedDatabase?.dbPath ?? null,
            revocationLedgerPath: preVerifiedLedger?.ledgerPath ?? activeAuthService?.ledger?.ledgerPath ?? null,
            replayState: initialReplayState ?? activeAuthService?.replayState ?? null,
            authService: activeAuthService,
            runMaintenance: () => activeApp.runMaintenance(),
            close,
          })
        } catch (error) {
          server.close(() => {
            stopResources()
            reject(error)
          })
        }
      },
    )

    server.once("error", (error) => {
      stopResources()
      reject(error)
    })
  })
}

export function formatListenUrl(host, port) {
  const displayHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  return `http://${displayHost}:${port}`
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1]

if (isDirectEntry) {
  tightenProcessUmask()
  const running = await startServer()
  console.log(`Listening on ${formatListenUrl(running.host, running.port)}`)

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    try {
      await running.close()
      process.exit(0)
    } catch {
      process.exit(1)
    }
  }

  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
}
