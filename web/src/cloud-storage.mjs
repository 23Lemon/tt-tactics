import { createRoutineId } from "../../app/rally/routine-id.mjs"
import {
  isAccountPreference,
  normalizePreferencePatch,
  normalizePreferenceSnapshot,
} from "../../lib/table-tennis/preferences.mjs"
import { reviewRevision } from "../../lib/table-tennis/round-review.mjs"
import { exportRoutine, importRoutine } from "../../lib/table-tennis/sharing.mjs"

export const EXPECTED_ACCOUNT_HEADER = "X-TT-Expected-Account"

export function isTransientNetworkError(error) {
  if (!error) return false
  if (error.code === "NETWORK_ERROR" || error.code === "REQUEST_TIMEOUT") return true
  if (error.status === 0 || error.status === 408 || error.status === 429) return true
  if (error.status === 500 || error.status === 502 || error.status === 503 || error.status === 504) return true
  return false
}

const REAUTH_ONLY_ERROR_CODES = new Set([
  "INVALID_PASSWORD",
  "INVALID_TOTP",
  "TOTP_REPLAYED",
  "INVALID_RECOVERY_CODE",
])

export function isAuthFailureError(error) {
  if (!error) return false
  if (REAUTH_ONLY_ERROR_CODES.has(error.code)) return false
  return error.status === 401 || error.code === "ACCOUNT_MISMATCH" || error.code === "SESSION_DISPOSED"
}

export function createCloudStorage({
  accountId,
  fetchImpl = (...args) => globalThis.fetch(...args),
  targetWindow = () => globalThis.window,
  targetDocument = () => globalThis.document,
  BroadcastChannelImpl = () => globalThis.BroadcastChannel,
  onAuthMismatch = () => {},
} = {}) {
  if (typeof accountId !== "string" || !accountId.trim()) {
    throw new Error("createCloudStorage requires a verified accountId.")
  }
  const expectedAccount = accountId.trim()
  const changeEvent = `tt-tactics:web:cloud:${expectedAccount}:changed`
  const channelName = `tt-tactics:web:cloud:${expectedAccount}`
  let authMismatchHandler = onAuthMismatch
  let disposed = false
  const inFlightControllers = new Set()

  function assertActive() {
    if (!disposed) return
    const error = new Error("当前账号会话已切换或已退出，已拦截过期请求。")
    error.status = 409
    error.code = "SESSION_DISPOSED"
    throw error
  }

  function dispose() {
    if (disposed) return
    disposed = true
    authMismatchHandler = () => {}
    for (const controller of inFlightControllers) {
      try {
        controller.abort()
      } catch { /* Ignore abort failures. */ }
    }
    inFlightControllers.clear()
  }

  function notifyAuthMismatch(info) {
    if (disposed) return
    authMismatchHandler?.(info)
  }

  function notify() {
    if (disposed) return
    const win = targetWindow()
    try {
      win?.dispatchEvent?.(new Event(changeEvent))
    } catch { /* Best-effort local notification. */ }
    const BC = BroadcastChannelImpl()
    if (typeof BC === "function") {
      try {
        const channel = new BC(channelName)
        channel.postMessage("changed")
        channel.close()
      } catch { /* Cross-tab channel is optional. */ }
    }
  }

  async function requestJson(method = "GET", body, path = "/api/routines") {
    assertActive()
    const headers = {
      [EXPECTED_ACCOUNT_HEADER]: expectedAccount,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    }

    const controller = typeof AbortController === "function" ? new AbortController() : null
    if (controller) inFlightControllers.add(controller)

    let response
    try {
      response = await fetchImpl(path, {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers,
        ...(controller ? { signal: controller.signal } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    } catch {
      if (disposed) assertActive()
      const error = new Error("网络连接失败，请稍后重试。")
      error.status = 0
      error.code = "NETWORK_ERROR"
      throw error
    } finally {
      if (controller) inFlightControllers.delete(controller)
    }

    assertActive()
    if (response.status === 502 || response.status === 504) {
      const error = new Error("当前无法连接本地服务，请稍后重试。")
      error.status = response.status
      error.code = "NETWORK_ERROR"
      throw error
    }

    const payload = await response.json().catch(() => ({}))
    assertActive()
    if (!response.ok) {
      const error = new Error(payload?.error || "暂时无法同步套路，请稍后重试。")
      error.status = response.status
      error.code = payload?.code ?? null
      if (response.status === 409 && isAccountPreference(payload?.current)) {
        error.current = payload.current
      }
      if (
        (response.status === 401 && !REAUTH_ONLY_ERROR_CODES.has(payload?.code)) ||
        payload?.code === "ACCOUNT_MISMATCH"
      ) {
        const deletedAccountConfirmed = Boolean(
          payload?.code === "ACCOUNT_DELETED" &&
            payload?.deletedAccountMatchesExpected === true &&
            typeof payload?.deletedAccountId === "string" &&
            payload.deletedAccountId.trim() === expectedAccount,
        )
        notifyAuthMismatch({
          status: response.status,
          code: payload?.code ?? "UNAUTHORIZED",
          expectedAccount,
          deletedAccountConfirmed,
          deletedAccountId: deletedAccountConfirmed ? expectedAccount : null,
        })
      }
      throw error
    }
    return payload
  }

  async function listRoutines() {
    const response = await requestJson("GET", undefined, "/api/routines")
    if (!Array.isArray(response.items)) throw new Error("套路库返回的数据不完整，请重新读取。")
    return response.items
  }

  async function saveRoutine(value, { newId } = {}) {
    const update = Boolean(value.id) && !newId
    if (update && (!Number.isSafeInteger(value.revision) || value.revision < 1)) {
      throw new Error("请从套路库重新打开这条套路，再保存修改。")
    }
    const fields = importRoutine(exportRoutine({ ...value, note: value.note ?? "", status: value.status ?? "practice" }, true))
    const body = {
      ...fields,
      id: update ? value.id : (newId ?? createRoutineId()),
      ...(update ? { revision: value.revision } : {}),
    }
    const response = await requestJson(update ? "PUT" : "POST", body, "/api/routines")
    if (!response.item) throw new Error("未收到保存结果，请重试。")
    notify()
    return response.item
  }

  async function saveRoundReview(id, round) {
    const { reviews } = await requestJson("PATCH", { id, round }, "/api/routines")
    if (!Array.isArray(reviews)) throw new Error("未收到复盘保存结果，请重试。")
    notify()
    return reviews
  }

  async function updateRoundSummary(id, roundId, previous, summary) {
    const { reviews } = await requestJson("PATCH", { id, roundId, previous, summary }, "/api/routines")
    if (!Array.isArray(reviews)) throw new Error("未收到实战小结保存结果，请重试。")
    notify()
    return reviews
  }

  async function updateRoundLastReply(id, roundId, index, previous, rate) {
    const { reviews } = await requestJson(
      "PATCH",
      { id, roundId, index, previous: previous ?? null, rate },
      "/api/routines",
    )
    if (!Array.isArray(reviews)) throw new Error("未收到末板回球率保存结果，请重试。")
    notify()
    return reviews
  }

  async function setRoutineCategories(items, category) {
    const records = items.map(({ id, revision }) => ({ id, revision }))
    await requestJson("PATCH", { action: "categories", records, category }, "/api/routines")
    notify()
  }

  async function deleteRoutine(item) {
    await requestJson(
      "DELETE",
      { id: item.id, revision: item.revision, reviewRevision: await reviewRevision(item.reviews ?? []) },
      "/api/routines",
    )
    notify()
  }

  async function listTrashedRoutines() {
    const response = await requestJson("GET", undefined, "/api/routines/trash")
    if (!Array.isArray(response.items)) throw new Error("回收站数据不完整，请重新读取。")
    return {
      items: response.items,
      retentionMs: Number.isSafeInteger(response.retentionMs) ? response.retentionMs : 30 * 24 * 60 * 60 * 1000,
    }
  }

  async function restoreTrashedRoutine(item) {
    const response = await requestJson(
      "POST",
      {
        id: item.id,
        ...(Number.isSafeInteger(item.revision) ? { revision: item.revision } : {}),
      },
      "/api/routines/trash/restore",
    )
    if (!response.item) throw new Error("未收到恢复结果，请重试。")
    notify()
    return response.item
  }

  async function permanentlyDeleteTrashedRoutine(item) {
    const response = await requestJson(
      "DELETE",
      {
        id: item.id,
        revision: item.revision,
        reviewRevision: await reviewRevision(item.reviews ?? []),
      },
      "/api/routines/trash",
    )
    return response
  }

  async function emptyTrash() {
    return requestJson("POST", {}, "/api/routines/trash/empty")
  }

  async function exportAccountArchive() {
    return requestJson("GET", undefined, "/api/account/export")
  }

  async function getAccountDeletionStatus() {
    const response = await requestJson("GET", undefined, "/api/account/deletion")
    return response.deletion ?? { status: "active" }
  }

  async function requestAccountDeletion({ currentPassword, confirmEmail, confirmIdentifier, totpCode, recoveryCode, reason = "" }) {
    const response = await requestJson(
      "POST",
      {
        currentPassword,
        confirmEmail: confirmEmail ?? confirmIdentifier ?? "",
        ...(confirmIdentifier ? { confirmIdentifier } : {}),
        ...(totpCode ? { totpCode } : {}),
        ...(recoveryCode ? { recoveryCode } : {}),
        ...(reason ? { reason } : {}),
      },
      "/api/account/deletion/request",
    )
    return response.deletion
  }

  async function cancelAccountDeletion() {
    const response = await requestJson("POST", {}, "/api/account/deletion/cancel")
    return response.deletion ?? { status: "active" }
  }

  async function importRoutineLibraryDetailed(backup, importId) {
    const response = await requestJson(
      "POST",
      { backup, importId: importId ?? createRoutineId() },
      "/api/routines/import?verifyLive=1",
    )
    if (!Number.isSafeInteger(response.count) || response.count < 0) {
      throw new Error("未收到导入结果，请重试。")
    }
    if (response.count) notify()
    return {
      count: response.count,
      alreadyImported: Boolean(response.alreadyImported),
      intact: response.intact === undefined ? null : Boolean(response.intact),
      liveVerifiedCount: Number.isSafeInteger(response.liveVerifiedCount) ? response.liveVerifiedCount : null,
      missingCount: Number.isSafeInteger(response.missingCount) ? response.missingCount : 0,
      modifiedCount: Number.isSafeInteger(response.modifiedCount) ? response.modifiedCount : 0,
    }
  }

  async function restoreRoutineLibrary(backup, importId) {
    const result = await importRoutineLibraryDetailed(backup, importId)
    return result.count
  }

  function subscribeRoutines(listener) {
    const win = targetWindow()
    const doc = targetDocument()
    const BC = BroadcastChannelImpl()
    let channel = null
    try {
      if (typeof BC === "function") channel = new BC(channelName)
    } catch { /* Visibility refresh remains available. */ }
    const visible = () => {
      if (doc?.visibilityState === "visible") listener()
    }
    win?.addEventListener?.(changeEvent, listener)
    doc?.addEventListener?.("visibilitychange", visible)
    channel?.addEventListener("message", listener)
    return () => {
      win?.removeEventListener?.(changeEvent, listener)
      doc?.removeEventListener?.("visibilitychange", visible)
      channel?.close()
    }
  }

  // Account-only preferences adapter: never reads or deletes guest localStorage behind the user's back.
  const preferencesAdapter = {
    async load() {
      const data = await requestJson("GET", undefined, "/api/preferences")
      if (!isAccountPreference(data)) throw new Error("无法解析账号偏好设置。")
      if (data.account !== expectedAccount) {
        const error = new Error("当前登录账号已切换，已阻止跨账号读取，请刷新后重试。")
        error.status = 409
        error.code = "ACCOUNT_MISMATCH"
        notifyAuthMismatch({ status: 409, code: "ACCOUNT_MISMATCH", expectedAccount })
        throw error
      }
      return normalizePreferenceSnapshot(data)
    },
    async write(base, patchOrGroups) {
      const normalized = normalizePreferencePatch(base, patchOrGroups)
      const body = {
        account: expectedAccount,
        revision: base.revision,
        ...normalized.changes,
        ...(Object.hasOwn(normalized.changes, "defaultRubbers") ? { defaultRubbers: normalized.defaultRubbers } : {}),
      }
      const data = await requestJson("PUT", body, "/api/preferences")
      if (!isAccountPreference(data)) throw new Error("未收到偏好保存结果，请重试。")
      return normalizePreferenceSnapshot(data)
    },
  }

  return {
    accountId: expectedAccount,
    listRoutines,
    saveRoutine,
    saveRoundReview,
    updateRoundSummary,
    updateRoundLastReply,
    setRoutineCategories,
    deleteRoutine,
    listTrashedRoutines,
    restoreTrashedRoutine,
    permanentlyDeleteTrashedRoutine,
    emptyTrash,
    exportAccountArchive,
    getAccountDeletionStatus,
    requestAccountDeletion,
    cancelAccountDeletion,
    restoreRoutineLibrary,
    importRoutineLibraryDetailed,
    subscribeRoutines,
    preferencesAdapter,
    notify,
    setAuthMismatchHandler(handler) {
      authMismatchHandler = typeof handler === "function" ? handler : () => {}
    },
    dispose,
    isDisposed: () => disposed,
  }
}
