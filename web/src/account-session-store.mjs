/**
 * Non-sensitive local account continuity metadata for offline reopen, session-expiry
 * protection, and offline logout server-revocation handoff.
 *
 * Security boundary: NEVER stores passwords, session cookies, tokens, or private routine data.
 */

export const LAST_ACCOUNT_KEY = "tt-tactics:web:last-account:v1"
export const PENDING_SIGNOUT_KEY = "tt-tactics:web:pending-signout:v1"

function safeReadJson(storage, key) {
  try {
    const raw = storage?.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function safeWriteJson(storage, key, value) {
  try {
    if (value === null) storage?.removeItem(key)
    else storage?.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

export function readLastAccount(storage = globalThis.localStorage) {
  const data = safeReadJson(storage, LAST_ACCOUNT_KEY)
  if (!data || typeof data.accountId !== "string" || !data.accountId.trim()) return null
  return {
    accountId: data.accountId.trim(),
    name: typeof data.name === "string" ? data.name : "",
    email: typeof data.email === "string" ? data.email : "",
    active: Boolean(data.active),
    expired: Boolean(data.expired),
    updatedAt: Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
  }
}

export function writeActiveAccount(user, storage = globalThis.localStorage, now = () => Date.now()) {
  if (!user || typeof user.id !== "string" || !user.id.trim()) return null
  const record = {
    accountId: user.id.trim(),
    name: typeof user.name === "string" ? user.name : "",
    email: typeof user.email === "string" ? user.email : "",
    active: true,
    expired: false,
    updatedAt: now(),
  }
  safeWriteJson(storage, LAST_ACCOUNT_KEY, record)
  return record
}

export function markAccountExpired(accountId, storage = globalThis.localStorage, now = () => Date.now()) {
  const current = readLastAccount(storage)
  if (!current || (accountId && current.accountId !== accountId)) return current
  const next = {
    ...current,
    active: false,
    expired: true,
    updatedAt: now(),
  }
  safeWriteJson(storage, LAST_ACCOUNT_KEY, next)
  return next
}

export function clearLastAccount(expectedAccountId = null, storage = globalThis.localStorage) {
  if (expectedAccountId) {
    const current = readLastAccount(storage)
    if (!current || current.accountId !== expectedAccountId) return false
  }
  return safeWriteJson(storage, LAST_ACCOUNT_KEY, null)
}

export function setPendingServerSignOut(accountId, storage = globalThis.localStorage, now = () => Date.now()) {
  if (typeof accountId !== "string" || !accountId.trim()) return false
  return safeWriteJson(storage, PENDING_SIGNOUT_KEY, {
    accountId: accountId.trim(),
    at: now(),
  })
}

export function readPendingServerSignOut(storage = globalThis.localStorage) {
  const data = safeReadJson(storage, PENDING_SIGNOUT_KEY)
  if (!data || typeof data.accountId !== "string" || !data.accountId.trim()) return null
  return {
    accountId: data.accountId.trim(),
    at: Number.isFinite(data.at) ? data.at : 0,
  }
}

export function clearPendingServerSignOut(storage = globalThis.localStorage) {
  return safeWriteJson(storage, PENDING_SIGNOUT_KEY, null)
}
