import { createDraftStorage, draftModes, draftStorageKey } from "../../app/rally/draft-storage.mjs"
import { buildRoutineSteps, getStatus, hasUnsavedWork } from "../../app/rally/rally-domain.mjs"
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
 * Returns complete valid routines (exportable in v1-v7 JSON) and incomplete draft count.
 */
export function inspectWebDrafts(accountId, storage = globalThis.localStorage) {
  const scope = resolveWebDraftScope(accountId)
  const modes = []
  const drafts = {}
  const completeRoutines = []
  let incompleteCount = 0

  for (const mode of draftModes) {
    try {
      const raw = storage?.getItem(draftStorageKey(scope, mode))
      if (!raw) continue
      const parsed = JSON.parse(raw)
      const draft = parsed?.draft
      if (!draft || draft.mode !== mode || !hasUnsavedWork(draft)) continue
      modes.push(mode)
      drafts[mode] = draft

      const status = getStatus(draft)
      if (status?.complete) {
        const steps = validateSteps(mode, buildRoutineSteps(draft))
        if (steps) {
          const baseTitle = draft.saved?.title?.trim() || (mode === "serve" ? "未保存发球草稿" : "未保存接发草稿")
          completeRoutines.push({
            title: draft.saved?.title?.trim() ? `${baseTitle}（本机草稿）`.slice(0, 60) : baseTitle,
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
      incompleteCount += 1
    } catch { /* Ignore corrupted draft entries. */ }
  }

  return {
    scope,
    hasUnsaved: modes.length > 0,
    count: modes.length,
    modes,
    drafts,
    completeRoutines,
    incompleteCount,
  }
}

/**
 * Thoroughly remove all draft keys strictly for the given accountId (or guest when null).
 * Never touches guest drafts when clearing a signed-in account, and never touches other accounts.
 */
export function clearWebDrafts(accountId, storage = globalThis.localStorage) {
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
