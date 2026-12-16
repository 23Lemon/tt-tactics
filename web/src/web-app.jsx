import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Cloud, CloudOff, Laptop, LogOut, RefreshCw, ShieldCheck, Upload, User, UserCheck } from "lucide-react"
import RallyWorkbench from "../../app/rally/rally-workbench.jsx"
import { Modal } from "../../app/routine-controls.jsx"
import { createAuthClient } from "./auth-client.mjs"
import { createCloudStorage } from "./cloud-storage.mjs"
import { createGuestStore } from "./guest-store.mjs"
import {
  DEFAULT_MIGRATION_MODE,
  MIGRATION_MODES,
  createMigrationCoordinator,
  shouldPromptGuestMigration,
} from "./migration.mjs"
import {
  createWebDraftStorage,
  publishAuthScopeChange,
  subscribeAuthScopeChanges,
} from "./scoped-drafts.mjs"

function buildStorageCopy(user, authStatus) {
  if (user) {
    return {
      saveHint: `保存后将同步到当前账号（${user.name || user.email}）的云端套路库。`,
      libraryHint: `当前账号：${user.name || user.email} · 套路、笔记与实战记录已开启云端同步，并兼容 v1–v7 JSON 备份。`,
      preferencesHint: "接法偏好随当前已验证账号同步到云端，并与本机游客偏好隔离。",
      aboutHint: "已登录独立站云端同步。跨站迁移或备份可在「套路笔记本」导出或导入 JSON（兼容 v1–v7）。",
    }
  }
  const suffix = authStatus === "disabled" || authStatus === "unavailable"
    ? "当前为本机游客模式（离线/本地单机可用），随时可导出 JSON 备份。"
    : "当前为本机游客模式（IndexedDB 本地保存），登录后可选择是否迁入云端，默认保留本机副本。"
  return {
    saveHint: "保存在当前浏览器的本机游客库（IndexedDB），可随时导出 JSON 备份，或登录后选择迁入云端。",
    libraryHint: suffix,
    preferencesHint: "游客模式下接法偏好仅保存在本机游客区，不与登录账号混用。",
    aboutHint: "游客模式下套路、笔记与实战记录保存在本机 IndexedDB，支持 v1–v7 JSON 单条分享与整库备份，并可在登录后按需迁入云端。",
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

function formatSessionTime(isoOrMs) {
  if (!isoOrMs) return ""
  try {
    return new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" }).format(new Date(isoOrMs))
  } catch {
    return ""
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
          <p>目标账号：{user.name || "未命名球友"}（{user.email}）</p>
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

function AccountModal({
  authState,
  guestSnapshot,
  authClient,
  initialTab = "signin",
  initialResetToken = "",
  onClose,
  onSignedIn,
  onSignedOut,
  onOpenMigration,
}) {
  const [tab, setTab] = useState(initialResetToken ? "reset" : initialTab)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [feedback, setFeedback] = useState("")
  const [needsVerifyEmail, setNeedsVerifyEmail] = useState("")

  // Sign-in fields
  const [loginEmail, setLoginEmail] = useState("")
  const [loginPassword, setLoginPassword] = useState("")

  // Sign-up fields
  const [signUpName, setSignUpName] = useState("")
  const [signUpEmail, setSignUpEmail] = useState("")
  const [signUpPassword, setSignUpPassword] = useState("")
  const [inviteCode, setInviteCode] = useState("")

  // Password reset fields
  const [resetEmail, setResetEmail] = useState("")
  const [resetToken, setResetToken] = useState(initialResetToken)
  const [resetNewPassword, setResetNewPassword] = useState("")

  // Active sessions for signed-in user
  const [sessions, setSessions] = useState([])
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [sessionsError, setSessionsError] = useState("")

  const user = authState.user
  const guestSummaryText = summarizeGuestData(guestSnapshot)
  const authDisabled = authState.status === "disabled" || authState.status === "unavailable"

  const loadSessions = useCallback(async () => {
    if (!user) return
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
  }, [authClient, user])

  async function handleSignIn(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError("")
    setFeedback("")
    setNeedsVerifyEmail("")
    try {
      const nextSession = await authClient.signIn({ email: loginEmail, password: loginPassword })
      await onSignedIn(nextSession)
    } catch (problem) {
      const message = problem instanceof Error ? problem.message : "登录失败，请重试。"
      setError(message)
      if (problem?.status === 403 || /验证|verify/i.test(message)) {
        setNeedsVerifyEmail(loginEmail.trim())
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleResendVerification() {
    if (busy || !needsVerifyEmail) return
    setBusy(true)
    setError("")
    try {
      await authClient.sendVerificationEmail(needsVerifyEmail)
      setFeedback("已重新发送验证邮件，请完成邮箱验证后再登录。")
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "重发验证邮件失败。")
    } finally {
      setBusy(false)
    }
  }

  async function handleSignUp(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await authClient.signUp({
        name: signUpName,
        email: signUpEmail,
        password: signUpPassword,
        inviteCode,
      })
      setFeedback("注册已提交。请先完成邮箱验证，验证通过后再切换到「登录」开启云端同步。")
      setNeedsVerifyEmail(signUpEmail.trim())
      setSignUpPassword("")
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "注册失败，请检查信息或邀请码。")
    } finally {
      setBusy(false)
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
      setFeedback("如果该邮箱已注册，重置密码说明已发送。收到令牌后可在下方完成重置。")
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "无法发起密码重置。")
    } finally {
      setBusy(false)
    }
  }

  async function handleConfirmReset(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError("")
    setFeedback("")
    try {
      await authClient.resetPassword({ token: resetToken, newPassword: resetNewPassword })
      setFeedback("密码已重置，所有旧设备会话已撤销。请使用新密码重新登录。")
      setResetToken("")
      setResetNewPassword("")
      setTab("signin")
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "重置密码失败。")
    } finally {
      setBusy(false)
    }
  }

  async function handleSignOut() {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      await authClient.signOut()
      await onSignedOut()
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "退出登录失败，请重试。")
      setBusy(false)
    }
  }

  async function handleRevokeSession(sessionId, isCurrent) {
    if (busy) return
    setBusy(true)
    setSessionsError("")
    try {
      await authClient.revokeSession(sessionId)
      if (isCurrent) {
        await onSignedOut()
        return
      }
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
    return (
      <Modal title="账号与云端同步" close={busy ? () => {} : onClose}>
        <div className="web-modal-body">
          <div className="web-status-card">
            <span className="web-status-badge">
              <Cloud size={13} aria-hidden="true"/>云端同步已开启
            </span>
            <strong>{user.name || "已验证球友"}</strong>
            <p>{user.email}</p>
            <p>未保存草稿按当前账号独立保存在本机，不会与游客或其他账号混用。</p>
          </div>

          {guestSnapshot?.hasGuestData && (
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
              if (event.currentTarget.open) void loadSessions()
            }}
          >
            <summary>已登录设备与会话管理</summary>
            <div className="web-sessions-list">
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
                    <small>到期：{formatSessionTime(item.expiresAt)}</small>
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
            </div>
          </details>

          {feedback && <p className="web-feedback" role="status">{feedback}</p>}
          {error && <p className="web-error" role="alert">{error}</p>}

          <div className="web-actions">
            <button type="button" className="rally-button" disabled={busy} onClick={handleSignOut}>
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
        <div className="web-status-card">
          <span className="web-status-badge" data-tone="warm">
            {authDisabled ? <CloudOff size={13} aria-hidden="true"/> : <ShieldCheck size={13} aria-hidden="true"/>}
            {authDisabled ? "本机游客模式（云端认证未启用）" : "本机游客模式（IndexedDB）"}
          </span>
          <strong>{guestSummaryText ? `本机已存 ${guestSummaryText}` : "无需登录即可完整分析、记笔记与记实战"}</strong>
          <p>
            {authDisabled
              ? "本地后端认证当前未开启或不可达。您仍可完整使用全部功能，并在「套路笔记本」导出/导入 v1–v7 JSON 备份。"
              : "登录已验证账号后可开启云端同步；检测到本机游客数据时会由您明确选择迁入策略（默认保留本机副本）。"}
          </p>
        </div>

        <div className="web-tabs" role="group" aria-label="账号操作切换">
          <button type="button" aria-pressed={tab === "signin"} onClick={() => { setTab("signin"); setError(""); setFeedback("") }}>登录</button>
          <button type="button" aria-pressed={tab === "signup"} onClick={() => { setTab("signup"); setError(""); setFeedback("") }}>邀请注册</button>
          <button type="button" aria-pressed={tab === "reset"} onClick={() => { setTab("reset"); setError(""); setFeedback("") }}>重置密码</button>
        </div>

        {tab === "signin" && (
          <form className="web-form" onSubmit={handleSignIn}>
            <label className="web-field">
              <span>邮箱</span>
              <input
                type="email"
                autoComplete="email"
                required
                disabled={busy}
                value={loginEmail}
                onChange={(event) => setLoginEmail(event.target.value)}
                placeholder="name@example.com"
              />
            </label>
            <label className="web-field">
              <span>密码</span>
              <input
                type="password"
                autoComplete="current-password"
                required
                minLength={8}
                disabled={busy}
                value={loginPassword}
                onChange={(event) => setLoginPassword(event.target.value)}
                placeholder="请输入登录密码"
              />
            </label>
            {needsVerifyEmail && (
              <div className="web-inline-actions">
                <button type="button" className="rally-link-button" disabled={busy} onClick={handleResendVerification}>
                  重新发送验证邮件到 {needsVerifyEmail}
                </button>
              </div>
            )}
            <div className="web-actions">
              <button type="button" className="rally-button" disabled={busy} onClick={onClose}>继续游客使用</button>
              <button type="submit" className="rally-button primary" disabled={busy || !loginEmail.trim() || !loginPassword}>
                {busy ? "正在登录…" : "登录云端"}
              </button>
            </div>
          </form>
        )}

        {tab === "signup" && (
          <form className="web-form" onSubmit={handleSignUp}>
            <label className="web-field">
              <span>显示昵称 <small>可重复，不影响账号唯一性</small></span>
              <input
                type="text"
                autoComplete="nickname"
                required
                maxLength={40}
                disabled={busy}
                value={signUpName}
                onChange={(event) => setSignUpName(event.target.value)}
                placeholder="例如：横拍小球友"
              />
            </label>
            <label className="web-field">
              <span>邮箱</span>
              <input
                type="email"
                autoComplete="email"
                required
                disabled={busy}
                value={signUpEmail}
                onChange={(event) => setSignUpEmail(event.target.value)}
                placeholder="用于验证与找回密码"
              />
            </label>
            <label className="web-field">
              <span>密码 <small>至少 8 位</small></span>
              <input
                type="password"
                autoComplete="new-password"
                required
                minLength={8}
                disabled={busy}
                value={signUpPassword}
                onChange={(event) => setSignUpPassword(event.target.value)}
                placeholder="设置登录密码"
              />
            </label>
            <label className="web-field">
              <span>邀请码 <small>内测期间必填</small></span>
              <input
                type="text"
                autoComplete="off"
                disabled={busy}
                value={inviteCode}
                onChange={(event) => setInviteCode(event.target.value)}
                placeholder="输入收到的邀请码"
              />
            </label>
            <div className="web-actions">
              <button type="button" className="rally-button" disabled={busy} onClick={onClose}>取消</button>
              <button type="submit" className="rally-button primary" disabled={busy || !signUpName.trim() || !signUpEmail.trim() || signUpPassword.length < 8}>
                {busy ? "正在提交…" : "提交注册"}
              </button>
            </div>
          </form>
        )}

        {tab === "reset" && (
          <div className="web-modal-body">
            <form className="web-form" onSubmit={handleRequestReset}>
              <label className="web-field">
                <span>1. 发送重置说明到邮箱</span>
                <input
                  type="email"
                  autoComplete="email"
                  required
                  disabled={busy}
                  value={resetEmail}
                  onChange={(event) => setResetEmail(event.target.value)}
                  placeholder="输入注册邮箱"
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
                  autoComplete="off"
                  required
                  disabled={busy}
                  value={resetToken}
                  onChange={(event) => setResetToken(event.target.value)}
                  placeholder="粘贴重置令牌"
                />
              </label>
              <label className="web-field">
                <span>新密码 <small>至少 8 位</small></span>
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={8}
                  disabled={busy}
                  value={resetNewPassword}
                  onChange={(event) => setResetNewPassword(event.target.value)}
                  placeholder="设置新密码"
                />
              </label>
              <div className="web-actions">
                <button type="submit" className="rally-button primary" disabled={busy || !resetToken.trim() || resetNewPassword.length < 8}>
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
  const [resetTokenFromUrl] = useState(() => {
    try {
      const url = new URL(window.location.href)
      const token = url.searchParams.get("resetToken") || ""
      if (token) {
        url.searchParams.delete("resetToken")
        window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`)
      }
      return token
    } catch {
      return ""
    }
  })
  const [accountModalOpen, setAccountModalOpen] = useState(() => Boolean(resetTokenFromUrl))
  const [migrationPrompt, setMigrationPrompt] = useState(null)
  const [banner, setBanner] = useState("")

  const activeUserIdRef = useRef(null)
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

  const reconcileSession = useCallback(
    async ({ promptIfEligible = false, showSwitchNotice = false } = {}) => {
      const seq = ++sessionRequestSeq.current
      const previousUserId = activeUserIdRef.current
      const next = await authClient.getSession()
      if (seq !== sessionRequestSeq.current) return next

      const nextUserId = next.status === "authenticated" ? next.user.id : null
      activeUserIdRef.current = nextUserId
      setAuthState(next)

      if (previousUserId !== null && previousUserId !== nextUserId) {
        setMigrationPrompt(null)
        if (showSwitchNotice) {
          setBanner(nextUserId ? "检测到账号已切换，已重新加载对应账号数据并隔离本地草稿。" : "登录会话已结束，已切回本机游客模式。")
        }
      }

      const snapshot = await refreshGuestSnapshot()
      if (seq !== sessionRequestSeq.current) return next

      if (
        promptIfEligible &&
        next.status === "authenticated" &&
        snapshot?.hasGuestData &&
        shouldPromptGuestMigration(next.user.id, snapshot)
      ) {
        setMigrationPrompt({ user: next.user, snapshot })
      }
      return next
    },
    [authClient, refreshGuestSnapshot],
  )

  useEffect(() => {
    let active = true
    queueMicrotask(() => {
      if (active) void reconcileSession({ promptIfEligible: true })
    })
    return () => {
      active = false
    }
  }, [reconcileSession])

  useEffect(() => {
    const unsubscribeGuest = guestStore.subscribeRoutines(() => {
      void refreshGuestSnapshot()
    })
    const unsubscribeAuth = subscribeAuthScopeChanges(() => {
      void reconcileSession({ promptIfEligible: false, showSwitchNotice: true })
    })
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void reconcileSession({ promptIfEligible: false, showSwitchNotice: true })
      }
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      unsubscribeGuest()
      unsubscribeAuth()
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [guestStore, reconcileSession, refreshGuestSnapshot])

  useEffect(() => {
    if (!banner) return
    const timer = setTimeout(() => setBanner(""), 6500)
    return () => clearTimeout(timer)
  }, [banner])

  const handleAuthMismatch = useCallback(() => {
    setMigrationPrompt(null)
    void reconcileSession({ promptIfEligible: false, showSwitchNotice: true })
  }, [reconcileSession])

  const user = authState.status === "authenticated" ? authState.user : null
  const activeAccountId = user?.id ?? null

  const cloudStorage = useMemo(() => {
    if (!activeAccountId) return null
    return createCloudStorage({ accountId: activeAccountId })
  }, [activeAccountId])

  useEffect(() => {
    if (!cloudStorage) return
    cloudStorage.setAuthMismatchHandler(handleAuthMismatch)
    return () => cloudStorage.setAuthMismatchHandler(null)
  }, [cloudStorage, handleAuthMismatch])

  const activeDraftStore = useMemo(() => createWebDraftStorage(activeAccountId), [activeAccountId])
  const activeRoutines = cloudStorage ?? guestStore
  const activePreferencesAdapter = cloudStorage ? cloudStorage.preferencesAdapter : guestStore.preferencesAdapter
  const activeStorageCopy = useMemo(() => buildStorageCopy(user, authState.status), [user, authState.status])

  async function handleSignedIn(nextSession) {
    const nextUserId = nextSession.user.id
    activeUserIdRef.current = nextUserId
    setAuthState(nextSession)
    publishAuthScopeChange(nextUserId)
    setAccountModalOpen(false)

    const snapshot = await refreshGuestSnapshot()
    if (snapshot?.hasGuestData && shouldPromptGuestMigration(nextUserId, snapshot)) {
      setMigrationPrompt({ user: nextSession.user, snapshot })
    } else if (snapshot?.hasGuestData) {
      setBanner(`已登录 ${nextSession.user.name || nextSession.user.email}。本机仍有游客副本，可在账号弹窗中随时迁入。`)
    } else {
      setBanner(`已登录 ${nextSession.user.name || nextSession.user.email}，云端同步已开启。`)
    }
  }

  async function handleSignedOut() {
    activeUserIdRef.current = null
    setMigrationPrompt(null)
    setAccountModalOpen(false)
    setAuthState({ status: "guest", user: null, session: null })
    publishAuthScopeChange(null)
    await refreshGuestSnapshot()
    setBanner("已退出登录，当前为本机游客模式。")
  }

  async function openManualMigration() {
    if (!user) return
    const snapshot = await refreshGuestSnapshot()
    setAccountModalOpen(false)
    if (!snapshot?.hasGuestData) {
      setBanner("本机当前没有可迁入的游客数据。")
      return
    }
    setMigrationPrompt({ user, snapshot })
  }

  async function handleMigrationCompleted(result) {
    setMigrationPrompt(null)
    await refreshGuestSnapshot()
    if (result.skipped) {
      setBanner("已跳过迁入，本机游客数据完整保留。")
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
      const reason = result.prefsSkipReason === "conflict_409"
        ? "其他设备同时更新了云端接法偏好，未覆盖云端，本机游客偏好已保留未清除"
        : "当前账号已有云端接法偏好，未覆盖云端，本机游客偏好已保留未清除"
      parts.push(reason)
    }

    const summaryPrefix = parts.length ? `${parts.join("；")}。` : "游客数据已核对完成。"
    if (result.mode === MIGRATION_MODES.CLEAR) {
      const preservedTotal = result.preservedCount + result.newlyAddedCount
      const detail = preservedTotal > 0
        ? `已清理 ${result.deletedCount} 条未变游客套路，安全保留了期间改动/新增的 ${preservedTotal} 条本机记录。`
        : result.deletedCount > 0 || result.prefsCleared
          ? `已确认云端写入并清理 ${result.deletedCount} 条本机游客套路${result.prefsCleared ? "及游客偏好" : ""}。`
          : ""
      setBanner(`${summaryPrefix}${detail}`)
      return
    }
    setBanner(`${summaryPrefix}已保留本机游客副本。`)
  }

  function handleMigrationSnapshotChanged(latestSnapshot) {
    setGuestSnapshot(latestSnapshot)
    if (!latestSnapshot?.hasGuestData) {
      setMigrationPrompt(null)
      setBanner("本机游客数据已为空，无需迁入。")
      return
    }
    setMigrationPrompt((prev) => (prev ? { ...prev, snapshot: latestSnapshot } : null))
  }

  if (authState.status === "loading") {
    return <div className="web-boot" role="status">正在连接账号与本机套路库…</div>
  }

  const hasPendingGuestDot = Boolean(user && guestSnapshot?.hasGuestData)
  const accountButton = (
    <button
      type="button"
      className="web-account-button"
      data-signed-in={Boolean(user)}
      aria-label={user ? `账号：${user.name || user.email}，点击管理云端同步` : "当前游客模式，点击登录或注册"}
      onClick={() => {
        void refreshGuestSnapshot()
        setAccountModalOpen(true)
      }}
    >
      {user ? <UserCheck size={16} aria-hidden="true"/> : <User size={16} aria-hidden="true"/>}
      <span className="web-account-label">{user ? (user.name || "已登录") : "登录"}</span>
      {hasPendingGuestDot && <span className="web-account-dot" aria-hidden="true"/>}
      {user && !hasPendingGuestDot && <span className="web-account-dot" data-kind="synced" aria-hidden="true"/>}
    </button>
  )

  return (
    <div className="web-shell">
      <RallyWorkbench
        key={activeAccountId ? `user:${activeAccountId}` : "guest"}
        routines={activeRoutines}
        draftStore={activeDraftStore}
        preferencesAdapter={activePreferencesAdapter}
        storageCopy={activeStorageCopy}
        topBarRight={accountButton}
      />

      {accountModalOpen && (
        <AccountModal
          authState={authState}
          guestSnapshot={guestSnapshot}
          authClient={authClient}
          initialResetToken={resetTokenFromUrl}
          onClose={() => setAccountModalOpen(false)}
          onSignedIn={handleSignedIn}
          onSignedOut={handleSignedOut}
          onOpenMigration={openManualMigration}
        />
      )}

      {migrationPrompt && user && cloudStorage && migrationPrompt.user.id === user.id && (
        <MigrationModal
          user={user}
          snapshot={migrationPrompt.snapshot}
          coordinator={migrationCoordinator}
          guestStore={guestStore}
          cloudStorage={cloudStorage}
          authClient={authClient}
          onClose={() => setMigrationPrompt(null)}
          onCompleted={handleMigrationCompleted}
          onSnapshotChanged={handleMigrationSnapshotChanged}
          onAuthMismatch={handleAuthMismatch}
        />
      )}

      {banner && (
        <div className="web-banner" role="status">
          <span>{banner}</span>
          <button type="button" onClick={() => setBanner("")}>知道了</button>
        </div>
      )}
    </div>
  )
}
