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

export const RUNTIME_MODES = Object.freeze(["development", "closed-test", "production"])
export const DEFAULT_RUNTIME_MODE = "development"
export const TRUST_PROXY_MODES = Object.freeze(["none", "loopback"])
export const MAIL_PROVIDERS = Object.freeze(["mock", "resend"])
export const DEFAULT_MAIL_BRAND_NAME = "乒乓球发接发技战术平台"
export const DEFAULT_RESEND_API_BASE_URL = "https://api.resend.com"
export const DEFAULT_RESEND_DAILY_LIMIT = 90
export const MAX_RESEND_FREE_DAILY_LIMIT = 100
export const DEFAULT_RESEND_MONTHLY_LIMIT = 2700
export const MAX_RESEND_FREE_MONTHLY_LIMIT = 3000
export const DEFAULT_MAIL_TIMEOUT_MS = 8000
export const DEFAULT_MAIL_MAX_RETRIES = 2
export const DEFAULT_SIGNUP_RATE_LIMIT_IP_WINDOW_SECONDS = 15 * 60
export const DEFAULT_SIGNUP_RATE_LIMIT_IP_MAX = 30
export const DEFAULT_SIGNUP_RATE_LIMIT_GLOBAL_WINDOW_SECONDS = 15 * 60
export const DEFAULT_SIGNUP_RATE_LIMIT_GLOBAL_MAX = 180
export const MIN_RESTRICTED_UMASK = 0o027

/**
 * Tightens the current process umask to at least `minMask` (default `0o027`,
 * capping newly created files at `0640` and directories at `0750`).
 * Never loosens an already stricter umask (e.g. `0o077` remains `0o077`),
 * and uses only the 1-argument `process.umask(mask)` form to avoid DEP0139.
 */
export function tightenProcessUmask(minMask = MIN_RESTRICTED_UMASK) {
  if (typeof process.umask !== "function" || process.platform === "win32") {
    return null
  }
  const normalizedMin = minMask & 0o777
  const previous = process.umask(normalizedMin | 0o077)
  const effective = (previous | normalizedMin) & 0o777
  process.umask(effective)
  return { previous, effective }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"])
const LOOPBACK_URL_HOSTNAMES = new Set(["127.0.0.1", "::1", "[::1]", "localhost"])
const REGISTRATION_MODES = new Set(["invite-only", "closed", "open"])
const VALID_RUNTIME_MODES = new Set(RUNTIME_MODES)
const VALID_TRUST_PROXY_MODES = new Set(TRUST_PROXY_MODES)
const VALID_MAIL_PROVIDERS = new Set(MAIL_PROVIDERS)

const FORBIDDEN_SECRET_PATTERNS = [
  /^better-auth-secret/i,
  /^changeme/i,
  /^default[-_ ]?secret/i,
  /^secret$/i,
  /^password$/i,
  /replace[-_ ]?with/i,
  /placeholder/i,
  /your[-_ ]?secret/i,
  /example[-_ ]?secret/i,
  /^(.)\1+$/,
]

const FORBIDDEN_RESEND_KEY_PATTERNS = [
  /placeholder/i,
  /changeme/i,
  /replace[-_ ]?with/i,
  /your[-_ ]?(?:api[-_ ]?)?key/i,
  /mock/i,
  /fake/i,
  /dummy/i,
  /sample/i,
  /example/i,
  /^re_test/i,
  /^re_dev/i,
  /^re_demo/i,
  /^re_(.)\1+$/i,
]

const FORBIDDEN_PROD_HOST_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".invalid",
  ".test",
  ".example",
  ".lan",
  ".home",
]

const FORBIDDEN_PROD_HOST_PREFIXES = [
  "your-domain.",
  "changeme.",
  "placeholder.",
  "example.",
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

function isTruthyFlag(raw) {
  return String(raw ?? "").trim().toLowerCase() === "true"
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

export function isProductionHttpsOrigin(originValue) {
  try {
    const parsed = new URL(originValue)
    if (parsed.protocol !== "https:") return false
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return false
    if (parsed.username || parsed.password) return false
    const hostname = parsed.hostname.toLowerCase()
    if (!hostname || LOOPBACK_URL_HOSTNAMES.has(hostname)) return false
    // Disallow IPv4 and IPv6 literals for official public HTTPS origins.
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.includes(":")) return false
    if (FORBIDDEN_PROD_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return false
    if (FORBIDDEN_PROD_HOST_PREFIXES.some((prefix) => hostname.startsWith(prefix))) return false
    const labels = hostname.split(".")
    if (labels.length < 2) return false
    for (const label of labels) {
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false
    }
    const tld = labels[labels.length - 1]
    if (!/^[a-z]{2,63}$/.test(tld)) return false
    return true
  } catch {
    return false
  }
}

function extractEmailAddress(raw) {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null
  const angleMatch = /^([^<>]{1,80})<\s*([^<>\s@]+@[^<>\s@]+)\s*>$/.exec(trimmed)
  const address = angleMatch ? angleMatch[2].trim().toLowerCase() : trimmed.toLowerCase()
  if (address.length > 254) return null
  const parts = address.split("@")
  if (parts.length !== 2) return null
  const [localPart, domain] = parts
  if (!localPart || localPart.length > 64 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(localPart)) {
    return null
  }
  if (!domain || domain.length > 253 || !domain.includes(".")) return null
  const domainLabels = domain.split(".")
  for (const label of domainLabels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) return null
  }
  return { formatted: trimmed, address, domain: domain.toLowerCase() }
}

function isProductionMailDomainAllowed(domain) {
  const normalized = String(domain ?? "").trim().toLowerCase()
  if (!normalized) return false
  if (normalized === "resend.dev" || normalized.endsWith(".resend.dev")) return false
  if (LOOPBACK_URL_HOSTNAMES.has(normalized)) return false
  if (FORBIDDEN_PROD_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return false
  if (FORBIDDEN_PROD_HOST_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false
  return true
}

export function resolveRuntimeMode(env = process.env) {
  const rawMode = String(env.APP_RUNTIME_MODE ?? "").trim().toLowerCase()
  const nodeEnv = String(env.NODE_ENV ?? "").trim().toLowerCase()
  const productionFlag = isTruthyFlag(env.ENABLE_PRODUCTION_RUNTIME)

  if (rawMode && !VALID_RUNTIME_MODES.has(rawMode)) {
    throw new Error("APP_RUNTIME_MODE must be one of: development, closed-test, production.")
  }

  const wantsProduction = rawMode === "production" || nodeEnv === "production" || productionFlag
  if (wantsProduction) {
    if (rawMode !== "production" || nodeEnv !== "production" || !productionFlag) {
      throw new Error(
        "Production runtime is disabled by default; enabling production requires NODE_ENV=production, APP_RUNTIME_MODE=production, and ENABLE_PRODUCTION_RUNTIME=true.",
      )
    }
    return "production"
  }

  if (rawMode === "closed-test") {
    return "closed-test"
  }
  return DEFAULT_RUNTIME_MODE
}

export function resolveMailConfig(env = process.env, { runtimeMode = DEFAULT_RUNTIME_MODE, appOrigin = null } = {}) {
  const rawProvider = String(env.MAIL_PROVIDER ?? "").trim().toLowerCase()

  if (runtimeMode === "production") {
    if (!rawProvider) {
      throw new Error("Production mode requires explicit MAIL_PROVIDER=resend (implicit default is disabled).")
    }
    if (rawProvider !== "resend") {
      throw new Error("Production mode requires MAIL_PROVIDER=resend and forbids mock email delivery.")
    }
  } else {
    if (rawProvider && !VALID_MAIL_PROVIDERS.has(rawProvider)) {
      throw new Error("MAIL_PROVIDER must be one of: mock, resend.")
    }
    if (rawProvider === "resend") {
      throw new Error(
        "Non-production modes (development/closed-test) only allow MAIL_PROVIDER=mock to prevent accidental external Resend delivery.",
      )
    }
  }

  const provider = runtimeMode === "production" ? "resend" : "mock"

  const rawBrand = String(env.MAIL_BRAND_NAME ?? DEFAULT_MAIL_BRAND_NAME).trim()
  if (!rawBrand || rawBrand.length > 64 || /[\r\n\0]/.test(rawBrand)) {
    throw new Error("MAIL_BRAND_NAME must be 1 to 64 printable characters without line breaks.")
  }

  const rawSiteUrl = env.MAIL_SITE_URL !== undefined ? String(env.MAIL_SITE_URL).trim().replace(/\/+$/, "") : ""
  const siteUrl = rawSiteUrl || appOrigin || ""
  if (siteUrl) {
    if (runtimeMode === "production") {
      if (!isProductionHttpsOrigin(siteUrl)) {
        throw new Error("MAIL_SITE_URL must be an exact official https:// origin in production.")
      }
      if (appOrigin && siteUrl !== appOrigin) {
        throw new Error("MAIL_SITE_URL must match APP_ORIGIN in production.")
      }
    } else if (!isLoopbackOrigin(siteUrl) && !isProductionHttpsOrigin(siteUrl)) {
      throw new Error("MAIL_SITE_URL must be a valid http(s) origin.")
    }
  }

  let replyTo = null
  if (env.MAIL_REPLY_TO !== undefined && String(env.MAIL_REPLY_TO).trim() !== "") {
    const parsedReplyTo = extractEmailAddress(String(env.MAIL_REPLY_TO))
    if (!parsedReplyTo) {
      throw new Error("MAIL_REPLY_TO must be a valid email address.")
    }
    replyTo = parsedReplyTo.address
  }

  const dailyLimit = parseBoundedInt(env.MAIL_DAILY_LIMIT, DEFAULT_RESEND_DAILY_LIMIT, {
    min: 1,
    max: MAX_RESEND_FREE_DAILY_LIMIT,
    label: "MAIL_DAILY_LIMIT",
  })
  const monthlyLimit = parseBoundedInt(env.MAIL_MONTHLY_LIMIT, DEFAULT_RESEND_MONTHLY_LIMIT, {
    min: 1,
    max: MAX_RESEND_FREE_MONTHLY_LIMIT,
    label: "MAIL_MONTHLY_LIMIT",
  })
  if (dailyLimit > monthlyLimit) {
    throw new Error("MAIL_DAILY_LIMIT must not exceed MAIL_MONTHLY_LIMIT.")
  }
  const timeoutMs = parseBoundedInt(env.MAIL_TIMEOUT_MS, DEFAULT_MAIL_TIMEOUT_MS, {
    min: 1000,
    max: 30_000,
    label: "MAIL_TIMEOUT_MS",
  })
  const maxRetries = parseBoundedInt(env.MAIL_MAX_RETRIES, DEFAULT_MAIL_MAX_RETRIES, {
    min: 0,
    max: 3,
    label: "MAIL_MAX_RETRIES",
  })

  if (provider === "mock") {
    return {
      provider: "mock",
      brandName: rawBrand,
      siteUrl: siteUrl || null,
      from: null,
      replyTo,
      apiKey: null,
      apiBaseUrl: null,
      dailyLimit,
      monthlyLimit,
      timeoutMs,
      maxRetries,
    }
  }

  const apiKey = String(env.RESEND_API_KEY ?? "").trim()
  const keyBody = apiKey.startsWith("re_") ? apiKey.slice(3) : ""
  if (
    !apiKey ||
    !/^re_[A-Za-z0-9_-]{16,128}$/.test(apiKey) ||
    new Set(keyBody).size < 8 ||
    FORBIDDEN_RESEND_KEY_PATTERNS.some((pattern) => pattern.test(apiKey))
  ) {
    throw new Error("RESEND_API_KEY must be a valid high-entropy non-placeholder Resend API key starting with re_.")
  }

  const parsedFrom = extractEmailAddress(String(env.MAIL_FROM ?? ""))
  if (!parsedFrom) {
    throw new Error("MAIL_FROM must be a valid sender email address when MAIL_PROVIDER=resend.")
  }
  if (!isProductionMailDomainAllowed(parsedFrom.domain)) {
    throw new Error("MAIL_FROM must use a verified non-sandbox official domain in production (resend.dev and local/placeholder domains are forbidden).")
  }

  const rawApiBase = String(env.RESEND_API_BASE_URL ?? DEFAULT_RESEND_API_BASE_URL).trim().replace(/\/+$/, "")
  if (rawApiBase !== DEFAULT_RESEND_API_BASE_URL) {
    throw new Error("RESEND_API_BASE_URL must remain https://api.resend.com in production.")
  }

  return {
    provider: "resend",
    brandName: rawBrand,
    siteUrl: siteUrl || null,
    from: parsedFrom.formatted,
    replyTo,
    apiKey,
    apiBaseUrl: rawApiBase,
    dailyLimit,
    monthlyLimit,
    timeoutMs,
    maxRetries,
  }
}

export function resolveAuthConfig(env = process.env, { host = DEFAULT_HOST, port = DEFAULT_PORT, dbPath = null } = {}) {
  const runtimeMode = resolveRuntimeMode(env)
  const rawSecret = env.AUTH_SECRET ?? env.BETTER_AUTH_SECRET
  const secret = rawSecret !== undefined ? String(rawSecret).trim() : ""

  const rawTrustProxy = String(env.TRUST_PROXY ?? "").trim().toLowerCase()
  const trustProxy = rawTrustProxy || (runtimeMode === "production" ? "loopback" : "none")
  if (!VALID_TRUST_PROXY_MODES.has(trustProxy)) {
    throw new Error("TRUST_PROXY must be one of: none, loopback.")
  }

  if (!secret) {
    if (runtimeMode === "production") {
      throw new Error("AUTH_SECRET is required in production mode and cannot be empty.")
    }
    return {
      enabled: false,
      runtimeMode,
      trustProxy,
      strictHostCheck: false,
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
      allowRevocationLedgerBootstrap: false,
      mail: resolveMailConfig(env, { runtimeMode, appOrigin: null }),
    }
  }

  const distinctChars = new Set(secret).size
  if (
    secret.length < 32 ||
    distinctChars < (runtimeMode === "production" ? 10 : 6) ||
    FORBIDDEN_SECRET_PATTERNS.some((pattern) => pattern.test(secret))
  ) {
    throw new Error("AUTH_SECRET must be at least 32 characters with high entropy and must not use a weak or placeholder value.")
  }

  const displayHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  const rawOrigin = env.APP_ORIGIN ?? env.BETTER_AUTH_URL
  const trimmedOrigin = rawOrigin !== undefined ? String(rawOrigin).trim().replace(/\/+$/, "") : ""

  let appOrigin
  if (runtimeMode === "production") {
    if (!trimmedOrigin) {
      throw new Error("APP_ORIGIN is required in production mode and must be an exact official https:// origin.")
    }
    if (!isProductionHttpsOrigin(trimmedOrigin)) {
      throw new Error("APP_ORIGIN must be an exact official https:// origin in production (loopback, IP, or placeholder origins are forbidden).")
    }
    appOrigin = trimmedOrigin
  } else {
    appOrigin = trimmedOrigin || `http://${displayHost}:${port}`
    if (!isLoopbackOrigin(appOrigin)) {
      throw new Error("APP_ORIGIN must be a local loopback http:// origin in development and closed-test modes.")
    }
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
  const signUpRateLimitIpWindowSeconds = parseBoundedInt(
    env.RATE_LIMIT_SIGNUP_IP_WINDOW_SECONDS,
    DEFAULT_SIGNUP_RATE_LIMIT_IP_WINDOW_SECONDS,
    { min: 60, max: 24 * 60 * 60, label: "RATE_LIMIT_SIGNUP_IP_WINDOW_SECONDS" },
  )
  const signUpRateLimitIpMax = parseBoundedInt(
    env.RATE_LIMIT_SIGNUP_IP_MAX,
    DEFAULT_SIGNUP_RATE_LIMIT_IP_MAX,
    { min: 1, max: 1000, label: "RATE_LIMIT_SIGNUP_IP_MAX" },
  )
  const signUpRateLimitGlobalWindowSeconds = parseBoundedInt(
    env.RATE_LIMIT_SIGNUP_GLOBAL_WINDOW_SECONDS,
    DEFAULT_SIGNUP_RATE_LIMIT_GLOBAL_WINDOW_SECONDS,
    { min: 60, max: 24 * 60 * 60, label: "RATE_LIMIT_SIGNUP_GLOBAL_WINDOW_SECONDS" },
  )
  const signUpRateLimitGlobalMax = parseBoundedInt(
    env.RATE_LIMIT_SIGNUP_GLOBAL_MAX,
    DEFAULT_SIGNUP_RATE_LIMIT_GLOBAL_MAX,
    { min: 1, max: 10_000, label: "RATE_LIMIT_SIGNUP_GLOBAL_MAX" },
  )
  if (signUpRateLimitGlobalMax < signUpRateLimitIpMax) {
    throw new Error("RATE_LIMIT_SIGNUP_GLOBAL_MAX must not be lower than RATE_LIMIT_SIGNUP_IP_MAX.")
  }

  let revocationLedgerPath = null
  const rawLedgerPath = env.REVOCATION_LEDGER_PATH
  if (rawLedgerPath !== undefined && String(rawLedgerPath).trim() !== "") {
    const trimmedLedger = String(rawLedgerPath).trim()
    if (trimmedLedger === ":memory:") {
      throw new Error("REVOCATION_LEDGER_PATH must be a persistent file path.")
    }
    revocationLedgerPath = path.resolve(trimmedLedger)
  } else if (runtimeMode === "production") {
    throw new Error("REVOCATION_LEDGER_PATH must be explicitly configured as an independent persistent file in production mode.")
  }

  const effectiveDbPath =
    dbPath ?? (env.DB_PATH !== undefined && String(env.DB_PATH).trim() !== "" ? path.resolve(String(env.DB_PATH).trim()) : null)
  if (revocationLedgerPath && effectiveDbPath && path.resolve(revocationLedgerPath) === path.resolve(effectiveDbPath)) {
    throw new Error("REVOCATION_LEDGER_PATH must be independent from DB_PATH.")
  }

  const rawRequireExisting = String(env.REVOCATION_LEDGER_REQUIRE_EXISTING ?? "").trim().toLowerCase()
  const allowRevocationLedgerBootstrap = isTruthyFlag(env.REVOCATION_LEDGER_ALLOW_BOOTSTRAP)
  if (rawRequireExisting === "true" && allowRevocationLedgerBootstrap) {
    throw new Error(
      "REVOCATION_LEDGER_REQUIRE_EXISTING=true cannot be combined with REVOCATION_LEDGER_ALLOW_BOOTSTRAP=true.",
    )
  }

  let requireExistingRevocationLedger
  if (runtimeMode === "production") {
    if (rawRequireExisting === "false" && !allowRevocationLedgerBootstrap) {
      throw new Error(
        "Production mode requires an existing revocation ledger by default; initial creation on a brand-new empty DB must explicitly set REVOCATION_LEDGER_ALLOW_BOOTSTRAP=true.",
      )
    }
    requireExistingRevocationLedger = !allowRevocationLedgerBootstrap
  } else {
    requireExistingRevocationLedger = rawRequireExisting === "true"
  }

  const mail = resolveMailConfig(env, { runtimeMode, appOrigin })

  return {
    enabled: true,
    runtimeMode,
    trustProxy,
    strictHostCheck: runtimeMode === "production",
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
    allowRevocationLedgerBootstrap,
    rateLimits: {
      signUp: { windowMs: signUpRateLimitIpWindowSeconds * 1000, max: signUpRateLimitIpMax },
      signUpGlobal: { windowMs: signUpRateLimitGlobalWindowSeconds * 1000, max: signUpRateLimitGlobalMax },
    },
    mail,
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
  const signUpRateLimitIpWindowSeconds = parseBoundedInt(
    env.RATE_LIMIT_SIGNUP_IP_WINDOW_SECONDS,
    DEFAULT_SIGNUP_RATE_LIMIT_IP_WINDOW_SECONDS,
    { min: 60, max: 24 * 60 * 60, label: "RATE_LIMIT_SIGNUP_IP_WINDOW_SECONDS" },
  )
  const signUpRateLimitIpMax = parseBoundedInt(
    env.RATE_LIMIT_SIGNUP_IP_MAX,
    DEFAULT_SIGNUP_RATE_LIMIT_IP_MAX,
    { min: 1, max: 1000, label: "RATE_LIMIT_SIGNUP_IP_MAX" },
  )
  const signUpRateLimitGlobalWindowSeconds = parseBoundedInt(
    env.RATE_LIMIT_SIGNUP_GLOBAL_WINDOW_SECONDS,
    DEFAULT_SIGNUP_RATE_LIMIT_GLOBAL_WINDOW_SECONDS,
    { min: 60, max: 24 * 60 * 60, label: "RATE_LIMIT_SIGNUP_GLOBAL_WINDOW_SECONDS" },
  )
  const signUpRateLimitGlobalMax = parseBoundedInt(
    env.RATE_LIMIT_SIGNUP_GLOBAL_MAX,
    DEFAULT_SIGNUP_RATE_LIMIT_GLOBAL_MAX,
    { min: 1, max: 10_000, label: "RATE_LIMIT_SIGNUP_GLOBAL_MAX" },
  )
  if (signUpRateLimitGlobalMax < signUpRateLimitIpMax) {
    throw new Error("RATE_LIMIT_SIGNUP_GLOBAL_MAX must not be lower than RATE_LIMIT_SIGNUP_IP_MAX.")
  }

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
