import { serve } from "@hono/node-server"
import { fileURLToPath } from "node:url"
import { createApp } from "./app.mjs"
import { resolveServerConfig } from "./config.mjs"

export function startServer(options = {}) {
  const env = {
    HOST: options.host ?? process.env.HOST,
    PORT: options.port !== undefined ? String(options.port) : process.env.PORT,
  }
  const { host, port } = resolveServerConfig(env)
  const app = options.app ?? createApp()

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
              if (error) fail(error)
              else done()
            })
          })
        resolve({
          server,
          host: info.address,
          port: info.port,
          close,
        })
      },
    )

    server.once("error", reject)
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
