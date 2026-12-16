import { clearPendingServerSignOut, setPendingServerSignOut } from "./account-session-store.mjs"
import { isTransientNetworkError } from "./cloud-storage.mjs"
import { publishAuthScopeChange } from "./scoped-drafts.mjs"

export const LOGOUT_MODES = {
  SYNC: "sync_then_logout",
  EXPORT: "export_then_logout",
  DISCARD: "discard_and_logout",
}

/**
 * Execute an explicit 3-option active logout for the signed-in account:
 * - "sync_then_logout": flush offline queue first; abort if any queue item remains or unacknowledged drafts remain.
 * - "export_then_logout": build & download a full v1-v7 JSON backup first; abort if export fails.
 * - "discard_and_logout": discard unsynced local changes explicitly chosen by the user.
 *
 * Only after the chosen step succeeds do we sign out and thoroughly purge this account's
 * local IndexedDB cache, offline queue, preferences cache, and drafts.
 */
export async function executeProtectedLogout({
  mode,
  accountId,
  offlineStorage,
  authClient,
  onDownloadBackup = null,
  storage = globalThis.localStorage,
  BroadcastChannelImpl = globalThis.BroadcastChannel,
} = {}) {
  if (!Object.values(LOGOUT_MODES).includes(mode)) {
    throw new Error("无效的退出选项。")
  }
  if (typeof accountId !== "string" || !accountId.trim()) {
    throw new Error("缺少待退出账号标识。")
  }
  const expectedAccount = accountId.trim()
  let exported = null
  let syncedCount = 0

  if (mode === LOGOUT_MODES.SYNC) {
    const flushResult = await offlineStorage.flushQueue({ manual: true })
    syncedCount = flushResult?.uploadedCount ?? 0
    if (flushResult?.authBlocked) {
      const error = new Error("当前会话已过期，无法先同步待传记录。请先选择「导出 JSON 备份后再退出」或重新登录后再同步。")
      error.code = "AUTH_EXPIRED"
      throw error
    }
    const after = await offlineStorage.inspectUnsyncedChanges()
    if (after.sourceDeletedCount > 0) {
      const error = new Error(
        `仍有 ${after.sourceDeletedCount} 条实战对应的远端套路已删除，无法自动同步。请先在同步队列中恢复或导出备份后再退出。`,
      )
      error.code = "SOURCE_DELETED_PENDING"
      throw error
    }
    if (after.totalCount > 0) {
      const error = new Error(
        `仍有 ${after.totalCount} 条待传实战尚未同步成功（可能处于离线状态）。未放弃任何本地变更，请联网重试或改选「导出备份后再退出」。`,
      )
      error.code = "SYNC_INCOMPLETE"
      throw error
    }
    if (after.draftsInfo.hasUnsaved) {
      const error = new Error(
        `待传实战已全部同步，但仍有 ${after.draftsInfo.count} 份未保存的套路草稿。请先取消退出并在工作台保存，或改选「导出备份后再退出」/「放弃变更并退出」。`,
      )
      error.code = "UNSAVED_DRAFTS_REMAIN"
      throw error
    }
  } else if (mode === LOGOUT_MODES.EXPORT) {
    if (typeof onDownloadBackup !== "function") {
      throw new Error("当前环境无法触发备份文件下载，已取消退出以保护数据。")
    }
    exported = await offlineStorage.buildFullLocalExportJson()
    await onDownloadBackup(exported.json, exported.filename, exported)
  }

  // Attempt server sign-out. If offline during EXPORT or DISCARD, mark pending server sign-out
  // so the HttpOnly session cookie is revoked immediately once network returns.
  let serverSignedOut = false
  try {
    await authClient.signOut()
    serverSignedOut = true
    clearPendingServerSignOut(storage)
  } catch (error) {
    if (mode === LOGOUT_MODES.SYNC || !isTransientNetworkError(error)) {
      throw error
    }
    setPendingServerSignOut(expectedAccount, storage)
  }

  await offlineStorage.purgeLocalAccountData()
  publishAuthScopeChange(null, {
    reason: "sign-out",
    previousAccountId: expectedAccount,
    storage,
    BroadcastChannelImpl,
  })

  return {
    mode,
    accountId: expectedAccount,
    syncedCount,
    exported,
    serverSignedOut,
    pendingServerSignOut: !serverSignedOut,
  }
}
