/**
 * Non-sensitive local account continuity metadata for offline reopen, session-expiry
 * enforcement, and safe deferred offline sign-out handoff.
 *
 * Security boundary: NEVER stores passwords, session cookies, tokens, or private routine data.
 * Only non-sensitive display identity + session expiry timestamp (epoch ms) are persisted.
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

export function parseSessionExpiresAt(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  if (value instanceof Date) {
    const ms = value.getTime()
    if (Number.isFinite(ms) && ms > 0) return ms
  }
  return null
}

export function readLastAccount(storage = globalThis.localStorage) {
  const data = safeReadJson(storage, LAST_ACCOUNT_KEY)
  if (!data || typeof data.accountId !== "string" || !data.accountId.trim()) return null
  return {
    accountId: data.accountId.trim(),
    name: typeof data.name === "string" ? data.name : "",
    username: typeof data.username === "string" ? data.username : "",
    email: typeof data.email === "string" ? data.email : "",
    pendingEmail: typeof data.pendingEmail === "string" ? data.pendingEmail : "",
    emailVerified: Boolean(data.emailVerified),
    active: Boolean(data.active),
    expired: Boolean(data.expired),
    sessionExpiresAt: parseSessionExpiresAt(data.sessionExpiresAt),
    updatedAt: Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
  }
}

/**
 * Fail-closed offline expiry check:
 * Returns true if the account is already marked expired, lacks a valid expiry timestamp,
 * or the local clock has reached/passed sessionExpiresAt.
 */
export function isLastAccountSessionExpired(lastAccount, nowMs = Date.now()) {
  if (!lastAccount) return true
  if (lastAccount.expired) return true
  if (!Number.isFinite(lastAccount.sessionExpiresAt)) return true
  return nowMs >= lastAccount.sessionExpiresAt
}

export function writeActiveAccount(
  user,
  sessionOrStorage = null,
  storageArg = globalThis.localStorage,
  now = () => Date.now(),
) {
  if (!user || typeof user.id !== "string" || !user.id.trim()) return null
  // Backwards-compatible signature: writeActiveAccount(user, session, storage, now)
  // or writeActiveAccount(user, storage, now) when session is omitted.
  let session = null
  let storage = storageArg
  let nowFn = now
  if (sessionOrStorage && typeof sessionOrStorage.getItem === "function") {
    storage = sessionOrStorage
    if (typeof storageArg === "function") nowFn = storageArg
  } else {
    session = sessionOrStorage
  }

  const sessionExpiresAt = parseSessionExpiresAt(
    session && typeof session === "object" ? session.expiresAt : session,
  )

  const record = {
    accountId: user.id.trim(),
    name: typeof user.name === "string" ? user.name : "",
    username: typeof user.username === "string" ? user.username : "",
    email: typeof user.email === "string" ? user.email : "",
    pendingEmail: typeof user.pendingEmail === "string" ? user.pendingEmail : "",
    emailVerified: Boolean(user.emailVerified),
    active: true,
    expired: false,
    sessionExpiresAt,
    updatedAt: nowFn(),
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

export function clearPendingServerSignOut(expectedAccountId = null, storage = globalThis.localStorage) {
  // Support both clearPendingServerSignOut(storage) and clearPendingServerSignOut(accountId, storage)
  if (expectedAccountId && typeof expectedAccountId.getItem === "function") {
    return safeWriteJson(expectedAccountId, PENDING_SIGNOUT_KEY, null)
  }
  if (typeof expectedAccountId === "string" && expectedAccountId.trim()) {
    const current = readPendingServerSignOut(storage)
    if (!current || current.accountId !== expectedAccountId.trim()) return false
  }
  return safeWriteJson(storage, PENDING_SIGNOUT_KEY, null)
}

function pickIdentityField(accountId, primary, fallback, field) {
  const fromPrimary =
    primary && (primary.accountId === accountId || primary.id === accountId) && typeof primary[field] === "string"
      ? primary[field].trim()
      : ""
  if (fromPrimary) return fromPrimary
  const fromFallback =
    fallback && (fallback.accountId === accountId || fallback.id === accountId) && typeof fallback[field] === "string"
      ? fallback[field].trim()
      : ""
  return fromFallback
}

export function buildExpiredAccountNotice({
  accountId,
  primary = null,
  fallback = null,
  pendingCount = 0,
} = {}) {
  const normalizedId = typeof accountId === "string" ? accountId.trim() : ""
  if (!normalizedId) return null
  const name = pickIdentityField(normalizedId, primary, fallback, "name")
  const username = pickIdentityField(normalizedId, primary, fallback, "username")
  const email = pickIdentityField(normalizedId, primary, fallback, "email")
  const primaryMatch = primary && (primary.accountId === normalizedId || primary.id === normalizedId)
  const fallbackMatch = fallback && (fallback.accountId === normalizedId || fallback.id === normalizedId)
  const emailVerified = Boolean(
    (primaryMatch && primary.emailVerified) || (fallbackMatch && fallback.emailVerified),
  )
  return {
    accountId: normalizedId,
    name,
    username,
    email,
    emailVerified,
    pendingCount: Number.isFinite(pendingCount) && pendingCount > 0 ? Math.trunc(pendingCount) : 0,
  }
}

export function resolveReloginIdentifier(notice) {
  if (!notice || typeof notice !== "object") return ""
  const username = typeof notice.username === "string" ? notice.username.trim() : ""
  if (username) return username
  const email = typeof notice.email === "string" ? notice.email.trim() : ""
  if (email) return email
  return ""
}

export function formatExpiredAccountDetail(notice) {
  if (!notice || typeof notice !== "object") return "原账号"
  const name = typeof notice.name === "string" ? notice.name.trim() : ""
  const username = typeof notice.username === "string" ? notice.username.trim() : ""
  const email = typeof notice.email === "string" ? notice.email.trim() : ""
  if (name && username && name !== username && name !== `@${username}`) {
    return `${name}（@${username}）`
  }
  if (username) return `@${username}`
  if (name && email && name !== email) return `${name}（${email}）`
  return name || email || "原账号"
}

/**
 * Safely reconcile a deferred offline sign-out when connectivity returns.
 * - First checks live server session via getSession().
 * - NEVER revokes a DIFFERENT account that signed in subsequently (e.g. Account B in another tab)!
 * - Sends X-TT-Expected-Account on POST /api/auth/sign-out for atomic server-side protection too.
 */
export async function reconcilePendingServerSignOut({
  authClient,
  expectedAccountId = null,
  storage = globalThis.localStorage,
} = {}) {
  const pending = readPendingServerSignOut(storage)
  if (!pending) return { hadPending: false, session: null }

  const live = await authClient.getSession(expectedAccountId ? { expectedAccountId } : undefined)
  if (live.status === "unavailable") {
    // Still offline: stay in guest mode without restoring the logged-out account.
    return {
      hadPending: true,
      stillOffline: true,
      session: { status: "guest", user: null, session: null },
    }
  }

  if (live.status === "authenticated" && live.user.id !== pending.accountId) {
    // A brand-new account is already active on this browser: clear stale pending sign-out and DO NOT sign out the new account!
    clearPendingServerSignOut(pending.accountId, storage)
    return {
      hadPending: true,
      preservedNewAccount: true,
      session: live,
    }
  }

  if (live.status === "authenticated" && live.user.id === pending.accountId) {
    try {
      await authClient.signOut({ expectedAccountId: pending.accountId })
      clearPendingServerSignOut(pending.accountId, storage)
      return {
        hadPending: true,
        signedOutOldAccount: true,
        session: { status: "guest", user: null, session: null },
      }
    } catch (error) {
      if (error?.status === 409 && error?.code === "ACCOUNT_MISMATCH") {
        // Another tab switched to a new account right before signOut arrived: preserve the new account!
        clearPendingServerSignOut(pending.accountId, storage)
        const latest = await authClient.getSession()
        return {
          hadPending: true,
          preservedNewAccount: true,
          session: latest,
        }
      }
      // Transient network error: retain pending sign-out and stay safely in guest mode.
      return {
        hadPending: true,
        stillOffline: true,
        session: { status: "guest", user: null, session: null },
      }
    }
  }

  // Server already has no active session (guest / disabled / unverified).
  clearPendingServerSignOut(pending.accountId, storage)
  return {
    hadPending: true,
    session: live,
  }
}
