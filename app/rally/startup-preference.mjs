export const DEFAULT_NOTEBOOK_KEY_PREFIX = 'tt-tactics:default-notebook:v1'

const PRIORITY_QUERY_PARAMS = new Set([
  'resetToken',
  'authAction',
  'share',
  'routine',
  'import',
  'code',
  'token',
  'return_to',
  'conflict',
])

const PRIORITY_HASH_PARAMS = new Set([
  'resetToken',
  'share',
  'routine',
  'import',
  'data',
  'conflict',
])

/**
 * Derive an entry- and path-isolated startup preference scope for GitHub Pages.
 * Normalizes /tt-tactics/ and /tt-tactics/index.html to the same directory scope,
 * matching pages/routine-store.mjs.
 */
export function resolvePagesStartupScope(locationLike = globalThis.location) {
  let pathname = '/'
  try {
    if (locationLike?.href) {
      pathname = new URL('./', locationLike.href).pathname
    } else if (typeof locationLike?.pathname === 'string' && locationLike.pathname) {
      pathname = locationLike.pathname
    }
  } catch {
    pathname = typeof locationLike?.pathname === 'string' && locationLike.pathname
      ? locationLike.pathname
      : '/'
  }
  return `pages:${pathname}:guest`
}

/**
 * Derive an entry- and identity-isolated startup preference scope for ChatGPT Site.
 * Uses the server-derived SHA-256 account scope when signed in, and "site:guest" otherwise.
 */
export function resolveSiteStartupScope(draftScope, signedIn) {
  if (signedIn && typeof draftScope === 'string' && draftScope.trim() && draftScope !== 'guest') {
    return `site:user:${draftScope.trim()}`
  }
  return 'site:guest'
}

/**
 * Derive an entry- and identity-isolated startup preference scope for the standalone Web app.
 * Strictly separates guest ("web:guest") from each signed-in account ("web:user:<accountId>").
 */
export function resolveWebStartupScope(accountId) {
  if (typeof accountId === 'string' && accountId.trim()) {
    return `web:user:${accountId.trim()}`
  }
  return 'web:guest'
}

export function defaultNotebookStorageKey(scope) {
  const normalized = typeof scope === 'string' && scope.trim() ? scope.trim() : 'default'
  return `${DEFAULT_NOTEBOOK_KEY_PREFIX}:${normalized}`
}

/**
 * Device-local only persistence for "默认进入套路笔记本".
 * Never uploaded to cloud and never throws when browser storage is blocked or full.
 */
export function createDefaultNotebookPreference(getStorage, getScope) {
  function key() {
    const scope = typeof getScope === 'function' ? getScope() : getScope
    return defaultNotebookStorageKey(scope)
  }

  function read() {
    try {
      const storage = typeof getStorage === 'function' ? getStorage() : getStorage
      if (!storage || typeof storage.getItem !== 'function') return false
      return storage.getItem(key()) === '1'
    } catch {
      return false
    }
  }

  function write(enabled) {
    const target = Boolean(enabled)
    try {
      const storage = typeof getStorage === 'function' ? getStorage() : getStorage
      if (!storage || typeof storage.setItem !== 'function' || typeof storage.removeItem !== 'function') {
        return { ok: false, value: false }
      }
      const storageKey = key()
      if (target) storage.setItem(storageKey, '1')
      else storage.removeItem(storageKey)
      return { ok: true, value: target }
    } catch {
      return { ok: false, value: read() }
    }
  }

  return { key, read, write }
}

/**
 * Detect URL query/hash parameters that belong to higher-priority flows
 * (shared links, imports, auth links, conflict recovery) so default-notebook
 * auto-open does not cover them.
 */
export function hasStartupPriorityUrl(locationLike = globalThis.location) {
  if (!locationLike) return false
  try {
    const search = typeof locationLike.search === 'string' ? locationLike.search : ''
    if (search && search.length > 1) {
      const params = new URLSearchParams(search.slice(1))
      for (const name of PRIORITY_QUERY_PARAMS) {
        if (params.has(name) && String(params.get(name) ?? '').trim() !== '') return true
      }
    }
    const hash = typeof locationLike.hash === 'string' ? locationLike.hash : ''
    if (hash && hash.length > 1) {
      const hashParams = new URLSearchParams(hash.slice(1))
      for (const name of PRIORITY_HASH_PARAMS) {
        if (hashParams.has(name) && String(hashParams.get(name) ?? '').trim() !== '') return true
      }
    }
  } catch {
    return false
  }
  return false
}

export function shouldAutoOpenNotebookOnStartup({
  enabled = false,
  alreadyConsumed = false,
  startupReady = true,
  hasPriorityFlow = false,
  hasPendingSignInDraft = false,
  hasUrlPriority = false,
  currentManager = null,
  currentDialog = null,
} = {}) {
  if (!startupReady || alreadyConsumed) return false
  if (!enabled) return false
  if (hasPriorityFlow || hasPendingSignInDraft || hasUrlPriority) return false
  if (currentManager || currentDialog) return false
  return true
}
