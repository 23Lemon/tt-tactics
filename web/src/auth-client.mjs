const LOCALIZED_ERROR_BY_CODE = {
  INVALID_CREDENTIALS: "用户名/邮箱或密码错误，请检查输入是否正确。",
  INVALID_EMAIL_OR_PASSWORD: "用户名/邮箱或密码错误，请检查输入是否正确。",
  INVALID_USERNAME_OR_PASSWORD: "用户名/邮箱或密码错误，请检查输入是否正确。",
  EMAIL_NOT_VERIFIED: "邮箱尚未验证，请先验证邮箱后再执行此操作。",
  USERNAME_TAKEN: "该用户名已被使用，请换一个用户名。",
  USERNAME_RESERVED: "该用户名为系统保留名称，请换一个用户名。",
  USERNAME_TOO_SHORT: "用户名至少需要 2 个字符。",
  USERNAME_TOO_LONG: "用户名最多 24 个字符。",
  USERNAME_INVALID_CHARS: "用户名仅支持中文、英文字母、数字、下划线（_）和短横线（-）。",
  USERNAME_IMMUTABLE: "用户名设置后不可修改。",
  EMAIL_ALREADY_IN_USE: "该邮箱已被其他账号绑定验证，请更换其他邮箱或直接登录。",
  USER_ALREADY_EXISTS: "该账号已存在，请直接登录或更换用户名/邮箱。",
  PASSWORD_MISMATCH: "两次输入的密码不一致，请重新确认。",
  INVALID_PASSWORD: "密码格式不正确或当前密码错误（密码长度须为 8 至 128 位）。",
  CURRENT_PASSWORD_REQUIRED: "请先输入当前登录密码。",
  RATE_LIMITED: "操作过于频繁，请稍后再试。",
  SIGNUP_GLOBAL_RATE_LIMITED: "当前站点注册请求较多，已触发全站保护，请稍后再试。",
  INVITE_RATE_LIMITED: "邀请码校验失败次数过多，请稍后再试。",
  REGISTRATION_CLOSED: "当前暂停新用户注册。",
  AUTH_STORAGE_UNAVAILABLE: "暂时无法确认注册状态，请稍后重试。",
  EMAIL_CHANGE_CONFLICT: "无法完成邮箱换绑，该新邮箱当前暂不可用。原绑定邮箱保持不变，请使用其他邮箱重新发起换绑。",
  ACCOUNT_MISMATCH: "当前登录账号已切换，已阻止跨账号操作，请刷新后重试。",
  ACCOUNT_DISABLED: "该账号已被管理员停用，暂时无法登录。",
  ACCOUNT_DELETED: "该账号已注销并彻底清理，无法登录。",
  TOKEN_ALREADY_USED: "该链接或令牌已使用，请重新发起。",
  TOKEN_EXPIRED: "该链接或令牌已过期，请重新发起。",
  INVALID_TOKEN: "链接或重置令牌无效或已过期，请重新发起。",
  EMAIL_NOT_BOUND: "当前账号尚未绑定已验证邮箱，请先在设置中绑定并验证邮箱。",
}

function parseErrorMessage(payload, fallback) {
  const code = typeof payload?.code === "string" ? payload.code.trim() : ""
  if (typeof payload?.error === "string" && payload.error.trim()) return payload.error.trim()
  if (typeof payload?.message === "string" && payload.message.trim() && /[\u4e00-\u9fff]/.test(payload.message)) {
    return payload.message.trim()
  }
  if (code && LOCALIZED_ERROR_BY_CODE[code]) return LOCALIZED_ERROR_BY_CODE[code]
  if (typeof payload?.message === "string" && payload.message.trim()) {
    const raw = payload.message.trim()
    if (/^invalid email or password$/i.test(raw)) return LOCALIZED_ERROR_BY_CODE.INVALID_CREDENTIALS
    if (/^email not verified$/i.test(raw)) return LOCALIZED_ERROR_BY_CODE.EMAIL_NOT_VERIFIED
    if (/^invalid password$/i.test(raw)) return LOCALIZED_ERROR_BY_CODE.INVALID_PASSWORD
    if (/^invalid token$/i.test(raw)) return LOCALIZED_ERROR_BY_CODE.INVALID_TOKEN
    if (/^token expired$/i.test(raw)) return LOCALIZED_ERROR_BY_CODE.TOKEN_EXPIRED
    if (/user already exists/i.test(raw)) return LOCALIZED_ERROR_BY_CODE.USER_ALREADY_EXISTS
    return raw
  }
  return fallback
}

const VALID_REGISTRATION_MODES = new Set(["open", "invite-only", "closed"])

export function formatWaitDuration(retryAfterSeconds) {
  const secs = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 0))
  if (!Number.isFinite(Number(retryAfterSeconds)) || Number(retryAfterSeconds) <= 0) return ""
  if (secs < 60) return `${secs} 秒`
  if (secs < 3600) {
    const mins = Math.floor(secs / 60)
    const rem = secs % 60
    return rem === 0 ? `${mins} 分钟` : `${mins} 分 ${rem} 秒`
  }
  const hours = Math.floor(secs / 3600)
  const remMins = Math.ceil((secs % 3600) / 60)
  return remMins === 0 ? `${hours} 小时` : `${hours} 小时 ${remMins} 分钟`
}

function parseRetryAfterHeader(response, payload) {
  if (Number.isFinite(Number(payload?.retryAfterSeconds)) && Number(payload.retryAfterSeconds) > 0) {
    return Math.ceil(Number(payload.retryAfterSeconds))
  }
  const raw = response?.headers?.get?.("Retry-After")
  if (raw && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

function makeAuthError(status, payload, fallback, response = null) {
  const retryAfterSeconds = parseRetryAfterHeader(response, payload)
  let message = parseErrorMessage(payload, fallback)
  if (status === 429 && retryAfterSeconds && !/[秒分小时]/.test(message)) {
    const waitText = formatWaitDuration(retryAfterSeconds)
    if (waitText) {
      message = `${message.replace(/[。.]$/, "")}，请在 ${waitText} 后再试。`
    }
  }
  const error = new Error(message)
  error.status = status
  error.code = payload?.code ?? null
  error.retryAfterSeconds = retryAfterSeconds
  if (payload?.pendingEmailSaved === true) {
    error.pendingEmailSaved = true
    error.pendingEmail = typeof payload?.pendingEmail === "string" ? payload.pendingEmail : ""
  }
  return error
}

function normalizeUserPayload(rawUser) {
  if (!rawUser || typeof rawUser !== "object") return null
  return {
    id: rawUser.id,
    name: rawUser.name ?? "",
    username: typeof rawUser.username === "string" && rawUser.username.trim() ? rawUser.username.trim() : "",
    email: typeof rawUser.email === "string" && rawUser.email.trim() ? rawUser.email.trim() : "",
    pendingEmail:
      typeof rawUser.pendingEmail === "string" && rawUser.pendingEmail.trim()
        ? rawUser.pendingEmail.trim()
        : "",
    emailVerified: Boolean(rawUser.emailVerified),
  }
}

export function createAuthClient({ fetchImpl = (...args) => globalThis.fetch(...args) } = {}) {
  async function requestJson(
    path,
    { method = "GET", body, headers: extraHeaders } = {},
    fallbackError = "请求失败，请稍后重试。",
  ) {
    let response
    const headers = {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(extraHeaders ?? {}),
    }
    try {
      response = await fetchImpl(path, {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers: Object.keys(headers).length ? headers : undefined,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    } catch {
      const error = new Error("无法连接本地服务，请稍后重试。")
      error.status = 0
      error.code = "NETWORK_ERROR"
      throw error
    }

    if (response.status === 502 || response.status === 504) {
      const error = new Error("当前无法连接本地服务，请稍后重试。")
      error.status = response.status
      error.code = "NETWORK_ERROR"
      throw error
    }

    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      throw makeAuthError(response.status, payload, fallbackError, response)
    }
    return payload
  }

  async function getRegistrationPolicy({ signal } = {}) {
    let response
    try {
      response = await fetchImpl("/api/auth/registration-policy", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Cache-Control": "no-cache" },
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error
      return {
        status: "unavailable",
        mode: null,
        code: "NETWORK_ERROR",
        error: "暂时无法连接服务确认注册状态，已暂停注册，请稍后重试。",
      }
    }

    const payload = await response.json().catch(() => null)
    if (!response.ok || !VALID_REGISTRATION_MODES.has(payload?.mode)) {
      return {
        status: "unavailable",
        mode: null,
        code: payload?.code ?? (response.status === 503 ? "AUTH_STORAGE_UNAVAILABLE" : "REGISTRATION_POLICY_UNAVAILABLE"),
        error: parseErrorMessage(payload, "暂时无法确认当前注册状态，已暂停注册，请稍后重试。"),
      }
    }

    return {
      status: "ready",
      mode: payload.mode,
      code: null,
      error: "",
    }
  }

  async function getSession({ expectedAccountId } = {}) {
    const normalizedExpected =
      typeof expectedAccountId === "string" && expectedAccountId.trim()
        ? expectedAccountId.trim()
        : ""
    let response
    try {
      response = await fetchImpl("/api/auth/get-session", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: normalizedExpected ? { "X-TT-Expected-Account": normalizedExpected } : undefined,
      })
    } catch {
      return { status: "unavailable", user: null, session: null, accountDeletion: null }
    }

    if (response.status === 502 || response.status === 504) {
      return { status: "unavailable", user: null, session: null, accountDeletion: null }
    }
    if (response.status === 503) {
      return { status: "disabled", user: null, session: null, accountDeletion: null }
    }
    if (!response.ok) {
      return { status: "guest", user: null, session: null, accountDeletion: null }
    }

    const data = await response.json().catch(() => null)
    if (data?.accountDeleted === true) {
      const confirmedId =
        data.deletedAccountMatchesExpected === true &&
        typeof data.deletedAccountId === "string" &&
        data.deletedAccountId.trim()
          ? data.deletedAccountId.trim()
          : null
      const confirmed = Boolean(confirmedId && normalizedExpected && confirmedId === normalizedExpected)
      return {
        status: "deleted",
        user: null,
        session: null,
        accountDeletion: null,
        deletedAccountConfirmed: confirmed,
        deletedAccountId: confirmed ? confirmedId : null,
      }
    }
    if (!data?.user?.id || !data?.session?.id) {
      return { status: "guest", user: null, session: null, accountDeletion: null }
    }
    return {
      status: "authenticated",
      user: normalizeUserPayload(data.user),
      session: {
        id: data.session.id,
        expiresAt: data.session.expiresAt,
      },
      accountDeletion: data.accountDeletion ?? null,
    }
  }

  async function signIn({ identifier, email, password }) {
    const rawIdentifier = typeof identifier === "string" ? identifier : typeof email === "string" ? email : ""
    await requestJson(
      "/api/auth/sign-in/identifier",
      { method: "POST", body: { identifier: rawIdentifier.trim(), password } },
      "登录失败，请检查用户名/邮箱和密码是否正确。",
    )
    const state = await getSession()
    if (state.status !== "authenticated") {
      const error = new Error("未能建立登录会话，请重试。")
      error.status = 401
      error.code = "SESSION_UNAVAILABLE"
      throw error
    }
    return state
  }

  async function signUp({ username, password, confirmPassword, inviteCode, email, name }) {
    const trimmedEmail = typeof email === "string" ? email.trim() : ""
    const trimmedInvite = typeof inviteCode === "string" ? inviteCode.trim() : ""
    const trimmedName = typeof name === "string" ? name.trim() : ""
    const body = {
      username: typeof username === "string" ? username.trim() : "",
      password,
      ...(confirmPassword !== undefined ? { confirmPassword } : {}),
      ...(trimmedEmail ? { email: trimmedEmail } : {}),
      ...(trimmedInvite ? { inviteCode: trimmedInvite } : {}),
      ...(trimmedName ? { name: trimmedName } : {}),
    }
    const payload = await requestJson(
      "/api/auth/sign-up/username",
      { method: "POST", body },
      "注册失败，请检查表单信息与邀请码。",
    )
    const sessionState = await getSession()
    return {
      ...payload,
      sessionState,
    }
  }

  function expectedAccountHeaders(expectedAccountId) {
    return typeof expectedAccountId === "string" && expectedAccountId.trim()
      ? { "X-TT-Expected-Account": expectedAccountId.trim() }
      : undefined
  }

  async function setUsername(username, { expectedAccountId } = {}) {
    return requestJson(
      "/api/auth/set-username",
      {
        method: "POST",
        headers: expectedAccountHeaders(expectedAccountId),
        body: { username: typeof username === "string" ? username.trim() : "" },
      },
      "设置用户名失败，请检查用户名格式。",
    )
  }

  async function bindEmail(input, passwordArg) {
    const email = typeof input === "object" && input !== null ? input.email : input
    const currentPassword =
      typeof input === "object" && input !== null ? input.currentPassword : passwordArg
    const expectedAccountId =
      typeof input === "object" && input !== null ? input.expectedAccountId : undefined
    return requestJson(
      "/api/auth/bind-email",
      {
        method: "POST",
        headers: expectedAccountHeaders(expectedAccountId),
        body: {
          email: typeof email === "string" ? email.trim() : "",
          currentPassword: typeof currentPassword === "string" ? currentPassword : "",
        },
      },
      "绑定邮箱失败，请检查当前密码与邮箱格式。",
    )
  }

  async function updateProfile({ name, expectedAccountId }) {
    return requestJson(
      "/api/auth/update-user",
      {
        method: "POST",
        headers: expectedAccountHeaders(expectedAccountId),
        body: { name: typeof name === "string" ? name.trim() : "" },
      },
      "更新昵称失败，请重试。",
    )
  }

  async function changeEmail({ currentPassword, newEmail, expectedAccountId }) {
    return requestJson(
      "/api/auth/change-email",
      {
        method: "POST",
        headers: expectedAccountHeaders(expectedAccountId),
        body: { currentPassword, newEmail: typeof newEmail === "string" ? newEmail.trim() : "" },
      },
      "发起换绑邮箱失败，请检查当前密码与新邮箱。",
    )
  }

  async function changePassword({ currentPassword, newPassword, revokeOtherSessions = true, expectedAccountId }) {
    return requestJson(
      "/api/auth/change-password",
      {
        method: "POST",
        headers: expectedAccountHeaders(expectedAccountId),
        body: { currentPassword, newPassword, revokeOtherSessions },
      },
      "修改密码失败，请检查当前密码与新密码。",
    )
  }

  async function sendVerificationEmail(email = "", { expectedAccountId } = {}) {
    return requestJson(
      "/api/auth/send-verification-email",
      {
        method: "POST",
        headers: expectedAccountHeaders(expectedAccountId),
        body: { email: typeof email === "string" ? email.trim() : "" },
      },
      "无法重发验证邮件，请稍后重试。",
    )
  }

  async function requestPasswordReset(email) {
    return requestJson(
      "/api/auth/request-password-reset",
      { method: "POST", body: { email: typeof email === "string" ? email.trim() : "" } },
      "无法发起密码重置，请稍后重试。",
    )
  }

  async function resetPassword({ token, newPassword }) {
    return requestJson(
      "/api/auth/reset-password",
      { method: "POST", body: { token: token.trim(), newPassword } },
      "密码重置失败，请检查重置令牌是否有效。",
    )
  }

  async function signOut({ expectedAccountId } = {}) {
    const headers =
      typeof expectedAccountId === "string" && expectedAccountId.trim()
        ? { "X-TT-Expected-Account": expectedAccountId.trim() }
        : undefined
    await requestJson("/api/auth/sign-out", { method: "POST", headers }, "退出登录失败，请重试。")
  }

  async function listSessions() {
    const data = await requestJson("/api/auth/sessions", { method: "GET" }, "无法读取设备会话列表。")
    return Array.isArray(data?.sessions) ? data.sessions : []
  }

  async function revokeSession(sessionId) {
    return requestJson("/api/auth/revoke-session", { method: "POST", body: { sessionId } }, "撤销该设备会话失败。")
  }

  async function revokeOtherSessions() {
    return requestJson("/api/auth/revoke-other-sessions", { method: "POST" }, "撤销其他设备会话失败。")
  }

  return {
    getSession,
    getRegistrationPolicy,
    signIn,
    signUp,
    setUsername,
    bindEmail,
    updateProfile,
    changeEmail,
    changePassword,
    sendVerificationEmail,
    requestPasswordReset,
    resetPassword,
    signOut,
    listSessions,
    revokeSession,
    revokeOtherSessions,
  }
}
