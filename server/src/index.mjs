import { serve } from "@hono/node-server"
import { fileURLToPath } from "node:url"
import { createApp } from "./app.mjs"
import { createAuthService } from "./auth.mjs"
import { resolveAuthConfig, resolveServerConfig } from "./config.mjs"
import { openDatabase } from "./db/client.mjs"

export function startServer(options = {}) {
  const env = {
    NODE_ENV: options.nodeEnv ?? process.env.NODE_ENV,
    HOST: options.host ?? process.env.HOST,
    PORT: options.port !== undefined ? String(options.port) : process.env.PORT,
    DB_PATH: options.dbPath ?? process.env.DB_PATH,
    DB_BUSY_TIMEOUT_MS:
      options.busyTimeoutMs !== undefined
        ? String(options.busyTimeoutMs)
        : process.env.DB_BUSY_TIMEOUT_MS,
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
  }
  const { host, port, dbPath, busyTimeoutMs } = resolveServerConfig(env)
  const initialAuthConfig = options.authConfig ?? resolveAuthConfig(env, { host, port })

  let ownedDatabase = null
  const db =
    options.db ??
    (() => {
      ownedDatabase = openDatabase({ dbPath, busyTimeoutMs })
      return ownedDatabase.db
    })()

  let activeApp = options.app ?? null
  let activeAuthService = options.auth ?? null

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
      (info) => {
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
                rateLimits: options.rateLimits,
                now: options.now,
                onLog: options.onAuthLog,
              })
            }

            activeApp = createApp({
              db,
              auth: activeAuthService,
              getAuthenticatedUser: options.getAuthenticatedUser,
              now: options.now,
            })
          }

          const close = () =>
            new Promise((done, fail) => {
              server.close((error) => {
                ownedDatabase?.close()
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
            authService: activeAuthService,
            close,
          })
        } catch (error) {
          server.close(() => {
            ownedDatabase?.close()
            reject(error)
          })
        }
      },
    )

    server.once("error", (error) => {
      ownedDatabase?.close()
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
  const running = await startServer()
  console.log(`Listening on ${formatListenUrl(running.host, running.port)}`)

  const shutdown = async () => {
    await running.close()
    process.exit(0)
  }

  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
}
