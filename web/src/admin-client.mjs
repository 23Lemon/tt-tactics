function parseErrorMessage(payload, fallback) {
  if (typeof payload?.error === "string" && payload.error.trim()) return payload.error.trim()
  if (typeof payload?.message === "string" && payload.message.trim()) return payload.message.trim()
  return fallback
}

function makeAdminError(status, payload, fallback) {
  const error = new Error(parseErrorMessage(payload, fallback))
  error.status = status
  error.code = payload?.code ?? null
  error.mfaEnabled = typeof payload?.mfaEnabled === "boolean" ? payload.mfaEnabled : undefined
  return error
}

export function createAdminClient({ fetchImpl = (...args) => globalThis.fetch(...args) } = {}) {
  async function requestJson(
    path,
    { method = "GET", body, expectedAccountId = "", signal } = {},
    fallbackError = "管理接口请求失败，请稍后重试。",
  ) {
    const normalizedExpected =
      typeof expectedAccountId === "string" && expectedAccountId.trim()
        ? expectedAccountId.trim()
        : ""
    const headers = {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(normalizedExpected ? { "X-TT-Expected-Account": normalizedExpected } : {}),
    }

    let response
    try {
      response = await fetchImpl(path, {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers: Object.keys(headers).length ? headers : undefined,
        ...(signal ? { signal } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    } catch (cause) {
      if (cause?.name === "AbortError" || signal?.aborted) {
        const abortErr = new Error("请求已取消。")
        abortErr.name = "AbortError"
        abortErr.code = "REQUEST_ABORTED"
        throw abortErr
      }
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
      throw makeAdminError(response.status, payload, fallbackError)
    }
    return payload
  }

  async function getAdminSession({ expectedAccountId = "" } = {}) {
    const normalizedExpected =
      typeof expectedAccountId === "string" && expectedAccountId.trim()
        ? expectedAccountId.trim()
        : ""
    let response
    try {
      response = await fetchImpl("/api/admin/session", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: normalizedExpected ? { "X-TT-Expected-Account": normalizedExpected } : undefined,
      })
    } catch {
      return { status: "unavailable", error: "无法连接本地服务。" }
    }

    if (response.status === 502 || response.status === 504) {
      return { status: "unavailable", error: "当前无法连接本地服务。" }
    }
    const payload = await response.json().catch(() => null)
    if (response.status === 503) {
      return { status: "disabled", error: parseErrorMessage(payload, "认证与管理服务未启用。") }
    }
    if (response.status === 401) {
      return {
        status: "unauthenticated",
        code: payload?.code ?? "UNAUTHORIZED",
        error: parseErrorMessage(payload, "请先登录管理员账号。"),
      }
    }
    if (response.status === 403) {
      if (payload?.code === "EMAIL_NOT_VERIFIED") {
        return {
          status: "unverified",
          code: "EMAIL_NOT_VERIFIED",
          error: parseErrorMessage(payload, "请先完成邮箱验证。"),
        }
      }
      if (payload?.code === "ADMIN_MFA_REQUIRED") {
        return {
          status: payload?.mfaEnabled ? "mfa_verify_required" : "mfa_setup_required",
          mfaEnabled: Boolean(payload?.mfaEnabled),
          code: "ADMIN_MFA_REQUIRED",
          error: parseErrorMessage(payload, "请先完成管理员 TOTP 二次验证。"),
        }
      }
      return {
        status: "forbidden",
        code: payload?.code ?? "ADMIN_FORBIDDEN",
        error: parseErrorMessage(payload, "当前账号无管理员权限。"),
      }
    }
    if (response.status === 409 && payload?.code === "ACCOUNT_MISMATCH") {
      return {
        status: "account_mismatch",
        code: "ACCOUNT_MISMATCH",
        error: parseErrorMessage(payload, "当前登录账号已切换，请重新校验管理员会话。"),
      }
    }
    if (!response.ok || payload?.admin !== true) {
      return {
        status: "forbidden",
        code: payload?.code ?? "ADMIN_FORBIDDEN",
        error: parseErrorMessage(payload, "管理员会话校验失败。"),
      }
    }
    return {
      status: "authenticated",
      userId: payload.userId,
      expiresAt: payload.expiresAt,
    }
  }

  async function setupMfa({ currentPassword, expectedAccountId = "" }) {
    return requestJson(
      "/api/admin/mfa/setup",
      { method: "POST", body: { currentPassword }, expectedAccountId },
      "初始化管理员 TOTP 失败。",
    )
  }

  async function confirmMfa({ totpCode, expectedAccountId = "" }) {
    return requestJson(
      "/api/admin/mfa/confirm",
      { method: "POST", body: { totpCode: String(totpCode ?? "").trim() }, expectedAccountId },
      "确认启用 TOTP 失败。",
    )
  }

  async function verifyAdminSession({ totpCode, recoveryCode, expectedAccountId = "" }) {
    const body = recoveryCode
      ? { recoveryCode: String(recoveryCode).trim() }
      : { totpCode: String(totpCode ?? "").trim() }
    return requestJson(
      "/api/admin/session/verify",
      { method: "POST", body, expectedAccountId },
      "管理员二次验证失败。",
    )
  }

  async function logoutAdminSession({ expectedAccountId = "" } = {}) {
    return requestJson(
      "/api/admin/session/logout",
      { method: "POST", body: {}, expectedAccountId },
      "退出管理会话失败。",
    )
  }

  async function getOverview({ expectedAccountId = "", signal } = {}) {
    return requestJson("/api/admin/overview", { method: "GET", expectedAccountId, signal }, "无法加载管理概览数据。")
  }

  async function listUsers({
    q = "",
    status = "all",
    emailStatus = "all",
    limit = 20,
    offset = 0,
    expectedAccountId = "",
    signal,
  } = {}) {
    const params = new URLSearchParams()
    if (q.trim()) params.set("q", q.trim())
    if (status && status !== "all") params.set("status", status)
    if (emailStatus && emailStatus !== "all") params.set("emailStatus", emailStatus)
    params.set("limit", String(limit))
    params.set("offset", String(offset))
    return requestJson(
      `/api/admin/users?${params.toString()}`,
      { method: "GET", expectedAccountId, signal },
      "无法加载账号列表。",
    )
  }

  async function disableUser(userId, { reason = "", expectedAccountId = "", signal } = {}) {
    return requestJson(
      `/api/admin/users/${encodeURIComponent(userId)}/disable`,
      { method: "POST", body: { reason }, expectedAccountId, signal },
      "停用账号失败。",
    )
  }

  async function enableUser(userId, { expectedAccountId = "", signal } = {}) {
    return requestJson(
      `/api/admin/users/${encodeURIComponent(userId)}/enable`,
      { method: "POST", body: {}, expectedAccountId, signal },
      "恢复启用账号失败。",
    )
  }

  async function listInvites({ status = "all", limit = 20, offset = 0, expectedAccountId = "", signal } = {}) {
    const params = new URLSearchParams()
    if (status && status !== "all") params.set("status", status)
    params.set("limit", String(limit))
    params.set("offset", String(offset))
    return requestJson(
      `/api/admin/invites?${params.toString()}`,
      { method: "GET", expectedAccountId, signal },
      "无法加载邀请码列表。",
    )
  }

  async function createInvite({ label = "", maxUses = 1, expiresInHours = 168, code, expectedAccountId = "" }) {
    const body = {
      label,
      maxUses: Number(maxUses),
      expiresInHours: Number(expiresInHours),
      ...(typeof code === "string" && code.trim() ? { code: code.trim() } : {}),
    }
    return requestJson(
      "/api/admin/invites",
      { method: "POST", body, expectedAccountId },
      "创建邀请码失败。",
    )
  }

  async function disableInvite(inviteId, { expectedAccountId = "" } = {}) {
    return requestJson(
      `/api/admin/invites/${encodeURIComponent(inviteId)}/disable`,
      { method: "POST", body: {}, expectedAccountId },
      "停用邀请码失败。",
    )
  }

  async function getSettings({ expectedAccountId = "" } = {}) {
    return requestJson("/api/admin/settings", { method: "GET", expectedAccountId }, "无法加载注册开关配置。")
  }

  async function setRegistrationMode(mode, { expectedAccountId = "" } = {}) {
    return requestJson(
      "/api/admin/settings/registration",
      { method: "PUT", body: { mode }, expectedAccountId },
      "更新注册开关失败。",
    )
  }

  return {
    getAdminSession,
    setupMfa,
    confirmMfa,
    verifyAdminSession,
    logoutAdminSession,
    getOverview,
    listUsers,
    disableUser,
    enableUser,
    listInvites,
    createInvite,
    disableInvite,
    getSettings,
    setRegistrationMode,
  }
}
