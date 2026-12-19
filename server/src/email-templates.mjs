import { DEFAULT_MAIL_BRAND_NAME } from "./config.mjs"

const HTML_ESCAPE_MAP = Object.freeze({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
})

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"'`]/g, (ch) => HTML_ESCAPE_MAP[ch])
}

export function sanitizeHeaderText(value, maxLength = 140) {
  return String(value ?? "")
    .replace(/[\r\n\0]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength)
}

export function maskEmailForNotice(rawEmail) {
  const normalized = String(rawEmail ?? "").trim()
  const atIdx = normalized.indexOf("@")
  if (atIdx <= 0) return ""
  const local = normalized.slice(0, atIdx)
  const domain = normalized.slice(atIdx + 1)
  if (!domain) return ""
  if (local.length <= 2) return `${local[0]}***@${domain}`
  return `${local.slice(0, 2)}***@${domain}`
}

export function validateActionUrl(rawUrl, { expectedOrigin = null } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null
  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null
  }
  if (parsed.username || parsed.password) {
    return null
  }
  if (expectedOrigin) {
    try {
      const expected = new URL(expectedOrigin)
      if (parsed.origin !== expected.origin) {
        return null
      }
    } catch {
      return null
    }
  }
  return parsed.toString()
}

function formatExpiryMinutes(ttlSeconds, fallbackMinutes) {
  if (Number.isFinite(ttlSeconds) && ttlSeconds > 0) {
    return Math.max(1, Math.round(ttlSeconds / 60))
  }
  return fallbackMinutes
}

function resolveSecurityAlertCopy(message) {
  const event = String(message?.meta?.event ?? "").trim()
  switch (event) {
    case "password_reset":
      return {
        heading: "密码已完成重置",
        summary: "您的账号密码已通过重置链接修改成功，全部已登录设备会话与管理员短会话均已自动下线。",
        advice: "如非本人操作，请立即重新重置密码并检查绑定邮箱安全。",
      }
    case "password_changed":
      return {
        heading: "登录密码已修改",
        summary: "您的账号刚刚完成了登录密码修改，相关管理员短会话已同步清理。",
        advice: "如非本人操作，请立即重置密码并撤销全部设备会话。",
      }
    case "email_changed_old_address":
      return {
        heading: "账号绑定邮箱已变更",
        summary: "您的账号已完成换绑邮箱操作，其他设备会话已自动下线，本邮箱将不再作为该账号登录邮箱。",
        advice: "如非本人操作，请尽快联系站点管理员协助排查。",
      }
    case "email_changed_new_address":
      return {
        heading: "新邮箱绑定成功",
        summary: "此邮箱已成功绑定为您的账号登录邮箱，其他旧设备会话已自动下线。",
        advice: "如非本人操作，请立即修改密码并撤销其他设备会话。",
      }
    case "new_device_login":
      return {
        heading: "检测到新设备登录",
        summary: "您的账号刚刚在新的设备或浏览器环境完成了登录。",
        advice: "如确认是本人登录可忽略本提醒；如非本人操作，请立即修改密码并撤销全部设备会话。",
      }
    case "failed_login_burst":
      return {
        heading: "检测到多次登录失败尝试",
        summary: "系统检测到您的账号近期连续出现多次密码错误或异常登录尝试。",
        advice: "如非本人尝试，建议检查密码强度并在必要时修改密码。",
      }
    case "admin_mfa_locked":
      return {
        heading: "管理员二次验证已临时锁定",
        summary: "系统检测到管理员二次验证连续失败次数过多，已自动临时锁定校验入口。",
        advice: "如非本人操作，请立即修改密码、撤销全部会话并排查异常访问。",
      }
    case "admin_recovery_code_used":
      return {
        heading: "管理员一次性恢复码已使用",
        summary: "您的管理员账号刚刚使用了一次性恢复码完成二次验证，该恢复码已永久失效。",
        advice: "如非本人操作，请立即重置密码并撤销全部设备会话。",
      }
    case "account_deletion_requested":
      return {
        heading: "已提交账号注销申请（7 天冷静期）",
        summary: "您的账号已进入 7 天注销冷静期，其他设备与管理员会话已自动下线。",
        advice: "冷静期满前您随时可登录账号撤销注销或导出完整 JSON 备份；满 7 天后将彻底清理且不可恢复。",
      }
    case "account_deletion_canceled":
      return {
        heading: "已撤销账号注销申请",
        summary: "您的账号注销申请已在冷静期内撤销，账号与全部云端套路及复盘数据将继续保留。",
        advice: "如非本人操作，请立即检查账号登录设备与密码安全。",
      }
    case "account_deletion_completed":
      return {
        heading: "账号注销已完成",
        summary: "您的账号已满 7 天注销冷静期，账号及全部云端数据已彻底清理且不可恢复。",
        advice: "感谢您的使用；本邮件仅作为最终处理通知。",
      }
    default:
      return {
        heading: sanitizeHeaderText(message?.subject || "账号安全提醒", 60),
        summary: String(message?.text ?? "您的账号发生了一项重要安全变更。").trim(),
        advice: "如非本人操作，请立即登录平台修改密码并检查设备会话。",
      }
  }
}

export function renderAuthEmail(
  message,
  {
    brandName = DEFAULT_MAIL_BRAND_NAME,
    siteUrl = "",
    expectedOrigin = null,
  } = {},
) {
  const safeBrand = sanitizeHeaderText(brandName || DEFAULT_MAIL_BRAND_NAME, 64) || DEFAULT_MAIL_BRAND_NAME
  const safeSiteUrl = validateActionUrl(siteUrl) || (expectedOrigin ? validateActionUrl(expectedOrigin) : null)
  const type = String(message?.type ?? "unknown")
  const ttlMinutes = formatExpiryMinutes(message?.meta?.ttlSeconds, type === "reset-password" ? 15 : 30)

  let rawActionUrl = null
  if (message?.url) {
    rawActionUrl = validateActionUrl(message.url, { expectedOrigin })
    if (!rawActionUrl) {
      throw new Error("Refusing to render email with invalid or untrusted action URL.")
    }
  }

  let subjectTitle = sanitizeHeaderText(message?.subject || "账号通知", 100)
  let badgeText = "账号通知"
  let heading = subjectTitle
  let paragraphs = []
  let ctaLabel = ""
  let footerNote = "如果这不是您的操作，请直接忽略此邮件，您的账号数据不会被更改。"

  if (type === "verify-email") {
    badgeText = "邮箱验证"
    subjectTitle = "请验证您的邮箱（用于邮件找回密码与安全提醒）"
    heading = "完成邮箱绑定验证"
    paragraphs = [
      `请点击下方按钮完成「${safeBrand}」账号的邮箱验证。验证通过后，该邮箱可用于邮箱登录、忘记密码自助找回及接收重要安全提醒。`,
      "安全提示：请仅在确认是本人操作时点击此链接；在未登录的浏览器或设备上打开此链接验证成功后，该设备可能会自动登录您的账号。",
      `本验证链接仅单次有效，将在约 ${ttlMinutes} 分钟后失效。`,
    ]
    ctaLabel = "验证我的邮箱"
    footerNote = "如非本人操作，请勿点击此链接并直接忽略，您的账号数据不会被更改。"
  } else if (type === "reset-password") {
    badgeText = "密码重置"
    subjectTitle = "重置您的登录密码（短时单次有效）"
    heading = "重置登录密码"
    paragraphs = [
      `我们收到了您的「${safeBrand}」账号密码重置申请。点击下方按钮将在站点内打开密码重置表单并自动填入一次性凭证。`,
      `本链接约 ${ttlMinutes} 分钟内单次有效；重置成功后，全部已登录设备会话将自动下线。`,
    ]
    ctaLabel = "前往重置密码"
    footerNote = "如非本人发起密码重置，请忽略此邮件，您的原密码将继续有效。"
  } else if (type === "change-email-confirm") {
    const maskedNewEmail = maskEmailForNotice(message?.meta?.newEmail)
    badgeText = "换绑确认"
    subjectTitle = "安全确认：正在申请换绑邮箱"
    heading = "确认更换绑定邮箱"
    paragraphs = [
      maskedNewEmail
        ? `您的「${safeBrand}」账号正在申请将绑定邮箱更换为 ${maskedNewEmail}。`
        : `您的「${safeBrand}」账号正在申请更换绑定邮箱。`,
      `第一步需要由原邮箱确认。如确认是本人操作，请点击下方按钮继续；随后系统将向新邮箱发送最终验证链接。本确认链接约 ${ttlMinutes} 分钟内单次有效。`,
    ]
    ctaLabel = "确认发起换绑"
    footerNote = "如非本人操作，请勿点击链接，并立即登录账号修改密码。"
  } else if (type === "change-email-verify") {
    badgeText = "新邮箱验证"
    subjectTitle = "确认绑定新邮箱"
    heading = "完成新邮箱验证"
    paragraphs = [
      `请点击下方按钮验证此邮箱并完成「${safeBrand}」账号换绑。`,
      `验证完成后，其他设备会话与管理员短会话将自动下线，系统也会向新旧邮箱分别发送安全提醒。本链接约 ${ttlMinutes} 分钟内单次有效。`,
    ]
    ctaLabel = "完成新邮箱绑定"
    footerNote = "如非本人操作，请勿点击此链接并直接忽略。"
  } else if (type === "security-alert") {
    const copy = resolveSecurityAlertCopy(message)
    badgeText = "安全提醒"
    subjectTitle = sanitizeHeaderText(message?.subject || `安全提醒：${copy.heading}`, 100)
    heading = copy.heading
    paragraphs = [copy.summary, copy.advice]
    ctaLabel = ""
    footerNote = "此邮件为系统安全通知，无需回复。"
  } else {
    paragraphs = [String(message?.text ?? "").trim() || "请查看您的账号通知。"]
  }

  const subject = sanitizeHeaderText(`[${safeBrand}] ${subjectTitle}`, 140)

  const escapedBrand = escapeHtml(safeBrand)
  const escapedBadge = escapeHtml(badgeText)
  const escapedHeading = escapeHtml(heading)
  const escapedFooterNote = escapeHtml(footerNote)
  const escapedSiteUrl = safeSiteUrl ? escapeHtml(safeSiteUrl) : ""
  const escapedActionUrl = rawActionUrl ? escapeHtml(rawActionUrl) : ""
  const escapedCtaLabel = escapeHtml(ctaLabel)

  const htmlParagraphs = paragraphs
    .map(
      (line) =>
        `<p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:#27272a;">${escapeHtml(line)}</p>`,
    )
    .join("")

  const htmlActionBlock =
    rawActionUrl && ctaLabel
      ? `<div style="margin:22px 0 18px;">
          <a href="${escapedActionUrl}" style="display:inline-block;padding:13px 22px;background:#18181b;color:#ffffff;text-decoration:none;border-radius:10px;font-size:15px;font-weight:600;line-height:1.2;">${escapedCtaLabel}</a>
        </div>
        <div style="margin:0 0 16px;padding:12px 14px;background:#f4f4f5;border-radius:8px;">
          <p style="margin:0 0 6px;font-size:12px;color:#52525b;">如果按钮无法点击，请复制以下链接到手机或电脑浏览器中打开：</p>
          <p style="margin:0;font-size:12px;line-height:1.5;word-break:break-all;color:#18181b;">${escapedActionUrl}</p>
        </div>`
      : ""

  const htmlSiteFooter = safeSiteUrl
    ? `<p style="margin:10px 0 0;font-size:12px;color:#71717a;">站点地址：<a href="${escapedSiteUrl}" style="color:#52525b;text-decoration:underline;word-break:break-all;">${escapedSiteUrl}</a></p>`
    : ""

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:16px 12px;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;color:#18181b;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:14px;padding:24px 20px;">
    <div style="margin:0 0 14px;">
      <span style="display:inline-block;padding:4px 10px;border-radius:999px;background:#f4f4f5;color:#3f3f46;font-size:12px;font-weight:600;">${escapedBadge}</span>
    </div>
    <h1 style="margin:0 0 14px;font-size:20px;line-height:1.35;color:#18181b;">${escapedHeading}</h1>
    ${htmlParagraphs}
    ${htmlActionBlock}
    <hr style="border:none;border-top:1px solid #e4e4e7;margin:20px 0 14px;" />
    <p style="margin:0;font-size:12px;line-height:1.6;color:#71717a;">${escapedFooterNote}</p>
    <p style="margin:8px 0 0;font-size:12px;color:#71717a;">${escapedBrand}</p>
    ${htmlSiteFooter}
  </div>
</body>
</html>`

  const textParts = [
    `【${safeBrand} · ${badgeText}】`,
    heading,
    "",
    ...paragraphs,
  ]
  if (rawActionUrl) {
    textParts.push("", `${ctaLabel || "操作链接"}：${rawActionUrl}`)
  }
  textParts.push("", footerNote)
  if (safeSiteUrl) {
    textParts.push(`站点地址：${safeSiteUrl}`)
  }

  return {
    subject,
    html,
    text: textParts.join("\n"),
    actionUrl: rawActionUrl,
  }
}
