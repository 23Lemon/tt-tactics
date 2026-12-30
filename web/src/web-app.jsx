import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudOff,
  Download,
  Eye,
  EyeOff,
  Laptop,
  LogOut,
  Mail,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Upload,
  User,
  UserCheck,
} from "lucide-react"
import {
  PASSWORD_MIN_LENGTH,
  validateOptionalEmail,
  validateUsername,
} from "../../lib/auth/username.mjs"
import {
  extractMyDefaults,
  formatMyDefaultsSummary,
  sameMyDefaults,
} from "../../lib/table-tennis/preferences.mjs"
import { RUBBERS } from "../../lib/table-tennis/rubbers.mjs"
import { usePreferences } from "../../app/use-preferences.js"
import RallyWorkbench from "../../app/rally/rally-workbench.jsx"
import { createDefaultNotebookPreference, resolveWebStartupScope } from "../../app/rally/startup-preference.mjs"
import { Modal } from "../../app/routine-controls.jsx"
import { QUEUE_STATUS, createIndexedDbAccountBackend } from "./account-cache.mjs"
import {
  buildExpiredAccountNotice,
  clearLastAccount,
  clearPendingServerSignOut,
  formatExpiredAccountDetail,
  isLastAccountSessionExpired,
  markAccountExpired,
  parseSessionExpiresAt,
  readLastAccount,
  reconcilePendingServerSignOut,
  resolveReloginIdentifier,
  writeActiveAccount,
} from "./account-session-store.mjs"
import { createAuthClient } from "./auth-client.mjs"
import { createGuestStore } from "./guest-store.mjs"
import { LOGOUT_MODES, executeProtectedLogout, prepareLogoutExport } from "./logout-guard.mjs"
import {
  DEFAULT_MIGRATION_MODE,
  MIGRATION_MODES,
  carryOverGuestTutorialCompletion,
  createMigrationCoordinator,
  shouldPromptGuestMigration,
} from "./migration.mjs"
import { createOfflineAccountStorage } from "./offline-account-storage.mjs"
import {
  resolveDeletedAccountSessionDecision,
  shouldPurgeOnAuthMismatch,
} from "./account-deletion-guard.mjs"
import {
  clearWebDrafts,
  createWebDraftStorage,
  publishAuthScopeChange,
  subscribeAuthScopeChanges,
} from "./scoped-drafts.mjs"

const EMPTY_SYNC_STATUS = {
  items: [],
  totalCount: 0,
  pendingCount: 0,
  syncingCount: 0,
  retryingCount: 0,
  failedCount: 0,
  sourceDeletedCount: 0,
  authPausedCount: 0,
  sourceDeletedGroups: [],
  isOffline: false,
  lastSyncedAt: null,
  lastError: null,
}

function downloadJsonFile(json, filename) {
  const blob = new Blob([json], { type: "application/json" })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function formatAccountLabel(user) {
  if (!user) return "云端球友"
  return user.name || (user.username ? `@${user.username}` : "") || user.email || "云端球友"
}

function formatAccountSubline(user) {
  if (!user) return ""
  const parts = []
  if (user.username) parts.push(`@${user.username}`)
  if (user.email && user.emailVerified) parts.push(user.email)
  else if (user.pendingEmail || user.email) parts.push(`待验证：${user.pendingEmail || user.email}`)
  else parts.push("未绑定邮箱")
  return parts.join(" · ")
}

function PasswordField({
  label,
  value,
  onChange,
  disabled = false,
  required = false,
  minLength,
  maxLength = 128,
  autoComplete,
  enterKeyHint,
  placeholder,
  errorText = "",
  hintText = "",
  toggleLabel = "密码",
  inputName,
}) {
  const [visible, setVisible] = useState(false)
  return (
    <label className="web-field">
      <span>{label}</span>
      <div className="web-password-wrap">
        <input
          type={visible ? "text" : "password"}
          name={inputName}
          autoComplete={autoComplete}
          enterKeyHint={enterKeyHint}
          required={required}
          minLength={minLength}
          maxLength={maxLength}
          disabled={disabled}
          value={value}
          onChange={onChange}
          placeholder={placeholder}
          aria-invalid={errorText ? "true" : undefined}
        />
        <button
          type="button"
          className="web-password-toggle"
          disabled={disabled}
          aria-label={visible ? `隐藏${toggleLabel}` : `显示${toggleLabel}`}
          aria-pressed={visible}
          onClick={() => setVisible((prev) => !prev)}
        >
          {visible ? <EyeOff size={18} aria-hidden="true"/> : <Eye size={18} aria-hidden="true"/>}
        </button>
      </div>
      {errorText ? (
        <p className="web-field-error" role="alert">{errorText}</p>
      ) : hintText ? (
        <p className="web-field-hint">{hintText}</p>
      ) : null}
    </label>
  )
}

function buildStorageCopy(user, authStatus, syncStatus) {
  if (user) {
    const offline = authStatus === "offline-authenticated" || syncStatus?.isOffline
    const pendingSuffix =
      syncStatus?.totalCount > 0 ? `（当前有 ${syncStatus.totalCount} 条离线实战待同步）` : ""
    const displayLabel = formatAccountLabel(user)
    if (offline) {
      return {
        saveHint: `当前处于离线模式：套路修改保留在本账号（${displayLabel}）的本机草稿中，联网后再保存同步；新增实战会自动排队补传。`,
        libraryHint: `离线模式 · 账号：${displayLabel} · 正在读取本机账号缓存${pendingSuffix}。`,
        preferencesHint: "离线模式下保存的个人默认与接法偏好会暂存在本账号本机缓存，联网后自动同步云端。",
        playerDefaultsScope: "离线待同步",
        deleteHint: "联网删除云端套路后将移入 30 天回收站，可在「账号 → 30 天回收站」中一键恢复；当前离线无法直接删除云端套路。",
        deleteActionLabel: "移入回收站",
        deletedFeedback: "套路已移入 30 天回收站，可在「账号 → 30 天回收站」中一键恢复。",
      }
    }
    return {
      saveHint: `保存后将同步到当前账号（${displayLabel}）的云端套路库。`,
      libraryHint: `当前账号：${displayLabel} · 套路、笔记与实战记录已开启云端同步与本机离线缓存${pendingSuffix}。`,
      preferencesHint: "接法偏好与我的球员默认随当前登录账号同步到云端并缓存在本机，与游客数据严格隔离。",
      playerDefaultsScope: "账号云端同步",
      deleteHint: "这条套路和实战记录将移入 30 天回收站，可在「账号 → 30 天回收站」中一键恢复；满 30 天后自动彻底清理。",
      deleteActionLabel: "移入回收站",
      deletedFeedback: "套路已移入 30 天回收站，可在「账号 → 30 天回收站」中一键恢复。",
    }
  }
  const suffix =
    authStatus === "disabled" || authStatus === "unavailable"
      ? "当前为本机游客模式（离线/本地单机可用），随时可导出 JSON 备份。"
      : "当前为本机游客模式（保存在当前浏览器），登录后可选择是否迁入云端，默认保留本机副本。"
  return {
    saveHint: "保存在当前浏览器的本机游客库中，可随时导出 JSON 备份，或登录后选择迁入云端。",
    libraryHint: suffix,
    preferencesHint: "游客模式下接法偏好与个人默认仅保存在本机游客区，不与登录账号混用。",
    playerDefaultsScope: "本机游客保存",
  }
}

function summarizeGuestData(snapshot) {
  if (!snapshot?.hasGuestData) return ""
  const parts = []
  if (snapshot.routineCount > 0) {
    parts.push(`${snapshot.routineCount} 条套路${snapshot.reviewCount > 0 ? `（含 ${snapshot.reviewCount} 条实战记录）` : ""}`)
  }
  if (snapshot.guestPrefsGroups !== null) {
    parts.push("1 份本机对手接法偏好")
  }
  return parts.join("与 ")
}

function formatTime(isoOrMs) {
  if (!isoOrMs) return ""
  try {
    return new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" }).format(new Date(isoOrMs))
  } catch {
    return ""
  }
}

function queueStatusLabel(status, attempts) {
  switch (status) {
    case QUEUE_STATUS.PENDING:
      return "待传"
    case QUEUE_STATUS.SYNCING:
      return "补传中"
    case QUEUE_STATUS.RETRYING:
      return `等待重试（第 ${attempts || 1} 次）`
    case QUEUE_STATUS.FAILED:
      return "补传失败"
    case QUEUE_STATUS.SOURCE_DELETED:
      return "源套路已删除"
    case QUEUE_STATUS.AUTH_PAUSED:
      return "待原账号重登"
    default:
      return "待传"
  }
}

function MigrationModal({
  user,
  snapshot,
  coordinator,
  guestStore,
  cloudStorage,
  authClient,
  onClose,
  onCompleted,
  onSnapshotChanged,
  onAuthMismatch,
}) {
  const [mode, setMode] = useState(DEFAULT_MIGRATION_MODE)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const guestSummaryText = summarizeGuestData(snapshot)

  async function submit(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const result = await coordinator.execute({
        mode,
        expectedAccountId: user.id,
        expectedSnapshotHash: snapshot.snapshotHash,
        guestStore,
        cloudStorage,
        verifyActiveAccount: async () => {
          const current = await authClient.getSession()
          return current.status === "authenticated" ? current.user.id : null
        },
      })
      onCompleted(result)
    } catch (problem) {
      if (problem?.code === "ACCOUNT_MISMATCH") {
        onAuthMismatch()
        return
      }
      if (problem?.code === "SNAPSHOT_CHANGED") {
        onSnapshotChanged?.(problem.latestSnapshot)
        setError(problem.message)
        setBusy(false)
        return
      }
      setError(problem instanceof Error ? problem.message : "迁入失败，未删除任何本机游客数据，请重试。")
      setBusy(false)
    }
  }

  return (
    <Modal title="迁入本机游客数据？" close={busy ? () => {} : onClose}>
      <form className="web-modal-body" onSubmit={submit}>
        <div className="web-status-card">
          <span className="web-status-badge" data-tone="warm">
            <Upload size={13} aria-hidden="true"/>检测到本机游客数据
          </span>
          <strong>{guestSummaryText || "本机游客数据"}</strong>
          <p>目标账号：{formatAccountLabel(user)}（{formatAccountSubline(user)}）</p>
        </div>

        <fieldset className="web-migration-options" disabled={busy}>
          <legend>请选择迁入方式</legend>

          <label className="web-migration-option" data-selected={mode === MIGRATION_MODES.KEEP}>
            <input
              type="radio"
              name="migration-mode"
              value={MIGRATION_MODES.KEEP}
              checked={mode === MIGRATION_MODES.KEEP}
              onChange={() => setMode(MIGRATION_MODES.KEEP)}
            />
            <div>
              <strong>迁入云端并保留本机游客副本（默认）</strong>
              <span>将游客套路、笔记与实战记录复制到当前账号云端库，同时完整保留本机游客数据。</span>
            </div>
          </label>

          <label className="web-migration-option" data-selected={mode === MIGRATION_MODES.CLEAR}>
            <input
              type="radio"
              name="migration-mode"
              value={MIGRATION_MODES.CLEAR}
              checked={mode === MIGRATION_MODES.CLEAR}
              onChange={() => setMode(MIGRATION_MODES.CLEAR)}
            />
            <div>
              <strong>迁入并在确认成功后清除已迁入且未变的本机游客数据</strong>
              <span>仅在云端确认写入成功后删除本次已迁入且期间未修改的游客记录；期间新改或新增的游客数据会自动保留。</span>
            </div>
          </label>

          <label className="web-migration-option" data-selected={mode === MIGRATION_MODES.SKIP}>
            <input
              type="radio"
              name="migration-mode"
              value={MIGRATION_MODES.SKIP}
              checked={mode === MIGRATION_MODES.SKIP}
              onChange={() => setMode(MIGRATION_MODES.SKIP)}
            />
            <div>
              <strong>跳过迁入（暂不上传）</strong>
              <span>不向当前账号写入任何游客数据，保留本机游客库；之后仍可在账号弹窗中随时发起迁入。</span>
            </div>
          </label>
        </fieldset>

        <p className="web-migration-note">
          安全保障：如果迁入失败，本机游客数据绝不会被删除；网络异常后重试采用幂等编号，不会重复生成套路；游客与各账号未保存草稿始终严格隔离。
        </p>

        {error && <p className="web-error" role="alert">{error}</p>}

        <div className="web-actions">
          <button type="button" className="rally-button" disabled={busy} onClick={onClose}>稍后决定</button>
          <button type="submit" className="rally-button primary" disabled={busy}>
            {busy ? "正在处理…" : mode === MIGRATION_MODES.SKIP ? "确认跳过" : error ? "重试迁入" : "确认执行"}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function SyncQueueModal({
  user,
  syncStatus,
  offlineStorage,
  isOffline,
  onClose,
  onBanner,
}) {
  const [busyKey, setBusyKey] = useState("")
  const [error, setError] = useState("")
  const [feedback, setFeedback] = useState("")
  const [confirmDiscardId, setConfirmDiscardId] = useState("")

  const regularItems = useMemo(
    () => (syncStatus?.items ?? []).filter((item) => item.status !== QUEUE_STATUS.SOURCE_DELETED),
    [syncStatus],
  )
  const deletedGroups = syncStatus?.sourceDeletedGroups ?? []

  async function handleRetryAll() {
    if (busyKey) return
    setBusyKey("retry-all")
    setError("")
    setFeedback("")
    try {
      const result = await offlineStorage.flushQueue({ manual: true, resumeAuthPaused: true })
      if (result.uploadedCount > 0 && result.remainingCount === 0) {
        setFeedback(`已成功补传 ${result.uploadedCount} 条实战记录。`)
      } else if (result.uploadedCount > 0) {
        setFeedback(`已补传 ${result.uploadedCount} 条，剩余 ${result.remainingCount} 条待处理。`)
      } else if (result.sourceDeletedCount > 0) {
        setError("部分实战记录对应的远端套路已删除，请在下方选择恢复另存或导出备份。")
      } else if (result.transientError) {
        setError("网络仍未恢复，待传队列已安全保留，稍后将自动重试。")
      } else if (result.remainingCount === 0) {
        setFeedback("所有实战记录已同步完成。")
      }
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "补传失败，请稍后重试。")
    } finally {
      setBusyKey("")
    }
  }

  async function handleRestoreDeleted(routineId) {
    if (busyKey) return
    setBusyKey(`restore:${routineId}`)
    setError("")
    setFeedback("")
    try {
      const result = await offlineStorage.restoreDeletedRoutineAsNew(routineId)
      const msg = `已将原套路与 ${result.recoveredRounds} 条待传实战恢复另存为新套路。`
      setFeedback(msg)
      onBanner?.(msg)
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "恢复另存失败，请联网后重试或先导出备份。")
    } finally {
      setBusyKey("")
    }
  }

  async function handleExportDeleted(routineId) {
    if (busyKey) return
    setBusyKey(`export:${routineId}`)
    setError("")
    setFeedback("")
    try {
      const exported = await offlineStorage.buildRecoveryBackupJson(routineId)
      if (!exported) {
        setError("没有可导出的待恢复记录。")
        return
      }
      downloadJsonFile(exported.json, exported.filename)
      setFeedback(`已导出包含 ${exported.roundCount} 条实战记录的 JSON 备份（${exported.filename}）。`)
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "导出备份失败。")
    } finally {
      setBusyKey("")
    }
  }

  async function handleDiscardDeleted(routineId) {
    if (busyKey) return
    setBusyKey(`discard:${routineId}`)
    setError("")
    setFeedback("")
    try {
      const removed = await offlineStorage.discardDeletedRoutineGroup(routineId)
      setConfirmDiscardId("")
      setFeedback(`已放弃 ${removed} 条对应的待恢复实战记录。`)
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "放弃记录失败。")
    } finally {
      setBusyKey("")
    }
  }

  async function handleDiscardSingle(queueId) {
    if (busyKey) return
    setBusyKey(`discard-item:${queueId}`)
    setError("")
    try {
      await offlineStorage.discardQueueItems([queueId])
      setConfirmDiscardId("")
      setFeedback("已移除该条失败记录。")
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "移除失败。")
    } finally {
      setBusyKey("")
    }
  }

  async function handleExportFullBackup() {
    if (busyKey) return
    setBusyKey("export-all")
    setError("")
    try {
      const exported = await offlineStorage.buildFullLocalExportJson()
      downloadJsonFile(exported.json, exported.filename)
      setFeedback(`已导出本机账号备份（${exported.routineCount} 条套路，含 ${exported.queuedReviewCount} 条待传实战）。`)
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "导出备份失败。")
    } finally {
      setBusyKey("")
    }
  }

  return (
    <Modal title="离线缓存与实战补传队列" close={busyKey ? () => {} : onClose}>
      <div className="web-modal-body">
        <div className="web-status-card">
          <span className="web-status-badge" data-tone={isOffline ? "warm" : undefined}>
            {isOffline ? <CloudOff size={13} aria-hidden="true"/> : <Cloud size={13} aria-hidden="true"/>}
            {isOffline ? "当前离线 · 使用本地缓存" : "在线 · 已连接云端"}
          </span>
          <strong>{formatAccountLabel(user)}</strong>
          <p>
            待传队列：{syncStatus.totalCount} 条
            {syncStatus.lastSyncedAt ? ` · 最近同步：${formatTime(syncStatus.lastSyncedAt)}` : ""}
          </p>
        </div>

        {deletedGroups.length > 0 && (
          <section className="web-queue-section" aria-label="源套路已删除恢复">
            <h3 className="web-queue-heading">
              <AlertTriangle size={15} aria-hidden="true"/>远端源套路已删除（{deletedGroups.length} 组）
            </h3>
            <p className="web-migration-note">
              以下离线记录的实战所对应的云端套路已被删除，数据已安全保留在本机。请选择「恢复另存为新套路」或「导出 JSON 备份」避免数据丢失。
            </p>
            {deletedGroups.map((group) => (
              <div key={group.routineId} className="web-queue-card" data-tone="danger">
                <div className="web-queue-card-head">
                  <strong>{group.title}</strong>
                  <span className="web-queue-pill" data-status="source_deleted">
                    {group.items.length} 条待恢复实战
                  </span>
                </div>
                <ul className="web-queue-rounds">
                  {group.items.map((item) => (
                    <li key={item.queueId}>
                      <span>{formatTime(item.round.recordedAt)}</span>
                      <small>{item.round.summary || `包含 ${item.round.entries?.length ?? 0} 项实战数据`}</small>
                    </li>
                  ))}
                </ul>
                <div className="web-inline-actions">
                  <button
                    type="button"
                    className="rally-button primary"
                    disabled={Boolean(busyKey) || isOffline || !group.routineSnapshot}
                    onClick={() => handleRestoreDeleted(group.routineId)}
                  >
                    <RotateCcw size={14} aria-hidden="true"/>
                    {busyKey === `restore:${group.routineId}` ? "恢复中…" : "恢复并另存为新套路"}
                  </button>
                  <button
                    type="button"
                    className="rally-button"
                    disabled={Boolean(busyKey)}
                    onClick={() => handleExportDeleted(group.routineId)}
                  >
                    <Download size={14} aria-hidden="true"/>导出 JSON 备份
                  </button>
                  {confirmDiscardId === group.routineId ? (
                    <button
                      type="button"
                      className="rally-button web-danger-btn"
                      disabled={Boolean(busyKey)}
                      onClick={() => handleDiscardDeleted(group.routineId)}
                    >
                      <Trash2 size={14} aria-hidden="true"/>确认放弃
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="rally-link-button"
                      disabled={Boolean(busyKey)}
                      onClick={() => setConfirmDiscardId(group.routineId)}
                    >
                      放弃
                    </button>
                  )}
                </div>
              </div>
            ))}
          </section>
        )}

        <section className="web-queue-section" aria-label="待补传实战队列">
          <div className="web-queue-head-row">
            <h3 className="web-queue-heading">实战补传队列（{regularItems.length}）</h3>
            <div className="web-inline-actions">
              <button
                type="button"
                className="rally-button"
                disabled={Boolean(busyKey)}
                onClick={handleExportFullBackup}
              >
                <Download size={14} aria-hidden="true"/>导出本机备份
              </button>
              {regularItems.length > 0 && (
                <button
                  type="button"
                  className="rally-button primary"
                  disabled={Boolean(busyKey)}
                  onClick={handleRetryAll}
                >
                  <RefreshCw size={14} aria-hidden="true"/>
                  {busyKey === "retry-all" ? "补传中…" : "立即重试"}
                </button>
              )}
            </div>
          </div>

          {regularItems.length === 0 ? (
            <p className="rally-muted">当前没有待补传的实战记录。</p>
          ) : (
            <div className="web-queue-list">
              {regularItems.map((item) => (
                <div key={item.queueId} className="web-queue-card">
                  <div className="web-queue-card-head">
                    <strong>{item.routineSnapshot?.title || "套路实战记录"}</strong>
                    <span className="web-queue-pill" data-status={item.status}>
                      {queueStatusLabel(item.status, item.attempts)}
                    </span>
                  </div>
                  <p className="web-queue-meta">
                    记录于 {formatTime(item.round.recordedAt)}
                    {item.round.summary ? ` · ${item.round.summary}` : ""}
                  </p>
                  {item.lastError && <p className="web-queue-error">{item.lastError}</p>}
                  {item.status === QUEUE_STATUS.FAILED && (
                    <div className="web-inline-actions">
                      {confirmDiscardId === item.queueId ? (
                        <button
                          type="button"
                          className="rally-button web-danger-btn"
                          disabled={Boolean(busyKey)}
                          onClick={() => handleDiscardSingle(item.queueId)}
                        >
                          确认移除该失败项
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="rally-link-button"
                          disabled={Boolean(busyKey)}
                          onClick={() => setConfirmDiscardId(item.queueId)}
                        >
                          移除该条
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {feedback && <p className="web-feedback" role="status">{feedback}</p>}
        {error && <p className="web-error" role="alert">{error}</p>}

        <div className="web-actions">
          <button type="button" className="rally-button primary" disabled={Boolean(busyKey)} onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </Modal>
  )
}

function LogoutModal({
  user,
  offlineStorage,
  authClient,
  isOffline,
  onClose,
  onCompleted,
  onSignedOutLocked,
  onOpenQueue,
}) {
  const [inspection, setInspection] = useState(null)
  const [inspectError, setInspectError] = useState("")
  const [mode, setMode] = useState(LOGOUT_MODES.SYNC)
  const [exportReceipt, setExportReceipt] = useState(null)
  const [confirmedExportSaved, setConfirmedExportSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  const applyInspection = useCallback(
    (info) => {
      setInspection(info)
      setExportReceipt(null)
      setConfirmedExportSaved(false)
      if (!info.hasUnsynced) {
        setMode(LOGOUT_MODES.DISCARD)
      } else if (!isOffline && info.sourceDeletedCount === 0 && (info.totalCount > 0 || info.pendingPreferences) && !info.draftsInfo.hasUnsaved) {
        setMode(LOGOUT_MODES.SYNC)
      } else if (info.canExportCompletely) {
        setMode(LOGOUT_MODES.EXPORT)
      } else {
        setMode(LOGOUT_MODES.SYNC)
      }
    },
    [isOffline],
  )

  useEffect(() => {
    let active = true
    void offlineStorage
      .inspectUnsyncedChanges()
      .then((info) => {
        if (!active) return
        setInspectError("")
        applyInspection(info)
      })
      .catch((problem) => {
        if (!active) return
        setInspectError(
          problem instanceof Error
            ? problem.message
            : "无法完整读取本机账号缓存或待传队列，已阻止退出以防误删数据。",
        )
      })
    return () => {
      active = false
    }
  }, [offlineStorage, applyInspection])

  async function handleDownloadExport() {
    if (busy || !inspection) return
    setBusy(true)
    setError("")
    try {
      const receipt = await prepareLogoutExport({
        offlineStorage,
        onDownloadBackup: (json, filename) => downloadJsonFile(json, filename),
      })
      if (receipt.snapshotHash !== inspection.snapshotHash) {
        const latest = await offlineStorage.inspectUnsyncedChanges()
        applyInspection(latest)
        setExportReceipt(receipt.snapshotHash === latest.snapshotHash ? receipt : null)
        setError("导出时检测到本机数据刚有更新，已刷新最新清单，请确认文件已保存后再执行退出。")
      } else {
        setExportReceipt(receipt)
        setConfirmedExportSaved(false)
      }
    } catch (problem) {
      setExportReceipt(null)
      setConfirmedExportSaved(false)
      setError(problem instanceof Error ? problem.message : "导出备份失败，已保留本机数据。")
    } finally {
      setBusy(false)
    }
  }

  async function submit(event) {
    event.preventDefault()
    if (busy || !inspection || inspectError) return
    if (mode === LOGOUT_MODES.EXPORT && (!exportReceipt || !confirmedExportSaved)) {
      setError("请先下载备份文件并勾选确认已妥善保存，再执行退出清理。")
      return
    }
    setBusy(true)
    setError("")
    try {
      const result = await executeProtectedLogout({
        mode,
        accountId: user.id,
        expectedSnapshotHash:
          mode === LOGOUT_MODES.EXPORT ? exportReceipt.snapshotHash : inspection.snapshotHash,
        confirmedExportSaved: mode === LOGOUT_MODES.EXPORT ? confirmedExportSaved : false,
        exportedMeta: mode === LOGOUT_MODES.EXPORT ? exportReceipt : null,
        offlineStorage,
        authClient,
      })
      await onCompleted(result)
    } catch (problem) {
      if (problem?.code === "LOCAL_STATE_CHANGED_AFTER_SIGNOUT") {
        onSignedOutLocked?.({
          accountId: user.id,
          name: user.name,
          username: user.username ?? "",
          email: user.email,
          emailVerified: Boolean(user.emailVerified),
          pendingCount: problem.pendingCount ?? 0,
          message: problem.message,
        })
        return
      }
      if (problem?.latestInspection) {
        applyInspection(problem.latestInspection)
      } else if (problem?.code === "LOCAL_STATE_CHANGED") {
        setExportReceipt(null)
        setConfirmedExportSaved(false)
      }
      setError(problem instanceof Error ? problem.message : "退出登录失败，本地数据未清除，请重试。")
      setBusy(false)
    }
  }

  const exportReady =
    mode !== LOGOUT_MODES.EXPORT ||
    Boolean(exportReceipt && confirmedExportSaved && inspection && exportReceipt.snapshotHash === inspection.snapshotHash)

  return (
    <Modal title="退出登录前确认" close={busy ? () => {} : onClose}>
      <form className="web-modal-body" onSubmit={submit}>
        <div className="web-status-card">
          <span className="web-status-badge" data-tone={inspection?.hasUnsynced || inspectError ? "warm" : undefined}>
            <LogOut size={13} aria-hidden="true"/>
            {inspectError
              ? "读取本机状态失败（已保护本地数据）"
              : inspection?.hasUnsynced
                ? "检测到本机未同步变更"
                : "退出并清理本机账号缓存"}
          </span>
          <strong>{formatAccountLabel(user)}（{formatAccountSubline(user)}）</strong>
          {inspectError ? (
            <p className="web-error" role="alert">{inspectError}</p>
          ) : inspection ? (
            <p>
              待补传实战：{inspection.totalCount} 条
              {inspection.sourceDeletedCount > 0 ? `（含 ${inspection.sourceDeletedCount} 条源套路已删）` : ""}
              {" · "}未保存草稿：{inspection.draftsInfo.count} 份
              {inspection.draftsInfo.incompleteCount > 0 ? `（其中 ${inspection.draftsInfo.incompleteCount} 份未选完线路）` : ""}
              {" · "}本机缓存套路：{inspection.cachedRoutineCount} 条
              {inspection.pendingPreferences && " · 有待同步的偏好设置"}
            </p>
          ) : (
            <p>正在核查本机待传队列与未保存草稿…</p>
          )}
        </div>

        {inspection && !inspectError && (
          <fieldset className="web-migration-options" disabled={busy}>
            <legend>请选择退出方式（清理前将核查本机数据未变动，绝不静默丢弃）</legend>

            <label className="web-migration-option" data-selected={mode === LOGOUT_MODES.SYNC}>
              <input
                type="radio"
                name="logout-mode"
                value={LOGOUT_MODES.SYNC}
                checked={mode === LOGOUT_MODES.SYNC}
                onChange={() => {
                  setMode(LOGOUT_MODES.SYNC)
                  setError("")
                }}
              />
              <div>
                <strong>先同步本机变更后再退出</strong>
                <span>
                  {inspection.totalCount > 0 || inspection.pendingPreferences
                    ? "同步待传实战和偏好设置。仍有待同步变更、版本冲突或未保存草稿时，将保留本机数据。"
                    : "确认云端无待补传记录后退出并清除本机缓存；若有未保存草稿将中止提醒。"}
                </span>
              </div>
            </label>

            <label className="web-migration-option" data-selected={mode === LOGOUT_MODES.EXPORT}>
              <input
                type="radio"
                name="logout-mode"
                value={LOGOUT_MODES.EXPORT}
                checked={mode === LOGOUT_MODES.EXPORT}
                onChange={() => {
                  setMode(LOGOUT_MODES.EXPORT)
                  setError("")
                }}
              />
              <div>
                <strong>先导出 JSON 备份并确认已保存后再退出</strong>
                <span>
                  分两步执行：先下载完整 v1–v7 JSON 备份，由您确认文件已妥善保存并核查无新变动后，再清理本机缓存退出。
                </span>
              </div>
            </label>

            <label className="web-migration-option" data-selected={mode === LOGOUT_MODES.DISCARD}>
              <input
                type="radio"
                name="logout-mode"
                value={LOGOUT_MODES.DISCARD}
                checked={mode === LOGOUT_MODES.DISCARD}
                onChange={() => {
                  setMode(LOGOUT_MODES.DISCARD)
                  setError("")
                }}
              />
              <div>
                <strong>{inspection.hasUnsynced ? "放弃本机未同步变更并退出" : "直接退出并清理本机缓存"}</strong>
                <span>
                  {inspection.hasUnsynced
                    ? "不上传也不导出，彻底清除当前账号在本机的缓存及未同步的实战、偏好和草稿后切回游客。"
                    : "核查当前仍无新增未同步内容后，彻底清除本机账号缓存并切回游客，不影响游客或其他账号。"}
                </span>
              </div>
            </label>
          </fieldset>
        )}

        {inspection && !inspectError && mode === LOGOUT_MODES.EXPORT && (
          <div className="web-status-card" data-tone={!inspection.canExportCompletely ? "danger" : undefined}>
            {!inspection.canExportCompletely ? (
              <>
                <strong>当前无法生成完整 v1–v7 备份，已阻止以此方式清理：</strong>
                <ul className="web-queue-rounds">
                  {inspection.exportBlockers.map((reason, idx) => (
                    <li key={idx}>{reason}</li>
                  ))}
                </ul>
              </>
            ) : (
              <>
                <div className="web-inline-actions">
                  <button
                    type="button"
                    className="rally-button"
                    disabled={busy}
                    onClick={handleDownloadExport}
                  >
                    <Download size={14} aria-hidden="true"/>
                    {exportReceipt ? "重新下载备份文件" : "第一步：下载 JSON 备份文件"}
                  </button>
                </div>
                {exportReceipt ? (
                  <>
                    <p className="web-feedback" role="status">
                      已触发下载 {exportReceipt.filename}（含 {exportReceipt.routineCount} 条套路、{exportReceipt.queuedReviewCount} 条待传实战）。请先确认文件已妥善保存。
                    </p>
                    <label className="web-confirm-check">
                      <input
                        type="checkbox"
                        checked={confirmedExportSaved}
                        disabled={busy}
                        onChange={(event) => {
                          setConfirmedExportSaved(event.target.checked)
                          setError("")
                        }}
                      />
                      <span>第二步：我已确认备份文件下载成功并妥善保存，允许清除本机缓存并退出</span>
                    </label>
                  </>
                ) : (
                  <p>点击上方按钮下载完整备份文件后，勾选确认框才可执行退出清理。</p>
                )}
              </>
            )}
          </div>
        )}

        <p className="web-migration-note">
          隐私与防误删保障：清理前将在跨标签锁内复核数据快照未发生新变动；若其他标签页刚新增了记录或草稿，将立即中止并刷新清单。
        </p>

        {error && (
          <div className="web-error" role="alert">
            <span>{error}</span>
            {(inspection?.sourceDeletedCount > 0 || inspection?.orphanWithoutSnapshotCount > 0) && (
              <div className="web-inline-actions" style={{ marginTop: 8 }}>
                <button type="button" className="rally-button" onClick={onOpenQueue}>
                  前往同步队列处理
                </button>
              </div>
            )}
          </div>
        )}

        <div className="web-actions">
          <button type="button" className="rally-button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="submit"
            className="rally-button primary"
            disabled={
              busy ||
              !inspection ||
              Boolean(inspectError) ||
              (mode === LOGOUT_MODES.EXPORT && (!inspection.canExportCompletely || !exportReady))
            }
          >
            {busy
              ? "正在处理…"
              : mode === LOGOUT_MODES.SYNC
                ? "同步并退出"
                : mode === LOGOUT_MODES.EXPORT
                  ? "确认已保存并退出清理"
                  : "确认退出"}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function formatRemainingDuration(targetMs) {
  if (!Number.isFinite(targetMs)) return ""
  const diff = Math.max(0, targetMs - Date.now())
  if (diff <= 0) return "即将到期清理"
  const days = Math.floor(diff / (24 * 60 * 60 * 1000))
  const hours = Math.floor((diff % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000))
  if (days >= 1) return `剩余约 ${days} 天 ${hours} 小时`
  const mins = Math.max(1, Math.ceil(diff / (60 * 1000)))
  if (hours >= 1) return `剩余约 ${hours} 小时`
  return `剩余约 ${mins} 分钟`
}

function TrashModal({
  user,
  offlineStorage,
  isOffline,
  onClose,
  onBanner,
  onAuthMismatch,
}) {
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)
  const [busyKey, setBusyKey] = useState("")
  const [error, setError] = useState("")
  const [feedback, setFeedback] = useState("")
  const [confirmDeleteId, setConfirmDeleteId] = useState("")
  const [confirmEmpty, setConfirmEmpty] = useState(false)

  function loadTrash() {
    setLoading(true)
    setError("")
    setReload(count => count + 1)
  }

  useEffect(() => {
    if (isOffline) return
    let active = true
    async function readTrash() {
      try {
        const result = await offlineStorage.listTrashedRoutines()
        if (active) setItems(result.items ?? [])
      } catch (problem) {
        if (!active) return
        if (problem?.code === "ACCOUNT_MISMATCH" || problem?.code === "ACCOUNT_DELETED" || problem?.status === 401) {
          onAuthMismatch?.(problem)
          return
        }
        setError(problem instanceof Error ? problem.message : "无法加载回收站，请稍后重试。")
      } finally {
        if (active) setLoading(false)
      }
    }
    void readTrash()
    return () => { active = false }
  }, [offlineStorage, isOffline, onAuthMismatch, reload])

  async function handleRestore(item) {
    if (busyKey || isOffline) return
    setBusyKey(`restore:${item.id}`)
    setError("")
    setFeedback("")
    try {
      await offlineStorage.restoreTrashedRoutine(item)
      setItems((prev) => prev.filter((entry) => entry.id !== item.id))
      const msg = `已从回收站恢复套路「${item.title}」。`
      setFeedback(msg)
      onBanner?.(msg)
    } catch (problem) {
      if (problem?.code === "ACCOUNT_MISMATCH" || problem?.code === "ACCOUNT_DELETED" || problem?.status === 401) {
        onAuthMismatch?.(problem)
        return
      }
      setError(problem instanceof Error ? problem.message : "恢复套路失败，请刷新后重试。")
      if (problem?.status === 410 || problem?.status === 404) {
        loadTrash()
      }
    } finally {
      setBusyKey("")
    }
  }

  async function handlePermanentDelete(item) {
    if (busyKey || isOffline) return
    setBusyKey(`purge:${item.id}`)
    setError("")
    setFeedback("")
    try {
      await offlineStorage.permanentlyDeleteTrashedRoutine(item)
      setItems((prev) => prev.filter((entry) => entry.id !== item.id))
      setConfirmDeleteId("")
      setFeedback(`已彻底删除套路「${item.title}」（不可恢复）。`)
    } catch (problem) {
      if (problem?.code === "ACCOUNT_MISMATCH" || problem?.code === "ACCOUNT_DELETED" || problem?.status === 401) {
        onAuthMismatch?.(problem)
        return
      }
      setError(problem instanceof Error ? problem.message : "彻底删除失败，请刷新后重试。")
    } finally {
      setBusyKey("")
    }
  }

  async function handleEmptyTrash() {
    if (busyKey || isOffline) return
    setBusyKey("empty")
    setError("")
    setFeedback("")
    try {
      const result = await offlineStorage.emptyTrash()
      setItems([])
      setConfirmEmpty(false)
      setFeedback(`已清空回收站，彻底删除 ${result.purgedCount ?? 0} 条套路。`)
    } catch (problem) {
      if (problem?.code === "ACCOUNT_MISMATCH" || problem?.code === "ACCOUNT_DELETED" || problem?.status === 401) {
        onAuthMismatch?.(problem)
        return
      }
      setError(problem instanceof Error ? problem.message : "清空回收站失败，请稍后重试。")
    } finally {
      setBusyKey("")
    }
  }

  return (
    <Modal title="30 天回收站" close={busyKey ? () => {} : onClose}>
      <div className="web-modal-body">
        <div className="web-status-card">
          <span className="web-status-badge" data-tone={isOffline ? "warm" : undefined}>
            <Trash2 size={13} aria-hidden="true"/>
            {isOffline ? "离线模式 · 回收站需联网操作" : "删除套路保留 30 天，到期自动彻底清理"}
          </span>
          <strong>{formatAccountLabel(user)}</strong>
          <p>
            回收站严格按账号隔离，不会影响在用套路；恢复后原套路、笔记与全部实战记录会完整回到套路笔记本。
          </p>
        </div>

        {isOffline ? (
          <p className="web-migration-note">
            当前处于离线状态，查看回收站、一键恢复与彻底删除均需在恢复联网后执行。
          </p>
        ) : (
          <>
            <div className="web-queue-head-row">
              <h3 className="web-queue-heading">已删除套路（{items.length}）</h3>
              <div className="web-inline-actions">
                <button
                  type="button"
                  className="rally-button"
                  disabled={loading || Boolean(busyKey)}
                  onClick={() => loadTrash()}
                >
                  <RefreshCw size={14} aria-hidden="true"/>刷新
                </button>
                {items.length > 0 && (
                  confirmEmpty ? (
                    <button
                      type="button"
                      className="rally-button web-danger-btn"
                      disabled={Boolean(busyKey)}
                      onClick={handleEmptyTrash}
                    >
                      {busyKey === "empty" ? "清空中…" : "确认彻底清空"}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="rally-button"
                      disabled={Boolean(busyKey)}
                      onClick={() => setConfirmEmpty(true)}
                    >
                      清空回收站
                    </button>
                  )
                )}
              </div>
            </div>

            {loading ? (
              <p className="rally-muted">正在读取回收站…</p>
            ) : items.length === 0 ? (
              <p className="rally-muted">回收站为空。删除云端套路后将在这里保留 30 天，期间可一键恢复。</p>
            ) : (
              <div className="web-queue-list">
                {items.map((item) => (
                  <div key={item.id} className="web-queue-card">
                    <div className="web-queue-card-head">
                      <strong>{item.title}</strong>
                      <span className="web-queue-pill">
                        {formatRemainingDuration(item.purgeAfter)}
                      </span>
                    </div>
                    <p className="web-queue-meta">
                      {item.mode === "serve" ? "我发球" : "我接发"}
                      {item.category ? ` · ${item.category}` : ""}
                      {Array.isArray(item.reviews) && item.reviews.length > 0 ? ` · ${item.reviews.length} 条实战` : ""}
                      {item.deletedAt ? ` · 删除于 ${formatTime(item.deletedAt)}` : ""}
                    </p>
                    {item.purgeAfter && (
                      <p className="web-queue-meta">
                        自动彻底清理时间：{formatTime(item.purgeAfter)}
                      </p>
                    )}
                    <div className="web-inline-actions">
                      <button
                        type="button"
                        className="rally-button primary"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleRestore(item)}
                      >
                        <RotateCcw size={14} aria-hidden="true"/>
                        {busyKey === `restore:${item.id}` ? "恢复中…" : "一键恢复"}
                      </button>
                      {confirmDeleteId === item.id ? (
                        <>
                          <button
                            type="button"
                            className="rally-button web-danger-btn"
                            disabled={Boolean(busyKey)}
                            onClick={() => void handlePermanentDelete(item)}
                          >
                            {busyKey === `purge:${item.id}` ? "删除中…" : "确认彻底删除"}
                          </button>
                          <button
                            type="button"
                            className="rally-link-button"
                            disabled={Boolean(busyKey)}
                            onClick={() => setConfirmDeleteId("")}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="rally-link-button"
                          disabled={Boolean(busyKey)}
                          onClick={() => setConfirmDeleteId(item.id)}
                        >
                          彻底删除
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {feedback && <p className="web-feedback" role="status">{feedback}</p>}
        {error && <p className="web-error" role="alert">{error}</p>}

        <div className="web-actions">
          <button type="button" className="rally-button primary" disabled={Boolean(busyKey)} onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </Modal>
  )
}

function AccountDeletionModal({
  user,
  deletionStatus,
  offlineStorage,
  isOffline,
  onClose,
  onStatusChanged,
  onBanner,
  onAuthMismatch,
}) {
  const [status, setStatus] = useState(deletionStatus ?? { status: "active" })
  const [checkedStorage, setCheckedStorage] = useState(null)
  const loadingStatus = !isOffline && checkedStorage !== offlineStorage
  if (isOffline && checkedStorage) setCheckedStorage(null)
  const [busyKey, setBusyKey] = useState("")
  const [error, setError] = useState("")
  const [feedback, setFeedback] = useState("")
  const [exportReceipt, setExportReceipt] = useState(null)

  const [currentPassword, setCurrentPassword] = useState("")
  const [confirmEmail, setConfirmEmail] = useState("")
  const [totpCode, setTotpCode] = useState("")
  const [reason, setReason] = useState("")
  const [acknowledged, setAcknowledged] = useState(false)

  const onStatusChangedRef = useRef(onStatusChanged)
  const onAuthMismatchRef = useRef(onAuthMismatch)
  useEffect(() => {
    onStatusChangedRef.current = onStatusChanged
    onAuthMismatchRef.current = onAuthMismatch
  }, [onStatusChanged, onAuthMismatch])

  useEffect(() => {
    if (isOffline) return
    let active = true
    void offlineStorage
      .getAccountDeletionStatus()
      .then((live) => {
        if (!active) return
        setStatus(live)
        onStatusChangedRef.current?.(live)
      })
      .catch((problem) => {
        if (!active) return
        if (problem?.code === "ACCOUNT_MISMATCH" || problem?.code === "ACCOUNT_DELETED" || problem?.status === 401) {
          onAuthMismatchRef.current?.(problem)
          return
        }
        setError(problem instanceof Error ? problem.message : "无法读取账号注销状态。")
      })
      .finally(() => {
        if (active) setCheckedStorage(offlineStorage)
      })
    return () => {
      active = false
    }
  }, [offlineStorage, isOffline])

  async function handleExportFull(kind = "full") {
    if (busyKey || isOffline) return
    setBusyKey(`export:${kind}`)
    setError("")
    setFeedback("")
    try {
      const archive = await offlineStorage.exportAccountArchive()
      if (kind === "library") {
        downloadJsonFile(archive.libraryJson, archive.libraryFilename)
        setFeedback(`已导出标准 v1–v7 套路库备份（${archive.summary.activeRoutineCount} 条在用套路），可直接导入 GitHub Pages 或其他账号。`)
      } else {
        downloadJsonFile(archive.json, archive.filename)
        setFeedback(
          `已导出完整账号 JSON（含 ${archive.summary.activeRoutineCount} 条在用套路、${archive.summary.trashedRoutineCount} 条回收站套路、${archive.summary.reviewCount} 条实战记录与接法偏好）。`,
        )
      }
      setExportReceipt(archive)
    } catch (problem) {
      if (problem?.code === "ACCOUNT_MISMATCH" || problem?.code === "ACCOUNT_DELETED" || problem?.status === 401) {
        onAuthMismatch?.(problem)
        return
      }
      setError(problem instanceof Error ? problem.message : "导出完整账号数据失败，请稍后重试。")
    } finally {
      setBusyKey("")
    }
  }

  const hasVerifiedEmail = Boolean(user.email && user.emailVerified)
  const expectedConfirmLabel = hasVerifiedEmail ? user.email : (user.username || user.email || "")

  async function handleRequestDeletion(event) {
    event.preventDefault()
    if (busyKey || isOffline) return
    if (!acknowledged) {
      setError("请先勾选确认了解 7 天冷静期与到期彻底清理规则。")
      return
    }
    setBusyKey("request")
    setError("")
    setFeedback("")
    try {
      const next = await offlineStorage.requestAccountDeletion({
        currentPassword,
        confirmEmail: confirmEmail.trim(),
        confirmIdentifier: confirmEmail.trim(),
        ...(totpCode.trim() ? { totpCode: totpCode.trim() } : {}),
        reason: reason.trim(),
      })
      setStatus(next)
      setCurrentPassword("")
      setTotpCode("")
      onStatusChanged?.(next)
      const msg = "已提交账号注销申请并进入 7 天冷静期（其他设备已下线），冷静期内随时可撤销。"
      setFeedback(msg)
      onBanner?.(msg)
    } catch (problem) {
      if (problem?.code === "ACCOUNT_MISMATCH" || problem?.code === "ACCOUNT_DELETED" || problem?.status === 401) {
        if (problem?.code !== "INVALID_PASSWORD" && problem?.code !== "INVALID_TOTP" && problem?.code !== "INVALID_RECOVERY_CODE") {
          onAuthMismatch?.(problem)
          return
        }
      }
      setError(
        problem instanceof Error
          ? problem.message
          : hasVerifiedEmail
            ? "发起注销申请失败，请检查密码与确认邮箱。"
            : "发起注销申请失败，请检查密码与确认用户名。",
      )
    } finally {
      setBusyKey("")
    }
  }

  async function handleCancelDeletion() {
    if (busyKey || isOffline) return
    setBusyKey("cancel")
    setError("")
    setFeedback("")
    try {
      const next = await offlineStorage.cancelAccountDeletion()
      setStatus(next)
      onStatusChanged?.(next)
      const msg = "已撤销账号注销申请，账号与云端数据将继续保留。"
      setFeedback(msg)
      onBanner?.(msg)
    } catch (problem) {
      if (problem?.code === "ACCOUNT_MISMATCH" || problem?.code === "ACCOUNT_DELETED" || problem?.status === 401) {
        onAuthMismatch?.(problem)
        return
      }
      setError(problem instanceof Error ? problem.message : "撤销注销申请失败，请稍后重试。")
    } finally {
      setBusyKey("")
    }
  }

  const isPending = status?.status === "pending"

  return (
    <Modal title="数据导出与账号注销" close={busyKey ? () => {} : onClose}>
      <div className="web-modal-body">
        <div className="web-status-card" data-tone={isPending ? "danger" : undefined}>
          <span className="web-status-badge" data-tone={isPending || isOffline ? "warm" : undefined}>
            <AlertTriangle size={13} aria-hidden="true"/>
            {isOffline
              ? "离线模式 · 注销与撤销需联网"
              : isPending
                ? "账号处于 7 天注销冷静期"
                : "注销前请先导出完整 JSON 数据"}
          </span>
          <strong>{formatAccountLabel(user)}（{formatAccountSubline(user)}）</strong>
          {isPending ? (
            <>
              <p>
                申请时间：{formatTime(status.requestedAt)} · 预计彻底清理：{formatTime(status.scheduledPurgeAt)}
                （{formatRemainingDuration(status.scheduledPurgeAt)}）
              </p>
              <p>
                冷静期内您仍可导出全部数据或一键撤销注销；到期后将彻底删除账号、在用套路、回收站、复盘与偏好，并写入独立防复活撤销记录，即使回滚历史热备也不会复活。
              </p>
            </>
          ) : (
            <p>
              提交注销需重新验证当前密码并进入 7 天冷静期（冷静期内可随时撤销）。其他设备会话将立即下线。
            </p>
          )}
        </div>

        {isOffline ? (
          <p className="web-migration-note">
            当前处于离线状态，发起注销、撤销注销与导出云端完整数据均需联网执行；如需保存本机离线记录，请先在「离线队列」导出本机备份。
          </p>
        ) : loadingStatus ? (
          <p className="rally-muted">正在核查账号注销状态…</p>
        ) : (
          <>
            <section className="web-queue-section" aria-label="注销前完整数据导出">
              <h3 className="web-queue-heading">
                <Download size={15} aria-hidden="true"/>第一步：导出完整账号数据（JSON）
              </h3>
              <p className="web-queue-meta">
                完整账号 JSON 包含在用套路（标准 v1–v7 格式）、回收站套路、全部实战记录、笔记与接法偏好，且不含密码或会话令牌。
              </p>
              <div className="web-inline-actions">
                <button
                  type="button"
                  className="rally-button primary"
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleExportFull("full")}
                >
                  <Download size={14} aria-hidden="true"/>
                  {busyKey === "export:full" ? "导出中…" : "下载完整账号 JSON"}
                </button>
                <button
                  type="button"
                  className="rally-button"
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleExportFull("library")}
                >
                  下载标准 v1–v7 套路库
                </button>
              </div>
              {exportReceipt && (
                <p className="web-feedback" role="status">
                  已下载导出文件（含 {exportReceipt.summary.activeRoutineCount} 条在用套路、{exportReceipt.summary.trashedRoutineCount} 条回收站套路、{exportReceipt.summary.reviewCount} 条实战）。
                </p>
              )}
            </section>

            {isPending ? (
              <div className="web-status-card">
                <strong>冷静期内随时可撤销</strong>
                <p>若您改变主意，点击下方按钮立即撤销注销申请，恢复正常云端同步状态。</p>
                <div className="web-inline-actions">
                  <button
                    type="button"
                    className="rally-button primary"
                    disabled={Boolean(busyKey)}
                    onClick={() => void handleCancelDeletion()}
                  >
                    <RotateCcw size={14} aria-hidden="true"/>
                    {busyKey === "cancel" ? "正在撤销…" : "撤销注销申请"}
                  </button>
                </div>
              </div>
            ) : (
              <form className="web-form" onSubmit={handleRequestDeletion}>
                <h3 className="web-queue-heading">第二步：重新验证身份并进入 7 天冷静期</h3>
                <PasswordField
                  label="当前登录密码"
                  toggleLabel="当前登录密码"
                  autoComplete="current-password"
                  enterKeyHint="next"
                  required
                  disabled={Boolean(busyKey)}
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  placeholder="请输入当前密码完成身份重验"
                />
                <label className="web-field">
                  <span>
                    {hasVerifiedEmail ? "输入当前邮箱确认注销" : "输入当前用户名确认注销"}{" "}
                    <small>须与 {expectedConfirmLabel} 一致</small>
                  </span>
                  <input
                    type={hasVerifiedEmail ? "email" : "text"}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    enterKeyHint="done"
                    required
                    disabled={Boolean(busyKey)}
                    value={confirmEmail}
                    onChange={(event) => setConfirmEmail(event.target.value)}
                    placeholder={expectedConfirmLabel}
                  />
                </label>
                <details className="web-sessions-disclosure">
                  <summary>可选：备注或管理员动态验证码</summary>
                  <div className="web-form" style={{ marginTop: 10 }}>
                    <label className="web-field">
                      <span>注销备注 <small>可选，最多 200 字</small></span>
                      <input
                        type="text"
                        maxLength={200}
                        disabled={Boolean(busyKey)}
                        value={reason}
                        onChange={(event) => setReason(event.target.value)}
                        placeholder="可留空"
                      />
                    </label>
                    <label className="web-field">
                      <span>管理员 TOTP 验证码 <small>仅已启用 TOTP 的管理员需要填写</small></span>
                      <input
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        disabled={Boolean(busyKey)}
                        value={totpCode}
                        onChange={(event) => setTotpCode(event.target.value)}
                        placeholder="6 位动态验证码（普通用户留空）"
                      />
                    </label>
                  </div>
                </details>
                <label className="web-confirm-check">
                  <input
                    type="checkbox"
                    checked={acknowledged}
                    disabled={Boolean(busyKey)}
                    onChange={(event) => {
                      setAcknowledged(event.target.checked)
                      setError("")
                    }}
                  />
                  <span>
                    我已了解：提交后立即进入 7 天冷静期并下线其他设备；冷静期满后账号及全部云端数据将彻底清理且不可恢复。
                  </span>
                </label>
                <div className="web-actions">
                  <button type="button" className="rally-button" disabled={Boolean(busyKey)} onClick={onClose}>
                    取消
                  </button>
                  <button
                    type="submit"
                    className="rally-button web-danger-btn"
                    disabled={Boolean(busyKey) || !currentPassword || !confirmEmail.trim() || !acknowledged}
                  >
                    {busyKey === "request" ? "正在提交…" : "确认进入 7 天注销冷静期"}
                  </button>
                </div>
              </form>
            )}
          </>
        )}

        {feedback && <p className="web-feedback" role="status">{feedback}</p>}
        {error && <p className="web-error" role="alert">{error}</p>}

        {(isPending || isOffline || loadingStatus) && (
          <div className="web-actions">
            <button type="button" className="rally-button" disabled={Boolean(busyKey)} onClick={onClose}>
              关闭
            </button>
          </div>
        )}
      </div>
    </Modal>
  )
}

function AccountPlayerProfileCard({ preferencesAdapter, isOffline }) {
  const preferences = usePreferences(true, false, preferencesAdapter)
  const [edits, setEdits] = useState(null)
  const [feedback, setFeedback] = useState(null)

  const snapshot = preferences.snapshot
  const activeConflict = preferences.conflict || snapshot?.conflict || null

  const draftProfile = edits ?? extractMyDefaults(snapshot)
  const { myHand, rubbers } = draftProfile
  const fhRubber = rubbers.me?.fh ?? "inverted"
  const bhRubber = rubbers.me?.bh ?? "inverted"

  function editProfile(hand, fh, bh) {
    setEdits({ myHand: hand, rubbers: { me: { fh, bh } } })
    setFeedback(null)
  }

  const matchesSaved = Boolean(snapshot) && sameMyDefaults(draftProfile, snapshot)
  const statusTone = activeConflict ? "danger" : (snapshot?.pendingSync || isOffline) ? "warm" : undefined
  const statusText = activeConflict
    ? "版本冲突 · 需确认"
    : snapshot?.pendingSync
      ? "离线待同步"
      : isOffline
        ? "离线模式 · 本机保存后联网同步"
        : "账号云端同步"

  async function handleSave(event) {
    event.preventDefault()
    if (!snapshot || preferences.busy || activeConflict) return
    setFeedback(null)
    const saved = await preferences.save(snapshot, {
      defaultMyHand: myHand,
      defaultRubbers: draftProfile.rubbers,
    })
    if (saved) {
      setEdits(null)
      setFeedback(
        saved.pendingSync
          ? { tone: "warm", text: "当前离线，已保存在本机并立即生效，联网后自动同步到云端。" }
          : { tone: "ok", text: "已保存到当前账号，新建空白套路、保存后新建或切换空白发接发时将自动套用。" },
      )
    }
  }

  async function handleResolve(strategy) {
    setFeedback(null)
    const resolved = await preferences.resolveConflict(strategy)
    if (resolved) {
      setEdits(null)
      setFeedback({
        tone: "ok",
        text: strategy === "keep_remote" ? "已采用云端最新球员设置。" : "已用本地修改覆盖云端球员设置。",
      })
    }
  }

  return (
    <div className="web-status-card web-player-profile-card" data-testid="account-player-profile">
      <div className="web-player-profile-head">
        <span className="web-status-badge" data-tone={statusTone}>
          {activeConflict ? <AlertTriangle size={13} aria-hidden="true"/> : snapshot?.pendingSync || isOffline ? <CloudOff size={13} aria-hidden="true"/> : <UserCheck size={13} aria-hidden="true"/>}
          我的球员设置 · {statusText}
        </span>
      </div>
      <p className="web-player-profile-effective">
        {snapshot ? `当前生效：${formatMyDefaultsSummary(snapshot)}` : "正在读取账号默认设置…"}
      </p>
      <form className="web-form web-player-profile-form" onSubmit={handleSave}>
        <div className="web-field">
          <span>我方持拍手</span>
          <div className="web-hand-segments" role="group" aria-label="我的默认持拍手">
            <button
              type="button"
              aria-pressed={myHand === "right"}
              disabled={!snapshot || preferences.busy}
              onClick={() => { editProfile("right", fhRubber, bhRubber) }}
            >
              右手
            </button>
            <button
              type="button"
              aria-pressed={myHand === "left"}
              disabled={!snapshot || preferences.busy}
              onClick={() => { editProfile("left", fhRubber, bhRubber) }}
            >
              左手
            </button>
          </div>
        </div>
        <div className="web-player-rubbers-grid">
          <label className="web-field">
            <span>正手胶皮</span>
            <select
              aria-label="我的默认正手胶皮"
              disabled={!snapshot || preferences.busy}
              value={fhRubber}
              onChange={(event) => { editProfile(myHand, event.target.value, bhRubber) }}
            >
              {Object.entries(RUBBERS).map(([id, info]) => (
                <option key={id} value={id}>{info.name}</option>
              ))}
            </select>
          </label>
          <label className="web-field">
            <span>反手胶皮</span>
            <select
              aria-label="我的默认反手胶皮"
              disabled={!snapshot || preferences.busy}
              value={bhRubber}
              onChange={(event) => { editProfile(myHand, fhRubber, event.target.value) }}
            >
              {Object.entries(RUBBERS).map(([id, info]) => (
                <option key={id} value={id}>{info.name}</option>
              ))}
            </select>
          </label>
        </div>
        <p className="web-field-hint">
          新建套路、保存后新建或切换空白发接发时自动套用；不影响已有套路和草稿，对手设置保持独立。
        </p>
        {feedback && (
          <p className={feedback.tone === "warm" ? "web-field-hint web-player-profile-warm" : "web-feedback"} role="status">
            {feedback.text}
          </p>
        )}
        {preferences.error && <p className="web-field-error" role="alert">{preferences.error}</p>}
        {activeConflict && (
          <div className="web-player-conflict-box" role="alert">
            <p>
              云端已在其他设备更新（当前云端：{formatMyDefaultsSummary(activeConflict.remote)}）。请选择保留云端或用本地修改覆盖。
            </p>
            <div className="web-inline-actions">
              <button
                type="button"
                className="rally-button"
                disabled={preferences.busy}
                onClick={() => handleResolve("keep_remote")}
              >
                采用云端最新
              </button>
              <button
                type="button"
                className="rally-button primary"
                disabled={preferences.busy}
                onClick={() => handleResolve("overwrite_remote")}
              >
                用本地覆盖云端
              </button>
            </div>
          </div>
        )}
        <div className="web-inline-actions">
          <button
            type="submit"
            className="rally-button primary"
            disabled={!snapshot || preferences.busy || Boolean(activeConflict) || matchesSaved}
          >
            {preferences.busy ? "正在保存…" : matchesSaved && !activeConflict ? "已保存（无变更）" : "保存我的球员设置"}
          </button>
        </div>
      </form>
    </div>
  )
}

function AccountModal({
  authState,
  guestSnapshot,
  syncStatus,
  accountDeletion,
  expiredAccountNotice,
  authClient,
  preferencesAdapter,
  initialTab = "signin",
  initialResetToken = "",
  initialFeedback = "",
  initialError = "",
  onClose,
  onSignedIn,
  onRefreshSession,
  onAuthMismatch,
  onRequestLogout,
  onOpenMigration,
  onOpenSyncQueue,
  onOpenTrash,
  onOpenDeletion,
}) {
  const [tab, setTab] = useState(initialResetToken ? "reset" : initialTab)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(initialError)
  const [feedback, setFeedback] = useState(initialFeedback)

  // Sign-in fields (username or email + password)
  const reloginPrefill = resolveReloginIdentifier(expiredAccountNotice)
  const [loginIdentifier, setLoginIdentifier] = useState(reloginPrefill)
  const lastPrefillRef = useRef(reloginPrefill)
  useEffect(() => {
    const prevPrefill = lastPrefillRef.current
    if (!reloginPrefill || reloginPrefill === prevPrefill) return
    lastPrefillRef.current = reloginPrefill
    setLoginIdentifier((current) =>
      !current || current === prevPrefill ? reloginPrefill : current,
    )
  }, [reloginPrefill])
  const [loginPassword, setLoginPassword] = useState("")

  // Sign-up fields (exact order: username, password, confirmPassword, inviteCode, optional email)
  const [signUpUsername, setSignUpUsername] = useState("")
  const [signUpPassword, setSignUpPassword] = useState("")
  const [signUpConfirmPassword, setSignUpConfirmPassword] = useState("")
  const [inviteCode, setInviteCode] = useState("")
  const [signUpEmail, setSignUpEmail] = useState("")

  // Password reset fields
  const [resetEmail, setResetEmail] = useState("")
  const [resetToken, setResetToken] = useState(initialResetToken)
  const [resetNewPassword, setResetNewPassword] = useState("")
  const [resetConfirmPassword, setResetConfirmPassword] = useState("")

  // Settings fields for signed-in users
  const [fillUsername, setFillUsername] = useState("")
  const [nicknameEdit, setNicknameEdit] = useState(null)
  const [bindEmailInput, setBindEmailInput] = useState("")
  const [bindEmailPassword, setBindEmailPassword] = useState("")
  const [changeEmailPassword, setChangeEmailPassword] = useState("")
  const [changeEmailNew, setChangeEmailNew] = useState("")
  const [changePwCurrent, setChangePwCurrent] = useState("")
  const [changePwNew, setChangePwNew] = useState("")
  const [changePwConfirm, setChangePwConfirm] = useState("")

  // Active sessions for signed-in user
  const [sessions, setSessions] = useState([])
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [sessionsError, setSessionsError] = useState("")

  // Live public registration policy state (fail-closed until server confirms)
  const [regPolicy, setRegPolicy] = useState({
    status: "loading",
    mode: null,
    error: "",
  })
  const regPolicySeqRef = useRef(0)
  const regPolicyAbortRef = useRef(null)
  const modalMountedRef = useRef(true)

  const user = authState.status === "authenticated" || authState.status === "offline-authenticated" ? authState.user : null
  const activeModalUserIdRef = useRef(user?.id ?? null)
  useEffect(() => {
    activeModalUserIdRef.current = user?.id ?? null
  }, [user?.id])

  const isOfflineAccount = authState.status === "offline-authenticated" || syncStatus?.isOffline
  const guestSummaryText = summarizeGuestData(guestSnapshot)
  const authDisabled = authState.status === "disabled" || authState.status === "unavailable"

  const refreshRegistrationPolicy = useCallback(
    async ({ silent = false } = {}) => {
      if (activeModalUserIdRef.current || authDisabled) return null
      if (regPolicyAbortRef.current) {
        try {
          regPolicyAbortRef.current.abort()
        } catch { /* ignore */ }
      }
      const controller = typeof AbortController === "function" ? new AbortController() : null
      regPolicyAbortRef.current = controller
      const seq = ++regPolicySeqRef.current
      if (!silent) {
        setRegPolicy((prev) =>
          prev.status === "ready" ? prev : { status: "loading", mode: null, error: "" },
        )
      }
      try {
        const result = await authClient.getRegistrationPolicy({ signal: controller?.signal })
        if (!modalMountedRef.current || seq !== regPolicySeqRef.current) return null
        if (result.status === "ready") {
          setRegPolicy({ status: "ready", mode: result.mode, error: "" })
        } else {
          setRegPolicy({
            status: "unavailable",
            mode: null,
            error: result.error || "暂时无法确认当前注册状态，已暂停注册，请稍后重试。",
          })
        }
        return result
      } catch (problem) {
        if (problem?.name === "AbortError" || controller?.signal?.aborted) return null
        if (!modalMountedRef.current || seq !== regPolicySeqRef.current) return null
        setRegPolicy({
          status: "unavailable",
          mode: null,
          error: "暂时无法确认当前注册状态，已暂停注册，请稍后重试。",
        })
        return null
      } finally {
        if (regPolicyAbortRef.current === controller) {
          regPolicyAbortRef.current = null
        }
      }
    },
    [authClient, authDisabled],
  )

  useEffect(() => {
    modalMountedRef.current = true
    return () => {
      modalMountedRef.current = false
      regPolicySeqRef.current += 1
      if (regPolicyAbortRef.current) {
        try {
          regPolicyAbortRef.current.abort()
        } catch { /* ignore */ }
        regPolicyAbortRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (user || authDisabled) return undefined
    let active = true
    queueMicrotask(() => {
      if (active) void refreshRegistrationPolicy({ silent: true })
    })
    const onFocus = () => {
      void refreshRegistrationPolicy({ silent: true })
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void refreshRegistrationPolicy({ silent: true })
      }
    }
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      active = false
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [user, authDisabled, refreshRegistrationPolicy])

  const nickname = user?.name || ""
  if (nicknameEdit && (nicknameEdit.id !== user?.id || nicknameEdit.base !== nickname)) {
    setNicknameEdit(null)
  }
  const editNickname = nicknameEdit?.value ?? nickname

  // Live validation (shared rules with backend)
  const signUpUsernameValidation = useMemo(
    () => (signUpUsername ? validateUsername(signUpUsername) : null),
    [signUpUsername],
  )
  const signUpEmailValidation = useMemo(
    () => (signUpEmail.trim() ? validateOptionalEmail(signUpEmail) : null),
    [signUpEmail],
  )
  const signUpPasswordMismatch = Boolean(
    signUpConfirmPassword && signUpPassword !== signUpConfirmPassword,
  )
  const resetPasswordMismatch = Boolean(
    resetConfirmPassword && resetNewPassword !== resetConfirmPassword,
  )
  const changePwMismatch = Boolean(changePwConfirm && changePwNew !== changePwConfirm)
  const fillUsernameValidation = useMemo(
    () => (fillUsername ? validateUsername(fillUsername) : null),
    [fillUsername],
  )

  const loadSessions = useCallback(async () => {
    if (!user || isOfflineAccount) return
    setSessionsLoading(true)
    setSessionsError("")
    try {
      const list = await authClient.listSessions()
      setSessions(list)
    } catch (problem) {
      setSessionsError(problem instanceof Error ? problem.message : "无法加载设备会话。")
    } finally {
      setSessionsLoading(false)
    }
  }, [authClient, user, isOfflineAccount])

  async function handleSignIn(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      const nextSession = await authClient.signIn({
        identifier: loginIdentifier,
        password: loginPassword,
      })
      await onSignedIn(nextSession)
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "登录失败，请重试。")
    } finally {
      setBusy(false)
    }
  }

  async function handleSignUp(event) {
    event.preventDefault()
    if (busy) return
    if (regPolicy.status !== "ready" || regPolicy.mode === "closed") {
      setError(
        regPolicy.mode === "closed"
          ? "当前暂停新用户注册。"
          : regPolicy.error || "暂时无法确认当前注册状态，已暂停注册，请稍后重试。",
      )
      return
    }
    const uCheck = validateUsername(signUpUsername)
    if (!uCheck.ok) {
      setError(uCheck.error)
      return
    }
    if (signUpPassword.length < PASSWORD_MIN_LENGTH) {
      setError(`密码至少需要 ${PASSWORD_MIN_LENGTH} 位字符。`)
      return
    }
    if (signUpPassword !== signUpConfirmPassword) {
      setError("两次输入的密码不一致，请重新确认。")
      return
    }
    if (regPolicy.mode === "invite-only" && !inviteCode.trim()) {
      setError("当前仅限受邀注册，请填写有效邀请码。")
      return
    }
    const eCheck = validateOptionalEmail(signUpEmail)
    if (!eCheck.ok) {
      setError(eCheck.error)
      return
    }

    setBusy(true)
    setError("")
    setFeedback("")
    try {
      const result = await authClient.signUp({
        username: uCheck.username,
        password: signUpPassword,
        confirmPassword: signUpConfirmPassword,
        inviteCode: regPolicy.mode === "invite-only" ? inviteCode : "",
        email: eCheck.email || "",
      })
      setSignUpPassword("")
      setSignUpConfirmPassword("")
      if (result?.sessionState?.status === "authenticated") {
        const emailVerificationFailed = Boolean(eCheck.email && !result.emailVerificationSent)
        const persistentNotice = emailVerificationFailed
          ? `待验证邮箱 ${eCheck.email}：${
              result.emailVerificationError ||
              "验证邮件发送失败，您已自动登录，可稍后在账号设置中重发或修改邮箱。"
            }`
          : ""
        const extraNotice = eCheck.email
          ? result.emailVerificationSent
            ? `已发送验证邮件到 ${eCheck.email}，验证后可用于找回密码与安全提醒。`
            : ""
          : "未绑定邮箱时无法通过邮件自助找回密码，您随时可在账号设置中绑定并验证邮箱。"
        await onSignedIn(result.sessionState, { extraNotice, persistentNotice, isNewAccount: true })
      } else {
        setFeedback("注册成功，请使用用户名和密码登录。")
        setLoginIdentifier(uCheck.username)
        setTab("signin")
      }
    } catch (problem) {
      const code = problem?.code ?? ""
      const shouldSyncPolicy =
        code === "REGISTRATION_CLOSED" ||
        code === "MISSING_INVITE" ||
        code === "INVALID_INVITE" ||
        code === "INVITE_DISABLED" ||
        code === "INVITE_EXPIRED" ||
        code === "INVITE_EXHAUSTED" ||
        code === "AUTH_STORAGE_UNAVAILABLE" ||
        problem?.status === 503
      if (shouldSyncPolicy) {
        const latest = await refreshRegistrationPolicy({ silent: true })
        if (latest?.status === "ready" && latest.mode === "invite-only" && code === "MISSING_INVITE") {
          setError("当前已切换为仅邀请注册，请填写有效邀请码后再提交。")
          return
        }
        if (latest?.status === "ready" && latest.mode === "closed") {
          setError("当前暂停新用户注册。已有账号仍可正常登录或找回密码。")
          return
        }
      }
      setError(problem instanceof Error ? problem.message : "注册失败，请检查信息或邀请码。")
    } finally {
      if (modalMountedRef.current) setBusy(false)
    }
  }

  async function handleRequestReset(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await authClient.requestPasswordReset(resetEmail)
      setFeedback("如果该邮箱已完成绑定验证，重置密码链接已发送到该邮箱。")
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "无法发起密码重置。")
    } finally {
      setBusy(false)
    }
  }

  async function handleConfirmReset(event) {
    event.preventDefault()
    if (busy) return
    if (resetNewPassword.length < PASSWORD_MIN_LENGTH) {
      setError(`新密码至少需要 ${PASSWORD_MIN_LENGTH} 位字符。`)
      return
    }
    if (resetNewPassword !== resetConfirmPassword) {
      setError("两次输入的新密码不一致，请重新确认。")
      return
    }
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await authClient.resetPassword({ token: resetToken, newPassword: resetNewPassword })
      setFeedback("密码已重置，所有旧设备会话已撤销。请使用新密码重新登录。")
      setResetToken("")
      setResetNewPassword("")
      setResetConfirmPassword("")
      setTab("signin")
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "重置密码失败。")
    } finally {
      setBusy(false)
    }
  }

  async function handleSetUsername(event) {
    event.preventDefault()
    if (busy || isOfflineAccount || !user?.id) return
    const targetAccountId = user.id
    const check = validateUsername(fillUsername)
    if (!check.ok) {
      setError(check.error)
      return
    }
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await authClient.setUsername(check.username, { expectedAccountId: targetAccountId })
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setFillUsername("")
      await onRefreshSession?.(targetAccountId)
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setFeedback(`已设置固定用户名 @${check.username}，今后可使用该用户名或邮箱登录。`)
    } catch (problem) {
      if (problem?.code === "ACCOUNT_MISMATCH" || problem?.status === 401) {
        onAuthMismatch?.(problem)
        return
      }
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setError(problem instanceof Error ? problem.message : "设置用户名失败。")
    } finally {
      if (modalMountedRef.current) setBusy(false)
    }
  }

  async function handleUpdateNickname(event) {
    event.preventDefault()
    if (busy || isOfflineAccount || !user?.id) return
    const targetAccountId = user.id
    const trimmed = editNickname.trim()
    if (!trimmed) {
      setError("昵称不能为空。")
      return
    }
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await authClient.updateProfile({ name: trimmed, expectedAccountId: targetAccountId })
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      await onRefreshSession?.(targetAccountId)
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setFeedback("显示昵称已更新。")
    } catch (problem) {
      if (problem?.code === "ACCOUNT_MISMATCH" || problem?.status === 401) {
        onAuthMismatch?.(problem)
        return
      }
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setError(problem instanceof Error ? problem.message : "更新昵称失败。")
    } finally {
      if (modalMountedRef.current) setBusy(false)
    }
  }

  async function handleBindEmail(event) {
    event.preventDefault()
    if (busy || isOfflineAccount || !user?.id) return
    const targetAccountId = user.id
    const check = validateOptionalEmail(bindEmailInput)
    if (!check.ok || !check.email) {
      setError(check.ok ? "请输入电子邮箱地址。" : check.error)
      return
    }
    if (!bindEmailPassword) {
      setError("绑定邮箱前请输入当前登录密码。")
      return
    }
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await authClient.bindEmail({
        email: check.email,
        currentPassword: bindEmailPassword,
        expectedAccountId: targetAccountId,
      })
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setBindEmailInput("")
      setBindEmailPassword("")
      await onRefreshSession?.(targetAccountId)
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setFeedback(`验证邮件已发送到 ${check.email}，点击邮件中的链接即可完成绑定验证。`)
    } catch (problem) {
      if (
        problem?.code === "ACCOUNT_MISMATCH" ||
        (problem?.status === 401 && problem?.code !== "INVALID_PASSWORD")
      ) {
        onAuthMismatch?.(problem)
        return
      }
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      if (problem?.pendingEmailSaved) {
        // Pending email WAS persisted on the server even though verification email delivery failed:
        // sync live session state for this exact account so the UI immediately shows the saved address + resend/edit controls!
        setBindEmailInput("")
        setBindEmailPassword("")
        await onRefreshSession?.(targetAccountId, {
          fallbackPendingEmail: problem.pendingEmail || check.email,
        })
        if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      }
      setError(problem instanceof Error ? problem.message : "绑定邮箱失败。")
    } finally {
      if (modalMountedRef.current) setBusy(false)
    }
  }

  async function handleResendPendingEmail() {
    if (busy || isOfflineAccount || !user?.id) return
    const targetAccountId = user.id
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await authClient.sendVerificationEmail(user?.pendingEmail || user?.email || "", {
        expectedAccountId: targetAccountId,
      })
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setFeedback("已重新发送验证邮件，请前往邮箱点击验证链接。")
    } catch (problem) {
      if (problem?.code === "ACCOUNT_MISMATCH" || problem?.status === 401) {
        onAuthMismatch?.(problem)
        return
      }
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setError(problem instanceof Error ? problem.message : "重发验证邮件失败。")
    } finally {
      if (modalMountedRef.current) setBusy(false)
    }
  }

  async function handleChangeEmail(event) {
    event.preventDefault()
    if (busy || isOfflineAccount || !user?.id) return
    const targetAccountId = user.id
    const check = validateOptionalEmail(changeEmailNew)
    if (!check.ok || !check.email) {
      setError(check.ok ? "请输入新邮箱地址。" : check.error)
      return
    }
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await authClient.changeEmail({
        currentPassword: changeEmailPassword,
        newEmail: check.email,
        expectedAccountId: targetAccountId,
      })
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setChangeEmailPassword("")
      setChangeEmailNew("")
      setFeedback("换绑确认邮件已发送到原邮箱，请先在原邮箱确认后再前往新邮箱完成验证。")
    } catch (problem) {
      if (
        problem?.code === "ACCOUNT_MISMATCH" ||
        (problem?.status === 401 && problem?.code !== "INVALID_PASSWORD")
      ) {
        onAuthMismatch?.(problem)
        return
      }
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setError(problem instanceof Error ? problem.message : "发起换绑邮箱失败。")
    } finally {
      if (modalMountedRef.current) setBusy(false)
    }
  }

  async function handleChangePassword(event) {
    event.preventDefault()
    if (busy || isOfflineAccount || !user?.id) return
    const targetAccountId = user.id
    if (changePwNew.length < PASSWORD_MIN_LENGTH) {
      setError(`新密码至少需要 ${PASSWORD_MIN_LENGTH} 位字符。`)
      return
    }
    if (changePwNew !== changePwConfirm) {
      setError("两次输入的新密码不一致，请重新确认。")
      return
    }
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await authClient.changePassword({
        currentPassword: changePwCurrent,
        newPassword: changePwNew,
        revokeOtherSessions: true,
        expectedAccountId: targetAccountId,
      })
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setChangePwCurrent("")
      setChangePwNew("")
      setChangePwConfirm("")
      setFeedback("登录密码已修改，其他设备会话已自动下线。")
    } catch (problem) {
      if (
        problem?.code === "ACCOUNT_MISMATCH" ||
        (problem?.status === 401 && problem?.code !== "INVALID_PASSWORD")
      ) {
        onAuthMismatch?.(problem)
        return
      }
      if (!modalMountedRef.current || activeModalUserIdRef.current !== targetAccountId) return
      setError(problem instanceof Error ? problem.message : "修改密码失败。")
    } finally {
      if (modalMountedRef.current) setBusy(false)
    }
  }

  async function handleRevokeSession(sessionId, isCurrent) {
    if (isCurrent) {
      onRequestLogout()
      return
    }
    if (busy) return
    setBusy(true)
    setSessionsError("")
    try {
      await authClient.revokeSession(sessionId)
      await loadSessions()
    } catch (problem) {
      setSessionsError(problem instanceof Error ? problem.message : "撤销会话失败。")
    } finally {
      setBusy(false)
    }
  }

  async function handleRevokeOtherSessions() {
    if (busy) return
    setBusy(true)
    setSessionsError("")
    try {
      await authClient.revokeOtherSessions()
      setFeedback("已下线其他全部设备。")
      await loadSessions()
    } catch (problem) {
      setSessionsError(problem instanceof Error ? problem.message : "撤销其他设备失败。")
    } finally {
      setBusy(false)
    }
  }

  if (user) {
    const hasVerifiedEmail = Boolean(user.email && user.emailVerified)
    const pendingOrUnverifiedEmail = !hasVerifiedEmail ? (user.pendingEmail || user.email || "") : ""
    const hasPendingEmail = Boolean(pendingOrUnverifiedEmail)
    return (
      <Modal title="账号与云端同步" close={busy ? () => {} : onClose}>
        <div className="web-modal-body">
          <div className="web-status-card">
            <span className="web-status-badge" data-tone={isOfflineAccount ? "warm" : undefined}>
              {isOfflineAccount ? <CloudOff size={13} aria-hidden="true"/> : <Cloud size={13} aria-hidden="true"/>}
              {isOfflineAccount ? "离线模式 · 已载入本机账号缓存" : "云端同步与离线缓存已开启"}
            </span>
            <strong>{formatAccountLabel(user)}</strong>
            <p>{formatAccountSubline(user)}</p>
            <p>
              离线缓存、待传实战队列与未保存草稿均按当前账号严格隔离保存在本机，不会与游客或其他账号混用。
            </p>
          </div>

          {preferencesAdapter && (
            <AccountPlayerProfileCard
              key={user.id}
              preferencesAdapter={preferencesAdapter}
              isOffline={isOfflineAccount}
            />
          )}

          {!user.username && !isOfflineAccount && (
            <div className="web-status-card">
              <span className="web-status-badge" data-tone="warm">
                <User size={13} aria-hidden="true"/>补填固定用户名（旧邮箱账号）
              </span>
              <p>您的账号暂未设置用户名。补填后固定唯一（不可修改），可直接用用户名登录并保留全部已有套路与实战记录。</p>
              <form className="web-form" onSubmit={handleSetUsername}>
                <label className="web-field">
                  <span>用户名 <small>2–24 位中英文、数字、_ 或 -</small></span>
                  <input
                    type="text"
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="done"
                    disabled={busy}
                    value={fillUsername}
                    onChange={(event) => setFillUsername(event.target.value)}
                    placeholder="例如：直拍小球友_01"
                    aria-invalid={fillUsernameValidation && !fillUsernameValidation.ok ? "true" : undefined}
                  />
                  {fillUsernameValidation && !fillUsernameValidation.ok && (
                    <p className="web-field-error" role="alert">{fillUsernameValidation.error}</p>
                  )}
                </label>
                <div className="web-inline-actions">
                  <button
                    type="submit"
                    className="rally-button primary"
                    disabled={busy || !fillUsernameValidation?.ok}
                  >
                    {busy ? "正在保存…" : "保存固定用户名"}
                  </button>
                </div>
              </form>
            </div>
          )}

          <div className="web-status-card">
            <span className="web-status-badge" data-tone={hasVerifiedEmail ? undefined : "warm"}>
              {hasVerifiedEmail ? <CheckCircle2 size={13} aria-hidden="true"/> : <Mail size={13} aria-hidden="true"/>}
              {hasVerifiedEmail
                ? "已验证绑定邮箱"
                : hasPendingEmail
                  ? "邮箱待验证"
                  : "未绑定邮箱 · 无法邮件找回密码"}
            </span>
            {hasVerifiedEmail ? (
              <>
                <strong>{user.email}</strong>
                <p>已验证邮箱可用于忘记密码时自助邮件找回，并接收新设备登录与关键安全提醒。</p>
                {!isOfflineAccount && (
                  <details className="web-sessions-disclosure">
                    <summary>更换绑定邮箱</summary>
                    <form className="web-form" style={{ marginTop: 10 }} onSubmit={handleChangeEmail}>
                      <PasswordField
                        label="当前登录密码"
                        toggleLabel="当前登录密码"
                        autoComplete="current-password"
                        enterKeyHint="next"
                        required
                        disabled={busy}
                        value={changeEmailPassword}
                        onChange={(event) => setChangeEmailPassword(event.target.value)}
                        placeholder="请输入当前密码"
                      />
                      <label className="web-field">
                        <span>新电子邮箱</span>
                        <input
                          type="email"
                          autoComplete="email"
                          enterKeyHint="done"
                          required
                          disabled={busy}
                          value={changeEmailNew}
                          onChange={(event) => setChangeEmailNew(event.target.value)}
                          placeholder="new-name@example.com"
                        />
                      </label>
                      <div className="web-inline-actions">
                        <button
                          type="submit"
                          className="rally-button"
                          disabled={busy || !changeEmailPassword || !changeEmailNew.trim()}
                        >
                          {busy ? "提交中…" : "发起换绑邮箱"}
                        </button>
                      </div>
                    </form>
                  </details>
                )}
              </>
            ) : (
              <>
                {hasPendingEmail ? (
                  <>
                    <strong>待验证：{pendingOrUnverifiedEmail}</strong>
                    <p>完成邮箱验证前，该邮箱尚不能用于邮件自助找回密码。点击验证邮件中的链接即可完成绑定。</p>
                    {!isOfflineAccount && (
                      <div className="web-inline-actions">
                        <button
                          type="button"
                          className="rally-button primary"
                          disabled={busy}
                          onClick={handleResendPendingEmail}
                        >
                          重新发送验证邮件
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <p>
                    当前账号未绑定邮箱，忘记密码时无法通过邮件自助恢复。绑定并验证邮箱后即可开启邮件登录、邮件找回与安全提醒。
                  </p>
                )}
                {!isOfflineAccount && (
                  <form className="web-form" onSubmit={handleBindEmail}>
                    <label className="web-field">
                      <span>{hasPendingEmail ? "更换待验证邮箱" : "绑定电子邮箱"}</span>
                      <input
                        type="email"
                        name="bindEmail"
                        autoComplete="email"
                        enterKeyHint="next"
                        disabled={busy}
                        value={bindEmailInput}
                        onChange={(event) => setBindEmailInput(event.target.value)}
                        placeholder="name@example.com"
                      />
                    </label>
                    <PasswordField
                      label="当前登录密码"
                      toggleLabel="当前登录密码"
                      inputName="bindEmailPassword"
                      autoComplete="current-password"
                      enterKeyHint="done"
                      required
                      disabled={busy}
                      value={bindEmailPassword}
                      onChange={(event) => setBindEmailPassword(event.target.value)}
                      placeholder="请输入当前密码以确认绑定"
                    />
                    <div className="web-inline-actions">
                      <button
                        type="submit"
                        className="rally-button"
                        disabled={busy || !bindEmailInput.trim() || !bindEmailPassword}
                      >
                        {busy ? "发送中…" : hasPendingEmail ? "更新并发送验证邮件" : "绑定并发送验证邮件"}
                      </button>
                    </div>
                  </form>
                )}
              </>
            )}
          </div>

          {!isOfflineAccount && (
            <details className="web-sessions-disclosure">
              <summary>修改昵称与登录密码</summary>
              <div className="web-modal-body" style={{ marginTop: 10 }}>
                <form className="web-form" onSubmit={handleUpdateNickname}>
                  <label className="web-field">
                    <span>显示昵称 <small>可重复、可随时修改</small></span>
                    <input
                      type="text"
                      autoComplete="nickname"
                      maxLength={40}
                      enterKeyHint="done"
                      disabled={busy}
                      value={editNickname}
                      onChange={(event) => setNicknameEdit({ id: user.id, base: nickname, value: event.target.value })}
                      placeholder="输入显示昵称"
                    />
                  </label>
                  <div className="web-inline-actions">
                    <button
                      type="submit"
                      className="rally-button"
                      disabled={busy || !editNickname.trim() || editNickname.trim() === (user.name || "")}
                    >
                      保存昵称
                    </button>
                  </div>
                </form>

                <form className="web-form" onSubmit={handleChangePassword}>
                  <PasswordField
                    label="当前登录密码"
                    toggleLabel="当前登录密码"
                    autoComplete="current-password"
                    enterKeyHint="next"
                    required
                    disabled={busy}
                    value={changePwCurrent}
                    onChange={(event) => setChangePwCurrent(event.target.value)}
                    placeholder="请输入当前密码"
                  />
                  <PasswordField
                    label={<>新密码 <small>至少 8 位</small></>}
                    toggleLabel="新密码"
                    autoComplete="new-password"
                    enterKeyHint="next"
                    required
                    minLength={PASSWORD_MIN_LENGTH}
                    disabled={busy}
                    value={changePwNew}
                    onChange={(event) => setChangePwNew(event.target.value)}
                    placeholder="设置新密码"
                  />
                  <PasswordField
                    label="确认新密码"
                    toggleLabel="确认新密码"
                    autoComplete="new-password"
                    enterKeyHint="done"
                    required
                    minLength={PASSWORD_MIN_LENGTH}
                    disabled={busy}
                    value={changePwConfirm}
                    onChange={(event) => setChangePwConfirm(event.target.value)}
                    placeholder="再次输入新密码"
                    errorText={changePwMismatch ? "两次输入的新密码不一致。" : ""}
                  />
                  <div className="web-inline-actions">
                    <button
                      type="submit"
                      className="rally-button"
                      disabled={
                        busy ||
                        !changePwCurrent ||
                        changePwNew.length < PASSWORD_MIN_LENGTH ||
                        changePwNew !== changePwConfirm
                      }
                    >
                      修改登录密码
                    </button>
                  </div>
                </form>
              </div>
            </details>
          )}

          <div className="web-status-card">
            <span
              className="web-status-badge"
              data-tone={syncStatus?.sourceDeletedCount > 0 || syncStatus?.failedCount > 0 || syncStatus?.totalCount > 0 ? "warm" : undefined}
            >
              {syncStatus?.sourceDeletedCount > 0 ? <AlertTriangle size={13} aria-hidden="true"/> : <RefreshCw size={13} aria-hidden="true"/>}
              {syncStatus?.totalCount > 0
                ? `待处理离线实战 ${syncStatus.totalCount} 条`
                : "离线补传队列已清空"}
            </span>
            <p>
              {syncStatus?.sourceDeletedCount > 0
                ? `其中 ${syncStatus.sourceDeletedCount} 条对应的远端套路已删除，请打开队列恢复或导出备份。`
                : syncStatus?.totalCount > 0
                  ? "恢复联网或回到前台后将自动补传并按实战 ID 去重，也可立即手动重试。"
                  : "离线状态仍可查看本机缓存套路、记实战与保留套路编辑草稿。"}
            </p>
            <div className="web-inline-actions">
              <button type="button" className="rally-button" disabled={busy} onClick={onOpenSyncQueue}>
                管理离线队列与缓存…
              </button>
            </div>
          </div>

          <div className="web-status-card">
            <span className="web-status-badge">
              <Trash2 size={13} aria-hidden="true"/>30 天回收站
            </span>
            <p>已删除的云端套路会在回收站保留 30 天，期间可一键恢复或主动彻底删除，到期自动清理。</p>
            <div className="web-inline-actions">
              <button type="button" className="rally-button" disabled={busy} onClick={onOpenTrash}>
                打开 30 天回收站…
              </button>
            </div>
          </div>

          <div
            className="web-status-card"
            data-tone={accountDeletion?.status === "pending" ? "danger" : undefined}
          >
            <span
              className="web-status-badge"
              data-tone={accountDeletion?.status === "pending" ? "warm" : undefined}
            >
              <AlertTriangle size={13} aria-hidden="true"/>
              {accountDeletion?.status === "pending" ? "账号处于 7 天注销冷静期" : "数据导出与账号注销"}
            </span>
            <p>
              {accountDeletion?.status === "pending"
                ? `预计彻底清理时间：${formatTime(accountDeletion.scheduledPurgeAt)}（${formatRemainingDuration(accountDeletion.scheduledPurgeAt)}）。冷静期内可随时撤销或导出完整 JSON 数据。`
                : "注销账号前可导出完整 JSON 数据，重验密码后进入 7 天冷静期（期间可撤销），到期彻底清理并防热备复活。"}
            </p>
            <div className="web-inline-actions">
              <button
                type="button"
                className={accountDeletion?.status === "pending" ? "rally-button web-danger-btn" : "rally-button"}
                disabled={busy}
                onClick={onOpenDeletion}
              >
                {accountDeletion?.status === "pending" ? "管理冷静期 / 撤销注销…" : "导出全部数据 / 注销账号…"}
              </button>
            </div>
          </div>

          {guestSnapshot?.hasGuestData && !isOfflineAccount && (
            <div className="web-status-card">
              <span className="web-status-badge" data-tone="warm">
                <Upload size={13} aria-hidden="true"/>本机存在游客数据
              </span>
              <strong>{guestSummaryText}</strong>
              <p>可随时选择迁入云端（默认保留本机副本，或确认成功后仅清除已迁入且未变的游客数据）。</p>
              <div className="web-inline-actions">
                <button type="button" className="rally-button primary" disabled={busy} onClick={onOpenMigration}>
                  迁入游客数据…
                </button>
              </div>
            </div>
          )}

          <details
            className="web-sessions-disclosure"
            onToggle={(event) => {
              if (event.currentTarget.open && !isOfflineAccount) void loadSessions()
            }}
          >
            <summary>已登录设备与会话管理</summary>
            <div className="web-sessions-list">
              {isOfflineAccount ? (
                <p className="rally-muted">当前处于离线状态，联网后可查看与管理已登录设备会话。</p>
              ) : (
                <>
                  <div className="web-inline-actions">
                    <button type="button" className="rally-button" disabled={sessionsLoading || busy} onClick={loadSessions}>
                      <RefreshCw size={14} aria-hidden="true"/>刷新设备
                    </button>
                    {sessions.some((item) => !item.isCurrent) && (
                      <button type="button" className="rally-button" disabled={sessionsLoading || busy} onClick={handleRevokeOtherSessions}>
                        下线其他设备
                      </button>
                    )}
                  </div>
                  {sessionsError && <p className="web-error" role="alert">{sessionsError}</p>}
                  {sessionsLoading && !sessions.length && <p className="rally-muted">正在读取设备会话…</p>}
                  {sessions.map((item) => (
                    <div key={item.id} className="web-session-row">
                      <div className="web-session-meta">
                        <strong>
                          <Laptop size={13} aria-hidden="true"/> {item.isCurrent ? "当前设备" : (item.userAgent || "已登录设备")}
                        </strong>
                        <small>到期：{formatTime(item.expiresAt)}</small>
                      </div>
                      <button
                        type="button"
                        className="rally-button"
                        disabled={busy}
                        onClick={() => handleRevokeSession(item.id, item.isCurrent)}
                      >
                        {item.isCurrent ? "退出本机" : "撤销"}
                      </button>
                    </div>
                  ))}
                </>
              )}
            </div>
          </details>

          {feedback && <p className="web-feedback" role="status">{feedback}</p>}
          {error && <p className="web-error" role="alert">{error}</p>}

          <div className="web-actions">
            <button type="button" className="rally-button" disabled={busy} onClick={onRequestLogout}>
              <LogOut size={15} aria-hidden="true"/>退出登录（切回游客）
            </button>
            <button type="button" className="rally-button primary" disabled={busy} onClick={onClose}>完成</button>
          </div>
        </div>
      </Modal>
    )
  }

  return (
    <Modal title="游客模式与账号登录" close={busy ? () => {} : onClose}>
      <div className="web-modal-body">
        {expiredAccountNotice && (
          <div className="web-status-card" data-tone="danger">
            <span className="web-status-badge" data-tone="warm">
              <AlertTriangle size={13} aria-hidden="true"/>原账号登录会话已过期
            </span>
            <strong>{formatExpiredAccountDetail(expiredAccountNotice)}</strong>
            <p>
              {expiredAccountNotice.pendingCount > 0
                ? `该账号仍有 ${expiredAccountNotice.pendingCount} 条待补传实战已严格锁定保存在本机；仅重新登录原账号后自动补传，切换其他账号无法读取或提交。`
                : "该账号的本机草稿与队列已严格隔离保护；重新登录原账号可继续使用，切换其他账号不会串用。"}
            </p>
          </div>
        )}

        <div className="web-status-card">
          <span className="web-status-badge" data-tone="warm">
            {authDisabled ? <CloudOff size={13} aria-hidden="true"/> : <ShieldCheck size={13} aria-hidden="true"/>}
            {authDisabled ? "本机游客模式（云端认证未启用或离线）" : "本机游客模式（保存在当前浏览器）"}
          </span>
          <strong>{guestSummaryText ? `本机已存 ${guestSummaryText}` : "无需登录即可完整分析、记笔记与记实战"}</strong>
          <p>
            {authDisabled
              ? "本地后端认证当前未开启或不可达。您仍可完整使用全部功能，并在「套路笔记本」导出/导入 v1–v7 JSON 备份。"
              : "登录或注册后即可开启云端同步与离线缓存；检测到本机游客数据时会由您明确选择迁入策略（默认保留本机副本）。"}
          </p>
        </div>

        <div className="web-tabs" role="group" aria-label="账号操作切换">
          <button type="button" aria-pressed={tab === "signin"} onClick={() => { setTab("signin"); setError(""); setFeedback("") }}>登录</button>
          <button
            type="button"
            aria-pressed={tab === "signup"}
            onClick={() => {
              setTab("signup")
              setError("")
              setFeedback("")
              if (!authDisabled) void refreshRegistrationPolicy({ silent: false })
            }}
          >
            注册
          </button>
          <button type="button" aria-pressed={tab === "reset"} onClick={() => { setTab("reset"); setError(""); setFeedback("") }}>找回密码</button>
        </div>

        {tab === "signin" && (
          <form className="web-form" onSubmit={handleSignIn}>
            <label className="web-field">
              <span>用户名或邮箱</span>
              <input
                type="text"
                name="identifier"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="next"
                required
                disabled={busy}
                value={loginIdentifier}
                onChange={(event) => setLoginIdentifier(event.target.value)}
                placeholder="输入用户名或已验证邮箱"
              />
              <p className="web-field-hint">新注册账号的邮箱在完成验证前暂不可用于登录，请先使用注册用户名登录；验证通过后即可使用邮箱登录。</p>
            </label>
            <PasswordField
              label="密码"
              toggleLabel="登录密码"
              inputName="password"
              autoComplete="current-password"
              enterKeyHint="go"
              required
              minLength={PASSWORD_MIN_LENGTH}
              disabled={busy}
              value={loginPassword}
              onChange={(event) => setLoginPassword(event.target.value)}
              placeholder="请输入登录密码"
            />
            <div className="web-signin-recovery">
              <button
                type="button"
                className="rally-link-button"
                disabled={busy}
                onClick={() => {
                  setTab("reset")
                  setError("")
                  setFeedback("")
                }}
              >
                忘记密码？前往找回密码
              </button>
              <p className="web-field-hint">
                已绑定并验证邮箱可通过邮件重置密码；未绑定邮箱的账号暂无法自助找回，请联系管理员协助处理。
              </p>
            </div>
            <div className="web-actions">
              <button type="button" className="rally-button" disabled={busy} onClick={onClose}>继续游客使用</button>
              <button type="submit" className="rally-button primary" disabled={busy || !loginIdentifier.trim() || !loginPassword}>
                {busy ? "正在登录…" : "登录云端"}
              </button>
            </div>
          </form>
        )}

        {tab === "signup" && (
          authDisabled ? (
            <div className="web-status-card" data-tone="danger">
              <span className="web-status-badge" data-tone="warm">
                <CloudOff size={13} aria-hidden="true"/>云端注册暂不可用
              </span>
              <p>当前未连接认证服务，暂无法注册新账号；您可继续使用本机游客模式并随时导出 JSON 备份。</p>
              <div className="web-actions">
                <button type="button" className="rally-button" onClick={onClose}>继续游客使用</button>
              </div>
            </div>
          ) : regPolicy.status === "loading" ? (
            <div className="web-status-card" role="status">
              <span className="web-status-badge">
                <RefreshCw size={13} aria-hidden="true"/>正在确认注册开放状态…
              </span>
              <p>正在向服务端核对当前是否开放注册，确认前暂不开放提交。已有账号可直接切换到「登录」或「找回密码」。</p>
            </div>
          ) : regPolicy.status === "unavailable" ? (
            <div className="web-status-card" data-tone="danger" role="alert">
              <span className="web-status-badge" data-tone="warm">
                <AlertTriangle size={13} aria-hidden="true"/>暂时无法确认注册状态
              </span>
              <p>{regPolicy.error || "暂时无法确认当前注册状态，已暂停新用户注册，请稍后重试。已有账号仍可正常登录或找回密码。"}</p>
              <div className="web-inline-actions">
                <button
                  type="button"
                  className="rally-button primary"
                  disabled={busy}
                  onClick={() => void refreshRegistrationPolicy({ silent: false })}
                >
                  <RefreshCw size={14} aria-hidden="true"/>重新检测
                </button>
                <button
                  type="button"
                  className="rally-button"
                  onClick={() => { setTab("signin"); setError(""); setFeedback("") }}
                >
                  前往登录
                </button>
              </div>
            </div>
          ) : regPolicy.mode === "closed" ? (
            <div className="web-status-card" data-tone="danger" role="status">
              <span className="web-status-badge" data-tone="warm">
                <AlertTriangle size={13} aria-hidden="true"/>当前暂停新用户注册
              </span>
              <p>站点当前已关闭新用户注册，请稍后再试。已有账号仍可正常登录或找回密码。</p>
              <div className="web-inline-actions">
                <button
                  type="button"
                  className="rally-button"
                  disabled={busy}
                  onClick={() => void refreshRegistrationPolicy({ silent: false })}
                >
                  <RefreshCw size={14} aria-hidden="true"/>刷新状态
                </button>
                <button
                  type="button"
                  className="rally-button primary"
                  onClick={() => { setTab("signin"); setError(""); setFeedback("") }}
                >
                  已有账号，去登录
                </button>
              </div>
            </div>
          ) : (
            <form className="web-form" onSubmit={handleSignUp}>
              {regPolicy.mode === "open" && (
                <p className="web-field-hint" data-testid="signup-open-hint">
                  当前已开放注册，无需邀请码，注册后立即自动登录并开启云端同步。
                </p>
              )}
              <label className="web-field">
                <span>用户名 <small>固定唯一，2–24 位中英文、数字、_ 或 -</small></span>
                <input
                  type="text"
                  name="username"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="next"
                  required
                  disabled={busy}
                  value={signUpUsername}
                  onChange={(event) => setSignUpUsername(event.target.value)}
                  placeholder="例如：直拍小球友_01"
                  aria-invalid={signUpUsernameValidation && !signUpUsernameValidation.ok ? "true" : undefined}
                />
                {signUpUsernameValidation && !signUpUsernameValidation.ok ? (
                  <p className="web-field-error" role="alert">{signUpUsernameValidation.error}</p>
                ) : (
                  <p className="web-field-hint">英文登录不区分大小写，注册后固定唯一；昵称默认与用户名相同，可在设置随时修改。</p>
                )}
              </label>

              <PasswordField
                label={<>密码 <small>至少 8 位</small></>}
                toggleLabel="注册密码"
                inputName="password"
                autoComplete="new-password"
                enterKeyHint="next"
                required
                minLength={PASSWORD_MIN_LENGTH}
                disabled={busy}
                value={signUpPassword}
                onChange={(event) => setSignUpPassword(event.target.value)}
                placeholder="设置登录密码"
              />

              <PasswordField
                label="确认密码"
                toggleLabel="确认密码"
                inputName="confirmPassword"
                autoComplete="new-password"
                enterKeyHint="next"
                required
                minLength={PASSWORD_MIN_LENGTH}
                disabled={busy}
                value={signUpConfirmPassword}
                onChange={(event) => setSignUpConfirmPassword(event.target.value)}
                placeholder="再次输入密码以确认"
                errorText={signUpPasswordMismatch ? "两次输入的密码不一致，请检查后重试。" : ""}
              />

              {regPolicy.mode === "invite-only" && (
                <label className="web-field">
                  <span>邀请码 <small>必填</small></span>
                  <input
                    type="text"
                    name="inviteCode"
                    autoComplete="off"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    enterKeyHint="next"
                    required
                    disabled={busy}
                    value={inviteCode}
                    onChange={(event) => setInviteCode(event.target.value)}
                    placeholder="输入 6 位邀请码（不区分大小写，兼容旧码）"
                  />
                </label>
              )}

              <label className="web-field">
                <span>电子邮箱（选填） <small>用于验证与邮件找回密码</small></span>
                <input
                  type="email"
                  name="email"
                  autoComplete="email"
                  enterKeyHint="done"
                  disabled={busy}
                  value={signUpEmail}
                  onChange={(event) => setSignUpEmail(event.target.value)}
                  placeholder="可留空，之后随时在设置中绑定"
                  aria-invalid={signUpEmailValidation && !signUpEmailValidation.ok ? "true" : undefined}
                />
                {signUpEmailValidation && !signUpEmailValidation.ok ? (
                  <p className="web-field-error" role="alert">{signUpEmailValidation.error}</p>
                ) : (
                  <p className="web-field-hint">
                    {signUpEmail.trim()
                      ? "注册后会立即登录云端并发送验证邮件；验证前请使用用户名登录，验证通过后可用于邮箱登录与找回密码。"
                      : "不填邮箱也可立即登录使用云端同步，但忘记密码时无法通过邮件自助找回。"}
                  </p>
                )}
              </label>

              <div className="web-actions">
                <button type="button" className="rally-button" disabled={busy} onClick={onClose}>取消</button>
                <button
                  type="submit"
                  className="rally-button primary"
                  disabled={
                    busy ||
                    !signUpUsernameValidation?.ok ||
                    signUpPassword.length < PASSWORD_MIN_LENGTH ||
                    signUpPassword !== signUpConfirmPassword ||
                    (regPolicy.mode === "invite-only" && !inviteCode.trim()) ||
                    Boolean(signUpEmailValidation && !signUpEmailValidation.ok)
                  }
                >
                  {busy ? "正在注册并登录…" : "注册并登录"}
                </button>
              </div>
            </form>
          )
        )}

        {tab === "reset" && (
          <div className="web-modal-body">
            <p className="web-divider-note">
              仅已绑定并完成验证的邮箱支持通过邮件自助找回密码。未绑定或未验证邮箱的账号无法收到重置邮件，如需恢复请联系管理员协助处理。
            </p>
            <form className="web-form" onSubmit={handleRequestReset}>
              <label className="web-field">
                <span>1. 发送重置链接到已验证邮箱</span>
                <input
                  type="email"
                  name="resetEmail"
                  autoComplete="email"
                  enterKeyHint="send"
                  required
                  disabled={busy}
                  value={resetEmail}
                  onChange={(event) => setResetEmail(event.target.value)}
                  placeholder="输入已绑定验证的邮箱"
                />
              </label>
              <div className="web-actions">
                <button type="submit" className="rally-button" disabled={busy || !resetEmail.trim()}>
                  {busy ? "发送中…" : "发送重置说明"}
                </button>
              </div>
            </form>

            <form className="web-form" onSubmit={handleConfirmReset}>
              <label className="web-field">
                <span>2. 输入重置令牌</span>
                <input
                  type="text"
                  name="resetToken"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="next"
                  required
                  disabled={busy}
                  value={resetToken}
                  onChange={(event) => setResetToken(event.target.value)}
                  placeholder="粘贴重置令牌"
                />
              </label>
              <PasswordField
                label={<>新密码 <small>至少 8 位</small></>}
                toggleLabel="新密码"
                inputName="newPassword"
                autoComplete="new-password"
                enterKeyHint="next"
                required
                minLength={PASSWORD_MIN_LENGTH}
                disabled={busy}
                value={resetNewPassword}
                onChange={(event) => setResetNewPassword(event.target.value)}
                placeholder="设置新密码"
              />
              <PasswordField
                label="确认新密码"
                toggleLabel="确认新密码"
                inputName="confirmNewPassword"
                autoComplete="new-password"
                enterKeyHint="done"
                required
                minLength={PASSWORD_MIN_LENGTH}
                disabled={busy}
                value={resetConfirmPassword}
                onChange={(event) => setResetConfirmPassword(event.target.value)}
                placeholder="再次输入新密码"
                errorText={resetPasswordMismatch ? "两次输入的新密码不一致，请检查后重试。" : ""}
              />
              <div className="web-actions">
                <button
                  type="submit"
                  className="rally-button primary"
                  disabled={
                    busy ||
                    !resetToken.trim() ||
                    resetNewPassword.length < PASSWORD_MIN_LENGTH ||
                    resetNewPassword !== resetConfirmPassword
                  }
                >
                  {busy ? "正在重置…" : "确认重置密码"}
                </button>
              </div>
            </form>
          </div>
        )}

        {feedback && <p className="web-feedback" role="status">{feedback}</p>}
        {error && <p className="web-error" role="alert">{error}</p>}
      </div>
    </Modal>
  )
}

export default function WebApp() {
  const authClient = useMemo(() => createAuthClient(), [])
  const guestStore = useMemo(() => createGuestStore(), [])
  const migrationCoordinator = useMemo(() => createMigrationCoordinator(), [])

  const [authState, setAuthState] = useState({ status: "loading", user: null, session: null })
  const [guestSnapshot, setGuestSnapshot] = useState(null)
  const [syncStatusState, setSyncStatusState] = useState({ accountId: null, status: EMPTY_SYNC_STATUS })
  const [syncStatusCheckedAccountId, setSyncStatusCheckedAccountId] = useState(null)
  const [initialBootSettled, setInitialBootSettled] = useState(false)
  const [startupNotebookHandled, setStartupNotebookHandled] = useState(false)
  const [expiredAccountNotice, setExpiredAccountNotice] = useState(null)
  const [urlAuthLanding] = useState(() => {
    try {
      const url = new URL(window.location.href)
      let resetToken = ""
      let touched = false

      // Prefer URL fragment (#resetToken=...) so browsers never send the token in HTTP logs or Referer.
      if (url.hash && url.hash.length > 1) {
        const hashParams = new URLSearchParams(url.hash.slice(1))
        const fromHash = hashParams.get("resetToken") || ""
        if (fromHash) {
          resetToken = fromHash
          hashParams.delete("resetToken")
          const nextHash = hashParams.toString()
          url.hash = nextHash ? `#${nextHash}` : ""
          touched = true
        }
      }
      if (!resetToken) {
        const fromQuery = url.searchParams.get("resetToken") || ""
        if (fromQuery) {
          resetToken = fromQuery
        }
      }

      const authAction = url.searchParams.get("authAction") || ""
      const status = url.searchParams.get("status") || ""
      const code = url.searchParams.get("code") || ""
      const sessionOutcome = url.searchParams.get("session") || ""
      for (const param of ["resetToken", "authAction", "status", "code", "session"]) {
        if (url.searchParams.has(param)) {
          url.searchParams.delete(param)
          touched = true
        }
      }
      if (touched) {
        window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`)
      }

      let noticeBanner = ""
      let modalFeedback = ""
      let modalError = ""
      let openModal = Boolean(resetToken)

      if (authAction === "verify-email") {
        if (status === "success") {
          if (sessionOutcome === "established") {
            modalFeedback = "邮箱验证成功，已为您自动登录并开启云端同步。"
            noticeBanner = modalFeedback
            openModal = false
          } else if (sessionOutcome === "active") {
            modalFeedback = "邮箱验证成功！现在可用于邮件找回密码与安全提醒。"
            noticeBanner = modalFeedback
            openModal = false
          } else if (sessionOutcome === "different-account") {
            modalFeedback =
              "邮箱已验证成功！检测到当前浏览器正登录着其他账号，为保护数据安全未自动切换，请退出当前账号后登录目标账号。"
            noticeBanner = modalFeedback
            openModal = true
          } else {
            modalFeedback = "邮箱验证已完成，现在可以登录并启用云端同步。"
            noticeBanner = modalFeedback
            openModal = true
          }
        } else {
          openModal = true
          modalError =
            code === "TOKEN_ALREADY_USED"
              ? "该邮箱验证链接已使用，如已完成验证请直接登录。"
              : code === "EMAIL_ALREADY_IN_USE"
                ? "该邮箱已被其他账号绑定验证，当前验证链接已失效。"
                : code === "ACCOUNT_DISABLED"
                  ? "该账号已被管理员停用，无法完成验证。"
                  : code === "ACCOUNT_DELETED"
                    ? "该账号已注销，验证链接已失效。"
                    : "邮箱验证链接无效或已过期，请在登录后前往账号设置重新发送验证邮件。"
          noticeBanner = modalError
        }
      } else if (authAction === "change-email-confirmed") {
        noticeBanner = "原邮箱已确认换绑申请，请前往新邮箱查收并点击最终验证链接。"
        modalFeedback = noticeBanner
      } else if (authAction === "change-email") {
        if (status === "success") {
          noticeBanner = "新邮箱绑定成功，其他设备会话已自动下线。"
          modalFeedback = noticeBanner
        } else if (code === "EMAIL_CHANGE_CONFLICT") {
          noticeBanner = "无法完成邮箱换绑，该新邮箱当前暂不可用。原绑定邮箱保持不变，请使用其他邮箱重新发起换绑。"
          modalError = noticeBanner
          openModal = true
        } else {
          noticeBanner = "换绑邮箱链接无效或已过期，请重新发起换绑。"
          modalError = noticeBanner
        }
      }

      return { resetToken, noticeBanner, modalFeedback, modalError, openModal }
    } catch {
      return { resetToken: "", noticeBanner: "", modalFeedback: "", modalError: "", openModal: false }
    }
  })
  const resetTokenFromUrl = urlAuthLanding.resetToken
  const [accountModalOpen, setAccountModalOpen] = useState(() => Boolean(urlAuthLanding.openModal))
  const [syncQueueModalOpen, setSyncQueueModalOpen] = useState(false)
  const [trashModalOpen, setTrashModalOpen] = useState(false)
  const [deletionModalOpen, setDeletionModalOpen] = useState(false)
  const [logoutModalOpen, setLogoutModalOpen] = useState(false)
  const [migrationPrompt, setMigrationPrompt] = useState(null)
  const [accountDeletionState, setAccountDeletionState] = useState({ accountId: null, status: null })
  const [persistentAccountNotice, setPersistentAccountNotice] = useState(null)
  const [banner, setBanner] = useState(() => {
    if (!urlAuthLanding.noticeBanner) return null
    const isError = Boolean(urlAuthLanding.modalError)
    return {
      text: urlAuthLanding.noticeBanner,
      tone: isError ? "error" : "info",
      persistent: isError,
    }
  })

  const showBanner = useCallback((text, { tone = "info", persistent = false } = {}) => {
    if (!text) {
      setBanner(null)
      return
    }
    setBanner({
      text: String(text),
      tone: tone === "error" ? "error" : "info",
      persistent: Boolean(persistent || tone === "error"),
    })
  }, [])

  const activeUserIdRef = useRef(null)
  const activeUserRef = useRef(null)
  const newlyRegisteredAccountIdRef = useRef(null)
  const activeStorageRef = useRef(null)
  const sessionRequestSeq = useRef(0)

  const refreshGuestSnapshot = useCallback(async () => {
    try {
      const snapshot = await guestStore.snapshotForMigration()
      setGuestSnapshot(snapshot)
      return snapshot
    } catch {
      setGuestSnapshot(null)
      return null
    }
  }, [guestStore])

  const pauseAndCountExpiredAccount = useCallback(async (expiredId) => {
    let pendingCount = 0
    if (activeStorageRef.current?.accountId === expiredId) {
      try {
        await activeStorageRef.current.pauseQueueForAuthExpiry()
        const status = await activeStorageRef.current.getSyncStatus()
        pendingCount = status.totalCount
      } catch { /* Ignore. */ }
      activeStorageRef.current.dispose()
      return pendingCount
    }
    try {
      const tempBackend = createIndexedDbAccountBackend({ accountId: expiredId })
      const queued = await tempBackend.listQueue()
      pendingCount = queued.length
      for (const entry of queued) {
        if (
          entry.status === QUEUE_STATUS.PENDING ||
          entry.status === QUEUE_STATUS.SYNCING ||
          entry.status === QUEUE_STATUS.RETRYING
        ) {
          await tempBackend.updateQueueItem(entry.queueId, (current) => ({
            ...current,
            status: QUEUE_STATUS.AUTH_PAUSED,
            lastError: "登录会话已过期，待原账号重新登录后自动补传。",
            lastStatus: 401,
            updatedAt: Date.now(),
          }))
        }
      }
    } catch { /* Ignore IndexedDB unavailability. */ }
    return pendingCount
  }, [])

  const reconcileSession = useCallback(
    async ({ promptIfEligible = false, showSwitchNotice = false } = {}) => {
      const seq = ++sessionRequestSeq.current
      const previousUserId = activeUserIdRef.current
      const lastBefore = readLastAccount()
      const queriedAccountId =
        previousUserId ||
        (lastBefore && (lastBefore.active || lastBefore.expired) ? lastBefore.accountId : null)

      // Safely reconcile any deferred offline server sign-out WITHOUT revoking a newer account!
      const pendingResolution = await reconcilePendingServerSignOut({
        authClient,
        expectedAccountId: queriedAccountId,
      })
      if (seq !== sessionRequestSeq.current) return pendingResolution.session
      if (pendingResolution.hadPending && pendingResolution.stillOffline) {
        activeUserIdRef.current = null
        setAuthState({ status: "guest", user: null, session: null })
        await refreshGuestSnapshot()
        return { status: "guest", user: null, session: null }
      }

      const next =
        pendingResolution.hadPending && pendingResolution.session
          ? pendingResolution.session
          : await authClient.getSession(queriedAccountId ? { expectedAccountId: queriedAccountId } : undefined)
      if (seq !== sessionRequestSeq.current) return next

      // Offline reopen continuity: enforce persisted sessionExpiresAt (fail-closed if expired or missing)!
      if (next.status === "unavailable") {
        const last = readLastAccount()
        if (last?.active && !isLastAccountSessionExpired(last)) {
          const offlineState = {
            status: "offline-authenticated",
            user: {
              id: last.accountId,
              name: last.name,
              username: last.username ?? "",
              email: last.email,
              pendingEmail: last.pendingEmail ?? "",
              emailVerified: Boolean(last.emailVerified),
            },
            session: {
              expiresAt: last.sessionExpiresAt,
            },
          }
          activeUserIdRef.current = last.accountId
          activeUserRef.current = offlineState.user
          setAuthState(offlineState)
          await refreshGuestSnapshot()
          return offlineState
        }

        // Known expired offline session: lock cached reads and retain pending queue bound to original account!
        if (last && (last.active || last.expired) && isLastAccountSessionExpired(last)) {
          const pendingCount = await pauseAndCountExpiredAccount(last.accountId)
          if (seq !== sessionRequestSeq.current) return next
          const notice = buildExpiredAccountNotice({
            accountId: last.accountId,
            primary: last,
            fallback: activeUserRef.current,
            pendingCount,
          })
          if (last.active) {
            markAccountExpired(last.accountId)
            showBanner(
              pendingCount > 0
                ? `原账号（${formatExpiredAccountDetail(notice)}）会话已过期，离线缓存已锁定；${pendingCount} 条待补传实战已安全保留，请联网后重新登录原账号。`
                : `原账号（${formatExpiredAccountDetail(notice)}）会话已过期，离线缓存已锁定，请联网后重新登录。`,
              { tone: "error", persistent: true },
            )
          }
          if (last.active || pendingCount > 0) {
            setExpiredAccountNotice(notice)
          }
        }

        activeUserIdRef.current = null
        activeUserRef.current = null
        newlyRegisteredAccountIdRef.current = null
        setMigrationPrompt(null)
        setSyncQueueModalOpen(false)
        setTrashModalOpen(false)
        setDeletionModalOpen(false)
        setLogoutModalOpen(false)
        setAccountDeletionState({ accountId: null, status: null })
        setPersistentAccountNotice(null)
        setAuthState(next)
        await refreshGuestSnapshot()
        return next
      }

      if (next.status === "authenticated") {
        const nextUserId = next.user.id
        writeActiveAccount(next.user, next.session)
        activeUserIdRef.current = nextUserId
        activeUserRef.current = next.user
        setExpiredAccountNotice(null)
        setAccountDeletionState({
          accountId: nextUserId,
          status: next.accountDeletion?.status === "pending" ? next.accountDeletion : null,
        })
        setAuthState(next)

        if (previousUserId !== null && previousUserId !== nextUserId) {
          activeStorageRef.current?.dispose?.()
          newlyRegisteredAccountIdRef.current = null
          setMigrationPrompt(null)
          setSyncQueueModalOpen(false)
          setTrashModalOpen(false)
          setDeletionModalOpen(false)
          setLogoutModalOpen(false)
          setPersistentAccountNotice(null)
          if (showSwitchNotice) {
            showBanner("检测到账号已切换，已隔离原账号缓存与草稿并加载当前账号数据。")
          }
        } else if (next.user?.emailVerified) {
          setPersistentAccountNotice((prev) => (prev?.accountId === nextUserId ? null : prev))
        }

        const snapshot = await refreshGuestSnapshot()
        if (seq !== sessionRequestSeq.current) return next

        if (
          promptIfEligible &&
          snapshot?.hasGuestData &&
          shouldPromptGuestMigration(nextUserId, snapshot)
        ) {
          setMigrationPrompt({ user: next.user, snapshot })
        }
        return next
      }

      // Account permanently deleted: ONLY purge local cache & drafts when the server
      // cryptographically confirmed the deleted session belongs to the exact queried account
      // AND this async response has not been superseded. Otherwise safely lock & preserve!
      if (next.status === "deleted") {
        const last = readLastAccount()
        const decision = resolveDeletedAccountSessionDecision({
          response: next,
          queriedAccountId,
          liveActiveAccountId: activeUserIdRef.current,
          lastAccount: last,
          requestSeq: seq,
          currentSeq: sessionRequestSeq.current,
        })

        if (decision.action === "ignore_stale") {
          return next
        }

        if (decision.action === "purge_confirmed" && decision.accountId) {
          const confirmedId = decision.accountId
          if (seq !== sessionRequestSeq.current) return next
          if (activeStorageRef.current?.accountId === confirmedId) {
            await activeStorageRef.current.purgeLocalAccountData().catch(() => {})
          } else {
            clearWebDrafts(confirmedId)
            clearLastAccount(confirmedId)
            try {
              const tempBackend = createIndexedDbAccountBackend({ accountId: confirmedId })
              await tempBackend.purgeAccountDatabase()
            } catch { /* ignore */ }
          }
          if (seq !== sessionRequestSeq.current) return next
          activeUserIdRef.current = null
          activeUserRef.current = null
          newlyRegisteredAccountIdRef.current = null
          setMigrationPrompt(null)
          setSyncQueueModalOpen(false)
          setTrashModalOpen(false)
          setDeletionModalOpen(false)
          setLogoutModalOpen(false)
          setAccountDeletionState({ accountId: null, status: null })
          setPersistentAccountNotice(null)
          setExpiredAccountNotice(null)
          setAuthState({ status: "guest", user: null, session: null })
          showBanner("该账号已完成注销彻底清理，已清除本机残留缓存并切回游客模式。", { tone: "error", persistent: true })
          await refreshGuestSnapshot()
          return { status: "guest", user: null, session: null }
        }

        // Unconfirmed / cross-account deleted cookie (e.g., Tab B switched to Account B which was deleted,
        // while Tab A still holds Account A's unsynced local queue & drafts): NEVER purge Account A!
        if (decision.action === "lock_and_preserve" && decision.accountId) {
          const preserveId = decision.accountId
          const pendingCount = await pauseAndCountExpiredAccount(preserveId)
          if (seq !== sessionRequestSeq.current) return next
          markAccountExpired(preserveId)
          const preservedMeta = last?.accountId === preserveId ? last : null
          setExpiredAccountNotice(
            buildExpiredAccountNotice({
              accountId: preserveId,
              primary: preservedMeta,
              fallback: activeUserRef.current,
              pendingCount,
            }),
          )
          showBanner(
            pendingCount > 0
              ? `检测到当前浏览器会话已切换或已失效，已安全锁定并完整保留原账号的 ${pendingCount} 条待补传实战与草稿，请重新登录原账号继续同步。`
              : "检测到当前浏览器会话已切换或已失效，已安全锁定并保留原账号本机数据，请重新登录原账号。",
            { tone: "error", persistent: true },
          )
        }

        activeUserIdRef.current = null
        activeUserRef.current = null
        newlyRegisteredAccountIdRef.current = null
        setMigrationPrompt(null)
        setSyncQueueModalOpen(false)
        setTrashModalOpen(false)
        setDeletionModalOpen(false)
        setLogoutModalOpen(false)
        setAccountDeletionState({ accountId: null, status: null })
        setPersistentAccountNotice(null)
        setAuthState({ status: "guest", user: null, session: null })
        await refreshGuestSnapshot()
        return { status: "guest", user: null, session: null }
      }

      // Online response confirms no active authenticated session (guest / unverified / disabled).
      const last = readLastAccount()
      const expiredId = previousUserId || (last?.active || last?.expired ? last.accountId : null)

      if (expiredId) {
        const pendingCount = await pauseAndCountExpiredAccount(expiredId)
        if (seq !== sessionRequestSeq.current) return next

        const notice = buildExpiredAccountNotice({
          accountId: expiredId,
          primary: last?.accountId === expiredId ? last : null,
          fallback: activeUserRef.current,
          pendingCount,
        })

        // Only surface expired notice if the user did not intentionally sign out.
        if (last?.accountId === expiredId && last.active) {
          markAccountExpired(expiredId)
          setExpiredAccountNotice(notice)
          showBanner(
            pendingCount > 0
              ? `账号（${formatExpiredAccountDetail(notice)}）会话已过期，${pendingCount} 条待补传实战已严格绑定原账号保留，仅原账号重登后可补传。`
              : `账号（${formatExpiredAccountDetail(notice)}）登录会话已过期，已安全切回游客模式并隔离原账号本地数据。`,
            { tone: "error", persistent: true },
          )
        } else if (last?.accountId === expiredId && last.expired && pendingCount > 0) {
          setExpiredAccountNotice(notice)
        } else if (previousUserId && (!last || last.accountId !== expiredId) && (pendingCount > 0 || activeUserRef.current?.id === expiredId)) {
          setExpiredAccountNotice(notice)
          showBanner(
            pendingCount > 0
              ? `账号（${formatExpiredAccountDetail(notice)}）会话已过期，${pendingCount} 条待补传实战已严格绑定原账号保留，仅原账号重登后可补传。`
              : `账号（${formatExpiredAccountDetail(notice)}）登录会话已过期，已安全切回游客模式并隔离原账号本地数据。`,
            { tone: "error", persistent: true },
          )
        } else if (showSwitchNotice && previousUserId !== null) {
          showBanner("登录会话已结束，已切回本机游客模式。")
        }
      }

      activeUserIdRef.current = null
      activeUserRef.current = null
      newlyRegisteredAccountIdRef.current = null
      setMigrationPrompt(null)
      setSyncQueueModalOpen(false)
      setTrashModalOpen(false)
      setDeletionModalOpen(false)
      setLogoutModalOpen(false)
      setAccountDeletionState({ accountId: null, status: null })
      setPersistentAccountNotice(null)
      setAuthState(next)
      await refreshGuestSnapshot()
      return next
    },
    [authClient, pauseAndCountExpiredAccount, refreshGuestSnapshot, showBanner],
  )

  useEffect(() => {
    let active = true
    queueMicrotask(() => {
      if (!active) return
      void reconcileSession({ promptIfEligible: true }).finally(() => {
        if (active) setInitialBootSettled(true)
      })
    })
    return () => {
      active = false
    }
  }, [reconcileSession])

  useEffect(() => {
    const unsubscribeGuest = guestStore.subscribeRoutines(() => {
      void refreshGuestSnapshot()
    })
    const unsubscribeAuth = subscribeAuthScopeChanges((event) => {
      setStartupNotebookHandled(true)
      // Immediately dispose current account storage & close account-bound modals on cross-tab switch/sign-out/expiry
      // so no delayed in-flight response can pollute cache or UI.
      if (activeUserIdRef.current && event?.accountId !== activeUserIdRef.current) {
        activeStorageRef.current?.dispose?.()
        setLogoutModalOpen(false)
        setSyncQueueModalOpen(false)
        setTrashModalOpen(false)
        setDeletionModalOpen(false)
        setMigrationPrompt(null)
        setAccountDeletionState({ accountId: null, status: null })
        setPersistentAccountNotice(null)
      }
      if (event?.reason === "sign-out" && event?.previousAccountId) {
        clearLastAccount(event.previousAccountId)
      } else if (event?.reason === "session-expired" && event?.previousAccountId) {
        markAccountExpired(event.previousAccountId)
      }
      void reconcileSession({ promptIfEligible: false, showSwitchNotice: true })
    })
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void reconcileSession({ promptIfEligible: false, showSwitchNotice: true }).then((state) => {
          if (state?.status === "authenticated" && activeStorageRef.current?.accountId === state.user.id) {
            void activeStorageRef.current.flushQueue({ manual: false })
          }
        })
      }
    }
    const onOnline = () => {
      void reconcileSession({ promptIfEligible: false, showSwitchNotice: true }).then((state) => {
        if (state?.status === "authenticated" && activeStorageRef.current?.accountId === state.user.id) {
          void activeStorageRef.current.flushQueue({ manual: false, resumeAuthPaused: true })
        }
      })
    }
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("online", onOnline)
    return () => {
      unsubscribeGuest()
      unsubscribeAuth()
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("online", onOnline)
    }
  }, [guestStore, reconcileSession, refreshGuestSnapshot])

  useEffect(() => {
    if (!banner || banner.persistent) return undefined
    const timer = setTimeout(() => setBanner(null), 7000)
    return () => clearTimeout(timer)
  }, [banner])

  const handleAuthMismatch = useCallback((info) => {
    const activeId = activeUserIdRef.current
    const mismatchSeq = sessionRequestSeq.current
    setMigrationPrompt(null)
    setTrashModalOpen(false)
    setDeletionModalOpen(false)
    if (
      shouldPurgeOnAuthMismatch({ info, activeAccountId: activeId }) &&
      activeStorageRef.current?.accountId === activeId &&
      mismatchSeq === sessionRequestSeq.current
    ) {
      void activeStorageRef.current.purgeLocalAccountData().catch(() => {})
    }
    void reconcileSession({ promptIfEligible: false, showSwitchNotice: true })
  }, [reconcileSession])

  const user =
    authState.status === "authenticated" || authState.status === "offline-authenticated"
      ? authState.user
      : null
  const activeAccountId = user?.id ?? null

  const offlineAccountStorage = useMemo(() => {
    if (!activeAccountId) return null
    return createOfflineAccountStorage({ accountId: activeAccountId })
  }, [activeAccountId])

  const syncStatus =
    activeAccountId && syncStatusState.accountId === activeAccountId
      ? syncStatusState.status
      : EMPTY_SYNC_STATUS
  const activeAccountDeletion =
    activeAccountId && accountDeletionState.accountId === activeAccountId
      ? accountDeletionState.status
      : null

  const activeSessionExpiresAt = parseSessionExpiresAt(authState.session?.expiresAt)

  useEffect(() => {
    if (!offlineAccountStorage) return
    offlineAccountStorage.setSessionExpiresAt(activeSessionExpiresAt)
  }, [offlineAccountStorage, activeSessionExpiresAt])

  const lockOpenExpiredOfflineAccount = useCallback(
    async (expiredAccountId) => {
      if (!expiredAccountId || activeUserIdRef.current !== expiredAccountId) return
      const seq = ++sessionRequestSeq.current
      const last = readLastAccount()
      const fallbackUser = activeUserRef.current
      const pendingCount = await pauseAndCountExpiredAccount(expiredAccountId)
      if (seq !== sessionRequestSeq.current) return
      markAccountExpired(expiredAccountId)
      activeUserIdRef.current = null
      activeUserRef.current = null
      newlyRegisteredAccountIdRef.current = null
      setLogoutModalOpen(false)
      setSyncQueueModalOpen(false)
      setTrashModalOpen(false)
      setDeletionModalOpen(false)
      setMigrationPrompt(null)
      setAccountDeletionState({ accountId: null, status: null })
      setPersistentAccountNotice(null)
      setSyncStatusState({ accountId: null, status: EMPTY_SYNC_STATUS })
      setAuthState({ status: "unavailable", user: null, session: null })
      const notice = buildExpiredAccountNotice({
        accountId: expiredAccountId,
        primary: last?.accountId === expiredAccountId ? last : null,
        fallback: fallbackUser,
        pendingCount,
      })
      const displayName = formatExpiredAccountDetail(notice)
      setExpiredAccountNotice(notice)
      showBanner(
        pendingCount > 0
          ? `原账号（${displayName}）会话已到期，离线缓存已自动锁定；${pendingCount} 条待补传实战已安全保留，请联网后重新登录原账号。`
          : `原账号（${displayName}）会话已到期，离线缓存已自动锁定，请联网后重新登录。`,
        { tone: "error", persistent: true },
      )
      await refreshGuestSnapshot()
    },
    [pauseAndCountExpiredAccount, refreshGuestSnapshot, showBanner],
  )

  // Live expiry enforcement for pages that stay open offline past sessionExpiresAt!
  // Uses clamped <= 1h chunks to avoid 32-bit setTimeout overflow on 30-day sessions.
  useEffect(() => {
    if (!activeAccountId || !Number.isFinite(activeSessionExpiresAt)) return
    const MAX_TIMER_DELAY_MS = 60 * 60 * 1000
    let timerId = null
    let cancelled = false

    const handleDue = () => {
      if (cancelled || activeUserIdRef.current !== activeAccountId) return
      const offlineNow =
        authState.status === "offline-authenticated" ||
        syncStatus.isOffline ||
        (typeof navigator !== "undefined" && navigator.onLine === false)
      if (offlineNow) {
        void lockOpenExpiredOfflineAccount(activeAccountId)
      } else {
        void reconcileSession({ promptIfEligible: false, showSwitchNotice: true })
      }
    }

    const scheduleCheck = () => {
      if (cancelled) return
      if (timerId !== null) {
        clearTimeout(timerId)
        timerId = null
      }
      const remaining = activeSessionExpiresAt - Date.now()
      if (remaining <= 0) {
        handleDue()
        return
      }
      const delay = Math.min(remaining, MAX_TIMER_DELAY_MS)
      timerId = setTimeout(() => {
        timerId = null
        scheduleCheck()
      }, delay)
    }

    const onWake = () => {
      if (Date.now() >= activeSessionExpiresAt) handleDue()
    }

    scheduleCheck()
    window.addEventListener("focus", onWake)
    window.addEventListener("offline", onWake)
    document.addEventListener("visibilitychange", onWake)
    return () => {
      cancelled = true
      if (timerId !== null) clearTimeout(timerId)
      window.removeEventListener("focus", onWake)
      window.removeEventListener("offline", onWake)
      document.removeEventListener("visibilitychange", onWake)
    }
  }, [
    activeAccountId,
    activeSessionExpiresAt,
    authState.status,
    syncStatus.isOffline,
    lockOpenExpiredOfflineAccount,
    reconcileSession,
  ])

  useEffect(() => {
    let cancelled = false
    activeStorageRef.current = offlineAccountStorage
    if (!offlineAccountStorage) return undefined
    offlineAccountStorage.setAuthMismatchHandler(handleAuthMismatch)
    offlineAccountStorage.setRoutineTrashedHandler((item) => {
      showBanner(`套路「${item?.title || "未命名"}」已移入 30 天回收站，可在「账号 → 30 天回收站」中一键恢复。`)
    })
    const unsubscribeSync = offlineAccountStorage.subscribeSyncStatus((status) => {
      if (cancelled) return
      setSyncStatusState({ accountId: offlineAccountStorage.accountId, status })
      setSyncStatusCheckedAccountId(offlineAccountStorage.accountId)
    })
    void offlineAccountStorage.getSyncStatus?.().catch(() => null).finally(() => {
      if (!cancelled) setSyncStatusCheckedAccountId(offlineAccountStorage.accountId)
    })
    return () => {
      cancelled = true
      unsubscribeSync()
      offlineAccountStorage.dispose()
      if (activeStorageRef.current === offlineAccountStorage) {
        activeStorageRef.current = null
      }
    }
  }, [offlineAccountStorage, handleAuthMismatch, showBanner])

  // Trigger automatic flush once online authenticated session is active (including after original account re-login).
  useEffect(() => {
    if (authState.status !== "authenticated" || !offlineAccountStorage) return
    if (offlineAccountStorage.accountId !== authState.user.id) return
    void offlineAccountStorage.flushQueue({ manual: false, resumeAuthPaused: true }).then((result) => {
      if (result?.uploadedCount > 0) {
        showBanner(`已自动补传 ${result.uploadedCount} 条离线实战记录（按实战 ID 去重）。`)
      } else if (result?.sourceDeletedCount > 0) {
        showBanner("有离线实战对应的远端套路已删除，请点击顶部提示恢复另存或导出备份。", {
          tone: "error",
          persistent: true,
        })
      }
    })
  }, [authState, offlineAccountStorage, showBanner])

  const activeDraftStore = useMemo(() => createWebDraftStorage(activeAccountId), [activeAccountId])
  const activeStartupPreference = useMemo(
    () => createDefaultNotebookPreference(() => window.localStorage, () => resolveWebStartupScope(activeAccountId)),
    [activeAccountId],
  )
  const markStartupNotebookHandled = useCallback(() => {
    setStartupNotebookHandled(true)
  }, [])
  const activeRoutines = offlineAccountStorage ?? guestStore
  const activePreferencesAdapter = offlineAccountStorage
    ? offlineAccountStorage.preferencesAdapter
    : guestStore.preferencesAdapter
  const activeStorageCopy = useMemo(
    () => buildStorageCopy(user, authState.status, syncStatus),
    [user, authState.status, syncStatus],
  )

  async function handleSignedIn(
    nextSession,
    { extraNotice = "", persistentNotice = "", isNewAccount = false } = {},
  ) {
    setStartupNotebookHandled(true)
    sessionRequestSeq.current += 1
    const previousUserId = activeUserIdRef.current
    const nextUserId = nextSession.user.id
    if (previousUserId && previousUserId !== nextUserId) {
      activeStorageRef.current?.dispose?.()
    }
    writeActiveAccount(nextSession.user, nextSession.session)
    clearPendingServerSignOut()
    activeUserIdRef.current = nextUserId
    activeUserRef.current = nextSession.user
    newlyRegisteredAccountIdRef.current = isNewAccount ? nextUserId : null
    setExpiredAccountNotice(null)
    setAccountDeletionState({
      accountId: nextUserId,
      status: nextSession.accountDeletion?.status === "pending" ? nextSession.accountDeletion : null,
    })
    setPersistentAccountNotice(
      persistentNotice
        ? { accountId: nextUserId, text: persistentNotice, actionLabel: "去账号设置" }
        : null,
    )
    setAuthState(nextSession)
    publishAuthScopeChange(nextUserId, { reason: "sign-in", previousAccountId: previousUserId })
    setAccountModalOpen(false)

    const displayLabel = formatAccountLabel(nextSession.user)
    const noticeSuffix = extraNotice ? ` ${extraNotice}` : ""
    const snapshot = await refreshGuestSnapshot()
    if (snapshot?.hasGuestData && shouldPromptGuestMigration(nextUserId, snapshot)) {
      setMigrationPrompt({ user: nextSession.user, snapshot, isNewAccount: Boolean(isNewAccount) })
      if (extraNotice) showBanner(extraNotice)
    } else if (snapshot?.hasGuestData) {
      showBanner(`已登录 ${displayLabel}。本机仍有游客副本，可在账号弹窗中随时迁入。${noticeSuffix}`)
    } else {
      showBanner(`已登录 ${displayLabel}，云端同步与离线缓存已开启。${noticeSuffix}`)
    }
  }

  async function handleRefreshSession(expectedAccountId = null, { fallbackPendingEmail = "" } = {}) {
    const targetId = expectedAccountId || activeUserIdRef.current || null
    const live = await authClient.getSession({ expectedAccountId: targetId ?? undefined })
    if (live.status === "authenticated" && live.user?.id) {
      if (targetId && live.user.id !== targetId) {
        void reconcileSession({ promptIfEligible: false, showSwitchNotice: true })
        return
      }
      if (activeUserIdRef.current && live.user.id !== activeUserIdRef.current) {
        void reconcileSession({ promptIfEligible: false, showSwitchNotice: true })
        return
      }
      writeActiveAccount(live.user, live.session)
      activeUserRef.current = live.user
      if (live.user.emailVerified) {
        setPersistentAccountNotice((prev) => (prev?.accountId === live.user.id ? null : prev))
      }
      setAuthState(live)
      return
    }
    if (live.status === "guest" || live.status === "deleted") {
      void reconcileSession({ promptIfEligible: false, showSwitchNotice: true })
      return
    }
    // Transient session refresh failure right after server confirmed pendingEmailSaved:
    // update ONLY if still the exact same active account so UI matches persisted DB state.
    if (fallbackPendingEmail && targetId && activeUserIdRef.current === targetId) {
      setAuthState((prev) => {
        if (prev?.user?.id !== targetId) return prev
        const nextUser = { ...prev.user, pendingEmail: fallbackPendingEmail }
        writeActiveAccount(nextUser, prev.session)
        activeUserRef.current = nextUser
        return { ...prev, user: nextUser }
      })
    }
  }

  async function handleLogoutSignedOutLocked({
    accountId,
    name,
    username,
    email,
    emailVerified,
    pendingCount,
    message,
  }) {
    setStartupNotebookHandled(true)
    sessionRequestSeq.current += 1
    const fallbackUser = activeUserRef.current
    activeUserIdRef.current = null
    activeUserRef.current = null
    newlyRegisteredAccountIdRef.current = null
    setLogoutModalOpen(false)
    setSyncQueueModalOpen(false)
    setTrashModalOpen(false)
    setDeletionModalOpen(false)
    setMigrationPrompt(null)
    setAccountModalOpen(false)
    setAccountDeletionState({ accountId: null, status: null })
    setPersistentAccountNotice(null)
    setSyncStatusState({ accountId: null, status: EMPTY_SYNC_STATUS })
    setAuthState({ status: "guest", user: null, session: null })
    setExpiredAccountNotice(
      buildExpiredAccountNotice({
        accountId,
        primary: {
          accountId,
          name: name ?? "",
          username: username ?? "",
          email: email ?? "",
          emailVerified: Boolean(emailVerified),
        },
        fallback: fallbackUser,
        pendingCount: pendingCount ?? 0,
      }),
    )
    await refreshGuestSnapshot()
    showBanner(
      message ||
        "退出期间检测到本机新增变更，已保留全部本机数据并锁定原账号，请重新登录原账号。",
      { tone: "error", persistent: true },
    )
  }

  async function handleLogoutCompleted(result) {
    setStartupNotebookHandled(true)
    setLogoutModalOpen(false)
    setSyncQueueModalOpen(false)
    setTrashModalOpen(false)
    setDeletionModalOpen(false)
    setMigrationPrompt(null)
    setAccountModalOpen(false)
    setExpiredAccountNotice(null)
    setAccountDeletionState({ accountId: null, status: null })
    setPersistentAccountNotice(null)
    setSyncStatusState({ accountId: null, status: EMPTY_SYNC_STATUS })

    if (result.accountSwitched) {
      // Another tab had already switched to a new account: reconcile cleanly to that new account without signing it out!
      await reconcileSession({ promptIfEligible: false, showSwitchNotice: true })
      showBanner("已清理原账号本机缓存；检测到另一标签页已切换新账号，已保留新账号会话。")
      return
    }

    sessionRequestSeq.current += 1
    activeUserIdRef.current = null
    activeUserRef.current = null
    newlyRegisteredAccountIdRef.current = null
    setAuthState({ status: "guest", user: null, session: null })
    await refreshGuestSnapshot()

    const parts = ["已退出登录并彻底清除本机账号缓存与草稿"]
    if (result.syncedCount > 0) parts.unshift(`已先同步 ${result.syncedCount} 条实战`)
    if (result.exported) parts.unshift(`已确认备份保存（${result.exported.routineCount} 条套路）`)
    if (result.pendingServerSignOut) parts.push("恢复联网后将自动核对并注销原账号服务端会话")
    showBanner(`${parts.join("，")}，当前为本机游客模式。`)
  }

  async function openManualMigration() {
    if (!user) return
    const snapshot = await refreshGuestSnapshot()
    setAccountModalOpen(false)
    if (!snapshot?.hasGuestData) {
      showBanner("本机当前没有可迁入的游客数据。")
      return
    }
    setMigrationPrompt({
      user,
      snapshot,
      isNewAccount: newlyRegisteredAccountIdRef.current === user.id,
    })
  }

  async function handleMigrationCompleted(result) {
    const promptUserId = migrationPrompt?.user?.id ?? null
    const isNewAccount = Boolean(
      promptUserId &&
        promptUserId === activeUserIdRef.current &&
        (migrationPrompt?.isNewAccount || newlyRegisteredAccountIdRef.current === promptUserId),
    )
    if (isNewAccount && promptUserId) {
      // Carry over guest 套路库实操教程 completion ONLY when guest genuinely completed it AND migration
      // succeeded to this new account. Uses a lazy storage getter inside try/catch so blocked storage
      // can NEVER disrupt an already-succeeded migration.
      carryOverGuestTutorialCompletion({
        targetAccountId: promptUserId,
        migrationResult: result,
        isNewAccount: true,
        getStorage: () => window.localStorage,
      })
    }
    setMigrationPrompt(null)
    await refreshGuestSnapshot()
    if (result.skipped) {
      showBanner("已跳过迁入，本机游客数据完整保留。")
      return
    }
    const parts = []
    if (result.migratedCount > 0) {
      if (result.routinesAlreadyImported && !result.cloudIntact) {
        parts.push(`该批 ${result.migratedCount} 条套路此前已导入过，但云端已有记录缺失或修改（未重复导入）`)
      } else if (result.routinesAlreadyImported) {
        parts.push(`该批 ${result.migratedCount} 条套路已在云端存在（未重复导入）`)
      } else {
        parts.push(`已迁入 ${result.migratedCount} 条套路到当前账号`)
      }
    }
    if (result.prefsMigrated) {
      parts.push("已同步游客对手接法偏好")
    } else if (result.prefsPreservedExisting) {
      const reason =
        result.prefsSkipReason === "conflict_409"
          ? "其他设备同时更新了云端接法偏好，未覆盖云端，本机游客偏好已保留未清除"
          : "当前账号已有云端接法偏好，未覆盖云端，本机游客偏好已保留未清除"
      parts.push(reason)
    }

    const summaryPrefix = parts.length ? `${parts.join("；")}。` : "游客数据已核对完成。"
    if (result.mode === MIGRATION_MODES.CLEAR) {
      const preservedTotal = result.preservedCount + result.newlyAddedCount
      const detail =
        preservedTotal > 0
          ? `已清理 ${result.deletedCount} 条未变游客套路，安全保留了期间改动/新增的 ${preservedTotal} 条本机记录。`
          : result.deletedCount > 0 || result.prefsCleared
            ? `已确认云端写入并清理 ${result.deletedCount} 条本机游客套路${result.prefsCleared ? "及游客偏好" : ""}。`
            : ""
      showBanner(`${summaryPrefix}${detail}`)
      return
    }
    showBanner(`${summaryPrefix}已保留本机游客副本。`)
  }

  function handleMigrationSnapshotChanged(latestSnapshot) {
    setGuestSnapshot(latestSnapshot)
    if (!latestSnapshot?.hasGuestData) {
      setMigrationPrompt(null)
      showBanner("本机游客数据已为空，无需迁入。")
      return
    }
    setMigrationPrompt((prev) => (prev ? { ...prev, snapshot: latestSnapshot } : null))
  }

  if (authState.status === "loading") {
    return <div className="web-boot" role="status">正在连接账号与本机套路库…</div>
  }

  const isOfflineAccount = Boolean(user && (authState.status === "offline-authenticated" || syncStatus.isOffline))
  const hasAttentionQueue = Boolean(user && (syncStatus.sourceDeletedCount > 0 || syncStatus.failedCount > 0))
  const hasPendingQueue = Boolean(user && syncStatus.totalCount > 0)
  const hasPendingGuestDot = Boolean(user && !isOfflineAccount && guestSnapshot?.hasGuestData)

  const accountButton = (
    <button
      type="button"
      className="web-account-button"
      data-signed-in={Boolean(user)}
      data-offline={isOfflineAccount ? "true" : undefined}
      data-attention={hasAttentionQueue ? "true" : undefined}
      aria-label={
        user
          ? `账号：${formatAccountLabel(user)}${isOfflineAccount ? "（离线缓存）" : ""}${hasPendingQueue ? `，${syncStatus.totalCount} 条实战待同步` : ""}，点击管理同步`
          : expiredAccountNotice
            ? "原账号会话已过期，点击重新登录"
            : "当前游客模式，点击登录或注册"
      }
      onClick={() => {
        void refreshGuestSnapshot()
        setAccountModalOpen(true)
      }}
    >
      {hasAttentionQueue ? (
        <AlertTriangle size={16} aria-hidden="true"/>
      ) : isOfflineAccount ? (
        <CloudOff size={16} aria-hidden="true"/>
      ) : user ? (
        <UserCheck size={16} aria-hidden="true"/>
      ) : (
        <User size={16} aria-hidden="true"/>
      )}
      <span className="web-account-label">
        {user ? (user.name || "已登录") : "登录"}
      </span>
      {hasPendingQueue && (
        <span className="web-queue-count" aria-hidden="true">{syncStatus.totalCount}</span>
      )}
      {!hasPendingQueue && (hasPendingGuestDot || Boolean(expiredAccountNotice)) && (
        <span className="web-account-dot" aria-hidden="true"/>
      )}
      {user && !isOfflineAccount && !hasPendingQueue && !hasPendingGuestDot && (
        <span className="web-account-dot" data-kind="synced" aria-hidden="true"/>
      )}
    </button>
  )

  let syncStripText = ""
  let syncStripTone = "warm"
  let syncStripAction = "queue"
  if (user) {
    if (syncStatus.sourceDeletedCount > 0) {
      syncStripText = `有 ${syncStatus.sourceDeletedCount} 条离线实战的远端源套路已删除，请处理恢复或导出`
      syncStripTone = "danger"
    } else if (syncStatus.preferencesConflict) {
      syncStripText = "个人默认或接法偏好在多设备间存在版本冲突，请在账号设置中确认保留云端或覆盖"
      syncStripTone = "danger"
      syncStripAction = "account"
    } else if (syncStatus.syncingCount > 0) {
      syncStripText = `正在补传离线实战记录（队列共 ${syncStatus.totalCount} 条）…`
      syncStripTone = "sync"
    } else if (syncStatus.failedCount > 0) {
      syncStripText = `有 ${syncStatus.failedCount} 条离线实战补传失败，可手动重试或导出备份`
      syncStripTone = "danger"
    } else if (isOfflineAccount) {
      syncStripText =
        syncStatus.totalCount > 0
          ? `离线模式 · 本地缓存可用 · ${syncStatus.totalCount} 条实战待联网补传`
          : syncStatus.pendingPreferences
            ? "离线模式 · 个人设置已暂存本机，联网后将自动同步"
            : "离线模式 · 已载入本机账号缓存，可回看套路、记实战与保留编辑草稿"
      syncStripTone = "warm"
      if (syncStatus.totalCount === 0 && syncStatus.pendingPreferences) syncStripAction = "account"
    } else if (syncStatus.retryingCount > 0 || syncStatus.pendingCount > 0) {
      syncStripText = `有 ${syncStatus.totalCount} 条离线实战等待补传（恢复后自动重试并按 ID 去重）`
      syncStripTone = "warm"
    } else if (syncStatus.pendingPreferences) {
      syncStripText = "个人设置待同步到云端，联网后将自动提交"
      syncStripTone = "warm"
      syncStripAction = "account"
    }
  }

  return (
    <div className="web-shell">
      {user && persistentAccountNotice && persistentAccountNotice.accountId === user.id && (
        <div
          className="web-sync-strip web-persistent-alert"
          data-tone="danger"
          data-persistent="true"
          data-testid="web-persistent-account-notice"
          role="alert"
        >
          <span>{persistentAccountNotice.text}</span>
          <div className="web-strip-actions">
            {persistentAccountNotice.actionLabel && (
              <button type="button" onClick={() => setAccountModalOpen(true)}>
                {persistentAccountNotice.actionLabel}
              </button>
            )}
            <button
              type="button"
              aria-label="关闭重要提示"
              onClick={() => setPersistentAccountNotice(null)}
            >
              关闭
            </button>
          </div>
        </div>
      )}

      {user && activeAccountDeletion?.status === "pending" && (
        <div className="web-sync-strip" data-tone="danger" role="status">
          <span>
            账号处于 7 天注销冷静期，将于 {formatTime(activeAccountDeletion.scheduledPurgeAt)} 彻底清理（
            {formatRemainingDuration(activeAccountDeletion.scheduledPurgeAt)}）
          </span>
          <button type="button" onClick={() => setDeletionModalOpen(true)}>
            管理或撤销注销
          </button>
        </div>
      )}

      {syncStripText && (
        <div className="web-sync-strip" data-tone={syncStripTone} role="status">
          <span>{syncStripText}</span>
          <button
            type="button"
            onClick={() => (syncStripAction === "account" ? setAccountModalOpen(true) : setSyncQueueModalOpen(true))}
          >
            {syncStripAction === "account"
              ? "去处理"
              : syncStatus.sourceDeletedCount > 0
                ? "处理恢复"
                : "查看队列"}
          </button>
        </div>
      )}

      {!user && expiredAccountNotice && (
        <div className="web-sync-strip" data-tone="danger" role="status">
          <span>
            原账号（{formatExpiredAccountDetail(expiredAccountNotice)}）会话已过期
            {expiredAccountNotice.pendingCount > 0
              ? ` · ${expiredAccountNotice.pendingCount} 条待传实战已锁定保留`
              : ""}
          </span>
          <button type="button" onClick={() => setAccountModalOpen(true)}>
            重新登录
          </button>
        </div>
      )}

      {(() => {
        const hasPriorityFlow = Boolean(
          urlAuthLanding.openModal ||
          urlAuthLanding.resetToken ||
          urlAuthLanding.noticeBanner ||
          accountModalOpen ||
          migrationPrompt ||
          expiredAccountNotice ||
          logoutModalOpen ||
          syncQueueModalOpen ||
          trashModalOpen ||
          deletionModalOpen ||
          syncStatus.preferencesConflict ||
          syncStatus.sourceDeletedCount > 0 ||
          activeAccountDeletion?.status === "pending",
        )
        return (
          <RallyWorkbench
            key={activeAccountId ? `user:${activeAccountId}` : "guest"}
            routines={activeRoutines}
            draftStore={activeDraftStore}
            startupPreference={activeStartupPreference}
            startupNotebookReady={initialBootSettled && (!activeAccountId || syncStatusCheckedAccountId === activeAccountId)}
            suppressDefaultNotebook={Boolean(startupNotebookHandled || hasPriorityFlow)}
            suppressAutoTour={hasPriorityFlow}
            onStartupNotebookHandled={markStartupNotebookHandled}
            preferencesAdapter={activePreferencesAdapter}
            storageCopy={activeStorageCopy}
            topBarRight={accountButton}
          />
        )
      })()}

      {accountModalOpen && (
        <AccountModal
          authState={authState}
          guestSnapshot={guestSnapshot}
          syncStatus={syncStatus}
          accountDeletion={activeAccountDeletion}
          expiredAccountNotice={expiredAccountNotice}
          authClient={authClient}
          preferencesAdapter={activePreferencesAdapter}
          initialResetToken={resetTokenFromUrl}
          initialFeedback={urlAuthLanding.modalFeedback}
          initialError={urlAuthLanding.modalError}
          onClose={() => setAccountModalOpen(false)}
          onSignedIn={handleSignedIn}
          onRefreshSession={handleRefreshSession}
          onAuthMismatch={handleAuthMismatch}
          onRequestLogout={() => {
            setAccountModalOpen(false)
            setLogoutModalOpen(true)
          }}
          onOpenMigration={openManualMigration}
          onOpenSyncQueue={() => {
            setAccountModalOpen(false)
            setSyncQueueModalOpen(true)
          }}
          onOpenTrash={() => {
            setAccountModalOpen(false)
            setTrashModalOpen(true)
          }}
          onOpenDeletion={() => {
            setAccountModalOpen(false)
            setDeletionModalOpen(true)
          }}
        />
      )}

      {trashModalOpen && user && offlineAccountStorage && (
        <TrashModal
          key={JSON.stringify([user.id, Boolean(isOfflineAccount)])}
          user={user}
          offlineStorage={offlineAccountStorage}
          isOffline={isOfflineAccount}
          onClose={() => setTrashModalOpen(false)}
          onBanner={showBanner}
          onAuthMismatch={handleAuthMismatch}
        />
      )}

      {deletionModalOpen && user && offlineAccountStorage && (
        <AccountDeletionModal
          key={user.id}
          user={user}
          deletionStatus={activeAccountDeletion}
          offlineStorage={offlineAccountStorage}
          isOffline={isOfflineAccount}
          onClose={() => setDeletionModalOpen(false)}
          onStatusChanged={(next) =>
            setAccountDeletionState({
              accountId: user.id,
              status: next?.status === "pending" ? next : null,
            })
          }
          onBanner={showBanner}
          onAuthMismatch={handleAuthMismatch}
        />
      )}

      {syncQueueModalOpen && user && offlineAccountStorage && (
        <SyncQueueModal
          user={user}
          syncStatus={syncStatus}
          offlineStorage={offlineAccountStorage}
          isOffline={isOfflineAccount}
          onClose={() => setSyncQueueModalOpen(false)}
          onBanner={showBanner}
        />
      )}

      {logoutModalOpen && user && offlineAccountStorage && (
        <LogoutModal
          user={user}
          offlineStorage={offlineAccountStorage}
          authClient={authClient}
          isOffline={isOfflineAccount}
          onClose={() => setLogoutModalOpen(false)}
          onCompleted={handleLogoutCompleted}
          onSignedOutLocked={handleLogoutSignedOutLocked}
          onOpenQueue={() => {
            setLogoutModalOpen(false)
            setSyncQueueModalOpen(true)
          }}
        />
      )}

      {migrationPrompt && user && offlineAccountStorage && migrationPrompt.user.id === user.id && (
        <MigrationModal
          user={user}
          snapshot={migrationPrompt.snapshot}
          coordinator={migrationCoordinator}
          guestStore={guestStore}
          cloudStorage={offlineAccountStorage}
          authClient={authClient}
          onClose={() => setMigrationPrompt(null)}
          onCompleted={handleMigrationCompleted}
          onSnapshotChanged={handleMigrationSnapshotChanged}
          onAuthMismatch={handleAuthMismatch}
        />
      )}

      {banner && (
        <div
          className="web-banner"
          data-tone={banner.tone}
          data-persistent={banner.persistent ? "true" : undefined}
          role={banner.tone === "error" ? "alert" : "status"}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)}>
            {banner.tone === "error" ? "关闭" : "知道了"}
          </button>
        </div>
      )}
    </div>
  )
}
