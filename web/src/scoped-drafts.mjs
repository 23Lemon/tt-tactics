import { createDraftStorage } from "../../app/rally/draft-storage.mjs"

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

export function publishAuthScopeChange(accountId, { storage = globalThis.localStorage, BroadcastChannelImpl = globalThis.BroadcastChannel } = {}) {
  const scope = resolveWebDraftScope(accountId)
  const payload = { scope, accountId: accountId ?? null, at: Date.now() }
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

export function subscribeAuthScopeChanges(listener, { targetWindow = globalThis.window, BroadcastChannelImpl = globalThis.BroadcastChannel } = {}) {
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
