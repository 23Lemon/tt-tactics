import path from "node:path"
import { fileURLToPath } from "node:url"

export const DEFAULT_HOST = "127.0.0.1"
export const DEFAULT_PORT = 3001
export const DEFAULT_BUSY_TIMEOUT_MS = 5000
export const SERVER_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
export const DEFAULT_DB_PATH = path.join(SERVER_ROOT, "data", "tt-tactics.sqlite")

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])

export function resolveServerConfig(env = process.env) {
  const host = String(env.HOST ?? DEFAULT_HOST).trim()
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error("Server host must be a loopback address (127.0.0.1, ::1, or localhost).")
  }

  let port = DEFAULT_PORT
  const rawPort = env.PORT
  if (rawPort !== undefined && String(rawPort).trim() !== "") {
    const normalizedPort = String(rawPort).trim()
    if (!/^\d+$/.test(normalizedPort)) {
      throw new Error("Server port must be an integer between 0 and 65535.")
    }
    const parsedPort = Number(normalizedPort)
    if (!Number.isSafeInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      throw new Error("Server port must be an integer between 0 and 65535.")
    }
    port = parsedPort
  }

  let dbPath = DEFAULT_DB_PATH
  const rawDbPath = env.DB_PATH
  if (rawDbPath !== undefined && String(rawDbPath).trim() !== "") {
    const trimmedPath = String(rawDbPath).trim()
    if (trimmedPath === ":memory:") {
      throw new Error("Database path must be a file path for WAL persistence.")
    }
    dbPath = path.resolve(trimmedPath)
  }

  let busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS
  const rawBusyTimeout = env.DB_BUSY_TIMEOUT_MS
  if (rawBusyTimeout !== undefined && String(rawBusyTimeout).trim() !== "") {
    const normalizedTimeout = String(rawBusyTimeout).trim()
    if (!/^\d+$/.test(normalizedTimeout)) {
      throw new Error("Database busy timeout must be an integer between 100 and 60000 ms.")
    }
    const parsedTimeout = Number(normalizedTimeout)
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout < 100 || parsedTimeout > 60_000) {
      throw new Error("Database busy timeout must be an integer between 100 and 60000 ms.")
    }
    busyTimeoutMs = parsedTimeout
  }

  return { host, port, dbPath, busyTimeoutMs }
}
