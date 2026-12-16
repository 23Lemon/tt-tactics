import { serve } from "@hono/node-server"
import { fileURLToPath } from "node:url"
import { createApp } from "./app.mjs"
import { resolveServerConfig } from "./config.mjs"
import { openDatabase } from "./db/client.mjs"

export function startServer(options = {}) {
  const env = {
    HOST: options.host ?? process.env.HOST,
    PORT: options.port !== undefined ? String(options.port) : process.env.PORT,
    DB_PATH: options.dbPath ?? process.env.DB_PATH,
    DB_BUSY_TIMEOUT_MS:
      options.busyTimeoutMs !== undefined
        ? String(options.busyTimeoutMs)
        : process.env.DB_BUSY_TIMEOUT_MS,
  }
  const { host, port, dbPath, busyTimeoutMs } = resolveServerConfig(env)

  let ownedDatabase = null
  let app = options.app
  if (!app) {
    if (options.db) {
      app = createApp({
        db: options.db,
        getAuthenticatedUser: options.getAuthenticatedUser,
        now: options.now,
      })
    } else {
      ownedDatabase = openDatabase({ dbPath, busyTimeoutMs })
      app = createApp({
        db: ownedDatabase.db,
        getAuthenticatedUser: options.getAuthenticatedUser,
        now: options.now,
      })
    }
  }

  return new Promise((resolve, reject) => {
    const server = serve(
      {
        fetch: app.fetch,
        hostname: host,
        port,
      },
      (info) => {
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
          dbPath: ownedDatabase?.dbPath ?? null,
          close,
        })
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
