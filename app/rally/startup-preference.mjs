export const DEFAULT_NOTEBOOK_KEY_PREFIX = 'tt-tactics:default-notebook:v1'
export const VIEW_MODE_KEY_PREFIX = 'tt-tactics:view-mode:v1'
export const TOUR_SEEN_KEY_PREFIX = 'tt-tactics:tour-seen:v1'
export const TOUR_COMPLETED_KEY_PREFIX = 'tt-tactics:tour-completed:v1'
export const LIBRARY_SESSION_KEY_PREFIX = 'tt-tactics:library-session:v1'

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

export function viewModeStorageKey(scope) {
  const normalized = typeof scope === 'string' && scope.trim() ? scope.trim() : 'default'
  return `${VIEW_MODE_KEY_PREFIX}:${normalized}`
}

export function tourSeenStorageKey(scope, channel) {
  const normalized = typeof scope === 'string' && scope.trim() ? scope.trim() : 'default'
  const cleanChannel = typeof channel === 'string' && channel.trim() ? channel.trim() : 'default'
  return `${TOUR_SEEN_KEY_PREFIX}:${normalized}:${cleanChannel}`
}

export function tourCompletedStorageKey(scope, channel) {
  const normalized = typeof scope === 'string' && scope.trim() ? scope.trim() : 'default'
  const cleanChannel = typeof channel === 'string' && channel.trim() ? channel.trim() : 'default'
  return `${TOUR_COMPLETED_KEY_PREFIX}:${normalized}:${cleanChannel}`
}

export function librarySessionStorageKey(scope) {
  const normalized = typeof scope === 'string' && scope.trim() ? scope.trim() : 'default'
  return `${LIBRARY_SESSION_KEY_PREFIX}:${normalized}`
}

function resolveStorage(getStorage) {
  try {
    return typeof getStorage === 'function' ? getStorage() : getStorage
  } catch {
    return null
  }
}

function resolveScopeValue(getScope) {
  try {
    const scope = typeof getScope === 'function' ? getScope() : getScope
    return typeof scope === 'string' && scope.trim() ? scope.trim() : 'default'
  } catch {
    return 'default'
  }
}

/**
 * Device-local only persistence for "默认进入套路笔记本".
 * Never uploaded to cloud and never throws when browser storage is blocked or full.
 */
export function createDefaultNotebookPreference(getStorage, getScope) {
  function scope() {
    return resolveScopeValue(getScope)
  }

  function key() {
    return defaultNotebookStorageKey(scope())
  }

  function read() {
    try {
      const storage = resolveStorage(getStorage)
      if (!storage || typeof storage.getItem !== 'function') return false
      return storage.getItem(key()) === '1'
    } catch {
      return false
    }
  }

  function write(enabled) {
    const target = Boolean(enabled)
    try {
      const storage = resolveStorage(getStorage)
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

  return { key, scope, read, write, getStorage }
}

/**
 * Device-local persistence for explicit top-level view mode ("library" | "editor").
 * Returns null when unset so startup falls back to "library" (套路库) unless
 * overridden by unsaved editor drafts or higher-priority flows.
 */
export function createViewModePreference(getStorage, getScope) {
  function key() {
    return viewModeStorageKey(resolveScopeValue(getScope))
  }

  function read() {
    try {
      const storage = resolveStorage(getStorage)
      if (!storage || typeof storage.getItem !== 'function') return null
      const value = storage.getItem(key())
      return value === 'library' || value === 'editor' ? value : null
    } catch {
      return null
    }
  }

  function write(viewMode) {
    if (viewMode !== 'library' && viewMode !== 'editor') {
      return { ok: false, value: read() }
    }
    try {
      const storage = resolveStorage(getStorage)
      if (!storage || typeof storage.setItem !== 'function') {
        return { ok: false, value: read() }
      }
      storage.setItem(key(), viewMode)
      return { ok: true, value: viewMode }
    } catch {
      return { ok: false, value: read() }
    }
  }

  return { key, read, write }
}

/**
 * Device-local persistence for tutorial / spotlight tour completion flags,
 * isolated per entry, path, guest, account, and channel ("library-tutorial" | "editor-spotlight").
 */
export function createTourSeenPreference(getStorage, getScope, channel) {
  function key() {
    return tourSeenStorageKey(resolveScopeValue(getScope), channel)
  }

  function read() {
    try {
      const storage = resolveStorage(getStorage)
      if (!storage || typeof storage.getItem !== 'function') return false
      return storage.getItem(key()) === '1'
    } catch {
      return false
    }
  }

  function write(seen) {
    const target = Boolean(seen)
    try {
      const storage = resolveStorage(getStorage)
      if (!storage || typeof storage.setItem !== 'function' || typeof storage.removeItem !== 'function') {
        return { ok: false, value: read() }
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
 * Device-local persistence for genuine tutorial completion flags (distinct from "seen/skipped"),
 * isolated per entry, path, guest, account, and channel.
 * Historical records that only have `tour-seen` return `false` here so skipped/unknown tours
 * are never misidentified as completed.
 */
export function createTourCompletedPreference(getStorage, getScope, channel) {
  function key() {
    return tourCompletedStorageKey(resolveScopeValue(getScope), channel)
  }

  function read() {
    try {
      const storage = resolveStorage(getStorage)
      if (!storage || typeof storage.getItem !== 'function') return false
      return storage.getItem(key()) === '1'
    } catch {
      return false
    }
  }

  function write(completed) {
    const target = Boolean(completed)
    try {
      const storage = resolveStorage(getStorage)
      if (!storage || typeof storage.setItem !== 'function' || typeof storage.removeItem !== 'function') {
        return { ok: false, value: read() }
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

export function clearLibrarySession(getStorage, scope) {
  try {
    const storage = resolveStorage(getStorage)
    if (!storage || typeof storage.removeItem !== 'function') return false
    storage.removeItem(librarySessionStorageKey(resolveScopeValue(scope)))
    return true
  } catch {
    return false
  }
}

/**
 * Tab-local temporary UI session store for 套路库 refresh recovery and active view tracking.
 * Stores only minimal pure-ID UI state (never business payloads, notes, or cross-user secrets),
 * strictly isolated by entry/path/guest/account scope, and fails safely when storage is blocked.
 */
export function createLibrarySessionStore(getStorage, getScope) {
  function key() {
    return librarySessionStorageKey(resolveScopeValue(getScope))
  }

  function read() {
    try {
      const storage = resolveStorage(getStorage)
      if (!storage || typeof storage.getItem !== 'function') return null
      const raw = storage.getItem(key())
      if (!raw) return null
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) return null
      if (parsed.viewMode !== 'library' && parsed.viewMode !== 'editor') return null
      return parsed
    } catch {
      return null
    }
  }

  function write(payload) {
    if (!payload || typeof payload !== 'object' || payload.v !== 1) {
      return { ok: false }
    }
    if (payload.viewMode !== 'library' && payload.viewMode !== 'editor') {
      return { ok: false }
    }
    try {
      const storage = resolveStorage(getStorage)
      if (!storage || typeof storage.setItem !== 'function') return { ok: false }
      storage.setItem(key(), JSON.stringify(payload))
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  function clear() {
    return clearLibrarySession(getStorage, getScope)
  }

  return { key, read, write, clear }
}

export function resolveInitialViewMode({
  storedViewMode = null,
  hasUnsavedEditorDraft = false,
  hasPendingSignInDraft = false,
  sessionViewMode = null,
  hasRestoredLibrarySession = false,
} = {}) {
  if (hasPendingSignInDraft) return 'editor'
  if (sessionViewMode === 'library' || hasRestoredLibrarySession) return 'library'
  if (sessionViewMode === 'editor') return 'editor'
  if (hasUnsavedEditorDraft) return 'editor'
  if (storedViewMode === 'editor' || storedViewMode === 'library') return storedViewMode
  return 'library'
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
