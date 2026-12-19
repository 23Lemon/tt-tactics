/**
 * Shared username, email, and login identifier validation & normalization.
 * Pure ESM with zero external dependencies so both `server/` and `web/` enforce
 * identical rules without drift.
 */

export const USERNAME_MIN_CODE_POINTS = 2
export const USERNAME_MAX_CODE_POINTS = 24
export const EMAIL_MAX_LENGTH = 254
export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 128

// Strictly allow Chinese Han characters, ASCII letters, ASCII digits, underscore, and short hyphen.
// Rejects internal whitespace, full-width spaces, '@', '.', emoji, punctuation, and control chars.
const USERNAME_ALLOWED_RE = /^[\p{Script=Han}A-Za-z0-9_-]+$/u
const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

export const RESERVED_USERNAMES = Object.freeze([
  // English official / system / route names
  "admin",
  "administrator",
  "superadmin",
  "sysadmin",
  "root",
  "system",
  "official",
  "support",
  "service",
  "customer-service",
  "customerservice",
  "staff",
  "moderator",
  "mod",
  "help",
  "helpdesk",
  "security",
  "webmaster",
  "postmaster",
  "hostmaster",
  "noreply",
  "no-reply",
  "tt-tactics",
  "tttactics",
  "api",
  "auth",
  "login",
  "register",
  "signup",
  "signin",
  "logout",
  "account",
  "settings",
  "guest",
  "anonymous",
  "null",
  "undefined",
  // Chinese official / system names
  "管理员",
  "超级管理员",
  "系统管理员",
  "系统",
  "官方",
  "官方客服",
  "客服",
  "官方账号",
  "官方认证",
  "官方运营",
  "平台官方",
  "平台客服",
  "平台管理员",
  "站长",
  "运营",
  "技术支持",
  "安全中心",
  "游客",
  "匿名",
])

const RESERVED_EXACT_SET = new Set(RESERVED_USERNAMES)
const RESERVED_COMPACT_SET = new Set([
  "admin",
  "administrator",
  "superadmin",
  "sysadmin",
  "root",
  "system",
  "official",
  "support",
  "customerservice",
  "staff",
  "moderator",
  "security",
  "tttactics",
  "管理员",
  "超级管理员",
  "系统管理员",
  "官方",
  "官方客服",
  "客服",
  "官方账号",
  "官方认证",
  "官方运营",
  "平台官方",
  "平台客服",
  "平台管理员",
  "站长",
  "安全中心",
])

export function trimUsername(raw) {
  if (typeof raw !== "string") return ""
  return raw.normalize("NFC").trim()
}

export function normalizeUsername(raw) {
  return trimUsername(raw).toLowerCase()
}

export function countCodePoints(text) {
  return Array.from(String(text ?? "")).length
}

export function isReservedUsername(normalized) {
  if (!normalized) return false
  if (RESERVED_EXACT_SET.has(normalized)) return true
  const compact = normalized.replace(/[_-]+/g, "")
  if (RESERVED_COMPACT_SET.has(compact)) return true
  return false
}

export function validateUsername(raw) {
  if (typeof raw !== "string") {
    return {
      ok: false,
      code: "USERNAME_REQUIRED",
      error: "请输入用户名。",
    }
  }
  const username = trimUsername(raw)
  if (!username) {
    return {
      ok: false,
      code: "USERNAME_REQUIRED",
      error: "请输入用户名。",
    }
  }

  const length = countCodePoints(username)
  if (length < USERNAME_MIN_CODE_POINTS) {
    return {
      ok: false,
      code: "USERNAME_TOO_SHORT",
      error: `用户名至少需要 ${USERNAME_MIN_CODE_POINTS} 个字符。`,
    }
  }
  if (length > USERNAME_MAX_CODE_POINTS) {
    return {
      ok: false,
      code: "USERNAME_TOO_LONG",
      error: `用户名最多 ${USERNAME_MAX_CODE_POINTS} 个字符。`,
    }
  }

  if (!USERNAME_ALLOWED_RE.test(username)) {
    return {
      ok: false,
      code: "USERNAME_INVALID_CHARS",
      error: "用户名仅支持中文、英文字母、数字、下划线（_）和短横线（-），不能包含空格、@ 或表情符号。",
    }
  }

  const normalized = username.toLowerCase()
  if (isReservedUsername(normalized)) {
    return {
      ok: false,
      code: "USERNAME_RESERVED",
      error: "该用户名为系统保留名称，请换一个用户名。",
    }
  }

  return {
    ok: true,
    username,
    normalized,
  }
}

export function normalizeEmail(raw) {
  if (typeof raw !== "string") return ""
  return raw.trim().toLowerCase()
}

export function validateOptionalEmail(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, email: null }
  }
  if (typeof raw !== "string") {
    return { ok: false, code: "INVALID_EMAIL", error: "邮箱格式不正确。" }
  }
  const normalized = normalizeEmail(raw)
  if (!normalized) {
    return { ok: true, email: null }
  }
  if (normalized.length > EMAIL_MAX_LENGTH || !EMAIL_FORMAT_RE.test(normalized)) {
    return { ok: false, code: "INVALID_EMAIL", error: "请输入有效的电子邮箱地址。" }
  }
  return { ok: true, email: normalized }
}

export function validateRequiredEmail(raw) {
  const result = validateOptionalEmail(raw)
  if (!result.ok) return result
  if (!result.email) {
    return { ok: false, code: "EMAIL_REQUIRED", error: "请输入电子邮箱地址。" }
  }
  return result
}

export function classifyLoginIdentifier(raw) {
  if (typeof raw !== "string") {
    return { ok: false, code: "IDENTIFIER_REQUIRED", error: "请输入用户名或邮箱。" }
  }
  const trimmed = raw.normalize("NFC").trim()
  if (!trimmed) {
    return { ok: false, code: "IDENTIFIER_REQUIRED", error: "请输入用户名或邮箱。" }
  }
  if (trimmed.includes("@")) {
    const email = trimmed.toLowerCase()
    if (email.length > EMAIL_MAX_LENGTH || !EMAIL_FORMAT_RE.test(email)) {
      return { ok: false, code: "INVALID_EMAIL", error: "请输入有效的电子邮箱地址。" }
    }
    return { ok: true, kind: "email", email, normalized: email }
  }
  return {
    ok: true,
    kind: "username",
    username: trimmed,
    normalized: trimmed.toLowerCase(),
  }
}
