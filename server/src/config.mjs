import path from "node:path"
import { fileURLToPath } from "node:url"

export const DEFAULT_HOST = "127.0.0.1"
export const DEFAULT_PORT = 3001
export const DEFAULT_BUSY_TIMEOUT_MS = 5000
export const DEFAULT_SESSION_EXPIRES_IN_SECONDS = 30 * 24 * 60 * 60
export const DEFAULT_SESSION_UPDATE_AGE_SECONDS = 24 * 60 * 60
export const DEFAULT_PASSWORD_RESET_TTL_SECONDS = 15 * 60
export const DEFAULT_EMAIL_VERIFICATION_TTL_SECONDS = 30 * 60
export const DEFAULT_ADMIN_SESSION_TTL_SECONDS = 15 * 60
export const SERVER_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
export const DEFAULT_DB_PATH = path.join(SERVER_ROOT, "data", "tt-tactics.sqlite")

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])
const LOOPBACK_URL_HOSTNAMES = new Set(["127.0.0.1", "::1", "[::1]", "localhost"])
const REGISTRATION_MODES = new Set(["invite-only", "closed", "open"])
const FORBIDDEN_SECRET_PATTERNS = [
  /^better-auth-secret/i,
  /^changeme/i,
  /^default[-_ ]?secret/i,
  /^secret$/i,
  /^password$/i,
  /^(.)\1+$/,
]

function parseBoundedInt(raw, fallback, { min, max, label }) {
  if (raw === undefined || String(raw).trim() === "") return fallback
  const normalized = String(raw).trim()
  if (!/^\d+$/.test(normalized)) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  const parsed = Number(normalized)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`)
  }
  return parsed
}

export function isLoopbackOrigin(originValue) {
  try {
    const parsed = new URL(originValue)
    if (parsed.protocol !== "http:") return false
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return false
    if (parsed.username || parsed.password) return false
    return LOOPBACK_URL_HOSTNAMES.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

export function resolveAuthConfig(env = process.env, { host = DEFAULT_HOST, port = DEFAULT_PORT } = {}) {
  const rawSecret = env.AUTH_SECRET ?? env.BETTER_AUTH_SECRET
  const secret = rawSecret !== undefined ? String(rawSecret).trim() : ""

  if (!secret) {
    return {
      enabled: false,
      secret: null,
      appOrigin: null,
      registrationMode: "invite-only",
      adminUserIds: new Set(),
      sessionExpiresInSeconds: DEFAULT_SESSION_EXPIRES_IN_SECONDS,
      sessionUpdateAgeSeconds: DEFAULT_SESSION_UPDATE_AGE_SECONDS,
      passwordResetTtlSeconds: DEFAULT_PASSWORD_RESET_TTL_SECONDS,
      emailVerificationTtlSeconds: DEFAULT_EMAIL_VERIFICATION_TTL_SECONDS,
      adminSessionTtlSeconds: DEFAULT_ADMIN_SESSION_TTL_SECONDS,
    }
  }

  const nodeEnv = String(env.NODE_ENV ?? "").trim().toLowerCase()
  if (nodeEnv === "production") {
    throw new Error("Local mock authentication cannot be enabled when NODE_ENV=production.")
  }

  if (secret.length < 32 || FORBIDDEN_SECRET_PATTERNS.some((pattern) => pattern.test(secret))) {
    throw new Error("AUTH_SECRET must be at least 32 characters and must not use a weak or placeholder value.")
  }

  const displayHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  const rawOrigin = env.APP_ORIGIN ?? env.BETTER_AUTH_URL
  const appOrigin =
    rawOrigin !== undefined && String(rawOrigin).trim() !== ""
      ? String(rawOrigin).trim().replace(/\/+$/, "")
      : `http://${displayHost}:${port}`

  if (!isLoopbackOrigin(appOrigin)) {
    throw new Error("APP_ORIGIN must be a local loopback http:// origin while Batch 3 local mock auth is active.")
  }

  const registrationMode = String(env.AUTH_REGISTRATION_MODE ?? "invite-only").trim().toLowerCase()
  if (!REGISTRATION_MODES.has(registrationMode)) {
    throw new Error("AUTH_REGISTRATION_MODE must be one of: invite-only, closed, open.")
  }

  const adminUserIds = new Set(
    String(env.ADMIN_USER_IDS ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  )

  const sessionExpiresInSeconds = parseBoundedInt(
    env.SESSION_EXPIRES_IN_SECONDS,
    DEFAULT_SESSION_EXPIRES_IN_SECONDS,
    { min: 300, max: 30 * 24 * 60 * 60, label: "SESSION_EXPIRES_IN_SECONDS" },
  )
  const sessionUpdateAgeSeconds = parseBoundedInt(
    env.SESSION_UPDATE_AGE_SECONDS,
    DEFAULT_SESSION_UPDATE_AGE_SECONDS,
    { min: 1, max: sessionExpiresInSeconds, label: "SESSION_UPDATE_AGE_SECONDS" },
  )
  const passwordResetTtlSeconds = parseBoundedInt(
    env.PASSWORD_RESET_TTL_SECONDS,
    DEFAULT_PASSWORD_RESET_TTL_SECONDS,
    { min: 60, max: 1800, label: "PASSWORD_RESET_TTL_SECONDS" },
  )
  const emailVerificationTtlSeconds = parseBoundedInt(
    env.EMAIL_VERIFICATION_TTL_SECONDS,
    DEFAULT_EMAIL_VERIFICATION_TTL_SECONDS,
    { min: 60, max: 3600, label: "EMAIL_VERIFICATION_TTL_SECONDS" },
  )
  const adminSessionTtlSeconds = parseBoundedInt(
    env.ADMIN_SESSION_TTL_SECONDS,
    DEFAULT_ADMIN_SESSION_TTL_SECONDS,
    { min: 60, max: 1800, label: "ADMIN_SESSION_TTL_SECONDS" },
  )

  return {
    enabled: true,
    secret,
    appOrigin,
    registrationMode,
    adminUserIds,
    sessionExpiresInSeconds,
    sessionUpdateAgeSeconds,
    passwordResetTtlSeconds,
    emailVerificationTtlSeconds,
    adminSessionTtlSeconds,
  }
}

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
