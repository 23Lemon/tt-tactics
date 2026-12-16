export const DEFAULT_HOST = "127.0.0.1"
export const DEFAULT_PORT = 3001

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])

export function resolveServerConfig(env = process.env) {
  const host = String(env.HOST ?? DEFAULT_HOST).trim()
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error("Server host must be a loopback address (127.0.0.1, ::1, or localhost).")
  }

  const rawPort = env.PORT
  if (rawPort === undefined || String(rawPort).trim() === "") {
    return { host, port: DEFAULT_PORT }
  }

  const normalizedPort = String(rawPort).trim()
  if (!/^\d+$/.test(normalizedPort)) {
    throw new Error("Server port must be an integer between 0 and 65535.")
  }

  const port = Number(normalizedPort)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error("Server port must be an integer between 0 and 65535.")
  }

  return { host, port }
}
