import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  Copy,
  Database,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  LogOut,
  Mail,
  RefreshCw,
  Settings,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Ticket,
  Users,
} from "lucide-react"
import { createAdminClient } from "./admin-client.mjs"
import { buildWechatInviteMessage, copyTextToClipboard } from "./admin-invite-share.mjs"
import {
  computePagination,
  isResponseFresh,
  resolveRevalidationDecision,
  resolveVisibilityHideAction,
} from "./admin-session-guard.mjs"
import { buildLocalTotpQrSvgData } from "./admin-totp-qr.mjs"
import { createAuthClient } from "./auth-client.mjs"
import { publishAuthScopeChange, subscribeAuthScopeChanges } from "./scoped-drafts.mjs"
import "./admin-page.css"

const USER_PAGE_SIZE = 20
const INVITE_PAGE_SIZE = 20

function formatTime(msOrIso) {
  if (!msOrIso) return "—"
  try {
    return new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" }).format(
      new Date(msOrIso),
    )
  } catch {
    return "—"
  }
}

function formatDurationSeconds(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—"
  if (seconds < 60) return `${Math.floor(seconds)} 秒`
  const mins = Math.floor(seconds / 60)
  if (mins < 60) return `${mins} 分钟`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时 ${mins % 60} 分`
  const days = Math.floor(hours / 24)
  return `${days} 天 ${hours % 24} 小时`
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatPercent(ratio) {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "暂无样本"
  return `${(ratio * 100).toFixed(2)}%`
}

function formatMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "暂无样本"
  return `${ms.toFixed(1)} ms`
}

function inviteStatusLabel(status) {
  switch (status) {
    case "active":
      return { text: "可用", tone: undefined }
    case "disabled":
      return { text: "已停用", tone: "danger" }
    case "expired":
      return { text: "已过期", tone: "warm" }
    case "exhausted":
      return { text: "已用尽", tone: "muted" }
    default:
      return { text: status || "未知", tone: "muted" }
  }
}

function accountStatusBadge(user) {
  if (user.disabled || user.accountStatus === "disabled") return { text: "已停用", tone: "danger" }
  if (user.deletionStatus === "pending" || user.accountStatus === "pending_deletion") {
    return { text: "注销中", tone: "warm" }
  }
  return { text: "正常", tone: undefined }
}

function emailStatusBadge(user) {
  const emailStatus =
    user.emailStatus ??
    (user.emailVerified ? "verified" : user.pendingEmailMasked || user.emailMasked ? "pending" : "unbound")
  if (emailStatus === "verified") return { text: "邮箱已验证", tone: undefined }
  if (emailStatus === "pending") return { text: "邮箱待验证", tone: "warm" }
  return { text: "未绑定邮箱", tone: "muted" }
}

function formatMailFailureHint(code) {
  switch (code) {
    case "MAIL_QUOTA_EXCEEDED":
      return "发信已达保护上限"
    case "MAIL_RATE_LIMITED":
      return "发信频率受限"
    case "MAIL_TIMEOUT":
      return "发信超时"
    case "MAIL_PROVIDER_AUTH_FAILED":
      return "发信配置异常"
    default:
      return "邮件通道暂不可用"
  }
}

function mailQuotaStatusBadge(mailQuota) {
  if (!mailQuota || !mailQuota.available) {
    if (mailQuota?.reason === "mock_provider") {
      return { text: "模拟邮件模式（未计真实额度）", tone: "muted" }
    }
    return { text: "额度状态不可用", tone: "danger" }
  }
  const dayExhausted = mailQuota.dayLimit > 0 && mailQuota.dayUsed >= mailQuota.dayLimit
  const monthExhausted = mailQuota.monthLimit > 0 && mailQuota.monthUsed >= mailQuota.monthLimit
  if (dayExhausted || monthExhausted) {
    return { text: dayExhausted ? "已达日保护上限" : "已达月保护上限", tone: "danger" }
  }
  const dayHigh = mailQuota.dayLimit > 0 && mailQuota.dayUsed / mailQuota.dayLimit >= 0.8
  const monthHigh = mailQuota.monthLimit > 0 && mailQuota.monthUsed / mailQuota.monthLimit >= 0.8
  if (dayHigh || monthHigh) {
    return { text: "接近保护上限", tone: "warm" }
  }
  return { text: "额度正常", tone: undefined }
}

function backupStatusBadge(backup) {
  if (!backup || backup.status === "unknown") return { text: "未知（未配置/无记录）", tone: "warm" }
  if (backup.status === "ok") return { text: "已检测到热备", tone: undefined }
  if (backup.status === "failed") return { text: "备份失败", tone: "danger" }
  return { text: "读取异常", tone: "danger" }
}

const REGISTRATION_MODE_OPTIONS = [
  {
    value: "invite-only",
    title: "仅邀请注册（invite-only）",
    desc: "新用户必须凭有效、未过期、未停用且未用尽的邀请码注册。",
  },
  {
    value: "open",
    title: "开放注册（open）",
    desc: "允许公众无需邀请码直接以用户名注册（注册即启用云端同步；选填邮箱验证后生效）。",
  },
  {
    value: "closed",
    title: "关闭注册（closed）",
    desc: "立即暂停一切新用户注册（含有效邀请码）；已有正常账号不受影响。",
  },
]

export default function AdminPage({ authClient: customAuthClient = null, adminClient: customAdminClient = null } = {}) {
  const authClient = useMemo(() => customAuthClient ?? createAuthClient(), [customAuthClient])
  const adminClient = useMemo(() => customAdminClient ?? createAdminClient(), [customAdminClient])

  const [gate, setGate] = useState({ status: "loading" })
  const [parentUser, setParentUser] = useState(null)
  const [activeTab, setActiveTab] = useState("overview")

  // Login gate state
  const [loginEmail, setLoginEmail] = useState("")
  const [loginPassword, setLoginPassword] = useState("")
  const [loginPasswordVisible, setLoginPasswordVisible] = useState(false)
  const [gateBusy, setGateBusy] = useState(false)
  const [gateError, setGateError] = useState("")

  // TOTP setup & verify state (strictly memory-only, cleared immediately after use/logout)
  const [setupPassword, setSetupPassword] = useState("")
  const [setupSecret, setSetupSecret] = useState(null)
  const [setupCopyStatus, setSetupCopyStatus] = useState(null)
  const [totpCode, setTotpCode] = useState("")
  const [recoveryCode, setRecoveryCode] = useState("")
  const [useRecoveryMode, setUseRecoveryMode] = useState(false)

  // Dashboard state (strictly memory-only, never persisted to localStorage/IndexedDB)
  const [overview, setOverview] = useState(null)
  const [usersData, setUsersData] = useState(null)
  const [invitesData, setInvitesData] = useState(null)
  const [userQuery, setUserQuery] = useState("")
  const [userStatusFilter, setUserStatusFilter] = useState("all")
  const [userEmailStatusFilter, setUserEmailStatusFilter] = useState("all")
  const [userOffset, setUserOffset] = useState(0)
  const [inviteStatusFilter, setInviteStatusFilter] = useState("all")
  const [inviteOffset, setInviteOffset] = useState(0)
  const [selectedRegMode, setSelectedRegMode] = useState("invite-only")

  // Invite creation state
  const [inviteLabel, setInviteLabel] = useState("")
  const [inviteCustomCode, setInviteCustomCode] = useState("")
  const [inviteMaxUses, setInviteMaxUses] = useState("5")
  const [inviteHours, setInviteHours] = useState("168")
  const [createdInvite, setCreatedInvite] = useState(null)
  const [inviteCopyStatus, setInviteCopyStatus] = useState(null)
  const [showManualShareFallback, setShowManualShareFallback] = useState(false)

  // User disable confirmation state
  const [pendingDisableUserId, setPendingDisableUserId] = useState("")
  const [disableReason, setDisableReason] = useState("")

  // Feedback / busy
  const [panelBusy, setPanelBusy] = useState("")
  const [panelError, setPanelError] = useState("")
  const [panelNotice, setPanelNotice] = useState("")

  const checkSeqRef = useRef(0)
  const dataReqSeqRef = useRef(0)
  const gateStatusRef = useRef("loading")
  const parentUserIdRef = useRef("")
  const isLockedRef = useRef(false)
  const activeControllerRef = useRef(null)

  const abortAndBumpDataRequests = useCallback(() => {
    if (activeControllerRef.current) {
      try {
        activeControllerRef.current.abort()
      } catch { /* ignore */ }
      activeControllerRef.current = null
    }
    dataReqSeqRef.current += 1
  }, [])

  const clearDashboardMemoryState = useCallback(() => {
    abortAndBumpDataRequests()
    setCreatedInvite(null)
    setInviteCopyStatus(null)
    setShowManualShareFallback(false)
    setInviteCustomCode("")
    setOverview(null)
    setUsersData(null)
    setInvitesData(null)
    setPendingDisableUserId("")
    setDisableReason("")
    setPanelBusy("")
    setPanelError("")
    setPanelNotice("")
  }, [abortAndBumpDataRequests])

  const clearTotpSetupState = useCallback(() => {
    setSetupSecret(null)
    setSetupPassword("")
    setSetupCopyStatus(null)
    setTotpCode("")
    setGateError("")
  }, [])

  const clearSensitiveMemoryState = useCallback(() => {
    clearDashboardMemoryState()
    setSetupSecret(null)
    setSetupPassword("")
    setSetupCopyStatus(null)
    setTotpCode("")
    setRecoveryCode("")
    setUseRecoveryMode(false)
  }, [clearDashboardMemoryState])

  const totpQr = useMemo(
    () => (setupSecret?.otpauthUri ? buildLocalTotpQrSvgData(setupSecret.otpauthUri) : null),
    [setupSecret],
  )

  const wechatInviteMessage = useMemo(
    () => (createdInvite?.code ? buildWechatInviteMessage({ code: createdInvite.code }) : ""),
    [createdInvite],
  )

  useEffect(() => () => {
    clearSensitiveMemoryState()
  }, [clearSensitiveMemoryState])

  // Enforce private page title & noindex robots meta tag; never register SW on /admin.
  useEffect(() => {
    const prevTitle = document.title
    document.title = "私有管理台 · 柠的套路"
    let robotsMeta = document.querySelector('meta[name="robots"]')
    const createdMeta = !robotsMeta
    const prevContent = robotsMeta?.getAttribute("content") ?? ""
    if (!robotsMeta) {
      robotsMeta = document.createElement("meta")
      robotsMeta.setAttribute("name", "robots")
      document.head.appendChild(robotsMeta)
    }
    robotsMeta.setAttribute("content", "noindex, nofollow, noarchive")
    return () => {
      document.title = prevTitle
      if (createdMeta) robotsMeta?.remove()
      else if (robotsMeta) robotsMeta.setAttribute("content", prevContent)
    }
  }, [])

  const checkGate = useCallback(
    () => {
      const seq = ++checkSeqRef.current
      const prevGateStatus = gateStatusRef.current
      const prevUserId = parentUserIdRef.current

      return authClient.getSession().then(async session => {
        if (seq !== checkSeqRef.current) return

        if (session.status === "unavailable") {
          isLockedRef.current = true
          clearSensitiveMemoryState()
          parentUserIdRef.current = ""
          setParentUser(null)
          gateStatusRef.current = "unavailable"
          setGate({ status: "unavailable", error: "当前无法连接本地后端服务，请稍后重试。" })
          return
        }
        if (session.status === "disabled") {
          isLockedRef.current = true
          clearSensitiveMemoryState()
          parentUserIdRef.current = ""
          setParentUser(null)
          gateStatusRef.current = "disabled"
          setGate({ status: "disabled", error: "服务端认证未配置，默认拒绝访问管理页面。" })
          return
        }
        if (session.status !== "authenticated" || !session.user) {
          isLockedRef.current = true
          clearSensitiveMemoryState()
          parentUserIdRef.current = ""
          setParentUser(null)
          gateStatusRef.current = "unauthenticated"
          setGate({ status: "unauthenticated" })
          return
        }

        const adminCheck = await adminClient.getAdminSession({ expectedAccountId: session.user.id })
        if (seq !== checkSeqRef.current) return

        const decision = resolveRevalidationDecision({
          prevGateStatus,
          prevUserId,
          nextSession: session,
          nextAdminCheck: adminCheck,
        })

        if (decision.wipeSetupSecret) {
          setSetupSecret(null)
          setSetupPassword("")
          setSetupCopyStatus(null)
          setTotpCode("")
          setRecoveryCode("")
          setUseRecoveryMode(false)
        }
        if (decision.wipeDashboard || (prevUserId && prevUserId !== session.user.id)) {
          clearDashboardMemoryState()
        }

        parentUserIdRef.current = session.user.id
        setParentUser(session.user)
        isLockedRef.current = adminCheck.status !== "authenticated"
        gateStatusRef.current = adminCheck.status
        setGate(adminCheck)
      })
    },
    [authClient, adminClient, clearSensitiveMemoryState, clearDashboardMemoryState],
  )

  const evaluateGate = useCallback(({ reason } = {}) => {
    if (reason !== "focus") setGateError("")
    return checkGate()
  }, [checkGate])

  const lockAndWipeForLeave = useCallback(
    (eventType) => {
      const action = resolveVisibilityHideAction({
        gateStatus: gateStatusRef.current,
        eventType,
      })
      if (action.action === "lock_and_wipe") {
        isLockedRef.current = true
        checkSeqRef.current += 1
        clearSensitiveMemoryState()
        gateStatusRef.current = action.nextGateStatus
        setGate({ status: action.nextGateStatus })
        return
      }
      if (action.action === "preserve_for_totp_switch") {
        clearDashboardMemoryState()
      }
    },
    [clearSensitiveMemoryState, clearDashboardMemoryState],
  )

  useEffect(() => {
    void checkGate()
    const unsubscribe = subscribeAuthScopeChanges(() => {
      isLockedRef.current = true
      checkSeqRef.current += 1
      clearSensitiveMemoryState()
      gateStatusRef.current = "revalidating"
      setGate({ status: "revalidating" })
      void evaluateGate({ reason: "auth-scope" })
    })
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        lockAndWipeForLeave("visibilitychange")
      } else if (document.visibilityState === "visible") {
        void evaluateGate({ reason: "return" })
      }
    }
    const onPageHide = () => {
      lockAndWipeForLeave("pagehide")
    }
    const onPageShow = () => {
      void evaluateGate({ reason: "return" })
    }
    const onFocus = () => {
      if (
        gateStatusRef.current === "revalidating" ||
        gateStatusRef.current === "authenticated" ||
        gateStatusRef.current === "mfa_setup_required" ||
        gateStatusRef.current === "mfa_verify_required"
      ) {
        void evaluateGate({ reason: "focus" })
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange)
    window.addEventListener("pagehide", onPageHide)
    window.addEventListener("pageshow", onPageShow)
    window.addEventListener("focus", onFocus)
    return () => {
      checkSeqRef.current += 1
      unsubscribe()
      document.removeEventListener("visibilitychange", onVisibilityChange)
      window.removeEventListener("pagehide", onPageHide)
      window.removeEventListener("pageshow", onPageShow)
      window.removeEventListener("focus", onFocus)
      abortAndBumpDataRequests()
    }
  }, [checkGate, evaluateGate, clearSensitiveMemoryState, lockAndWipeForLeave, abortAndBumpDataRequests])

  const handleApiError = useCallback(
    (problem, fallback) => {
      if (problem?.name === "AbortError" || problem?.code === "REQUEST_ABORTED") {
        return
      }
      if (
        problem?.status === 401 ||
        problem?.status === 403 ||
        problem?.code === "ADMIN_MFA_REQUIRED" ||
        problem?.code === "ADMIN_FORBIDDEN" ||
        problem?.code === "ACCOUNT_MISMATCH"
      ) {
        isLockedRef.current = true
        clearSensitiveMemoryState()
        gateStatusRef.current = "revalidating"
        setGate({ status: "revalidating" })
        void evaluateGate({ reason: "auth-error" })
        setGateError(problem instanceof Error ? problem.message : "管理员会话已失效，请重新完成 TOTP 验证。")
        return
      }
      setPanelError(problem instanceof Error ? problem.message : fallback)
    },
    [clearSensitiveMemoryState, evaluateGate],
  )

  const refreshAll = useCallback(
    async ({
      q = userQuery,
      uStatus = userStatusFilter,
      uEmailStatus = userEmailStatusFilter,
      uOffset = userOffset,
      iStatus = inviteStatusFilter,
      iOffset = inviteOffset,
    } = {}) => {
      const expectedAccountId = parentUserIdRef.current
      if (gateStatusRef.current !== "authenticated" || !expectedAccountId || isLockedRef.current) return
      abortAndBumpDataRequests()
      const reqSeq = dataReqSeqRef.current
      const controller = typeof AbortController === "function" ? new AbortController() : null
      activeControllerRef.current = controller
      const signal = controller?.signal

      setPanelBusy("refresh")
      setPanelError("")
      try {
        const [ov, us, inv] = await Promise.all([
          adminClient.getOverview({ expectedAccountId, signal }),
          adminClient.listUsers({
            q,
            status: uStatus,
            emailStatus: uEmailStatus,
            limit: USER_PAGE_SIZE,
            offset: uOffset,
            expectedAccountId,
            signal,
          }),
          adminClient.listInvites({
            status: iStatus,
            limit: INVITE_PAGE_SIZE,
            offset: iOffset,
            expectedAccountId,
            signal,
          }),
        ])
        if (
          !isResponseFresh({
            requestSeq: reqSeq,
            currentSeq: dataReqSeqRef.current,
            requestAccountId: expectedAccountId,
            activeAccountId: parentUserIdRef.current,
            gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
          })
        ) {
          return
        }
        setOverview(ov)
        setUsersData(us)
        setInvitesData(inv)
        if (us && typeof us.offset === "number") setUserOffset(us.offset)
        if (inv && typeof inv.offset === "number") setInviteOffset(inv.offset)
        if (ov?.registration?.mode) {
          setSelectedRegMode(ov.registration.mode)
        }
      } catch (problem) {
        if (
          isResponseFresh({
            requestSeq: reqSeq,
            currentSeq: dataReqSeqRef.current,
            requestAccountId: expectedAccountId,
            activeAccountId: parentUserIdRef.current,
            gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
          })
        ) {
          handleApiError(problem, "加载管理数据失败。")
        }
      } finally {
        if (activeControllerRef.current === controller) {
          activeControllerRef.current = null
        }
        if (reqSeq === dataReqSeqRef.current) {
          setPanelBusy("")
        }
      }
    },
    [
      adminClient,
      userQuery,
      userStatusFilter,
      userEmailStatusFilter,
      userOffset,
      inviteStatusFilter,
      inviteOffset,
      abortAndBumpDataRequests,
      handleApiError,
    ],
  )

  // Entering a session loads the current filters. Typing in search must not submit it.
  const loadDashboard = useEffectEvent(() => { void refreshAll() })
  useEffect(() => {
    if (gate.status === "authenticated" && parentUser?.id) loadDashboard()
  }, [gate.status, parentUser?.id])

  const expireSession = useEffectEvent(() => {
    isLockedRef.current = true
    clearSensitiveMemoryState()
    gateStatusRef.current = "revalidating"
    setGate({ status: "revalidating" })
    void evaluateGate({ reason: "expired" })
  })

  useEffect(() => {
    if (gate.status !== "authenticated" || !Number.isFinite(gate.expiresAt)) return
    const remaining = gate.expiresAt - Date.now()
    if (remaining <= 0) {
      // A session can expire between the response and commit. Wipe immediately,
      // before an expired dashboard can remain interactive for another tick.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      expireSession()
      return
    }
    const timer = setTimeout(() => expireSession(), Math.min(remaining + 250, 60 * 60 * 1000))
    return () => clearTimeout(timer)
  }, [gate.status, gate.expiresAt])

  async function handleParentSignIn(event) {
    event.preventDefault()
    if (gateBusy) return
    setGateBusy(true)
    setGateError("")
    try {
      const signedIn = await authClient.signIn({ email: loginEmail, password: loginPassword })
      setLoginPassword("")
      publishAuthScopeChange(signedIn.user.id, { reason: "sign-in" })
      await evaluateGate({ reason: "sign-in" })
    } catch (problem) {
      setGateError(problem instanceof Error ? problem.message : "登录失败，请检查用户名或邮箱与密码。")
    } finally {
      setGateBusy(false)
    }
  }

  async function handleParentSignOut() {
    if (gateBusy) return
    setGateBusy(true)
    setGateError("")
    try {
      const prevId = parentUser?.id ?? null
      await authClient.signOut({ expectedAccountId: prevId ?? "" })
      isLockedRef.current = true
      checkSeqRef.current += 1
      clearSensitiveMemoryState()
      parentUserIdRef.current = ""
      setParentUser(null)
      publishAuthScopeChange(null, { reason: "sign-out", previousAccountId: prevId })
      gateStatusRef.current = "unauthenticated"
      setGate({ status: "unauthenticated" })
    } catch (problem) {
      setGateError(problem instanceof Error ? problem.message : "退出登录失败。")
    } finally {
      setGateBusy(false)
    }
  }

  async function handleSetupMfa(event) {
    event.preventDefault()
    const expectedAccountId = parentUserIdRef.current
    if (gateBusy || !expectedAccountId) return
    const seq = checkSeqRef.current
    setGateBusy(true)
    setGateError("")
    try {
      const result = await adminClient.setupMfa({
        currentPassword: setupPassword,
        expectedAccountId,
      })
      if (seq !== checkSeqRef.current || parentUserIdRef.current !== expectedAccountId) return
      setSetupPassword("")
      setSetupCopyStatus(null)
      setSetupSecret(result)
    } catch (problem) {
      if (seq === checkSeqRef.current) {
        setGateError(problem instanceof Error ? problem.message : "初始化 TOTP 失败。")
      }
    } finally {
      setGateBusy(false)
    }
  }

  async function handleConfirmMfa(event) {
    event.preventDefault()
    const expectedAccountId = parentUserIdRef.current
    if (gateBusy || !expectedAccountId) return
    const seq = checkSeqRef.current
    setGateBusy(true)
    setGateError("")
    try {
      await adminClient.confirmMfa({ totpCode, expectedAccountId })
      if (seq !== checkSeqRef.current || parentUserIdRef.current !== expectedAccountId) return
      setSetupSecret(null)
      setSetupCopyStatus(null)
      setTotpCode("")
      await evaluateGate({ reason: "mfa-confirm" })
    } catch (problem) {
      if (seq === checkSeqRef.current) {
        setGateError(problem instanceof Error ? problem.message : "TOTP 确认失败。")
      }
    } finally {
      setGateBusy(false)
    }
  }

  async function handleVerifyAdmin(event) {
    event.preventDefault()
    const expectedAccountId = parentUserIdRef.current
    if (gateBusy || !expectedAccountId) return
    const seq = checkSeqRef.current
    setGateBusy(true)
    setGateError("")
    try {
      await adminClient.verifyAdminSession({
        totpCode: useRecoveryMode ? "" : totpCode,
        recoveryCode: useRecoveryMode ? recoveryCode : "",
        expectedAccountId,
      })
      if (seq !== checkSeqRef.current || parentUserIdRef.current !== expectedAccountId) return
      setTotpCode("")
      setRecoveryCode("")
      await evaluateGate({ reason: "mfa-verify" })
    } catch (problem) {
      if (seq === checkSeqRef.current) {
        setGateError(problem instanceof Error ? problem.message : "二次验证失败。")
      }
    } finally {
      setGateBusy(false)
    }
  }

  async function handleAdminLogout() {
    const expectedAccountId = parentUserIdRef.current
    if (panelBusy || !expectedAccountId) return
    setPanelBusy("admin-logout")
    try {
      await adminClient.logoutAdminSession({ expectedAccountId })
    } catch { /* proceed to clear local state regardless */ }
    isLockedRef.current = true
    clearSensitiveMemoryState()
    gateStatusRef.current = "revalidating"
    setGate({ status: "revalidating" })
    await evaluateGate({ reason: "admin-logout" })
  }

  async function fetchUsersPage({
    q = userQuery,
    status = userStatusFilter,
    emailStatus = userEmailStatusFilter,
    offset = 0,
  } = {}) {
    const expectedAccountId = parentUserIdRef.current
    if (!expectedAccountId || isLockedRef.current || gateStatusRef.current !== "authenticated") return
    abortAndBumpDataRequests()
    const reqSeq = dataReqSeqRef.current
    const controller = typeof AbortController === "function" ? new AbortController() : null
    activeControllerRef.current = controller
    setPanelBusy("users")
    setPanelError("")
    try {
      const next = await adminClient.listUsers({
        q,
        status,
        emailStatus,
        limit: USER_PAGE_SIZE,
        offset,
        expectedAccountId,
        signal: controller?.signal,
      })
      if (
        !isResponseFresh({
          requestSeq: reqSeq,
          currentSeq: dataReqSeqRef.current,
          requestAccountId: expectedAccountId,
          activeAccountId: parentUserIdRef.current,
          gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
        })
      ) {
        return
      }
      setUsersData(next)
      setUserOffset(next.offset ?? offset)
    } catch (problem) {
      if (
        isResponseFresh({
          requestSeq: reqSeq,
          currentSeq: dataReqSeqRef.current,
          requestAccountId: expectedAccountId,
          activeAccountId: parentUserIdRef.current,
          gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
        })
      ) {
        handleApiError(problem, "查询账号列表失败。")
      }
    } finally {
      if (activeControllerRef.current === controller) activeControllerRef.current = null
      if (reqSeq === dataReqSeqRef.current) setPanelBusy("")
    }
  }

  async function handleSearchUsers(event) {
    event?.preventDefault?.()
    setUserOffset(0)
    await fetchUsersPage({ q: userQuery, status: userStatusFilter, emailStatus: userEmailStatusFilter, offset: 0 })
  }

  async function handleDisableUser(targetUserId) {
    const expectedAccountId = parentUserIdRef.current
    if (panelBusy || !expectedAccountId || isLockedRef.current) return
    const reqSeq = ++dataReqSeqRef.current
    setPanelBusy(`disable:${targetUserId}`)
    setPanelError("")
    setPanelNotice("")
    try {
      const res = await adminClient.disableUser(targetUserId, {
        reason: disableReason,
        expectedAccountId,
      })
      if (
        !isResponseFresh({
          requestSeq: reqSeq,
          currentSeq: dataReqSeqRef.current,
          requestAccountId: expectedAccountId,
          activeAccountId: parentUserIdRef.current,
          gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
        })
      ) {
        return
      }
      setPendingDisableUserId("")
      setDisableReason("")
      const mailNote =
        res.notification?.attempted && !res.notification?.sent
          ? `；安全通知邮件暂未送达（${formatMailFailureHint(res.notification.code)}），不影响停用生效`
          : ""
      setPanelNotice(
        `已停用账号并立即撤销 ${res.revokedSessions ?? 0} 个用户会话与 ${res.revokedAdminSessions ?? 0} 个管理会话（已写入独立撤销账本防复活）${mailNote}。`,
      )
      await refreshAll()
    } catch (problem) {
      if (reqSeq === dataReqSeqRef.current) {
        handleApiError(problem, "停用账号失败。")
      }
    } finally {
      if (reqSeq === dataReqSeqRef.current) setPanelBusy("")
    }
  }

  async function handleEnableUser(targetUserId) {
    const expectedAccountId = parentUserIdRef.current
    if (panelBusy || !expectedAccountId || isLockedRef.current) return
    const reqSeq = ++dataReqSeqRef.current
    setPanelBusy(`enable:${targetUserId}`)
    setPanelError("")
    setPanelNotice("")
    try {
      const res = await adminClient.enableUser(targetUserId, { expectedAccountId })
      if (
        !isResponseFresh({
          requestSeq: reqSeq,
          currentSeq: dataReqSeqRef.current,
          requestAccountId: expectedAccountId,
          activeAccountId: parentUserIdRef.current,
          gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
        })
      ) {
        return
      }
      const mailNote =
        res?.notification?.attempted && !res?.notification?.sent
          ? `；安全通知邮件暂未送达（${formatMailFailureHint(res.notification.code)}），不影响启用生效`
          : ""
      setPanelNotice(`已恢复启用该账号（停用前被撤销的旧会话不会复活，用户须重新登录）${mailNote}。`)
      await refreshAll()
    } catch (problem) {
      if (reqSeq === dataReqSeqRef.current) {
        handleApiError(problem, "恢复启用账号失败。")
      }
    } finally {
      if (reqSeq === dataReqSeqRef.current) setPanelBusy("")
    }
  }

  async function handleCreateInvite(event) {
    event.preventDefault()
    const expectedAccountId = parentUserIdRef.current
    if (panelBusy || !expectedAccountId || isLockedRef.current) return
    const reqSeq = ++dataReqSeqRef.current
    setPanelBusy("create-invite")
    setPanelError("")
    setPanelNotice("")
    try {
      const res = await adminClient.createInvite({
        label: inviteLabel,
        code: inviteCustomCode,
        maxUses: Number(inviteMaxUses),
        expiresInHours: Number(inviteHours),
        expectedAccountId,
      })
      if (
        !isResponseFresh({
          requestSeq: reqSeq,
          currentSeq: dataReqSeqRef.current,
          requestAccountId: expectedAccountId,
          activeAccountId: parentUserIdRef.current,
          gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
        })
      ) {
        return
      }
      setCreatedInvite(res.invite)
      setInviteCopyStatus(null)
      setShowManualShareFallback(false)
      setInviteLabel("")
      setInviteCustomCode("")
      setInviteOffset(0)
      setPanelNotice("已生成新邀请码，明文仅展示一次，请立即复制分发。")
      await refreshAll({ iOffset: 0 })
    } catch (problem) {
      if (reqSeq === dataReqSeqRef.current) {
        handleApiError(problem, "创建邀请码失败。")
      }
    } finally {
      if (reqSeq === dataReqSeqRef.current) setPanelBusy("")
    }
  }

  async function handleDisableInvite(inviteId) {
    const expectedAccountId = parentUserIdRef.current
    if (panelBusy || !expectedAccountId || isLockedRef.current) return
    const reqSeq = ++dataReqSeqRef.current
    setPanelBusy(`disable-invite:${inviteId}`)
    setPanelError("")
    setPanelNotice("")
    try {
      await adminClient.disableInvite(inviteId, { expectedAccountId })
      if (
        !isResponseFresh({
          requestSeq: reqSeq,
          currentSeq: dataReqSeqRef.current,
          requestAccountId: expectedAccountId,
          activeAccountId: parentUserIdRef.current,
          gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
        })
      ) {
        return
      }
      setPanelNotice("已立即停用该邀请码，新注册将无法再使用。")
      await refreshAll()
    } catch (problem) {
      if (reqSeq === dataReqSeqRef.current) {
        handleApiError(problem, "停用邀请码失败。")
      }
    } finally {
      if (reqSeq === dataReqSeqRef.current) setPanelBusy("")
    }
  }

  async function fetchInvitesPage({ status = inviteStatusFilter, offset = 0 } = {}) {
    const expectedAccountId = parentUserIdRef.current
    if (!expectedAccountId || isLockedRef.current || gateStatusRef.current !== "authenticated") return
    abortAndBumpDataRequests()
    const reqSeq = dataReqSeqRef.current
    const controller = typeof AbortController === "function" ? new AbortController() : null
    activeControllerRef.current = controller
    setPanelBusy("invites")
    setPanelError("")
    try {
      const next = await adminClient.listInvites({
        status,
        limit: INVITE_PAGE_SIZE,
        offset,
        expectedAccountId,
        signal: controller?.signal,
      })
      if (
        !isResponseFresh({
          requestSeq: reqSeq,
          currentSeq: dataReqSeqRef.current,
          requestAccountId: expectedAccountId,
          activeAccountId: parentUserIdRef.current,
          gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
        })
      ) {
        return
      }
      setInvitesData(next)
      setInviteOffset(next.offset ?? offset)
    } catch (problem) {
      if (
        isResponseFresh({
          requestSeq: reqSeq,
          currentSeq: dataReqSeqRef.current,
          requestAccountId: expectedAccountId,
          activeAccountId: parentUserIdRef.current,
          gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
        })
      ) {
        handleApiError(problem, "加载邀请码列表失败。")
      }
    } finally {
      if (activeControllerRef.current === controller) activeControllerRef.current = null
      if (reqSeq === dataReqSeqRef.current) setPanelBusy("")
    }
  }

  async function handleFilterInvites(nextStatus) {
    setInviteStatusFilter(nextStatus)
    setInviteOffset(0)
    await fetchInvitesPage({ status: nextStatus, offset: 0 })
  }

  async function handleSaveRegistrationMode(event) {
    event.preventDefault()
    const expectedAccountId = parentUserIdRef.current
    if (panelBusy || !expectedAccountId || isLockedRef.current) return
    const reqSeq = ++dataReqSeqRef.current
    setPanelBusy("reg-mode")
    setPanelError("")
    setPanelNotice("")
    try {
      await adminClient.setRegistrationMode(selectedRegMode, { expectedAccountId })
      if (
        !isResponseFresh({
          requestSeq: reqSeq,
          currentSeq: dataReqSeqRef.current,
          requestAccountId: expectedAccountId,
          activeAccountId: parentUserIdRef.current,
          gateLocked: isLockedRef.current || gateStatusRef.current !== "authenticated",
        })
      ) {
        return
      }
      setPanelNotice(`注册开关已切换为「${selectedRegMode}」并实时生效。`)
      await refreshAll()
    } catch (problem) {
      if (reqSeq === dataReqSeqRef.current) {
        handleApiError(problem, "更新注册开关失败。")
      }
    } finally {
      if (reqSeq === dataReqSeqRef.current) setPanelBusy("")
    }
  }

  function dismissCreatedInvite() {
    setCreatedInvite(null)
    setInviteCopyStatus(null)
    setShowManualShareFallback(false)
  }

  async function handleCopyTotpSecret() {
    const manualSecret = totpQr?.parsed?.secret
    if (!manualSecret) return
    const result = await copyTextToClipboard(manualSecret)
    if (result.ok) {
      setSetupCopyStatus({ tone: "ok", text: "已复制手动密钥，请在验证器 App 中粘贴。" })
    } else {
      setSetupCopyStatus({
        tone: "error",
        text: "复制失败：当前浏览器未授予剪贴板权限，请手动选中上方密钥复制。",
      })
    }
  }

  async function handleCopyInviteCode() {
    const code = createdInvite?.code
    if (!code) return
    const result = await copyTextToClipboard(code)
    if (result.ok) {
      const msg = "已复制邀请码。"
      setInviteCopyStatus({ tone: "ok", text: msg })
      setPanelNotice(msg)
      setPanelError("")
    } else {
      const msg = "复制邀请码失败：当前浏览器未授予剪贴板权限，请手动选中上方邀请码复制。"
      setInviteCopyStatus({ tone: "error", text: msg })
      setPanelError(msg)
      setPanelNotice("")
    }
  }

  async function handleCopyWechatInvite() {
    if (!wechatInviteMessage) return
    const result = await copyTextToClipboard(wechatInviteMessage)
    if (result.ok) {
      const msg = "已复制微信邀请文案，可直接粘贴发送给球友。"
      setInviteCopyStatus({ tone: "ok", text: msg })
      setPanelNotice(msg)
      setPanelError("")
    } else {
      const msg = "复制微信邀请文案失败：当前浏览器未授予剪贴板权限，请手动全选下方文案复制。"
      setShowManualShareFallback(true)
      setInviteCopyStatus({ tone: "error", text: msg })
      setPanelError(msg)
      setPanelNotice("")
    }
  }

  // Gate views: NEVER render admin panels until server confirms configured admin + parent session + valid TOTP short session!
  if (gate.status === "loading" || gate.status === "revalidating") {
    return (
      <div className="admin-shell">
        <div className="admin-gate-card" role="status">
          <h1>{gate.status === "revalidating" ? "已自动清敏并锁定，正在重新核验…" : "正在校验私有管理权限…"}</h1>
          <p>
            {gate.status === "revalidating"
              ? "离开页面后已清空内存中的管理数据与一次性邀请码，返回后正在重新校验当前父会话与 TOTP 短会话。"
              : "服务端正在核验登录态、管理员白名单与 TOTP 短会话。"}
          </p>
        </div>
      </div>
    )
  }

  if (gate.status === "disabled" || gate.status === "unavailable") {
    return (
      <div className="admin-shell">
        <div className="admin-gate-card">
          <h1>私有管理入口不可用</h1>
          <p>{gate.error || "当前后端认证服务未就绪，已默认拒绝访问。"}</p>
          <div className="web-actions">
            <a className="rally-button admin-link-btn" href="/">
              <ArrowLeft size={14} aria-hidden="true"/>返回工作台
            </a>
            <button type="button" className="rally-button primary" onClick={() => void evaluateGate()}>
              重新检测
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (gate.status === "unauthenticated" || gate.status === "unverified") {
    return (
      <div className="admin-shell">
        <div className="admin-gate-card">
          <span className="web-status-badge">
            <Lock size={13} aria-hidden="true"/>私有管理入口（强制 TOTP 门禁）
          </span>
          <h1>管理员登录</h1>
          <p>仅限服务端配置的管理员账号登录，并通过当前父会话绑定的 TOTP 二次验证后方可进入。</p>
          <form className="web-form" onSubmit={handleParentSignIn}>
            <label className="web-field">
              <span>管理员用户名或邮箱</span>
              <input
                type="text"
                required
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="next"
                placeholder="输入管理员用户名或已绑定邮箱"
                value={loginEmail}
                onChange={(e) => setLoginEmail(e.target.value)}
                disabled={gateBusy}
              />
            </label>
            <label className="web-field">
              <span>登录密码</span>
              <div className="web-password-wrap">
                <input
                  type={loginPasswordVisible ? "text" : "password"}
                  required
                  autoComplete="current-password"
                  enterKeyHint="go"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  disabled={gateBusy}
                />
                <button
                  type="button"
                  className="web-password-toggle"
                  disabled={gateBusy}
                  aria-label={loginPasswordVisible ? "隐藏登录密码" : "显示登录密码"}
                  aria-pressed={loginPasswordVisible}
                  onClick={() => setLoginPasswordVisible((v) => !v)}
                >
                  {loginPasswordVisible ? <EyeOff size={18} aria-hidden="true"/> : <Eye size={18} aria-hidden="true"/>}
                </button>
              </div>
            </label>
            {gateError && <p className="web-error" role="alert">{gateError}</p>}
            <div className="web-actions">
              <a className="rally-button admin-link-btn" href="/">
                <ArrowLeft size={14} aria-hidden="true"/>返回工作台
              </a>
              <button type="submit" className="rally-button primary" disabled={gateBusy}>
                {gateBusy ? "验证中…" : "下一步：校验管理员身份"}
              </button>
            </div>
          </form>
        </div>
      </div>
    )
  }

  if (gate.status === "forbidden" || gate.status === "account_mismatch") {
    return (
      <div className="admin-shell">
        <div className="admin-gate-card">
          <span className="admin-badge" data-tone="danger">
            <ShieldAlert size={13} aria-hidden="true"/>无管理员权限（403）
          </span>
          <h1>拒绝访问私有管理台</h1>
          <p>{gate.error || "当前登录账号不在服务端管理员白名单中，无法进入管理页面或调用管理接口。"}</p>
          {gateError && <p className="web-error" role="alert">{gateError}</p>}
          <div className="web-actions">
            <a className="rally-button primary admin-link-btn" href="/">
              <ArrowLeft size={14} aria-hidden="true"/>返回工作台
            </a>
            <button type="button" className="rally-button" disabled={gateBusy} onClick={handleParentSignOut}>
              退出当前账号
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (gate.status === "mfa_setup_required") {
    return (
      <div className="admin-shell">
        <div className="admin-gate-card">
          <span className="web-status-badge" data-tone="warm">
            <KeyRound size={13} aria-hidden="true"/>首次启用管理员 TOTP
          </span>
          <h1>绑定动态验证器（强制）</h1>
          <p>服务端已确认您的管理员身份，但尚未启用 TOTP 双因素认证。启用后才可进入管理台。</p>

          {!setupSecret ? (
            <form className="web-form" onSubmit={handleSetupMfa}>
              <label className="web-field">
                <span>验证当前账号密码</span>
                <input
                  type="password"
                  required
                  autoComplete="current-password"
                  value={setupPassword}
                  onChange={(e) => setSetupPassword(e.target.value)}
                  disabled={gateBusy}
                />
              </label>
              {gateError && <p className="web-error" role="alert">{gateError}</p>}
              <div className="web-actions">
                <a className="rally-button admin-link-btn" href="/">返回工作台</a>
                <button type="submit" className="rally-button primary" disabled={gateBusy}>
                  {gateBusy ? "生成中…" : "生成 TOTP 密钥与恢复码"}
                </button>
              </div>
            </form>
          ) : (
            <form className="web-form" onSubmit={handleConfirmMfa}>
              <div className="admin-totp-box">
                <strong>1. 使用 Microsoft Authenticator 等验证器扫码（本机离线生成，仅展示一次）</strong>
                {totpQr ? (
                  <>
                    <div className="admin-totp-qr-wrap">
                      <svg
                        className="admin-totp-qr"
                        role="img"
                        aria-label="管理员 TOTP 绑定二维码"
                        viewBox={`0 0 ${totpQr.viewBoxSize} ${totpQr.viewBoxSize}`}
                        width={220}
                        height={220}
                        shapeRendering="crispEdges"
                      >
                        <rect width={totpQr.viewBoxSize} height={totpQr.viewBoxSize} fill="#ffffff"/>
                        <path d={totpQr.pathData} fill="#000000"/>
                      </svg>
                      <small className="admin-card-sub">
                        打开 Microsoft Authenticator → 添加账户 → 其他账户 → 扫描此二维码（全程本机生成，不经过任何在线服务）。
                      </small>
                    </div>
                    <div className="admin-totp-manual">
                      <strong>无法扫码？手动输入密钥</strong>
                      <code className="admin-totp-secret" data-totp-manual-secret="true">
                        {totpQr.parsed.secret}
                      </code>
                      <div className="admin-meta-line">
                        {totpQr.parsed.issuer && <span>发行方：{totpQr.parsed.issuer}</span>}
                        {totpQr.parsed.account && <span>账号：{totpQr.parsed.account}</span>}
                        <span>{totpQr.parsed.digits} 位 · {totpQr.parsed.period} 秒</span>
                      </div>
                      <div className="web-inline-actions">
                        <button
                          type="button"
                          className="rally-button"
                          data-action="copy-totp-secret"
                          disabled={gateBusy}
                          onClick={() => void handleCopyTotpSecret()}
                        >
                          <Copy size={14} aria-hidden="true"/>复制手动密钥
                        </button>
                      </div>
                      {setupCopyStatus && (
                        <p
                          className={setupCopyStatus.tone === "error" ? "web-error" : "web-feedback"}
                          role={setupCopyStatus.tone === "error" ? "alert" : "status"}
                        >
                          {setupCopyStatus.text}
                        </p>
                      )}
                    </div>
                    <details className="admin-totp-uri-details">
                      <summary>查看完整 otpauth 链接（备用）</summary>
                      <div className="admin-code-box">
                        <code>{setupSecret.otpauthUri}</code>
                      </div>
                    </details>
                  </>
                ) : (
                  <div className="admin-code-box">
                    <code>{setupSecret.otpauthUri}</code>
                  </div>
                )}
              </div>

              <div className="admin-code-box">
                <strong>2. 妥善保存一次性恢复码（服务端仅存不可逆摘要）</strong>
                <div className="admin-recovery-grid">
                  {(setupSecret.recoveryCodes ?? []).map((code) => (
                    <code key={code}>{code}</code>
                  ))}
                </div>
              </div>
              <label className="web-field">
                <span>3. 输入 6 位 TOTP 动态验证码完成启用</span>
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  required
                  placeholder="例如 123456"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  disabled={gateBusy}
                />
              </label>
              {gateError && <p className="web-error" role="alert">{gateError}</p>}
              <div className="web-actions">
                <button
                  type="button"
                  className="rally-button"
                  disabled={gateBusy}
                  onClick={clearTotpSetupState}
                >
                  取消
                </button>
                <button type="submit" className="rally-button primary" disabled={gateBusy}>
                  {gateBusy ? "确认中…" : "确认启用并进入管理台"}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    )
  }

  if (gate.status === "mfa_verify_required") {
    return (
      <div className="admin-shell">
        <div className="admin-gate-card">
          <span className="web-status-badge" data-tone="warm">
            <ShieldCheck size={13} aria-hidden="true"/>TOTP 二次验证门禁
          </span>
          <h1>开启短时管理员会话</h1>
          <p>
            管理会话绑定当前登录会话并采用短有效期；完成验证后方可读取汇总指标与执行管理操作。
          </p>
          <form className="web-form" onSubmit={handleVerifyAdmin}>
            {!useRecoveryMode ? (
              <label className="web-field">
                <span>6 位 TOTP 动态验证码</span>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  autoComplete="one-time-code"
                  placeholder="输入 6 位数字"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  disabled={gateBusy}
                />
              </label>
            ) : (
              <label className="web-field">
                <span>一次性恢复码</span>
                <input
                  type="text"
                  required
                  placeholder="例如 ABCD-EFGH-JKLM"
                  value={recoveryCode}
                  onChange={(e) => setRecoveryCode(e.target.value)}
                  disabled={gateBusy}
                />
              </label>
            )}

            <button
              type="button"
              className="rally-link-button"
              onClick={() => {
                setUseRecoveryMode((v) => !v)
                setGateError("")
              }}
            >
              {useRecoveryMode ? "改用 6 位 TOTP 动态验证码" : "改用一次性恢复码"}
            </button>

            {gateError && <p className="web-error" role="alert">{gateError}</p>}

            <div className="web-actions">
              <a className="rally-button admin-link-btn" href="/">返回工作台</a>
              <button type="submit" className="rally-button primary" disabled={gateBusy}>
                {gateBusy ? "验证中…" : "通过验证进入管理台"}
              </button>
            </div>
          </form>
        </div>
      </div>
    )
  }

  // Authenticated Admin Dashboard
  const backupBadge = backupStatusBadge(overview?.backup)
  const mailQuotaBadge = mailQuotaStatusBadge(overview?.mailQuota)
  const userPagination = computePagination({
    totalMatched: usersData?.totalMatched ?? 0,
    limit: usersData?.limit ?? USER_PAGE_SIZE,
    offset: usersData?.offset ?? userOffset,
  })
  const invitePagination = computePagination({
    totalMatched: invitesData?.totalMatched ?? 0,
    limit: invitesData?.limit ?? INVITE_PAGE_SIZE,
    offset: invitesData?.offset ?? inviteOffset,
  })

  return (
    <div className="admin-shell">
      <div className="admin-container">
        <header className="admin-topbar">
          <div className="admin-topbar-title">
            <h1>
              <ShieldCheck size={18} aria-hidden="true"/>私有管理台
            </h1>
            <div className="admin-topbar-meta">
              管理员：{parentUser?.name || "已验证管理员"} · TOTP 短会话有效期至 {formatTime(gate.expiresAt)}
            </div>
          </div>
          <div className="admin-topbar-actions">
            <button
              type="button"
              className="rally-button"
              disabled={Boolean(panelBusy)}
              onClick={() => void refreshAll()}
            >
              <RefreshCw size={14} aria-hidden="true"/>
              {panelBusy === "refresh" ? "刷新中…" : "刷新"}
            </button>
            <button
              type="button"
              className="rally-button"
              disabled={Boolean(panelBusy)}
              onClick={handleAdminLogout}
            >
              <LogOut size={14} aria-hidden="true"/>退出管理会话
            </button>
            <a className="rally-button admin-link-btn" href="/">
              <ArrowLeft size={14} aria-hidden="true"/>返回工作台
            </a>
          </div>
        </header>

        <div className="admin-privacy-banner" role="note">
          <Lock size={16} aria-hidden="true"/>
          <span>
            <strong>隐私红线：</strong>
            管理侧仅提供聚合统计、账号启停、邀请码与注册开关控制；严禁读取或修改任何用户的私人套路、笔记与复盘正文，不提供代登能力，无任何第三方追踪脚本。
          </span>
        </div>

        <nav className="admin-nav-tabs" aria-label="管理功能切换">
          <button type="button" aria-pressed={activeTab === "overview"} onClick={() => setActiveTab("overview")}>
            概览与监控
          </button>
          <button type="button" aria-pressed={activeTab === "users"} onClick={() => setActiveTab("users")}>
            账号启停
          </button>
          <button type="button" aria-pressed={activeTab === "invites"} onClick={() => setActiveTab("invites")}>
            邀请码
          </button>
          <button type="button" aria-pressed={activeTab === "settings"} onClick={() => setActiveTab("settings")}>
            注册开关
          </button>
        </nav>

        {panelNotice && <p className="web-feedback" role="status">{panelNotice}</p>}
        {panelError && <p className="web-error" role="alert">{panelError}</p>}

        {activeTab === "overview" && (
          <section className="admin-panel" aria-label="汇总概览与性能备份状态">
            <div className="admin-card">
              <h2>
                <Activity size={16} aria-hidden="true"/>活跃与注册概况（仅汇总）
              </h2>
              <div className="admin-kpi-grid">
                <div className="admin-kpi">
                  <span>日活（24h）</span>
                  <strong>{overview?.activity?.dau ?? "—"}</strong>
                  <small>去重活跃账号数</small>
                </div>
                <div className="admin-kpi">
                  <span>周活（7 天）</span>
                  <strong>{overview?.activity?.wau ?? "—"}</strong>
                  <small>近 7 天去重活跃</small>
                </div>
                <div className="admin-kpi">
                  <span>月活（30 天）</span>
                  <strong>{overview?.activity?.mau ?? "—"}</strong>
                  <small>近 30 天去重活跃</small>
                </div>
                <div className="admin-kpi">
                  <span>总账号数</span>
                  <strong>{overview?.accounts?.totalUsers ?? "—"}</strong>
                  <small>
                    账号：正常 {overview?.accounts?.activeUsers ?? 0} · 停用 {overview?.accounts?.disabledUsers ?? 0} · 注销中 {overview?.accounts?.pendingDeletionUsers ?? 0}
                  </small>
                  <small>
                    邮箱：已验证 {overview?.accounts?.verifiedUsers ?? 0} · 待验证 {overview?.accounts?.pendingEmailUsers ?? 0} · 未绑定 {overview?.accounts?.unboundEmailUsers ?? 0}
                  </small>
                </div>
                <div className="admin-kpi">
                  <span>新增注册（24h / 7d / 30d）</span>
                  <strong>
                    {overview
                      ? `${overview.accounts.registrationsLast24h} / ${overview.accounts.registrationsLast7d} / ${overview.accounts.registrationsLast30d}`
                      : "—"}
                  </strong>
                  <small>冷静期注销中：{overview?.accounts?.pendingDeletionUsers ?? 0}</small>
                </div>
                <div className="admin-kpi">
                  <span>套路与复盘总量</span>
                  <strong>{overview?.contentTotals?.totalRoutineCount ?? "—"}</strong>
                  <small>
                    在用 {overview?.contentTotals?.activeRoutineCount ?? 0}（发 {overview?.contentTotals?.serveRoutineCount ?? 0} / 接 {overview?.contentTotals?.receiveRoutineCount ?? 0}）· 回收站 {overview?.contentTotals?.trashedRoutineCount ?? 0} · 复盘 {overview?.contentTotals?.totalReviewCount ?? 0} 次
                  </small>
                </div>
              </div>
            </div>

            <div className="admin-two-col">
              <div className="admin-card">
                <h2>
                  <Activity size={16} aria-hidden="true"/>基础性能指标（本进程实时窗口）
                </h2>
                <p className="admin-card-sub">
                  仅统计当前服务进程内非管理 API 请求（重启后重置；0 样本如实显示「暂无样本」）。
                </p>
                <div className="admin-kpi-grid">
                  <div className="admin-kpi">
                    <span>窗口请求数</span>
                    <strong>{overview?.performance?.windowRequestCount ?? 0}</strong>
                    <small>运行 {formatDurationSeconds(overview?.performance?.uptimeSeconds)}</small>
                  </div>
                  <div className="admin-kpi">
                    <span>5xx 错误率</span>
                    <strong>{formatPercent(overview?.performance?.serverErrorRate)}</strong>
                    <small>
                      5xx: {overview?.performance?.error5xxCount ?? 0} · 4xx: {overview?.performance?.error4xxCount ?? 0}
                    </small>
                  </div>
                  <div className="admin-kpi">
                    <span>平均响应时间</span>
                    <strong>{formatMs(overview?.performance?.avgLatencyMs)}</strong>
                    <small>P50: {formatMs(overview?.performance?.p50LatencyMs)}</small>
                  </div>
                  <div className="admin-kpi">
                    <span>P95 响应时间</span>
                    <strong>{formatMs(overview?.performance?.p95LatencyMs)}</strong>
                    <small>最大: {formatMs(overview?.performance?.maxLatencyMs)}</small>
                  </div>
                </div>
              </div>

              <div className="admin-card">
                <h2>
                  <Database size={16} aria-hidden="true"/>最近备份状态
                </h2>
                <div className="admin-badges">
                  <span className="admin-badge" data-tone={backupBadge.tone}>
                    {backupBadge.text}
                  </span>
                  {overview?.backup?.status === "ok" && overview?.backup?.verified === true && (
                    <span className="admin-badge">
                      <CheckCircle2 size={12} aria-hidden="true"/>已校验
                    </span>
                  )}
                </div>
                <p className="admin-card-sub">{overview?.backup?.message || "正在读取备份状态…"}</p>
                {overview?.backup?.status === "failed" ? (
                  <div className="admin-meta-line">
                    <span>最近尝试：{formatTime(overview?.backup?.lastAttemptAt)}</span>
                    <span>上次成功：{formatTime(overview?.backup?.lastSuccessAt)}</span>
                    {overview?.backup?.lastSuccessFileName && (
                      <span>旧成功文件：{overview.backup.lastSuccessFileName}</span>
                    )}
                    {overview?.backup?.retainedCount !== null && overview?.backup?.retainedCount !== undefined && (
                      <span>本地留存：{overview.backup.retainedCount} 份</span>
                    )}
                  </div>
                ) : (
                  <div className="admin-meta-line">
                    <span>最近时间：{formatTime(overview?.backup?.lastBackupAt)}</span>
                    <span>距今：{formatDurationSeconds(overview?.backup?.ageSeconds)}</span>
                    <span>文件大小：{formatBytes(overview?.backup?.fileSizeBytes)}</span>
                    {overview?.backup?.fileName && <span>文件：{overview.backup.fileName}</span>}
                    {overview?.backup?.retainedCount !== null && overview?.backup?.retainedCount !== undefined && (
                      <span>本地留存：{overview.backup.retainedCount} 份</span>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="admin-card">
              <h2>
                <Mail size={16} aria-hidden="true"/>系统邮件发信额度（仅聚合计数，不含收件人信息）
              </h2>
              <div className="admin-badges">
                <span className="admin-badge" data-tone={mailQuotaBadge.tone}>
                  {mailQuotaBadge.text}
                </span>
                {overview?.mailQuota?.provider && (
                  <span className="admin-badge">通道：{overview.mailQuota.provider}</span>
                )}
              </div>
              {overview?.mailQuota?.available ? (
                <>
                  <div className="admin-kpi-grid" style={{ marginTop: 10 }}>
                    <div className="admin-kpi">
                      <span>当日已用 / 上限（UTC {overview.mailQuota.dayKey}）</span>
                      <strong>
                        {overview.mailQuota.dayUsed} / {overview.mailQuota.dayLimit}
                      </strong>
                      <small>
                        已计发 {overview.mailQuota.daySent} · 预留/在途 {overview.mailQuota.dayReserved}
                      </small>
                    </div>
                    <div className="admin-kpi">
                      <span>当月已用 / 上限（UTC {overview.mailQuota.monthKey}）</span>
                      <strong>
                        {overview.mailQuota.monthUsed} / {overview.mailQuota.monthLimit}
                      </strong>
                      <small>
                        已计发 {overview.mailQuota.monthSent} · 预留/在途 {overview.mailQuota.monthReserved}
                      </small>
                    </div>
                  </div>
                  {(overview.mailQuota.uncertainCount > 0 || overview.mailQuota.activePendingCount > 0) && (
                    <div className="admin-meta-line" style={{ marginTop: 8 }}>
                      <span>当前在途：{overview.mailQuota.activePendingCount ?? 0}</span>
                      {overview.mailQuota.uncertainCount > 0 && (
                        <span>
                          超时对账（结果未知已保守计发）：{overview.mailQuota.uncertainCount}
                          {overview.mailQuota.lastReconciledAt
                            ? ` · 最近对账：${formatTime(overview.mailQuota.lastReconciledAt)}`
                            : ""}
                        </span>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div style={{ marginTop: 8 }}>
                  <p className="admin-card-sub">
                    {overview?.mailQuota?.message || "邮件额度状态暂不可用。"}
                  </p>
                  {(overview?.mailQuota?.dayLimit != null || overview?.mailQuota?.monthLimit != null) && (
                    <div className="admin-meta-line">
                      <span>配置保护上限：日 {overview.mailQuota.dayLimit ?? "—"} / 月 {overview.mailQuota.monthLimit ?? "—"}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="admin-card">
              <h2>功能使用聚合次数</h2>
              <p className="admin-card-sub">
                累计事件：{overview?.featureUsage?.totalEvents ?? 0} · 近 7 天：{overview?.featureUsage?.last7dEvents ?? 0} · 近 30 天：{overview?.featureUsage?.last30dEvents ?? 0}（仅聚合计数，不含个人明细）
              </p>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>功能项</th>
                      <th className="num">近 7 天</th>
                      <th className="num">近 30 天</th>
                      <th className="num">累计</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(overview?.featureUsage?.items ?? []).map((item) => (
                      <tr key={item.key}>
                        <td>{item.label}</td>
                        <td className="num">{item.last7dCount}</td>
                        <td className="num">{item.last30dCount}</td>
                        <td className="num">{item.totalCount}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}

        {activeTab === "users" && (
          <section className="admin-panel" aria-label="账号启停管理">
            <div className="admin-card">
              <h2>
                <Users size={16} aria-hidden="true"/>账号启停控制（仅账号状态，不展示私人数据或逐人业务统计）
              </h2>
              <p className="admin-card-sub">
                共 {usersData?.summary?.total ?? 0} 个账号 · 账号状态：正常 {usersData?.summary?.active ?? 0} / 已停用 {usersData?.summary?.disabled ?? 0} / 注销中 {usersData?.summary?.pendingDeletion ?? 0} · 邮箱状态：已验证 {usersData?.summary?.emailVerified ?? 0} / 待验证 {usersData?.summary?.emailPending ?? 0} / 未绑定 {usersData?.summary?.emailUnbound ?? 0}
              </p>

              <form className="admin-filter-row" onSubmit={handleSearchUsers}>
                <input
                  type="search"
                  placeholder="按用户名、昵称、邮箱（含待验证）或账号 ID 检索"
                  value={userQuery}
                  onChange={(e) => setUserQuery(e.target.value)}
                />
                <select
                  aria-label="按账号状态筛选"
                  value={userStatusFilter}
                  onChange={(e) => {
                    const nextStatus = e.target.value
                    setUserStatusFilter(nextStatus)
                    setUserOffset(0)
                    void fetchUsersPage({
                      q: userQuery,
                      status: nextStatus,
                      emailStatus: userEmailStatusFilter,
                      offset: 0,
                    })
                  }}
                >
                  <option value="all">全部账号状态</option>
                  <option value="active">正常</option>
                  <option value="disabled">已停用</option>
                  <option value="pending_deletion">注销中</option>
                </select>
                <select
                  aria-label="按邮箱状态筛选"
                  value={userEmailStatusFilter}
                  onChange={(e) => {
                    const nextEmailStatus = e.target.value
                    setUserEmailStatusFilter(nextEmailStatus)
                    setUserOffset(0)
                    void fetchUsersPage({
                      q: userQuery,
                      status: userStatusFilter,
                      emailStatus: nextEmailStatus,
                      offset: 0,
                    })
                  }}
                >
                  <option value="all">全部邮箱状态</option>
                  <option value="verified">已验证</option>
                  <option value="pending">待验证</option>
                  <option value="unbound">未绑定</option>
                </select>
                <button type="submit" className="rally-button primary" disabled={Boolean(panelBusy)}>
                  检索
                </button>
              </form>

              <div className="admin-list">
                {(usersData?.items ?? []).length === 0 ? (
                  <p className="admin-card-sub">没有匹配的账号记录。</p>
                ) : (
                  (usersData?.items ?? []).map((u) => {
                    const acctBadge = accountStatusBadge(u)
                    const mailBadge = emailStatusBadge(u)
                    const isSelf = u.id === parentUser?.id
                    const confirmingDisable = pendingDisableUserId === u.id
                    const emailDisplay = u.emailVerified && u.emailMasked
                      ? u.emailMasked
                      : u.pendingEmailMasked
                        ? `待验证：${u.pendingEmailMasked}`
                        : u.emailMasked
                          ? `待验证：${u.emailMasked}`
                          : "未绑定邮箱"
                    return (
                      <div key={u.id} className="admin-row-card">
                        <div className="admin-row-head">
                          <div className="admin-row-identity">
                            <strong>{u.name || "未命名球友"}</strong>
                            <small>
                              {u.username ? `@${u.username} · ` : ""}{emailDisplay} · ID: {u.id}
                            </small>
                          </div>
                          <div className="admin-badges">
                            <span className="admin-badge" data-tone={acctBadge.tone}>
                              {acctBadge.text}
                            </span>
                            <span className="admin-badge" data-tone={mailBadge.tone}>
                              {mailBadge.text}
                            </span>
                            {u.isAdmin && <span className="admin-badge">管理员</span>}
                          </div>
                        </div>
                        <div className="admin-meta-line">
                          <span>注册于 {formatTime(u.createdAt)}</span>
                          <span>在线会话：{u.activeSessionCount}</span>
                        </div>
                        {u.disabled && u.disabledReason && (
                          <div className="admin-meta-line">
                            <span>停用说明：{u.disabledReason}</span>
                          </div>
                        )}
                        {u.deletionStatus === "pending" && (
                          <div className="admin-meta-line">
                            <span>冷静期预计彻底清理：{formatTime(u.deletionScheduledPurgeAt)}</span>
                          </div>
                        )}
                        {confirmingDisable ? (
                          <div className="admin-confirm-box">
                            <p className="admin-card-sub">
                              停用后将立即撤销该账号全部设备会话与管理会话，并写入独立撤销账本防止热备回滚复活。
                            </p>
                            <input
                              type="text"
                              maxLength={160}
                              placeholder="可选：填写停用备注"
                              value={disableReason}
                              onChange={(e) => setDisableReason(e.target.value)}
                            />
                            <div className="web-inline-actions">
                              <button
                                type="button"
                                className="rally-button web-danger-btn"
                                disabled={Boolean(panelBusy)}
                                onClick={() => void handleDisableUser(u.id)}
                              >
                                {panelBusy === `disable:${u.id}` ? "停用中…" : "确认停用并立即撤会话"}
                              </button>
                              <button
                                type="button"
                                className="rally-button"
                                disabled={Boolean(panelBusy)}
                                onClick={() => {
                                  setPendingDisableUserId("")
                                  setDisableReason("")
                                }}
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="web-inline-actions">
                            {u.disabled ? (
                              <button
                                type="button"
                                className="rally-button primary"
                                disabled={Boolean(panelBusy)}
                                onClick={() => void handleEnableUser(u.id)}
                              >
                                {panelBusy === `enable:${u.id}` ? "启用中…" : "恢复启用"}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="rally-button web-danger-btn"
                                disabled={Boolean(panelBusy) || isSelf}
                                title={isSelf ? "不能停用当前自己的管理员账号" : undefined}
                                onClick={() => {
                                  setPendingDisableUserId(u.id)
                                  setDisableReason("")
                                }}
                              >
                                {isSelf ? "当前管理员（不可自停）" : "停用账号"}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
              {userPagination.totalMatched > 0 && (
                <div className="admin-pagination" aria-label="账号列表分页">
                  <span>
                    第 {userPagination.page} / {userPagination.totalPages} 页（共 {userPagination.totalMatched} 个匹配账号）
                  </span>
                  <div className="admin-pagination-actions">
                    <button
                      type="button"
                      className="rally-button"
                      disabled={Boolean(panelBusy) || !userPagination.hasPrev}
                      onClick={() => void fetchUsersPage({ offset: userPagination.prevOffset })}
                    >
                      上一页
                    </button>
                    <button
                      type="button"
                      className="rally-button"
                      disabled={Boolean(panelBusy) || !userPagination.hasNext}
                      onClick={() => void fetchUsersPage({ offset: userPagination.nextOffset })}
                    >
                      下一页
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        {activeTab === "invites" && (
          <section className="admin-panel" aria-label="邀请码管理">
            <div className="admin-card">
              <h2>
                <Ticket size={16} aria-hidden="true"/>生成邀请码
              </h2>
              <p className="admin-card-sub">
                服务端仅保存邀请码不可逆摘要（HMAC）；留空将自动生成 6 位大写字母与数字混合码（排除易混字符，不区分大小写），也可自定义 6–32 位字母数字组合（如 PING88）。明文仅在创建成功时展示一次。
              </p>
              <form className="admin-inline-form" onSubmit={handleCreateInvite}>
                <label className="web-field">
                  <span>备注标签（可选）</span>
                  <input
                    type="text"
                    maxLength={64}
                    placeholder="例如：球馆内测第 1 批"
                    value={inviteLabel}
                    onChange={(e) => setInviteLabel(e.target.value)}
                    disabled={Boolean(panelBusy)}
                  />
                </label>
                <label className="web-field">
                  <span>自定义邀请码（可选）</span>
                  <input
                    type="text"
                    maxLength={32}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="留空自动生成 6 位，如 PING88"
                    value={inviteCustomCode}
                    onChange={(e) => setInviteCustomCode(e.target.value)}
                    disabled={Boolean(panelBusy)}
                  />
                </label>
                <label className="web-field">
                  <span>最大可用次数</span>
                  <input
                    type="number"
                    min={1}
                    max={10000}
                    required
                    value={inviteMaxUses}
                    onChange={(e) => setInviteMaxUses(e.target.value)}
                    disabled={Boolean(panelBusy)}
                  />
                </label>
                <label className="web-field">
                  <span>有效期（小时）</span>
                  <input
                    type="number"
                    min={1}
                    max={8760}
                    required
                    value={inviteHours}
                    onChange={(e) => setInviteHours(e.target.value)}
                    disabled={Boolean(panelBusy)}
                  />
                </label>
                <button type="submit" className="rally-button primary" disabled={Boolean(panelBusy)}>
                  {panelBusy === "create-invite" ? "生成中…" : "生成邀请码"}
                </button>
              </form>

              {createdInvite && (
                <div className="admin-code-box" role="status" data-invite-once="true">
                  <strong>新邀请码（仅展示一次，隐藏、离开或刷新后不可恢复明文）</strong>
                  <code>{createdInvite.code}</code>
                  <div className="web-inline-actions">
                    <button
                      type="button"
                      className="rally-button"
                      data-action="copy-invite-code"
                      onClick={() => void handleCopyInviteCode()}
                    >
                      <Copy size={14} aria-hidden="true"/>复制邀请码
                    </button>
                    <button
                      type="button"
                      className="rally-button primary"
                      data-action="copy-wechat-invite"
                      onClick={() => void handleCopyWechatInvite()}
                    >
                      <Share2 size={14} aria-hidden="true"/>复制微信邀请文案
                    </button>
                    <button type="button" className="rally-link-button" onClick={dismissCreatedInvite}>
                      我已保存，隐藏明文
                    </button>
                  </div>
                  {inviteCopyStatus && (
                    <p
                      className={inviteCopyStatus.tone === "error" ? "web-error" : "web-feedback"}
                      role={inviteCopyStatus.tone === "error" ? "alert" : "status"}
                    >
                      {inviteCopyStatus.text}
                    </p>
                  )}
                  {showManualShareFallback && wechatInviteMessage && (
                    <label className="web-field admin-share-fallback">
                      <span>手动复制微信邀请文案（关闭或离开后不可恢复）</span>
                      <textarea
                        readOnly
                        rows={4}
                        value={wechatInviteMessage}
                        onFocus={(e) => e.currentTarget.select()}
                      />
                    </label>
                  )}
                </div>
              )}
            </div>

            <div className="admin-card">
              <h2>邀请码列表</h2>
              <div className="admin-filter-row">
                <span className="admin-card-sub">
                  共 {invitesData?.summary?.total ?? 0} · 可用 {invitesData?.summary?.active ?? 0} · 已停用 {invitesData?.summary?.disabled ?? 0} · 已过期 {invitesData?.summary?.expired ?? 0} · 已用尽 {invitesData?.summary?.exhausted ?? 0}
                </span>
                <select
                  aria-label="按邀请码状态筛选"
                  value={inviteStatusFilter}
                  onChange={(e) => void handleFilterInvites(e.target.value)}
                >
                  <option value="all">全部状态</option>
                  <option value="active">可用</option>
                  <option value="disabled">已停用</option>
                  <option value="expired">已过期</option>
                  <option value="exhausted">已用尽</option>
                </select>
              </div>

              <div className="admin-list">
                {(invitesData?.items ?? []).length === 0 ? (
                  <p className="admin-card-sub">当前筛选条件下没有邀请码。</p>
                ) : (
                  (invitesData?.items ?? []).map((inv) => {
                    const badge = inviteStatusLabel(inv.status)
                    return (
                      <div key={inv.id} className="admin-row-card">
                        <div className="admin-row-head">
                          <div className="admin-row-identity">
                            <strong>{inv.label || "未命名邀请码"}</strong>
                            <small>ID: {inv.id}</small>
                          </div>
                          <span className="admin-badge" data-tone={badge.tone}>
                            {badge.text}
                          </span>
                        </div>
                        <div className="admin-meta-line">
                          <span>已用 / 上限：{inv.usedCount} / {inv.maxUses}</span>
                          <span>过期时间：{formatTime(inv.expiresAt)}</span>
                          <span>创建于：{formatTime(inv.createdAt)}</span>
                        </div>
                        {inv.status === "active" && (
                          <div className="web-inline-actions">
                            <button
                              type="button"
                              className="rally-button web-danger-btn"
                              disabled={Boolean(panelBusy)}
                              onClick={() => void handleDisableInvite(inv.id)}
                            >
                              {panelBusy === `disable-invite:${inv.id}` ? "停用中…" : "立即停用"}
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
              {invitePagination.totalMatched > 0 && (
                <div className="admin-pagination" aria-label="邀请码列表分页">
                  <span>
                    第 {invitePagination.page} / {invitePagination.totalPages} 页（共 {invitePagination.totalMatched} 条匹配邀请码）
                  </span>
                  <div className="admin-pagination-actions">
                    <button
                      type="button"
                      className="rally-button"
                      disabled={Boolean(panelBusy) || !invitePagination.hasPrev}
                      onClick={() => void fetchInvitesPage({ offset: invitePagination.prevOffset })}
                    >
                      上一页
                    </button>
                    <button
                      type="button"
                      className="rally-button"
                      disabled={Boolean(panelBusy) || !invitePagination.hasNext}
                      onClick={() => void fetchInvitesPage({ offset: invitePagination.nextOffset })}
                    >
                      下一页
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        {activeTab === "settings" && (
          <section className="admin-panel" aria-label="全站注册开关">
            <div className="admin-card">
              <h2>
                <Settings size={16} aria-hidden="true"/>全站注册模式（实时生效）
              </h2>
              <p className="admin-card-sub">
                当前生效模式：{overview?.registration?.mode ?? selectedRegMode}
                {overview?.registration?.updatedAt
                  ? ` · 上次修改：${formatTime(overview.registration.updatedAt)}`
                  : " · 来源：服务端初始配置"}
              </p>

              <form className="admin-mode-grid" onSubmit={handleSaveRegistrationMode}>
                <fieldset className="web-migration-options" disabled={Boolean(panelBusy)}>
                  <legend>选择注册策略</legend>
                  {REGISTRATION_MODE_OPTIONS.map((opt) => (
                    <label
                      key={opt.value}
                      className="web-migration-option"
                      data-selected={selectedRegMode === opt.value}
                    >
                      <input
                        type="radio"
                        name="registration-mode"
                        value={opt.value}
                        checked={selectedRegMode === opt.value}
                        onChange={() => setSelectedRegMode(opt.value)}
                      />
                      <div>
                        <strong>{opt.title}</strong>
                        <span>{opt.desc}</span>
                      </div>
                    </label>
                  ))}
                </fieldset>
                <div className="web-actions">
                  <button type="submit" className="rally-button primary" disabled={Boolean(panelBusy)}>
                    {panelBusy === "reg-mode" ? "保存中…" : "保存并立即生效"}
                  </button>
                </div>
              </form>
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
