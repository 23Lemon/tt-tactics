function parseErrorMessage(payload, fallback) {
  if (typeof payload?.error === "string" && payload.error.trim()) return payload.error.trim()
  if (typeof payload?.message === "string" && payload.message.trim()) return payload.message.trim()
  return fallback
}

function makeAuthError(status, payload, fallback) {
  const error = new Error(parseErrorMessage(payload, fallback))
  error.status = status
  error.code = payload?.code ?? null
  return error
}

export function createAuthClient({ fetchImpl = (...args) => globalThis.fetch(...args) } = {}) {
  async function requestJson(path, { method = "GET", body, headers: extraHeaders } = {}, fallbackError = "请求失败，请稍后重试。") {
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
      throw makeAuthError(response.status, payload, fallbackError)
    }
    return payload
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
    if (data.user.emailVerified !== true) {
      return { status: "unverified", user: data.user, session: null, accountDeletion: null }
    }
    return {
      status: "authenticated",
      user: {
        id: data.user.id,
        name: data.user.name ?? "",
        email: data.user.email ?? "",
        emailVerified: true,
      },
      session: {
        id: data.session.id,
        expiresAt: data.session.expiresAt,
      },
      accountDeletion: data.accountDeletion ?? null,
    }
  }

  async function signIn({ email, password }) {
    await requestJson(
      "/api/auth/sign-in/email",
      { method: "POST", body: { email: email.trim(), password } },
      "登录失败，请检查邮箱、密码或是否已完成邮箱验证。",
    )
    const state = await getSession()
    if (state.status !== "authenticated") {
      const error = new Error("请先完成邮箱验证后再登录启用云端同步。")
      error.status = 403
      error.code = "EMAIL_NOT_VERIFIED"
      throw error
    }
    return state
  }

  async function signUp({ name, email, password, inviteCode }) {
    const body = {
      name: name.trim(),
      email: email.trim(),
      password,
      ...(inviteCode?.trim() ? { inviteCode: inviteCode.trim() } : {}),
    }
    return requestJson("/api/auth/sign-up/email", { method: "POST", body }, "注册失败，请检查表单信息与邀请码。")
  }

  async function sendVerificationEmail(email) {
    return requestJson(
      "/api/auth/send-verification-email",
      { method: "POST", body: { email: email.trim() } },
      "无法重发验证邮件，请稍后重试。",
    )
  }

  async function requestPasswordReset(email) {
    return requestJson(
      "/api/auth/request-password-reset",
      { method: "POST", body: { email: email.trim() } },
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
    signIn,
    signUp,
    sendVerificationEmail,
    requestPasswordReset,
    resetPassword,
    signOut,
    listSessions,
    revokeSession,
    revokeOtherSessions,
  }
}
