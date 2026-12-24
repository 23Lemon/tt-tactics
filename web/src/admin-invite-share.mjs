/**
 * Derive the sanitized public site root URL (protocol + host + "/"),
 * strictly stripping any /admin path, subpath, query string, hash, or credentials.
 */
export function resolvePublicSiteUrl(locationLike = globalThis.location) {
  if (!locationLike) return ""

  let raw = ""
  if (typeof locationLike === "string") {
    raw = locationLike.trim()
  } else if (typeof locationLike === "object") {
    if (typeof locationLike.href === "string" && locationLike.href.trim()) {
      raw = locationLike.href.trim()
    } else if (typeof locationLike.origin === "string" && locationLike.origin.trim() && locationLike.origin !== "null") {
      raw = locationLike.origin.trim()
    } else if (typeof locationLike.protocol === "string" && typeof locationLike.host === "string" && locationLike.host) {
      raw = `${locationLike.protocol}//${locationLike.host}/`
    }
  }

  if (!raw) return ""

  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return ""
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return ""
  if (!parsed.host) return ""

  return `${parsed.protocol}//${parsed.host}/`
}

/**
 * Build a concise WeChat-friendly invite message containing the sanitized public site URL,
 * the one-time plaintext invite code, and brief registration instructions.
 * Never includes /admin paths, query/hash parameters, or internal admin remarks.
 */
export function buildWechatInviteMessage({ code, siteUrl } = {}) {
  const cleanCode = typeof code === "string" ? code.trim() : ""
  if (!cleanCode) return ""

  const publicUrl = resolvePublicSiteUrl(siteUrl ?? globalThis.location)
  const lines = [
    "邀请你体验「柠的套路」（乒乓球发接发技战术分析）：",
    ...(publicUrl ? [`访问地址：${publicUrl}`] : []),
    `注册邀请码：${cleanCode}`,
    "注册方法：打开链接，点击右上角账号/「登录」入口，切换到「邀请注册」，填入邀请码即可完成注册。",
  ]
  return lines.join("\n")
}

/**
 * Copy text to clipboard with explicit failure detection (never reports false success
 * when navigator.clipboard is unavailable or rejected) and automatic cleanup of any
 * temporary fallback element.
 */
export async function copyTextToClipboard(
  text,
  { nav = globalThis.navigator, doc = globalThis.document } = {},
) {
  if (typeof text !== "string" || text.length === 0) {
    return { ok: false, error: "没有可复制的内容。" }
  }

  if (typeof nav?.clipboard?.writeText === "function") {
    try {
      await nav.clipboard.writeText(text)
      return { ok: true, method: "clipboard" }
    } catch {
      // Fall through to execCommand fallback if supported in the current environment.
    }
  }

  if (doc && typeof doc.createElement === "function" && doc.body && typeof doc.execCommand === "function") {
    const textarea = doc.createElement("textarea")
    textarea.value = text
    textarea.setAttribute("readonly", "")
    textarea.setAttribute("aria-hidden", "true")
    textarea.tabIndex = -1
    textarea.style.position = "fixed"
    textarea.style.top = "-9999px"
    textarea.style.left = "-9999px"
    textarea.style.opacity = "0"
    doc.body.appendChild(textarea)
    try {
      textarea.focus({ preventScroll: true })
      textarea.select()
      textarea.setSelectionRange(0, text.length)
      const copied = Boolean(doc.execCommand("copy"))
      if (copied) return { ok: true, method: "execCommand" }
    } catch {
      // Handled by structured failure result below.
    } finally {
      textarea.value = ""
      textarea.remove()
    }
  }

  return {
    ok: false,
    error: "复制失败：浏览器未授予剪贴板权限，请手动选中内容复制。",
  }
}
