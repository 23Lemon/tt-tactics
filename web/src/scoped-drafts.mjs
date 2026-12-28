import { createDraftStorage, draftModes, draftStorageKey } from "../../app/rally/draft-storage.mjs"
import { buildRoutineSteps, getStatus, hasUnsavedWork } from "../../app/rally/rally-domain.mjs"
import { clearLibrarySession, resolveWebStartupScope } from "../../app/rally/startup-preference.mjs"
import { validateSteps } from "../../lib/table-tennis/catalog.mjs"

export const WEB_AUTH_CHANNEL = "tt-tactics:web:auth"
export const WEB_AUTH_SCOPE_KEY = "tt-tactics:web:auth-scope:v1"

/**
 * Derive a strictly isolated draft scope string for the independent web app.
 * - Guest: "web:guest"
 * - Verified signed-in account: "web:user:<userId>"
 * Never collides with GitHub Pages ("/tt-tactics/") or ChatGPT Site ("account" / "guest").
 */
export function resolveWebDraftScope(accountId) {
  if (typeof accountId === "string" && accountId.trim()) {
    return `web:user:${accountId.trim()}`
  }
  return "web:guest"
}

export function createWebDraftStorage(accountId, getStorage = () => window.localStorage) {
  const scope = resolveWebDraftScope(accountId)
  return createDraftStorage(getStorage, () => scope)
}

/**
 * Inspect unsaved drafts strictly within the specified accountId (or guest when null).
 * Fail-closed: reports unreadable/corrupted draft entries and storage read errors explicitly
 * instead of silently dropping them, and captures rawDrafts for snapshot integrity binding.
 */
export function inspectWebDrafts(accountId, storage = globalThis.localStorage) {
  const scope = resolveWebDraftScope(accountId)
  const modes = []
  const drafts = {}
  const rawDrafts = {}
  const completeRoutines = []
  let incompleteCount = 0
  let unreadableCount = 0
  let storageError = null

  for (const mode of draftModes) {
    let raw = null
    try {
      if (!storage || typeof storage.getItem !== "function") {
        throw new Error("本机草稿存储不可用。")
      }
      raw = storage.getItem(draftStorageKey(scope, mode))
    } catch (error) {
      storageError = error instanceof Error ? error.message : "无法读取本机草稿存储。"
      unreadableCount += 1
      continue
    }

    if (raw === null || raw === undefined || raw === "") continue
    rawDrafts[mode] = raw

    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      modes.push(mode)
      unreadableCount += 1
      continue
    }

    const draft = parsed?.draft
    if (!draft || draft.mode !== mode) {
      modes.push(mode)
      unreadableCount += 1
      continue
    }
    if (!hasUnsavedWork(draft)) continue

    modes.push(mode)
    drafts[mode] = draft

    try {
      const status = getStatus(draft)
      if (status?.complete) {
        const steps = validateSteps(mode, buildRoutineSteps(draft))
        if (steps) {
          const baseTitle = draft.saved?.title?.trim() || (mode === "serve" ? "未保存发球草稿" : "未保存接发草稿")
          completeRoutines.push({
            title: (draft.saved?.title?.trim() ? `${baseTitle}（本机草稿）`.slice(0, 60).trim() : baseTitle.slice(0, 60).trim()) || "未保存草稿",
            mode,
            myHand: draft.myHand ?? "right",
            hand: draft.hand ?? "right",
            status: draft.saved?.status ?? "practice",
            category: draft.saved?.category ?? "",
            note: draft.saved?.note ?? "",
            steps,
            reviews: [],
          })
          continue
        }
      }
    } catch { /* Treat failed validation as incomplete draft so fail-closed export catches it. */ }
    incompleteCount += 1
  }

  return {
    scope,
    hasUnsaved: modes.length > 0 || unreadableCount > 0,
    count: modes.length,
    modes,
    drafts,
    rawDrafts,
    completeRoutines,
    incompleteCount,
    unreadableCount,
    storageError,
  }
}

/**
 * Synchronously compare all draft slots for the given accountId against expectedRawDrafts.
 * Fail-closed: if storage throws on read, returns matched: false.
 */
export function verifyWebDraftsMatch(accountId, expectedRawDrafts = {}, storage = globalThis.localStorage) {
  const scope = resolveWebDraftScope(accountId)
  const changedModes = []
  for (const mode of draftModes) {
    try {
      if (!storage || typeof storage.getItem !== "function") {
        return { matched: false, changedModes: [...draftModes], storageError: true }
      }
      const raw = storage.getItem(draftStorageKey(scope, mode))
      const liveValue = raw === null || raw === undefined || raw === "" ? null : raw
      const expectedValue =
        expectedRawDrafts && typeof expectedRawDrafts[mode] === "string" && expectedRawDrafts[mode] !== ""
          ? expectedRawDrafts[mode]
          : null
      if (liveValue !== expectedValue) {
        changedModes.push(mode)
      }
    } catch {
      return { matched: false, changedModes: [...draftModes], storageError: true }
    }
  }
  return { matched: changedModes.length === 0, changedModes, storageError: false }
}

/**
 * Synchronously check ALL draft slots against expectedRawDrafts and remove ONLY IF unchanged.
 * Prevents deleting a draft written by a sibling tab right before logout cleanup.
 */
export function clearWebDraftsIfUnchanged(accountId, expectedRawDrafts = {}, storage = globalThis.localStorage) {
  const check = verifyWebDraftsMatch(accountId, expectedRawDrafts, storage)
  if (!check.matched) {
    return { cleared: false, changed: true, changedModes: check.changedModes, removed: 0 }
  }
  const removed = clearWebDrafts(accountId, storage)
  return { cleared: true, changed: false, changedModes: [], removed }
}

/**
 * Thoroughly remove all draft keys strictly for the given accountId (or guest when null).
 * Never touches guest drafts when clearing a signed-in account, and never touches other accounts.
 */
export function clearWebDrafts(
  accountId,
  storage = globalThis.localStorage,
  sessionStorageImpl = globalThis.sessionStorage,
) {
  const scope = resolveWebDraftScope(accountId)
  let removed = 0
  for (const mode of draftModes) {
    try {
      const key = draftStorageKey(scope, mode)
      if (storage?.getItem(key) !== null && storage?.getItem(key) !== undefined) {
        removed += 1
      }
      storage?.removeItem(key)
    } catch { /* Best-effort cleanup. */ }
  }
  clearLibrarySession(sessionStorageImpl, resolveWebStartupScope(accountId))
  return removed
}

export function publishAuthScopeChange(
  accountId,
  {
    reason = "auth-changed",
    previousAccountId = null,
    storage = globalThis.localStorage,
    BroadcastChannelImpl = globalThis.BroadcastChannel,
  } = {},
) {
  const scope = resolveWebDraftScope(accountId)
  const payload = {
    scope,
    accountId: accountId ?? null,
    previousAccountId: previousAccountId ?? null,
    reason,
    at: Date.now(),
    nonce: Math.random().toString(36).slice(2, 10),
  }
  try {
    storage?.setItem(WEB_AUTH_SCOPE_KEY, JSON.stringify(payload))
  } catch { /* Storage unavailable must not break sign-in/sign-out. */ }
  if (typeof BroadcastChannelImpl === "function") {
    try {
      const channel = new BroadcastChannelImpl(WEB_AUTH_CHANNEL)
      channel.postMessage({ type: "auth-changed", ...payload })
      channel.close()
    } catch { /* Cross-tab channel is best-effort. */ }
  }
}

export function subscribeAuthScopeChanges(
  listener,
  { targetWindow = globalThis.window, BroadcastChannelImpl = globalThis.BroadcastChannel } = {},
) {
  let channel = null
  const onMessage = (event) => {
    if (event?.data?.type === "auth-changed") listener(event.data)
  }
  const onStorage = (event) => {
    if (event.key !== WEB_AUTH_SCOPE_KEY || !event.newValue) return
    try {
      listener(JSON.parse(event.newValue))
    } catch { /* Ignore malformed cross-tab event. */ }
  }

  try {
    if (typeof BroadcastChannelImpl === "function") {
      channel = new BroadcastChannelImpl(WEB_AUTH_CHANNEL)
      channel.addEventListener("message", onMessage)
    }
  } catch { /* Storage event fallback remains active. */ }

  targetWindow?.addEventListener?.("storage", onStorage)

  return () => {
    targetWindow?.removeEventListener?.("storage", onStorage)
    if (channel) {
      channel.removeEventListener("message", onMessage)
      channel.close()
    }
  }
}
