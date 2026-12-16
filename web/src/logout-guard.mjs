import { clearPendingServerSignOut, setPendingServerSignOut } from "./account-session-store.mjs"
import { isTransientNetworkError } from "./cloud-storage.mjs"
import { publishAuthScopeChange } from "./scoped-drafts.mjs"

export const LOGOUT_MODES = {
  SYNC: "sync_then_logout",
  EXPORT: "export_then_logout",
  DISCARD: "discard_and_logout",
}

/**
 * Step 1 of two-step export-then-logout:
 * Fail-closed build & trigger download ONLY; NEVER signs out or deletes local data yet.
 * Returns receipt bound to snapshotHash for Step 2 confirmation.
 */
export async function prepareLogoutExport({ offlineStorage, onDownloadBackup }) {
  if (typeof onDownloadBackup !== "function") {
    throw new Error("当前环境无法触发备份文件下载，已保留本机数据。")
  }
  const exported = await offlineStorage.buildFullLocalExportJson()
  await onDownloadBackup(exported.json, exported.filename, exported)
  return exported
}

/**
 * Execute an explicit 3-option active logout for the signed-in account with:
 * 1. Mandatory expectedSnapshotHash verification inside the per-account exclusive lock
 *    for ALL modes (SYNC, EXPORT, AND DISCARD — including no-changes default discard!),
 *    preventing cross-tab additions/edits made after modal open or download from being wiped.
 * 2. Mandatory two-step confirmation for EXPORT (confirmedExportSaved === true).
 * 3. Account-bound POST /api/auth/sign-out (X-TT-Expected-Account) so cross-tab account switch
 *    can NEVER revoke a newly signed-in account's session.
 */
export async function executeProtectedLogout({
  mode,
  accountId,
  expectedSnapshotHash,
  confirmedExportSaved = false,
  exportedMeta = null,
  offlineStorage,
  authClient,
  storage = globalThis.localStorage,
  BroadcastChannelImpl = globalThis.BroadcastChannel,
} = {}) {
  if (!Object.values(LOGOUT_MODES).includes(mode)) {
    throw new Error("无效的退出选项。")
  }
  if (typeof accountId !== "string" || !accountId.trim()) {
    throw new Error("缺少待退出账号标识。")
  }
  if (typeof expectedSnapshotHash !== "string" || !expectedSnapshotHash.trim()) {
    const error = new Error("缺少本机数据快照校验码，已取消退出以防误删，请重新打开退出确认。")
    error.code = "SNAPSHOT_REQUIRED"
    throw error
  }
  if (mode === LOGOUT_MODES.EXPORT && confirmedExportSaved !== true) {
    const error = new Error("请先下载备份文件并勾选确认已妥善保存，再执行退出清理。")
    error.code = "EXPORT_NOT_CONFIRMED"
    throw error
  }

  const expectedAccount = accountId.trim()

  const runUnderLock = async () => {
    // 1. Fail-closed live snapshot verification under exclusive lock (blocks cross-tab additions/edits!)
    const liveBefore = await offlineStorage.inspectUnsyncedChanges()
    if (liveBefore.snapshotHash !== expectedSnapshotHash) {
      const error = new Error(
        "检测到本机账号数据刚刚发生变动（例如其他标签页新增了实战记录或编辑了草稿），已中止退出并刷新最新状态，请重新核对或重新导出备份后再确认。",
      )
      error.code = "LOCAL_STATE_CHANGED"
      error.latestInspection = liveBefore
      throw error
    }

    let syncedCount = 0
    if (mode === LOGOUT_MODES.SYNC) {
      const flushResult = await offlineStorage.flushQueue({ manual: true, alreadyHoldingLock: true })
      syncedCount = flushResult?.uploadedCount ?? 0
      if (flushResult?.authBlocked) {
        const error = new Error(
          "当前会话已过期，无法先同步待传记录。请先选择「导出 JSON 备份后再退出」或重新登录后再同步。",
        )
        error.code = "AUTH_EXPIRED"
        throw error
      }
      const after = await offlineStorage.inspectUnsyncedChanges()
      if (after.sourceDeletedCount > 0) {
        const error = new Error(
          `仍有 ${after.sourceDeletedCount} 条实战对应的远端套路已删除，无法自动同步。请先在同步队列中恢复或导出备份后再退出。`,
        )
        error.code = "SOURCE_DELETED_PENDING"
        error.latestInspection = after
        throw error
      }
      if (after.totalCount > 0) {
        const error = new Error(
          `仍有 ${after.totalCount} 条待传实战尚未同步成功（可能处于离线状态）。未放弃任何本地变更，请联网重试或改选「导出备份后再退出」。`,
        )
        error.code = "SYNC_INCOMPLETE"
        error.latestInspection = after
        throw error
      }
      if (after.draftsInfo.hasUnsaved) {
        const error = new Error(
          `待传实战已全部同步，但仍有 ${after.draftsInfo.count || after.draftsInfo.unreadableCount} 份未保存的套路草稿。请先取消退出并在工作台保存，或改选「导出备份后再退出」/「放弃变更并退出」。`,
        )
        error.code = "UNSAVED_DRAFTS_REMAIN"
        error.latestInspection = after
        throw error
      }
    }

    // 2. Account-bound server sign-out (X-TT-Expected-Account prevents revoking a new account signed in on another tab!)
    let serverSignedOut = false
    let accountSwitched = false
    try {
      await authClient.signOut({ expectedAccountId: expectedAccount })
      serverSignedOut = true
      clearPendingServerSignOut(expectedAccount, storage)
    } catch (error) {
      if (error?.status === 409 && error?.code === "ACCOUNT_MISMATCH") {
        // Another tab already switched to a new account: do NOT revoke the new account and do NOT set pendingSignOut!
        accountSwitched = true
        clearPendingServerSignOut(expectedAccount, storage)
      } else if (mode === LOGOUT_MODES.SYNC || !isTransientNetworkError(error)) {
        throw error
      } else {
        setPendingServerSignOut(expectedAccount, storage)
      }
    }

    // 3. Re-verify snapshot right before irreversible purge for EXPORT & DISCARD (guards against concurrent draft writes in another tab during signOut HTTP roundtrip!)
    if (mode !== LOGOUT_MODES.SYNC) {
      const liveFinal = await offlineStorage.inspectUnsyncedChanges()
      if (liveFinal.snapshotHash !== expectedSnapshotHash) {
        const error = new Error(
          "退出确认期间检测到本机数据发生新变动，已中止本地清理以防误删。请重新核对后再操作。",
        )
        error.code = "LOCAL_STATE_CHANGED"
        error.latestInspection = liveFinal
        throw error
      }
    }

    // 4. Thoroughly purge ONLY expectedAccount's local IndexedDB, drafts, and matching last-account pointer
    await offlineStorage.purgeLocalAccountData()

    if (!accountSwitched) {
      publishAuthScopeChange(null, {
        reason: "sign-out",
        previousAccountId: expectedAccount,
        storage,
        BroadcastChannelImpl,
      })
    }

    return {
      mode,
      accountId: expectedAccount,
      syncedCount,
      exported: exportedMeta,
      serverSignedOut,
      accountSwitched,
      pendingServerSignOut: !serverSignedOut && !accountSwitched,
    }
  }

  if (typeof offlineStorage.withAccountExclusiveLock === "function") {
    const locked = await offlineStorage.withAccountExclusiveLock(runUnderLock)
    if (!locked.acquired) {
      const error = new Error("另一标签页正在同步或退出当前账号，请稍候完成后重试。")
      error.code = "ACCOUNT_OP_LOCKED"
      throw error
    }
    return locked.result
  }

  return runUnderLock()
}
