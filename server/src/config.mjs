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
export const DEFAULT_TRASH_RETENTION_SECONDS = 30 * 24 * 60 * 60
export const DEFAULT_DELETION_GRACE_SECONDS = 7 * 24 * 60 * 60
export const DEFAULT_CLEANUP_INTERVAL_MS = 15 * 60 * 1000
export const SERVER_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
export const DEFAULT_DB_PATH = path.join(SERVER_ROOT, "data", "tt-tactics.sqlite")
export const DEFAULT_REVOCATION_LEDGER_PATH = path.join(SERVER_ROOT, "data", "revocation-ledger.sqlite")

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
      trashRetentionSeconds: DEFAULT_TRASH_RETENTION_SECONDS,
      accountDeletionGraceSeconds: DEFAULT_DELETION_GRACE_SECONDS,
      cleanupIntervalMs: DEFAULT_CLEANUP_INTERVAL_MS,
      revocationLedgerPath: null,
      requireExistingRevocationLedger: false,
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
  const trashRetentionSeconds = parseBoundedInt(
    env.TRASH_RETENTION_SECONDS,
    DEFAULT_TRASH_RETENTION_SECONDS,
    { min: 60, max: 365 * 24 * 60 * 60, label: "TRASH_RETENTION_SECONDS" },
  )
  const accountDeletionGraceSeconds = parseBoundedInt(
    env.ACCOUNT_DELETION_GRACE_SECONDS,
    DEFAULT_DELETION_GRACE_SECONDS,
    { min: 60, max: 90 * 24 * 60 * 60, label: "ACCOUNT_DELETION_GRACE_SECONDS" },
  )
  const cleanupIntervalMs = parseBoundedInt(
    env.CLEANUP_INTERVAL_MS,
    DEFAULT_CLEANUP_INTERVAL_MS,
    { min: 0, max: 24 * 60 * 60 * 1000, label: "CLEANUP_INTERVAL_MS" },
  )

  let revocationLedgerPath = null
  const rawLedgerPath = env.REVOCATION_LEDGER_PATH
  if (rawLedgerPath !== undefined && String(rawLedgerPath).trim() !== "") {
    const trimmedLedger = String(rawLedgerPath).trim()
    if (trimmedLedger === ":memory:") {
      throw new Error("REVOCATION_LEDGER_PATH must be a persistent file path.")
    }
    revocationLedgerPath = path.resolve(trimmedLedger)
  }

  const requireExistingRevocationLedger =
    String(env.REVOCATION_LEDGER_REQUIRE_EXISTING ?? "").trim().toLowerCase() === "true"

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
    trashRetentionSeconds,
    accountDeletionGraceSeconds,
    cleanupIntervalMs,
    revocationLedgerPath,
    requireExistingRevocationLedger,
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

  const trashRetentionSeconds = parseBoundedInt(
    env.TRASH_RETENTION_SECONDS,
    DEFAULT_TRASH_RETENTION_SECONDS,
    { min: 60, max: 365 * 24 * 60 * 60, label: "TRASH_RETENTION_SECONDS" },
  )
  const accountDeletionGraceSeconds = parseBoundedInt(
    env.ACCOUNT_DELETION_GRACE_SECONDS,
    DEFAULT_DELETION_GRACE_SECONDS,
    { min: 60, max: 90 * 24 * 60 * 60, label: "ACCOUNT_DELETION_GRACE_SECONDS" },
  )
  const cleanupIntervalMs = parseBoundedInt(
    env.CLEANUP_INTERVAL_MS,
    DEFAULT_CLEANUP_INTERVAL_MS,
    { min: 0, max: 24 * 60 * 60 * 1000, label: "CLEANUP_INTERVAL_MS" },
  )

  let revocationLedgerPath = DEFAULT_REVOCATION_LEDGER_PATH
  const rawLedgerPath = env.REVOCATION_LEDGER_PATH
  if (rawLedgerPath !== undefined && String(rawLedgerPath).trim() !== "") {
    const trimmedLedger = String(rawLedgerPath).trim()
    if (trimmedLedger === ":memory:") {
      throw new Error("REVOCATION_LEDGER_PATH must be a persistent file path.")
    }
    revocationLedgerPath = path.resolve(trimmedLedger)
  } else if (rawDbPath !== undefined && String(rawDbPath).trim() !== "") {
    const parsedDb = path.parse(dbPath)
    revocationLedgerPath = path.join(parsedDb.dir, `${parsedDb.name}.revocations.sqlite`)
  }
  if (path.resolve(revocationLedgerPath) === path.resolve(dbPath)) {
    throw new Error("REVOCATION_LEDGER_PATH must be independent from DB_PATH.")
  }

  let backupStatusPath = null
  if (env.BACKUP_STATUS_PATH !== undefined && String(env.BACKUP_STATUS_PATH).trim() !== "") {
    backupStatusPath = path.resolve(String(env.BACKUP_STATUS_PATH).trim())
  }
  let backupDir = null
  if (env.BACKUP_DIR !== undefined && String(env.BACKUP_DIR).trim() !== "") {
    backupDir = path.resolve(String(env.BACKUP_DIR).trim())
  }

  return {
    host,
    port,
    dbPath,
    busyTimeoutMs,
    revocationLedgerPath,
    trashRetentionSeconds,
    accountDeletionGraceSeconds,
    cleanupIntervalMs,
    backupStatusPath,
    backupDir,
  }
}
